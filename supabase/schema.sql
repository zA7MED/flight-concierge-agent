-- Supabase schema for Autonomous Agentic AI Flight & Travel Concierge (Round 1)
-- Maps directly to SavedProfile, AgentSessionState, CheckoutSession, and BookedOrder in src/types.ts

-- 1. Saved traveler profiles (pre-seeded mock vault for Round 1 Sandbox demo)
create table if not exists public.profiles (
  id text primary key,
  phone_number text unique not null,
  title text not null check (title in ('mr', 'ms', 'mrs')),
  given_name text not null,
  family_name text not null,
  date_of_birth date not null,
  gender text check (gender is null or gender in ('m', 'f')),
  email text not null,
  passport_number text,
  passport_expiry date,
  nationality text check (nationality is null or char_length(nationality) = 2),
  default_checked_bags integer not null default 1 check (default_checked_bags >= 0),
  preferred_language text not null default 'en' check (preferred_language in ('en', 'ar')),
  created_at timestamptz not null default now()
);

-- 2. Multi-turn WhatsApp conversation state per user
create table if not exists public.sessions (
  phone_number text primary key,
  language text not null default 'en' check (language in ('en', 'ar')),
  active_agent text not null default 'search_agent' check (active_agent in ('search_agent', 'booking_agent', 'disruption_agent')),
  saved_profile jsonb,
  last_search_criteria jsonb,
  last_ranked_flights jsonb not null default '[]'::jsonb,
  active_checkout_session_id text,
  latest_order_id text,
  updated_at timestamptz not null default now()
);

-- 3. Hard Safety Wall: pending 3DS-simulated checkout links created by Agent 2
create table if not exists public.checkout_sessions (
  session_id text primary key,
  token text unique not null,
  phone_number text not null,
  passenger_id text not null,
  offer_id text not null,
  flight_summary jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'expired', 'failed')),
  checkout_url text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists idx_checkout_sessions_token on public.checkout_sessions (token);

-- 4. Confirmed airline orders / PNRs issued ONLY by deterministic POST /api/confirm-booking
create table if not exists public.orders (
  id text primary key,
  duffel_order_id text unique not null,
  booking_reference_pnr text not null,
  phone_number text not null,
  passenger jsonb not null,
  flight jsonb not null,
  total_paid numeric(12, 2) not null,
  currency text not null,
  status text not null default 'confirmed' check (status in ('confirmed', 'disrupted', 'rebooked', 'cancelled')),
  created_at timestamptz not null default now()
);

create index if not exists idx_orders_phone_number on public.orders (phone_number);

-- Seed 2 mock traveler profiles (Ahmed & Sara) for Round 1 Sandbox testing
insert into public.profiles (
  id,
  phone_number,
  title,
  given_name,
  family_name,
  date_of_birth,
  gender,
  email,
  passport_number,
  passport_expiry,
  nationality,
  default_checked_bags,
  preferred_language
) values
  (
    'prof_ahmed',
    'whatsapp:+971501234567',
    'mr',
    'Ahmed',
    'Al Mansoori',
    '1995-04-12',
    'm',
    'ahmed.sandbox@example.com',
    'A12345678',
    '2030-08-20',
    'AE',
    1,
    'ar'
  ),
  (
    'prof_sara',
    'whatsapp:+971509876543',
    'ms',
    'Sara',
    'Hassan',
    '1997-11-03',
    'f',
    'sara.sandbox@example.com',
    'E87654321',
    '2029-05-15',
    'EG',
    1,
    'en'
  )
on conflict (id) do nothing;

-- Ensure PostgREST service_role (sb_secret_... / service_role JWT) has table access
grant usage on schema public to service_role;
grant all privileges on table
  public.profiles,
  public.sessions,
  public.checkout_sessions,
  public.orders
to service_role;
