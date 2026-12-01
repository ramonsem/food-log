'use strict';
/* Food Log: a free, private food diary that runs in the phone's browser.
   All data lives in this browser's IndexedDB. Only barcode lookups go online (Open Food Facts). */

// ---------- Nutrients ----------
const NUTRIENTS = [
  { key: 'kcal',    label: 'Calories',      unit: 'kcal', off: 'energy-kcal_100g' },
  { key: 'protein', label: 'Protein',       unit: 'g',    off: 'proteins_100g' },
  { key: 'carbs',   label: 'Carbs',         unit: 'g',    off: 'carbohydrates_100g' },
  { key: 'sugar',   label: 'of which sugar', unit: 'g',   off: 'sugars_100g' },
  { key: 'fat',     label: 'Fat',           unit: 'g',    off: 'fat_100g' },
  { key: 'satfat',  label: 'of which saturated', unit: 'g', off: 'saturated-fat_100g' },
  { key: 'fibre',   label: 'Fibre',         unit: 'g',    off: 'fiber_100g' },
  { key: 'salt',    label: 'Salt',          unit: 'g',    off: 'salt_100g' },
];
const TOTAL_KEYS = ['protein', 'carbs', 'fat', 'fibre', 'sugar', 'satfat', 'salt'];

// ---------- Small helpers ----------
const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v);
  }
  for (const kid of kids) if (kid != null) n.append(kid);
  return n;
};
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const round = (n, d = 1) => { const f = 10 ** d; return Math.round((Number(n) || 0) * f) / f; };
const fmt = (n, key) => key === 'kcal' ? String(Math.round(n || 0)) : String(round(n, n >= 100 ? 0 : 1));
const toNum = (v) => { if (v === '' || v == null) return null; const n = parseFloat(String(v).replace(',', '.')); return isFinite(n) ? n : null; };
const isoDay = (d) => { const z = new Date(d); z.setMinutes(z.getMinutes() - z.getTimezoneOffset()); return z.toISOString().slice(0, 10); };
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00'); d.setDate(d.getDate() + n); return isoDay(d); };
const safeImg = (url) => (typeof url === 'string' && url.startsWith('https://')) ? url : null;

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 2200);
}

// ---------- Storage (IndexedDB) ----------
const DB_NAME = 'foodlog';
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      const p = d.createObjectStore('products', { keyPath: 'id' });
      p.createIndex('barcode', 'barcode', { unique: false });
      const e = d.createObjectStore('entries', { keyPath: 'id' });
      e.createIndex('day', 'day', { unique: false });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    const r = fn(s);
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
  });
}
const LocalStore = {
  allProducts: () => tx('products', 'readonly', (s) => s.getAll()),
  allEntries: () => tx('entries', 'readonly', (s) => s.getAll()),
  getProduct: (id) => tx('products', 'readonly', (s) => s.get(id)),
  productByBarcode: (code) => tx('products', 'readonly', (s) => s.index('barcode').get(code)),
  putProduct: (p) => tx('products', 'readwrite', (s) => s.put(p)).then(mirror),
  deleteProduct: (id) => tx('products', 'readwrite', (s) => s.delete(id)).then(mirror),
  entriesForDay: (day) => tx('entries', 'readonly', (s) => s.index('day').getAll(day)),
  putEntry: (e) => tx('entries', 'readwrite', (s) => s.put(e)).then(mirror),
  deleteEntry: (id) => tx('entries', 'readwrite', (s) => s.delete(id)).then(mirror),
};

// ---------- Online storage (Firebase) ----------
// When signed in, all data lives in Firestore under users/<uid>/. Firestore keeps its own offline copy,
// so the app keeps working without internet and syncs when it is back.
const Cloud = { on: false, fs: null, db: null, uid: null, products: new Map(), entries: new Map() };
const cleanForCloud = (o) => JSON.parse(JSON.stringify(o)); // drops undefined values
function cloudWrite(kind, id, data) {
  const ref = Cloud.fs.doc(Cloud.db, 'users', Cloud.uid, kind, id);
  const p = data ? Cloud.fs.setDoc(ref, cleanForCloud(data)) : Cloud.fs.deleteDoc(ref);
  // Don't wait for the server (offline writes finish later); only report real errors.
  p.catch((err) => { console.error(err); toast('Could not save online: ' + (err.code || err.message)); });
}
const CloudStore = {
  allProducts: async () => [...Cloud.products.values()],
  allEntries: async () => [...Cloud.entries.values()],
  getProduct: async (id) => Cloud.products.get(id),
  productByBarcode: async (code) => [...Cloud.products.values()].find((p) => p.barcode === code),
  putProduct: async (p) => { Cloud.products.set(p.id, p); cloudWrite('products', p.id, p); },
  deleteProduct: async (id) => { Cloud.products.delete(id); cloudWrite('products', id, null); },
  entriesForDay: async (day) => [...Cloud.entries.values()].filter((e) => e.day === day),
  putEntry: async (e) => { Cloud.entries.set(e.id, e); cloudWrite('entries', e.id, e); },
  deleteEntry: async (id) => { Cloud.entries.delete(id); cloudWrite('entries', id, null); },
};
const Store = new Proxy({}, { get: (_, k) => (Cloud.on ? CloudStore : LocalStore)[k] });

// Ask the browser not to clear our data when space is low.
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

// Second copy of all data in localStorage, so a lost IndexedDB can be rebuilt automatically.
const MIRROR_KEY = 'foodlog-mirror-v1';
async function mirror(result) {
  try {
    const data = { products: await tx('products', 'readonly', (s) => s.getAll()), entries: await tx('entries', 'readonly', (s) => s.getAll()) };
    localStorage.setItem(MIRROR_KEY, JSON.stringify(data));
  } catch (_) {}
  return result;
}
async function restoreFromMirror() {
  try {
    const raw = localStorage.getItem(MIRROR_KEY);
    if (!raw) { await mirror(); return; }
    const data = JSON.parse(raw);
    const have = (await tx('products', 'readonly', (s) => s.count())) + (await tx('entries', 'readonly', (s) => s.count()));
    if (have > 0) return;
    for (const p of data.products || []) await tx('products', 'readwrite', (s) => s.put(p));
    for (const e of data.entries || []) await tx('entries', 'readwrite', (s) => s.put(e));
  } catch (_) {}
}

// ---------- Open Food Facts ----------
async function lookupBarcode(code) {
  const fields = 'code,product_name,product_name_nl,product_name_en,product_name_fr,brands,quantity,image_front_small_url,image_front_url,nutriments';
  const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json?fields=${fields}`;
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('Lookup failed (' + res.status + ')');
  const data = await res.json();
  if (data.status !== 1 || !data.product) return null;
  const p = data.product, n = p.nutriments || {};
  const per100 = {};
  for (const nu of NUTRIENTS) per100[nu.key] = toNum(n[nu.off]);
  if (per100.kcal == null && toNum(n['energy_100g']) != null) per100.kcal = round(toNum(n['energy_100g']) / 4.184, 0); // kJ -> kcal
  if (per100.salt == null && toNum(n['sodium_100g']) != null) per100.salt = round(toNum(n['sodium_100g']) * 2.5, 2);
  return {
    barcode: code,
    name: p.product_name_nl || p.product_name || p.product_name_en || p.product_name_fr || 'Unknown product',
    brand: (p.brands || '').split(',')[0].trim(),
    quantity: p.quantity || '',
    image: safeImg(p.image_front_small_url || p.image_front_url),
    per100,
    source: 'Open Food Facts',
  };
}

// ---------- App state ----------
const state = { view: 'today', day: isoDay(new Date()) };

// ---------- Navigation ----------
function show(view) {
  state.view = view;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $('#title').textContent = { today: 'Food log', library: 'Library', scan: 'Scan' }[view];
  if (view === 'today') renderToday();
  if (view === 'library') renderLibrary();
}
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => show(b.dataset.view)));

// ---------- Today ----------
function dayLabel(day) {
  const today = isoDay(new Date());
  if (day === today) return 'Today';
  if (day === addDays(today, -1)) return 'Yesterday';
  if (day === addDays(today, 1)) return 'Tomorrow';
  return new Date(day + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}
function nutrientsFor(per100, grams) {
  const out = {};
  for (const nu of NUTRIENTS) out[nu.key] = ((per100 && per100[nu.key]) || 0) * grams / 100;
  return out;
}
async function renderToday() {
  $('#day-label').textContent = dayLabel(state.day);
  const entries = (await Store.entriesForDay(state.day)).sort((a, b) => a.time - b.time);
  const tot = {}; NUTRIENTS.forEach((n) => (tot[n.key] = 0));
  for (const e of entries) { const v = nutrientsFor(e.per100, e.grams); for (const k in v) tot[k] += v[k]; }

  $('#t-kcal').textContent = fmt(tot.kcal, 'kcal');
  const m = $('#t-macros'); m.replaceChildren();
  for (const k of TOTAL_KEYS) {
    const nu = NUTRIENTS.find((n) => n.key === k);
    const short = { satfat: 'Sat. fat', sugar: 'Sugar' }[k] || nu.label;
    m.append(el('div', { class: 'macro' }, el('b', { text: fmt(tot[k], k) + ' g' }), el('span', { text: short })));
  }

  const ul = $('#entries'); ul.replaceChildren();
  $('#entries-empty').hidden = entries.length > 0;
  for (const e of entries) {
    const v = nutrientsFor(e.per100, e.grams);
    const time = new Date(e.time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    ul.append(el('li', { onclick: () => openEntry(e) },
      thumb(e.image, e.name),
      el('div', { class: 'main' },
        el('div', { class: 'name', text: e.name }),
        el('div', { class: 'sub', text: `${round(e.grams, 0)} g · ${time}` })),
      el('div', { class: 'right', text: fmt(v.kcal, 'kcal') }, el('small', { text: 'kcal' }))));
  }
}
function thumb(image, name) {
  const src = safeImg(image);
  if (src) return el('img', { src, alt: '', loading: 'lazy', onerror: (ev) => ev.target.replaceWith(el('div', { class: 'ph', text: (name || '?')[0].toUpperCase() })) });
  return el('div', { class: 'ph', text: (name || '?')[0].toUpperCase() });
}
$('#prev-day').addEventListener('click', () => { state.day = addDays(state.day, -1); renderToday(); });
$('#next-day').addEventListener('click', () => { state.day = addDays(state.day, 1); renderToday(); });
$('#day-label').addEventListener('click', () => { state.day = isoDay(new Date()); renderToday(); });

// ---------- Library ----------
async function renderLibrary() {
  const q = $('#lib-search').value.trim().toLowerCase();
  let items = await Store.allProducts();
  if (q) items = items.filter((p) => (p.name + ' ' + (p.brand || '') + ' ' + (p.barcode || '')).toLowerCase().includes(q));
  items.sort((a, b) => (b.lastUsed || b.created || 0) - (a.lastUsed || a.created || 0));
  const ul = $('#library'); ul.replaceChildren();
  $('#library-empty').hidden = items.length > 0;
  $('#library-empty').textContent = q ? 'No products match your search.' : 'Your library is empty. Scan a barcode to add your first product.';
  for (const p of items) {
    ul.append(el('li', { onclick: () => openLog(p) },
      thumb(p.image, p.name),
      el('div', { class: 'main' },
        el('div', { class: 'name', text: p.name }),
        el('div', { class: 'sub', text: [p.brand, p.per100.kcal != null ? `${fmt(p.per100.kcal, 'kcal')} kcal / 100 g` : 'no nutrition yet'].filter(Boolean).join(' · ') }))));
  }
}
$('#lib-search').addEventListener('input', renderLibrary);
$('#add-manual').addEventListener('click', () => openProductEditor({ name: '', brand: '', per100: {} }, { isNew: true }));

// ---------- Bottom sheet ----------
function openSheet(...content) {
  const s = $('#sheet');
  s.replaceChildren(...content.filter((c) => c != null));
  s.hidden = false; $('#sheet-backdrop').hidden = false;
  s.scrollTop = 0;
}
function closeSheet() {
  $('#sheet').hidden = true; $('#sheet-backdrop').hidden = true;
}
$('#sheet-backdrop').addEventListener('click', closeSheet);

function productHead(p) {
  return el('div', { class: 'head' },
    safeImg(p.image) ? el('img', { src: p.image, alt: '' }) : null,
    el('div', {},
      el('h3', { text: p.name || 'New product' }),
      el('p', { class: 'brand', text: [p.brand, p.quantity].filter(Boolean).join(' · ') || ' ' })));
}

function gramsBlock(initial, per100, onChange) {
  const input = el('input', { type: 'number', inputmode: 'decimal', min: '0', step: 'any', value: initial ?? '', placeholder: '0' });
  const preview = el('div', { class: 'preview' });
  const update = () => {
    const g = toNum(input.value) || 0;
    const v = nutrientsFor(per100, g);
    preview.replaceChildren(
      el('b', { text: `${fmt(v.kcal, 'kcal')} kcal` }),
      document.createTextNode(`  ·  protein ${fmt(v.protein)} g  ·  carbs ${fmt(v.carbs)} g  ·  fat ${fmt(v.fat)} g  ·  fibre ${fmt(v.fibre)} g  ·  salt ${fmt(v.salt)} g`));
    onChange && onChange(g);
  };
  input.addEventListener('input', update);
  const chips = el('div', { class: 'chips' }, ...[25, 50, 100, 150, 200, 250].map((g) =>
    el('button', { class: 'chip', type: 'button', text: g + ' g', onclick: () => { input.value = g; update(); } })));
  update();
  return { node: el('div', {}, el('label', { text: 'How much did you eat? (grams)' }), el('div', { class: 'grams-row' }, input), chips, preview), input };
}

// Log a product from the library
function openLog(p) {
  const missing = p.per100.kcal == null;
  const g = gramsBlock(p.lastGrams || '', p.per100);
  const logBtn = el('button', { class: 'btn block', text: 'Add to ' + dayLabel(state.day).toLowerCase(), onclick: async () => {
    const grams = toNum(g.input.value);
    if (!grams || grams <= 0) { g.input.focus(); toast('Enter the grams first'); return; }
    await Store.putEntry({ id: uid(), day: state.day, time: entryTime(state.day), productId: p.id, name: p.name, image: p.image || null, grams, per100: { ...p.per100 } });
    p.lastUsed = Date.now(); p.lastGrams = grams; await Store.putProduct(p);
    closeSheet(); toast(`Logged ${round(grams, 0)} g ${p.name}`);
    show('today');
  } });
  openSheet(
    productHead(p),
    missing ? el('p', { class: 'warn', text: 'This product has no nutrition values yet. Tap "Edit product" to add them from the label.' }) : null,
    g.node,
    el('div', { class: 'actions' },
      logBtn,
      el('button', { class: 'btn secondary block', text: 'Edit product', onclick: () => openProductEditor(p) }),
      el('button', { class: 'btn danger block', text: 'Close', onclick: closeSheet })));
  setTimeout(() => g.input.focus(), 50);
}
function entryTime(day) {
  // Use the current time; for another day keep the time of day but on that date.
  const now = new Date();
  if (day === isoDay(now)) return now.getTime();
  const d = new Date(day + 'T12:00:00'); d.setHours(now.getHours(), now.getMinutes());
  return d.getTime();
}

// Edit a logged entry
function openEntry(e) {
  const g = gramsBlock(e.grams, e.per100);
  openSheet(
    productHead(e),
    g.node,
    el('div', { class: 'actions' },
      el('button', { class: 'btn block', text: 'Save', onclick: async () => {
        const grams = toNum(g.input.value);
        if (!grams || grams <= 0) { toast('Enter the grams first'); return; }
        e.grams = grams; await Store.putEntry(e); closeSheet(); renderToday();
      } }),
      el('button', { class: 'btn danger block', text: 'Remove from this day', onclick: async () => {
        await Store.deleteEntry(e.id); closeSheet(); renderToday(); toast('Removed');
      } })));
}

// Create or edit a product (per 100 g values)
function openProductEditor(p, { isNew = false, fromScan = false } = {}) {
  const name = el('input', { type: 'text', value: p.name || '', placeholder: 'Product name' });
  const brand = el('input', { type: 'text', value: p.brand || '', placeholder: 'Brand (optional)' });
  const inputs = {};
  const rows = NUTRIENTS.map((nu) => {
    inputs[nu.key] = el('input', { type: 'text', inputmode: 'decimal', value: p.per100[nu.key] ?? '', placeholder: '?' });
    return el('tr', {}, el('td', { text: `${nu.label} (${nu.unit})` }), el('td', {}, inputs[nu.key]));
  });
  const save = async () => {
    if (!name.value.trim()) { name.focus(); toast('Give the product a name'); return; }
    const per100 = {};
    for (const nu of NUTRIENTS) per100[nu.key] = toNum(inputs[nu.key].value);
    const prod = { ...p, id: p.id || uid(), name: name.value.trim(), brand: brand.value.trim(), per100, created: p.created || Date.now() };
    await Store.putProduct(prod);
    toast(isNew ? 'Saved to your library' : 'Product updated');
    if (state.view === 'library') renderLibrary();
    openLog(prod);
  };
  openSheet(
    productHead(p),
    fromScan ? el('p', { class: 'note', text: `Found in ${p.source}. Check the values against the label, then save.` }) : null,
    isNew && !fromScan ? el('p', { class: 'note', text: 'Copy the "per 100 g" values from the nutrition label.' }) : null,
    el('label', { text: 'Name' }), name,
    el('label', { text: 'Brand' }), brand,
    el('label', { text: 'Nutrition per 100 g' }),
    el('table', { class: 'nutr' }, ...rows),
    el('div', { class: 'actions' },
      el('button', { class: 'btn block', text: isNew ? 'Save to library' : 'Save changes', onclick: save }),
      !isNew ? el('button', { class: 'btn danger block', text: 'Delete from library', onclick: async () => {
        if (!confirm(`Delete "${p.name}" from your library? Days you already logged keep their values.`)) return;
        await Store.deleteProduct(p.id); closeSheet(); renderLibrary(); toast('Deleted');
      } }) : el('button', { class: 'btn danger block', text: 'Cancel', onclick: closeSheet })));
  if (isNew && !fromScan) setTimeout(() => name.focus(), 50);
}

// ---------- Barcode handling ----------
let busy = false;
async function handleBarcode(code) {
  code = String(code).replace(/\D/g, '');
  if (!code || busy) return;
  busy = true;
  try {
    const existing = await Store.productByBarcode(code);
    if (existing) { openLog(existing); return; }
    let found = null;
    try { found = await lookupBarcode(code); }
    catch (err) {
      toast(navigator.onLine ? 'Could not reach the food database' : 'You are offline');
      openProductEditor({ barcode: code, name: '', brand: '', per100: {} }, { isNew: true });
      return;
    }
    if (found) openProductEditor(found, { isNew: true, fromScan: true });
    else {
      toast('Not found in the database, add it by hand');
      openProductEditor({ barcode: code, name: '', brand: '', per100: {} }, { isNew: true });
    }
  } finally {
    busy = false;
  }
}
$('#manual-code').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const v = $('#code-input').value.trim();
  if (v) { $('#code-input').value = ''; $('#code-input').blur(); handleBarcode(v); }
});

// ---------- Barcode from a photo ----------
// No live video: the phone's own camera app takes one photo, and we read the barcode from it.
const ZX_HINTS = (() => {
  const h = new Map();
  h.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [ZXing.BarcodeFormat.EAN_13, ZXing.BarcodeFormat.EAN_8, ZXing.BarcodeFormat.UPC_A, ZXing.BarcodeFormat.UPC_E, ZXing.BarcodeFormat.CODE_128]);
  h.set(ZXing.DecodeHintType.TRY_HARDER, true);
  return h;
})();
function loadImage(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); res(img); };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not open the photo')); };
    img.src = url;
  });
}
function drawScaled(img, maxSide, rotate) {
  const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * k), h = Math.round(img.naturalHeight * k);
  const c = document.createElement('canvas');
  c.width = rotate ? h : w; c.height = rotate ? w : h;
  const ctx = c.getContext('2d');
  if (rotate) { ctx.translate(h, 0); ctx.rotate(Math.PI / 2); }
  ctx.drawImage(img, 0, 0, w, h);
  return c;
}
function zxingDecode(canvas) {
  try {
    const reader = new ZXing.MultiFormatReader();
    reader.setHints(ZX_HINTS);
    const bmp = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(canvas)));
    return reader.decode(bmp).getText();
  } catch (_) { return null; }
}
async function readBarcodeFromPhoto(file) {
  const img = await loadImage(file);
  // 1) The browser's own reader, where it exists (Android/Chrome).
  if ('BarcodeDetector' in window) {
    try {
      const det = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'] });
      const found = await det.detect(img);
      if (found.length) return found[0].rawValue;
    } catch (_) {}
  }
  // 2) ZXing: try a few sizes, upright and turned sideways.
  for (const size of [1600, 1000, 2400]) {
    for (const rot of [false, true]) {
      const code = zxingDecode(drawScaled(img, size, rot));
      if (code) return code;
    }
  }
  return null;
}
const SCAN_HINT = 'Hold the phone close so the barcode fills most of the photo';
$('#photo-input').addEventListener('change', async (ev) => {
  const file = ev.target.files && ev.target.files[0];
  ev.target.value = '';
  if (!file) return;
  const box = $('.photo-scan');
  box.classList.add('busy'); $('#scan-msg').textContent = 'Reading the barcode…';
  try {
    const code = await readBarcodeFromPhoto(file);
    if (code) { if (navigator.vibrate) navigator.vibrate(60); await handleBarcode(code); }
    else toast('No barcode found. Try again closer, or type the number.');
  } catch (err) {
    toast(err.message || 'Could not read the photo');
  } finally {
    box.classList.remove('busy'); $('#scan-msg').textContent = SCAN_HINT;
  }
});

// ---------- Backup ----------
$('#export-btn').addEventListener('click', async () => {
  const data = { app: 'food-log', version: 1, exported: new Date().toISOString(), products: await Store.allProducts(), entries: await Store.allEntries() };
  const name = `food-log-backup-${isoDay(new Date())}.json`;
  const file = new File([JSON.stringify(data)], name, { type: 'application/json' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
  } catch (err) { if (err && err.name === 'AbortError') return; }
  const a = el('a', { href: URL.createObjectURL(file), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
$('#import-input').addEventListener('change', async (ev) => {
  const file = ev.target.files && ev.target.files[0];
  ev.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'food-log' || !Array.isArray(data.products) || !Array.isArray(data.entries)) throw new Error('bad');
    if (!confirm(`Restore ${data.products.length} products and ${data.entries.length} logged items? Items with the same ID are overwritten; nothing else is deleted.`)) return;
    for (const p of data.products) if (p && p.id) await Store.putProduct(p);
    for (const e of data.entries) if (e && e.id && e.day) await Store.putEntry(e);
    toast('Backup restored'); renderLibrary();
  } catch (_) { toast('That file is not a Food Log backup'); }
});

// ---------- Keep data safe ----------
// On iPhone, Safari and the home-screen app have separate storage, and Safari may clear site data.
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
if (isIOS && !isStandalone) $('#install-tip').hidden = false;

// ---------- Start ----------
// Refresh "Today" when the date changes (e.g. app left open past midnight).
setInterval(() => {
  const today = isoDay(new Date());
  if (state._lastToday && state._lastToday !== today && state.day === state._lastToday) { state.day = today; if (state.view === 'today') renderToday(); }
  state._lastToday = today;
}, 60000);
state._lastToday = isoDay(new Date());

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
// ---------- Sign-in and start ----------
let rerenderTimer = null;
function rerenderSoon() {
  clearTimeout(rerenderTimer);
  rerenderTimer = setTimeout(() => { if (state.view === 'today') renderToday(); if (state.view === 'library') renderLibrary(); }, 50);
}
function showAuth(on) { $('#auth').hidden = !on; }
function authMsg(text, isError) { const m = $('#auth-msg'); m.textContent = text || ''; m.classList.toggle('warn', !!isError); }
const AUTH_ERRORS = {
  'auth/invalid-email': 'That email address is not valid.',
  'auth/missing-password': 'Enter a password.',
  'auth/weak-password': 'Use at least 6 characters for the password.',
  'auth/email-already-in-use': 'There is already an account with this email. Use "Sign in".',
  'auth/invalid-credential': 'Wrong email or password.',
  'auth/wrong-password': 'Wrong email or password.',
  'auth/user-not-found': 'No account with this email yet. Use "Create account".',
  'auth/too-many-requests': 'Too many tries. Wait a few minutes and try again.',
  'auth/network-request-failed': 'No internet connection. You need internet to sign in the first time.',
};
const authError = (err) => AUTH_ERRORS[err && err.code] || ('Something went wrong: ' + ((err && (err.code || err.message)) || 'unknown'));

async function startCloud(config) {
  const [appMod, authMod, fs] = await Promise.all([
    import('./vendor/firebase/firebase-app.js'),
    import('./vendor/firebase/firebase-auth.js'),
    import('./vendor/firebase/firebase-firestore.js'),
  ]);
  const app = appMod.initializeApp(config);
  const auth = authMod.initializeAuth(app, { persistence: [authMod.indexedDBLocalPersistence, authMod.browserLocalPersistence] });
  const db = fs.initializeFirestore(app, { localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }) });
  if (window.FOODLOG_EMULATOR) {
    authMod.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    fs.connectFirestoreEmulator(db, '127.0.0.1', 8080);
  }
  Cloud.fs = fs; Cloud.db = db;

  const email = $('#auth-email'), pass = $('#auth-pass');
  const run = async (fn) => {
    authMsg('Please wait…');
    try { await fn(); authMsg(''); } catch (err) { authMsg(authError(err), true); }
  };
  $('#auth-form').addEventListener('submit', (ev) => { ev.preventDefault(); run(() => authMod.signInWithEmailAndPassword(auth, email.value.trim(), pass.value)); });
  $('#auth-create').addEventListener('click', () => run(() => authMod.createUserWithEmailAndPassword(auth, email.value.trim(), pass.value)));
  $('#auth-reset').addEventListener('click', () => {
    if (!email.value.trim()) { authMsg('Type your email first, then tap "Forgot password".', true); return; }
    run(async () => { await authMod.sendPasswordResetEmail(auth, email.value.trim()); }).then(() => { if (!$('#auth-msg').classList.contains('warn')) authMsg('Check your email for a link to set a new password.'); });
  });
  $('#signout-btn').addEventListener('click', async () => { if (confirm('Sign out? Your data stays saved online.')) await authMod.signOut(auth); });

  let unsubs = [];
  authMod.onAuthStateChanged(auth, async (user) => {
    unsubs.forEach((u) => u()); unsubs = [];
    Cloud.products.clear(); Cloud.entries.clear();
    if (!user) { Cloud.on = false; Cloud.uid = null; $('#account').hidden = true; showAuth(true); return; }
    Cloud.uid = user.uid; Cloud.on = true;
    $('#install-tip').hidden = true; // online data is the same everywhere
    $('#account').hidden = false; $('#account-email').textContent = user.email || '';
    showAuth(false);
    let firstLoad = 2;
    const listen = (kind, map) => fs.onSnapshot(fs.collection(db, 'users', user.uid, kind), (snap) => {
      snap.docChanges().forEach((c) => { if (c.type === 'removed') map.delete(c.doc.id); else map.set(c.doc.id, { ...c.doc.data(), id: c.doc.id }); });
      if (firstLoad > 0 && --firstLoad === 0) migrateLocalData(user.uid);
      rerenderSoon();
    }, (err) => { console.error(err); toast('Online sync problem: ' + (err.code || err.message)); });
    unsubs.push(listen('products', Cloud.products), listen('entries', Cloud.entries));
    show(state.view);
  });
}

// First sign-in on a device: copy anything stored only on this phone into the online account.
async function migrateLocalData(uid) {
  const flag = 'foodlog-migrated-' + uid;
  try { if (localStorage.getItem(flag)) return; } catch (_) {}
  try {
    const [products, entries] = await Promise.all([LocalStore.allProducts(), LocalStore.allEntries()]);
    for (const p of products) if (!Cloud.products.has(p.id)) await CloudStore.putProduct(p);
    for (const e of entries) if (!Cloud.entries.has(e.id)) await CloudStore.putEntry(e);
    if (products.length || entries.length) toast(`Moved ${products.length} products and ${entries.length} logged items to your account`);
    localStorage.setItem(flag, '1');
    rerenderSoon();
  } catch (err) { console.error(err); }
}

(async () => {
  await restoreFromMirror();
  const config = window.FOODLOG_FIREBASE;
  if (config && config.apiKey) {
    try { await startCloud(config); }
    catch (err) { console.error(err); toast('Could not start online saving. Using this phone only for now.'); }
  }
  if (!Cloud.on) show('today');
})();
