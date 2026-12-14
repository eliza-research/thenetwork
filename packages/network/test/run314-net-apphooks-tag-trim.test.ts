import { describe, expect, test } from "vitest";
import { appTagFacet } from "../src/apphooks.ts";

describe("net-apphooks-tag-trim", () => {
  test("net-apphooks-tag-trim", () => {
    const f = appTagFacet("m1" as never, { tag: " chess ", kind: "interest", scope: "matchable", at: 5 } as never);
    expect(f.id).toBe("m1:app:chess");
    expect(f.value).toBe("chess");
    expect(f.tags).toEqual(["chess"]);
  });
});
