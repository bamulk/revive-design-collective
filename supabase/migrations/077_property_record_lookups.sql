-- 077_property_record_lookups
--
-- Ported from upstream (Stone Home Staging) migration 081. Only needed
-- once a RENTCAST_API_KEY is set: without the key the address lookup
-- never reads or writes this table.
--
-- The new/edit stage and estimate forms look a home up by address. Zillow
-- has no beds / baths / square footage for most homes that are not listed
-- yet, so the lookup now asks a public property records service (RentCast)
-- for those. See src/lib/property-records.ts.
--
-- Every request to that service costs: 50 a month are free, more are
-- billed to the owner's card. This table is what keeps that in hand.
--
--   property_record_lookups   one row per request MADE to the records
--                             service that it answered, or may have
--                             answered. Append-only: rows are never
--                             changed or removed.
--     lookup_key      which home: the Zillow id, as "zpid:17684520".
--                     "unanswered:zpid:17684520" marks a request whose
--                     answer was never seen (see below).
--     http_status     what the service answered with: 200, or the 400 /
--                     404 that mean it has no such home. Null when no
--                     answer was seen.
--     created_at      when it was asked
--     found           whether it had a usable record for the home
--     sqft, bedrooms, bathrooms, property_type
--                     the answer (all null when found is false)
--
-- Two jobs:
--   - Remembering. The newest "zpid:..." row for a home is its answer:
--     good for 180 days when found, 30 days when not. The form looks the
--     same home up several times; only the first asks the service.
--   - Spending guard. Before asking, EVERY row of the last 31 days is
--     counted, whatever its http_status (the service's billing period is
--     never longer than 31 days), and at RENTCAST_MONTHLY_LIMIT (default
--     45) nothing is asked. If this table cannot be read, nothing is asked
--     either.
--
-- A request the service refused or that never reached it (service down,
-- key refused, rate limit, no connection made) leaves no row: it is not
-- an answer, and the service does not bill for it.
--
-- A request whose outcome is unknown does leave a row: when the app
-- stopped waiting, an answer began and never finished arriving, or the
-- connection broke off after it was open, the service may still have
-- answered and billed. That row has the "unanswered:" key, a null
-- http_status and found = false. It is counted by the spending guard and
-- never read as an answer.
--
-- Only those four fields are kept. The service's records also carry the
-- owner's name and mailing address, tax bills and sale history; none of
-- that is ever written here.
--
-- Written and read only by the server (service role): no policies. The
-- service role may only read and add rows, which is what makes the count
-- above trustworthy.
--
-- Apply BEFORE deploying the code that reads this. (Deployed first, the
-- lookup just does not ask the records service: it behaves as before.)
set local lock_timeout = '5s';

create table if not exists public.property_record_lookups (
  id uuid primary key default gen_random_uuid(),
  lookup_key text not null check (lookup_key <> ''),
  http_status smallint check (http_status is null or http_status between 100 and 599),
  found boolean not null,
  sqft integer,
  bedrooms smallint,
  bathrooms numeric(4,2),
  property_type text,
  created_at timestamptz not null default now()
);

comment on table public.property_record_lookups is
  'One row per request made to the public property records service (RentCast): the remembered answer per home, and the count behind the monthly spending guard. Append-only.';

-- The remembered answer: the newest row for a home.
create index if not exists property_record_lookups_key_idx
  on public.property_record_lookups (lookup_key, created_at desc);

-- The spending guard: rows of the last 31 days.
create index if not exists property_record_lookups_created_at_idx
  on public.property_record_lookups (created_at);

alter table public.property_record_lookups enable row level security;

revoke all on table public.property_record_lookups
  from public, anon, authenticated, service_role;
grant select, insert on table public.property_record_lookups to service_role;
