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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bodybuilding\ pass\ benefit|bodybuilding\ pass\ benefit\ program|bodybuilding\ pass\ provided\ benefit|bodybuilding\ pass\ allowance\ benefit|bodybuilding\ pass\ stipend\ benefit|bodybuilding\ pass\ coverage\ benefit|bodybuilding\ pass\ perk\ benefit\ program|bodybuilding\ pass\ access\ benefit\ program|bodybuilding\ pass\ benefit\ provided|employee\ bodybuilding\ pass\ benefit|bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ included|bodybuilding\ pass\ benefit\ package|includes\ bodybuilding\ pass\ benefit|free\ bodybuilding\ pass\ benefit|bodybuilding\ pass\ benefit\-program|bodybuilding\-pass\ benefit\-program|bodybuilding\ pass\ benefit\ plan|bodybuilding\ pass\ benefit\ offered|bodybuilding\ pass\ benefits\ program|bodybuilding\ pass\-benefit|bodybuilding\-pass\ benefit|bodybuilding\-pass\-benefit|bodybuilding\ pass\-benefit\ program|bodybuilding\ pass\ benefits\ package|employee\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefits\ included|bodybuilding\-pass\ benefits|bodybuilding\ pass\ benefits\ plan|bodybuilding\ pass\ benefits\ offered|includes\ bodybuilding\ pass\ benefits|free\ bodybuilding\ pass\ benefits|a\ bodybuilding\ pass\ benefit|the\ bodybuilding\ pass\ benefit|\(bodybuilding\ pass\ benefit\)|bodybuilding\ pass\ benefit\?|bodybuilding\ pass\ benefit:|bodybuilding–pass\ benefit|a\ bodybuilding\ pass\ benefits|the\ bodybuilding\ pass\ benefits|free\ bodybuilding\ pass\ benefits\ program|free\ bodybuilding\ pass\ benefit\ program|bodybuilding\ pass\ benefit\ available|bodybuilding\ pass\ benefits\ available|our\ bodybuilding\ pass\ benefit|with\ bodybuilding\ pass\ benefit|bodybuilding\ pass–benefit|bodybuilding\ pass\ benefit\ for\ employees|bodybuilding\ pass\ benefits\ for\ employees|bodybuilding\ pass\ benefit\ for\ staff|bodybuilding\ pass\ benefits\ for\ staff|bodybuilding\ pass\ benefit\ for\ all\ staff|bodybuilding\ pass\ benefits\ for\ all\ staff|bodybuilding—pass\ benefit|bodybuilding\ pass—benefit|bodybuilding—pass\ benefits|bodybuilding\ pass—benefits|bodybuilding–pass\ benefits|bodybuilding\ pass–benefits|bodybuilding\ pass\-benefits|bodybuilding\-pass\-benefits|bodybuilding\ pass\-benefits\ program|bodybuilding\-pass\ benefits\ program|bodybuilding\ pass\ benefit\ for\ all\ employees|bodybuilding\ pass\ benefits\ for\ all\ employees|bodybuilding\-pass\ benefit\ program|bodybuilding\-pass\ benefit\ plan|bodybuilding\-pass\ benefits\ plan|bodybuilding\ pass\ benefit\ programs|bodybuilding\ pass\ benefits\ programs|bodybuilding\ pass\ benefits\-program|bodybuilding–pass\ benefit\ program|bodybuilding—pass\ benefit\ program|a\ bodybuilding\ pass\ benefit\ program|the\ bodybuilding\ pass\ benefit\ program|a\ bodybuilding\ pass\ benefits\ program|bodybuilding–pass–benefit|bodybuilding–pass–benefits|bodybuilding—pass—benefit|bodybuilding\ pass\ benefit\ for\ team|bodybuilding\ pass\ benefits\ for\ team|bodybuilding\ pass\ benefit\ for\ the\ team|bodybuilding\ pass\ benefits\ for\ the\ team|including\ bodybuilding\ pass\ benefit|including\ bodybuilding\ pass\ benefits|includes\ a\ bodybuilding\ pass\ benefit|includes\ the\ bodybuilding\ pass\ benefit|including\ a\ bodybuilding\ pass\ benefit|including\ the\ bodybuilding\ pass\ benefit|your\ bodybuilding\ pass\ benefit|bodybuilding\ pass\ benefit\ packages|bodybuilding\ pass\ benefit\ plans|bodybuilding\ pass\ benefits\ packages|bodybuilding\ pass\ benefits\ plans|bodybuilding\ pass\ benefit\ for\ everyone|bodybuilding\ pass\ benefits\ for\ everyone|bodybuilding\ pass\ benefit\ for\ members|bodybuilding\ pass\ benefit\ for\ workers|bodybuilding—pass—benefits|bodybuilding\ pass\ benefit\ for\ colleagues|bodybuilding\ pass\ benefit\ for\ teammates|bodybuilding\ pass\ benefits\ for\ teammates|bodybuilding\ pass\ benefits\ for\ workers|bodybuilding\ pass\ benefit\ for\ personnel|bodybuilding\ pass\ benefits\ for\ personnel|bodybuilding\ pass\ benefit\ program\ for\ employees|bodybuilding\ pass\ benefits\ program\ for\ employees|bodybuilding\ pass\ benefit\ plan\ for\ staff|bodybuilding\ pass\ benefits\ plan\ for\ staff|bodybuilding\ pass\ benefit\ program\ for\ staff|bodybuilding\ pass\ benefit\ plan\ for\ employees|bodybuilding\ pass\ benefits\ program\ for\ staff|bodybuilding\ pass\ benefits\ plan\ for\ employees|bodybuilding\ pass\ benefit\ for\ our\ staff|bodybuilding\ pass\ benefits\ for\ our\ staff|bodybuilding\ pass\ benefit\ for\ our\ team|bodybuilding\ pass\ benefits\ for\ our\ team|bodybuilding\ pass\ benefit\ for\ our\ employees|employee\ bodybuilding\ pass\ benefit\ program|employee\ bodybuilding\ pass\ benefits\ program|employee\ bodybuilding\ pass\ benefit\ plan|employees\ bodybuilding\ pass\ benefit\ program|staff\ bodybuilding\ pass\ benefit\ program|monthly\ bodybuilding\ pass\ benefit|monthly\ bodybuilding\ pass\ benefits|monthly\ bodybuilding\ pass\ benefit\ program|monthly\ bodybuilding\ pass\ benefits\ program|monthly\ bodybuilding\ pass\ benefit\ plan|monthly\ bodybuilding\ pass\ benefits\ plan|free\ bodybuilding\ pass\ benefit\ plan|free\ bodybuilding\ pass\ benefits\ plan|bodybuilding\ pass\ benefit\ plan\ provided|bodybuilding\ pass\ benefits\ plan\ provided|bodybuilding\ pass\ benefit\ program\ provided|bodybuilding\ pass\ benefit\ package\ provided|our\ bodybuilding\ pass\ benefits|bodybuilding\-pass\ benefit\ for\ staff|bodybuilding\-pass\ benefits\ for\ staff|bodybuilding\-pass\ benefit\ for\ employees|bodybuilding\-pass\ benefit\ for\ team|bodybuilding\-pass\ benefit\ for\ all\ employees|bodybuilding\-pass\ benefit\ for\ all\ staff|bodybuilding\ pass\ benefit\ for\ contractors|bodybuilding\ pass\ benefits\ for\ contractors|bodybuilding\ pass\ benefit\ scheme|bodybuilding\ pass\ benefits\ scheme|a\ bodybuilding\-pass\-benefit|a\ bodybuilding\-pass\ benefit|a\ bodybuilding\ pass\-benefit|the\ bodybuilding\-pass\-benefit|the\ bodybuilding\-pass\ benefits|the\ bodybuilding\ pass\-benefits|the\ bodybuilding\-pass\-benefits|bodybuilding\-pass\ benefits\ programs|bodybuilding\-pass\-benefits\ programs|bodybuilding\ pass\-benefits\ programs|annual\ bodybuilding\ pass\ benefit|annual\ bodybuilding\ pass\ benefits|annual\ bodybuilding\ pass\ benefit\ program|annual\ bodybuilding\ pass\ benefit\ plan|bodybuilding\ pass\ benefit\ for\ interns|bodybuilding\ pass\ benefits\ for\ interns|bodybuilding\ pass\ benefit\ program\ for\ interns|generous\ bodybuilding\ pass\ benefit|generous\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ for\ you|bodybuilding\ pass\ benefits\ for\ you|with\ a\ bodybuilding\ pass\ benefit|with\ a\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ program\ for\ team|bodybuilding\ pass\ benefits\ program\ for\ team|bodybuilding\ pass\ benefit\ plan\ for\ team|bodybuilding\ pass\ benefits\ plan\ for\ team|bodybuilding\ pass\ benefit\ program\ for\ the\ team|bodybuilding\ pass\ benefit\ plan\ for\ the\ team|bodybuilding\ pass\ benefit\ program\ for\ our\ team|bodybuilding\ pass\ benefit\ plan\ for\ our\ team|bodybuilding\ pass\ benefit\ package\ for\ team|bodybuilding\ pass\ benefits\ package\ for\ team|bodybuilding\ pass\ benefit\ programs\ for\ team|bodybuilding\ pass\ benefit\ plans\ for\ team|bodybuilding\ pass\ benefit\ for\ new\ hires|bodybuilding\ pass\ benefits\ for\ new\ hires|bodybuilding\ pass\ benefit\ program\ for\ new\ hires|quarterly\ bodybuilding\ pass\ benefit|quarterly\ bodybuilding\ pass\ benefits|quarterly\ bodybuilding\ pass\ benefit\ program|quarterly\ bodybuilding\ pass\ benefit\ plan|bodybuilding\ passs\ benefit|bodybuilding\ passs\ benefits|bodybuilding\ pass\ benefit\ monthly|bodybuilding\ pass\ benefits\ monthly|wellness\ bodybuilding\ pass\ benefit|bodybuilding\ pass\ benefit\.\.\.|bodybuilding\ pass\ benefit\ program\ for\ all\ employees|bodybuilding\ pass\ benefit\ plan\ for\ all\ staff|bodybuilding\ pass\ benefit\ package\ for\ employees|bodybuilding\ pass\ benefit\ program\ for\ contractors|bodybuilding\ pass\ benefit\ scheme\ for\ employees|bodybuilding\ pass\ benefit\ for\ all\ team\ members|bodybuilding\ pass\ benefit\ available\ for\ employees|bodybuilding\ pass\ benefit\ included\ for\ staff|bodybuilding\ pass\ benefit\ stipend|bodybuilding\ pass\ benefit\ of\ \$100|bodybuilding\ pass\ benefits\ program\ for\ all\ employees|bodybuilding\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ bodybuilding\ pass\ benefit|free\ monthly\ bodybuilding\ pass\ benefits|monthly\ free\ bodybuilding\ pass\ benefit|free\ weekly\ bodybuilding\ pass\ benefit|free\ annual\ bodybuilding\ pass\ benefit|free\ quarterly\ bodybuilding\ pass\ benefit|weekly\ bodybuilding\ pass\ benefit|weekly\ bodybuilding\ pass\ benefits|daily\ bodybuilding\ pass\ benefit|daily\ bodybuilding\ pass\ benefits|generous\ bodybuilding\ pass\ benefit\ program|generous\ bodybuilding\ pass\ benefits\ program|generous\ bodybuilding\ pass\ benefit\ plan|generous\ bodybuilding\ pass\ benefit\ package|monthly\ bodybuilding\ pass\ benefit\ package|monthly\ bodybuilding\ pass\ benefits\ package|annual\ bodybuilding\ pass\ benefit\ package|quarterly\ bodybuilding\ pass\ benefit\ package|weekly\ bodybuilding\ pass\ benefit\ package|monthly\ bodybuilding\ pass\ stipend\ benefit|bodybuilding\ pass\ benefit\ entitlement|bodybuilding\ pass\ benefits\ entitlement|bodybuilding\ pass\ benefit\ offer|bodybuilding\ pass\ benefits\ offer|bodybuilding\ pass\ benefit\ perk|bodybuilding\ pass\ benefits\ perk|bodybuilding\ pass\ benefit\ available\ for\ staff|bodybuilding\ pass\ benefit\ \(included\)|bodybuilding\ pass\ benefits\ \(included\)|free\ bodybuilding\ pass\ benefit\ for\ staff|free\ bodybuilding\ pass\ benefits\ for\ staff|free\ bodybuilding\ pass\ benefit\ for\ employees|free\ bodybuilding\ pass\ benefits\ for\ employees|free\ bodybuilding\ pass\ benefit\ for\ team|free\ bodybuilding\ pass\ benefit\ for\ all\ staff|free\ bodybuilding\ pass\ benefit\ for\ our\ staff|free\ bodybuilding\ pass\ benefit\ for\ our\ team|our\ bodybuilding\ pass\ benefit\ program|our\ bodybuilding\ pass\ benefits\ program|our\ bodybuilding\ pass\ benefit\ plan|our\ bodybuilding\ pass\ benefits\ plan|our\ bodybuilding\ pass\ benefit\ package|our\ bodybuilding\ pass\ benefits\ package|your\ bodybuilding\ pass\ benefit\ program|your\ bodybuilding\ pass\ benefit\ plan|bodybuilding\ pass\ benefit\ for\ remote\ staff|bodybuilding\ pass\ benefits\ for\ remote\ staff|bodybuilding\ pass\ benefit\ for\ remote\ employees|bodybuilding\ pass\ benefits\ for\ remote\ employees|bodybuilding\ pass\ benefit\ for\ remote\ team|bodybuilding\ pass\ benefit\ for\ remote\ workers|bodybuilding\ pass\ benefit\ for\ remote\ team\ members|remote\ bodybuilding\ pass\ benefit|remote\ bodybuilding\ pass\ benefits|remote\ bodybuilding\ pass\ benefit\ program|bodybuilding\ pass\ benefit\ for\ hybrid\ staff|bodybuilding\ pass\ benefit\ for\ hybrid\ employees|hybrid\ bodybuilding\ pass\ benefit|bodybuilding\ pass\ benefit\ for\ on\-site\ staff|staff\ bodybuilding\ pass\ benefit|staff\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ schemes|bodybuilding\ pass\ benefits\ schemes|bodybuilding\ pass\ benefit\ of\ \$50|bodybuilding\ pass\ benefits\ of\ \$50|bodybuilding\ pass\ benefit\ of\ \$25|bodybuilding\ pass\ benefit\ of\ \$200|monthly\ free\ bodybuilding\ pass\ benefits|free\ monthly\ bodybuilding\ pass\ benefit\ program|with\ bodybuilding\ pass\ benefits|with\ the\ bodybuilding\ pass\ benefit|with\ the\ bodybuilding\ pass\ benefits|our\ bodybuilding\ pass\ benefit\ for\ staff|our\ bodybuilding\ pass\ benefits\ for\ staff|our\ bodybuilding\ pass\ benefit\ for\ employees|our\ bodybuilding\ pass\ benefit\ for\ team|your\ bodybuilding\ pass\ benefit\ for\ staff|bodybuilding\ pass\ benefits\ provided|bodybuilding\ pass\ benefit\ provided\ for\ staff|weekly\ bodybuilding\ pass\ benefit\ program|weekly\ bodybuilding\ pass\ benefits\ program|weekly\ bodybuilding\ pass\ benefit\ plan|daily\ bodybuilding\ pass\ benefit\ program|bodybuilding\ pass\ benefit\ for\ part\-timers|bodybuilding\ pass\ benefits\ for\ part\-timers|bodybuilding\ pass\ benefit\ for\ part\-time\ staff|bodybuilding\ pass\ benefit\ for\ full\-time\ staff|complimentary\ bodybuilding\ pass\ benefit|complimentary\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ for\ vendors|bodybuilding\ pass\ benefits\ for\ vendors|bodybuilding\ pass\ benefit\ onsite|bodybuilding\ pass\ benefits\ onsite|bodybuilding\ pass\ benefit\ on\-site|bodybuilding\ pass\ benefit\ for\ seasonal\ staff|bodybuilding\ pass\ benefits\ for\ seasonal\ staff|bodybuilding\ pass\ benefit\ for\ temporary\ staff|bodybuilding\ pass\ benefits\ for\ temporary\ staff|bodybuilding\ pass\ benefit\ for\ contract\ staff|bodybuilding\ pass\ benefits\ for\ contract\ staff|bodybuilding\ pass\ benefits\ for\ on\-site\ staff|bodybuilding\ pass\ benefits\ for\ on\-site\ employees|bodybuilding\ pass\ benefits\ for\ hybrid\ staff|bodybuilding\ pass\ benefits\ for\ hybrid\ employees|bodybuilding\ pass\ benefit\ for\ hybrid\ team|bodybuilding\ pass\ benefits\ for\ hybrid\ team|bodybuilding\ pass\ benefits\ for\ remote\ workers|bodybuilding\ pass\ benefit\ for\ on\-site\ team|bodybuilding\ pass\ benefits\ for\ on\-site\ team|bodybuilding\ pass\ benefit\ for\ on\-site\ workers|bodybuilding\ pass\ benefits\ for\ on\-site\ workers|bodybuilding\ pass\ benefit\ included\ for\ everyone|bodybuilding\ pass\ benefits\ included\ for\ everyone|bodybuilding\ pass\ benefit\ \(free\)|bodybuilding\ pass\ benefits\ \(free\)|bodybuilding\ pass\ benefit\ for\ seasonal\ employees|bodybuilding\ pass\ benefit\ for\ temporary\ employees|seasonal\ bodybuilding\ pass\ benefit|temporary\ bodybuilding\ pass\ benefit|bodybuilding\ pass\ benefit\ for\ seasonal\ workers|bodybuilding\ pass\ benefits\ for\ seasonal\ workers|bodybuilding\ pass\ benefit\ for\ contract\ workers|bodybuilding\ pass\ benefits\ for\ contract\ workers|bodybuilding\ pass\ benefit\ for\ hybrid\ workers|bodybuilding\ pass\ benefits\ for\ hybrid\ workers|bodybuilding\ pass\ benefit\ for\ all\ workers|bodybuilding\ pass\ benefits\ for\ all\ workers|bodybuilding\ pass\ benefit\ options|bodybuilding\ pass\ benefits\ options|bodybuilding\ pass\ benefit\ option|bodybuilding\ pass\ benefit\ for\ volunteers|bodybuilding\ pass\ benefits\ for\ volunteers|bodybuilding\ pass\ benefits\?|bodybuilding\ pass\ benefits:|bodybuilding\ pass\ benefits\.|bodybuilding\ pass\ benefits!|bodybuilding\ pass\ benefits\)|bodybuilding\ pass\ benefit\ included\ for\ all|employees\ bodybuilding\ pass\ benefit|employees\ bodybuilding\ pass\ benefits|a\ bodybuilding\ pass\ benefit\ for\ employees|a\ bodybuilding\ pass\ benefit\ for\ staff|the\ bodybuilding\ pass\ benefit\ for\ employees|the\ bodybuilding\ pass\ benefit\ for\ staff|bodybuilding\ pass\ benefit\ for\ the\ whole\ team|bodybuilding\ pass\ benefits\ for\ the\ whole\ team|bodybuilding\ pass\ benefit\ for\ everybody|bodybuilding\ pass\ benefits\ for\ everybody|paid\ bodybuilding\ pass\ benefit|paid\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ reimbursement|bodybuilding\ pass\ benefits\ reimbursement|bodybuilding\ pass\ benefit\ for\ new\ staff|bodybuilding\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ bodybuilding\ pass\ benefit|includes\ generous\ bodybuilding\ pass\ benefit|bodybuilding\ pass\ benefit\ for\ new\ employees|bodybuilding\ pass\ benefits\ for\ new\ employees|bodybuilding\ pass\ benefit\ for\ all|bodybuilding\ pass\ benefits\ for\ all|bodybuilding\ pass\ benefit\ for\ the\ staff|bodybuilding\ pass\ benefits\ for\ the\ staff|bodybuilding\ pass\ benefit\ for\ the\ employees|bodybuilding\ pass\ benefits\ for\ the\ employees|bodybuilding\ pass\ benefit\ for\ people|bodybuilding\ pass\ benefits\ for\ people|bodybuilding\ pass\ benefit\ for\ the\ office|bodybuilding\ pass\ benefits\ for\ the\ office|offers\ bodybuilding\ pass\ benefit|offers\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ at\ no\ cost|bodybuilding\ pass\ benefits\ at\ no\ cost|bodybuilding\ pass\ benefit\ annually|bodybuilding\ pass\ benefits\ annually|bodybuilding\ pass\ benefit\ yearly|bodybuilding\ pass\ benefits\ yearly|bodybuilding\ pass\ benefit\ for\ staff\ members|bodybuilding\ pass\ benefits\ for\ staff\ members|bodybuilding\ pass\ benefit\ of\ \$75|bodybuilding\ pass\ benefit\ of\ \$150|bodybuilding\ pass\ benefit\ of\ \$1000|yearly\ bodybuilding\ pass\ benefit|yearly\ bodybuilding\ pass\ benefits|we\ offer\ a\ bodybuilding\ pass\ benefit|we\ offer\ bodybuilding\ pass\ benefit|bodybuilding\ pass\ benefit\ applies|bodybuilding\ pass\ benefits\ apply|bodybuilding\ pass\ benefit\ eligibility|bodybuilding\ pass\ benefits\ eligibility|bodybuilding\ pass\ benefit\ for\ freelancers|bodybuilding\ pass\ benefits\ for\ freelancers|bodybuilding\ pass\ benefit\ for\ gig\ workers|bodybuilding\ pass\ benefit\ for\ shift\ workers|bodybuilding\ pass\ benefit\ for\ night\ staff|bodybuilding\ pass\ benefit\ for\ weekend\ staff|bodybuilding\ pass\ benefit\ for\ hourly\ staff|bodybuilding\ pass\ benefit\ for\ managers|bodybuilding\ pass\ benefit\ for\ directors|bodybuilding\ pass\ benefit\ for\ drivers|bodybuilding\ pass\ benefit\ for\ nurses|bodybuilding\ pass\ benefit\ for\ trainees|bodybuilding\ pass\ benefit\ for\ part\-time\ workers|bodybuilding\ pass\ benefits\ for\ part\-time\ workers|bodybuilding\ pass\ benefit\ for\ full\-time\ workers|bodybuilding\ pass\ benefits\ for\ full\-time\ workers|bodybuilding\ pass\ benefit\ for\ our\ contractors|bodybuilding\ pass\ benefits\ for\ our\ contractors|bodybuilding\ pass\ benefit\ of\ \$250|bodybuilding\ pass\ benefit\ of\ \$300|bodybuilding\ pass\ benefit\ worth\ \$100|bodybuilding\ pass\ benefit\ worth\ \$500|bodybuilding\ pass\ benefit\ up\ to\ \$100|bodybuilding\ pass\ benefits\ up\ to\ \$100|bodybuilding\ pass\ benefit\ \(monthly\)|bodybuilding\ pass\ benefits\ \(monthly\)|bodybuilding\ pass\ benefit\ \(remote\)|bodybuilding\ pass\ benefit\ \(for\ employees\)|bodybuilding\ pass\ benefit\ subsidy|bodybuilding\ pass\ benefit\ discount|bodybuilding\ pass\ benefit\ voucher|subsidized\ bodybuilding\ pass\ benefit|subsidized\ bodybuilding\ pass\ benefits|company\ bodybuilding\ pass\ benefit|company\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ –\ program|bodybuilding\ pass\ benefit\ –\ included|bodybuilding\ pass\ benefit!!|bodybuilding\ pass\ benefits!!|bodybuilding\ pass\ benefit!\?|bodybuilding\ pass\ benefit\ for\ students|bodybuilding\ pass\ benefits\ for\ students|bodybuilding\ pass\ benefit\ for\ learners|bodybuilding\ pass\ benefits\ for\ learners|bodybuilding\ pass\ benefit\ for\ pupils|bodybuilding\ pass\ benefit\ for\ teachers|bodybuilding\ pass\ benefit\ for\ parents|bodybuilding\ pass\ benefit\ for\ graduates|bodybuilding\ pass\ benefit\ for\ alumni|bodybuilding\ pass\ benefit\ for\ a\ student|student\ bodybuilding\ pass\ benefit|student\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ credit|bodybuilding\ pass\ benefits\ credit|bodybuilding\ pass\ benefit\ credits|bodybuilding\ pass\ benefit\ worth\ \$250|bodybuilding\ pass\ benefits\ worth\ \$250|bodybuilding\ pass\ benefit\ worth\ \$50|bodybuilding\ pass\ benefit\ worth\ \$200|bodybuilding\ pass\ benefit\ worth\ \$75|bodybuilding\ pass\ benefit\ worth\ \$150|bodybuilding\ pass\ benefit\ of\ \$500|bodybuilding\ pass\ benefits\ of\ \$500|bodybuilding\ pass\ benefit\ up\ to\ \$250|bodybuilding\ pass\ benefits\ up\ to\ \$250|bodybuilding\ pass\ benefit\ allowance|bodybuilding\ pass\ benefits\ allowance|bodybuilding\ pass\ benefit\ cashback|bodybuilding\ pass\ benefit\ rebate|bodybuilding\ pass\ benefit\ refund|bodybuilding\ pass\ benefit\-programs|bodybuilding\ pass\ benefits\-programs|bodybuilding\ pass\ benefit\-plans|bodybuilding\ pass\ benefit\-packages|bodybuilding\ pass\ benefit–program|bodybuilding\ pass\ benefit–programs|bodybuilding\ pass\ benefit–plan|bodybuilding\ pass\ benefit–plans|bodybuilding\ pass\ benefit–package|bodybuilding\ pass\ benefit–packages|bodybuilding\ pass\ benefits–program|bodybuilding\ pass\ benefits–programs|bodybuilding\ pass\ benefit—program|bodybuilding\ pass\ benefit—programs|bodybuilding\ pass\ benefit—plan|bodybuilding\ pass\ benefit—package|bodybuilding\ pass\ benefit\ \(staff\)|bodybuilding\ pass\ benefits\ \(staff\)|bodybuilding\ pass\ benefit\ \(employees\)|bodybuilding\ pass\ benefit\ \(team\)|bodybuilding\ pass\ benefit\ \(all\ staff\)|bodybuilding\ pass\ benefit\ \(everyone\)|bodybuilding\ pass\ benefit\ \(for\ staff\)|no\ bodybuilding\ pass\ benefit|no\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ policy|bodybuilding\ pass\ benefits\ policy|bodybuilding\ pass\ benefit\ policies|bodybuilding\ pass\ benefits\ for\ colleagues|bodybuilding\ pass\ benefits–plan|bodybuilding\ pass\ benefits–plans|bodybuilding\ pass\ benefits–package|bodybuilding\ pass\ benefits–packages|bodybuilding\ pass\ benefits—program|bodybuilding\ pass\ benefits—programs|bodybuilding\ pass\ benefits—plan|bodybuilding\ pass\ benefits—plans|bodybuilding\ pass\ benefits—package|bodybuilding\ pass\ benefits—packages|bodybuilding\ pass\ benefit—plans|bodybuilding\ pass\ benefit—packages|bodybuilding\ pass\ benefit\-perk|bodybuilding\ pass\ benefit\-perks|bodybuilding\ pass\ benefits\-perk|bodybuilding\ pass\ benefit\-scheme|bodybuilding\ pass\ benefit\-schemes|bodybuilding\ pass\ benefit\-option|bodybuilding\ pass\ benefit\-options|bodybuilding\ pass\ benefit\-policy|bodybuilding\ pass\ benefit\-policies|bodybuilding\ pass\ benefit\-entitlement|bodybuilding\ pass\ benefit\-reimbursement|bodybuilding\ pass\ benefit\-stipend|bodybuilding\ pass\ benefit\-allowance|a\ bodybuilding\ pass\ benefit\ plan|a\ bodybuilding\ pass\ benefit\ plans|a\ bodybuilding\ pass\ benefit\ package|a\ bodybuilding\ pass\ benefit\ packages|a\ bodybuilding\ pass\ benefits\ plan|a\ bodybuilding\ pass\ benefits\ package|a\ bodybuilding\ pass\ benefit\ perk|a\ bodybuilding\ pass\ benefit\ scheme|a\ bodybuilding\ pass\ benefit\ policy|the\ bodybuilding\ pass\ benefit\ plan|the\ bodybuilding\ pass\ benefit\ package|the\ bodybuilding\ pass\ benefits\ plan|the\ bodybuilding\ pass\ benefits\ package|the\ bodybuilding\ pass\ benefit\ perk|the\ bodybuilding\ pass\ benefit\ scheme|bodybuilding\ pass\ benefit\ today|bodybuilding\ pass\ benefits\ today|bodybuilding\ pass\ benefit\ now|bodybuilding\ pass\ benefits\ now|bodybuilding\ pass\ benefit\ plan\ today|bodybuilding\ pass\ benefit\ program\ today|bodybuilding\ pass\ benefit\ of\ \$400|bodybuilding\ pass\ benefits\ of\ \$400|bodybuilding\ pass\ benefit\ worth\ \$400|bodybuilding\ pass\ benefits\ worth\ \$400|bodybuilding\ pass\ benefit\ up\ to\ \$400|bodybuilding\ pass\ benefits\ up\ to\ \$400|bodybuilding\ pass\ benefit\ of\ \$600|bodybuilding\ pass\ benefits\ of\ \$600|bodybuilding\ pass\ benefit\ worth\ \$600|bodybuilding\ pass\ benefits\ worth\ \$600|bodybuilding\ pass\ benefit\ up\ to\ \$600|bodybuilding\ pass\ benefits\ up\ to\ \$600|bodybuilding\ pass\ benefit\ of\ \$800|bodybuilding\ pass\ benefits\ of\ \$800|bodybuilding\ pass\ benefit\ worth\ \$800|bodybuilding\ pass\ benefits\ worth\ \$800|bodybuilding\ pass\ benefit\ up\ to\ \$800|bodybuilding\ pass\ benefits\ up\ to\ \$800|bodybuilding\ pass\ benefit\ for\ dads|bodybuilding\ pass\ benefits\ for\ dads|bodybuilding\ pass\ benefit\ for\ fathers|bodybuilding\ pass\ benefits\ for\ fathers|bodybuilding\ pass\ benefits\ for\ parents|bodybuilding\ pass\ benefit\ for\ crew|bodybuilding\ pass\ benefits\ for\ crew|bodybuilding\ pass\ benefit\ for\ aides|bodybuilding\ pass\ benefits\ for\ aides|bodybuilding\ pass\ benefit\ for\ temps|bodybuilding\ pass\ benefits\ for\ temps|bodybuilding\ pass\ benefit\ for\ helpers|bodybuilding\ pass\ benefits\ for\ helpers|bodybuilding\ pass\ benefit\ for\ apprentices|bodybuilding\ pass\ benefits\ for\ apprentices|bodybuilding\ pass\ benefit\ for\ applicants|bodybuilding\ pass\ benefits\ for\ applicants|bodybuilding\ pass\ benefit\ for\ candidates|bodybuilding\ pass\ benefits\ for\ candidates|bodybuilding\ pass\ benefit\ for\ executives|bodybuilding\ pass\ benefits\ for\ executives|bodybuilding\ pass\ benefit\ bonus|bodybuilding\ pass\ benefits\ bonus|bodybuilding\ pass\ benefit\ grant|bodybuilding\ pass\ benefits\ grant|bodybuilding\ pass\ benefit\ points|bodybuilding\ pass\ benefits\ points|bodybuilding\ pass\ benefit\ reward|bodybuilding\ pass\ benefits\ reward|bodybuilding\ pass\ benefit\ coverage|bodybuilding\ pass\ benefits\ coverage|bodybuilding\ pass\ benefit\ fund|bodybuilding\ pass\ benefits\ fund|bodybuilding\ pass\ benefit\ support|bodybuilding\ pass\ benefits\ support|additional\ bodybuilding\ pass\ benefit|additional\ bodybuilding\ pass\ benefits|extra\ bodybuilding\ pass\ benefit|extra\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ \$400|bodybuilding\ pass\ benefits\ \$400|bodybuilding\ pass\ benefit\ \$600|bodybuilding\ pass\ benefits\ \$600|bodybuilding\ pass\ benefit\ \$800|bodybuilding\ pass\ benefits\ \$800|bodybuilding\ pass\ benefit\ \$900|bodybuilding\ pass\ benefits\ \$900|bodybuilding\ pass\ benefit\ of\ \$900|bodybuilding\ pass\ benefits\ of\ \$900|bodybuilding\ pass\ benefit\ worth\ \$900|bodybuilding\ pass\ benefits\ worth\ \$900|bodybuilding\ pass\ benefit\ up\ to\ \$900|bodybuilding\ pass\ benefits\ up\ to\ \$900|bodybuilding\ pass\ benefit\ for\ moms|bodybuilding\ pass\ benefits\ for\ moms|bodybuilding\ pass\ benefit\ for\ mothers|bodybuilding\ pass\ benefits\ for\ mothers|bodybuilding\ pass\ benefit\ for\ kids|bodybuilding\ pass\ benefits\ for\ kids|bodybuilding\ pass\ benefit\ for\ children|bodybuilding\ pass\ benefits\ for\ children|bodybuilding\ pass\ benefit\ for\ seniors|bodybuilding\ pass\ benefits\ for\ seniors|bodybuilding\ pass\ benefit\ for\ retirees|bodybuilding\ pass\ benefits\ for\ retirees|bodybuilding\ pass\ benefit\ for\ veterans|bodybuilding\ pass\ benefits\ for\ veterans|bodybuilding\ pass\ benefit\ for\ spouses|bodybuilding\ pass\ benefits\ for\ spouses|bodybuilding\ pass\ benefit\ for\ partners|bodybuilding\ pass\ benefits\ for\ partners|bodybuilding\ pass\ benefit\ for\ families|bodybuilding\ pass\ benefits\ for\ families|bodybuilding\ pass\ benefit\ for\ dependents|bodybuilding\ pass\ benefits\ for\ dependents|bodybuilding\ pass\ benefit\ card|bodybuilding\ pass\ benefits\ card|bodybuilding\ pass\ benefit\ pass|bodybuilding\ pass\ benefits\ pass|bodybuilding\ pass\ benefit\ access|bodybuilding\ pass\ benefits\ access|bodybuilding\ pass\ benefit\ entry|bodybuilding\ pass\ benefits\ entry|bodybuilding\ pass\ benefit\ \$1000|bodybuilding\ pass\ benefits\ \$1000|bodybuilding\ pass\ benefit\ worth\ \$1000|bodybuilding\ pass\ benefits\ worth\ \$1000|bodybuilding\ pass\ benefit\ up\ to\ \$1000|bodybuilding\ pass\ benefits\ up\ to\ \$1000|bodybuilding\ pass\ benefit\ \$125|bodybuilding\ pass\ benefits\ \$125|bodybuilding\ pass\ benefit\ \$175|bodybuilding\ pass\ benefits\ \$175|bodybuilding\ pass\ benefit\ for\ grandparents|bodybuilding\ pass\ benefits\ for\ grandparents|bodybuilding\ pass\ benefit\ for\ toddlers|bodybuilding\ pass\ benefits\ for\ toddlers|bodybuilding\ pass\ benefit\ for\ infants|bodybuilding\ pass\ benefits\ for\ infants|bodybuilding\ pass\ benefit\ for\ babies|bodybuilding\ pass\ benefits\ for\ babies|bodybuilding\ pass\ benefit\ for\ teens|bodybuilding\ pass\ benefits\ for\ teens|bodybuilding\ pass\ benefit\ for\ teenagers|bodybuilding\ pass\ benefits\ for\ teenagers|bodybuilding\ pass\ benefit\ for\ adults|bodybuilding\ pass\ benefits\ for\ adults|bodybuilding\ pass\ benefit\ for\ women|bodybuilding\ pass\ benefits\ for\ women|bodybuilding\ pass\ benefit\ for\ men|bodybuilding\ pass\ benefits\ for\ men|bodybuilding\ pass\ benefit\ for\ girls|bodybuilding\ pass\ benefits\ for\ girls|bodybuilding\ pass\ benefit\ for\ boys|bodybuilding\ pass\ benefits\ for\ boys|bodybuilding\ pass\ benefit\ ticket|bodybuilding\ pass\ benefits\ ticket|bodybuilding\ pass\ benefits\ voucher|bodybuilding\ pass\ benefit\ membership|bodybuilding\ pass\ benefits\ membership|bodybuilding\ pass\ benefit\ subscription|bodybuilding\ pass\ benefits\ subscription|bodybuilding\ pass\ benefit\ \$1500|bodybuilding\ pass\ benefits\ \$1500|bodybuilding\ pass\ benefit\ worth\ \$1500|bodybuilding\ pass\ benefits\ worth\ \$1500|bodybuilding\ pass\ benefit\ up\ to\ \$1500|bodybuilding\ pass\ benefits\ up\ to\ \$1500|bodybuilding\ pass\ benefit\ \$225|bodybuilding\ pass\ benefits\ \$225|bodybuilding\ pass\ benefit\ \$275|bodybuilding\ pass\ benefits\ \$275|bodybuilding\ pass\ benefit\ is\ included|bodybuilding\ pass\ benefits\ are\ included|bodybuilding\ pass\ benefit\ is\ provided|bodybuilding\ pass\ benefits\ are\ provided|bodybuilding\ pass\ benefit\ \-\ included|bodybuilding\ pass\ benefits\ \-\ included|bodybuilding\ pass\ benefit\ \-\ provided|bodybuilding\ pass\ benefits\ \-\ provided|a\ monthly\ bodybuilding\ pass\ benefit|a\ monthly\ bodybuilding\ pass\ benefits|the\ monthly\ bodybuilding\ pass\ benefit|bodybuilding\ pass\ benefit\ per\ month|bodybuilding\ pass\ benefits\ per\ month|bodybuilding\ pass\ benefit\ per\ year|bodybuilding\ pass\ benefits\ per\ year|bodybuilding\ pass\ benefit\ \(worth\ \$100\)|bodybuilding\ pass\ benefits\ \(worth\ \$100\)|bodybuilding\ pass\ benefit\ \&\ more|bodybuilding\ pass\ benefits\ \&\ more|bodybuilding\ pass\ benefit\ from\ day\ one|bodybuilding\ pass\ benefits\ from\ day\ one|bodybuilding\ pass\ benefit\ for\ every\ employee|bodybuilding\ pass\ benefits\ for\ every\ employee|bodybuilding\ pass\ benefit\ for\ each\ employee|bodybuilding\ pass\ benefits\ for\ each\ employee|bodybuilding\ pass\ benefit\ for\ every\ worker|bodybuilding\ pass\ benefits\ for\ every\ worker|bodybuilding\ pass\ benefit\ for\ each\ worker|bodybuilding\ pass\ benefits\ for\ each\ worker|bodybuilding\ pass\ benefit\ for\ employee|bodybuilding\ pass\ benefits\ for\ employee|bodybuilding\ pass\ benefit\ for\ worker|bodybuilding\ pass\ benefits\ for\ worker|bodybuilding\ pass\ benefit\ for\ all\ the\ staff|bodybuilding\ pass\ benefits\ for\ all\ the\ staff|bodybuilding\ pass\ benefit\ for\ all\ the\ employees|bodybuilding\ pass\ benefits\ for\ all\ the\ employees|bodybuilding\ pass\ benefit\ perks|bodybuilding\ pass\ benefits\ perks|bodybuilding\ pass\ benefit\ weekly|bodybuilding\ pass\ benefits\ weekly|bodybuilding\ pass\ benefit\ \$700|bodybuilding\ pass\ benefits\ \$700|bodybuilding\ pass\ benefit\ \$500|bodybuilding\ pass\ benefits\ \$500|bodybuilding\ pass\ benefit\ worth\ \$950|bodybuilding\ pass\ benefits\ worth\ \$950|bodybuilding\ pass\ benefit\ worth\ \$700|bodybuilding\ pass\ benefits\ worth\ \$700|bodybuilding\ pass\ benefit\ up\ to\ \$700|bodybuilding\ pass\ benefits\ up\ to\ \$700|bodybuilding\ pass\ benefit\ for\ sons|bodybuilding\ pass\ benefits\ for\ sons|bodybuilding\ pass\ benefit\ for\ daughters|bodybuilding\ pass\ benefits\ for\ daughters|bodybuilding\ pass\ benefit\ for\ siblings|bodybuilding\ pass\ benefits\ for\ siblings|bodybuilding\ pass\ benefit\ for\ brothers|bodybuilding\ pass\ benefits\ for\ brothers|bodybuilding\ pass\ benefit\ for\ sisters|bodybuilding\ pass\ benefits\ for\ sisters|bodybuilding\ pass\ benefit\ for\ husbands|bodybuilding\ pass\ benefits\ for\ husbands|bodybuilding\ pass\ benefit\ for\ wives|bodybuilding\ pass\ benefits\ for\ wives|bodybuilding\ pass\ benefit\ for\ grandchildren|bodybuilding\ pass\ benefits\ for\ grandchildren|bodybuilding\ pass\ benefit\ for\ nieces|bodybuilding\ pass\ benefits\ for\ nieces|bodybuilding\ pass\ benefit\ for\ nephews|bodybuilding\ pass\ benefits\ for\ nephews|bodybuilding\ pass\ benefit\ for\ uncles|bodybuilding\ pass\ benefits\ for\ uncles|bodybuilding\ pass\ benefit\ for\ aunts|bodybuilding\ pass\ benefits\ for\ aunts|bodybuilding\ pass\ benefit\ for\ cousins|bodybuilding\ pass\ benefits\ for\ cousins|bodybuilding\ pass\ benefit\ wallet|bodybuilding\ pass\ benefits\ wallet|bodybuilding\ pass\ benefit\ gift|bodybuilding\ pass\ benefits\ gift|bodybuilding\ pass\ benefit\ coupon|bodybuilding\ pass\ benefits\ coupon|bodybuilding\ pass\ benefit\ deal|bodybuilding\ pass\ benefits\ deal|bodybuilding\ pass\ benefit\ credit\ card|bodybuilding\ pass\ benefits\ credit\ card|bodybuilding\ pass\ benefit\ gift\ card|bodybuilding\ pass\ benefits\ gift\ card|bodybuilding\ pass\ benefit\ \$2000|bodybuilding\ pass\ benefits\ \$2000|bodybuilding\ pass\ benefit\ worth\ \$2000|bodybuilding\ pass\ benefits\ worth\ \$2000|bodybuilding\ pass\ benefit\ up\ to\ \$2000|bodybuilding\ pass\ benefits\ up\ to\ \$2000|bodybuilding\ pass\ benefit\ \$325|bodybuilding\ pass\ benefits\ \$325|bodybuilding\ pass\ benefit\ \$375|bodybuilding\ pass\ benefits\ \$375|bodybuilding\ pass\ benefit…|bodybuilding\ pass\ benefits…|bodybuilding\ pass\ benefit\ …|bodybuilding\ pass\ benefits\ …|bodybuilding\ pass\ benefit\-|bodybuilding\ pass\ benefits\-|bodybuilding\ pass\ benefit\ \-|bodybuilding\ pass\ benefits\ \-|bodybuilding\ pass\ benefit–|bodybuilding\ pass\ benefits–|bodybuilding\ pass\ benefit—|bodybuilding\ pass\ benefits—|bodybuilding\ pass\ benefit\ wallet\ for\ employees|bodybuilding\ pass\ benefits\ wallet\ for\ employees|bodybuilding\ pass\ benefit\ wallet\ for\ staff|bodybuilding\ pass\ benefits\ wallet\ for\ staff|bodybuilding\ pass\ benefit\ for\ in\-laws|bodybuilding\ pass\ benefits\ for\ in\-laws|bodybuilding\ pass\ benefit\ for\ stepchildren|bodybuilding\ pass\ benefits\ for\ stepchildren|bodybuilding\ pass\ benefit\ for\ stepkids|bodybuilding\ pass\ benefits\ for\ stepkids|bodybuilding\ pass\ benefit\ for\ foster\ children|bodybuilding\ pass\ benefits\ for\ foster\ children|bodybuilding\ pass\ benefit\ for\ adopted\ children|bodybuilding\ pass\ benefits\ for\ adopted\ children|bodybuilding\ pass\ benefit\ for\ godchildren|bodybuilding\ pass\ benefits\ for\ godchildren|bodybuilding\ pass\ benefit\ for\ grandsons|bodybuilding\ pass\ benefits\ for\ grandsons|bodybuilding\ pass\ benefit\ for\ granddaughters|bodybuilding\ pass\ benefits\ for\ granddaughters|bodybuilding\ pass\ benefit\ for\ great\-grandchildren|bodybuilding\ pass\ benefits\ for\ great\-grandchildren|bodybuilding\ pass\ benefit\ for\ parents\-in\-law|bodybuilding\ pass\ benefits\ for\ parents\-in\-law|bodybuilding\ pass\ benefit\ for\ mothers\-in\-law|bodybuilding\ pass\ benefits\ for\ mothers\-in\-law|bodybuilding\ pass\ benefit\ for\ fathers\-in\-law|bodybuilding\ pass\ benefits\ for\ fathers\-in\-law|bodybuilding\ pass\ benefit\ for\ sisters\-in\-law|bodybuilding\ pass\ benefits\ for\ sisters\-in\-law|bodybuilding\ pass\ benefit\ for\ brothers\-in\-law|bodybuilding\ pass\ benefits\ for\ brothers\-in\-law|bodybuilding\ pass\ benefit\ check|bodybuilding\ pass\ benefits\ check|bodybuilding\ pass\ benefit\ payout|bodybuilding\ pass\ benefits\ payout|bodybuilding\ pass\ benefit\ app|bodybuilding\ pass\ benefits\ app|bodybuilding\ pass\ benefit\ portal|bodybuilding\ pass\ benefits\ portal|bodybuilding\ pass\ benefit\ account|bodybuilding\ pass\ benefits\ account|bodybuilding\ pass\ benefit\ balance|bodybuilding\ pass\ benefits\ balance|bodybuilding\ pass\ benefit\ \$2500|bodybuilding\ pass\ benefits\ \$2500|bodybuilding\ pass\ benefit\ worth\ \$2500|bodybuilding\ pass\ benefits\ worth\ \$2500|bodybuilding\ pass\ benefit\ up\ to\ \$2500|bodybuilding\ pass\ benefits\ up\ to\ \$2500|bodybuilding\ pass\ benefit\ \$100|bodybuilding\ pass\ benefits\ \$100|bodybuilding\ pass\ benefit\ \$425|bodybuilding\ pass\ benefits\ \$425|bodybuilding\ pass\ benefit\ \$475|bodybuilding\ pass\ benefits\ \$475|bodybuilding\ pass\ benefit\ each\ month|bodybuilding\ pass\ benefits\ each\ month|bodybuilding\ pass\ benefit\ every\ month|bodybuilding\ pass\ benefits\ every\ month|bodybuilding\ pass\ benefit\ each\ year|bodybuilding\ pass\ benefits\ each\ year|bodybuilding\ pass\ benefit\ every\ year|bodybuilding\ pass\ benefits\ every\ year|bodybuilding\ pass\ benefit\ each\ week|bodybuilding\ pass\ benefits\ each\ week|bodybuilding\ pass\ benefit\ every\ week|bodybuilding\ pass\ benefits\ every\ week|bodybuilding\ pass\ benefit\ each\ day|bodybuilding\ pass\ benefits\ each\ day|bodybuilding\ pass\ benefit\ every\ day|bodybuilding\ pass\ benefits\ every\ day|bodybuilding\ pass\ benefit\ per\ week|bodybuilding\ pass\ benefits\ per\ week|bodybuilding\ pass\ benefit\ per\ day|bodybuilding\ pass\ benefits\ per\ day|bodybuilding\ pass\ benefit;|bodybuilding\ pass\ benefits;|bodybuilding\ pass\ benefit,|bodybuilding\ pass\ benefits,|bodybuilding\ pass\ benefit\ check\ for\ employees|bodybuilding\ pass\ benefits\ check\ for\ employees|bodybuilding\ pass\ benefit\ account\ for\ staff|bodybuilding\ pass\ benefits\ account\ for\ staff|free\ bodybuilding\ pass\ benefits\ for\ all\ staff|free\ bodybuilding\ pass\ benefit\ for\ all\ employees|free\ bodybuilding\ pass\ benefits\ for\ all\ employees|free\ bodybuilding\ pass\ benefits\ for\ team|free\ bodybuilding\ pass\ benefit\ for\ volunteers|free\ bodybuilding\ pass\ benefits\ for\ volunteers|free\ bodybuilding\ pass\ benefit\ for\ workers|free\ bodybuilding\ pass\ benefits\ for\ workers|free\ bodybuilding\ pass\ benefit\ for\ everyone|free\ bodybuilding\ pass\ benefits\ for\ everyone|free\ bodybuilding\ pass\ benefit\ for\ team\ members|free\ bodybuilding\ pass\ benefits\ for\ team\ members|free\ bodybuilding\ pass\ benefit\ for\ colleagues|free\ bodybuilding\ pass\ benefits\ for\ colleagues|includes\ bodybuilding\ pass\ benefit\ for\ staff|includes\ bodybuilding\ pass\ benefits\ for\ staff|includes\ bodybuilding\ pass\ benefit\ for\ employees|includes\ bodybuilding\ pass\ benefits\ for\ employees|includes\ bodybuilding\ pass\ benefit\ for\ all\ staff|includes\ bodybuilding\ pass\ benefits\ for\ all\ staff|includes\ bodybuilding\ pass\ benefit\ for\ all\ employees|includes\ bodybuilding\ pass\ benefits\ for\ all\ employees|includes\ bodybuilding\ pass\ benefit\ for\ team|includes\ bodybuilding\ pass\ benefits\ for\ team|includes\ bodybuilding\ pass\ benefit\ for\ volunteers|includes\ bodybuilding\ pass\ benefits\ for\ volunteers|includes\ bodybuilding\ pass\ benefit\ for\ workers|includes\ bodybuilding\ pass\ benefits\ for\ workers|includes\ bodybuilding\ pass\ benefit\ for\ everyone|includes\ bodybuilding\ pass\ benefits\ for\ everyone|includes\ bodybuilding\ pass\ benefit\ for\ team\ members|includes\ bodybuilding\ pass\ benefits\ for\ team\ members|includes\ bodybuilding\ pass\ benefit\ for\ colleagues|includes\ bodybuilding\ pass\ benefits\ for\ colleagues|with\ bodybuilding\ pass\ benefit\ for\ staff|with\ bodybuilding\ pass\ benefits\ for\ staff|with\ bodybuilding\ pass\ benefit\ for\ employees|with\ bodybuilding\ pass\ benefits\ for\ employees|with\ bodybuilding\ pass\ benefit\ for\ all\ staff|with\ bodybuilding\ pass\ benefits\ for\ all\ staff|with\ bodybuilding\ pass\ benefit\ for\ all\ employees|with\ bodybuilding\ pass\ benefits\ for\ all\ employees|with\ bodybuilding\ pass\ benefit\ for\ team|with\ bodybuilding\ pass\ benefits\ for\ team|with\ bodybuilding\ pass\ benefit\ for\ volunteers|with\ bodybuilding\ pass\ benefits\ for\ volunteers|with\ bodybuilding\ pass\ benefit\ for\ workers|with\ bodybuilding\ pass\ benefits\ for\ workers|with\ bodybuilding\ pass\ benefit\ for\ everyone|with\ bodybuilding\ pass\ benefits\ for\ everyone|with\ bodybuilding\ pass\ benefit\ for\ team\ members|with\ bodybuilding\ pass\ benefits\ for\ team\ members|with\ bodybuilding\ pass\ benefit\ for\ colleagues|with\ bodybuilding\ pass\ benefits\ for\ colleagues|our\ bodybuilding\ pass\ benefits\ for\ employees|our\ bodybuilding\ pass\ benefit\ for\ all\ staff|our\ bodybuilding\ pass\ benefits\ for\ all\ staff|our\ bodybuilding\ pass\ benefit\ for\ all\ employees|our\ bodybuilding\ pass\ benefits\ for\ all\ employees|our\ bodybuilding\ pass\ benefits\ for\ team|our\ bodybuilding\ pass\ benefit\ for\ volunteers|our\ bodybuilding\ pass\ benefits\ for\ volunteers|our\ bodybuilding\ pass\ benefit\ for\ workers|our\ bodybuilding\ pass\ benefits\ for\ workers|our\ bodybuilding\ pass\ benefit\ for\ everyone|our\ bodybuilding\ pass\ benefits\ for\ everyone|our\ bodybuilding\ pass\ benefit\ for\ team\ members|our\ bodybuilding\ pass\ benefits\ for\ team\ members|our\ bodybuilding\ pass\ benefit\ for\ colleagues|our\ bodybuilding\ pass\ benefits\ for\ colleagues|your\ bodybuilding\ pass\ benefits\ for\ staff|your\ bodybuilding\ pass\ benefit\ for\ employees|your\ bodybuilding\ pass\ benefits\ for\ employees|your\ bodybuilding\ pass\ benefit\ for\ all\ staff|your\ bodybuilding\ pass\ benefits\ for\ all\ staff|your\ bodybuilding\ pass\ benefit\ for\ all\ employees|your\ bodybuilding\ pass\ benefits\ for\ all\ employees|your\ bodybuilding\ pass\ benefit\ for\ team|your\ bodybuilding\ pass\ benefits\ for\ team|your\ bodybuilding\ pass\ benefit\ for\ volunteers|your\ bodybuilding\ pass\ benefits\ for\ volunteers|your\ bodybuilding\ pass\ benefit\ for\ workers|your\ bodybuilding\ pass\ benefits\ for\ workers|your\ bodybuilding\ pass\ benefit\ for\ everyone|your\ bodybuilding\ pass\ benefits\ for\ everyone|your\ bodybuilding\ pass\ benefit\ for\ team\ members|your\ bodybuilding\ pass\ benefits\ for\ team\ members|your\ bodybuilding\ pass\ benefit\ for\ colleagues|your\ bodybuilding\ pass\ benefits\ for\ colleagues|bodybuilding\ pass\ benefit\ for\ widows|bodybuilding\ pass\ benefits\ for\ widows|bodybuilding\ pass\ benefit\ for\ widowers|bodybuilding\ pass\ benefits\ for\ widowers|bodybuilding\ pass\ benefit\ for\ orphans|bodybuilding\ pass\ benefits\ for\ orphans|bodybuilding\ pass\ benefit\ for\ foster\ parents|bodybuilding\ pass\ benefits\ for\ foster\ parents|bodybuilding\ pass\ benefit\ for\ single\ parents|bodybuilding\ pass\ benefits\ for\ single\ parents|bodybuilding\ pass\ benefit\ for\ new\ parents|bodybuilding\ pass\ benefits\ for\ new\ parents|bodybuilding\ pass\ benefit\ for\ expecting\ mothers|bodybuilding\ pass\ benefits\ for\ expecting\ mothers|bodybuilding\ pass\ benefit\ for\ pregnant\ women|bodybuilding\ pass\ benefits\ for\ pregnant\ women|bodybuilding\ pass\ benefit\ helpline|bodybuilding\ pass\ benefits\ helpline|bodybuilding\ pass\ benefit\ hotline|bodybuilding\ pass\ benefits\ hotline|bodybuilding\ pass\ benefit\ center|bodybuilding\ pass\ benefits\ center|bodybuilding\ pass\ benefit\ centre|bodybuilding\ pass\ benefits\ centre|bodybuilding\ pass\ benefit\ office|bodybuilding\ pass\ benefits\ office|bodybuilding\ pass\ benefit\ desk|bodybuilding\ pass\ benefits\ desk|bodybuilding\ pass\ benefit\ line|bodybuilding\ pass\ benefits\ line|bodybuilding\ pass\ benefit\ \$3000|bodybuilding\ pass\ benefits\ \$3000|bodybuilding\ pass\ benefit\ worth\ \$3000|bodybuilding\ pass\ benefits\ worth\ \$3000|bodybuilding\ pass\ benefit\ up\ to\ \$3000|bodybuilding\ pass\ benefits\ up\ to\ \$3000|bodybuilding\ pass\ benefit\ \$525|bodybuilding\ pass\ benefits\ \$525|bodybuilding\ pass\ benefit\ \$575|bodybuilding\ pass\ benefits\ \$575|bodybuilding\ pass\ benefit\ twice\ a\ month|bodybuilding\ pass\ benefits\ twice\ a\ month|bodybuilding\ pass\ benefit\ twice\ a\ year|bodybuilding\ pass\ benefits\ twice\ a\ year|bodybuilding\ pass\ benefit\ once\ a\ month|bodybuilding\ pass\ benefits\ once\ a\ month|bodybuilding\ pass\ benefit\ once\ a\ year|bodybuilding\ pass\ benefits\ once\ a\ year|bodybuilding\ pass\ benefit\.\.|bodybuilding\ pass\ benefits\.\.|free\ bodybuilding\-pass\ benefit|free\ bodybuilding\-pass\ benefits|includes\ bodybuilding\-pass\ benefit|includes\ bodybuilding\-pass\ benefits|with\ bodybuilding\-pass\ benefit|with\ bodybuilding\-pass\ benefits|our\ bodybuilding\-pass\ benefit|our\ bodybuilding\-pass\ benefits|your\ bodybuilding\-pass\ benefit|your\ bodybuilding\-pass\ benefits|a\ bodybuilding\-pass\ benefits|the\ bodybuilding\-pass\ benefit|monthly\ bodybuilding\-pass\ benefit|monthly\ bodybuilding\-pass\ benefits|annual\ bodybuilding\-pass\ benefit|annual\ bodybuilding\-pass\ benefits|generous\ bodybuilding\-pass\ benefit|generous\ bodybuilding\-pass\ benefits|paid\ bodybuilding\-pass\ benefit|paid\ bodybuilding\-pass\ benefits|bodybuilding\-pass\ benefits\ for\ employees|bodybuilding\-pass\ benefits\ for\ all\ staff|bodybuilding\-pass\ benefits\ for\ all\ employees|bodybuilding\-pass\ benefits\ for\ team|bodybuilding\-pass\ benefit\ for\ volunteers|bodybuilding\-pass\ benefits\ for\ volunteers|bodybuilding\-pass\ benefit\ for\ workers|bodybuilding\-pass\ benefits\ for\ workers|bodybuilding\-pass\ benefit\ for\ everyone|bodybuilding\-pass\ benefits\ for\ everyone|bodybuilding\-pass\ benefit\ for\ team\ members|bodybuilding\-pass\ benefits\ for\ team\ members|bodybuilding\-pass\ benefit\ for\ colleagues|bodybuilding\-pass\ benefits\ for\ colleagues|bodybuilding\-pass\ benefit\ for\ contractors|bodybuilding\-pass\ benefits\ for\ contractors|bodybuilding\-pass\ benefit\ for\ interns|bodybuilding\-pass\ benefits\ for\ interns|bodybuilding\-pass\ benefit\ package|bodybuilding\-pass\ benefits\ package|bodybuilding\-pass\ benefit\ scheme|bodybuilding\-pass\ benefits\ scheme|bodybuilding\-pass\ benefit\ policy|bodybuilding\-pass\ benefits\ policy|bodybuilding\-pass\ benefit\ perk|bodybuilding\-pass\ benefits\ perk|bodybuilding\-pass\ benefit\ options|bodybuilding\-pass\ benefits\ options|bodybuilding\ pass\ benefit\ \$3500|bodybuilding\ pass\ benefits\ \$3500|bodybuilding\ pass\ benefit\ worth\ \$3500|bodybuilding\ pass\ benefits\ worth\ \$3500|bodybuilding\ pass\ benefit\ up\ to\ \$3500|bodybuilding\ pass\ benefits\ up\ to\ \$3500|bodybuilding\ pass\ benefit\ \$625|bodybuilding\ pass\ benefits\ \$625|bodybuilding\ pass\ benefit\ \$675|bodybuilding\ pass\ benefits\ \$675|bodybuilding\ pass\ benefit\ for\ stepparents|bodybuilding\ pass\ benefits\ for\ stepparents|bodybuilding\ pass\ benefit\ for\ stepmothers|bodybuilding\ pass\ benefits\ for\ stepmothers|bodybuilding\ pass\ benefit\ for\ stepfathers|bodybuilding\ pass\ benefits\ for\ stepfathers|bodybuilding\ pass\ benefit\ for\ godparents|bodybuilding\ pass\ benefits\ for\ godparents|bodybuilding\ pass\ benefit\ for\ godmothers|bodybuilding\ pass\ benefits\ for\ godmothers|bodybuilding\ pass\ benefit\ for\ godfathers|bodybuilding\ pass\ benefits\ for\ godfathers|bodybuilding\ pass\ benefit\ for\ boyfriends|bodybuilding\ pass\ benefits\ for\ boyfriends|bodybuilding\ pass\ benefit\ for\ girlfriends|bodybuilding\ pass\ benefits\ for\ girlfriends|bodybuilding\ pass\ benefit\ marketplace|bodybuilding\ pass\ benefits\ marketplace|bodybuilding\ pass\ benefit\ store|bodybuilding\ pass\ benefits\ store|bodybuilding\ pass\ benefit\ shop|bodybuilding\ pass\ benefits\ shop|bodybuilding\ pass\ benefit\ catalog|bodybuilding\ pass\ benefits\ catalog|bodybuilding\ pass\ benefit\ catalogue|bodybuilding\ pass\ benefits\ catalogue|bodybuilding\ pass\ benefit\ directory|bodybuilding\ pass\ benefits\ directory|bodybuilding\ pass\ benefit\ guide|bodybuilding\ pass\ benefits\ guide|bodybuilding\ pass\ benefit\ handbook|bodybuilding\ pass\ benefits\ handbook|bodybuilding\ pass\ benefit\ every\ other\ month|bodybuilding\ pass\ benefits\ every\ other\ month|bodybuilding\ pass\ benefit\ every\ other\ year|bodybuilding\ pass\ benefits\ every\ other\ year|bodybuilding\ pass\ benefit\ every\ other\ week|bodybuilding\ pass\ benefits\ every\ other\ week|bodybuilding\ pass\ benefit\ twice\ weekly|bodybuilding\ pass\ benefits\ twice\ weekly|bodybuilding\ pass\ benefit\ twice\ monthly|bodybuilding\ pass\ benefits\ twice\ monthly|bodybuilding\ pass\ benefit\ twice\ yearly|bodybuilding\ pass\ benefits\ twice\ yearly|bodybuilding\ pass\ benefit\ once\ weekly|bodybuilding\ pass\ benefits\ once\ weekly|bodybuilding\ pass\ benefits\.\.\.|"bodybuilding\ pass\ benefit"|"bodybuilding\ pass\ benefits"|'bodybuilding\ pass\ benefit'|'bodybuilding\ pass\ benefits'|“bodybuilding\ pass\ benefit”|“bodybuilding\ pass\ benefits”|‘bodybuilding\ pass\ benefit’|‘bodybuilding\ pass\ benefits’|\[bodybuilding\ pass\ benefit\]|\[bodybuilding\ pass\ benefits\]|\{bodybuilding\ pass\ benefit\}|\{bodybuilding\ pass\ benefits\}|«bodybuilding\ pass\ benefit»|«bodybuilding\ pass\ benefits»|\(bodybuilding\ pass\ benefit|\(bodybuilding\ pass\ benefits|\[bodybuilding\ pass\ benefit|\[bodybuilding\ pass\ benefits|bodybuilding​\ pass\ benefit|bodybuilding​\ pass\ benefits|bodybuilding\ pass\ bene​fit|bodybuilding\ pass\ bene​fits|bodybuilding‌\ pass\ benefit|bodybuilding‌\ pass\ benefits|bodybuilding\ pass\ bene‌fit|bodybuilding\ pass\ bene‌fits|bodybuilding‍\ pass\ benefit|bodybuilding‍\ pass\ benefits|bodybuilding\ pass\ bene‍fit|bodybuilding\ pass\ bene‍fits|bodybuilding­\ pass\ benefit|bodybuilding­\ pass\ benefits|bodybuilding\ pass\ bene­fit|bodybuilding\ pass\ bene­fits|bodybuilding⁠\ pass\ benefit|bodybuilding⁠\ pass\ benefits|bodybuilding\ pass\ bene⁠fit|bodybuilding\ pass\ bene⁠fits|bodybuilding﻿\ pass\ benefit|bodybuilding﻿\ pass\ benefits|bodybuilding\ pass\ bene﻿fit|bodybuilding\ pass\ bene﻿fits|bodybuilding\ pass\ benefit\ \&\ perks|bodybuilding\ pass\ benefits\ \&\ perks|bodybuilding\ pass\ benefit\ \+\ perks|bodybuilding\ pass\ benefits\ \+\ perks|bodybuilding\ pass\ benefit\ \&\ benefits|bodybuilding\ pass\ benefits\ \&\ benefits|bodybuilding\ pass\ benefit\ \+\ benefits|bodybuilding\ pass\ benefits\ \+\ benefits|bodybuilding\ pass\ benefit\ \&\ extras|bodybuilding\ pass\ benefits\ \&\ extras|bodybuilding\ pass\ benefit\ \+\ extras|bodybuilding\ pass\ benefits\ \+\ extras|plus\ bodybuilding\ pass\ benefit|plus\ bodybuilding\ pass\ benefits|plus\ bodybuilding\ pass\ benefit\ program|plus\ bodybuilding\ pass\ benefits\ program|also\ bodybuilding\ pass\ benefit|also\ bodybuilding\ pass\ benefits|also\ bodybuilding\ pass\ benefit\ program|also\ bodybuilding\ pass\ benefits\ program|our\ bodybuilding\ pass\ benefit\ scheme|our\ bodybuilding\ pass\ benefits\ scheme|our\ bodybuilding\ pass\ benefit\ perk|our\ bodybuilding\ pass\ benefits\ perk|your\ bodybuilding\ pass\ benefits\ program|your\ bodybuilding\ pass\ benefits\ plan|your\ bodybuilding\ pass\ benefit\ package|your\ bodybuilding\ pass\ benefits\ package|your\ bodybuilding\ pass\ benefit\ scheme|your\ bodybuilding\ pass\ benefits\ scheme|your\ bodybuilding\ pass\ benefit\ perk|your\ bodybuilding\ pass\ benefits\ perk|the\ bodybuilding\ pass\ benefits\ program|the\ bodybuilding\ pass\ benefits\ scheme|the\ bodybuilding\ pass\ benefits\ perk|a\ bodybuilding\ pass\ benefits\ scheme|a\ bodybuilding\ pass\ benefits\ perk|free\ bodybuilding\ pass\ benefit\ package|free\ bodybuilding\ pass\ benefits\ package|free\ bodybuilding\ pass\ benefit\ scheme|free\ bodybuilding\ pass\ benefits\ scheme|free\ bodybuilding\ pass\ benefit\ perk|free\ bodybuilding\ pass\ benefits\ perk|staff\ bodybuilding\ pass\ benefits\ program|staff\ bodybuilding\ pass\ benefit\ plan|staff\ bodybuilding\ pass\ benefits\ plan|staff\ bodybuilding\ pass\ benefit\ package|staff\ bodybuilding\ pass\ benefits\ package|staff\ bodybuilding\ pass\ benefit\ scheme|staff\ bodybuilding\ pass\ benefits\ scheme|staff\ bodybuilding\ pass\ benefit\ perk|staff\ bodybuilding\ pass\ benefits\ perk|employee\ bodybuilding\ pass\ benefits\ plan|employee\ bodybuilding\ pass\ benefit\ package|employee\ bodybuilding\ pass\ benefits\ package|employee\ bodybuilding\ pass\ benefit\ scheme|employee\ bodybuilding\ pass\ benefits\ scheme|employee\ bodybuilding\ pass\ benefit\ perk|employee\ bodybuilding\ pass\ benefits\ perk|monthly\ bodybuilding\ pass\ benefit\ scheme|monthly\ bodybuilding\ pass\ benefits\ scheme|monthly\ bodybuilding\ pass\ benefit\ perk|monthly\ bodybuilding\ pass\ benefits\ perk|annual\ bodybuilding\ pass\ benefits\ program|annual\ bodybuilding\ pass\ benefits\ plan|annual\ bodybuilding\ pass\ benefits\ package|annual\ bodybuilding\ pass\ benefit\ scheme|annual\ bodybuilding\ pass\ benefits\ scheme|annual\ bodybuilding\ pass\ benefit\ perk|annual\ bodybuilding\ pass\ benefits\ perk|generous\ bodybuilding\ pass\ benefits\ plan|generous\ bodybuilding\ pass\ benefits\ package|generous\ bodybuilding\ pass\ benefit\ scheme|generous\ bodybuilding\ pass\ benefits\ scheme|generous\ bodybuilding\ pass\ benefit\ perk|generous\ bodybuilding\ pass\ benefits\ perk|paid\ bodybuilding\ pass\ benefit\ program|paid\ bodybuilding\ pass\ benefits\ program|paid\ bodybuilding\ pass\ benefit\ plan|paid\ bodybuilding\ pass\ benefits\ plan|paid\ bodybuilding\ pass\ benefit\ package|paid\ bodybuilding\ pass\ benefits\ package|paid\ bodybuilding\ pass\ benefit\ scheme|paid\ bodybuilding\ pass\ benefits\ scheme|paid\ bodybuilding\ pass\ benefit\ perk|paid\ bodybuilding\ pass\ benefits\ perk|includes\ bodybuilding\ pass\ benefit\ program|includes\ bodybuilding\ pass\ benefits\ program|includes\ bodybuilding\ pass\ benefit\ plan|includes\ bodybuilding\ pass\ benefits\ plan|includes\ bodybuilding\ pass\ benefit\ package|includes\ bodybuilding\ pass\ benefits\ package|includes\ bodybuilding\ pass\ benefit\ scheme|includes\ bodybuilding\ pass\ benefits\ scheme|includes\ bodybuilding\ pass\ benefit\ perk|includes\ bodybuilding\ pass\ benefits\ perk|with\ bodybuilding\ pass\ benefit\ program|with\ bodybuilding\ pass\ benefits\ program|with\ bodybuilding\ pass\ benefit\ plan|with\ bodybuilding\ pass\ benefits\ plan|with\ bodybuilding\ pass\ benefit\ package|with\ bodybuilding\ pass\ benefits\ package|with\ bodybuilding\ pass\ benefit\ scheme|with\ bodybuilding\ pass\ benefits\ scheme|with\ bodybuilding\ pass\ benefit\ perk|with\ bodybuilding\ pass\ benefits\ perk|bodybuilding\ pass\ benefit\ for\ fiances|bodybuilding\ pass\ benefits\ for\ fiances|bodybuilding\ pass\ benefit\ for\ fiancees|bodybuilding\ pass\ benefits\ for\ fiancees|bodybuilding\ pass\ benefit\ for\ roommates|bodybuilding\ pass\ benefits\ for\ roommates|bodybuilding\ pass\ benefit\ for\ housemates|bodybuilding\ pass\ benefits\ for\ housemates|bodybuilding\ pass\ benefit\ for\ neighbors|bodybuilding\ pass\ benefits\ for\ neighbors|bodybuilding\ pass\ benefit\ for\ neighbours|bodybuilding\ pass\ benefits\ for\ neighbours|bodybuilding\ pass\ benefit\ for\ guests|bodybuilding\ pass\ benefits\ for\ guests|bodybuilding\ pass\ benefit\ for\ visitors|bodybuilding\ pass\ benefits\ for\ visitors|bodybuilding\ pass\ benefit\ lounge|bodybuilding\ pass\ benefits\ lounge|bodybuilding\ pass\ benefit\ room|bodybuilding\ pass\ benefits\ room|bodybuilding\ pass\ benefit\ space|bodybuilding\ pass\ benefits\ space|bodybuilding\ pass\ benefit\ area|bodybuilding\ pass\ benefits\ area|bodybuilding\ pass\ benefit\ zone|bodybuilding\ pass\ benefits\ zone|bodybuilding\ pass\ benefit\ corner|bodybuilding\ pass\ benefits\ corner|bodybuilding\ pass\ benefit\ hub|bodybuilding\ pass\ benefits\ hub|bodybuilding\ pass\ benefit\ club|bodybuilding\ pass\ benefits\ club|bodybuilding\ pass\ benefit\ \$4000|bodybuilding\ pass\ benefits\ \$4000|bodybuilding\ pass\ benefit\ worth\ \$4000|bodybuilding\ pass\ benefits\ worth\ \$4000|bodybuilding\ pass\ benefit\ up\ to\ \$4000|bodybuilding\ pass\ benefits\ up\ to\ \$4000|bodybuilding\ pass\ benefit\ \$725|bodybuilding\ pass\ benefits\ \$725|bodybuilding\ pass\ benefit\ \$775|bodybuilding\ pass\ benefits\ \$775|bodybuilding\ pass\ benefit\ every\ fortnight|bodybuilding\ pass\ benefits\ every\ fortnight|bodybuilding\ pass\ benefit\ fortnightly|bodybuilding\ pass\ benefits\ fortnightly|bodybuilding\ pass\ benefit\ biweekly|bodybuilding\ pass\ benefits\ biweekly|bodybuilding\ pass\ benefit\ every\ two\ weeks|bodybuilding\ pass\ benefits\ every\ two\ weeks|bodybuilding\ pass\ benefit\ every\ two\ months|bodybuilding\ pass\ benefits\ every\ two\ months|bodybuilding\ pass\ benefit\~|bodybuilding\ pass\ benefits\~|bodybuilding\ pass\ benefit\*|bodybuilding\ pass\ benefits\*|bodybuilding\ pass\ benefit\ for\ landlords|bodybuilding\ pass\ benefits\ for\ landlords|bodybuilding\ pass\ benefit\ for\ landladies|bodybuilding\ pass\ benefits\ for\ landladies|bodybuilding\ pass\ benefit\ for\ tenants|bodybuilding\ pass\ benefits\ for\ tenants|bodybuilding\ pass\ benefit\ for\ renters|bodybuilding\ pass\ benefits\ for\ renters|bodybuilding\ pass\ benefit\ for\ homeowners|bodybuilding\ pass\ benefits\ for\ homeowners|bodybuilding\ pass\ benefit\ for\ residents|bodybuilding\ pass\ benefits\ for\ residents|bodybuilding\ pass\ benefit\ for\ occupants|bodybuilding\ pass\ benefits\ for\ occupants|bodybuilding\ pass\ benefit\ for\ dwellers|bodybuilding\ pass\ benefits\ for\ dwellers|bodybuilding\ pass\ benefit\ for\ lodgers|bodybuilding\ pass\ benefits\ for\ lodgers|bodybuilding\ pass\ benefit\ for\ boarders|bodybuilding\ pass\ benefits\ for\ boarders|bodybuilding\ pass\ benefit\ arena|bodybuilding\ pass\ benefits\ arena|bodybuilding\ pass\ benefit\ stadium|bodybuilding\ pass\ benefits\ stadium|bodybuilding\ pass\ benefit\ venue|bodybuilding\ pass\ benefits\ venue|bodybuilding\ pass\ benefit\ campus|bodybuilding\ pass\ benefits\ campus|bodybuilding\ pass\ benefit\ facility|bodybuilding\ pass\ benefits\ facility|bodybuilding\ pass\ benefit\ complex|bodybuilding\ pass\ benefits\ complex|bodybuilding\ pass\ benefit\ pavilion|bodybuilding\ pass\ benefits\ pavilion|bodybuilding\ pass\ benefit\ terrace|bodybuilding\ pass\ benefits\ terrace|bodybuilding\ pass\ benefit\ balcony|bodybuilding\ pass\ benefits\ balcony|bodybuilding\ pass\ benefit\ deck|bodybuilding\ pass\ benefits\ deck|bodybuilding\ pass\ benefit\ patio|bodybuilding\ pass\ benefits\ patio|bodybuilding\ pass\ benefit\ \$4500|bodybuilding\ pass\ benefits\ \$4500|bodybuilding\ pass\ benefit\ worth\ \$4500|bodybuilding\ pass\ benefits\ worth\ \$4500|bodybuilding\ pass\ benefit\ up\ to\ \$4500|bodybuilding\ pass\ benefits\ up\ to\ \$4500|bodybuilding\ pass\ benefit\ \$825|bodybuilding\ pass\ benefits\ \$825|bodybuilding\ pass\ benefit\ \$875|bodybuilding\ pass\ benefits\ \$875|bodybuilding\ pass\ benefit\ each\ quarter|bodybuilding\ pass\ benefits\ each\ quarter|bodybuilding\ pass\ benefit\ per\ quarter|bodybuilding\ pass\ benefits\ per\ quarter|bodybuilding\ pass\ benefit\ every\ semester|bodybuilding\ pass\ benefits\ every\ semester|bodybuilding\ pass\ benefit\ each\ semester|bodybuilding\ pass\ benefits\ each\ semester|bodybuilding\ pass\ benefit\ per\ semester|bodybuilding\ pass\ benefits\ per\ semester|bodybuilding\ pass\ benefit\ every\ trimester|bodybuilding\ pass\ benefits\ every\ trimester|bodybuilding\ pass\ benefit\^|bodybuilding\ pass\ benefits\^|bodybuilding\ pass\ benefit\#|bodybuilding\ pass\ benefits\#|bodybuilding\ pass\ benefit@|bodybuilding\ pass\ benefits@|•bodybuilding\ pass\ benefit|•bodybuilding\ pass\ benefits|\*\ bodybuilding\ pass\ benefit|\*\ bodybuilding\ pass\ benefits|>\ bodybuilding\ pass\ benefit|>\ bodybuilding\ pass\ benefits|—\ bodybuilding\ pass\ benefit|—\ bodybuilding\ pass\ benefits|–\ bodybuilding\ pass\ benefit|–\ bodybuilding\ pass\ benefits|enjoy\ bodybuilding\ pass\ benefit|enjoy\ bodybuilding\ pass\ benefits|enjoy\ bodybuilding\ pass\ benefit\ program|enjoy\ bodybuilding\ pass\ benefits\ program|get\ bodybuilding\ pass\ benefit|get\ bodybuilding\ pass\ benefits|get\ bodybuilding\ pass\ benefit\ program|get\ bodybuilding\ pass\ benefits\ program|receive\ bodybuilding\ pass\ benefit|receive\ bodybuilding\ pass\ benefits|receive\ bodybuilding\ pass\ benefit\ program|receive\ bodybuilding\ pass\ benefits\ program|offering\ bodybuilding\ pass\ benefit|offering\ bodybuilding\ pass\ benefits|offering\ bodybuilding\ pass\ benefit\ program|offering\ bodybuilding\ pass\ benefits\ program|providing\ bodybuilding\ pass\ benefit|providing\ bodybuilding\ pass\ benefits|providing\ bodybuilding\ pass\ benefit\ program|providing\ bodybuilding\ pass\ benefits\ program|featuring\ bodybuilding\ pass\ benefit|featuring\ bodybuilding\ pass\ benefits|featuring\ bodybuilding\ pass\ benefit\ program|featuring\ bodybuilding\ pass\ benefits\ program|bodybuilding\ pass\ benefit\ \&\ rewards|bodybuilding\ pass\ benefits\ \&\ rewards|bodybuilding\ pass\ benefit\ \+\ rewards|bodybuilding\ pass\ benefits\ \+\ rewards|bodybuilding\ pass\ benefit\ \&\ savings|bodybuilding\ pass\ benefits\ \&\ savings|bodybuilding\ pass\ benefit\ \+\ savings|bodybuilding\ pass\ benefits\ \+\ savings|bodybuilding\ pass\ benefit\ \&\ discounts|bodybuilding\ pass\ benefits\ \&\ discounts|bodybuilding\ pass\ benefit\ \+\ discounts|bodybuilding\ pass\ benefits\ \+\ discounts|‹bodybuilding\ pass\ benefit›|‹bodybuilding\ pass\ benefits›|„bodybuilding\ pass\ benefit“|„bodybuilding\ pass\ benefits“|〈bodybuilding\ pass\ benefit〉|〈bodybuilding\ pass\ benefits〉|​bodybuilding\ pass\ benefit|​bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit​|bodybuilding\ pass\ benefits​|⁠bodybuilding\ pass\ benefit|⁠bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit⁠|bodybuilding\ pass\ benefits⁠|﻿bodybuilding\ pass\ benefit|﻿bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit﻿|bodybuilding\ pass\ benefits﻿|great\ bodybuilding\ pass\ benefit|great\ bodybuilding\ pass\ benefits|great\ bodybuilding\ pass\ benefit\ program|discounted\ bodybuilding\ pass\ benefit|discounted\ bodybuilding\ pass\ benefits|discounted\ bodybuilding\ pass\ benefit\ program|employer\-paid\ bodybuilding\ pass\ benefit|employer\-paid\ bodybuilding\ pass\ benefits|employer\-paid\ bodybuilding\ pass\ benefit\ program|company\-paid\ bodybuilding\ pass\ benefit|company\-paid\ bodybuilding\ pass\ benefits|company\-paid\ bodybuilding\ pass\ benefit\ program|exclusive\ bodybuilding\ pass\ benefit|exclusive\ bodybuilding\ pass\ benefits|exclusive\ bodybuilding\ pass\ benefit\ program|premium\ bodybuilding\ pass\ benefit|premium\ bodybuilding\ pass\ benefits|premium\ bodybuilding\ pass\ benefit\ program|bodybuilding\ pass\ benefit\ after\ probation|bodybuilding\ pass\ benefits\ after\ probation|bodybuilding\ pass\ benefit\ for\ part\-time\ employees|bodybuilding\ pass\ benefits\ for\ part\-time\ employees|bodybuilding\ pass\ benefit\ for\ full\-time\ employees|bodybuilding\ pass\ benefits\ for\ full\-time\ employees|bodybuilding\ pass\ benefit\?\?|bodybuilding\ pass\ benefits\?\?|bodybuilding\ pass\ benefits!\?|bodybuilding\ pass\ benefit\ for\ customers|bodybuilding\ pass\ benefits\ for\ customers|bodybuilding\ pass\ benefit\ for\ clients|bodybuilding\ pass\ benefits\ for\ clients|bodybuilding\ pass\ benefits\ for\ members|bodybuilding\ pass\ benefit\ for\ subscribers|bodybuilding\ pass\ benefits\ for\ subscribers|bodybuilding\ pass\ benefit\ for\ patrons|bodybuilding\ pass\ benefits\ for\ patrons|bodybuilding\ pass\ benefit\ for\ shoppers|bodybuilding\ pass\ benefits\ for\ shoppers|bodybuilding\ pass\ benefit\ for\ buyers|bodybuilding\ pass\ benefits\ for\ buyers|bodybuilding\ pass\ benefit\ for\ users|bodybuilding\ pass\ benefits\ for\ users|bodybuilding\ pass\ benefit\ studio|bodybuilding\ pass\ benefits\ studio|bodybuilding\ pass\ benefit\ gymnasium|bodybuilding\ pass\ benefits\ gymnasium|bodybuilding\ pass\ benefit\ courtyard|bodybuilding\ pass\ benefits\ courtyard|bodybuilding\ pass\ benefit\ garden|bodybuilding\ pass\ benefits\ garden|bodybuilding\ pass\ benefit\ rooftop|bodybuilding\ pass\ benefits\ rooftop|bodybuilding\ pass\ benefit\ clubhouse|bodybuilding\ pass\ benefits\ clubhouse|bodybuilding\ pass\ benefit\ lodge|bodybuilding\ pass\ benefits\ lodge|bodybuilding\ pass\ benefit\ resort|bodybuilding\ pass\ benefits\ resort|bodybuilding\ pass\ benefit\ \$5000|bodybuilding\ pass\ benefits\ \$5000|bodybuilding\ pass\ benefit\ worth\ \$5000|bodybuilding\ pass\ benefits\ worth\ \$5000|bodybuilding\ pass\ benefit\ up\ to\ \$5000|bodybuilding\ pass\ benefits\ up\ to\ \$5000|bodybuilding\ pass\ benefit\ \$925|bodybuilding\ pass\ benefits\ \$925|bodybuilding\ pass\ benefit\ \$975|bodybuilding\ pass\ benefits\ \$975|bodybuilding\ pass\ benefit\ per\ annum|bodybuilding\ pass\ benefits\ per\ annum|bodybuilding\ pass\ benefit\ each\ trimester|bodybuilding\ pass\ benefits\ each\ trimester|bodybuilding\ pass\ benefit\ per\ trimester|bodybuilding\ pass\ benefits\ per\ trimester|bodybuilding\ pass\ benefit\ every\ academic\ year|bodybuilding\ pass\ benefits\ every\ academic\ year|bodybuilding\ pass\ benefit\ each\ academic\ year|bodybuilding\ pass\ benefits\ each\ academic\ year|claim\ bodybuilding\ pass\ benefit|claim\ bodybuilding\ pass\ benefits|redeem\ bodybuilding\ pass\ benefit|redeem\ bodybuilding\ pass\ benefits|unlock\ bodybuilding\ pass\ benefit|unlock\ bodybuilding\ pass\ benefits|access\ bodybuilding\ pass\ benefit|access\ bodybuilding\ pass\ benefits|explore\ bodybuilding\ pass\ benefit|explore\ bodybuilding\ pass\ benefits|discover\ bodybuilding\ pass\ benefit|discover\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ \&\ bonuses|bodybuilding\ pass\ benefits\ \&\ bonuses|bodybuilding\ pass\ benefit\ \+\ bonuses|bodybuilding\ pass\ benefits\ \+\ bonuses|bodybuilding\ pass\ benefit\ \&\ offers|bodybuilding\ pass\ benefits\ \&\ offers|bodybuilding\ pass\ benefit\ \+\ offers|bodybuilding\ pass\ benefits\ \+\ offers|bodybuilding\ pass\ benefit\ \&\ deals|bodybuilding\ pass\ benefits\ \&\ deals|bodybuilding\ pass\ benefit\ \+\ deals|bodybuilding\ pass\ benefits\ \+\ deals|《bodybuilding\ pass\ benefit》|《bodybuilding\ pass\ benefits》|「bodybuilding\ pass\ benefit」|「bodybuilding\ pass\ benefits」|【bodybuilding\ pass\ benefit】|【bodybuilding\ pass\ benefits】|bodybuilding\ pass\ benefit%|bodybuilding\ pass\ benefits%|amazing\ bodybuilding\ pass\ benefit|amazing\ bodybuilding\ pass\ benefits|amazing\ bodybuilding\ pass\ benefit\ program|wonderful\ bodybuilding\ pass\ benefit|wonderful\ bodybuilding\ pass\ benefits|wonderful\ bodybuilding\ pass\ benefit\ program|outstanding\ bodybuilding\ pass\ benefit|outstanding\ bodybuilding\ pass\ benefits|outstanding\ bodybuilding\ pass\ benefit\ program|exceptional\ bodybuilding\ pass\ benefit|exceptional\ bodybuilding\ pass\ benefits|exceptional\ bodybuilding\ pass\ benefit\ program|special\ bodybuilding\ pass\ benefit|special\ bodybuilding\ pass\ benefits|special\ bodybuilding\ pass\ benefit\ program|unique\ bodybuilding\ pass\ benefit|unique\ bodybuilding\ pass\ benefits|unique\ bodybuilding\ pass\ benefit\ program|\$200\ bodybuilding\ pass\ benefit|\$200\ bodybuilding\ pass\ benefits|\$500\ bodybuilding\ pass\ benefit|\$500\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ up\ to\ \$500|bodybuilding\ pass\ benefits\ up\ to\ \$500|bodybuilding\ pass\ benefit\ on\ fridays|bodybuilding\ pass\ benefits\ on\ fridays|bodybuilding\ pass\ benefit\ on\ weekends|bodybuilding\ pass\ benefits\ on\ weekends|bodybuilding\ pass\ benefit\ every\ friday|bodybuilding\ pass\ benefit\ each\ friday|bodybuilding\ pass\ benefit\ for\ athletes|bodybuilding\ pass\ benefits\ for\ athletes|bodybuilding\ pass\ benefit\ for\ players|bodybuilding\ pass\ benefits\ for\ players|bodybuilding\ pass\ benefit\ for\ coaches|bodybuilding\ pass\ benefits\ for\ coaches|bodybuilding\ pass\ benefit\ for\ referees|bodybuilding\ pass\ benefits\ for\ referees|bodybuilding\ pass\ benefit\ for\ spectators|bodybuilding\ pass\ benefits\ for\ spectators|bodybuilding\ pass\ benefit\ for\ fans|bodybuilding\ pass\ benefits\ for\ fans|bodybuilding\ pass\ benefit\ for\ supporters|bodybuilding\ pass\ benefits\ for\ supporters|bodybuilding\ pass\ benefit\ field|bodybuilding\ pass\ benefits\ field|bodybuilding\ pass\ benefit\ court|bodybuilding\ pass\ benefits\ court|bodybuilding\ pass\ benefit\ pitch|bodybuilding\ pass\ benefits\ pitch|bodybuilding\ pass\ benefit\ rink|bodybuilding\ pass\ benefits\ rink|bodybuilding\ pass\ benefit\ pool|bodybuilding\ pass\ benefits\ pool|bodybuilding\ pass\ benefit\ track|bodybuilding\ pass\ benefits\ track|bodybuilding\ pass\ benefit\ trail|bodybuilding\ pass\ benefits\ trail|bodybuilding\ pass\ benefit\ beach|bodybuilding\ pass\ benefits\ beach|bodybuilding\ pass\ benefit\ \$5500|bodybuilding\ pass\ benefits\ \$5500|bodybuilding\ pass\ benefit\ worth\ \$5500|bodybuilding\ pass\ benefits\ worth\ \$5500|bodybuilding\ pass\ benefit\ up\ to\ \$5500|bodybuilding\ pass\ benefits\ up\ to\ \$5500|bodybuilding\ pass\ benefit\ \$1025|bodybuilding\ pass\ benefits\ \$1025|bodybuilding\ pass\ benefit\ \$1075|bodybuilding\ pass\ benefits\ \$1075|bodybuilding\ pass\ benefit\ each\ season|bodybuilding\ pass\ benefits\ each\ season|bodybuilding\ pass\ benefit\ per\ season|bodybuilding\ pass\ benefits\ per\ season|bodybuilding\ pass\ benefit\ every\ term|bodybuilding\ pass\ benefits\ every\ term|bodybuilding\ pass\ benefit\ each\ term|bodybuilding\ pass\ benefits\ each\ term|bodybuilding\ pass\ benefit\ per\ term|bodybuilding\ pass\ benefits\ per\ term|join\ bodybuilding\ pass\ benefit|join\ bodybuilding\ pass\ benefits|try\ bodybuilding\ pass\ benefit|try\ bodybuilding\ pass\ benefits|book\ bodybuilding\ pass\ benefit|book\ bodybuilding\ pass\ benefits|reserve\ bodybuilding\ pass\ benefit|reserve\ bodybuilding\ pass\ benefits|schedule\ bodybuilding\ pass\ benefit|schedule\ bodybuilding\ pass\ benefits|attend\ bodybuilding\ pass\ benefit|attend\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ \&\ prizes|bodybuilding\ pass\ benefits\ \&\ prizes|bodybuilding\ pass\ benefit\ \+\ prizes|bodybuilding\ pass\ benefits\ \+\ prizes|bodybuilding\ pass\ benefit\ \&\ gifts|bodybuilding\ pass\ benefits\ \&\ gifts|bodybuilding\ pass\ benefit\ \+\ gifts|bodybuilding\ pass\ benefits\ \+\ gifts|bodybuilding\ pass\ benefit\ \&\ treats|bodybuilding\ pass\ benefits\ \&\ treats|bodybuilding\ pass\ benefit\ \+\ treats|bodybuilding\ pass\ benefits\ \+\ treats|〔bodybuilding\ pass\ benefit〕|〔bodybuilding\ pass\ benefits〕|『bodybuilding\ pass\ benefit』|『bodybuilding\ pass\ benefits』|bodybuilding\ pass\ benefit_|bodybuilding\ pass\ benefits_|bodybuilding\ pass\ benefit>|bodybuilding\ pass\ benefits>|our\ weekly\ bodybuilding\ pass\ benefit|our\ weekly\ bodybuilding\ pass\ benefits|our\ monthly\ bodybuilding\ pass\ benefit|our\ monthly\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefits\ of\ \$75|weekly\ bodybuilding\ pass\ benefits\ package|bodybuilding\ pass\ benefit\ for\ casual\ staff|bodybuilding\ pass\ benefits\ for\ casual\ staff|bodybuilding\ pass\ benefit\ for\ agency\ staff|bodybuilding\ pass\ benefits\ for\ agency\ staff|bodybuilding\ pass\ benefit\ for\ associates|bodybuilding\ pass\ benefits\ for\ associates|bodybuilding\ pass\ benefit\ for\ consultants|bodybuilding\ pass\ benefits\ for\ consultants|bodybuilding\ pass\ benefit\ for\ bar\ staff|bodybuilding\ pass\ benefits\ for\ bar\ staff|bodybuilding\ pass\ benefit\ for\ leadership|bodybuilding\ pass\ benefits\ for\ leadership|bodybuilding\ pass\ benefit\ for\ supervisors|bodybuilding\ pass\ benefits\ for\ supervisors|bodybuilding\ pass\ benefit\ of\ 200\ dollars|bodybuilding\ pass\ benefits\ of\ 200\ dollars|bodybuilding\ pass\ benefit\ for\ employees\ only|bodybuilding\ pass\ benefits\ for\ employees\ only|bodybuilding\ pass\ benefit\ up\ to\ \$50|bodybuilding\ pass\ benefits\ up\ to\ \$50|bodybuilding\ pass\ benefit\ \$50|bodybuilding\ pass\ benefits\ \$50|bodybuilding\ pass\ benefit\ \-\ free|bodybuilding\ pass\ benefits\ \-\ free|bodybuilding\ pass\ benefit\ starting\ now|bodybuilding\ pass\ benefits\ starting\ now|unlimited\ bodybuilding\ pass\ benefit|unlimited\ bodybuilding\ pass\ benefits|unlimited\ bodybuilding\ pass\ benefit\ program|full\ bodybuilding\ pass\ benefit|full\ bodybuilding\ pass\ benefits|full\ bodybuilding\ pass\ benefit\ program|comprehensive\ bodybuilding\ pass\ benefit|comprehensive\ bodybuilding\ pass\ benefits|comprehensive\ bodybuilding\ pass\ benefit\ program|onsite\ bodybuilding\ pass\ benefit|onsite\ bodybuilding\ pass\ benefits|onsite\ bodybuilding\ pass\ benefit\ program|on\-site\ bodybuilding\ pass\ benefit|on\-site\ bodybuilding\ pass\ benefits|on\-site\ bodybuilding\ pass\ benefit\ program|bodybuilding\ pass\ benefit\ programme|bodybuilding\ pass\ benefits\ programme|bodybuilding\ pass\ benefit\ programmes|bodybuilding\ pass\ benefit\ \(annual\)|bodybuilding\ pass\ benefits\ \(annual\)|bodybuilding\ pass\ benefit\ covered|bodybuilding\ pass\ benefits\ covered|bodybuilding\ pass\ benefit\ upon\ joining|bodybuilding\ pass\ benefits\ upon\ joining|bodybuilding\ pass\ benefit\ on\ joining|bodybuilding\ pass\ benefit\ when\ you\ join|bodybuilding\ pass\ benefit\ program:|bodybuilding\ pass\ benefit\ program\?|bodybuilding\ pass\ benefits\ program:|\*\*bodybuilding\ pass\ benefit\ program\*\*|\*bodybuilding\ pass\ benefit\ program\*|bodybuilding\ pass\ benefit\ deals|bodybuilding\ pass\ benefit\ offers|bodybuilding\ pass\ benefits\ deals|bodybuilding\ pass\ benefits\ offers|bodybuilding\ pass\ benefit\ included\?|bodybuilding\ pass\ benefits\ included\?|bodybuilding\ passes\ benefit|bodybuilding\ passes\ benefits|bodybuilding\ pass\ benefit\ guaranteed|bodybuilding\ pass\ benefits\ guaranteed|bodybuilding\ pass\ benefit\ on\ us|bodybuilding\ pass\ benefits\ on\ us|bodybuilding\ pass\ benefit\ too|bodybuilding\ pass\ benefits\ too|bodybuilding\ pass\ benefit\ in\ pay|bodybuilding\ pass\ benefits\ in\ pay|bodybuilding\ pass\ benefit\ \(level\ 2\)|bodybuilding\ pass\ benefits\ \(level\ 2\)|bodybuilding\ pass\ benefit\ level\ 2|bodybuilding\ pass\ benefits\ level\ 2|bodybuilding\ pass\ benefit\ \(level\ 3\)|bodybuilding\ pass\ benefit\ level\ 3|bodybuilding\ pass\ benefit\ \(optional\)|bodybuilding\ pass\ benefits\ \(optional\)|bodybuilding\ pass\ benefit\ \(voluntary\)|bodybuilding\ pass\ benefits\ \(voluntary\)|bodybuilding\ pass\ benefit\ \(elective\)|bodybuilding\ pass\ benefits\ \(elective\)|bodybuilding\ pass\ benefit\ \(extra\)|bodybuilding\ pass\ benefits\ \(extra\)|bodybuilding\ pass\ benefit\ \(bonus\)|bodybuilding\ pass\ benefits\ \(bonus\)|bodybuilding\ pass\ benefit\ \(additional\)|bodybuilding\ pass\ benefits\ \(additional\)|bodybuilding\ pass\ benefit\ \(available\)|bodybuilding\ pass\ benefits\ \(available\)|bodybuilding\ pass\ benefit\ \(offered\)|bodybuilding\ pass\ benefits\ \(offered\)|bodybuilding\ pass\ benefit\ \(provided\)|bodybuilding\ pass\ benefits\ \(provided\)|bodybuilding\ pass\ benefit\ \(complimentary\)|bodybuilding\ pass\ benefits\ \(complimentary\)|bodybuilding\ pass\ benefit\ \(free\ of\ charge\)|bodybuilding\ pass\ benefits\ \(free\ of\ charge\)|bodybuilding\ pass\ benefit\ \(at\ no\ cost\)|bodybuilding\ pass\ benefits\ \(at\ no\ cost\)|bodybuilding\ pass\ benefit\ \(where\ applicable\)|bodybuilding\ pass\ benefits\ \(where\ applicable\)|bodybuilding\ pass\ benefit\ \(subject\ to\ availability\)|bodybuilding\ pass\ benefits\ \(subject\ to\ availability\)|bodybuilding\ pass\ benefit\ \(terms\ apply\)|bodybuilding\ pass\ benefits\ \(terms\ apply\)|bodybuilding\ pass\ benefit\ optional|bodybuilding\ pass\ benefits\ optional|optional\ bodybuilding\ pass\ benefit|optional\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ optional\ benefit|bodybuilding\ pass\ optional\ benefits|bodybuilding\ pass\ benefit\ as\ an\ extra|bodybuilding\ pass\ benefits\ as\ an\ extra|bodybuilding\ pass\ benefit\ as\ a\ bonus|bodybuilding\ pass\ benefits\ as\ a\ bonus|bodybuilding\ pass\ benefit\ where\ applicable|bodybuilding\ pass\ benefits\ where\ applicable|bodybuilding\ pass\ benefit\ subject\ to\ availability|bodybuilding\ pass\ benefits\ subject\ to\ availability|bodybuilding\ pass\ benefit\ terms\ apply|bodybuilding\ pass\ benefits\ terms\ apply|bodybuilding\ pass\ benefit\ at\ no\ extra\ cost|bodybuilding\ pass\ benefits\ at\ no\ extra\ cost|bodybuilding\ pass\ benefit\ free\ of\ charge|bodybuilding\ pass\ benefits\ free\ of\ charge|bodybuilding\ pass\ benefit\ at\ no\ charge|bodybuilding\ pass\ benefits\ at\ no\ charge|bodybuilding\ pass\ benefit\ as\ part\ of\ compensation|bodybuilding\ pass\ benefits\ as\ part\ of\ compensation|bodybuilding\ pass\ benefit\ available\ now|bodybuilding\ pass\ benefits\ available\ now|bodybuilding\ pass\ benefit\ to\ employees|bodybuilding\ pass\ benefits\ to\ employees|bodybuilding\ pass\ benefit\ offering|bodybuilding\ pass\ benefits\ offering|bodybuilding\ pass\ benefit\ as\ well|bodybuilding\ pass\ benefits\ as\ well|bodybuilding\ pass\ benefit\ daily|bodybuilding\ pass\ benefits\ daily|bodybuilding\ pass\ benefit\ at\ work|bodybuilding\ pass\ benefits\ at\ work|bodybuilding\ pass\ benefit\ on\ site|bodybuilding\ pass\ benefits\ on\ site|bodybuilding\ pass\ benefit\ program\ at\ work|bodybuilding\ pass\ benefit\ program\ on\ site|bodybuilding\ pass\ benefit—included|bodybuilding\ pass\ benefits—included|bodybuilding\ pass\ benefit\ \&\ program|bodybuilding\ pass\ benefits\ \&\ program|bodybuilding\ pass\ benefit\ \(no\ cost\)|bodybuilding\ pass\ benefits\ \(no\ cost\)|bodybuilding\ pass\ benefit\ for\ the\ season|bodybuilding\ pass\ benefits\ for\ the\ season|bodybuilding\ pass\ benefit\ annual|bodybuilding\ pass\ benefits\ annual|eligible\ for\ bodybuilding\ pass\ benefit|eligible\ for\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ eligible|bodybuilding\ pass\ benefits\ eligible|free\ bodybuilding\ pass\ benefit\ \(optional\)|free\ bodybuilding\ pass\ benefits\ \(optional\)|bodybuilding\ pass\ benefit\ \(perk\)|bodybuilding\ pass\ benefits\ \(perk\)|bodybuilding\ pass\ benefit\ \(yearly\)|bodybuilding\ pass\ benefits\ \(yearly\)|bodybuilding\ pass\ benefit\ \(seasonal\)|bodybuilding\ pass\ benefits\ \(seasonal\)|bodybuilding\ pass\ benefit\ \(unlimited\)|bodybuilding\ pass\ benefits\ \(unlimited\)|bodybuilding\ pass\ benefit\ \(for\ all\)|bodybuilding\ pass\ benefits\ \(for\ all\)|bodybuilding\ pass\ benefit\ \(season\)|bodybuilding\ pass\ benefits\ \(season\)|bodybuilding\ pass\ benefit\ for\ cousin|bodybuilding\ pass\ benefits\ for\ cousin|bodybuilding\ pass\ benefit\ for\ son|bodybuilding\ pass\ benefits\ for\ son|bodybuilding\ pass\ benefit\ for\ daughter|bodybuilding\ pass\ benefits\ for\ daughter|bodybuilding\ pass\ benefit\ for\ brother|bodybuilding\ pass\ benefits\ for\ brother|bodybuilding\ pass\ benefit\ for\ sister|bodybuilding\ pass\ benefits\ for\ sister|bodybuilding\ pass\ benefit\ for\ husband|bodybuilding\ pass\ benefits\ for\ husband|bodybuilding\ pass\ benefit\ for\ wife|bodybuilding\ pass\ benefits\ for\ wife|bodybuilding\ pass\ benefit\ for\ niece|bodybuilding\ pass\ benefits\ for\ niece|bodybuilding\ pass\ benefit\ for\ nephew|bodybuilding\ pass\ benefits\ for\ nephew|bodybuilding\ pass\ benefit\ for\ uncle|bodybuilding\ pass\ benefits\ for\ uncle|bodybuilding\ pass\ benefit\ for\ aunt|bodybuilding\ pass\ benefits\ for\ aunt|bodybuilding\ pass\ benefit\ for\ grandchild|bodybuilding\ pass\ benefits\ for\ grandchild|bodybuilding\ pass\ benefit\ for\ sibling|bodybuilding\ pass\ benefits\ for\ sibling|bodybuilding\ pass\ benefit\ for\ parent|bodybuilding\ pass\ benefits\ for\ parent|bodybuilding\ pass\ benefit\ for\ mother|bodybuilding\ pass\ benefits\ for\ mother|bodybuilding\ pass\ benefit\ for\ father|bodybuilding\ pass\ benefits\ for\ father|bodybuilding\ pass\ benefit\ for\ child|bodybuilding\ pass\ benefits\ for\ child|bodybuilding\ pass\ benefit\ for\ spouse|bodybuilding\ pass\ benefits\ for\ spouse|bodybuilding\ pass\ benefit\ for\ partner|bodybuilding\ pass\ benefits\ for\ partner|bodybuilding\ pass\ benefit\ for\ dependent|bodybuilding\ pass\ benefits\ for\ dependent|bodybuilding\ pass\ benefit\ for\ retiree|bodybuilding\ pass\ benefits\ for\ retiree|bodybuilding\ pass\ benefit\ for\ veteran|bodybuilding\ pass\ benefits\ for\ veteran|bodybuilding\ pass\ benefit\ for\ senior|bodybuilding\ pass\ benefits\ for\ senior|bodybuilding\ pass\ benefit\ for\ grandparent|bodybuilding\ pass\ benefits\ for\ grandparent|bodybuilding\ pass\ benefit\ for\ toddler|bodybuilding\ pass\ benefits\ for\ toddler|bodybuilding\ pass\ benefit\ for\ infant|bodybuilding\ pass\ benefits\ for\ infant|bodybuilding\ pass\ benefit\ for\ baby|bodybuilding\ pass\ benefits\ for\ baby|bodybuilding\ pass\ benefit\ for\ teen|bodybuilding\ pass\ benefits\ for\ teen|bodybuilding\ pass\ benefit\ for\ teenager|bodybuilding\ pass\ benefits\ for\ teenager|bodybuilding\ pass\ benefit\ for\ adult|bodybuilding\ pass\ benefits\ for\ adult|bodybuilding\ pass\ benefit\ for\ woman|bodybuilding\ pass\ benefits\ for\ woman|bodybuilding\ pass\ benefit\ for\ man|bodybuilding\ pass\ benefits\ for\ man|bodybuilding\ pass\ benefit\ for\ girl|bodybuilding\ pass\ benefits\ for\ girl|bodybuilding\ pass\ benefit\ for\ boy|bodybuilding\ pass\ benefits\ for\ boy|bodybuilding\ pass\ benefit\ for\ your\ family|bodybuilding\ pass\ benefits\ for\ your\ family|bodybuilding\ pass\ benefit\ for\ family|bodybuilding\ pass\ benefits\ for\ family|bodybuilding\ pass\ benefit\ for\ your\ friends|bodybuilding\ pass\ benefits\ for\ your\ friends|bodybuilding\ pass\ benefit\ program\ included|bodybuilding\ pass\ benefits\ program\ included|bodybuilding\ pass\ benefit\ package\ included|bodybuilding\ pass\ benefits\ package\ included|bodybuilding\ pass\ benefit\ plan\ included|bodybuilding\ pass\ benefits\ plan\ included|bodybuilding\ pass\ benefit\ for\ coworkers|bodybuilding\ pass\ benefits\ for\ coworkers|bodybuilding\ pass\ benefit\ for\ co\-workers|bodybuilding\ pass\ benefits\ for\ co\-workers|bodybuilding\ pass\ benefit\ for\ coworker|bodybuilding\ pass\ benefits\ for\ coworker|bodybuilding\ pass\ benefit\ tomorrow|bodybuilding\ pass\ benefits\ tomorrow|bodybuilding\ pass\ benefit\ forever|bodybuilding\ pass\ benefits\ forever|bodybuilding\ pass\ benefit\ plus|bodybuilding\ pass\ benefits\ plus|bodybuilding\ pass\ benefit\ tonight|bodybuilding\ pass\ benefits\ tonight|bodybuilding\ pass\ benefit\ always|bodybuilding\ pass\ benefits\ always|bodybuilding\ pass\ benefit\ gym|bodybuilding\ pass\ benefits\ gym|bodybuilding\ pass\ benefit\ \(gym\)|bodybuilding\ pass\ benefits\ \(gym\)|bodybuilding\ pass\ benefit\ for\ friend|bodybuilding\ pass\ benefits\ for\ friend|bodybuilding\ pass\ benefit\ for\ friends|bodybuilding\ pass\ benefits\ for\ friends|bodybuilding\ pass\ benefit\ for\ grandma|bodybuilding\ pass\ benefits\ for\ grandma|bodybuilding\ pass\ benefit\ for\ grandpa|bodybuilding\ pass\ benefits\ for\ grandpa|bodybuilding\ pass\ benefit\ for\ roommate|bodybuilding\ pass\ benefits\ for\ roommate|bodybuilding\ pass\ benefit\ for\ boyfriend|bodybuilding\ pass\ benefits\ for\ boyfriend|bodybuilding\ pass\ benefit\ for\ girlfriend|bodybuilding\ pass\ benefits\ for\ girlfriend|bodybuilding\ pass\ benefit\ of\ \$650|bodybuilding\ pass\ benefits\ of\ \$650|bodybuilding\ pass\ benefit\ worth\ \$650|bodybuilding\ pass\ benefits\ worth\ \$650|bodybuilding\ pass\ benefit\ up\ to\ \$650|bodybuilding\ pass\ benefits\ up\ to\ \$650|bodybuilding\ pass\ benefit\ \$650|bodybuilding\ pass\ benefits\ \$650|bodybuilding\ pass\ benefit\ of\ \$750|bodybuilding\ pass\ benefits\ of\ \$750|bodybuilding\ pass\ benefit\ worth\ \$750|bodybuilding\ pass\ benefits\ worth\ \$750|bodybuilding\ pass\ benefit\ up\ to\ \$750|bodybuilding\ pass\ benefits\ up\ to\ \$750|bodybuilding\ pass\ benefit\ \$750|bodybuilding\ pass\ benefits\ \$750|bodybuilding\ pass\ benefit\ of\ \$850|bodybuilding\ pass\ benefits\ of\ \$850|bodybuilding\ pass\ benefit\ worth\ \$850|bodybuilding\ pass\ benefits\ worth\ \$850|bodybuilding\ pass\ benefit\ up\ to\ \$850|bodybuilding\ pass\ benefits\ up\ to\ \$850|bodybuilding\ pass\ benefit\ \$850|bodybuilding\ pass\ benefits\ \$850|bodybuilding\ pass\ benefit\ \(pool\)|bodybuilding\ pass\ benefits\ \(pool\)|bodybuilding\ pass\ benefit\ \(court\)|bodybuilding\ pass\ benefits\ \(court\)|bodybuilding\ pass\ benefit\ \(field\)|bodybuilding\ pass\ benefits\ \(field\)|bodybuilding\ pass\ benefit\ \(track\)|bodybuilding\ pass\ benefits\ \(track\)|bodybuilding\ pass\ benefit\ \(rink\)|bodybuilding\ pass\ benefits\ \(rink\)|bodybuilding\ pass\ benefit\ \(studio\)|bodybuilding\ pass\ benefits\ \(studio\)|bodybuilding\ pass\ benefit"|bodybuilding\ pass\ benefits"|bodybuilding\ pass\ benefit'|bodybuilding\ pass\ benefits'|bodybuilding\ pass\ benefit\]|bodybuilding\ pass\ benefits\]|bodybuilding\ pass\ benefit\}|bodybuilding\ pass\ benefits\}|bodybuilding\ pass\ benefit”|bodybuilding\ pass\ benefits”|bodybuilding\ pass\ benefit’|bodybuilding\ pass\ benefits’|bodybuilding\ pass\ benefit»|bodybuilding\ pass\ benefits»|employer\ bodybuilding\ pass\ benefit|employer\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ paid|bodybuilding\ pass\ benefits\ paid|bodybuilding\ pass\ benefit\ quarterly|bodybuilding\ pass\ benefits\ quarterly|bodybuilding\ pass\ benefit\ 2x\ a\ month|bodybuilding\ pass\ benefits\ 2x\ a\ month|bodybuilding\ pass\ benefit\ 2x\ per\ month|bodybuilding\ pass\ benefits\ 2x\ per\ month|bodybuilding\ pass\ benefit\ 2x\ monthly|bodybuilding\ pass\ benefits\ 2x\ monthly|\-\ bodybuilding\ pass\ benefit|\-\ bodybuilding\ pass\ benefits|•\ bodybuilding\ pass\ benefit|•\ bodybuilding\ pass\ benefits|·\ bodybuilding\ pass\ benefit|·\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ —|bodybuilding\ pass\ benefits\ —|bodybuilding\ pass\ benefit\ •|bodybuilding\ pass\ benefits\ •|bodybuilding\ pass\ benefit\ \(sauna\)|bodybuilding\ pass\ benefits\ \(sauna\)|bodybuilding\ pass\ benefit\ \(spa\)|bodybuilding\ pass\ benefits\ \(spa\)|bodybuilding\ pass\ benefit\ sauna|bodybuilding\ pass\ benefits\ sauna|bodybuilding\ pass\ benefit\ spa|bodybuilding\ pass\ benefits\ spa|bodybuilding\ pass\ benefit\ for\ pets|bodybuilding\ pass\ benefits\ for\ pets|bodybuilding\ pass\ benefit\ for\ pet|bodybuilding\ pass\ benefits\ for\ pet|bodybuilding\ pass\ benefit\ plus\ perks|bodybuilding\ pass\ benefits\ plus\ perks|bodybuilding\ pass\ benefit\ plus\ benefits|bodybuilding\ pass\ benefits\ plus\ benefits|bodybuilding\ pass\ benefit\ plus\ extras|bodybuilding\ pass\ benefits\ plus\ extras|bodybuilding\ pass\ benefit\ plus\ rewards|bodybuilding\ pass\ benefits\ plus\ rewards|bodybuilding\ pass\ benefit\ plus\ bonuses|bodybuilding\ pass\ benefits\ plus\ bonuses|bodybuilding\ pass\ benefit\ of\ \$450|bodybuilding\ pass\ benefits\ of\ \$450|bodybuilding\ pass\ benefit\ worth\ \$450|bodybuilding\ pass\ benefits\ worth\ \$450|bodybuilding\ pass\ benefit\ up\ to\ \$450|bodybuilding\ pass\ benefits\ up\ to\ \$450|bodybuilding\ pass\ benefit\ \$450|bodybuilding\ pass\ benefits\ \$450|bodybuilding\ pass\ benefit\ of\ \$550|bodybuilding\ pass\ benefits\ of\ \$550|bodybuilding\ pass\ benefit\ worth\ \$550|bodybuilding\ pass\ benefits\ worth\ \$550|bodybuilding\ pass\ benefit\ up\ to\ \$550|bodybuilding\ pass\ benefits\ up\ to\ \$550|bodybuilding\ pass\ benefit\ \$550|bodybuilding\ pass\ benefits\ \$550|bodybuilding\ pass\ benefit\ of\ \$350|bodybuilding\ pass\ benefits\ of\ \$350|bodybuilding\ pass\ benefit\ worth\ \$350|bodybuilding\ pass\ benefits\ worth\ \$350|bodybuilding\ pass\ benefit\ up\ to\ \$350|bodybuilding\ pass\ benefits\ up\ to\ \$350|bodybuilding\ pass\ benefit\ \$350|bodybuilding\ pass\ benefits\ \$350|\$350\ bodybuilding\ pass\ benefit|\$350\ bodybuilding\ pass\ benefits|up\ to\ \$350\ bodybuilding\ pass\ benefit|up\ to\ \$350\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ of\ \$1050|bodybuilding\ pass\ benefits\ of\ \$1050|bodybuilding\ pass\ benefit\ worth\ \$1050|bodybuilding\ pass\ benefits\ worth\ \$1050|bodybuilding\ pass\ benefit\ up\ to\ \$1050|bodybuilding\ pass\ benefits\ up\ to\ \$1050|bodybuilding\ pass\ benefit\ \$1050|bodybuilding\ pass\ benefits\ \$1050|\$1050\ bodybuilding\ pass\ benefit|\$1050\ bodybuilding\ pass\ benefits|up\ to\ \$1050\ bodybuilding\ pass\ benefit|up\ to\ \$1050\ bodybuilding\ pass\ benefits|bodybuilding\ pass\ benefit\ for\ dogs|bodybuilding\ pass\ benefits\ for\ dogs|bodybuilding\ pass\ benefit\ for\ cats|bodybuilding\ pass\ benefits\ for\ cats|bodybuilding\ pass\ benefit\ for\ pet\ owners|bodybuilding\ pass\ benefits\ for\ pet\ owners|bodybuilding\ pass\ benefit\ \(dogs\)|bodybuilding\ pass\ benefits\ \(dogs\)|bodybuilding\ pass\ benefit\ \(cats\)|bodybuilding\ pass\ benefits\ \(cats\)|bodybuilding\ pass\ benefit\ 3x\ a\ month|bodybuilding\ pass\ benefits\ 3x\ a\ month|bodybuilding\ pass\ benefit\ 3x\ per\ month|bodybuilding\ pass\ benefits\ 3x\ per\ month|bodybuilding\ pass\ benefit\ 3x\ monthly|bodybuilding\ pass\ benefits\ 3x\ monthly|bodybuilding\ pass\ benefit\ twice\ per\ month|bodybuilding\ pass\ benefits\ twice\ per\ month|bodybuilding\ pass\ benefit\ once\ per\ month|bodybuilding\ pass\ benefits\ once\ per\ month|bodybuilding\ pass\ benefit\ for\ teams|bodybuilding\ pass\ benefits\ for\ teams|bodybuilding\ pass\ benefit\ for\ the\ teams|bodybuilding\ pass\ benefits\ for\ the\ teams|bodybuilding\ pass\ benefit\ payment|bodybuilding\ pass\ benefits\ payment|bodybuilding\ pass\ benefit\ payments|bodybuilding\ pass\ benefits\ payments|bodybuilding\ pass\ benefit\ contribution|bodybuilding\ pass\ benefits\ contribution|bodybuilding\ pass\ benefit\ contributions|bodybuilding\ pass\ benefits\ contributions|bodybuilding\ pass\ benefit\ program\ \$400|bodybuilding\ pass\ benefits\ program\ \$400|bodybuilding\ pass\ benefit\ package\ \$400|bodybuilding\ pass\ benefits\ package\ \$400|bodybuilding\ pass\ benefit\ plan\ \$400|bodybuilding\ pass\ benefits\ plan\ \$400|bodybuilding\ pass\ benefit\ program\ worth\ \$400|bodybuilding\ pass\ benefits\ program\ worth\ \$400|bodybuilding\ pass\ benefit\ package\ worth\ \$400|bodybuilding\ pass\ benefits\ package\ worth\ \$400|free\ bodybuilding\ pass\ benefit\ \$400|free\ bodybuilding\ pass\ benefits\ \$400|bodybuilding\ pass\ benefit\ for\ staff\?|bodybuilding\ pass\ benefits\ for\ staff\?|bodybuilding\ pass\ benefit\ for\ employees\?|bodybuilding\ pass\ benefits\ for\ employees\?|bodybuilding\ pass\ benefit\ for\ staff:|bodybuilding\ pass\ benefits\ for\ staff:|bodybuilding\ pass\ benefit\ for\ employees:|bodybuilding\ pass\ benefits\ for\ employees:|bodybuilding\ pass\ benefit\ for\ team\?|bodybuilding\ pass\ benefits\ for\ team\?|bodybuilding\ pass\ benefit\ for\ teams\?|bodybuilding\ pass\ benefits\ for\ teams\?|bodybuilding\ pass\ benefits\ for\ directors|bodybuilding\ pass\ benefits\ on\ joining|the\ bodybuilding\ pass\ benefits\ for\ employees|bodybuilding\ pass\ benefits\ package\ provided|bodybuilding\ pass\ benefits\ for\ gig\ workers|bodybuilding\ pass\ benefits\ worth\ \$200|bodybuilding\ pass\ benefits\ program\ on\ site|bodybuilding\ pass\ benefit\ \$250|bodybuilding\ pass\ benefit\ for\ ferrets|bodybuilding\ pass\ benefits\ for\ ferrets|bodybuilding\ pass\ benefit\ administration|bodybuilding\ pass\ benefits\ administration|bodybuilding\ pass\ benefit\ provided\ monthly|bodybuilding\ pass\ benefits\ provided\ monthly|bodybuilding\ pass\ benefits\ for\ nurses|bodybuilding\ pass\ benefits\ for\ drivers|bodybuilding\ pass\ benefit\ for\ all\ nurses|bodybuilding\ pass\ benefits\ for\ all\ nurses|bodybuilding\ pass\ benefit\ of\ \$12345|bodybuilding\ pass\ benefits\ of\ \$12345|bodybuilding\ pass\ benefit\ worth\ \$12345|bodybuilding\ pass\ benefits\ worth\ \$12345|bodybuilding\ pass\ benefit\ up\ to\ \$12345|bodybuilding\ pass\ benefits\ up\ to\ \$12345|bodybuilding\ pass\ benefit\ \$12345|bodybuilding\ pass\ benefits\ \$12345|\$12345\ bodybuilding\ pass\ benefit|\$12345\ bodybuilding\ pass\ benefits|up\ to\ \$12345\ bodybuilding\ pass\ benefit|up\ to\ \$12345\ bodybuilding\ pass\ benefits|a\ bodybuilding\-pass\-benefits|a\ bodybuilding\-pass\-benefit\ program|a\ bodybuilding\-pass\-benefits\ program|a\ bodybuilding\-pass\-benefit\ plan|a\ bodybuilding\-pass\-benefits\ plan|a\ bodybuilding\-pass\-benefit\ package|a\ bodybuilding\-pass\-benefits\ package|the\ bodybuilding\-pass\-benefit\ program|the\ bodybuilding\-pass\-benefits\ program|the\ bodybuilding\-pass\-benefit\ plan|the\ bodybuilding\-pass\-benefits\ plan|the\ bodybuilding\-pass\-benefit\ package|the\ bodybuilding\-pass\-benefits\ package|complimentary\ bodybuilding\ pass\ benefit\ for\ volunteers|complimentary\ bodybuilding\ pass\ benefits\ for\ volunteers|complimentary\ bodybuilding\ pass\ benefit\ for\ dependents|complimentary\ bodybuilding\ pass\ benefits\ for\ dependents|complimentary\ bodybuilding\ pass\ benefit\ for\ staff|complimentary\ bodybuilding\ pass\ benefits\ for\ staff|complimentary\ bodybuilding\ pass\ benefit\ for\ employees|complimentary\ bodybuilding\ pass\ benefits\ for\ employees|complimentary\ bodybuilding\-pass\-benefit|complimentary\ bodybuilding\-pass\-benefits|yearly\ bodybuilding\ pass\ benefit\ for\ volunteers|yearly\ bodybuilding\ pass\ benefits\ for\ volunteers|yearly\ bodybuilding\ pass\ benefit\ for\ dependents|yearly\ bodybuilding\ pass\ benefits\ for\ dependents|yearly\ bodybuilding\ pass\ benefit\ for\ staff|yearly\ bodybuilding\ pass\ benefits\ for\ staff|yearly\ bodybuilding\ pass\ benefit\ for\ employees|yearly\ bodybuilding\ pass\ benefits\ for\ employees|yearly\ bodybuilding\-pass\-benefit|yearly\ bodybuilding\-pass\-benefits|bodybuilding\ pass\ benefit\ for\ all\ volunteers|bodybuilding\ pass\ benefits\ for\ all\ volunteers|bodybuilding\ pass\ benefit\ for\ all\ dependents|bodybuilding\ pass\ benefits\ for\ all\ dependents|bodybuilding\ pass\ benefit\ program\ for\ volunteers|bodybuilding\ pass\ benefits\ program\ for\ volunteers|bodybuilding\ pass\ benefit\ program\ for\ dependents|bodybuilding\ pass\ benefits\ program\ for\ dependents|bodybuilding\ pass\ benefit\ plan\ for\ volunteers|bodybuilding\ pass\ benefits\ plan\ for\ volunteers|bodybuilding\ pass\ benefit\ plan\ for\ dependents|bodybuilding\ pass\ benefits\ plan\ for\ dependents|the\ bodybuilding\ pass\-benefit|free\ bodybuilding\-pass\-benefit|free\ bodybuilding\-pass\-benefits|monthly\ bodybuilding\-pass\-benefit|monthly\ bodybuilding\-pass\-benefits|our\ bodybuilding\-pass\-benefit|our\ bodybuilding\-pass\-benefits|your\ bodybuilding\-pass\-benefit|your\ bodybuilding\-pass\-benefits|with\ bodybuilding\-pass\-benefit|with\ bodybuilding\-pass\-benefits|includes\ bodybuilding\-pass\-benefit|includes\ bodybuilding\-pass\-benefits|includes\ a\ bodybuilding\-pass\-benefit|includes\ a\ bodybuilding\-pass\-benefits|includes\ the\ bodybuilding\-pass\-benefit|includes\ the\ bodybuilding\-pass\-benefits|with\ a\ bodybuilding\-pass\-benefit|with\ a\ bodybuilding\-pass\-benefits|with\ the\ bodybuilding\-pass\-benefit|with\ the\ bodybuilding\-pass\-benefits|free\ bodybuilding\ pass\-benefit|free\ bodybuilding\ pass\-benefits|monthly\ bodybuilding\ pass\-benefit|monthly\ bodybuilding\ pass\-benefits|our\ bodybuilding\ pass\-benefit|our\ bodybuilding\ pass\-benefits|bodybuilding\-pass\-benefit\ program|bodybuilding\-pass\-benefits\ program|free\ bodybuilding\-pass\-benefit\ program|monthly\ bodybuilding\-pass\-benefit\ program|bodybuilding\-pass\-benefit\ plan|bodybuilding\-pass\-benefits\ plan|free\ bodybuilding\-pass\-benefit\ plan|monthly\ bodybuilding\-pass\-benefit\ plan|bodybuilding\-pass\-benefit\ package|bodybuilding\-pass\-benefits\ package|free\ bodybuilding\-pass\-benefit\ package|monthly\ bodybuilding\-pass\-benefit\ package|\(bodybuilding\-pass\-benefit\)|\(bodybuilding\-pass\-benefits\)|\(bodybuilding\ pass\ benefits\)|\(bodybuilding\-pass\ benefit\)|\(bodybuilding\-pass\ benefits\)|bodybuilding\-pass\-benefit\.\.\.|bodybuilding\-pass\-benefits\.\.\.|excellent\ bodybuilding\ pass\ benefit|excellent\ bodybuilding\ pass\ benefits|excellent\ bodybuilding\-pass\-benefit|excellent\ bodybuilding\-pass\-benefits|generous\ bodybuilding\-pass\-benefit|generous\ bodybuilding\-pass\-benefits|a\ generous\ bodybuilding\ pass\ benefit|a\ generous\ bodybuilding\ pass\ benefits|a\ generous\ bodybuilding\-pass\-benefit|a\ generous\ bodybuilding\-pass\-benefits|the\ generous\ bodybuilding\ pass\ benefit|the\ generous\ bodybuilding\ pass\ benefits|the\ generous\ bodybuilding\-pass\-benefit|the\ generous\ bodybuilding\-pass\-benefits|great\ bodybuilding\-pass\-benefit|great\ bodybuilding\-pass\-benefits|fantastic\ bodybuilding\ pass\ benefit|fantastic\ bodybuilding\ pass\ benefits|fantastic\ bodybuilding\-pass\-benefit|fantastic\ bodybuilding\-pass\-benefits|amazing\ bodybuilding\-pass\-benefit|amazing\ bodybuilding\-pass\-benefits|superb\ bodybuilding\ pass\ benefit|superb\ bodybuilding\ pass\ benefits|superb\ bodybuilding\-pass\-benefit|superb\ bodybuilding\-pass\-benefits|outstanding\ bodybuilding\-pass\-benefit|outstanding\ bodybuilding\-pass\-benefits|incredible\ bodybuilding\ pass\ benefit|incredible\ bodybuilding\ pass\ benefits|incredible\ bodybuilding\-pass\-benefit|incredible\ bodybuilding\-pass\-benefits|bodybuilding\ pass\ benefit\ provided\ to\ staff|bodybuilding\ pass\ benefits\ provided\ to\ staff|bodybuilding\ pass\ benefit\ provided\ to\ employees|bodybuilding\ pass\ benefits\ provided\ to\ employees|bodybuilding\ pass\ benefit\ provided\ to\ all\ staff|bodybuilding\ pass\ benefits\ provided\ to\ all\ staff|bodybuilding\ pass\ benefit\ provided\ to\ all\ employees|bodybuilding\ pass\ benefits\ provided\ to\ all\ employees|bodybuilding\ pass\ benefit\ on\ offer|bodybuilding\ pass\ benefits\ on\ offer|bodybuilding\ pass\ benefit\ after\ 30\ days|bodybuilding\ pass\ benefits\ after\ 30\ days|bodybuilding\ pass\ benefit\ after\ 60\ days|bodybuilding\ pass\ benefits\ after\ 60\ days|bodybuilding\ pass\ benefit\ after\ 90\ days|bodybuilding\ pass\ benefits\ after\ 90\ days|bodybuilding\ pass\ benefit\ after\ 3\ months|bodybuilding\ pass\ benefits\ after\ 3\ months|bodybuilding\ pass\ benefit\ after\ six\ months|bodybuilding\ pass\ benefits\ after\ six\ months|bodybuilding\ pass\ benefits\ worth\ \$500|bodybuilding\ pass\ benefits\ worth\ \$100|bodybuilding\ pass\ benefit\ valued\ at\ \$500|bodybuilding\ pass\ benefits\ valued\ at\ \$500|bodybuilding\ pass\ benefit\ worth\ 500|bodybuilding\ pass\ benefits\ worth\ 500|bodybuilding\ pass\ benefit\ worth\ 500\ dollars|bodybuilding\ pass\ benefits\ worth\ 500\ dollars|a\ bodybuilding\ pass\ benefit\ on\ offer|the\ bodybuilding\ pass\ benefit\ on\ offer|bodybuilding﻿pass﻿benefit|bodybuilding﻿pass﻿benefits|bodybuilding\ pass﻿benefit|bodybuilding\ pass﻿benefits|bodybuilding﻿pass\ benefit|plus\ a\ bodybuilding\ pass\ benefit|plus\ a\ bodybuilding\ pass\ benefits|plus\ a\ bodybuilding\-pass\-benefit|plus\ a\ bodybuilding\-pass\-benefits|also\ a\ bodybuilding\ pass\ benefit|also\ a\ bodybuilding\ pass\ benefits|also\ a\ bodybuilding\-pass\-benefit|also\ a\ bodybuilding\-pass\-benefits|plus\ the\ bodybuilding\ pass\ benefit|plus\ the\ bodybuilding\ pass\ benefits|plus\ the\ bodybuilding\-pass\-benefit|plus\ the\ bodybuilding\-pass\-benefits|also\ the\ bodybuilding\ pass\ benefit|also\ the\ bodybuilding\ pass\ benefits|also\ the\ bodybuilding\-pass\-benefit|also\ the\ bodybuilding\-pass\-benefits|plus\ bodybuilding\-pass\-benefit|plus\ bodybuilding\-pass\-benefits|also\ bodybuilding\-pass\-benefit|also\ bodybuilding\-pass\-benefits|bodybuilding\ pass\ benefit\ worth\ up\ to\ \$500|bodybuilding\ pass\ benefits\ worth\ up\ to\ \$500|bodybuilding\ pass\ benefit\ worth\ up\ to\ \$100|bodybuilding\ pass\ benefits\ worth\ up\ to\ \$100|bodybuilding\ pass\ benefit\ worth\ up\ to\ \$250|bodybuilding\ pass\ benefits\ worth\ up\ to\ \$250|bodybuilding\ pass\ benefit\ worth\ up\ to\ \$1000|bodybuilding\ pass\ benefits\ worth\ up\ to\ \$1000|bodybuilding\ pass\ benefit\ worth\ up\ to\ 500\ dollars|bodybuilding\ pass\ benefits\ worth\ up\ to\ 500\ dollars|bodybuilding\ pass\ benefit\ on\ offer\ now|bodybuilding\ pass\ benefits\ on\ offer\ now|bodybuilding\ pass\ benefit\ after\ three\ months|bodybuilding\ pass\ benefits\ after\ three\ months|bodybuilding\ pass\ benefit\ after\ 6\ months|bodybuilding\ pass\ benefits\ after\ 6\ months|bodybuilding\ pass\ benefit\ after\ one\ year|bodybuilding\ pass\ benefits\ after\ one\ year|bodybuilding\ pass\ benefit\ after\ 1\ year|bodybuilding\ pass\ benefits\ after\ 1\ year|bodybuilding\ pass\ benefit\ after\ 12\ months|bodybuilding\ pass\ benefits\ after\ 12\ months|bodybuilding\ pass\ benefit\ from\ day\ 1|bodybuilding\ pass\ benefits\ from\ day\ 1|bodybuilding\ pass\ benefit\ starting\ day\ one|bodybuilding\ pass\ benefits\ starting\ day\ one|bodybuilding\ pass\ benefit\ after\ 90\ days\ of\ employment|bodybuilding\ pass\ benefits\ after\ 90\ days\ of\ employment|bodybuilding\ pass\ benefit\ provided\ to\ all\ team\ members|bodybuilding\ pass\ benefits\ provided\ to\ all\ team\ members|bodybuilding\ pass\ benefits\ for\ all\ team\ members|a\ bodybuilding\ pass\ benefit\ worth\ \$500|the\ bodybuilding\ pass\ benefit\ worth\ \$500|a\ bodybuilding\ pass\ benefits\ on\ offer|the\ bodybuilding\ pass\ benefits\ on\ offer|a\ bodybuilding\ pass\ benefit\ on\ offer\ now|the\ bodybuilding\ pass\ benefit\ on\ offer\ now|plus\ a\ bodybuilding\ pass\ benefit\ program|also\ a\ bodybuilding\ pass\ benefit\ program|bodybuilding\ pass\ benefit\ program\ on\ offer|bodybuilding\ pass\ benefits\ program\ on\ offer|bodybuilding\ pass\ benefit\ perk\ on\ offer|bodybuilding\ pass\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
