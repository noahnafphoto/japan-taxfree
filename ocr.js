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

  return {
    total, tax, taxSource, date: findDate(text), confidence, found: total > 0,
    store: findStore(lines), items: findItems(lines), ...findPayment(text),
  };
}

/* ---------- Store name, items, payment ---------- */

// Big tax-free chains, matched with spaces removed. Names as the chains write them in English.
const CHAINS = [
  [/ドン・?キホーテ|ドンキ|DONQUIJOTE/i, 'Don Quijote'], [/ビックカメラ|BICCAMERA/i, 'Bic Camera'],
  [/ヨドバシ|YODOBASHI/i, 'Yodobashi Camera'], [/ユニクロ|UNIQLO/i, 'Uniqlo'], [/ジーユー/, 'GU'],
  [/無印良品|MUJI/i, 'MUJI'], [/マツモトキヨシ|マツキヨ/, 'Matsumoto Kiyoshi'], [/ココカラファイン/, 'Cocokara Fine'],
  [/ツルハ/, 'Tsuruha Drug'], [/サンドラッグ/, 'Sun Drug'], [/ダイコク/, 'Daikoku Drug'], [/スギ薬局/, 'Sugi Pharmacy'],
  [/ウエルシア/, 'Welcia'], [/ロフト|LOFT/i, 'LOFT'], [/ハンズ|HANDS/i, 'Hands'], [/伊勢丹|ISETAN/i, 'Isetan'],
  [/三越|MITSUKOSHI/i, 'Mitsukoshi'], [/高島屋|TAKASHIMAYA/i, 'Takashimaya'], [/大丸|DAIMARU/i, 'Daimaru'],
  [/松屋銀座/, 'Matsuya Ginza'], [/西武|SEIBU/i, 'Seibu'], [/阪急|HANKYU/i, 'Hankyu'], [/ラオックス|LAOX/i, 'Laox'],
  [/エディオン/, 'Edion'], [/ヤマダ/, 'Yamada Denki'], [/ケーズ/, "K's Denki"], [/ポケモンセンター|POKEMONCENTER/i, 'Pokémon Center'],
  [/アニメイト|ANIMATE/i, 'Animate'], [/まんだらけ/, 'Mandarake'], [/ブックオフ|BOOKOFF/i, 'Book Off'], [/ダイソー|DAISO/i, 'Daiso'],
  [/ニトリ|NITORI/i, 'Nitori'], [/オニツカタイガー|ONITSUKA/i, 'Onitsuka Tiger'], [/アシックス|ASICS/i, 'ASICS'],
  [/ABCマート|ABC-?MART/i, 'ABC-Mart'], [/コストコ|COSTCO/i, 'Costco'], [/イオン|AEON/i, 'AEON'], [/パルコ|PARCO/i, 'PARCO'],
  [/ルミネ|LUMINE/i, 'LUMINE'], [/アトレ/, 'atré'], [/資生堂|SHISEIDO/i, 'Shiseido'], [/任天堂|NINTENDO/i, 'Nintendo'],
  [/キデイランド|KIDDYLAND/i, 'Kiddy Land'], [/東急|TOKYU/i, 'Tokyu'], [/小田急|ODAKYU/i, 'Odakyu'], [/京王|KEIO/i, 'Keio'],
  [/コーナン/, 'Kohnan'], [/セブン-?イレブン/, '7-Eleven'], [/ローソン|LAWSON/i, 'Lawson'], [/ファミリーマート|FAMILYMART/i, 'FamilyMart'],
];
// Branch areas (…店). Tokyo first, plus places a Tokyo trip often reaches.
const AREAS = {
  新宿: 'Shinjuku', 渋谷: 'Shibuya', 池袋: 'Ikebukuro', 銀座: 'Ginza', 秋葉原: 'Akihabara', アキバ: 'Akihabara', 原宿: 'Harajuku',
  表参道: 'Omotesando', 上野: 'Ueno', 浅草: 'Asakusa', 有楽町: 'Yurakucho', 東京: 'Tokyo', 品川: 'Shinagawa', 六本木: 'Roppongi',
  中野: 'Nakano', 吉祥寺: 'Kichijoji', 舞浜: 'Maihama', 幕張: 'Makuhari', 新橋: 'Shimbashi', 日本橋: 'Nihonbashi', 丸の内: 'Marunouchi',
  恵比寿: 'Ebisu', 代官山: 'Daikanyama', 下北沢: 'Shimokitazawa', 錦糸町: 'Kinshicho', 押上: 'Oshiage', 台場: 'Odaiba', 町田: 'Machida',
  立川: 'Tachikawa', 横浜: 'Yokohama', 川崎: 'Kawasaki', 京都: 'Kyoto', 大阪: 'Osaka', 梅田: 'Umeda', 難波: 'Namba', なんば: 'Namba',
  心斎橋: 'Shinsaibashi', 道頓堀: 'Dotonbori', 箱根: 'Hakone', 鎌倉: 'Kamakura', 成田: 'Narita', 羽田: 'Haneda', 赤坂: 'Akasaka',
  神田: 'Kanda', 御徒町: 'Okachimachi', 目黒: 'Meguro', 自由が丘: 'Jiyugaoka', 二子玉川: 'Futako-Tamagawa', 大宮: 'Omiya',
};
const AREA_RE = new RegExp('(' + Object.keys(AREAS).join('|') + ')[^店\\s]{0,4}店');
const NOT_STORE_RE = /(RECEIPT|領収|レシート|ありがとう|いらっしゃ|ご来店|毎度|お買上|TEL|FAX|WWW|HTTP|\.COM|\.JP|登録番号|INVOICE)/i;

const KANA = {
  あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o', か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko', が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go',
  さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so', ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo', た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to',
  だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do', な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no', は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
  ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo', ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po', ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo',
  や: 'ya', ゆ: 'yu', よ: 'yo', ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro', わ: 'wa', を: 'o', ん: 'n', ゔ: 'vu',
  ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o', ゃ: 'ya', ゅ: 'yu', ょ: 'yo', ゎ: 'wa',
};
const SMALL_Y = { ゃ: 'a', ゅ: 'u', ょ: 'o' };
const SMALL_V = { ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o' };

// Hiragana/katakana to Hepburn romaji. Returns '' if the text has kanji (those need a dictionary).
export function toRomaji(input) {
  const s = String(input).normalize('NFKC').replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
  if (/[\u4e00-\u9fff々]/.test(s)) return '';
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const next = s[i + 1];
    if (c === 'っ') { const r = KANA[next] || ''; out += r.startsWith('ch') ? 't' : r[0] || ''; continue; }
    if (c === 'ー') continue;
    if (c === '・') { out += ' '; continue; }
    let r = KANA[c];
    if (r === undefined) { out += c; continue; }
    if (next in SMALL_Y && /i$/.test(r) && r.length > 1) {
      const base = r.slice(0, -1);
      r = /(sh|ch|j)$/.test(base) ? base + SMALL_Y[next] : base + 'y' + SMALL_Y[next];
      i++;
    } else if (next in SMALL_V && c !== 'っ') {
      const base = r.replace(/[aiueo]$/, '') || 'w';
      r = base + SMALL_V[next];
      i++;
    }
    out += r;
  }
  return titleCase(out.replace(/\s+/g, ' ').trim());
}
const titleCase = (s) => s.toLowerCase().replace(/(^|[\s\-/&])([a-z])/g, (m, a, b) => a + b.toUpperCase());

function findStore(lines) {
  const top = lines.slice(0, 6);
  const flatTop = top.join(' ').replace(/\s+/g, '');
  const area = flatTop.match(AREA_RE);
  const branch = area ? AREAS[area[1]] : '';
  const chain = CHAINS.find(([re]) => re.test(flatTop));
  if (chain) return chain[1] + (branch ? ' ' + branch : '');

  const usable = top.filter((l) => !NOT_STORE_RE.test(l.replace(/\s+/g, '')) && !/\d{3,}|\d{1,2}:\d{2}|[年月日]\s*\d/.test(l) && /\p{L}{2,}/u.test(l));
  // An English name line (common under the logo) beats a Japanese one.
  const latin = usable.find((l) => (l.match(/[A-Za-z]/g) || []).length >= 4 && (l.match(/[A-Za-z]/g) || []).length / l.replace(/\s/g, '').length > 0.6);
  let name = latin ? titleCase(latin) : usable[0] || '';
  if (!name) return '';
  // Drop the branch part ("渋谷店", "新宿東口店") and use its English name.
  if (!latin) {
    const words = name.split(/\s+/);
    if (words.length > 1 && /店$/.test(words[words.length - 1])) words.pop();
    name = words.join(' ');
    name = toRomaji(name) || name;
  }
  return (name + (branch && !name.includes(branch) ? ' ' + branch : '')).slice(0, 60);
}

const ITEM_STOP_RE = /(小計|合計|総計|SUBTOTAL|TOTAL)/i;
const NOT_ITEM_RE = /(点数|対象|消費税|内税|外税|税額|預|釣|ポイント|値引|割引|クーポン|TEL|FAX|登録番号|レジ|担当|No\.)/i;
function findItems(lines) {
  let start = lines.findIndex((l) => /(20\d{2})\s*[年/.\-]\s*\d{1,2}/.test(l));
  const stop = lines.findIndex((l) => ITEM_STOP_RE.test(l.replace(/\s+/g, '')));
  if (stop < 0) return [];
  if (start < 0 || start >= stop) start = Math.min(1, stop);
  const items = [];
  for (const line of lines.slice(start + 1, stop)) {
    const flat = line.replace(/\s+/g, '');
    if (NOT_ITEM_RE.test(flat)) continue;
    const nums = amounts(line);
    if (!nums.length) continue;
    const name = line.replace(/[¥￥\\Y]?\s*\d[\d,.\s]*[円]?\s*[※軽*]?\s*$/, '').replace(/^[\d\s*#]+/, '').replace(/[※]/g, '').trim();
    if (!/\p{L}/u.test(name)) continue;
    items.push({ name: name.slice(0, 60), price: nums[nums.length - 1] });
    if (items.length >= 30) break;
  }
  return items;
}

function findPayment(text) {
  const flat = text.replace(/\s+/g, '');
  const m = flat.match(/[*X]{4,}[*X-]*(\d{4})(?!\d)/i);
  const cardLast4 = m ? m[1] : '';
  let payment = '';
  if (/(交通系|SUICA|PASMO|ICOCA|電子マネー)/i.test(flat)) payment = 'ic';
  else if (cardLast4 || /(クレジット|CREDIT|VISA|MASTER|JCB|AMEX|AMERICANEXPRESS|DINERS|銀聯|UNIONPAY)/i.test(flat)) payment = 'card';
  else if (/(現金|お預り|お預かり|CASH)/i.test(flat)) payment = 'cash';
  return { payment, cardLast4 };
}

// Pre-tax amount, given a tax-inclusive price and tax (or a rate to estimate tax).
export function preTax(price, tax, rate = 10) {
  const p = Number(price) || 0;
  const t = tax === '' || tax == null ? Math.floor((p * rate) / (100 + rate)) : Number(tax) || 0;
  return p - t;
}
