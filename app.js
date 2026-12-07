import { db, uid } from './db.js';
import { makeZip } from './zip.js';
import { readReceipt, prepareReader, releaseReader, MIN_PRETAX } from './ocr.js';

/* ---------- Constants ---------- */
const APP_VERSION = '9';
const STATUSES = ['Not registered', 'Registered', 'Refund pending', 'Refunded'];
const VJW_URL = 'https://www.vjw.digital.go.jp/';
const TRIP = { start: '2026-12-23', end: '2026-12-28' };
const DEFAULT_SETTINGS = { usdRate: 155, passportLast4: '', airport: 'HND', departure: '2026-12-28', cards: [], defaultCard: '' };

const CHECKLIST = [
  ['registered', 'Every purchase registered with its refund company'],
  ['passport', 'Passport in hand'],
  ['goods', 'Tax-free goods in carry-on (do customs before bag drop)'],
  ['consumables', 'Food, drink, cosmetics unopened'],
  ['wifi', 'Wi-Fi "Customs_WiFi_For_TaxRefund", password jcustoms'],
  ['vjw', 'Visit Japan Web → Refund Procedure → refresh → Confirm'],
  ['customs', '"Not Completed"? Go to customs before security, with the goods'],
  ['kiosk', 'Long queue? Kiosks are also airside, near the gates'],
  ['export', 'Receipts exported (ZIP)'],
  ['time', 'Extra time for queues'],
];

/* ---------- Icons (inline SVG, inherit text colour) ---------- */
const svg = (d, extra = '') => `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${d}</svg>`;
const ICON = {
  camera: svg('<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/>'),
  image: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>'),
  download: svg('<path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 19h14"/>'),
  scan: svg('<path d="M4 7V5a1 1 0 0 1 1-1h2M17 4h2a1 1 0 0 1 1 1v2M20 17v2a1 1 0 0 1-1 1h-2M7 20H5a1 1 0 0 1-1-1v-2"/><path d="M8 9h8M8 12h8M8 15h5"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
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
  sort: 'new',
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

async function compressImage(file, max = 2400, quality = 0.85) {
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
  state.sort = (await db.get('kv', 'sort')) || 'new';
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
  else if (tab === 'scan') { location.replace('#/new'); return; } // old link: scanning now lives in Add
  else if (tab === 'airport') renderAirport();
  else if (tab === 'more') renderMore('export');
  else if (tab === 'settings') renderMore('settings');
  else renderList();
  window.scrollTo(0, 0);
}

function setTitle(t) { $('#title').textContent = t; document.title = t + ' · Tax-Free'; }

/* ---------- List ---------- */
const byDate = (a, b) => (a.date || '').localeCompare(b.date || '') || a.createdAt - b.createdAt;
const price = (p) => Number(p.priceYen) || 0;
const SORTS = {
  new: ['Newest', (a, b) => byDate(b, a)],
  old: ['Oldest', byDate],
  high: ['Price: high to low', (a, b) => price(b) - price(a)],
  low: ['Price: low to high', (a, b) => price(a) - price(b)],
  store: ['Store A–Z', (a, b) => (a.store || '').localeCompare(b.store || '') || byDate(a, b)],
};
function renderList() {
  setTitle('Purchases');
  const under = underMinimum();
  const list = [...state.purchases]
    .filter((p) => state.filter === 'all' || p.status === state.filter)
    .sort(SORTS[state.sort]?.[1] || SORTS.new[1]);

  const pend = pending();
  const notReg = state.purchases.filter((p) => p.status === 'Not registered').length;

  view.innerHTML = `
    <div class="kpis" style="margin-bottom:12px">
      <div class="kpi"><div class="v">${yen(pend.reduce((s, p) => s + tax(p), 0))}</div><div class="l">Tax to come back</div></div>
      <div class="kpi"><div class="v">${state.purchases.length}</div><div class="l">${notReg ? `<span class="pill-warn">${notReg} not registered</span>` : 'Purchases'}</div></div>
    </div>
    ${state.purchases.length ? `<div class="listbar">
      <select id="fsel" aria-label="Show">${['all', ...STATUSES].map((s) => `<option value="${esc(s)}" ${state.filter === s ? 'selected' : ''}>${s === 'all' ? 'All' : esc(s)}</option>`).join('')}</select>
      <select id="ssel" aria-label="Sort">${Object.entries(SORTS).map(([k, [label]]) => `<option value="${k}" ${state.sort === k ? 'selected' : ''}>${label}</option>`).join('')}</select>
    </div>` : ''}
    ${list.length ? list.map((p) => `
      <a class="card purchase" href="#/edit/${esc(p.id)}">
        <div class="top"><span class="store">${esc(p.store || 'Unnamed store')}</span><span class="amt">${yen(p.priceYen)}</span></div>
        <div class="sub">${esc(p.date || '')}${p.item ? ' · ' + esc(p.item) : ''}</div>
        <div class="meta">
          <span class="pill ${statusClass(p.status)}">${esc(p.status)}</span>
          ${p.photoCount ? '' : '<span class="pill pill-bad">No receipt</span>'}
          ${under.has(minKey(p)) ? '<span class="pill pill-warn">Under ¥5,000</span>' : ''}
        </div>
      </a>`).join('') : `
      <div class="empty">
        <p>No purchases${state.filter === 'all' ? ' yet' : ' with this status'}.</p>
        ${state.filter === 'all' ? `<a class="btn primary" href="#/new">${ICON.plus} Add a purchase</a>` : ''}
      </div>`}
  `;
  $('#fsel')?.addEventListener('change', (e) => { state.filter = e.target.value; renderList(); });
  $('#ssel')?.addEventListener('change', (e) => { state.sort = e.target.value; db.put('kv', state.sort, 'sort'); renderList(); });
}

/* ---------- Form ---------- */
async function renderForm(id, params) {
  let p = id ? state.purchases.find((x) => x.id === id) : null;
  const isNew = !p;
  if (id && !p) { location.hash = '#/list'; return; }

  if (isNew) {
    p = {
      id: uid(), date: defaultDate(), store: '', city: 'Tokyo', item: '',
      priceYen: '', taxYen: '', taxRate: '10', consumable: false,
      provider: '', providerUrl: '',
      status: 'Not registered', notes: '', photoCount: 0, createdAt: Date.now(), items: [],
      ...defaultPayment(),
    };
  } else {
    p = { ...p };
    if (!p.items) p.items = p.item ? [{ name: p.item, price: '' }] : [];
    if (!p.payment) p.payment = p.cardLast4 ? 'card' : '';
  }
  state.draft = { id: p.id, isNew, photoIds: [], saved: false };
  setTitle(isNew ? 'New purchase' : 'Edit purchase');

  const seg = (name, options, current) => `
    <div class="seg ${name === 'status' ? 'status-seg' : ''}" role="radiogroup">
      ${options.map(([v, label], i) => `
        <input type="radio" id="${name}-${i}" name="${name}" value="${esc(v)}" ${String(current) === String(v) ? 'checked' : ''}>
        <label for="${name}-${i}">${esc(label)}</label>`).join('')}
    </div>`;

  view.innerHTML = `
    <form id="pform" autocomplete="off" novalidate>
      ${isNew ? `<button type="button" class="btn small-btn" id="tillQr" style="margin-bottom:12px">${ICON.qr} Show my tax-free QR</button>` : ''}

      <div class="card">
        <h2 class="step"><span>1</span> Receipt</h2>
        <div class="photos" id="photos"></div>
        <button type="button" class="btn primary" id="cam">${ICON.camera} Scan receipt</button>
        <label class="linkbtn">Choose from library<input id="lib" type="file" accept="image/*" multiple hidden></label>
        <div id="ocrBox" aria-live="polite"></div>
        <div id="qual" aria-live="polite"></div>
      </div>

      <div class="card">
        <h2 class="step"><span>2</span> Refund QR <small class="muted">if given</small></h2>
        <div id="qrDone"></div>
        <button type="button" class="btn primary" id="qrScan">${ICON.qr} Scan refund QR</button>
      </div>

      <div class="card">
        <h2 class="step"><span>3</span> Details</h2>
        <label class="field"><span>Store</span><input name="store" value="${esc(p.store)}" placeholder="Store name" required></label>
        <div class="grid2">
          <label class="field"><span>Price incl. tax (¥)</span><input name="priceYen" inputmode="numeric" pattern="[0-9]*" value="${esc(p.priceYen)}" placeholder="0"></label>
          <label class="field"><span>Date</span><input type="date" name="date" value="${esc(p.date)}"></label>
        </div>
        <div class="field"><span>Items</span><div id="items"></div>
          <button type="button" class="linkbtn left" id="addItem">${ICON.plus} Add item</button></div>
        <div class="field" style="margin-bottom:0"><span>Paid with</span><div id="pay"></div><div id="payNote"></div></div>
        <details class="more">
          <summary>More</summary>
          <label class="field"><span>Tax (¥)</span><input name="taxYen" inputmode="numeric" pattern="[0-9]*" value="${esc(p.taxYen)}" placeholder="0"></label>
          <label class="field"><span>Tax rate</span>
            ${seg('taxRate', [['10', '10%'], ['8', '8% food'], ['custom', 'Typed']], p.taxRate || '10')}
          </label>
          <label class="field"><span>Food, drink or cosmetics?</span>
            ${seg('consumable', [['no', 'No'], ['yes', 'Yes (keep unopened)']], p.consumable ? 'yes' : 'no')}
          </label>
          <label class="field"><span>Status</span>${seg('status', STATUSES.map((s) => [s, s]), p.status)}</label>
          <label class="field"><span>Refund company</span>
            <input name="provider" list="provlist" value="${esc(p.provider)}" placeholder="From the refund QR">
            <datalist id="provlist">${providers().map((v) => `<option value="${esc(v)}">`).join('')}</datalist>
          </label>
          <label class="field"><span>Registration link</span><input name="providerUrl" type="url" inputmode="url" value="${esc(p.providerUrl)}" placeholder="https://…"></label>
          <label class="field"><span>City</span><input name="city" value="${esc(p.city)}"></label>
          <label class="field" style="margin-bottom:0"><span>Notes</span><textarea name="notes">${esc(p.notes)}</textarea></label>
        </details>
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
      <figure><img src="${URL.createObjectURL(ph.blob)}" alt="Receipt photo" data-view="${esc(ph.id)}"><button type="button" data-del="${esc(ph.id)}" aria-label="Remove photo">×</button></figure>`).join('')
      : '';
    photosEl.hidden = !photos.length;
    photosEl.querySelectorAll('[data-view]').forEach((img) => img.addEventListener('click', () => openViewer(photos.find((ph) => ph.id === img.dataset.view).blob)));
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
  async function addFiles(files, { read = true } = {}) {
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
    // Every new receipt photo is read, and its numbers replace what's in the form.
    if (lastBlob) {
      if (read) runOcr(lastBlob);
      // Many receipts carry the refund registration QR code: pick it up from the same photo.
      qrFromBlob(lastBlob).then((data) => {
        if (!data || !isHttpUrl(data) || !document.body.contains(form)) return;
        f('providerUrl').value = data;
        const guess = guessProvider(data);
        if (guess) f('provider').value = guess;
        drawQr();
        haptic();
      });
    }
  }

  const auto = { store: '', items: '' };

  /* Items: one row per thing bought */
  const itemsEl = $('#items');
  function drawItems(list) {
    const rows = list.length ? list : [{ name: '', price: '' }];
    itemsEl.innerHTML = rows.map((it) => `
      <div class="item-row">
        <input class="iname" value="${esc(it.name)}" placeholder="Item" aria-label="Item">
        <input class="iprice" inputmode="numeric" pattern="[0-9]*" value="${esc(it.price)}" placeholder="¥" aria-label="Item price">
        <button type="button" class="x" aria-label="Remove item">×</button>
      </div>`).join('');
    itemsEl.querySelectorAll('.x').forEach((b) => b.addEventListener('click', () => {
      b.parentElement.remove();
      if (!itemsEl.children.length) drawItems([]);
    }));
  }
  const itemsNow = () => [...itemsEl.querySelectorAll('.item-row')]
    .map((r) => ({ name: r.querySelector('.iname').value.trim(), price: Number(r.querySelector('.iprice').value.replace(/\D/g, '')) || '' }))
    .filter((it) => it.name || it.price);
  drawItems(p.items);
  $('#addItem').addEventListener('click', () => {
    drawItems([...itemsNow(), { name: '', price: '' }]);
    const names = itemsEl.querySelectorAll('.iname');
    names[names.length - 1].focus();
  });

  /* Paid with: saved cards (last 4 only), cash or IC card */
  const payEl = $('#pay');
  let payOpts = [];
  function drawPay(sel) {
    const cards = state.settings.cards || [];
    payOpts = cards.map((c) => ({ v: 'card', last4: c.last4, label: `${c.label || 'Card'} ${c.last4}` }));
    if (sel?.v === 'card' && sel.last4 && !cards.some((c) => c.last4 === sel.last4)) payOpts.unshift({ v: 'card', last4: sel.last4, label: `Card ${sel.last4}` });
    if (!payOpts.length) payOpts.push({ v: 'card', last4: '', label: 'Card' });
    payOpts.push({ v: 'cash', label: 'Cash' }, { v: 'ic', label: 'IC card' });
    let i = sel ? payOpts.findIndex((o) => o.v === sel.v && (o.v !== 'card' || !sel.last4 || o.last4 === sel.last4)) : -1;
    payEl.innerHTML = seg('pay', payOpts.map((o, n) => [String(n), o.label]), String(i));
    payEl.querySelectorAll('input').forEach((r) => r.addEventListener('change', payNote));
    payNote();
  }
  function payNote() {
    const o = payNow();
    $('#payNote').innerHTML = o && o.v !== 'card'
      ? `<div class="line small muted">${ICON.check}<span>${o.v === 'cash' ? 'Cash' : 'IC card'} still qualifies. The refund goes to the method you choose with the refund company.</span></div>` : '';
  }
  const payNow = () => payOpts[Number(form.querySelector('input[name=pay]:checked')?.value)] || null;
  function setPayment(v, last4) {
    if (v === 'card' && !last4) {
      const cur = payNow();
      if (cur?.v === 'card') return; // keep the chosen card
      const def = (state.settings.cards || []).find((c) => c.id === state.settings.defaultCard) || (state.settings.cards || [])[0];
      last4 = def?.last4 || '';
    }
    drawPay({ v, last4 });
  }
  drawPay(p.payment ? { v: p.payment, last4: p.cardLast4 } : null);

  /* Receipt reading (on device) */
  const ocrBox = $('#ocrBox');
  let ocrState = 'idle';
  function ocrIdle(hasPhoto) {
    ocrState = 'idle';
    ocrBox.innerHTML = hasPhoto ? `<button type="button" class="linkbtn" id="ocrBtn">Read the receipt again</button>` : '';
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
        <div class="row between small"><span id="ocrMsg">Reading receipt…</span><span id="ocrPct" class="muted"></span></div>
        <div class="bar"><div class="fill busy" id="ocrFill"></div></div>
      </div>`;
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
      const r = await readReceipt(blob, ocrProgress(setProgress));
      setProgress(100, 'Done');
      if (r.found) haptic();
      db.put('kv', true, 'ocrReady');
      if (!document.body.contains(ocrBox)) return;
      showOcr(r);
    } catch (err) {
      if (!document.body.contains(ocrBox)) return;
      ocrState = 'result';
      ocrBox.innerHTML = `<div class="line warn">${ICON.alert}<span>Couldn't read it. Type the price below.</span></div>`;
    }
  }
  function showOcr(r) {
    ocrState = 'result';
    if (!r.found) {
      ocrBox.innerHTML = `<div class="line warn">${ICON.alert}<span>No total found. Retake it flat and close, or type it.</span></div>`;
      return;
    }
    applyOcr(r);
    ocrBox.innerHTML = `
      <div class="line">${ICON.check}<span>Read ${yen(r.total)}${r.date ? ' · ' + esc(r.date.slice(5).replace('-', '/')) : ''}${r.confidence === 'high' ? '' : ' · <b>check it</b>'}</span>
        <button type="button" class="linkbtn" id="ocrRetry">Again</button></div>`;
    $('#ocrRetry').addEventListener('click', () => runOcr());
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
    // Only replace what the person hasn't typed over.
    const st = f('store').value.trim();
    if (r.store && (!st || st === auto.store)) { f('store').value = r.store; auto.store = r.store; }
    if (r.items?.length && (!itemsNow().length || JSON.stringify(itemsNow()) === auto.items)) {
      drawItems(r.items);
      auto.items = JSON.stringify(itemsNow());
    }
    if (r.payment) setPayment(r.payment, r.cardLast4);
    updateQual();
  }
  async function scanWithCamera() {
    const res = await openReceiptCamera((blob, set) => readReceipt(blob, ocrProgress(set)));
    if (!res || !document.body.contains(form)) return;
    await addFiles([res.blob], { read: false });
    if (res.result) { db.put('kv', true, 'ocrReady'); showOcr(res.result); }
    else { ocrState = 'result'; ocrBox.innerHTML = `<div class="line warn">${ICON.alert}<span>No total found. Type it below.</span></div>`; }
  }
  $('#cam').addEventListener('click', scanWithCamera);
  $('#lib').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
  drawPhotos();

  /* Refund QR code */
  function drawQr() {
    const url = f('providerUrl').value.trim();
    const ok = isHttpUrl(url);
    $('#qrScan').className = ok ? 'linkbtn' : 'btn primary';
    $('#qrScan').innerHTML = ok ? 'Scan again' : `${ICON.qr} Scan refund QR`;
    $('#qrDone').innerHTML = ok ? `
      <div class="line">${ICON.check}<span>${esc(f('provider').value.trim() || 'Saved')}</span>
        <button type="button" class="btn small-btn" id="openProv">${ICON.external} Register</button></div>` : '';
    $('#openProv')?.addEventListener('click', () => openExternal(f('providerUrl').value.trim()));
  }
  $('#qrScan').addEventListener('click', async () => {
    const data = await openQrScanner();
    if (!data || !document.body.contains(form)) return;
    if (!isHttpUrl(data)) { toast("That QR code isn't a web link"); return; }
    f('providerUrl').value = data;
    const guess = guessProvider(data);
    if (guess) f('provider').value = guess;
    drawQr();
  });
  f('providerUrl').addEventListener('input', drawQr);
  f('provider').addEventListener('input', drawQr);
  drawQr();

  $('#tillQr')?.addEventListener('click', () => {
    if (!navigator.onLine) { toast('Offline. Show your passport.'); return; }
    openExternal(VJW_URL);
  });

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
    void t;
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
    if (!q) { el.innerHTML = ''; return; }
    if (q.mine >= MIN_PRETAX) {
      el.innerHTML = `<div class="line ok">${ICON.check}<span>Qualifies · ${yen(q.mine)} before tax</span></div>`;
    } else if (q.total >= MIN_PRETAX) {
      el.innerHTML = `<div class="line ok">${ICON.check}<span>Qualifies with your other receipt${q.others > 1 ? 's' : ''} here today</span></div>`;
    } else {
      el.innerHTML = `<div class="line bad">${ICON.alert}<span>Under ${yen(MIN_PRETAX)} before tax · ${yen(MIN_PRETAX - q.total)} short</span></div>`;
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
      items: itemsNow(),
      item: itemsNow().map((it) => it.name).filter(Boolean).join(', '),
      priceYen: num('priceYen'),
      taxYen: num('taxYen'),
      taxRate: rateVal(),
      consumable: form.querySelector('input[name=consumable]:checked')?.value === 'yes',
      provider: f('provider').value.trim(),
      providerUrl,
      status: form.querySelector('input[name=status]:checked')?.value || 'Not registered',
      payment: payNow()?.v || '',
      cardLast4: payNow()?.v === 'card' ? last4(payNow().last4 || '') : '',
      notes: notes.text,
      photoCount: (await db.photosFor(p.id)).length,
    });
    const q = qualification();
    await savePurchase(p);
    state.draft.saved = true;
    toast(q && q.total < MIN_PRETAX ? `Saved. Under the ${yen(MIN_PRETAX)} minimum at this store today.` : notes.changed ? 'Saved. Long numbers in notes were masked.' : 'Saved');
    location.hash = '#/list';
  });

  // Add goes straight to the camera.
  if (isNew && !params?.get?.('manual')) scanWithCamera();

  // If a new purchase is abandoned, drop its photos.
  cleanup = async () => {
    closeScanner?.();
    photosEl.querySelectorAll('img').forEach((i) => URL.revokeObjectURL(i.src));
    const d = state.draft;
    state.draft = null;
    if (d && d.isNew && !d.saved) for (const pid of d.photoIds) await db.del('photos', pid);
  };
}

/* ---------- Receipt reader progress: one bar across all steps ---------- */
function ocrProgress(set) {
  let loading = false;
  return (m) => {
    const pr = m.progress || 0;
    if (m.status === 'loading tesseract core') { loading = true; set(pr * 25, 'Starting receipt reader…'); }
    else if (m.status === 'loading language traineddata') { loading = true; set(25 + pr * 25, 'Loading Japanese text model…'); }
    else if (/initializ/.test(m.status)) set(loading ? 52 : 3, 'Starting receipt reader…');
    else if (m.status === 'recognizing text') set(loading ? 55 + pr * 45 : 3 + pr * 97, 'Reading receipt…');
  };
}

/* ---------- Receipt camera ---------- */
// Live camera with a receipt outline. Take the photo, it's read on the spot:
// the outline turns green (with a tap) when the total is found. Resolves { blob, result } or null.
function openReceiptCamera(read) {
  return new Promise((resolve) => {
    const sheet = document.createElement('div');
    sheet.className = 'sheet cam';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-label', 'Scan receipt');
    sheet.innerHTML = `
      <div class="scanner receipt">
        <video playsinline muted></video><img class="still" alt="" hidden>
        <div class="frame"></div>
        <div class="hint">Fit the whole receipt in the frame</div>
        <div class="cam-progress" hidden><div class="bar"><div class="fill busy"></div></div></div>
      </div>
      <div class="cam-bar" data-live>
        <label class="cam-side">Library<input type="file" accept="image/*" hidden></label>
        <button type="button" class="shutter" aria-label="Take photo"></button>
        <button type="button" class="cam-side" data-cancel>Cancel</button>
      </div>
      <div class="cam-bar" data-after hidden>
        <button type="button" class="btn" data-retake>Retake</button>
        <button type="button" class="btn" data-keep>Keep photo</button>
      </div>`;
    document.body.appendChild(sheet);
    const q = (sel) => sheet.querySelector(sel);
    const video = q('video'), still = q('.still'), frame = q('.frame'), hint = q('.hint');
    const prog = q('.cam-progress'), fill = q('.fill');
    let stream = null, done = false, shot = null;

    const stop = () => { if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; };
    const finish = (val) => {
      if (done) return;
      done = true;
      stop();
      if (still.src) URL.revokeObjectURL(still.src);
      sheet.remove();
      closeScanner = null;
      resolve(val);
    };
    closeScanner = () => finish(null);

    const live = () => {
      shot = null;
      frame.className = 'frame';
      still.hidden = true;
      prog.hidden = true;
      q('[data-after]').hidden = true;
      q('[data-live]').hidden = false;
      hint.textContent = 'Fit the whole receipt in the frame';
      if (stream) video.play().catch(() => {});
    };

    async function process(blob, fromLibrary) {
      shot = blob;
      if (fromLibrary) { still.src = URL.createObjectURL(blob); still.hidden = false; }
      video.pause();
      q('[data-live]').hidden = true;
      prog.hidden = false;
      fill.className = 'fill busy';
      fill.style.width = '';
      hint.textContent = 'Reading receipt…';
      let result = null;
      try {
        result = await read(blob, (pct) => { fill.classList.remove('busy'); fill.style.width = Math.max(3, Math.min(100, pct)) + '%'; });
      } catch { result = null; }
      if (done) return;
      prog.hidden = true;
      if (result?.found) {
        frame.classList.add('found');
        hint.textContent = `✓ ${yen(result.total)}${result.store ? ' · ' + result.store : ''}`;
        haptic();
        setTimeout(() => finish({ blob, result }), 900);
      } else {
        frame.classList.add('miss');
        hint.textContent = "Couldn't find the total";
        q('[data-after]').hidden = false;
        q('[data-retake]').hidden = !stream;
      }
    }

    q('.shutter').addEventListener('click', () => {
      if (!stream || video.readyState < 2) return;
      const w = video.videoWidth, h = video.videoHeight;
      const scale = Math.min(1, 3000 / Math.max(w, h));
      const c = document.createElement('canvas');
      c.width = Math.round(w * scale); c.height = Math.round(h * scale);
      c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
      c.toBlob((b) => b && process(b, false), 'image/jpeg', 0.92);
    });
    q('[data-cancel]').addEventListener('click', () => finish(null));
    q('[data-retake]').addEventListener('click', live);
    q('[data-keep]').addEventListener('click', () => shot && finish({ blob: shot, result: null }));
    sheet.querySelectorAll('input[type=file]').forEach((inp) => inp.addEventListener('change', (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (file) process(file, true);
    }));

    (async () => {
      const noCam = (msg) => {
        hint.innerHTML = `${msg}<br><label class="linkbtn" style="color:#fff">Open camera<input type="file" accept="image/*" capture="environment" hidden></label>`;
        hint.querySelector('input').addEventListener('change', (e) => { const fl = e.target.files[0]; e.target.value = ''; if (fl) process(fl, true); });
        q('.shutter').disabled = true;
      };
      if (!navigator.mediaDevices?.getUserMedia) { noCam('Live camera not available.'); return; }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 3840 }, height: { ideal: 2160 } }, audio: false });
        if (done) { stop(); return; }
        video.srcObject = stream;
        await video.play();
      } catch {
        noCam('Camera blocked.');
      }
    })();
  });
}

/* ---------- Receipt viewer ---------- */
// Full-screen photo; tap to zoom in, scroll around, tap again to fit.
function openViewer(blob) {
  const url = URL.createObjectURL(blob);
  const v = document.createElement('div');
  v.className = 'viewer';
  v.setAttribute('role', 'dialog');
  v.setAttribute('aria-label', 'Receipt photo');
  v.innerHTML = `<div class="viewer-img"><img src="${url}" alt="Receipt photo"></div>
    <div class="btns two"><button type="button" class="btn" data-save>${ICON.download} Save</button><button type="button" class="btn" data-done>Done</button></div>`;
  document.body.appendChild(v);
  const close = () => { URL.revokeObjectURL(url); v.remove(); window.removeEventListener('hashchange', close); };
  v.querySelector('img').addEventListener('click', (e) => e.currentTarget.classList.toggle('zoomed'));
  v.querySelector('[data-done]').addEventListener('click', close);
  v.querySelector('[data-save]').addEventListener('click', () => shareFiles([new File([blob], `receipt-${today()}.jpg`, { type: 'image/jpeg' })]));
  window.addEventListener('hashchange', close);
}

/* ---------- QR scanner (full-screen sheet over the purchase form) ---------- */
const qrCanvas = document.createElement('canvas');
const qrCtx = qrCanvas.getContext('2d', { willReadFrequently: true });
function decodeQr(source, w, h, max = 1000) {
  const scale = Math.min(1, max / Math.max(w, h));
  qrCanvas.width = Math.round(w * scale);
  qrCanvas.height = Math.round(h * scale);
  qrCtx.drawImage(source, 0, 0, qrCanvas.width, qrCanvas.height);
  const img = qrCtx.getImageData(0, 0, qrCanvas.width, qrCanvas.height);
  return window.jsQR ? window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' }) : null;
}

// Look for a QR code anywhere in a photo (e.g. printed at the bottom of a receipt).
async function qrFromBlob(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    for (const max of [2000, 1200]) {
      const code = decodeQr(img, img.naturalWidth, img.naturalHeight, max);
      if (code?.data) return code.data;
    }
    return null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

let closeScanner = null;
// Resolves with the QR code's text, or null if the user cancels.
function openQrScanner() {
  return new Promise((resolve) => {
    const sheet = document.createElement('div');
    sheet.className = 'sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-label', 'Scan refund QR code');
    sheet.innerHTML = `
      <div class="sheet-top"><strong>Scan the refund QR code</strong></div>
      <div class="scanner"><video playsinline muted></video><div class="frame"></div><div class="hint">Point at the store's refund QR code</div></div>
      <div class="btns" style="margin-top:14px">
        <label class="btn">${ICON.image} Use a photo instead<input type="file" accept="image/*" hidden></label>
        <button type="button" class="btn" data-cancel>Cancel</button>
      </div>`;
    document.body.appendChild(sheet);
    const video = sheet.querySelector('video');
    const frame = sheet.querySelector('.frame');
    const hint = sheet.querySelector('.hint');
    let stream = null;
    let raf = 0;
    let done = false;

    const finish = (data) => {
      if (done) return;
      done = true;
      cancelAnimationFrame(raf);
      if (stream) stream.getTracks().forEach((t) => t.stop());
      sheet.remove();
      closeScanner = null;
      resolve(data);
    };
    closeScanner = () => finish(null);

    const found = (data) => {
      // Freeze the picture, turn the frame green and tap, then close.
      cancelAnimationFrame(raf);
      video.pause();
      frame.classList.add('found');
      hint.textContent = '✓ QR code found';
      haptic();
      setTimeout(() => finish(data), 700);
    };

    let last = 0;
    const tick = (t) => {
      if (done) return;
      raf = requestAnimationFrame(tick);
      if (t - last < 180 || video.readyState < 2) return;
      last = t;
      const code = decodeQr(video, video.videoWidth, video.videoHeight);
      if (code?.data) found(code.data);
    };

    sheet.querySelector('[data-cancel]').addEventListener('click', () => finish(null));
    sheet.querySelector('input[type=file]').addEventListener('change', (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const code = decodeQr(img, img.naturalWidth, img.naturalHeight);
        URL.revokeObjectURL(url);
        if (code?.data) { haptic(); finish(code.data); } else toast('No QR code found in that photo');
      };
      img.src = url;
    });

    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) { hint.textContent = 'Camera not available. Use a photo instead.'; return; }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        if (done) { stream.getTracks().forEach((t) => t.stop()); return; }
        video.srcObject = stream;
        await video.play();
        raf = requestAnimationFrame(tick);
      } catch {
        hint.textContent = 'Camera blocked. Allow camera access, or use a photo instead.';
      }
    })();
  });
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

  const warnings = [
    notReg.length && `<b>${notReg.length} not registered</b> with a refund company`,
    consumables.length && `${consumables.length} consumable${consumables.length > 1 ? 's' : ''}: keep unopened`,
    noPhoto.length && `${noPhoto.length} without a receipt photo`,
  ].filter(Boolean);

  view.innerHTML = `
    <div class="card">
      <div class="muted small">Tax to come back · ${pend.length} pending</div>
      <div class="big">${yen(totalPending)}</div>
      <div class="muted small">≈ ${usd(totalPending)}${refunded ? ` · ${yen(refunded)} already refunded` : ''}</div>
    </div>

    <button class="btn primary" id="vjw" style="margin-bottom:12px" ${online ? '' : 'disabled'}>${online ? ICON.external + ' Open Visit Japan Web' : 'Offline: connect to airport Wi-Fi'}</button>

    ${warnings.length ? `<div class="card warn small">${warnings.map((w) => `<div class="line" style="margin:0">${ICON.alert}<span>${w}</span></div>`).join('')}</div>` : ''}

    ${groupNames.length ? groupNames.map((g) => {
      const items = groups[g];
      const sum = items.reduce((s, p) => s + tax(p), 0);
      const link = items.find((p) => isHttpUrl(p.providerUrl))?.providerUrl;
      return `
      <details class="card" open>
        <summary><span style="flex:1">${esc(g)} · ${items.length}</span><span>${yen(sum)}</span></summary>
        ${link ? `<button class="btn small-btn" data-link="${esc(link)}" style="margin:4px 0 8px">${ICON.external} Register with ${esc(g)}</button>` : ''}
        ${items.map((p) => `
          <div style="border-top:1px solid var(--line);padding:10px 0">
            <div class="row between"><a href="#/edit/${esc(p.id)}" style="color:inherit"><strong>${esc(p.store || 'Unnamed')}</strong></a><span class="pill ${statusClass(p.status)}">${esc(p.status)}</span></div>
            <div class="btns three" style="margin-top:8px">
              ${p.status === 'Not registered' ? `<button class="btn" data-st="Registered" data-id="${esc(p.id)}">Registered</button>` : ''}
              ${p.status !== 'Refund pending' ? `<button class="btn" data-st="Refund pending" data-id="${esc(p.id)}">Customs done</button>` : ''}
              <button class="btn" data-st="Refunded" data-id="${esc(p.id)}">Refunded</button>
            </div>
          </div>`).join('')}
      </details>`;
    }).join('') : '<div class="card empty">Nothing pending.</div>'}

    <details class="card">
      <summary><span style="flex:1">Departure checklist</span><span class="muted">${done}/${CHECKLIST.length}</span></summary>
      ${CHECKLIST.map(([k, text]) => `
        <label class="check ${state.checklist[k] ? 'done' : ''}"><input type="checkbox" data-ck="${k}" ${state.checklist[k] ? 'checked' : ''}><span>${esc(text)}</span></label>`).join('')}
      <button type="button" id="resetCk" class="linkbtn">Reset</button>
    </details>`;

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
const itemText = (p) => (p.items?.length ? p.items.map((it) => it.name + (it.price ? ' ' + yen(it.price) : '')).join('; ') : p.item || '');
const payText = (p) => ({ card: 'Card' + (p.cardLast4 ? ' ••••' + p.cardLast4 : ''), cash: 'Cash', ic: 'IC card' })[p.payment] || (p.cardLast4 ? '••••' + p.cardLast4 : '');
function defaultPayment() {
  const cards = state.settings.cards || [];
  const c = cards.find((x) => x.id === state.settings.defaultCard) || cards[0];
  return c ? { payment: 'card', cardLast4: c.last4 } : { payment: '', cardLast4: '' };
}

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
  const head = ['Date', 'Store', 'City', 'Items', 'Price JPY (incl. tax)', 'Tax JPY', 'Pre-tax JPY', 'Tax USD', 'Consumable', 'Refund provider', 'Status', 'Paid with', 'Provider link', 'Receipt photos', 'Notes'];
  const q = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const lines = [head.map(q).join(',')];
  for (const p of rows) {
    lines.push([
      p.date, p.store, p.city, itemText(p), p.priceYen, p.taxYen,
      (Number(p.priceYen) || 0) - tax(p),
      ((tax(p)) / (Number(state.settings.usdRate) || 1)).toFixed(2),
      p.consumable ? 'Yes' : 'No', p.provider, p.status, payText(p), p.providerUrl,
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
    <thead><tr><th>Date</th><th>Store</th><th>Item</th><th class="num">Price ¥</th><th class="num">Tax ¥</th><th>Cons.</th><th>Provider</th><th>Status</th><th>Paid</th><th>Receipts</th></tr></thead>
    <tbody>${rows.map((p) => `<tr><td>${esc(p.date)}</td><td>${esc(p.store)}${p.city ? '<br><small>' + esc(p.city) + '</small>' : ''}</td><td>${esc(itemText(p))}</td><td class="num">${yen(p.priceYen)}</td><td class="num">${yen(p.taxYen)}</td><td>${p.consumable ? 'Yes' : 'No'}</td><td>${esc(p.provider)}</td><td>${esc(p.status)}</td><td>${esc(payText(p))}</td><td>${(photoNames[p.id] || []).map((n) => esc(n.split('/').pop())).join('<br>') || (p.photoCount ? p.photoCount + ' photo(s)' : '—')}</td></tr>`).join('')}</tbody>
  </table>`;
}

function buildSummaryHtml(rows, photoNames) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Japan tax-free summary</title>
  <style>body{font:14px -apple-system,sans-serif;margin:20px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #999;padding:4px 6px;text-align:left;vertical-align:top}.num{text-align:right}</style>
  </head><body>${summaryTable(rows, photoNames)}</body></html>`;
}

// Share sheet: "Save Image" puts photos in Photos, "Save to Files" in a folder you pick.
async function shareFiles(files) {
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); return true; } catch (e) { if (e.name === 'AbortError') return true; }
  }
  for (const fl of files) {
    const url = URL.createObjectURL(fl);
    const a = document.createElement('a');
    a.href = url; a.download = fl.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  return true;
}

async function receiptFiles() {
  const out = [];
  for (const p of [...state.purchases].sort(byDate)) {
    const photos = await db.photosFor(p.id);
    photos.forEach((ph, i) => out.push(new File([ph.blob], `${p.date || 'nodate'}_${safeName(p.store)}${photos.length > 1 ? '_' + (i + 1) : ''}.jpg`, { type: 'image/jpeg' })));
  }
  return out;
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

function renderMore(mode) {
  const isExport = mode === 'export';
  setTitle(isExport ? 'Export' : 'Settings');
  const s = state.settings;
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;

  view.innerHTML = isExport ? `
    <div class="card">
      <h2>Export</h2>
      <div class="btns">
        <button class="btn primary" id="exPhotos">${ICON.image} Save receipt photos</button>
        <button class="btn" id="exZip">${ICON.download} Export ZIP (photos + CSV)</button>
        <button class="btn" id="exCsv">CSV only</button>
        <button class="btn" id="exPdf">Print / Save as PDF</button>
      </div>
    </div>` : `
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

    <div class="card">
      <h2>Cards</h2>
      <div id="cards"></div>
      <form id="cardf" class="item-row">
        <input name="label" placeholder="Name (Visa)" aria-label="Card name">
        <input name="last4" inputmode="numeric" pattern="[0-9]*" placeholder="Last 4" aria-label="Last 4 digits">
        <button class="btn small-btn" type="submit">Add</button>
      </form>
    </div>

    ${standalone ? '' : `<div class="card"><h2>Install on iPhone</h2><p class="small">In Safari, tap <b>Share</b> → <b>Add to Home Screen</b>. Then open it from the home screen. Your data lives in that installed app.</p></div>`}

    <details class="card">
      <summary>Visit Japan Web setup</summary>
      <ol class="tips small">
        <li><b>Before the trip:</b> create an account and register your passport.</li>
        <li><b>After you land:</b> create your tax-free shopping QR code. It needs the landing permission sticker that immigration puts in your passport.</li>
        <li><b>At shops:</b> show that QR code live, not as a screenshot, if the shop accepts it. Otherwise show your passport.</li>
        <li><b>At the airport:</b> use <b>Refund Procedure</b> for the customs check (Haneda and Narita), or a kiosk.</li>
      </ol>
      <button class="btn small-btn" id="vjwOpen" style="margin-top:12px">${ICON.external} Open Visit Japan Web</button>
    </details>

    <div class="card" id="ocrCard">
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

    <details class="card small muted">
      <summary>About · version ${APP_VERSION}</summary>
      <p>Since 1 November 2026 Japan uses a refund method: you pay the tax at the shop and get it back after customs confirms the goods leave Japan. You have to leave within 90 days of purchase, and buy at least ¥5,000 before tax per store per day.</p>
      <p>Visit Japan Web can do the customs check online at Haneda and Narita. Kiosks are the fallback. This app never sends your data to Visit Japan Web: there is no public API.</p>
    </details>`;
  if (isExport) return bindExport();

  bindSettings();
}

function bindExport() {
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
  $('#exPhotos').addEventListener('click', async () => {
    const files = await receiptFiles();
    if (!files.length) { toast('No receipt photos yet'); return; }
    await shareFiles(files);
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
}

function bindSettings() {
  $('#vjwOpen').addEventListener('click', () => openExternal(VJW_URL));

  // Saved cards: a name and the last 4 digits only. The default is picked for new purchases.
  const drawCards = () => {
    const cards = state.settings.cards || [];
    $('#cards').innerHTML = cards.map((c) => `
      <div class="card-row">
        <button type="button" class="star ${c.id === state.settings.defaultCard ? 'on' : ''}" data-def="${esc(c.id)}" aria-label="Make default">${c.id === state.settings.defaultCard ? 'Default' : 'Set default'}</button>
        <span>${esc(c.label || 'Card')} ••••${esc(c.last4)}</span>
        <button type="button" class="x" data-rm="${esc(c.id)}" aria-label="Remove card">×</button>
      </div>`).join('');
    $('#cards').querySelectorAll('[data-def]').forEach((b) => b.addEventListener('click', async () => {
      state.settings.defaultCard = b.dataset.def; await saveSettings(); drawCards();
    }));
    $('#cards').querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', async () => {
      state.settings.cards = cards.filter((c) => c.id !== b.dataset.rm);
      if (state.settings.defaultCard === b.dataset.rm) state.settings.defaultCard = state.settings.cards[0]?.id || '';
      await saveSettings(); drawCards();
    }));
  };
  drawCards();
  const cf = $('#cardf');
  cf.elements.last4.addEventListener('input', (e) => {
    const raw = e.target.value.replace(/\D/g, '');
    if (raw.length > 4) toast('Only the last 4 digits are kept');
    e.target.value = raw.slice(-4);
  });
  cf.addEventListener('submit', async (e) => {
    e.preventDefault();
    const l4 = last4(cf.elements.last4.value);
    if (l4.length !== 4) { toast('Enter the last 4 digits'); return; }
    const c = { id: uid(), label: cf.elements.label.value.trim().slice(0, 20), last4: l4 };
    state.settings.cards = [...(state.settings.cards || []), c];
    if (!state.settings.defaultCard) state.settings.defaultCard = c.id;
    await saveSettings();
    cf.reset(); drawCards();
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
    $('#ocrCard').hidden = true;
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
    if (!confirm('Delete ALL purchases and receipt photos from this device? Export first if you need a copy.')) return;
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
