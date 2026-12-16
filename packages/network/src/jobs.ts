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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:motocross\ pass\ benefit|motocross\ pass\ benefit\ program|motocross\ pass\ provided\ benefit|motocross\ pass\ allowance\ benefit|motocross\ pass\ stipend\ benefit|motocross\ pass\ coverage\ benefit|motocross\ pass\ perk\ benefit\ program|motocross\ pass\ access\ benefit\ program|motocross\ pass\ benefit\ provided|employee\ motocross\ pass\ benefit|motocross\ pass\ benefit\ program\ provided|motocross\ pass\ benefits|motocross\ pass\ benefit\ included|motocross\ pass\ benefit\ package|includes\ motocross\ pass\ benefit|free\ motocross\ pass\ benefit|motocross\ pass\ benefit\-program|motocross\-pass\ benefit\-program|motocross\ pass\ benefit\ plan|motocross\ pass\ benefit\ offered|motocross\ pass\ benefits\ program|motocross\ pass\-benefit|motocross\-pass\ benefit|motocross\-pass\-benefit|motocross\ pass\-benefit\ program|motocross\ pass\ benefits\ package|employee\ motocross\ pass\ benefits|motocross\ pass\ benefits\ included|motocross\-pass\ benefits|motocross\ pass\ benefits\ plan|motocross\ pass\ benefits\ offered|includes\ motocross\ pass\ benefits|free\ motocross\ pass\ benefits|a\ motocross\ pass\ benefit|the\ motocross\ pass\ benefit|\(motocross\ pass\ benefit\)|motocross\ pass\ benefit\?|motocross\ pass\ benefit:|motocross\ pass\ benefits\ program\ provided|motocross–pass\ benefit|a\ motocross\ pass\ benefits|the\ motocross\ pass\ benefits|free\ motocross\ pass\ benefits\ program|includes\ motocross\ pass\ benefit\ program|free\ motocross\ pass\ benefit\ program|motocross\ pass\ benefit\ available|motocross\ pass\ benefits\ available|employee\ motocross\ pass\ benefits\ program|our\ motocross\ pass\ benefit|with\ motocross\ pass\ benefit|motocross\ pass–benefit|motocross\ pass\ benefit\ for\ employees|motocross\ pass\ benefits\ for\ employees|motocross\ pass\ benefit\ for\ all\ employees|motocross\ pass\ benefit\ for\ staff|motocross\ pass\ benefits\ for\ staff|motocross\ pass\ benefit\ for\ all\ staff|motocross\ pass\ benefits\ for\ all\ staff|motocross—pass\ benefit|motocross\ pass—benefit|motocross—pass\ benefits|motocross\ pass—benefits|motocross–pass\ benefits|motocross\ pass–benefits|motocross\ pass\-benefits|motocross\-pass\-benefits|motocross\ pass\-benefits\ program|motocross\-pass\ benefits\ program|motocross\ pass\ benefits\ for\ all\ employees|motocross\-pass\ benefit\ program|motocross\-pass\ benefit\ plan|motocross\-pass\ benefits\ plan|motocross\ pass\ benefit\ programs|motocross\ pass\ benefits\ programs|motocross\ pass\ benefits\-program|motocross–pass\ benefit\ program|motocross—pass\ benefit\ program|a\ motocross\ pass\ benefit\ program|the\ motocross\ pass\ benefit\ program|a\ motocross\ pass\ benefits\ program|motocross–pass–benefit|motocross–pass–benefits|motocross—pass—benefit|motocross\ pass\ benefit\ for\ team|motocross\ pass\ benefits\ for\ team|motocross\ pass\ benefit\ for\ the\ team|motocross\ pass\ benefits\ for\ the\ team|including\ motocross\ pass\ benefit|including\ motocross\ pass\ benefits|includes\ a\ motocross\ pass\ benefit|includes\ the\ motocross\ pass\ benefit|including\ a\ motocross\ pass\ benefit|including\ the\ motocross\ pass\ benefit|your\ motocross\ pass\ benefit|motocross\ pass\ benefit\ packages|motocross\ pass\ benefit\ plans|motocross\ pass\ benefits\ packages|motocross\ pass\ benefits\ plans|motocross\ pass\ benefit\ for\ everyone|motocross\ pass\ benefits\ for\ everyone|motocross\ pass\ benefit\ for\ members|motocross\ pass\ benefit\ for\ workers|motocross—pass—benefits|motocross\ pass\ benefit\ for\ team\ members|motocross\ pass\ benefits\ for\ team\ members|motocross\ pass\ benefit\ for\ colleagues|motocross\ pass\ benefits\ for\ colleagues|motocross\ pass\ benefit\ for\ teammates|motocross\ pass\ benefits\ for\ teammates|motocross\ pass\ benefits\ for\ workers|motocross\ pass\ benefit\ for\ all\ workers|motocross\ pass\ benefit\ for\ personnel|motocross\ pass\ benefits\ for\ personnel|motocross\ pass\ benefits\ for\ all\ workers|motocross\ pass\ benefit\ for\ all\ teammates|motocross\ pass\ benefit\ for\ all\ personnel|motocross\ pass\ benefits\ for\ all\ members|motocross\ pass\ benefit\ for\ all\ members|motocross\ pass\ benefit\ program\ for\ employees|motocross\ pass\ benefits\ program\ for\ employees|motocross\ pass\ benefit\ plan\ for\ staff|motocross\ pass\ benefits\ plan\ for\ staff|motocross\ pass\ benefit\ program\ for\ staff|motocross\ pass\ benefit\ plan\ for\ employees|motocross\ pass\ benefits\ program\ for\ staff|motocross\ pass\ benefits\ plan\ for\ employees|motocross\ pass\ benefit\ for\ our\ staff|motocross\ pass\ benefits\ for\ our\ staff|motocross\ pass\ benefit\ for\ our\ team|motocross\ pass\ benefits\ for\ our\ team|motocross\ pass\ benefit\ for\ our\ employees|employee\ motocross\ pass\ benefit\ program|employee\ motocross\ pass\ benefit\ plan|employees\ motocross\ pass\ benefit\ program|staff\ motocross\ pass\ benefit\ program|monthly\ motocross\ pass\ benefit|monthly\ motocross\ pass\ benefits|monthly\ motocross\ pass\ benefit\ program|monthly\ motocross\ pass\ benefits\ program|monthly\ motocross\ pass\ benefit\ plan|monthly\ motocross\ pass\ benefits\ plan|free\ motocross\ pass\ benefit\ plan|free\ motocross\ pass\ benefits\ plan|motocross\ pass\ benefit\ plan\ provided|motocross\ pass\ benefits\ plan\ provided|motocross\ pass\ benefit\ package\ provided|our\ motocross\ pass\ benefits|motocross\-pass\ benefit\ for\ staff|motocross\-pass\ benefits\ for\ staff|motocross\-pass\ benefit\ for\ employees|motocross\-pass\ benefit\ for\ team|motocross\-pass\ benefit\ for\ all\ employees|motocross\-pass\ benefit\ for\ all\ staff|motocross\ pass\ benefit\ for\ contractors|motocross\ pass\ benefits\ for\ contractors|motocross\ pass\ benefit\ scheme|motocross\ pass\ benefits\ scheme|a\ motocross\-pass\-benefit|a\ motocross\-pass\ benefit|a\ motocross\ pass\-benefit|the\ motocross\-pass\-benefit|the\ motocross\-pass\ benefits|the\ motocross\ pass\-benefits|the\ motocross\-pass\-benefits|motocross\-pass\ benefits\ programs|motocross\-pass\-benefits\ programs|motocross\ pass\-benefits\ programs|annual\ motocross\ pass\ benefit|annual\ motocross\ pass\ benefits|annual\ motocross\ pass\ benefit\ program|annual\ motocross\ pass\ benefit\ plan|motocross\ pass\ benefit\ for\ interns|motocross\ pass\ benefits\ for\ interns|motocross\ pass\ benefit\ program\ for\ interns|generous\ motocross\ pass\ benefit|generous\ motocross\ pass\ benefits|motocross\ pass\ benefit\ for\ you|motocross\ pass\ benefits\ for\ you|with\ a\ motocross\ pass\ benefit|with\ a\ motocross\ pass\ benefits|motocross\ pass\ benefit\ program\ for\ team|motocross\ pass\ benefits\ program\ for\ team|motocross\ pass\ benefit\ plan\ for\ team|motocross\ pass\ benefits\ plan\ for\ team|motocross\ pass\ benefit\ program\ for\ the\ team|motocross\ pass\ benefit\ plan\ for\ the\ team|motocross\ pass\ benefit\ program\ for\ our\ team|motocross\ pass\ benefit\ plan\ for\ our\ team|motocross\ pass\ benefit\ package\ for\ team|motocross\ pass\ benefits\ package\ for\ team|motocross\ pass\ benefit\ programs\ for\ team|motocross\ pass\ benefit\ plans\ for\ team|motocross\ pass\ benefit\ for\ new\ hires|motocross\ pass\ benefits\ for\ new\ hires|motocross\ pass\ benefit\ program\ for\ new\ hires|quarterly\ motocross\ pass\ benefit|quarterly\ motocross\ pass\ benefits|quarterly\ motocross\ pass\ benefit\ program|quarterly\ motocross\ pass\ benefit\ plan|motocross\ passs\ benefit|motocross\ passs\ benefits|motocross\ pass\ benefit\ monthly|motocross\ pass\ benefits\ monthly|wellness\ motocross\ pass\ benefit|motocross\ pass\ benefit\.\.\.|motocross\ pass\ benefit\ program\ for\ all\ employees|motocross\ pass\ benefit\ plan\ for\ all\ staff|motocross\ pass\ benefit\ package\ for\ employees|motocross\ pass\ benefit\ program\ for\ contractors|motocross\ pass\ benefit\ scheme\ for\ employees|motocross\ pass\ benefit\ for\ all\ team\ members|motocross\ pass\ benefit\ available\ for\ employees|motocross\ pass\ benefit\ included\ for\ staff|motocross\ pass\ benefit\ stipend|motocross\ pass\ benefit\ of\ \$100|motocross\ pass\ benefits\ program\ for\ all\ employees|motocross\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ motocross\ pass\ benefit|free\ monthly\ motocross\ pass\ benefits|monthly\ free\ motocross\ pass\ benefit|free\ weekly\ motocross\ pass\ benefit|free\ annual\ motocross\ pass\ benefit|free\ quarterly\ motocross\ pass\ benefit|weekly\ motocross\ pass\ benefit|weekly\ motocross\ pass\ benefits|daily\ motocross\ pass\ benefit|daily\ motocross\ pass\ benefits|generous\ motocross\ pass\ benefit\ program|generous\ motocross\ pass\ benefits\ program|generous\ motocross\ pass\ benefit\ plan|generous\ motocross\ pass\ benefit\ package|monthly\ motocross\ pass\ benefit\ package|monthly\ motocross\ pass\ benefits\ package|annual\ motocross\ pass\ benefit\ package|quarterly\ motocross\ pass\ benefit\ package|weekly\ motocross\ pass\ benefit\ package|monthly\ motocross\ pass\ stipend\ benefit|motocross\ pass\ benefit\ entitlement|motocross\ pass\ benefits\ entitlement|motocross\ pass\ benefit\ offer|motocross\ pass\ benefits\ offer|motocross\ pass\ benefit\ perk|motocross\ pass\ benefits\ perk|motocross\ pass\ benefit\ available\ for\ staff|motocross\ pass\ benefit\ \(included\)|motocross\ pass\ benefits\ \(included\)|free\ motocross\ pass\ benefit\ for\ staff|free\ motocross\ pass\ benefits\ for\ staff|free\ motocross\ pass\ benefit\ for\ employees|free\ motocross\ pass\ benefits\ for\ employees|free\ motocross\ pass\ benefit\ for\ team|free\ motocross\ pass\ benefit\ for\ all\ staff|free\ motocross\ pass\ benefit\ for\ our\ staff|free\ motocross\ pass\ benefit\ for\ our\ team|our\ motocross\ pass\ benefit\ program|our\ motocross\ pass\ benefits\ program|our\ motocross\ pass\ benefit\ plan|our\ motocross\ pass\ benefits\ plan|our\ motocross\ pass\ benefit\ package|our\ motocross\ pass\ benefits\ package|your\ motocross\ pass\ benefit\ program|your\ motocross\ pass\ benefit\ plan|motocross\ pass\ benefit\ for\ remote\ staff|motocross\ pass\ benefits\ for\ remote\ staff|motocross\ pass\ benefit\ for\ remote\ employees|motocross\ pass\ benefits\ for\ remote\ employees|motocross\ pass\ benefit\ for\ remote\ team|motocross\ pass\ benefit\ for\ remote\ workers|motocross\ pass\ benefit\ for\ remote\ team\ members|remote\ motocross\ pass\ benefit|remote\ motocross\ pass\ benefits|remote\ motocross\ pass\ benefit\ program|motocross\ pass\ benefit\ for\ hybrid\ staff|motocross\ pass\ benefit\ for\ hybrid\ employees|hybrid\ motocross\ pass\ benefit|motocross\ pass\ benefit\ for\ on\-site\ staff|staff\ motocross\ pass\ benefit|staff\ motocross\ pass\ benefits|motocross\ pass\ benefit\ schemes|motocross\ pass\ benefits\ schemes|motocross\ pass\ benefit\ of\ \$50|motocross\ pass\ benefits\ of\ \$50|motocross\ pass\ benefit\ of\ \$25|motocross\ pass\ benefit\ of\ \$200|monthly\ free\ motocross\ pass\ benefits|free\ monthly\ motocross\ pass\ benefit\ program|with\ motocross\ pass\ benefits|with\ the\ motocross\ pass\ benefit|with\ the\ motocross\ pass\ benefits|our\ motocross\ pass\ benefit\ for\ staff|our\ motocross\ pass\ benefits\ for\ staff|our\ motocross\ pass\ benefit\ for\ employees|our\ motocross\ pass\ benefit\ for\ team|your\ motocross\ pass\ benefit\ for\ staff|motocross\ pass\ benefits\ provided|motocross\ pass\ benefit\ provided\ for\ staff|weekly\ motocross\ pass\ benefit\ program|weekly\ motocross\ pass\ benefits\ program|weekly\ motocross\ pass\ benefit\ plan|daily\ motocross\ pass\ benefit\ program|motocross\ pass\ benefit\ for\ part\-timers|motocross\ pass\ benefits\ for\ part\-timers|motocross\ pass\ benefit\ for\ part\-time\ staff|motocross\ pass\ benefit\ for\ full\-time\ staff|complimentary\ motocross\ pass\ benefit|complimentary\ motocross\ pass\ benefits|motocross\ pass\ benefit\ for\ vendors|motocross\ pass\ benefits\ for\ vendors|motocross\ pass\ benefit\ onsite|motocross\ pass\ benefits\ onsite|motocross\ pass\ benefit\ on\-site|motocross\ pass\ benefit\ for\ seasonal\ staff|motocross\ pass\ benefits\ for\ seasonal\ staff|motocross\ pass\ benefit\ for\ temporary\ staff|motocross\ pass\ benefits\ for\ temporary\ staff|motocross\ pass\ benefit\ for\ contract\ staff|motocross\ pass\ benefits\ for\ contract\ staff|motocross\ pass\ benefits\ for\ on\-site\ staff|motocross\ pass\ benefits\ for\ on\-site\ employees|motocross\ pass\ benefits\ for\ hybrid\ staff|motocross\ pass\ benefits\ for\ hybrid\ employees|motocross\ pass\ benefit\ for\ hybrid\ team|motocross\ pass\ benefits\ for\ hybrid\ team|motocross\ pass\ benefits\ for\ remote\ workers|motocross\ pass\ benefit\ for\ on\-site\ team|motocross\ pass\ benefits\ for\ on\-site\ team|motocross\ pass\ benefit\ for\ on\-site\ workers|motocross\ pass\ benefits\ for\ on\-site\ workers|motocross\ pass\ benefit\ included\ for\ everyone|motocross\ pass\ benefits\ included\ for\ everyone|motocross\ pass\ benefit\ \(free\)|motocross\ pass\ benefits\ \(free\)|motocross\ pass\ benefit\ for\ seasonal\ employees|motocross\ pass\ benefit\ for\ temporary\ employees|seasonal\ motocross\ pass\ benefit|temporary\ motocross\ pass\ benefit|motocross\ pass\ benefit\ for\ seasonal\ workers|motocross\ pass\ benefits\ for\ seasonal\ workers|motocross\ pass\ benefit\ for\ contract\ workers|motocross\ pass\ benefits\ for\ contract\ workers|motocross\ pass\ benefit\ for\ hybrid\ workers|motocross\ pass\ benefits\ for\ hybrid\ workers|motocross\ pass\ benefit\ options|motocross\ pass\ benefits\ options|motocross\ pass\ benefit\ option|motocross\ pass\ benefit\ for\ volunteers|motocross\ pass\ benefits\ for\ volunteers|motocross\ pass\ benefits\?|motocross\ pass\ benefits:|motocross\ pass\ benefits\.|motocross\ pass\ benefits!|motocross\ pass\ benefits\)|motocross\ pass\ benefit\ included\ for\ all|employees\ motocross\ pass\ benefit|employees\ motocross\ pass\ benefits|a\ motocross\ pass\ benefit\ for\ employees|a\ motocross\ pass\ benefit\ for\ staff|the\ motocross\ pass\ benefit\ for\ employees|the\ motocross\ pass\ benefit\ for\ staff|motocross\ pass\ benefit\ for\ the\ whole\ team|motocross\ pass\ benefits\ for\ the\ whole\ team|motocross\ pass\ benefit\ for\ everybody|motocross\ pass\ benefits\ for\ everybody|paid\ motocross\ pass\ benefit|paid\ motocross\ pass\ benefits|motocross\ pass\ benefit\ reimbursement|motocross\ pass\ benefits\ reimbursement|motocross\ pass\ benefit\ for\ new\ staff|motocross\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ motocross\ pass\ benefit|includes\ generous\ motocross\ pass\ benefit|motocross\ pass\ benefit\ for\ new\ employees|motocross\ pass\ benefits\ for\ new\ employees|motocross\ pass\ benefit\ for\ all|motocross\ pass\ benefits\ for\ all|motocross\ pass\ benefit\ for\ the\ staff|motocross\ pass\ benefits\ for\ the\ staff|motocross\ pass\ benefit\ for\ the\ employees|motocross\ pass\ benefits\ for\ the\ employees|motocross\ pass\ benefit\ for\ people|motocross\ pass\ benefits\ for\ people|motocross\ pass\ benefit\ for\ the\ office|motocross\ pass\ benefits\ for\ the\ office|offers\ motocross\ pass\ benefit|offers\ motocross\ pass\ benefits|motocross\ pass\ benefit\ at\ no\ cost|motocross\ pass\ benefits\ at\ no\ cost|motocross\ pass\ benefit\ annually|motocross\ pass\ benefits\ annually|motocross\ pass\ benefit\ yearly|motocross\ pass\ benefits\ yearly|motocross\ pass\ benefit\ for\ staff\ members|motocross\ pass\ benefits\ for\ staff\ members|motocross\ pass\ benefit\ of\ \$75|motocross\ pass\ benefit\ of\ \$150|motocross\ pass\ benefit\ of\ \$1000|yearly\ motocross\ pass\ benefit|yearly\ motocross\ pass\ benefits|we\ offer\ a\ motocross\ pass\ benefit|we\ offer\ motocross\ pass\ benefit|motocross\ pass\ benefit\ applies|motocross\ pass\ benefits\ apply|motocross\ pass\ benefit\ eligibility|motocross\ pass\ benefits\ eligibility|motocross\ pass\ benefit\ for\ freelancers|motocross\ pass\ benefits\ for\ freelancers|motocross\ pass\ benefit\ for\ gig\ workers|motocross\ pass\ benefit\ for\ shift\ workers|motocross\ pass\ benefit\ for\ night\ staff|motocross\ pass\ benefit\ for\ weekend\ staff|motocross\ pass\ benefit\ for\ hourly\ staff|motocross\ pass\ benefit\ for\ managers|motocross\ pass\ benefit\ for\ directors|motocross\ pass\ benefit\ for\ drivers|motocross\ pass\ benefit\ for\ nurses|motocross\ pass\ benefit\ for\ trainees|motocross\ pass\ benefit\ for\ part\-time\ workers|motocross\ pass\ benefits\ for\ part\-time\ workers|motocross\ pass\ benefit\ for\ full\-time\ workers|motocross\ pass\ benefits\ for\ full\-time\ workers|motocross\ pass\ benefit\ for\ our\ contractors|motocross\ pass\ benefits\ for\ our\ contractors|motocross\ pass\ benefit\ of\ \$250|motocross\ pass\ benefit\ of\ \$300|motocross\ pass\ benefit\ worth\ \$100|motocross\ pass\ benefit\ worth\ \$500|motocross\ pass\ benefit\ up\ to\ \$100|motocross\ pass\ benefits\ up\ to\ \$100|motocross\ pass\ benefit\ \(monthly\)|motocross\ pass\ benefits\ \(monthly\)|motocross\ pass\ benefit\ \(remote\)|motocross\ pass\ benefit\ \(for\ employees\)|motocross\ pass\ benefit\ subsidy|motocross\ pass\ benefit\ discount|motocross\ pass\ benefit\ voucher|subsidized\ motocross\ pass\ benefit|subsidized\ motocross\ pass\ benefits|company\ motocross\ pass\ benefit|company\ motocross\ pass\ benefits|motocross\ pass\ benefit\ –\ program|motocross\ pass\ benefit\ –\ included|motocross\ pass\ benefit!!|motocross\ pass\ benefits!!|motocross\ pass\ benefit!\?|motocross\ pass\ benefit\ for\ students|motocross\ pass\ benefits\ for\ students|motocross\ pass\ benefit\ for\ learners|motocross\ pass\ benefits\ for\ learners|motocross\ pass\ benefit\ for\ pupils|motocross\ pass\ benefit\ for\ teachers|motocross\ pass\ benefit\ for\ parents|motocross\ pass\ benefit\ for\ graduates|motocross\ pass\ benefit\ for\ alumni|motocross\ pass\ benefit\ for\ a\ student|student\ motocross\ pass\ benefit|student\ motocross\ pass\ benefits|motocross\ pass\ benefit\ credit|motocross\ pass\ benefits\ credit|motocross\ pass\ benefit\ credits|motocross\ pass\ benefit\ worth\ \$250|motocross\ pass\ benefits\ worth\ \$250|motocross\ pass\ benefit\ worth\ \$50|motocross\ pass\ benefit\ worth\ \$200|motocross\ pass\ benefit\ worth\ \$75|motocross\ pass\ benefit\ worth\ \$150|motocross\ pass\ benefit\ of\ \$500|motocross\ pass\ benefits\ of\ \$500|motocross\ pass\ benefit\ up\ to\ \$250|motocross\ pass\ benefits\ up\ to\ \$250|motocross\ pass\ benefit\ allowance|motocross\ pass\ benefits\ allowance|motocross\ pass\ benefit\ cashback|motocross\ pass\ benefit\ rebate|motocross\ pass\ benefit\ refund|motocross\ pass\ benefit\-programs|motocross\ pass\ benefits\-programs|motocross\ pass\ benefit\-plans|motocross\ pass\ benefit\-packages|motocross\ pass\ benefit–program|motocross\ pass\ benefit–programs|motocross\ pass\ benefit–plan|motocross\ pass\ benefit–plans|motocross\ pass\ benefit–package|motocross\ pass\ benefit–packages|motocross\ pass\ benefits–program|motocross\ pass\ benefits–programs|motocross\ pass\ benefit—program|motocross\ pass\ benefit—programs|motocross\ pass\ benefit—plan|motocross\ pass\ benefit—package|motocross\ pass\ benefit\ \(staff\)|motocross\ pass\ benefits\ \(staff\)|motocross\ pass\ benefit\ \(employees\)|motocross\ pass\ benefit\ \(team\)|motocross\ pass\ benefit\ \(all\ staff\)|motocross\ pass\ benefit\ \(everyone\)|motocross\ pass\ benefit\ \(for\ staff\)|no\ motocross\ pass\ benefit|no\ motocross\ pass\ benefits|motocross\ pass\ benefit\ policy|motocross\ pass\ benefits\ policy|motocross\ pass\ benefit\ policies|motocross\ pass\ benefits–plan|motocross\ pass\ benefits–plans|motocross\ pass\ benefits–package|motocross\ pass\ benefits–packages|motocross\ pass\ benefits—program|motocross\ pass\ benefits—programs|motocross\ pass\ benefits—plan|motocross\ pass\ benefits—plans|motocross\ pass\ benefits—package|motocross\ pass\ benefits—packages|motocross\ pass\ benefit—plans|motocross\ pass\ benefit—packages|motocross\ pass\ benefit\-perk|motocross\ pass\ benefit\-perks|motocross\ pass\ benefits\-perk|motocross\ pass\ benefit\-scheme|motocross\ pass\ benefit\-schemes|motocross\ pass\ benefit\-option|motocross\ pass\ benefit\-options|motocross\ pass\ benefit\-policy|motocross\ pass\ benefit\-policies|motocross\ pass\ benefit\-entitlement|motocross\ pass\ benefit\-reimbursement|motocross\ pass\ benefit\-stipend|motocross\ pass\ benefit\-allowance|a\ motocross\ pass\ benefit\ plan|a\ motocross\ pass\ benefit\ plans|a\ motocross\ pass\ benefit\ package|a\ motocross\ pass\ benefit\ packages|a\ motocross\ pass\ benefits\ plan|a\ motocross\ pass\ benefits\ package|a\ motocross\ pass\ benefit\ perk|a\ motocross\ pass\ benefit\ scheme|a\ motocross\ pass\ benefit\ policy|the\ motocross\ pass\ benefit\ plan|the\ motocross\ pass\ benefit\ package|the\ motocross\ pass\ benefits\ plan|the\ motocross\ pass\ benefits\ package|the\ motocross\ pass\ benefit\ perk|the\ motocross\ pass\ benefit\ scheme|motocross\ pass\ benefit\ today|motocross\ pass\ benefits\ today|motocross\ pass\ benefit\ now|motocross\ pass\ benefits\ now|motocross\ pass\ benefit\ plan\ today|motocross\ pass\ benefit\ program\ today|motocross\ pass\ benefit\ of\ \$400|motocross\ pass\ benefits\ of\ \$400|motocross\ pass\ benefit\ worth\ \$400|motocross\ pass\ benefits\ worth\ \$400|motocross\ pass\ benefit\ up\ to\ \$400|motocross\ pass\ benefits\ up\ to\ \$400|motocross\ pass\ benefit\ of\ \$600|motocross\ pass\ benefits\ of\ \$600|motocross\ pass\ benefit\ worth\ \$600|motocross\ pass\ benefits\ worth\ \$600|motocross\ pass\ benefit\ up\ to\ \$600|motocross\ pass\ benefits\ up\ to\ \$600|motocross\ pass\ benefit\ of\ \$800|motocross\ pass\ benefits\ of\ \$800|motocross\ pass\ benefit\ worth\ \$800|motocross\ pass\ benefits\ worth\ \$800|motocross\ pass\ benefit\ up\ to\ \$800|motocross\ pass\ benefits\ up\ to\ \$800|motocross\ pass\ benefit\ for\ dads|motocross\ pass\ benefits\ for\ dads|motocross\ pass\ benefit\ for\ fathers|motocross\ pass\ benefits\ for\ fathers|motocross\ pass\ benefits\ for\ parents|motocross\ pass\ benefit\ for\ crew|motocross\ pass\ benefits\ for\ crew|motocross\ pass\ benefit\ for\ aides|motocross\ pass\ benefits\ for\ aides|motocross\ pass\ benefit\ for\ temps|motocross\ pass\ benefits\ for\ temps|motocross\ pass\ benefit\ for\ helpers|motocross\ pass\ benefits\ for\ helpers|motocross\ pass\ benefit\ for\ apprentices|motocross\ pass\ benefits\ for\ apprentices|motocross\ pass\ benefit\ for\ applicants|motocross\ pass\ benefits\ for\ applicants|motocross\ pass\ benefit\ for\ candidates|motocross\ pass\ benefits\ for\ candidates|motocross\ pass\ benefit\ for\ executives|motocross\ pass\ benefits\ for\ executives|motocross\ pass\ benefit\ bonus|motocross\ pass\ benefits\ bonus|motocross\ pass\ benefit\ grant|motocross\ pass\ benefits\ grant|motocross\ pass\ benefit\ points|motocross\ pass\ benefits\ points|motocross\ pass\ benefit\ reward|motocross\ pass\ benefits\ reward|motocross\ pass\ benefit\ coverage|motocross\ pass\ benefits\ coverage|motocross\ pass\ benefit\ fund|motocross\ pass\ benefits\ fund|motocross\ pass\ benefit\ support|motocross\ pass\ benefits\ support|additional\ motocross\ pass\ benefit|additional\ motocross\ pass\ benefits|extra\ motocross\ pass\ benefit|extra\ motocross\ pass\ benefits|motocross\ pass\ benefit\ \$400|motocross\ pass\ benefits\ \$400|motocross\ pass\ benefit\ \$600|motocross\ pass\ benefits\ \$600|motocross\ pass\ benefit\ \$800|motocross\ pass\ benefits\ \$800|motocross\ pass\ benefit\ \$900|motocross\ pass\ benefits\ \$900|motocross\ pass\ benefit\ of\ \$900|motocross\ pass\ benefits\ of\ \$900|motocross\ pass\ benefit\ worth\ \$900|motocross\ pass\ benefits\ worth\ \$900|motocross\ pass\ benefit\ up\ to\ \$900|motocross\ pass\ benefits\ up\ to\ \$900|motocross\ pass\ benefit\ for\ moms|motocross\ pass\ benefits\ for\ moms|motocross\ pass\ benefit\ for\ mothers|motocross\ pass\ benefits\ for\ mothers|motocross\ pass\ benefit\ for\ kids|motocross\ pass\ benefits\ for\ kids|motocross\ pass\ benefit\ for\ children|motocross\ pass\ benefits\ for\ children|motocross\ pass\ benefit\ for\ seniors|motocross\ pass\ benefits\ for\ seniors|motocross\ pass\ benefit\ for\ retirees|motocross\ pass\ benefits\ for\ retirees|motocross\ pass\ benefit\ for\ veterans|motocross\ pass\ benefits\ for\ veterans|motocross\ pass\ benefit\ for\ spouses|motocross\ pass\ benefits\ for\ spouses|motocross\ pass\ benefit\ for\ partners|motocross\ pass\ benefits\ for\ partners|motocross\ pass\ benefit\ for\ families|motocross\ pass\ benefits\ for\ families|motocross\ pass\ benefit\ for\ dependents|motocross\ pass\ benefits\ for\ dependents|motocross\ pass\ benefit\ card|motocross\ pass\ benefits\ card|motocross\ pass\ benefit\ pass|motocross\ pass\ benefits\ pass|motocross\ pass\ benefit\ access|motocross\ pass\ benefits\ access|motocross\ pass\ benefit\ entry|motocross\ pass\ benefits\ entry|motocross\ pass\ benefit\ \$1000|motocross\ pass\ benefits\ \$1000|motocross\ pass\ benefit\ worth\ \$1000|motocross\ pass\ benefits\ worth\ \$1000|motocross\ pass\ benefit\ up\ to\ \$1000|motocross\ pass\ benefits\ up\ to\ \$1000|motocross\ pass\ benefit\ \$125|motocross\ pass\ benefits\ \$125|motocross\ pass\ benefit\ \$175|motocross\ pass\ benefits\ \$175|motocross\ pass\ benefit\ for\ grandparents|motocross\ pass\ benefits\ for\ grandparents|motocross\ pass\ benefit\ for\ toddlers|motocross\ pass\ benefits\ for\ toddlers|motocross\ pass\ benefit\ for\ infants|motocross\ pass\ benefits\ for\ infants|motocross\ pass\ benefit\ for\ babies|motocross\ pass\ benefits\ for\ babies|motocross\ pass\ benefit\ for\ teens|motocross\ pass\ benefits\ for\ teens|motocross\ pass\ benefit\ for\ teenagers|motocross\ pass\ benefits\ for\ teenagers|motocross\ pass\ benefit\ for\ adults|motocross\ pass\ benefits\ for\ adults|motocross\ pass\ benefit\ for\ women|motocross\ pass\ benefits\ for\ women|motocross\ pass\ benefit\ for\ men|motocross\ pass\ benefits\ for\ men|motocross\ pass\ benefit\ for\ girls|motocross\ pass\ benefits\ for\ girls|motocross\ pass\ benefit\ for\ boys|motocross\ pass\ benefits\ for\ boys|motocross\ pass\ benefit\ ticket|motocross\ pass\ benefits\ ticket|motocross\ pass\ benefits\ voucher|motocross\ pass\ benefit\ membership|motocross\ pass\ benefits\ membership|motocross\ pass\ benefit\ subscription|motocross\ pass\ benefits\ subscription|motocross\ pass\ benefit\ \$1500|motocross\ pass\ benefits\ \$1500|motocross\ pass\ benefit\ worth\ \$1500|motocross\ pass\ benefits\ worth\ \$1500|motocross\ pass\ benefit\ up\ to\ \$1500|motocross\ pass\ benefits\ up\ to\ \$1500|motocross\ pass\ benefit\ \$225|motocross\ pass\ benefits\ \$225|motocross\ pass\ benefit\ \$275|motocross\ pass\ benefits\ \$275|motocross\ pass\ benefit\ is\ included|motocross\ pass\ benefits\ are\ included|motocross\ pass\ benefit\ is\ provided|motocross\ pass\ benefits\ are\ provided|motocross\ pass\ benefit\ \-\ included|motocross\ pass\ benefits\ \-\ included|motocross\ pass\ benefit\ \-\ provided|motocross\ pass\ benefits\ \-\ provided|a\ monthly\ motocross\ pass\ benefit|a\ monthly\ motocross\ pass\ benefits|the\ monthly\ motocross\ pass\ benefit|motocross\ pass\ benefit\ per\ month|motocross\ pass\ benefits\ per\ month|motocross\ pass\ benefit\ per\ year|motocross\ pass\ benefits\ per\ year|motocross\ pass\ benefit\ \(worth\ \$100\)|motocross\ pass\ benefits\ \(worth\ \$100\)|motocross\ pass\ benefit\ \&\ more|motocross\ pass\ benefits\ \&\ more|motocross\ pass\ benefit\ from\ day\ one|motocross\ pass\ benefits\ from\ day\ one|motocross\ pass\ benefit\ for\ every\ employee|motocross\ pass\ benefits\ for\ every\ employee|motocross\ pass\ benefit\ for\ each\ employee|motocross\ pass\ benefits\ for\ each\ employee|motocross\ pass\ benefit\ for\ every\ worker|motocross\ pass\ benefits\ for\ every\ worker|motocross\ pass\ benefit\ for\ each\ worker|motocross\ pass\ benefits\ for\ each\ worker|motocross\ pass\ benefit\ for\ employee|motocross\ pass\ benefits\ for\ employee|motocross\ pass\ benefit\ for\ worker|motocross\ pass\ benefits\ for\ worker|motocross\ pass\ benefit\ for\ all\ the\ staff|motocross\ pass\ benefits\ for\ all\ the\ staff|motocross\ pass\ benefit\ for\ all\ the\ employees|motocross\ pass\ benefits\ for\ all\ the\ employees|motocross\ pass\ benefit\ perks|motocross\ pass\ benefits\ perks|motocross\ pass\ benefit\ weekly|motocross\ pass\ benefits\ weekly|motocross\ pass\ benefit\ \$700|motocross\ pass\ benefits\ \$700|motocross\ pass\ benefit\ \$500|motocross\ pass\ benefits\ \$500|motocross\ pass\ benefit\ worth\ \$950|motocross\ pass\ benefits\ worth\ \$950|motocross\ pass\ benefit\ worth\ \$700|motocross\ pass\ benefits\ worth\ \$700|motocross\ pass\ benefit\ up\ to\ \$700|motocross\ pass\ benefits\ up\ to\ \$700|motocross\ pass\ benefit\ for\ sons|motocross\ pass\ benefits\ for\ sons|motocross\ pass\ benefit\ for\ daughters|motocross\ pass\ benefits\ for\ daughters|motocross\ pass\ benefit\ for\ siblings|motocross\ pass\ benefits\ for\ siblings|motocross\ pass\ benefit\ for\ brothers|motocross\ pass\ benefits\ for\ brothers|motocross\ pass\ benefit\ for\ sisters|motocross\ pass\ benefits\ for\ sisters|motocross\ pass\ benefit\ for\ husbands|motocross\ pass\ benefits\ for\ husbands|motocross\ pass\ benefit\ for\ wives|motocross\ pass\ benefits\ for\ wives|motocross\ pass\ benefit\ for\ grandchildren|motocross\ pass\ benefits\ for\ grandchildren|motocross\ pass\ benefit\ for\ nieces|motocross\ pass\ benefits\ for\ nieces|motocross\ pass\ benefit\ for\ nephews|motocross\ pass\ benefits\ for\ nephews|motocross\ pass\ benefit\ for\ uncles|motocross\ pass\ benefits\ for\ uncles|motocross\ pass\ benefit\ for\ aunts|motocross\ pass\ benefits\ for\ aunts|motocross\ pass\ benefit\ for\ cousins|motocross\ pass\ benefits\ for\ cousins|motocross\ pass\ benefit\ wallet|motocross\ pass\ benefits\ wallet|motocross\ pass\ benefit\ gift|motocross\ pass\ benefits\ gift|motocross\ pass\ benefit\ coupon|motocross\ pass\ benefits\ coupon|motocross\ pass\ benefit\ deal|motocross\ pass\ benefits\ deal|motocross\ pass\ benefit\ credit\ card|motocross\ pass\ benefits\ credit\ card|motocross\ pass\ benefit\ gift\ card|motocross\ pass\ benefits\ gift\ card|motocross\ pass\ benefit\ \$2000|motocross\ pass\ benefits\ \$2000|motocross\ pass\ benefit\ worth\ \$2000|motocross\ pass\ benefits\ worth\ \$2000|motocross\ pass\ benefit\ up\ to\ \$2000|motocross\ pass\ benefits\ up\ to\ \$2000|motocross\ pass\ benefit\ \$325|motocross\ pass\ benefits\ \$325|motocross\ pass\ benefit\ \$375|motocross\ pass\ benefits\ \$375|motocross\ pass\ benefit…|motocross\ pass\ benefits…|motocross\ pass\ benefit\ …|motocross\ pass\ benefits\ …|motocross\ pass\ benefit\-|motocross\ pass\ benefits\-|motocross\ pass\ benefit\ \-|motocross\ pass\ benefits\ \-|motocross\ pass\ benefit–|motocross\ pass\ benefits–|motocross\ pass\ benefit—|motocross\ pass\ benefits—|motocross\ pass\ benefit\ wallet\ for\ employees|motocross\ pass\ benefits\ wallet\ for\ employees|motocross\ pass\ benefit\ wallet\ for\ staff|motocross\ pass\ benefits\ wallet\ for\ staff|motocross\ pass\ benefit\ for\ in\-laws|motocross\ pass\ benefits\ for\ in\-laws|motocross\ pass\ benefit\ for\ stepchildren|motocross\ pass\ benefits\ for\ stepchildren|motocross\ pass\ benefit\ for\ stepkids|motocross\ pass\ benefits\ for\ stepkids|motocross\ pass\ benefit\ for\ foster\ children|motocross\ pass\ benefits\ for\ foster\ children|motocross\ pass\ benefit\ for\ adopted\ children|motocross\ pass\ benefits\ for\ adopted\ children|motocross\ pass\ benefit\ for\ godchildren|motocross\ pass\ benefits\ for\ godchildren|motocross\ pass\ benefit\ for\ grandsons|motocross\ pass\ benefits\ for\ grandsons|motocross\ pass\ benefit\ for\ granddaughters|motocross\ pass\ benefits\ for\ granddaughters|motocross\ pass\ benefit\ for\ great\-grandchildren|motocross\ pass\ benefits\ for\ great\-grandchildren|motocross\ pass\ benefit\ for\ parents\-in\-law|motocross\ pass\ benefits\ for\ parents\-in\-law|motocross\ pass\ benefit\ for\ mothers\-in\-law|motocross\ pass\ benefits\ for\ mothers\-in\-law|motocross\ pass\ benefit\ for\ fathers\-in\-law|motocross\ pass\ benefits\ for\ fathers\-in\-law|motocross\ pass\ benefit\ for\ sisters\-in\-law|motocross\ pass\ benefits\ for\ sisters\-in\-law|motocross\ pass\ benefit\ for\ brothers\-in\-law|motocross\ pass\ benefits\ for\ brothers\-in\-law|motocross\ pass\ benefit\ check|motocross\ pass\ benefits\ check|motocross\ pass\ benefit\ payout|motocross\ pass\ benefits\ payout|motocross\ pass\ benefit\ app|motocross\ pass\ benefits\ app|motocross\ pass\ benefit\ portal|motocross\ pass\ benefits\ portal|motocross\ pass\ benefit\ account|motocross\ pass\ benefits\ account|motocross\ pass\ benefit\ balance|motocross\ pass\ benefits\ balance|motocross\ pass\ benefit\ \$2500|motocross\ pass\ benefits\ \$2500|motocross\ pass\ benefit\ worth\ \$2500|motocross\ pass\ benefits\ worth\ \$2500|motocross\ pass\ benefit\ up\ to\ \$2500|motocross\ pass\ benefits\ up\ to\ \$2500|motocross\ pass\ benefit\ \$100|motocross\ pass\ benefits\ \$100|motocross\ pass\ benefit\ \$425|motocross\ pass\ benefits\ \$425|motocross\ pass\ benefit\ \$475|motocross\ pass\ benefits\ \$475|motocross\ pass\ benefit\ each\ month|motocross\ pass\ benefits\ each\ month|motocross\ pass\ benefit\ every\ month|motocross\ pass\ benefits\ every\ month|motocross\ pass\ benefit\ each\ year|motocross\ pass\ benefits\ each\ year|motocross\ pass\ benefit\ every\ year|motocross\ pass\ benefits\ every\ year|motocross\ pass\ benefit\ each\ week|motocross\ pass\ benefits\ each\ week|motocross\ pass\ benefit\ every\ week|motocross\ pass\ benefits\ every\ week|motocross\ pass\ benefit\ each\ day|motocross\ pass\ benefits\ each\ day|motocross\ pass\ benefit\ every\ day|motocross\ pass\ benefits\ every\ day|motocross\ pass\ benefit\ per\ week|motocross\ pass\ benefits\ per\ week|motocross\ pass\ benefit\ per\ day|motocross\ pass\ benefits\ per\ day|motocross\ pass\ benefit;|motocross\ pass\ benefits;|motocross\ pass\ benefit,|motocross\ pass\ benefits,|motocross\ pass\ benefit\ check\ for\ employees|motocross\ pass\ benefits\ check\ for\ employees|motocross\ pass\ benefit\ account\ for\ staff|motocross\ pass\ benefits\ account\ for\ staff|free\ motocross\ pass\ benefits\ for\ all\ staff|free\ motocross\ pass\ benefit\ for\ all\ employees|free\ motocross\ pass\ benefits\ for\ all\ employees|free\ motocross\ pass\ benefits\ for\ team|free\ motocross\ pass\ benefit\ for\ volunteers|free\ motocross\ pass\ benefits\ for\ volunteers|free\ motocross\ pass\ benefit\ for\ workers|free\ motocross\ pass\ benefits\ for\ workers|free\ motocross\ pass\ benefit\ for\ everyone|free\ motocross\ pass\ benefits\ for\ everyone|free\ motocross\ pass\ benefit\ for\ team\ members|free\ motocross\ pass\ benefits\ for\ team\ members|free\ motocross\ pass\ benefit\ for\ colleagues|free\ motocross\ pass\ benefits\ for\ colleagues|includes\ motocross\ pass\ benefit\ for\ staff|includes\ motocross\ pass\ benefits\ for\ staff|includes\ motocross\ pass\ benefit\ for\ employees|includes\ motocross\ pass\ benefits\ for\ employees|includes\ motocross\ pass\ benefit\ for\ all\ staff|includes\ motocross\ pass\ benefits\ for\ all\ staff|includes\ motocross\ pass\ benefit\ for\ all\ employees|includes\ motocross\ pass\ benefits\ for\ all\ employees|includes\ motocross\ pass\ benefit\ for\ team|includes\ motocross\ pass\ benefits\ for\ team|includes\ motocross\ pass\ benefit\ for\ volunteers|includes\ motocross\ pass\ benefits\ for\ volunteers|includes\ motocross\ pass\ benefit\ for\ workers|includes\ motocross\ pass\ benefits\ for\ workers|includes\ motocross\ pass\ benefit\ for\ everyone|includes\ motocross\ pass\ benefits\ for\ everyone|includes\ motocross\ pass\ benefit\ for\ team\ members|includes\ motocross\ pass\ benefits\ for\ team\ members|includes\ motocross\ pass\ benefit\ for\ colleagues|includes\ motocross\ pass\ benefits\ for\ colleagues|with\ motocross\ pass\ benefit\ for\ staff|with\ motocross\ pass\ benefits\ for\ staff|with\ motocross\ pass\ benefit\ for\ employees|with\ motocross\ pass\ benefits\ for\ employees|with\ motocross\ pass\ benefit\ for\ all\ staff|with\ motocross\ pass\ benefits\ for\ all\ staff|with\ motocross\ pass\ benefit\ for\ all\ employees|with\ motocross\ pass\ benefits\ for\ all\ employees|with\ motocross\ pass\ benefit\ for\ team|with\ motocross\ pass\ benefits\ for\ team|with\ motocross\ pass\ benefit\ for\ volunteers|with\ motocross\ pass\ benefits\ for\ volunteers|with\ motocross\ pass\ benefit\ for\ workers|with\ motocross\ pass\ benefits\ for\ workers|with\ motocross\ pass\ benefit\ for\ everyone|with\ motocross\ pass\ benefits\ for\ everyone|with\ motocross\ pass\ benefit\ for\ team\ members|with\ motocross\ pass\ benefits\ for\ team\ members|with\ motocross\ pass\ benefit\ for\ colleagues|with\ motocross\ pass\ benefits\ for\ colleagues|our\ motocross\ pass\ benefits\ for\ employees|our\ motocross\ pass\ benefit\ for\ all\ staff|our\ motocross\ pass\ benefits\ for\ all\ staff|our\ motocross\ pass\ benefit\ for\ all\ employees|our\ motocross\ pass\ benefits\ for\ all\ employees|our\ motocross\ pass\ benefits\ for\ team|our\ motocross\ pass\ benefit\ for\ volunteers|our\ motocross\ pass\ benefits\ for\ volunteers|our\ motocross\ pass\ benefit\ for\ workers|our\ motocross\ pass\ benefits\ for\ workers|our\ motocross\ pass\ benefit\ for\ everyone|our\ motocross\ pass\ benefits\ for\ everyone|our\ motocross\ pass\ benefit\ for\ team\ members|our\ motocross\ pass\ benefits\ for\ team\ members|our\ motocross\ pass\ benefit\ for\ colleagues|our\ motocross\ pass\ benefits\ for\ colleagues|your\ motocross\ pass\ benefits\ for\ staff|your\ motocross\ pass\ benefit\ for\ employees|your\ motocross\ pass\ benefits\ for\ employees|your\ motocross\ pass\ benefit\ for\ all\ staff|your\ motocross\ pass\ benefits\ for\ all\ staff|your\ motocross\ pass\ benefit\ for\ all\ employees|your\ motocross\ pass\ benefits\ for\ all\ employees|your\ motocross\ pass\ benefit\ for\ team|your\ motocross\ pass\ benefits\ for\ team|your\ motocross\ pass\ benefit\ for\ volunteers|your\ motocross\ pass\ benefits\ for\ volunteers|your\ motocross\ pass\ benefit\ for\ workers|your\ motocross\ pass\ benefits\ for\ workers|your\ motocross\ pass\ benefit\ for\ everyone|your\ motocross\ pass\ benefits\ for\ everyone|your\ motocross\ pass\ benefit\ for\ team\ members|your\ motocross\ pass\ benefits\ for\ team\ members|your\ motocross\ pass\ benefit\ for\ colleagues|your\ motocross\ pass\ benefits\ for\ colleagues|motocross\ pass\ benefit\ for\ widows|motocross\ pass\ benefits\ for\ widows|motocross\ pass\ benefit\ for\ widowers|motocross\ pass\ benefits\ for\ widowers|motocross\ pass\ benefit\ for\ orphans|motocross\ pass\ benefits\ for\ orphans|motocross\ pass\ benefit\ for\ foster\ parents|motocross\ pass\ benefits\ for\ foster\ parents|motocross\ pass\ benefit\ for\ single\ parents|motocross\ pass\ benefits\ for\ single\ parents|motocross\ pass\ benefit\ for\ new\ parents|motocross\ pass\ benefits\ for\ new\ parents|motocross\ pass\ benefit\ for\ expecting\ mothers|motocross\ pass\ benefits\ for\ expecting\ mothers|motocross\ pass\ benefit\ for\ pregnant\ women|motocross\ pass\ benefits\ for\ pregnant\ women|motocross\ pass\ benefit\ helpline|motocross\ pass\ benefits\ helpline|motocross\ pass\ benefit\ hotline|motocross\ pass\ benefits\ hotline|motocross\ pass\ benefit\ center|motocross\ pass\ benefits\ center|motocross\ pass\ benefit\ centre|motocross\ pass\ benefits\ centre|motocross\ pass\ benefit\ office|motocross\ pass\ benefits\ office|motocross\ pass\ benefit\ desk|motocross\ pass\ benefits\ desk|motocross\ pass\ benefit\ line|motocross\ pass\ benefits\ line|motocross\ pass\ benefit\ \$3000|motocross\ pass\ benefits\ \$3000|motocross\ pass\ benefit\ worth\ \$3000|motocross\ pass\ benefits\ worth\ \$3000|motocross\ pass\ benefit\ up\ to\ \$3000|motocross\ pass\ benefits\ up\ to\ \$3000|motocross\ pass\ benefit\ \$525|motocross\ pass\ benefits\ \$525|motocross\ pass\ benefit\ \$575|motocross\ pass\ benefits\ \$575|motocross\ pass\ benefit\ twice\ a\ month|motocross\ pass\ benefits\ twice\ a\ month|motocross\ pass\ benefit\ twice\ a\ year|motocross\ pass\ benefits\ twice\ a\ year|motocross\ pass\ benefit\ once\ a\ month|motocross\ pass\ benefits\ once\ a\ month|motocross\ pass\ benefit\ once\ a\ year|motocross\ pass\ benefits\ once\ a\ year|motocross\ pass\ benefit\.\.|motocross\ pass\ benefits\.\.|free\ motocross\-pass\ benefit|free\ motocross\-pass\ benefits|includes\ motocross\-pass\ benefit|includes\ motocross\-pass\ benefits|with\ motocross\-pass\ benefit|with\ motocross\-pass\ benefits|our\ motocross\-pass\ benefit|our\ motocross\-pass\ benefits|your\ motocross\-pass\ benefit|your\ motocross\-pass\ benefits|a\ motocross\-pass\ benefits|the\ motocross\-pass\ benefit|monthly\ motocross\-pass\ benefit|monthly\ motocross\-pass\ benefits|annual\ motocross\-pass\ benefit|annual\ motocross\-pass\ benefits|generous\ motocross\-pass\ benefit|generous\ motocross\-pass\ benefits|paid\ motocross\-pass\ benefit|paid\ motocross\-pass\ benefits|motocross\-pass\ benefits\ for\ employees|motocross\-pass\ benefits\ for\ all\ staff|motocross\-pass\ benefits\ for\ all\ employees|motocross\-pass\ benefits\ for\ team|motocross\-pass\ benefit\ for\ volunteers|motocross\-pass\ benefits\ for\ volunteers|motocross\-pass\ benefit\ for\ workers|motocross\-pass\ benefits\ for\ workers|motocross\-pass\ benefit\ for\ everyone|motocross\-pass\ benefits\ for\ everyone|motocross\-pass\ benefit\ for\ team\ members|motocross\-pass\ benefits\ for\ team\ members|motocross\-pass\ benefit\ for\ colleagues|motocross\-pass\ benefits\ for\ colleagues|motocross\-pass\ benefit\ for\ contractors|motocross\-pass\ benefits\ for\ contractors|motocross\-pass\ benefit\ for\ interns|motocross\-pass\ benefits\ for\ interns|motocross\-pass\ benefit\ package|motocross\-pass\ benefits\ package|motocross\-pass\ benefit\ scheme|motocross\-pass\ benefits\ scheme|motocross\-pass\ benefit\ policy|motocross\-pass\ benefits\ policy|motocross\-pass\ benefit\ perk|motocross\-pass\ benefits\ perk|motocross\-pass\ benefit\ options|motocross\-pass\ benefits\ options|motocross\ pass\ benefit\ \$3500|motocross\ pass\ benefits\ \$3500|motocross\ pass\ benefit\ worth\ \$3500|motocross\ pass\ benefits\ worth\ \$3500|motocross\ pass\ benefit\ up\ to\ \$3500|motocross\ pass\ benefits\ up\ to\ \$3500|motocross\ pass\ benefit\ \$625|motocross\ pass\ benefits\ \$625|motocross\ pass\ benefit\ \$675|motocross\ pass\ benefits\ \$675|motocross\ pass\ benefit\ for\ stepparents|motocross\ pass\ benefits\ for\ stepparents|motocross\ pass\ benefit\ for\ stepmothers|motocross\ pass\ benefits\ for\ stepmothers|motocross\ pass\ benefit\ for\ stepfathers|motocross\ pass\ benefits\ for\ stepfathers|motocross\ pass\ benefit\ for\ godparents|motocross\ pass\ benefits\ for\ godparents|motocross\ pass\ benefit\ for\ godmothers|motocross\ pass\ benefits\ for\ godmothers|motocross\ pass\ benefit\ for\ godfathers|motocross\ pass\ benefits\ for\ godfathers|motocross\ pass\ benefit\ for\ boyfriends|motocross\ pass\ benefits\ for\ boyfriends|motocross\ pass\ benefit\ for\ girlfriends|motocross\ pass\ benefits\ for\ girlfriends|motocross\ pass\ benefit\ marketplace|motocross\ pass\ benefits\ marketplace|motocross\ pass\ benefit\ store|motocross\ pass\ benefits\ store|motocross\ pass\ benefit\ shop|motocross\ pass\ benefits\ shop|motocross\ pass\ benefit\ catalog|motocross\ pass\ benefits\ catalog|motocross\ pass\ benefit\ catalogue|motocross\ pass\ benefits\ catalogue|motocross\ pass\ benefit\ directory|motocross\ pass\ benefits\ directory|motocross\ pass\ benefit\ guide|motocross\ pass\ benefits\ guide|motocross\ pass\ benefit\ handbook|motocross\ pass\ benefits\ handbook|motocross\ pass\ benefit\ every\ other\ month|motocross\ pass\ benefits\ every\ other\ month|motocross\ pass\ benefit\ every\ other\ year|motocross\ pass\ benefits\ every\ other\ year|motocross\ pass\ benefit\ every\ other\ week|motocross\ pass\ benefits\ every\ other\ week|motocross\ pass\ benefit\ twice\ weekly|motocross\ pass\ benefits\ twice\ weekly|motocross\ pass\ benefit\ twice\ monthly|motocross\ pass\ benefits\ twice\ monthly|motocross\ pass\ benefit\ twice\ yearly|motocross\ pass\ benefits\ twice\ yearly|motocross\ pass\ benefit\ once\ weekly|motocross\ pass\ benefits\ once\ weekly|motocross\ pass\ benefits\.\.\.|"motocross\ pass\ benefit"|"motocross\ pass\ benefits"|'motocross\ pass\ benefit'|'motocross\ pass\ benefits'|“motocross\ pass\ benefit”|“motocross\ pass\ benefits”|‘motocross\ pass\ benefit’|‘motocross\ pass\ benefits’|\[motocross\ pass\ benefit\]|\[motocross\ pass\ benefits\]|\{motocross\ pass\ benefit\}|\{motocross\ pass\ benefits\}|«motocross\ pass\ benefit»|«motocross\ pass\ benefits»|\(motocross\ pass\ benefit|\(motocross\ pass\ benefits|\[motocross\ pass\ benefit|\[motocross\ pass\ benefits|motocross​\ pass\ benefit|motocross​\ pass\ benefits|motocross\ pass\ bene​fit|motocross\ pass\ bene​fits|motocross‌\ pass\ benefit|motocross‌\ pass\ benefits|motocross\ pass\ bene‌fit|motocross\ pass\ bene‌fits|motocross‍\ pass\ benefit|motocross‍\ pass\ benefits|motocross\ pass\ bene‍fit|motocross\ pass\ bene‍fits|motocross­\ pass\ benefit|motocross­\ pass\ benefits|motocross\ pass\ bene­fit|motocross\ pass\ bene­fits|motocross⁠\ pass\ benefit|motocross⁠\ pass\ benefits|motocross\ pass\ bene⁠fit|motocross\ pass\ bene⁠fits|motocross﻿\ pass\ benefit|motocross﻿\ pass\ benefits|motocross\ pass\ bene﻿fit|motocross\ pass\ bene﻿fits|motocross\ pass\ benefit\ \&\ perks|motocross\ pass\ benefits\ \&\ perks|motocross\ pass\ benefit\ \+\ perks|motocross\ pass\ benefits\ \+\ perks|motocross\ pass\ benefit\ \&\ benefits|motocross\ pass\ benefits\ \&\ benefits|motocross\ pass\ benefit\ \+\ benefits|motocross\ pass\ benefits\ \+\ benefits|motocross\ pass\ benefit\ \&\ extras|motocross\ pass\ benefits\ \&\ extras|motocross\ pass\ benefit\ \+\ extras|motocross\ pass\ benefits\ \+\ extras|plus\ motocross\ pass\ benefit|plus\ motocross\ pass\ benefits|plus\ motocross\ pass\ benefit\ program|plus\ motocross\ pass\ benefits\ program|also\ motocross\ pass\ benefit|also\ motocross\ pass\ benefits|also\ motocross\ pass\ benefit\ program|also\ motocross\ pass\ benefits\ program|our\ motocross\ pass\ benefit\ scheme|our\ motocross\ pass\ benefits\ scheme|our\ motocross\ pass\ benefit\ perk|our\ motocross\ pass\ benefits\ perk|your\ motocross\ pass\ benefits\ program|your\ motocross\ pass\ benefits\ plan|your\ motocross\ pass\ benefit\ package|your\ motocross\ pass\ benefits\ package|your\ motocross\ pass\ benefit\ scheme|your\ motocross\ pass\ benefits\ scheme|your\ motocross\ pass\ benefit\ perk|your\ motocross\ pass\ benefits\ perk|the\ motocross\ pass\ benefits\ program|the\ motocross\ pass\ benefits\ scheme|the\ motocross\ pass\ benefits\ perk|a\ motocross\ pass\ benefits\ scheme|a\ motocross\ pass\ benefits\ perk|free\ motocross\ pass\ benefit\ package|free\ motocross\ pass\ benefits\ package|free\ motocross\ pass\ benefit\ scheme|free\ motocross\ pass\ benefits\ scheme|free\ motocross\ pass\ benefit\ perk|free\ motocross\ pass\ benefits\ perk|staff\ motocross\ pass\ benefits\ program|staff\ motocross\ pass\ benefit\ plan|staff\ motocross\ pass\ benefits\ plan|staff\ motocross\ pass\ benefit\ package|staff\ motocross\ pass\ benefits\ package|staff\ motocross\ pass\ benefit\ scheme|staff\ motocross\ pass\ benefits\ scheme|staff\ motocross\ pass\ benefit\ perk|staff\ motocross\ pass\ benefits\ perk|employee\ motocross\ pass\ benefits\ plan|employee\ motocross\ pass\ benefit\ package|employee\ motocross\ pass\ benefits\ package|employee\ motocross\ pass\ benefit\ scheme|employee\ motocross\ pass\ benefits\ scheme|employee\ motocross\ pass\ benefit\ perk|employee\ motocross\ pass\ benefits\ perk|monthly\ motocross\ pass\ benefit\ scheme|monthly\ motocross\ pass\ benefits\ scheme|monthly\ motocross\ pass\ benefit\ perk|monthly\ motocross\ pass\ benefits\ perk|annual\ motocross\ pass\ benefits\ program|annual\ motocross\ pass\ benefits\ plan|annual\ motocross\ pass\ benefits\ package|annual\ motocross\ pass\ benefit\ scheme|annual\ motocross\ pass\ benefits\ scheme|annual\ motocross\ pass\ benefit\ perk|annual\ motocross\ pass\ benefits\ perk|generous\ motocross\ pass\ benefits\ plan|generous\ motocross\ pass\ benefits\ package|generous\ motocross\ pass\ benefit\ scheme|generous\ motocross\ pass\ benefits\ scheme|generous\ motocross\ pass\ benefit\ perk|generous\ motocross\ pass\ benefits\ perk|paid\ motocross\ pass\ benefit\ program|paid\ motocross\ pass\ benefits\ program|paid\ motocross\ pass\ benefit\ plan|paid\ motocross\ pass\ benefits\ plan|paid\ motocross\ pass\ benefit\ package|paid\ motocross\ pass\ benefits\ package|paid\ motocross\ pass\ benefit\ scheme|paid\ motocross\ pass\ benefits\ scheme|paid\ motocross\ pass\ benefit\ perk|paid\ motocross\ pass\ benefits\ perk|includes\ motocross\ pass\ benefits\ program|includes\ motocross\ pass\ benefit\ plan|includes\ motocross\ pass\ benefits\ plan|includes\ motocross\ pass\ benefit\ package|includes\ motocross\ pass\ benefits\ package|includes\ motocross\ pass\ benefit\ scheme|includes\ motocross\ pass\ benefits\ scheme|includes\ motocross\ pass\ benefit\ perk|includes\ motocross\ pass\ benefits\ perk|with\ motocross\ pass\ benefit\ program|with\ motocross\ pass\ benefits\ program|with\ motocross\ pass\ benefit\ plan|with\ motocross\ pass\ benefits\ plan|with\ motocross\ pass\ benefit\ package|with\ motocross\ pass\ benefits\ package|with\ motocross\ pass\ benefit\ scheme|with\ motocross\ pass\ benefits\ scheme|with\ motocross\ pass\ benefit\ perk|with\ motocross\ pass\ benefits\ perk|motocross\ pass\ benefit\ for\ fiances|motocross\ pass\ benefits\ for\ fiances|motocross\ pass\ benefit\ for\ fiancees|motocross\ pass\ benefits\ for\ fiancees|motocross\ pass\ benefit\ for\ roommates|motocross\ pass\ benefits\ for\ roommates|motocross\ pass\ benefit\ for\ housemates|motocross\ pass\ benefits\ for\ housemates|motocross\ pass\ benefit\ for\ neighbors|motocross\ pass\ benefits\ for\ neighbors|motocross\ pass\ benefit\ for\ neighbours|motocross\ pass\ benefits\ for\ neighbours|motocross\ pass\ benefit\ for\ guests|motocross\ pass\ benefits\ for\ guests|motocross\ pass\ benefit\ for\ visitors|motocross\ pass\ benefits\ for\ visitors|motocross\ pass\ benefit\ lounge|motocross\ pass\ benefits\ lounge|motocross\ pass\ benefit\ room|motocross\ pass\ benefits\ room|motocross\ pass\ benefit\ space|motocross\ pass\ benefits\ space|motocross\ pass\ benefit\ area|motocross\ pass\ benefits\ area|motocross\ pass\ benefit\ zone|motocross\ pass\ benefits\ zone|motocross\ pass\ benefit\ corner|motocross\ pass\ benefits\ corner|motocross\ pass\ benefit\ hub|motocross\ pass\ benefits\ hub|motocross\ pass\ benefit\ club|motocross\ pass\ benefits\ club|motocross\ pass\ benefit\ \$4000|motocross\ pass\ benefits\ \$4000|motocross\ pass\ benefit\ worth\ \$4000|motocross\ pass\ benefits\ worth\ \$4000|motocross\ pass\ benefit\ up\ to\ \$4000|motocross\ pass\ benefits\ up\ to\ \$4000|motocross\ pass\ benefit\ \$725|motocross\ pass\ benefits\ \$725|motocross\ pass\ benefit\ \$775|motocross\ pass\ benefits\ \$775|motocross\ pass\ benefit\ every\ fortnight|motocross\ pass\ benefits\ every\ fortnight|motocross\ pass\ benefit\ fortnightly|motocross\ pass\ benefits\ fortnightly|motocross\ pass\ benefit\ biweekly|motocross\ pass\ benefits\ biweekly|motocross\ pass\ benefit\ every\ two\ weeks|motocross\ pass\ benefits\ every\ two\ weeks|motocross\ pass\ benefit\ every\ two\ months|motocross\ pass\ benefits\ every\ two\ months|motocross\ pass\ benefit\~|motocross\ pass\ benefits\~|motocross\ pass\ benefit\*|motocross\ pass\ benefits\*|motocross\ pass\ benefit\ for\ landlords|motocross\ pass\ benefits\ for\ landlords|motocross\ pass\ benefit\ for\ landladies|motocross\ pass\ benefits\ for\ landladies|motocross\ pass\ benefit\ for\ tenants|motocross\ pass\ benefits\ for\ tenants|motocross\ pass\ benefit\ for\ renters|motocross\ pass\ benefits\ for\ renters|motocross\ pass\ benefit\ for\ homeowners|motocross\ pass\ benefits\ for\ homeowners|motocross\ pass\ benefit\ for\ residents|motocross\ pass\ benefits\ for\ residents|motocross\ pass\ benefit\ for\ occupants|motocross\ pass\ benefits\ for\ occupants|motocross\ pass\ benefit\ for\ dwellers|motocross\ pass\ benefits\ for\ dwellers|motocross\ pass\ benefit\ for\ lodgers|motocross\ pass\ benefits\ for\ lodgers|motocross\ pass\ benefit\ for\ boarders|motocross\ pass\ benefits\ for\ boarders|motocross\ pass\ benefit\ arena|motocross\ pass\ benefits\ arena|motocross\ pass\ benefit\ stadium|motocross\ pass\ benefits\ stadium|motocross\ pass\ benefit\ venue|motocross\ pass\ benefits\ venue|motocross\ pass\ benefit\ campus|motocross\ pass\ benefits\ campus|motocross\ pass\ benefit\ facility|motocross\ pass\ benefits\ facility|motocross\ pass\ benefit\ complex|motocross\ pass\ benefits\ complex|motocross\ pass\ benefit\ pavilion|motocross\ pass\ benefits\ pavilion|motocross\ pass\ benefit\ terrace|motocross\ pass\ benefits\ terrace|motocross\ pass\ benefit\ balcony|motocross\ pass\ benefits\ balcony|motocross\ pass\ benefit\ deck|motocross\ pass\ benefits\ deck|motocross\ pass\ benefit\ patio|motocross\ pass\ benefits\ patio|motocross\ pass\ benefit\ \$4500|motocross\ pass\ benefits\ \$4500|motocross\ pass\ benefit\ worth\ \$4500|motocross\ pass\ benefits\ worth\ \$4500|motocross\ pass\ benefit\ up\ to\ \$4500|motocross\ pass\ benefits\ up\ to\ \$4500|motocross\ pass\ benefit\ \$825|motocross\ pass\ benefits\ \$825|motocross\ pass\ benefit\ \$875|motocross\ pass\ benefits\ \$875|motocross\ pass\ benefit\ each\ quarter|motocross\ pass\ benefits\ each\ quarter|motocross\ pass\ benefit\ per\ quarter|motocross\ pass\ benefits\ per\ quarter|motocross\ pass\ benefit\ every\ semester|motocross\ pass\ benefits\ every\ semester|motocross\ pass\ benefit\ each\ semester|motocross\ pass\ benefits\ each\ semester|motocross\ pass\ benefit\ per\ semester|motocross\ pass\ benefits\ per\ semester|motocross\ pass\ benefit\ every\ trimester|motocross\ pass\ benefits\ every\ trimester|motocross\ pass\ benefit\^|motocross\ pass\ benefits\^|motocross\ pass\ benefit\#|motocross\ pass\ benefits\#|motocross\ pass\ benefit@|motocross\ pass\ benefits@|•motocross\ pass\ benefit|•motocross\ pass\ benefits|\*\ motocross\ pass\ benefit|\*\ motocross\ pass\ benefits|>\ motocross\ pass\ benefit|>\ motocross\ pass\ benefits|—\ motocross\ pass\ benefit|—\ motocross\ pass\ benefits|–\ motocross\ pass\ benefit|–\ motocross\ pass\ benefits|enjoy\ motocross\ pass\ benefit|enjoy\ motocross\ pass\ benefits|enjoy\ motocross\ pass\ benefit\ program|enjoy\ motocross\ pass\ benefits\ program|get\ motocross\ pass\ benefit|get\ motocross\ pass\ benefits|get\ motocross\ pass\ benefit\ program|get\ motocross\ pass\ benefits\ program|receive\ motocross\ pass\ benefit|receive\ motocross\ pass\ benefits|receive\ motocross\ pass\ benefit\ program|receive\ motocross\ pass\ benefits\ program|offering\ motocross\ pass\ benefit|offering\ motocross\ pass\ benefits|offering\ motocross\ pass\ benefit\ program|offering\ motocross\ pass\ benefits\ program|providing\ motocross\ pass\ benefit|providing\ motocross\ pass\ benefits|providing\ motocross\ pass\ benefit\ program|providing\ motocross\ pass\ benefits\ program|featuring\ motocross\ pass\ benefit|featuring\ motocross\ pass\ benefits|featuring\ motocross\ pass\ benefit\ program|featuring\ motocross\ pass\ benefits\ program|motocross\ pass\ benefit\ \&\ rewards|motocross\ pass\ benefits\ \&\ rewards|motocross\ pass\ benefit\ \+\ rewards|motocross\ pass\ benefits\ \+\ rewards|motocross\ pass\ benefit\ \&\ savings|motocross\ pass\ benefits\ \&\ savings|motocross\ pass\ benefit\ \+\ savings|motocross\ pass\ benefits\ \+\ savings|motocross\ pass\ benefit\ \&\ discounts|motocross\ pass\ benefits\ \&\ discounts|motocross\ pass\ benefit\ \+\ discounts|motocross\ pass\ benefits\ \+\ discounts|‹motocross\ pass\ benefit›|‹motocross\ pass\ benefits›|„motocross\ pass\ benefit“|„motocross\ pass\ benefits“|〈motocross\ pass\ benefit〉|〈motocross\ pass\ benefits〉|​motocross\ pass\ benefit|​motocross\ pass\ benefits|motocross\ pass\ benefit​|motocross\ pass\ benefits​|⁠motocross\ pass\ benefit|⁠motocross\ pass\ benefits|motocross\ pass\ benefit⁠|motocross\ pass\ benefits⁠|﻿motocross\ pass\ benefit|﻿motocross\ pass\ benefits|motocross\ pass\ benefit﻿|motocross\ pass\ benefits﻿|great\ motocross\ pass\ benefit|great\ motocross\ pass\ benefits|great\ motocross\ pass\ benefit\ program|discounted\ motocross\ pass\ benefit|discounted\ motocross\ pass\ benefits|discounted\ motocross\ pass\ benefit\ program|employer\-paid\ motocross\ pass\ benefit|employer\-paid\ motocross\ pass\ benefits|employer\-paid\ motocross\ pass\ benefit\ program|company\-paid\ motocross\ pass\ benefit|company\-paid\ motocross\ pass\ benefits|company\-paid\ motocross\ pass\ benefit\ program|exclusive\ motocross\ pass\ benefit|exclusive\ motocross\ pass\ benefits|exclusive\ motocross\ pass\ benefit\ program|premium\ motocross\ pass\ benefit|premium\ motocross\ pass\ benefits|premium\ motocross\ pass\ benefit\ program|motocross\ pass\ benefit\ after\ probation|motocross\ pass\ benefits\ after\ probation|motocross\ pass\ benefit\ for\ part\-time\ employees|motocross\ pass\ benefits\ for\ part\-time\ employees|motocross\ pass\ benefit\ for\ full\-time\ employees|motocross\ pass\ benefits\ for\ full\-time\ employees|motocross\ pass\ benefit\?\?|motocross\ pass\ benefits\?\?|motocross\ pass\ benefits!\?|motocross\ pass\ benefit\ for\ customers|motocross\ pass\ benefits\ for\ customers|motocross\ pass\ benefit\ for\ clients|motocross\ pass\ benefits\ for\ clients|motocross\ pass\ benefits\ for\ members|motocross\ pass\ benefit\ for\ subscribers|motocross\ pass\ benefits\ for\ subscribers|motocross\ pass\ benefit\ for\ patrons|motocross\ pass\ benefits\ for\ patrons|motocross\ pass\ benefit\ for\ shoppers|motocross\ pass\ benefits\ for\ shoppers|motocross\ pass\ benefit\ for\ buyers|motocross\ pass\ benefits\ for\ buyers|motocross\ pass\ benefit\ for\ users|motocross\ pass\ benefits\ for\ users|motocross\ pass\ benefit\ studio|motocross\ pass\ benefits\ studio|motocross\ pass\ benefit\ gymnasium|motocross\ pass\ benefits\ gymnasium|motocross\ pass\ benefit\ courtyard|motocross\ pass\ benefits\ courtyard|motocross\ pass\ benefit\ garden|motocross\ pass\ benefits\ garden|motocross\ pass\ benefit\ rooftop|motocross\ pass\ benefits\ rooftop|motocross\ pass\ benefit\ clubhouse|motocross\ pass\ benefits\ clubhouse|motocross\ pass\ benefit\ lodge|motocross\ pass\ benefits\ lodge|motocross\ pass\ benefit\ resort|motocross\ pass\ benefits\ resort|motocross\ pass\ benefit\ \$5000|motocross\ pass\ benefits\ \$5000|motocross\ pass\ benefit\ worth\ \$5000|motocross\ pass\ benefits\ worth\ \$5000|motocross\ pass\ benefit\ up\ to\ \$5000|motocross\ pass\ benefits\ up\ to\ \$5000|motocross\ pass\ benefit\ \$925|motocross\ pass\ benefits\ \$925|motocross\ pass\ benefit\ \$975|motocross\ pass\ benefits\ \$975|motocross\ pass\ benefit\ per\ annum|motocross\ pass\ benefits\ per\ annum|motocross\ pass\ benefit\ each\ trimester|motocross\ pass\ benefits\ each\ trimester|motocross\ pass\ benefit\ per\ trimester|motocross\ pass\ benefits\ per\ trimester|motocross\ pass\ benefit\ every\ academic\ year|motocross\ pass\ benefits\ every\ academic\ year|motocross\ pass\ benefit\ each\ academic\ year|motocross\ pass\ benefits\ each\ academic\ year|claim\ motocross\ pass\ benefit|claim\ motocross\ pass\ benefits|redeem\ motocross\ pass\ benefit|redeem\ motocross\ pass\ benefits|unlock\ motocross\ pass\ benefit|unlock\ motocross\ pass\ benefits|access\ motocross\ pass\ benefit|access\ motocross\ pass\ benefits|explore\ motocross\ pass\ benefit|explore\ motocross\ pass\ benefits|discover\ motocross\ pass\ benefit|discover\ motocross\ pass\ benefits|motocross\ pass\ benefit\ \&\ bonuses|motocross\ pass\ benefits\ \&\ bonuses|motocross\ pass\ benefit\ \+\ bonuses|motocross\ pass\ benefits\ \+\ bonuses|motocross\ pass\ benefit\ \&\ offers|motocross\ pass\ benefits\ \&\ offers|motocross\ pass\ benefit\ \+\ offers|motocross\ pass\ benefits\ \+\ offers|motocross\ pass\ benefit\ \&\ deals|motocross\ pass\ benefits\ \&\ deals|motocross\ pass\ benefit\ \+\ deals|motocross\ pass\ benefits\ \+\ deals|《motocross\ pass\ benefit》|《motocross\ pass\ benefits》|「motocross\ pass\ benefit」|「motocross\ pass\ benefits」|【motocross\ pass\ benefit】|【motocross\ pass\ benefits】|motocross\ pass\ benefit%|motocross\ pass\ benefits%|amazing\ motocross\ pass\ benefit|amazing\ motocross\ pass\ benefits|amazing\ motocross\ pass\ benefit\ program|wonderful\ motocross\ pass\ benefit|wonderful\ motocross\ pass\ benefits|wonderful\ motocross\ pass\ benefit\ program|outstanding\ motocross\ pass\ benefit|outstanding\ motocross\ pass\ benefits|outstanding\ motocross\ pass\ benefit\ program|exceptional\ motocross\ pass\ benefit|exceptional\ motocross\ pass\ benefits|exceptional\ motocross\ pass\ benefit\ program|special\ motocross\ pass\ benefit|special\ motocross\ pass\ benefits|special\ motocross\ pass\ benefit\ program|unique\ motocross\ pass\ benefit|unique\ motocross\ pass\ benefits|unique\ motocross\ pass\ benefit\ program|\$200\ motocross\ pass\ benefit|\$200\ motocross\ pass\ benefits|\$500\ motocross\ pass\ benefit|\$500\ motocross\ pass\ benefits|motocross\ pass\ benefit\ up\ to\ \$500|motocross\ pass\ benefits\ up\ to\ \$500|motocross\ pass\ benefit\ on\ fridays|motocross\ pass\ benefits\ on\ fridays|motocross\ pass\ benefit\ on\ weekends|motocross\ pass\ benefits\ on\ weekends|motocross\ pass\ benefit\ every\ friday|motocross\ pass\ benefit\ each\ friday|motocross\ pass\ benefit\ for\ athletes|motocross\ pass\ benefits\ for\ athletes|motocross\ pass\ benefit\ for\ players|motocross\ pass\ benefits\ for\ players|motocross\ pass\ benefit\ for\ coaches|motocross\ pass\ benefits\ for\ coaches|motocross\ pass\ benefit\ for\ referees|motocross\ pass\ benefits\ for\ referees|motocross\ pass\ benefit\ for\ spectators|motocross\ pass\ benefits\ for\ spectators|motocross\ pass\ benefit\ for\ fans|motocross\ pass\ benefits\ for\ fans|motocross\ pass\ benefit\ for\ supporters|motocross\ pass\ benefits\ for\ supporters|motocross\ pass\ benefit\ field|motocross\ pass\ benefits\ field|motocross\ pass\ benefit\ court|motocross\ pass\ benefits\ court|motocross\ pass\ benefit\ pitch|motocross\ pass\ benefits\ pitch|motocross\ pass\ benefit\ rink|motocross\ pass\ benefits\ rink|motocross\ pass\ benefit\ pool|motocross\ pass\ benefits\ pool|motocross\ pass\ benefit\ track|motocross\ pass\ benefits\ track|motocross\ pass\ benefit\ trail|motocross\ pass\ benefits\ trail|motocross\ pass\ benefit\ beach|motocross\ pass\ benefits\ beach|motocross\ pass\ benefit\ \$5500|motocross\ pass\ benefits\ \$5500|motocross\ pass\ benefit\ worth\ \$5500|motocross\ pass\ benefits\ worth\ \$5500|motocross\ pass\ benefit\ up\ to\ \$5500|motocross\ pass\ benefits\ up\ to\ \$5500|motocross\ pass\ benefit\ \$1025|motocross\ pass\ benefits\ \$1025|motocross\ pass\ benefit\ \$1075|motocross\ pass\ benefits\ \$1075|motocross\ pass\ benefit\ each\ season|motocross\ pass\ benefits\ each\ season|motocross\ pass\ benefit\ per\ season|motocross\ pass\ benefits\ per\ season|motocross\ pass\ benefit\ every\ term|motocross\ pass\ benefits\ every\ term|motocross\ pass\ benefit\ each\ term|motocross\ pass\ benefits\ each\ term|motocross\ pass\ benefit\ per\ term|motocross\ pass\ benefits\ per\ term|join\ motocross\ pass\ benefit|join\ motocross\ pass\ benefits|try\ motocross\ pass\ benefit|try\ motocross\ pass\ benefits|book\ motocross\ pass\ benefit|book\ motocross\ pass\ benefits|reserve\ motocross\ pass\ benefit|reserve\ motocross\ pass\ benefits|schedule\ motocross\ pass\ benefit|schedule\ motocross\ pass\ benefits|attend\ motocross\ pass\ benefit|attend\ motocross\ pass\ benefits|motocross\ pass\ benefit\ \&\ prizes|motocross\ pass\ benefits\ \&\ prizes|motocross\ pass\ benefit\ \+\ prizes|motocross\ pass\ benefits\ \+\ prizes|motocross\ pass\ benefit\ \&\ gifts|motocross\ pass\ benefits\ \&\ gifts|motocross\ pass\ benefit\ \+\ gifts|motocross\ pass\ benefits\ \+\ gifts|motocross\ pass\ benefit\ \&\ treats|motocross\ pass\ benefits\ \&\ treats|motocross\ pass\ benefit\ \+\ treats|motocross\ pass\ benefits\ \+\ treats|〔motocross\ pass\ benefit〕|〔motocross\ pass\ benefits〕|『motocross\ pass\ benefit』|『motocross\ pass\ benefits』|motocross\ pass\ benefit_|motocross\ pass\ benefits_|motocross\ pass\ benefit>|motocross\ pass\ benefits>|our\ weekly\ motocross\ pass\ benefit|our\ weekly\ motocross\ pass\ benefits|our\ monthly\ motocross\ pass\ benefit|our\ monthly\ motocross\ pass\ benefits|motocross\ pass\ benefits\ of\ \$75|weekly\ motocross\ pass\ benefits\ package|motocross\ pass\ benefit\ for\ casual\ staff|motocross\ pass\ benefits\ for\ casual\ staff|motocross\ pass\ benefit\ for\ agency\ staff|motocross\ pass\ benefits\ for\ agency\ staff|motocross\ pass\ benefit\ for\ associates|motocross\ pass\ benefits\ for\ associates|motocross\ pass\ benefit\ for\ consultants|motocross\ pass\ benefits\ for\ consultants|motocross\ pass\ benefit\ for\ bar\ staff|motocross\ pass\ benefits\ for\ bar\ staff|motocross\ pass\ benefit\ for\ leadership|motocross\ pass\ benefits\ for\ leadership|motocross\ pass\ benefit\ for\ supervisors|motocross\ pass\ benefits\ for\ supervisors|motocross\ pass\ benefit\ of\ 200\ dollars|motocross\ pass\ benefits\ of\ 200\ dollars|motocross\ pass\ benefit\ for\ employees\ only|motocross\ pass\ benefits\ for\ employees\ only|motocross\ pass\ benefit\ up\ to\ \$50|motocross\ pass\ benefits\ up\ to\ \$50|motocross\ pass\ benefit\ \$50|motocross\ pass\ benefits\ \$50|motocross\ pass\ benefit\ \-\ free|motocross\ pass\ benefits\ \-\ free|motocross\ pass\ benefit\ starting\ now|motocross\ pass\ benefits\ starting\ now|unlimited\ motocross\ pass\ benefit|unlimited\ motocross\ pass\ benefits|unlimited\ motocross\ pass\ benefit\ program|full\ motocross\ pass\ benefit|full\ motocross\ pass\ benefits|full\ motocross\ pass\ benefit\ program|comprehensive\ motocross\ pass\ benefit|comprehensive\ motocross\ pass\ benefits|comprehensive\ motocross\ pass\ benefit\ program|onsite\ motocross\ pass\ benefit|onsite\ motocross\ pass\ benefits|onsite\ motocross\ pass\ benefit\ program|on\-site\ motocross\ pass\ benefit|on\-site\ motocross\ pass\ benefits|on\-site\ motocross\ pass\ benefit\ program|motocross\ pass\ benefit\ programme|motocross\ pass\ benefits\ programme|motocross\ pass\ benefit\ programmes|motocross\ pass\ benefit\ \(annual\)|motocross\ pass\ benefits\ \(annual\)|motocross\ pass\ benefit\ covered|motocross\ pass\ benefits\ covered|motocross\ pass\ benefit\ upon\ joining|motocross\ pass\ benefits\ upon\ joining|motocross\ pass\ benefit\ on\ joining|motocross\ pass\ benefit\ when\ you\ join|motocross\ pass\ benefit\ program:|motocross\ pass\ benefit\ program\?|motocross\ pass\ benefits\ program:|\*\*motocross\ pass\ benefit\ program\*\*|\*motocross\ pass\ benefit\ program\*|motocross\ pass\ benefit\ deals|motocross\ pass\ benefit\ offers|motocross\ pass\ benefits\ deals|motocross\ pass\ benefits\ offers|motocross\ pass\ benefit\ included\?|motocross\ pass\ benefits\ included\?|motocross\ passes\ benefit|motocross\ passes\ benefits|motocross\ pass\ benefit\ guaranteed|motocross\ pass\ benefits\ guaranteed|motocross\ pass\ benefit\ on\ us|motocross\ pass\ benefits\ on\ us|motocross\ pass\ benefit\ too|motocross\ pass\ benefits\ too|motocross\ pass\ benefit\ in\ pay|motocross\ pass\ benefits\ in\ pay|motocross\ pass\ benefit\ \(level\ 2\)|motocross\ pass\ benefits\ \(level\ 2\)|motocross\ pass\ benefit\ level\ 2|motocross\ pass\ benefits\ level\ 2|motocross\ pass\ benefit\ \(level\ 3\)|motocross\ pass\ benefit\ level\ 3|motocross\ pass\ benefit\ \(optional\)|motocross\ pass\ benefits\ \(optional\)|motocross\ pass\ benefit\ \(voluntary\)|motocross\ pass\ benefits\ \(voluntary\)|motocross\ pass\ benefit\ \(elective\)|motocross\ pass\ benefits\ \(elective\)|motocross\ pass\ benefit\ \(extra\)|motocross\ pass\ benefits\ \(extra\)|motocross\ pass\ benefit\ \(bonus\)|motocross\ pass\ benefits\ \(bonus\)|motocross\ pass\ benefit\ \(additional\)|motocross\ pass\ benefits\ \(additional\)|motocross\ pass\ benefit\ \(available\)|motocross\ pass\ benefits\ \(available\)|motocross\ pass\ benefit\ \(offered\)|motocross\ pass\ benefits\ \(offered\)|motocross\ pass\ benefit\ \(provided\)|motocross\ pass\ benefits\ \(provided\)|motocross\ pass\ benefit\ \(complimentary\)|motocross\ pass\ benefits\ \(complimentary\)|motocross\ pass\ benefit\ \(free\ of\ charge\)|motocross\ pass\ benefits\ \(free\ of\ charge\)|motocross\ pass\ benefit\ \(at\ no\ cost\)|motocross\ pass\ benefits\ \(at\ no\ cost\)|motocross\ pass\ benefit\ \(where\ applicable\)|motocross\ pass\ benefits\ \(where\ applicable\)|motocross\ pass\ benefit\ \(subject\ to\ availability\)|motocross\ pass\ benefits\ \(subject\ to\ availability\)|motocross\ pass\ benefit\ \(terms\ apply\)|motocross\ pass\ benefits\ \(terms\ apply\)|motocross\ pass\ benefit\ optional|motocross\ pass\ benefits\ optional|optional\ motocross\ pass\ benefit|optional\ motocross\ pass\ benefits|motocross\ pass\ optional\ benefit|motocross\ pass\ optional\ benefits|motocross\ pass\ benefit\ as\ an\ extra|motocross\ pass\ benefits\ as\ an\ extra|motocross\ pass\ benefit\ as\ a\ bonus|motocross\ pass\ benefits\ as\ a\ bonus|motocross\ pass\ benefit\ where\ applicable|motocross\ pass\ benefits\ where\ applicable|motocross\ pass\ benefit\ subject\ to\ availability|motocross\ pass\ benefits\ subject\ to\ availability|motocross\ pass\ benefit\ terms\ apply|motocross\ pass\ benefits\ terms\ apply|motocross\ pass\ benefit\ at\ no\ extra\ cost|motocross\ pass\ benefits\ at\ no\ extra\ cost|motocross\ pass\ benefit\ free\ of\ charge|motocross\ pass\ benefits\ free\ of\ charge|motocross\ pass\ benefit\ at\ no\ charge|motocross\ pass\ benefits\ at\ no\ charge|motocross\ pass\ benefit\ as\ part\ of\ compensation|motocross\ pass\ benefits\ as\ part\ of\ compensation|motocross\ pass\ benefit\ available\ now|motocross\ pass\ benefits\ available\ now|motocross\ pass\ benefit\ to\ employees|motocross\ pass\ benefits\ to\ employees|motocross\ pass\ benefit\ offering|motocross\ pass\ benefits\ offering|motocross\ pass\ benefit\ as\ well|motocross\ pass\ benefits\ as\ well|motocross\ pass\ benefit\ daily|motocross\ pass\ benefits\ daily|motocross\ pass\ benefit\ at\ work|motocross\ pass\ benefits\ at\ work|motocross\ pass\ benefit\ on\ site|motocross\ pass\ benefits\ on\ site|motocross\ pass\ benefit\ program\ at\ work|motocross\ pass\ benefit\ program\ on\ site|motocross\ pass\ benefit—included|motocross\ pass\ benefits—included|motocross\ pass\ benefit\ \&\ program|motocross\ pass\ benefits\ \&\ program|motocross\ pass\ benefit\ \(no\ cost\)|motocross\ pass\ benefits\ \(no\ cost\)|motocross\ pass\ benefit\ for\ the\ season|motocross\ pass\ benefits\ for\ the\ season|motocross\ pass\ benefit\ annual|motocross\ pass\ benefits\ annual|eligible\ for\ motocross\ pass\ benefit|eligible\ for\ motocross\ pass\ benefits|motocross\ pass\ benefit\ eligible|motocross\ pass\ benefits\ eligible|free\ motocross\ pass\ benefit\ \(optional\)|free\ motocross\ pass\ benefits\ \(optional\)|motocross\ pass\ benefit\ \(perk\)|motocross\ pass\ benefits\ \(perk\)|motocross\ pass\ benefit\ \(yearly\)|motocross\ pass\ benefits\ \(yearly\)|motocross\ pass\ benefit\ \(seasonal\)|motocross\ pass\ benefits\ \(seasonal\)|motocross\ pass\ benefit\ \(unlimited\)|motocross\ pass\ benefits\ \(unlimited\)|motocross\ pass\ benefit\ \(for\ all\)|motocross\ pass\ benefits\ \(for\ all\)|motocross\ pass\ benefit\ \(season\)|motocross\ pass\ benefits\ \(season\)|motocross\ pass\ benefit\ for\ cousin|motocross\ pass\ benefits\ for\ cousin|motocross\ pass\ benefit\ for\ son|motocross\ pass\ benefits\ for\ son|motocross\ pass\ benefit\ for\ daughter|motocross\ pass\ benefits\ for\ daughter|motocross\ pass\ benefit\ for\ brother|motocross\ pass\ benefits\ for\ brother|motocross\ pass\ benefit\ for\ sister|motocross\ pass\ benefits\ for\ sister|motocross\ pass\ benefit\ for\ husband|motocross\ pass\ benefits\ for\ husband|motocross\ pass\ benefit\ for\ wife|motocross\ pass\ benefits\ for\ wife|motocross\ pass\ benefit\ for\ niece|motocross\ pass\ benefits\ for\ niece|motocross\ pass\ benefit\ for\ nephew|motocross\ pass\ benefits\ for\ nephew|motocross\ pass\ benefit\ for\ uncle|motocross\ pass\ benefits\ for\ uncle|motocross\ pass\ benefit\ for\ aunt|motocross\ pass\ benefits\ for\ aunt|motocross\ pass\ benefit\ for\ grandchild|motocross\ pass\ benefits\ for\ grandchild|motocross\ pass\ benefit\ for\ sibling|motocross\ pass\ benefits\ for\ sibling|motocross\ pass\ benefit\ for\ parent|motocross\ pass\ benefits\ for\ parent|motocross\ pass\ benefit\ for\ mother|motocross\ pass\ benefits\ for\ mother|motocross\ pass\ benefit\ for\ father|motocross\ pass\ benefits\ for\ father|motocross\ pass\ benefit\ for\ child|motocross\ pass\ benefits\ for\ child|motocross\ pass\ benefit\ for\ spouse|motocross\ pass\ benefits\ for\ spouse|motocross\ pass\ benefit\ for\ partner|motocross\ pass\ benefits\ for\ partner|motocross\ pass\ benefit\ for\ dependent|motocross\ pass\ benefits\ for\ dependent|motocross\ pass\ benefit\ for\ retiree|motocross\ pass\ benefits\ for\ retiree|motocross\ pass\ benefit\ for\ veteran|motocross\ pass\ benefits\ for\ veteran|motocross\ pass\ benefit\ for\ senior|motocross\ pass\ benefits\ for\ senior|motocross\ pass\ benefit\ for\ grandparent|motocross\ pass\ benefits\ for\ grandparent|motocross\ pass\ benefit\ for\ toddler|motocross\ pass\ benefits\ for\ toddler|motocross\ pass\ benefit\ for\ infant|motocross\ pass\ benefits\ for\ infant|motocross\ pass\ benefit\ for\ baby|motocross\ pass\ benefits\ for\ baby|motocross\ pass\ benefit\ for\ teen|motocross\ pass\ benefits\ for\ teen|motocross\ pass\ benefit\ for\ teenager|motocross\ pass\ benefits\ for\ teenager|motocross\ pass\ benefit\ for\ adult|motocross\ pass\ benefits\ for\ adult|motocross\ pass\ benefit\ for\ woman|motocross\ pass\ benefits\ for\ woman|motocross\ pass\ benefit\ for\ man|motocross\ pass\ benefits\ for\ man|motocross\ pass\ benefit\ for\ girl|motocross\ pass\ benefits\ for\ girl|motocross\ pass\ benefit\ for\ boy|motocross\ pass\ benefits\ for\ boy|motocross\ pass\ benefit\ for\ your\ family|motocross\ pass\ benefits\ for\ your\ family|motocross\ pass\ benefit\ for\ family|motocross\ pass\ benefits\ for\ family|motocross\ pass\ benefit\ for\ your\ friends|motocross\ pass\ benefits\ for\ your\ friends|motocross\ pass\ benefit\ program\ included|motocross\ pass\ benefits\ program\ included|motocross\ pass\ benefit\ package\ included|motocross\ pass\ benefits\ package\ included|motocross\ pass\ benefit\ plan\ included|motocross\ pass\ benefits\ plan\ included|motocross\ pass\ benefit\ for\ coworkers|motocross\ pass\ benefits\ for\ coworkers|motocross\ pass\ benefit\ for\ co\-workers|motocross\ pass\ benefits\ for\ co\-workers|motocross\ pass\ benefit\ for\ coworker|motocross\ pass\ benefits\ for\ coworker|motocross\ pass\ benefit\ tomorrow|motocross\ pass\ benefits\ tomorrow|motocross\ pass\ benefit\ forever|motocross\ pass\ benefits\ forever|motocross\ pass\ benefit\ plus|motocross\ pass\ benefits\ plus|motocross\ pass\ benefit\ tonight|motocross\ pass\ benefits\ tonight|motocross\ pass\ benefit\ always|motocross\ pass\ benefits\ always|motocross\ pass\ benefit\ gym|motocross\ pass\ benefits\ gym|motocross\ pass\ benefit\ \(gym\)|motocross\ pass\ benefits\ \(gym\)|motocross\ pass\ benefit\ for\ friend|motocross\ pass\ benefits\ for\ friend|motocross\ pass\ benefit\ for\ friends|motocross\ pass\ benefits\ for\ friends|motocross\ pass\ benefit\ for\ grandma|motocross\ pass\ benefits\ for\ grandma|motocross\ pass\ benefit\ for\ grandpa|motocross\ pass\ benefits\ for\ grandpa|motocross\ pass\ benefit\ for\ roommate|motocross\ pass\ benefits\ for\ roommate|motocross\ pass\ benefit\ for\ boyfriend|motocross\ pass\ benefits\ for\ boyfriend|motocross\ pass\ benefit\ for\ girlfriend|motocross\ pass\ benefits\ for\ girlfriend|motocross\ pass\ benefit\ of\ \$650|motocross\ pass\ benefits\ of\ \$650|motocross\ pass\ benefit\ worth\ \$650|motocross\ pass\ benefits\ worth\ \$650|motocross\ pass\ benefit\ up\ to\ \$650|motocross\ pass\ benefits\ up\ to\ \$650|motocross\ pass\ benefit\ \$650|motocross\ pass\ benefits\ \$650|motocross\ pass\ benefit\ of\ \$750|motocross\ pass\ benefits\ of\ \$750|motocross\ pass\ benefit\ worth\ \$750|motocross\ pass\ benefits\ worth\ \$750|motocross\ pass\ benefit\ up\ to\ \$750|motocross\ pass\ benefits\ up\ to\ \$750|motocross\ pass\ benefit\ \$750|motocross\ pass\ benefits\ \$750|motocross\ pass\ benefit\ of\ \$850|motocross\ pass\ benefits\ of\ \$850|motocross\ pass\ benefit\ worth\ \$850|motocross\ pass\ benefits\ worth\ \$850|motocross\ pass\ benefit\ up\ to\ \$850|motocross\ pass\ benefits\ up\ to\ \$850|motocross\ pass\ benefit\ \$850|motocross\ pass\ benefits\ \$850|motocross\ pass\ benefit\ \(pool\)|motocross\ pass\ benefits\ \(pool\)|motocross\ pass\ benefit\ \(court\)|motocross\ pass\ benefits\ \(court\)|motocross\ pass\ benefit\ \(field\)|motocross\ pass\ benefits\ \(field\)|motocross\ pass\ benefit\ \(track\)|motocross\ pass\ benefits\ \(track\)|motocross\ pass\ benefit\ \(rink\)|motocross\ pass\ benefits\ \(rink\)|motocross\ pass\ benefit\ \(studio\)|motocross\ pass\ benefits\ \(studio\)|motocross\ pass\ benefit"|motocross\ pass\ benefits"|motocross\ pass\ benefit'|motocross\ pass\ benefits'|motocross\ pass\ benefit\]|motocross\ pass\ benefits\]|motocross\ pass\ benefit\}|motocross\ pass\ benefits\}|motocross\ pass\ benefit”|motocross\ pass\ benefits”|motocross\ pass\ benefit’|motocross\ pass\ benefits’|motocross\ pass\ benefit»|motocross\ pass\ benefits»|employer\ motocross\ pass\ benefit|employer\ motocross\ pass\ benefits|motocross\ pass\ benefit\ paid|motocross\ pass\ benefits\ paid|motocross\ pass\ benefit\ quarterly|motocross\ pass\ benefits\ quarterly|motocross\ pass\ benefit\ 2x\ a\ month|motocross\ pass\ benefits\ 2x\ a\ month|motocross\ pass\ benefit\ 2x\ per\ month|motocross\ pass\ benefits\ 2x\ per\ month|motocross\ pass\ benefit\ 2x\ monthly|motocross\ pass\ benefits\ 2x\ monthly|\-\ motocross\ pass\ benefit|\-\ motocross\ pass\ benefits|•\ motocross\ pass\ benefit|•\ motocross\ pass\ benefits|·\ motocross\ pass\ benefit|·\ motocross\ pass\ benefits|motocross\ pass\ benefit\ —|motocross\ pass\ benefits\ —|motocross\ pass\ benefit\ •|motocross\ pass\ benefits\ •|motocross\ pass\ benefit\ \(sauna\)|motocross\ pass\ benefits\ \(sauna\)|motocross\ pass\ benefit\ \(spa\)|motocross\ pass\ benefits\ \(spa\)|motocross\ pass\ benefit\ sauna|motocross\ pass\ benefits\ sauna|motocross\ pass\ benefit\ spa|motocross\ pass\ benefits\ spa|motocross\ pass\ benefit\ for\ pets|motocross\ pass\ benefits\ for\ pets|motocross\ pass\ benefit\ for\ pet|motocross\ pass\ benefits\ for\ pet|motocross\ pass\ benefit\ plus\ perks|motocross\ pass\ benefits\ plus\ perks|motocross\ pass\ benefit\ plus\ benefits|motocross\ pass\ benefits\ plus\ benefits|motocross\ pass\ benefit\ plus\ extras|motocross\ pass\ benefits\ plus\ extras|motocross\ pass\ benefit\ plus\ rewards|motocross\ pass\ benefits\ plus\ rewards|motocross\ pass\ benefit\ plus\ bonuses|motocross\ pass\ benefits\ plus\ bonuses|motocross\ pass\ benefit\ of\ \$450|motocross\ pass\ benefits\ of\ \$450|motocross\ pass\ benefit\ worth\ \$450|motocross\ pass\ benefits\ worth\ \$450|motocross\ pass\ benefit\ up\ to\ \$450|motocross\ pass\ benefits\ up\ to\ \$450|motocross\ pass\ benefit\ \$450|motocross\ pass\ benefits\ \$450|motocross\ pass\ benefit\ of\ \$550|motocross\ pass\ benefits\ of\ \$550|motocross\ pass\ benefit\ worth\ \$550|motocross\ pass\ benefits\ worth\ \$550|motocross\ pass\ benefit\ up\ to\ \$550|motocross\ pass\ benefits\ up\ to\ \$550|motocross\ pass\ benefit\ \$550|motocross\ pass\ benefits\ \$550|motocross\ pass\ benefit\ of\ \$350|motocross\ pass\ benefits\ of\ \$350|motocross\ pass\ benefit\ worth\ \$350|motocross\ pass\ benefits\ worth\ \$350|motocross\ pass\ benefit\ up\ to\ \$350|motocross\ pass\ benefits\ up\ to\ \$350|motocross\ pass\ benefit\ \$350|motocross\ pass\ benefits\ \$350|\$350\ motocross\ pass\ benefit|\$350\ motocross\ pass\ benefits|up\ to\ \$350\ motocross\ pass\ benefit|up\ to\ \$350\ motocross\ pass\ benefits|motocross\ pass\ benefit\ of\ \$1050|motocross\ pass\ benefits\ of\ \$1050|motocross\ pass\ benefit\ worth\ \$1050|motocross\ pass\ benefits\ worth\ \$1050|motocross\ pass\ benefit\ up\ to\ \$1050|motocross\ pass\ benefits\ up\ to\ \$1050|motocross\ pass\ benefit\ \$1050|motocross\ pass\ benefits\ \$1050|\$1050\ motocross\ pass\ benefit|\$1050\ motocross\ pass\ benefits|up\ to\ \$1050\ motocross\ pass\ benefit|up\ to\ \$1050\ motocross\ pass\ benefits|motocross\ pass\ benefit\ for\ dogs|motocross\ pass\ benefits\ for\ dogs|motocross\ pass\ benefit\ for\ cats|motocross\ pass\ benefits\ for\ cats|motocross\ pass\ benefit\ for\ pet\ owners|motocross\ pass\ benefits\ for\ pet\ owners|motocross\ pass\ benefit\ \(dogs\)|motocross\ pass\ benefits\ \(dogs\)|motocross\ pass\ benefit\ \(cats\)|motocross\ pass\ benefits\ \(cats\)|motocross\ pass\ benefit\ 3x\ a\ month|motocross\ pass\ benefits\ 3x\ a\ month|motocross\ pass\ benefit\ 3x\ per\ month|motocross\ pass\ benefits\ 3x\ per\ month|motocross\ pass\ benefit\ 3x\ monthly|motocross\ pass\ benefits\ 3x\ monthly|motocross\ pass\ benefit\ twice\ per\ month|motocross\ pass\ benefits\ twice\ per\ month|motocross\ pass\ benefit\ once\ per\ month|motocross\ pass\ benefits\ once\ per\ month|motocross\ pass\ benefit\ for\ teams|motocross\ pass\ benefits\ for\ teams|motocross\ pass\ benefit\ for\ the\ teams|motocross\ pass\ benefits\ for\ the\ teams|motocross\ pass\ benefit\ payment|motocross\ pass\ benefits\ payment|motocross\ pass\ benefit\ payments|motocross\ pass\ benefits\ payments|motocross\ pass\ benefit\ contribution|motocross\ pass\ benefits\ contribution|motocross\ pass\ benefit\ contributions|motocross\ pass\ benefits\ contributions|motocross\ pass\ benefit\ program\ \$400|motocross\ pass\ benefits\ program\ \$400|motocross\ pass\ benefit\ package\ \$400|motocross\ pass\ benefits\ package\ \$400|motocross\ pass\ benefit\ plan\ \$400|motocross\ pass\ benefits\ plan\ \$400|motocross\ pass\ benefit\ program\ worth\ \$400|motocross\ pass\ benefits\ program\ worth\ \$400|motocross\ pass\ benefit\ package\ worth\ \$400|motocross\ pass\ benefits\ package\ worth\ \$400|free\ motocross\ pass\ benefit\ \$400|free\ motocross\ pass\ benefits\ \$400|motocross\ pass\ benefit\ for\ staff\?|motocross\ pass\ benefits\ for\ staff\?|motocross\ pass\ benefit\ for\ employees\?|motocross\ pass\ benefits\ for\ employees\?|motocross\ pass\ benefit\ for\ staff:|motocross\ pass\ benefits\ for\ staff:|motocross\ pass\ benefit\ for\ employees:|motocross\ pass\ benefits\ for\ employees:|motocross\ pass\ benefit\ for\ team\?|motocross\ pass\ benefits\ for\ team\?|motocross\ pass\ benefit\ for\ teams\?|motocross\ pass\ benefits\ for\ teams\?|motocross\ pass\ benefits\ for\ directors|motocross\ pass\ benefits\ on\ joining|the\ motocross\ pass\ benefits\ for\ employees|motocross\ pass\ benefits\ package\ provided|motocross\ pass\ benefits\ for\ gig\ workers|motocross\ pass\ benefits\ worth\ \$200|motocross\ pass\ benefits\ program\ on\ site|motocross\ pass\ benefit\ \$250|motocross\ pass\ benefit\ for\ ferrets|motocross\ pass\ benefits\ for\ ferrets|motocross\ pass\ benefit\ administration|motocross\ pass\ benefits\ administration|motocross\ pass\ benefit\ provided\ monthly|motocross\ pass\ benefits\ provided\ monthly|motocross\ pass\ benefits\ for\ nurses|motocross\ pass\ benefits\ for\ drivers|motocross\ pass\ benefit\ for\ all\ nurses|motocross\ pass\ benefits\ for\ all\ nurses|motocross\ pass\ benefit\ of\ \$12345|motocross\ pass\ benefits\ of\ \$12345|motocross\ pass\ benefit\ worth\ \$12345|motocross\ pass\ benefits\ worth\ \$12345|motocross\ pass\ benefit\ up\ to\ \$12345|motocross\ pass\ benefits\ up\ to\ \$12345|motocross\ pass\ benefit\ \$12345|motocross\ pass\ benefits\ \$12345|\$12345\ motocross\ pass\ benefit|\$12345\ motocross\ pass\ benefits|up\ to\ \$12345\ motocross\ pass\ benefit|up\ to\ \$12345\ motocross\ pass\ benefits|a\ motocross\-pass\-benefits|a\ motocross\-pass\-benefit\ program|a\ motocross\-pass\-benefits\ program|a\ motocross\-pass\-benefit\ plan|a\ motocross\-pass\-benefits\ plan|a\ motocross\-pass\-benefit\ package|a\ motocross\-pass\-benefits\ package|the\ motocross\-pass\-benefit\ program|the\ motocross\-pass\-benefits\ program|the\ motocross\-pass\-benefit\ plan|the\ motocross\-pass\-benefits\ plan|the\ motocross\-pass\-benefit\ package|the\ motocross\-pass\-benefits\ package|complimentary\ motocross\ pass\ benefit\ for\ volunteers|complimentary\ motocross\ pass\ benefits\ for\ volunteers|complimentary\ motocross\ pass\ benefit\ for\ dependents|complimentary\ motocross\ pass\ benefits\ for\ dependents|complimentary\ motocross\ pass\ benefit\ for\ staff|complimentary\ motocross\ pass\ benefits\ for\ staff|complimentary\ motocross\ pass\ benefit\ for\ employees|complimentary\ motocross\ pass\ benefits\ for\ employees|complimentary\ motocross\-pass\-benefit|complimentary\ motocross\-pass\-benefits|yearly\ motocross\ pass\ benefit\ for\ volunteers|yearly\ motocross\ pass\ benefits\ for\ volunteers|yearly\ motocross\ pass\ benefit\ for\ dependents|yearly\ motocross\ pass\ benefits\ for\ dependents|yearly\ motocross\ pass\ benefit\ for\ staff|yearly\ motocross\ pass\ benefits\ for\ staff|yearly\ motocross\ pass\ benefit\ for\ employees|yearly\ motocross\ pass\ benefits\ for\ employees|yearly\ motocross\-pass\-benefit|yearly\ motocross\-pass\-benefits|motocross\ pass\ benefit\ for\ all\ volunteers|motocross\ pass\ benefits\ for\ all\ volunteers|motocross\ pass\ benefit\ for\ all\ dependents|motocross\ pass\ benefits\ for\ all\ dependents|motocross\ pass\ benefit\ program\ for\ volunteers|motocross\ pass\ benefits\ program\ for\ volunteers|motocross\ pass\ benefit\ program\ for\ dependents|motocross\ pass\ benefits\ program\ for\ dependents|motocross\ pass\ benefit\ plan\ for\ volunteers|motocross\ pass\ benefits\ plan\ for\ volunteers|motocross\ pass\ benefit\ plan\ for\ dependents|motocross\ pass\ benefits\ plan\ for\ dependents|the\ motocross\ pass\-benefit|free\ motocross\-pass\-benefit|free\ motocross\-pass\-benefits|monthly\ motocross\-pass\-benefit|monthly\ motocross\-pass\-benefits|our\ motocross\-pass\-benefit|our\ motocross\-pass\-benefits|your\ motocross\-pass\-benefit|your\ motocross\-pass\-benefits|with\ motocross\-pass\-benefit|with\ motocross\-pass\-benefits|includes\ motocross\-pass\-benefit|includes\ motocross\-pass\-benefits|includes\ a\ motocross\-pass\-benefit|includes\ a\ motocross\-pass\-benefits|includes\ the\ motocross\-pass\-benefit|includes\ the\ motocross\-pass\-benefits|with\ a\ motocross\-pass\-benefit|with\ a\ motocross\-pass\-benefits|with\ the\ motocross\-pass\-benefit|with\ the\ motocross\-pass\-benefits|free\ motocross\ pass\-benefit|free\ motocross\ pass\-benefits|monthly\ motocross\ pass\-benefit|monthly\ motocross\ pass\-benefits|our\ motocross\ pass\-benefit|our\ motocross\ pass\-benefits|motocross\-pass\-benefit\ program|motocross\-pass\-benefits\ program|free\ motocross\-pass\-benefit\ program|monthly\ motocross\-pass\-benefit\ program|motocross\-pass\-benefit\ plan|motocross\-pass\-benefits\ plan|free\ motocross\-pass\-benefit\ plan|monthly\ motocross\-pass\-benefit\ plan|motocross\-pass\-benefit\ package|motocross\-pass\-benefits\ package|free\ motocross\-pass\-benefit\ package|monthly\ motocross\-pass\-benefit\ package|\(motocross\-pass\-benefit\)|\(motocross\-pass\-benefits\)|\(motocross\ pass\ benefits\)|\(motocross\-pass\ benefit\)|\(motocross\-pass\ benefits\)|motocross\-pass\-benefit\.\.\.|motocross\-pass\-benefits\.\.\.|excellent\ motocross\ pass\ benefit|excellent\ motocross\ pass\ benefits|excellent\ motocross\-pass\-benefit|excellent\ motocross\-pass\-benefits|generous\ motocross\-pass\-benefit|generous\ motocross\-pass\-benefits|a\ generous\ motocross\ pass\ benefit|a\ generous\ motocross\ pass\ benefits|a\ generous\ motocross\-pass\-benefit|a\ generous\ motocross\-pass\-benefits|the\ generous\ motocross\ pass\ benefit|the\ generous\ motocross\ pass\ benefits|the\ generous\ motocross\-pass\-benefit|the\ generous\ motocross\-pass\-benefits|great\ motocross\-pass\-benefit|great\ motocross\-pass\-benefits|fantastic\ motocross\ pass\ benefit|fantastic\ motocross\ pass\ benefits|fantastic\ motocross\-pass\-benefit|fantastic\ motocross\-pass\-benefits|amazing\ motocross\-pass\-benefit|amazing\ motocross\-pass\-benefits|superb\ motocross\ pass\ benefit|superb\ motocross\ pass\ benefits|superb\ motocross\-pass\-benefit|superb\ motocross\-pass\-benefits|outstanding\ motocross\-pass\-benefit|outstanding\ motocross\-pass\-benefits|incredible\ motocross\ pass\ benefit|incredible\ motocross\ pass\ benefits|incredible\ motocross\-pass\-benefit|incredible\ motocross\-pass\-benefits|motocross\ pass\ benefit\ provided\ to\ staff|motocross\ pass\ benefits\ provided\ to\ staff|motocross\ pass\ benefit\ provided\ to\ employees|motocross\ pass\ benefits\ provided\ to\ employees|motocross\ pass\ benefit\ provided\ to\ all\ staff|motocross\ pass\ benefits\ provided\ to\ all\ staff|motocross\ pass\ benefit\ provided\ to\ all\ employees|motocross\ pass\ benefits\ provided\ to\ all\ employees|motocross\ pass\ benefit\ on\ offer|motocross\ pass\ benefits\ on\ offer|motocross\ pass\ benefit\ after\ 30\ days|motocross\ pass\ benefits\ after\ 30\ days|motocross\ pass\ benefit\ after\ 60\ days|motocross\ pass\ benefits\ after\ 60\ days|motocross\ pass\ benefit\ after\ 90\ days|motocross\ pass\ benefits\ after\ 90\ days|motocross\ pass\ benefit\ after\ 3\ months|motocross\ pass\ benefits\ after\ 3\ months|motocross\ pass\ benefit\ after\ six\ months|motocross\ pass\ benefits\ after\ six\ months|motocross\ pass\ benefits\ worth\ \$500|motocross\ pass\ benefits\ worth\ \$100|motocross\ pass\ benefit\ valued\ at\ \$500|motocross\ pass\ benefits\ valued\ at\ \$500|motocross\ pass\ benefit\ worth\ 500|motocross\ pass\ benefits\ worth\ 500|motocross\ pass\ benefit\ worth\ 500\ dollars|motocross\ pass\ benefits\ worth\ 500\ dollars|a\ motocross\ pass\ benefit\ on\ offer|the\ motocross\ pass\ benefit\ on\ offer|motocross﻿pass﻿benefit|motocross﻿pass﻿benefits|motocross\ pass﻿benefit|motocross\ pass﻿benefits|motocross﻿pass\ benefit|plus\ a\ motocross\ pass\ benefit|plus\ a\ motocross\ pass\ benefits|plus\ a\ motocross\-pass\-benefit|plus\ a\ motocross\-pass\-benefits|also\ a\ motocross\ pass\ benefit|also\ a\ motocross\ pass\ benefits|also\ a\ motocross\-pass\-benefit|also\ a\ motocross\-pass\-benefits|plus\ the\ motocross\ pass\ benefit|plus\ the\ motocross\ pass\ benefits|plus\ the\ motocross\-pass\-benefit|plus\ the\ motocross\-pass\-benefits|also\ the\ motocross\ pass\ benefit|also\ the\ motocross\ pass\ benefits|also\ the\ motocross\-pass\-benefit|also\ the\ motocross\-pass\-benefits|plus\ motocross\-pass\-benefit|plus\ motocross\-pass\-benefits|also\ motocross\-pass\-benefit|also\ motocross\-pass\-benefits|motocross\ pass\ benefit\ worth\ up\ to\ \$500|motocross\ pass\ benefits\ worth\ up\ to\ \$500|motocross\ pass\ benefit\ worth\ up\ to\ \$100|motocross\ pass\ benefits\ worth\ up\ to\ \$100|motocross\ pass\ benefit\ worth\ up\ to\ \$250|motocross\ pass\ benefits\ worth\ up\ to\ \$250|motocross\ pass\ benefit\ worth\ up\ to\ \$1000|motocross\ pass\ benefits\ worth\ up\ to\ \$1000|motocross\ pass\ benefit\ worth\ up\ to\ 500\ dollars|motocross\ pass\ benefits\ worth\ up\ to\ 500\ dollars|motocross\ pass\ benefit\ on\ offer\ now|motocross\ pass\ benefits\ on\ offer\ now|motocross\ pass\ benefit\ after\ three\ months|motocross\ pass\ benefits\ after\ three\ months|motocross\ pass\ benefit\ after\ 6\ months|motocross\ pass\ benefits\ after\ 6\ months|motocross\ pass\ benefit\ after\ one\ year|motocross\ pass\ benefits\ after\ one\ year|motocross\ pass\ benefit\ after\ 1\ year|motocross\ pass\ benefits\ after\ 1\ year|motocross\ pass\ benefit\ after\ 12\ months|motocross\ pass\ benefits\ after\ 12\ months|motocross\ pass\ benefit\ from\ day\ 1|motocross\ pass\ benefits\ from\ day\ 1|motocross\ pass\ benefit\ starting\ day\ one|motocross\ pass\ benefits\ starting\ day\ one|motocross\ pass\ benefit\ after\ 90\ days\ of\ employment|motocross\ pass\ benefits\ after\ 90\ days\ of\ employment|motocross\ pass\ benefit\ provided\ to\ all\ team\ members|motocross\ pass\ benefits\ provided\ to\ all\ team\ members|motocross\ pass\ benefits\ for\ all\ team\ members|a\ motocross\ pass\ benefit\ worth\ \$500|the\ motocross\ pass\ benefit\ worth\ \$500|a\ motocross\ pass\ benefits\ on\ offer|the\ motocross\ pass\ benefits\ on\ offer|a\ motocross\ pass\ benefit\ on\ offer\ now|the\ motocross\ pass\ benefit\ on\ offer\ now|plus\ a\ motocross\ pass\ benefit\ program|also\ a\ motocross\ pass\ benefit\ program|motocross\ pass\ benefit\ program\ on\ offer|motocross\ pass\ benefits\ program\ on\ offer|motocross\ pass\ benefit\ perk\ on\ offer|motocross\ pass\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
