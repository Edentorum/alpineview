const D2R: f64 = std::f64::consts::PI / 180.0;
const R2D: f64 = 180.0 / std::f64::consts::PI;

#[derive(Clone, Copy)]
pub struct Ell {
    pub a: f64,
    pub e2: f64,
    pub ep2: f64,
}

fn prep(a: f64, f: f64) -> Ell {
    let e2 = 2.0 * f - f * f;
    Ell { a, e2, ep2: e2 / (1.0 - e2) }
}

fn wgs84() -> Ell { prep(6378137.0, 1.0 / 298.257223563) }
fn kras() -> Ell { prep(6378245.0, 1.0 / 298.3) }

fn nrad(lat: f64, e: &Ell) -> f64 {
    e.a / (1.0 - e.e2 * lat.sin().powi(2)).sqrt()
}

fn mrad(lat: f64, e: &Ell) -> f64 {
    let s = lat.sin();
    e.a * (1.0 - e.e2) / (1.0 - e.e2 * s * s).powf(1.5)
}

fn merid_arc(lat: f64, e: &Ell) -> f64 {
    let e2 = e.e2;
    let e4 = e2 * e2;
    let e6 = e4 * e2;
    e.a * ((1.0 - e2 / 4.0 - 3.0 * e4 / 64.0 - 5.0 * e6 / 256.0) * lat
        - (3.0 * e2 / 8.0 + 3.0 * e4 / 32.0 + 45.0 * e6 / 1024.0) * (2.0 * lat).sin()
        + (15.0 * e4 / 256.0 + 45.0 * e6 / 1024.0) * (4.0 * lat).sin()
        - (35.0 * e6 / 3072.0) * (6.0 * lat).sin())
}

fn foot(s: f64, e: &Ell) -> f64 {
    let mut lat = s / (e.a * (1.0 - e.e2 / 4.0 - 3.0 * e.e2.powi(2) / 64.0 - 5.0 * e.e2.powi(3) / 256.0));
    for _ in 0..12 {
        let d = s - merid_arc(lat, e);
        lat += d / mrad(lat, e);
        if d.abs() < 1e-9 {
            break;
        }
    }
    lat
}

#[allow(clippy::too_many_arguments)]
fn gk_inverse(x: f64, y: f64, lon0: f64, e: &Ell, k: f64, fe: f64, fn_: f64) -> (f64, f64) {
    let y_n = (x - fn_) / k;
    let x_e = (y - fe) / k;
    let latf = foot(y_n, e);
    let t = latf.tan();
    let t2 = t * t;
    let eta2 = e.ep2 * latf.cos().powi(2);
    let n = nrad(latf, e);
    let m = mrad(latf, e);
    let c = latf.cos();
    let lat = latf - t / (2.0 * m * n) * x_e.powi(2)
        + t / (24.0 * m * n.powi(3)) * (5.0 + 3.0 * t2 + eta2 - 9.0 * eta2 * t2) * x_e.powi(4)
        - t / (720.0 * m * n.powi(5)) * (61.0 + 90.0 * t2 + 45.0 * t2 * t2) * x_e.powi(6);
    let lon = lon0 + x_e / (n * c)
        - 1.0 / (6.0 * n.powi(3) * c) * (1.0 + 2.0 * t2 + eta2) * x_e.powi(3)
        + 1.0 / (120.0 * n.powi(5) * c) * (5.0 + 28.0 * t2 + 24.0 * t2 * t2 + 6.0 * eta2 + 8.0 * eta2 * t2) * x_e.powi(5);
    (lat * R2D, lon * R2D)
}

fn geo2ecef(lat: f64, lon: f64, h: f64, e: &Ell) -> (f64, f64, f64) {
    let lat = lat * D2R;
    let lon = lon * D2R;
    let n = e.a / (1.0 - e.e2 * lat.sin().powi(2)).sqrt();
    ((n + h) * lat.cos() * lon.cos(),
     (n + h) * lat.cos() * lon.sin(),
     (n * (1.0 - e.e2) + h) * lat.sin())
}

fn ecef2geo(x: f64, y: f64, z: f64, e: &Ell) -> (f64, f64, f64) {
    let lon = y.atan2(x);
    let p = x.hypot(y);
    let mut lat = z.atan2(p * (1.0 - e.e2));
    let mut h = 0.0;
    for _ in 0..10 {
        let s = lat.sin();
        let n = e.a / (1.0 - e.e2 * s * s).sqrt();
        h = p / lat.cos() - n;
        lat = z.atan2(p * (1.0 - e.e2 * n / (n + h)));
    }
    let s = lat.sin();
    let n = e.a / (1.0 - e.e2 * s * s).sqrt();
    h = p / lat.cos() - n;
    (lat * R2D, lon * R2D, h)
}

fn helmert(xyz: (f64, f64, f64), inverse: bool) -> (f64, f64, f64) {
    let (mut dx, mut dy, mut dz) = (23.92, -141.27, -80.90);
    let (mut rx, mut ry, mut rz) = (0.0_f64, -0.35, -0.82);
    let mut s = -0.12 * 1e-6;
    rx = rx / 3600.0 * D2R;
    ry = ry / 3600.0 * D2R;
    rz = rz / 3600.0 * D2R;
    if inverse {
        dx = -dx; dy = -dy; dz = -dz;
        rx = -rx; ry = -ry; rz = -rz; s = -s;
    }
    let k = 1.0 + s;
    let (x, y, z) = xyz;
    (dx + k * (x - rz * y + ry * z),
     dy + k * (rz * x + y - rx * z),
     dz + k * (-ry * x + rx * y + z))
}

fn sk42_to_wgs84(lat: f64, lon: f64) -> (f64, f64) {
    let k = kras();
    let w = wgs84();
    let ecef = geo2ecef(lat, lon, 0.0, &k);
    let wv = helmert(ecef, false);
    let (la, lo, _) = ecef2geo(wv.0, wv.1, wv.2, &w);
    (la, lo)
}

fn zone_from_lon(lon: f64) -> i32 {
    ((lon + 180.0) / 6.0).floor() as i32 + 1
}

fn lon_from_zone(z: i32) -> f64 {
    (z - 1) as f64 * 6.0 - 180.0 + 3.0
}

pub fn sk42_inverse(x: f64, y: f64) -> (f64, f64) {
    let mut z = (y / 1e6).floor() as i32;
    if !(1..=60).contains(&z) {
        z = zone_from_lon(0.0);
    }
    let lon0 = lon_from_zone(z) * D2R;
    let (lat, lon) = gk_inverse(x, y - z as f64 * 1e6, lon0, &kras(), 1.0, 500000.0, 0.0);
    sk42_to_wgs84(lat, lon)
}
