#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod geo;
mod mbtiles;
mod parsers;
mod project;
mod state;
mod tiles;

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use state::{dirs, locks, valid_layer_id, layer_path};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use tauri::Manager;

#[derive(Serialize)]
struct ApiResp {
    status: u16,
    body: String,
}

fn ok_json(v: Value) -> ApiResp {
    ApiResp { status: 200, body: v.to_string() }
}

fn err_json(code: u16, msg: impl Into<String>) -> ApiResp {
    ApiResp { status: code, body: json!({"error": msg.into()}).to_string() }
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&String::from_utf8_lossy(&b[i + 1..i + 3]), 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        if b[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(b[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn get_q(query: &str, key: &str) -> Option<String> {
    for part in query.split('&') {
        if let Some((k, v)) = part.split_once('=') {
            if k == key {
                return Some(pct_decode(v));
            }
        } else if part == key {
            return Some(String::new());
        }
    }
    None
}

fn qstr(query: &str, key: &str, def: &str) -> String {
    get_q(query, key).unwrap_or_else(|| def.to_string())
}

fn as_str(v: &Value, key: &str) -> String {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("").to_string()
}

fn process_get(path: &str, query: &str) -> ApiResp {
    match path {
        "/api/sources" => {
            let (n, size) = state::cache_stats();
            ok_json(json!({"sources": tiles::sources(), "cache": {"files": n, "bytes": size, "dir": dirs().cache.to_string_lossy()}}))
        }
        "/api/startfile" => {
            let mut p = locks().pending.lock().unwrap();
            let path = std::mem::take(&mut *p);
            ok_json(json!({"path": path}))
        }
        "/api/ping" => ok_json(json!({"app": state::TITLE, "version": state::VERSION})),
        "/api/update/check" => ok_json(update_check()),
        "/api/update/status" => ok_json(locks().update.lock().unwrap().clone()),
        "/api/state" => ok_json(json!({"state": state::load_ui_state()})),
        "/api/mbtiles" => ok_json(json!({"maps": mbtiles::mbt_registry()})),
        "/api/offline" => ok_json(tiles::offline_state()),
        "/api/layer" => {
            let id = qstr(query, "id", "");
            if !valid_layer_id(&id) {
                return err_json(400, "bad id");
            }
            let p = layer_path(&id);
            if !p.exists() {
                return err_json(404, "нет такого слоя");
            }
            match fs::read_to_string(&p) {
                Ok(s) => ApiResp { status: 200, body: s },
                Err(e) => err_json(500, e.to_string()),
            }
        }
        "/api/elev" => {
            let lat = qstr(query, "lat", "nan").parse::<f64>().unwrap_or(f64::NAN);
            let lon = qstr(query, "lon", "nan").parse::<f64>().unwrap_or(f64::NAN);
            if lat.is_nan() || lon.is_nan() || lat.abs() > 90.0 || lon.abs() > 180.0 {
                return err_json(400, "bad coords");
            }
            ok_json(json!({"lat": lat, "lon": lon, "ele": tiles::elevation(lat, lon)}))
        }
        _ => err_json(404, "not found"),
    }
}

fn read_body_json(body: &str) -> Result<Value, String> {
    if body.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(body).map_err(|e| format!("плохой запрос: {}", e))
}

async fn pick_file_async(kind_project: bool) -> Result<Option<PathBuf>, String> {
    let mut dlg = rfd::FileDialog::new();
    dlg = if kind_project {
        dlg.set_title("Открыть проект")
            .add_filter("Проект AlpineView (*.avp)", &["avp"])
    } else {
        dlg.set_title("Выберите файл для импорта")
            .add_filter("Все поддерживаемые", &["gpx", "kml", "kmz", "csv", "tsv", "txt", "ldk", "rte", "mbtiles"])
            .add_filter("Карты MBTiles (*.mbtiles)", &["mbtiles"])
            .add_filter("Точки и треки", &["gpx", "kml", "kmz", "csv", "tsv", "txt", "ldk", "rte"])
            .add_filter("Все файлы (*.*)", &["*"])
    };
    dlg = dlg.set_directory(state::last_dir("open"));
    tauri::async_runtime::spawn_blocking(move || dlg.pick_file()).await.map_err(|e| e.to_string())
}

async fn save_dialog_async(name: String, title: String) -> Result<Option<PathBuf>, String> {
    let mut dlg = rfd::FileDialog::new().set_title(title).set_file_name(&name).set_directory(state::last_dir("save"));
    if let Some(ext) = std::path::Path::new(&name).extension().and_then(|e| e.to_str()) {
        dlg = dlg.add_filter(format!("*.{}", ext), &[ext]);
    }
    tauri::async_runtime::spawn_blocking(move || dlg.save_file()).await.map_err(|e| e.to_string())
}

async fn process_post(app: tauri::AppHandle, path: &str, body: &str) -> ApiResp {
    if path == "/api/update/download" {
        let running = locks().update.lock().unwrap().get("running").and_then(|v| v.as_bool()).unwrap_or(false);
        if !running {
            let handle = app.clone();
            std::thread::spawn(move || update_download(handle));
        }
        return ok_json(json!({"started": !running}));
    }
    let b = match read_body_json(body) {
        Ok(v) => v,
        Err(e) => return err_json(400, e),
    };
    match path {
        "/api/state" => {
            let st = b.get("state");
            let Some(Value::Object(m)) = st else { return err_json(400, "нет состояния") };
            let saved = state::save_ui_state(m);
            ok_json(json!({"ok": saved}))
        }
        "/api/import" => {
            let data = match base64::engine::general_purpose::STANDARD.decode(as_str(&b, "data")) {
                Ok(d) => d,
                Err(e) => return err_json(200, e.to_string()),
            };
            let name = as_str(&b, "name");
            let name = if name.is_empty() { "file".to_string() } else { name };
            match parsers::parse_bytes(&name, &data) {
                Ok(v) => ok_json(v),
                Err(e) => err_json(200, e),
            }
        }
        "/api/importpath" => {
            let p = as_str(&b, "path").trim().trim_matches('"').to_string();
            let p = state::expand_path(&p);
            let pb = PathBuf::from(&p);
            if p.is_empty() {
                return err_json(200, "не указан путь к файлу");
            }
            if !pb.is_absolute() {
                return err_json(200, "нужен полный путь к файлу");
            }
            if !pb.is_file() {
                return err_json(200, format!("файл не найден: {}", p));
            }
            let data = match fs::read(&pb) {
                Ok(d) => d,
                Err(e) => return err_json(200, e.to_string()),
            };
            let name = pb.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            match parsers::parse_bytes(&name, &data) {
                Ok(mut v) => {
                    if let Some(o) = v.as_object_mut() {
                        o.insert("file".into(), json!(name));
                        o.insert("bytes".into(), json!(data.len()));
                    }
                    ok_json(v)
                }
                Err(e) => err_json(200, e),
            }
        }
        "/api/layer" => {
            let lid = as_str(&b, "id").trim().to_string();
            if !valid_layer_id(&lid) {
                return err_json(200, "плохой id слоя");
            }
            let p = layer_path(&lid);
            let drop = b.get("drop").and_then(|v| v.as_bool()).unwrap_or(false);
            if drop {
                if p.exists() {
                    let _ = fs::remove_file(&p);
                }
                return ok_json(json!({"ok": true}));
            }
            let Some(payload) = b.get("data") else { return err_json(200, "нет данных слоя") };
            let tmp = p.with_extension("json.part");
            let text = serde_json::to_string(payload).unwrap_or_default();
            if let Err(e) = fs::write(&tmp, text) {
                return err_json(200, e.to_string());
            }
            match fs::rename(&tmp, &p) {
                Ok(_) => {
                    let bytes = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                    ok_json(json!({"ok": true, "id": lid, "bytes": bytes}))
                }
                Err(e) => err_json(200, e.to_string()),
            }
        }
        "/api/raster" => {
            let data = match base64::engine::general_purpose::STANDARD.decode(as_str(&b, "data")) {
                Ok(d) => d,
                Err(e) => return err_json(200, e.to_string()),
            };
            if data.len() < 128 {
                return err_json(200, "пустой файл");
            }
            let ext = match tiles::guess_type(&data) {
                "image/jpeg" => "jpg",
                "image/webp" => "webp",
                _ => "png",
            };
            let mut h = Sha1::new();
            h.update(&data);
            let hash: String = h.finalize().iter().map(|x| format!("{:02x}", x)).collect();
            let name = format!("{}.{}", &hash[..16], ext);
            let p = dirs().maps.join(&name);
            if !p.exists() {
                let _ = fs::write(&p, &data);
            }
            ok_json(json!({"ok": true, "file": name, "bytes": data.len()}))
        }
        "/api/mbtiles" => {
            let p = as_str(&b, "path").trim().trim_matches('"').to_string();
            let p = state::expand_path(&p);
            if p.is_empty() {
                return err_json(200, "не указан путь к файлу");
            }
            let nm = b.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
            match mbtiles::mbt_register(&p, nm.as_deref()) {
                Ok(rec) => ok_json(json!({"ok": true, "map": rec})),
                Err(e) => err_json(200, e),
            }
        }
        "/api/pickfile" => {
            let kind = as_str(&b, "kind");
            match pick_file_async(kind == "project").await {
                Ok(Some(p)) => {
                    state::remember_dir("open", &p);
                    ok_json(json!({"ok": true, "path": p.to_string_lossy()}))
                }
                Ok(None) => ok_json(json!({"ok": false, "cancelled": true})),
                Err(e) => err_json(200, e),
            }
        }
        "/api/savedialog" => {
            let name = {
                let n = as_str(&b, "name");
                if n.is_empty() { "alpineview.gpx".to_string() } else { n }
            };
            let title = {
                let t = as_str(&b, "title");
                if t.is_empty() { "Куда сохранить файл".to_string() } else { t }
            };
            match save_dialog_async(name, title).await {
                Ok(Some(p)) => {
                    state::remember_dir("save", &p);
                    ok_json(json!({"ok": true, "path": p.to_string_lossy()}))
                }
                Ok(None) => ok_json(json!({"ok": false, "cancelled": true})),
                Err(e) => err_json(200, e),
            }
        }
        "/api/save" => {
            let mut p = as_str(&b, "path").trim().to_string();
            let text = as_str(&b, "text");
            if p.is_empty() {
                return err_json(200, "не указан путь");
            }
            p = state::expand_path(&p);
            let mut pb = PathBuf::from(&p);
            if !pb.is_absolute() {
                pb = state::documents_dir().join(pb);
            }
            if let Some(parent) = pb.parent() {
                let _ = fs::create_dir_all(parent);
            }
            match fs::write(&pb, text.as_bytes()) {
                Ok(_) => {
                    let bytes = fs::metadata(&pb).map(|m| m.len()).unwrap_or(0);
                    ok_json(json!({"ok": true, "path": pb.to_string_lossy(), "bytes": bytes}))
                }
                Err(e) => err_json(200, e.to_string()),
            }
        }
        "/api/projopen" => {
            let p = state::expand_path(&as_str(&b, "path").trim().to_string());
            if p.is_empty() {
                return err_json(200, "не указан путь");
            }
            match fs::read(&p) {
                Ok(data) => match project::project_unpack(&data) {
                    Ok(raw) => match String::from_utf8(raw) {
                        Ok(s) => ApiResp { status: 200, body: s },
                        Err(e) => err_json(200, e.to_string()),
                    },
                    Err(e) => err_json(200, e),
                },
                Err(e) => {
                    if !PathBuf::from(&p).exists() {
                        err_json(200, "файл проекта не найден")
                    } else {
                        err_json(200, e.to_string())
                    }
                }
            }
        }
        "/api/offline" => {
            let running = locks().job.lock().unwrap().get("running").and_then(|v| v.as_bool()).unwrap_or(false);
            if running {
                return ApiResp { status: 409, body: json!({"error": "загрузка уже идёт"}).to_string() };
            }
            let src = {
                let s = as_str(&b, "src");
                if s.is_empty() { "osm".to_string() } else { s }
            };
            let zmin = b.get("zmin").and_then(|v| v.as_i64()).unwrap_or(10) as i32;
            let zmax = b.get("zmax").and_then(|v| v.as_i64()).unwrap_or(14) as i32;
            let bbox: Option<Vec<f64>> = b.get("bbox").and_then(|v| v.as_array()).filter(|a| a.len() == 4).map(|a| a.iter().filter_map(|x| x.as_f64()).collect());
            let Some(bbox) = bbox.filter(|a| a.len() == 4) else { return err_json(400, "параметры: bbox") };
            let zmin = zmin.clamp(1, 19);
            let zmax = zmax.max(zmin).clamp(zmin, 19);
            tiles::offline_start(src, zmin, zmax, [bbox[0], bbox[1], bbox[2], bbox[3]]);
            ok_json(json!({"ok": true}))
        }
        "/api/offline/stop" => {
            tiles::flag_cancel();
            ok_json(json!({"ok": true}))
        }
        "/api/shortcut" => match make_shortcut() {
            Ok(p) => ok_json(json!({"ok": true, "path": p})),
            Err(e) => err_json(200, e),
        },
        "/api/startfile" => {
            let p = as_str(&b, "path").trim().to_string();
            if !p.is_empty() && PathBuf::from(&p).is_file() {
                *locks().pending.lock().unwrap() = p;
                ok_json(json!({"ok": true}))
            } else {
                err_json(200, "файл не найден")
            }
        }
        "/api/exit" => {
            let handle = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                handle.exit(0);
            });
            ok_json(json!({"ok": true}))
        }
        _ => err_json(404, "not found"),
    }
}

#[tauri::command]
async fn api_call(app: tauri::AppHandle, method: String, path: String, query: String, body: String) -> ApiResp {
    if method.eq_ignore_ascii_case("GET") {
        process_get(&path, &query)
    } else {
        process_post(app, &path, &body).await
    }
}

fn header_str(headers: &tauri::http::HeaderMap, key: &str) -> String {
    headers.get(key).and_then(|v| v.to_str().ok()).unwrap_or("").to_string()
}

fn raw_bytes(body: &tauri::ipc::InvokeBody) -> Result<Vec<u8>, String> {
    match body {
        tauri::ipc::InvokeBody::Raw(b) => Ok(b.clone()),
        tauri::ipc::InvokeBody::Json(v) => {
            if let Some(arr) = v.as_array() {
                Ok(arr.iter().filter_map(|x| x.as_u64().map(|n| n as u8)).collect())
            } else {
                Err("ожидались двоичные данные".to_string())
            }
        }
    }
}

#[tauri::command]
fn import_raw(request: tauri::ipc::Request<'_>) -> ApiResp {
    let data = match raw_bytes(request.body()) {
        Ok(d) => d,
        Err(e) => return err_json(200, e),
    };
    if data.is_empty() {
        return err_json(200, "пустой файл");
    }
    if data.len() > state::IMPORT_RAW_LIMIT {
        return err_json(200, format!("файл больше {} МБ — слишком большой для импорта", state::IMPORT_RAW_LIMIT / 1048576));
    }
    let raw_name = pct_decode(&header_str(request.headers(), "x-file-name"));
    let raw_name = if raw_name.is_empty() { "file.dat".to_string() } else { raw_name };
    let name = raw_name.replace('\\', "/").rsplit('/').next().unwrap_or("file.dat").to_string();
    match parsers::parse_bytes(&name, &data) {
        Ok(mut v) => {
            if let Some(o) = v.as_object_mut() {
                o.insert("file".into(), json!(name));
                o.insert("bytes".into(), json!(data.len()));
            }
            ok_json(v)
        }
        Err(e) => err_json(200, e),
    }
}

#[tauri::command]
fn mbt_upload(request: tauri::ipc::Request<'_>) -> ApiResp {
    let data = match raw_bytes(request.body()) {
        Ok(d) => d,
        Err(e) => return err_json(200, e),
    };
    if data.is_empty() {
        return err_json(200, "пустой файл");
    }
    if data.len() as u64 > state::MBT_UPLOAD_LIMIT {
        return err_json(200, format!("файл больше {} ГБ — добавьте его кнопкой «По пути…», тогда копировать не нужно", state::MBT_UPLOAD_LIMIT / 1073741824));
    }
    let raw_name = pct_decode(&header_str(request.headers(), "x-file-name"));
    let raw_name = if raw_name.is_empty() { "map.mbtiles".to_string() } else { raw_name };
    let mut base = raw_name.replace('\\', "/").rsplit('/').next().unwrap_or("map.mbtiles").to_string();
    if base.is_empty() {
        base = "map.mbtiles".to_string();
    }
    if !base.to_lowercase().ends_with(".mbtiles") {
        base.push_str(".mbtiles");
    }
    let stem = std::path::Path::new(&base).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "map".to_string());
    let ext = ".mbtiles";
    let mut target = dirs().maps.join(&base);
    let mut k = 1;
    let mut same: Option<PathBuf> = None;
    while target.exists() {
        if fs::metadata(&target).map(|m| m.len() as usize == data.len()).unwrap_or(false) {
            same = Some(target.clone());
            break;
        }
        target = dirs().maps.join(format!("{}-{}{}", stem, k, ext));
        k += 1;
    }
    if let Some(s) = same {
        return match mbtiles::mbt_register(&s.to_string_lossy(), None) {
            Ok(rec) => ok_json(json!({"ok": true, "map": rec, "reused": true})),
            Err(e) => err_json(200, e),
        };
    }
    let tmp = target.with_extension("mbtiles.part");
    if let Err(e) = fs::write(&tmp, &data) {
        return err_json(200, e.to_string());
    }
    if let Err(e) = fs::rename(&tmp, &target) {
        return err_json(200, e.to_string());
    }
    match mbtiles::mbt_register(&target.to_string_lossy(), None) {
        Ok(rec) => ok_json(json!({"ok": true, "map": rec})),
        Err(e) => err_json(200, e),
    }
}

#[tauri::command]
fn projsave_raw(request: tauri::ipc::Request<'_>) -> ApiResp {
    let data = match raw_bytes(request.body()) {
        Ok(d) => d,
        Err(e) => return err_json(200, e),
    };
    if data.is_empty() {
        return err_json(200, "пустой проект");
    }
    if data.len() > state::PROJECT_SAVE_LIMIT {
        return err_json(200, "проект больше 1 ГБ — сохраните слои по отдельности");
    }
    let path = pct_decode(&header_str(request.headers(), "x-save-path")).trim().to_string();
    if path.is_empty() {
        return err_json(200, "не указан путь");
    }
    let mut p = state::expand_path(&path);
    let mut pb = PathBuf::from(&p);
    if !pb.is_absolute() {
        pb = state::documents_dir().join(pb);
    }
    p = pb.to_string_lossy().into_owned();
    if !p.to_lowercase().ends_with(".avp") {
        pb = PathBuf::from(format!("{}.avp", p));
    }
    if let Some(parent) = pb.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let enc = header_str(request.headers(), "x-project-encoded").to_lowercase();
    let packed = enc == "deflate" || enc == "gzip" || enc == "1";
    let out = project::project_pack(&data, packed);
    let tmp = pb.with_extension("avp.part");
    if let Err(e) = fs::write(&tmp, &out) {
        return err_json(200, e.to_string());
    }
    if let Err(e) = fs::rename(&tmp, &pb) {
        return err_json(200, e.to_string());
    }
    let bytes = fs::metadata(&pb).map(|m| m.len()).unwrap_or(0);
    ok_json(json!({"ok": true, "path": pb.to_string_lossy(), "bytes": bytes}))
}

// ---------------------------------------------------------------- обновления
const UPDATE_MANIFEST: &str = "https://github.com/Edentorum/alpineview/releases/latest/download/update.json";

fn ver_tuple(v: &str) -> Vec<u64> {
    v.split(|c: char| !c.is_ascii_digit())
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<u64>().ok())
        .take(4)
        .collect()
}

fn ver_newer(a: &[u64], b: &[u64]) -> bool {
    let n = a.len().max(b.len());
    for i in 0..n {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        if x != y {
            return x > y;
        }
    }
    false
}

fn update_check() -> Value {
    let raw = match ureq::get(UPDATE_MANIFEST)
        .timeout(Duration::from_secs(10))
        .set("User-Agent", state::UA)
        .set("Cache-Control", "no-cache")
        .call()
    {
        Ok(r) => {
            let mut buf = Vec::new();
            use std::io::Read;
            match r.into_reader().read_to_end(&mut buf) {
                Ok(_) => buf,
                Err(e) => return json!({"ok": false, "error": e.to_string(), "current": state::VERSION}),
            }
        }
        Err(e) => return json!({"ok": false, "error": e.to_string(), "current": state::VERSION}),
    };
    let text = String::from_utf8_lossy(&raw).trim_start_matches('\u{feff}').to_string();
    let data: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "error": e.to_string(), "current": state::VERSION}),
    };
    let latest = as_str(&data, "version").trim().to_string();
    if latest.is_empty() {
        return json!({"ok": false, "error": "в файле обновления нет версии", "current": state::VERSION});
    }
    let size = data.get("size").and_then(|v| v.as_u64()).or_else(|| data.get("size").and_then(|v| v.as_str()).and_then(|s| s.parse().ok())).unwrap_or(0);
    let changes = data.get("changes").filter(|c| c.is_array()).cloned().unwrap_or(json!([]));
    json!({
        "ok": true, "current": state::VERSION, "latest": latest,
        "isNewer": ver_newer(&ver_tuple(&latest), &ver_tuple(state::VERSION)),
        "url": as_str(&data, "url"),
        "notes": as_str(&data, "notes"),
        "changes": changes,
        "sha256": as_str(&data, "sha256").to_lowercase(),
        "size": size
    })
}

fn update_download(app: tauri::AppHandle) {
    {
        let mut st = locks().update.lock().unwrap();
        if st.get("running").and_then(|v| v.as_bool()).unwrap_or(false) {
            return;
        }
        *st = json!({"running": true, "done": 0, "total": 0, "error": "", "file": "", "launched": false});
    }
    let info = update_check();
    let url = as_str(&info, "url");
    if info.get("ok").and_then(|v| v.as_bool()) != Some(true) || url.is_empty() {
        let mut st = locks().update.lock().unwrap();
        st["running"] = json!(false);
        st["error"] = json!(if as_str(&info, "error").is_empty() { "нет ссылки на установщик".to_string() } else { as_str(&info, "error") });
        return;
    }
    let name = url.rsplit('/').next().and_then(|s| s.split('?').next()).filter(|s| !s.is_empty()).map(|s| s.to_string())
        .unwrap_or_else(|| format!("AlpineView-Setup-{}.exe", as_str(&info, "latest")));
    let mut name = name;
    if !name.to_lowercase().ends_with(".exe") {
        name.push_str(".exe");
    }
    let dst = std::env::temp_dir().join(&name);
    let tmp = dst.with_extension("exe.part");
    let res = (|| -> Result<(), String> {
        let r = ureq::get(&url).timeout(Duration::from_secs(60)).set("User-Agent", state::UA).call().map_err(|e| e.to_string())?;
        let total = r.header("Content-Length").and_then(|s| s.parse::<u64>().ok())
            .or_else(|| info.get("size").and_then(|v| v.as_u64())).unwrap_or(0);
        {
            let mut st = locks().update.lock().unwrap();
            st["total"] = json!(total);
        }
        let mut reader = r.into_reader();
        let mut f = fs::File::create(&tmp).map_err(|e| e.to_string())?;
        use std::io::{Read, Write};
        let mut buf = vec![0u8; 65536];
        let mut done: u64 = 0;
        loop {
            let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            f.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            done += n as u64;
            let mut st = locks().update.lock().unwrap();
            st["done"] = json!(done);
        }
        drop(f);
        fs::rename(&tmp, &dst).map_err(|e| e.to_string())?;
        let expect = as_str(&info, "sha256").to_lowercase();
        if !expect.is_empty() {
            let data = fs::read(&dst).map_err(|e| e.to_string())?;
            let mut h = sha2::Sha256::new();
            h.update(&data);
            let got: String = h.finalize().iter().map(|b| format!("{:02x}", b)).collect();
            if got != expect {
                return Err("скачанный файл повреждён (не совпал хеш)".to_string());
            }
        }
        // Тихая установка поверх текущей версии без удаления, затем автозапуск новой версии.
        // /UPDATE — не показывать страницу удаления/переустановки; /R — запустить AlpineView после установки.
        std::process::Command::new(&dst)
            .args(["/S", "/UPDATE", "/R"])
            .spawn()
            .map_err(|e| e.to_string())?;
        {
            let mut st = locks().update.lock().unwrap();
            st["running"] = json!(false);
            st["file"] = json!(dst.to_string_lossy());
            st["launched"] = json!(true);
        }
        Ok(())
    })();
    if let Err(e) = res {
        let _ = fs::remove_file(&tmp);
        let mut st = locks().update.lock().unwrap();
        st["running"] = json!(false);
        st["error"] = json!(e);
    } else {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(2000));
            app.exit(0);
        });
    }
}

fn make_shortcut() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let work = exe.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
    let home = state::home_dir();
    let mut desktop = home.join("Desktop");
    if !desktop.is_dir() {
        desktop = home.join("Рабочий стол");
    }
    let lnk = desktop.join("AlpineView.lnk");
    let ps = format!(
        "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('{}'); $s.TargetPath = '{}'; $s.WorkingDirectory = '{}'; $s.IconLocation = '{},0'; $s.Description = 'AlpineView — карты, точки, маршруты'; $s.Save()",
        lnk.to_string_lossy(), exe.to_string_lossy(), work.to_string_lossy(), exe.to_string_lossy()
    );
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    Ok(lnk.to_string_lossy().into_owned())
}

// ------------------------------------------------------- протокол avapi://
fn proto_response(status: u16, ctype: &str, body: Vec<u8>) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", ctype)
        .header("Cache-Control", "no-store")
        .header("Access-Control-Allow-Origin", "*")
        .body(body)
        .unwrap()
}

fn handle_protocol(request: tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    let uri = request.uri();
    let path = uri.path().trim_start_matches('/');
    let path = path.strip_prefix("api/").unwrap_or(path);
    let query = uri.query().unwrap_or("");
    match path {
        "tile" => {
            let src = qstr(query, "src", "osm");
            let (z, x, y) = (
                qstr(query, "z", "0").parse::<i32>().unwrap_or(0),
                qstr(query, "x", "0").parse::<i32>().unwrap_or(0),
                qstr(query, "y", "0").parse::<i32>().unwrap_or(0),
            );
            let offline = qstr(query, "offline", "0") == "1";
            match tiles::get_tile(&src, z, x, y, offline) {
                (Some(d), _) => {
                    let ct = tiles::guess_type(&d);
                    proto_response(200, ct, d)
                }
                _ => proto_response(404, "image/png", Vec::new()),
            }
        }
        "mbtile" => {
            let f = qstr(query, "f", "");
            let (z, x, y) = (
                qstr(query, "z", "0").parse::<i32>().unwrap_or(0),
                qstr(query, "x", "0").parse::<i32>().unwrap_or(0),
                qstr(query, "y", "0").parse::<i32>().unwrap_or(0),
            );
            match mbtiles::mbt_tile(&f, z, x, y) {
                Some(d) => {
                    let ct = tiles::guess_type(&d);
                    proto_response(200, ct, d)
                }
                None => proto_response(404, "image/png", Vec::new()),
            }
        }
        "raster" => {
            let f = qstr(query, "f", "");
            if f.is_empty() || f.contains('/') || f.contains('\\') || f.starts_with('.') {
                return proto_response(404, "text/plain; charset=utf-8", Vec::new());
            }
            let p = dirs().maps.join(&f);
            match fs::read(&p) {
                Ok(d) => {
                    let ct = tiles::guess_type(&d);
                    proto_response(200, ct, d)
                }
                Err(_) => proto_response(404, "text/plain; charset=utf-8", Vec::new()),
            }
        }
        "readfile" => {
            let p = state::expand_path(&qstr(query, "path", ""));
            let pb = PathBuf::from(&p);
            if p.is_empty() || !pb.is_absolute() || !pb.is_file() {
                return proto_response(404, "application/json; charset=utf-8", b"{\"error\":\"file not found\"}".to_vec());
            }
            match fs::read(&pb) {
                Ok(d) => {
                    let len = d.len();
                    let mut resp = proto_response(200, "application/octet-stream", d);
                    resp.headers_mut().insert("X-File-Size", len.to_string().parse().unwrap());
                    resp
                }
                Err(e) => proto_response(500, "text/plain; charset=utf-8", e.to_string().into_bytes()),
            }
        }
        _ => proto_response(404, "text/plain; charset=utf-8", b"not found".to_vec()),
    }
}

fn main() {
    let cli: Vec<String> = std::env::args().collect();
    if cli.len() >= 3 && cli[1] == "--parse" {
        let data = fs::read(&cli[2]).expect("read file");
        let name = PathBuf::from(&cli[2]).file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        match parsers::parse_bytes(&name, &data) {
            Ok(v) => println!("{}", v),
            Err(e) => {
                eprintln!("ERROR: {}", e);
                std::process::exit(2);
            }
        }
        return;
    }
    if cli.len() >= 4 && cli[1] == "--pack" {
        let raw = fs::read(&cli[2]).expect("read raw");
        let out = project::project_pack(&raw, false);
        fs::write(&cli[3], out).expect("write avp");
        return;
    }
    if cli.len() >= 4 && cli[1] == "--unpack" {
        let data = fs::read(&cli[2]).expect("read avp");
        match project::project_unpack(&data) {
            Ok(raw) => {
                fs::write(&cli[3], raw).expect("write raw");
                return;
            }
            Err(e) => {
                eprintln!("ERROR: {}", e);
                std::process::exit(2);
            }
        }
    }
    state::init_dirs();
    tauri::Builder::default()
        .register_uri_scheme_protocol("avapi", |_ctx, request| handle_protocol(request))
        .setup(|app| {
            let args: Vec<String> = std::env::args().collect();
            for a in args.iter().skip(1) {
                if a.to_lowercase().ends_with(".avp") && PathBuf::from(a).is_file() {
                    *locks().pending.lock().unwrap() = a.clone();
                }
            }
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_title("AlpineView — карты, точки, маршруты");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![api_call, import_raw, mbt_upload, projsave_raw])
        .run(tauri::generate_context!())
        .expect("ошибка запуска AlpineView");
}
