import { getCity } from "@thenetwork/core";
import { initial, step as stepProfileRead, type ProfileRead } from "../../core/src/generated/savedProfileRead.ts";
import { savedProfileFitsReply, savedProfileLocation } from "../../core/src/generated/savedProfileJourney.ts";
import { APPS, keywordApp, type AppId, type AppInfo } from "../../platform/src/apps.ts";
import type { Membership } from "../../platform/src/store.ts";

export type ProfileReadRequest = { decision: ProfileRead; app?: AppId };

const stripTrailingCourtesy = (value: string): string => {
  let next = value;
  for (let i = 0; i < 2; i++) {
    next = next.replace(/[.,;!?\s]+(?:thank you|thanks|right now|real quick|please|asap|pls|now)$/u, "").trim();
  }
  return next.replace(/[.!?]+$/u, "");
};

const APP_SLOT_PATTERN = "(?:(?:the\\s+network|[\\p{L}\\p{N}.'-]+)(?:\\s+(?:and|or)\\s+(?:the\\s+network|[\\p{L}\\p{N}.'-]+))*\\s+)?";
const SAVED_MODS_PATTERN = "(?:(?:saved|stored|current)\\s+)*";
const SAVED_TAIL_PATTERN = "(?:\\s+(?:i saved|you saved|you have saved))?";
const OTHER_POSSESSIVE_RE = new RegExp(
  `^(?:my|the) (?:[\\p{L}][\\p{L}'-]*\\s+)*[\\p{L}][\\p{L}'-]*(?:'s|s')\\s+${SAVED_MODS_PATTERN}${APP_SLOT_PATTERN}${SAVED_MODS_PATTERN}profiles?${SAVED_TAIL_PATTERN}$`,
  "u",
);
const WHOLE_READ_RE = new RegExp(
  `^(?:my|the|his|her|their|your|ur|(?:[\\p{L}][\\p{L}'-]*\\s+)?[\\p{L}][\\p{L}'-]*(?:'s|s'))\\s+${SAVED_MODS_PATTERN}${APP_SLOT_PATTERN}${SAVED_MODS_PATTERN}profiles?${SAVED_TAIL_PATTERN}$`,
  "u",
);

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
  t = stripTrailingCourtesy(t);
  t = t
    .replace(
      /(?:[.,;!?—–-]\s*|\s+and\s+|\s+)(?:please\s+)?(?:leave it unchanged|keep it unchanged|do not change anything|don't change anything|do not edit it(?: or suggest matches)?|don't edit it(?: or suggest matches)?)$/u,
      "",
    )
    .trim()
    .replace(/[.!?]+$/u, "");
  t = t.replace(/^(?:can|could) you (?:please )?/u, "");
  t = stripTrailingCourtesy(t);
  const read =
    /^(?:please )?(?:show|read|check|view|see)(?: me| back| me back)? (.+)$/u.exec(t) ??
    /^(?:please )?(?:let me|i want to|i'd like to|i would like to) (?:see|view|check|read) (.+)$/u.exec(t) ??
    /^what does (.+) say$/u.exec(t) ??
    /^what(?: is|'s|s) (?:on|in) (.+)$/u.exec(t) ??
    /^what(?: is|'s|s) (.+)$/u.exec(t);
  const raw = read?.[1] ?? "";
  const subjectPhrase = raw.replace(/^(?:saved\s+)?(?:on|in)\s+/u, "");
  const otherPossessive = OTHER_POSSESSIVE_RE.test(subjectPhrase);
  const wholeRead = !!read && (otherPossessive || WHOLE_READ_RE.test(subjectPhrase));
  const ownSubject =
    !otherPossessive &&
    (subjectPhrase.startsWith("my ") ||
      (subjectPhrase.startsWith("the ") && /\s(?:i saved|you saved|you have saved)$/u.test(subjectPhrase)));
  const subject = subjectPhrase.replace(/^(?:my|the) /u, "").replace(/ (?:i saved|you saved|you have saved)$/u, "");
  const appText = subject
    .replace(/\bprofiles?$/u, "")
    .replace(/\b(?:saved|stored|current)\b/gu, "")
    .trim();
  const app = appText ? keywordApp(appText, apps) : undefined;
  const facts = {
    readForm: wholeRead,
    namesProfile: /\bprofiles?\b/u.test(raw),
    asksChange: /\b(?:edit|change|update|delete|remove|replace|set|save|join|leave|stop|start|add|enroll|suggest|introduce)\b/u.test(t),
    ownSubject,
    endsWithProfile: /\bprofiles?$/u.test(subject),
    hasAppName: !!appText,
    appKnown: app !== undefined,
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

function compactProfileText(
  app: AppInfo,
  parts: { title: string; about?: string; interests?: string[]; zip?: string },
): string {
  const header = `Here is your saved ${app.name} profile (summary):`;
  const footer = "I left it unchanged.";
  const fixed = [parts.title, parts.zip ? `Postal code: ${parts.zip}` : undefined].filter((v): v is string => !!v);
  const interestItems = parts.interests ?? [];
  let interestsLine: string | undefined;
  if (interestItems.length) {
    const shown = interestItems.slice(0, 6);
    const extra = interestItems.length - shown.length;
    interestsLine = `Interests: ${shown.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`;
    interestsLine = clipText(interestsLine, 240);
  }
  const assemble = (about?: string) => {
    const lines = [...fixed, about, interestsLine].filter((v): v is string => !!v);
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
  const shortest = `${header}\n${clipText(parts.title, 200)}\n\n${footer}`;
  return savedProfileFitsReply(shortest.length) ? shortest : "Your saved profile is too long for one text. I left it unchanged.";
}

export function savedProfileText(app: AppInfo, membership: Membership, age?: number): string {
  const p = membership.profile ?? {};
  const neighborhood = typeof p.neighborhood === "string" && p.neighborhood.trim() ? p.neighborhood.trim() : undefined;
  const homeCity = typeof p.homeCity === "string" ? p.homeCity.trim().toLowerCase() : "";
  const label = savedProfileLocation(!!neighborhood, homeCity);
  const location = label === "NeighborhoodLabel" ? neighborhood
    : label === "BayAreaLabel" ? "San Francisco / Bay Area"
      : label === "NewYorkLabel" ? "New York City"
        : homeCity ? getCity(homeCity)?.name : undefined;
  const firstName = typeof membership.firstName === "string" && membership.firstName.trim() ? membership.firstName.trim() : undefined;
  const ageLabel = typeof age === "number" && Number.isFinite(age) && age >= 0 ? String(Math.floor(age)) : undefined;
  const title = [firstName, ageLabel, location]
    .filter(Boolean)
    .join(" · ");
  const about = typeof p.about === "string" && p.about.trim() ? p.about.trim() : undefined;
  const cleanedInterests = Array.isArray(p.interests) && p.interests.every((v) => typeof v === "string")
    ? p.interests.map((v) => v.trim()).filter(Boolean)
    : [];
  const interests = cleanedInterests.length ? cleanedInterests : undefined;
  const zip = typeof p.zip === "string" && p.zip.trim() ? p.zip.trim() : undefined;
  const fields = [
    title,
    about,
    interests ? `Interests: ${interests.join(", ")}` : undefined,
    zip ? `Postal code: ${zip}` : undefined,
  ].filter(Boolean);
  const text = `Here is your saved ${app.name} profile:\n${fields.join("\n")}\n\nI left it unchanged.`;
  return savedProfileFitsReply(text.length) ? text : compactProfileText(app, { title, about, interests, zip });
}
