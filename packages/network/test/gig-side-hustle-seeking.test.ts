import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("parseNaturalGigIntent side hustle", () => {
  test("a side hustle or timed extra-money need reads as seeking, like a side gig", () => {
    expect(parseNaturalGigIntent("I'm looking for a side gig")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I'm looking for a side hustle")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I need extra money this weekend")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("want some extra cash tomorrow")?.side).toBe("seeking");
  });

  test("naming an existing side hustle is not seeking one", () => {
    expect(parseNaturalGigIntent("my side hustle is photography")).toBeUndefined();
    expect(parseNaturalGigIntent("extra money is tight this month")).toBeUndefined();
  });
});
