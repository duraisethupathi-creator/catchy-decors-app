-- Catchy Decors: measurement columns required by the current Android app.
-- SAFE / ADDITIVE: this migration does not delete or rewrite existing rows.
-- Run once in Supabase Dashboard -> SQL Editor -> Run.

ALTER TABLE public.measurements
  ADD COLUMN IF NOT EXISTS fabric_type text,
  ADD COLUMN IF NOT EXISTS fabric_area numeric DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fabric_quantity_mtr numeric,
  ADD COLUMN IF NOT EXISTS lining_type text,
  ADD COLUMN IF NOT EXISTS lining_fabric text,
  ADD COLUMN IF NOT EXISTS lining_quantity numeric,
  ADD COLUMN IF NOT EXISTS lining_price numeric,
  ADD COLUMN IF NOT EXISTS lining_total numeric,
  ADD COLUMN IF NOT EXISTS part numeric,
  ADD COLUMN IF NOT EXISTS measurement_unit text,
  ADD COLUMN IF NOT EXISTS gst_percent numeric;

-- Ask PostgREST to refresh its schema cache after the DDL is committed.
NOTIFY pgrst, 'reload schema';

-- Verification: this should return all 11 app measurement columns.
SELECT column_name
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'measurements'
  AND column_name IN (
    'fabric_type',
    'fabric_area',
    'fabric_quantity_mtr',
    'lining_type',
    'lining_fabric',
    'lining_quantity',
    'lining_price',
    'lining_total',
    'part',
    'measurement_unit',
    'gst_percent'
  )
ORDER BY column_name;
