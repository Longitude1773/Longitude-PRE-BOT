-- Deal watcher (scripts/deal-watcher.ts): one row per deal = MLS # + buyer's agent.
--
-- Separate from `listings` on purpose: listing rows are never overwritten by
-- the deal watcher. Read and written with the Supabase client directly (not
-- through sheets.ts' TABLE_MAP), so the always-on watcher needs no restart.
--
-- There is deliberately NO sold-price column. Only the LIST price at Pending
-- is stored; sold price must never reach HubSpot, Slack or email.
--
-- Run this in the Supabase SQL Editor (dashboard). Do not run from app code.

begin;

create table if not exists public.deals (
  deal_id                   text primary key,          -- "<mls>:<buyer_agent_key>"
  mls_number                text not null,
  buyer_agent_key           text not null,             -- "m:<FlexMLS member id>" or "n:<name>|<office>"

  buyer_agent_name          text not null,
  buyer_agent_member_id     text,
  buyer_agent_email         text,
  buyer_agent_phone         text,
  buyer_office              text,
  co_buyer_agent_name       text,
  co_buyer_agent_email      text,
  listing_agent_name        text,
  listing_agent_member_id   text,
  listing_brokerage         text,
  dual_agency               boolean not null default false,

  address                   text not null,
  city                      text,
  area                      text,
  subdivision               text,
  property_type             text,
  list_price                numeric,                   -- LIST price at Pending (never sold price)
  nightly_rental_raw        text,
  nightly_rental_source     text,
  deal_type                 text not null check (deal_type in ('str', 'second_home')),

  status                    text not null check (status in ('pending', 'exited', 'closed')),
  exit_reason               text,
  pending_date              date,
  closed_date               date,
  first_seen_at             timestamptz not null default now(),
  last_seen_at              timestamptz not null default now(),
  exited_at                 timestamptz,

  evaluation_id             text,
  evaluation_status         text,
  pre_url                   text,                      -- preSitePropertyUrl(); approved evals only
  eval_match                text,                      -- "mls" | "address (MLS …)"

  hubspot_contact_id        text,
  pending_task_id           text,
  pending_task_template     text,
  pending_task_created_at   timestamptz,
  pending_task_cancelled_at timestamptz,
  closing_task_id           text,
  closing_task_template     text,
  closing_task_created_at   timestamptz,

  reply_checked_at          timestamptz,
  reply_check_result        text,                      -- replied | no_reply_task_open | no_reply_task_completed | no_email
  last_replied_at           timestamptz,               -- hs_sales_email_last_replied at check time

  min_list_price_at_entry   numeric,
  mode                      text not null default 'dry_run' check (mode in ('dry_run', 'live', 'baseline')),
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),

  unique (mls_number, buyer_agent_key)
);

create index if not exists deals_status_idx on public.deals (status);
create index if not exists deals_mls_idx on public.deals (mls_number);

-- Backend access uses the secret key, which bypasses RLS. Enabling RLS with no
-- policies keeps the table closed to the anon key.
alter table public.deals enable row level security;

commit;
