import { describe, expect, it } from "vitest";
import type { Rng } from "../../packages/core/src/index.ts";
import { inventName } from "./names.ts";

// Deterministic stub: bool() declines the neutral pool, pick() walks a script.
function stubRng(picks: string[]): Rng {
  let i = 0;
  return {
    bool: () => false,
    pick: () => picks[i++ % picks.length],
  } as unknown as Rng;
}

describe("inventName", () => {
  it("does not return a name the caller seeded in natural case", () => {
    const used = new Set(["Adaeze Ashbrook"]);
    const name = inventName(stubRng(["Adaeze", "Ash", "brook", "Aiko", "Ash", "brook"]), "woman", used);
    expect(name).toBe("Aiko Ashbrook");
  });

  it("still records returned names so later calls stay unique", () => {
    const used = new Set<string>();
    const first = inventName(stubRng(["Adaeze", "Ash", "brook"]), "woman", used);
    const second = inventName(stubRng(["Adaeze", "Ash", "brook", "Aiko", "Ash", "brook"]), "woman", used);
    expect(first).toBe("Adaeze Ashbrook");
    expect(second).toBe("Aiko Ashbrook");
  });
});
