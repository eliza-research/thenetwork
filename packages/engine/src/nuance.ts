// Nuance memory evaluation for the matching engine, judge passes (Pass 1 screen / Pass 3 deep),
// and group planner (plans.ts).
//
// Reads standard Facet rows tagged with `nuance:v1` (zero SQL migration required — stored in
// existing `network.facets` with `kind: "preference"` or `"boundary"`). When a world or candidate
// has no nuance facets, every evaluation returns zero deltas and `undefined` advisories so legacy
// worlds, cache keys, and prompt bytes remain 100% byte-identical.
import type { Facet, MemberId } from "@thenetwork/core";
import { validityIncludes } from "./interval.ts";
import { redactPrivate, scrubIds } from "./judgeCommon.ts";
import type { Venue } from "./packs/network/activities.ts";
import type { Candidate } from "./types.ts";
import type { World } from "./world.ts";

export const NUANCE_FACET_TAG = "nuance:v1";
export const NUANCE_TAG_PREFIX = "nuance:";

export const NUANCE_CATEGORIES = [
  "pet_peeve",
  "social_quirk",
  "venue_vibe",
  "group_size",
  "conversation_style",
  "pacing_energy",
  "activity_preference",
  "post_meetup_reflection",
] as const;

export type NuanceCategory = (typeof NUANCE_CATEGORIES)[number];
export type NuancePolarity = "prefer" | "avoid" | "limit" | "neutral";
export type NuanceSeverity = "hard_clash" | "strong" | "soft";

export interface NuanceConstraints {
  readonly maxGroupSize?: number;
  readonly minGroupSize?: number;
  readonly activityScope?: readonly string[];
  readonly preferQuiet?: boolean;
  readonly avoidLoud?: boolean;
  readonly avoidBars?: boolean;
  readonly preferVenueVibes?: readonly string[];
  readonly avoidVenueVibes?: readonly string[];
}

export interface ParsedNuanceFacet {
  readonly facetId: string;
  readonly memberId: MemberId;
  readonly category: NuanceCategory;
  readonly polarity: NuancePolarity;
  readonly severity: NuanceSeverity;
  readonly topicKey: string;
  readonly summary: string;
  readonly avoidPhrases: readonly string[];
  readonly preferPhrases: readonly string[];
  readonly constraints: NuanceConstraints;
  readonly scope: Facet["scope"];
  readonly confidence: number;
}

export interface NuanceClash {
  readonly severity: NuanceSeverity;
  readonly category: NuanceCategory;
  readonly sourceMemberId: MemberId;
  readonly targetMemberId?: MemberId;
  readonly topicKey: string;
  readonly reason: string;
  readonly score: number;
}

export interface NuanceAlignment {
  readonly category: NuanceCategory;
  readonly memberIds: readonly MemberId[];
  readonly topicKey: string;
  readonly reason: string;
  readonly score: number;
}

export interface NuancePairEvaluation {
  readonly activeNoteCount: number;
  readonly clashes: readonly NuanceClash[];
  readonly alignments: readonly NuanceAlignment[];
  readonly scorePenalty: number;
  readonly socialRiskDelta: number;
  readonly alignmentBonus: number;
  readonly hasHardClash: boolean;
}

export interface CandidateNuanceEvaluation {
  readonly activeNoteCount: number;
  readonly clashes: readonly NuanceClash[];
  readonly alignments: readonly NuanceAlignment[];
  readonly fitDelta: number;
  readonly mutualBenefitDelta: number;
  readonly socialRiskDelta: number;
  readonly hasHardClash: boolean;
}

export interface NuanceJudgeAdvisory {
  readonly member_nuances: readonly {
    readonly ref: string;
    readonly category: NuanceCategory;
    readonly polarity: NuancePolarity;
    readonly severity: NuanceSeverity;
    readonly summary: string;
    readonly visibility: "do_not_quote" | "private_never_quote";
  }[];
  readonly detected_clashes: readonly {
    readonly severity: NuanceSeverity;
    readonly category: NuanceCategory;
    readonly refs: readonly string[];
    readonly reason: string;
  }[];
  readonly detected_alignments: readonly {
    readonly category: NuanceCategory;
    readonly refs: readonly string[];
    readonly reason: string;
  }[];
}

const CATEGORY_SET = new Set<string>(NUANCE_CATEGORIES);
const POLARITY_SET = new Set<string>(["prefer", "avoid", "limit", "neutral"]);
const SEVERITY_SET = new Set<string>(["hard_clash", "strong", "soft"]);

// General stop-words stripped during phrase similarity matching.
// Meaningful temporal/spatial modifiers (before, after, during, quiet, loud, small, large) are kept.
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "could",
  "do", "does", "for", "from", "get", "gets", "getting", "got", "had", "has", "have",
  "her", "him", "his", "i", "if", "in", "into", "is", "it", "its", "just", "kind",
  "like", "lot", "me", "my", "of", "on", "one", "or", "other", "others", "our",
  "people", "person", "really", "she", "he", "so", "some", "somebody", "someone",
  "start", "starts", "starting", "started", "super", "that", "the", "their", "them",
  "there", "they", "thing", "things", "this", "to", "too", "up", "us", "very",
  "was", "we", "were", "what", "when", "where", "which", "who", "will", "with",
  "would", "you", "your",
]);

// General domain-neutral inflection & synonym folding (no single-quirk hardcoding).
const TOKEN_CANON: Readonly<Record<string, string>> = {
  ate: "eat",
  eating: "eat",
  eats: "eat",
  eaten: "eat",
  drank: "drink",
  drinking: "drink",
  drinks: "drink",
  films: "movie",
  film: "movie",
  movies: "movie",
  cinema: "movie",
  screening: "movie",
  screenings: "movie",
  theater: "movie",
  theatre: "movie",
  bars: "bar",
  pubs: "bar",
  pub: "bar",
  clubs: "bar",
  club: "bar",
  nightclub: "bar",
  nightclubs: "bar",
  cocktail: "bar",
  cocktails: "bar",
  noisy: "loud",
  rowdy: "loud",
  boisterous: "loud",
  deafening: "loud",
  crowded: "loud",
  packed: "loud",
  quiet: "quiet",
  quieter: "quiet",
  calm: "quiet",
  cozy: "quiet",
  chill: "quiet",
  intimate: "quiet",
  mellow: "quiet",
  relaxed: "quiet",
  lowkey: "quiet",
  acoustic: "quiet",
  jazzy: "jazz",
  lounges: "lounge",
  cafes: "cafe",
  coffeehouse: "cafe",
  groups: "group",
  gatherings: "group",
  hangouts: "hangout",
  meetups: "meetup",
  dinners: "dinner",
  conversations: "conversation",
  talking: "talk",
  talks: "talk",
  talked: "talk",
  chatting: "talk",
  chatter: "talk",
  chewing: "chew",
  chews: "chew",
  crunching: "crunch",
  crunches: "crunch",
  texting: "phone",
  scrolling: "phone",
  phones: "phone",
  late: "late",
  tardy: "late",
  flaking: "flake",
  flakes: "flake",
  smaller: "small",
  bigger: "large",
  larger: "large",
  huge: "large",
  massive: "large",
};

const NEGATIVE_STANCE_RE = /\b(?:hate|hates|hated|dislike|dislikes|avoid|avoids|can'?t stand|cannot stand|never|don'?t|do not|doesn'?t|does not|won'?t|no\s+|not\s+a\s+fan|pet peeve|bugs me|annoys me|drives me crazy)\b/i;

function stemWord(raw: string): string {
  const w = raw.toLowerCase().replace(/^'+|'+$/g, "");
  if (!w) return "";
  const direct = TOKEN_CANON[w];
  if (direct) return direct;
  if (w.length > 5 && w.endsWith("ing")) {
    const base = w.slice(0, -3);
    return TOKEN_CANON[base] ?? base;
  }
  if (w.length > 4 && w.endsWith("ies")) {
    const base = `${w.slice(0, -3)}y`;
    return TOKEN_CANON[base] ?? base;
  }
  if (w.length > 4 && w.endsWith("es") && /(?:sh|ch|x|z|s)es$/.test(w)) {
    const base = w.slice(0, -2);
    return TOKEN_CANON[base] ?? base;
  }
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) {
    const base = w.slice(0, -1);
    return TOKEN_CANON[base] ?? base;
  }
  if (w.length > 5 && w.endsWith("ed")) {
    const base = w.slice(0, -2);
    return TOKEN_CANON[base] ?? base;
  }
  return w;
}

/** Expand general temporal context cues (e.g. trailers/previews -> before movie) and normalize tokens. */
export function normalizeNuanceTokens(text: string): string[] {
  const expanded = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/\b(?:during\s+(?:the\s+)?)?(?:previews?|trailers?)\b/g, "before movie")
    .replace(/\bpre[- ]?show\b/g, "before movie")
    .replace(/\blow[- ]?key\b/g, "quiet")
    .replace(/\b1[- ]?(?:on|to)[- ]?1\b/g, "one_to_one");
  const rawTokens = expanded.match(/[a-z0-9_]+/g) ?? [];
  const out: string[] = [];
  for (const tok of rawTokens) {
    if (STOP_WORDS.has(tok)) continue;
    const stemmed = stemWord(tok);
    if (!stemmed || stemmed.length < 2 || STOP_WORDS.has(stemmed)) continue;
    out.push(stemmed);
  }
  return out;
}

function uniqueTokens(tokens: readonly string[]): Set<string> {
  return new Set(tokens);
}

function bigramsOf(tokens: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 1 < tokens.length; i++) {
    out.add(`${tokens[i]}_${tokens[i + 1]}`);
  }
  return out;
}

/**
 * Computes semantic overlap (0..1) between an avoided/preferred nuance phrase and a target text.
 * Uses normalized content tokens + ordered bigram bonus so specific multi-word quirks match
 * accurately without false positives on single generic words.
 */
export function nuancePhraseOverlap(phraseA: string, phraseB: string): number {
  const ta = normalizeNuanceTokens(phraseA);
  const tb = normalizeNuanceTokens(phraseB);
  if (ta.length === 0 || tb.length === 0) return 0;
  const setA = uniqueTokens(ta);
  const setB = uniqueTokens(tb);
  let shared = 0;
  for (const t of setA) if (setB.has(t)) shared++;
  if (shared === 0) return 0;
  const coverageA = shared / setA.size;
  const coverageB = shared / setB.size;
  // Require at least 2 shared content tokens when the source phrase has >= 3 distinct tokens
  // (prevents e.g. "before movie" matching any generic "movie" mention with zero shared quirk).
  if (setA.size >= 3 && shared < 2) return 0;
  if (setA.size === 2 && shared < 2) return 0;
  let bigramBonus = 0;
  const bigA = bigramsOf(ta);
  const bigB = bigramsOf(tb);
  if (bigA.size > 0 && bigB.size > 0) {
    let sharedBig = 0;
    for (const bg of bigA) if (bigB.has(bg)) sharedBig++;
    bigramBonus = 0.2 * (sharedBig / Math.min(bigA.size, bigB.size));
  }
  return Math.min(1, 0.7 * coverageA + 0.3 * coverageB + bigramBonus);
}

/** True when a plain-text facet is stating an avoidance/negation rather than an affirmative trait/habit. */
export function textExpressesAvoidance(text: string): boolean {
  return NEGATIVE_STANCE_RE.test(text);
}

export function isNuanceFacet(facet: Pick<Facet, "tags">): boolean {
  return facet.tags.includes(NUANCE_FACET_TAG);
}

function decodeTagPhrase(raw: string): string {
  return raw.replace(/_/g, " ").trim();
}

export function parseNuanceFacet(facet: Facet): ParsedNuanceFacet | undefined {
  if (!isNuanceFacet(facet)) return undefined;
  let category: NuanceCategory = "social_quirk";
  let polarity: NuancePolarity = "neutral";
  let severity: NuanceSeverity = "soft";
  let topicKey = facet.id;
  const avoidPhrases: string[] = [];
  const preferPhrases: string[] = [];
  const activityScope: string[] = [];
  const preferVenueVibes: string[] = [];
  const avoidVenueVibes: string[] = [];
  let maxGroupSize: number | undefined;
  let minGroupSize: number | undefined;
  let preferQuiet = false;
  let avoidLoud = false;
  let avoidBars = false;

  for (const raw of facet.tags) {
    const t = raw.trim().toLowerCase();
    if (t.startsWith("nuance:cat:")) {
      const v = t.slice(11);
      if (CATEGORY_SET.has(v)) category = v as NuanceCategory;
    } else if (t.startsWith("nuance:pol:")) {
      const v = t.slice(11);
      if (POLARITY_SET.has(v)) polarity = v as NuancePolarity;
    } else if (t.startsWith("nuance:sev:")) {
      const v = t.slice(11);
      if (SEVERITY_SET.has(v)) severity = v as NuanceSeverity;
    } else if (t.startsWith("nuance:key:")) {
      const v = t.slice(11).trim();
      if (v) topicKey = v;
    } else if (t.startsWith("nuance:avoid:")) {
      const phrase = decodeTagPhrase(t.slice(13));
      if (phrase) avoidPhrases.push(phrase);
    } else if (t.startsWith("nuance:prefer:")) {
      const phrase = decodeTagPhrase(t.slice(14));
      if (phrase) preferPhrases.push(phrase);
    } else if (t.startsWith("nuance:max_group:")) {
      const n = Number(t.slice(17));
      if (Number.isInteger(n) && n >= 2 && n <= 30) maxGroupSize = n;
    } else if (t.startsWith("nuance:min_group:")) {
      const n = Number(t.slice(17));
      if (Number.isInteger(n) && n >= 2 && n <= 30) minGroupSize = n;
    } else if (t.startsWith("nuance:activity:")) {
      const a = t.slice(16).trim();
      if (a) activityScope.push(a);
    } else if (t.startsWith("nuance:vibe_prefer:")) {
      const v = t.slice(19).trim();
      if (v) {
        preferVenueVibes.push(v);
        if (v === "quiet" || v === "chill" || v === "cozy") preferQuiet = true;
      }
    } else if (t.startsWith("nuance:vibe_avoid:")) {
      const v = t.slice(18).trim();
      if (v) {
        avoidVenueVibes.push(v);
        if (v === "loud" || v === "noisy" || v === "crowded") avoidLoud = true;
        if (v === "bar" || v === "bars" || v === "club" || v === "loud_bar") avoidBars = true;
      }
    } else if (t === "nuance:flag:prefer_quiet") {
      preferQuiet = true;
    } else if (t === "nuance:flag:avoid_loud") {
      avoidLoud = true;
    } else if (t === "nuance:flag:avoid_bars") {
      avoidBars = true;
    }
  }

  // Fallback to summary text if avoid/prefer keyword tags were omitted on a manually constructed nuance facet.
  if (polarity === "avoid" && avoidPhrases.length === 0 && facet.value.trim()) {
    avoidPhrases.push(stripLeadingStance(facet.value));
  }
  if (polarity === "prefer" && preferPhrases.length === 0 && facet.value.trim()) {
    preferPhrases.push(stripLeadingStance(facet.value));
  }

  const constraints: NuanceConstraints = {
    ...(maxGroupSize !== undefined ? { maxGroupSize } : {}),
    ...(minGroupSize !== undefined ? { minGroupSize } : {}),
    ...(activityScope.length ? { activityScope } : {}),
    ...(preferQuiet ? { preferQuiet: true } : {}),
    ...(avoidLoud ? { avoidLoud: true } : {}),
    ...(avoidBars ? { avoidBars: true } : {}),
    ...(preferVenueVibes.length ? { preferVenueVibes } : {}),
    ...(avoidVenueVibes.length ? { avoidVenueVibes } : {}),
  };

  return {
    facetId: facet.id,
    memberId: facet.memberId,
    category,
    polarity,
    severity,
    topicKey,
    summary: facet.value.trim(),
    avoidPhrases,
    preferPhrases,
    constraints,
    scope: facet.scope,
    confidence: Number.isFinite(facet.confidence) ? Math.max(0, Math.min(1, facet.confidence)) : 0.85,
  };
}

function stripLeadingStance(summary: string): string {
  return summary
    .trim()
    .replace(/^(?:dislikes?|hates?|avoids?|prefers?|loves?|enjoys?|wants?|can'?t stand)\s+(?:when\s+)?/i, "")
    .trim();
}

interface WorldNuanceCache {
  readonly allByMember: Map<MemberId, readonly ParsedNuanceFacet[]>;
  readonly publicByMember: Map<MemberId, readonly ParsedNuanceFacet[]>;
  readonly positiveTextsByMember: Map<MemberId, readonly { text: string; isPrivate: boolean; isNuance: boolean }[]>;
}

const worldNuanceCache = new WeakMap<World, WorldNuanceCache>();

function nuanceCacheOf(w: World): WorldNuanceCache {
  let cached = worldNuanceCache.get(w);
  if (cached) return cached;
  const allByMember = new Map<MemberId, ParsedNuanceFacet[]>();
  const publicByMember = new Map<MemberId, ParsedNuanceFacet[]>();
  const positiveTextsByMember = new Map<MemberId, { text: string; isPrivate: boolean; isNuance: boolean }[]>();
  const pushText = (id: MemberId, entry: { text: string; isPrivate: boolean; isNuance: boolean }) => {
    let list = positiveTextsByMember.get(id);
    if (!list) { list = []; positiveTextsByMember.set(id, list); }
    list.push(entry);
  };

  for (const raw of w.input.facets) {
    if (!validityIncludes(raw, w.now)) continue;
    if (raw.scope === "opportunity_specific") continue;
    const id = w.canonical(raw.memberId);
    const facet = raw.memberId === id ? raw : { ...raw, memberId: id };
    const isPrivate = facet.scope === "agent_private";
    const parsed = parseNuanceFacet(facet);
    if (parsed) {
      let list = allByMember.get(id);
      if (!list) { list = []; allByMember.set(id, list); }
      list.push(parsed);
      if (!isPrivate) {
        let pub = publicByMember.get(id);
        if (!pub) { pub = []; publicByMember.set(id, pub); }
        pub.push(parsed);
      }
      if (parsed.polarity === "prefer" || parsed.polarity === "neutral") {
        for (const p of parsed.preferPhrases) pushText(id, { text: p, isPrivate, isNuance: true });
        if (parsed.preferPhrases.length === 0 && parsed.avoidPhrases.length === 0 && parsed.summary && !textExpressesAvoidance(parsed.summary)) {
          pushText(id, { text: parsed.summary, isPrivate, isNuance: true });
        }
      }
      continue;
    }
    // Non-nuance affirmative facets (traits, interests, facts, preferences) can expose habits/behaviors
    // that trigger another member's learned avoidance nuance (e.g. trait: "Always eats popcorn before movies").
    if (facet.kind !== "boundary" && facet.value.trim() && !textExpressesAvoidance(facet.value)) {
      const combined = `${facet.value} ${facet.tags.filter(t => !t.includes(":")).join(" ")}`.trim();
      pushText(id, { text: combined, isPrivate, isNuance: false });
    }
  }
  for (const it of w.input.intents) {
    if (it.status !== "active") continue;
    const id = w.canonical(it.memberId);
    const text = `${it.objective} ${it.details ?? ""}`.trim();
    if (text && !textExpressesAvoidance(text)) {
      pushText(id, { text, isPrivate: false, isNuance: false });
    }
  }

  cached = { allByMember, publicByMember, positiveTextsByMember };
  worldNuanceCache.set(w, cached);
  return cached;
}

export function memberNuanceFacets(
  w: World,
  id: MemberId,
  opts: { includePrivate?: boolean } = {},
): readonly ParsedNuanceFacet[] {
  const cid = w.canonical(id);
  const cache = nuanceCacheOf(w);
  return (opts.includePrivate ?? true) ? (cache.allByMember.get(cid) ?? []) : (cache.publicByMember.get(cid) ?? []);
}

function severityWeights(severity: NuanceSeverity): { penalty: number; risk: number } {
  switch (severity) {
    case "hard_clash":
      return { penalty: 0.45, risk: 0.55 };
    case "strong":
      return { penalty: 0.30, risk: 0.32 };
    case "soft":
      return { penalty: 0.14, risk: 0.14 };
  }
}

function activityMatchesScope(activityScope: readonly string[] | undefined, contextText: string): boolean {
  if (!activityScope || activityScope.length === 0) return true;
  const ctxTokens = new Set(normalizeNuanceTokens(contextText));
  if (ctxTokens.size === 0) return false;
  for (const scope of activityScope) {
    const scopeTokens = normalizeNuanceTokens(scope.replace(/_/g, " "));
    if (scopeTokens.some(t => ctxTokens.has(t))) return true;
  }
  return false;
}

/**
 * Evaluates directional and mutual nuance compatibility between two members.
 * Detects:
 *  - A's avoided quirk/vibe vs B's affirmative habit/trait/nuance (and vice versa) -> clash
 *  - Shared preferences or shared pet peeves -> gentle alignment bonus
 */
export function evaluateNuancePair(
  w: World,
  aRaw: MemberId,
  bRaw: MemberId,
  opts: { activityId?: string; objective?: string; includePrivate?: boolean } = {},
): NuancePairEvaluation {
  const a = w.canonical(aRaw);
  const b = w.canonical(bRaw);
  const includePrivate = opts.includePrivate ?? true;
  const notesA = memberNuanceFacets(w, a, { includePrivate });
  const notesB = memberNuanceFacets(w, b, { includePrivate });
  const activeNoteCount = notesA.length + notesB.length;
  if (activeNoteCount === 0) {
    return { activeNoteCount: 0, clashes: [], alignments: [], scorePenalty: 0, socialRiskDelta: 0, alignmentBonus: 0, hasHardClash: false };
  }

  const cache = nuanceCacheOf(w);
  const posOf = (id: MemberId) => (cache.positiveTextsByMember.get(id) ?? []).filter(e => includePrivate || !e.isPrivate);
  const posA = posOf(a);
  const posB = posOf(b);

  const clashes: NuanceClash[] = [];
  const alignments: NuanceAlignment[] = [];
  const seenClash = new Set<string>();
  const seenAlign = new Set<string>();

  const checkDirectional = (
    sourceId: MemberId,
    sourceNotes: readonly ParsedNuanceFacet[],
    targetId: MemberId,
    targetPos: readonly { text: string; isPrivate: boolean; isNuance: boolean }[],
    targetNotes: readonly ParsedNuanceFacet[],
  ) => {
    for (const note of sourceNotes) {
      // 1. Check avoidance phrases against target's affirmative habits/traits/preferences
      if (note.avoidPhrases.length > 0) {
        let bestOverlap = 0;
        for (const avoid of note.avoidPhrases) {
          for (const item of targetPos) {
            const ov = nuancePhraseOverlap(avoid, item.text);
            if (ov > bestOverlap) bestOverlap = ov;
          }
        }
        // Also check avoidVenueVibes against target's preferVenueVibes (e.g. A avoids loud bars, B prefers loud bars)
        if (note.constraints.avoidVenueVibes?.length) {
          const avoidSet = new Set(note.constraints.avoidVenueVibes.map(v => stemWord(v)));
          for (const tn of targetNotes) {
            if (tn.constraints.preferVenueVibes?.some(v => avoidSet.has(stemWord(v)))) {
              bestOverlap = Math.max(bestOverlap, 0.78);
            }
          }
        }
        if (bestOverlap >= 0.6) {
          const key = `${sourceId}|${targetId}|${note.topicKey}`;
          if (!seenClash.has(key)) {
            seenClash.add(key);
            clashes.push({
              severity: note.severity,
              category: note.category,
              sourceMemberId: sourceId,
              targetMemberId: targetId,
              topicKey: note.topicKey,
              reason: `Clashes with learned preference: ${note.summary}`,
              score: Math.round(bestOverlap * 1000) / 1000,
            });
          }
        }
      }
      // 2. Check shared preferences / shared pet peeves (positive alignment!)
      for (const tn of targetNotes) {
        const pairTag = `${[sourceId, targetId].sort().join("|")}|${[note.topicKey, tn.topicKey].sort().join("|")}`;
        if (seenAlign.has(pairTag)) continue;
        if (note.polarity === "prefer" && tn.polarity === "prefer") {
          const best = Math.max(
            0,
            ...note.preferPhrases.flatMap(p1 => tn.preferPhrases.map(p2 => nuancePhraseOverlap(p1, p2))),
          );
          if (best >= 0.6) {
            seenAlign.add(pairTag);
            alignments.push({
              category: note.category,
              memberIds: [sourceId, targetId],
              topicKey: note.topicKey,
              reason: `Shared preference: ${note.summary}`,
              score: Math.round(best * 1000) / 1000,
            });
          }
        } else if (note.polarity === "avoid" && tn.polarity === "avoid") {
          const best = Math.max(
            0,
            ...note.avoidPhrases.flatMap(p1 => tn.avoidPhrases.map(p2 => nuancePhraseOverlap(p1, p2))),
          );
          if (best >= 0.65) {
            seenAlign.add(pairTag);
            alignments.push({
              category: note.category,
              memberIds: [sourceId, targetId],
              topicKey: note.topicKey,
              reason: `Shared boundary/quirk: ${note.summary}`,
              score: Math.round(best * 1000) / 1000,
            });
          }
        }
      }
    }
  };

  checkDirectional(a, notesA, b, posB, notesB);
  checkDirectional(b, notesB, a, posA, notesA);

  let scorePenalty = 0;
  let socialRiskDelta = 0;
  let hasHardClash = false;
  for (const clash of clashes) {
    const wts = severityWeights(clash.severity);
    scorePenalty = Math.min(0.85, scorePenalty + wts.penalty * Math.max(0.75, clash.score));
    socialRiskDelta = Math.min(0.85, socialRiskDelta + wts.risk * Math.max(0.75, clash.score));
    if (clash.severity === "hard_clash") hasHardClash = true;
  }

  let alignmentBonus = 0;
  if (clashes.length === 0 && alignments.length > 0) {
    alignmentBonus = Math.min(0.10, alignments.length * 0.05);
  }

  return {
    activeNoteCount,
    clashes,
    alignments,
    scorePenalty,
    socialRiskDelta,
    alignmentBonus,
    hasHardClash,
  };
}

/**
 * Evaluates all participants' nuance notes against each other AND against the candidate's
 * activity/venue/objective/group-size shape.
 */
export function evaluateCandidateNuance(
  w: World,
  c: Candidate,
  opts: { includePrivate?: boolean } = {},
): CandidateNuanceEvaluation {
  const includePrivate = opts.includePrivate ?? true;
  const ids = c.participants.map(w.canonical);
  let activeNoteCount = 0;
  const memberNotes = new Map<MemberId, readonly ParsedNuanceFacet[]>();
  for (const id of ids) {
    const notes = memberNuanceFacets(w, id, { includePrivate });
    memberNotes.set(id, notes);
    activeNoteCount += notes.length;
  }
  if (activeNoteCount === 0) {
    return {
      activeNoteCount: 0,
      clashes: [],
      alignments: [],
      fitDelta: 0,
      mutualBenefitDelta: 0,
      socialRiskDelta: 0,
      hasHardClash: false,
    };
  }

  const clashes: NuanceClash[] = [];
  const alignments: NuanceAlignment[] = [];
  let totalPenalty = 0;
  let totalRisk = 0;
  let totalBonus = 0;
  let hasHardClash = false;

  // 1. Pairwise nuance evaluation
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const pair = evaluateNuancePair(w, ids[i]!, ids[j]!, { objective: c.objective, includePrivate });
      clashes.push(...pair.clashes);
      alignments.push(...pair.alignments);
      totalPenalty = Math.max(totalPenalty, pair.scorePenalty);
      totalRisk = Math.max(totalRisk, pair.socialRiskDelta);
      totalBonus = Math.min(0.10, totalBonus + pair.alignmentBonus);
      if (pair.hasHardClash) hasHardClash = true;
    }
  }

  // 2. Candidate context (objective, anchor, event title/tags, riskText) & group-size checks
  const event = c.anchor?.type === "event" ? w.events.find(e => e.id === c.anchor!.id) : undefined;
  const candContext = [
    c.objective,
    c.anchor?.label ?? "",
    c.riskText,
    event?.title ?? "",
    event?.description ?? "",
    ...(event?.tags ?? []),
  ].filter(Boolean).join(" ");

  for (const id of ids) {
    const notes = memberNotes.get(id) ?? [];
    for (const note of notes) {
      // Group size bound check (e.g. "wants smaller 4-person movie groups" vs 6-person group)
      if (note.constraints.maxGroupSize !== undefined && ids.length > note.constraints.maxGroupSize) {
        if (activityMatchesScope(note.constraints.activityScope, candContext)) {
          const excess = ids.length - note.constraints.maxGroupSize;
          const pen = Math.min(0.35, 0.16 + 0.08 * excess);
          const risk = Math.min(0.35, 0.16 + 0.08 * excess);
          clashes.push({
            severity: excess >= 2 ? "strong" : "soft",
            category: "group_size",
            sourceMemberId: id,
            topicKey: note.topicKey,
            reason: `Group size (${ids.length}) exceeds preferred max (${note.constraints.maxGroupSize}): ${note.summary}`,
            score: Math.min(1, 0.65 + 0.1 * excess),
          });
          totalPenalty = Math.max(totalPenalty, pen);
          totalRisk = Math.max(totalRisk, risk);
        }
      }
      // Venue/activity avoidance check against candidate context (e.g. "prefers quiet jazz over loud bars" vs "loud bar crawl")
      if (candContext && !textExpressesAvoidance(candContext)) {
        let contextAvoidHit = 0;
        for (const avoid of note.avoidPhrases) {
          const ov = nuancePhraseOverlap(avoid, candContext);
          if (ov > contextAvoidHit) contextAvoidHit = ov;
        }
        if (note.constraints.avoidBars && /\b(?:bar|bars|pub|pubs|club|nightclub|bar crawl|cocktail bar)\b/i.test(candContext)) {
          contextAvoidHit = Math.max(contextAvoidHit, 0.8);
        }
        if (note.constraints.avoidLoud && /\b(?:loud|noisy|rowdy|nightclub|rave|clubbing)\b/i.test(candContext)) {
          contextAvoidHit = Math.max(contextAvoidHit, 0.8);
        }
        if (contextAvoidHit >= 0.65) {
          const wts = severityWeights(note.severity);
          clashes.push({
            severity: note.severity,
            category: note.category,
            sourceMemberId: id,
            topicKey: note.topicKey,
            reason: `Candidate setting clashes with learned preference: ${note.summary}`,
            score: Math.round(contextAvoidHit * 1000) / 1000,
          });
          totalPenalty = Math.max(totalPenalty, wts.penalty * Math.max(0.75, contextAvoidHit));
          totalRisk = Math.max(totalRisk, wts.risk * Math.max(0.75, contextAvoidHit));
          if (note.severity === "hard_clash") hasHardClash = true;
        } else if (note.preferPhrases.length > 0 && clashes.length === 0) {
          const prefHit = Math.max(0, ...note.preferPhrases.map(p => nuancePhraseOverlap(p, candContext)));
          if (prefHit >= 0.65) {
            alignments.push({
              category: note.category,
              memberIds: [id],
              topicKey: note.topicKey,
              reason: `Candidate matches learned preference: ${note.summary}`,
              score: Math.round(prefHit * 1000) / 1000,
            });
            totalBonus = Math.min(0.10, totalBonus + 0.05);
          }
        }
      }
    }
  }

  const fitDelta = clashes.length > 0 ? -totalPenalty : totalBonus;
  const mutualBenefitDelta = clashes.length > 0 ? -Math.min(0.85, totalPenalty * 0.9) : totalBonus * 0.6;
  const socialRiskDelta = clashes.length > 0 ? totalRisk : 0;

  return {
    activeNoteCount,
    clashes,
    alignments,
    fitDelta,
    mutualBenefitDelta,
    socialRiskDelta,
    hasHardClash,
  };
}

/**
 * Evaluates a candidate public venue in `plans.ts` against a member's learned nuance preferences
 * (e.g. "prefers quiet jazz over loud bars").
 */
export function evaluatePlanVenueNuance(
  w: World,
  memberId: MemberId,
  venue: Venue,
  activityId: string,
): { allowed: boolean; venueFitMultiplier: number; reasons: string[] } {
  const notes = memberNuanceFacets(w, memberId, { includePrivate: true });
  if (notes.length === 0) return { allowed: true, venueFitMultiplier: 1, reasons: [] };

  const venueText = `${venue.name} ${venue.activities.join(" ")} ${venue.noiseLevel ?? ""} ${venue.isBarOnly || venue.isAlcoholCentric ? "bar" : ""}`.trim();
  let multiplier = 1;
  let allowed = true;
  const reasons: string[] = [];

  for (const note of notes) {
    const isBarVenue = venue.isBarOnly === true || venue.isAlcoholCentric === true || /\b(?:bar|pub|club|tavern)\b/i.test(venue.name);
    const isLoudVenue = venue.noiseLevel === "loud" || (venue.noiseLevel === "lively" && isBarVenue);
    const isQuietVenue = venue.noiseLevel === "quiet" || venue.noiseLevel === "conversational";

    if (note.constraints.avoidBars && isBarVenue) {
      if (note.severity === "hard_clash" || (note.constraints.avoidLoud && isLoudVenue)) {
        allowed = false;
        multiplier = Math.min(multiplier, 0.2);
      } else {
        multiplier = Math.min(multiplier, 0.45);
      }
      reasons.push(`avoids_bar:${note.topicKey}`);
    }
    if (note.constraints.avoidLoud && venue.noiseLevel === "loud") {
      if (note.severity === "hard_clash") allowed = false;
      multiplier = Math.min(multiplier, 0.35);
      reasons.push(`avoids_loud:${note.topicKey}`);
    }
    for (const avoid of note.avoidPhrases) {
      if (nuancePhraseOverlap(avoid, `${venueText} ${activityId.replace(/_/g, " ")}`) >= 0.7) {
        if (note.severity === "hard_clash") allowed = false;
        multiplier = Math.min(multiplier, 0.4);
        reasons.push(`avoids_phrase:${note.topicKey}`);
      }
    }
    if (allowed) {
      if (note.constraints.preferQuiet && isQuietVenue) {
        multiplier = Math.max(multiplier, 1.12);
        reasons.push(`prefers_quiet:${note.topicKey}`);
      }
      if (note.constraints.preferVenueVibes?.length) {
        const vTokens = new Set(normalizeNuanceTokens(`${venueText} ${activityId.replace(/_/g, " ")}`));
        if (note.constraints.preferVenueVibes.some(v => vTokens.has(stemWord(v)))) {
          multiplier = Math.max(multiplier, 1.15);
          reasons.push(`prefers_vibe:${note.topicKey}`);
        }
      }
    }
  }

  return {
    allowed,
    venueFitMultiplier: Math.max(0.1, Math.min(1.2, multiplier)),
    reasons,
  };
}

/**
 * Tightest learned `maxGroupSize` nuance constraint for a member on a given activity
 * (e.g. "wants smaller 4-person movie groups" -> returns 4 for `film_screening`).
 */
export function memberMaxGroupSizeNuance(
  w: World,
  memberId: MemberId,
  activityId: string,
  activityLabel?: string,
): number | undefined {
  const notes = memberNuanceFacets(w, memberId, { includePrivate: true });
  if (notes.length === 0) return undefined;
  const ctx = `${activityId.replace(/_/g, " ")} ${activityLabel ?? ""}`.trim();
  let tightest: number | undefined;
  for (const note of notes) {
    const limit = note.constraints.maxGroupSize;
    if (limit === undefined) continue;
    if (!activityMatchesScope(note.constraints.activityScope, ctx)) continue;
    if (tightest === undefined || limit < tightest) tightest = limit;
  }
  return tightest;
}

/**
 * Builds a pseudonymous (P1/P2), privacy-safe nuance compatibility advisory for Judge Pass 1
 * (`includePrivate: false`) or Judge Pass 3 (`includePrivate: true`).
 * Returns `undefined` when no participant has nuance notes (preserving 100% byte-identity for
 * legacy snapshots and existing eval cache keys).
 */
export function buildNuanceJudgeAdvisory(
  w: World,
  c: Candidate,
  refs: Record<string, MemberId>,
  opts: { includePrivate: boolean },
): NuanceJudgeAdvisory | undefined {
  const refOf = new Map<MemberId, string>();
  for (const [ref, memberId] of Object.entries(refs)) {
    refOf.set(w.canonical(memberId), ref);
  }
  const scrub = (text: string) => {
    const scrubbed = scrubIds(text, refOf);
    return opts.includePrivate ? redactPrivate(scrubbed) : scrubbed;
  };

  const memberNuances: NuanceJudgeAdvisory["member_nuances"][number][] = [];
  for (const [ref, rawId] of Object.entries(refs)) {
    const notes = memberNuanceFacets(w, rawId, { includePrivate: opts.includePrivate });
    for (const note of notes) {
      memberNuances.push({
        ref,
        category: note.category,
        polarity: note.polarity,
        severity: note.severity,
        summary: scrub(note.summary).slice(0, 180),
        visibility: note.scope === "agent_private" ? "private_never_quote" : "do_not_quote",
      });
    }
  }
  if (memberNuances.length === 0) return undefined;

  const evalRes = evaluateCandidateNuance(w, c, { includePrivate: opts.includePrivate });
  const detectedClashes = evalRes.clashes.map(cl => {
    const clashRefs = [refOf.get(w.canonical(cl.sourceMemberId)), cl.targetMemberId ? refOf.get(w.canonical(cl.targetMemberId)) : undefined]
      .filter((r): r is string => !!r);
    return {
      severity: cl.severity,
      category: cl.category,
      refs: clashRefs,
      reason: scrub(cl.reason).slice(0, 220),
    };
  });
  const detectedAlignments = evalRes.alignments.map(al => ({
    category: al.category,
    refs: al.memberIds.map(id => refOf.get(w.canonical(id))).filter((r): r is string => !!r),
    reason: scrub(al.reason).slice(0, 220),
  }));

  return {
    member_nuances: memberNuances,
    detected_clashes: detectedClashes,
    detected_alignments: detectedAlignments,
  };
}
