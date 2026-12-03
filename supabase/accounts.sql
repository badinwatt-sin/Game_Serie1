-- บัญชีผู้สอน (สมัครด้วยอีเมล) + เซสชัน + ความเป็นเจ้าของห้อง — รันหลัง walls.sql
-- ไม่ใช้ Supabase Auth เพราะโปรเจกต์นี้ใช้ร่วมกับแอปอื่น และอีเมลมาตรฐานของ Supabase ส่งถึงผู้ใช้ทั่วไปไม่ได้
-- การสมัครต้องใช้ "รหัสองค์กร" (เก็บแบบเข้ารหัสในตาราง gs_admin) เพื่อไม่ให้คนนอกสมัครเข้ามาใช้ฐานข้อมูลได้
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.gs_accounts (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email) and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(email) <= 120),
  name text not null check (char_length(name) between 1 and 40),
  pass_hash text not null,
  role text not null default 'trainer' check (role in ('owner', 'trainer')),   -- owner = ผู้ดูแลระบบ (บัญชีแรกที่สมัคร)
  created_at timestamptz not null default now()
);
create table if not exists public.gs_sessions (
  token_hash text primary key,                          -- เก็บเฉพาะ hash ของโทเคน
  account uuid not null references public.gs_accounts (id) on delete cascade,
  expires_at timestamptz not null default now() + interval '30 days'
);
alter table public.gs_accounts enable row level security;   -- ไม่มี policy = key สาธารณะอ่านตรงไม่ได้
alter table public.gs_sessions enable row level security;
revoke all on public.gs_accounts, public.gs_sessions from anon, authenticated;

alter table public.gs_rooms add column if not exists owner uuid references public.gs_accounts (id) on delete set null;

-- ---------- ภายใน ----------
create or replace function public.gs_session_account(p text) returns uuid
language sql stable security definer set search_path = '' as $$
  select s.account from public.gs_sessions s
  where s.token_hash = encode(extensions.digest(coalesce(p, ''), 'sha256'), 'hex') and s.expires_at > now()
$$;
create or replace function public.gs_new_session(acct uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare t text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  delete from public.gs_sessions where expires_at < now();
  insert into public.gs_sessions (token_hash, account) values (encode(extensions.digest(t, 'sha256'), 'hex'), acct);
  return t;
end $$;
-- ผู้สอนเป็นเจ้าของห้องนี้ไหม (ผู้ดูแลระบบเข้าได้ทุกห้อง)
create or replace function public.gs_owns(p text, room_code text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.gs_accounts a join public.gs_rooms r on r.code = room_code
    where a.id = public.gs_session_account(p) and (r.owner = a.id or a.role = 'owner'))
$$;
create or replace function public.gs_account_json(acct uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', a.id, 'email', a.email, 'name', a.name, 'role', a.role) from public.gs_accounts a where a.id = acct
$$;

-- ---------- สมัคร / เข้าสู่ระบบ ----------
-- คืน { token, account } หรือ { error: 'invite' | 'email' | 'weak' | 'name' | 'taken' }
create or replace function public.gs_signup(in_email text, in_password text, in_name text, invite text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare e text := lower(btrim(coalesce(in_email, ''))); n text := btrim(coalesce(in_name, '')); acct uuid; is_first boolean;
begin
  if not exists (select 1 from public.gs_admin a where a.pass_hash = extensions.crypt(coalesce(invite, ''), a.pass_hash)) then
    perform pg_sleep(0.5); return jsonb_build_object('error', 'invite');
  end if;
  if e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or char_length(e) > 120 then return jsonb_build_object('error', 'email'); end if;
  if char_length(coalesce(in_password, '')) < 8 then return jsonb_build_object('error', 'weak'); end if;
  if char_length(n) not between 1 and 40 then return jsonb_build_object('error', 'name'); end if;
  if exists (select 1 from public.gs_accounts a where a.email = e) then return jsonb_build_object('error', 'taken'); end if;
  perform pg_advisory_xact_lock(hashtext('gs:accounts'));
  is_first := not exists (select 1 from public.gs_accounts);
  insert into public.gs_accounts (email, name, pass_hash, role)
  values (e, n, extensions.crypt(in_password, extensions.gen_salt('bf', 10)), case when is_first then 'owner' else 'trainer' end)
  returning id into acct;
  if is_first then update public.gs_rooms set owner = acct where owner is null; end if;   -- ห้องที่สร้างไว้ก่อนมีระบบบัญชี
  return jsonb_build_object('token', public.gs_new_session(acct), 'account', public.gs_account_json(acct));
end $$;

create or replace function public.gs_login(in_email text, in_password text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare acct uuid;
begin
  select a.id into acct from public.gs_accounts a
  where a.email = lower(btrim(coalesce(in_email, ''))) and a.pass_hash = extensions.crypt(coalesce(in_password, ''), a.pass_hash);
  if acct is null then perform pg_sleep(0.6); return jsonb_build_object('error', 'login'); end if;   -- หน่วงการเดารหัส
  return jsonb_build_object('token', public.gs_new_session(acct), 'account', public.gs_account_json(acct));
end $$;

create or replace function public.gs_me(p text) returns jsonb
language sql stable security definer set search_path = '' as $$ select public.gs_account_json(public.gs_session_account(p)) $$;

create or replace function public.gs_logout(p text) returns void
language sql security definer set search_path = '' as $$
  delete from public.gs_sessions where token_hash = encode(extensions.digest(coalesce(p, ''), 'sha256'), 'hex')
$$;

-- ---------- ผู้ดูแลระบบ: รายชื่อผู้สอน และตั้งรหัสผ่านชั่วคราวให้คนที่ลืมรหัส ----------
create or replace function public.gs_accounts_list(p text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.gs_accounts a where a.id = public.gs_session_account(p) and a.role = 'owner') then
    raise exception 'unauthorized' using errcode = '42501';
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object('email', a.email, 'name', a.name, 'role', a.role, 'created_at', a.created_at,
    'rooms', (select count(*) from public.gs_rooms r where r.owner = a.id and not r.archived)) order by a.created_at) from public.gs_accounts a), '[]');
end $$;

create or replace function public.gs_reset_password(p text, target_email text) returns text
language plpgsql security definer set search_path = '' as $$
declare tmp text := substr(encode(extensions.gen_random_bytes(9), 'base64'), 1, 10); acct uuid;
begin
  if not exists (select 1 from public.gs_accounts a where a.id = public.gs_session_account(p) and a.role = 'owner') then
    raise exception 'unauthorized' using errcode = '42501';
  end if;
  update public.gs_accounts set pass_hash = extensions.crypt(tmp, extensions.gen_salt('bf', 10))
  where email = lower(btrim(target_email)) returning id into acct;
  if acct is null then raise exception 'no_account'; end if;
  delete from public.gs_sessions where account = acct;   -- เตะทุกเครื่องที่ล็อกอินค้างไว้
  return tmp;
end $$;

create or replace function public.gs_change_password(p text, old_password text, new_password text) returns text
language plpgsql security definer set search_path = '' as $$
declare acct uuid := public.gs_session_account(p);
begin
  if acct is null then raise exception 'unauthorized' using errcode = '42501'; end if;
  if char_length(coalesce(new_password, '')) < 8 then return 'weak'; end if;
  if not exists (select 1 from public.gs_accounts a where a.id = acct and a.pass_hash = extensions.crypt(coalesce(old_password, ''), a.pass_hash)) then
    perform pg_sleep(0.5); return 'wrong';
  end if;
  update public.gs_accounts set pass_hash = extensions.crypt(new_password, extensions.gen_salt('bf', 10)) where id = acct;
  return 'ok';
end $$;

-- ---------- ห้องของฉัน ----------
-- ห้องที่เปิดอยู่ของผู้สอนคนนี้ พร้อมจำนวนผู้เล่นและสถานะกิจกรรม (ผู้ดูแลระบบเห็นทุกห้อง)
create or replace function public.gs_my_rooms(p text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare acct uuid := public.gs_session_account(p); is_owner boolean;
begin
  if acct is null then raise exception 'unauthorized' using errcode = '42501'; end if;
  select a.role = 'owner' into is_owner from public.gs_accounts a where a.id = acct;
  return coalesce((select jsonb_agg(jsonb_build_object('code', r.code, 'name', r.name, 'teams', r.teams, 'state', r.state, 'created_at', r.created_at,
      'mine', r.owner = acct, 'owner_name', (select o.name from public.gs_accounts o where o.id = r.owner),
      'players', (select count(*) from public.gs_players x where x.room = r.code and x.active),
      'polls', (select count(*) from public.gs_polls pl where pl.room = r.code and pl.open)) order by r.created_at)
    from public.gs_rooms r where not r.archived and (r.owner = acct or is_owner)), '[]');
end $$;

-- ---------- งานของผู้สอน: ตรวจความเป็นเจ้าของห้องแทนรหัสผ่านกลาง ----------
create or replace function public.gs_room_save(p text, room jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare acct uuid := public.gs_session_account(p); rc text := room->>'code';
begin
  if acct is null then raise exception 'unauthorized' using errcode = '42501'; end if;
  if exists (select 1 from public.gs_rooms r where r.code = rc) then
    if not public.gs_owns(p, rc) then raise exception 'unauthorized' using errcode = '42501'; end if;
    update public.gs_rooms set name = coalesce(room->>'name', name), state = coalesce(room->'state', state),
      archived = coalesce((room->>'archived')::boolean, archived) where gs_rooms.code = rc;
    return;
  end if;
  perform pg_advisory_xact_lock(hashtext('gs:rooms:' || acct));
  if (select count(*) from public.gs_rooms r where r.owner = acct and not r.archived) >= 5 then raise exception 'room_limit'; end if;
  insert into public.gs_rooms (code, name, teams, state, archived, owner)
  values (rc, room->>'name', coalesce((room->>'teams')::smallint, 0), coalesce(room->'state', '{}'::jsonb), false, acct);
end $$;

create or replace function public.gs_player_active(p text, room_code text, player_id text, is_active boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.gs_owns(p, room_code) then raise exception 'unauthorized' using errcode = '42501'; end if;
  update public.gs_players set active = is_active where room = room_code and pid = player_id;
end $$;

create or replace function public.gs_poll_save(p text, poll jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.gs_owns(p, poll->>'room') then raise exception 'unauthorized' using errcode = '42501'; end if;
  insert into public.gs_polls (id, room, q, type, options, open)
  values (poll->>'id', poll->>'room', poll->>'q', poll->>'type', coalesce(poll->'options', '[]'::jsonb), coalesce((poll->>'open')::boolean, true))
  on conflict (id) do update set q = excluded.q, type = excluded.type, options = excluded.options, open = excluded.open
  where public.gs_polls.room = excluded.room;
end $$;

create or replace function public.gs_poll_set_open(p text, poll_id text, is_open boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.gs_owns(p, (select pl.room from public.gs_polls pl where pl.id = poll_id)) then raise exception 'unauthorized' using errcode = '42501'; end if;
  update public.gs_polls set open = is_open where id = poll_id;
end $$;

create or replace function public.gs_poll_delete(p text, poll_id text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.gs_owns(p, (select pl.room from public.gs_polls pl where pl.id = poll_id)) then raise exception 'unauthorized' using errcode = '42501'; end if;
  delete from public.gs_polls where id = poll_id;
end $$;

create or replace function public.gs_note_hide(p text, note_id uuid, is_hidden boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.gs_owns(p, (select n.room from public.gs_notes n where n.id = note_id)) then raise exception 'unauthorized' using errcode = '42501'; end if;
  update public.gs_notes set hidden = is_hidden where id = note_id;
end $$;

-- สิทธิ์: ฟังก์ชันภายในห้ามเรียกจากภายนอก
revoke execute on function public.gs_session_account(text), public.gs_new_session(uuid), public.gs_owns(text, text),
  public.gs_account_json(uuid), public.gs_admin_check(text) from public, anon, authenticated;
grant execute on function public.gs_signup(text, text, text, text), public.gs_login(text, text), public.gs_me(text), public.gs_logout(text),
  public.gs_accounts_list(text), public.gs_reset_password(text, text), public.gs_change_password(text, text, text), public.gs_my_rooms(text) to anon;

-- เปลี่ยน "รหัสองค์กร" สำหรับการสมัคร (รันใน SQL Editor):
-- update public.gs_admin set pass_hash = extensions.crypt('รหัสใหม่', extensions.gen_salt('bf', 10)) where id = 1;
