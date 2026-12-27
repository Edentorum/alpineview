use crate::state::{dirs, locks, UA};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub fn sources() -> Value {
    json!([
        {"id": "osm", "name": "OpenStreetMap", "max": 19, "url": "https://tile.openstreetmap.org/{z}/{x}/{y}.png", "attr": "© OpenStreetMap contributors"},
        {"id": "topo", "name": "OpenTopoMap (топо)", "max": 17, "url": "https://a.tile.opentopomap.org/{z}/{x}/{y}.png", "attr": "© OpenTopoMap, © OpenStreetMap contributors, CC-BY-SA"},
        {"id": "esri_sat", "name": "Спутник (Esri)", "max": 19, "url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", "attr": "© Esri, Maxar, Earthstar Geographics"},
        {"id": "esri_topo", "name": "Топо (Esri)", "max": 19, "url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}", "attr": "© Esri, HERE, Garmin, USGS"},
        {"id": "hot", "name": "OSM Humanitarian", "max": 19, "url": "https://a.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png", "attr": "© OpenStreetMap contributors, HOT"},
        {"id": "cyclosm", "name": "CyclOSM (рельеф, вело)", "max": 18, "url": "https://a.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png", "attr": "© CyclOSM, © OpenStreetMap contributors"},
        {"id": "yandex_sat", "name": "Яндекс Спутник", "max": 18, "url": "https://core-sat.maps.yandex.net/tiles?l=sat&v=3.1263&x={x}&y={y}&z={z}", "referer": "https://yandex.ru/maps/", "attr": "© Яндекс"},
        {"id": "yandex_hyb", "name": "Яндекс Гибрид", "max": 18, "url": "https://core-sat.maps.yandex.net/tiles?l=sat&v=3.1263&x={x}&y={y}&z={z}", "referer": "https://yandex.ru/maps/", "overlay": "labels", "attr": "© Яндекс, © Esri, HERE, Garmin"},
        {"id": "labels", "name": "Подписи", "max": 19, "hidden": true, "url": "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", "attr": "© Esri, HERE, Garmin"},
        {"id": "osmde", "name": "OpenStreetMap DE (подписи)", "max": 18, "hidden": true, "url": "https://tile.openstreetmap.de/{z}/{x}/{y}.png", "attr": "© OpenStreetMap contributors"}
    ])
}

pub fn source_by_id(id: &str) -> Option<Value> {
    sources().as_array().cloned().unwrap_or_default().into_iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(id))
}

pub fn guess_type(b: &[u8]) -> &'static str {
    if b.starts_with(b"\x89PNG") {
        "image/png"
    } else if b.starts_with(&[0xff, 0xd8]) {
        "image/jpeg"
    } else if b.starts_with(b"RIFF") {
        "image/webp"
    } else {
        "image/png"
    }
}

fn tile_file(src: &str, z: i32, x: i32, y: i32) -> PathBuf {
    dirs().cache.join(src).join(z.to_string()).join(x.to_string()).join(format!("{}.tile", y))
}

fn fetch_url(url: &str, headers: &[(&str, &str)], timeout: u64) -> Result<Vec<u8>, String> {
    let mut req = ureq::get(url).timeout(Duration::from_secs(timeout));
    for (k, v) in headers {
        req = req.set(k, v);
    }
    match req.call() {
        Ok(r) => {
            let mut buf = Vec::new();
            use std::io::Read;
            r.into_reader().read_to_end(&mut buf).map_err(|e| e.to_string())?;
            Ok(buf)
        }
        Err(e) => Err(e.to_string()),
    }
}

pub fn get_tile(src_id: &str, z: i32, x: i32, y: i32, offline: bool) -> (Option<Vec<u8>>, String) {
    let Some(src) = source_by_id(src_id) else { return (None, "no source".to_string()) };
    let p = tile_file(src_id, z, x, y);
    if p.exists() {
        if let Ok(d) = fs::read(&p) {
            return (Some(d), "cache".to_string());
        }
    }
    if offline {
        return (None, "offline".to_string());
    }
    let maxz = src.get("max").and_then(|v| v.as_i64()).unwrap_or(19) as i32;
    if z > maxz {
        return (None, "zoom".to_string());
    }
    let url = src
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .replace("{z}", &z.to_string())
        .replace("{x}", &x.to_string())
        .replace("{y}", &y.to_string());
    let mut headers: Vec<(&str, &str)> = vec![("User-Agent", UA), ("Accept", "image/png,image/jpeg,image/webp,*/*")];
    if let Some(refr) = src.get("referer").and_then(|v| v.as_str()) {
        headers.push(("Referer", refr));
    }
    let data = match fetch_url(&url, &headers, 15) {
        Ok(d) => d,
        Err(e) => return (None, format!("net: {}", e)),
    };
    if data.len() < 64 {
        return (None, "empty".to_string());
    }
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
        let tmp = p.with_extension("tile.tmp");
        if fs::write(&tmp, &data).is_ok() {
            let _ = fs::rename(&tmp, &p);
        }
    }
    (Some(data), "net".to_string())
}

fn now_ts() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

fn lonlat_to_tile(lon: f64, lat: f64, z: i32) -> (i32, i32) {
    let n = 2f64.powi(z);
    let x = ((lon + 180.0) / 360.0 * n).floor() as i64;
    let t = lat * std::f64::consts::PI / 180.0;
    let y = ((1.0 - (0.5 - (0.25 * ((1.0 + t.sin()) / (1.0 - t.sin())).ln() / std::f64::consts::PI))) * n / 2.0).floor() as i64;
    let n1 = n as i64 - 1;
    (x.clamp(0, n1) as i32, y.clamp(0, n1) as i32)
}

pub fn offline_start(src: String, zmin: i32, zmax: i32, bbox: [f64; 4]) {
    let mut tiles: Vec<(i32, i32, i32)> = Vec::new();
    for z in zmin..=zmax {
        let (x0, y0) = lonlat_to_tile(bbox[0], bbox[3], z);
        let (x1, y1) = lonlat_to_tile(bbox[2], bbox[1], z);
        for x in x0.min(x1)..=x0.max(x1) {
            for y in y0.min(y1)..=y0.max(y1) {
                tiles.push((z, x, y));
            }
        }
    }
    locks().offline_cancel.store(false, Ordering::SeqCst);
    {
        let mut j = locks().job.lock().unwrap();
        *j = json!({"running": true, "done": 0, "total": tiles.len(), "failed": 0, "cancelled": false,
                    "text": "загрузка", "src": src, "started": now_ts(), "finished": 0});
    }
    let tiles = Arc::new(tiles);
    let next = Arc::new(AtomicUsize::new(0));
    let threads = 8usize;
    let mut handles = Vec::new();
    for _ in 0..threads {
        let tiles = tiles.clone();
        let next = next.clone();
        let src = src.clone();
        handles.push(std::thread::spawn(move || {
            loop {
                if locks().offline_cancel.load(Ordering::SeqCst) {
                    break;
                }
                let i = next.fetch_add(1, Ordering::SeqCst);
                if i >= tiles.len() {
                    break;
                }
                let (z, x, y) = tiles[i];
                let (mut data, mut why) = get_tile(&src, z, x, y, false);
                if data.is_none() && why.starts_with("net") {
                    std::thread::sleep(Duration::from_millis(300));
                    let (d2, w2) = get_tile(&src, z, x, y, false);
                    data = d2;
                    why = w2;
                }
                let _ = why;
                let mut j = locks().job.lock().unwrap();
                let done = j.get("done").and_then(|v| v.as_u64()).unwrap_or(0) + 1;
                let total = j.get("total").and_then(|v| v.as_u64()).unwrap_or(0);
                if data.is_none() {
                    let failed = j.get("failed").and_then(|v| v.as_u64()).unwrap_or(0) + 1;
                    j["failed"] = json!(failed);
                }
                j["done"] = json!(done);
                j["text"] = json!(format!("z{} {}/{}", z, done, total));
            }
        }));
    }
    let tiles_len = tiles.len();
    let _ = tiles_len;
    std::thread::spawn(move || {
        for h in handles {
            let _ = h.join();
        }
        let cancelled = locks().offline_cancel.load(Ordering::SeqCst);
        let mut j = locks().job.lock().unwrap();
        j["running"] = json!(false);
        j["text"] = json!(if cancelled { "остановлено" } else { "готово" });
        j["finished"] = json!(now_ts());
    });
}

pub fn offline_state() -> Value {
    locks().job.lock().unwrap().clone()
}

// ---------------------------------------------------------------- высоты
fn elev_file() -> PathBuf {
    dirs().data.join("elev.json")
}

pub fn elevation(lat: f64, lon: f64) -> Option<f64> {
    let key = format!("{:.4},{:.4}", lat, lon);
    {
        let cache = locks().elev.lock().unwrap();
        if let Some(v) = cache.get(&key) {
            return Some(*v);
        }
    }
    {
        let mut cache = locks().elev.lock().unwrap();
        if cache.is_empty() {
            if let Ok(s) = fs::read_to_string(elev_file()) {
                if let Ok(Value::Object(m)) = serde_json::from_str::<Value>(&s) {
                    for (k, v) in m {
                        if let Some(f) = v.as_f64() {
                            cache.insert(k, f);
                        }
                    }
                }
            }
        }
        if let Some(v) = cache.get(&key) {
            return Some(*v);
        }
    }
    let url = format!("https://api.open-meteo.com/v1/elevation?latitude={:.5}&longitude={:.5}", lat, lon);
    let raw = fetch_url(&url, &[("User-Agent", UA)], 8).ok()?;
    let js: Value = serde_json::from_slice(&raw).ok()?;
    let val = js.get("elevation")?.get(0)?.as_f64()?;
    let mut cache = locks().elev.lock().unwrap();
    cache.insert(key, val);
    if cache.len() > 50000 {
        let keys: Vec<String> = cache.keys().take(10000).cloned().collect();
        for k in keys {
            cache.remove(&k);
        }
    }
    let body = serde_json::to_string(&*cache).unwrap_or_else(|_| "{}".to_string());
    let tmp = elev_file().with_extension("json.tmp");
    if fs::write(&tmp, body).is_ok() {
        let _ = fs::rename(&tmp, elev_file());
    }
    Some(val)
}

pub fn flag_cancel() {
    locks().offline_cancel.store(true, Ordering::SeqCst);
}
