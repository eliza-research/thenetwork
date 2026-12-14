import { describe, expect, test } from "vitest";
import { signature } from "../src/coins.ts";

describe("sim-signature-comma", () => {
  test("sim-signature-comma", () => {
    expect(signature(["a,b", "c"])).not.toBe(signature(["a", "b,c"]));
    expect(signature(["b", "a"])).toBe(signature(["a", "b"]));
  });
});
