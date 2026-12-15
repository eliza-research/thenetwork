import { describe, expect, test } from "vitest";
import { appTagFacet } from "../src/apphooks.ts";

describe("net-app-tag-blank-nan", () => {
  test("net-app-tag-blank-nan", () => {
    const facet = appTagFacet("a", { tag: " chess ", kind: "interest", scope: "shareable", at: Number.NaN } as never);
    expect(facet?.id).toBe("a:app:chess");
    expect(facet?.value).toBe("chess");
    expect(facet?.validFrom).toBe(0);
    expect(facet?.observedAt).toBe(0);
    expect(appTagFacet("a", { tag: " ", kind: "interest", scope: "shareable", at: 123 } as never)).toBeUndefined();
  });
});
