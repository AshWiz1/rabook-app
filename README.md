# rabook — reader (static web app)

Installable PWA for reading `.rabook` books (EPUB + audiobook, word-synced): word-level
highlighting, tap-to-seek, playback speed, layouts, EPUB TOC contents and more.

This repository is the published static reader only — it is served by GitHub Pages at
**https://ashwiz1.github.io/rabook-app/**.

- Open the URL on Android/desktop Chrome → **Install app** / **Add to Home screen** to use it as an app; once loaded it works offline (service worker caches the app shell) and all books stay on the device (OPFS/IndexedDB).
- On a phone: **Import .rabook…** to load a book exported from the main rabook app.
- Server features (server transcription, page-audio downloader, shared PC library) need the full rabook server (`serve.py`) — on this static host they are simply unavailable; syncing still works fully in the browser (WebGPU/WASM).
