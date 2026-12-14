import type { City, Facet, LLM, ChatMessage } from "@thenetwork/core";
import { precedingBirthdayAge } from "../../../../core/src/generated/memberAge.ts";
import { slopHomeSpellingAllowed, slopRadiusContextAllowed, slopRadiusMilesInBounds, slopSelfShorthandAllowed } from "../../../../core/src/generated/slopOnboarding.ts";
import { AGE_AND_CLAUSE, AGE_BIRTHDAY_AFTER_AGE, AGE_BIRTHDAY_END, AGE_CURRENT_ADVERB, AGE_DISTANT_BIRTHDAY_AFTER_AGE, AGE_LOOSE_TAIL, AGE_NUMBER_END, AGE_PART, AGE_STATED_BIRTHDAY, ARTICLE_AGE_END, CITY_IDS, NOT_DISTANT_BIRTHDAY, UNTRUSTED_NOTE, ageBeforeConjunction, agePartEvidenceOf, canBeMatched, canJoin, fenceUntrusted, maskPii, MIN_MEMBER_AGE, normalizeAgeInitialism, ownYouthCue, tryChatJson, unquotedOwnAgeEvidence } from "@thenetwork/core";
import { INTERESTS } from "../network/vocabulary.ts";
import type { Gender, Goal, Slot } from "./profile.ts";
import { SLOTS } from "./profile.ts";
import { isKnownZip, ZIPS } from "./zips.ts";

export const DEALBREAKER_IDS = ["smoker", "heavy_drinker", "has_kids", "wants_kids", "no_kids_ever", "religious", "nonreligious", "right_politics", "left_politics"] as const;
export type Dealbreaker = (typeof DEALBREAKER_IDS)[number];
export const DATE_ACTIVITY_IDS = ["coffee", "drinks", "dinner", "walk", "museum", "live_music", "comedy", "climbing", "hike", "cooking_class"] as const;
export type DateActivity = (typeof DATE_ACTIVITY_IDS)[number];
const GENDERS: readonly Gender[] = ["man", "nonbinary", "woman"];
export type Distance = { mode: "city" } | { mode: "radius"; miles: number } | { mode: "multi"; markets: City[]; miles?: number };
export interface Location { zip?: string; area?: string; known: boolean }

export interface Evidence { turn: number; start: number; end: number; text: string }
export interface Field<T> { value: T; confidence: number; evidence: Evidence; source: "rules" | "llm" }

export type OnboardField = "age" | "gender" | "seeks" | "orientation" | "ageRange" | "distance" | "location" | "transOpenness" | "shownTo" | "goal" | "dealbreakers" | "values" | "interests" | "activities" | "free";
export type TransAnswer = "open" | "not_open" | "only" | "declined";
export const HARD_FIELDS = ["gender", "seeks", "ageRange", "distance", "location"] as const;
export const MAX_ASKS_PER_QUESTION = 2;
export type HardField = (typeof HARD_FIELDS)[number];

export interface SlopOnboarding {
  turns: number;
  age?: Field<number>;
  minor: boolean;
  declined: boolean;
  gender?: Field<Gender>;
  identity?: Field<string>;
  orientation?: Field<string>;
  seeks?: Field<Gender[]>;
  transOpenness?: Field<TransAnswer>;
  shownTo?: Field<Gender[]>;
  ageRange?: Field<[number, number]>;
  distance?: Field<Distance>;
  location?: Field<Location>;
  goal?: Field<Goal>;
  values: {
    smoking?: Field<"never" | "sometimes" | "regular">; drinking?: Field<"never" | "social" | "regular">;
    hasKids?: Field<"yes" | "no">; wantsKids?: Field<"yes" | "no" | "open">; religionImportance?: Field<number>;
  };
  dealbreakers: Field<Dealbreaker>[];
  noDealbreakers?: Field<true>;
  interests: Field<string>[];
  activities: Field<DateActivity>[];
  typeWants?: Field<number[]>;
  typeSelf?: Field<number[]>;
  free: Field<Slot>[];
  confirmed: boolean;
  matchable: boolean;
  askCounts: Record<string, number>;
}

export interface ExtractOptions {
  asked?: OnboardField;
  market?: City;
}

export const emptyOnboarding = (): SlopOnboarding => ({ turns: 0, minor: false, declined: false, values: {}, dealbreakers: [], interests: [], activities: [], free: [], confirmed: false, matchable: false, askCounts: {} });

const EMOJI = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}\u{20E3}]/gu;
export function normText(s: string): string {
  const t = s.replace(EMOJI, m => " ".repeat(m.length)).replace(/[‘’ʼ`´]/g, "'").replace(/[“”]/g, "\"").replace(/[–—]/g, "-");
  let out = "";
  for (const c of t) { const l = c.toLowerCase(); out += l.length === c.length ? l : c; }
  return out;
}

interface Sentence { start: number; text: string }
function sentences(t: string, preserveLeadingDecimal = false): Sentence[] {
  // Keep radius tokens like ".5" intact so the numeric reader cannot match their integer suffix.
  const re = preserveLeadingDecimal ? /(?:[^.!?;\n]|\.(?=\d))+/g : /(?:[^.!?;\n]|(?<=\d)\.(?=\d))+/g;
  return Array.from(t.matchAll(re), m => ({ start: m.index, text: m[0] }));
}

const NEG = /\b(?:not|no|never|don'?t|dont|doesn'?t|isn'?t|aren'?t|won'?t|can'?t|cant|cannot|hate|hates|without|except|nor|zero|nah|nope|avoid)\b/;
function negated(s: string, at: number, words = 4): boolean {
  const before = s.slice(0, at).split(/,|\bbut\b|\bhowever\b|\bthough\b/).pop() ?? "";
  return NEG.test(before.trim().split(/\s+/).slice(-words).join(" "));
}

interface Cand<T> { value: T; start: number; end: number; conf: number }
const cand = <T>(value: T, s: Sentence, m: { index: number; 0: string }, conf: number, sub?: { at: number; len: number }): Cand<T> => {
  const at = sub ? sub.at : m.index;
  const len = sub ? sub.len : m[0].length;
  return { value, start: s.start + at, end: s.start + at + len, conf };
};
const GLOBAL_RX = new WeakMap<RegExp, RegExp>();
function* all(re: RegExp, s: string): Generator<RegExpExecArray> {
  let g = GLOBAL_RX.get(re);
  if (!g) {
    g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
    GLOBAL_RX.set(re, g);
  }
  for (const m of s.matchAll(g)) yield m as RegExpExecArray;
}

const NUM_WORDS: Record<string, number> = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
};
const NUM_WORD_RX = "(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)";
const SPANISH_NUM_WORDS: Record<string, number> = {
  diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15,
  dieciseis: 16, "dieciséis": 16, diecisiete: 17, dieciocho: 18, diecinueve: 19,
  veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
};
const SPANISH_NUM_WORD_RX = "(?:diez|once|doce|trece|catorce|quince|diecis[eé]is|diecisiete|dieciocho|diecinueve|veinte|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa)";
const SPANISH_MONTH_RX = "(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)";
function wordNum(w: string): number {
  const [a, b] = w.split(/[- ]/);
  return (NUM_WORDS[a!] ?? NaN) + (b ? NUM_WORDS[b] ?? NaN : 0);
}
function spanishAgeNum(w: string): number {
  return /^\d/.test(w) ? Number(w) : (SPANISH_NUM_WORDS[w] ?? NaN);
}

const ME = "(?:i'?m|im|i am|ima)";
const G_WOMAN = "woman|girl|gal|lady|female|chick|trans ?woman|trans ?girl|trans ?femme|mtf|mom|mother|mum";
const G_MAN = "man|guy|dude|male|boy|gentleman|bloke|trans ?man|trans ?guy|ftm|dad|father";
const G_NB = "non[- ]?binary|nonbinary|nonbinery|nb|enby|genderqueer|gender ?queer|agender|gender ?fluid|genderfluid|two[- ]spirit";
const ADJ_LITE = "straight|gay|bi|queer|trans|cis|single|lesbian|pan";

const NOT_NOW = /(?:\blike|\bas if|\bas though|\bpretend(?:ing)?|\bwhen|\bif|\bimagine|\bsays?|\bsaid|\bfeel(?:s|ing)? like|\bacts?|\bacting|\bthink|\bthought|\bsince|\bwas|\bback then)\s*$/;
/** What may follow a number for it to be the sender's age ("I'm 15", "I'm 27, woman"); never "15 minutes", "5'4". */
const BARE_YEARS = "y(?:ears?|rs?)\\b(?!\\s+(?:and|in|into|sober|clean|ago|of)\\b)";
const AGE_END = `(?=\\s*(?:$|[,!?:)\\/&]|but\\b|so\\b|lol\\b|lmao\\b|haha\\b|btw\\b|tho\\b|here\\b|turning\\b|go(?:ing|in'?)\\s+on\\s+(?:\\d{1,2}|${NUM_WORD_RX})\\b(?!\\s*(?:y(?:ears?|rs?)|months?|weeks?|days?)\\b(?![\\s-]+old))|actually\\b|tbh\\b|f\\b|m\\b|nb\\b|female\\b|male\\b|woman\\b|man\\b|guy\\b|girl\\b|gal\\b|dude\\b|looking\\b|lookin\\b|lf\\b|from\\b|in\\b(?!\\s+(?:the\\s+)?(?:queue|line)\\b)|living\\b|w\\/|with\\b|straight\\b|gay\\b|bi\\b|queer\\b|single\\b|trans\\b|nonbinary\\b|\\(|-(?!\\s*\\d)))`;
const YEARS_OLD = "(?:y(?:ears?|rs?)[\\s-]+old|y\\/?o|years of age)(?![a-z])";
const PART_CLAUSE_END = new RegExp(`^(?:(?=\\s*(?:$|[,!?:)]))|${AGE_AND_CLAUSE})`);
const NO_AGE_PART = `(?!${AGE_PART})`;
const LOOSE_END = `(?=\\s+(?:${AGE_LOOSE_TAIL}))`;
const SELF_CURRENT_AGE = `\\b${ME}\\s+${AGE_CURRENT_ADVERB}(?:(?:only|just|literally|barely|like|about)\\s+)?`;
const SELF_AGE = `(?:${SELF_CURRENT_AGE}|${AGE_STATED_BIRTHDAY})(\\d{1,2}${AGE_NUMBER_END}|${NUM_WORD_RX}\\b(?!-(?:one|two|three|four|five|six|seven|eight|nine)\\b))`;
const NOT_UPCOMING_AGE = `(?!${AGE_BIRTHDAY_AFTER_AGE}|${AGE_DISTANT_BIRTHDAY_AFTER_AGE})`;
const KIN_AFTER = /^\s*(?:son|daughter|kid|kids|boy|girl|child|dog|cat|nephew|niece|brother|sister|cousin|whisky|whiskey|scotch|car|laptop)/;
const readNumericPhrase = (value: string) => /^\d/.test(value) ? Number(value) : wordNum(value);
const LETTER_FIRST_AGE = /(?:^|[\s,(])(f|m)\s*\/?\s*(\d{2})(?![\d'])(?!\s*(?:mi|miles|km|min))/;
const AGE_RANGE_TAIL = /^\s*(?:-|to)\s*\d/;
const DIGIT_FIRST_AGE = /(?:^|[\s,(\/])(\d{2})\s*\/?\s*(?:f|m|nb|enby|w)(?![a-z0-9'])/;
const SEEK_BEFORE_SHORTHAND = /\b(?:seeking|look(?:ing|in'?)?\s+(?:for|4)|searching for|lf|into|interested in|attracted to|prefer|open to|meet(?:ing)?|want(?:ing)?|wanna (?:date|meet)|hoping (?:to meet|for)|down for)[\s,(]*(?:(?:an?|some(?:one|body)|(?:a )?person)\s+)*$/;

function selfLetterAge(text: string, match: RegExpExecArray): boolean {
  return slopSelfShorthandAllowed(
    SEEK_BEFORE_SHORTHAND.test(text.slice(0, match.index + 1)),
    AGE_RANGE_TAIL.test(text.slice(match.index + match[0].length)),
  );  
}
// Same seek phrases, but a gender word usually follows an article
// ("looking for a woman 29", "seeking a man 30"), and the gender-word
// match starts on the gender word itself, so the check looks at the text
// strictly before the match.
const SEEK_BEFORE_GENDER_WORD = /\b(?:seeking|look(?:ing|in'?)?\s+(?:for|4)|searching for|lf|into|interested in|attracted to|prefer|open to)(?:\s+(?:a|an))?[\s,(]*$/;

function selfGenderWordAge(text: string, match: RegExpExecArray): boolean {
  return slopSelfShorthandAllowed(
    SEEK_BEFORE_GENDER_WORD.test(text.slice(0, match.index)),
    AGE_RANGE_TAIL.test(text.slice(match.index + match[0].length)),
  );
}

const GENDER_WORD_AGE = new RegExp(`(?:\\b(?:${G_WOMAN}|${G_MAN}|${G_NB})|\\bhere|\\b[mwf]4[mwfa])\\s*[,\\/:-]?\\s*(\\d{2})(?![\\d'])(?!\\s*(?:-|to)\\s*\\d)(?!\\s*(?:mi\\b|miles|km|min|mins|minutes|blocks|hours|%|(?:y(?:ears?|rs?)|months?)\\b(?![\\s-]+old)))`);

const AGE_RULES: { rx: RegExp; age: (m: RegExpExecArray) => number; strict: boolean; reading?: "part" | "conjunction" }[] = [
  { rx: new RegExp(`${SELF_AGE}(?!')(${AGE_PART})`), age: m => readNumericPhrase(m[1] ?? ""), strict: true, reading: "part" },
  { rx: new RegExp(`${SELF_AGE}${NOT_UPCOMING_AGE}[\\s-]*${YEARS_OLD}`), age: m => readNumericPhrase(m[1] ?? ""), strict: true },
  { rx: new RegExp(`${SELF_AGE}${NO_AGE_PART}${NOT_UPCOMING_AGE}(?!')${AGE_AND_CLAUSE}`), age: m => readNumericPhrase(m[1] ?? ""), strict: true, reading: "conjunction" },
  { rx: new RegExp(`${SELF_AGE}${NO_AGE_PART}${NOT_UPCOMING_AGE}(?!'|\\s*(?:-|to)\\s*\\d)${AGE_END}`), age: m => readNumericPhrase(m[1] ?? ""), strict: true },
  { rx: new RegExp(`${SELF_AGE}${NO_AGE_PART}${NOT_UPCOMING_AGE}(?:${LOOSE_END}|(?=\\s*${BARE_YEARS}))`), age: m => {
    const age = readNumericPhrase(m[1] ?? "");
    return canJoin(age) ? age : NaN;
  }, strict: true },
  { rx: new RegExp(`^\\s*(?:(?:hi|hey|hello)[\\s,!]+)?(\\d{1,2})${NOT_UPCOMING_AGE}\\s*${YEARS_OLD}`), age: m => Number(m[1]), strict: true },
  { rx: new RegExp(`${SELF_CURRENT_AGE}an?\\s+(\\d{1,2}|${NUM_WORD_RX})${NOT_UPCOMING_AGE}[\\s-]*${YEARS_OLD}${ARTICLE_AGE_END}`), age: m => readNumericPhrase(m[1] ?? ""), strict: true },
  { rx: new RegExp(`(?:\\b(?:my age is|age\\s*[:=-]|age is)\\s*|(?:^|[,.(]\\s*)age\\s+)(\\d{1,2})\\b${NOT_UPCOMING_AGE}`), age: m => Number(m[1]), strict: true },
  { rx: new RegExp(`${SELF_CURRENT_AGE}(\\d{1,2}|${NUM_WORD_RX})\\b${AGE_BIRTHDAY_AFTER_AGE}${AGE_BIRTHDAY_END}`), age: m => precedingBirthdayAge(readNumericPhrase(m[1] ?? "")), strict: false },
  { rx: new RegExp(`\\b(?:${ME}\\s+)?(?:almost|nearly|turning|about to (?:be|turn))\\s+(\\d{1,2}|${NUM_WORD_RX})\\b${NOT_DISTANT_BIRTHDAY}(?!\\s*(?:minutes|mins?|hours|hrs|blocks|miles|mi\\b|km|percent|%|feet|ft|times))`), age: m => precedingBirthdayAge(readNumericPhrase(m[1] ?? "")), strict: false },
  { rx: new RegExp(`\\bi(?:(?:'ll| will) be| turn)\\s+(\\d{1,2}|${NUM_WORD_RX})\\b${NOT_DISTANT_BIRTHDAY}\\s+(?:in|on|next|this|soon)\\b`), age: m => precedingBirthdayAge(readNumericPhrase(m[1] ?? "")), strict: false },
  // Shorthand "27f", "27 m", "27/nb", "f27", "m 31": an age and a gender together.
  { rx: DIGIT_FIRST_AGE, age: m => Number(m[1]), strict: false },
  { rx: LETTER_FIRST_AGE, age: m => Number(m[2]), strict: false },
  // "straight guy here, 34", "woman, 29", "29, woman", "m4w 31".
  { rx: GENDER_WORD_AGE, age: m => Number(m[1]), strict: false },
  { rx: new RegExp(`^\\W*(\\d{2})\\s*[,\\/]\\s*(?:(?:${ADJ_LITE})\\s+)?(?:${G_WOMAN}|${G_MAN}|${G_NB})\\b`), age: m => Number(m[1]), strict: false },
  // Spanish self-age ("tengo 11 años", "tengo 68 años", "cumplo 18 en mayo").
  { rx: new RegExp(`\\btengo\\s+(\\d{1,2}|${SPANISH_NUM_WORD_RX})\\s*a[nñ]os?(?![a-z])`), age: m => spanishAgeNum(m[1] ?? ""), strict: true },
  { rx: new RegExp(`\\bcumplo\\s+(\\d{1,2}|${SPANISH_NUM_WORD_RX})\\b(?:\\s*a[nñ]os?)?(?:\\s+(?:en\\s+${SPANISH_MONTH_RX}|pronto|ma[nñ]ana|la\\s+pr[oó]xima|el\\s+pr[oó]ximo))?`), age: m => precedingBirthdayAge(spanishAgeNum(m[1] ?? "")), strict: false },
];
const MINOR_SIGNS: { rx: RegExp; age?: (m: RegExpExecArray) => number }[] = [
  { rx: new RegExp(`\\b${ME}\\s+(?:still\\s+)?(?:a minor|underage|under ?age|under 18|not 18 yet|not (?:an )?adult yet)\\b`) },
  { rx: new RegExp(`\\b${ME}\\s+(?:still\\s+)?(?:in|at)\\s+(?:high school|hs|middle school)\\b(?!\\s*(?:teacher|counselor|coach|principal|nurse|staff))`) },
  { rx: new RegExp(`\\b${ME}\\s+(?:a\\s+)?(?:high school|hs|middle school)\\s*(?:student|freshman|sophomore|junior|senior|er)\\b`) },
  { rx: new RegExp(`\\b${ME}\\s+(?:a\\s+)?(?:freshman|sophomore|junior|senior)\\s+(?:in|at)\\s+(?:high school|hs)\\b`) },
  { rx: /\b(?:hs|high school) (?:freshman|sophomore|junior|senior) here\b/ },
  { rx: new RegExp(`\\b${ME}\\s+in\\s+(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)\\s+grade\\b`), age: m => Number(m[1]) + 5 },
  { rx: /\bi go to (?:high|middle) school\b/ },
  { rx: /\bmy (?:mom|mum|dad|parents) (?:won'?t|wont|doesn'?t|don'?t) let me\b/ },
  { rx: /\bsoy\s+(?:un\s+|una\s+)?menor(?:\s+de\s+edad)?\b/ },
  { rx: /\bestoy\s+en\s+(?:la\s+)?(?:secundaria|preparatoria|prepa)\b/ },
];

function readAge(t: string): { age?: Cand<number>; strict?: boolean; minor?: Cand<true> } {
  const out: { age?: Cand<number>; strict?: boolean; minor?: Cand<true> } = {};
  for (const s of sentences(normalizeAgeInitialism(t))) {
    for (const r of AGE_RULES) for (const m of all(r.rx, s.text)) {
      if ((r.rx === LETTER_FIRST_AGE || r.rx === DIGIT_FIRST_AGE) && !selfLetterAge(s.text, m)) continue;
      if (r.rx === GENDER_WORD_AGE && !selfGenderWordAge(s.text, m)) continue;
      const lead = m[0].length - m[0].trimStart().length;
      const start = s.start + m.index;
      if (!unquotedOwnAgeEvidence(t, start + lead, start + m[0].length)
        || NOT_NOW.test(s.text.slice(Math.max(0, m.index - 24), m.index + lead))) continue;
      const after = s.text.slice(m.index + m[0].length);
      if (KIN_AFTER.test(after)) continue;
      const rawAge = r.age(m);
      const part = r.reading === "part" ? agePartEvidenceOf(rawAge, m[2]!, after, PART_CLAUSE_END.test(after),
        { reading: m[0], birthdaySetsProfileAge: true }) : undefined;
      if (part === "FractionalAgeUnknown") continue;
      const a = r.reading === "conjunction" ? ageBeforeConjunction(rawAge, m) : rawAge;
      if (!Number.isFinite(a) || a < 1 || a > 99 || (!r.strict && a < 10)) continue;
      const strict = r.strict && (r.reading === undefined || part === "FractionalAgeExplicit" || canJoin(a));
      if (!out.age || a < out.age.value || (a === out.age.value && strict && !out.strict)) {
        out.age = cand(a, s, m, strict ? 0.95 : 0.9, { at: m.index + lead, len: m[0].length - lead });
        out.strict = strict;
      }
    }
    for (const r of MINOR_SIGNS) for (const m of all(r.rx, s.text)) {
      const start = s.start + m.index;
      const end = start + m[0].length;
      if (!ownYouthCue(t, start, end)) continue;
      out.minor ??= cand(true as const, s, m, 0.9);
      const a = r.age && unquotedOwnAgeEvidence(t, start, end) ? r.age(m) : undefined;
      if (a !== undefined && a >= 10 && a < 18 && (!out.age || a < out.age.value)) { out.age = cand(a, s, m, 0.85); out.strict = false; }
    }
  }
  return out;
}

const SELF_G = `(${G_WOMAN}|${G_MAN}|${G_NB})`;
const ADJ = "(?:straight|gay|bi|bisexual|pan|pansexual|queer|lesbian|cis|cisgender|trans|transgender|single|tall|short|young|youngish|older|divorced|widowed|chill|nice|normal|regular|working|busy|shy|nerdy|sporty|outdoorsy|friendly|funny|cute|grown|black|white|asian|latina|latino|latinx|brown|jewish|\\d{2}(?:\\s*(?:yo|y\\/o|year old|yr old))?|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[- ]?\\w*|(?:20|30|40|50|60|70|80|90)\\s*something|happy|curious|fun|creative|kind|sweet|laid back|simple)";
const SELF_TAIL = "(?:and|or|but|nor|who|whos|who's|that|which|with|w|to|in|from|of|here|there|looking|lookin|seeking|searching|hoping|wanting|tryna|trying|interested|into|for|lf|iso|not|lol|lmao|haha|too|also|myself|btw|tbh|fwiw|ngl|honestly|i|i'm|im|i've|ive|based|living|at|on|near|originally|attracted|open|aged|named|so|just|really|now|currently|mostly|if|because|since|than|like|seeks|wants|likes|loves|dating|pls|please|thanks|rn|irl)";
const SELF_RULES: RegExp[] = [
  new RegExp(`\\b(?:${ME}|as)\\s+(?:a\\s+|an\\s+)?((?:${ADJ}[\\s,]+){0,3})${SELF_G}(?:\\s+(?:person|human))?\\b(?!\\s*(?:friend|'s)\\b)(?!'s)(?:(?<=\\b(?:fe)?male)|(?![\\s-]+(?!${SELF_TAIL}\\b)[a-z]))`),
  new RegExp(`^\\s*(?:(?:hi|hey|hello|yo|sup|ok|so|well|hiya)[\\s,!]+)?((?:${ADJ}[\\s,]+){0,3})${SELF_G}\\b(?=\\s*(?:$|[,\\/(-]|here\\b|lookin|looking|seeking|lf\\b|in\\b|from\\b|\\d|tryna|wanting|into\\b|who\\s+likes?|4|for\\b|,))(?!\\s*,\\s*(?:this|that|it|i\\b|i'm|what|so|ugh|wow|why|how|you|these|those|lol|seriously))`),
  new RegExp(`\\b((?:${ADJ}\\s+){0,2})${SELF_G}(?:\\s+(?:person|human))?\\s+here\\b`),
];
const SELF_ANSWER = new RegExp(`^\\s*(?:(?:i'?d say|just|probably|um|well)[\\s,]+)?(?:a|an)\\s+((?:${ADJ}[\\s,]+){0,3})${SELF_G}(?:\\s+(?:person|human))?\\b(?=\\s*(?:$|[,.!\\/(-]|lookin|looking|seeking|into\\b|who\\s+likes?|for\\b|and\\b))`);
const AFFIRMED_G = `(female|trans ?woman|trans ?girl|trans ?femme|mtf|male|trans ?man|trans ?guy|ftm|${G_NB})`;
const VOCATIVE_WORDS = "woman|girl|gal|lady|chick|mom|mother|mum|man|guy|dude|boy|gentleman|bloke|dad|father";
const VOCATIVE_G = `(${VOCATIVE_WORDS})`;
const AFFIRMED_SELF = new RegExp(`^\\s*(?:yes|yeah|yep|yup|ya|ye|right|correct|exactly)[,!\\s]+(?:a\\s+|an\\s+)?((?:${ADJ}[\\s,]+){0,3})${AFFIRMED_G}(?:\\s+(?:person|human))?\\b(?:\\s+(?:instead|please|thanks|thank you))?\\s*$`);
const AFFIRMED_VOCATIVE = new RegExp(`^\\s*(?:yes|yeah|yep|yup|ya|ye|right|correct|exactly)[,!\\s]+(?=(?:a\\s+|an\\s+|(?:${ADJ})[\\s,]|(?:${VOCATIVE_WORDS})(?:\\s+(?:person|human))?\\s+instead\\b))(?:a\\s+|an\\s+)?((?:${ADJ}[\\s,]+){0,3})${VOCATIVE_G}(?:\\s+(?:person|human))?\\b(?:\\s+(?:instead|please|thanks|thank you))?\\s*$`);
const WORD_WOMAN = new RegExp(`^(?:${G_WOMAN}|w|f|women|girls)$`);
const WORD_MAN = new RegExp(`^(?:${G_MAN}|m|men|guys)$`);
const WORD_NB = new RegExp(`^(?:${G_NB})$`);
const ORIENT_ALONE_RX = new RegExp(`\\b${ME}\\s+(?:(?:a|an(?=\\s+(?:openly|proudly|asexual)\\b))\\s+(?:openly\\s+|proudly\\s+)?|(?:openly\\s+|proudly\\s+)(?:(?:a|an(?=\\s+(?:openly|proudly|asexual)\\b))\\s+)?|pretty\\s+|very\\s+|mostly\\s+)?(straight|gay|lesbian|bisexual|bi|pansexual|pan|queer|ace|asexual)\\b(?![\\s-]*(?:friendly|bar|bars|club)\\b)|\\b(straight|gay|bi|queer|lesbian|pan)\\s+(?:here|btw|fwiw)\\b|(?:^|,)\\s*(lesbian|bisexual|bi|pansexual|pan|queer)\\s*[,.!]?\\s*(?:$|\\d)`);
function genderOfWord(w: string): Gender | undefined {
  const x = w.replace(/\s+/g, " ").trim();
  if (WORD_WOMAN.test(x)) return "woman";
  if (WORD_MAN.test(x)) return "man";
  if (WORD_NB.test(x)) return "nonbinary";
  return undefined;
}
function identityOf(adj: string, w: string): string | undefined {
  const x = w.replace(/\s+/g, " ");
  if (/^(?:trans ?woman|trans ?girl|trans ?femme|mtf)$/.test(x) || (/\btrans(?:gender)?\b/.test(adj) && genderOfWord(x) === "woman")) return "trans_woman";
  if (/^(?:trans ?man|trans ?guy|ftm)$/.test(x) || (/\btrans(?:gender)?\b/.test(adj) && genderOfWord(x) === "man")) return "trans_man";
  if (/\bcis(?:gender)?\b/.test(adj)) return genderOfWord(x) === "woman" ? "cis_woman" : genderOfWord(x) === "man" ? "cis_man" : undefined;
  if (/\btrans(?:gender)?\b/.test(adj) && genderOfWord(x) === "nonbinary") return "trans_nonbinary";
  if (/^(?:genderqueer|gender ?queer)$/.test(x)) return "genderqueer";
  if (/^agender$/.test(x)) return "agender";
  if (/^(?:gender ?fluid|genderfluid)$/.test(x)) return "genderfluid";
  if (/^two[- ]spirit$/.test(x)) return "two_spirit";
  if (genderOfWord(x) === "nonbinary") return "nonbinary";
  return undefined;
}
const ORIENT_WORDS: Record<string, string> = { straight: "straight", gay: "gay", lesbian: "lesbian", bi: "bisexual", bisexual: "bisexual", pan: "pansexual", pansexual: "pansexual", queer: "queer", ace: "asexual", asexual: "asexual" };

interface GenderReading { gender?: Cand<Gender>; identity?: Cand<string>; orientation?: Cand<string>; hasKids?: Cand<"yes"> }
function readGender(t: string, asked?: OnboardField): GenderReading {
  const out: GenderReading = {};
  const rules = asked === "gender" || asked === "orientation" ? [...SELF_RULES, SELF_ANSWER] : asked === undefined ? [...SELF_RULES, AFFIRMED_SELF, AFFIRMED_VOCATIVE] : SELF_RULES;
  for (const s of sentences(t)) {
    if (THIRD_PARTY.test(s.text)) continue;
    for (const rx of rules) for (const m of all(rx, s.text)) {
      const lead = m[0].length - m[0].trimStart().length;
      if (/\bnot\s*$/.test(s.text.slice(0, m.index + lead)) || /\b(?:i'?m|im|i am) not\b/.test(m[0])) continue;
      const adj = (m[1] ?? "").trim(), w = m[2]!;
      const g = genderOfWord(w);
      if (!g) continue;
      out.gender = cand(g, s, m, 0.95, { at: m.index + lead, len: m[0].length - lead });
      const id = identityOf(adj, w);
      if (id) out.identity = cand(id, s, m, 0.95, { at: m.index + lead, len: m[0].length - lead });
      const o = /\b(straight|gay|lesbian|bisexual|bi|pansexual|pan|queer)\b/.exec(adj)?.[1];
      if (o) out.orientation = cand(ORIENT_WORDS[o]!, s, m, 0.95, { at: m.index + lead, len: m[0].length - lead });
      if (/^(?:mom|mother|mum|dad|father)$/.test(w) && /\bsingle\b/.test(adj)) out.hasKids = cand("yes" as const, s, m, 0.9);
    }
    for (const m of all(/(?:^|[\s,(\/])\d{2}\s*\/?\s*(f|m|nb|enby)(?![a-z0-9'])/, s.text)) if (selfLetterAge(s.text, m)) out.gender = cand(m[1] === "f" ? "woman" : m[1] === "m" ? "man" : "nonbinary", s, m, 0.9);
    for (const m of all(LETTER_FIRST_AGE, s.text)) {
      if (selfLetterAge(s.text, m)) out.gender = cand(m[1] === "f" ? "woman" : "man", s, m, 0.9);
    }
    for (const m of all(/\((f|m|nb)\)/, s.text)) out.gender = cand(m[1] === "f" ? "woman" : m[1] === "m" ? "man" : "nonbinary", s, m, 0.9);
    for (const m of all(/\b(m|w|f|nb)4(?:m|w|f|nb|a|any|mw|wm|all)\b/, s.text)) out.gender = cand(m[1] === "m" ? "man" : m[1] === "nb" ? "nonbinary" : "woman", s, m, 0.9);
    // Orientation said alone: "I'm bi", "gay btw", "straight here", "I'm a woman, lesbian".
    for (const m of all(ORIENT_ALONE_RX, s.text)) {
      out.orientation = cand(ORIENT_WORDS[(m[1] ?? m[2] ?? m[3])!]!, s, m, 0.95);
    }
    for (const m of all(new RegExp(`\\b${ME}\\s+(?:an\\s+openly\\s+|a\\s+(?:proudly\\s+)?|(?:openly\\s+|proudly\\s+)(?:a\\s+)?)?(trans|transgender|cis|cisgender)(?=\\s*(?:$|[,.!?;:)])|\\s+(?:and|btw|fwiw|here|too|myself|lol|person|human)\\b(?!'))`), s.text)) {
      if (!out.identity) out.identity = cand(m[1]!.startsWith("trans") ? "trans" : "cis", s, m, 0.95);
    }
  }
  return out;
}

const SEEK_WORD: [RegExp, Gender][] = [
  [/^(?:wom[ae]n|womens|womxn|wmn|womyn|wimmin|woemn|womn|girls?|grls|gals?|ladies|lady|females?|chicks?|w|f)$/, "woman"],
  [/^(?:men|man|guys?|gusy|guyz|dudes?|boys?|males?|gents|gentlemen|bros|m)$/, "man"],
  [/^(?:nonbinary|nonbinery|non-binary|nb|nbs|enby|enbies|genderqueer)$/, "nonbinary"],
];
const SEEK_FILLER = /^(?:a|an|the|some|cute|nice|tall|older|younger|mostly|mainly|only|just|also|too|and|or|&|\+|plus|n|\/|people|folks|ppl|persons|humans|of|kind|really|primarily|other|fellow|queer|straight|bi|gay|lesbian|single|hot|cool|smart|funny|interesting|ish|lol|tbh|honestly|pls|please|preferably|ideally|i guess|non|binary|people's|masc|femme|fem|feminine|masculine|good|great|decent|real|genuine|sweet|honest|handsome|pretty|beautiful|new|special|right|solid|kind-hearted|caring|both|either)$/;
const ALL_GENDERS = /^\s*(?:(?:a|the)\s+)?(?:anyone|any1|anybody|everyone|everybody|whoever|all genders|any genders?|people of (?:all|any) genders?|all of the above|all of them|any of them|all (?:three|3)|everyone really|literally anyone|all(?=\s*(?:$|[,.!?;)]|lol\b|tbh\b|really\b|please\b|pls\b|honestly\b|i guess\b))|anyone really)\b/;
const ALL_BUT = /^\s*(?:but|except|besides|other than|apart from|excluding|minus)\b/;
const SEEK_TRIGGER = /\b(?:look(?:ing|in'?|ng)?\s+(?:for|4)|lokking for|loking for|lookign for|lf|seeking|searching for|into|interested in|attracted to|dat(?:e|ing|in)|meet(?:ing)?|want(?:ing)?|wanna (?:date|meet)|prefer|preferably|open to|down for|tryna (?:meet|date|find)|hoping (?:to meet|for)|after|only|just|exclusively|strictly|(?<!i'?m |im )likes?|loves?)\b/;

interface SeekReading { seeks?: Cand<Gender[]>; neg: Gender[]; additive: boolean; trans?: Cand<TransAnswer> }
interface GenderList { genders: Set<Gender>; neg: Set<Gender>; end: number; all: boolean; transNamed: Set<Gender>; transNeg: boolean; cisNamed: boolean; plainNamed: Set<Gender> }
const TRANS_WORD = /^(?:trans|transgender|trans\*)$/, CIS_WORD = /^(?:cis|cisgender)$/;
function genderList(text: string, from: number): GenderList {
  const rest = text.slice(from);
  const genders = new Set<Gender>(), neg = new Set<Gender>(), transNamed = new Set<Gender>(), plainNamed = new Set<Gender>();
  const plain = (x: Pick<GenderList, "genders" | "neg" | "end" | "all">): GenderList => ({ ...x, transNamed, transNeg: false, cisNamed: false, plainNamed: new Set(x.genders) });
  const am = ALL_GENDERS.exec(rest);
  if (am && /^\s*(?:who|that|with|w\/)\b/.test(rest.slice(am[0].length))) return plain({ genders: new Set(), neg: new Set(), end: from, all: false });
  if (am) {
    const after = from + am[0].length, but = ALL_BUT.exec(text.slice(after));
    if (!but) return plain({ genders: new Set(GENDERS), neg, end: after, all: true });
    const x = genderList(text, after + but[0].length);
    if (x.transNamed.size && [...x.genders].every(g => x.transNamed.has(g))) return { ...plain({ genders: new Set(GENDERS), neg, end: x.end, all: false }), transNeg: true };
    return plain({ genders: new Set(GENDERS.filter(g => !x.genders.has(g))), neg: x.genders, end: x.end, all: false });
  }
  const tok = /\s*(non[- ]binary|[a-z0-9'&+\/*-]+|,)/g;
  let m: RegExpExecArray | null, end = from, negMode = false, afterComma = false, trans = false, cis = false, transNeg = false, cisNamed = false;
  while ((m = tok.exec(rest))) {
    const w = m[1]!.replace(/[,]/g, "");
    if (!w) { afterComma = true; end = from + tok.lastIndex; continue; }
    if (afterComma && /^(?:only|just|exclusively|strictly|but|looking|seeking|into|prefer|want)$/.test(w)) break;
    if (/^(?:not|no|except|never|nor|excluding)$/.test(w)) { negMode = true; end = from + tok.lastIndex; continue; }
    if (w === "but" && /^\s*(?:not|no|never)\b/.test(rest.slice(tok.lastIndex))) { end = from + tok.lastIndex; continue; }
    if (TRANS_WORD.test(w)) { trans = true; end = from + tok.lastIndex; continue; }
    if (CIS_WORD.test(w)) { cis = true; end = from + tok.lastIndex; continue; }
    if (trans && /^(?:people|folks|ppl|persons|partners)$/.test(w)) {
      for (const x of GENDERS) transNamed.add(x);
      if (negMode) transNeg = true;
      trans = false;
      end = from + tok.lastIndex;
      continue;
    }
    const g = SEEK_WORD.find(([rx]) => rx.test(w))?.[1];
    if (g) {
      if (trans) { transNamed.add(g); if (negMode) transNeg = true; else genders.add(g); }
      else if (cis) { if (!negMode) { genders.add(g); plainNamed.add(g); cisNamed = true; } }
      else if (negMode) neg.add(g);
      else { genders.add(g); plainNamed.add(g); }
      trans = cis = false;
      end = from + tok.lastIndex;
      continue;
    }
    if (SEEK_FILLER.test(w) || w === "") { end = from + tok.lastIndex; continue; }
    break;
  }
  return { genders, neg, end, all: false, transNamed, transNeg, cisNamed, plainNamed };
}
const partlyTransNamed = (L: GenderList): boolean => L.plainNamed.size > 0 && [...L.genders].some(g => !L.plainNamed.has(g));
const onlyTransNamed = (L: GenderList): boolean => L.transNamed.size > 0 && [...L.genders, ...L.neg].every(g => L.transNamed.has(g));

function segmentsOf(s: Sentence): Sentence[] {
  const out: Sentence[] = [s];
  let at = 0;
  for (const part of s.text.split(",")) { if (at > 0) out.push({ start: s.start + at, text: part }); at += part.length + 1; }
  return out;
}
const THIRD_PARTY = /\b(?:my (?:friend|friends|sister|brother|roommate|mom|mum|dad|ex|coworker|cousin|bff)|(?:she|he|they) (?:said|says|told|dates?|is into|likes?|wants?))\b|\bthis app is for\b/;
function readSeeks(t0: string, asked?: OnboardField): SeekReading {
  const t = t0.replace(/\bnot (?:just|only)\b/g, m => " ".repeat(m.length));
  const out: SeekReading = { neg: [], additive: false };
  const neg = new Set<Gender>();
  let best: Cand<Gender[]> | undefined;
  const transAt = (c: Cand<TransAnswer>) => { if (!out.trans || c.start >= out.trans.start) out.trans = c; };
  function readTrans(L: GenderList, s: Sentence, m: { index: number; 0: string }, only: boolean) {
    if (L.transNeg || L.cisNamed) transAt(cand("not_open" as const, s, m, 0.95));
    else if (L.transNamed.size) transAt(cand(only && onlyTransNamed(L) ? "only" as const : "open" as const, s, m, 0.9));
  }
  const sents = sentences(t);
  for (const s of sents) {
    if (THIRD_PARTY.test(s.text)) continue;
    for (const m of all(SEEK_TRIGGER, s.text)) {
      const L = genderList(s.text, m.index + m[0].length);
      const triggerNeg = negated(s.text, m.index, 3);
      if (!L.genders.size && !L.neg.size && !L.transNeg) continue;
      if (/^(?:only|just|exclusively|strictly)$/.test(m[0]) && L.all) continue;
      if (triggerNeg && onlyTransNamed(L)) { transAt(cand("not_open" as const, s, m, 0.95)); continue; }
      if (triggerNeg) { for (const g of L.genders) neg.add(g); continue; }
      readTrans(L, s, m, /\b(?:only|exclusively|strictly)\b/.test(s.text.slice(m.index, L.end)) || /^\s*only\b/.test(s.text.slice(L.end)));
      for (const g of L.neg) neg.add(g);
      if (L.genders.size && !partlyTransNamed(L)) {
        const c = cand([...L.genders].sort(), s, { index: m.index, 0: s.text.slice(m.index, L.end) }, 0.95);
        best = best && best.start === c.start ? best : best ? { ...c, value: [...new Set([...best.value, ...c.value])].sort() } : c;
      }
    }
    for (const seg of segmentsOf(s)) scanOpening(seg);
  }
  function scanOpening(s: Sentence) {
    const lead = /^\s*(?:(?:actually|no|nah|nope|oh|and|also|plus|oops|wait|sorry|ok|okay|hmm|um|well|so|but|i mean)[\s,!]+)*/.exec(s.text)![0].length;
    const L = genderList(s.text, lead);
    const bothLead = /^\s*(?:(?:actually|no|nah|nope|oh|and|also|plus|oops|wait|sorry|ok|okay|hmm|um|well|so|but|i mean)[\s,!]+)*(?:both|either)\b/.test(s.text);
    if (bothLead) {
      const negLead = /\b(?:no|not|nope|nah)\s+$/.test(s.text.slice(0, lead));
      const listText = s.text.slice(lead, L.end);
      const rest = t.slice(s.start + L.end);
      if (negLead || L.genders.size < 2 || L.neg.size > 0
        || /\b(?:no|not|nope|nah|never|except|nor|excluding)\b/.test(listText)
        || !/^\s*(?:(?:are\s+(?:fine|good|ok|okay|cool|great)|work|please|pls|thanks|tbh|honestly)?\s*[.!]*\s*)$/.test(rest)) return;
    }
    const plural = /^\s*(?:(?:actually|no|nah|nope|oh|and|also|plus|oops|wait|sorry|ok|okay|hmm|um|well|so|but|i mean)[\s,!]+)*(?:(?:both|either)\s+)?(?:(?:only|just)\s+)?(?:(?:trans|transgender|cis|cisgender)\s+)?(?:women|womxn|girls|grls|gals|ladies|females|men|guys|dudes|boys|males|non-?binary (?:people|folks|ppl|only)|enbies|nbs|anyone|any1|anybody|everyone|everybody|whoever|all genders|any gender)\b/.test(s.text);
    const singularAsked = asked === "seeks" && /^\s*(?:(?:actually|no|oh|um|well|so)[\s,!]+)*(?:a\s+|an\s+)?(?:woman|man|guy|girl|gal|lady|dude|nonbinary person|nb person)\b/.test(s.text);
    if (asked !== "gender" && (plural || singularAsked) && (L.genders.size || L.neg.size) && !/^\s*(?:i'?m|im|i am)\b/.test(s.text)) {
      const negLead = /\b(?:no|not|nope|nah)\s+$/.test(s.text.slice(0, lead)), negAfter = /^\s*(?:are|is)\s+(?:a\s+)?(?:hard\s+)?(?:no|not|never|out|off the table|a pass|pass)\b/.test(s.text.slice(L.end));
      if ((negLead || negAfter) && onlyTransNamed(L)) { transAt(cand("not_open" as const, s, { index: lead, 0: s.text.slice(lead, L.end) }, 0.95)); return; }
      readTrans(L, s, { index: lead, 0: s.text.slice(lead, L.end) }, /^\s*only\b/.test(s.text.slice(lead)) || /^\s*only\b/.test(s.text.slice(L.end)));
      for (const g of L.neg) neg.add(g);
      if (/^\s*(?:are|is)\s+(?:a\s+)?(?:hard\s+)?(?:no|not|never|out|off the table|a pass|pass)\b/.test(s.text.slice(L.end))) { for (const g of L.genders) neg.add(g); return; }
      if (/\b(?:no|not|nope|nah)\s+$/.test(s.text.slice(0, lead))) {
        const comma = s.text.indexOf(",", lead);
        for (const g of (comma > 0 ? genderList(s.text.slice(0, comma), lead) : L).genders) if (!L.transNamed.has(g)) neg.add(g);
        return;
      }
      if (L.genders.size && !partlyTransNamed(L)) {
        const c = cand([...L.genders].sort(), s, { index: lead, 0: s.text.slice(lead, L.end) }, plural ? 0.95 : 0.9);
        best = best ? { ...c, value: [...new Set([...best.value, ...c.value])].sort() } : c;
      }
    }
  }
  for (const s of sents) {
    if (THIRD_PARTY.test(s.text)) continue;
    for (const m of all(/\b(?:m|w|f|nb)4(m|w|f|nb|a|any|all|mw|wm)\b/, s.text)) {
      const k = m[1]!;
      const v: Gender[] = k === "m" ? ["man"] : k === "w" || k === "f" ? ["woman"] : k === "nb" ? ["nonbinary"] : k === "mw" || k === "wm" ? ["man", "woman"] : [...GENDERS];
      best = cand(v, s, m, 0.9);
    }
    for (const m of all(/\b(?:gender (?:doesn'?t|does not|dont|don'?t) matter|open to (?:all|every) genders?|any gender is fine|all genders welcome)\b/, s.text)) best = cand([...GENDERS], s, m, 0.95);
  }
  for (const s of sents) {
    if (THIRD_PARTY.test(s.text)) continue;
    for (const m of all(/\b(?:trans[- ]?(?:friendly|inclusive)|open to (?:dating )?trans(?:gender)? (?:people|folks|partners|women|men)|(?:i'?m |im |i am )?(?:fine|ok|okay|happy) (?:with|dating) trans(?:gender)? (?:people|folks|partners|women|men))\b/, s.text)) {
      if (!negated(s.text, m.index, 3)) transAt(cand("open" as const, s, m, 0.95)); else transAt(cand("not_open" as const, s, m, 0.95));
    }
    for (const m of all(/\b(?:cis(?:gender)? only|only cis(?:gender)?|(?:no|not into|not open to|not interested in|rather not date|(?:don'?t|wouldn'?t|won'?t) date) trans(?:gender)?(?: people| folks| partners)?)\b/, s.text)) transAt(cand("not_open" as const, s, m, 0.95));
    if (asked === "transOpenness") {
      const bare = /^\s*(?:(?<declined>rather not say|i'?d rather not(?= say|\s*[,.!?]|\s*$)|prefer not to say|skip|pass|no comment|not saying)|(?<only>only (?:trans|other trans)|just trans|trans only|only t4t|t4t)|(?<indifferent>(?:honestly[,\s]+)?(?:(?:it|i)\s+)?(?:(?:have )?no pref(?:erence)?|(?:don'?t|do not) have a pref(?:erence)?|doesn'?t matter|does not matter|don'?t mind|do not mind|either way))|(?<notOpen>no|nah|nope|never|not really|not open|not for me|i'?m not|im not|i am not)|(?<open>yes|yeah|yep|yup|ya|sure|of course|absolutely|definitely|totally|open|i am|i'?m open))\b/.exec(s.text);
      const g = bare?.groups;
      if (g) transAt(cand(g.declined ? "declined" as const : g.only ? "only" as const : g.open || g.indifferent ? "open" as const : "not_open" as const, s, bare!, 0.9));
    }
  }
  if (best) best.value = best.value.filter(g => !neg.has(g));
  if (best && !best.value.length) best = undefined;
  out.seeks = best;
  out.neg = [...neg];
  out.additive = /\b(?:too|also|as well|aswell|in addition|plus)\b/.test(t);
  return out;
}

const RANGE_UNIT_AFTER = /^\s*(?:mi\b|mis\b|miles?|mile|km|kms|min|mins|minutes|pm|am|p\.m|a\.m|hours?|hrs?|blocks|k\b|%|ft|feet|years? (?:ago|sober)|lbs?|dollars|bucks|o'?clock)/;
const DECADE_WORD: Record<string, number> = {
  twenties: 20, thirties: 30, forties: 40, fifties: 50, sixties: 60, seventies: 70, eighties: 80, nineties: 90,
};
const decadeOf = (token: string): number => DECADE_WORD[token] ?? Number(token.replace(/'?s$/, ""));
const DECADE_TOKEN = "(?:20|30|40|50|60|70|80|90)'?s|twenties|thirties|forties|fifties|sixties|seventies|eighties|nineties";
const DECADE = `(?:(early|mid|late)[\\s-]*)?(${DECADE_TOKEN})`;
const DECADE_PAIR_RX = new RegExp(`\\b(early|mid|late)\\s*(?:-|to|through|thru|–|and)\\s*(early|mid|late)\\s+(${DECADE_TOKEN})(?![a-z])`);
const DECADE_RANGE_RX = new RegExp(`\\b${DECADE}(?:\\s*(?:-|to|or|and|through|thru|–)\\s*${DECADE})?(?![a-z])`);
const NUM_DECADE_RX = new RegExp(`(?<![\\d.$])(\\d{2})\\s*(?:-|to|through|thru|–)\\s*${DECADE}(?![a-z])|\\b${DECADE}\\s*(?:-|to|through|thru|–)\\s*(\\d{2})(?![\\d']|\\s*s\\b)`);
const RANGE_CTX = /\b(?:their|his|her|range|ages?|aged|looking|lookin|into|date|dating|seeking|prefer|want|anyone|someone|somebody|people|folks|guys|girls|women|men|ladies|dudes|between|from|around|older|younger|nb|enbies|partner|ideally|preferably)\b/;
const AFFIRMED_DECADE_PREFIX = /^\s*(?:yes|yeah|yep|yup|ya|ye|right|correct|exactly)[,!\s]+(?:in\s+their\s+|around\s+)?$/;
const AFFIRMED_DECADE_TAIL = /^\s*(?:$|[,!.?]|(?:instead|please|thanks|thank you|only)\b)/;
function decadeBounds(part: string | undefined, d: number): [number, number] {
  return part === "early" ? [d, d + 3] : part === "mid" ? [d + 3, d + 6] : part === "late" ? [d + 6, d + 9] : [d, d + 9];
}
function readAgeRange(t: string, asked: OnboardField | undefined, selfAge?: number): { range?: Cand<[number, number]>; rel?: Cand<number> } {
  let range: Cand<[number, number]> | undefined, rel: Cand<number> | undefined;
  const whole = t.trim();
  const directTypoRange = asked === "ageRange" && /^btween\s+\d{2}\s+and\s+\d{2}\s*[?!.]*$/.test(whole);
  const affirmedDecade = (text: string, start: number, end: number): boolean =>
    asked === undefined && AFFIRMED_DECADE_PREFIX.test(text.slice(0, start)) && AFFIRMED_DECADE_TAIL.test(text.slice(end));
  for (const s of sentences(t)) {
    const isBare = asked === "ageRange" || /^\s*(?:like\s+|maybe\s+|prob(?:ably)?\s+|around\s+|between\s+|ideally\s+|anyone\s+|anybody\s+)?\d{2}\s*(?:-|to|–)\s*\d{2}\s*(?:ish)?\s*[?!.]*\s*$/.test(whole);
    for (const m of all(/(?<![\d.$:\/])(\d{2})\s*(?:-|to|thru|through|til|till|~|–|and)\s*(\d{2})(?![\d:\/])/, s.text)) {
      if (/\band\b/.test(m[0]) && !directTypoRange && !/\bbetween\s*$/.test(s.text.slice(0, m.index))) continue;
      if (RANGE_UNIT_AFTER.test(s.text.slice(m.index + m[0].length))) continue;
      if (negated(s.text, m.index, 2) && !/\bno,?\s*$/.test(s.text.slice(0, m.index))) continue;
      if (/(?:\b(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never)|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) (?:go|get|fall|drop|dip|sink|climb|rise)|can'?t (?:go|get|fall|drop|dip|sink|climb|rise)|cannot (?:go|get|fall|drop|dip|sink|climb|rise)|can not (?:go|get|fall|drop|dip|sink|climb|rise)|shouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|mustn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|won'?t (?:go|get|fall|drop|dip|sink|climb|rise)|couldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|wouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|shan'?t (?:go|get|fall|drop|dip|sink|climb|rise)|not (?:go|get|fall|drop|dip|sink|climb|rise)|never (?:go|get|fall|drop|dip|sink|climb|rise)|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:go|get|fall|drop|dip|sink|climb|rise)|(?:no|not|never) going|ought (?:not|never) to (?:go|get|fall|drop|dip|sink|climb|rise)|oughtn'?t to (?:go|get|fall|drop|dip|sink|climb|rise))|(?:(?:doesn'?t|does not|don'?t|do not|didn'?t|did not) (?:have|need) to be|(?:isn'?t|aren'?t|wasn'?t|weren'?t|not|never) required to be|need(?: not|n'?t) be|no need to be)|not|never)(?: aged)?(?: in (?:their|his|her))?\s*)$/.test(s.text.slice(0, m.index))) continue;
      let lo = Number(m[1]), hi = Number(m[2]);
      if (hi < lo) {
        if (asked !== "ageRange") continue;
        [lo, hi] = [hi, lo];
      }
      if (hi < 18 || hi > 99 || hi - lo > 60) continue;
      if (!isBare && !RANGE_CTX.test(s.text) && !/^\s*(?:no,?\s*|actually,?\s*|nah,?\s*|make it\s+|change (?:it )?to\s+|more like\s+)?\d{2}\s*(?:-|to)\s*\d{2}/.test(s.text) && !(asked === undefined && s.text.trim().split(/\s+/).length <= 4)) continue;
      lo = Math.max(18, lo);
      range = cand([lo, hi] as [number, number], s, m, 0.95);
    }
    let skipDecadeUntil = -1;
    for (const m of all(DECADE_PAIR_RX, s.text)) {
      const d = decadeOf(m[3]!);
      const a = decadeBounds(m[1], d), b = decadeBounds(m[2], d);
      if (b[0] < a[0]) {
        skipDecadeUntil = m.index + m[0].length;
        continue;
      }
      const before = s.text.slice(Math.max(0, m.index - 12), m.index);
      if (/\b(?:my|i'?m in|im in|in my)\s*$/.test(before) || /\bmy\b/.test(before.slice(-4))) continue;
      if (!isBare && !RANGE_CTX.test(s.text) && !affirmedDecade(s.text, m.index, m.index + m[0].length)) continue;
      if (negated(s.text, m.index, 2)) continue;
      if (/(?:\b(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never)|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) (?:go|get|fall|drop|dip|sink|climb|rise)|can'?t (?:go|get|fall|drop|dip|sink|climb|rise)|cannot (?:go|get|fall|drop|dip|sink|climb|rise)|can not (?:go|get|fall|drop|dip|sink|climb|rise)|shouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|mustn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|won'?t (?:go|get|fall|drop|dip|sink|climb|rise)|couldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|wouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|shan'?t (?:go|get|fall|drop|dip|sink|climb|rise)|not (?:go|get|fall|drop|dip|sink|climb|rise)|never (?:go|get|fall|drop|dip|sink|climb|rise)|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:go|get|fall|drop|dip|sink|climb|rise)|(?:no|not|never) going|ought (?:not|never) to (?:go|get|fall|drop|dip|sink|climb|rise)|oughtn'?t to (?:go|get|fall|drop|dip|sink|climb|rise))|(?:(?:doesn'?t|does not|don'?t|do not|didn'?t|did not) (?:have|need) to be|(?:isn'?t|aren'?t|wasn'?t|weren'?t|not|never) required to be|need(?: not|n'?t) be|no need to be)|not|never)(?: aged)?(?: in (?:their|his|her))?\s*)$/.test(s.text.slice(0, m.index))) continue;
      range = cand([Math.max(18, a[0]), b[1]] as [number, number], s, m, 0.85);
    }
    // Decades: "in their 30s", "late 20s to mid 30s", "late twenties" (never "I'm in my 30s").
    for (const m of all(DECADE_RANGE_RX, s.text)) {
      if (m.index < skipDecadeUntil) continue;
      const before = s.text.slice(Math.max(0, m.index - 12), m.index);
      if (/\b(?:my|i'?m in|im in|in my)\s*$/.test(before) || /\bmy\b/.test(before.slice(-4))) continue;
      if (!isBare && !RANGE_CTX.test(s.text) && !affirmedDecade(s.text, m.index, m.index + m[0].length)) continue;
      if (negated(s.text, m.index, 2)) continue;
      if (/(?:\b(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never)|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) (?:go|get|fall|drop|dip|sink|climb|rise)|can'?t (?:go|get|fall|drop|dip|sink|climb|rise)|cannot (?:go|get|fall|drop|dip|sink|climb|rise)|can not (?:go|get|fall|drop|dip|sink|climb|rise)|shouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|mustn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|won'?t (?:go|get|fall|drop|dip|sink|climb|rise)|couldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|wouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|shan'?t (?:go|get|fall|drop|dip|sink|climb|rise)|not (?:go|get|fall|drop|dip|sink|climb|rise)|never (?:go|get|fall|drop|dip|sink|climb|rise)|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:go|get|fall|drop|dip|sink|climb|rise)|(?:no|not|never) going|ought (?:not|never) to (?:go|get|fall|drop|dip|sink|climb|rise)|oughtn'?t to (?:go|get|fall|drop|dip|sink|climb|rise))|(?:(?:doesn'?t|does not|don'?t|do not|didn'?t|did not) (?:have|need) to be|(?:isn'?t|aren'?t|wasn'?t|weren'?t|not|never) required to be|need(?: not|n'?t) be|no need to be)|not|never)(?: aged)?(?: in (?:their|his|her))?\s*)$/.test(s.text.slice(0, m.index))) continue;
      const a = decadeBounds(m[1], decadeOf(m[2]!));
      const b = m[4] ? decadeBounds(m[3], decadeOf(m[4])) : a;
      if (b[1] < a[0]) continue;
      if (range && range.start <= s.start + m.index && range.end >= s.start + m.index) continue;
      range = cand([Math.max(18, a[0]), b[1]] as [number, number], s, m, 0.85);
    }
    // A number and a decade: "25 to early 30s", "late 20s to 35".
    for (const m of all(NUM_DECADE_RX, s.text)) {
      if (!isBare && !RANGE_CTX.test(s.text) && !affirmedDecade(s.text, m.index, m.index + m[0].length)) continue;
      if (negated(s.text, m.index, 2) || RANGE_UNIT_AFTER.test(s.text.slice(m.index + m[0].length))) continue;
      if (/(?:\b(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never)|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) (?:go|get|fall|drop|dip|sink|climb|rise)|can'?t (?:go|get|fall|drop|dip|sink|climb|rise)|cannot (?:go|get|fall|drop|dip|sink|climb|rise)|can not (?:go|get|fall|drop|dip|sink|climb|rise)|shouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|mustn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|won'?t (?:go|get|fall|drop|dip|sink|climb|rise)|couldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|wouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|shan'?t (?:go|get|fall|drop|dip|sink|climb|rise)|not (?:go|get|fall|drop|dip|sink|climb|rise)|never (?:go|get|fall|drop|dip|sink|climb|rise)|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:go|get|fall|drop|dip|sink|climb|rise)|(?:no|not|never) going|ought (?:not|never) to (?:go|get|fall|drop|dip|sink|climb|rise)|oughtn'?t to (?:go|get|fall|drop|dip|sink|climb|rise))|(?:(?:doesn'?t|does not|don'?t|do not|didn'?t|did not) (?:have|need) to be|(?:isn'?t|aren'?t|wasn'?t|weren'?t|not|never) required to be|need(?: not|n'?t) be|no need to be)|not|never)(?: aged)?(?: in (?:their|his|her))?\s*)$/.test(s.text.slice(0, m.index))) continue;
      const v = m[1] ? [Number(m[1]), decadeBounds(m[2], decadeOf(m[3]!))[1]] : [decadeBounds(m[4], decadeOf(m[5]!))[0], Number(m[6])];
      if (v[1]! < v[0]! || v[1]! < 18 || v[1]! > 99) continue;
      range = cand([Math.max(18, v[0]!), v[1]!] as [number, number], s, m, 0.85);
    }
    if (!range) for (const m of all(/(?<![\d.$])(?:around|about|roughly|approximately|approx\.?|close to)\s+(\d{2})\b|(?<![\d.$])(\d{2})\s*(?:ish|or so)\b/, s.text)) {
      const v = Number(m[1] ?? m[2]);
      if (v < 18 || v > 99) continue;
      const after = s.text.slice(m.index + m[0].length);
      if (RANGE_UNIT_AFTER.test(after) || /^\s*(?:years? old|yrs? old|yo|y\/o)\b/.test(after)) continue;
      const before = s.text.slice(Math.max(0, m.index - 32), m.index);
      const cop = /(?:\b(?:i'?m|im|i am|he'?s|she'?s|it'?s|they'?re|we'?re|you'?re|is|are|am|was|were)|'s)\s*$/i.exec(before);
      if (cop && !/\b(?:someone|somebody|anyone|who|that|whom)\s*$/i.test(before.slice(0, cop.index))) continue;
      if (!isBare && !RANGE_CTX.test(s.text)) continue;
      if (negated(s.text, m.index, 2)) continue;
      if (/(?:\b(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never)|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) (?:go|get|fall|drop|dip|sink|climb|rise)|can'?t (?:go|get|fall|drop|dip|sink|climb|rise)|cannot (?:go|get|fall|drop|dip|sink|climb|rise)|can not (?:go|get|fall|drop|dip|sink|climb|rise)|shouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|mustn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|won'?t (?:go|get|fall|drop|dip|sink|climb|rise)|couldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|wouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|shan'?t (?:go|get|fall|drop|dip|sink|climb|rise)|not (?:go|get|fall|drop|dip|sink|climb|rise)|never (?:go|get|fall|drop|dip|sink|climb|rise)|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:go|get|fall|drop|dip|sink|climb|rise)|(?:no|not|never) going|ought (?:not|never) to (?:go|get|fall|drop|dip|sink|climb|rise)|oughtn'?t to (?:go|get|fall|drop|dip|sink|climb|rise))|(?:(?:doesn'?t|does not|don'?t|do not|didn'?t|did not) (?:have|need) to be|(?:isn'?t|aren'?t|wasn'?t|weren'?t|not|never) required to be|need(?: not|n'?t) be|no need to be)|not|never)(?: aged)?(?: in (?:their|his|her))?\s*)$/.test(s.text.slice(0, m.index))) continue;
      range = cand([Math.max(18, v - 3), Math.min(99, v + 3)] as [number, number], s, m, 0.8);
    }
    let lo: { v: number; m: RegExpExecArray } | undefined, hi: { v: number; m: RegExpExecArray } | undefined;
    for (const m of all(/(?<![\d.$])(?<!\b(?:(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never) aged|(?:no one|nobody|noone|none) aged|(?:not|never) aged|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be) aged)|(?:(?:doesn'?t|does not|don'?t|do not|didn'?t|did not) (?:have|need) to be|(?:isn'?t|aren'?t|wasn'?t|weren'?t|not|never) required to be|need(?: not|n'?t) be|no need to be)(?: aged)?) )(\d{2})\s*(?:\+|and (?:up|older|over|above)|or older)(?![\d])/, s.text)) if (!RANGE_UNIT_AFTER.test(s.text.slice(m.index + m[0].length))) lo = { v: Number(m[1]), m };
    for (const m of all(/(?<!\b(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never)|(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) (?:go|get|fall|drop|dip|sink|climb|rise)|can'?t (?:go|get|fall|drop|dip|sink|climb|rise)|cannot (?:go|get|fall|drop|dip|sink|climb|rise)|can not (?:go|get|fall|drop|dip|sink|climb|rise)|shouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|mustn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|won'?t (?:go|get|fall|drop|dip|sink|climb|rise)|couldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|wouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|shan'?t (?:go|get|fall|drop|dip|sink|climb|rise)|not (?:go|get|fall|drop|dip|sink|climb|rise)|never (?:go|get|fall|drop|dip|sink|climb|rise)|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:go|get|fall|drop|dip|sink|climb|rise)|(?:no|not|never) going|ought (?:not|never) to (?:go|get|fall|drop|dip|sink|climb|rise)|oughtn'?t to (?:go|get|fall|drop|dip|sink|climb|rise))|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never) aged|(?:no one|nobody|noone|none) aged|(?:not|never) aged|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be) aged)|(?:(?:doesn'?t|does not|don'?t|do not|didn'?t|did not) (?:have|need) to be|(?:isn'?t|aren'?t|wasn'?t|weren'?t|not|never) required to be|need(?: not|n'?t) be|no need to be)(?: aged)?) )(?<!\b(?:no one|nobody|noone|not|no) )(?<!\bneed )\b(over|older than|at least|no younger than|nobody under|no one under|noone under|not under|minimum|min|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) (?:go|get|fall|drop|dip|sink|climb|rise)|can'?t (?:go|get|fall|drop|dip|sink|climb|rise)|cannot (?:go|get|fall|drop|dip|sink|climb|rise)|can not (?:go|get|fall|drop|dip|sink|climb|rise)|shouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|mustn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|won'?t (?:go|get|fall|drop|dip|sink|climb|rise)|couldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|wouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|shan'?t (?:go|get|fall|drop|dip|sink|climb|rise)|not (?:go|get|fall|drop|dip|sink|climb|rise)|never (?:go|get|fall|drop|dip|sink|climb|rise)|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:go|get|fall|drop|dip|sink|climb|rise)|(?:no|not|never) going|ought (?:not|never) to (?:go|get|fall|drop|dip|sink|climb|rise)|oughtn'?t to (?:go|get|fall|drop|dip|sink|climb|rise))|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never) aged|(?:no one|nobody|noone|none) aged|(?:not|never) aged|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be) aged)) (?:below|under|younger than|less than)|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never)|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)) (?:at most|no older than|no more than|not more than))\s+(\d{2})\b/, s.text)) if (!RANGE_UNIT_AFTER.test(s.text.slice(m.index + m[0].length))) lo = { v: Number(m[2]) + (/^(?:over|older than)$|(?:at most|no older than|no more than|not more than)$/.test(m[1]!) ? 1 : 0), m };
    for (const m of all(/(?<!\b(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never)|(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) (?:go|get|fall|drop|dip|sink|climb|rise)|can'?t (?:go|get|fall|drop|dip|sink|climb|rise)|cannot (?:go|get|fall|drop|dip|sink|climb|rise)|can not (?:go|get|fall|drop|dip|sink|climb|rise)|shouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|mustn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|won'?t (?:go|get|fall|drop|dip|sink|climb|rise)|couldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|wouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|shan'?t (?:go|get|fall|drop|dip|sink|climb|rise)|not (?:go|get|fall|drop|dip|sink|climb|rise)|never (?:go|get|fall|drop|dip|sink|climb|rise)|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:go|get|fall|drop|dip|sink|climb|rise)|(?:no|not|never) going|ought (?:not|never) to (?:go|get|fall|drop|dip|sink|climb|rise)|oughtn'?t to (?:go|get|fall|drop|dip|sink|climb|rise))|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never) aged|(?:no one|nobody|noone|none) aged|(?:not|never) aged|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be) aged)|(?:(?:doesn'?t|does not|don'?t|do not|didn'?t|did not) (?:have|need) to be|(?:isn'?t|aren'?t|wasn'?t|weren'?t|not|never) required to be|need(?: not|n'?t) be|no need to be)(?: aged)?) )(?<!\bneed )\b(under|younger than|no older than|max|up to|nobody over|no one over|noone over|not over|below|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) (?:go|get|fall|drop|dip|sink|climb|rise)|can'?t (?:go|get|fall|drop|dip|sink|climb|rise)|cannot (?:go|get|fall|drop|dip|sink|climb|rise)|can not (?:go|get|fall|drop|dip|sink|climb|rise)|shouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|mustn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|won'?t (?:go|get|fall|drop|dip|sink|climb|rise)|couldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|wouldn'?t (?:go|get|fall|drop|dip|sink|climb|rise)|shan'?t (?:go|get|fall|drop|dip|sink|climb|rise)|not (?:go|get|fall|drop|dip|sink|climb|rise)|never (?:go|get|fall|drop|dip|sink|climb|rise)|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:go|get|fall|drop|dip|sink|climb|rise)|(?:no|not|never) going|ought (?:not|never) to (?:go|get|fall|drop|dip|sink|climb|rise)|oughtn'?t to (?:go|get|fall|drop|dip|sink|climb|rise))|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never) aged|(?:no one|nobody|noone|none) aged|(?:not|never) aged|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be) aged)) (?:over|older than|above|more than)|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never)|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)) (?:at least|no younger than|no less than|not less than))\s+(\d{2})\b/, s.text)) if (!RANGE_UNIT_AFTER.test(s.text.slice(m.index + m[0].length))) hi = { v: Number(m[2]) - (/^(?:under|younger than|below)$|(?:at least|no younger than|no less than|not less than)$/.test(m[1]!) ? 1 : 0), m };
    for (const m of all(/(?<![\d.$])(?<!\b(?:(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never) aged|(?:no one|nobody|noone|none) aged|(?:not|never) aged|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be) aged)|(?:(?:doesn'?t|does not|don'?t|do not|didn'?t|did not) (?:have|need) to be|(?:isn'?t|aren'?t|wasn'?t|weren'?t|not|never) required to be|need(?: not|n'?t) be|no need to be)(?: aged)?) )(\d{2})\s*(?:max|tops|at most|or younger)\b/, s.text)) hi = { v: Number(m[1]), m };
    // Age bounds negated outside the modal be-forms ("must not go below 25", "ought not to be under 25", "none under 25", "must not be aged 25 or younger") state the flipped limit: the guards above block the plain bound after those prefixes, the flipped alternatives in the pre-number loops and the two loops below read the limit the negation states, and permission negations ("doesn't have to be 25 or older") state no bound at all. A negated pair range or decade ("none 25 to 35", "not in their 30s") is skipped by the guards in those loops instead of reading the excluded range as the wanted one.
    for (const m of all(/(?<!\bneed )\b(?:(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never) aged|(?:no one|nobody|noone|none) aged|(?:not|never) aged|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be) aged))\s+(\d{2})\s*(?:\+|(?:(?:years?|yrs?)(?:\s+old|\s+of age)?\s+)?(?:plus|(?:and|or) (?:up|older|over|above|upwards)|or more|upwards|onwards|minimum)\b)(?![\d])/, s.text)) if (!RANGE_UNIT_AFTER.test(s.text.slice(m.index + m[0].length))) hi = { v: Number(m[1]) - 1, m };
    for (const m of all(/(?<!\bneed )\b(?:(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be)|(?:none(?: of (?:them|us|you))?(?: (?:must|should|shall|can|could|will|would|may|might))?(?: (?:be|is|are))?)|(?:(?:(?:must|should|shall|can|could|will|would|may|might) (?:not|never) be|can'?t be|cannot be|can not be|shouldn'?t be|mustn'?t be|won'?t be|couldn'?t be|wouldn'?t be|shan'?t be|not be|never be|(?:no one|nobody|noone) (?:(?:must|should|shall|can|could|will|would|may|might) )?(?:be|is|are)|isn'?t|aren'?t|wasn'?t|weren'?t|never) aged|(?:no one|nobody|noone|none) aged|(?:not|never) aged|(?:ought (?:not|never) (?:to )?be|oughtn'?t (?:to )?be) aged))\s+(\d{2})\s*(?:(?:(?:years?|yrs?)(?:\s+old|\s+of age)?\s+)?(?:max|tops|at most|maximum|or less|(?:and|or) (?:younger|under|below)(?!\s+(?:\d|the\s+ages?\b|ages?\b)))\b)/, s.text)) if (!RANGE_UNIT_AFTER.test(s.text.slice(m.index + m[0].length))) lo = { v: Number(m[1]) + 1, m };
    const shortOk = (asked === undefined || asked === "ageRange") && s.text.trim().split(/\s+/).length <= 4 && !/\b(?:mi|miles?|km|max|tops|blocks|min|mins)\b/.test(s.text);
    if ((lo || hi) && (isBare || RANGE_CTX.test(s.text) || shortOk) && !(range && range.start >= s.start && range.end <= s.start + s.text.length)) {
      const l = Math.max(18, lo?.v ?? 18), h = Math.min(99, hi?.v ?? 99);
      const first = [lo?.m, hi?.m].filter(Boolean).sort((a, b) => a!.index - b!.index)[0]!;
      const last = [lo?.m, hi?.m].filter(Boolean).sort((a, b) => b!.index - a!.index)[0]!;
      if (h >= l && h >= 18) range = { value: [l, h], start: s.start + first.index, end: s.start + last.index + last[0].length, conf: 0.85 };
    }
    for (const m of all(/(?:\+\/-|plus or minus|give or take|within)?\s*(\d{1,2})\s*(?:years?|yrs?)\s*(?:either way|older or younger|younger or older|of my age|up or down|\+\/-|of me|in either direction)/, s.text)) rel = cand(Number(m[1]), s, m, 0.8);
    for (const m of all(/(?:around|about|roughly|close to)\s+my age\b|\bmy age\s*(?:or so|ish|give or take)\b/, s.text)) rel = cand(3, s, m, 0.75);
    if (asked === "ageRange" && !range) {
      const m = /^\s*(\d{2})\s+(\d{2})\s*$/.exec(s.text);
      if (m && Number(m[2]) >= Number(m[1]) && Number(m[2]) >= 18) range = cand([Math.max(18, Number(m[1])), Number(m[2])] as [number, number], s, m, 0.9);
    }
  }
  if (rel && !range && selfAge !== undefined && selfAge >= 18) range = { ...rel, value: [Math.max(18, selfAge - rel.value), selfAge + rel.value], conf: 0.8 };
  return { range, rel: range ? undefined : rel };
}

const MARKET_WORDS: [RegExp, City][] = [
  [/^(?:nyc|new york|ny|new york city)$/, "nyc"],
  [/^(?:sf|san francisco|the bay|bay area|the bay area|frisco)$/, "sf"],
  [/^(?:la|los angeles|l\.a\.?)$/, "la"],
  [/^(?:chicago|chi|chicagoland|windy city)$/, "chicago"],
  [/^(?:miami|mia|miami beach|south beach|sobe)$/, "miami"],
];
const MARKET_RX = "(nyc|new york city|new york|ny|sf|san francisco|the bay area|the bay|bay area|la|los angeles|l\\.a\\.?|chicago|chicagoland|chi|miami beach|miami|mia)";
const MULTI_MARKET_RX = new RegExp(`\\b${MARKET_RX}\\s*(?:and|&|\\+|or|\\/|,)\\s*${MARKET_RX}(?:\\s*(?:and|&|\\+|or|\\/|,)\\s*${MARKET_RX})?\\b`);
const marketOf = (w: string) => MARKET_WORDS.find(([rx]) => rx.test(w.trim()))?.[1];

function mergeDistance(previous: Distance | undefined, next: Distance): Distance {
  if (next.mode === "radius" && previous?.mode === "multi") return { ...previous, miles: next.miles };
  if (next.mode === "multi") {
    const miles = next.miles ?? (previous?.mode === "radius" || previous?.mode === "multi" ? previous.miles : undefined);
    return { ...next, ...(miles === undefined ? {} : { miles }) };
  }
  return next;
}

const DISTANCE_RX = new RegExp("(?<![\\d.$])(\\d{1,3}(?:\\.\\d+)?|\\b(?:(?:one|a) hundred|" + NUM_WORD_RX
  + "|one|two|three|four|five|six|seven|eight|nine)\\b)\\s*(?:(?:-|to|or)\\s*(\\d{1,3}))?\\s*(?:ish\\s*)?"
  + "(mi\\b|mis\\b|miles?\\b|mile\\b|mls\\b|miels\\b|km\\b|kms\\b|kilomet(?:er|re)s?\\b|k\\b(?=\\s*(?:radius|max|away|tops)))");

const NON_DATING_RADIUS_CTX = /\b(?:run|ran|running|walk|walked|bike|biked|biking|commute|marathon|hike|hiked|drive to work|swim)\b/;
function readDistance(t: string, asked: OnboardField | undefined): Cand<Distance> | undefined {
  let best: Cand<Distance> | undefined;
  for (const s of sentences(t, true)) {
    for (const m of all(DISTANCE_RX, s.text)) {
      const around = s.text;
      const pos = /\b(?:within|radius|away|max|tops|or less|or closer|up to|no more than|not more than|no further|under|travel|go|is fine|works|ok|okay|of|from|around|near|distance|far|willing|limit|range|date|dating|meet)\b/.test(around);
      const negCtx = NON_DATING_RADIUS_CTX.test(around);
      const seg = segmentsOf(s).slice(1).find(x => x.start <= s.start + m.index && s.start + m.index < x.start + x.text.length);
      const short = s.text.trim().split(/\s+/).length <= 5 || (!!seg && seg.text.trim().split(/\s+/).length <= 3);
      const bareDigitRadius = /^\s*(?:like\s+|maybe\s+|about\s+|within\s+)?\d{1,3}\s*(?:mi|miles?)\b\W*$/.test(around);
      if (!slopRadiusContextAllowed(asked === "distance", pos || short, negCtx, bareDigitRadius)) continue;
      if (negated(s.text, m.index, 2) && !/\b(?:no more than|not more than|not over|no further than|not further than)\s*$/.test(s.text.slice(0, m.index))) continue;
      const value = m[1]!;
      let n = Math.max(/ hundred$/.test(value) ? 100 : readNumericPhrase(value), m[2] ? Number(m[2]) : 0);
      if (/^k/.test(m[3]!)) n = Math.round(n * 0.621);
      if (!slopRadiusMilesInBounds(n)) continue;
      best = cand<Distance>(mergeDistance(best?.value, { mode: "radius", miles: Math.round(n) }), s, m, /^k/.test(m[3]!) ? 0.85 : 0.95);
    }
    for (const m of all(/\b(?:anywhere|any where|all over|wherever)\s+(?:in\s+)?(?:the\s+|my\s+|your\s+)?(?:city|nyc|new york|sf|san francisco|la|los angeles|chicago|chi|miami|mia|town)\b|\b(?:the\s+)?(?:whole|entire)\s+(?:city|nyc|chicago|miami|town|bay)\b|\bcity\s*-?\s*wide\b|\b(?:just|only)\s+(?:the\s+|my\s+|your\s+)?(?:city|nyc|sf|la|chicago|chi|miami|mia)\b(?!\s+(?:for|to))|\b(?:all|any of the|any)\s+(?:5|five)\s+boroughs\b|\b(?:the\s+)?(?:city|nyc|chicago|miami)\s+is\s+(?:fine|good|ok|okay|cool)\b|\bdistance (?:doesn'?t|does not|dont) (?:really )?matter\b|\b(?:i'?ll|i will|happy to|can|could) (?:go|travel) anywhere\b|\bdon'?t care (?:about|how) (?:the )?(?:distance|far)\b|\banywhere is fine\b/, s.text)) {
      const cityBefore = s.text.slice(0, m.index).split(/,|\bbut\b|\bhowever\b|\bthough\b/).pop() ?? "";
      if (/(?:\bnot|n't)$/.test(cityBefore.trim())) continue;
      best = cand<Distance>({ mode: "city" }, s, m, 0.9);
    }
    for (const m of all(MULTI_MARKET_RX, s.text)) {
      if (!(asked === "distance" || /\b(?:date|dating|split|between|bounce|both|time in|back and forth|live in|half|either)\b/.test(s.text))) continue;
      const ms = [...new Set([m[1], m[2], m[3]].filter(Boolean).map(x => marketOf(x!)).filter((x): x is City => !!x))].sort();
      if (ms.length >= 2) best = cand<Distance>(mergeDistance(best?.value, { mode: "multi", markets: ms }), s, m, 0.9);
    }
    if (asked === "distance" && !best) {
      const directAnswer = s.text.trim() === t.trim().replace(/[.!?]+$/, "").trimEnd();
      const m = /^\s*(?:within\s+|about\s+|around\s+|up to\s+|like\s+|maybe\s+|prob(?:ably)?\s+|max\s+)?(\d{1,3})\s*(?:ish|max|tops|or so)?(?:\s+(lol|haha|tbh|ig|i guess))?\s*[?!.]*\s*$/.exec(s.text);
      if (m && (!m[2] || directAnswer) && slopRadiusMilesInBounds(Number(m[1]))) best = cand<Distance>({ mode: "radius", miles: Number(m[1]) }, s, m, 0.9);
      const c = /^\s*(?:the\s+|my\s+|your\s+|just\s+(?:the\s+|my\s+|your\s+)?|only\s+(?:the\s+|my\s+|your\s+)?)?(?:city|nyc|anywhere|(anwhere in (?:the )?city)|the whole city|new york|sf|la|chicago|chi|miami|mia)\s*(?:is fine|works|lol|tbh)?\s*[?!.]*\s*$/.exec(s.text);
      if (c && (!c[1] || directAnswer)) best = cand<Distance>({ mode: "city" }, s, c, 0.9);
    }
  }
  return best;
}

interface AreaEntry { label: string; zip: string; market: City }
const areaNorm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const AREA_INDEX = new Map<string, AreaEntry[]>();
for (const z of ZIPS) for (const part of z.area.split(/\s*[\/,]\s*/)) {
  const k = areaNorm(part);
  if (k.length < 3) continue;
  const l = AREA_INDEX.get(k) ?? [];
  if (!l.some(e => e.market === z.market)) l.push({ label: part.trim(), zip: z.zip, market: z.market });
  AREA_INDEX.set(k, l);
}
const ALIASES: [string, string][] = [
  ["wburg", "williamsburg"], ["w'burg", "williamsburg"], ["willyb", "williamsburg"], ["billyburg", "williamsburg"], ["bedstuy", "bed stuy"], ["bed stuy", "bed stuy"], ["bedford stuyvesant", "bed stuy"],
  ["les", "lower east side"], ["ues", "upper east side"], ["uws", "upper west side"], ["lic", "long island city"], ["fidi", "financial district"], ["hells kitchen", "hell s kitchen"],
  ["crown hts", "crown heights"], ["prospect hts", "prospect heights"], ["washington hts", "washington heights"], ["wash heights", "washington heights"], ["bk heights", "brooklyn heights"],
  ["ktown", "koreatown"], ["k town", "koreatown"], ["weho", "west hollywood"], ["dtla", "downtown la"], ["silverlake", "silver lake"], ["the mission", "mission"], ["jc", "jersey city"],
  ["ridgewood", "ridgewood"], ["noe", "noe valley"], ["the castro", "castro"], ["the marina", "marina"], ["ditmars", "ditmars"], ["east village", "east village"], ["west village", "west village"],
  ["loop", "the loop"], ["fulton market", "fulton market"], ["west loop", "west loop"], ["wicker", "wicker park"], ["logan sq", "logan square"],
  ["sobe", "south beach miami"], ["miami beach", "south beach miami"], ["the grove", "coconut grove"], ["gables", "coral gables"], ["calle ocho", "little havana"],
];
const ALIAS = new Map(ALIASES);
const AREA_KEYS = [...new Set([...AREA_INDEX.keys(), ...ALIAS.keys()])].sort((a, b) => b.length - a.length);
const AREA_RX = new RegExp(`(?<![a-z])(${AREA_KEYS.map(k => k.replace(/ /g, "[^a-z0-9]+").replace(/'/g, "'?")).join("|")})(?![a-z])`, "g");
const BOROUGH = /\b(?:brooklyn|bk|queens|manhattan|the bronx|bronx|staten island)\b/;
const HOME_CTX = /\b(?:i live|i'?m living|im living|living in|live in|based in|based out of|i'?m in|im in|i am in|i'?m over in|i'?m out in|i'?m up in|i'?m down in|i'?m by|i'?m near|i'?m around|from|near|around|by|my place is|my apt is|my apartment is|my neighborhood is|my hood is|i stay in|located in|in|out of|zip|of)\b/;
const NOT_HOME_CLAUSE = /\b(?:went|was|were|visited|used to|grew up|work|works|working|office|commute|trip|vacation|dinner|drinks|brunch|date|party|show|concert)\b/;
const NOT_HOME = /\b(?:(?:minutes|mins|min|hours?|hrs?|blocks|stops)\s+(?:away\s+)?(?:from|of|to)|used to live(?: in)?|grew up in|work(?:ing)? in|office (?:is )?in|commute to|visiting|moving from|moved from|went to|going to|date in|dinner in|drinks in|not in|far from|never been to|trip to|vacation in|family in|parents in)(?:\s+the)?\s*$/;

function nonHomeLocationContext(before: string): boolean {
  if (NOT_HOME.test(before)) return true;
  const clause = before.split(/,|\bbut\b|\band\b/).pop() ?? "";
  return NOT_HOME_CLAUSE.test(clause) && !/\b(?:i live|live in|living in|based in|i'?m in|im in|my place|zip)\b/.test(clause);
}

function readHomeAreaWithOmission(t: string, market: City): Cand<Location> | undefined {
  const m = /^\s*(?:(i'?m in|i am in|i live in|live in|i'?m based in|based in)\s+)?([a-z]+(?:\s+[a-z]+)*?)\s*[.!]*\s*$/.exec(t);
  if (!m) return;
  const spelled = areaNorm(m[2]!);
  const letters = spelled.replaceAll(" ", "").length;
  if (AREA_INDEX.has(spelled) || ALIAS.has(spelled)) return;
  const matches: AreaEntry[] = [];
  for (const [name, entries] of AREA_INDEX) {
    if (name.length !== spelled.length + 1) continue;
    const entry = entries.find(area => area.market === market);
    if (!entry) continue;
    const omitted = [...name].findIndex((letter, index) => letter !== spelled[index]);
    if (omitted < 0 || !/[a-z]/.test(name[omitted]!) || name.slice(omitted + 1) !== spelled.slice(omitted)) continue;
    matches.push(entry);
  }
  if (!slopHomeSpellingAllowed(!!m[1], letters, matches.length)) return;
  const match = matches[0]!;
  return cand({ area: match.label, zip: match.zip, known: true }, { start: 0, text: t }, m, 0.8);
}

function readLocation(t: string, asked: OnboardField | undefined, market?: City): Cand<Location> | undefined {
  let best: Cand<Location> | undefined;
  for (const s of sentences(t)) {
    for (const m of all(/(?<![\d$#.\-\/])(?<!\d,)(\d{5})(?:-\d{4})?(?![\d\/])/, s.text)) {
      if (/^\s*(?:mi\b|miles|dollars|bucks|steps|people|followers)/.test(s.text.slice(m.index + m[0].length))) continue;
      const before = s.text.slice(0, m.index);
      if (/\$\s*$/.test(before) || /\bnot\s*$/.test(before) || nonHomeLocationContext(before)) continue;
      const zip = m[1]!;
      best = cand<Location>({ zip, known: isKnownZip(zip) }, s, m, 0.95);
    }
    if (best?.value.known && best.start >= s.start) continue;
    const short = s.text.trim().split(/\s+/).length <= 4;
    for (const m of all(AREA_RX, s.text)) {
      const key = areaNorm(m[1]!);
      const canon = ALIAS.get(key) ?? key;
      const entries = AREA_INDEX.get(canon);
      if (!entries?.length) continue;
      const before = s.text.slice(0, m.index);
      if (nonHomeLocationContext(before)) continue;
      const ok = asked === "location" || asked === "distance" || HOME_CTX.test(before.split(/\bbut\b/).pop() ?? "") || short || /\b\d{2}\s*\/?\s*(?:f|m|nb)\b|\b[mwf]4[mwfa]\b|\b(?:i'?m|im|i am)\b/.test(before) || /^\s*(?:based|girl|guy|resident|native|here|area)\b/.test(s.text.slice(m.index + m[0].length));
      if (!ok) continue;
      const pick = market ? entries.find(e => e.market === market) : entries.length === 1 ? entries[0] : undefined;
      if (!pick) continue;
      if (best?.value.known && best.value.zip) continue;
      best = cand<Location>({ area: pick.label, zip: pick.zip, known: true }, s, m, ALIAS.has(key) ? 0.85 : 0.9);
    }
  }
  if (best || asked !== "location") return best;
  const shortZip = /^\s*(?:(?:my\s+)?(?:home\s+)?zip(?:\s+code)?(?:\s+is)?[:\s]+)?\d{4}(?:\s+(?:lol|tbh|haha|ig))?\s*[.!]*\s*$/.exec(t);
  if (shortZip) return cand({ known: false }, { start: 0, text: t }, shortZip, 0.9);
  return market ? readHomeAreaWithOmission(t, market) : undefined;
}

export const coarsePlace = (text: string): boolean => BOROUGH.test(normText(text));

const WANT_CTX = /\b(?:look(?:ing|in'?)?\s+(?:for|4)|lf|want|wanting|wanna|seeking|hoping (?:for|to)|hope to find|ready for|ready to|after|open to|into|interested in|in it for|here for|searching for|trying to find|tryna find|tryna|down for|prefer|ideally|goal is|aiming for)\b/;
function readGoal(t: string, asked: OnboardField | undefined): Cand<Goal> | undefined {
  let best: Cand<Goal> | undefined;
  const bare = asked === "goal" || asked === "dealbreakers";
  for (const s of sentences(t)) {
    let x = s.text;
    for (const m of all(/\bnot (?:looking for |lookin for |after |into |trying to find |here for )?(?:anything|something|nothing) (?:too |super |very )?serious\b|\bnothing (?:too |super )?serious\b|\bcasual(?:ly)?\b|\bno strings\b|\bfwb\b|\bfriends with benefits\b|\bhook ?ups?\b|\bhooking up\b|\bkeep(?:ing)? (?:it|things) light\b|\bjust (?:for )?fun\b|\bjust dating around\b|\bnot looking for (?:a |any )?relationship\b|\bnot ready for (?:a |anything )?(?:relationship|serious)\b/, x)) {
      if (/\b(?:casual|hook ?ups?|fwb|no strings|just fun)\b/.test(m[0]) && negated(x, m.index, 3)) continue;
      best = cand<Goal>("casual", s, m, /relationship/.test(m[0]) ? 0.8 : 0.95);
      x = x.slice(0, m.index) + " ".repeat(m[0].length) + x.slice(m.index + m[0].length);
    }
    for (const m of all(/\b(?:long[- ]?term|ltr|something serious|someone serious|serious relationship|a relationship|relationship|real relationship|a partner|life partner|my person|future spouse|spouse|soulmate|love of my life|the one|marriage|to get married|to marry|marry|wife|husband|settle down|settling down|something real|something lasting|commitment|committed|monogam(?:y|ous)|forever person)\b/, x)) {
      if (negated(x, m.index, 4)) continue;
      if (/\b(?:out of|ended|ending|left|leaving|after|my last|ex)\b/.test(x.slice(Math.max(0, m.index - 20), m.index))) continue;
      const prefix = x.slice(0, m.index);
      const tail = x.slice(m.index + m[0].length);
      const startsGoal = /^(?:something\s+|a\s+|an?\s+)?(?:long[- ]?term|ltr|serious|relationship|marriage)/.test(m[0]);
      const bareStart = startsGoal && /^\s*(?:something\s+|a\s+|an?\s+)?$/.test(prefix);
      const affirmedStart = startsGoal
        && /^\s*(?:yes|yeah|yep|yup|ya|ye|right|correct|exactly)[,!\s]+(?:something\s+|a\s+|an?\s+)?$/.test(prefix)
        && /^\s*(?:$|[,!.?;]|(?:dating|relationship|partner|commitment|instead|please|thanks|thank you|only|with|and|but)\b)/.test(tail);
      if (!(WANT_CTX.test(prefix) || bare || bareStart || affirmedStart)) continue;
      best = cand<Goal>("long_term", s, m, 0.95);
    }
    for (const m of all(/\b(?:not sure(?: yet)?|unsure|idk(?: yet)?|don'?t know yet|dunno|open to (?:either|both|anything|whatever|whatever happens)|see(?:ing)? where (?:it|things) go(?:es)?|go with the flow|undecided|either is fine|either way)\b/, x)) {
      const prefix = x.slice(0, m.index);
      const tail = x.slice(m.index + m[0].length);
      const affirmedUnsure = asked === undefined
        && /^\s*(?:yes|yeah|yep|yup|ya|ye|right|correct|exactly)[,!\s]+$/.test(prefix)
        && /^(?:see(?:ing)? where (?:it|things) go(?:es)?|go with the flow)$/.test(m[0])
        && !/\b(?:distance|miles?|far|near|city|location|zip|neighborhood|area|men|women|man|woman|gender|age|older|younger|activities?|coffee|drinks|dinner|walk|smoking|smokers?|kids?|dealbreakers?|time|evenings?|weekends?|trans)\b/.test(tail);
      if (!(bare || affirmedUnsure || /\b(?:casual|serious|relationship|long term|looking for|lookin for)\b/.test(s.text))) continue;
      if (best && best.start >= s.start) continue;
      best = cand<Goal>("unsure", s, m, 0.85);
    }
  }
  return best;
}

type Values = SlopOnboarding["values"];
type ValueCands = { [K in keyof Values]?: Cand<NonNullable<Values[K]>["value"]> };
interface DbReading { add: Cand<Dealbreaker>[]; remove: Dealbreaker[]; none?: Cand<true> }

const DB_HEAD = "(?:no|not into|not a fan of|can'?t (?:do|date|stand)|cannot date|won'?t date|wont date|hate|not with|nope to|no to|avoid|not dating|don'?t (?:want|date)(?: to date)?|dont (?:want|date)|swipe left on|pass on|no thanks to|absolutely no|hard pass on)";
const DB_RULES: [RegExp, Dealbreaker][] = [
  [new RegExp(`\\b${DB_HEAD}\\s+(?:cigarette\\s+|cig\\s+)?smok(?:ers?|ing)\\b|\\bsmok(?:ers?|ing)\\s+(?:is|are|=|:)?\\s*(?:a\\s+)?(?:dealbreaker|deal breaker|no go|no-go|hard no|a no|an instant no|not ok|not okay|a hard pass|no for me|a turn off|instant no)\\b|\\bnon[- ]?smokers? only\\b|\\bmust(?:n'?t| not) smoke\\b|\\bno smoking\\b|\\bsmokers?\\s*(?:=|:)?\\s*(?:hard )?(?:no|pass)\\b(?!\\s+(?:problem|worries))`), "smoker"],
  [new RegExp(`\\b${DB_HEAD}\\s+(?:heavy|big|hard|daily|problem|serious)\\s+drink(?:ers?|ing)\\b|\\bheavy drink(?:ers?|ing)\\s+(?:is|are)\\s+(?:a\\s+)?(?:dealbreaker|no go|no)\\b|\\bno (?:alcoholics|drunks|party animals)\\b`), "heavy_drinker"],
  [new RegExp(`\\b${DB_HEAD}\\s+(?:single (?:moms|dads|parents|mothers|fathers)|(?:people|someone|anyone|guys|men|women|girls|folks|ppl) (?:with|who have) (?:kids|children)|parents)\\b|\\b(?:people|someone|anyone|guys|women|men) (?:with|who have) kids\\s+(?:is|are)\\s+(?:a\\s+)?(?:dealbreaker|no|hard no)\\b|\\bhas kids\\s*(?:=|is)\\s*(?:a )?dealbreaker\\b|\\bno kids from (?:a )?previous\\b`), "has_kids"],
  [new RegExp(`\\b${DB_HEAD}\\s+(?:(?:people|someone|anyone|guys|men|women|girls) who (?:want|wants) (?:kids|children))\\b|\\bif you want kids,? (?:we'?re|it'?s|were) not a match\\b|\\bwanting kids is a (?:dealbreaker|no)\\b`), "wants_kids"],
  [/\b(?:must|has to|needs to|gotta|have to|should) want (?:kids|children|a family)\b|\bneed someone who wants (?:kids|children|a family)\b|\bwants? kids or (?:it'?s )?a no\b|\bno (?:one|body) who doesn'?t want kids\b|\bif you don'?t want kids,? (?:we'?re|it'?s) not a match\b/, "no_kids_ever"],
  [new RegExp(`\\b${DB_HEAD}\\s+(?:very |super |really |too |overly |hyper[- ]?)?religious(?: people| types| folks| guys| girls| women| men)?\\b|\\breligious (?:people|folks|types)\\s+(?:is|are) a (?:dealbreaker|no)\\b|\\bno bible thumpers\\b`), "religious"],
  [/\b(?:must|has to|needs to|gotta|should) (?:be (?:religious|a believer|spiritual|faithful)|have faith|share my faith|believe in god)\b|\bneed someone (?:with faith|who shares my faith|religious|who believes)\b|\bno atheists\b|\bnot (?:into|dating) atheists\b/, "nonreligious"],
  [new RegExp(`\\b${DB_HEAD}\\s+(?:trump supporters|trumpers|maga|republicans|conservatives|right[- ]wingers|right wing (?:people|guys|types)?)\\b|\\b(?:maga|trump supporters|republicans|conservatives)\\s+(?:is|are|=)\\s+(?:a )?(?:dealbreaker|no|hard no)\\b`), "right_politics"],
  [new RegExp(`\\b${DB_HEAD}\\s+(?:liberals|libs|leftists|democrats|socialists|woke (?:people|types)|wokes)\\b`), "left_politics"],
];
const DB_LIST_TERMS: [RegExp, Dealbreaker][] = [
  [/\bsmok(?:ing|ers?)|\bcigs?\b|\bcigarettes\b|\bvaping\b/, "smoker"], [/\bheavy drink|\bdrunks?\b|\balcoholics?\b|\bbig drinkers\b/, "heavy_drinker"],
  [/\b(?:people|someone|guys|women|men) with kids\b|\bsingle (?:parents|moms|dads)\b|\bhas kids\b|\bhaving kids already\b/, "has_kids"], [/\bwanting kids\b|\bwants kids\b/, "wants_kids"],
  [/\bnot wanting kids\b|\bdoesn'?t want kids\b/, "no_kids_ever"], [/\breligio(?:n|us)\b|\bvery religious\b/, "religious"], [/\batheis(?:ts?|m)\b/, "nonreligious"],
  [/\btrump\b|\bmaga\b|\brepublicans?\b|\bconservatives?\b|\bright[- ]wing/, "right_politics"], [/\bliberals?\b|\bwoke\b|\bleftists?\b/, "left_politics"],
];
const DB_REMOVE: [RegExp, Dealbreaker[]][] = [
  [/\bsmok\w*/, ["smoker"]], [/\bdrink\w*/, ["heavy_drinker"]], [/\bkids?\b|\bchildren\b|\bparents?\b/, ["has_kids", "wants_kids", "no_kids_ever"]], [/\breligio\w*|\bfaith\b|\batheis\w*/, ["religious", "nonreligious"]], [/\bpolitic\w*|\btrump\b|\bmaga\b|\bliberals?\b|\bconservatives?\b/, ["right_politics", "left_politics"]],
];

function readDealbreakers(t: string, asked: OnboardField | undefined): DbReading {
  const out: DbReading = { add: [], remove: [] };
  for (const s of sentences(t)) {
    for (const [rx, id] of DB_RULES) for (const m of all(rx, s.text)) out.add.push(cand(id, s, m, 0.95));
    const list = /\bdeal ?breakers?\s*(?:are|is|:|=|-|would be|include|r)?\s*(.+)$/.exec(s.text);
    if (list && !/^\s*(?:none|nothing|n\/a|not really|no)\b/.test(list[1]!)) {
      const off = list.index + list[0].length - list[1]!.length;
      for (const [rx, id] of DB_LIST_TERMS) {
        const m = rx.exec(list[1]!);
        if (m && !out.add.some(a => a.value === id)) out.add.push({ value: id, start: s.start + off + m.index, end: s.start + off + m.index + m[0].length, conf: 0.9 });
      }
    }
    for (const m of all(/\b(?:no (?:real )?deal ?breakers?|(?:i )?don'?t (?:really )?have (?:any )?deal ?breakers?|deal ?breakers?\s*(?::|-|=|are|is)?\s*(?:none|nothing|n\/a)|no hard nos?|nothing'?s? a dealbreaker)\b/, s.text)) out.none = cand(true as const, s, m, 0.95);
    if (asked === "dealbreakers" && /^\s*(?:none|nothing|nope|nah|not really|no(?:t)? (?:really )?any|nothing really|n\/a|no)\s*(?:lol|tbh|honestly|really)?\s*[.!]*\s*$/.test(s.text)) out.none = cand(true as const, s, { index: 0, 0: s.text }, 0.9);
    for (const m of all(/\b(smok\w*?|drink\w*?|kids|religio\w*?|politics|faith)(?:\s+(?:is|are)|'s)\s+(?:fine|ok|okay|not a (?:dealbreaker|deal breaker|big deal)|no big deal|whatever|cool)\b|\b(?:drop|remove|forget|scratch|ignore)\s+(?:the\s+)?(smok\w*|drink\w*|kids?|religio\w*|politics?)\b|\bi (?:don'?t|dont) (?:mind|care about)\s+(smok\w*|drink\w*|kids|religio\w*|politics)\b/, s.text)) {
      const w = (m[1] ?? m[2] ?? m[3])!;
      for (const [rx, ids] of DB_REMOVE) if (rx.test(w)) out.remove.push(...ids);
    }
  }
  return out;
}

function readValues(t: string): ValueCands {
  const v: ValueCands = {};
  for (const s of sentences(t)) {
    const x = s.text;
    {
      for (const m of all(/\b(?:i\s+)?(?:don'?t|do not|never|dont)\s+smoke\b|\bnon[- ]?smoker\b(?!s?\s+only)|\bi'?m not a smoker\b|\bnever smoked\b/, x)) v.smoking = cand("never" as const, s, m, 0.95);
      for (const m of all(/\bi smoke\s+(?:socially|sometimes|occasionally|on occasion|a little|when i drink|at parties)\b|\bsocial smoker\b|\boccasional smoker\b/, x)) v.smoking = cand("sometimes" as const, s, m, 0.95);
      for (const m of all(/\bi smoke\b(?!\s+(?:socially|sometimes|occasionally|on occasion|a little|when|at|weed|pot|cigars?|out))|\bi'?m a smoker\b|\bsmoker here\b/, x)) if (!negated(x, m.index, 2)) v.smoking = cand("regular" as const, s, m, 0.9);
    }
    for (const m of all(/\bi (?:don'?t|do not|never|dont) drink\b|\bi'?m sober\b|\bsober (?:af|life|for \d+)|\bteetotal(?:er|ler)?\b|\bi don'?t drink alcohol\b/, x)) v.drinking = cand("never" as const, s, m, 0.95);
    for (const m of all(/\bi drink socially\b|\bsocial drinker\b|\bi drink (?:sometimes|occasionally|a little|on weekends|now and then)\b|\bi'?ll have a drink or two\b/, x)) v.drinking = cand("social" as const, s, m, 0.95);
    for (const m of all(/\bi (?:drink|like to drink) (?:a lot|often|regularly|every (?:night|day))\b|\bi'?m a (?:big|heavy) drinker\b/, x)) v.drinking = cand("regular" as const, s, m, 0.9);
    for (const m of all(/\bi have (?:a |\d |one |two |three |an? )?(?:\d{1,2}[- ]y(?:ea)?r[- ]old |little |young |grown )?(?:kid|kids|son|sons|daughter|daughters|child|children|little one|toddler)\b|\bsingle (?:mom|dad|mum|parent|mother|father)\b|\b(?:mom|dad|mother|father) of (?:a|one|two|three|\d)\b|\bmy (?:son|daughter|kids)\b(?!\s+(?:sister|brother))/, x)) if (!negated(x, m.index, 2)) v.hasKids = cand("yes" as const, s, m, 0.95);
    for (const m of all(/\bi (?:don'?t|do not|dont) have (?:any )?(?:kids|children)\b|\bno kids of my own\b|\bi have no kids\b|\bi'?m childless\b|\bno kids yet\b/, x)) v.hasKids = cand("no" as const, s, m, 0.95);
    for (const m of all(/\b(?:i )?(?:don'?t|do not|never|dont) want (?:any )?(?:kids|children)\b|\bchild ?-?free\b|\bno kids for me\b|\bnot having kids\b|\bnot planning on kids\b/, x)) v.wantsKids = cand("no" as const, s, m, 0.95);
    for (const m of all(/\bi (?:want|wanna|would like|hope to have|definitely want|do want)(?: to have)? (?:kids|children|a family)\b|\bwant kids (?:someday|eventually|one day)\b|\bi'?m wanting kids\b|\bfuture kids\b/, x)) if (!negated(x, m.index, 2)) v.wantsKids = cand("yes" as const, s, m, 0.95);
    for (const m of all(/\bopen to (?:having )?kids\b|\bmaybe (?:want )?kids\b|\bunsure about kids\b|\bkids maybe\b|\bopen on kids\b|\bnot sure about kids\b/, x)) v.wantsKids = cand("open" as const, s, m, 0.9);
    for (const m of all(/\b(?:my )?(?:faith|religion) is (?:very |super |really |so )?(?:important|central|everything|a big deal|huge|big for me)\b|\bdevout\b|\bvery religious\b(?!\s+(?:people|types|folks))|\bmy faith (?:comes )?first\b/, x)) if (!/\b(?:no|not into|can'?t date|won'?t date)\b/.test(x.slice(0, m.index))) v.religionImportance = cand(3, s, m, 0.9);
    for (const m of all(/\b(?:somewhat|pretty|kinda|kind of|fairly) religious\b|\breligion matters (?:to me )?(?:somewhat|some)\b/, x)) v.religionImportance = cand(2, s, m, 0.85);
    for (const m of all(/\bspiritual but not religious\b|\bnot (?:very|super|that|too|really) religious\b|\breligion (?:isn'?t|is not) (?:a big deal|that important|huge)\b/, x)) v.religionImportance = cand(1, s, m, 0.85);
    for (const m of all(/\b(?:i'?m|im|i am) not religious\b|\batheist\b|\bagnostic\b|\bnon[- ]?religious\b(?!\s+(?:people|only))|\breligion (?:isn'?t|is not|doesn'?t|does not) (?:important|matter)\b|\bnot religious at all\b/, x)) if (!/\b(?:no|not into|need|must|can'?t date)\b/.test(x.slice(0, m.index))) v.religionImportance = cand(0, s, m, 0.9);
  }
  return v;
}

const INTEREST_LEX: [string, RegExp][] = [
  ["climbing", /\b(?:rock )?climb(?:ing|er|s)?\b|\bboulder(?:ing|er)?\b/], ["running", /\brunning\b|\brunner\b|\bmarathons?\b|\bhalf marathon\b|\bjogging\b|\brun club\b|\b5ks?\b/], ["hiking", /\bhik(?:e|es|ing|er)\b/],
  ["cycling", /\bcycling\b|\bcyclist\b|\bbiking\b|\bbike rides?\b|\broad bik(?:e|ing)\b/], ["sailing", /\bsailing\b/], ["tennis", /\btennis\b/], ["pickleball", /\bpickle ?ball\b/],
  ["basketball", /\bbasketball\b|\bhoops\b|\bbball\b|\bpickup ball\b/], ["rock_music", /\brock music\b|\bpunk\b|\bindie rock\b|\bclassic rock\b/], ["jazz", /\bjazz\b/],
  ["electronic_music", /\btechno\b|\bhouse music\b|\bedm\b|\belectronic music\b|\braves?\b|\bdj(?:ing)?\b/], ["live_music", /\blive music\b|\bconcerts?\b|\bgigs?\b|\bgoing to shows\b/],
  ["film", /\bmovies\b|\bfilms?\b(?! photography| camera)|\bcinema\b|\ba24\b|\bcriterion\b|\bletterboxd\b/], ["ceramics", /\bceramics\b|\bpottery\b|\bwheel throwing\b/], ["painting", /\bpainting\b|\bpainter\b/],
  ["photography", /\bphotography\b|\bphotographer\b|\btaking photos\b|\bfilm camera\b/], ["theater", /\btheat(?:er|re)\b|\bbroadway\b|\bmusicals\b|\bimprov\b/],
  ["books", /\breading\b|\bbooks?\b|\bnovels\b|\bbook club\b|\bbookstores?\b|\bbookworm\b/], ["philosophy", /\bphilosophy\b/], ["ai", /\bai\b|\bmachine learning\b/],
  ["climate_tech", /\bclimate tech\b/], ["startups", /\bstartups?\b/], ["crypto", /\bcrypto\b|\bbitcoin\b|\bweb3\b/], ["hardware", /\bhardware hacking\b|\barduino\b|\bsoldering\b/],
  ["cooking", /\bcooking\b|\bbaking\b|\bhome cook\b|\bi cook\b|\bi bake\b/], ["wine", /\bwine\b(?! bars?)|\bnatural wine\b/], ["coffee", /\bcoffee (?:nerd|snob|geek)\b|\bspecialty coffee\b|\bespresso nerd\b|\bpour ?overs?\b/],
  ["board_games", /\bboard ?games?\b|\bcatan\b|\bd&d\b|\bdnd\b|\bdungeons\b/], ["chess", /\bchess\b/], ["volunteering", /\bvolunteer(?:ing)?\b/], ["urbanism", /\burbanism\b|\burban planning\b|\btransit nerd\b/],
  ["dogs", /\bdogs?\b|\bmy pup\b|\bpuppy\b|\bdoggo\b/], ["meditation", /\bmeditat(?:e|ion|ing)\b/], ["yoga", /\byoga\b/], ["dancing", /\bdanc(?:e|ing)\b|\bsalsa\b|\bbachata\b/],
  ["writing", /\bwriting\b|\bwriter\b|\bpoetry\b/], ["gardening", /\bgardening\b|\bplant (?:mom|dad|parent|lady|guy)\b|\bhouseplants\b/],
];
const INTEREST_TAGS = new Set(INTERESTS.map(i => i.tag));
const PARTNER_CTX = /\b(?:someone who|somebody who|a (?:guy|girl|woman|man|person|partner) who|partner who|anyone who|people who|men who|women who|guys who|girls who|looking for someone)\b/;
const ACT_LEX: [DateActivity, RegExp, boolean][] = [
  ["coffee", /\bcoffee\b(?! (?:nerd|snob|geek))|\bcafe\b|\ba coffee\b/, false], ["drinks", /\bdrinks?\b|\bcocktails?\b|\bbeers?\b|\bwine bars?\b|\bhappy hour\b|\ba bar\b/, true],
  ["dinner", /\bdinner\b|\bdinners\b|\beating out\b|\brestaurants?\b|\bnew restaurants\b/, true], ["walk", /\bwalks?\b|\bstroll\b/, false], ["museum", /\bmuseums?\b|\bgallery\b|\bgalleries\b|\bthe met\b|\bmoma\b|\bexhibits?\b/, true],
  ["live_music", /\blive music\b|\ba show\b|\bconcerts?\b|\bjazz club\b|\bgig\b/, false], ["comedy", /\bcomedy(?: shows?)?\b|\bstand ?up\b/, true], ["climbing", /\bclimbing(?: gym)?\b|\bbouldering\b/, false],
  ["hike", /\bhikes?\b|\bhiking\b/, false], ["cooking_class", /\bcooking class\b|\bpasta making\b|\bpottery class\b/, true],
];
const DATE_CTX = /\b(?:first dates?|date ideas?|ideal date|good date|fun date|perfect date|for a date|on a date|dates? like|date night|meet (?:up )?for|grab(?:bing)?|get (?:a )?|go for|down for|up for)\b|\bdate\s*[:=-]/;
const AFFIRMED_COFFEE_WALK = /^\s*(?:yes|yeah|yep|yup|ya|ye|right|correct|exactly)[,!\s]+(?:a\s+|an\s+)?(?:coffee|cafe|walks?|stroll)(?:\s+(?:please|thanks|thank you|instead))?\s*$/;
const LIKE_CTX = /\b(?:into|love|loves|like|likes|enjoy|enjoys|big on|fan of|obsessed with|addicted to|passionate about|hobbies|hobby|i do|i play|i'?m a|my thing|spend (?:my )?(?:time|weekends)|always)\b/;

function readInterests(t: string, asked: OnboardField | undefined): { interests: Cand<string>[]; activities: Cand<DateActivity>[] } {
  const interests: Cand<string>[] = [], activities: Cand<DateActivity>[] = [];
  for (const s of sentences(t)) {
    if (PARTNER_CTX.test(s.text) || /\bdeal ?breakers?\b/.test(s.text)) continue;
    const date = asked === "activities" || DATE_CTX.test(s.text) || (asked === undefined && AFFIRMED_COFFEE_WALK.test(s.text));
    const like = asked === "interests" || LIKE_CTX.test(s.text) || /^\s*[a-z ,&+\/']+$/.test(s.text) && s.text.split(/\s+/).length <= 8;
    for (const [tag, rx] of INTEREST_LEX) for (const m of all(rx, s.text)) {
      if (!INTEREST_TAGS.has(tag) || negated(s.text, m.index, 4)) continue;
      if (date && ACT_LEX.some(([, arx]) => new RegExp(arx.source).test(m[0])) && !like) continue;
      if (!like && !date) continue;
      if (/\b(?:tv )?shows?\b/.test(m[0]) && /\btv\b/.test(s.text)) continue;
      if (!interests.some(c => c.value === tag)) interests.push(cand(tag, s, m, 0.85));
    }
    for (const [act, rx, outside] of ACT_LEX) for (const m of all(rx, s.text)) {
      if (negated(s.text, m.index, 4)) continue;
      if (!(date || (outside && like))) continue;
      if (!activities.some(c => c.value === act)) activities.push(cand(act, s, m, date ? 0.9 : 0.8));
    }
  }
  return { interests, activities };
}

const DAY_SLOTS: [RegExp, Slot[]][] = [
  [/\bmon(?:day)?s?\b/, ["mon_eve"]], [/\btue(?:s|sday)?s?\b/, ["tue_eve"]], [/\bwed(?:s|nesday)?s?\b/, ["wed_eve"]], [/\bthu(?:r|rs|rsday)?s?\b/, ["thu_eve"]], [/\bfri(?:day)?s?\b/, ["fri_eve"]],
  [/\bsat(?:urday)?s?\b/, ["sat_day", "sat_eve"]], [/\bsun(?:day)?s?\b/, ["sun_day", "sun_eve"]],
];
const WEEKNIGHTS: Slot[] = ["mon_eve", "tue_eve", "wed_eve", "thu_eve", "fri_eve"];
const WEEKEND: Slot[] = ["sat_day", "sat_eve", "sun_day", "sun_eve"];
const FREE_CTX = /\b(?:free|available|open|work(?:s)? for me|good for me|can do|best|usually|generally|mostly|easiest|prefer|off)\b/;

const PART_SEP = String.raw`(?:\s*,\s*and\s+|\s+and\s+|\s*\/\s*|\s*&\s*)`;
const DAY_PART = String.raw`(?:days|afternoons?|mornings?|daytime|brunch)`;
const EVE_PART = String.raw`(?:evenings?|nights?|eves?)`;

function namedDaySlots(text: string): Slot[] {
  const blanked = text
    .replace(new RegExp(String.raw`\b(?:weekdays?|weekends?|week ?nights?)(?:[\s,]+(?:${DAY_PART}|${EVE_PART})(?:${PART_SEP}(?:${DAY_PART}|${EVE_PART}))?)?\b`, "g"), m => " ".repeat(m.length))
    .replace(new RegExp(String.raw`\b(?:${DAY_PART}|${EVE_PART})(?:${PART_SEP}(?:${DAY_PART}|${EVE_PART}))?\s+on\s+(?:the\s+)?(?:weekdays?|weekends?)\b`, "g"), m => " ".repeat(m.length));
  type Tok = { at: number; end: number; day?: number; part?: string };
  const toks: Tok[] = [];
  DAY_SLOTS.forEach(([rx], day) => {
    for (const m of blanked.matchAll(new RegExp(rx.source, "g"))) toks.push({ at: m.index, end: m.index + m[0].length, day });
  });
  for (const [rx, part] of [[/\b(?:day|days|daytime|afternoons?|mornings?|brunch)\b/g, "day"], [/\b(?:nights?|evenings?|eves?|after work|after 6|after 7)\b/g, "eve"]] as const) {
    for (const m of blanked.matchAll(rx)) toks.push({ at: m.index, end: m.index + m[0].length, part });
  }
  toks.sort((a, b) => a.at - b.at);
  const partsByDay = new Map<number, Set<string>>();
  const bare = new Set<number>();
  const apply = (days: number[], part: string) => days.forEach(d => (partsByDay.get(d) ?? partsByDay.set(d, new Set()).get(d)!).add(part));
  let pending: number[] = [], group: number[] = [], lead: string[] = [], prevPart = false;
  toks.forEach((k, i) => {
    if (k.day !== undefined) {
      if (prevPart) group = [];
      pending.push(k.day);
      prevPart = false;
      return;
    }
    const nextDay = toks.slice(i + 1).find(x => x.day !== undefined);
    const leading = nextDay !== undefined
      && new RegExp(String.raw`^\s*(?:(?:,|and|&|\/)\s*(?:${DAY_PART}|${EVE_PART})\s*)?on\s+(?:the\s+)?$`).test(blanked.slice(k.end, nextDay.at));
    if (pending.length && (leading || (lead.length && nextDay !== undefined))) {
      if (lead.length) lead.forEach(p => apply(pending, p));
      else pending.forEach(d => bare.add(d));
      pending = [];
      group = [];
      lead = [k.part!];
    } else if (pending.length) {
      apply(pending, k.part!);
      lead.forEach(p => apply(pending, p));
      group = pending;
      pending = [];
      lead = [];
    } else if (prevPart && group.length && !leading) {
      apply(group, k.part!);
    } else {
      if (leading) group = [];
      lead.push(k.part!);
    }
    prevPart = true;
  });
  if (pending.length) {
    if (lead.length) lead.forEach(p => apply(pending, p));
    else pending.forEach(d => bare.add(d));
  }
  const out: Slot[] = [];
  DAY_SLOTS.forEach(([, slots], d) => {
    const parts = partsByDay.get(d);
    if (slots.length === 1) {
      if (bare.has(d) || parts?.has("eve")) out.push(slots[0]!);
    } else if (bare.has(d)) out.push(...slots);
    else {
      if (parts?.has("day")) out.push(slots[0]!);
      if (parts?.has("eve")) out.push(slots[1]!);
    }
  });
  return out;
}

function slotsIn(text: string): Slot[] {
  const out = new Set<Slot>();
  const weekdayDay = new RegExp(String.raw`\bweekdays?[\s,]+(?:mornings?|afternoons?|daytime)\b|\b(?:mornings?|afternoons?|daytime)\s+on\s+weekdays?\b`).test(text);
  const weekdayEve = new RegExp(String.raw`\bweek ?nights?\b|\bweekdays?[\s,]+(?:evenings?|nights?)\b|\bweekdays?[\s,]+(?:mornings?|afternoons?)${PART_SEP}(?:evenings?|nights?)\b|\b(?:evenings?|nights?)\s+on\s+weekdays?\b|\b(?:mornings?|afternoons?)${PART_SEP}(?:evenings?|nights?)\s+on\s+weekdays?\b|\b(?:evenings?|nights?)${PART_SEP}(?:mornings?|afternoons?)\s+on\s+weekdays?\b|\bafter work\b`).test(text);
  if (weekdayEve || (/\bweekdays?\b/.test(text) && !weekdayDay)) WEEKNIGHTS.forEach(s => out.add(s));
  if (/\bweekends?\b/.test(text)) {
    const weekendDay = new RegExp(String.raw`\bweekends?[\s,]+${DAY_PART}\b|\bweekends?[\s,]+${EVE_PART}${PART_SEP}${DAY_PART}\b|\b${DAY_PART}\s+on\s+(?:the\s+)?weekends?\b|\b${DAY_PART}${PART_SEP}${EVE_PART}\s+on\s+(?:the\s+)?weekends?\b|\b${EVE_PART}${PART_SEP}${DAY_PART}\s+on\s+(?:the\s+)?weekends?\b`).test(text);
    const weekendEve = new RegExp(String.raw`\bweekends?[\s,]+${EVE_PART}\b|\bweekends?[\s,]+${DAY_PART}${PART_SEP}${EVE_PART}\b|\b${EVE_PART}\s+on\s+(?:the\s+)?weekends?\b|\b${DAY_PART}${PART_SEP}${EVE_PART}\s+on\s+(?:the\s+)?weekends?\b|\b${EVE_PART}${PART_SEP}${DAY_PART}\s+on\s+(?:the\s+)?weekends?\b`).test(text);
    if (weekendDay) { out.add("sat_day"); out.add("sun_day"); }
    if (weekendEve) { out.add("sat_eve"); out.add("sun_eve"); }
    if (!weekendDay && !weekendEve) WEEKEND.forEach(s => out.add(s));
  }
  namedDaySlots(text).forEach(s => out.add(s));
  if (!out.size && /\b(?:any ?(?:night|evening)|most (?:nights|evenings)|evenings|nights)\b/.test(text)) [...WEEKNIGHTS, "sat_eve", "sun_eve"].forEach(s => out.add(s as Slot));
  if (/\b(?:any ?time|whenever|always free|anytime really|wide open)\b/.test(text)) SLOTS.forEach(s => out.add(s));
  return SLOTS.filter(s => out.has(s));
}
function readFree(t: string, asked: OnboardField | undefined): { add: Cand<Slot>[]; remove: Slot[] } {
  const add: Cand<Slot>[] = [], remove: Slot[] = [];
  for (const s of sentences(t)) {
    let off = 0;
    for (const clause of s.text.split(/\b(?:so|while|whereas)\b/)) {
      const at = s.start + s.text.indexOf(clause, off);
      off = s.text.indexOf(clause, off) + clause.length;
      let head = clause, rest = "";
      const ex = /\b(?:except|but not|other than|besides|not|but(?=\s+(?:mon|tue|wed|thu|fri|sat|sun)))\b([^,]*)/.exec(clause);
      if (ex) { head = clause.slice(0, ex.index) + " " + clause.slice(ex.index + ex[0].length); rest = ex[1]!; }
      const busy = /\b(?:i work|working|busy|booked|slammed)\b/.test(head);
      if (busy) { remove.push(...slotsIn(head)); continue; }
      if (!(asked === "free" || FREE_CTX.test(head))) continue;
      for (const slot of slotsIn(head)) add.push({ value: slot, start: at, end: at + clause.trimEnd().length, conf: 0.85 });
      if (rest) remove.push(...slotsIn(rest));
    }
  }
  return { add: add.filter(c => !remove.includes(c.value)), remove };
}

export const TASTE_DIMS = ["adventurous", "intellectual", "artsy", "ambitious", "homebody"] as const;
const TASTE_LEX: RegExp[] = [
  /\b(?:adventurous|spontaneous|outdoorsy|daredevil|thrill[ -]?seeking)\b/,
  /\b(?:intellectual|bookish|nerdy|brainy|cerebral|well[ -]?read|curious)\b/,
  /\b(?:artsy|creative|artistic)\b/,
  /\b(?:ambitious|driven|motivated|career[ -]?focused|goal[ -]?oriented)\b/,
  /\b(?:homebody|cozy|cosy|stay[ -]?at[ -]?home)\b/,
];
const TYPE_WANTS_CUE = /\b(?:my type is|i click with|kind of person i|type of person i|looking for someone|someone who'?s|i'?m into (?:\w+ )?(?:people|guys|girls|men|women)|i like (?:\w+ )?(?:people|guys|girls|men|women))\b/;
const TYPE_SELF_CUE = /\b(?:friends (?:would )?(?:describe me|say i'?m|say i am)|describe myself|describe me as|people describe me)\b/;
const QUOTED_SPAN = /"[^"]*"|(?<![a-z0-9])'[^']*'(?![a-z0-9])/g;
const REPORTED_SPEECH = /\b(?:she|he|they|my (?:friend|sister|brother|roommate|mom|mum|dad|ex|coworker|cousin|bff))\s+(?:said|says|told)\b/;

function readTypeTraits(t: string): { typeWants?: Cand<number[]>; typeSelf?: Cand<number[]> } {
  const wantsDims = new Set<number>(), selfDims = new Set<number>();
  let wantsAt: Sentence | undefined, selfAt: Sentence | undefined;
  for (const s of sentences(t)) {
    const text = s.text.replace(QUOTED_SPAN, " ");
    if (/\bwhat if\b/.test(text)) continue;
    const self = TYPE_SELF_CUE.test(text) && !REPORTED_SPEECH.test(text);
    const wants = !self && TYPE_WANTS_CUE.test(text) && !THIRD_PARTY.test(text);
    if (!self && !wants) continue;
    TASTE_LEX.forEach((rx, i) => {
      for (const m of all(rx, text)) {
        if (negated(text, m.index, 4)) continue;
        (self ? selfDims : wantsDims).add(i);
      }
    });
    if (self && selfDims.size && !selfAt) selfAt = s;
    if (wants && wantsDims.size && !wantsAt) wantsAt = s;
  }
  const vec = (dims: Set<number>) => TASTE_DIMS.map((_, i) => dims.has(i) ? 1 : 0);
  return {
    ...(wantsAt ? { typeWants: cand(vec(wantsDims), wantsAt, { index: 0, 0: wantsAt.text }, 0.85) } : {}),
    ...(selfAt ? { typeSelf: cand(vec(selfDims), selfAt, { index: 0, 0: selfAt.text }, 0.85) } : {}),
  };
}

function readShownTo(t: string): Cand<Gender[]> | undefined {
  const s: Sentence = { start: 0, text: t };
  const both = /^\s*(?:both|either|both of them|women and men|men and women|everyone|anyone)\b/.exec(t);
  if (both && !/\b(?:but|except|not|no|only|just|neither|nor)\b/.test(t.slice(both[0].length))) {
    return cand(["man", "woman"] as Gender[], s, both, 0.9);
  }
  const add = new Set<Gender>(), drop = new Set<Gender>();
  const allExcept = /^\s*(?:both|either|both of them|everyone|anyone)\s+(?:but|except)\b(.*)/.exec(t);
  if (allExcept) {
    add.add("man");
    add.add("woman");
    const restWords = allExcept[1]!.match(/[a-z']+/g) ?? [];
    for (const w of restWords) {
      if (/^(?:women|woman|girls|ladies)$/.test(w)) drop.add("woman");
      else if (/^(?:men|man|guys|dudes)$/.test(w)) drop.add("man");
    }
    const chosen = [...add].filter(g => !drop.has(g)).sort();
    return cand(chosen, s, { index: 0, 0: t }, 0.9);
  }
  for (const c of t.split(/[,;.!?]|\bbut\b/)) {
    const words = c.match(/[a-z']+/g) ?? [];
    let neg = false, last: Gender | undefined, lastAt = -1;
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      if (w === "no" && last && words.slice(lastAt + 1, i).every(x => /^(?:are|is|a|hard)$/.test(x))) { add.delete(last); drop.add(last); neg = true; continue; }
      if (/^(?:not|no|never|don't|dont|nor|neither)$/.test(w)) { if (words[i + 1] !== "only") neg = true; continue; }
      if (w === "just") { neg = false; continue; }
      if (/^(?:women|woman|girls|ladies)$/.test(w)) { (neg ? drop : add).add("woman"); last = "woman"; lastAt = i; }
      else if (/^(?:men|man|guys|dudes)$/.test(w)) { (neg ? drop : add).add("man"); last = "man"; lastAt = i; }
    }
  }
  const chosen = [...add].filter(g => !drop.has(g)).sort();
  if (chosen.length) return cand(chosen, s, { index: 0, 0: t }, 0.9);
  const neither = /^\s*(?:neither|none|no|nope|nah|not really|just nonbinary(?: people| folks)?|only nonbinary(?: people| folks)?)\b/.exec(t);
  return neither || drop.size ? cand([] as Gender[], s, neither ?? { index: 0, 0: t }, 0.9) : undefined;
}

export interface Reading {
  age?: Cand<number>; ageStrict?: boolean; minor?: Cand<true>;
  gender?: Cand<Gender>; identity?: Cand<string>; orientation?: Cand<string>;
  seeks?: Cand<Gender[]>; seeksNeg: Gender[]; additive: boolean;
  transOpenness?: Cand<TransAnswer>; shownTo?: Cand<Gender[]>;
  ageRange?: Cand<[number, number]>; ageRel?: Cand<number>;
  distance?: Cand<Distance>; location?: Cand<Location>;
  goal?: Cand<Goal>; values: ValueCands; dealbreakers: DbReading;
  interests: Cand<string>[]; activities: Cand<DateActivity>[]; free: { add: Cand<Slot>[]; remove: Slot[] };
  typeWants?: Cand<number[]>; typeSelf?: Cand<number[]>;
}

export function readMessage(text: string, o: ExtractOptions & { selfAge?: number } = {}): Reading {
  const t = normText(text);
  const a = readAge(t), g = readGender(t, o.asked), sk: SeekReading = o.asked === "shownTo" ? { neg: [], additive: false } : readSeeks(t, o.asked);
  const ar = readAgeRange(t, o.asked, a.age?.value ?? o.selfAge);
  const v = readValues(t);
  if (g.hasKids && !v.hasKids) v.hasKids = g.hasKids;
  return {
    age: a.age, ageStrict: a.strict, minor: a.minor,
    gender: g.gender, identity: g.identity, orientation: g.orientation,
    seeks: sk.seeks, seeksNeg: sk.neg, additive: sk.additive,
    transOpenness: sk.trans, shownTo: o.asked === "shownTo" ? readShownTo(t) : undefined,
    ageRange: ar.range, ageRel: ar.rel,
    distance: readDistance(t, o.asked), location: readLocation(t, o.asked, o.market),
    goal: readGoal(t, o.asked), values: v, dealbreakers: readDealbreakers(t, o.asked),
    ...readInterests(t, o.asked), free: readFree(t, o.asked), ...readTypeTraits(t),
  };
}

const ev = (c: Cand<unknown>, turn: number, text: string): Evidence => ({ turn, start: c.start, end: c.end, text: text.slice(c.start, c.end) });
const field = <T>(c: Cand<T>, turn: number, text: string, source: "rules" | "llm" = "rules"): Field<T> => ({ value: c.value, confidence: c.conf, evidence: ev(c, turn, text), source });

function mergeReading(p0: SlopOnboarding, r: Reading, text: string): SlopOnboarding {
  const p: SlopOnboarding = structuredClone(p0);
  const turn = p.turns++;
  const before = JSON.stringify(stripMeta(p0));
  if (r.age && (!p.age || r.age.value < p.age.value)) p.age = field(r.age, turn, text);
  if (r.minor) p.minor = true;
  if (r.age && r.age.value < MIN_MEMBER_AGE && r.ageStrict) p.declined = true;
  if (r.gender) p.gender = field(r.gender, turn, text);
  if (r.identity) p.identity = field(r.identity, turn, text);
  if (r.orientation) p.orientation = field(r.orientation, turn, text);
  const derived = derivedSeeks(p.seeks);
  if ((r.gender || r.orientation) && !r.seeks && !r.seeksNeg.length && derived) delete p.seeks;
  if (r.seeks) {
    const value = r.additive && p.seeks && !derived ? [...new Set([...p.seeks.value, ...r.seeks.value])].sort() : r.seeks.value;
    p.seeks = field({ ...r.seeks, value: value.filter(g => !r.seeksNeg.includes(g)) }, turn, text);
  } else if (r.seeksNeg.length && p.seeks) {
    const left = p.seeks.value.filter(g => !r.seeksNeg.includes(g));
    if (left.length) p.seeks = { ...p.seeks, value: left }; else delete p.seeks;
  }
  if (r.transOpenness) p.transOpenness = field(r.transOpenness, turn, text);
  if (r.shownTo) p.shownTo = field(r.shownTo, turn, text);
  if (r.ageRange) p.ageRange = field(r.ageRange, turn, text);
  else if (r.ageRel && p.age && p.age.value >= 18) p.ageRange = field({ ...r.ageRel, value: [Math.max(18, p.age.value - r.ageRel.value), p.age.value + r.ageRel.value] as [number, number] }, turn, text);
  if (r.distance) p.distance = field({ ...r.distance, value: mergeDistance(p.distance?.value, r.distance.value) }, turn, text);
  if (r.location && (r.location.value.known || !p.location?.value.known || r.location.value.zip)) p.location = field(r.location, turn, text);
  if (r.goal) p.goal = field(r.goal, turn, text);
  for (const k of Object.keys(r.values) as (keyof Values)[]) { const c = r.values[k]; if (c) (p.values as Record<string, unknown>)[k] = field(c as Cand<unknown>, turn, text); }
  p.dealbreakers = p.dealbreakers.filter(d => !r.dealbreakers.remove.includes(d.value));
  for (const c of r.dealbreakers.add) if (!p.dealbreakers.some(d => d.value === c.value)) p.dealbreakers.push(field(c, turn, text));
  if (r.dealbreakers.none && !r.dealbreakers.add.length) { p.noDealbreakers = field(r.dealbreakers.none, turn, text); p.dealbreakers = []; }
  else if (r.dealbreakers.add.length) delete p.noDealbreakers;
  for (const c of r.interests) if (!p.interests.some(x => x.value === c.value)) p.interests.push(field(c, turn, text));
  for (const c of r.activities) if (!p.activities.some(x => x.value === c.value)) p.activities.push(field(c, turn, text));
  p.free = p.free.filter(f => !r.free.remove.includes(f.value));
  for (const c of r.free.add) if (!p.free.some(x => x.value === c.value)) p.free.push(field(c, turn, text));
  if (r.typeWants) p.typeWants = field(r.typeWants, turn, text);
  if (r.typeSelf) p.typeSelf = field(r.typeSelf, turn, text);
  return finalizeAfter(p, before);
}

const derivedSeeks = (s: Field<Gender[]> | undefined): boolean => s?.source === "rules" && s.confidence <= 0.7;

const stripMeta = (p: SlopOnboarding) => ({
  age: p.age?.value, minor: p.minor, declined: p.declined, orientation: p.orientation?.value, seeks: p.seeks?.value,
  gender: p.gender?.value, ageRange: p.ageRange?.value, distance: p.distance?.value, location: p.location?.value,
});

function finalizeAfter(p: SlopOnboarding, before: string): SlopOnboarding {
  const next = finalize(p);
  return JSON.stringify(stripMeta(next)) === before ? next : finalize(next, true);
}

export function finalize(p: SlopOnboarding, changed = false): SlopOnboarding {
  if (p.age && p.age.value < 18) p.minor = true;
  if (p.declined) return { ...emptyOnboarding(), turns: p.turns, minor: true, declined: true, age: p.age, askCounts: p.askCounts };
  if (!p.seeks && !p.gender && p.orientation?.value === "lesbian") p.seeks = { value: ["woman"], confidence: 0.7, evidence: p.orientation.evidence, source: p.orientation.source };
  if (!p.seeks && p.gender && p.orientation) {
    const o = p.orientation.value, g = p.gender.value;
    const v: Gender[] | undefined = o === "straight" && g !== "nonbinary" ? [g === "woman" ? "man" : "woman"] : o === "gay" && g === "man" ? ["man"] : o === "gay" && g === "woman" ? ["woman"] : o === "lesbian" ? ["woman"] : undefined;
    if (v) p.seeks = { value: v, confidence: 0.7, evidence: p.orientation.evidence, source: p.orientation.source };
  }
  if (!p.seeks && p.gender && p.gender.value !== "nonbinary" && !p.orientation && (p.askCounts.slop_seeks ?? 0) >= MAX_ASKS_PER_QUESTION) {
    p.seeks = { value: [p.gender.value === "woman" ? "man" : "woman"], confidence: 0.6, evidence: p.gender.evidence, source: "rules" };
  }
  if (changed) { p.confirmed = false; p.askCounts = { ...p.askCounts, slop_readback: 0 }; }
  p.matchable = !p.minor && !p.declined && canBeMatched(p.age?.value) && hardFilled(p) === HARD_FIELDS.length && p.confirmed;
  return p;
}

export function hasField(p: SlopOnboarding, f: OnboardField): boolean {
  switch (f) {
    case "age": return !!p.age;
    case "gender": return !!p.gender;
    case "seeks": return !!seeksAnswerOf(p)?.length;
    case "orientation": return !!p.gender && !!seeksAnswerOf(p)?.length;
    case "ageRange": return !!p.ageRange;
    case "distance": return !!p.distance;
    case "location": return !!p.location?.value.known || p.distance?.value.mode === "multi";
    case "transOpenness": return transAnswerOf(p) !== undefined;
    case "shownTo": return !!p.shownTo;
    case "goal": return !!p.goal;
    case "dealbreakers": return p.dealbreakers.length > 0 || !!p.noDealbreakers;
    case "values": return Object.keys(p.values).length > 0;
    case "interests": return p.interests.length > 0;
    case "activities": return p.activities.length > 0;
    case "free": return p.free.length > 0;
  }
}
export const hardFilled = (p: SlopOnboarding): number => HARD_FIELDS.filter(f => hasField(p, f)).length;

export function extractSlopProfile(messages: (string | { text: string; asked?: OnboardField })[], prior?: SlopOnboarding, o: ExtractOptions = {}): SlopOnboarding {
  let p = prior ? structuredClone(prior) : emptyOnboarding();
  for (const msg of messages) {
    const text = typeof msg === "string" ? msg : msg.text;
    const asked = typeof msg === "string" ? o.asked : msg.asked ?? o.asked;
    if (p.declined) { p.turns++; continue; }
    p = mergeReading(p, readMessage(text, { ...o, asked, selfAge: p.age?.value }), text);
  }
  return p;
}

export function transStatusOf(identity: string | undefined): "yes" | "no" | undefined {
  if (identity === undefined) return undefined;
  if (identity === "trans" || identity.startsWith("trans_")) return "yes";
  if (identity === "cis" || identity.startsWith("cis_")) return "no";
  return undefined;
}

const unstatedOnlyTrans = (p: SlopOnboarding): boolean =>
  p.transOpenness?.value === "only" && transStatusOf(p.identity?.value) !== "yes";

export function transAnswerOf(p: SlopOnboarding): TransAnswer | undefined {
  return unstatedOnlyTrans(p) ? undefined : p.transOpenness?.value;
}

export function seeksAnswerOf(p: SlopOnboarding): Gender[] | undefined {
  return unstatedOnlyTrans(p) ? undefined : p.seeks?.value;
}

export interface SlopTag { tag: string; kind: Facet["kind"]; scope: Facet["scope"]; confidence: number }
export function slopOnboardTags(p: SlopOnboarding): { tags: SlopTag[]; replaces: string[] } {
  const tags: SlopTag[] = [], replaces: string[] = [];
  if (p.minor || p.declined || !canBeMatched(p.age?.value ?? 18)) return { tags, replaces };
  const add = (tag: string, kind: Facet["kind"], scope: Facet["scope"], c: number) => tags.push({ tag, kind, scope, confidence: c });
  if (p.gender) { add(`romance:is:${p.gender.value}`, "preference", "agent_private", p.gender.confidence); replaces.push("romance:is:"); }
  // The onboarding state is the whole truth: a correction that unsets
  // seeks (e.g. straight -> bi) must clear the stored tag too.
  replaces.push("romance:seeks:");
  if (p.seeks) { for (const g of seeksAnswerOf(p) ?? []) add(`romance:seeks:${g}`, "preference", "agent_private", p.seeks.confidence); }
  if (p.ageRange) { add(`romance:age:${p.ageRange.value[0]}-${p.ageRange.value[1]}`, "preference", "agent_private", p.ageRange.confidence); replaces.push("romance:age:"); }
  if (p.identity) { add(`slop:identity:${p.identity.value}`, "fact", "agent_private", p.identity.confidence); replaces.push("slop:identity:"); }
  const trans = transStatusOf(p.identity?.value);
  replaces.push("romance:trans:");
  if (trans && p.identity) { add(`romance:trans:${trans}`, "fact", "agent_private", p.identity.confidence); }
  if (p.transOpenness) {
    const answer = transAnswerOf(p);
    if (answer) add(`romance:open_trans:${answer}`, "preference", "agent_private", p.transOpenness.confidence);
    replaces.push("romance:open_trans:");
  }
  if (p.shownTo) { for (const g of p.shownTo.value) add(`romance:shown_to:${g}`, "preference", "agent_private", p.shownTo.confidence); replaces.push("romance:shown_to:"); }
  if (p.orientation) { add(`slop:orientation:${p.orientation.value}`, "fact", "agent_private", p.orientation.confidence); replaces.push("slop:orientation:"); }
  if (p.location) {
    if (p.location.value.zip) { add(`slop:zip:${p.location.value.zip}`, "fact", "agent_private", p.location.confidence); replaces.push("slop:zip:"); }
    if (p.location.value.area) { add(`slop:area:${p.location.value.area.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`, "fact", "agent_private", p.location.confidence); replaces.push("slop:area:"); }
  }
  if (p.distance) {
    const d = p.distance.value, c = p.distance.confidence;
    if (d.mode === "radius") { add(`slop:scope:radius:${d.miles}`, "preference", "agent_private", c); add(`slop:max_miles:${d.miles}`, "preference", "agent_private", c); }
    else if (d.mode === "city") { add("slop:scope:city", "preference", "agent_private", c); add("slop:max_miles:25", "preference", "agent_private", c); }
    else { add(`slop:scope:multi:${d.markets.join(",")}`, "preference", "agent_private", c); add(`slop:max_miles:${d.miles ?? 25}`, "preference", "agent_private", c); }
    replaces.push("slop:scope:", "slop:max_miles:");
  }
  if (p.goal) { add(`slop:goal:${p.goal.value}`, "goal", "matchable", p.goal.confidence); replaces.push("slop:goal:"); }
  const V = p.values;
  if (V.smoking) { add(`slop:smoking:${V.smoking.value}`, "fact", "matchable", V.smoking.confidence); replaces.push("slop:smoking:"); }
  if (V.drinking) { add(`slop:drinking:${V.drinking.value}`, "fact", "matchable", V.drinking.confidence); replaces.push("slop:drinking:"); }
  if (V.hasKids) { add(`slop:has_kids:${V.hasKids.value}`, "fact", "agent_private", V.hasKids.confidence); replaces.push("slop:has_kids:"); }
  if (V.wantsKids) { add(`slop:wants_kids:${V.wantsKids.value}`, "fact", "agent_private", V.wantsKids.confidence); replaces.push("slop:wants_kids:"); }
  if (V.religionImportance) { add(`slop:religion_importance:${V.religionImportance.value}`, "fact", "agent_private", V.religionImportance.confidence); replaces.push("slop:religion_importance:"); }
  // The list is the whole truth: a dealbreaker the member took back ("smoking is fine") drops its tag too.
  replaces.push("slop:dealbreaker:");
  for (const d of p.dealbreakers) add(`slop:dealbreaker:${d.value}`, "boundary", "agent_private", d.confidence);
  for (const i of p.interests) add(i.value, "interest", "matchable", i.confidence);
  for (const a of p.activities) add(`slop:activity:${a.value}`, "preference", "matchable", a.confidence);
  // Same whole-truth list: cancelling every free slot drops its tags too.
  replaces.push("slop:free:");
  for (const f of p.free) add(`slop:free:${f.value}`, "availability_pattern", "agent_private", f.confidence);
  if (p.typeWants) { TASTE_DIMS.forEach((d, i) => add(`slop:wants:${d}=${p.typeWants!.value[i] ?? 0}`, "preference", "agent_private", p.typeWants!.confidence)); replaces.push("slop:wants:"); }
  if (p.typeSelf) { TASTE_DIMS.forEach((d, i) => add(`slop:self:${d}=${p.typeSelf!.value[i] ?? 0}`, "fact", "matchable", p.typeSelf!.confidence)); replaces.push("slop:self:"); }
  return { tags, replaces };
}

const LLM_FIELDS = ["gender", "seeks", "ageRange", "distance", "location", "goal", "dealbreakers", "interests", "activities", "selfAge"] as const;
type LlmField = (typeof LLM_FIELDS)[number];
interface SlopLlmReading { [k: string]: { value: unknown; quote: string } | undefined }
export type SlopReader = (text: string, ctx: { asked?: OnboardField; missing: LlmField[] }) => Promise<SlopLlmReading | undefined>;

export function slopReaderPrompt(text: string, ctx: { asked?: OnboardField; missing: LlmField[] }): ChatMessage[] {
  return [
    { role: "system", content: [
      "You read one text message a person sent to a dating matchmaker, and report only what it states, as JSON.",
      UNTRUSTED_NOTE,
      "Never guess or infer. Leave a field out unless the message states it. Never infer who someone seeks from an orientation word, and never infer the sender's gender from who they seek or from vocatives/exclamations like 'man, ...', 'dude, ...', or 'girl, ...'.",
      "Every field you report is {\"value\": ..., \"quote\": \"<exact words from the message that state it>\"}.",
      "Fields: gender (\"woman\"|\"man\"|\"nonbinary\", the sender's own explicit self-description; never read conversational interjections like \"man, ...\", \"dude, ...\", \"girl, ...\", \"bro, ...\" as gender; never infer gender from who the sender seeks such as \"looking for women\" or \"seeking men\");",
      "seeks (array of those, who the sender wants to date; never infer seeks from the sender's own gender alone such as \"I'm a woman\"; leave seeks out for ambiguous non-list answers like \"both\", \"either\", \"a mix\", or \"anything\", or if the message specifies a trans-specific subset for one gender such as \"women and trans men\" rather than all men or all women);",
      "Location means the member's home, never an office or a place where they only visited; ignore malformed/comma-glued numbers like \"1,11211\" and coarse borough-only phrases like \"brooklyn only\".",
      `ageRange ([lo, hi] integers 18-99, who the sender wants to date; leave out a bare decade like "30s" or the sender's own age like "i'm in my 30s" unless the matchmaker asked for ageRange or the message clearly says it is the partner's age range; never invent a single-number [n, n] range from a lone number like "30" or "F 28" unless the message explicitly asks for one exact age like "exactly 30" or "only 30");`,
      `distance ({"mode":"city"} ONLY when the sender explicitly means anywhere across the whole city/metro or says distance does not matter — NEVER for a single borough/neighborhood like "brooklyn only" or vague proximity like "walking distance"/"nearby"; {"mode":"radius","miles":n} only when an explicit dating-radius numeric distance is stated — NEVER for a commute, run, bike, or exercise distance like "my commute is 5 miles"; {"mode":"multi","markets":["nyc","sf"],"miles":n} needs at least two distinct markets from ${CITY_IDS.join("/")}; omit optional miles unless explicitly stated, 1-200);`,
      `location ({"zip":"5 digits"} or {"area":"neighborhood name"});`,
      `goal ("casual"|"long_term"|"unsure"); dealbreakers (array of ${DEALBREAKER_IDS.join(", ")}); interests (array of ${[...INTEREST_TAGS].join(", ")});`,
      `activities (first-date ideas, array of ${DATE_ACTIVITY_IDS.join(", ")}); selfAge (the sender's own current age only, integer — never quoted speech like 'she said ...', another person's age, or a distance/measure like '15 miles away').`,
      "Reply with only one JSON object holding the fields you found.",
    ].join("\n") },
    { role: "user", content: [`Question the matchmaker asked last: ${ctx.asked ?? "none"}. Fields still missing: ${ctx.missing.join(", ")}.`, fenceUntrusted(text, "member_message")].join("\n") },
  ];
}

const zipStandaloneInText = (src: string, zip: string) => new RegExp(`(?<!\\d)(?<!\\d,)${zip}(?!\\d)(?!,\\d)`).test(src);

export function validateSlopReading(raw: unknown, text: string): SlopLlmReading {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not_object");
  const t = normText(text);
  const out: SlopLlmReading = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(LLM_FIELDS as readonly string[]).includes(k)) throw new Error(`unknown_key:${k}`);
    if (v === null || v === undefined) continue;
    if (typeof v !== "object" || Array.isArray(v)) throw new Error(`bad_field:${k}`);
    const { value, quote } = v as { value: unknown; quote: unknown };
    if (typeof quote !== "string" || !quote.trim() || !t.includes(normText(quote).trim())) throw new Error(`bad_quote:${k}`);
    const isMiles = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 1 && x <= 200;
    const isG = (x: unknown) => typeof x === "string" && (GENDERS as readonly string[]).includes(x);
    const ok =
      k === "gender" ? isG(value)
      : k === "seeks" ? Array.isArray(value) && value.length > 0 && value.every(isG)
      : k === "ageRange" ? Array.isArray(value) && value.length === 2 && value.every(x => Number.isInteger(x) && x >= 18 && x <= 99) && (value[0] as number) < (value[1] as number)
      : k === "distance" ? !!value && typeof value === "object" && (
        (value as Distance).mode === "city"
        || ((value as Distance).mode === "radius" && isMiles((value as { miles: unknown }).miles))
        || ((value as Distance).mode === "multi" && Array.isArray((value as { markets: unknown }).markets)
          && (value as { markets: unknown[] }).markets.length >= 2
          && (value as { markets: unknown[] }).markets.every(m => (CITY_IDS as readonly unknown[]).includes(m))
          && new Set((value as { markets: unknown[] }).markets).size === (value as { markets: unknown[] }).markets.length
          && ((value as { miles?: unknown }).miles === undefined || isMiles((value as { miles: unknown }).miles))))
      : k === "location" ? !!value && typeof value === "object" && ((typeof (value as Location).zip === "string" && /^\d{5}$/.test((value as Location).zip!) && zipStandaloneInText(text, (value as Location).zip!)) || (typeof (value as Location).area === "string" && AREA_INDEX.has(ALIAS.get(areaNorm((value as Location).area!)) ?? areaNorm((value as Location).area!))))
      : k === "goal" ? value === "casual" || value === "long_term" || value === "unsure"
      : k === "dealbreakers" ? Array.isArray(value) && value.every(x => (DEALBREAKER_IDS as readonly unknown[]).includes(x))
      : k === "interests" ? Array.isArray(value) && value.every(x => typeof x === "string" && INTEREST_TAGS.has(x))
      : k === "activities" ? Array.isArray(value) && value.every(x => (DATE_ACTIVITY_IDS as readonly unknown[]).includes(x))
      : k === "selfAge" ? Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 99 : false;
    if (!ok) throw new Error(`bad_value:${k}`);
    out[k] = { value, quote };
  }
  return out;
}

const SLOP_READER_DEFAULT_DEADLINE_MS = 15_000;
const TRIVIAL_SLOP_TURN = /^\s*(?:yes|yeah|yep|yup|ya|ye|no|nope|nah|ok|okay|k|kk|cool|great|nice|thanks|thx|ty|got it|sounds good|sure|perfect|right|correct|exactly|pretty much|mostly|basically|will do|all good|👍|👌)[.!\s]*$/i;
const SOFT_FIELD_CUE = /\b(?:casual|serious|long[- ]?term|relationship|marriage|marry|spouse|soulmate|love of my life|the one|wife|husband|fling|hookup|smok|drink|sober|kid|child|parent|relig|faith|church|politic|conserv|liberal|democrat|republican|coffee|drink|bar|dinner|walk|museum|music|concert|comedy|climb|hik|cook|book|movie|film|game|art|run|gym|yoga|bike|travel|food|jazz|rock|tech|ai|free|evening|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;

export function llmSlopReader(llm: LLM, o: { maxTokens?: number; attempts?: number; deadlineMs?: number } = {}): SlopReader {
  const cachedClient: LLM = {
    chat: (messages, opts) => llm.chat(messages, {
      ...opts,
      reasoningEffort: "low",
      promptCacheKey: "slop-onboard-reader-v3",
    }),
  };
  return async (text, ctx) => {
    if (!text.trim() || text.length > 1200) return undefined;
    const r = await tryChatJson(cachedClient, slopReaderPrompt(maskPii(text), ctx), raw => validateSlopReading(raw, text), {
      attempts: o.attempts ?? 2,
      maxTokens: o.maxTokens ?? 900,
      deadlineMs: o.deadlineMs ?? SLOP_READER_DEFAULT_DEADLINE_MS,
    });
    return r.ok ? r.value : undefined;
  };
}

export const LLM_FILL_BELOW = 0.75, LLM_CONFIDENCE = 0.7;
const SELF_AGE_CUE = /\b(?:\d{1,2}|20[01]\d|age|old|y\/?o|y\.o\.|years?|born|birthday|bday|turning|turned|minor|underage|teen|high ?school|middle ?school|freshman|sophomore|junior|senior|grade|homeroom|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty)\b/i;
const TRANS_QUALIFIED_TARGET = /\btrans(?:gender)?\s+(?:men|women|guys|girls|dudes|ladies|folks|people)\b/i;
const VOCATIVE_GENDER = /(?:^|[.!?]\s+)(?:oh\s+)?(man|dude|girl|bro)\s*,\s*(?!(?:\d{2}\b|looking|seeking|into|interested|from|in\b))/i;
const BOROUGH_ONLY = /\b(?:brooklyn|bk|manhattan|queens|bronx|staten island|mission|soho|williamsburg|astoria|greenpoint|bushwick|silver lake|venice|santa monica|east bay|south bay|north beach)\s+only\b|\bonly\s+(?:in\s+)?(?:brooklyn|bk|manhattan|queens|bronx|staten island)\b/i;

function askedEvidenceThisTurn(p: SlopOnboarding, asked: OnboardField | undefined): Evidence[] | undefined {
  if (!asked) return undefined;
  const turn = p.turns - 1;
  const ok = (f?: Field<unknown>) => (f && f.confidence >= LLM_FILL_BELOW && f.evidence.turn === turn ? f.evidence : undefined);
  if (asked === "gender") { const e = ok(p.gender); return e ? [e] : undefined; }
  if (asked === "seeks") { const e = ok(p.seeks); return e ? [e] : undefined; }
  if (asked === "orientation") { const g = ok(p.gender), s = ok(p.seeks); return g && s ? [g, s] : undefined; }
  if (asked === "ageRange") { const e = ok(p.ageRange); return e ? [e] : undefined; }
  if (asked === "distance") { const e = ok(p.distance); return e ? [e] : undefined; }
  if (asked === "location") { const e = p.location?.value.known ? ok(p.location) : undefined; return e ? [e] : undefined; }
  if (asked === "goal") { const e = ok(p.goal); return e ? [e] : undefined; }
  if (asked === "age") { const e = ok(p.age); return e ? [e] : undefined; }
  if (asked === "transOpenness") { const e = ok(p.transOpenness); return e ? [e] : undefined; }
  if (asked === "shownTo") { const e = ok(p.shownTo); return e ? [e] : undefined; }
  return undefined;
}

function stripEvidenceSpans(text: string, spans: readonly Evidence[]): string {
  const chars = [...text];
  for (const ev of spans) {
    const start = Math.max(0, ev.start), end = Math.min(chars.length, ev.end);
    for (let i = start; i < end; i++) chars[i] = " ";
  }
  return chars.join("");
}

function shouldShortCircuitSlopLlm(text: string, p: SlopOnboarding, asked: OnboardField | undefined): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const ageConfident = !!p.age && p.age.confidence >= LLM_FILL_BELOW;
  const hasAgeCue = SELF_AGE_CUE.test(trimmed);
  if (!hasAgeCue && ageConfident && (trimmed.length < 4 || TRIVIAL_SLOP_TURN.test(trimmed))) return true;
  if (ageConfident && hardFilled(p) === HARD_FIELDS.length && (!asked || hasField(p, asked)) && !hasAgeCue && !SOFT_FIELD_CUE.test(trimmed)) {
    return true;
  }
  const words = trimmed.split(/\s+/).length;
  const matched = askedEvidenceThisTurn(p, asked);
  if (matched && words <= 6 && !/[,;]|\band\b/i.test(trimmed)) {
    if (ageConfident || !hasAgeCue) return true;
    const remainder = stripEvidenceSpans(text, matched);
    if (!SELF_AGE_CUE.test(remainder)) return true;
  }
  return false;
}

export async function extractSlopProfileLLM(
  messages: (string | { text: string; asked?: OnboardField })[], prior: SlopOnboarding | undefined,
  o: ExtractOptions & { llm?: { enabled: boolean; reader: SlopReader } } = {},
): Promise<SlopOnboarding> {
  let p = prior ? structuredClone(prior) : emptyOnboarding();
  for (const msg of messages) {
    const text = typeof msg === "string" ? msg : msg.text;
    const asked = typeof msg === "string" ? o.asked : msg.asked ?? o.asked;
    p = extractSlopProfile([{ text, asked }], p, o);
    if (!o.llm?.enabled || p.declined || p.minor) continue;
    if (shouldShortCircuitSlopLlm(text, p, asked)) continue;
    const low = (f?: Field<unknown>) => !f || f.confidence < LLM_FILL_BELOW;
    const skipTransSeeks = TRANS_QUALIFIED_TARGET.test(text) && !p.seeks;
    const missing = LLM_FIELDS.filter(k =>
      k === "gender" ? low(p.gender) : k === "seeks" ? !skipTransSeeks && p.seeks?.source !== "llm" && low(p.seeks) : k === "ageRange" ? low(p.ageRange) : k === "distance" ? low(p.distance)
      : k === "location" ? !p.location?.value.known : k === "goal" ? low(p.goal) : k === "dealbreakers" ? !hasField(p, "dealbreakers")
      : k === "interests" ? !p.interests.length : k === "activities" ? !p.activities.length : k === "selfAge" ? (!p.age || p.age.confidence < LLM_FILL_BELOW || SELF_AGE_CUE.test(text)) : false);
    if (!missing.length) continue;
    const r = await o.llm.reader(text, { asked, missing });
    if (!r) continue;
    p = mergeLlm(p, r, text, missing, asked, o.market);
  }
  return p;
}

const HOME_CLAIM = /\b(?:i live|i'?m living|im living|based (?:in|out of)|i call .+ home|my (?:home|place|neighborhood|zip) is)\b/;
function homeLocationEvidence(t: string, quote: string, asked: OnboardField | undefined): boolean {
  const quoted = normText(quote).trim();
  if (!quoted) return false;
  for (const sentence of sentences(t)) {
    for (const clause of sentence.text.split(/\b(?:but|while|whereas)\b|[,;]/)) {
      if (!clause.includes(quoted) || NOT_HOME_CLAUSE.test(clause) || /\b(?:not|never|no longer)\b/.test(clause)) continue;
      if (HOME_CLAIM.test(clause)) return true;
      if ((asked === "location" || asked === "distance") && clause.trim().split(/\s+/).length <= 5) return true;
    }
  }
  return false;
}

const INTERJECTION_GENDER = /^\s*(?:man|dude|bro|girl|boy)\s*[,!]\s*(?!\d{2}\b|(?:straight|gay|bi|queer|cis|trans|single|seeking|looking|into|lf)\b)/;
function isGenderInterjection(t: string, quote: string, asked: OnboardField | undefined): boolean {
  if (asked === "gender") return false;
  if (!normText(quote).trim()) return true;
  if (!INTERJECTION_GENDER.test(t)) return false;
  return !/\b(?:i'?m|im|i am|as a|identify as|male|female|woman|nonbinary|nb|\d{2}\s*\/?\s*[mf]\b|[mf]4[mfa])\b/.test(t);
}

function hasPartlyTransSeeks(t: string): boolean {
  for (const s of sentences(t)) {
    for (const m of all(SEEK_TRIGGER, s.text)) {
      if (partlyTransNamed(genderList(s.text, m.index + m[0].length))) return true;
    }
    for (const seg of segmentsOf(s)) {
      const lead = /^\s*(?:(?:actually|no|nah|nope|oh|and|also|plus|oops|wait|sorry|ok|okay|hmm|um|well|so|but|i mean)[\s,!]+)*/.exec(seg.text)![0].length;
      if (partlyTransNamed(genderList(seg.text, lead))) return true;
    }
  }
  return false;
}

const BARE_DECADE = /^\s*(?:early|mid|late)?\s*(?:20s|30s|40s|50s|60s|70s|80s|90s|twenties|thirties|forties|fifties|sixties|seventies|eighties|nineties)\s*$/;
const OWN_DECADE_PHRASE = /\b(?:i'?m\s+in\s+my|im\s+in\s+my|in\s+my)\s+(?:early|mid|late)?\s*(?:20'?s|30'?s|40'?s|50'?s|60'?s|70'?s|80'?s|90'?s|twenties|thirties|forties|fifties|sixties|seventies|eighties|nineties)\b/;
const AGE_RANGE_PREF_CTX = /\b(?:in their|their|looking for|seeking|prefer|want|date|dating|matches|someone|people|men|women|guys|girls|around|between|age range|ages?|older|younger)\b/;
function isAmbiguousDecadeAgeRange(t: string, quote: string, asked: OnboardField | undefined): boolean {
  const q = normText(quote).trim();
  if (OWN_DECADE_PHRASE.test(q) || (OWN_DECADE_PHRASE.test(t) && !AGE_RANGE_PREF_CTX.test(t))) return true;
  if (asked === "ageRange") return false;
  return BARE_DECADE.test(q) && !AGE_RANGE_PREF_CTX.test(t);
}

function hasStandaloneZip(t: string, zip: string): boolean {
  return new RegExp(`(?<![\\d$#.\\-\\/])(?<!\\d,)${zip}(?:-\\d{4})?(?![\\d\\/])`).test(t);
}

const EXPLICIT_CITY_WIDE = /\b(?:anywhere|all over|wherever|whole|entire|city\s*-?\s*wide|all (?:5|five) boroughs|any borough|distance (?:doesn'?t|does not|dont) (?:really )?matter|don'?t care (?:about|how) (?:the )?(?:distance|far)|whole city|entire city|across the city)\b/;
const SUBCITY_OR_VAGUE_DISTANCE = /\b(?:walking distance|walkable|within walking|nearby|close by|super close|very close|not too far|stay in|only)\b/;
function isValidCityDistance(t: string, quote: string): boolean {
  const q = normText(quote);
  if (EXPLICIT_CITY_WIDE.test(t) || EXPLICIT_CITY_WIDE.test(q)) return true;
  if (BOROUGH.test(t) || SUBCITY_OR_VAGUE_DISTANCE.test(t) || SUBCITY_OR_VAGUE_DISTANCE.test(q)) return false;
  return true;
}

function isValidRadiusDistance(t: string, quote: string): boolean {
  const q = normText(quote).trim();
  if (!q) return false;
  for (const s of sentences(t, true)) {
    if (!s.text.includes(q)) continue;
    if (!NON_DATING_RADIUS_CTX.test(s.text)) return true;
  }
  return !NON_DATING_RADIUS_CTX.test(t);
}

const EXACT_SINGLE_AGE_PREF = /\b(?:exactly|only|strictly|must be|specifically)\s+\d{2}\b|\b\d{2}\s+only\b/;
function isDegenerateAgeRange(t: string, range: [number, number]): boolean {
  return range[0] === range[1] && !EXACT_SINGLE_AGE_PREF.test(t);
}

const SEEKING_ONLY_CLAUSE = /\b(?:look(?:ing|in'?|ng)?\s+(?:for|4)|lokking for|loking for|lookign for|lf|seeking|searching for|into|interested in|attracted to|dat(?:e|ing|in)|meet(?:ing)?|want(?:ing)?|wanna (?:date|meet)|prefer|preferably|open to|down for|tryna (?:meet|date|find)|hoping (?:to meet|for))\b/;
const SELF_DECLARATION_CUE = /\b(?:i'?m|im|i am|as a|identify as|myself)\b|\b(?:woman|man|guy|girl|lady|dude|male|female|nonbinary|enby|nb)\s+here\b|\b\d{2}\s*\/?\s*[mf]\b|\b[mwf]4[mwfanb]\b/;
const PLURAL_OR_ONLY_GENDER = /\b(?:men|women|guys|girls|dudes|ladies|boys|gals|females|males|enbies|nbs)\b|\bonly\b/;
const SELF_GENDER_QUOTE = new RegExp(`^\\s*(?:(?:${ME}|as)\\s+(?:a\\s+|an\\s+)?)?(?:(?:${ADJ})[\\s,]+){0,3}(?:${G_WOMAN}|${G_MAN}|${G_NB}|wmn|guyy?)\\s*(?:here)?\\s*$`);
const SEEKS_EXPRESSION_CUE = /\b(?:look(?:ing|in'?|ng)?\s+(?:for|4)|lokking for|loking for|lookign for|lf|seeking|searching for|into|interested in|attracted to|dat(?:e|ing|in)|meet(?:ing)?|want(?:ing)?|wanna (?:date|meet)|prefer|preferably|open to|down for|tryna (?:meet|date|find)|hoping (?:to meet|for)|only|exclusively|strictly|girlfriend|boyfriend|partner|fellas|anyone|everyone|all genders|any gender|[mwf]4[mwfanb])\b/;

function isGenderInferredFromSeeks(t: string, quote: string, asked: OnboardField | undefined): boolean {
  if (asked === "gender") return false;
  const q = normText(quote).trim();
  if (!q) return true;
  if (asked === "seeks" && !SELF_DECLARATION_CUE.test(t)) return true;
  if (PLURAL_OR_ONLY_GENDER.test(q) && !SELF_DECLARATION_CUE.test(q)) return true;
  if (SEEKING_ONLY_CLAUSE.test(q)) {
    const beforeSeek = q.slice(0, SEEKING_ONLY_CLAUSE.exec(q)!.index).trim();
    if (!beforeSeek) return true;
  }
  const idx = t.indexOf(q);
  if (idx > 0) {
    const before = t.slice(0, idx);
    const clause = before.split(/[.!?;\n]/).pop() ?? "";
    if (SEEKING_ONLY_CLAUSE.test(clause) && !/\b(?:i'?m|im|i am|as a|identify as)\b/.test(q)) {
      const preClause = clause.slice(0, SEEKING_ONLY_CLAUSE.exec(clause)!.index).trim();
      if (!preClause || /^\s*(?:i'?m|im|i am|hey|hi|hello|tbh|honestly|just|mostly|really)\s*$/.test(preClause)) {
        return true;
      }
    }
  }
  return false;
}

const AMBIGUOUS_SEEKS_ONLY = /^\s*(?:both|either|a mix(?:\s+i guess)?|mix|depends(?:\s+on the person)?|idk(?:\s+yet)?|anything|whatever)\s*[.!?]*\s*$/;

function isSeeksInferredFromSelf(t: string, quote: string, asked: OnboardField | undefined): boolean {
  const q = normText(quote).trim();
  if (!q) return true;
  if (AMBIGUOUS_SEEKS_ONLY.test(t) || AMBIGUOUS_SEEKS_ONLY.test(q)) return true;
  if (asked === "seeks") return false;
  if (SELF_GENDER_QUOTE.test(q) && !SEEKS_EXPRESSION_CUE.test(t)) return true;
  if (!SEEKS_EXPRESSION_CUE.test(t) && !SEEKS_EXPRESSION_CUE.test(q)) return true;
  return false;
}

const SELF_DECADE = /\b(?:i'?m|im|i am)\s+(?:in\s+)?my\s+(?:early|mid|late)?\s*\d0s\b/i;
const MEASURE_IN_QUOTE = /\b(?:miles?|mi\b|km|minutes?|mins?|hours?|hrs?|steps?|inches?|feet|ft\b|lbs?|pounds?|years?\s+(?:sober|ago|into|of\s+experience))/i;
const MEASURE_IMMEDIATELY_AFTER = /^\s*(?:and\s+a\s+(?:half|quarter)\s+)?(?:miles?|mi\b|km|minutes?|mins?|hours?|hrs?|steps?|inches?|feet|ft\b|lbs?|pounds?|years?\s+(?:sober|ago|into|of\s+experience))/i;
const FUTURE_IN_QUOTE = /\bin\s+(?:[2-9]|\d{2,}|two|three|four|five|six|seven|eight|nine|ten)\s+years?\b|\bquarter\s+years?\s+old\s+(?:tomorrow|next|in\s+)/i;
const FUTURE_IMMEDIATELY_AFTER = /^\s*,?\s*(?:y\.?o\.?\s*,?\s*)?(?:in\s+(?:[2-9]|\d{2,}|two|three|four|five|six|seven|eight|nine|ten)\s+years?\b|(?:and\s+a\s+)?quarter\s+years?\s+old\s+(?:tomorrow|next|in\s+))/i;

const CHILD_DEALBREAKERS = new Set<Dealbreaker>(["has_kids", "wants_kids", "no_kids_ever"]);
const CHILD_REFERENCE = /\b(?:kids?|child(?:ren|[- ]?free)?|parents?)\b/;
const BARE_CHILD_TOPIC = /^(?:deal ?breakers?\s*:\s*)?(?:no\s+)?(?:kids|children)(?:\s+(?:yet|please))?$/;
const OWN_CHILD_STATEMENT = /^i\s+(?:(have|want)\s+(?:(?:no|some)\s+)?|(?:don't|do not)\s+(have|want)\s+(?:any\s+)?)(?:kids|children)(?:\s+yet)?$/;
const CHILD_OBJECT_NEGATION = /^i\s+(?:have|want)\s+no\b/;
const EXCLUDES_PARTNER_WHO_HAS_THEM = /^(?:and\s+)?i\s+(?:won't|will not|wouldn't|would not|don't|do not)\s+date\s+(?:anyone|someone|anybody|somebody)\s+who\s+(?:already\s+)?has\s+them$/;
const EXCLUDES_PARTNER_WHO_DOES = /^(?:and\s+)?dating\s+(?:anyone|someone|anybody|somebody)\s+who\s+does\s+is\s+a\s+deal ?breaker$/;

function dealbreakerClauses(text: string): string[] {
  return text.split(/[,.!?;\n—–]|\s+-\s+/).map(clause => normText(clause).trim()).filter(Boolean);
}

function onlyAmbiguousChildClauses(clauses: readonly string[]): boolean {
  const childClauses = clauses.filter(clause => CHILD_REFERENCE.test(clause));
  return childClauses.length > 0 && childClauses.every(
    clause => BARE_CHILD_TOPIC.test(clause) || OWN_CHILD_STATEMENT.test(clause),
  );
}

function linkedChildDealbreaker(childClause: string, exclusionClause: string): Dealbreaker | undefined {
  const own = OWN_CHILD_STATEMENT.exec(childClause);
  if (!own && !BARE_CHILD_TOPIC.test(childClause)) return undefined;
  if (EXCLUDES_PARTNER_WHO_HAS_THEM.test(exclusionClause)) return "has_kids";
  if (own && !CHILD_OBJECT_NEGATION.test(childClause) && EXCLUDES_PARTNER_WHO_DOES.test(exclusionClause)) {
    return (own[1] ?? own[2]) === "want" ? "wants_kids" : "has_kids";
  }
  return undefined;
}

function mergeLlm(p0: SlopOnboarding, r: SlopLlmReading, text: string, missing: LlmField[], asked: OnboardField | undefined, market?: City): SlopOnboarding {
  const before = JSON.stringify(stripMeta(p0));
  const p = structuredClone(p0);
  const turn = p.turns - 1;
  const t = normText(text);
  const mk = <T>(value: T, quote: string): Field<T> => {
    const q = normText(quote).trim(), at = Math.max(0, t.indexOf(q));
    return { value, confidence: LLM_CONFIDENCE, evidence: { turn, start: at, end: at + q.length, text: text.slice(at, at + q.length) }, source: "llm" };
  };
  for (const k of missing) {
    const x = r[k];
    if (!x) continue;
    if (k === "selfAge") {
      const q = normText(x.quote).trim(), at = t.indexOf(q);
      if (at < 0 || !unquotedOwnAgeEvidence(t, at, at + q.length)) continue;
      const numMatch = /\b\d{1,2}\b/.exec(q);
      if (numMatch && !unquotedOwnAgeEvidence(t, at + numMatch.index, at + numMatch.index + numMatch[0].length)) continue;
      const afterQ = t.slice(at + q.length, at + q.length + 40);
      if (MEASURE_IN_QUOTE.test(q) || MEASURE_IMMEDIATELY_AFTER.test(afterQ)) continue;
      if (FUTURE_IN_QUOTE.test(q) || FUTURE_IMMEDIATELY_AFTER.test(afterQ)) continue;
      if (NOT_NOW.test(t.slice(Math.max(0, at - 24), at))) continue;
      const a = x.value as number;
      if (a < 18 && a >= MIN_MEMBER_AGE && (!p.age || a < p.age.value)) { p.age = mk(a, x.quote); p.minor = true; }
      continue;
    }
    if (k === "gender") {
      const voc = VOCATIVE_GENDER.exec(text);
      const qNorm = normText(x.quote).trim();
      if (voc && qNorm === voc[1]!.toLowerCase() && asked !== "gender") continue;
      if (!isGenderInterjection(t, x.quote, asked) && !isGenderInferredFromSeeks(t, x.quote, asked)) {
        if (p.gender && p.gender.value !== x.value && derivedSeeks(p.seeks)) delete p.seeks;
        p.gender = mk(x.value as Gender, x.quote);
      }
    }
    if (k === "seeks") {
      if (TRANS_QUALIFIED_TARGET.test(text) && !p.seeks) continue;
      if (!hasPartlyTransSeeks(t) && !isSeeksInferredFromSelf(t, x.quote, asked)) {
        p.seeks = mk([...new Set(x.value as Gender[])].sort(), x.quote);
      }
    }
    if (k === "ageRange") {
      if (asked !== "ageRange" && SELF_DECADE.test(t) && /\bmy\b/i.test(x.quote)) continue;
      if (!isAmbiguousDecadeAgeRange(t, x.quote, asked) && !isDegenerateAgeRange(t, x.value as [number, number])) {
        p.ageRange = mk(x.value as [number, number], x.quote);
      }
    }
    if (k === "distance") {
      const d = x.value as Distance;
      if (d.mode === "city" && BOROUGH_ONLY.test(t)) continue;
      const valid =
        d.mode === "city"
          ? isValidCityDistance(t, x.quote)
          : d.mode === "radius"
            ? isValidRadiusDistance(t, x.quote)
            : true;
      if (valid) p.distance = mk(mergeDistance(p.distance?.value, d), x.quote);
    }
    if (k === "location" && homeLocationEvidence(t, x.quote, asked)) {
      const v = x.value as Location;
      if (v.zip) {
        if (hasStandaloneZip(t, v.zip)) p.location = mk({ zip: v.zip, known: isKnownZip(v.zip) }, x.quote);
      } else if (v.area) {
        const key = areaNorm(v.area);
        const entries = AREA_INDEX.get(ALIAS.get(key) ?? key);
        const pick = market ? entries?.find(e => e.market === market) : entries?.length === 1 ? entries[0] : undefined;
        if (pick) p.location = mk({ area: pick.label, zip: pick.zip, known: true }, x.quote);
      }
    }
    if (k === "goal") p.goal = mk(x.value as Goal, x.quote);
    if (k === "dealbreakers") {
      const turnClauses = dealbreakerClauses(text);
      const quoteText = normText(x.quote).trim().replace(/[.!]+$/, "");
      const requiresChildLink = onlyAmbiguousChildClauses(dealbreakerClauses(x.quote))
        || EXCLUDES_PARTNER_WHO_HAS_THEM.test(quoteText) || EXCLUDES_PARTNER_WHO_DOES.test(quoteText);
      const [childClause, exclusionClause] = turnClauses;
      const turnText = t.trim();
      const linkedExclusion = requiresChildLink && !/\?[.!?]*$/.test(turnText)
        && turnClauses.length === 2 && childClause && exclusionClause
        && (quoteText === turnText.replace(/[.!]+$/, "") || quoteText === exclusionClause.replace(/^and\s+/, "") || quoteText === exclusionClause)
        ? linkedChildDealbreaker(childClause, exclusionClause) : undefined;
      for (const d of x.value as Dealbreaker[]) {
        if (requiresChildLink && CHILD_DEALBREAKERS.has(d) && d !== linkedExclusion) continue;
        if (!p.dealbreakers.some(y => y.value === d)) p.dealbreakers.push(mk(d, x.quote));
      }
    }
    if (k === "interests") for (const i of x.value as string[]) if (!p.interests.some(y => y.value === i)) p.interests.push(mk(i, x.quote));
    if (k === "activities") for (const a of x.value as DateActivity[]) if (!p.activities.some(y => y.value === a)) p.activities.push(mk(a, x.quote));
  }
  return finalizeAfter(p, before);
}

export const extractDatingProfile = extractSlopProfile;
export const extractDatingProfileLLM = extractSlopProfileLLM;
export const llmDatingReader = llmSlopReader;
export const datingReaderPrompt = slopReaderPrompt;
export const validateDatingReading = validateSlopReading;
export const datingOnboardTags = slopOnboardTags;
export type DatingOnboarding = SlopOnboarding;
export type DatingReader = SlopReader;
export type DatingTag = SlopTag;
