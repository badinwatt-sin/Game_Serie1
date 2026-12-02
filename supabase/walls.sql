-- บอร์ดโพสต์อิท + จำกัดห้องที่เปิดพร้อมกันไม่เกิน 5 ห้อง
-- รันหลัง rooms.sql

create table if not exists public.gs_notes (
  id uuid primary key default gen_random_uuid(),
  room text not null check (char_length(room) = 5),
  wall int not null,                       -- ลำดับบอร์ดในห้อง (ตรงกับ state.wall.id ของ gs_rooms)
  pid text not null check (char_length(pid) <= 40),
  name text not null check (char_length(name) <= 24),
  avatar text check (char_length(avatar) <= 16),
  color text not null check (char_length(color) <= 9),
  body text not null check (char_length(body) between 1 and 200),
  hidden boolean not null default false,   -- ผู้สอนซ่อนโพสต์อิทที่ไม่เหมาะสม
  created_at timestamptz not null default now()
);
create index if not exists gs_notes_room on public.gs_notes (room, wall);
alter table public.gs_notes enable row level security;
create policy "gs notes read" on public.gs_notes for select to anon using (true);
grant select on public.gs_notes to anon;

-- ผู้เล่นแปะโพสต์อิท: คืน 'ok' | 'closed' (บอร์ดปิดหรือหมดเวลา) | 'limit' (ครบ 5 ใบ) | 'noroom'
-- เซิร์ฟเวอร์เป็นผู้ตรวจเวลา ผู้เล่นจึงแปะหลังหมดเวลาไม่ได้ แม้แก้นาฬิกาเครื่อง
create or replace function public.gs_note_add(room_code text, note jsonb) returns text
language plpgsql security definer set search_path = '' as $$
declare w jsonb; wid int; me text := note->>'pid';
begin
  select r.state->'wall' into w from public.gs_rooms r where r.code = room_code and not r.archived;
  if w is null or jsonb_typeof(w) <> 'object' then return 'closed'; end if;
  if w->>'phase' = 'closed' then return 'closed'; end if;
  if w->>'phase' = 'open' and (w->>'endAt')::bigint < public.gs_now() then return 'closed'; end if;   -- phase 'paused' = หยุดเวลา ยังแปะได้
  if not exists (select 1 from public.gs_players x where x.room = room_code and x.pid = me and x.active) then return 'noroom'; end if;
  wid := (w->>'id')::int;
  if (select count(*) from public.gs_notes n where n.room = room_code and n.wall = wid and n.pid = me) >= 5 then return 'limit'; end if;
  insert into public.gs_notes (room, wall, pid, name, avatar, color, body)
  values (room_code, wid, me, note->>'name', note->>'avatar', note->>'color', btrim(note->>'body'));
  return 'ok';
end $$;

create or replace function public.gs_note_hide(p text, note_id uuid, is_hidden boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.gs_admin_check(p) then raise exception 'unauthorized' using errcode = '42501'; end if;
  update public.gs_notes set hidden = is_hidden where id = note_id;
end $$;

-- สร้าง/บันทึกห้อง: เปิดพร้อมกันได้ไม่เกิน 5 ห้อง
create or replace function public.gs_room_save(p text, room jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.gs_admin_check(p) then raise exception 'unauthorized' using errcode = '42501'; end if;
  if not exists (select 1 from public.gs_rooms r where r.code = room->>'code')
     and (select count(*) from public.gs_rooms r where not r.archived) >= 5 then
    raise exception 'room_limit';
  end if;
  insert into public.gs_rooms (code, name, teams, state, archived)
  values (room->>'code', room->>'name', coalesce((room->>'teams')::smallint, 0), coalesce(room->'state', '{}'::jsonb), coalesce((room->>'archived')::boolean, false))
  on conflict (code) do update set name = excluded.name, state = excluded.state, archived = excluded.archived;
end $$;

grant execute on function public.gs_note_add(text, jsonb), public.gs_note_hide(text, uuid, boolean) to anon;
