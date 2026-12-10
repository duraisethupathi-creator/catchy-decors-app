-- Catchy Decors: add measurement fields used by the current Android app.
-- Safe additive migration: preserves all existing measurement rows.
alter table public.measurements
  add column if not exists fabric_type text,
  add column if not exists fabric_area numeric default 0,
  add column if not exists fabric_quantity_mtr numeric,
  add column if not exists lining_type text,
  add column if not exists lining_fabric text,
  add column if not exists lining_quantity numeric,
  add column if not exists lining_price numeric,
  add column if not exists lining_total numeric,
  add column if not exists part numeric,
  add column if not exists measurement_unit text,
  add column if not exists gst_percent numeric;

-- Refresh PostgREST so the new columns are immediately visible to the app.
notify pgrst, 'reload schema';
