// บอร์ดโพสต์อิท: ผู้สอนตั้งหัวข้อ + เวลา → ผู้เล่นพิมพ์แล้ว "แปะ" → ขึ้นบอร์ดสด → ส่งออกเก็บไว้อ่านซ้ำ
// สถานะบอร์ดอยู่ใน room.state.wall = { id, q, phase: 'open' | 'paused' | 'closed', endAt (ms เซิร์ฟเวอร์), left (ms ตอนหยุดเวลา) }
import { $, $$, esc, state, save, sfx, toast, pick, myScores } from './core.js';
import * as sync from './sync.js';

export const NOTE_COLORS = ['#ffe066', '#ffa8a8', '#a5d8ff', '#b2f2bb', '#ffc078', '#d0bfff'];
export const NOTE_MAX = 5, NOTE_POINTS = 50, NOTE_LEN = 140;
const PRESETS = ['สิ่งที่จะนำไปใช้ทันทีหลังจบวันนี้', 'คำถามที่ยังค้างอยู่ในใจ', 'ความคาดหวังต่อการอบรมวันนี้', 'สิ่งที่ทีมเราทำได้ดี และสิ่งที่อยากปรับ'];

// ---------- เวลา ----------
const mmss = ms => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
// kind: 'open' กำลังนับ | 'paused' หยุดเวลา (ยังแปะได้) | 'over' หมดเวลา | 'closed' ผู้สอนปิดรับ
export function wallClock(w) {
  if (!w) return { kind: 'none', left: 0, accepting: false, label: '' };
  if (w.phase === 'closed') return { kind: 'closed', left: 0, accepting: false, label: 'ปิดรับแล้ว' };
  if (w.phase === 'paused') return { kind: 'paused', left: w.left || 0, accepting: true, label: `หยุดเวลา · เหลือ ${mmss(w.left || 0)}` };
  const left = w.endAt - sync.now();
  return left > 0 ? { kind: 'open', left, accepting: true, label: `เหลือ ${mmss(left)}` } : { kind: 'over', left: 0, accepting: false, label: 'หมดเวลา' };
}

// คำสั่งของผู้สอน — แก้ H.state แล้วบันทึก
export const wallOps = H => {
  const S = H.state, put = () => sync.saveRoom(H);
  return {
    open(q, min) {
      const id = (S.wseq || 0) + 1; S.wseq = id;
      S.walls = [...(S.walls || []), { id, q }];
      S.wall = { id, q, phase: 'open', endAt: Math.round(sync.now()) + min * 60000 }; return put();
    },
    pause() { const w = S.wall; S.wall = { ...w, phase: 'paused', left: Math.max(0, w.endAt - sync.now()) }; return put(); },
    resume() { const w = S.wall; S.wall = { ...w, phase: 'open', endAt: Math.round(sync.now()) + (w.left || 0) }; return put(); },
    // เพิ่มเวลา: ถ้าหมดเวลาหรือปิดไปแล้ว จะเปิดรับใหม่และเริ่มนับจากตอนนี้
    add(min) {
      const w = S.wall, ms = min * 60000;
      S.wall = w.phase === 'paused' ? { ...w, left: (w.left || 0) + ms }
        : { ...w, phase: 'open', endAt: Math.round(Math.max(w.phase === 'open' ? w.endAt : 0, sync.now())) + ms };
      return put();
    },
    close() { S.wall = { ...S.wall, phase: 'closed' }; return put(); },
    clear() { S.wall = null; return put(); }
  };
};

// ---------- แสดงผล ----------
const tilt = id => { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) | 0; return ((h % 7) - 3) * 0.7; };   // เอียงเล็กน้อย คงที่ต่อใบ
export const noteHTML = (n, opt = {}) => `<div class="note ${n.pid === state.pid ? 'mine' : ''}" data-id="${esc(n.id)}" style="--c:${esc(n.color)};--tilt:${tilt(n.id)}deg">
  <p>${esc(n.body)}</p><small>${esc(n.avatar || '')} ${esc(n.name)}</small>${opt.admin ? `<button class="note-x" data-hide="${esc(n.id)}" aria-label="ซ่อนโพสต์อิทของ ${esc(n.name)}">ซ่อน</button>` : ''}</div>`;

// เพิ่มเฉพาะใบใหม่ (ใบเดิมไม่กระพริบ) คืนจำนวนใบที่เพิ่ม
export function patchNotes(box, notes, opt) {
  const have = new Set($$('.note', box).map(el => el.dataset.id)), keep = new Set(notes.map(n => String(n.id)));
  let added = 0;
  for (const n of notes) if (!have.has(String(n.id))) { box.insertAdjacentHTML('beforeend', noteHTML(n, opt)); box.lastElementChild.classList.add('pop'); added++; }
  $$('.note', box).forEach(el => keep.has(el.dataset.id) || el.remove());
  return added;
}

// ---------- ส่งออก ----------
const fileName = (title, ext) => `postit-${title.replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').slice(0, 40) || 'board'}.${ext}`;
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
// ตัดบรรทัดภาษาไทยตามคำ (ไม่มีเว้นวรรคให้ตัด)
function wrap(ctx, text, maxW) {
  const words = 'Segmenter' in Intl ? [...new Intl.Segmenter('th', { granularity: 'word' }).segment(text)].map(x => x.segment) : text.split(/(\s+)/);
  const lines = []; let line = '';
  for (const w of words) {
    if (w === '\n') { lines.push(line); line = ''; continue; }
    if (ctx.measureText(line + w).width > maxW && line.trim()) { lines.push(line.trimEnd()); line = w.trimStart(); } else line += w;
    while (ctx.measureText(line).width > maxW) { let k = line.length - 1; while (k > 1 && ctx.measureText(line.slice(0, k)).width > maxW) k--; lines.push(line.slice(0, k)); line = line.slice(k); }
  }
  if (line.trim()) lines.push(line.trimEnd());
  return lines;
}
// วาดทั้งบอร์ดเป็นรูป PNG (วาดเองบน canvas ไม่ใช้ไลบรารี)
export async function exportPNG(title, sub, notes) {
  if (!notes.length) return toast('ยังไม่มีโพสต์อิทให้บันทึก');
  await document.fonts?.ready;
  const font = getComputedStyle(document.body).fontFamily, COLS = notes.length > 6 ? 4 : notes.length > 2 ? 3 : 2;
  const NW = 380, GAP = 28, PAD = 56, W = PAD * 2 + COLS * NW + (COLS - 1) * GAP;
  const cv = document.createElement('canvas'), ctx = cv.getContext('2d');
  const measure = n => { ctx.font = `500 30px ${font}`; const lines = wrap(ctx, n.body, NW - 48); return { n, lines, h: 48 + lines.length * 42 + 56 }; };
  ctx.font = `800 54px ${font}`;
  const head = wrap(ctx, title, W - PAD * 2), top = PAD + head.length * 66 + 58;
  const cols = Array.from({ length: COLS }, () => ({ y: top, items: [] }));
  for (const m of notes.map(measure)) { const c = cols.reduce((a, b) => (b.y < a.y ? b : a)); c.items.push({ ...m, y: c.y }); c.y += m.h + GAP; }
  cv.width = W; cv.height = Math.max(...cols.map(c => c.y)) + PAD;
  ctx.fillStyle = '#2d1e9e'; ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.textBaseline = 'top'; ctx.fillStyle = '#fff'; ctx.font = `800 54px ${font}`;
  head.forEach((l, i) => ctx.fillText(l, PAD, PAD + i * 66));
  ctx.font = `400 26px ${font}`; ctx.fillStyle = 'rgba(255,255,255,.8)'; ctx.fillText(sub, PAD, PAD + head.length * 66 + 6);
  cols.forEach((c, ci) => c.items.forEach(({ n, lines, h, y }) => {
    const x = PAD + ci * (NW + GAP);
    ctx.fillStyle = 'rgba(0,0,0,.28)'; ctx.beginPath(); ctx.roundRect(x, y + 8, NW, h, 18); ctx.fill();
    ctx.fillStyle = n.color; ctx.beginPath(); ctx.roundRect(x, y, NW, h, 18); ctx.fill();
    ctx.fillStyle = '#17124a'; ctx.font = `500 30px ${font}`;
    lines.forEach((l, i) => ctx.fillText(l, x + 24, y + 26 + i * 42));
    ctx.font = `400 22px ${font}`; ctx.fillStyle = 'rgba(23,18,74,.7)'; ctx.fillText(`${n.avatar || ''} ${n.name}`, x + 24, y + h - 44);
  }));
  const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
  const file = new File([blob], fileName(title, 'png'), { type: 'image/png' });
  // มือถือ: เปิดแผ่นแชร์ให้บันทึกลงรูปภาพได้เลย / คอมพิวเตอร์: ดาวน์โหลดไฟล์
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  download(blob, file.name); toast('บันทึกรูปบอร์ดแล้ว');
}
const asText = (title, notes) => `${title}\n\n${notes.map(n => `• ${n.body} — ${n.name}`).join('\n')}`;
export async function copyText(title, notes) {
  if (!notes.length) return toast('ยังไม่มีโพสต์อิทให้คัดลอก');
  try { await navigator.clipboard.writeText(asText(title, notes)); toast(`คัดลอก ${notes.length} ใบแล้ว วางในโน้ตหรือแชตได้เลย`); }
  catch { download(new Blob([asText(title, notes)], { type: 'text/plain;charset=utf-8' }), fileName(title, 'txt')); }
}
export function exportCSV(title, notes) {
  const cell = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['ชื่อ', 'ข้อความ', 'เวลา'], ...notes.map(n => [n.name, n.body, new Date(n.created_at).toLocaleString('th-TH')])];
  download(new Blob(['﻿' + rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }), fileName(title, 'csv'));   // BOM ให้ Excel อ่านภาษาไทยถูก
}
const exportBar = admin => `<div class="row-btns"><button type="button" class="btn ghost sm" data-x="png">บันทึกเป็นรูป</button><button type="button" class="btn ghost sm" data-x="copy">คัดลอกข้อความ</button>${admin ? '<button type="button" class="btn ghost sm" data-x="csv">ดาวน์โหลด Excel (CSV)</button>' : ''}</div>`;
const bindExport = (root, title, sub, getNotes) => root.addEventListener('click', e => {
  const x = e.target.closest('[data-x]')?.dataset.x; if (!x) return;
  ({ png: () => exportPNG(title(), sub(), getNotes()), copy: () => copyText(title(), getNotes()), csv: () => exportCSV(title(), getNotes()) })[x]();
});

// ---------- ผู้เล่น: การ์ดบอร์ดบนเวที ----------
export function mountPlayerWall(box, onChange = () => {}) {
  const code = state.room.code;
  let w = null, built = null, notes = [], color = pick(NOTE_COLORS), stop = false;
  const mine = () => notes.filter(n => n.pid === state.pid).length;
  const tickClock = () => {
    if (!w || !$('#wk', box)) return;
    const c = wallClock(w), k = $('#wk', box);
    k.textContent = c.label; k.dataset.kind = c.kind;
    const full = mine() >= NOTE_MAX;
    $('#nf', box).hidden = !c.accepting || full;
    $('#nst', box).textContent = c.accepting ? (full ? `คุณแปะครบ ${NOTE_MAX} ใบแล้ว` : `แปะได้อีก ${NOTE_MAX - mine()} ใบ`) : c.kind === 'over' ? 'หมดเวลาแล้ว รอผู้สอนเพิ่มเวลาหรือสรุปผล' : 'ผู้สอนปิดรับแล้ว อ่านของเพื่อนและบันทึกเก็บไว้ได้';
  };
  const load = async () => {
    if (!w) return;
    const id = w.id, r = await sync.listNotes(code, id);
    if (stop || !r.ok || w?.id !== id) return;
    notes = r.data; patchNotes($('#nl', box), notes); $('#nn', box).textContent = notes.length; tickClock();
  };
  const build = () => {
    notes = []; built = w?.id ?? null;
    box.innerHTML = w ? `<article class="card wallc"><small class="kicker">บอร์ดโพสต์อิท</small><h2>${esc(w.q)}</h2>
      <div class="wk" id="wk" role="timer"></div>
      <form id="nf" class="stack">
        <textarea id="nb" class="inp" rows="3" maxlength="${NOTE_LEN}" placeholder="พิมพ์ความคิดของคุณ 1 เรื่องต่อ 1 ใบ" aria-label="ข้อความโพสต์อิท" required></textarea>
        <div class="nrow"><div class="swatches sm" role="radiogroup" aria-label="สีโพสต์อิท">${NOTE_COLORS.map(c => `<button type="button" role="radio" data-nc="${c}" aria-checked="${c === color}" style="--c:${c}" aria-label="สี ${c}"></button>`).join('')}</div>
          <button class="btn primary sm">แปะ</button></div>
      </form>
      <p class="err" id="ne" role="alert"></p><small id="nst"></small>
      <h3 class="wh">บนบอร์ด <b id="nn">0</b> ใบ</h3><div class="notes" id="nl"></div>${exportBar(false)}</article>` : '';
    if (!w) return;
    $('#nb', box).style.background = color;
    $('#nf', box).onsubmit = async e => {
      e.preventDefault();
      const body = $('#nb', box).value.trim(), btn = $('.btn', e.target), id = w.id; if (!body) return;
      btn.disabled = true;
      const res = await sync.addNote(code, { name: state.player.name, avatar: state.player.avatar, color, body });
      btn.disabled = false;
      if (res !== 'ok') return $('#ne', box).textContent = res === 'closed' ? 'หมดเวลาหรือผู้สอนปิดรับแล้ว' : res === 'limit' ? `แปะได้สูงสุด ${NOTE_MAX} ใบต่อคน` : 'แปะไม่สำเร็จ ลองใหม่อีกครั้ง';
      $('#ne', box).textContent = ''; $('#nb', box).value = ''; sfx.good();
      // แต้มการมีส่วนร่วม: ครั้งแรกที่แปะในแต่ละบอร์ด
      const done = ((state.walled ||= {})[code] ||= {});
      if (!done[id]) {
        done[id] = 1; const n = Object.keys(done).length;
        myScores().wall = { best: n * NOTE_POINTS, plays: n }; save(); sync.pushScores();
        toast(`แปะแล้ว +${NOTE_POINTS} แต้ม`); onChange();
      }
      load();
    };
  };
  box.addEventListener('click', e => {
    const c = e.target.closest('[data-nc]')?.dataset.nc; if (!c) return;
    color = c; $$('[data-nc]', box).forEach(b => b.setAttribute('aria-checked', b.dataset.nc === c)); $('#nb', box).style.background = c; sfx.tap();
  });
  bindExport(box, () => w?.q || '', () => `${state.room.name} · ${new Date().toLocaleDateString('th-TH')}`, () => notes);
  const a = setInterval(tickClock, 500), b = setInterval(load, 3000);
  return {
    set(wall) { const changed = (wall?.id ?? null) !== built; w = wall || null; if (changed) { build(); load(); } tickClock(); },
    stop() { stop = true; clearInterval(a); clearInterval(b); }
  };
}

// ---------- ผู้เล่น: เปิดบอร์ดเก่าอ่านซ้ำ ----------
export async function wallPage(box, id, rm) {
  const r0 = await sync.getRoom(rm.code), meta = (r0.data?.state?.walls || []).find(x => String(x.id) === String(id));
  if (!meta) { box.innerHTML = `<p class="hint">ไม่พบบอร์ดนี้</p>`; return; }
  const r = await sync.listNotes(rm.code, meta.id), notes = r.ok ? r.data : [];
  box.innerHTML = `<article class="card wallc"><small class="kicker">บอร์ดโพสต์อิท</small><h2>${esc(meta.q)}</h2>
    <h3 class="wh">ทั้งหมด ${notes.length} ใบ</h3><div class="notes">${notes.map(n => noteHTML(n)).join('') || '<small>ไม่มีโพสต์อิทในบอร์ดนี้</small>'}</div>${exportBar(false)}</article>`;
  bindExport(box, () => meta.q, () => `${rm.name} · ${new Date().toLocaleDateString('th-TH')}`, () => notes);
}

// ---------- ผู้สอน: แท็บโพสต์อิท ----------
export function mountHostWall(box, H, getPlayers) {
  const code = H.code;
  let built = '', notes = [], stop = false, mins = 5, view = null;
  const ops = () => wallOps(H);
  const act = async fn => { const r = await fn(); if (!r.ok) toast('สั่งงานไม่สำเร็จ ตรวจสอบการเชื่อมต่อ'); sfx.tap(); render(); };

  const build = () => {
    const w = view ? null : H.state.wall, past = (H.state.walls || []).filter(x => x.id !== w?.id).reverse();
    const history = past.length ? `<div class="card stack"><h2>บอร์ดที่ผ่านมา</h2>${past.map(x => `<button class="room-row" data-view="${x.id}"><span><b>${esc(x.q)}</b></span><i>เปิดดู</i></button>`).join('')}</div>` : '';
    if (view) {
      box.innerHTML = `<div class="card stack wallc"><button class="btn ghost sm" data-o="back">← กลับ</button><h2>${esc(view.q)}</h2>
        <h3 class="wh">ทั้งหมด <b id="nn">0</b> ใบ</h3><div class="notes" id="nl"></div>${exportBar(true)}</div>`;
    } else if (!w) {
      box.innerHTML = `<form class="card stack" id="wf"><h2>เปิดบอร์ดโพสต์อิท <small>ผู้เล่นพิมพ์แล้วแปะจากมือถือ ขึ้นจอ Live สด</small></h2>
        <div class="presets"><small>ตัวอย่าง:</small>${PRESETS.map((p, i) => `<button type="button" class="pill" data-pre="${i}">${p}</button>`).join('')}</div>
        <label class="lbl" for="wq">หัวข้อหรือคำถาม</label><input id="wq" class="inp" maxlength="120" placeholder="เช่น สิ่งที่จะนำไปใช้ทันทีหลังจบวันนี้" required>
        <span class="lbl" id="wml">เวลา</span><div class="seg" role="radiogroup" aria-labelledby="wml">${[3, 5, 7, 10].map(m => `<button type="button" role="radio" data-min="${m}" aria-checked="${m === mins}">${m} นาที</button>`).join('')}</div>
        <button class="btn primary">เปิดบอร์ด</button></form>${history}`;
    } else {
      box.innerHTML = `<div class="card stack wallc"><small class="kicker">บอร์ดโพสต์อิท</small><h2>${esc(w.q)}</h2>
        <div class="wk big" id="wk" role="timer"></div>
        <div class="row-btns wctl"><button class="btn primary" data-o="pause" id="wp"></button><button class="btn ghost" data-o="a7">+7 นาที</button><button class="btn ghost" data-o="a10">+10 นาที</button>
          <button class="btn ghost" data-o="close" id="wc">ปิดรับ</button><button class="btn danger" data-o="clear">เก็บบอร์ด</button></div>
        <p id="wwho"></p><div class="chips ro" id="wmiss"></div>
        <h3 class="wh">บนบอร์ด <b id="nn">0</b> ใบ</h3><div class="notes" id="nl"></div>${exportBar(true)}</div>${history}`;
    }
  };
  const live = () => {
    const w = H.state.wall;
    if (view || !w || !$('#wk', box)) return;
    const c = wallClock(w), k = $('#wk', box);
    k.textContent = c.label; k.dataset.kind = c.kind;
    const p = $('#wp', box);
    p.textContent = c.kind === 'paused' ? 'เดินเวลาต่อ' : 'หยุดเวลา'; p.hidden = c.kind === 'over' || c.kind === 'closed';
    $('#wc', box).hidden = c.kind === 'closed';
    $$('[data-o=a7],[data-o=a10]', box).forEach(b => { b.classList.toggle('primary', !c.accepting); b.classList.toggle('ghost', c.accepting); });   // หมดเวลา: ปุ่มเพิ่มเวลาเด่นขึ้น
    const players = getPlayers(), posted = new Set(notes.map(n => n.pid)), miss = players.filter(x => !posted.has(x.pid));
    $('#wwho', box).textContent = players.length ? `แปะแล้ว ${players.length - miss.length} จาก ${players.length} คน${miss.length ? ' · ยังไม่ได้แปะ:' : ' — ครบทุกคนแล้ว'}` : '';
    const mh = miss.slice(0, 40).map(x => `<span>${esc(x.avatar || '')} ${esc(x.name)}</span>`).join('');
    if ($('#wmiss', box)._h !== mh) { $('#wmiss', box)._h = mh; $('#wmiss', box).innerHTML = mh; }
  };
  const load = async () => {
    const id = view?.id ?? H.state.wall?.id; if (id == null) return;
    const r = await sync.listNotes(code, id);
    if (stop || !r.ok || (view?.id ?? H.state.wall?.id) !== id || !$('#nl', box)) return;
    notes = r.data; patchNotes($('#nl', box), notes, { admin: true }); $('#nn', box).textContent = notes.length; live();
  };
  function render() {
    const key = view ? `v${view.id}` : H.state.wall ? `w${H.state.wall.id}` : `f${(H.state.walls || []).length}`;
    if (key !== built) { built = key; notes = []; build(); load(); }
    live();
  }
  box.addEventListener('click', async e => {
    const t = e.target;
    const pre = t.closest('[data-pre]'); if (pre) { $('#wq', box).value = PRESETS[pre.dataset.pre]; return; }
    const m = t.closest('[data-min]'); if (m) { mins = +m.dataset.min; $$('[data-min]', box).forEach(b => b.setAttribute('aria-checked', b === m)); return; }
    const v = t.closest('[data-view]'); if (v) { view = (H.state.walls || []).find(x => String(x.id) === v.dataset.view); return render(); }
    const hide = t.closest('[data-hide]'); if (hide) { if (confirm('ซ่อนโพสต์อิทใบนี้จากทุกจอ?')) { await sync.hideNote(hide.dataset.hide, true); load(); } return; }
    const o = t.closest('[data-o]')?.dataset.o; if (!o) return;
    if (o === 'back') { view = null; return render(); }
    if (o === 'clear' && !confirm('เก็บบอร์ดนี้ออกจากจอ? โพสต์อิทยังเปิดดูย้อนหลังและส่งออกได้')) return;
    const x = ops(), paused = H.state.wall?.phase === 'paused';
    act({ pause: () => (paused ? x.resume() : x.pause()), a7: () => x.add(7), a10: () => x.add(10), close: x.close, clear: x.clear }[o]);
  });
  box.addEventListener('submit', e => { if (e.target.id !== 'wf') return; e.preventDefault(); const q = $('#wq', box).value.trim(); if (q) act(() => ops().open(q, mins)); });
  bindExport(box, () => (view || H.state.wall)?.q || '', () => `${H.name} · ${new Date().toLocaleDateString('th-TH')}`, () => notes);
  render();
  const a = setInterval(render, 500), b = setInterval(load, 3000);
  return () => { stop = true; clearInterval(a); clearInterval(b); };
}
