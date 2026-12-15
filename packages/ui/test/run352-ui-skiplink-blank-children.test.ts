import { describe, expect, test } from "vitest";
import { SkipLink } from "../src/components/SkipLink.tsx";

describe("ui-skiplink-blank-children", () => {
  test("ui-skiplink-blank-children", () => {
    { expect(JSON.stringify(SkipLink({}))).toContain("Skip to main content"); expect(JSON.stringify(SkipLink({ children: "  " }))).toContain("Skip to main content"); }
    { expect(JSON.stringify(SkipLink({ children: "Skip to the form" }))).toContain("Skip to the form"); }
  });
});
