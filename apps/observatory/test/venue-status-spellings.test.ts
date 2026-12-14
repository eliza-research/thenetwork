import { describe, expect, test } from "vitest";
import { toCoreVenueStatus } from "../src/sources/real.ts";

describe("toCoreVenueStatus spellings", () => {
  test("hyphen, space and padded spellings keep their closed meaning", () => {
    expect(toCoreVenueStatus("closed-permanent")).toBe("closed_permanent");
    expect(toCoreVenueStatus("closed temporary")).toBe("closed_temporary");
    expect(toCoreVenueStatus(" suspect_closed ")).toBe("suspect_closed");
    expect(toCoreVenueStatus("CLOSED-PERMANENT")).toBe("closed_permanent");
  });
  test("canonical and unknown values keep their meaning", () => {
    expect(toCoreVenueStatus("closed_permanent")).toBe("closed_permanent");
    expect(toCoreVenueStatus("suspectclosed")).toBe("suspect_closed");
    expect(toCoreVenueStatus("active")).toBe("active");
    expect(toCoreVenueStatus(undefined)).toBe("active");
  });
});
