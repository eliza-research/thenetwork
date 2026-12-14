import { describe, expect, test } from "vitest";
import { pickGigToClose } from "../src/gigs.ts";

describe("net-pick-gig-close-unicode-title", () => {
  test("net-pick-gig-close-unicode-title", () => {
    const open = [{ id: "g1", title: "Cafe Mover" }, { id: "g2", title: "Dog Walker" }] as never[]; expect(pickGigToClose("café mover", open)?.id).toBe("g1");
    const open2 = [{ id: "g1", title: "Cafe Mover" }] as never[]; expect(pickGigToClose("cafe mover", open2)?.id).toBe("g1");
  });
});
