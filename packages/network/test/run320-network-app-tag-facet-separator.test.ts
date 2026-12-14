import { describe, expect, test } from "vitest";
import { appTagFacet } from "../src/apphooks.ts";

describe("network-app-tag-facet-separator", () => {
  test("network-app-tag-facet-separator", () => {
    const tag = (t: string) => ({ tag: t, kind: "interest", scope: "shareable", at: 1 } as never);
    expect(appTagFacet("a:app:b" as never, tag("c")).id).not.toBe(appTagFacet("a" as never, tag("b:app:c")).id);
    expect(appTagFacet("a" as never, tag("chess")).id).toBe("a:app:chess");
  });
});
