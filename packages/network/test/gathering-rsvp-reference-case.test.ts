import { describe, expect, test } from "vitest";
import { gatheringRsvpKey, gatheringRsvpReference } from "../service/monthly-gathering-rsvp.ts";

describe("gatheringRsvpReference letter case", () => {
  test("an upper-case gathering id produces a reference that reads back as the same id", () => {
    const id = "ABCDEF01-2345-4678-89AB-CDEF01234567";
    const reference = gatheringRsvpReference(id);
    expect(reference).toMatch(/^[a-p]{32}$/);
    expect(gatheringRsvpKey(reference, "1")).toEqual({ id: id.toLowerCase(), revision: 1 });
  });

  test("a lower-case id keeps its existing reference", () => {
    const id = "abcdef01-2345-4678-89ab-cdef01234567";
    expect(gatheringRsvpKey(gatheringRsvpReference(id), "2")).toEqual({ id, revision: 2 });
    expect(gatheringRsvpReference(id)).toBe(gatheringRsvpReference(id.toUpperCase()));
  });
});
