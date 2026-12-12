import { describe, expect, it } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

describe("cleaner gig category", () => {
  it("reads cleaner and cleaning gigs as labor_moving, like handyman", () => {
    expect(parseGigPosting("need 2 cleaners in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
    expect(parseGigPosting("need a cleaner in Brooklyn, $50/hr").category).toBe("labor_moving");
    expect(parseGigPosting("need cleaning help in Brooklyn, $50/hr").category).toBe("labor_moving");
  });

  it("keeps existing categories as they were", () => {
    expect(parseGigPosting("need 2 handymen in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
    expect(parseGigPosting("need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  });
});
