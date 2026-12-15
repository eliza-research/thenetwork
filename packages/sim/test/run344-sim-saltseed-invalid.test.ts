import { describe, expect, test } from "vitest";
import { saltSeed } from "../src/paired.ts";

describe("sim-saltseed-invalid", () => {
  test("sim-saltseed-invalid", () => {
    { expect(saltSeed(7, Number.NaN)).toBe(7); expect(saltSeed(7, 1.5)).toBe(7); expect(saltSeed(Number.NaN, 1)).toBe(0); }
    { expect(saltSeed(7, 0)).toBe(7); expect(saltSeed(7, 1)).not.toBe(7); expect(saltSeed(7, 1)).toBe(saltSeed(7, 1)); }
  });
});
