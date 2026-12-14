import { describe, expect, test } from "vitest";
import { normalizeComposePool } from "../src/group.ts";

describe("compose-pool-blank-id", () => {
  test("compose-pool-blank-id", () => {
    expect(normalizeComposePool([{ id: "  ", affinity: 1 }, { id: "m1", affinity: 0.5 }]).map(p => p.id)).toEqual(["m1"]);
    expect(normalizeComposePool([{ id: "m1", affinity: 0.5 }, { id: "m1", affinity: 0.9 }])).toEqual([{ id: "m1", affinity: 0.9 }]);
  });
});
