
use keyslots_relay::identity;
use keyslots_relay::validate;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::sync::broadcast;
use tokio::time::{Duration, MissedTickBehavior, interval};
use tokio_tungstenite::tungstenite::error::Error as WsError;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{accept_hdr_async_with_config, connect_async};

use yrs::types::Value as YrsValue;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Doc, Map, MapRef, ReadTxn, StateVector, Transact, Transaction, Update,
};

use validate::*;

const B64: base64::engine::GeneralPurpose = base64::engine::GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    base64::engine::GeneralPurposeConfig::new()
        .with_decode_padding_mode(base64::engine::DecodePaddingMode::RequireCanonical),
);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}


fn yrs_apply_update(doc: &Doc, bytes: &[u8]) -> Result<(), String> {
    let update = Update::decode_v1(bytes).map_err(|e| e.to_string())?;
    let mut txn = doc.transact_mut();
    txn.apply_update(update);
    Ok(())
}

fn yrs_encode_state(doc: &Doc) -> Vec<u8> {
    let txn = doc.transact();
    txn.encode_state_as_update_v1(&StateVector::default())
}

fn records_map(doc: &Doc) -> MapRef {
    doc.get_or_insert_map("records")
}

fn cell_map(records: &MapRef, txn: &Transaction, hash: &str) -> Option<MapRef> {
    records.get(txn, hash).and_then(|v| match v {
        YrsValue::YMap(m) => Some(m),
        _ => None,
    })
}

fn map_get_string(m: &MapRef, txn: &Transaction, key: &str) -> Option<String> {
    m.get(txn, key).and_then(|v| match v {
        YrsValue::Any(Any::String(s)) => Some(s.to_string()),
        _ => None,
    })
}

fn map_get_map(m: &MapRef, txn: &Transaction, key: &str) -> Option<MapRef> {
    m.get(txn, key).and_then(|v| match v {
        YrsValue::YMap(mm) => Some(mm),
        _ => None,
    })
}

fn map_keys(m: &MapRef, txn: &Transaction) -> Vec<String> {
    m.keys(txn).map(|k| k.to_string()).collect()
}


#[derive(Clone, Debug)]
enum RoomKind {
    Public { hash: String },
    PrivateLink { fp: String, hash: String },
    PrivateIndex { fp: String },
}

fn parse_room_name(name: &str) -> Option<RoomKind> {
    if let Some(rest) = name.strip_prefix("/keyslots-private-") {
        if let Some((fp, hash)) = rest.split_once('-') {
            if is_lower_hex(fp, 16) && is_lower_hex(hash, 32) {
                return Some(RoomKind::PrivateLink {
                    fp: fp.to_string(),
                    hash: hash.to_string(),
                });
            }
            return None;
        }
        if is_lower_hex(rest, 16) {
            return Some(RoomKind::PrivateIndex { fp: rest.to_string() });
        }
    }
    if let Some(rest) = name.strip_prefix("/keyslots-") {
        if is_lower_hex(rest, 32) {
            return Some(RoomKind::Public { hash: rest.to_string() });
        }
    }
    None
}


#[derive(Clone)]
struct Cfg {
    pow_bits: u32,
    max_links: usize,
    max_payload: usize,
    max_conns_per_ip: usize,
    pow_raise_cap: u32,
    join_bits: u32,
    join_lease_ms: u64,
    join_timeout_ms: u64,
    max_pending_joins: u64,
}

struct ViolCfg {
    max_violations: u64,
    window_ms: u64,
    ban_ms: u64,
}

fn sig_parts(env: &Value) -> Option<(&str, &str, &str, &str, &str)> {
    let v = env.get("v")?;
    if !v.is_object() {
        return None;
    }
    Some((
        v.get("d")?.as_str()?,
        v.get("sig")?.as_str()?,
        v.get("pub")?.as_str()?,
        v.get("pqPub")?.as_str()?,
        v.get("pqSig")?.as_str()?,
    ))
}

fn verify_hybrid_parts(d: &str, sig: &str, pubk: &str, pq_pub: &str, pq_sig: &str) -> bool {
    verify_sig(d, sig, pubk) && verify_pq_sig(d, pq_sig, pq_pub)
}

fn validate_index(index_str: &str, fp: &str, floor: u32) -> Option<String> {
    let env: Value = match serde_json::from_str(index_str) {
        Ok(v) => v,
        Err(_) => return Some("index is not a valid envelope".into()),
    };
    let (d, sig, pubk, pq_pub, pq_sig) = match sig_parts(&env) {
        Some(p) => p,
        None => return Some("index has no verification header".into()),
    };
    if !verify_hybrid_parts(d, sig, pubk, pq_pub, pq_sig) {
        return Some("index signature is invalid".into());
    }
    if fp_of(pubk, pq_pub) != fp {
        return Some("write by a seed that does not own this room".into());
    }
    if leading_zero_bits(d) < floor {
        return Some(format!(
            "index update needs >= {floor} leading zero bits (proof of work)"
        ));
    }
    None
}

fn rev_key_parts(key: &str) -> Option<(String, String)> {
    let rest = key.strip_prefix('r')?;
    let (ts, fp) = rest.split_once('.')?;
    if ts.is_empty() || !ts.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    if !is_lower_hex(fp, 16) {
        return None;
    }
    Some((ts.to_string(), fp.to_string()))
}

fn validate_init(
    init_str: &str,
    kind: &RoomKind,
    is_known: bool,
    hash: &str,
    floor: u32,
) -> (Option<String>, Option<String>) {
    let env: Value = match serde_json::from_str(init_str) {
        Ok(v) => v,
        Err(_) => return (Some("init is not a valid envelope".into()), None),
    };
    let (d, sig, pubk, pq_pub, pq_sig) = match sig_parts(&env) {
        Some(p) => p,
        None => return (Some("init has no verification header".into()), None),
    };
    if !verify_hybrid_parts(d, sig, pubk, pq_pub, pq_sig) {
        return (Some("init signature is invalid".into()), None);
    }
    match kind {
        RoomKind::PrivateIndex { .. } => (Some("init not allowed in private index room".into()), None),
        RoomKind::PrivateLink { fp, hash: room_hash } => {
            if hash != room_hash {
                return (Some("init does not address this room".into()), None);
            }
            if fp_of(pubk, pq_pub) != *fp {
                return (Some("write by a seed that does not own this room".into()), None);
            }
            if !is_known && leading_zero_bits(hash) < floor {
                return (
                    Some(format!(
                        "new link needs >= {floor} leading zero bits (proof of work)"
                    )),
                    None,
                );
            }
            (None, None)
        }
        RoomKind::Public { hash: room_hash } => {
            if hash != room_hash {
                return (Some("init does not address this room".into()), None);
            }
            let rec = match open_obf_str(init_str, hash) {
                Ok(r) => r,
                Err(_) => return (Some("init does not decrypt for this room".into()), None),
            };
            let recv: Value = match serde_json::from_str(&rec) {
                Ok(r) => r,
                Err(_) => return (Some("init does not decrypt for this room".into()), None),
            };
            if recv.get("hash").and_then(|h| h.as_str()) != Some(hash) {
                return (Some("init does not address this room".into()), None);
            }
            if !verify_hash(&rec) {
                return (Some("init does not hash to its address".into()), None);
            }
            let author = recv.get("author").and_then(|a| a.as_str()).unwrap_or("").to_string();
            let signer = recv
                .get("sig")
                .and_then(|s| s.get("pub"))
                .and_then(|p| p.as_str())
                .unwrap_or("");
            let signer_pq = recv
                .get("sig")
                .and_then(|s| s.get("pqPub"))
                .and_then(|p| p.as_str())
                .unwrap_or("");
            if !verify_record(&rec) || fp_of(signer, signer_pq) != author {
                return (Some("init is not signed by the seed it names".into()), None);
            }
            if digest_of(&rec).as_deref() != Some(d) || pubk != signer || pq_pub != signer_pq {
                return (Some("init verification header does not match content".into()), None);
            }
            if !is_known && leading_zero_bits(hash) < floor {
                return (
                    Some(format!(
                        "new link needs >= {floor} leading zero bits (proof of work)"
                    )),
                    None,
                );
            }
            (None, Some(author))
        }
    }
}

fn validate_rev(rev_str: &str, key: &str, kind: &RoomKind, author: &str, hash: &str, pow_bits: u32) -> Option<String> {
    let env: Value = match serde_json::from_str(rev_str) {
        Ok(v) => v,
        Err(_) => return Some(format!("revision {key} is not an envelope")),
    };
    let (d, sig, pubk, pq_pub, pq_sig) = match sig_parts(&env) {
        Some(p) => p,
        None => return Some(format!("revision {key} has no verification header")),
    };
    if !verify_hybrid_parts(d, sig, pubk, pq_pub, pq_sig) {
        return Some(format!("revision {key} signature is invalid"));
    }
    match kind {
        RoomKind::PrivateIndex { .. } => Some(format!("revision {key} not allowed in index room")),
        RoomKind::PrivateLink { fp, .. } => {
            if fp_of(pubk, pq_pub) != *fp {
                return Some(format!("revision {key} is not by the room's seed"));
            }
            match rev_key_parts(key) {
                None => Some(format!(
                    "revision key {key} is malformed (want r<updatedTs>.<fingerprint>)"
                )),
                Some((_, fp2)) if fp2 != *fp => Some(format!(
                    "revision {key} key fingerprint does not match the room's seed"
                )),
                Some(_) => None,
            }
        }
        RoomKind::Public { .. } => {
            let rec = match open_obf_str(rev_str, hash) {
                Ok(r) => r,
                Err(_) => return Some(format!("revision {key} does not decrypt for this room")),
            };
            let recv: Value = match serde_json::from_str(&rec) {
                Ok(v) => v,
                Err(_) => return Some(format!("revision {key} does not decrypt for this room")),
            };
            if recv.get("hash").and_then(|h| h.as_str()) != Some(hash) {
                return Some(format!("revision {key} does not address this link"));
            }
            let signer = recv
                .get("sig")
                .and_then(|s| s.get("pub"))
                .and_then(|p| p.as_str())
                .unwrap_or("");
            let signer_pq = recv
                .get("sig")
                .and_then(|s| s.get("pqPub"))
                .and_then(|p| p.as_str())
                .unwrap_or("");
            let signer_fp = fp_of(signer, signer_pq);
            if !verify_record(&rec) || signer_fp != author {
                return Some(format!("revision {key} is not signed by the link's author"));
            }
            if digest_of(&rec).as_deref() != Some(d) || pubk != signer || pq_pub != signer_pq {
                return Some(format!("revision {key} verification header does not match content"));
            }
            match rev_key_parts(key) {
                None => {
                    return Some(format!(
                        "revision key {key} is malformed (want r<updatedTs>.<fingerprint>)"
                    ));
                }
                Some((ts, fp2)) => {
                    if fp2 != signer_fp {
                        return Some(format!(
                            "revision {key} key fingerprint does not match the signer"
                        ));
                    }
                    let updated_ts = recv
                        .get("updatedTs")
                        .and_then(|t| {
                            t.as_str()
                                .map(|s| s.to_string())
                                .or_else(|| t.as_i64().map(|n| n.to_string()))
                        })
                        .unwrap_or_default();
                    if updated_ts != ts {
                        return Some(format!(
                            "revision {key} key timestamp does not match the record"
                        ));
                    }
                }
            }
            let nonce = recv.get("nonce").and_then(|n| n.as_u64());
            if nonce.is_none() || leading_zero_bits(derive_hash(&rec).as_deref().unwrap_or("")) < pow_bits {
                return Some(format!(
                    "revision {key} lacks its proof of work (>= {pow_bits} leading zero bits)"
                ));
            }
            None
        }
    }
}

fn validate_tombstone(del_str: &str, kind: &RoomKind, author: &str, hash: &str) -> Option<String> {
    let env: Value = match serde_json::from_str(del_str) {
        Ok(v) => v,
        Err(_) => return Some("tombstone is not a valid envelope".into()),
    };
    let (d, sig, pubk, pq_pub, pq_sig) = match sig_parts(&env) {
        Some(p) => p,
        None => return Some("tombstone has no verification header".into()),
    };
    if !verify_hybrid_parts(d, sig, pubk, pq_pub, pq_sig) {
        return Some("tombstone signature is invalid".into());
    }
    match kind {
        RoomKind::PrivateIndex { .. } => Some("tombstone not allowed in index room".into()),
        RoomKind::PrivateLink { fp, .. } => {
            if fp_of(pubk, pq_pub) != *fp {
                return Some("deletion by a seed that does not own this room".into());
            }
            None
        }
        RoomKind::Public { .. } => {
            let rec = match open_obf_str(del_str, hash) {
                Ok(r) => r,
                Err(_) => return Some("tombstone does not decrypt for this room".into()),
            };
            let recv: Value = match serde_json::from_str(&rec) {
                Ok(r) => r,
                Err(_) => return Some("tombstone does not decrypt for this room".into()),
            };
            if recv.get("type").and_then(|t| t.as_str()) != Some("tombstone") {
                return Some("not a tombstone record".into());
            }
            if recv.get("hash").and_then(|h| h.as_str()) != Some(hash) {
                return Some("tombstone does not address this link".into());
            }
            let signer = recv
                .get("sig")
                .and_then(|s| s.get("pub"))
                .and_then(|p| p.as_str())
                .unwrap_or("");
            let signer_pq = recv
                .get("sig")
                .and_then(|s| s.get("pqPub"))
                .and_then(|p| p.as_str())
                .unwrap_or("");
            if !verify_record(&rec) || fp_of(signer, signer_pq) != author {
                return Some("tombstone is not signed by the link's author".into());
            }
            if digest_of(&rec).as_deref() != Some(d) || pubk != signer || pq_pub != signer_pq {
                return Some("tombstone verification header does not match content".into());
            }
            None
        }
    }
}

fn maps_equal(
    a: Option<(MapRef, &Transaction)>,
    b: Option<(MapRef, &Transaction)>,
) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some((am, at)), Some((bm, bt))) => {
            let ak = map_keys(&am, at);
            let bk = map_keys(&bm, bt);
            if ak.len() != bk.len() {
                return false;
            }
            for k in ak {
                if map_get_string(&bm, bt, &k) != map_get_string(&am, at, &k) {
                    return false;
                }
            }
            true
        }
        _ => false,
    }
}

fn same_content_digest(old_str: &str, new_str: &str) -> bool {
    let (Ok(a), Ok(b)) = (
        serde_json::from_str::<Value>(old_str),
        serde_json::from_str::<Value>(new_str),
    ) else {
        return false
    };
    match (a.get("v"), b.get("v")) {
        (Some(a), Some(b)) => {
            a.get("d").and_then(|x| x.as_str()) == b.get("d").and_then(|x| x.as_str())
        }
        _ => false,
    }
}

fn cell_exists(records: &MapRef, txn: &Transaction, key: &str) -> bool {
    records.get(txn, key).is_some()
}

fn room_kind_author(kind: &RoomKind, from_init: Option<String>) -> String {
    match kind {
        RoomKind::PrivateLink { fp, .. } | RoomKind::PrivateIndex { fp } => fp.clone(),
        RoomKind::Public { .. } => from_init.unwrap_or_default(),
    }
}

fn author_for(kind: &RoomKind, old_cell: Option<(MapRef, &Transaction)>) -> String {
    match kind {
        RoomKind::PrivateLink { fp, .. } | RoomKind::PrivateIndex { fp } => fp.clone(),
        RoomKind::Public { hash } => {
            let init_str = match old_cell {
                Some((c, t)) => match map_get_string(&c, t, "init") {
                    Some(i) => i,
                    None => return String::new(),
                },
                None => return String::new(),
            };
            open_obf_str(&init_str, hash)
                .ok()
                .and_then(|rec| {
                    serde_json::from_str::<Value>(&rec)
                        .ok()
                        .and_then(|v| v.get("author").and_then(|a| a.as_str()).map(String::from))
                })
                .unwrap_or_default()
        }
    }
}

fn validate_update(room: &Room, update: &[u8], cfg: &Cfg, floor: u32) -> Result<(), String> {
    let scratch = Doc::new();
    yrs_apply_update(&scratch, &yrs_encode_state(&room.doc))
        .map_err(|e| format!("malformed update ({e})"))?;
    yrs_apply_update(&scratch, update).map_err(|e| format!("malformed update ({e})"))?;
    let old_recs = records_map(&room.doc);
    let new_recs = records_map(&scratch);
    let old_txn = room.doc.transact();
    let new_txn = scratch.transact();
    let new_keys = map_keys(&new_recs, &new_txn);
    if let RoomKind::PrivateIndex { fp } = &room.kind {
        if map_keys(&old_recs, &old_txn).is_empty() && new_keys.is_empty() {
            return Ok(());
        }
        for k in &new_keys {
            if k != "index" {
                return Err("private index room only allows key \"index\"".into());
            }
        }
        let old_idx = map_get_string(&old_recs, &old_txn, "index");
        let new_idx = map_get_string(&new_recs, &new_txn, "index");
        if old_idx.is_some() && new_idx.is_none() {
            return Err("private index cannot be deleted".into());
        }
        let Some(ni) = new_idx else {
            return Err("index is not a valid envelope".into());
        };
        if old_idx.as_deref() != Some(ni.as_str()) {
            if let Some(reason) = validate_index(&ni, fp, floor) {
                return Err(reason);
            }
        }
        return Ok(());
    }
    if new_keys.len() > cfg.max_links {
        return Err(format!("room exceeds {} links", cfg.max_links));
    }
    for hash in map_keys(&old_recs, &old_txn) {
        if !cell_exists(&new_recs, &new_txn, &hash) {
            return Err(format!("link {hash}: cells are never deleted"));
        }
    }
    for hash in new_keys {
        let new_cell = match cell_map(&new_recs, &new_txn, &hash) {
            Some(c) => c,
            None => return Err(format!("link {hash}: cell is not a map")),
        };
        let old_cell = cell_map(&old_recs, &old_txn, &hash);
        let is_known = room.known.contains(&hash);
        let new_init = match map_get_string(&new_cell, &new_txn, "init") {
            Some(i) => i,
            None => return Err(format!("link {hash}: cell has no init")),
        };

        let old_cell_pair = old_cell.as_ref().map(|c| (c.clone(), &old_txn));
        let old_init = old_cell
            .as_ref()
            .and_then(|oc| map_get_string(oc, &old_txn, "init"));
        let author = match old_init {
            None => {
                let (reason, a) = validate_init(&new_init, &room.kind, is_known, &hash, floor);
                if let Some(r) = reason {
                    return Err(format!("link {hash}: {r}"));
                }
                room_kind_author(&room.kind, a)
            }
            Some(oi) if oi != new_init => {
                return Err(format!(
                    "link {hash}: init is immutable (cannot overwrite initial payload)"
                ));
            }
            Some(_) => author_for(&room.kind, old_cell_pair),
        };

        let old_del = old_cell
            .as_ref()
            .and_then(|c| map_get_string(c, &old_txn, "del"));
        let new_del = map_get_string(&new_cell, &new_txn, "del");
        if let Some(od) = &old_del {
            let unchanged = od == new_del.as_deref().unwrap_or("")
                && old_cell.as_ref().map(|oc| {
                    map_get_string(oc, &old_txn, "init").as_deref() == Some(new_init.as_str())
                        && maps_equal(
                            map_get_map(oc, &old_txn, "rev").map(|r| (r, &old_txn)),
                            map_get_map(&new_cell, &new_txn, "rev").map(|r| (r, &new_txn)),
                        )
                })
                .unwrap_or(false);
            if !unchanged {
                return Err(format!("link {hash}: link is deleted (tombstone is final)"));
            }
            continue;
        }
        if let Some(nd) = &new_del {
            if let Some(reason) = validate_tombstone(nd, &room.kind, &author, &hash) {
                return Err(format!("link {hash}: {reason}"));
            }
        }

        let old_rev = old_cell
            .as_ref()
            .and_then(|c| map_get_map(c, &old_txn, "rev"));
        let new_rev = map_get_map(&new_cell, &new_txn, "rev");
        match new_rev {
            Some(nr) => {
                let new_keys_rev = map_keys(&nr, &new_txn);
                for key in new_keys_rev {
                    let new_val = map_get_string(&nr, &new_txn, &key).unwrap_or_default();
                    if let Some(or) = &old_rev {
                        if let Some(old_val) = map_get_string(or, &old_txn, &key) {
                            if old_val != new_val {
                                let b_env: Value = match serde_json::from_str(&new_val) {
                                    Ok(v) => v,
                                    Err(_) => return Err(format!("link {hash}: revision {key} is not an envelope")),
                                };
                                let (bd, bsig, bpub, bpq_pub, bpq_sig) = match sig_parts(&b_env) {
                                    Some(p) => p,
                                    None => return Err(format!("link {hash}: revision {key} has no verification header")),
                                };
                                if !verify_hybrid_parts(bd, bsig, bpub, bpq_pub, bpq_sig) {
                                    return Err(format!("link {hash}: revision {key} signature is invalid"));
                                }
                                if !same_content_digest(&old_val, &new_val) || matches!(room.kind, RoomKind::PrivateLink { .. }) {
                                    return Err(format!(
                                        "link {hash}: revision {key} is immutable (a stored value was replaced)"
                                    ));
                                }
                                if let Some(reason) = validate_rev(&new_val, &key, &room.kind, &author, &hash, floor) {
                                    return Err(format!("link {hash}: {reason}"));
                                }
                            }
                            continue;
                        }
                    }
                    if let Some(reason) = validate_rev(&new_val, &key, &room.kind, &author, &hash, floor) {
                        return Err(format!("link {hash}: {reason}"));
                    }
                }
                if let Some(or) = &old_rev {
                    for key in map_keys(or, &old_txn) {
                        if map_get_string(&nr, &new_txn, &key).is_none() {
                            return Err(format!("link {hash}: revision {key} was deleted"));
                        }
                    }
                }
            }
            None => {
                if old_rev.is_some() {
                    return Err(format!("link {hash}: revisions were deleted"));
                }
            }
        }
    }
    Ok(())
}


#[derive(Clone)]
enum Outbound {
    Text(String),
    Close(u16),
}

struct Room {
    kind: RoomKind,
    doc: yrs::Doc,
    file: PathBuf,
    known: HashSet<String>,
    announced: bool,
    clients: HashMap<u64, mpsc::Sender<Outbound>>,
}

impl Room {
    fn new(name: &str, kind: RoomKind, data_dir: &Path) -> Self {
        let sanitized = name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
            .collect::<String>();
        let file = data_dir.join(format!("{sanitized}.ylog"));
        let mut room = Room {
            kind,
            doc: yrs::Doc::new(),
            file,
            known: HashSet::new(),
            announced: false,
            clients: HashMap::new(),
        };
        room.replay();
        room
    }

    fn replay(&mut self) {
        if !self.file.exists() {
            return;
        }
        let content = match std::fs::read_to_string(&self.file) {
            Ok(c) => c,
            Err(_) => return,
        };
        for line in content.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let decoded: Result<Vec<u8>, _> = B64.decode(line);
            if let Ok(bytes) = decoded {
                let _ = yrs_apply_update(&self.doc, &bytes);
            }
        }
        let recs = records_map(&self.doc);
        let txn = self.doc.transact();
        for hash in map_keys(&recs, &txn) {
            self.known.insert(hash);
        }
    }

    fn persist(&self, update: &[u8]) {
        let line = format!("{}\n", B64.encode(update));
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&self.file) {
            let _ = f.write_all(line.as_bytes());
        }
    }
}

struct MeshState {
    own_base: Option<String>,
    configured: HashSet<String>,
    conns: HashSet<String>,
    live_controls: HashSet<String>,
    discover: bool,
    max_peers: u64,
    trusted: Vec<(u32, u32)>,
    known: HashMap<String, u64>,
    failed: HashMap<String, u64>,
    severed: HashSet<String>,
    severed_until: HashMap<String, u64>,
    gossip_skipped: HashSet<String>,
    sever_tx: broadcast::Sender<String>,
    ip_to_base: HashMap<String, (String, u64)>,
    control_gen: u64,
    peer_jids: HashMap<String, String>,
}

struct Star {
    data_dir: PathBuf,
    cfg: Cfg,
    viol_cfg: ViolCfg,
    rooms: HashMap<String, Room>,
    banned: HashMap<String, u64>,
    violations: HashMap<String, (u64, u64)>,
    pow_abuse: HashMap<String, (u64, u64)>,
    identity_standing: HashMap<String, (u64, u64)>,
    ip_to_identity: HashMap<String, String>,
    ip_to_identity_gen: HashMap<String, u64>,
    floor_cache: HashMap<String, u32>,
    conns_per_ip: HashMap<String, usize>,
    mesh: MeshState,
    new_room_tx: broadcast::Sender<String>,
    identity: identity::Identity,
    cert_cache: HashMap<String, (Value, String, String, String)>,
    pending_joins: u64,
}

impl Star {
    fn new(data_dir: PathBuf, cfg: Cfg, viol_cfg: ViolCfg, mesh: MeshState) -> Self {
        let identity = identity::load_or_create_identity(&data_dir);
        let mut star = Star {
            data_dir,
            cfg,
            viol_cfg,
            rooms: HashMap::new(),
            banned: HashMap::new(),
            violations: HashMap::new(),
            pow_abuse: HashMap::new(),
            identity_standing: HashMap::new(),
            ip_to_identity: HashMap::new(),
            ip_to_identity_gen: HashMap::new(),
            floor_cache: HashMap::new(),
            conns_per_ip: HashMap::new(),
            mesh,
            new_room_tx: broadcast::channel(1024).0,
            identity,
            cert_cache: HashMap::new(),
            pending_joins: 0,
        };
        star.load_bans();
        star
    }

    fn prune_maps(&mut self) {
        let now = now_ms();
        self.violations.retain(|_, (_, until)| *until >= now);
        self.pow_abuse.retain(|_, (_, until)| *until >= now);
        self.identity_standing.retain(|_, (_, until)| *until >= now);
        self.banned.retain(|_, until| *until > now);
        self.mesh.failed.retain(|_, ts| now.saturating_sub(*ts) <= 300_000);
        self.mesh.known.retain(|b, ts| {
            self.mesh.configured.contains(b) || now.saturating_sub(*ts) <= 3_600_000
        });
    }

    fn load_bans(&mut self) {
        let path = self.data_dir.join("blocked.json");
        if !path.exists() {
            return;
        }
        let now = now_ms();
        if let Ok(content) = std::fs::read_to_string(&path) {
            if let Ok(map) = serde_json::from_str::<HashMap<String, u64>>(&content) {
                for (ip, until) in map {
                    if until > now {
                        self.banned.insert(ip, until);
                    }
                }
            }
        }
    }

    fn save_bans(&self) {
        let now = now_ms();
        let mut obj = serde_json::Map::new();
        for (ip, until) in &self.banned {
            if *until > now {
                obj.insert(ip.clone(), json!(until));
            }
        }
        let _ = std::fs::write(
            self.data_dir.join("blocked.json"),
            serde_json::to_string_pretty(&Value::Object(obj)).unwrap_or_default(),
        );
    }

    fn room_for(&mut self, name: &str) -> &mut Room {
        if !self.rooms.contains_key(name) {
            let kind = parse_room_name(name).expect("room_for called with parseable name");
            let mut r = Room::new(name, kind, &self.data_dir);
            if !r.known.is_empty() {
                r.announced = true;
                let _ = self.new_room_tx.send(name.to_string());
            }
            self.rooms.insert(name.to_string(), r);
        }
        self.rooms.get_mut(name).unwrap()
    }

    fn apply_update(&mut self, path: &str, update: &[u8], except: Option<u64>, client_ip: Option<&str>, peer_jid: Option<&str>) -> Option<String> {
        let cfg = self.cfg.clone();
        let floor = match (peer_jid, client_ip) {
            (Some(jid), _) => self.floor_for_jid(jid),
            (None, Some(ip)) => self.floor_for(ip),
            (None, None) => cfg.pow_bits,
        };
        let room = self.room_for(path);
        if let Err(r) = validate_update(room, update, &cfg, floor) {
            return Some(r);
        }
        let before = {
            let txn = room.doc.transact();
            txn.state_vector()
        };
        if let Err(e) = yrs_apply_update(&room.doc, update) {
            return Some(format!("malformed update ({e})"));
        }
        let after = {
            let txn = room.doc.transact();
            txn.state_vector()
        };
        let mut announce_now = false;
        if before != after {
            room.persist(update);
            let recs = records_map(&room.doc);
            let txn = room.doc.transact();
            for hash in map_keys(&recs, &txn) {
                room.known.insert(hash);
            }
            if !room.announced && !room.known.is_empty() {
                room.announced = true;
                announce_now = true;
            }
            let payload = json!({ "t": "update", "d": B64.encode(update) }).to_string();
            for (cid, ctx) in room.clients.iter() {
                if except.is_some_and(|e| e == *cid) {
                    continue;
                }
                let _ = ctx.try_send(Outbound::Text(payload.clone()));
            }
        }
        if announce_now {
            let _ = self.new_room_tx.send(path.to_string());
        }
        None
    }


    fn mesh_info(&self) -> (Vec<String>, Option<String>, Vec<String>) {
        let rooms: Vec<String> = self.rooms.keys().cloned().collect();
        let ps: Vec<String> = self
            .mesh
            .known
            .keys()
            .filter(|b| !self.is_severed(*b) && Some(b.as_str()) != self.mesh.own_base.as_deref())
            .cloned()
            .collect();
        (rooms, self.mesh.own_base.clone(), ps)
    }

    fn is_severed(&self, base: &str) -> bool {
        if self.mesh.severed.contains(base) {
            return true;
        }
        self.mesh
            .severed_until
            .get(base)
            .map(|u| *u > now_ms())
            .unwrap_or(false)
    }

    fn sever_peer(&mut self, base: &str, until_ms: u64) {
        if until_ms == 0 {
            if !self.mesh.severed.insert(base.to_string()) {
                return;
            }
            eprintln!("[mesh] severing peer {base} (banned)");
        } else {
            eprintln!("[mesh] weeding peer {base} for {}s (standing cap)", until_ms.saturating_sub(now_ms()) / 1000);
            self.mesh.severed_until.insert(base.to_string(), until_ms);
        }
        self.mesh.live_controls.remove(base);
        let _ = self.mesh.sever_tx.send(base.to_string());
    }

    fn consider_gossip(&mut self, ps: &[String]) -> Vec<String> {
        if !self.mesh.discover {
            return Vec::new();
        }
        if self.mesh.gossip_skipped.len() >= 1000 {
            self.mesh.gossip_skipped.clear();
        }
        let now = now_ms();
        let mut out = Vec::new();
        for base in ps {
            if !base.starts_with("ws://") && !base.starts_with("wss://") {
                continue;
            }
            if self.mesh.own_base.as_deref() == Some(base.as_str()) {
                continue;
            }
            if self.mesh.known.contains_key(base) || self.is_severed(base) {
                continue;
            }
            if let Some(t) = self.mesh.failed.get(base) {
                if now.saturating_sub(*t) < 60_000 {
                    continue;
                }
            }
            if let Some(why) = dial_guard(base, &self.mesh.trusted) {
                if self.mesh.gossip_skipped.len() >= 1000 {
                    self.mesh.gossip_skipped.clear();
                }
                if self.mesh.gossip_skipped.insert(base.clone()) {
                    eprintln!("[mesh] not dialing gossiped base {base}: {why}");
                }
                continue;
            }
            let mut live: HashSet<&str> =
                self.mesh.live_controls.iter().map(|s| s.as_str()).collect();
            for key in self.mesh.conns.iter() {
                if let Some((b, _)) = key.split_once('|') {
                    live.insert(b);
                }
            }
            let live = live.iter().filter(|b| !self.is_severed(**b)).count();
            if (live + out.len()) as u64 >= self.mesh.max_peers {
                break;
            }
            self.mesh.known.insert(base.clone(), now);
            out.push(base.clone());
        }
        out
    }

    fn mesh_ensure_room(
        &mut self,
        base: &str,
        name: &str,
    ) -> Option<(u64, mpsc::Receiver<Outbound>)> {
        if parse_room_name(name).is_none() {
            return None;
        }
        if !self.mesh.configured.contains(base) && dial_guard(base, &self.mesh.trusted).is_some() {
            return None;
        }
        let key = format!("{base}|{name}");
        if !self.mesh.conns.insert(key) {
            return None;
        }
        let room = self.room_for(name);
        let mut conn_id: u64 = rand::random();
        while room.clients.contains_key(&conn_id) {
            conn_id = rand::random();
        }
        let (tx, rx) = mpsc::channel(128);
        room.clients.insert(conn_id, tx);
        Some((conn_id, rx))
    }

    fn mesh_drop_room(&mut self, base: &str, name: &str, conn_id: u64) {
        self.mesh.conns.remove(&format!("{base}|{name}"));
        if let Some(room) = self.rooms.get_mut(name) {
            room.clients.remove(&conn_id);
        }
    }

    fn mesh_room_delta(&mut self, name: &str, sv: &StateVector) -> Vec<u8> {
        let room = self.room_for(name);
        let txn = room.doc.transact();
        txn.encode_state_as_update_v1(sv)
    }

    fn is_banned(&self, ip: &str) -> bool {
        self.banned.get(ip).map(|u| *u > now_ms()).unwrap_or(false)
    }

    fn floor_for(&self, ip: &str) -> u32 {
        if let Some(jid) = self.ip_to_identity.get(ip) {
            return self.floor_for_jid(jid);
        }
        let now = now_ms();
        let n = self
            .pow_abuse
            .get(ip)
            .filter(|(_, until)| *until > now)
            .map(|(n, _)| *n)
            .unwrap_or(0);
        self.cfg.pow_bits + (n.min(self.cfg.pow_raise_cap as u64) as u32)
    }

    fn floor_for_jid(&self, jid: &str) -> u32 {
        self.cfg.pow_bits + self.standing_for(jid)
    }

    fn standing_for(&self, jid: &str) -> u32 {
        let now = now_ms();
        let n = self
            .identity_standing
            .get(jid)
            .filter(|(_, until)| *until > now)
            .map(|(n, _)| *n)
            .unwrap_or(0);
        (n.min(self.cfg.pow_raise_cap as u64)) as u32
    }

    fn join_floor_for(&self, jid: &str) -> u32 {
        self.cfg.join_bits + self.standing_for(jid)
    }

    fn record_identity_violation(&mut self, jid: &str) -> u32 {
        let now = now_ms();
        if let Some(entry) = self.identity_standing.get_mut(jid) {
            if entry.1 < now {
                *entry = (1, now + self.viol_cfg.window_ms)
            } else {
                entry.0 += 1
            }
        } else {
            self.identity_standing.insert(jid.to_string(), (1, now + self.viol_cfg.window_ms));
        }
        self.standing_for(jid)
    }

    fn record_content_violation(&mut self, ip: &str) -> u32 {
        if self.ip_to_identity.contains_key(ip) {
            return self.floor_for(ip);
        }
        let now = now_ms();
        if let Some(entry) = self.pow_abuse.get_mut(ip) {
            if entry.1 < now {
                *entry = (1, now + self.viol_cfg.window_ms)
            } else {
                entry.0 += 1
            }
        } else {
            self.pow_abuse.insert(ip.to_string(), (1, now + self.viol_cfg.window_ms));
        }
        self.floor_for(ip)
    }

    fn reject_write(&mut self, ip: &str, reason: &str) -> (bool, u32) {
        if is_structural(reason) {
            let banned = self.record_violation(ip);
            (banned, self.floor_for(ip))
        } else {
            let pow = self.record_content_violation(ip);
            (false, pow)
        }
    }

    fn reject_peer(&mut self, ip: &str, jid: &str, reason: &str) -> u32 {
        eprintln!("[relay] reject from peer {ip} (id {}…): {reason}", &jid[..jid.len().min(8)]);
        let standing = self.record_identity_violation(jid);
        if standing >= self.cfg.pow_raise_cap {
            if let Some((base, _)) = self.mesh.ip_to_base.get(ip).cloned() {
                self.sever_peer(&base, now_ms() + self.viol_cfg.window_ms);
            }
        }
        standing
    }

    fn reject_writer(&mut self, ip: &str, reason: &str) -> bool {
        let jid = self.ip_to_identity.get(ip).cloned();
        match jid {
            Some(jid) => {
                self.reject_peer(ip, &jid, reason);
                false
            }
            None => {
                eprintln!("[relay] reject from {ip}: {reason}");
                self.record_violation(ip)
            }
        }
    }

    fn mesh_peer_violation(&mut self, base: &str, peer_ip: &str, reason: &str) -> bool {
        let jid = self.mesh.peer_jids.get(base).cloned();
        match jid {
            Some(jid) => {
                eprintln!("[mesh] reject from peer {base} (id {}…): {reason}", &jid[..jid.len().min(8)]);
                let standing = self.record_identity_violation(&jid);
                if standing >= self.cfg.pow_raise_cap {
                    self.sever_peer(base, now_ms() + self.viol_cfg.window_ms);
                    true
                } else {
                    false
                }
            }
            None => {
                eprintln!("[mesh] reject from peer {base}: {reason}");
                let banned = self.record_violation(peer_ip);
                if banned {
                    self.sever_peer(base, 0);
                }
                banned
            }
        }
    }

    fn record_violation(&mut self, ip: &str) -> bool {
        if self.ip_to_identity.contains_key(ip) {
            return false;
        }
        let now = now_ms();
        let n = if let Some(entry) = self.violations.get_mut(ip) {
            if entry.1 < now {
                *entry = (1, now + self.viol_cfg.window_ms)
            } else {
                entry.0 += 1
            }
            entry.0
        } else {
            self.violations.insert(ip.to_string(), (1, now + self.viol_cfg.window_ms));
            1
        };
        if n >= self.viol_cfg.max_violations && !self.banned.contains_key(ip) {
            self.banned.insert(ip.to_string(), now + self.viol_cfg.ban_ms);
            self.save_bans();
            eprintln!(
                "[relay] BLOCKING ip {ip} for {}h ({n} violations in window)",
                self.viol_cfg.ban_ms / 3600000
            );
            return true;
        }
        false
    }
}


async fn handle_conn(stream: TcpStream, star: Arc<std::sync::Mutex<Star>>, trust_proxy: bool) {
    let sock_ip = stream
        .peer_addr()
        .ok()
        .map(|a| a.ip().to_string())
        .unwrap_or_default();

    let mesh_cap = star.lock().unwrap().cfg.max_payload.saturating_mul(8).max(2 * 1024 * 1024);
    let max_payload = star.lock().unwrap().cfg.max_payload;
    let mut ws_cfg = WebSocketConfig::default();
    ws_cfg.max_message_size = Some(mesh_cap);
    ws_cfg.max_frame_size = Some(mesh_cap);

    let mut path = String::new();
    let mut xri: Option<String> = None;
    let ws = match accept_hdr_async_with_config(
        stream,
        |req: &Request, resp: Response| {
            path = req.uri().path().to_string();
            xri = req
                .headers()
                .get("x-real-ip")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_string());
            Ok(resp)
        },
        Some(ws_cfg),
    )
    .await
    {
        Ok(ws) => ws,
        Err(_) => return,
    };
    if path.is_empty() {
        return;
    }
    let ip = if trust_proxy {
        xri.as_deref()
            .and_then(|s| s.parse::<std::net::IpAddr>().ok())
            .map(|a| a.to_string())
            .unwrap_or(sock_ip)
    } else {
        sock_ip
    };
    let (mut ws_tx, mut ws_rx) = ws.split();

    let (banned, too_many) = {
        let mut guard = star.lock().unwrap();
        if guard.is_banned(&ip) {
            (true, false)
        } else {
            let cur = guard.conns_per_ip.get(&ip).copied().unwrap_or(0);
            if cur >= guard.cfg.max_conns_per_ip && !guard.ip_to_identity.contains_key(&ip) {
                (false, true)
            } else {
                guard.conns_per_ip.insert(ip.clone(), cur + 1);
                (false, false)
            }
        }
    };
    if banned {
        let _ = ws_tx
            .send(Message::Close(Some(CloseFrame {
                code: CloseCode::Bad(4403),
                reason: "blocked".into(),
            })))
            .await;
        return;
    }
    if too_many {
        let _ = ws_tx
            .send(Message::Close(Some(CloseFrame {
                code: CloseCode::Bad(4429),
                reason: "too many connections".into(),
            })))
            .await;
        return;
    }
    struct ConnGuard {
        star: Arc<std::sync::Mutex<Star>>,
        ip: String,
    }
    impl Drop for ConnGuard {
        fn drop(&mut self) {
            if let Ok(mut g) = self.star.lock() {
                if let Some(n) = g.conns_per_ip.get_mut(&self.ip) {
                    if *n <= 1 {
                        g.conns_per_ip.remove(&self.ip);
                    } else {
                        *n -= 1;
                    }
                }
            }
        }
    }
    let _conn_guard = ConnGuard {
        star: Arc::clone(&star),
        ip: ip.clone(),
    };

    if path == "/__mesh" {
        handle_mesh_control(ws_tx, ws_rx, star, ip).await;
        return;
    }
    if parse_room_name(&path).is_none() {
        let _ = ws_tx
            .send(Message::Close(Some(CloseFrame {
                code: CloseCode::Bad(4404),
                reason: "unknown room".into(),
            })))
            .await;
        return;
    }

    let (tx, mut rx) = mpsc::channel::<Outbound>(128);
    let mut conn_id: u64;
    let state_b64: String;
    let pow_floor: u32;
    {
        let mut guard = star.lock().unwrap();
        let room = guard.room_for(&path);
        conn_id = rand::random::<u64>();
        while room.clients.contains_key(&conn_id) {
            conn_id = rand::random::<u64>();
        }
        room.clients.insert(conn_id, tx.clone());
        state_b64 = B64.encode(yrs_encode_state(&room.doc));
        pow_floor = guard.floor_for(&ip);
    }
    let _ = ws_tx
        .send(Message::Text(json!({ "t": "state", "d": state_b64, "pow": pow_floor }).to_string()))
        .await;

    let ws_tx_for_writer = ws_tx;
    let writer = tokio::spawn(async move {
        let mut sink = ws_tx_for_writer;
        while let Some(m) = rx.recv().await {
            match m {
                Outbound::Text(s) => {
                    if sink.send(Message::Text(s)).await.is_err() {
                        break;
                    }
                }
                Outbound::Close(code) => {
                    let _ = sink
                        .send(Message::Close(Some(CloseFrame {
                            code: if code == 1009 {
                                CloseCode::Size
                            } else {
                                CloseCode::Bad(code)
                            },
                            reason: "".into(),
                        })))
                        .await;
                    break;
                }
            }
        }
    });

    'read: while let Some(res_msg) = ws_rx.next().await {
        let msg = match res_msg {
            Ok(m) => m,
            Err(WsError::Capacity(_)) => {
                let _banned_now = star.lock().unwrap().reject_writer(&ip, "message too large");
                let _ = tx.try_send(Outbound::Close(1009));
                break 'read;
            }
            Err(_) => break 'read,
        };
        let text = match &msg {
            Message::Close(_) => break 'read,
            Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => continue,
            Message::Text(t) => t.clone(),
            Message::Binary(b) => String::from_utf8_lossy(b).into_owned(),
        };
        let cap = {
            let star = star.lock().unwrap();
            if star.ip_to_identity.contains_key(&ip) {
                star.cfg.max_payload.saturating_mul(8).max(2 * 1024 * 1024)
            } else {
                max_payload
            }
        };
        if text.len() > cap {
            let _banned_now = star.lock().unwrap().reject_writer(&ip, "message too large");
            let _ = tx.try_send(Outbound::Close(1009));
            break 'read;
        }
        let msg: Value = match serde_json::from_str(&text) {
            Ok(m) => m,
            Err(_) => {
                let banned_now = star.lock().unwrap().reject_writer(&ip, "malformed message");
                send_out(&tx, &json!({ "t": "err", "r": "malformed message" }));
                if banned_now {
                    let _ = tx.try_send(Outbound::Close(4403));
                    break 'read;
                }
                continue;
            }
        };
        let t = msg.get("t").and_then(|x| x.as_str()).unwrap_or("");

        if t != "hello" && t != "update" {
            continue;
        }
        let d_str = msg.get("d").and_then(|x| x.as_str()).unwrap_or("");
        if d_str.is_empty() {
            if t == "update" {
                let _ = tx.try_send(Outbound::Text(json!({ "t": "ack" }).to_string()));
            }
            continue;
        }
        let update = match B64.decode(d_str) {
            Ok(u) if !u.is_empty() => u,
            Ok(_) => {
                if t == "update" {
                    let _ = tx.try_send(Outbound::Text(json!({ "t": "ack" }).to_string()));
                }
                continue;
            }
            Err(_) => {
                let banned_now = star.lock().unwrap().reject_writer(&ip, "malformed update (invalid base64)");
                let pow = star.lock().unwrap().floor_for(&ip);
                send_out(&tx, &json!({ "t": "err", "r": "malformed update (invalid base64)", "pow": pow }));
                if banned_now {
                    let _ = tx.try_send(Outbound::Close(4403));
                    break 'read;
                }
                continue;
            }
        };

        let reason = {
            let mut guard = star.lock().unwrap();
            let jid = guard.ip_to_identity.get(&ip).cloned();
            guard.apply_update(&path, &update, Some(conn_id), Some(ip.as_str()), jid.as_deref())
        };
        if let Some(r) = reason {
            if r.contains("is immutable (a stored value was replaced)") {
                eprintln!("[relay] refuse (no violation) from {ip}: {r}");
                let pow = star.lock().unwrap().floor_for(&ip);
                send_out(&tx, &json!({ "t": "err", "r": r, "pow": pow }));
                continue;
            }
            let (banned_now, pow) = {
                let mut guard = star.lock().unwrap();
                let jid = guard.ip_to_identity.get(&ip).cloned();
                match jid {
                    Some(jid) => {
                        guard.reject_peer(&ip, &jid, &r);
                        (false, guard.floor_for_jid(&jid))
                    }
                    None => guard.reject_write(&ip, &r),
                }
            };
            send_out(&tx, &json!({ "t": "err", "r": r, "pow": pow }));
            if banned_now {
                let _ = tx.try_send(Outbound::Close(4403));
                break 'read;
            }
            continue;
        }
        if t == "update" {
            let _ = tx.try_send(Outbound::Text(json!({ "t": "ack" }).to_string()));
        }
    }

    {
        let mut guard = star.lock().unwrap();
        let mut evict = false;
        let in_mesh = guard
            .mesh
            .conns
            .iter()
            .any(|k| k.split_once('|').is_some_and(|(_, r)| r == path));
        if let Some(room) = guard.rooms.get_mut(&path) {
            room.clients.remove(&conn_id);
            if room.clients.is_empty() && room.known.is_empty() && !in_mesh && !room.file.exists() {
                evict = true;
            }
        }
        if evict {
            guard.rooms.remove(&path);
        }
    }
    drop(tx);
    let _ = writer.await;
}

fn send_out(tx: &mpsc::Sender<Outbound>, v: &Value) {
    let _ = tx.try_send(Outbound::Text(v.to_string()));
}

fn is_structural(reason: &str) -> bool {
    reason.contains("is not a valid envelope")
        || reason.contains("is not an envelope")
        || reason.contains("no verification header")
        || reason.contains("signature is invalid")
        || reason.contains("verification header does not match")
        || reason.contains("cell is not a map")
        || reason.contains("cell has no init")
        || reason.contains("rev is not a map")
        || reason.contains("malformed update")
}



fn parse_cidr(s: &str) -> Option<(u32, u32)> {
    let (host, len) = match s.trim().split_once('/') {
        Some((h, l)) => (h, l.parse::<u32>().ok()?),
        None => (s.trim(), 32),
    };
    let ip: std::net::Ipv4Addr = host.parse().ok()?;
    if len > 32 {
        return None;
    }
    let mask = if len == 0 {
        0
    } else {
        !0u32 << (32 - len)
    };
    Some((u32::from(ip) & mask, mask))
}

fn is_private_ip(ip: &std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v) => {
            let o = v.octets();
            o[0] == 0
                || o[0] == 127
                || o[0] == 10
                || (o[0] == 100 && (64..=127).contains(&o[1]))
                || (o[0] == 169 && o[1] == 254)
                || (o[0] == 172 && (16..=31).contains(&o[1]))
                || (o[0] == 192 && o[1] == 168)
        }
        std::net::IpAddr::V6(v) => {
            if let Some(v4) = v.to_ipv4_mapped() {
                return is_private_ip(&std::net::IpAddr::V4(v4));
            }
            let o = v.octets();
            o == [0u8; 16]
                || (o[0..15] == [0u8; 15] && o[15] == 1)
                || (o[0] & 0xfe) == 0xfc
                || (o[0] == 0xfe && (o[1] & 0xc0) == 0x80)
        }
    }
}

fn in_trusted_cidrs(ip: &std::net::IpAddr, trusted: &[(u32, u32)]) -> bool {
    match ip {
        std::net::IpAddr::V4(v) => {
            let n = u32::from(*v);
            trusted.iter().any(|(net, mask)| (n & mask) == *net)
        }
        _ => false,
    }
}

fn dial_guard(base: &str, trusted: &[(u32, u32)]) -> Option<&'static str> {
    let rest = match base.strip_prefix("ws://").or_else(|| base.strip_prefix("wss://")) {
        Some(r) => r,
        None => return Some("not ws(s)"),
    };
    let authority = rest.split('/').next().unwrap_or("");
    if authority.contains('@') {
        return Some("credentials in url");
    }
    let host_raw = if let Some(after_open) = authority.strip_prefix('[') {
        match after_open.split_once(']') {
            Some((h, _)) => h,
            None => return Some("bad ipv6 host"),
        }
    } else {
        authority.split(':').next().unwrap_or("")
    };
    let host = host_raw.to_ascii_lowercase();
    if host.is_empty() {
        return Some("no host");
    }
    if host == "localhost" || host.ends_with(".localhost") {
        return Some("localhost");
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if is_private_ip(&ip) && !in_trusted_cidrs(&ip, trusted) {
            return Some("private ip");
        }
    }
    None
}


enum JoinWait {
    Joined(Value),
    Dropped,
    TimedOut,
}

enum MineOrClose {
    Mined((Value, String, String, String)),
    Closed,
}

async fn mine_or_close(
    star: Arc<std::sync::Mutex<Star>>,
    aid: &str,
    min_floor: u32,
    ws_rx: &mut futures_util::stream::SplitStream<
        tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
    >,
) -> MineOrClose {
    let mine = cert_for(star, aid, min_floor, None);
    tokio::pin!(mine);
    loop {
        tokio::select! {
            c = &mut mine => {
                return match c {
                    Some(c) => MineOrClose::Mined(c),
                    None => MineOrClose::Closed,
                };
            }
            m = ws_rx.next() => {
                match m {
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return MineOrClose::Closed,
                    Some(Ok(Message::Text(_))) => return MineOrClose::Closed,
                    Some(Ok(_)) => continue,
                }
            }
        }
    }
}

async fn cert_for(star: Arc<std::sync::Mutex<Star>>, aid: &str, min_floor: u32, should_stop: Option<Arc<AtomicBool>>) -> Option<(Value, String, String, String)> {
    let now = now_ms();
    let (id, lease_ms, floor) = {
        let s = star.lock().unwrap();
        let floor = s.cfg.join_bits.max(min_floor);
        if let Some(c) = s.cert_cache.get(aid) {
            if c.0.get("exp").and_then(|e| e.as_u64()).unwrap_or(0) > now + 60000 && leading_zero_bits(&c.1) >= floor {
                return Some((c.0.clone(), c.1.clone(), c.2.clone(), c.3.clone()));
            }
        }
        (s.identity.clone(), s.cfg.join_lease_ms, floor)
    };
    let c = identity::mine_join_cert(&id, aid, floor, lease_ms, should_stop).await?;
    star.lock().unwrap().cert_cache.insert(aid.to_string(), c.clone());
    Some(c)
}

fn ensure_mesh_room_conn(star: &Arc<std::sync::Mutex<Star>>, base: &str, name: &str) {
    if base.is_empty() || !base.starts_with("ws://") && !base.starts_with("wss://") {
        return;
    }
    let started = star.lock().unwrap().mesh_ensure_room(base, name);
    if let Some((conn_id, rx)) = started {
        tokio::spawn(mesh_room_conn(
            star.clone(),
            base.to_string(),
            name.to_string(),
            conn_id,
            rx,
        ));
    }
}

async fn mesh_room_conn(
    star: Arc<std::sync::Mutex<Star>>,
    base: String,
    name: String,
    conn_id: u64,
    mut rx: mpsc::Receiver<Outbound>,
) {
    let drop_it = |star: &Arc<std::sync::Mutex<Star>>| {
        star.lock().unwrap().mesh_drop_room(&base, &name, conn_id);
    };
    let ws = match connect_async(format!("{base}{name}")).await {
        Ok((ws, _)) => ws,
        Err(_) => {
            drop_it(&star);
            return;
        }
    };
    let peer_ip = match ws.get_ref() {
        tokio_tungstenite::MaybeTlsStream::Plain(s) => s
            .peer_addr()
            .ok()
            .map(|a| a.ip().to_string()),
        _ => None,
    }
    .unwrap_or_default();
    let (mut ws_tx, mut ws_rx) = ws.split();
    let mut sever_rx = star.lock().unwrap().mesh.sever_tx.subscribe();
    let mut state_seen = false;

    loop {
        tokio::select! {
            out = rx.recv() => {
                match out {
                    Some(Outbound::Text(t)) => {
                        if ws_tx.send(Message::Text(t)).await.is_err() { break; }
                    }
                    Some(Outbound::Close(code)) => {
                        let _ = ws_tx
                            .send(Message::Close(Some(CloseFrame {
                                code: if code == 1009 {
                                    CloseCode::Size
                                } else {
                                    CloseCode::Bad(code)
                                },
                                reason: "blocked".into(),
                            })))
                            .await;
                        break;
                    }
                    None => break,
                }
            }
            msg = ws_rx.next() => {
                let text = match msg {
                    Some(Ok(Message::Text(t))) => t,
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => continue,
                };
                let mesh_cap = star.lock().unwrap().cfg.max_payload.saturating_mul(8).max(2 * 1024 * 1024);
                if text.len() > mesh_cap {
                    eprintln!("[mesh] {base} sent an oversized message");
                    let _severed = star.lock().unwrap().mesh_peer_violation(&base, &peer_ip, "message too large");
                    let _ = ws_tx
                        .send(Message::Close(Some(CloseFrame {
                            code: CloseCode::Size,
                            reason: "".into(),
                        })))
                        .await;
                    break;
                }
                let v: Value = match serde_json::from_str(&text) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let t = v.get("t").and_then(|t| t.as_str()).unwrap_or_default();
                if t == "ack" {
                    continue;
                }
                if t == "err" {
                    eprintln!(
                        "[mesh] {base} rejected our update to {name}: {}",
                        v.get("r").and_then(|r| r.as_str()).unwrap_or("?")
                    );
                    continue;
                }
                if t != "state" && t != "update" {
                    continue;
                }
                let bytes = match v.get("d").and_then(|d| d.as_str()).and_then(|s| B64.decode(s).ok()) {
                    Some(b) if !b.is_empty() => b,
                    _ => continue,
                };
                let reason = {
                    let mut guard = star.lock().unwrap();
                    let jid = guard.mesh.peer_jids.get(&base).cloned();
                    guard.apply_update(&name, &bytes, Some(conn_id), None, jid.as_deref())
                };
                if let Some(r) = reason {
                    if r.contains("is immutable (a stored value was replaced)") {
                        eprintln!("[mesh] refuse (no violation) from peer {base}: {r}");
                        continue;
                    }
                    if star.lock().unwrap().mesh_peer_violation(&base, &peer_ip, &r) {
                        break;
                    }
                    continue;
                }
                if t == "state" && !state_seen {
                    state_seen = true;
                    let sv = {
                        let scratch = Doc::new();
                        let _ = yrs_apply_update(&scratch, &bytes);
                        let txn = scratch.transact();
                        txn.state_vector()
                    };
                    let delta = star.lock().unwrap().mesh_room_delta(&name, &sv);
                    if !delta.is_empty() {
                        let _ = ws_tx
                            .send(Message::Text(json!({ "t": "update", "d": B64.encode(&delta) }).to_string()))
                            .await;
                    }
                }
            }
            sev = sever_rx.recv() => {
                match sev {
                    Ok(b) if b == base => break,
                    Ok(_) => {}
                    Err(_) => {
                        if star.lock().unwrap().is_severed(&base) {
                            break;
                        }
                    }
                }
            }
        }
    }
    drop_it(&star);
}

async fn wait_for_join<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + std::marker::Unpin>(
    ws_rx: &mut futures_util::stream::SplitStream<tokio_tungstenite::WebSocketStream<S>>,
    timeout_ms: u64,
) -> JoinWait {
    match tokio::time::timeout(Duration::from_millis(timeout_ms), async {
        loop {
            match ws_rx.next().await {
                Some(Ok(Message::Text(t))) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&t) {
                        if v.get("t").and_then(|t| t.as_str()) == Some("join") {
                            return Some(v);
                        }
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return None,
                Some(Ok(_)) => continue,
            }
        }
    })
    .await
    {
        Ok(Some(v)) => JoinWait::Joined(v),
        Ok(None) => JoinWait::Dropped,
        Err(_) => JoinWait::TimedOut,
    }
}

async fn handle_mesh_control(
    mut ws_tx: futures_util::stream::SplitSink<
        tokio_tungstenite::WebSocketStream<TcpStream>,
        Message,
    >,
    mut ws_rx: futures_util::stream::SplitStream<
        tokio_tungstenite::WebSocketStream<TcpStream>,
    >,
    star: Arc<std::sync::Mutex<Star>>,
    ip: String,
) {
    let admitted = {
        let mut s = star.lock().unwrap();
        if s.pending_joins >= s.cfg.max_pending_joins {
            false
        } else {
            s.pending_joins += 1;
            true
        }
    };
    if !admitted {
        eprintln!("[mesh] join limit: refusing {} (at pending cap)", ip);
        let _ = ws_tx
            .send(Message::Close(Some(CloseFrame {
                code: CloseCode::Bad(4405),
                reason: "join limit".into(),
            })))
            .await;
        return;
    }
    let my_fp = star.lock().unwrap().identity.fp.clone();
    let join_timeout_ms = star.lock().unwrap().cfg.join_timeout_ms;
    let _ = ws_tx
        .send(Message::Text(json!({ "t": "hi", "id": my_fp }).to_string()))
        .await;

    let mut reminted = false;
    let my_gen: u64 = 'join: loop {
        let v = match wait_for_join(&mut ws_rx, join_timeout_ms).await {
            JoinWait::Joined(v) => v,
            JoinWait::Dropped => {
                { let mut s = star.lock().unwrap(); s.pending_joins = s.pending_joins.saturating_sub(1); }
                return;
            }
            JoinWait::TimedOut => {
                { let mut s = star.lock().unwrap(); s.pending_joins = s.pending_joins.saturating_sub(1); }
                let _ = ws_tx
                    .send(Message::Close(Some(CloseFrame {
                        code: CloseCode::Bad(4405),
                        reason: "join timeout".into(),
                    })))
                    .await;
                return;
            }
        };
        let (cert_jid, floor) = {
            let s = star.lock().unwrap();
            let cert_jid = v.get("cert")
                .and_then(|c| c.get("fp"))
                .and_then(|j| j.as_str())
                .unwrap_or("")
                .to_string();
            let floor = if cert_jid.is_empty() {
                s.cfg.join_bits
            } else {
                s.join_floor_for(&cert_jid)
            };
            (cert_jid, floor)
        };
        match identity::verify_join_cert(&v, &my_fp, floor) {
            identity::JoinVerdict::Ok => {
                let gen = {
                    let mut s = star.lock().unwrap();
                    s.mesh.control_gen = s.mesh.control_gen.wrapping_add(1);
                    let gen = s.mesh.control_gen;
                    if !cert_jid.is_empty() {
                        s.ip_to_identity.insert(ip.clone(), cert_jid.clone());
                        s.ip_to_identity_gen.insert(ip.clone(), gen);
                    }
                    s.pending_joins = s.pending_joins.saturating_sub(1);
                    gen
                };
                break 'join gen;
            }
            identity::JoinVerdict::PowOnly => {
                if reminted {
                    eprintln!("[mesh] join refused ({ip}): join cert needs >= {floor} proof-of-work bits");
                    { let mut s = star.lock().unwrap(); s.pending_joins = s.pending_joins.saturating_sub(1); }
                    let _ = ws_tx
                        .send(Message::Close(Some(CloseFrame {
                            code: CloseCode::Bad(4404),
                            reason: format!("join cert needs >= {floor} proof-of-work bits").into(),
                        })))
                        .await;
                    return;
                }
                reminted = true;
                eprintln!("[mesh] join escalated ({ip}): demanding >= {floor} bits");
                let _ = ws_tx
                    .send(Message::Text(json!({
                        "t": "join-err",
                        "r": format!("join cert needs >= {floor} proof-of-work bits"),
                        "pow": floor,
                    })
                    .to_string()))
                    .await;
                continue 'join;
            }
            identity::JoinVerdict::Reject(reason) => {
                eprintln!("[mesh] join refused ({ip}): {reason}");
                { let mut s = star.lock().unwrap(); s.pending_joins = s.pending_joins.saturating_sub(1); }
                let _ = ws_tx
                    .send(Message::Close(Some(CloseFrame {
                        code: CloseCode::Bad(4404),
                        reason: reason.into(),
                    })))
                    .await;
                return;
            }
        }
    };

    let announce = |star: &Arc<std::sync::Mutex<Star>>| -> Value {
        let (rooms, own_base, ps) = star.lock().unwrap().mesh_info();
        json!({ "t": "rooms", "rs": rooms, "b": own_base, "ps": ps })
    };
    let _ = ws_tx.send(Message::Text(announce(&star).to_string())).await;
    let mut peer_base: Option<String> = None;
    let mut sever_rx = star.lock().unwrap().mesh.sever_tx.subscribe();
    loop {
        tokio::select! {
            msg = ws_rx.next() => {
                let text = match msg {
                    Some(Ok(Message::Text(t))) => t,
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => continue,
                };
                if text.len() > star.lock().unwrap().cfg.max_payload {
                    eprintln!("[mesh] control peer {ip} sent an oversized message");
                    let banned_now = star.lock().unwrap().reject_writer(&ip, "message too large");
                    if banned_now {
                        if let Some(b) = peer_base.clone() {
                            star.lock().unwrap().sever_peer(&b, 0);
                        }
                    }
                    let _ = ws_tx
                        .send(Message::Close(Some(CloseFrame {
                            code: CloseCode::Size,
                            reason: "".into(),
                        })))
                        .await;
                    break;
                }
                let v: Value = match serde_json::from_str(&text) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                match v.get("t").and_then(|t| t.as_str()) {
                    Some("rooms") => {
                        let mut can_dial_peer = false;
                        if let Some(b) = v.get("b").and_then(|b| b.as_str()) {
                            let mut s = star.lock().unwrap();
                            s.mesh.ip_to_base.insert(ip.clone(), (b.to_string(), my_gen));
                            s.mesh.known.insert(b.to_string(), now_ms());
                            can_dial_peer = s.mesh.discover && dial_guard(b, &s.mesh.trusted).is_none();
                            peer_base = Some(b.to_string());
                        }
                        if can_dial_peer {
                            if let Some(base) = peer_base.clone() {
                                let rs = v
                                    .get("rs")
                                    .and_then(|rs| rs.as_array())
                                    .map(|a| {
                                        a.iter()
                                            .filter_map(|x| x.as_str())
                                            .map(|s| s.to_string())
                                            .collect::<Vec<_>>()
                                    })
                                    .unwrap_or_default();
                                for name in rs {
                                    ensure_mesh_room_conn(&star, &base, &name);
                                }
                            }
                        }
                        let ps: Vec<String> = v
                            .get("ps")
                            .and_then(|ps| ps.as_array())
                            .map(|a| {
                                a.iter()
                                    .filter_map(|x| x.as_str())
                                    .map(|s| s.to_string())
                                    .collect::<Vec<_>>()
                            })
                            .unwrap_or_default();
                        let to_dial = star.lock().unwrap().consider_gossip(&ps);
                        let own = star.lock().unwrap().mesh.own_base.clone();
                        for b in to_dial {
                            spawn_dialer(star.clone(), b, own.clone());
                        }
                        let _ = ws_tx.send(Message::Text(announce(&star).to_string())).await;
                    }
                    Some("room") => {
                        if let (Some(base), Some(r)) = (
                            peer_base.clone(),
                            v.get("r").and_then(|r| r.as_str()),
                        ) {
                            let ok = {
                                let s = star.lock().unwrap();
                                s.mesh.discover && dial_guard(&base, &s.mesh.trusted).is_none()
                            };
                            if ok {
                                ensure_mesh_room_conn(&star, &base, r);
                            }
                        }
                    }
                    _ => {}
                }
            }
            sev = sever_rx.recv() => {
                match sev {
                    Ok(b) => {
                        if peer_base.as_deref() == Some(b.as_str()) {
                            break;
                        }
                    }
                    Err(_) => {
                        if let Some(pb) = &peer_base {
                            if star.lock().unwrap().is_severed(pb) {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
    {
        let mut s = star.lock().unwrap();
        if s.ip_to_identity_gen.get(&ip).copied() == Some(my_gen) {
            s.ip_to_identity.remove(&ip);
            s.ip_to_identity_gen.remove(&ip);
        }
        if s.mesh.ip_to_base.get(&ip).map(|(_, g)| *g) == Some(my_gen) {
            s.mesh.ip_to_base.remove(&ip);
        }
    }
}

fn spawn_dialer(star: Arc<std::sync::Mutex<Star>>, peer: String, own_base: Option<String>) {
    tokio::spawn(mesh_dialer(star, peer, own_base));
}

async fn mesh_dialer(star: Arc<std::sync::Mutex<Star>>, peer: String, own_base: Option<String>) {
    {
        let s = star.lock().unwrap();
        if !s.mesh.configured.contains(&peer) {
            if let Some(why) = dial_guard(&peer, &s.mesh.trusted) {
                eprintln!("[mesh] not dialing {peer}: {why}");
                return;
            }
        }
    }
    let mut retry: u64 = 0;
    let mut sever_rx = star.lock().unwrap().mesh.sever_tx.subscribe();
    loop {
        star.lock().unwrap().mesh.known.insert(peer.clone(), now_ms());
        let temp_wait_ms: Option<u64> = {
            let s = star.lock().unwrap();
            if s.mesh.severed.contains(&peer) {
                return;
            }
            s.mesh
                .severed_until
                .get(&peer)
                .copied()
                .filter(|u| *u > now_ms())
                .map(|u| u - now_ms())
        };
        if let Some(wait) = temp_wait_ms {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            continue;
        }
        let ws = match connect_async(format!("{peer}/__mesh")).await {
            Ok((ws, _)) => {
                retry = 0;
                star.lock().unwrap().mesh.live_controls.insert(peer.clone());
                ws
            }
            Err(_) => {
                star.lock().unwrap().mesh.failed.insert(peer.clone(), now_ms());
                let delay = Duration::from_millis(1000u64.saturating_mul(1u64 << retry.min(5)));
                retry += 1;
                tokio::time::sleep(delay).await;
                continue;
            }
        };
        let (mut ws_tx, mut ws_rx) = ws.split();
        let join_timeout_ms = star.lock().unwrap().cfg.join_timeout_ms;
        let aid = match tokio::time::timeout(Duration::from_millis(join_timeout_ms), async {
            loop {
                match ws_rx.next().await {
                    Some(Ok(Message::Text(t))) => {
                        if let Ok(v) = serde_json::from_str::<Value>(&t) {
                            if v.get("t").and_then(|t| t.as_str()) == Some("hi") {
                                if let Some(id) = v.get("id").and_then(|i| i.as_str()) {
                                    if is_lower_hex(id, 16) {
                                        return Ok(id.to_string());
                                    }
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Err(()),
                    Some(Ok(_)) => continue,
                }
            }
        })
        .await
        {
            Ok(Ok(id)) => id,
            _ => {
                star.lock().unwrap().mesh.live_controls.remove(&peer);
                retry += 1;
                let delay = Duration::from_millis(1000u64.saturating_mul(1u64 << retry.min(5)));
                tokio::time::sleep(delay).await;
                continue;
            }
        };
        {
            let mut s = star.lock().unwrap();
            s.mesh.peer_jids.insert(peer.clone(), aid.clone());
        }
        let min_floor = star.lock().unwrap().floor_cache.get(&aid).copied().unwrap_or(0);
        let (cert, digest, sig, pq_sig) = match mine_or_close(star.clone(), &aid, min_floor, &mut ws_rx).await {
            MineOrClose::Mined(c) => c,
            MineOrClose::Closed => {
                star.lock().unwrap().mesh.live_controls.remove(&peer);
                retry += 1;
                let delay = Duration::from_millis(1000u64.saturating_mul(1u64 << retry.min(5)));
                tokio::time::sleep(delay).await;
                continue;
            }
        };
        let _ = ws_tx
            .send(Message::Text(
                json!({ "t": "join", "cert": cert, "digest": digest, "sig": sig, "pqSig": pq_sig }).to_string(),
            ))
            .await;
        let _ = ws_tx
            .send(Message::Text({
                let (rooms, ob, ps) = star.lock().unwrap().mesh_info();
                json!({ "t": "rooms", "rs": rooms, "b": ob, "ps": ps })
            }
            .to_string()))
            .await;
        let mut reminted = false;

        let mut iv = interval(Duration::from_secs(5));
        iv.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let _ = iv.tick().await;
        let mut new_room = star.lock().unwrap().new_room_tx.subscribe();

        loop {
            tokio::select! {
                msg = ws_rx.next() => {
                    let text = match msg {
                        Some(Ok(Message::Text(t))) => t,
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                        Some(Ok(_)) => continue,
                    };
                    let v: Value = match serde_json::from_str(&text) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };
                    match v.get("t").and_then(|t| t.as_str()) {
                        Some("join-err") => {
                            if reminted {
                                break;
                            }
                            reminted = true;
                            let demanded = v.get("pow").and_then(|p| p.as_u64()).unwrap_or(0) as u32;
                            if demanded > 0 {
                                star.lock().unwrap().floor_cache.insert(aid.clone(), demanded);
                            }
                            eprintln!("[mesh] join-err from {peer}: re-minting at >= {demanded} bits");
                            match mine_or_close(star.clone(), &aid, demanded, &mut ws_rx).await {
                                MineOrClose::Mined((cert, digest, sig, pq_sig)) => {
                                    let _ = ws_tx
                                        .send(Message::Text(
                                            json!({ "t": "join", "cert": cert, "digest": digest, "sig": sig, "pqSig": pq_sig }).to_string(),
                                        ))
                                        .await;
                                }
                                MineOrClose::Closed => break,
                            }
                            continue;
                        }
                        Some("rooms") => {
                            let announced = v
                                .get("b")
                                .and_then(|b| b.as_str())
                                .map(|s| s.to_string());
                            let base = match announced {
                                Some(b) if b == peer => b,
                                Some(b) => {
                                    let allowed = {
                                        let s = star.lock().unwrap();
                                        dial_guard(&b, &s.mesh.trusted).is_none()
                                    };
                                    if allowed { b } else { peer.clone() }
                                }
                                None => peer.clone(),
                            };
                            let rs = v
                                .get("rs")
                                .and_then(|rs| rs.as_array())
                                .map(|a| {
                                    a.iter()
                                        .filter_map(|x| x.as_str())
                                        .map(|s| s.to_string())
                                        .collect::<Vec<_>>()
                                })
                                .unwrap_or_default();
                            for name in rs {
                                ensure_mesh_room_conn(&star, &base, &name);
                            }
                            let ps: Vec<String> = v
                                .get("ps")
                                .and_then(|ps| ps.as_array())
                                .map(|a| {
                                    a.iter()
                                        .filter_map(|x| x.as_str())
                                        .map(|s| s.to_string())
                                        .collect::<Vec<_>>()
                                })
                                .unwrap_or_default();
                            let to_dial = star.lock().unwrap().consider_gossip(&ps);
                            for b in to_dial {
                                spawn_dialer(star.clone(), b, own_base.clone());
                            }
                            if base != peer {
                                {
                                    let mut s = star.lock().unwrap();
                                    s.mesh.known.remove(&peer);
                                    s.mesh.known.insert(base.clone(), now_ms());
                                    s.mesh.live_controls.remove(&peer);
                                }
                                spawn_dialer(star.clone(), base, own_base.clone());
                                return;
                            }
                        }
                        Some("room") => {
                            if let Some(r) = v.get("r").and_then(|r| r.as_str()) {
                                ensure_mesh_room_conn(&star, &peer, r);
                            }
                        }
                        _ => {}
                    }
                }
                _ = iv.tick() => {
                    let v = {
                        let (rooms, ob, ps) = star.lock().unwrap().mesh_info();
                        json!({ "t": "rooms", "rs": rooms, "b": ob, "ps": ps })
                    };
                    if ws_tx.send(Message::Text(v.to_string())).await.is_err() {
                        break;
                    }
                }
                name = new_room.recv() => {
                    match name {
                        Ok(name) => ensure_mesh_room_conn(&star, &peer, &name),
                        Err(_) => break,
                    }
                }
                sev = sever_rx.recv() => {
                    match sev {
                        Ok(b) if b == peer => { break; }
                        Ok(_) => {}
                        Err(_) => {
                            if star.lock().unwrap().is_severed(&peer) { break; }
                        }
                    }
                }
            }
        }
        star.lock().unwrap().mesh.live_controls.remove(&peer);
        retry += 1;
    }
}



#[tokio::main]
async fn main() {
    let env = |k: &str, d: u64| std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d);
    let port = env("KEYSLOTS_RELAY_PORT", 4500);
    let host = std::env::var("KEYSLOTS_RELAY_HOST").ok().unwrap_or_else(|| "0.0.0.0".into());
    let data_dir = std::env::var("KEYSLOTS_RELAY_DATA")
        .ok()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("data"));
    let cfg = Cfg {
        pow_bits: env("KEYSLOTS_RELAY_POW_BITS", 12) as u32,
        pow_raise_cap: env("KEYSLOTS_RELAY_POW_RAISE_CAP", 16) as u32,

        max_links: env("KEYSLOTS_RELAY_MAX_LINKS", 100000) as usize,
        max_payload: env("KEYSLOTS_RELAY_MAX_PAYLOAD", 262144) as usize,
        max_conns_per_ip: env("KEYSLOTS_RELAY_MAX_CONNS_PER_IP", 64) as usize,
        join_bits: env("KEYSLOTS_RELAY_JOIN_BITS", 22) as u32,
        join_lease_ms: env("KEYSLOTS_RELAY_JOIN_LEASE_MS", 3600000),
        join_timeout_ms: env("KEYSLOTS_RELAY_JOIN_TIMEOUT_MS", 120000),
        max_pending_joins: env("KEYSLOTS_RELAY_JOIN_MAX_PENDING", 8),
    };
    let trust_proxy =
        std::env::var("KEYSLOTS_RELAY_TRUST_PROXY").map(|v| v == "1").unwrap_or(false);
    let viol_cfg = ViolCfg {
        max_violations: env("KEYSLOTS_RELAY_MAX_VIOLATIONS", 20),
        window_ms: env("KEYSLOTS_RELAY_WINDOW_MS", 600000),
        ban_ms: env("KEYSLOTS_RELAY_BAN_MS", 86400000),
    };

    let peers: Vec<String> = std::env::var("KEYSLOTS_RELAY_PEERS")
        .ok()
        .map(|s| {
            s.split(',')
                .map(|x| x.trim().to_string())
                .filter(|x| !x.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let own_base = std::env::var("KEYSLOTS_RELAY_MESH_BASE")
        .ok()
        .filter(|s| !s.is_empty());
    let discover = std::env::var("KEYSLOTS_RELAY_MESH_DISCOVER")
        .ok()
        .as_deref()
        .map(|s| s == "1")
        .unwrap_or(false);
    let max_peers = env("KEYSLOTS_RELAY_MESH_MAX_PEERS", 8);
    let trusted: Vec<(u32, u32)> = std::env::var("KEYSLOTS_RELAY_MESH_TRUSTED_CIDRS")
        .ok()
        .map(|s| {
            s.split(',')
                .map(|x| x.trim())
                .filter(|x| !x.is_empty())
                .filter_map(parse_cidr)
                .collect()
        })
        .unwrap_or_default();
    let known: HashMap<String, u64> = peers.iter().map(|p| (p.clone(), now_ms())).collect();
    let mesh = MeshState {
        own_base: own_base.clone(),
        configured: peers.iter().cloned().collect(),
        conns: HashSet::new(),
        control_gen: 0,
        live_controls: HashSet::new(),
        discover,
        max_peers,
        trusted,
        known,
        failed: HashMap::new(),
        severed: HashSet::new(),
        severed_until: HashMap::new(),
        gossip_skipped: HashSet::new(),
        sever_tx: broadcast::channel(1024).0,
        ip_to_base: HashMap::new(),
        peer_jids: HashMap::new(),
    };

    std::fs::create_dir_all(&data_dir).ok();
    let star = Arc::new(std::sync::Mutex::new(Star::new(data_dir.clone(), cfg, viol_cfg, mesh)));
    {
        let prune_star = Arc::clone(&star);
        tokio::spawn(async move {
            let mut iv = interval(Duration::from_secs(60));
            iv.set_missed_tick_behavior(MissedTickBehavior::Delay);
            loop {
                iv.tick().await;
                if let Ok(mut s) = prune_star.lock() {
                    s.prune_maps();
                }
            }
        });
    }
    let listener = TcpListener::bind((host.as_str(), port as u16))
        .await
        .expect("bind");
    for peer in &peers {
        spawn_dialer(Arc::clone(&star), peer.clone(), own_base.clone());
    }
    eprintln!(
        "[relay] validating star (rust) listening on ws://{}:{} (data: {:?}, pow: {} bits{})",
        host,
        port,
        data_dir,
        star.lock().unwrap().cfg.pow_bits,
        if peers.is_empty() {
            "".into()
        } else {
            format!(
                ", mesh: {} peer(s){}",
                peers.len(),
                if discover { ", discovery on" } else { "" }
            )
        }
    );

    loop {
        let (stream, _peer) = match listener.accept().await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let star = Arc::clone(&star);
        let trust_proxy = trust_proxy;
        tokio::spawn(async move {
            let _ = handle_conn(stream, star, trust_proxy).await;
        });
    }
}
