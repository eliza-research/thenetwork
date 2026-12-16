import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PhoneStep, phoneErrorOf } from "../src/components/PhoneStep.tsx";

describe("ui-phonestep-padded-error", () => {
  test("ui-phonestep-padded-error", () => {
    expect(phoneErrorOf("  That number did not work  ")).toBe("That number did not work"); expect(renderToStaticMarkup(createElement(PhoneStep, { phone: "", onPhoneChange: () => {}, error: "  That number did not work  ", numberForm: true, onSubmitPhone: () => {}, onContinueWithPhone: () => {} }))).toContain(">That number did not work</p>");
    expect(phoneErrorOf("   ")).toBeUndefined(); expect(renderToStaticMarkup(createElement(PhoneStep, { phone: "", onPhoneChange: () => {}, error: "   ", numberForm: true, onSubmitPhone: () => {}, onContinueWithPhone: () => {} }))).not.toContain("aria-describedby");
  });
});
