import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConsentView, consentViewLabelOf } from "../src/components/ConsentView.tsx";

describe("ui-consentview-padded-aria-label", () => {
  test("ui-consentview-padded-aria-label", () => {
    expect(consentViewLabelOf("  Allow assistant  ")).toBe("Allow assistant");
    expect(consentViewLabelOf("   ")).toBeUndefined(); expect(consentViewLabelOf(undefined)).toBeUndefined(); expect(consentViewLabelOf("Allow assistant")).toBe("Allow assistant");
    const html = renderToStaticMarkup(createElement(ConsentView, { app: "Ntwrk", rid: "r1", clientName: "Helper", redirectHost: "example.com", scopes: [], "aria-label": "  Allow assistant  " }));
    expect(html).toContain('aria-label="Allow assistant"');
    const blank = renderToStaticMarkup(createElement(ConsentView, { app: "Ntwrk", rid: "r1", clientName: "Helper", redirectHost: "example.com", scopes: [], "aria-label": "   " }));
    expect(blank).not.toContain("aria-label");
  });
});
