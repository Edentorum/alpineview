# Как вернуться на Python-версию (0.85)

Rust-версия (Tauri 2) живёт в папке `rust_app/` и не меняет Python-файлы.
Python-версия 0.85 остаётся рабочей и установленной; резервная копия исходников — в `_backup_python_version/` (git-коммит `ab15e52`).

## Что где лежит

- Python-версия: `app.py`, `parsers.py`, `geo.py`, `web/`, установщик `dist/AlpineView-Setup-0.85.exe` (Inno Setup, ставится в `%LOCALAPPDATA%\Programs\AlpineView`).
- Rust-версия: `rust_app/` (Tauri 2). Код — `rust_app/src-tauri/src/` (`main.rs`, `parsers.rs`, `state.rs`, `tiles.rs`, `mbtiles.rs`, `project.rs`, `geo.rs`), фронтенд — копия `web/` в `rust_app/web/`. Отличие фронтенда от Python-версии — только файл `transport.js` и одна строка `<script src="transport.js">` в `index.html`; `app.js`, `geo.js`, `style.css` не изменялись.
- Готовый установщик Rust-версии: `rust_app/src-tauri/target/release/bundle/nsis/` (при установке ставится рядом, в свою папку, и не удаляет Python-версию).
- Данные (слои, `ui-state.json`, кэш тайлов, `elev.json`, `mbtiles.json`) общие: Rust-версия при запуске ищет данные в `%LOCALAPPDATA%\Programs\AlpineView\AlpineView-data` (папка Python-установки), затем в `AlpineView-data` рядом со своим exe, затем в `%LOCALAPPDATA%\AlpineView`. Переменная `ALPINEVIEW_DATA` по-прежнему задаёт папку вручную.

## Возврат

1. Закройте Rust-версию AlpineView (процесс `alpineview.exe`).
2. Запустите прежнюю Python-версию: ярлык «AlpineView» на рабочем столе (или `%LOCALAPPDATA%\Programs\AlpineView\AlpineView.exe`).
   Ставить ничего заново не нужно. Если Python-версию уже удалили — поставьте `dist\AlpineView-Setup-0.85.exe`.
3. Данные не требуют переноса: Python-версия читает ту же папку `AlpineView-data`.

## Если Rust-версия не нужна совсем

- Удалить установку Rust-версии: «Параметры → Приложения → AlpineView» (деинсталлятор Tauri) либо запустить `uninstall.exe` в её папке установки. Python-установка при этом не затрагивается.
- Необязательно: удалить или переименовать `rust_app/` — на Python-версию это не влияет.

## Проверка, что всё цело

- Запустите Python-версию: в списке «Слои и карты» должны быть прежние слои и точки (`Точки12.11.26`, `точки все`, `лесополки`, `ВОЛС_ОСН`).
- На всякий случай исходники Python-версии 0.85 восстановимы из `_backup_python_version/` или из git: `git checkout ab15e52 -- app.py web parsers.py geo.py`.
