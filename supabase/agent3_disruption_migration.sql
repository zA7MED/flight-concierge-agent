-- Agent 3 (Proactive Disruption Recovery) Isolated Migration
-- Strictly isolated to Agent 3 tables; does NOT alter profiles, sessions, checkout_sessions, or orders.

-- 1. Disruption Events Log (tracks both <120m silent monitoring and >=120m / cancelled / missed connection recovery)
create table if not exists public.disruption_events (
  id text primary key,
  order_id text,
  duffel_order_id text,
  original_pnr text,
  flight_number text not null,
  origin_iata text not null,
  destination_iata text not null,
  departure_date text not null,
  status text not null check (status in ('DELAYED', 'CANCELLED', 'MISSED_CONNECTION')),
  delay_minutes integer not null default 0 check (delay_minutes >= 0),
  severity text not null check (severity in ('minor', 'major')),
  action_required boolean not null default false,
  recovery_status text not null default 'monitoring' check (
    recovery_status in (
      'monitoring',
      'options_presented',
      'rebooked',
      'no_alternatives',
      'escalation_required',
      'failed'
    )
  ),
  passenger_count integer not null default 1 check (passenger_count >= 1),
  passenger_name text,
  cabin_class text not null default 'economy',
  original_fare numeric(12, 2) not null default 0,
  original_currency text not null default 'USD',
  ranked_options jsonb not null default '[]'::jsonb,
  ai_alert_message text,
  ai_reasoning_summary text,
  ai_model_used text,
  escalation_reason text,
  latency_ms integer not null default 0,
  logs jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_disruption_events_created_at
  on public.disruption_events (created_at desc);

create index if not exists idx_disruption_events_order_id
  on public.disruption_events (order_id);

-- 2. Disruption Rebooking Audit Trail (tracks 1-tap confirmations, expired offer refreshes, and issued PNRs)
create table if not exists public.disruption_rebookings (
  id text primary key,
  disruption_event_id text not null references public.disruption_events(id) on delete cascade,
  selected_offer_id text not null,
  replacement_offer_id text,
  duffel_order_id text,
  new_pnr text,
  airline_name text,
  flight_number text,
  origin_iata text not null,
  destination_iata text not null,
  passenger_count integer not null check (passenger_count >= 1),
  passengers jsonb not null default '[]'::jsonb,
  total_paid numeric(12, 2),
  currency text,
  true_cost numeric(12, 2),
  category_label text,
  status text not null check (
    status in ('confirmed', 'expired_refreshed', 'expired_failed', 'failed')
  ),
  error_message text,
  latency_ms integer not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists idx_disruption_rebookings_event_id
  on public.disruption_rebookings (disruption_event_id);

create index if not exists idx_disruption_rebookings_created_at
  on public.disruption_rebookings (created_at desc);

-- 3. Alerts already sent on WhatsApp, so a repeated event does not message the traveler twice.
--    id is a hash of the traveler, flight and problem; it holds no personal details.
create table if not exists public.disruption_alerts (
  id text primary key,
  sent_at timestamptz not null default now()
);

alter table public.disruption_alerts enable row level security;
revoke all on table public.disruption_alerts from public, anon, authenticated;

-- Grant PostgREST service_role access matching base schema.sql
grant usage on schema public to service_role;
grant all privileges on table
  public.disruption_events,
  public.disruption_rebookings,
  public.disruption_alerts
to service_role;
