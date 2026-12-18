import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthPhoneView, authPhoneViewLabelOf } from "../src/components/AuthPhoneView.tsx";

describe("ui-authphoneview-padded-aria-label", () => {
  test("ui-authphoneview-padded-aria-label", () => {
    expect(authPhoneViewLabelOf("  Confirm phone  ")).toBe("Confirm phone");
    expect(authPhoneViewLabelOf("   ")).toBeUndefined(); expect(authPhoneViewLabelOf(undefined)).toBeUndefined(); expect(authPhoneViewLabelOf("Confirm phone")).toBe("Confirm phone");
    const html = renderToStaticMarkup(createElement(AuthPhoneView, { app: "Ntwrk", rid: "r1", "aria-label": "  Confirm phone  " }));
    expect(html).toContain('aria-label="Confirm phone"');
    const blank = renderToStaticMarkup(createElement(AuthPhoneView, { app: "Ntwrk", rid: "r1", "aria-label": "   " }));
    expect(blank).not.toContain("aria-label");
  });
});
