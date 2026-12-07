# Japan Tax-Free Tracker (PWA)

Offline, phone-first tracker for tax-free purchases on the Tokyo trip (Dec 23–28, 2026).
Plain HTML/CSS/JS, no build step, no server, no account. Data lives in IndexedDB on the phone.

## Deploy (needs HTTPS for camera, offline and Add to Home Screen)
Any static host works. Easiest options:
- **GitHub Pages:** push this folder to a repo → Settings → Pages → deploy from branch.
- **Netlify Drop:** drag this folder onto https://app.netlify.com/drop.

Then on the iPhone: open the URL in Safari → Share → Add to Home Screen → open from the icon.
Open each tab once while online so everything is cached.

Local test: `python3 -m http.server 8765` then http://localhost:8765.

## Files
- `index.html`, `styles.css`, `app.js`: UI (list, add/edit, QR scan, airport mode, export/settings)
- Adding a purchase is one screen: 1) scan receipt (fills price, tax, date and checks the ¥5,000 minimum), 2) scan the refund QR code, 3) check details and save.
- `ocr.js`: on-device receipt reading (Tesseract.js + Japanese model in `vendor/ocr/`, ~6 MB, cached for offline on first launch) and the ¥5,000 pre-tax minimum check
- `db.js`: IndexedDB wrapper · `zip.js`: dependency-free ZIP writer
- `vendor/jsQR.js`: QR decoder (jsQR 1.4.0, Apache-2.0), bundled so scanning works offline
- `sw.js`: offline cache. **Bump `VERSION` whenever you change any file**, or phones keep the old copy.

## Notes
- Only the last 4 digits of card / passport numbers are stored. Longer digit runs typed into notes are masked.
- Purchases from Nov 1, 2026 use the refund method: pay tax at the shop, and get it back after the customs check at departure. Visit Japan Web (Refund Procedure) does the customs check online at Haneda and Narita. The app only opens https://www.vjw.digital.go.jp/ and sends no data to it, because there is no public API.
- The USD rate is a manual setting (no network lookups).
