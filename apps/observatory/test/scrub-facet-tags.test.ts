import { describe, expect, test } from "vitest";
import { scrubFacet } from "../src/scrub.ts";

describe("scrubFacet tags", () => {
  test("a handle in a tag is masked like one in the value", () => {
    const f = { scope: "public", sensitive: false, value: "climbing", tags: ["insta: maya.rose", "climbing"] } as never;
    const out = scrubFacet(f, false) as unknown as { value: string; tags: string[] };
    expect(out.tags.join(" ")).not.toContain("maya.rose");
    expect(out.tags).toContain("climbing");
    expect(out.value).toBe("climbing");
  });
});
