use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};

const PROJECT_MAGIC: &[u8] = b"AVP1";
const PROJECT_KEY: &[u8] = b"AlpineView/project/v1|9f3c1d7a6b2e4f80|p0v8s3n6Qx7Zm2Lk";

fn rc4(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut s: [u8; 256] = [0; 256];
    for (i, v) in s.iter_mut().enumerate() {
        *v = i as u8;
    }
    let mut j: u8 = 0;
    for i in 0..256 {
        j = j.wrapping_add(s[i]).wrapping_add(key[i % key.len()]);
        s.swap(i, j as usize);
    }
    let mut out = vec![0u8; data.len()];
    let mut i: u8 = 0;
    j = 0;
    for (k, b) in data.iter().enumerate() {
        i = i.wrapping_add(1);
        j = j.wrapping_add(s[i as usize]);
        s.swap(i as usize, j as usize);
        out[k] = b ^ s[(s[i as usize].wrapping_add(s[j as usize])) as usize];
    }
    out
}

fn key_for(salt: &[u8]) -> Vec<u8> {
    let mut h = Sha256::new();
    h.update(PROJECT_KEY);
    h.update(salt);
    h.finalize().to_vec()
}

pub fn project_pack(raw: &[u8], packed: bool) -> Vec<u8> {
    let body: Vec<u8> = if packed {
        raw.to_vec()
    } else {
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::new(6));
        let _ = enc.write_all(raw);
        enc.finish().unwrap_or_default()
    };
    let salt: [u8; 16] = rand::random();
    let key = key_for(&salt);
    let enc = rc4(&key, &body);
    let mut out = Vec::with_capacity(4 + 16 + enc.len());
    out.extend_from_slice(PROJECT_MAGIC);
    out.extend_from_slice(&salt);
    out.extend_from_slice(&enc);
    out
}

pub fn project_unpack(data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() < 20 || &data[..4] != PROJECT_MAGIC {
        return Err("это не файл проекта AlpineView".to_string());
    }
    let salt = &data[4..20];
    let key = key_for(salt);
    let body = rc4(&key, &data[20..]);
    let mut dec = ZlibDecoder::new(&body[..]);
    let mut out = Vec::new();
    dec.read_to_end(&mut out).map_err(|_| "файл проекта повреждён или сохранён другой версией программы".to_string())?;
    Ok(out)
}
