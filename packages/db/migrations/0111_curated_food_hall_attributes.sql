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

update platform.venues
set live_music_at_night = true, updated_at = now()
where source = 'curated'
  and category = 'food_hall'
  and id = 'mia-1800-lucky'
  and not live_music_at_night;

update platform.venues
set halal_friendly = false, updated_at = now()
where source = 'curated'
  and category = 'food_hall'
  and halal_friendly
  and id in ('sf-ferry-building', 'la-grand-central-market', 'mia-1800-lucky');
