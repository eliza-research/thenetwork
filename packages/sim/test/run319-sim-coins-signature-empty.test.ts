import { describe, expect, test } from "vitest";
import { signature } from "../src/coins.ts";

describe("sim-coins-signature-empty", () => {
  test("sim-coins-signature-empty", () => {
    expect(signature([""])).not.toBe(signature([]));
    expect(signature(["b", "a"])).toBe(signature(["a", "b"]));
  });
});
