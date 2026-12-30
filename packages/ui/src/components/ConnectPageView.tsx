import { useState, type ComponentProps, type ReactNode } from "react";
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
  agentPrompt?: string;
  skillUrl?: string;
};

const DEFAULT_MESSAGES_HREF = "sms:+18087881821";
const ALLOWED_MESSAGES_PROTOCOLS = new Set(["sms:", "https:", "http:", "mailto:", "tel:"]);

function safeMessagesHref(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return DEFAULT_MESSAGES_HREF;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return DEFAULT_MESSAGES_HREF;
  }
  if (trimmed.startsWith("/")) {
    return trimmed.startsWith("//") || trimmed.startsWith("/\\") ? DEFAULT_MESSAGES_HREF : trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    return ALLOWED_MESSAGES_PROTOCOLS.has(parsed.protocol) ? trimmed : DEFAULT_MESSAGES_HREF;
  } catch {
    return DEFAULT_MESSAGES_HREF;
  }
}

const help: ReactNode = (
  <>
    Need help? Email <Link href={`mailto:${supportEmail}`}>{supportEmail}</Link>.
  </>
);

/**
 * Clean profile-building hub (`/connect`): copy the AI agent prompt (ChatGPT, Claude, etc.)
 * or connect Google (Gmail & Calendar) in one tap.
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
  identityCheck,
  onStartIdentityCheck,
  onConnectGoogle,
  onDisconnect,
  messagesHref = DEFAULT_MESSAGES_HREF,
  agentPrompt = "",
  skillUrl,
  className,
  ...props
}: ConnectPageViewProps) {
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const google = sources.find((s) => s.provider === "google" && s.status === "connected")
    ?? sources.find((s) => s.provider === "google");
  const resolvedMessagesHref = safeMessagesHref(messagesHref);
  const isConnected = google?.status === "connected";
  const promptText = agentPrompt.trim();

  const copyAgentPrompt = async () => {
    if (!promptText) return;
    try {
      await navigator.clipboard.writeText(promptText);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 2400);
    } catch {
      setCopiedPrompt(false);
    }
  };

  const agentCard = promptText ? (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-col gap-1">
        <p className="text-sm font-medium text-foreground">Fill from your AI (ChatGPT, Claude, etc.)</p>
        <p className="text-xs text-muted-foreground">
          Paste this into your AI chat — it drafts your profile from past chats, links your phone, and offers optional Google sync.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="sm" onClick={() => void copyAgentPrompt()}>
          {copiedPrompt ? "Copied prompt" : "Copy AI prompt"}
        </Button>
        {skillUrl ? (
          <Link href={skillUrl} className="text-xs text-muted-foreground">
            View skill
          </Link>
        ) : null}
      </div>
    </div>
  ) : null;

  const body = (): ReactNode => {
    switch (screen) {
      case "Opening":
        return null;
      case "SignIn":
        return (
          <div className="flex flex-col gap-6">
            {identityCheck === "NotAsked" ? agentCard : null}
            <StepSignInView
              signIn={signIn}
              siteKey={siteKey}
              title={identityCheck === "NotAsked" ? "Connect Google (Gmail & Calendar)" : "ID check"}
              lead={identityCheck === "NotAsked"
                ? "Confirm your phone number to connect Gmail & Calendar in one tap."
                : "Confirm your phone number to start the ID check."}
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
          </div>
        );
      case "NotMember":
        return (
          <StepFrame title="Build your profile">
            {agentCard}
            <p className="text-sm text-muted-foreground">To connect Google directly, join with your phone number first.</p>
            <p><Link href="/join">Join with phone</Link></p>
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
            <p className="text-foreground">Connected sources are available for adult accounts (18+) only.</p>
            <p><Link href="/">Back to home</Link></p>
          </StepFrame>
        );
      case "Unreachable":
        return (
          <StepFrame title="Couldn't load your sources">
            {agentCard}
            <p className="text-foreground">Refresh the page to try connecting Google again. {help}</p>
          </StepFrame>
        );
      case "Ready":
        if (identityCheck === "Returned") {
          return (
            <StepFrame title="ID check">
              <p className="text-foreground">Thanks. Your check is with our ID partner now, and we use the result as soon as it is in.</p>
              <Button asChild>
                <a href={messagesHref}>Open Messages</a>
              </Button>
            </StepFrame>
          );
        }
        if (identityCheck === "Asked") {
          return (
            <StepFrame title="ID check" loading={busy}>
              <p className="text-foreground">
                Before an introduction, we check that you are you and 18 or older. You take a photo of your ID and a selfie. We only keep the result.
              </p>
              <Button type="button" loading={busy} onClick={onStartIdentityCheck}>
                Start the ID check
              </Button>
              <FieldError>{error}</FieldError>
              <p className="text-xs text-muted-foreground">{help}</p>
            </StepFrame>
          );
        }
        return (
          <StepFrame title="Build your profile" loading={busy}>
            <p className="text-sm text-muted-foreground">
              Add context so The Network gets better matches and plans for you automatically.
            </p>
            {agentCard}
            <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
              <div className="flex flex-col gap-1">
                <p className="text-sm font-medium text-foreground">
                  {isConnected ? "Google connected (Gmail & Calendar)" : "Connect Google (Gmail & Calendar)"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {isConnected
                    ? "You're all set. The Network keeps your interests and availability up to date automatically."
                    : "One tap so The Network learns what you're into and handles scheduling automatically."}
                </p>
              </div>
              {notice ? <Alert variant="ok">{notice}</Alert> : null}
              <div className="flex flex-wrap items-center gap-3">
                {isConnected ? (
                  <>
                    <Button asChild>
                      <a href={resolvedMessagesHref}>Open Messages</a>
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
            </div>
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
