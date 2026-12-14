import { describe, expect, test } from "vitest";
import { SNAPSHOT_FEATURES } from "../src/snapshot.ts";

describe("snapshot features", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SNAPSHOT_FEATURES)).toBe(true);
  });
});
