use crate::geo;
use encoding_rs::{UTF_16BE, UTF_16LE, WINDOWS_1251};
use quick_xml::events::Event;
use quick_xml::Reader;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::Read;

pub const POINT: &str = "point";
pub const LINE: &str = "line";
pub const AREA: &str = "area";

pub fn decode(data: &[u8]) -> String {
    if data.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&data[3..]).into_owned();
    }
    if data.starts_with(&[0xFF, 0xFE]) || data.starts_with(&[0xFE, 0xFF]) {
        return decode_utf16(data);
    }
    let head = &data[..data.len().min(400)];
    let zeros = head.iter().filter(|&&b| b == 0).count();
    if zeros > head.len() / 4 {
        for enc in [UTF_16LE, UTF_16BE] {
            let (s, _, err) = enc.decode(data);
            if !err && !s.contains('\0') {
                return s.into_owned();
            }
        }
    }
    if let Ok(s) = std::str::from_utf8(data) {
        return s.to_string();
    }
    let (s, _, _) = WINDOWS_1251.decode(data);
    s.into_owned()
}

fn decode_utf16(data: &[u8]) -> String {
    let enc = if data.starts_with(&[0xFF, 0xFE]) { UTF_16LE } else { UTF_16BE };
    let (s, _, _) = enc.decode(data);
    s.into_owned()
}

fn sniff_text(data: &[u8]) -> String {
    if data.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return decode(data);
    }
    if data.starts_with(&[0xFF, 0xFE]) || data.starts_with(&[0xFE, 0xFF]) {
        return decode(data);
    }
    let head = &data[..data.len().min(400)];
    let zeros = head.iter().filter(|&&b| b == 0).count();
    if zeros > head.len() / 4 {
        return decode(data);
    }
    decode(data)
}

fn strip_prefix(text: &str) -> &str {
    if let Some(i) = text.find('<') {
        if i > 0 {
            return &text[i..];
        }
    }
    text
}

pub fn local(tag: &str) -> String {
    let t = tag.rsplit('}').next().unwrap_or(tag);
    let t = t.rsplit(':').next().unwrap_or(t);
    t.to_string()
}

#[derive(Clone, Default)]
pub struct Node {
    pub name: String,
    pub attrs: Vec<(String, String)>,
    pub text: String,
    pub children: Vec<Node>,
}

impl Node {
    fn attr(&self, key: &str) -> Option<&str> {
        self.attrs.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v.as_str())
    }
    fn children_named(&self, names: &[&str]) -> Vec<&Node> {
        self.children.iter().filter(|c| names.contains(&c.name.as_str())).collect()
    }
    fn descendants(&self) -> Vec<&Node> {
        let mut out = Vec::new();
        fn rec<'a>(n: &'a Node, out: &mut Vec<&'a Node>) {
            for c in &n.children {
                out.push(c);
                rec(c, out);
            }
        }
        rec(self, &mut out);
        out
    }
    fn all(&self) -> Vec<&Node> {
        let mut out = vec![self];
        out.extend(self.descendants());
        out
    }
}

fn attr_unescape(a: &quick_xml::events::attributes::Attribute) -> String {
    a.unescape_value().map(|c| c.into_owned()).unwrap_or_else(|_| String::from_utf8_lossy(&a.value).into_owned())
}

fn build_tree(text: &str) -> Result<Node, String> {
    let mut reader = Reader::from_str(text);
    reader.config_mut().trim_text(false);
    let mut stack: Vec<Node> = Vec::new();
    let mut root: Option<Node> = None;
    let mut last_err: Option<String> = None;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = local(&String::from_utf8_lossy(e.name().as_ref()));
                let mut attrs = Vec::new();
                for a in e.attributes() {
                    match a {
                        Ok(a) => {
                            let k = local(&String::from_utf8_lossy(a.key.as_ref()));
                            attrs.push((k, attr_unescape(&a)));
                        }
                        Err(_) => {}
                    }
                }
                stack.push(Node { name, attrs, text: String::new(), children: Vec::new() });
            }
            Ok(Event::Empty(e)) => {
                let name = local(&String::from_utf8_lossy(e.name().as_ref()));
                let mut attrs = Vec::new();
                for a in e.attributes() {
                    if let Ok(a) = a {
                        let k = local(&String::from_utf8_lossy(a.key.as_ref()));
                        attrs.push((k, attr_unescape(&a)));
                    }
                }
                let node = Node { name, attrs, text: String::new(), children: Vec::new() };
                if let Some(top) = stack.last_mut() {
                    top.children.push(node);
                } else if root.is_none() {
                    root = Some(node);
                }
            }
            Ok(Event::End(_)) => {
                if let Some(node) = stack.pop() {
                    if let Some(top) = stack.last_mut() {
                        top.children.push(node);
                    } else if root.is_none() {
                        root = Some(node);
                    }
                }
            }
            Ok(Event::Text(e)) => {
                let s = e.unescape().map(|c| c.into_owned()).unwrap_or_else(|_| String::from_utf8_lossy(&e.into_inner()).into_owned());
                if let Some(top) = stack.last_mut() {
                    top.text.push_str(&s);
                }
            }
            Ok(Event::CData(e)) => {
                let raw = e.into_inner();
                let s = String::from_utf8_lossy(&raw).into_owned();
                if let Some(top) = stack.last_mut() {
                    top.text.push_str(&s);
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                last_err = Some(e.to_string());
                break;
            }
            _ => {}
        }
    }
    if let Some(r) = root {
        if last_err.is_none() {
            return Ok(r);
        }
    }
    Err(last_err.unwrap_or_else(|| "пустой XML".to_string()))
}

fn xml_root(text: &str) -> Result<Node, String> {
    match build_tree(text) {
        Ok(n) => Ok(n),
        Err(e1) => build_tree(strip_prefix(text)).map_err(|_| format!("файл не является корректным XML ({})", e1)),
    }
}

fn txt(el: &Node, names: &[&str]) -> Option<String> {
    for ch in &el.children {
        if names.contains(&ch.name.as_str()) {
            let t = ch.text.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

pub fn num(v: &str) -> Option<f64> {
    let s = v.trim().replace(',', ".");
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    s.parse::<f64>().ok()
}

fn num_val(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => num(s),
        _ => None,
    }
}

fn feature(kind: &str, coords: Value, props: Value) -> Value {
    json!({"kind": kind, "coords": coords, "props": props})
}

fn r7(v: f64) -> f64 {
    (v * 1e7).round() / 1e7
}

fn round_to(v: f64, digits: i32) -> f64 {
    let m = 10f64.powi(digits);
    (v * m).round() / m
}

// ------------------------------------------------------------------ GPX
fn parse_gpx(text: &str) -> Result<Vec<Value>, String> {
    let root = xml_root(text)?;
    let mut out = Vec::new();
    for el in root.all() {
        match el.name.as_str() {
            "wpt" => {
                let lat = el.attr("lat").and_then(num);
                let lon = el.attr("lon").and_then(num);
                let (Some(lat), Some(lon)) = (lat, lon) else { continue };
                let name = txt(el, &["name"]).unwrap_or_default();
                let desc = txt(el, &["desc"]).or_else(|| txt(el, &["cmt"])).unwrap_or_default();
                let sym = txt(el, &["sym"]).unwrap_or_default();
                let ele = txt(el, &["ele"]).and_then(|s| num(&s));
                let time = txt(el, &["time"]).unwrap_or_default();
                out.push(feature(POINT, json!([lon, lat]), json!({
                    "name": name, "desc": desc, "sym": sym,
                    "ele": ele, "time": time
                })));
            }
            "trk" => {
                let name = txt(el, &["name"]).unwrap_or_default();
                for seg in el.all() {
                    if seg.name != "trkseg" {
                        continue;
                    }
                    let mut pts = Vec::new();
                    for p in &seg.children {
                        if p.name != "trkpt" {
                            continue;
                        }
                        let lat = p.attr("lat").and_then(num);
                        let lon = p.attr("lon").and_then(num);
                        if let (Some(lat), Some(lon)) = (lat, lon) {
                            pts.push(json!([lon, lat]));
                        }
                    }
                    if pts.len() > 1 {
                        out.push(feature(LINE, Value::Array(pts), json!({"name": name, "route": false})));
                    }
                }
            }
            "rte" => {
                let name = txt(el, &["name"]).unwrap_or_default();
                let mut pts = Vec::new();
                for p in &el.children {
                    if p.name != "rtept" {
                        continue;
                    }
                    let lat = p.attr("lat").and_then(num);
                    let lon = p.attr("lon").and_then(num);
                    if let (Some(lat), Some(lon)) = (lat, lon) {
                        pts.push(json!([lon, lat]));
                    }
                }
                if pts.len() > 1 {
                    out.push(feature(LINE, Value::Array(pts), json!({"name": name, "route": true})));
                }
            }
            _ => {}
        }
    }
    Ok(out)
}

// ------------------------------------------------------------------ KML
fn kml_coords(text: &str) -> Vec<Vec<f64>> {
    let mut pts = Vec::new();
    for chunk in text.split_whitespace() {
        let parts: Vec<&str> = chunk.split(',').collect();
        if parts.len() < 2 {
            continue;
        }
        let lon = num(parts[0]);
        let lat = num(parts[1]);
        if let (Some(lon), Some(lat)) = (lon, lat) {
            let mut p = vec![lon, lat];
            if parts.len() > 2 {
                if let Some(alt) = num(parts[2]) {
                    p.push(alt);
                }
            }
            pts.push(p);
        }
    }
    pts
}

fn kml_color(v: Option<&str>) -> String {
    let mut s = v.unwrap_or("").trim().to_string();
    if s.len() == 8 {
        s = s[2..].to_string();
    }
    if s.len() != 6 || !s.chars().all(|c| c.is_ascii_hexdigit()) {
        return String::new();
    }
    format!("#{}{}{}", &s[4..6], &s[2..4], &s[0..2])
}

struct KmlStyle {
    color: String,
    width: f64,
}

fn kml_style(pm: &Node) -> KmlStyle {
    let mut st = KmlStyle { color: String::new(), width: 0.0 };
    for s in &pm.children {
        if s.name != "Style" {
            continue;
        }
        for part in &s.children {
            let tag = part.name.as_str();
            let col = part.children.iter().find(|c| c.name == "color").map(|c| kml_color(Some(&c.text))).unwrap_or_default();
            if tag == "IconStyle" && !col.is_empty() && st.color.is_empty() {
                st.color = col;
            } else if tag == "LineStyle" {
                if !col.is_empty() && st.color.is_empty() {
                    st.color = col;
                }
                if let Some(w) = txt(part, &["width"]).and_then(|s| num(&s)) {
                    if w != 0.0 {
                        st.width = w;
                    }
                }
            } else if tag == "PolyStyle" && !col.is_empty() && st.color.is_empty() {
                st.color = col;
            }
        }
        break;
    }
    st
}

fn strip_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth = 0;
    for ch in s.chars() {
        match ch {
            '<' => depth += 1,
            '>' => {
                if depth > 0 {
                    depth -= 1;
                    if out.ends_with(' ') {
                        // keep single space
                    } else {
                        out.push(' ');
                    }
                }
            }
            c if depth == 0 => out.push(c),
            _ => {}
        }
    }
    out.trim().to_string()
}

fn coords_inside(g: &Node) -> Vec<Vec<f64>> {
    for cc in g.all() {
        if cc.name == "coordinates" {
            return kml_coords(&cc.text);
        }
    }
    Vec::new()
}

fn parse_kml(text: &str) -> Result<Vec<Value>, String> {
    let root = xml_root(text)?;
    let mut out: Vec<Value> = Vec::new();

    fn walk(node: &Node, path: &[String], out: &mut Vec<Value>) {
        for ch in &node.children {
            match ch.name.as_str() {
                "Folder" => {
                    let name = txt(ch, &["name"]).map(|s| s.trim().to_string()).unwrap_or_default();
                    let mut p = path.to_vec();
                    if !name.is_empty() {
                        p.push(name);
                    }
                    walk(ch, &p, out);
                }
                "Placemark" => {
                    let name = txt(ch, &["name"]).unwrap_or_default();
                    let desc = txt(ch, &["description"]).unwrap_or_default();
                    let st = kml_style(ch);
                    let mut base = Map::new();
                    base.insert("name".into(), json!(name));
                    base.insert("desc".into(), json!(strip_tags(&desc)));
                    base.insert("folder".into(), json!(path.last().cloned().unwrap_or_default()));
                    base.insert("path".into(), json!(path));
                    if !st.color.is_empty() {
                        base.insert("color".into(), json!(st.color));
                    }
                    if st.width != 0.0 {
                        base.insert("width".into(), json!(st.width));
                    }
                    let mut found = false;
                    for g in ch.all() {
                        match g.name.as_str() {
                            "Point" => {
                                let c = coords_inside(g);
                                if !c.is_empty() {
                                    let mut pr = base.clone();
                                    if c[0].len() > 2 {
                                        pr.insert("ele".into(), json!(c[0][2]));
                                    }
                                    out.push(feature(POINT, serde_json::to_value(&c[0]).unwrap(), Value::Object(pr)));
                                    found = true;
                                }
                            }
                            "LineString" | "LinearRing" => {
                                let c = coords_inside(g);
                                if c.len() > 1 {
                                    let kind = if g.name == "LinearRing" { AREA } else { LINE };
                                    out.push(feature(kind, serde_json::to_value(&c).unwrap(), Value::Object(base.clone())));
                                    found = true;
                                }
                            }
                            "Polygon" => {
                                let ring = coords_inside(g);
                                if ring.len() > 2 {
                                    out.push(feature(AREA, serde_json::to_value(&ring).unwrap(), Value::Object(base.clone())));
                                    found = true;
                                }
                            }
                            _ => {}
                        }
                    }
                    if !found && !name_is_empty(&base) {
                        let mut pr = base.clone();
                        pr.insert("note".into(), json!("без координат"));
                        out.push(feature(POINT, json!([]), Value::Object(pr)));
                    }
                }
                "Document" | "kml" => walk(ch, path, out),
                _ => {}
            }
        }
    }
    fn name_is_empty(base: &Map<String, Value>) -> bool {
        base.get("name").and_then(|v| v.as_str()).map(|s| s.is_empty()).unwrap_or(true)
    }
    walk(&root, &[], &mut out);
    Ok(out)
}

fn parse_kmz(data: &[u8]) -> Result<Vec<Value>, String> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(data)).map_err(|e| e.to_string())?;
    let mut names: Vec<String> = (0..zip.len())
        .filter_map(|i| zip.by_index(i).ok().map(|f| f.name().to_string()))
        .filter(|n| n.to_lowercase().ends_with(".kml"))
        .collect();
    if names.is_empty() {
        return Err("в KMZ нет KML".to_string());
    }
    names.sort_by_key(|n| n.len());
    let mut f = zip.by_name(&names[0]).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    parse_kml(&decode(&buf))
}

fn parse_zip_any(data: &[u8]) -> Result<Vec<Value>, String> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(data)).map_err(|e| e.to_string())?;
    let mut names: Vec<String> = (0..zip.len())
        .filter_map(|i| zip.by_index(i).ok().map(|f| f.name().to_string()))
        .filter(|n| !n.ends_with('/'))
        .collect();
    names.sort_by_key(|n| n.len());
    let mut out = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for n in names {
        let low = n.to_lowercase();
        if !(low.ends_with(".ldk") || low.ends_with(".kml") || low.ends_with(".xml") || low.ends_with(".gpx")) {
            continue;
        }
        let mut buf = Vec::new();
        let read_res = zip.by_name(&n).map_err(|e| e.to_string()).and_then(|mut f| {
            f.read_to_end(&mut buf).map(|_| ()).map_err(|e| e.to_string())
        });
        if let Err(e) = read_res {
            errors.push(format!("{}: {}", n, e));
            continue;
        }
        let text = decode(&buf);
        let head = text.chars().take(2000).collect::<String>().to_lowercase();
        let res = if head.contains("<kml") {
            parse_kml(&text)
        } else if head.contains("<gpx") {
            parse_gpx(&text)
        } else {
            parse_landmarks(&text)
        };
        match res {
            Ok(f) => out.extend(f),
            Err(e) => errors.push(format!("{}: {}", n, e)),
        }
    }
    if out.is_empty() {
        let mut msg = "в архиве нет файлов с координатами".to_string();
        if !errors.is_empty() {
            msg.push_str(": ");
            msg.push_str(&errors.iter().take(3).cloned().collect::<Vec<_>>().join("; "));
        }
        return Err(msg);
    }
    Ok(out)
}

// ------------------------------------------------------- AlpineQuest / XML
const LAT_KEYS: &[&str] = &["lat", "latitude", "lat_wgs84", "wpt_lat", "y", "широта"];
const LON_KEYS: &[&str] = &["lon", "lng", "long", "longitude", "lon_wgs84", "wpt_lon", "x", "долгота"];
const NAME_KEYS: &[&str] = &["name", "title", "label", "nm", "название", "имя"];

const POINT_TAGS: &[&str] = &["landmark", "waypoint", "wpt", "point", "placemark", "poi", "marker"];
const LINE_TAGS: &[&str] = &["track", "trk", "route", "rte", "path", "line", "linestring", "trail"];
const AREA_TAGS: &[&str] = &["area", "polygon", "field", "zone", "region"];
const GROUP_TAGS: &[&str] = &["group", "folder", "category", "landmarks", "waypoints", "tracks", "collection", "document"];

fn el_coord(el: &Node) -> Option<(f64, f64)> {
    let mut lat: Option<f64> = None;
    let mut lon: Option<f64> = None;
    for k in LAT_KEYS {
        if let Some(v) = el.attr(k).and_then(num) {
            lat = Some(v);
            break;
        }
    }
    for k in LON_KEYS {
        if let Some(v) = el.attr(k).and_then(num) {
            lon = Some(v);
            break;
        }
    }
    if lat.is_none() || lon.is_none() {
        for ch in &el.children {
            if ch.name.to_lowercase() == "coordinates" && !ch.text.trim().is_empty() {
                let vals: Vec<f64> = ch.text.split(|c: char| c.is_whitespace() || c == ',' || c == ';')
                    .filter(|s| !s.is_empty())
                    .filter_map(num)
                    .collect();
                if vals.len() >= 2 {
                    let (a, b) = (vals[0], vals[1]);
                    if a.abs() <= 90.0 && b.abs() <= 180.0 {
                        lat = Some(a);
                        lon = Some(b);
                    } else if b.abs() <= 90.0 && a.abs() <= 180.0 {
                        lat = Some(b);
                        lon = Some(a);
                    }
                }
                break;
            }
        }
    }
    let (lat, lon) = (lat?, lon?);
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return None;
    }
    Some((lon, lat))
}

fn landmarks_props(el: &Node, group: &str) -> Map<String, Value> {
    let mut props = Map::new();
    let mut name = String::new();
    for (k, v) in &el.attrs {
        if NAME_KEYS.contains(&k.to_lowercase().as_str()) && !v.is_empty() {
            name = v.clone();
            break;
        }
    }
    if name.is_empty() {
        name = txt(el, &["name", "title"]).unwrap_or_default();
    }
    let mut d = txt(el, &["description", "desc", "comment", "notes"]).unwrap_or_default();
    if d.is_empty() {
        for (k, v) in &el.attrs {
            let kl = k.to_lowercase();
            if ["description", "desc", "comment", "notes"].contains(&kl.as_str()) {
                d = v.clone();
                break;
            }
        }
    }
    let mut ele: Option<f64> = None;
    for (k, v) in &el.attrs {
        let kl = k.to_lowercase();
        if ["ele", "altitude", "alt", "elevation"].contains(&kl.as_str()) {
            if let Some(x) = num(v) {
                ele = Some(x);
                break;
            }
        }
    }
    props.insert("name".into(), json!(name));
    props.insert("desc".into(), json!(d));
    props.insert("ele".into(), match ele { Some(x) => json!(x), None => Value::Null });
    props.insert("folder".into(), json!(group));
    if let Some(t) = txt(el, &["time", "date", "timestamp"]) {
        props.insert("time".into(), json!(t));
    }
    props
}

fn parse_landmarks(text: &str) -> Result<Vec<Value>, String> {
    let root = xml_root(text)?;
    let mut out: Vec<Value> = Vec::new();

    fn walk(node: &Node, group: &str, depth: usize, out: &mut Vec<Value>) {
        if depth > 12 {
            return;
        }
        for ch in &node.children {
            let tag = ch.name.to_lowercase();
            let name = ch.attr("name").or_else(|| ch.attr("title")).map(|s| s.to_string())
                .or_else(|| txt(ch, &["name", "title"])).unwrap_or_default();
            if LINE_TAGS.contains(&tag.as_str()) {
                let mut pts: Vec<Value> = Vec::new();
                for n in ch.descendants() {
                    let nt = n.name.to_lowercase();
                    if ["trkpt", "point", "pt", "landmark", "wpt"].contains(&nt.as_str()) {
                        if let Some((lon, lat)) = el_coord(n) {
                            pts.push(json!([lon, lat]));
                        }
                    }
                }
                if pts.len() > 1 {
                    let mut pr = landmarks_props(ch, group);
                    let nm = if !name.is_empty() { name.clone() } else { pr.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string() };
                    pr.insert("name".into(), json!(nm));
                    out.push(feature(LINE, Value::Array(pts), Value::Object(pr)));
                }
                continue;
            }
            if AREA_TAGS.contains(&tag.as_str()) {
                let mut pts: Vec<Value> = Vec::new();
                for n in ch.all() {
                    if let Some((lon, lat)) = el_coord(n) {
                        pts.push(json!([lon, lat]));
                    }
                }
                if pts.len() > 2 {
                    out.push(feature(AREA, Value::Array(pts), Value::Object(landmarks_props(ch, group))));
                }
                continue;
            }
            if POINT_TAGS.contains(&tag.as_str()) {
                if let Some((lon, lat)) = el_coord(ch) {
                    out.push(feature(POINT, json!([lon, lat]), Value::Object(landmarks_props(ch, group))));
                }
                continue;
            }
            if GROUP_TAGS.contains(&tag.as_str()) {
                let g = if !name.is_empty() { name.as_str() } else { group };
                walk(ch, g, depth + 1, out);
                continue;
            }
            if let Some((lon, lat)) = el_coord(ch) {
                out.push(feature(POINT, json!([lon, lat]), Value::Object(landmarks_props(ch, group))));
                continue;
            }
            walk(ch, group, depth + 1, out);
        }
    }
    walk(&root, "", 0, &mut out);
    if out.is_empty() {
        return Err("не найдено точек с координатами".to_string());
    }
    Ok(out)
}

// ---------------------------------------------------------------- CSV/TSV
const LAT_NAMES: &[&str] = &["lat", "latitude", "y_wgs", "wgs_lat", "широта", "b", "φ"];
const LON_NAMES: &[&str] = &["lon", "lng", "long", "longitude", "x_wgs", "wgs_lon", "долгота", "l", "λ"];
const NAME_COLS: &[&str] = &["name", "title", "название", "имя", "точка", "объект", "label", "id"];
const DESC_COLS: &[&str] = &["desc", "description", "описание", "note", "notes", "примечание", "комментарий"];
const ELE_COLS: &[&str] = &["ele", "elev", "elevation", "высота", "h", "alt", "altitude"];

fn sniff_delim(text: &str) -> char {
    let head: String = text.lines().take(5).collect::<Vec<_>>().join("\n");
    let mut best = ';';
    let mut best_n: i64 = -1;
    for d in ['\t', ';', ',', '|'] {
        let n = head.matches(d).count() as i64;
        if n > best_n {
            best = d;
            best_n = n;
        }
    }
    if best_n > 0 { best } else { ';' }
}

fn split_lines(text: &str) -> Vec<&str> {
    text.split(|c| c == '\n' || c == '\r').filter(|s| !s.trim().is_empty()).collect()
}

fn parse_csv(text: &str) -> Result<Vec<Value>, String> {
    let text = text.replace('\u{feff}', "");
    let lines: Vec<&str> = text.split('\n').map(|l| l.trim_end_matches('\r')).filter(|l| !l.trim().is_empty()).collect();
    if lines.is_empty() {
        return Err("файл пуст".to_string());
    }
    let d = sniff_delim(&text);
    let rows: Vec<Vec<String>> = lines.iter().map(|ln| {
        ln.split(d).map(|c| c.trim().trim_matches('"').to_string()).collect()
    }).collect();
    let mut hdr_idx = 0usize;
    for i in 0..rows.len().min(10) {
        let low: Vec<String> = rows[i].iter().map(|c| c.to_lowercase()).collect();
        if low.iter().any(|c| ["lat", "широт", "lon", "долг", "x", "y"].iter().any(|k| c.contains(k))) {
            hdr_idx = i;
            break;
        }
    }
    let header: Vec<String> = rows[hdr_idx].iter().map(|c| c.to_lowercase()).collect();
    let body = &rows[(hdr_idx + 1).min(rows.len())..];
    let find = |names: &[&str]| -> Option<usize> {
        for (i, h) in header.iter().enumerate() {
            for n in names {
                if h == n || h.starts_with(n) || h.contains(n) {
                    return Some(i);
                }
            }
        }
        None
    };
    let i_lat = find(LAT_NAMES);
    let i_lon = find(LON_NAMES);
    let i_name = find(NAME_COLS);
    let i_desc = find(DESC_COLS);
    let i_ele = find(ELE_COLS);
    let i_x = find(&["x", "х"]);
    let i_y = find(&["y", "у"]);
    let mut out = Vec::new();
    for r in body {
        if r.len() < 2 {
            continue;
        }
        let mut lat: Option<f64> = None;
        let mut lon: Option<f64> = None;
        if let (Some(il), Some(io)) = (i_lat, i_lon) {
            if il < r.len() && io < r.len() {
                lat = num(&r[il]);
                lon = num(&r[io]);
                if let (Some(a), Some(b)) = (lat, lon) {
                    if !(a.abs() <= 90.0 && b.abs() <= 180.0) {
                        lat = None;
                        lon = None;
                    }
                }
            }
        }
        if lat.is_none() {
            if let (Some(ix), Some(iy)) = (i_x, i_y) {
                if ix < r.len() && iy < r.len() {
                    if let (Some(xx), Some(yy)) = (num(&r[ix]), num(&r[iy])) {
                        if yy.abs() > 1e6 && {
                            let z = ((yy.abs() / 1e6) as i64);
                            (1..=60).contains(&z)
                        } {
                            let (la, lo) = geo::sk42_inverse(xx, yy);
                            lat = Some(la);
                            lon = Some(lo);
                        } else if xx.abs() > 1e6 {
                            let (la, lo) = geo::sk42_inverse(yy, xx);
                            lat = Some(la);
                            lon = Some(lo);
                        }
                    }
                }
            }
        }
        let (Some(lat), Some(lon)) = (lat, lon) else { continue };
        let name = i_name.and_then(|i| r.get(i).cloned()).unwrap_or_default();
        let desc = i_desc.and_then(|i| r.get(i).cloned()).unwrap_or_default();
        let ele = i_ele.and_then(|i| r.get(i)).and_then(|s| num(s));
        out.push(feature(POINT, json!([lon, lat]), json!({"name": name, "desc": desc, "ele": ele})));
    }
    if out.is_empty() {
        return Err("не удалось найти колонки с координатами (широта/долгота или X/Y)".to_string());
    }
    Ok(out)
}

// ---------------------------------------------------------- бинарный LDK
const LDK_MARK: &[u8] = &[0x68, 0x50, 0x50, 0x0e];
const LDK_SEP_SIG: &[u8] = &[0x00, 0x00, 0x00, 0x08];

fn find_all(data: &[u8], pat: &[u8]) -> Vec<usize> {
    let mut out = Vec::new();
    if pat.is_empty() || data.len() < pat.len() {
        return out;
    }
    let first = pat[0];
    let mut i = 0;
    let n = data.len() - pat.len();
    while i <= n {
        if data[i] == first && &data[i..i + pat.len()] == pat {
            out.push(i);
            i += 1;
        } else {
            i += 1;
        }
    }
    out
}

fn be_i32(data: &[u8], p: usize) -> Option<i32> {
    if p + 4 <= data.len() {
        Some(i32::from_be_bytes([data[p], data[p + 1], data[p + 2], data[p + 3]]))
    } else {
        None
    }
}

fn ldk_ok(lon: i32, lat: i32) -> bool {
    let lo = (lon as i64).abs();
    let la = (lat as i64).abs();
    lo > 100000 && lo < 180 * 10_000_000 && la > 100000 && la < 90 * 10_000_000
}

fn ldk_named(s: &str) -> Option<&'static str> {
    Some(match s {
        "black" => "#000000", "white" => "#ffffff", "gray" => "#808080", "grey" => "#808080",
        "silver" => "#c0c0c0", "red" => "#ff0000", "green" => "#008000", "blue" => "#0000ff",
        "yellow" => "#ffff00", "cyan" => "#00ffff", "magenta" => "#ff00ff", "orange" => "#ffa500",
        "purple" => "#800080", "brown" => "#a52a2a", "pink" => "#ffc0cb", "lime" => "#00ff00",
        "maroon" => "#800000", "olive" => "#808000", "navy" => "#000080", "teal" => "#008080",
        _ => return None,
    })
}

fn ldk_color(val: &str) -> Option<String> {
    let s = val.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(h) = s.strip_prefix('#') {
        if h.len() == 8 {
            return Some(format!("#{}", &h[2..]));
        }
        if h.len() == 6 {
            return Some(format!("#{}", h));
        }
        return None;
    }
    Some(ldk_named(&s.to_lowercase()).unwrap_or("#808080").to_string())
}

fn is_key_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}
fn is_key_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// цепочки [00 00 00][len][key][type][value]
fn ldk_props(seg: &[u8], upto: usize) -> Map<String, Value> {
    let mut props = Map::new();
    let n = seg.len();
    let upto = upto.min(n);
    let mut i = 0;
    while i + 8 <= n && i < upto {
        if seg[i] == 0 && seg[i + 1] == 0 && seg[i + 2] == 0 && (3..=31).contains(&seg[i + 3]) && is_key_start(seg[i + 4]) {
            let ln = seg[i + 3] as usize;
            let mut klen = 1;
            while klen < 30 && i + 4 + klen < n && is_key_char(seg[i + 4 + klen]) {
                klen += 1;
            }
            if klen == ln && ln <= 30 && i + 4 + ln <= n {
                let key = &seg[i + 4..i + 4 + ln];
                let p0 = i + 4 + ln;
                if let Some(typ) = be_i32(seg, p0) {
                    let p = p0 + 4;
                    let name = String::from_utf8_lossy(key).into_owned();
                    if typ == -2 {
                        if p + 8 <= n {
                            if let Some(v) = be_i32(seg, p + 4) {
                                if (v as i64).abs() > 1000 {
                                    props.insert(name, json!(v as f64 / 1e7));
                                } else {
                                    props.insert(name, json!(v));
                                }
                            }
                        }
                    } else if typ > 0 && typ < 8192 {
                        let tu = typ as usize;
                        if p + tu <= n {
                            let s = String::from_utf8_lossy(&seg[p..p + tu]).into_owned();
                            props.insert(name, json!(s));
                        }
                    }
                    // skip matched key area
                    i = p0;
                    continue;
                }
            }
        }
        i += 1;
    }
    props
}

fn ldk_read_str(data: &[u8], p: usize) -> Option<String> {
    let ln = be_i32(data, p)?;
    if ln <= 0 || ln >= 200 {
        return None;
    }
    let ln = ln as usize;
    if p + 4 + ln > data.len() {
        return None;
    }
    std::str::from_utf8(&data[p + 4..p + 4 + ln]).ok().map(|s| s.to_string())
}

fn ldk_folders(data: &[u8]) -> Vec<(usize, String, Option<String>)> {
    let mut out = Vec::new();
    let n = data.len();
    let sze: &[u8] = &[0, 0, 0, 3, b's', b'z', b'e', 0xff, 0xff, 0xff, 0xfe];
    let name_at: &[u8] = &[0, 0, 0, 4, b'n', b'a', b'm', b'e'];
    let color_at: &[u8] = &[0, 0, 0, 5, b'c', b'o', b'l', b'o', b'r'];
    let names_c = find_all(data, name_at);
    let colors_c = find_all(data, color_at);
    for st in find_all(data, sze) {
        let lo = st.saturating_sub(70);
        let hi = (st + 300).min(n);
        let mut name: Option<String> = None;
        let mut nb: Option<usize> = None;
        for &w in &names_c {
            if w < lo || w >= hi {
                continue;
            }
            if let Some(s) = ldk_read_str(data, w + 4) {
                if !s.trim().is_empty() && (nb.is_none() || w.abs_diff(st) < nb.unwrap().abs_diff(st)) {
                    nb = Some(w);
                    name = Some(s);
                }
            }
        }
        let Some(name) = name else { continue };
        let hi2 = (st + 400).min(n);
        let mut color: Option<String> = None;
        let mut cb: Option<usize> = None;
        for &w in &colors_c {
            if w < lo || w >= hi2 {
                continue;
            }
            let p = w + 5;
            let Some(vl) = be_i32(data, p) else { continue };
            if vl <= 0 || vl >= 40 {
                continue;
            }
            let vl = vl as usize;
            if p + 4 + vl > n {
                continue;
            }
            let s = String::from_utf8_lossy(&data[p + 4..p + 4 + vl]).into_owned();
            if let Some(c) = ldk_color(&s) {
                if cb.is_none() || w.abs_diff(st) < cb.unwrap().abs_diff(st) {
                    cb = Some(w);
                    color = Some(c);
                }
            }
        }
        out.push((st, name, color));
    }
    out.sort_by_key(|x| x.0);
    out
}

fn ldk_root(data: &[u8], upto: usize) -> Option<String> {
    let name_at: &[u8] = &[0, 0, 0, 4, b'n', b'a', b'm', b'e'];
    let upto = upto.min(data.len());
    for w in find_all(data, name_at) {
        if w >= upto {
            break;
        }
        if let Some(s) = ldk_read_str(data, w + 4) {
            let t = s.trim();
            if !t.is_empty() && !t.chars().all(|c| c.is_ascii_digit()) {
                return Some(t.to_string());
            }
        }
    }
    None
}

fn ldk_points(seg: &[u8], off: usize) -> Option<Vec<Value>> {
    if off + 16 > seg.len() {
        return None;
    }
    let n = be_i32(seg, off)?;
    if n <= 0 || n >= 200000 {
        return None;
    }
    let mut pts = Vec::with_capacity(n as usize);
    for j in 0..n as usize {
        let p = off + 4 + j * 12;
        if p + 12 > seg.len() || be_i32(seg, p)? != 8 {
            return None;
        }
        let lon = be_i32(seg, p + 4)?;
        let lat = be_i32(seg, p + 8)?;
        if !ldk_ok(lon, lat) {
            return None;
        }
        pts.push(json!([r7(lon as f64 / 1e7), r7(lat as f64 / 1e7)]));
    }
    Some(pts)
}

fn ldk_colors(data: &[u8]) -> Vec<(usize, String)> {
    let color_at: &[u8] = &[0, 0, 0, 5, b'c', b'o', b'l', b'o', b'r'];
    let mut out = Vec::new();
    let n = data.len();
    for w in find_all(data, color_at) {
        let p = w + 5;
        let Some(vl) = be_i32(data, p) else { continue };
        if vl <= 3 || vl >= 40 {
            continue;
        }
        let vl = vl as usize;
        if p + 4 + vl > n {
            continue;
        }
        let s = String::from_utf8_lossy(&data[p + 4..p + 4 + vl]).into_owned();
        if let Some(c) = ldk_color(&s) {
            out.push((w, c));
        }
    }
    out
}

fn ldk_geoms(data: &[u8]) -> Vec<(usize, f64, f64)> {
    let mut out = Vec::new();
    let n = data.len();
    for i in find_all(data, LDK_SEP_SIG) {
        if i + 12 > n {
            break;
        }
        let lon = be_i32(data, i + 4).unwrap();
        let lat = be_i32(data, i + 8).unwrap();
        if ldk_ok(lon, lat) {
            out.push((i, r7(lon as f64 / 1e7), r7(lat as f64 / 1e7)));
        }
    }
    out
}

fn parse_ldk_stream(data: &[u8]) -> Vec<Value> {
    let geoms = ldk_geoms(data);
    if geoms.is_empty() {
        return Vec::new();
    }
    let folds = ldk_folders(data);
    let cols = ldk_colors(data);
    let fpos: Vec<usize> = folds.iter().map(|f| f.0).collect();
    let cpos: Vec<usize> = cols.iter().map(|c| c.0).collect();
    let root = ldk_root(data, if folds.is_empty() { geoms[0].0 } else { folds[0].0 });
    let n = data.len();
    let mut out = Vec::new();
    let mut k = 0;
    while k < geoms.len() {
        let (g, lon, lat) = geoms[k];
        let mut pts = vec![json!([lon, lat])];
        let mut j = k + 1;
        while j < geoms.len() && geoms[j].0 == geoms[j - 1].0 + 12 {
            pts.push(json!([geoms[j].1, geoms[j].2]));
            j += 1;
        }
        let end = if j < geoms.len() { geoms[j].0 } else { n };
        let start = g + 12;
        let props = if start <= end && end <= n { ldk_props(&data[start..end], end - start) } else { Map::new() };
        let ci = cpos.partition_point(|&p| p <= g) as i64 - 1;
        let color = if ci >= 0 { Some(cols[ci as usize].1.clone()) } else { None };
        let fi = fpos.partition_point(|&p| p <= g) as i64 - 1;
        let folder = if fi >= 0 { folds[fi as usize].1.clone() } else { String::new() };
        let kind = if pts.len() == 1 {
            POINT
        } else if pts.len() >= 4 && pts[0] == *pts.last().unwrap() {
            AREA
        } else {
            LINE
        };
        let mut path: Vec<String> = Vec::new();
        if let Some(r) = &root {
            if !r.is_empty() {
                path.push(r.clone());
            }
        }
        if !folder.is_empty() {
            path.push(folder.clone());
        }
        let name = props.get("name").and_then(|v| v.as_str()).or_else(|| props.get("label").and_then(|v| v.as_str())).unwrap_or("").to_string();
        let desc = props.get("desc").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let ele = props.get("ele").cloned().unwrap_or(Value::Null);
        let coords = if kind == POINT { pts[0].clone() } else { Value::Array(pts) };
        out.push(feature(kind, coords, json!({
            "name": name, "desc": desc, "ele": ele,
            "color": color, "folder": folder, "path": path
        })));
        k = j;
    }
    out
}

fn ldk_scan_pairs(data: &[u8]) -> Vec<Vec<Value>> {
    let mut out: Vec<Vec<Value>> = Vec::new();
    let mut cur: Vec<Value> = Vec::new();
    let mut last_end: i64 = -1_000_000_000;
    let mut i = 0usize;
    if data.len() < 12 {
        return out;
    }
    let n = data.len() - 12;
    while i <= n {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 8 {
            let lon = be_i32(data, i + 4).unwrap();
            let lat = be_i32(data, i + 8).unwrap();
            if ldk_ok(lon, lat) {
                if !cur.is_empty() && i as i64 - last_end > 12 {
                    out.push(std::mem::take(&mut cur));
                }
                cur.push(json!([r7(lon as f64 / 1e7), r7(lat as f64 / 1e7)]));
                last_end = (i + 12) as i64;
                i += 12;
                continue;
            }
        }
        i += 1;
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn ldk_feats(groups: Vec<Vec<Value>>, name: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for pts in groups {
        if pts.is_empty() {
            continue;
        }
        let kind = if pts.len() == 1 {
            POINT
        } else if pts.len() >= 4 && pts[0] == *pts.last().unwrap() {
            AREA
        } else if pts.len() >= 2 {
            LINE
        } else {
            POINT
        };
        let coords = if kind == POINT { pts[0].clone() } else { Value::Array(pts) };
        out.push(feature(kind, coords, json!({"name": name})));
    }
    out
}

fn parse_ldk_bin(data: &[u8]) -> Result<Vec<Value>, String> {
    if !data.starts_with(b"LDK:") {
        return Err("это не бинарный LDK-файл".to_string());
    }
    let marks = find_all(data, LDK_MARK);
    if marks.is_empty() {
        let feats = parse_ldk_stream(data);
        if !feats.is_empty() {
            return Ok(feats);
        }
        let feats = ldk_feats(ldk_scan_pairs(data), "LDK");
        if !feats.is_empty() {
            return Ok(feats);
        }
        let head: Vec<String> = data[..data.len().min(12)].iter().map(|b| format!("{:02x}", b)).collect();
        return Err(format!("в LDK-файле не найдено ни одной записи (размер {} байт, начало {})", data.len(), head.join(" ")));
    }
    let mut bounds = marks.clone();
    bounds.push(data.len());
    let mut out = Vec::new();
    for i in 0..marks.len() {
        let seg = &data[bounds[i]..bounds[i + 1]];
        let mut pts: Option<Vec<Value>> = None;
        let mut at = 0usize;
        if seg.len() > 16 {
            for off in 0..=(seg.len() - 17) {
                if let Some(cand) = ldk_points(seg, off) {
                    pts = Some(cand);
                    at = off;
                    break;
                }
            }
        }
        let Some(pts) = pts else { continue };
        let props = ldk_props(seg, at);
        let kind = if pts.len() == 1 {
            POINT
        } else if pts.len() >= 4 && pts[0] == *pts.last().unwrap() {
            AREA
        } else {
            LINE
        };
        let coords = if kind == POINT { pts[0].clone() } else { Value::Array(pts) };
        let name = props.get("name").and_then(|v| v.as_str()).unwrap_or("LDK");
        let desc = props.get("desc").and_then(|v| v.as_str()).unwrap_or("");
        let ele = props.get("ele").cloned().unwrap_or(Value::Null);
        out.push(feature(kind, coords, json!({"name": name, "desc": desc, "ele": ele})));
    }
    if out.is_empty() {
        out = ldk_feats(ldk_scan_pairs(data), "LDK");
    }
    if out.is_empty() {
        return Err(format!("LDK-файл прочитан, но записей с координатами нет (размер {} байт, маркеров {})", data.len(), marks.len()));
    }
    Ok(out)
}

// ---------------------------------------------------------------- фасад
// ---------------------------------------------------------------- RTE (AlpineQuest)
// Бинарный файл маршрута: точки идут записями «ff ff ff ff | 00 00 00 08 | lon | lat».
// В заголовке до первой точки лежат свойства маршрута, в том числе name.
fn parse_rte(data: &[u8]) -> Result<Vec<Value>, String> {
    if data.len() < 16 || !data.starts_with(b"PP") {
        return Err("это не файл маршрута AlpineQuest (.rte)".to_string());
    }
    let sep = b"\xff\xff\xff\xff\x00\x00\x00\x08";
    let marks = find_all(data, sep);
    let first_point = marks.first().map(|&p| p + 4).unwrap_or(data.len());
    let mut name = String::new();
    let pat_name = b"\x00\x00\x00\x04name";
    for pos in find_all(data, pat_name) {
        if first_point != data.len() && pos >= first_point {
            break;
        }
        if pos + 12 > data.len() {
            continue;
        }
        if let Some(typ) = be_i32(data, pos + 8) {
            if typ > 0 && typ <= 512 {
                let end = pos + 12 + typ as usize;
                if end <= data.len() {
                    if let Ok(s) = std::str::from_utf8(&data[pos + 12..end]) {
                        let t = s.trim();
                        if !t.is_empty() {
                            name = t.to_string();
                            break;
                        }
                    }
                }
            }
        }
    }
    let mut pts: Vec<Value> = Vec::new();
    for p in marks {
        let g = p + 4;
        if g + 12 > data.len() {
            break;
        }
        if let (Some(lon), Some(lat)) = (be_i32(data, g + 4), be_i32(data, g + 8)) {
            if ldk_ok(lon, lat) {
                pts.push(json!([r7(lon as f64 / 1e7), r7(lat as f64 / 1e7)]));
            }
        }
    }
    if pts.is_empty() {
        // запасной разбор: ищем пары «00 00 00 08 | lon | lat» подряд в данных
        for p in find_all(data, LDK_SEP_SIG) {
            if p + 12 > data.len() {
                break;
            }
            if let (Some(lon), Some(lat)) = (be_i32(data, p + 4), be_i32(data, p + 8)) {
                if ldk_ok(lon, lat) {
                    pts.push(json!([r7(lon as f64 / 1e7), r7(lat as f64 / 1e7)]));
                }
            }
        }
    }
    if pts.is_empty() {
        return Err("в файле .rte не найдено точек маршрута".to_string());
    }
    if pts.len() == 1 {
        return Ok(vec![feature(POINT, pts[0].clone(), json!({"name": name}))]);
    }
    Ok(vec![feature(LINE, Value::Array(pts), json!({"name": name, "route": true}))])
}

pub fn dedupe_features(feats: Vec<Value>) -> (Vec<Value>, usize) {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(feats.len());
    let mut removed = 0usize;
    for f in feats {
        if f.get("kind").and_then(|k| k.as_str()) == Some(POINT) {
            if let Some(c) = f.get("coords").and_then(|c| c.as_array()) {
                if c.len() >= 2 {
                    if let (Some(lon), Some(lat)) = (num_val(c.get(0)), num_val(c.get(1))) {
                        let pr = f.get("props").cloned().unwrap_or(json!({}));
                        let alt = num_val(pr.get("ele"));
                        let key = json!([
                            r7(lon), r7(lat),
                            pr.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                            pr.get("desc").and_then(|v| v.as_str()).unwrap_or(""),
                            pr.get("path").cloned().unwrap_or(json!([])),
                            pr.get("color").and_then(|v| v.as_str()).unwrap_or(""),
                            alt.map(|a| round_to(a, 2))
                        ]).to_string();
                        if seen.contains(&key) {
                            removed += 1;
                            continue;
                        }
                        seen.insert(key);
                    }
                }
            }
        }
        out.push(f);
    }
    (out, removed)
}

pub fn parse_bytes(name: &str, data: &[u8]) -> Result<Value, String> {
    let low = name.to_lowercase();
    let (feats, fmt): (Vec<Value>, String);
    if data.starts_with(b"LDK:") {
        feats = parse_ldk_bin(data)?;
        fmt = "AlpineQuest (.ldk, бинарный)".to_string();
    } else if data.starts_with(b"PK") {
        match parse_kmz(data) {
            Ok(f) => {
                feats = f;
                fmt = "KMZ".to_string();
            }
            Err(_) => {
                feats = parse_zip_any(data)?;
                fmt = "AlpineQuest (.ldk, архив)".to_string();
            }
        }
    } else if low.ends_with(".rte") || (data.len() > 4 && data.starts_with(b"PP") && data[2] < 0x20) {
        feats = parse_rte(data)?;
        fmt = "AlpineQuest (.rte)".to_string();
    } else {
        let text = sniff_text(data);
        let s: String = strip_prefix(&text).trim_start().chars().take(20000).collect::<String>().to_lowercase();
        if s.contains("<gpx") {
            feats = parse_gpx(&text)?;
            fmt = "GPX".to_string();
        } else if s.contains("<kml") {
            feats = parse_kml(&text)?;
            fmt = "KML".to_string();
        } else if s.starts_with('<') && ["landmark", "waypoint", "track", "point", "group", "collection", "placemark"].iter().any(|k| s.contains(k)) {
            feats = parse_landmarks(&text)?;
            fmt = "AlpineQuest (.ldk)".to_string();
        } else if low.ends_with(".csv") || low.ends_with(".tsv") || low.ends_with(".txt") || (!s.is_empty() && !s.starts_with('<')) {
            feats = parse_csv(&text)?;
            fmt = "CSV".to_string();
        } else if s.contains('<') {
            feats = parse_landmarks(&text)?;
            fmt = "AlpineQuest (.ldk)".to_string();
        } else {
            return Err(format!("формат не распознан (начало файла: {:?})", &data[..data.len().min(32)]));
        }
    }
    let (feats, dup_removed) = dedupe_features(feats);
    let pts = feats.iter().filter(|f| f.get("kind").and_then(|k| k.as_str()) == Some(POINT)).count();
    let lines = feats.iter().filter(|f| {
        let k = f.get("kind").and_then(|k| k.as_str()).unwrap_or("");
        k == LINE || k == AREA
    }).count();
    let res = if feats.len() > 4000 {
        let mut r = pack(&feats, &fmt);
        r.as_object_mut().unwrap().insert("duplicates".into(), json!(dup_removed));
        r
    } else {
        json!({"format": fmt, "features": feats, "points": pts, "lines": lines, "duplicates": dup_removed})
    };
    Ok(res)
}

pub fn pack(feats: &[Value], fmt: &str) -> Value {
    let mut groups: Vec<Vec<String>> = Vec::new();
    let mut gidx: HashMap<Vec<String>, usize> = HashMap::new();
    let mut colors: Vec<String> = Vec::new();
    let mut cidx: HashMap<String, usize> = HashMap::new();
    let mut flat: Vec<Value> = Vec::new();
    let mut names: Vec<Value> = Vec::new();
    let mut descs: Vec<Value> = Vec::new();
    let mut alts: Vec<Value> = Vec::new();
    let mut lns: Vec<Value> = Vec::new();
    let mut has_alt = false;

    let path_of = |pr: &Value| -> Vec<String> {
        pr.get("path").and_then(|p| p.as_array()).map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect()).unwrap_or_default()
    };
    for f in feats {
        let pr = f.get("props").cloned().unwrap_or(json!({}));
        let kind = f.get("kind").and_then(|k| k.as_str()).unwrap_or(LINE);
        let path = path_of(&pr);
        let gi = |path: &Vec<String>, groups: &mut Vec<Vec<String>>, gidx: &mut HashMap<Vec<String>, usize>| -> usize {
            if let Some(&i) = gidx.get(path) {
                return i;
            }
            let i = groups.len();
            groups.push(path.clone());
            gidx.insert(path.clone(), i);
            i
        };
        let ci = |pr: &Value, colors: &mut Vec<String>, cidx: &mut HashMap<String, usize>| -> i64 {
            let col = pr.get("color").and_then(|c| c.as_str()).unwrap_or("");
            if col.is_empty() {
                return -1;
            }
            if let Some(&i) = cidx.get(col) {
                return i as i64;
            }
            let i = colors.len();
            colors.push(col.to_string());
            cidx.insert(col.to_string(), i);
            i as i64
        };
        if kind == POINT {
            let c = f.get("coords").and_then(|c| c.as_array()).cloned().unwrap_or_default();
            if c.len() < 2 {
                continue;
            }
            let lon = num_val(c.get(0)).unwrap_or(0.0);
            let lat = num_val(c.get(1)).unwrap_or(0.0);
            let g = gi(&path, &mut groups, &mut gidx);
            let c_i = ci(&pr, &mut colors, &mut cidx);
            flat.push(json!(r7(lon)));
            flat.push(json!(r7(lat)));
            flat.push(json!(c_i));
            flat.push(json!(g));
            flat.push(json!(0.0));
            names.push(json!(pr.get("name").and_then(|v| v.as_str()).unwrap_or("")));
            descs.push(json!(pr.get("desc").and_then(|v| v.as_str()).unwrap_or("")));
            let mut alt = num_val(pr.get("ele"));
            if alt.is_none() && c.len() > 2 {
                alt = num_val(c.get(2));
            }
            match alt {
                None => alts.push(Value::Null),
                Some(a) => {
                    alts.push(json!(round_to(a, 1)));
                    has_alt = true;
                }
            }
        } else {
            let g = gi(&path, &mut groups, &mut gidx);
            let c_i = ci(&pr, &mut colors, &mut cidx);
            let key = match kind { "area" => "a", "point" => "p", _ => "l" };
            let width_f = pr.get("width").and_then(|w| w.as_f64()).unwrap_or(0.0); let width = if width_f == 0.0 { json!(0) } else { json!(width_f) };
            let name = pr.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let route = pr.get("route").and_then(|v| v.as_bool()).unwrap_or(false);
            let coords: Vec<Value> = f.get("coords").and_then(|c| c.as_array()).map(|a| a.iter().map(|p| {
                let pa = p.as_array();
                let lon = pa.and_then(|x| num_val(x.get(0))).unwrap_or(0.0);
                let lat = pa.and_then(|x| num_val(x.get(1))).unwrap_or(0.0);
                json!([r7(lon), r7(lat)])
            }).collect()).unwrap_or_default();
            lns.push(json!([key, g, c_i, width, name, if route { 1 } else { 0 }, coords]));
        }
    }
    let npts = flat.len() / 5;
    let mut res = json!({
        "format": fmt, "compact": 1,
        "points": npts, "lines": lns.len(),
        "groups": groups, "colors": colors,
        "pt": flat, "pn": names, "pd": descs, "ln": lns
    });
    if has_alt {
        res.as_object_mut().unwrap().insert("pe".into(), Value::Array(alts));
    }
    res
}
