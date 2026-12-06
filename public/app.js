'use strict';

/* ============================================================
   Seating Planner — all data lives in this browser (localStorage)
   Units: everything on the paper is measured in inches.
   ============================================================ */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const uid = () => Math.random().toString(36).slice(2, 10);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r3 = v => Math.round(v * 1000) / 1000;

const STORE = 'seating-planner.v1';
const PAPERS = {
  letter: { w: 8.5, h: 11, name: 'Letter (8.5 × 11 in)' },
  legal: { w: 8.5, h: 14, name: 'Legal (8.5 × 14 in)' },
  tabloid: { w: 11, h: 17, name: 'Tabloid (11 × 17 in)' },
  a4: { w: 8.27, h: 11.69, name: 'A4 (210 × 297 mm)' },
  a3: { w: 11.69, h: 16.54, name: 'A3 (297 × 420 mm)' },
};
const MARGIN = 0.5;
const SNAP = 0.125;
const SEAT_R = 0.17;
const PX = 96; // screen px per inch at 100%
const SHEET_CLOSE = '<button class="sheet-x m-only" data-act="close-sheet" aria-label="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>';
const TYPE_NAMES = { round: 'Round table', rect: 'Table', row: 'Row of seats', seat: 'Single seat', area: 'Area', text: 'Text label' };
const COLORS = {
  ink: '#0f172a', ink2: '#475569', ink3: '#94a3b8',
  table: '#f0fdff', tableStroke: '#0891b2', gold: '#67e8f9',
  seat: '#ffffff', seatStroke: '#b6c2d1', seatFill: '#0891b2',
  area: '#f5fdff', areaStroke: '#67e8f9', areaInk: '#0e7490',
  sel: '#06b6d4', hit: '#67e8f9',
};

/* ---------------- State ---------------- */
function newChart(name) {
  return { id: uid(), name, title: name, subtitle: '', paper: 'letter', orient: 'landscape', items: [] };
}
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE));
    if (s && Array.isArray(s.charts) && s.charts.length) return migrate(s);
  } catch (e) { /* ignore */ }
  const c = newChart('Seating Chart');
  return { charts: [c], currentId: c.id };
}
let state = load();
let sel = null;
let zoom = 1;
let snapOn = true;
let search = '';
let undoStack = [], redoStack = [];
let saveTimer = null;

const chart = () => state.charts.find(c => c.id === state.currentId) || state.charts[0];
const findItem = id => chart().items.find(i => i.id === id);
function paperDims(c) {
  const p = PAPERS[c.paper] || PAPERS.letter;
  return c.orient === 'landscape' ? [p.h, p.w] : [p.w, p.h];
}

/* Saves go to localStorage immediately (instant, offline-safe) and to the
   server shortly after (so charts follow you to any device). */
let dirty = false, inflight = false, retryTimer = null;
function setStatus(text, kind) {
  const el = $('#saved');
  el.textContent = text;
  el.className = 'saved show ' + (kind || '');
}
function save() {
  try { localStorage.setItem(STORE, JSON.stringify(state)); } catch (e) { /* ignore */ }
  dirty = true;
  setStatus('Saving…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(pushToServer, 600);
}
async function pushToServer() {
  if (inflight) { clearTimeout(saveTimer); saveTimer = setTimeout(pushToServer, 300); return; }
  if (!dirty) return;
  inflight = true; dirty = false;
  clearTimeout(retryTimer);
  try {
    const res = await fetch('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(state), credentials: 'same-origin' });
    if (res.status === 401) { location.href = '/'; return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (!dirty) setStatus('All changes saved', 'ok');
  } catch (e) {
    dirty = true;
    setStatus('Offline — will retry', 'warn');
    retryTimer = setTimeout(pushToServer, 5000);
  } finally {
    inflight = false;
  }
}
window.addEventListener('beforeunload', e => {
  if (!dirty && !inflight) return;
  try { fetch('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(state), keepalive: true, credentials: 'same-origin' }); } catch (err) { /* ignore */ }
  e.preventDefault(); e.returnValue = '';
});
function migrate(s) {
  // Tables are rectangles: convert any older round tables.
  s.charts.forEach(c => c.items.forEach(it => { if (it.type === 'round') { it.type = 'rect'; it.ends = false; } normSides(it); }));
  return s;
}
function snapshot() {
  undoStack.push(JSON.stringify(state));
  if (undoStack.length > 200) undoStack.shift();
  redoStack = [];
  updateUndoButtons();
}
function restore(json) {
  state = JSON.parse(json);
  if (sel && !findItem(sel)) sel = null;
  save(); renderAll();
}
function undo() { if (!undoStack.length) return; redoStack.push(JSON.stringify(state)); restore(undoStack.pop()); }
function redo() { if (!redoStack.length) return; undoStack.push(JSON.stringify(state)); restore(redoStack.pop()); }
function updateUndoButtons() {
  $('#btn-undo').disabled = !undoStack.length;
  $('#btn-redo').disabled = !redoStack.length;
}
/* Mutate with one undo step */
function mutate(fn, { inspector = true } = {}) {
  snapshot(); fn(); save(); renderCanvas(); renderSidebar(); if (inspector) renderInspector();
}

/* ---------------- Geometry ---------------- */
function rot(x, y, deg) {
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  return [x * c - y * s, x * s + y * c];
}

function geom(it) {
  const n = (it.seats || []).length;
  const local = [];
  let shape = null, labelAt = [0, 0];
  switch (it.type) {
    case 'round': {
      const ring = Math.max(0.62, n * 0.44 / (2 * Math.PI));
      shape = { kind: 'circle', r: ring - 0.25 };
      for (let i = 0; i < n; i++) {
        const a = -Math.PI / 2 + i * 2 * Math.PI / n;
        local.push([Math.cos(a) * ring, Math.sin(a) * ring, Math.cos(a), Math.sin(a)]);
      }
      break;
    }
    case 'rect': {
      normSides(it);
      const { top: T, right: R, bottom: B, left: Lc } = it.sides;
      const L = Math.max(1.0, Math.max(T, B, 1) * 0.62), D = Math.max(0.6, Math.max(Lc, R) * 0.48);
      const offY = D / 2 + 0.24, offX = L / 2 + 0.24;
      shape = { kind: 'rect', w: L, h: D };
      for (let i = 0; i < T; i++) local.push([-L / 2 + (i + 0.5) * L / T, -offY, 0, -1]);
      for (let i = 0; i < R; i++) local.push([offX, -D / 2 + (i + 0.5) * D / R, 1, 0]);
      for (let i = B - 1; i >= 0; i--) local.push([-L / 2 + (i + 0.5) * L / B, offY, 0, 1]);
      for (let i = Lc - 1; i >= 0; i--) local.push([-offX, -D / 2 + (i + 0.5) * D / Lc, -1, 0]);
      break;
    }
    case 'row': {
      for (let i = 0; i < n; i++) local.push([(i - (n - 1) / 2) * 0.46, 0, 0, 1]);
      labelAt = [0, -0.36];
      break;
    }
    case 'seat': local.push([0, 0, 0, 1]); labelAt = null; break;
    case 'area': shape = { kind: 'rect', w: it.w, h: it.h }; break;
    default: break;
  }
  const seats = local.map(([lx, ly, nx, ny]) => {
    const [x, y] = rot(lx, ly, it.rot || 0);
    const [wx, wy] = rot(nx, ny, it.rot || 0);
    return { x: it.x + x, y: it.y + y, nx: wx, ny: wy };
  });
  const lbl = labelAt ? rot(labelAt[0], labelAt[1], it.rot || 0) : null;
  return { seats, shape, label: lbl ? [it.x + lbl[0], it.y + lbl[1]] : null };
}

/* ---------------- Seat model: tables keep seats per side ----------------
   it.seats is one flat list of names, ordered clockwise:
   top (left→right), right end (top→bottom), bottom (right→left), left end (bottom→top).
   it.sides holds how many of those seats are on each side.                      */
const SIDES = ['top', 'right', 'bottom', 'left'];
function normSides(it) {
  if (it.type !== 'rect') return;
  const n = it.seats.length;
  if (!it.sides) {
    const endN = it.ends ? Math.min(2, n) : 0, side = n - endN, top = Math.ceil(side / 2);
    it.sides = { top, right: endN >= 1 ? 1 : 0, bottom: side - top, left: endN >= 2 ? 1 : 0 };
  }
  delete it.ends;
  const sum = SIDES.reduce((a, k) => a + (it.sides[k] || 0), 0);
  if (sum !== n) { const top = Math.ceil(n / 2); it.sides = { top, right: 0, bottom: n - top, left: 0 }; }
}
function sideRanges(it) {
  let k = 0; const r = {};
  for (const nm of SIDES) { r[nm] = [k, k + it.sides[nm]]; k += it.sides[nm]; }
  return r;
}
function sideOfIndex(it, i) { const r = sideRanges(it); return SIDES.find(nm => i >= r[nm][0] && i < r[nm][1]); }
function removeSeatAt(it, i) {
  const nm = it.type === 'rect' ? sideOfIndex(it, i) : null;
  const name = it.seats.splice(i, 1)[0];
  if (nm) it.sides[nm]--;
  return name;
}
function insertSeat(it, side, k, name) {
  if (it.type === 'rect') {
    const r = sideRanges(it)[side];
    const idx = r[0] + clamp(k, 0, it.sides[side]);
    it.seats.splice(idx, 0, name); it.sides[side]++;
    return idx;
  }
  const idx = clamp(k, 0, it.seats.length);
  it.seats.splice(idx, 0, name);
  return idx;
}
function addSideSeat(it, side) { insertSeat(it, side, it.sides[side], ''); }
function removeSideSeat(it, side) {
  if (!it.sides[side]) return;
  const [a, b] = sideRanges(it)[side];
  let idx = b - 1;
  for (let j = b - 1; j >= a; j--) if (!(it.seats[j] || '').trim()) { idx = j; break; } // prefer an empty chair
  it.seats.splice(idx, 1); it.sides[side]--;
}
function growSide(it) {
  const s = it.sides;
  if (s.top > 0 && s.bottom === 0) return 'top';
  if (s.bottom > 0 && s.top === 0) return 'bottom';
  if (!s.top && !s.bottom) return (s.left || s.right) ? (s.left <= s.right ? 'left' : 'right') : 'top';
  return s.bottom < s.top ? 'bottom' : 'top';
}
function shrinkSide(it) {
  const c = ['top', 'bottom', 'right', 'left'].filter(n => it.sides[n] > 0);
  return c.length ? c.sort((a, b) => it.sides[b] - it.sides[a])[0] : null;
}
function resizeSeats(it, n) {
  if (it.type === 'rect') {
    n = clamp(n, 0, 40);
    while (it.seats.length < n) addSideSeat(it, growSide(it));
    while (it.seats.length > n) removeSideSeat(it, shrinkSide(it));
    return;
  }
  n = clamp(n, 1, 40);
  const s = it.seats.slice(0, n);
  while (s.length < n) s.push('');
  it.seats = s;
}
function applyPreset(it, preset) {
  const n = it.seats.length;
  if (preset === 'one') it.sides = { top: n, right: 0, bottom: 0, left: 0 };
  else if (preset === 'around' && n >= 4) { const r = n - 2, t = Math.ceil(r / 2); it.sides = { top: t, right: 1, bottom: r - t, left: 1 }; }
  else { const t = Math.ceil(n / 2); it.sides = { top: t, right: 0, bottom: n - t, left: 0 }; }
}
function currentPreset(it) {
  const s = it.sides;
  if (s.left || s.right) return 'around';
  if (!s.top || !s.bottom) return 'one';
  return 'both';
}

/* ---- Where would a dragged seat land? ---- */
function toLocal(it, x, y) { return rot(x - it.x, y - it.y, -(it.rot || 0)); }
function findSlot(c, p, src) {
  let best = null;
  for (const it of c.items) {
    if (it.type === 'rect') {
      const { w: L, h: D } = geom(it).shape;
      const [lx, ly] = toLocal(it, p.x, p.y);
      const ex = Math.abs(lx) - L / 2, ey = Math.abs(ly) - D / 2;
      const score = Math.max(ex, ey);
      if (score > 0.55 || (best && score >= best.score)) continue;
      const side = ey >= ex ? (ly < 0 ? 'top' : 'bottom') : (lx > 0 ? 'right' : 'left');
      const [a, b] = sideRanges(it)[side];
      const g = geom(it);
      let k = 0;
      for (let j = a; j < b; j++) {
        if (it.id === src.id && j === src.i) continue;
        const [sx, sy] = toLocal(it, g.seats[j].x, g.seats[j].y);
        if ((side === 'top' && sx < lx) || (side === 'bottom' && sx > lx) || (side === 'right' && sy < ly) || (side === 'left' && sy > ly)) k++;
      }
      best = { id: it.id, side, k, score };
    } else if (it.type === 'row') {
      if (it.id === src.id && it.seats.length === 1) continue;
      const n = it.seats.length, half = (n - 1) / 2 * 0.46;
      const [lx, ly] = toLocal(it, p.x, p.y);
      const score = Math.max(Math.abs(ly) - 0.12, Math.abs(lx) - half - 0.3);
      if (score > 0.4 || (best && score >= best.score)) continue;
      const g = geom(it);
      let k = 0;
      for (let j = 0; j < n; j++) {
        if (it.id === src.id && j === src.i) continue;
        if (toLocal(it, g.seats[j].x, g.seats[j].y)[0] < lx) k++;
      }
      best = { id: it.id, side: null, k, score };
    }
  }
  return best;
}
/* Move one seat (with its guest) to a slot, or let it stand alone at p. */
function applySeatMove(c, src, slot, p) {
  const s = c.items.find(x => x.id === src.id);
  const name = s.seats[src.i];
  if (!slot && s.type === 'seat') { s.x = snap(p.x); s.y = snap(p.y); keepOnPage(s); return { id: s.id, i: 0 }; }
  removeSeatAt(s, src.i);
  if (s.type === 'seat' || (s.type === 'row' && !s.seats.length)) c.items = c.items.filter(x => x !== s);
  const t = slot && c.items.find(x => x.id === slot.id);
  if (t) return { id: t.id, i: insertSeat(t, slot.side, slot.k, name) };
  const ns = { id: uid(), type: 'seat', x: snap(p.x), y: snap(p.y), rot: 0, seats: [name] };
  keepOnPage(ns); c.items.push(ns);
  return { id: ns.id, i: 0 };
}

function bbox(it) {
  const g = geom(it);
  const xs = [], ys = [];
  const push = (x, y, r = 0) => { xs.push(x - r, x + r); ys.push(y - r, y + r); };
  g.seats.forEach(s => push(s.x, s.y, SEAT_R));
  if (g.shape) {
    if (g.shape.kind === 'circle') push(it.x, it.y, g.shape.r);
    else {
      const { w, h } = g.shape;
      [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].forEach(([a, b]) => { const [x, y] = rot(a, b, it.rot || 0); push(it.x + x, it.y + y); });
    }
  }
  if (it.type === 'text') {
    const fs = (it.size || 18) / 72, w = Math.max(0.4, (it.text || '').length * fs * 0.55);
    push(it.x - w / 2, it.y - fs * 0.8); push(it.x + w / 2, it.y + fs * 0.3);
  }
  if (it.type === 'row' && g.label) push(g.label[0], g.label[1], 0.1);
  if (!xs.length) push(it.x, it.y, 0.3);
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
}

/* ---------------- SVG rendering ---------------- */
function initials(name) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}
function nameLines(name) {
  const t = name.trim();
  if (!t.includes(' ')) return [t];
  const i = t.indexOf(' ');
  return [t.slice(0, i), t.slice(i + 1)];
}

const SERIF = "'Playfair Display', Georgia, 'Times New Roman', serif";
const SANS = "Inter, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
const CHAIR = { d: 0.24, w: 0.3 }; // depth (toward table) × width

function seatLabelSVG(s, name) {
  const lines = nameLines(name);
  const d = CHAIR.d / 2 + 0.07;
  const x = s.x + s.nx * d, y = s.y + s.ny * d;
  const anchor = s.nx > 0.38 ? 'start' : s.nx < -0.38 ? 'end' : 'middle';
  const LH = 1.12;
  let first;
  if (s.ny > 0.38) first = 0.85;
  else if (s.ny < -0.38) first = -0.3 - (lines.length - 1) * LH;
  else first = 0.35 - (lines.length - 1) * LH / 2;
  const tspans = lines.map((l, i) => `<tspan x="${r3(x)}" dy="${i === 0 ? first : LH}em">${esc(l)}</tspan>`).join('');
  return `<text x="${r3(x)}" y="${r3(y)}" font-size="0.1" fill="${COLORS.ink}" text-anchor="${anchor}" font-weight="500" pointer-events="none">${tspans}</text>`;
}

function chairSVG(s, i, name, hit, lifted) {
  const ang = Math.atan2(s.ny, s.nx) * 180 / Math.PI;
  const { d, w } = CHAIR;
  const tf = `translate(${r3(s.x)} ${r3(s.y)}) rotate(${r3(ang)})`;
  const filled = !!name;
  let out = '';
  if (lifted) out += `<rect x="${-d / 2 - 0.08}" y="${-w / 2 - 0.08}" width="${d + 0.16}" height="${w + 0.16}" rx="0.12" transform="${tf}" fill="${COLORS.sel}" fill-opacity="0.18" stroke="${COLORS.sel}" stroke-width="0.016"/>`;
  if (hit) out += `<rect x="${-d / 2 - 0.07}" y="${-w / 2 - 0.07}" width="${d + 0.14}" height="${w + 0.14}" rx="0.11" transform="${tf}" fill="${COLORS.hit}" opacity="0.6"/>`;
  // seat cushion + backrest on the side away from the table
  out += `<g transform="${tf}" class="seat-c" data-seat="${i}">
    <rect x="${-d / 2 - 0.06}" y="${-w / 2 - 0.08}" width="${d + 0.12}" height="${w + 0.16}" fill="transparent"/>
    <rect class="cushion" x="${-d / 2}" y="${-w / 2}" width="${d}" height="${w}" rx="0.065" fill="${filled ? COLORS.seatFill : COLORS.seat}" stroke="${filled ? COLORS.seatFill : COLORS.seatStroke}" stroke-width="0.014"/>
    <rect x="${d / 2 - 0.05}" y="${-w / 2 + 0.03}" width="0.035" height="${w - 0.06}" rx="0.017" fill="${filled ? COLORS.gold : COLORS.seatStroke}" opacity="${filled ? 0.95 : 0.55}" pointer-events="none"/>
  </g>`;
  if (filled) out += `<text x="${r3(s.x - s.nx * 0.015)}" y="${r3(s.y - s.ny * 0.015)}" dy="0.36em" font-size="0.085" font-weight="600" letter-spacing="0.004" fill="#fff" text-anchor="middle" pointer-events="none">${esc(initials(name))}</text>`;
  return out;
}

function itemSVG(it, opts) {
  const g = geom(it);
  const out = [];
  const q = search.trim().toLowerCase();
  const tf = `translate(${r3(it.x)} ${r3(it.y)}) rotate(${it.rot || 0})`;
  if (it.type === 'area') {
    out.push(`<rect x="${r3(-it.w / 2)}" y="${r3(-it.h / 2)}" width="${r3(it.w)}" height="${r3(it.h)}" rx="0.06" transform="${tf}" fill="${COLORS.area}" stroke="${COLORS.areaStroke}" stroke-width="0.016" stroke-dasharray="0.07 0.045"/>`);
    if (it.label) out.push(`<text x="${r3(it.x)}" y="${r3(it.y)}" dy="0.36em" font-size="0.13" font-weight="600" letter-spacing="0.045" fill="${COLORS.areaInk}" text-anchor="middle">${esc(it.label.toUpperCase())}</text>`);
  } else if (g.shape && g.shape.kind === 'rect') {
    const { w, h } = g.shape, ins = 0.045;
    out.push(`<rect x="${r3(-w / 2)}" y="${r3(-h / 2)}" width="${r3(w)}" height="${r3(h)}" rx="0.07" transform="${tf}" fill="${COLORS.table}" stroke="${COLORS.tableStroke}" stroke-width="0.02"/>`);
    out.push(`<rect x="${r3(-w / 2 + ins)}" y="${r3(-h / 2 + ins)}" width="${r3(w - 2 * ins)}" height="${r3(h - 2 * ins)}" rx="0.04" transform="${tf}" fill="none" stroke="${COLORS.gold}" stroke-width="0.008" opacity="0.8"/>`);
  } else if (g.shape && g.shape.kind === 'circle') {
    out.push(`<circle cx="${r3(it.x)}" cy="${r3(it.y)}" r="${r3(g.shape.r)}" fill="${COLORS.table}" stroke="${COLORS.tableStroke}" stroke-width="0.02"/>`);
  }
  if (it.type === 'row' && !opts.print) {
    const half = (it.seats.length - 1) / 2 * 0.46 + 0.26;
    out.push(`<rect class="bench" x="${r3(-half)}" y="-0.22" width="${r3(half * 2)}" height="0.44" rx="0.13" transform="${tf}" fill="#f1f5f9" stroke="#dbe3ec" stroke-width="0.01"/>`);
  }
  g.seats.forEach((s, i) => {
    const name = (it.seats[i] || '').trim();
    const hit = !opts.print && q && name && name.toLowerCase().includes(q);
    out.push(chairSVG(s, i, name, hit, opts.hl && opts.hl.id === it.id && opts.hl.i === i));
    if (name) out.push(seatLabelSVG(s, name));
  });
  if ((it.type === 'rect' || it.type === 'round') && it.label) {
    const filled = it.seats.filter(x => (x || '').trim()).length;
    out.push(`<text x="${r3(it.x)}" y="${r3(it.y)}" dy="0.05em" font-family="${SERIF}" font-size="0.155" font-weight="600" fill="${COLORS.tableStroke}" text-anchor="middle">${esc(it.label)}</text>`);
    out.push(`<text x="${r3(it.x)}" y="${r3(it.y)}" dy="1.75em" font-size="0.068" font-weight="600" letter-spacing="0.012" fill="${COLORS.ink3}" text-anchor="middle">${opts.print ? `${it.seats.length} SEATS` : `${filled} / ${it.seats.length} SEATED`}</text>`);
  }
  if (it.type === 'row' && it.label && g.label) {
    out.push(`<text x="${r3(g.label[0])}" y="${r3(g.label[1])}" dy="0.36em" font-family="${SERIF}" font-size="0.13" font-weight="600" fill="${COLORS.tableStroke}" text-anchor="middle">${esc(it.label)}</text>`);
  }
  if (it.type === 'text') {
    const fs = (it.size || 18) / 72;
    out.push(`<text x="${r3(it.x)}" y="${r3(it.y)}" dy="0.35em" font-family="${SERIF}" font-size="${r3(fs)}" font-weight="${it.bold ? 700 : 500}" fill="${COLORS.ink}" text-anchor="middle" transform="rotate(${it.rot || 0} ${r3(it.x)} ${r3(it.y)})">${esc(it.text || 'Text')}</text>`);
  }
  let selBox = '';
  if (!opts.print && sel === it.id) {
    const b = bbox(it), p = 0.09, x1 = b.x1 - p, y1 = b.y1 - p, x2 = b.x2 + p, y2 = b.y2 + p, k = 0.05;
    selBox = `<rect x="${r3(x1)}" y="${r3(y1)}" width="${r3(x2 - x1)}" height="${r3(y2 - y1)}" rx="0.06" fill="${COLORS.sel}" fill-opacity="0.045" stroke="${COLORS.sel}" stroke-width="0.013" pointer-events="none"/>` +
      [[x1, y1], [x2, y1], [x1, y2], [x2, y2]].map(([x, y]) => `<rect x="${r3(x - k / 2)}" y="${r3(y - k / 2)}" width="${k}" height="${k}" rx="0.012" fill="#fff" stroke="${COLORS.sel}" stroke-width="0.012" pointer-events="none"/>`).join('');
  }
  const hitBox = !opts.print ? (() => { const b = bbox(it); return `<rect x="${r3(b.x1)}" y="${r3(b.y1)}" width="${r3(b.x2 - b.x1)}" height="${r3(b.y2 - b.y1)}" fill="transparent"/>`; })() : '';
  return `<g class="item" data-id="${it.id}">${selBox && it.type !== 'area' ? selBox : ''}${it.type === 'area' ? '' : hitBox}${out.join('')}${it.type === 'area' ? selBox : ''}</g>`;
}

function chartSVG(c, opts = {}) {
  const [W, H] = paperDims(c);
  const parts = [];
  if (!opts.print) {
    if (snapOn) {
      let dots = '';
      for (let x = 0.5; x < W; x += 0.5) for (let y = 0.5; y < H; y += 0.5) dots += `M${r3(x)} ${r3(y)}h0`;
      parts.push(`<path d="${dots}" stroke="#d5dae2" stroke-width="0.022" stroke-linecap="round" fill="none" pointer-events="none"/>`);
    }
    parts.push(`<rect x="${MARGIN}" y="${MARGIN}" width="${r3(W - 2 * MARGIN)}" height="${r3(H - 2 * MARGIN)}" fill="none" stroke="#dfe4ea" stroke-width="0.01" stroke-dasharray="0.04 0.05" pointer-events="none"/>`);
  }
  // header
  let y = MARGIN;
  if (c.title) {
    parts.push(`<text x="${r3(W / 2)}" y="${r3(y + 0.33)}" font-family="${SERIF}" font-size="0.36" font-weight="600" fill="${COLORS.ink}" text-anchor="middle">${esc(c.title)}</text>`);
    y += 0.45;
  }
  if (c.subtitle) {
    parts.push(`<text x="${r3(W / 2)}" y="${r3(y + 0.12)}" font-size="0.1" font-weight="600" letter-spacing="0.03" fill="${COLORS.ink2}" text-anchor="middle">${esc(c.subtitle.toUpperCase())}</text>`);
    y += 0.2;
  }
  if (c.title || c.subtitle) {
    const cy = y + 0.07, cx = W / 2;
    parts.push(`<path d="M${r3(cx - 0.75)} ${r3(cy)}H${r3(cx - 0.1)}M${r3(cx + 0.1)} ${r3(cy)}H${r3(cx + 0.75)}" stroke="${COLORS.gold}" stroke-width="0.012"/>`);
    parts.push(`<rect x="${r3(cx - 0.035)}" y="${r3(cy - 0.035)}" width="0.07" height="0.07" transform="rotate(45 ${r3(cx)} ${r3(cy)})" fill="${COLORS.gold}"/>`);
  }
  const items = [...c.items].sort((a, b) => (a.type === 'area' ? 0 : 1) - (b.type === 'area' ? 0 : 1));
  items.forEach(it => parts.push(itemSVG(it, opts)));
  const size = opts.print ? '' : `width="${r3(W * PX * zoom)}" height="${r3(H * PX * zoom)}"`;
  return `<svg xmlns="http://www.w3.org/2000/svg" class="paper" viewBox="0 0 ${W} ${H}" ${size} font-family="${SANS}"><rect width="${W}" height="${H}" fill="#fff"/>${parts.join('')}</svg>`;
}

/* ---------------- Render: canvas / sidebar / inspector ---------------- */
function renderCanvas() {
  $('#paper-wrap').innerHTML = seatPreview ? chartSVG(seatPreview.chart, { hl: seatPreview.hl }) : chartSVG(chart());
  $('#btn-zoom-fit').textContent = Math.round(zoom * 100) + '%';
  $('#empty').hidden = chart().items.length > 0;
  renderCtxBar();
  positionSeatPop();
}

function seatStats(c) {
  let seats = 0, filled = 0, tables = 0;
  c.items.forEach(it => {
    if (it.type === 'round' || it.type === 'rect') tables++;
    (it.seats || []).forEach(n => { seats++; if ((n || '').trim()) filled++; });
  });
  return { seats, filled, tables };
}

function renderSidebar() {
  $('#cur-chart-name').textContent = chart().name || 'Untitled';
  $('#chart-list').innerHTML = $('#chart-list-m').innerHTML = state.charts.map(c => {
    const st = seatStats(c);
    return `<li data-chart="${c.id}" class="${c.id === state.currentId ? 'active' : ''}">
      <svg viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="12" r="3"/></svg>
      <span class="nm">${esc(c.name || 'Untitled')}</span><span class="ct">${st.filled}/${st.seats}</span></li>`;
  }).join('');
}

function itemDisplayName(it) {
  if (it.type === 'text') return it.text || 'Text';
  return it.label || TYPE_NAMES[it.type];
}

function stepper(field, val, min, max) {
  return `<div class="stepper"><button data-step="${field}" data-d="-1" type="button">−</button><input class="num-in" data-field="${field}" type="number" min="${min}" max="${max}" value="${val}"><button data-step="${field}" data-d="1" type="button">+</button></div>`;
}

function renderInspector() {
  const el = $('#inspector');
  const it = sel && findItem(sel);
  if (!it) { el.innerHTML = chartInspector(); return; }
  const parts = [];
  if (it.type !== 'text') {
    parts.push(`<div class="field"><label>${it.type === 'area' ? 'Label' : 'Name / number'}</label><input class="inp" data-field="label" value="${esc(it.label || '')}" placeholder="${it.type === 'area' ? 'e.g. Stage, Dance floor' : 'e.g. Table 1'}"></div>`);
  } else {
    parts.push(`<div class="field"><label>Text</label><input class="inp" data-field="text" value="${esc(it.text || '')}"></div>`);
    parts.push(`<div class="row2"><div class="field"><label>Size (pt)</label>${stepper('size', it.size || 18, 6, 96)}</div><div class="field"><span class="lbl">&nbsp;</span><label class="check"><input type="checkbox" data-field="bold" ${it.bold ? 'checked' : ''}> Bold</label></div></div>`);
  }
  if (it.type === 'row') {
    parts.push(`<div class="field"><label>Number of seats</label>${stepper('count', it.seats.length, 1, 40)}</div>`);
  }
  if (it.type === 'rect') {
    const sd = side => `<div class="ss"><button data-side="${side}" data-d="-1" aria-label="Remove seat (${side})" ${it.sides[side] ? '' : 'disabled'}>−</button><span>${it.sides[side]}</span><button data-side="${side}" data-d="1" aria-label="Add seat (${side})">+</button></div>`;
    const pr = currentPreset(it);
    parts.push(`<div class="field"><span class="lbl">Seat layout</span>
      <div class="seg">${[['both', 'Both sides'], ['one', 'One side'], ['around', 'All around']].map(([k, l]) => `<button data-preset="${k}" class="${pr === k ? 'on' : ''}">${l}</button>`).join('')}</div>
      <div class="side-editor"><div class="se-top">${sd('top')}</div><div class="se-left">${sd('left')}</div><div class="se-table"><b>${it.seats.length}</b><span>seats</span></div><div class="se-right">${sd('right')}</div><div class="se-bottom">${sd('bottom')}</div></div>
      <p class="hint-sm">Tip: drag any chair to another table, a row, or anywhere on the page.</p></div>`);
  }
  if (it.type === 'area') {
    parts.push(`<div class="row2"><div class="field"><label>Width (in)</label><input class="inp" type="number" step="0.25" min="0.25" data-field="w" value="${it.w}"></div><div class="field"><label>Height (in)</label><input class="inp" type="number" step="0.25" min="0.25" data-field="h" value="${it.h}"></div></div>`);
  }
  if (it.type !== 'seat' && it.type !== 'round') {
    parts.push(`<div class="field"><label>Rotation</label><div class="range-row"><input type="range" min="0" max="345" step="15" data-field="rot" value="${it.rot || 0}"><span class="val">${it.rot || 0}°</span></div></div>`);
  }
  if (it.seats) {
    const filled = it.seats.filter(s => (s || '').trim()).length;
    parts.push('<hr class="divider">');
    parts.push(`<div class="field"><div class="lbl-row"><span class="lbl">Guests <span class="seat-count">· ${filled} of ${it.seats.length} seated</span></span><button class="link-btn" data-act="paste">Paste a list</button></div><div class="seat-list">${it.seats.map((n, i) => `
      <div class="seat-row ${(n || '').trim() ? 'filled' : ''}" data-row="${i}"><span class="num">${i + 1}</span><input class="inp" data-seat-name="${i}" value="${esc(n || '')}" placeholder="Guest name"></div>`).join('')}</div></div>`);
  }
  parts.push('<hr class="divider">');
  parts.push(`<div class="btn-row"><button class="btn sm" data-act="dup">Duplicate</button>${it.seats && it.seats.length > 1 ? '<button class="btn sm" data-act="clear-item">Clear names</button>' : ''}<button class="btn sm danger" data-act="del">Delete</button></div>`);

  el.innerHTML = `<div class="insp-head">${SHEET_CLOSE}<div class="kind">${TYPE_NAMES[it.type]}</div><h2>${esc(itemDisplayName(it))}</h2></div><div class="insp-body">${parts.join('')}</div>`;
}

function chartInspector() {
  const c = chart();
  const st = seatStats(c);
  const pct = st.seats ? Math.round(st.filled / st.seats * 100) : 0;
  const guests = [];
  c.items.forEach(it => (it.seats || []).forEach((n, i) => { if ((n || '').trim()) guests.push({ name: n.trim(), where: itemDisplayName(it), id: it.id, i }); }));
  guests.sort((a, b) => a.name.localeCompare(b.name));
  return `<div class="insp-head">${SHEET_CLOSE}<div class="kind">Chart settings</div><h2>${esc(c.name || 'Untitled')}</h2></div>
  <div class="insp-body">
    <div class="field"><label>Chart name</label><input class="inp" data-chart-field="name" value="${esc(c.name)}"></div>
    <div class="field"><label>Printed title</label><input class="inp" data-chart-field="title" value="${esc(c.title)}" placeholder="e.g. Smith–Jones Wedding"></div>
    <div class="field"><label>Subtitle</label><input class="inp" data-chart-field="subtitle" value="${esc(c.subtitle)}" placeholder="e.g. Saturday, June 14 · Grand Ballroom"></div>
    <div class="field"><label>Paper size</label><select class="inp" data-chart-field="paper">${Object.entries(PAPERS).map(([k, p]) => `<option value="${k}" ${c.paper === k ? 'selected' : ''}>${p.name}</option>`).join('')}</select></div>
    <div class="field"><span class="lbl">Orientation</span><div class="seg"><button data-orient="portrait" class="${c.orient === 'portrait' ? 'on' : ''}">Portrait</button><button data-orient="landscape" class="${c.orient === 'landscape' ? 'on' : ''}">Landscape</button></div></div>
    <hr class="divider">
    <div class="stats"><div class="stat"><b>${st.tables}</b><span>Tables</span></div><div class="stat"><b>${st.seats}</b><span>Seats</span></div><div class="stat"><b>${st.seats - st.filled}</b><span>Open</span></div></div>
    <div class="field"><span class="lbl">${st.filled} ${st.filled === 1 ? "guest" : "guests"} seated · ${pct}%</span><div class="meter"><i style="width:${pct}%"></i></div></div>
    ${guests.length ? `<div class="field"><span class="lbl">Guest list</span><div class="guest-list">${guests.map(g => `<div data-goto="${g.id}" data-i="${g.i}"><span>${esc(g.name)}</span><span>${esc(g.where)}</span></div>`).join('')}</div></div>`
      : `<p class="muted">No guests yet. Tap any seat on the chart to type a name, or select a table and use “Paste a list”.</p>`}
    <hr class="divider">
    <div class="btn-row"><button class="btn sm" data-act="dup-chart">Duplicate chart</button><button class="btn sm danger" data-act="del-chart">Delete chart</button></div>
  </div>`;
}

function renderAll() { renderCanvas(); renderSidebar(); renderInspector(); updateUndoButtons(); }

/* ---------------- Adding items ---------------- */
function nextTableNumber() {
  let max = 0;
  chart().items.forEach(it => { const m = /(\d+)\s*$/.exec(it.label || ''); if (m && (it.type === 'round' || it.type === 'rect')) max = Math.max(max, +m[1]); });
  return max + 1;
}
function freeSpot(it) {
  const [W, H] = paperDims(chart());
  const cx = W / 2, cy = H / 2 + 0.2;
  const others = chart().items.map(bbox);
  const overlaps = b => others.some(o => b.x1 < o.x2 && b.x2 > o.x1 && b.y1 < o.y2 && b.y2 > o.y1);
  const step = 0.25;
  for (let ring = 0; ring < 40; ring++) {
    for (let k = 0; k < Math.max(1, ring * 8); k++) {
      const a = (k / Math.max(1, ring * 8)) * Math.PI * 2;
      it.x = snap(cx + Math.cos(a) * ring * step); it.y = snap(cy + Math.sin(a) * ring * step);
      const b = bbox(it);
      if (b.x1 >= MARGIN && b.y1 >= MARGIN && b.x2 <= W - MARGIN && b.y2 <= H - MARGIN && !overlaps(b)) return;
    }
  }
  it.x = snap(cx); it.y = snap(cy);
}
function addItem(type, at) {
  const it = { id: uid(), type, x: 0, y: 0, rot: 0 };
  if (type === 'rect') { it.label = 'Table ' + nextTableNumber(); it.seats = Array(8).fill(''); it.sides = { top: 4, right: 0, bottom: 4, left: 0 }; }
  if (type === 'row') { it.label = ''; it.seats = Array(6).fill(''); }
  if (type === 'seat') { it.seats = ['']; }
  if (type === 'area') { it.label = 'Stage'; it.w = 3; it.h = 1.25; }
  if (type === 'text') { it.text = 'Label'; it.size = 18; it.bold = true; }
  if (at) { it.x = snap(at.x); it.y = snap(at.y); keepOnPage(it); } else freeSpot(it);
  mutate(() => { chart().items.push(it); sel = it.id; });
  if (isMobile()) closeSheet();
  scrollItemIntoView(it);
}
function keepOnPage(it) {
  const [W, H] = paperDims(chart()), b = bbox(it);
  if (b.x2 - b.x1 < W) { if (b.x1 < 0) it.x = r3(it.x - b.x1); else if (b.x2 > W) it.x = r3(it.x - (b.x2 - W)); }
  if (b.y2 - b.y1 < H) { if (b.y1 < 0) it.y = r3(it.y - b.y1); else if (b.y2 > H) it.y = r3(it.y - (b.y2 - H)); }
}
const snap = v => snapOn ? Math.round(v / SNAP) * SNAP : r3(v);

/* ---------------- Canvas interaction ---------------- */
let drag = null;
function svgPoint(e) {
  const svg = $('#paper-wrap svg');
  const pt = svg.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY;
  return pt.matrixTransform(svg.getScreenCTM().inverse());
}
$('#paper-wrap').addEventListener('pointerdown', e => {
  const g = e.target.closest('.item');
  if (!g) {
    if (e.target.closest('svg')) { closeSeatPop(); if (sel) { sel = null; renderCanvas(); renderInspector(); if (isMobile()) closeSheet(); } }
    return;
  }
  e.preventDefault();
  const id = g.dataset.id, it = findItem(id);
  const changed = sel !== id;
  sel = id;
  const p = svgPoint(e);
  const seatEl = e.target.closest('.seat-c');
  drag = { id, sx: p.x, sy: p.y, ox: it.x, oy: it.y, moved: false, pre: JSON.stringify(state), pointer: e.pointerId, seat: seatEl ? +seatEl.dataset.seat : null };
  if (seatPop && seatPop.id !== id) closeSeatPop();
  if (changed) { renderCanvas(); renderInspector(); }
  if (drag.seat !== null) highlightSeatRow(drag.seat, false);
});
let seatPreview = null; // { chart, hl:{id,i} } while a seat is being dragged
window.addEventListener('pointermove', e => {
  if (!drag) return;
  const it = findItem(drag.id); if (!it) return;
  const p = svgPoint(e);
  const dx = p.x - drag.sx, dy = p.y - drag.sy;
  if (!drag.moved && Math.hypot(dx, dy) < (drag.seat !== null ? 0.07 : 0.04)) return;
  if (!drag.moved) { drag.moved = true; closeSeatPop(); document.body.classList.add('dragging'); }
  if (drag.seat !== null) {
    // Dragging one seat: preview where it would land (snapped to a table side / row, or on its own)
    const src = { id: drag.id, i: drag.seat };
    const at = it.type === 'seat' ? { x: drag.ox + dx, y: drag.oy + dy } : p;
    const slot = findSlot(chart(), at, src);
    const c = JSON.parse(JSON.stringify(chart()));
    const hl = applySeatMove(c, src, slot, at);
    drag.drop = { slot, at };
    seatPreview = { chart: c, hl };
    renderCanvas();
    return;
  }
  if (!drag.pushed) { drag.pushed = true; undoStack.push(drag.pre); redoStack = []; updateUndoButtons(); }
  it.x = snap(drag.ox + dx); it.y = snap(drag.oy + dy);
  keepOnPage(it);
  renderCanvas();
});
window.addEventListener('pointerup', () => {
  if (!drag) return;
  const d = drag; drag = null;
  document.body.classList.remove('dragging');
  if (d.moved && d.seat !== null && d.drop) {
    seatPreview = null;
    undoStack.push(d.pre); redoStack = []; updateUndoButtons();
    const res = applySeatMove(chart(), { id: d.id, i: d.seat }, d.drop.slot, d.drop.at);
    sel = res.id;
    save(); renderAll();
    return;
  }
  seatPreview = null;
  if (d.moved) { save(); renderCanvas(); }
  else if (d.seat !== null) openSeatPop(d.id, d.seat);
});
window.addEventListener('pointercancel', () => { if (drag) { if (drag.pushed) save(); drag = null; seatPreview = null; document.body.classList.remove('dragging'); renderCanvas(); } });
$('#paper-wrap').addEventListener('dblclick', e => {
  const c = e.target.closest('.seat-c');
  const g = e.target.closest('.item');
  if (c) return;
  if (g) { const inp = $('#inspector [data-field="label"], #inspector [data-field="text"]'); if (inp) { inp.focus(); inp.select(); } }
});
function highlightSeatRow(i, focus) {
  const row = $(`#inspector [data-row="${i}"]`);
  if (!row) return;
  row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 900);
  if (focus) { const inp = row.querySelector('input'); inp.focus(); inp.select(); }
}

/* ---------------- Inspector events ---------------- */
const insp = $('#inspector');
let editSnap = false;
insp.addEventListener('focusin', e => { if (e.target.matches('input[type=text], input:not([type]), input[type=number]')) editSnap = false; });
function editOnce() { if (!editSnap) { snapshot(); editSnap = true; } }

insp.addEventListener('input', e => {
  const t = e.target;
  const it = sel && findItem(sel);
  if (t.dataset.chartField) {
    const f = t.dataset.chartField;
    if (f === 'paper') return; // handled on change
    editOnce(); chart()[f] = t.value; save(); renderCanvas(); renderSidebar();
    if (f === 'name') $('#inspector h2').textContent = t.value || 'Untitled';
    return;
  }
  if (!it) return;
  if (t.dataset.seatName !== undefined) {
    editOnce();
    const i = +t.dataset.seatName;
    it.seats[i] = t.value;
    t.closest('.seat-row').classList.toggle('filled', !!t.value.trim());
    const cnt = $('#inspector .seat-count');
    if (cnt) cnt.textContent = `· ${it.seats.filter(x => (x || '').trim()).length} of ${it.seats.length} seated`;
    save(); renderCanvas(); renderSidebar();
    return;
  }
  const f = t.dataset.field;
  if (!f) return;
  if (f === 'rot') {
    editOnce(); it.rot = +t.value; t.nextElementSibling.textContent = t.value + '°'; save(); renderCanvas(); return;
  }
  if (f === 'label' || f === 'text') {
    editOnce(); it[f] = t.value; $('#inspector h2').textContent = itemDisplayName(it); save(); renderCanvas(); return;
  }
  if (f === 'w' || f === 'h') {
    const v = parseFloat(t.value); if (!(v > 0)) return;
    editOnce(); it[f] = clamp(v, 0.25, 30); save(); renderCanvas(); return;
  }
  if (f === 'size') { const v = parseInt(t.value, 10); if (!(v > 0)) return; editOnce(); it.size = clamp(v, 6, 96); save(); renderCanvas(); return; }
  if (f === 'count') { const v = parseInt(t.value, 10); if (!(v >= 1)) return; editOnce(); setSeatCount(it, v, false); return; }
});
insp.addEventListener('change', e => {
  const t = e.target;
  if (t.dataset.chartField === 'paper') { mutate(() => { chart().paper = t.value; }); fitZoom(); return; }
  const it = sel && findItem(sel);
  if (!it) return;
  if (t.dataset.field === 'bold') mutate(() => { it.bold = t.checked; });
  if (t.dataset.field === 'count') renderInspector();
  editSnap = false;
});
insp.addEventListener('click', e => {
  const b = e.target.closest('button, [data-goto]');
  if (!b) return;
  const it = sel && findItem(sel);
  if (b.dataset.side) {
    const side = b.dataset.side;
    mutate(() => { +b.dataset.d > 0 ? addSideSeat(it, side) : removeSideSeat(it, side); });
    return;
  }
  if (b.dataset.preset) { mutate(() => applyPreset(it, b.dataset.preset)); return; }
  if (b.dataset.step) {
    const f = b.dataset.step, d = +b.dataset.d;
    if (f === 'count') { mutate(() => setSeatCount(it, it.seats.length + d, true)); }
    if (f === 'size') { mutate(() => { it.size = clamp((it.size || 18) + d * 2, 6, 96); }); }
    return;
  }
  if (b.dataset.orient) { mutate(() => { chart().orient = b.dataset.orient; }); fitZoom(); return; }
  if (b.dataset.goto) {
    sel = b.dataset.goto; renderCanvas(); renderInspector(); highlightSeatRow(+b.dataset.i, true); return;
  }
  switch (b.dataset.act) {
    case 'dup': duplicateSel(); break;
    case 'del': deleteSel(); break;
    case 'clear-item': mutate(() => { it.seats = it.seats.map(() => ''); }); toast(`Cleared names at ${itemDisplayName(it)}`, true); break;
    case 'paste': openPaste(); break;
    case 'close-sheet': closeSheet(); break;
    case 'dup-chart': {
      const c = JSON.parse(JSON.stringify(chart()));
      c.id = uid(); c.name = (c.name || 'Chart') + ' (copy)';
      c.items.forEach(i => { i.id = uid(); });
      mutate(() => { state.charts.push(c); state.currentId = c.id; sel = null; });
      fitZoom();
      break;
    }
    case 'del-chart': {
      if (state.charts.length === 1) { alert('You need at least one chart. Create another chart first, or clear this one.'); break; }
      const gone = chart().name;
      mutate(() => { const i = state.charts.indexOf(chart()); state.charts.splice(i, 1); state.currentId = state.charts[Math.max(0, i - 1)].id; sel = null; });
      closeSheet(); toast(`Deleted “${gone}”`, true);
      fitZoom();
      break;
    }
  }
});
function setSeatCount(it, n, rerenderInsp) {
  resizeSeats(it, n);
  save(); renderCanvas(); renderSidebar();
  if (rerenderInsp) renderInspector();
}
function duplicateSel() {
  const it = sel && findItem(sel); if (!it) return;
  const c = JSON.parse(JSON.stringify(it));
  c.id = uid(); c.x = snap(it.x + 0.5); c.y = snap(it.y + 0.5);
  if (c.seats) c.seats = c.seats.map(() => '');
  if ((c.type === 'round' || c.type === 'rect') && /\d+\s*$/.test(c.label || '')) c.label = c.label.replace(/\d+\s*$/, String(nextTableNumber()));
  mutate(() => { chart().items.push(c); sel = c.id; });
}
function deleteSel() {
  const it = sel && findItem(sel); if (!it) return;
  const name = itemDisplayName(it);
  closeSeatPop();
  mutate(() => { chart().items = chart().items.filter(i => i.id !== sel); sel = null; });
  if (isMobile()) closeSheet();
  toast(`Deleted ${name}`, true);
}

/* ---------------- Sidebar & toolbar ---------------- */
[$('#chart-list'), $('#chart-list-m')].forEach(l => l.addEventListener('click', e => {
  const li = e.target.closest('[data-chart]'); if (!li) return;
  closeModal('charts-modal'); closeSeatPop();
  if (state.currentId === li.dataset.chart) { sel = null; renderAll(); return; }
  state.currentId = li.dataset.chart; sel = null; save(); renderAll(); fitZoom();
}));
$$('[data-new-chart]').forEach(b => b.addEventListener('click', () => {
  closeModal('charts-modal');
  const c = newChart('Seating Chart ' + (state.charts.length + 1));
  mutate(() => { state.charts.push(c); state.currentId = c.id; sel = null; });
  fitZoom();
  openSheet();
  setTimeout(() => { const i = $('[data-chart-field="name"]'); if (i) { i.focus(); i.select(); } }, 50);
}));
$$('[data-add]').forEach(b => b.addEventListener('click', () => addItem(b.dataset.add)));
$$('[data-add-empty]').forEach(b => b.addEventListener('click', () => addItem(b.dataset.addEmpty)));
$('#btn-undo').addEventListener('click', undo);
$('#btn-redo').addEventListener('click', redo);
$('#btn-zoom-in').addEventListener('click', () => setZoom(zoom * 1.2));
$('#btn-zoom-out').addEventListener('click', () => setZoom(zoom / 1.2));
$('#btn-zoom-fit').addEventListener('click', fitZoom);
$('#btn-grid').addEventListener('click', () => { snapOn = !snapOn; $('#btn-grid').classList.toggle('on', snapOn); renderCanvas(); });
$('#btn-grid').classList.toggle('on', snapOn);
$('#search').addEventListener('input', e => { search = e.target.value; renderCanvas(); });
$('#search').addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  const q = search.trim().toLowerCase(); if (!q) return;
  for (const it of chart().items) {
    const i = (it.seats || []).findIndex(n => (n || '').toLowerCase().includes(q));
    if (i >= 0) { sel = it.id; renderCanvas(); renderInspector(); highlightSeatRow(i, false); return; }
  }
  for (const c of state.charts) {
    if (c.items.some(it => (it.seats || []).some(n => (n || '').toLowerCase().includes(q)))) { state.currentId = c.id; sel = null; renderAll(); return; }
  }
});

function setZoom(z) {
  const stage = $('#stage');
  const cx = (stage.scrollLeft + stage.clientWidth / 2) / stage.scrollWidth;
  const cy = (stage.scrollTop + stage.clientHeight / 2) / stage.scrollHeight;
  zoom = clamp(z, 0.15, 4);
  renderCanvas();
  stage.scrollLeft = cx * stage.scrollWidth - stage.clientWidth / 2;
  stage.scrollTop = cy * stage.scrollHeight - stage.clientHeight / 2;
}
function fitZoom() {
  const stage = $('#stage');
  const [W, H] = paperDims(chart());
  const pad = isMobile() ? 28 : 88;
  const z = Math.min((stage.clientWidth - pad) / (W * PX), (stage.clientHeight - pad) / (H * PX));
  zoom = clamp(Math.floor(z * 20) / 20, 0.15, 4);
  renderCanvas();
}
$('#stage').addEventListener('wheel', e => {
  if (!(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  setZoom(zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
}, { passive: false });
window.addEventListener('resize', () => { clearTimeout(window.__rz); window.__rz = setTimeout(fitZoom, 150); });

/* File menu */
const menu = $('#menu-more');
$('#btn-more').addEventListener('click', e => { e.stopPropagation(); menu.hidden = !menu.hidden; });
document.addEventListener('click', e => { if (!e.target.closest('.menu-wrap')) menu.hidden = true; });
menu.addEventListener('click', e => {
  const a = e.target.dataset.act; if (!a) return;
  menu.hidden = true;
  if (a === 'export') {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = `seating-charts-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  if (a === 'import') $('#import-file').click();
  if (a === 'chart-settings') { sel = null; closeSeatPop(); renderAll(); openSheet(); }
  if (a === 'logout') { pushToServer().finally(() => { location.href = '/logout'; }); }
  if (a === 'clear-names') {
    mutate(() => chart().items.forEach(it => { if (it.seats) it.seats = it.seats.map(() => ''); }));
    toast('Cleared all guest names', true);
  }
});
$('#import-file').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!data || !Array.isArray(data.charts) || !data.charts.length) throw new Error('bad');
    const replace = confirm('Replace your current charts with the imported ones?\n\nOK = replace · Cancel = add them alongside your current charts');
    mutate(() => {
      migrate(data);
      if (replace) state = data;
      else {
        data.charts.forEach(c => { c.id = uid(); state.charts.push(c); });
        state.currentId = state.charts[state.charts.length - 1].id;
      }
      sel = null;
    });
    fitZoom();
  } catch (err) { alert('That file could not be read as a seating chart backup.'); }
  e.target.value = '';
});

/* Keyboard */
document.addEventListener('keydown', e => {
  const inField = e.target.matches('input, textarea, select');
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'z' && !inField) { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && e.key.toLowerCase() === 'y' && !inField) { e.preventDefault(); redo(); return; }
  if (mod && e.key.toLowerCase() === 'p') { e.preventDefault(); openPrint(); return; }
  if (inField) { if (e.key === 'Escape') e.target.blur(); if (e.key === 'Enter' && e.target.dataset.seatName !== undefined) { const n = $(`#inspector [data-seat-name="${+e.target.dataset.seatName + 1}"]`); if (n) { n.focus(); n.select(); } else e.target.blur(); } return; }
  const openModal = $$('.modal-backdrop').find(m => !m.hidden);
  if (openModal) { if (e.key === 'Escape') closeModal(openModal.id); return; }
  if (e.key === '/' && !mod) { e.preventDefault(); $('#search').focus(); return; }
  const it = sel && findItem(sel);
  if (e.key === 'Escape') { closeSeatPop(); sel = null; renderCanvas(); renderInspector(); closeSheet(); return; }
  if (!it) return;
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSel(); return; }
  if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicateSel(); return; }
  if (e.key.toLowerCase() === 'r' && !mod && it.type !== 'round' && it.type !== 'seat') { mutate(() => { it.rot = ((it.rot || 0) + (e.shiftKey ? 345 : 15)) % 360; }); return; }
  const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  if (arrows[e.key]) {
    e.preventDefault();
    const d = e.shiftKey ? 0.5 : SNAP;
    mutate(() => { it.x = r3(it.x + arrows[e.key][0] * d); it.y = r3(it.y + arrows[e.key][1] * d); keepOnPage(it); }, { inspector: false });
  }
});

/* ---------------- Printing ---------------- */
function guestIndexHTML(c) {
  const guests = [];
  c.items.forEach(it => (it.seats || []).forEach(n => { if ((n || '').trim()) guests.push({ name: n.trim(), where: itemDisplayName(it) }); }));
  const lastKey = n => { const p = n.split(/\s+/); return (p.length > 1 ? p[p.length - 1] + ' ' + p.slice(0, -1).join(' ') : n).toLowerCase(); };
  guests.sort((a, b) => lastKey(a.name).localeCompare(lastKey(b.name)));
  let letter = '', rows = '';
  guests.forEach(g => {
    const L = lastKey(g.name)[0].toUpperCase();
    if (L !== letter) { letter = L; rows += `<div class="letter"><span>${esc(L)}</span></div>`; }
    rows += `<div><span>${esc(g.name)}</span><span>${esc(g.where)}</span></div>`;
  });
  return `<div class="gi"><h1>${esc(c.title || c.name)}</h1><p class="sub">Guest list${c.subtitle ? ' · ' + esc(c.subtitle) : ''} · ${guests.length} guests</p><hr class="rule"><div class="cols">${rows || '<p>No guests entered yet.</p>'}</div></div>`;
}
function buildPrint(which, withIndex) {
  const charts = which === 'all' ? state.charts : [chart()];
  let css = '@page { margin: 0; }', html = '';
  const seen = new Set();
  charts.forEach(c => {
    const [w, h] = paperDims(c);
    const pn = ('p' + w + 'x' + h).replace(/\./g, '_');
    if (!seen.has(pn)) { css += `@page ${pn} { size: ${w}in ${h}in; margin: 0; }`; seen.add(pn); }
    const style = `page:${pn};width:${w}in;height:${r3(h - 0.02)}in`;
    html += `<div class="print-page" style="${style}">${chartSVG(c, { print: true })}</div>`;
    if (withIndex) html += `<div class="print-page" style="${style}">${guestIndexHTML(c)}</div>`;
  });
  // Fallback page size for browsers without named pages
  const [fw, fh] = paperDims(charts[0]);
  css = `@page { size: ${fw}in ${fh}in; margin: 0; }` + css;
  $('#print-style').textContent = `@media print { ${css} }`;
  $('#print-root').innerHTML = html;
}
function openPrint() {
  $('#print-count').textContent = `(${state.charts.length})`;
  $('#print-modal').hidden = false;
  $('#print-go').focus();
}
function closePrint() { closeModal('print-modal'); }
$('#btn-print').addEventListener('click', openPrint);
$('#print-cancel').addEventListener('click', closePrint);
$('#print-go').addEventListener('click', () => {
  const which = $('input[name="print-which"]:checked').value;
  buildPrint(which, $('#print-index').checked);
  closePrint();
  setTimeout(() => window.print(), 50);
});
window.addEventListener('beforeprint', () => { if (!$('#print-root').innerHTML) buildPrint('current', false); });
window.addEventListener('afterprint', () => { $('#print-root').innerHTML = ''; });

/* ============================================================
   Modern UX layer: contextual toolbar, tap-to-name seats,
   toasts with undo, sheets/modals, drag-to-place, pinch zoom.
   ============================================================ */
const isMobile = () => matchMedia('(max-width: 820px)').matches;
const ICONS = {
  minus: '<svg viewBox="0 0 24 24"><path d="M5 12h14"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  rotate: '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>',
  list: '<svg viewBox="0 0 24 24"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/></svg>',
  sliders: '<svg viewBox="0 0 24 24"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
  chevL: '<svg viewBox="0 0 24 24"><path d="m15 6-6 6 6 6"/></svg>',
  chevR: '<svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="m5 12 5 5 9-10"/></svg>',
};

/* ---- Toasts ---- */
function toast(msg, withUndo) {
  const box = $('#toasts');
  const t = document.createElement('div');
  t.className = 'toast';
  t.innerHTML = `<span>${esc(msg)}</span>${withUndo ? '<button>Undo</button>' : ''}`;
  if (withUndo) t.querySelector('button').addEventListener('click', () => { undo(); t.remove(); });
  box.appendChild(t);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 250); }, 5000);
}

/* ---- Modals & mobile sheet ---- */
function openModal(id) { const m = $('#' + id); m.hidden = false; }
function closeModal(id) { const m = $('#' + id); if (m) m.hidden = true; }
$$('.modal-backdrop').forEach(m => m.addEventListener('click', e => {
  if (e.target === m || e.target.closest('[data-close]')) closeModal(m.id);
}));
$('#charts-modal').addEventListener('click', e => {
  if (e.target.closest('[data-act="chart-settings"]')) { closeModal('charts-modal'); sel = null; closeSeatPop(); renderAll(); openSheet(); }
});
function openSheet() { if (isMobile()) document.body.classList.add('sheet-open'); }
function closeSheet() { document.body.classList.remove('sheet-open'); }
$('#sheet-backdrop').addEventListener('click', closeSheet);
$('#btn-charts').addEventListener('click', () => openModal('charts-modal'));

/* ---- Contextual toolbar above the selected item ---- */
function renderCtxBar() {
  const bar = $('#ctx-bar');
  const it = sel && findItem(sel);
  if (!it || drag?.moved) { bar.hidden = true; return; }
  const b = [];
  if (['rect', 'row'].includes(it.type)) {
    b.push(`<div class="cb-step"><button data-ctx="minus" title="Remove a seat" aria-label="Remove a seat">${ICONS.minus}</button><span><b>${it.seats.length}</b> seats</span><button data-ctx="plus" title="Add a seat" aria-label="Add a seat">${ICONS.plus}</button></div><i class="cb-sep"></i>`);
    b.push(`<button data-ctx="names" title="Add names from a list">${ICONS.list}<span class="cb-lbl">Names</span></button>`);
  }
  if (!['seat', 'round'].includes(it.type)) b.push(`<button data-ctx="rotate" title="Rotate (R)" aria-label="Rotate">${ICONS.rotate}</button>`);
  b.push(`<button data-ctx="dup" title="Duplicate (Ctrl+D)" aria-label="Duplicate">${ICONS.copy}</button>`);
  b.push(`<button data-ctx="details" class="m-only" title="Details" aria-label="Details">${ICONS.sliders}</button>`);
  b.push(`<i class="cb-sep"></i><button data-ctx="del" class="danger" title="Delete (Del)" aria-label="Delete">${ICONS.trash}</button>`);
  bar.innerHTML = b.join('');
  bar.hidden = false;
  placeCtxBar();
}
function placeCtxBar() {
  const bar = $('#ctx-bar');
  if (bar.hidden || !sel) return;
  const g = $(`#paper-wrap .item[data-id="${sel}"]`);
  if (!g) { bar.hidden = true; return; }
  const r = g.getBoundingClientRect(), st = $('#stage').getBoundingClientRect();
  const bw = bar.offsetWidth, bh = bar.offsetHeight;
  if (!bw) return; // currently hidden by CSS; re-placed when shown
  let x = r.left + r.width / 2 - bw / 2;
  let y = r.top - bh - 12;
  if (y < st.top + 8) y = r.bottom + 12;
  x = clamp(x, st.left + 8, st.right - bw - 8);
  y = clamp(y, st.top + 8, st.bottom - bh - 8);
  const offscreen = r.bottom < st.top || r.top > st.bottom || r.right < st.left || r.left > st.right;
  bar.style.visibility = offscreen ? 'hidden' : '';
  bar.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}
$('#ctx-bar').addEventListener('click', e => {
  const btn = e.target.closest('[data-ctx]'); if (!btn) return;
  const it = sel && findItem(sel); if (!it) return;
  switch (btn.dataset.ctx) {
    case 'minus': mutate(() => setSeatCount(it, it.seats.length - 1, false)); break;
    case 'plus': mutate(() => setSeatCount(it, it.seats.length + 1, false)); break;
    case 'names': openPaste(); break;
    case 'rotate': mutate(() => { it.rot = ((it.rot || 0) + 15) % 360; }); break;
    case 'dup': duplicateSel(); break;
    case 'del': deleteSel(); break;
    case 'details': openSheet(); break;
  }
});

/* ---- Tap a seat to type a name, right on the chart ---- */
let seatPop = null; // { id, i, snapped }
function openSeatPop(id, i) {
  const it = findItem(id); if (!it || !it.seats || i < 0 || i >= it.seats.length) return;
  seatPop = { id, i, snapped: seatPop && seatPop.id === id ? seatPop.snapped : false };
  const pop = $('#seat-pop');
  pop.innerHTML = `
    <div class="sp-head"><span class="sp-where">${esc(itemDisplayName(it))}</span><span class="sp-seat">Seat ${i + 1} of ${it.seats.length}</span><button class="sp-x" data-sp="close" aria-label="Close">${ICONS.x}</button></div>
    <div class="sp-field"><input id="sp-input" class="inp" value="${esc(it.seats[i] || '')}" placeholder="Guest name" autocomplete="off" autocapitalize="words" enterkeyhint="next"><button class="sp-clear" data-sp="clear" aria-label="Clear name" ${it.seats[i] ? '' : 'hidden'}>${ICONS.x}</button></div>
    <div class="sp-foot"><button class="btn sm" data-sp="prev" ${i === 0 ? 'disabled' : ''}>${ICONS.chevL}Prev</button><button class="btn sm" data-sp="next" ${i === it.seats.length - 1 ? 'disabled' : ''}>Next${ICONS.chevR}</button><button class="btn sm primary" data-sp="close">${ICONS.check}Done</button></div>`;
  pop.hidden = false;
  document.body.classList.add('seat-editing');
  positionSeatPop();
  const inp = $('#sp-input');
  inp.focus({ preventScroll: true }); inp.select();
}
function closeSeatPop() {
  if (!seatPop) return;
  seatPop = null;
  $('#seat-pop').hidden = true;
  document.body.classList.remove('seat-editing');
  requestAnimationFrame(placeCtxBar);
  $$('#paper-wrap .seat-c.editing').forEach(el => el.classList.remove('editing'));
}
function positionSeatPop() {
  if (!seatPop) return;
  const pop = $('#seat-pop');
  const el = $(`#paper-wrap .item[data-id="${seatPop.id}"] .seat-c[data-seat="${seatPop.i}"]`);
  if (!el) { closeSeatPop(); return; }
  el.classList.add('editing');
  if (isMobile()) { pop.style.transform = ''; return; }
  const r = el.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let x = r.left + r.width / 2 - pw / 2, y = r.bottom + 14;
  if (y + ph > innerHeight - 12) y = r.top - ph - 14;
  x = clamp(x, 12, innerWidth - pw - 12); y = clamp(y, 70, innerHeight - ph - 12);
  pop.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}
function setSeatName(value) {
  const it = seatPop && findItem(seatPop.id); if (!it) return;
  if (!seatPop.snapped) { snapshot(); seatPop.snapped = true; }
  it.seats[seatPop.i] = value;
  const row = $(`#inspector [data-row="${seatPop.i}"]`);
  if (row) { row.querySelector('input').value = value; row.classList.toggle('filled', !!value.trim()); }
  const cnt = $('#inspector .seat-count');
  if (cnt) cnt.textContent = `· ${it.seats.filter(x => (x || '').trim()).length} of ${it.seats.length} seated`;
  $('#seat-pop .sp-clear').hidden = !value;
  save(); renderCanvas(); renderSidebar();
}
$('#seat-pop').addEventListener('input', e => { if (e.target.id === 'sp-input') setSeatName(e.target.value); });
$('#seat-pop').addEventListener('keydown', e => {
  if (e.target.id !== 'sp-input' || !seatPop) return;
  const it = findItem(seatPop.id);
  if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    const n = seatPop.i + (e.shiftKey ? -1 : 1);
    if (n >= 0 && n < it.seats.length) openSeatPop(seatPop.id, n); else closeSeatPop();
  }
  if (e.key === 'Escape') { e.stopPropagation(); closeSeatPop(); }
});
$('#seat-pop').addEventListener('click', e => {
  const b = e.target.closest('[data-sp]'); if (!b || !seatPop) return;
  const a = b.dataset.sp;
  if (a === 'close') closeSeatPop();
  if (a === 'prev') openSeatPop(seatPop.id, seatPop.i - 1);
  if (a === 'next') openSeatPop(seatPop.id, seatPop.i + 1);
  if (a === 'clear') { setSeatName(''); $('#sp-input').value = ''; $('#sp-input').focus(); }
});

/* ---- Paste a list of names ---- */
function openPaste() {
  const it = sel && findItem(sel); if (!it || !it.seats) return;
  $('#paste-title').textContent = `Add guests to ${itemDisplayName(it)}`;
  $('#paste-text').value = it.seats.filter(n => (n || '').trim()).join('\n');
  openModal('paste-modal');
  setTimeout(() => $('#paste-text').focus(), 30);
}
$('#paste-go').addEventListener('click', () => {
  const it = sel && findItem(sel); if (!it) return;
  const names = $('#paste-text').value.split(/[\n,;]+/).map(n => n.trim()).filter(Boolean);
  const max = it.type === 'seat' ? 1 : 40;
  mutate(() => {
    resizeSeats(it, clamp(Math.max(it.seats.length, names.length), 1, max));
    it.seats = it.seats.map((_, k) => names[k] || '');
  });
  closeModal('paste-modal');
  toast(`${Math.min(names.length, max)} ${names.length === 1 ? 'guest' : 'guests'} added to ${itemDisplayName(it)}`, true);
});

/* ---- Drag items from the sidebar onto the page ---- */
$$('.palette [data-add]').forEach(b => b.addEventListener('dragstart', e => {
  e.dataTransfer.setData('text/x-seating', b.dataset.add);
  e.dataTransfer.effectAllowed = 'copy';
}));
const stageEl = $('#stage');
stageEl.addEventListener('dragover', e => {
  if (![...e.dataTransfer.types].includes('text/x-seating')) return;
  e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; stageEl.classList.add('drop-ok');
});
stageEl.addEventListener('dragleave', e => { if (e.target === stageEl) stageEl.classList.remove('drop-ok'); });
stageEl.addEventListener('drop', e => {
  const type = e.dataTransfer.getData('text/x-seating'); stageEl.classList.remove('drop-ok');
  if (!type) return;
  e.preventDefault();
  addItem(type, svgPoint(e));
});

/* ---- Touch: drag items without scrolling, pinch to zoom ---- */
let pinch = null, pinchRaf = 0;
const tdist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
stageEl.addEventListener('touchstart', e => {
  if (e.touches.length === 2) {
    e.preventDefault();
    if (drag) { if (drag.moved) save(); drag = null; document.body.classList.remove('dragging'); }
    pinch = { d: tdist(e.touches), z: zoom };
  } else if (e.target.closest && e.target.closest('#paper-wrap .item')) {
    e.preventDefault(); // keep the page still while dragging a table
  }
}, { passive: false });
stageEl.addEventListener('touchmove', e => {
  if (!pinch || e.touches.length !== 2) return;
  e.preventDefault();
  const z = pinch.z * tdist(e.touches) / pinch.d;
  cancelAnimationFrame(pinchRaf);
  pinchRaf = requestAnimationFrame(() => setZoom(z));
}, { passive: false });
stageEl.addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; });

/* ---- Keep floating UI attached while scrolling/resizing ---- */
stageEl.addEventListener('scroll', () => { placeCtxBar(); positionSeatPop(); }, { passive: true });
window.addEventListener('resize', () => { placeCtxBar(); positionSeatPop(); if (!isMobile()) closeSheet(); });
function scrollItemIntoView(it) {
  requestAnimationFrame(() => {
    const g = $(`#paper-wrap .item[data-id="${it.id}"]`); if (!g) return;
    const r = g.getBoundingClientRect(), st = stageEl.getBoundingClientRect();
    if (r.top < st.top || r.bottom > st.bottom || r.left < st.left || r.right > st.right) {
      stageEl.scrollBy({ left: r.left + r.width / 2 - (st.left + st.width / 2), top: r.top + r.height / 2 - (st.top + st.height / 2), behavior: 'smooth' });
    }
  });
}
$('#m-zoom-in').addEventListener('click', () => setZoom(zoom * 1.25));
$('#m-zoom-out').addEventListener('click', () => setZoom(zoom / 1.25));
$('#m-zoom-fit').addEventListener('click', fitZoom);
// Selecting something on a phone should not hide it behind the sheet
document.addEventListener('click', e => { if (!e.target.closest('.menu-wrap')) $('#menu-more').hidden = true; });


/* ---------------- Boot ---------------- */
function starterLayout() {
  const c = chart();
  c.title = 'Seating Chart';
  const [W] = paperDims(c);
  c.items.push({ id: uid(), type: 'area', x: W / 2, y: 1.75, rot: 0, label: 'Head Table Area', w: 4.5, h: 0.6 });
  [[W / 2 - 3, 3.9], [W / 2, 3.9], [W / 2 + 3, 3.9], [W / 2 - 1.5, 6.3], [W / 2 + 1.5, 6.3]].forEach(([x, y], i) => {
    c.items.push({ id: uid(), type: 'rect', x, y, rot: 0, label: 'Table ' + (i + 1), seats: Array(8).fill(''), sides: { top: 4, right: 0, bottom: 4, left: 0 } });
  });
}
async function boot() {
  const hadLocal = !!localStorage.getItem(STORE);
  renderAll();
  requestAnimationFrame(fitZoom);
  setStatus('Loading…');
  try {
    const res = await fetch('/api/state', { credentials: 'same-origin', cache: 'no-store' });
    if (res.status === 401) { location.href = '/'; return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (data.state && Array.isArray(data.state.charts) && data.state.charts.length) {
      state = migrate(data.state);
      if (!state.charts.some(c => c.id === state.currentId)) state.currentId = state.charts[0].id;
      try { localStorage.setItem(STORE, JSON.stringify(state)); } catch (e) { /* ignore */ }
      sel = null; undoStack = []; redoStack = [];
      renderAll(); fitZoom();
      setStatus('All changes saved', 'ok');
    } else {
      // Nothing on the server yet: upload what this browser has (or a starter layout).
      if (!hadLocal) { starterLayout(); renderAll(); }
      save();
    }
  } catch (e) {
    setStatus('Offline — changes kept on this device', 'warn');
    if (!hadLocal) { starterLayout(); renderAll(); }
  }
}
boot();
