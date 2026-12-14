import { describe, expect, test } from "vitest";
import { appTagFacet } from "../src/apphooks.ts";

describe("net-apptag-padded-tag", () => {
  test("net-apptag-padded-tag", () => {
    const facet = appTagFacet("m1", { tag: " chess ", kind: "interest", scope: "matchable", at: 5 } as never);
    expect(facet.value).toBe("chess"); expect(facet.id).toBe("m1:app:chess"); expect(facet.tags).toEqual(["chess"]); expect(() => appTagFacet("m1", { tag: "   ", kind: "interest", scope: "matchable", at: 5 } as never)).toThrow(/non-blank/);
  });
});
