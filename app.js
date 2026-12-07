import { db, uid } from './db.js';
import { makeZip } from './zip.js';
import { readReceipt, prepareReader, releaseReader, MIN_PRETAX } from './ocr.js';

/* ---------- Constants ---------- */
const APP_VERSION = '5';
const STATUSES = ['Not registered', 'Registered', 'Refund pending', 'Refunded'];
const VJW_URL = 'https://www.vjw.digital.go.jp/';
const TRIP = { start: '2026-12-23', end: '2026-12-28' };
const DEFAULT_SETTINGS = { usdRate: 155, passportLast4: '', airport: 'HND', departure: '2026-12-28' };

const CHECKLIST = [
  ['registered', 'Every purchase is registered with its refund provider, with a refund destination (card or account) set.'],
  ['passport', 'Passport in hand: the same one you showed at the shops.'],
  ['goods', 'Tax-free goods in carry-on or easy to reach. Customs may ask to see them, so do customs before you check bags.'],
  ['consumables', 'Food, drinks and cosmetics are unopened. Anything used in Japan is not refunded.'],
  ['wifi', 'On airport Wi-Fi: open Visit Japan Web → Refund Procedure and check each purchase record.'],
  ['customs', 'If a record shows "Not Completed", go to the customs inspection area before security, with the goods.'],
  ['kiosk', 'If Visit Japan Web does not work for you, use a Tax Refund Kiosk instead.'],
  ['export', 'Exported the ZIP backup (receipts + CSV).'],
  ['time', 'Allowed extra time: queues at customs and kiosks can be long.'],
];

/* ---------- Icons (inline SVG, inherit text colour) ---------- */
const svg = (d, extra = '') => `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${d}</svg>`;
const ICON = {
  camera: svg('<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/>'),
  image: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>'),
  download: svg('<path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 19h14"/>'),
  scan: svg('<path d="M4 7V5a1 1 0 0 1 1-1h2M17 4h2a1 1 0 0 1 1 1v2M20 17v2a1 1 0 0 1-1 1h-2M7 20H5a1 1 0 0 1-1-1v-2"/><path d="M8 9h8M8 12h8M8 15h5"/>'),
  qr: svg('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M14 14h3v3h-3zM20 14v.01M20 20v.01M17 20h.01M20 17v.01"/>'),
  check: svg('<path d="M20 6 9 17l-5-5"/>'),
  alert: svg('<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>'),
  external: svg('<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
};

/* ---------- State ---------- */
const state = {
  purchases: [],
  scans: [],
  settings: { ...DEFAULT_SETTINGS },
  checklist: {},
  filter: 'all',
  scanMode: 'receipt', // last-used Scan mode: 'receipt' | 'qr'
  draft: null, // { id, isNew, photoIds: [] } for the open form
};

/* ---------- Utilities ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const view = $('#view');

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const yen = (n) => '¥' + Math.round(Number(n) || 0).toLocaleString('en-US');
const usd = (n) => '$' + ((Number(n) || 0) / (Number(state.settings.usdRate) || 1)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const statusClass = (s) => 'st-' + s.toLowerCase().replace(/\s+/g, '-');
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const defaultDate = () => {
  const t = today();
  return t >= TRIP.start && t <= TRIP.end ? t : TRIP.start;
};

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

// Only ever keep the last 4 digits of a card or passport number.
function last4(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.slice(-4);
}
function last4Passport(value) {
  const chars = String(value || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  return chars.slice(-4);
}
// Mask long digit runs and passport-like numbers that slip into free text.
function scrubSensitive(text) {
  let changed = false;
  const out = String(text || '')
    .replace(/\b(?:\d[ -]?){8,19}\b/g, (m) => { changed = true; return '••••' + last4(m); })
    .replace(/\b[A-Z]{1,2}\d{7,8}\b/gi, (m) => { changed = true; return '••••' + m.slice(-4); });
  return { text: out, changed };
}

// Haptic tap. Safari on iPhone has no vibration API, but iOS 18+ plays a light system haptic
// when a switch control toggles, and it follows the phone's System Haptics setting.
// Other phones use navigator.vibrate. Silently does nothing where neither is supported.
let hapticEl;
function haptic() {
  try {
    if (navigator.vibrate) { navigator.vibrate(40); return; }
    if (!hapticEl) {
      hapticEl = document.createElement('label');
      hapticEl.setAttribute('aria-hidden', 'true');
      hapticEl.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.setAttribute('switch', '');
      input.tabIndex = -1;
      input.style.cssText = 'width:1px;height:1px;min-height:0;margin:0;padding:0;';
      hapticEl.appendChild(input);
      document.body.appendChild(hapticEl);
    }
    hapticEl.click();
  } catch { /* no haptics available */ }
}

function isHttpUrl(s) {
  try { const u = new URL(s); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; }
}

function guessProvider(url) {
  if (!isHttpUrl(url)) return '';
  const host = new URL(url).hostname.replace(/^www\./, '');
  const known = [
    [/globalblue/i, 'Global Blue'],
    [/planet/i, 'Planet'],
    [/jtb/i, 'JTB'],
    [/gpp|g-tax|gtaxfree/i, 'GPP'],
    [/taxfree|tax-free|menzei/i, host],
  ];
  for (const [re, name] of known) if (re.test(host)) return name;
  // Registrable name: example.co.jp -> example, refund.example.com -> example
  const parts = host.split('.');
  const sld = /^(co|ne|or|go|ac|com|net|org)$/.test(parts[parts.length - 2] || '') && parts.length > 2;
  const core = (parts[parts.length - (sld ? 3 : 2)] || parts[0]).replace(/[-_]+/g, ' ');
  return core.charAt(0).toUpperCase() + core.slice(1);
}

function openExternal(url) {
  if (!isHttpUrl(url)) { toast('Not a web link'); return; }
  window.open(url, '_blank', 'noopener');
}

const tax = (p) => Number(p.taxYen) || 0;
const pending = () => state.purchases.filter((p) => p.status !== 'Refunded');

// Stores under ¥5,000 before tax on a given day don't qualify.
function underMinimum() {
  const groups = {};
  for (const p of state.purchases) {
    const k = (p.store || '').trim().toLowerCase() + '|' + p.date;
    groups[k] = (groups[k] || 0) + (Number(p.priceYen) || 0) - tax(p);
  }
  return new Set(Object.entries(groups).filter(([, v]) => v < 5000).map(([k]) => k));
}
const minKey = (p) => (p.store || '').trim().toLowerCase() + '|' + p.date;

function providers() {
  const set = new Set(['Global Blue', 'Planet', 'JTB', 'GPP', 'Store (in-house)']);
  state.purchases.forEach((p) => p.provider && set.add(p.provider));
  state.scans.forEach((s) => s.provider && set.add(s.provider));
  return [...set].sort();
}

async function compressImage(file, max = 1800, quality = 0.82) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((res) => c.toBlob((b) => res(b || file), 'image/jpeg', quality));
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ---------- Load / persist ---------- */
async function load() {
  state.purchases = await db.all('purchases');
  state.scans = await db.all('scans');
  state.settings = { ...DEFAULT_SETTINGS, ...((await db.get('kv', 'settings')) || {}) };
  state.checklist = (await db.get('kv', 'checklist')) || {};
}
const saveSettings = () => db.put('kv', state.settings, 'settings');
const saveChecklist = () => db.put('kv', state.checklist, 'checklist');

async function savePurchase(p) {
  p.updatedAt = Date.now();
  await db.put('purchases', p);
  const i = state.purchases.findIndex((x) => x.id === p.id);
  if (i >= 0) state.purchases[i] = p; else state.purchases.push(p);
}

async function setStatus(id, status) {
  const p = state.purchases.find((x) => x.id === id);
  if (!p) return;
  p.status = status;
  await savePurchase(p);
}

/* ---------- Router ---------- */
let cleanup = null;

async function route() {
  if (cleanup) { const c = cleanup; cleanup = null; await c(); }
  const hash = location.hash || '#/list';
  const [path, query] = hash.slice(1).split('?');
  const params = new URLSearchParams(query || '');
  const seg = path.split('/').filter(Boolean);
  const tab = seg[0] || 'list';

  document.querySelectorAll('.tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab || (tab === 'edit' && a.dataset.tab === 'list')));

  if (tab === 'new') await renderForm(null, params);
  else if (tab === 'edit') await renderForm(seg[1], params);
  else if (tab === 'scan') renderScan(params);
  else if (tab === 'airport') renderAirport();
  else if (tab === 'more') renderMore();
  else renderList();
  window.scrollTo(0, 0);
}

function setTitle(t) { $('#title').textContent = t; document.title = t + ' · Tax-Free'; }

/* ---------- List ---------- */
function renderList() {
  setTitle('Purchases');
  const under = underMinimum();
  const list = [...state.purchases]
    .filter((p) => state.filter === 'all' || p.status === state.filter)
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.createdAt - a.createdAt);

  const pend = pending();
  const notReg = state.purchases.filter((p) => p.status === 'Not registered').length;

  view.innerHTML = `
    <div class="kpis" style="margin-bottom:12px">
      <div class="kpi"><div class="v">${yen(pend.reduce((s, p) => s + tax(p), 0))}</div><div class="l">Tax still to come back</div></div>
      <div class="kpi"><div class="v">${state.purchases.length}</div><div class="l">Purchases · ${notReg} not registered</div></div>
    </div>
    <div class="filters" role="group" aria-label="Filter by status">
      ${['all', ...STATUSES].map((s) => `<button data-f="${esc(s)}" class="${state.filter === s ? 'on' : ''}">${s === 'all' ? 'All' : esc(s)}</button>`).join('')}
    </div>
    ${list.length ? list.map((p) => `
      <a class="card purchase" href="#/edit/${esc(p.id)}">
        <div class="top"><span class="store">${esc(p.store || 'Unnamed store')}</span><span class="amt">${yen(p.priceYen)}</span></div>
        <div class="sub">${esc(p.item || '—')} · ${esc(p.date || '')}${p.city ? ' · ' + esc(p.city) : ''}</div>
        <div class="meta">
          <span class="pill ${statusClass(p.status)}">${esc(p.status)}</span>
          <span class="pill">${esc(p.provider || 'No provider')}</span>
          <span class="pill">Tax ${yen(p.taxYen)}</span>
          ${p.consumable ? '<span class="pill">Consumable</span>' : ''}
          ${(p.photoCount || 0) ? `<span class="pill">${p.photoCount} photo${p.photoCount > 1 ? 's' : ''}</span>` : '<span class="pill pill-bad">No receipt photo</span>'}
          ${under.has(minKey(p)) ? '<span class="pill pill-warn">Under ¥5,000 pre-tax at this store today</span>' : ''}
        </div>
      </a>`).join('') : `
      <div class="empty">
        <p>No purchases${state.filter === 'all' ? ' yet' : ' with this status'}.</p>
        <div class="btns">
          <a class="btn primary" href="#/scan?mode=receipt">${ICON.scan} Scan a receipt</a>
          <a class="btn" href="#/scan?mode=qr">Scan a refund QR code</a>
          <a class="btn" href="#/new">Add by hand</a>
        </div>
      </div>`}
  `;
  view.querySelectorAll('[data-f]').forEach((b) => b.addEventListener('click', () => { state.filter = b.dataset.f; renderList(); }));
}

/* ---------- Form ---------- */
async function renderForm(id, params) {
  let p = id ? state.purchases.find((x) => x.id === id) : null;
  const isNew = !p;
  if (id && !p) { location.hash = '#/list'; return; }

  if (isNew) {
    const scan = params.get('scan') ? state.scans.find((s) => s.id === params.get('scan')) : null;
    p = {
      id: params.get('draft') || uid(), date: scan?.date || defaultDate(), store: scan?.store || '', city: 'Tokyo', item: '',
      priceYen: '', taxYen: '', taxRate: '10', consumable: false,
      provider: scan?.provider || '', providerUrl: scan?.url || '', scanId: scan?.id || '',
      status: 'Not registered', cardLast4: '', notes: '', photoCount: 0, createdAt: Date.now(),
    };
  } else {
    p = { ...p };
  }
  state.draft = { id: p.id, isNew, photoIds: [], saved: false };
  // A receipt photo taken on the Scan screen already belongs to this new purchase.
  if (isNew && params.get('draft')) state.draft.photoIds = (await db.photosFor(p.id)).map((ph) => ph.id);
  setTitle(isNew ? 'New purchase' : 'Edit purchase');

  const seg = (name, options, current) => `
    <div class="seg ${name === 'status' ? 'status-seg' : ''}" role="radiogroup">
      ${options.map(([v, label], i) => `
        <input type="radio" id="${name}-${i}" name="${name}" value="${esc(v)}" ${String(current) === String(v) ? 'checked' : ''}>
        <label for="${name}-${i}">${esc(label)}</label>`).join('')}
    </div>`;

  view.innerHTML = `
    <form id="pform" autocomplete="off" novalidate>
      <div class="card">
        <h2>Receipt</h2>
        <div class="photos" id="photos"></div>
        <div class="btns two">
          <label class="btn primary">${ICON.scan} Scan receipt<input id="cam" type="file" accept="image/*" capture="environment" hidden></label>
          <label class="btn">${ICON.image} Library<input id="lib" type="file" accept="image/*" multiple hidden></label>
        </div>
        <div id="ocrBox" aria-live="polite"></div>
      </div>

      <div class="card">
        <label class="field"><span>Store</span><input name="store" value="${esc(p.store)}" placeholder="e.g. Bic Camera Yurakucho" required></label>
        <div class="grid2">
          <label class="field"><span>Date</span><input type="date" name="date" value="${esc(p.date)}"></label>
          <label class="field"><span>City</span><input name="city" value="${esc(p.city)}"></label>
        </div>
        <label class="field"><span>Item</span><input name="item" value="${esc(p.item)}" placeholder="What you bought"></label>
        <label class="field"><span>Price in yen (including tax)</span><input name="priceYen" inputmode="numeric" pattern="[0-9]*" value="${esc(p.priceYen)}" placeholder="0"></label>
        <label class="field"><span>Tax rate (fills in the tax amount)</span>
          ${seg('taxRate', [['10', '10% standard'], ['8', '8% food & drink'], ['custom', 'Type it']], p.taxRate || '10')}
        </label>
        <label class="field"><span>Tax amount in yen</span><input name="taxYen" inputmode="numeric" pattern="[0-9]*" value="${esc(p.taxYen)}" placeholder="0"></label>
        <p class="small muted" id="pretax"></p>
        <div id="qual" aria-live="polite"></div>
        <label class="field"><span>Consumable (food, drink, cosmetics)?</span>
          ${seg('consumable', [['no', 'No'], ['yes', 'Yes, keep it unopened']], p.consumable ? 'yes' : 'no')}
        </label>
      </div>

      <div class="card">
        <label class="field"><span>Refund provider</span>
          <input name="provider" list="provlist" value="${esc(p.provider)}" placeholder="Shown on the store's QR / receipt">
          <datalist id="provlist">${providers().map((v) => `<option value="${esc(v)}">`).join('')}</datalist>
        </label>
        <label class="field"><span>Provider registration link</span><input name="providerUrl" type="url" inputmode="url" value="${esc(p.providerUrl)}" placeholder="https://…"></label>
        ${p.providerUrl && isHttpUrl(p.providerUrl) ? `<button type="button" class="btn" id="openProv" style="margin-bottom:14px">${ICON.external} Open registration link</button>` : ''}
        <label class="field"><span>Status</span>${seg('status', STATUSES.map((s) => [s, s]), p.status)}</label>
        <label class="field"><span>Refund card: last 4 digits only</span><input name="cardLast4" inputmode="numeric" pattern="[0-9]*" value="${esc(p.cardLast4)}" placeholder="1234"></label>
        <label class="field"><span>Notes</span><textarea name="notes" placeholder="Receipt no., which bag it's in, etc.">${esc(p.notes)}</textarea></label>
      </div>

      <div class="btns">
        <button class="btn primary" type="submit">Save purchase</button>
        ${isNew ? '' : '<button class="btn danger" type="button" id="del">Delete purchase</button>'}
        <a class="btn" href="#/list">Cancel</a>
      </div>
    </form>`;

  const form = $('#pform');
  const f = (n) => form.elements.namedItem(n); // not elements[n]: 'item' collides with elements.item()

  // Photos
  const photosEl = $('#photos');
  async function drawPhotos() {
    const photos = await db.photosFor(p.id);
    photosEl.querySelectorAll('img').forEach((i) => URL.revokeObjectURL(i.src));
    photosEl.innerHTML = photos.length ? photos.map((ph) => `
      <figure><img src="${URL.createObjectURL(ph.blob)}" alt="Receipt photo"><button type="button" data-del="${esc(ph.id)}" aria-label="Remove photo">×</button></figure>`).join('')
      : '<p class="muted small" style="grid-column:1/-1;margin:0">Scan the receipt and the total and tax fill in automatically.</p>';
    if (ocrState === 'idle') ocrIdle(photos.length > 0);
    photosEl.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Remove this photo?')) return;
      await db.del('photos', b.dataset.del);
      await syncPhotoCount();
      drawPhotos();
    }));
    return photos.length;
  }
  async function syncPhotoCount() {
    const n = (await db.photosFor(p.id)).length;
    p.photoCount = n;
    if (!isNew) {
      const stored = state.purchases.find((x) => x.id === p.id);
      if (stored) { stored.photoCount = n; await db.put('purchases', stored); }
    }
  }
  async function addFiles(files) {
    let lastBlob = null;
    for (const file of files) {
      const blob = await compressImage(file);
      const ph = { id: uid(), purchaseId: p.id, blob, type: 'image/jpeg', createdAt: Date.now() };
      await db.put('photos', ph);
      state.draft.photoIds.push(ph.id);
      lastBlob = blob;
    }
    await syncPhotoCount();
    drawPhotos();
    // Read the receipt automatically when the amount hasn't been typed yet.
    if (lastBlob && !numVal('priceYen')) runOcr(lastBlob);
    else toast(files.length > 1 ? `${files.length} photos added` : 'Photo added');
  }

  /* Receipt reading (on device) */
  const ocrBox = $('#ocrBox');
  let ocrState = 'idle';
  function ocrIdle(hasPhoto) {
    ocrState = 'idle';
    ocrBox.innerHTML = hasPhoto ? `<button type="button" class="btn small-btn" id="ocrBtn" style="margin-top:10px">${ICON.scan} Read total from receipt</button>` : '';
    $('#ocrBtn')?.addEventListener('click', () => runOcr());
  }
  async function runOcr(blob) {
    if (!blob) {
      const photos = (await db.photosFor(p.id)).sort((a, b) => a.createdAt - b.createdAt);
      blob = photos[photos.length - 1]?.blob;
    }
    if (!blob) return;
    ocrState = 'busy';
    ocrBox.innerHTML = `
      <div class="ocr-status" role="progressbar" aria-label="Reading receipt" aria-valuemin="0" aria-valuemax="100">
        <div class="row between"><span id="ocrMsg">Reading receipt…</span><span id="ocrPct" class="muted"></span></div>
        <div class="bar"><div class="fill busy" id="ocrFill"></div></div>
      </div>`;
    // One bar across all steps. If the reader is already loaded, reading fills the whole bar.
    let loading = false;
    const setProgress = (pct, msg) => {
      const fill = $('#ocrFill');
      if (!fill) return;
      fill.classList.remove('busy');
      fill.style.width = Math.max(3, Math.min(100, pct)) + '%';
      $('#ocrPct').textContent = Math.round(pct) + '%';
      $('.ocr-status')?.setAttribute('aria-valuenow', Math.round(pct));
      if (msg) $('#ocrMsg').textContent = msg;
    };
    try {
      const r = await readReceipt(blob, (m) => {
        const pr = m.progress || 0;
        if (m.status === 'loading tesseract core') { loading = true; setProgress(pr * 25, 'Starting receipt reader…'); }
        else if (m.status === 'loading language traineddata') { loading = true; setProgress(25 + pr * 25, 'Loading Japanese text model…'); }
        else if (/initializ/.test(m.status)) setProgress(loading ? 52 : 3, 'Starting receipt reader…');
        else if (m.status === 'recognizing text') setProgress(loading ? 55 + pr * 45 : 3 + pr * 97, 'Reading receipt…');
      });
      setProgress(100, 'Done');
      if (r.found) haptic();
      db.put('kv', true, 'ocrReady');
      if (!document.body.contains(ocrBox)) return;
      showOcr(r);
    } catch (err) {
      if (!document.body.contains(ocrBox)) return;
      ocrState = 'result';
      ocrBox.innerHTML = `<div class="ocr-result warn">${ICON.alert}<div>${esc(err.message || 'Could not read the receipt')} Type the amounts in instead.</div></div>`;
    }
  }
  function showOcr(r) {
    ocrState = 'result';
    if (!r.found) {
      ocrBox.innerHTML = `<div class="ocr-result warn">${ICON.alert}<div>Couldn't find a total on this receipt. Type it in, or retake the photo flat, close up and well lit.
        <button type="button" class="btn small-btn" id="ocrRetry" style="margin-top:8px">Read again</button></div></div>`;
      $('#ocrRetry').addEventListener('click', () => runOcr());
      return;
    }
    const autoFill = !numVal('priceYen');
    ocrBox.innerHTML = `
      <div class="ocr-result">
        <div style="flex:1;min-width:0">
          <div class="row between"><strong>From the receipt</strong><span class="small muted">${r.confidence === 'high' ? 'Total and tax agree' : 'Check against the photo'}</span></div>
          <div class="small" style="margin-top:4px">Total <b>${yen(r.total)}</b> · ${r.tax ? `Tax <b>${yen(r.tax)}</b>` : 'Tax not printed clearly (estimated)'}${r.date ? ` · ${esc(r.date)}` : ''}</div>
          <div class="small" id="ocrVerdict" style="margin-top:6px;font-weight:600"></div>
          <div class="btns two" style="margin-top:8px">
            <button type="button" class="btn small-btn ${autoFill ? '' : 'primary'}" id="ocrUse">${autoFill ? 'Filled in ✓' : 'Use these'}</button>
            <button type="button" class="btn small-btn" id="ocrRetry">Read again</button>
          </div>
        </div>
      </div>`;
    $('#ocrUse').addEventListener('click', () => { applyOcr(r); toast('Amounts filled in from the receipt'); });
    $('#ocrRetry').addEventListener('click', () => runOcr());
    if (autoFill) { applyOcr(r); toast('Amounts read from the receipt. Check them.'); }
    updateQual();
  }
  function applyOcr(r) {
    f('priceYen').value = r.total;
    if (r.tax) {
      const fit = ['10', '8'].find((rate) => Math.abs(r.tax - Math.floor((r.total * +rate) / (100 + +rate))) <= 2) || 'custom';
      form.querySelector(`input[name=taxRate][value="${fit}"]`).checked = true;
      f('taxYen').value = r.tax;
      updateTax(false);
    } else {
      updateTax(true);
    }
    if (r.date && isNew && r.date >= '2026-01-01' && r.date <= '2027-12-31') f('date').value = r.date;
    updateQual();
  }
  $('#cam').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
  $('#lib').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
  drawPhotos();
  if (isNew && params.get('ocr')) runOcr();

  // Tax auto-fill
  function numVal(n) { return Number(String(f(n).value).replace(/\D/g, '')) || 0; }
  const rateVal = () => form.querySelector('input[name=taxRate]:checked')?.value || '10';
  function updateTax(fromPrice) {
    const price = Number(String(f('priceYen').value).replace(/\D/g, '')) || 0;
    const rate = rateVal();
    if (fromPrice && rate !== 'custom') {
      const r = Number(rate); // integer math avoids float errors (3240 @ 8% = 240)
      f('taxYen').value = price ? Math.floor((price * r) / (100 + r)) : '';
    }
    const t = Number(String(f('taxYen').value).replace(/\D/g, '')) || 0;
    $('#pretax').textContent = price ? `Before tax: ${yen(price - t)} · Tax back ≈ ${yen(t)} (${usd(t)}), before any provider fee.` : '';
    updateQual();
  }

  // Tax-free minimum: ¥5,000 before tax, per store, per day (same-store same-day receipts add up).
  function qualification() {
    const price = numVal('priceYen');
    if (!price) return null;
    const mine = price - numVal('taxYen');
    const key = f('store').value.trim().toLowerCase() + '|' + f('date').value;
    const others = f('store').value.trim() ? state.purchases.filter((x) => x.id !== p.id && minKey(x) === key) : [];
    const otherPre = others.reduce((s, x) => s + (Number(x.priceYen) || 0) - tax(x), 0);
    return { mine, others: others.length, total: mine + otherPre };
  }
  function updateQual() {
    const el = $('#qual');
    const q = qualification();
    const v = $('#ocrVerdict');
    if (v) {
      v.className = 'small ' + (q && q.total >= MIN_PRETAX ? 'verdict-ok' : 'verdict-bad');
      v.textContent = !q ? '' : q.total >= MIN_PRETAX ? '✓ Qualifies for a tax refund' : `Below the ${yen(MIN_PRETAX)} minimum before tax: ${yen(MIN_PRETAX - q.total)} short`;
    }
    if (!q) { el.innerHTML = ''; return; }
    if (q.mine >= MIN_PRETAX) {
      el.innerHTML = `<div class="qual ok">${ICON.check}<div><b>Qualifies for a tax refund.</b> ${yen(q.mine)} before tax (minimum ${yen(MIN_PRETAX)}).</div></div>`;
    } else if (q.total >= MIN_PRETAX) {
      el.innerHTML = `<div class="qual ok">${ICON.check}<div><b>Qualifies together with your ${q.others} other receipt${q.others > 1 ? 's' : ''} from this store today:</b> ${yen(q.total)} before tax in total.</div></div>`;
    } else {
      el.innerHTML = `<div class="qual bad">${ICON.alert}<div><b>Below the tax-free minimum.</b> ${yen(q.total)} before tax${q.others ? ' including your other receipts from this store today' : ''}; the minimum is ${yen(MIN_PRETAX)}. Spend <b>${yen(MIN_PRETAX - q.total)}</b> more before tax at this store today to qualify.</div></div>`;
    }
  }
  f('store').addEventListener('input', updateQual);
  f('date').addEventListener('change', updateQual);
  f('priceYen').addEventListener('input', () => updateTax(true));
  form.querySelectorAll('input[name=taxRate]').forEach((r) => r.addEventListener('change', () => updateTax(true)));
  f('taxYen').addEventListener('input', () => {
    form.querySelector('input[name=taxRate][value=custom]').checked = true;
    updateTax(false);
  });
  updateTax(false);

  // Last-4 guard
  f('cardLast4').addEventListener('input', (e) => {
    const raw = e.target.value.replace(/\D/g, '');
    if (raw.length > 4) toast('Only the last 4 digits are kept');
    e.target.value = raw.slice(-4);
  });

  $('#openProv')?.addEventListener('click', () => openExternal(f('providerUrl').value));

  $('#del')?.addEventListener('click', async () => {
    if (!confirm('Delete this purchase and its photos?')) return;
    await db.delPurchase(p.id);
    state.purchases = state.purchases.filter((x) => x.id !== p.id);
    state.draft.saved = true;
    toast('Deleted');
    location.hash = '#/list';
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const num = (n) => { const v = String(f(n).value).replace(/\D/g, ''); return v === '' ? '' : Number(v); };
    const notes = scrubSensitive(f('notes').value);
    const providerUrl = f('providerUrl').value.trim();
    if (providerUrl && !isHttpUrl(providerUrl)) { toast('Registration link must start with https://'); f('providerUrl').focus(); return; }
    if (!f('store').value.trim()) { toast('Add the store name'); f('store').focus(); return; }
    Object.assign(p, {
      store: f('store').value.trim(),
      date: f('date').value,
      city: f('city').value.trim(),
      item: f('item').value.trim(),
      priceYen: num('priceYen'),
      taxYen: num('taxYen'),
      taxRate: rateVal(),
      consumable: form.querySelector('input[name=consumable]:checked')?.value === 'yes',
      provider: f('provider').value.trim(),
      providerUrl,
      status: form.querySelector('input[name=status]:checked')?.value || 'Not registered',
      cardLast4: last4(f('cardLast4').value),
      notes: notes.text,
      photoCount: (await db.photosFor(p.id)).length,
    });
    const q = qualification();
    await savePurchase(p);
    state.draft.saved = true;
    toast(q && q.total < MIN_PRETAX ? `Saved. Under the ${yen(MIN_PRETAX)} minimum at this store today.` : notes.changed ? 'Saved. Long numbers in notes were masked.' : 'Saved');
    location.hash = '#/list';
  });

  // If a new purchase is abandoned, drop its photos.
  cleanup = async () => {
    photosEl.querySelectorAll('img').forEach((i) => URL.revokeObjectURL(i.src));
    const d = state.draft;
    state.draft = null;
    if (d && d.isNew && !d.saved) for (const pid of d.photoIds) await db.del('photos', pid);
  };
}

/* ---------- Scan ---------- */
function scanSwitch(mode) {
  return `
    <div class="modeswitch" role="tablist" aria-label="What to scan">
      <a role="tab" href="#/scan?mode=receipt" class="${mode === 'receipt' ? 'on' : ''}" aria-selected="${mode === 'receipt'}">${ICON.scan} Receipt</a>
      <a role="tab" href="#/scan?mode=qr" class="${mode === 'qr' ? 'on' : ''}" aria-selected="${mode === 'qr'}">${ICON.qr} Refund QR</a>
    </div>`;
}

function renderScan(params) {
  const mode = params?.get('mode') || state.scanMode;
  state.scanMode = mode === 'qr' ? 'qr' : 'receipt';
  if (state.scanMode === 'receipt') return renderReceiptScan();
  renderQrScan();
}

function renderReceiptScan() {
  setTitle('Scan');
  view.innerHTML = `
    ${scanSwitch('receipt')}
    <div class="card hero">
      <div class="hero-ico">${ICON.scan}</div>
      <h2>Scan a receipt</h2>
      <p class="muted small">Take a photo of the receipt. The app reads the total and tax, and checks the ${yen(MIN_PRETAX)} tax-free minimum. It all happens on this phone.</p>
      <div class="btns">
        <label class="btn primary" id="rcamBtn">${ICON.camera} Take receipt photo<input id="rcam" type="file" accept="image/*" capture="environment" hidden></label>
        <label class="btn">${ICON.image} Choose from library<input id="rlib" type="file" accept="image/*" hidden></label>
      </div>
    </div>
    <div class="card small">
      <h3>For a good read</h3>
      <ul class="tips">
        <li>Lay the receipt flat in good light, with no shadow or glare.</li>
        <li>Fill the screen with it. On a long receipt, make sure the total line (合計) is in the photo.</li>
        <li>Check the amounts against the receipt before saving.</li>
      </ul>
    </div>`;
  const onFile = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    $('#rcamBtn').classList.add('loading');
    const blob = await compressImage(file);
    const purchaseId = uid();
    await db.put('photos', { id: uid(), purchaseId, blob, type: 'image/jpeg', createdAt: Date.now() });
    location.hash = `#/new?draft=${purchaseId}&ocr=1`;
  };
  $('#rcam').addEventListener('change', onFile);
  $('#rlib').addEventListener('change', onFile);
}

function renderQrScan() {
  setTitle('Scan');
  let stream = null;
  let raf = 0;
  let stopped = false;

  view.innerHTML = `
    ${scanSwitch('qr')}
    <p class="small muted" style="margin:0 0 10px">Scan the refund QR code the store shows you, to save its registration link.</p>
    <div id="scanArea">
      <div class="scanner" id="scanner" hidden>
        <video id="video" playsinline muted></video>
        <div class="frame"></div>
        <div class="hint">Point at the store's refund QR code</div>
      </div>
      <div class="btns" style="margin-top:12px">
        <button class="btn primary" id="startCam">${ICON.camera} Start camera</button>
        <label class="btn">${ICON.image} Scan from a photo<input id="qrPhoto" type="file" accept="image/*" hidden></label>
      </div>
    </div>
    <div id="result"></div>
    <div id="scanList" style="margin-top:16px"></div>`;

  const video = $('#video');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  function stop() {
    stopped = true;
    cancelAnimationFrame(raf);
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  cleanup = stop;

  function decode(source, w, h) {
    const scale = Math.min(1, 1000 / Math.max(w, h));
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return window.jsQR ? window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' }) : null;
  }

  let last = 0;
  function tick(t) {
    if (stopped) return;
    raf = requestAnimationFrame(tick);
    if (t - last < 180 || video.readyState < 2) return;
    last = t;
    const code = decode(video, video.videoWidth, video.videoHeight);
    if (code && code.data) {
      // Freeze the picture, turn the frame green and tap, then show the result.
      stopped = true;
      cancelAnimationFrame(raf);
      video.pause();
      $('#scanner .frame').classList.add('found');
      $('#scanner .hint').textContent = '✓ QR code found';
      haptic();
      setTimeout(() => {
        stop();
        if (!document.body.contains(video)) return; // user left the screen
        $('#scanner').hidden = true;
        $('#scanner .frame').classList.remove('found');
        $('#scanner .hint').textContent = "Point at the store's refund QR code";
        $('#startCam').innerHTML = `${ICON.camera} Scan another`;
        showResult(code.data);
      }, 700);
    }
  }

  $('#startCam').addEventListener('click', async () => {
    if (!navigator.mediaDevices?.getUserMedia) { toast('Camera not available. Use "Scan from a photo".'); return; }
    try {
      stopped = false;
      $('#result').innerHTML = '';
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      video.srcObject = stream;
      $('#scanner').hidden = false;
      await video.play();
      raf = requestAnimationFrame(tick);
    } catch (err) {
      toast('Camera blocked. Allow camera access, or use "Scan from a photo".');
    }
  });

  $('#qrPhoto').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const code = decode(img, img.naturalWidth, img.naturalHeight);
      URL.revokeObjectURL(url);
      if (code?.data) { haptic(); showResult(code.data); } else toast('No QR code found in that photo');
    };
    img.src = url;
  });

  function showResult(data) {
    const url = isHttpUrl(data) ? data : '';
    $('#result').innerHTML = `
      <div class="card" style="margin-top:12px">
        <h2>QR code found</h2>
        <p class="url">${esc(data)}</p>
        ${url ? '' : '<p class="small muted">This is not a web link. It is saved as text.</p>'}
        <form id="sform">
          <label class="field"><span>Refund provider</span><input name="provider" list="provlist2" value="${esc(guessProvider(data))}"><datalist id="provlist2">${providers().map((v) => `<option value="${esc(v)}">`).join('')}</datalist></label>
          <label class="field"><span>Store</span><input name="store" placeholder="Store name"></label>
          <div class="btns">
            ${url ? '<button type="button" class="btn primary" data-act="open">${ICON.external} Save & open link to register</button>' : ''}
            <button type="button" class="btn ${url ? '' : 'primary'}" data-act="add">Save & add purchase</button>
            <button type="button" class="btn" data-act="save">Save only</button>
          </div>
        </form>
      </div>`;
    const sf = $('#sform');
    sf.elements.store.focus();
    sf.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', async () => {
      const scan = {
        id: uid(), url: data, provider: sf.elements.provider.value.trim(), store: sf.elements.store.value.trim(),
        date: defaultDate(), scannedAt: Date.now(),
      };
      // Open synchronously, inside the tap, so iOS doesn't block the new tab.
      if (b.dataset.act === 'open') openExternal(url);
      await db.put('scans', scan);
      state.scans.push(scan);
      if (b.dataset.act === 'add') location.hash = `#/new?scan=${scan.id}`;
      else { toast('QR saved'); $('#result').innerHTML = ''; drawScans(); }
    }));
  }

  function drawScans() {
    const scans = [...state.scans].sort((a, b) => b.scannedAt - a.scannedAt);
    $('#scanList').innerHTML = scans.length ? `<h2 style="font-size:18px">Saved QR codes</h2>` + scans.map((s) => {
      const linked = state.purchases.filter((p) => p.scanId === s.id).length;
      return `
      <div class="card">
        <div class="row between"><strong>${esc(s.provider || 'Unknown provider')}</strong><span class="small muted">${esc(s.store || '')}</span></div>
        <p class="url muted">${esc(s.url)}</p>
        <p class="small muted" style="margin:0 0 8px">${new Date(s.scannedAt).toLocaleString()} · ${linked} purchase${linked === 1 ? '' : 's'} linked</p>
        <div class="btns two">
          ${isHttpUrl(s.url) ? `<button class="btn" data-open="${esc(s.id)}">${ICON.external} Open</button>` : ''}
          <a class="btn" href="#/new?scan=${esc(s.id)}">Add purchase</a>
        </div>
        <button class="btn small-btn danger" data-rm="${esc(s.id)}" style="margin-top:8px">Delete</button>
      </div>`;
    }).join('') : '';
    $('#scanList').querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => openExternal(state.scans.find((s) => s.id === b.dataset.open)?.url)));
    $('#scanList').querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Delete this saved QR code? Purchases keep their link.')) return;
      await db.del('scans', b.dataset.rm);
      state.scans = state.scans.filter((s) => s.id !== b.dataset.rm);
      drawScans();
    }));
  }
  drawScans();
}

/* ---------- Airport mode ---------- */
function renderAirport() {
  setTitle('Airport mode');
  const pend = pending();
  const totalPending = pend.reduce((s, p) => s + tax(p), 0);
  const refunded = state.purchases.filter((p) => p.status === 'Refunded').reduce((s, p) => s + tax(p), 0);
  const notReg = pend.filter((p) => p.status === 'Not registered');
  const consumables = pend.filter((p) => p.consumable);
  const noPhoto = pend.filter((p) => !p.photoCount);
  const online = navigator.onLine;

  const groups = {};
  for (const p of pend) (groups[p.provider || 'No provider set'] ||= []).push(p);
  const groupNames = Object.keys(groups).sort();

  const done = CHECKLIST.filter(([k]) => state.checklist[k]).length;
  const airportName = { HND: 'Haneda (HND)', NRT: 'Narita (NRT)' }[state.settings.airport] || state.settings.airport;

  view.innerHTML = `
    <div class="card">
      <div class="muted small">Tax expected back (${pend.length} pending)</div>
      <div class="big">${yen(totalPending)}</div>
      <div class="muted">≈ ${usd(totalPending)} at ¥${esc(state.settings.usdRate)}/USD · before provider fees</div>
      ${refunded ? `<div class="small" style="margin-top:6px;color:var(--ok)">Already refunded: ${yen(refunded)} (${usd(refunded)})</div>` : ''}
      <div class="small muted" style="margin-top:6px">Departing ${esc(airportName)} on ${esc(state.settings.departure)}${state.settings.passportLast4 ? ` · passport ••••${esc(state.settings.passportLast4)}` : ''}</div>
    </div>

    <div class="btns" style="margin-bottom:12px">
      <button class="btn primary" id="vjw" ${online ? '' : 'disabled'}>${online ? ICON.external + ' Open Visit Japan Web' : 'Offline: connect to airport Wi-Fi to open Visit Japan Web'}</button>
    </div>
    <p class="small muted" style="margin-top:-4px">In Visit Japan Web, log in and choose <b>Refund Procedure</b>. It confirms your export with customs; it does not pay the refund itself. Each refund provider pays to the destination you registered with them.</p>

    ${notReg.length ? `<div class="card danger-note"><strong>${notReg.length} purchase${notReg.length > 1 ? 's' : ''} not registered with a refund provider.</strong> Open each provider link below and register before you leave.</div>` : ''}
    ${consumables.length ? `<div class="card warn">${consumables.length} consumable item${consumables.length > 1 ? 's' : ''}: keep unopened. Anything used in Japan is not refunded.</div>` : ''}
    ${noPhoto.length ? `<div class="card warn">${noPhoto.length} pending purchase${noPhoto.length > 1 ? 's have' : ' has'} no receipt photo.</div>` : ''}

    <h2 style="font-size:18px">Pending refunds by provider</h2>
    ${groupNames.length ? groupNames.map((g) => {
      const items = groups[g];
      const sum = items.reduce((s, p) => s + tax(p), 0);
      const link = items.find((p) => isHttpUrl(p.providerUrl))?.providerUrl;
      return `
      <details class="card" open>
        <summary><span style="flex:1">${esc(g)} · ${items.length}</span><span>${yen(sum)}</span></summary>
        ${link ? `<button class="btn" data-link="${esc(link)}" style="margin:6px 0 10px">${ICON.external} Open ${esc(g)} link</button>` : ''}
        ${items.map((p) => `
          <div style="border-top:1px solid var(--line);padding:10px 0">
            <div class="row between"><a href="#/edit/${esc(p.id)}" style="color:inherit"><strong>${esc(p.store || 'Unnamed')}</strong></a><span>${yen(p.taxYen)}</span></div>
            <div class="small muted">${esc(p.item || '—')} · ${esc(p.date)}${p.consumable ? ' · consumable' : ''}${p.cardLast4 ? ' · card ••••' + esc(p.cardLast4) : ''}</div>
            <div class="row" style="margin-top:6px"><span class="pill ${statusClass(p.status)}">${esc(p.status)}</span></div>
            <div class="btns three" style="margin-top:8px">
              ${p.status === 'Not registered' ? `<button class="btn" data-st="Registered" data-id="${esc(p.id)}">Registered</button>` : ''}
              ${p.status !== 'Refund pending' ? `<button class="btn" data-st="Refund pending" data-id="${esc(p.id)}">Customs done</button>` : ''}
              <button class="btn" data-st="Refunded" data-id="${esc(p.id)}">Refunded</button>
            </div>
          </div>`).join('')}
      </details>`;
    }).join('') : '<div class="card empty">Nothing pending.</div>'}

    <div class="card">
      <div class="row between"><h2 style="margin:0">Departure checklist</h2><span class="muted">${done}/${CHECKLIST.length}</span></div>
      ${CHECKLIST.map(([k, text]) => `
        <label class="check ${state.checklist[k] ? 'done' : ''}"><input type="checkbox" data-ck="${k}" ${state.checklist[k] ? 'checked' : ''}><span>${esc(text)}</span></label>`).join('')}
      <button id="resetCk" class="btn small-btn" style="margin-top:8px">Reset checklist</button>
    </div>
    <a class="btn" href="#/more">Export receipts ZIP</a>`;

  $('#vjw').addEventListener('click', () => openExternal(VJW_URL));
  view.querySelectorAll('[data-link]').forEach((b) => b.addEventListener('click', () => openExternal(b.dataset.link)));
  view.querySelectorAll('[data-st]').forEach((b) => b.addEventListener('click', async () => {
    await setStatus(b.dataset.id, b.dataset.st);
    toast(`Marked ${b.dataset.st.toLowerCase()}`);
    renderAirport();
  }));
  view.querySelectorAll('[data-ck]').forEach((c) => c.addEventListener('change', async () => {
    state.checklist[c.dataset.ck] = c.checked;
    c.closest('.check').classList.toggle('done', c.checked);
    await saveChecklist();
  }));
  $('#resetCk').addEventListener('click', async () => { state.checklist = {}; await saveChecklist(); renderAirport(); });

  const onNet = () => renderAirport();
  window.addEventListener('online', onNet);
  window.addEventListener('offline', onNet);
  cleanup = () => { window.removeEventListener('online', onNet); window.removeEventListener('offline', onNet); };
}

/* ---------- Export & settings ---------- */
function safeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'store';
}

async function buildExport() {
  const sorted = [...state.purchases].sort((a, b) => (a.date || '').localeCompare(b.date || '') || a.createdAt - b.createdAt);
  const files = [];
  const photoNames = {};
  let n = 0;
  for (const p of sorted) {
    n++;
    const photos = await db.photosFor(p.id);
    photoNames[p.id] = [];
    photos.forEach((ph, i) => {
      const name = `receipts/${String(n).padStart(2, '0')}_${p.date || 'nodate'}_${safeName(p.store)}${photos.length > 1 ? '_' + (i + 1) : ''}.jpg`;
      photoNames[p.id].push(name);
      files.push({ name, data: ph.blob });
    });
  }
  const csv = buildCsv(sorted, photoNames);
  files.unshift({ name: 'summary.html', data: buildSummaryHtml(sorted, photoNames) });
  files.unshift({ name: 'purchases.csv', data: csv });
  return { zip: await makeZip(files), csv, count: sorted.length };
}

function buildCsv(rows, photoNames = {}) {
  const head = ['Date', 'Store', 'City', 'Item', 'Price JPY (incl. tax)', 'Tax JPY', 'Pre-tax JPY', 'Tax USD', 'Consumable', 'Refund provider', 'Status', 'Refund card last 4', 'Provider link', 'Receipt photos', 'Notes'];
  const q = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const lines = [head.map(q).join(',')];
  for (const p of rows) {
    lines.push([
      p.date, p.store, p.city, p.item, p.priceYen, p.taxYen,
      (Number(p.priceYen) || 0) - tax(p),
      ((tax(p)) / (Number(state.settings.usdRate) || 1)).toFixed(2),
      p.consumable ? 'Yes' : 'No', p.provider, p.status, p.cardLast4, p.providerUrl,
      (photoNames[p.id] || []).join(' '), p.notes,
    ].map(q).join(','));
  }
  // BOM so Excel reads Japanese store names correctly.
  return '﻿' + lines.join('\r\n') + '\r\n';
}

function summaryTable(rows, photoNames = {}) {
  const totalPrice = rows.reduce((s, p) => s + (Number(p.priceYen) || 0), 0);
  const totalTax = rows.reduce((s, p) => s + tax(p), 0);
  const pendTax = rows.filter((p) => p.status !== 'Refunded').reduce((s, p) => s + tax(p), 0);
  return `
  <h1>Japan tax-free purchases</h1>
  <p>Trip: Tokyo, Dec 23–28, 2026 · Generated ${esc(new Date().toLocaleString())}${state.settings.passportLast4 ? ` · Passport ••••${esc(state.settings.passportLast4)}` : ''}</p>
  <p><b>${rows.length}</b> purchases · Spent <b>${yen(totalPrice)}</b> · Tax <b>${yen(totalTax)}</b> · Still pending <b>${yen(pendTax)}</b> (≈ ${usd(pendTax)} at ¥${esc(state.settings.usdRate)}/USD)</p>
  <table>
    <thead><tr><th>Date</th><th>Store</th><th>Item</th><th class="num">Price ¥</th><th class="num">Tax ¥</th><th>Cons.</th><th>Provider</th><th>Status</th><th>Card</th><th>Receipts</th></tr></thead>
    <tbody>${rows.map((p) => `<tr><td>${esc(p.date)}</td><td>${esc(p.store)}${p.city ? '<br><small>' + esc(p.city) + '</small>' : ''}</td><td>${esc(p.item)}</td><td class="num">${yen(p.priceYen)}</td><td class="num">${yen(p.taxYen)}</td><td>${p.consumable ? 'Yes' : 'No'}</td><td>${esc(p.provider)}</td><td>${esc(p.status)}</td><td>${p.cardLast4 ? '••••' + esc(p.cardLast4) : ''}</td><td>${(photoNames[p.id] || []).map((n) => esc(n.split('/').pop())).join('<br>') || (p.photoCount ? p.photoCount + ' photo(s)' : '—')}</td></tr>`).join('')}</tbody>
  </table>`;
}

function buildSummaryHtml(rows, photoNames) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Japan tax-free summary</title>
  <style>body{font:14px -apple-system,sans-serif;margin:20px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #999;padding:4px 6px;text-align:left;vertical-align:top}.num{text-align:right}</style>
  </head><body>${summaryTable(rows, photoNames)}</body></html>`;
}

async function shareOrDownload(blob, filename) {
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: filename }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function renderMore() {
  setTitle('Export & settings');
  const s = state.settings;
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;

  view.innerHTML = `
    <div class="card">
      <h2>Export</h2>
      <p class="small muted">ZIP holds every receipt photo, <code>purchases.csv</code> and a printable <code>summary.html</code>. Share it to Files, AirDrop or email on airport Wi-Fi.</p>
      <div class="btns">
        <button class="btn primary" id="exZip">${ICON.download} Export ZIP (photos + CSV)</button>
        <button class="btn" id="exCsv">CSV only</button>
        <button class="btn" id="exPdf">Print / Save as PDF</button>
      </div>
    </div>

    <div class="card">
      <h2>Settings</h2>
      <form id="setf">
        <label class="field"><span>Yen per US dollar (enter today's rate)</span><input name="usdRate" inputmode="decimal" value="${esc(s.usdRate)}"></label>
        <label class="field"><span>Passport: last 4 characters only (optional)</span><input name="passportLast4" autocapitalize="characters" value="${esc(s.passportLast4)}" placeholder="e.g. 1234"></label>
        <div>
          <label class="field"><span>Departure airport</span>
            <select name="airport"><option value="HND" ${s.airport === 'HND' ? 'selected' : ''}>Haneda (HND)</option><option value="NRT" ${s.airport === 'NRT' ? 'selected' : ''}>Narita (NRT)</option></select></label>
          <label class="field"><span>Departure date</span><input type="date" name="departure" value="${esc(s.departure)}"></label>
        </div>
        <button class="btn primary" type="submit">Save settings</button>
      </form>
    </div>

    ${standalone ? '' : `<div class="card"><h2>Install on iPhone</h2><p class="small">In Safari, tap <b>Share</b> → <b>Add to Home Screen</b>. Then open it from the home screen. Your data lives in that installed app.</p></div>`}

    <div class="card">
      <h2>Receipt reader</h2>
      <p class="small muted" id="ocrInfo">Reads the total and tax from receipt photos, on this phone only. Nothing is uploaded.</p>
      <button class="btn" id="ocrPrep">${ICON.download} Download for offline use (about 6 MB)</button>
    </div>

    <div class="card">
      <h2>Storage</h2>
      <p class="small muted" id="storeInfo">Everything is stored only on this device. No account, no server.</p>
      <div class="btns">
        <button class="btn" id="persist">Keep data safe from clean-up</button>
        <button class="btn danger" id="wipe">Delete all data</button>
      </div>
    </div>

    <div class="card small muted">
      <p style="margin-top:0">Version ${APP_VERSION}</p>
      <h3>About the refund</h3>
      <p>Since 1 November 2026 Japan uses a refund method: you pay the tax at the shop and get it back after customs confirms the goods leave Japan. You have to leave within 90 days of purchase, and buy at least ¥5,000 before tax per store per day.</p>
      <p>Visit Japan Web can do the customs check online at Haneda and Narita. Kiosks are the fallback. This app never sends your data to Visit Japan Web: there is no public API.</p>
    </div>`;

  $('#exZip').addEventListener('click', async (e) => {
    if (!state.purchases.length) { toast('No purchases to export'); return; }
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = 'Building ZIP…';
    try {
      const { zip, count } = await buildExport();
      await shareOrDownload(zip, `japan-taxfree-${today()}.zip`);
      toast(`Exported ${count} purchases`);
    } catch (err) {
      toast('Export failed: ' + err.message);
    } finally {
      btn.disabled = false; btn.innerHTML = `${ICON.download} Export ZIP (photos + CSV)`;
    }
  });
  $('#exCsv').addEventListener('click', async () => {
    const rows = [...state.purchases].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    await shareOrDownload(new Blob([buildCsv(rows)], { type: 'text/csv' }), `japan-taxfree-${today()}.csv`);
  });
  $('#exPdf').addEventListener('click', () => {
    const rows = [...state.purchases].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    let area = document.getElementById('print-area');
    if (!area) { area = document.createElement('div'); area.id = 'print-area'; document.body.appendChild(area); }
    area.innerHTML = summaryTable(rows);
    window.print();
  });

  $('#setf').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fm = e.target.elements;
    const rate = parseFloat(String(fm.usdRate.value).replace(',', '.'));
    state.settings = {
      ...state.settings,
      usdRate: rate > 0 ? rate : DEFAULT_SETTINGS.usdRate,
      passportLast4: last4Passport(fm.passportLast4.value),
      airport: fm.airport.value,
      departure: fm.departure.value || DEFAULT_SETTINGS.departure,
    };
    await saveSettings();
    fm.passportLast4.value = state.settings.passportLast4;
    toast('Settings saved');
  });
  $('#setf').elements.passportLast4.addEventListener('input', (e) => {
    const raw = e.target.value.replace(/[^0-9A-Za-z]/g, '');
    if (raw.length > 4) toast('Only the last 4 characters are kept');
    e.target.value = raw.slice(-4).toUpperCase();
  });

  (async () => {
    if (!navigator.storage?.estimate) return;
    const { usage } = await navigator.storage.estimate();
    const persisted = await navigator.storage.persisted?.();
    $('#storeInfo').textContent = `Everything is stored only on this device (${(usage / 1048576).toFixed(1)} MB used). No account, no server.${persisted ? ' Protected from automatic clean-up.' : ''}`;
  })();
  const ocrInfo = (ready) => {
    if (!ready) return;
    $('#ocrInfo').textContent = 'Ready offline. Reads the total and tax from receipt photos, on this phone only. Nothing is uploaded.';
    $('#ocrPrep').hidden = true;
  };
  db.get('kv', 'ocrReady').then(ocrInfo);
  $('#ocrPrep').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = 'Downloading…';
    try {
      await prepareReader();
      await db.put('kv', true, 'ocrReady');
      ocrInfo(true);
      toast('Receipt reader ready offline');
    } catch (err) {
      toast(err.message || 'Download failed. Try again on Wi-Fi.');
      btn.disabled = false; btn.innerHTML = `${ICON.download} Download for offline use (about 6 MB)`;
    }
  });
  $('#persist').addEventListener('click', async () => {
    const ok = await navigator.storage?.persist?.();
    toast(ok ? 'Storage protected' : 'Browser decides. Installing to the home screen helps.');
  });
  $('#wipe').addEventListener('click', async () => {
    if (!confirm('Delete ALL purchases, photos and QR codes from this device? Export first if you need a copy.')) return;
    if (!confirm('This cannot be undone. Delete everything?')) return;
    for (const p of state.purchases) await db.delPurchase(p.id);
    for (const sc of state.scans) await db.del('scans', sc.id);
    state.purchases = []; state.scans = [];
    toast('All data deleted');
    location.hash = '#/list';
  });
}

/* ---------- Boot ---------- */
function updateNet() {
  const el = $('#net');
  el.textContent = navigator.onLine ? 'Online' : 'Offline';
  el.classList.toggle('online', navigator.onLine);
}

async function boot() {
  updateNet();
  window.addEventListener('online', updateNet);
  window.addEventListener('offline', updateNet);
  await load();
  window.addEventListener('hashchange', route);
  await route();
  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return;
      if (state.draft) toast('App updated. Reopen it to use the new version.');
      else location.reload();
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      // iOS keeps home-screen apps alive in the background, so also look for updates
      // each time the app comes back to the foreground, not only on a full restart.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && navigator.onLine) reg.update().catch(() => {});
      });
    }).catch(() => {});
  }
  navigator.storage?.persist?.().catch(() => {});
  // Fetch the receipt reader once in the background so it works offline in Japan.
  if (navigator.onLine && !(await db.get('kv', 'ocrReady'))) {
    setTimeout(async () => {
      if (state.draft) return; // don't compete with an open form; it loads on demand there
      try {
        await prepareReader();
        await db.put('kv', true, 'ocrReady');
        if (!state.draft) await releaseReader();
      } catch { /* try again next launch */ }
    }, 4000);
  }
}

boot().catch((err) => {
  view.innerHTML = `<div class="card danger-note">Could not start: ${esc(err.message)}. Private browsing can block storage.</div>`;
});
