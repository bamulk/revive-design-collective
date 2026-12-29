-- 079_stage_co_signers
--
-- Co-signers on a stage: a list, not one person. A house flip can have
-- three partners and every one of them signs the staging agreement.
-- Each entry is {"name": ..., "email": ...}; up to 5 (the app enforces
-- the cap). Every co-signer signs and initials the agreement and is
-- CC'd on the stage's invoices and payment reminders.
--
-- The single secondary_recipient_name / secondary_recipient_email pair
-- (037) is kept. The app writes the first co-signer into it on every
-- save, so anything still reading those columns sees that person.
alter table public.stages
  add column if not exists co_signers jsonb not null default '[]'::jsonb;

alter table public.stages
  drop constraint if exists stages_co_signers_check;
alter table public.stages
  add constraint stages_co_signers_check
  check (jsonb_typeof(co_signers) = 'array');

comment on column public.stages.co_signers is
  'Co-signers: [{"name","email"}], up to 5. Each signs and initials the agreement and is CC''d on invoices and reminders. The first is mirrored into secondary_recipient_name/email.';

-- Carry each stage's existing secondary signer over as its first
-- co-signer. Only rows with an empty list and both fields filled, so
-- running this again changes nothing.
update public.stages
set co_signers = jsonb_build_array(
  jsonb_build_object(
    'name', trim(secondary_recipient_name),
    'email', lower(trim(secondary_recipient_email))
  )
)
where co_signers = '[]'::jsonb
  and coalesce(trim(secondary_recipient_name), '') <> ''
  and coalesce(trim(secondary_recipient_email), '') <> '';
