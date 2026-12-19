import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { signInStart } from "@thenetwork/core/rules/oneStepPage";
import { StepSignInView } from "../src/components/StepSignInView.tsx";

const base = {
  signIn: { ...signInStart, auth: "SignInOtp" as const },
  siteKey: "",
  title: "Confirm your current number",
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
  test("a blank lead and note show no empty paragraph", () => {
    const html = renderToStaticMarkup(<StepSignInView {...base} lead="   " note="  " />);
    expect(html).not.toContain('<p class="text-foreground">');
    expect(html).not.toContain("text-sm text-muted-foreground");
  });
  test("a real lead and note still show, trimmed", () => {
    const html = renderToStaticMarkup(<StepSignInView {...base} lead="  Confirm it is you.  " note="  Need help?  " />);
    expect(html).toContain("Confirm it is you.");
    expect(html).toContain("Need help?");
  });
});
