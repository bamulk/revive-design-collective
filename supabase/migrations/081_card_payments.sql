-- 081_card_payments
--
-- Paste the whole file into the Supabase SQL editor and run it once.
-- Running it a second time is safe: every step checks or replaces what
-- is already there. Everything up to COMMIT is one transaction, so it
-- either all applies or none of it does. The last statement, after
-- COMMIT, returns one row of yes/no checks: every column should be true.
--
-- Run it BEFORE deploying the code that takes card payments (the build
-- that has src/lib/card-payments.ts): that code reads these columns and
-- tables.
--
-- Card payments: a client opens /pay/<token> from an invoice, pays by
-- card through Stripe, and the payment records itself. See
-- src/lib/pay-context.ts, src/lib/card-checkout.ts and
-- src/lib/card-payments.ts.
--
-- What it does:
--   1. pay_token on stages, stage_extensions, stage_fees and invoices:
--      the key of the pay page /pay/<token> for that invoice. Every row
--      gets one; the page itself decides whether anything is owed.
--   2. stripe_session_id on stage_payments and invoice_payments (unique),
--      stage_extensions and stage_fees: the card checkout that paid it.
--      This is what makes recording a card payment safe to repeat.
--   3. card_checkouts: the one card checkout an invoice may have open at
--      Stripe. Server only.
--   4. card_payments: every card payment received, what it credited and
--      whether it could be applied. Admins may read it; only the server
--      writes it.

begin;

-- Fail fast instead of waiting behind live traffic. If it times out,
-- just run the file again.
set local lock_timeout = '5s';


-- ============================================================
-- 1. Pay tokens
-- ============================================================
alter table public.stages
  add column if not exists pay_token uuid not null default gen_random_uuid();
create unique index if not exists stages_pay_token_key
  on public.stages (pay_token);

alter table public.stage_extensions
  add column if not exists pay_token uuid not null default gen_random_uuid();
create unique index if not exists stage_extensions_pay_token_key
  on public.stage_extensions (pay_token);

alter table public.stage_fees
  add column if not exists pay_token uuid not null default gen_random_uuid();
create unique index if not exists stage_fees_pay_token_key
  on public.stage_fees (pay_token);

alter table public.invoices
  add column if not exists pay_token uuid not null default gen_random_uuid();
create unique index if not exists invoices_pay_token_key
  on public.invoices (pay_token);

comment on column public.stages.pay_token is
  'Key of the pay page /pay/<token> for this stage''s invoice.';
comment on column public.stage_extensions.pay_token is
  'Key of the pay page /pay/<token> for this extension invoice.';
comment on column public.stage_fees.pay_token is
  'Key of the pay page /pay/<token> for this fee invoice.';
comment on column public.invoices.pay_token is
  'Key of the pay page /pay/<token> for this invoice.';


-- ============================================================
-- 2. The checkout that paid it
-- ============================================================
alter table public.stage_payments
  add column if not exists stripe_session_id text;
create unique index if not exists stage_payments_stripe_session_key
  on public.stage_payments (stripe_session_id);

alter table public.invoice_payments
  add column if not exists stripe_session_id text;
create unique index if not exists invoice_payments_stripe_session_key
  on public.invoice_payments (stripe_session_id);

alter table public.stage_extensions
  add column if not exists stripe_session_id text;

alter table public.stage_fees
  add column if not exists stripe_session_id text;


-- ============================================================
-- 3. card_checkouts: the one open checkout per invoice
-- ============================================================
create table if not exists public.card_checkouts (
  kind text not null check (kind in ('stage', 'extension', 'fee', 'custom')),
  item_id uuid not null,
  stripe_session_id text not null,
  amount_cents integer not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  primary key (kind, item_id)
);

alter table public.card_checkouts enable row level security;

revoke all on table public.card_checkouts from public, anon, authenticated;
grant all on table public.card_checkouts to service_role;


-- ============================================================
-- 4. card_payments: every card payment received
-- ============================================================
create table if not exists public.card_payments (
  stripe_session_id text primary key,
  kind text not null check (kind in ('stage', 'extension', 'fee', 'custom')),
  -- The stage, extension, fee or invoice it paid. No foreign keys: the
  -- record of money received must outlive what it paid.
  item_id uuid not null,
  stage_id uuid,
  base_amount numeric(12,2) not null,
  fee_amount numeric(12,2) not null default 0,
  charged_amount numeric(12,2) not null,
  payment_intent text,
  paid_at timestamptz not null default now(),
  outcome text not null
    check (outcome in ('applied', 'already_paid', 'not_found', 'amount_changed')),
  created_at timestamptz not null default now()
);

create index if not exists card_payments_stage_id_idx
  on public.card_payments (stage_id);
create index if not exists card_payments_item_id_idx
  on public.card_payments (item_id);
create index if not exists card_payments_payment_intent_idx
  on public.card_payments (payment_intent);

alter table public.card_payments enable row level security;

revoke all on table public.card_payments from public, anon, authenticated;
grant select on table public.card_payments to authenticated;
grant all on table public.card_payments to service_role;

drop policy if exists card_payments_admin_select on public.card_payments;
create policy card_payments_admin_select on public.card_payments
  for select to authenticated
  using ((select public.is_admin()));

commit;


-- ============================================================
-- Checks: one row, every column should be true.
-- ============================================================
select
  (select count(*) from information_schema.columns
    where table_schema = 'public' and column_name = 'pay_token'
      and table_name in ('stages', 'stage_extensions', 'stage_fees', 'invoices')
      and is_nullable = 'NO') = 4
  as pay_tokens_present,

  (to_regclass('public.stages_pay_token_key') is not null
   and to_regclass('public.stage_extensions_pay_token_key') is not null
   and to_regclass('public.stage_fees_pay_token_key') is not null
   and to_regclass('public.invoices_pay_token_key') is not null)
  as pay_tokens_unique,

  (select count(*) from information_schema.columns
    where table_schema = 'public' and column_name = 'stripe_session_id'
      and table_name in ('stage_payments', 'invoice_payments', 'stage_extensions', 'stage_fees')) = 4
  as session_columns_present,

  (to_regclass('public.stage_payments_stripe_session_key') is not null
   and to_regclass('public.invoice_payments_stripe_session_key') is not null)
  as session_ids_unique,

  coalesce((select relrowsecurity from pg_class where oid = 'public.card_checkouts'::regclass), false)
  and not has_table_privilege('anon', 'public.card_checkouts', 'SELECT, INSERT, UPDATE, DELETE')
  and not has_table_privilege('authenticated', 'public.card_checkouts', 'SELECT, INSERT, UPDATE, DELETE')
  as card_checkouts_server_only,

  coalesce((select relrowsecurity from pg_class where oid = 'public.card_payments'::regclass), false)
  and not has_table_privilege('anon', 'public.card_payments', 'SELECT, INSERT, UPDATE, DELETE')
  and not has_table_privilege('authenticated', 'public.card_payments', 'INSERT, UPDATE, DELETE')
  and coalesce((select array_agg(policyname::text order by policyname::text) from pg_policies
     where schemaname = 'public' and tablename = 'card_payments')
     = array['card_payments_admin_select'], false)
  as card_payments_admins_read_only,

  (select count(*) from pg_constraint
    where conrelid in ('public.card_checkouts'::regclass, 'public.card_payments'::regclass)
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%custom%') = 2
  as four_invoice_kinds;
