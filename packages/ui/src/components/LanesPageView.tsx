// spec/lanesPage.md, "Manage my relationship lanes from a link"
import { type ComponentProps, type FormEvent, type ReactNode, useId } from "react";
import { type AppKey, supportEmail } from "../../../core/src/generated/brandIdentity.ts";
import { type LanesError, lanesBusy, lanesScreenWaiting } from "../../../core/src/generated/lanesPage.ts";
import { DEFAULT_MEMBER_WORK_MODES, DOMAIN_IDS } from "../../../core/src/types.ts";
import { apiMessages } from "../api/client.ts";
import type { LanesController } from "../hooks/useLanesPage.ts";
import { cn, focusRing } from "../lib/cn.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { FieldError } from "./FieldError.tsx";
import { LanePicker } from "./LanePicker.tsx";
import { Link } from "./Link.tsx";
import { OneStepPage } from "./OneStepPage.tsx";
import { StepFrame } from "./StepFrame.tsx";
import { StepSignInView } from "./StepSignInView.tsx";

interface QuickTagChip {
  readonly id: string;
  readonly label: string;
  readonly teenAllowed: boolean;
}

const QUICK_TAG_CHIPS: readonly QuickTagChip[] = [
  { id: "interest:hiking", label: "Hiking", teenAllowed: true },
  { id: "interest:running", label: "Running", teenAllowed: true },
  { id: "interest:climbing", label: "Climbing", teenAllowed: true },
  { id: "interest:board_games", label: "Board games", teenAllowed: true },
  { id: "interest:books", label: "Books", teenAllowed: true },
  { id: "interest:music", label: "Music", teenAllowed: true },
  { id: "interest:cooking", label: "Cooking", teenAllowed: true },
  { id: "interest:coffee", label: "Coffee", teenAllowed: true },
  { id: "interest:film", label: "Film", teenAllowed: true },
  { id: "interest:volunteering", label: "Volunteering", teenAllowed: true },
  { id: "interest:startups", label: "Startups", teenAllowed: false },
  { id: "skill:software_eng", label: "Software", teenAllowed: false },
  { id: "skill:design", label: "Design", teenAllowed: false },
];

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
  workModes,
  exchangeEnabled,
  selectedTags,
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
  onWorkModesChange,
  onExchangeEnabledChange,
  onSelectedTagsChange,
  onSubmitLanes,
  ...props
}: LanesPageViewProps) {
  const errorId = useId();
  const loading = lanesBusy(page);
  const error = errors[page.error];
  const disabledDomains = DOMAIN_IDS.filter((domain) => !availableDomains.includes(domain));
  const isMinor = !availableDomains.includes("business") && !availableDomains.includes("dating");
  const showWorkModes = !isMinor && selectedDomains.includes("business");
  const modes = workModes ?? DEFAULT_MEMBER_WORK_MODES;
  const activeTags = selectedTags ?? [];
  const visibleChips = isMinor ? QUICK_TAG_CHIPS.filter((chip) => chip.teenAllowed) : QUICK_TAG_CHIPS;

  const jobsActive = modes.jobsSeeking || modes.jobsOffering;
  const gigsActive = modes.gigsSeeking || modes.gigsOffering;
  const cofoundersActive = modes.cofounderOpen;

  const toggleWorkMode = (kind: "jobs" | "gigs" | "cofounders", checked: boolean) => {
    if (loading || isMinor || !onWorkModesChange) return;
    if (kind === "jobs") {
      onWorkModesChange({ ...modes, jobsSeeking: checked, jobsOffering: checked ? modes.jobsOffering : false });
    } else if (kind === "gigs") {
      onWorkModesChange({ ...modes, gigsSeeking: checked, gigsOffering: checked ? modes.gigsOffering : false });
    } else {
      onWorkModesChange({ ...modes, cofounderOpen: checked });
    }
  };

  const toggleTagChip = (tagId: string) => {
    if (loading || !onSelectedTagsChange) return;
    const next = activeTags.includes(tagId)
      ? activeTags.filter((id) => id !== tagId)
      : [...activeTags, tagId];
    onSelectedTagsChange(next);
  };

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
              {showWorkModes ? (
                <fieldset data-work-modes className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-3 py-2">
                  <legend className="px-1 text-xs font-medium text-muted-foreground">Work types</legend>
                  {(
                    [
                      { key: "jobs", label: "Jobs", checked: jobsActive },
                      { key: "gigs", label: "Gigs", checked: gigsActive },
                      { key: "cofounders", label: "Cofounders", checked: cofoundersActive },
                    ] as const
                  ).map((item) => (
                    <label
                      key={item.key}
                      className={cn(
                        "flex items-center gap-2 text-sm text-card-foreground",
                        loading ? "cursor-not-allowed opacity-70" : "cursor-pointer",
                      )}
                    >
                      <input
                        type="checkbox"
                        data-work-mode={item.key}
                        aria-disabled={loading ? true : undefined}
                        checked={item.checked}
                        onClick={loading ? (event) => event.preventDefault() : undefined}
                        onChange={(event) => toggleWorkMode(item.key, event.target.checked)}
                        className={cn(focusRing, "size-4 shrink-0 accent-primary")}
                      />
                      <span>{item.label}</span>
                    </label>
                  ))}
                </fieldset>
              ) : null}
              <details data-lanes-disclosure className="rounded-lg border border-border bg-card p-3">
                <summary className={cn(focusRing, "cursor-pointer select-none text-sm font-medium text-card-foreground")}>
                  {isMinor ? "Interests" : "Interests & local exchange"}
                </summary>
                <div className="mt-3 flex flex-col gap-3">
                  <div className="flex flex-wrap gap-2" role="group" aria-label="Interests">
                    {visibleChips.map((chip) => {
                      const pressed = activeTags.includes(chip.id);
                      return (
                        <button
                          key={chip.id}
                          type="button"
                          data-tag-chip={chip.id}
                          aria-pressed={pressed}
                          aria-disabled={loading ? true : undefined}
                          onClick={() => toggleTagChip(chip.id)}
                          className={cn(
                            focusRing,
                            "rounded-md border px-2.5 py-1 text-xs font-medium transition-colors duration-fast",
                            pressed
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-border bg-card text-card-foreground hover:bg-accent",
                            loading ? "cursor-not-allowed opacity-70" : "cursor-pointer",
                          )}
                        >
                          {chip.label}
                        </button>
                      );
                    })}
                  </div>
                  {!isMinor ? (
                    <label
                      className={cn(
                        "flex items-center gap-2 border-t border-border pt-3 text-sm text-card-foreground",
                        loading ? "cursor-not-allowed opacity-70" : "cursor-pointer",
                      )}
                    >
                      <input
                        type="checkbox"
                        data-exchange-toggle
                        aria-disabled={loading ? true : undefined}
                        checked={Boolean(exchangeEnabled)}
                        onClick={loading ? (event) => event.preventDefault() : undefined}
                        onChange={(event) => {
                          if (!loading && onExchangeEnabledChange) onExchangeEnabledChange(event.target.checked);
                        }}
                        className={cn(focusRing, "size-4 shrink-0 accent-primary")}
                      />
                      <span>Local exchange</span>
                    </label>
                  ) : null}
                </div>
              </details>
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
