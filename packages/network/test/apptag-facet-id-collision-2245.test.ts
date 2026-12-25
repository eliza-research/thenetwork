import { describe, expect, test } from "vitest";
import { appTagFacet } from "../src/apphooks.ts";

const tag = (name: string) => ({ tag: name, kind: "interest", scope: "matchable", at: 1 }) as never;

describe("appTagFacet ids", () => {
  test("two members cannot mint the same facet id through the separator", () => {
    const a = appTagFacet("a:app:b" as never, tag("c"));
    const b = appTagFacet("a" as never, tag("b:app:c"));
    expect(a.id).not.toBe(b.id);
  });

  test("a plain member id keeps its readable facet id", () => {
    expect(appTagFacet("member1" as never, tag("interest:climbing")).id).toBe("member1:app:interest:climbing");
  });
});
