import { describe, expect, test } from "vitest";
import { SkipLink } from "../src/components/SkipLink.tsx";

describe("ui-skiplink-href-blank", () => {
  test("ui-skiplink-href-blank", () => {
    expect(JSON.stringify(SkipLink({ href: "  ", children: "Skip" }))).toContain("#main"); expect(JSON.stringify(SkipLink({ href: "content", children: "Skip" }))).toContain("#content");
    expect(JSON.stringify(SkipLink({ href: "#top", children: "Skip" }))).toContain("#top");
  });
});
