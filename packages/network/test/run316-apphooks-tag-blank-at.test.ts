import { describe, expect, test } from "vitest";
import { appTagFacet } from "../src/apphooks.ts";

describe("apphooks-tag-blank-at", () => {
  test("apphooks-tag-blank-at", () => {
    expect(() => appTagFacet("m1" as never, { tag: "  ", kind: "fact", scope: "shareable", at: 1 } as never)).toThrow(RangeError);
    expect(appTagFacet("m1" as never, { tag: " chess ", kind: "fact", scope: "shareable", at: 1 } as never).value).toBe("chess");
  });
});
