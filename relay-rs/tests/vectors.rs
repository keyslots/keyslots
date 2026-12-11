
use aes_gcm::aead::Aead;
use aes_gcm::KeyInit;
use keyslots_relay::validate as v;
use serde_json::{json, Value};

fn load(name: &str) -> Value {
    let path = format!("{}/vectors/{}", env!("CARGO_MANIFEST_DIR"), name);
    let s = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    serde_json::from_str(&s).unwrap_or_else(|e| panic!("parse {name}: {e}"))
}

#[test]
fn canonicalization_matches() {
    let vecs: Vec<Value> = serde_json::from_value(load("canonical.json")).unwrap();
    assert!(!vecs.is_empty());
    for (i, c) in vecs.iter().enumerate() {
        let input = c["input"].as_str().unwrap();
        let expected = c["expected"].as_str().unwrap();
        let got = v::canonicalize(&serde_json::from_str(input).unwrap());
        assert_eq!(got, expected, "case {i}: input={input}");
    }
}

#[test]
fn hash_and_digest_match() {
    let vecs: Vec<Value> = serde_json::from_value(load("hash.json")).unwrap();
    for c in &vecs {
        let record = c["record"].as_str().unwrap();
        assert_eq!(
            v::derive_hash(record).unwrap(),
            c["hash"].as_str().unwrap(),
            "deriveHash: {record}"
        );
        assert_eq!(
            v::digest_of(record).unwrap(),
            c["digest"].as_str().unwrap(),
            "digestOf: {record}"
        );
        assert!(v::verify_hash(record));
    }
}

#[test]
fn proof_of_work_counts_match() {
    let vecs: Vec<Value> = serde_json::from_value(load("pow.json")).unwrap();
    for c in &vecs {
        let hex = c["hex"].as_str().unwrap();
        assert_eq!(
            v::leading_zero_bits(hex) as u64,
            c["bits"].as_u64().unwrap(),
            "leadingZeroBits({hex})"
        );
    }
}

#[test]
fn pbkdf2_and_aead_match() {
    let c = load("crypto.json");
    let password = c["password"].as_str().unwrap();
    let salt = c["salt"].as_str().unwrap();
    let iterations = c["iterations"].as_u64().unwrap();
    let expected_key = c["key"].as_str().unwrap();

    let mut key = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<sha2::Sha256>(
        password.as_bytes(),
        salt.as_bytes(),
        iterations as u32,
        &mut key,
    );
    assert_eq!(hex::encode(key), expected_key, "PBKDF2 derived key");

    for (i, s) in c["samples"].as_array().unwrap().iter().enumerate() {
        let nonce = base64_decode(s["nonce"].as_str().unwrap());
        let ct = base64_decode(s["ciphertext"].as_str().unwrap());
        let cipher = aes_gcm::Aes256Gcm::new(
            aes_gcm::Key::<aes_gcm::Aes256Gcm>::from_slice(&key),
        );
        let pt = cipher
            .decrypt(aes_gcm::Nonce::from_slice(&nonce), ct.as_slice())
            .unwrap_or_else(|e| panic!("AES-GCM decrypt sample {i}: {e}"));
        assert_eq!(String::from_utf8(pt).unwrap(), s["plaintext"].as_str().unwrap());
    }
}

#[test]
fn ed25519_verifies_across_implementations() {
    let c = load("ed25519.json");
    let valid: Vec<Value> = serde_json::from_value(c["valid"].clone()).unwrap();
    let invalid: Vec<Value> = serde_json::from_value(c["invalid"].clone()).unwrap();
    assert!(valid.len() >= 4, "expected at least 4 valid vectors, got {}", valid.len());
    for v_ in &valid {
        let name = v_["name"].as_str().unwrap();
        assert!(
            v::verify_sig(v_["message"].as_str().unwrap(), v_["signature"].as_str().unwrap(), v_["pub"].as_str().unwrap()),
            "valid vector must verify: {name}"
        );
    }
    for v_ in &invalid {
        let name = v_["name"].as_str().unwrap();
        assert!(
            !v::verify_sig(v_["message"].as_str().unwrap(), v_["signature"].as_str().unwrap(), v_["pub"].as_str().unwrap()),
            "invalid vector must NOT verify: {name}"
        );
    }
}

#[test]
fn full_envelopes_decrypt_and_verify() {
    let c = load("envelope.json");
    let fp = c["fingerprint"].as_str().unwrap();
    let expected_pq_pub = c["pqPub"].as_str().unwrap();
    for e in c["envs"].as_array().unwrap() {
        let hash = e["hash"].as_str().unwrap();
        let expected_record = e["record"].as_str().unwrap();
        let env = serde_json::from_str::<Value>(e["envelope"].as_str().unwrap()).unwrap();

        let d = env["v"]["d"].as_str().unwrap();
        let sig = env["v"]["sig"].as_str().unwrap();
        let pubk = env["v"]["pub"].as_str().unwrap();
        let pq_pub = env["v"]["pqPub"].as_str().unwrap();
        let pq_sig = env["v"]["pqSig"].as_str().unwrap();
        assert_eq!(pq_pub, expected_pq_pub, "envelope pqPub matches");
        assert_eq!(v::fp_of(pubk, pq_pub), fp, "envelope hybrid signer fingerprint");
        assert!(v::verify_sig(d, sig, pubk), "envelope Ed25519 signature");
        assert!(v::verify_pq_sig(d, pq_sig, pq_pub), "envelope SLH-DSA-SHA2-128f signature");

        let bad_d = format!("{}{}", &d[..d.len() - 2], if d.ends_with("00") { "01" } else { "00" });
        assert!(!v::verify_pq_sig(&bad_d, pq_sig, pq_pub), "corrupted digest must fail SLH-DSA");

        let record = v::open_obf_str(e["envelope"].as_str().unwrap(), hash)
            .unwrap_or_else(|err| panic!("open_obf {hash}: {err}"));
        assert_eq!(record, expected_record, "envelope plaintext {hash}");
        assert_eq!(v::digest_of(&record).unwrap(), d, "digest matches header");
        assert!(v::verify_record(&record), "record signature");
    }
}

fn base64_decode(s: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .expect("base64")
}

#[test]
fn join_cert_matches_across_implementations() {
    use ed25519_dalek::SigningKey;
    use fips205::slh_dsa_sha2_128f;
    use fips205::traits::{SerDes, Signer as PqSigner};
    use keyslots_relay::identity::{self, JoinVerdict};

    let c = load("join_cert.json");
    let ed_pub = c["edPub"].as_str().unwrap();
    let pq_pub = c["pqPub"].as_str().unwrap();
    let fp = c["fp"].as_str().unwrap();
    let aid = c["aid"].as_str().unwrap();
    let join_bits = c["joinBits"].as_u64().unwrap() as u32;

    let ed_priv: [u8; 32] = hex::decode(c["edPriv"].as_str().unwrap()).unwrap().try_into().unwrap();
    let slh_priv: [u8; 64] = hex::decode(c["slhPriv"].as_str().unwrap()).unwrap().try_into().unwrap();
    let sk = SigningKey::from_bytes(&ed_priv);
    assert_eq!(hex::encode(sk.verifying_key().to_bytes()), ed_pub, "Ed25519 pubkey from Node secret bytes");
    let privk = slh_dsa_sha2_128f::PrivateKey::try_from_bytes(slh_priv)
        .expect("Node-minted SLH secret loads in Rust");
    assert_eq!(
        hex::encode(privk.get_public_key().into_bytes()),
        pq_pub,
        "SLH-DSA pubkey from Node secret bytes"
    );
    assert_eq!(v::fp_of(ed_pub, pq_pub), fp, "fingerprint");

    let msg = json!({ "cert": c["cert"], "digest": c["digest"], "sig": c["sig"], "pqSig": c["pqSig"] });
    match identity::verify_join_cert(&msg, aid, join_bits) {
        JoinVerdict::Ok => {}
        other => panic!("vector cert must verify: {other:?}"),
    }
    assert!(v::verify_sig(c["digest"].as_str().unwrap(), c["sig"].as_str().unwrap(), ed_pub), "Ed25519");
    assert!(v::verify_pq_sig(c["digest"].as_str().unwrap(), c["pqSig"].as_str().unwrap(), pq_pub), "SLH-DSA");
    assert!(v::leading_zero_bits(c["digest"].as_str().unwrap()) >= join_bits, "PoW floor");

    let actual_bits = v::leading_zero_bits(c["digest"].as_str().unwrap());
    assert!(matches!(
        identity::verify_join_cert(&msg, aid, actual_bits + 1),
        JoinVerdict::PowOnly
    ));

    let bad_sig = format!("{}{}", c["sig"], "00");
    let msg2 = json!({ "cert": c["cert"], "digest": c["digest"], "sig": bad_sig, "pqSig": c["pqSig"] });
    assert!(matches!(identity::verify_join_cert(&msg2, aid, join_bits), JoinVerdict::Reject(_)));
    let mut cert = c["cert"].clone();
    cert["fp"] = json!(if fp.starts_with('0') { "1".repeat(16) } else { "0".repeat(16) });
    let msg3 = json!({ "cert": cert, "digest": c["digest"], "sig": c["sig"], "pqSig": c["pqSig"] });
    assert!(matches!(identity::verify_join_cert(&msg3, aid, join_bits), JoinVerdict::Reject(_)));

    let dir = std::env::temp_dir().join(format!("ks-vec-id-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("identity.key"),
        format!("{}{}", c["edPriv"].as_str().unwrap(), c["slhPriv"].as_str().unwrap()),
    )
    .unwrap();
    std::fs::write(dir.join("identity.pub"), format!("{fp}\n{ed_pub}\n{pq_pub}\n")).unwrap();
    let id = identity::load_or_create_identity(&dir);
    assert_eq!(id.fp, fp);
    let digest = v::digest_of("{\"a\":1}").unwrap();
    let (sig, pq_sig) = id.sign_digest(hex::decode(&digest).unwrap().as_slice());
    assert!(v::verify_sig(&digest, &sig, ed_pub), "fresh Ed25519 cert sig");
    assert!(v::verify_pq_sig(&digest, &pq_sig, pq_pub), "fresh SLH-DSA cert sig");
    let _ = std::fs::remove_dir_all(&dir);

    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let (cert, digest, sig, pq_sig) = rt
        .block_on(identity::mine_join_cert(&id, "0000000000000001", 12, 3600000, None))
        .expect("mine");
    let msg4 = json!({ "cert": cert, "digest": digest, "sig": sig, "pqSig": pq_sig });
    match identity::verify_join_cert(&msg4, "0000000000000001", 12) {
        JoinVerdict::Ok => {}
        other => panic!("fresh cert must verify: {other:?}"),
    }
}


