// slop.date member-facing copy. Every string still passes the core leak gate (LeakGuard) before it
// is sent: explanations in explain.ts, probes in attention.buildProbe. Distances are bands only
// ("2-5 mi"), never miles to a decimal, a zip or a coordinate. Declines are silent; nothing ever
// says why someone said no, and nothing claims a compatibility score. A probe can carry one photo of
// an adult who consented to photo use (slopProbeMessage); nothing in the text ever describes it.
import type { Facet } from "@thenetwork/core";

export const SLOP_FACET_PHRASE: Partial<Record<Facet["kind"], string>> = { interest: "is into" };
export const SLOP_SAFE_FALLBACK = "I think you two could have a good first date.";
export const SLOP_LANE_ACTIVITY: Record<string, string> = { romance: "a first date" };

/** Ask-before-proposing questions (reason -> text). One question per message, about the member only. */
export const SLOP_ASK_QUESTIONS: Record<string, string> = {
  slop_orientation: "Before I suggest anyone: who are you hoping to meet (name any of women, men, or nonbinary people), and how do you describe yourself?",
  slop_age_range: "What age range feels right for the people I suggest?",
  slop_distance: "How far would you go for a first date? Just your city, or within 2, 5, 10, 25, 50 or 100 miles of your zip?",
  slop_basics: "Quick one so I don't waste your evenings: any dealbreakers (smoking, kids, faith, politics), and are you looking for something casual or longer-term?",
  slop_location: "What's your zip code or neighborhood? It's only used to work out rough distances.",
  slop_zip: "I don't recognize that zip code yet. What's a nearby zip, or which neighborhood are you in? It's only used to work out rough distances.",
  slop_widen: "Not many people match your distance right now. Would you consider people up to 25 miles away?",
  slop_type: "And what's your type? Describe the kind of person you click with, and how your friends would describe you.",
  // networkPack's reason, kept so a shared ask record from the platform always has a text.
  romance_prefs: "Before I suggest anyone to date: who are you hoping to meet, and what age range feels right?",
};

/**
 * The anonymous probe (PRD 40.5): it says plainly that it is a date, gives the planned activity and
 * the time options, and at most one shareable fact about the other person. It can carry one photo of
 * the other person (founder decision 2026-10-08; `slopProbeMessage` and plan.ts `probePhotoRefs`),
 * but never their name, contact, employer, area code or zip (the core passes the recipient's own
 * area; slop never prints it). Name and contact stay hidden until both say yes.
 */
export function slopProbeText(ctx: { when: string; times?: boolean }, activity: string, attribute?: string, about?: string): string {
  const who = about ? ` They're ${about.replace(/[.\s]+$/, "")}.` : "";
  const also = attribute ? ` They're into ${attribute.replace(/[.\s]+$/, "")}.` : "";
  return `There's someone I think you might like to go on a date with: ${activity.replace(/[.\s]+$/, "")}, ${ctx.when}.${who}${also} Want me to check if they're up for it? I'll only tell you who it is if you both say yes.${ctx.times ? " Tell me which time works, or no." : ""}`;
}

/** The booked date after both said yes: a public place, the share-my-date tip and the check-in to come. */
export const slopBookedText = (other: string, when: string, where: string): string => {
  const who = other.trim() || "your date";
  const at = when.trim() ? `, ${when.trim()}` : "";
  const place = where.trim() ? `Meet at ${where.trim()}, a public place.` : "Meet in a public place.";
  return `You're both in: a first date with ${who}${at}. ${place} Reply if you can't make it. Tip: forward this text to a friend so someone knows where you'll be. I'll check in after to see how it went.`;
};

/** The check-in after the date: how it went, and how to report anything that felt wrong. */
export const slopCheckInText = (other: string): string =>
  `How did your date with ${other} go? If anything felt wrong (they were rude, didn't show, or weren't who they said), tell me and I'll pass it to our safety team. If you ever feel unsafe, call 911 first.`;

/** The sentence added when the probe carries the other person's photo. It names no one and describes nothing. */
export const SLOP_PROBE_PHOTO_LINE = "I've attached a photo they chose to share; their name and number stay private until you both say yes.";

/**
 * The probe as sent: the core probe text (already through the leak gate) plus, when `photos` is not
 * empty, the photo line before the question, and the photo ids to attach (opaque ids the platform
 * resolves; at most one). With an empty list the text is unchanged.
 */
export function slopProbeMessage(probe: { text: string }, photos: readonly { id: string }[] = []): { text: string; photos: string[] } {
  const ids = photos.slice(0, 1).map(p => p.id);
  if (!ids.length) return { text: probe.text, photos: [] };
  const at = probe.text.indexOf(" Want me to check");
  const text = at >= 0 ? `${probe.text.slice(0, at)} ${SLOP_PROBE_PHOTO_LINE}${probe.text.slice(at)}` : `${probe.text} ${SLOP_PROBE_PHOTO_LINE}`;
  return { text, photos: ids };
}

/** Age band for a probe or a reveal ("late 20s"), never the exact age. */
export function ageBand(age: number): string {
  if (age < 20) return "18-19";
  const d = Math.floor(age / 10) * 10, r = age % 10;
  return `${r <= 3 ? "early" : r <= 6 ? "mid" : "late"} ${d}s`;
}

/** Grammatically natural age-band phrase ("aged 18-19" vs "in their late 20s"). */
export function ageBandPhrase(age: number): string {
  const band = ageBand(age);
  return age < 20 ? `aged ${band}` : `in their ${band}`;
}

/** "about 2-5 mi away" / "under 2 mi away": a band, never a number of miles. */
export const distancePhrase = (band: string) => (band.startsWith("under") ? `${band} away` : `about ${band} away`);

export const DATING_FACET_PHRASE = SLOP_FACET_PHRASE;
export const DATING_SAFE_FALLBACK = SLOP_SAFE_FALLBACK;
export const DATING_LANE_ACTIVITY = SLOP_LANE_ACTIVITY;
export const DATING_ASK_QUESTIONS = SLOP_ASK_QUESTIONS;
export const DATING_PROBE_PHOTO_LINE = SLOP_PROBE_PHOTO_LINE;
export const datingProbeText = slopProbeText;
export const datingBookedText = slopBookedText;
export const datingCheckInText = slopCheckInText;
export const datingProbeMessage = slopProbeMessage;
