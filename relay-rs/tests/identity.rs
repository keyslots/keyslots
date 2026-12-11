
use keyslots_relay::identity::{load_or_create_identity, SECRET_LEN};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

fn fresh_dir(tag: &str) -> String {
    let d = std::env::temp_dir().join(format!("ks-ident-test-{}-{}", tag, std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d.to_string_lossy().to_string()
}

#[test]
fn fresh_identity_is_persisted_and_stable() {
    let d = fresh_dir("fresh");
    let a = load_or_create_identity(Path::new(&d));
    assert_eq!(a.fp.len(), 16);
    assert_eq!(a.ed_pub.len(), 64);
    assert_eq!(a.pq_pub.len(), 64);
    let raw = fs::read_to_string(format!("{d}/identity.key")).unwrap().trim().to_string();
    assert_eq!(raw.len(), SECRET_LEN * 2);
    assert_eq!(fs::metadata(format!("{d}/identity.key")).unwrap().permissions().mode() & 0o777, 0o600);
    let b = load_or_create_identity(Path::new(&d));
    assert_eq!(b.fp, a.fp);
    assert_eq!(b.ed_pub, a.ed_pub);
    assert_eq!(b.pq_pub, a.pq_pub);
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn old_format_identity_upgrades_in_place() {
    let d = fresh_dir("old");
    let old_priv = "ab".repeat(32);
    fs::write(format!("{d}/identity.key"), &old_priv).unwrap();
    fs::set_permissions(format!("{d}/identity.key"), std::fs::Permissions::from_mode(0o644)).unwrap();
    fs::write(format!("{d}/identity.pub"), "cd".repeat(32) + "\n").unwrap();

    let up = load_or_create_identity(Path::new(&d));
    assert_eq!(up.fp.len(), 16);
    let raw = fs::read_to_string(format!("{d}/identity.key")).unwrap().trim().to_string();
    assert_eq!(raw.len(), SECRET_LEN * 2);
    assert_ne!(raw, old_priv);
    assert_eq!(fs::metadata(format!("{d}/identity.key")).unwrap().permissions().mode() & 0o777, 0o600);
    let again = load_or_create_identity(Path::new(&d));
    assert_eq!(again.fp, up.fp);
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn damaged_identity_file_is_replaced_not_fatal() {
    let d = fresh_dir("damaged");
    fs::write(format!("{d}/identity.key"), "zz".repeat(96)).unwrap();
    fs::write(format!("{d}/identity.pub"), "not-a-hex-pub\n").unwrap();
    let up = load_or_create_identity(Path::new(&d));
    assert_eq!(up.fp.len(), 16);
    let raw = fs::read_to_string(format!("{d}/identity.key")).unwrap().trim().to_string();
    assert_eq!(raw.len(), SECRET_LEN * 2);
    let _ = fs::remove_dir_all(&d);
}
