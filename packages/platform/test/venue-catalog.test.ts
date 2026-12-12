// spec/soloConcierge.md: "A stored quarantine also excludes the corresponding static seed" —
// exclusion is per corresponding venue, so one active stored venue must not drop every seed.
import { describe, expect, test } from "vitest";
import { ALL_SEED_VENUES, type VenueRecord } from "../../core/src/index.ts";
import { currentVenueCatalog } from "../src/venue-store.ts";

const seed = (id: string): VenueRecord => ({ ...ALL_SEED_VENUES[0]!, id, status: "active" });
const NOW = 1_800_000_000_000;

describe("currentVenueCatalog", () => {
  test("one active stored venue does not drop the seed fallbacks", () => {
    const stored: VenueRecord[] = [
      { ...seed("db-1"), status: "active" },
      { ...seed("seed-closed"), status: "closed_permanent" },
    ];
    const seeds = [seed("seed-a"), seed("seed-b"), seed("seed-closed")];
    const ids = currentVenueCatalog(stored, seeds, NOW).map(v => v.id);
    // The stored closed row still suppresses its corresponding seed; other seeds remain.
    expect(ids).toEqual(["db-1", "seed-a", "seed-b"]);
  });

  test("no stored venues returns every seed", () => {
    const seeds = [seed("seed-a"), seed("seed-b")];
    expect(currentVenueCatalog([], seeds, NOW).map(v => v.id)).toEqual(["seed-a", "seed-b"]);
  });

  test("stored rows suppress only their corresponding seeds", () => {
    const stored: VenueRecord[] = [{ ...seed("seed-a"), status: "closed_permanent" }];
    const seeds = [seed("seed-a"), seed("seed-b")];
    expect(currentVenueCatalog(stored, seeds, NOW).map(v => v.id)).toEqual(["seed-b"]);
  });
});
