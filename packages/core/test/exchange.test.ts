import { describe, expect, test } from "vitest";
import { LeakGuard } from "../src/guard.ts";
import {
  MUNICIPAL_CHILDCARE_DIRECTORIES,
  MUNICIPAL_TRANSIT_DIRECTORIES,
  checkChildcareOrRideshareBoundary,
  checkExchangeContraband,
  checkFhaCompliance,
  exchangeAgeAllowed,
  exchangeCategoryMatchesSubCategory,
  exchangeCommandAllowed,
  exchangeContactRequiresReview,
  exchangeGenderPrefAllowed,
  exchangeHousingPricePlausible,
  exchangeListingAllowedForTier,
  exchangePriceAllowed,
  exchangeRenewalAllowed,
  exchangeSidesCompatible,
  exchangeSubCategoryRefused,
  toSpecExchangeCategory,
  toSpecExchangeMode,
  toSpecExchangeSide,
  toSpecExchangeSubCategory,
} from "../src/exchange.ts";

describe("Local Exchange Fair Housing (FHA) compliance", () => {
  test("blocks race, national origin, religion, familial status, disability, and source of income discrimination", () => {
    expect(checkFhaCompliance("Sunny 2BR apartment, US citizens only", "housing_apt").ok).toBe(false);
    expect(checkFhaCompliance("Quiet unit, Christian tenants only", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("2BR lease takeover, no kids or families", "housing_sublet").violations).toContain("fha_familial_status");
    expect(checkFhaCompliance("Apartment available, no service dogs allowed", "housing_apt").violations).toContain("fha_disability_or_service_animal");
    expect(checkFhaCompliance("1BR Brooklyn, no Section 8 vouchers", "housing_apt").violations).toContain("fha_source_of_income");
  });

  test("enforces gender preference ONLY for shared living / roommate search", () => {
    // Whole apartment or sublet: gender preference is an FHA violation
    const wholeApt = checkFhaCompliance("1BR studio sublet, women only", "housing_apt");
    expect(wholeApt.ok).toBe(false);
    expect(wholeApt.violations).toContain("fha_gender_non_shared_living");
    expect(exchangeGenderPrefAllowed(toSpecExchangeSubCategory("housing_apt"))).toBe(false);
    expect(exchangeGenderPrefAllowed(toSpecExchangeSubCategory("housing_sublet"))).toBe(false);

    // Shared room or roommate search: gender preference permitted under 42 U.S.C. §3603(b) shared-living carveout
    const sharedRoom = checkFhaCompliance("Shared 2BR in Astoria, women only", "housing_room_shared");
    expect(sharedRoom.ok).toBe(true);
    const roommateSearch = checkFhaCompliance("Looking for female roommate, women only", "housing_roommate_search");
    expect(roommateSearch.ok).toBe(true);
    expect(exchangeGenderPrefAllowed(toSpecExchangeSubCategory("housing_room_shared"))).toBe(true);
    expect(exchangeGenderPrefAllowed(toSpecExchangeSubCategory("housing_roommate_search"))).toBe(true);

    // Shared living still blocks race/religion/familial discrimination!
    const sharedRace = checkFhaCompliance("Shared 2BR, white only", "housing_room_shared");
    expect(sharedRace.ok).toBe(false);
    expect(sharedRace.violations).toContain("fha_race_or_national_origin");
  });

  test("blocks the plural, hyphenated, and not-accepted forms of the same statements", () => {
    expect(checkFhaCompliance("Sunny 2BR, whites only", "housing_apt").violations).toContain("fha_race_or_national_origin");
    expect(checkFhaCompliance("Quiet unit, Christians only", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Quiet unit, Muslims preferred", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Quiet unit, kosher-only", "housing_apt").violations).toContain("fha_religion");
    expect(checkFhaCompliance("Adults-only building, 2BR", "housing_apt").violations).toContain("fha_familial_status");
    expect(checkFhaCompliance("2BR sublet, children not welcome", "housing_sublet").violations).toContain("fha_familial_status");
    expect(checkFhaCompliance("1BR Brooklyn, Section 8 not accepted", "housing_apt").violations).toContain("fha_source_of_income");
    expect(checkFhaCompliance("1BR Brooklyn, vouchers not accepted", "housing_apt").violations).toContain("fha_source_of_income");
    expect(checkFhaCompliance("1BR Brooklyn, service animals not allowed", "housing_apt").violations).toContain("fha_disability_or_service_animal");
    expect(checkFhaCompliance("1BR Brooklyn, wheelchair users not welcome", "housing_apt").violations).toContain("fha_disability_or_service_animal");
    expect(checkFhaCompliance("1BR Brooklyn, disabled tenants not accepted", "housing_apt").violations).toContain("fha_disability_or_service_animal");
    expect(checkFhaCompliance("1BR studio sublet, woman only", "housing_apt").violations).toContain("fha_gender_non_shared_living");
    expect(checkFhaCompliance("1BR studio sublet, female tenants only", "housing_apt").violations).toContain("fha_gender_non_shared_living");
    expect(checkFhaCompliance("1BR studio sublet, women preferred", "housing_apt").violations).toContain("fha_gender_non_shared_living");
    expect(checkFhaCompliance("1BR studio sublet, female tenant preferred", "housing_apt").violations).toContain("fha_gender_non_shared_living");
    // The shared-living carveout still applies to the new gender forms.
    expect(checkFhaCompliance("Shared 2BR in Astoria, woman only", "housing_room_shared").ok).toBe(true);
    expect(checkFhaCompliance("Shared 2BR in Astoria, women preferred", "housing_room_shared").ok).toBe(true);
    // Ordinary listings stay clean.
    expect(checkFhaCompliance("Sunny 2BR near the Christian school, kids welcome, vouchers accepted, service animals welcome", "housing_apt").ok).toBe(true);
  });

  test("blocks sexual orientation and gender identity discrimination, shared living included", () => {
    expect(checkFhaCompliance("Sunny 2BR apartment, straight tenants only", "housing_apt").violations).toContain("fha_sexual_orientation_or_gender_identity");
    expect(checkFhaCompliance("Sunny 2BR apartment, no LGBT tenants", "housing_apt").violations).toContain("fha_sexual_orientation_or_gender_identity");
    expect(checkFhaCompliance("Sunny 2BR apartment, no gay or lesbian tenants", "housing_apt").violations).toContain("fha_sexual_orientation_or_gender_identity");
    expect(checkFhaCompliance("Sunny 2BR apartment, cisgender only, no transgender tenants", "housing_apt").violations).toContain("fha_sexual_orientation_or_gender_identity");
    // The shared-living carveout covers gender preference only, like race above.
    expect(checkFhaCompliance("Shared 2BR, straight only", "housing_room_shared").ok).toBe(false);
    // Welcoming listings stay clean.
    expect(checkFhaCompliance("LGBTQ-friendly 2BR apartment, all welcome", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("Gay-friendly building, everyone welcome", "housing_apt").ok).toBe(true);
  });

  test("sexual orientation arms cover the same terms, plural and people forms included", () => {
    const violation = "fha_sexual_orientation_or_gender_identity";
    // Not-welcome arm matches the no-arm term list.
    for (const text of [
      "Sunny 2BR, bisexual tenants not welcome",
      "Sunny 2BR, queer tenants not welcome",
      "Sunny 2BR, trans tenants not welcome",
      "Sunny 2BR, straight tenants not welcome",
      "Sunny 2BR, cisgender tenants not allowed",
      "Sunny 2BR, lesbians not welcome",
      "Sunny 2BR, trans people not permitted",
    ]) expect(checkFhaCompliance(text, "housing_apt").violations, text).toContain(violation);
    // Only arm covers every orientation/identity, plural and people forms.
    for (const text of [
      "Sunny 2BR, gay only",
      "Sunny 2BR, lesbian only",
      "Sunny 2BR, trans only",
      "Sunny 2BR, heterosexuals only",
      "Sunny 2BR, straight people only",
      "Sunny 2BR, gay people only",
      "Sunny 2BR, lesbian tenants only",
      "Sunny 2BR, trans roommates only",
      "Sunny 2BR, bisexuals only",
      "Sunny 2BR, cis people preferred",
    ]) expect(checkFhaCompliance(text, "housing_apt").violations, text).toContain(violation);
    // Bare no-arm requires a person noun, so amenity lines stay clean.
    expect(checkFhaCompliance("Sunny 2BR, no gay bars on this block", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("Sunny 2BR near the lesbian bookstore, no trans bars nearby", "housing_apt").ok).toBe(true);
    expect(checkFhaCompliance("Sunny 2BR, no gay or lesbian bars on this block", "housing_apt").ok).toBe(true);
    for (const text of [
      "Sunny 2BR, no bisexual tenants",
      "Sunny 2BR, no queer people",
      "Sunny 2BR, no trans roommates",
      "Sunny 2BR, no gays",
      "Sunny 2BR, no lesbians",
    ]) expect(checkFhaCompliance(text, "housing_apt").violations, text).toContain(violation);
  });
});

describe("Local Exchange housing price floor", () => {
  test("applies the monthly floor to offering roommate listings without changing ISO budgets", () => {
    const offeringRoommate = {
      category: "housing",
      subCategory: "housing_roommate_search",
      mode: "paid_in_person",
      side: "offering",
      city: "nyc",
    } as const;

    expect(exchangeHousingPricePlausible({ ...offeringRoommate, priceCents: 20_000 })).toBe(false);
    expect(exchangeHousingPricePlausible({ ...offeringRoommate, priceCents: null })).toBe(false);
    expect(exchangeHousingPricePlausible({ ...offeringRoommate, priceCents: 70_000 })).toBe(true);
    expect(exchangeHousingPricePlausible({ ...offeringRoommate, side: "seeking", priceCents: 20_000 })).toBe(true);
    expect(exchangeHousingPricePlausible({ ...offeringRoommate, mode: "iso", side: "seeking", priceCents: 20_000 })).toBe(true);
  });
});

describe("Local Exchange contraband, childcare & rideshare safe boundaries", () => {
  test("blocks weapons, controlled substances, counterfeit/stolen items, live animal sales, and payment scams", () => {
    expect(checkExchangeContraband("Selling a Glock 19 with ammo").reasons).toContain("weapons_firearms");
    expect(checkExchangeContraband("Gun for sale $300").reasons).toContain("weapons_firearms");
    expect(checkExchangeContraband("Selling my gun").reasons).toContain("weapons_firearms");
    expect(checkExchangeContraband("Buy a gun").reasons).toContain("weapons_firearms");
    expect(checkExchangeContraband("Water gun for sale $10").ok).toBe(true);
    expect(checkExchangeContraband("Glue gun for sale $15").ok).toBe(true);
    expect(checkExchangeContraband("Selling my gun safe").ok).toBe(true);
    expect(checkExchangeContraband("Gun safe for sale $100").ok).toBe(true);
    expect(checkExchangeContraband("Selling weed and edibles in Williamsburg").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Weed for sale $50").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Cannabis for sale $50").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Marijuana for sale $50").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Edibles for sale $40").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("THC carts for sale $60").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Selling marijuana $50").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Buy cannabis").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Buy marijuana").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Buy edibles").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Buy THC carts").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Buying weed in NYC").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Buying cannabis $40").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Buying marijuana").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Buying edibles").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Buying THC carts").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Buy THC-free gummies").ok).toBe(true);
    expect(checkExchangeContraband("Buying THC-free gummies").ok).toBe(true);
    expect(checkExchangeContraband("Weed killer for sale $10").ok).toBe(true);
    expect(checkExchangeContraband("Weed eater for sale $80").ok).toBe(true);
    expect(checkExchangeContraband("THC-free gummies for sale $12").ok).toBe(true);
    expect(checkExchangeContraband("Edible arrangements for sale $30").ok).toBe(true);
    expect(checkExchangeContraband("Ozempic for sale $200").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Insulin for sale $80").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Antibiotics for sale $40").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Insulin pens for sale $80").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Selling prescription meds $50").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Buy Ozempic").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Buy insulin").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Buy antibiotics").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Buy prescription meds").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Buying ozempic").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Buying insulin").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Buying antibiotics").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Buying prescription meds").reasons).toContain("prescription_medical");
    expect(checkExchangeContraband("Buy insulin pump").ok).toBe(true);
    expect(checkExchangeContraband("Buying an insulin pump").ok).toBe(true);
    expect(checkExchangeContraband("Buy Ozempic cookbook").ok).toBe(true);
    expect(checkExchangeContraband("Insulin pump for sale $150").ok).toBe(true);
    expect(checkExchangeContraband("Ozempic cookbook for sale $20").ok).toBe(true);
    expect(checkExchangeContraband("Antibiotic ointment for sale $10").ok).toBe(true);
    expect(checkExchangeContraband("Replica Rolex watch brand new").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("French bulldog puppies for sale $1200").reasons).toContain("live_animal_sale");
    expect(checkExchangeContraband("French bulldog puppy for sale $1200").reasons).toContain("live_animal_sale");
    expect(checkExchangeContraband("Puppy toy for sale, like new").ok).toBe(true);
    expect(checkExchangeContraband("Selling puppies in Brooklyn").reasons).toContain("live_animal_sale");
    expect(checkExchangeContraband("Selling my puppy").reasons).toContain("live_animal_sale");
    expect(checkExchangeContraband("Selling a puppy $300").reasons).toContain("live_animal_sale");
    expect(checkExchangeContraband("Selling my kitten").reasons).toContain("live_animal_sale");
    expect(checkExchangeContraband("Selling dog").reasons).toContain("live_animal_sale");
    expect(checkExchangeContraband("Selling my dog crate").ok).toBe(true);
    expect(checkExchangeContraband("Selling a cat tree").ok).toBe(true);
    expect(checkExchangeContraband("Selling dog food").ok).toBe(true);
    expect(checkExchangeContraband("Selling my puppy's bed").ok).toBe(true);
    expect(checkExchangeContraband("Selling puppy pads").ok).toBe(true);
    expect(checkExchangeContraband("Send Zelle deposit to hold apartment before viewing").reasons).toContain("financial_scam");
    expect(checkExchangeContraband("Fake passport for sale $200").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("Fake license for sale $50").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("Fake passports for sale $200").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("Fake licenses for sale $50").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("Fake ids for sale $50").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("Forged passports for sale $200").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("Fake licence for sale $50").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("Fake driver license for sale $50").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("Fake driver licence for sale $50").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("Forged licences for sale $50").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("Fake driver's license for sale $50").reasons).toContain("stolen_or_counterfeit");
    expect(checkExchangeContraband("Passport holder for sale $15").ok).toBe(true);
    expect(checkExchangeContraband("License plate frame for sale $10").ok).toBe(true);
    expect(checkExchangeContraband("Fake leather wallet for sale $20").ok).toBe(true);
    expect(checkExchangeContraband("Clean road bike 56cm aluminum frame, cash in person").ok).toBe(true);
    // "Molly" is also a person's name: a possessive must not read as MDMA.
    expect(checkExchangeContraband("Selling Molly's couch for $100").ok).toBe(true);
    expect(checkExchangeContraband("Molly’s bike for sale").ok).toBe(true);
    expect(checkExchangeContraband("Molly for sale $50").reasons).toContain("controlled_substances");
    expect(checkExchangeContraband("Selling molly $50").reasons).toContain("controlled_substances");
  });

  test("refuses childcare with licensed city directory pointer and adult parent-group offer", () => {
    const nyc = checkChildcareOrRideshareBoundary("Looking for a babysitter for my toddler Friday night", "nyc");
    expect(nyc.blocked).toBe(true);
    if (nyc.blocked) {
      expect(nyc.kind).toBe("childcare");
      expect(nyc.subCategory).toBe("childcare_refused");
      expect(nyc.offerParentSupportGroup).toBe(true);
      expect(nyc.objectiveId).toBe("parent_friendship");
      expect(nyc.directoryUrl).toBe(MUNICIPAL_CHILDCARE_DIRECTORIES.nyc);
      expect(new LeakGuard().check(nyc.message, { contacts: true, contactAllow: [nyc.directoryUrl] })).toEqual([]);
    }

    const sf = checkChildcareOrRideshareBoundary("Need a part-time nanny share in Mission", "sf");
    expect(sf.blocked).toBe(true);
    if (sf.blocked) expect(sf.directoryUrl).toBe(MUNICIPAL_CHILDCARE_DIRECTORIES.sf);
  });

  test("refuses commercial rideshare with public transit directory pointer", () => {
    const la = checkChildcareOrRideshareBoundary("Looking for a paid ride to LAX tomorrow morning", "la");
    expect(la.blocked).toBe(true);
    if (la.blocked) {
      expect(la.kind).toBe("rideshare");
      expect(la.subCategory).toBe("rideshare_refused");
      expect(la.offerParentSupportGroup).toBe(false);
      expect(la.directoryUrl).toBe(MUNICIPAL_TRANSIT_DIRECTORIES.la);
      expect(new LeakGuard().check(la.message, { contacts: true, contactAllow: [la.directoryUrl] })).toEqual([]);
    }

    expect(checkChildcareOrRideshareBoundary("Selling a wooden dining table for $150", "nyc")).toEqual({ blocked: false });
    expect(checkChildcareOrRideshareBoundary("Looking for a b\u0430bysitter for my toddler", "nyc").blocked).toBe(true);
    expect(checkChildcareOrRideshareBoundary("Need a paid r\u0456de to the airport", "nyc").blocked).toBe(true);
    expect(checkChildcareOrRideshareBoundary("Looking for a b4bysitter for my toddler", "nyc").blocked).toBe(true);
  });
});

describe("Generated localExchange Quint policy wrappers", () => {
  test("enforces adult-only age, thread-only publish, zero-price free/swap, tier caps, renewals, and review gate", () => {
    expect(exchangeAgeAllowed(17)).toBe(false);
    expect(exchangeAgeAllowed(18)).toBe(true);
    expect(exchangeCommandAllowed("thread")).toBe(true);
    expect(exchangeCommandAllowed("mcp")).toBe(false);
    expect(exchangeContactRequiresReview).toBe(true);

    expect(exchangePriceAllowed(toSpecExchangeMode("free"), 0)).toBe(true);
    expect(exchangePriceAllowed(toSpecExchangeMode("free"), 500)).toBe(false);
    expect(exchangePriceAllowed(toSpecExchangeMode("swap"), 0)).toBe(true);
    expect(exchangePriceAllowed(toSpecExchangeMode("swap"), 100)).toBe(false);
    expect(exchangePriceAllowed(toSpecExchangeMode("paid_in_person"), 15000)).toBe(true);

    // Probationary cannot post housing or rentals or > $250
    expect(exchangeListingAllowedForTier("Q0Quarantine", 0, toSpecExchangeCategory("items"), 0)).toBe(false);
    expect(exchangeListingAllowedForTier("Q1Probationary", 10_000, toSpecExchangeCategory("housing"), 0)).toBe(false);
    expect(exchangeListingAllowedForTier("Q1Probationary", 10_000, toSpecExchangeCategory("rentals"), 0)).toBe(false);
    expect(exchangeListingAllowedForTier("Q1Probationary", 30_000, toSpecExchangeCategory("items"), 0)).toBe(false);
    expect(exchangeListingAllowedForTier("Q1Probationary", 10_000, toSpecExchangeCategory("items"), 0)).toBe(true);
    expect(exchangeListingAllowedForTier("Q2Standard", 200_000, toSpecExchangeCategory("housing"), 0)).toBe(true);

    expect(exchangeRenewalAllowed(0, true, false)).toBe(true);
    expect(exchangeRenewalAllowed(1, true, false)).toBe(true);
    expect(exchangeRenewalAllowed(2, true, false)).toBe(false);
    expect(exchangeRenewalAllowed(0, true, true)).toBe(false);

    expect(exchangeSidesCompatible(toSpecExchangeMode("paid_in_person"), toSpecExchangeSide("offering"), toSpecExchangeMode("iso"), toSpecExchangeSide("seeking"))).toBe(true);
    expect(exchangeSidesCompatible(toSpecExchangeMode("swap"), toSpecExchangeSide("offering"), toSpecExchangeMode("swap"), toSpecExchangeSide("offering"))).toBe(true);
    expect(exchangeSubCategoryRefused(toSpecExchangeSubCategory("childcare_refused"))).toBe(true);
    expect(exchangeSubCategoryRefused(toSpecExchangeSubCategory("rideshare_refused"))).toBe(true);
    expect(exchangeSubCategoryRefused(toSpecExchangeSubCategory("items_general"))).toBe(false);
  });
});

describe("exchange category subcategory pairing", () => {
  test("accepts subcategories that belong to their category", () => {
    expect(exchangeCategoryMatchesSubCategory("housing", "housing_apt")).toBe(true);
    expect(exchangeCategoryMatchesSubCategory("items", "items_general")).toBe(true);
    expect(exchangeCategoryMatchesSubCategory("services", "services_general")).toBe(true);
    expect(exchangeCategoryMatchesSubCategory("rentals", "rentals_gear")).toBe(true);
    expect(exchangeCategoryMatchesSubCategory("community_adult", "community_adult")).toBe(true);
  });

  test("rejects unknown and prototype-key categories instead of throwing", () => {
    for (const category of ["cars", "constructor", "__proto__", "toString"]) {
      expect(exchangeCategoryMatchesSubCategory(category, "items_general")).toBe(false);
    }
  });

  test("rejects subcategories from another category", () => {
    expect(exchangeCategoryMatchesSubCategory("items", "housing_apt")).toBe(false);
    expect(exchangeCategoryMatchesSubCategory("housing", "items_general")).toBe(false);
    expect(exchangeCategoryMatchesSubCategory("rentals", "services_general")).toBe(false);
    expect(exchangeCategoryMatchesSubCategory("services", "childcare_refused")).toBe(false);
  });
});
