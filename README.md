# AlpineView

Просмотрщик карт, точек, треков и маршрутов для Windows: онлайн-карты и кэш тайлов, свои снимки и MBTiles, импорт GPX / KML / KMZ / CSV / LDK, папки и цвета точек, маршруты, проекты `.avp`, работа офлайн.

Актуальная версия — **0.86** на Rust + Tauri 2.

## Скачать

- GitHub: [Releases](https://github.com/Edentorum/alpineview/releases/latest)
- Зеркало на GitFlic: https://gitflic.ru/project/edentorum/alpineview
- Telegram: https://t.me/+xiN-khXrZJdkZDAy

Автообновление у установленных версий проверяет `update.json` в последнем релизе GitHub.

## Исходники

- `rust_app/` — актуальная версия на Rust + Tauri 2:
  - `rust_app/src-tauri/` — бэкенд (Rust): парсеры, MBTiles, кэш тайлов, слои, проекты, обновления;
  - `rust_app/web/` — интерфейс (HTML/CSS/JS), `transport.js` — связь с командами Tauri и протоколом тайлов.
- `app.py`, `parsers.py`, `geo.py`, `web/`, `installer/` — прежняя Python-версия 0.85 (архив, не развивается).
- `ROLLBACK.md` — как вернуться на Python-версию.

## Сборка (Windows)

Нужны Rust (stable), Node.js 20+ и Visual Studio Build Tools (C++).

```powershell
cd rust_app
npm install
npm run tauri build
```

Установщик появится в `rust_app/src-tauri/target/release/bundle/nsis/`.
