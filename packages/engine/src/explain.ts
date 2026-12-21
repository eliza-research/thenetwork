// Explanations (ME-003, Section 17.2): built ONLY from shareable facets, event titles, and the
// member's own request. A leak checker rejects any text (including LLM "why" text and
// objectives) that contains vocabulary found only in non-shareable facets.
import { isSensitiveTerm, type Facet, type MemberId } from "@thenetwork/core";
import { cosine, tokenize } from "./embed.ts";
import { isMinor } from "./filters.ts";
import { leaksMemberFacing } from "./judgeCommon.ts";
import type { Candidate, JudgeVerdict } from "./types.ts";
import type { World } from "./world.ts";

/** Shown with every exploration pick: the member is told it is outside their usual pattern. */
export const EXPLORATION_LABEL = "Part of the reason is novelty: it is a bit outside your usual pattern.";

// The Network's phrases moved verbatim to packs/network/copy.ts (networkPack.explain).

/**
 * Words that appear only in non-shareable facets of the participants (the leak vocabulary).
 * Ordinary words are dropped when anyone involved shares them, or when shorter than 4 letters.
 * Sensitive terms (core SENSITIVE_TERMS: "gay", "hiv", "aa", "ivf", "sober"...) are kept however
 * short, and only the member's own shareable facets can clear them: another member's shareable
 * text never whitelists someone's private sensitive word (audit core-1 / engine-pipeline-3).
 */
interface MemberVocabTokens {
  readonly shareable: ReadonlySet<string>;
  readonly priv: ReadonlySet<string>;
  readonly sensitive: ReadonlySet<string>;
}

interface WorldVocabCache {
  eventTokens: ReadonlySet<string> | undefined;
  readonly byMember: Map<MemberId, MemberVocabTokens>;
}

const vocabCaches = new WeakMap<World, WorldVocabCache>();

function vocabCacheOf(w: World): WorldVocabCache {
  let cache = vocabCaches.get(w);
  if (!cache) {
    cache = { eventTokens: undefined, byMember: new Map() };
    vocabCaches.set(w, cache);
  }
  return cache;
}

function eventTokensOf(w: World, cache: WorldVocabCache): ReadonlySet<string> {
  if (!cache.eventTokens) {
    const out = new Set<string>();
    for (const e of w.events) for (const t of tokenize(`${e.title} ${e.tags.join(" ")}`)) out.add(t);
    cache.eventTokens = out;
  }
  return cache.eventTokens;
}

function memberVocabOf(w: World, cache: WorldVocabCache, id: MemberId): MemberVocabTokens | undefined {
  const canonicalId = w.canonical(id);
  const cached = cache.byMember.get(canonicalId);
  if (cached) return cached;
  const mi = w.get(canonicalId);
  if (!mi) return undefined;
  const shareable = new Set<string>();
  const own = new Set<string>();
  for (const f of mi.share) for (const t of tokenize(`${f.value} ${f.tags.join(" ")}`)) { shareable.add(t); own.add(t); }
  for (const t of tokenize(mi.m.name)) shareable.add(t);
  const priv = new Set<string>();
  const sensitive = new Set<string>();
  for (const v of mi.privateValues) for (const t of tokenize(v)) {
    priv.add(t);
    if (isSensitiveTerm(t) && !own.has(t)) sensitive.add(t);
  }
  for (const f of mi.match) if (f.scope !== "shareable") for (const t of tokenize(f.tags.join(" "))) {
    priv.add(t);
    if (isSensitiveTerm(t) && !own.has(t)) sensitive.add(t);
  }
  const entry: MemberVocabTokens = { shareable, priv, sensitive };
  cache.byMember.set(canonicalId, entry);
  return entry;
}

export function privateVocabulary(w: World, ids: MemberId[]): Set<string> {
  const cache = vocabCacheOf(w);
  const shareable = new Set<string>(eventTokensOf(w, cache));
  const priv = new Set<string>();
  const sensitive = new Set<string>();
  for (const id of ids) {
    const mv = memberVocabOf(w, cache, id);
    if (!mv) continue;
    for (const t of mv.shareable) shareable.add(t);
    for (const t of mv.priv) priv.add(t);
    for (const t of mv.sensitive) sensitive.add(t);
  }
  for (const t of [...priv]) if (shareable.has(t) || t.length < 4) priv.delete(t);
  for (const t of w.pack.explain.publicWords ?? []) priv.delete(t);
  for (const t of sensitive) priv.add(t);
  return priv;
}


function phrase(w: World, name: string, f: Facet): string {
  const p = w.pack.explain.facetPhrase[f.kind];
  return p ? `${name} ${p} ${f.value}.` : `${name}: ${f.value}.`;
}

function ownString(map: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!map || typeof map !== "object" || !Object.hasOwn(map, key)) return undefined;
  const val = map[key];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function ownEvidenceIds(evidence: Record<string, string[]> | undefined, key: string): string[] {
  if (!evidence || typeof evidence !== "object" || !Object.hasOwn(evidence, key)) return [];
  const val = evidence[key];
  return Array.isArray(val) ? val : [];
}

export function explain(w: World, c: Candidate, verdict?: JudgeVerdict | null, deepWhy?: Record<MemberId, string>): { explanations: Record<MemberId, string>; objective: string } {
  const vocab = privateVocabulary(w, [...c.participants, ...(c.alternates ?? []), ...(c.via ? [c.via] : [])]);
  const objective = leaksMemberFacing(c.objective, vocab) ? `Proposed ${c.kind.replace(/_/g, " ")}` : c.objective;
  const out: Record<MemberId, string> = {};
  const event = c.anchor?.type === "event" ? w.events.find(e => e.id === c.anchor!.id) : undefined;
  const teenRoster = c.participants.some(id => isMinor(w, w.canonical(id)));
  for (const me of c.participants) {
    const meCanonical = w.canonical(me);
    const meInfo = w.get(meCanonical);
    const others = c.participants.filter(o => o !== me && w.canonical(o) !== meCanonical);
    const bits: string[] = [];
    const E = w.pack.explain;
    const lead = E.leadBits?.(w, c, me);
    if (lead) {
      bits.push(...lead);
    } else {
      const anchorMember = c.anchor?.type === "intent" ? w.intentById.get(c.anchor.id)?.memberId : undefined;
      if (anchorMember !== undefined && w.canonical(anchorMember) === meCanonical) bits.push("This connects to something you asked about.");
      // Member- or source-written inserts are leak-gated, not assumed safe (engine-pipeline-21): an
      // event title or a facet value that carries another participant's private word is dropped.
      if (event && !leaksMemberFacing(event.title, vocab)) bits.push(`It is built around ${event.title}.`);
      if (E.kindBits) bits.push(...E.kindBits(w, c, me));
      const cache = vocabCacheOf(w);
      for (const o of others.slice(0, 3)) {
        const oCanonical = w.canonical(o);
        const mo = w.get(oCanonical);
        if (!mo) continue;
        const evRaw = ownEvidenceIds(c.evidence, o).length > 0 ? ownEvidenceIds(c.evidence, o) : ownEvidenceIds(c.evidence, oCanonical);
        const ev = evRaw.map(fid => mo.share.find(f => f.id === fid)).filter((f): f is Facet => !!f);
        let f = ev[0];
        if (!f && meInfo) {
          const q = meInfo.profileEmb;
          f = mo.share.filter(x => x.kind !== "boundary" && x.kind !== "preference" && x.kind !== "availability_pattern")
            .map(x => ({ f: x, s: cosine(q, mo.facetEmb.get(x.id) ?? []) }))
            .sort((a, b) => (b.s - a.s) || (a.f.id < b.f.id ? -1 : 1))[0]?.f;
        }
        const ownWords = memberVocabOf(w, cache, oCanonical)?.shareable;
        const filteredVocab = ownWords ? new Set([...vocab].filter(t => !ownWords.has(t))) : vocab;
        const safe = f && !leaksMemberFacing(f.value, filteredVocab);
        bits.push(safe && !teenRoster ? phrase(w, mo.m.name, f) : `${mo.m.name} could be a good fit.`);
      }
      if (others.length > 3) bits.push(`Plus ${others.length - 3} more.`);
      if (c.exploration) bits.push(EXPLORATION_LABEL);
    }
    // Template text is the pack's fixed copy plus gated inserts (above); the judge's free text is
    // accepted only if it passes the leak checker.
    let text = bits.join(" ");
    // Pass-3 text (already leak-gated) wins over pass-2 text; both are re-checked here.
    const why = ownString(deepWhy, me) ?? ownString(deepWhy, meCanonical) ?? ownString(verdict?.why, me) ?? ownString(verdict?.why, meCanonical);
    if (why && !teenRoster && !leaksMemberFacing(why, vocab)) text = `${why} ${bits.filter(b => b.startsWith("Part of the reason")).join(" ")}`.trim();
    if (/canary/i.test(text)) text = E.safeFallback;
    // An exploration pick is always labelled, whatever path built the text (engine-pipeline-21).
    if (c.exploration && !text.includes(EXPLORATION_LABEL)) text = `${text} ${EXPLORATION_LABEL}`.trim();
    Object.defineProperty(out, me, { value: text, enumerable: true, writable: true, configurable: true });
  }
  return { explanations: out, objective };
}
