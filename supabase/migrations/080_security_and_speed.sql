-- 080_security_and_speed
--
-- Paste the whole file into the Supabase SQL editor and run it once.
-- Running it a second time is safe: every step checks or replaces what
-- is already there. Everything up to COMMIT is one transaction, so it
-- either all applies or none of it does. The last statement, after
-- COMMIT, returns one row of yes/no checks: every column should be true.
--
-- RUN IT ONLY AFTER the new app code is live (the build that has
-- src/lib/signed-pdf-store.ts). The app on main still saves signed
-- agreements under signed/ with the signed-in admin's session; step 4
-- makes signed/ server-only, so on main "Sync status", "Mark signed" and
-- "Attach signed PDF" would stop saving the PDF.
--
-- What it does:
--   1. No one can make themselves admin through the API.
--   2. Bank connections (plaid_items) are unreachable for signed-in users.
--   3. Money tables are admin-only: expenses, invoices, invoice_payments,
--      stage_payments, stage_extensions. Portal clients still read their own
--      invoices, invoice payments, stage payments and extensions.
--   4. contracts bucket: team members only, .pdf only, never under signed/;
--      the bucket takes only application/pdf, up to 25 MB.
--   5. Speed: every policy that called a helper bare now calls it once per
--      query instead of once per row. Who can see what is unchanged.
--   6. expenses.plaid_transaction_id gets a plain UNIQUE constraint so the
--      Plaid sync's ON CONFLICT (plaid_transaction_id) works.
--   7. One-time: stages stuck without a new extension offer get one.
--   8. A few missing foreign key indexes.

begin;

-- Fail fast instead of waiting behind live traffic. If it times out,
-- just run the file again.
set local lock_timeout = '5s';


-- ============================================================
-- 1. No self-promotion to admin
-- ============================================================
-- profiles_update_self_or_admin lets a user update their own row, and
-- nothing guarded the role column, so a stager could set their own role
-- to 'admin' straight through the API. This trigger refuses a role change
-- made with a user's token (current_user is 'authenticated' or 'anon')
-- unless that user is already an admin.
--
-- Still works: the app changes roles only with the service role (invite
-- and edit employee, src/app/(app)/employees/actions.ts), whose
-- current_user is 'service_role'. The SQL editor and the table editor run
-- as 'postgres'. handle_new_user only INSERTs (role left null) and this
-- trigger is on UPDATE only.
--
-- INSERT needs nothing extra: the only insert policy on profiles is
-- profiles_admin_insert (is_admin()), so a non-admin cannot add a row.
--
-- SECURITY INVOKER on purpose, so current_user is the caller's role.
-- is_admin() reads the caller's row as it was before this update.
create or replace function public.profiles_block_role_change()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  if new.role is distinct from old.role
     and current_user in ('authenticated', 'anon')
     and not public.is_admin() then
    raise exception 'Only an admin can change a role'
      using errcode = '42501';
  end if;
  return new;
end
$$;
revoke all on function public.profiles_block_role_change() from public, anon, authenticated;

drop trigger if exists profiles_block_role_change on public.profiles;
create trigger profiles_block_role_change
  before update of role on public.profiles
  for each row execute function public.profiles_block_role_change();

-- Signed-out visitors have no use for profiles.
revoke all on table public.profiles from anon;
revoke truncate, trigger, references on table public.profiles from authenticated;


-- ============================================================
-- 2. plaid_items: no access for signed-in users
-- ============================================================
-- Holds the bank access tokens. Every read and write in the app uses the
-- service role (finance/_PlaidSection.tsx, finance/plaid-actions.ts, the
-- Plaid webhook, the sync cron, src/lib/plaid.ts), which ignores RLS.
drop policy if exists plaid_items_internal_all on public.plaid_items;
revoke all on table public.plaid_items from anon, authenticated;


-- ============================================================
-- 3. Money tables: admin only
-- ============================================================
-- These used is_internal_user(), so any stager could read and change
-- them through the API. In the app they are only used on admin pages and
-- admin actions, by the service role, or (the *_client_select policies,
-- kept) by portal clients for their own rows.
--
-- stage_extensions too: no stager page or action reads or writes it.
-- stage_fees stays open to the whole team: crew report arrival fees
-- (reportArrivalIssueAction inserts, counts, updates and deletes rows).

drop policy if exists expenses_internal_all on public.expenses;
drop policy if exists expenses_admin_all on public.expenses;
create policy expenses_admin_all on public.expenses
  for all to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));
revoke all on table public.expenses from anon;
revoke truncate, trigger, references on table public.expenses from authenticated;

drop policy if exists invoices_internal_all on public.invoices;
drop policy if exists invoices_admin_all on public.invoices;
create policy invoices_admin_all on public.invoices
  for all to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

drop policy if exists invoice_payments_internal_all on public.invoice_payments;
drop policy if exists invoice_payments_admin_all on public.invoice_payments;
create policy invoice_payments_admin_all on public.invoice_payments
  for all to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

drop policy if exists stage_payments_internal_all on public.stage_payments;
drop policy if exists stage_payments_admin_all on public.stage_payments;
create policy stage_payments_admin_all on public.stage_payments
  for all to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

drop policy if exists stage_extensions_internal_all on public.stage_extensions;
drop policy if exists stage_extensions_admin_all on public.stage_extensions;
create policy stage_extensions_admin_all on public.stage_extensions
  for all to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

-- A lead stager editing an estimate changes stages.amount, which fires
-- this trigger. It runs as the caller and sums stage_payments; with the
-- admin-only rule above a lead stager would see no payments and the
-- stage's paid date would be wiped. Running it as the function's owner
-- keeps the sum right for everyone. Body unchanged from migration 035.
create or replace function public.refresh_stage_paid_on_amount_change() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_total numeric;
  v_last_paid date;
begin
  if NEW.amount is distinct from OLD.amount then
    select coalesce(sum(amount), 0), max(paid_at)
      into v_total, v_last_paid
      from public.stage_payments where stage_id = NEW.id;
    if NEW.amount is not null and v_total >= NEW.amount then
      NEW.paid_at := (v_last_paid::timestamp at time zone 'UTC');
    else
      NEW.paid_at := null;
    end if;
  end if;
  return NEW;
end $$;
revoke all on function public.refresh_stage_paid_on_amount_change() from public, anon, authenticated;
-- The other paid-status triggers (refresh_stage_paid_status,
-- refresh_invoice_paid_status, refresh_invoice_paid_on_total_change) fire
-- only on writes to the admin-only tables, or on the cascades of a stage or
-- client delete, which run as the table owner. They stay as they are.


-- ============================================================
-- 4. contracts bucket: team, PDFs, never signed/
-- ============================================================
-- contracts_authed_write let any signed-in user, portal clients
-- included, upload any file into this PUBLIC bucket, including a fake
-- signed/<envelope id>.pdf that the app would then link as the signed
-- agreement. The server writes signed/ with the service role
-- (src/lib/signed-pdf-store.ts). Paths the app uploads with a user
-- session, all still allowed:
--   <stage id>/<time>-<uuid>.pdf     agreement to sign (admin)
--   invoices/<stage id>-<time>.pdf   stage invoice (admin)
--   invoices/custom-<id>-<time>.pdf  standalone invoice (admin)
--   fees/<stage id>/<fee id>.pdf     arrival fee (any team member)
-- extensions/<stage id>/<number>.pdf and signed/... use the service role.
drop policy if exists contracts_authed_write on storage.objects;
create policy contracts_authed_write on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'contracts'
    and (select public.is_internal_user())
    and lower(storage.extension(name)) = 'pdf'
    and coalesce((storage.foldername(name))[1], '') <> 'signed'
  );

-- Applies to every writer, the service role included. Every upload in the
-- app sends application/pdf; an attached signed PDF is capped at 25 MB in
-- the app too.
update storage.buckets
   set allowed_mime_types = array['application/pdf'],
       file_size_limit = 26214400  -- 25 MB
 where id = 'contracts';


-- ============================================================
-- 5. Speed: helpers called once per query, not once per row
-- ============================================================
-- A bare is_internal_user() / is_admin() / current_client_id() /
-- auth.uid() / auth.role() in a policy runs for every row looked at, and
-- each helper itself reads profiles or clients. Wrapped as (select f()),
-- Postgres runs it once per query. These functions take no arguments and
-- give the same answer all through a statement, so who can see or change
-- what is exactly the same. Each policy keeps its name, command and roles;
-- only the wrapping changes. Policies already wrapped (046) are left
-- alone: clients_self_select, contract_template_read,
-- contract_template_admin_write, push_subs_owner_*, "own delete
-- availability", "own update availability", "own delete weekly
-- availability". The four admin policies in step 3 and the contracts
-- policy in step 4 are written wrapped already.

-- profiles
drop policy if exists profiles_select_internal on public.profiles;
create policy profiles_select_internal on public.profiles
  for select to authenticated
  using ((select public.is_internal_user()) or id = (select auth.uid()));

drop policy if exists profiles_update_self_or_admin on public.profiles;
create policy profiles_update_self_or_admin on public.profiles
  for update
  using (id = (select auth.uid()) or (select public.is_admin()));

drop policy if exists profiles_admin_insert on public.profiles;
create policy profiles_admin_insert on public.profiles
  for insert
  with check ((select public.is_admin()));

drop policy if exists profiles_admin_delete on public.profiles;
create policy profiles_admin_delete on public.profiles
  for delete
  using ((select public.is_admin()));

-- clients
drop policy if exists clients_internal_all on public.clients;
create policy clients_internal_all on public.clients
  for all to authenticated
  using ((select public.is_internal_user()))
  with check ((select public.is_internal_user()));

-- stages
drop policy if exists stages_internal_all on public.stages;
create policy stages_internal_all on public.stages
  for all to authenticated
  using ((select public.is_internal_user()))
  with check ((select public.is_internal_user()));

drop policy if exists stages_client_select on public.stages;
create policy stages_client_select on public.stages
  for select to authenticated
  using (client_id = (select public.current_client_id()));

-- stage_photos
drop policy if exists stage_photos_internal_all on public.stage_photos;
create policy stage_photos_internal_all on public.stage_photos
  for all to authenticated
  using ((select public.is_internal_user()))
  with check ((select public.is_internal_user()));

-- stage_tasks
drop policy if exists stage_tasks_internal_all on public.stage_tasks;
create policy stage_tasks_internal_all on public.stage_tasks
  for all to authenticated
  using ((select public.is_internal_user()))
  with check ((select public.is_internal_user()));

-- stage_extensions (portal clients, their own)
drop policy if exists stage_extensions_client_select on public.stage_extensions;
create policy stage_extensions_client_select on public.stage_extensions
  for select to authenticated
  using (
    exists (
      select 1 from public.stages s
      where s.id = stage_extensions.stage_id
        and s.client_id = (select public.current_client_id())
    )
  );

-- stage_payments (portal clients, their own)
drop policy if exists stage_payments_client_select on public.stage_payments;
create policy stage_payments_client_select on public.stage_payments
  for select to authenticated
  using (
    exists (
      select 1 from public.stages s
      where s.id = stage_payments.stage_id
        and s.client_id = (select public.current_client_id())
    )
  );

-- invoices (portal clients, their own)
drop policy if exists invoices_client_select on public.invoices;
create policy invoices_client_select on public.invoices
  for select to authenticated
  using (client_id is not null and client_id = (select public.current_client_id()));

-- invoice_payments (portal clients, their own)
drop policy if exists invoice_payments_client_select on public.invoice_payments;
create policy invoice_payments_client_select on public.invoice_payments
  for select to authenticated
  using (
    exists (
      select 1 from public.invoices i
      where i.id = invoice_payments.invoice_id
        and i.client_id is not null
        and i.client_id = (select public.current_client_id())
    )
  );

-- activity_log
drop policy if exists activity_log_internal_all on public.activity_log;
create policy activity_log_internal_all on public.activity_log
  for all to authenticated
  using ((select public.is_internal_user()))
  with check ((select public.is_internal_user()));

-- stager_availability
drop policy if exists "internal read availability" on public.stager_availability;
create policy "internal read availability"
  on public.stager_availability
  for select
  using ((select public.is_internal_user()));

drop policy if exists "own insert availability" on public.stager_availability;
create policy "own insert availability"
  on public.stager_availability
  for insert
  with check (stager_id = (select auth.uid()) and (select public.is_internal_user()));

-- stager_weekly_availability
drop policy if exists "internal read weekly availability" on public.stager_weekly_availability;
create policy "internal read weekly availability"
  on public.stager_weekly_availability
  for select
  using ((select public.is_internal_user()));

drop policy if exists "own insert weekly availability" on public.stager_weekly_availability;
create policy "own insert weekly availability"
  on public.stager_weekly_availability
  for insert
  with check (stager_id = (select auth.uid()) and (select public.is_internal_user()));

-- vehicles, vehicle_service_logs, vehicle_issues
drop policy if exists vehicles_internal_all on public.vehicles;
create policy vehicles_internal_all on public.vehicles
  for all to authenticated
  using ((select public.is_internal_user()))
  with check ((select public.is_internal_user()));

drop policy if exists vehicle_service_logs_internal_all on public.vehicle_service_logs;
create policy vehicle_service_logs_internal_all on public.vehicle_service_logs
  for all to authenticated
  using ((select public.is_internal_user()))
  with check ((select public.is_internal_user()));

drop policy if exists vehicle_issues_internal_all on public.vehicle_issues;
create policy vehicle_issues_internal_all on public.vehicle_issues
  for all to authenticated
  using ((select public.is_internal_user()))
  with check ((select public.is_internal_user()));

-- time_entries
drop policy if exists time_entries_own_all on public.time_entries;
create policy time_entries_own_all on public.time_entries
  for all to authenticated
  using ((select public.is_internal_user()) and user_id = (select auth.uid()))
  with check ((select public.is_internal_user()) and user_id = (select auth.uid()));

drop policy if exists time_entries_admin_all on public.time_entries;
create policy time_entries_admin_all on public.time_entries
  for all to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

-- stage_fees (whole team, see step 3)
drop policy if exists "stage_fees internal" on public.stage_fees;
create policy "stage_fees internal" on public.stage_fees
  for all
  using ((select public.is_internal_user()))
  with check ((select public.is_internal_user()));

-- calendar_events
drop policy if exists calendar_events_read on public.calendar_events;
create policy calendar_events_read on public.calendar_events
  for select to authenticated
  using ((select public.is_internal_user()));

drop policy if exists calendar_events_insert on public.calendar_events;
create policy calendar_events_insert on public.calendar_events
  for insert to authenticated
  with check ((select public.is_internal_user()) and created_by = (select auth.uid()));

drop policy if exists calendar_events_update on public.calendar_events;
create policy calendar_events_update on public.calendar_events
  for update to authenticated
  using ((select public.is_admin()) or ((select public.is_internal_user()) and created_by = (select auth.uid())))
  with check ((select public.is_admin()) or ((select public.is_internal_user()) and created_by = (select auth.uid())));

drop policy if exists calendar_events_delete on public.calendar_events;
create policy calendar_events_delete on public.calendar_events
  for delete to authenticated
  using ((select public.is_admin()) or ((select public.is_internal_user()) and created_by = (select auth.uid())));

-- storage.objects: stage-photos bucket
drop policy if exists stage_photos_read on storage.objects;
create policy stage_photos_read on storage.objects
  for select
  using (bucket_id = 'stage-photos' and (select public.is_internal_user()));

drop policy if exists stage_photos_write on storage.objects;
create policy stage_photos_write on storage.objects
  for insert
  with check (bucket_id = 'stage-photos' and (select public.is_internal_user()));

drop policy if exists stage_photos_delete on storage.objects;
create policy stage_photos_delete on storage.objects
  for delete
  using (bucket_id = 'stage-photos' and (select public.is_internal_user()));


-- ============================================================
-- 6. expenses.plaid_transaction_id: a real UNIQUE constraint
-- ============================================================
-- The Plaid sync saves new transactions with
-- ON CONFLICT (plaid_transaction_id) DO NOTHING (src/lib/plaid.ts).
-- Postgres only matches that to a full unique constraint, not to the
-- partial index from migration 034, so the sync's insert failed. A plain
-- UNIQUE still allows any number of NULLs (manual and CSV rows). The
-- partial index already kept the ids unique, so adding this cannot fail
-- on existing rows.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.expenses'::regclass
      and conname = 'expenses_plaid_transaction_id_key'
  ) then
    alter table public.expenses
      add constraint expenses_plaid_transaction_id_key unique (plaid_transaction_id);
  end if;
end
$$;
drop index if exists public.expenses_plaid_transaction_id_unique;


-- ============================================================
-- 7. One-time: stuck extension offers
-- ============================================================
-- The offer email is sent once per stage and stamped in
-- extension_email_sent_at. Until now the stamp was never cleared when the
-- destage date moved (an accepted extension, or a date edited by hand),
-- so the stage never got an offer for its new date. The new code clears
-- the stamp whenever the destage date changes; this catches up the
-- stages already stuck.
--
-- Every offer so far went out exactly 10 days before the destage date it
-- was for. So a staged stage whose stamp (as a Pacific date) is more than
-- 11 days before its CURRENT destage date was offered for an earlier
-- date: clear the stamp and the daily job offers the new date when it is
-- 3 to 10 days away. A stamp 10 days before the current date (with a day
-- to spare) was for this date and is left. Only the stamp is cleared;
-- extension tokens are not touched. Stages whose new date is already
-- under 3 days away, or past, are not offered (the job only looks 3 to 10
-- days ahead).
update public.stages
   set extension_email_sent_at = null
 where status = 'staged'
   and extension_email_sent_at is not null
   and destage_date is not null
   and (extension_email_sent_at at time zone 'America/Los_Angeles')::date < destage_date - 11;


-- ============================================================
-- 8. Indexes
-- ============================================================
-- Foreign keys added since 046 with no index (the performance advisor
-- flags these; Postgres scans the table for each when a team member's
-- account is deleted). Everything the app filters or sorts on in these
-- tables is already indexed: invoices client_id/stage_id/status/
-- invoice_date, invoice_payments invoice_id/paid_at, stage_fees
-- stage_id/status, calendar_events event_date, stage_photos
-- (stage_id, kind), stages status/stage_date/destage_date.
create index if not exists invoices_created_by_idx on public.invoices(created_by);
create index if not exists invoice_payments_created_by_idx on public.invoice_payments(created_by);
create index if not exists stage_fees_reported_by_idx on public.stage_fees(reported_by);
create index if not exists stage_fees_approved_by_idx on public.stage_fees(approved_by);
create index if not exists calendar_events_created_by_idx on public.calendar_events(created_by);

commit;


-- ============================================================
-- Checks: one row, every column should be true.
-- ============================================================
-- no_bare_policy_calls false means some policy in public or storage still
-- calls a helper bare (maybe one that exists only on the live database).
-- To see which, run the query inside that column on its own with
-- "select schemaname, tablename, policyname from pg_policies where ...".
select
  exists (
    select 1 from pg_trigger
    where tgrelid = 'public.profiles'::regclass
      and tgname = 'profiles_block_role_change'
      and tgenabled <> 'D'
  ) as role_change_blocked,

  (not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'plaid_items')
   and not has_table_privilege('authenticated', 'public.plaid_items', 'SELECT, INSERT, UPDATE, DELETE')
   and not has_table_privilege('anon', 'public.plaid_items', 'SELECT, INSERT, UPDATE, DELETE')
  ) as plaid_items_locked,

  coalesce((select array_agg(policyname::text order by policyname::text) from pg_policies
     where schemaname = 'public' and tablename = 'expenses')
     = array['expenses_admin_all'], false) as expenses_admin_only,

  coalesce((select array_agg(policyname::text order by policyname::text) from pg_policies
     where schemaname = 'public' and tablename = 'invoices')
     = array['invoices_admin_all', 'invoices_client_select'], false) as invoices_admin_only,

  coalesce((select array_agg(policyname::text order by policyname::text) from pg_policies
     where schemaname = 'public' and tablename = 'invoice_payments')
     = array['invoice_payments_admin_all', 'invoice_payments_client_select'], false) as invoice_payments_admin_only,

  coalesce((select array_agg(policyname::text order by policyname::text) from pg_policies
     where schemaname = 'public' and tablename = 'stage_payments')
     = array['stage_payments_admin_all', 'stage_payments_client_select'], false) as stage_payments_admin_only,

  coalesce((select array_agg(policyname::text order by policyname::text) from pg_policies
     where schemaname = 'public' and tablename = 'stage_extensions')
     = array['stage_extensions_admin_all', 'stage_extensions_client_select'], false) as stage_extensions_admin_only,

  coalesce((select prosecdef from pg_proc
     where oid = 'public.refresh_stage_paid_on_amount_change()'::regprocedure), false)
     as amount_trigger_sees_all_payments,

  exists (
    select 1 from storage.buckets
    where id = 'contracts'
      and allowed_mime_types = array['application/pdf']
      and file_size_limit = 26214400
  ) as contracts_bucket_pdf_25mb,

  exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'contracts_authed_write'
      and with_check like '%is_internal_user%'
      and with_check like '%pdf%'
      and with_check like '%signed%'
  ) as contracts_upload_rule,

  not exists (
    select 1 from pg_policies
    where schemaname in ('public', 'storage')
      and regexp_replace(
            coalesce(qual, '') || ' ' || coalesce(with_check, ''),
            'SELECT\s+((public|auth)\.)?(is_internal_user|is_admin|current_client_id|uid|role|jwt)\(\)',
            '', 'g')
          ~ '(is_internal_user|is_admin|current_client_id)\(\)|auth\.(uid|role|jwt)\(\)'
  ) as no_bare_policy_calls,

  (exists (
     select 1 from pg_constraint
     where conrelid = 'public.expenses'::regclass
       and conname = 'expenses_plaid_transaction_id_key'
       and contype = 'u'
   )
   and to_regclass('public.expenses_plaid_transaction_id_unique') is null
  ) as plaid_transaction_id_unique,

  not exists (
    select 1 from public.stages
    where status = 'staged'
      and extension_email_sent_at is not null
      and destage_date is not null
      and (extension_email_sent_at at time zone 'America/Los_Angeles')::date < destage_date - 11
  ) as stuck_offers_cleared,

  (to_regclass('public.invoices_created_by_idx') is not null
   and to_regclass('public.invoice_payments_created_by_idx') is not null
   and to_regclass('public.stage_fees_reported_by_idx') is not null
   and to_regclass('public.stage_fees_approved_by_idx') is not null
   and to_regclass('public.calendar_events_created_by_idx') is not null
  ) as new_indexes_present;
