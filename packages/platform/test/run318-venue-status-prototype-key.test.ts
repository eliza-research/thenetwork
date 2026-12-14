import { describe, expect, test } from "vitest";
import { venueStatusFromDb } from "../src/venue-store.ts";

describe("venue-status-prototype-key", () => {
  test("venue-status-prototype-key", () => {
    expect(venueStatusFromDb("constructor")).toBe("suspect_closed");
    expect(venueStatusFromDb("mystery")).toBe("suspect_closed");
    expect(venueStatusFromDb("active")).toBe("active");
    expect(venueStatusFromDb(null)).toBe("active");
  });
});
