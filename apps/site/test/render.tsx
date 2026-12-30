// spec/landingEntry.md, "The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links"
import { renderToString } from "react-dom/server";
import { ConnectPageView, JoinView, LandingView, landingLinks, type ConnectPageViewProps } from "@thenetwork/ui/site";
import { type AppKey, brandFor } from "../../../packages/core/src/generated/brandIdentity.ts";
import type { JoinPage } from "../../../packages/core/src/generated/browserJoin.ts";
import type { Landing } from "../../../packages/core/src/generated/landingEntry.ts";
import { signInStart, type StepSignIn } from "../../../packages/core/src/generated/oneStepPage.ts";

const ENTER_PHONE_SIGN_IN: StepSignIn = { ...signInStart, auth: "SignInOtp" };

const ignore = () => {};

/** The landing view of one site in a given landing state, as the page script shows it after the state changed. */
export function renderLanding(app: AppKey, state: Landing, options: { textLine: string }): string {
  const brand = brandFor(app);
  return renderToString(
    <LandingView
      brand={brand}
      links={landingLinks(app, options)}
      state={state}
      onCopy={ignore}
      onChooseAgent={ignore}
      onChooseMessages={ignore}
    />,
  );
}

/** The join view in a given join state, with no request running. */
export function renderJoin(
  page: JoinPage,
  options: {
    app?: AppKey;
    consentText: string;
    minJoinAge: number;
    siteKey: string;
    homeLabel: string;
    values?: { firstName: string; birthdate: string; consent: boolean };
    today?: { year: number; month: number; day: number };
  },
): string {
  return renderToString(
    <JoinView
      app={options.app}
      page={page}
      values={options.values ?? { firstName: "", birthdate: "", consent: false }}
      phone=""
      code=""
      phoneShown=""
      firstName=""
      minJoinAge={options.minJoinAge}
      today={options.today}
      failure={undefined}
      checkRound={0}
      siteKey={options.siteKey}
      onPhoneChange={ignore}
      onSubmitPhone={ignore}
      onCodeChange={ignore}
      onSubmitCode={ignore}
      onResend={ignore}
      onChangeNumber={ignore}
      onContinueWithPhone={ignore}
      onValuesChange={ignore}
      onSubmitProfile={ignore}
      onCheckPassed={ignore}
      onCheckFailed={ignore}
      onCheckExpired={ignore}
      consentText={options.consentText}
      homeLabel={options.homeLabel}
    />,
  );
}

/** The `/connect` profile-building hub view in a given screen state. */
export function renderConnect(overrides: Partial<ConnectPageViewProps> = {}): string {
  const defaultLinks = landingLinks("Ntwrk", { textLine: "+18087881821" });
  return renderToString(
    <ConnectPageView
      screen="Ready"
      signIn={ENTER_PHONE_SIGN_IN}
      siteKey=""
      busy={false}
      error={undefined}
      notice={undefined}
      sources={[]}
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
      identityCheck="NotAsked"
      onStartIdentityCheck={ignore}
      onConnectGoogle={ignore}
      onDisconnect={ignore}
      agentPrompt={defaultLinks.prompt}
      skillUrl={defaultLinks.skillUrl}
      {...overrides}
    />,
  );
}
