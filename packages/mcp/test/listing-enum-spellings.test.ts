import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

const host = defaultApps().ntwrk;
const about = "I like meeting neighbours for walks and shared meals nearby.";
const listing = (over: Record<string, unknown> = {}) => ({
  side: "offering", category: "housing", mode: "free",
  title: "Spare room near the park", summary: "A quiet spare room for a short stay.",
  ...over,
});

describe("checkArgs listing enum spellings", () => {
  test("case, space and hyphen spellings fold to the canonical enum values", () => {
    const checked = checkArgs("submit_profile", {
      about,
      listing: listing({
        side: "Offering", category: "Community-Adult", mode: "Paid in person",
        subCategory: "Community Adult", priceCents: 5000,
      }),
    }, [], host);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.profileExtras?.listingDraft).toMatchObject({
        side: "offering", category: "community_adult", mode: "paid_in_person",
        subCategory: "community_adult",
      });
    }
  });

  test("canonical values still pass and unknown or mismatched values still fail", () => {
    expect(checkArgs("submit_profile", { about, listing: listing() }, [], host).ok).toBe(true);
    expect(checkArgs("submit_profile", { about, listing: listing({ side: "giving" }) }, [], host).ok).toBe(false);
    expect(checkArgs("submit_profile", {
      about, listing: listing({ category: "housing", subCategory: "items-free" }),
    }, [], host).ok).toBe(false);
    expect(checkArgs("submit_profile", {
      about, listing: listing({ mode: "FREE", priceCents: 5000 }),
    }, [], host).ok).toBe(false);
  });
});
