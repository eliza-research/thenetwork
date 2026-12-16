import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";

test("a lorimer gig reads like a carpenter gig", () => {
  expect(isGigCommand("need a lorimer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 lorimers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lorimers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two lorimers?")).toBe(false);
  expect(parseGigPosting("post a gig: need a lorimer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need two lorimers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("a lorimer offering work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a lorimer offering bit and spur work")).toMatchObject({ side: "offering", category: "labor_moving" });
  expect(classify("I'm a lorimer offering bit and spur work").desireId).toBe("offer_local_service");
});
