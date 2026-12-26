"""Геодезическое ядро: эллипсоиды, пересчёт датумов, Гаусс-Крюгер, UTM."""
import math

D2R = math.pi / 180.0
R2D = 180.0 / math.pi

ELL = {
    'wgs84': {'a': 6378137.0, 'f': 1.0 / 298.257223563},
    'kras': {'a': 6378245.0, 'f': 1.0 / 298.3},
    'sk95': {'a': 6378136.0, 'f': 1.0 / 298.257839303},
}


def prep(name='wgs84'):
    e = ELL[name]
    e2 = 2 * e['f'] - e['f'] * e['f']
    return {'a': e['a'], 'e2': e2, 'ep2': e2 / (1 - e2), 'f': e['f']}


def nrad(lat, E):
    return E['a'] / math.sqrt(1 - E['e2'] * math.sin(lat) ** 2)


def mrad(lat, E):
    s = math.sin(lat)
    return E['a'] * (1 - E['e2']) / (1 - E['e2'] * s * s) ** 1.5


def merid_arc(lat, E):
    e2 = E['e2']
    e4 = e2 * e2
    e6 = e4 * e2
    return E['a'] * (
        (1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * lat
        - (3 * e2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * math.sin(2 * lat)
        + (15 * e4 / 256 + 45 * e6 / 1024) * math.sin(4 * lat)
        - (35 * e6 / 3072) * math.sin(6 * lat)
    )


def footprint(S, E):
    lat = S / (E['a'] * (1 - E['e2'] / 4 - 3 * E['e2'] ** 2 / 64 - 5 * E['e2'] ** 3 / 256))
    for _ in range(12):
        d = S - merid_arc(lat, E)
        lat += d / mrad(lat, E)
        if abs(d) < 1e-9:
            break
    return lat


def gk_forward(lat, lon, lon0, E, k=1.0, fe=500000.0, fn=0.0):
    """Гаусс-Крюгер. Возвращает (X=север, Y=восток)."""
    t = math.tan(lat)
    ep2 = E['ep2']
    eta2 = ep2 * math.cos(lat) ** 2
    N = nrad(lat, E)
    S = merid_arc(lat, E)
    l = lon - lon0
    c = math.cos(lat)
    t2 = t * t
    x_e = N * (l * c
               + l ** 3 * c ** 3 / 6 * (1 - t2 + eta2)
               + l ** 5 * c ** 5 / 120 * (5 - 18 * t2 + t2 * t2 + 14 * eta2 - 58 * eta2 * t2))
    y_n = S + N * t * (l * l * c * c / 2
                       + l ** 4 * c ** 4 / 24 * (5 - t2 + 9 * eta2 + 4 * eta2 * eta2)
                       + l ** 6 * c ** 6 / 720 * (61 - 58 * t2 + t2 * t2))
    return (y_n * k + fn, x_e * k + fe)


def gk_inverse(X, Y, lon0, E, k=1.0, fe=500000.0, fn=0.0):
    """Обратный Гаусс-Крюгер. Аргументы (X=север, Y=восток)."""
    y_n = (X - fn) / k
    x_e = (Y - fe) / k
    latf = footprint(y_n, E)
    t = math.tan(latf)
    t2 = t * t
    eta2 = E['ep2'] * math.cos(latf) ** 2
    N = nrad(latf, E)
    M = mrad(latf, E)
    c = math.cos(latf)
    lat = (latf
           - t / (2 * M * N) * x_e ** 2
           + t / (24 * M * N ** 3) * (5 + 3 * t2 + eta2 - 9 * eta2 * t2) * x_e ** 4
           - t / (720 * M * N ** 5) * (61 + 90 * t2 + 45 * t2 * t2) * x_e ** 6)
    lon = (lon0
           + x_e / (N * c)
           - 1.0 / (6 * N ** 3 * c) * (1 + 2 * t2 + eta2) * x_e ** 3
           + 1.0 / (120 * N ** 5 * c) * (5 + 28 * t2 + 24 * t2 * t2 + 6 * eta2 + 8 * eta2 * t2) * x_e ** 5)
    return (lat * R2D, lon * R2D)


def geo2ecef(lat, lon, h, E):
    lat *= D2R
    lon *= D2R
    N = E['a'] / math.sqrt(1 - E['e2'] * math.sin(lat) ** 2)
    return ((N + h) * math.cos(lat) * math.cos(lon),
            (N + h) * math.cos(lat) * math.sin(lon),
            (N * (1 - E['e2']) + h) * math.sin(lat))


def ecef2geo(x, y, z, E):
    lon = math.atan2(y, x)
    p = math.hypot(x, y)
    lat = math.atan2(z, p * (1 - E['e2']))
    h = 0.0
    for _ in range(10):
        s = math.sin(lat)
        N = E['a'] / math.sqrt(1 - E['e2'] * s * s)
        h = p / math.cos(lat) - N
        lat = math.atan2(z, p * (1 - E['e2'] * N / (N + h)))
    s = math.sin(lat)
    N = E['a'] / math.sqrt(1 - E['e2'] * s * s)
    h = p / math.cos(lat) - N
    return (lat * R2D, lon * R2D, h)


def helmert(xyz, p, inverse=False):
    dx, dy, dz = p.get('dx', 0.0), p.get('dy', 0.0), p.get('dz', 0.0)
    rx = p.get('rx', 0.0) / 3600.0 * D2R
    ry = p.get('ry', 0.0) / 3600.0 * D2R
    rz = p.get('rz', 0.0) / 3600.0 * D2R
    s = p.get('s', 0.0) * 1e-6
    if inverse:
        dx, dy, dz = -dx, -dy, -dz
        rx, ry, rz, s = -rx, -ry, -rz, -s
    k = 1 + s
    x, y, z = xyz
    return (dx + k * (x - rz * y + ry * z),
            dy + k * (rz * x + y - rx * z),
            dz + k * (-ry * x + rx * y + z))


DEFAULT_SK42_WGS = {'dx': 23.92, 'dy': -141.27, 'dz': -80.90,
                    'rx': 0.0, 'ry': -0.35, 'rz': -0.82, 's': -0.12}

WGS = prep('wgs84')
KRAS = prep('kras')


def wgs84_to_sk42(lat, lon, params=None):
    p = params or DEFAULT_SK42_WGS
    ecef = geo2ecef(lat, lon, 0.0, WGS)
    sk = helmert(ecef, p, inverse=True)
    return ecef2geo(sk[0], sk[1], sk[2], KRAS)[:2]


def sk42_to_wgs84(lat, lon, params=None):
    p = params or DEFAULT_SK42_WGS
    ecef = geo2ecef(lat, lon, 0.0, KRAS)
    w = helmert(ecef, p, inverse=False)
    return ecef2geo(w[0], w[1], w[2], WGS)[:2]


def zone_from_lon(lon):
    return int((lon + 180.0) // 6) + 1


def lon_from_zone(z):
    return (z - 1) * 6 - 180.0 + 3.0


def sk42_forward(lat_wgs, lon_wgs, zone=None, params=None):
    lat, lon = wgs84_to_sk42(lat_wgs, lon_wgs, params)
    z = zone or zone_from_lon(lon)
    X, Y = gk_forward(lat * D2R, lon * D2R, lon_from_zone(z) * D2R, KRAS)
    return (X, Y + z * 1e6, z)


def sk42_inverse(X, Y, params=None):
    z = int(Y // 1e6)
    if z < 1 or z > 60:
        z = zone_from_lon(0)
    lon0 = lon_from_zone(z) * D2R
    lat, lon = gk_inverse(X, Y - z * 1e6, lon0, KRAS)
    return sk42_to_wgs84(lat, lon, params)


def utm_forward(lat, lon, zone=None):
    z = zone or zone_from_lon(lon)
    return gk_forward(lat * D2R, lon * D2R, lon_from_zone(z) * D2R, WGS, 0.9996, 500000.0, 0.0)


def utm_inverse(X, Y, zone):
    return gk_inverse(X, Y, lon_from_zone(zone) * D2R, WGS, 0.9996, 500000.0, 0.0)


def haversine(lat1, lon1, lat2, lon2):
    R = 6371008.8
    p1, p2 = lat1 * D2R, lat2 * D2R
    dp = (lat2 - lat1) * D2R
    dl = (lon2 - lon1) * D2R
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(math.sqrt(a))


def bearing(lat1, lon1, lat2, lon2):
    p1, p2 = lat1 * D2R, lat2 * D2R
    dl = (lon2 - lon1) * D2R
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0
