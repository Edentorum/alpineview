/* AlpineView — интерфейс и карта. */
(function () {
  'use strict';

  const el = id => document.getElementById(id);
  const D2R = Math.PI / 180;

  /* ---------- экран запуска ---------- */
  function bootStep(pct, text) {
    const bar = document.getElementById('bootBar');
    const txt = document.getElementById('bootText');
    if (bar) bar.style.width = Math.max(0, Math.min(100, pct)).toFixed(1) + '%';
    if (txt && text) txt.textContent = text;
  }

  function bootDone() {
    const b = document.getElementById('boot');
    if (!b) return;
    bootStep(100, 'Готово');
    b.classList.add('gone');
    setTimeout(() => { if (b.parentNode) b.parentNode.removeChild(b); }, 420);
  }

  // пунктиры для линии маршрута
  const ROUTE_DASH = {
    solid: null,
    dash: [16, 9],
    dot: [4, 4],
    dashdot: [16, 6, 4, 6],
    long: [30, 14]
  };

  /* ============================ настройки ============================ */
  const DEFAULTS = {
    cs: 'sk42',
    zoneMode: 'auto',
    zone: 7,
    units: 'm',
    pointSize: 6,
    pointMin: 4,
    pointMax: 9,
    lineWidth: 2,
    routeStyle: 'dash',
    routeWidth: 4,
    areaLineColor: '#ff4d4d',
    areaFillColor: '#4fb99f',
    areaFillOpacity: 0.25,
    markColor: '#e0a03a',
    labels: true,
    showGrid: false,
    gridStep: 1,
    gridWidth: 1,
    centerDot: true,
    centerSize: 6,
    centerColor: '#ff4d4d',
    rings: false,
    ringStep: 0,
    ringCount: 4,
    ringWidth: 1.2,
    ringColor: '#e0a03a',
    sk42: Object.assign({}, Geo.DEFAULT_SK42),
    msk: { name: 'МСК', lon0: 39, fe: 0, fn: 0, k: 1, ell: 'kras', datum: 'sk42' },
    source: 'osm',
    offline: false
  };

  let ST = loadJSON('av.settings', null);
  ST = mergeDeep(JSON.parse(JSON.stringify(DEFAULTS)), ST || {});

  function loadJSON(k, def) {
    try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : def; } catch (e) { return def; }
  }
  let stateSaveTimer = null;
  // состояние уходит на диск не только при закрытии: окно может закрыться
  // без pagehide, и тогда настройки и список слоёв терялись
  function queueUIState() {
    if (stateSaveTimer) clearTimeout(stateSaveTimer);
    stateSaveTimer = setTimeout(() => { stateSaveTimer = null; pushUIState(); }, 1200);
  }

  function saveJSON(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); queueUIState(); }
    catch (e) {
      // переполнение: тяжёлые слои уводим на диск и вычищаем из хранилища браузера
      let freed = false;
      try {
        if (typeof LAYERS !== 'undefined' && Array.isArray(LAYERS)) {
          for (const L of LAYERS) {
            if (Array.isArray(L.features) && L.features.length > 2000 && !L.heavy) {
              L.heavy = L.features.length; L.compact = 1; saveLayerFile(L); freed = true;
            }
          }
          if (freed) {
            const light = LAYERS.map(L => {
              if (!L.heavy) return L;
              const c = Object.assign({}, L);
              delete c.features; delete c.cdata; delete c.ix;
              return c;
            });
            localStorage.setItem('av.layers', JSON.stringify(light));
            localStorage.setItem(k, JSON.stringify(v));
            queueUIState();
            return;
          }
        }
      } catch (e2) { /* не помогло */ }
      toast('Не удалось сохранить: переполнено хранилище', true);
    }
  }
  function mergeDeep(a, b) {
    for (const k in b) {
      if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k])) {
        a[k] = mergeDeep(a[k] && typeof a[k] === 'object' ? a[k] : {}, b[k]);
      } else if (b[k] !== undefined) a[k] = b[k];
    }
    return a;
  }

  /* ============================== состояние ============================== */
  const view = Object.assign({ lat: 55.7539, lon: 37.6208, zoom: 11 }, loadJSON('av.view', {}));
  if (typeof view.lat !== 'number' || !isFinite(view.lat)) view.lat = 55.7539;
  if (typeof view.lon !== 'number' || !isFinite(view.lon)) view.lon = 37.6208;
  if (typeof view.zoom !== 'number' || !isFinite(view.zoom)) view.zoom = 11;
  let LAYERS = loadJSON('av.layers', []);
  if (!Array.isArray(LAYERS)) LAYERS = [];
  for (const L of LAYERS) if (!Array.isArray(L.features)) L.features = [];
  // единый стек карт: порядок в массиве = порядок отрисовки (0 — нижний слой)
  let MAPS = loadJSON('av.maps', null);
  // если список карт уже сохранялся, при запуске ничего не включаем сами: видимость — как оставил пользователь
  const MAPS_SAVED = Array.isArray(MAPS);
  if (!MAPS_SAVED) {
    MAPS = [];
    for (const r of loadJSON('av.rasters', [])) {
      MAPS.push({
        id: uid(), kind: 'image', file: r.file, name: r.name || r.file,
        bounds: r.bounds, opacity: r.opacity == null ? 1 : r.opacity,
        visible: r.visible !== false
      });
    }
  }
  let TARGET = loadJSON('av.target', null);
  let REF = loadJSON('av.ref', null);
  let SOURCES = [];
  // убранные пользователем .mbtiles не подхватываются заново
  const MBT_DROPPED = loadJSON('av.mbtDropped', []);
  // убираем повторы .mbtiles, накопившиеся при разных путях к одному файлу
  (function dedupeMbtiles() {
    const seen = {};
    MAPS = MAPS.filter(m => {
      if (m.kind !== 'mbtiles') return true;
      const k = (m.name || '') + '|' + (m.minzoom || 0) + '|' + (m.maxzoom || 0);
      if (seen[k]) return false;
      seen[k] = 1;
      return true;
    });
  })();
  // онлайн-карты больше не используются: в списке только файлы и снимки
  MAPS = MAPS.filter(m => m.kind !== 'online');
  let cursor = null;
  let selected = null;
  let measure = null;
  let mode = null;              // 'measure' | 'point' | null
  let TRACK = null;             // создаваемый трек/маршрут
  let EDIT = null;              // правка существующего маршрута: {L, f, drag, addEnd, orig}
  let trackClick = false;       // нажатие ЛКМ в режиме создания
  let trackCursor = null;       // позиция курсора для «резинки»
  let dirty = true;
  let W = 0, H = 0, DPR = 1;
  let gridCache = { key: '', lines: [] };
  let SQ = null;                // найденный квадрат: { code, x0, x1, y0, y1, ring: [[lat,lon],...] }

  const USER = () => {
    let l = LAYERS.find(x => x.user);
    if (!l) { l = { id: uid(), name: 'Мои точки', color: '#e0a03a', visible: true, features: [], user: true }; LAYERS.push(l); }
    return l;
  };

  function uid() { return 'l' + Math.random().toString(36).slice(2, 9); }

  const COLORS = ['#4fb99f', '#e0a03a', '#5aa9e6', '#d4604a', '#b07de0', '#8fd14f', '#e6c85a', '#62d0c4'];

  /* ============================ карта: холст ============================ */
  const cv = el('map');
  const ctx = cv.getContext('2d');
  const tileCache = new Map();
  const tileImg = new Map();

  function resize() {
    const r = el('view').getBoundingClientRect();
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    W = Math.max(100, Math.round(r.width));
    H = Math.max(100, Math.round(r.height));
    cv.width = Math.round(W * DPR);
    cv.height = Math.round(H * DPR);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    dirty = true;
  }
  window.addEventListener('resize', resize);

  function saveMaps() { saveJSON('av.maps', MAPS); }

  function mapAlpha(m) { return m.opacity == null ? 1 : Math.max(0, Math.min(1, m.opacity)); }

  function mapsVisible() {
    return MAPS.filter(m => m.visible !== false && mapAlpha(m) > 0);
  }

  function topOnline() {
    const v = mapsVisible().filter(m => m.kind === 'online');
    return v.length ? v[v.length - 1] : null;
  }

  function src() {
    const m = topOnline();
    const id = m ? m.src : ST.source;
    return SOURCES.find(s => s.id === id) || SOURCES[0] ||
      { id: 'osm', max: 19, attr: '' };
  }

  function maxZoom() {
    let z = 18;
    for (const m of mapsVisible()) {
      if (m.kind === 'online') {
        const s = SOURCES.find(x => x.id === m.src);
        z = Math.max(z, Math.min(20, (s && s.max) || 19));
      } else if (m.kind === 'mbtiles') {
        z = Math.max(z, Math.min(20, m.maxzoom || 18));
      }
    }
    return Math.min(21, z + 2);
  }

  function clamp(n, a, b) { return n < a ? a : n > b ? b : n; }

  function tileKey(s, z, x, y) { return s + '/' + z + '/' + x + '/' + y; }

  const TILE_CACHE_MAX = 480;        // декодированный тайл 256x256 — это ~256 КБ памяти

  function dropTile(key) {
    const t = tileCache.get(key);
    if (!t) return;
    tileCache.delete(key);
    try { t.img.src = ''; } catch (e) { /* уже отпущено */ }
  }

  function loadTile(url) {
    let t = tileCache.get(url);
    if (t) {
      if (tileCache.delete(url)) tileCache.set(url, t);
      return t;
    }
    const img = new Image();
    t = { img: img, ok: false, err: false, tries: 0 };
    tileCache.set(url, t);
    const again = () => {
      if (t.tries >= 3 || t.ok) return;
      t.tries++;
      t.err = false;
      t.img = new Image();
      t.img.onload = () => { t.ok = true; t.err = false; dirty = true; schedule(); };
      t.img.onerror = () => { t.err = true; setTimeout(again, 1200 * t.tries); };
      t.img.src = url + '&r=' + t.tries;
    };
    img.onload = () => { t.ok = true; dirty = true; schedule(); };
    img.onerror = () => { t.err = true; setTimeout(again, 1200); };
    img.src = url;
    while (tileCache.size > TILE_CACHE_MAX) {
      dropTile(tileCache.keys().next().value);
    }
    return t;
  }

  function getTile(z, x, y, srcId) {
    if (!srcId) srcId = ST.source;
    return loadTile('/api/tile?src=' + encodeURIComponent(srcId) + '&z=' + z + '&x=' + x +
      '&y=' + y + (ST.offline ? '&offline=1' : ''));
  }

  function getMbtile(mid, z, x, y) {
    return loadTile('/api/mbtile?f=' + encodeURIComponent(mid) + '&z=' + z + '&x=' + x + '&y=' + y);
  }

  /* --------------------------- стек карт --------------------------- */
  // сколько тайлов текущего вида уже готово — показывается в нижней панели
  const tileStat = { need: 0, ok: 0, maps: 0 };

  function drawMapStack(scr) {
    const zoom = view.zoom;
    tileStat.need = 0; tileStat.ok = 0; tileStat.maps = 0;
    for (const m of MAPS) {
      if (m.visible === false) continue;
      const a = mapAlpha(m);
      if (a <= 0) continue;
      if (m.kind !== 'image') tileStat.maps++;
      ctx.save();
      ctx.globalAlpha = a;
      if (m.kind === 'image') drawMapImage(m, scr);
      else drawTiled(m, zoom);
      ctx.restore();
    }
  }

  function drawTiled(m, zoom) {
    let zmin = 0, zmax = 18, fetcher = null;
    if (m.kind === 'online') {
      const s = SOURCES.find(x => x.id === m.src);
      if (!s) return;
      zmax = Math.max(0, Math.min(19, s.max || 19));
      fetcher = (z, x, y) => getTile(z, x, y, s.id);
    } else if (m.kind === 'mbtiles') {
      zmin = Math.max(0, Math.min(19, m.minzoom || 0));
      zmax = Math.max(zmin, Math.min(19, m.maxzoom || 18));
      fetcher = (z, x, y) => getMbtile(m.mid, z, x, y);
    } else {
      return;
    }
    const z0 = Math.max(zmin, Math.min(Math.floor(zoom), zmax));
    const scale = Math.pow(2, zoom - z0);
    const n0 = 256 * Math.pow(2, z0);
    const left = Geo.lonToX(view.lon) * n0 - (W / 2) / scale;
    const top = Geo.latToY(view.lat) * n0 - (H / 2) / scale;
    const ts = 256 * scale;
    const x0 = Math.floor(left / 256), x1 = Math.floor((left + W / scale) / 256);
    const y0 = Math.floor(top / 256), y1 = Math.floor((top + H / scale) / 256);
    const lim = Math.pow(2, z0);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        if (x < 0 || y < 0 || x >= lim || y >= lim) continue;
        const dx = (x * 256 - left) * scale, dy = (y * 256 - top) * scale;
        const t = fetcher(z0, x, y);
        tileStat.need++;
        if (t.ok) {
          tileStat.ok++;
          try { ctx.drawImage(t.img, dx, dy, ts + .6, ts + .6); } catch (e) { /* недогружен */ }
        } else {
          // пока своего тайла нет — показываем кусок родительского, чтобы не было чёрных дыр
          let drawn = false;
          for (let lvl = 1; lvl <= 3 && z0 - lvl >= zmin; lvl++) {
            const sub = 128 / Math.pow(2, lvl - 1);
            const px = x >> lvl, py = y >> lvl;
            const pt = fetcher(z0 - lvl, px, py);
            if (!pt.ok) continue;
            const ox = (x % (1 << lvl)) * sub, oy = (y % (1 << lvl)) * sub;
            try {
              ctx.drawImage(pt.img, ox, oy, sub, sub, dx, dy, ts + .6, ts + .6);
              drawn = true;
            } catch (e) { /* недогружен */ }
            break;
          }
          if (!drawn && ST.offline && m.kind === 'online') {
            ctx.fillStyle = 'rgba(255,255,255,.02)';
            ctx.fillRect(dx, dy, ts, ts);
          }
        }
      }
    }
  }

  // тихая подгрузка тайлов вокруг экрана: движение перестаёт упираться в сеть
  let prefetchTimer = null;

  function schedulePrefetch() {
    if (prefetchTimer) clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(prefetchTiles, 600);
  }

  function prefetchTiles() {
    prefetchTimer = null;
    const m = mapsVisible().find(x => x.kind === 'online' || x.kind === 'mbtiles');
    if (!m) return;
    let zmin = 0, zmax = 18, fetcher = null;
    if (m.kind === 'online') {
      const s = SOURCES.find(x => x.id === m.src);
      if (!s) return;
      zmax = Math.max(0, Math.min(19, s.max || 19));
      fetcher = (z, x, y) => getTile(z, x, y, s.id);
    } else {
      zmin = Math.max(0, Math.min(19, m.minzoom || 0));
      zmax = Math.max(zmin, Math.min(19, m.maxzoom || 18));
      fetcher = (z, x, y) => getMbtile(m.mid, z, x, y);
    }
    const z0 = Math.max(zmin, Math.min(Math.floor(view.zoom), zmax));
    const n0 = 256 * Math.pow(2, z0);
    const left = Geo.lonToX(view.lon) * n0 - W / 2;
    const top = Geo.latToY(view.lat) * n0 - H / 2;
    const x0 = Math.floor(left / 256) - 1, x1 = Math.floor((left + W) / 256) + 1;
    const y0 = Math.floor(top / 256) - 1, y1 = Math.floor((top + H) / 256) + 1;
    const lim = Math.pow(2, z0);
    let n = 0;
    for (let x = x0; x <= x1 && n < 60; x++) {
      for (let y = y0; y <= y1 && n < 60; y++) {
        if (x < 0 || y < 0 || x >= lim || y >= lim) continue;
        fetcher(z0, x, y);
        n++;
      }
    }
  }

  function drawMapImage(m, scr) {
    const b = m.bounds;                        // [запад, юг, восток, север]
    if (!b) return;
    const t = rasterImage(m.file);
    if (!t.ok) return;
    const [x1, y1] = scr(b[3], b[0]);          // северо-запад
    const [x2, y2] = scr(b[1], b[2]);          // юго-восток
    const w = x2 - x1, h = y2 - y1;
    if (w <= 0 || h <= 0) return;
    if (x2 < -50 || x1 > W + 50 || y2 < -50 || y1 > H + 50) return;
    try { ctx.drawImage(t.img, x1, y1, w, h); } catch (e) { /* недогружен */ }
  }

  /* --------------------------- отрисовка --------------------------- */
  // метров на пиксель при данном масштабе и широте
  function metersPerPixel(z, lat) {
    return 156543.03392 * Math.cos((lat || 0) * Math.PI / 180) / Math.pow(2, z);
  }

  // размер маркера зависит от масштаба: в отдалении чуть крупнее, вблизи мельче,
  // но не меньше читаемого минимума — на 2 м/пиксель он минимальный
  // пределы размера маркера из настроек
  function pointLimits() {
    const base = Math.max(3, Math.round(ST.pointSize || 6));
    return [Math.max(2, Math.round(base * 0.7)), Math.max(base, Math.round(base * 1.8))];
  }

  function zoomPointSize(z) {
    const base = ST.pointSize || 6;
    const lim = pointLimits(), pmin = lim[0], pmax = lim[1];
    const mpp = Math.max(0.05, metersPerPixel(z, view.lat));
    // при приближении точки не мельчают: вблизи они чуть крупнее, но не меньше базового
    let k = 1;
    if (mpp < 4) k = Math.min(1.6, 1 + (Math.log(4 / mpp) / Math.LN2) * 0.12);
    const sz = Math.round(base * k * 2) / 2;
    return Math.max(pmin, Math.min(pmax, sz));
  }

  // масштабная линейка внизу экрана
  function niceMeters(mpp, maxPx) {
    const maxM = mpp * maxPx;
    const pow = Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, maxM))));
    let best = pow;
    for (const k of [1, 2, 5, 10]) {
      const v = k * pow;
      if (v <= maxM) best = v;
    }
    return best;
  }

  function updateScaleBar() {
    const bar = el('scalebar');
    if (!bar) return;
    const mpp = Math.max(0.01, metersPerPixel(view.zoom, view.lat));
    const m = niceMeters(mpp, 150);
    const px = Math.max(24, Math.min(220, m / mpp));
    const i = bar.querySelector('i'), b = bar.querySelector('b');
    if (i) i.style.width = Math.round(px) + 'px';
    if (b) b.textContent = fmtDist(m);
  }

  function render() {
    if (!W || !H) resize();
    const zoom = view.zoom;
    updateScaleBar();

    // проекция точки
    const n = 256 * Math.pow(2, zoom);
    const ccx = Geo.lonToX(view.lon) * n, ccy = Geo.latToY(view.lat) * n;
    const scr = (lat, lon) => {
      const x = Geo.lonToX(lon) * n - ccx + W / 2;
      const y = Geo.latToY(lat) * n - ccy + H / 2;
      return [x, y];
    };

    ctx.fillStyle = '#0e1113';
    ctx.fillRect(0, 0, W, H);

    drawMapStack(scr);
    drawGrid(scr);

    // слои
    const vis = LAYERS.filter(l => l.visible !== false);
    const ptSize = zoomPointSize(zoom);
    // вблизи точки крупнее (не меньше базового), вдали — мельче, чтобы не сливались
    const ptRad = Math.max(2, ptSize * (metersPerPixel(zoom, view.lat) < 20 ? 0.9 : 0.45));
    for (const L of vis) {
      for (const f of L.features) {
        if (f.kind === 'line' || f.kind === 'area') {
          if (routeHidden(L, f)) continue;
          const pts = f.coords;
          if (!pts || pts.length < 2) continue;
          ctx.beginPath();
          let started = false;
          for (let i = 0; i < pts.length; i++) {
            const [sx, sy] = scr(pts[i][1], pts[i][0]);
            if (sx < -4000 || sx > W + 4000 || sy < -4000 || sy > H + 4000) { started = false; continue; }
            if (!started) { ctx.moveTo(sx, sy); started = true; } else ctx.lineTo(sx, sy);
          }
          ctx.lineJoin = 'round';
          ctx.lineCap = 'round';
          const col = f.color || L.color;
          let lw = Math.max(0.8, Math.min(12, f.width || ST.lineWidth || 2));
          if (f.kind === 'area') {
            const ap = f.props || {};
            const fillCol = ap.fillColor || f.color || L.color || '#4fb99f';
            const fo = ap.fillOpacity != null && isFinite(Number(ap.fillOpacity))
              ? Math.max(0, Math.min(1, Number(ap.fillOpacity))) : 0.18;
            try { ctx.closePath(); } catch (e) { /* путь ещё не начат */ }
            ctx.fillStyle = hexA(fillCol, fo);
            ctx.fill();
            ctx.strokeStyle = f.color || L.lineColor || L.color;
            ctx.lineWidth = Math.max(0.8, Math.min(12, f.width || ST.lineWidth || 2));
            ctx.stroke();
          } else {
            if (f.props && (f.props.route || f.props.track)) {
              lw = Math.max(0.8, Math.min(12, L.lineWidth || ST.routeWidth || lw));
            } else if (L.lineWidth) {
              lw = Math.max(0.8, Math.min(12, L.lineWidth));
            }
            const ds = ROUTE_DASH[L.lineStyle || ST.routeStyle || 'dash'];
            if (ds) ctx.setLineDash(ds);
            ctx.strokeStyle = L.lineColor || col;
            ctx.lineWidth = lw;
            ctx.stroke();
            ctx.setLineDash([]);
          }
        }
      }
    }

    // подписи именованных вершин и расстояний от первой вершины — видны всегда,
    // а не только в режиме правки
    let vlabelCount = 0;
    ctx.save();
    ctx.font = '600 12px "Segoe UI", sans-serif';
    ctx.textAlign = 'left';
    ctx.lineWidth = 3;
    for (const L of vis) {
      if (vlabelCount >= 1500) break;
      for (const f of (L.features || [])) {
        if (!f || (f.kind !== 'line' && f.kind !== 'area') || !f.coords || f.coords.length < 2) continue;
        if (routeHidden(L, f)) continue;
        if (EDIT && EDIT.f === f) continue; // в правке подписи рисуются ниже с текущими именами
        const names = lineNames(f);
        const showDist = !!(f.props && f.props.showDist);
        const hasN = hasLineNames(names);
        if (!hasN && !showDist) continue;
        if (hasN) {
          ctx.textBaseline = 'bottom';
          ctx.fillStyle = '#ffffff';
          for (let i = 0; i < f.coords.length && i < names.length && vlabelCount < 1500; i++) {
            const nm = String(names[i] == null ? '' : names[i]).trim();
            if (!nm) continue;
            const [sx3, sy3] = scr(f.coords[i][1], f.coords[i][0]);
            if (sx3 < -120 || sx3 > W + 120 || sy3 < -30 || sy3 > H + 30) continue;
            ctx.strokeStyle = 'rgba(0,0,0,.88)';
            ctx.strokeText(nm, sx3 + 7, sy3 - 5);
            ctx.fillText(nm, sx3 + 7, sy3 - 5);
            vlabelCount++;
          }
        }
        if (showDist) {
          const cum = cumulativeDistances(f.coords);
          ctx.textBaseline = 'top';
          ctx.fillStyle = '#ffe6a3';
          for (let i = 1; i < f.coords.length && i < cum.length && vlabelCount < 1500; i++) {
            const [sx3, sy3] = scr(f.coords[i][1], f.coords[i][0]);
            if (sx3 < -120 || sx3 > W + 120 || sy3 < -30 || sy3 > H + 30) continue;
            const txt = '1→' + (i + 1) + ': ' + fmtDist(cum[i]);
            ctx.strokeStyle = 'rgba(0,0,0,.9)';
            ctx.strokeText(txt, sx3 + 7, sy3 + 8);
            ctx.fillText(txt, sx3 + 7, sy3 + 8);
            vlabelCount++;
          }
        }
        if (vlabelCount >= 1500) break;
      }
    }
    ctx.restore();

    // правка маршрута: вершины-квадратики
    if (EDIT) {
      const pts = EDIT.f.coords;
      ctx.save();
      ctx.lineWidth = 1.4;
      for (let i = 0; i < pts.length; i++) {
        const [sx2, sy2] = scr(pts[i][1], pts[i][0]);
        if (sx2 < -20 || sx2 > W + 20 || sy2 < -20 || sy2 > H + 20) continue;
        ctx.beginPath();
        ctx.rect(sx2 - 4, sy2 - 4, 8, 8);
        ctx.fillStyle = i === EDIT.drag ? '#ffd400' : '#ffffff';
        ctx.fill();
        ctx.strokeStyle = '#0b0f11';
        ctx.stroke();
        const vn = EDIT.names && String(EDIT.names[i] || '').trim();
        if (vn) {
          ctx.font = '600 12px "Segoe UI", sans-serif';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'bottom';
          ctx.lineWidth = 3;
          ctx.strokeStyle = 'rgba(0,0,0,.88)';
          ctx.strokeText(vn, sx2 + 7, sy2 - 5);
          ctx.fillStyle = '#ffffff';
          ctx.fillText(vn, sx2 + 7, sy2 - 5);
        }
      }
      if (EDIT.showDist && EDIT.f.coords.length > 1) {
        const cum = cumulativeDistances(EDIT.f.coords);
        ctx.font = '600 11.5px "Segoe UI", sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(0,0,0,.9)';
        ctx.fillStyle = '#ffe6a3';
        for (let i = 1; i < EDIT.f.coords.length; i++) {
          const [sx2, sy2] = scr(EDIT.f.coords[i][1], EDIT.f.coords[i][0]);
          if (sx2 < -120 || sx2 > W + 120 || sy2 < -30 || sy2 > H + 30) continue;
          const txt = '1→' + (i + 1) + ': ' + fmtDist(cum[i]);
          ctx.strokeText(txt, sx2 + 7, sy2 + 8);
          ctx.fillText(txt, sx2 + 7, sy2 + 8);
        }
      }
      ctx.restore();
    }

    // создаваемый трек/маршрут: линия, вершины и «резинка» до курсора
    if (TRACK && TRACK.pts.length) {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      const ds = ROUTE_DASH[TRACK.style || 'dash'];
      ctx.setLineDash(ds || []);
      ctx.beginPath();
      for (let i = 0; i < TRACK.pts.length; i++) {
        const [sx, sy] = scr(TRACK.pts[i].lat, TRACK.pts[i].lon);
        if (i) ctx.lineTo(sx, sy); else ctx.moveTo(sx, sy);
      }
      if (TRACK.kind === 'area' && TRACK.pts.length >= 3) {
        ctx.closePath();
        ctx.fillStyle = hexA(TRACK.fillColor || TRACK.color || '#4fb99f',
          Math.max(0, Math.min(1, TRACK.fillOpacity != null ? TRACK.fillOpacity : 0.25)));
        ctx.fill();
      }
      ctx.strokeStyle = TRACK.color || '#ff4d4d';
      ctx.lineWidth = Math.max(1, TRACK.width || 4);
      ctx.stroke();
      if (trackCursor) {
        const last = TRACK.pts[TRACK.pts.length - 1];
        const [lx, ly] = scr(last.lat, last.lon);
        const [mx, my] = scr(trackCursor.lat, trackCursor.lon);
        ctx.beginPath();
        ctx.setLineDash([6, 5]);
        ctx.moveTo(lx, ly); ctx.lineTo(mx, my);
        ctx.lineWidth = Math.max(1, (TRACK.width || 4) / 2);
        ctx.strokeStyle = hexA(TRACK.color || '#ff4d4d', .75);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      for (const p of TRACK.pts) {
        const [sx, sy] = scr(p.lat, p.lon);
        ctx.beginPath();
        ctx.arc(sx, sy, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = TRACK.color || '#ff4d4d';
        ctx.stroke();
        const vn = String(p.name || '').trim();
        if (vn) {
          ctx.font = '600 12px "Segoe UI", sans-serif';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'bottom';
          ctx.lineWidth = 3;
          ctx.strokeStyle = 'rgba(0,0,0,.88)';
          ctx.strokeText(vn, sx + 7, sy - 5);
          ctx.fillStyle = '#ffffff';
          ctx.fillText(vn, sx + 7, sy - 5);
        }
      }
      if (TRACK.showDist && TRACK.pts.length > 1) {
        const cum = cumulativeDistances(TRACK.pts.map(p => [p.lon, p.lat]));
        ctx.font = '600 11.5px "Segoe UI", sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(0,0,0,.9)';
        ctx.fillStyle = '#ffe6a3';
        for (let i = 1; i < TRACK.pts.length; i++) {
          const [sx, sy] = scr(TRACK.pts[i].lat, TRACK.pts[i].lon);
          if (sx < -120 || sx > W + 120 || sy < -30 || sy > H + 30) continue;
          const txt = '1→' + (i + 1) + ': ' + fmtDist(cum[i]);
          ctx.strokeText(txt, sx + 7, sy + 8);
          ctx.fillText(txt, sx + 7, sy + 8);
        }
      }
      ctx.restore();
    }

    // точки (после линий, чтобы были сверху); при удержании или перетаскивании — скрыты
    const k = n / 256;
    if (!hidePoints) for (const L of vis) {
      // большие слои рисуем пачками по цветам: круги одним путём на цвет, без подписей
      if (L.features.length > 1500) {
        const ix = ptIndex(L);
        const hs = hidSet(L), hgs = hgroupSet(L);
        const cdat = L.cdata;
        const many = ix.n;
        const rad = ptRad;
        const TWO = Math.PI * 2;
        const cell = many > 250000 ? 2 : 0;
        // проходим два раза: сначала тёмный ободок (одинаковый для всех),
        // потом сами цветные круги поверх — иначе часть точек окажется без окантовки
        for (let pass = 0; pass < 2; pass++) {
          const seen = cell ? new Set() : null;
          let cur = -2;
          let open = false;
          if (pass === 0) {
            ctx.fillStyle = '#0b0f11';
            ctx.beginPath();
            open = true;
          }
          for (let j = 0; j < ix.n; j++) {
            const orig = ix.map[j];
            if (hs.size && hs.has(orig)) continue;
            if (hgs.size && cdat && hgs.has(cdat.gi[orig])) continue;
            const sx = ix.wx[j] * k - ccx + W / 2;
            if (sx < -20 || sx > W + 20) continue;
            const sy = ix.wy[j] * k - ccy + H / 2;
            if (sy < -20 || sy > H + 20) continue;
            if (seen) {
              const key = ((sx / cell) | 0) * 100000 + ((sy / cell) | 0);
              if (seen.has(key)) continue;
              seen.add(key);
            }
            if (pass === 0) {
              ctx.moveTo(sx + rad + 1.6, sy);
              ctx.arc(sx, sy, rad + 1.6, 0, TWO);
              continue;
            }
            const c = ix.ci[j];
            if (c !== cur) {
              if (open) { ctx.fill(); open = false; }
              cur = c;
              ctx.fillStyle = ix.pal[c];
              ctx.beginPath();
              open = true;
            }
            ctx.moveTo(sx + rad, sy);
            ctx.arc(sx, sy, rad, 0, TWO);
          }
          if (open) ctx.fill();
        }
        // подписи: цифры из названия точки, под маркером
        if (ST.labels) {
          const lab = new Set();
          let drawn = 0;
          ctx.font = '600 12px "Segoe UI", sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.lineWidth = 3.5;
          ctx.strokeStyle = 'rgba(0,0,0,.92)';
          ctx.fillStyle = '#ffffff';
          for (let j = 0; j < ix.n && drawn < 1200; j++) {
            const orig = ix.map[j];
            if (hs.size && hs.has(orig)) continue;
            if (hgs.size && cdat && hgs.has(cdat.gi[orig])) continue;
            const sx = ix.wx[j] * k - ccx + W / 2;
            if (sx < 0 || sx > W) continue;
            const sy = ix.wy[j] * k - ccy + H / 2;
            if (sy < 0 || sy > H) continue;
            const f = L.features[orig];
            const nm = (cdat && cdat.pn ? (cdat.pn[orig] || '') : '') ||
              (f && f.props && f.props.name) || '';
            const t = pointLabel(nm);
            if (!t) continue;
            const key = ((sx / 34) | 0) * 10000 + ((sy / 14) | 0);
            if (lab.has(key)) continue;
            lab.add(key);
            const yy = sy + rad + 2;
            ctx.strokeText(t, sx, yy);
            ctx.fillText(t, sx, yy);
            drawn++;
          }
          window.__avLabels = drawn;
          ctx.textAlign = 'start';
          ctx.textBaseline = 'alphabetic';
        }
        // выделенная точка рисуется отдельно — но не тогда, когда её скрыли или удалили
        if (selected && L.features.indexOf(selected) >= 0 && selected.coords &&
            !pointHidden(L, selected, ptIdxOf(selected)) && !ptIsDeleted(L, selected)) {
          const [sx, sy] = scr(selected.coords[1], selected.coords[0]);
          drawPoint(sx, sy, ptColorOf(L, selected), true, ptRad);
        }
        continue;
      }
      for (let fi = 0; fi < L.features.length; fi++) {
        const f = L.features[fi];
        if (f.kind !== 'point' || !f.coords || f.coords.length < 2) continue;
        if (pointHidden(L, f, fi)) continue;
        const [sx, sy] = scr(f.coords[1], f.coords[0]);
        if (sx < -60 || sx > W + 60 || sy < -60 || sy > H + 60) continue;
        drawPoint(sx, sy, ptColorOf(L, f), f === selected, ptRad);
        if (ST.labels && f.props && f.props.name) {
          const t = pointLabel(f.props.name);
          if (t) {
            ctx.font = '600 12px "Segoe UI", sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            ctx.lineWidth = 3.5;
            ctx.strokeStyle = 'rgba(0,0,0,.9)';
            ctx.fillStyle = '#ffffff';
            const yy = sy + ptRad + 2;
            ctx.strokeText(t, sx, yy);
            ctx.fillText(t, sx, yy);
            ctx.textAlign = 'start';
            ctx.textBaseline = 'alphabetic';
          }
        }
      }
    }

    // цель и опорная точка
    if (TARGET) {
      const [tx, ty] = scr(TARGET.lat, TARGET.lon);
      ctx.setLineDash([6, 5]);
      ctx.strokeStyle = 'rgba(224,160,58,.85)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(W / 2, H / 2);
      ctx.lineTo(tx, ty);
      ctx.stroke();
      ctx.setLineDash([]);
      if (REF) {
        const [rx, ry] = scr(REF.lat, REF.lon);
        ctx.strokeStyle = 'rgba(90,169,230,.6)';
        ctx.setLineDash([3, 4]);
        ctx.beginPath(); ctx.moveTo(rx, ry); ctx.lineTo(tx, ty); ctx.stroke();
        ctx.setLineDash([]);
      }
      drawTarget(tx, ty);
      // подпись дистанции на середине
      const mx = (W / 2 + tx) / 2, my = (H / 2 + ty) / 2;
      const dist = Geo.haversine(view.lat, view.lon, TARGET.lat, TARGET.lon);
      label(mx, my, fmtDist(dist), '#e0a03a');
    }

    if (REF) {
      const [rx, ry] = scr(REF.lat, REF.lon);
      ctx.strokeStyle = '#5aa9e6';
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.arc(rx, ry, 7, 0, 2 * Math.PI); ctx.stroke();
    }

    // измерение
    if (measure && measure.a) {
      const [ax, ay] = scr(measure.a.lat, measure.a.lon);
      ctx.strokeStyle = '#8fd14f';
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 4]);
      ctx.beginPath(); ctx.moveTo(ax, ay);
      if (measure.b) { const [bx, by] = scr(measure.b.lat, measure.b.lon); ctx.lineTo(bx, by); }
      else if (cursor) { const [bx, by] = scr(cursor.lat, cursor.lon); ctx.lineTo(bx, by); }
      ctx.stroke();
      ctx.setLineDash([]);
      mark(ax, ay, '#8fd14f');
      if (measure.b) {
        const [bx, by] = scr(measure.b.lat, measure.b.lon);
        mark(bx, by, '#8fd14f');
        const d = Geo.haversine(measure.a.lat, measure.a.lon, measure.b.lat, measure.b.lon);
        label((ax + bx) / 2, (ay + by) / 2, fmtDist(d), '#8fd14f');
      }
    }

    drawSquare(scr);
    drawRings();
    drawCenterMark();
    drawCompass();
    el('sbAttr').textContent = mapsVisible().length ? (src().attr || '') : '';
    updateStatus();
    updateSideCoords();
    dirty = false;
    schedulePrefetch();
    if (SQ) { dirty = true; schedule(); }   // мерцание рамки квадрата: перерисовка кадр за кадром
  }
  window.__avDraw = () => render();
  window.__av = { importPath: runImportPath, layers: () => LAYERS, projectJSON: projectJSON,
    edit: startLineEdit, editSave: saveLineEdit, editStop: stopLineEdit, move: movePointToFolder,
    elev: () => ({ center: elevVal.center, cursor: elevVal.cursor, keys: Object.assign({}, elevKey), cache: elevCache.size }),
    exportFolder: (title, items, fmt) => (fmt === 'gpx' ? buildFolderGPX(title, folderPointsFor(items))
      : buildFolderKML(title, folderPointsFor(items))) };

  function hexA(hex, a) {
    const h = hex.replace('#', '');
    const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }

  // подпись точки: группа цифр (как в AlpineQuest), иначе само название
  function pointLabel(name) {
    const t = String(name == null ? '' : name).trim();
    if (!t) return '';
    return t.length > 20 ? t.slice(0, 19) + '…' : t;
  }

  function drawPoint(x, y, color, sel, r) {
    // одинаковая окантовка у всех точек: тёмный ободок вокруг маркера
    ctx.beginPath();
    ctx.arc(x, y, r + 1.6, 0, 2 * Math.PI);
    ctx.fillStyle = '#0b0f11';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fillStyle = color;
    ctx.fill();
    if (sel) {
      ctx.beginPath();
      ctx.arc(x, y, r + 5, 0, 2 * Math.PI);
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  }

  // индекс точек слоя для быстрой отрисовки: мировые пиксели z0, цвета по порядку
  // порядок как просили: цифры, латиница, русские буквы
  function nameRank(text) {
    const ch = String(text == null ? '' : text).replace(/^[\s"'«(\[]+/, '').charAt(0);
    if (!ch) return 3;
    if (/[0-9]/.test(ch)) return 0;
    if (/[A-Za-z]/.test(ch)) return 1;
    if (/[А-Яа-яЁё]/.test(ch)) return 2;
    return 3;
  }

  function nameCmp(a, b) {
    const sa = String(a == null ? '' : a), sb = String(b == null ? '' : b);
    const ra = nameRank(sa), rb = nameRank(sb);
    if (ra !== rb) return ra - rb;
    return sa.localeCompare(sb, 'ru', { numeric: true, sensitivity: 'base' });
  }

  function ptIndex(L) {
    if (L.ix) return L.ix;
    const c = L.cdata;
    let n = 0, lon = null, lat = null, cidx = null;
    if (c) {
      n = c.n; lon = c.lon; lat = c.lat; cidx = c.ci;
    } else {
      const pts = [];
      for (const f of L.features) {
        if (f.kind === 'point' && f.coords && f.coords.length >= 2) pts.push(f);
      }
      n = pts.length;
      lon = new Float64Array(n); lat = new Float64Array(n); cidx = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        lon[i] = pts[i].coords[0]; lat[i] = pts[i].coords[1];
        cidx[i] = i;                        // запомним объект отдельно, чтобы взять его цвет
      }
      var refPts = pts;
    }
    const pal = [], seen = new Map();
    const ci = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const col = (c ? (cidx[i] >= 0 ? c.colors[cidx[i]] : '') : (refPts[i].color || L.color)) || L.color;
      let k = seen.get(col);
      if (k === undefined) { k = pal.length; pal.push(col); seen.set(col, k); }
      ci[i] = k;
    }
    const order = new Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    order.sort((a, b) => ci[a] - ci[b]);
    const wx = new Float32Array(n), wy = new Float32Array(n), cs = new Int32Array(n);
    const map = new Int32Array(n);
    for (let j = 0; j < n; j++) {
      const i = order[j];
      wx[j] = Geo.lonToX(lon[i]) * 256;
      wy[j] = Geo.latToY(lat[i]) * 256;
      cs[j] = ci[i];
      map[j] = i;
    }
    L.ix = { n: n, wx: wx, wy: wy, ci: cs, pal: pal, map: map };
    return L.ix;
  }

  function touchLayer(L) {
    if (L && L.ix) L.ix = null;
  }

  function mark(x, y, color) {
    ctx.beginPath(); ctx.arc(x, y, 3.5, 0, 2 * Math.PI);
    ctx.fillStyle = color; ctx.fill();
  }

  function drawTarget(x, y) {
    ctx.strokeStyle = '#e0a03a';
    ctx.lineWidth = 1.8;
    ctx.beginPath(); ctx.arc(x, y, 8, 0, 2 * Math.PI); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - 13, y); ctx.lineTo(x - 4, y);
    ctx.moveTo(x + 4, y); ctx.lineTo(x + 13, y);
    ctx.moveTo(x, y - 13); ctx.lineTo(x, y - 4);
    ctx.moveTo(x, y + 4); ctx.lineTo(x, y + 13);
    ctx.stroke();
    ctx.beginPath(); ctx.arc(x, y, 1.6, 0, 2 * Math.PI); ctx.fillStyle = '#e0a03a'; ctx.fill();
  }

  function label(x, y, text, color) {
    ctx.font = '11px Consolas, monospace';
    const w = ctx.measureText(text).width;
    ctx.fillStyle = 'rgba(12,17,20,.85)';
    ctx.fillRect(x - w / 2 - 5, y - 9, w + 10, 17);
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.fillText(text, x, y + 4);
    ctx.textAlign = 'start';
  }

  /* ------------------------------ сетка ------------------------------ */
  function gridStepDeg(z) {
    if (z < 4) return 10; if (z < 6) return 5; if (z < 8) return 2;
    if (z < 10) return 1; if (z < 12) return 0.5; if (z < 14) return 0.2;
    if (z < 16) return 0.1; return 0.05;
  }

  const DEG_LADDER = [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 45];
  const KM_LADDER = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000,
    10000, 20000, 50000, 100000, 200000, 500000];

  function labelEvery(count, spanPx) {
    const gap = spanPx / Math.max(1, count);
    return Math.max(1, Math.ceil(64 / Math.max(1, gap)));
  }

  function pickDegStep(minStep, spanLat, spanLon) {
    let step = DEG_LADDER[DEG_LADDER.length - 1];
    for (const d of DEG_LADDER) {
      if (d < minStep) continue;
      if (Math.max(spanLat, spanLon) / d <= 10) { step = d; break; }
    }
    return step;
  }

  function pickKmStep(baseM, spanX, spanY) {
    const need = Math.max(spanX, spanY) / 26;
    let step = KM_LADDER[KM_LADDER.length - 1] * 1000;
    for (const km of KM_LADDER) {
      const s = km * 1000;
      if (s >= baseM && s >= need) { step = s; break; }
    }
    return step;
  }

  function drawGrid(scr) {
    if (!ST.showGrid) return;
    const cs = ST.cs;
    if (cs === 'sk42' || cs === 'msk') drawKmGrid(scr);
    else drawGraticule(scr);
  }

  /* ------- поиск квадрата по километровой сетке (4 цифры: XX из X, YY из Y) ------- */
  // «3550» или «3550-4» (четыре цифры квадрата, тире, номер клетки улитки 1…9)
  function sqParse(v) {
    const m = /^\s*(\d{4})\s*[-\u2013\u2014\u2212\s]\s*([1-9])\s*$/.exec(String(v == null ? '' : v).trim());
    if (m) return { code: m[1], cell: Number(m[2]) };
    const plain = /^\s*(\d{4})\s*$/.exec(String(v == null ? '' : v).trim());
    return plain ? { code: plain[1], cell: 0 } : null;
  }

  function sqFmtM(v) {
    return String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }

  function sqInverse(X, Y) {
    return ST.cs === 'msk' ? Geo.mskInverse(X, Y, ST.msk) : Geo.sk42Inverse(X, Y, ST.sk42);
  }

  function sqRing(x0, y0, x1, y1) {
    const N = 4, ring = [];
    for (let i = 0; i <= N; i++) { const p = sqInverse(x0 + (x1 - x0) * i / N, y0); ring.push([p.lat, p.lon]); }
    for (let i = 1; i <= N; i++) { const p = sqInverse(x1, y0 + (y1 - y0) * i / N); ring.push([p.lat, p.lon]); }
    for (let i = 1; i <= N; i++) { const p = sqInverse(x1 - (x1 - x0) * i / N, y1); ring.push([p.lat, p.lon]); }
    for (let i = 1; i < N; i++) { const p = sqInverse(x0, y1 - (y1 - y0) * i / N); ring.push([p.lat, p.lon]); }
    return ring;
  }

  // Подставляет пару цифр на 3-е и 4-е места числа, сохраняя его разрядность.
  function sqWithPair(v, pair, headShift) {
    const digits = String(Math.round(Math.abs(v)));
    const len = digits.length;
    if (len < 5) return null;
    const head = parseInt(digits.slice(0, 2), 10) + (headShift || 0);
    if (!isFinite(head) || head < 0) return null;
    const scale = Math.pow(10, len - 2);
    const unit = Math.pow(10, len - 4);
    return { value: (head * scale + Number(pair) * unit) * (v < 0 ? -1 : 1), unit: unit };
  }

  // Ближайший к текущему центру квадрат: 3-я и 4-я цифры X — первая пара, Y — вторая.
  function sqBuild(code) {
    const sx = code.slice(0, 2);
    const sy = code.slice(2, 4);
    const zone = ST.zoneMode === 'manual' ? ST.zone : Geo.zoneSk42(view.lon);
    const c = ST.cs === 'msk'
      ? Geo.mskForward(view.lat, view.lon, ST.msk)
      : Geo.sk42Forward(view.lat, view.lon, zone, ST.sk42);
    let best = null, bestD = Infinity;
    for (let hx = -1; hx <= 1; hx++) {
      for (let hy = -1; hy <= 1; hy++) {
        const ax = sqWithPair(c.X, sx, hx);
        const ay = sqWithPair(c.Y, sy, hy);
        if (!ax || !ay) continue;
        const x0 = ax.value, y0 = ay.value;
        const x1 = x0 + ax.unit, y1 = y0 + ay.unit;
        const mid = sqInverse((x0 + x1) / 2, (y0 + y1) / 2);
        if (!isFinite(mid.lat) || !isFinite(mid.lon)) continue;
        const d = Math.abs(mid.lat - view.lat) + Math.abs(mid.lon - view.lon);
        if (d < bestD) { bestD = d; best = { x0: x0, x1: x1, y0: y0, y1: y1, mid: mid }; }
      }
    }
    if (!best) return null;
    return {
      code: code, x0: best.x0, x1: best.x1, y0: best.y0, y1: best.y1,
      ring: sqRing(best.x0, best.y0, best.x1, best.y1),
      lat: best.mid.lat, lon: best.mid.lon
    };
  }

  // Улитка: квадрат делится на 3×3, отсчёт от левого верхнего угла по спирали к центру.
  // 1 2 3 / 8 9 4 / 7 6 5
  const SQ_SNAIL = [
    [0, 0], [0, 1], [0, 2], [1, 2], [2, 2], [2, 1], [2, 0], [1, 0], [1, 1]
  ];
  const SQ_POS = [
    'верх-лево', 'верх-центр', 'верх-право', 'право-центр', 'низ-право',
    'низ-центр', 'низ-лево', 'лево-центр', 'центр'
  ];

  function sqCell(res, n) {
    const i = Math.min(8, Math.max(0, (n | 0) - 1));
    const rc = SQ_SNAIL[i];
    const w = (res.x1 - res.x0) / 3;
    const h = (res.y1 - res.y0) / 3;
    const x1 = res.x1 - rc[0] * w, x0 = x1 - w;
    const y0 = res.y0 + rc[1] * h, y1 = y0 + h;
    const mid = sqInverse((x0 + x1) / 2, (y0 + y1) / 2);
    return {
      n: i + 1, pos: SQ_POS[i], x0: x0, x1: x1, y0: y0, y1: y1,
      ring: sqRing(x0, y0, x1, y1), lat: mid.lat, lon: mid.lon
    };
  }

  function sqPaint(scr, ring, rgb, pulse, a0, a1) {
    const c = rgb[0] + ',' + rgb[1] + ',' + rgb[2];
    ctx.save();
    ctx.beginPath();
    for (let i = 0; i < ring.length; i++) {
      const [sx, sy] = scr(ring[i][0], ring[i][1]);
      if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
    }
    ctx.closePath();
    ctx.fillStyle = 'rgba(' + c + ',' + (a0 + a1 * pulse).toFixed(3) + ')';
    ctx.fill();
    ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(' + c + ',' + (0.5 + 0.5 * pulse).toFixed(3) + ')';
    ctx.shadowBlur = 10 + 24 * pulse;
    ctx.strokeStyle = 'rgba(' + c + ',' + (0.28 + 0.55 * pulse).toFixed(3) + ')';
    ctx.lineWidth = 3 + 2.5 * pulse;
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(255,255,255,' + (0.35 + 0.4 * pulse).toFixed(3) + ')';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
  }

  function drawSquare(scr) {
    if (!SQ) return;
    const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 420);
    if (SQ.ring) sqPaint(scr, SQ.ring, [255, 208, 74], pulse, 0.05, 0.08);
    if (SQ.cell && SQ.cell.ring) {
      sqPaint(scr, SQ.cell.ring, [186, 108, 255], pulse, 0.10, 0.16);
      // номер клетки прямо на карте — видно, какая часть квадрата подсвечена
      const [cx, cy] = scr(SQ.cell.lat, SQ.cell.lon);
      ctx.save();
      ctx.font = 'bold 22px "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 4;
      ctx.strokeStyle = 'rgba(24,0,40,.85)';
      ctx.strokeText(String(SQ.cell.n), cx, cy);
      ctx.fillStyle = 'rgba(238,220,255,.96)';
      ctx.fillText(String(SQ.cell.n), cx, cy);
      ctx.restore();
    }
  }

  function drawGraticule(scr) {
    const latTop = latAt(0), latBot = latAt(H), lonL = lonAt(0), lonR = lonAt(W);
    const step = pickDegStep(gridStepDeg(view.zoom), Math.abs(latTop - latBot), Math.abs(lonR - lonL));
    const lons = [], lats = [];
    for (let lon = Math.floor(lonL / step) * step; lon <= lonR; lon += step) lons.push(lon);
    for (let lat = Math.floor(latBot / step) * step; lat <= latTop; lat += step) lats.push(lat);
    const everyLon = labelEvery(lons.length, W), everyLat = labelEvery(lats.length, H);
    const fmt = v => (step < 1 ? v.toFixed(2) : v.toFixed(0)) + '°';
    ctx.strokeStyle = 'rgba(120,190,220,.22)';
    ctx.lineWidth = ST.gridWidth || 1;
    ctx.font = '10px Consolas, monospace';
    ctx.fillStyle = 'rgba(150,200,220,.65)';
    lons.forEach((lon, i) => {
      const [x] = scr(latTop, lon);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
      if (i % everyLon === 0) ctx.fillText(fmt(lon), x + 3, H - 22);
    });
    lats.forEach((lat, i) => {
      const [, y] = scr(lat, lonL);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
      if (i % everyLat === 0) ctx.fillText(fmt(lat), 6, y - 3);
    });
  }

  function drawKmGrid(scr) {
    const base = Math.max(1, ST.gridStep | 0) * 1000;
    const zone = ST.zoneMode === 'manual' ? ST.zone : Geo.zoneSk42(view.lon);
    const latTop = latAt(0), latBot = latAt(H), lonL = lonAt(0), lonR = lonAt(W);
    const corners = [[latBot, lonL], [latBot, lonR], [latTop, lonL], [latTop, lonR]];

    let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    for (const [la, lo] of corners) {
      const p = ST.cs === 'msk'
        ? Geo.mskForward(la, lo, ST.msk)
        : Geo.sk42Forward(la, lo, zone, ST.sk42);
      xmin = Math.min(xmin, p.X); xmax = Math.max(xmax, p.X);
      ymin = Math.min(ymin, p.Y); ymax = Math.max(ymax, p.Y);
    }
    const step = pickKmStep(base, xmax - xmin, ymax - ymin);
    const key = [csKey(), zone, step, Math.round(xmin / 500), Math.round(ymin / 500),
      Math.round(xmax / 500), Math.round(ymax / 500)].join('|');
    if (gridCache.key !== key) {
      const lines = [];
      const inv = (X, Y) => ST.cs === 'msk' ? Geo.mskInverse(X, Y, ST.msk)
        : Geo.sk42Inverse(X, Y, ST.sk42);
      const N = 24;
      const ys = [], xs = [];
      for (let Y = Math.ceil(ymin / step) * step; Y <= ymax && ys.length < 400; Y += step) ys.push(Y);
      for (let X = Math.ceil(xmin / step) * step; X <= xmax && xs.length < 400; X += step) xs.push(X);
      const everyY = labelEvery(ys.length, H), everyX = labelEvery(xs.length, W);
      ys.forEach((Y, i) => {
        const pts = [];
        for (let k = 0; k <= N; k++) {
          const X = xmin + (xmax - xmin) * k / N;
          pts.push(inv(X, Y));
        }
        lines.push({ pts: pts, text: 'Y ' + Math.round(Y), at: pts[0], label: i % everyY === 0 });
      });
      xs.forEach((X, i) => {
        const pts = [];
        for (let k = 0; k <= N; k++) {
          const Y = ymin + (ymax - ymin) * k / N;
          pts.push(inv(X, Y));
        }
        lines.push({ pts: pts, text: 'X ' + Math.round(X), at: pts[0], label: i % everyX === 0 });
      });
      gridCache = { key: key, lines: lines };
    }
    ctx.strokeStyle = 'rgba(120,200,175,.20)';
    ctx.lineWidth = ST.gridWidth || 1;
    ctx.font = '10px Consolas, monospace';
    ctx.fillStyle = 'rgba(150,215,195,.6)';
    for (const ln of gridCache.lines) {
      ctx.beginPath();
      let st = false;
      for (const p of ln.pts) {
        if (!p || isNaN(p.lat)) { st = false; continue; }
        const [sx, sy] = scr(p.lat, p.lon);
        if (!st) { ctx.moveTo(sx, sy); st = true; } else ctx.lineTo(sx, sy);
      }
      ctx.stroke();
      if (!ln.label) continue;
      const [lx, ly] = scr(ln.at.lat, ln.at.lon);
      if (ly > 14 && ly < H - 26) ctx.fillText(ln.text, lx + 3, ly - 3);
    }
  }

  function csKey() { return ST.cs + (ST.cs === 'msk' ? ST.msk.lon0 + ':' + ST.msk.fe : ''); }

  /* ------------------------------ свои карты ------------------------------ */
  const rasterCache = new Map();

  function rasterImage(file) {
    let t = rasterCache.get(file);
    if (t) return t;
    const img = new Image();
    t = { img: img, ok: false };
    rasterCache.set(file, t);
    img.onload = () => { t.ok = true; dirty = true; schedule(); };
    img.src = '/api/raster?f=' + encodeURIComponent(file);
    return t;
  }

  /* --------------------------- круговая линейка --------------------------- */
  const RING_LADDER = [100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000];

  function ringColor(a) {
    const c = ST.ringColor || '#e0a03a';
    const m = /^#?([0-9a-f]{6})$/i.exec(c);
    if (!m) return 'rgba(224,160,58,' + a + ')';
    const v = parseInt(m[1], 16);
    return 'rgba(' + (v >> 16 & 255) + ',' + (v >> 8 & 255) + ',' + (v & 255) + ',' + a + ')';
  }

  // штрих с тёмным ореолом — виден и на светлой, и на тёмной подложке
  function haloStroke(width, alpha) {
    ctx.save();
    ctx.lineWidth = (width || 1) + 2.4;
    ctx.strokeStyle = 'rgba(0,0,0,' + (0.55 * (alpha == null ? 1 : alpha)) + ')';
    ctx.stroke();
    ctx.restore();
    ctx.lineWidth = width || 1;
    ctx.strokeStyle = ringColor(alpha == null ? 0.9 : alpha);
    ctx.stroke();
  }

  function drawRings() {
    if (!ST.rings) return;
    const mpp = metersPerPixel();
    let step = ST.ringStep > 0 ? ST.ringStep * 1000 : 0;
    if (!step) {
      step = RING_LADDER[RING_LADDER.length - 1];
      for (const s of RING_LADDER) { if (s / mpp >= 46) { step = s; break; } }
    }
    const count = Math.max(1, Math.min(8, ST.ringCount || 4));
    const cx = W / 2, cy = H / 2;
    const maxR = Math.hypot(W, H) / 2 + 40;

    ctx.save();
    const rw = ST.ringWidth || 1;

    for (let i = 1; i <= count; i++) {
      const r = step * i / mpp;
      if (r > maxR) break;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, 2 * Math.PI);
      haloStroke((i === 1 ? 1.4 : 1.1) * rw, i === 1 ? .95 : .7);
      // подпись кольца по диагонали
      const ang = -Math.PI / 4;
      const lx = cx + Math.cos(ang) * r, ly = cy + Math.sin(ang) * r;
      label(lx, ly, fmtDist(step * i), ST.ringColor || '#e0a03a');
    }

    // радиальные засечки и азимуты
    const outer = Math.min(maxR - 30, step * Math.min(count, 8) / mpp);
    const tickR = Math.max(60, Math.min(outer, Math.hypot(W, H) / 2 - 60));
    for (let a = 0; a < 360; a += 15) {
      const rad = (a - 90) * D2R;
      const major = a % 45 === 0;
      const r0 = tickR - (major ? 12 : 6), r1 = tickR;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(rad) * r0, cy + Math.sin(rad) * r0);
      ctx.lineTo(cx + Math.cos(rad) * r1, cy + Math.sin(rad) * r1);
      haloStroke((major ? 1.4 : 1) * rw, major ? .95 : .6);
      if (major) {
        const lx = cx + Math.cos(rad) * (tickR + 13);
        const ly = cy + Math.sin(rad) * (tickR + 13);
        const names = { 0: 'С', 45: 'СВ', 90: 'В', 135: 'ЮВ', 180: 'Ю', 225: 'ЮЗ', 270: 'З', 315: 'СЗ' };
        const txt = names[a] || a + '°';
        ctx.font = 'bold 11px "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(0,0,0,.7)';
        ctx.strokeText(txt, lx, ly + 4);
        ctx.fillStyle = ST.ringColor || '#e0a03a';
        ctx.fillText(txt, lx, ly + 4);
        ctx.textAlign = 'start';
      }
    }

    // линия на цель внутри линейки
    if (TARGET) {
      const az = Geo.bearing(view.lat, view.lon, TARGET.lat, TARGET.lon);
      const rad = (az - 90) * D2R;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(rad) * tickR, cy + Math.sin(rad) * tickR);
      ctx.save();
      ctx.setLineDash([5, 5]);
      haloStroke(1.6 * rw, .9);
      ctx.restore();
      ctx.setLineDash([]);
    }

    // отметка центра
    ctx.beginPath();
    ctx.moveTo(cx - 8, cy); ctx.lineTo(cx + 8, cy);
    ctx.moveTo(cx, cy - 8); ctx.lineTo(cx, cy + 8);
    haloStroke(1.4 * rw, .95);
    ctx.restore();
    ctx.textAlign = 'start';
  }

  /* --------------------- метка центра экрана --------------------- */
  // показывает, где именно находится центр карты (туда же ставится цель по ПКМ)
  function drawCenterMark() {
    if (ST.centerDot === false) return;
    const r = Math.max(2, Math.min(24, ST.centerSize || 6));
    const col = ST.centerColor || '#ff4d4d';
    const cx = W / 2, cy = H / 2;
    ctx.save();
    // тёмный ореол, чтобы метка читалась на любом фоне
    ctx.beginPath(); ctx.arc(cx, cy, r + 1.6, 0, 2 * Math.PI);
    ctx.fillStyle = 'rgba(0,0,0,.55)'; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI);
    ctx.fillStyle = col; ctx.fill();
    ctx.lineWidth = Math.max(1, r / 4);
    ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.stroke();
    // маленькое перекрестие поверх
    ctx.beginPath();
    ctx.moveTo(cx - r - 6, cy); ctx.lineTo(cx - r - 2, cy);
    ctx.moveTo(cx + r + 2, cy); ctx.lineTo(cx + r + 6, cy);
    ctx.moveTo(cx, cy - r - 6); ctx.lineTo(cx, cy - r - 2);
    ctx.moveTo(cx, cy + r + 2); ctx.lineTo(cx, cy + r + 6);
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke();
    ctx.strokeStyle = col; ctx.stroke();
    ctx.restore();
  }

  /* ------------------------------ компас ------------------------------ */  function drawCompass() {
    const r = 40, cx = W - r - 18, cy = H - r - 34;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.beginPath(); ctx.arc(0, 0, r, 0, 2 * Math.PI);
    ctx.fillStyle = 'rgba(16,22,26,.82)'; ctx.fill();
    ctx.strokeStyle = 'rgba(120,140,150,.55)'; ctx.lineWidth = 1; ctx.stroke();

    for (let a = 0; a < 360; a += 30) {
      const rad = (a - 90) * D2R;
      const r1 = (a % 90 === 0) ? r - 9 : r - 5;
      ctx.beginPath();
      ctx.moveTo(Math.cos(rad) * (r - 2), Math.sin(rad) * (r - 2));
      ctx.lineTo(Math.cos(rad) * r1, Math.sin(rad) * r1);
      ctx.stroke();
    }
    ctx.font = '10px "Segoe UI", sans-serif';
    ctx.fillStyle = '#b8c8ce';
    ctx.textAlign = 'center';
    ctx.fillText('С', 0, -r + 13);
    ctx.fillText('Ю', 0, r - 4);
    ctx.fillText('В', r - 8, 3.5);
    ctx.fillText('З', -r + 8, 3.5);

    // истинный север
    ctx.beginPath();
    ctx.moveTo(0, -r + 12); ctx.lineTo(4, -r + 23); ctx.lineTo(-4, -r + 23); ctx.closePath();
    ctx.fillStyle = '#e8f0f2'; ctx.fill();

    if (TARGET) {
      const az = Geo.bearing(view.lat, view.lon, TARGET.lat, TARGET.lon);
      ctx.save();
      ctx.rotate(az * D2R);
      ctx.beginPath();
      ctx.moveTo(0, -r + 14); ctx.lineTo(0, r - 12);
      ctx.strokeStyle = '#e0a03a'; ctx.lineWidth = 2; ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, -r + 10); ctx.lineTo(5, -r + 20); ctx.lineTo(-5, -r + 20); ctx.closePath();
      ctx.fillStyle = '#e0a03a'; ctx.fill();
      ctx.restore();
    }
    ctx.restore();
    ctx.textAlign = 'start';
  }

  /* ---------------------------- масштабная линейка ---------------------------- */
  function metersPerPixel() {
    return 156543.03392 * Math.cos(view.lat * D2R) / Math.pow(2, view.zoom);
  }

  /* ------------------------------ подписи ------------------------------ */
  function fmtDist(m) {
    if (ST.units === 'km' || m >= 1000) {
      return m >= 1000 ? (m / 1000).toFixed(m >= 10000 ? 1 : 2) + ' км' : Math.round(m) + ' м';
    }
    return Math.round(m) + ' м';
  }

  function fmtAz(a) { return a.toFixed(1) + '°'; }

  function updateCursorReadout() {
    const sb = el('sbDist');
    if (!cursor) {
      if (sb) sb.textContent = '';
      renderSideCoords();
      refreshElev('cursor', view.lat, view.lon, ['sbElev']);
      return;
    }
    el('sbCoords').textContent = Geo.formatXY(cursor.lat, cursor.lon, ST);
    renderSideCoords();
    if (ST.rings) {
      const d = Geo.haversine(view.lat, view.lon, cursor.lat, cursor.lon);
      const az = Geo.bearing(view.lat, view.lon, cursor.lat, cursor.lon);
      sb.textContent = 'от центра ' + fmtDist(d) + ' · ' + fmtAz(az);
    } else if (sb) sb.textContent = '';
    refreshElev('cursor', cursor.lat, cursor.lon, ['sbElev']);
  }

  /* высота точки: запрос к серверу с кэшем и задержкой */
  const elevCache = new Map();
  const elevTimer = {}, elevKey = {}, elevRetry = {};
  let elevSeq = 0;

  const elevVal = { center: null, cursor: null };

  // координаты центра и курсора показываются одной строкой вместе с высотой
  function renderSideCoords() {
    const c = el('centerCoords');
    if (c) c.textContent = Geo.formatXYH(view.lat, view.lon, ST, elevVal.center);
    const k = el('cursorCoords');
    if (k) k.textContent = cursor
      ? Geo.formatXYH(cursor.lat, cursor.lon, ST, elevVal.cursor)
      : '—';
  }

  function putElev(slot, ids, v) {
    if (slot === 'center' || slot === 'cursor') elevVal[slot] = (v == null || !isFinite(v)) ? null : v;
    for (const id of ids) {
      if (id !== 'sbElev') continue;
      const e = el(id);
      if (e) e.textContent = (v == null ? '' : 'H ' + Math.round(v) + ' м');
    }
    renderSideCoords();
  }

  function refreshElev(slot, lat, lon, ids) {
    if (typeof lat !== 'number' || typeof lon !== 'number' ||
        !isFinite(lat) || !isFinite(lon)) return;
    const key = lat.toFixed(4) + ',' + lon.toFixed(4);
    if (elevKey[slot] === key) return;
    if (elevRetry[slot] && Date.now() < elevRetry[slot]) return;
    elevKey[slot] = key;
    clearTimeout(elevTimer[slot]);
    if (elevCache.has(key)) { putElev(slot, ids, elevCache.get(key)); return; }
    putElev(slot, ids, null);
    const myKey = key;
    elevTimer[slot] = setTimeout(() => {
      const retry = why => {
        // высоту не получили — попробуем снова при следующей отрисовке
        elevKey[slot] = null;
        elevRetry[slot] = Date.now() + 4000;
        if (why) console.warn('высота: ' + why);
      };
      fetch('/api/elev?lat=' + lat.toFixed(5) + '&lon=' + lon.toFixed(5))
        .then(r => r.json())
        .then(js => {
          const v = (js && js.ele != null && isFinite(js.ele)) ? Number(js.ele) : null;
          if (v == null) { retry('нет данных'); return; }
          elevCache.set(myKey, v);
          if (elevKey[slot] === myKey) putElev(slot, ids, v);
        })
        .catch(e => { retry(e && e.message); if (elevKey[slot] === myKey) putElev(slot, ids, null); });
    }, 450);
  }

  function latAt(y) {
    const n = 256 * Math.pow(2, view.zoom);
    const cy = Geo.latToY(view.lat) * n;
    return Geo.yToLat((cy + (y - H / 2)) / n);
  }
  function lonAt(x) {
    const n = 256 * Math.pow(2, view.zoom);
    const cx = Geo.lonToX(view.lon) * n;
    return Geo.xToLon((cx + (x - W / 2)) / n);
  }
  function atScreen(x, y) { return { lat: latAt(y), lon: lonAt(x) }; }

  function project(lat, lon) {
    const n = 256 * Math.pow(2, view.zoom);
    return [Geo.lonToX(lon) * n - Geo.lonToX(view.lon) * n + W / 2,
            Geo.latToY(lat) * n - Geo.latToY(view.lat) * n + H / 2];
  }

  // что находится под курсором: точка или линия ближе порога
  function featureAt(x, y) {
    const tol = zoomPointSize(view.zoom) + 9;
    let best = null, bestD = 1e9;
    for (const L of LAYERS) {
      if (L.visible === false) continue;
      for (const f of L.features) {
        if (!f.coords || !f.coords.length) continue;
        if (f.kind === 'point') {
          const [sx, sy] = project(f.coords[1], f.coords[0]);
          const d = Math.hypot(sx - x, sy - y);
          if (d <= tol && d < bestD) { bestD = d; best = { f, L }; }
        } else {
          if (routeHidden(L, f)) continue;
          let prev = null;
          for (let i = 0; i < f.coords.length; i++) {
            const [sx, sy] = project(f.coords[i][1], f.coords[i][0]);
            if (prev) {
              const d = distToSeg(x, y, prev[0], prev[1], sx, sy);
              if (d <= 9 && d < bestD) { bestD = d; best = { f, L }; }
            }
            prev = [sx, sy];
          }
        }
      }
    }
    return best;
  }

  function distToSeg(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const len = dx * dx + dy * dy;
    let t = len ? ((px - x1) * dx + (py - y1) * dy) / len : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  /* ============================ взаимодействие ============================ */
  let drag = null;
  let hidePoints = false;   // точки скрыты (удержание ЛКМ или перетаскивание карты)
  let holdTimer = null;
  let holdFired = false;    // удержание уже сработало — клик не нужен

  const HOLD_MS = 2000;

  function setHidePoints(on) {
    if (hidePoints === on) return;
    hidePoints = on;
    dirty = true;
    schedule();
  }

  function stopHold() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    setHidePoints(false);
  }

  cv.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    hideMenu();
    // в режиме создания трека ЛКМ ставит точку, карту двигают с Shift
    if (TRACK && !e.shiftKey) { trackClick = true; return; }
    if (EDIT && !e.shiftKey) {
      const r = cv.getBoundingClientRect();
      const sx = e.clientX - r.left, sy = e.clientY - r.top;
      const v = editHitVertex(sx, sy);
      if (v >= 0) {
        EDIT.drag = v;
        cv.setPointerCapture(e.pointerId);
        editRefresh();
        return;
      }
      const p = atScreen(sx, sy);
      const pts = EDIT.f.coords;
      if (!Array.isArray(EDIT.names)) EDIT.names = lineNames(EDIT.f);
      if (EDIT.addEnd) {
        pts.push([p.lon, p.lat]);
        EDIT.names.push('');
        editRefresh();
        return;
      }
      // вставляем, только если кликнули рядом с линией
      if (editDistToLine(sx, sy) > 12) {
        toast('Кликните по самой линии, чтобы вставить точку', true);
        return;
      }
      const ins = editInsertIndex(sx, sy);
      pts.splice(ins, 0, [p.lon, p.lat]);
      EDIT.names.splice(ins, 0, '');
      editRefresh();
      return;
    }
    drag = { x: e.clientX, y: e.clientY, lon: view.lon, lat: view.lat, moved: false };
    cv.setPointerCapture(e.pointerId);
    cv.classList.add('grabbing');
    stopHold();
    holdFired = false;
    holdTimer = setTimeout(() => { holdTimer = null; holdFired = true; setHidePoints(true); }, HOLD_MS);
  });

  cv.addEventListener('pointermove', e => {
    const r = cv.getBoundingClientRect();
    cursor = atScreen(e.clientX - r.left, e.clientY - r.top);
    if (!drag) {
      const now = performance.now();
      if (now - hoverAt > 120) {
        hoverAt = now;
        const hx = e.clientX - r.left, hy = e.clientY - r.top;
        cv.classList.toggle('pt-hover', pointUnderCursor(hx, hy) || lineUnderCursor(hx, hy));
      }
    }
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 2) {
        cv.classList.remove('pt-hover');
        if (!drag.moved) {
          drag.moved = true;
          if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
        }
        // пока карту тянут — точки не мешают
        setHidePoints(true);
      }
      const n = 256 * Math.pow(2, view.zoom);
      const cx = Geo.lonToX(drag.lon) * n - dx;
      const cy = Geo.latToY(drag.lat) * n - dy;
      view.lon = Geo.xToLon(cx / n);
      view.lat = Geo.yToLat(clamp(cy / n, 0.0001, 0.9999));
      dirty = true;
    }
    if (TRACK) {
      const r0 = cv.getBoundingClientRect();
      trackCursor = atScreen(e.clientX - r0.left, e.clientY - r0.top);
      if (TRACK.pts.length) dirty = true;
    }
    if (EDIT) {
      if (EDIT.drag >= 0) {
        const r0 = cv.getBoundingClientRect();
        const p = atScreen(e.clientX - r0.left, e.clientY - r0.top);
        EDIT.f.coords[EDIT.drag] = [p.lon, p.lat];
        dirty = true;
      }
    }
    if (cursor) {
      updateCursorReadout();
      if (measure && measure.a && !measure.b) dirty = true;
    }
    schedule();
  });

  cv.addEventListener('pointerup', e => {
    if (EDIT && EDIT.drag >= 0) { EDIT.drag = -1; editRefresh(); return; }
    if (trackClick) {
      trackClick = false;
      const r0 = cv.getBoundingClientRect();
      addTrackVertex(atScreen(e.clientX - r0.left, e.clientY - r0.top));
      return;
    }
    const wasDrag = drag && drag.moved;
    const held = holdFired;
    drag = null;
    cv.classList.remove('grabbing');
    stopHold();
    holdFired = false;
    if (!wasDrag && !held) onMapClick(e);
  });

  cv.addEventListener('pointercancel', () => { drag = null; cv.classList.remove('grabbing'); stopHold(); holdFired = false; });

  function onMapClick(e) {
    const r = cv.getBoundingClientRect();
    const p = atScreen(e.clientX - r.left, e.clientY - r.top);
    if (mode === 'raster') { rasterBindClick(p); dirty = true; return; }
    if (mode === 'measure') {
      if (!measure) measure = { a: p, b: null };
      else if (!measure.b) { measure.b = p; mode = null; cv.classList.remove('cross'); }
      else measure = { a: p, b: null };
      updateMeasure();
      dirty = true;
      return;
    }
    const hit = hitTest(e.clientX - r.left, e.clientY - r.top);
    if (hit) { selected = hit.feature; showFeature(hit.feature, hit.layer); }
    else { selected = null; }
    dirty = true;
  }

  cv.addEventListener('wheel', e => {
    e.preventDefault();
    zoomAt(e.deltaY < 0 ? 1.25 : 1 / 1.25, e.clientX, e.clientY);
  }, { passive: false });

  cv.addEventListener('dblclick', e => {
    zoomAt(1.8, e.clientX, e.clientY);
  });

  cv.addEventListener('contextmenu', e => {
    e.preventDefault();
    const r = cv.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    if (EDIT) {
      const v = editHitVertex(sx, sy);
      if (v >= 0) {
        showVertexMenu(sx, sy, {
          title: 'Точка маршрута ' + (v + 1),
          name: (EDIT.names && EDIT.names[v]) || '',
          onName: () => {
            if (!EDIT) return;
            const cur = (EDIT.names && EDIT.names[v]) || '';
            inputDialog('Название точки маршрута', cur, val => {
              if (!EDIT) return;
              if (!Array.isArray(EDIT.names)) EDIT.names = lineNames(EDIT.f);
              const t = String(val == null ? '' : val).replace(/\s+/g, ' ').trim();
              EDIT.names[v] = t;
              refreshEditPointsList();
              dirty = true; schedule();
              toast(t ? 'Имя точки сохранено' : 'Имя точки очищено');
            });
          },
          onDelete: () => {
            if (!EDIT) return;
            if (EDIT.f.coords.length <= 2) { toast('В линии должно остаться хотя бы две точки', true); return; }
            EDIT.f.coords.splice(v, 1);
            if (Array.isArray(EDIT.names)) EDIT.names.splice(v, 1);
            editRefresh();
          }
        });
        return;
      }
    }
    if (TRACK) {
      const vi = hitTrackVertex(sx, sy);
      if (vi >= 0) {
        showVertexMenu(sx, sy, {
          title: 'Точка маршрута ' + (vi + 1),
          name: (TRACK.pts[vi] && TRACK.pts[vi].name) || '',
          onName: () => {
            if (!TRACK || !TRACK.pts[vi]) return;
            inputDialog('Название точки маршрута', TRACK.pts[vi].name || '', val => {
              if (!TRACK || !TRACK.pts[vi]) return;
              TRACK.pts[vi].name = String(val == null ? '' : val).replace(/\s+/g, ' ').trim();
              refreshTrackPointsList();
              dirty = true; schedule();
              toast(TRACK.pts[vi].name ? 'Имя точки сохранено' : 'Имя точки очищено');
            });
          },
          onDelete: () => {
            if (!TRACK || !TRACK.pts[vi]) return;
            TRACK.pts.splice(vi, 1);
            const c = el('trkCount');
            if (c) c.textContent = 'Точек: ' + TRACK.pts.length;
            refreshTrackPointsList();
            dirty = true; schedule();
          }
        });
        return;
      }
    }
    const p = atScreen(sx, sy);
    showMenu(sx, sy, p);
  });

  cv.addEventListener('pointerleave', () => {
    cursor = null;
    trackCursor = null;
    trackClick = false;
    cv.classList.remove('pt-hover');
    if (!drag) stopHold();
    if (!drag) dirty = true;
  });

  function zoomAt(factor, clientX, clientY) {
    const r = cv.getBoundingClientRect();
    const sx = (clientX === undefined ? r.left + W / 2 : clientX) - r.left;
    const sy = (clientY === undefined ? r.top + H / 2 : clientY) - r.top;
    const g = atScreen(sx, sy);
    view.zoom = clamp(view.zoom + Math.log(factor) / Math.log(2), 1, maxZoom());
    const n = 256 * Math.pow(2, view.zoom);
    const gx = Geo.lonToX(g.lon) * n, gy = Geo.latToY(g.lat) * n;
    view.lon = Geo.xToLon((gx - (sx - W / 2)) / n);
    view.lat = Geo.yToLat(clamp((gy - (sy - H / 2)) / n, 0.0001, 0.9999));
    dirty = true;
    schedule(); saveView();
  }

  function zoomBy(d) { view.zoom = clamp(view.zoom + d, 1, maxZoom()); dirty = true; schedule(); saveView(); }

  // переход к точке: центр экрана и достаточное приближение
  function goToPoint(lat, lon, minZoom) {
    const z = (minZoom == null) ? 16 : minZoom;
    centerOn(lat, lon);
    if (view.zoom < z) {
      view.zoom = clamp(z, 1, maxZoom());
      dirty = true; schedule(); saveView();
    }
    gridCache.key = '';
  }

  window.__av = window.__av || {};
  window.__av.goToPoint = goToPoint;
  window.__av.getView = () => ({ lat: view.lat, lon: view.lon, zoom: view.zoom });

  function centerOn(lat, lon) {
    view.lat = clamp(lat, -85, 85); view.lon = lon; dirty = true; schedule(); saveView();
    gridCache.key = '';
  }

  function fitBounds(pts) {
    if (!pts) return;
    let los, las;
    if (pts.lon && pts.lat && pts.n) {
      // компактный слой: копируем в типизированные массивы, без объектов на точку
      los = Float64Array.from(pts.lon);
      las = Float64Array.from(pts.lat);
      los.sort(); las.sort();
    } else {
      if (!pts.length) return;
      los = []; las = [];
      for (const p of pts) {
        if (!p || !isFinite(p[0]) || !isFinite(p[1])) continue;
        const lo = p[0], la = p[1];
        if (Math.abs(la) > 90 || Math.abs(lo) > 180) continue;
        los.push(lo); las.push(la);
      }
      los.sort((a, b) => a - b); las.sort((a, b) => a - b);
    }
    const n = los.length;
    if (!n) return;
    // единичные точки-выбросы не должны уводить карту на весь мир
    const q = (arr, k) => arr[Math.min(arr.length - 1, Math.max(0, Math.round((arr.length - 1) * k)))];
    const trim = n >= 50 ? 0.02 : 0;
    const loMin = q(los, trim), loMax = q(los, 1 - trim);
    const laMin = q(las, trim), laMax = q(las, 1 - trim);
    const la = (laMin + laMax) / 2, lo = (loMin + loMax) / 2;
    if (!isFinite(la) || !isFinite(lo)) return;
    let z = 17;
    for (; z > 3; z--) {
      const k = 256 * Math.pow(2, z);
      const dx = Math.abs(Geo.lonToX(loMax) - Geo.lonToX(loMin)) * k;
      const dy = Math.abs(Geo.latToY(laMin) - Geo.latToY(laMax)) * k;
      if (dx < W * 0.8 && dy < H * 0.8) break;
    }
    view.lat = la; view.lon = lo; view.zoom = clamp(z, 1, maxZoom());
    dirty = true; schedule(); saveView();
    gridCache.key = '';
  }

  /* ---------------------------- попадание по объекту ---------------------------- */
  function hitTest(sx, sy) {
    const tol = Math.max(8, zoomPointSize(view.zoom) + 4);
    // выбранная точка главнее: в файлах одни и те же точки лежат в разных папках
    if (selected && selected.coords && selected.coords.length >= 2) {
      const p = scrOf(selected.coords[1], selected.coords[0]);
      if (Math.hypot(p[0] - sx, p[1] - sy) <= tol) {
        const Lsel = LAYERS.find(L => L.features.indexOf(selected) >= 0);
        if (Lsel && Lsel.visible !== false &&
            !pointHidden(Lsel, selected, ptIdxOf(selected)) &&
            !ptIsDeleted(Lsel, selected)) {
          return { feature: selected, layer: Lsel };
        }
      }
    }
    for (let i = LAYERS.length - 1; i >= 0; i--) {
      const L = LAYERS[i];
      if (L.visible === false) continue;
      for (let fi = 0; fi < L.features.length; fi++) {
        const f = L.features[fi];
        if (f.kind !== 'point' || !f.coords || f.coords.length < 2) continue;
        if (pointHidden(L, f, fi)) continue;
        const p = scrOf(f.coords[1], f.coords[0]);
        if (Math.hypot(p[0] - sx, p[1] - sy) <= Math.max(8, zoomPointSize(view.zoom) + 4)) return { feature: f, layer: L };
      }
    }
    // клик по маршруту/линии/полигону на карте — сразу показываем карточку
    const lineTol = 9;
    for (let i = LAYERS.length - 1; i >= 0; i--) {
      const L = LAYERS[i];
      if (L.visible === false) continue;
      for (const f of (L.features || [])) {
        if (!f || (f.kind !== 'line' && f.kind !== 'area') || !f.coords || f.coords.length < 2) continue;
        if (routeHidden(L, f)) continue;
        let prev = null;
        for (let k = 0; k < f.coords.length; k++) {
          const [px, py] = project(f.coords[k][1], f.coords[k][0]);
          if (prev && distToSeg(sx, sy, prev[0], prev[1], px, py) <= lineTol) return { feature: f, layer: L };
          prev = [px, py];
        }
      }
    }
    return null;
  }

  // есть ли точка под курсором — для курсора-указателя
  let hoverAt = 0;

  // маршрут или линия под курсором: тогда курсор становится «рукой»
  function lineUnderCursor(sx, sy) {
    const tol = 8;
    for (let i = LAYERS.length - 1; i >= 0; i--) {
      const L = LAYERS[i];
      if (L.visible === false) continue;
      for (const f of L.features) {
        if (f.kind !== 'line' && f.kind !== 'area') continue;
        if (routeHidden(L, f)) continue;
        const pts = f.coords;
        if (!pts || pts.length < 2) continue;
        let prev = null;
        for (let k = 0; k < pts.length; k++) {
          const [px, py] = project(pts[k][1], pts[k][0]);
          if (prev && distToSeg(sx, sy, prev[0], prev[1], px, py) <= tol) return true;
          prev = [px, py];
        }
      }
    }
    return false;
  }

  function pointUnderCursor(sx, sy) {
    const ptsz = zoomPointSize(view.zoom);
    const r = Math.max(3, ptsz * 0.75 + 1);   // указатель — почти по самому кружку
    const n = 256 * Math.pow(2, view.zoom);
    const cx = Geo.lonToX(view.lon) * n, cy = Geo.latToY(view.lat) * n;
    for (let i = LAYERS.length - 1; i >= 0; i--) {
      const L = LAYERS[i];
      if (L.visible === false) continue;
      const c = L.cdata;
      const hs = hidSet(L), hgs = hgroupSet(L);
      if (c) {
        for (let j = 0; j < c.n; j++) {
          if (hs.size && hs.has(j)) continue;
          if (hgs.size && hgs.has(c.gi[j])) continue;
          const px = Geo.lonToX(c.lon[j]) * n - cx + W / 2;
          const dx = px - sx;
          if (dx < -r || dx > r) continue;
          const py = Geo.latToY(c.lat[j]) * n - cy + H / 2;
          const dy = py - sy;
          if (dy < -r || dy > r) continue;
          return true;
        }
        continue;
      }
      for (let fi = 0; fi < L.features.length; fi++) {
        const f = L.features[fi];
        if (f.kind !== 'point' || !f.coords || f.coords.length < 2) continue;
        if (pointHidden(L, f, fi)) continue;
        const p = scrOf(f.coords[1], f.coords[0]);
        if (Math.abs(p[0] - sx) <= r && Math.abs(p[1] - sy) <= r) return true;
      }
    }
    return false;
  }

  function scrOf(lat, lon) {
    const n = 256 * Math.pow(2, view.zoom);
    return [Geo.lonToX(lon) * n - Geo.lonToX(view.lon) * n + W / 2,
      Geo.latToY(lat) * n - Geo.latToY(view.lat) * n + H / 2];
  }

  function scrOfList(f) {
    return f.coords && f.coords.length ? scrOf(f.coords[1], f.coords[0]) : null;
  }

  /* ------------------------------ контекстное меню ------------------------------ */
  function showMenu(x, y, p) {
    const m = el('menu');
    m.innerHTML = '';
    const add = (text, fn) => {
      const b = document.createElement('button');
      b.textContent = text;
      b.onclick = () => { hideMenu(); fn(); };
      m.appendChild(b);
    };
    const info = document.createElement('div');
    info.className = 'coords-mini';
    info.textContent = Geo.short(p.lat, p.lon, ST);
    m.appendChild(info);

    add('Создать точку здесь', () => openPointDialog(p));

  // под курсором оказался трек/точка — даём действия с ним
  const hit = featureAt(x, y);
  if (hit) {
    const f = hit.f, L = hit.L;
    const nm = (f.props && f.props.name) || L.name || 'объект';
    const safe = String(nm).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60);
    if (f.kind === 'line' || f.kind === 'area') {
      add('Карточка трека', () => showFeature(f, L));
      add('Сохранить трек в файл (GPX)…', () => {
        saveToDisk(safe + '-' + stamp() + '.gpx', buildGPX([{ name: nm, features: [f] }]));
      });
      add('Экспортировать трек (KML)…', () => {
        saveToDisk(safe + '-' + stamp() + '.kml', buildKML([{ name: nm, features: [f] }]));
      });
    } else if (f.kind === 'point') {
      add('Карточка точки', () => showFeature(f, L));
      add('Сохранить точку в файл (GPX)…', () => {
        saveToDisk(safe + '-' + stamp() + '.gpx', buildGPX([{ name: nm, features: [f] }]));
      });
    }
  }

    add('Назначить целью', () => setTarget(p));
    add('Измерить отсюда', () => { measure = { a: p, b: null }; mode = 'measure'; cv.classList.add('cross'); updateMeasure(); dirty = true; schedule(); });
    add('Центрировать здесь', () => centerOn(p.lat, p.lon));
    add('Копировать координаты', () => copyText(Geo.format(p.lat, p.lon, ST)));
    if (TARGET) add('Снять цель', () => setTarget(null));

    m.classList.remove('hidden');
    const vw = el('view').getBoundingClientRect();
    m.style.left = Math.min(x, vw.width - 210) + 'px';
    m.style.top = Math.min(y, vw.height - m.offsetHeight - 10) + 'px';
  }
  function hideMenu() { el('menu').classList.add('hidden'); }

  // меню вершины маршрута (ПКМ по точке в режиме правки или рисования)
  function showVertexMenu(x, y, opts) {
    const m = el('menu');
    if (!m) return;
    m.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'coords-mini';
    head.textContent = opts.title || 'Точка маршрута';
    m.appendChild(head);
    const add = (text, fn) => {
      const b = document.createElement('button');
      b.textContent = text;
      b.onclick = () => { hideMenu(); fn(); };
      m.appendChild(b);
    };
    add(opts.name ? 'Задать имя… (сейчас: ' + opts.name + ')' : 'Задать имя', opts.onName);
    add('Удалить', opts.onDelete);
    m.classList.remove('hidden');
    const vw = el('view').getBoundingClientRect();
    m.style.left = Math.min(x, vw.width - 230) + 'px';
    m.style.top = Math.min(y, vw.height - m.offsetHeight - 10) + 'px';
  }

  function hitTrackVertex(sx, sy) {
    if (!TRACK || !TRACK.pts || !TRACK.pts.length) return -1;
    for (let i = TRACK.pts.length - 1; i >= 0; i--) {
      const p = TRACK.pts[i];
      const pt = project(p.lat, p.lon);
      if (Math.hypot(pt[0] - sx, pt[1] - sy) <= 9) return i;
    }
    return -1;
  }

  document.addEventListener('click', e => {
    if (!el('menu').contains(e.target) && e.target.id !== 'map') hideMenu();
  });

  /* ============================ слои и объекты ============================ */
  function addLayer(name, features, format, heavy) {
    const used = new Set(LAYERS.map(l => l.color));
    const color = COLORS.find(c => !used.has(c)) || COLORS[LAYERS.length % COLORS.length];
    const L = {
      id: uid(), name: name, color: color, visible: true, features: features, format: format || ''
    };
    // тяжёлый слой записываем на диск: в localStorage ему места нет
    if (features && features.cdata) L.cdata = features.cdata;
    if (heavy) L.heavy = heavy;
    LAYERS.push(L);
    if (L.heavy) saveLayerFile(L);
    refreshLayers();
    saveLayers();
    return L;
  }

  function refreshLayers() { renderAllItems(); }
  function refreshMaps() { renderAllItems(); }

  // один общий список: файлы данных (слои) и карты — без разделения
  function renderAllItems() {
    const box = el('layersList');
    if (!box) return;
    box.innerHTML = '';
    const maps = MAPS.filter(m => m.kind !== 'online');
    if (!LAYERS.length && !maps.length) {
      box.innerHTML = '<div class="empty">Пока пусто. Нажмите «Импортировать».</div>';
    }
    for (const m of maps.slice().reverse()) box.appendChild(mapRow(m, m.visible !== false));
    for (const L of LAYERS) box.appendChild(layerItem(L));
    if (el('mapsCount')) {
      const n = LAYERS.length + maps.length;
      el('mapsCount').textContent = n ? '(' + n + ')' : '';
    }
    refreshPoints();
    refreshRoutes();
    refreshRefOptions();
  }

  function ptColorOf(L, f) {
    const cd = L && L.cdata;
    if (cd) {
      const i = ptIdxOf(f);
      if (i >= 0) return cd.colors[cd.ci[i]] || L.color;
    }
    return (f && f.color) || (L && L.color) || '#e0a03a';
  }

  // смена цвета слоя: в новый цвет перекрашиваются ВСЕ точки слоя
  // (цвет точки из файла — KML/LDK — при этом заменяется цветом слоя)
  function recolorLayer(L, oldHex, newHex) {
    if (!L || !newHex) return 0;
    const cd = L.cdata;
    let n = 0;
    const low = String(newHex).toLowerCase();
    if (cd) {
      // компактный слой: цвет точки живёт только в cdata.colors[ci[i]]
      let k = -1;
      for (let i = 0; i < cd.colors.length; i++) {
        if (String(cd.colors[i] || '').toLowerCase() === low) { k = i; break; }
      }
      if (k < 0) { cd.colors.push(newHex); k = cd.colors.length - 1; }
      for (let i = 0; i < cd.n; i++) { cd.ci[i] = k; n++; }
      L.ix = null;
      if (selected && selected.color && String(selected.color).toLowerCase() !== low) {
        try { selected.color = newHex; } catch (e) { /* цвет только для чтения */ }
      }
      try { saveLayerFile(L); } catch (e) { /* файл занят */ }
    } else {
      // обычный слой: цвет хранится в f.color; если слой ещё не «компактный» —
      // подтягиваем его данные, чтобы перекрасить и точки в cdata (если он есть)
      for (const f of (L.features || [])) {
        if (!f || f.kind !== 'point') continue;
        if (f.color === newHex) { n++; continue; }
        f.color = newHex;
        n++;
      }
      L.ix = null;   // сбросить кэш цветов — иначе большие слои рисуются старым цветом
      if (L.heavy) {
        try { saveLayerFile(L); } catch (e) { /* файл занят */ }
      }
    }
    return n;
  }

  function layerItem(L) {
    {
      const it = document.createElement('div');
      it.className = 'item' + (L.visible === false ? ' off' : '');
      const col = document.createElement('span');
      col.className = 'col'; col.style.background = L.color; col.title = 'Цвет слоя';
      col.onclick = e => {
        e.stopPropagation();
        pickColor('Цвет слоя «' + L.name + '»', L.color, async c => {
          if (!c) return;
          const was = L.color;
          L.color = c;
          // тяжёлый слой мог не быть загружен — подтягиваем данные с диска
          if (!L.cdata && L.heavy && (!Array.isArray(L.features) || !L.features.length)) {
            try { await restoreLayers(); } catch (e) { /* грузим как можем */ }
          }
          let cnt = 0;
          try { cnt = recolorLayer(L, was, c); } catch (e) { toast('Не удалось перекрасить точки: ' + e.message, true); }
          saveLayers(); refreshLayers(); refreshPoints(); dirty = true; schedule();
          toast(cnt ? 'Перекрашено точек: ' + cnt : 'В этом слое нет точек');
        });
      };
      const nm = document.createElement('span');
      nm.className = 'nm';
      const fts = L.features || [];
      const nPts = fts.filter(f => f.kind === 'point').length;
      const nLines = fts.length - nPts;
      nm.innerHTML = '<span>' + escapeHTML(L.name) + '</span> <span class="sub">' +
        (nPts ? nPts + ' тчк' : '') + (nPts && nLines ? ', ' : '') + (nLines ? nLines + ' лин' : '') + '</span>';
      const eye = document.createElement('button');
      eye.className = 'mini'; eye.title = 'Видимость';
      eye.textContent = L.visible === false ? '◌' : '◉';
      eye.onclick = e => { e.stopPropagation(); L.visible = L.visible === false; refreshLayers(); saveLayers(); dirty = true; schedule(); };
      const fit = document.createElement('button');
      fit.className = 'mini'; fit.title = 'Показать слой';
      fit.textContent = '⤢';
      fit.onclick = e => { e.stopPropagation(); fitBounds(L.cdata || allCoords(L)); };
      const del = document.createElement('button');
      del.className = 'mini'; del.title = 'Удалить слой';
      del.textContent = '✕';
      del.onclick = e => {
        e.stopPropagation();
        if (!confirm('Удалить слой «' + L.name + '»?')) return;
        markLayerDeleted(L.id);
        LAYERS = LAYERS.filter(x => x !== L);
        refreshLayers(); saveLayers(); refreshPoints(); dirty = true; schedule();
        pushUIState();          // не ждём таймера: сразу пишем состояние на диск
      };
      const save = document.createElement('button');
      save.className = 'mini'; save.title = 'Сохранить слой в файл (GPX)';
      save.textContent = '↓';
      save.onclick = e => {
        e.stopPropagation();
        const safe = String(L.name || 'layer').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60);
        saveToDisk(safe + '-' + stamp() + '.gpx', buildGPX([L]));
      };
      it.append(col, nm, eye, fit, save, del);
      if (nLines) {
        const ln = document.createElement('button');
        ln.className = 'mini'; ln.title = 'Стиль линий этого слоя';
        ln.textContent = '≋';
        ln.onclick = e => { e.stopPropagation(); lineSettings(L); };
        it.insertBefore(ln, eye);
      }
      return it;
    }
  }

  /* ============================ объединение слоёв ============================ */
  function layerStats(L) {
    if (!L) return { nPts: 0, nLines: 0 };
    if (L.cdata) {
      const del = (PT_DEL[L.id] || []).length;
      return { nPts: Math.max(0, (L.cdata.n || 0) - del), nLines: (L.cdata.lines || []).length };
    }
    let nPts = 0, nLines = 0;
    for (const f of (L.features || [])) {
      if (!f) continue;
      if (f.kind === 'point') nPts++; else nLines++;
    }
    return { nPts: nPts, nLines: nLines };
  }

  async function openMergeLayersDialog() {
    // тяжёлые слои могут быть ещё не подгружены с диска — подтягиваем
    try { await restoreLayers(); } catch (e) { /* работаем с тем, что есть */ }
    const layers = LAYERS.slice();
    if (layers.length < 2) {
      openModal('Объединить слои в один',
        '<p>В программе меньше двух слоёв — объединять нечего.</p>',
        [{ label: 'Закрыть', cls: 'primary' }]).show();
      return;
    }
    const rows = layers.map((L, i) => {
      const st = layerStats(L);
      const col = escapeHTML(L.color || '#888');
      return '<label style="display:flex;align-items:center;gap:8px;padding:5px 4px;cursor:pointer">' +
        '<input type="checkbox" class="mg-cb" data-i="' + i + '">' +
        '<span class="col" style="width:11px;height:11px;border-radius:3px;flex:0 0 11px;background:' + col + '"></span>' +
        '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escapeHTML(L.name) + '</span>' +
        '<span class="sub" style="color:var(--muted);font-size:11px">' + st.nPts + ' тчк' +
        (st.nLines ? ', ' + st.nLines + ' лин' : '') + '</span></label>';
    }).join('');
    const body =
      '<div class="hint">Отметьте два или больше слоя из вкладки «Основная» — они будут объединены в один новый слой. Точки, линии, цвета и папки сохранятся.</div>' +
      '<div id="mgList" style="max-height:260px;overflow:auto;margin:8px 0;border:1px solid var(--line);border-radius:6px;padding:4px 8px">' + rows + '</div>' +
      '<div class="mfield"><span>Название нового слоя</span><input id="mgName" value="Объединённый слой"></div>' +
      '<label style="display:flex;align-items:center;gap:8px;margin-top:8px;cursor:pointer"><input type="checkbox" id="mgRemove"><span>Удалить исходные слои после объединения</span></label>';
    const m = openModal('Объединить слои в один', body, [
      { label: 'Отмена', onclick: close => close() },
      { label: 'Объединить', cls: 'primary', onclick: (close, bodyEl) => {
          const picked = [];
          bodyEl.querySelectorAll('.mg-cb:checked').forEach(cb => {
            const idx = parseInt(cb.dataset.i, 10);
            if (!isNaN(idx) && layers[idx]) picked.push(layers[idx]);
          });
          if (picked.length < 2) { toast('Отметьте хотя бы два слоя', true); return; }
          const nm = String(bodyEl.querySelector('#mgName').value || '').trim() || 'Объединённый слой';
          const removeSrc = !!(bodyEl.querySelector('#mgRemove') && bodyEl.querySelector('#mgRemove').checked);
          close();
          mergeLayersIntoOne(picked, nm, removeSrc);
        } }
    ]);
    m.show();
  }

  function mergeLayersIntoOne(srcLayers, name, removeSrc) {
    const groups = [], gidx = new Map();
    const colors = [], cidx = new Map();
    const gi = path => {
      const p = (path || []).map(x => String(x == null ? '' : x));
      const key = p.join('\u0001');
      if (gidx.has(key)) return gidx.get(key);
      const v = groups.length; groups.push(p); gidx.set(key, v); return v;
    };
    const ci = col => {
      if (!col) return -1;
      const k = String(col);
      if (cidx.has(k)) return cidx.get(k);
      const v = colors.length; colors.push(k); cidx.set(k, v); return v;
    };
    const flat = [], pn = [], pd = [], pe = [];
    const lns = [];
    let hasAlt = false;
    let totalPts = 0;

    for (const L of srcLayers) {
      const meta = PT_META[L.id] || {};
      if (L.cdata) {
        const cd = L.cdata;
        const delSet = new Set(PT_DEL[L.id] || []);
        const gs = cd.groups || [];
        for (let i = 0; i < (cd.n || 0); i++) {
          if (delSet.has(i)) continue;
          let path = gs[cd.gi[i]] || [];
          const uf = meta[i] || '';
          if (uf && uf.charAt(0) !== '@') path = [uf];
          const col = (cd.colors && cd.ci[i] >= 0 ? cd.colors[cd.ci[i]] : '') || L.color || '';
          const alt = cd.alt ? cd.alt[i] : NaN;
          flat.push(cd.lon[i], cd.lat[i], ci(col), gi(path), 0.0);
          pn.push(cd.pn[i] || '');
          pd.push(cd.pd[i] || '');
          if (isFinite(alt)) { pe.push(alt); hasAlt = true; } else pe.push(null);
          totalPts++;
        }
        for (const ln of (cd.lines || [])) {
          if (!Array.isArray(ln)) continue;
          const oldPath = gs[ln[1]] || [];
          const col = (ln[2] >= 0 && cd.colors) ? (cd.colors[ln[2]] || '') : '';
          const row = [ln[0] === 'a' ? 'a' : 'l', gi(oldPath), ci(col), ln[3] || 0, ln[4] || '',
                    ln[5] ? 1 : 0, (ln[6] || []).map(p => [p[0], p[1]])];
          if (ln[0] === 'a') {
            row.push(Array.isArray(ln[7]) && hasLineNames(ln[7]) ? ln[7].map(s => String(s == null ? '' : s)) : []);
            row.push(ln[8] || col || '');
            row.push(ln[9] != null && isFinite(Number(ln[9])) ? Math.max(0, Math.min(1, Number(ln[9]))) : 0.18);
          } else if (Array.isArray(ln[7]) && hasLineNames(ln[7])) {
            row.push(ln[7].map(s => String(s == null ? '' : s)));
          }
          if (ln.length > 10 && ln[10]) {
            while (row.length < 10) row.push(null);
            row[10] = 1;
          }
          lns.push(row);
        }
      } else {
        const fts = L.features || [];
        for (let i = 0; i < fts.length; i++) {
          const f = fts[i];
          if (!f || !f.coords) continue;
          const pr = f.props || {};
          let path = Array.isArray(pr.path) ? pr.path : (pr.folder ? [pr.folder] : []);
          const uf = meta[i] || '';
          if (uf && uf.charAt(0) !== '@') path = [uf];
          if (f.kind === 'point') {
            if (f.coords.length < 2) continue;
            const col = f.color || L.color || '';
            const alt = (pr.ele != null && isFinite(Number(pr.ele))) ? Number(pr.ele)
              : (f.coords.length > 2 && f.coords[2] != null && isFinite(Number(f.coords[2])) ? Number(f.coords[2]) : null);
            flat.push(f.coords[0], f.coords[1], ci(col), gi(path), 0.0);
            pn.push(pr.name || ''); pd.push(pr.desc || '');
            if (alt != null) { pe.push(alt); hasAlt = true; } else pe.push(null);
            totalPts++;
          } else {
            const col = f.color || L.color || '';
            const row = [f.kind === 'area' ? 'a' : 'l', gi(path), ci(col), f.width || 0, pr.name || '',
                      pr.route ? 1 : 0, f.coords.map(p => [p[0], p[1]])];
            if (f.kind === 'area') {
              row.push(Array.isArray(pr.vnames) && hasLineNames(pr.vnames) ? pr.vnames.map(s => String(s == null ? '' : s)) : []);
              row.push(pr.fillColor || col || '');
              row.push(pr.fillOpacity != null && isFinite(Number(pr.fillOpacity)) ? Math.max(0, Math.min(1, Number(pr.fillOpacity))) : 0.18);
            } else if (Array.isArray(pr.vnames) && hasLineNames(pr.vnames)) {
              row.push(pr.vnames.map(s => String(s == null ? '' : s)));
            }
            if (pr.showDist) {
              if (f.kind === 'area') {
                row[10] = 1;
              } else {
                if (!Array.isArray(row[7])) row[7] = [];
                while (row.length < 10) row.push(null);
                row[10] = 1;
              }
            }
            lns.push(row);
          }
        }
      }
    }
    if (!totalPts && !lns.length) {
      toast('В выбранных слоях нет объектов для объединения', true);
      return;
    }
    let features;
    const totalFeat = totalPts + lns.length;
    const compact = totalFeat > 4000;
    if (compact) {
      const j = { format: 'AlpineView', pt: flat, pn: pn, pd: pd, groups: groups, colors: colors, ln: lns };
      if (hasAlt) j.pe = pe;
      features = expandCompact(j);
    } else {
      features = [];
      for (let i = 0; i < totalPts; i++) {
        const k = i * 5;
        const path = groups[flat[k + 3]] || [];
        const pr = { name: pn[i] || '', desc: pd[i] || '', path: path.slice(), folder: path[path.length - 1] || '' };
        if (hasAlt && pe[i] != null && isFinite(pe[i])) pr.ele = pe[i];
        features.push({ kind: 'point', coords: [flat[k], flat[k + 1]], color: flat[k + 2] >= 0 ? colors[flat[k + 2]] : '', props: pr });
      }
      for (const ln of lns) {
        const path = groups[ln[1]] || [];
        const pr = { name: ln[4] || '', folder: path[path.length - 1] || '', path: path.slice(), track: ln[0] !== 'a', route: !!ln[5] };
        if (Array.isArray(ln[7]) && hasLineNames(ln[7])) pr.vnames = ln[7].map(s => String(s == null ? '' : s));
        if (ln[0] === 'a') {
          pr.closed = true;
          if (ln[8]) pr.fillColor = ln[8];
          if (ln[9] != null && isFinite(Number(ln[9]))) pr.fillOpacity = Math.max(0, Math.min(1, Number(ln[9])));
        }
        if (ln.length > 10 && ln[10]) pr.showDist = true;
        features.push({ kind: ln[0] === 'a' ? 'area' : 'line', coords: ln[6], color: ln[2] >= 0 ? colors[ln[2]] : '', width: ln[3] || 0, props: pr });
      }
    }
    const newL = addLayer(name, features, 'AlpineView', compact ? totalFeat : 0);
    if (removeSrc) {
      for (const L of srcLayers) {
        if (L === newL) continue;
        markLayerDeleted(L.id);
        LAYERS = LAYERS.filter(x => x !== L);
      }
    }
    refreshLayers(); refreshPoints(); saveLayers(); dirty = true; schedule(); pushUIState();
    toast('Слои объединены в «' + name + '»: точек ' + totalPts + (lns.length ? ', линий ' + lns.length : '') +
      (removeSrc ? ' · исходные удалены' : ' · исходные сохранены'));
  }

  // личные настройки линий одного файла-слоя
  function lineSettings(L) {
    const st = L.lineStyle || '';
    const wd = L.lineWidth || 0;
    const own = !!(L.lineColor);
    const body =
      '<div class="mfield"><span>Стиль</span><select id="lnStyle">' +
      '<option value="">как в настройках программы</option>' +
      '<option value="solid">сплошная</option>' +
      '<option value="dash">широкий пунктир</option>' +
      '<option value="dot">короткий пунктир</option>' +
      '<option value="dashdot">штрих-пунктир</option>' +
      '<option value="long">редкий широкий пунктир</option>' +
      '</select></div>' +
      '<div class="mfield"><span>Толщина</span><input id="lnWidth" type="range" min="0" max="12" step="0.5" value="' + wd + '"></div>' +
      '<div class="hint">0 — как в настройках программы</div>' +
      '<label class="check"><input type="checkbox" id="lnOwnColor"' + (own ? ' checked' : '') + '> свой цвет линий</label>' +
      '<div class="mfield" id="lnColorRow"' + (own ? '' : ' style="display:none"') + '><span>Цвет</span>' +
      '<input id="lnColor" type="color" value="' + (L.lineColor || L.color || '#ffffff') + '"></div>' +
      '<div class="hint">Файл: ' + escapeHTML(L.name) + '</div>';
    const m = openModal('Линии слоя', body, [
      {
        label: 'Сохранить', cls: 'primary', onclick: close => {
          const s = el('lnStyle').value;
          const w = parseFloat(el('lnWidth').value) || 0;
          const oc = el('lnOwnColor').checked;
          L.lineStyle = s || null;
          L.lineWidth = w > 0 ? w : null;
          L.lineColor = oc ? el('lnColor').value : null;
          saveLayers(); close(); dirty = true; schedule();
          toast('Стиль линий слоя «' + L.name + '» сохранён');
        }
      },
      {
        label: 'Сбросить', onclick: close => {
          L.lineStyle = null; L.lineWidth = null; L.lineColor = null;
          saveLayers(); close(); dirty = true; schedule();
          toast('Стиль линий сброшен к настройкам программы');
        }
      },
      { label: 'Отмена', onclick: close => close() }
    ]);
    m.show();
    el('lnStyle').value = st;
    el('lnOwnColor').onchange = () => {
      el('lnColorRow').style.display = el('lnOwnColor').checked ? '' : 'none';
    };
  }

  function allCoords(L) {
    const out = [];
    const c = L.cdata;
    if (c) {
      for (let i = 0; i < c.n; i++) out.push([c.lon[i], c.lat[i]]);
      for (let i = c.n; i < L.features.length; i++) {
        const f = L.features[i];
        if (f && Array.isArray(f.coords && f.coords[0])) out.push(f.coords[0]);
      }
      return out;
    }
    for (const f of L.features) {
      const cc = f.coords;
      if (!cc || !cc.length) continue;
      if (Array.isArray(cc[0])) {
        for (const p of cc) if (p && isFinite(p[0]) && isFinite(p[1])) out.push([p[0], p[1]]);
      } else if (isFinite(cc[0]) && isFinite(cc[1])) {
        out.push([cc[0], cc[1]]);
      }
    }
    return out;
  }

  
  function viewBounds() {
    const a = atScreen(0, 0), b = atScreen(W, H);
    return [Math.min(a.lon, b.lon), Math.min(a.lat, b.lat),
            Math.max(a.lon, b.lon), Math.max(a.lat, b.lat)];
  }

  const MAP_KIND = { online: 'онлайн', mbtiles: 'MBTiles', image: 'снимок' };

  function mapTitle(m) {
    if (m.kind === 'mbtiles') {
      return m.name + ' · z' + (m.minzoom || 0) + '–' + (m.maxzoom || 0);
    }
    if (m.kind === 'online') {
      const s = SOURCES.find(x => x.id === m.src);
      return (s && s.name) || m.name || m.src;
    }
    return m.name || m.file;
  }

  function mapRow(m, onScreen) {
    const idx = MAPS.indexOf(m);
    const it = document.createElement('div');
    it.className = 'item';

    const eye = document.createElement('button');
    eye.className = 'mini';
    eye.title = onScreen ? 'Убрать с экрана' : 'Показать на экране';
    eye.textContent = onScreen ? '◉' : '◌';
    eye.onclick = e => {
      e.stopPropagation();
      m.visible = !onScreen;
      // включаемая карта встаёт верхней, чтобы её было видно сразу
      if (!onScreen) { MAPS.splice(idx, 1); MAPS.push(m); }
      saveMaps(); refreshMaps(); dirty = true; schedule();
    };

    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.title = mapTitle(m);
    nm.innerHTML = '<span>' + escapeHTML(mapTitle(m)) + '</span> ' +
      '<span class="sub">' + MAP_KIND[m.kind] +
      (onScreen ? ' · ' + Math.round(mapAlpha(m) * 100) + '%' : '') + '</span>';
    if (!onScreen) nm.onclick = () => { eye.click(); };

    const parts = [eye, nm];

    if (onScreen) {
      const op = document.createElement('input');
      op.type = 'range'; op.min = '0'; op.max = '100'; op.step = '5';
      op.className = 'opacity';
      op.value = String(Math.round(mapAlpha(m) * 100));
      op.title = 'Прозрачность';
      op.oninput = e => {
        e.stopPropagation();
        m.opacity = parseInt(e.target.value, 10) / 100;
        const sub = nm.querySelector('.sub');
        if (sub) sub.textContent = MAP_KIND[m.kind] + ' · ' + e.target.value + '%';
        saveMaps(); dirty = true; schedule();
      };

      const up = document.createElement('button');
      up.className = 'mini'; up.title = 'Выше'; up.textContent = '↑';
      up.onclick = e => {
        e.stopPropagation();
        if (idx >= MAPS.length - 1) return;
        MAPS.splice(idx + 1, 0, MAPS.splice(idx, 1)[0]);
        saveMaps(); refreshMaps(); dirty = true; schedule();
      };
      const dn = document.createElement('button');
      dn.className = 'mini'; dn.title = 'Ниже'; dn.textContent = '↓';
      dn.onclick = e => {
        e.stopPropagation();
        if (idx <= 0) return;
        MAPS.splice(idx - 1, 0, MAPS.splice(idx, 1)[0]);
        saveMaps(); refreshMaps(); dirty = true; schedule();
      };
      parts.push(op, up, dn);
    }

    if (m.kind === 'image') {
      const bind = document.createElement('button');
      bind.className = 'mini'; bind.title = 'Привязать к карте заново'; bind.textContent = '⤢';
      bind.onclick = e => { e.stopPropagation(); startRasterBind(m); };
      parts.push(bind);
    }
    if (m.kind !== 'online') {
      const bin = document.createElement('button');
      bin.className = 'mini'; bin.title = 'Убрать из списка'; bin.textContent = '✕';
      bin.onclick = e => {
        e.stopPropagation();
        if (m.kind === 'mbtiles' && m.mid) {
          MBT_DROPPED.push(m.mid);
          saveJSON('av.mbtDropped', MBT_DROPPED);
        }
        MAPS = MAPS.filter(x => x !== m);
        saveMaps(); refreshMaps(); dirty = true; schedule();
      };
      parts.push(bin);
    }

    it.append(...parts);
    return it;
  }

  /* привязка картинки по двум углам */
  let bindRaster = null;
  let bindStep = 0;

  function startRasterBind(r) {
    bindRaster = r; bindStep = 1; mode = 'raster';
    cv.classList.add('cross');
    toast('Кликните ЛЕВЫЙ ВЕРХНИЙ угол карты');
  }

  function rasterBindClick(p) {
    if (!bindRaster) { mode = null; cv.classList.remove('cross'); return; }
    if (bindStep === 1) {
      bindRaster._tl = p; bindStep = 2;
      toast('Теперь кликните ПРАВЫЙ НИЖНИЙ угол карты');
      return;
    }
    const tl = bindRaster._tl, br = p;
    bindRaster.bounds = [Math.min(tl.lon, br.lon), Math.min(tl.lat, br.lat),
                         Math.max(tl.lon, br.lon), Math.max(tl.lat, br.lat)];
    delete bindRaster._tl;
    bindRaster = null; bindStep = 0; mode = null;
    cv.classList.remove('cross');
    saveMaps(); refreshMaps(); dirty = true; schedule();
    toast('Карта привязана');
  }

  function readFileData(file) {
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result).split(',')[1] || '');
      fr.onerror = rej;
      fr.readAsDataURL(file);
    });
  }

  function addOnlineMap(srcId) {
    const s = SOURCES.find(x => x.id === srcId);
    if (!s) return;
    let m = MAPS.find(x => x.kind === 'online' && x.src === srcId);
    if (!m) {
      m = { id: uid(), kind: 'online', src: srcId, name: s.name, visible: false, opacity: 1 };
      MAPS.push(m);
    }
    m.visible = true;
    saveMaps(); refreshMaps(); dirty = true; schedule();
  }

  async function addMapFiles(files) {
    const list = Array.from(files || []).filter(f => /^image\//.test(f.type));
    if (!list.length) { toast('Нужны файлы PNG, JPG или WebP'); return; }
    const added = [];
    for (const f of list) {
      try {
        const data = await readFileData(f);
        const r = await fetch('/api/raster', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: data, name: f.name })
        });
        const j = await r.json();
        if (j.error) throw new Error(j.error);
        const rec = {
          id: uid(), kind: 'image',
          file: j.file, name: f.name.replace(/\.[^.]+$/, ''),
          bounds: viewBounds(), opacity: 1, visible: true
        };
        MAPS.push(rec);
        added.push(rec);
      } catch (e) {
        toast('Не удалось загрузить ' + f.name + ': ' + e.message);
      }
    }
    saveMaps(); refreshMaps(); dirty = true; schedule();
    if (added.length) {
      toast('Добавлено карт: ' + added.length + ' — укажите два угла');
      startRasterBind(added[added.length - 1]);
    }
  }

  async function addMbtilesFiles(files) {
    const list = Array.from(files || []).filter(f => /\.mbtiles$/i.test(f.name));
    if (!list.length) { toast('Нужны файлы с расширением .mbtiles'); return; }
    for (const f of list) {
      try {
        if (f.size > 2147483648) {
          toast(f.name + ': ' + Math.round(f.size / 1073741824 * 10) / 10 +
            ' ГБ — такую карту браузер не скопирует. Укажите путь к файлу в «По пути…»', true);
          addMbtilesByPath();
          continue;
        }
        toast('Загружаю ' + f.name + ' (' + Math.round(f.size / 1048576) + ' МБ)…');
        const r = await fetch('/api/mbtiles', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-File-Name': encodeURIComponent(f.name)
          },
          body: f
        });
        const j = await r.json();
        if (j.error) throw new Error(j.error);
        const res = upsertMbtMap(j.map);
        if (res.existed) {
          res.m.visible = true;
          toast('Карта «' + res.m.name + '» уже открыта');
        }
      } catch (e) {
        toast('Не удалось добавить ' + f.name + ': ' + e.message);
      }
    }
    saveMaps(); refreshMaps(); dirty = true; schedule();
  }

  async function addMbtilesByPath() {
    const box = el('mbtPathRow');
    if (box) { box.classList.toggle('hidden'); if (!box.classList.contains('hidden')) { el('mbtPathInput').focus(); return; } }
  }

  async function registerMbtilesPath(path) {
    const p = String(path || '').trim().replace(/^"|"$/g, '');
    if (!p) { toast('Файл не выбран', true); return; }
    try {
      const r = await fetch('/api/mbtiles', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p })
      });
      const j = await r.json();
      if (j.error) throw new Error(j.error);
      const res = upsertMbtMap(j.map);
      const rec = res.m;
      rec.visible = true;
      if (el('mbtPathRow')) el('mbtPathRow').classList.add('hidden');
      saveMaps(); refreshMaps(); dirty = true; schedule();
      if (res.existed) {
        toast('Карта «' + rec.name + '» уже открыта');
      } else {
        toast('Карта «' + rec.name + '» добавлена (z' + rec.minzoom + '–' + rec.maxzoom + ')');
      }
    } catch (e) {
      toast('Не удалось добавить: ' + e.message, true);
    }
  }

  // Одна кнопка: системный выбор файла, затем импорт по расширению.
  async function pickAndImport() {
    try {
      const j = await (await fetch('/api/pickfile', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
      })).json();
      if (j.error) { toast('Не удалось открыть выбор файла: ' + j.error, true); return; }
      if (!j.path) return;
      if (/\.mbtiles$/i.test(j.path)) await registerMbtilesPath(j.path);
      else await runImportPath(j.path);
    } catch (e) {
      toast('Импорт не удался: ' + e.message, true);
    }
  }

  let PT_OPEN = loadJSON('av.ptsOpen', {});
  const PT_MAXROWS = 500;
  const PT_FOLDER_ROWS = 20000;

  // пользовательские папки, раскладка точек и удалённые точки
  let PT_FOLDERS = loadJSON('av.ptFolders', []);
  let PT_RNAME = loadJSON('av.ptRename', {});   // переименования папок из файлов
  let PT_META = loadJSON('av.ptMeta', {});
  let PT_DEL = loadJSON('av.ptDel', {});
  let PT_DRAG = null;   // что сейчас тащим (страховка, если dataTransfer не отдал данные)
  const COLOR_PLURAL = {
    'красный': 'Красные', 'оранжевый': 'Оранжевые', 'жёлтый': 'Жёлтые',
    'зелёный': 'Зелёные', 'бирюзовый': 'Бирюзовые', 'голубой': 'Голубые',
    'синий': 'Синие', 'фиолетовый': 'Фиолетовые', 'розовый': 'Розовые',
    'коричневый': 'Коричневые', 'белый': 'Белые', 'чёрный': 'Чёрные',
    'серый': 'Серые'
  };

  /* ============================ маршруты и линии ============================ */
  let RT_SEL = new Set();
  let RT_DRAG = null;
  let RT_ROWS = new Map();

  function lineTypeWord(f) {
    if (!f) return 'линия';
    if (f.kind === 'area') return 'область';
    if (f.props && f.props.route) return 'маршрут';
    if (f.props && f.props.track) return 'трек';
    return 'линия';
  }

  function lineLengthM(f) {
    const pts = (f && f.coords) || [];
    let len = 0;
    for (let i = 1; i < pts.length; i++) {
      len += Geo.haversine(pts[i - 1][1], pts[i - 1][0], pts[i][1], pts[i][0]);
    }
    return len;
  }

  // накопленное расстояние от первой вершины до каждой следующей (по линии маршрута)
  function cumulativeDistances(coords) {
    const out = new Array(coords ? coords.length : 0);
    if (!coords || !coords.length) return out;
    out[0] = 0;
    for (let i = 1; i < coords.length; i++) {
      const a = coords[i - 1], b = coords[i];
      out[i] = out[i - 1] + Geo.haversine(a[1], a[0], b[1], b[0]);
    }
    return out;
  }

  function lineNames(f) {
    const n = f && f.coords ? f.coords.length : 0;
    const out = new Array(n).fill('');
    const v = f && f.props && f.props.vnames;
    if (Array.isArray(v)) {
      for (let i = 0; i < n && i < v.length; i++) out[i] = String(v[i] == null ? '' : v[i]);
    }
    return out;
  }

  function hasLineNames(arr) {
    return Array.isArray(arr) && arr.some(s => String(s == null ? '' : s).trim() !== '');
  }

  function setLineNamesOnFeature(f, names) {
    if (!f) return;
    const p = Object.assign({}, f.props || {});
    const clean = (names || []).map(s => String(s == null ? '' : s).trim());
    if (hasLineNames(clean)) p.vnames = clean;
    else delete p.vnames;
    f.props = p;
  }

  function linePath(f) {
    const p = (f && f.props) || {};
    if (Array.isArray(p.path) && p.path.length) return p.path.slice();
    if (p.folder) return [String(p.folder)];
    return [];
  }

  function compactLineIndex(L, f) {
    const lines = L && L.cdata && L.cdata.lines;
    if (!Array.isArray(lines) || !f) return -1;
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (Array.isArray(ln) && ln[6] === f.coords) return i;
    }
    const pts = f.coords || [];
    const nm = String((f.props && f.props.name) || '');
    const kind = f.kind === 'area' ? 'a' : 'l';
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (!Array.isArray(ln) || ln[0] !== kind || String(ln[4] || '') !== nm) continue;
      const c = ln[6] || [];
      if (c.length !== pts.length) continue;
      let ok = true;
      for (let k = 0; k < pts.length; k++) {
        if (Math.abs(Number(c[k][0]) - Number(pts[k][0])) > 1e-8 ||
            Math.abs(Number(c[k][1]) - Number(pts[k][1])) > 1e-8) { ok = false; break; }
      }
      if (ok) return i;
    }
    return -1;
  }

  function syncLineToCompact(L, f) {
    if (!L || !L.cdata || !f) return;
    const idx = compactLineIndex(L, f);
    if (idx < 0) return;
    const ln = L.cdata.lines[idx];
    const p = f.props || {};
    const path = linePath(f);
    const gs = L.cdata.groups || (L.cdata.groups = []);
    let gi = gs.findIndex(g => (g || []).join('/') === path.join('/'));
    if (gi < 0) { gs.push(path.slice()); gi = gs.length - 1; }
    ln[1] = gi;
    const col = f.color || '';
    const cs = L.cdata.colors || (L.cdata.colors = []);
    if (col) {
      let ci = cs.indexOf(col);
      if (ci < 0) { cs.push(col); ci = cs.length - 1; }
      ln[2] = ci;
    }
    ln[0] = f.kind === 'area' ? 'a' : 'l';
    ln[3] = f.width || 0;
    ln[4] = p.name || '';
    ln[5] = p.route ? 1 : 0;
    ln[6] = f.coords;
    const showDist = !!p.showDist;
    if (f.kind === 'area') {
      ln[7] = hasLineNames(p.vnames) ? p.vnames.map(s => String(s == null ? '' : s).trim()) : [];
      ln[8] = p.fillColor || f.color || L.color || '';
      ln[9] = p.fillOpacity != null && isFinite(Number(p.fillOpacity))
        ? Math.max(0, Math.min(1, Number(p.fillOpacity))) : 0.18;
      if (showDist) ln[10] = 1;
      else if (ln.length > 10) ln.length = 10;
    } else if (hasLineNames(p.vnames) || showDist) {
      ln[7] = hasLineNames(p.vnames) ? p.vnames.map(s => String(s == null ? '' : s).trim()) : [];
      if (showDist) {
        ln[8] = null;
        ln[9] = null;
        ln[10] = 1;
      } else if (ln.length > 8) {
        ln.length = 8;
      }
    } else if (ln.length > 7) {
      ln.length = 7;
    }
  }

  function removeLinePhysical(L, f) {
    if (!L || !f || !Array.isArray(L.features)) return false;
    const idx = L.features.indexOf(f);
    if (idx < 0) return false;
    if (L.cdata) {
      const li = compactLineIndex(L, f);
      if (li >= 0) L.cdata.lines.splice(li, 1);
    }
    L.features.splice(idx, 1);
    if (selected === f) selected = null;
    if (EDIT && EDIT.f === f) stopLineEdit(false);
    touchLayer(L);
    saveLayers();
    if (L.heavy) { try { saveLayerFile(L); } catch (e) { /* файл занят */ } }
    return true;
  }

  function lineClone(f, path) {
    const p = Object.assign({}, f.props || {});
    const pth = path ? path.slice() : linePath(f);
    p.path = pth;
    p.folder = pth[pth.length - 1] || '';
    if (Array.isArray(p.vnames)) p.vnames = p.vnames.slice();
    return {
      kind: f.kind === 'area' ? 'area' : 'line',
      coords: (f.coords || []).map(q => [q[0], q[1]]),
      color: f.color || '',
      width: f.width || 0,
      props: p
    };
  }

  function addLineObjectToLayer(dstL, obj) {
    if (!dstL || !obj) return null;
    if (dstL.cdata) {
      addLineToLayer(dstL, obj);
    } else {
      if (!Array.isArray(dstL.features)) dstL.features = [];
      dstL.features.push(obj);
      touchLayer(dstL);
      saveLayers();
      if (dstL.heavy) { try { saveLayerFile(dstL); } catch (e) { /* файл занят */ } }
    }
    return obj;
  }

  function moveLineToLayer(srcL, f, dstL, path) {
    if (!srcL || !f || !dstL) return false;
    if (srcL === dstL) {
      if (!path) return false;
      const p = Object.assign({}, f.props || {});
      p.path = path.slice();
      p.folder = path[path.length - 1] || '';
      f.props = p;
      syncLineToCompact(srcL, f);
      touchLayer(srcL);
      saveLayers();
      if (srcL.heavy) { try { saveLayerFile(srcL); } catch (e) { /* файл занят */ } }
      return true;
    }
    const nf = lineClone(f, path);
    addLineObjectToLayer(dstL, nf);
    removeLinePhysical(srcL, f);
    return true;
  }

  function uniqueLayerName(base) {
    const b = String(base || 'Новый слой').trim() || 'Новый слой';
    const names = new Set(LAYERS.map(L => String(L.name || '')));
    if (!names.has(b)) return b;
    for (let i = 2; i < 1000; i++) {
      const v = b + ' (' + i + ')';
      if (!names.has(v)) return v;
    }
    return b + ' ' + Date.now();
  }

  function moveLinesToNewLayer(items, name) {
    if (!items || !items.length) return null;
    const feats = items.map(it => lineClone(it.f, null));
    const nl = addLayer(uniqueLayerName(name || 'Маршруты'), feats, 'AlpineView', 0);
    for (const it of items) removeLinePhysical(it.L, it.f);
    RT_SEL = new Set();
    refreshLayers(); refreshPoints(); refreshRoutes();
    dirty = true; schedule();
    if (typeof pushUIState === 'function') pushUIState();
    return nl;
  }

  function routeHidden(L, f) {
    const arr = L && L.rtHid;
    return Array.isArray(arr) && arr.length && f ? arr.indexOf(L.features.indexOf(f)) >= 0 : false;
  }

  function toggleRouteHidden(L, f) {
    if (!L || !f) return;
    if (!Array.isArray(L.rtHid)) L.rtHid = [];
    const idx = L.features.indexOf(f);
    if (idx < 0) return;
    const p = L.rtHid.indexOf(idx);
    if (p >= 0) L.rtHid.splice(p, 1); else L.rtHid.push(idx);
    saveLayers();
  }

  function refreshRoutes() {
    const box = el('routesList');
    if (!box) return;
    const q = String((el('rtFilter') && el('rtFilter').value) || '').toLowerCase().trim();
    box.innerHTML = '';
    RT_ROWS = new Map();
    let total = 0;
    const MAXROWS = 600;
    for (const L of LAYERS) {
      if (L.visible === false) continue;
      const lines = [];
      const feats = L.features || [];
      for (let i = 0; i < feats.length; i++) {
        const f = feats[i];
        if (!f || (f.kind !== 'line' && f.kind !== 'area') || !f.coords || f.coords.length < 2) continue;
        const nm = String((f.props && f.props.name) || '');
        const typ = lineTypeWord(f);
        if (q && (nm + ' ' + typ + ' ' + (L.name || '')).toLowerCase().indexOf(q) < 0) continue;
        lines.push({ f: f, L: L, idx: i, nm: nm, typ: typ });
      }
      if (!lines.length) continue;
      total += lines.length;
      const head = document.createElement('div');
      head.className = 'item';
      head.style.padding = '5px 7px';
      const hc = document.createElement('span');
      hc.className = 'col'; hc.style.background = L.color || '#888';
      const hn = document.createElement('span');
      hn.className = 'nm';
      hn.innerHTML = '<span>' + escapeHTML(L.name || 'слой') + '</span> <span class="sub">' + lines.length + '</span>';
      head.append(hc, hn);
      head.ondragover = ev => { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; head.classList.add('drop'); };
      head.ondragleave = () => head.classList.remove('drop');
      head.ondrop = ev => {
        ev.preventDefault(); ev.stopPropagation(); head.classList.remove('drop');
        let d = null;
        try { const raw = ev.dataTransfer.getData('application/x-alpine-line') || ev.dataTransfer.getData('text/plain'); if (raw) d = JSON.parse(raw); } catch (e) { d = null; }
        if (!d) d = RT_DRAG;
        RT_DRAG = null;
        if (!d) return;
        const srcL = LAYERS.find(x => x.id === d.lid);
        if (!srcL) return;
        const f = (srcL.features || [])[d.idx];
        if (!f || (f.kind !== 'line' && f.kind !== 'area')) return;
        if (srcL === L) { toast('Эта линия уже в этом слое'); return; }
        if (moveLineToLayer(srcL, f, L, null)) {
          toast('Линия перенесена в слой «' + (L.name || '') + '»');
          refreshLayers(); refreshPoints(); refreshRoutes(); dirty = true; schedule();
        }
      };
      box.appendChild(head);
      const shown = lines.slice(0, MAXROWS);
      for (const it of shown) {
        const key = L.id + '|' + it.idx;
        RT_ROWS.set(key, it);
        const d = document.createElement('div');
        d.className = 'item' + (it.f === selected ? ' sel' : '') + (routeHidden(L, it.f) ? ' off' : '');
        d.style.marginLeft = '14px';
        d.draggable = true;
        const chk = document.createElement('input');
        chk.type = 'checkbox'; chk.className = 'rt-chk'; chk.checked = RT_SEL.has(key);
        chk.onclick = ev => ev.stopPropagation();
        chk.onchange = () => { if (chk.checked) RT_SEL.add(key); else RT_SEL.delete(key); };
        const col = document.createElement('span');
        col.className = 'col';
        col.style.background = it.f.color || L.lineColor || L.color || '#888';
        const nm = document.createElement('span');
        nm.className = 'nm';
        nm.innerHTML = escapeHTML(it.nm || '(без названия)') +
          ' <span class="sub">· ' + escapeHTML(it.typ) + ' · ' + escapeHTML(fmtDist(lineLengthM(it.f))) +
          ' · ' + it.f.coords.length + ' тчк</span>';
        const eye = document.createElement('button');
        eye.className = 'eye';
        eye.textContent = routeHidden(L, it.f) ? '○' : '●';
        eye.title = routeHidden(L, it.f) ? 'Показать на карте' : 'Скрыть на карте';
        eye.onclick = ev => { ev.stopPropagation(); toggleRouteHidden(L, it.f); refreshRoutes(); dirty = true; schedule(); };
        const del = document.createElement('button');
        del.className = 'mini'; del.title = 'Удалить линию'; del.textContent = '✕';
        del.onclick = ev => {
          ev.stopPropagation();
          if (!confirm('Удалить «' + (it.nm || it.typ) + '» из слоя «' + (L.name || '') + '»?')) return;
          if (removeLinePhysical(L, it.f)) {
            refreshLayers(); refreshPoints(); refreshRoutes(); dirty = true; schedule();
            toast('Удалено из файла слоя');
          }
        };
        d.ondragstart = ev => {
          const payload = { lid: L.id, idx: it.idx };
          RT_DRAG = payload;
          try {
            const js = JSON.stringify(payload);
            ev.dataTransfer.setData('application/x-alpine-line', js);
            ev.dataTransfer.setData('text/plain', js);
            ev.dataTransfer.effectAllowed = 'move';
          } catch (e) { /* RT_DRAG */ }
        };
        d.ondragend = () => { setTimeout(() => { RT_DRAG = null; }, 0); };
        d.onclick = () => {
          selected = it.f;
          fitBounds(it.f.coords);
          dirty = true; schedule();
          showFeature(it.f, L);
          refreshRoutes();
        };
        d.append(chk, col, nm, eye, del);
        box.appendChild(d);
      }
      if (lines.length > shown.length) {
        const more = document.createElement('div');
        more.className = 'item'; more.style.marginLeft = '14px';
        more.innerHTML = '<span class="sub">… ещё ' + (lines.length - shown.length) + ' — уточните фильтр</span>';
        box.appendChild(more);
      }
    }
    if (el('rtCount')) el('rtCount').textContent = total ? '(' + total + ')' : '';
    if (!total) {
      box.innerHTML = q ? '<div class="empty">Ничего не найдено по «' + escapeHTML(q) + '»</div>'
                        : '<div class="empty">Маршрутов и линий в видимых слоях нет</div>';
    }
  }

  function bindRoutesTab() {
    if (el('rtFilter')) el('rtFilter').oninput = refreshRoutes;
    if (el('rtToLayer')) el('rtToLayer').onclick = () => {
      const items = [];
      for (const key of [...RT_SEL]) {
        const it = RT_ROWS.get(key);
        if (it) items.push(it);
      }
      if (!items.length) { toast('Отметьте маршруты или линии', true); return; }
      inputDialog('Новый слой для маршрутов', 'Маршруты', v => {
        const nm = String(v == null ? '' : v).trim();
        if (!nm) return;
        const nl = moveLinesToNewLayer(items, nm);
        if (nl) toast('Перенесено в слой «' + nl.name + '»: ' + items.length);
      });
    };
    if (el('rtDelete')) el('rtDelete').onclick = () => {
      const items = [];
      for (const key of [...RT_SEL]) {
        const it = RT_ROWS.get(key);
        if (it) items.push(it);
      }
      if (!items.length) { toast('Отметьте маршруты или линии', true); return; }
      if (!confirm('Удалить выбранные линии (' + items.length + ') физически из файлов слоёв?')) return;
      let n = 0;
      for (const it of items) if (removeLinePhysical(it.L, it.f)) n++;
      RT_SEL = new Set();
      refreshLayers(); refreshPoints(); refreshRoutes(); dirty = true; schedule();
      if (typeof pushUIState === 'function') pushUIState();
      toast('Удалено линий: ' + n);
    };
  }

  /* ============================ проверка дубликатов ============================ */
  function dupNormName(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase().replace(/ё/g, 'е');
  }
  function dupCoordKey(lon, lat) {
    return Number(lon).toFixed(6) + ',' + Number(lat).toFixed(6);
  }
  function dupLineKey(f) {
    return (f.coords || []).map(p => Number(p[0]).toFixed(6) + ',' + Number(p[1]).toFixed(6)).join(';');
  }

  function collectDuplicates() {
    const pointFirst = new Map();
    const lineFirst = new Map();
    const groups = [];
    const dupPoints = [];
    const dupLines = [];
    let pointsInvisible = 0;

    const addDup = (bucket, map, key, item, info) => {
      if (map.has(key)) {
        const first = map.get(key);
        bucket.push(item);
        const g = groups.find(x => x.kind === item.kind && x.key === key);
        if (g) g.dups.push(item);
        else groups.push({ kind: item.kind, key: key, name: info.name, first: first, dups: [item] });
      } else {
        map.set(key, item);
      }
    };

    for (const L of LAYERS) {
      if (L.visible === false) continue;
      const cd = L.cdata;
      if (cd) {
        const delSet = new Set(PT_DEL[L.id] || []);
        for (let i = 0; i < cd.n; i++) {
          if (delSet.has(i)) continue;
          const lon = cd.lon[i], lat = cd.lat[i];
          if (!isFinite(lon) || !isFinite(lat)) continue;
          const nm = cd.pn ? (cd.pn[i] || '') : '';
          const key = dupNormName(nm) + '|' + dupCoordKey(lon, lat);
          const path = (cd.groups && cd.groups[cd.gi[i]]) || [];
          const item = { kind: 'point', L: L, idx: i, nm: nm, lon: lon, lat: lat, path: path.slice() };
          addDup(dupPoints, pointFirst, key, item, { name: nm });
        }
        for (const f of (L.features || [])) {
          if (!f || (f.kind !== 'line' && f.kind !== 'area') || !f.coords || f.coords.length < 2) continue;
          if (routeHidden(L, f)) continue;
          const nm = (f.props && f.props.name) || '';
          const key = f.kind + '|' + dupNormName(nm) + '|' + dupLineKey(f);
          const item = { kind: 'line', L: L, f: f, nm: nm, ft: lineTypeWord(f) };
          addDup(dupLines, lineFirst, key, item, { name: nm });
        }
        continue;
      }
      const feats = L.features || [];
      for (let i = 0; i < feats.length; i++) {
        const f = feats[i];
        if (!f || !f.coords) continue;
        if (f.kind === 'point') {
          const lon = f.coords[0], lat = f.coords[1];
          if (!isFinite(lon) || !isFinite(lat)) continue;
          const nm = (f.props && f.props.name) || '';
          const key = dupNormName(nm) + '|' + dupCoordKey(lon, lat);
          const path = (f.props && Array.isArray(f.props.path)) ? f.props.path.slice() : ((f.props && f.props.folder) ? [f.props.folder] : []);
          const item = { kind: 'point', L: L, idx: i, f: f, nm: nm, lon: lon, lat: lat, path: path };
          addDup(dupPoints, pointFirst, key, item, { name: nm });
        } else if (f.kind === 'line' || f.kind === 'area') {
          if (f.coords.length < 2 || routeHidden(L, f)) continue;
          const nm = (f.props && f.props.name) || '';
          const key = f.kind + '|' + dupNormName(nm) + '|' + dupLineKey(f);
          const item = { kind: 'line', L: L, f: f, nm: nm, ft: lineTypeWord(f) };
          addDup(dupLines, lineFirst, key, item, { name: nm });
        }
      }
    }
    return { points: dupPoints, lines: dupLines, groups: groups };
  }

  function dupPointClone(item) {
    const L = item.L;
    if (L.cdata) {
      const cd = L.cdata, i = item.idx;
      const pr = { name: item.nm || '', desc: (cd.pd && cd.pd[i]) || '',
        path: (item.path || []).slice(), folder: (item.path || [])[item.path.length - 1] || '' };
      const alt = cd.alt ? cd.alt[i] : NaN;
      if (isFinite(alt)) pr.ele = alt;
      const col = (cd.colors && cd.ci[i] >= 0 ? cd.colors[cd.ci[i]] : '') || L.color || '';
      return { kind: 'point', coords: [item.lon, item.lat], color: col, props: pr };
    }
    const f = item.f;
    const pr = Object.assign({}, (f && f.props) || {});
    if (Array.isArray(pr.path)) pr.path = pr.path.slice();
    return { kind: 'point', coords: [item.lon, item.lat], color: (f && f.color) || L.color || '', props: pr };
  }

  function deleteDuplicateItems(dup, extractOnly) {
    const newFeats = [];
    if (extractOnly) {
      for (const it of dup.points) newFeats.push(dupPointClone(it));
      for (const it of dup.lines) newFeats.push(lineClone(it.f, null));
    }
    let newLayer = null;
    if (newFeats.length) newLayer = addLayer(uniqueLayerName('Дубликаты'), newFeats, 'AlpineView', 0);

    const ptsByLayer = new Map();
    for (const it of dup.points) {
      const k = it.L.id;
      let rec = ptsByLayer.get(k);
      if (!rec) { rec = { L: it.L, idxs: [] }; ptsByLayer.set(k, rec); }
      rec.idxs.push(it.idx);
    }
    let nPts = 0;
    for (const rec of ptsByLayer.values()) nPts += ptPhysicalDelete(rec.L, rec.idxs);
    let nLines = 0;
    for (const it of dup.lines) if (removeLinePhysical(it.L, it.f)) nLines++;
    RT_SEL = new Set();
    refreshLayers(); refreshPoints(); refreshRoutes(); dirty = true; schedule();
    if (typeof pushUIState === 'function') pushUIState();
    if (extractOnly) {
      toast('Дубликаты перенесены в слой «' + (newLayer ? newLayer.name : 'Дубликаты') + '»: точек ' + dup.points.length + ', линий ' + dup.lines.length);
    } else {
      toast('Удалено из файлов слоёв: точек ' + nPts + ', линий ' + nLines);
    }
  }

  async function openDuplicatesDialog() {
    try { await restoreLayers(); } catch (e) { /* работаем с загруженным */ }
    const dup = collectDuplicates();
    if (!dup.points.length && !dup.lines.length) {
      openModal('Проверка дубликатов',
        '<p>В отображаемых слоях дубликатов точек и линий по наименованию и координатам не найдено.</p>',
        [{ label: 'Закрыть', cls: 'primary' }]).show();
      return;
    }
    const nameOf = it => it.nm ? '«' + escapeHTML(it.nm) + '»' : '(без названия)';
    let list = '';
    for (const g of dup.groups.slice(0, 60)) {
      const it = g.first;
      const what = g.kind === 'point'
        ? 'точка ' + dupCoordKey(it.lon, it.lat)
        : it.ft + ' · точек ' + it.f.coords.length;
      list += '<div style="padding:3px 0;border-bottom:1px solid var(--line)">' +
        '<b>' + nameOf(it) + '</b> <span class="sub" style="color:var(--muted)">· ' + escapeHTML(what) +
        ' · копий: ' + (g.dups.length + 1) + '</span></div>';
    }
    if (dup.groups.length > 60) list += '<div class="hint">… и ещё ' + (dup.groups.length - 60) + ' групп</div>';
    const body = '<div class="hint">Проверены только слои, отображённые во вкладке «Основная». ' +
      'Сравнение идёт по наименованию и координатам; в каждой группе остаётся первая копия.</div>' +
      '<div class="block"><b>Найдено:</b> точек-дубликатов ' + dup.points.length + ', линий-дубликатов ' + dup.lines.length + '</div>' +
      '<div style="max-height:230px;overflow:auto;margin:8px 0;border:1px solid var(--line);border-radius:6px;padding:5px 8px">' + list + '</div>' +
      '<div class="hint">«Удалить» — физически убрать дубликаты из файлов исходных слоёв. ' +
      '«Выделить в отдельный слой» — физически перенести дубликаты в новый слой «Дубликаты».</div>';
    const m = openModal('Проверка дубликатов', body, [
      { label: 'Отмена', onclick: close => close() },
      { label: 'Выделить в отдельный слой', onclick: close => {
          close();
          deleteDuplicateItems(dup, true);
      } },
      { label: 'Удалить дубликаты', cls: 'danger', onclick: close => {
          close();
          const total = dup.points.length + dup.lines.length;
          if (!confirm('Физически удалить дубликаты из файлов слоёв? Будет удалено объектов: ' + total + '.')) return;
          deleteDuplicateItems(dup, false);
      } }
    ]);
    m.show();
  }

  function ptIdxOf(f) { return (f && f._idx != null) ? f._idx : (f ? f.i : -1); }

  function ptMetaOf(L) {
    let m = PT_META[L.id];
    if (!m) { m = {}; PT_META[L.id] = m; }
    return m;
  }

  function ptIsDeleted(L, f) {
    const arr = PT_DEL[L.id];
    if (!arr || !arr.length) return false;
    return arr.indexOf(ptIdxOf(f)) >= 0;
  }

  function ptUserFolder(L, f) {
    const idx = ptIdxOf(f);
    return (idx >= 0 && ptMetaOf(L)[idx]) || '';
  }

  function ptSetFolder(L, f, name) {
    let idx = ptIdxOf(f);
    if (idx < 0 && L && Array.isArray(L.features)) idx = L.features.indexOf(f);
    if (idx < 0) return;
    const m = ptMetaOf(L);
    if (name) m[idx] = name; else delete m[idx];
    PT_META[L.id] = m;
    saveJSON('av.ptMeta', PT_META);
  }

  // перенос точки в папку файла (группу) внутри её слоя: меняем путь в данных слоя
  function ptSetFileFolder(L, f, path) {
    if (!L || !f) return false;
    const clean = (path || []).map(x => String(x == null ? '' : x));
    const idx = ptIdxOf(f);
    if (L.cdata) {
      if (idx < 0) return false;
      const cd = L.cdata;
      if (!cd.groups) cd.groups = [];
      const key = clean.join('\u0001');
      let gi = cd.groups.findIndex(g => (g || []).join('\u0001') === key);
      if (gi < 0) { cd.groups.push(clean.slice()); gi = cd.groups.length - 1; }
      if (!cd.gi || cd.gi.length <= idx) return false;
      cd.gi[idx] = gi;
      L.ix = null;
      saveLayerFile(L);
      saveLayers();
      return true;
    }
    if (idx < 0) return false;
    try {
      f.props = Object.assign({}, f.props || {}, {
        path: clean.slice(), folder: clean[clean.length - 1] || ''
      });
    } catch (e) { return false; }
    saveLayers();
    if (L.heavy) { try { saveLayerFile(L); } catch (e) {} }
    return true;
  }

  function rgbHex(rgb) {
    const h = v => ('0' + Math.max(0, Math.min(255, v | 0)).toString(16)).slice(-2);
    return '#' + h(rgb[0]) + h(rgb[1]) + h(rgb[2]);
  }

  // перетащили в цветную папку — красим маркер в этот цвет
  function ptSetColor(L, f, idx, hex) {
    if (!hex || !L) return;
    if (idx == null || idx < 0) idx = ptIdxOf(f);
    const cd = L.cdata;
    if (cd) {
      if (idx == null || idx < 0) return;
      let k = cd.colors.indexOf(hex);
      if (k < 0) {
        cd.colors.push(hex);
        k = cd.colors.length - 1;
        if (k > 32760) return;
      }
      cd.ci[idx] = k;
      L.ix = null;
      saveLayerFile(L);
      saveLayers();
    } else {
      if (f) f.color = hex;
      L.ix = null;
      saveLayers();
    }
  }

  // одна и та же точка лежит в файлах несколько раз (разные папки/цвета),
  // на карте это одна наложенная метка — скрываем и удаляем все копии
  function ptSameIdxs(L, f) {
    const idx = ptIdxOf(f);
    const cd = L.cdata;
    if (cd) {
      if (idx < 0) return [];
      const nm = cd.pn[idx] || '';
      const lon = cd.lon[idx], lat = cd.lat[idx];
      const out = [];
      for (let i = 0; i < cd.n; i++) {
        if ((cd.pn[i] || '') !== nm) continue;
        if (Math.abs(cd.lon[i] - lon) > 1e-7 || Math.abs(cd.lat[i] - lat) > 1e-7) continue;
        out.push(i);
      }
      return out.length ? out : [idx];
    }
    if (!f || !f.coords) return [];
    const p = f.props || {};
    const nm = p.name || '';
    const lon = f.coords[0], lat = f.coords[1];
    const out = [];
    L.features.forEach((x, i) => {
      if (x.kind !== 'point' || !x.coords) return;
      const q = x.props || {};
      if ((q.name || '') !== nm) return;
      if (Math.abs(x.coords[0] - lon) > 1e-7 || Math.abs(x.coords[1] - lat) > 1e-7) return;
      out.push(i);
    });
    return out.length ? out : [idx];
  }

  // Физически удаляем точки из данных слоя (и из файла слоя на диске):
  // для компактных слоёв вырезаем записи из массивов и пересчитываем номера,
  // для обычных — убираем объекты из features. Заодно чистим старые «отложенные» удаления.
  function ptPhysicalDelete(L, idxs) {
    if (!L) return 0;
    const want = [];
    for (const i of (idxs || [])) {
      const n = Number(i);
      if (Number.isInteger(n) && n >= 0) want.push(n);
    }
    if (L.cdata) {
      const cd = L.cdata;
      const n = cd.n || 0;
      const rem = new Set();
      for (const i of want) if (i < n) rem.add(i);
      for (const i of (PT_DEL[L.id] || [])) if (i >= 0 && i < n) rem.add(i);
      if (!rem.size) return 0;
      const keep = [];
      const mapIdx = new Int32Array(n).fill(-1);
      for (let i = 0; i < n; i++) {
        if (rem.has(i)) continue;
        mapIdx[i] = keep.length;
        keep.push(i);
      }
      const nn = keep.length;
      const lon = new Float64Array(nn), lat = new Float64Array(nn);
      const ci = new Int32Array(nn), gi = new Int32Array(nn);
      const pn = new Array(nn), pd = new Array(nn);
      const alt = cd.alt ? new Float32Array(nn) : null;
      for (let j = 0; j < nn; j++) {
        const i = keep[j];
        lon[j] = cd.lon[i]; lat[j] = cd.lat[i];
        ci[j] = cd.ci[i]; gi[j] = cd.gi[i];
        pn[j] = (cd.pn && cd.pn[i] != null) ? cd.pn[i] : '';
        pd[j] = (cd.pd && cd.pd[i] != null) ? cd.pd[i] : '';
        if (alt) alt[j] = cd.alt[i];
      }
      // убираем опустевшие папки (группы) и перенумеровываем оставшиеся
      const oldGroups = cd.groups || [];
      const usedG = new Set();
      for (let j = 0; j < nn; j++) usedG.add(gi[j]);
      const oldLines = cd.lines || [];
      for (const ln of oldLines) if (Array.isArray(ln) && ln[1] != null) usedG.add(ln[1]);
      const oldToNewG = new Map();
      const groups = [];
      for (let g = 0; g < oldGroups.length; g++) {
        if (!usedG.has(g)) continue;
        oldToNewG.set(g, groups.length);
        groups.push(oldGroups[g]);
      }
      if (!groups.length) groups.push([]);
      for (let j = 0; j < nn; j++) {
        const ng = oldToNewG.get(gi[j]);
        gi[j] = (ng != null) ? ng : 0;
      }
      const lines = oldLines.map(ln => {
        if (!Array.isArray(ln)) return ln;
        const c = ln.slice();
        const ng = oldToNewG.get(c[1]);
        c[1] = (ng != null) ? ng : 0;
        return c;
      });
      const nc = { n: nn, lon: lon, lat: lat, ci: ci, gi: gi, pn: pn, pd: pd,
        groups: groups, colors: (cd.colors || []).slice(), lines: lines, alt: alt };
      const tails = [];
      for (const f of (L.features || [])) {
        if (f && f.kind !== 'point') tails.push(f);
      }
      const nf = new Array(nn + tails.length);
      for (let j = 0; j < nn; j++) nf[j] = new PointFeature(nc, j);
      for (let j = 0; j < tails.length; j++) nf[nn + j] = tails[j];
      L.cdata = nc;
      L.features = nf;
      L.ix = null;
      // перенумеровываем привязки к точкам
      const om = PT_META[L.id] || {};
      const nm = {};
      for (const k of Object.keys(om)) {
        const oi = parseInt(k, 10);
        const ni = (oi >= 0 && oi < n) ? mapIdx[oi] : -1;
        if (ni >= 0) nm[ni] = om[k];
      }
      PT_META[L.id] = nm;
      PT_DEL[L.id] = [];
      const oldHid = new Set();
      if (L.hidSet instanceof Set) for (const v of L.hidSet) oldHid.add(v);
      for (const v of (L.hid || [])) oldHid.add(v);
      const newHid = [];
      for (const oi of oldHid) {
        const ni = (oi >= 0 && oi < n) ? mapIdx[oi] : -1;
        if (ni >= 0) newHid.push(ni);
      }
      L.hid = newHid;
      L.hidSet = new Set(newHid);
      if (L.hgSet instanceof Set || Array.isArray(L.hg)) {
        const ohg = new Set();
        if (L.hgSet instanceof Set) for (const v of L.hgSet) ohg.add(v);
        for (const v of (L.hg || [])) ohg.add(v);
        const nhg = [];
        for (const oi of ohg) { const ni = oldToNewG.get(oi); if (ni != null) nhg.push(ni); }
        L.hg = nhg;
        L.hgSet = new Set(nhg);
      }
      saveJSON('av.ptMeta', PT_META);
      saveJSON('av.ptDel', PT_DEL);
      saveLayers();
      touchLayer(L);
      try { saveLayerFile(L); } catch (e) {}
      return rem.size;
    }
    // обычный слой: features — простые объекты
    if (!Array.isArray(L.features)) return 0;
    const n = L.features.length;
    const kill = new Set();
    for (const i of want) if (i < n) kill.add(i);
    for (const i of (PT_DEL[L.id] || [])) if (i >= 0 && i < n) kill.add(i);
    if (!kill.size) return 0;
    const mapIdx = new Int32Array(n).fill(-1);
    const kept = [];
    for (let i = 0; i < n; i++) {
      if (kill.has(i)) continue;
      mapIdx[i] = kept.length;
      kept.push(L.features[i]);
    }
    L.features = kept;
    const om = PT_META[L.id] || {};
    const nm = {};
    for (const k of Object.keys(om)) {
      const oi = parseInt(k, 10);
      const ni = (oi >= 0 && oi < n) ? mapIdx[oi] : -1;
      if (ni >= 0) nm[ni] = om[k];
    }
    PT_META[L.id] = nm;
    PT_DEL[L.id] = [];
    saveJSON('av.ptMeta', PT_META);
    saveJSON('av.ptDel', PT_DEL);
    saveLayers();
    touchLayer(L);
    if (L.heavy) { try { saveLayerFile(L); } catch (e) {} }
    return kill.size;
  }

  function ptDelete(L, f) {
    const idx = ptIdxOf(f);
    if (idx < 0) return;
    const ids = ptSameIdxs(L, f);
    if (selected && (selected === f || ids.indexOf(ptIdxOf(selected)) >= 0)) selected = null;
    ptPhysicalDelete(L, ids);
    if (typeof pushUIState === 'function') pushUIState();
  }

  // переименовать папку в данных слоёв: имя уходит в файл слоя и в экспорт
  function normFolder(s) {
    // в файлах имя папки может быть с расширением (.csv, .ldk) — сравниваем без него
    return String(s == null ? '' : s)
      .replace(/(\.(gpx|ldk|kml|kmz|csv|tsv|txt))+$/gi, '')
      .replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function folderRename(oldName, newName) {
    let touched = 0;
    const want = normFolder(oldName);
    for (const L of LAYERS) {
      const cd = L.cdata;
      if (cd) {
        const gs = cd.groups || [];
        let changed = false;
        for (const path of gs) {
          if (!path || !path.length) continue;
          if (normFolder(path[path.length - 1]) !== want) continue;
          path[path.length - 1] = newName;
          changed = true;
        }
        if (changed) { L.ix = null; touchLayer(L); saveLayerFile(L); touched++; }
      } else {
        let changed = false;
        for (const f of L.features) {
          const p = f.props && f.props.path;
          if (p && normFolder(p[p.length - 1]) === want) {
            p[p.length - 1] = newName;
            f.props.folder = newName;
            changed = true;
          }
        }
        if (changed) { saveLayers(); touched++; }
      }
    }
    return touched;
  }

  // удалить все точки одной папки (физически из данных и файла слоя)
  function ptDeleteGroup(items) {
    const byLayer = new Map();
    for (const it of items) {
      if (!it || !it.L || !it.f) continue;
      if (!byLayer.has(it.L)) byLayer.set(it.L, []);
      byLayer.get(it.L).push(it.f);
    }
    for (const [L, fs] of byLayer) {
      const ids = [];
      for (const f of fs) {
        let idx = ptIdxOf(f);
        if (!L.cdata && (!(idx >= 0 && idx < L.features.length && L.features[idx] === f))) {
          idx = L.features.indexOf(f);
        }
        if (idx >= 0) ids.push(idx);
      }
      ptPhysicalDelete(L, ids);
    }
    saveLayers();
    selected = null;
    if (typeof pushUIState === 'function') pushUIState();
    refreshPoints(); refreshLayers(); dirty = true; schedule();
  }

  // кнопка «удалить все точки в папке»
  function folderDelBtn(title, items) {
    const del = document.createElement('button');
    del.className = 'mini'; del.title = 'Удалить все точки в папке'; del.textContent = '✕';
    del.onclick = ev => {
      ev.stopPropagation();
      const n = items.length;
      if (!n) { toast('В папке нет точек'); return; }
      if (!confirm('Удалить папку «' + title + '» со всеми точками (' + n + ')?')) return;
      ptDeleteGroup(items);
      toast('Удалено точек: ' + n);
    };
    return del;
  }

  // скрыть/показать группу точек целиком
  function setGroupHidden(items, hidden) {
    for (const it of items) {
      const L = it.L, f = it.f;
      if (L.cdata) {
        const hs = hidSet(L);
        const idx = ptIdxOf(f);
        if (hidden) hs.add(idx); else hs.delete(idx);
        L.hid = [...hs];
      } else {
        f.hidden = hidden;
      }
    }
    saveLayers();
  }

  function ptCount(node) {
    if (node.n != null) return node.n;
    let n = node.items.length;
    for (const k of node.kids.values()) n += ptCount(k);
    node.n = n;
    return n;
  }

  /* ============================ цвета точек ============================ */
  const COLOR_TABLE = [
    { name: 'красный', rgb: [224, 56, 56], alias: ['red', 'красн'] },
    { name: 'оранжевый', rgb: [240, 148, 40], alias: ['orange', 'оранж'] },
    { name: 'жёлтый', rgb: [235, 205, 60], alias: ['yellow', 'жёлт', 'желт'] },
    { name: 'зелёный', rgb: [70, 170, 80], alias: ['green', 'зелён', 'зелен'] },
    { name: 'бирюзовый', rgb: [60, 190, 175], alias: ['turquoise', 'teal', 'бирюз'] },
    { name: 'голубой', rgb: [80, 190, 220], alias: ['cyan', 'aqua', 'голуб'] },
    { name: 'синий', rgb: [60, 110, 220], alias: ['blue', 'синий', 'син'] },
    { name: 'фиолетовый', rgb: [150, 100, 210], alias: ['purple', 'violet', 'фиолет', 'сирен'] },
    { name: 'розовый', rgb: [230, 120, 180], alias: ['pink', 'розов'] },
    { name: 'коричневый', rgb: [140, 95, 60], alias: ['brown', 'коричн'] },
    { name: 'белый', rgb: [245, 245, 245], alias: ['white', 'бел'] },
    { name: 'чёрный', rgb: [25, 25, 25], alias: ['black', 'чёрн', 'черн'] },
    { name: 'серый', rgb: [140, 145, 150], alias: ['gray', 'grey', 'сер'] }
  ];
  const _colorCache = new Map();

  function rgbOf(hex) {
    let s = String(hex || '').replace('#', '').trim();
    if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    const v = parseInt(s.slice(0, 6), 16);
    if (!isFinite(v)) return [200, 200, 200];
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  }

  function colorName(hex) {
    const key = String(hex || '').toLowerCase();
    if (_colorCache.has(key)) return _colorCache.get(key);
    const rgb = rgbOf(key);
    let best = 'серый', bd = Infinity;
    for (const c of COLOR_TABLE) {
      const dr = rgb[0] - c.rgb[0], dg = rgb[1] - c.rgb[1], db = rgb[2] - c.rgb[2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bd) { bd = d; best = c.name; }
    }
    _colorCache.set(key, best);
    return best;
  }

  // цвет из названия папки внутри файла (KML-папки часто названы по цвету)
  function folderColorName(f) {
    const p = (f && f.props) || {};
    const names = [p.folder].concat(p.path || []);
    for (const nm of names) {
      const s = String(nm || '').toLowerCase();
      if (!s) continue;
      for (const c of COLOR_TABLE) {
        for (const a of c.alias) if (s.indexOf(a) >= 0) return c.name;
      }
    }
    return '';
  }

  // слово-цвет из пути папки, как оно записано в файле («Опаловые точки» -> «опаловые»)
  function folderColorWord(path) {
    for (const seg of path || []) {
      const t = String(seg || '').toLowerCase();
      if (!t) continue;
      for (const base in COLOR_WORDS) {
        for (const a of COLOR_WORDS[base]) {
          if (a.length >= 4 && t.indexOf(a) >= 0) return a;
        }
      }
    }
    return '';
  }

  const _ptColorCache = new Map();

  // названия цветов словами (точка попадает в цветную папку, только если
  // цвет есть в её имени); формы слов — чтобы «Краснодар» не стал красным
  const COLOR_WORDS = {
    'красный': ['красный', 'красная', 'красное', 'красные', 'красных', 'красным', 'красной', 'красного', 'алый', 'алая', 'алые', 'алых', 'бордовый', 'бордовая', 'бордовые', 'бордо', 'вишневый', 'вишневая', 'вишневые', 'малиновый', 'малиновая', 'малиновые', 'пурпурный', 'пурпурная', 'пурпурные', 'томатный', 'томатная', 'томатные', 'кумачовый', 'кумачовые', 'red'],
    'оранжевый': ['оранжевый', 'оранжевая', 'оранжевые', 'оранжевых', 'морковный', 'морковная', 'морковные', 'мандариновый', 'мандариновые', 'orange'],
    'жёлтый': ['желтый', 'желтая', 'желтое', 'желтые', 'желтых', 'желтым', 'янтарный', 'янтарная', 'янтарные', 'золотой', 'золотая', 'золотые', 'пшеничный', 'пшеничная', 'пшеничные', 'yellow'],
    'зелёный': ['зеленый', 'зеленая', 'зеленое', 'зеленые', 'зеленых', 'зеленым', 'салатовый', 'салатовая', 'салатовые', 'изумрудный', 'изумрудная', 'изумрудные', 'малахитовый', 'малахитовые', 'лайм', 'мятный', 'мятная', 'мятные', 'хаки', 'green'],
    'бирюзовый': ['бирюзовый', 'бирюзовая', 'бирюзовые', 'бирюзовых', 'turquoise', 'teal'],
    'голубой': ['голубой', 'голубая', 'голубое', 'голубые', 'голубых', 'лазурный', 'лазурная', 'лазурные', 'аквамарин', 'аквамариновый', 'cyan', 'aqua'],
    'синий': ['синий', 'синяя', 'синее', 'синие', 'синих', 'сапфировый', 'сапфировая', 'сапфировые', 'васильковый', 'васильковые', 'индиго', 'blue'],
    'фиолетовый': ['фиолетовый', 'фиолетовая', 'фиолетовые', 'фиолетовых', 'сиреневый', 'сиреневая', 'сиреневые', 'аметистовый', 'аметистовые', 'purple', 'violet'],
    'розовый': ['розовый', 'розовая', 'розовое', 'розовые', 'розовых', 'фуксия', 'фуксиевый', 'маджента', 'pink'],
    'коричневый': ['коричневый', 'коричневая', 'коричневые', 'коричневых', 'бурый', 'бурая', 'бурые', 'шоколадный', 'шоколадные', 'кофейный', 'кофейные', 'каштановый', 'каштановые', 'ливерный', 'ливерные', 'медный', 'медная', 'медные', 'бронзовый', 'бронзовая', 'бронзовые', 'терракотовый', 'терракотовые', 'brown'],
    'белый': ['белый', 'белая', 'белое', 'белые', 'белых', 'белоснежный', 'белоснежные', 'сливочный', 'сливочная', 'сливочные', 'молочный', 'молочные', 'опаловый', 'опаловая', 'опаловые', 'платиновый', 'платиновые', 'снежный', 'снежные', 'white'],
    'чёрный': ['черный', 'черная', 'черное', 'черные', 'черных', 'графитовый', 'графитная', 'графитные', 'угольный', 'угольные', 'смоляной', 'смоляные', 'black'],
    'серый': ['серый', 'серая', 'серое', 'серые', 'серых', 'пепельный', 'пепельная', 'пепельные', 'стальной', 'стальные', 'дымчатый', 'дымчатые', 'gray', 'grey']
  };

  function colorInName(nm) {
    const s = String(nm || '').toLowerCase().replace(/ё/g, 'е');
    if (!s) return '';
    const tokens = s.split(/[^a-zа-я0-9]+/i).filter(Boolean);
    if (!tokens.length) return '';
    for (const c of COLOR_TABLE) {
      const words = COLOR_WORDS[c.name] || [];
      for (const t of tokens) {
        const w = t.replace(/ё/g, 'е');
        if (words.indexOf(w) >= 0) return c.name;
      }
    }
    return '';
  }

  function pointColorLabel(f, L) {
    const folder = (f.props && f.props.folder) || '';
    const key = folder + '|' + String(f.color || L.color || '');
    const hit = _ptColorCache.get(key);
    if (hit !== undefined) return hit;
    const v = folderColorName(f) || colorName(f.color || L.color);
    if (_ptColorCache.size < 5000) _ptColorCache.set(key, v);
    return v;
  }

  function ptPointRow(box, it, depth, showFolder) {
    const L = it.L, f = it.f;
    const idx = ptIdxOf(f);
    const d = document.createElement('div');
    const hid = pointHidden(L, f, idx);
    d.className = 'item pt' + (f === selected ? ' sel' : '') + (hid ? ' off' : '');
    d.draggable = true;
    d.style.paddingLeft = (8 + (depth || 0) * 12) + 'px';
    const col = document.createElement('span');
    col.className = 'col';
    const colorHex = L.cdata
      ? (L.cdata.colors[L.cdata.ci[idx]] || L.color)
      : (f.color || L.color);
    col.style.background = colorHex;
    col.title = 'Цвет маркера';
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.innerHTML = escapeHTML(it.nm) +
      (showFolder ? ' <span class="sub">· ' + escapeHTML(PT_RNAME[it.grp] || it.grp) + '</span>' : '') +
      ' <span class="sub">' +
      escapeHTML(Geo.short(f.coords[1], f.coords[0], ST)) + '</span>';
    const del = document.createElement('button');
    del.className = 'mini'; del.title = 'Удалить точку'; del.textContent = '✕';
    del.onclick = ev => {
      ev.stopPropagation();
      if (!confirm('Удалить точку «' + it.nm + '»?')) return;
      ptDelete(L, f);
      refreshPoints(); refreshLayers(); dirty = true; schedule();
    };
    d.append(col, nm, ptEye(L, f), del);
    d.ondblclick = ev => {
      ev.preventDefault();
      ev.stopPropagation();
      selected = f;
      goToPoint(f.coords[1], f.coords[0]);
      showFeature(f, L);
      d.classList.add('sel');
    };
    d.onclick = () => {
      selected = f;
      centerOn(f.coords[1], f.coords[0]);
      dirty = true; schedule();
      showFeature(f, L);
      const list = el('pointsList');
      if (list) {
        const prev = list.querySelector('.item.sel');
        if (prev) prev.classList.remove('sel');
      }
      d.classList.add('sel');
    };
    d.ondragstart = ev => {
      const payload = { lid: L.id, idx: idx };
      PT_DRAG = payload;
      try {
        const js = JSON.stringify(payload);
        ev.dataTransfer.setData('application/x-alpine-point', js);
        ev.dataTransfer.setData('text/plain', js);
        ev.dataTransfer.effectAllowed = 'move';
      } catch (e) { /* данные всё равно в PT_DRAG */ }
    };
    d.ondragend = () => { setTimeout(() => { PT_DRAG = null; }, 0); };
    if (box) box.appendChild(d);
    return d;
  }

  // кнопка «скрыть/показать» — точка остаётся в списке
  function ptEye(L, f) {
    const hidden = pointHidden(L, f, (f._idx != null ? f._idx : f.i));
    const eye = document.createElement('button');
    eye.className = 'eye';
    eye.textContent = hidden ? '○' : '●';
    eye.title = hidden ? 'Показать на карте' : 'Скрыть на карте';
    eye.onclick = ev => {
      ev.stopPropagation();
      togglePointHidden(L, f);
      saveLayers();
      dirty = true; schedule();
      refreshPoints();
    };
    return eye;
  }

  function ptFolderEye(L, path) {
    const hidden = folderIsHidden(L, path);
    const eye = document.createElement('button');
    eye.className = 'eye';
    eye.textContent = hidden ? '○' : '●';
    eye.title = hidden ? 'Показать папку на карте' : 'Скрыть папку на карте';
    eye.onclick = ev => {
      ev.stopPropagation();
      toggleFolderHidden(L, path);
      saveLayers();
      dirty = true; schedule();
      refreshPoints();
    };
    return eye;
  }

  function refreshPoints() {
    const box = el('pointsList');
    if (!box) return;
    const q = (el('ptsFilter').value || '').toLowerCase().trim();
    const scroller = box.parentElement;
    const keepScroll = scroller ? scroller.scrollTop : 0;
    const kidsScroll = {};
    for (const k of box.querySelectorAll('.pt-kids')) {
      if (k.dataset.key) kidsScroll[k.dataset.key] = k.scrollTop;
    }
    const restore = () => {
      const apply = () => {
        if (scroller) scroller.scrollTop = keepScroll;
        for (const k of box.querySelectorAll('.pt-kids')) {
          const v = kidsScroll[k.dataset.key];
          if (v) k.scrollTop = v;
        }
      };
      apply();
      requestAnimationFrame(apply);
    };
    box.innerHTML = '';

    const seen = new Set();
    const fileGroups = new Map();      // папка из файла -> точки
    const fileColors = new Map();      // папка из файла -> счётчик цветов
    const userGroups = new Map();
    const layerMap = new Map();        // слой (файл) -> { L, groups: Map(папка -> точки) }
    const layerCounts = new Map();     // сколько всего точек в каждом слое
    const flat = [];
    let total = 0;

    const cleanFolder = s => String(s || '')
      .replace(/(\.(gpx|ldk|kml|kmz|csv|tsv|txt))+$/gi, '')
      .replace(/\s+/g, ' ').trim();

    const addTo = (map, key, it) => {
      let arr = map.get(key);
      if (!arr) { arr = []; map.set(key, arr); }
      arr.push(it);
    };

    // в списке «Точки» показываем только включённые в «Основной» слои
    // (скрытый в «Основной» слой не должен отображаться и здесь)
    for (const L of LAYERS) {
      if (L.visible === false) continue;
      const feats = L.features || [];
      const cd = L.cdata;
      for (let i = 0; i < feats.length; i++) {
        const f = feats[i];
        if (f.kind !== 'point') continue;
        const lon = cd ? cd.lon[i] : (f.coords && f.coords[0]);
        const lat = cd ? cd.lat[i] : (f.coords && f.coords[1]);
        if (lon == null || lat == null) continue;
        f._idx = i;
        if (ptIsDeleted(L, f)) continue;
        const nm = cd ? (cd.pn[i] || '') : ((f.props && f.props.name) || '');
        const path = cd ? (cd.groups[cd.gi[i]] || []) : ((f.props && f.props.path) || []);
        const gkey = path.join('/');
        const dk = L.id + '|' + gkey + '|' + nm + '|' + lon.toFixed(6) + '|' + lat.toFixed(6);
        if (seen.has(dk)) continue;
        seen.add(dk);
        const markerHex = cd ? (cd.colors[cd.ci[i]] || L.color) : (f.color || L.color);
        const grp = cleanFolder(path[path.length - 1] || '') || 'Без папки';
        const grpView = PT_RNAME[grp] || grp;
        const markerCol = folderColorWord([grpView].concat(path)) || colorName(markerHex);
        if (q) {
          const hay = (nm + ' ' + grp + ' ' + grpView + ' ' + markerCol).toLowerCase();
          if (hay.indexOf(q) < 0) continue;
        }
        total++;
        layerCounts.set(L.id, (layerCounts.get(L.id) || 0) + 1);
        const it = { f: f, L: L, nm: nm || '(без названия)', clr: markerCol, grp: grp };
        const assigned = ptUserFolder(L, f);
        if (assigned && assigned.charAt(0) === '@') {
          it.clr = assigned.slice(1);
          const c = COLOR_TABLE.find(x => x.name === it.clr);
          const hex = c ? rgbHex(c.rgb) : (f.color || L.color);
          if (!fileColors.has(it.clr)) fileColors.set(it.clr, new Map());
          const cc0 = fileColors.get(it.clr);
          cc0.set(hex, (cc0.get(hex) || 0) + 1);
          addTo(fileGroups, it.clr, it);
        } else if (assigned) {
          addTo(userGroups, assigned, it);
        } else {
          // папка — как в файле; точки группируются внутри своего файла-слоя
          const hex = cd ? (cd.colors[cd.ci[i]] || L.color) : (f.color || L.color);
          if (!fileColors.has(grp)) fileColors.set(grp, new Map());
          const cc = fileColors.get(grp);
          cc.set(hex, (cc.get(hex) || 0) + 1);
          let rec = layerMap.get(L.id);
          if (!rec) { rec = { L: L, groups: new Map(), paths: new Map() }; layerMap.set(L.id, rec); }
          if (!rec.paths.has(grp)) rec.paths.set(grp, (path || []).slice());
          addTo(rec.groups, grp, it);
        }
        flat.push(it);
      }
    }

    el('ptsCount').textContent = total ? '(' + total + ')' : '';
    if (!total) {
      box.innerHTML = q
        ? '<div class="empty">Ничего не найдено по «' + escapeHTML(q) + '»</div>'
        : '<div class="empty">Точек нет</div>';
      restore();
      return;
    }

    if (q) {
      for (const it of flat.slice(0, PT_MAXROWS)) ptPointRow(box, it, 0, true);
      restore();
      return;
    }

    // перенос перетащенной точки на цель перетаскивания.
    // opts: dropTo ('' | 'ИмяПапки' | '#hex' | '@Цвет'), dropGroup {L, path}, dropLayer L
    function dropPointTo(d, opts) {
      if (!d || !d.lid) return false;
      opts = opts || {};
      const L = LAYERS.find(x => x.id === d.lid);
      if (!L) return false;
      let f;
      try {
        f = (L.cdata && d.idx >= 0 && d.idx < L.cdata.n) ? new PointFeature(L.cdata, d.idx)
          : (Array.isArray(L.features) ? L.features[d.idx] : null);
      } catch (e) { f = null; }
      if (!f || f.kind !== 'point') return false;
      const to = opts.dropTo || '';
      const tgtL = (opts.dropGroup && opts.dropGroup.L) || opts.dropLayer || L;
      const grpPath = (opts.dropGroup && Array.isArray(opts.dropGroup.path)) ? opts.dropGroup.path.slice() : null;
      const tgtName = grpPath && grpPath.length ? grpPath[grpPath.length - 1] : '';

      if (tgtL !== L) {
        // другой слой/файл: переносим точку целиком (с цветом, папкой и описанием)
        let path;
        if (grpPath) {
          path = grpPath.slice();               // на папку в целевом слое
        } else {
          let fp = [];
          try { fp = (f.props && Array.isArray(f.props.path)) ? f.props.path.slice() : []; } catch (e) { fp = []; }
          path = fp;                             // на сам слой — папку берём из исходной точки
        }
        const moved = movePointToFolder(L, f, {
          L: tgtL, name: path.length ? path[path.length - 1] : '', path: path,
          keepUser: !grpPath
        });
        if (moved) {
          refreshPoints(); refreshLayers(); dirty = true; schedule();
          toast('Точка перенесена в слой «' + tgtL.name + '»' +
            (tgtName ? ' · папка «' + (PT_RNAME[tgtName] || tgtName) + '»' : ''));
        } else {
          toast('Не удалось перенести точку в слой «' + tgtL.name + '»', true);
        }
        return true;
      }

      if (to.charAt(0) === '#') {
        // цветная папка из файла: точка получает цвет этой папки
        ptSetColor(L, f, d.idx, to);
        ptSetFolder(L, f, '');
      } else if (grpPath) {
        // папка из файла внутри того же слоя: меняем группу точки в данных слоя
        ptSetFolder(L, f, '');                 // снять пользовательскую папку, если была
        ptSetFileFolder(L, f, grpPath);
      } else {
        // пользовательская папка / «Неотсортированные»
        ptSetFolder(L, f, to);
      }
      refreshPoints(); refreshLayers(); dirty = true; schedule();
      return true;
    }

    const folderRow = (parent, key, title, items, opts) => {
      opts = opts || {};
      const open = !!PT_OPEN[key];
      const row = document.createElement('div');
      row.className = 'item pt';
      row.style.paddingLeft = (opts.indent || 8) + 'px';
      if (opts.drop) {
        row.ondragover = ev => { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; row.classList.add('drop'); };
        row.ondragleave = () => row.classList.remove('drop');
        row.ondrop = ev => {
          ev.preventDefault(); ev.stopPropagation(); row.classList.remove('drop');
          let d = null;
          try {
            const raw = ev.dataTransfer.getData('application/x-alpine-point') ||
                        ev.dataTransfer.getData('text/plain');
            if (raw) d = JSON.parse(raw);
          } catch (e) { d = null; }
          if (!d) d = PT_DRAG;
          PT_DRAG = null;
          if (d) dropPointTo(d, opts);
        };
      }
      const caret = document.createElement('span');
      caret.className = 'sub';
      caret.textContent = open ? '▾' : '▸';
      if (opts.color) {
        const dot = document.createElement('span');
        dot.className = 'col';
        dot.style.background = opts.color;
        dot.title = colorName(opts.color);
        row.append(dot);
      }
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.innerHTML = escapeHTML(title) + ' <span class="sub">' + (opts.count != null ? opts.count : items.length) + '</span>';
      row.append(caret, nm);
      if (opts.rename) {
        const rn = document.createElement('button');
        rn.className = 'mini'; rn.title = 'Переименовать папку'; rn.textContent = '✎';
        rn.onclick = ev => { ev.stopPropagation(); opts.rename(title, items); };
        row.appendChild(rn);
      }
      if (opts.exporter && items.length) {
        const ex = document.createElement('button');
        ex.className = 'mini'; ex.title = 'Экспортировать папку в файл'; ex.textContent = '⤓';
        ex.onclick = ev => { ev.stopPropagation(); opts.exporter(title, items); };
        row.appendChild(ex);
      }
      if (opts.eye) row.appendChild(opts.eye);
      if (opts.del) row.appendChild(opts.del);
      row.onclick = () => {
        if (open) delete PT_OPEN[key]; else PT_OPEN[key] = 1;
        saveJSON('av.ptsOpen', PT_OPEN);
        refreshPoints();
      };
      parent.appendChild(row);
      if (open) {
        const kids = document.createElement('div');
        kids.className = 'pt-kids';
        kids.dataset.key = key;
        if (opts.children) {
          opts.children(kids);
        } else {
          let shown = 0;
          const ordered = items.slice().sort((a, b) => nameCmp(a.nm, b.nm));
          for (const it of ordered) {
            if (shown >= PT_FOLDER_ROWS) break;
            ptPointRow(kids, it, 1);
            shown++;
          }
          if (items.length > shown) {
            const more = document.createElement('div');
            more.className = 'item pt';
            more.style.paddingLeft = '20px';
            more.innerHTML = '<span class="sub">… ещё ' + (items.length - shown) + ' — уточните фильтр</span>';
            kids.appendChild(more);
          }
        }
        parent.appendChild(kids);
      }
    };

    const groupHidden = items => items.every(it => pointHidden(it.L, it.f, ptIdxOf(it.f)));

    const eyeBtn = (items, isHidden) => {
      const b = document.createElement('button');
      b.className = 'mini'; b.title = isHidden ? 'Показать группу' : 'Скрыть группу';
      b.textContent = isHidden ? '○' : '●';
      b.onclick = ev => {
        ev.stopPropagation();
        setGroupHidden(items, !isHidden);
        refreshPoints(); refreshLayers(); dirty = true; schedule();
      };
      return b;
    };

    // папки как в файле: бронзовые, изумрудные, лесополки и т. д.
    const topHex = name => {
      const m = fileColors.get(name);
      if (!m) return '#888888';
      let best = '#888888', bc = -1;
      for (const [h, c] of m) if (c > bc) { bc = c; best = h; }
      return best;
    };
    const order = name => {
      const i = COLOR_TABLE.findIndex(x => x.name === colorName(name));
      return i < 0 ? 99 : i;
    };
    const folders = [];
    for (const [name, items] of fileGroups) {
      if (items.length) folders.push({ name: name, items: items, hex: topHex(name) });
    }
    folders.sort((a, b) => nameCmp(PT_RNAME[a.name] || a.name, PT_RNAME[b.name] || b.name));
    // переименование папки: меняем имя и в данных слоя, чтобы оно ушло в экспорт/файл
    const renameGroup = (name, items) => {
      const cur = PT_RNAME[name] || name;
      inputDialog('Новое название папки', cur, v => {
        const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
        if (!t) return;
        // «Без папки» — это не папка в файле: заводим свою и переносим туда точки
        if (name === 'Без папки' || name === '') {
          if (PT_FOLDERS.indexOf(t) < 0) PT_FOLDERS.push(t);
          saveJSON('av.ptFolders', PT_FOLDERS);
          for (const it of (items || [])) ptSetFolder(it.L, it.f, t);
          refreshPoints(); refreshLayers(); dirty = true; schedule();
          toast('Точки перенесены в папку «' + t + '»');
          return;
        }
        if (t === name) { delete PT_RNAME[name]; saveJSON('av.ptRename', PT_RNAME); refreshPoints(); return; }
        const touched = folderRename(name, t);
        if (touched) delete PT_RNAME[name];
        else PT_RNAME[name] = t;      // имя в файле не найдено — переименовываем отображение
        saveJSON('av.ptRename', PT_RNAME);
        refreshPoints(); refreshLayers(); dirty = true; schedule();
        toast(touched ? 'Папка переименована' : 'Название папки изменено в списке');
      });
    };

    // первый уровень — импортированный файл, внутри — папки цветов, в них точки
    const layerRecs = LAYERS.filter(L => L.visible !== false)
      .map(L => layerMap.get(L.id) || { L: L, groups: new Map(), paths: new Map() });
    layerRecs.sort((a, b) => nameCmp(a.L.name, b.L.name));
    for (const rec of layerRecs) {
      const L = rec.L;
      const all = [];
      for (const arr of rec.groups.values()) for (const it of arr) all.push(it);
      folderRow(box, 'L:' + L.id, L.name, all, {
        drop: true, dropLayer: L, count: layerCounts.get(L.id) || 0,
        children: kids => {
          const gs = [...rec.groups.keys()].sort(nameCmp);
          for (const g of gs) {
            const items = rec.groups.get(g);
            folderRow(kids, 'L:' + L.id + '|' + g, PT_RNAME[g] || g, items, {
              color: topHex(g), indent: 20,
              drop: true, dropTo: '',
              dropGroup: { L: L, path: (rec.paths.get(g) || [g]) },
              rename: () => renameGroup(g, items),
              exporter: exportFolder,
              eye: eyeBtn(items, groupHidden(items)),
              del: folderDelBtn(PT_RNAME[g] || g, items)
            });
          }
        }
      });
    }

    for (const g of folders) {
      const title = PT_RNAME[g.name] || g.name;
      folderRow(box, 'g:' + g.name, title, g.items, {
        color: g.hex, drop: true, dropTo: g.hex,
        rename: () => renameGroup(g.name, g.items),
        exporter: exportFolder,
        eye: eyeBtn(g.items, groupHidden(g.items)),
        del: folderDelBtn(title, g.items)
      });
    }

    // свои папки (перетаскивание точек)
    const ownFolders = PT_FOLDERS.slice().sort(nameCmp);
    for (const name of ownFolders) {
      const items = userGroups.get(name) || [];
      userGroups.delete(name);
      const del = document.createElement('button');
      del.className = 'mini'; del.title = 'Удалить папку со всеми точками'; del.textContent = '✕';
      del.onclick = ev => {
        ev.stopPropagation();
        const n = items.length;
        const q = n
          ? 'Удалить папку «' + name + '» со всеми точками (' + n + ')?'
          : 'Удалить пустую папку «' + name + '»?';
        if (!confirm(q)) return;
        PT_FOLDERS = PT_FOLDERS.filter(x => x !== name);
        for (const lid of Object.keys(PT_META)) {
          const m = PT_META[lid] || {};
          for (const k of Object.keys(m)) if (m[k] === name) delete m[k];
        }
        saveJSON('av.ptFolders', PT_FOLDERS);
        saveJSON('av.ptMeta', PT_META);
        if (n) ptDeleteGroup(items);
        else { refreshPoints(); dirty = true; schedule(); }
        toast(n ? 'Папка удалена, точек: ' + n : 'Папка удалена');
      };
      const renameUser = () => {
        const v = prompt('Новое название папки', name);
        if (v === null) return;
        const t = String(v).replace(/\s+/g, ' ').trim();
        if (!t || t === name) return;
        if (PT_FOLDERS.indexOf(t) >= 0) { toast('Такая папка уже есть'); return; }
        PT_FOLDERS = PT_FOLDERS.map(x => x === name ? t : x);
        for (const lid of Object.keys(PT_META)) {
          const m = PT_META[lid] || {};
          for (const k of Object.keys(m)) if (m[k] === name) m[k] = t;
        }
        if (PT_OPEN['u:' + name]) { delete PT_OPEN['u:' + name]; PT_OPEN['u:' + t] = 1; saveJSON('av.ptsOpen', PT_OPEN); }
        saveJSON('av.ptFolders', PT_FOLDERS);
        saveJSON('av.ptMeta', PT_META);
        refreshPoints();
      };
      folderRow(box, 'u:' + name, name, items, {
        drop: true, dropTo: name, rename: renameUser, exporter: exportFolder,
        eye: eyeBtn(items, groupHidden(items)), del: del
      });
    }
    for (const [name, items] of userGroups) {
      folderRow(box, 'u:' + name, name, items, {
        drop: true, dropTo: name, eye: eyeBtn(items, groupHidden(items))
      });
    }

    // сюда можно перетащить точку, чтобы вернуть её в папку из файла
    folderRow(box, 'u:', 'Неотсортированные', [], {
      drop: true, dropTo: ''
    });
    restore();
  }

  function refreshRefOptions() {
    const sel = el('refSel');
    if (!sel) return;
    const cur = REF ? REF.lat + ',' + REF.lon : '';
    sel.innerHTML = '<option value="">— не выбрана —</option>';
    let n = 0;
    for (const L of LAYERS) {
      for (const f of L.features) {
        if (f.kind !== 'point' || !f.coords || f.coords.length < 2) continue;
        if (++n > 300) break;
        const o = document.createElement('option');
        o.value = f.coords[1] + ',' + f.coords[0];
        o.textContent = ((f.props && f.props.name) || 'точка') + ' · ' + Geo.short(f.coords[1], f.coords[0], ST);
        if (o.value === cur) o.selected = true;
        sel.appendChild(o);
      }
    }
    sel.onchange = () => {
      if (!sel.value) { REF = null; }
      else { const p = sel.value.split(',').map(Number); REF = { lat: p[0], lon: p[1] }; }
      saveJSON('av.ref', REF); updateHud(); dirty = true; schedule();
    };
  }

  function escapeHTML(s) {
    return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  /* ============================ экспорт одной папки ============================ */
  function folderPointsFor(items) {
    const out = [];
    for (const it of items) {
      const f = it && it.f;
      if (!f || f.kind !== 'point' || !f.coords) continue;
      const p = f.props || {};
      out.push({
        name: p.name || '',
        desc: p.desc || '',
        lon: f.coords[0], lat: f.coords[1],
        ele: p.ele,
        color: f.color || (it.L && it.L.color) || ''
      });
    }
    return out;
  }

  function buildFolderKML(title, pts) {
    const out = ['<?xml version="1.0" encoding="UTF-8"?>',
      '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>'];
    const styles = new Map();
    const sty = [];
    const styleFor = hex => {
      const c = kmlColor(hex);
      if (!c) return '';
      if (!styles.has(c)) {
        const id = 'c' + styles.size;
        styles.set(c, id);
        sty.push('<Style id="' + id + '"><IconStyle><color>' + c +
          '</color><scale>1</scale></IconStyle></Style>');
      }
      return '#' + styles.get(c);
    };
    out.push('<Folder><name>' + xmlEsc(title) + '</name>');
    for (const p of pts) {
      out.push('  <Placemark>');
      out.push('    <name>' + xmlEsc(p.name) + '</name>');
      const st = styleFor(p.color);
      if (st) out.push('    <styleUrl>' + st + '</styleUrl>');
      if (p.desc) out.push('    <description>' + xmlEsc(p.desc) + '</description>');
      const alt = (p.ele != null && isFinite(p.ele)) ? (Math.round(Number(p.ele) * 10) / 10) : 0;
      out.push('    <Point><coordinates>' + Number(p.lon).toFixed(7) + ',' +
        Number(p.lat).toFixed(7) + ',' + alt + '</coordinates></Point>');
      out.push('  </Placemark>');
    }
    out.push('</Folder></Document></kml>');
    if (sty.length) out.splice(2, 0, ...sty);
    return out.join('\n');
  }

  function buildFolderGPX(title, pts) {
    const out = ['<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="AlpineView" xmlns="http://www.topografix.com/GPX/1/1">',
      ' <metadata><name>' + xmlEsc(title) + '</name></metadata>'];
    for (const p of pts) {
      out.push(' <wpt lat="' + Number(p.lat).toFixed(7) + '" lon="' + Number(p.lon).toFixed(7) + '">');
      if (p.name) out.push('  <name>' + xmlEsc(p.name) + '</name>');
      if (p.desc) out.push('  <desc>' + xmlEsc(p.desc) + '</desc>');
      if (p.ele != null && isFinite(p.ele)) out.push('  <ele>' + Math.round(Number(p.ele) * 10) / 10 + '</ele>');
      out.push(' </wpt>');
    }
    out.push('</gpx>');
    return out.join('\n');
  }

  function exportFolder(title, items) {
    if (!items || !items.length) { toast('В папке нет точек', true); return; }
    const body = '<div class="mfield"><span>Формат</span><select id="fxFmt">' +
      '<option value="kml">KML — папка с цветами маркеров</option>' +
      '<option value="gpx">GPX — точки</option></select></div>' +
      '<div class="mfield"><span>Папка</span><div>' + escapeHTML(title) +
      ' · точек ' + items.length + '</div></div>' +
      '<div class="hint">Файл откроется и в AlpineView, и в AlpineQuest.</div>';
    const m = openModal('Экспорт папки', body, [
      {
        label: 'Сохранить…', cls: 'primary', onclick: close => {
          const fmt = el('fxFmt').value;
          close();
          const pts = folderPointsFor(items);
          if (!pts.length) { toast('В папке нет точек', true); return; }
          const text = fmt === 'gpx' ? buildFolderGPX(title, pts) : buildFolderKML(title, pts);
          saveToDisk(safeName(title) + '.' + fmt, text)
            .catch(e => toast('Экспорт не удался: ' + e.message, true));
        }
      },
      { label: 'Отмена', onclick: c => c() }
    ]);
    m.show();
  }

  /* ============================ цель, измерение ============================ */
  function setTarget(p) {
    if (!p) { TARGET = null; }
    else {
      TARGET = { lat: p.lat, lon: p.lon, name: p.name || '' };
    }
    saveJSON('av.target', TARGET);
    updateHud();
    dirty = true; schedule();
  }

  function updateHud() {
    const hud = el('hud');
    if (!TARGET) {
      hud.classList.add('hidden');
      return;
    }
    hud.classList.remove('hidden');
    const dist = Geo.haversine(view.lat, view.lon, TARGET.lat, TARGET.lon);
    const az = Geo.bearing(view.lat, view.lon, TARGET.lat, TARGET.lon);
    el('hudTarget').textContent = Geo.short(TARGET.lat, TARGET.lon, ST) + (TARGET.name ? ' · ' + TARGET.name : '');
    el('hudDist').textContent = fmtDist(dist);
    el('hudAz').textContent = fmtAz(az);
    let txt = 'Цель: ' + Geo.format(TARGET.lat, TARGET.lon, ST) +
      '\nот центра: ' + fmtDist(dist) + ' · азимут ' + fmtAz(az);
    const tb = el('targetBlock');
    if (tb) tb.innerHTML = escapeHTML(txt).replace(/\n/g, '<br>');
  }

  function updateMeasure() {
    const b = el('measureBlock');
    if (!b) return;
    if (!measure || !measure.a) { b.textContent = 'ПКМ на карте → «Измерить»'; b.className = 'block muted'; return; }
    if (!measure.b) { b.textContent = 'Начало задано. Кликните вторую точку.'; b.className = 'block'; return; }
    const d = Geo.haversine(measure.a.lat, measure.a.lon, measure.b.lat, measure.b.lon);
    const az = Geo.bearing(measure.a.lat, measure.a.lon, measure.b.lat, measure.b.lon);
    b.className = 'block';
    b.innerHTML = 'Дистанция: <b>' + fmtDist(d) + '</b><br>Азимут: <b>' + fmtAz(az) + '</b><br>' +
      '<span class="muted">нажмите Esc, чтобы сбросить</span>';
  }

  /* ============================ информация об объекте ============================ */
  // папки и цвета всех копий точки (в файлах одна точка лежит по несколько раз)
  function cleanFolderName(v) {
    return String(v || '')
      .replace(/(\.(gpx|ldk|kml|kmz|csv|tsv|txt))+$/gi, '')
      .replace(/\s+/g, ' ').trim();
  }

  // перенос точки в папку файла/слоя: меняем группу в данных
  // добавить копию точки в слой (обычный или компактный cdata) — возвращает новую точку
  function addPointToLayer(dstL, coords, color, baseProps) {
    const cd = dstL.cdata;
    const nm = (baseProps && baseProps.name) || '';
    const ds = (baseProps && baseProps.desc) || '';
    const elv = (baseProps && baseProps.ele != null) ? Number(baseProps.ele) : null;
    const path = (baseProps && baseProps.path) ? baseProps.path.slice() : [];
    const col = color || dstL.color || '#e0a03a';
    if (cd) {
      if (!cd.colors) cd.colors = [];
      let k = cd.colors.findIndex(x => String(x || '').toLowerCase() === String(col).toLowerCase());
      if (k < 0) { cd.colors.push(col); k = cd.colors.length - 1; }
      if (!cd.groups) cd.groups = [];
      let gi = cd.groups.findIndex(g => (g || []).join('/') === path.join('/'));
      if (gi < 0) { cd.groups.push(path.slice()); gi = cd.groups.length - 1; }
      const n = cd.n, nn = n + 1;
      const lon = new Float64Array(nn); lon.set(cd.lon); lon[n] = coords[0];
      const lat = new Float64Array(nn); lat.set(cd.lat); lat[n] = coords[1];
      const ci = new Int32Array(nn); ci.set(cd.ci); ci[n] = k;
      const giA = new Int32Array(nn); giA.set(cd.gi); giA[n] = gi;
      cd.lon = lon; cd.lat = lat; cd.ci = ci; cd.gi = giA;
      cd.pn = cd.pn || []; cd.pd = cd.pd || [];
      cd.pn.push(nm); cd.pd.push(ds);
      if (cd.alt) {
        const alt = new Float32Array(nn); alt.set(cd.alt);
        alt[n] = (elv != null && isFinite(elv)) ? elv : NaN;
        cd.alt = alt;
      }
      cd.n = nn;
      const nf = new PointFeature(cd, n);
      dstL.features.push(nf);
      dstL.ix = null;
      saveLayerFile(dstL);
      saveLayers();
      return nf;
    }
    const nf = { kind: 'point', coords: [coords[0], coords[1]], color: col,
      props: Object.assign({}, baseProps || {}, { name: nm, desc: ds,
        path: path.slice(), folder: path[path.length - 1] || '' }) };
    dstL.features.push(nf);
    saveLayers();
    if (dstL.heavy) { try { saveLayerFile(dstL); } catch (e) {} }
    return nf;
  }

  function movePointToFolder(srcL, f, tgt) {
    if (!srcL || !f || !tgt) return false;
    const path = (tgt.path && tgt.path.length) ? tgt.path.slice() : [tgt.name].filter(Boolean);
    const same = !tgt.L || tgt.L === srcL;
    if (same && !path.length) return false;
    const dstL = tgt.L || srcL;
    const col = ptColorOf(srcL, f) || srcL.color || null;
    if (same) {
      // та же папка: меняем только путь (группу) точки
      if (!path.length) return false;
      const baseProps = Object.assign({}, f.props || {}, { path: path.slice(), folder: path[path.length - 1] });
      if (srcL.cdata && f.i != null) {
        const gs = srcL.cdata.groups || (srcL.cdata.groups = []);
        let gi = gs.findIndex(g => (g || []).join('/') === path.join('/'));
        if (gi < 0) { gs.push(path.slice()); gi = gs.length - 1; }
        srcL.cdata.gi[f.i] = gi;
        srcL.ix = null;
        saveLayerFile(srcL);
      } else {
        f.props = baseProps;
        saveLayers();
      }
      return true;
    }
    // другой слой: переносим точку в целевой слой и убираем из исходного
    if (!Array.isArray(dstL.features) && !dstL.cdata) return false;
    const baseProps = Object.assign({}, f.props || {}, {
      path: path.slice(), folder: path[path.length - 1] || ''
    });
    const oldFolder = ptUserFolder(srcL, f);
    const nf = addPointToLayer(dstL, f.coords, col, baseProps);
    if (tgt.keepUser === true) {
      // точка переехала в ту же пользовательскую папку
      if (oldFolder) { try { ptSetFolder(dstL, nf, oldFolder); } catch (e) { /* папка не задалась */ } }
    } else if (tgt.keepUser !== false) {
      // перенос на слой/папку файла: пользовательская папка не нужна, имя папки задаёт путь
      try { ptSetFolder(dstL, nf, ''); } catch (e) { /* не критично */ }
    }
    ptDelete(srcL, f);
    return true;
  }

  function ptCopyInfo(L, f) {
    const cd = L.cdata;
    const folders = [], colors = [];
    const addF = v => { const t = cleanFolderName(v); if (t && folders.indexOf(t) < 0) folders.push(t); };
    const addC = v => { if (v && colors.indexOf(v) < 0) colors.push(v); };
    if (!cd) {
      const p = f.props || {};
      addF(p.folder);
      addC(colorName(f.color || L.color));
      return { folders: folders, colors: colors };
    }
    const idx = ptIdxOf(f);
    if (idx < 0) return { folders: folders, colors: colors };
    const nm = cd.pn[idx] || '';
    const lon = cd.lon[idx], lat = cd.lat[idx];
    for (let i = 0; i < cd.n; i++) {
      if ((cd.pn[i] || '') !== nm) continue;
      if (Math.abs(cd.lon[i] - lon) > 1e-7 || Math.abs(cd.lat[i] - lat) > 1e-7) continue;
      const path = cd.groups[cd.gi[i]] || [];
      const last = path[path.length - 1] || '';
      addF(last);
      addC(folderColorWord([PT_RNAME[cleanFolderName(last)] || '', last].concat(path)) ||
        colorName(cd.colors[cd.ci[i]] || L.color));
    }
    if (!folders.length) addF((f.props && f.props.folder) || 'Без папки');
    if (!colors.length) addC(colorName(L.color));
    return { folders: folders, colors: colors };
  }

  function renameFeature(L, f, name) {
    const clean = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
    if (!clean) return;
    if (f instanceof PointFeature) {
      f.c.pn[f.i] = clean;
    } else {
      f.props = Object.assign({}, f.props, { name: clean });
    }
    touchLayer(L);
    saveLayers();
    if (L.heavy) saveLayerFile(L);
    refreshPoints(); refreshLayers(); dirty = true; schedule();
  }

  function showFeature(f, L) {
    if (!f || !f.coords || f.coords.length < 2) return;
    const isLine = (f.kind === 'line' || f.kind === 'area');
    let lat, lon;
    if (isLine) {
      const c0 = f.coords[0] || [0, 0];
      lat = Number(c0[1]); lon = Number(c0[0]);
    } else {
      lat = Number(f.coords[1]); lon = Number(f.coords[0]);
    }
    if (!isFinite(lat) || !isFinite(lon)) return;
    const p = f.props || {};
    const rows = [];
    rows.push('<div class="mfield"><span>Координаты</span><div class="coords">' + escapeHTML(Geo.formatXY(lat, lon, ST)) + '</div></div>');
    if ((f.kind === 'line' || f.kind === 'area') && f.coords.length > 1) {
      const len = lineLengthM(f);
      rows.push('<div class="mfield"><span>Длина</span><div>' + fmtDist(len) + ', точек: ' + f.coords.length + '</div></div>');
      rows.push('<div class="mfield"><span>Тип</span><div>' + escapeHTML(lineTypeWord(f)) + '</div></div>');
      const vn = lineNames(f);
      const named = vn.map((nm, i) => nm ? (i + 1) + '. ' + nm : '').filter(Boolean);
      if (named.length) {
        rows.push('<div class="mfield"><span>Точки с названиями</span><div>' +
          escapeHTML(named.slice(0, 20).join(', ')) + (named.length > 20 ? '…' : '') + '</div></div>');
      }
    }
    if (p.ele != null && p.ele !== '') rows.push('<div class="mfield"><span>Высота</span><div>' + p.ele + ' м</div></div>');
    if (p.time) rows.push('<div class="mfield"><span>Время</span><div>' + escapeHTML(p.time) + '</div></div>');
    if (p.desc) rows.push('<div class="mfield"><span>Описание</span><div>' + escapeHTML(p.desc) + '</div></div>');
    const copies = ptCopyInfo(L, f);
    if (copies.folders.length) {
      rows.push('<div class="mfield"><span>Папка</span><div>' + escapeHTML(copies.folders.join(', ')) + '</div></div>');
    }
    if (copies.colors.length > 1) {
      rows.push('<div class="mfield"><span>Цвет в файлах</span><div>' + escapeHTML(copies.colors.join(', ')) + '</div></div>');
    }

    const btns = [
      {
        label: 'Название', onclick: close => {
          close();
          inputDialog('Название точки', p.name || '', v => {
            renameFeature(L, f, v);
            toast('Название сохранено');
          });
        }
      },
      {
        label: 'Цвет', onclick: close => {
          close();
          pickColor('Цвет объекта', ptColorOf(L, f), c => {
            if (!c) { toast('Цвет не выбран'); return; }
            const idx = ptIdxOf(f);
            if (idx == null || idx < 0) { f.color = c; saveLayers(); }
            else ptSetColor(L, f, idx, c);
            refreshLayers(); refreshPoints(); dirty = true; schedule();
            toast('Цвет изменён: ' + c);
          });
        }
      }];
    if (f.kind === 'line' || f.kind === 'area') {
      btns.push({
        label: 'Править', cls: 'primary', onclick: close => {
          close();
          startLineEdit(L, f);
        }
      });
      btns.push({
        label: 'Толщина', onclick: close => {
          const seq = [null, 1.5, 2.5, 4, 6, 9];
          const cur = f.width || null;
          const i = seq.findIndex(v => (v || null) === cur);
          const next = seq[(i + 1) % seq.length] || null;
          f.width = next;
          saveLayers(); dirty = true; schedule();
          close();
          toast('Толщина линии: ' + (next ? next + ' px' : 'как в настройках'));
        }
      });
    }
    btns.push(
      {
        label: 'Цель', onclick: close => { setTarget({ lat: lat, lon: lon, name: p.name }); close(); }
      },
      {
        label: 'Показать', onclick: close => { centerOn(lat, lon); close(); }
      },
      {
        label: 'Удалить', cls: 'danger', onclick: close => {
          if (f.kind === 'point') {
            if (!confirm('Удалить точку «' + ((p.name) || 'точка') + '»?')) return;
            ptDelete(L, f);
            selected = null;
            refreshPoints(); refreshLayers(); dirty = true; schedule(); close();
            return;
          }
          L.features = L.features.filter(x => x !== f);
          touchLayer(L);
          selected = null; refreshLayers(); saveLayers(); dirty = true; schedule(); close();
        }
      },
      { label: 'Закрыть', cls: 'primary', onclick: close => close() }
    );
    const title = p.name || ((f.kind === 'line' || f.kind === 'area') ? lineTypeWord(f) : 'Точка');
    const m = openModal(title, rows.join(''), btns, {
      dock: 'right',
      onClose: () => { selected = null; dirty = true; schedule(); }
    });
    m.show();
  }

  /* ============================ диалоги ============================ */
  function openModal(title, bodyHtml, buttons, opts) {
    el('modalTitle').textContent = title;
    el('modalBody').innerHTML = bodyHtml;
    const foot = el('modalFoot');
    foot.innerHTML = '';
    const root = el('modalRoot');
    const dock = (opts && opts.dock) || '';
    const onClose = (opts && opts.onClose) || null;
    root.classList.toggle('dock-right', dock === 'right');
    let closed = false;
    const close = () => {
      root.classList.add('hidden');
      root.classList.remove('dock-right');
      if (closed) return;
      closed = true;
      if (onClose) onClose();
    };
    for (const b of buttons || []) {
      const btn = document.createElement('button');
      btn.textContent = b.label;
      if (b.cls) btn.className = b.cls;
      btn.onclick = () => b.onclick ? b.onclick(close, el('modalBody')) : close();
      foot.appendChild(btn);
    }
    el('modalX').onclick = close;
    root.querySelector('.modal-back').onclick = close;
    // Enter подтверждает действие: нажимает основную (primary) кнопку диалога
    root.onkeydown = e => {
      if (e.key !== 'Enter') return;
      const t = e.target;
      if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
      e.preventDefault();
      const primary = foot.querySelector('button.primary') || foot.querySelector('button');
      if (primary) primary.click();
    };
    return {
      show() { root.classList.remove('hidden'); },
      close: close,
      body: () => el('modalBody')
    };
  }

  const PALETTE = ['#e0a03a', '#d4604a', '#8fd14f', '#5aa9e6', '#b07de0',
    '#4fb99f', '#e6c85a', '#62d0c4', '#e07ba8', '#ffffff', '#b9c6cc'];

  function colorSwatches(current) {
    return '<div class="swatches">' + PALETTE.map(c =>
      '<button class="swatch' + (c === current ? ' on' : '') + '" data-c="' + c +
      '" style="background:' + c + '" title="' + c + '"></button>').join('') + '</div>';
  }

  function pickColor(title, current, onPick, resetLabel) {
    const body = colorSwatches(current) +
      '<div class="mfield"><span>Свой цвет</span><input type="color" id="cdCustom" value="' +
      (current || '#e0a03a') + '"></div>' +
      (resetLabel ? '<div class="mfield"><span></span><button class="mini wide" id="cdReset">' +
        resetLabel + '</button></div>' : '');
    const m = openModal(title, body, [{ label: 'Закрыть', cls: 'primary', onclick: c => c() }]);
    m.show();
    const b = el('modalBody');
    b.querySelectorAll('.swatch').forEach(s => {
      s.onclick = () => { onPick(s.dataset.c); m.close(); };
    });
    const custom = b.querySelector('#cdCustom');
    if (custom) custom.oninput = () => onPick(custom.value);
    const reset = b.querySelector('#cdReset');
    if (reset) reset.onclick = () => { onPick(null); m.close(); };
  }

  // все папки, куда можно положить точку
  function allFolderNames() {
    const set = new Set(PT_FOLDERS);
    for (const L of LAYERS) {
      const cd = L.cdata;
      if (cd) {
        for (const path of (cd.groups || [])) {
          const t = path && path[path.length - 1];
          const name = cleanFolderName(t);
          if (name) set.add(name);
        }
      } else {
        for (const f of (L.features || [])) {
          const p = f.props && f.props.path;
          const t = p && p.length ? p[p.length - 1] : '';
          const name = cleanFolderName(t);
          if (name) set.add(name);
        }
      }
    }
    return [...set].filter(Boolean).sort(nameCmp);
  }

  // цвет папки: по точке из этой папки или по названию цвета
  function folderHex(name) {
    const want = String(name || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!want) return '';
    for (const L of LAYERS) {
      const cd = L.cdata;
      if (cd) {
        const gs = cd.groups || [];
        for (let g = 0; g < gs.length; g++) {
          const path = gs[g] || [];
          const t = cleanFolderName(path[path.length - 1]);
          if (!t || t.toLowerCase() !== want) continue;
          for (let i = 0; i < cd.n; i++) {
            if (cd.gi[i] === g) return cd.colors[cd.ci[i]] || L.color;
          }
        }
      } else {
        for (const f of (L.features || [])) {
          const path = f.props && f.props.path;
          const t = path && path.length ? cleanFolderName(path[path.length - 1]) : '';
          if (t && t.toLowerCase() === want) return f.color || L.color;
        }
      }
    }
    const c = COLOR_TABLE.find(x => x.name === name);
    if (c) return rgbHex(c.rgb);
    return '';
  }

  function openPointDialog(p) {
    p = p || { lat: view.lat, lon: view.lon };
    const cs = ST.cs;
    let fields = '';
    if (cs === 'wgs84') {
      fields = '<div class="mfield"><span>Широта</span><input id="pfLat" value="' + p.lat.toFixed(7) + '"></div>' +
        '<div class="mfield"><span>Долгота</span><input id="pfLon" value="' + p.lon.toFixed(7) + '"></div>';
    } else if (cs === 'utm') {
      const u = Geo.utmForward(p.lat, p.lon, ST.zoneMode === 'manual' ? ST.zone : null);
      fields = '<div class="mfield"><span>Зона UTM</span><input id="pfZone" value="' + u.zone + '"></div>' +
        '<div class="mfield"><span>E (восток)</span><input id="pfE" value="' + Math.round(u.E) + '"></div>' +
        '<div class="mfield"><span>N (север)</span><input id="pfN" value="' + Math.round(u.N) + '"></div>';
    } else if (cs === 'msk') {
      const m2 = Geo.mskForward(p.lat, p.lon, ST.msk);
      fields = '<div class="mfield"><span>X (север)</span><input id="pfX" value="' + Math.round(m2.X) + '"></div>' +
        '<div class="mfield"><span>Y (восток)</span><input id="pfY" value="' + Math.round(m2.Y) + '"></div>';
    } else {
      const s = Geo.sk42Forward(p.lat, p.lon, ST.zoneMode === 'manual' ? ST.zone : null, ST.sk42);
      fields = '<div class="mfield"><span>X (север)</span><input id="pfX" value="' + s.X.toFixed(1) + '"></div>' +
        '<div class="mfield"><span>Y (восток)</span><input id="pfY" value="' + s.Y.toFixed(1) + '"></div>';
    }
    const folderList = allFolderNames();
    const folderOpts = '<option value="">Без папки</option>' +
      folderList.map(n => '<option value="' + escapeHTML(n) + '">' + escapeHTML(n) + '</option>').join('') +
      '<option value="__new__">— новая папка…</option>';
    const body = fields +
      '<div class="mfield"><span>Папка</span><select id="pfFolder">' + folderOpts + '</select></div>' +
      '<div class="mfield hidden" id="pfNewRow"><span>Новая папка</span><input id="pfNewFolder" placeholder="название папки"></div>' +
      '<div class="mfield"><span>Название</span><input id="pfName" value=""></div>' +
      '<div class="mfield"><span>Описание</span><textarea id="pfDesc"></textarea></div>' +
      '<div class="mfield"><span>Высота, м</span><input id="pfEle"></div>' +
      '<div class="mfield"><span>Цвет</span><input id="pfColor" type="color" value="' +
        (ST.markColor || '#e0a03a') + '"></div>';

    const m = openModal('Новая точка', body, [
      {
        label: 'Создать', cls: 'primary', onclick: (close) => {
          const b = el('modalBody');
          const vals = {
            lat: b.querySelector('#pfLat') ? b.querySelector('#pfLat').value : null,
            lon: b.querySelector('#pfLon') ? b.querySelector('#pfLon').value : null,
            zone: b.querySelector('#pfZone') ? b.querySelector('#pfZone').value : null,
            e: b.querySelector('#pfE') ? b.querySelector('#pfE').value : null,
            n: b.querySelector('#pfN') ? b.querySelector('#pfN').value : null,
            x: b.querySelector('#pfX') ? b.querySelector('#pfX').value : null,
            y: b.querySelector('#pfY') ? b.querySelector('#pfY').value : null
          };
          const res = Geo.fromParts(vals, ST);
          if (!res) { toast('Не удалось разобрать координаты', true); return; }
          const name = b.querySelector('#pfName').value.trim();
          const desc = b.querySelector('#pfDesc').value.trim();
          const ele = parseFloat(b.querySelector('#pfEle').value);
          const color = b.querySelector('#pfColor').value || ST.markColor || null;
          let folder = b.querySelector('#pfFolder').value;
          if (folder === '__new__') {
            folder = b.querySelector('#pfNewFolder').value.replace(/\s+/g, ' ').trim();
          }
          const L = USER();
          const f = {
            kind: 'point', coords: [res.lon, res.lat],
            color: color,
            props: { name: name, desc: desc, ele: isNaN(ele) ? null : ele, time: new Date().toISOString() }
          };
          if (folder) {
            f.props.path = [folder];
            f.props.folder = folder;
          }
          L.features.push(f);
          touchLayer(L);
          selected = f;
          saveLayers(); refreshLayers(); refreshPoints(); dirty = true; schedule();
          toast('Точка добавлена: ' + Geo.short(res.lat, res.lon, ST));
          close();
        }
      },
      { label: 'Отмена', onclick: close => close() }
    ]);
    m.show();
    const eleField = el('modalBody').querySelector('#pfEle');
    if (eleField) prefillElevation(p.lat, p.lon, eleField);
    const sel = el('pfFolder');
    if (sel) sel.onchange = () => {
      const isNew = sel.value === '__new__';
      const row = el('pfNewRow');
      if (row) row.classList.toggle('hidden', !isNew);
      if (isNew) { const inp = el('pfNewFolder'); if (inp) inp.focus(); return; }
      // цвет новой точки — как у выбранной папки
      const hex = folderHex(sel.value);
      if (hex) el('pfColor').value = hex;
    };
  }

  function prefillElevation(lat, lon, field) {
    const key = lat.toFixed(4) + ',' + lon.toFixed(4);
    if (elevCache.has(key) && elevCache.get(key) != null) {
      field.value = Math.round(elevCache.get(key));
      return;
    }
    fetch('/api/elev?lat=' + lat.toFixed(5) + '&lon=' + lon.toFixed(5))
      .then(r => r.json())
      .then(js => {
        if (js && typeof js.ele === 'number') {
          elevCache.set(key, js.ele);
          if (!field.value) field.value = Math.round(js.ele);
        }
      })
      .catch(() => {});
  }

  /* ============================ импорт ============================ */
  // компактная выдача сервера для больших файлов -> обычные объекты
  // компактное хранение больших слоёв: координаты в типизированных массивах,
  // объект на точку — только индекс, поэтому 112 тыс. точек стоят единицы мегабайт
  function makeCompact(j) {
    const pt = j.pt || [], pn = j.pn || [], pd = j.pd || [], pe = j.pe || null;
    const groups = j.groups || [], colors = j.colors || [];
    const n = Math.floor(pt.length / 5);
    const lon = new Float64Array(n), lat = new Float64Array(n);
    const ci = new Int32Array(n), gi = new Int32Array(n);
    let alt = null;
    if (pe && pe.length) {
      alt = new Float32Array(n);
      for (let i = 0; i < n; i++) alt[i] = (pe[i] == null ? NaN : pe[i]);
    }
    for (let i = 0, k = 0; i < pt.length; i += 5, k++) {
      lon[k] = pt[i]; lat[k] = pt[i + 1]; ci[k] = pt[i + 2]; gi[k] = pt[i + 3];
    }
    return { n: n, lon: lon, lat: lat, ci: ci, gi: gi, pn: pn, pd: pd, groups: groups,
      colors: colors, lines: j.ln || [], alt: alt };
  }

  class PointFeature {
    constructor(c, i) { this.c = c; this.i = i; this.kind = 'point'; }
    get coords() { return [this.c.lon[this.i], this.c.lat[this.i]]; }
    get color() { const k = this.c.ci[this.i]; return k >= 0 ? this.c.colors[k] : ''; }
    get props() {
      const g = this.c.groups[this.c.gi[this.i]] || [];
      const pr = { name: this.c.pn[this.i] || '', desc: this.c.pd[this.i] || '',
        folder: g[g.length - 1] || '', path: g };
      const a = this.c.alt;
      if (a) {
        const v = a[this.i];
        if (isFinite(v)) pr.ele = v;
      }
      return pr;
    }
  }

  function expandCompact(j) {
    const c = makeCompact(j);
    const out = new Array(c.n);
    for (let i = 0; i < c.n; i++) out[i] = new PointFeature(c, i);
    const groups = c.groups;
    for (const ln of c.lines) {
      const path = groups[ln[1]] || [];
      const pr = { name: ln[4] || '', folder: path[path.length - 1] || '', path: path, track: ln[0] !== 'a', route: !!ln[5] };
      if (Array.isArray(ln[7]) && hasLineNames(ln[7])) pr.vnames = ln[7].map(s => String(s == null ? '' : s));
      if (ln[0] === 'a') {
        pr.closed = true;
        if (ln.length > 8 && ln[8]) pr.fillColor = String(ln[8]);
        if (ln.length > 9 && ln[9] != null && isFinite(Number(ln[9]))) pr.fillOpacity = Math.max(0, Math.min(1, Number(ln[9])));
      }
      if (ln.length > 10 && ln[10]) pr.showDist = true;
      out.push({
        kind: ln[0] === 'a' ? 'area' : 'line', coords: ln[6] || [],
        color: ln[2] >= 0 ? c.colors[ln[2]] : '', width: ln[3] || 0,
        props: pr
      });
    }
    out.cdata = c;
    return out;
  }

  async function importFiles(files) {
    if (!files || !files.length) return;
    const list = Array.prototype.filter.call(files, f => {
      if (/\.mbtiles$/i.test(f.name)) {
        toast(f.name + ': карты MBTiles добавляются кнопкой «Импортировать»');
        return false;
      }
      return true;
    });
    if (!list.length) return;
    const prog = progressDialog(list.length > 1 ? 'Импорт файлов (' + list.length + ')' : 'Импорт файла');
    let added = 0;
    try {
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        const base = 100 * i / list.length, step = 100 / list.length;
        try {
          prog.set(base + step * 0.02, 'Чтение: ' + f.name);
          const bytes = await readBlobWithProgress(f, (l, t) => prog.set(
            base + step * (0.02 + 0.38 * (t ? l / t : 0)),
            'Чтение файла · ' + fmtMB(l) + ' из ' + fmtMB(t || f.size)));
          const j = await postWithProgress('/api/importraw', new Blob([bytes]),
            (l, t) => prog.set(base + step * (0.4 + 0.45 * (t ? l / t : 0)),
              'Передача файла · ' + fmtMB(l) + ' из ' + fmtMB(t || bytes.length)),
            { 'X-File-Name': encodeURIComponent(f.name) });
          if (j.error) throw new Error(j.error);
          const features = j.compact ? expandCompact(j) : (j.features || []);
          if (!features.length) throw new Error('объектов не найдено');
          for (const ft of features) {
            if (ft.kind === 'line') ft.props = Object.assign({ track: true }, ft.props);
          }
          prog.set(base + step * 0.9, 'Слой · объектов ' + features.length);
          const heavy = (j.compact || features.length > 4000) ? features.length : 0;
          const L = addLayer(f.name.replace(/\.[^.]+$/, ''), features, j.format, heavy);
          if (heavy) L.compact = 1;
          if (!added) fitBounds(L.cdata || allCoords(L));
          added++;
          prog.set(base + step, f.name + ': ' + j.format + ', точек ' + j.points + ', линий ' + j.lines + (j.duplicates ? ', убрано дубликатов ' + j.duplicates : ''));
          toast(f.name + ': ' + j.format + ', точек ' + j.points + ', линий ' + j.lines + (j.duplicates ? ', убрано дубликатов ' + j.duplicates : ''));
        } catch (e) {
          toast(f.name + ': ' + e.message, true);
        }
      }
    } finally {
      if (added) { refreshLayers(); dirty = true; schedule(); }
      setTimeout(() => prog.close(), 400);
    }
  }

  // большой файл не гоняем через браузер: сервер читает его прямо с диска
  function importByPath() {
    const body = '<div class="mfield"><span>Путь к файлу</span>' +
      '<input id="ipPath" class="wide" placeholder="C:\\Точки\\точки все.kml"></div>' +
      '<div class="hint">GPX, KML, KMZ, CSV, LDK, RTE. Файл читается программой напрямую — размер не важен.</div>';
    const m = openModal('Импорт файла по пути', body, [
      { label: 'Отмена', onclick: c => c() },
      { label: 'Импортировать', cls: 'primary', onclick: c => { const p = el('ipPath').value.trim(); if (!p) return; c(); runImportPath(p); } }
    ]);
    m.show();
    const inp = el('ipPath');
    if (inp) { inp.focus(); inp.onkeydown = e => { if (e.key === 'Enter') { const p = inp.value.trim(); if (p) { m.close(); runImportPath(p); } } }; }
  }

  async function runImportPath(p) {
    const t0 = performance.now();
    const name = p.split(/[\\/]/).pop() || p;
    const prog = progressDialog('Импорт файла');
    try {
      prog.set(1, 'Чтение: ' + name);
      const bytes = await readFileFromDisk(p, (l, t) => {
        prog.set(1 + 33 * (t ? l / t : 0),
          'Чтение файла · ' + fmtMB(l) + (t ? ' из ' + fmtMB(t) : ''));
      });
      prog.set(36, 'Передача и разбор · ' + fmtMB(bytes.length));
      const j = await postWithProgress('/api/importraw', new Blob([bytes]),
        (l, t) => prog.set(36 + 44 * (t ? l / t : 0),
          'Передача файла · ' + fmtMB(l) + ' из ' + fmtMB(t || bytes.length)),
        { 'X-File-Name': encodeURIComponent(name) });
      if (j.error) throw new Error(j.error);
      prog.set(82, 'Файл разобран · ' + fmtMB(j.bytes || bytes.length));
      const features = j.compact ? expandCompact(j) : (j.features || []);
      if (!features.length) throw new Error('объектов не найдено');
      for (const ft of features) {
        if (ft.kind === 'line') ft.props = Object.assign({ track: true }, ft.props);
      }
      prog.set(90, 'Слой · объектов ' + features.length);
      const heavy = (j.compact || features.length > 4000) ? features.length : 0;
      const L = addLayer(name.replace(/\.[^.]+$/, ''), features, j.format, heavy);
      if (heavy) L.compact = 1;
      fitBounds(L.cdata || allCoords(L));
      refreshLayers(); dirty = true; schedule();
      prog.set(100, j.format + ' · точек ' + j.points + ', линий ' + j.lines);
      setTimeout(() => prog.close(), 400);
      toast(j.format + ': точек ' + j.points + ', линий ' + j.lines +
        (j.duplicates ? ', убрано дубликатов ' + j.duplicates : '') +
        ' за ' + ((performance.now() - t0) / 1000).toFixed(1) + ' с');
    } catch (e) {
      prog.close();
      toast('Импорт не удался: ' + e.message, true);
    }
  }

  function bytesToB64(bytes) {
    let s = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(s);
  }

  /* ============================ экспорт ============================ */
  function eachPointOf(L, cb) {
    const cd = L.cdata;
    if (cd) {
      const gs = cd.groups || [], cols = cd.colors || [], gi = cd.gi || [], ci = cd.ci || [];
      for (let i = 0; i < cd.n; i++) {
        if (ptIsDeleted(L, { i: i, _idx: i })) continue;
        const uf = ptUserFolder(L, { i: i, _idx: i });
        cb({
          name: cd.pn[i] || '', desc: cd.pd[i] || '',
          lon: cd.lon[i], lat: cd.lat[i],
          ele: cd.alt ? cd.alt[i] : null,
          path: uf ? [uf] : (gs[gi[i]] || []),
          color: cols[ci[i]] || ''
        });
      }
      return;
    }
    for (const f of L.features) {
      if (f.kind !== 'point' || !f.coords || f.coords.length < 2) continue;
      if (ptIsDeleted(L, f)) continue;
      const p = f.props || {};
      cb({
        name: p.name || '', desc: p.desc || '', lon: f.coords[0], lat: f.coords[1], ele: p.ele,
        path: p.path || [], color: p.color || f.color || ''
      });
    }
  }

  function exportDialog() {
    const layerChecks = LAYERS.map((L, i) =>
      '<label class="check"><input type="checkbox" class="exLayer" value="' + i + '" checked> ' +
      escapeHTML(L.name) + ' <span class="sub">' +
      escapeHTML(String(L.cdata ? L.cdata.n : L.features.length)) + '</span></label>').join('');

    const body =
      '<div class="mfield"><span>Формат</span>' +
      '<select id="exFmt">' +
      '<option value="kml">KML — папки и цвета (AlpineQuest, AlpineView)</option>' +
      '<option value="gpx">GPX — точки и треки, без папок</option>' +
      '</select></div>' +
      '<div class="mfield"><span>Что сохранять</span>' +
      '<select id="exScope">' +
      '<option value="all">Всё одним файлом — все слои, точки и треки</option>' +
      '<option value="pts">Только точки одним файлом</option>' +
      '<option value="choose">Выбранные слои одним файлом</option>' +
      '<option value="layer">Каждый слой — отдельным файлом</option>' +
      '</select></div>' +
      '<div id="exLayers" class="mfield hidden"><span>Слои</span>' + layerChecks + '</div>' +
      '<div class="hint">Куда сохранять — обычное окно Windows «Сохранить как». ' +
      'Изменения в списке точек (переименование, скрытие, удаление) хранятся в программе и ' +
      'в исходный LDK-файл не записываются: чтобы перенести правки в AlpineQuest, ' +
      'сохраните файл и откройте его там.</div>';

    const layersFor = scope => {
      if (scope === 'visible') return LAYERS.filter(l => l.visible !== false);
      if (scope === 'choose') {
        const want = [];
        document.querySelectorAll('.exLayer').forEach(cb => {
          if (cb.checked) want.push(parseInt(cb.value, 10));
        });
        return want.map(i => LAYERS[i]).filter(Boolean);
      }
      return LAYERS;
    };
    const ext = () => el('exFmt').value;
    const build = (layers, pointsOnly) => {
      const fmt = ext();
      return fmt === 'gpx' ? buildGPX(layers, pointsOnly) : buildKML(layers, pointsOnly);
    };

    const oneFile = async scope => {
      const fmt = ext();
      const layers = layersFor(scope);
      if (!layers.length) { toast('Нечего сохранять: не выбрано ни одного слоя', true); return false; }
      return saveToDisk('alpineview-' + stamp() + '.' + fmt, build(layers, scope === 'pts'));
    };

    const eachLayer = async () => {
      const fmt = ext();
      const layers = layersFor('all').filter(L => L);
      if (!layers.length) { toast('Слоёв нет', true); return false; }
      const first = safeName(layers[0].name || 'layer') + '.' + fmt;
      const path = await askSavePath(first);
      if (!path) return false;
      const dir = path.replace(/[\\/][^\\/]*$/, '');
      let ok = 0, fail = 0;
      for (const L of layers) {
        const nm = safeName(L.name || 'layer');
        try {
          await writeFile(dir + '\\' + nm + '.' + fmt, build([L], false));
          ok++;
        } catch (e) { fail++; }
      }
      toast('Сохранено файлов: ' + ok + (fail ? ', ошибок: ' + fail : '') + ' → ' + dir);
      return ok > 0;
    };

    openModal('Экспорт', body, [
      {
        label: 'Сохранить…', cls: 'primary', onclick: close => {
          const scope = el('exScope').value;
          close();
          const job = scope === 'layer' ? eachLayer() : oneFile(scope);
          job.catch(e => toast('Экспорт не удался: ' + e.message, true));
        }
      },
      { label: 'Отмена', onclick: close => close() }
    ]).show();
    const sel = el('exScope'), box = el('exLayers');
    if (sel && box) {
      const sync = () => box.classList.toggle('hidden', sel.value !== 'choose');
      sel.onchange = sync;
      sync();
    }
  }

  function safeName(s) {
    return String(s).replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80) || 'layer';
  }

  function stamp() {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }

  function xmlEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
  }

  function buildGPX(layers, pointsOnly) {
    const out = ['<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="AlpineView" xmlns="http://www.topografix.com/GPX/1/1">'];
    for (const L of layers) {
      eachPointOf(L, p => {
        out.push(' <wpt lat="' + Number(p.lat).toFixed(7) + '" lon="' + Number(p.lon).toFixed(7) + '">');
        if (p.name) out.push('  <name>' + xmlEsc(p.name) + '</name>');
        if (p.desc) out.push('  <desc>' + xmlEsc(p.desc) + '</desc>');
        if (p.ele != null && p.ele !== '' && isFinite(p.ele)) out.push('  <ele>' + p.ele + '</ele>');
        out.push(' </wpt>');
      });
      if (pointsOnly) continue;
      for (const f of L.features) {
        if ((f.kind !== 'line' && f.kind !== 'area') || !f.coords || f.coords.length < 2) continue;
        const p = f.props || {};
        out.push(' <trk><name>' + xmlEsc(p.name || L.name) + '</name><trkseg>');
        for (const c of f.coords) out.push('  <trkpt lat="' + Number(c[1]).toFixed(7) + '" lon="' + Number(c[0]).toFixed(7) + '"/>');
        if (f.kind === 'area') {
          const c0 = f.coords[0];
          out.push('  <trkpt lat="' + Number(c0[1]).toFixed(7) + '" lon="' + Number(c0[0]).toFixed(7) + '"/>');
        }
        out.push(' </trkseg></trk>');
      }
    }
    out.push('</gpx>');
    return out.join('\n');
  }

  function kmlColor(hex) {
    const h = String(hex || '').replace('#', '').trim();
    if (h.length !== 6) return null;
    return ('ff' + h.slice(4, 6) + h.slice(2, 4) + h.slice(0, 2)).toLowerCase();
  }

  // KML с вложенными папками и цветами маркеров: AlpineQuest показывает то же дерево
  function buildKML(layers, pointsOnly) {
    const out = ['<?xml version="1.0" encoding="UTF-8"?>',
      '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>'];
    const styles = new Map();
    const sty = [];
    const styleFor = hex => {
      const c = kmlColor(hex);
      if (!c) return '';
      if (!styles.has(c)) {
        const id = 'c' + styles.size;
        styles.set(c, id);
        sty.push('<Style id="' + id + '"><IconStyle><color>' + c + '</color><scale>1</scale></IconStyle></Style>');
      }
      return '#' + styles.get(c);
    };

    for (const L of layers) {
      out.push('<Folder><name>' + xmlEsc(L.name) + '</name>');
      const tree = { kids: new Map(), pts: [] };
      const nodeFor = path => {
        let node = tree;
        for (const seg of path) {
          const nm = String(seg || '').trim() || 'Без папки';
          if (!node.kids.has(nm)) node.kids.set(nm, { kids: new Map(), pts: [] });
          node = node.kids.get(nm);
        }
        return node;
      };
      eachPointOf(L, p => { nodeFor(p.path || []).pts.push(p); });

      const emit = (node, ind) => {
        const pad = ' '.repeat(ind);
        for (const [nm, kid] of node.kids) {
          out.push(pad + '<Folder><name>' + xmlEsc(PT_RNAME[nm] || nm) + '</name>');
          emit(kid, ind + 2);
          out.push(pad + '</Folder>');
        }
        for (const p of node.pts) {
          out.push(pad + '<Placemark>');
          out.push(pad + '  <name>' + xmlEsc(p.name || '') + '</name>');
          const st = styleFor(p.color);
          if (st) out.push(pad + '  <styleUrl>' + st + '</styleUrl>');
          if (p.desc) out.push(pad + '  <description>' + xmlEsc(p.desc) + '</description>');
          const alt = (p.ele != null && p.ele !== '' && isFinite(p.ele)) ? (Math.round(Number(p.ele) * 10) / 10) : 0;
          out.push(pad + '  <Point><coordinates>' +
            Number(p.lon).toFixed(7) + ',' + Number(p.lat).toFixed(7) + ',' + alt +
            '</coordinates></Point>');
          out.push(pad + '</Placemark>');
        }
      };
      emit(tree, 2);

      if (!pointsOnly) for (const f of L.features) {
        if (f.kind === 'point' || !f.coords || f.coords.length < 2) continue;
        const p = f.props || {};
        out.push('  <Placemark><name>' + xmlEsc(p.name || L.name) + '</name>');
        const st = styleFor(p.color || f.color || '');
        if (st) out.push('    <styleUrl>' + st + '</styleUrl>');
        if (f.kind === 'area') {
          const ring = f.coords.slice();
          const c0 = ring[0];
          if (c0) ring.push([c0[0], c0[1]]);
          out.push('    <Polygon><outerBoundaryIs><LinearRing><coordinates>' +
            ring.map(c => Number(c[0]).toFixed(7) + ',' + Number(c[1]).toFixed(7) + ',0').join(' ') +
            '</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>');
        } else {
          out.push('    <LineString><tessellate>1</tessellate><coordinates>' +
            f.coords.map(c => Number(c[0]).toFixed(7) + ',' + Number(c[1]).toFixed(7) + ',0').join(' ') +
            '</coordinates></LineString></Placemark>');
        }
      }
      out.push('</Folder>');
    }
    out.push('</Document></kml>');
    if (sty.length) out.splice(2, 0, ...sty);
    return out.join('\n');
  }
  function download(name, text) {
    const blob = new Blob([text], { type: 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  // системное окно «Сохранить как» (то же, что при импорте)
  async function askSavePath(name) {
    try {
      const r = await fetch('/api/savedialog', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name })
      });
      const j = await r.json();
      if (j.error) { toast('Окно сохранения недоступно: ' + j.error, true); return null; }
      if (!j.path) return null;            // отменили
      return j.path;
    } catch (e) {
      toast('Окно сохранения недоступно: ' + e.message, true);
      return null;
    }
  }

  async function writeFile(path, text) {
    const r = await fetch('/api/save', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: path, text: text })
    });
    const j = await r.json();
    if (j.error) throw new Error(j.error);
    return j;
  }

  // сохранение одного файла: спросили путь — записали
  async function saveToDisk(name, text) {
    const path = await askSavePath(name);
    if (!path) return false;
    try {
      const j = await writeFile(path, text);
      toast('Сохранено: ' + j.path + ' (' + Math.round(j.bytes / 1024) + ' КБ)');
      return true;
    } catch (e) {
      toast('Не удалось записать файл: ' + e.message, true);
      return false;
    }
  }

  /* ============================ оффлайн ============================ */
  function offlineDialog() {
    const bbox = currentBBox();
    const zmin = Math.max(1, Math.floor(view.zoom));
    const zmax = Math.min(maxZoom(), zmin + 3);
    const body = '<div class="hint">Область — текущий вид карты. Тайлы сохраняются на диск и работают без интернета.</div>' +
      '<div class="mfield"><span>Источник</span><div>' + escapeHTML(src().name) + '</div></div>' +
      '<div class="row"><label>Масштабы</label>' +
      '<input id="ofZmin" type="number" min="1" max="19" value="' + zmin + '" class="num">' +
      '<span>—</span>' +
      '<input id="ofZmax" type="number" min="1" max="19" value="' + zmax + '" class="num"></div>' +
      '<div class="mfield"><span>Оценка</span><div id="ofEst" class="muted"></div></div>' +
      '<div class="progress"><i id="ofBar"></i></div>' +
      '<div id="ofStatus" class="muted"></div>';
    const m = openModal('Сохранить участок для оффлайна', body, [
      {
        label: 'Скачать', cls: 'primary', onclick: (close, bodyEl) => {
          const z1 = parseInt(el('ofZmin').value, 10), z2 = parseInt(el('ofZmax').value, 10);
          fetch('/api/offline', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ src: src().id, zmin: Math.min(z1, z2), zmax: Math.max(z1, z2), bbox: bbox })
          }).then(r => r.json()).then(j => {
            if (j.error) toast(j.error, true);
            else pollJob();
          });
        }
      },
      { label: 'Закрыть', onclick: close => close() }
    ]);
    m.show();

    const est = () => {
      const z1 = parseInt(el('ofZmin').value, 10), z2 = parseInt(el('ofZmax').value, 10);
      let n = 0;
      for (let z = Math.min(z1, z2); z <= Math.max(z1, z2); z++) n += tileCount(bbox, z);
      el('ofEst').textContent = n.toLocaleString('ru-RU') + ' тайлов ≈ ' + Math.round(n * 16 / 1024) + ' МБ';
    };
    el('ofZmin').oninput = est; el('ofZmax').oninput = est;
    est();
  }

  function currentBBox() {
    const w = lonAt(0), e = lonAt(W), n = latAt(0), s = latAt(H);
    return [Math.min(w, e), Math.min(n, s), Math.max(w, e), Math.max(n, s)];
  }

  function tileCount(bbox, z) {
    const tx = lon => Math.floor((lon + 180) / 360 * Math.pow(2, z));
    const ty = lat => {
      const s = Math.sin(lat * D2R);
      return Math.floor((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * Math.pow(2, z));
    };
    const x0 = tx(bbox[0]), x1 = tx(bbox[2]);
    const y0 = ty(bbox[3]), y1 = ty(bbox[1]);
    return Math.max(1, Math.abs(x1 - x0) + 1) * Math.max(1, Math.abs(y1 - y0) + 1);
  }

  let jobTimer = null;
  function pollJob() {
    if (jobTimer) return;
    const tick = async () => {
      try {
        const j = await (await fetch('/api/offline')).json();
        const bar = el('ofBar'), st = el('ofStatus');
        if (bar) {
          const pct = j.total ? Math.round(j.done * 100 / j.total) : 0;
          bar.style.width = pct + '%';
          st.textContent = j.text + ' · ' + j.done + '/' + j.total + (j.failed ? ' · ошибок ' + j.failed : '');
        }
        if (!j.running) {
          jobTimer = null;
          if (j.total) toast('Оффлайн-область: ' + j.done + ' тайлов, ошибок ' + j.failed);
          return;
        }
      } catch (e) { /* сеть могла отвалиться */ }
      jobTimer = setTimeout(tick, 800);
    };
    jobTimer = setTimeout(tick, 400);
  }

  /* ============================ прогресс и передача файлов ============================ */
  function fmtMB(bytes) {
    const mb = (bytes || 0) / 1048576;
    return mb.toFixed(mb >= 10 ? 1 : 2).replace('.', ',') + ' МБ';
  }

  // окно с полосой прогресса: проценты и объём в мегабайтах
  function progressDialog(title) {
    const body = '<div class="prog">' +
      '<div class="prog-title" id="pgText">Подготовка…</div>' +
      '<div class="prog-track"><div class="prog-bar" id="pgBar"></div></div>' +
      '<div class="prog-sub" id="pgSub">0 %</div></div>';
    const m = openModal(title, body, []);
    m.show();
    const bar = el('pgBar'), txt = el('pgText'), sub = el('pgSub');
    let last = 0;
    return {
      set(pct, text) {
        const p = Math.max(0, Math.min(100, pct));
        if (p > last) { last = p; bar.style.width = p.toFixed(1) + '%'; sub.textContent = Math.round(p) + ' %'; }
        if (text) txt.textContent = text;
      },
      done() { this.set(100, 'Готово'); },
      close() { m.close(); }
    };
  }

  // отправка данных с прогрессом: onUp(отправлено, всего)
  function postWithProgress(url, blob, onUp, extraHeaders) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('POST', url, true);
      x.setRequestHeader('Content-Type', 'application/octet-stream');
      for (const k in extraHeaders || {}) x.setRequestHeader(k, extraHeaders[k]);
      if (x.upload && onUp) {
        x.upload.onprogress = e => { if (e.lengthComputable) onUp(e.loaded, e.total); };
      }
      x.onload = () => {
        let j = null;
        try { j = JSON.parse(x.responseText); } catch (e) {
          reject(new Error('ответ программы не разобран'));
          return;
        }
        resolve(j);
      };
      x.onerror = () => reject(new Error('нет связи с программой'));
      x.send(blob);
    });
  }

  // чтение файла с диска с прогрессом: onDown(получено, всего)
  function readFileFromDisk(path, onDown) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('POST', '/api/readfile', true);
      x.responseType = 'arraybuffer';
      x.setRequestHeader('Content-Type', 'application/json');
      x.onprogress = e => { if (onDown) onDown(e.loaded, e.total); };
      x.onload = () => {
        if (x.status !== 200) { reject(new Error('не удалось прочитать файл')); return; }
        resolve(new Uint8Array(x.response));
      };
      x.onerror = () => reject(new Error('нет связи с программой'));
      x.send(JSON.stringify({ path: path }));
    });
  }

  function readBlobWithProgress(file, onP) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onprogress = e => { if (onP && e.lengthComputable) onP(e.loaded, e.total); };
      fr.onload = () => resolve(new Uint8Array(fr.result));
      fr.onerror = () => reject(new Error('файл не прочитан'));
      fr.readAsArrayBuffer(file);
    });
  }

  /* ============================ проект ============================ */
  // даём браузеру перерисовать окно, иначе тяжёлый сбор выглядит как зависание
  function nextFrame() {
    // в фоновой вкладке requestAnimationFrame не приходит — подстраховываем таймером
    return new Promise(resolve => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      requestAnimationFrame(() => setTimeout(fin, 0));
      setTimeout(fin, 120);
    });
  }

  // проект собирается по слоям: прогресс виден, поток не блокируется целиком
  async function projectJSON(onP) {
    const parts = [];
    let bytes = 0;
    const push = t => { parts.push(t); bytes += t.length; };
    push('{"app":"AlpineView","version":2');
    push(',"settings":' + JSON.stringify(ST));
    push(',"maps":' + JSON.stringify(MAPS));
    push(',"target":' + JSON.stringify(TARGET));
    push(',"ref":' + JSON.stringify(REF));
    push(',"view":' + JSON.stringify(view));
    push(',"layers":[');
    for (let i = 0; i < LAYERS.length; i++) {
      const L = LAYERS[i];
      if (i) push(',');
      // тяжёлые слои пишем компактно: иначе строкификация сотен тысяч объектов
      // занимает минуты и окно прогресса выглядит зависшим
      const light = Object.assign({}, L);
      delete light.features; delete light.cdata; delete light.ix;
      if (light.hidSet instanceof Set) { light.hid = [...light.hidSet]; delete light.hidSet; }
      if (light.hgSet instanceof Set) { light.hg = [...light.hgSet]; delete light.hgSet; }
      if (L.cdata) {
        push(JSON.stringify(Object.assign(light, { compact: compactPayload(L.cdata) })));
      } else {
        push(JSON.stringify(Object.assign(light, { features: L.features || [] })));
      }
      if (onP) onP(i + 1, LAYERS.length, bytes);
      await nextFrame();
    }
    push(']}');
    return parts.join('');
  }

  function projectData() {
    return { app: 'AlpineView', version: 2, settings: ST, layers: LAYERS, maps: MAPS,
      target: TARGET, ref: REF, view: view };
  }

  async function saveProject() {
    let path = null;
    try {
      const r = await (await fetch('/api/savedialog', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'alpineview-' + stamp() + '.avp',
          title: 'Куда сохранить проект' })
      })).json();
      if (r.error) { toast('Окно сохранения не открылось: ' + r.error, true); return; }
      if (!r.path) return;
      path = r.path;
    } catch (e) {
      toast('Окно сохранения не открылось: ' + e.message, true);
      return;
    }
    const prog = progressDialog('Сохранение проекта');
    try {
      prog.set(2, 'Сбор данных проекта…');
      await nextFrame();
      const text = await projectJSON((i, n, bytes) => {
        prog.set(3 + 27 * (i / Math.max(1, n)),
          'Сбор · слой ' + i + ' из ' + n + ' · ' + fmtMB(bytes));
      });
      const size = new Blob([text]).size;
      prog.set(31, 'Запись файла · 0 МБ из ' + fmtMB(size));
      await nextFrame();
      // данные уже компактные: передаём их как есть, сервер сжимает и шифрует
      const j = await postWithProgress('/api/projsave', new Blob([text], { type: 'application/json' }),
        (l, t) => prog.set(31 + 67 * (t ? l / t : 1),
          'Запись файла · ' + fmtMB(l) + ' из ' + fmtMB(t || size)),
        { 'X-Save-Path': encodeURIComponent(path) });
      if (j.error) throw new Error(j.error);
      prog.done();
      toast('Проект сохранён: ' + fmtMB(j.bytes || blob.size) +
        ' (до сжатия ' + fmtMB(size) + ')');
      setTimeout(() => prog.close(), 400);
    } catch (e) {
      prog.close();
      toast('Проект не сохранён: ' + e.message, true);
    }
  }

  async function openProject(readyPath) {
    let path = readyPath || null;
    if (!path) {
      try {
        const r = await (await fetch('/api/pickfile', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'project' })
        })).json();
        if (r.error) { toast('Окно выбора не открылось: ' + r.error, true); return; }
        if (!r.path) return;
        path = r.path;
      } catch (e) {
        toast('Окно выбора не открылось: ' + e.message, true);
        return;
      }
    }
    const prog = progressDialog('Открытие проекта');
    try {
      prog.set(10, 'Чтение проекта · ' + path.split(/[\\/]/).pop());
      const d = await (await fetch('/api/projopen', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: path })
      })).json();
      if (d && d.error) throw new Error(d.error);
      prog.set(94, 'Применение настроек…');
      applyProject(d);
      prog.done();
      toast('Проект загружен');
      setTimeout(() => prog.close(), 400);
    } catch (e) {
      prog.close();
      toast('Не удалось прочитать проект: ' + e.message, true);
    }
  }

  function applyProject(d) {
    if (d.settings) { ST = mergeDeep(JSON.parse(JSON.stringify(DEFAULTS)), d.settings); saveJSON('av.settings', ST); syncSettingsUI(); }
    if (Array.isArray(d.layers)) {
      LAYERS = d.layers.map(L => {
        if (!L) return L;
        if (L.compact) {
          const fts = expandCompact(L.compact);
          L.features = fts;
          L.cdata = fts.cdata;
          delete L.compact;
        } else if (!Array.isArray(L.features)) L.features = [];
        return L;
      });
      saveLayers();
    }
    if (Array.isArray(d.maps)) { MAPS = d.maps; saveMaps(); }
    else if (Array.isArray(d.rasters)) {
      for (const r of d.rasters) {
        MAPS.push({ id: uid(), kind: 'image', file: r.file, name: r.name || r.file,
          bounds: r.bounds, opacity: r.opacity == null ? 1 : r.opacity,
          visible: r.visible !== false });
      }
      saveMaps();
    }
    if (d.view) { Object.assign(view, d.view); saveView(); }
    if (d.target !== undefined) { TARGET = d.target; saveJSON('av.target', TARGET); }
    if (d.ref !== undefined) { REF = d.ref; saveJSON('av.ref', REF); }
    seedMaps(); refreshLayers(); refreshMaps(); updateHud(); dirty = true; schedule();
  }

  function quitApp() {
    if (!confirm('Закрыть AlpineView? Кэш карт и настройки сохранятся.')) return;
    fetch('/api/exit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .catch(() => { }).then(() => {
        document.body.innerHTML = '<div style="display:flex;height:100vh;align-items:center;justify-content:center;font:15px \'Segoe UI\',sans-serif;color:#8a9aa3">AlpineView закрыт — окно можно закрыть.</div>';
        setTimeout(() => window.close(), 300);
      });
  }

  function bindAppMenu() {
    const panel = el('appMenuPanel');
    const btn = el('btnAppMenu');
    if (!panel || !btn) return;
    const setOpen = open => {
      panel.classList.toggle('hidden', !open);
      btn.classList.toggle('on', !!open);
    };
    btn.onclick = e => { e.stopPropagation(); hideCreateMenu(); hideHelpMenu(); syncBasemapMenu(); setOpen(panel.classList.contains('hidden')); };
    document.addEventListener('click', e => {
      if (!panel.classList.contains('hidden') && !e.target.closest('.appmenu')) setOpen(false);
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') setOpen(false); });
    el('miSave').onclick = () => { setOpen(false); saveProject(); };
    el('miOpen').onclick = () => { setOpen(false); openProject(); };
    if (el('miMapsBasemap')) el('miMapsBasemap').onclick = () => {
      setOpen(false);
      toggleBasemap();
    };
    if (el('miShortcut')) el('miShortcut').onclick = async () => {
      setOpen(false);
      try {
        const r = await (await fetch('/api/shortcut', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
        if (r.error) throw new Error(r.error);
        toast('Ярлык создан на рабочем столе');
      } catch (e) { toast('Ярлык не создан: ' + e.message, true); }
    };
    el('miQuit').onclick = () => { setOpen(false); quitApp(); };
    syncBasemapMenu();
  }

  // большие слои в localStorage не влезают — держим их на диске рядом с программой
  // список слоёв без тяжёлых массивов — для localStorage и файла состояния
  // удалённые слои запоминаем, иначе старый файл состояния возвращает их при запуске
  function deletedLayerIds() {
    try { return new Set(JSON.parse(localStorage.getItem('av.del') || '[]')); }
    catch (e) { return new Set(); }
  }

  function markLayerDeleted(id) {
    if (!id) return;
    // в localStorage может не хватать квоты: сначала кладём туда лёгкий список без удаляемого слоя
    try {
      const light = JSON.stringify(lightLayers().filter(L => L && L.id !== id));
      localStorage.setItem('av.layers', light);
    } catch (e) {
      try { localStorage.removeItem('av.layers'); } catch (e2) { /* ничего не поделать */ }
    }
    const d = deletedLayerIds();
    d.add(id);
    try { localStorage.setItem('av.del', JSON.stringify([...d])); } catch (e) { /* нет места */ }
  }

  function lightLayers() {
    for (const L of LAYERS) {
      if (L.hidSet instanceof Set) L.hid = [...L.hidSet];
      if (L.hgSet instanceof Set) L.hg = [...L.hgSet];
    }
    return LAYERS.map(L => {
      if (!L.heavy) return L;
      const c = Object.assign({}, L);
      delete c.features;
      delete c.cdata;
      delete c.ix;
      return c;
    });
  }

  function saveLayers() {
    saveJSON('av.layers', lightLayers());
  }

  // компактный слой уходит на диск массивами, а не сотней тысяч объектов
  function compactPayload(c) {
    const n = c.n, pt = new Array(n * 5);
    for (let i = 0; i < n; i++) {
      const k = i * 5;
      pt[k] = c.lon[i]; pt[k + 1] = c.lat[i]; pt[k + 2] = c.ci[i]; pt[k + 3] = c.gi[i]; pt[k + 4] = 0;
    }
    const out = { pt: pt, pn: c.pn, pd: c.pd, groups: c.groups, colors: c.colors, ln: c.lines };
    if (c.alt) {
      const pe = new Array(n);
      let any = false;
      for (let i = 0; i < n; i++) {
        const v = c.alt[i];
        if (isFinite(v)) { pe[i] = Math.round(v * 10) / 10; any = true; } else pe[i] = null;
      }
      if (any) out.pe = pe;
    }
    return out;
  }

  function saveLayerFile(L) {
    if (!L.heavy) return;
    const data = L.cdata
      ? { format: L.format || '', compact: compactPayload(L.cdata) }
      : { format: L.format || '', features: L.features };
    const body = { id: L.id, data: data };
    fetch('/api/layer', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(r => r.json()).then(j => {
      if (j.error) toast('Слой «' + L.name + '» не сохранён на диск: ' + j.error, true);
    }).catch(() => {});
  }

  async function restoreLayers(onProgress) {
    let changed = false;
    const heavy = LAYERS.filter(L => L.heavy && !(L.features && L.features.length));
    let done = 0, mega = 0;
    const step = () => {
      done++;
      if (onProgress) onProgress(done, heavy.length, mega);
    };
    for (const L of LAYERS) {
      if (!L.heavy || (L.features && L.features.length)) continue;
      try {
        const resp = await fetch('/api/layer?id=' + encodeURIComponent(L.id) + '&v=2');
        const text = await resp.text();
        mega += text.length / 1048576;
        const j = JSON.parse(text);
        if (j.error) { step(); continue; }
        if (j.compact) {
          const fts = expandCompact(j.compact);
          L.features = fts;
          L.cdata = fts.cdata;
          changed = true;
          step();
          continue;
        }
        if (!j.features) { step(); continue; }
        L.features = j.features;
        changed = true;
      } catch (e) { /* слоя на диске нет */ }
      step();
    }
    if (changed) { refreshLayers(); dirty = true; schedule(); }
  }
  function saveView() { saveJSON('av.view', view); }

  /* ============================ служебное ============================ */
  let raf = null;
  function schedule() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = null; render(); });
  }

  function toast(text, err) {
    const t = el('toast');
    t.textContent = text;
    t.className = err ? 'err' : '';
    clearTimeout(t._h);
    t._h = setTimeout(() => t.classList.add('hidden'), err ? 5200 : 3000);
  }

  function copyText(s) {
    if (navigator.clipboard) navigator.clipboard.writeText(s).then(() => toast('Скопировано'));
    else toast('Копирование недоступно', true);
  }

  function updateStatus() {
    el('sbScale').textContent = fmtDist(metersPerPixel()) + '/пикс';
    if (!cursor) el('sbCoords').textContent = Geo.formatXY(view.lat, view.lon, ST);
    const t = el('sbTiles');
    if (t) {
      if (!tileStat.maps) t.textContent = 'карт нет';
      else if (!tileStat.need) t.textContent = 'карта 100%';
      else t.textContent = 'карта ' + Math.round(100 * tileStat.ok / tileStat.need) + '%';
    }
    refreshElev('center', view.lat, view.lon, []);
    updateHud();
  }

  function updateSideCoords() {
    renderSideCoords();
  }

  /* ============================ создание трека ============================ */
  function toggleCreateMenu(force) {
    const p = el('createMenuPanel');
    if (!p) return;
    const open = force === undefined ? p.classList.contains('hidden') : force;
    if (open) { hideAppMenu(); hideHelpMenu(); }
    p.classList.toggle('hidden', !open);
    const b = el('btnCreateMenu');
    if (b) b.classList.toggle('on', open);
  }

  // два меню рядом не должны быть открыты одновременно
  function hideCreateMenu() { toggleCreateMenu(false); }

  function hideAppMenu() {
    if (typeof hideHelpMenu === 'function') hideHelpMenu();
    const p = el('appMenuPanel'), b = el('btnAppMenu');
    if (p) p.classList.add('hidden');
    if (b) b.classList.remove('on');
  }

  function basemapMap() {
    return MAPS.find(x => x.kind === 'online' && x.src === 'osm') || null;
  }

  function syncBasemapMenu() {
    const btn = el('miMapsBasemap');
    if (!btn) return;
    const m = basemapMap();
    const on = !!(m && m.visible !== false);
    btn.textContent = 'Подложка OSM: ' + (on ? 'вкл' : 'выкл');
    btn.classList.toggle('on', on);
  }

  function toggleBasemap() {
    let m = basemapMap();
    const on = !!(m && m.visible !== false);
    if (!m) {
      m = { id: uid(), kind: 'online', src: 'osm', name: 'OpenStreetMap', visible: true, opacity: 1 };
      MAPS.push(m);
    } else {
      m.visible = !on;
    }
    saveMaps(); refreshMaps(); dirty = true; schedule();
    syncBasemapMenu();
    toast(m.visible !== false ? 'Подложка OSM включена' : 'Подложка OSM выключена');
  }

  /* ============================ помощь ============================ */
  function toggleHelpMenu(force) {
    const p = el('helpMenuPanel');
    if (!p) return;
    const open = force === undefined ? p.classList.contains('hidden') : force;
    if (open) { hideAppMenu(); hideCreateMenu(); }
    p.classList.toggle('hidden', !open);
    const b = el('btnHelpMenu');
    if (b) b.classList.toggle('on', open);
  }

  function hideHelpMenu() {
    const p = el('helpMenuPanel');
    if (p) p.classList.add('hidden');
    const b = el('btnHelpMenu');
    if (b) b.classList.remove('on');
  }

  function bindHelpMenu() {
    const btn = el('btnHelpMenu');
    if (btn) btn.onclick = e => { e.stopPropagation(); toggleHelpMenu(); };
    if (el('miGuide')) el('miGuide').onclick = () => { hideHelpMenu(); showGuide(); };
    if (el('miFeatures')) el('miFeatures').onclick = () => { hideHelpMenu(); showFeatures(); };
    if (el('miChanges')) el('miChanges').onclick = () => { hideHelpMenu(); showChanges(); };
    if (el('miUpdate')) el('miUpdate').onclick = () => { hideHelpMenu(); checkUpdates(true); };
    if (el('miAbout')) el('miAbout').onclick = () => { hideHelpMenu(); showAbout(); };
    document.addEventListener('click', e => {
      const p = el('helpMenuPanel');
      if (p && !p.classList.contains('hidden') && !e.target.closest('.appmenu')) hideHelpMenu();
    });
  }

  /* ======================= проверка обновлений ======================= */
  function updEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g,
      c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const UPDATE_CHECK_MS = 60 * 60 * 1000;          // фоновая проверка раз в час
  const UPDATE_RETRY_LATER_MS = 2 * 60 * 60 * 1000; // «Позже» — ещё раз через 2 часа
  const UPDATE_BUSY_RETRY_MS = 5 * 60 * 1000;
  let updateTimer = null;
  let updateChecking = false;
  let updateDownloading = false;
  let updateDialogOpen = false;

  function scheduleUpdateCheck(delay) {
    if (updateTimer) clearTimeout(updateTimer);
    const ms = Math.max(5000, Number(delay) || UPDATE_CHECK_MS);
    updateTimer = setTimeout(() => { updateTimer = null; checkUpdates(false); }, ms);
  }

  async function checkUpdates(manual) {
    if (updateDownloading) return;
    if (!manual) {
      updateTimer = null;
      if (updateChecking || updateDialogOpen || !el('modalRoot').classList.contains('hidden')) {
        scheduleUpdateCheck(UPDATE_BUSY_RETRY_MS);
        return;
      }
    } else if (updateTimer) {
      clearTimeout(updateTimer);
      updateTimer = null;
    }
    updateChecking = true;
    let r = null;
    try {
      r = await fetch('/api/update/check', { cache: 'no-store' })
        .then(x => x.json()).catch(() => null);
    } finally {
      updateChecking = false;
    }
    if (!r || !r.ok) {
      if (manual) {
        openModal('Проверка обновлений',
          '<p>Не удалось проверить обновления. Проверьте подключение к интернету.</p>' +
          (r && r.error ? '<p class="about-note">' + updEsc(r.error) + '</p>' : ''),
          [{ label: 'Закрыть', cls: 'primary' }]).show();
      }
      // даже если ручная проверка не удалась, продолжаем фоновую раз в час
      scheduleUpdateCheck(UPDATE_CHECK_MS);
      return;
    }
    if (!r.isNewer) {
      if (manual) {
        openModal('Проверка обновлений',
          '<p>У вас последняя версия: <b>' + updEsc(r.current) + '</b>.</p>',
          [{ label: 'Закрыть', cls: 'primary' }]).show();
      }
      scheduleUpdateCheck(UPDATE_CHECK_MS);
      return;
    }
    if (!manual && (updateDialogOpen || !el('modalRoot').classList.contains('hidden'))) {
      scheduleUpdateCheck(UPDATE_BUSY_RETRY_MS);
      return;
    }
    showUpdateDialog(r);
  }

  function updVer(v) {
    const n = String(v == null ? '' : v).match(/\d+/g);
    return n ? n.slice(0, 4).map(Number) : [0];
  }

  function updCmp(a, b) {
    const x = updVer(a), y = updVer(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return d > 0 ? 1 : -1;
    }
    return 0;
  }

  // изменения в версиях от установленной до последней
  function showUpdateChanges(r) {
    const cur = r.current, last = r.latest;
    const list = Array.isArray(r.changes) ? r.changes : [];
    const rows = list.filter(c => c && c.version && updCmp(c.version, cur) > 0 &&
                                   updCmp(c.version, last) <= 0)
      .sort((a, b) => updCmp(b.version, a.version));
    let html = '<p>Установлена версия <b>' + updEsc(cur) + '</b>, последняя — <b>' +
      updEsc(last) + '</b>.</p>';
    if (rows.length) {
      for (const c of rows) {
        html += '<h3>Версия ' + updEsc(c.version) + (c.date ? ' <span class="about-note">· ' + updEsc(c.date) + '</span>' : '') + '</h3>';
        const items = Array.isArray(c.items) ? c.items : [];
        if (items.length) html += '<ul>' + items.map(t => '<li>' + updEsc(t) + '</li>').join('') + '</ul>';
      }
    } else if (r.notes) {
      html += '<p>' + updEsc(r.notes) + '</p>';
    } else {
      html += '<p>Список изменений не указан.</p>';
    }
    openModal('Что изменилось', html, [{ label: 'Закрыть', cls: 'primary' }]).show();
  }

  function showUpdateDialog(r) {
    updateDialogOpen = true;
    let decided = false;
    const size = r.size ? (r.size / 1048576).toFixed(1) + ' МБ' : 'неизвестен';
    const notes = r.notes ? '<p>' + updEsc(r.notes) + '</p>' : '';
    const m = openModal('Доступна версия ' + updEsc(r.latest),
      '<p>Установлена версия <b>' + updEsc(r.current) + '</b>, доступна <b>' +
      updEsc(r.latest) + '</b>.</p>' + notes +
      '<p><a href="#" id="updWhatNew">Что изменилось</a></p>' +
      '<p class="about-note">Размер загрузки: ' + size + '</p>' +
      '<p class="about-note">Если нажать «Позже», предложим обновиться снова через 2 часа или при следующем запуске. ' +
      'При обновлении программа установит новую версию сама, без удаления старой, и запустится заново.</p>' +
      '<div id="updStatus" class="about-note"></div>',
      [
        { label: 'Позже', onclick: (close) => { decided = true; scheduleUpdateCheck(UPDATE_RETRY_LATER_MS); close(); } },
        { label: 'Обновить сейчас', cls: 'primary', onclick: (close, body) => { decided = true; updateDownloading = true; startUpdateDownload(body); } }
      ],
      {
        onClose: () => {
          updateDialogOpen = false;
          if (!decided) scheduleUpdateCheck(UPDATE_RETRY_LATER_MS);
        }
      });
    m.show();
    const a = el('modalBody').querySelector('#updWhatNew');
    if (a) a.onclick = ev => { ev.preventDefault(); showUpdateChanges(r); };
  }

  async function startUpdateDownload(body) {
    const st = body ? body.querySelector('#updStatus') : null;
    if (st) st.textContent = 'Подготовка к загрузке обновления…';
    await fetch('/api/update/download', { method: 'POST' }).catch(() => {});
    const tick = setInterval(async () => {
      const s = await fetch('/api/update/status', { cache: 'no-store' })
        .then(x => x.json()).catch(() => null);
      if (!s) return;
      if (s.error) {
        clearInterval(tick);
        updateDownloading = false;
        if (st) st.textContent = 'Не удалось обновить: ' + s.error;
        scheduleUpdateCheck(UPDATE_CHECK_MS);
        return;
      }
      if (s.launched) {
        clearInterval(tick);
        if (st) st.textContent = 'Идёт тихая установка обновления… Программа установится сама и запустится заново.';
        return;
      }
      const done = (s.done / 1048576).toFixed(1);
      if (s.total > 0) {
        const pct = Math.round(s.done / s.total * 100);
        if (st) st.textContent = 'Скачано ' + pct + '% — ' + done + ' из ' + (s.total / 1048576).toFixed(1) + ' МБ';
      } else if (st) {
        st.textContent = 'Скачано ' + done + ' МБ';
      }
    }, 1000);
  }

  function showDoc(title, html) {
    const body = '<div class="doc doc-wrap">' + html + '</div>';
    const m = openModal(title, body, [{ label: 'Закрыть', cls: 'primary', onclick: c => c() }]);
    m.show();
  }

  function inputDialog(title, value, cb) {
    const body = '<div class="mfield"><span>Название</span><input id="inpName" value="' +
      escapeHTML(value || '') + '"></div>';
    const m = openModal(title, body, [
      {
        label: 'Сохранить', cls: 'primary', onclick: close => {
          const v = el('inpName').value;
          close();
          cb(v);
        }
      },
      { label: 'Отмена', onclick: close => close() }
    ]);
    m.show();
    setTimeout(() => { const i = el('inpName'); if (i) { i.focus(); i.select(); } }, 60);
  }

  function showGuide() {
    showDoc('Инструкция',
      '<h3>1. Как устроено окно</h3>' +
      '<p>Слева — панель со вкладками «Основная», «Точки», «Маршруты», «Настройки». Справа — карта. ' +
      'Внизу — панель состояния: координаты курсора, высота, масштаб, процент загруженных тайлов карты. ' +
      'Слева над картой — масштабная линейка.</p>' +

      '<h3>2. Карта и масштаб</h3>' +
      '<p>Колесо мыши — приблизить или отдалить. Зажать левую кнопку и тянуть — двигать карту. ' +
      'Клавиши <b>+</b> и <b>−</b> тоже меняют масштаб, двойной щелчок приближает выбранное место.</p>' +
      '<p>Подложка включается и выключается в меню «Меню ▾ → Подложка OSM: вкл/выкл». ' +
      'Свои карты (MBTiles) добавляются кнопкой «Импортировать» и включаются кружком в списке.</p>' +

      '<h3>3. Импорт точек и треков</h3>' +
      '<p>Кнопка <b>«Импортировать»</b> в верхней панели. Поддерживаются GPX, KML, KMZ, CSV, TXT, ' +
      'файлы AlpineQuest (.ldk, .rte), а также MBTiles — это карты. Каждый файл становится отдельным слоем. ' +
      'Файлы можно просто перетащить в окно программы.</p>' +

      '<h3>4. Слои и карты</h3>' +
      '<p>В списке слева у каждого слоя есть кнопки:</p>' +
      '<ul>' +
      '<li><b>◉ / ◌</b> — показать или скрыть слой;</li>' +
      '<li><b>⤢</b> — показать слой целиком в окне;</li>' +
      '<li><b>≋</b> — стиль линий именно этого слоя: сплошная, пунктиры, толщина, свой цвет;</li>' +
      '<li><b>↓</b> — сохранить слой в файл GPX;</li>' +
      '<li><b>✕</b> — удалить слой.</li>' +
      '</ul>' +
      '<p>Квадратик слева от названия — цвет слоя; по нажатию открывается палитра.</p>' +

      '<h3>5. Точки</h3>' +
      '<p>Новая точка: правый клик по карте → <b>«Создать точку здесь»</b>. В окне задаются координаты, ' +
      'название, описание и высота. Вкладка «Точки» — список по папкам: нажатие на точку переводит к ней на карте, ' +
      'двойное нажатие открывает карточку. Точки и папки можно перетаскивать между папками и слоями, скрывать и удалять; ' +
      'перенос и удаление физически меняют файл слоя. Скрытые в «Основной» слои во вкладке «Точки» не показываются.</p>' +

      '<h3>6. Маршруты, линии и области</h3>' +
      '<p>Меню <b>«Инструменты ▾ → Маршрут»</b> — рисование маршрута, <b>«Инструменты ▾ → Область»</b> — замкнутая область. ' +
      'В панели задайте название, цвет линии, стиль/толщину, для области — цвет заливки и её прозрачность, ' +
      'и куда сохранить — в новый слой-файл или в существующий слой.</p>' +
      '<ul>' +
      '<li><b>ЛКМ</b> — поставить точку (вершину) маршрута или области;</li>' +
      '<li><b>Shift + ЛКМ</b> — двигать карту, не добавляя точек;</li>' +
      '<li><b>«Отменить последнее»</b> — убрать последнюю точку (можно до нуля);</li>' +
      '<li><b>«+ Точка с названием…»</b> — добавить точку с координатами и именем; названия также можно вписать в списке «Точки маршрута — названия»;</li>' +
      '<li><b>«показывать расстояния от первой вершины»</b> — галочка в панели создания и правки: показывает накопленное расстояние по маршруту от первой вершины до каждой следующей (1→2, 1→3 и т. д.); состояние сохраняется в маршруте;</li>' +
      '<li><b>ПКМ по вершине</b> в режиме правки или рисования — меню «Задать имя» / «Удалить» (удаляется только эта вершина, не весь маршрут);</li>' +
      '<li><b>«Завершить»</b> — сохранить маршрут/область, <b>«Отмена»</b> или <b>Esc</b> — выйти без сохранения.</li>' +
      '</ul>' +
      '<p>Область замыкается автоматически, если кликнуть по её первой вершине, либо при нажатии <b>«Сохранить»</b> в правке: ' +
      'контур замыкается от последней вершины к первой по прямой линии. В правке области можно менять цвет линии, цвет заливки и её прозрачность. ' +
      'Клик по маршруту, линии или области на карте сразу открывает справа карточку с координатами, длиной, типом и названными точками.</p>' +
      '<p>Вкладка <b>«Маршруты»</b> показывает маршруты, треки, линии и области по слоям. Отметьте строки и нажмите ' +
      '<b>«В новый слой…»</b>, перетащите строку на название слоя или удалите объект. Перенос и удаление физически меняют файлы слоёв.</p>' +
      '<p>В меню <b>«Инструменты ▾»</b> также есть <b>«Объединить слои в один…»</b> и <b>«Проверка дубликатов»</b>: ' +
      'проверяются видимые слои по наименованию и координатам; найденные дубликаты можно физически удалить из файлов слоёв ' +
      'или физически перенести в отдельный слой «Дубликаты».</p>' +

      '<h3>7. Поиск</h3>' +
      '<p>Строка поиска вверху (или <b>Ctrl+F</b>) ищет точку по названию. На вкладке «Основная» есть ' +
      'переход к координатам и поиск квадрата 1×1 км по километровой сетке СК-42.</p>' +

      '<h3>8. Экспорт</h3>' +
      '<p>Кнопка <b>«Экспорт»</b>: всё одним файлом, только точки, выбранные слои или каждый слой отдельно. ' +
      'Форматы KML (папки и цвета) и GPX (точки и треки). У папок в списке точек есть своя кнопка экспорта.</p>' +

      '<h3>9. Проект</h3>' +
      '<p><b>«Меню ▾ → Сохранить проект»</b> — резервная копия всей обстановки в одном файле <b>.avp</b>: ' +
      'слои, точки, маршруты, настройки, карты, положение вида. Файл сжатый и открывается только этой программой — ' +
      'через <b>«Открыть проект»</b>. Для переноса в AlpineQuest пользуйтесь экспортом KML/GPX.</p>' +

      '<h3>10. Горячие клавиши</h3>' +
      '<ul>' +
      '<li><b>+</b>, <b>−</b> — масштаб; <b>Esc</b> — закрыть окно, меню, отменить маршрут;</li>' +
      '<li><b>Ctrl+F</b> — поиск точки; <b>ПКМ</b> по карте — меню действий с местом, ПКМ по вершине маршрута — меню вершины.</li>' +
      '</ul>');
  }

  function showFeatures() {
    showDoc('Функционал',
      '<h3>Карты</h3>' +
      '<ul>' +
      '<li>Подложка OpenStreetMap (включается в меню «Меню ▾ → Подложка OSM: вкл/выкл»).</li>' +
      '<li>Свои карты MBTiles (в том числе большие, добавляются без копирования).</li>' +
      '<li>Тайлы кэшируются на диск: уже просмотренные места открываются мгновенно и работают без сети.</li>' +
      '</ul>' +

      '<h3>Точки</h3>' +
      '<ul>' +
      '<li>Импорт GPX, KML, KMZ, CSV, TSV, TXT, LDK и RTE (AlpineQuest). Слои на сотни тысяч точек.</li>' +
      '<li>Папки, цвета, переименование, скрытие, удаление, перетаскивание; перенос и удаление физически меняют файл слоя.</li>' +
      '<li>Создание точки на карте, карточка с координатами, описанием и высотой.</li>' +
      '<li>Размер значков подстраивается: вблизи точки крупнее, вдали мельче.</li>' +
      '</ul>' +

      '<h3>Маршруты, линии и области</h3>' +
      '<ul>' +
      '<li>Меню «Инструменты ▾ → Маршрут» и «Инструменты ▾ → Область»: рисование по точкам, отмена последней точки, сохранение в новый или существующий слой.</li>' +
      '<li>Названия точек маршрута: список в панели рисования/правки, кнопка «+ Точка с названием…», ПКМ по вершине — «Задать имя» или «Удалить» (вершину).</li>' +
      '<li>Область замыкается кликом по первой вершине или кнопкой «Сохранить» в правке; настраиваются цвет линии, цвет заливки и прозрачность заливки.</li>' +
      '<li>Клик по маршруту, линии или области на карте сразу открывает справа карточку с длиной, типом и названными точками.</li>' +
      '<li>Вкладка «Маршруты»: список маршрутов, треков, линий и областей по слоям; перенос в новый слой, перетаскивание на слой, скрытие и удаление.</li>' +
      '<li>Стиль линий на каждый файл отдельно: сплошная, пунктиры, толщина, цвет.</li>' +
      '</ul>' +
      '<h3>Инструменты</h3>' +
      '<ul>' +
      '<li>Объединение слоёв в один с сохранением или удалением исходных слоёв.</li>' +
      '<li>Проверка дубликатов точек и линий по наименованию и координатам во всех отображаемых слоях: удалить физически из файлов или выделить в отдельный слой «Дубликаты».</li>' +
      '</ul>' +

      '<h3>Координаты и измерения</h3>' +
      '<ul>' +
      '<li>СК-42 (Гаусс-Крюгер), UTM, МСК, WGS-84 — с выбором зоны.</li>' +
      '<li>Координаты курсора и центра, высота из открытых данных SRTM/Copernicus.</li>' +
      '<li>Кольца дальности, азимут и расстояние до цели, координатная сетка.</li>' +
      '<li>Поиск квадрата 1×1 км и переход к координатам.</li>' +
      '</ul>' +

      '<h3>Файлы</h3>' +
      '<ul>' +
      '<li>Экспорт KML и GPX: всё, только точки, выбранные слои или каждый слой отдельно; области выгружаются в KML полигонами.</li>' +
      '<li>Проект <b>.avp</b> — сжатая и закрытая копия всей обстановки; прогресс сборки и записи.</li>' +
      '<li>Открытие проекта восстанавливает слои, настройки, карты и положение вида.</li>' +
      '</ul>');
  }

  function showChanges() {
    showDoc('Изменения',
      '<h3>Версия 1.1.0</h3>' +
      '<p class="about-note">Добавлено</p>' +
      '<ul>' +
      '<li>Во всех маршрутах и областях — галочка «показывать расстояния от первой вершины»: накапливает расстояние по маршруту и показывает подписи вида 1→2: 300 м, 1→3: 800 м; настройка сохраняется в объекте.</li>' +
      '<li>Фоновая проверка обновлений при запуске и раз в час во время работы приложения.</li>' +
      '<li>Если в окне обновления нажать «Позже», предложение повторится через 2 часа или при следующем запуске.</li>' +
      '<li>Обновление устанавливается автоматически поверх текущей версии, без удаления старой, и после установки приложение запускается само.</li>' +
      '</ul>' +

      '<h3>Версия 1.0.1</h3>' +
      '<ul>' +
      '<li>Названия именованных вершин маршрутов, линий и областей теперь всегда видны на карте, а не только в режиме правки.</li>' +
      '</ul>' +

      '<h3>Версия 1.0.0</h3>' +
      '<p class="about-note">Добавлено</p>' +
      '<ul>' +
      '<li>Отдельная вкладка «Маршруты»: список маршрутов, треков, линий и областей по слоям, перенос в отдельный слой, перетаскивание на слой, скрытие и удаление.</li>' +
      '<li>Инструмент «Область» в меню «Инструменты»: замкнутый контур, настройка цвета линии, цвета заливки и прозрачности заливки; область замыкается кликом по первой вершине или кнопкой «Сохранить» в правке.</li>' +
      '<li>Проверка дубликатов в меню «Инструменты»: поиск дубликатов точек и линий по наименованию и координатам в видимых слоях с физическим удалением из файлов слоёв или выделением в отдельный слой.</li>' +
      '<li>Названия точек маршрута при рисовании и правке: список с полями названий, добавление точки с названием, названия сохраняются в файле слоя и показываются на карте и в карточке.</li>' +
      '<li>ПКМ по вершине маршрута — контекстное меню «Задать имя» и «Удалить» (удаляется только вершина).</li>' +
      '<li>Одиночный клик по маршруту, линии или области на карте сразу открывает справа карточку трека.</li>' +
      '</ul>' +
      '<p class="about-note">Исправлено и обновлено</p>' +
      '<ul>' +
      '<li>Вкладка «Точки»: исправлено перетаскивание точек в окне Tauri, перенос и удаление физически меняют файл слоя, скрытые в «Основной» слои не показываются.</li>' +
      '<li>Добавлен импорт маршрутов AlpineQuest (.rte).</li>' +
      '<li>Описание программы, инструкция и раздел «Функционал» приведены в соответствие с фактическими возможностями.</li>' +
      '</ul>' +

      '<h3>Версия 0.87</h3>' +
      '<p class="about-note">Исправлено</p>' +
      '<ul>' +
      '<li>Во вкладке «Точки» снова работает перетаскивание точек: в окне программы (Tauri) оно было отключено настройкой окна.</li>' +
      '<li>Перемещение точки в другую папку или другой слой (файл) теперь по-настоящему меняет данные слоя: точка удаляется из старого слоя/папки и добавляется в новый, файл слоя на диске обновляется.</li>' +
      '<li>Удаление точки или папки с точками убирает данные из файла слоя, а не только скрывает их.</li>' +
      '<li>Слои, скрытые в «Основной», больше не показываются во вкладке «Точки» (в том числе старые слои после объединения).</li>' +
      '</ul>' +
      '<p class="about-note">Добавлено</p>' +
      '<ul>' +
      '<li>Импорт маршрутов AlpineQuest (.rte).</li>' +
      '</ul>' +

      '<h3>Версия 0.86</h3>' +
      '<p class="about-note">Исправлено</p>' +
      '<ul>' +
      '<li>Во вкладке «Точки» снова работает перенос точек: перетаскивание в другую папку (в том числе папку из файла) и в другой слой (файл). В списке теперь видны все слои, включая пустые и скрытые на карте, — в них тоже можно перенести точки.</li>' +
      '</ul>' +
      '<p class="about-note">Добавлено</p>' +
      '<ul>' +
      '<li>Меню «Создать» переименовано в «Инструменты».</li>' +
      '<li>В меню «Инструменты» добавлено объединение слоёв: «Объединить слои в один…» — отметьте два или больше слоя из вкладки «Основная», и они станут одним новым слоем (по желанию исходные слои можно удалить).</li>' +
      '<li>На главном экране убраны кнопки «Центр экрана» и «Скрыть панель».</li>' +
      '</ul>' +

      '<h3>Версия 0.85</h3>' +
      '<p class="about-note">Добавлено</p>' +
      '<ul>' +
      '<li>Во вкладке «Точки» точку можно перетащить в другой слой: перетащите её на название слоя — точка переносится вместе с папкой и цветом.</li>' +
      '<li>Все точки на карте теперь с одинаковой чёрной окантовкой.</li>' +
      '<li>При импорте полностью одинаковые точки-дубликаты удаляются из слоя — слой занимает меньше места.</li>' +
      '<li>Кеширование карты ускорено: тайлы скачиваются параллельно, соединение с сервером карт переиспользуется.</li>' +
      '</ul>' +
      '<p class="about-note">Исправлено</p>' +
      '<ul>' +
      '<li>Смена цвета импортированных точек — и цветом слоя, и у отдельной точки; большие слои перерисовываются сразу.</li>' +
      '</ul>' +

      '<h3>Версия 0.60 и раньше</h3>' +
      '<p class="about-note">Основное</p>' +
      '<ul>' +
      '<li>Онлайн-карты и свои карты MBTiles, кэш тайлов, процент загрузки.</li>' +
      '<li>Импорт GPX, KML, KMZ, CSV, TXT, LDK; слои на сотни тысяч точек.</li>' +
      '<li>Точки, папки, цвета, переименование, скрытие, удаление, перетаскивание.</li>' +
      '<li>Маршруты: рисование, стиль линий для каждого файла.</li>' +
      '<li>Координаты СК-42, UTM, МСК, WGS-84; высота; цель; кольца; сетка.</li>' +
      '<li>Поиск точек по названию, папке и цвету; поиск квадрата.</li>' +
      '<li>Экспорт KML и GPX; проект .avp со сжатием и шифрованием.</li>' +
      '</ul>');
  }

  async function showAbout() {
    let ver = '';
    try {
      const j = await (await fetch('/api/ping')).json();
      ver = j.version || '';
    } catch (e) { /* версию не получили — не критично */ }
    showDoc('О программе',
      '<div class="about-head"><img src="img/emblema.png" alt=""><div>' +
      '<div class="about-name">AlpineView</div>' +
      '<div class="about-sub">карты, точки, маршруты' + (ver ? ' · версия ' + escapeHTML(ver) : '') + '</div>' +
      '</div></div>' +

      '<h3>Что нужно для работы</h3>' +
      '<table class="req">' +
      '<tr><td>Операционная система</td><td>Windows 10 (64 бита, 1809 и новее) или Windows 11</td></tr>' +
      '<tr><td>Процессор</td><td>любой x64, от 2 ядер</td></tr>' +
      '<tr><td>Оперативная память</td><td>от 4 ГБ; 8 ГБ при слоях от 100 000 точек</td></tr>' +
      '<tr><td>Место на диске</td><td>около 60 МБ для программы, плюс место под карты, слои и кэш</td></tr>' +
      '<tr><td>Экран</td><td>от 1280×720, рекомендуется 1920×1080</td></tr>' +
      '<tr><td>Системный компонент</td><td>Microsoft Edge WebView2 Runtime — в Windows 11 уже есть, ' +
      'в Windows 10 обычно установлен вместе с Edge</td></tr>' +
      '<tr><td>Интернет</td><td>нужен только для онлайн-карт и высот; слои, свои карты и проект работают без сети</td></tr>' +
      '</table>' +

      '<p class="about-note">Всё остальное для запуска уже входит в программу: дополнительно ничего ' +
      'скачивать и устанавливать не нужно.</p>' +

      '<h3>Связь и новости</h3>' +
      '<p>ТГ канал: <a href="https://t.me/+xiN-khXrZJdkZDAy" target="_blank" rel="noopener">AlpineView</a></p>' +

      '<h3>Автор идеи программы</h3>' +
      '<p>Telegram: <b>@edentorum</b></p>' +

      '<p class="about-note">Программа просматривает карты и файлы точек, треков, маршрутов и областей на компьютере, ' +
      'импортирует GPX, KML, KMZ, CSV, TXT, LDK и RTE. Файлы, которые вы открываете, остаются вашими.</p>');
  }

  /* ============================ правка маршрута ============================ */
  function editHitVertex(sx, sy) {
    if (!EDIT) return -1;
    const pts = EDIT.f.coords;
    for (let i = pts.length - 1; i >= 0; i--) {
      const [px, py] = project(pts[i][1], pts[i][0]);
      if (Math.abs(px - sx) <= 7 && Math.abs(py - sy) <= 7) return i;
    }
    return -1;
  }

  // ближайшая точка на линии: куда вставить новую вершину
  function editInsertIndex(sx, sy) {
    const pts = EDIT.f.coords;
    let best = 1, bestD = 1e9;
    for (let i = 1; i < pts.length; i++) {
      const [x1, y1] = project(pts[i - 1][1], pts[i - 1][0]);
      const [x2, y2] = project(pts[i][1], pts[i][0]);
      const d = distToSeg(sx, sy, x1, y1, x2, y2);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  function editDistToLine(sx, sy) {
    const pts = EDIT.f.coords;
    let best = 1e9;
    for (let i = 1; i < pts.length; i++) {
      const [x1, y1] = project(pts[i - 1][1], pts[i - 1][0]);
      const [x2, y2] = project(pts[i][1], pts[i][0]);
      const d = distToSeg(sx, sy, x1, y1, x2, y2);
      if (d < best) best = d;
    }
    return best;
  }

  function vertexNameDialog(onOk) {
    const lat = Number(view.lat) || 0, lon = Number(view.lon) || 0;
    const body = '<div class="mfield"><span>Название точки</span><input id="vpName" placeholder="например: родник, поворот"></div>' +
      '<div class="mfield"><span>Широта</span><input id="vpLat" value="' + lat.toFixed(6) + '"></div>' +
      '<div class="mfield"><span>Долгота</span><input id="vpLon" value="' + lon.toFixed(6) + '"></div>' +
      '<div class="hint">Координаты — WGS-84 (как в файлах GPX/KML). Точка добавится в конец маршрута.</div>';
    const m = openModal('Точка с названием', body, [
      { label: 'Отмена', onclick: close => close() },
      { label: 'Добавить', cls: 'primary', onclick: close => {
          const nm = String(el('vpName').value || '').replace(/\s+/g, ' ').trim();
          if (!nm) { toast('Введите название точки', true); return; }
          const la = parseFloat(String(el('vpLat').value || '').replace(',', '.'));
          const lo = parseFloat(String(el('vpLon').value || '').replace(',', '.'));
          if (!isFinite(la) || !isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) {
            toast('Неверные координаты', true); return;
          }
          close();
          onOk({ lat: la, lon: lo, name: nm });
      } }
    ]);
    m.show();
    setTimeout(() => { const i = el('vpName'); if (i) i.focus(); }, 60);
  }

  function refreshTrackPointsList() {
    const box = el('trkPointsList');
    if (!box) return;
    box.innerHTML = '';
    if (!TRACK || !TRACK.pts.length) {
      box.innerHTML = '<div class="hint">Точек пока нет. Кликните по карте или нажмите «+ Точка с названием…».</div>';
      return;
    }
    TRACK.pts.forEach((p, i) => {
      const row = document.createElement('div');
      row.className = 'vname-row';
      const num = document.createElement('span');
      num.className = 'vnum'; num.textContent = (i + 1) + '.';
      const coord = document.createElement('span');
      coord.className = 'vcoord';
      coord.textContent = p.lat.toFixed(4) + ', ' + p.lon.toFixed(4);
      const inp = document.createElement('input');
      inp.value = p.name || '';
      inp.placeholder = 'название';
      inp.oninput = () => { p.name = inp.value; };
      const del = document.createElement('button');
      del.textContent = '✕'; del.title = 'Убрать точку из маршрута';
      del.onclick = () => {
        if (!TRACK) return;
        TRACK.pts.splice(i, 1);
        const c = el('trkCount');
        if (c) c.textContent = 'Точек: ' + TRACK.pts.length;
        refreshTrackPointsList();
        dirty = true; schedule();
      };
      row.append(num, coord, inp, del);
      box.appendChild(row);
    });
  }

  function refreshEditPointsList() {
    const box = el('editPointsList');
    if (!box) return;
    box.innerHTML = '';
    if (!EDIT) { box.innerHTML = '<div class="hint">Правка не активна.</div>'; return; }
    const pts = EDIT.f.coords;
    if (!Array.isArray(EDIT.names)) EDIT.names = lineNames(EDIT.f);
    while (EDIT.names.length < pts.length) EDIT.names.push('');
    EDIT.names.length = pts.length;
    pts.forEach((p, i) => {
      const row = document.createElement('div');
      row.className = 'vname-row';
      const num = document.createElement('span');
      num.className = 'vnum'; num.textContent = (i + 1) + '.';
      const coord = document.createElement('span');
      coord.className = 'vcoord';
      coord.textContent = p[1].toFixed(4) + ', ' + p[0].toFixed(4);
      const inp = document.createElement('input');
      inp.value = EDIT.names[i] || '';
      inp.placeholder = 'название';
      inp.oninput = () => { EDIT.names[i] = inp.value; };
      const del = document.createElement('button');
      del.textContent = '✕'; del.title = 'Удалить вершину';
      del.onclick = () => {
        if (!EDIT || EDIT.f.coords.length <= 2) { toast('В линии должно остаться хотя бы две точки', true); return; }
        EDIT.f.coords.splice(i, 1);
        EDIT.names.splice(i, 1);
        editRefresh();
      };
      row.append(num, coord, inp, del);
      box.appendChild(row);
    });
  }

  function editRefresh() {
    const c = el('editCount');
    if (c && EDIT) c.textContent = 'Точек: ' + EDIT.f.coords.length;
    refreshEditPointsList();
    dirty = true; schedule();
  }

  function syncEditAreaUI() {
    if (el('editShowDist')) el('editShowDist').checked = !!(EDIT && EDIT.showDist);
    const box = el('editAreaBox');
    if (!box) return;
    const isArea = !!(EDIT && EDIT.f && EDIT.f.kind === 'area');
    box.classList.toggle('hidden', !isArea);
    if (!isArea || !EDIT) return;
    const f = EDIT.f, p = f.props || {};
    if (el('editAreaLine')) el('editAreaLine').value = f.color || (EDIT.L && EDIT.L.color) || '#ff4d4d';
    if (el('editAreaFill')) el('editAreaFill').value = p.fillColor || f.color || '#4fb99f';
    if (el('editAreaOpacity')) {
      const fo = p.fillOpacity != null && isFinite(Number(p.fillOpacity)) ? Number(p.fillOpacity) : 0.18;
      el('editAreaOpacity').value = String(Math.round(Math.max(0, Math.min(1, fo)) * 100));
    }
  }

  function startLineEdit(L, f) {
    if (!f || (f.kind !== 'line' && f.kind !== 'area') || !f.coords || f.coords.length < 2) return;
    if (TRACK) closeTrackPanel();
    EDIT = {
      L: L, f: f, drag: -1, addEnd: false,
      orig: f.coords.map(p => [p[0], p[1]]),
      origColor: f.color || '',
      origProps: JSON.parse(JSON.stringify(f.props || {})),
      names: lineNames(f),
      showDist: !!(f.props && f.props.showDist)
    };
    selected = f;
    const panel = el('editPanel');
    if (panel) panel.classList.remove('hidden');
    const t = el('editTitle');
    if (t) t.textContent = (f.kind === 'area' ? 'Правка области: ' : 'Правка: ') +
      ((f.props && f.props.name) || L.name || (f.kind === 'area' ? 'область' : 'линия'));
    const ae = el('editAddEnd');
    if (ae) ae.classList.remove('on');
    syncEditAreaUI();
    editRefresh();
    toast('ЛКМ — вставить точку, перетащить вершину, ПКМ — задать имя или удалить вершину');
  }

  function stopLineEdit(restore) {
    if (!EDIT) return;
    if (restore) {
      const pts = EDIT.f.coords;
      pts.length = 0;
      for (const p of EDIT.orig) pts.push(p);
      if (EDIT.origColor !== undefined) EDIT.f.color = EDIT.origColor;
      if (EDIT.origProps) EDIT.f.props = EDIT.origProps;
    }
    EDIT = null;
    const panel = el('editPanel');
    if (panel) panel.classList.add('hidden');
    const list = el('editPointsList');
    if (list) list.innerHTML = '';
    const ab = el('editAreaBox');
    if (ab) ab.classList.add('hidden');
    dirty = true; schedule();
  }

  function saveLineEdit() {
    if (!EDIT) return;
    const L = EDIT.L, f = EDIT.f;
    if (f.coords.length < 2) { toast('В линии должно остаться хотя бы две точки', true); return; }
    setLineNamesOnFeature(f, EDIT.names || []);
    let p = Object.assign({}, f.props || {});
    if (f.kind === 'area') {
      p.closed = true;
      if (!p.fillColor) p.fillColor = f.color || L.color || '#4fb99f';
      if (p.fillOpacity == null || !isFinite(Number(p.fillOpacity))) p.fillOpacity = 0.18;
    }
    if (EDIT.showDist) p.showDist = true;
    else delete p.showDist;
    f.props = p;
    syncLineToCompact(L, f);
    touchLayer(L);
    saveLayers();
    if (L.heavy) saveLayerFile(L);
    const isArea = f.kind === 'area';
    stopLineEdit(false);
    refreshLayers(); refreshPoints(); refreshRoutes(); dirty = true; schedule();
    toast((isArea ? 'Область сохранена: вершин ' : 'Маршрут сохранён: точек ') + f.coords.length);
  }

  function bindEditPanel() {
    if (el('editSave')) el('editSave').onclick = () => saveLineEdit();
    if (el('editCancel')) el('editCancel').onclick = () => { stopLineEdit(true); toast('Правка отменена'); };
    if (el('editShowDist')) el('editShowDist').onchange = e => {
      if (!EDIT) return;
      EDIT.showDist = !!e.target.checked;
      dirty = true; schedule();
    };
    if (el('editAddNamed')) el('editAddNamed').onclick = () => {
      if (!EDIT) return;
      vertexNameDialog(v => {
        if (!EDIT) return;
        EDIT.f.coords.push([v.lon, v.lat]);
        if (!Array.isArray(EDIT.names)) EDIT.names = lineNames(EDIT.f);
        EDIT.names.push(v.name);
        editRefresh();
        toast('Точка «' + v.name + '» добавлена в конец маршрута');
      });
    };
    if (el('editAddEnd')) el('editAddEnd').onclick = () => {
      if (!EDIT) return;
      EDIT.addEnd = !EDIT.addEnd;
      el('editAddEnd').classList.toggle('on', EDIT.addEnd);
      toast(EDIT.addEnd ? 'Клик по карте добавит точку в конец' : 'Режим вставки в линию');
    };
    if (el('editAreaLine')) el('editAreaLine').oninput = e => {
      if (!EDIT || EDIT.f.kind !== 'area') return;
      EDIT.f.color = e.target.value;
      dirty = true; schedule();
    };
    if (el('editAreaFill')) el('editAreaFill').oninput = e => {
      if (!EDIT || EDIT.f.kind !== 'area') return;
      EDIT.f.props = Object.assign({}, EDIT.f.props || {}, { fillColor: e.target.value });
      dirty = true; schedule();
    };
    if (el('editAreaOpacity')) el('editAreaOpacity').oninput = e => {
      if (!EDIT || EDIT.f.kind !== 'area') return;
      const val = clamp((parseFloat(e.target.value) || 0) / 100, 0, 1);
      EDIT.f.props = Object.assign({}, EDIT.f.props || {}, { fillOpacity: val });
      dirty = true; schedule();
    };
  }

  function openTrackPanel(kind) {
    if (TRACK) return;
    const isArea = kind === 'area';
    const d = new Date(), p2 = n => String(n).padStart(2, '0');
    TRACK = {
      pts: [], kind: isArea ? 'area' : 'route',
      color: isArea ? (ST.areaLineColor || ST.markColor || '#ff4d4d') : (ST.markColor || '#ff4d4d'),
      style: isArea ? 'solid' : (ST.routeStyle || 'dash'),
      width: ST.routeWidth || 4,
      fillColor: ST.areaFillColor || '#4fb99f',
      fillOpacity: ST.areaFillOpacity != null ? Number(ST.areaFillOpacity) : 0.25,
      showDist: false
    };
    const panel = el('trackPanel');
    if (!panel) return;
    el('trkColor').value = TRACK.color;
    el('trkStyle').value = TRACK.style;
    el('trkWidth').value = TRACK.width;
    el('trkTitle').textContent = isArea ? 'Новая область' : 'Новый маршрут';
    el('trkName').value = (isArea ? 'область-' : 'маршрут-') +
      d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes());
    if (el('trkColorLabel')) el('trkColorLabel').textContent = isArea ? 'Цвет линии' : 'Цвет';
    if (el('trkAreaRowFill')) el('trkAreaRowFill').classList.toggle('hidden', !isArea);
    if (el('trkAreaRowOpacity')) el('trkAreaRowOpacity').classList.toggle('hidden', !isArea);
    if (el('trkFill')) el('trkFill').value = TRACK.fillColor;
    if (el('trkFillOpacity')) el('trkFillOpacity').value = String(Math.round(TRACK.fillOpacity * 100));
    if (el('trkHint')) el('trkHint').textContent = isArea
      ? 'ЛКМ на карте — вершины области. Чтобы замкнуть область, кликните по первой вершине или нажмите «Завершить». Shift + ЛКМ — двигать карту.'
      : 'ЛКМ на карте — точка. Линия тянется от предыдущей точки. Shift + ЛКМ — двигать карту, не добавляя точек.';
    const tgt = el('trkTarget');
    tgt.innerHTML = '<option value="">новый слой (файл)</option>' +
      LAYERS.map(L => '<option value="' + L.id + '">' + escapeHTML(L.name) + '</option>').join('');
    tgt.value = '';
    el('trkCount').textContent = 'Точек: 0';
    if (el('trkShowDist')) el('trkShowDist').checked = false;
    refreshTrackPointsList();
    panel.classList.remove('hidden');
    cv.classList.add('cross');
    hideMenu();
    toast(isArea ? 'ЛКМ — вершины области; клик по первой вершине замкнёт область' : 'ЛКМ — точки трека, Shift + ЛКМ — двигать карту');
  }

  function closeTrackPanel() {
    TRACK = null; trackCursor = null; trackClick = false;
    const panel = el('trackPanel');
    if (panel) panel.classList.add('hidden');
    cv.classList.remove('cross');
    const list = el('trkPointsList');
    if (list) list.innerHTML = '';
    dirty = true; schedule();
  }

  function addTrackVertex(p) {
    if (!TRACK || !p) return;
    if (TRACK.kind === 'area' && TRACK.pts.length >= 3) {
      const first = TRACK.pts[0];
      const a = project(first.lat, first.lon);
      const b = project(p.lat, p.lon);
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= 11) {
        finishTrack();
        return;
      }
    }
    TRACK.pts.push({ lat: p.lat, lon: p.lon, name: String(p.name || '') });
    const c = el('trkCount');
    if (c) c.textContent = 'Точек: ' + TRACK.pts.length;
    refreshTrackPointsList();
    dirty = true; schedule();
  }

  // отмена последнего действия: убирает последнюю поставленную точку маршрута
  function undoTrackVertex() {
    if (!TRACK) return;
    if (!TRACK.pts.length) { toast('В маршруте ещё нет точек', true); return; }
    TRACK.pts.pop();
    const c = el('trkCount');
    if (c) c.textContent = 'Точек: ' + TRACK.pts.length;
    refreshTrackPointsList();
    dirty = true; schedule();
  }

  // линия в уже существующий слой: компактные слои пишем в их массивы, иначе в features
  function addLineToLayer(L, feat) {
    if (!Array.isArray(L.features)) L.features = [];
    const cd = L.cdata;
    const fp = feat.props || {};
    const fpath = Array.isArray(fp.path) && fp.path.length ? fp.path : [fp.folder || fp.name || ''];
    const folder = fpath.join('/');
    if (cd) {
      let gi = (cd.groups || []).findIndex(g => (g || []).join('/') === folder);
      if (gi < 0) { cd.groups.push(fpath.slice()); gi = cd.groups.length - 1; }
      let ci = (cd.colors || []).indexOf(feat.color);
      if (ci < 0) { cd.colors.push(feat.color); ci = cd.colors.length - 1; }
      if (!cd.lines) cd.lines = [];
      const row = [feat.kind === 'area' ? 'a' : 'l', gi, ci, feat.width || 0, fp.name || '',
        fp.route ? 1 : 0, feat.coords];
      if (feat.kind === 'area') {
        row.push(hasLineNames(fp.vnames) ? fp.vnames.map(s => String(s == null ? '' : s).trim()) : []);
        row.push(fp.fillColor || feat.color || '');
        row.push(fp.fillOpacity != null && isFinite(Number(fp.fillOpacity))
          ? Math.max(0, Math.min(1, Number(fp.fillOpacity))) : 0.18);
      } else if (hasLineNames(fp.vnames)) {
        row.push(fp.vnames.map(s => String(s == null ? '' : s).trim()));
      }
      if (fp.showDist) {
        if (feat.kind === 'area') {
          row[10] = 1;
        } else {
          if (!Array.isArray(row[7])) row[7] = [];
          while (row.length < 10) row.push(null);
          row[10] = 1;
        }
      }
      cd.lines.push(row);
      L.features.push(feat);
      L.ix = null;
      saveLayerFile(L);
      return;
    }
    L.features.push(feat);
    saveLayers();
    if (L.heavy) saveLayerFile(L);
  }

  function finishTrack() {
    if (!TRACK) return;
    const isArea = TRACK.kind === 'area';
    if (TRACK.pts.length < 2) { toast('Нужно поставить хотя бы две точки', true); return; }
    if (isArea && TRACK.pts.length < 3) { toast('Для области нужно поставить хотя бы три вершины', true); return; }
    let pts = TRACK.pts.slice();
    if (isArea && pts.length > 3) {
      const a = pts[0], b = pts[pts.length - 1];
      if (Math.abs(a.lat - b.lat) < 1e-7 && Math.abs(a.lon - b.lon) < 1e-7) pts.pop();
    }
    const defName = isArea ? 'Область' : 'Маршрут';
    const name = (el('trkName').value || '').trim() || defName;
    const vnames = pts.map(p => String(p.name || '').trim());
    const props = { name: name, route: !isArea, track: false, folder: name };
    if (hasLineNames(vnames)) props.vnames = vnames;
    if (TRACK.showDist) props.showDist = true;
    if (isArea) {
      props.closed = true;
      props.fillColor = TRACK.fillColor || TRACK.color || '#4fb99f';
      props.fillOpacity = Math.max(0, Math.min(1, TRACK.fillOpacity != null ? TRACK.fillOpacity : 0.25));
      ST.areaLineColor = TRACK.color || ST.areaLineColor;
      ST.areaFillColor = props.fillColor;
      ST.areaFillOpacity = props.fillOpacity;
      saveJSON('av.settings', ST);
    }
    const feat = {
      kind: isArea ? 'area' : 'line',
      coords: pts.map(p => [p.lon, p.lat]),
      color: TRACK.color,
      width: TRACK.width,
      props: props
    };
    const targetId = el('trkTarget').value;
    const L = targetId ? LAYERS.find(x => x.id === targetId) : null;
    if (L) {
      addLineToLayer(L, feat);
      toast('Добавлено в слой «' + L.name + '»');
    } else {
      const nl = addLayer(name, [feat], 'AlpineView', 0);
      nl.color = TRACK.color;
      saveLayers();
      toast((isArea ? 'Создана область «' : 'Создан слой «') + name + '»');
    }
    closeTrackPanel();
    refreshLayers(); refreshPoints(); refreshRoutes(); dirty = true; schedule();
  }

  function bindTrackPanel() {
    const btn = el('btnCreateMenu');
    if (btn) btn.onclick = e => { e.stopPropagation(); toggleCreateMenu(); };
    if (el('miRoute')) el('miRoute').onclick = () => { toggleCreateMenu(false); openTrackPanel('route'); };
    if (el('miArea')) el('miArea').onclick = () => { toggleCreateMenu(false); openTrackPanel('area'); };
    if (el('miMergeLayers')) el('miMergeLayers').onclick = () => { toggleCreateMenu(false); openMergeLayersDialog(); };
    if (el('miDuplicates')) el('miDuplicates').onclick = () => { toggleCreateMenu(false); openDuplicatesDialog(); };
    if (el('trkCancel')) el('trkCancel').onclick = () => closeTrackPanel();
    if (el('trkUndo')) el('trkUndo').onclick = () => undoTrackVertex();
    if (el('trkFinish')) el('trkFinish').onclick = () => finishTrack();
    if (el('trkShowDist')) el('trkShowDist').onchange = e => {
      if (!TRACK) return;
      TRACK.showDist = !!e.target.checked;
      dirty = true; schedule();
    };
    if (el('trkAddNamed')) el('trkAddNamed').onclick = () => {
      if (!TRACK) return;
      vertexNameDialog(v => {
        if (!TRACK) return;
        addTrackVertex(v);
        toast('Точка «' + v.name + '» добавлена');
      });
    };
    if (el('trkColor')) el('trkColor').oninput = e => {
      if (!TRACK) return;
      TRACK.color = e.target.value; dirty = true; schedule();
    };
    if (el('trkStyle')) el('trkStyle').onchange = e => {
      if (!TRACK) return;
      TRACK.style = e.target.value; dirty = true; schedule();
    };
    if (el('trkWidth')) el('trkWidth').oninput = e => {
      if (!TRACK) return;
      TRACK.width = parseFloat(e.target.value) || 4; dirty = true; schedule();
    };
    if (el('trkFill')) el('trkFill').oninput = e => {
      if (!TRACK) return;
      TRACK.fillColor = e.target.value; dirty = true; schedule();
    };
    if (el('trkFillOpacity')) el('trkFillOpacity').oninput = e => {
      if (!TRACK) return;
      TRACK.fillOpacity = clamp((parseFloat(e.target.value) || 0) / 100, 0, 1);
      dirty = true; schedule();
    };
    document.addEventListener('click', e => {
      const p = el('createMenuPanel');
      if (p && !p.classList.contains('hidden') && !e.target.closest('.appmenu')) toggleCreateMenu(false);
    });
  }

  /* ============================ настройки UI ============================ */
  function syncSettingsUI() {
    el('setCs').value = ST.cs;
    el('setUnits').value = ST.units;
    el('setPointSize').value = ST.pointSize;
    el('setLineWidth').value = ST.lineWidth || 2;
    el('setMarkColor').value = ST.markColor || '#e0a03a';
    el('setLabels').checked = !!ST.labels;
    el('setGrid').checked = !!ST.showGrid;
    el('setGridStep').value = ST.gridStep;
    el('setGridWidth').value = ST.gridWidth || 1;
    el('setCenterDot').checked = ST.centerDot !== false;
    el('setCenterSize').value = ST.centerSize || 6;
    el('setCenterColor').value = ST.centerColor || '#ff4d4d';
    el('setRings').checked = !!ST.rings;
    el('setRingStep').value = String(ST.ringStep || 0);
    el('setRingCount').value = ST.ringCount || 4;
    el('setRingColor').value = ST.ringColor || '#e0a03a';
    el('setRingWidth').value = ST.ringWidth || 1.2;
  }

  function bindSettings() {
    const onChange = () => { saveJSON('av.settings', ST); refreshLayers(); updateHud(); updateMeasure(); dirty = true; schedule(); };
    el('setCs').onchange = e => { ST.cs = e.target.value; onChange(); };
    el('setUnits').onchange = e => { ST.units = e.target.value; onChange(); };
    el('setPointSize').oninput = e => { ST.pointSize = parseInt(e.target.value, 10) || 6; onChange(); };
    el('setLineWidth').oninput = e => { ST.lineWidth = parseFloat(e.target.value) || 2; onChange(); };
    el('setMarkColor').oninput = e => { ST.markColor = e.target.value; onChange(); };
    el('setLabels').onchange = e => { ST.labels = e.target.checked; onChange(); };
    el('setGrid').onchange = e => { ST.showGrid = e.target.checked; gridCache.key = ''; onChange(); };
    el('setGridStep').oninput = e => { ST.gridStep = clamp(parseInt(e.target.value, 10) || 1, 1, 50); gridCache.key = ''; onChange(); };
    el('setRings').onchange = e => { ST.rings = e.target.checked; updateCursorReadout(); onChange(); };
    el('setRingStep').onchange = e => { ST.ringStep = parseFloat(e.target.value) || 0; onChange(); };
    el('setRingCount').oninput = e => { ST.ringCount = clamp(parseInt(e.target.value, 10) || 4, 1, 8); onChange(); };
    el('setRingColor').oninput = e => { ST.ringColor = e.target.value; onChange(); };
    el('setGridWidth').oninput = e => { ST.gridWidth = parseFloat(e.target.value) || 1; onChange(); };
    el('setRingWidth').oninput = e => { ST.ringWidth = parseFloat(e.target.value) || 1.2; onChange(); };
    el('setCenterDot').onchange = e => { ST.centerDot = e.target.checked; onChange(); };
    el('setCenterSize').oninput = e => { ST.centerSize = clamp(parseInt(e.target.value, 10) || 6, 2, 24); onChange(); };
    el('setCenterColor').oninput = e => { ST.centerColor = e.target.value; onChange(); };

    el('btnReset').onclick = () => {
      if (!confirm('Сбросить настройки к исходным?')) return;
      ST = JSON.parse(JSON.stringify(DEFAULTS));
      saveJSON('av.settings', ST);
      syncSettingsUI(); seedMaps(); refreshMaps(); gridCache.key = '';
      refreshLayers(); updateHud(); dirty = true; schedule();
      toast('Настройки сброшены');
    };
  }

  /* ============================ источники карт ============================ */
  function syncOnlineSelect() {
    const sel = el('onlineSel');
    if (!sel) return;
    sel.innerHTML = '';
    for (const s of SOURCES) {
      if (s.hidden) continue;
      const o = document.createElement('option');
      o.value = s.id; o.textContent = s.name;
      sel.appendChild(o);
    }
    if (sel.options.length) sel.selectedIndex = 0;
  }

  // онлайн-карты убраны из интерфейса
  function seedMaps() { }

  // карты .mbtiles, уже зарегистрированные в программе, попадают в список сами
  // одна карта — одна запись в списке: id из реестра, а при смене пути id переезжает
  // возвращает { m, existed }: existed — такая карта уже была в списке
  function upsertMbtMap(rec) {
    let m = MAPS.find(x => x.kind === 'mbtiles' && x.mid === rec.id);
    if (!m) {
      m = MAPS.find(x => x.kind === 'mbtiles' && x.name === rec.name &&
        x.minzoom === rec.minzoom && x.maxzoom === rec.maxzoom);
    }
    if (m) {
      m.mid = rec.id; m.name = rec.name;
      m.minzoom = rec.minzoom; m.maxzoom = rec.maxzoom; m.bounds = rec.bounds;
      return { m: m, existed: true };
    }
    m = {
      id: uid(), kind: 'mbtiles', mid: rec.id, name: rec.name,
      minzoom: rec.minzoom, maxzoom: rec.maxzoom, bounds: rec.bounds,
      opacity: 1, visible: false
    };
    MAPS.push(m);
    return { m: m, existed: false };
  }

  async function pullMbtiles() {
    try {
      const j = await (await fetch('/api/mbtiles')).json();
      const reg = j.maps || [];
      const known = {};
      for (const r of reg) known[r.id] = r;
      let changed = false;
      // выкидываем записи, которых больше нет в реестре (файл убрали или путь устарел)
      if (reg.length) {
        const before = MAPS.length;
        MAPS = MAPS.filter(m => m.kind !== 'mbtiles' || known[m.mid] || MBT_DROPPED.indexOf(m.mid) >= 0);
        if (MAPS.length !== before) changed = true;
      }
      // одна запись на карту: одинаковые mid больше не дублируются
      const seen = {};
      MAPS = MAPS.filter(m => {
        if (m.kind !== 'mbtiles') return true;
        if (seen[m.mid]) { changed = true; return false; }
        seen[m.mid] = 1;
        return true;
      });
      for (const rec of reg) {
        if (MBT_DROPPED.indexOf(rec.id) >= 0) continue;
        const before = MAPS.length;
        const res = upsertMbtMap(rec);
        if (MAPS.length !== before) changed = true;
        else if (res.m.mid !== rec.id) changed = true;
      }
      if (changed) { saveMaps(); refreshMaps(); dirty = true; schedule(); }
    } catch (e) { /* сервер не ответил — не критично */ }
  }

  /* ============================ события UI ============================ */
  function bindUI() {
    el('btnImport').onclick = pickAndImport;
    if (el('sImport')) el('sImport').onclick = pickAndImport;
    if (el('pImport')) el('pImport').onclick = pickAndImport;
    if (el('pNewPoint')) el('pNewPoint').onclick = () => openPointDialog({ lat: view.lat, lon: view.lon });
    if (el('ptAddFolder')) el('ptAddFolder').onclick = () => {
      const name = prompt('Название папки');
      const s = String(name || '').trim();
      if (!s) return;
      if (PT_FOLDERS.indexOf(s) >= 0) { toast('Такая папка уже есть'); return; }
      PT_FOLDERS.push(s);
      PT_OPEN['u:' + s] = 1;
      saveJSON('av.ptFolders', PT_FOLDERS);
      saveJSON('av.ptsOpen', PT_OPEN);
      refreshPoints();
    };
    if (el('addMap')) el('addMap').onclick = () => el('mapInput').click();
    el('mapInput').onchange = e => { addMapFiles(e.target.files); e.target.value = ''; };
    if (el('addMbt')) el('addMbt').onclick = pickAndImport;
    el('mbtInput').onchange = e => { addMbtilesFiles(e.target.files); e.target.value = ''; };
    if (el('mbtPath')) el('mbtPath').onclick = addMbtilesByPath;
    if (el('mbtPathOk')) el('mbtPathOk').onclick = registerMbtilesPath;
    if (el('mbtPathInput')) {
      el('mbtPathInput').onkeydown = e => { if (e.key === 'Enter') registerMbtilesPath(); };
    }
    if (el('clearMaps')) el('clearMaps').onclick = () => {
      const own = MAPS.filter(m => m.kind !== 'online');
      if (!own.length) { toast('Своих карт нет'); return; }
      if (!confirm('Убрать все свои карты (' + own.length + ') из списка?')) return;
      MAPS = MAPS.filter(m => m.kind === 'online');
      saveMaps(); refreshMaps(); dirty = true; schedule();
    };
    el('fileInput').onchange = e => { importFiles(e.target.files); e.target.value = ''; };
    el('btnExport').onclick = exportDialog;
    bindAppMenu();
    bindTrackPanel();
    bindHelpMenu();
    bindEditPanel();
    el('ptsFilter').oninput = refreshPoints;
    bindRoutesTab();

    const sqFail = msg => {
      SQ = null;                    // ошибочный ввод не должен оставлять прошлую подсветку
      el('sqInfo').textContent = msg;
      toast(msg, true);
      dirty = true; schedule();
    };

    const sqApply = () => {
      const parsed = sqParse(el('sqInput').value);
      if (!parsed) {
        sqFail('Нужны 4 цифры квадрата (например 3550) или 4 цифры, тире и клетка 1–9 (3550-4).');
        return;
      }
      const res = sqBuild(parsed.code);
      if (!res) { sqFail('Квадрат ' + parsed.code + ' не найден.'); return; }
      SQ = res;
      // режим определяется вводом: есть клетка — ищем по улитке, нет — обычный квадрат
      if (parsed.cell) {
        SQ.cell = sqCell(res, parsed.cell);
        centerOn(SQ.cell.lat, SQ.cell.lon);
      } else {
        SQ.cell = null;
        centerOn(res.lat, res.lon);
      }
      const part = SQ.cell
        ? ' · улитка ' + SQ.cell.n + ' (' + SQ.cell.pos + '): X ' + sqFmtM(SQ.cell.x0) + '…' + sqFmtM(SQ.cell.x1) +
          ', Y ' + sqFmtM(SQ.cell.y0) + '…' + sqFmtM(SQ.cell.y1)
        : '';
      el('sqInfo').textContent = 'Квадрат ' + parsed.code + ': X ' + sqFmtM(res.x0) + '…' + sqFmtM(res.x1) +
        ', Y ' + sqFmtM(res.y0) + '…' + sqFmtM(res.y1) + part;
      dirty = true; schedule();
    };
    const sqIsReady = () => {
      const v = el('sqInput').value.trim();
      return /^\d{4}$/.test(v) || /^\d{4}\s*[-–—]\s*[1-9]$/.test(v);
    };
    let sqTimer = 0;
    el('sqFind').onclick = sqApply;
    el('sqInput').oninput = () => {
      clearTimeout(sqTimer);
      sqTimer = setTimeout(() => {
        if (sqIsReady()) { sqApply(); return; }
        if (SQ) { SQ = null; dirty = true; schedule(); }   // недописанный ввод снимает старую подсветку
      }, 400);
    };
    el('sqInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); sqApply(); } };
    el('sqClear').onclick = () => {
      SQ = null;
      el('sqInfo').textContent = 'Квадрат 1×1 км по километровой сетке СК-42: первые две цифры — 3-я и 4-я цифры X, вторые две — 3-я и 4-я цифры Y.';
      dirty = true; schedule();
    };

    el('btnGoto').onclick = () => {
      const v = el('gotoInput').value.trim();
      if (!v) return;
      const m = v.split(/[;,\s]+/).filter(Boolean);
      let res = null;
      if (ST.cs === 'wgs84') res = Geo.fromParts({ lat: m[0], lon: m[1] }, ST);
      else if (ST.cs === 'utm') res = Geo.fromParts({ zone: m[0], e: m[1], n: m[2] }, ST);
      else if (m.length >= 3) res = Geo.fromParts({ x: m[0], y: m[1], zone: m[2] }, ST);
      else res = Geo.fromParts({ x: m[0], y: m[1] }, ST);
      if (!res) { toast('Не понял координаты', true); return; }
      centerOn(res.lat, res.lon);
      toast('Переход: ' + Geo.short(res.lat, res.lon, ST));
    };

    el('hudClear').onclick = () => setTarget(null);
    el('hudPoint').onclick = () => {
      if (!TARGET) return;
      const L = USER();
      const f = { kind: 'point', coords: [TARGET.lon, TARGET.lat], props: { name: 'Цель', desc: Geo.format(TARGET.lat, TARGET.lon, ST) } };
      L.features.push(f);
      touchLayer(L);
      saveLayers(); refreshLayers(); refreshPoints(); dirty = true; schedule();
      toast('Точка создана по цели');
    };

    document.querySelectorAll('.tabs button').forEach(b => {
      b.onclick = () => {
        document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
        for (const t of ['layers', 'points', 'routes', 'settings']) {
          const body = el('tab-' + t);
          if (body) body.classList.toggle('hidden', t !== b.dataset.tab);
        }
        if (b.dataset.tab === 'points') refreshPoints();
        if (b.dataset.tab === 'routes') refreshRoutes();
        refreshRefOptions();
      };
    });

    document.addEventListener('keydown', e => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
      if (e.key === '+' || e.key === '=') { zoomBy(1); e.preventDefault(); }
      else if (e.key === '-' || e.key === '_') { zoomBy(-1); e.preventDefault(); }
      else if (e.key === 'Escape') {
        hideMenu();
        toggleCreateMenu(false);
        el('modalRoot').classList.add('hidden');
        if (TRACK) closeTrackPanel();
        if (EDIT) { stopLineEdit(true); toast('Правка отменена'); }
        if (measure) { measure = null; mode = null; cv.classList.remove('cross'); updateMeasure(); dirty = true; schedule(); }
        selected = null; dirty = true; schedule();
      }
    });

    // перетаскивание файлов
    const viewEl = el('view');
    let dragDepth = 0;
    viewEl.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; el('drop').classList.remove('hidden'); });
    viewEl.addEventListener('dragover', e => { e.preventDefault(); });
    viewEl.addEventListener('dragleave', e => { dragDepth--; if (dragDepth <= 0) el('drop').classList.add('hidden'); });
    viewEl.addEventListener('drop', e => {
      e.preventDefault(); dragDepth = 0; el('drop').classList.add('hidden');
      if (e.dataTransfer.files && e.dataTransfer.files.length) importFiles(e.dataTransfer.files);
    });
  }

  /* ============================ запуск ============================ */
  /* ============================ поиск ============================ */
  /* ---- скрытие точек и папок (из списка они не пропадают) ---- */
  function hidSet(L) {
    if (!(L.hidSet instanceof Set)) L.hidSet = new Set(L.hid || []);
    return L.hidSet;
  }

  function hgroupSet(L) {
    if (!(L.hgSet instanceof Set)) L.hgSet = new Set(L.hg || []);
    return L.hgSet;
  }

  function pathKey(path) { return (path || []).join('\u0001'); }

  function folderHidden(L, f) {
    const hs = L.hgSet;
    if (!hs || !hs.size) return false;
    if (L.cdata) return false;              // у компактных слоёв считаем по индексу группы
    const p = (f && f.props && f.props.path) || [];
    return p.length ? hs.has(pathKey(p)) : false;
  }

  function pointHidden(L, f, idx) {
    if (f && f.hidden) return true;
    if (L.hidSet && L.hidSet.size && idx != null && L.hidSet.has(idx)) return true;
    return folderHidden(L, f);
  }

  // индексы групп компактного слоя по пути папки
  function groupIdsByPath(L, path) {
    const key = pathKey(path), out = [];
    const gs = (L.cdata && L.cdata.groups) || [];
    for (let i = 0; i < gs.length; i++) if (pathKey(gs[i]) === key) out.push(i);
    return out;
  }

  function folderIsHidden(L, path) {
    const hs = hgroupSet(L);
    if (!hs.size) return false;
    if (L.cdata) return groupIdsByPath(L, path).some(i => hs.has(i));
    return hs.has(pathKey(path));
  }

  function toggleFolderHidden(L, path) {
    const hs = hgroupSet(L);
    if (L.cdata) {
      const ids = groupIdsByPath(L, path);
      if (!ids.length) return;
      if (ids.some(i => hs.has(i))) ids.forEach(i => hs.delete(i));
      else ids.forEach(i => hs.add(i));
      L.hg = [...hs];
    } else {
      const key = pathKey(path);
      if (hs.has(key)) hs.delete(key); else hs.add(key);
      L.hg = [...hs];
    }
  }

  function togglePointHidden(L, f) {
    const ids = ptSameIdxs(L, f);
    if (!ids.length) return;
    if (L.cdata) {
      const hs = hidSet(L);
      const hidden = ids.every(i => hs.has(i));
      for (const i of ids) { if (hidden) hs.delete(i); else hs.add(i); }
      L.hid = [...hs];
    } else {
      const hidden = ids.every(i => L.features[i] && L.features[i].hidden);
      for (const i of ids) if (L.features[i]) L.features[i].hidden = !hidden;
    }
  }

  function renderSearch() {
      const inp = el('gSearch'), box = el('gResults');
      if (!inp || !box) return;
      const q = inp.value.trim().toLowerCase();
      if (!q) { box.innerHTML = ''; box.classList.add('hidden'); return; }
      const res = [];
      // ищем по всем слоям, даже скрытым: в списке точек они видны
      for (const L of LAYERS) {
        const cd = L.cdata;
        if (cd) {
          for (let i = 0; i < cd.n; i++) {
            const nm = cd.pn[i] || '';
            const path = (cd.groups && cd.groups[cd.gi[i]]) || [];
            const hex = (cd.colors && cd.colors[cd.ci[i]]) || L.color;
            const folder = PT_RNAME[path[path.length - 1]] || path[path.length - 1] || '';
            const clr = colorName(hex);
            const hay = (nm + ' ' + folder + ' ' + clr).toLowerCase();
            if (hay.indexOf(q) < 0) continue;
            res.push({ f: L.features[i], L: L, nm: nm || '(без названия)',
              folder: folder, color: clr, hex: hex });
            if (res.length >= 60) break;
          }
        } else {
          for (const f of L.features) {
            if (!f || f.kind !== 'point') continue;
            const p = f.props || {};
            const hay = ((p.name || '') + ' ' + (p.folder || '')).toLowerCase();
            if (hay.indexOf(q) < 0) continue;
            res.push({ f: f, L: L, nm: p.name || '(без названия)', folder: p.folder || '' });
            if (res.length >= 60) break;
          }
        }
        if (res.length >= 60) break;
      }
      box.innerHTML = '';
      if (!res.length) {
        box.innerHTML = '<div class="empty">Ничего не найдено</div>';
        box.classList.remove('hidden');
        return;
      }
      for (const r of res) {
        const d = document.createElement('div');
        d.className = 'item';
        const extra = [];
        if (r.folder) extra.push(r.folder);
        if (r.color) extra.push(r.color);
        d.innerHTML = (r.hex ? '<span class="col" style="background:' + r.hex + '"></span>' : '') +
          '<span class="nm">' + escapeHTML(r.nm) +
          (extra.length ? ' <span class="sub">' + escapeHTML(extra.join(' · ')) + '</span>' : '') +
          '</span>';
        d.onclick = () => {
          selected = r.f;
          if (r.f.coords && r.f.coords.length) goToPoint(r.f.coords[1], r.f.coords[0]);
          box.classList.add('hidden');
          dirty = true; schedule();
          showFeature(r.f, r.L);
        };
        box.appendChild(d);
      }
      box.classList.remove('hidden');
    }

  function bindGlobalSearch() {
    const inp = el('gSearch'), box = el('gResults');
    if (!inp || !box) return;


    inp.oninput = renderSearch;
    inp.onfocus = () => { if (inp.value.trim()) renderSearch(); };
    inp.onkeydown = e => {
      if (e.key === 'Escape') { inp.value = ''; renderSearch(); inp.blur(); }
      if (e.key === 'Enter') {
        const first = box.querySelector('.item');
        if (first) first.click();
      }
    };
    document.addEventListener('click', e => {
      if (!e.target.closest('.searchwrap')) box.classList.add('hidden');
    });
    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault(); inp.focus(); inp.select();
      }
    });
  }

  // ранее импортированные большие слои лежали целиком в localStorage и забивали его
  function migrateHeavyLayers() {
    let changed = false;
    for (const L of LAYERS) {
      if (!Array.isArray(L.features)) continue;
      if (!L.heavy && L.features.length > 4000) {
        L.heavy = L.features.length; L.compact = 1;
        saveLayerFile(L);
        changed = true;
      }
    }
    if (changed) saveLayers();
    return changed;
  }

  async function pullUIState() {
    try {
      const j = await (await fetch('/api/state')).json();
      const st = j.state || {};
      // состояние из файла программы — главное: иначе в профиле окна остаётся
      // старая копия списка слоёв и часть точек «теряется» при запуске
      for (const k of Object.keys(st)) {
        // слои из профиля окна не выбрасываем: иначе после перезапуска
        // пропадали те, что ещё не попали в файл состояния
        if (k === 'av.layers') {
          try {
            const fileL = JSON.parse(st[k] || '[]');
            const own = JSON.parse(localStorage.getItem(k) || '[]');
            const dead = deletedLayerIds();
            const alive = fileL.filter(L => L && !dead.has(L.id));
            const ids = new Set(alive.map(L => L && L.id));
            const extra = own.filter(L => L && L.id && !ids.has(L.id) && !dead.has(L.id));
            localStorage.setItem(k, JSON.stringify(alive.concat(extra)));
            continue;
          } catch (e) {}
        }
        localStorage.setItem(k, st[k]);
      }
    } catch (e) {}
  }

  // состояние из файла попадает в localStorage уже после чтения массивов,
  // поэтому их надо перечитать — иначе окно показывало старый список слоёв
  function reloadStateFromStorage() {
    const ls = loadJSON('av.layers', null);
    if (Array.isArray(ls)) {
      LAYERS = ls;
      for (const L of LAYERS) if (!Array.isArray(L.features)) L.features = [];
    }
    const maps = loadJSON('av.maps', null);
    if (Array.isArray(maps)) MAPS = maps;
    const st = loadJSON('av.settings', null);
    if (st) ST = mergeDeep(JSON.parse(JSON.stringify(DEFAULTS)), st);
    const v = loadJSON('av.view', null);
    if (v && typeof v === 'object') Object.assign(view, v);
  }

  function pushUIState(onHide) {
    try {
      // слои берём из памяти: иначе в файл может уйти устаревший список
      try { localStorage.setItem('av.layers', JSON.stringify(lightLayers())); } catch (e) {}
      const st = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.slice(0, 3) === 'av.') st[k] = localStorage.getItem(k);
      }
      // важное: слой мог не поместиться в localStorage — берём актуальный список из памяти
      st['av.layers'] = JSON.stringify(lightLayers());
      const body = JSON.stringify({ state: st });
      // sendBeacon молча теряет данные больше ~64 КБ — обычное состояние с точками
      // весит больше, поэтому при закрытии шлём только если небольшое
      if (onHide && navigator.sendBeacon && body.length < 60000) {
        navigator.sendBeacon('/api/state', new Blob([body], { type: 'application/json' }));
      } else {
        fetch('/api/state', { method: 'POST', body,
                              headers: { 'Content-Type': 'application/json' } }).catch(() => {});
      }
    } catch (e) {}
  }

  window.__flushState = pushUIState;

  async function init() {
    bootStep(10, 'Подготовка интерфейса…');
    bindUI();
    syncSettingsUI();
    bindSettings();
    bindGlobalSearch();
    resize();
    migrateHeavyLayers();
    bootStep(22, 'Чтение карт…');
    try {
      const j = await (await fetch('/api/sources')).json();
      SOURCES = j.sources || [];
    } catch (e) {
      SOURCES = [{ id: 'osm', name: 'OpenStreetMap', max: 19, attr: '' }];
    }
    syncOnlineSelect();
    seedMaps();
    pullMbtiles();
    refreshLayers();
    refreshMaps();
    bootStep(34, 'Загрузка точек…');
    await restoreLayers((done, total, mega) => {
      const pct = 34 + 58 * (done / Math.max(1, total));
      bootStep(pct, 'Слой ' + done + ' из ' + total + ' · ' + fmtMB(mega * 1048576));
    });
    updateHud();
    updateMeasure();
    dirty = true;
    schedule();
    bootStep(97, 'Отрисовка карты…');
    setTimeout(bootDone, 220);
    setTimeout(queueUIState, 2000);
    setTimeout(async () => {
      try {
        const j = await (await fetch('/api/startfile')).json();
        if (j && j.path) openProject(j.path);
      } catch (e) { /* нечего открывать */ }
    }, 900); // фиксируем фактическое состояние окна в файл
    setInterval(() => { if (!raf) schedule(); }, 900);
    setTimeout(() => checkUpdates(false), 5000); // подстраховка на случай пропущенной отрисовки
  }

  window.addEventListener('pagehide', () => pushUIState(true));
  window.addEventListener('beforeunload', () => pushUIState(true));
  (async () => {
    try {
      bootStep(6, 'Чтение состояния…');
      await pullUIState();
      reloadStateFromStorage();
      await init();
    } catch (e) {
      bootStep(100, 'Ошибка запуска: ' + e.message);
      setTimeout(bootDone, 900);
      try { toast('Ошибка запуска: ' + e.message, true); } catch (_) {}
    }
  })();
})();

