import { describe, expect, test } from "vitest";
import { normalizeComposePool } from "../src/group.ts";

describe("eng-compose-pool-padded-id", () => {
  test("eng-compose-pool-padded-id", () => {
    expect(normalizeComposePool([{ id: " a ", affinity: 0.5 }, { id: "a", affinity: 0.8 }] as never)).toEqual([{ id: "a", affinity: 0.8 }]);
  });
});
