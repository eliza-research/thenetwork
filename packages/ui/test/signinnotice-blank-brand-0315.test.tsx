import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { initial } from "@thenetwork/core/rules/staffSignIn";
import { SignInNotice } from "../src/components/console/SignInNotice.tsx";

const noop = () => {};
const loading = { ...initial, phase: "Checking" as const, tokenInAddress: false };

describe("SignInNotice", () => {
  test("a blank brand holds no empty brand row", () => {
    const html = renderToStaticMarkup(
      <SignInNotice signIn={loading} token="" onTokenChange={noop} onSubmitToken={noop} onSignInAgain={noop} onRetry={noop} brand="   " />,
    );
    expect(html).not.toContain("font-semibold");
    expect(html).toContain("Loading");
  });

  test("a real brand still shows above the panel", () => {
    const html = renderToStaticMarkup(
      <SignInNotice signIn={loading} token="" onTokenChange={noop} onSubmitToken={noop} onSignInAgain={noop} onRetry={noop} brand="Console" />,
    );
    expect(html).toContain("Console");
  });
});
