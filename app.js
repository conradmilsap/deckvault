'use strict';
/* Deckvault — MTG scanner, collection tracker & price checker.
   Data: Scryfall API (https://scryfall.com/docs/api). OCR: Tesseract.js. Storage: localStorage. */

const API = 'https://api.scryfall.com';
const KEY = 'deckvault-v1';
const $ = s => document.querySelector(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = n => '$' + (n || 0).toLocaleString(undefined, {minimumFractionDigits: 2, maximumFractionDigits: 2});
const CONDITIONS = ['NM', 'LP', 'MP', 'HP', 'DMG'];

/* ---------- state ---------- */
let state = load();
function load() {
  try { return Object.assign({cards: [], history: [], updated: null}, JSON.parse(localStorage.getItem(KEY))); }
  catch { return {cards: [], history: [], updated: null}; }
}
function save() { localStorage.setItem(KEY, JSON.stringify(state)); renderHeader(); }
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function unitPrice(e, prices = e.prices) {
  const p = prices || {};
  const v = e.finish === 'foil' ? p.usd_foil : e.finish === 'etched' ? p.usd_etched : p.usd;
  return v ? parseFloat(v) : 0;
}
const total = () => state.cards.reduce((s, e) => s + unitPrice(e) * e.qty, 0);

/* ---------- Scryfall (rate-limited to ~9 req/s per their guidelines) ---------- */
let lastReq = 0;
async function sf(path, body) {
  const wait = lastReq + 110 - Date.now();
  if (wait > 0) await sleep(wait);
  lastReq = Date.now();
  const r = await fetch(path.startsWith('http') ? path : API + path, body
    ? {method: 'POST', headers: {'Content-Type': 'application/json', Accept: 'application/json'}, body: JSON.stringify(body)}
    : {headers: {Accept: 'application/json'}});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const err = new Error(j.details || 'HTTP ' + r.status); err.status = r.status; throw err; }
  return j;
}

function slim(c) {
  const face = c.card_faces?.[0] || {};
  return {
    id: c.id, oracle_id: c.oracle_id, name: c.name, set: c.set, set_name: c.set_name,
    cn: c.collector_number, rarity: c.rarity, type: c.type_line || face.type_line || '',
    colors: c.colors || face.colors || [], finishes: c.finishes || ['nonfoil'],
    image: c.image_uris?.normal || face.image_uris?.normal || '',
    thumb: c.image_uris?.small || face.image_uris?.small || '',
    prices: {usd: c.prices?.usd, usd_foil: c.prices?.usd_foil, usd_etched: c.prices?.usd_etched, eur: c.prices?.eur, tix: c.prices?.tix},
    tcg: c.purchase_uris?.tcgplayer || '', scry: c.scryfall_uri || '',
  };
}

/* ---------- tabs ---------- */
document.querySelectorAll('nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
function showTab(t) {
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  ['scan', 'collection', 'stats'].forEach(x => $('#tab-' + x).hidden = x !== t);
  if (t === 'collection') renderList();
  if (t === 'stats') renderStats();
  if (t !== 'scan') stopCam();
}
function renderHeader() { $('#hdrTotal').textContent = money(total()); }
const status = (msg) => $('#status').innerHTML = msg || '';

/* ---------- OCR ---------- */
let workerP;
function getWorker() {
  if (!workerP) {
    status('Loading text recognition (first time only)…');
    workerP = Tesseract.createWorker('eng').catch(e => { workerP = null; throw e; });
  }
  return workerP;
}

function toCanvas(src, sx, sy, sw, sh, targetW, invert) {
  const scale = targetW / sw;
  const c = document.createElement('canvas');
  c.width = Math.round(sw * scale); c.height = Math.round(sh * scale);
  const g = c.getContext('2d', {willReadFrequently: true});
  g.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
  const d = g.getImageData(0, 0, c.width, c.height), p = d.data;
  for (let i = 0; i < p.length; i += 4) {
    let y = 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
    y = Math.max(0, Math.min(255, (y - 128) * 1.6 + 128));   // contrast boost
    if (invert) y = 255 - y;
    p[i] = p[i + 1] = p[i + 2] = y;
  }
  g.putImageData(d, 0, 0);
  return c;
}

function cleanLine(s) {
  let t = s.replace(/[^A-Za-z0-9',\-\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = t.split(' ');
  while (words.length > 1 && words[words.length - 1].length <= 1) words.pop();   // mana-symbol junk
  while (words.length > 1 && words[0].length <= 1) words.shift();
  return words.join(' ');
}

async function ocrLines(canvas, psm) {
  const w = await getWorker();
  await w.setParameters({tessedit_pageseg_mode: psm});
  const {data} = await w.recognize(canvas);
  return data.text.split('\n').map(cleanLine).filter(l => /[A-Za-z]{3}/.test(l));
}

const norm = s => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
function similarity(a, b) {
  a = norm(a); b = norm(b);
  if (!a || !b) return 0;
  const d = Array.from({length: b.length + 1}, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = t;
    }
  }
  return 1 - d[b.length] / Math.max(a.length, b.length);
}
// strict = OCR mode: only accept a card whose (front-face) name closely matches the text we read
async function matchName(line, strict) {
  let card = null;
  try { card = await sf('/cards/named?fuzzy=' + encodeURIComponent(line)); }
  catch (e) {
    if (e.status !== 404) throw e;
    const ac = await sf('/cards/autocomplete?q=' + encodeURIComponent(line));
    const pick = strict ? ac.data?.find(n => similarity(line, n.split(' // ')[0]) >= 0.7) : ac.data?.[0];
    if (pick) card = await sf('/cards/named?exact=' + encodeURIComponent(pick));
  }
  if (card && strict) {
    const names = [card.name, ...card.name.split(' // ')];
    if (Math.max(...names.map(n => similarity(line, n))) < 0.7) return null;
  }
  return card;
}

let lastOcr = '';
async function identifyFromLines(lines) {
  const tried = new Set();
  if (!lastOcr && lines[0]) lastOcr = lines[0];
  for (const l of lines.slice(0, 6)) {
    if (tried.has(l.toLowerCase())) continue;
    tried.add(l.toLowerCase());
    status(`Reading… “${esc(l)}”`);
    const card = await matchName(l, true);
    if (card) return card;
  }
  return null;
}

// src: an <img>/<video>/<canvas>; box: card region in src pixels (if known from the guide)
async function identify(src, w, h, box) {
  lastOcr = '';
  try {
    let card = null;
    if (box) {
      // Name bar sits ~2–12% down, left ~78% of the card
      const nx = box.x + box.w * 0.04, ny = box.y + box.h * 0.025, nw = box.w * 0.78, nh = box.h * 0.095;
      card = await identifyFromLines(await ocrLines(toCanvas(src, nx, ny, nw, nh, 1100), '7'));
      if (!card) card = await identifyFromLines(await ocrLines(toCanvas(src, nx, ny, nw, nh, 1100, true), '7'));
    }
    if (!card) {
      const r = box || {x: 0, y: 0, w, h};
      card = await identifyFromLines(await ocrLines(toCanvas(src, r.x, r.y, r.w, r.h, Math.min(1400, r.w)), '3'));
    }
    if (!card) {
      if (lastOcr) $('#search').value = lastOcr;
      status('Couldn’t read the card name. Try better light / fill the photo with the card, or fix the name in the search box and press Enter.');
      return;
    }
    await showResult(card);
  } catch (e) {
    console.error(e);
    status('Error: ' + esc(e.message));
  }
}

/* photo input (works everywhere, incl. plain http on your phone) */
$('#photo').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  $('#result').hidden = true;
  status('Processing photo…');
  const img = new Image();
  img.src = URL.createObjectURL(f);
  await img.decode();
  const w = img.naturalWidth, h = img.naturalHeight;
  await identify(img, w, h, {x: 0, y: 0, w, h});   // assumes card fills the photo; falls back to full-image OCR
  URL.revokeObjectURL(img.src);
};

/* live camera (needs HTTPS or localhost) */
let stream;
function guideBox() {
  const v = $('#video'), W = v.videoWidth, H = v.videoHeight;
  let h = H * 0.9, w = h * 63 / 88;
  if (w > W * 0.9) { w = W * 0.9; h = w * 88 / 63; }
  return {x: (W - w) / 2, y: (H - h) / 2, w, h, W, H};
}
function placeGuide() {
  const b = guideBox(), g = $('#guide');
  Object.assign(g.style, {left: b.x / b.W * 100 + '%', top: b.y / b.H * 100 + '%', width: b.w / b.W * 100 + '%', height: b.h / b.H * 100 + '%'});
}
$('#btnCam').onclick = async () => {
  if (stream) return stopCam();
  if (!navigator.mediaDevices?.getUserMedia) {
    status('Live camera needs HTTPS. Use “Photo a card” instead — it works the same way.');
    return;
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({video: {facingMode: 'environment', width: {ideal: 1920}, height: {ideal: 1080}}, audio: false});
    const v = $('#video');
    v.srcObject = stream; await v.play();
    $('#camWrap').style.display = 'block';
    $('#camWrap').style.aspectRatio = v.videoWidth + '/' + v.videoHeight;
    placeGuide();
    $('#btnSnap').hidden = false; $('#btnCam').textContent = 'Stop camera';
    status('Line the card up inside the frame, name in the dashed box, then Capture.');
    getWorker();
  } catch (e) { status('Camera unavailable: ' + esc(e.message)); }
};
function stopCam() {
  stream?.getTracks().forEach(t => t.stop()); stream = null;
  $('#camWrap').style.display = 'none'; $('#btnSnap').hidden = true; $('#btnCam').textContent = 'Live camera';
}
$('#btnSnap').onclick = async () => {
  const v = $('#video');
  const frame = document.createElement('canvas');
  frame.width = v.videoWidth; frame.height = v.videoHeight;
  frame.getContext('2d').drawImage(v, 0, 0);
  $('#btnSnap').disabled = true;
  status('Reading card…');
  await identify(frame, frame.width, frame.height, guideBox());
  $('#btnSnap').disabled = false;
};

/* manual search with autocomplete */
let acTimer;
$('#search').oninput = e => {
  clearTimeout(acTimer);
  const q = e.target.value.trim();
  if (q.length < 2) return;
  acTimer = setTimeout(async () => {
    const r = await sf('/cards/autocomplete?q=' + encodeURIComponent(q)).catch(() => ({data: []}));
    $('#suggest').innerHTML = r.data.map(n => `<option value="${esc(n)}">`).join('');
    if (r.data.some(n => n.toLowerCase() === q.toLowerCase())) lookup(q);
  }, 250);
};
$('#search').onkeydown = e => { if (e.key === 'Enter') lookup(e.target.value.trim()); };
async function lookup(name) {
  if (!name) return;
  status('Searching…');
  try { const c = await matchName(name); c ? showResult(c) : status('No card found.'); }
  catch (e) { status('Error: ' + esc(e.message)); }
}

/* ---------- result panel ---------- */
let current = null;   // {prints: [slim...], sel: slim}
async function showResult(card) {
  status('Loading printings…');
  let prints = [];
  try {
    let page = await sf(card.prints_search_uri);
    prints = page.data;
    if (page.has_more && prints.length < 300) { page = await sf(page.next_page); prints = prints.concat(page.data); }
  } catch { prints = [card]; }
  prints = prints.filter(p => !p.digital).map(slim);
  if (!prints.length) prints = [slim(card)];
  current = {prints, sel: prints.find(p => p.id === card.id) || prints[0]};
  status('');
  renderResult();
}

function finishOptions(c) {
  return c.finishes.map(f => `<option value="${f}">${{nonfoil: 'Non-foil', foil: 'Foil', etched: 'Etched foil'}[f] || f}</option>`).join('');
}
function binderList() { return [...new Set(state.cards.map(c => c.binder).filter(Boolean))].sort(); }

function renderResult() {
  const c = current.sel, p = c.prices;
  const owned = state.cards.filter(e => e.oracle_id === c.oracle_id).reduce((s, e) => s + e.qty, 0);
  $('#result').hidden = false;
  $('#result').innerHTML = `
    ${c.image ? `<img class="art" src="${esc(c.image)}" alt="${esc(c.name)}">` : ''}
    <div style="font-size:18px;font-weight:700">${esc(c.name)}</div>
    <div class="mute small">${esc(c.type)} · ${esc(c.rarity)}${owned ? ` · <span class="up">you own ${owned}</span>` : ''}</div>
    <div class="prices">
      <span class="pill">Normal <b>${p.usd ? '$' + p.usd : '—'}</b></span>
      <span class="pill">Foil <b>${p.usd_foil ? '$' + p.usd_foil : '—'}</b></span>
      ${p.usd_etched ? `<span class="pill">Etched <b>$${p.usd_etched}</b></span>` : ''}
      ${p.eur ? `<span class="pill">€${p.eur}</span>` : ''}
      ${p.tix ? `<span class="pill">${p.tix} tix</span>` : ''}
    </div>
    <label class="f">Printing (${current.prints.length})</label>
    <select id="rPrint">${current.prints.map(x =>
      `<option value="${x.id}" ${x.id === c.id ? 'selected' : ''}>${esc(x.set_name)} (${x.set.toUpperCase()} #${esc(x.cn)}) — ${x.prices.usd ? '$' + x.prices.usd : x.prices.usd_foil ? '$' + x.prices.usd_foil + ' foil' : 'n/a'}</option>`).join('')}</select>
    <div class="row">
      <div><label class="f">Finish</label><select id="rFinish">${finishOptions(c)}</select></div>
      <div><label class="f">Condition</label><select id="rCond">${CONDITIONS.map(x => `<option>${x}</option>`).join('')}</select></div>
      <div><label class="f">Qty</label><input id="rQty" type="number" min="1" value="1" inputmode="numeric"></div>
    </div>
    <label class="f">Binder / deck</label>
    <input id="rBinder" list="binders" placeholder="e.g. Trade binder" value="${esc(localStorage.getItem('dv-lastBinder') || '')}">
    <datalist id="binders">${binderList().map(b => `<option value="${esc(b)}">`).join('')}</datalist>
    <div class="actions">
      <button id="rAdd">＋ Add to collection</button>
      <button class="ghost" id="rWrong">Wrong card?</button>
      ${c.tcg ? `<a class="btn ghost" href="${esc(c.tcg)}" target="_blank" rel="noopener">TCGplayer</a>` : ''}
    </div>`;
  $('#rPrint').onchange = e => { current.sel = current.prints.find(x => x.id === e.target.value); renderResult(); };
  $('#rAdd').onclick = addCurrent;
  $('#rWrong').onclick = () => {
    $('#result').hidden = true;
    const s = $('#search'); s.value = lastOcr || current.sel.name; s.focus(); s.select();
    status('Edit the name and press Enter.');
  };
}

function addCurrent() {
  const c = current.sel;
  const finish = $('#rFinish').value, condition = $('#rCond').value;
  const qty = Math.max(1, parseInt($('#rQty').value) || 1);
  const binder = $('#rBinder').value.trim();
  localStorage.setItem('dv-lastBinder', binder);
  const same = state.cards.find(e => e.id === c.id && e.finish === finish && e.condition === condition && e.binder === binder);
  if (same) { same.qty += qty; same.prices = c.prices; }
  else state.cards.push({...c, uid: uid(), finish, condition, qty, binder, added: Date.now(), prevPrices: null});
  save();
  status(`<span class="up">✓ Added ${qty}× ${esc(c.name)} (${money(unitPrice({finish}, c.prices) * qty)})</span>`);
  $('#result').hidden = true;
  $('#search').value = '';
}

/* ---------- collection list ---------- */
let colorFilter = '';
const COLOR_BTNS = [['', 'All'], ['W', 'White'], ['U', 'Blue'], ['B', 'Black'], ['R', 'Red'], ['G', 'Green'], ['M', 'Multi'], ['C', 'Colorless']];
$('#fColors').innerHTML = COLOR_BTNS.map(([k, l]) => `<button data-c="${k}" class="${k ? '' : 'on'}">${l}</button>`).join('');
$('#fColors').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  colorFilter = b.dataset.c;
  $('#fColors').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  renderList();
};
['#fText', '#fBinder', '#fSort'].forEach(s => $(s).addEventListener('input', renderList));

function change(e) {
  if (!e.prevPrices) return 0;
  const old = unitPrice(e, e.prevPrices);
  return old ? unitPrice(e) - old : 0;
}

function renderList() {
  const binders = binderList();
  const curB = $('#fBinder').value;
  $('#fBinder').innerHTML = `<option value="">All binders</option>${binders.map(b => `<option ${b === curB ? 'selected' : ''}>${esc(b)}</option>`).join('')}<option value="__none" ${curB === '__none' ? 'selected' : ''}>(No binder)</option>`;
  const q = $('#fText').value.toLowerCase().trim(), b = $('#fBinder').value, sort = $('#fSort').value;
  let rows = state.cards.filter(e => {
    if (q && !`${e.name} ${e.set_name} ${e.set} ${e.type}`.toLowerCase().includes(q)) return false;
    if (b === '__none' ? e.binder : b && e.binder !== b) return false;
    if (colorFilter === 'M') return e.colors.length > 1;
    if (colorFilter === 'C') return e.colors.length === 0;
    if (colorFilter) return e.colors.includes(colorFilter);
    return true;
  });
  const by = {
    value: (a, z) => unitPrice(z) * z.qty - unitPrice(a) * a.qty,
    unit: (a, z) => unitPrice(z) - unitPrice(a),
    name: (a, z) => a.name.localeCompare(z.name),
    set: (a, z) => a.set_name.localeCompare(z.set_name) || a.cn.localeCompare(z.cn, undefined, {numeric: true}),
    added: (a, z) => z.added - a.added,
    change: (a, z) => change(z) - change(a),
  };
  rows.sort(by[sort]);
  const n = rows.reduce((s, e) => s + e.qty, 0), v = rows.reduce((s, e) => s + unitPrice(e) * e.qty, 0);
  $('#fSummary').textContent = `${n} cards · ${money(v)}`;
  $('#list').innerHTML = rows.length ? rows.map(e => {
    const d = change(e);
    return `<li class="item" data-uid="${e.uid}">
      <img src="${esc(e.thumb)}" alt="" loading="lazy">
      <div class="mid"><div class="nm">${e.qty > 1 ? e.qty + '× ' : ''}${esc(e.name)}</div>
        <div class="mute small">${esc(e.set.toUpperCase())} #${esc(e.cn)} · ${e.finish !== 'nonfoil' ? '✨' + e.finish + ' · ' : ''}${e.condition}${e.binder ? ' · ' + esc(e.binder) : ''}</div></div>
      <div class="val">${money(unitPrice(e) * e.qty)}
        <div class="small ${d > 0 ? 'up' : d < 0 ? 'down' : 'mute'}">${d ? (d > 0 ? '▲' : '▼') + money(Math.abs(d)) : money(unitPrice(e)) + ' ea'}</div></div>
    </li>`;
  }).join('') : `<p class="mute">No cards yet — head to Scan to add some.</p>`;
}
$('#list').onclick = e => { const li = e.target.closest('.item'); if (li) openEdit(li.dataset.uid); };

/* ---------- edit dialog ---------- */
function openEdit(id) {
  const e = state.cards.find(x => x.uid === id); if (!e) return;
  const dlg = $('#edit');
  dlg.innerHTML = `
    <div class="row" style="align-items:flex-start">
      <img src="${esc(e.thumb)}" style="max-width:90px;flex:none;border-radius:6px">
      <div><b>${esc(e.name)}</b><div class="mute small">${esc(e.set_name)} #${esc(e.cn)}</div>
      <div style="margin-top:6px">${money(unitPrice(e))} each</div></div>
    </div>
    <label class="f">Quantity</label>
    <div class="qty"><button class="ghost" id="eMinus">−</button><span id="eQty">${e.qty}</span><button class="ghost" id="ePlus">+</button></div>
    <div class="row">
      <div><label class="f">Finish</label><select id="eFinish">${finishOptions(e)}</select></div>
      <div><label class="f">Condition</label><select id="eCond">${CONDITIONS.map(x => `<option ${x === e.condition ? 'selected' : ''}>${x}</option>`).join('')}</select></div>
    </div>
    <label class="f">Binder / deck</label>
    <input id="eBinder" list="eBinders" value="${esc(e.binder)}">
    <datalist id="eBinders">${binderList().map(b => `<option value="${esc(b)}">`).join('')}</datalist>
    <div class="actions">
      <button id="eSave">Save</button>
      <button class="danger" id="eDel">Remove</button>
    </div>
    <div class="actions">
      ${e.tcg ? `<a class="btn ghost" href="${esc(e.tcg)}" target="_blank" rel="noopener">TCGplayer</a>` : ''}
      ${e.scry ? `<a class="btn ghost" href="${esc(e.scry)}" target="_blank" rel="noopener">Scryfall</a>` : ''}
      <button class="ghost" id="eClose">Close</button>
    </div>`;
  $('#eFinish').value = e.finish;
  let qty = e.qty;
  $('#eMinus').onclick = () => { qty = Math.max(0, qty - 1); $('#eQty').textContent = qty; };
  $('#ePlus').onclick = () => { qty++; $('#eQty').textContent = qty; };
  $('#eClose').onclick = () => dlg.close();
  $('#eDel').onclick = () => {
    if ($('#eDel').dataset.armed) { state.cards = state.cards.filter(x => x !== e); save(); dlg.close(); renderList(); }
    else { $('#eDel').dataset.armed = 1; $('#eDel').textContent = 'Tap again to remove'; }
  };
  $('#eSave').onclick = () => {
    if (qty === 0) state.cards = state.cards.filter(x => x !== e);
    else Object.assign(e, {qty, finish: $('#eFinish').value, condition: $('#eCond').value, binder: $('#eBinder').value.trim()});
    save(); dlg.close(); renderList();
  };
  dlg.showModal();
}

/* ---------- stats ---------- */
function renderStats() {
  $('#sTotal').textContent = money(total());
  $('#sCards').textContent = state.cards.reduce((s, e) => s + e.qty, 0);
  $('#sUnique').textContent = new Set(state.cards.map(e => e.oracle_id)).size;
  $('#sUpdated').textContent = state.updated ? 'Prices last refreshed ' + new Date(state.updated).toLocaleString() : 'Prices are from when each card was added.';
  const top = [...state.cards].sort((a, z) => unitPrice(z) - unitPrice(a)).slice(0, 10);
  $('#sTop').innerHTML = top.map(e => `<tr><td>${esc(e.name)} <span class="mute small">${e.set.toUpperCase()}${e.finish !== 'nonfoil' ? ' ✨' : ''}</span></td><td>${money(unitPrice(e))}</td></tr>`).join('') || '<tr><td class="mute">—</td></tr>';
  const byB = {};
  state.cards.forEach(e => { const k = e.binder || '(No binder)'; byB[k] = (byB[k] || 0) + unitPrice(e) * e.qty; });
  $('#sBinders').innerHTML = Object.entries(byB).sort((a, z) => z[1] - a[1]).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${money(v)}</td></tr>`).join('') || '<tr><td class="mute">—</td></tr>';
  const h = state.history.slice(-30).reverse();
  $('#sHistory').innerHTML = h.map((x, i) => {
    const prev = h[i + 1], d = prev ? x.total - prev.total : 0;
    return `<tr><td>${x.date}</td><td>${money(x.total)} ${d ? `<span class="small ${d > 0 ? 'up' : 'down'}">${d > 0 ? '+' : '−'}${money(Math.abs(d))}</span>` : ''}</td></tr>`;
  }).join('') || '<tr><td class="mute">Tap “Refresh all prices” to start tracking value over time.</td></tr>';
}

$('#btnRefresh').onclick = async () => {
  const btn = $('#btnRefresh'); btn.disabled = true;
  const ids = [...new Set(state.cards.map(e => e.id))];
  const fresh = {};
  try {
    for (let i = 0; i < ids.length; i += 75) {
      btn.textContent = `Updating ${Math.min(i + 75, ids.length)}/${ids.length}…`;
      const r = await sf('/cards/collection', {identifiers: ids.slice(i, i + 75).map(id => ({id}))});
      r.data.forEach(c => fresh[c.id] = slim(c).prices);
    }
    state.cards.forEach(e => { if (fresh[e.id]) { e.prevPrices = e.prices; e.prices = fresh[e.id]; } });
    state.updated = Date.now();
    const date = new Date().toISOString().slice(0, 10), t = Math.round(total() * 100) / 100;
    const last = state.history[state.history.length - 1];
    if (last?.date === date) last.total = t; else state.history.push({date, total: t});
    save();
  } catch (e) { alert('Price refresh failed: ' + e.message); }
  btn.disabled = false; btn.textContent = '↻ Refresh all prices';
  renderStats();
};

/* ---------- export / import ---------- */
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], {type}));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const csvCell = v => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v;
$('#btnCsv').onclick = () => {
  const head = ['Name', 'Set', 'Set Code', 'Collector Number', 'Finish', 'Condition', 'Quantity', 'Binder', 'Price Each (USD)', 'Total (USD)', 'Scryfall ID'];
  const rows = state.cards.map(e => [e.name, e.set_name, e.set.toUpperCase(), e.cn, e.finish, e.condition, e.qty, e.binder, unitPrice(e).toFixed(2), (unitPrice(e) * e.qty).toFixed(2), e.id]);
  download(`deckvault-${new Date().toISOString().slice(0, 10)}.csv`, [head, ...rows].map(r => r.map(csvCell).join(',')).join('\n'), 'text/csv');
};
$('#btnJson').onclick = () => download(`deckvault-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(state), 'application/json');
$('#importFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.cards)) throw new Error('Not a Deckvault backup');
    const have = new Set(state.cards.map(c => c.uid));
    const incoming = data.cards.filter(c => !have.has(c.uid));
    state.cards.push(...incoming);
    if (!state.history.length && data.history) state.history = data.history;
    save(); renderStats();
    alert(`Imported ${incoming.length} entries.`);
  } catch (err) { alert('Import failed: ' + err.message); }
};

renderHeader();
