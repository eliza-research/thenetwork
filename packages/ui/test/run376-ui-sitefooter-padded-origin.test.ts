import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SiteFooter, footerHrefOf } from "../src/components/SiteFooter.tsx";

describe("ui-sitefooter-padded-origin", () => {
  test("ui-sitefooter-padded-origin", () => {
    expect(footerHrefOf("  https://example.com/  ", "/privacy")).toBe("https://example.com/privacy"); expect(renderToStaticMarkup(createElement(SiteFooter, { origin: "https://example.com/" }))).toContain("https://example.com/privacy");
    expect(footerHrefOf("", "/privacy")).toBe("/privacy"); expect(footerHrefOf("https://example.com", "/terms")).toBe("https://example.com/terms");
  });
});
