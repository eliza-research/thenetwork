import { clampSms, parseReply } from "@thenetwork/core";
import {
  confirmationAfterAnswer, countAfterPrompt, initial, nextQuestionReason, readbackAffirmed, readbackReason, loveHomeZipNeedsClarification, step,
} from "../../../../core/src/generated/loveOnboarding.ts";
import type { Gender } from "./profile.ts";
import { LOVE_ASK_QUESTIONS } from "./copy.ts";
import {
  coarsePlace, extractLoveProfile, finalize, HARD_FIELDS, hasField, MAX_ASKS_PER_QUESTION, normText, seeksAnswerOf, transStatusOf, type Dealbreaker, type LoveActivity, type ExtractOptions, type OnboardField, type LoveOnboarding,
} from "./extract.ts";
export { MAX_ASKS_PER_QUESTION, readbackReason as LOVE_READBACK };

const PLURAL: Record<Gender, string> = Object.freeze({ woman: "women", man: "men", nonbinary: "nonbinary people" });
const DB_PHRASE: Record<Dealbreaker, string> = Object.freeze({
  smoker: "smoking", heavy_drinker: "heavy drinking", has_kids: "people with kids", wants_kids: "people who want kids", no_kids_ever: "people who don't want kids",
  religious: "very religious people", nonreligious: "people without faith", right_politics: "right-wing politics", left_politics: "left-wing politics",
});
const ACT_PHRASE: Record<LoveActivity, string> = Object.freeze({
  coffee: "coffee", drinks: "drinks", dinner: "dinner", walk: "a walk", museum: "museums", live_music: "live music", comedy: "comedy", climbing: "climbing", hike: "a hike", cooking_class: "a cooking class",
});
const INTEREST_PHRASE: Record<string, string> = Object.freeze({ rock_music: "rock", electronic_music: "electronic music", live_music: "live music", board_games: "board games", climate_tech: "climate tech", ai: "AI", books: "books", film: "movies" });
const MARKET_NAME: Record<string, string> = Object.freeze({ nyc: "NYC", sf: "SF", la: "LA", chicago: "Chicago", miami: "Miami" });
const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const ownLookup = (table: Record<string, string>, key: unknown): string | undefined =>
  typeof key === "string" && Object.hasOwn(table, key) ? table[key] : undefined;
const askCountOf = (p: LoveOnboarding, reason: string): number => {
  const counts = p.askCounts;
  if (!counts || typeof counts !== "object" || !Object.hasOwn(counts, reason)) return 0;
  const raw = counts[reason];
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
};

export interface ReadBackFact { field: OnboardField; text: string }
export const READBACK_FIELDS: readonly OnboardField[] = Object.freeze(["gender", "seeks", "ageRange", "distance", "location", "goal", "dealbreakers", "interests", "activities"]);
const MIN_CONF = 0.6;

export function readBackFacts(p: LoveOnboarding): ReadBackFact[] {
  const out: ReadBackFact[] = [];
  if (p.minor || p.declined) return out;
  const ok = (f?: { confidence: number }) => !!f && typeof f.confidence === "number" && Number.isFinite(f.confidence) && f.confidence >= MIN_CONF;
  if (ok(p.gender) && ownLookup(PLURAL, p.gender!.value) !== undefined) {
    out.push({ field: "gender", text: p.gender!.value === "nonbinary" ? "you're nonbinary" : `you're a ${p.gender!.value}` });
  }
  const seeks = seeksAnswerOf(p);
  if (ok(p.seeks) && Array.isArray(seeks)) {
    const uniqSeeks = [...new Set(seeks.filter((g): g is Gender => ownLookup(PLURAL, g) !== undefined))];
    if (uniqSeeks.length > 0) {
      const who = uniqSeeks.length === 3 ? "people of any gender" : list(uniqSeeks.map(g => PLURAL[g]));
      out.push({ field: "seeks", text: `looking for ${who}` });
    }
  }
  if (ok(p.ageRange) && Array.isArray(p.ageRange!.value) && p.ageRange!.value.length === 2) {
    const [lo, hi] = p.ageRange!.value;
    if (typeof lo === "number" && typeof hi === "number" && Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi) {
      out.push({ field: "ageRange", text: hi >= 99 ? `${lo}+` : lo <= 18 ? `up to ${hi}` : `${lo}-${hi}` });
    }
  }
  const loc = ok(p.location) && p.location!.value.known ? (p.location!.value.area ?? p.location!.value.zip) : undefined;
  if (ok(p.distance)) {
    const d = p.distance!.value;
    if (d.mode === "radius") {
      if (typeof d.miles === "number" && Number.isFinite(d.miles) && d.miles > 0) {
        out.push({ field: "distance", text: `within ${d.miles} mi` });
      }
    } else if (d.mode === "city") {
      out.push({ field: "distance", text: "anywhere in the city" });
    } else if (Array.isArray(d.markets)) {
      const markets = [...new Set((d.markets as readonly unknown[]).filter((m): m is string => typeof m === "string" && m.trim().length > 0))];
      if (markets.length > 0) {
        const milesSuffix = typeof d.miles === "number" && Number.isFinite(d.miles) && d.miles > 0 ? ` within ${d.miles} mi` : "";
        out.push({ field: "distance", text: `dating in ${list(markets.map(m => ownLookup(MARKET_NAME, m) ?? m))}${milesSuffix}` });
      }
    }
  }
  if (loc) out.push({ field: "location", text: p.distance?.value.mode === "radius" ? `of ${loc}` : `near ${loc}` });
  const okInterests = (Array.isArray(p.interests) ? p.interests : []).filter(ok);
  const interestLikes = okInterests
    .map(i => (typeof i.value === "string" && i.value.trim().length > 0 ? (ownLookup(INTEREST_PHRASE, i.value) ?? i.value.replace(/_/g, " ")) : undefined))
    .filter((x): x is string => x !== undefined);
  const activityLikes = (Array.isArray(p.activities) ? p.activities : [])
    .filter(ok)
    .map(a => ownLookup(ACT_PHRASE, a.value))
    .filter((x): x is string => x !== undefined);
  const uniq = [...new Set([...interestLikes, ...activityLikes])].slice(0, 4);
  if (uniq.length) out.push({ field: interestLikes.length ? "interests" : "activities", text: `into ${list(uniq)}` });
  if (ok(p.goal)) out.push({ field: "goal", text: p.goal!.value === "long_term" ? "something long-term" : p.goal!.value === "casual" ? "something casual" : "seeing where it goes" });
  const dbs = (Array.isArray(p.dealbreakers) ? p.dealbreakers : [])
    .filter(ok)
    .map(d => ownLookup(DB_PHRASE, d.value))
    .filter((x): x is string => x !== undefined);
  const uniqDbs = [...new Set(dbs)];
  if (uniqDbs.length) out.push({ field: "dealbreakers", text: `dealbreakers: ${list(uniqDbs)}` });
  return out;
}

export function readBack(p: LoveOnboarding): string | undefined {
  const f = readBackFacts(p);
  if (!f.length) return undefined;
  const get = (k: OnboardField) => f.find(x => x.field === k)?.text;
  const who = [get("gender"), get("seeks"), get("ageRange")].filter(Boolean).join(" ");
  const where = [get("distance"), get("location")].filter(Boolean).join(" ");
  const into = f.find(x => x.field === "interests" || x.field === "activities")?.text;
  const goal = get("goal");
  const head = [who, where].filter(Boolean).join(" ");
  const mid = [into, goal ? (head || into ? `looking for ${goal}` : `you want ${goal}`) : undefined].filter(Boolean).join(", ");
  const parts = [[head, mid].filter(Boolean).join(", "), get("dealbreakers")].filter(Boolean);
  const full = `so: ${parts.join("; ")}. right?`;
  const compact = `so: ${[who, where].filter(Boolean).join(" ") || parts[0]}. right?`;
  return clampSms(full, compact);
}

export function applyCorrection(p: LoveOnboarding, text: string, o: ExtractOptions = {}): LoveOnboarding {
  const safeText = typeof text === "string" ? text : "";
  const next = extractLoveProfile([{ text: safeText, asked: o.asked }], p, o);
  const changed = JSON.stringify(view(next)) !== JSON.stringify(view(p));
  const reply = parseReply(safeText);
  const affirmed = readbackAffirmed(reply.answer === "yes", reply.answer === "no",
    reply.constraints.length > 0 || readbackQualified(safeText, p.age?.value), BARE_AFFIRMATION.test(safeText));
  return finalize({ ...next, ...(changed ? { askCounts: { ...next.askCounts, love_readback: 0 } } : {}), confirmed: confirmationAfterAnswer(changed, affirmed, next.minor || next.declined) });
}
const BARE_AFFIRMATION = /^\s*(?:(?:yes|yeah|yep|yup|ya|ye)[,!\s]+)?(?:right|correct|exactly|that['’]?s (?:it|right)|you got it|perfect|spot on|nailed it|looks? (?:good|right)|sounds? (?:good|right)|pretty much|mostly|basically|yup|yep|ya|ye|bet|indeed|certainly|absolutely|of course|s[ií]|claro|vale|dale|perfecto|100%?|👍)[.!\s]*$/i;
const BENIGN_READBACK_NEGATION = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|question))\b/g;
const READBACK_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|almost|nearly|close|more or less|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on|both|a mix|my age)\b/;
function readbackQualified(raw: string, priorAge?: number): boolean {
  const t = normText(raw);
  if (READBACK_QUALIFIER.test(t) || coarsePlace(t)) return true;
  let stripped = t.replace(BENIGN_READBACK_NEGATION, " ").replace(/\b100%(?=\s|$|[.!?,])/g, " ").replace(/^\s*100(?=\s*[.!]*$)/, " ");
  if (priorAge !== undefined && priorAge >= 18) {
    stripped = stripped.replace(/\b(?:i'?m|im|i am)\s+(\d{2})(?:\s*(?:y(?:ears?|rs?)?[\s-]*old|y\/?o))?(?=\s*(?:$|[,.!]))/g, (m, digits) =>
      Number(digits) === priorAge ? " " : m
    );
  }
  return /\b(?:not|no|neither|nor|without)\b|\d/.test(stripped);
}
const view = (p: LoveOnboarding) => ({
  g: p.gender?.value, o: p.orientation?.value, id: p.identity?.value, s: p.seeks?.value, t: p.transOpenness?.value, st: p.shownTo?.value, a: p.ageRange?.value, d: p.distance?.value,
  l: p.location?.value, goal: p.goal?.value, db: (Array.isArray(p.dealbreakers) ? p.dealbreakers : []).map(d => d.value).sort(), ndb: !!p.noDealbreakers,
  i: (Array.isArray(p.interests) ? p.interests : []).map(x => x.value).sort(), ac: (Array.isArray(p.activities) ? p.activities : []).map(x => x.value).sort(), f: (Array.isArray(p.free) ? p.free : []).map(x => x.value).sort(),
  age: p.age?.value, minor: p.minor, declined: p.declined, v: p.values && typeof p.values === "object" ? Object.fromEntries(Object.entries(p.values).map(([k, x]) => [k, x?.value])) : {},
});

const rawLoveOnboardQuestions: Record<string, { readonly field: OnboardField; readonly text: string }> = {
  love_age: Object.freeze({ field: "age", text: "First, how old are you?" }),
  love_orientation: Object.freeze({ field: "orientation", text: LOVE_ASK_QUESTIONS.love_orientation! }),
  love_seeks: Object.freeze({ field: "seeks", text: "Who are you hoping to meet: women, men, nonbinary people, or a mix? Name them so I get it right." }),
  love_seeks_genders: Object.freeze({ field: "seeks", text: "Which genders are you open to dating: women, men, nonbinary people? You can name more than one." }),
  love_gender: Object.freeze({ field: "gender", text: "And how do you describe yourself: a woman, a man, nonbinary, or something else?" }),
  love_age_range: Object.freeze({ field: "ageRange", text: LOVE_ASK_QUESTIONS.love_age_range! }),
  love_distance: Object.freeze({ field: "distance", text: LOVE_ASK_QUESTIONS.love_distance! }),
  love_location: Object.freeze({ field: "location", text: LOVE_ASK_QUESTIONS.love_location! }),
  love_zip: Object.freeze({ field: "location", text: LOVE_ASK_QUESTIONS.love_zip! }),
  love_trans_openness: Object.freeze({ field: "transOpenness", text: "Quick preference check so I only suggest good fits: some members share that they are trans. Are you open to dating trans people? You can reply yes, no, or skip (skipping counts as no)." }),
  love_shown_to: Object.freeze({ field: "shownTo", text: "Do you also want to be shown to people who are looking for women, for men, both, or neither?" }),
  love_basics: Object.freeze({ field: "dealbreakers", text: LOVE_ASK_QUESTIONS.love_basics! }),
  love_goal: Object.freeze({ field: "goal", text: "And what are you looking for right now: something casual, something long-term, or not sure yet?" }),
  love_interests: Object.freeze({ field: "interests", text: "What are you into? A few things you love doing is plenty." }),
  love_activities: Object.freeze({ field: "activities", text: "What's your idea of a good first date: coffee, drinks, dinner, a walk, a show?" }),
  love_free: Object.freeze({ field: "free", text: "Which evenings or weekend times are usually free for you?" }),
};
export const LOVE_ONBOARD_QUESTIONS: Readonly<Record<string, { readonly field: OnboardField; readonly text: string }>> = Object.freeze(rawLoveOnboardQuestions);

const TRANS_QUESTION_FOR_TRANS_MEMBER = "Are you open to dating other trans people, or only trans people? Or skip: if you skip, I only suggest people who are not trans.";
function questionText(p: LoveOnboarding, reason: string): string {
  if (reason === "love_trans_openness" && transStatusOf(p.identity?.value) === "yes") return TRANS_QUESTION_FOR_TRANS_MEMBER;
  return Object.hasOwn(LOVE_ONBOARD_QUESTIONS, reason) ? LOVE_ONBOARD_QUESTIONS[reason]!.text : "";
}

function questionFacts(p: LoveOnboarding) {
  return {
    ageMissing: !hasField(p, "age"), genderMissing: !hasField(p, "gender"), seeksMissing: !hasField(p, "seeks"), orientationStated: !!p.orientation,
    ageRangeMissing: !hasField(p, "ageRange"), distanceMissing: !hasField(p, "distance"),
    locationMissing: !hasField(p, "location"), unknownZip: loveHomeZipNeedsClarification(!!p.location, p.location?.value.known ?? false),
    transOpennessMissing: !hasField(p, "transOpenness"), shownToMissing: p.gender?.value === "nonbinary" && !hasField(p, "shownTo"),
    dealbreakersMissing: !hasField(p, "dealbreakers"), goalMissing: !hasField(p, "goal"),
    interestsMissing: !hasField(p, "interests"), activitiesMissing: !hasField(p, "activities"), freeMissing: !hasField(p, "free"),
  };
}

function unavailableQuestions(p: LoveOnboarding, skip: readonly string[]) {
  const skipSet = new Set(Array.isArray(skip) ? skip.filter((s): s is string => typeof s === "string") : []);
  return Object.keys(LOVE_ONBOARD_QUESTIONS).filter(reason => skipSet.has(reason) || !(askCountOf(p, reason) < MAX_ASKS_PER_QUESTION));
}

export function nextQuestion(p: LoveOnboarding): { reason: string; field: OnboardField; text: string } | undefined {
  if (p.declined || p.minor) return undefined;
  const reason = nextQuestionReason(questionFacts(p), unavailableQuestions(p, []));
  return reason && Object.hasOwn(LOVE_ONBOARD_QUESTIONS, reason)
    ? { reason, field: LOVE_ONBOARD_QUESTIONS[reason]!.field, text: questionText(p, reason) }
    : undefined;
}

export function nextOnboardingPrompt(p: LoveOnboarding, skip: readonly string[] = []): { reason: string; text: string } | undefined {
  const restricted = p.minor || p.declined;
  const safeSkip = Array.isArray(skip) ? skip : [];
  let prompt = step(initial, {
    type: "routeProfile", restricted, hardComplete: hardComplete(p), confirmed: !!p.confirmed,
    skipped: safeSkip.includes(readbackReason), belowAskCap: askCountOf(p, readbackReason) < MAX_ASKS_PER_QUESTION,
  });
  if (prompt.phase === "ReadbackOffered") {
    const text = readBack(p);
    prompt = step(prompt, { type: "resolveReadback", textAvailable: !!text });
    if (prompt.phase === "ReadbackReady") return { reason: prompt.reason, text: text! };
  }
  if (prompt.phase !== "QuestionSearch") return undefined;
  prompt = step(prompt, { type: "chooseQuestion", facts: questionFacts(p), unavailable: unavailableQuestions(p, safeSkip) });
  return prompt.phase === "QuestionReady" ? { reason: prompt.reason, text: questionText(p, prompt.reason) } : undefined;
}

export function markAsked(p: LoveOnboarding, reason: string): LoveOnboarding {
  const nextCounts: Record<string, number> = {};
  if (p.askCounts && typeof p.askCounts === "object") {
    for (const [k, v] of Object.entries(p.askCounts)) {
      if (k !== "__proto__" && k !== "constructor" && k !== "prototype") nextCounts[k] = v;
    }
  }
  if (typeof reason === "string" && reason.length > 0 && reason !== "__proto__" && reason !== "constructor" && reason !== "prototype") {
    nextCounts[reason] = countAfterPrompt(askCountOf(p, reason));
  }
  return { ...p, askCounts: nextCounts };
}

export const hardComplete = (p: LoveOnboarding): boolean => HARD_FIELDS.every(f => hasField(p, f));
