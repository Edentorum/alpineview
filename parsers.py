"""Импорт точек, треков и маршрутов: GPX, KML/KMZ, CSV/TSV, файлы AlpineQuest."""
import bisect
import io
import struct
import zipfile
import xml.etree.ElementTree as ET
import re
import geo

POINT, LINE, AREA = 'point', 'line', 'area'


def decode(data):
    """Кодировка с учётом BOM и UTF-16 без BOM (частая причина 'invalid token')."""
    if data.startswith(b'\xef\xbb\xbf'):
        return data[3:].decode('utf-8', 'replace')
    if data.startswith((b'\xff\xfe', b'\xfe\xff')):
        return data.decode('utf-16', 'replace')
    head = data[:400]
    # UTF-16 без BOM: половина байт нулевые
    if head.count(0) > len(head) // 4:
        for enc in ('utf-16-le', 'utf-16-be'):
            try:
                t = data.decode(enc)
                if t.count('\x00') == 0:
                    return t
            except UnicodeDecodeError:
                continue
    try:
        return data.decode('utf-8')
    except UnicodeDecodeError:
        pass
    try:
        return data.decode('cp1251')
    except UnicodeDecodeError:
        return data.decode('utf-8', 'replace')


def sniff_text(data):
    """Текст + подсказка о кодировке для сообщений об ошибке."""
    if data.startswith(b'\xef\xbb\xbf'):
        return decode(data), 'UTF-8 с BOM'
    if data.startswith((b'\xff\xfe', b'\xfe\xff')):
        return decode(data), 'UTF-16'
    head = data[:400]
    if head.count(0) > len(head) // 4:
        return decode(data), 'UTF-16 без BOM'
    try:
        return data.decode('utf-8'), 'UTF-8'
    except UnicodeDecodeError:
        return decode(data), 'cp1251/windows-1251'


def strip_prefix(text):
    """Убирает мусор до начала разметки (иногда файлы склеены или имеют заголовок)."""
    i = text.find('<')
    if i > 0:
        text = text[i:]
    return text


def xml_root(text):
    """Разбор XML с понятной ошибкой вместо сырого сообщения ElementTree."""
    candidates = [text, strip_prefix(text)]
    last = None
    for t in candidates:
        try:
            return ET.fromstring(t.encode('utf-8'))
        except ET.ParseError as e:
            last = e
    raise ValueError('файл не является корректным XML (%s)' % last)


def local(tag):
    return tag.split('}')[-1]


def txt(el, *names):
    if el is None:
        return None
    for ch in el:
        if local(ch.tag) in names and ch.text and ch.text.strip():
            return ch.text.strip()
    return None


def num(v):
    try:
        return float(str(v).replace(',', '.').strip())
    except (TypeError, ValueError):
        return None


def feature(kind, coords, props):
    return {'kind': kind, 'coords': coords, 'props': props or {}}


# ---------------------------------------------------------------- GPX
def parse_gpx(text):
    root = xml_root(text)
    out = []
    for el in root.iter():
        tag = local(el.tag)
        if tag == 'wpt':
            lat, lon = num(el.get('lat')), num(el.get('lon'))
            if lat is None or lon is None:
                continue
            out.append(feature(POINT, [lon, lat], {
                'name': txt(el, 'name') or '',
                'desc': txt(el, 'desc') or txt(el, 'cmt') or '',
                'sym': txt(el, 'sym') or '',
                'ele': num(txt(el, 'ele')),
                'time': txt(el, 'time') or '',
            }))
        elif tag == 'trk':
            name = txt(el, 'name') or ''
            for seg in el.iter():
                if local(seg.tag) != 'trkseg':
                    continue
                pts = []
                for p in seg:
                    if local(p.tag) != 'trkpt':
                        continue
                    lat, lon = num(p.get('lat')), num(p.get('lon'))
                    if lat is not None and lon is not None:
                        pts.append([lon, lat])
                if len(pts) > 1:
                    out.append(feature(LINE, pts, {'name': name, 'route': False}))
        elif tag == 'rte':
            name = txt(el, 'name') or ''
            pts = []
            for p in el:
                if local(p.tag) != 'rtept':
                    continue
                lat, lon = num(p.get('lat')), num(p.get('lon'))
                if lat is not None and lon is not None:
                    pts.append([lon, lat])
            if len(pts) > 1:
                out.append(feature(LINE, pts, {'name': name, 'route': True}))
    return out


# ---------------------------------------------------------------- KML
def _kml_coords(text):
    pts = []
    for chunk in (text or '').split():
        parts = chunk.split(',')
        if len(parts) < 2:
            continue
        lon, lat = num(parts[0]), num(parts[1])
        if lon is not None and lat is not None:
            p = [lon, lat]
            if len(parts) > 2:
                alt = num(parts[2])
                if alt is not None:
                    p.append(alt)
            pts.append(p)
    return pts


def kml_color(v):
    """KML aabbggrr -> #rrggbb"""
    s = (v or '').strip()
    if len(s) == 8:
        s = s[2:]
    if len(s) != 6 or any(c not in '0123456789abcdefABCDEF' for c in s):
        return ''
    return '#' + s[4:6] + s[2:4] + s[0:2]


def _kml_style(pm):
    """цвета и толщина из инлайнового Style точки"""
    st = {'color': '', 'width': 0, 'icon': ''}
    for s in pm:
        if local(s.tag) != 'Style':
            continue
        for part in s:
            tag = local(part.tag)
            col = ''
            for c in part:
                if local(c.tag) == 'color':
                    col = kml_color(c.text)
                    break
            if tag == 'IconStyle' and col and not st['color']:
                st['color'] = col
            elif tag == 'LineStyle':
                if col and not st['color']:
                    st['color'] = col
                w = num(txt(part, 'width'))
                if w:
                    st['width'] = w
            elif tag == 'PolyStyle' and col and not st['color']:
                st['color'] = col
        break
    return st


def parse_kml(text):
    root = xml_root(text)
    out = []

    def walk(node, path):
        for ch in node:
            tag = local(ch.tag)
            if tag == 'Folder':
                name = (txt(ch, 'name') or '').strip()
                walk(ch, path + ([name] if name else []))
            elif tag == 'Placemark':
                name = txt(ch, 'name') or ''
                desc = txt(ch, 'description') or ''
                st = _kml_style(ch)
                base = {'name': name, 'desc': re.sub(r'<[^>]+>', ' ', desc).strip(),
                        'folder': (path[-1] if path else ''), 'path': list(path)}
                if st['color']:
                    base['color'] = st['color']
                if st['width']:
                    base['width'] = st['width']
                found = False
                for g in ch.iter():
                    gt = local(g.tag)
                    if gt == 'Point':
                        c = None
                        for cc in g.iter():
                            if local(cc.tag) == 'coordinates':
                                c = _kml_coords(cc.text)
                                break
                        if c:
                            pr = dict(base)
                            if len(c[0]) > 2 and c[0][2] is not None:
                                pr['ele'] = c[0][2]
                            out.append(feature(POINT, c[0], pr))
                            found = True
                    elif gt in ('LineString', 'LinearRing'):
                        c = None
                        for cc in g.iter():
                            if local(cc.tag) == 'coordinates':
                                c = _kml_coords(cc.text)
                                break
                        if c and len(c) > 1:
                            kind = AREA if gt == 'LinearRing' else LINE
                            out.append(feature(kind, c, dict(base)))
                            found = True
                    elif gt == 'Polygon':
                        ring = None
                        for cc in g.iter():
                            if local(cc.tag) == 'coordinates':
                                ring = _kml_coords(cc.text)
                                break
                        if ring and len(ring) > 2:
                            out.append(feature(AREA, ring, dict(base)))
                            found = True
                if not found and name:
                    out.append(feature(POINT, [], dict(base, note='без координат')))
            elif tag in ('Document', 'kml'):
                walk(ch, path)

    walk(root, [])
    return out


def parse_kmz(data):
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        names = [n for n in z.namelist() if n.lower().endswith('.kml')]
        if not names:
            raise ValueError('в KMZ нет KML')
        names.sort(key=len)
        return parse_kml(decode(z.read(names[0])))


def parse_zip_any(data):
    """Архив с коллекцией файлов: разбираем все .ldk/.kml/.xml внутри."""
    out = []
    errors = []
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        names = [n for n in z.namelist() if not n.endswith('/')]
        names.sort(key=len)
        for n in names:
            low = n.lower()
            if not low.endswith(('.ldk', '.kml', '.xml', '.gpx')):
                continue
            try:
                text = decode(z.read(n))
                if '<kml' in text[:2000].lower():
                    out.extend(parse_kml(text))
                elif '<gpx' in text[:2000].lower():
                    out.extend(parse_gpx(text))
                else:
                    out.extend(parse_landmarks(text))
            except Exception as e:
                errors.append('%s: %s' % (n, e))
    if not out:
        raise ValueError('в архиве нет файлов с координатами' + (': ' + '; '.join(errors[:3]) if errors else ''))
    return out


# ------------------------------------------------------- AlpineQuest / XML
LAT_KEYS = ('lat', 'latitude', 'lat_wgs84', 'wpt_lat', 'y', 'широта')
LON_KEYS = ('lon', 'lng', 'long', 'longitude', 'lon_wgs84', 'wpt_lon', 'x', 'долгота')
NAME_KEYS = ('name', 'title', 'label', 'nm', 'название', 'имя')


POINT_TAGS = ('landmark', 'waypoint', 'wpt', 'point', 'placemark', 'poi', 'marker')
LINE_TAGS = ('track', 'trk', 'route', 'rte', 'path', 'line', 'linestring', 'trail')
AREA_TAGS = ('area', 'polygon', 'field', 'zone', 'region')
GROUP_TAGS = ('group', 'folder', 'category', 'landmarks', 'waypoints', 'tracks', 'collection', 'document')


def _el_coord(el):
    """Координаты из атрибутов или из вложенного <coordinates>."""
    attrs = {k.lower(): v for k, v in el.attrib.items()}
    lat = lon = None
    for k in LAT_KEYS:
        if k in attrs and num(attrs[k]) is not None:
            lat = num(attrs[k]); break
    for k in LON_KEYS:
        if k in attrs and num(attrs[k]) is not None:
            lon = num(attrs[k]); break
    if lat is None or lon is None:
        for ch in el:
            if local(ch.tag).lower() == 'coordinates' and ch.text:
                vals = [num(v) for v in re.split(r'[\s,;]+', ch.text.strip()) if v]
                if len(vals) >= 2:
                    a, b = vals[0], vals[1]
                    if abs(a) <= 90 and abs(b) <= 180:
                        lat, lon = a, b
                    elif abs(b) <= 90 and abs(a) <= 180:
                        lat, lon = b, a
                break
    if lat is None or lon is None:
        return None
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    return (lon, lat)


def _collect_points(el, stop_tags):
    pts = []
    for node in el.iter():
        if node is el:
            continue
        if local(node.tag).lower() in stop_tags and node is not el:
            continue
        c = _el_coord(node)
        if c:
            pts.append(c)
    return pts


def _props(el, group):
    props = {'name': '', 'desc': '', 'ele': None, 'folder': group}
    for k, v in el.attrib.items():
        if k.lower() in NAME_KEYS and v:
            props['name'] = v
            break
    if not props['name']:
        props['name'] = txt(el, 'name', 'title') or ''
    d = txt(el, 'description', 'desc', 'comment', 'notes')
    if not d:
        for k, v in el.attrib.items():
            if k.lower() in ('description', 'desc', 'comment', 'notes'):
                d = v
                break
    props['desc'] = d or ''
    for k, v in el.attrib.items():
        if k.lower() in ('ele', 'altitude', 'alt', 'elevation') and num(v) is not None:
            props['ele'] = num(v)
            break
    t = txt(el, 'time', 'date', 'timestamp')
    if t:
        props['time'] = t
    return props


def parse_landmarks(text):
    """Точки, треки и области из файлов AlpineQuest (.ldk) и подобных XML."""
    root = xml_root(text)
    out = []

    def walk(node, group, depth=0):
        if depth > 12:
            return
        for ch in node:
            tag = local(ch.tag).lower()
            name = ch.get('name') or ch.get('title') or txt(ch, 'name', 'title') or ''
            if tag in LINE_TAGS:
                pts = []
                for n in ch.iter():
                    if n is ch:
                        continue
                    if local(n.tag).lower() in ('trkpt', 'point', 'pt', 'landmark', 'wpt'):
                        c = _el_coord(n)
                        if c:
                            pts.append(c)
                if len(pts) > 1:
                    out.append(feature(LINE, pts, dict(_props(ch, group), name=name or _props(ch, group)['name'])))
                continue
            if tag in AREA_TAGS:
                pts = []
                for n in ch.iter():
                    c = _el_coord(n)
                    if c:
                        pts.append(c)
                if len(pts) > 2:
                    out.append(feature(AREA, pts, _props(ch, group)))
                continue
            if tag in POINT_TAGS:
                c = _el_coord(ch)
                if c:
                    out.append(feature(POINT, list(c), _props(ch, group)))
                continue
            if tag in GROUP_TAGS:
                walk(ch, name or group, depth + 1)
                continue
            if _el_coord(ch):
                out.append(feature(POINT, list(_el_coord(ch)), _props(ch, group)))
                continue
            walk(ch, group, depth + 1)

    walk(root, '')
    if not out:
        raise ValueError('не найдено точек с координатами')
    return out


# ---------------------------------------------------------------- CSV/TSV
LAT_NAMES = ('lat', 'latitude', 'y_wgs', 'wgs_lat', 'широта', 'b', 'φ')
LON_NAMES = ('lon', 'lng', 'long', 'longitude', 'x_wgs', 'wgs_lon', 'долгота', 'l', 'λ')
NAME_COLS = ('name', 'title', 'название', 'имя', 'точка', 'объект', 'label', 'id')
DESC_COLS = ('desc', 'description', 'описание', 'note', 'notes', 'примечание', 'комментарий')
ELE_COLS = ('ele', 'elev', 'elevation', 'высота', 'h', 'alt', 'altitude')


def sniff_delim(text):
    head = '\n'.join(text.splitlines()[:5])
    best, best_n = ';', -1
    for d in ('\t', ';', ',', '|'):
        n = head.count(d)
        if n > best_n:
            best, best_n = d, n
    return best if best_n > 0 else ';'


def parse_csv(text, sk42=False):
    text = text.replace('\ufeff', '')
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if not lines:
        raise ValueError('файл пуст')
    d = sniff_delim(text)
    rows = [[c.strip().strip('"') for c in ln.split(d)] for ln in lines]

    hdr_idx = 0
    for i in range(min(10, len(rows))):
        low = [c.lower() for c in rows[i]]
        if any(any(k in c for k in ('lat', 'широт', 'lon', 'долг', 'x', 'y')) for c in low):
            hdr_idx = i
            break
    header = [c.lower() for c in rows[hdr_idx]]
    body = rows[hdr_idx + 1:]

    def find(names):
        for i, h in enumerate(header):
            for n in names:
                if h == n or h.startswith(n) or n in h:
                    return i
        return None

    i_lat, i_lon = find(LAT_NAMES), find(LON_NAMES)
    i_name, i_desc, i_ele = find(NAME_COLS), find(DESC_COLS), find(ELE_COLS)
    i_x = find(('x', 'х'))
    i_y = find(('y', 'у'))

    out = []
    for r in body:
        if len(r) < 2:
            continue
        lat = lon = None
        if i_lat is not None and i_lon is not None:
            lat, lon = num(r[i_lat]), num(r[i_lon])
            if lat is not None and lon is not None and not (abs(lat) <= 90 and abs(lon) <= 180):
                lat = lon = None
        if lat is None and i_x is not None and i_y is not None:
            xx, yy = num(r[i_x]), num(r[i_y])
            if xx is not None and yy is not None:
                try:
                    if abs(yy) > 1e6 and 1 <= int(abs(yy) // 1e6) <= 60:
                        lat, lon = geo.sk42_inverse(xx, yy)
                    elif abs(xx) > 1e6:
                        lat, lon = geo.sk42_inverse(yy, xx)
                except Exception:
                    lat = lon = None
        if lat is None or lon is None:
            continue
        props = {'name': r[i_name] if i_name is not None and i_name < len(r) else '',
                 'desc': r[i_desc] if i_desc is not None and i_desc < len(r) else '',
                 'ele': num(r[i_ele]) if i_ele is not None and i_ele < len(r) else None}
        out.append(feature(POINT, [lon, lat], props))
    if not out:
        raise ValueError('не удалось найти колонки с координатами (широта/долгота или X/Y)')
    return out


# ---------------------------------------------------------------- бинарный LDK
LDK_MARK = b'\x68\x50\x50\x0e'
_LDK_KEY = re.compile(rb'\x00\x00\x00([\x03-\x1f])([A-Za-z_][A-Za-z0-9_]{2,29})')


def _ldk_props(seg, upto):
    """Свойства записи: цепочки [длина][ключ][тип][значение] до начала геометрии."""
    props = {}
    for m in _LDK_KEY.finditer(seg):
        if m.start() >= upto:
            break
        ln = m.group(1)[0]
        key = m.group(2)
        if ln != len(key):
            continue
        p = m.end()
        if p + 4 > len(seg):
            continue
        typ = struct.unpack_from('>i', seg, p)[0]
        p += 4
        name = key.decode('ascii', 'replace')
        if typ == -2:
            if p + 8 <= len(seg):
                v = struct.unpack_from('>i', seg, p + 4)[0]
                props[name] = v / 1e7 if abs(v) > 1000 else v
        elif 0 < typ < 8192 and p + typ <= len(seg):
            props[name] = seg[p:p + typ].decode('utf-8', 'replace')
    return props


def _ldk_ok(lon, lat):
    return 1e5 < abs(lon) < 180 * 10 ** 7 and 1e5 < abs(lat) < 90 * 10 ** 7


_LDK_NAMED = {
    'black': '#000000', 'white': '#ffffff', 'gray': '#808080', 'grey': '#808080',
    'silver': '#c0c0c0', 'red': '#ff0000', 'green': '#008000', 'blue': '#0000ff',
    'yellow': '#ffff00', 'cyan': '#00ffff', 'magenta': '#ff00ff', 'orange': '#ffa500',
    'purple': '#800080', 'brown': '#a52a2a', 'pink': '#ffc0cb', 'lime': '#00ff00',
    'maroon': '#800000', 'olive': '#808000', 'navy': '#000080', 'teal': '#008080',
}

_LDK_NAME_AT = re.compile(rb'\x00\x00\x00\x04name')
_LDK_COLOR_AT = re.compile(rb'\x00\x00\x00\x05color')
_LDK_SZE_AT = re.compile(rb'\x00\x00\x00\x03sze\xff\xff\xff\xfe')
_LDK_GEO_AT = re.compile(rb'\x00\x00\x00\x03lat\xff\xff\xff\xfe')


def _ldk_color(val):
    """#AARRGGBB и #RRGGBB → #rrggbb, имена вроде gray → hex."""
    if not val:
        return None
    s = str(val).strip()
    if s.startswith('#'):
        h = s[1:]
        if len(h) == 8:
            return '#' + h[2:].lower()
        if len(h) == 6:
            return '#' + h.lower()
        return None
    return _LDK_NAMED.get(s.lower(), '#808080')


def _ldk_read_str(data, p):
    if p + 4 > len(data):
        return None
    ln = struct.unpack_from('>i', data, p)[0]
    if not 0 < ln < 200 or p + 4 + ln > len(data):
        return None
    try:
        return data[p + 4:p + 4 + ln].decode('utf-8')
    except UnicodeDecodeError:
        return None


def _ldk_folders(data):
    """Папки файла: блоки с lat/lon/sze, затем имя и обычно цвет."""
    out = []
    n = len(data)
    for m in _LDK_SZE_AT.finditer(data):
        st = m.start()
        name, nb = None, None
        for w in _LDK_NAME_AT.finditer(data, max(0, st - 70), min(n, st + 300)):
            s = _ldk_read_str(data, w.end())
            if s and s.strip() and (nb is None or abs(w.start() - st) < abs(nb - st)):
                nb, name = w.start(), s
        if name is None:
            continue
        color, cb = None, None
        for w in _LDK_COLOR_AT.finditer(data, max(0, st - 70), min(n, st + 400)):
            p = w.end()
            if p + 4 > n:
                continue
            vl = struct.unpack_from('>i', data, p)[0]
            if not 0 < vl < 40 or p + 4 + vl > n:
                continue
            c = _ldk_color(data[p + 4:p + 4 + vl].decode('utf-8', 'replace'))
            if c and (cb is None or abs(w.start() - st) < abs(cb - st)):
                cb, color = w.start(), c
        out.append((st, name, color))
    out.sort()
    return out


def _ldk_block_end(seg, start):
    """Конец блока свойств папки: до начала геометрии записи."""
    p, n = start, len(seg)
    while p + 8 <= n:
        if seg[p:p + 12] == b'\x00\x00\x00\x03\xff\xff\xff\xff\x00\x00\x00\x05':
            p += 12
            continue
        ln = struct.unpack_from('>i', seg, p)[0]
        if not 0 < ln < 32:
            break
        key = seg[p + 4:p + 4 + ln]
        if not re.fullmatch(rb'[A-Za-z_][A-Za-z0-9_]{2,29}', key):
            break
        q = p + 4 + ln
        if q + 4 > n:
            break
        typ = struct.unpack_from('>i', seg, q)[0]
        q += 4
        if typ == -2:
            p = q + 8
        elif 0 < typ < 8192:
            p = q + typ
        else:
            break
    return p


def _ldk_root(data, upto):
    """Имя коллекции верхнего уровня (первое имя до первой папки)."""
    name = None
    for w in _LDK_NAME_AT.finditer(data, 0, max(0, upto)):
        s = _ldk_read_str(data, w.end())
        if s and s.strip() and not s.strip().isdigit():
            name = s.strip()
            break
    return name


def _ldk_points(seg, off):
    """Точки: [кол-во][8][lon][lat][8][lon][lat]..., углы в 1e-7 градуса."""
    if off + 16 > len(seg):
        return None
    n = struct.unpack_from('>i', seg, off)[0]
    if not 0 < n < 200000:
        return None
    pts = []
    for j in range(n):
        p = off + 4 + j * 12
        if p + 12 > len(seg) or struct.unpack_from('>i', seg, p)[0] != 8:
            return None
        lon, lat = struct.unpack_from('>ii', seg, p + 4)
        if not _ldk_ok(lon, lat):
            return None
        pts.append([round(lon / 1e7, 7), round(lat / 1e7, 7)])
    return pts


# новый формат: записи идут подряд, каждая отделена «00 00 00 01/02 ff ff ff ff»,
# геометрия — пары [00 00 00 08][lon int32][lat int32], затем свойства
LDK_SEP = re.compile(rb'\x00\x00\x00[\x01\x02]\xff\xff\xff\xff')


def _ldk_seg_points(seg):
    pts = []
    i, n = 0, len(seg)
    while i + 12 <= n:
        if seg[i:i + 4] == b'\x00\x00\x00\x08':
            lon, lat = struct.unpack_from('>ii', seg, i + 4)
            if _ldk_ok(lon, lat):
                pts.append([round(lon / 1e7, 7), round(lat / 1e7, 7)])
                i += 12
                continue
        i += 1
    return pts


def _ldk_colors(data):
    """Все значения цвета в порядке файла: (смещение, '#rrggbb')."""
    out = []
    n = len(data)
    for m in _LDK_COLOR_AT.finditer(data):
        p = m.end()
        if p + 4 > n:
            continue
        vl = struct.unpack_from('>i', data, p)[0]
        if not 3 < vl < 40 or p + 4 + vl > n:
            continue
        c = _ldk_color(data[p + 4:p + 4 + vl].decode('utf-8', 'replace'))
        if c:
            out.append((m.start(), c))
    return out


def _ldk_geom_at(seg):
    """Смещение первой точки геометрии записи."""
    for i in range(0, len(seg) - 12):
        if seg[i:i + 4] == b'\x00\x00\x00\x08':
            lon, lat = struct.unpack_from('>ii', seg, i + 4)
            if _ldk_ok(lon, lat):
                return i
    return 0


def _ldk_geoms(data):
    """Все точки геометрии по порядку: (смещение, lon, lat)."""
    out = []
    n = len(data)
    for m in re.finditer(re.escape(b'\x00\x00\x00\x08'), data):
        i = m.start()
        if i + 12 > n:
            break
        lon, lat = struct.unpack_from('>ii', data, i + 4)
        if _ldk_ok(lon, lat):
            out.append((i, round(lon / 1e7, 7), round(lat / 1e7, 7)))
    return out


def parse_ldk_stream(data):
    """Формат без маркеров: каждая запись — цвет, геометрия [00 00 00 08][lon][lat],
    затем свойства (name, desc). Папка и цвет общие для группы и задаются блоком
    с sze/lat/lon/name/color, поэтому берём последний блок перед точкой.
    """
    geoms = _ldk_geoms(data)
    if not geoms:
        return []
    folds = _ldk_folders(data)
    cols = _ldk_colors(data)
    fpos = [f[0] for f in folds]
    cpos = [c[0] for c in cols]
    root = _ldk_root(data, folds[0][0] if folds else geoms[0][0])
    n = len(data)
    out = []
    k = 0
    while k < len(geoms):
        g, lon, lat = geoms[k]
        pts = [[lon, lat]]
        j = k + 1
        while j < len(geoms) and geoms[j][0] == geoms[j - 1][0] + 12:
            pts.append([geoms[j][1], geoms[j][2]])
            j += 1
        end = geoms[j][0] if j < len(geoms) else n
        pr = _ldk_props(data[g + 12:end], end - g - 12)
        ci = bisect.bisect_right(cpos, g) - 1
        color = cols[ci][1] if ci >= 0 else None
        fi = bisect.bisect_right(fpos, g) - 1
        folder = folds[fi][1] if fi >= 0 else ''
        if len(pts) == 1:
            kind = POINT
        elif len(pts) >= 4 and pts[0] == pts[-1]:
            kind = AREA
        else:
            kind = LINE
        path = [p for p in (root, folder) if p]
        out.append(feature(kind, pts[0] if kind == POINT else pts,
                           {'name': pr.get('name') or pr.get('label') or '',
                            'desc': pr.get('desc', ''),
                            'ele': pr.get('ele'),
                            'color': color,
                            'folder': folder,
                            'path': path}))
        k = j
    return out


def _ldk_scan_pairs(data):
    """Запасной разбор: ищем любые пары [00 00 00 08][lon][lat] подряд."""
    out, cur, last_end = [], [], -10 ** 9
    i, n = 0, len(data) - 12
    while i <= n:
        if data[i:i + 4] == b'\x00\x00\x00\x08':
            lon, lat = struct.unpack_from('>ii', data, i + 4)
            if _ldk_ok(lon, lat):
                if cur and i - last_end > 12:
                    out.append(cur)
                    cur = []
                cur.append([round(lon / 1e7, 7), round(lat / 1e7, 7)])
                last_end = i + 12
                i += 12
                continue
        i += 1
    if cur:
        out.append(cur)
    return out


def _ldk_feats(groups, name='LDK'):
    out = []
    for pts in groups:
        if not pts:
            continue
        if len(pts) == 1:
            kind = POINT
        elif len(pts) >= 4 and pts[0] == pts[-1]:
            kind = AREA
        elif len(pts) >= 2:
            kind = LINE
        else:
            kind = POINT
        out.append(feature(kind, pts[0] if kind == POINT else pts, {'name': name}))
    return out


def parse_ldk_bin(data):
    """Бинарный файл AlpineQuest (магия 'LDK:')."""
    if not data.startswith(b'LDK:'):
        raise ValueError('это не бинарный LDK-файл')
    marks = [m.start() for m in re.finditer(re.escape(LDK_MARK), data)]
    if not marks:
        feats = parse_ldk_stream(data)
        if feats:
            return feats
        feats = _ldk_feats(_ldk_scan_pairs(data))
        if feats:
            return feats
        raise ValueError('в LDK-файле не найдено ни одной записи (размер %d байт, '
                         'начало %s)' % (len(data), data[:12].hex(' ')))
    bounds = marks + [len(data)]
    out = []
    for i in range(len(marks)):
        seg = data[bounds[i]:bounds[i + 1]]
        pts, at = None, 0
        for off in range(0, len(seg) - 16):
            cand = _ldk_points(seg, off)
            if cand:
                pts, at = cand, off
                break
        if not pts:
            continue
        pr = _ldk_props(seg, at)
        if len(pts) == 1:
            kind = POINT
        elif len(pts) >= 4 and pts[0] == pts[-1]:
            kind = AREA
        else:
            kind = LINE
        out.append(feature(kind, pts[0] if kind == POINT else pts,
                           {'name': pr.get('name') or 'LDK',
                            'desc': pr.get('desc', ''),
                            'ele': pr.get('ele')}))
    if not out:
        out = _ldk_feats(_ldk_scan_pairs(data))
    if not out:
        raise ValueError('LDK-файл прочитан, но записей с координатами нет (размер %d байт, '
                         'маркеров %d)' % (len(data), len(marks)))
    return out


# ---------------------------------------------------------------- фасад
def dedupe_features(feats):
    """Убирает полностью одинаковые точки (дубликаты в исходном файле)."""
    seen = set()
    out = []
    removed = 0
    for f in feats:
        if f.get('kind') == POINT:
            c = f.get('coords') or []
            if len(c) >= 2:
                pr = f.get('props') or {}
                alt = pr.get('ele')
                try:
                    key = ('p', round(float(c[0]), 7), round(float(c[1]), 7),
                           pr.get('name') or '', pr.get('desc') or '',
                           tuple(pr.get('path') or ()), pr.get('color') or '',
                           None if alt is None else round(float(alt), 2))
                except (TypeError, ValueError):
                    key = None
                if key is not None:
                    if key in seen:
                        removed += 1
                        continue
                    seen.add(key)
        out.append(f)
    return out, removed


def parse_bytes(name, data):
    low = (name or '').lower()
    if data[:4] == b'LDK:':
        feats, fmt = parse_ldk_bin(data), 'AlpineQuest (.ldk, бинарный)'
    elif data[:2] == b'PK':
        try:
            feats, fmt = parse_kmz(data), 'KMZ'
        except Exception:
            feats, fmt = parse_zip_any(data), 'AlpineQuest (.ldk, архив)'
    else:
        text, enc = sniff_text(data)
        s = strip_prefix(text).lstrip()[:20000].lower()
        if '<gpx' in s:
            feats, fmt = parse_gpx(text), 'GPX'
        elif '<kml' in s:
            feats, fmt = parse_kml(text), 'KML'
        elif s.startswith('<') and any(k in s for k in (
                'landmark', 'waypoint', 'track', 'point', 'group', 'collection', 'placemark')):
            feats, fmt = parse_landmarks(text), 'AlpineQuest (.ldk)'
        elif low.endswith(('.csv', '.tsv', '.txt')) or (s and not s.startswith('<')):
            feats, fmt = parse_csv(text), 'CSV'
        elif '<' in s:
            feats, fmt = parse_landmarks(text), 'AlpineQuest (.ldk)'
        else:
            raise ValueError('формат не распознан (кодировка %s, начало файла: %r)'
                             % (enc, data[:32]))
        if not feats and '<' in s:
            feats = parse_landmarks(text)
    feats, dup_removed = dedupe_features(feats)
    pts = sum(1 for f in feats if f['kind'] == POINT)
    lines_ = sum(1 for f in feats if f['kind'] in (LINE, AREA))
    res = {'format': fmt, 'features': feats, 'points': pts, 'lines': lines_,
           'duplicates': dup_removed}
    if len(feats) > 4000:
        res = pack(feats, fmt)
        res['duplicates'] = dup_removed
    return res


def pack(feats, fmt):
    """компактная упаковка больших наборов: пути, цвета и имена интернируются"""
    groups, gidx = [], {}
    colors, cidx = [], {}
    flat, names, descs, alts = [], [], [], []
    lns = []
    has_alt = False
    KEY = {'point': 'p', 'line': 'l', 'area': 'a'}

    def gi(path):
        k = tuple(path or ())
        if k not in gidx:
            gidx[k] = len(groups)
            groups.append(list(k))
        return gidx[k]

    def ci(col):
        if not col:
            return -1
        if col not in cidx:
            cidx[col] = len(colors)
            colors.append(col)
        return cidx[col]

    npts = 0
    for f in feats:
        pr = f.get('props') or {}
        if f['kind'] == POINT:
            c = f.get('coords') or []
            if len(c) < 2:
                continue
            flat.extend([round(c[0], 7), round(c[1], 7), ci(pr.get('color')),
                         gi(pr.get('path')), 0.0])
            names.append(pr.get('name') or '')
            descs.append(pr.get('desc') or '')
            alt = pr.get('ele')
            if alt is None and len(c) > 2:
                alt = c[2]
            if alt is None:
                alts.append(None)
            else:
                alts.append(round(float(alt), 1))
                has_alt = True
            npts += 1
        else:
            lns.append([KEY.get(f['kind'], 'l'), gi(pr.get('path')), ci(pr.get('color')),
                        (pr.get('width') or 0), pr.get('name') or '',
                        pr.get('route') and 1 or 0,
                        [[round(p[0], 7), round(p[1], 7)] for p in f['coords']]])
    res = {'format': fmt, 'compact': 1,
           'points': npts,
           'lines': len(lns),
           'groups': groups, 'colors': colors,
           'pt': flat, 'pn': names, 'pd': descs, 'ln': lns}
    if has_alt:
        res['pe'] = alts
    return res
