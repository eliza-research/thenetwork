import { describe, expect, test } from "vitest";
import { pickGigToClose } from "../src/gigs.ts";

describe("net-pick-gig-unicode", () => {
  test("net-pick-gig-unicode", () => {
    const open = [{ title: "Café mural" }, { title: "Dog walking" }] as never[];
    expect(pickGigToClose("café", open)?.title).toBe("Café mural");
    expect(pickGigToClose("x", [{ title: "X sign" }, { title: "Dog walking" }] as never[])?.title).toBe("X sign");
    expect(pickGigToClose("cafe\u0301", open)?.title).toBe("Café mural");
  });
});
