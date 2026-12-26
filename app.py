#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AlpineView — просмотр карт, треков, точек и маршрутов на Windows.

Один процесс, без внешних зависимостей: локальный сервер отдаёт интерфейс,
кэширует тайлы карт на диск и разбирает файлы данных.
"""
import base64
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
import zlib
from collections import OrderedDict
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs, unquote

import parsers

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    except Exception:
        pass

TITLE = 'AlpineView'
# номер сборки: он же версия программы и метка кэша (?v=) в интерфейсе.
# при любом изменении web-файлов увеличиваем BUILD на 1 — версия станет 0.<BUILD>
BUILD = 85
VERSION = '0.%d' % BUILD
BASE = os.path.dirname(os.path.abspath(__file__))


def web_dir():
    if getattr(sys, 'frozen', False):
        return os.path.join(getattr(sys, '_MEIPASS', BASE), 'web')
    return os.path.join(BASE, 'web')


def app_dir():
    """Папка рядом с exe (или с app.py при запуске из исходников)."""
    if getattr(sys, 'frozen', False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return BASE


_T0 = time.time()


def _mark(name):
    """Отметка времени запуска (только при AV_BOOT_LOG=1)."""
    if os.environ.get('AV_BOOT_LOG') != '1':
        return
    try:
        base = os.path.dirname(os.path.abspath(sys.executable)) if getattr(sys, 'frozen', False) else BASE
        with open(os.path.join(base, 'boot-log.txt'), 'a', encoding='utf-8') as f:
            f.write('%.2f %s\n' % (time.time() - _T0, name))
    except Exception:
        pass


# файл проекта, открытый двойным щелчком (ассоциация .avp)
PENDING_OPEN = {'path': ''}
PENDING_LOCK = threading.Lock()


def set_pending(path):
    with PENDING_LOCK:
        PENDING_OPEN['path'] = path or ''


def take_pending():
    with PENDING_LOCK:
        p = PENDING_OPEN['path']
        PENDING_OPEN['path'] = ''
    return p


def argv_project():
    for a in sys.argv[1:]:
        if a.lower().endswith('.avp') and os.path.isfile(a):
            return os.path.abspath(a)
    return ''


def writable(path):
    try:
        os.makedirs(path, exist_ok=True)
        probe = os.path.join(path, '.w_test')
        with open(probe, 'w') as f:
            f.write('1')
        os.remove(probe)
        return True
    except OSError:
        return False


# Портативный режим: данные лежат рядом с программой, флешка сохраняет всё.
_portable = os.path.join(app_dir(), 'AlpineView-data')
DATA_DIR = os.environ.get('ALPINEVIEW_DATA') or (
    _portable if writable(_portable) else os.path.join(
        os.environ.get('LOCALAPPDATA') or os.path.expanduser('~'), 'AlpineView'))
CACHE_DIR = os.path.join(DATA_DIR, 'cache')
os.makedirs(CACHE_DIR, exist_ok=True)
MAPS_DIR = os.path.join(DATA_DIR, 'maps')
os.makedirs(MAPS_DIR, exist_ok=True)
LAYERS_DIR = os.path.join(DATA_DIR, 'layers')
os.makedirs(LAYERS_DIR, exist_ok=True)

# больше этого через браузер не льём: такой файл указывают кнопкой «По пути…»
MBT_UPLOAD_LIMIT = 2 * 1073741824

UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AlpineView/%s' % VERSION)

# ------------------------------------------------------------ обновления
UPDATE_MANIFEST = ('https://github.com/Edentorum/alpineview/releases/'
                   'latest/download/update.json')
UPDATE_STATE = {'running': False, 'done': 0, 'total': 0, 'error': '',
                'file': '', 'launched': False}
UPDATE_LOCK = threading.Lock()


def _ver_tuple(v):
    nums = re.findall(r'\d+', str(v or ''))
    return tuple(int(x) for x in nums[:4]) if nums else (0,)


def update_check():
    req = urllib.request.Request(UPDATE_MANIFEST,
                                 headers={'User-Agent': UA, 'Cache-Control': 'no-cache'})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            raw = r.read().decode('utf-8-sig', 'replace')
        data = json.loads(raw)
    except Exception as e:
        return {'ok': False, 'error': str(e), 'current': VERSION}
    latest = str(data.get('version') or '').strip()
    if not latest:
        return {'ok': False, 'error': 'в файле обновления нет версии', 'current': VERSION}
    try:
        size = int(data.get('size') or 0)
    except (TypeError, ValueError):
        size = 0
    return {'ok': True, 'current': VERSION, 'latest': latest,
            'isNewer': _ver_tuple(latest) > _ver_tuple(VERSION),
            'url': data.get('url') or '', 'notes': data.get('notes') or '',
            'changes': data.get('changes') if isinstance(data.get('changes'), list) else [],
            'sha256': str(data.get('sha256') or '').lower(), 'size': size}


def update_download():
    with UPDATE_LOCK:
        if UPDATE_STATE['running']:
            return
        UPDATE_STATE.update({'running': True, 'done': 0, 'total': 0,
                             'error': '', 'file': '', 'launched': False})
    info = update_check()
    if not info.get('ok') or not info.get('url'):
        with UPDATE_LOCK:
            UPDATE_STATE.update({'running': False,
                                 'error': info.get('error') or 'нет ссылки на установщик'})
        return
    name = os.path.basename(urlparse(info['url']).path) or ('AlpineView-Setup-%s.exe' % info['latest'])
    if not name.lower().endswith('.exe'):
        name += '.exe'
    dst = os.path.join(tempfile.gettempdir(), name)
    tmp = dst + '.part'
    try:
        req = urllib.request.Request(info['url'], headers={'User-Agent': UA})
        with urllib.request.urlopen(req, timeout=60) as r, open(tmp, 'wb') as f:
            total = int(r.headers.get('Content-Length') or info.get('size') or 0)
            with UPDATE_LOCK:
                UPDATE_STATE['total'] = total
            done = 0
            while True:
                chunk = r.read(65536)
                if not chunk:
                    break
                f.write(chunk)
                done += len(chunk)
                with UPDATE_LOCK:
                    UPDATE_STATE['done'] = done
        os.replace(tmp, dst)
        if info.get('sha256'):
            h = hashlib.sha256()
            with open(dst, 'rb') as f:
                for chunk in iter(lambda: f.read(1 << 20), b''):
                    h.update(chunk)
            if h.hexdigest().lower() != info['sha256']:
                raise ValueError('скачанный файл повреждён (не совпал хеш)')
        # установщик не должен наследовать переменные PyInstaller: иначе запущенная
        # им новая копия ищет python312.dll в уже удалённой папке _MEI
        env = {k: v for k, v in os.environ.items()
               if not (k.startswith('_PYI_') or k == '_MEIPASS')}
        subprocess.Popen([dst], env=env)
        with UPDATE_LOCK:
            UPDATE_STATE.update({'running': False, 'file': dst, 'launched': True})
        threading.Timer(2.0, lambda: os._exit(0)).start()
    except Exception as e:
        with UPDATE_LOCK:
            UPDATE_STATE.update({'running': False, 'error': str(e)})
        try:
            os.remove(tmp)
        except OSError:
            pass


SOURCES = [
    {'id': 'osm', 'name': 'OpenStreetMap', 'max': 19,
     'url': 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
     'attr': '© OpenStreetMap contributors'},
    {'id': 'topo', 'name': 'OpenTopoMap (топо)', 'max': 17,
     'url': 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
     'attr': '© OpenTopoMap, © OpenStreetMap contributors, CC-BY-SA'},
    {'id': 'esri_sat', 'name': 'Спутник (Esri)', 'max': 19,
     'url': 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
     'attr': '© Esri, Maxar, Earthstar Geographics'},
    {'id': 'esri_topo', 'name': 'Топо (Esri)', 'max': 19,
     'url': 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
     'attr': '© Esri, HERE, Garmin, USGS'},
    {'id': 'hot', 'name': 'OSM Humanitarian', 'max': 19,
     'url': 'https://a.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png',
     'attr': '© OpenStreetMap contributors, HOT'},
    {'id': 'cyclosm', 'name': 'CyclOSM (рельеф, вело)', 'max': 18,
     'url': 'https://a.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png',
     'attr': '© CyclOSM, © OpenStreetMap contributors'},
    {'id': 'yandex_sat', 'name': 'Яндекс Спутник', 'max': 18,
     'url': 'https://core-sat.maps.yandex.net/tiles?l=sat&v=3.1263&x={x}&y={y}&z={z}',
     'referer': 'https://yandex.ru/maps/', 'attr': '© Яндекс'},
    {'id': 'yandex_hyb', 'name': 'Яндекс Гибрид', 'max': 18,
     'url': 'https://core-sat.maps.yandex.net/tiles?l=sat&v=3.1263&x={x}&y={y}&z={z}',
     'referer': 'https://yandex.ru/maps/', 'overlay': 'labels',
     'attr': '© Яндекс, © Esri, HERE, Garmin'},
    # служебный слой подписей/границ поверх спутника (в списке не показывается)
    {'id': 'labels', 'name': 'Подписи', 'max': 19, 'hidden': True,
     'url': 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
     'attr': '© Esri, HERE, Garmin'},
    {'id': 'osmde', 'name': 'OpenStreetMap DE (подписи)', 'max': 18, 'hidden': True,
     'url': 'https://tile.openstreetmap.de/{z}/{x}/{y}.png',
     'attr': '© OpenStreetMap contributors'},
]
SRC_MAP = {s['id']: s for s in SOURCES}

MAGIC = {b'\x89PNG': 'image/png', b'\xff\xd8': 'image/jpeg', b'RIFF': 'image/webp'}


def guess_type(b):
    for k, v in MAGIC.items():
        if b.startswith(k):
            return v
    return 'image/png'


# ------------------------------- MBTiles -------------------------------
MBTILES_JSON = os.path.join(DATA_DIR, 'mbtiles.json')
MBT_CACHE = OrderedDict()          # LRU по объёму: память не растёт при просмотре карт
MBT_CACHE_BYTES = 0
MBT_CACHE_LIMIT = 64 * 1048576
MBT_LOCK = threading.Lock()


def mbt_registry():
    try:
        with open(MBTILES_JSON, 'r', encoding='utf-8') as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except Exception:
        return []


def mbt_save_registry(items):
    try:
        with open(MBTILES_JSON, 'w', encoding='utf-8') as f:
            json.dump(items, f, ensure_ascii=False, indent=1)
    except OSError:
        pass


def mbt_info(path):
    import sqlite3
    con = sqlite3.connect('file:%s?mode=ro' % path.replace('\\', '/'), uri=True, timeout=10)
    try:
        cur = con.cursor()
        meta = {}
        try:
            for k, v in cur.execute('select name, value from metadata'):
                meta[str(k).lower()] = v
        except Exception:
            pass
        zmin, zmax, n = cur.execute(
            'select min(zoom_level), max(zoom_level), count(*) from tiles').fetchone()
    finally:
        con.close()
    bounds = None
    if meta.get('bounds'):
        try:
            b = [float(v) for v in str(meta['bounds']).split(',')]
            if len(b) == 4:
                bounds = b
        except ValueError:
            bounds = None
    return {
        'name': meta.get('name') or os.path.splitext(os.path.basename(path))[0],
        'minzoom': int(meta.get('minzoom') or zmin or 0),
        'maxzoom': int(meta.get('maxzoom') or zmax or 0),
        'format': (meta.get('format') or 'png').lower(),
        'bounds': bounds, 'count': n,
        'attribution': meta.get('attribution') or '',
    }


def mbt_register(path, name=None):
    path = os.path.abspath(path)
    if not os.path.exists(path):
        raise ValueError('файл не найден')
    info = mbt_info(path)
    nm = name or info['name']
    items = mbt_registry()
    by_path = hashlib.sha1(path.lower().encode('utf-8')).hexdigest()[:12]
    # та же карта могла быть зарегистрирована раньше по другому пути (копия в данных,
    # исходный файл на диске) — держим один id, иначе список карт в программе «ломается»
    same = next((x for x in items if x.get('id') == by_path), None)
    if same is None:
        same = next((x for x in items
                     if x.get('name') == nm
                     and int(x.get('minzoom') or 0) == info['minzoom']
                     and int(x.get('maxzoom') or 0) == info['maxzoom']), None)
    mid = (same or {}).get('id') or by_path
    rec = {'id': mid, 'path': path, 'name': nm,
           'minzoom': info['minzoom'], 'maxzoom': info['maxzoom'],
           'bounds': info['bounds'], 'format': info['format'],
           'count': info['count'], 'attribution': info['attribution']}
    items = [x for x in items if x.get('id') != mid]
    items.append(rec)
    mbt_save_registry(items)
    return rec


def mbt_tile(mid, z, x, y):
    global MBT_CACHE_BYTES
    rec = next((r for r in mbt_registry() if r.get('id') == mid), None)
    if not rec:
        return None
    key = (mid, z, x, y)
    with MBT_LOCK:
        if key in MBT_CACHE:
            MBT_CACHE.move_to_end(key)
            return MBT_CACHE[key]
    path = rec['path']
    if not os.path.exists(path):
        return None
    z = max(int(rec.get('minzoom') or 0), min(int(rec.get('maxzoom') or 19), z))
    n = 1 << z
    if x < 0 or y < 0 or x >= n or y >= n:
        return None
    row = n - 1 - y                      # XYZ -> TMS
    import sqlite3
    data = None
    try:
        con = sqlite3.connect('file:%s?mode=ro' % path.replace('\\', '/'), uri=True, timeout=10)
        try:
            r = con.execute('select tile_data from tiles where zoom_level=? and tile_column=? '
                            'and tile_row=?', (z, x, row)).fetchone()
            data = r[0] if r else None
        finally:
            con.close()
    except Exception:
        return None
    if data is not None:
        with MBT_LOCK:
            old = MBT_CACHE.pop(key, None)
            if old is not None:
                MBT_CACHE_BYTES -= len(old)
            MBT_CACHE[key] = data
            MBT_CACHE_BYTES += len(data)
            while MBT_CACHE and MBT_CACHE_BYTES > MBT_CACHE_LIMIT:
                _, old = MBT_CACHE.popitem(last=False)
                MBT_CACHE_BYTES -= len(old)
    return data


def tile_file(src, z, x, y):
    return os.path.join(CACHE_DIR, src, str(z), str(x), '%d.tile' % y)


_TILE_TLS = threading.local()


def _tile_fetch(url, headers, timeout=15):
    """Скачать тайл, переиспользуя соединение с сервером (keep-alive) — заметно быстрее."""
    import http.client
    pools = getattr(_TILE_TLS, 'pools', None)
    if pools is None:
        pools = _TILE_TLS.pools = {}
    u = urlparse(url)
    key = (u.scheme, u.hostname, u.port)
    path = (u.path or '/') + (('?' + u.query) if u.query else '')
    for attempt in range(2):
        conn = pools.get(key)
        try:
            if conn is None:
                if u.scheme == 'https':
                    conn = http.client.HTTPSConnection(u.hostname, u.port or 443, timeout=timeout)
                else:
                    conn = http.client.HTTPConnection(u.hostname, u.port or 80, timeout=timeout)
                pools[key] = conn
            h = dict(headers)
            h['Connection'] = 'keep-alive'
            conn.request('GET', path, headers=h)
            r = conn.getresponse()
            body = r.read()
            loc = r.getheader('Location')
            status = r.status
            if status in (301, 302, 303, 307, 308) and loc:
                pools.pop(key, None)
                try: conn.close()
                except Exception: pass
                return _tile_fetch(urllib.parse.urljoin(url, loc), headers, timeout)
            if status != 200:
                raise IOError('HTTP %d' % status)
            return body
        except Exception:
            pools.pop(key, None)
            try:
                if conn is not None: conn.close()
            except Exception: pass
            conn = None
    raise IOError('не удалось скачать тайл')


def get_tile(src_id, z, x, y, offline=False):
    src = SRC_MAP.get(src_id)
    if not src:
        return None, 'no source'
    p = tile_file(src_id, z, x, y)
    if os.path.exists(p):
        try:
            with open(p, 'rb') as f:
                return f.read(), 'cache'
        except OSError:
            pass
    if offline:
        return None, 'offline'
    if z > src['max']:
        return None, 'zoom'
    url = src['url'].format(z=z, x=x, y=y)
    headers = {'User-Agent': UA,
               'Accept': 'image/png,image/jpeg,image/webp,*/*'}
    if src.get('referer'):
        headers['Referer'] = src['referer']
    try:
        data = _tile_fetch(url, headers)
    except Exception as e:
        return None, 'net: %s' % e
    if not data or len(data) < 64:
        return None, 'empty'
    try:
        os.makedirs(os.path.dirname(p), exist_ok=True)
        tmp = p + '.tmp'
        with open(tmp, 'wb') as f:
            f.write(data)
        os.replace(tmp, p)
    except OSError:
        pass
    return data, 'net'


# ------------------------------------------------------------------ офлайн
JOB = {'running': False, 'done': 0, 'total': 0, 'failed': 0, 'cancelled': False,
       'text': '', 'src': '', 'started': 0, 'finished': 0}
JOB_LOCK = threading.Lock()


def lonlat_to_tile(lon, lat, z):
    n = 2 ** z
    x = int((lon + 180.0) / 360.0 * n)
    t = lat * 3.141592653589793 / 180.0
    y = int((1.0 - (0.5 - (0.25 * __import__('math').log((1 + __import__('math').sin(t)) / (1 - __import__('math').sin(t))) / 3.141592653589793))) * n / 2.0)
    return max(0, min(n - 1, x)), max(0, min(n - 1, y))


def offline_worker(src, zmin, zmax, bbox):
    from concurrent.futures import ThreadPoolExecutor
    tiles = []
    for z in range(zmin, zmax + 1):
        x0, y0 = lonlat_to_tile(bbox[0], bbox[3], z)
        x1, y1 = lonlat_to_tile(bbox[2], bbox[1], z)
        for x in range(min(x0, x1), max(x0, x1) + 1):
            for y in range(min(y0, y1), max(y0, y1) + 1):
                tiles.append((z, x, y))
    with JOB_LOCK:
        JOB.update(running=True, done=0, total=len(tiles), failed=0, cancelled=False,
                   text='загрузка', src=src, started=time.time(), finished=0)

    def work(t):
        z, x, y = t
        with JOB_LOCK:
            if JOB['cancelled']:
                return
        data, why = get_tile(src, z, x, y, offline=False)
        if data is None and str(why).startswith('net'):
            time.sleep(0.3)
            data, why = get_tile(src, z, x, y, offline=False)
        with JOB_LOCK:
            JOB['done'] += 1
            if data is None:
                JOB['failed'] += 1
            JOB['text'] = 'z%d %d/%d' % (z, JOB['done'], JOB['total'])

    # параллельно — кеширование карты идёт в разы быстрее (как в браузере, но 8 потоков)
    with ThreadPoolExecutor(max_workers=8) as ex:
        list(ex.map(work, tiles))
    with JOB_LOCK:
        if JOB['cancelled']:
            JOB.update(running=False, text='остановлено', finished=time.time())
        else:
            JOB.update(running=False, text='готово', finished=time.time())


ELEV_FILE = os.path.join(DATA_DIR, 'elev.json')
ELEV_LOCK = threading.Lock()
ELEV_MEM = {}


def _elev_load():
    if ELEV_MEM:
        return ELEV_MEM
    try:
        with open(ELEV_FILE, 'r', encoding='utf-8') as f:
            ELEV_MEM.update(json.load(f))
    except Exception:
        pass
    return ELEV_MEM


def elevation(lat, lon):
    """Высота из открытого API Open-Meteo (SRTM/Copernicus), с кэшем на диск."""
    key = '%.4f,%.4f' % (lat, lon)
    with ELEV_LOCK:
        cache = _elev_load()
        if key in cache:
            return cache[key]
    url = ('https://api.open-meteo.com/v1/elevation?latitude=%.5f&longitude=%.5f'
           % (lat, lon))
    try:
        req = urllib.request.Request(url, headers={'User-Agent': UA})
        with urllib.request.urlopen(req, timeout=8) as r:
            js = json.loads(r.read().decode('utf-8'))
        val = float(js['elevation'][0])
    except Exception:
        return None
    with ELEV_LOCK:
        cache = _elev_load()
        cache[key] = val
        if len(cache) > 50000:
            for k in list(cache)[:10000]:
                cache.pop(k, None)
        try:
            tmp = ELEV_FILE + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(cache, f)
            os.replace(tmp, ELEV_FILE)
        except OSError:
            pass
    return val


def cache_stats():
    n = 0
    size = 0
    for root, _dirs, files in os.walk(CACHE_DIR):
        for f in files:
            if f.endswith('.tile'):
                n += 1
                try:
                    size += os.path.getsize(os.path.join(root, f))
                except OSError:
                    pass
    return n, size


PICK_LOCK = threading.Lock()
STATE_FILE = os.path.join(DATA_DIR, 'ui-state.json')


def ui_state():
    try:
        with open(STATE_FILE, 'r', encoding='utf-8') as f:
            return json.load(f) or {}
    except Exception:
        return {}


def ui_state_set(key, value):
    st = ui_state()
    st[key] = value
    try:
        with open(STATE_FILE, 'w', encoding='utf-8') as f:
            json.dump(st, f, ensure_ascii=False)
    except Exception:
        pass


def last_dir(kind):
    """Папка, с которой начинать диалог: помним последнюю для открытия и сохранения."""
    st = ui_state()
    d = st.get('dir_' + kind) or st.get('dir_open') or st.get('dir_save')
    if not d or not os.path.isdir(d):
        d = os.path.join(os.path.expanduser('~'), 'Desktop')
    if not os.path.isdir(d):
        d = os.path.expanduser('~')
    return d


def remember_dir(kind, path):
    try:
        d = os.path.dirname(os.path.abspath(path))
        if os.path.isdir(d):
            ui_state_set('dir_' + kind, d)
    except Exception:
        pass

PICK_FILTER = (
    'Все поддерживаемые\0*.gpx;*.kml;*.kmz;*.csv;*.tsv;*.txt;*.ldk;*.mbtiles\0'
    'Карты MBTiles (*.mbtiles)\0*.mbtiles\0'
    'Точки и треки (*.gpx;*.kml;*.kmz;*.csv;*.tsv;*.txt;*.ldk)\0'
    '*.gpx;*.kml;*.kmz;*.csv;*.tsv;*.txt;*.ldk\0'
    'Все файлы (*.*)\0*.*\0\0'
)


PICK_FILTER_PROJECT = 'Проект AlpineView (*.avp)\0*.avp\0\0'

IMPORT_RAW_LIMIT = 268435456


def pick_file(flt=None, title='Выберите файл для импорта'):
    """Системное окно выбора файла. Возвращает путь к файлу или None."""
    if not PICK_LOCK.acquire(False):
        raise RuntimeError('окно выбора файла уже открыто')
    try:
        import ctypes
        from ctypes import wintypes

        class OPENFILENAMEW(ctypes.Structure):
            _fields_ = [
                ('lStructSize', wintypes.DWORD),
                ('hwndOwner', wintypes.HWND),
                ('hInstance', wintypes.HINSTANCE),
                ('lpstrFilter', wintypes.LPCWSTR),
                ('lpstrCustomFilter', wintypes.LPWSTR),
                ('nMaxCustFilter', wintypes.DWORD),
                ('nFilterIndex', wintypes.DWORD),
                ('lpstrFile', wintypes.LPWSTR),
                ('nMaxFile', wintypes.DWORD),
                ('lpstrFileTitle', wintypes.LPWSTR),
                ('nMaxFileTitle', wintypes.DWORD),
                ('lpstrInitialDir', wintypes.LPCWSTR),
                ('lpstrTitle', wintypes.LPCWSTR),
                ('Flags', wintypes.DWORD),
                ('nFileOffset', wintypes.WORD),
                ('nFileExtension', wintypes.WORD),
                ('lpstrDefExt', wintypes.LPCWSTR),
                ('lCustData', wintypes.LPARAM),
                ('lpfnHook', wintypes.LPVOID),
                ('lpTemplateName', wintypes.LPCWSTR),
                ('pvReserved', wintypes.LPVOID),
                ('dwReserved', wintypes.DWORD),
                ('FlagsEx', wintypes.DWORD),
            ]

        buf = ctypes.create_unicode_buffer(32768)
        ofn = OPENFILENAMEW()
        ofn.lStructSize = ctypes.sizeof(OPENFILENAMEW)
        # окно-владелец: диалог открывается поверх активного окна браузера и сразу активен
        try:
            ofn.hwndOwner = ctypes.windll.user32.GetForegroundWindow()
        except Exception:
            ofn.hwndOwner = None
        ofn.lpstrFilter = PICK_FILTER if flt is None else flt
        ofn.lpstrFile = ctypes.cast(buf, ctypes.c_wchar_p)
        ofn.nMaxFile = len(buf)
        ofn.lpstrTitle = title
        ofn.lpstrInitialDir = last_dir('open')
        ofn.Flags = 0x00001000 | 0x00000800 | 0x00000008 | 0x00080000
        if not ctypes.windll.comdlg32.GetOpenFileNameW(ctypes.byref(ofn)):
            return None
        if buf.value:
            remember_dir('open', buf.value)
        return buf.value or None
    finally:
        PICK_LOCK.release()


SAVE_FILTER = (
    'Точки и треки (*.gpx;*.kml;*.csv)\0*.gpx;*.kml;*.csv\0'
    'GPX (*.gpx)\0*.gpx\0'
    'KML (*.kml)\0*.kml\0'
    'CSV (*.csv)\0*.csv\0'
    'Все файлы (*.*)\0*.*\0\0'
)
SAVE_FILTER_PROJECT = 'Проект AlpineView (*.avp)\0*.avp\0\0'


def save_filter_for(name):
    """Фильтр окна сохранения по расширению имени — иначе к .avp дописывался .gpx."""
    ext = os.path.splitext(str(name or ''))[1].lstrip('.').lower()
    if ext == 'avp':
        return SAVE_FILTER_PROJECT
    return SAVE_FILTER


def save_file_dialog(default_name='alpineview.gpx', title='Куда сохранить файл'):
    """Системное окно «Сохранить как». Возвращает путь или None."""
    if not PICK_LOCK.acquire(False):
        raise RuntimeError('окно выбора файла уже открыто')
    try:
        import ctypes
        from ctypes import wintypes

        class OPENFILENAMEW(ctypes.Structure):
            _fields_ = [
                ('lStructSize', wintypes.DWORD),
                ('hwndOwner', wintypes.HWND),
                ('hInstance', wintypes.HINSTANCE),
                ('lpstrFilter', wintypes.LPCWSTR),
                ('lpstrCustomFilter', wintypes.LPWSTR),
                ('nMaxCustFilter', wintypes.DWORD),
                ('nFilterIndex', wintypes.DWORD),
                ('lpstrFile', wintypes.LPWSTR),
                ('nMaxFile', wintypes.DWORD),
                ('lpstrFileTitle', wintypes.LPWSTR),
                ('nMaxFileTitle', wintypes.DWORD),
                ('lpstrInitialDir', wintypes.LPCWSTR),
                ('lpstrTitle', wintypes.LPCWSTR),
                ('Flags', wintypes.DWORD),
                ('nFileOffset', wintypes.WORD),
                ('nFileExtension', wintypes.WORD),
                ('lpstrDefExt', wintypes.LPCWSTR),
                ('lCustData', wintypes.LPARAM),
                ('lpfnHook', wintypes.LPVOID),
                ('lpTemplateName', wintypes.LPCWSTR),
                ('pvReserved', wintypes.LPVOID),
                ('dwReserved', wintypes.DWORD),
                ('FlagsEx', wintypes.DWORD),
            ]

        name = (default_name or 'alpineview.gpx').replace('/', '-').replace('\\', '-')
        buf = ctypes.create_unicode_buffer(name, 32768)
        ofn = OPENFILENAMEW()
        ofn.lStructSize = ctypes.sizeof(OPENFILENAMEW)
        try:
            ofn.hwndOwner = ctypes.windll.user32.GetForegroundWindow()
        except Exception:
            ofn.hwndOwner = None
        ofn.lpstrFilter = save_filter_for(name)
        ofn.lpstrFile = ctypes.cast(buf, ctypes.c_wchar_p)
        ofn.nMaxFile = 32768
        ofn.lpstrTitle = title
        ofn.lpstrInitialDir = last_dir('save')
        ext = os.path.splitext(name)[1].lstrip('.')
        ofn.lpstrDefExt = ext or None
        # OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_EXPLORER
        ofn.Flags = 0x00000002 | 0x00000800 | 0x00000008 | 0x00080000
        if not ctypes.windll.comdlg32.GetSaveFileNameW(ctypes.byref(ofn)):
            return None
        if buf.value:
            remember_dir('save', buf.value)
        return buf.value or None
    finally:
        PICK_LOCK.release()


# ------------------------------------------------------------------ сервер
class Handler(BaseHTTPRequestHandler):
    server_version = 'AlpineView/' + VERSION
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body, ctype='application/json; charset=utf-8', cache=False, etag=None):
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        if etag:
            self.send_header('Cache-Control', 'no-cache')
            self.send_header('ETag', etag)
        else:
            self.send_header('Cache-Control', 'max-age=86400' if cache else 'no-store')
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False))

    def _drain(self, n, limit_mb=4096):
        """Дочитать тело запроса, иначе браузер получит обрыв соединения."""
        left = int(n or 0)
        total = 0
        while left > 0 and total < limit_mb * 1048576:
            chunk = self.rfile.read(min(1048576, left))
            if not chunk:
                break
            left -= len(chunk)
            total += len(chunk)

    def _static(self, name):
        path = os.path.normpath(os.path.join(web_dir(), name.lstrip('/')))
        if not path.startswith(os.path.normpath(web_dir())) or not os.path.isfile(path):
            return self._send(404, 'not found', 'text/plain; charset=utf-8')
        if path.lower().endswith('.html'):
            # метка кэша в интерфейсе всегда равна номеру сборки
            with open(path, encoding='utf-8') as f:
                html = f.read()
            html = re.sub(r'\?v=\d+', '?v=%d' % BUILD, html)
            return self._send(200, html.encode('utf-8'), 'text/html; charset=utf-8')
        ctype = {'html': 'text/html; charset=utf-8', 'js': 'application/javascript; charset=utf-8',
                 'css': 'text/css; charset=utf-8', 'svg': 'image/svg+xml',
                 'png': 'image/png', 'jpg': 'image/jpeg', 'jpeg': 'image/jpeg',
                 'webp': 'image/webp', 'ico': 'image/x-icon'}.get(
            path.rsplit('.', 1)[-1].lower(), 'application/octet-stream')
        with open(path, 'rb') as f:
            self._send(200, f.read(), ctype)

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        p = u.path
        try:
            if p in ('/', '/index.html'):
                return self._static('index.html')
            if p in ('/app.js', '/geo.js', '/style.css', '/favicon.svg') or \
                    (re.match(r'^/[\w./-]+\.(png|jpe?g|webp|ico|svg|css|js)$', p) and '..' not in p):
                return self._static(p.lstrip('/'))
            if p == '/api/sources':
                n, size = cache_stats()
                return self._json({'sources': SOURCES, 'cache': {'files': n, 'bytes': size,
                                                                 'dir': CACHE_DIR}})
            if p == '/api/startfile':
                return self._json({'path': take_pending()})
            if p == '/api/ping':
                return self._json({'app': TITLE, 'version': VERSION})
            if p == '/api/update/check':
                return self._json(update_check())
            if p == '/api/update/status':
                with UPDATE_LOCK:
                    return self._json(dict(UPDATE_STATE))
            if p == '/api/state':
                return self._json({'state': load_ui_state()})
            if p == '/api/tile':
                src = q.get('src', ['osm'])[0]
                try:
                    z = int(q.get('z', ['0'])[0]); x = int(q.get('x', ['0'])[0]); y = int(q.get('y', ['0'])[0])
                except ValueError:
                    return self._json({'error': 'bad coords'}, 400)
                offline = q.get('offline', ['0'])[0] == '1'
                data, why = get_tile(src, z, x, y, offline)
                if data is None:
                    return self._send(404, b'', 'image/png')
                return self._send(200, data, guess_type(data), cache=True)
            if p == '/api/mbtiles':
                return self._json({'maps': mbt_registry()})
            if p == '/api/mbtile':
                mid = q.get('f', [''])[0]
                try:
                    z = int(q.get('z', ['0'])[0]); x = int(q.get('x', ['0'])[0]); y = int(q.get('y', ['0'])[0])
                except ValueError:
                    return self._send(404, b'', 'image/png')
                data = mbt_tile(mid, z, x, y)
                if data is None:
                    return self._send(404, b'', 'image/png')
                return self._send(200, data, guess_type(data), cache=True)
            if p == '/api/raster':
                f = q.get('f', [''])[0]
                if not f or '/' in f or '\\' in f or f.startswith('.'):
                    return self._send(404, b'', 'text/plain; charset=utf-8')
                path = os.path.join(MAPS_DIR, f)
                if not os.path.exists(path):
                    return self._send(404, b'', 'text/plain; charset=utf-8')
                with open(path, 'rb') as fh:
                    data = fh.read()
                return self._send(200, data, guess_type(data), cache=True)
            if p == '/api/elev':
                try:
                    la = float(q.get('lat', ['nan'])[0])
                    lo = float(q.get('lon', ['nan'])[0])
                except ValueError:
                    return self._json({'error': 'bad coords'}, 400)
                if la != la or lo != lo or abs(la) > 90 or abs(lo) > 180:
                    return self._json({'error': 'bad coords'}, 400)
                return self._json({'lat': la, 'lon': lo, 'ele': elevation(la, lo)})
            if p == '/api/offline':
                with JOB_LOCK:
                    return self._json(dict(JOB))
            if p == '/api/layer':
                lid = q.get('id', [''])[0]
                if not re.match(r'^[a-z0-9]{6,32}$', lid or ''):
                    return self._json({'error': 'bad id'}, 400)
                path = os.path.join(LAYERS_DIR, lid + '.json')
                if not os.path.exists(path):
                    return self._json({'error': 'нет такого слоя'}, 404)
                st = os.stat(path)
                etag = '"%x-%x"' % (int(st.st_mtime_ns), st.st_size)
                if self.headers.get('If-None-Match') == etag:
                    self.send_response(304)
                    self.send_header('Cache-Control', 'no-cache')
                    self.send_header('ETag', etag)
                    self.end_headers()
                    return
                with open(path, 'rb') as fh:
                    data = fh.read()
                return self._send(200, data, 'application/json; charset=utf-8', etag=etag)
            if p == '/api/ping':
                return self._json({'ok': True, 'version': VERSION, 'data': DATA_DIR})
        except Exception as e:
            return self._json({'error': str(e)}, 500)
        return self._send(404, 'not found', 'text/plain; charset=utf-8')

    def do_POST(self):
        u = urlparse(self.path)
        if u.path == '/api/update/download':
            with UPDATE_LOCK:
                running = UPDATE_STATE['running']
            if not running:
                threading.Thread(target=update_download, daemon=True).start()
            return self._json({'started': not running})
        if u.path == '/api/mbtiles' and 'application/json' not in (self.headers.get('Content-Type') or '').lower():
            try:
                n = int(self.headers.get('Content-Length') or 0)
                if n <= 0:
                    raise ValueError('пустой файл')
                if n > MBT_UPLOAD_LIMIT:
                    self._drain(n)
                    raise ValueError('файл больше %d ГБ — добавьте его кнопкой «По пути…», '
                                     'тогда копировать не нужно' % (MBT_UPLOAD_LIMIT // 1073741824))
                raw_name = unquote(self.headers.get('X-File-Name') or 'map.mbtiles')
                base = os.path.basename(raw_name.replace('\\', '/')) or 'map.mbtiles'
                if not base.lower().endswith('.mbtiles'):
                    base += '.mbtiles'
                target = os.path.join(MAPS_DIR, base)
                stem, ext = os.path.splitext(base)
                k = 1
                same = None
                while os.path.exists(target):
                    try:
                        if os.path.getsize(target) == n:
                            same = target
                            break
                    except OSError:
                        pass
                    target = os.path.join(MAPS_DIR, '%s-%d%s' % (stem, k, ext))
                    k += 1
                if same:
                    # файл уже загружен: тело дочитываем, иначе браузер получит обрыв соединения
                    self._drain(n)
                    return self._json({'ok': True, 'map': mbt_register(same), 'reused': True})
                tmp = target + '.part'
                left = n
                with open(tmp, 'wb') as f:
                    while left > 0:
                        chunk = self.rfile.read(min(524288, left))
                        if not chunk:
                            break
                        f.write(chunk)
                        left -= len(chunk)
                os.replace(tmp, target)
                rec = mbt_register(target)
                return self._json({'ok': True, 'map': rec})
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/importraw' and 'application/json' not in (self.headers.get('Content-Type') or '').lower():
            try:
                n = int(self.headers.get('Content-Length') or 0)
                if n <= 0:
                    raise ValueError('пустой файл')
                if n > IMPORT_RAW_LIMIT:
                    self._drain(n)
                    raise ValueError('файл больше %d МБ — слишком большой для импорта'
                                     % (IMPORT_RAW_LIMIT // 1048576))
                raw_name = unquote(self.headers.get('X-File-Name') or 'file.dat')
                name = os.path.basename(raw_name.replace('\\', '/')) or 'file.dat'
                parts = []
                left = n
                while left > 0:
                    chunk = self.rfile.read(min(524288, left))
                    if not chunk:
                        break
                    parts.append(chunk)
                    left -= len(chunk)
                data = b''.join(parts)
                res = parsers.parse_bytes(name, data)
                res['file'] = name
                res['bytes'] = len(data)
                return self._json(res)
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/projsave':
            try:
                n = int(self.headers.get('Content-Length') or 0)
                if n <= 0:
                    raise ValueError('пустой проект')
                if n > 1073741824:
                    self._drain(n)
                    raise ValueError('проект больше 1 ГБ — сохраните слои по отдельности')
                path = unquote(self.headers.get('X-Save-Path') or '').strip()
                if not path:
                    raise ValueError('не указан путь')
                path = os.path.expanduser(os.path.expandvars(path))
                if not os.path.isabs(path):
                    path = os.path.join(os.path.expanduser('~'), 'Documents', path)
                if not path.lower().endswith('.avp'):
                    path += '.avp'
                d = os.path.dirname(path)
                if d:
                    os.makedirs(d, exist_ok=True)
                raw = bytearray()
                left = n
                while left > 0:
                    chunk = self.rfile.read(min(524288, left))
                    if not chunk:
                        break
                    raw += chunk
                    left -= len(chunk)
                enc = (self.headers.get('X-Project-Encoded') or '').lower()
                packed = project_pack(bytes(raw), packed=(enc in ('deflate', 'gzip', '1')))
                tmp = path + '.part'
                with open(tmp, 'wb') as f:
                    f.write(packed)
                os.replace(tmp, path)
                return self._json({'ok': True, 'path': path, 'bytes': os.path.getsize(path)})
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        try:
            n = int(self.headers.get('Content-Length') or 0)
            raw = self.rfile.read(n) if n else b'{}'
            body = json.loads(raw.decode('utf-8') or '{}')
        except Exception as e:
            return self._json({'error': 'плохой запрос: %s' % e}, 400)

        if u.path == '/api/state':
            st = body.get('state')
            if not isinstance(st, dict):
                return self._json({'error': 'нет состояния'}, 400)
            saved = save_ui_state(st)
            return self._json({'ok': saved})
        if u.path == '/api/import':
            try:
                data = base64.b64decode(body.get('data') or '')
                res = parsers.parse_bytes(body.get('name') or 'file', data)
                return self._json(res)
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/importpath':
            try:
                path = (body.get('path') or '').strip().strip('"')
                if not path:
                    raise ValueError('не указан путь к файлу')
                path = os.path.expanduser(os.path.expandvars(path))
                if not os.path.isabs(path):
                    raise ValueError('нужен полный путь к файлу')
                if not os.path.isfile(path):
                    raise ValueError('файл не найден: ' + path)
                with open(path, 'rb') as fh:
                    data = fh.read()
                res = parsers.parse_bytes(os.path.basename(path), data)
                res['file'] = os.path.basename(path)
                res['bytes'] = len(data)
                return self._json(res)
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/readfile':
            try:
                path = (body.get('path') or '').strip().strip('"')
                if not path:
                    raise ValueError('не указан путь к файлу')
                path = os.path.expanduser(os.path.expandvars(path))
                if not os.path.isabs(path):
                    raise ValueError('нужен полный путь к файлу')
                if not os.path.isfile(path):
                    raise ValueError('файл не найден: ' + path)
                size = os.path.getsize(path)
                self.send_response(200)
                self.send_header('Content-Type', 'application/octet-stream')
                self.send_header('Content-Length', str(size))
                self.send_header('X-File-Size', str(size))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                with open(path, 'rb') as fh:
                    while True:
                        chunk = fh.read(262144)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                return
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/layer':
            try:
                lid = (body.get('id') or '').strip()
                if not re.match(r'^[a-z0-9]{6,32}$', lid):
                    raise ValueError('плохой id слоя')
                path = os.path.join(LAYERS_DIR, lid + '.json')
                if body.get('drop'):
                    if os.path.exists(path):
                        os.remove(path)
                    return self._json({'ok': True})
                payload = body.get('data')
                if payload is None:
                    raise ValueError('нет данных слоя')
                tmp = path + '.part'
                with open(tmp, 'w', encoding='utf-8') as fh:
                    json.dump(payload, fh, ensure_ascii=False, separators=(',', ':'))
                os.replace(tmp, path)
                return self._json({'ok': True, 'id': lid, 'bytes': os.path.getsize(path)})
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/raster':
            try:
                data = base64.b64decode(body.get('data') or '')
                if len(data) < 128:
                    raise ValueError('пустой файл')
                ext = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp'}.get(
                    guess_type(data), 'png')
                h = hashlib.sha1(data).hexdigest()[:16]
                name = '%s.%s' % (h, ext)
                path = os.path.join(MAPS_DIR, name)
                if not os.path.exists(path):
                    with open(path, 'wb') as f:
                        f.write(data)
                return self._json({'ok': True, 'file': name, 'bytes': len(data)})
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/mbtiles':
            try:
                path = (body.get('path') or '').strip().strip('"')
                if not path:
                    raise ValueError('не указан путь к файлу')
                path = os.path.expanduser(os.path.expandvars(path))
                rec = mbt_register(path, body.get('name'))
                return self._json({'ok': True, 'map': rec})
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/pickfile':
            try:
                if (body.get('kind') or '') == 'project':
                    p = pick_file(PICK_FILTER_PROJECT, 'Открыть проект')
                else:
                    p = pick_file()
                if not p:
                    return self._json({'ok': False, 'cancelled': True})
                return self._json({'ok': True, 'path': p})
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/savedialog':
            try:
                p = save_file_dialog(body.get('name') or 'alpineview.gpx',
                                     body.get('title') or 'Куда сохранить файл')
                if not p:
                    return self._json({'ok': False, 'cancelled': True})
                return self._json({'ok': True, 'path': p})
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/save':
            try:
                path = (body.get('path') or '').strip()
                text = body.get('text') or ''
                if not path:
                    raise ValueError('не указан путь')
                path = os.path.expanduser(os.path.expandvars(path))
                if not os.path.isabs(path):
                    path = os.path.join(os.path.expanduser('~'), 'Documents', path)
                d = os.path.dirname(path)
                if d:
                    os.makedirs(d, exist_ok=True)
                with open(path, 'w', encoding='utf-8', newline='\n') as f:
                    f.write(text)
                return self._json({'ok': True, 'path': path,
                                   'bytes': os.path.getsize(path)})
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/projopen':
            try:
                path = (body.get('path') or '').strip()
                if not path:
                    raise ValueError('не указан путь')
                with open(path, 'rb') as f:
                    data = f.read()
                raw = project_unpack(data)
                return self._send(200, raw, 'application/json; charset=utf-8')
            except FileNotFoundError:
                return self._json({'error': 'файл проекта не найден'}, 200)
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/offline':
            with JOB_LOCK:
                if JOB['running']:
                    return self._json({'error': 'загрузка уже идёт'}, 409)
            try:
                src = body.get('src', 'osm')
                zmin = int(body.get('zmin', 10)); zmax = int(body.get('zmax', 14))
                bbox = body.get('bbox')
                if not (isinstance(bbox, list) and len(bbox) == 4):
                    raise ValueError('bbox')
                zmin = max(1, min(zmin, 19)); zmax = max(zmin, min(zmax, 19))
            except Exception as e:
                return self._json({'error': 'параметры: %s' % e}, 400)
            threading.Thread(target=offline_worker, args=(src, zmin, zmax, bbox), daemon=True).start()
            return self._json({'ok': True})
        if u.path == '/api/offline/stop':
            with JOB_LOCK:
                JOB['cancelled'] = True
            return self._json({'ok': True})
        if u.path == '/api/shortcut':
            try:
                return self._json({'ok': True, 'path': make_desktop_shortcut()})
            except Exception as e:
                return self._json({'error': str(e)}, 200)
        if u.path == '/api/startfile':
            pth = (body.get('path') or '').strip()
            if pth and os.path.isfile(pth):
                set_pending(pth)
                return self._json({'ok': True})
            return self._json({'error': 'файл не найден'}, 200)
        if u.path == '/api/exit':
            self._json({'ok': True})
            threading.Timer(0.3, lambda: os._exit(0)).start()
            return
        return self._send(404, 'not found', 'text/plain; charset=utf-8')


UI_STATE_FILE = os.path.join(DATA_DIR, 'ui-state.json')


def load_ui_state():
    """Сохранённое состояние интерфейса (список слоёв, карты, настройки)."""
    try:
        with open(UI_STATE_FILE, 'r', encoding='utf-8') as f:
            st = json.load(f)
        if isinstance(st, dict):
            return {str(k): str(v) for k, v in st.items() if str(k).startswith('av.')}
    except Exception:
        pass
    return {}


def save_ui_state(state):
    st = {str(k): str(v) for k, v in state.items() if str(k).startswith('av.')}
    try:
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = UI_STATE_FILE + '.part'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(st, f, ensure_ascii=False)
        os.replace(tmp, UI_STATE_FILE)
        return True
    except Exception:
        return False


# ------------------------------------------------------------- проект .avp
# Проект хранится в закрытом формате: сжатый JSON, зашифрованный ключом,
# который знает только эта программа. Чужой файл или .json сюда не подойдёт.
PROJECT_MAGIC = b'AVP1'
PROJECT_KEY = b'AlpineView/project/v1|9f3c1d7a6b2e4f80|' + b'p0v8s3n6Qx7Zm2Lk'


def _rc4(key, data):
    s = list(range(256))
    j = 0
    for i in range(256):
        j = (j + s[i] + key[i % len(key)]) & 0xFF
        s[i], s[j] = s[j], s[i]
    out = bytearray(len(data))
    i = j = 0
    for k, b in enumerate(data):
        i = (i + 1) & 0xFF
        j = (j + s[i]) & 0xFF
        s[i], s[j] = s[j], s[i]
        out[k] = b ^ s[(s[i] + s[j]) & 0xFF]
    return bytes(out)


def project_pack(raw, packed=False):
    """JSON проекта -> зашифрованный .avp. packed=True: данные уже сжаты браузером."""
    if isinstance(raw, str):
        raw = raw.encode('utf-8')
    body = raw if packed else zlib.compress(raw, 6)
    salt = os.urandom(16)
    key = hashlib.sha256(PROJECT_KEY + salt).digest()
    return PROJECT_MAGIC + salt + _rc4(key, body)


def project_unpack(data):
    if not data[:4] == PROJECT_MAGIC:
        raise ValueError('это не файл проекта AlpineView')
    salt = data[4:20]
    key = hashlib.sha256(PROJECT_KEY + salt).digest()
    try:
        return zlib.decompress(_rc4(key, data[20:]))
    except Exception:
        raise ValueError('файл проекта повреждён или сохранён другой версией программы')


def make_desktop_shortcut():
    """Ярлык на рабочем столе с эмблемой программы."""
    import subprocess
    exe = os.path.abspath(sys.executable) if getattr(sys, 'frozen', False) else os.path.abspath(
        os.path.join(BASE, 'app.py'))
    work = os.path.dirname(exe)
    ico = os.path.join(getattr(sys, '_MEIPASS', BASE), 'icon.ico')
    if not os.path.isfile(ico):
        ico = os.path.join(BASE, 'icon.ico')
    desktop = os.path.join(os.path.expanduser('~'), 'Desktop')
    if not os.path.isdir(desktop):
        desktop = os.path.join(os.path.expanduser('~'), 'Рабочий стол')
    lnk = os.path.join(desktop, 'AlpineView.lnk')
    ps = (
        "$ws = New-Object -ComObject WScript.Shell; "
        "$s = $ws.CreateShortcut('%s'); "
        "$s.TargetPath = '%s'; "
        "$s.WorkingDirectory = '%s'; "
        "$s.IconLocation = '%s'; "
        "$s.Description = 'AlpineView — карты, точки, маршруты'; "
        "$s.Save()" % (lnk, exe, work, ico)
    )
    try:
        subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', ps],
                       capture_output=True, timeout=40)
    except Exception as e:
        raise RuntimeError('не удалось создать ярлык: %s' % e)
    if not os.path.exists(lnk):
        raise RuntimeError('ярлык не создан (проверьте папку рабочего стола)')
    return lnk


def free_port(start=8765, tries=40):
    for port in range(start, start + tries):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(('127.0.0.1', port))
                return port
            except OSError:
                continue
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


SPLASH_HTML = """<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<style>
 *{box-sizing:border-box}
 html,body{height:100%;margin:0;background:#0b0f12;color:#e6f2f5;
  font-family:'Segoe UI',system-ui,sans-serif;overflow:hidden}
 .wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;
  background:radial-gradient(circle at 50% 38%,#16232a 0%,#0b0f12 70%)}
 .logo{width:86px;height:86px;object-fit:contain;
  filter:drop-shadow(0 10px 26px rgba(60,160,255,.35))}
 .name{font-size:22px;font-weight:600;letter-spacing:.6px}
 .ver{font-size:12px;color:#8a9aa3;margin-bottom:16px}
 .track{width:300px;height:8px;border-radius:6px;background:#131a1e;border:1px solid #26313a;overflow:hidden}
 .track i{display:block;height:100%;width:35%;border-radius:6px;
  background:linear-gradient(90deg,#3a8d78,#58d0a8);animation:run 1.15s ease-in-out infinite}
 @keyframes run{0%{margin-left:-35%}100%{margin-left:100%}}
 .st{font-size:11.5px;color:#8a9aa3}
</style></head><body><div class="wrap">
 <img class="logo" src="%ICON%" alt=""><div class="name">AlpineView</div>
 <div class="ver">карты, точки, маршруты · версия __VER__</div>
 <div class="track"><i></i></div><div class="st">Запуск программы…</div>
</div></body></html>"""


def splash_html():
    """Заставка с эмблемой программы (картинка вшивается как data URI)."""
    uri = ''
    try:
        with open(os.path.join(web_dir(), 'img', 'emblema.png'), 'rb') as f:
            uri = 'data:image/png;base64,' + base64.b64encode(f.read()).decode('ascii')
    except Exception:
        pass
    return SPLASH_HTML.replace('__VER__', VERSION).replace('%ICON%', uri)


def open_window(url):
    """Своё окно программы. Возвращает True, если окно открылось и закрылось."""
    try:
        import webview
    except Exception:
        print('окно недоступно (нет pywebview) — открываю браузер')
        return False
    title = TITLE + ' — карты, точки, маршруты'
    # без этого Windows показывает на панели задач пустой лист вместо эмблемы
    try:
        import ctypes
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID('AlpineView.Desktop.1')
    except Exception:
        pass
    ico = os.path.join(getattr(sys, '_MEIPASS', BASE), 'icon.ico')
    if not os.path.isfile(ico):
        ico = os.path.join(BASE, 'icon.ico')
    if not os.path.isfile(ico):
        ico = None
    win = None
    try:
        win = webview.create_window(title, html=splash_html(), width=1280, height=780,
                                    min_size=(880, 560), maximized=True,
                                    background_color='#0b0f12')
    except Exception:
        try:
            win = webview.create_window(title, url, width=1280, height=780, min_size=(880, 560))
        except Exception as e:
            print('окно не открылось (%s) — открываю браузер' % e)
            return False

    def boot():
        # заставка видна сразу, интерфейс подгружается, как только страница ответила
        time.sleep(0.4)
        try:
            win.load_url(url)
        except Exception as e:
            print('не удалось показать интерфейс: %s' % e)

    try:
        webview.start(boot, private_mode=False, icon=ico,
                      storage_path=os.path.join(DATA_DIR, 'webview'))
    except Exception as e:
        print('окно не открылось (%s) — открываю браузер' % e)
        return False
    return True


def ping_port(port):
    """Быстрая проверка: на порту отвечает именно наша программа."""
    if not port:
        return False
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=0.08) as s:
            s.settimeout(0.3)
            s.sendall(b'GET /api/ping HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
            data = s.recv(600)
        return TITLE.encode('utf-8') in data
    except Exception:
        return False


def port_file():
    return os.path.join(DATA_DIR, 'port.txt')


def remember_port(port):
    try:
        with open(port_file(), 'w', encoding='utf-8') as f:
            f.write(str(port))
    except Exception:
        pass


def running_instance():
    """Порт уже запущенной копии программы, чтобы второе окно смотрело в тот же адрес."""
    port = 0
    try:
        with open(port_file(), encoding='utf-8') as f:
            port = int((f.read() or '').strip() or 0)
    except Exception:
        port = 0
    if ping_port(port):
        return port
    if not port:
        return None
    for p in range(8765, 8765 + 40):
        if p != port and ping_port(p):
            return p
    return None


def main():
    _mark('main start')
    use_browser = '--browser' in sys.argv
    want = argv_project()
    if want:
        set_pending(want)
    port = running_instance()
    _mark('instance scan done')
    if port:
        if want:
            try:
                req = urllib.request.Request(
                    'http://127.0.0.1:%d/api/startfile' % port,
                    data=json.dumps({'path': want}).encode('utf-8'),
                    headers={'Content-Type': 'application/json'}, method='POST')
                urllib.request.urlopen(req, timeout=3).read()
            except Exception:
                pass
        url = 'http://127.0.0.1:%d/' % port
        print('программа уже запущена: %s' % url)
        if use_browser or not open_window(url):
            webbrowser.open(url)
            try:
                while True:
                    time.sleep(1)
            except KeyboardInterrupt:
                pass
        return
    port = free_port()
    httpd = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    remember_port(port)
    url = 'http://127.0.0.1:%d/' % port
    print('%s %s — %s' % (TITLE, VERSION, url))
    print('кэш карт: %s' % CACHE_DIR)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    _mark('server started')
    if not use_browser and open_window(url):
        _mark('window closed')
        os._exit(0)
    webbrowser.open(url)
    print('закрыть это окно — остановить программу')
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        print('остановлено')


if __name__ == '__main__':
    main()
