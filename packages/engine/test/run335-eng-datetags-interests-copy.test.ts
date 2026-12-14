import { describe, expect, test } from "vitest";
import { dateTags } from "../src/packs/dating/generators.ts";

describe("eng-datetags-interests-copy", () => {
  test("eng-datetags-interests-copy", () => {
    const p = { values: {}, activities: [], free: [], interests: ["chess"] } as never;
    const tags = dateTags(p); tags.interests.push("rowing");
    expect((p as { interests: string[] }).interests).toEqual(["chess"]); expect(tags.offers).toContain("chess");
  });
});
