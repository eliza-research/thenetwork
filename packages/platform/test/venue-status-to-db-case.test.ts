import { describe, expect, test } from "vitest";
import { venueStatusToDb } from "../src/venue-store.ts";
import type { VenueStatus } from "../../core/src/index.ts";

const status = (v: string) => v as VenueStatus;

describe("venueStatusToDb status spelling forms", () => {
  test("capitalised, hyphen and space spellings store as the status they name", () => {
    expect(venueStatusToDb(status("Closed_Permanent"))).toBe("closed_permanent");
    expect(venueStatusToDb(status("closed-temporary"))).toBe("closed_temporary");
    expect(venueStatusToDb(status(" suspect closed "))).toBe("suspect_closed");
  });

  test("plain statuses and an unknown status keep their reading", () => {
    expect(venueStatusToDb(status("active"))).toBe("active");
    expect(venueStatusToDb(status("closed_permanent"))).toBe("closed_permanent");
    expect(venueStatusToDb(status("renovating"))).toBe("active");
  });
});
