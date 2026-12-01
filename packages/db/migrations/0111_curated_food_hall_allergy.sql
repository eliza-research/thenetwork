update platform.venues
set severe_allergen_safe = false, updated_at = now()
where source = 'curated'
  and category = 'food_hall'
  and severe_allergen_safe
  and id in (
    'sf-ferry-building',
    'nyc-moynihan-food-hall',
    'la-grand-central-market',
    'la-original-farmers-market',
    'mia-1800-lucky'
  );
