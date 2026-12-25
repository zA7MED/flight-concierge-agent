-- Agent 2 (Booking & Safety Gate) Multi-Turn Session History Migration
-- Strictly additive; does NOT alter profiles, sessions, checkout_sessions, or orders.
-- Security model: Backend-only access via Express (service_role). Default-deny RLS for anon/authenticated.

create table if not exists public.session_messages (
  id bigint generated always as identity primary key,
  phone_number text not null,
  role text not null check (role in ('user', 'assistant')),
  agent text not null check (agent in ('search_agent', 'booking_agent', 'disruption_agent')),
  content text not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_session_messages_phone_created
  on public.session_messages (phone_number, created_at desc);

-- Enable Row Level Security (default-deny for anon & authenticated: zero public policies)
alter table public.session_messages enable row level security;

-- Principle of least privilege: strip public/anon/authenticated grants, allow backend service_role only
revoke all on table public.session_messages from public, anon, authenticated;
revoke all on sequence public.session_messages_id_seq from public, anon, authenticated;

grant usage on schema public to service_role;
grant select, insert, update, delete on table public.session_messages to service_role;
grant usage, select on sequence public.session_messages_id_seq to service_role;
