import { describe, expect, test } from "vitest";
import { noiseLevelFromDb, venueStatusFromDb } from "../src/venue-store.ts";

describe("plat-venue-status-padded-case", () => {
  test("plat-venue-status-padded-case", () => {
    expect(venueStatusFromDb(" Closed_Permanent ")).toBe("closed_permanent"); expect(noiseLevelFromDb(" LOUD ")).toBe("loud");
    expect(venueStatusFromDb("active")).toBe("active"); expect(venueStatusFromDb("mystery")).toBe("active");
  });
});
