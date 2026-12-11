import { describe, expect, it } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

const start = { noShows: 0, completedSinceLastNoShow: 0 };

describe("reverse_provisional_no_show", () => {
  it("keeps a late cancel that landed after the provisional", () => {
    const provisional = recordReliabilityChange(start, "provisional_no_show");
    const late = recordReliabilityChange(provisional, "late_cancel_24h");
    expect(late.strikes).toBe(3);
    const reversed = recordReliabilityChange(late, "reverse_provisional_no_show");
    expect(reversed.strikes).toBe(1);
    expect(reversed.provisionalNoShow).toBe(false);
  });

  it("keeps a ghost-after-yes that landed after the provisional", () => {
    const provisional = recordReliabilityChange(start, "provisional_no_show");
    const ghost = recordReliabilityChange(provisional, "ghost_after_yes");
    expect(ghost.strikes).toBe(4);
    const reversed = recordReliabilityChange(ghost, "reverse_provisional_no_show");
    expect(reversed.strikes).toBe(2);
    expect(reversed.provisionalNoShow).toBe(false);
  });

  it("keeps a confirmed no-show that came before the provisional", () => {
    const confirmed = recordReliabilityChange(start, "confirmed_no_show");
    const provisional = recordReliabilityChange(confirmed, "provisional_no_show");
    expect(provisional.strikes).toBe(5);
    const reversed = recordReliabilityChange(provisional, "reverse_provisional_no_show");
    expect(reversed.strikes).toBe(2);
    expect(reversed.provisionalNoShow).toBe(false);
  });

  it("clears a lone provisional back to zero", () => {
    const provisional = recordReliabilityChange(start, "provisional_no_show");
    const reversed = recordReliabilityChange(provisional, "reverse_provisional_no_show");
    expect(reversed.strikes).toBe(0);
    expect(reversed.provisionalNoShow).toBe(false);
  });
});
