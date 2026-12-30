import { describe, expect, test } from "vitest";
import { renderToString } from "react-dom/server";
import { ConnectPageView } from "../../../packages/ui/src/components/ConnectPageView.tsx";
import { signInStart, type StepSignIn } from "../../../packages/core/src/generated/oneStepPage.ts";

const ignore = () => {};
const READY_SIGN_IN: StepSignIn = { ...signInStart, auth: "SignInOtp" };

function renderConnected(messagesHref?: string): string {
  return renderToString(
    <ConnectPageView
      screen="Ready"
      signIn={READY_SIGN_IN}
      siteKey=""
      busy={false}
      error={undefined}
      notice={undefined}
      sources={[{ id: "g1", provider: "google", status: "connected", scopes: [], lastSyncedAt: null, createdAt: 0 }]}
      phone=""
      code=""
      phoneShown=""
      retryMinutes={0}
      checkRound={0}
      onPhoneChange={ignore}
      onSubmitPhone={ignore}
      onCodeChange={ignore}
      onSubmitCode={ignore}
      onResend={ignore}
      onChangeNumber={ignore}
      onContinueWithPhone={ignore}
      onCheckPassed={ignore}
      onCheckFailed={ignore}
      onCheckExpired={ignore}
      onConnectGoogle={ignore}
      onDisconnect={ignore}
      messagesHref={messagesHref}
      agentPrompt="Read https://ntwrk.party/SKILL.md and follow it."
      skillUrl="https://ntwrk.party/SKILL.md"
    />,
  );
}

describe("ConnectPageView messagesHref gating", () => {
  test("never resurrects the hardcoded production SMS number when messagesHref is empty or omitted", () => {
    for (const href of ["", "   ", undefined]) {
      const html = renderConnected(href);
      expect(html).not.toContain("Open Messages");
      expect(html).not.toContain("18087881821");
      expect(html).toContain("Disconnect");
    }
  });

  test("renders Open Messages button when a non-empty messagesHref is provided", () => {
    const html = renderConnected("sms:+15550001234");
    expect(html).toContain("Open Messages");
    expect(html).toContain('href="sms:+15550001234"');
  });
});
