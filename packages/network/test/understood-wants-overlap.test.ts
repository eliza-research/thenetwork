import { describe, expect, it } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood wants/notWanted overlap", () => {
  it("drops a desire that is also listed as not wanted", () => {
    const out = validateUnderstood({ wants: ["love", "new_friendship"], notWanted: ["love"] });
    expect(out.wants).toEqual(["new_friendship"]);
    expect(out.notWanted).toEqual(["love"]);
  });
  it("keeps non-overlapping wants untouched", () => {
    const out = validateUnderstood({ wants: ["love"], notWanted: ["new_friendship"] });
    expect(out.wants).toEqual(["love"]);
    expect(out.notWanted).toEqual(["new_friendship"]);
  });
});
