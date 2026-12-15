import { describe, expect, test } from "vitest";
import { Prose } from "../src/components/Prose.tsx";

describe("ui-prose-blank-children", () => {
  test("ui-prose-blank-children", () => {
    { expect(Prose({ children: "  " })).toBeNull(); expect(Prose({})).toBeNull(); }
    { expect(JSON.stringify(Prose({ children: "Terms" }))).toContain("Terms"); }
  });
});
