
use ed25519_dalek::{Signer, SigningKey};
use fips205::slh_dsa_sha2_128f;
use fips205::traits::{SerDes, Signer as PqSigner};
use rand::RngCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

use crate::validate::{
    b64encode, canonicalize, fp_of, is_lower_hex, leading_zero_bits, verify_pq_sig, verify_sig,
};

pub const SECRET_LEN: usize = 96;

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone)]
pub struct Identity {
    pub fp: String,
    pub ed_pub: String,
    pub pq_pub: String,
    ed_sign: SigningKey,
    slh: slh_dsa_sha2_128f::PrivateKey,
}

impl Identity {
    pub fn sign_digest(&self, digest: &[u8]) -> (String, String) {
        let ed = self.ed_sign.sign(digest);
        let pq = self
            .slh
            .try_sign_with_rng(&mut rand::thread_rng(), digest, b"", false)
            .expect("thread_rng cannot fail");
        (hex::encode(ed.to_bytes()), b64encode(pq))
    }
}

pub fn load_or_create_identity(data_dir: &Path) -> Identity {
    let key_path = data_dir.join("identity.key");
    let pub_path = data_dir.join("identity.pub");
    if key_path.exists() && pub_path.exists() {
        if let Ok(hexkey) = std::fs::read_to_string(&key_path) {
            if let Ok(bytes) = hex::decode(hexkey.trim()) {
                if bytes.len() == SECRET_LEN {
                    let ed_priv: [u8; 32] = bytes[0..32].try_into().unwrap();
                    let slh_priv: [u8; 64] = bytes[32..96].try_into().unwrap();
                    let ed_sign = SigningKey::from_bytes(&ed_priv);
                    if let Ok(slh) = slh_dsa_sha2_128f::PrivateKey::try_from_bytes(slh_priv) {
                        let ed_pub = hex::encode(ed_sign.verifying_key().to_bytes());
                        let pq_pub = hex::encode(slh.get_public_key().into_bytes());
                        return Identity {
                            fp: fp_of(&ed_pub, &pq_pub),
                            ed_pub,
                            pq_pub,
                            ed_sign,
                            slh,
                        };
                    }
                }
            }
        }
    }
    let mut ed_priv = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut ed_priv);
    let ed_sign = SigningKey::from_bytes(&ed_priv);
    let (slh_pub, slh) = slh_dsa_sha2_128f::try_keygen_with_rng(&mut rand::thread_rng())
        .expect("thread_rng cannot fail");
    let slh_bytes = slh.clone().into_bytes();
    let ed_pub = hex::encode(ed_sign.verifying_key().to_bytes());
    let pq_pub = hex::encode(slh_pub.into_bytes());
    let fp = fp_of(&ed_pub, &pq_pub);
    std::fs::create_dir_all(data_dir).ok();
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut secret = Vec::with_capacity(SECRET_LEN);
        secret.extend_from_slice(&ed_priv);
        secret.extend_from_slice(&slh_bytes);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&key_path)
        {
            let _ = f.write_all(hex::encode(&secret).as_bytes());
        }
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let mut secret = Vec::with_capacity(SECRET_LEN);
        secret.extend_from_slice(&ed_priv);
        secret.extend_from_slice(&slh_bytes);
        std::fs::write(&key_path, hex::encode(&secret)).ok();
    }
    std::fs::write(&pub_path, format!("{fp}\n{ed_pub}\n{pq_pub}\n")).ok();
    Identity { fp, ed_pub, pq_pub, ed_sign, slh }
}

pub async fn mine_join_cert(
    id: &Identity,
    aid: &str,
    join_bits: u32,
    lease_ms: u64,
    should_stop: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Option<(Value, String, String, String)> {
    let exp = now_ms() + lease_ms;
    let mut nonce: u64 = 0;
    loop {
        if let Some(s) = &should_stop {
            if s.load(std::sync::atomic::Ordering::Relaxed) {
                return None;
            }
        }
        let cert = json!({
            "aid": aid,
            "exp": exp,
            "edPub": id.ed_pub,
            "fp": id.fp,
            "nonce": nonce,
            "pqPub": id.pq_pub,
        });
        let canon = canonicalize(&cert);
        let hash = Sha256::digest(canon.as_bytes());
        let digest = hex::encode(&hash);
        if leading_zero_bits(&digest) >= join_bits {
            let (sig, pq_sig) = id.sign_digest(&hash);
            return Some((cert, digest, sig, pq_sig));
        }
        nonce += 1;
        if nonce % 8192 == 0 {
            tokio::task::yield_now().await;
        }
    }
}

#[derive(Debug)]
pub enum JoinVerdict {
    Ok,
    PowOnly,
    Reject(String),
}

pub fn verify_join_cert(msg: &Value, my_fp: &str, join_bits: u32) -> JoinVerdict {
    let cert = match msg.get("cert") {
        Some(c) if c.is_object() => c,
        _ => return JoinVerdict::Reject("join cert missing".into()),
    };
    let jid = match cert.get("fp").and_then(|j| j.as_str()) {
        Some(j) => j,
        None => return JoinVerdict::Reject("join cert fp invalid".into()),
    };
    if !is_lower_hex(jid, 16) {
        return JoinVerdict::Reject("join cert fp invalid".into());
    }
    let ed_pub = match cert.get("edPub").and_then(|e| e.as_str()) {
        Some(e) => e,
        None => return JoinVerdict::Reject("join cert edPub invalid".into()),
    };
    if !is_lower_hex(ed_pub, 64) {
        return JoinVerdict::Reject("join cert edPub invalid".into());
    }
    let pq_pub = match cert.get("pqPub").and_then(|p| p.as_str()) {
        Some(p) => p,
        None => return JoinVerdict::Reject("join cert pqPub invalid".into()),
    };
    if !is_lower_hex(pq_pub, 64) {
        return JoinVerdict::Reject("join cert pqPub invalid".into());
    }
    if cert.get("aid").and_then(|a| a.as_str()) != Some(my_fp) {
        return JoinVerdict::Reject("join cert is not for this relay".into());
    }
    let exp = match cert.get("exp").and_then(|e| e.as_u64()) {
        Some(e) => e,
        None => return JoinVerdict::Reject("join cert expired".into()),
    };
    if exp <= now_ms() {
        return JoinVerdict::Reject("join cert expired".into());
    }
    let digest = match msg.get("digest").and_then(|d| d.as_str()) {
        Some(d) => d,
        None => return JoinVerdict::Reject("join digest invalid".into()),
    };
    if !is_lower_hex(digest, 64) {
        return JoinVerdict::Reject("join digest invalid".into());
    }
    let sig = match msg.get("sig").and_then(|s| s.as_str()) {
        Some(s) => s,
        None => return JoinVerdict::Reject("join signature missing".into()),
    };
    let pq_sig = match msg.get("pqSig").and_then(|s| s.as_str()) {
        Some(s) => s,
        None => return JoinVerdict::Reject("join signature missing".into()),
    };
    let canon = canonicalize(cert);
    let hash = Sha256::digest(canon.as_bytes());
    if hex::encode(&hash) != digest {
        return JoinVerdict::Reject("join digest does not match cert".into());
    }
    if fp_of(ed_pub, pq_pub) != jid {
        return JoinVerdict::Reject("join cert fp does not match its keys".into());
    }
    if !verify_sig(digest, sig, ed_pub) {
        return JoinVerdict::Reject("join cert signature is invalid".into());
    }
    if !verify_pq_sig(digest, pq_sig, pq_pub) {
        return JoinVerdict::Reject("join cert pq signature is invalid".into());
    }
    if leading_zero_bits(digest) < join_bits {
        return JoinVerdict::PowOnly;
    }
    JoinVerdict::Ok
}

