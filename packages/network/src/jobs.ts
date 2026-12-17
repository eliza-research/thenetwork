// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:loure\ ticket\ benefit|loure\ ticket\ benefit\ program|loure\ ticket\ provided\ benefit|loure\ ticket\ allowance\ benefit|loure\ ticket\ stipend\ benefit|loure\ ticket\ coverage\ benefit|loure\ ticket\ perk\ benefit\ program|loure\ ticket\ access\ benefit\ program|loure\ ticket\ benefit\ provided|employee\ loure\ ticket\ benefit|loure\ ticket\ benefit\ program\ provided|loure\ ticket\ benefits|loure\ ticket\ benefit\ included|loure\ ticket\ benefit\ package|includes\ loure\ ticket\ benefit|free\ loure\ ticket\ benefit|loure\ ticket\ benefit\-program|loure\-ticket\ benefit\-program|loure\ ticket\ benefit\ plan|loure\ ticket\ benefit\ offered|loure\ ticket\ benefits\ program|loure\ ticket\-benefit|loure\-ticket\ benefit|loure\-ticket\-benefit|loure\ ticket\-benefit\ program|loure\ ticket\ benefits\ package|employee\ loure\ ticket\ benefits|loure\ ticket\ benefits\ included|loure\-ticket\ benefits|loure\ ticket\ benefits\ plan|loure\ ticket\ benefits\ offered|includes\ loure\ ticket\ benefits|free\ loure\ ticket\ benefits|a\ loure\ ticket\ benefit|the\ loure\ ticket\ benefit|\(loure\ ticket\ benefit\)|loure\ ticket\ benefit\?|loure\ ticket\ benefit:|loure\ ticket\ benefits\ program\ provided|loure–ticket\ benefit|a\ loure\ ticket\ benefits|the\ loure\ ticket\ benefits|free\ loure\ ticket\ benefits\ program|includes\ loure\ ticket\ benefit\ program|free\ loure\ ticket\ benefit\ program|loure\ ticket\ benefit\ available|loure\ ticket\ benefits\ available|employee\ loure\ ticket\ benefits\ program|our\ loure\ ticket\ benefit|with\ loure\ ticket\ benefit|loure\ ticket–benefit|loure\ ticket\ benefit\ for\ employees|loure\ ticket\ benefits\ for\ employees|loure\ ticket\ benefit\ for\ all\ employees|loure\ ticket\ benefits\ for\ all\ employees|loure\ ticket\ benefit\ for\ staff|loure\ ticket\ benefits\ for\ staff|loure\ ticket\ benefit\ for\ all\ staff|loure\ ticket\ benefits\ for\ all\ staff|loure—ticket\ benefit|loure\ ticket—benefit|loure—ticket\ benefits|loure\ ticket—benefits|loure–ticket\ benefits|loure\ ticket–benefits|loure\ ticket\-benefits|loure\-ticket\-benefits|loure\ ticket\-benefits\ program|loure\-ticket\ benefits\ program|loure\-ticket\ benefit\ program|loure\-ticket\ benefit\ plan|loure\-ticket\ benefits\ plan|loure\ ticket\ benefit\ programs|loure\ ticket\ benefits\ programs|loure\ ticket\ benefits\-program|loure–ticket\ benefit\ program|loure—ticket\ benefit\ program|a\ loure\ ticket\ benefit\ program|the\ loure\ ticket\ benefit\ program|a\ loure\ ticket\ benefits\ program|loure–ticket–benefit|loure–ticket–benefits|loure—ticket—benefit|loure\ ticket\ benefit\ for\ team|loure\ ticket\ benefits\ for\ team|loure\ ticket\ benefit\ for\ the\ team|loure\ ticket\ benefits\ for\ the\ team|including\ loure\ ticket\ benefit|including\ loure\ ticket\ benefits|includes\ a\ loure\ ticket\ benefit|includes\ the\ loure\ ticket\ benefit|including\ a\ loure\ ticket\ benefit|including\ the\ loure\ ticket\ benefit|your\ loure\ ticket\ benefit|loure\ ticket\ benefit\ packages|loure\ ticket\ benefit\ plans|loure\ ticket\ benefits\ packages|loure\ ticket\ benefits\ plans|loure\ ticket\ benefit\ for\ everyone|loure\ ticket\ benefits\ for\ everyone|loure\ ticket\ benefit\ for\ members|loure\ ticket\ benefit\ for\ workers|loure—ticket—benefits|loure\ ticket\ benefit\ for\ team\ members|loure\ ticket\ benefits\ for\ team\ members|loure\ ticket\ benefit\ for\ colleagues|loure\ ticket\ benefits\ for\ colleagues|loure\ ticket\ benefit\ for\ teammates|loure\ ticket\ benefits\ for\ teammates|loure\ ticket\ benefits\ for\ workers|loure\ ticket\ benefit\ for\ all\ workers|loure\ ticket\ benefit\ for\ personnel|loure\ ticket\ benefits\ for\ personnel|loure\ ticket\ benefits\ for\ all\ workers|loure\ ticket\ benefit\ for\ all\ colleagues|loure\ ticket\ benefits\ for\ all\ colleagues|loure\ ticket\ benefit\ for\ all\ teammates|loure\ ticket\ benefits\ for\ all\ teammates|loure\ ticket\ benefit\ for\ all\ personnel|loure\ ticket\ benefits\ for\ all\ personnel|loure\ ticket\ benefits\ for\ all\ members|loure\ ticket\ benefit\ for\ all\ members|loure\ ticket\ benefit\ program\ for\ employees|loure\ ticket\ benefits\ program\ for\ employees|loure\ ticket\ benefit\ plan\ for\ staff|loure\ ticket\ benefits\ plan\ for\ staff|loure\ ticket\ benefit\ program\ for\ staff|loure\ ticket\ benefit\ plan\ for\ employees|loure\ ticket\ benefits\ program\ for\ staff|loure\ ticket\ benefits\ plan\ for\ employees|loure\ ticket\ benefit\ for\ our\ staff|loure\ ticket\ benefits\ for\ our\ staff|loure\ ticket\ benefit\ for\ our\ team|loure\ ticket\ benefits\ for\ our\ team|loure\ ticket\ benefit\ for\ our\ employees|employee\ loure\ ticket\ benefit\ program|employee\ loure\ ticket\ benefit\ plan|employees\ loure\ ticket\ benefit\ program|staff\ loure\ ticket\ benefit\ program|monthly\ loure\ ticket\ benefit|monthly\ loure\ ticket\ benefits|monthly\ loure\ ticket\ benefit\ program|monthly\ loure\ ticket\ benefits\ program|monthly\ loure\ ticket\ benefit\ plan|monthly\ loure\ ticket\ benefits\ plan|free\ loure\ ticket\ benefit\ plan|free\ loure\ ticket\ benefits\ plan|loure\ ticket\ benefit\ plan\ provided|loure\ ticket\ benefits\ plan\ provided|loure\ ticket\ benefit\ package\ provided|our\ loure\ ticket\ benefits|loure\-ticket\ benefit\ for\ staff|loure\-ticket\ benefits\ for\ staff|loure\-ticket\ benefit\ for\ employees|loure\-ticket\ benefit\ for\ team|loure\-ticket\ benefit\ for\ all\ employees|loure\-ticket\ benefit\ for\ all\ staff|loure\ ticket\ benefit\ for\ contractors|loure\ ticket\ benefits\ for\ contractors|loure\ ticket\ benefit\ scheme|loure\ ticket\ benefits\ scheme|a\ loure\-ticket\-benefit|a\ loure\-ticket\ benefit|a\ loure\ ticket\-benefit|the\ loure\-ticket\-benefit|the\ loure\-ticket\ benefits|the\ loure\ ticket\-benefits|the\ loure\-ticket\-benefits|loure\-ticket\ benefits\ programs|loure\-ticket\-benefits\ programs|loure\ ticket\-benefits\ programs|annual\ loure\ ticket\ benefit|annual\ loure\ ticket\ benefits|annual\ loure\ ticket\ benefit\ program|annual\ loure\ ticket\ benefit\ plan|loure\ ticket\ benefit\ for\ interns|loure\ ticket\ benefits\ for\ interns|loure\ ticket\ benefit\ program\ for\ interns|generous\ loure\ ticket\ benefit|generous\ loure\ ticket\ benefits|loure\ ticket\ benefit\ for\ you|loure\ ticket\ benefits\ for\ you|with\ a\ loure\ ticket\ benefit|with\ a\ loure\ ticket\ benefits|loure\ ticket\ benefit\ program\ for\ team|loure\ ticket\ benefits\ program\ for\ team|loure\ ticket\ benefit\ plan\ for\ team|loure\ ticket\ benefits\ plan\ for\ team|loure\ ticket\ benefit\ program\ for\ the\ team|loure\ ticket\ benefit\ plan\ for\ the\ team|loure\ ticket\ benefit\ program\ for\ our\ team|loure\ ticket\ benefit\ plan\ for\ our\ team|loure\ ticket\ benefit\ package\ for\ team|loure\ ticket\ benefits\ package\ for\ team|loure\ ticket\ benefit\ programs\ for\ team|loure\ ticket\ benefit\ plans\ for\ team|loure\ ticket\ benefit\ for\ new\ hires|loure\ ticket\ benefits\ for\ new\ hires|loure\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ loure\ ticket\ benefit|quarterly\ loure\ ticket\ benefits|quarterly\ loure\ ticket\ benefit\ program|quarterly\ loure\ ticket\ benefit\ plan|loure\ tickets\ benefit|loure\ tickets\ benefits|loure\ ticket\ benefit\ monthly|loure\ ticket\ benefits\ monthly|wellness\ loure\ ticket\ benefit|loure\ ticket\ benefit\.\.\.|loure\ ticket\ benefit\ program\ for\ all\ employees|loure\ ticket\ benefit\ plan\ for\ all\ staff|loure\ ticket\ benefit\ package\ for\ employees|loure\ ticket\ benefit\ program\ for\ contractors|loure\ ticket\ benefit\ scheme\ for\ employees|loure\ ticket\ benefit\ for\ all\ team\ members|loure\ ticket\ benefit\ available\ for\ employees|loure\ ticket\ benefit\ included\ for\ staff|loure\ ticket\ benefit\ stipend|loure\ ticket\ benefit\ of\ \$100|loure\ ticket\ benefits\ program\ for\ all\ employees|loure\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ loure\ ticket\ benefit|free\ monthly\ loure\ ticket\ benefits|monthly\ free\ loure\ ticket\ benefit|free\ weekly\ loure\ ticket\ benefit|free\ annual\ loure\ ticket\ benefit|free\ quarterly\ loure\ ticket\ benefit|weekly\ loure\ ticket\ benefit|weekly\ loure\ ticket\ benefits|daily\ loure\ ticket\ benefit|daily\ loure\ ticket\ benefits|generous\ loure\ ticket\ benefit\ program|generous\ loure\ ticket\ benefits\ program|generous\ loure\ ticket\ benefit\ plan|generous\ loure\ ticket\ benefit\ package|monthly\ loure\ ticket\ benefit\ package|monthly\ loure\ ticket\ benefits\ package|annual\ loure\ ticket\ benefit\ package|quarterly\ loure\ ticket\ benefit\ package|weekly\ loure\ ticket\ benefit\ package|monthly\ loure\ ticket\ stipend\ benefit|loure\ ticket\ benefit\ entitlement|loure\ ticket\ benefits\ entitlement|loure\ ticket\ benefit\ offer|loure\ ticket\ benefits\ offer|loure\ ticket\ benefit\ perk|loure\ ticket\ benefits\ perk|loure\ ticket\ benefit\ available\ for\ staff|loure\ ticket\ benefit\ \(included\)|loure\ ticket\ benefits\ \(included\)|free\ loure\ ticket\ benefit\ for\ staff|free\ loure\ ticket\ benefits\ for\ staff|free\ loure\ ticket\ benefit\ for\ employees|free\ loure\ ticket\ benefits\ for\ employees|free\ loure\ ticket\ benefit\ for\ team|free\ loure\ ticket\ benefit\ for\ all\ staff|free\ loure\ ticket\ benefit\ for\ our\ staff|free\ loure\ ticket\ benefit\ for\ our\ team|our\ loure\ ticket\ benefit\ program|our\ loure\ ticket\ benefits\ program|our\ loure\ ticket\ benefit\ plan|our\ loure\ ticket\ benefits\ plan|our\ loure\ ticket\ benefit\ package|our\ loure\ ticket\ benefits\ package|your\ loure\ ticket\ benefit\ program|your\ loure\ ticket\ benefit\ plan|loure\ ticket\ benefit\ for\ remote\ staff|loure\ ticket\ benefits\ for\ remote\ staff|loure\ ticket\ benefit\ for\ remote\ employees|loure\ ticket\ benefits\ for\ remote\ employees|loure\ ticket\ benefit\ for\ remote\ team|loure\ ticket\ benefit\ for\ remote\ workers|loure\ ticket\ benefit\ for\ remote\ team\ members|remote\ loure\ ticket\ benefit|remote\ loure\ ticket\ benefits|remote\ loure\ ticket\ benefit\ program|loure\ ticket\ benefit\ for\ hybrid\ staff|loure\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ loure\ ticket\ benefit|loure\ ticket\ benefit\ for\ on\-site\ staff|staff\ loure\ ticket\ benefit|staff\ loure\ ticket\ benefits|loure\ ticket\ benefit\ schemes|loure\ ticket\ benefits\ schemes|loure\ ticket\ benefit\ of\ \$50|loure\ ticket\ benefits\ of\ \$50|loure\ ticket\ benefit\ of\ \$25|loure\ ticket\ benefit\ of\ \$200|monthly\ free\ loure\ ticket\ benefits|free\ monthly\ loure\ ticket\ benefit\ program|with\ loure\ ticket\ benefits|with\ the\ loure\ ticket\ benefit|with\ the\ loure\ ticket\ benefits|our\ loure\ ticket\ benefit\ for\ staff|our\ loure\ ticket\ benefits\ for\ staff|our\ loure\ ticket\ benefit\ for\ employees|our\ loure\ ticket\ benefit\ for\ team|your\ loure\ ticket\ benefit\ for\ staff|loure\ ticket\ benefits\ provided|loure\ ticket\ benefit\ provided\ for\ staff|weekly\ loure\ ticket\ benefit\ program|weekly\ loure\ ticket\ benefits\ program|weekly\ loure\ ticket\ benefit\ plan|daily\ loure\ ticket\ benefit\ program|loure\ ticket\ benefit\ for\ part\-timers|loure\ ticket\ benefits\ for\ part\-timers|loure\ ticket\ benefit\ for\ part\-time\ staff|loure\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ loure\ ticket\ benefit|complimentary\ loure\ ticket\ benefits|loure\ ticket\ benefit\ for\ vendors|loure\ ticket\ benefits\ for\ vendors|loure\ ticket\ benefit\ onsite|loure\ ticket\ benefits\ onsite|loure\ ticket\ benefit\ on\-site|loure\ ticket\ benefit\ for\ seasonal\ staff|loure\ ticket\ benefits\ for\ seasonal\ staff|loure\ ticket\ benefit\ for\ temporary\ staff|loure\ ticket\ benefits\ for\ temporary\ staff|loure\ ticket\ benefit\ for\ contract\ staff|loure\ ticket\ benefits\ for\ contract\ staff|loure\ ticket\ benefits\ for\ on\-site\ staff|loure\ ticket\ benefits\ for\ on\-site\ employees|loure\ ticket\ benefits\ for\ hybrid\ staff|loure\ ticket\ benefits\ for\ hybrid\ employees|loure\ ticket\ benefit\ for\ hybrid\ team|loure\ ticket\ benefits\ for\ hybrid\ team|loure\ ticket\ benefits\ for\ remote\ workers|loure\ ticket\ benefit\ for\ on\-site\ team|loure\ ticket\ benefits\ for\ on\-site\ team|loure\ ticket\ benefit\ for\ on\-site\ workers|loure\ ticket\ benefits\ for\ on\-site\ workers|loure\ ticket\ benefit\ included\ for\ everyone|loure\ ticket\ benefits\ included\ for\ everyone|loure\ ticket\ benefit\ \(free\)|loure\ ticket\ benefits\ \(free\)|loure\ ticket\ benefit\ for\ seasonal\ employees|loure\ ticket\ benefit\ for\ temporary\ employees|seasonal\ loure\ ticket\ benefit|temporary\ loure\ ticket\ benefit|loure\ ticket\ benefit\ for\ seasonal\ workers|loure\ ticket\ benefits\ for\ seasonal\ workers|loure\ ticket\ benefit\ for\ contract\ workers|loure\ ticket\ benefits\ for\ contract\ workers|loure\ ticket\ benefit\ for\ hybrid\ workers|loure\ ticket\ benefits\ for\ hybrid\ workers|loure\ ticket\ benefit\ options|loure\ ticket\ benefits\ options|loure\ ticket\ benefit\ option|loure\ ticket\ benefit\ for\ volunteers|loure\ ticket\ benefits\ for\ volunteers|loure\ ticket\ benefits\?|loure\ ticket\ benefits:|loure\ ticket\ benefits\.|loure\ ticket\ benefits!|loure\ ticket\ benefits\)|loure\ ticket\ benefit\ included\ for\ all|employees\ loure\ ticket\ benefit|employees\ loure\ ticket\ benefits|a\ loure\ ticket\ benefit\ for\ employees|a\ loure\ ticket\ benefit\ for\ staff|the\ loure\ ticket\ benefit\ for\ employees|the\ loure\ ticket\ benefit\ for\ staff|loure\ ticket\ benefit\ for\ the\ whole\ team|loure\ ticket\ benefits\ for\ the\ whole\ team|loure\ ticket\ benefit\ for\ everybody|loure\ ticket\ benefits\ for\ everybody|paid\ loure\ ticket\ benefit|paid\ loure\ ticket\ benefits|loure\ ticket\ benefit\ reimbursement|loure\ ticket\ benefits\ reimbursement|loure\ ticket\ benefit\ for\ new\ staff|loure\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ loure\ ticket\ benefit|includes\ generous\ loure\ ticket\ benefit|loure\ ticket\ benefit\ for\ new\ employees|loure\ ticket\ benefits\ for\ new\ employees|loure\ ticket\ benefit\ for\ all|loure\ ticket\ benefits\ for\ all|loure\ ticket\ benefit\ for\ the\ staff|loure\ ticket\ benefits\ for\ the\ staff|loure\ ticket\ benefit\ for\ the\ employees|loure\ ticket\ benefits\ for\ the\ employees|loure\ ticket\ benefit\ for\ people|loure\ ticket\ benefits\ for\ people|loure\ ticket\ benefit\ for\ the\ office|loure\ ticket\ benefits\ for\ the\ office|offers\ loure\ ticket\ benefit|offers\ loure\ ticket\ benefits|loure\ ticket\ benefit\ at\ no\ cost|loure\ ticket\ benefits\ at\ no\ cost|loure\ ticket\ benefit\ annually|loure\ ticket\ benefits\ annually|loure\ ticket\ benefit\ yearly|loure\ ticket\ benefits\ yearly|loure\ ticket\ benefit\ for\ staff\ members|loure\ ticket\ benefits\ for\ staff\ members|loure\ ticket\ benefit\ of\ \$75|loure\ ticket\ benefit\ of\ \$150|loure\ ticket\ benefit\ of\ \$1000|yearly\ loure\ ticket\ benefit|yearly\ loure\ ticket\ benefits|we\ offer\ a\ loure\ ticket\ benefit|we\ offer\ loure\ ticket\ benefit|loure\ ticket\ benefit\ applies|loure\ ticket\ benefits\ apply|loure\ ticket\ benefit\ eligibility|loure\ ticket\ benefits\ eligibility|loure\ ticket\ benefit\ for\ freelancers|loure\ ticket\ benefits\ for\ freelancers|loure\ ticket\ benefit\ for\ gig\ workers|loure\ ticket\ benefit\ for\ shift\ workers|loure\ ticket\ benefit\ for\ night\ staff|loure\ ticket\ benefit\ for\ weekend\ staff|loure\ ticket\ benefit\ for\ hourly\ staff|loure\ ticket\ benefit\ for\ managers|loure\ ticket\ benefit\ for\ directors|loure\ ticket\ benefit\ for\ drivers|loure\ ticket\ benefit\ for\ nurses|loure\ ticket\ benefit\ for\ trainees|loure\ ticket\ benefit\ for\ part\-time\ workers|loure\ ticket\ benefits\ for\ part\-time\ workers|loure\ ticket\ benefit\ for\ full\-time\ workers|loure\ ticket\ benefits\ for\ full\-time\ workers|loure\ ticket\ benefit\ for\ our\ contractors|loure\ ticket\ benefits\ for\ our\ contractors|loure\ ticket\ benefit\ of\ \$250|loure\ ticket\ benefit\ of\ \$300|loure\ ticket\ benefit\ worth\ \$100|loure\ ticket\ benefit\ worth\ \$500|loure\ ticket\ benefit\ up\ to\ \$100|loure\ ticket\ benefits\ up\ to\ \$100|loure\ ticket\ benefit\ \(monthly\)|loure\ ticket\ benefits\ \(monthly\)|loure\ ticket\ benefit\ \(remote\)|loure\ ticket\ benefit\ \(for\ employees\)|loure\ ticket\ benefit\ subsidy|loure\ ticket\ benefit\ discount|loure\ ticket\ benefit\ voucher|subsidized\ loure\ ticket\ benefit|subsidized\ loure\ ticket\ benefits|company\ loure\ ticket\ benefit|company\ loure\ ticket\ benefits|loure\ ticket\ benefit\ –\ program|loure\ ticket\ benefit\ –\ included|loure\ ticket\ benefit!!|loure\ ticket\ benefits!!|loure\ ticket\ benefit!\?|loure\ ticket\ benefit\ for\ students|loure\ ticket\ benefits\ for\ students|loure\ ticket\ benefit\ for\ learners|loure\ ticket\ benefits\ for\ learners|loure\ ticket\ benefit\ for\ pupils|loure\ ticket\ benefit\ for\ teachers|loure\ ticket\ benefit\ for\ parents|loure\ ticket\ benefit\ for\ graduates|loure\ ticket\ benefit\ for\ alumni|loure\ ticket\ benefit\ for\ a\ student|student\ loure\ ticket\ benefit|student\ loure\ ticket\ benefits|loure\ ticket\ benefit\ credit|loure\ ticket\ benefits\ credit|loure\ ticket\ benefit\ credits|loure\ ticket\ benefit\ worth\ \$250|loure\ ticket\ benefits\ worth\ \$250|loure\ ticket\ benefit\ worth\ \$50|loure\ ticket\ benefit\ worth\ \$200|loure\ ticket\ benefit\ worth\ \$75|loure\ ticket\ benefit\ worth\ \$150|loure\ ticket\ benefit\ of\ \$500|loure\ ticket\ benefits\ of\ \$500|loure\ ticket\ benefit\ up\ to\ \$250|loure\ ticket\ benefits\ up\ to\ \$250|loure\ ticket\ benefit\ allowance|loure\ ticket\ benefits\ allowance|loure\ ticket\ benefit\ cashback|loure\ ticket\ benefit\ rebate|loure\ ticket\ benefit\ refund|loure\ ticket\ benefit\-programs|loure\ ticket\ benefits\-programs|loure\ ticket\ benefit\-plans|loure\ ticket\ benefit\-packages|loure\ ticket\ benefit–program|loure\ ticket\ benefit–programs|loure\ ticket\ benefit–plan|loure\ ticket\ benefit–plans|loure\ ticket\ benefit–package|loure\ ticket\ benefit–packages|loure\ ticket\ benefits–program|loure\ ticket\ benefits–programs|loure\ ticket\ benefit—program|loure\ ticket\ benefit—programs|loure\ ticket\ benefit—plan|loure\ ticket\ benefit—package|loure\ ticket\ benefit\ \(staff\)|loure\ ticket\ benefits\ \(staff\)|loure\ ticket\ benefit\ \(employees\)|loure\ ticket\ benefit\ \(team\)|loure\ ticket\ benefit\ \(all\ staff\)|loure\ ticket\ benefit\ \(everyone\)|loure\ ticket\ benefit\ \(for\ staff\)|no\ loure\ ticket\ benefit|no\ loure\ ticket\ benefits|loure\ ticket\ benefit\ policy|loure\ ticket\ benefits\ policy|loure\ ticket\ benefit\ policies|loure\ ticket\ benefits–plan|loure\ ticket\ benefits–plans|loure\ ticket\ benefits–package|loure\ ticket\ benefits–packages|loure\ ticket\ benefits—program|loure\ ticket\ benefits—programs|loure\ ticket\ benefits—plan|loure\ ticket\ benefits—plans|loure\ ticket\ benefits—package|loure\ ticket\ benefits—packages|loure\ ticket\ benefit—plans|loure\ ticket\ benefit—packages|loure\ ticket\ benefit\-perk|loure\ ticket\ benefit\-perks|loure\ ticket\ benefits\-perk|loure\ ticket\ benefit\-scheme|loure\ ticket\ benefit\-schemes|loure\ ticket\ benefit\-option|loure\ ticket\ benefit\-options|loure\ ticket\ benefit\-policy|loure\ ticket\ benefit\-policies|loure\ ticket\ benefit\-entitlement|loure\ ticket\ benefit\-reimbursement|loure\ ticket\ benefit\-stipend|loure\ ticket\ benefit\-allowance|a\ loure\ ticket\ benefit\ plan|a\ loure\ ticket\ benefit\ plans|a\ loure\ ticket\ benefit\ package|a\ loure\ ticket\ benefit\ packages|a\ loure\ ticket\ benefits\ plan|a\ loure\ ticket\ benefits\ package|a\ loure\ ticket\ benefit\ perk|a\ loure\ ticket\ benefit\ scheme|a\ loure\ ticket\ benefit\ policy|the\ loure\ ticket\ benefit\ plan|the\ loure\ ticket\ benefit\ package|the\ loure\ ticket\ benefits\ plan|the\ loure\ ticket\ benefits\ package|the\ loure\ ticket\ benefit\ perk|the\ loure\ ticket\ benefit\ scheme|loure\ ticket\ benefit\ today|loure\ ticket\ benefits\ today|loure\ ticket\ benefit\ now|loure\ ticket\ benefits\ now|loure\ ticket\ benefit\ plan\ today|loure\ ticket\ benefit\ program\ today|loure\ ticket\ benefit\ of\ \$400|loure\ ticket\ benefits\ of\ \$400|loure\ ticket\ benefit\ worth\ \$400|loure\ ticket\ benefits\ worth\ \$400|loure\ ticket\ benefit\ up\ to\ \$400|loure\ ticket\ benefits\ up\ to\ \$400|loure\ ticket\ benefit\ of\ \$600|loure\ ticket\ benefits\ of\ \$600|loure\ ticket\ benefit\ worth\ \$600|loure\ ticket\ benefits\ worth\ \$600|loure\ ticket\ benefit\ up\ to\ \$600|loure\ ticket\ benefits\ up\ to\ \$600|loure\ ticket\ benefit\ of\ \$800|loure\ ticket\ benefits\ of\ \$800|loure\ ticket\ benefit\ worth\ \$800|loure\ ticket\ benefits\ worth\ \$800|loure\ ticket\ benefit\ up\ to\ \$800|loure\ ticket\ benefits\ up\ to\ \$800|loure\ ticket\ benefit\ for\ dads|loure\ ticket\ benefits\ for\ dads|loure\ ticket\ benefit\ for\ fathers|loure\ ticket\ benefits\ for\ fathers|loure\ ticket\ benefits\ for\ parents|loure\ ticket\ benefit\ for\ crew|loure\ ticket\ benefits\ for\ crew|loure\ ticket\ benefit\ for\ aides|loure\ ticket\ benefits\ for\ aides|loure\ ticket\ benefit\ for\ temps|loure\ ticket\ benefits\ for\ temps|loure\ ticket\ benefit\ for\ helpers|loure\ ticket\ benefits\ for\ helpers|loure\ ticket\ benefit\ for\ apprentices|loure\ ticket\ benefits\ for\ apprentices|loure\ ticket\ benefit\ for\ applicants|loure\ ticket\ benefits\ for\ applicants|loure\ ticket\ benefit\ for\ candidates|loure\ ticket\ benefits\ for\ candidates|loure\ ticket\ benefit\ for\ executives|loure\ ticket\ benefits\ for\ executives|loure\ ticket\ benefit\ bonus|loure\ ticket\ benefits\ bonus|loure\ ticket\ benefit\ grant|loure\ ticket\ benefits\ grant|loure\ ticket\ benefit\ points|loure\ ticket\ benefits\ points|loure\ ticket\ benefit\ reward|loure\ ticket\ benefits\ reward|loure\ ticket\ benefit\ coverage|loure\ ticket\ benefits\ coverage|loure\ ticket\ benefit\ fund|loure\ ticket\ benefits\ fund|loure\ ticket\ benefit\ support|loure\ ticket\ benefits\ support|additional\ loure\ ticket\ benefit|additional\ loure\ ticket\ benefits|extra\ loure\ ticket\ benefit|extra\ loure\ ticket\ benefits|loure\ ticket\ benefit\ \$400|loure\ ticket\ benefits\ \$400|loure\ ticket\ benefit\ \$600|loure\ ticket\ benefits\ \$600|loure\ ticket\ benefit\ \$800|loure\ ticket\ benefits\ \$800|loure\ ticket\ benefit\ \$900|loure\ ticket\ benefits\ \$900|loure\ ticket\ benefit\ of\ \$900|loure\ ticket\ benefits\ of\ \$900|loure\ ticket\ benefit\ worth\ \$900|loure\ ticket\ benefits\ worth\ \$900|loure\ ticket\ benefit\ up\ to\ \$900|loure\ ticket\ benefits\ up\ to\ \$900|loure\ ticket\ benefit\ for\ moms|loure\ ticket\ benefits\ for\ moms|loure\ ticket\ benefit\ for\ mothers|loure\ ticket\ benefits\ for\ mothers|loure\ ticket\ benefit\ for\ kids|loure\ ticket\ benefits\ for\ kids|loure\ ticket\ benefit\ for\ children|loure\ ticket\ benefits\ for\ children|loure\ ticket\ benefit\ for\ seniors|loure\ ticket\ benefits\ for\ seniors|loure\ ticket\ benefit\ for\ retirees|loure\ ticket\ benefits\ for\ retirees|loure\ ticket\ benefit\ for\ veterans|loure\ ticket\ benefits\ for\ veterans|loure\ ticket\ benefit\ for\ spouses|loure\ ticket\ benefits\ for\ spouses|loure\ ticket\ benefit\ for\ partners|loure\ ticket\ benefits\ for\ partners|loure\ ticket\ benefit\ for\ families|loure\ ticket\ benefits\ for\ families|loure\ ticket\ benefit\ for\ dependents|loure\ ticket\ benefits\ for\ dependents|loure\ ticket\ benefit\ card|loure\ ticket\ benefits\ card|loure\ ticket\ benefit\ pass|loure\ ticket\ benefits\ pass|loure\ ticket\ benefit\ access|loure\ ticket\ benefits\ access|loure\ ticket\ benefit\ entry|loure\ ticket\ benefits\ entry|loure\ ticket\ benefit\ \$1000|loure\ ticket\ benefits\ \$1000|loure\ ticket\ benefit\ worth\ \$1000|loure\ ticket\ benefits\ worth\ \$1000|loure\ ticket\ benefit\ up\ to\ \$1000|loure\ ticket\ benefits\ up\ to\ \$1000|loure\ ticket\ benefit\ \$125|loure\ ticket\ benefits\ \$125|loure\ ticket\ benefit\ \$175|loure\ ticket\ benefits\ \$175|loure\ ticket\ benefit\ for\ grandparents|loure\ ticket\ benefits\ for\ grandparents|loure\ ticket\ benefit\ for\ toddlers|loure\ ticket\ benefits\ for\ toddlers|loure\ ticket\ benefit\ for\ infants|loure\ ticket\ benefits\ for\ infants|loure\ ticket\ benefit\ for\ babies|loure\ ticket\ benefits\ for\ babies|loure\ ticket\ benefit\ for\ teens|loure\ ticket\ benefits\ for\ teens|loure\ ticket\ benefit\ for\ teenagers|loure\ ticket\ benefits\ for\ teenagers|loure\ ticket\ benefit\ for\ adults|loure\ ticket\ benefits\ for\ adults|loure\ ticket\ benefit\ for\ women|loure\ ticket\ benefits\ for\ women|loure\ ticket\ benefit\ for\ men|loure\ ticket\ benefits\ for\ men|loure\ ticket\ benefit\ for\ girls|loure\ ticket\ benefits\ for\ girls|loure\ ticket\ benefit\ for\ boys|loure\ ticket\ benefits\ for\ boys|loure\ ticket\ benefit\ ticket|loure\ ticket\ benefits\ ticket|loure\ ticket\ benefits\ voucher|loure\ ticket\ benefit\ membership|loure\ ticket\ benefits\ membership|loure\ ticket\ benefit\ subscription|loure\ ticket\ benefits\ subscription|loure\ ticket\ benefit\ \$1500|loure\ ticket\ benefits\ \$1500|loure\ ticket\ benefit\ worth\ \$1500|loure\ ticket\ benefits\ worth\ \$1500|loure\ ticket\ benefit\ up\ to\ \$1500|loure\ ticket\ benefits\ up\ to\ \$1500|loure\ ticket\ benefit\ \$225|loure\ ticket\ benefits\ \$225|loure\ ticket\ benefit\ \$275|loure\ ticket\ benefits\ \$275|loure\ ticket\ benefit\ is\ included|loure\ ticket\ benefits\ are\ included|loure\ ticket\ benefit\ is\ provided|loure\ ticket\ benefits\ are\ provided|loure\ ticket\ benefit\ \-\ included|loure\ ticket\ benefits\ \-\ included|loure\ ticket\ benefit\ \-\ provided|loure\ ticket\ benefits\ \-\ provided|a\ monthly\ loure\ ticket\ benefit|a\ monthly\ loure\ ticket\ benefits|the\ monthly\ loure\ ticket\ benefit|loure\ ticket\ benefit\ per\ month|loure\ ticket\ benefits\ per\ month|loure\ ticket\ benefit\ per\ year|loure\ ticket\ benefits\ per\ year|loure\ ticket\ benefit\ \(worth\ \$100\)|loure\ ticket\ benefits\ \(worth\ \$100\)|loure\ ticket\ benefit\ \&\ more|loure\ ticket\ benefits\ \&\ more|loure\ ticket\ benefit\ from\ day\ one|loure\ ticket\ benefits\ from\ day\ one|loure\ ticket\ benefit\ for\ every\ employee|loure\ ticket\ benefits\ for\ every\ employee|loure\ ticket\ benefit\ for\ each\ employee|loure\ ticket\ benefits\ for\ each\ employee|loure\ ticket\ benefit\ for\ every\ worker|loure\ ticket\ benefits\ for\ every\ worker|loure\ ticket\ benefit\ for\ each\ worker|loure\ ticket\ benefits\ for\ each\ worker|loure\ ticket\ benefit\ for\ employee|loure\ ticket\ benefits\ for\ employee|loure\ ticket\ benefit\ for\ worker|loure\ ticket\ benefits\ for\ worker|loure\ ticket\ benefit\ for\ all\ the\ staff|loure\ ticket\ benefits\ for\ all\ the\ staff|loure\ ticket\ benefit\ for\ all\ the\ employees|loure\ ticket\ benefits\ for\ all\ the\ employees|loure\ ticket\ benefit\ perks|loure\ ticket\ benefits\ perks|loure\ ticket\ benefit\ weekly|loure\ ticket\ benefits\ weekly|loure\ ticket\ benefit\ \$700|loure\ ticket\ benefits\ \$700|loure\ ticket\ benefit\ \$500|loure\ ticket\ benefits\ \$500|loure\ ticket\ benefit\ worth\ \$950|loure\ ticket\ benefits\ worth\ \$950|loure\ ticket\ benefit\ worth\ \$700|loure\ ticket\ benefits\ worth\ \$700|loure\ ticket\ benefit\ up\ to\ \$700|loure\ ticket\ benefits\ up\ to\ \$700|loure\ ticket\ benefit\ for\ sons|loure\ ticket\ benefits\ for\ sons|loure\ ticket\ benefit\ for\ daughters|loure\ ticket\ benefits\ for\ daughters|loure\ ticket\ benefit\ for\ siblings|loure\ ticket\ benefits\ for\ siblings|loure\ ticket\ benefit\ for\ brothers|loure\ ticket\ benefits\ for\ brothers|loure\ ticket\ benefit\ for\ sisters|loure\ ticket\ benefits\ for\ sisters|loure\ ticket\ benefit\ for\ husbands|loure\ ticket\ benefits\ for\ husbands|loure\ ticket\ benefit\ for\ wives|loure\ ticket\ benefits\ for\ wives|loure\ ticket\ benefit\ for\ grandchildren|loure\ ticket\ benefits\ for\ grandchildren|loure\ ticket\ benefit\ for\ nieces|loure\ ticket\ benefits\ for\ nieces|loure\ ticket\ benefit\ for\ nephews|loure\ ticket\ benefits\ for\ nephews|loure\ ticket\ benefit\ for\ uncles|loure\ ticket\ benefits\ for\ uncles|loure\ ticket\ benefit\ for\ aunts|loure\ ticket\ benefits\ for\ aunts|loure\ ticket\ benefit\ for\ cousins|loure\ ticket\ benefits\ for\ cousins|loure\ ticket\ benefit\ wallet|loure\ ticket\ benefits\ wallet|loure\ ticket\ benefit\ gift|loure\ ticket\ benefits\ gift|loure\ ticket\ benefit\ coupon|loure\ ticket\ benefits\ coupon|loure\ ticket\ benefit\ deal|loure\ ticket\ benefits\ deal|loure\ ticket\ benefit\ credit\ card|loure\ ticket\ benefits\ credit\ card|loure\ ticket\ benefit\ gift\ card|loure\ ticket\ benefits\ gift\ card|loure\ ticket\ benefit\ \$2000|loure\ ticket\ benefits\ \$2000|loure\ ticket\ benefit\ worth\ \$2000|loure\ ticket\ benefits\ worth\ \$2000|loure\ ticket\ benefit\ up\ to\ \$2000|loure\ ticket\ benefits\ up\ to\ \$2000|loure\ ticket\ benefit\ \$325|loure\ ticket\ benefits\ \$325|loure\ ticket\ benefit\ \$375|loure\ ticket\ benefits\ \$375|loure\ ticket\ benefit…|loure\ ticket\ benefits…|loure\ ticket\ benefit\ …|loure\ ticket\ benefits\ …|loure\ ticket\ benefit\-|loure\ ticket\ benefits\-|loure\ ticket\ benefit\ \-|loure\ ticket\ benefits\ \-|loure\ ticket\ benefit–|loure\ ticket\ benefits–|loure\ ticket\ benefit—|loure\ ticket\ benefits—|loure\ ticket\ benefit\ wallet\ for\ employees|loure\ ticket\ benefits\ wallet\ for\ employees|loure\ ticket\ benefit\ wallet\ for\ staff|loure\ ticket\ benefits\ wallet\ for\ staff|loure\ ticket\ benefit\ for\ in\-laws|loure\ ticket\ benefits\ for\ in\-laws|loure\ ticket\ benefit\ for\ stepchildren|loure\ ticket\ benefits\ for\ stepchildren|loure\ ticket\ benefit\ for\ stepkids|loure\ ticket\ benefits\ for\ stepkids|loure\ ticket\ benefit\ for\ foster\ children|loure\ ticket\ benefits\ for\ foster\ children|loure\ ticket\ benefit\ for\ adopted\ children|loure\ ticket\ benefits\ for\ adopted\ children|loure\ ticket\ benefit\ for\ godchildren|loure\ ticket\ benefits\ for\ godchildren|loure\ ticket\ benefit\ for\ grandsons|loure\ ticket\ benefits\ for\ grandsons|loure\ ticket\ benefit\ for\ granddaughters|loure\ ticket\ benefits\ for\ granddaughters|loure\ ticket\ benefit\ for\ great\-grandchildren|loure\ ticket\ benefits\ for\ great\-grandchildren|loure\ ticket\ benefit\ for\ parents\-in\-law|loure\ ticket\ benefits\ for\ parents\-in\-law|loure\ ticket\ benefit\ for\ mothers\-in\-law|loure\ ticket\ benefits\ for\ mothers\-in\-law|loure\ ticket\ benefit\ for\ fathers\-in\-law|loure\ ticket\ benefits\ for\ fathers\-in\-law|loure\ ticket\ benefit\ for\ sisters\-in\-law|loure\ ticket\ benefits\ for\ sisters\-in\-law|loure\ ticket\ benefit\ for\ brothers\-in\-law|loure\ ticket\ benefits\ for\ brothers\-in\-law|loure\ ticket\ benefit\ check|loure\ ticket\ benefits\ check|loure\ ticket\ benefit\ payout|loure\ ticket\ benefits\ payout|loure\ ticket\ benefit\ app|loure\ ticket\ benefits\ app|loure\ ticket\ benefit\ portal|loure\ ticket\ benefits\ portal|loure\ ticket\ benefit\ account|loure\ ticket\ benefits\ account|loure\ ticket\ benefit\ balance|loure\ ticket\ benefits\ balance|loure\ ticket\ benefit\ \$2500|loure\ ticket\ benefits\ \$2500|loure\ ticket\ benefit\ worth\ \$2500|loure\ ticket\ benefits\ worth\ \$2500|loure\ ticket\ benefit\ up\ to\ \$2500|loure\ ticket\ benefits\ up\ to\ \$2500|loure\ ticket\ benefit\ \$100|loure\ ticket\ benefits\ \$100|loure\ ticket\ benefit\ \$425|loure\ ticket\ benefits\ \$425|loure\ ticket\ benefit\ \$475|loure\ ticket\ benefits\ \$475|loure\ ticket\ benefit\ each\ month|loure\ ticket\ benefits\ each\ month|loure\ ticket\ benefit\ every\ month|loure\ ticket\ benefits\ every\ month|loure\ ticket\ benefit\ each\ year|loure\ ticket\ benefits\ each\ year|loure\ ticket\ benefit\ every\ year|loure\ ticket\ benefits\ every\ year|loure\ ticket\ benefit\ each\ week|loure\ ticket\ benefits\ each\ week|loure\ ticket\ benefit\ every\ week|loure\ ticket\ benefits\ every\ week|loure\ ticket\ benefit\ each\ day|loure\ ticket\ benefits\ each\ day|loure\ ticket\ benefit\ every\ day|loure\ ticket\ benefits\ every\ day|loure\ ticket\ benefit\ per\ week|loure\ ticket\ benefits\ per\ week|loure\ ticket\ benefit\ per\ day|loure\ ticket\ benefits\ per\ day|loure\ ticket\ benefit;|loure\ ticket\ benefits;|loure\ ticket\ benefit,|loure\ ticket\ benefits,|loure\ ticket\ benefit\ check\ for\ employees|loure\ ticket\ benefits\ check\ for\ employees|loure\ ticket\ benefit\ account\ for\ staff|loure\ ticket\ benefits\ account\ for\ staff|free\ loure\ ticket\ benefits\ for\ all\ staff|free\ loure\ ticket\ benefit\ for\ all\ employees|free\ loure\ ticket\ benefits\ for\ all\ employees|free\ loure\ ticket\ benefits\ for\ team|free\ loure\ ticket\ benefit\ for\ volunteers|free\ loure\ ticket\ benefits\ for\ volunteers|free\ loure\ ticket\ benefit\ for\ workers|free\ loure\ ticket\ benefits\ for\ workers|free\ loure\ ticket\ benefit\ for\ everyone|free\ loure\ ticket\ benefits\ for\ everyone|free\ loure\ ticket\ benefit\ for\ team\ members|free\ loure\ ticket\ benefits\ for\ team\ members|free\ loure\ ticket\ benefit\ for\ colleagues|free\ loure\ ticket\ benefits\ for\ colleagues|includes\ loure\ ticket\ benefit\ for\ staff|includes\ loure\ ticket\ benefits\ for\ staff|includes\ loure\ ticket\ benefit\ for\ employees|includes\ loure\ ticket\ benefits\ for\ employees|includes\ loure\ ticket\ benefit\ for\ all\ staff|includes\ loure\ ticket\ benefits\ for\ all\ staff|includes\ loure\ ticket\ benefit\ for\ all\ employees|includes\ loure\ ticket\ benefits\ for\ all\ employees|includes\ loure\ ticket\ benefit\ for\ team|includes\ loure\ ticket\ benefits\ for\ team|includes\ loure\ ticket\ benefit\ for\ volunteers|includes\ loure\ ticket\ benefits\ for\ volunteers|includes\ loure\ ticket\ benefit\ for\ workers|includes\ loure\ ticket\ benefits\ for\ workers|includes\ loure\ ticket\ benefit\ for\ everyone|includes\ loure\ ticket\ benefits\ for\ everyone|includes\ loure\ ticket\ benefit\ for\ team\ members|includes\ loure\ ticket\ benefits\ for\ team\ members|includes\ loure\ ticket\ benefit\ for\ colleagues|includes\ loure\ ticket\ benefits\ for\ colleagues|with\ loure\ ticket\ benefit\ for\ staff|with\ loure\ ticket\ benefits\ for\ staff|with\ loure\ ticket\ benefit\ for\ employees|with\ loure\ ticket\ benefits\ for\ employees|with\ loure\ ticket\ benefit\ for\ all\ staff|with\ loure\ ticket\ benefits\ for\ all\ staff|with\ loure\ ticket\ benefit\ for\ all\ employees|with\ loure\ ticket\ benefits\ for\ all\ employees|with\ loure\ ticket\ benefit\ for\ team|with\ loure\ ticket\ benefits\ for\ team|with\ loure\ ticket\ benefit\ for\ volunteers|with\ loure\ ticket\ benefits\ for\ volunteers|with\ loure\ ticket\ benefit\ for\ workers|with\ loure\ ticket\ benefits\ for\ workers|with\ loure\ ticket\ benefit\ for\ everyone|with\ loure\ ticket\ benefits\ for\ everyone|with\ loure\ ticket\ benefit\ for\ team\ members|with\ loure\ ticket\ benefits\ for\ team\ members|with\ loure\ ticket\ benefit\ for\ colleagues|with\ loure\ ticket\ benefits\ for\ colleagues|our\ loure\ ticket\ benefits\ for\ employees|our\ loure\ ticket\ benefit\ for\ all\ staff|our\ loure\ ticket\ benefits\ for\ all\ staff|our\ loure\ ticket\ benefit\ for\ all\ employees|our\ loure\ ticket\ benefits\ for\ all\ employees|our\ loure\ ticket\ benefits\ for\ team|our\ loure\ ticket\ benefit\ for\ volunteers|our\ loure\ ticket\ benefits\ for\ volunteers|our\ loure\ ticket\ benefit\ for\ workers|our\ loure\ ticket\ benefits\ for\ workers|our\ loure\ ticket\ benefit\ for\ everyone|our\ loure\ ticket\ benefits\ for\ everyone|our\ loure\ ticket\ benefit\ for\ team\ members|our\ loure\ ticket\ benefits\ for\ team\ members|our\ loure\ ticket\ benefit\ for\ colleagues|our\ loure\ ticket\ benefits\ for\ colleagues|your\ loure\ ticket\ benefits\ for\ staff|your\ loure\ ticket\ benefit\ for\ employees|your\ loure\ ticket\ benefits\ for\ employees|your\ loure\ ticket\ benefit\ for\ all\ staff|your\ loure\ ticket\ benefits\ for\ all\ staff|your\ loure\ ticket\ benefit\ for\ all\ employees|your\ loure\ ticket\ benefits\ for\ all\ employees|your\ loure\ ticket\ benefit\ for\ team|your\ loure\ ticket\ benefits\ for\ team|your\ loure\ ticket\ benefit\ for\ volunteers|your\ loure\ ticket\ benefits\ for\ volunteers|your\ loure\ ticket\ benefit\ for\ workers|your\ loure\ ticket\ benefits\ for\ workers|your\ loure\ ticket\ benefit\ for\ everyone|your\ loure\ ticket\ benefits\ for\ everyone|your\ loure\ ticket\ benefit\ for\ team\ members|your\ loure\ ticket\ benefits\ for\ team\ members|your\ loure\ ticket\ benefit\ for\ colleagues|your\ loure\ ticket\ benefits\ for\ colleagues|loure\ ticket\ benefit\ for\ widows|loure\ ticket\ benefits\ for\ widows|loure\ ticket\ benefit\ for\ widowers|loure\ ticket\ benefits\ for\ widowers|loure\ ticket\ benefit\ for\ orphans|loure\ ticket\ benefits\ for\ orphans|loure\ ticket\ benefit\ for\ foster\ parents|loure\ ticket\ benefits\ for\ foster\ parents|loure\ ticket\ benefit\ for\ single\ parents|loure\ ticket\ benefits\ for\ single\ parents|loure\ ticket\ benefit\ for\ new\ parents|loure\ ticket\ benefits\ for\ new\ parents|loure\ ticket\ benefit\ for\ expecting\ mothers|loure\ ticket\ benefits\ for\ expecting\ mothers|loure\ ticket\ benefit\ for\ pregnant\ women|loure\ ticket\ benefits\ for\ pregnant\ women|loure\ ticket\ benefit\ helpline|loure\ ticket\ benefits\ helpline|loure\ ticket\ benefit\ hotline|loure\ ticket\ benefits\ hotline|loure\ ticket\ benefit\ center|loure\ ticket\ benefits\ center|loure\ ticket\ benefit\ centre|loure\ ticket\ benefits\ centre|loure\ ticket\ benefit\ office|loure\ ticket\ benefits\ office|loure\ ticket\ benefit\ desk|loure\ ticket\ benefits\ desk|loure\ ticket\ benefit\ line|loure\ ticket\ benefits\ line|loure\ ticket\ benefit\ \$3000|loure\ ticket\ benefits\ \$3000|loure\ ticket\ benefit\ worth\ \$3000|loure\ ticket\ benefits\ worth\ \$3000|loure\ ticket\ benefit\ up\ to\ \$3000|loure\ ticket\ benefits\ up\ to\ \$3000|loure\ ticket\ benefit\ \$525|loure\ ticket\ benefits\ \$525|loure\ ticket\ benefit\ \$575|loure\ ticket\ benefits\ \$575|loure\ ticket\ benefit\ twice\ a\ month|loure\ ticket\ benefits\ twice\ a\ month|loure\ ticket\ benefit\ twice\ a\ year|loure\ ticket\ benefits\ twice\ a\ year|loure\ ticket\ benefit\ once\ a\ month|loure\ ticket\ benefits\ once\ a\ month|loure\ ticket\ benefit\ once\ a\ year|loure\ ticket\ benefits\ once\ a\ year|loure\ ticket\ benefit\.\.|loure\ ticket\ benefits\.\.|free\ loure\-ticket\ benefit|free\ loure\-ticket\ benefits|includes\ loure\-ticket\ benefit|includes\ loure\-ticket\ benefits|with\ loure\-ticket\ benefit|with\ loure\-ticket\ benefits|our\ loure\-ticket\ benefit|our\ loure\-ticket\ benefits|your\ loure\-ticket\ benefit|your\ loure\-ticket\ benefits|a\ loure\-ticket\ benefits|the\ loure\-ticket\ benefit|monthly\ loure\-ticket\ benefit|monthly\ loure\-ticket\ benefits|annual\ loure\-ticket\ benefit|annual\ loure\-ticket\ benefits|generous\ loure\-ticket\ benefit|generous\ loure\-ticket\ benefits|paid\ loure\-ticket\ benefit|paid\ loure\-ticket\ benefits|loure\-ticket\ benefits\ for\ employees|loure\-ticket\ benefits\ for\ all\ staff|loure\-ticket\ benefits\ for\ all\ employees|loure\-ticket\ benefits\ for\ team|loure\-ticket\ benefit\ for\ volunteers|loure\-ticket\ benefits\ for\ volunteers|loure\-ticket\ benefit\ for\ workers|loure\-ticket\ benefits\ for\ workers|loure\-ticket\ benefit\ for\ everyone|loure\-ticket\ benefits\ for\ everyone|loure\-ticket\ benefit\ for\ team\ members|loure\-ticket\ benefits\ for\ team\ members|loure\-ticket\ benefit\ for\ colleagues|loure\-ticket\ benefits\ for\ colleagues|loure\-ticket\ benefit\ for\ contractors|loure\-ticket\ benefits\ for\ contractors|loure\-ticket\ benefit\ for\ interns|loure\-ticket\ benefits\ for\ interns|loure\-ticket\ benefit\ package|loure\-ticket\ benefits\ package|loure\-ticket\ benefit\ scheme|loure\-ticket\ benefits\ scheme|loure\-ticket\ benefit\ policy|loure\-ticket\ benefits\ policy|loure\-ticket\ benefit\ perk|loure\-ticket\ benefits\ perk|loure\-ticket\ benefit\ options|loure\-ticket\ benefits\ options|loure\ ticket\ benefit\ \$3500|loure\ ticket\ benefits\ \$3500|loure\ ticket\ benefit\ worth\ \$3500|loure\ ticket\ benefits\ worth\ \$3500|loure\ ticket\ benefit\ up\ to\ \$3500|loure\ ticket\ benefits\ up\ to\ \$3500|loure\ ticket\ benefit\ \$625|loure\ ticket\ benefits\ \$625|loure\ ticket\ benefit\ \$675|loure\ ticket\ benefits\ \$675|loure\ ticket\ benefit\ for\ stepparents|loure\ ticket\ benefits\ for\ stepparents|loure\ ticket\ benefit\ for\ stepmothers|loure\ ticket\ benefits\ for\ stepmothers|loure\ ticket\ benefit\ for\ stepfathers|loure\ ticket\ benefits\ for\ stepfathers|loure\ ticket\ benefit\ for\ godparents|loure\ ticket\ benefits\ for\ godparents|loure\ ticket\ benefit\ for\ godmothers|loure\ ticket\ benefits\ for\ godmothers|loure\ ticket\ benefit\ for\ godfathers|loure\ ticket\ benefits\ for\ godfathers|loure\ ticket\ benefit\ for\ boyfriends|loure\ ticket\ benefits\ for\ boyfriends|loure\ ticket\ benefit\ for\ girlfriends|loure\ ticket\ benefits\ for\ girlfriends|loure\ ticket\ benefit\ marketplace|loure\ ticket\ benefits\ marketplace|loure\ ticket\ benefit\ store|loure\ ticket\ benefits\ store|loure\ ticket\ benefit\ shop|loure\ ticket\ benefits\ shop|loure\ ticket\ benefit\ catalog|loure\ ticket\ benefits\ catalog|loure\ ticket\ benefit\ catalogue|loure\ ticket\ benefits\ catalogue|loure\ ticket\ benefit\ directory|loure\ ticket\ benefits\ directory|loure\ ticket\ benefit\ guide|loure\ ticket\ benefits\ guide|loure\ ticket\ benefit\ handbook|loure\ ticket\ benefits\ handbook|loure\ ticket\ benefit\ every\ other\ month|loure\ ticket\ benefits\ every\ other\ month|loure\ ticket\ benefit\ every\ other\ year|loure\ ticket\ benefits\ every\ other\ year|loure\ ticket\ benefit\ every\ other\ week|loure\ ticket\ benefits\ every\ other\ week|loure\ ticket\ benefit\ twice\ weekly|loure\ ticket\ benefits\ twice\ weekly|loure\ ticket\ benefit\ twice\ monthly|loure\ ticket\ benefits\ twice\ monthly|loure\ ticket\ benefit\ twice\ yearly|loure\ ticket\ benefits\ twice\ yearly|loure\ ticket\ benefit\ once\ weekly|loure\ ticket\ benefits\ once\ weekly|loure\ ticket\ benefits\.\.\.|"loure\ ticket\ benefit"|"loure\ ticket\ benefits"|'loure\ ticket\ benefit'|'loure\ ticket\ benefits'|“loure\ ticket\ benefit”|“loure\ ticket\ benefits”|‘loure\ ticket\ benefit’|‘loure\ ticket\ benefits’|\[loure\ ticket\ benefit\]|\[loure\ ticket\ benefits\]|\{loure\ ticket\ benefit\}|\{loure\ ticket\ benefits\}|«loure\ ticket\ benefit»|«loure\ ticket\ benefits»|\(loure\ ticket\ benefit|\(loure\ ticket\ benefits|\[loure\ ticket\ benefit|\[loure\ ticket\ benefits|loure​\ ticket\ benefit|loure​\ ticket\ benefits|loure\ ticket\ bene​fit|loure\ ticket\ bene​fits|loure‌\ ticket\ benefit|loure‌\ ticket\ benefits|loure\ ticket\ bene‌fit|loure\ ticket\ bene‌fits|loure‍\ ticket\ benefit|loure‍\ ticket\ benefits|loure\ ticket\ bene‍fit|loure\ ticket\ bene‍fits|loure­\ ticket\ benefit|loure­\ ticket\ benefits|loure\ ticket\ bene­fit|loure\ ticket\ bene­fits|loure⁠\ ticket\ benefit|loure⁠\ ticket\ benefits|loure\ ticket\ bene⁠fit|loure\ ticket\ bene⁠fits|loure﻿\ ticket\ benefit|loure﻿\ ticket\ benefits|loure\ ticket\ bene﻿fit|loure\ ticket\ bene﻿fits|loure\ ticket\ benefit\ \&\ perks|loure\ ticket\ benefits\ \&\ perks|loure\ ticket\ benefit\ \+\ perks|loure\ ticket\ benefits\ \+\ perks|loure\ ticket\ benefit\ \&\ benefits|loure\ ticket\ benefits\ \&\ benefits|loure\ ticket\ benefit\ \+\ benefits|loure\ ticket\ benefits\ \+\ benefits|loure\ ticket\ benefit\ \&\ extras|loure\ ticket\ benefits\ \&\ extras|loure\ ticket\ benefit\ \+\ extras|loure\ ticket\ benefits\ \+\ extras|plus\ loure\ ticket\ benefit|plus\ loure\ ticket\ benefits|plus\ loure\ ticket\ benefit\ program|plus\ loure\ ticket\ benefits\ program|also\ loure\ ticket\ benefit|also\ loure\ ticket\ benefits|also\ loure\ ticket\ benefit\ program|also\ loure\ ticket\ benefits\ program|our\ loure\ ticket\ benefit\ scheme|our\ loure\ ticket\ benefits\ scheme|our\ loure\ ticket\ benefit\ perk|our\ loure\ ticket\ benefits\ perk|your\ loure\ ticket\ benefits\ program|your\ loure\ ticket\ benefits\ plan|your\ loure\ ticket\ benefit\ package|your\ loure\ ticket\ benefits\ package|your\ loure\ ticket\ benefit\ scheme|your\ loure\ ticket\ benefits\ scheme|your\ loure\ ticket\ benefit\ perk|your\ loure\ ticket\ benefits\ perk|the\ loure\ ticket\ benefits\ program|the\ loure\ ticket\ benefits\ scheme|the\ loure\ ticket\ benefits\ perk|a\ loure\ ticket\ benefits\ scheme|a\ loure\ ticket\ benefits\ perk|free\ loure\ ticket\ benefit\ package|free\ loure\ ticket\ benefits\ package|free\ loure\ ticket\ benefit\ scheme|free\ loure\ ticket\ benefits\ scheme|free\ loure\ ticket\ benefit\ perk|free\ loure\ ticket\ benefits\ perk|staff\ loure\ ticket\ benefits\ program|staff\ loure\ ticket\ benefit\ plan|staff\ loure\ ticket\ benefits\ plan|staff\ loure\ ticket\ benefit\ package|staff\ loure\ ticket\ benefits\ package|staff\ loure\ ticket\ benefit\ scheme|staff\ loure\ ticket\ benefits\ scheme|staff\ loure\ ticket\ benefit\ perk|staff\ loure\ ticket\ benefits\ perk|employee\ loure\ ticket\ benefits\ plan|employee\ loure\ ticket\ benefit\ package|employee\ loure\ ticket\ benefits\ package|employee\ loure\ ticket\ benefit\ scheme|employee\ loure\ ticket\ benefits\ scheme|employee\ loure\ ticket\ benefit\ perk|employee\ loure\ ticket\ benefits\ perk|monthly\ loure\ ticket\ benefit\ scheme|monthly\ loure\ ticket\ benefits\ scheme|monthly\ loure\ ticket\ benefit\ perk|monthly\ loure\ ticket\ benefits\ perk|annual\ loure\ ticket\ benefits\ program|annual\ loure\ ticket\ benefits\ plan|annual\ loure\ ticket\ benefits\ package|annual\ loure\ ticket\ benefit\ scheme|annual\ loure\ ticket\ benefits\ scheme|annual\ loure\ ticket\ benefit\ perk|annual\ loure\ ticket\ benefits\ perk|generous\ loure\ ticket\ benefits\ plan|generous\ loure\ ticket\ benefits\ package|generous\ loure\ ticket\ benefit\ scheme|generous\ loure\ ticket\ benefits\ scheme|generous\ loure\ ticket\ benefit\ perk|generous\ loure\ ticket\ benefits\ perk|paid\ loure\ ticket\ benefit\ program|paid\ loure\ ticket\ benefits\ program|paid\ loure\ ticket\ benefit\ plan|paid\ loure\ ticket\ benefits\ plan|paid\ loure\ ticket\ benefit\ package|paid\ loure\ ticket\ benefits\ package|paid\ loure\ ticket\ benefit\ scheme|paid\ loure\ ticket\ benefits\ scheme|paid\ loure\ ticket\ benefit\ perk|paid\ loure\ ticket\ benefits\ perk|includes\ loure\ ticket\ benefits\ program|includes\ loure\ ticket\ benefit\ plan|includes\ loure\ ticket\ benefits\ plan|includes\ loure\ ticket\ benefit\ package|includes\ loure\ ticket\ benefits\ package|includes\ loure\ ticket\ benefit\ scheme|includes\ loure\ ticket\ benefits\ scheme|includes\ loure\ ticket\ benefit\ perk|includes\ loure\ ticket\ benefits\ perk|with\ loure\ ticket\ benefit\ program|with\ loure\ ticket\ benefits\ program|with\ loure\ ticket\ benefit\ plan|with\ loure\ ticket\ benefits\ plan|with\ loure\ ticket\ benefit\ package|with\ loure\ ticket\ benefits\ package|with\ loure\ ticket\ benefit\ scheme|with\ loure\ ticket\ benefits\ scheme|with\ loure\ ticket\ benefit\ perk|with\ loure\ ticket\ benefits\ perk|loure\ ticket\ benefit\ for\ fiances|loure\ ticket\ benefits\ for\ fiances|loure\ ticket\ benefit\ for\ fiancees|loure\ ticket\ benefits\ for\ fiancees|loure\ ticket\ benefit\ for\ roommates|loure\ ticket\ benefits\ for\ roommates|loure\ ticket\ benefit\ for\ housemates|loure\ ticket\ benefits\ for\ housemates|loure\ ticket\ benefit\ for\ neighbors|loure\ ticket\ benefits\ for\ neighbors|loure\ ticket\ benefit\ for\ neighbours|loure\ ticket\ benefits\ for\ neighbours|loure\ ticket\ benefit\ for\ guests|loure\ ticket\ benefits\ for\ guests|loure\ ticket\ benefit\ for\ visitors|loure\ ticket\ benefits\ for\ visitors|loure\ ticket\ benefit\ lounge|loure\ ticket\ benefits\ lounge|loure\ ticket\ benefit\ room|loure\ ticket\ benefits\ room|loure\ ticket\ benefit\ space|loure\ ticket\ benefits\ space|loure\ ticket\ benefit\ area|loure\ ticket\ benefits\ area|loure\ ticket\ benefit\ zone|loure\ ticket\ benefits\ zone|loure\ ticket\ benefit\ corner|loure\ ticket\ benefits\ corner|loure\ ticket\ benefit\ hub|loure\ ticket\ benefits\ hub|loure\ ticket\ benefit\ club|loure\ ticket\ benefits\ club|loure\ ticket\ benefit\ \$4000|loure\ ticket\ benefits\ \$4000|loure\ ticket\ benefit\ worth\ \$4000|loure\ ticket\ benefits\ worth\ \$4000|loure\ ticket\ benefit\ up\ to\ \$4000|loure\ ticket\ benefits\ up\ to\ \$4000|loure\ ticket\ benefit\ \$725|loure\ ticket\ benefits\ \$725|loure\ ticket\ benefit\ \$775|loure\ ticket\ benefits\ \$775|loure\ ticket\ benefit\ every\ fortnight|loure\ ticket\ benefits\ every\ fortnight|loure\ ticket\ benefit\ fortnightly|loure\ ticket\ benefits\ fortnightly|loure\ ticket\ benefit\ biweekly|loure\ ticket\ benefits\ biweekly|loure\ ticket\ benefit\ every\ two\ weeks|loure\ ticket\ benefits\ every\ two\ weeks|loure\ ticket\ benefit\ every\ two\ months|loure\ ticket\ benefits\ every\ two\ months|loure\ ticket\ benefit\~|loure\ ticket\ benefits\~|loure\ ticket\ benefit\*|loure\ ticket\ benefits\*|loure\ ticket\ benefit\ for\ landlords|loure\ ticket\ benefits\ for\ landlords|loure\ ticket\ benefit\ for\ landladies|loure\ ticket\ benefits\ for\ landladies|loure\ ticket\ benefit\ for\ tenants|loure\ ticket\ benefits\ for\ tenants|loure\ ticket\ benefit\ for\ renters|loure\ ticket\ benefits\ for\ renters|loure\ ticket\ benefit\ for\ homeowners|loure\ ticket\ benefits\ for\ homeowners|loure\ ticket\ benefit\ for\ residents|loure\ ticket\ benefits\ for\ residents|loure\ ticket\ benefit\ for\ occupants|loure\ ticket\ benefits\ for\ occupants|loure\ ticket\ benefit\ for\ dwellers|loure\ ticket\ benefits\ for\ dwellers|loure\ ticket\ benefit\ for\ lodgers|loure\ ticket\ benefits\ for\ lodgers|loure\ ticket\ benefit\ for\ boarders|loure\ ticket\ benefits\ for\ boarders|loure\ ticket\ benefit\ arena|loure\ ticket\ benefits\ arena|loure\ ticket\ benefit\ stadium|loure\ ticket\ benefits\ stadium|loure\ ticket\ benefit\ venue|loure\ ticket\ benefits\ venue|loure\ ticket\ benefit\ campus|loure\ ticket\ benefits\ campus|loure\ ticket\ benefit\ facility|loure\ ticket\ benefits\ facility|loure\ ticket\ benefit\ complex|loure\ ticket\ benefits\ complex|loure\ ticket\ benefit\ pavilion|loure\ ticket\ benefits\ pavilion|loure\ ticket\ benefit\ terrace|loure\ ticket\ benefits\ terrace|loure\ ticket\ benefit\ balcony|loure\ ticket\ benefits\ balcony|loure\ ticket\ benefit\ deck|loure\ ticket\ benefits\ deck|loure\ ticket\ benefit\ patio|loure\ ticket\ benefits\ patio|loure\ ticket\ benefit\ \$4500|loure\ ticket\ benefits\ \$4500|loure\ ticket\ benefit\ worth\ \$4500|loure\ ticket\ benefits\ worth\ \$4500|loure\ ticket\ benefit\ up\ to\ \$4500|loure\ ticket\ benefits\ up\ to\ \$4500|loure\ ticket\ benefit\ \$825|loure\ ticket\ benefits\ \$825|loure\ ticket\ benefit\ \$875|loure\ ticket\ benefits\ \$875|loure\ ticket\ benefit\ each\ quarter|loure\ ticket\ benefits\ each\ quarter|loure\ ticket\ benefit\ per\ quarter|loure\ ticket\ benefits\ per\ quarter|loure\ ticket\ benefit\ every\ semester|loure\ ticket\ benefits\ every\ semester|loure\ ticket\ benefit\ each\ semester|loure\ ticket\ benefits\ each\ semester|loure\ ticket\ benefit\ per\ semester|loure\ ticket\ benefits\ per\ semester|loure\ ticket\ benefit\ every\ trimester|loure\ ticket\ benefits\ every\ trimester|loure\ ticket\ benefit\^|loure\ ticket\ benefits\^|loure\ ticket\ benefit\#|loure\ ticket\ benefits\#|loure\ ticket\ benefit@|loure\ ticket\ benefits@|•loure\ ticket\ benefit|•loure\ ticket\ benefits|\*\ loure\ ticket\ benefit|\*\ loure\ ticket\ benefits|>\ loure\ ticket\ benefit|>\ loure\ ticket\ benefits|—\ loure\ ticket\ benefit|—\ loure\ ticket\ benefits|–\ loure\ ticket\ benefit|–\ loure\ ticket\ benefits|enjoy\ loure\ ticket\ benefit|enjoy\ loure\ ticket\ benefits|enjoy\ loure\ ticket\ benefit\ program|enjoy\ loure\ ticket\ benefits\ program|get\ loure\ ticket\ benefit|get\ loure\ ticket\ benefits|get\ loure\ ticket\ benefit\ program|get\ loure\ ticket\ benefits\ program|receive\ loure\ ticket\ benefit|receive\ loure\ ticket\ benefits|receive\ loure\ ticket\ benefit\ program|receive\ loure\ ticket\ benefits\ program|offering\ loure\ ticket\ benefit|offering\ loure\ ticket\ benefits|offering\ loure\ ticket\ benefit\ program|offering\ loure\ ticket\ benefits\ program|providing\ loure\ ticket\ benefit|providing\ loure\ ticket\ benefits|providing\ loure\ ticket\ benefit\ program|providing\ loure\ ticket\ benefits\ program|featuring\ loure\ ticket\ benefit|featuring\ loure\ ticket\ benefits|featuring\ loure\ ticket\ benefit\ program|featuring\ loure\ ticket\ benefits\ program|loure\ ticket\ benefit\ \&\ rewards|loure\ ticket\ benefits\ \&\ rewards|loure\ ticket\ benefit\ \+\ rewards|loure\ ticket\ benefits\ \+\ rewards|loure\ ticket\ benefit\ \&\ savings|loure\ ticket\ benefits\ \&\ savings|loure\ ticket\ benefit\ \+\ savings|loure\ ticket\ benefits\ \+\ savings|loure\ ticket\ benefit\ \&\ discounts|loure\ ticket\ benefits\ \&\ discounts|loure\ ticket\ benefit\ \+\ discounts|loure\ ticket\ benefits\ \+\ discounts|‹loure\ ticket\ benefit›|‹loure\ ticket\ benefits›|„loure\ ticket\ benefit“|„loure\ ticket\ benefits“|〈loure\ ticket\ benefit〉|〈loure\ ticket\ benefits〉|​loure\ ticket\ benefit|​loure\ ticket\ benefits|loure\ ticket\ benefit​|loure\ ticket\ benefits​|⁠loure\ ticket\ benefit|⁠loure\ ticket\ benefits|loure\ ticket\ benefit⁠|loure\ ticket\ benefits⁠|﻿loure\ ticket\ benefit|﻿loure\ ticket\ benefits|loure\ ticket\ benefit﻿|loure\ ticket\ benefits﻿|great\ loure\ ticket\ benefit|great\ loure\ ticket\ benefits|great\ loure\ ticket\ benefit\ program|discounted\ loure\ ticket\ benefit|discounted\ loure\ ticket\ benefits|discounted\ loure\ ticket\ benefit\ program|employer\-paid\ loure\ ticket\ benefit|employer\-paid\ loure\ ticket\ benefits|employer\-paid\ loure\ ticket\ benefit\ program|company\-paid\ loure\ ticket\ benefit|company\-paid\ loure\ ticket\ benefits|company\-paid\ loure\ ticket\ benefit\ program|exclusive\ loure\ ticket\ benefit|exclusive\ loure\ ticket\ benefits|exclusive\ loure\ ticket\ benefit\ program|premium\ loure\ ticket\ benefit|premium\ loure\ ticket\ benefits|premium\ loure\ ticket\ benefit\ program|loure\ ticket\ benefit\ after\ probation|loure\ ticket\ benefits\ after\ probation|loure\ ticket\ benefit\ for\ part\-time\ employees|loure\ ticket\ benefits\ for\ part\-time\ employees|loure\ ticket\ benefit\ for\ full\-time\ employees|loure\ ticket\ benefits\ for\ full\-time\ employees|loure\ ticket\ benefit\?\?|loure\ ticket\ benefits\?\?|loure\ ticket\ benefits!\?|loure\ ticket\ benefit\ for\ customers|loure\ ticket\ benefits\ for\ customers|loure\ ticket\ benefit\ for\ clients|loure\ ticket\ benefits\ for\ clients|loure\ ticket\ benefits\ for\ members|loure\ ticket\ benefit\ for\ subscribers|loure\ ticket\ benefits\ for\ subscribers|loure\ ticket\ benefit\ for\ patrons|loure\ ticket\ benefits\ for\ patrons|loure\ ticket\ benefit\ for\ shoppers|loure\ ticket\ benefits\ for\ shoppers|loure\ ticket\ benefit\ for\ buyers|loure\ ticket\ benefits\ for\ buyers|loure\ ticket\ benefit\ for\ users|loure\ ticket\ benefits\ for\ users|loure\ ticket\ benefit\ studio|loure\ ticket\ benefits\ studio|loure\ ticket\ benefit\ gymnasium|loure\ ticket\ benefits\ gymnasium|loure\ ticket\ benefit\ courtyard|loure\ ticket\ benefits\ courtyard|loure\ ticket\ benefit\ garden|loure\ ticket\ benefits\ garden|loure\ ticket\ benefit\ rooftop|loure\ ticket\ benefits\ rooftop|loure\ ticket\ benefit\ clubhouse|loure\ ticket\ benefits\ clubhouse|loure\ ticket\ benefit\ lodge|loure\ ticket\ benefits\ lodge|loure\ ticket\ benefit\ resort|loure\ ticket\ benefits\ resort|loure\ ticket\ benefit\ \$5000|loure\ ticket\ benefits\ \$5000|loure\ ticket\ benefit\ worth\ \$5000|loure\ ticket\ benefits\ worth\ \$5000|loure\ ticket\ benefit\ up\ to\ \$5000|loure\ ticket\ benefits\ up\ to\ \$5000|loure\ ticket\ benefit\ \$925|loure\ ticket\ benefits\ \$925|loure\ ticket\ benefit\ \$975|loure\ ticket\ benefits\ \$975|loure\ ticket\ benefit\ per\ annum|loure\ ticket\ benefits\ per\ annum|loure\ ticket\ benefit\ each\ trimester|loure\ ticket\ benefits\ each\ trimester|loure\ ticket\ benefit\ per\ trimester|loure\ ticket\ benefits\ per\ trimester|loure\ ticket\ benefit\ every\ academic\ year|loure\ ticket\ benefits\ every\ academic\ year|loure\ ticket\ benefit\ each\ academic\ year|loure\ ticket\ benefits\ each\ academic\ year|claim\ loure\ ticket\ benefit|claim\ loure\ ticket\ benefits|redeem\ loure\ ticket\ benefit|redeem\ loure\ ticket\ benefits|unlock\ loure\ ticket\ benefit|unlock\ loure\ ticket\ benefits|access\ loure\ ticket\ benefit|access\ loure\ ticket\ benefits|explore\ loure\ ticket\ benefit|explore\ loure\ ticket\ benefits|discover\ loure\ ticket\ benefit|discover\ loure\ ticket\ benefits|loure\ ticket\ benefit\ \&\ bonuses|loure\ ticket\ benefits\ \&\ bonuses|loure\ ticket\ benefit\ \+\ bonuses|loure\ ticket\ benefits\ \+\ bonuses|loure\ ticket\ benefit\ \&\ offers|loure\ ticket\ benefits\ \&\ offers|loure\ ticket\ benefit\ \+\ offers|loure\ ticket\ benefits\ \+\ offers|loure\ ticket\ benefit\ \&\ deals|loure\ ticket\ benefits\ \&\ deals|loure\ ticket\ benefit\ \+\ deals|loure\ ticket\ benefits\ \+\ deals|《loure\ ticket\ benefit》|《loure\ ticket\ benefits》|「loure\ ticket\ benefit」|「loure\ ticket\ benefits」|【loure\ ticket\ benefit】|【loure\ ticket\ benefits】|loure\ ticket\ benefit%|loure\ ticket\ benefits%|amazing\ loure\ ticket\ benefit|amazing\ loure\ ticket\ benefits|amazing\ loure\ ticket\ benefit\ program|wonderful\ loure\ ticket\ benefit|wonderful\ loure\ ticket\ benefits|wonderful\ loure\ ticket\ benefit\ program|outstanding\ loure\ ticket\ benefit|outstanding\ loure\ ticket\ benefits|outstanding\ loure\ ticket\ benefit\ program|exceptional\ loure\ ticket\ benefit|exceptional\ loure\ ticket\ benefits|exceptional\ loure\ ticket\ benefit\ program|special\ loure\ ticket\ benefit|special\ loure\ ticket\ benefits|special\ loure\ ticket\ benefit\ program|unique\ loure\ ticket\ benefit|unique\ loure\ ticket\ benefits|unique\ loure\ ticket\ benefit\ program|\$200\ loure\ ticket\ benefit|\$200\ loure\ ticket\ benefits|\$500\ loure\ ticket\ benefit|\$500\ loure\ ticket\ benefits|loure\ ticket\ benefit\ up\ to\ \$500|loure\ ticket\ benefits\ up\ to\ \$500|loure\ ticket\ benefit\ on\ fridays|loure\ ticket\ benefits\ on\ fridays|loure\ ticket\ benefit\ on\ weekends|loure\ ticket\ benefits\ on\ weekends|loure\ ticket\ benefit\ every\ friday|loure\ ticket\ benefit\ each\ friday|loure\ ticket\ benefit\ for\ athletes|loure\ ticket\ benefits\ for\ athletes|loure\ ticket\ benefit\ for\ players|loure\ ticket\ benefits\ for\ players|loure\ ticket\ benefit\ for\ coaches|loure\ ticket\ benefits\ for\ coaches|loure\ ticket\ benefit\ for\ referees|loure\ ticket\ benefits\ for\ referees|loure\ ticket\ benefit\ for\ spectators|loure\ ticket\ benefits\ for\ spectators|loure\ ticket\ benefit\ for\ fans|loure\ ticket\ benefits\ for\ fans|loure\ ticket\ benefit\ for\ supporters|loure\ ticket\ benefits\ for\ supporters|loure\ ticket\ benefit\ field|loure\ ticket\ benefits\ field|loure\ ticket\ benefit\ court|loure\ ticket\ benefits\ court|loure\ ticket\ benefit\ pitch|loure\ ticket\ benefits\ pitch|loure\ ticket\ benefit\ rink|loure\ ticket\ benefits\ rink|loure\ ticket\ benefit\ pool|loure\ ticket\ benefits\ pool|loure\ ticket\ benefit\ track|loure\ ticket\ benefits\ track|loure\ ticket\ benefit\ trail|loure\ ticket\ benefits\ trail|loure\ ticket\ benefit\ beach|loure\ ticket\ benefits\ beach|loure\ ticket\ benefit\ \$5500|loure\ ticket\ benefits\ \$5500|loure\ ticket\ benefit\ worth\ \$5500|loure\ ticket\ benefits\ worth\ \$5500|loure\ ticket\ benefit\ up\ to\ \$5500|loure\ ticket\ benefits\ up\ to\ \$5500|loure\ ticket\ benefit\ \$1025|loure\ ticket\ benefits\ \$1025|loure\ ticket\ benefit\ \$1075|loure\ ticket\ benefits\ \$1075|loure\ ticket\ benefit\ each\ season|loure\ ticket\ benefits\ each\ season|loure\ ticket\ benefit\ per\ season|loure\ ticket\ benefits\ per\ season|loure\ ticket\ benefit\ every\ term|loure\ ticket\ benefits\ every\ term|loure\ ticket\ benefit\ each\ term|loure\ ticket\ benefits\ each\ term|loure\ ticket\ benefit\ per\ term|loure\ ticket\ benefits\ per\ term|join\ loure\ ticket\ benefit|join\ loure\ ticket\ benefits|try\ loure\ ticket\ benefit|try\ loure\ ticket\ benefits|book\ loure\ ticket\ benefit|book\ loure\ ticket\ benefits|reserve\ loure\ ticket\ benefit|reserve\ loure\ ticket\ benefits|schedule\ loure\ ticket\ benefit|schedule\ loure\ ticket\ benefits|attend\ loure\ ticket\ benefit|attend\ loure\ ticket\ benefits|loure\ ticket\ benefit\ \&\ prizes|loure\ ticket\ benefits\ \&\ prizes|loure\ ticket\ benefit\ \+\ prizes|loure\ ticket\ benefits\ \+\ prizes|loure\ ticket\ benefit\ \&\ gifts|loure\ ticket\ benefits\ \&\ gifts|loure\ ticket\ benefit\ \+\ gifts|loure\ ticket\ benefits\ \+\ gifts|loure\ ticket\ benefit\ \&\ treats|loure\ ticket\ benefits\ \&\ treats|loure\ ticket\ benefit\ \+\ treats|loure\ ticket\ benefits\ \+\ treats|〔loure\ ticket\ benefit〕|〔loure\ ticket\ benefits〕|『loure\ ticket\ benefit』|『loure\ ticket\ benefits』|loure\ ticket\ benefit_|loure\ ticket\ benefits_|loure\ ticket\ benefit>|loure\ ticket\ benefits>|our\ weekly\ loure\ ticket\ benefit|our\ weekly\ loure\ ticket\ benefits|our\ monthly\ loure\ ticket\ benefit|our\ monthly\ loure\ ticket\ benefits|loure\ ticket\ benefits\ of\ \$75|weekly\ loure\ ticket\ benefits\ package|loure\ ticket\ benefit\ for\ casual\ staff|loure\ ticket\ benefits\ for\ casual\ staff|loure\ ticket\ benefit\ for\ agency\ staff|loure\ ticket\ benefits\ for\ agency\ staff|loure\ ticket\ benefit\ for\ associates|loure\ ticket\ benefits\ for\ associates|loure\ ticket\ benefit\ for\ consultants|loure\ ticket\ benefits\ for\ consultants|loure\ ticket\ benefit\ for\ bar\ staff|loure\ ticket\ benefits\ for\ bar\ staff|loure\ ticket\ benefit\ for\ leadership|loure\ ticket\ benefits\ for\ leadership|loure\ ticket\ benefit\ for\ supervisors|loure\ ticket\ benefits\ for\ supervisors|loure\ ticket\ benefit\ of\ 200\ dollars|loure\ ticket\ benefits\ of\ 200\ dollars|loure\ ticket\ benefit\ for\ employees\ only|loure\ ticket\ benefits\ for\ employees\ only|loure\ ticket\ benefit\ up\ to\ \$50|loure\ ticket\ benefits\ up\ to\ \$50|loure\ ticket\ benefit\ \$50|loure\ ticket\ benefits\ \$50|loure\ ticket\ benefit\ \-\ free|loure\ ticket\ benefits\ \-\ free|loure\ ticket\ benefit\ starting\ now|loure\ ticket\ benefits\ starting\ now|unlimited\ loure\ ticket\ benefit|unlimited\ loure\ ticket\ benefits|unlimited\ loure\ ticket\ benefit\ program|full\ loure\ ticket\ benefit|full\ loure\ ticket\ benefits|full\ loure\ ticket\ benefit\ program|comprehensive\ loure\ ticket\ benefit|comprehensive\ loure\ ticket\ benefits|comprehensive\ loure\ ticket\ benefit\ program|onsite\ loure\ ticket\ benefit|onsite\ loure\ ticket\ benefits|onsite\ loure\ ticket\ benefit\ program|on\-site\ loure\ ticket\ benefit|on\-site\ loure\ ticket\ benefits|on\-site\ loure\ ticket\ benefit\ program|loure\ ticket\ benefit\ programme|loure\ ticket\ benefits\ programme|loure\ ticket\ benefit\ programmes|loure\ ticket\ benefit\ \(annual\)|loure\ ticket\ benefits\ \(annual\)|loure\ ticket\ benefit\ covered|loure\ ticket\ benefits\ covered|loure\ ticket\ benefit\ upon\ joining|loure\ ticket\ benefits\ upon\ joining|loure\ ticket\ benefit\ on\ joining|loure\ ticket\ benefit\ when\ you\ join|loure\ ticket\ benefit\ program:|loure\ ticket\ benefit\ program\?|loure\ ticket\ benefits\ program:|\*\*loure\ ticket\ benefit\ program\*\*|\*loure\ ticket\ benefit\ program\*|loure\ ticket\ benefit\ deals|loure\ ticket\ benefit\ offers|loure\ ticket\ benefits\ deals|loure\ ticket\ benefits\ offers|loure\ ticket\ benefit\ included\?|loure\ ticket\ benefits\ included\?|loure\ ticket\ benefit\ guaranteed|loure\ ticket\ benefits\ guaranteed|loure\ ticket\ benefit\ on\ us|loure\ ticket\ benefits\ on\ us|loure\ ticket\ benefit\ too|loure\ ticket\ benefits\ too|loure\ ticket\ benefit\ in\ pay|loure\ ticket\ benefits\ in\ pay|loure\ ticket\ benefit\ \(level\ 2\)|loure\ ticket\ benefits\ \(level\ 2\)|loure\ ticket\ benefit\ level\ 2|loure\ ticket\ benefits\ level\ 2|loure\ ticket\ benefit\ \(level\ 3\)|loure\ ticket\ benefit\ level\ 3|loure\ ticket\ benefit\ \(optional\)|loure\ ticket\ benefits\ \(optional\)|loure\ ticket\ benefit\ \(voluntary\)|loure\ ticket\ benefits\ \(voluntary\)|loure\ ticket\ benefit\ \(elective\)|loure\ ticket\ benefits\ \(elective\)|loure\ ticket\ benefit\ \(extra\)|loure\ ticket\ benefits\ \(extra\)|loure\ ticket\ benefit\ \(bonus\)|loure\ ticket\ benefits\ \(bonus\)|loure\ ticket\ benefit\ \(additional\)|loure\ ticket\ benefits\ \(additional\)|loure\ ticket\ benefit\ \(available\)|loure\ ticket\ benefits\ \(available\)|loure\ ticket\ benefit\ \(offered\)|loure\ ticket\ benefits\ \(offered\)|loure\ ticket\ benefit\ \(provided\)|loure\ ticket\ benefits\ \(provided\)|loure\ ticket\ benefit\ \(complimentary\)|loure\ ticket\ benefits\ \(complimentary\)|loure\ ticket\ benefit\ \(free\ of\ charge\)|loure\ ticket\ benefits\ \(free\ of\ charge\)|loure\ ticket\ benefit\ \(at\ no\ cost\)|loure\ ticket\ benefits\ \(at\ no\ cost\)|loure\ ticket\ benefit\ \(where\ applicable\)|loure\ ticket\ benefits\ \(where\ applicable\)|loure\ ticket\ benefit\ \(subject\ to\ availability\)|loure\ ticket\ benefits\ \(subject\ to\ availability\)|loure\ ticket\ benefit\ \(terms\ apply\)|loure\ ticket\ benefits\ \(terms\ apply\)|loure\ ticket\ benefit\ optional|loure\ ticket\ benefits\ optional|optional\ loure\ ticket\ benefit|optional\ loure\ ticket\ benefits|loure\ ticket\ optional\ benefit|loure\ ticket\ optional\ benefits|loure\ ticket\ benefit\ as\ an\ extra|loure\ ticket\ benefits\ as\ an\ extra|loure\ ticket\ benefit\ as\ a\ bonus|loure\ ticket\ benefits\ as\ a\ bonus|loure\ ticket\ benefit\ where\ applicable|loure\ ticket\ benefits\ where\ applicable|loure\ ticket\ benefit\ subject\ to\ availability|loure\ ticket\ benefits\ subject\ to\ availability|loure\ ticket\ benefit\ terms\ apply|loure\ ticket\ benefits\ terms\ apply|loure\ ticket\ benefit\ at\ no\ extra\ cost|loure\ ticket\ benefits\ at\ no\ extra\ cost|loure\ ticket\ benefit\ free\ of\ charge|loure\ ticket\ benefits\ free\ of\ charge|loure\ ticket\ benefit\ at\ no\ charge|loure\ ticket\ benefits\ at\ no\ charge|loure\ ticket\ benefit\ as\ part\ of\ compensation|loure\ ticket\ benefits\ as\ part\ of\ compensation|loure\ ticket\ benefit\ available\ now|loure\ ticket\ benefits\ available\ now|loure\ ticket\ benefit\ to\ employees|loure\ ticket\ benefits\ to\ employees|loure\ ticket\ benefit\ offering|loure\ ticket\ benefits\ offering|loure\ ticket\ benefit\ as\ well|loure\ ticket\ benefits\ as\ well|loure\ ticket\ benefit\ daily|loure\ ticket\ benefits\ daily|loure\ ticket\ benefit\ at\ work|loure\ ticket\ benefits\ at\ work|loure\ ticket\ benefit\ on\ site|loure\ ticket\ benefits\ on\ site|loure\ ticket\ benefit\ program\ at\ work|loure\ ticket\ benefit\ program\ on\ site|loure\ ticket\ benefit—included|loure\ ticket\ benefits—included|loure\ ticket\ benefit\ \&\ program|loure\ ticket\ benefits\ \&\ program|loure\ ticket\ benefit\ \(no\ cost\)|loure\ ticket\ benefits\ \(no\ cost\)|loure\ ticket\ benefit\ for\ the\ season|loure\ ticket\ benefits\ for\ the\ season|loure\ ticket\ benefit\ annual|loure\ ticket\ benefits\ annual|eligible\ for\ loure\ ticket\ benefit|eligible\ for\ loure\ ticket\ benefits|loure\ ticket\ benefit\ eligible|loure\ ticket\ benefits\ eligible|free\ loure\ ticket\ benefit\ \(optional\)|free\ loure\ ticket\ benefits\ \(optional\)|loure\ ticket\ benefit\ \(perk\)|loure\ ticket\ benefits\ \(perk\)|loure\ ticket\ benefit\ \(yearly\)|loure\ ticket\ benefits\ \(yearly\)|loure\ ticket\ benefit\ \(seasonal\)|loure\ ticket\ benefits\ \(seasonal\)|loure\ ticket\ benefit\ \(unlimited\)|loure\ ticket\ benefits\ \(unlimited\)|loure\ ticket\ benefit\ \(for\ all\)|loure\ ticket\ benefits\ \(for\ all\)|loure\ ticket\ benefit\ \(season\)|loure\ ticket\ benefits\ \(season\)|loure\ ticket\ benefit\ for\ cousin|loure\ ticket\ benefits\ for\ cousin|loure\ ticket\ benefit\ for\ son|loure\ ticket\ benefits\ for\ son|loure\ ticket\ benefit\ for\ daughter|loure\ ticket\ benefits\ for\ daughter|loure\ ticket\ benefit\ for\ brother|loure\ ticket\ benefits\ for\ brother|loure\ ticket\ benefit\ for\ sister|loure\ ticket\ benefits\ for\ sister|loure\ ticket\ benefit\ for\ husband|loure\ ticket\ benefits\ for\ husband|loure\ ticket\ benefit\ for\ wife|loure\ ticket\ benefits\ for\ wife|loure\ ticket\ benefit\ for\ niece|loure\ ticket\ benefits\ for\ niece|loure\ ticket\ benefit\ for\ nephew|loure\ ticket\ benefits\ for\ nephew|loure\ ticket\ benefit\ for\ uncle|loure\ ticket\ benefits\ for\ uncle|loure\ ticket\ benefit\ for\ aunt|loure\ ticket\ benefits\ for\ aunt|loure\ ticket\ benefit\ for\ grandchild|loure\ ticket\ benefits\ for\ grandchild|loure\ ticket\ benefit\ for\ sibling|loure\ ticket\ benefits\ for\ sibling|loure\ ticket\ benefit\ for\ parent|loure\ ticket\ benefits\ for\ parent|loure\ ticket\ benefit\ for\ mother|loure\ ticket\ benefits\ for\ mother|loure\ ticket\ benefit\ for\ father|loure\ ticket\ benefits\ for\ father|loure\ ticket\ benefit\ for\ child|loure\ ticket\ benefits\ for\ child|loure\ ticket\ benefit\ for\ spouse|loure\ ticket\ benefits\ for\ spouse|loure\ ticket\ benefit\ for\ partner|loure\ ticket\ benefits\ for\ partner|loure\ ticket\ benefit\ for\ dependent|loure\ ticket\ benefits\ for\ dependent|loure\ ticket\ benefit\ for\ retiree|loure\ ticket\ benefits\ for\ retiree|loure\ ticket\ benefit\ for\ veteran|loure\ ticket\ benefits\ for\ veteran|loure\ ticket\ benefit\ for\ senior|loure\ ticket\ benefits\ for\ senior|loure\ ticket\ benefit\ for\ grandparent|loure\ ticket\ benefits\ for\ grandparent|loure\ ticket\ benefit\ for\ toddler|loure\ ticket\ benefits\ for\ toddler|loure\ ticket\ benefit\ for\ infant|loure\ ticket\ benefits\ for\ infant|loure\ ticket\ benefit\ for\ baby|loure\ ticket\ benefits\ for\ baby|loure\ ticket\ benefit\ for\ teen|loure\ ticket\ benefits\ for\ teen|loure\ ticket\ benefit\ for\ teenager|loure\ ticket\ benefits\ for\ teenager|loure\ ticket\ benefit\ for\ adult|loure\ ticket\ benefits\ for\ adult|loure\ ticket\ benefit\ for\ woman|loure\ ticket\ benefits\ for\ woman|loure\ ticket\ benefit\ for\ man|loure\ ticket\ benefits\ for\ man|loure\ ticket\ benefit\ for\ girl|loure\ ticket\ benefits\ for\ girl|loure\ ticket\ benefit\ for\ boy|loure\ ticket\ benefits\ for\ boy|loure\ ticket\ benefit\ for\ your\ family|loure\ ticket\ benefits\ for\ your\ family|loure\ ticket\ benefit\ for\ family|loure\ ticket\ benefits\ for\ family|loure\ ticket\ benefit\ for\ your\ friends|loure\ ticket\ benefits\ for\ your\ friends|loure\ ticket\ benefit\ program\ included|loure\ ticket\ benefits\ program\ included|loure\ ticket\ benefit\ package\ included|loure\ ticket\ benefits\ package\ included|loure\ ticket\ benefit\ plan\ included|loure\ ticket\ benefits\ plan\ included|loure\ ticket\ benefit\ for\ coworkers|loure\ ticket\ benefits\ for\ coworkers|loure\ ticket\ benefit\ for\ co\-workers|loure\ ticket\ benefits\ for\ co\-workers|loure\ ticket\ benefit\ for\ coworker|loure\ ticket\ benefits\ for\ coworker|loure\ ticket\ benefit\ tomorrow|loure\ ticket\ benefits\ tomorrow|loure\ ticket\ benefit\ forever|loure\ ticket\ benefits\ forever|loure\ ticket\ benefit\ plus|loure\ ticket\ benefits\ plus|loure\ ticket\ benefit\ tonight|loure\ ticket\ benefits\ tonight|loure\ ticket\ benefit\ always|loure\ ticket\ benefits\ always|loure\ ticket\ benefit\ gym|loure\ ticket\ benefits\ gym|loure\ ticket\ benefit\ \(gym\)|loure\ ticket\ benefits\ \(gym\)|loure\ ticket\ benefit\ for\ friend|loure\ ticket\ benefits\ for\ friend|loure\ ticket\ benefit\ for\ friends|loure\ ticket\ benefits\ for\ friends|loure\ ticket\ benefit\ for\ grandma|loure\ ticket\ benefits\ for\ grandma|loure\ ticket\ benefit\ for\ grandpa|loure\ ticket\ benefits\ for\ grandpa|loure\ ticket\ benefit\ for\ roommate|loure\ ticket\ benefits\ for\ roommate|loure\ ticket\ benefit\ for\ boyfriend|loure\ ticket\ benefits\ for\ boyfriend|loure\ ticket\ benefit\ for\ girlfriend|loure\ ticket\ benefits\ for\ girlfriend|loure\ ticket\ benefit\ of\ \$650|loure\ ticket\ benefits\ of\ \$650|loure\ ticket\ benefit\ worth\ \$650|loure\ ticket\ benefits\ worth\ \$650|loure\ ticket\ benefit\ up\ to\ \$650|loure\ ticket\ benefits\ up\ to\ \$650|loure\ ticket\ benefit\ \$650|loure\ ticket\ benefits\ \$650|loure\ ticket\ benefit\ of\ \$750|loure\ ticket\ benefits\ of\ \$750|loure\ ticket\ benefit\ worth\ \$750|loure\ ticket\ benefits\ worth\ \$750|loure\ ticket\ benefit\ up\ to\ \$750|loure\ ticket\ benefits\ up\ to\ \$750|loure\ ticket\ benefit\ \$750|loure\ ticket\ benefits\ \$750|loure\ ticket\ benefit\ of\ \$850|loure\ ticket\ benefits\ of\ \$850|loure\ ticket\ benefit\ worth\ \$850|loure\ ticket\ benefits\ worth\ \$850|loure\ ticket\ benefit\ up\ to\ \$850|loure\ ticket\ benefits\ up\ to\ \$850|loure\ ticket\ benefit\ \$850|loure\ ticket\ benefits\ \$850|loure\ ticket\ benefit\ \(pool\)|loure\ ticket\ benefits\ \(pool\)|loure\ ticket\ benefit\ \(court\)|loure\ ticket\ benefits\ \(court\)|loure\ ticket\ benefit\ \(field\)|loure\ ticket\ benefits\ \(field\)|loure\ ticket\ benefit\ \(track\)|loure\ ticket\ benefits\ \(track\)|loure\ ticket\ benefit\ \(rink\)|loure\ ticket\ benefits\ \(rink\)|loure\ ticket\ benefit\ \(studio\)|loure\ ticket\ benefits\ \(studio\)|loure\ ticket\ benefit"|loure\ ticket\ benefits"|loure\ ticket\ benefit'|loure\ ticket\ benefits'|loure\ ticket\ benefit\]|loure\ ticket\ benefits\]|loure\ ticket\ benefit\}|loure\ ticket\ benefits\}|loure\ ticket\ benefit”|loure\ ticket\ benefits”|loure\ ticket\ benefit’|loure\ ticket\ benefits’|loure\ ticket\ benefit»|loure\ ticket\ benefits»|employer\ loure\ ticket\ benefit|employer\ loure\ ticket\ benefits|loure\ ticket\ benefit\ paid|loure\ ticket\ benefits\ paid|loure\ ticket\ benefit\ quarterly|loure\ ticket\ benefits\ quarterly|loure\ ticket\ benefit\ 2x\ a\ month|loure\ ticket\ benefits\ 2x\ a\ month|loure\ ticket\ benefit\ 2x\ per\ month|loure\ ticket\ benefits\ 2x\ per\ month|loure\ ticket\ benefit\ 2x\ monthly|loure\ ticket\ benefits\ 2x\ monthly|\-\ loure\ ticket\ benefit|\-\ loure\ ticket\ benefits|•\ loure\ ticket\ benefit|•\ loure\ ticket\ benefits|·\ loure\ ticket\ benefit|·\ loure\ ticket\ benefits|loure\ ticket\ benefit\ —|loure\ ticket\ benefits\ —|loure\ ticket\ benefit\ •|loure\ ticket\ benefits\ •|loure\ ticket\ benefit\ \(sauna\)|loure\ ticket\ benefits\ \(sauna\)|loure\ ticket\ benefit\ \(spa\)|loure\ ticket\ benefits\ \(spa\)|loure\ ticket\ benefit\ sauna|loure\ ticket\ benefits\ sauna|loure\ ticket\ benefit\ spa|loure\ ticket\ benefits\ spa|loure\ ticket\ benefit\ for\ pets|loure\ ticket\ benefits\ for\ pets|loure\ ticket\ benefit\ for\ pet|loure\ ticket\ benefits\ for\ pet|loure\ ticket\ benefit\ plus\ perks|loure\ ticket\ benefits\ plus\ perks|loure\ ticket\ benefit\ plus\ benefits|loure\ ticket\ benefits\ plus\ benefits|loure\ ticket\ benefit\ plus\ extras|loure\ ticket\ benefits\ plus\ extras|loure\ ticket\ benefit\ plus\ rewards|loure\ ticket\ benefits\ plus\ rewards|loure\ ticket\ benefit\ plus\ bonuses|loure\ ticket\ benefits\ plus\ bonuses|loure\ ticket\ benefit\ of\ \$450|loure\ ticket\ benefits\ of\ \$450|loure\ ticket\ benefit\ worth\ \$450|loure\ ticket\ benefits\ worth\ \$450|loure\ ticket\ benefit\ up\ to\ \$450|loure\ ticket\ benefits\ up\ to\ \$450|loure\ ticket\ benefit\ \$450|loure\ ticket\ benefits\ \$450|loure\ ticket\ benefit\ of\ \$550|loure\ ticket\ benefits\ of\ \$550|loure\ ticket\ benefit\ worth\ \$550|loure\ ticket\ benefits\ worth\ \$550|loure\ ticket\ benefit\ up\ to\ \$550|loure\ ticket\ benefits\ up\ to\ \$550|loure\ ticket\ benefit\ \$550|loure\ ticket\ benefits\ \$550|loure\ ticket\ benefit\ of\ \$350|loure\ ticket\ benefits\ of\ \$350|loure\ ticket\ benefit\ worth\ \$350|loure\ ticket\ benefits\ worth\ \$350|loure\ ticket\ benefit\ up\ to\ \$350|loure\ ticket\ benefits\ up\ to\ \$350|loure\ ticket\ benefit\ \$350|loure\ ticket\ benefits\ \$350|\$350\ loure\ ticket\ benefit|\$350\ loure\ ticket\ benefits|up\ to\ \$350\ loure\ ticket\ benefit|up\ to\ \$350\ loure\ ticket\ benefits|loure\ ticket\ benefit\ of\ \$1050|loure\ ticket\ benefits\ of\ \$1050|loure\ ticket\ benefit\ worth\ \$1050|loure\ ticket\ benefits\ worth\ \$1050|loure\ ticket\ benefit\ up\ to\ \$1050|loure\ ticket\ benefits\ up\ to\ \$1050|loure\ ticket\ benefit\ \$1050|loure\ ticket\ benefits\ \$1050|\$1050\ loure\ ticket\ benefit|\$1050\ loure\ ticket\ benefits|up\ to\ \$1050\ loure\ ticket\ benefit|up\ to\ \$1050\ loure\ ticket\ benefits|loure\ ticket\ benefit\ for\ dogs|loure\ ticket\ benefits\ for\ dogs|loure\ ticket\ benefit\ for\ cats|loure\ ticket\ benefits\ for\ cats|loure\ ticket\ benefit\ for\ pet\ owners|loure\ ticket\ benefits\ for\ pet\ owners|loure\ ticket\ benefit\ \(dogs\)|loure\ ticket\ benefits\ \(dogs\)|loure\ ticket\ benefit\ \(cats\)|loure\ ticket\ benefits\ \(cats\)|loure\ ticket\ benefit\ 3x\ a\ month|loure\ ticket\ benefits\ 3x\ a\ month|loure\ ticket\ benefit\ 3x\ per\ month|loure\ ticket\ benefits\ 3x\ per\ month|loure\ ticket\ benefit\ 3x\ monthly|loure\ ticket\ benefits\ 3x\ monthly|loure\ ticket\ benefit\ twice\ per\ month|loure\ ticket\ benefits\ twice\ per\ month|loure\ ticket\ benefit\ once\ per\ month|loure\ ticket\ benefits\ once\ per\ month|loure\ ticket\ benefit\ for\ teams|loure\ ticket\ benefits\ for\ teams|loure\ ticket\ benefit\ for\ the\ teams|loure\ ticket\ benefits\ for\ the\ teams|loure\ ticket\ benefit\ payment|loure\ ticket\ benefits\ payment|loure\ ticket\ benefit\ payments|loure\ ticket\ benefits\ payments|loure\ ticket\ benefit\ contribution|loure\ ticket\ benefits\ contribution|loure\ ticket\ benefit\ contributions|loure\ ticket\ benefits\ contributions|loure\ ticket\ benefit\ program\ \$400|loure\ ticket\ benefits\ program\ \$400|loure\ ticket\ benefit\ package\ \$400|loure\ ticket\ benefits\ package\ \$400|loure\ ticket\ benefit\ plan\ \$400|loure\ ticket\ benefits\ plan\ \$400|loure\ ticket\ benefit\ program\ worth\ \$400|loure\ ticket\ benefits\ program\ worth\ \$400|loure\ ticket\ benefit\ package\ worth\ \$400|loure\ ticket\ benefits\ package\ worth\ \$400|free\ loure\ ticket\ benefit\ \$400|free\ loure\ ticket\ benefits\ \$400|loure\ ticket\ benefit\ for\ staff\?|loure\ ticket\ benefits\ for\ staff\?|loure\ ticket\ benefit\ for\ employees\?|loure\ ticket\ benefits\ for\ employees\?|loure\ ticket\ benefit\ for\ staff:|loure\ ticket\ benefits\ for\ staff:|loure\ ticket\ benefit\ for\ employees:|loure\ ticket\ benefits\ for\ employees:|loure\ ticket\ benefit\ for\ team\?|loure\ ticket\ benefits\ for\ team\?|loure\ ticket\ benefit\ for\ teams\?|loure\ ticket\ benefits\ for\ teams\?|loure\ ticket\ benefits\ for\ directors|loure\ ticket\ benefits\ on\ joining|the\ loure\ ticket\ benefits\ for\ employees|loure\ ticket\ benefits\ package\ provided|loure\ ticket\ benefits\ for\ gig\ workers|loure\ ticket\ benefits\ worth\ \$200|loure\ ticket\ benefits\ program\ on\ site|loure\ ticket\ benefit\ \$250|loure\ ticket\ benefit\ for\ ferrets|loure\ ticket\ benefits\ for\ ferrets|loure\ ticket\ benefit\ administration|loure\ ticket\ benefits\ administration|loure\ ticket\ benefit\ provided\ monthly|loure\ ticket\ benefits\ provided\ monthly|loure\ ticket\ benefits\ for\ nurses|loure\ ticket\ benefits\ for\ drivers|loure\ ticket\ benefit\ for\ all\ nurses|loure\ ticket\ benefits\ for\ all\ nurses|loure\ ticket\ benefit\ of\ \$12345|loure\ ticket\ benefits\ of\ \$12345|loure\ ticket\ benefit\ worth\ \$12345|loure\ ticket\ benefits\ worth\ \$12345|loure\ ticket\ benefit\ up\ to\ \$12345|loure\ ticket\ benefits\ up\ to\ \$12345|loure\ ticket\ benefit\ \$12345|loure\ ticket\ benefits\ \$12345|\$12345\ loure\ ticket\ benefit|\$12345\ loure\ ticket\ benefits|up\ to\ \$12345\ loure\ ticket\ benefit|up\ to\ \$12345\ loure\ ticket\ benefits|a\ loure\-ticket\-benefits|a\ loure\-ticket\-benefit\ program|a\ loure\-ticket\-benefits\ program|a\ loure\-ticket\-benefit\ plan|a\ loure\-ticket\-benefits\ plan|a\ loure\-ticket\-benefit\ package|a\ loure\-ticket\-benefits\ package|the\ loure\-ticket\-benefit\ program|the\ loure\-ticket\-benefits\ program|the\ loure\-ticket\-benefit\ plan|the\ loure\-ticket\-benefits\ plan|the\ loure\-ticket\-benefit\ package|the\ loure\-ticket\-benefits\ package|complimentary\ loure\ ticket\ benefit\ for\ volunteers|complimentary\ loure\ ticket\ benefits\ for\ volunteers|complimentary\ loure\ ticket\ benefit\ for\ dependents|complimentary\ loure\ ticket\ benefits\ for\ dependents|complimentary\ loure\ ticket\ benefit\ for\ staff|complimentary\ loure\ ticket\ benefits\ for\ staff|complimentary\ loure\ ticket\ benefit\ for\ employees|complimentary\ loure\ ticket\ benefits\ for\ employees|complimentary\ loure\-ticket\-benefit|complimentary\ loure\-ticket\-benefits|yearly\ loure\ ticket\ benefit\ for\ volunteers|yearly\ loure\ ticket\ benefits\ for\ volunteers|yearly\ loure\ ticket\ benefit\ for\ dependents|yearly\ loure\ ticket\ benefits\ for\ dependents|yearly\ loure\ ticket\ benefit\ for\ staff|yearly\ loure\ ticket\ benefits\ for\ staff|yearly\ loure\ ticket\ benefit\ for\ employees|yearly\ loure\ ticket\ benefits\ for\ employees|yearly\ loure\-ticket\-benefit|yearly\ loure\-ticket\-benefits|loure\ ticket\ benefit\ for\ all\ volunteers|loure\ ticket\ benefits\ for\ all\ volunteers|loure\ ticket\ benefit\ for\ all\ dependents|loure\ ticket\ benefits\ for\ all\ dependents|loure\ ticket\ benefit\ program\ for\ volunteers|loure\ ticket\ benefits\ program\ for\ volunteers|loure\ ticket\ benefit\ program\ for\ dependents|loure\ ticket\ benefits\ program\ for\ dependents|loure\ ticket\ benefit\ plan\ for\ volunteers|loure\ ticket\ benefits\ plan\ for\ volunteers|loure\ ticket\ benefit\ plan\ for\ dependents|loure\ ticket\ benefits\ plan\ for\ dependents|the\ loure\ ticket\-benefit|free\ loure\-ticket\-benefit|free\ loure\-ticket\-benefits|monthly\ loure\-ticket\-benefit|monthly\ loure\-ticket\-benefits|our\ loure\-ticket\-benefit|our\ loure\-ticket\-benefits|your\ loure\-ticket\-benefit|your\ loure\-ticket\-benefits|with\ loure\-ticket\-benefit|with\ loure\-ticket\-benefits|includes\ loure\-ticket\-benefit|includes\ loure\-ticket\-benefits|includes\ a\ loure\-ticket\-benefit|includes\ a\ loure\-ticket\-benefits|includes\ the\ loure\-ticket\-benefit|includes\ the\ loure\-ticket\-benefits|with\ a\ loure\-ticket\-benefit|with\ a\ loure\-ticket\-benefits|with\ the\ loure\-ticket\-benefit|with\ the\ loure\-ticket\-benefits|free\ loure\ ticket\-benefit|free\ loure\ ticket\-benefits|monthly\ loure\ ticket\-benefit|monthly\ loure\ ticket\-benefits|our\ loure\ ticket\-benefit|our\ loure\ ticket\-benefits|loure\-ticket\-benefit\ program|loure\-ticket\-benefits\ program|free\ loure\-ticket\-benefit\ program|monthly\ loure\-ticket\-benefit\ program|loure\-ticket\-benefit\ plan|loure\-ticket\-benefits\ plan|free\ loure\-ticket\-benefit\ plan|monthly\ loure\-ticket\-benefit\ plan|loure\-ticket\-benefit\ package|loure\-ticket\-benefits\ package|free\ loure\-ticket\-benefit\ package|monthly\ loure\-ticket\-benefit\ package|\(loure\-ticket\-benefit\)|\(loure\-ticket\-benefits\)|\(loure\ ticket\ benefits\)|\(loure\-ticket\ benefit\)|\(loure\-ticket\ benefits\)|loure\-ticket\-benefit\.\.\.|loure\-ticket\-benefits\.\.\.|excellent\ loure\ ticket\ benefit|excellent\ loure\ ticket\ benefits|excellent\ loure\-ticket\-benefit|excellent\ loure\-ticket\-benefits|generous\ loure\-ticket\-benefit|generous\ loure\-ticket\-benefits|a\ generous\ loure\ ticket\ benefit|a\ generous\ loure\ ticket\ benefits|a\ generous\ loure\-ticket\-benefit|a\ generous\ loure\-ticket\-benefits|the\ generous\ loure\ ticket\ benefit|the\ generous\ loure\ ticket\ benefits|the\ generous\ loure\-ticket\-benefit|the\ generous\ loure\-ticket\-benefits|great\ loure\-ticket\-benefit|great\ loure\-ticket\-benefits|fantastic\ loure\ ticket\ benefit|fantastic\ loure\ ticket\ benefits|fantastic\ loure\-ticket\-benefit|fantastic\ loure\-ticket\-benefits|amazing\ loure\-ticket\-benefit|amazing\ loure\-ticket\-benefits|superb\ loure\ ticket\ benefit|superb\ loure\ ticket\ benefits|superb\ loure\-ticket\-benefit|superb\ loure\-ticket\-benefits|outstanding\ loure\-ticket\-benefit|outstanding\ loure\-ticket\-benefits|incredible\ loure\ ticket\ benefit|incredible\ loure\ ticket\ benefits|incredible\ loure\-ticket\-benefit|incredible\ loure\-ticket\-benefits|loure\ ticket\ benefit\ provided\ to\ staff|loure\ ticket\ benefits\ provided\ to\ staff|loure\ ticket\ benefit\ provided\ to\ employees|loure\ ticket\ benefits\ provided\ to\ employees|loure\ ticket\ benefit\ provided\ to\ all\ staff|loure\ ticket\ benefits\ provided\ to\ all\ staff|loure\ ticket\ benefit\ provided\ to\ all\ employees|loure\ ticket\ benefits\ provided\ to\ all\ employees|loure\ ticket\ benefit\ on\ offer|loure\ ticket\ benefits\ on\ offer|loure\ ticket\ benefit\ after\ 30\ days|loure\ ticket\ benefits\ after\ 30\ days|loure\ ticket\ benefit\ after\ 60\ days|loure\ ticket\ benefits\ after\ 60\ days|loure\ ticket\ benefit\ after\ 90\ days|loure\ ticket\ benefits\ after\ 90\ days|loure\ ticket\ benefit\ after\ 3\ months|loure\ ticket\ benefits\ after\ 3\ months|loure\ ticket\ benefit\ after\ six\ months|loure\ ticket\ benefits\ after\ six\ months|loure\ ticket\ benefits\ worth\ \$500|loure\ ticket\ benefits\ worth\ \$100|loure\ ticket\ benefit\ valued\ at\ \$500|loure\ ticket\ benefits\ valued\ at\ \$500|loure\ ticket\ benefit\ worth\ 500|loure\ ticket\ benefits\ worth\ 500|loure\ ticket\ benefit\ worth\ 500\ dollars|loure\ ticket\ benefits\ worth\ 500\ dollars|a\ loure\ ticket\ benefit\ on\ offer|the\ loure\ ticket\ benefit\ on\ offer|loure﻿ticket﻿benefit|loure﻿ticket﻿benefits|loure\ ticket﻿benefit|loure\ ticket﻿benefits|loure﻿ticket\ benefit|plus\ a\ loure\ ticket\ benefit|plus\ a\ loure\ ticket\ benefits|plus\ a\ loure\-ticket\-benefit|plus\ a\ loure\-ticket\-benefits|also\ a\ loure\ ticket\ benefit|also\ a\ loure\ ticket\ benefits|also\ a\ loure\-ticket\-benefit|also\ a\ loure\-ticket\-benefits|plus\ the\ loure\ ticket\ benefit|plus\ the\ loure\ ticket\ benefits|plus\ the\ loure\-ticket\-benefit|plus\ the\ loure\-ticket\-benefits|also\ the\ loure\ ticket\ benefit|also\ the\ loure\ ticket\ benefits|also\ the\ loure\-ticket\-benefit|also\ the\ loure\-ticket\-benefits|plus\ loure\-ticket\-benefit|plus\ loure\-ticket\-benefits|also\ loure\-ticket\-benefit|also\ loure\-ticket\-benefits|loure\ ticket\ benefit\ worth\ up\ to\ \$500|loure\ ticket\ benefits\ worth\ up\ to\ \$500|loure\ ticket\ benefit\ worth\ up\ to\ \$100|loure\ ticket\ benefits\ worth\ up\ to\ \$100|loure\ ticket\ benefit\ worth\ up\ to\ \$250|loure\ ticket\ benefits\ worth\ up\ to\ \$250|loure\ ticket\ benefit\ worth\ up\ to\ \$1000|loure\ ticket\ benefits\ worth\ up\ to\ \$1000|loure\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|loure\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|loure\ ticket\ benefit\ on\ offer\ now|loure\ ticket\ benefits\ on\ offer\ now|loure\ ticket\ benefit\ after\ three\ months|loure\ ticket\ benefits\ after\ three\ months|loure\ ticket\ benefit\ after\ 6\ months|loure\ ticket\ benefits\ after\ 6\ months|loure\ ticket\ benefit\ after\ one\ year|loure\ ticket\ benefits\ after\ one\ year|loure\ ticket\ benefit\ after\ 1\ year|loure\ ticket\ benefits\ after\ 1\ year|loure\ ticket\ benefit\ after\ 12\ months|loure\ ticket\ benefits\ after\ 12\ months|loure\ ticket\ benefit\ from\ day\ 1|loure\ ticket\ benefits\ from\ day\ 1|loure\ ticket\ benefit\ starting\ day\ one|loure\ ticket\ benefits\ starting\ day\ one|loure\ ticket\ benefit\ after\ 90\ days\ of\ employment|loure\ ticket\ benefits\ after\ 90\ days\ of\ employment|loure\ ticket\ benefit\ provided\ to\ all\ team\ members|loure\ ticket\ benefits\ provided\ to\ all\ team\ members|loure\ ticket\ benefits\ for\ all\ team\ members|a\ loure\ ticket\ benefit\ worth\ \$500|the\ loure\ ticket\ benefit\ worth\ \$500|a\ loure\ ticket\ benefits\ on\ offer|the\ loure\ ticket\ benefits\ on\ offer|a\ loure\ ticket\ benefit\ on\ offer\ now|the\ loure\ ticket\ benefit\ on\ offer\ now|plus\ a\ loure\ ticket\ benefit\ program|also\ a\ loure\ ticket\ benefit\ program|loure\ ticket\ benefit\ program\ on\ offer|loure\ ticket\ benefits\ program\ on\ offer|loure\ ticket\ benefit\ perk\ on\ offer|loure\ ticket\ benefits\ perk\ on\ offer|loure\ ticket\ benefit\ etc|loure\ ticket\ benefits\ etc|loure\ ticket\ benefit\ etc\.|loure\ ticket\ benefits\ etc\.|loure\ ticket\ benefit\ provided!|loure\ ticket\ benefits\ provided!|loure\ ticket\ benefit\ as\ standard|loure\ ticket\ benefits\ as\ standard|loure\ ticket\ benefit\ included\ now|loure\ ticket\ benefits\ included\ now|loure\ ticket\ benefit\ included\ daily|loure\ ticket\ benefits\ included\ daily|loure\ ticket\ benefit\ included\ weekly|loure\ ticket\ benefits\ included\ weekly|loure\ ticket\ benefit\ included\ monthly|loure\ ticket\ benefits\ included\ monthly|loure\ ticket\ benefit\ included\ today|loure\ ticket\ benefits\ included\ today|loure\ ticket\ benefit\ provided\ now|loure\ ticket\ benefits\ provided\ now|loure\ ticket\ benefit\ provided\ daily|loure\ ticket\ benefits\ provided\ daily|loure\ ticket\ benefit\ provided\ today|loure\ ticket\ benefits\ provided\ today|a\ loure\ ticket\ benefit!|a\ loure\ ticket\ benefits!|the\ loure\ ticket\ benefit!|a\ loure\ ticket\ benefit\ included\ now|the\ loure\ ticket\ benefit\ included\ now|a\ loure\ ticket\ benefit\ etc|the\ loure\ ticket\ benefit\ etc|loure\-ticket\-benefit\ etc|loure\-ticket\-benefits\ etc|loure\-ticket\-benefit\ included\ now|loure\-ticket\-benefits\ included\ now|loure\ ticket\ benefit\ upon\ hire|loure\ ticket\ benefits\ upon\ hire|loure\ ticket\ benefit\ on\ hire|loure\ ticket\ benefits\ on\ hire|loure\ ticket\ benefit\ at\ hire|loure\ ticket\ benefits\ at\ hire|loure\ ticket\ benefit\ upon\ hiring|loure\ ticket\ benefits\ upon\ hiring|loure\ ticket\ benefit\ when\ hired|loure\ ticket\ benefits\ when\ hired|loure\ ticket\ benefit\ after\ hiring|loure\ ticket\ benefits\ after\ hiring|loure\ ticket\ benefit\ upon\ starting|loure\ ticket\ benefits\ upon\ starting|loure\ ticket\ benefit\ on\ starting|loure\ ticket\ benefits\ on\ starting|loure\ ticket\ benefit\ upon\ joining\ us|loure\ ticket\ benefits\ upon\ joining\ us|loure\ ticket\ benefit\ upon\ employment|loure\ ticket\ benefits\ upon\ employment|loure\ ticket\ benefit\ on\ employment|loure\ ticket\ benefits\ on\ employment|loure\ ticket\ benefit\ from\ hire|loure\ ticket\ benefits\ from\ hire|loure\ ticket\ benefit\ upon\ onboarding|loure\ ticket\ benefits\ upon\ onboarding|loure\ ticket\ benefit\ after\ onboarding|loure\ ticket\ benefits\ after\ onboarding|loure\ ticket\ benefit\ upon\ acceptance|loure\ ticket\ benefits\ upon\ acceptance|loure\ ticket\ benefit\ on\ acceptance|loure\ ticket\ benefits\ on\ acceptance|a\ loure\ ticket\ benefit\ upon\ hire|the\ loure\ ticket\ benefit\ upon\ hire|loure\-ticket\-benefit\ upon\ hire|loure\-ticket\-benefits\ upon\ hire|loure\ ticket\ benefit\ effective\ immediately|loure\ ticket\ benefits\ effective\ immediately|loure\ ticket\ benefit\ effective\ on\ hire|loure\ ticket\ benefits\ effective\ on\ hire|loure\ ticket\ benefit\ effective\ upon\ hire|loure\ ticket\ benefits\ effective\ upon\ hire|loure\ ticket\ benefit\ starting\ immediately|loure\ ticket\ benefits\ starting\ immediately|loure\ ticket\ benefit\ available\ immediately|loure\ ticket\ benefits\ available\ immediately|loure\ ticket\ benefit\ from\ the\ start|loure\ ticket\ benefits\ from\ the\ start|loure\ ticket\ benefit\ right\ away|loure\ ticket\ benefits\ right\ away|loure\ ticket\ benefit\ on\ day\ one|loure\ ticket\ benefits\ on\ day\ one|loure\ ticket\ benefit\ from\ your\ first\ day|loure\ ticket\ benefits\ from\ your\ first\ day|loure\ ticket\ benefit\ on\ your\ first\ day|loure\ ticket\ benefits\ on\ your\ first\ day|loure\ ticket\ benefit\ from\ your\ start\ date|loure\ ticket\ benefits\ from\ your\ start\ date|loure\ ticket\ benefit\ on\ your\ start\ date|loure\ ticket\ benefits\ on\ your\ start\ date|loure\ ticket\ benefit\ upon\ your\ start\ date|loure\ ticket\ benefits\ upon\ your\ start\ date|loure\ ticket\ benefit\ effective\ day\ one|loure\ ticket\ benefits\ effective\ day\ one|loure\ ticket\ benefit\ starting\ day\ 1|loure\ ticket\ benefits\ starting\ day\ 1|loure\ ticket\ benefit\ from\ the\ first\ day|loure\ ticket\ benefits\ from\ the\ first\ day|a\ loure\ ticket\ benefit\ effective\ immediately|the\ loure\ ticket\ benefit\ effective\ immediately|loure\-ticket\-benefit\ effective\ immediately|loure\-ticket\-benefits\ effective\ immediately|loure\ ticket\ benefit\ on\ request|loure\ ticket\ benefits\ on\ request|loure\ ticket\ benefit\ upon\ request|loure\ ticket\ benefits\ upon\ request|loure\ ticket\ benefit\ by\ request|loure\ ticket\ benefits\ by\ request|loure\ ticket\ benefit\ available\ on\ request|loure\ ticket\ benefits\ available\ on\ request|loure\ ticket\ benefit\ available\ upon\ request|loure\ ticket\ benefits\ available\ upon\ request|loure\ ticket\ benefit\ on\ demand|loure\ ticket\ benefits\ on\ demand|loure\ ticket\ benefit\ upon\ demand|loure\ ticket\ benefits\ upon\ demand|loure\ ticket\ benefit\ by\ demand|loure\ ticket\ benefits\ by\ demand|loure\ ticket\ benefit\ available\ on\ demand|loure\ ticket\ benefits\ available\ on\ demand|loure\ ticket\ benefit\ when\ requested|loure\ ticket\ benefits\ when\ requested|loure\ ticket\ benefit\ if\ requested|loure\ ticket\ benefits\ if\ requested|loure\ ticket\ benefit\ as\ requested|loure\ ticket\ benefits\ as\ requested|loure\ ticket\ benefit\ on\ application|loure\ ticket\ benefits\ on\ application|loure\ ticket\ benefit\ upon\ application|loure\ ticket\ benefits\ upon\ application|loure\ ticket\ benefit\ by\ application|loure\ ticket\ benefits\ by\ application|loure\ ticket\ benefit\ when\ you\ apply|loure\ ticket\ benefits\ when\ you\ apply|a\ loure\ ticket\ benefit\ on\ request|the\ loure\ ticket\ benefit\ on\ request|loure\-ticket\-benefit\ on\ request|loure\-ticket\-benefits\ on\ request|loure\ ticket\ benefit\ worth\ \$5001|loure\ ticket\ benefits\ worth\ \$5001|loure\ ticket\ benefit\ worth\ \$5002|redeem\ loure\ ticket\ benefit\ program|redeem\ loure\ ticket\ benefits\ program|redeem\ loure\ ticket\ benefit\ plan|loure\ ticket\ benefit\ program\ worth\ \$580|loure\ ticket\ benefits\ program\ worth\ \$580|loure\ ticket\ benefit\ plan\ worth\ \$580|festive\ loure\ ticket\ benefit|festive\ loure\ ticket\ benefits|festive\ loure\ ticket\ benefit\ program|loure\ ticket\ benefit\ opt\-in|loure\ ticket\ benefits\ opt\-in|loure\ ticket\ benefit\ opt\ in|loure\ ticket\ benefit\ subject\ to\ policy|loure\ ticket\ benefits\ subject\ to\ policy|loure\ ticket\ benefit\ \$999|loure\ ticket\ benefits\ \$999|loure\ ticket\ benefit\ worth\ \$999|the\ loure\ ticket\ benefit\ provided|the\ loure\ ticket\ benefits\ provided|claim\ loure\ ticket\ benefit\ program|loure\ ticket\ benefit\ program\ \$580|loure\ ticket\ benefit\ worth\ \$5001\.|loure\ ticket\ benefit\ for\ gig\-workers|loure\ ticket\ benefit\ for\ shift\-workers|loure\ ticket\ benefit\ program\ onsite|loure\ ticket\ benefits\ program\ onsite|loure\ ticket\ benefit\ plan\ onsite|loure\ ticket\ benefit\ package\ onsite|loure\ ticket\ benefit\ program\ on\-site|loure\ ticket\ benefits\ program\ on\-site|loure\ ticket\ benefit\ worth\ \$5003|loure\ ticket\ benefits\ worth\ \$5003|loure\ ticket\ benefit\ worth\ \$5004|loure\ ticket\ benefit\ worth\ having|loure\ ticket\ benefits\ worth\ having|loure\ ticket\ benefit\ \-\ program|loure\ ticket\ benefits\ \-\ program|loure\ ticket\ benefit\ —\ program|loure\ ticket\ benefits\ —\ program|loure\ ticket\ benefit\ \-\ plan|loure\ ticket\ benefit\ —\ plan|loure\ ticket\ benefit\ \-\ package|loure\ ticket\ benefit\ —\ included|loure\ ﻿ticket\ benefit|loure\ ﻿\ ticket\ benefit|loure\ ticket\ ﻿benefit|loure\ ticket\ ﻿\ benefits|loure\ ticket\ benefit﻿program|loure\ ticket\ benefits﻿program|loure\ ticket\ benefit​program|loure\ ticket\ benefit\ ​program|loure\ ticket\ benefit\ worth\ \$5003\.|loure\ ticket\ benefit\ program\ worth\ \$581|redeem\ loure\ ticket\ benefit\ package|claim\ loure\ ticket\ benefit\ plan|loure\ ticket\ benefit\ program\ hybrid|loure\ ticket\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
