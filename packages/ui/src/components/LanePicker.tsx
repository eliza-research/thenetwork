// spec/memberDomains.md, "Enable domains safely by brand and age"
import { type ComponentProps, useId } from "react";
import type { AppKey } from "@thenetwork/core/rules/brandIdentity";
import { type Brand as MemberDomainBrand, type Domain as MemberDomain, brandDefaultDomains, domainAllowedForAge } from "@thenetwork/core/rules/memberDomains";
import { DOMAIN_IDS, type DomainId } from "../../../core/src/types.ts";
import { cn, focusRing } from "../lib/cn.ts";

const APP_TO_MEMBER_BRAND: Record<AppKey, MemberDomainBrand> = {
  Ntwrk: "NtwrkBrand",
  Love: "LoveBrand",
  Career: "CareerBrand",
  Friendship: "FriendshipBrand",
};

const MEMBER_DOMAIN_TO_ID: Record<MemberDomain, DomainId> = {
  Love: "love",
  Friendship: "friendship",
  Career: "career",
};

const ID_TO_MEMBER_DOMAIN: Record<DomainId, MemberDomain> = {
  love: "Love",
  friendship: "Friendship",
  career: "Career",
};

const LANE_COPY: Readonly<Record<DomainId, { label: string; description: string }>> = {
  career: { label: "Work", description: "Jobs, gigs, and cofounders" },
  friendship: { label: "Friends", description: "Small groups and 1-on-1 friends" },
  love: { label: "Dating", description: "1-on-1 dates" },
};

const LANE_ORDER_BY_APP: Readonly<Record<AppKey, readonly DomainId[]>> = {
  Career: ["career", "friendship", "love"],
  Love: ["love", "friendship", "career"],
  Friendship: ["friendship", "love", "career"],
  Ntwrk: ["friendship", "love", "career"],
};

export const MINOR_LANE_NOTE = "Under 18: friendship introductions only (ages 13–18, within 2 years of your birthday).";

/** Returns the generic display label for the primary lane of an app, or undefined for The Network hub. */
export function primaryLaneLabel(app: AppKey): string | undefined {
  if (app === "Career") return LANE_COPY.career.label;
  if (app === "Love") return LANE_COPY.love.label;
  if (app === "Friendship") return LANE_COPY.friendship.label;
  return undefined;
}

/** Returns the ordered lanes to display for an entry brand, optionally filtered to a surface's allowed lanes. */
export function orderedLanesForApp(app: AppKey, availableLanes?: readonly DomainId[]): DomainId[] {
  const allowed = availableLanes ? new Set(availableLanes) : undefined;
  return LANE_ORDER_BY_APP[app].filter((domain) => !allowed || allowed.has(domain));
}

/** Returns the default selected lanes for an entry brand from `spec/memberDomains.md`. */
export function defaultLanesForApp(app: AppKey, availableLanes?: readonly DomainId[]): DomainId[] {
  const allowed = availableLanes ? new Set(availableLanes) : undefined;
  const defaults = new Set(brandDefaultDomains(APP_TO_MEMBER_BRAND[app]).map((domain) => MEMBER_DOMAIN_TO_ID[domain]));
  return orderedLanesForApp(app, availableLanes).filter((domain) => defaults.has(domain) && (!allowed || allowed.has(domain)));
}

/**
 * Default selected lanes on browser signup forms (`/join` and OAuth signup).
 * Single-lane doors pre-select only their own lane (`slop.date` -> Dating, `friends.help` -> Friends,
 * `peon.biz` -> Work). The Network hub (`ntwrk.party`) starts unchecked so users opt into lanes
 * (especially Dating) explicitly, matching `AuthSignupView` and `spec/memberDomains.md`.
 */
export function signupDefaultLanesForApp(app: AppKey, availableLanes?: readonly DomainId[]): DomainId[] {
  if (app === "Ntwrk") return [];
  return defaultLanesForApp(app, availableLanes);
}

/** Filters a lane selection by age eligibility using the generated `domainAllowedForAge` rule. */
export function filterLanesForAge(lanes: readonly DomainId[], age: number): DomainId[] {
  return lanes.filter((domain) => domainAllowedForAge(ID_TO_MEMBER_DOMAIN[domain], age));
}

export type LanePickerProps = Omit<ComponentProps<"fieldset">, "children" | "onChange"> & {
  /** The entry brand that determines lane ordering and default selection. */
  app?: AppKey;
  /** The fieldset legend text. */
  legend?: string;
  /** Controlled selected lanes; when `onChange` is omitted, used as initial defaultChecked values. */
  selected?: readonly DomainId[];
  /** Lanes offered on this surface (defaults to all three; omits `love` on non-love OpenAI surfaces). */
  availableLanes?: readonly DomainId[];
  /** Lanes the member is not allowed to enable (for example, `love` and `career` for members under 18). */
  disabledLanes?: readonly DomainId[];
  /** True when the entered birthday indicates age 13 to 17 (disables Dating and Work and shows the minor note). */
  minorOnly?: boolean;
  /** Keeps controls interactive-focusable while refusing edits during a request. */
  loading?: boolean;
  /** Renders the minor note element hidden when `minorOnly` is false so server-rendered progressive enhancement can toggle it. */
  liveAgeHint?: boolean;
  /** Called with the updated selected lanes when a checkbox toggles in controlled mode. */
  onChange?: (domains: DomainId[]) => void;
};

/**
 * Relationship lane checkboxes for unified Network signup and lane management.
 * Keeps generic lane labels (Work, Friends, Dating) with entry-brand ordering and strict minor-age disabling.
 */
export function LanePicker({
  app = "Ntwrk",
  legend = "What you're open to",
  selected,
  availableLanes = DOMAIN_IDS,
  disabledLanes,
  minorOnly = false,
  loading = false,
  liveAgeHint = false,
  onChange,
  onClick,
  className,
  ...props
}: LanePickerProps) {
  const baseId = useId();
  const ordered = orderedLanesForApp(app, availableLanes);
  const active = selected ?? defaultLanesForApp(app, availableLanes);
  const disabledSet = new Set<DomainId>(disabledLanes ?? []);
  if (minorOnly) {
    for (const domain of ordered) {
      if (!domainAllowedForAge(ID_TO_MEMBER_DOMAIN[domain], 15)) disabledSet.add(domain);
    }
  }
  // Only an age restriction earns the under-18 note and "18+ only" tags;
  // a lane disabled because this surface does not offer it is not an age claim.
  const hasRestricted = minorOnly;
  const controlled = onChange !== undefined;

  const toggle = (domain: DomainId, checked: boolean) => {
    if (loading || disabledSet.has(domain) || !onChange) return;
    const nextSet = new Set(active);
    if (checked) nextSet.add(domain);
    else nextSet.delete(domain);
    onChange(ordered.filter((item) => nextSet.has(item)));
  };

  return (
    <fieldset data-lane-picker onClick={loading ? undefined : onClick} className={cn("flex flex-col gap-2", className)} {...props}>
      <legend className="mb-1 text-sm font-medium text-foreground">{legend}</legend>
      <div className="flex flex-col gap-2">
        {ordered.map((domain) => {
          const copy = LANE_COPY[domain];
          const id = `${baseId}-${domain}`;
          const restricted = disabledSet.has(domain);
          const isChecked = !restricted && active.includes(domain);
          const adultOnly = domain !== "friendship";
          return (
            <label
              key={domain}
              htmlFor={id}
              data-lane-row={domain}
              className={cn(
                "flex items-start gap-3 rounded-lg border border-border bg-card p-3 transition-colors duration-fast",
                restricted ? "cursor-not-allowed opacity-50" : loading ? "cursor-not-allowed opacity-70" : "cursor-pointer hover:bg-accent",
              )}
            >
              <input
                id={id}
                name="domains"
                type="checkbox"
                value={domain}
                data-lane-checkbox={domain}
                disabled={restricted}
                aria-disabled={loading && !restricted ? true : undefined}
                checked={controlled ? isChecked : undefined}
                defaultChecked={controlled ? undefined : isChecked}
                onClick={loading ? (event) => event.preventDefault() : undefined}
                onChange={controlled ? (event) => toggle(domain, event.target.checked) : undefined}
                className={cn(focusRing, "mt-0.5 size-4 shrink-0 accent-primary disabled:cursor-not-allowed")}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-baseline justify-between gap-2 text-sm font-medium text-card-foreground">
                  <span>{copy.label}</span>
                  {adultOnly && (minorOnly || liveAgeHint) ? (
                    <span data-lane-adult-only={domain} hidden={!minorOnly} className="text-xs font-normal text-muted-foreground">
                      18+ only
                    </span>
                  ) : null}
                </span>
                <span className="text-xs text-muted-foreground">{copy.description}</span>
              </span>
            </label>
          );
        })}
      </div>
      {hasRestricted || liveAgeHint ? (
        <p data-minor-lane-note hidden={!hasRestricted} className="text-sm text-muted-foreground">
          {MINOR_LANE_NOTE}
        </p>
      ) : null}
    </fieldset>
  );
}
