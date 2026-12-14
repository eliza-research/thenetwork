import { describe, expect, test } from "vitest";
import { noiseLevelFromDb, venueStatusFromDb } from "../src/venue-store.ts";

describe("plat-venue-db-spelling-normalise", () => {
  test("plat-venue-db-spelling-normalise", () => {
    expect(venueStatusFromDb(" Closed-Permanent ")).toBe("closed_permanent"); expect(venueStatusFromDb("mystery")).toBe("suspect_closed");
    expect(venueStatusFromDb("active")).toBe("active"); expect(noiseLevelFromDb("loud")).toBe("loud");
  });
});
