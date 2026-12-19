import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { signInStart } from "@thenetwork/core/rules/oneStepPage";
import { StepSignInView } from "../src/components/StepSignInView.tsx";

const base = {
  signIn: { ...signInStart, auth: "SignInOtp" as const, error: "SignInRateLimited" as const },
  siteKey: "",
  title: "Confirm your current number",
  lead: "To change your number, first confirm the number you use now.",
  phone: "",
  code: "",
  phoneShown: "(•••) •••-0123",
  checkRound: 0,
  onPhoneChange: () => {},
  onSubmitPhone: () => {},
  onCodeChange: () => {},
  onSubmitCode: () => {},
  onResend: () => {},
  onChangeNumber: () => {},
  onContinueWithPhone: () => {},
  onCheckPassed: () => {},
  onCheckFailed: () => {},
  onCheckExpired: () => {},
};

describe("StepSignInView", () => {
  test("an unusable retry wait falls back to the plain rate-limit line", () => {
    for (const retryMinutes of [Number.NaN, 0, -3, Number.POSITIVE_INFINITY]) {
      const html = renderToStaticMarkup(<StepSignInView {...base} retryMinutes={retryMinutes} />);
      expect(html).toContain("Too many tries for now.");
      expect(html).not.toContain("NaN");
    }
  });
  test("a fractional wait rounds up to whole minutes", () => {
    expect(renderToStaticMarkup(<StepSignInView {...base} retryMinutes={1.2} />)).toContain("Try again in 2 minutes.");
    expect(renderToStaticMarkup(<StepSignInView {...base} retryMinutes={0.4} />)).toContain("Try again in 1 minute.");
    expect(renderToStaticMarkup(<StepSignInView {...base} retryMinutes={5} />)).toContain("Try again in 5 minutes.");
  });
});
