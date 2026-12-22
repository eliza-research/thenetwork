import { type ComponentProps, type ReactNode } from "react";
import { supportEmail } from "@thenetwork/core/rules/brandIdentity";
import type { ConnectController } from "../hooks/useConnectPage.ts";
import { cn } from "../lib/cn.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { FieldError } from "./FieldError.tsx";
import { Link } from "./Link.tsx";
import { OneStepPage } from "./OneStepPage.tsx";
import { StepFrame } from "./StepFrame.tsx";
import { StepSignInView } from "./StepSignInView.tsx";

export type ConnectPageViewProps = Omit<ComponentProps<"div">, "children"> & ConnectController & {
  messagesHref?: string;
};

const DEFAULT_MESSAGES_HREF = "sms:+18087881821";

const help: ReactNode = (
  <>
    Need help? Email <Link href={`mailto:${supportEmail}`}>{supportEmail}</Link>.
  </>
);

/**
 * Dead-simple 1-tap /connect page for connecting Google (Gmail + Calendar) through Eliza Cloud's OAuth vault.
 */
export function ConnectPageView({
  screen,
  signIn,
  siteKey,
  busy,
  error,
  notice,
  sources,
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
  onConnectGoogle,
  onDisconnect,
  messagesHref = DEFAULT_MESSAGES_HREF,
  className,
  ...props
}: ConnectPageViewProps) {
  const google = sources.find((s) => s.provider === "google");
  const isConnected = google?.status === "connected";

  const body = (): ReactNode => {
    switch (screen) {
      case "Opening":
        return null;
      case "SignIn":
        return (
          <StepSignInView
            signIn={signIn}
            siteKey={siteKey}
            title="Confirm your number"
            lead="Confirm your number to connect Google."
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
      case "NotMember":
        return (
          <StepFrame title="Join first">
            <p className="text-foreground">Join with your phone number first, then come back here to connect Google.</p>
            <p><Link href="/join">Join now</Link></p>
          </StepFrame>
        );
      case "Held":
        return (
          <StepFrame title="Account under review">
            <p className="text-foreground">We need to check this number before connecting sources. {help}</p>
          </StepFrame>
        );
      case "UnderAge":
        return (
          <StepFrame title="Adults only">
            <p className="text-foreground">Connected Google sources are available for adult accounts (18+) only.</p>
            <p><Link href="/">Back to home</Link></p>
          </StepFrame>
        );
      case "Unreachable":
        return (
          <StepFrame title="Couldn't load your sources">
            <p className="text-foreground">Refresh the page to try again. {help}</p>
          </StepFrame>
        );
      case "Ready":
        return (
          <StepFrame title={isConnected ? "Google connected" : "Connect Google"} loading={busy}>
            <p className="text-sm text-muted-foreground">
              {isConnected
                ? "You're all set. The Network will keep your profile and schedule up to date automatically."
                : "Connect Gmail & Calendar so The Network knows what you're into and handles scheduling automatically."}
            </p>
            {notice ? <Alert variant="ok">{notice}</Alert> : null}
            <div className="flex flex-wrap items-center gap-3">
              {isConnected ? (
                <>
                  <Button asChild>
                    <a href={messagesHref}>Open Messages</a>
                  </Button>
                  {google ? (
                    <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => onDisconnect(google.id)}>
                      Disconnect
                    </Button>
                  ) : null}
                </>
              ) : (
                <Button type="button" loading={busy} onClick={onConnectGoogle}>
                  Connect Google
                </Button>
              )}
            </div>
            <FieldError>{error}</FieldError>
            <p className="text-xs text-muted-foreground">{help}</p>
          </StepFrame>
        );
    }
  };

  return (
    <OneStepPage
      notice="NoStepNotice"
      waiting={screen === "Opening"}
      stepKey={screen}
      className={cn(className)}
      {...props}
    >
      {body()}
    </OneStepPage>
  );
}
