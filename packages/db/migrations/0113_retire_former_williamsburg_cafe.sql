update platform.venues
set status = 'closed_permanent', open_event_eligible = false, hours = '[]'::jsonb, updated_at = now()
where id = 'nyc-devocion-williamsburg'
  and city = 'nyc'
  and source = 'curated'
  and address = '69 Grand St, Brooklyn, NY 11249'
  and (status <> 'closed_permanent' or open_event_eligible or hours <> '[]'::jsonb);
