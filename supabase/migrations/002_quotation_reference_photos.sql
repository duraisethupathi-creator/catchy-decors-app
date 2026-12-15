-- Add quotation reference photos metadata without touching existing quotation data.
-- Safe to run more than once. Existing records receive an empty array only when null.
alter table public.quotations
  add column if not exists reference_photos jsonb not null default '[]'::jsonb;

update public.quotations
set reference_photos = '[]'::jsonb
where reference_photos is null;

comment on column public.quotations.reference_photos is
  'Material/track reference photo metadata. Photo binaries should be stored outside the Supabase row.';
