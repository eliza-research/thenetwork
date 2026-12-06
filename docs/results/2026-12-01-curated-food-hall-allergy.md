# Curated food hall eligibility

The launch catalog represents each market as a single venue. The five markets below list independent kitchens or merchants. A menu option at one merchant does not establish allergy handling for the marketplace that the ranking path suggests.

- The Ferry Building publishes individual merchant listings and accessible parking and restrooms. Mariposa documents its own gluten controls and warns that its products can contain other allergens. [Marketplace information](https://www.ferrybuildingmarketplace.com/visit/) · [Merchant policy](https://www.mariposabaking.com/pages/faq)
- Moynihan publishes a directory of food outlets within the train hall. [Official dining directory](https://moynihantrainhall.nyc/directory-categories/dine/)
- Grand Central Market lists more than 40 vendors. Ramen Hood's public vendor listing identifies soy in its faux eggs. [Market information](https://grandcentralmarket.com/visit-the-market/) · [Vendor listing](https://grandcentralmarket.com/vendor/ramen-hood/)
- The Original Farmers Market lists its distinct merchants by location and category. [Official merchant directory](https://farmersmarketla.com/directory/)
- 1-800-Lucky publishes menus for separate stands. Several dishes list shrimp, shellfish or eggs. [Official menu](https://1800lucky.com/miami-wynwood-1-800-lucky-food-menu-624067)

The existing [venue rule](../../spec/venueSelection.md) requires an affirmative catalog value for a severe-allergy request. Clear the unverified value at these five venues in both the seed records and installed curated rows. Migration 0111 changes only those rows and runs without further writes when reapplied. The generated rule stays the same.

Run the seeded PostgreSQL ranker case with `REQUIRE_PG=1` and `pnpm exec vitest run --configLoader runner packages/platform/test/venues-five-cities.pg.test.ts`. The comparison uses the same 13:00 local time, adult scope, and budget in each city. Before the correction, all five markets ranked for the severe-allergy request. After the correction, all five still ranked for the neutral request and zero ranked when the request required severe-allergy handling. The fixture restores the old flags and exercises the migration twice. It uses no model or commercial provider.

## Night music at 1-800-Lucky

The venue publishes a weekly DJ schedule. The Wynwood district describes
nightly music and dancing around 21:00. The operator homepage publishes
happy-hour times separately. [Venue events](https://1800lucky.com/miami-wynwood-1-800-lucky-events-weekly) · [District listing](https://wynwoodmiami.com/businesses/1-800-lucky/)

The 21:00 Miami request for three adults previously ranked the venue. The
same request now excludes it under the existing group night-music rule.
The 13:00 request still ranks it. Migration 0111 sets the exact curated
venue's flag and a repeat applies no further writes. The disposable
PostgreSQL test uses Thursday, November 19, 2026, and executes the same
production ranker. It uses no venue provider or model.

## Published access spot checks in five cities

These are operator and local authority records consulted on December 1,
2026. They describe the named venue, facility, or scheduled event.

| City | Venue and source coverage |
| --- | --- |
| San Francisco | Ferry Building documents drop-off curb cuts and accessible public restrooms. The building hours and tenant hours differ. [Operator visit guide](https://www.ferrybuildingmarketplace.com/visit/) |
| New York | Eataly publishes wheelchair accessibility for its stores. A Flatiron family class allowed children age four and older with an adult. That source covers the class and its supervision rule. [Operator FAQ](https://www.eataly.com/customer-service/faq.html) · [Class admission](https://www.eataly.com/us_en/classes-and-events/nyc-flatiron/family-fun-pasta-making-class-tickets-1367765446269) |
| Los Angeles | Grand Central Market publishes public hours and street and parking addresses. Its accessibility page covers the website. Physical access at the selected indoor meeting point needs a venue-level check. [Operator visit guide](https://grandcentralmarket.com/visit-the-market/) · [Website accessibility](https://grandcentralmarket.com/accessibility/) |
| Chicago | The market documents two approaches and promotes a Saturday program for children. The transit authority verifies accessibility at Ogilvie Transportation Center. The approach from the transit station to the specific market meeting point needs a venue-level check. [Market directions](https://frenchmarketchicago.com/about/) · [Market program](https://frenchmarketchicago.com/) · [Transit access guide](https://metra.com/sites/default/files/inline-files/ADA%20Riders%20Guide%20January%202023.pdf) |
| Miami | The district confirms the 1-800-Lucky address and the evening program. Its operator accessibility page describes the website. Physical access and ordinary daytime admission for unaccompanied teens still need venue-level verification. [District listing](https://wynwoodmiami.com/businesses/1-800-lucky/) · [Website accessibility](https://1800lucky.com/accessibility-page-01) |

## Halal requests need kitchen evidence

The catalog record for each of these markets names the food hall. The
published sources identify multiple kitchens and leave halal preparation
unverified at the selected stall.

- At the Ferry Building, the marketplace publishes its current tenant
  directory. Foodwise documented halal chicken from the former outdoor
  SF Chickenbox stall and subsequently confirmed the stall closed.
  [Tenant directory](https://www.ferrybuildingmarketplace.com/shops_categories/restaurants-cafes/) · [Former stall](https://foodwise.org/articles/sf-chickenboxs-fried-chicken-sandwiches-are-a-love-letter-to-san-francisco/) · [Closure](https://foodwise.org/articles/sf-chickenbox-says-goodbye/)
- At Grand Central Market, Ramen Hood identifies its stall and vegan menu.
  Lucky Bird names its chicken supplier on the exact market menu. These
  are menu claims for individual stalls. [Ramen Hood location](https://ramenhood.com/contact) · [Ramen Hood menu](https://ramenhood.com/menu-1) · [Lucky Bird menu](https://www.luckybirdla.com/menu-gcm)
- At 1-800-Lucky, the operator publishes separate menus for the Wynwood
  kitchens. The loaded menus give ingredients without a halal preparation
  assurance. [Operator menus](https://1800lucky.com/miami-wynwood-1-800-lucky-food-menu-624067)

All three hall records previously ranked for the Thursday 13:00 local
halal request. With the seed and stored flag corrected, they are excluded
by that request and still rank for the neutral request. Migration 0111
touches only the three curated food halls. The PostgreSQL fixture restores
the old flags, shows that the same requests rank again, then applies the
migration twice and checks that the second run makes no further writes.
