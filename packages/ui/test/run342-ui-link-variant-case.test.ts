import { describe, expect, test } from "vitest";
import { Link } from "../src/components/Link.tsx";

describe("ui-link-variant-case", () => {
  test("ui-link-variant-case", () => {
    { expect(JSON.stringify(Link({ variant: " Quiet " as never, href: "/x", children: "Go" }))).toContain("no-underline"); }
    { expect(JSON.stringify(Link({ variant: "inline", href: "/x", children: "Go" }))).toContain("underline"); }
  });
});
