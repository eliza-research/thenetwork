import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("cap-config-controlled-window", () => {
  test("cap-config-controlled-window", () => {
    expect(() => resolveCapital({ antiGaming: { controlledPairWindowDays: 7 } })).toThrow(/controlledPairWindowDays/);
    expect(resolveCapital({ antiGaming: { controlledPairWindowDays: 30 } }).antiGaming.controlledPairWindowDays).toBe(30);
    expect(resolveCapital().antiGaming.controlledPairWindowDays).toBe(90);
  });
});
