use crate::state::{dirs, locks};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

fn registry_path() -> std::path::PathBuf {
    dirs().data.join("mbtiles.json")
}

pub fn mbt_registry() -> Vec<Value> {
    fs::read_to_string(registry_path())
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
}

pub fn mbt_save_registry(items: &[Value]) {
    let body = serde_json::to_string_pretty(items).unwrap_or_else(|_| "[]".to_string());
    let _ = fs::write(registry_path(), body);
}

pub struct MbtInfo {
    pub name: String,
    pub minzoom: i32,
    pub maxzoom: i32,
    pub format: String,
    pub bounds: Option<Vec<f64>>,
    pub count: i64,
    pub attribution: String,
}

pub fn open_ro(path: &str) -> Result<Connection, String> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| e.to_string())
}

pub fn mbt_info(path: &str) -> Result<MbtInfo, String> {
    let con = open_ro(path)?;
    let mut meta: HashMap<String, String> = HashMap::new();
    if let Ok(mut stmt) = con.prepare("select name, value from metadata") {
        if let Ok(rows) = stmt.query_map([], |r| {
            let k: Option<String> = r.get(0).ok();
            let v: Option<String> = r.get(1).ok();
            Ok((k.unwrap_or_default(), v.unwrap_or_default()))
        }) {
            for r in rows.flatten() {
                meta.insert(r.0.to_lowercase(), r.1);
            }
        }
    }
    let (zmin, zmax, n): (Option<i64>, Option<i64>, i64) = con
        .query_row("select min(zoom_level), max(zoom_level), count(*) from tiles", [], |r| {
            Ok((r.get(0).ok(), r.get(1).ok(), r.get(2).unwrap_or(0)))
        })
        .map_err(|e| e.to_string())?;
    let bounds = meta.get("bounds").and_then(|s| {
        let b: Vec<f64> = s.split(',').filter_map(|x| x.trim().parse::<f64>().ok()).collect();
        if b.len() == 4 { Some(b) } else { None }
    });
    let name = meta.get("name").filter(|s| !s.is_empty()).cloned().unwrap_or_else(|| {
        Path::new(path).file_stem().and_then(|s| s.to_str()).unwrap_or("map").to_string()
    });
    let minzoom = meta.get("minzoom").and_then(|s| s.trim().parse::<i32>().ok()).filter(|&v| v != 0).or(zmin.map(|v| v as i32)).unwrap_or(0);
    let maxzoom = meta.get("maxzoom").and_then(|s| s.trim().parse::<i32>().ok()).filter(|&v| v != 0).or(zmax.map(|v| v as i32)).unwrap_or(0);
    let format = meta.get("format").filter(|s| !s.is_empty()).map(|s| s.to_lowercase()).unwrap_or_else(|| "png".to_string());
    Ok(MbtInfo {
        name,
        minzoom,
        maxzoom,
        format,
        bounds,
        count: n,
        attribution: meta.get("attribution").cloned().unwrap_or_default(),
    })
}

pub fn mbt_register(path: &str, name: Option<&str>) -> Result<Value, String> {
    let path = fs::canonicalize(path)
        .map(|p| p.to_string_lossy().trim_start_matches("\\\\?\\").to_string())
        .map_err(|_| "файл не найден".to_string())?;
    if !Path::new(&path).exists() {
        return Err("файл не найден".to_string());
    }
    let info = mbt_info(&path)?;
    let nm = name.filter(|s| !s.is_empty()).map(|s| s.to_string()).unwrap_or_else(|| info.name.clone());
    let mut items = mbt_registry();
    let mut h = Sha1::new();
    h.update(path.to_lowercase().as_bytes());
    let by_path: String = h.finalize().iter().map(|b| format!("{:02x}", b)).collect::<String>().chars().take(12).collect();
    let same = items.iter().find(|x| x.get("id").and_then(|v| v.as_str()) == Some(by_path.as_str()))
        .or_else(|| items.iter().find(|x| {
            x.get("name").and_then(|v| v.as_str()) == Some(nm.as_str())
                && x.get("minzoom").and_then(|v| v.as_i64()).unwrap_or(0) == info.minzoom as i64
                && x.get("maxzoom").and_then(|v| v.as_i64()).unwrap_or(0) == info.maxzoom as i64
        }));
    let mid = same.and_then(|x| x.get("id").and_then(|v| v.as_str()).map(|s| s.to_string())).unwrap_or(by_path);
    let rec = json!({
        "id": mid, "path": path, "name": nm,
        "minzoom": info.minzoom, "maxzoom": info.maxzoom,
        "bounds": info.bounds, "format": info.format,
        "count": info.count, "attribution": info.attribution
    });
    items.retain(|x| x.get("id").and_then(|v| v.as_str()) != Some(mid.as_str()));
    items.push(rec.clone());
    mbt_save_registry(&items);
    Ok(rec)
}

pub fn mbt_tile(mid: &str, z: i32, x: i32, y: i32) -> Option<Vec<u8>> {
    let items = mbt_registry();
    let rec = items.iter().find(|r| r.get("id").and_then(|v| v.as_str()) == Some(mid))?.clone();
    let key = (mid.to_string(), z, x, y);
    if let Some(d) = locks().mbt_mem.lock().unwrap().get(&key) {
        return Some(d.clone());
    }
    let path = rec.get("path").and_then(|v| v.as_str())?.to_string();
    if !Path::new(&path).exists() {
        return None;
    }
    let minz = rec.get("minzoom").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
    let maxz_raw = rec.get("maxzoom").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
    let maxz = if maxz_raw != 0 { maxz_raw } else { 19 };
    let z = z.min(maxz).max(minz);
    let n: i64 = 1i64 << z;
    if x < 0 || y < 0 || (x as i64) >= n || (y as i64) >= n {
        return None;
    }
    let row = n - 1 - y as i64;
    let con = open_ro(&path).ok()?;
    let data: Option<Vec<u8>> = con
        .query_row(
            "select tile_data from tiles where zoom_level=?1 and tile_column=?2 and tile_row=?3",
            rusqlite::params![z as i64, x as i64, row],
            |r| r.get::<_, Vec<u8>>(0),
        )
        .ok();
    if let Some(d) = &data {
        let mut mem = locks().mbt_mem.lock().unwrap();
        if mem.len() > 1500 {
            mem.clear();
        }
        mem.insert(key, d.clone());
    }
    data
}
