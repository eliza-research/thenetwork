import { describe, expect, test } from "vitest";
import { stripInlineContacts } from "../src/external-recs/types.ts";

describe("plat-strip-contacts-bare-domain", () => {
  test("plat-strip-contacts-bare-domain", () => {
    expect(stripInlineContacts("find me at example.com or @jane.doe please")).not.toContain("example.com"); expect(stripInlineContacts("find me at example.com or @jane.doe please")).not.toContain("@jane.doe");
    expect(stripInlineContacts("a lovely cafe near the park")).toContain("lovely cafe");
  });
});
