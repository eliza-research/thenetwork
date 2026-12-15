import { describe, expect, test } from "vitest";
import { pickGigToClose } from "../src/gigs.ts";

describe("net-pick-gig-duplicate-row", () => {
  test("net-pick-gig-duplicate-row", () => {
    const gig = (id: string) => ({ id, title: "Weekend barista" }) as never;
    expect(pickGigToClose("close the weekend barista gig", [gig("g1"), gig("g1")])?.id).toBe("g1");
    expect(pickGigToClose("close the weekend barista gig", [gig("g1"), gig("g2")])).toBeUndefined();
    expect(pickGigToClose("close the gig", [gig("g1"), gig("g1")])?.id).toBe("g1"); expect(pickGigToClose("close the gig", [gig("g1"), gig("g2")])).toBeUndefined();
    expect(pickGigToClose("cancel the weekend barista gig", [gig("g1"), gig("g1")])?.id).toBe("g1");
  });
});
