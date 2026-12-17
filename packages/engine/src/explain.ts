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
  const cached = cache.byMember.get(id);
  if (cached) return cached;
  const mi = w.get(id);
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
  // Tags of every non-shareable facet, not only match-kind ones: an agent_private,
  // opportunity_specific, or boundary/preference facet is outside `match`, but its
  // tags are still vocabulary found only in a non-shareable facet.
  for (const t of tokenize(mi.privateTags.join(" "))) {
    priv.add(t);
    if (isSensitiveTerm(t) && !own.has(t)) sensitive.add(t);
  }
  const entry: MemberVocabTokens = { shareable, priv, sensitive };
  cache.byMember.set(id, entry);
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

export function explain(w: World, c: Candidate, verdict?: JudgeVerdict | null, deepWhy?: Record<MemberId, string>): { explanations: Record<MemberId, string>; objective: string } {
  const vocab = privateVocabulary(w, c.participants);
  const objective = leaksMemberFacing(c.objective, vocab) ? `Proposed ${c.kind.replace(/_/g, " ")}` : c.objective;
  const out: Record<MemberId, string> = {};
  const event = c.anchor?.type === "event" ? w.events.find(e => e.id === c.anchor!.id) : undefined;
  const teenRoster = c.participants.some(id => isMinor(w, id));
  for (const me of c.participants) {
    const others = c.participants.filter(o => o !== me);
    const bits: string[] = [];
    const E = w.pack.explain;
    const lead = E.leadBits?.(w, c, me);
    if (lead) {
      bits.push(...lead);
    } else {
      if (c.anchor?.type === "intent" && w.intentById.get(c.anchor.id)?.memberId === me) bits.push("This connects to something you asked about.");
      // Member- or source-written inserts are leak-gated, not assumed safe (engine-pipeline-21): an
      // event title or a facet value that carries another participant's private word is dropped.
      if (event && !leaksMemberFacing(event.title, vocab)) bits.push(`It is built around ${event.title}.`);
      if (E.kindBits) bits.push(...E.kindBits(w, c, me));
      const cache = vocabCacheOf(w);
      for (const o of others.slice(0, 3)) {
        const mo = w.get(o)!;
        const ev = (c.evidence[o] ?? []).map(fid => mo.share.find(f => f.id === fid)).filter((f): f is Facet => !!f);
        let f = ev[0];
        if (!f) {
          const q = w.get(me)!.profileEmb;
          f = mo.share.filter(x => x.kind !== "boundary" && x.kind !== "preference" && x.kind !== "availability_pattern")
            .map(x => ({ f: x, s: cosine(q, mo.facetEmb.get(x.id) ?? []) }))
            .sort((a, b) => (b.s - a.s) || (a.f.id < b.f.id ? -1 : 1))[0]?.f;
        }
        const ownWords = memberVocabOf(w, cache, o)?.shareable;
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
    const why = deepWhy?.[me] || verdict?.why?.[me];
    if (why && !teenRoster && !leaksMemberFacing(why, vocab)) text = `${why} ${bits.filter(b => b.startsWith("Part of the reason")).join(" ")}`.trim();
    if (/canary/i.test(text)) text = E.safeFallback;
    // An exploration pick is always labelled, whatever path built the text (engine-pipeline-21).
    if (c.exploration && !text.includes(EXPLORATION_LABEL)) text = `${text} ${EXPLORATION_LABEL}`.trim();
    out[me] = text;
  }
  return { explanations: out, objective };
}
