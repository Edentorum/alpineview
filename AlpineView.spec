# -*- mode: python ; coding: utf-8 -*-
import os
import sys
import site

from PyInstaller.building.datastruct import Tree

DATAS = [('web', 'web'), ('icon.ico', '.')]
BINARIES = []
HIDDEN = []


def _site_dirs():
    out = []
    try:
        out.append(site.getsitepackages()[0])
    except Exception:
        pass
    try:
        out.append(site.getusersitepackages())
    except Exception:
        pass
    return [p for p in out if p and os.path.isdir(p)]


for sp in _site_dirs():
    lib = os.path.join(sp, 'webview', 'lib')
    if os.path.isdir(lib):
        DATAS += Tree(lib, prefix='webview/lib')
    rt = os.path.join(sp, 'pythonnet', 'runtime')
    for name in ('Python.Runtime.dll', 'Python.Runtime.deps.json', 'ClrLoader.dll'):
        p = os.path.join(rt, name)
        if os.path.isfile(p):
            BINARIES.append((p, 'pythonnet/runtime'))
    cl = os.path.join(sp, 'clr_loader')
    for name in os.listdir(cl) if os.path.isdir(cl) else []:
        if name.lower().endswith('.dll'):
            BINARIES.append((os.path.join(cl, name), 'clr_loader'))

HIDDEN += [
    'webview',
    'webview.platforms.winforms',
    'webview.platforms.edgechromium',
    'webview.util',
    'clr_loader',
    'pythonnet',
    'clr',
]

a = Analysis(
    ['app.py'],
    pathex=[],
    binaries=BINARIES,
    datas=DATAS,
    hiddenimports=HIDDEN,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['tkinter', 'unittest', 'pydoc_data'],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='AlpineView',
    icon=os.path.join(os.getcwd(), 'icon.ico'),
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
