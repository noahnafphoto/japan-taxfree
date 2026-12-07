// On-device receipt reading (Tesseract.js, Japanese model). Nothing is uploaded.
// Files live in vendor/ocr/ and are cached by the service worker on first use;
// Tesseract also keeps the language model in IndexedDB, so it works offline after one load.

const BASE = new URL('./vendor/ocr/', location.href).href;
export const MIN_PRETAX = 5000;

let workerPromise = null;
let progressCb = null;

function simdSupported() {
  try {
    return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
  } catch { return false; }
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Receipt reader is not downloaded yet. Connect to the internet once.'));
    document.head.appendChild(s);
  });
}

// Fetch from the page (goes through the service worker cache) and hand the worker a blob URL,
// because iOS may not route a worker's own requests through the service worker.
async function blobUrl(file) {
  const r = await fetch(BASE + file);
  if (!r.ok) throw new Error('Receipt reader is not downloaded yet. Connect to the internet once.');
  return URL.createObjectURL(await r.blob());
}

function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      if (!window.Tesseract) await loadScript(BASE + 'tesseract.min.js');
      const [workerPath, core] = await Promise.all([
        blobUrl('worker.min.js'),
        blobUrl(simdSupported() ? 'tesseract-core-simd-lstm.wasm.js' : 'tesseract-core-lstm.wasm.js'),
      ]);
      // Tesseract only accepts a corePath ending in "js"; the fragment is ignored when loading.
      const worker = await window.Tesseract.createWorker('jpn', 1, {
        workerPath,
        corePath: core + '#.js',
        langPath: BASE.replace(/\/$/, ''),
        workerBlobURL: false,
        gzip: true,
        logger: (m) => progressCb && progressCb(m),
      });
      await worker.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' });
      return worker;
    })().catch((e) => { workerPromise = null; throw e; });
  }
  return workerPromise;
}

// Free the engine's memory (it is reloaded from the on-device cache when needed).
export async function releaseReader() {
  const pending = workerPromise;
  workerPromise = null;
  const w = pending && (await pending.catch(() => null));
  if (w) await w.terminate();
}

// Download everything once so it works offline later.
export async function prepareReader() {
  await getWorker();
  return true;
}

// Grayscale + contrast stretch + sensible size helps Tesseract on phone photos.
async function preprocess(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const long = Math.max(img.naturalWidth, img.naturalHeight);
    const scale = Math.min(2, 2000 / long);
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, c.width, c.height);
    const d = ctx.getImageData(0, 0, c.width, c.height);
    const px = d.data;
    let lo = 255, hi = 0;
    const g = new Uint8ClampedArray(px.length / 4);
    for (let i = 0, j = 0; i < px.length; i += 4, j++) {
      const v = (px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114) | 0;
      g[j] = v;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const span = Math.max(1, hi - lo);
    for (let i = 0, j = 0; i < px.length; i += 4, j++) {
      const v = ((g[j] - lo) * 255) / span;
      px[i] = px[i + 1] = px[i + 2] = v;
    }
    ctx.putImageData(d, 0, 0);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function readReceipt(blob, onProgress) {
  progressCb = onProgress;
  try {
    const worker = await getWorker();
    const canvas = await preprocess(blob);
    const { data } = await worker.recognize(canvas);
    return { ...parseReceipt(data.text), text: data.text };
  } finally {
    progressCb = null;
  }
}

/* ---------- Parsing ---------- */

const TOTAL_RE = /(合計|総計|総額|お?買上げ?計?|お?買い?上げ?金額|税込|お支払|ご請求|現計|TOTAL|AMOUNT)/i;
const NOT_TOTAL_RE = /(小計|点数|点|個|対象|預|釣|おつり|お返し|ポイント|値引|割引|免税|CHANGE|CASH|TENDER|SUBTOTAL|POINT)/i;
const TAX_RE = /(消費税|内税|外税|税額|税等|内消費|TAX)/i;
const TAX_STRONG_RE = /(消費税|内税|外税|税額)/;
const NOT_TAX_RE = /(税込|税抜|免税|TOTAL)/i;
const SKIP_RE = /(TEL|電話|FAX|〒|No\.|レシート|登録番号|伝票|担当|レジ|\d{1,2}:\d{2})/i;

function amounts(line) {
  // Tesseract often spaces out Japanese text: "合 計 ¥ 3 3 , 0 0 0". Remove spaces between digit groups.
  const compact = line.replace(/([\d,.¥￥\\Y])\s+(?=[\d,.])/g, '$1').replace(/[¥￥\\]\s+/g, '¥'); // no lookbehind: older iOS
  const out = [];
  const re = /(?:[¥\\Y]\s?)?(\d{1,3}(?:[,.]\d{3})+|\d{2,7})(?!\d)/g;
  let m;
  while ((m = re.exec(compact))) {
    const raw = m[1];
    // A single "." with 1–2 decimals isn't yen; a "," or "." followed by 3 digits is a thousands separator.
    const n = parseInt(raw.replace(/[,.]/g, ''), 10);
    if (n >= 1 && n <= 50000000) out.push(n);
  }
  return out;
}

function findDate(text) {
  const m = text.match(/(20\d{2})\s*[年/.\-]\s*(\d{1,2})\s*[月/.\-]\s*(\d{1,2})/);
  if (!m) return '';
  const [y, mo, d] = [m[1], m[2].padStart(2, '0'), m[3].padStart(2, '0')];
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31) return '';
  return `${y}-${mo}-${d}`;
}

export function parseReceipt(rawText) {
  const text = String(rawText || '').normalize('NFKC');
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);

  const totals = [];
  const taxes = [];
  const marked = []; // amounts with ¥ or 円 as a fallback
  for (const line of lines) {
    const flat = line.replace(/\s+/g, '');
    if (SKIP_RE.test(flat) && !TOTAL_RE.test(flat)) continue;
    const nums = amounts(line);
    if (!nums.length) continue;
    const value = nums[nums.length - 1]; // amount is usually at the end of the line
    // The 5–11% plausibility check below weeds out wrong picks (e.g. a "10%対象 ¥33,000" base).
    if (TAX_RE.test(flat) && (TAX_STRONG_RE.test(flat) || !NOT_TAX_RE.test(flat))) taxes.push(value);
    else if (TOTAL_RE.test(flat) && !NOT_TOTAL_RE.test(flat)) totals.push(value);
    if (/[¥\\]|円/.test(line)) marked.push(value);
  }

  let total = totals.length ? Math.max(...totals) : 0;
  let confidence = totals.length ? 'medium' : 'low';
  if (!total && marked.length) total = Math.max(...marked);

  let tax = 0;
  let taxSource = 'none';
  const plausible = taxes.filter((t) => total && t < total * 0.11 && t > total * 0.05);
  if (plausible.length) {
    tax = Math.max(...plausible);
    taxSource = 'receipt';
  }
  if (total && tax) {
    const fits = [10, 8].some((r) => Math.abs(tax - Math.floor((total * r) / (100 + r))) <= 2);
    if (fits && totals.length) confidence = 'high';
  }

  return { total, tax, taxSource, date: findDate(text), confidence, found: total > 0 };
}

// Pre-tax amount, given a tax-inclusive price and tax (or a rate to estimate tax).
export function preTax(price, tax, rate = 10) {
  const p = Number(price) || 0;
  const t = tax === '' || tax == null ? Math.floor((p * rate) / (100 + rate)) : Number(tax) || 0;
  return p - t;
}
