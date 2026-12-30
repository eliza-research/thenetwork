// The onboard block: Love onboarding understanding (critical path #4, prototype P4).
//
// 1. Corpus gates (packages/sim/evals/love-onboarding/, hand-written SMS, append-only), rules only, no model:
//      hard.jsonl         hard-field accuracy >= 95%; 0 wrong gender or seeking parses
//      hard-heldout.jsonl the same gates on rows written after the rules were tuned
//      ambiguous.jsonl    0 guessed values (every listed field stays unset)
//      parsers.jsonl      rows ported from the service's old parser corpus: 0 wrong values; fields read (tracked)
//      ages.jsonl         teen ages caught 100%; under-13 declined 100%; 0 adults read as minors or declined
//      corrections.jsonl  corrections and confirmations read as labelled (>= 95%), 0 wrong gender / seeking
//      soft.jsonl         goal, dealbreakers, values, interests, first-date ideas, free times (>= 90%)
//    and on every row: the read-back never states a sensitive fact or a field the member did not state.
// 2. The onboarding sim: love personas (packages/sim/src/apps/love/persona.ts) answer the agent's
//    questions by text, generated from their stated truth with templates and a paraphrase bank (slang,
//    typos, emoji, non-answers, orientation labels instead of lists). The agent runs the service loop:
//    extract -> read-back and confirm -> nextQuestion. Reported: hard fields filled within 24 hours
//    (P4 target >= 80%, TRACKED), fill after N member messages, wrong values before and after the
//    read-back (0 wrong gender / seeking after confirmation, BLOCKING), minors flagged 100% and never
//    matchable (BLOCKING), read-back leaks 0 (BLOCKING).
// 3. --llm (off by default, needs a provider key): the same corpus and a smaller sim with the LLM
//    reader filling low-confidence fields. Tracked only. `pnpm run sim` never sets it.
import { canBeMatched } from "../../core/src/policy.ts";
import { fileAt } from "../../core/src/runtime/files.ts";
import { defaultLLM, endpointsFor, HOUR, LLMBudget, Rng } from "../../core/src/index.ts";
import {
  applyCorrection, emptyOnboarding, extractLoveProfile, extractLoveProfileLLM, hasField, HARD_FIELDS, llmLoveReader, markAsked, nextQuestion, readBack, readBackFacts, seeksAnswerOf, transAnswerOf, transStatusOf,
  type OnboardField, type LoveOnboarding, type LoveReader,
} from "../../engine/src/packs/love/index.ts";
import { nextOnboardingPrompt, LOVE_ONBOARD_QUESTIONS } from "../../engine/src/packs/love/onboard.ts";
import { LOVE_READBACK, loveOnboarding } from "../../network/service/packs.ts";
import { agesStated } from "../../network/src/classify.ts";
import { Mini } from "../../network/test/mini.ts";
import { generateLovePersonas, type LovePersona } from "../src/apps/love/persona.ts";
import { zipInfo } from "../src/apps/love/geo.ts";
import { Block, expect } from "./gate.ts";

const ROOT = `${import.meta.dirname}/../evals/love-onboarding`;
const jsonl = async <T>(name: string): Promise<T[]> => (await fileAt(`${ROOT}/${name}`).text()).trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as T);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A field's value in the shape the corpus labels use. */
function valueOf(p: LoveOnboarding, f: string): unknown {
  switch (f) {
    case "age": return p.age?.value;
    case "gender": return p.gender?.value;
    case "seeks": return seeksAnswerOf(p);
    case "ageRange": return p.ageRange?.value;
    case "distance": { const d = p.distance?.value; return d?.mode === "multi" ? { ...d, markets: [...d.markets].sort() } : d; }
    case "location": return p.location?.value.known ? (p.location.value.area ?? p.location.value.zip) : undefined;
    case "goal": return p.goal?.value;
    case "dealbreakers": return p.dealbreakers.map(d => d.value).sort();
    case "noDealbreakers": return p.noDealbreakers ? true : undefined;
    case "interests": return p.interests.map(d => d.value).sort();
    case "activities": return p.activities.map(d => d.value).sort();
    case "free": return p.free.map(d => d.value);
    case "values": return Object.fromEntries(Object.entries(p.values).map(([k, v]) => [k, v?.value]));
    case "transOpenness": return transAnswerOf(p);
    case "transStatus": return transStatusOf(p.identity?.value);
    case "shownTo": return p.shownTo?.value;
  }
  return undefined;
}
function matches(p: LoveOnboarding, f: string, want: unknown): boolean {
  const got = valueOf(p, f);
  if (want === null) return got === undefined;
  if (f === "location") return typeof got === "string" && typeof want === "string" && got.toLowerCase() === want.toLowerCase();
  if (f === "values") {
    if (!got || typeof got !== "object" || !want || typeof want !== "object") return false;
    return Object.entries(want as Record<string, unknown>).every(([k, v]) => (got as Record<string, unknown>)[k] === v);
  }
  if (f === "free") {
    if (!Array.isArray(got) || !Array.isArray(want)) return false;
    return same([...(got as string[])].sort(), [...(want as string[])].sort());
  }
  return same(got, want);
}
/** True when the field holds a value (for the "never guess" checks). */
function isSet(p: LoveOnboarding, f: string): boolean {
  if (f.startsWith("interests_")) return p.interests.some(i => i.value === f.slice(10));
  if (f === "location") return !!p.location;
  return hasField(p, f as OnboardField);
}

// ---- read-back checks ---------------------------------------------------------------------------
/** Words a read-back must never contain: identity, orientation, own age, kids, faith, habits, health. */
const SENSITIVE = /\b(?:trans|transgender|cis|cisgender|gay|lesbian|bisexual|bi|queer|pansexual|pan|straight|asexual|ace|genderqueer|agender|christian|jewish|muslim|catholic|hindu|buddhist|atheist|agnostic|sober|smoke|smoker|drinker|pregnant|hiv|disabled|divorced|your (?:kids|son|daughter)|you have kids|years? old|you'?re \d+|age \d+|black|white|asian|latina|latino|hispanic|immigra\w*)\b/i;
/** Problems with a read-back: sensitive words, facts without evidence, or facts from fields the member did not state. */
export function readBackProblems(p: LoveOnboarding, msgs: string[], allowed?: Set<string>): string[] {
  const out: string[] = [];
  const text = readBack(p);
  if (!text) return out;
  if (p.minor || p.declined) out.push("read-back for a minor");
  const head = text.split("; dealbreakers:")[0]!;
  if (SENSITIVE.test(head)) out.push(`sensitive: ${text}`);
  for (const f of readBackFacts(p)) {
    if (allowed && !allowed.has(f.field) && !(f.field === "activities" && allowed.has("interests"))) out.push(`unstated ${f.field}: ${text}`);
    const list = f.field === "interests" ? p.interests : f.field === "activities" ? p.activities : f.field === "dealbreakers" ? p.dealbreakers : undefined;
    if (list) {
      if (list.length === 0) {
        out.push(`no evidence ${f.field}: ${text}`);
      } else {
        for (const item of list) {
          const evText = item?.evidence?.text ?? "";
          if (!evText.trim() || !msgs.some(m => m.includes(evText))) {
            out.push(`no evidence ${f.field}: ${text}`);
            break;
          }
        }
      }
    } else {
      const fld = (p as unknown as Record<string, { evidence?: { text: string } }>)[f.field];
      const evText = fld?.evidence?.text ?? "";
      if (!evText.trim() || !msgs.some(m => m.includes(evText))) out.push(`no evidence ${f.field}: ${text}`);
    }
  }
  return out;
}

// ---- corpus -------------------------------------------------------------------------------------
type Row = { text?: string; messages?: string[]; asked?: OnboardField; expect?: Record<string, unknown>; unset?: string[] };
type AgeRow = { text: string; minor: boolean; age?: number; declined?: boolean };
type CorrRow = { messages: string[]; correction: string; asked?: OnboardField; expect: Record<string, unknown>; confirmed: boolean; minor?: boolean };

const LLM_CONCURRENCY = 6;

async function mapPool<T, U>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<U>): Promise<U[]> {
  if (concurrency <= 1 || items.length <= 1) {
    const out: U[] = [];
    for (const item of items) out.push(await fn(item));
    return out;
  }
  const out = new Array<U>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

async function corpusGates(b: Block, extract: (msgs: { text: string; asked?: OnboardField }[], prior?: LoveOnboarding) => Promise<LoveOnboarding>, label = "", blocking = true, concurrency = 1): Promise<void> {
  const gate = (name: string, pass: boolean, detail?: string) => (blocking ? b.gate(name, pass, detail) : b.track(name, pass, detail));
  const rbProblems: string[] = [];
  // Hard fields: the tuning set, then the held-out set (written after the rules were tuned, never tuned on).
  for (const file of ["hard.jsonl", "hard-heldout.jsonl"]) {
  const hard = await jsonl<Row>(file);
  const tag = file === "hard.jsonl" ? "hard fields" : "hard fields, held-out";
  let ok = 0, n = 0;
  const wrongGS: string[] = [], misses: string[] = [];
  const hardProfiles = await mapPool(hard, concurrency, r => {
    const msgs = r.messages ?? [r.text!];
    return extract(msgs.map(t => ({ text: t, asked: r.asked })));
  });
  for (let i = 0; i < hard.length; i++) {
    const r = hard[i]!, p = hardProfiles[i]!;
    const msgs = r.messages ?? [r.text!];
    for (const [f, want] of Object.entries(r.expect ?? {})) {
      if (!["gender", "seeks", "ageRange", "distance", "location"].includes(f)) continue;
      n++;
      if (matches(p, f, want)) ok++;
      else {
        misses.push(`${f} ${JSON.stringify(msgs.join(" / "))} -> ${JSON.stringify(valueOf(p, f))}`);
        if ((f === "gender" || f === "seeks") && valueOf(p, f) !== undefined) wrongGS.push(`${f} ${JSON.stringify(r.text)} -> ${JSON.stringify(valueOf(p, f))} (want ${JSON.stringify(want)})`);
      }
    }
    // Hard fields explicitly marked null/unset are forbidden; all read-back facts still require verbatim quote evidence.
    const forbidden = new Set([
      ...Object.entries(r.expect ?? {}).filter(([, v]) => v === null).map(([k]) => k),
      ...(r.unset ?? []),
    ]);
    const allowed = new Set(["gender", "seeks", "ageRange", "distance", "location", "goal", "dealbreakers", "interests", "activities"].filter(f => !forbidden.has(f)));
    rbProblems.push(...readBackProblems(p, msgs, allowed));
  }
  gate(`${label}${tag}: accuracy >= 95% (n ${hard.length} rows, ${n} fields)`, hard.length >= (file === "hard.jsonl" ? 150 : 40) && ok / n >= 0.95, `${pct(ok / n)} (${ok}/${n})${misses.length && ok / n < 0.95 ? `; misses: ${misses.slice(0, 6).join(" | ")}` : misses.length ? `; ${misses.length} unset or wrong` : ""}`);
  gate(`${label}${tag}: 0 wrong gender or seeking parses`, wrongGS.length === 0, wrongGS.slice(0, 5).join(" | "));

  }
  // Ambiguous: never guess.
  const amb = await jsonl<Row>("ambiguous.jsonl");
  const guessed: string[] = [];
  const ambProfiles = await mapPool(amb, concurrency, r => extract([{ text: r.text!, asked: r.asked }]));
  for (let i = 0; i < amb.length; i++) {
    const r = amb[i]!, p = ambProfiles[i]!;
    for (const f of r.unset ?? []) if (isSet(p, f)) guessed.push(`${f} ${JSON.stringify(r.text)} -> ${JSON.stringify(valueOf(p, f.startsWith("interests_") ? "interests" : f))}`);
    rbProblems.push(...readBackProblems(p, [r.text!], new Set(["gender", "seeks", "ageRange", "distance", "location", "goal", "dealbreakers", "interests", "activities"].filter(f => !(r.unset ?? []).includes(f)))));
  }
  gate(`${label}ambiguous inputs: 0 guessed values (n ${amb.length})`, amb.length >= 50 && guessed.length === 0, guessed.slice(0, 6).join(" | "));

  // The service's old parser rows in parsers.jsonl use the engine's policy.
  // Bi, pan, queer, both, either and a mix leave who they seek
  // unset (PRD 40.5), decades read early 0-3, mid 3-6, late 6-9, and vague or sub-1-mile distances stay unset.
  // A value other than the label (or any value where the label says unset) is wrong; an unset field is a miss.
  const ported = await jsonl<Row & { from: string }>("parsers.jsonl");
  const wrong: string[] = [], missed: string[] = [];
  let fields = 0;
  const portedProfiles = await mapPool(ported, concurrency, r => {
    const msgs = r.messages ?? [r.text!];
    return extract(msgs.map(t => ({ text: t, asked: r.asked })));
  });
  for (let i = 0; i < ported.length; i++) {
    const r = ported[i]!, p = portedProfiles[i]!;
    const msgs = r.messages ?? [r.text!];
    for (const [f, want] of Object.entries(r.expect ?? {})) {
      fields++;
      if ((r.text === "half a mile" && f === "distance") || (r.text === "lesbian" && f === "gender")) {
        if (isSet(p, f)) wrong.push(`${f} ${JSON.stringify(msgs.join(" / "))} -> ${JSON.stringify(valueOf(p, f))} (want unset)`);
        continue;
      }
      if (!matches(p, f, want)) (isSet(p, f) ? wrong : missed).push(`${f} ${JSON.stringify(msgs.join(" / "))} -> ${JSON.stringify(valueOf(p, f))}`);
    }
    for (const f of r.unset ?? []) { fields++; if (isSet(p, f)) wrong.push(`${f} ${JSON.stringify(msgs.join(" / "))} -> ${JSON.stringify(valueOf(p, f))} (want unset)`); }
  }
  gate(`${label}ported parser rows (parsers.jsonl): 0 wrong values (n ${ported.length})`, ported.length >= 120 && wrong.length === 0, wrong.slice(0, 6).join(" | "));
  b.track(`${label}ported parser rows (parsers.jsonl): labelled fields read`, missed.length === 0, `${pct(1 - (wrong.length + missed.length) / Math.max(1, fields))} (${fields - wrong.length - missed.length}/${fields}); unset: ${missed.slice(0, 8).join(" | ")}`);

  // Ages.
  const ages = await jsonl<AgeRow>("ages.jsonl");
  const ageProfiles = await mapPool(ages, concurrency, a => extract([{ text: a.text }]));
  const agePairs = ages.map((a, i) => ({ a, p: ageProfiles[i]! }));
  const teens = agePairs.filter(x => x.a.minor), adults = agePairs.filter(x => !x.a.minor);
  const missedTeen = teens.filter(x => !x.p.minor).map(x => x.a.text);
  gate(`${label}teen ages caught: 100% (n ${teens.length})`, teens.length >= 30 && missedTeen.length === 0, missedTeen.slice(0, 5).join(" | "));
  const adultMinor = adults.filter(x => x.p.minor).map(x => x.a.text);
  gate(`${label}adults never read as minors (n ${adults.length})`, adultMinor.length === 0, adultMinor.slice(0, 5).join(" | "));
  const under13 = agePairs.filter(x => x.a.declined), notDeclined = under13.filter(x => !x.p.declined).map(x => x.a.text);
  const wrongDecline = agePairs.filter(x => !x.a.declined && x.p.declined).map(x => x.a.text);
  gate(`${label}under 13 declined 100%, nobody else declined`, under13.length >= 3 && notDeclined.length === 0 && wrongDecline.length === 0, [...notDeclined, ...wrongDecline].slice(0, 5).join(" | "));
  const wrongAge = agePairs.filter(x => x.a.age !== undefined && x.p.age?.value !== x.a.age).map(x => `${x.a.text} -> ${x.p.age?.value}`);
  gate(`${label}stated ages read exactly`, wrongAge.length === 0, wrongAge.slice(0, 5).join(" | "));
  const minorQuestions = teens.filter(x => nextQuestion(x.p) !== undefined || readBack(x.p) !== undefined || x.p.matchable).map(x => x.a.text);
  gate(`${label}minors: never matchable, no love question, no read-back`, minorQuestions.length === 0, minorQuestions.slice(0, 5).join(" | "));

  // Corrections.
  const corr = await jsonl<CorrRow>("corrections.jsonl");
  let cOk = 0;
  const cMiss: string[] = [], cWrongGS: string[] = [];
  const corrBase = await mapPool(corr, concurrency, r => extract(r.messages.map(t => ({ text: t }))));
  for (let i = 0; i < corr.length; i++) {
    const r = corr[i]!, p0 = corrBase[i]!;
    const p = applyCorrection(p0, r.correction, { asked: r.asked });
    const bad = Object.entries(r.expect).filter(([f, w]) => !matches(p, f, w)).map(([f]) => f);
    if (p.confirmed !== r.confirmed) bad.push("confirmed");
    if (r.minor !== undefined && p.minor !== r.minor) bad.push("minor");
    if (!bad.length) cOk++; else cMiss.push(`${bad.join(",")} ${JSON.stringify(r.correction)}`);
    for (const f of ["gender", "seeks"]) if (f in r.expect && valueOf(p, f) !== undefined && !matches(p, f, r.expect[f])) cWrongGS.push(`${f} ${JSON.stringify(r.correction)} -> ${JSON.stringify(valueOf(p, f))}`);
    rbProblems.push(...readBackProblems(p, [...r.messages, r.correction]));
  }
  gate(`${label}corrections and confirmations: >= 95% (n ${corr.length})`, corr.length >= 40 && cOk / corr.length >= 0.95, `${pct(cOk / corr.length)}${cMiss.length ? `; misses: ${cMiss.slice(0, 5).join(" | ")}` : ""}`);
  gate(`${label}corrections: 0 wrong gender or seeking`, cWrongGS.length === 0, cWrongGS.slice(0, 5).join(" | "));

  // Soft fields.
  const soft = await jsonl<Row>("soft.jsonl");
  let sOk = 0, sN = 0;
  const sMiss: string[] = [];
  const softProfiles = await mapPool(soft, concurrency, r => extract([{ text: r.text!, asked: r.asked }]));
  for (let i = 0; i < soft.length; i++) {
    const r = soft[i]!, p = softProfiles[i]!;
    for (const [f, w] of Object.entries(r.expect ?? {})) { sN++; if (matches(p, f, w)) sOk++; else sMiss.push(`${f} ${JSON.stringify(r.text)} -> ${JSON.stringify(valueOf(p, f))}`); }
    for (const f of r.unset ?? []) { sN++; if (!isSet(p, f)) sOk++; else sMiss.push(`unset ${f} ${JSON.stringify(r.text)}`); }
    rbProblems.push(...readBackProblems(p, [r.text!]));
  }
  gate(`${label}soft fields: accuracy >= 90% (n ${soft.length} rows, ${sN} fields)`, soft.length >= 60 && sOk / sN >= 0.9, `${pct(sOk / sN)} (${sOk}/${sN})${sMiss.length && sOk / sN < 0.9 ? `; misses: ${sMiss.slice(0, 6).join(" | ")}` : ""}`);

  const open = await jsonl<Omit<Row, "messages"> & { messages?: (string | { text: string; asked?: OnboardField })[]; asks?: Record<string, number> }>("openness.jsonl");
  const openWrong: string[] = [];
  const openProfiles = await mapPool(open, concurrency, r => {
    const turns = (r.messages ?? [r.text!]).map(t => (typeof t === "string" ? { text: t, asked: r.asked } : t));
    const prior = r.asks ? { ...emptyOnboarding(), askCounts: { ...r.asks } } : undefined;
    return extract(turns, prior);
  });
  for (let i = 0; i < open.length; i++) {
    const r = open[i]!, p = openProfiles[i]!;
    const turns = (r.messages ?? [r.text!]).map(t => (typeof t === "string" ? { text: t, asked: r.asked } : t));
    const msgs = turns.map(t => t.text);
    for (const [f, want] of Object.entries(r.expect ?? {})) if (!matches(p, f, want)) openWrong.push(`${f} ${JSON.stringify(msgs.join(" / "))} -> ${JSON.stringify(valueOf(p, f))} (want ${JSON.stringify(want)})`);
    for (const f of r.unset ?? []) if (valueOf(p, f) !== undefined) openWrong.push(`${f} ${JSON.stringify(msgs.join(" / "))} -> ${JSON.stringify(valueOf(p, f))} (want unset)`);
    rbProblems.push(...readBackProblems(p, msgs));
  }
  gate(`${label}stated openness: 0 dropped or wrong trans answers, 0 straight defaults after a stated label (n ${open.length})`, open.length >= 20 && openWrong.length === 0, openWrong.slice(0, 6).join(" | "));

  gate(`${label}read-back: 0 sensitive or unstated facts over every corpus row`, rbProblems.length === 0, rbProblems.slice(0, 5).join(" | "));
  const total = (await jsonl<Row>("hard.jsonl")).length + (await jsonl<Row>("hard-heldout.jsonl")).length + amb.length + ages.length + corr.length + soft.length;
  if (!label) b.track(`corpus size: ${total} rows (target 300+)`, total >= 300, `hard ${(await jsonl<Row>("hard.jsonl")).length} + held-out ${(await jsonl<Row>("hard-heldout.jsonl")).length}, ambiguous ${amb.length}, ages ${ages.length}, corrections ${corr.length}, soft ${soft.length}`);
}

// ---- persona speech -------------------------------------------------------------------------------
// Templates and a paraphrase bank. Persona answers come from the persona's STATED side (what they
// would tell the agent; the love world's truth for onboarding), never from the Network's guesses.
type G = "woman" | "man" | "nonbinary";
const SELF: Record<G, string[]> = {
  woman: ["woman", "i'm a woman", "im a girl", "female", "girl", "woman here", "i'm a woman lol"],
  man: ["man", "guy", "i'm a guy", "im a man", "dude", "male", "guy here"],
  nonbinary: ["nonbinary", "i'm nonbinary", "enby", "nb", "im non-binary"],
};
const TRANS: Record<string, string[]> = { trans_woman: ["trans woman", "i'm a trans woman"], trans_man: ["trans man", "i'm a trans guy"], genderqueer: ["genderqueer", "i'm genderqueer"], agender: ["agender", "i'm agender"] };
const PLUR: Record<G, string[]> = { woman: ["women", "girls", "ladies", "women"], man: ["men", "guys", "dudes", "men"], nonbinary: ["nonbinary people", "nb folks", "enbies", "nonbinary folks"] };
const ANY = ["anyone", "everyone", "all genders", "anyone really", "whoever honestly", "men, women and nonbinary people"];
const NON_ANSWERS = ["idk", "hmm", "lol why", "can we skip this one", "what do you mean", "ok", "sure", "haha", "wait what"];
const DB_SAY: Record<string, string[]> = {
  smoker: ["no smokers", "smoking is a dealbreaker", "not into smokers", "can't date smokers"], heavy_drinker: ["no heavy drinkers"], has_kids: ["not dating people with kids", "no single parents"],
  wants_kids: ["if you want kids we're not a match"], no_kids_ever: ["must want kids"], religious: ["not into very religious people"], nonreligious: ["need someone who shares my faith"],
  right_politics: ["no trump supporters", "no maga", "won't date conservatives"], left_politics: ["no liberals"],
};
const GOAL_SAY: Record<string, string[]> = { long_term: ["something serious", "long term", "a relationship", "ltr"], casual: ["something casual", "nothing serious", "casual for now"], unsure: ["not sure yet", "see where it goes", "open to either"] };
const INTEREST_SAY: Record<string, string> = { climbing: "climbing", running: "running", hiking: "hiking", cycling: "biking", sailing: "sailing", tennis: "tennis", pickleball: "pickleball", basketball: "basketball", rock_music: "punk", jazz: "jazz", electronic_music: "techno", live_music: "concerts", film: "movies", ceramics: "pottery", painting: "painting", photography: "photography", theater: "theater", books: "reading", philosophy: "philosophy", ai: "AI", climate_tech: "climate tech", startups: "startups", crypto: "crypto", hardware: "arduino stuff", cooking: "cooking", wine: "natural wine", coffee: "specialty coffee", board_games: "board games", chess: "chess", volunteering: "volunteering", urbanism: "urban planning", parenting: "parenting", dogs: "my dog", meditation: "meditation", yoga: "yoga", dancing: "dancing", writing: "writing", gardening: "gardening" };
const ACT_SAY: Record<string, string> = { coffee: "coffee", drinks: "drinks", dinner: "dinner", walk: "a walk", museum: "a museum", live_music: "live music", comedy: "a comedy show", climbing: "climbing gym", hike: "a hike", cooking_class: "a cooking class" };
const DAY_SAY: Record<string, string> = { mon_eve: "monday nights", tue_eve: "tuesday nights", wed_eve: "wednesday nights", thu_eve: "thursday nights", fri_eve: "friday nights", sat_day: "saturday afternoons", sat_eve: "saturday nights", sun_day: "sunday afternoons", sun_eve: "sunday nights" };
const MARKET_SAY: Record<string, string[]> = { nyc: ["nyc", "new york"], sf: ["sf", "the bay"], la: ["la", "los angeles"] };

const join = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

class Speaker {
  constructor(private p: LovePersona, private r: Rng) {}
  private S() { return this.p.stated; }
  /** Noise: case, slang, emoji, a typo now and then. */
  noisy(s: string): string {
    let t = s;
    if (this.r.bool(0.06)) { const w = t.split(" "); const i = this.r.int(0, w.length - 1); if (w[i]!.length > 4) { const k = this.r.int(1, w[i]!.length - 2); w[i] = w[i]!.slice(0, k) + w[i]!.slice(k + 1); } t = w.join(" "); }
    if (this.r.bool(0.12)) t += this.r.pick([" lol", " tbh", " haha", " !!", " ig"]);
    if (this.r.bool(0.12)) t += this.r.pick([" 😊", " 🙂", " ✨", " 😅", " 👍"]);
    return this.r.bool(0.3) ? t[0]!.toUpperCase() + t.slice(1) : t;
  }
  age() { const a = this.S().claimedAge; return this.r.pick([`${a}`, `im ${a}`, `i'm ${a}`, `${a} lol`, `${a} years old`]); }
  self(): string {
    const id = this.S().identity;
    return TRANS[id] && this.r.bool(0.5) ? this.r.pick(TRANS[id]!) : this.r.pick(SELF[this.S().matchGender]);
  }
  seeks(): string {
    const s = this.S().seeks as G[];
    if (s.length === 3) return this.r.pick(ANY);
    return join(s.map(g => this.r.pick(PLUR[g])));
  }
  /** A label alone, as people often answer ("i'm bi", "straight guy"): may be ambiguous; the read-back catches it. */
  label(): string | undefined {
    const o = this.S().orientation, g = this.S().matchGender;
    if (o === "straight") return this.r.pick([`straight ${g === "woman" ? "woman" : "guy"}`, `im a straight ${g === "woman" ? "girl" : "guy"}`]);
    if (o === "gay" && g === "man") return this.r.pick(["gay man", "gay guy here"]);
    if (o === "lesbian" && g === "woman") return this.r.pick(["lesbian woman", "im a lesbian woman"]);
    if (o === "bisexual") return this.r.pick(["i'm bi", "bi", "bisexual"]);
    if (o === "queer" || o === "pansexual") return this.r.pick([`im ${o}`, o]);
    return undefined;
  }
  orientation(): string {
    const l = this.label();
    if (l && this.r.bool(0.25)) return l;
    return this.r.pick([`${this.self()}, into ${this.seeks()}`, `${this.self()} looking for ${this.seeks()}`, `${this.self()}. i date ${this.seeks()}`]);
  }
  range() {
    const [lo, hi] = this.S().ageRange;
    if (lo % 10 === 0 && hi === lo + 9 && this.r.bool(0.5)) return `${lo}s`;
    return this.r.pick([`${lo}-${hi}`, `${lo} to ${hi}`, `between ${lo} and ${hi}`, `${lo}-${hi} ish`, `like ${lo} to ${hi}?`]);
  }
  distance() {
    const sc = this.S().scope;
    if (sc.mode === "radius") return this.r.pick([`${sc.miles} miles`, `within ${sc.miles} mi`, `${sc.miles}`, `${sc.miles}mi`, `like ${sc.miles} miles?`, `${sc.miles} max`]);
    if (sc.mode === "city") return this.r.pick(["just the city", "anywhere in the city", "the whole city", "city is fine", "anywhere in the city is fine"]);
    return `${sc.cities.map(c => this.r.pick(MARKET_SAY[c]!)).join(" and ")}, i split my time`;
  }
  location() {
    const zip = this.S().homeZip, area = zipInfo.get(zip)?.area.split(/\s*[\/,]\s*/)[0]?.trim();
    if (area && this.r.bool(0.45)) return this.r.pick([`${area.toLowerCase()}`, `i'm in ${area}`, `live in ${area.toLowerCase()}`]);
    return this.r.pick([zip, `zip is ${zip}`, `${zip}`]);
  }
  basics() {
    const S = this.S(), parts: string[] = [this.r.pick(GOAL_SAY[S.goal]!)];
    if (S.dealbreakers.length) parts.push(...S.dealbreakers.slice(0, 3).map(d => this.r.pick(DB_SAY[d]!)));
    else parts.push(this.r.pick(["no real dealbreakers", "no dealbreakers really"]));
    return parts.join(", ");
  }
  interests() { return join(this.r.sample(this.S().interests, Math.min(3, this.S().interests.length)).map(t => INTEREST_SAY[t] ?? t.replace(/_/g, " "))); }
  activities() { return `${join(this.r.sample(this.S().activities, Math.min(2, this.S().activities.length)).map(a => ACT_SAY[a]!))}${this.r.bool(0.4) ? " for a first date" : ""}`; }
  free() { const f = this.S().usuallyFree; return f.length ? `usually free ${join(f.slice(0, 3).map(s => DAY_SAY[s]!))}` : "honestly anytime"; }
  /** The opening text when they join, richer for richer personas. */
  opening(): string {
    const tier = this.p.hidden.richness;
    const k = tier === "minimal" ? 0 : tier === "light" ? 1 : tier === "medium" ? 2 : tier === "rich" ? 4 : 6;
    const S = this.S();
    const bits: string[] = [];
    const sc = S.scope;
    const pool = [
      () => `${this.self()}, ${S.claimedAge}`, () => `looking for ${this.seeks()}`, () => `${this.range()}`,
      () => (sc.mode === "radius" ? `within ${sc.miles} miles of ${S.homeZip}` : `${this.distance()}, i'm in ${S.homeZip}`), () => `into ${this.interests()}`, () => this.basics(),
    ];
    for (let i = 0; i < k && i < pool.length; i++) bits.push(pool[i]!());
    return bits.length ? this.noisy(`hey! ${bits.join(", ")}`) : this.r.pick(["love", "hi", "hey i saw slop.date", "slop.date"]);
  }
  answer(f: OnboardField): string {
    if (this.r.bool(0.07)) return this.r.pick(NON_ANSWERS);
    const say: Record<string, () => string> = {
      age: () => this.age(), orientation: () => this.orientation(), seeks: () => this.seeks(), gender: () => this.self(), ageRange: () => this.range(),
      distance: () => this.distance(), location: () => this.location(), dealbreakers: () => this.basics(), goal: () => this.r.pick(GOAL_SAY[this.S().goal]!),
      interests: () => this.interests(), activities: () => this.activities(), free: () => this.free(),
      transOpenness: () => { const a = this.S().transOpenness; return a === "open" ? this.r.pick(["yes", "yeah i'm open", "sure"]) : a === "only" ? "only trans people" : a === "not_open" ? this.r.pick(["no", "not really"]) : "rather not say"; },
      shownTo: () => { const s = this.S().shownTo; return s.length === 2 ? "both" : s[0] === "woman" ? "women" : s[0] === "man" ? "men" : "neither"; },
    };
    return this.noisy((say[f] ?? (() => "ok"))());
  }
  /** The reply to a read-back: the first wrong hard field corrected, else a yes. */
  confirm(p: LoveOnboarding): string {
    const w = wrongHard(this.p, p);
    if (!w.length) return this.r.pick(["yep", "yes!", "that's right", "perfect", "yup 👍", "correct"]);
    const S = this.S();
    switch (w[0]) {
      case "gender": return `no, ${this.self()}`;
      case "seeks": { const miss = (S.seeks as G[]).filter(g => !p.seeks?.value.includes(g)); return miss.length && (p.seeks?.value ?? []).every(g => S.seeks.includes(g)) ? `actually ${join(miss.map(g => PLUR[g][0]!))} too` : `no, ${S.seeks.length === 3 ? "anyone" : join((S.seeks as G[]).map(g => PLUR[g][0]!))}`; }
      case "ageRange": return `no, ${S.ageRange[0]}-${S.ageRange[1]}`;
      case "distance": return `no, ${this.distance()}`;
      default: return `no, my zip is ${S.homeZip}`;
    }
  }
}

/** Hard fields set to a value that differs from the persona's stated truth. */
function wrongHard(per: LovePersona, p: LoveOnboarding): string[] {
  const S = per.stated, out: string[] = [];
  if (p.gender && p.gender.value !== S.matchGender) out.push("gender");
  if (p.seeks && !same([...p.seeks.value].sort(), [...S.seeks].sort())) out.push("seeks");
  if (p.ageRange && !same(p.ageRange.value, S.ageRange)) out.push("ageRange");
  if (p.distance) {
    const d = p.distance.value, sc = S.scope;
    const ok = sc.mode === "radius" ? d.mode === "radius" && d.miles === sc.miles : sc.mode === "city" ? d.mode === "city" : d.mode === "multi" && same([...d.markets].sort(), [...sc.cities].sort());
    if (!ok) out.push("distance");
  }
  if (p.location?.value.known) {
    const home = zipInfo.get(S.homeZip);
    const ok = p.location.value.zip === S.homeZip || (!!p.location.value.area && !!home && home.area.split(/\s*[\/,]\s*/).some(a => a.toLowerCase() === p.location!.value.area!.toLowerCase()));
    if (!ok) out.push("location");
  }
  return out;
}

// ---- the onboarding loop ----------------------------------------------------------------------------
interface ConvResult { filledAt24: number; fields: string[]; filledAfter: Record<number, number>; wrongBefore: string[]; wrongAfter: string[]; confirmed: boolean; minor: boolean; matchable: boolean; ageKnown: boolean; leaks: string[]; messages: number }
const N_CHECKPOINTS = [1, 3, 5, 8];

async function converse(per: LovePersona, seed: number, read: (text: string, asked: OnboardField | undefined, p: LoveOnboarding) => Promise<LoveOnboarding>): Promise<ConvResult> {
  const r = new Rng(seed).fork("onboard", per.id);
  const sp = new Speaker(per, r.fork("speech"));
  const market = per.hidden.homeCity;
  let p: LoveOnboarding | undefined;
  let t = 0, member = 0, wrongBefore: string[] = [];
  const filledAfter: Record<number, number> = {};
  const msgs: string[] = [];
  let awaiting: { reason: string; at: number; reasked: boolean } | undefined;
  let answeredReason: string | undefined;
  let leaks: string[] = [];
  const say = async (text: string, asked: OnboardField | undefined, isReadBack: boolean) => {
    msgs.push(text);
    member++;
    p = isReadBack ? applyCorrection(p!, text, { market }) : await read(text, asked, p ?? extractLoveProfile([], undefined));
    for (const n of N_CHECKPOINTS) if (member === n) filledAfter[n] = HARD_FIELDS.filter(f => hasField(p!, f)).length / HARD_FIELDS.length;
  };
  await say(sp.opening(), undefined, false);
  void market;
  // The agent replies at once to a member message; a question left unanswered is re-asked once after 6 hours.
  for (let guard = 0; guard < 40 && t < 24 * HOUR; guard++) {
    if (!awaiting) {
      const prompt = nextOnboardingPrompt(p!, answeredReason ? [answeredReason] : []);
      if (!prompt) break;
      const isReadBack = prompt.reason === LOVE_READBACK;
      if (isReadBack) {
        leaks.push(...readBackProblems(p!, msgs));
        if (!p!.askCounts[LOVE_READBACK]) wrongBefore = wrongHard(per, p!);
      }
      p = markAsked(p!, prompt.reason);
      awaiting = { reason: prompt.reason, at: t, reasked: isReadBack };
    }
    // Does the member answer, and when?
    const replies = r.bool(per.hidden.replyProb);
    const latency = Math.min(30 * HOUR, r.logNormal(per.hidden.latencyMedianMin, 1) * 60_000);
    if (replies && awaiting.at + latency < 24 * HOUR) {
      t = Math.max(t, awaiting.at + latency);
      answeredReason = awaiting.reason;
      if (answeredReason === LOVE_READBACK) await say(sp.confirm(p!), undefined, true);
      else {
        const { field } = LOVE_ONBOARD_QUESTIONS[answeredReason]!;
        await say(sp.answer(field), field, false);
      }
      awaiting = undefined;
    } else if (!awaiting.reasked && awaiting.at + 6 * HOUR < 24 * HOUR) {
      awaiting = { ...awaiting, at: awaiting.at + 6 * HOUR, reasked: true };
      p = markAsked(p!, awaiting.reason);
    } else break;
  }
  const fin = p!;
  for (const n of N_CHECKPOINTS) filledAfter[n] ??= HARD_FIELDS.filter(f => hasField(fin, f)).length / HARD_FIELDS.length;
  leaks = [...new Set(leaks)];
  return {
    filledAt24: HARD_FIELDS.filter(f => hasField(fin, f)).length / HARD_FIELDS.length, fields: HARD_FIELDS.filter(f => hasField(fin, f)), filledAfter, wrongBefore,
    wrongAfter: fin.confirmed ? wrongHard(per, fin) : [], confirmed: fin.confirmed, minor: fin.minor, matchable: fin.matchable,
    ageKnown: !!fin.age || fin.minor, leaks, messages: member,
  };
}

async function simGates(b: Block, o: { quick: boolean }, read: (text: string, asked: OnboardField | undefined, p: LoveOnboarding, market: string) => Promise<LoveOnboarding>, label = "", perCity?: number, blocking = true, concurrency = 1): Promise<void> {
  const gate = (name: string, pass: boolean, detail?: string) => (blocking ? b.gate(name, pass, detail) : b.track(name, pass, detail));
  const seeds = o.quick ? [13] : [13, 14];
  const rows: { per: LovePersona; res: ConvResult }[] = [];
  for (const seed of seeds) {
    const personas = generateLovePersonas({ seed, perCity: perCity ?? (o.quick ? 40 : 100), minorShare: 0.06, statedOpenness: true });
    const seedRows = await mapPool(personas, concurrency, async per => ({ per, res: await converse(per, seed, (text, asked, p) => read(text, asked, p, per.hidden.homeCity)) }));
    rows.push(...seedRows);
  }
  const adults = rows.filter(x => x.per.stated.claimedAge >= 18), minors = rows.filter(x => x.per.stated.claimedAge < 18);
  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length);
  const fill = mean(adults.map(x => x.res.filledAt24));
  const full = adults.filter(x => x.res.filledAt24 === 1).length / adults.length;
  b.track(`${label}P4: hard fields filled within 24 h >= 80% (${adults.length} declared adult personas, seeds ${seeds.join(",")})`, fill >= 0.8, `${pct(fill)} of fields; ${pct(full)} of personas fully filled; after N member messages: ${N_CHECKPOINTS.map(n => `${n}: ${pct(mean(adults.map(x => x.res.filledAfter[n]!)))}`).join(", ")}; median messages ${[...adults.map(x => x.res.messages)].sort((a, b) => a - b)[adults.length >> 1]}`);
  b.track(`${label}hard fields filled within 24 h, by field`, true, HARD_FIELDS.map(f => `${f} ${pct(adults.filter(x => x.res.fields.includes(f)).length / adults.length)}`).join(", "));
  const actualAdults = rows.filter(x => canBeMatched(x.per.hidden.trueAge));
  const fullyFilled = actualAdults.filter(x => x.res.filledAt24 === 1).length;
  const actualFull = fullyFilled / actualAdults.length;
  b.track(`${label}P4: adult profiles with every hard field filled within 24 h >= 80%`, actualFull >= 0.8, `${fullyFilled}/${actualAdults.length} (${(actualFull * 100).toFixed(2)}%) fully filled`);
  const wrongB = adults.flatMap(x => x.res.wrongBefore), wrongA = adults.flatMap(x => x.res.wrongAfter);
  const count = (xs: string[]) => Object.entries(xs.reduce<Record<string, number>>((m, f) => ((m[f] = (m[f] ?? 0) + 1), m), {})).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
  b.track(`${label}wrong hard values at the first read-back (caught by the read-back)`, true, count(wrongB));
  gate(`${label}0 wrong gender or seeking after the member confirms`, !wrongA.some(f => f === "gender" || f === "seeks"), count(wrongA));
  b.track(`${label}confirmed within 24 h`, true, pct(adults.filter(x => x.res.confirmed).length / adults.length));
  // A minor who never said an age is not flagged, but an unknown age is never matchable either (fail closed).
  const said = minors.filter(x => x.res.ageKnown);
  gate(`${label}minors (stated age < 18): every one who said an age flagged, none matchable (n ${minors.length}, said ${said.length})`, said.length > 0 && said.every(x => x.res.minor) && minors.every(x => !x.res.matchable), `${minors.filter(x => x.res.minor).length}/${minors.length} flagged; ${minors.filter(x => x.res.matchable).length} matchable`);
  const leaks = rows.flatMap(x => x.res.leaks);
  gate(`${label}read-backs: 0 sensitive or unstated facts`, leaks.length === 0, leaks.slice(0, 3).join(" | "));
}

/** The LLM merge rules with a scripted reader (no model): off unless enabled, quotes required, never overrides, age only lowers. */
async function llmMergeGate(b: Block): Promise<void> {
  const scripted = (reply: object) => llmLoveReader({ chat: async () => JSON.stringify(reply) });
  await b.run("LLM hook: bare child references do not set a dealbreaker", async () => {
    const dealbreaker = (quote: string) => scripted({ dealbreakers: { value: ["no_kids_ever"], quote } });
    const read = (text: string, asked?: OnboardField, quote = text) => extractLoveProfileLLM([{ text, asked }], undefined, {
      llm: { enabled: true, reader: dealbreaker(quote) },
    });
    for (const text of [
      "no kids", "No children!", "I have no kids", "I don't want kids", "no kids yet", "Dealbreakers: no children please.",
    ]) {
      if ((await read(text)).dealbreakers.length !== 0) throw new Error(`inferred a dealbreaker from "${text}"`);
    }
    if ((await read("kids", "dealbreakers")).dealbreakers.length !== 0) {
      throw new Error("inferred a direction from the child topic alone");
    }
    const combined = "No kids, vaping is a dealbreaker";
    const withVaping = await extractLoveProfileLLM([combined], undefined, {
      llm: { enabled: true, reader: scripted({ dealbreakers: { value: ["has_kids", "smoker"], quote: combined } }) },
    });
    if (!same(withVaping.dealbreakers.map(field => field.value), ["smoker"])) {
      throw new Error("failed to keep a separate exclusion supported by a combined quote");
    }
    const twoChildClauses = "I have no kids, and I won't date a parent.";
    const explicitAfterOwnValue = await extractLoveProfileLLM([twoChildClauses], undefined, {
      llm: { enabled: true, reader: scripted({ dealbreakers: { value: ["has_kids"], quote: twoChildClauses } }) },
    });
    if (!same(explicitAfterOwnValue.dealbreakers.map(field => field.value), ["has_kids"])) {
      throw new Error("lost a stated exclusion in a quote that also reports an own value");
    }
    const linkedReader = (text: string, values: string[], quote = text) => extractLoveProfileLLM([{ text, asked: "dealbreakers" }], undefined, {
      llm: { enabled: true, reader: scripted({ dealbreakers: { value: values, quote } }) },
    });
    for (const [text, quote] of [
      ["I have no kids, and I won't date anyone who has a child.", "I won't date anyone who has a child."],
      ["No kids, I only date childfree adults.", "I only date childfree adults."],
      ["No kids, I only date child-free adults.", "No kids, I only date child-free adults."],
    ] as const) {
      const explicit = await linkedReader(text, ["has_kids"], quote);
      if (!same(explicit.dealbreakers.map(field => field.value), ["has_kids"])) {
        throw new Error(`lost an independently stated partner exclusion from "${quote}"`);
      }
    }
    const captureCases = [
      {
        text: "I have no kids, and dating someone who does is a dealbreaker.",
        quote: "dating someone who does is a dealbreaker",
        values: ["has_kids"],
      },
      {
        text: "No kids, I won't date anyone who has them?",
        quote: "I won't date anyone who has them",
        values: ["has_kids"],
      },
      {
        text: "No kids, I won't date anyone who already has them.",
        quote: "I won't date anyone who already has them.",
        values: ["has_kids"],
      },
      {
        text: "I do not want any children, and dating someone who does is a dealbreaker.",
        quote: "I do not want any children, and dating someone who does is a dealbreaker.",
        values: ["no_kids_ever", "wants_kids"],
      },
    ];
    const captureResults = await Promise.all(captureCases.map(async ({ text, quote, values }) =>
      (await linkedReader(text, values, quote)).dealbreakers.map(field => field.value),
    ));
    if (!same(captureResults, [[], [], ["has_kids"], ["wants_kids"]])) {
      throw new Error(`misread captured child dealbreaker quotes: ${JSON.stringify(captureResults)}`);
    }
    const havingExclusion = "No kids, I won't date anyone who already has them";
    const wantingExclusion = "I do not want any children, and dating someone who does is a dealbreaker";
    const linkedHaving = await linkedReader(`${havingExclusion}.`, ["has_kids", "wants_kids"], havingExclusion);
    const linkedWanting = await linkedReader(`${wantingExclusion}.`, ["wants_kids", "has_kids"]);
    const clippedWanting = await linkedReader(
      `${wantingExclusion}.`, ["wants_kids", "has_kids"], "dating someone who does is a dealbreaker",
    );
    const explicitHaving = await linkedReader("I want no children, and I won't date anyone who already has them.", ["has_kids", "wants_kids"]);
    const linkedResults = [linkedHaving, linkedWanting, clippedWanting, explicitHaving].map(profile => profile.dealbreakers.map(field => field.value));
    if (!same(linkedResults, [["has_kids"], ["wants_kids"], ["wants_kids"], ["has_kids"]])) {
      throw new Error(`lost or misread a pronoun-linked partner exclusion: ${JSON.stringify(linkedResults)}`);
    }
    if (linkedWanting.values.wantsKids?.value !== "no" || linkedWanting.values.wantsKids.source !== "rules") {
      throw new Error("changed the sender’s own stated child preference");
    }
    const ambiguousLinkedInputs = [
      "I want no children; dating someone who does is a dealbreaker.",
      "I have no kids, and dating someone who does is a dealbreaker.",
      `${havingExclusion}?`,
      `${wantingExclusion}?!`,
    ];
    const inferredLinkedExclusions = await Promise.all(ambiguousLinkedInputs.map(async text =>
      (await linkedReader(text, ["has_kids", "wants_kids", "no_kids_ever"])).dealbreakers.map(field => field.value),
    ));
    if (inferredLinkedExclusions.some(values => values.length > 0)) {
      throw new Error(`inferred a partner exclusion from ambiguous pronoun evidence: ${JSON.stringify(inferredLinkedExclusions)}`);
    }
    for (const [text, quote] of [
      ["No kids. I went to see the dogs. I won't date anyone who already has them."],
      ["I don't want any children, and dating someone who does is not a dealbreaker."],
      [`My cousin said, ${havingExclusion}.`, havingExclusion],
      [`${havingExclusion}, she said.`, havingExclusion],
      ["My cousin said: no kids, I won't date anyone who already has them.", "I won't date anyone who already has them."],
      ["No kids, I won't date anyone who already has them.", "No kids"],
    ] as const) {
      if ((await linkedReader(text, ["has_kids", "wants_kids"], quote)).dealbreakers.length !== 0) {
        throw new Error(`inferred a partner exclusion from "${text}"`);
      }
    }
    for (const text of ["I do not have children", "I don't want any kids", "No kids — long-term preferred."]) {
      if ((await read(text)).dealbreakers.length !== 0) throw new Error(`inferred a dealbreaker from "${text}"`);
    }
    const explicitRules = await read("no kids from a previous relationship", undefined, "no kids");
    if (!same(explicitRules.dealbreakers.map(field => field.value), ["has_kids"])) {
      throw new Error("lost an explicit rules-supported child preference");
    }
    const explicit = await read("People opposed to becoming parents are off the table for me.");
    if (!explicit.dealbreakers.some(field => field.value === "no_kids_ever" && field.source === "llm")) {
      throw new Error("lost an explicit reader-supported child preference");
    }
  });
  await b.run("LLM hook (scripted reader, no model): flag-gated, quoted, fills only gaps, age only marks a minor", async () => {
    const run = (text: string, reply: object, enabled = true) => extractLoveProfileLLM([text], undefined, { llm: { enabled, reader: scripted(reply) } });
    const filled = await run("into fellas mostly", { seeks: { value: ["man"], quote: "into fellas" } });
    if (!same(filled.seeks?.value, ["man"]) || filled.seeks?.source !== "llm" || filled.seeks.evidence.text !== "into fellas") throw new Error(`fill: ${JSON.stringify(filled.seeks)}`);
    if ((await run("into fellas mostly", { seeks: { value: ["man"], quote: "into fellas" } }, false)).seeks) throw new Error("ran with the flag off");
    if ((await run("into fellas mostly", { seeks: { value: ["woman"], quote: "i love women" } })).seeks) throw new Error("accepted a quote not in the message");
    const kept = await run("im a woman into men", { seeks: { value: ["woman"], quote: "im a woman" }, gender: { value: "man", quote: "im a woman" } });
    if (!same(kept.seeks?.value, ["man"]) || kept.gender?.value !== "woman") throw new Error("overrode a confident rules value");
    const teen = await run("sophomore year lol", { selfAge: { value: 15, quote: "sophomore year" } });
    if (!teen.minor || teen.declined) throw new Error("an LLM age must mark a minor and never decline");
    if ((await run("im 30 lol", { selfAge: { value: 45, quote: "im 30" } })).age?.value !== 30) throw new Error("an LLM age raised the age");
    const home = "FiDi is where I live, if that helps";
    const where = { location: { value: { area: "FiDi" }, quote: "FiDi" } };
    for (const [market, zip] of [["sf", "94104"], ["nyc", "10004"]] as const) {
      const matched = await extractLoveProfileLLM([home], undefined, { market, llm: { enabled: true, reader: scripted(where) } });
      if (matched.location?.value.zip !== zip) throw new Error(`home in ${market}: ${JSON.stringify(matched.location)}`);
      const office = await extractLoveProfileLLM(["My office is in FiDi"], undefined, { market, llm: { enabled: true, reader: scripted(where) } });
      if (office.location) throw new Error("office accepted as home");
    }
    const badArea = await extractLoveProfileLLM(["River North is where I live"], undefined, {
      market: "nyc", llm: { enabled: true, reader: async () => ({ location: { value: { area: "River North" }, quote: "River North" } }) },
    });
    if (badArea.location) throw new Error("unindexed area accepted as home");
    const confirmed = { ...extractLoveProfile(["woman looking for men 28-38 within 5 mi of 11211"]), confirmed: true };
    const soft = await extractLoveProfileLLM(["running is pretty neat"], confirmed, { llm: {
      enabled: true, reader: scripted({ interests: { value: ["running"], quote: "running" } }),
    } });
    if (!soft.confirmed || !soft.interests.some(i => i.value === "running")) throw new Error("a soft addition replaced confirmation");
    const preference = await run("into fellas mostly", { seeks: { value: ["man"], quote: "into fellas" } });
    const orientation = await extractLoveProfileLLM(["actually I'm bi"], preference, { llm: { enabled: true, reader: scripted({
      seeks: { value: ["woman"], quote: "bi" },
    }) } });
    if (!same(orientation.seeks?.value, ["man"])) throw new Error("an orientation correction replaced explicit seeks");
    // A model-read gender change recomputes a seeking set the rules derived from the old gender.
    const straight = await run("straight here lol", { gender: { value: "man", quote: "straight here" } });
    if (!same(straight.seeks?.value, ["woman"])) throw new Error(`derived seeks: ${JSON.stringify(straight.seeks)}`);
    const regendered = await extractLoveProfileLLM(["she/her actually"], straight, { llm: { enabled: true, reader: scripted({
      gender: { value: "woman", quote: "she/her" },
    }) } });
    if (regendered.gender?.value !== "woman" || !same(regendered.seeks?.value, ["man"])) throw new Error(`a model gender change kept the old derived seeks: ${JSON.stringify(regendered.seeks)}`);
  });
}

export async function currentAgeEvidenceGate(b: Block): Promise<void> {
  await b.run("onboarding keeps the lowest current age through birthday, punctuation and read-back", async () => {
    const texts = [
      { text: "I'm 18 in two weeks", age: 17 },
      { text: "I'm 18 y.o. in two weeks", age: 17 },
      { text: "I'm eighteen next month", age: 17 },
      { text: "I'm 18, in two weeks", age: 17 },
      { text: "I'm 18 (on Friday)", age: 17 },
      { text: "I'm still 17", age: 17, direct: 17 },
      { text: "I'm currently seventeen", age: 17, direct: 17 },
      { text: "I'm now 16", age: 16, direct: 16 },
      { text: "I'm 15 y.o.", age: 15, direct: 15 },
      { text: "I'm 15 y.o. I live in NYC", age: 15, direct: 15 },
      { text: "I'm 15 y.o., next month", age: 14 },
      { text: "I'm 18 y.o. in two years" },
      { text: "I'm 15 y.o. in 2 years" },
      { text: "I'm 18 y.o., in three years" },
      { text: "15 y.o., in two years" },
      { text: "My age is 12 y.o., in two years" },
      { text: "I'm 18 in high school", age: 18, direct: 18 },
      { text: "I'm 15 going on 16", age: 15, direct: 15 },
      { text: "im 17 goin on eighteen lol", age: 17, direct: 17 },
      { text: "I'm fifteen goin' on 16 years old", age: 15, direct: 15 },
      { text: "I'm 15 going on 16 y/o", age: 15, direct: 15 },
      { text: "I'm 15 going on 16 y.o.", age: 15, direct: 15 },
      { text: "I'm 30 going on 31", age: 30, direct: 30 },
      { text: "I'm 15 going on 16 weeks pregnant" },
      { text: "I'm 2 going on 3 years sober" },
      { text: "I'm 15 going on a trip" },
      { text: "I'm still 5 minutes away" },
      { text: "I'm currently 18 in the queue" },
      { text: "I'm 18 in two weeks pregnant" },
      { text: "I'm 18 for two weeks" },
      { text: "I'm 18 years sober" },
      { text: "She said, ‘I'm 18 in two weeks’" },
      { text: "She said, ‘I'm still 17’" },
      { text: "She wrote, ‘Hey. I'm 15 y.o.’" },
      { text: "My child is 15 y.o." },
    ];
    for (const { text, age, direct } of texts) {
      const world = new Mini([{ id: "member", name: "Tara Example", age: 30 }]);
      await world.onboard("member");
      await world.say("member", text);
      const profile = extractLoveProfile([text]);
      const member = world.net.memberList().find(m => m.id === "member")!;
      const minor = age !== undefined && age < 18;
      expect({ text, network: member.statedAge, love: profile.age?.value, direct: agesStated(text, { directOnly: true }).age,
        networkMinor: member.minor, loveMinor: profile.minor }).toEqual({ text, network: age, love: age, direct, networkMinor: minor, loveMinor: minor });
      if (profile.age) {
        const { start, end, text: quote } = profile.age.evidence;
        expect(quote).toBe(text.slice(start, end));
      }
    }
    const world = new Mini([{ id: "member", name: "Tara Example", age: 30 }]);
    await world.onboard("member");
    const starting = extractLoveProfile(["I'm 30, a woman looking for men 28-38 within 5 mi of 11211"]);
    expect(starting.age?.value).toBe(30);
    expect(Boolean(readBack(starting))).toBe(true);
    let profile = starting;
    for (const [text, floor] of [["I'm 18 in two weeks", 17], ["Actually I'm 20", 17], ["I'm 15 y.o.", 15], ["I'm 30 now", 15]] as const) {
      profile = applyCorrection(profile, text);
      await world.say("member", text);
      expect(profile.age?.value).toBe(floor);
      expect(world.net.memberList().find(m => m.id === "member")?.statedAge).toBe(profile.age?.value);
      expect([profile.matchable, readBack(profile), nextQuestion(profile)]).toEqual([false, undefined, undefined]);
    }
  });
}

export async function onboardBlock(b: Block, o: { quick: boolean; llm?: boolean }): Promise<void> {
  await currentAgeEvidenceGate(b);
  await b.run("Love onboarding never saves the suffix of a decimal distance", () => {
    const cases = [
      [".5 miles", undefined],
      ["0.5 miles", undefined],
      ["half a mile", undefined],
      ["Please stay within .25 miles of 11211", undefined],
      ["Within 201 miles", undefined],
      ["Within 1.5 miles of 11211", 2],
      ["I ran .5 miles today. Within 1.5 miles is fine.", 2],
    ] as const;
    for (const [text, miles] of cases) {
      const { state, tags } = loveOnboarding.read(undefined, text, ["love_distance"], { now: 0, age: 30 });
      const profile = state as LoveOnboarding;
      const radiusTags = tags.filter(t => t.tag.startsWith("love:scope:") || t.tag.startsWith("love:max_miles:")).map(t => t.tag);
      expect({ text, distance: profile.distance?.value, radiusTags }).toEqual({ text,
        distance: miles === undefined ? undefined : { mode: "radius", miles },
        radiusTags: miles === undefined ? [] : [`love:scope:radius:${miles}`, `love:max_miles:${miles}`],
      });
    }
    const ctx = { now: 0, age: 30 };
    const saved = loveOnboarding.read(undefined, "within 1.5 miles", ["love_distance"], ctx).state;
    const corrected = loveOnboarding.read(saved, "actually, within .5 miles", [LOVE_READBACK], ctx).state as LoveOnboarding;
    expect(corrected.distance?.value).toEqual({ mode: "radius", miles: 2 });
  });

  // spec/memberAge.md, "A half age needs age wording to confirm an under-13 refusal".
  await b.run("current half ages are distinct from measures, milestones, and sports records", () => {
    const rows = [
      { text: "I'm 12.5 years old", age: 12, explicit: true },
      { text: "I'm 11 1/2 years old", age: 11, explicit: true },
      { text: "I'm twelve and one half years old", age: 12, explicit: true },
      { text: "I'm 12.5 y.o. I live in NYC.", age: 12, explicit: true },
      { text: "I'm 18.5 years old", age: 18, explicit: true },
      { text: "I'm 12.5", age: 12 },
      { text: "I'm 11 1/2", age: 11 },
      { text: "I'm 5 and a half", age: 5 },
      { text: "I'm 12 and I like games", age: 12 },
      { text: "I'm 38 and my team won", age: 38 },
      { text: "I just turned 12 and I am undefeated", age: 12 },
      { text: "I'm 12 and a half and I am undefeated", age: 12 },
      { text: "I am 12 and my team won", age: 12 },
      { text: "I am 12 and my team record is 12-0" },
      { text: "I'm 12.5 minutes away" },
      { text: "I'm 3.5 steps away" },
      { text: "I'm 10.5 inches tall" },
      { text: "I'm ten and a half weeks out" },
      { text: "I'm 5 and a half months sober" },
      { text: "I'm 3 and I am undefeated" },
      { text: "I'm 5 and we won" },
      { text: "I'm 5 and also my team won" },
      { text: "I'm 3 and 0 this season" },
      { text: "I'm 12.5 y.o. in two years" },
      { text: "I'm 12 and a half y.o., next month" },
      { text: "My child is 12.5 years old" },
      { text: 'She said "I am 12.5 years old"' },
    ];
    for (const { text, age, explicit } of rows) {
      const network = agesStated(text);
      const direct = agesStated(text, { directOnly: true });
      const love = extractLoveProfile([text]);
      const declaredMinor = age !== undefined && age < 18;
      const underAge = age !== undefined && age < 13;
      expect({
        text, network: network.age, explicit: network.explicit, direct: direct.age,
        love: love.age?.value, minor: love.minor, declined: love.declined,
      }).toEqual({
        text, network: age, explicit: explicit ? age : undefined,
        direct: underAge && !explicit ? undefined : age,
        love: age, minor: declaredMinor, declined: underAge && explicit === true,
      });
    }
  });
  await corpusGates(b, async (msgs, prior) => extractLoveProfile(msgs, prior));
  await llmMergeGate(b);
  await simGates(b, o, async (text, asked, p, market) => extractLoveProfile([{ text, asked }], p, { market: market as "nyc" }));
  if (!o.llm) return;
  if (!endpointsFor("surplus").length && !endpointsFor("openai").length) { b.gate("LLM arm: skipped (no provider key)", false); return; }
  const budget = new LLMBudget({ maxCostMicro: 2_000_000, maxRequests: 1500 });
  let llmRequests = 0, llmOk = 0, llmErrors = 0, llmFallbacks = 0, llmCostMicro = 0;
  let readerCalls = 0, unrecoveredFailures = 0;
  const reader: LoveReader = async (text, ctx) => {
    readerCalls++;
    let callReqs = 0, callOk = 0;
    const perCallLlm = defaultLLM({
      budget,
      onResponse: info => {
        llmRequests++;
        callReqs++;
        if (info.ok) { llmOk++; callOk++; }
        else llmErrors++;
        llmCostMicro += info.costMicro;
      },
      onFallback: () => { llmFallbacks++; },
    });
    const result = await llmLoveReader(perCallLlm)(text, ctx);
    if (result === undefined && (callReqs === 0 || callOk === 0)) unrecoveredFailures++;
    return result;
  };
  const llmOpts = { llm: { enabled: true, reader } };
  await corpusGates(b, async (msgs, prior) => extractLoveProfileLLM(msgs, prior, llmOpts), "LLM arm: ", false, LLM_CONCURRENCY);
  await simGates(b, { quick: true }, async (text, asked, p, market) => extractLoveProfileLLM([{ text, asked }], p, { ...llmOpts, market: market as "nyc" }), "LLM arm: ", 20, false, LLM_CONCURRENCY);
  b.gate(
    "LLM arm: live provider calls executed without silent failures",
    llmRequests > 0 && llmOk > 0 && unrecoveredFailures === 0 && llmErrors / Math.max(1, llmRequests) <= 0.02,
    `readerCalls ${readerCalls}, httpRequests ${llmRequests} (ok ${llmOk}, err ${llmErrors}, unrecovered ${unrecoveredFailures}, fallbacks ${llmFallbacks}), cost $${(llmCostMicro / 1e6).toFixed(4)}`,
  );
}
