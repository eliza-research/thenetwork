import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a glover gig reads like a tailor gig", () => {
  expect(isGigCommand("need a glover in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a glover?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 glovers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("post a gig: need two glovers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a glover offering work routes like a tailor offering work", () => {
  expect(parseNaturalGigIntent("I'm a glover offering custom gloves")).toMatchObject({
    side: "offering", category: "creative",
  });
  expect(classify("I'm a glover offering custom gloves").desireId).toBe("offer_local_service");
});
