// spec/lanesPage.md, "Manage my relationship lanes from a link"
import { type ComponentProps, type FormEvent, type ReactNode, useId } from "react";
import { type AppKey, supportEmail } from "../../../core/src/generated/brandIdentity.ts";
import { type LanesError, lanesBusy, lanesScreenWaiting } from "../../../core/src/generated/lanesPage.ts";
import { DOMAIN_IDS } from "../../../core/src/types.ts";
import { apiMessages } from "../api/client.ts";
import type { LanesController } from "../hooks/useLanesPage.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { FieldError } from "./FieldError.tsx";
import { LanePicker } from "./LanePicker.tsx";
import { Link } from "./Link.tsx";
import { OneStepPage } from "./OneStepPage.tsx";
import { StepFrame } from "./StepFrame.tsx";
import { StepSignInView } from "./StepSignInView.tsx";

export type LanesPageViewProps = Omit<ComponentProps<"div">, "children"> &
  LanesController & {
    /** The site brand used to order the lanes. */
    app?: AppKey;
  };

const errors: Readonly<Record<LanesError, string | undefined>> = {
  LanesNoError: undefined,
  LanesBlocked: "Some lanes are not available for this account.",
  LanesRequestFailed: apiMessages.unknown,
};

const help: ReactNode = (
  <>
    Need help? Email <Link href={`mailto:${supportEmail}`}>{supportEmail}</Link>.
  </>
);

/**
 * The one-step lanes page: sign in if needed, then enable or pause relationship lanes across The Network.
 * @model spec/lanesPage.md
 */
export function LanesPageView({
  app = "Ntwrk",
  page,
  siteKey,
  selectedDomains,
  availableDomains,
  phone,
  code,
  phoneShown,
  retryMinutes,
  checkRound,
  onPhoneChange,
  onSubmitPhone,
  onCodeChange,
  onSubmitCode,
  onResend,
  onChangeNumber,
  onContinueWithPhone,
  onCheckPassed,
  onCheckFailed,
  onCheckExpired,
  onSelectedDomainsChange,
  onSubmitLanes,
  ...props
}: LanesPageViewProps) {
  const errorId = useId();
  const loading = lanesBusy(page);
  const error = errors[page.error];
  const disabledDomains = DOMAIN_IDS.filter((domain) => !availableDomains.includes(domain));

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!loading) onSubmitLanes();
  };

  const stepFor = (): ReactNode => {
    switch (page.screen) {
      case "LanesOpening":
      case "LanesLoading":
      case "LanesChecking":
        return null;
      case "LanesSignIn":
        return (
          <StepSignInView
            signIn={page.signIn}
            siteKey={siteKey}
            title="Confirm your number"
            lead="Confirm your number to manage your Network lanes."
            note={help}
            phone={phone}
            code={code}
            phoneShown={phoneShown}
            retryMinutes={retryMinutes}
            checkRound={checkRound}
            onPhoneChange={onPhoneChange}
            onSubmitPhone={onSubmitPhone}
            onCodeChange={onCodeChange}
            onSubmitCode={onSubmitCode}
            onResend={onResend}
            onChangeNumber={onChangeNumber}
            onContinueWithPhone={onContinueWithPhone}
            onCheckPassed={onCheckPassed}
            onCheckFailed={onCheckFailed}
            onCheckExpired={onCheckExpired}
          />
        );
      case "LanesNotMember":
        return (
          <StepFrame title="You haven't joined yet.">
            <p className="text-foreground">Join The Network first, then come back here to manage your lanes.</p>
            <p>
              <Link href="/">Back to home</Link>
            </p>
          </StepFrame>
        );
      case "LanesHeld":
        return (
          <StepFrame title="We need to check this number">
            <p className="text-foreground">We need to check this number before it can be used here. Please try again later, or email us for help.</p>
            <p className="text-sm text-muted-foreground">{help}</p>
          </StepFrame>
        );
      case "LanesEdit":
        return (
          <StepFrame title="Your Network lanes" loading={loading}>
            {page.saved ? <Alert variant="ok">Saved.</Alert> : null}
            <form noValidate onSubmit={submit} aria-busy={loading || undefined} aria-describedby={error ? errorId : undefined} className="flex flex-col gap-4">
              <LanePicker
                app={app}
                legend="Choose what The Network introduces you for"
                selected={selectedDomains}
                disabledLanes={disabledDomains}
                loading={loading}
                onChange={onSelectedDomainsChange}
              />
              <FieldError id={errorId}>{error}</FieldError>
              <Button type="submit" loading={loading} className="self-start">
                {loading ? "Saving…" : "Save"}
              </Button>
            </form>
          </StepFrame>
        );
      default: {
        const exhaustive: never = page.screen;
        return exhaustive;
      }
    }
  };

  return (
    <OneStepPage stepKey={page.screen} waiting={lanesScreenWaiting(page)} notice={page.notice} data-lanes-step={page.screen} {...props}>
      {stepFor()}
    </OneStepPage>
  );
}
