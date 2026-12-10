-- 078_stage_extension_fee
--
-- The fee for each 30-day extension, per stage. NULL (every existing
-- stage) keeps the standard rule: half of the staging amount, with the
-- stage's one-time custom line items left out. A number is a fee the
-- admin entered on the stage form ("Enter fee"). The agreement, the
-- stage invoice terms, the client's extension page, the extension
-- offer email and each extension invoice all use it.
alter table public.stages
  add column if not exists extension_fee numeric(12,2);

alter table public.stages
  drop constraint if exists stages_extension_fee_check;
alter table public.stages
  add constraint stages_extension_fee_check
  check (extension_fee is null or extension_fee >= 0);

comment on column public.stages.extension_fee is
  'Fee for each 30-day extension. NULL = half of the staging amount (custom line items excluded).';

-- The agreement's term clause hard-coded "50% of the original staging
-- fee ({{extension_amount}})", which is wrong for a stage with a set
-- fee. Swap in the {{extension_price}} placeholder, which prints that
-- same wording for a half-fee stage and just the dollar amount for a
-- set fee. Targeted at that phrase only, so other template edits are
-- untouched.
update public.contract_template
set terms = (
  select jsonb_agg(
    case
      when t->>'body' like '%50\% of the original staging fee ({{extension_amount}})%' then
        jsonb_set(t, '{body}',
          to_jsonb(replace(t->>'body',
            '50% of the original staging fee ({{extension_amount}})',
            '{{extension_price}}')))
      else t
    end
    order by ord
  )
  from jsonb_array_elements(terms) with ordinality as e(t, ord)
)
where id = 1
  and terms::text like '%50\% of the original staging fee ({{extension_amount}})%';
