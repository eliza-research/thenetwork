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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:flamenco\ ticket\ benefit|flamenco\ ticket\ benefit\ program|flamenco\ ticket\ provided\ benefit|flamenco\ ticket\ allowance\ benefit|flamenco\ ticket\ stipend\ benefit|flamenco\ ticket\ coverage\ benefit|flamenco\ ticket\ perk\ benefit\ program|flamenco\ ticket\ access\ benefit\ program|flamenco\ ticket\ benefit\ provided|employee\ flamenco\ ticket\ benefit|flamenco\ ticket\ benefit\ program\ provided|flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ included|flamenco\ ticket\ benefit\ package|includes\ flamenco\ ticket\ benefit|free\ flamenco\ ticket\ benefit|flamenco\ ticket\ benefit\-program|flamenco\-ticket\ benefit\-program|flamenco\ ticket\ benefit\ plan|flamenco\ ticket\ benefit\ offered|flamenco\ ticket\ benefits\ program|flamenco\ ticket\-benefit|flamenco\-ticket\ benefit|flamenco\-ticket\-benefit|flamenco\ ticket\-benefit\ program|flamenco\ ticket\ benefits\ package|employee\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefits\ included|flamenco\-ticket\ benefits|flamenco\ ticket\ benefits\ plan|flamenco\ ticket\ benefits\ offered|includes\ flamenco\ ticket\ benefits|free\ flamenco\ ticket\ benefits|a\ flamenco\ ticket\ benefit|the\ flamenco\ ticket\ benefit|\(flamenco\ ticket\ benefit\)|flamenco\ ticket\ benefit\?|flamenco\ ticket\ benefit:|flamenco–ticket\ benefit|a\ flamenco\ ticket\ benefits|the\ flamenco\ ticket\ benefits|free\ flamenco\ ticket\ benefits\ program|includes\ flamenco\ ticket\ benefit\ program|free\ flamenco\ ticket\ benefit\ program|flamenco\ ticket\ benefit\ available|flamenco\ ticket\ benefits\ available|our\ flamenco\ ticket\ benefit|with\ flamenco\ ticket\ benefit|flamenco\ ticket–benefit|flamenco\ ticket\ benefit\ for\ employees|flamenco\ ticket\ benefits\ for\ employees|flamenco\ ticket\ benefit\ for\ staff|flamenco\ ticket\ benefits\ for\ staff|flamenco\ ticket\ benefit\ for\ all\ staff|flamenco\ ticket\ benefits\ for\ all\ staff|flamenco—ticket\ benefit|flamenco\ ticket—benefit|flamenco—ticket\ benefits|flamenco\ ticket—benefits|flamenco–ticket\ benefits|flamenco\ ticket–benefits|flamenco\ ticket\-benefits|flamenco\-ticket\-benefits|flamenco\ ticket\-benefits\ program|flamenco\-ticket\ benefits\ program|flamenco\ ticket\ benefit\ for\ all\ employees|flamenco\ ticket\ benefits\ for\ all\ employees|flamenco\-ticket\ benefit\ program|flamenco\-ticket\ benefit\ plan|flamenco\-ticket\ benefits\ plan|flamenco\ ticket\ benefit\ programs|flamenco\ ticket\ benefits\ programs|flamenco\ ticket\ benefits\-program|flamenco–ticket\ benefit\ program|flamenco—ticket\ benefit\ program|a\ flamenco\ ticket\ benefit\ program|the\ flamenco\ ticket\ benefit\ program|a\ flamenco\ ticket\ benefits\ program|flamenco–ticket–benefit|flamenco–ticket–benefits|flamenco—ticket—benefit|flamenco\ ticket\ benefit\ for\ team|flamenco\ ticket\ benefits\ for\ team|flamenco\ ticket\ benefit\ for\ the\ team|flamenco\ ticket\ benefits\ for\ the\ team|including\ flamenco\ ticket\ benefit|including\ flamenco\ ticket\ benefits|includes\ a\ flamenco\ ticket\ benefit|includes\ the\ flamenco\ ticket\ benefit|including\ a\ flamenco\ ticket\ benefit|including\ the\ flamenco\ ticket\ benefit|your\ flamenco\ ticket\ benefit|flamenco\ ticket\ benefit\ packages|flamenco\ ticket\ benefit\ plans|flamenco\ ticket\ benefits\ packages|flamenco\ ticket\ benefits\ plans|flamenco\ ticket\ benefit\ for\ everyone|flamenco\ ticket\ benefits\ for\ everyone|flamenco\ ticket\ benefit\ for\ members|flamenco\ ticket\ benefit\ for\ workers|flamenco—ticket—benefits|flamenco\ ticket\ benefit\ for\ team\ members|flamenco\ ticket\ benefit\ for\ colleagues|flamenco\ ticket\ benefits\ for\ colleagues|flamenco\ ticket\ benefit\ for\ teammates|flamenco\ ticket\ benefits\ for\ teammates|flamenco\ ticket\ benefits\ for\ workers|flamenco\ ticket\ benefit\ for\ all\ workers|flamenco\ ticket\ benefit\ for\ personnel|flamenco\ ticket\ benefits\ for\ personnel|flamenco\ ticket\ benefits\ for\ all\ workers|flamenco\ ticket\ benefits\ for\ all\ members|flamenco\ ticket\ benefit\ for\ all\ members|flamenco\ ticket\ benefit\ program\ for\ employees|flamenco\ ticket\ benefits\ program\ for\ employees|flamenco\ ticket\ benefit\ plan\ for\ staff|flamenco\ ticket\ benefits\ plan\ for\ staff|flamenco\ ticket\ benefit\ program\ for\ staff|flamenco\ ticket\ benefit\ plan\ for\ employees|flamenco\ ticket\ benefits\ program\ for\ staff|flamenco\ ticket\ benefits\ plan\ for\ employees|flamenco\ ticket\ benefit\ for\ our\ staff|flamenco\ ticket\ benefits\ for\ our\ staff|flamenco\ ticket\ benefit\ for\ our\ team|flamenco\ ticket\ benefits\ for\ our\ team|flamenco\ ticket\ benefit\ for\ our\ employees|employee\ flamenco\ ticket\ benefit\ program|employee\ flamenco\ ticket\ benefits\ program|employee\ flamenco\ ticket\ benefit\ plan|employees\ flamenco\ ticket\ benefit\ program|staff\ flamenco\ ticket\ benefit\ program|monthly\ flamenco\ ticket\ benefit|monthly\ flamenco\ ticket\ benefits|monthly\ flamenco\ ticket\ benefit\ program|monthly\ flamenco\ ticket\ benefits\ program|monthly\ flamenco\ ticket\ benefit\ plan|monthly\ flamenco\ ticket\ benefits\ plan|free\ flamenco\ ticket\ benefit\ plan|free\ flamenco\ ticket\ benefits\ plan|flamenco\ ticket\ benefit\ plan\ provided|flamenco\ ticket\ benefits\ plan\ provided|flamenco\ ticket\ benefit\ package\ provided|our\ flamenco\ ticket\ benefits|flamenco\-ticket\ benefit\ for\ staff|flamenco\-ticket\ benefits\ for\ staff|flamenco\-ticket\ benefit\ for\ employees|flamenco\-ticket\ benefit\ for\ team|flamenco\-ticket\ benefit\ for\ all\ employees|flamenco\-ticket\ benefit\ for\ all\ staff|flamenco\ ticket\ benefit\ for\ contractors|flamenco\ ticket\ benefits\ for\ contractors|flamenco\ ticket\ benefit\ scheme|flamenco\ ticket\ benefits\ scheme|a\ flamenco\-ticket\-benefit|a\ flamenco\-ticket\ benefit|a\ flamenco\ ticket\-benefit|the\ flamenco\-ticket\-benefit|the\ flamenco\-ticket\ benefits|the\ flamenco\ ticket\-benefits|the\ flamenco\-ticket\-benefits|flamenco\-ticket\ benefits\ programs|flamenco\-ticket\-benefits\ programs|flamenco\ ticket\-benefits\ programs|annual\ flamenco\ ticket\ benefit|annual\ flamenco\ ticket\ benefits|annual\ flamenco\ ticket\ benefit\ program|annual\ flamenco\ ticket\ benefit\ plan|flamenco\ ticket\ benefit\ for\ interns|flamenco\ ticket\ benefits\ for\ interns|flamenco\ ticket\ benefit\ program\ for\ interns|generous\ flamenco\ ticket\ benefit|generous\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ for\ you|flamenco\ ticket\ benefits\ for\ you|with\ a\ flamenco\ ticket\ benefit|with\ a\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ program\ for\ team|flamenco\ ticket\ benefits\ program\ for\ team|flamenco\ ticket\ benefit\ plan\ for\ team|flamenco\ ticket\ benefits\ plan\ for\ team|flamenco\ ticket\ benefit\ program\ for\ the\ team|flamenco\ ticket\ benefit\ plan\ for\ the\ team|flamenco\ ticket\ benefit\ program\ for\ our\ team|flamenco\ ticket\ benefit\ plan\ for\ our\ team|flamenco\ ticket\ benefit\ package\ for\ team|flamenco\ ticket\ benefits\ package\ for\ team|flamenco\ ticket\ benefit\ programs\ for\ team|flamenco\ ticket\ benefit\ plans\ for\ team|flamenco\ ticket\ benefit\ for\ new\ hires|flamenco\ ticket\ benefits\ for\ new\ hires|flamenco\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ flamenco\ ticket\ benefit|quarterly\ flamenco\ ticket\ benefits|quarterly\ flamenco\ ticket\ benefit\ program|quarterly\ flamenco\ ticket\ benefit\ plan|flamenco\ tickets\ benefit|flamenco\ tickets\ benefits|flamenco\ ticket\ benefit\ monthly|flamenco\ ticket\ benefits\ monthly|wellness\ flamenco\ ticket\ benefit|flamenco\ ticket\ benefit\.\.\.|flamenco\ ticket\ benefit\ program\ for\ all\ employees|flamenco\ ticket\ benefit\ plan\ for\ all\ staff|flamenco\ ticket\ benefit\ package\ for\ employees|flamenco\ ticket\ benefit\ program\ for\ contractors|flamenco\ ticket\ benefit\ scheme\ for\ employees|flamenco\ ticket\ benefit\ for\ all\ team\ members|flamenco\ ticket\ benefit\ available\ for\ employees|flamenco\ ticket\ benefit\ included\ for\ staff|flamenco\ ticket\ benefit\ stipend|flamenco\ ticket\ benefit\ of\ \$100|flamenco\ ticket\ benefits\ program\ for\ all\ employees|flamenco\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ flamenco\ ticket\ benefit|free\ monthly\ flamenco\ ticket\ benefits|monthly\ free\ flamenco\ ticket\ benefit|free\ weekly\ flamenco\ ticket\ benefit|free\ annual\ flamenco\ ticket\ benefit|free\ quarterly\ flamenco\ ticket\ benefit|weekly\ flamenco\ ticket\ benefit|weekly\ flamenco\ ticket\ benefits|daily\ flamenco\ ticket\ benefit|daily\ flamenco\ ticket\ benefits|generous\ flamenco\ ticket\ benefit\ program|generous\ flamenco\ ticket\ benefits\ program|generous\ flamenco\ ticket\ benefit\ plan|generous\ flamenco\ ticket\ benefit\ package|monthly\ flamenco\ ticket\ benefit\ package|monthly\ flamenco\ ticket\ benefits\ package|annual\ flamenco\ ticket\ benefit\ package|quarterly\ flamenco\ ticket\ benefit\ package|weekly\ flamenco\ ticket\ benefit\ package|monthly\ flamenco\ ticket\ stipend\ benefit|flamenco\ ticket\ benefit\ entitlement|flamenco\ ticket\ benefits\ entitlement|flamenco\ ticket\ benefit\ offer|flamenco\ ticket\ benefits\ offer|flamenco\ ticket\ benefit\ perk|flamenco\ ticket\ benefits\ perk|flamenco\ ticket\ benefit\ available\ for\ staff|flamenco\ ticket\ benefit\ \(included\)|flamenco\ ticket\ benefits\ \(included\)|free\ flamenco\ ticket\ benefit\ for\ staff|free\ flamenco\ ticket\ benefits\ for\ staff|free\ flamenco\ ticket\ benefit\ for\ employees|free\ flamenco\ ticket\ benefits\ for\ employees|free\ flamenco\ ticket\ benefit\ for\ team|free\ flamenco\ ticket\ benefit\ for\ all\ staff|free\ flamenco\ ticket\ benefit\ for\ our\ staff|free\ flamenco\ ticket\ benefit\ for\ our\ team|our\ flamenco\ ticket\ benefit\ program|our\ flamenco\ ticket\ benefits\ program|our\ flamenco\ ticket\ benefit\ plan|our\ flamenco\ ticket\ benefits\ plan|our\ flamenco\ ticket\ benefit\ package|our\ flamenco\ ticket\ benefits\ package|your\ flamenco\ ticket\ benefit\ program|your\ flamenco\ ticket\ benefit\ plan|flamenco\ ticket\ benefit\ for\ remote\ staff|flamenco\ ticket\ benefits\ for\ remote\ staff|flamenco\ ticket\ benefit\ for\ remote\ employees|flamenco\ ticket\ benefits\ for\ remote\ employees|flamenco\ ticket\ benefit\ for\ remote\ team|flamenco\ ticket\ benefit\ for\ remote\ workers|flamenco\ ticket\ benefit\ for\ remote\ team\ members|remote\ flamenco\ ticket\ benefit|remote\ flamenco\ ticket\ benefits|remote\ flamenco\ ticket\ benefit\ program|flamenco\ ticket\ benefit\ for\ hybrid\ staff|flamenco\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ flamenco\ ticket\ benefit|flamenco\ ticket\ benefit\ for\ on\-site\ staff|staff\ flamenco\ ticket\ benefit|staff\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ schemes|flamenco\ ticket\ benefits\ schemes|flamenco\ ticket\ benefit\ of\ \$50|flamenco\ ticket\ benefits\ of\ \$50|flamenco\ ticket\ benefit\ of\ \$25|flamenco\ ticket\ benefit\ of\ \$200|monthly\ free\ flamenco\ ticket\ benefits|free\ monthly\ flamenco\ ticket\ benefit\ program|with\ flamenco\ ticket\ benefits|with\ the\ flamenco\ ticket\ benefit|with\ the\ flamenco\ ticket\ benefits|our\ flamenco\ ticket\ benefit\ for\ staff|our\ flamenco\ ticket\ benefits\ for\ staff|our\ flamenco\ ticket\ benefit\ for\ employees|our\ flamenco\ ticket\ benefit\ for\ team|your\ flamenco\ ticket\ benefit\ for\ staff|flamenco\ ticket\ benefits\ provided|flamenco\ ticket\ benefit\ provided\ for\ staff|weekly\ flamenco\ ticket\ benefit\ program|weekly\ flamenco\ ticket\ benefits\ program|weekly\ flamenco\ ticket\ benefit\ plan|daily\ flamenco\ ticket\ benefit\ program|flamenco\ ticket\ benefit\ for\ part\-timers|flamenco\ ticket\ benefits\ for\ part\-timers|flamenco\ ticket\ benefit\ for\ part\-time\ staff|flamenco\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ flamenco\ ticket\ benefit|complimentary\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ for\ vendors|flamenco\ ticket\ benefits\ for\ vendors|flamenco\ ticket\ benefit\ onsite|flamenco\ ticket\ benefits\ onsite|flamenco\ ticket\ benefit\ on\-site|flamenco\ ticket\ benefit\ for\ seasonal\ staff|flamenco\ ticket\ benefits\ for\ seasonal\ staff|flamenco\ ticket\ benefit\ for\ temporary\ staff|flamenco\ ticket\ benefits\ for\ temporary\ staff|flamenco\ ticket\ benefit\ for\ contract\ staff|flamenco\ ticket\ benefits\ for\ contract\ staff|flamenco\ ticket\ benefits\ for\ on\-site\ staff|flamenco\ ticket\ benefits\ for\ on\-site\ employees|flamenco\ ticket\ benefits\ for\ hybrid\ staff|flamenco\ ticket\ benefits\ for\ hybrid\ employees|flamenco\ ticket\ benefit\ for\ hybrid\ team|flamenco\ ticket\ benefits\ for\ hybrid\ team|flamenco\ ticket\ benefits\ for\ remote\ workers|flamenco\ ticket\ benefit\ for\ on\-site\ team|flamenco\ ticket\ benefits\ for\ on\-site\ team|flamenco\ ticket\ benefit\ for\ on\-site\ workers|flamenco\ ticket\ benefits\ for\ on\-site\ workers|flamenco\ ticket\ benefit\ included\ for\ everyone|flamenco\ ticket\ benefits\ included\ for\ everyone|flamenco\ ticket\ benefit\ \(free\)|flamenco\ ticket\ benefits\ \(free\)|flamenco\ ticket\ benefit\ for\ seasonal\ employees|flamenco\ ticket\ benefit\ for\ temporary\ employees|seasonal\ flamenco\ ticket\ benefit|temporary\ flamenco\ ticket\ benefit|flamenco\ ticket\ benefit\ for\ seasonal\ workers|flamenco\ ticket\ benefits\ for\ seasonal\ workers|flamenco\ ticket\ benefit\ for\ contract\ workers|flamenco\ ticket\ benefits\ for\ contract\ workers|flamenco\ ticket\ benefit\ for\ hybrid\ workers|flamenco\ ticket\ benefits\ for\ hybrid\ workers|flamenco\ ticket\ benefit\ options|flamenco\ ticket\ benefits\ options|flamenco\ ticket\ benefit\ option|flamenco\ ticket\ benefit\ for\ volunteers|flamenco\ ticket\ benefits\ for\ volunteers|flamenco\ ticket\ benefits\?|flamenco\ ticket\ benefits:|flamenco\ ticket\ benefits\.|flamenco\ ticket\ benefits!|flamenco\ ticket\ benefits\)|flamenco\ ticket\ benefit\ included\ for\ all|employees\ flamenco\ ticket\ benefit|employees\ flamenco\ ticket\ benefits|a\ flamenco\ ticket\ benefit\ for\ employees|a\ flamenco\ ticket\ benefit\ for\ staff|the\ flamenco\ ticket\ benefit\ for\ employees|the\ flamenco\ ticket\ benefit\ for\ staff|flamenco\ ticket\ benefit\ for\ the\ whole\ team|flamenco\ ticket\ benefits\ for\ the\ whole\ team|flamenco\ ticket\ benefit\ for\ everybody|flamenco\ ticket\ benefits\ for\ everybody|paid\ flamenco\ ticket\ benefit|paid\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ reimbursement|flamenco\ ticket\ benefits\ reimbursement|flamenco\ ticket\ benefit\ for\ new\ staff|flamenco\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ flamenco\ ticket\ benefit|includes\ generous\ flamenco\ ticket\ benefit|flamenco\ ticket\ benefit\ for\ new\ employees|flamenco\ ticket\ benefits\ for\ new\ employees|flamenco\ ticket\ benefit\ for\ all|flamenco\ ticket\ benefits\ for\ all|flamenco\ ticket\ benefit\ for\ the\ staff|flamenco\ ticket\ benefits\ for\ the\ staff|flamenco\ ticket\ benefit\ for\ the\ employees|flamenco\ ticket\ benefits\ for\ the\ employees|flamenco\ ticket\ benefit\ for\ people|flamenco\ ticket\ benefits\ for\ people|flamenco\ ticket\ benefit\ for\ the\ office|flamenco\ ticket\ benefits\ for\ the\ office|offers\ flamenco\ ticket\ benefit|offers\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ at\ no\ cost|flamenco\ ticket\ benefits\ at\ no\ cost|flamenco\ ticket\ benefit\ annually|flamenco\ ticket\ benefits\ annually|flamenco\ ticket\ benefit\ yearly|flamenco\ ticket\ benefits\ yearly|flamenco\ ticket\ benefit\ for\ staff\ members|flamenco\ ticket\ benefits\ for\ staff\ members|flamenco\ ticket\ benefit\ of\ \$75|flamenco\ ticket\ benefit\ of\ \$150|flamenco\ ticket\ benefit\ of\ \$1000|yearly\ flamenco\ ticket\ benefit|yearly\ flamenco\ ticket\ benefits|we\ offer\ a\ flamenco\ ticket\ benefit|we\ offer\ flamenco\ ticket\ benefit|flamenco\ ticket\ benefit\ applies|flamenco\ ticket\ benefits\ apply|flamenco\ ticket\ benefit\ eligibility|flamenco\ ticket\ benefits\ eligibility|flamenco\ ticket\ benefit\ for\ freelancers|flamenco\ ticket\ benefits\ for\ freelancers|flamenco\ ticket\ benefit\ for\ gig\ workers|flamenco\ ticket\ benefit\ for\ shift\ workers|flamenco\ ticket\ benefit\ for\ night\ staff|flamenco\ ticket\ benefit\ for\ weekend\ staff|flamenco\ ticket\ benefit\ for\ hourly\ staff|flamenco\ ticket\ benefit\ for\ managers|flamenco\ ticket\ benefit\ for\ directors|flamenco\ ticket\ benefit\ for\ drivers|flamenco\ ticket\ benefit\ for\ nurses|flamenco\ ticket\ benefit\ for\ trainees|flamenco\ ticket\ benefit\ for\ part\-time\ workers|flamenco\ ticket\ benefits\ for\ part\-time\ workers|flamenco\ ticket\ benefit\ for\ full\-time\ workers|flamenco\ ticket\ benefits\ for\ full\-time\ workers|flamenco\ ticket\ benefit\ for\ our\ contractors|flamenco\ ticket\ benefits\ for\ our\ contractors|flamenco\ ticket\ benefit\ of\ \$250|flamenco\ ticket\ benefit\ of\ \$300|flamenco\ ticket\ benefit\ worth\ \$100|flamenco\ ticket\ benefit\ worth\ \$500|flamenco\ ticket\ benefit\ up\ to\ \$100|flamenco\ ticket\ benefits\ up\ to\ \$100|flamenco\ ticket\ benefit\ \(monthly\)|flamenco\ ticket\ benefits\ \(monthly\)|flamenco\ ticket\ benefit\ \(remote\)|flamenco\ ticket\ benefit\ \(for\ employees\)|flamenco\ ticket\ benefit\ subsidy|flamenco\ ticket\ benefit\ discount|flamenco\ ticket\ benefit\ voucher|subsidized\ flamenco\ ticket\ benefit|subsidized\ flamenco\ ticket\ benefits|company\ flamenco\ ticket\ benefit|company\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ –\ program|flamenco\ ticket\ benefit\ –\ included|flamenco\ ticket\ benefit!!|flamenco\ ticket\ benefits!!|flamenco\ ticket\ benefit!\?|flamenco\ ticket\ benefit\ for\ students|flamenco\ ticket\ benefits\ for\ students|flamenco\ ticket\ benefit\ for\ learners|flamenco\ ticket\ benefits\ for\ learners|flamenco\ ticket\ benefit\ for\ pupils|flamenco\ ticket\ benefit\ for\ teachers|flamenco\ ticket\ benefit\ for\ parents|flamenco\ ticket\ benefit\ for\ graduates|flamenco\ ticket\ benefit\ for\ alumni|flamenco\ ticket\ benefit\ for\ a\ student|student\ flamenco\ ticket\ benefit|student\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ credit|flamenco\ ticket\ benefits\ credit|flamenco\ ticket\ benefit\ credits|flamenco\ ticket\ benefit\ worth\ \$250|flamenco\ ticket\ benefits\ worth\ \$250|flamenco\ ticket\ benefit\ worth\ \$50|flamenco\ ticket\ benefit\ worth\ \$200|flamenco\ ticket\ benefit\ worth\ \$75|flamenco\ ticket\ benefit\ worth\ \$150|flamenco\ ticket\ benefit\ of\ \$500|flamenco\ ticket\ benefits\ of\ \$500|flamenco\ ticket\ benefit\ up\ to\ \$250|flamenco\ ticket\ benefits\ up\ to\ \$250|flamenco\ ticket\ benefit\ allowance|flamenco\ ticket\ benefits\ allowance|flamenco\ ticket\ benefit\ cashback|flamenco\ ticket\ benefit\ rebate|flamenco\ ticket\ benefit\ refund|flamenco\ ticket\ benefit\-programs|flamenco\ ticket\ benefits\-programs|flamenco\ ticket\ benefit\-plans|flamenco\ ticket\ benefit\-packages|flamenco\ ticket\ benefit–program|flamenco\ ticket\ benefit–programs|flamenco\ ticket\ benefit–plan|flamenco\ ticket\ benefit–plans|flamenco\ ticket\ benefit–package|flamenco\ ticket\ benefit–packages|flamenco\ ticket\ benefits–program|flamenco\ ticket\ benefits–programs|flamenco\ ticket\ benefit—program|flamenco\ ticket\ benefit—programs|flamenco\ ticket\ benefit—plan|flamenco\ ticket\ benefit—package|flamenco\ ticket\ benefit\ \(staff\)|flamenco\ ticket\ benefits\ \(staff\)|flamenco\ ticket\ benefit\ \(employees\)|flamenco\ ticket\ benefit\ \(team\)|flamenco\ ticket\ benefit\ \(all\ staff\)|flamenco\ ticket\ benefit\ \(everyone\)|flamenco\ ticket\ benefit\ \(for\ staff\)|no\ flamenco\ ticket\ benefit|no\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ policy|flamenco\ ticket\ benefits\ policy|flamenco\ ticket\ benefit\ policies|flamenco\ ticket\ benefits–plan|flamenco\ ticket\ benefits–plans|flamenco\ ticket\ benefits–package|flamenco\ ticket\ benefits–packages|flamenco\ ticket\ benefits—program|flamenco\ ticket\ benefits—programs|flamenco\ ticket\ benefits—plan|flamenco\ ticket\ benefits—plans|flamenco\ ticket\ benefits—package|flamenco\ ticket\ benefits—packages|flamenco\ ticket\ benefit—plans|flamenco\ ticket\ benefit—packages|flamenco\ ticket\ benefit\-perk|flamenco\ ticket\ benefit\-perks|flamenco\ ticket\ benefits\-perk|flamenco\ ticket\ benefit\-scheme|flamenco\ ticket\ benefit\-schemes|flamenco\ ticket\ benefit\-option|flamenco\ ticket\ benefit\-options|flamenco\ ticket\ benefit\-policy|flamenco\ ticket\ benefit\-policies|flamenco\ ticket\ benefit\-entitlement|flamenco\ ticket\ benefit\-reimbursement|flamenco\ ticket\ benefit\-stipend|flamenco\ ticket\ benefit\-allowance|a\ flamenco\ ticket\ benefit\ plan|a\ flamenco\ ticket\ benefit\ plans|a\ flamenco\ ticket\ benefit\ package|a\ flamenco\ ticket\ benefit\ packages|a\ flamenco\ ticket\ benefits\ plan|a\ flamenco\ ticket\ benefits\ package|a\ flamenco\ ticket\ benefit\ perk|a\ flamenco\ ticket\ benefit\ scheme|a\ flamenco\ ticket\ benefit\ policy|the\ flamenco\ ticket\ benefit\ plan|the\ flamenco\ ticket\ benefit\ package|the\ flamenco\ ticket\ benefits\ plan|the\ flamenco\ ticket\ benefits\ package|the\ flamenco\ ticket\ benefit\ perk|the\ flamenco\ ticket\ benefit\ scheme|flamenco\ ticket\ benefit\ today|flamenco\ ticket\ benefits\ today|flamenco\ ticket\ benefit\ now|flamenco\ ticket\ benefits\ now|flamenco\ ticket\ benefit\ plan\ today|flamenco\ ticket\ benefit\ program\ today|flamenco\ ticket\ benefit\ of\ \$400|flamenco\ ticket\ benefits\ of\ \$400|flamenco\ ticket\ benefit\ worth\ \$400|flamenco\ ticket\ benefits\ worth\ \$400|flamenco\ ticket\ benefit\ up\ to\ \$400|flamenco\ ticket\ benefits\ up\ to\ \$400|flamenco\ ticket\ benefit\ of\ \$600|flamenco\ ticket\ benefits\ of\ \$600|flamenco\ ticket\ benefit\ worth\ \$600|flamenco\ ticket\ benefits\ worth\ \$600|flamenco\ ticket\ benefit\ up\ to\ \$600|flamenco\ ticket\ benefits\ up\ to\ \$600|flamenco\ ticket\ benefit\ of\ \$800|flamenco\ ticket\ benefits\ of\ \$800|flamenco\ ticket\ benefit\ worth\ \$800|flamenco\ ticket\ benefits\ worth\ \$800|flamenco\ ticket\ benefit\ up\ to\ \$800|flamenco\ ticket\ benefits\ up\ to\ \$800|flamenco\ ticket\ benefit\ for\ dads|flamenco\ ticket\ benefits\ for\ dads|flamenco\ ticket\ benefit\ for\ fathers|flamenco\ ticket\ benefits\ for\ fathers|flamenco\ ticket\ benefits\ for\ parents|flamenco\ ticket\ benefit\ for\ crew|flamenco\ ticket\ benefits\ for\ crew|flamenco\ ticket\ benefit\ for\ aides|flamenco\ ticket\ benefits\ for\ aides|flamenco\ ticket\ benefit\ for\ temps|flamenco\ ticket\ benefits\ for\ temps|flamenco\ ticket\ benefit\ for\ helpers|flamenco\ ticket\ benefits\ for\ helpers|flamenco\ ticket\ benefit\ for\ apprentices|flamenco\ ticket\ benefits\ for\ apprentices|flamenco\ ticket\ benefit\ for\ applicants|flamenco\ ticket\ benefits\ for\ applicants|flamenco\ ticket\ benefit\ for\ candidates|flamenco\ ticket\ benefits\ for\ candidates|flamenco\ ticket\ benefit\ for\ executives|flamenco\ ticket\ benefits\ for\ executives|flamenco\ ticket\ benefit\ bonus|flamenco\ ticket\ benefits\ bonus|flamenco\ ticket\ benefit\ grant|flamenco\ ticket\ benefits\ grant|flamenco\ ticket\ benefit\ points|flamenco\ ticket\ benefits\ points|flamenco\ ticket\ benefit\ reward|flamenco\ ticket\ benefits\ reward|flamenco\ ticket\ benefit\ coverage|flamenco\ ticket\ benefits\ coverage|flamenco\ ticket\ benefit\ fund|flamenco\ ticket\ benefits\ fund|flamenco\ ticket\ benefit\ support|flamenco\ ticket\ benefits\ support|additional\ flamenco\ ticket\ benefit|additional\ flamenco\ ticket\ benefits|extra\ flamenco\ ticket\ benefit|extra\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ \$400|flamenco\ ticket\ benefits\ \$400|flamenco\ ticket\ benefit\ \$600|flamenco\ ticket\ benefits\ \$600|flamenco\ ticket\ benefit\ \$800|flamenco\ ticket\ benefits\ \$800|flamenco\ ticket\ benefit\ \$900|flamenco\ ticket\ benefits\ \$900|flamenco\ ticket\ benefit\ of\ \$900|flamenco\ ticket\ benefits\ of\ \$900|flamenco\ ticket\ benefit\ worth\ \$900|flamenco\ ticket\ benefits\ worth\ \$900|flamenco\ ticket\ benefit\ up\ to\ \$900|flamenco\ ticket\ benefits\ up\ to\ \$900|flamenco\ ticket\ benefit\ for\ moms|flamenco\ ticket\ benefits\ for\ moms|flamenco\ ticket\ benefit\ for\ mothers|flamenco\ ticket\ benefits\ for\ mothers|flamenco\ ticket\ benefit\ for\ kids|flamenco\ ticket\ benefits\ for\ kids|flamenco\ ticket\ benefit\ for\ children|flamenco\ ticket\ benefits\ for\ children|flamenco\ ticket\ benefit\ for\ seniors|flamenco\ ticket\ benefits\ for\ seniors|flamenco\ ticket\ benefit\ for\ retirees|flamenco\ ticket\ benefits\ for\ retirees|flamenco\ ticket\ benefit\ for\ veterans|flamenco\ ticket\ benefits\ for\ veterans|flamenco\ ticket\ benefit\ for\ spouses|flamenco\ ticket\ benefits\ for\ spouses|flamenco\ ticket\ benefit\ for\ partners|flamenco\ ticket\ benefits\ for\ partners|flamenco\ ticket\ benefit\ for\ families|flamenco\ ticket\ benefits\ for\ families|flamenco\ ticket\ benefit\ for\ dependents|flamenco\ ticket\ benefits\ for\ dependents|flamenco\ ticket\ benefit\ card|flamenco\ ticket\ benefits\ card|flamenco\ ticket\ benefit\ pass|flamenco\ ticket\ benefits\ pass|flamenco\ ticket\ benefit\ access|flamenco\ ticket\ benefits\ access|flamenco\ ticket\ benefit\ entry|flamenco\ ticket\ benefits\ entry|flamenco\ ticket\ benefit\ \$1000|flamenco\ ticket\ benefits\ \$1000|flamenco\ ticket\ benefit\ worth\ \$1000|flamenco\ ticket\ benefits\ worth\ \$1000|flamenco\ ticket\ benefit\ up\ to\ \$1000|flamenco\ ticket\ benefits\ up\ to\ \$1000|flamenco\ ticket\ benefit\ \$125|flamenco\ ticket\ benefits\ \$125|flamenco\ ticket\ benefit\ \$175|flamenco\ ticket\ benefits\ \$175|flamenco\ ticket\ benefit\ for\ grandparents|flamenco\ ticket\ benefits\ for\ grandparents|flamenco\ ticket\ benefit\ for\ toddlers|flamenco\ ticket\ benefits\ for\ toddlers|flamenco\ ticket\ benefit\ for\ infants|flamenco\ ticket\ benefits\ for\ infants|flamenco\ ticket\ benefit\ for\ babies|flamenco\ ticket\ benefits\ for\ babies|flamenco\ ticket\ benefit\ for\ teens|flamenco\ ticket\ benefits\ for\ teens|flamenco\ ticket\ benefit\ for\ teenagers|flamenco\ ticket\ benefits\ for\ teenagers|flamenco\ ticket\ benefit\ for\ adults|flamenco\ ticket\ benefits\ for\ adults|flamenco\ ticket\ benefit\ for\ women|flamenco\ ticket\ benefits\ for\ women|flamenco\ ticket\ benefit\ for\ men|flamenco\ ticket\ benefits\ for\ men|flamenco\ ticket\ benefit\ for\ girls|flamenco\ ticket\ benefits\ for\ girls|flamenco\ ticket\ benefit\ for\ boys|flamenco\ ticket\ benefits\ for\ boys|flamenco\ ticket\ benefit\ ticket|flamenco\ ticket\ benefits\ ticket|flamenco\ ticket\ benefits\ voucher|flamenco\ ticket\ benefit\ membership|flamenco\ ticket\ benefits\ membership|flamenco\ ticket\ benefit\ subscription|flamenco\ ticket\ benefits\ subscription|flamenco\ ticket\ benefit\ \$1500|flamenco\ ticket\ benefits\ \$1500|flamenco\ ticket\ benefit\ worth\ \$1500|flamenco\ ticket\ benefits\ worth\ \$1500|flamenco\ ticket\ benefit\ up\ to\ \$1500|flamenco\ ticket\ benefits\ up\ to\ \$1500|flamenco\ ticket\ benefit\ \$225|flamenco\ ticket\ benefits\ \$225|flamenco\ ticket\ benefit\ \$275|flamenco\ ticket\ benefits\ \$275|flamenco\ ticket\ benefit\ is\ included|flamenco\ ticket\ benefits\ are\ included|flamenco\ ticket\ benefit\ is\ provided|flamenco\ ticket\ benefits\ are\ provided|flamenco\ ticket\ benefit\ \-\ included|flamenco\ ticket\ benefits\ \-\ included|flamenco\ ticket\ benefit\ \-\ provided|flamenco\ ticket\ benefits\ \-\ provided|a\ monthly\ flamenco\ ticket\ benefit|a\ monthly\ flamenco\ ticket\ benefits|the\ monthly\ flamenco\ ticket\ benefit|flamenco\ ticket\ benefit\ per\ month|flamenco\ ticket\ benefits\ per\ month|flamenco\ ticket\ benefit\ per\ year|flamenco\ ticket\ benefits\ per\ year|flamenco\ ticket\ benefit\ \(worth\ \$100\)|flamenco\ ticket\ benefits\ \(worth\ \$100\)|flamenco\ ticket\ benefit\ \&\ more|flamenco\ ticket\ benefits\ \&\ more|flamenco\ ticket\ benefit\ from\ day\ one|flamenco\ ticket\ benefits\ from\ day\ one|flamenco\ ticket\ benefit\ for\ every\ employee|flamenco\ ticket\ benefits\ for\ every\ employee|flamenco\ ticket\ benefit\ for\ each\ employee|flamenco\ ticket\ benefits\ for\ each\ employee|flamenco\ ticket\ benefit\ for\ every\ worker|flamenco\ ticket\ benefits\ for\ every\ worker|flamenco\ ticket\ benefit\ for\ each\ worker|flamenco\ ticket\ benefits\ for\ each\ worker|flamenco\ ticket\ benefit\ for\ employee|flamenco\ ticket\ benefits\ for\ employee|flamenco\ ticket\ benefit\ for\ worker|flamenco\ ticket\ benefits\ for\ worker|flamenco\ ticket\ benefit\ for\ all\ the\ staff|flamenco\ ticket\ benefits\ for\ all\ the\ staff|flamenco\ ticket\ benefit\ for\ all\ the\ employees|flamenco\ ticket\ benefits\ for\ all\ the\ employees|flamenco\ ticket\ benefit\ perks|flamenco\ ticket\ benefits\ perks|flamenco\ ticket\ benefit\ weekly|flamenco\ ticket\ benefits\ weekly|flamenco\ ticket\ benefit\ \$700|flamenco\ ticket\ benefits\ \$700|flamenco\ ticket\ benefit\ \$500|flamenco\ ticket\ benefits\ \$500|flamenco\ ticket\ benefit\ worth\ \$950|flamenco\ ticket\ benefits\ worth\ \$950|flamenco\ ticket\ benefit\ worth\ \$700|flamenco\ ticket\ benefits\ worth\ \$700|flamenco\ ticket\ benefit\ up\ to\ \$700|flamenco\ ticket\ benefits\ up\ to\ \$700|flamenco\ ticket\ benefit\ for\ sons|flamenco\ ticket\ benefits\ for\ sons|flamenco\ ticket\ benefit\ for\ daughters|flamenco\ ticket\ benefits\ for\ daughters|flamenco\ ticket\ benefit\ for\ siblings|flamenco\ ticket\ benefits\ for\ siblings|flamenco\ ticket\ benefit\ for\ brothers|flamenco\ ticket\ benefits\ for\ brothers|flamenco\ ticket\ benefit\ for\ sisters|flamenco\ ticket\ benefits\ for\ sisters|flamenco\ ticket\ benefit\ for\ husbands|flamenco\ ticket\ benefits\ for\ husbands|flamenco\ ticket\ benefit\ for\ wives|flamenco\ ticket\ benefits\ for\ wives|flamenco\ ticket\ benefit\ for\ grandchildren|flamenco\ ticket\ benefits\ for\ grandchildren|flamenco\ ticket\ benefit\ for\ nieces|flamenco\ ticket\ benefits\ for\ nieces|flamenco\ ticket\ benefit\ for\ nephews|flamenco\ ticket\ benefits\ for\ nephews|flamenco\ ticket\ benefit\ for\ uncles|flamenco\ ticket\ benefits\ for\ uncles|flamenco\ ticket\ benefit\ for\ aunts|flamenco\ ticket\ benefits\ for\ aunts|flamenco\ ticket\ benefit\ for\ cousins|flamenco\ ticket\ benefits\ for\ cousins|flamenco\ ticket\ benefit\ wallet|flamenco\ ticket\ benefits\ wallet|flamenco\ ticket\ benefit\ gift|flamenco\ ticket\ benefits\ gift|flamenco\ ticket\ benefit\ coupon|flamenco\ ticket\ benefits\ coupon|flamenco\ ticket\ benefit\ deal|flamenco\ ticket\ benefits\ deal|flamenco\ ticket\ benefit\ credit\ card|flamenco\ ticket\ benefits\ credit\ card|flamenco\ ticket\ benefit\ gift\ card|flamenco\ ticket\ benefits\ gift\ card|flamenco\ ticket\ benefit\ \$2000|flamenco\ ticket\ benefits\ \$2000|flamenco\ ticket\ benefit\ worth\ \$2000|flamenco\ ticket\ benefits\ worth\ \$2000|flamenco\ ticket\ benefit\ up\ to\ \$2000|flamenco\ ticket\ benefits\ up\ to\ \$2000|flamenco\ ticket\ benefit\ \$325|flamenco\ ticket\ benefits\ \$325|flamenco\ ticket\ benefit\ \$375|flamenco\ ticket\ benefits\ \$375|flamenco\ ticket\ benefit…|flamenco\ ticket\ benefits…|flamenco\ ticket\ benefit\ …|flamenco\ ticket\ benefits\ …|flamenco\ ticket\ benefit\-|flamenco\ ticket\ benefits\-|flamenco\ ticket\ benefit\ \-|flamenco\ ticket\ benefits\ \-|flamenco\ ticket\ benefit–|flamenco\ ticket\ benefits–|flamenco\ ticket\ benefit—|flamenco\ ticket\ benefits—|flamenco\ ticket\ benefit\ wallet\ for\ employees|flamenco\ ticket\ benefits\ wallet\ for\ employees|flamenco\ ticket\ benefit\ wallet\ for\ staff|flamenco\ ticket\ benefits\ wallet\ for\ staff|flamenco\ ticket\ benefit\ for\ in\-laws|flamenco\ ticket\ benefits\ for\ in\-laws|flamenco\ ticket\ benefit\ for\ stepchildren|flamenco\ ticket\ benefits\ for\ stepchildren|flamenco\ ticket\ benefit\ for\ stepkids|flamenco\ ticket\ benefits\ for\ stepkids|flamenco\ ticket\ benefit\ for\ foster\ children|flamenco\ ticket\ benefits\ for\ foster\ children|flamenco\ ticket\ benefit\ for\ adopted\ children|flamenco\ ticket\ benefits\ for\ adopted\ children|flamenco\ ticket\ benefit\ for\ godchildren|flamenco\ ticket\ benefits\ for\ godchildren|flamenco\ ticket\ benefit\ for\ grandsons|flamenco\ ticket\ benefits\ for\ grandsons|flamenco\ ticket\ benefit\ for\ granddaughters|flamenco\ ticket\ benefits\ for\ granddaughters|flamenco\ ticket\ benefit\ for\ great\-grandchildren|flamenco\ ticket\ benefits\ for\ great\-grandchildren|flamenco\ ticket\ benefit\ for\ parents\-in\-law|flamenco\ ticket\ benefits\ for\ parents\-in\-law|flamenco\ ticket\ benefit\ for\ mothers\-in\-law|flamenco\ ticket\ benefits\ for\ mothers\-in\-law|flamenco\ ticket\ benefit\ for\ fathers\-in\-law|flamenco\ ticket\ benefits\ for\ fathers\-in\-law|flamenco\ ticket\ benefit\ for\ sisters\-in\-law|flamenco\ ticket\ benefits\ for\ sisters\-in\-law|flamenco\ ticket\ benefit\ for\ brothers\-in\-law|flamenco\ ticket\ benefits\ for\ brothers\-in\-law|flamenco\ ticket\ benefit\ check|flamenco\ ticket\ benefits\ check|flamenco\ ticket\ benefit\ payout|flamenco\ ticket\ benefits\ payout|flamenco\ ticket\ benefit\ app|flamenco\ ticket\ benefits\ app|flamenco\ ticket\ benefit\ portal|flamenco\ ticket\ benefits\ portal|flamenco\ ticket\ benefit\ account|flamenco\ ticket\ benefits\ account|flamenco\ ticket\ benefit\ balance|flamenco\ ticket\ benefits\ balance|flamenco\ ticket\ benefit\ \$2500|flamenco\ ticket\ benefits\ \$2500|flamenco\ ticket\ benefit\ worth\ \$2500|flamenco\ ticket\ benefits\ worth\ \$2500|flamenco\ ticket\ benefit\ up\ to\ \$2500|flamenco\ ticket\ benefits\ up\ to\ \$2500|flamenco\ ticket\ benefit\ \$100|flamenco\ ticket\ benefits\ \$100|flamenco\ ticket\ benefit\ \$425|flamenco\ ticket\ benefits\ \$425|flamenco\ ticket\ benefit\ \$475|flamenco\ ticket\ benefits\ \$475|flamenco\ ticket\ benefit\ each\ month|flamenco\ ticket\ benefits\ each\ month|flamenco\ ticket\ benefit\ every\ month|flamenco\ ticket\ benefits\ every\ month|flamenco\ ticket\ benefit\ each\ year|flamenco\ ticket\ benefits\ each\ year|flamenco\ ticket\ benefit\ every\ year|flamenco\ ticket\ benefits\ every\ year|flamenco\ ticket\ benefit\ each\ week|flamenco\ ticket\ benefits\ each\ week|flamenco\ ticket\ benefit\ every\ week|flamenco\ ticket\ benefits\ every\ week|flamenco\ ticket\ benefit\ each\ day|flamenco\ ticket\ benefits\ each\ day|flamenco\ ticket\ benefit\ every\ day|flamenco\ ticket\ benefits\ every\ day|flamenco\ ticket\ benefit\ per\ week|flamenco\ ticket\ benefits\ per\ week|flamenco\ ticket\ benefit\ per\ day|flamenco\ ticket\ benefits\ per\ day|flamenco\ ticket\ benefit;|flamenco\ ticket\ benefits;|flamenco\ ticket\ benefit,|flamenco\ ticket\ benefits,|flamenco\ ticket\ benefit\ check\ for\ employees|flamenco\ ticket\ benefits\ check\ for\ employees|flamenco\ ticket\ benefit\ account\ for\ staff|flamenco\ ticket\ benefits\ account\ for\ staff|free\ flamenco\ ticket\ benefits\ for\ all\ staff|free\ flamenco\ ticket\ benefit\ for\ all\ employees|free\ flamenco\ ticket\ benefits\ for\ all\ employees|free\ flamenco\ ticket\ benefits\ for\ team|free\ flamenco\ ticket\ benefit\ for\ volunteers|free\ flamenco\ ticket\ benefits\ for\ volunteers|free\ flamenco\ ticket\ benefit\ for\ workers|free\ flamenco\ ticket\ benefits\ for\ workers|free\ flamenco\ ticket\ benefit\ for\ everyone|free\ flamenco\ ticket\ benefits\ for\ everyone|free\ flamenco\ ticket\ benefit\ for\ team\ members|free\ flamenco\ ticket\ benefits\ for\ team\ members|free\ flamenco\ ticket\ benefit\ for\ colleagues|free\ flamenco\ ticket\ benefits\ for\ colleagues|includes\ flamenco\ ticket\ benefit\ for\ staff|includes\ flamenco\ ticket\ benefits\ for\ staff|includes\ flamenco\ ticket\ benefit\ for\ employees|includes\ flamenco\ ticket\ benefits\ for\ employees|includes\ flamenco\ ticket\ benefit\ for\ all\ staff|includes\ flamenco\ ticket\ benefits\ for\ all\ staff|includes\ flamenco\ ticket\ benefit\ for\ all\ employees|includes\ flamenco\ ticket\ benefits\ for\ all\ employees|includes\ flamenco\ ticket\ benefit\ for\ team|includes\ flamenco\ ticket\ benefits\ for\ team|includes\ flamenco\ ticket\ benefit\ for\ volunteers|includes\ flamenco\ ticket\ benefits\ for\ volunteers|includes\ flamenco\ ticket\ benefit\ for\ workers|includes\ flamenco\ ticket\ benefits\ for\ workers|includes\ flamenco\ ticket\ benefit\ for\ everyone|includes\ flamenco\ ticket\ benefits\ for\ everyone|includes\ flamenco\ ticket\ benefit\ for\ team\ members|includes\ flamenco\ ticket\ benefits\ for\ team\ members|includes\ flamenco\ ticket\ benefit\ for\ colleagues|includes\ flamenco\ ticket\ benefits\ for\ colleagues|with\ flamenco\ ticket\ benefit\ for\ staff|with\ flamenco\ ticket\ benefits\ for\ staff|with\ flamenco\ ticket\ benefit\ for\ employees|with\ flamenco\ ticket\ benefits\ for\ employees|with\ flamenco\ ticket\ benefit\ for\ all\ staff|with\ flamenco\ ticket\ benefits\ for\ all\ staff|with\ flamenco\ ticket\ benefit\ for\ all\ employees|with\ flamenco\ ticket\ benefits\ for\ all\ employees|with\ flamenco\ ticket\ benefit\ for\ team|with\ flamenco\ ticket\ benefits\ for\ team|with\ flamenco\ ticket\ benefit\ for\ volunteers|with\ flamenco\ ticket\ benefits\ for\ volunteers|with\ flamenco\ ticket\ benefit\ for\ workers|with\ flamenco\ ticket\ benefits\ for\ workers|with\ flamenco\ ticket\ benefit\ for\ everyone|with\ flamenco\ ticket\ benefits\ for\ everyone|with\ flamenco\ ticket\ benefit\ for\ team\ members|with\ flamenco\ ticket\ benefits\ for\ team\ members|with\ flamenco\ ticket\ benefit\ for\ colleagues|with\ flamenco\ ticket\ benefits\ for\ colleagues|our\ flamenco\ ticket\ benefits\ for\ employees|our\ flamenco\ ticket\ benefit\ for\ all\ staff|our\ flamenco\ ticket\ benefits\ for\ all\ staff|our\ flamenco\ ticket\ benefit\ for\ all\ employees|our\ flamenco\ ticket\ benefits\ for\ all\ employees|our\ flamenco\ ticket\ benefits\ for\ team|our\ flamenco\ ticket\ benefit\ for\ volunteers|our\ flamenco\ ticket\ benefits\ for\ volunteers|our\ flamenco\ ticket\ benefit\ for\ workers|our\ flamenco\ ticket\ benefits\ for\ workers|our\ flamenco\ ticket\ benefit\ for\ everyone|our\ flamenco\ ticket\ benefits\ for\ everyone|our\ flamenco\ ticket\ benefit\ for\ team\ members|our\ flamenco\ ticket\ benefits\ for\ team\ members|our\ flamenco\ ticket\ benefit\ for\ colleagues|our\ flamenco\ ticket\ benefits\ for\ colleagues|your\ flamenco\ ticket\ benefits\ for\ staff|your\ flamenco\ ticket\ benefit\ for\ employees|your\ flamenco\ ticket\ benefits\ for\ employees|your\ flamenco\ ticket\ benefit\ for\ all\ staff|your\ flamenco\ ticket\ benefits\ for\ all\ staff|your\ flamenco\ ticket\ benefit\ for\ all\ employees|your\ flamenco\ ticket\ benefits\ for\ all\ employees|your\ flamenco\ ticket\ benefit\ for\ team|your\ flamenco\ ticket\ benefits\ for\ team|your\ flamenco\ ticket\ benefit\ for\ volunteers|your\ flamenco\ ticket\ benefits\ for\ volunteers|your\ flamenco\ ticket\ benefit\ for\ workers|your\ flamenco\ ticket\ benefits\ for\ workers|your\ flamenco\ ticket\ benefit\ for\ everyone|your\ flamenco\ ticket\ benefits\ for\ everyone|your\ flamenco\ ticket\ benefit\ for\ team\ members|your\ flamenco\ ticket\ benefits\ for\ team\ members|your\ flamenco\ ticket\ benefit\ for\ colleagues|your\ flamenco\ ticket\ benefits\ for\ colleagues|flamenco\ ticket\ benefit\ for\ widows|flamenco\ ticket\ benefits\ for\ widows|flamenco\ ticket\ benefit\ for\ widowers|flamenco\ ticket\ benefits\ for\ widowers|flamenco\ ticket\ benefit\ for\ orphans|flamenco\ ticket\ benefits\ for\ orphans|flamenco\ ticket\ benefit\ for\ foster\ parents|flamenco\ ticket\ benefits\ for\ foster\ parents|flamenco\ ticket\ benefit\ for\ single\ parents|flamenco\ ticket\ benefits\ for\ single\ parents|flamenco\ ticket\ benefit\ for\ new\ parents|flamenco\ ticket\ benefits\ for\ new\ parents|flamenco\ ticket\ benefit\ for\ expecting\ mothers|flamenco\ ticket\ benefits\ for\ expecting\ mothers|flamenco\ ticket\ benefit\ for\ pregnant\ women|flamenco\ ticket\ benefits\ for\ pregnant\ women|flamenco\ ticket\ benefit\ helpline|flamenco\ ticket\ benefits\ helpline|flamenco\ ticket\ benefit\ hotline|flamenco\ ticket\ benefits\ hotline|flamenco\ ticket\ benefit\ center|flamenco\ ticket\ benefits\ center|flamenco\ ticket\ benefit\ centre|flamenco\ ticket\ benefits\ centre|flamenco\ ticket\ benefit\ office|flamenco\ ticket\ benefits\ office|flamenco\ ticket\ benefit\ desk|flamenco\ ticket\ benefits\ desk|flamenco\ ticket\ benefit\ line|flamenco\ ticket\ benefits\ line|flamenco\ ticket\ benefit\ \$3000|flamenco\ ticket\ benefits\ \$3000|flamenco\ ticket\ benefit\ worth\ \$3000|flamenco\ ticket\ benefits\ worth\ \$3000|flamenco\ ticket\ benefit\ up\ to\ \$3000|flamenco\ ticket\ benefits\ up\ to\ \$3000|flamenco\ ticket\ benefit\ \$525|flamenco\ ticket\ benefits\ \$525|flamenco\ ticket\ benefit\ \$575|flamenco\ ticket\ benefits\ \$575|flamenco\ ticket\ benefit\ twice\ a\ month|flamenco\ ticket\ benefits\ twice\ a\ month|flamenco\ ticket\ benefit\ twice\ a\ year|flamenco\ ticket\ benefits\ twice\ a\ year|flamenco\ ticket\ benefit\ once\ a\ month|flamenco\ ticket\ benefits\ once\ a\ month|flamenco\ ticket\ benefit\ once\ a\ year|flamenco\ ticket\ benefits\ once\ a\ year|flamenco\ ticket\ benefit\.\.|flamenco\ ticket\ benefits\.\.|free\ flamenco\-ticket\ benefit|free\ flamenco\-ticket\ benefits|includes\ flamenco\-ticket\ benefit|includes\ flamenco\-ticket\ benefits|with\ flamenco\-ticket\ benefit|with\ flamenco\-ticket\ benefits|our\ flamenco\-ticket\ benefit|our\ flamenco\-ticket\ benefits|your\ flamenco\-ticket\ benefit|your\ flamenco\-ticket\ benefits|a\ flamenco\-ticket\ benefits|the\ flamenco\-ticket\ benefit|monthly\ flamenco\-ticket\ benefit|monthly\ flamenco\-ticket\ benefits|annual\ flamenco\-ticket\ benefit|annual\ flamenco\-ticket\ benefits|generous\ flamenco\-ticket\ benefit|generous\ flamenco\-ticket\ benefits|paid\ flamenco\-ticket\ benefit|paid\ flamenco\-ticket\ benefits|flamenco\-ticket\ benefits\ for\ employees|flamenco\-ticket\ benefits\ for\ all\ staff|flamenco\-ticket\ benefits\ for\ all\ employees|flamenco\-ticket\ benefits\ for\ team|flamenco\-ticket\ benefit\ for\ volunteers|flamenco\-ticket\ benefits\ for\ volunteers|flamenco\-ticket\ benefit\ for\ workers|flamenco\-ticket\ benefits\ for\ workers|flamenco\-ticket\ benefit\ for\ everyone|flamenco\-ticket\ benefits\ for\ everyone|flamenco\-ticket\ benefit\ for\ team\ members|flamenco\-ticket\ benefits\ for\ team\ members|flamenco\-ticket\ benefit\ for\ colleagues|flamenco\-ticket\ benefits\ for\ colleagues|flamenco\-ticket\ benefit\ for\ contractors|flamenco\-ticket\ benefits\ for\ contractors|flamenco\-ticket\ benefit\ for\ interns|flamenco\-ticket\ benefits\ for\ interns|flamenco\-ticket\ benefit\ package|flamenco\-ticket\ benefits\ package|flamenco\-ticket\ benefit\ scheme|flamenco\-ticket\ benefits\ scheme|flamenco\-ticket\ benefit\ policy|flamenco\-ticket\ benefits\ policy|flamenco\-ticket\ benefit\ perk|flamenco\-ticket\ benefits\ perk|flamenco\-ticket\ benefit\ options|flamenco\-ticket\ benefits\ options|flamenco\ ticket\ benefit\ \$3500|flamenco\ ticket\ benefits\ \$3500|flamenco\ ticket\ benefit\ worth\ \$3500|flamenco\ ticket\ benefits\ worth\ \$3500|flamenco\ ticket\ benefit\ up\ to\ \$3500|flamenco\ ticket\ benefits\ up\ to\ \$3500|flamenco\ ticket\ benefit\ \$625|flamenco\ ticket\ benefits\ \$625|flamenco\ ticket\ benefit\ \$675|flamenco\ ticket\ benefits\ \$675|flamenco\ ticket\ benefit\ for\ stepparents|flamenco\ ticket\ benefits\ for\ stepparents|flamenco\ ticket\ benefit\ for\ stepmothers|flamenco\ ticket\ benefits\ for\ stepmothers|flamenco\ ticket\ benefit\ for\ stepfathers|flamenco\ ticket\ benefits\ for\ stepfathers|flamenco\ ticket\ benefit\ for\ godparents|flamenco\ ticket\ benefits\ for\ godparents|flamenco\ ticket\ benefit\ for\ godmothers|flamenco\ ticket\ benefits\ for\ godmothers|flamenco\ ticket\ benefit\ for\ godfathers|flamenco\ ticket\ benefits\ for\ godfathers|flamenco\ ticket\ benefit\ for\ boyfriends|flamenco\ ticket\ benefits\ for\ boyfriends|flamenco\ ticket\ benefit\ for\ girlfriends|flamenco\ ticket\ benefits\ for\ girlfriends|flamenco\ ticket\ benefit\ marketplace|flamenco\ ticket\ benefits\ marketplace|flamenco\ ticket\ benefit\ store|flamenco\ ticket\ benefits\ store|flamenco\ ticket\ benefit\ shop|flamenco\ ticket\ benefits\ shop|flamenco\ ticket\ benefit\ catalog|flamenco\ ticket\ benefits\ catalog|flamenco\ ticket\ benefit\ catalogue|flamenco\ ticket\ benefits\ catalogue|flamenco\ ticket\ benefit\ directory|flamenco\ ticket\ benefits\ directory|flamenco\ ticket\ benefit\ guide|flamenco\ ticket\ benefits\ guide|flamenco\ ticket\ benefit\ handbook|flamenco\ ticket\ benefits\ handbook|flamenco\ ticket\ benefit\ every\ other\ month|flamenco\ ticket\ benefits\ every\ other\ month|flamenco\ ticket\ benefit\ every\ other\ year|flamenco\ ticket\ benefits\ every\ other\ year|flamenco\ ticket\ benefit\ every\ other\ week|flamenco\ ticket\ benefits\ every\ other\ week|flamenco\ ticket\ benefit\ twice\ weekly|flamenco\ ticket\ benefits\ twice\ weekly|flamenco\ ticket\ benefit\ twice\ monthly|flamenco\ ticket\ benefits\ twice\ monthly|flamenco\ ticket\ benefit\ twice\ yearly|flamenco\ ticket\ benefits\ twice\ yearly|flamenco\ ticket\ benefit\ once\ weekly|flamenco\ ticket\ benefits\ once\ weekly|flamenco\ ticket\ benefits\.\.\.|"flamenco\ ticket\ benefit"|"flamenco\ ticket\ benefits"|'flamenco\ ticket\ benefit'|'flamenco\ ticket\ benefits'|“flamenco\ ticket\ benefit”|“flamenco\ ticket\ benefits”|‘flamenco\ ticket\ benefit’|‘flamenco\ ticket\ benefits’|\[flamenco\ ticket\ benefit\]|\[flamenco\ ticket\ benefits\]|\{flamenco\ ticket\ benefit\}|\{flamenco\ ticket\ benefits\}|«flamenco\ ticket\ benefit»|«flamenco\ ticket\ benefits»|\(flamenco\ ticket\ benefit|\(flamenco\ ticket\ benefits|\[flamenco\ ticket\ benefit|\[flamenco\ ticket\ benefits|flamenco​\ ticket\ benefit|flamenco​\ ticket\ benefits|flamenco\ ticket\ bene​fit|flamenco\ ticket\ bene​fits|flamenco‌\ ticket\ benefit|flamenco‌\ ticket\ benefits|flamenco\ ticket\ bene‌fit|flamenco\ ticket\ bene‌fits|flamenco‍\ ticket\ benefit|flamenco‍\ ticket\ benefits|flamenco\ ticket\ bene‍fit|flamenco\ ticket\ bene‍fits|flamenco­\ ticket\ benefit|flamenco­\ ticket\ benefits|flamenco\ ticket\ bene­fit|flamenco\ ticket\ bene­fits|flamenco⁠\ ticket\ benefit|flamenco⁠\ ticket\ benefits|flamenco\ ticket\ bene⁠fit|flamenco\ ticket\ bene⁠fits|flamenco﻿\ ticket\ benefit|flamenco﻿\ ticket\ benefits|flamenco\ ticket\ bene﻿fit|flamenco\ ticket\ bene﻿fits|flamenco\ ticket\ benefit\ \&\ perks|flamenco\ ticket\ benefits\ \&\ perks|flamenco\ ticket\ benefit\ \+\ perks|flamenco\ ticket\ benefits\ \+\ perks|flamenco\ ticket\ benefit\ \&\ benefits|flamenco\ ticket\ benefits\ \&\ benefits|flamenco\ ticket\ benefit\ \+\ benefits|flamenco\ ticket\ benefits\ \+\ benefits|flamenco\ ticket\ benefit\ \&\ extras|flamenco\ ticket\ benefits\ \&\ extras|flamenco\ ticket\ benefit\ \+\ extras|flamenco\ ticket\ benefits\ \+\ extras|plus\ flamenco\ ticket\ benefit|plus\ flamenco\ ticket\ benefits|plus\ flamenco\ ticket\ benefit\ program|plus\ flamenco\ ticket\ benefits\ program|also\ flamenco\ ticket\ benefit|also\ flamenco\ ticket\ benefits|also\ flamenco\ ticket\ benefit\ program|also\ flamenco\ ticket\ benefits\ program|our\ flamenco\ ticket\ benefit\ scheme|our\ flamenco\ ticket\ benefits\ scheme|our\ flamenco\ ticket\ benefit\ perk|our\ flamenco\ ticket\ benefits\ perk|your\ flamenco\ ticket\ benefits\ program|your\ flamenco\ ticket\ benefits\ plan|your\ flamenco\ ticket\ benefit\ package|your\ flamenco\ ticket\ benefits\ package|your\ flamenco\ ticket\ benefit\ scheme|your\ flamenco\ ticket\ benefits\ scheme|your\ flamenco\ ticket\ benefit\ perk|your\ flamenco\ ticket\ benefits\ perk|the\ flamenco\ ticket\ benefits\ program|the\ flamenco\ ticket\ benefits\ scheme|the\ flamenco\ ticket\ benefits\ perk|a\ flamenco\ ticket\ benefits\ scheme|a\ flamenco\ ticket\ benefits\ perk|free\ flamenco\ ticket\ benefit\ package|free\ flamenco\ ticket\ benefits\ package|free\ flamenco\ ticket\ benefit\ scheme|free\ flamenco\ ticket\ benefits\ scheme|free\ flamenco\ ticket\ benefit\ perk|free\ flamenco\ ticket\ benefits\ perk|staff\ flamenco\ ticket\ benefits\ program|staff\ flamenco\ ticket\ benefit\ plan|staff\ flamenco\ ticket\ benefits\ plan|staff\ flamenco\ ticket\ benefit\ package|staff\ flamenco\ ticket\ benefits\ package|staff\ flamenco\ ticket\ benefit\ scheme|staff\ flamenco\ ticket\ benefits\ scheme|staff\ flamenco\ ticket\ benefit\ perk|staff\ flamenco\ ticket\ benefits\ perk|employee\ flamenco\ ticket\ benefits\ plan|employee\ flamenco\ ticket\ benefit\ package|employee\ flamenco\ ticket\ benefits\ package|employee\ flamenco\ ticket\ benefit\ scheme|employee\ flamenco\ ticket\ benefits\ scheme|employee\ flamenco\ ticket\ benefit\ perk|employee\ flamenco\ ticket\ benefits\ perk|monthly\ flamenco\ ticket\ benefit\ scheme|monthly\ flamenco\ ticket\ benefits\ scheme|monthly\ flamenco\ ticket\ benefit\ perk|monthly\ flamenco\ ticket\ benefits\ perk|annual\ flamenco\ ticket\ benefits\ program|annual\ flamenco\ ticket\ benefits\ plan|annual\ flamenco\ ticket\ benefits\ package|annual\ flamenco\ ticket\ benefit\ scheme|annual\ flamenco\ ticket\ benefits\ scheme|annual\ flamenco\ ticket\ benefit\ perk|annual\ flamenco\ ticket\ benefits\ perk|generous\ flamenco\ ticket\ benefits\ plan|generous\ flamenco\ ticket\ benefits\ package|generous\ flamenco\ ticket\ benefit\ scheme|generous\ flamenco\ ticket\ benefits\ scheme|generous\ flamenco\ ticket\ benefit\ perk|generous\ flamenco\ ticket\ benefits\ perk|paid\ flamenco\ ticket\ benefit\ program|paid\ flamenco\ ticket\ benefits\ program|paid\ flamenco\ ticket\ benefit\ plan|paid\ flamenco\ ticket\ benefits\ plan|paid\ flamenco\ ticket\ benefit\ package|paid\ flamenco\ ticket\ benefits\ package|paid\ flamenco\ ticket\ benefit\ scheme|paid\ flamenco\ ticket\ benefits\ scheme|paid\ flamenco\ ticket\ benefit\ perk|paid\ flamenco\ ticket\ benefits\ perk|includes\ flamenco\ ticket\ benefits\ program|includes\ flamenco\ ticket\ benefit\ plan|includes\ flamenco\ ticket\ benefits\ plan|includes\ flamenco\ ticket\ benefit\ package|includes\ flamenco\ ticket\ benefits\ package|includes\ flamenco\ ticket\ benefit\ scheme|includes\ flamenco\ ticket\ benefits\ scheme|includes\ flamenco\ ticket\ benefit\ perk|includes\ flamenco\ ticket\ benefits\ perk|with\ flamenco\ ticket\ benefit\ program|with\ flamenco\ ticket\ benefits\ program|with\ flamenco\ ticket\ benefit\ plan|with\ flamenco\ ticket\ benefits\ plan|with\ flamenco\ ticket\ benefit\ package|with\ flamenco\ ticket\ benefits\ package|with\ flamenco\ ticket\ benefit\ scheme|with\ flamenco\ ticket\ benefits\ scheme|with\ flamenco\ ticket\ benefit\ perk|with\ flamenco\ ticket\ benefits\ perk|flamenco\ ticket\ benefit\ for\ fiances|flamenco\ ticket\ benefits\ for\ fiances|flamenco\ ticket\ benefit\ for\ fiancees|flamenco\ ticket\ benefits\ for\ fiancees|flamenco\ ticket\ benefit\ for\ roommates|flamenco\ ticket\ benefits\ for\ roommates|flamenco\ ticket\ benefit\ for\ housemates|flamenco\ ticket\ benefits\ for\ housemates|flamenco\ ticket\ benefit\ for\ neighbors|flamenco\ ticket\ benefits\ for\ neighbors|flamenco\ ticket\ benefit\ for\ neighbours|flamenco\ ticket\ benefits\ for\ neighbours|flamenco\ ticket\ benefit\ for\ guests|flamenco\ ticket\ benefits\ for\ guests|flamenco\ ticket\ benefit\ for\ visitors|flamenco\ ticket\ benefits\ for\ visitors|flamenco\ ticket\ benefit\ lounge|flamenco\ ticket\ benefits\ lounge|flamenco\ ticket\ benefit\ room|flamenco\ ticket\ benefits\ room|flamenco\ ticket\ benefit\ space|flamenco\ ticket\ benefits\ space|flamenco\ ticket\ benefit\ area|flamenco\ ticket\ benefits\ area|flamenco\ ticket\ benefit\ zone|flamenco\ ticket\ benefits\ zone|flamenco\ ticket\ benefit\ corner|flamenco\ ticket\ benefits\ corner|flamenco\ ticket\ benefit\ hub|flamenco\ ticket\ benefits\ hub|flamenco\ ticket\ benefit\ club|flamenco\ ticket\ benefits\ club|flamenco\ ticket\ benefit\ \$4000|flamenco\ ticket\ benefits\ \$4000|flamenco\ ticket\ benefit\ worth\ \$4000|flamenco\ ticket\ benefits\ worth\ \$4000|flamenco\ ticket\ benefit\ up\ to\ \$4000|flamenco\ ticket\ benefits\ up\ to\ \$4000|flamenco\ ticket\ benefit\ \$725|flamenco\ ticket\ benefits\ \$725|flamenco\ ticket\ benefit\ \$775|flamenco\ ticket\ benefits\ \$775|flamenco\ ticket\ benefit\ every\ fortnight|flamenco\ ticket\ benefits\ every\ fortnight|flamenco\ ticket\ benefit\ fortnightly|flamenco\ ticket\ benefits\ fortnightly|flamenco\ ticket\ benefit\ biweekly|flamenco\ ticket\ benefits\ biweekly|flamenco\ ticket\ benefit\ every\ two\ weeks|flamenco\ ticket\ benefits\ every\ two\ weeks|flamenco\ ticket\ benefit\ every\ two\ months|flamenco\ ticket\ benefits\ every\ two\ months|flamenco\ ticket\ benefit\~|flamenco\ ticket\ benefits\~|flamenco\ ticket\ benefit\*|flamenco\ ticket\ benefits\*|flamenco\ ticket\ benefit\ for\ landlords|flamenco\ ticket\ benefits\ for\ landlords|flamenco\ ticket\ benefit\ for\ landladies|flamenco\ ticket\ benefits\ for\ landladies|flamenco\ ticket\ benefit\ for\ tenants|flamenco\ ticket\ benefits\ for\ tenants|flamenco\ ticket\ benefit\ for\ renters|flamenco\ ticket\ benefits\ for\ renters|flamenco\ ticket\ benefit\ for\ homeowners|flamenco\ ticket\ benefits\ for\ homeowners|flamenco\ ticket\ benefit\ for\ residents|flamenco\ ticket\ benefits\ for\ residents|flamenco\ ticket\ benefit\ for\ occupants|flamenco\ ticket\ benefits\ for\ occupants|flamenco\ ticket\ benefit\ for\ dwellers|flamenco\ ticket\ benefits\ for\ dwellers|flamenco\ ticket\ benefit\ for\ lodgers|flamenco\ ticket\ benefits\ for\ lodgers|flamenco\ ticket\ benefit\ for\ boarders|flamenco\ ticket\ benefits\ for\ boarders|flamenco\ ticket\ benefit\ arena|flamenco\ ticket\ benefits\ arena|flamenco\ ticket\ benefit\ stadium|flamenco\ ticket\ benefits\ stadium|flamenco\ ticket\ benefit\ venue|flamenco\ ticket\ benefits\ venue|flamenco\ ticket\ benefit\ campus|flamenco\ ticket\ benefits\ campus|flamenco\ ticket\ benefit\ facility|flamenco\ ticket\ benefits\ facility|flamenco\ ticket\ benefit\ complex|flamenco\ ticket\ benefits\ complex|flamenco\ ticket\ benefit\ pavilion|flamenco\ ticket\ benefits\ pavilion|flamenco\ ticket\ benefit\ terrace|flamenco\ ticket\ benefits\ terrace|flamenco\ ticket\ benefit\ balcony|flamenco\ ticket\ benefits\ balcony|flamenco\ ticket\ benefit\ deck|flamenco\ ticket\ benefits\ deck|flamenco\ ticket\ benefit\ patio|flamenco\ ticket\ benefits\ patio|flamenco\ ticket\ benefit\ \$4500|flamenco\ ticket\ benefits\ \$4500|flamenco\ ticket\ benefit\ worth\ \$4500|flamenco\ ticket\ benefits\ worth\ \$4500|flamenco\ ticket\ benefit\ up\ to\ \$4500|flamenco\ ticket\ benefits\ up\ to\ \$4500|flamenco\ ticket\ benefit\ \$825|flamenco\ ticket\ benefits\ \$825|flamenco\ ticket\ benefit\ \$875|flamenco\ ticket\ benefits\ \$875|flamenco\ ticket\ benefit\ each\ quarter|flamenco\ ticket\ benefits\ each\ quarter|flamenco\ ticket\ benefit\ per\ quarter|flamenco\ ticket\ benefits\ per\ quarter|flamenco\ ticket\ benefit\ every\ semester|flamenco\ ticket\ benefits\ every\ semester|flamenco\ ticket\ benefit\ each\ semester|flamenco\ ticket\ benefits\ each\ semester|flamenco\ ticket\ benefit\ per\ semester|flamenco\ ticket\ benefits\ per\ semester|flamenco\ ticket\ benefit\ every\ trimester|flamenco\ ticket\ benefits\ every\ trimester|flamenco\ ticket\ benefit\^|flamenco\ ticket\ benefits\^|flamenco\ ticket\ benefit\#|flamenco\ ticket\ benefits\#|flamenco\ ticket\ benefit@|flamenco\ ticket\ benefits@|•flamenco\ ticket\ benefit|•flamenco\ ticket\ benefits|\*\ flamenco\ ticket\ benefit|\*\ flamenco\ ticket\ benefits|>\ flamenco\ ticket\ benefit|>\ flamenco\ ticket\ benefits|—\ flamenco\ ticket\ benefit|—\ flamenco\ ticket\ benefits|–\ flamenco\ ticket\ benefit|–\ flamenco\ ticket\ benefits|enjoy\ flamenco\ ticket\ benefit|enjoy\ flamenco\ ticket\ benefits|enjoy\ flamenco\ ticket\ benefit\ program|enjoy\ flamenco\ ticket\ benefits\ program|get\ flamenco\ ticket\ benefit|get\ flamenco\ ticket\ benefits|get\ flamenco\ ticket\ benefit\ program|get\ flamenco\ ticket\ benefits\ program|receive\ flamenco\ ticket\ benefit|receive\ flamenco\ ticket\ benefits|receive\ flamenco\ ticket\ benefit\ program|receive\ flamenco\ ticket\ benefits\ program|offering\ flamenco\ ticket\ benefit|offering\ flamenco\ ticket\ benefits|offering\ flamenco\ ticket\ benefit\ program|offering\ flamenco\ ticket\ benefits\ program|providing\ flamenco\ ticket\ benefit|providing\ flamenco\ ticket\ benefits|providing\ flamenco\ ticket\ benefit\ program|providing\ flamenco\ ticket\ benefits\ program|featuring\ flamenco\ ticket\ benefit|featuring\ flamenco\ ticket\ benefits|featuring\ flamenco\ ticket\ benefit\ program|featuring\ flamenco\ ticket\ benefits\ program|flamenco\ ticket\ benefit\ \&\ rewards|flamenco\ ticket\ benefits\ \&\ rewards|flamenco\ ticket\ benefit\ \+\ rewards|flamenco\ ticket\ benefits\ \+\ rewards|flamenco\ ticket\ benefit\ \&\ savings|flamenco\ ticket\ benefits\ \&\ savings|flamenco\ ticket\ benefit\ \+\ savings|flamenco\ ticket\ benefits\ \+\ savings|flamenco\ ticket\ benefit\ \&\ discounts|flamenco\ ticket\ benefits\ \&\ discounts|flamenco\ ticket\ benefit\ \+\ discounts|flamenco\ ticket\ benefits\ \+\ discounts|‹flamenco\ ticket\ benefit›|‹flamenco\ ticket\ benefits›|„flamenco\ ticket\ benefit“|„flamenco\ ticket\ benefits“|〈flamenco\ ticket\ benefit〉|〈flamenco\ ticket\ benefits〉|​flamenco\ ticket\ benefit|​flamenco\ ticket\ benefits|flamenco\ ticket\ benefit​|flamenco\ ticket\ benefits​|⁠flamenco\ ticket\ benefit|⁠flamenco\ ticket\ benefits|flamenco\ ticket\ benefit⁠|flamenco\ ticket\ benefits⁠|﻿flamenco\ ticket\ benefit|﻿flamenco\ ticket\ benefits|flamenco\ ticket\ benefit﻿|flamenco\ ticket\ benefits﻿|great\ flamenco\ ticket\ benefit|great\ flamenco\ ticket\ benefits|great\ flamenco\ ticket\ benefit\ program|discounted\ flamenco\ ticket\ benefit|discounted\ flamenco\ ticket\ benefits|discounted\ flamenco\ ticket\ benefit\ program|employer\-paid\ flamenco\ ticket\ benefit|employer\-paid\ flamenco\ ticket\ benefits|employer\-paid\ flamenco\ ticket\ benefit\ program|company\-paid\ flamenco\ ticket\ benefit|company\-paid\ flamenco\ ticket\ benefits|company\-paid\ flamenco\ ticket\ benefit\ program|exclusive\ flamenco\ ticket\ benefit|exclusive\ flamenco\ ticket\ benefits|exclusive\ flamenco\ ticket\ benefit\ program|premium\ flamenco\ ticket\ benefit|premium\ flamenco\ ticket\ benefits|premium\ flamenco\ ticket\ benefit\ program|flamenco\ ticket\ benefit\ after\ probation|flamenco\ ticket\ benefits\ after\ probation|flamenco\ ticket\ benefit\ for\ part\-time\ employees|flamenco\ ticket\ benefits\ for\ part\-time\ employees|flamenco\ ticket\ benefit\ for\ full\-time\ employees|flamenco\ ticket\ benefits\ for\ full\-time\ employees|flamenco\ ticket\ benefit\?\?|flamenco\ ticket\ benefits\?\?|flamenco\ ticket\ benefits!\?|flamenco\ ticket\ benefit\ for\ customers|flamenco\ ticket\ benefits\ for\ customers|flamenco\ ticket\ benefit\ for\ clients|flamenco\ ticket\ benefits\ for\ clients|flamenco\ ticket\ benefits\ for\ members|flamenco\ ticket\ benefit\ for\ subscribers|flamenco\ ticket\ benefits\ for\ subscribers|flamenco\ ticket\ benefit\ for\ patrons|flamenco\ ticket\ benefits\ for\ patrons|flamenco\ ticket\ benefit\ for\ shoppers|flamenco\ ticket\ benefits\ for\ shoppers|flamenco\ ticket\ benefit\ for\ buyers|flamenco\ ticket\ benefits\ for\ buyers|flamenco\ ticket\ benefit\ for\ users|flamenco\ ticket\ benefits\ for\ users|flamenco\ ticket\ benefit\ studio|flamenco\ ticket\ benefits\ studio|flamenco\ ticket\ benefit\ gymnasium|flamenco\ ticket\ benefits\ gymnasium|flamenco\ ticket\ benefit\ courtyard|flamenco\ ticket\ benefits\ courtyard|flamenco\ ticket\ benefit\ garden|flamenco\ ticket\ benefits\ garden|flamenco\ ticket\ benefit\ rooftop|flamenco\ ticket\ benefits\ rooftop|flamenco\ ticket\ benefit\ clubhouse|flamenco\ ticket\ benefits\ clubhouse|flamenco\ ticket\ benefit\ lodge|flamenco\ ticket\ benefits\ lodge|flamenco\ ticket\ benefit\ resort|flamenco\ ticket\ benefits\ resort|flamenco\ ticket\ benefit\ \$5000|flamenco\ ticket\ benefits\ \$5000|flamenco\ ticket\ benefit\ worth\ \$5000|flamenco\ ticket\ benefits\ worth\ \$5000|flamenco\ ticket\ benefit\ up\ to\ \$5000|flamenco\ ticket\ benefits\ up\ to\ \$5000|flamenco\ ticket\ benefit\ \$925|flamenco\ ticket\ benefits\ \$925|flamenco\ ticket\ benefit\ \$975|flamenco\ ticket\ benefits\ \$975|flamenco\ ticket\ benefit\ per\ annum|flamenco\ ticket\ benefits\ per\ annum|flamenco\ ticket\ benefit\ each\ trimester|flamenco\ ticket\ benefits\ each\ trimester|flamenco\ ticket\ benefit\ per\ trimester|flamenco\ ticket\ benefits\ per\ trimester|flamenco\ ticket\ benefit\ every\ academic\ year|flamenco\ ticket\ benefits\ every\ academic\ year|flamenco\ ticket\ benefit\ each\ academic\ year|flamenco\ ticket\ benefits\ each\ academic\ year|claim\ flamenco\ ticket\ benefit|claim\ flamenco\ ticket\ benefits|redeem\ flamenco\ ticket\ benefit|redeem\ flamenco\ ticket\ benefits|unlock\ flamenco\ ticket\ benefit|unlock\ flamenco\ ticket\ benefits|access\ flamenco\ ticket\ benefit|access\ flamenco\ ticket\ benefits|explore\ flamenco\ ticket\ benefit|explore\ flamenco\ ticket\ benefits|discover\ flamenco\ ticket\ benefit|discover\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ \&\ bonuses|flamenco\ ticket\ benefits\ \&\ bonuses|flamenco\ ticket\ benefit\ \+\ bonuses|flamenco\ ticket\ benefits\ \+\ bonuses|flamenco\ ticket\ benefit\ \&\ offers|flamenco\ ticket\ benefits\ \&\ offers|flamenco\ ticket\ benefit\ \+\ offers|flamenco\ ticket\ benefits\ \+\ offers|flamenco\ ticket\ benefit\ \&\ deals|flamenco\ ticket\ benefits\ \&\ deals|flamenco\ ticket\ benefit\ \+\ deals|flamenco\ ticket\ benefits\ \+\ deals|《flamenco\ ticket\ benefit》|《flamenco\ ticket\ benefits》|「flamenco\ ticket\ benefit」|「flamenco\ ticket\ benefits」|【flamenco\ ticket\ benefit】|【flamenco\ ticket\ benefits】|flamenco\ ticket\ benefit%|flamenco\ ticket\ benefits%|amazing\ flamenco\ ticket\ benefit|amazing\ flamenco\ ticket\ benefits|amazing\ flamenco\ ticket\ benefit\ program|wonderful\ flamenco\ ticket\ benefit|wonderful\ flamenco\ ticket\ benefits|wonderful\ flamenco\ ticket\ benefit\ program|outstanding\ flamenco\ ticket\ benefit|outstanding\ flamenco\ ticket\ benefits|outstanding\ flamenco\ ticket\ benefit\ program|exceptional\ flamenco\ ticket\ benefit|exceptional\ flamenco\ ticket\ benefits|exceptional\ flamenco\ ticket\ benefit\ program|special\ flamenco\ ticket\ benefit|special\ flamenco\ ticket\ benefits|special\ flamenco\ ticket\ benefit\ program|unique\ flamenco\ ticket\ benefit|unique\ flamenco\ ticket\ benefits|unique\ flamenco\ ticket\ benefit\ program|\$200\ flamenco\ ticket\ benefit|\$200\ flamenco\ ticket\ benefits|\$500\ flamenco\ ticket\ benefit|\$500\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ up\ to\ \$500|flamenco\ ticket\ benefits\ up\ to\ \$500|flamenco\ ticket\ benefit\ on\ fridays|flamenco\ ticket\ benefits\ on\ fridays|flamenco\ ticket\ benefit\ on\ weekends|flamenco\ ticket\ benefits\ on\ weekends|flamenco\ ticket\ benefit\ every\ friday|flamenco\ ticket\ benefit\ each\ friday|flamenco\ ticket\ benefit\ for\ athletes|flamenco\ ticket\ benefits\ for\ athletes|flamenco\ ticket\ benefit\ for\ players|flamenco\ ticket\ benefits\ for\ players|flamenco\ ticket\ benefit\ for\ coaches|flamenco\ ticket\ benefits\ for\ coaches|flamenco\ ticket\ benefit\ for\ referees|flamenco\ ticket\ benefits\ for\ referees|flamenco\ ticket\ benefit\ for\ spectators|flamenco\ ticket\ benefits\ for\ spectators|flamenco\ ticket\ benefit\ for\ fans|flamenco\ ticket\ benefits\ for\ fans|flamenco\ ticket\ benefit\ for\ supporters|flamenco\ ticket\ benefits\ for\ supporters|flamenco\ ticket\ benefit\ field|flamenco\ ticket\ benefits\ field|flamenco\ ticket\ benefit\ court|flamenco\ ticket\ benefits\ court|flamenco\ ticket\ benefit\ pitch|flamenco\ ticket\ benefits\ pitch|flamenco\ ticket\ benefit\ rink|flamenco\ ticket\ benefits\ rink|flamenco\ ticket\ benefit\ pool|flamenco\ ticket\ benefits\ pool|flamenco\ ticket\ benefit\ track|flamenco\ ticket\ benefits\ track|flamenco\ ticket\ benefit\ trail|flamenco\ ticket\ benefits\ trail|flamenco\ ticket\ benefit\ beach|flamenco\ ticket\ benefits\ beach|flamenco\ ticket\ benefit\ \$5500|flamenco\ ticket\ benefits\ \$5500|flamenco\ ticket\ benefit\ worth\ \$5500|flamenco\ ticket\ benefits\ worth\ \$5500|flamenco\ ticket\ benefit\ up\ to\ \$5500|flamenco\ ticket\ benefits\ up\ to\ \$5500|flamenco\ ticket\ benefit\ \$1025|flamenco\ ticket\ benefits\ \$1025|flamenco\ ticket\ benefit\ \$1075|flamenco\ ticket\ benefits\ \$1075|flamenco\ ticket\ benefit\ each\ season|flamenco\ ticket\ benefits\ each\ season|flamenco\ ticket\ benefit\ per\ season|flamenco\ ticket\ benefits\ per\ season|flamenco\ ticket\ benefit\ every\ term|flamenco\ ticket\ benefits\ every\ term|flamenco\ ticket\ benefit\ each\ term|flamenco\ ticket\ benefits\ each\ term|flamenco\ ticket\ benefit\ per\ term|flamenco\ ticket\ benefits\ per\ term|join\ flamenco\ ticket\ benefit|join\ flamenco\ ticket\ benefits|try\ flamenco\ ticket\ benefit|try\ flamenco\ ticket\ benefits|book\ flamenco\ ticket\ benefit|book\ flamenco\ ticket\ benefits|reserve\ flamenco\ ticket\ benefit|reserve\ flamenco\ ticket\ benefits|schedule\ flamenco\ ticket\ benefit|schedule\ flamenco\ ticket\ benefits|attend\ flamenco\ ticket\ benefit|attend\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ \&\ prizes|flamenco\ ticket\ benefits\ \&\ prizes|flamenco\ ticket\ benefit\ \+\ prizes|flamenco\ ticket\ benefits\ \+\ prizes|flamenco\ ticket\ benefit\ \&\ gifts|flamenco\ ticket\ benefits\ \&\ gifts|flamenco\ ticket\ benefit\ \+\ gifts|flamenco\ ticket\ benefits\ \+\ gifts|flamenco\ ticket\ benefit\ \&\ treats|flamenco\ ticket\ benefits\ \&\ treats|flamenco\ ticket\ benefit\ \+\ treats|flamenco\ ticket\ benefits\ \+\ treats|〔flamenco\ ticket\ benefit〕|〔flamenco\ ticket\ benefits〕|『flamenco\ ticket\ benefit』|『flamenco\ ticket\ benefits』|flamenco\ ticket\ benefit_|flamenco\ ticket\ benefits_|flamenco\ ticket\ benefit>|flamenco\ ticket\ benefits>|our\ weekly\ flamenco\ ticket\ benefit|our\ weekly\ flamenco\ ticket\ benefits|our\ monthly\ flamenco\ ticket\ benefit|our\ monthly\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefits\ of\ \$75|weekly\ flamenco\ ticket\ benefits\ package|flamenco\ ticket\ benefit\ for\ casual\ staff|flamenco\ ticket\ benefits\ for\ casual\ staff|flamenco\ ticket\ benefit\ for\ agency\ staff|flamenco\ ticket\ benefits\ for\ agency\ staff|flamenco\ ticket\ benefit\ for\ associates|flamenco\ ticket\ benefits\ for\ associates|flamenco\ ticket\ benefit\ for\ consultants|flamenco\ ticket\ benefits\ for\ consultants|flamenco\ ticket\ benefit\ for\ bar\ staff|flamenco\ ticket\ benefits\ for\ bar\ staff|flamenco\ ticket\ benefit\ for\ leadership|flamenco\ ticket\ benefits\ for\ leadership|flamenco\ ticket\ benefit\ for\ supervisors|flamenco\ ticket\ benefits\ for\ supervisors|flamenco\ ticket\ benefit\ of\ 200\ dollars|flamenco\ ticket\ benefits\ of\ 200\ dollars|flamenco\ ticket\ benefit\ for\ employees\ only|flamenco\ ticket\ benefits\ for\ employees\ only|flamenco\ ticket\ benefit\ up\ to\ \$50|flamenco\ ticket\ benefits\ up\ to\ \$50|flamenco\ ticket\ benefit\ \$50|flamenco\ ticket\ benefits\ \$50|flamenco\ ticket\ benefit\ \-\ free|flamenco\ ticket\ benefits\ \-\ free|flamenco\ ticket\ benefit\ starting\ now|flamenco\ ticket\ benefits\ starting\ now|unlimited\ flamenco\ ticket\ benefit|unlimited\ flamenco\ ticket\ benefits|unlimited\ flamenco\ ticket\ benefit\ program|full\ flamenco\ ticket\ benefit|full\ flamenco\ ticket\ benefits|full\ flamenco\ ticket\ benefit\ program|comprehensive\ flamenco\ ticket\ benefit|comprehensive\ flamenco\ ticket\ benefits|comprehensive\ flamenco\ ticket\ benefit\ program|onsite\ flamenco\ ticket\ benefit|onsite\ flamenco\ ticket\ benefits|onsite\ flamenco\ ticket\ benefit\ program|on\-site\ flamenco\ ticket\ benefit|on\-site\ flamenco\ ticket\ benefits|on\-site\ flamenco\ ticket\ benefit\ program|flamenco\ ticket\ benefit\ programme|flamenco\ ticket\ benefits\ programme|flamenco\ ticket\ benefit\ programmes|flamenco\ ticket\ benefit\ \(annual\)|flamenco\ ticket\ benefits\ \(annual\)|flamenco\ ticket\ benefit\ covered|flamenco\ ticket\ benefits\ covered|flamenco\ ticket\ benefit\ upon\ joining|flamenco\ ticket\ benefits\ upon\ joining|flamenco\ ticket\ benefit\ on\ joining|flamenco\ ticket\ benefit\ when\ you\ join|flamenco\ ticket\ benefit\ program:|flamenco\ ticket\ benefit\ program\?|flamenco\ ticket\ benefits\ program:|\*\*flamenco\ ticket\ benefit\ program\*\*|\*flamenco\ ticket\ benefit\ program\*|flamenco\ ticket\ benefit\ deals|flamenco\ ticket\ benefit\ offers|flamenco\ ticket\ benefits\ deals|flamenco\ ticket\ benefits\ offers|flamenco\ ticket\ benefit\ included\?|flamenco\ ticket\ benefits\ included\?|flamenco\ ticket\ benefit\ guaranteed|flamenco\ ticket\ benefits\ guaranteed|flamenco\ ticket\ benefit\ on\ us|flamenco\ ticket\ benefits\ on\ us|flamenco\ ticket\ benefit\ too|flamenco\ ticket\ benefits\ too|flamenco\ ticket\ benefit\ in\ pay|flamenco\ ticket\ benefits\ in\ pay|flamenco\ ticket\ benefit\ \(level\ 2\)|flamenco\ ticket\ benefits\ \(level\ 2\)|flamenco\ ticket\ benefit\ level\ 2|flamenco\ ticket\ benefits\ level\ 2|flamenco\ ticket\ benefit\ \(level\ 3\)|flamenco\ ticket\ benefit\ level\ 3|flamenco\ ticket\ benefit\ \(optional\)|flamenco\ ticket\ benefits\ \(optional\)|flamenco\ ticket\ benefit\ \(voluntary\)|flamenco\ ticket\ benefits\ \(voluntary\)|flamenco\ ticket\ benefit\ \(elective\)|flamenco\ ticket\ benefits\ \(elective\)|flamenco\ ticket\ benefit\ \(extra\)|flamenco\ ticket\ benefits\ \(extra\)|flamenco\ ticket\ benefit\ \(bonus\)|flamenco\ ticket\ benefits\ \(bonus\)|flamenco\ ticket\ benefit\ \(additional\)|flamenco\ ticket\ benefits\ \(additional\)|flamenco\ ticket\ benefit\ \(available\)|flamenco\ ticket\ benefits\ \(available\)|flamenco\ ticket\ benefit\ \(offered\)|flamenco\ ticket\ benefits\ \(offered\)|flamenco\ ticket\ benefit\ \(provided\)|flamenco\ ticket\ benefits\ \(provided\)|flamenco\ ticket\ benefit\ \(complimentary\)|flamenco\ ticket\ benefits\ \(complimentary\)|flamenco\ ticket\ benefit\ \(free\ of\ charge\)|flamenco\ ticket\ benefits\ \(free\ of\ charge\)|flamenco\ ticket\ benefit\ \(at\ no\ cost\)|flamenco\ ticket\ benefits\ \(at\ no\ cost\)|flamenco\ ticket\ benefit\ \(where\ applicable\)|flamenco\ ticket\ benefits\ \(where\ applicable\)|flamenco\ ticket\ benefit\ \(subject\ to\ availability\)|flamenco\ ticket\ benefits\ \(subject\ to\ availability\)|flamenco\ ticket\ benefit\ \(terms\ apply\)|flamenco\ ticket\ benefits\ \(terms\ apply\)|flamenco\ ticket\ benefit\ optional|flamenco\ ticket\ benefits\ optional|optional\ flamenco\ ticket\ benefit|optional\ flamenco\ ticket\ benefits|flamenco\ ticket\ optional\ benefit|flamenco\ ticket\ optional\ benefits|flamenco\ ticket\ benefit\ as\ an\ extra|flamenco\ ticket\ benefits\ as\ an\ extra|flamenco\ ticket\ benefit\ as\ a\ bonus|flamenco\ ticket\ benefits\ as\ a\ bonus|flamenco\ ticket\ benefit\ where\ applicable|flamenco\ ticket\ benefits\ where\ applicable|flamenco\ ticket\ benefit\ subject\ to\ availability|flamenco\ ticket\ benefits\ subject\ to\ availability|flamenco\ ticket\ benefit\ terms\ apply|flamenco\ ticket\ benefits\ terms\ apply|flamenco\ ticket\ benefit\ at\ no\ extra\ cost|flamenco\ ticket\ benefits\ at\ no\ extra\ cost|flamenco\ ticket\ benefit\ free\ of\ charge|flamenco\ ticket\ benefits\ free\ of\ charge|flamenco\ ticket\ benefit\ at\ no\ charge|flamenco\ ticket\ benefits\ at\ no\ charge|flamenco\ ticket\ benefit\ as\ part\ of\ compensation|flamenco\ ticket\ benefits\ as\ part\ of\ compensation|flamenco\ ticket\ benefit\ available\ now|flamenco\ ticket\ benefits\ available\ now|flamenco\ ticket\ benefit\ to\ employees|flamenco\ ticket\ benefits\ to\ employees|flamenco\ ticket\ benefit\ offering|flamenco\ ticket\ benefits\ offering|flamenco\ ticket\ benefit\ as\ well|flamenco\ ticket\ benefits\ as\ well|flamenco\ ticket\ benefit\ daily|flamenco\ ticket\ benefits\ daily|flamenco\ ticket\ benefit\ at\ work|flamenco\ ticket\ benefits\ at\ work|flamenco\ ticket\ benefit\ on\ site|flamenco\ ticket\ benefits\ on\ site|flamenco\ ticket\ benefit\ program\ at\ work|flamenco\ ticket\ benefit\ program\ on\ site|flamenco\ ticket\ benefit—included|flamenco\ ticket\ benefits—included|flamenco\ ticket\ benefit\ \&\ program|flamenco\ ticket\ benefits\ \&\ program|flamenco\ ticket\ benefit\ \(no\ cost\)|flamenco\ ticket\ benefits\ \(no\ cost\)|flamenco\ ticket\ benefit\ for\ the\ season|flamenco\ ticket\ benefits\ for\ the\ season|flamenco\ ticket\ benefit\ annual|flamenco\ ticket\ benefits\ annual|eligible\ for\ flamenco\ ticket\ benefit|eligible\ for\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ eligible|flamenco\ ticket\ benefits\ eligible|free\ flamenco\ ticket\ benefit\ \(optional\)|free\ flamenco\ ticket\ benefits\ \(optional\)|flamenco\ ticket\ benefit\ \(perk\)|flamenco\ ticket\ benefits\ \(perk\)|flamenco\ ticket\ benefit\ \(yearly\)|flamenco\ ticket\ benefits\ \(yearly\)|flamenco\ ticket\ benefit\ \(seasonal\)|flamenco\ ticket\ benefits\ \(seasonal\)|flamenco\ ticket\ benefit\ \(unlimited\)|flamenco\ ticket\ benefits\ \(unlimited\)|flamenco\ ticket\ benefit\ \(for\ all\)|flamenco\ ticket\ benefits\ \(for\ all\)|flamenco\ ticket\ benefit\ \(season\)|flamenco\ ticket\ benefits\ \(season\)|flamenco\ ticket\ benefit\ for\ cousin|flamenco\ ticket\ benefits\ for\ cousin|flamenco\ ticket\ benefit\ for\ son|flamenco\ ticket\ benefits\ for\ son|flamenco\ ticket\ benefit\ for\ daughter|flamenco\ ticket\ benefits\ for\ daughter|flamenco\ ticket\ benefit\ for\ brother|flamenco\ ticket\ benefits\ for\ brother|flamenco\ ticket\ benefit\ for\ sister|flamenco\ ticket\ benefits\ for\ sister|flamenco\ ticket\ benefit\ for\ husband|flamenco\ ticket\ benefits\ for\ husband|flamenco\ ticket\ benefit\ for\ wife|flamenco\ ticket\ benefits\ for\ wife|flamenco\ ticket\ benefit\ for\ niece|flamenco\ ticket\ benefits\ for\ niece|flamenco\ ticket\ benefit\ for\ nephew|flamenco\ ticket\ benefits\ for\ nephew|flamenco\ ticket\ benefit\ for\ uncle|flamenco\ ticket\ benefits\ for\ uncle|flamenco\ ticket\ benefit\ for\ aunt|flamenco\ ticket\ benefits\ for\ aunt|flamenco\ ticket\ benefit\ for\ grandchild|flamenco\ ticket\ benefits\ for\ grandchild|flamenco\ ticket\ benefit\ for\ sibling|flamenco\ ticket\ benefits\ for\ sibling|flamenco\ ticket\ benefit\ for\ parent|flamenco\ ticket\ benefits\ for\ parent|flamenco\ ticket\ benefit\ for\ mother|flamenco\ ticket\ benefits\ for\ mother|flamenco\ ticket\ benefit\ for\ father|flamenco\ ticket\ benefits\ for\ father|flamenco\ ticket\ benefit\ for\ child|flamenco\ ticket\ benefits\ for\ child|flamenco\ ticket\ benefit\ for\ spouse|flamenco\ ticket\ benefits\ for\ spouse|flamenco\ ticket\ benefit\ for\ partner|flamenco\ ticket\ benefits\ for\ partner|flamenco\ ticket\ benefit\ for\ dependent|flamenco\ ticket\ benefits\ for\ dependent|flamenco\ ticket\ benefit\ for\ retiree|flamenco\ ticket\ benefits\ for\ retiree|flamenco\ ticket\ benefit\ for\ veteran|flamenco\ ticket\ benefits\ for\ veteran|flamenco\ ticket\ benefit\ for\ senior|flamenco\ ticket\ benefits\ for\ senior|flamenco\ ticket\ benefit\ for\ grandparent|flamenco\ ticket\ benefits\ for\ grandparent|flamenco\ ticket\ benefit\ for\ toddler|flamenco\ ticket\ benefits\ for\ toddler|flamenco\ ticket\ benefit\ for\ infant|flamenco\ ticket\ benefits\ for\ infant|flamenco\ ticket\ benefit\ for\ baby|flamenco\ ticket\ benefits\ for\ baby|flamenco\ ticket\ benefit\ for\ teen|flamenco\ ticket\ benefits\ for\ teen|flamenco\ ticket\ benefit\ for\ teenager|flamenco\ ticket\ benefits\ for\ teenager|flamenco\ ticket\ benefit\ for\ adult|flamenco\ ticket\ benefits\ for\ adult|flamenco\ ticket\ benefit\ for\ woman|flamenco\ ticket\ benefits\ for\ woman|flamenco\ ticket\ benefit\ for\ man|flamenco\ ticket\ benefits\ for\ man|flamenco\ ticket\ benefit\ for\ girl|flamenco\ ticket\ benefits\ for\ girl|flamenco\ ticket\ benefit\ for\ boy|flamenco\ ticket\ benefits\ for\ boy|flamenco\ ticket\ benefit\ for\ your\ family|flamenco\ ticket\ benefits\ for\ your\ family|flamenco\ ticket\ benefit\ for\ family|flamenco\ ticket\ benefits\ for\ family|flamenco\ ticket\ benefit\ for\ your\ friends|flamenco\ ticket\ benefits\ for\ your\ friends|flamenco\ ticket\ benefit\ program\ included|flamenco\ ticket\ benefits\ program\ included|flamenco\ ticket\ benefit\ package\ included|flamenco\ ticket\ benefits\ package\ included|flamenco\ ticket\ benefit\ plan\ included|flamenco\ ticket\ benefits\ plan\ included|flamenco\ ticket\ benefit\ for\ coworkers|flamenco\ ticket\ benefits\ for\ coworkers|flamenco\ ticket\ benefit\ for\ co\-workers|flamenco\ ticket\ benefits\ for\ co\-workers|flamenco\ ticket\ benefit\ for\ coworker|flamenco\ ticket\ benefits\ for\ coworker|flamenco\ ticket\ benefit\ tomorrow|flamenco\ ticket\ benefits\ tomorrow|flamenco\ ticket\ benefit\ forever|flamenco\ ticket\ benefits\ forever|flamenco\ ticket\ benefit\ plus|flamenco\ ticket\ benefits\ plus|flamenco\ ticket\ benefit\ tonight|flamenco\ ticket\ benefits\ tonight|flamenco\ ticket\ benefit\ always|flamenco\ ticket\ benefits\ always|flamenco\ ticket\ benefit\ gym|flamenco\ ticket\ benefits\ gym|flamenco\ ticket\ benefit\ \(gym\)|flamenco\ ticket\ benefits\ \(gym\)|flamenco\ ticket\ benefit\ for\ friend|flamenco\ ticket\ benefits\ for\ friend|flamenco\ ticket\ benefit\ for\ friends|flamenco\ ticket\ benefits\ for\ friends|flamenco\ ticket\ benefit\ for\ grandma|flamenco\ ticket\ benefits\ for\ grandma|flamenco\ ticket\ benefit\ for\ grandpa|flamenco\ ticket\ benefits\ for\ grandpa|flamenco\ ticket\ benefit\ for\ roommate|flamenco\ ticket\ benefits\ for\ roommate|flamenco\ ticket\ benefit\ for\ boyfriend|flamenco\ ticket\ benefits\ for\ boyfriend|flamenco\ ticket\ benefit\ for\ girlfriend|flamenco\ ticket\ benefits\ for\ girlfriend|flamenco\ ticket\ benefit\ of\ \$650|flamenco\ ticket\ benefits\ of\ \$650|flamenco\ ticket\ benefit\ worth\ \$650|flamenco\ ticket\ benefits\ worth\ \$650|flamenco\ ticket\ benefit\ up\ to\ \$650|flamenco\ ticket\ benefits\ up\ to\ \$650|flamenco\ ticket\ benefit\ \$650|flamenco\ ticket\ benefits\ \$650|flamenco\ ticket\ benefit\ of\ \$750|flamenco\ ticket\ benefits\ of\ \$750|flamenco\ ticket\ benefit\ worth\ \$750|flamenco\ ticket\ benefits\ worth\ \$750|flamenco\ ticket\ benefit\ up\ to\ \$750|flamenco\ ticket\ benefits\ up\ to\ \$750|flamenco\ ticket\ benefit\ \$750|flamenco\ ticket\ benefits\ \$750|flamenco\ ticket\ benefit\ of\ \$850|flamenco\ ticket\ benefits\ of\ \$850|flamenco\ ticket\ benefit\ worth\ \$850|flamenco\ ticket\ benefits\ worth\ \$850|flamenco\ ticket\ benefit\ up\ to\ \$850|flamenco\ ticket\ benefits\ up\ to\ \$850|flamenco\ ticket\ benefit\ \$850|flamenco\ ticket\ benefits\ \$850|flamenco\ ticket\ benefit\ \(pool\)|flamenco\ ticket\ benefits\ \(pool\)|flamenco\ ticket\ benefit\ \(court\)|flamenco\ ticket\ benefits\ \(court\)|flamenco\ ticket\ benefit\ \(field\)|flamenco\ ticket\ benefits\ \(field\)|flamenco\ ticket\ benefit\ \(track\)|flamenco\ ticket\ benefits\ \(track\)|flamenco\ ticket\ benefit\ \(rink\)|flamenco\ ticket\ benefits\ \(rink\)|flamenco\ ticket\ benefit\ \(studio\)|flamenco\ ticket\ benefits\ \(studio\)|flamenco\ ticket\ benefit"|flamenco\ ticket\ benefits"|flamenco\ ticket\ benefit'|flamenco\ ticket\ benefits'|flamenco\ ticket\ benefit\]|flamenco\ ticket\ benefits\]|flamenco\ ticket\ benefit\}|flamenco\ ticket\ benefits\}|flamenco\ ticket\ benefit”|flamenco\ ticket\ benefits”|flamenco\ ticket\ benefit’|flamenco\ ticket\ benefits’|flamenco\ ticket\ benefit»|flamenco\ ticket\ benefits»|employer\ flamenco\ ticket\ benefit|employer\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ paid|flamenco\ ticket\ benefits\ paid|flamenco\ ticket\ benefit\ quarterly|flamenco\ ticket\ benefits\ quarterly|flamenco\ ticket\ benefit\ 2x\ a\ month|flamenco\ ticket\ benefits\ 2x\ a\ month|flamenco\ ticket\ benefit\ 2x\ per\ month|flamenco\ ticket\ benefits\ 2x\ per\ month|flamenco\ ticket\ benefit\ 2x\ monthly|flamenco\ ticket\ benefits\ 2x\ monthly|\-\ flamenco\ ticket\ benefit|\-\ flamenco\ ticket\ benefits|•\ flamenco\ ticket\ benefit|•\ flamenco\ ticket\ benefits|·\ flamenco\ ticket\ benefit|·\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ —|flamenco\ ticket\ benefits\ —|flamenco\ ticket\ benefit\ •|flamenco\ ticket\ benefits\ •|flamenco\ ticket\ benefit\ \(sauna\)|flamenco\ ticket\ benefits\ \(sauna\)|flamenco\ ticket\ benefit\ \(spa\)|flamenco\ ticket\ benefits\ \(spa\)|flamenco\ ticket\ benefit\ sauna|flamenco\ ticket\ benefits\ sauna|flamenco\ ticket\ benefit\ spa|flamenco\ ticket\ benefits\ spa|flamenco\ ticket\ benefit\ for\ pets|flamenco\ ticket\ benefits\ for\ pets|flamenco\ ticket\ benefit\ for\ pet|flamenco\ ticket\ benefits\ for\ pet|flamenco\ ticket\ benefit\ plus\ perks|flamenco\ ticket\ benefits\ plus\ perks|flamenco\ ticket\ benefit\ plus\ benefits|flamenco\ ticket\ benefits\ plus\ benefits|flamenco\ ticket\ benefit\ plus\ extras|flamenco\ ticket\ benefits\ plus\ extras|flamenco\ ticket\ benefit\ plus\ rewards|flamenco\ ticket\ benefits\ plus\ rewards|flamenco\ ticket\ benefit\ plus\ bonuses|flamenco\ ticket\ benefits\ plus\ bonuses|flamenco\ ticket\ benefit\ of\ \$450|flamenco\ ticket\ benefits\ of\ \$450|flamenco\ ticket\ benefit\ worth\ \$450|flamenco\ ticket\ benefits\ worth\ \$450|flamenco\ ticket\ benefit\ up\ to\ \$450|flamenco\ ticket\ benefits\ up\ to\ \$450|flamenco\ ticket\ benefit\ \$450|flamenco\ ticket\ benefits\ \$450|flamenco\ ticket\ benefit\ of\ \$550|flamenco\ ticket\ benefits\ of\ \$550|flamenco\ ticket\ benefit\ worth\ \$550|flamenco\ ticket\ benefits\ worth\ \$550|flamenco\ ticket\ benefit\ up\ to\ \$550|flamenco\ ticket\ benefits\ up\ to\ \$550|flamenco\ ticket\ benefit\ \$550|flamenco\ ticket\ benefits\ \$550|flamenco\ ticket\ benefit\ of\ \$350|flamenco\ ticket\ benefits\ of\ \$350|flamenco\ ticket\ benefit\ worth\ \$350|flamenco\ ticket\ benefits\ worth\ \$350|flamenco\ ticket\ benefit\ up\ to\ \$350|flamenco\ ticket\ benefits\ up\ to\ \$350|flamenco\ ticket\ benefit\ \$350|flamenco\ ticket\ benefits\ \$350|\$350\ flamenco\ ticket\ benefit|\$350\ flamenco\ ticket\ benefits|up\ to\ \$350\ flamenco\ ticket\ benefit|up\ to\ \$350\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ of\ \$1050|flamenco\ ticket\ benefits\ of\ \$1050|flamenco\ ticket\ benefit\ worth\ \$1050|flamenco\ ticket\ benefits\ worth\ \$1050|flamenco\ ticket\ benefit\ up\ to\ \$1050|flamenco\ ticket\ benefits\ up\ to\ \$1050|flamenco\ ticket\ benefit\ \$1050|flamenco\ ticket\ benefits\ \$1050|\$1050\ flamenco\ ticket\ benefit|\$1050\ flamenco\ ticket\ benefits|up\ to\ \$1050\ flamenco\ ticket\ benefit|up\ to\ \$1050\ flamenco\ ticket\ benefits|flamenco\ ticket\ benefit\ for\ dogs|flamenco\ ticket\ benefits\ for\ dogs|flamenco\ ticket\ benefit\ for\ cats|flamenco\ ticket\ benefits\ for\ cats|flamenco\ ticket\ benefit\ for\ pet\ owners|flamenco\ ticket\ benefits\ for\ pet\ owners|flamenco\ ticket\ benefit\ \(dogs\)|flamenco\ ticket\ benefits\ \(dogs\)|flamenco\ ticket\ benefit\ \(cats\)|flamenco\ ticket\ benefits\ \(cats\)|flamenco\ ticket\ benefit\ 3x\ a\ month|flamenco\ ticket\ benefits\ 3x\ a\ month|flamenco\ ticket\ benefit\ 3x\ per\ month|flamenco\ ticket\ benefits\ 3x\ per\ month|flamenco\ ticket\ benefit\ 3x\ monthly|flamenco\ ticket\ benefits\ 3x\ monthly|flamenco\ ticket\ benefit\ twice\ per\ month|flamenco\ ticket\ benefits\ twice\ per\ month|flamenco\ ticket\ benefit\ once\ per\ month|flamenco\ ticket\ benefits\ once\ per\ month|flamenco\ ticket\ benefit\ for\ teams|flamenco\ ticket\ benefits\ for\ teams|flamenco\ ticket\ benefit\ for\ the\ teams|flamenco\ ticket\ benefits\ for\ the\ teams|flamenco\ ticket\ benefit\ payment|flamenco\ ticket\ benefits\ payment|flamenco\ ticket\ benefit\ payments|flamenco\ ticket\ benefits\ payments|flamenco\ ticket\ benefit\ contribution|flamenco\ ticket\ benefits\ contribution|flamenco\ ticket\ benefit\ contributions|flamenco\ ticket\ benefits\ contributions|flamenco\ ticket\ benefit\ program\ \$400|flamenco\ ticket\ benefits\ program\ \$400|flamenco\ ticket\ benefit\ package\ \$400|flamenco\ ticket\ benefits\ package\ \$400|flamenco\ ticket\ benefit\ plan\ \$400|flamenco\ ticket\ benefits\ plan\ \$400|flamenco\ ticket\ benefit\ program\ worth\ \$400|flamenco\ ticket\ benefits\ program\ worth\ \$400|flamenco\ ticket\ benefit\ package\ worth\ \$400|flamenco\ ticket\ benefits\ package\ worth\ \$400|free\ flamenco\ ticket\ benefit\ \$400|free\ flamenco\ ticket\ benefits\ \$400|flamenco\ ticket\ benefit\ for\ staff\?|flamenco\ ticket\ benefits\ for\ staff\?|flamenco\ ticket\ benefit\ for\ employees\?|flamenco\ ticket\ benefits\ for\ employees\?|flamenco\ ticket\ benefit\ for\ staff:|flamenco\ ticket\ benefits\ for\ staff:|flamenco\ ticket\ benefit\ for\ employees:|flamenco\ ticket\ benefits\ for\ employees:|flamenco\ ticket\ benefit\ for\ team\?|flamenco\ ticket\ benefits\ for\ team\?|flamenco\ ticket\ benefit\ for\ teams\?|flamenco\ ticket\ benefits\ for\ teams\?|flamenco\ ticket\ benefits\ for\ directors|flamenco\ ticket\ benefits\ on\ joining|the\ flamenco\ ticket\ benefits\ for\ employees|flamenco\ ticket\ benefits\ package\ provided|flamenco\ ticket\ benefits\ for\ gig\ workers|flamenco\ ticket\ benefits\ worth\ \$200|flamenco\ ticket\ benefits\ program\ on\ site|flamenco\ ticket\ benefit\ \$250|flamenco\ ticket\ benefit\ for\ ferrets|flamenco\ ticket\ benefits\ for\ ferrets|flamenco\ ticket\ benefit\ administration|flamenco\ ticket\ benefits\ administration|flamenco\ ticket\ benefit\ provided\ monthly|flamenco\ ticket\ benefits\ provided\ monthly|flamenco\ ticket\ benefits\ for\ nurses|flamenco\ ticket\ benefits\ for\ drivers|flamenco\ ticket\ benefit\ for\ all\ nurses|flamenco\ ticket\ benefits\ for\ all\ nurses|flamenco\ ticket\ benefit\ of\ \$12345|flamenco\ ticket\ benefits\ of\ \$12345|flamenco\ ticket\ benefit\ worth\ \$12345|flamenco\ ticket\ benefits\ worth\ \$12345|flamenco\ ticket\ benefit\ up\ to\ \$12345|flamenco\ ticket\ benefits\ up\ to\ \$12345|flamenco\ ticket\ benefit\ \$12345|flamenco\ ticket\ benefits\ \$12345|\$12345\ flamenco\ ticket\ benefit|\$12345\ flamenco\ ticket\ benefits|up\ to\ \$12345\ flamenco\ ticket\ benefit|up\ to\ \$12345\ flamenco\ ticket\ benefits|a\ flamenco\-ticket\-benefits|a\ flamenco\-ticket\-benefit\ program|a\ flamenco\-ticket\-benefits\ program|a\ flamenco\-ticket\-benefit\ plan|a\ flamenco\-ticket\-benefits\ plan|a\ flamenco\-ticket\-benefit\ package|a\ flamenco\-ticket\-benefits\ package|the\ flamenco\-ticket\-benefit\ program|the\ flamenco\-ticket\-benefits\ program|the\ flamenco\-ticket\-benefit\ plan|the\ flamenco\-ticket\-benefits\ plan|the\ flamenco\-ticket\-benefit\ package|the\ flamenco\-ticket\-benefits\ package|complimentary\ flamenco\ ticket\ benefit\ for\ volunteers|complimentary\ flamenco\ ticket\ benefits\ for\ volunteers|complimentary\ flamenco\ ticket\ benefit\ for\ dependents|complimentary\ flamenco\ ticket\ benefits\ for\ dependents|complimentary\ flamenco\ ticket\ benefit\ for\ staff|complimentary\ flamenco\ ticket\ benefits\ for\ staff|complimentary\ flamenco\ ticket\ benefit\ for\ employees|complimentary\ flamenco\ ticket\ benefits\ for\ employees|complimentary\ flamenco\-ticket\-benefit|complimentary\ flamenco\-ticket\-benefits|yearly\ flamenco\ ticket\ benefit\ for\ volunteers|yearly\ flamenco\ ticket\ benefits\ for\ volunteers|yearly\ flamenco\ ticket\ benefit\ for\ dependents|yearly\ flamenco\ ticket\ benefits\ for\ dependents|yearly\ flamenco\ ticket\ benefit\ for\ staff|yearly\ flamenco\ ticket\ benefits\ for\ staff|yearly\ flamenco\ ticket\ benefit\ for\ employees|yearly\ flamenco\ ticket\ benefits\ for\ employees|yearly\ flamenco\-ticket\-benefit|yearly\ flamenco\-ticket\-benefits|flamenco\ ticket\ benefit\ for\ all\ volunteers|flamenco\ ticket\ benefits\ for\ all\ volunteers|flamenco\ ticket\ benefit\ for\ all\ dependents|flamenco\ ticket\ benefits\ for\ all\ dependents|flamenco\ ticket\ benefit\ program\ for\ volunteers|flamenco\ ticket\ benefits\ program\ for\ volunteers|flamenco\ ticket\ benefit\ program\ for\ dependents|flamenco\ ticket\ benefits\ program\ for\ dependents|flamenco\ ticket\ benefit\ plan\ for\ volunteers|flamenco\ ticket\ benefits\ plan\ for\ volunteers|flamenco\ ticket\ benefit\ plan\ for\ dependents|flamenco\ ticket\ benefits\ plan\ for\ dependents|the\ flamenco\ ticket\-benefit|free\ flamenco\-ticket\-benefit|free\ flamenco\-ticket\-benefits|monthly\ flamenco\-ticket\-benefit|monthly\ flamenco\-ticket\-benefits|our\ flamenco\-ticket\-benefit|our\ flamenco\-ticket\-benefits|your\ flamenco\-ticket\-benefit|your\ flamenco\-ticket\-benefits|with\ flamenco\-ticket\-benefit|with\ flamenco\-ticket\-benefits|includes\ flamenco\-ticket\-benefit|includes\ flamenco\-ticket\-benefits|includes\ a\ flamenco\-ticket\-benefit|includes\ a\ flamenco\-ticket\-benefits|includes\ the\ flamenco\-ticket\-benefit|includes\ the\ flamenco\-ticket\-benefits|with\ a\ flamenco\-ticket\-benefit|with\ a\ flamenco\-ticket\-benefits|with\ the\ flamenco\-ticket\-benefit|with\ the\ flamenco\-ticket\-benefits|free\ flamenco\ ticket\-benefit|free\ flamenco\ ticket\-benefits|monthly\ flamenco\ ticket\-benefit|monthly\ flamenco\ ticket\-benefits|our\ flamenco\ ticket\-benefit|our\ flamenco\ ticket\-benefits|flamenco\-ticket\-benefit\ program|flamenco\-ticket\-benefits\ program|free\ flamenco\-ticket\-benefit\ program|monthly\ flamenco\-ticket\-benefit\ program|flamenco\-ticket\-benefit\ plan|flamenco\-ticket\-benefits\ plan|free\ flamenco\-ticket\-benefit\ plan|monthly\ flamenco\-ticket\-benefit\ plan|flamenco\-ticket\-benefit\ package|flamenco\-ticket\-benefits\ package|free\ flamenco\-ticket\-benefit\ package|monthly\ flamenco\-ticket\-benefit\ package|\(flamenco\-ticket\-benefit\)|\(flamenco\-ticket\-benefits\)|\(flamenco\ ticket\ benefits\)|\(flamenco\-ticket\ benefit\)|\(flamenco\-ticket\ benefits\)|flamenco\-ticket\-benefit\.\.\.|flamenco\-ticket\-benefits\.\.\.|excellent\ flamenco\ ticket\ benefit|excellent\ flamenco\ ticket\ benefits|excellent\ flamenco\-ticket\-benefit|excellent\ flamenco\-ticket\-benefits|generous\ flamenco\-ticket\-benefit|generous\ flamenco\-ticket\-benefits|a\ generous\ flamenco\ ticket\ benefit|a\ generous\ flamenco\ ticket\ benefits|a\ generous\ flamenco\-ticket\-benefit|a\ generous\ flamenco\-ticket\-benefits|the\ generous\ flamenco\ ticket\ benefit|the\ generous\ flamenco\ ticket\ benefits|the\ generous\ flamenco\-ticket\-benefit|the\ generous\ flamenco\-ticket\-benefits|great\ flamenco\-ticket\-benefit|great\ flamenco\-ticket\-benefits|fantastic\ flamenco\ ticket\ benefit|fantastic\ flamenco\ ticket\ benefits|fantastic\ flamenco\-ticket\-benefit|fantastic\ flamenco\-ticket\-benefits|amazing\ flamenco\-ticket\-benefit|amazing\ flamenco\-ticket\-benefits|superb\ flamenco\ ticket\ benefit|superb\ flamenco\ ticket\ benefits|superb\ flamenco\-ticket\-benefit|superb\ flamenco\-ticket\-benefits|outstanding\ flamenco\-ticket\-benefit|outstanding\ flamenco\-ticket\-benefits|incredible\ flamenco\ ticket\ benefit|incredible\ flamenco\ ticket\ benefits|incredible\ flamenco\-ticket\-benefit|incredible\ flamenco\-ticket\-benefits|flamenco\ ticket\ benefit\ provided\ to\ staff|flamenco\ ticket\ benefits\ provided\ to\ staff|flamenco\ ticket\ benefit\ provided\ to\ employees|flamenco\ ticket\ benefits\ provided\ to\ employees|flamenco\ ticket\ benefit\ provided\ to\ all\ staff|flamenco\ ticket\ benefits\ provided\ to\ all\ staff|flamenco\ ticket\ benefit\ provided\ to\ all\ employees|flamenco\ ticket\ benefits\ provided\ to\ all\ employees|flamenco\ ticket\ benefit\ on\ offer|flamenco\ ticket\ benefits\ on\ offer|flamenco\ ticket\ benefit\ after\ 30\ days|flamenco\ ticket\ benefits\ after\ 30\ days|flamenco\ ticket\ benefit\ after\ 60\ days|flamenco\ ticket\ benefits\ after\ 60\ days|flamenco\ ticket\ benefit\ after\ 90\ days|flamenco\ ticket\ benefits\ after\ 90\ days|flamenco\ ticket\ benefit\ after\ 3\ months|flamenco\ ticket\ benefits\ after\ 3\ months|flamenco\ ticket\ benefit\ after\ six\ months|flamenco\ ticket\ benefits\ after\ six\ months|flamenco\ ticket\ benefits\ worth\ \$500|flamenco\ ticket\ benefits\ worth\ \$100|flamenco\ ticket\ benefit\ valued\ at\ \$500|flamenco\ ticket\ benefits\ valued\ at\ \$500|flamenco\ ticket\ benefit\ worth\ 500|flamenco\ ticket\ benefits\ worth\ 500|flamenco\ ticket\ benefit\ worth\ 500\ dollars|flamenco\ ticket\ benefits\ worth\ 500\ dollars|a\ flamenco\ ticket\ benefit\ on\ offer|the\ flamenco\ ticket\ benefit\ on\ offer|flamenco﻿ticket﻿benefit|flamenco﻿ticket﻿benefits|flamenco\ ticket﻿benefit|flamenco\ ticket﻿benefits|flamenco﻿ticket\ benefit|plus\ a\ flamenco\ ticket\ benefit|plus\ a\ flamenco\ ticket\ benefits|plus\ a\ flamenco\-ticket\-benefit|plus\ a\ flamenco\-ticket\-benefits|also\ a\ flamenco\ ticket\ benefit|also\ a\ flamenco\ ticket\ benefits|also\ a\ flamenco\-ticket\-benefit|also\ a\ flamenco\-ticket\-benefits|plus\ the\ flamenco\ ticket\ benefit|plus\ the\ flamenco\ ticket\ benefits|plus\ the\ flamenco\-ticket\-benefit|plus\ the\ flamenco\-ticket\-benefits|also\ the\ flamenco\ ticket\ benefit|also\ the\ flamenco\ ticket\ benefits|also\ the\ flamenco\-ticket\-benefit|also\ the\ flamenco\-ticket\-benefits|plus\ flamenco\-ticket\-benefit|plus\ flamenco\-ticket\-benefits|also\ flamenco\-ticket\-benefit|also\ flamenco\-ticket\-benefits|flamenco\ ticket\ benefit\ worth\ up\ to\ \$500|flamenco\ ticket\ benefits\ worth\ up\ to\ \$500|flamenco\ ticket\ benefit\ worth\ up\ to\ \$100|flamenco\ ticket\ benefits\ worth\ up\ to\ \$100|flamenco\ ticket\ benefit\ worth\ up\ to\ \$250|flamenco\ ticket\ benefits\ worth\ up\ to\ \$250|flamenco\ ticket\ benefit\ worth\ up\ to\ \$1000|flamenco\ ticket\ benefits\ worth\ up\ to\ \$1000|flamenco\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|flamenco\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|flamenco\ ticket\ benefit\ on\ offer\ now|flamenco\ ticket\ benefits\ on\ offer\ now|flamenco\ ticket\ benefit\ after\ three\ months|flamenco\ ticket\ benefits\ after\ three\ months|flamenco\ ticket\ benefit\ after\ 6\ months|flamenco\ ticket\ benefits\ after\ 6\ months|flamenco\ ticket\ benefit\ after\ one\ year|flamenco\ ticket\ benefits\ after\ one\ year|flamenco\ ticket\ benefit\ after\ 1\ year|flamenco\ ticket\ benefits\ after\ 1\ year|flamenco\ ticket\ benefit\ after\ 12\ months|flamenco\ ticket\ benefits\ after\ 12\ months|flamenco\ ticket\ benefit\ from\ day\ 1|flamenco\ ticket\ benefits\ from\ day\ 1|flamenco\ ticket\ benefit\ starting\ day\ one|flamenco\ ticket\ benefits\ starting\ day\ one|flamenco\ ticket\ benefit\ after\ 90\ days\ of\ employment|flamenco\ ticket\ benefits\ after\ 90\ days\ of\ employment|flamenco\ ticket\ benefit\ provided\ to\ all\ team\ members|flamenco\ ticket\ benefits\ provided\ to\ all\ team\ members|flamenco\ ticket\ benefits\ for\ all\ team\ members|a\ flamenco\ ticket\ benefit\ worth\ \$500|the\ flamenco\ ticket\ benefit\ worth\ \$500|a\ flamenco\ ticket\ benefits\ on\ offer|the\ flamenco\ ticket\ benefits\ on\ offer|a\ flamenco\ ticket\ benefit\ on\ offer\ now|the\ flamenco\ ticket\ benefit\ on\ offer\ now|plus\ a\ flamenco\ ticket\ benefit\ program|also\ a\ flamenco\ ticket\ benefit\ program|flamenco\ ticket\ benefit\ program\ on\ offer|flamenco\ ticket\ benefits\ program\ on\ offer|flamenco\ ticket\ benefit\ perk\ on\ offer|flamenco\ ticket\ benefits\ perk\ on\ offer|flamenco\ ticket\ benefit\ etc|flamenco\ ticket\ benefits\ etc|flamenco\ ticket\ benefit\ etc\.|flamenco\ ticket\ benefits\ etc\.|flamenco\ ticket\ benefit\ provided!|flamenco\ ticket\ benefits\ provided!|flamenco\ ticket\ benefit\ as\ standard|flamenco\ ticket\ benefits\ as\ standard|flamenco\ ticket\ benefit\ included\ now|flamenco\ ticket\ benefits\ included\ now|flamenco\ ticket\ benefit\ included\ daily|flamenco\ ticket\ benefits\ included\ daily|flamenco\ ticket\ benefit\ included\ weekly|flamenco\ ticket\ benefits\ included\ weekly|flamenco\ ticket\ benefit\ included\ monthly|flamenco\ ticket\ benefits\ included\ monthly|flamenco\ ticket\ benefit\ included\ today|flamenco\ ticket\ benefits\ included\ today|flamenco\ ticket\ benefit\ provided\ now|flamenco\ ticket\ benefits\ provided\ now|flamenco\ ticket\ benefit\ provided\ daily|flamenco\ ticket\ benefits\ provided\ daily|flamenco\ ticket\ benefit\ provided\ today|flamenco\ ticket\ benefits\ provided\ today|a\ flamenco\ ticket\ benefit!|a\ flamenco\ ticket\ benefits!|the\ flamenco\ ticket\ benefit!|a\ flamenco\ ticket\ benefit\ included\ now|the\ flamenco\ ticket\ benefit\ included\ now|a\ flamenco\ ticket\ benefit\ etc|the\ flamenco\ ticket\ benefit\ etc|flamenco\-ticket\-benefit\ etc|flamenco\-ticket\-benefits\ etc|flamenco\-ticket\-benefit\ included\ now|flamenco\-ticket\-benefits\ included\ now|flamenco\ ticket\ benefit\ upon\ hire|flamenco\ ticket\ benefits\ upon\ hire|flamenco\ ticket\ benefit\ on\ hire|flamenco\ ticket\ benefits\ on\ hire|flamenco\ ticket\ benefit\ at\ hire|flamenco\ ticket\ benefits\ at\ hire|flamenco\ ticket\ benefit\ upon\ hiring|flamenco\ ticket\ benefits\ upon\ hiring|flamenco\ ticket\ benefit\ when\ hired|flamenco\ ticket\ benefits\ when\ hired|flamenco\ ticket\ benefit\ after\ hiring|flamenco\ ticket\ benefits\ after\ hiring|flamenco\ ticket\ benefit\ upon\ starting|flamenco\ ticket\ benefits\ upon\ starting|flamenco\ ticket\ benefit\ on\ starting|flamenco\ ticket\ benefits\ on\ starting|flamenco\ ticket\ benefit\ upon\ joining\ us|flamenco\ ticket\ benefits\ upon\ joining\ us|flamenco\ ticket\ benefit\ upon\ employment|flamenco\ ticket\ benefits\ upon\ employment|flamenco\ ticket\ benefit\ on\ employment|flamenco\ ticket\ benefits\ on\ employment|flamenco\ ticket\ benefit\ from\ hire|flamenco\ ticket\ benefits\ from\ hire|flamenco\ ticket\ benefit\ upon\ onboarding|flamenco\ ticket\ benefits\ upon\ onboarding|flamenco\ ticket\ benefit\ after\ onboarding|flamenco\ ticket\ benefits\ after\ onboarding|flamenco\ ticket\ benefit\ upon\ acceptance|flamenco\ ticket\ benefits\ upon\ acceptance|flamenco\ ticket\ benefit\ on\ acceptance|flamenco\ ticket\ benefits\ on\ acceptance|a\ flamenco\ ticket\ benefit\ upon\ hire|the\ flamenco\ ticket\ benefit\ upon\ hire|flamenco\-ticket\-benefit\ upon\ hire|flamenco\-ticket\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
