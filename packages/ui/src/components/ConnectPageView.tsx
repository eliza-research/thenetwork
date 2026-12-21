import { type ComponentProps, type ReactNode } from "react";
import { supportEmail } from "@thenetwork/core/rules/brandIdentity";
import type { ConnectSyncMode } from "../api/connect.ts";
import type { ConnectController } from "../hooks/useConnectPage.ts";
import { cn, focusRing } from "../lib/cn.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { FieldError } from "./FieldError.tsx";
import { Link } from "./Link.tsx";
import { OneStepPage } from "./OneStepPage.tsx";
import { StepFrame } from "./StepFrame.tsx";
import { StepSignInView } from "./StepSignInView.tsx";

export type ConnectPageViewProps = Omit<ComponentProps<"div">, "children"> & ConnectController;

const SYNC_MODE_OPTIONS: ReadonlyArray<{ value: ConnectSyncMode; label: string; hint: string }> = [
  { value: "manual_once", label: "One-time review", hint: "Pull a one-time batch of suggestions to approve." },
  { value: "continuous_proposals", label: "Ongoing proposals", hint: "Propose updates as plans or routines change (always asks before saving)." },
  { value: "scheduling_freebusy", label: "Scheduling free/busy only", hint: "Check anonymous busy times when booking meetups; never read Gmail." },
];

const help: ReactNode = (
  <>
    Need help? Email <Link href={`mailto:${supportEmail}`}>{supportEmail}</Link>.
  </>
);

/**
 * Minimal 1-tap /connect page for connecting Google (Gmail + Calendar) through Eliza Cloud's OAuth vault
 * and reviewing staged suggestions before anything enters matching facts.
 */
export function ConnectPageView({
  screen,
  signIn,
  siteKey,
  busy,
  error,
  notice,
  sources,
  activeBatch,
  syncMode,
  selectedSuggestions,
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
  onSyncModeChange,
  onConnectGoogle,
  onDisconnect,
  onToggleSuggestion,
  onScopeChange,
  onValueChange,
  onConfirmSuggestions,
  className,
  ...props
}: ConnectPageViewProps) {
  const google = sources.find((s) => s.provider === "google");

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
            lead="Confirm your number to connect optional Google context."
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
          <StepFrame title="Connect Google" loading={busy}>
            <p className="text-sm text-muted-foreground">
              Optionally connect Gmail and Google Calendar for sharper matches and live free/busy scheduling. Raw emails and event titles are never saved — only items you review and confirm go into your profile.
            </p>
            {notice ? <Alert variant="ok">{notice}</Alert> : null}
            <div className="flex flex-col gap-4 rounded-md border border-border p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="font-medium text-foreground">Google (Gmail &amp; Calendar)</p>
                  <p className="text-sm text-muted-foreground">
                    {google?.status === "connected"
                      ? "Connected"
                      : google?.status === "pending"
                        ? "Authorization started"
                        : "Not connected"}
                  </p>
                </div>
                {google ? (
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => onDisconnect(google.id)}>
                    Disconnect
                  </Button>
                ) : null}
              </div>
              <fieldset className="flex flex-col gap-2">
                <legend className="text-sm font-medium text-foreground">Sync mode</legend>
                {SYNC_MODE_OPTIONS.map((opt) => (
                  <label key={opt.value} className="flex items-start gap-2.5 text-sm">
                    <input
                      type="radio"
                      name="syncMode"
                      value={opt.value}
                      checked={syncMode === opt.value}
                      disabled={busy}
                      onChange={() => onSyncModeChange(opt.value)}
                      className={`${focusRing} mt-0.5 size-4 accent-primary`}
                    />
                    <span>
                      <span className="font-medium text-foreground">{opt.label}</span>
                      <span className="block text-muted-foreground">{opt.hint}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
              <Button type="button" loading={busy} onClick={onConnectGoogle} className="self-start">
                {google?.status === "connected" ? "Reconnect Google" : "Connect Google"}
              </Button>
            </div>

            {activeBatch && activeBatch.suggestions.length > 0 ? (
              <div className="flex flex-col gap-3 rounded-md border border-border p-4">
                <div>
                  <h2 className="text-base font-medium text-foreground">Review before saving</h2>
                  <p className="text-sm text-muted-foreground">Nothing is pre-selected. Tick only what you want added to your profile.</p>
                </div>
                <div className="flex flex-col gap-3">
                  {activeBatch.suggestions.map((item) => {
                    const sel = selectedSuggestions[item.id] ?? { checked: false, scope: item.scope, value: item.value };
                    return (
                      <div key={item.id} className="flex flex-col gap-2 rounded border border-border/70 p-3">
                        <label className="flex items-start gap-2.5 text-sm">
                          <input
                            type="checkbox"
                            checked={sel.checked}
                            disabled={busy}
                            onChange={(e) => onToggleSuggestion(item.id, e.target.checked)}
                            className={`${focusRing} mt-1 size-4 accent-primary`}
                          />
                          <span className="flex-1">
                            <span className="text-xs uppercase tracking-wide text-muted-foreground">
                              {item.source === "gmail" ? "Gmail" : "Calendar"} · {item.kind.replace("_", " ")}
                            </span>
                            <input
                              type="text"
                              value={sel.value}
                              disabled={busy}
                              maxLength={400}
                              onChange={(e) => onValueChange(item.id, e.target.value)}
                              className={`${focusRing} mt-1 w-full rounded border border-input bg-background px-2 py-1 text-sm text-foreground`}
                            />
                          </span>
                        </label>
                        {sel.checked ? (
                          <div className="flex items-center gap-3 pl-6 text-xs text-muted-foreground">
                            <span>Visibility:</span>
                            <label className="flex items-center gap-1">
                              <input
                                type="radio"
                                name={`scope-${item.id}`}
                                checked={sel.scope === "matchable"}
                                disabled={busy}
                                onChange={() => onScopeChange(item.id, "matchable")}
                              />
                              Matchable
                            </label>
                            <label className="flex items-center gap-1">
                              <input
                                type="radio"
                                name={`scope-${item.id}`}
                                checked={sel.scope === "agent_private"}
                                disabled={busy}
                                onChange={() => onScopeChange(item.id, "agent_private")}
                              />
                              Private only
                            </label>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
                <Button type="button" loading={busy} onClick={onConfirmSuggestions} className="self-start">
                  Save confirmed items
                </Button>
              </div>
            ) : null}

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
