
use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, Key, KeyInit, Nonce};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use fips205::slh_dsa_sha2_128f;
use fips205::traits::{SerDes, Verifier as PqVerifier};
use pbkdf2::pbkdf2_hmac;
use serde_json::Value;
use sha2::{Digest, Sha256};

fn to_hex(bytes: &[u8]) -> String {
    hex::encode(bytes)
}


fn json_string(s: &str) -> String {
    serde_json::to_string(&Value::String(s.to_string())).expect("string escape")
}

fn number_string(num: &serde_json::Number) -> String {
    if let Some(i) = num.as_i64() {
        return i.to_string();
    }
    if let Some(u) = num.as_u64() {
        return u.to_string();
    }
    let f = num.as_f64().expect("number");
    if f.is_finite() && f.fract() == 0.0 && f.abs() < 1e21 {
        return (f as i128).to_string();
    }
    serde_json::to_string(&Value::Number(num.clone())).expect("float")
}

pub fn canonicalize(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let mut s = String::from("[");
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    s.push(',');
                }
                s.push_str(&canonicalize(item));
            }
            s.push(']');
            s
        }
        Value::Object(obj) => {
            let mut keys: Vec<&String> = obj.keys().collect();
            keys.sort();
            let mut s = String::from("{");
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    s.push(',');
                }
                s.push_str(&json_string(k));
                s.push(':');
                s.push_str(&canonicalize(&obj[*k]));
            }
            s.push('}');
            s
        }
        Value::String(s) => json_string(s),
        Value::Number(n) => number_string(n),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".to_string(),
    }
}

fn parse_or_null(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or(Value::Null)
}

fn canonicalize_without(json: &str, drop: &[&str]) -> Option<String> {
    let mut v: Value = serde_json::from_str(json).ok()?;
    if let Value::Object(obj) = &mut v {
        for k in drop {
            obj.remove(*k);
        }
    }
    Some(canonicalize(&v))
}

pub fn derive_hash(record_json: &str) -> Option<String> {
    let canon = canonicalize_without(record_json, &["hash", "sig"])?;
    let digest = Sha256::digest(canon.as_bytes());
    Some(to_hex(&digest[..16]))
}

pub fn verify_hash(record_json: &str) -> bool {
    let v: Value = match serde_json::from_str(record_json) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let claimed = v.get("hash").and_then(|h| h.as_str()).unwrap_or("");
    derive_hash(record_json).map(|d| d == claimed).unwrap_or(false)
}

pub fn fp_of(pub_hex: &str, pq_pub_hex: &str) -> String {
    let (Ok(p), Ok(q)) = (hex::decode(pub_hex), hex::decode(pq_pub_hex)) else {
        return String::new();
    };
    if p.len() != 32 || q.len() != 32 {
        return String::new();
    }
    let mut hasher = Sha256::new();
    hasher.update(&p);
    hasher.update(&q);
    let digest = hasher.finalize();
    to_hex(&digest[..8])
}

pub fn digest_of(record_json: &str) -> Option<String> {
    let canon = canonicalize_without(record_json, &["sig"])?;
    let digest = Sha256::digest(canon.as_bytes());
    Some(to_hex(&digest))
}

pub fn leading_zero_bits(hex: &str) -> u32 {
    let mut n: u32 = 0;
    for c in hex.chars() {
        let v = match u8::from_str_radix(&c.to_string(), 16) {
            Ok(v) => v,
            Err(_) => break,
        };
        if v == 0 {
            n += 4;
            continue;
        }
        n += if (v & 8) == 0 { 1 } else { 0 };
        n += if (v & 4) == 0 { 1 } else { 0 };
        n += if (v & 2) == 0 { 1 } else { 0 };
        n += if (v & 1) == 0 { 1 } else { 0 };
        break;
    }
    n
}


pub fn verify_sig(msg_hex: &str, sig_hex: &str, pub_hex: &str) -> bool {
    let (Ok(d), Ok(s), Ok(p)) = (
        hex::decode(msg_hex),
        hex::decode(sig_hex),
        hex::decode(pub_hex),
    ) else {
        return false
    };
    if s.len() != 64 || p.len() != 32 {
        return false;
    }
    let p_arr: [u8; 32] = p.try_into().expect("32 bytes");
    let s_arr: [u8; 64] = s.try_into().expect("64 bytes");
    let sig = Signature::from_bytes(&s_arr);
    match VerifyingKey::from_bytes(&p_arr) {
        Ok(vk) => vk.verify(&d, &sig).is_ok(),
        Err(_) => false,
    }
}

pub fn verify_pq_sig(msg_hex: &str, pq_sig_b64: &str, pq_pub_hex: &str) -> bool {
    if pq_pub_hex.len() != 64 || !pq_pub_hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return false;
    }
    let (Ok(d), Ok(p), Ok(s)) = (
        hex::decode(msg_hex),
        hex::decode(pq_pub_hex),
        b64decode(pq_sig_b64),
    ) else {
        return false;
    };
    if d.len() != 32 || p.len() != 32 || s.len() != slh_dsa_sha2_128f::SIG_LEN {
        return false;
    }
    let Ok(p_arr) = <[u8; slh_dsa_sha2_128f::PK_LEN]>::try_from(p.as_slice()) else {
        return false;
    };
    let Ok(s_arr) = <[u8; slh_dsa_sha2_128f::SIG_LEN]>::try_from(s.as_slice()) else {
        return false;
    };
    match slh_dsa_sha2_128f::PublicKey::try_from_bytes(p_arr) {
        Ok(pk) => pk.verify(&d, &s_arr, &[]),
        Err(_) => false,
    }
}

pub fn verify_record(record_json: &str) -> bool {
    let v: Value = match serde_json::from_str(record_json) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let sig = match v.get("sig") {
        Some(s) => s,
        None => return false,
    };
    let d: String = match digest_of(record_json) {
        Some(d) => d,
        None => return false,
    };
    let s: &str = match sig.get("data").and_then(|x| x.as_str()) {
        Some(s) => s,
        None => return false,
    };
    let p: &str = match sig.get("pub").and_then(|x| x.as_str()) {
        Some(p) => p,
        None => return false,
    };
    let pq: &str = match sig.get("pqPub").and_then(|x| x.as_str()) {
        Some(pq) => pq,
        None => return false,
    };
    if pq.len() != 64 || !pq.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return false;
    }
    verify_sig(&d, s, p)
}


fn b64decode(s: &str) -> Result<Vec<u8>, String> {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    STANDARD.decode(s).map_err(|e| e.to_string())
}

pub fn b64encode(bytes: impl AsRef<[u8]>) -> String {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    STANDARD.encode(bytes)
}

pub fn is_lower_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn open_obf(env: &Value, hash: &str) -> Result<String, String> {
    if env.get("enc").and_then(|e| e.as_str()) != Some("obf") {
        return Err("not an obf envelope".into());
    }
    let (Some(nonce_b64), Some(payload_b64)) = (
        env.get("nonce").and_then(|n| n.as_str()),
        env.get("payload").and_then(|p| p.as_str()),
    ) else {
        return Err("envelope missing nonce/payload".into())
    };
    let (Ok(nonce), Ok(ct)) = (b64decode(nonce_b64), b64decode(payload_b64)) else {
        return Err("envelope base64 invalid".into())
    };
    if nonce.len() != 12 {
        return Err("envelope nonce must be 12 bytes".into());
    }
    let password = format!("keyslots-obf-v1:{}", hash).into_bytes();
    let mut key_bytes = [0u8; 32];
    pbkdf2_hmac::<Sha256>(&password, b"keyslots-obf-salt", 1500, &mut key_bytes);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key_bytes));
    let pt = cipher
        .decrypt(Nonce::from_slice(&nonce), ct.as_slice())
        .map_err(|_| "decryption failed".to_string())?;
    String::from_utf8(pt).map_err(|_| "plaintext not utf-8".to_string())
}

pub fn open_obf_str(env_str: &str, hash: &str) -> Result<String, String> {
    let env: Value = serde_json::from_str(env_str).map_err(|_| "not JSON".to_string())?;
    open_obf(&env, hash)
}

#[allow(dead_code)]
pub fn parse_value(s: &str) -> Value {
    parse_or_null(s)
}
