import { describe, expect, test } from "vitest";
import { venueStatusFromDb } from "../src/venue-store.ts";

describe("platform-venuestatus-prototype", () => {
  test("platform-venuestatus-prototype", () => {
    expect(venueStatusFromDb("toString")).toBe("active");
    expect(venueStatusFromDb("closed_permanent")).toBe("closed_permanent");
  });
});
