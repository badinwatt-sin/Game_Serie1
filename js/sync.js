// ชั้นเชื่อมต่อฐานข้อมูลกลาง (Supabase REST) — ห้อง, ผู้เล่น, คะแนน, โพล
// ถ้า config.js ว่าง: enabled = false และแอปจะทำงานเป็น "โหมดสาธิต" (เล่นเกมได้ ไม่มีห้อง)
import { state, myScores } from './core.js';

const cfg = window.GS_CONFIG || {};
const base = (cfg.supabaseUrl || '').replace(/\/+$/, '');
export const enabled = !!(base && cfg.supabaseKey);
const headers = { apikey: cfg.supabaseKey, Authorization: `Bearer ${cfg.supabaseKey}`, 'Content-Type': 'application/json' };
const q = encodeURIComponent;

const rest = async (path, opts = {}) => {
  if (!enabled) return { ok: false, status: 0, data: null };
  try {
    const res = await fetch(`${base}/rest/v1/${path}`, { ...opts, headers: { ...headers, ...opts.headers } });
    return { ok: res.ok, status: res.status, data: res.ok && !opts.method ? await res.json() : null };
  } catch { return { ok: false, status: 0, data: null }; }
};
const rpc = async (fn, body) => {
  if (!enabled) return { ok: false, status: 0, data: null };
  try {
    const res = await fetch(`${base}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(body) });
    const out = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data: res.ok ? out : null, error: res.ok ? null : out?.message || '' };
  } catch { return { ok: false, status: 0, data: null, error: '' }; }
};
const upsert = { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' } };

// ---------- เวลาเซิร์ฟเวอร์: ให้ทุกเครื่องนับถอยหลังตรงกัน แม้นาฬิกาเครื่องไม่ตรง ----------
let offset = 0;
export const now = () => Date.now() + offset;
export async function syncClock() {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now(), r = await rpc('gs_now', {}), t1 = Date.now();
    if (r.ok && typeof r.data === 'number' && t1 - t0 < best) { best = t1 - t0; offset = r.data - (t0 + t1) / 2; }
  }
}

// ---------- ห้อง ----------
// คืน { ok, data: room | null } — data เป็น null เมื่อไม่มีห้องนี้ (หรือถูกปิดแล้ว)
export async function getRoom(code) {
  const r = await rest(`gs_rooms?code=eq.${q(code)}&archived=is.false&select=code,name,teams,state`);
  return { ok: r.ok, data: r.ok ? r.data[0] || null : null };
}
export const listPlayers = code => rest(`gs_players?room=eq.${q(code)}&active=is.true&select=pid,name,avatar,color,style,team&order=joined_at.asc&limit=2000`);

// ---------- บอร์ดโพสต์อิท ----------
export const listNotes = (code, wall) => rest(`gs_notes?room=eq.${q(code)}&wall=eq.${q(wall)}&hidden=is.false&select=id,pid,name,avatar,color,body,created_at&order=created_at.asc&limit=2000`);
// คืน 'ok' | 'closed' | 'limit' | 'noroom' | 'error' — เซิร์ฟเวอร์เป็นผู้ตรวจเวลา
export async function addNote(code, note) {
  const r = await rpc('gs_note_add', { room_code: code, note: { ...note, pid: state.pid } });
  return r.ok ? r.data : 'error';
}
export const hideNote = (id, hidden) => rpc('gs_note_hide', { p: state.token, note_id: id, is_hidden: hidden });

// คืน 'ok' | 'taken' | 'noroom' | 'error'
export async function join(code, player) {
  const r = await rpc('gs_join', { room_code: code, player: { ...player, pid: state.pid } });
  return r.ok ? r.data : 'error';
}

// ---------- บัญชีผู้สอน (อีเมล + รหัสผ่าน ฐานข้อมูลเป็นผู้ตรวจ) ----------
// คืน { token, account } หรือ { error }
const authCall = async (fn, body) => { const r = await rpc(fn, body); return r.ok ? r.data : { error: r.status ? 'server' : 'network' }; };
export const signup = (email, password, name, invite) => authCall('gs_signup', { in_email: email, in_password: password, in_name: name, invite });
export const login = (email, password) => authCall('gs_login', { in_email: email, in_password: password });
export const me = () => rpc('gs_me', { p: state.token });
export const logout = () => rpc('gs_logout', { p: state.token });
export const changePassword = (oldPw, newPw) => rpc('gs_change_password', { p: state.token, old_password: oldPw, new_password: newPw });
export const accountsList = () => rpc('gs_accounts_list', { p: state.token });
export const resetPassword = email => rpc('gs_reset_password', { p: state.token, target_email: email });
// ห้องที่เปิดอยู่ของฉัน พร้อมจำนวนผู้เล่นและสถานะกิจกรรม
export const myRooms = () => rpc('gs_my_rooms', { p: state.token });

// ---------- งานของผู้สอน (แนบโทเคน ฐานข้อมูลตรวจว่าเป็นเจ้าของห้อง) ----------
export const saveRoom = room => rpc('gs_room_save', { p: state.token, room });
export const setPlayerActive = (code, pid, active) => rpc('gs_player_active', { p: state.token, room_code: code, player_id: pid, is_active: active });
// รอบการแข่ง: เตรียม (ผู้เล่นเห็นคำอธิบาย) → ปล่อย (เริ่มพร้อมกันใน 6 วินาที) → จบ (ประกาศผล) → ล้าง
export const roundOps = H => ({
  prepare: id => { const n = (H.state.seq || 0) + 1; H.state.seq = n; H.state.round = { n, game: id, phase: 'ready' }; return saveRoom(H); },
  release: () => { H.state.round = { ...H.state.round, phase: 'live', startAt: Math.round(now()) + 6000 }; return saveRoom(H); },
  finish: () => { H.state.round = { ...H.state.round, phase: 'done' }; return saveRoom(H); },
  clear: () => { H.state.round = null; return saveRoom(H); }
});
export const savePoll = poll => rpc('gs_poll_save', { p: state.token, poll });
export const setPollOpen = (id, open) => rpc('gs_poll_set_open', { p: state.token, poll_id: id, is_open: open });
export const deletePoll = id => rpc('gs_poll_delete', { p: state.token, poll_id: id });

// ---------- คะแนน ----------
// ส่งคะแนนดีที่สุดของทุกเกมในห้องปัจจุบัน (ส่งซ้ำได้: upsert ตาม room+pid+game)
export async function pushScores() {
  if (!enabled || !state.room || !state.player) return false;
  const rows = Object.entries(myScores()).filter(([k, s]) => s.best > 0 || /^\d+:/.test(k)).map(([game, s]) => ({
    room: state.room.code, pid: state.pid, name: state.player.name.slice(0, 24), avatar: state.player.avatar,
    team: state.player.team ?? null, game, score: s.best, done: s.done !== false, updated_at: new Date().toISOString()
  }));
  if (!rows.length) return true;
  return (await rest('gs_scores?on_conflict=room,pid,game', { ...upsert, body: JSON.stringify(rows) })).ok;
}

// ผู้เล่นทั้งห้องพร้อมคะแนนรวม เรียงจากมากไปน้อย → { players: [{..., total, games, round, rdone}], error }
// round / rdone = คะแนนและสถานะ "เล่นจบแล้ว" ของรอบ roundKey (null ถ้ายังไม่มีคะแนนในรอบนั้น)
export async function fetchRoom(code, roundKey = null) {
  const [pl, sc] = await Promise.all([listPlayers(code), rest(`gs_scores?room=eq.${q(code)}&select=pid,game,score,done&limit=20000`)]);
  if (!pl.ok || !sc.ok) return { players: [], error: 'เชื่อมต่อไม่ได้' };
  const map = new Map(pl.data.map(p => [p.pid, { ...p, total: 0, games: 0, round: null, rdone: false }]));
  for (const r of sc.data) {
    const p = map.get(r.pid); if (!p) continue;
    p.total += r.score; p.games++;
    if (r.game === roundKey) { p.round = r.score; p.rdone = r.done !== false; }
  }
  return { players: [...map.values()].sort((a, b) => b.total - a.total), error: null };
}

export function teamTotals(players, teamCount, bonus = []) {
  const t = Array.from({ length: teamCount }, (_, i) => ({ team: i, total: bonus[i] || 0, members: 0, bonus: bonus[i] || 0 }));
  for (const p of players) if (t[p.team]) { t[p.team].total += p.total; t[p.team].members++; }
  for (const x of t) x.avg = x.members ? x.total / x.members : 0;
  return t;
}

// ---------- โพล ----------
export const listPolls = room => rest(`gs_polls?room=eq.${q(room)}&select=id,q,type,options,open&order=created_at.asc`);
export const listVotes = room => rest(`gs_votes?room=eq.${q(room)}&select=poll_id,pid,answer&limit=20000`);
export const vote = (room, poll_id, answer) => rest('gs_votes?on_conflict=poll_id,pid', { ...upsert, body: JSON.stringify({ room, poll_id, pid: state.pid, answer: String(answer).slice(0, 80) }) });
