# Severe-allergy eligibility at curated food halls

The launch catalog represents each market as a single venue. The five markets below list independent kitchens or merchants. A menu option at one merchant does not establish allergy handling for the marketplace that the ranking path suggests.

- The Ferry Building publishes individual merchant listings and accessible parking and restrooms. Mariposa documents its own gluten controls and warns that its products can contain other allergens. [Marketplace information](https://www.ferrybuildingmarketplace.com/visit/) · [Merchant policy](https://www.mariposabaking.com/pages/faq)
- Moynihan publishes a directory of food outlets within the train hall. [Official dining directory](https://moynihantrainhall.nyc/directory-categories/dine/)
- Grand Central Market lists more than 40 vendors. Ramen Hood's public vendor listing identifies soy in its faux eggs. [Market information](https://grandcentralmarket.com/visit-the-market/) · [Vendor listing](https://grandcentralmarket.com/vendor/ramen-hood/)
- The Original Farmers Market lists its distinct merchants by location and category. [Official merchant directory](https://farmersmarketla.com/directory/)
- 1-800-Lucky publishes menus for separate stands. Several dishes list shrimp, shellfish or eggs. [Official menu](https://1800lucky.com/miami-wynwood-1-800-lucky-food-menu-624067)

The existing [venue rule](../../spec/venueSelection.md) requires an affirmative catalog value for a severe-allergy request. Clear the unverified value at these five venues in both the seed records and installed curated rows. Migration 0111 changes only those rows and runs without further writes when reapplied. The generated rule stays the same.

Run the seeded PostgreSQL ranker case with `REQUIRE_PG=1` and `pnpm exec vitest run --configLoader runner packages/platform/test/venues-five-cities.pg.test.ts`. The comparison uses the same 13:00 local time, adult scope, and budget in each city. Before the correction, all five markets ranked for the severe-allergy request. After the correction, all five still ranked for the neutral request and zero ranked when the request required severe-allergy handling. The fixture restores the old flags and exercises the migration twice. It uses no model or commercial provider.
