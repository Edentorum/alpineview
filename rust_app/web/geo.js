/* Геодезия на клиенте: Меркатор, СК-42 (Гаусс-Крюгер), UTM, МСК, датумы. */
(function (global) {
  'use strict';

  const D2R = Math.PI / 180, R2D = 180 / Math.PI, TILE = 256;

  const ELL = {
    wgs84: { a: 6378137.0, f: 1 / 298.257223563 },
    kras: { a: 6378245.0, f: 1 / 298.3 },
    sk95: { a: 6378136.0, f: 1 / 298.257839303 }
  };

  function prep(name) {
    const e = ELL[name] || ELL.wgs84;
    const e2 = 2 * e.f - e.f * e.f;
    return { a: e.a, e2: e2, ep2: e2 / (1 - e2), f: e.f };
  }
  const WGS = prep('wgs84'), KRAS = prep('kras');

  const DEFAULT_SK42 = { dx: 23.92, dy: -141.27, dz: -80.90, rx: 0, ry: -0.35, rz: -0.82, s: -0.12 };

  /* ---------- радиусы и меридианная дуга ---------- */
  function meridArc(lat, E) {
    const e2 = E.e2, e4 = e2 * e2, e6 = e4 * e2;
    return E.a * ((1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * lat
      - (3 * e2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * Math.sin(2 * lat)
      + (15 * e4 / 256 + 45 * e6 / 1024) * Math.sin(4 * lat)
      - (35 * e6 / 3072) * Math.sin(6 * lat));
  }

  function nrad(lat, E) { return E.a / Math.sqrt(1 - E.e2 * Math.sin(lat) * Math.sin(lat)); }
  function mrad(lat, E) { const s = Math.sin(lat); return E.a * (1 - E.e2) / Math.pow(1 - E.e2 * s * s, 1.5); }

  function footprint(S, E) {
    let lat = S / (E.a * (1 - E.e2 / 4 - 3 * E.e2 * E.e2 / 64 - 5 * Math.pow(E.e2, 3) / 256));
    for (let i = 0; i < 12; i++) {
      const d = S - meridArc(lat, E);
      lat += d / mrad(lat, E);
      if (Math.abs(d) < 1e-9) break;
    }
    return lat;
  }

  /* ---------- проекция Гаусса-Крюгера ---------- */
  function gkForward(latDeg, lonDeg, lon0Deg, E, k, fe, fn) {
    k = k || 1; fe = fe || 500000; fn = fn || 0;
    const lat = latDeg * D2R, l = (lonDeg - lon0Deg) * D2R;
    const t = Math.tan(lat), t2 = t * t;
    const eta2 = E.ep2 * Math.cos(lat) * Math.cos(lat);
    const N = nrad(lat, E), S = meridArc(lat, E), c = Math.cos(lat);
    const c2 = c * c, c3 = c2 * c, c5 = c3 * c2;
    const xE = N * (l * c
      + Math.pow(l, 3) * c3 / 6 * (1 - t2 + eta2)
      + Math.pow(l, 5) * c5 / 120 * (5 - 18 * t2 + t2 * t2 + 14 * eta2 - 58 * eta2 * t2));
    const yN = S + N * t * (l * l * c2 / 2
      + Math.pow(l, 4) * c2 * c2 / 24 * (5 - t2 + 9 * eta2 + 4 * eta2 * eta2)
      + Math.pow(l, 6) * c2 * c3 / 720 * (61 - 58 * t2 + t2 * t2));
    return { X: yN * k + fn, Y: xE * k + fe };
  }

  function gkInverse(X, Y, lon0Deg, E, k, fe, fn) {
    k = k || 1; fe = fe || 500000; fn = fn || 0;
    const yN = (X - fn) / k, xE = (Y - fe) / k;
    const latf = footprint(yN, E);
    const t = Math.tan(latf), t2 = t * t, t4 = t2 * t2;
    const eta2 = E.ep2 * Math.cos(latf) * Math.cos(latf);
    const N = nrad(latf, E), M = mrad(latf, E), c = Math.cos(latf);
    const x2 = xE * xE, x3 = x2 * xE, x4 = x2 * x2, x5 = x4 * xE, x6 = x3 * x3;
    const lat = latf - t / (2 * M * N) * x2
      + t / (24 * M * Math.pow(N, 3)) * (5 + 3 * t2 + eta2 - 9 * eta2 * t2) * x4
      - t / (720 * M * Math.pow(N, 5)) * (61 + 90 * t2 + 45 * t4) * x6;
    const lon = lon0Deg * D2R + xE / (N * c)
      - 1 / (6 * Math.pow(N, 3) * c) * (1 + 2 * t2 + eta2) * x3
      + 1 / (120 * Math.pow(N, 5) * c) * (5 + 28 * t2 + 24 * t4 + 6 * eta2 + 8 * eta2 * t2) * x5;
    return { lat: lat * R2D, lon: lon * R2D };
  }

  /* ---------- датум ---------- */
  function geo2ecef(lat, lon, h, E) {
    lat *= D2R; lon *= D2R;
    const N = E.a / Math.sqrt(1 - E.e2 * Math.sin(lat) * Math.sin(lat));
    return { x: (N + h) * Math.cos(lat) * Math.cos(lon), y: (N + h) * Math.cos(lat) * Math.sin(lon), z: (N * (1 - E.e2) + h) * Math.sin(lat) };
  }

  function ecef2geo(p, E) {
    const lon = Math.atan2(p.y, p.x), r = Math.hypot(p.x, p.y);
    let lat = Math.atan2(p.z, r * (1 - E.e2)), h = 0;
    for (let i = 0; i < 10; i++) {
      const s = Math.sin(lat);
      const N = E.a / Math.sqrt(1 - E.e2 * s * s);
      h = r / Math.cos(lat) - N;
      lat = Math.atan2(p.z, r * (1 - E.e2 * N / (N + h)));
    }
    const s = Math.sin(lat);
    const N = E.a / Math.sqrt(1 - E.e2 * s * s);
    h = r / Math.cos(lat) - N;
    return { lat: lat * R2D, lon: lon * R2D, h: h };
  }

  function helmert(p, inv) {
    const ar = Math.PI / (180 * 3600);
    let dx = p.dx || 0, dy = p.dy || 0, dz = p.dz || 0;
    let rx = (p.rx || 0) * ar, ry = (p.ry || 0) * ar, rz = (p.rz || 0) * ar;
    let s = (p.s || 0) * 1e-6;
    if (inv) { dx = -dx; dy = -dy; dz = -dz; rx = -rx; ry = -ry; rz = -rz; s = -s; }
    const k = 1 + s;
    return {
      x: dx + k * (p.x - rz * p.y + ry * p.z),
      y: dy + k * (rz * p.x + p.y - rx * p.z),
      z: dz + k * (-ry * p.x + rx * p.y + p.z)
    };
  }

  function wgsToSk42(lat, lon, params) {
    const p = params || DEFAULT_SK42;
    const g = ecef2geo(helmert(geo2ecef(lat, lon, 0, WGS), p, true), KRAS);
    return { lat: g.lat, lon: g.lon };
  }

  function sk42ToWgs(lat, lon, params) {
    const p = params || DEFAULT_SK42;
    const g = ecef2geo(helmert(geo2ecef(lat, lon, 0, KRAS), p, false), WGS);
    return { lat: g.lat, lon: g.lon };
  }

  /* ---------- зоны ---------- */
  function zoneFromLon(lon) { return Math.floor((lon + 180) / 6) + 1; }
  function lonFromZone(z) { return (z - 1) * 6 - 180 + 3; }
  // СК-42 (Гаусс-Крюгер, российская нумерация): зоны от 0°, зона 7 = 36…42°
  function zoneSk42(lon) { return Math.floor(lon / 6) + 1; }
  function lonFromZoneSk42(z) { return z * 6 - 3; }

  function sk42Forward(lat, lon, zone, params) {
    const g = wgsToSk42(lat, lon, params);
    const z = zone || zoneSk42(g.lon);
    const r = gkForward(g.lat, g.lon, lonFromZoneSk42(z), KRAS);
    return { X: r.X, Y: r.Y + z * 1e6, zone: z };
  }

  function sk42Inverse(X, Y, params) {
    let z = Math.floor(Y / 1e6);
    if (!(z >= 1 && z <= 60)) z = zoneSk42(0);
    const g = gkInverse(X, Y - z * 1e6, lonFromZoneSk42(z), KRAS);
    return sk42ToWgs(g.lat, g.lon, params);
  }

  function utmForward(lat, lon, zone) {
    const z = zone || zoneFromLon(lon);
    const r = gkForward(lat, lon, lonFromZone(z), WGS, 0.9996, 500000, 0);
    return { E: r.Y, N: r.X, zone: z, south: lat < 0 };
  }

  function utmInverse(E, N, zone) {
    return gkInverse(N, E, lonFromZone(zone), WGS, 0.9996, 500000, 0);
  }

  /* ---------- МСК ---------- */
  function mskParams(msk) {
    const ell = msk.ell === 'wgs84' ? WGS : KRAS;
    return { lon0: msk.lon0 || 0, fe: msk.fe || 0, fn: msk.fn || 0, k: msk.k || 1, E: ell, datum: msk.datum || 'sk42' };
  }

  function mskForward(lat, lon, msk) {
    const p = mskParams(msk);
    const g = p.datum === 'sk42' ? wgsToSk42(lat, lon, msk.helm) : { lat: lat, lon: lon };
    const r = gkForward(g.lat, g.lon, p.lon0, p.E, p.k, p.fe, p.fn);
    return { X: r.X, Y: r.Y };
  }

  function mskInverse(X, Y, msk) {
    const p = mskParams(msk);
    const g = gkInverse(X, Y, p.lon0, p.E, p.k, p.fe, p.fn);
    return p.datum === 'sk42' ? sk42ToWgs(g.lat, g.lon, msk.helm) : g;
  }

  /* ---------- меркатор ---------- */
  function lonToX(lon) { return (lon + 180) / 360; }
  function latToY(lat) {
    const s = Math.sin(lat * D2R);
    return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  }
  function xToLon(x) { return x * 360 - 180; }
  function yToLat(y) { return (2 * Math.atan(Math.exp((0.5 - y) * 2 * Math.PI)) - Math.PI / 2) * R2D; }

  function worldPx(lat, lon, zoom) {
    const n = TILE * Math.pow(2, zoom);
    return { x: lonToX(lon) * n, y: latToY(lat) * n };
  }

  /* ---------- метрика ---------- */
  function haversine(lat1, lon1, lat2, lon2) {
    const R = 6371008.8, p1 = lat1 * D2R, p2 = lat2 * D2R;
    const dp = (lat2 - lat1) * D2R, dl = (lon2 - lon1) * D2R;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  function bearing(lat1, lon1, lat2, lon2) {
    const p1 = lat1 * D2R, p2 = lat2 * D2R, dl = (lon2 - lon1) * D2R;
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (Math.atan2(y, x) * R2D + 360) % 360;
  }

  function destination(lat, lon, brg, dist) {
    const R = 6371008.8, d = dist / R, b = brg * D2R, p1 = lat * D2R, l1 = lon * D2R;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
    const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return { lat: p2 * R2D, lon: ((l2 * R2D + 540) % 360) - 180 };
  }

  /* ---------- форматирование ---------- */
  function dms(v, isLat) {
    const hemi = isLat ? (v >= 0 ? 'С' : 'Ю') : (v >= 0 ? 'В' : 'З');
    v = Math.abs(v);
    let d = Math.floor(v), m = Math.floor((v - d) * 60);
    let s = ((v - d) * 60 - m) * 60;
    if (s >= 59.995) { s = 0; m++; } if (m >= 60) { m = 0; d++; }
    return d + '°' + String(m).padStart(2, '0') + "'" + s.toFixed(1).padStart(4, '0') + '"' + hemi;
  }

  function group(v, dec) {
    const neg = v < 0, s = Math.abs(v).toFixed(dec === undefined ? 0 : dec).split('.');
    return (neg ? '-' : '') + s[0] + (s[1] ? ',' + s[1] : '');
  }

  function parts(lat, lon, st) {
    const cs = st.cs || 'sk42';
    if (cs === 'wgs84') {
      return [{ k: 'Ш', v: lat.toFixed(6) + '°' }, { k: 'Д', v: lon.toFixed(6) + '°' }];
    }
    if (cs === 'utm') {
      const u = utmForward(lat, lon, st.zoneMode === 'manual' ? st.zone : null);
      return [{ k: 'Зона', v: u.zone }, { k: 'E', v: group(u.E) }, { k: 'N', v: group(u.N) }];
    }
    if (cs === 'msk') {
      const m = mskForward(lat, lon, st.msk || {});
      return [{ k: 'X', v: group(m.X) }, { k: 'Y', v: group(m.Y) }];
    }
    const s = sk42Forward(lat, lon, st.zoneMode === 'manual' ? st.zone : null, st.sk42);
    return [{ k: 'X', v: group(s.X) }, { k: 'Y', v: group(s.Y) }, { k: 'Зона', v: s.zone }];
  }

  function format(lat, lon, st) {
    return parts(lat, lon, st).map(p => p.k + ' ' + p.v).join('  ');
  }

  // координаты без номера зоны — для панели, где вместо зоны показывается высота
  function formatXY(lat, lon, st) {
    return parts(lat, lon, st).filter(p => p.k !== 'Зона').map(p => p.k + ' ' + p.v).join('  ');
  }

  // одна строка для панели: «X=5326884  Y=5399322  H=372»
  function formatXYH(lat, lon, st, h) {
    const ps = parts(lat, lon, st).filter(p => p.k !== 'Зона');
    const hv = (h === null || h === undefined || !isFinite(h)) ? '—' : String(Math.round(h));
    return ps.map(p => p.k + '=' + p.v).join('  ') + '  H=' + hv;
  }

  function short(lat, lon, st) {
    const cs = st.cs || 'sk42';
    if (cs === 'wgs84') return lat.toFixed(5) + ', ' + lon.toFixed(5);
    if (cs === 'utm') { const u = utmForward(lat, lon, st.zoneMode === 'manual' ? st.zone : null); return u.zone + ' · ' + Math.round(u.E) + ' / ' + Math.round(u.N); }
    if (cs === 'msk') { const m = mskForward(lat, lon, st.msk || {}); return Math.round(m.X) + ' / ' + Math.round(m.Y); }
    const s = sk42Forward(lat, lon, st.zoneMode === 'manual' ? st.zone : null, st.sk42);
    return Math.round(s.X) + ' / ' + Math.round(s.Y);
  }

  /* ---------- ввод координат ---------- */
  function parseDms(text) {
    const t = String(text).replace(/[°'′"″\s]/g, ' ').replace(/,/g, '.').trim();
    const m = t.match(/^(-?\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)(?:\s+(\d+(?:\.\d+)?))?$/);
    if (!m) {
      const v = parseFloat(t);
      return isNaN(v) ? null : v;
    }
    const d = Math.abs(parseFloat(m[1])), mi = parseFloat(m[2]), s = m[3] ? parseFloat(m[3]) : 0;
    const sign = /[ЮюS sЗзW w]/.test(text) ? -1 : (parseFloat(m[1]) < 0 ? -1 : 1);
    return sign * (d + mi / 60 + s / 3600);
  }

  function fromParts(vals, st) {
    const cs = st.cs || 'sk42';
    try {
      if (cs === 'wgs84') {
        const lat = parseDms(vals.lat), lon = parseDms(vals.lon);
        if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
        return { lat: lat, lon: lon };
      }
      if (cs === 'utm') {
        const z = parseInt(vals.zone || st.zone, 10), E = parseFloat(String(vals.e).replace(/\s/g, '')), N = parseFloat(String(vals.n).replace(/\s/g, ''));
        if (!(z >= 1 && z <= 60) || isNaN(E) || isNaN(N)) return null;
        return utmInverse(E, N, z);
      }
      const X = parseFloat(String(vals.x).replace(/\s/g, '')), Y = parseFloat(String(vals.y).replace(/\s/g, ''));
      if (isNaN(X) || isNaN(Y)) return null;
      if (cs === 'msk') return mskInverse(X, Y, st.msk || {});
      return sk42Inverse(X, Y, st.sk42);
    } catch (e) { return null; }
  }

  global.Geo = {
    D2R, R2D, TILE, ELL, DEFAULT_SK42,
    gkForward, gkInverse, wgsToSk42, sk42ToWgs, sk42Forward, sk42Inverse,
    utmForward, utmInverse, mskForward, mskInverse,
    zoneFromLon, lonFromZone, zoneSk42, lonFromZoneSk42,
    lonToX, latToY, xToLon, yToLat, worldPx,
    haversine, bearing, destination,
    dms, group, parts, format, formatXY, formatXYH, short, fromParts, parseDms
  };
})(window);
