import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Link, linkLabelOf } from "../src/components/Link.tsx";

describe("ui-link-padded-label", () => {
  test("ui-link-padded-label", () => {
    expect(linkLabelOf("  Details  ")).toBe("Details");
    expect(linkLabelOf("Details")).toBe("Details"); expect(linkLabelOf("History")).toBe("History");
    expect(renderToStaticMarkup(createElement(Link, { href: "/details" }, " details "))).toContain(">details</a>");
    expect(renderToStaticMarkup(createElement(Link, { href: "/details" }, createElement("span", null, " details ")))).toContain("> details </span>");
  });
});
