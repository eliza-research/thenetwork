import { describe, expect, test } from "vitest";
import { noiseLevelFromDb, venueStatusFromDb } from "../src/venue-store.ts";

describe("plat-venue-status-padded", () => {
  test("plat-venue-status-padded", () => {
    expect(venueStatusFromDb(" Closed_Permanent ")).toBe("closed_permanent");
    expect(venueStatusFromDb("closed-permanent")).toBe("closed_permanent");
    expect(venueStatusFromDb("active")).toBe("active");
    expect(noiseLevelFromDb(" Loud ")).toBe("loud");
  });
});
