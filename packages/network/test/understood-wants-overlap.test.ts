import { describe, expect, it } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood wants/notWanted overlap", () => {
  it("drops a desire that is also listed as not wanted", () => {
    const out = validateUnderstood({ wants: ["dating", "new_friends"], notWanted: ["dating"] });
    expect(out.wants).toEqual(["new_friends"]);
    expect(out.notWanted).toEqual(["dating"]);
  });
  it("keeps non-overlapping wants untouched", () => {
    const out = validateUnderstood({ wants: ["dating"], notWanted: ["new_friends"] });
    expect(out.wants).toEqual(["dating"]);
    expect(out.notWanted).toEqual(["new_friends"]);
  });
});
