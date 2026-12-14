import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("capital-config-reach-afterabuse", () => {
  test("capital-config-reach-afterabuse", () => {
    expect(() => resolveCapital({ levers: { reach: { max: 8, afterAbuse: 16 } } })).toThrow("afterAbuse");
  });
});
