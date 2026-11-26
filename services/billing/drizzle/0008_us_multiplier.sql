-- US prices are a multiple of the vendor rate. Each stored flat price becomes the multiplier that
-- keeps the base US prefix (+1, $0.006 per minute) at that price.
UPDATE "billing"."price_lists"
SET "prices" = jsonb_set(
  "prices",
  '{usage}',
  (("prices"->'usage') - 'usPerMinute')
    || jsonb_build_object(
      'usMultiplier',
      trim_scale(round((("prices"->'usage')->>'usPerMinute')::numeric / 0.006, 4))::text
    )
)
WHERE ("prices"->'usage') ? 'usPerMinute';
