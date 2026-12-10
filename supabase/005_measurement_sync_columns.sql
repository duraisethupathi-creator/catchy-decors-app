
-- Catchy Decors: Measurement Sync Migration
-- Existing measurement data will be preserved.

ALTER TABLE public.measurements
  ADD COLUMN IF NOT EXISTS fabric_type TEXT,
  ADD COLUMN IF NOT EXISTS fabric_area NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fabric_quantity_mtr NUMERIC,
  ADD COLUMN IF NOT EXISTS lining_type TEXT,
  ADD COLUMN IF NOT EXISTS lining_fabric TEXT,
  ADD COLUMN IF NOT EXISTS lining_quantity NUMERIC,
  ADD COLUMN IF NOT EXISTS lining_price NUMERIC,
  ADD COLUMN IF NOT EXISTS lining_total NUMERIC,
  ADD COLUMN IF NOT EXISTS part NUMERIC,
  ADD COLUMN IF NOT EXISTS measurement_unit TEXT,
  ADD COLUMN IF NOT EXISTS gst_percent NUMERIC;

NOTIFY pgrst, 'reload schema';
