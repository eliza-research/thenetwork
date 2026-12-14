import { describe, expect, test } from "vitest";
import { DEFAULT_FALLBACK_CHANNELS } from "../src/adapters/blooio-adapter.ts";

describe("default fallback channels", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULT_FALLBACK_CHANNELS)).toBe(true);
  });
});
