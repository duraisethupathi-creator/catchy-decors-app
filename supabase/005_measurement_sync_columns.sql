SELECT
    current_database() AS database_name,
    current_schema() AS schema_name;

SELECT column_name
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'measurements'
  AND column_name IN (
    'fabric_quantity_mtr',
    'fabric_type',
    'fabric_area',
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
