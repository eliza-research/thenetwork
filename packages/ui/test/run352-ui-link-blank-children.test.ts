import { describe, expect, test } from "vitest";
import { Link } from "../src/components/Link.tsx";

describe("ui-link-blank-children", () => {
  test("ui-link-blank-children", () => {
    { expect(Link({ href: "/privacy", children: "   " })).toBeNull(); expect(Link({ href: "/privacy", children: " " , "aria-label": "  " })).toBeNull(); }
    { expect(JSON.stringify(Link({ href: "/privacy", children: "Privacy" }))).toContain("Privacy"); expect(Link({ href: "/privacy", children: " ", "aria-label": "Privacy" })).not.toBeNull(); }
  });
});
