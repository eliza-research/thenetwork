// spec/lanesPage.md, "Manage my relationship lanes from a link"
import { type ComponentProps, type FormEvent, type ReactNode, useId } from "react";
import { type AppKey, supportEmail } from "@thenetwork/core/rules/brandIdentity";
import { type LanesError, lanesBusy, lanesScreenWaiting } from "@thenetwork/core/rules/lanesPage";
import { isProtectedCulturalFacet, TAG_BY_ID, TAG_FACET_TO_SPEC, type TagNode } from "../../../core/src/tags/ontology.ts";
import { DEFAULT_MEMBER_WORK_MODES, DOMAIN_IDS, type MemberWorkModes } from "../../../core/src/types.ts";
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

const QUICK_TAG_IDS: readonly string[] = [
  "interest:hiking",
  "interest:bouldering",
  "interest:running",
  "interest:film",
  "interest:ceramics",
  "interest:board_games",
  "interest:books",
  "interest:live_music",
  "interest:cooking",
  "interest:coffee",
  "interest:indie_games",
  "interest:volunteering",
  "skill:software_eng",
  "skill:design",
  "interest:startups",
  "skill:gtm_operator",
  "skill:fundraising",
  "interest:backcountry_travel",
];

const QUICK_TAG_NODES: readonly TagNode[] = QUICK_TAG_IDS.flatMap((id) => {
  const node = TAG_BY_ID.get(id);
  return node ? [node] : [];
});

const isTagVisibleForAge = (tagId: string, isMinor: boolean): boolean => {
  const node = TAG_BY_ID.get(tagId);
  if (!node || node.sensitive || node.adultSubstance) {
    return false;
  }
  const facetSpec = Object.hasOwn(TAG_FACET_TO_SPEC, node.facet) ? TAG_FACET_TO_SPEC[node.facet] : undefined;
  if (!facetSpec || isProtectedCulturalFacet(facetSpec)) {
    return false;
  }
  return !isMinor || (node.teenAllowed && node.allAgesSafe);
};

const formatTagLabel = (tagId: string): string => {
  const node = TAG_BY_ID.get(tagId);
  const raw = node ? node.label : (tagId.includes(":") ? tagId.slice(tagId.indexOf(":") + 1) : tagId).replace(/_/g, " ");
  return raw.length > 0 ? raw.charAt(0).toUpperCase() + raw.slice(1) : tagId;
};

type WorkModeField = keyof MemberWorkModes;

const WORK_MODE_OPTIONS: ReadonlyArray<{ readonly key: string; readonly field: WorkModeField; readonly label: string }> = [
  { key: "hiring", field: "jobsOffering", label: "Hiring" },
  { key: "seeking", field: "jobsSeeking", label: "Seeking" },
  { key: "gigs-posting", field: "gigsOffering", label: "Gigs Posting" },
  { key: "gigs-taking", field: "gigsSeeking", label: "Gigs Taking" },
  { key: "cofounders", field: "cofounderOpen", label: "Cofounders" },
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
  isMinor: explicitIsMinor,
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
  const error = Object.hasOwn(errors, page.error) ? errors[page.error] : undefined;
  const isMinor = explicitIsMinor ?? (!availableDomains.includes("career") && !availableDomains.includes("love"));
  const disabledDomains = DOMAIN_IDS.filter(
    (domain) => !availableDomains.includes(domain) || (isMinor && (domain === "career" || domain === "love")),
  );
  const showWorkModes = !isMinor && availableDomains.includes("career") && selectedDomains.includes("career");
  const modes = workModes ?? DEFAULT_MEMBER_WORK_MODES;
  const activeTags = Array.from(
    new Set((selectedTags ?? []).filter((tagId) => typeof tagId === "string" && isTagVisibleForAge(tagId, isMinor))),
  );
  const activeTagSet = new Set(activeTags);
  const quickChips = QUICK_TAG_NODES.filter(
    (node) => isTagVisibleForAge(node.id, isMinor) && !activeTagSet.has(node.id),
  );

  const toggleWorkMode = (field: WorkModeField, checked: boolean) => {
    if (loading || isMinor || !onWorkModesChange) return;
    onWorkModesChange({ ...modes, [field]: checked });
  };

  const addTagChip = (tagId: string) => {
    if (loading || !onSelectedTagsChange || !isTagVisibleForAge(tagId, isMinor)) return;
    if (activeTagSet.has(tagId)) return;
    onSelectedTagsChange([...activeTags, tagId]);
  };

  const removeSavedTag = (tagId: string) => {
    if (loading || !onSelectedTagsChange) return;
    onSelectedTagsChange(activeTags.filter((id) => id !== tagId));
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
                  <legend className="px-1 text-xs font-medium text-muted-foreground">Work modes</legend>
                  {WORK_MODE_OPTIONS.map((item) => (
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
                        checked={Boolean(modes[item.field])}
                        onClick={loading ? (event) => event.preventDefault() : undefined}
                        onChange={(event) => toggleWorkMode(item.field, event.target.checked)}
                        className={cn(focusRing, "size-4 shrink-0 accent-primary")}
                      />
                      <span>{item.label}</span>
                    </label>
                  ))}
                </fieldset>
              ) : null}
              <details data-lanes-disclosure open className="rounded-lg border border-border bg-card p-3">
                <summary className={cn(focusRing, "cursor-pointer select-none text-sm font-medium text-card-foreground")}>
                  {isMinor ? "Tags" : "Tags & local exchange"}
                </summary>
                <div className="mt-3 flex flex-col gap-3">
                  {activeTags.length > 0 ? (
                    <div className="flex flex-wrap gap-2" role="group" aria-label="Saved tags" data-saved-tags>
                      {activeTags.map((tagId) => {
                        const label = formatTagLabel(tagId);
                        return (
                          <button
                            key={tagId}
                            type="button"
                            data-saved-tag={tagId}
                            aria-label={`Remove ${label}`}
                            aria-disabled={loading ? true : undefined}
                            onClick={() => removeSavedTag(tagId)}
                            className={cn(
                              focusRing,
                              "inline-flex items-center gap-1 rounded-md border border-primary bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors duration-fast",
                              loading ? "cursor-not-allowed opacity-70" : "cursor-pointer",
                            )}
                          >
                            <span>{label}</span>
                            <span aria-hidden="true">×</span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  {quickChips.length > 0 ? (
                    <div className="flex flex-wrap gap-2" role="group" aria-label="Quick tags">
                      {quickChips.map((chip) => {
                        const label = formatTagLabel(chip.id);
                        return (
                          <button
                            key={chip.id}
                            type="button"
                            data-tag-chip={chip.id}
                            aria-disabled={loading ? true : undefined}
                            onClick={() => addTagChip(chip.id)}
                            className={cn(
                              focusRing,
                              "rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-card-foreground transition-colors duration-fast hover:bg-accent",
                              loading ? "cursor-not-allowed opacity-70" : "cursor-pointer",
                            )}
                          >
                            + {label}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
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
