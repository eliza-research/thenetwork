import { describe, expect, it } from "vitest";
import type { Rng } from "../../core/src/rng.ts";
import { inventName } from "../synthetic/names.ts";

// A stream that always picks the first entry: every random try proposes the same name.
const firstPick = { bool: () => false, pick: (arr: readonly unknown[]) => arr[0] } as unknown as Rng;

describe("inventName", () => {
  it("falls back to an unused name when the random tries keep proposing a used one", () => {
    const used = new Set(["adaeze adebrook"]);
    const name = inventName(firstPick, "woman", used);
    expect(name).toBe("Adaeze Adecroft");
    expect(used.has(name.toLowerCase())).toBe(true);
  });

  it("still returns the first proposed name when it is free", () => {
    const used = new Set<string>();
    expect(inventName(firstPick, "woman", used)).toBe("Adaeze Adebrook");
  });
});
