import { describe, expect, test } from "vitest";
import { VisuallyHidden } from "../src/components/VisuallyHidden.tsx";

describe("ui-visuallyhidden-blank-children", () => {
  test("ui-visuallyhidden-blank-children", () => {
    { expect(VisuallyHidden({ children: "  " })).toBeNull(); expect(VisuallyHidden({})).toBeNull(); }
    { expect(JSON.stringify(VisuallyHidden({ children: "Members" }))).toContain("Members"); }
  });
});
