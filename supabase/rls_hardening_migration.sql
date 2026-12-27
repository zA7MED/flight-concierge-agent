-- Round 1 Supabase Security & RLS Hardening Migration
-- Access model:
--   - All database reads/writes go exclusively through the Express backend using
--     SUPABASE_SERVICE_ROLE_KEY (secret key / service_role, which bypasses RLS).
--   - Public browser pages (public/checkout.html) NEVER talk directly to Supabase.
--   - Therefore, every table in the exposed `public` schema has:
--       1. Row Level Security (RLS) ENABLED with NO policies for `anon` or `authenticated` (default-deny).
--       2. All table/sequence privileges REVOKED from `public`, `anon`, and `authenticated`.
--       3. Least-privilege CRUD grants (`select, insert, update, delete`) granted to `service_role`.
--
-- Safe to run multiple times (idempotent) and safely handles optional teammate tables.
-- When Phase 2 adds Supabase Auth for the iOS app, add explicit `TO authenticated` policies
-- with `(select auth.uid()) = user_id` ownership checks (never `user_metadata` or `auth.role()`).

-- 1. Core Round 1 tables (profiles contains traveler PII/passport; checkout_sessions contains tokens; orders contains PNRs)
alter table public.profiles enable row level security;
alter table public.sessions enable row level security;
alter table public.checkout_sessions enable row level security;
alter table public.orders enable row level security;

revoke all on table
  public.profiles,
  public.sessions,
  public.checkout_sessions,
  public.orders
from public, anon, authenticated;

grant usage on schema public to service_role;
grant select, insert, update, delete on table
  public.profiles,
  public.sessions,
  public.checkout_sessions,
  public.orders
to service_role;

-- 2. Optional additive tables (Agent 2 session_messages & Agent 3 disruption tables) if already created
do $$
declare
  tbl text;
  optional_tables text[] := array[
    'session_messages',
    'disruption_events',
    'disruption_rebookings',
    'disruption_alerts'
  ];
begin
  foreach tbl in array optional_tables loop
    if to_regclass(format('public.%I', tbl)) is not null then
      execute format('alter table public.%I enable row level security', tbl);
      execute format('revoke all on table public.%I from public, anon, authenticated', tbl);
      execute format(
        'grant select, insert, update, delete on table public.%I to service_role',
        tbl
      );
    end if;
  end loop;

  if to_regclass('public.session_messages_id_seq') is not null then
    revoke all on sequence public.session_messages_id_seq from public, anon, authenticated;
    grant usage, select on sequence public.session_messages_id_seq to service_role;
  end if;
end
$$;

-- 3. Verification query: run after applying to confirm every public table has RLS enabled
--    and zero grants remain for anon/authenticated:
--
-- select schemaname, tablename, rowsecurity
-- from pg_tables
-- where schemaname = 'public'
-- order by tablename;
--
-- select table_name, grantee, privilege_type
-- from information_schema.role_table_grants
-- where table_schema = 'public'
--   and grantee in ('anon', 'authenticated', 'PUBLIC', 'service_role')
-- order by table_name, grantee, privilege_type;
