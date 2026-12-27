/* Транспортный слой Tauri: подменяет HTTP-вызовы к /api/* на команды Rust.
   Логика интерфейса (app.js) не меняется. */
(function () {
  'use strict';
  const tauri = window.__TAURI__ || {};
  const core = tauri.core || {};
  const invoke = core.invoke ? core.invoke.bind(core) : null;
  if (!invoke) {
    console.error('Tauri API недоступен');
    return;
  }
  const PROTO_BASE = 'http://avapi.localhost';

  function enc(s) { return new TextEncoder().encode(s); }

  async function bytesOf(body) {
    if (body == null) return new Uint8Array(0);
    if (typeof body === 'string') return enc(body);
    if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return enc(String(body));
  }

  function headerGet(headers, name) {
    if (!headers) return '';
    if (typeof headers.get === 'function') return headers.get(name) || '';
    const low = name.toLowerCase();
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === low) return headers[k];
    }
    return '';
  }

  function makeResponse(resp) {
    const text = resp && typeof resp.body === 'string' ? resp.body : '';
    return new Response(text, {
      status: (resp && resp.status) || 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  async function callJson(method, url, bodyText) {
    const u = new URL(url, location.href);
    const resp = await invoke('api_call', {
      method: method,
      path: u.pathname,
      query: u.search.replace(/^\?/, ''),
      body: bodyText || ''
    });
    return makeResponse(resp);
  }

  // --- fetch ---------------------------------------------------------------
  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    let u;
    try { u = new URL(url, location.href); } catch (e) { u = null; }
    const isApi = u && (url.startsWith('/api/') || u.host === 'tauri.localhost' || u.host === 'localhost') && u.pathname.startsWith('/api/');
    if (isApi) {
      const p = u.pathname;
      if (p === '/api/tile' || p === '/api/mbtile' || p === '/api/raster') {
        if (origFetch) return origFetch(PROTO_BASE + p.replace(/^\/api/, '') + u.search, init);
      }
      const method = ((init && init.method) || 'GET').toUpperCase();
      const hdrs = init && init.headers;
      if (method === 'POST' && p === '/api/mbtiles' && init && init.body != null) {
        const ct = String(headerGet(hdrs, 'Content-Type')).toLowerCase();
        if (!ct.includes('application/json')) {
          const bytes = await bytesOf(init.body);
          const resp = await invoke('mbt_upload', bytes, { headers: { 'X-File-Name': headerGet(hdrs, 'X-File-Name') } });
          return makeResponse(resp);
        }
      }
      if (method === 'POST' && p === '/api/importraw' && init && init.body != null) {
        const bytes = await bytesOf(init.body);
        const resp = await invoke('import_raw', bytes, { headers: { 'X-File-Name': headerGet(hdrs, 'X-File-Name') } });
        return makeResponse(resp);
      }
      let bodyText = '';
      if (init && init.body != null) {
        bodyText = typeof init.body === 'string' ? init.body : new TextDecoder().decode(await bytesOf(init.body));
      }
      return callJson(method, url, bodyText);
    }
    if (origFetch) return origFetch(input, init);
    throw new Error('fetch недоступен');
  };

  // --- XMLHttpRequest ------------------------------------------------------
  class TauriXHR {
    constructor() {
      this.readyState = 0;
      this.status = 0;
      this.response = null;
      this.responseText = '';
      this.responseType = '';
      this.onload = null;
      this.onerror = null;
      this.onprogress = null;
      this.upload = { onprogress: null };
      this._headers = {};
      this._url = '';
      this._method = 'GET';
      this._aborted = false;
    }
    open(method, url) {
      this._method = method;
      this._url = url;
      this.readyState = 1;
    }
    setRequestHeader(k, v) { this._headers[k] = v; }
    getResponseHeader() { return null; }
    abort() { this._aborted = true; }
    _fireProgress(loaded, total) {
      if (this.onprogress) {
        try { this.onprogress({ lengthComputable: total > 0, loaded: loaded, total: total }); } catch (e) {}
      }
    }
    _fireUpload(loaded, total) {
      const u = this.upload && this.upload.onprogress;
      if (u) {
        try { u({ lengthComputable: total > 0, loaded: loaded, total: total }); } catch (e) {}
      }
    }
    async send(body) {
      try {
        const u = new URL(this._url, location.href);
        const p = u.pathname;
        const isText = (v) => (this.responseType === 'arraybuffer');
        if (p === '/api/readfile') {
          const txt = typeof body === 'string' ? body : new TextDecoder().decode(await bytesOf(body));
          const js = JSON.parse(txt || '{}');
          const url = PROTO_BASE + '/readfile?path=' + encodeURIComponent(js.path || '');
          let resp;
          if (origFetch) resp = await origFetch(url);
          else resp = null;
          if (!resp) throw new Error('нет связи с программой');
          if (!resp.ok) { this.status = resp.status; this.readyState = 4; if (this.onload) this.onload(); return; }
          const buf = await resp.arrayBuffer();
          this._fireProgress(buf.byteLength, buf.byteLength);
          this.status = 200;
          this.response = this.responseType === 'arraybuffer' ? buf : new Uint8Array(buf);
          this.readyState = 4;
          if (this.onload) this.onload();
          return;
        }
        if (p === '/api/importraw' || p === '/api/projsave') {
          const bytes = await bytesOf(body);
          const total = bytes.byteLength;
          this._fireUpload(0, total);
          let resp;
          if (p === '/api/importraw') {
            this._fireUpload(total, total);
            resp = await invoke('import_raw', bytes, { headers: { 'X-File-Name': this._headers['X-File-Name'] || this._headers['x-file-name'] || '' } });
          } else {
            this._fireUpload(total, total);
            resp = await invoke('projsave_raw', bytes, {
              headers: {
                'X-Save-Path': this._headers['X-Save-Path'] || this._headers['x-save-path'] || '',
                'X-Project-Encoded': this._headers['X-Project-Encoded'] || this._headers['x-project-encoded'] || ''
              }
            });
          }
          this.status = (resp && resp.status) || 200;
          this.responseText = (resp && resp.body) || '';
          this.response = this.responseText;
          this.readyState = 4;
          if (this.onload) this.onload();
          return;
        }
        let layoutBody = '';
        if (body != null) layoutBody = typeof body === 'string' ? body : new TextDecoder().decode(await bytesOf(body));
        const resp = await invoke('api_call', {
          method: this._method.toUpperCase(),
          path: p,
          query: u.search.replace(/^\?/, ''),
          body: layoutBody
        });
        this.status = (resp && resp.status) || 200;
        this.responseText = (resp && resp.body) || '';
        this.response = this.responseText;
        this.readyState = 4;
        if (this.onload) this.onload();
      } catch (e) {
        this.status = 0;
        if (this.onerror) this.onerror(e);
      }
    }
  }
  window.XMLHttpRequest = TauriXHR;

  // --- <img src="/api/..."> -------------------------------------------------
  try {
    const desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
    if (desc && desc.set) {
      Object.defineProperty(HTMLImageElement.prototype, 'src', {
        set: function (v) {
          if (typeof v === 'string' && (v.startsWith('/api/tile') || v.startsWith('/api/mbtile') || v.startsWith('/api/raster'))) {
            v = PROTO_BASE + v.replace(/^\/api/, '');
          }
          desc.set.call(this, v);
        },
        get: function () { return desc.get.call(this); }
      });
    }
  } catch (e) { console.error('img src patch failed', e); }

  // --- sendBeacon ----------------------------------------------------------
  try {
    navigator.sendBeacon = function (url, data) {
      window.fetch(url, { method: 'POST', body: data, headers: { 'Content-Type': 'application/json' } }).catch(() => {});
      return true;
    };
  } catch (e) {}
})();
