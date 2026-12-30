import { getCity } from "@thenetwork/core";
import { initial, step as stepProfileRead, type ProfileRead } from "@thenetwork/core/rules/savedProfileRead";
import { savedProfileFitsReply, savedProfileLocation } from "@thenetwork/core/rules/savedProfileJourney";
import { APPS, keywordApp, type AppId, type AppInfo } from "@thenetwork/platform/apps";
import type { Membership } from "@thenetwork/platform/store";

export type ProfileReadRequest = { decision: ProfileRead; app?: AppId };

export function profileReadRequest(
  text: string,
  apps: Record<AppId, Pick<AppInfo, "id" | "domain">> = APPS,
): ProfileReadRequest | undefined {
  let t = text
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?]+$/u, "");
  t = t
    .replace(
      /(?:[.,;!?—–-]\s*|\s+and\s+|\s+)(?:please\s+)?(?:leave it unchanged|keep it unchanged|do not change anything|do not edit it(?: or suggest matches)?|don't edit it(?: or suggest matches)?)$/u,
      "",
    )
    .trim()
    .replace(/[.!?]+$/u, "");
  t = t.replace(/^(?:can|could) you (?:please )?/u, "");
  for (let i = 0; i < 2; i++)
    t = t.replace(/[.,;!?\s]+(?:thank you|thanks|right now|real quick|please|asap|pls|now)$/u, "").trim();
  // A verbatim-read qualifier leaves the subject and all ownership checks intact.
  t = t.replace(/\s+(?:verbatim|(?:exactly\s+)?as\s+(?:(?:it\s+is|it's)\s+)?(?:saved|stored))$/u, "");
  const read =
    /^(?:please )?(?:show|read|check|view|see)(?: me| back| me back)? (.+)$/u.exec(t) ??
    /^(?:please )?(?:let me|i want to|i'd like to|i would like to) (?:see|view|check|read) (.+)$/u.exec(t) ??
    /^what does (.+) say$/u.exec(t) ??
    /^what(?: is|'s|s) (?:on|in) (.+)$/u.exec(t) ??
    /^what(?: is|'s|s) (.+)$/u.exec(t);
  const raw = read?.[1] ?? "";
  const located = /^(.+? profiles?(?:\s+(?:i saved|you saved|you have saved))?)\s+(?:on|in)\s+(.+)$/u.exec(
    raw.replace(/^(?:saved\s+)?(?:on|in)\s+/u, ""),
  );
  const trailingApp = located ? keywordApp(located[2]!.trim(), apps) : undefined;
  const subjectPhrase = trailingApp ? located![1]! : raw.replace(/^(?:saved\s+)?(?:on|in)\s+/u, "");
  const trailingAppText = trailingApp ? located![2]!.trim() : undefined;
  const otherPossessive = /^my (?:[\p{L}][\p{L}'-]*\s+)*[\p{L}][\p{L}-]*(?:'s|s')\s+(?:(?:saved|stored|current)\s+)*(?:[\p{L}\p{N}.'-]+(?:\s+(?:and|or)\s+[\p{L}\p{N}.'-]+)*\s+)?(?:(?:saved|stored|current)\s+)*profiles?(?:\s+(?:i saved|you saved|you have saved))?$/u.test(subjectPhrase);
  const wholeRead = !!read && (otherPossessive || /^(?:my|the|his|her|their|your|ur|[\p{L}][\p{L}'-]*'s)\s+(?:(?:saved|stored|current)\s+)*(?:[\p{L}\p{N}.'-]+(?:\s+(?:and|or)\s+[\p{L}\p{N}.'-]+)*\s+)?(?:(?:saved|stored|current)\s+)*profiles?(?:\s+(?:i saved|you saved|you have saved))?$/u.test(subjectPhrase));
  const ownSubject =
    !otherPossessive &&
    (subjectPhrase.startsWith("my ") ||
      (subjectPhrase.startsWith("the ") && /\s(?:i saved|you saved|you have saved)$/u.test(subjectPhrase)));
  const subject = subjectPhrase.replace(/^(?:my|the) /u, "").replace(/ (?:i saved|you saved|you have saved)$/u, "");
  const appText = subject
    .replace(/\bprofiles?$/u, "")
    .replace(/\b(?:saved|stored|current)\b/gu, "")
    .trim();
  const slotApp = appText ? keywordApp(appText, apps) : undefined;
  const app = trailingApp ?? slotApp;
  const appKnown =
    app !== undefined &&
    (!appText || slotApp !== undefined) &&
    !(slotApp && trailingApp && slotApp !== trailingApp);
  const facts = {
    readForm: wholeRead,
    namesProfile: /\bprofiles?\b/u.test(raw),
    asksChange: /\b(?:edit|change|update|delete|remove|replace|set|save|join|leave|stop|start|add|enroll|suggest|introduce)\b/u.test(t),
    ownSubject,
    endsWithProfile: /\bprofiles?$/u.test(subject),
    hasAppName: !!appText || !!trailingAppText,
    appKnown,
  };
  const decision = stepProfileRead(initial, { type: "classifyRead", facts });
  if (decision.phase !== "AwaitingAuthority") return;
  return { decision, app: decision.intent === "NamedRead" ? app : undefined };
}

function clipText(value: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (value.length <= maxLen) return value;
  if (maxLen === 1) return "…";
  return `${value.slice(0, maxLen - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

export interface SavedProfileExtras {
  entityTags?: readonly string[];
  redLines?: readonly string[];
  availability?: readonly string[];
  activeLanes?: readonly string[];
  activeIntents?: readonly string[];
  googleConnected?: boolean;
}

const INTERNAL_TAG_PREFIX_RE = /^(?:verify|safety|appearance|photo_readiness|hv|review):/i;

const RED_LINE_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  strict_sober: "alcohol-free",
  non_drinker: "no alcohol",
  nondrinker: "no alcohol",
  no_alcohol: "no alcohol",
  alcohol_free: "alcohol-free",
  alcohol_optional: "alcohol-optional",
  halal: "halal",
  kosher: "kosher",
  gluten_free: "gluten-free",
  vegetarian: "vegetarian",
  vegan: "vegan",
  severe_allergen: "severe allergy",
  nut_allergy: "nut allergy",
  peanut_allergy: "peanut allergy",
  shellfish_allergy: "shellfish allergy",
  wheelchair: "wheelchair accessible",
  wheelchair_accessible: "wheelchair accessible",
  low_walking: "minimal walking",
  smoke_free: "smoke-free",
  no_smoking: "smoke-free",
  low_noise: "quiet spots",
  daytime_only: "daytime only",
  women_only: "women only",
  all_ages: "all ages",
};

const RED_LINE_EQUIVALENT_TAG_LABELS: Readonly<Record<string, readonly string[]>> = {
  strict_sober: ["strict sober", "sober", "alcohol-free", "alcohol free"],
  alcohol_free: ["strict sober", "sober", "alcohol-free", "alcohol free"],
  non_drinker: ["non-drinker", "non drinker", "no alcohol"],
  nondrinker: ["non-drinker", "non drinker", "no alcohol"],
  no_alcohol: ["non-drinker", "non drinker", "no alcohol"],
  alcohol_optional: ["alcohol optional", "alcohol-optional"],
  smoke_free: ["smoke-free", "smoke free", "no smoking"],
  no_smoking: ["smoke-free", "smoke free", "no smoking"],
  gluten_free: ["gluten-free", "gluten free"],
  severe_allergen: ["severe food allergy", "severe allergy"],
  severe_allergy: ["severe food allergy", "severe allergy"],
  wheelchair: ["wheelchair accessible", "wheelchair"],
  wheelchair_accessible: ["wheelchair accessible", "wheelchair"],
  low_walking: ["low walking", "minimal walking"],
  low_noise: ["low noise", "quiet spots"],
  daytime_only: ["daytime only"],
  women_only: ["women-only venues", "women only"],
  all_ages: ["all ages"],
};

function redLineCoveredTagLabels(rawRedLines: readonly string[], displayedRedLines: readonly string[] | undefined): Set<string> {
  const covered = new Set<string>();
  if (!displayedRedLines?.length) return covered;
  const shownSet = new Set(displayedRedLines.map((v) => v.trim().toLowerCase()));
  for (const label of shownSet) covered.add(label);
  for (const raw of rawRedLines) {
    const label = formatRedLineLabel(raw);
    if (!label || !shownSet.has(label.toLowerCase())) continue;
    const key = raw.trim().toLowerCase().replace(/^redline:/, "").replace(/[\s-]+/g, "_");
    for (const eq of RED_LINE_EQUIVALENT_TAG_LABELS[key] ?? []) covered.add(eq);
    const labelKey = label.toLowerCase().replace(/[\s-]+/g, "_");
    for (const eq of RED_LINE_EQUIVALENT_TAG_LABELS[labelKey] ?? []) covered.add(eq);
  }
  return covered;
}

export function formatRedLineLabel(raw: string): string {
  const clean = raw.trim();
  if (!clean) return "";
  const stripped = clean.replace(/^redline:/i, "").trim();
  const key = stripped.toLowerCase();
  const mapped = RED_LINE_DISPLAY_LABELS[key];
  if (mapped) return mapped;
  if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/i.test(stripped)) {
    return stripped.replace(/_/g, " ").toLowerCase();
  }
  return stripped;
}

function dedupeClean(values: readonly string[] | undefined): string[] | undefined {
  if (!values?.length) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const clean = raw.trim();
    if (!clean || INTERNAL_TAG_PREFIX_RE.test(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out.length ? out : undefined;
}

function compactListLine(label: string, items: readonly string[] | undefined, maxShown: number, maxChars: number): string | undefined {
  if (!items?.length) return undefined;
  const shown = items.slice(0, maxShown);
  const extra = items.length - shown.length;
  return clipText(`${label}: ${shown.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`, maxChars);
}

const profileLabel = (app: AppInfo): string => (app.id === "ntwrk" ? "Network" : app.name);

function compactProfileText(
  app: AppInfo,
  parts: {
    title: string;
    about?: string;
    interests?: string[];
    entityTags?: string[];
    dealbreakers?: string[];
    redLines?: string[];
    availability?: string[];
    activeLanes?: string[];
    activeIntents?: string[];
    zip?: string;
    googleConnected?: boolean;
  },
): string {
  const header = `Here's your ${profileLabel(app)} profile (summary):`;
  const footer = "Reply anytime to update it.";
  const fixed = [
    parts.title,
    compactListLine("Active lanes", parts.activeLanes, 4, 100),
    parts.googleConnected ? "Google: connected (Gmail & Calendar)" : undefined,
    parts.zip ? `Postal code: ${parts.zip}` : undefined,
  ].filter((v): v is string => !!v);
  const extraLines = [
    compactListLine("Interests", parts.interests, 6, 200),
    compactListLine("Tags", parts.entityTags, 6, 200),
    compactListLine("Dealbreakers", parts.dealbreakers, 6, 200),
    compactListLine("Red lines", parts.redLines, 5, 180),
    compactListLine("Availability", parts.availability, 4, 160),
    compactListLine("Active intents", parts.activeIntents, 3, 200),
  ].filter((v): v is string => !!v);
  const assemble = (about?: string, extras: readonly string[] = extraLines) => {
    const lines = [...fixed, about, ...extras].filter((v): v is string => !!v);
    return `${header}\n${lines.join("\n")}\n\n${footer}`;
  };
  const baseLen = assemble(undefined).length;
  const remaining = 1600 - baseLen - 1;
  if (parts.about && remaining >= 24) {
    const candidate = assemble(clipText(parts.about, remaining));
    if (savedProfileFitsReply(candidate.length)) return candidate;
  }
  const minimal = assemble(undefined);
  if (savedProfileFitsReply(minimal.length)) return minimal;
  for (let keep = extraLines.length - 1; keep >= 0; keep--) {
    const trimmed = assemble(undefined, extraLines.slice(0, keep));
    if (savedProfileFitsReply(trimmed.length)) return trimmed;
  }
  const shortest = `${header}\n${clipText(parts.title, 200)}\n\n${footer}`;
  return savedProfileFitsReply(shortest.length) ? shortest : "Your profile is too long for one text. Reply anytime to update it.";
}

export function savedProfileText(app: AppInfo, membership: Membership, age?: number, extras?: SavedProfileExtras): string {
  const p = membership.profile;
  const waitlistCity = typeof p.waitlistCity === "string" && p.waitlistCity.trim() ? p.waitlistCity.trim() : undefined;
  const neighborhood = typeof p.neighborhood === "string" ? p.neighborhood : undefined;
  const label = savedProfileLocation(!!neighborhood?.trim(), typeof p.homeCity === "string" ? p.homeCity : "");
  const location = waitlistCity ? `${waitlistCity} (waitlist)`
    : label === "NeighborhoodLabel" ? neighborhood
      : label === "BayAreaLabel" ? "San Francisco / Bay Area"
        : label === "NewYorkLabel" ? "New York City"
          : typeof p.homeCity === "string" ? getCity(p.homeCity)?.name : undefined;
  const title = [membership.firstName, age === undefined ? undefined : String(age), location]
    .filter(Boolean)
    .join(" · ");
  const about = typeof p.about === "string" && p.about.trim() ? p.about.trim() : undefined;
  const interests = Array.isArray(p.interests) && p.interests.every((v) => typeof v === "string") && p.interests.length
    ? p.interests
    : undefined;
  const dealbreakers = dedupeClean(
    Array.isArray(p.dealbreakers)
      ? p.dealbreakers.filter((v): v is string => typeof v === "string")
      : undefined,
  );
  const dealbreakerSet = new Set((dealbreakers ?? []).map((v) => v.toLowerCase()));
  const profileRedLines = Array.isArray(p.redLines)
    ? p.redLines.filter((v): v is string => typeof v === "string")
    : [];
  const rawRedLines = [...profileRedLines, ...(extras?.redLines ?? [])];
  const redLines = dedupeClean(
    rawRedLines
      .map(formatRedLineLabel)
      .filter((v) => v && !dealbreakerSet.has(v.trim().toLowerCase())),
  );
  const coveredTagLabels = redLineCoveredTagLabels(rawRedLines, redLines);
  const entityTags = dedupeClean(
    extras?.entityTags?.filter((tag) => !coveredTagLabels.has(tag.trim().toLowerCase())),
  );
  const availability = dedupeClean(extras?.availability);
  const activeLanes = dedupeClean(extras?.activeLanes);
  const activeIntents = dedupeClean(extras?.activeIntents);
  const zip = typeof p.zip === "string" && p.zip.trim() ? p.zip.trim() : undefined;
  const googleConnected = extras?.googleConnected === true;
  const fields = [
    title,
    about,
    activeLanes ? `Active lanes: ${activeLanes.join(", ")}` : undefined,
    googleConnected ? "Google: connected (Gmail & Calendar)" : undefined,
    interests ? `Interests: ${interests.join(", ")}` : undefined,
    entityTags ? `Tags: ${entityTags.join(", ")}` : undefined,
    dealbreakers ? `Dealbreakers: ${dealbreakers.join(", ")}` : undefined,
    redLines ? `Red lines: ${redLines.join(", ")}` : undefined,
    availability ? `Availability: ${availability.join(", ")}` : undefined,
    activeIntents ? `Active intents: ${activeIntents.join("; ")}` : undefined,
    zip ? `Postal code: ${zip}` : undefined,
  ].filter(Boolean);
  const text = `Here's your ${profileLabel(app)} profile:\n${fields.join("\n")}\n\nReply anytime to update it.`;
  return savedProfileFitsReply(text.length)
    ? text
    : compactProfileText(app, { title, about, interests, entityTags, dealbreakers, redLines, availability, activeLanes, activeIntents, zip, googleConnected });
}
