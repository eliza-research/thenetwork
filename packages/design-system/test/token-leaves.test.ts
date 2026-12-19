import { describe, expect, test } from "vitest";
import { sameTokenLeafValue, tokenLeafKey, tokenLeaves } from "../src/tokenLeaves.ts";

describe("tokenLeaves", () => {
  test("an empty object is a leaf, so dropping one is seen", () => {
    expect(tokenLeaves({ spacing: {} })).toEqual([{ path: ["spacing"], value: {} }]);
    expect(tokenLeaves({})).toEqual([{ path: [], value: {} }]);
  });

  test("a dotted key does not read as a nested key", () => {
    const dotted = tokenLeaves({ "a.b": 1 });
    const nested = tokenLeaves({ a: { b: 1 } });
    expect(tokenLeafKey(dotted[0]!.path)).not.toBe(tokenLeafKey(nested[0]!.path));
  });

  test("identical array tokens compare by content", () => {
    const one = tokenLeaves({ font: { stack: ["Inter", "sans"] } })[0]!;
    const other = tokenLeaves({ font: { stack: ["Inter", "sans"] } })[0]!;
    expect(sameTokenLeafValue(one.value, other.value)).toBe(true);
    expect(sameTokenLeafValue(one.value, ["Inter"])).toBe(false);
  });
});
