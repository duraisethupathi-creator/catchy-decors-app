-- Link measurement and accessory rows to the quotation that owns them.
-- Existing rows remain NULL; no customer or quotation data is deleted or reassigned.
alter table public.measurements
  add column if not exists quotation_id uuid
  references public.quotations(id) on delete set null;

alter table public.accessories
  add column if not exists quotation_id uuid
  references public.quotations(id) on delete set null;

create index if not exists measurements_quotation_idx
  on public.measurements (quotation_id);

create index if not exists accessories_quotation_idx
  on public.accessories (quotation_id);

notify pgrst, 'reload schema';
