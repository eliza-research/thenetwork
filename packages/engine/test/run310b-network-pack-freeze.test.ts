import { describe, expect, test } from "vitest";
import { networkPack } from "../src/packs/network/index.ts";

describe("network pack", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(networkPack)).toBe(true);
  });
});
