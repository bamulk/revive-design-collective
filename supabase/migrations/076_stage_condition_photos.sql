-- Condition photos: crew photograph a house before install and after
-- destage to document existing damage (walls, floors, cracked tile).
-- They live in stage_photos next to the listing photos but are tagged
-- kind = 'condition' so they never become the stage's card picture and
-- never count as "has photos" (Need Pictures panel, photo reminders).
-- Written idempotently so it's safe to re-run.

-- 1) Tag each media row as a listing photo or a condition photo
--    (existing rows default to listing).
alter table public.stage_photos
  add column if not exists kind text not null default 'listing';

alter table public.stage_photos
  drop constraint if exists stage_photos_kind_check;
alter table public.stage_photos
  add constraint stage_photos_kind_check
  check (kind in ('listing', 'condition'));

create index if not exists stage_photos_stage_kind_idx
  on public.stage_photos(stage_id, kind);

-- 2) Card thumbnail picker: listing images only. Prefer the admin-picked
--    main photo (is_primary), else the earliest by created_at. Migration
--    051 accidentally dropped the is_primary preference that 041 added,
--    so picking a main photo stopped changing the thumbnail; this puts
--    it back.
create or replace function public.refresh_stage_first_photo(p_stage_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  next_path text;
begin
  select storage_path
    into next_path
    from public.stage_photos
    where stage_id = p_stage_id
      and media_type = 'image'
      and kind = 'listing'
    order by is_primary desc, created_at asc
    limit 1;
  update public.stages
    set first_photo_storage_path = next_path
    where id = p_stage_id;
end;
$$;

-- 3) Re-sync every cached thumbnail with the rule above (this also
--    restores the main photos admins picked while 051's version ran).
do $$
declare
  r record;
begin
  for r in select distinct stage_id from public.stage_photos loop
    perform public.refresh_stage_first_photo(r.stage_id);
  end loop;
end;
$$;
