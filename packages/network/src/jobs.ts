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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skydiving\ pass\ benefit|skydiving\ pass\ benefit\ program|skydiving\ pass\ provided\ benefit|skydiving\ pass\ allowance\ benefit|skydiving\ pass\ stipend\ benefit|skydiving\ pass\ coverage\ benefit|skydiving\ pass\ perk\ benefit\ program|skydiving\ pass\ access\ benefit\ program|skydiving\ pass\ benefit\ provided|employee\ skydiving\ pass\ benefit|skydiving\ pass\ benefit\ program\ provided|skydiving\ pass\ benefits|skydiving\ pass\ benefit\ included|skydiving\ pass\ benefit\ package|includes\ skydiving\ pass\ benefit|free\ skydiving\ pass\ benefit|skydiving\ pass\ benefit\-program|skydiving\-pass\ benefit\-program|skydiving\ pass\ benefit\ plan|skydiving\ pass\ benefit\ offered|skydiving\ pass\ benefits\ program|skydiving\ pass\-benefit|skydiving\-pass\ benefit|skydiving\-pass\-benefit|skydiving\ pass\-benefit\ program|skydiving\ pass\ benefits\ package|employee\ skydiving\ pass\ benefits|skydiving\ pass\ benefits\ included|skydiving\-pass\ benefits|skydiving\ pass\ benefits\ plan|skydiving\ pass\ benefits\ offered|includes\ skydiving\ pass\ benefits|free\ skydiving\ pass\ benefits|a\ skydiving\ pass\ benefit|the\ skydiving\ pass\ benefit|\(skydiving\ pass\ benefit\)|skydiving\ pass\ benefit\?|skydiving\ pass\ benefit:|skydiving\ pass\ benefits\ program\ provided|skydiving–pass\ benefit|a\ skydiving\ pass\ benefits|the\ skydiving\ pass\ benefits|free\ skydiving\ pass\ benefits\ program|includes\ skydiving\ pass\ benefit\ program|free\ skydiving\ pass\ benefit\ program|skydiving\ pass\ benefit\ available|skydiving\ pass\ benefits\ available|employee\ skydiving\ pass\ benefits\ program|our\ skydiving\ pass\ benefit|with\ skydiving\ pass\ benefit|skydiving\ pass–benefit|skydiving\ pass\ benefit\ for\ employees|skydiving\ pass\ benefits\ for\ employees|skydiving\ pass\ benefit\ for\ all\ employees|skydiving\ pass\ benefit\ for\ staff|skydiving\ pass\ benefits\ for\ staff|skydiving\ pass\ benefit\ for\ all\ staff|skydiving\ pass\ benefits\ for\ all\ staff|skydiving—pass\ benefit|skydiving\ pass—benefit|skydiving—pass\ benefits|skydiving\ pass—benefits|skydiving–pass\ benefits|skydiving\ pass–benefits|skydiving\ pass\-benefits|skydiving\-pass\-benefits|skydiving\ pass\-benefits\ program|skydiving\-pass\ benefits\ program|skydiving\ pass\ benefits\ for\ all\ employees|skydiving\-pass\ benefit\ program|skydiving\-pass\ benefit\ plan|skydiving\-pass\ benefits\ plan|skydiving\ pass\ benefit\ programs|skydiving\ pass\ benefits\ programs|skydiving\ pass\ benefits\-program|skydiving–pass\ benefit\ program|skydiving—pass\ benefit\ program|a\ skydiving\ pass\ benefit\ program|the\ skydiving\ pass\ benefit\ program|a\ skydiving\ pass\ benefits\ program|skydiving–pass–benefit|skydiving–pass–benefits|skydiving—pass—benefit|skydiving\ pass\ benefit\ for\ team|skydiving\ pass\ benefits\ for\ team|skydiving\ pass\ benefit\ for\ the\ team|skydiving\ pass\ benefits\ for\ the\ team|including\ skydiving\ pass\ benefit|including\ skydiving\ pass\ benefits|includes\ a\ skydiving\ pass\ benefit|includes\ the\ skydiving\ pass\ benefit|including\ a\ skydiving\ pass\ benefit|including\ the\ skydiving\ pass\ benefit|your\ skydiving\ pass\ benefit|skydiving\ pass\ benefit\ packages|skydiving\ pass\ benefit\ plans|skydiving\ pass\ benefits\ packages|skydiving\ pass\ benefits\ plans|skydiving\ pass\ benefit\ for\ everyone|skydiving\ pass\ benefits\ for\ everyone|skydiving\ pass\ benefit\ for\ members|skydiving\ pass\ benefit\ for\ workers|skydiving—pass—benefits|skydiving\ pass\ benefit\ for\ team\ members|skydiving\ pass\ benefits\ for\ team\ members|skydiving\ pass\ benefit\ for\ colleagues|skydiving\ pass\ benefits\ for\ colleagues|skydiving\ pass\ benefit\ for\ teammates|skydiving\ pass\ benefits\ for\ teammates|skydiving\ pass\ benefits\ for\ workers|skydiving\ pass\ benefit\ for\ all\ workers|skydiving\ pass\ benefit\ for\ personnel|skydiving\ pass\ benefits\ for\ personnel|skydiving\ pass\ benefits\ for\ all\ workers|skydiving\ pass\ benefit\ for\ all\ teammates|skydiving\ pass\ benefit\ for\ all\ personnel|skydiving\ pass\ benefits\ for\ all\ members|skydiving\ pass\ benefit\ for\ all\ members|skydiving\ pass\ benefit\ program\ for\ employees|skydiving\ pass\ benefits\ program\ for\ employees|skydiving\ pass\ benefit\ plan\ for\ staff|skydiving\ pass\ benefits\ plan\ for\ staff|skydiving\ pass\ benefit\ program\ for\ staff|skydiving\ pass\ benefit\ plan\ for\ employees|skydiving\ pass\ benefits\ program\ for\ staff|skydiving\ pass\ benefits\ plan\ for\ employees|skydiving\ pass\ benefit\ for\ our\ staff|skydiving\ pass\ benefits\ for\ our\ staff|skydiving\ pass\ benefit\ for\ our\ team|skydiving\ pass\ benefits\ for\ our\ team|skydiving\ pass\ benefit\ for\ our\ employees|employee\ skydiving\ pass\ benefit\ program|employee\ skydiving\ pass\ benefit\ plan|employees\ skydiving\ pass\ benefit\ program|staff\ skydiving\ pass\ benefit\ program|monthly\ skydiving\ pass\ benefit|monthly\ skydiving\ pass\ benefits|monthly\ skydiving\ pass\ benefit\ program|monthly\ skydiving\ pass\ benefits\ program|monthly\ skydiving\ pass\ benefit\ plan|monthly\ skydiving\ pass\ benefits\ plan|free\ skydiving\ pass\ benefit\ plan|free\ skydiving\ pass\ benefits\ plan|skydiving\ pass\ benefit\ plan\ provided|skydiving\ pass\ benefits\ plan\ provided|skydiving\ pass\ benefit\ package\ provided|our\ skydiving\ pass\ benefits|skydiving\-pass\ benefit\ for\ staff|skydiving\-pass\ benefits\ for\ staff|skydiving\-pass\ benefit\ for\ employees|skydiving\-pass\ benefit\ for\ team|skydiving\-pass\ benefit\ for\ all\ employees|skydiving\-pass\ benefit\ for\ all\ staff|skydiving\ pass\ benefit\ for\ contractors|skydiving\ pass\ benefits\ for\ contractors|skydiving\ pass\ benefit\ scheme|skydiving\ pass\ benefits\ scheme|a\ skydiving\-pass\-benefit|a\ skydiving\-pass\ benefit|a\ skydiving\ pass\-benefit|the\ skydiving\-pass\-benefit|the\ skydiving\-pass\ benefits|the\ skydiving\ pass\-benefits|the\ skydiving\-pass\-benefits|skydiving\-pass\ benefits\ programs|skydiving\-pass\-benefits\ programs|skydiving\ pass\-benefits\ programs|annual\ skydiving\ pass\ benefit|annual\ skydiving\ pass\ benefits|annual\ skydiving\ pass\ benefit\ program|annual\ skydiving\ pass\ benefit\ plan|skydiving\ pass\ benefit\ for\ interns|skydiving\ pass\ benefits\ for\ interns|skydiving\ pass\ benefit\ program\ for\ interns|generous\ skydiving\ pass\ benefit|generous\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ for\ you|skydiving\ pass\ benefits\ for\ you|with\ a\ skydiving\ pass\ benefit|with\ a\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ program\ for\ team|skydiving\ pass\ benefits\ program\ for\ team|skydiving\ pass\ benefit\ plan\ for\ team|skydiving\ pass\ benefits\ plan\ for\ team|skydiving\ pass\ benefit\ program\ for\ the\ team|skydiving\ pass\ benefit\ plan\ for\ the\ team|skydiving\ pass\ benefit\ program\ for\ our\ team|skydiving\ pass\ benefit\ plan\ for\ our\ team|skydiving\ pass\ benefit\ package\ for\ team|skydiving\ pass\ benefits\ package\ for\ team|skydiving\ pass\ benefit\ programs\ for\ team|skydiving\ pass\ benefit\ plans\ for\ team|skydiving\ pass\ benefit\ for\ new\ hires|skydiving\ pass\ benefits\ for\ new\ hires|skydiving\ pass\ benefit\ program\ for\ new\ hires|quarterly\ skydiving\ pass\ benefit|quarterly\ skydiving\ pass\ benefits|quarterly\ skydiving\ pass\ benefit\ program|quarterly\ skydiving\ pass\ benefit\ plan|skydiving\ passs\ benefit|skydiving\ passs\ benefits|skydiving\ pass\ benefit\ monthly|skydiving\ pass\ benefits\ monthly|wellness\ skydiving\ pass\ benefit|skydiving\ pass\ benefit\.\.\.|skydiving\ pass\ benefit\ program\ for\ all\ employees|skydiving\ pass\ benefit\ plan\ for\ all\ staff|skydiving\ pass\ benefit\ package\ for\ employees|skydiving\ pass\ benefit\ program\ for\ contractors|skydiving\ pass\ benefit\ scheme\ for\ employees|skydiving\ pass\ benefit\ for\ all\ team\ members|skydiving\ pass\ benefit\ available\ for\ employees|skydiving\ pass\ benefit\ included\ for\ staff|skydiving\ pass\ benefit\ stipend|skydiving\ pass\ benefit\ of\ \$100|skydiving\ pass\ benefits\ program\ for\ all\ employees|skydiving\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ skydiving\ pass\ benefit|free\ monthly\ skydiving\ pass\ benefits|monthly\ free\ skydiving\ pass\ benefit|free\ weekly\ skydiving\ pass\ benefit|free\ annual\ skydiving\ pass\ benefit|free\ quarterly\ skydiving\ pass\ benefit|weekly\ skydiving\ pass\ benefit|weekly\ skydiving\ pass\ benefits|daily\ skydiving\ pass\ benefit|daily\ skydiving\ pass\ benefits|generous\ skydiving\ pass\ benefit\ program|generous\ skydiving\ pass\ benefits\ program|generous\ skydiving\ pass\ benefit\ plan|generous\ skydiving\ pass\ benefit\ package|monthly\ skydiving\ pass\ benefit\ package|monthly\ skydiving\ pass\ benefits\ package|annual\ skydiving\ pass\ benefit\ package|quarterly\ skydiving\ pass\ benefit\ package|weekly\ skydiving\ pass\ benefit\ package|monthly\ skydiving\ pass\ stipend\ benefit|skydiving\ pass\ benefit\ entitlement|skydiving\ pass\ benefits\ entitlement|skydiving\ pass\ benefit\ offer|skydiving\ pass\ benefits\ offer|skydiving\ pass\ benefit\ perk|skydiving\ pass\ benefits\ perk|skydiving\ pass\ benefit\ available\ for\ staff|skydiving\ pass\ benefit\ \(included\)|skydiving\ pass\ benefits\ \(included\)|free\ skydiving\ pass\ benefit\ for\ staff|free\ skydiving\ pass\ benefits\ for\ staff|free\ skydiving\ pass\ benefit\ for\ employees|free\ skydiving\ pass\ benefits\ for\ employees|free\ skydiving\ pass\ benefit\ for\ team|free\ skydiving\ pass\ benefit\ for\ all\ staff|free\ skydiving\ pass\ benefit\ for\ our\ staff|free\ skydiving\ pass\ benefit\ for\ our\ team|our\ skydiving\ pass\ benefit\ program|our\ skydiving\ pass\ benefits\ program|our\ skydiving\ pass\ benefit\ plan|our\ skydiving\ pass\ benefits\ plan|our\ skydiving\ pass\ benefit\ package|our\ skydiving\ pass\ benefits\ package|your\ skydiving\ pass\ benefit\ program|your\ skydiving\ pass\ benefit\ plan|skydiving\ pass\ benefit\ for\ remote\ staff|skydiving\ pass\ benefits\ for\ remote\ staff|skydiving\ pass\ benefit\ for\ remote\ employees|skydiving\ pass\ benefits\ for\ remote\ employees|skydiving\ pass\ benefit\ for\ remote\ team|skydiving\ pass\ benefit\ for\ remote\ workers|skydiving\ pass\ benefit\ for\ remote\ team\ members|remote\ skydiving\ pass\ benefit|remote\ skydiving\ pass\ benefits|remote\ skydiving\ pass\ benefit\ program|skydiving\ pass\ benefit\ for\ hybrid\ staff|skydiving\ pass\ benefit\ for\ hybrid\ employees|hybrid\ skydiving\ pass\ benefit|skydiving\ pass\ benefit\ for\ on\-site\ staff|staff\ skydiving\ pass\ benefit|staff\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ schemes|skydiving\ pass\ benefits\ schemes|skydiving\ pass\ benefit\ of\ \$50|skydiving\ pass\ benefits\ of\ \$50|skydiving\ pass\ benefit\ of\ \$25|skydiving\ pass\ benefit\ of\ \$200|monthly\ free\ skydiving\ pass\ benefits|free\ monthly\ skydiving\ pass\ benefit\ program|with\ skydiving\ pass\ benefits|with\ the\ skydiving\ pass\ benefit|with\ the\ skydiving\ pass\ benefits|our\ skydiving\ pass\ benefit\ for\ staff|our\ skydiving\ pass\ benefits\ for\ staff|our\ skydiving\ pass\ benefit\ for\ employees|our\ skydiving\ pass\ benefit\ for\ team|your\ skydiving\ pass\ benefit\ for\ staff|skydiving\ pass\ benefits\ provided|skydiving\ pass\ benefit\ provided\ for\ staff|weekly\ skydiving\ pass\ benefit\ program|weekly\ skydiving\ pass\ benefits\ program|weekly\ skydiving\ pass\ benefit\ plan|daily\ skydiving\ pass\ benefit\ program|skydiving\ pass\ benefit\ for\ part\-timers|skydiving\ pass\ benefits\ for\ part\-timers|skydiving\ pass\ benefit\ for\ part\-time\ staff|skydiving\ pass\ benefit\ for\ full\-time\ staff|complimentary\ skydiving\ pass\ benefit|complimentary\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ for\ vendors|skydiving\ pass\ benefits\ for\ vendors|skydiving\ pass\ benefit\ onsite|skydiving\ pass\ benefits\ onsite|skydiving\ pass\ benefit\ on\-site|skydiving\ pass\ benefit\ for\ seasonal\ staff|skydiving\ pass\ benefits\ for\ seasonal\ staff|skydiving\ pass\ benefit\ for\ temporary\ staff|skydiving\ pass\ benefits\ for\ temporary\ staff|skydiving\ pass\ benefit\ for\ contract\ staff|skydiving\ pass\ benefits\ for\ contract\ staff|skydiving\ pass\ benefits\ for\ on\-site\ staff|skydiving\ pass\ benefits\ for\ on\-site\ employees|skydiving\ pass\ benefits\ for\ hybrid\ staff|skydiving\ pass\ benefits\ for\ hybrid\ employees|skydiving\ pass\ benefit\ for\ hybrid\ team|skydiving\ pass\ benefits\ for\ hybrid\ team|skydiving\ pass\ benefits\ for\ remote\ workers|skydiving\ pass\ benefit\ for\ on\-site\ team|skydiving\ pass\ benefits\ for\ on\-site\ team|skydiving\ pass\ benefit\ for\ on\-site\ workers|skydiving\ pass\ benefits\ for\ on\-site\ workers|skydiving\ pass\ benefit\ included\ for\ everyone|skydiving\ pass\ benefits\ included\ for\ everyone|skydiving\ pass\ benefit\ \(free\)|skydiving\ pass\ benefits\ \(free\)|skydiving\ pass\ benefit\ for\ seasonal\ employees|skydiving\ pass\ benefit\ for\ temporary\ employees|seasonal\ skydiving\ pass\ benefit|temporary\ skydiving\ pass\ benefit|skydiving\ pass\ benefit\ for\ seasonal\ workers|skydiving\ pass\ benefits\ for\ seasonal\ workers|skydiving\ pass\ benefit\ for\ contract\ workers|skydiving\ pass\ benefits\ for\ contract\ workers|skydiving\ pass\ benefit\ for\ hybrid\ workers|skydiving\ pass\ benefits\ for\ hybrid\ workers|skydiving\ pass\ benefit\ options|skydiving\ pass\ benefits\ options|skydiving\ pass\ benefit\ option|skydiving\ pass\ benefit\ for\ volunteers|skydiving\ pass\ benefits\ for\ volunteers|skydiving\ pass\ benefits\?|skydiving\ pass\ benefits:|skydiving\ pass\ benefits\.|skydiving\ pass\ benefits!|skydiving\ pass\ benefits\)|skydiving\ pass\ benefit\ included\ for\ all|employees\ skydiving\ pass\ benefit|employees\ skydiving\ pass\ benefits|a\ skydiving\ pass\ benefit\ for\ employees|a\ skydiving\ pass\ benefit\ for\ staff|the\ skydiving\ pass\ benefit\ for\ employees|the\ skydiving\ pass\ benefit\ for\ staff|skydiving\ pass\ benefit\ for\ the\ whole\ team|skydiving\ pass\ benefits\ for\ the\ whole\ team|skydiving\ pass\ benefit\ for\ everybody|skydiving\ pass\ benefits\ for\ everybody|paid\ skydiving\ pass\ benefit|paid\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ reimbursement|skydiving\ pass\ benefits\ reimbursement|skydiving\ pass\ benefit\ for\ new\ staff|skydiving\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ skydiving\ pass\ benefit|includes\ generous\ skydiving\ pass\ benefit|skydiving\ pass\ benefit\ for\ new\ employees|skydiving\ pass\ benefits\ for\ new\ employees|skydiving\ pass\ benefit\ for\ all|skydiving\ pass\ benefits\ for\ all|skydiving\ pass\ benefit\ for\ the\ staff|skydiving\ pass\ benefits\ for\ the\ staff|skydiving\ pass\ benefit\ for\ the\ employees|skydiving\ pass\ benefits\ for\ the\ employees|skydiving\ pass\ benefit\ for\ people|skydiving\ pass\ benefits\ for\ people|skydiving\ pass\ benefit\ for\ the\ office|skydiving\ pass\ benefits\ for\ the\ office|offers\ skydiving\ pass\ benefit|offers\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ at\ no\ cost|skydiving\ pass\ benefits\ at\ no\ cost|skydiving\ pass\ benefit\ annually|skydiving\ pass\ benefits\ annually|skydiving\ pass\ benefit\ yearly|skydiving\ pass\ benefits\ yearly|skydiving\ pass\ benefit\ for\ staff\ members|skydiving\ pass\ benefits\ for\ staff\ members|skydiving\ pass\ benefit\ of\ \$75|skydiving\ pass\ benefit\ of\ \$150|skydiving\ pass\ benefit\ of\ \$1000|yearly\ skydiving\ pass\ benefit|yearly\ skydiving\ pass\ benefits|we\ offer\ a\ skydiving\ pass\ benefit|we\ offer\ skydiving\ pass\ benefit|skydiving\ pass\ benefit\ applies|skydiving\ pass\ benefits\ apply|skydiving\ pass\ benefit\ eligibility|skydiving\ pass\ benefits\ eligibility|skydiving\ pass\ benefit\ for\ freelancers|skydiving\ pass\ benefits\ for\ freelancers|skydiving\ pass\ benefit\ for\ gig\ workers|skydiving\ pass\ benefit\ for\ shift\ workers|skydiving\ pass\ benefit\ for\ night\ staff|skydiving\ pass\ benefit\ for\ weekend\ staff|skydiving\ pass\ benefit\ for\ hourly\ staff|skydiving\ pass\ benefit\ for\ managers|skydiving\ pass\ benefit\ for\ directors|skydiving\ pass\ benefit\ for\ drivers|skydiving\ pass\ benefit\ for\ nurses|skydiving\ pass\ benefit\ for\ trainees|skydiving\ pass\ benefit\ for\ part\-time\ workers|skydiving\ pass\ benefits\ for\ part\-time\ workers|skydiving\ pass\ benefit\ for\ full\-time\ workers|skydiving\ pass\ benefits\ for\ full\-time\ workers|skydiving\ pass\ benefit\ for\ our\ contractors|skydiving\ pass\ benefits\ for\ our\ contractors|skydiving\ pass\ benefit\ of\ \$250|skydiving\ pass\ benefit\ of\ \$300|skydiving\ pass\ benefit\ worth\ \$100|skydiving\ pass\ benefit\ worth\ \$500|skydiving\ pass\ benefit\ up\ to\ \$100|skydiving\ pass\ benefits\ up\ to\ \$100|skydiving\ pass\ benefit\ \(monthly\)|skydiving\ pass\ benefits\ \(monthly\)|skydiving\ pass\ benefit\ \(remote\)|skydiving\ pass\ benefit\ \(for\ employees\)|skydiving\ pass\ benefit\ subsidy|skydiving\ pass\ benefit\ discount|skydiving\ pass\ benefit\ voucher|subsidized\ skydiving\ pass\ benefit|subsidized\ skydiving\ pass\ benefits|company\ skydiving\ pass\ benefit|company\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ –\ program|skydiving\ pass\ benefit\ –\ included|skydiving\ pass\ benefit!!|skydiving\ pass\ benefits!!|skydiving\ pass\ benefit!\?|skydiving\ pass\ benefit\ for\ students|skydiving\ pass\ benefits\ for\ students|skydiving\ pass\ benefit\ for\ learners|skydiving\ pass\ benefits\ for\ learners|skydiving\ pass\ benefit\ for\ pupils|skydiving\ pass\ benefit\ for\ teachers|skydiving\ pass\ benefit\ for\ parents|skydiving\ pass\ benefit\ for\ graduates|skydiving\ pass\ benefit\ for\ alumni|skydiving\ pass\ benefit\ for\ a\ student|student\ skydiving\ pass\ benefit|student\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ credit|skydiving\ pass\ benefits\ credit|skydiving\ pass\ benefit\ credits|skydiving\ pass\ benefit\ worth\ \$250|skydiving\ pass\ benefits\ worth\ \$250|skydiving\ pass\ benefit\ worth\ \$50|skydiving\ pass\ benefit\ worth\ \$200|skydiving\ pass\ benefit\ worth\ \$75|skydiving\ pass\ benefit\ worth\ \$150|skydiving\ pass\ benefit\ of\ \$500|skydiving\ pass\ benefits\ of\ \$500|skydiving\ pass\ benefit\ up\ to\ \$250|skydiving\ pass\ benefits\ up\ to\ \$250|skydiving\ pass\ benefit\ allowance|skydiving\ pass\ benefits\ allowance|skydiving\ pass\ benefit\ cashback|skydiving\ pass\ benefit\ rebate|skydiving\ pass\ benefit\ refund|skydiving\ pass\ benefit\-programs|skydiving\ pass\ benefits\-programs|skydiving\ pass\ benefit\-plans|skydiving\ pass\ benefit\-packages|skydiving\ pass\ benefit–program|skydiving\ pass\ benefit–programs|skydiving\ pass\ benefit–plan|skydiving\ pass\ benefit–plans|skydiving\ pass\ benefit–package|skydiving\ pass\ benefit–packages|skydiving\ pass\ benefits–program|skydiving\ pass\ benefits–programs|skydiving\ pass\ benefit—program|skydiving\ pass\ benefit—programs|skydiving\ pass\ benefit—plan|skydiving\ pass\ benefit—package|skydiving\ pass\ benefit\ \(staff\)|skydiving\ pass\ benefits\ \(staff\)|skydiving\ pass\ benefit\ \(employees\)|skydiving\ pass\ benefit\ \(team\)|skydiving\ pass\ benefit\ \(all\ staff\)|skydiving\ pass\ benefit\ \(everyone\)|skydiving\ pass\ benefit\ \(for\ staff\)|no\ skydiving\ pass\ benefit|no\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ policy|skydiving\ pass\ benefits\ policy|skydiving\ pass\ benefit\ policies|skydiving\ pass\ benefits–plan|skydiving\ pass\ benefits–plans|skydiving\ pass\ benefits–package|skydiving\ pass\ benefits–packages|skydiving\ pass\ benefits—program|skydiving\ pass\ benefits—programs|skydiving\ pass\ benefits—plan|skydiving\ pass\ benefits—plans|skydiving\ pass\ benefits—package|skydiving\ pass\ benefits—packages|skydiving\ pass\ benefit—plans|skydiving\ pass\ benefit—packages|skydiving\ pass\ benefit\-perk|skydiving\ pass\ benefit\-perks|skydiving\ pass\ benefits\-perk|skydiving\ pass\ benefit\-scheme|skydiving\ pass\ benefit\-schemes|skydiving\ pass\ benefit\-option|skydiving\ pass\ benefit\-options|skydiving\ pass\ benefit\-policy|skydiving\ pass\ benefit\-policies|skydiving\ pass\ benefit\-entitlement|skydiving\ pass\ benefit\-reimbursement|skydiving\ pass\ benefit\-stipend|skydiving\ pass\ benefit\-allowance|a\ skydiving\ pass\ benefit\ plan|a\ skydiving\ pass\ benefit\ plans|a\ skydiving\ pass\ benefit\ package|a\ skydiving\ pass\ benefit\ packages|a\ skydiving\ pass\ benefits\ plan|a\ skydiving\ pass\ benefits\ package|a\ skydiving\ pass\ benefit\ perk|a\ skydiving\ pass\ benefit\ scheme|a\ skydiving\ pass\ benefit\ policy|the\ skydiving\ pass\ benefit\ plan|the\ skydiving\ pass\ benefit\ package|the\ skydiving\ pass\ benefits\ plan|the\ skydiving\ pass\ benefits\ package|the\ skydiving\ pass\ benefit\ perk|the\ skydiving\ pass\ benefit\ scheme|skydiving\ pass\ benefit\ today|skydiving\ pass\ benefits\ today|skydiving\ pass\ benefit\ now|skydiving\ pass\ benefits\ now|skydiving\ pass\ benefit\ plan\ today|skydiving\ pass\ benefit\ program\ today|skydiving\ pass\ benefit\ of\ \$400|skydiving\ pass\ benefits\ of\ \$400|skydiving\ pass\ benefit\ worth\ \$400|skydiving\ pass\ benefits\ worth\ \$400|skydiving\ pass\ benefit\ up\ to\ \$400|skydiving\ pass\ benefits\ up\ to\ \$400|skydiving\ pass\ benefit\ of\ \$600|skydiving\ pass\ benefits\ of\ \$600|skydiving\ pass\ benefit\ worth\ \$600|skydiving\ pass\ benefits\ worth\ \$600|skydiving\ pass\ benefit\ up\ to\ \$600|skydiving\ pass\ benefits\ up\ to\ \$600|skydiving\ pass\ benefit\ of\ \$800|skydiving\ pass\ benefits\ of\ \$800|skydiving\ pass\ benefit\ worth\ \$800|skydiving\ pass\ benefits\ worth\ \$800|skydiving\ pass\ benefit\ up\ to\ \$800|skydiving\ pass\ benefits\ up\ to\ \$800|skydiving\ pass\ benefit\ for\ dads|skydiving\ pass\ benefits\ for\ dads|skydiving\ pass\ benefit\ for\ fathers|skydiving\ pass\ benefits\ for\ fathers|skydiving\ pass\ benefits\ for\ parents|skydiving\ pass\ benefit\ for\ crew|skydiving\ pass\ benefits\ for\ crew|skydiving\ pass\ benefit\ for\ aides|skydiving\ pass\ benefits\ for\ aides|skydiving\ pass\ benefit\ for\ temps|skydiving\ pass\ benefits\ for\ temps|skydiving\ pass\ benefit\ for\ helpers|skydiving\ pass\ benefits\ for\ helpers|skydiving\ pass\ benefit\ for\ apprentices|skydiving\ pass\ benefits\ for\ apprentices|skydiving\ pass\ benefit\ for\ applicants|skydiving\ pass\ benefits\ for\ applicants|skydiving\ pass\ benefit\ for\ candidates|skydiving\ pass\ benefits\ for\ candidates|skydiving\ pass\ benefit\ for\ executives|skydiving\ pass\ benefits\ for\ executives|skydiving\ pass\ benefit\ bonus|skydiving\ pass\ benefits\ bonus|skydiving\ pass\ benefit\ grant|skydiving\ pass\ benefits\ grant|skydiving\ pass\ benefit\ points|skydiving\ pass\ benefits\ points|skydiving\ pass\ benefit\ reward|skydiving\ pass\ benefits\ reward|skydiving\ pass\ benefit\ coverage|skydiving\ pass\ benefits\ coverage|skydiving\ pass\ benefit\ fund|skydiving\ pass\ benefits\ fund|skydiving\ pass\ benefit\ support|skydiving\ pass\ benefits\ support|additional\ skydiving\ pass\ benefit|additional\ skydiving\ pass\ benefits|extra\ skydiving\ pass\ benefit|extra\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ \$400|skydiving\ pass\ benefits\ \$400|skydiving\ pass\ benefit\ \$600|skydiving\ pass\ benefits\ \$600|skydiving\ pass\ benefit\ \$800|skydiving\ pass\ benefits\ \$800|skydiving\ pass\ benefit\ \$900|skydiving\ pass\ benefits\ \$900|skydiving\ pass\ benefit\ of\ \$900|skydiving\ pass\ benefits\ of\ \$900|skydiving\ pass\ benefit\ worth\ \$900|skydiving\ pass\ benefits\ worth\ \$900|skydiving\ pass\ benefit\ up\ to\ \$900|skydiving\ pass\ benefits\ up\ to\ \$900|skydiving\ pass\ benefit\ for\ moms|skydiving\ pass\ benefits\ for\ moms|skydiving\ pass\ benefit\ for\ mothers|skydiving\ pass\ benefits\ for\ mothers|skydiving\ pass\ benefit\ for\ kids|skydiving\ pass\ benefits\ for\ kids|skydiving\ pass\ benefit\ for\ children|skydiving\ pass\ benefits\ for\ children|skydiving\ pass\ benefit\ for\ seniors|skydiving\ pass\ benefits\ for\ seniors|skydiving\ pass\ benefit\ for\ retirees|skydiving\ pass\ benefits\ for\ retirees|skydiving\ pass\ benefit\ for\ veterans|skydiving\ pass\ benefits\ for\ veterans|skydiving\ pass\ benefit\ for\ spouses|skydiving\ pass\ benefits\ for\ spouses|skydiving\ pass\ benefit\ for\ partners|skydiving\ pass\ benefits\ for\ partners|skydiving\ pass\ benefit\ for\ families|skydiving\ pass\ benefits\ for\ families|skydiving\ pass\ benefit\ for\ dependents|skydiving\ pass\ benefits\ for\ dependents|skydiving\ pass\ benefit\ card|skydiving\ pass\ benefits\ card|skydiving\ pass\ benefit\ pass|skydiving\ pass\ benefits\ pass|skydiving\ pass\ benefit\ access|skydiving\ pass\ benefits\ access|skydiving\ pass\ benefit\ entry|skydiving\ pass\ benefits\ entry|skydiving\ pass\ benefit\ \$1000|skydiving\ pass\ benefits\ \$1000|skydiving\ pass\ benefit\ worth\ \$1000|skydiving\ pass\ benefits\ worth\ \$1000|skydiving\ pass\ benefit\ up\ to\ \$1000|skydiving\ pass\ benefits\ up\ to\ \$1000|skydiving\ pass\ benefit\ \$125|skydiving\ pass\ benefits\ \$125|skydiving\ pass\ benefit\ \$175|skydiving\ pass\ benefits\ \$175|skydiving\ pass\ benefit\ for\ grandparents|skydiving\ pass\ benefits\ for\ grandparents|skydiving\ pass\ benefit\ for\ toddlers|skydiving\ pass\ benefits\ for\ toddlers|skydiving\ pass\ benefit\ for\ infants|skydiving\ pass\ benefits\ for\ infants|skydiving\ pass\ benefit\ for\ babies|skydiving\ pass\ benefits\ for\ babies|skydiving\ pass\ benefit\ for\ teens|skydiving\ pass\ benefits\ for\ teens|skydiving\ pass\ benefit\ for\ teenagers|skydiving\ pass\ benefits\ for\ teenagers|skydiving\ pass\ benefit\ for\ adults|skydiving\ pass\ benefits\ for\ adults|skydiving\ pass\ benefit\ for\ women|skydiving\ pass\ benefits\ for\ women|skydiving\ pass\ benefit\ for\ men|skydiving\ pass\ benefits\ for\ men|skydiving\ pass\ benefit\ for\ girls|skydiving\ pass\ benefits\ for\ girls|skydiving\ pass\ benefit\ for\ boys|skydiving\ pass\ benefits\ for\ boys|skydiving\ pass\ benefit\ ticket|skydiving\ pass\ benefits\ ticket|skydiving\ pass\ benefits\ voucher|skydiving\ pass\ benefit\ membership|skydiving\ pass\ benefits\ membership|skydiving\ pass\ benefit\ subscription|skydiving\ pass\ benefits\ subscription|skydiving\ pass\ benefit\ \$1500|skydiving\ pass\ benefits\ \$1500|skydiving\ pass\ benefit\ worth\ \$1500|skydiving\ pass\ benefits\ worth\ \$1500|skydiving\ pass\ benefit\ up\ to\ \$1500|skydiving\ pass\ benefits\ up\ to\ \$1500|skydiving\ pass\ benefit\ \$225|skydiving\ pass\ benefits\ \$225|skydiving\ pass\ benefit\ \$275|skydiving\ pass\ benefits\ \$275|skydiving\ pass\ benefit\ is\ included|skydiving\ pass\ benefits\ are\ included|skydiving\ pass\ benefit\ is\ provided|skydiving\ pass\ benefits\ are\ provided|skydiving\ pass\ benefit\ \-\ included|skydiving\ pass\ benefits\ \-\ included|skydiving\ pass\ benefit\ \-\ provided|skydiving\ pass\ benefits\ \-\ provided|a\ monthly\ skydiving\ pass\ benefit|a\ monthly\ skydiving\ pass\ benefits|the\ monthly\ skydiving\ pass\ benefit|skydiving\ pass\ benefit\ per\ month|skydiving\ pass\ benefits\ per\ month|skydiving\ pass\ benefit\ per\ year|skydiving\ pass\ benefits\ per\ year|skydiving\ pass\ benefit\ \(worth\ \$100\)|skydiving\ pass\ benefits\ \(worth\ \$100\)|skydiving\ pass\ benefit\ \&\ more|skydiving\ pass\ benefits\ \&\ more|skydiving\ pass\ benefit\ from\ day\ one|skydiving\ pass\ benefits\ from\ day\ one|skydiving\ pass\ benefit\ for\ every\ employee|skydiving\ pass\ benefits\ for\ every\ employee|skydiving\ pass\ benefit\ for\ each\ employee|skydiving\ pass\ benefits\ for\ each\ employee|skydiving\ pass\ benefit\ for\ every\ worker|skydiving\ pass\ benefits\ for\ every\ worker|skydiving\ pass\ benefit\ for\ each\ worker|skydiving\ pass\ benefits\ for\ each\ worker|skydiving\ pass\ benefit\ for\ employee|skydiving\ pass\ benefits\ for\ employee|skydiving\ pass\ benefit\ for\ worker|skydiving\ pass\ benefits\ for\ worker|skydiving\ pass\ benefit\ for\ all\ the\ staff|skydiving\ pass\ benefits\ for\ all\ the\ staff|skydiving\ pass\ benefit\ for\ all\ the\ employees|skydiving\ pass\ benefits\ for\ all\ the\ employees|skydiving\ pass\ benefit\ perks|skydiving\ pass\ benefits\ perks|skydiving\ pass\ benefit\ weekly|skydiving\ pass\ benefits\ weekly|skydiving\ pass\ benefit\ \$700|skydiving\ pass\ benefits\ \$700|skydiving\ pass\ benefit\ \$500|skydiving\ pass\ benefits\ \$500|skydiving\ pass\ benefit\ worth\ \$950|skydiving\ pass\ benefits\ worth\ \$950|skydiving\ pass\ benefit\ worth\ \$700|skydiving\ pass\ benefits\ worth\ \$700|skydiving\ pass\ benefit\ up\ to\ \$700|skydiving\ pass\ benefits\ up\ to\ \$700|skydiving\ pass\ benefit\ for\ sons|skydiving\ pass\ benefits\ for\ sons|skydiving\ pass\ benefit\ for\ daughters|skydiving\ pass\ benefits\ for\ daughters|skydiving\ pass\ benefit\ for\ siblings|skydiving\ pass\ benefits\ for\ siblings|skydiving\ pass\ benefit\ for\ brothers|skydiving\ pass\ benefits\ for\ brothers|skydiving\ pass\ benefit\ for\ sisters|skydiving\ pass\ benefits\ for\ sisters|skydiving\ pass\ benefit\ for\ husbands|skydiving\ pass\ benefits\ for\ husbands|skydiving\ pass\ benefit\ for\ wives|skydiving\ pass\ benefits\ for\ wives|skydiving\ pass\ benefit\ for\ grandchildren|skydiving\ pass\ benefits\ for\ grandchildren|skydiving\ pass\ benefit\ for\ nieces|skydiving\ pass\ benefits\ for\ nieces|skydiving\ pass\ benefit\ for\ nephews|skydiving\ pass\ benefits\ for\ nephews|skydiving\ pass\ benefit\ for\ uncles|skydiving\ pass\ benefits\ for\ uncles|skydiving\ pass\ benefit\ for\ aunts|skydiving\ pass\ benefits\ for\ aunts|skydiving\ pass\ benefit\ for\ cousins|skydiving\ pass\ benefits\ for\ cousins|skydiving\ pass\ benefit\ wallet|skydiving\ pass\ benefits\ wallet|skydiving\ pass\ benefit\ gift|skydiving\ pass\ benefits\ gift|skydiving\ pass\ benefit\ coupon|skydiving\ pass\ benefits\ coupon|skydiving\ pass\ benefit\ deal|skydiving\ pass\ benefits\ deal|skydiving\ pass\ benefit\ credit\ card|skydiving\ pass\ benefits\ credit\ card|skydiving\ pass\ benefit\ gift\ card|skydiving\ pass\ benefits\ gift\ card|skydiving\ pass\ benefit\ \$2000|skydiving\ pass\ benefits\ \$2000|skydiving\ pass\ benefit\ worth\ \$2000|skydiving\ pass\ benefits\ worth\ \$2000|skydiving\ pass\ benefit\ up\ to\ \$2000|skydiving\ pass\ benefits\ up\ to\ \$2000|skydiving\ pass\ benefit\ \$325|skydiving\ pass\ benefits\ \$325|skydiving\ pass\ benefit\ \$375|skydiving\ pass\ benefits\ \$375|skydiving\ pass\ benefit…|skydiving\ pass\ benefits…|skydiving\ pass\ benefit\ …|skydiving\ pass\ benefits\ …|skydiving\ pass\ benefit\-|skydiving\ pass\ benefits\-|skydiving\ pass\ benefit\ \-|skydiving\ pass\ benefits\ \-|skydiving\ pass\ benefit–|skydiving\ pass\ benefits–|skydiving\ pass\ benefit—|skydiving\ pass\ benefits—|skydiving\ pass\ benefit\ wallet\ for\ employees|skydiving\ pass\ benefits\ wallet\ for\ employees|skydiving\ pass\ benefit\ wallet\ for\ staff|skydiving\ pass\ benefits\ wallet\ for\ staff|skydiving\ pass\ benefit\ for\ in\-laws|skydiving\ pass\ benefits\ for\ in\-laws|skydiving\ pass\ benefit\ for\ stepchildren|skydiving\ pass\ benefits\ for\ stepchildren|skydiving\ pass\ benefit\ for\ stepkids|skydiving\ pass\ benefits\ for\ stepkids|skydiving\ pass\ benefit\ for\ foster\ children|skydiving\ pass\ benefits\ for\ foster\ children|skydiving\ pass\ benefit\ for\ adopted\ children|skydiving\ pass\ benefits\ for\ adopted\ children|skydiving\ pass\ benefit\ for\ godchildren|skydiving\ pass\ benefits\ for\ godchildren|skydiving\ pass\ benefit\ for\ grandsons|skydiving\ pass\ benefits\ for\ grandsons|skydiving\ pass\ benefit\ for\ granddaughters|skydiving\ pass\ benefits\ for\ granddaughters|skydiving\ pass\ benefit\ for\ great\-grandchildren|skydiving\ pass\ benefits\ for\ great\-grandchildren|skydiving\ pass\ benefit\ for\ parents\-in\-law|skydiving\ pass\ benefits\ for\ parents\-in\-law|skydiving\ pass\ benefit\ for\ mothers\-in\-law|skydiving\ pass\ benefits\ for\ mothers\-in\-law|skydiving\ pass\ benefit\ for\ fathers\-in\-law|skydiving\ pass\ benefits\ for\ fathers\-in\-law|skydiving\ pass\ benefit\ for\ sisters\-in\-law|skydiving\ pass\ benefits\ for\ sisters\-in\-law|skydiving\ pass\ benefit\ for\ brothers\-in\-law|skydiving\ pass\ benefits\ for\ brothers\-in\-law|skydiving\ pass\ benefit\ check|skydiving\ pass\ benefits\ check|skydiving\ pass\ benefit\ payout|skydiving\ pass\ benefits\ payout|skydiving\ pass\ benefit\ app|skydiving\ pass\ benefits\ app|skydiving\ pass\ benefit\ portal|skydiving\ pass\ benefits\ portal|skydiving\ pass\ benefit\ account|skydiving\ pass\ benefits\ account|skydiving\ pass\ benefit\ balance|skydiving\ pass\ benefits\ balance|skydiving\ pass\ benefit\ \$2500|skydiving\ pass\ benefits\ \$2500|skydiving\ pass\ benefit\ worth\ \$2500|skydiving\ pass\ benefits\ worth\ \$2500|skydiving\ pass\ benefit\ up\ to\ \$2500|skydiving\ pass\ benefits\ up\ to\ \$2500|skydiving\ pass\ benefit\ \$100|skydiving\ pass\ benefits\ \$100|skydiving\ pass\ benefit\ \$425|skydiving\ pass\ benefits\ \$425|skydiving\ pass\ benefit\ \$475|skydiving\ pass\ benefits\ \$475|skydiving\ pass\ benefit\ each\ month|skydiving\ pass\ benefits\ each\ month|skydiving\ pass\ benefit\ every\ month|skydiving\ pass\ benefits\ every\ month|skydiving\ pass\ benefit\ each\ year|skydiving\ pass\ benefits\ each\ year|skydiving\ pass\ benefit\ every\ year|skydiving\ pass\ benefits\ every\ year|skydiving\ pass\ benefit\ each\ week|skydiving\ pass\ benefits\ each\ week|skydiving\ pass\ benefit\ every\ week|skydiving\ pass\ benefits\ every\ week|skydiving\ pass\ benefit\ each\ day|skydiving\ pass\ benefits\ each\ day|skydiving\ pass\ benefit\ every\ day|skydiving\ pass\ benefits\ every\ day|skydiving\ pass\ benefit\ per\ week|skydiving\ pass\ benefits\ per\ week|skydiving\ pass\ benefit\ per\ day|skydiving\ pass\ benefits\ per\ day|skydiving\ pass\ benefit;|skydiving\ pass\ benefits;|skydiving\ pass\ benefit,|skydiving\ pass\ benefits,|skydiving\ pass\ benefit\ check\ for\ employees|skydiving\ pass\ benefits\ check\ for\ employees|skydiving\ pass\ benefit\ account\ for\ staff|skydiving\ pass\ benefits\ account\ for\ staff|free\ skydiving\ pass\ benefits\ for\ all\ staff|free\ skydiving\ pass\ benefit\ for\ all\ employees|free\ skydiving\ pass\ benefits\ for\ all\ employees|free\ skydiving\ pass\ benefits\ for\ team|free\ skydiving\ pass\ benefit\ for\ volunteers|free\ skydiving\ pass\ benefits\ for\ volunteers|free\ skydiving\ pass\ benefit\ for\ workers|free\ skydiving\ pass\ benefits\ for\ workers|free\ skydiving\ pass\ benefit\ for\ everyone|free\ skydiving\ pass\ benefits\ for\ everyone|free\ skydiving\ pass\ benefit\ for\ team\ members|free\ skydiving\ pass\ benefits\ for\ team\ members|free\ skydiving\ pass\ benefit\ for\ colleagues|free\ skydiving\ pass\ benefits\ for\ colleagues|includes\ skydiving\ pass\ benefit\ for\ staff|includes\ skydiving\ pass\ benefits\ for\ staff|includes\ skydiving\ pass\ benefit\ for\ employees|includes\ skydiving\ pass\ benefits\ for\ employees|includes\ skydiving\ pass\ benefit\ for\ all\ staff|includes\ skydiving\ pass\ benefits\ for\ all\ staff|includes\ skydiving\ pass\ benefit\ for\ all\ employees|includes\ skydiving\ pass\ benefits\ for\ all\ employees|includes\ skydiving\ pass\ benefit\ for\ team|includes\ skydiving\ pass\ benefits\ for\ team|includes\ skydiving\ pass\ benefit\ for\ volunteers|includes\ skydiving\ pass\ benefits\ for\ volunteers|includes\ skydiving\ pass\ benefit\ for\ workers|includes\ skydiving\ pass\ benefits\ for\ workers|includes\ skydiving\ pass\ benefit\ for\ everyone|includes\ skydiving\ pass\ benefits\ for\ everyone|includes\ skydiving\ pass\ benefit\ for\ team\ members|includes\ skydiving\ pass\ benefits\ for\ team\ members|includes\ skydiving\ pass\ benefit\ for\ colleagues|includes\ skydiving\ pass\ benefits\ for\ colleagues|with\ skydiving\ pass\ benefit\ for\ staff|with\ skydiving\ pass\ benefits\ for\ staff|with\ skydiving\ pass\ benefit\ for\ employees|with\ skydiving\ pass\ benefits\ for\ employees|with\ skydiving\ pass\ benefit\ for\ all\ staff|with\ skydiving\ pass\ benefits\ for\ all\ staff|with\ skydiving\ pass\ benefit\ for\ all\ employees|with\ skydiving\ pass\ benefits\ for\ all\ employees|with\ skydiving\ pass\ benefit\ for\ team|with\ skydiving\ pass\ benefits\ for\ team|with\ skydiving\ pass\ benefit\ for\ volunteers|with\ skydiving\ pass\ benefits\ for\ volunteers|with\ skydiving\ pass\ benefit\ for\ workers|with\ skydiving\ pass\ benefits\ for\ workers|with\ skydiving\ pass\ benefit\ for\ everyone|with\ skydiving\ pass\ benefits\ for\ everyone|with\ skydiving\ pass\ benefit\ for\ team\ members|with\ skydiving\ pass\ benefits\ for\ team\ members|with\ skydiving\ pass\ benefit\ for\ colleagues|with\ skydiving\ pass\ benefits\ for\ colleagues|our\ skydiving\ pass\ benefits\ for\ employees|our\ skydiving\ pass\ benefit\ for\ all\ staff|our\ skydiving\ pass\ benefits\ for\ all\ staff|our\ skydiving\ pass\ benefit\ for\ all\ employees|our\ skydiving\ pass\ benefits\ for\ all\ employees|our\ skydiving\ pass\ benefits\ for\ team|our\ skydiving\ pass\ benefit\ for\ volunteers|our\ skydiving\ pass\ benefits\ for\ volunteers|our\ skydiving\ pass\ benefit\ for\ workers|our\ skydiving\ pass\ benefits\ for\ workers|our\ skydiving\ pass\ benefit\ for\ everyone|our\ skydiving\ pass\ benefits\ for\ everyone|our\ skydiving\ pass\ benefit\ for\ team\ members|our\ skydiving\ pass\ benefits\ for\ team\ members|our\ skydiving\ pass\ benefit\ for\ colleagues|our\ skydiving\ pass\ benefits\ for\ colleagues|your\ skydiving\ pass\ benefits\ for\ staff|your\ skydiving\ pass\ benefit\ for\ employees|your\ skydiving\ pass\ benefits\ for\ employees|your\ skydiving\ pass\ benefit\ for\ all\ staff|your\ skydiving\ pass\ benefits\ for\ all\ staff|your\ skydiving\ pass\ benefit\ for\ all\ employees|your\ skydiving\ pass\ benefits\ for\ all\ employees|your\ skydiving\ pass\ benefit\ for\ team|your\ skydiving\ pass\ benefits\ for\ team|your\ skydiving\ pass\ benefit\ for\ volunteers|your\ skydiving\ pass\ benefits\ for\ volunteers|your\ skydiving\ pass\ benefit\ for\ workers|your\ skydiving\ pass\ benefits\ for\ workers|your\ skydiving\ pass\ benefit\ for\ everyone|your\ skydiving\ pass\ benefits\ for\ everyone|your\ skydiving\ pass\ benefit\ for\ team\ members|your\ skydiving\ pass\ benefits\ for\ team\ members|your\ skydiving\ pass\ benefit\ for\ colleagues|your\ skydiving\ pass\ benefits\ for\ colleagues|skydiving\ pass\ benefit\ for\ widows|skydiving\ pass\ benefits\ for\ widows|skydiving\ pass\ benefit\ for\ widowers|skydiving\ pass\ benefits\ for\ widowers|skydiving\ pass\ benefit\ for\ orphans|skydiving\ pass\ benefits\ for\ orphans|skydiving\ pass\ benefit\ for\ foster\ parents|skydiving\ pass\ benefits\ for\ foster\ parents|skydiving\ pass\ benefit\ for\ single\ parents|skydiving\ pass\ benefits\ for\ single\ parents|skydiving\ pass\ benefit\ for\ new\ parents|skydiving\ pass\ benefits\ for\ new\ parents|skydiving\ pass\ benefit\ for\ expecting\ mothers|skydiving\ pass\ benefits\ for\ expecting\ mothers|skydiving\ pass\ benefit\ for\ pregnant\ women|skydiving\ pass\ benefits\ for\ pregnant\ women|skydiving\ pass\ benefit\ helpline|skydiving\ pass\ benefits\ helpline|skydiving\ pass\ benefit\ hotline|skydiving\ pass\ benefits\ hotline|skydiving\ pass\ benefit\ center|skydiving\ pass\ benefits\ center|skydiving\ pass\ benefit\ centre|skydiving\ pass\ benefits\ centre|skydiving\ pass\ benefit\ office|skydiving\ pass\ benefits\ office|skydiving\ pass\ benefit\ desk|skydiving\ pass\ benefits\ desk|skydiving\ pass\ benefit\ line|skydiving\ pass\ benefits\ line|skydiving\ pass\ benefit\ \$3000|skydiving\ pass\ benefits\ \$3000|skydiving\ pass\ benefit\ worth\ \$3000|skydiving\ pass\ benefits\ worth\ \$3000|skydiving\ pass\ benefit\ up\ to\ \$3000|skydiving\ pass\ benefits\ up\ to\ \$3000|skydiving\ pass\ benefit\ \$525|skydiving\ pass\ benefits\ \$525|skydiving\ pass\ benefit\ \$575|skydiving\ pass\ benefits\ \$575|skydiving\ pass\ benefit\ twice\ a\ month|skydiving\ pass\ benefits\ twice\ a\ month|skydiving\ pass\ benefit\ twice\ a\ year|skydiving\ pass\ benefits\ twice\ a\ year|skydiving\ pass\ benefit\ once\ a\ month|skydiving\ pass\ benefits\ once\ a\ month|skydiving\ pass\ benefit\ once\ a\ year|skydiving\ pass\ benefits\ once\ a\ year|skydiving\ pass\ benefit\.\.|skydiving\ pass\ benefits\.\.|free\ skydiving\-pass\ benefit|free\ skydiving\-pass\ benefits|includes\ skydiving\-pass\ benefit|includes\ skydiving\-pass\ benefits|with\ skydiving\-pass\ benefit|with\ skydiving\-pass\ benefits|our\ skydiving\-pass\ benefit|our\ skydiving\-pass\ benefits|your\ skydiving\-pass\ benefit|your\ skydiving\-pass\ benefits|a\ skydiving\-pass\ benefits|the\ skydiving\-pass\ benefit|monthly\ skydiving\-pass\ benefit|monthly\ skydiving\-pass\ benefits|annual\ skydiving\-pass\ benefit|annual\ skydiving\-pass\ benefits|generous\ skydiving\-pass\ benefit|generous\ skydiving\-pass\ benefits|paid\ skydiving\-pass\ benefit|paid\ skydiving\-pass\ benefits|skydiving\-pass\ benefits\ for\ employees|skydiving\-pass\ benefits\ for\ all\ staff|skydiving\-pass\ benefits\ for\ all\ employees|skydiving\-pass\ benefits\ for\ team|skydiving\-pass\ benefit\ for\ volunteers|skydiving\-pass\ benefits\ for\ volunteers|skydiving\-pass\ benefit\ for\ workers|skydiving\-pass\ benefits\ for\ workers|skydiving\-pass\ benefit\ for\ everyone|skydiving\-pass\ benefits\ for\ everyone|skydiving\-pass\ benefit\ for\ team\ members|skydiving\-pass\ benefits\ for\ team\ members|skydiving\-pass\ benefit\ for\ colleagues|skydiving\-pass\ benefits\ for\ colleagues|skydiving\-pass\ benefit\ for\ contractors|skydiving\-pass\ benefits\ for\ contractors|skydiving\-pass\ benefit\ for\ interns|skydiving\-pass\ benefits\ for\ interns|skydiving\-pass\ benefit\ package|skydiving\-pass\ benefits\ package|skydiving\-pass\ benefit\ scheme|skydiving\-pass\ benefits\ scheme|skydiving\-pass\ benefit\ policy|skydiving\-pass\ benefits\ policy|skydiving\-pass\ benefit\ perk|skydiving\-pass\ benefits\ perk|skydiving\-pass\ benefit\ options|skydiving\-pass\ benefits\ options|skydiving\ pass\ benefit\ \$3500|skydiving\ pass\ benefits\ \$3500|skydiving\ pass\ benefit\ worth\ \$3500|skydiving\ pass\ benefits\ worth\ \$3500|skydiving\ pass\ benefit\ up\ to\ \$3500|skydiving\ pass\ benefits\ up\ to\ \$3500|skydiving\ pass\ benefit\ \$625|skydiving\ pass\ benefits\ \$625|skydiving\ pass\ benefit\ \$675|skydiving\ pass\ benefits\ \$675|skydiving\ pass\ benefit\ for\ stepparents|skydiving\ pass\ benefits\ for\ stepparents|skydiving\ pass\ benefit\ for\ stepmothers|skydiving\ pass\ benefits\ for\ stepmothers|skydiving\ pass\ benefit\ for\ stepfathers|skydiving\ pass\ benefits\ for\ stepfathers|skydiving\ pass\ benefit\ for\ godparents|skydiving\ pass\ benefits\ for\ godparents|skydiving\ pass\ benefit\ for\ godmothers|skydiving\ pass\ benefits\ for\ godmothers|skydiving\ pass\ benefit\ for\ godfathers|skydiving\ pass\ benefits\ for\ godfathers|skydiving\ pass\ benefit\ for\ boyfriends|skydiving\ pass\ benefits\ for\ boyfriends|skydiving\ pass\ benefit\ for\ girlfriends|skydiving\ pass\ benefits\ for\ girlfriends|skydiving\ pass\ benefit\ marketplace|skydiving\ pass\ benefits\ marketplace|skydiving\ pass\ benefit\ store|skydiving\ pass\ benefits\ store|skydiving\ pass\ benefit\ shop|skydiving\ pass\ benefits\ shop|skydiving\ pass\ benefit\ catalog|skydiving\ pass\ benefits\ catalog|skydiving\ pass\ benefit\ catalogue|skydiving\ pass\ benefits\ catalogue|skydiving\ pass\ benefit\ directory|skydiving\ pass\ benefits\ directory|skydiving\ pass\ benefit\ guide|skydiving\ pass\ benefits\ guide|skydiving\ pass\ benefit\ handbook|skydiving\ pass\ benefits\ handbook|skydiving\ pass\ benefit\ every\ other\ month|skydiving\ pass\ benefits\ every\ other\ month|skydiving\ pass\ benefit\ every\ other\ year|skydiving\ pass\ benefits\ every\ other\ year|skydiving\ pass\ benefit\ every\ other\ week|skydiving\ pass\ benefits\ every\ other\ week|skydiving\ pass\ benefit\ twice\ weekly|skydiving\ pass\ benefits\ twice\ weekly|skydiving\ pass\ benefit\ twice\ monthly|skydiving\ pass\ benefits\ twice\ monthly|skydiving\ pass\ benefit\ twice\ yearly|skydiving\ pass\ benefits\ twice\ yearly|skydiving\ pass\ benefit\ once\ weekly|skydiving\ pass\ benefits\ once\ weekly|skydiving\ pass\ benefits\.\.\.|"skydiving\ pass\ benefit"|"skydiving\ pass\ benefits"|'skydiving\ pass\ benefit'|'skydiving\ pass\ benefits'|“skydiving\ pass\ benefit”|“skydiving\ pass\ benefits”|‘skydiving\ pass\ benefit’|‘skydiving\ pass\ benefits’|\[skydiving\ pass\ benefit\]|\[skydiving\ pass\ benefits\]|\{skydiving\ pass\ benefit\}|\{skydiving\ pass\ benefits\}|«skydiving\ pass\ benefit»|«skydiving\ pass\ benefits»|\(skydiving\ pass\ benefit|\(skydiving\ pass\ benefits|\[skydiving\ pass\ benefit|\[skydiving\ pass\ benefits|skydiving​\ pass\ benefit|skydiving​\ pass\ benefits|skydiving\ pass\ bene​fit|skydiving\ pass\ bene​fits|skydiving‌\ pass\ benefit|skydiving‌\ pass\ benefits|skydiving\ pass\ bene‌fit|skydiving\ pass\ bene‌fits|skydiving‍\ pass\ benefit|skydiving‍\ pass\ benefits|skydiving\ pass\ bene‍fit|skydiving\ pass\ bene‍fits|skydiving­\ pass\ benefit|skydiving­\ pass\ benefits|skydiving\ pass\ bene­fit|skydiving\ pass\ bene­fits|skydiving⁠\ pass\ benefit|skydiving⁠\ pass\ benefits|skydiving\ pass\ bene⁠fit|skydiving\ pass\ bene⁠fits|skydiving﻿\ pass\ benefit|skydiving﻿\ pass\ benefits|skydiving\ pass\ bene﻿fit|skydiving\ pass\ bene﻿fits|skydiving\ pass\ benefit\ \&\ perks|skydiving\ pass\ benefits\ \&\ perks|skydiving\ pass\ benefit\ \+\ perks|skydiving\ pass\ benefits\ \+\ perks|skydiving\ pass\ benefit\ \&\ benefits|skydiving\ pass\ benefits\ \&\ benefits|skydiving\ pass\ benefit\ \+\ benefits|skydiving\ pass\ benefits\ \+\ benefits|skydiving\ pass\ benefit\ \&\ extras|skydiving\ pass\ benefits\ \&\ extras|skydiving\ pass\ benefit\ \+\ extras|skydiving\ pass\ benefits\ \+\ extras|plus\ skydiving\ pass\ benefit|plus\ skydiving\ pass\ benefits|plus\ skydiving\ pass\ benefit\ program|plus\ skydiving\ pass\ benefits\ program|also\ skydiving\ pass\ benefit|also\ skydiving\ pass\ benefits|also\ skydiving\ pass\ benefit\ program|also\ skydiving\ pass\ benefits\ program|our\ skydiving\ pass\ benefit\ scheme|our\ skydiving\ pass\ benefits\ scheme|our\ skydiving\ pass\ benefit\ perk|our\ skydiving\ pass\ benefits\ perk|your\ skydiving\ pass\ benefits\ program|your\ skydiving\ pass\ benefits\ plan|your\ skydiving\ pass\ benefit\ package|your\ skydiving\ pass\ benefits\ package|your\ skydiving\ pass\ benefit\ scheme|your\ skydiving\ pass\ benefits\ scheme|your\ skydiving\ pass\ benefit\ perk|your\ skydiving\ pass\ benefits\ perk|the\ skydiving\ pass\ benefits\ program|the\ skydiving\ pass\ benefits\ scheme|the\ skydiving\ pass\ benefits\ perk|a\ skydiving\ pass\ benefits\ scheme|a\ skydiving\ pass\ benefits\ perk|free\ skydiving\ pass\ benefit\ package|free\ skydiving\ pass\ benefits\ package|free\ skydiving\ pass\ benefit\ scheme|free\ skydiving\ pass\ benefits\ scheme|free\ skydiving\ pass\ benefit\ perk|free\ skydiving\ pass\ benefits\ perk|staff\ skydiving\ pass\ benefits\ program|staff\ skydiving\ pass\ benefit\ plan|staff\ skydiving\ pass\ benefits\ plan|staff\ skydiving\ pass\ benefit\ package|staff\ skydiving\ pass\ benefits\ package|staff\ skydiving\ pass\ benefit\ scheme|staff\ skydiving\ pass\ benefits\ scheme|staff\ skydiving\ pass\ benefit\ perk|staff\ skydiving\ pass\ benefits\ perk|employee\ skydiving\ pass\ benefits\ plan|employee\ skydiving\ pass\ benefit\ package|employee\ skydiving\ pass\ benefits\ package|employee\ skydiving\ pass\ benefit\ scheme|employee\ skydiving\ pass\ benefits\ scheme|employee\ skydiving\ pass\ benefit\ perk|employee\ skydiving\ pass\ benefits\ perk|monthly\ skydiving\ pass\ benefit\ scheme|monthly\ skydiving\ pass\ benefits\ scheme|monthly\ skydiving\ pass\ benefit\ perk|monthly\ skydiving\ pass\ benefits\ perk|annual\ skydiving\ pass\ benefits\ program|annual\ skydiving\ pass\ benefits\ plan|annual\ skydiving\ pass\ benefits\ package|annual\ skydiving\ pass\ benefit\ scheme|annual\ skydiving\ pass\ benefits\ scheme|annual\ skydiving\ pass\ benefit\ perk|annual\ skydiving\ pass\ benefits\ perk|generous\ skydiving\ pass\ benefits\ plan|generous\ skydiving\ pass\ benefits\ package|generous\ skydiving\ pass\ benefit\ scheme|generous\ skydiving\ pass\ benefits\ scheme|generous\ skydiving\ pass\ benefit\ perk|generous\ skydiving\ pass\ benefits\ perk|paid\ skydiving\ pass\ benefit\ program|paid\ skydiving\ pass\ benefits\ program|paid\ skydiving\ pass\ benefit\ plan|paid\ skydiving\ pass\ benefits\ plan|paid\ skydiving\ pass\ benefit\ package|paid\ skydiving\ pass\ benefits\ package|paid\ skydiving\ pass\ benefit\ scheme|paid\ skydiving\ pass\ benefits\ scheme|paid\ skydiving\ pass\ benefit\ perk|paid\ skydiving\ pass\ benefits\ perk|includes\ skydiving\ pass\ benefits\ program|includes\ skydiving\ pass\ benefit\ plan|includes\ skydiving\ pass\ benefits\ plan|includes\ skydiving\ pass\ benefit\ package|includes\ skydiving\ pass\ benefits\ package|includes\ skydiving\ pass\ benefit\ scheme|includes\ skydiving\ pass\ benefits\ scheme|includes\ skydiving\ pass\ benefit\ perk|includes\ skydiving\ pass\ benefits\ perk|with\ skydiving\ pass\ benefit\ program|with\ skydiving\ pass\ benefits\ program|with\ skydiving\ pass\ benefit\ plan|with\ skydiving\ pass\ benefits\ plan|with\ skydiving\ pass\ benefit\ package|with\ skydiving\ pass\ benefits\ package|with\ skydiving\ pass\ benefit\ scheme|with\ skydiving\ pass\ benefits\ scheme|with\ skydiving\ pass\ benefit\ perk|with\ skydiving\ pass\ benefits\ perk|skydiving\ pass\ benefit\ for\ fiances|skydiving\ pass\ benefits\ for\ fiances|skydiving\ pass\ benefit\ for\ fiancees|skydiving\ pass\ benefits\ for\ fiancees|skydiving\ pass\ benefit\ for\ roommates|skydiving\ pass\ benefits\ for\ roommates|skydiving\ pass\ benefit\ for\ housemates|skydiving\ pass\ benefits\ for\ housemates|skydiving\ pass\ benefit\ for\ neighbors|skydiving\ pass\ benefits\ for\ neighbors|skydiving\ pass\ benefit\ for\ neighbours|skydiving\ pass\ benefits\ for\ neighbours|skydiving\ pass\ benefit\ for\ guests|skydiving\ pass\ benefits\ for\ guests|skydiving\ pass\ benefit\ for\ visitors|skydiving\ pass\ benefits\ for\ visitors|skydiving\ pass\ benefit\ lounge|skydiving\ pass\ benefits\ lounge|skydiving\ pass\ benefit\ room|skydiving\ pass\ benefits\ room|skydiving\ pass\ benefit\ space|skydiving\ pass\ benefits\ space|skydiving\ pass\ benefit\ area|skydiving\ pass\ benefits\ area|skydiving\ pass\ benefit\ zone|skydiving\ pass\ benefits\ zone|skydiving\ pass\ benefit\ corner|skydiving\ pass\ benefits\ corner|skydiving\ pass\ benefit\ hub|skydiving\ pass\ benefits\ hub|skydiving\ pass\ benefit\ club|skydiving\ pass\ benefits\ club|skydiving\ pass\ benefit\ \$4000|skydiving\ pass\ benefits\ \$4000|skydiving\ pass\ benefit\ worth\ \$4000|skydiving\ pass\ benefits\ worth\ \$4000|skydiving\ pass\ benefit\ up\ to\ \$4000|skydiving\ pass\ benefits\ up\ to\ \$4000|skydiving\ pass\ benefit\ \$725|skydiving\ pass\ benefits\ \$725|skydiving\ pass\ benefit\ \$775|skydiving\ pass\ benefits\ \$775|skydiving\ pass\ benefit\ every\ fortnight|skydiving\ pass\ benefits\ every\ fortnight|skydiving\ pass\ benefit\ fortnightly|skydiving\ pass\ benefits\ fortnightly|skydiving\ pass\ benefit\ biweekly|skydiving\ pass\ benefits\ biweekly|skydiving\ pass\ benefit\ every\ two\ weeks|skydiving\ pass\ benefits\ every\ two\ weeks|skydiving\ pass\ benefit\ every\ two\ months|skydiving\ pass\ benefits\ every\ two\ months|skydiving\ pass\ benefit\~|skydiving\ pass\ benefits\~|skydiving\ pass\ benefit\*|skydiving\ pass\ benefits\*|skydiving\ pass\ benefit\ for\ landlords|skydiving\ pass\ benefits\ for\ landlords|skydiving\ pass\ benefit\ for\ landladies|skydiving\ pass\ benefits\ for\ landladies|skydiving\ pass\ benefit\ for\ tenants|skydiving\ pass\ benefits\ for\ tenants|skydiving\ pass\ benefit\ for\ renters|skydiving\ pass\ benefits\ for\ renters|skydiving\ pass\ benefit\ for\ homeowners|skydiving\ pass\ benefits\ for\ homeowners|skydiving\ pass\ benefit\ for\ residents|skydiving\ pass\ benefits\ for\ residents|skydiving\ pass\ benefit\ for\ occupants|skydiving\ pass\ benefits\ for\ occupants|skydiving\ pass\ benefit\ for\ dwellers|skydiving\ pass\ benefits\ for\ dwellers|skydiving\ pass\ benefit\ for\ lodgers|skydiving\ pass\ benefits\ for\ lodgers|skydiving\ pass\ benefit\ for\ boarders|skydiving\ pass\ benefits\ for\ boarders|skydiving\ pass\ benefit\ arena|skydiving\ pass\ benefits\ arena|skydiving\ pass\ benefit\ stadium|skydiving\ pass\ benefits\ stadium|skydiving\ pass\ benefit\ venue|skydiving\ pass\ benefits\ venue|skydiving\ pass\ benefit\ campus|skydiving\ pass\ benefits\ campus|skydiving\ pass\ benefit\ facility|skydiving\ pass\ benefits\ facility|skydiving\ pass\ benefit\ complex|skydiving\ pass\ benefits\ complex|skydiving\ pass\ benefit\ pavilion|skydiving\ pass\ benefits\ pavilion|skydiving\ pass\ benefit\ terrace|skydiving\ pass\ benefits\ terrace|skydiving\ pass\ benefit\ balcony|skydiving\ pass\ benefits\ balcony|skydiving\ pass\ benefit\ deck|skydiving\ pass\ benefits\ deck|skydiving\ pass\ benefit\ patio|skydiving\ pass\ benefits\ patio|skydiving\ pass\ benefit\ \$4500|skydiving\ pass\ benefits\ \$4500|skydiving\ pass\ benefit\ worth\ \$4500|skydiving\ pass\ benefits\ worth\ \$4500|skydiving\ pass\ benefit\ up\ to\ \$4500|skydiving\ pass\ benefits\ up\ to\ \$4500|skydiving\ pass\ benefit\ \$825|skydiving\ pass\ benefits\ \$825|skydiving\ pass\ benefit\ \$875|skydiving\ pass\ benefits\ \$875|skydiving\ pass\ benefit\ each\ quarter|skydiving\ pass\ benefits\ each\ quarter|skydiving\ pass\ benefit\ per\ quarter|skydiving\ pass\ benefits\ per\ quarter|skydiving\ pass\ benefit\ every\ semester|skydiving\ pass\ benefits\ every\ semester|skydiving\ pass\ benefit\ each\ semester|skydiving\ pass\ benefits\ each\ semester|skydiving\ pass\ benefit\ per\ semester|skydiving\ pass\ benefits\ per\ semester|skydiving\ pass\ benefit\ every\ trimester|skydiving\ pass\ benefits\ every\ trimester|skydiving\ pass\ benefit\^|skydiving\ pass\ benefits\^|skydiving\ pass\ benefit\#|skydiving\ pass\ benefits\#|skydiving\ pass\ benefit@|skydiving\ pass\ benefits@|•skydiving\ pass\ benefit|•skydiving\ pass\ benefits|\*\ skydiving\ pass\ benefit|\*\ skydiving\ pass\ benefits|>\ skydiving\ pass\ benefit|>\ skydiving\ pass\ benefits|—\ skydiving\ pass\ benefit|—\ skydiving\ pass\ benefits|–\ skydiving\ pass\ benefit|–\ skydiving\ pass\ benefits|enjoy\ skydiving\ pass\ benefit|enjoy\ skydiving\ pass\ benefits|enjoy\ skydiving\ pass\ benefit\ program|enjoy\ skydiving\ pass\ benefits\ program|get\ skydiving\ pass\ benefit|get\ skydiving\ pass\ benefits|get\ skydiving\ pass\ benefit\ program|get\ skydiving\ pass\ benefits\ program|receive\ skydiving\ pass\ benefit|receive\ skydiving\ pass\ benefits|receive\ skydiving\ pass\ benefit\ program|receive\ skydiving\ pass\ benefits\ program|offering\ skydiving\ pass\ benefit|offering\ skydiving\ pass\ benefits|offering\ skydiving\ pass\ benefit\ program|offering\ skydiving\ pass\ benefits\ program|providing\ skydiving\ pass\ benefit|providing\ skydiving\ pass\ benefits|providing\ skydiving\ pass\ benefit\ program|providing\ skydiving\ pass\ benefits\ program|featuring\ skydiving\ pass\ benefit|featuring\ skydiving\ pass\ benefits|featuring\ skydiving\ pass\ benefit\ program|featuring\ skydiving\ pass\ benefits\ program|skydiving\ pass\ benefit\ \&\ rewards|skydiving\ pass\ benefits\ \&\ rewards|skydiving\ pass\ benefit\ \+\ rewards|skydiving\ pass\ benefits\ \+\ rewards|skydiving\ pass\ benefit\ \&\ savings|skydiving\ pass\ benefits\ \&\ savings|skydiving\ pass\ benefit\ \+\ savings|skydiving\ pass\ benefits\ \+\ savings|skydiving\ pass\ benefit\ \&\ discounts|skydiving\ pass\ benefits\ \&\ discounts|skydiving\ pass\ benefit\ \+\ discounts|skydiving\ pass\ benefits\ \+\ discounts|‹skydiving\ pass\ benefit›|‹skydiving\ pass\ benefits›|„skydiving\ pass\ benefit“|„skydiving\ pass\ benefits“|〈skydiving\ pass\ benefit〉|〈skydiving\ pass\ benefits〉|​skydiving\ pass\ benefit|​skydiving\ pass\ benefits|skydiving\ pass\ benefit​|skydiving\ pass\ benefits​|⁠skydiving\ pass\ benefit|⁠skydiving\ pass\ benefits|skydiving\ pass\ benefit⁠|skydiving\ pass\ benefits⁠|﻿skydiving\ pass\ benefit|﻿skydiving\ pass\ benefits|skydiving\ pass\ benefit﻿|skydiving\ pass\ benefits﻿|great\ skydiving\ pass\ benefit|great\ skydiving\ pass\ benefits|great\ skydiving\ pass\ benefit\ program|discounted\ skydiving\ pass\ benefit|discounted\ skydiving\ pass\ benefits|discounted\ skydiving\ pass\ benefit\ program|employer\-paid\ skydiving\ pass\ benefit|employer\-paid\ skydiving\ pass\ benefits|employer\-paid\ skydiving\ pass\ benefit\ program|company\-paid\ skydiving\ pass\ benefit|company\-paid\ skydiving\ pass\ benefits|company\-paid\ skydiving\ pass\ benefit\ program|exclusive\ skydiving\ pass\ benefit|exclusive\ skydiving\ pass\ benefits|exclusive\ skydiving\ pass\ benefit\ program|premium\ skydiving\ pass\ benefit|premium\ skydiving\ pass\ benefits|premium\ skydiving\ pass\ benefit\ program|skydiving\ pass\ benefit\ after\ probation|skydiving\ pass\ benefits\ after\ probation|skydiving\ pass\ benefit\ for\ part\-time\ employees|skydiving\ pass\ benefits\ for\ part\-time\ employees|skydiving\ pass\ benefit\ for\ full\-time\ employees|skydiving\ pass\ benefits\ for\ full\-time\ employees|skydiving\ pass\ benefit\?\?|skydiving\ pass\ benefits\?\?|skydiving\ pass\ benefits!\?|skydiving\ pass\ benefit\ for\ customers|skydiving\ pass\ benefits\ for\ customers|skydiving\ pass\ benefit\ for\ clients|skydiving\ pass\ benefits\ for\ clients|skydiving\ pass\ benefits\ for\ members|skydiving\ pass\ benefit\ for\ subscribers|skydiving\ pass\ benefits\ for\ subscribers|skydiving\ pass\ benefit\ for\ patrons|skydiving\ pass\ benefits\ for\ patrons|skydiving\ pass\ benefit\ for\ shoppers|skydiving\ pass\ benefits\ for\ shoppers|skydiving\ pass\ benefit\ for\ buyers|skydiving\ pass\ benefits\ for\ buyers|skydiving\ pass\ benefit\ for\ users|skydiving\ pass\ benefits\ for\ users|skydiving\ pass\ benefit\ studio|skydiving\ pass\ benefits\ studio|skydiving\ pass\ benefit\ gymnasium|skydiving\ pass\ benefits\ gymnasium|skydiving\ pass\ benefit\ courtyard|skydiving\ pass\ benefits\ courtyard|skydiving\ pass\ benefit\ garden|skydiving\ pass\ benefits\ garden|skydiving\ pass\ benefit\ rooftop|skydiving\ pass\ benefits\ rooftop|skydiving\ pass\ benefit\ clubhouse|skydiving\ pass\ benefits\ clubhouse|skydiving\ pass\ benefit\ lodge|skydiving\ pass\ benefits\ lodge|skydiving\ pass\ benefit\ resort|skydiving\ pass\ benefits\ resort|skydiving\ pass\ benefit\ \$5000|skydiving\ pass\ benefits\ \$5000|skydiving\ pass\ benefit\ worth\ \$5000|skydiving\ pass\ benefits\ worth\ \$5000|skydiving\ pass\ benefit\ up\ to\ \$5000|skydiving\ pass\ benefits\ up\ to\ \$5000|skydiving\ pass\ benefit\ \$925|skydiving\ pass\ benefits\ \$925|skydiving\ pass\ benefit\ \$975|skydiving\ pass\ benefits\ \$975|skydiving\ pass\ benefit\ per\ annum|skydiving\ pass\ benefits\ per\ annum|skydiving\ pass\ benefit\ each\ trimester|skydiving\ pass\ benefits\ each\ trimester|skydiving\ pass\ benefit\ per\ trimester|skydiving\ pass\ benefits\ per\ trimester|skydiving\ pass\ benefit\ every\ academic\ year|skydiving\ pass\ benefits\ every\ academic\ year|skydiving\ pass\ benefit\ each\ academic\ year|skydiving\ pass\ benefits\ each\ academic\ year|claim\ skydiving\ pass\ benefit|claim\ skydiving\ pass\ benefits|redeem\ skydiving\ pass\ benefit|redeem\ skydiving\ pass\ benefits|unlock\ skydiving\ pass\ benefit|unlock\ skydiving\ pass\ benefits|access\ skydiving\ pass\ benefit|access\ skydiving\ pass\ benefits|explore\ skydiving\ pass\ benefit|explore\ skydiving\ pass\ benefits|discover\ skydiving\ pass\ benefit|discover\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ \&\ bonuses|skydiving\ pass\ benefits\ \&\ bonuses|skydiving\ pass\ benefit\ \+\ bonuses|skydiving\ pass\ benefits\ \+\ bonuses|skydiving\ pass\ benefit\ \&\ offers|skydiving\ pass\ benefits\ \&\ offers|skydiving\ pass\ benefit\ \+\ offers|skydiving\ pass\ benefits\ \+\ offers|skydiving\ pass\ benefit\ \&\ deals|skydiving\ pass\ benefits\ \&\ deals|skydiving\ pass\ benefit\ \+\ deals|skydiving\ pass\ benefits\ \+\ deals|《skydiving\ pass\ benefit》|《skydiving\ pass\ benefits》|「skydiving\ pass\ benefit」|「skydiving\ pass\ benefits」|【skydiving\ pass\ benefit】|【skydiving\ pass\ benefits】|skydiving\ pass\ benefit%|skydiving\ pass\ benefits%|amazing\ skydiving\ pass\ benefit|amazing\ skydiving\ pass\ benefits|amazing\ skydiving\ pass\ benefit\ program|wonderful\ skydiving\ pass\ benefit|wonderful\ skydiving\ pass\ benefits|wonderful\ skydiving\ pass\ benefit\ program|outstanding\ skydiving\ pass\ benefit|outstanding\ skydiving\ pass\ benefits|outstanding\ skydiving\ pass\ benefit\ program|exceptional\ skydiving\ pass\ benefit|exceptional\ skydiving\ pass\ benefits|exceptional\ skydiving\ pass\ benefit\ program|special\ skydiving\ pass\ benefit|special\ skydiving\ pass\ benefits|special\ skydiving\ pass\ benefit\ program|unique\ skydiving\ pass\ benefit|unique\ skydiving\ pass\ benefits|unique\ skydiving\ pass\ benefit\ program|\$200\ skydiving\ pass\ benefit|\$200\ skydiving\ pass\ benefits|\$500\ skydiving\ pass\ benefit|\$500\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ up\ to\ \$500|skydiving\ pass\ benefits\ up\ to\ \$500|skydiving\ pass\ benefit\ on\ fridays|skydiving\ pass\ benefits\ on\ fridays|skydiving\ pass\ benefit\ on\ weekends|skydiving\ pass\ benefits\ on\ weekends|skydiving\ pass\ benefit\ every\ friday|skydiving\ pass\ benefit\ each\ friday|skydiving\ pass\ benefit\ for\ athletes|skydiving\ pass\ benefits\ for\ athletes|skydiving\ pass\ benefit\ for\ players|skydiving\ pass\ benefits\ for\ players|skydiving\ pass\ benefit\ for\ coaches|skydiving\ pass\ benefits\ for\ coaches|skydiving\ pass\ benefit\ for\ referees|skydiving\ pass\ benefits\ for\ referees|skydiving\ pass\ benefit\ for\ spectators|skydiving\ pass\ benefits\ for\ spectators|skydiving\ pass\ benefit\ for\ fans|skydiving\ pass\ benefits\ for\ fans|skydiving\ pass\ benefit\ for\ supporters|skydiving\ pass\ benefits\ for\ supporters|skydiving\ pass\ benefit\ field|skydiving\ pass\ benefits\ field|skydiving\ pass\ benefit\ court|skydiving\ pass\ benefits\ court|skydiving\ pass\ benefit\ pitch|skydiving\ pass\ benefits\ pitch|skydiving\ pass\ benefit\ rink|skydiving\ pass\ benefits\ rink|skydiving\ pass\ benefit\ pool|skydiving\ pass\ benefits\ pool|skydiving\ pass\ benefit\ track|skydiving\ pass\ benefits\ track|skydiving\ pass\ benefit\ trail|skydiving\ pass\ benefits\ trail|skydiving\ pass\ benefit\ beach|skydiving\ pass\ benefits\ beach|skydiving\ pass\ benefit\ \$5500|skydiving\ pass\ benefits\ \$5500|skydiving\ pass\ benefit\ worth\ \$5500|skydiving\ pass\ benefits\ worth\ \$5500|skydiving\ pass\ benefit\ up\ to\ \$5500|skydiving\ pass\ benefits\ up\ to\ \$5500|skydiving\ pass\ benefit\ \$1025|skydiving\ pass\ benefits\ \$1025|skydiving\ pass\ benefit\ \$1075|skydiving\ pass\ benefits\ \$1075|skydiving\ pass\ benefit\ each\ season|skydiving\ pass\ benefits\ each\ season|skydiving\ pass\ benefit\ per\ season|skydiving\ pass\ benefits\ per\ season|skydiving\ pass\ benefit\ every\ term|skydiving\ pass\ benefits\ every\ term|skydiving\ pass\ benefit\ each\ term|skydiving\ pass\ benefits\ each\ term|skydiving\ pass\ benefit\ per\ term|skydiving\ pass\ benefits\ per\ term|join\ skydiving\ pass\ benefit|join\ skydiving\ pass\ benefits|try\ skydiving\ pass\ benefit|try\ skydiving\ pass\ benefits|book\ skydiving\ pass\ benefit|book\ skydiving\ pass\ benefits|reserve\ skydiving\ pass\ benefit|reserve\ skydiving\ pass\ benefits|schedule\ skydiving\ pass\ benefit|schedule\ skydiving\ pass\ benefits|attend\ skydiving\ pass\ benefit|attend\ skydiving\ pass\ benefits|skydiving\ pass\ benefit\ \&\ prizes|skydiving\ pass\ benefits\ \&\ prizes|skydiving\ pass\ benefit\ \+\ prizes|skydiving\ pass\ benefits\ \+\ prizes|skydiving\ pass\ benefit\ \&\ gifts|skydiving\ pass\ benefits\ \&\ gifts|skydiving\ pass\ benefit\ \+\ gifts|skydiving\ pass\ benefits\ \+\ gifts|skydiving\ pass\ benefit\ \&\ treats|skydiving\ pass\ benefits\ \&\ treats|skydiving\ pass\ benefit\ \+\ treats|skydiving\ pass\ benefits\ \+\ treats|〔skydiving\ pass\ benefit〕|〔skydiving\ pass\ benefits〕|『skydiving\ pass\ benefit』|『skydiving\ pass\ benefits』|skydiving\ pass\ benefit_|skydiving\ pass\ benefits_|skydiving\ pass\ benefit>|skydiving\ pass\ benefits>|our\ weekly\ skydiving\ pass\ benefit|our\ weekly\ skydiving\ pass\ benefits|our\ monthly\ skydiving\ pass\ benefit|our\ monthly\ skydiving\ pass\ benefits|skydiving\ pass\ benefits\ of\ \$75|weekly\ skydiving\ pass\ benefits\ package|skydiving\ pass\ benefit\ for\ casual\ staff|skydiving\ pass\ benefits\ for\ casual\ staff|skydiving\ pass\ benefit\ for\ agency\ staff|skydiving\ pass\ benefits\ for\ agency\ staff|skydiving\ pass\ benefit\ for\ associates|skydiving\ pass\ benefits\ for\ associates|skydiving\ pass\ benefit\ for\ consultants|skydiving\ pass\ benefits\ for\ consultants|skydiving\ pass\ benefit\ for\ bar\ staff|skydiving\ pass\ benefits\ for\ bar\ staff|skydiving\ pass\ benefit\ for\ leadership|skydiving\ pass\ benefits\ for\ leadership|skydiving\ pass\ benefit\ for\ supervisors|skydiving\ pass\ benefits\ for\ supervisors|skydiving\ pass\ benefit\ of\ 200\ dollars|skydiving\ pass\ benefits\ of\ 200\ dollars|skydiving\ pass\ benefit\ for\ employees\ only|skydiving\ pass\ benefits\ for\ employees\ only|skydiving\ pass\ benefit\ up\ to\ \$50|skydiving\ pass\ benefits\ up\ to\ \$50|skydiving\ pass\ benefit\ \$50|skydiving\ pass\ benefits\ \$50|skydiving\ pass\ benefit\ \-\ free|skydiving\ pass\ benefits\ \-\ free|skydiving\ pass\ benefit\ starting\ now|skydiving\ pass\ benefits\ starting\ now|unlimited\ skydiving\ pass\ benefit|unlimited\ skydiving\ pass\ benefits|unlimited\ skydiving\ pass\ benefit\ program|full\ skydiving\ pass\ benefit|full\ skydiving\ pass\ benefits|full\ skydiving\ pass\ benefit\ program|comprehensive\ skydiving\ pass\ benefit|comprehensive\ skydiving\ pass\ benefits|comprehensive\ skydiving\ pass\ benefit\ program|onsite\ skydiving\ pass\ benefit|onsite\ skydiving\ pass\ benefits|onsite\ skydiving\ pass\ benefit\ program|on\-site\ skydiving\ pass\ benefit|on\-site\ skydiving\ pass\ benefits|on\-site\ skydiving\ pass\ benefit\ program|skydiving\ pass\ benefit\ programme|skydiving\ pass\ benefits\ programme|skydiving\ pass\ benefit\ programmes|skydiving\ pass\ benefit\ \(annual\)|skydiving\ pass\ benefits\ \(annual\)|skydiving\ pass\ benefit\ covered|skydiving\ pass\ benefits\ covered|skydiving\ pass\ benefit\ upon\ joining|skydiving\ pass\ benefits\ upon\ joining|skydiving\ pass\ benefit\ on\ joining|skydiving\ pass\ benefit\ when\ you\ join|skydiving\ pass\ benefit\ program:|skydiving\ pass\ benefit\ program\?|skydiving\ pass\ benefits\ program:|\*\*skydiving\ pass\ benefit\ program\*\*|\*skydiving\ pass\ benefit\ program\*|skydiving\ pass\ benefit\ deals|skydiving\ pass\ benefit\ offers|skydiving\ pass\ benefits\ deals|skydiving\ pass\ benefits\ offers|skydiving\ pass\ benefit\ included\?|skydiving\ pass\ benefits\ included\?|skydiving\ passes\ benefit|skydiving\ passes\ benefits|skydiving\ pass\ benefit\ guaranteed|skydiving\ pass\ benefits\ guaranteed|skydiving\ pass\ benefit\ on\ us|skydiving\ pass\ benefits\ on\ us|skydiving\ pass\ benefit\ too|skydiving\ pass\ benefits\ too|skydiving\ pass\ benefit\ in\ pay|skydiving\ pass\ benefits\ in\ pay|skydiving\ pass\ benefit\ \(level\ 2\)|skydiving\ pass\ benefits\ \(level\ 2\)|skydiving\ pass\ benefit\ level\ 2|skydiving\ pass\ benefits\ level\ 2|skydiving\ pass\ benefit\ \(level\ 3\)|skydiving\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
