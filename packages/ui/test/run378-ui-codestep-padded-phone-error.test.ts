import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CodeStep, codeErrorOf, codePhoneOf } from "../src/components/CodeStep.tsx";

describe("ui-codestep-padded-phone-error", () => {
  test("ui-codestep-padded-phone-error", () => {
    expect(codePhoneOf("  ••• 0100  ")).toBe("••• 0100"); expect(codeErrorOf("  That code did not work  ")).toBe("That code did not work"); expect(renderToStaticMarkup(createElement(CodeStep, { phoneShown: "  ••• 0100  ", code: "", onCodeChange: () => {}, error: "  That code did not work  ", onSubmitCode: () => {}, onResend: () => {}, onChangeNumber: () => {} }))).toContain("<strong>••• 0100</strong>");
    expect(codeErrorOf("   ")).toBeUndefined(); expect(renderToStaticMarkup(createElement(CodeStep, { phoneShown: "••• 0100", code: "", onCodeChange: () => {}, error: "   ", onSubmitCode: () => {}, onResend: () => {}, onChangeNumber: () => {} }))).not.toContain("aria-describedby");
  });
});
