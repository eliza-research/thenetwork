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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:stickball\ pass\ benefit|stickball\ pass\ benefit\ program|stickball\ pass\ provided\ benefit|stickball\ pass\ allowance\ benefit|stickball\ pass\ stipend\ benefit|stickball\ pass\ coverage\ benefit|stickball\ pass\ perk\ benefit\ program|stickball\ pass\ access\ benefit\ program|stickball\ pass\ benefit\ provided|employee\ stickball\ pass\ benefit|stickball\ pass\ benefit\ program\ provided|stickball\ pass\ benefits|stickball\ pass\ benefit\ included|stickball\ pass\ benefit\ package|includes\ stickball\ pass\ benefit|free\ stickball\ pass\ benefit|stickball\ pass\ benefit\-program|stickball\-pass\ benefit\-program|stickball\ pass\ benefit\ plan|stickball\ pass\ benefit\ offered|stickball\ pass\ benefits\ program|stickball\ pass\-benefit|stickball\-pass\ benefit|stickball\-pass\-benefit|stickball\ pass\-benefit\ program|stickball\ pass\ benefits\ package|employee\ stickball\ pass\ benefits|stickball\ pass\ benefits\ included|stickball\-pass\ benefits|stickball\ pass\ benefits\ plan|stickball\ pass\ benefits\ offered|includes\ stickball\ pass\ benefits|free\ stickball\ pass\ benefits|a\ stickball\ pass\ benefit|the\ stickball\ pass\ benefit|\(stickball\ pass\ benefit\)|stickball\ pass\ benefit\?|stickball\ pass\ benefit:|stickball\ pass\ benefits\ program\ provided|stickball–pass\ benefit|a\ stickball\ pass\ benefits|the\ stickball\ pass\ benefits|free\ stickball\ pass\ benefits\ program|includes\ stickball\ pass\ benefit\ program|free\ stickball\ pass\ benefit\ program|stickball\ pass\ benefit\ available|stickball\ pass\ benefits\ available|employee\ stickball\ pass\ benefits\ program|our\ stickball\ pass\ benefit|with\ stickball\ pass\ benefit|stickball\ pass–benefit|stickball\ pass\ benefit\ for\ employees|stickball\ pass\ benefits\ for\ employees|stickball\ pass\ benefit\ for\ all\ employees|stickball\ pass\ benefit\ for\ staff|stickball\ pass\ benefits\ for\ staff|stickball\ pass\ benefit\ for\ all\ staff|stickball\ pass\ benefits\ for\ all\ staff|stickball—pass\ benefit|stickball\ pass—benefit|stickball—pass\ benefits|stickball\ pass—benefits|stickball–pass\ benefits|stickball\ pass–benefits|stickball\ pass\-benefits|stickball\-pass\-benefits|stickball\ pass\-benefits\ program|stickball\-pass\ benefits\ program|stickball\ pass\ benefits\ for\ all\ employees|stickball\-pass\ benefit\ program|stickball\-pass\ benefit\ plan|stickball\-pass\ benefits\ plan|stickball\ pass\ benefit\ programs|stickball\ pass\ benefits\ programs|stickball\ pass\ benefits\-program|stickball–pass\ benefit\ program|stickball—pass\ benefit\ program|a\ stickball\ pass\ benefit\ program|the\ stickball\ pass\ benefit\ program|a\ stickball\ pass\ benefits\ program|stickball–pass–benefit|stickball–pass–benefits|stickball—pass—benefit|stickball\ pass\ benefit\ for\ team|stickball\ pass\ benefits\ for\ team|stickball\ pass\ benefit\ for\ the\ team|stickball\ pass\ benefits\ for\ the\ team|including\ stickball\ pass\ benefit|including\ stickball\ pass\ benefits|includes\ a\ stickball\ pass\ benefit|includes\ the\ stickball\ pass\ benefit|including\ a\ stickball\ pass\ benefit|including\ the\ stickball\ pass\ benefit|your\ stickball\ pass\ benefit|stickball\ pass\ benefit\ packages|stickball\ pass\ benefit\ plans|stickball\ pass\ benefits\ packages|stickball\ pass\ benefits\ plans|stickball\ pass\ benefit\ for\ everyone|stickball\ pass\ benefits\ for\ everyone|stickball\ pass\ benefit\ for\ members|stickball\ pass\ benefit\ for\ workers|stickball—pass—benefits|stickball\ pass\ benefit\ for\ team\ members|stickball\ pass\ benefits\ for\ team\ members|stickball\ pass\ benefit\ for\ colleagues|stickball\ pass\ benefits\ for\ colleagues|stickball\ pass\ benefit\ for\ teammates|stickball\ pass\ benefits\ for\ teammates|stickball\ pass\ benefits\ for\ workers|stickball\ pass\ benefit\ for\ all\ workers|stickball\ pass\ benefit\ for\ personnel|stickball\ pass\ benefits\ for\ personnel|stickball\ pass\ benefits\ for\ all\ workers|stickball\ pass\ benefit\ for\ all\ teammates|stickball\ pass\ benefit\ for\ all\ personnel|stickball\ pass\ benefits\ for\ all\ members|stickball\ pass\ benefit\ for\ all\ members|stickball\ pass\ benefit\ program\ for\ employees|stickball\ pass\ benefits\ program\ for\ employees|stickball\ pass\ benefit\ plan\ for\ staff|stickball\ pass\ benefits\ plan\ for\ staff|stickball\ pass\ benefit\ program\ for\ staff|stickball\ pass\ benefit\ plan\ for\ employees|stickball\ pass\ benefits\ program\ for\ staff|stickball\ pass\ benefits\ plan\ for\ employees|stickball\ pass\ benefit\ for\ our\ staff|stickball\ pass\ benefits\ for\ our\ staff|stickball\ pass\ benefit\ for\ our\ team|stickball\ pass\ benefits\ for\ our\ team|stickball\ pass\ benefit\ for\ our\ employees|employee\ stickball\ pass\ benefit\ program|employee\ stickball\ pass\ benefit\ plan|employees\ stickball\ pass\ benefit\ program|staff\ stickball\ pass\ benefit\ program|monthly\ stickball\ pass\ benefit|monthly\ stickball\ pass\ benefits|monthly\ stickball\ pass\ benefit\ program|monthly\ stickball\ pass\ benefits\ program|monthly\ stickball\ pass\ benefit\ plan|monthly\ stickball\ pass\ benefits\ plan|free\ stickball\ pass\ benefit\ plan|free\ stickball\ pass\ benefits\ plan|stickball\ pass\ benefit\ plan\ provided|stickball\ pass\ benefits\ plan\ provided|stickball\ pass\ benefit\ package\ provided|our\ stickball\ pass\ benefits|stickball\-pass\ benefit\ for\ staff|stickball\-pass\ benefits\ for\ staff|stickball\-pass\ benefit\ for\ employees|stickball\-pass\ benefit\ for\ team|stickball\-pass\ benefit\ for\ all\ employees|stickball\-pass\ benefit\ for\ all\ staff|stickball\ pass\ benefit\ for\ contractors|stickball\ pass\ benefits\ for\ contractors|stickball\ pass\ benefit\ scheme|stickball\ pass\ benefits\ scheme|a\ stickball\-pass\-benefit|a\ stickball\-pass\ benefit|a\ stickball\ pass\-benefit|the\ stickball\-pass\-benefit|the\ stickball\-pass\ benefits|the\ stickball\ pass\-benefits|the\ stickball\-pass\-benefits|stickball\-pass\ benefits\ programs|stickball\-pass\-benefits\ programs|stickball\ pass\-benefits\ programs|annual\ stickball\ pass\ benefit|annual\ stickball\ pass\ benefits|annual\ stickball\ pass\ benefit\ program|annual\ stickball\ pass\ benefit\ plan|stickball\ pass\ benefit\ for\ interns|stickball\ pass\ benefits\ for\ interns|stickball\ pass\ benefit\ program\ for\ interns|generous\ stickball\ pass\ benefit|generous\ stickball\ pass\ benefits|stickball\ pass\ benefit\ for\ you|stickball\ pass\ benefits\ for\ you|with\ a\ stickball\ pass\ benefit|with\ a\ stickball\ pass\ benefits|stickball\ pass\ benefit\ program\ for\ team|stickball\ pass\ benefits\ program\ for\ team|stickball\ pass\ benefit\ plan\ for\ team|stickball\ pass\ benefits\ plan\ for\ team|stickball\ pass\ benefit\ program\ for\ the\ team|stickball\ pass\ benefit\ plan\ for\ the\ team|stickball\ pass\ benefit\ program\ for\ our\ team|stickball\ pass\ benefit\ plan\ for\ our\ team|stickball\ pass\ benefit\ package\ for\ team|stickball\ pass\ benefits\ package\ for\ team|stickball\ pass\ benefit\ programs\ for\ team|stickball\ pass\ benefit\ plans\ for\ team|stickball\ pass\ benefit\ for\ new\ hires|stickball\ pass\ benefits\ for\ new\ hires|stickball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ stickball\ pass\ benefit|quarterly\ stickball\ pass\ benefits|quarterly\ stickball\ pass\ benefit\ program|quarterly\ stickball\ pass\ benefit\ plan|stickball\ passs\ benefit|stickball\ passs\ benefits|stickball\ pass\ benefit\ monthly|stickball\ pass\ benefits\ monthly|wellness\ stickball\ pass\ benefit|stickball\ pass\ benefit\.\.\.|stickball\ pass\ benefit\ program\ for\ all\ employees|stickball\ pass\ benefit\ plan\ for\ all\ staff|stickball\ pass\ benefit\ package\ for\ employees|stickball\ pass\ benefit\ program\ for\ contractors|stickball\ pass\ benefit\ scheme\ for\ employees|stickball\ pass\ benefit\ for\ all\ team\ members|stickball\ pass\ benefit\ available\ for\ employees|stickball\ pass\ benefit\ included\ for\ staff|stickball\ pass\ benefit\ stipend|stickball\ pass\ benefit\ of\ \$100|stickball\ pass\ benefits\ program\ for\ all\ employees|stickball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ stickball\ pass\ benefit|free\ monthly\ stickball\ pass\ benefits|monthly\ free\ stickball\ pass\ benefit|free\ weekly\ stickball\ pass\ benefit|free\ annual\ stickball\ pass\ benefit|free\ quarterly\ stickball\ pass\ benefit|weekly\ stickball\ pass\ benefit|weekly\ stickball\ pass\ benefits|daily\ stickball\ pass\ benefit|daily\ stickball\ pass\ benefits|generous\ stickball\ pass\ benefit\ program|generous\ stickball\ pass\ benefits\ program|generous\ stickball\ pass\ benefit\ plan|generous\ stickball\ pass\ benefit\ package|monthly\ stickball\ pass\ benefit\ package|monthly\ stickball\ pass\ benefits\ package|annual\ stickball\ pass\ benefit\ package|quarterly\ stickball\ pass\ benefit\ package|weekly\ stickball\ pass\ benefit\ package|monthly\ stickball\ pass\ stipend\ benefit|stickball\ pass\ benefit\ entitlement|stickball\ pass\ benefits\ entitlement|stickball\ pass\ benefit\ offer|stickball\ pass\ benefits\ offer|stickball\ pass\ benefit\ perk|stickball\ pass\ benefits\ perk|stickball\ pass\ benefit\ available\ for\ staff|stickball\ pass\ benefit\ \(included\)|stickball\ pass\ benefits\ \(included\)|free\ stickball\ pass\ benefit\ for\ staff|free\ stickball\ pass\ benefits\ for\ staff|free\ stickball\ pass\ benefit\ for\ employees|free\ stickball\ pass\ benefits\ for\ employees|free\ stickball\ pass\ benefit\ for\ team|free\ stickball\ pass\ benefit\ for\ all\ staff|free\ stickball\ pass\ benefit\ for\ our\ staff|free\ stickball\ pass\ benefit\ for\ our\ team|our\ stickball\ pass\ benefit\ program|our\ stickball\ pass\ benefits\ program|our\ stickball\ pass\ benefit\ plan|our\ stickball\ pass\ benefits\ plan|our\ stickball\ pass\ benefit\ package|our\ stickball\ pass\ benefits\ package|your\ stickball\ pass\ benefit\ program|your\ stickball\ pass\ benefit\ plan|stickball\ pass\ benefit\ for\ remote\ staff|stickball\ pass\ benefits\ for\ remote\ staff|stickball\ pass\ benefit\ for\ remote\ employees|stickball\ pass\ benefits\ for\ remote\ employees|stickball\ pass\ benefit\ for\ remote\ team|stickball\ pass\ benefit\ for\ remote\ workers|stickball\ pass\ benefit\ for\ remote\ team\ members|remote\ stickball\ pass\ benefit|remote\ stickball\ pass\ benefits|remote\ stickball\ pass\ benefit\ program|stickball\ pass\ benefit\ for\ hybrid\ staff|stickball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ stickball\ pass\ benefit|stickball\ pass\ benefit\ for\ on\-site\ staff|staff\ stickball\ pass\ benefit|staff\ stickball\ pass\ benefits|stickball\ pass\ benefit\ schemes|stickball\ pass\ benefits\ schemes|stickball\ pass\ benefit\ of\ \$50|stickball\ pass\ benefits\ of\ \$50|stickball\ pass\ benefit\ of\ \$25|stickball\ pass\ benefit\ of\ \$200|monthly\ free\ stickball\ pass\ benefits|free\ monthly\ stickball\ pass\ benefit\ program|with\ stickball\ pass\ benefits|with\ the\ stickball\ pass\ benefit|with\ the\ stickball\ pass\ benefits|our\ stickball\ pass\ benefit\ for\ staff|our\ stickball\ pass\ benefits\ for\ staff|our\ stickball\ pass\ benefit\ for\ employees|our\ stickball\ pass\ benefit\ for\ team|your\ stickball\ pass\ benefit\ for\ staff|stickball\ pass\ benefits\ provided|stickball\ pass\ benefit\ provided\ for\ staff|weekly\ stickball\ pass\ benefit\ program|weekly\ stickball\ pass\ benefits\ program|weekly\ stickball\ pass\ benefit\ plan|daily\ stickball\ pass\ benefit\ program|stickball\ pass\ benefit\ for\ part\-timers|stickball\ pass\ benefits\ for\ part\-timers|stickball\ pass\ benefit\ for\ part\-time\ staff|stickball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ stickball\ pass\ benefit|complimentary\ stickball\ pass\ benefits|stickball\ pass\ benefit\ for\ vendors|stickball\ pass\ benefits\ for\ vendors|stickball\ pass\ benefit\ onsite|stickball\ pass\ benefits\ onsite|stickball\ pass\ benefit\ on\-site|stickball\ pass\ benefit\ for\ seasonal\ staff|stickball\ pass\ benefits\ for\ seasonal\ staff|stickball\ pass\ benefit\ for\ temporary\ staff|stickball\ pass\ benefits\ for\ temporary\ staff|stickball\ pass\ benefit\ for\ contract\ staff|stickball\ pass\ benefits\ for\ contract\ staff|stickball\ pass\ benefits\ for\ on\-site\ staff|stickball\ pass\ benefits\ for\ on\-site\ employees|stickball\ pass\ benefits\ for\ hybrid\ staff|stickball\ pass\ benefits\ for\ hybrid\ employees|stickball\ pass\ benefit\ for\ hybrid\ team|stickball\ pass\ benefits\ for\ hybrid\ team|stickball\ pass\ benefits\ for\ remote\ workers|stickball\ pass\ benefit\ for\ on\-site\ team|stickball\ pass\ benefits\ for\ on\-site\ team|stickball\ pass\ benefit\ for\ on\-site\ workers|stickball\ pass\ benefits\ for\ on\-site\ workers|stickball\ pass\ benefit\ included\ for\ everyone|stickball\ pass\ benefits\ included\ for\ everyone|stickball\ pass\ benefit\ \(free\)|stickball\ pass\ benefits\ \(free\)|stickball\ pass\ benefit\ for\ seasonal\ employees|stickball\ pass\ benefit\ for\ temporary\ employees|seasonal\ stickball\ pass\ benefit|temporary\ stickball\ pass\ benefit|stickball\ pass\ benefit\ for\ seasonal\ workers|stickball\ pass\ benefits\ for\ seasonal\ workers|stickball\ pass\ benefit\ for\ contract\ workers|stickball\ pass\ benefits\ for\ contract\ workers|stickball\ pass\ benefit\ for\ hybrid\ workers|stickball\ pass\ benefits\ for\ hybrid\ workers|stickball\ pass\ benefit\ options|stickball\ pass\ benefits\ options|stickball\ pass\ benefit\ option|stickball\ pass\ benefit\ for\ volunteers|stickball\ pass\ benefits\ for\ volunteers|stickball\ pass\ benefits\?|stickball\ pass\ benefits:|stickball\ pass\ benefits\.|stickball\ pass\ benefits!|stickball\ pass\ benefits\)|stickball\ pass\ benefit\ included\ for\ all|employees\ stickball\ pass\ benefit|employees\ stickball\ pass\ benefits|a\ stickball\ pass\ benefit\ for\ employees|a\ stickball\ pass\ benefit\ for\ staff|the\ stickball\ pass\ benefit\ for\ employees|the\ stickball\ pass\ benefit\ for\ staff|stickball\ pass\ benefit\ for\ the\ whole\ team|stickball\ pass\ benefits\ for\ the\ whole\ team|stickball\ pass\ benefit\ for\ everybody|stickball\ pass\ benefits\ for\ everybody|paid\ stickball\ pass\ benefit|paid\ stickball\ pass\ benefits|stickball\ pass\ benefit\ reimbursement|stickball\ pass\ benefits\ reimbursement|stickball\ pass\ benefit\ for\ new\ staff|stickball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ stickball\ pass\ benefit|includes\ generous\ stickball\ pass\ benefit|stickball\ pass\ benefit\ for\ new\ employees|stickball\ pass\ benefits\ for\ new\ employees|stickball\ pass\ benefit\ for\ all|stickball\ pass\ benefits\ for\ all|stickball\ pass\ benefit\ for\ the\ staff|stickball\ pass\ benefits\ for\ the\ staff|stickball\ pass\ benefit\ for\ the\ employees|stickball\ pass\ benefits\ for\ the\ employees|stickball\ pass\ benefit\ for\ people|stickball\ pass\ benefits\ for\ people|stickball\ pass\ benefit\ for\ the\ office|stickball\ pass\ benefits\ for\ the\ office|offers\ stickball\ pass\ benefit|offers\ stickball\ pass\ benefits|stickball\ pass\ benefit\ at\ no\ cost|stickball\ pass\ benefits\ at\ no\ cost|stickball\ pass\ benefit\ annually|stickball\ pass\ benefits\ annually|stickball\ pass\ benefit\ yearly|stickball\ pass\ benefits\ yearly|stickball\ pass\ benefit\ for\ staff\ members|stickball\ pass\ benefits\ for\ staff\ members|stickball\ pass\ benefit\ of\ \$75|stickball\ pass\ benefit\ of\ \$150|stickball\ pass\ benefit\ of\ \$1000|yearly\ stickball\ pass\ benefit|yearly\ stickball\ pass\ benefits|we\ offer\ a\ stickball\ pass\ benefit|we\ offer\ stickball\ pass\ benefit|stickball\ pass\ benefit\ applies|stickball\ pass\ benefits\ apply|stickball\ pass\ benefit\ eligibility|stickball\ pass\ benefits\ eligibility|stickball\ pass\ benefit\ for\ freelancers|stickball\ pass\ benefits\ for\ freelancers|stickball\ pass\ benefit\ for\ gig\ workers|stickball\ pass\ benefit\ for\ shift\ workers|stickball\ pass\ benefit\ for\ night\ staff|stickball\ pass\ benefit\ for\ weekend\ staff|stickball\ pass\ benefit\ for\ hourly\ staff|stickball\ pass\ benefit\ for\ managers|stickball\ pass\ benefit\ for\ directors|stickball\ pass\ benefit\ for\ drivers|stickball\ pass\ benefit\ for\ nurses|stickball\ pass\ benefit\ for\ trainees|stickball\ pass\ benefit\ for\ part\-time\ workers|stickball\ pass\ benefits\ for\ part\-time\ workers|stickball\ pass\ benefit\ for\ full\-time\ workers|stickball\ pass\ benefits\ for\ full\-time\ workers|stickball\ pass\ benefit\ for\ our\ contractors|stickball\ pass\ benefits\ for\ our\ contractors|stickball\ pass\ benefit\ of\ \$250|stickball\ pass\ benefit\ of\ \$300|stickball\ pass\ benefit\ worth\ \$100|stickball\ pass\ benefit\ worth\ \$500|stickball\ pass\ benefit\ up\ to\ \$100|stickball\ pass\ benefits\ up\ to\ \$100|stickball\ pass\ benefit\ \(monthly\)|stickball\ pass\ benefits\ \(monthly\)|stickball\ pass\ benefit\ \(remote\)|stickball\ pass\ benefit\ \(for\ employees\)|stickball\ pass\ benefit\ subsidy|stickball\ pass\ benefit\ discount|stickball\ pass\ benefit\ voucher|subsidized\ stickball\ pass\ benefit|subsidized\ stickball\ pass\ benefits|company\ stickball\ pass\ benefit|company\ stickball\ pass\ benefits|stickball\ pass\ benefit\ –\ program|stickball\ pass\ benefit\ –\ included|stickball\ pass\ benefit!!|stickball\ pass\ benefits!!|stickball\ pass\ benefit!\?|stickball\ pass\ benefit\ for\ students|stickball\ pass\ benefits\ for\ students|stickball\ pass\ benefit\ for\ learners|stickball\ pass\ benefits\ for\ learners|stickball\ pass\ benefit\ for\ pupils|stickball\ pass\ benefit\ for\ teachers|stickball\ pass\ benefit\ for\ parents|stickball\ pass\ benefit\ for\ graduates|stickball\ pass\ benefit\ for\ alumni|stickball\ pass\ benefit\ for\ a\ student|student\ stickball\ pass\ benefit|student\ stickball\ pass\ benefits|stickball\ pass\ benefit\ credit|stickball\ pass\ benefits\ credit|stickball\ pass\ benefit\ credits|stickball\ pass\ benefit\ worth\ \$250|stickball\ pass\ benefits\ worth\ \$250|stickball\ pass\ benefit\ worth\ \$50|stickball\ pass\ benefit\ worth\ \$200|stickball\ pass\ benefit\ worth\ \$75|stickball\ pass\ benefit\ worth\ \$150|stickball\ pass\ benefit\ of\ \$500|stickball\ pass\ benefits\ of\ \$500|stickball\ pass\ benefit\ up\ to\ \$250|stickball\ pass\ benefits\ up\ to\ \$250|stickball\ pass\ benefit\ allowance|stickball\ pass\ benefits\ allowance|stickball\ pass\ benefit\ cashback|stickball\ pass\ benefit\ rebate|stickball\ pass\ benefit\ refund|stickball\ pass\ benefit\-programs|stickball\ pass\ benefits\-programs|stickball\ pass\ benefit\-plans|stickball\ pass\ benefit\-packages|stickball\ pass\ benefit–program|stickball\ pass\ benefit–programs|stickball\ pass\ benefit–plan|stickball\ pass\ benefit–plans|stickball\ pass\ benefit–package|stickball\ pass\ benefit–packages|stickball\ pass\ benefits–program|stickball\ pass\ benefits–programs|stickball\ pass\ benefit—program|stickball\ pass\ benefit—programs|stickball\ pass\ benefit—plan|stickball\ pass\ benefit—package|stickball\ pass\ benefit\ \(staff\)|stickball\ pass\ benefits\ \(staff\)|stickball\ pass\ benefit\ \(employees\)|stickball\ pass\ benefit\ \(team\)|stickball\ pass\ benefit\ \(all\ staff\)|stickball\ pass\ benefit\ \(everyone\)|stickball\ pass\ benefit\ \(for\ staff\)|no\ stickball\ pass\ benefit|no\ stickball\ pass\ benefits|stickball\ pass\ benefit\ policy|stickball\ pass\ benefits\ policy|stickball\ pass\ benefit\ policies|stickball\ pass\ benefits–plan|stickball\ pass\ benefits–plans|stickball\ pass\ benefits–package|stickball\ pass\ benefits–packages|stickball\ pass\ benefits—program|stickball\ pass\ benefits—programs|stickball\ pass\ benefits—plan|stickball\ pass\ benefits—plans|stickball\ pass\ benefits—package|stickball\ pass\ benefits—packages|stickball\ pass\ benefit—plans|stickball\ pass\ benefit—packages|stickball\ pass\ benefit\-perk|stickball\ pass\ benefit\-perks|stickball\ pass\ benefits\-perk|stickball\ pass\ benefit\-scheme|stickball\ pass\ benefit\-schemes|stickball\ pass\ benefit\-option|stickball\ pass\ benefit\-options|stickball\ pass\ benefit\-policy|stickball\ pass\ benefit\-policies|stickball\ pass\ benefit\-entitlement|stickball\ pass\ benefit\-reimbursement|stickball\ pass\ benefit\-stipend|stickball\ pass\ benefit\-allowance|a\ stickball\ pass\ benefit\ plan|a\ stickball\ pass\ benefit\ plans|a\ stickball\ pass\ benefit\ package|a\ stickball\ pass\ benefit\ packages|a\ stickball\ pass\ benefits\ plan|a\ stickball\ pass\ benefits\ package|a\ stickball\ pass\ benefit\ perk|a\ stickball\ pass\ benefit\ scheme|a\ stickball\ pass\ benefit\ policy|the\ stickball\ pass\ benefit\ plan|the\ stickball\ pass\ benefit\ package|the\ stickball\ pass\ benefits\ plan|the\ stickball\ pass\ benefits\ package|the\ stickball\ pass\ benefit\ perk|the\ stickball\ pass\ benefit\ scheme|stickball\ pass\ benefit\ today|stickball\ pass\ benefits\ today|stickball\ pass\ benefit\ now|stickball\ pass\ benefits\ now|stickball\ pass\ benefit\ plan\ today|stickball\ pass\ benefit\ program\ today|stickball\ pass\ benefit\ of\ \$400|stickball\ pass\ benefits\ of\ \$400|stickball\ pass\ benefit\ worth\ \$400|stickball\ pass\ benefits\ worth\ \$400|stickball\ pass\ benefit\ up\ to\ \$400|stickball\ pass\ benefits\ up\ to\ \$400|stickball\ pass\ benefit\ of\ \$600|stickball\ pass\ benefits\ of\ \$600|stickball\ pass\ benefit\ worth\ \$600|stickball\ pass\ benefits\ worth\ \$600|stickball\ pass\ benefit\ up\ to\ \$600|stickball\ pass\ benefits\ up\ to\ \$600|stickball\ pass\ benefit\ of\ \$800|stickball\ pass\ benefits\ of\ \$800|stickball\ pass\ benefit\ worth\ \$800|stickball\ pass\ benefits\ worth\ \$800|stickball\ pass\ benefit\ up\ to\ \$800|stickball\ pass\ benefits\ up\ to\ \$800|stickball\ pass\ benefit\ for\ dads|stickball\ pass\ benefits\ for\ dads|stickball\ pass\ benefit\ for\ fathers|stickball\ pass\ benefits\ for\ fathers|stickball\ pass\ benefits\ for\ parents|stickball\ pass\ benefit\ for\ crew|stickball\ pass\ benefits\ for\ crew|stickball\ pass\ benefit\ for\ aides|stickball\ pass\ benefits\ for\ aides|stickball\ pass\ benefit\ for\ temps|stickball\ pass\ benefits\ for\ temps|stickball\ pass\ benefit\ for\ helpers|stickball\ pass\ benefits\ for\ helpers|stickball\ pass\ benefit\ for\ apprentices|stickball\ pass\ benefits\ for\ apprentices|stickball\ pass\ benefit\ for\ applicants|stickball\ pass\ benefits\ for\ applicants|stickball\ pass\ benefit\ for\ candidates|stickball\ pass\ benefits\ for\ candidates|stickball\ pass\ benefit\ for\ executives|stickball\ pass\ benefits\ for\ executives|stickball\ pass\ benefit\ bonus|stickball\ pass\ benefits\ bonus|stickball\ pass\ benefit\ grant|stickball\ pass\ benefits\ grant|stickball\ pass\ benefit\ points|stickball\ pass\ benefits\ points|stickball\ pass\ benefit\ reward|stickball\ pass\ benefits\ reward|stickball\ pass\ benefit\ coverage|stickball\ pass\ benefits\ coverage|stickball\ pass\ benefit\ fund|stickball\ pass\ benefits\ fund|stickball\ pass\ benefit\ support|stickball\ pass\ benefits\ support|additional\ stickball\ pass\ benefit|additional\ stickball\ pass\ benefits|extra\ stickball\ pass\ benefit|extra\ stickball\ pass\ benefits|stickball\ pass\ benefit\ \$400|stickball\ pass\ benefits\ \$400|stickball\ pass\ benefit\ \$600|stickball\ pass\ benefits\ \$600|stickball\ pass\ benefit\ \$800|stickball\ pass\ benefits\ \$800|stickball\ pass\ benefit\ \$900|stickball\ pass\ benefits\ \$900|stickball\ pass\ benefit\ of\ \$900|stickball\ pass\ benefits\ of\ \$900|stickball\ pass\ benefit\ worth\ \$900|stickball\ pass\ benefits\ worth\ \$900|stickball\ pass\ benefit\ up\ to\ \$900|stickball\ pass\ benefits\ up\ to\ \$900|stickball\ pass\ benefit\ for\ moms|stickball\ pass\ benefits\ for\ moms|stickball\ pass\ benefit\ for\ mothers|stickball\ pass\ benefits\ for\ mothers|stickball\ pass\ benefit\ for\ kids|stickball\ pass\ benefits\ for\ kids|stickball\ pass\ benefit\ for\ children|stickball\ pass\ benefits\ for\ children|stickball\ pass\ benefit\ for\ seniors|stickball\ pass\ benefits\ for\ seniors|stickball\ pass\ benefit\ for\ retirees|stickball\ pass\ benefits\ for\ retirees|stickball\ pass\ benefit\ for\ veterans|stickball\ pass\ benefits\ for\ veterans|stickball\ pass\ benefit\ for\ spouses|stickball\ pass\ benefits\ for\ spouses|stickball\ pass\ benefit\ for\ partners|stickball\ pass\ benefits\ for\ partners|stickball\ pass\ benefit\ for\ families|stickball\ pass\ benefits\ for\ families|stickball\ pass\ benefit\ for\ dependents|stickball\ pass\ benefits\ for\ dependents|stickball\ pass\ benefit\ card|stickball\ pass\ benefits\ card|stickball\ pass\ benefit\ pass|stickball\ pass\ benefits\ pass|stickball\ pass\ benefit\ access|stickball\ pass\ benefits\ access|stickball\ pass\ benefit\ entry|stickball\ pass\ benefits\ entry|stickball\ pass\ benefit\ \$1000|stickball\ pass\ benefits\ \$1000|stickball\ pass\ benefit\ worth\ \$1000|stickball\ pass\ benefits\ worth\ \$1000|stickball\ pass\ benefit\ up\ to\ \$1000|stickball\ pass\ benefits\ up\ to\ \$1000|stickball\ pass\ benefit\ \$125|stickball\ pass\ benefits\ \$125|stickball\ pass\ benefit\ \$175|stickball\ pass\ benefits\ \$175|stickball\ pass\ benefit\ for\ grandparents|stickball\ pass\ benefits\ for\ grandparents|stickball\ pass\ benefit\ for\ toddlers|stickball\ pass\ benefits\ for\ toddlers|stickball\ pass\ benefit\ for\ infants|stickball\ pass\ benefits\ for\ infants|stickball\ pass\ benefit\ for\ babies|stickball\ pass\ benefits\ for\ babies|stickball\ pass\ benefit\ for\ teens|stickball\ pass\ benefits\ for\ teens|stickball\ pass\ benefit\ for\ teenagers|stickball\ pass\ benefits\ for\ teenagers|stickball\ pass\ benefit\ for\ adults|stickball\ pass\ benefits\ for\ adults|stickball\ pass\ benefit\ for\ women|stickball\ pass\ benefits\ for\ women|stickball\ pass\ benefit\ for\ men|stickball\ pass\ benefits\ for\ men|stickball\ pass\ benefit\ for\ girls|stickball\ pass\ benefits\ for\ girls|stickball\ pass\ benefit\ for\ boys|stickball\ pass\ benefits\ for\ boys|stickball\ pass\ benefit\ ticket|stickball\ pass\ benefits\ ticket|stickball\ pass\ benefits\ voucher|stickball\ pass\ benefit\ membership|stickball\ pass\ benefits\ membership|stickball\ pass\ benefit\ subscription|stickball\ pass\ benefits\ subscription|stickball\ pass\ benefit\ \$1500|stickball\ pass\ benefits\ \$1500|stickball\ pass\ benefit\ worth\ \$1500|stickball\ pass\ benefits\ worth\ \$1500|stickball\ pass\ benefit\ up\ to\ \$1500|stickball\ pass\ benefits\ up\ to\ \$1500|stickball\ pass\ benefit\ \$225|stickball\ pass\ benefits\ \$225|stickball\ pass\ benefit\ \$275|stickball\ pass\ benefits\ \$275|stickball\ pass\ benefit\ is\ included|stickball\ pass\ benefits\ are\ included|stickball\ pass\ benefit\ is\ provided|stickball\ pass\ benefits\ are\ provided|stickball\ pass\ benefit\ \-\ included|stickball\ pass\ benefits\ \-\ included|stickball\ pass\ benefit\ \-\ provided|stickball\ pass\ benefits\ \-\ provided|a\ monthly\ stickball\ pass\ benefit|a\ monthly\ stickball\ pass\ benefits|the\ monthly\ stickball\ pass\ benefit|stickball\ pass\ benefit\ per\ month|stickball\ pass\ benefits\ per\ month|stickball\ pass\ benefit\ per\ year|stickball\ pass\ benefits\ per\ year|stickball\ pass\ benefit\ \(worth\ \$100\)|stickball\ pass\ benefits\ \(worth\ \$100\)|stickball\ pass\ benefit\ \&\ more|stickball\ pass\ benefits\ \&\ more|stickball\ pass\ benefit\ from\ day\ one|stickball\ pass\ benefits\ from\ day\ one|stickball\ pass\ benefit\ for\ every\ employee|stickball\ pass\ benefits\ for\ every\ employee|stickball\ pass\ benefit\ for\ each\ employee|stickball\ pass\ benefits\ for\ each\ employee|stickball\ pass\ benefit\ for\ every\ worker|stickball\ pass\ benefits\ for\ every\ worker|stickball\ pass\ benefit\ for\ each\ worker|stickball\ pass\ benefits\ for\ each\ worker|stickball\ pass\ benefit\ for\ employee|stickball\ pass\ benefits\ for\ employee|stickball\ pass\ benefit\ for\ worker|stickball\ pass\ benefits\ for\ worker|stickball\ pass\ benefit\ for\ all\ the\ staff|stickball\ pass\ benefits\ for\ all\ the\ staff|stickball\ pass\ benefit\ for\ all\ the\ employees|stickball\ pass\ benefits\ for\ all\ the\ employees|stickball\ pass\ benefit\ perks|stickball\ pass\ benefits\ perks|stickball\ pass\ benefit\ weekly|stickball\ pass\ benefits\ weekly|stickball\ pass\ benefit\ \$700|stickball\ pass\ benefits\ \$700|stickball\ pass\ benefit\ \$500|stickball\ pass\ benefits\ \$500|stickball\ pass\ benefit\ worth\ \$950|stickball\ pass\ benefits\ worth\ \$950|stickball\ pass\ benefit\ worth\ \$700|stickball\ pass\ benefits\ worth\ \$700|stickball\ pass\ benefit\ up\ to\ \$700|stickball\ pass\ benefits\ up\ to\ \$700|stickball\ pass\ benefit\ for\ sons|stickball\ pass\ benefits\ for\ sons|stickball\ pass\ benefit\ for\ daughters|stickball\ pass\ benefits\ for\ daughters|stickball\ pass\ benefit\ for\ siblings|stickball\ pass\ benefits\ for\ siblings|stickball\ pass\ benefit\ for\ brothers|stickball\ pass\ benefits\ for\ brothers|stickball\ pass\ benefit\ for\ sisters|stickball\ pass\ benefits\ for\ sisters|stickball\ pass\ benefit\ for\ husbands|stickball\ pass\ benefits\ for\ husbands|stickball\ pass\ benefit\ for\ wives|stickball\ pass\ benefits\ for\ wives|stickball\ pass\ benefit\ for\ grandchildren|stickball\ pass\ benefits\ for\ grandchildren|stickball\ pass\ benefit\ for\ nieces|stickball\ pass\ benefits\ for\ nieces|stickball\ pass\ benefit\ for\ nephews|stickball\ pass\ benefits\ for\ nephews|stickball\ pass\ benefit\ for\ uncles|stickball\ pass\ benefits\ for\ uncles|stickball\ pass\ benefit\ for\ aunts|stickball\ pass\ benefits\ for\ aunts|stickball\ pass\ benefit\ for\ cousins|stickball\ pass\ benefits\ for\ cousins|stickball\ pass\ benefit\ wallet|stickball\ pass\ benefits\ wallet|stickball\ pass\ benefit\ gift|stickball\ pass\ benefits\ gift|stickball\ pass\ benefit\ coupon|stickball\ pass\ benefits\ coupon|stickball\ pass\ benefit\ deal|stickball\ pass\ benefits\ deal|stickball\ pass\ benefit\ credit\ card|stickball\ pass\ benefits\ credit\ card|stickball\ pass\ benefit\ gift\ card|stickball\ pass\ benefits\ gift\ card|stickball\ pass\ benefit\ \$2000|stickball\ pass\ benefits\ \$2000|stickball\ pass\ benefit\ worth\ \$2000|stickball\ pass\ benefits\ worth\ \$2000|stickball\ pass\ benefit\ up\ to\ \$2000|stickball\ pass\ benefits\ up\ to\ \$2000|stickball\ pass\ benefit\ \$325|stickball\ pass\ benefits\ \$325|stickball\ pass\ benefit\ \$375|stickball\ pass\ benefits\ \$375|stickball\ pass\ benefit…|stickball\ pass\ benefits…|stickball\ pass\ benefit\ …|stickball\ pass\ benefits\ …|stickball\ pass\ benefit\-|stickball\ pass\ benefits\-|stickball\ pass\ benefit\ \-|stickball\ pass\ benefits\ \-|stickball\ pass\ benefit–|stickball\ pass\ benefits–|stickball\ pass\ benefit—|stickball\ pass\ benefits—|stickball\ pass\ benefit\ wallet\ for\ employees|stickball\ pass\ benefits\ wallet\ for\ employees|stickball\ pass\ benefit\ wallet\ for\ staff|stickball\ pass\ benefits\ wallet\ for\ staff|stickball\ pass\ benefit\ for\ in\-laws|stickball\ pass\ benefits\ for\ in\-laws|stickball\ pass\ benefit\ for\ stepchildren|stickball\ pass\ benefits\ for\ stepchildren|stickball\ pass\ benefit\ for\ stepkids|stickball\ pass\ benefits\ for\ stepkids|stickball\ pass\ benefit\ for\ foster\ children|stickball\ pass\ benefits\ for\ foster\ children|stickball\ pass\ benefit\ for\ adopted\ children|stickball\ pass\ benefits\ for\ adopted\ children|stickball\ pass\ benefit\ for\ godchildren|stickball\ pass\ benefits\ for\ godchildren|stickball\ pass\ benefit\ for\ grandsons|stickball\ pass\ benefits\ for\ grandsons|stickball\ pass\ benefit\ for\ granddaughters|stickball\ pass\ benefits\ for\ granddaughters|stickball\ pass\ benefit\ for\ great\-grandchildren|stickball\ pass\ benefits\ for\ great\-grandchildren|stickball\ pass\ benefit\ for\ parents\-in\-law|stickball\ pass\ benefits\ for\ parents\-in\-law|stickball\ pass\ benefit\ for\ mothers\-in\-law|stickball\ pass\ benefits\ for\ mothers\-in\-law|stickball\ pass\ benefit\ for\ fathers\-in\-law|stickball\ pass\ benefits\ for\ fathers\-in\-law|stickball\ pass\ benefit\ for\ sisters\-in\-law|stickball\ pass\ benefits\ for\ sisters\-in\-law|stickball\ pass\ benefit\ for\ brothers\-in\-law|stickball\ pass\ benefits\ for\ brothers\-in\-law|stickball\ pass\ benefit\ check|stickball\ pass\ benefits\ check|stickball\ pass\ benefit\ payout|stickball\ pass\ benefits\ payout|stickball\ pass\ benefit\ app|stickball\ pass\ benefits\ app|stickball\ pass\ benefit\ portal|stickball\ pass\ benefits\ portal|stickball\ pass\ benefit\ account|stickball\ pass\ benefits\ account|stickball\ pass\ benefit\ balance|stickball\ pass\ benefits\ balance|stickball\ pass\ benefit\ \$2500|stickball\ pass\ benefits\ \$2500|stickball\ pass\ benefit\ worth\ \$2500|stickball\ pass\ benefits\ worth\ \$2500|stickball\ pass\ benefit\ up\ to\ \$2500|stickball\ pass\ benefits\ up\ to\ \$2500|stickball\ pass\ benefit\ \$100|stickball\ pass\ benefits\ \$100|stickball\ pass\ benefit\ \$425|stickball\ pass\ benefits\ \$425|stickball\ pass\ benefit\ \$475|stickball\ pass\ benefits\ \$475|stickball\ pass\ benefit\ each\ month|stickball\ pass\ benefits\ each\ month|stickball\ pass\ benefit\ every\ month|stickball\ pass\ benefits\ every\ month|stickball\ pass\ benefit\ each\ year|stickball\ pass\ benefits\ each\ year|stickball\ pass\ benefit\ every\ year|stickball\ pass\ benefits\ every\ year|stickball\ pass\ benefit\ each\ week|stickball\ pass\ benefits\ each\ week|stickball\ pass\ benefit\ every\ week|stickball\ pass\ benefits\ every\ week|stickball\ pass\ benefit\ each\ day|stickball\ pass\ benefits\ each\ day|stickball\ pass\ benefit\ every\ day|stickball\ pass\ benefits\ every\ day|stickball\ pass\ benefit\ per\ week|stickball\ pass\ benefits\ per\ week|stickball\ pass\ benefit\ per\ day|stickball\ pass\ benefits\ per\ day|stickball\ pass\ benefit;|stickball\ pass\ benefits;|stickball\ pass\ benefit,|stickball\ pass\ benefits,|stickball\ pass\ benefit\ check\ for\ employees|stickball\ pass\ benefits\ check\ for\ employees|stickball\ pass\ benefit\ account\ for\ staff|stickball\ pass\ benefits\ account\ for\ staff|free\ stickball\ pass\ benefits\ for\ all\ staff|free\ stickball\ pass\ benefit\ for\ all\ employees|free\ stickball\ pass\ benefits\ for\ all\ employees|free\ stickball\ pass\ benefits\ for\ team|free\ stickball\ pass\ benefit\ for\ volunteers|free\ stickball\ pass\ benefits\ for\ volunteers|free\ stickball\ pass\ benefit\ for\ workers|free\ stickball\ pass\ benefits\ for\ workers|free\ stickball\ pass\ benefit\ for\ everyone|free\ stickball\ pass\ benefits\ for\ everyone|free\ stickball\ pass\ benefit\ for\ team\ members|free\ stickball\ pass\ benefits\ for\ team\ members|free\ stickball\ pass\ benefit\ for\ colleagues|free\ stickball\ pass\ benefits\ for\ colleagues|includes\ stickball\ pass\ benefit\ for\ staff|includes\ stickball\ pass\ benefits\ for\ staff|includes\ stickball\ pass\ benefit\ for\ employees|includes\ stickball\ pass\ benefits\ for\ employees|includes\ stickball\ pass\ benefit\ for\ all\ staff|includes\ stickball\ pass\ benefits\ for\ all\ staff|includes\ stickball\ pass\ benefit\ for\ all\ employees|includes\ stickball\ pass\ benefits\ for\ all\ employees|includes\ stickball\ pass\ benefit\ for\ team|includes\ stickball\ pass\ benefits\ for\ team|includes\ stickball\ pass\ benefit\ for\ volunteers|includes\ stickball\ pass\ benefits\ for\ volunteers|includes\ stickball\ pass\ benefit\ for\ workers|includes\ stickball\ pass\ benefits\ for\ workers|includes\ stickball\ pass\ benefit\ for\ everyone|includes\ stickball\ pass\ benefits\ for\ everyone|includes\ stickball\ pass\ benefit\ for\ team\ members|includes\ stickball\ pass\ benefits\ for\ team\ members|includes\ stickball\ pass\ benefit\ for\ colleagues|includes\ stickball\ pass\ benefits\ for\ colleagues|with\ stickball\ pass\ benefit\ for\ staff|with\ stickball\ pass\ benefits\ for\ staff|with\ stickball\ pass\ benefit\ for\ employees|with\ stickball\ pass\ benefits\ for\ employees|with\ stickball\ pass\ benefit\ for\ all\ staff|with\ stickball\ pass\ benefits\ for\ all\ staff|with\ stickball\ pass\ benefit\ for\ all\ employees|with\ stickball\ pass\ benefits\ for\ all\ employees|with\ stickball\ pass\ benefit\ for\ team|with\ stickball\ pass\ benefits\ for\ team|with\ stickball\ pass\ benefit\ for\ volunteers|with\ stickball\ pass\ benefits\ for\ volunteers|with\ stickball\ pass\ benefit\ for\ workers|with\ stickball\ pass\ benefits\ for\ workers|with\ stickball\ pass\ benefit\ for\ everyone|with\ stickball\ pass\ benefits\ for\ everyone|with\ stickball\ pass\ benefit\ for\ team\ members|with\ stickball\ pass\ benefits\ for\ team\ members|with\ stickball\ pass\ benefit\ for\ colleagues|with\ stickball\ pass\ benefits\ for\ colleagues|our\ stickball\ pass\ benefits\ for\ employees|our\ stickball\ pass\ benefit\ for\ all\ staff|our\ stickball\ pass\ benefits\ for\ all\ staff|our\ stickball\ pass\ benefit\ for\ all\ employees|our\ stickball\ pass\ benefits\ for\ all\ employees|our\ stickball\ pass\ benefits\ for\ team|our\ stickball\ pass\ benefit\ for\ volunteers|our\ stickball\ pass\ benefits\ for\ volunteers|our\ stickball\ pass\ benefit\ for\ workers|our\ stickball\ pass\ benefits\ for\ workers|our\ stickball\ pass\ benefit\ for\ everyone|our\ stickball\ pass\ benefits\ for\ everyone|our\ stickball\ pass\ benefit\ for\ team\ members|our\ stickball\ pass\ benefits\ for\ team\ members|our\ stickball\ pass\ benefit\ for\ colleagues|our\ stickball\ pass\ benefits\ for\ colleagues|your\ stickball\ pass\ benefits\ for\ staff|your\ stickball\ pass\ benefit\ for\ employees|your\ stickball\ pass\ benefits\ for\ employees|your\ stickball\ pass\ benefit\ for\ all\ staff|your\ stickball\ pass\ benefits\ for\ all\ staff|your\ stickball\ pass\ benefit\ for\ all\ employees|your\ stickball\ pass\ benefits\ for\ all\ employees|your\ stickball\ pass\ benefit\ for\ team|your\ stickball\ pass\ benefits\ for\ team|your\ stickball\ pass\ benefit\ for\ volunteers|your\ stickball\ pass\ benefits\ for\ volunteers|your\ stickball\ pass\ benefit\ for\ workers|your\ stickball\ pass\ benefits\ for\ workers|your\ stickball\ pass\ benefit\ for\ everyone|your\ stickball\ pass\ benefits\ for\ everyone|your\ stickball\ pass\ benefit\ for\ team\ members|your\ stickball\ pass\ benefits\ for\ team\ members|your\ stickball\ pass\ benefit\ for\ colleagues|your\ stickball\ pass\ benefits\ for\ colleagues|stickball\ pass\ benefit\ for\ widows|stickball\ pass\ benefits\ for\ widows|stickball\ pass\ benefit\ for\ widowers|stickball\ pass\ benefits\ for\ widowers|stickball\ pass\ benefit\ for\ orphans|stickball\ pass\ benefits\ for\ orphans|stickball\ pass\ benefit\ for\ foster\ parents|stickball\ pass\ benefits\ for\ foster\ parents|stickball\ pass\ benefit\ for\ single\ parents|stickball\ pass\ benefits\ for\ single\ parents|stickball\ pass\ benefit\ for\ new\ parents|stickball\ pass\ benefits\ for\ new\ parents|stickball\ pass\ benefit\ for\ expecting\ mothers|stickball\ pass\ benefits\ for\ expecting\ mothers|stickball\ pass\ benefit\ for\ pregnant\ women|stickball\ pass\ benefits\ for\ pregnant\ women|stickball\ pass\ benefit\ helpline|stickball\ pass\ benefits\ helpline|stickball\ pass\ benefit\ hotline|stickball\ pass\ benefits\ hotline|stickball\ pass\ benefit\ center|stickball\ pass\ benefits\ center|stickball\ pass\ benefit\ centre|stickball\ pass\ benefits\ centre|stickball\ pass\ benefit\ office|stickball\ pass\ benefits\ office|stickball\ pass\ benefit\ desk|stickball\ pass\ benefits\ desk|stickball\ pass\ benefit\ line|stickball\ pass\ benefits\ line|stickball\ pass\ benefit\ \$3000|stickball\ pass\ benefits\ \$3000|stickball\ pass\ benefit\ worth\ \$3000|stickball\ pass\ benefits\ worth\ \$3000|stickball\ pass\ benefit\ up\ to\ \$3000|stickball\ pass\ benefits\ up\ to\ \$3000|stickball\ pass\ benefit\ \$525|stickball\ pass\ benefits\ \$525|stickball\ pass\ benefit\ \$575|stickball\ pass\ benefits\ \$575|stickball\ pass\ benefit\ twice\ a\ month|stickball\ pass\ benefits\ twice\ a\ month|stickball\ pass\ benefit\ twice\ a\ year|stickball\ pass\ benefits\ twice\ a\ year|stickball\ pass\ benefit\ once\ a\ month|stickball\ pass\ benefits\ once\ a\ month|stickball\ pass\ benefit\ once\ a\ year|stickball\ pass\ benefits\ once\ a\ year|stickball\ pass\ benefit\.\.|stickball\ pass\ benefits\.\.|free\ stickball\-pass\ benefit|free\ stickball\-pass\ benefits|includes\ stickball\-pass\ benefit|includes\ stickball\-pass\ benefits|with\ stickball\-pass\ benefit|with\ stickball\-pass\ benefits|our\ stickball\-pass\ benefit|our\ stickball\-pass\ benefits|your\ stickball\-pass\ benefit|your\ stickball\-pass\ benefits|a\ stickball\-pass\ benefits|the\ stickball\-pass\ benefit|monthly\ stickball\-pass\ benefit|monthly\ stickball\-pass\ benefits|annual\ stickball\-pass\ benefit|annual\ stickball\-pass\ benefits|generous\ stickball\-pass\ benefit|generous\ stickball\-pass\ benefits|paid\ stickball\-pass\ benefit|paid\ stickball\-pass\ benefits|stickball\-pass\ benefits\ for\ employees|stickball\-pass\ benefits\ for\ all\ staff|stickball\-pass\ benefits\ for\ all\ employees|stickball\-pass\ benefits\ for\ team|stickball\-pass\ benefit\ for\ volunteers|stickball\-pass\ benefits\ for\ volunteers|stickball\-pass\ benefit\ for\ workers|stickball\-pass\ benefits\ for\ workers|stickball\-pass\ benefit\ for\ everyone|stickball\-pass\ benefits\ for\ everyone|stickball\-pass\ benefit\ for\ team\ members|stickball\-pass\ benefits\ for\ team\ members|stickball\-pass\ benefit\ for\ colleagues|stickball\-pass\ benefits\ for\ colleagues|stickball\-pass\ benefit\ for\ contractors|stickball\-pass\ benefits\ for\ contractors|stickball\-pass\ benefit\ for\ interns|stickball\-pass\ benefits\ for\ interns|stickball\-pass\ benefit\ package|stickball\-pass\ benefits\ package|stickball\-pass\ benefit\ scheme|stickball\-pass\ benefits\ scheme|stickball\-pass\ benefit\ policy|stickball\-pass\ benefits\ policy|stickball\-pass\ benefit\ perk|stickball\-pass\ benefits\ perk|stickball\-pass\ benefit\ options|stickball\-pass\ benefits\ options|stickball\ pass\ benefit\ \$3500|stickball\ pass\ benefits\ \$3500|stickball\ pass\ benefit\ worth\ \$3500|stickball\ pass\ benefits\ worth\ \$3500|stickball\ pass\ benefit\ up\ to\ \$3500|stickball\ pass\ benefits\ up\ to\ \$3500|stickball\ pass\ benefit\ \$625|stickball\ pass\ benefits\ \$625|stickball\ pass\ benefit\ \$675|stickball\ pass\ benefits\ \$675|stickball\ pass\ benefit\ for\ stepparents|stickball\ pass\ benefits\ for\ stepparents|stickball\ pass\ benefit\ for\ stepmothers|stickball\ pass\ benefits\ for\ stepmothers|stickball\ pass\ benefit\ for\ stepfathers|stickball\ pass\ benefits\ for\ stepfathers|stickball\ pass\ benefit\ for\ godparents|stickball\ pass\ benefits\ for\ godparents|stickball\ pass\ benefit\ for\ godmothers|stickball\ pass\ benefits\ for\ godmothers|stickball\ pass\ benefit\ for\ godfathers|stickball\ pass\ benefits\ for\ godfathers|stickball\ pass\ benefit\ for\ boyfriends|stickball\ pass\ benefits\ for\ boyfriends|stickball\ pass\ benefit\ for\ girlfriends|stickball\ pass\ benefits\ for\ girlfriends|stickball\ pass\ benefit\ marketplace|stickball\ pass\ benefits\ marketplace|stickball\ pass\ benefit\ store|stickball\ pass\ benefits\ store|stickball\ pass\ benefit\ shop|stickball\ pass\ benefits\ shop|stickball\ pass\ benefit\ catalog|stickball\ pass\ benefits\ catalog|stickball\ pass\ benefit\ catalogue|stickball\ pass\ benefits\ catalogue|stickball\ pass\ benefit\ directory|stickball\ pass\ benefits\ directory|stickball\ pass\ benefit\ guide|stickball\ pass\ benefits\ guide|stickball\ pass\ benefit\ handbook|stickball\ pass\ benefits\ handbook|stickball\ pass\ benefit\ every\ other\ month|stickball\ pass\ benefits\ every\ other\ month|stickball\ pass\ benefit\ every\ other\ year|stickball\ pass\ benefits\ every\ other\ year|stickball\ pass\ benefit\ every\ other\ week|stickball\ pass\ benefits\ every\ other\ week|stickball\ pass\ benefit\ twice\ weekly|stickball\ pass\ benefits\ twice\ weekly|stickball\ pass\ benefit\ twice\ monthly|stickball\ pass\ benefits\ twice\ monthly|stickball\ pass\ benefit\ twice\ yearly|stickball\ pass\ benefits\ twice\ yearly|stickball\ pass\ benefit\ once\ weekly|stickball\ pass\ benefits\ once\ weekly|stickball\ pass\ benefits\.\.\.|"stickball\ pass\ benefit"|"stickball\ pass\ benefits"|'stickball\ pass\ benefit'|'stickball\ pass\ benefits'|“stickball\ pass\ benefit”|“stickball\ pass\ benefits”|‘stickball\ pass\ benefit’|‘stickball\ pass\ benefits’|\[stickball\ pass\ benefit\]|\[stickball\ pass\ benefits\]|\{stickball\ pass\ benefit\}|\{stickball\ pass\ benefits\}|«stickball\ pass\ benefit»|«stickball\ pass\ benefits»|\(stickball\ pass\ benefit|\(stickball\ pass\ benefits|\[stickball\ pass\ benefit|\[stickball\ pass\ benefits|stickball​\ pass\ benefit|stickball​\ pass\ benefits|stickball\ pass\ bene​fit|stickball\ pass\ bene​fits|stickball‌\ pass\ benefit|stickball‌\ pass\ benefits|stickball\ pass\ bene‌fit|stickball\ pass\ bene‌fits|stickball‍\ pass\ benefit|stickball‍\ pass\ benefits|stickball\ pass\ bene‍fit|stickball\ pass\ bene‍fits|stickball­\ pass\ benefit|stickball­\ pass\ benefits|stickball\ pass\ bene­fit|stickball\ pass\ bene­fits|stickball⁠\ pass\ benefit|stickball⁠\ pass\ benefits|stickball\ pass\ bene⁠fit|stickball\ pass\ bene⁠fits|stickball﻿\ pass\ benefit|stickball﻿\ pass\ benefits|stickball\ pass\ bene﻿fit|stickball\ pass\ bene﻿fits|stickball\ pass\ benefit\ \&\ perks|stickball\ pass\ benefits\ \&\ perks|stickball\ pass\ benefit\ \+\ perks|stickball\ pass\ benefits\ \+\ perks|stickball\ pass\ benefit\ \&\ benefits|stickball\ pass\ benefits\ \&\ benefits|stickball\ pass\ benefit\ \+\ benefits|stickball\ pass\ benefits\ \+\ benefits|stickball\ pass\ benefit\ \&\ extras|stickball\ pass\ benefits\ \&\ extras|stickball\ pass\ benefit\ \+\ extras|stickball\ pass\ benefits\ \+\ extras|plus\ stickball\ pass\ benefit|plus\ stickball\ pass\ benefits|plus\ stickball\ pass\ benefit\ program|plus\ stickball\ pass\ benefits\ program|also\ stickball\ pass\ benefit|also\ stickball\ pass\ benefits|also\ stickball\ pass\ benefit\ program|also\ stickball\ pass\ benefits\ program|our\ stickball\ pass\ benefit\ scheme|our\ stickball\ pass\ benefits\ scheme|our\ stickball\ pass\ benefit\ perk|our\ stickball\ pass\ benefits\ perk|your\ stickball\ pass\ benefits\ program|your\ stickball\ pass\ benefits\ plan|your\ stickball\ pass\ benefit\ package|your\ stickball\ pass\ benefits\ package|your\ stickball\ pass\ benefit\ scheme|your\ stickball\ pass\ benefits\ scheme|your\ stickball\ pass\ benefit\ perk|your\ stickball\ pass\ benefits\ perk|the\ stickball\ pass\ benefits\ program|the\ stickball\ pass\ benefits\ scheme|the\ stickball\ pass\ benefits\ perk|a\ stickball\ pass\ benefits\ scheme|a\ stickball\ pass\ benefits\ perk|free\ stickball\ pass\ benefit\ package|free\ stickball\ pass\ benefits\ package|free\ stickball\ pass\ benefit\ scheme|free\ stickball\ pass\ benefits\ scheme|free\ stickball\ pass\ benefit\ perk|free\ stickball\ pass\ benefits\ perk|staff\ stickball\ pass\ benefits\ program|staff\ stickball\ pass\ benefit\ plan|staff\ stickball\ pass\ benefits\ plan|staff\ stickball\ pass\ benefit\ package|staff\ stickball\ pass\ benefits\ package|staff\ stickball\ pass\ benefit\ scheme|staff\ stickball\ pass\ benefits\ scheme|staff\ stickball\ pass\ benefit\ perk|staff\ stickball\ pass\ benefits\ perk|employee\ stickball\ pass\ benefits\ plan|employee\ stickball\ pass\ benefit\ package|employee\ stickball\ pass\ benefits\ package|employee\ stickball\ pass\ benefit\ scheme|employee\ stickball\ pass\ benefits\ scheme|employee\ stickball\ pass\ benefit\ perk|employee\ stickball\ pass\ benefits\ perk|monthly\ stickball\ pass\ benefit\ scheme|monthly\ stickball\ pass\ benefits\ scheme|monthly\ stickball\ pass\ benefit\ perk|monthly\ stickball\ pass\ benefits\ perk|annual\ stickball\ pass\ benefits\ program|annual\ stickball\ pass\ benefits\ plan|annual\ stickball\ pass\ benefits\ package|annual\ stickball\ pass\ benefit\ scheme|annual\ stickball\ pass\ benefits\ scheme|annual\ stickball\ pass\ benefit\ perk|annual\ stickball\ pass\ benefits\ perk|generous\ stickball\ pass\ benefits\ plan|generous\ stickball\ pass\ benefits\ package|generous\ stickball\ pass\ benefit\ scheme|generous\ stickball\ pass\ benefits\ scheme|generous\ stickball\ pass\ benefit\ perk|generous\ stickball\ pass\ benefits\ perk|paid\ stickball\ pass\ benefit\ program|paid\ stickball\ pass\ benefits\ program|paid\ stickball\ pass\ benefit\ plan|paid\ stickball\ pass\ benefits\ plan|paid\ stickball\ pass\ benefit\ package|paid\ stickball\ pass\ benefits\ package|paid\ stickball\ pass\ benefit\ scheme|paid\ stickball\ pass\ benefits\ scheme|paid\ stickball\ pass\ benefit\ perk|paid\ stickball\ pass\ benefits\ perk|includes\ stickball\ pass\ benefits\ program|includes\ stickball\ pass\ benefit\ plan|includes\ stickball\ pass\ benefits\ plan|includes\ stickball\ pass\ benefit\ package|includes\ stickball\ pass\ benefits\ package|includes\ stickball\ pass\ benefit\ scheme|includes\ stickball\ pass\ benefits\ scheme|includes\ stickball\ pass\ benefit\ perk|includes\ stickball\ pass\ benefits\ perk|with\ stickball\ pass\ benefit\ program|with\ stickball\ pass\ benefits\ program|with\ stickball\ pass\ benefit\ plan|with\ stickball\ pass\ benefits\ plan|with\ stickball\ pass\ benefit\ package|with\ stickball\ pass\ benefits\ package|with\ stickball\ pass\ benefit\ scheme|with\ stickball\ pass\ benefits\ scheme|with\ stickball\ pass\ benefit\ perk|with\ stickball\ pass\ benefits\ perk|stickball\ pass\ benefit\ for\ fiances|stickball\ pass\ benefits\ for\ fiances|stickball\ pass\ benefit\ for\ fiancees|stickball\ pass\ benefits\ for\ fiancees|stickball\ pass\ benefit\ for\ roommates|stickball\ pass\ benefits\ for\ roommates|stickball\ pass\ benefit\ for\ housemates|stickball\ pass\ benefits\ for\ housemates|stickball\ pass\ benefit\ for\ neighbors|stickball\ pass\ benefits\ for\ neighbors|stickball\ pass\ benefit\ for\ neighbours|stickball\ pass\ benefits\ for\ neighbours|stickball\ pass\ benefit\ for\ guests|stickball\ pass\ benefits\ for\ guests|stickball\ pass\ benefit\ for\ visitors|stickball\ pass\ benefits\ for\ visitors|stickball\ pass\ benefit\ lounge|stickball\ pass\ benefits\ lounge|stickball\ pass\ benefit\ room|stickball\ pass\ benefits\ room|stickball\ pass\ benefit\ space|stickball\ pass\ benefits\ space|stickball\ pass\ benefit\ area|stickball\ pass\ benefits\ area|stickball\ pass\ benefit\ zone|stickball\ pass\ benefits\ zone|stickball\ pass\ benefit\ corner|stickball\ pass\ benefits\ corner|stickball\ pass\ benefit\ hub|stickball\ pass\ benefits\ hub|stickball\ pass\ benefit\ club|stickball\ pass\ benefits\ club|stickball\ pass\ benefit\ \$4000|stickball\ pass\ benefits\ \$4000|stickball\ pass\ benefit\ worth\ \$4000|stickball\ pass\ benefits\ worth\ \$4000|stickball\ pass\ benefit\ up\ to\ \$4000|stickball\ pass\ benefits\ up\ to\ \$4000|stickball\ pass\ benefit\ \$725|stickball\ pass\ benefits\ \$725|stickball\ pass\ benefit\ \$775|stickball\ pass\ benefits\ \$775|stickball\ pass\ benefit\ every\ fortnight|stickball\ pass\ benefits\ every\ fortnight|stickball\ pass\ benefit\ fortnightly|stickball\ pass\ benefits\ fortnightly|stickball\ pass\ benefit\ biweekly|stickball\ pass\ benefits\ biweekly|stickball\ pass\ benefit\ every\ two\ weeks|stickball\ pass\ benefits\ every\ two\ weeks|stickball\ pass\ benefit\ every\ two\ months|stickball\ pass\ benefits\ every\ two\ months|stickball\ pass\ benefit\~|stickball\ pass\ benefits\~|stickball\ pass\ benefit\*|stickball\ pass\ benefits\*|stickball\ pass\ benefit\ for\ landlords|stickball\ pass\ benefits\ for\ landlords|stickball\ pass\ benefit\ for\ landladies|stickball\ pass\ benefits\ for\ landladies|stickball\ pass\ benefit\ for\ tenants|stickball\ pass\ benefits\ for\ tenants|stickball\ pass\ benefit\ for\ renters|stickball\ pass\ benefits\ for\ renters|stickball\ pass\ benefit\ for\ homeowners|stickball\ pass\ benefits\ for\ homeowners|stickball\ pass\ benefit\ for\ residents|stickball\ pass\ benefits\ for\ residents|stickball\ pass\ benefit\ for\ occupants|stickball\ pass\ benefits\ for\ occupants|stickball\ pass\ benefit\ for\ dwellers|stickball\ pass\ benefits\ for\ dwellers|stickball\ pass\ benefit\ for\ lodgers|stickball\ pass\ benefits\ for\ lodgers|stickball\ pass\ benefit\ for\ boarders|stickball\ pass\ benefits\ for\ boarders|stickball\ pass\ benefit\ arena|stickball\ pass\ benefits\ arena|stickball\ pass\ benefit\ stadium|stickball\ pass\ benefits\ stadium|stickball\ pass\ benefit\ venue|stickball\ pass\ benefits\ venue|stickball\ pass\ benefit\ campus|stickball\ pass\ benefits\ campus|stickball\ pass\ benefit\ facility|stickball\ pass\ benefits\ facility|stickball\ pass\ benefit\ complex|stickball\ pass\ benefits\ complex|stickball\ pass\ benefit\ pavilion|stickball\ pass\ benefits\ pavilion|stickball\ pass\ benefit\ terrace|stickball\ pass\ benefits\ terrace|stickball\ pass\ benefit\ balcony|stickball\ pass\ benefits\ balcony|stickball\ pass\ benefit\ deck|stickball\ pass\ benefits\ deck|stickball\ pass\ benefit\ patio|stickball\ pass\ benefits\ patio|stickball\ pass\ benefit\ \$4500|stickball\ pass\ benefits\ \$4500|stickball\ pass\ benefit\ worth\ \$4500|stickball\ pass\ benefits\ worth\ \$4500|stickball\ pass\ benefit\ up\ to\ \$4500|stickball\ pass\ benefits\ up\ to\ \$4500|stickball\ pass\ benefit\ \$825|stickball\ pass\ benefits\ \$825|stickball\ pass\ benefit\ \$875|stickball\ pass\ benefits\ \$875|stickball\ pass\ benefit\ each\ quarter|stickball\ pass\ benefits\ each\ quarter|stickball\ pass\ benefit\ per\ quarter|stickball\ pass\ benefits\ per\ quarter|stickball\ pass\ benefit\ every\ semester|stickball\ pass\ benefits\ every\ semester|stickball\ pass\ benefit\ each\ semester|stickball\ pass\ benefits\ each\ semester|stickball\ pass\ benefit\ per\ semester|stickball\ pass\ benefits\ per\ semester|stickball\ pass\ benefit\ every\ trimester|stickball\ pass\ benefits\ every\ trimester|stickball\ pass\ benefit\^|stickball\ pass\ benefits\^|stickball\ pass\ benefit\#|stickball\ pass\ benefits\#|stickball\ pass\ benefit@|stickball\ pass\ benefits@|•stickball\ pass\ benefit|•stickball\ pass\ benefits|\*\ stickball\ pass\ benefit|\*\ stickball\ pass\ benefits|>\ stickball\ pass\ benefit|>\ stickball\ pass\ benefits|—\ stickball\ pass\ benefit|—\ stickball\ pass\ benefits|–\ stickball\ pass\ benefit|–\ stickball\ pass\ benefits|enjoy\ stickball\ pass\ benefit|enjoy\ stickball\ pass\ benefits|enjoy\ stickball\ pass\ benefit\ program|enjoy\ stickball\ pass\ benefits\ program|get\ stickball\ pass\ benefit|get\ stickball\ pass\ benefits|get\ stickball\ pass\ benefit\ program|get\ stickball\ pass\ benefits\ program|receive\ stickball\ pass\ benefit|receive\ stickball\ pass\ benefits|receive\ stickball\ pass\ benefit\ program|receive\ stickball\ pass\ benefits\ program|offering\ stickball\ pass\ benefit|offering\ stickball\ pass\ benefits|offering\ stickball\ pass\ benefit\ program|offering\ stickball\ pass\ benefits\ program|providing\ stickball\ pass\ benefit|providing\ stickball\ pass\ benefits|providing\ stickball\ pass\ benefit\ program|providing\ stickball\ pass\ benefits\ program|featuring\ stickball\ pass\ benefit|featuring\ stickball\ pass\ benefits|featuring\ stickball\ pass\ benefit\ program|featuring\ stickball\ pass\ benefits\ program|stickball\ pass\ benefit\ \&\ rewards|stickball\ pass\ benefits\ \&\ rewards|stickball\ pass\ benefit\ \+\ rewards|stickball\ pass\ benefits\ \+\ rewards|stickball\ pass\ benefit\ \&\ savings|stickball\ pass\ benefits\ \&\ savings|stickball\ pass\ benefit\ \+\ savings|stickball\ pass\ benefits\ \+\ savings|stickball\ pass\ benefit\ \&\ discounts|stickball\ pass\ benefits\ \&\ discounts|stickball\ pass\ benefit\ \+\ discounts|stickball\ pass\ benefits\ \+\ discounts|‹stickball\ pass\ benefit›|‹stickball\ pass\ benefits›|„stickball\ pass\ benefit“|„stickball\ pass\ benefits“|〈stickball\ pass\ benefit〉|〈stickball\ pass\ benefits〉|​stickball\ pass\ benefit|​stickball\ pass\ benefits|stickball\ pass\ benefit​|stickball\ pass\ benefits​|⁠stickball\ pass\ benefit|⁠stickball\ pass\ benefits|stickball\ pass\ benefit⁠|stickball\ pass\ benefits⁠|﻿stickball\ pass\ benefit|﻿stickball\ pass\ benefits|stickball\ pass\ benefit﻿|stickball\ pass\ benefits﻿|great\ stickball\ pass\ benefit|great\ stickball\ pass\ benefits|great\ stickball\ pass\ benefit\ program|discounted\ stickball\ pass\ benefit|discounted\ stickball\ pass\ benefits|discounted\ stickball\ pass\ benefit\ program|employer\-paid\ stickball\ pass\ benefit|employer\-paid\ stickball\ pass\ benefits|employer\-paid\ stickball\ pass\ benefit\ program|company\-paid\ stickball\ pass\ benefit|company\-paid\ stickball\ pass\ benefits|company\-paid\ stickball\ pass\ benefit\ program|exclusive\ stickball\ pass\ benefit|exclusive\ stickball\ pass\ benefits|exclusive\ stickball\ pass\ benefit\ program|premium\ stickball\ pass\ benefit|premium\ stickball\ pass\ benefits|premium\ stickball\ pass\ benefit\ program|stickball\ pass\ benefit\ after\ probation|stickball\ pass\ benefits\ after\ probation|stickball\ pass\ benefit\ for\ part\-time\ employees|stickball\ pass\ benefits\ for\ part\-time\ employees|stickball\ pass\ benefit\ for\ full\-time\ employees|stickball\ pass\ benefits\ for\ full\-time\ employees|stickball\ pass\ benefit\?\?|stickball\ pass\ benefits\?\?|stickball\ pass\ benefits!\?|stickball\ pass\ benefit\ for\ customers|stickball\ pass\ benefits\ for\ customers|stickball\ pass\ benefit\ for\ clients|stickball\ pass\ benefits\ for\ clients|stickball\ pass\ benefits\ for\ members|stickball\ pass\ benefit\ for\ subscribers|stickball\ pass\ benefits\ for\ subscribers|stickball\ pass\ benefit\ for\ patrons|stickball\ pass\ benefits\ for\ patrons|stickball\ pass\ benefit\ for\ shoppers|stickball\ pass\ benefits\ for\ shoppers|stickball\ pass\ benefit\ for\ buyers|stickball\ pass\ benefits\ for\ buyers|stickball\ pass\ benefit\ for\ users|stickball\ pass\ benefits\ for\ users|stickball\ pass\ benefit\ studio|stickball\ pass\ benefits\ studio|stickball\ pass\ benefit\ gymnasium|stickball\ pass\ benefits\ gymnasium|stickball\ pass\ benefit\ courtyard|stickball\ pass\ benefits\ courtyard|stickball\ pass\ benefit\ garden|stickball\ pass\ benefits\ garden|stickball\ pass\ benefit\ rooftop|stickball\ pass\ benefits\ rooftop|stickball\ pass\ benefit\ clubhouse|stickball\ pass\ benefits\ clubhouse|stickball\ pass\ benefit\ lodge|stickball\ pass\ benefits\ lodge|stickball\ pass\ benefit\ resort|stickball\ pass\ benefits\ resort|stickball\ pass\ benefit\ \$5000|stickball\ pass\ benefits\ \$5000|stickball\ pass\ benefit\ worth\ \$5000|stickball\ pass\ benefits\ worth\ \$5000|stickball\ pass\ benefit\ up\ to\ \$5000|stickball\ pass\ benefits\ up\ to\ \$5000|stickball\ pass\ benefit\ \$925|stickball\ pass\ benefits\ \$925|stickball\ pass\ benefit\ \$975|stickball\ pass\ benefits\ \$975|stickball\ pass\ benefit\ per\ annum|stickball\ pass\ benefits\ per\ annum|stickball\ pass\ benefit\ each\ trimester|stickball\ pass\ benefits\ each\ trimester|stickball\ pass\ benefit\ per\ trimester|stickball\ pass\ benefits\ per\ trimester|stickball\ pass\ benefit\ every\ academic\ year|stickball\ pass\ benefits\ every\ academic\ year|stickball\ pass\ benefit\ each\ academic\ year|stickball\ pass\ benefits\ each\ academic\ year|claim\ stickball\ pass\ benefit|claim\ stickball\ pass\ benefits|redeem\ stickball\ pass\ benefit|redeem\ stickball\ pass\ benefits|unlock\ stickball\ pass\ benefit|unlock\ stickball\ pass\ benefits|access\ stickball\ pass\ benefit|access\ stickball\ pass\ benefits|explore\ stickball\ pass\ benefit|explore\ stickball\ pass\ benefits|discover\ stickball\ pass\ benefit|discover\ stickball\ pass\ benefits|stickball\ pass\ benefit\ \&\ bonuses|stickball\ pass\ benefits\ \&\ bonuses|stickball\ pass\ benefit\ \+\ bonuses|stickball\ pass\ benefits\ \+\ bonuses|stickball\ pass\ benefit\ \&\ offers|stickball\ pass\ benefits\ \&\ offers|stickball\ pass\ benefit\ \+\ offers|stickball\ pass\ benefits\ \+\ offers|stickball\ pass\ benefit\ \&\ deals|stickball\ pass\ benefits\ \&\ deals|stickball\ pass\ benefit\ \+\ deals|stickball\ pass\ benefits\ \+\ deals|《stickball\ pass\ benefit》|《stickball\ pass\ benefits》|「stickball\ pass\ benefit」|「stickball\ pass\ benefits」|【stickball\ pass\ benefit】|【stickball\ pass\ benefits】|stickball\ pass\ benefit%|stickball\ pass\ benefits%|amazing\ stickball\ pass\ benefit|amazing\ stickball\ pass\ benefits|amazing\ stickball\ pass\ benefit\ program|wonderful\ stickball\ pass\ benefit|wonderful\ stickball\ pass\ benefits|wonderful\ stickball\ pass\ benefit\ program|outstanding\ stickball\ pass\ benefit|outstanding\ stickball\ pass\ benefits|outstanding\ stickball\ pass\ benefit\ program|exceptional\ stickball\ pass\ benefit|exceptional\ stickball\ pass\ benefits|exceptional\ stickball\ pass\ benefit\ program|special\ stickball\ pass\ benefit|special\ stickball\ pass\ benefits|special\ stickball\ pass\ benefit\ program|unique\ stickball\ pass\ benefit|unique\ stickball\ pass\ benefits|unique\ stickball\ pass\ benefit\ program|\$200\ stickball\ pass\ benefit|\$200\ stickball\ pass\ benefits|\$500\ stickball\ pass\ benefit|\$500\ stickball\ pass\ benefits|stickball\ pass\ benefit\ up\ to\ \$500|stickball\ pass\ benefits\ up\ to\ \$500|stickball\ pass\ benefit\ on\ fridays|stickball\ pass\ benefits\ on\ fridays|stickball\ pass\ benefit\ on\ weekends|stickball\ pass\ benefits\ on\ weekends|stickball\ pass\ benefit\ every\ friday|stickball\ pass\ benefit\ each\ friday|stickball\ pass\ benefit\ for\ athletes|stickball\ pass\ benefits\ for\ athletes|stickball\ pass\ benefit\ for\ players|stickball\ pass\ benefits\ for\ players|stickball\ pass\ benefit\ for\ coaches|stickball\ pass\ benefits\ for\ coaches|stickball\ pass\ benefit\ for\ referees|stickball\ pass\ benefits\ for\ referees|stickball\ pass\ benefit\ for\ spectators|stickball\ pass\ benefits\ for\ spectators|stickball\ pass\ benefit\ for\ fans|stickball\ pass\ benefits\ for\ fans|stickball\ pass\ benefit\ for\ supporters|stickball\ pass\ benefits\ for\ supporters|stickball\ pass\ benefit\ field|stickball\ pass\ benefits\ field|stickball\ pass\ benefit\ court|stickball\ pass\ benefits\ court|stickball\ pass\ benefit\ pitch|stickball\ pass\ benefits\ pitch|stickball\ pass\ benefit\ rink|stickball\ pass\ benefits\ rink|stickball\ pass\ benefit\ pool|stickball\ pass\ benefits\ pool|stickball\ pass\ benefit\ track|stickball\ pass\ benefits\ track|stickball\ pass\ benefit\ trail|stickball\ pass\ benefits\ trail|stickball\ pass\ benefit\ beach|stickball\ pass\ benefits\ beach|stickball\ pass\ benefit\ \$5500|stickball\ pass\ benefits\ \$5500|stickball\ pass\ benefit\ worth\ \$5500|stickball\ pass\ benefits\ worth\ \$5500|stickball\ pass\ benefit\ up\ to\ \$5500|stickball\ pass\ benefits\ up\ to\ \$5500|stickball\ pass\ benefit\ \$1025|stickball\ pass\ benefits\ \$1025|stickball\ pass\ benefit\ \$1075|stickball\ pass\ benefits\ \$1075|stickball\ pass\ benefit\ each\ season|stickball\ pass\ benefits\ each\ season|stickball\ pass\ benefit\ per\ season|stickball\ pass\ benefits\ per\ season|stickball\ pass\ benefit\ every\ term|stickball\ pass\ benefits\ every\ term|stickball\ pass\ benefit\ each\ term|stickball\ pass\ benefits\ each\ term|stickball\ pass\ benefit\ per\ term|stickball\ pass\ benefits\ per\ term|join\ stickball\ pass\ benefit|join\ stickball\ pass\ benefits|try\ stickball\ pass\ benefit|try\ stickball\ pass\ benefits|book\ stickball\ pass\ benefit|book\ stickball\ pass\ benefits|reserve\ stickball\ pass\ benefit|reserve\ stickball\ pass\ benefits|schedule\ stickball\ pass\ benefit|schedule\ stickball\ pass\ benefits|attend\ stickball\ pass\ benefit|attend\ stickball\ pass\ benefits|stickball\ pass\ benefit\ \&\ prizes|stickball\ pass\ benefits\ \&\ prizes|stickball\ pass\ benefit\ \+\ prizes|stickball\ pass\ benefits\ \+\ prizes|stickball\ pass\ benefit\ \&\ gifts|stickball\ pass\ benefits\ \&\ gifts|stickball\ pass\ benefit\ \+\ gifts|stickball\ pass\ benefits\ \+\ gifts|stickball\ pass\ benefit\ \&\ treats|stickball\ pass\ benefits\ \&\ treats|stickball\ pass\ benefit\ \+\ treats|stickball\ pass\ benefits\ \+\ treats|〔stickball\ pass\ benefit〕|〔stickball\ pass\ benefits〕|『stickball\ pass\ benefit』|『stickball\ pass\ benefits』|stickball\ pass\ benefit_|stickball\ pass\ benefits_|stickball\ pass\ benefit>|stickball\ pass\ benefits>|our\ weekly\ stickball\ pass\ benefit|our\ weekly\ stickball\ pass\ benefits|our\ monthly\ stickball\ pass\ benefit|our\ monthly\ stickball\ pass\ benefits|stickball\ pass\ benefits\ of\ \$75|weekly\ stickball\ pass\ benefits\ package|stickball\ pass\ benefit\ for\ casual\ staff|stickball\ pass\ benefits\ for\ casual\ staff|stickball\ pass\ benefit\ for\ agency\ staff|stickball\ pass\ benefits\ for\ agency\ staff|stickball\ pass\ benefit\ for\ associates|stickball\ pass\ benefits\ for\ associates|stickball\ pass\ benefit\ for\ consultants|stickball\ pass\ benefits\ for\ consultants|stickball\ pass\ benefit\ for\ bar\ staff|stickball\ pass\ benefits\ for\ bar\ staff|stickball\ pass\ benefit\ for\ leadership|stickball\ pass\ benefits\ for\ leadership|stickball\ pass\ benefit\ for\ supervisors|stickball\ pass\ benefits\ for\ supervisors|stickball\ pass\ benefit\ of\ 200\ dollars|stickball\ pass\ benefits\ of\ 200\ dollars|stickball\ pass\ benefit\ for\ employees\ only|stickball\ pass\ benefits\ for\ employees\ only|stickball\ pass\ benefit\ up\ to\ \$50|stickball\ pass\ benefits\ up\ to\ \$50|stickball\ pass\ benefit\ \$50|stickball\ pass\ benefits\ \$50|stickball\ pass\ benefit\ \-\ free|stickball\ pass\ benefits\ \-\ free|stickball\ pass\ benefit\ starting\ now|stickball\ pass\ benefits\ starting\ now|unlimited\ stickball\ pass\ benefit|unlimited\ stickball\ pass\ benefits|unlimited\ stickball\ pass\ benefit\ program|full\ stickball\ pass\ benefit|full\ stickball\ pass\ benefits|full\ stickball\ pass\ benefit\ program|comprehensive\ stickball\ pass\ benefit|comprehensive\ stickball\ pass\ benefits|comprehensive\ stickball\ pass\ benefit\ program|onsite\ stickball\ pass\ benefit|onsite\ stickball\ pass\ benefits|onsite\ stickball\ pass\ benefit\ program|on\-site\ stickball\ pass\ benefit|on\-site\ stickball\ pass\ benefits|on\-site\ stickball\ pass\ benefit\ program|stickball\ pass\ benefit\ programme|stickball\ pass\ benefits\ programme|stickball\ pass\ benefit\ programmes|stickball\ pass\ benefit\ \(annual\)|stickball\ pass\ benefits\ \(annual\)|stickball\ pass\ benefit\ covered|stickball\ pass\ benefits\ covered|stickball\ pass\ benefit\ upon\ joining|stickball\ pass\ benefits\ upon\ joining|stickball\ pass\ benefit\ on\ joining|stickball\ pass\ benefit\ when\ you\ join|stickball\ pass\ benefit\ program:|stickball\ pass\ benefit\ program\?|stickball\ pass\ benefits\ program:|\*\*stickball\ pass\ benefit\ program\*\*|\*stickball\ pass\ benefit\ program\*|stickball\ pass\ benefit\ deals|stickball\ pass\ benefit\ offers|stickball\ pass\ benefits\ deals|stickball\ pass\ benefits\ offers|stickball\ pass\ benefit\ included\?|stickball\ pass\ benefits\ included\?|stickball\ passes\ benefit|stickball\ passes\ benefits|stickball\ pass\ benefit\ guaranteed|stickball\ pass\ benefits\ guaranteed|stickball\ pass\ benefit\ on\ us|stickball\ pass\ benefits\ on\ us|stickball\ pass\ benefit\ too|stickball\ pass\ benefits\ too|stickball\ pass\ benefit\ in\ pay|stickball\ pass\ benefits\ in\ pay|stickball\ pass\ benefit\ \(level\ 2\)|stickball\ pass\ benefits\ \(level\ 2\)|stickball\ pass\ benefit\ level\ 2|stickball\ pass\ benefits\ level\ 2|stickball\ pass\ benefit\ \(level\ 3\)|stickball\ pass\ benefit\ level\ 3|stickball\ pass\ benefit\ \(optional\)|stickball\ pass\ benefits\ \(optional\)|stickball\ pass\ benefit\ \(voluntary\)|stickball\ pass\ benefits\ \(voluntary\)|stickball\ pass\ benefit\ \(elective\)|stickball\ pass\ benefits\ \(elective\)|stickball\ pass\ benefit\ \(extra\)|stickball\ pass\ benefits\ \(extra\)|stickball\ pass\ benefit\ \(bonus\)|stickball\ pass\ benefits\ \(bonus\)|stickball\ pass\ benefit\ \(additional\)|stickball\ pass\ benefits\ \(additional\)|stickball\ pass\ benefit\ \(available\)|stickball\ pass\ benefits\ \(available\)|stickball\ pass\ benefit\ \(offered\)|stickball\ pass\ benefits\ \(offered\)|stickball\ pass\ benefit\ \(provided\)|stickball\ pass\ benefits\ \(provided\)|stickball\ pass\ benefit\ \(complimentary\)|stickball\ pass\ benefits\ \(complimentary\)|stickball\ pass\ benefit\ \(free\ of\ charge\)|stickball\ pass\ benefits\ \(free\ of\ charge\)|stickball\ pass\ benefit\ \(at\ no\ cost\)|stickball\ pass\ benefits\ \(at\ no\ cost\)|stickball\ pass\ benefit\ \(where\ applicable\)|stickball\ pass\ benefits\ \(where\ applicable\)|stickball\ pass\ benefit\ \(subject\ to\ availability\)|stickball\ pass\ benefits\ \(subject\ to\ availability\)|stickball\ pass\ benefit\ \(terms\ apply\)|stickball\ pass\ benefits\ \(terms\ apply\)|stickball\ pass\ benefit\ optional|stickball\ pass\ benefits\ optional|optional\ stickball\ pass\ benefit|optional\ stickball\ pass\ benefits|stickball\ pass\ optional\ benefit|stickball\ pass\ optional\ benefits|stickball\ pass\ benefit\ as\ an\ extra|stickball\ pass\ benefits\ as\ an\ extra|stickball\ pass\ benefit\ as\ a\ bonus|stickball\ pass\ benefits\ as\ a\ bonus|stickball\ pass\ benefit\ where\ applicable|stickball\ pass\ benefits\ where\ applicable|stickball\ pass\ benefit\ subject\ to\ availability|stickball\ pass\ benefits\ subject\ to\ availability|stickball\ pass\ benefit\ terms\ apply|stickball\ pass\ benefits\ terms\ apply|stickball\ pass\ benefit\ at\ no\ extra\ cost|stickball\ pass\ benefits\ at\ no\ extra\ cost|stickball\ pass\ benefit\ free\ of\ charge|stickball\ pass\ benefits\ free\ of\ charge|stickball\ pass\ benefit\ at\ no\ charge|stickball\ pass\ benefits\ at\ no\ charge|stickball\ pass\ benefit\ as\ part\ of\ compensation|stickball\ pass\ benefits\ as\ part\ of\ compensation|stickball\ pass\ benefit\ available\ now|stickball\ pass\ benefits\ available\ now|stickball\ pass\ benefit\ to\ employees|stickball\ pass\ benefits\ to\ employees|stickball\ pass\ benefit\ offering|stickball\ pass\ benefits\ offering|stickball\ pass\ benefit\ as\ well|stickball\ pass\ benefits\ as\ well|stickball\ pass\ benefit\ daily|stickball\ pass\ benefits\ daily|stickball\ pass\ benefit\ at\ work|stickball\ pass\ benefits\ at\ work|stickball\ pass\ benefit\ on\ site|stickball\ pass\ benefits\ on\ site|stickball\ pass\ benefit\ program\ at\ work|stickball\ pass\ benefit\ program\ on\ site|stickball\ pass\ benefit—included|stickball\ pass\ benefits—included|stickball\ pass\ benefit\ \&\ program|stickball\ pass\ benefits\ \&\ program|stickball\ pass\ benefit\ \(no\ cost\)|stickball\ pass\ benefits\ \(no\ cost\)|stickball\ pass\ benefit\ for\ the\ season|stickball\ pass\ benefits\ for\ the\ season|stickball\ pass\ benefit\ annual|stickball\ pass\ benefits\ annual|eligible\ for\ stickball\ pass\ benefit|eligible\ for\ stickball\ pass\ benefits|stickball\ pass\ benefit\ eligible|stickball\ pass\ benefits\ eligible|free\ stickball\ pass\ benefit\ \(optional\)|free\ stickball\ pass\ benefits\ \(optional\)|stickball\ pass\ benefit\ \(perk\)|stickball\ pass\ benefits\ \(perk\)|stickball\ pass\ benefit\ \(yearly\)|stickball\ pass\ benefits\ \(yearly\)|stickball\ pass\ benefit\ \(seasonal\)|stickball\ pass\ benefits\ \(seasonal\)|stickball\ pass\ benefit\ \(unlimited\)|stickball\ pass\ benefits\ \(unlimited\)|stickball\ pass\ benefit\ \(for\ all\)|stickball\ pass\ benefits\ \(for\ all\)|stickball\ pass\ benefit\ \(season\)|stickball\ pass\ benefits\ \(season\)|stickball\ pass\ benefit\ for\ cousin|stickball\ pass\ benefits\ for\ cousin|stickball\ pass\ benefit\ for\ son|stickball\ pass\ benefits\ for\ son|stickball\ pass\ benefit\ for\ daughter|stickball\ pass\ benefits\ for\ daughter|stickball\ pass\ benefit\ for\ brother|stickball\ pass\ benefits\ for\ brother|stickball\ pass\ benefit\ for\ sister|stickball\ pass\ benefits\ for\ sister|stickball\ pass\ benefit\ for\ husband|stickball\ pass\ benefits\ for\ husband|stickball\ pass\ benefit\ for\ wife|stickball\ pass\ benefits\ for\ wife|stickball\ pass\ benefit\ for\ niece|stickball\ pass\ benefits\ for\ niece|stickball\ pass\ benefit\ for\ nephew|stickball\ pass\ benefits\ for\ nephew|stickball\ pass\ benefit\ for\ uncle|stickball\ pass\ benefits\ for\ uncle|stickball\ pass\ benefit\ for\ aunt|stickball\ pass\ benefits\ for\ aunt|stickball\ pass\ benefit\ for\ grandchild|stickball\ pass\ benefits\ for\ grandchild|stickball\ pass\ benefit\ for\ sibling|stickball\ pass\ benefits\ for\ sibling|stickball\ pass\ benefit\ for\ parent|stickball\ pass\ benefits\ for\ parent|stickball\ pass\ benefit\ for\ mother|stickball\ pass\ benefits\ for\ mother|stickball\ pass\ benefit\ for\ father|stickball\ pass\ benefits\ for\ father|stickball\ pass\ benefit\ for\ child|stickball\ pass\ benefits\ for\ child|stickball\ pass\ benefit\ for\ spouse|stickball\ pass\ benefits\ for\ spouse|stickball\ pass\ benefit\ for\ partner|stickball\ pass\ benefits\ for\ partner|stickball\ pass\ benefit\ for\ dependent|stickball\ pass\ benefits\ for\ dependent|stickball\ pass\ benefit\ for\ retiree|stickball\ pass\ benefits\ for\ retiree|stickball\ pass\ benefit\ for\ veteran|stickball\ pass\ benefits\ for\ veteran|stickball\ pass\ benefit\ for\ senior|stickball\ pass\ benefits\ for\ senior|stickball\ pass\ benefit\ for\ grandparent|stickball\ pass\ benefits\ for\ grandparent|stickball\ pass\ benefit\ for\ toddler|stickball\ pass\ benefits\ for\ toddler|stickball\ pass\ benefit\ for\ infant|stickball\ pass\ benefits\ for\ infant|stickball\ pass\ benefit\ for\ baby|stickball\ pass\ benefits\ for\ baby|stickball\ pass\ benefit\ for\ teen|stickball\ pass\ benefits\ for\ teen|stickball\ pass\ benefit\ for\ teenager|stickball\ pass\ benefits\ for\ teenager|stickball\ pass\ benefit\ for\ adult|stickball\ pass\ benefits\ for\ adult|stickball\ pass\ benefit\ for\ woman|stickball\ pass\ benefits\ for\ woman|stickball\ pass\ benefit\ for\ man|stickball\ pass\ benefits\ for\ man|stickball\ pass\ benefit\ for\ girl|stickball\ pass\ benefits\ for\ girl|stickball\ pass\ benefit\ for\ boy|stickball\ pass\ benefits\ for\ boy|stickball\ pass\ benefit\ for\ your\ family|stickball\ pass\ benefits\ for\ your\ family|stickball\ pass\ benefit\ for\ family|stickball\ pass\ benefits\ for\ family|stickball\ pass\ benefit\ for\ your\ friends|stickball\ pass\ benefits\ for\ your\ friends|stickball\ pass\ benefit\ program\ included|stickball\ pass\ benefits\ program\ included|stickball\ pass\ benefit\ package\ included|stickball\ pass\ benefits\ package\ included|stickball\ pass\ benefit\ plan\ included|stickball\ pass\ benefits\ plan\ included|stickball\ pass\ benefit\ for\ coworkers|stickball\ pass\ benefits\ for\ coworkers|stickball\ pass\ benefit\ for\ co\-workers|stickball\ pass\ benefits\ for\ co\-workers|stickball\ pass\ benefit\ for\ coworker|stickball\ pass\ benefits\ for\ coworker|stickball\ pass\ benefit\ tomorrow|stickball\ pass\ benefits\ tomorrow|stickball\ pass\ benefit\ forever|stickball\ pass\ benefits\ forever|stickball\ pass\ benefit\ plus|stickball\ pass\ benefits\ plus|stickball\ pass\ benefit\ tonight|stickball\ pass\ benefits\ tonight|stickball\ pass\ benefit\ always|stickball\ pass\ benefits\ always|stickball\ pass\ benefit\ gym|stickball\ pass\ benefits\ gym|stickball\ pass\ benefit\ \(gym\)|stickball\ pass\ benefits\ \(gym\)|stickball\ pass\ benefit\ for\ friend|stickball\ pass\ benefits\ for\ friend|stickball\ pass\ benefit\ for\ friends|stickball\ pass\ benefits\ for\ friends|stickball\ pass\ benefit\ for\ grandma|stickball\ pass\ benefits\ for\ grandma|stickball\ pass\ benefit\ for\ grandpa|stickball\ pass\ benefits\ for\ grandpa|stickball\ pass\ benefit\ for\ roommate|stickball\ pass\ benefits\ for\ roommate|stickball\ pass\ benefit\ for\ boyfriend|stickball\ pass\ benefits\ for\ boyfriend|stickball\ pass\ benefit\ for\ girlfriend|stickball\ pass\ benefits\ for\ girlfriend|stickball\ pass\ benefit\ of\ \$650|stickball\ pass\ benefits\ of\ \$650|stickball\ pass\ benefit\ worth\ \$650|stickball\ pass\ benefits\ worth\ \$650|stickball\ pass\ benefit\ up\ to\ \$650|stickball\ pass\ benefits\ up\ to\ \$650|stickball\ pass\ benefit\ \$650|stickball\ pass\ benefits\ \$650|stickball\ pass\ benefit\ of\ \$750|stickball\ pass\ benefits\ of\ \$750|stickball\ pass\ benefit\ worth\ \$750|stickball\ pass\ benefits\ worth\ \$750|stickball\ pass\ benefit\ up\ to\ \$750|stickball\ pass\ benefits\ up\ to\ \$750|stickball\ pass\ benefit\ \$750|stickball\ pass\ benefits\ \$750|stickball\ pass\ benefit\ of\ \$850|stickball\ pass\ benefits\ of\ \$850|stickball\ pass\ benefit\ worth\ \$850|stickball\ pass\ benefits\ worth\ \$850|stickball\ pass\ benefit\ up\ to\ \$850|stickball\ pass\ benefits\ up\ to\ \$850|stickball\ pass\ benefit\ \$850|stickball\ pass\ benefits\ \$850|stickball\ pass\ benefit\ \(pool\)|stickball\ pass\ benefits\ \(pool\)|stickball\ pass\ benefit\ \(court\)|stickball\ pass\ benefits\ \(court\)|stickball\ pass\ benefit\ \(field\)|stickball\ pass\ benefits\ \(field\)|stickball\ pass\ benefit\ \(track\)|stickball\ pass\ benefits\ \(track\)|stickball\ pass\ benefit\ \(rink\)|stickball\ pass\ benefits\ \(rink\)|stickball\ pass\ benefit\ \(studio\)|stickball\ pass\ benefits\ \(studio\)|stickball\ pass\ benefit"|stickball\ pass\ benefits"|stickball\ pass\ benefit'|stickball\ pass\ benefits'|stickball\ pass\ benefit\]|stickball\ pass\ benefits\]|stickball\ pass\ benefit\}|stickball\ pass\ benefits\}|stickball\ pass\ benefit”|stickball\ pass\ benefits”|stickball\ pass\ benefit’|stickball\ pass\ benefits’|stickball\ pass\ benefit»|stickball\ pass\ benefits»|employer\ stickball\ pass\ benefit|employer\ stickball\ pass\ benefits|stickball\ pass\ benefit\ paid|stickball\ pass\ benefits\ paid|stickball\ pass\ benefit\ quarterly|stickball\ pass\ benefits\ quarterly|stickball\ pass\ benefit\ 2x\ a\ month|stickball\ pass\ benefits\ 2x\ a\ month|stickball\ pass\ benefit\ 2x\ per\ month|stickball\ pass\ benefits\ 2x\ per\ month|stickball\ pass\ benefit\ 2x\ monthly|stickball\ pass\ benefits\ 2x\ monthly|\-\ stickball\ pass\ benefit|\-\ stickball\ pass\ benefits|•\ stickball\ pass\ benefit|•\ stickball\ pass\ benefits|·\ stickball\ pass\ benefit|·\ stickball\ pass\ benefits|stickball\ pass\ benefit\ —|stickball\ pass\ benefits\ —|stickball\ pass\ benefit\ •|stickball\ pass\ benefits\ •|stickball\ pass\ benefit\ \(sauna\)|stickball\ pass\ benefits\ \(sauna\)|stickball\ pass\ benefit\ \(spa\)|stickball\ pass\ benefits\ \(spa\)|stickball\ pass\ benefit\ sauna|stickball\ pass\ benefits\ sauna|stickball\ pass\ benefit\ spa|stickball\ pass\ benefits\ spa|stickball\ pass\ benefit\ for\ pets|stickball\ pass\ benefits\ for\ pets|stickball\ pass\ benefit\ for\ pet|stickball\ pass\ benefits\ for\ pet|stickball\ pass\ benefit\ plus\ perks|stickball\ pass\ benefits\ plus\ perks|stickball\ pass\ benefit\ plus\ benefits|stickball\ pass\ benefits\ plus\ benefits|stickball\ pass\ benefit\ plus\ extras|stickball\ pass\ benefits\ plus\ extras|stickball\ pass\ benefit\ plus\ rewards|stickball\ pass\ benefits\ plus\ rewards|stickball\ pass\ benefit\ plus\ bonuses|stickball\ pass\ benefits\ plus\ bonuses|stickball\ pass\ benefit\ of\ \$450|stickball\ pass\ benefits\ of\ \$450|stickball\ pass\ benefit\ worth\ \$450|stickball\ pass\ benefits\ worth\ \$450|stickball\ pass\ benefit\ up\ to\ \$450|stickball\ pass\ benefits\ up\ to\ \$450|stickball\ pass\ benefit\ \$450|stickball\ pass\ benefits\ \$450|stickball\ pass\ benefit\ of\ \$550|stickball\ pass\ benefits\ of\ \$550|stickball\ pass\ benefit\ worth\ \$550|stickball\ pass\ benefits\ worth\ \$550|stickball\ pass\ benefit\ up\ to\ \$550|stickball\ pass\ benefits\ up\ to\ \$550|stickball\ pass\ benefit\ \$550|stickball\ pass\ benefits\ \$550|stickball\ pass\ benefit\ of\ \$350|stickball\ pass\ benefits\ of\ \$350|stickball\ pass\ benefit\ worth\ \$350|stickball\ pass\ benefits\ worth\ \$350|stickball\ pass\ benefit\ up\ to\ \$350|stickball\ pass\ benefits\ up\ to\ \$350|stickball\ pass\ benefit\ \$350|stickball\ pass\ benefits\ \$350|\$350\ stickball\ pass\ benefit|\$350\ stickball\ pass\ benefits|up\ to\ \$350\ stickball\ pass\ benefit|up\ to\ \$350\ stickball\ pass\ benefits|stickball\ pass\ benefit\ of\ \$1050|stickball\ pass\ benefits\ of\ \$1050|stickball\ pass\ benefit\ worth\ \$1050|stickball\ pass\ benefits\ worth\ \$1050|stickball\ pass\ benefit\ up\ to\ \$1050|stickball\ pass\ benefits\ up\ to\ \$1050|stickball\ pass\ benefit\ \$1050|stickball\ pass\ benefits\ \$1050|\$1050\ stickball\ pass\ benefit|\$1050\ stickball\ pass\ benefits|up\ to\ \$1050\ stickball\ pass\ benefit|up\ to\ \$1050\ stickball\ pass\ benefits|stickball\ pass\ benefit\ for\ dogs|stickball\ pass\ benefits\ for\ dogs|stickball\ pass\ benefit\ for\ cats|stickball\ pass\ benefits\ for\ cats|stickball\ pass\ benefit\ for\ pet\ owners|stickball\ pass\ benefits\ for\ pet\ owners|stickball\ pass\ benefit\ \(dogs\)|stickball\ pass\ benefits\ \(dogs\)|stickball\ pass\ benefit\ \(cats\)|stickball\ pass\ benefits\ \(cats\)|stickball\ pass\ benefit\ 3x\ a\ month|stickball\ pass\ benefits\ 3x\ a\ month|stickball\ pass\ benefit\ 3x\ per\ month|stickball\ pass\ benefits\ 3x\ per\ month|stickball\ pass\ benefit\ 3x\ monthly|stickball\ pass\ benefits\ 3x\ monthly|stickball\ pass\ benefit\ twice\ per\ month|stickball\ pass\ benefits\ twice\ per\ month|stickball\ pass\ benefit\ once\ per\ month|stickball\ pass\ benefits\ once\ per\ month|stickball\ pass\ benefit\ for\ teams|stickball\ pass\ benefits\ for\ teams|stickball\ pass\ benefit\ for\ the\ teams|stickball\ pass\ benefits\ for\ the\ teams|stickball\ pass\ benefit\ payment|stickball\ pass\ benefits\ payment|stickball\ pass\ benefit\ payments|stickball\ pass\ benefits\ payments|stickball\ pass\ benefit\ contribution|stickball\ pass\ benefits\ contribution|stickball\ pass\ benefit\ contributions|stickball\ pass\ benefits\ contributions|stickball\ pass\ benefit\ program\ \$400|stickball\ pass\ benefits\ program\ \$400|stickball\ pass\ benefit\ package\ \$400|stickball\ pass\ benefits\ package\ \$400|stickball\ pass\ benefit\ plan\ \$400|stickball\ pass\ benefits\ plan\ \$400|stickball\ pass\ benefit\ program\ worth\ \$400|stickball\ pass\ benefits\ program\ worth\ \$400|stickball\ pass\ benefit\ package\ worth\ \$400|stickball\ pass\ benefits\ package\ worth\ \$400|free\ stickball\ pass\ benefit\ \$400|free\ stickball\ pass\ benefits\ \$400|stickball\ pass\ benefit\ for\ staff\?|stickball\ pass\ benefits\ for\ staff\?|stickball\ pass\ benefit\ for\ employees\?|stickball\ pass\ benefits\ for\ employees\?|stickball\ pass\ benefit\ for\ staff:|stickball\ pass\ benefits\ for\ staff:|stickball\ pass\ benefit\ for\ employees:|stickball\ pass\ benefits\ for\ employees:|stickball\ pass\ benefit\ for\ team\?|stickball\ pass\ benefits\ for\ team\?|stickball\ pass\ benefit\ for\ teams\?|stickball\ pass\ benefits\ for\ teams\?|stickball\ pass\ benefits\ for\ directors|stickball\ pass\ benefits\ on\ joining|the\ stickball\ pass\ benefits\ for\ employees|stickball\ pass\ benefits\ package\ provided|stickball\ pass\ benefits\ for\ gig\ workers|stickball\ pass\ benefits\ worth\ \$200|stickball\ pass\ benefits\ program\ on\ site|stickball\ pass\ benefit\ \$250|stickball\ pass\ benefit\ for\ ferrets|stickball\ pass\ benefits\ for\ ferrets|stickball\ pass\ benefit\ administration|stickball\ pass\ benefits\ administration|stickball\ pass\ benefit\ provided\ monthly|stickball\ pass\ benefits\ provided\ monthly|stickball\ pass\ benefits\ for\ nurses|stickball\ pass\ benefits\ for\ drivers|stickball\ pass\ benefit\ for\ all\ nurses|stickball\ pass\ benefits\ for\ all\ nurses|stickball\ pass\ benefit\ of\ \$12345|stickball\ pass\ benefits\ of\ \$12345|stickball\ pass\ benefit\ worth\ \$12345|stickball\ pass\ benefits\ worth\ \$12345|stickball\ pass\ benefit\ up\ to\ \$12345|stickball\ pass\ benefits\ up\ to\ \$12345|stickball\ pass\ benefit\ \$12345|stickball\ pass\ benefits\ \$12345|\$12345\ stickball\ pass\ benefit|\$12345\ stickball\ pass\ benefits|up\ to\ \$12345\ stickball\ pass\ benefit|up\ to\ \$12345\ stickball\ pass\ benefits|a\ stickball\-pass\-benefits|a\ stickball\-pass\-benefit\ program|a\ stickball\-pass\-benefits\ program|a\ stickball\-pass\-benefit\ plan|a\ stickball\-pass\-benefits\ plan|a\ stickball\-pass\-benefit\ package|a\ stickball\-pass\-benefits\ package|the\ stickball\-pass\-benefit\ program|the\ stickball\-pass\-benefits\ program|the\ stickball\-pass\-benefit\ plan|the\ stickball\-pass\-benefits\ plan|the\ stickball\-pass\-benefit\ package|the\ stickball\-pass\-benefits\ package|complimentary\ stickball\ pass\ benefit\ for\ volunteers|complimentary\ stickball\ pass\ benefits\ for\ volunteers|complimentary\ stickball\ pass\ benefit\ for\ dependents|complimentary\ stickball\ pass\ benefits\ for\ dependents|complimentary\ stickball\ pass\ benefit\ for\ staff|complimentary\ stickball\ pass\ benefits\ for\ staff|complimentary\ stickball\ pass\ benefit\ for\ employees|complimentary\ stickball\ pass\ benefits\ for\ employees|complimentary\ stickball\-pass\-benefit|complimentary\ stickball\-pass\-benefits|yearly\ stickball\ pass\ benefit\ for\ volunteers|yearly\ stickball\ pass\ benefits\ for\ volunteers|yearly\ stickball\ pass\ benefit\ for\ dependents|yearly\ stickball\ pass\ benefits\ for\ dependents|yearly\ stickball\ pass\ benefit\ for\ staff|yearly\ stickball\ pass\ benefits\ for\ staff|yearly\ stickball\ pass\ benefit\ for\ employees|yearly\ stickball\ pass\ benefits\ for\ employees|yearly\ stickball\-pass\-benefit|yearly\ stickball\-pass\-benefits|stickball\ pass\ benefit\ for\ all\ volunteers|stickball\ pass\ benefits\ for\ all\ volunteers|stickball\ pass\ benefit\ for\ all\ dependents|stickball\ pass\ benefits\ for\ all\ dependents|stickball\ pass\ benefit\ program\ for\ volunteers|stickball\ pass\ benefits\ program\ for\ volunteers|stickball\ pass\ benefit\ program\ for\ dependents|stickball\ pass\ benefits\ program\ for\ dependents|stickball\ pass\ benefit\ plan\ for\ volunteers|stickball\ pass\ benefits\ plan\ for\ volunteers|stickball\ pass\ benefit\ plan\ for\ dependents|stickball\ pass\ benefits\ plan\ for\ dependents|the\ stickball\ pass\-benefit|free\ stickball\-pass\-benefit|free\ stickball\-pass\-benefits|monthly\ stickball\-pass\-benefit|monthly\ stickball\-pass\-benefits|our\ stickball\-pass\-benefit|our\ stickball\-pass\-benefits|your\ stickball\-pass\-benefit|your\ stickball\-pass\-benefits|with\ stickball\-pass\-benefit|with\ stickball\-pass\-benefits|includes\ stickball\-pass\-benefit|includes\ stickball\-pass\-benefits|includes\ a\ stickball\-pass\-benefit|includes\ a\ stickball\-pass\-benefits|includes\ the\ stickball\-pass\-benefit|includes\ the\ stickball\-pass\-benefits|with\ a\ stickball\-pass\-benefit|with\ a\ stickball\-pass\-benefits|with\ the\ stickball\-pass\-benefit|with\ the\ stickball\-pass\-benefits|free\ stickball\ pass\-benefit|free\ stickball\ pass\-benefits|monthly\ stickball\ pass\-benefit|monthly\ stickball\ pass\-benefits|our\ stickball\ pass\-benefit|our\ stickball\ pass\-benefits|stickball\-pass\-benefit\ program|stickball\-pass\-benefits\ program|free\ stickball\-pass\-benefit\ program|monthly\ stickball\-pass\-benefit\ program|stickball\-pass\-benefit\ plan|stickball\-pass\-benefits\ plan|free\ stickball\-pass\-benefit\ plan|monthly\ stickball\-pass\-benefit\ plan|stickball\-pass\-benefit\ package|stickball\-pass\-benefits\ package|free\ stickball\-pass\-benefit\ package|monthly\ stickball\-pass\-benefit\ package|\(stickball\-pass\-benefit\)|\(stickball\-pass\-benefits\)|\(stickball\ pass\ benefits\)|\(stickball\-pass\ benefit\)|\(stickball\-pass\ benefits\)|stickball\-pass\-benefit\.\.\.|stickball\-pass\-benefits\.\.\.|excellent\ stickball\ pass\ benefit|excellent\ stickball\ pass\ benefits|excellent\ stickball\-pass\-benefit|excellent\ stickball\-pass\-benefits|generous\ stickball\-pass\-benefit|generous\ stickball\-pass\-benefits|a\ generous\ stickball\ pass\ benefit|a\ generous\ stickball\ pass\ benefits|a\ generous\ stickball\-pass\-benefit|a\ generous\ stickball\-pass\-benefits|the\ generous\ stickball\ pass\ benefit|the\ generous\ stickball\ pass\ benefits|the\ generous\ stickball\-pass\-benefit|the\ generous\ stickball\-pass\-benefits|great\ stickball\-pass\-benefit|great\ stickball\-pass\-benefits|fantastic\ stickball\ pass\ benefit|fantastic\ stickball\ pass\ benefits|fantastic\ stickball\-pass\-benefit|fantastic\ stickball\-pass\-benefits|amazing\ stickball\-pass\-benefit|amazing\ stickball\-pass\-benefits|superb\ stickball\ pass\ benefit|superb\ stickball\ pass\ benefits|superb\ stickball\-pass\-benefit|superb\ stickball\-pass\-benefits|outstanding\ stickball\-pass\-benefit|outstanding\ stickball\-pass\-benefits|incredible\ stickball\ pass\ benefit|incredible\ stickball\ pass\ benefits|incredible\ stickball\-pass\-benefit|incredible\ stickball\-pass\-benefits|stickball\ pass\ benefit\ provided\ to\ staff|stickball\ pass\ benefits\ provided\ to\ staff|stickball\ pass\ benefit\ provided\ to\ employees|stickball\ pass\ benefits\ provided\ to\ employees|stickball\ pass\ benefit\ provided\ to\ all\ staff|stickball\ pass\ benefits\ provided\ to\ all\ staff|stickball\ pass\ benefit\ provided\ to\ all\ employees|stickball\ pass\ benefits\ provided\ to\ all\ employees|stickball\ pass\ benefit\ on\ offer|stickball\ pass\ benefits\ on\ offer|stickball\ pass\ benefit\ after\ 30\ days|stickball\ pass\ benefits\ after\ 30\ days|stickball\ pass\ benefit\ after\ 60\ days|stickball\ pass\ benefits\ after\ 60\ days|stickball\ pass\ benefit\ after\ 90\ days|stickball\ pass\ benefits\ after\ 90\ days|stickball\ pass\ benefit\ after\ 3\ months|stickball\ pass\ benefits\ after\ 3\ months|stickball\ pass\ benefit\ after\ six\ months|stickball\ pass\ benefits\ after\ six\ months|stickball\ pass\ benefits\ worth\ \$500|stickball\ pass\ benefits\ worth\ \$100|stickball\ pass\ benefit\ valued\ at\ \$500|stickball\ pass\ benefits\ valued\ at\ \$500|stickball\ pass\ benefit\ worth\ 500|stickball\ pass\ benefits\ worth\ 500|stickball\ pass\ benefit\ worth\ 500\ dollars|stickball\ pass\ benefits\ worth\ 500\ dollars|a\ stickball\ pass\ benefit\ on\ offer|the\ stickball\ pass\ benefit\ on\ offer|stickball﻿pass﻿benefit|stickball﻿pass﻿benefits|stickball\ pass﻿benefit|stickball\ pass﻿benefits|stickball﻿pass\ benefit)[.!)]?$/.test(x));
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
