use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

pub const TITLE: &str = "AlpineView";
pub const VERSION: &str = "1.1.0";
pub const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AlpineView/1.1.0";
pub const MBT_UPLOAD_LIMIT: u64 = 2 * 1073741824;
pub const IMPORT_RAW_LIMIT: usize = 268435456;
pub const PROJECT_SAVE_LIMIT: usize = 1073741824;

pub struct Dirs {
    pub data: PathBuf,
    pub cache: PathBuf,
    pub maps: PathBuf,
    pub layers: PathBuf,
}

static DIRS: OnceLock<Dirs> = OnceLock::new();

fn writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".w_test");
    if fs::write(&probe, "1").is_err() {
        return false;
    }
    let _ = fs::remove_file(probe);
    true
}

pub fn init_dirs() -> &'static Dirs {
    DIRS.get_or_init(|| {
        let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|p| p.to_path_buf())).unwrap_or_else(|| PathBuf::from("."));
        let portable = exe_dir.join("AlpineView-data");
        let data = if let Ok(d) = std::env::var("ALPINEVIEW_DATA") {
            PathBuf::from(d)
        } else {
            let local = std::env::var("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("."));
            // данные прежней (Python) установки: продолжаем работать с той же папкой
            let legacy = local.join("Programs").join("AlpineView").join("AlpineView-data");
            let has_state = |d: &Path| d.join("ui-state.json").is_file() || d.join("layers").is_dir();
            if has_state(&portable) {
                portable
            } else if has_state(&legacy) && writable(&legacy) {
                legacy
            } else if writable(&portable) {
                portable
            } else {
                local.join("AlpineView")
            }
        };
        let cache = data.join("cache");
        let maps = data.join("maps");
        let layers = data.join("layers");
        let _ = fs::create_dir_all(&cache);
        let _ = fs::create_dir_all(&maps);
        let _ = fs::create_dir_all(&layers);
        Dirs { data, cache, maps, layers }
    })
}

pub fn dirs() -> &'static Dirs {
    init_dirs()
}

pub fn expand_path(p: &str) -> String {
    let mut s = p.trim().to_string();
    if let Some(rest) = s.strip_prefix("~/").or_else(|| s.strip_prefix("~\\")) {
        let home = std::env::var("USERPROFILE").unwrap_or_else(|_| ".".to_string());
        s = format!("{}\\{}", home, rest);
    }
    if let Ok(la) = std::env::var("LOCALAPPDATA") {
        s = s.replace("%LOCALAPPDATA%", &la);
    }
    if let Ok(ap) = std::env::var("APPDATA") {
        s = s.replace("%APPDATA%", &ap);
    }
    if let Ok(up) = std::env::var("USERPROFILE") {
        s = s.replace("%USERPROFILE%", &up);
    }
    s
}

pub fn documents_dir() -> PathBuf {
    let home = std::env::var("USERPROFILE").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join("Documents")
}

// ------------------------------------------------------------------ ui-state
pub fn state_file() -> PathBuf {
    dirs().data.join("ui-state.json")
}

fn val_to_str(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "None".to_string(),
        Value::Bool(b) => if *b { "True".to_string() } else { "False".to_string() },
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

pub fn ui_state_raw() -> Map<String, Value> {
    let p = state_file();
    match fs::read_to_string(&p).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

pub fn load_ui_state() -> Map<String, Value> {
    ui_state_raw().into_iter().filter(|(k, _)| k.starts_with("av.")).collect()
}

pub fn save_ui_state(state: &Map<String, Value>) -> bool {
    let mut out = Map::new();
    for (k, v) in state {
        if k.starts_with("av.") {
            out.insert(k.clone(), Value::String(val_to_str(v)));
        }
    }
    let _ = fs::create_dir_all(&dirs().data);
    let path = state_file();
    let tmp = path.with_extension("json.part");
    let body = serde_json::to_string(&Value::Object(out)).unwrap_or_else(|_| "{}".to_string());
    if fs::write(&tmp, body).is_err() {
        return false;
    }
    fs::rename(&tmp, &path).is_ok()
}

pub fn ui_state_set(key: &str, value: &str) {
    let mut st = ui_state_raw();
    st.insert(key.to_string(), Value::String(value.to_string()));
    let _ = fs::create_dir_all(&dirs().data);
    let body = serde_json::to_string(&Value::Object(st)).unwrap_or_else(|_| "{}".to_string());
    let _ = fs::write(state_file(), body);
}

pub fn home_dir() -> PathBuf {
    PathBuf::from(std::env::var("USERPROFILE").unwrap_or_else(|_| ".".to_string()))
}

pub fn last_dir(kind: &str) -> PathBuf {
    let st = ui_state_raw();
    let get = |k: &str| st.get(k).and_then(|v| v.as_str()).map(|s| s.to_string());
    let d = get(&format!("dir_{}", kind)).or_else(|| get("dir_open")).or_else(|| get("dir_save"));
    if let Some(d) = d {
        if Path::new(&d).is_dir() {
            return PathBuf::from(d);
        }
    }
    let desktop = home_dir().join("Desktop");
    if desktop.is_dir() {
        return desktop;
    }
    home_dir()
}

pub fn remember_dir(kind: &str, path: &Path) {
    if let Some(d) = path.parent() {
        if d.is_dir() {
            ui_state_set(&format!("dir_{}", kind), &d.to_string_lossy());
        }
    }
}

// ------------------------------------------------------------------ слои
pub fn valid_layer_id(id: &str) -> bool {
    let b = id.as_bytes();
    (6..=32).contains(&b.len()) && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

pub fn layer_path(id: &str) -> PathBuf {
    dirs().layers.join(format!("{}.json", id))
}

// ---------------------------------------------------------- общие блокировки
pub struct Locks {
    pub job: Mutex<Value>,
    pub update: Mutex<Value>,
    pub pending: Mutex<String>,
    pub elev: Mutex<HashMap<String, f64>>,
    pub pick: Mutex<()>,
    pub mbt_mem: Mutex<HashMap<(String, i32, i32, i32), Vec<u8>>>,
    pub offline_cancel: std::sync::atomic::AtomicBool,
}

static LOCKS: OnceLock<Locks> = OnceLock::new();

pub fn locks() -> &'static Locks {
    LOCKS.get_or_init(|| Locks {
        job: Mutex::new(serde_json::json!({
            "running": false, "done": 0, "total": 0, "failed": 0, "cancelled": false,
            "text": "", "src": "", "started": 0, "finished": 0
        })),
        update: Mutex::new(serde_json::json!({
            "running": false, "done": 0, "total": 0, "error": "", "file": "", "launched": false
        })),
        pending: Mutex::new(String::new()),
        elev: Mutex::new(HashMap::new()),
        pick: Mutex::new(()),
        mbt_mem: Mutex::new(HashMap::new()),
        offline_cancel: std::sync::atomic::AtomicBool::new(false),
    })
}

pub fn cache_stats() -> (u64, u64) {
    fn walk(dir: &Path, n: &mut u64, size: &mut u64) {
        if let Ok(rd) = fs::read_dir(dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, n, size);
                } else if p.extension().and_then(|x| x.to_str()) == Some("tile") {
                    *n += 1;
                    if let Ok(m) = fs::metadata(&p) {
                        *size += m.len();
                    }
                }
            }
        }
    }
    let mut n = 0;
    let mut size = 0;
    walk(&dirs().cache, &mut n, &mut size);
    (n, size)
}
