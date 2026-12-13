import { describe, expect, test } from "vitest";
import { dedupeForcedIds } from "../src/group.ts";
describe("dedupeForcedIds", () => {
  test("duplicate and padded forced ids collapse to one member", () => {
    expect(dedupeForcedIds(["a", " a ", "b", "b", ""] as never)).toEqual(["a", "b"]);
    expect(dedupeForcedIds([] as never)).toEqual([]);
  });
});
