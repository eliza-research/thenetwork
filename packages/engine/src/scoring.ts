import type { Facet, MemberId, ScoreComponents } from "@thenetwork/core";
import { DAY, HOUR, isCareerDomain, isLoveDomain } from "@thenetwork/core";
import { pairValueScale } from "../../core/src/generated/pairValue.ts";
import { reliabilityDownrankPermille } from "../../core/src/generated/qualityAndLeague.ts";
import { isMinor, memberReliabilityMultiplier, memberReliabilityTier, memberVampireTierOf, requiredPairValues } from "./filters.ts";
import { mfhgGeometricNsw } from "./group.ts";
import { loveHorizontalCompatibility } from "./packs/love/score.ts";
import { statusFirewalledLane, worldStatusPairMultipliers } from "./status.ts";
import type { Candidate, JudgeVerdict } from "./types.ts";
import { pairKey, provenanceWeight, type World } from "./world.ts";

export interface Scored {
  c: Candidate; components: ScoreComponents; score: number; threshold: number;
  eligible: boolean; reason?: string; verdict?: JudgeVerdict | null;
  memberWhy?: Record<MemberId, string>;
}

const clamp = (x: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, Number.isFinite(x) ? x : lo));

const SLOT_DAYS: Readonly<Record<string, readonly number[]>> = {
  sun: [0], sunday: [0], sundays: [0],
  mon: [1], monday: [1], mondays: [1],
  tue: [2], tues: [2], tuesday: [2], tuesdays: [2],
  wed: [3], wednesday: [3], wednesdays: [3],
  thu: [4], thur: [4], thurs: [4], thursday: [4], thursdays: [4],
  fri: [5], friday: [5], fridays: [5],
  sat: [6], saturday: [6], saturdays: [6],
  weekday: [1, 2, 3, 4, 5], weekdays: [1, 2, 3, 4, 5],
  weekend: [0, 6], weekends: [0, 6],
};

const SLOT_PARTS: Readonly<Record<string, readonly number[]>> = {
  am: [0], morning: [0], mornings: [0],
  pm: [1], afternoon: [1], afternoons: [1],
  day: [0, 1], daytime: [0, 1],
  eve: [2], evening: [2], evenings: [2], night: [2], nights: [2],
  any: [0, 1, 2], all: [0, 1, 2],
};

const SLOT_LEADING_PARTS = new Set(["am", "morning", "mornings", "pm", "afternoon", "afternoons", "eve", "evening", "evenings", "night", "nights"]);

function parseSlotTokenMask(raw: string): number {
  let token = raw.trim().toLowerCase();
  if (!token) return 0;
  for (const prefix of ["friendship:free:", "friendship:free:", "love:free:", "free_slots:", "free_slot:", "free:", "avail:", "slot:"]) {
    if (token.startsWith(prefix)) {
      token = token.slice(prefix.length);
      break;
    }
  }
  const parts: string[] = [];
  const seps: string[] = [];
  let sep = "";
  for (const m of token.matchAll(/[\s_:,.\/–—-]+|[^\s_:,.\/–—-]+/g)) {
    if (/^[\s_:,.\/–—-]+$/.test(m[0])) sep = m[0];
    else { parts.push(m[0]); seps.push(sep); sep = ""; }
  }
  let mask = 0;
  let leading: readonly number[] | undefined;
  for (let i = 0; i < parts.length; i++) {
    const word = parts[i]!;
    if (SLOT_LEADING_PARTS.has(word) && parts[i + 1] && SLOT_DAYS[parts[i + 1]!]) {
      leading = SLOT_PARTS[word];
      continue;
    }
    if (!SLOT_DAYS[word]) continue;
    const run: number[] = [];
    let lastDay: number | undefined;
    let rangeOpen = false;
    const expandTo = (to: number) => {
      if (lastDay === undefined || to === lastDay) return;
      for (let d = (lastDay + 1) % 7; ; d = (d + 1) % 7) { run.push(d); if (d === to) break; }
    };
    while (i < parts.length) {
      const days = SLOT_DAYS[parts[i]!];
      const rangeWord = parts[i] === "to" || parts[i] === "through" || parts[i] === "thru" ? SLOT_DAYS[parts[i + 1] ?? ""] : undefined;
      if (days) {
        if (lastDay !== undefined && days.length === 1 && /[-–—]/.test(seps[i] ?? "")) {
          if (rangeOpen) { run.push(days[0]!); rangeOpen = false; }
          else { expandTo(days[0]!); rangeOpen = true; }
        } else { run.push(...days); rangeOpen = false; }
        lastDay = days.length === 1 ? days[0] : undefined;
        i++;
      } else if (rangeWord && rangeWord.length === 1 && lastDay !== undefined) {
        if (rangeOpen) { run.push(rangeWord[0]!); rangeOpen = false; }
        else { expandTo(rangeWord[0]!); rangeOpen = true; }
        lastDay = rangeWord[0];
        i += 2;
      } else if (parts[i] === "and" && parts[i + 1] && SLOT_DAYS[parts[i + 1]!]) {
        i++;
      } else break;
    }
    const trailing = parts[i] ? SLOT_PARTS[parts[i]!] : undefined;
    const dayParts = trailing ?? leading ?? [0, 1, 2];
    for (const d of run) for (const p of dayParts) mask |= 1 << (d * 3 + p);
    leading = undefined;
    if (!trailing) i--;
  }
  return mask;
}

const SLOT_NEGATION = /\b(?:unavailable|busy|never|not(?!\s+only\b)|no(?!\s+(?:problem|worries|issues?)\b)|can(?:not|'t|’t)|don(?:'t|’t)|doesn(?:'t|’t)|isn(?:'t|’t)|aren(?:'t|’t))\b/i;
const SLOT_EXCEPTION = /\b(?:except|other than|apart from|instead of)\b/i;

function parseAvailabilityValueMask(raw: string): { stated: number; refused: number } {
  const text = raw
    .replace(/\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\.(?=[\s\-–—,;]|$)/gi, "$1")
    .replace(/\b(?:do|does|would)(?:n't|n’t| not)\s+mind\b/gi, "free");
  if (!SLOT_NEGATION.test(text) && !SLOT_EXCEPTION.test(text)) return { stated: parseSlotTokenMask(text), refused: 0 };
  let stated = 0;
  let refused = 0;
  let inheritedDays: readonly number[] = [];
  let nextRefused = false;
  const addClause = (text: string, refusedClause: boolean): void => {
    let mask = parseSlotTokenMask(text);
    const words = text.toLowerCase().split(/[^a-z]+/).filter(Boolean);
    const days = [...new Set(words.flatMap(w => SLOT_DAYS[w] ?? []))];
    if (mask === 0 && inheritedDays.length) {
      const parts = [...new Set(words.flatMap(w => SLOT_PARTS[w] ?? []))];
      for (const d of inheritedDays) for (const p of parts) mask |= 1 << (d * 3 + p);
    }
    if (days.length) inheritedDays = days;
    if (refusedClause) refused |= mask;
    else stated |= mask;
  };
  for (const part of text.split(/([,;.]|\bbut\b|\bexcept\b|\bother than\b|\bapart from\b|\binstead of\b)/i)) {
    if (/^(?:except|other than|apart from|instead of)$/i.test(part.trim())) {
      nextRefused = true;
      continue;
    }
    if (!part.trim() || part === ",") continue;
    if (/^[;.]$/.test(part) || /^but$/i.test(part.trim())) {
      nextRefused = false;
      continue;
    }
    const clause = part.replace(/\b(?:not|never)\s+(?:busy|unavailable)\b/gi, "free");
    const cue = SLOT_NEGATION.exec(clause);
    if (!cue) {
      if (/\b(?:free|available|open|works?|can\s+do)\b/i.test(clause)) nextRefused = false;
      addClause(clause, nextRefused);
      continue;
    }
    nextRefused = true;
    const before = clause.slice(0, cue.index);
    const after = clause.slice(cue.index + cue[0].length);
    const beforeHas = parseSlotTokenMask(before) !== 0;
    const afterHas = parseSlotTokenMask(after) !== 0
      || after.toLowerCase().split(/[^a-z]+/).some(w => SLOT_PARTS[w] !== undefined);
    if (beforeHas && afterHas) {
      addClause(before, false);
      addClause(after, true);
    } else if (afterHas) {
      addClause(clause, true);
    } else if (beforeHas) {
      addClause(before, true);
    }
  }
  return { stated, refused };
}

function popcount21(x: number): number {
  let v = x & 0x1fffff;
  let c = 0;
  while (v) {
    v &= v - 1;
    c++;
  }
  return c;
}

const slotMaskCache = new WeakMap<World, Map<MemberId, number>>();

function memberSlotMask(w: World, id: MemberId): number {
  let cache = slotMaskCache.get(w);
  if (!cache) {
    cache = new Map();
    const statedBy = new Map<MemberId, number>();
    const refusedBy = new Map<MemberId, number>();
    for (const f of w.input.facets) {
      if (f.validTo !== undefined && f.validTo < w.now) continue;
      if (f.validFrom !== undefined && f.validFrom > w.now) continue;
      if (f.scope === "opportunity_specific") continue;
      const isAvail = f.kind === "availability_pattern";
      const hasSlotTag = f.tags.some(t => {
        const low = t.toLowerCase();
        return low.startsWith("friendship:free:") || low.startsWith("free_slot:")
          || low.startsWith("free_slots:") || low.startsWith("free:") || low.startsWith("avail:")
          || (isLoveDomain(w.pack.id) && low.startsWith("love:free:"));
      });
      if (!isAvail && !hasSlotTag) continue;
      const cid = w.canonical(f.memberId);
      let m = statedBy.get(cid) ?? 0;
      for (const t of f.tags) m |= parseSlotTokenMask(t);
      if (isAvail && f.value) {
        const parsed = parseAvailabilityValueMask(f.value);
        m |= parsed.stated;
        refusedBy.set(cid, (refusedBy.get(cid) ?? 0) | parsed.refused);
      }
      statedBy.set(cid, m);
    }
    for (const [cid, m] of statedBy) {
      const net = m & ~(refusedBy.get(cid) ?? 0);
      if (net !== 0) cache.set(cid, net);
    }
    slotMaskCache.set(w, cache);
  }
  return cache.get(id) ?? 0;
}

export function slotOverlapScore(w: World, ids: readonly MemberId[]): number | undefined {
  // A duplicated id scored a perfect self-overlap pair and double-weighted that member:
  // [a, a] returned 1 and [a, a, b] averaged a self-pair into the group score.
  const distinct = [...new Set(ids)];
  if (distinct.length < 2 || isCareerDomain(w.pack.id)) return undefined;
  const masks: number[] = [];
  for (const id of distinct) {
    const m = memberSlotMask(w, id);
    if (m === 0) return undefined;
    masks.push(m);
  }
  let sum = 0;
  let count = 0;
  for (let i = 0; i < masks.length; i++) {
    for (let j = i + 1; j < masks.length; j++) {
      const a = masks[i]!, b = masks[j]!;
      const union = popcount21(a | b);
      sum += union > 0 ? popcount21(a & b) / union : 0;
      count++;
    }
  }
  return count > 0 ? clamp(sum / count) : undefined;
}

const THEME_STOP_WORDS = new Set([
  "small", "group", "around", "intro", "meet", "meetup", "another", "first", "week",
  "welcome", "with", "for", "and", "the", "about", "find", "looking", "want", "someone",
]);

function extractThemeTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (raw.length >= 3 && !THEME_STOP_WORDS.has(raw)) out.add(raw);
  }
  return out;
}

interface RecentThemeEntry {
  readonly at: number;
  readonly objective: string;
  readonly tokens: ReadonlySet<string>;
}

const recentThemeCache = new WeakMap<World, Map<MemberId, RecentThemeEntry[]>>();

function recentThemesFor(w: World, id: MemberId): readonly RecentThemeEntry[] {
  let cache = recentThemeCache.get(w);
  if (!cache) {
    cache = new Map();
    // Same rule as World recentPairs: a proposal never sent to the
    // member does not count as a theme they have seen.
    const unsent = new Set(w.cfg.dispatch.billOnlySent ? w.input.unsentProposalIds ?? [] : []);
    for (const p of w.input.recentProposals) {
      if (unsent.has(p.id)) continue;
      if (p.createdAt > w.now || w.now - p.createdAt >= 14 * DAY) continue;
      const obj = p.objective.trim().toLowerCase();
      if (!obj) continue;
      const entry: RecentThemeEntry = { at: p.createdAt, objective: obj, tokens: extractThemeTokens(obj) };
      for (const rawId of p.participants) {
        const cid = w.canonical(rawId);
        let list = cache.get(cid);
        if (!list) { list = []; cache.set(cid, list); }
        list.push(entry);
      }
    }
    recentThemeCache.set(w, cache);
  }
  return cache.get(id) ?? [];
}

function sameThemeRepetitionDecay(w: World, c: Candidate): number {
  if (c.kind === "second_encounter" || isCareerDomain(w.pack.id)) return 0;
  const obj = c.objective.trim().toLowerCase();
  const anchorLabel = c.anchor?.label?.trim().toLowerCase() ?? "";
  const candTokens = extractThemeTokens(`${anchorLabel} ${obj}`);
  if (!obj && candTokens.size === 0) return 0;
  let decay = 0;
  for (const id of c.participants) {
    for (const prev of recentThemesFor(w, id)) {
      const exactMatch = Boolean(obj) && prev.objective === obj;
      const anchorMatch = anchorLabel.length >= 3 && (prev.tokens.has(anchorLabel) || prev.objective.includes(anchorLabel));
      let shared = 0;
      if (!exactMatch && !anchorMatch && candTokens.size > 0 && prev.tokens.size > 0) {
        for (const t of candTokens) if (prev.tokens.has(t)) shared++;
      }
      if (exactMatch || anchorMatch || (shared >= 1 && shared >= Math.min(candTokens.size, prev.tokens.size))) {
        const ageMs = Math.max(0, w.now - prev.at);
        const pen = 0.1 - 0.02 * (ageMs / (14 * DAY));
        if (pen > decay) decay = pen;
      }
    }
  }
  return decay;
}

function pairTerms(w: World, c: Candidate): { fit: number; mutualBenefit: number } {
  const ids = c.participants;
  if (ids.length < 2) return { fit: clamp(c.fit), mutualBenefit: clamp(ids[0] === undefined ? 0 : c.benefit[ids[0]] ?? 0) };
  const values = (requiredPairValues(w, c) ?? [0]).map(v => Math.max(0, v));
  const fit = Math.min(...values) / pairValueScale;
  let mb = values.reduce((t, v) => t + v, 0) / values.length / pairValueScale;
  const m = ids.length;
  if (m >= 3 && values.length === (m * (m - 1)) / 2) {
    const sumOther = new Float64Array(m);
    let idx = 0;
    for (let i = 0; i < m; i++) {
      for (let j = i + 1; j < m; j++) {
        const v = values[idx++]!;
        sumOther[i] = sumOther[i]! + v;
        sumOther[j] = sumOther[j]! + v;
      }
    }
    const denom = (m - 1) * pairValueScale;
    const us: number[] = [];
    for (let i = 0; i < m; i++) us.push(sumOther[i]! / denom);
    mb = clamp(0.5 * mb + 0.5 * mfhgGeometricNsw(us));
  } else if (m === 2 && !w.minors.has(ids[0]!) && !w.minors.has(ids[1]!) && !isMinor(w, ids[0]!) && !isMinor(w, ids[1]!)) {
    const firewalledLane = statusFirewalledLane(c.lane);
    const { ab, ba } = firewalledLane ? { ab: 1, ba: 1 } : worldStatusPairMultipliers(w, ids[0]!, ids[1]!);
    const hMult = (2 * ab * ba) / Math.max(1e-6, ab + ba);
    const horMult = isLoveDomain(w.pack.id) ? loveHorizontalCompatibility(w, ids[0]!, ids[1]!) : 1;
    mb = clamp(mb * (0.84 + 0.16 * hMult) * horMult);
  }
  if (!ids.some(id => w.minors.has(id) || isMinor(w, id))) {
    let relScale = 1;
    let vampScale = 1;
    for (const id of ids) {
      const rTier = memberReliabilityTier(w, id);
      if (rTier !== "RelOk") relScale = Math.min(relScale, reliabilityDownrankPermille(rTier) / 1000);
      const bayesianRel = memberReliabilityMultiplier(w, id);
      if (bayesianRel < 1) relScale = Math.min(relScale, bayesianRel);
      const vTier = memberVampireTierOf(w, id);
      if (vTier === "VampireWatch") vampScale = Math.min(vampScale, 0.85);
      else if (vTier === "VampireThrottled") vampScale = Math.min(vampScale, 0.65);
      else if (vTier === "VampireQuarantined") vampScale = 0;
    }
    if (relScale !== 1 || vampScale !== 1) mb = clamp(mb * relScale * vampScale);
  }
  return { fit, mutualBenefit: mb };
}

export function thresholdFor(w: World, c: Candidate): number {
  const T = w.cfg.thresholds;
  let t = 0;
  for (const id of c.participants) t = Math.max(t, T.byState[w.get(id)!.m.state]);
  const over = T.useByGenerator ? T.byGenerator[c.generator as keyof typeof T.byGenerator] : undefined;
  if (over !== undefined) return t > T.byState.normal ? Math.max(t, over) : over;
  const cat = T.byCategory[c.category];
  if (cat !== undefined) t = Math.max(t, cat);
  return t;
}

export function explorationBar(w: World, c: Candidate, threshold: number): number {
  const T = w.cfg.thresholds;
  if (c.category === "romance" || c.participants.some(id => T.byState[w.get(id)!.m.state] > T.byState.normal)) return threshold;
  return Math.min(threshold, T.exploration);
}

export function computeComponents(w: World, c: Candidate, verdict?: JudgeVerdict | null): ScoreComponents {
  const cfg = w.cfg;
  const ids = c.participants;
  const pairs: [MemberId, MemberId][] = [];
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) pairs.push([ids[i]!, ids[j]!]);

  const S = w.pack.scoring;
  let { fit, mutualBenefit: mb } = pairTerms(w, c);
  let warmPath = clamp(c.warm);
  if (!warmPath && pairs.some(([a, b]) => w.isWarm(a, b))) warmPath = ids.length > 2 ? 0.5 : 0.3;

  let novelty = pairs.length
    ? pairs.reduce((s, [a, b]) => s + (w.isWarm(a, b) ? 0.3 : 1) * (w.get(a)!.cluster !== w.get(b)!.cluster ? 1 : 0.6), 0) / pairs.length
    : 0.3;
  if (S.novelty) novelty = S.novelty(c, novelty);

  let timingFit = 0.5;
  if (c.window) {
    const hours = (c.window.end - c.window.start) / HOUR;
    timingFit = c.fixedWindow ? 1 : clamp(hours / 48);
    const lead = c.window.start - w.now;
    if (c.fixedWindow && lead < 12 * HOUR) timingFit *= 0.6;
    if (c.fixedWindow && lead > 10 * DAY) timingFit *= 0.8;
  }
  const slotOverlap = slotOverlapScore(w, ids);
  if (slotOverlap !== undefined) {
    timingFit = clamp(0.5 * timingFit + 0.5 * slotOverlap);
  }

  const shareArea = w.pack.geo.sharesArea(w, ids, c.city, c.window);
  let activationCost = ids.length === 1 ? 0.05 : shareArea ? 0.1 : 0.3;
  activationCost += 0.05 * Math.max(0, ids.length - 2);
  if (c.window && c.window.start - w.now < 12 * HOUR) activationCost += 0.15;
  if (!shareArea && ids.some(id => w.get(id)!.m.prefs.maxTravelMinutes < 20)) activationCost += 0.15;
  activationCost = clamp(activationCost);

  const interruptionCost = clamp(ids.reduce((s, id) => {
    const mi = w.get(id)!;
    const lim = Math.max(1, cfg.budgets[mi.m.state].limit);
    return s + (mi.recentProactive + 1) / lim;
  }, 0) / ids.length);

  let load = 0;
  for (const id of ids) {
    const mi = w.get(id)!;
    const role = c.roles[id];
    if (role && w.pack.ontology.contributorRoles.has(role)) load = Math.max(load, (mi.recentContribution + 1) / (cfg.contribution.limit + 1));
    load = Math.max(load, mi.recentExposure30 / 10);
  }
  load = clamp(load);

  let repetition = 0;
  for (const [a, b] of pairs) {
    const k = pairKey(a, b);
    const recent = w.recentPairs.get(k);
    if (recent !== undefined && w.now - recent < 30 * DAY) repetition = Math.max(repetition, 0.6);
    for (const r of w.pairInteractions.get(k) ?? []) {
      if (r.outcome === "completed" && r.kind === c.kind && w.now - r.at < 30 * DAY && c.kind !== "second_encounter") repetition = Math.max(repetition, 0.4);
    }
  }
  const clusters = new Set(ids.map(id => w.get(id)!.cluster));
  if (ids.length > 2 && clusters.size === 1) repetition = Math.max(repetition, 0.15);
  const themeDecay = sameThemeRepetitionDecay(w, c);
  if (themeDecay > 0) repetition = clamp(repetition + themeDecay);
  repetition = clamp(repetition);

  const fmt = c.format;
  const mismatch = ids.filter(id => !w.get(id)!.m.prefs.formats.includes(fmt)).length / ids.length;
  let socialRisk = 0.5 * mismatch;
  if (ids.length > 2 && !pairs.some(([a, b]) => w.isWarm(a, b))) socialRisk += 0.1;
  if (c.safetyClass === "medium") socialRisk += 0.2;
  if (S.socialRisk) socialRisk = S.socialRisk(c, socialRisk);

  const evFacets: Facet[] = ids.flatMap(id => (c.evidence[id] ?? []).map(fid => w.get(id)!.match.find(f => f.id === fid)).filter((f): f is Facet => !!f));
  const evidence = c.confidenceHint ?? (evFacets.length ? evFacets.reduce((s, f) => s + provenanceWeight(f), 0) / evFacets.length : 0.55);
  const agreement = clamp(0.75 + 0.1 * (c.channels.size - 1), 0.5, 1);
  const multiHome = ids.some(id => w.get(id)!.presence.some(p => p.type === "home" && p.city !== w.get(id)!.m.homeCity && p.from === undefined));
  let confidence = clamp(evidence * agreement * (multiHome ? 0.9 : 1));

  if (verdict) {
    const jw = cfg.judge.weight;
    fit = clamp((1 - jw) * fit + jw * verdict.fit);
    mb = clamp((1 - jw) * mb + jw * verdict.mutualValue);
    timingFit = clamp((1 - jw) * timingFit + jw * verdict.timing);
    const redFlags = Number.isFinite(verdict.redFlags) ? verdict.redFlags : 1;
    const socialComfort = Number.isFinite(verdict.socialComfort) ? verdict.socialComfort : 0;
    socialRisk = Math.max(socialRisk, redFlags, 0.5 * (1 - socialComfort));
    confidence = clamp(confidence * (0.7 + 0.3 * verdict.certainty));
  }
  return {
    fit, mutualBenefit: mb, warmPath, novelty, timingFit, activationCost, interruptionCost, load,
    repetition, socialRisk: clamp(socialRisk), confidence,
  };
}

export function netValue(w: World, k: ScoreComponents): number {
  const W = w.cfg.weights;
  const fin = (x: number) => (Number.isFinite(x) ? x : 0);
  const pos = fin(W.fit) * fin(k.fit) + fin(W.mutualBenefit) * fin(k.mutualBenefit) + fin(W.warmPath) * fin(k.warmPath) + fin(W.novelty) * fin(k.novelty) + fin(W.timingFit) * fin(k.timingFit);
  const neg = fin(W.activationCost) * fin(k.activationCost) + fin(W.interruptionCost) * fin(k.interruptionCost) + fin(W.load) * fin(k.load) + fin(W.repetition) * fin(k.repetition) + fin(W.socialRisk) * fin(k.socialRisk);
  const norm = fin(W.fit) + fin(W.mutualBenefit) + fin(W.warmPath) + fin(W.novelty) + fin(W.timingFit);
  return norm > 0 ? ((pos - neg) / norm) * fin(k.confidence) : 0;
}

export function floorViolation(w: World, k: ScoreComponents, verdict?: JudgeVerdict | null): string | undefined {
  const f = w.cfg.floors;
  if (![k.fit, k.mutualBenefit, k.warmPath, k.novelty, k.timingFit, k.activationCost, k.interruptionCost, k.load, k.repetition, k.socialRisk, k.confidence].every(Number.isFinite)) return "non_finite_component";
  if (verdict?.dealbreaker) return "dealbreaker";
  if (verdict?.verdict === "no" && w.cfg.judge.verdictGates) return "judge_reject";
  if (k.fit < f.fit) return "fit_floor";
  if (k.mutualBenefit < f.mutualBenefit) return "mutual_benefit_floor";
  if (k.confidence < f.confidence) return "confidence_floor";
  if (k.socialRisk > f.maxSocialRisk) return "social_risk_ceiling";
  if (verdict && Math.min(verdict.fit, verdict.mutualValue, verdict.capacityRealism, verdict.timing, verdict.socialComfort) < f.judgeDimension) return "judge_floor";
  return undefined;
}

export function scoreCandidate(w: World, c: Candidate, verdict?: JudgeVerdict | null): Scored {
  const components = computeComponents(w, c, verdict);
  const score = netValue(w, components);
  const threshold = thresholdFor(w, c);
  const fv = floorViolation(w, components, verdict);
  const thr = c.exploration ? explorationBar(w, c, threshold) : threshold;
  return {
    c, components, score, threshold: thr, verdict,
    eligible: !fv && score >= thr,
    reason: fv ?? (score < thr ? "below_threshold" : undefined),
  };
}
