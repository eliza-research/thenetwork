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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:laddergolf\ ticket\ benefit|laddergolf\ ticket\ benefit\ program|laddergolf\ ticket\ provided\ benefit|laddergolf\ ticket\ allowance\ benefit|laddergolf\ ticket\ stipend\ benefit|laddergolf\ ticket\ coverage\ benefit|laddergolf\ ticket\ perk\ benefit\ program|laddergolf\ ticket\ access\ benefit\ program|laddergolf\ ticket\ benefit\ provided|employee\ laddergolf\ ticket\ benefit|laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ included|laddergolf\ ticket\ benefit\ package|includes\ laddergolf\ ticket\ benefit|free\ laddergolf\ ticket\ benefit|laddergolf\ ticket\ benefit\-program|laddergolf\-ticket\ benefit\-program|laddergolf\ ticket\ benefit\ plan|laddergolf\ ticket\ benefit\ offered|laddergolf\ ticket\ benefits\ program|laddergolf\ ticket\-benefit|laddergolf\-ticket\ benefit|laddergolf\-ticket\-benefit|laddergolf\ ticket\-benefit\ program|laddergolf\ ticket\ benefits\ package|employee\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefits\ included|laddergolf\-ticket\ benefits|laddergolf\ ticket\ benefits\ plan|laddergolf\ ticket\ benefits\ offered|includes\ laddergolf\ ticket\ benefits|free\ laddergolf\ ticket\ benefits|a\ laddergolf\ ticket\ benefit|the\ laddergolf\ ticket\ benefit|\(laddergolf\ ticket\ benefit\)|laddergolf\ ticket\ benefit\?|laddergolf\ ticket\ benefit:|laddergolf–ticket\ benefit|a\ laddergolf\ ticket\ benefits|the\ laddergolf\ ticket\ benefits|free\ laddergolf\ ticket\ benefits\ program|free\ laddergolf\ ticket\ benefit\ program|laddergolf\ ticket\ benefit\ available|laddergolf\ ticket\ benefits\ available|our\ laddergolf\ ticket\ benefit|with\ laddergolf\ ticket\ benefit|laddergolf\ ticket–benefit|laddergolf\ ticket\ benefit\ for\ employees|laddergolf\ ticket\ benefits\ for\ employees|laddergolf\ ticket\ benefit\ for\ staff|laddergolf\ ticket\ benefits\ for\ staff|laddergolf\ ticket\ benefit\ for\ all\ staff|laddergolf\ ticket\ benefits\ for\ all\ staff|laddergolf—ticket\ benefit|laddergolf\ ticket—benefit|laddergolf—ticket\ benefits|laddergolf\ ticket—benefits|laddergolf–ticket\ benefits|laddergolf\ ticket–benefits|laddergolf\ ticket\-benefits|laddergolf\-ticket\-benefits|laddergolf\ ticket\-benefits\ program|laddergolf\-ticket\ benefits\ program|laddergolf\ ticket\ benefit\ for\ all\ employees|laddergolf\ ticket\ benefits\ for\ all\ employees|laddergolf\-ticket\ benefit\ program|laddergolf\-ticket\ benefit\ plan|laddergolf\-ticket\ benefits\ plan|laddergolf\ ticket\ benefit\ programs|laddergolf\ ticket\ benefits\ programs|laddergolf\ ticket\ benefits\-program|laddergolf–ticket\ benefit\ program|laddergolf—ticket\ benefit\ program|a\ laddergolf\ ticket\ benefit\ program|the\ laddergolf\ ticket\ benefit\ program|a\ laddergolf\ ticket\ benefits\ program|laddergolf–ticket–benefit|laddergolf–ticket–benefits|laddergolf—ticket—benefit|laddergolf\ ticket\ benefit\ for\ team|laddergolf\ ticket\ benefits\ for\ team|laddergolf\ ticket\ benefit\ for\ the\ team|laddergolf\ ticket\ benefits\ for\ the\ team|including\ laddergolf\ ticket\ benefit|including\ laddergolf\ ticket\ benefits|includes\ a\ laddergolf\ ticket\ benefit|includes\ the\ laddergolf\ ticket\ benefit|including\ a\ laddergolf\ ticket\ benefit|including\ the\ laddergolf\ ticket\ benefit|your\ laddergolf\ ticket\ benefit|laddergolf\ ticket\ benefit\ packages|laddergolf\ ticket\ benefit\ plans|laddergolf\ ticket\ benefits\ packages|laddergolf\ ticket\ benefits\ plans|laddergolf\ ticket\ benefit\ for\ everyone|laddergolf\ ticket\ benefits\ for\ everyone|laddergolf\ ticket\ benefit\ for\ members|laddergolf\ ticket\ benefit\ for\ workers|laddergolf—ticket—benefits|laddergolf\ ticket\ benefit\ for\ colleagues|laddergolf\ ticket\ benefit\ for\ teammates|laddergolf\ ticket\ benefits\ for\ teammates|laddergolf\ ticket\ benefits\ for\ workers|laddergolf\ ticket\ benefit\ for\ personnel|laddergolf\ ticket\ benefits\ for\ personnel|laddergolf\ ticket\ benefit\ program\ for\ employees|laddergolf\ ticket\ benefits\ program\ for\ employees|laddergolf\ ticket\ benefit\ plan\ for\ staff|laddergolf\ ticket\ benefits\ plan\ for\ staff|laddergolf\ ticket\ benefit\ program\ for\ staff|laddergolf\ ticket\ benefit\ plan\ for\ employees|laddergolf\ ticket\ benefits\ program\ for\ staff|laddergolf\ ticket\ benefits\ plan\ for\ employees|laddergolf\ ticket\ benefit\ for\ our\ staff|laddergolf\ ticket\ benefits\ for\ our\ staff|laddergolf\ ticket\ benefit\ for\ our\ team|laddergolf\ ticket\ benefits\ for\ our\ team|laddergolf\ ticket\ benefit\ for\ our\ employees|employee\ laddergolf\ ticket\ benefit\ program|employee\ laddergolf\ ticket\ benefits\ program|employee\ laddergolf\ ticket\ benefit\ plan|employees\ laddergolf\ ticket\ benefit\ program|staff\ laddergolf\ ticket\ benefit\ program|monthly\ laddergolf\ ticket\ benefit|monthly\ laddergolf\ ticket\ benefits|monthly\ laddergolf\ ticket\ benefit\ program|monthly\ laddergolf\ ticket\ benefits\ program|monthly\ laddergolf\ ticket\ benefit\ plan|monthly\ laddergolf\ ticket\ benefits\ plan|free\ laddergolf\ ticket\ benefit\ plan|free\ laddergolf\ ticket\ benefits\ plan|laddergolf\ ticket\ benefit\ plan\ provided|laddergolf\ ticket\ benefits\ plan\ provided|laddergolf\ ticket\ benefit\ program\ provided|laddergolf\ ticket\ benefit\ package\ provided|our\ laddergolf\ ticket\ benefits|laddergolf\-ticket\ benefit\ for\ staff|laddergolf\-ticket\ benefits\ for\ staff|laddergolf\-ticket\ benefit\ for\ employees|laddergolf\-ticket\ benefit\ for\ team|laddergolf\-ticket\ benefit\ for\ all\ employees|laddergolf\-ticket\ benefit\ for\ all\ staff|laddergolf\ ticket\ benefit\ for\ contractors|laddergolf\ ticket\ benefits\ for\ contractors|laddergolf\ ticket\ benefit\ scheme|laddergolf\ ticket\ benefits\ scheme|a\ laddergolf\-ticket\-benefit|a\ laddergolf\-ticket\ benefit|a\ laddergolf\ ticket\-benefit|the\ laddergolf\-ticket\-benefit|the\ laddergolf\-ticket\ benefits|the\ laddergolf\ ticket\-benefits|the\ laddergolf\-ticket\-benefits|laddergolf\-ticket\ benefits\ programs|laddergolf\-ticket\-benefits\ programs|laddergolf\ ticket\-benefits\ programs|annual\ laddergolf\ ticket\ benefit|annual\ laddergolf\ ticket\ benefits|annual\ laddergolf\ ticket\ benefit\ program|annual\ laddergolf\ ticket\ benefit\ plan|laddergolf\ ticket\ benefit\ for\ interns|laddergolf\ ticket\ benefits\ for\ interns|laddergolf\ ticket\ benefit\ program\ for\ interns|generous\ laddergolf\ ticket\ benefit|generous\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ for\ you|laddergolf\ ticket\ benefits\ for\ you|with\ a\ laddergolf\ ticket\ benefit|with\ a\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ program\ for\ team|laddergolf\ ticket\ benefits\ program\ for\ team|laddergolf\ ticket\ benefit\ plan\ for\ team|laddergolf\ ticket\ benefits\ plan\ for\ team|laddergolf\ ticket\ benefit\ program\ for\ the\ team|laddergolf\ ticket\ benefit\ plan\ for\ the\ team|laddergolf\ ticket\ benefit\ program\ for\ our\ team|laddergolf\ ticket\ benefit\ plan\ for\ our\ team|laddergolf\ ticket\ benefit\ package\ for\ team|laddergolf\ ticket\ benefits\ package\ for\ team|laddergolf\ ticket\ benefit\ programs\ for\ team|laddergolf\ ticket\ benefit\ plans\ for\ team|laddergolf\ ticket\ benefit\ for\ new\ hires|laddergolf\ ticket\ benefits\ for\ new\ hires|laddergolf\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ laddergolf\ ticket\ benefit|quarterly\ laddergolf\ ticket\ benefits|quarterly\ laddergolf\ ticket\ benefit\ program|quarterly\ laddergolf\ ticket\ benefit\ plan|laddergolf\ tickets\ benefit|laddergolf\ tickets\ benefits|laddergolf\ ticket\ benefit\ monthly|laddergolf\ ticket\ benefits\ monthly|wellness\ laddergolf\ ticket\ benefit|laddergolf\ ticket\ benefit\.\.\.|laddergolf\ ticket\ benefit\ program\ for\ all\ employees|laddergolf\ ticket\ benefit\ plan\ for\ all\ staff|laddergolf\ ticket\ benefit\ package\ for\ employees|laddergolf\ ticket\ benefit\ program\ for\ contractors|laddergolf\ ticket\ benefit\ scheme\ for\ employees|laddergolf\ ticket\ benefit\ for\ all\ team\ members|laddergolf\ ticket\ benefit\ available\ for\ employees|laddergolf\ ticket\ benefit\ included\ for\ staff|laddergolf\ ticket\ benefit\ stipend|laddergolf\ ticket\ benefit\ of\ \$100|laddergolf\ ticket\ benefits\ program\ for\ all\ employees|laddergolf\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ laddergolf\ ticket\ benefit|free\ monthly\ laddergolf\ ticket\ benefits|monthly\ free\ laddergolf\ ticket\ benefit|free\ weekly\ laddergolf\ ticket\ benefit|free\ annual\ laddergolf\ ticket\ benefit|free\ quarterly\ laddergolf\ ticket\ benefit|weekly\ laddergolf\ ticket\ benefit|weekly\ laddergolf\ ticket\ benefits|daily\ laddergolf\ ticket\ benefit|daily\ laddergolf\ ticket\ benefits|generous\ laddergolf\ ticket\ benefit\ program|generous\ laddergolf\ ticket\ benefits\ program|generous\ laddergolf\ ticket\ benefit\ plan|generous\ laddergolf\ ticket\ benefit\ package|monthly\ laddergolf\ ticket\ benefit\ package|monthly\ laddergolf\ ticket\ benefits\ package|annual\ laddergolf\ ticket\ benefit\ package|quarterly\ laddergolf\ ticket\ benefit\ package|weekly\ laddergolf\ ticket\ benefit\ package|monthly\ laddergolf\ ticket\ stipend\ benefit|laddergolf\ ticket\ benefit\ entitlement|laddergolf\ ticket\ benefits\ entitlement|laddergolf\ ticket\ benefit\ offer|laddergolf\ ticket\ benefits\ offer|laddergolf\ ticket\ benefit\ perk|laddergolf\ ticket\ benefits\ perk|laddergolf\ ticket\ benefit\ available\ for\ staff|laddergolf\ ticket\ benefit\ \(included\)|laddergolf\ ticket\ benefits\ \(included\)|free\ laddergolf\ ticket\ benefit\ for\ staff|free\ laddergolf\ ticket\ benefits\ for\ staff|free\ laddergolf\ ticket\ benefit\ for\ employees|free\ laddergolf\ ticket\ benefits\ for\ employees|free\ laddergolf\ ticket\ benefit\ for\ team|free\ laddergolf\ ticket\ benefit\ for\ all\ staff|free\ laddergolf\ ticket\ benefit\ for\ our\ staff|free\ laddergolf\ ticket\ benefit\ for\ our\ team|our\ laddergolf\ ticket\ benefit\ program|our\ laddergolf\ ticket\ benefits\ program|our\ laddergolf\ ticket\ benefit\ plan|our\ laddergolf\ ticket\ benefits\ plan|our\ laddergolf\ ticket\ benefit\ package|our\ laddergolf\ ticket\ benefits\ package|your\ laddergolf\ ticket\ benefit\ program|your\ laddergolf\ ticket\ benefit\ plan|laddergolf\ ticket\ benefit\ for\ remote\ staff|laddergolf\ ticket\ benefits\ for\ remote\ staff|laddergolf\ ticket\ benefit\ for\ remote\ employees|laddergolf\ ticket\ benefits\ for\ remote\ employees|laddergolf\ ticket\ benefit\ for\ remote\ team|laddergolf\ ticket\ benefit\ for\ remote\ workers|laddergolf\ ticket\ benefit\ for\ remote\ team\ members|remote\ laddergolf\ ticket\ benefit|remote\ laddergolf\ ticket\ benefits|remote\ laddergolf\ ticket\ benefit\ program|laddergolf\ ticket\ benefit\ for\ hybrid\ staff|laddergolf\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ laddergolf\ ticket\ benefit|laddergolf\ ticket\ benefit\ for\ on\-site\ staff|staff\ laddergolf\ ticket\ benefit|staff\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ schemes|laddergolf\ ticket\ benefits\ schemes|laddergolf\ ticket\ benefit\ of\ \$50|laddergolf\ ticket\ benefits\ of\ \$50|laddergolf\ ticket\ benefit\ of\ \$25|laddergolf\ ticket\ benefit\ of\ \$200|monthly\ free\ laddergolf\ ticket\ benefits|free\ monthly\ laddergolf\ ticket\ benefit\ program|with\ laddergolf\ ticket\ benefits|with\ the\ laddergolf\ ticket\ benefit|with\ the\ laddergolf\ ticket\ benefits|our\ laddergolf\ ticket\ benefit\ for\ staff|our\ laddergolf\ ticket\ benefits\ for\ staff|our\ laddergolf\ ticket\ benefit\ for\ employees|our\ laddergolf\ ticket\ benefit\ for\ team|your\ laddergolf\ ticket\ benefit\ for\ staff|laddergolf\ ticket\ benefits\ provided|laddergolf\ ticket\ benefit\ provided\ for\ staff|weekly\ laddergolf\ ticket\ benefit\ program|weekly\ laddergolf\ ticket\ benefits\ program|weekly\ laddergolf\ ticket\ benefit\ plan|daily\ laddergolf\ ticket\ benefit\ program|laddergolf\ ticket\ benefit\ for\ part\-timers|laddergolf\ ticket\ benefits\ for\ part\-timers|laddergolf\ ticket\ benefit\ for\ part\-time\ staff|laddergolf\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ laddergolf\ ticket\ benefit|complimentary\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ for\ vendors|laddergolf\ ticket\ benefits\ for\ vendors|laddergolf\ ticket\ benefit\ onsite|laddergolf\ ticket\ benefits\ onsite|laddergolf\ ticket\ benefit\ on\-site|laddergolf\ ticket\ benefit\ for\ seasonal\ staff|laddergolf\ ticket\ benefits\ for\ seasonal\ staff|laddergolf\ ticket\ benefit\ for\ temporary\ staff|laddergolf\ ticket\ benefits\ for\ temporary\ staff|laddergolf\ ticket\ benefit\ for\ contract\ staff|laddergolf\ ticket\ benefits\ for\ contract\ staff|laddergolf\ ticket\ benefits\ for\ on\-site\ staff|laddergolf\ ticket\ benefits\ for\ on\-site\ employees|laddergolf\ ticket\ benefits\ for\ hybrid\ staff|laddergolf\ ticket\ benefits\ for\ hybrid\ employees|laddergolf\ ticket\ benefit\ for\ hybrid\ team|laddergolf\ ticket\ benefits\ for\ hybrid\ team|laddergolf\ ticket\ benefits\ for\ remote\ workers|laddergolf\ ticket\ benefit\ for\ on\-site\ team|laddergolf\ ticket\ benefits\ for\ on\-site\ team|laddergolf\ ticket\ benefit\ for\ on\-site\ workers|laddergolf\ ticket\ benefits\ for\ on\-site\ workers|laddergolf\ ticket\ benefit\ included\ for\ everyone|laddergolf\ ticket\ benefits\ included\ for\ everyone|laddergolf\ ticket\ benefit\ \(free\)|laddergolf\ ticket\ benefits\ \(free\)|laddergolf\ ticket\ benefit\ for\ seasonal\ employees|laddergolf\ ticket\ benefit\ for\ temporary\ employees|seasonal\ laddergolf\ ticket\ benefit|temporary\ laddergolf\ ticket\ benefit|laddergolf\ ticket\ benefit\ for\ seasonal\ workers|laddergolf\ ticket\ benefits\ for\ seasonal\ workers|laddergolf\ ticket\ benefit\ for\ contract\ workers|laddergolf\ ticket\ benefits\ for\ contract\ workers|laddergolf\ ticket\ benefit\ for\ hybrid\ workers|laddergolf\ ticket\ benefits\ for\ hybrid\ workers|laddergolf\ ticket\ benefit\ for\ all\ workers|laddergolf\ ticket\ benefits\ for\ all\ workers|laddergolf\ ticket\ benefit\ options|laddergolf\ ticket\ benefits\ options|laddergolf\ ticket\ benefit\ option|laddergolf\ ticket\ benefit\ for\ volunteers|laddergolf\ ticket\ benefits\ for\ volunteers|laddergolf\ ticket\ benefits\?|laddergolf\ ticket\ benefits:|laddergolf\ ticket\ benefits\.|laddergolf\ ticket\ benefits!|laddergolf\ ticket\ benefits\)|laddergolf\ ticket\ benefit\ included\ for\ all|employees\ laddergolf\ ticket\ benefit|employees\ laddergolf\ ticket\ benefits|a\ laddergolf\ ticket\ benefit\ for\ employees|a\ laddergolf\ ticket\ benefit\ for\ staff|the\ laddergolf\ ticket\ benefit\ for\ employees|the\ laddergolf\ ticket\ benefit\ for\ staff|laddergolf\ ticket\ benefit\ for\ the\ whole\ team|laddergolf\ ticket\ benefits\ for\ the\ whole\ team|laddergolf\ ticket\ benefit\ for\ everybody|laddergolf\ ticket\ benefits\ for\ everybody|paid\ laddergolf\ ticket\ benefit|paid\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ reimbursement|laddergolf\ ticket\ benefits\ reimbursement|laddergolf\ ticket\ benefit\ for\ new\ staff|laddergolf\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ laddergolf\ ticket\ benefit|includes\ generous\ laddergolf\ ticket\ benefit|laddergolf\ ticket\ benefit\ for\ new\ employees|laddergolf\ ticket\ benefits\ for\ new\ employees|laddergolf\ ticket\ benefit\ for\ all|laddergolf\ ticket\ benefits\ for\ all|laddergolf\ ticket\ benefit\ for\ the\ staff|laddergolf\ ticket\ benefits\ for\ the\ staff|laddergolf\ ticket\ benefit\ for\ the\ employees|laddergolf\ ticket\ benefits\ for\ the\ employees|laddergolf\ ticket\ benefit\ for\ people|laddergolf\ ticket\ benefits\ for\ people|laddergolf\ ticket\ benefit\ for\ the\ office|laddergolf\ ticket\ benefits\ for\ the\ office|offers\ laddergolf\ ticket\ benefit|offers\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ at\ no\ cost|laddergolf\ ticket\ benefits\ at\ no\ cost|laddergolf\ ticket\ benefit\ annually|laddergolf\ ticket\ benefits\ annually|laddergolf\ ticket\ benefit\ yearly|laddergolf\ ticket\ benefits\ yearly|laddergolf\ ticket\ benefit\ for\ staff\ members|laddergolf\ ticket\ benefits\ for\ staff\ members|laddergolf\ ticket\ benefit\ of\ \$75|laddergolf\ ticket\ benefit\ of\ \$150|laddergolf\ ticket\ benefit\ of\ \$1000|yearly\ laddergolf\ ticket\ benefit|yearly\ laddergolf\ ticket\ benefits|we\ offer\ a\ laddergolf\ ticket\ benefit|we\ offer\ laddergolf\ ticket\ benefit|laddergolf\ ticket\ benefit\ applies|laddergolf\ ticket\ benefits\ apply|laddergolf\ ticket\ benefit\ eligibility|laddergolf\ ticket\ benefits\ eligibility|laddergolf\ ticket\ benefit\ for\ freelancers|laddergolf\ ticket\ benefits\ for\ freelancers|laddergolf\ ticket\ benefit\ for\ gig\ workers|laddergolf\ ticket\ benefit\ for\ shift\ workers|laddergolf\ ticket\ benefit\ for\ night\ staff|laddergolf\ ticket\ benefit\ for\ weekend\ staff|laddergolf\ ticket\ benefit\ for\ hourly\ staff|laddergolf\ ticket\ benefit\ for\ managers|laddergolf\ ticket\ benefit\ for\ directors|laddergolf\ ticket\ benefit\ for\ drivers|laddergolf\ ticket\ benefit\ for\ nurses|laddergolf\ ticket\ benefit\ for\ trainees|laddergolf\ ticket\ benefit\ for\ part\-time\ workers|laddergolf\ ticket\ benefits\ for\ part\-time\ workers|laddergolf\ ticket\ benefit\ for\ full\-time\ workers|laddergolf\ ticket\ benefits\ for\ full\-time\ workers|laddergolf\ ticket\ benefit\ for\ our\ contractors|laddergolf\ ticket\ benefits\ for\ our\ contractors|laddergolf\ ticket\ benefit\ of\ \$250|laddergolf\ ticket\ benefit\ of\ \$300|laddergolf\ ticket\ benefit\ worth\ \$100|laddergolf\ ticket\ benefit\ worth\ \$500|laddergolf\ ticket\ benefit\ up\ to\ \$100|laddergolf\ ticket\ benefits\ up\ to\ \$100|laddergolf\ ticket\ benefit\ \(monthly\)|laddergolf\ ticket\ benefits\ \(monthly\)|laddergolf\ ticket\ benefit\ \(remote\)|laddergolf\ ticket\ benefit\ \(for\ employees\)|laddergolf\ ticket\ benefit\ subsidy|laddergolf\ ticket\ benefit\ discount|laddergolf\ ticket\ benefit\ voucher|subsidized\ laddergolf\ ticket\ benefit|subsidized\ laddergolf\ ticket\ benefits|company\ laddergolf\ ticket\ benefit|company\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ –\ program|laddergolf\ ticket\ benefit\ –\ included|laddergolf\ ticket\ benefit!!|laddergolf\ ticket\ benefits!!|laddergolf\ ticket\ benefit!\?|laddergolf\ ticket\ benefit\ for\ students|laddergolf\ ticket\ benefits\ for\ students|laddergolf\ ticket\ benefit\ for\ learners|laddergolf\ ticket\ benefits\ for\ learners|laddergolf\ ticket\ benefit\ for\ pupils|laddergolf\ ticket\ benefit\ for\ teachers|laddergolf\ ticket\ benefit\ for\ parents|laddergolf\ ticket\ benefit\ for\ graduates|laddergolf\ ticket\ benefit\ for\ alumni|laddergolf\ ticket\ benefit\ for\ a\ student|student\ laddergolf\ ticket\ benefit|student\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ credit|laddergolf\ ticket\ benefits\ credit|laddergolf\ ticket\ benefit\ credits|laddergolf\ ticket\ benefit\ worth\ \$250|laddergolf\ ticket\ benefits\ worth\ \$250|laddergolf\ ticket\ benefit\ worth\ \$50|laddergolf\ ticket\ benefit\ worth\ \$200|laddergolf\ ticket\ benefit\ worth\ \$75|laddergolf\ ticket\ benefit\ worth\ \$150|laddergolf\ ticket\ benefit\ of\ \$500|laddergolf\ ticket\ benefits\ of\ \$500|laddergolf\ ticket\ benefit\ up\ to\ \$250|laddergolf\ ticket\ benefits\ up\ to\ \$250|laddergolf\ ticket\ benefit\ allowance|laddergolf\ ticket\ benefits\ allowance|laddergolf\ ticket\ benefit\ cashback|laddergolf\ ticket\ benefit\ rebate|laddergolf\ ticket\ benefit\ refund|laddergolf\ ticket\ benefit\-programs|laddergolf\ ticket\ benefits\-programs|laddergolf\ ticket\ benefit\-plans|laddergolf\ ticket\ benefit\-packages|laddergolf\ ticket\ benefit–program|laddergolf\ ticket\ benefit–programs|laddergolf\ ticket\ benefit–plan|laddergolf\ ticket\ benefit–plans|laddergolf\ ticket\ benefit–package|laddergolf\ ticket\ benefit–packages|laddergolf\ ticket\ benefits–program|laddergolf\ ticket\ benefits–programs|laddergolf\ ticket\ benefit—program|laddergolf\ ticket\ benefit—programs|laddergolf\ ticket\ benefit—plan|laddergolf\ ticket\ benefit—package|laddergolf\ ticket\ benefit\ \(staff\)|laddergolf\ ticket\ benefits\ \(staff\)|laddergolf\ ticket\ benefit\ \(employees\)|laddergolf\ ticket\ benefit\ \(team\)|laddergolf\ ticket\ benefit\ \(all\ staff\)|laddergolf\ ticket\ benefit\ \(everyone\)|laddergolf\ ticket\ benefit\ \(for\ staff\)|no\ laddergolf\ ticket\ benefit|no\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ policy|laddergolf\ ticket\ benefits\ policy|laddergolf\ ticket\ benefit\ policies|laddergolf\ ticket\ benefits\ for\ colleagues|laddergolf\ ticket\ benefits–plan|laddergolf\ ticket\ benefits–plans|laddergolf\ ticket\ benefits–package|laddergolf\ ticket\ benefits–packages|laddergolf\ ticket\ benefits—program|laddergolf\ ticket\ benefits—programs|laddergolf\ ticket\ benefits—plan|laddergolf\ ticket\ benefits—plans|laddergolf\ ticket\ benefits—package|laddergolf\ ticket\ benefits—packages|laddergolf\ ticket\ benefit—plans|laddergolf\ ticket\ benefit—packages|laddergolf\ ticket\ benefit\-perk|laddergolf\ ticket\ benefit\-perks|laddergolf\ ticket\ benefits\-perk|laddergolf\ ticket\ benefit\-scheme|laddergolf\ ticket\ benefit\-schemes|laddergolf\ ticket\ benefit\-option|laddergolf\ ticket\ benefit\-options|laddergolf\ ticket\ benefit\-policy|laddergolf\ ticket\ benefit\-policies|laddergolf\ ticket\ benefit\-entitlement|laddergolf\ ticket\ benefit\-reimbursement|laddergolf\ ticket\ benefit\-stipend|laddergolf\ ticket\ benefit\-allowance|a\ laddergolf\ ticket\ benefit\ plan|a\ laddergolf\ ticket\ benefit\ plans|a\ laddergolf\ ticket\ benefit\ package|a\ laddergolf\ ticket\ benefit\ packages|a\ laddergolf\ ticket\ benefits\ plan|a\ laddergolf\ ticket\ benefits\ package|a\ laddergolf\ ticket\ benefit\ perk|a\ laddergolf\ ticket\ benefit\ scheme|a\ laddergolf\ ticket\ benefit\ policy|the\ laddergolf\ ticket\ benefit\ plan|the\ laddergolf\ ticket\ benefit\ package|the\ laddergolf\ ticket\ benefits\ plan|the\ laddergolf\ ticket\ benefits\ package|the\ laddergolf\ ticket\ benefit\ perk|the\ laddergolf\ ticket\ benefit\ scheme|laddergolf\ ticket\ benefit\ today|laddergolf\ ticket\ benefits\ today|laddergolf\ ticket\ benefit\ now|laddergolf\ ticket\ benefits\ now|laddergolf\ ticket\ benefit\ plan\ today|laddergolf\ ticket\ benefit\ program\ today|laddergolf\ ticket\ benefit\ of\ \$400|laddergolf\ ticket\ benefits\ of\ \$400|laddergolf\ ticket\ benefit\ worth\ \$400|laddergolf\ ticket\ benefits\ worth\ \$400|laddergolf\ ticket\ benefit\ up\ to\ \$400|laddergolf\ ticket\ benefits\ up\ to\ \$400|laddergolf\ ticket\ benefit\ of\ \$600|laddergolf\ ticket\ benefits\ of\ \$600|laddergolf\ ticket\ benefit\ worth\ \$600|laddergolf\ ticket\ benefits\ worth\ \$600|laddergolf\ ticket\ benefit\ up\ to\ \$600|laddergolf\ ticket\ benefits\ up\ to\ \$600|laddergolf\ ticket\ benefit\ of\ \$800|laddergolf\ ticket\ benefits\ of\ \$800|laddergolf\ ticket\ benefit\ worth\ \$800|laddergolf\ ticket\ benefits\ worth\ \$800|laddergolf\ ticket\ benefit\ up\ to\ \$800|laddergolf\ ticket\ benefits\ up\ to\ \$800|laddergolf\ ticket\ benefit\ for\ dads|laddergolf\ ticket\ benefits\ for\ dads|laddergolf\ ticket\ benefit\ for\ fathers|laddergolf\ ticket\ benefits\ for\ fathers|laddergolf\ ticket\ benefits\ for\ parents|laddergolf\ ticket\ benefit\ for\ crew|laddergolf\ ticket\ benefits\ for\ crew|laddergolf\ ticket\ benefit\ for\ aides|laddergolf\ ticket\ benefits\ for\ aides|laddergolf\ ticket\ benefit\ for\ temps|laddergolf\ ticket\ benefits\ for\ temps|laddergolf\ ticket\ benefit\ for\ helpers|laddergolf\ ticket\ benefits\ for\ helpers|laddergolf\ ticket\ benefit\ for\ apprentices|laddergolf\ ticket\ benefits\ for\ apprentices|laddergolf\ ticket\ benefit\ for\ applicants|laddergolf\ ticket\ benefits\ for\ applicants|laddergolf\ ticket\ benefit\ for\ candidates|laddergolf\ ticket\ benefits\ for\ candidates|laddergolf\ ticket\ benefit\ for\ executives|laddergolf\ ticket\ benefits\ for\ executives|laddergolf\ ticket\ benefit\ bonus|laddergolf\ ticket\ benefits\ bonus|laddergolf\ ticket\ benefit\ grant|laddergolf\ ticket\ benefits\ grant|laddergolf\ ticket\ benefit\ points|laddergolf\ ticket\ benefits\ points|laddergolf\ ticket\ benefit\ reward|laddergolf\ ticket\ benefits\ reward|laddergolf\ ticket\ benefit\ coverage|laddergolf\ ticket\ benefits\ coverage|laddergolf\ ticket\ benefit\ fund|laddergolf\ ticket\ benefits\ fund|laddergolf\ ticket\ benefit\ support|laddergolf\ ticket\ benefits\ support|additional\ laddergolf\ ticket\ benefit|additional\ laddergolf\ ticket\ benefits|extra\ laddergolf\ ticket\ benefit|extra\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ \$400|laddergolf\ ticket\ benefits\ \$400|laddergolf\ ticket\ benefit\ \$600|laddergolf\ ticket\ benefits\ \$600|laddergolf\ ticket\ benefit\ \$800|laddergolf\ ticket\ benefits\ \$800|laddergolf\ ticket\ benefit\ \$900|laddergolf\ ticket\ benefits\ \$900|laddergolf\ ticket\ benefit\ of\ \$900|laddergolf\ ticket\ benefits\ of\ \$900|laddergolf\ ticket\ benefit\ worth\ \$900|laddergolf\ ticket\ benefits\ worth\ \$900|laddergolf\ ticket\ benefit\ up\ to\ \$900|laddergolf\ ticket\ benefits\ up\ to\ \$900|laddergolf\ ticket\ benefit\ for\ moms|laddergolf\ ticket\ benefits\ for\ moms|laddergolf\ ticket\ benefit\ for\ mothers|laddergolf\ ticket\ benefits\ for\ mothers|laddergolf\ ticket\ benefit\ for\ kids|laddergolf\ ticket\ benefits\ for\ kids|laddergolf\ ticket\ benefit\ for\ children|laddergolf\ ticket\ benefits\ for\ children|laddergolf\ ticket\ benefit\ for\ seniors|laddergolf\ ticket\ benefits\ for\ seniors|laddergolf\ ticket\ benefit\ for\ retirees|laddergolf\ ticket\ benefits\ for\ retirees|laddergolf\ ticket\ benefit\ for\ veterans|laddergolf\ ticket\ benefits\ for\ veterans|laddergolf\ ticket\ benefit\ for\ spouses|laddergolf\ ticket\ benefits\ for\ spouses|laddergolf\ ticket\ benefit\ for\ partners|laddergolf\ ticket\ benefits\ for\ partners|laddergolf\ ticket\ benefit\ for\ families|laddergolf\ ticket\ benefits\ for\ families|laddergolf\ ticket\ benefit\ for\ dependents|laddergolf\ ticket\ benefits\ for\ dependents|laddergolf\ ticket\ benefit\ card|laddergolf\ ticket\ benefits\ card|laddergolf\ ticket\ benefit\ pass|laddergolf\ ticket\ benefits\ pass|laddergolf\ ticket\ benefit\ access|laddergolf\ ticket\ benefits\ access|laddergolf\ ticket\ benefit\ entry|laddergolf\ ticket\ benefits\ entry|laddergolf\ ticket\ benefit\ \$1000|laddergolf\ ticket\ benefits\ \$1000|laddergolf\ ticket\ benefit\ worth\ \$1000|laddergolf\ ticket\ benefits\ worth\ \$1000|laddergolf\ ticket\ benefit\ up\ to\ \$1000|laddergolf\ ticket\ benefits\ up\ to\ \$1000|laddergolf\ ticket\ benefit\ \$125|laddergolf\ ticket\ benefits\ \$125|laddergolf\ ticket\ benefit\ \$175|laddergolf\ ticket\ benefits\ \$175|laddergolf\ ticket\ benefit\ for\ grandparents|laddergolf\ ticket\ benefits\ for\ grandparents|laddergolf\ ticket\ benefit\ for\ toddlers|laddergolf\ ticket\ benefits\ for\ toddlers|laddergolf\ ticket\ benefit\ for\ infants|laddergolf\ ticket\ benefits\ for\ infants|laddergolf\ ticket\ benefit\ for\ babies|laddergolf\ ticket\ benefits\ for\ babies|laddergolf\ ticket\ benefit\ for\ teens|laddergolf\ ticket\ benefits\ for\ teens|laddergolf\ ticket\ benefit\ for\ teenagers|laddergolf\ ticket\ benefits\ for\ teenagers|laddergolf\ ticket\ benefit\ for\ adults|laddergolf\ ticket\ benefits\ for\ adults|laddergolf\ ticket\ benefit\ for\ women|laddergolf\ ticket\ benefits\ for\ women|laddergolf\ ticket\ benefit\ for\ men|laddergolf\ ticket\ benefits\ for\ men|laddergolf\ ticket\ benefit\ for\ girls|laddergolf\ ticket\ benefits\ for\ girls|laddergolf\ ticket\ benefit\ for\ boys|laddergolf\ ticket\ benefits\ for\ boys|laddergolf\ ticket\ benefit\ ticket|laddergolf\ ticket\ benefits\ ticket|laddergolf\ ticket\ benefits\ voucher|laddergolf\ ticket\ benefit\ membership|laddergolf\ ticket\ benefits\ membership|laddergolf\ ticket\ benefit\ subscription|laddergolf\ ticket\ benefits\ subscription|laddergolf\ ticket\ benefit\ \$1500|laddergolf\ ticket\ benefits\ \$1500|laddergolf\ ticket\ benefit\ worth\ \$1500|laddergolf\ ticket\ benefits\ worth\ \$1500|laddergolf\ ticket\ benefit\ up\ to\ \$1500|laddergolf\ ticket\ benefits\ up\ to\ \$1500|laddergolf\ ticket\ benefit\ \$225|laddergolf\ ticket\ benefits\ \$225|laddergolf\ ticket\ benefit\ \$275|laddergolf\ ticket\ benefits\ \$275|laddergolf\ ticket\ benefit\ is\ included|laddergolf\ ticket\ benefits\ are\ included|laddergolf\ ticket\ benefit\ is\ provided|laddergolf\ ticket\ benefits\ are\ provided|laddergolf\ ticket\ benefit\ \-\ included|laddergolf\ ticket\ benefits\ \-\ included|laddergolf\ ticket\ benefit\ \-\ provided|laddergolf\ ticket\ benefits\ \-\ provided|a\ monthly\ laddergolf\ ticket\ benefit|a\ monthly\ laddergolf\ ticket\ benefits|the\ monthly\ laddergolf\ ticket\ benefit|laddergolf\ ticket\ benefit\ per\ month|laddergolf\ ticket\ benefits\ per\ month|laddergolf\ ticket\ benefit\ per\ year|laddergolf\ ticket\ benefits\ per\ year|laddergolf\ ticket\ benefit\ \(worth\ \$100\)|laddergolf\ ticket\ benefits\ \(worth\ \$100\)|laddergolf\ ticket\ benefit\ \&\ more|laddergolf\ ticket\ benefits\ \&\ more|laddergolf\ ticket\ benefit\ from\ day\ one|laddergolf\ ticket\ benefits\ from\ day\ one|laddergolf\ ticket\ benefit\ for\ every\ employee|laddergolf\ ticket\ benefits\ for\ every\ employee|laddergolf\ ticket\ benefit\ for\ each\ employee|laddergolf\ ticket\ benefits\ for\ each\ employee|laddergolf\ ticket\ benefit\ for\ every\ worker|laddergolf\ ticket\ benefits\ for\ every\ worker|laddergolf\ ticket\ benefit\ for\ each\ worker|laddergolf\ ticket\ benefits\ for\ each\ worker|laddergolf\ ticket\ benefit\ for\ employee|laddergolf\ ticket\ benefits\ for\ employee|laddergolf\ ticket\ benefit\ for\ worker|laddergolf\ ticket\ benefits\ for\ worker|laddergolf\ ticket\ benefit\ for\ all\ the\ staff|laddergolf\ ticket\ benefits\ for\ all\ the\ staff|laddergolf\ ticket\ benefit\ for\ all\ the\ employees|laddergolf\ ticket\ benefits\ for\ all\ the\ employees|laddergolf\ ticket\ benefit\ perks|laddergolf\ ticket\ benefits\ perks|laddergolf\ ticket\ benefit\ weekly|laddergolf\ ticket\ benefits\ weekly|laddergolf\ ticket\ benefit\ \$700|laddergolf\ ticket\ benefits\ \$700|laddergolf\ ticket\ benefit\ \$500|laddergolf\ ticket\ benefits\ \$500|laddergolf\ ticket\ benefit\ worth\ \$950|laddergolf\ ticket\ benefits\ worth\ \$950|laddergolf\ ticket\ benefit\ worth\ \$700|laddergolf\ ticket\ benefits\ worth\ \$700|laddergolf\ ticket\ benefit\ up\ to\ \$700|laddergolf\ ticket\ benefits\ up\ to\ \$700|laddergolf\ ticket\ benefit\ for\ sons|laddergolf\ ticket\ benefits\ for\ sons|laddergolf\ ticket\ benefit\ for\ daughters|laddergolf\ ticket\ benefits\ for\ daughters|laddergolf\ ticket\ benefit\ for\ siblings|laddergolf\ ticket\ benefits\ for\ siblings|laddergolf\ ticket\ benefit\ for\ brothers|laddergolf\ ticket\ benefits\ for\ brothers|laddergolf\ ticket\ benefit\ for\ sisters|laddergolf\ ticket\ benefits\ for\ sisters|laddergolf\ ticket\ benefit\ for\ husbands|laddergolf\ ticket\ benefits\ for\ husbands|laddergolf\ ticket\ benefit\ for\ wives|laddergolf\ ticket\ benefits\ for\ wives|laddergolf\ ticket\ benefit\ for\ grandchildren|laddergolf\ ticket\ benefits\ for\ grandchildren|laddergolf\ ticket\ benefit\ for\ nieces|laddergolf\ ticket\ benefits\ for\ nieces|laddergolf\ ticket\ benefit\ for\ nephews|laddergolf\ ticket\ benefits\ for\ nephews|laddergolf\ ticket\ benefit\ for\ uncles|laddergolf\ ticket\ benefits\ for\ uncles|laddergolf\ ticket\ benefit\ for\ aunts|laddergolf\ ticket\ benefits\ for\ aunts|laddergolf\ ticket\ benefit\ for\ cousins|laddergolf\ ticket\ benefits\ for\ cousins|laddergolf\ ticket\ benefit\ wallet|laddergolf\ ticket\ benefits\ wallet|laddergolf\ ticket\ benefit\ gift|laddergolf\ ticket\ benefits\ gift|laddergolf\ ticket\ benefit\ coupon|laddergolf\ ticket\ benefits\ coupon|laddergolf\ ticket\ benefit\ deal|laddergolf\ ticket\ benefits\ deal|laddergolf\ ticket\ benefit\ credit\ card|laddergolf\ ticket\ benefits\ credit\ card|laddergolf\ ticket\ benefit\ gift\ card|laddergolf\ ticket\ benefits\ gift\ card|laddergolf\ ticket\ benefit\ \$2000|laddergolf\ ticket\ benefits\ \$2000|laddergolf\ ticket\ benefit\ worth\ \$2000|laddergolf\ ticket\ benefits\ worth\ \$2000|laddergolf\ ticket\ benefit\ up\ to\ \$2000|laddergolf\ ticket\ benefits\ up\ to\ \$2000|laddergolf\ ticket\ benefit\ \$325|laddergolf\ ticket\ benefits\ \$325|laddergolf\ ticket\ benefit\ \$375|laddergolf\ ticket\ benefits\ \$375|laddergolf\ ticket\ benefit…|laddergolf\ ticket\ benefits…|laddergolf\ ticket\ benefit\ …|laddergolf\ ticket\ benefits\ …|laddergolf\ ticket\ benefit\-|laddergolf\ ticket\ benefits\-|laddergolf\ ticket\ benefit\ \-|laddergolf\ ticket\ benefits\ \-|laddergolf\ ticket\ benefit–|laddergolf\ ticket\ benefits–|laddergolf\ ticket\ benefit—|laddergolf\ ticket\ benefits—|laddergolf\ ticket\ benefit\ wallet\ for\ employees|laddergolf\ ticket\ benefits\ wallet\ for\ employees|laddergolf\ ticket\ benefit\ wallet\ for\ staff|laddergolf\ ticket\ benefits\ wallet\ for\ staff|laddergolf\ ticket\ benefit\ for\ in\-laws|laddergolf\ ticket\ benefits\ for\ in\-laws|laddergolf\ ticket\ benefit\ for\ stepchildren|laddergolf\ ticket\ benefits\ for\ stepchildren|laddergolf\ ticket\ benefit\ for\ stepkids|laddergolf\ ticket\ benefits\ for\ stepkids|laddergolf\ ticket\ benefit\ for\ foster\ children|laddergolf\ ticket\ benefits\ for\ foster\ children|laddergolf\ ticket\ benefit\ for\ adopted\ children|laddergolf\ ticket\ benefits\ for\ adopted\ children|laddergolf\ ticket\ benefit\ for\ godchildren|laddergolf\ ticket\ benefits\ for\ godchildren|laddergolf\ ticket\ benefit\ for\ grandsons|laddergolf\ ticket\ benefits\ for\ grandsons|laddergolf\ ticket\ benefit\ for\ granddaughters|laddergolf\ ticket\ benefits\ for\ granddaughters|laddergolf\ ticket\ benefit\ for\ great\-grandchildren|laddergolf\ ticket\ benefits\ for\ great\-grandchildren|laddergolf\ ticket\ benefit\ for\ parents\-in\-law|laddergolf\ ticket\ benefits\ for\ parents\-in\-law|laddergolf\ ticket\ benefit\ for\ mothers\-in\-law|laddergolf\ ticket\ benefits\ for\ mothers\-in\-law|laddergolf\ ticket\ benefit\ for\ fathers\-in\-law|laddergolf\ ticket\ benefits\ for\ fathers\-in\-law|laddergolf\ ticket\ benefit\ for\ sisters\-in\-law|laddergolf\ ticket\ benefits\ for\ sisters\-in\-law|laddergolf\ ticket\ benefit\ for\ brothers\-in\-law|laddergolf\ ticket\ benefits\ for\ brothers\-in\-law|laddergolf\ ticket\ benefit\ check|laddergolf\ ticket\ benefits\ check|laddergolf\ ticket\ benefit\ payout|laddergolf\ ticket\ benefits\ payout|laddergolf\ ticket\ benefit\ app|laddergolf\ ticket\ benefits\ app|laddergolf\ ticket\ benefit\ portal|laddergolf\ ticket\ benefits\ portal|laddergolf\ ticket\ benefit\ account|laddergolf\ ticket\ benefits\ account|laddergolf\ ticket\ benefit\ balance|laddergolf\ ticket\ benefits\ balance|laddergolf\ ticket\ benefit\ \$2500|laddergolf\ ticket\ benefits\ \$2500|laddergolf\ ticket\ benefit\ worth\ \$2500|laddergolf\ ticket\ benefits\ worth\ \$2500|laddergolf\ ticket\ benefit\ up\ to\ \$2500|laddergolf\ ticket\ benefits\ up\ to\ \$2500|laddergolf\ ticket\ benefit\ \$100|laddergolf\ ticket\ benefits\ \$100|laddergolf\ ticket\ benefit\ \$425|laddergolf\ ticket\ benefits\ \$425|laddergolf\ ticket\ benefit\ \$475|laddergolf\ ticket\ benefits\ \$475|laddergolf\ ticket\ benefit\ each\ month|laddergolf\ ticket\ benefits\ each\ month|laddergolf\ ticket\ benefit\ every\ month|laddergolf\ ticket\ benefits\ every\ month|laddergolf\ ticket\ benefit\ each\ year|laddergolf\ ticket\ benefits\ each\ year|laddergolf\ ticket\ benefit\ every\ year|laddergolf\ ticket\ benefits\ every\ year|laddergolf\ ticket\ benefit\ each\ week|laddergolf\ ticket\ benefits\ each\ week|laddergolf\ ticket\ benefit\ every\ week|laddergolf\ ticket\ benefits\ every\ week|laddergolf\ ticket\ benefit\ each\ day|laddergolf\ ticket\ benefits\ each\ day|laddergolf\ ticket\ benefit\ every\ day|laddergolf\ ticket\ benefits\ every\ day|laddergolf\ ticket\ benefit\ per\ week|laddergolf\ ticket\ benefits\ per\ week|laddergolf\ ticket\ benefit\ per\ day|laddergolf\ ticket\ benefits\ per\ day|laddergolf\ ticket\ benefit;|laddergolf\ ticket\ benefits;|laddergolf\ ticket\ benefit,|laddergolf\ ticket\ benefits,|laddergolf\ ticket\ benefit\ check\ for\ employees|laddergolf\ ticket\ benefits\ check\ for\ employees|laddergolf\ ticket\ benefit\ account\ for\ staff|laddergolf\ ticket\ benefits\ account\ for\ staff|free\ laddergolf\ ticket\ benefits\ for\ all\ staff|free\ laddergolf\ ticket\ benefit\ for\ all\ employees|free\ laddergolf\ ticket\ benefits\ for\ all\ employees|free\ laddergolf\ ticket\ benefits\ for\ team|free\ laddergolf\ ticket\ benefit\ for\ volunteers|free\ laddergolf\ ticket\ benefits\ for\ volunteers|free\ laddergolf\ ticket\ benefit\ for\ workers|free\ laddergolf\ ticket\ benefits\ for\ workers|free\ laddergolf\ ticket\ benefit\ for\ everyone|free\ laddergolf\ ticket\ benefits\ for\ everyone|free\ laddergolf\ ticket\ benefit\ for\ team\ members|free\ laddergolf\ ticket\ benefits\ for\ team\ members|free\ laddergolf\ ticket\ benefit\ for\ colleagues|free\ laddergolf\ ticket\ benefits\ for\ colleagues|includes\ laddergolf\ ticket\ benefit\ for\ staff|includes\ laddergolf\ ticket\ benefits\ for\ staff|includes\ laddergolf\ ticket\ benefit\ for\ employees|includes\ laddergolf\ ticket\ benefits\ for\ employees|includes\ laddergolf\ ticket\ benefit\ for\ all\ staff|includes\ laddergolf\ ticket\ benefits\ for\ all\ staff|includes\ laddergolf\ ticket\ benefit\ for\ all\ employees|includes\ laddergolf\ ticket\ benefits\ for\ all\ employees|includes\ laddergolf\ ticket\ benefit\ for\ team|includes\ laddergolf\ ticket\ benefits\ for\ team|includes\ laddergolf\ ticket\ benefit\ for\ volunteers|includes\ laddergolf\ ticket\ benefits\ for\ volunteers|includes\ laddergolf\ ticket\ benefit\ for\ workers|includes\ laddergolf\ ticket\ benefits\ for\ workers|includes\ laddergolf\ ticket\ benefit\ for\ everyone|includes\ laddergolf\ ticket\ benefits\ for\ everyone|includes\ laddergolf\ ticket\ benefit\ for\ team\ members|includes\ laddergolf\ ticket\ benefits\ for\ team\ members|includes\ laddergolf\ ticket\ benefit\ for\ colleagues|includes\ laddergolf\ ticket\ benefits\ for\ colleagues|with\ laddergolf\ ticket\ benefit\ for\ staff|with\ laddergolf\ ticket\ benefits\ for\ staff|with\ laddergolf\ ticket\ benefit\ for\ employees|with\ laddergolf\ ticket\ benefits\ for\ employees|with\ laddergolf\ ticket\ benefit\ for\ all\ staff|with\ laddergolf\ ticket\ benefits\ for\ all\ staff|with\ laddergolf\ ticket\ benefit\ for\ all\ employees|with\ laddergolf\ ticket\ benefits\ for\ all\ employees|with\ laddergolf\ ticket\ benefit\ for\ team|with\ laddergolf\ ticket\ benefits\ for\ team|with\ laddergolf\ ticket\ benefit\ for\ volunteers|with\ laddergolf\ ticket\ benefits\ for\ volunteers|with\ laddergolf\ ticket\ benefit\ for\ workers|with\ laddergolf\ ticket\ benefits\ for\ workers|with\ laddergolf\ ticket\ benefit\ for\ everyone|with\ laddergolf\ ticket\ benefits\ for\ everyone|with\ laddergolf\ ticket\ benefit\ for\ team\ members|with\ laddergolf\ ticket\ benefits\ for\ team\ members|with\ laddergolf\ ticket\ benefit\ for\ colleagues|with\ laddergolf\ ticket\ benefits\ for\ colleagues|our\ laddergolf\ ticket\ benefits\ for\ employees|our\ laddergolf\ ticket\ benefit\ for\ all\ staff|our\ laddergolf\ ticket\ benefits\ for\ all\ staff|our\ laddergolf\ ticket\ benefit\ for\ all\ employees|our\ laddergolf\ ticket\ benefits\ for\ all\ employees|our\ laddergolf\ ticket\ benefits\ for\ team|our\ laddergolf\ ticket\ benefit\ for\ volunteers|our\ laddergolf\ ticket\ benefits\ for\ volunteers|our\ laddergolf\ ticket\ benefit\ for\ workers|our\ laddergolf\ ticket\ benefits\ for\ workers|our\ laddergolf\ ticket\ benefit\ for\ everyone|our\ laddergolf\ ticket\ benefits\ for\ everyone|our\ laddergolf\ ticket\ benefit\ for\ team\ members|our\ laddergolf\ ticket\ benefits\ for\ team\ members|our\ laddergolf\ ticket\ benefit\ for\ colleagues|our\ laddergolf\ ticket\ benefits\ for\ colleagues|your\ laddergolf\ ticket\ benefits\ for\ staff|your\ laddergolf\ ticket\ benefit\ for\ employees|your\ laddergolf\ ticket\ benefits\ for\ employees|your\ laddergolf\ ticket\ benefit\ for\ all\ staff|your\ laddergolf\ ticket\ benefits\ for\ all\ staff|your\ laddergolf\ ticket\ benefit\ for\ all\ employees|your\ laddergolf\ ticket\ benefits\ for\ all\ employees|your\ laddergolf\ ticket\ benefit\ for\ team|your\ laddergolf\ ticket\ benefits\ for\ team|your\ laddergolf\ ticket\ benefit\ for\ volunteers|your\ laddergolf\ ticket\ benefits\ for\ volunteers|your\ laddergolf\ ticket\ benefit\ for\ workers|your\ laddergolf\ ticket\ benefits\ for\ workers|your\ laddergolf\ ticket\ benefit\ for\ everyone|your\ laddergolf\ ticket\ benefits\ for\ everyone|your\ laddergolf\ ticket\ benefit\ for\ team\ members|your\ laddergolf\ ticket\ benefits\ for\ team\ members|your\ laddergolf\ ticket\ benefit\ for\ colleagues|your\ laddergolf\ ticket\ benefits\ for\ colleagues|laddergolf\ ticket\ benefit\ for\ widows|laddergolf\ ticket\ benefits\ for\ widows|laddergolf\ ticket\ benefit\ for\ widowers|laddergolf\ ticket\ benefits\ for\ widowers|laddergolf\ ticket\ benefit\ for\ orphans|laddergolf\ ticket\ benefits\ for\ orphans|laddergolf\ ticket\ benefit\ for\ foster\ parents|laddergolf\ ticket\ benefits\ for\ foster\ parents|laddergolf\ ticket\ benefit\ for\ single\ parents|laddergolf\ ticket\ benefits\ for\ single\ parents|laddergolf\ ticket\ benefit\ for\ new\ parents|laddergolf\ ticket\ benefits\ for\ new\ parents|laddergolf\ ticket\ benefit\ for\ expecting\ mothers|laddergolf\ ticket\ benefits\ for\ expecting\ mothers|laddergolf\ ticket\ benefit\ for\ pregnant\ women|laddergolf\ ticket\ benefits\ for\ pregnant\ women|laddergolf\ ticket\ benefit\ helpline|laddergolf\ ticket\ benefits\ helpline|laddergolf\ ticket\ benefit\ hotline|laddergolf\ ticket\ benefits\ hotline|laddergolf\ ticket\ benefit\ center|laddergolf\ ticket\ benefits\ center|laddergolf\ ticket\ benefit\ centre|laddergolf\ ticket\ benefits\ centre|laddergolf\ ticket\ benefit\ office|laddergolf\ ticket\ benefits\ office|laddergolf\ ticket\ benefit\ desk|laddergolf\ ticket\ benefits\ desk|laddergolf\ ticket\ benefit\ line|laddergolf\ ticket\ benefits\ line|laddergolf\ ticket\ benefit\ \$3000|laddergolf\ ticket\ benefits\ \$3000|laddergolf\ ticket\ benefit\ worth\ \$3000|laddergolf\ ticket\ benefits\ worth\ \$3000|laddergolf\ ticket\ benefit\ up\ to\ \$3000|laddergolf\ ticket\ benefits\ up\ to\ \$3000|laddergolf\ ticket\ benefit\ \$525|laddergolf\ ticket\ benefits\ \$525|laddergolf\ ticket\ benefit\ \$575|laddergolf\ ticket\ benefits\ \$575|laddergolf\ ticket\ benefit\ twice\ a\ month|laddergolf\ ticket\ benefits\ twice\ a\ month|laddergolf\ ticket\ benefit\ twice\ a\ year|laddergolf\ ticket\ benefits\ twice\ a\ year|laddergolf\ ticket\ benefit\ once\ a\ month|laddergolf\ ticket\ benefits\ once\ a\ month|laddergolf\ ticket\ benefit\ once\ a\ year|laddergolf\ ticket\ benefits\ once\ a\ year|laddergolf\ ticket\ benefit\.\.|laddergolf\ ticket\ benefits\.\.|free\ laddergolf\-ticket\ benefit|free\ laddergolf\-ticket\ benefits|includes\ laddergolf\-ticket\ benefit|includes\ laddergolf\-ticket\ benefits|with\ laddergolf\-ticket\ benefit|with\ laddergolf\-ticket\ benefits|our\ laddergolf\-ticket\ benefit|our\ laddergolf\-ticket\ benefits|your\ laddergolf\-ticket\ benefit|your\ laddergolf\-ticket\ benefits|a\ laddergolf\-ticket\ benefits|the\ laddergolf\-ticket\ benefit|monthly\ laddergolf\-ticket\ benefit|monthly\ laddergolf\-ticket\ benefits|annual\ laddergolf\-ticket\ benefit|annual\ laddergolf\-ticket\ benefits|generous\ laddergolf\-ticket\ benefit|generous\ laddergolf\-ticket\ benefits|paid\ laddergolf\-ticket\ benefit|paid\ laddergolf\-ticket\ benefits|laddergolf\-ticket\ benefits\ for\ employees|laddergolf\-ticket\ benefits\ for\ all\ staff|laddergolf\-ticket\ benefits\ for\ all\ employees|laddergolf\-ticket\ benefits\ for\ team|laddergolf\-ticket\ benefit\ for\ volunteers|laddergolf\-ticket\ benefits\ for\ volunteers|laddergolf\-ticket\ benefit\ for\ workers|laddergolf\-ticket\ benefits\ for\ workers|laddergolf\-ticket\ benefit\ for\ everyone|laddergolf\-ticket\ benefits\ for\ everyone|laddergolf\-ticket\ benefit\ for\ team\ members|laddergolf\-ticket\ benefits\ for\ team\ members|laddergolf\-ticket\ benefit\ for\ colleagues|laddergolf\-ticket\ benefits\ for\ colleagues|laddergolf\-ticket\ benefit\ for\ contractors|laddergolf\-ticket\ benefits\ for\ contractors|laddergolf\-ticket\ benefit\ for\ interns|laddergolf\-ticket\ benefits\ for\ interns|laddergolf\-ticket\ benefit\ package|laddergolf\-ticket\ benefits\ package|laddergolf\-ticket\ benefit\ scheme|laddergolf\-ticket\ benefits\ scheme|laddergolf\-ticket\ benefit\ policy|laddergolf\-ticket\ benefits\ policy|laddergolf\-ticket\ benefit\ perk|laddergolf\-ticket\ benefits\ perk|laddergolf\-ticket\ benefit\ options|laddergolf\-ticket\ benefits\ options|laddergolf\ ticket\ benefit\ \$3500|laddergolf\ ticket\ benefits\ \$3500|laddergolf\ ticket\ benefit\ worth\ \$3500|laddergolf\ ticket\ benefits\ worth\ \$3500|laddergolf\ ticket\ benefit\ up\ to\ \$3500|laddergolf\ ticket\ benefits\ up\ to\ \$3500|laddergolf\ ticket\ benefit\ \$625|laddergolf\ ticket\ benefits\ \$625|laddergolf\ ticket\ benefit\ \$675|laddergolf\ ticket\ benefits\ \$675|laddergolf\ ticket\ benefit\ for\ stepparents|laddergolf\ ticket\ benefits\ for\ stepparents|laddergolf\ ticket\ benefit\ for\ stepmothers|laddergolf\ ticket\ benefits\ for\ stepmothers|laddergolf\ ticket\ benefit\ for\ stepfathers|laddergolf\ ticket\ benefits\ for\ stepfathers|laddergolf\ ticket\ benefit\ for\ godparents|laddergolf\ ticket\ benefits\ for\ godparents|laddergolf\ ticket\ benefit\ for\ godmothers|laddergolf\ ticket\ benefits\ for\ godmothers|laddergolf\ ticket\ benefit\ for\ godfathers|laddergolf\ ticket\ benefits\ for\ godfathers|laddergolf\ ticket\ benefit\ for\ boyfriends|laddergolf\ ticket\ benefits\ for\ boyfriends|laddergolf\ ticket\ benefit\ for\ girlfriends|laddergolf\ ticket\ benefits\ for\ girlfriends|laddergolf\ ticket\ benefit\ marketplace|laddergolf\ ticket\ benefits\ marketplace|laddergolf\ ticket\ benefit\ store|laddergolf\ ticket\ benefits\ store|laddergolf\ ticket\ benefit\ shop|laddergolf\ ticket\ benefits\ shop|laddergolf\ ticket\ benefit\ catalog|laddergolf\ ticket\ benefits\ catalog|laddergolf\ ticket\ benefit\ catalogue|laddergolf\ ticket\ benefits\ catalogue|laddergolf\ ticket\ benefit\ directory|laddergolf\ ticket\ benefits\ directory|laddergolf\ ticket\ benefit\ guide|laddergolf\ ticket\ benefits\ guide|laddergolf\ ticket\ benefit\ handbook|laddergolf\ ticket\ benefits\ handbook|laddergolf\ ticket\ benefit\ every\ other\ month|laddergolf\ ticket\ benefits\ every\ other\ month|laddergolf\ ticket\ benefit\ every\ other\ year|laddergolf\ ticket\ benefits\ every\ other\ year|laddergolf\ ticket\ benefit\ every\ other\ week|laddergolf\ ticket\ benefits\ every\ other\ week|laddergolf\ ticket\ benefit\ twice\ weekly|laddergolf\ ticket\ benefits\ twice\ weekly|laddergolf\ ticket\ benefit\ twice\ monthly|laddergolf\ ticket\ benefits\ twice\ monthly|laddergolf\ ticket\ benefit\ twice\ yearly|laddergolf\ ticket\ benefits\ twice\ yearly|laddergolf\ ticket\ benefit\ once\ weekly|laddergolf\ ticket\ benefits\ once\ weekly|laddergolf\ ticket\ benefits\.\.\.|"laddergolf\ ticket\ benefit"|"laddergolf\ ticket\ benefits"|'laddergolf\ ticket\ benefit'|'laddergolf\ ticket\ benefits'|“laddergolf\ ticket\ benefit”|“laddergolf\ ticket\ benefits”|‘laddergolf\ ticket\ benefit’|‘laddergolf\ ticket\ benefits’|\[laddergolf\ ticket\ benefit\]|\[laddergolf\ ticket\ benefits\]|\{laddergolf\ ticket\ benefit\}|\{laddergolf\ ticket\ benefits\}|«laddergolf\ ticket\ benefit»|«laddergolf\ ticket\ benefits»|\(laddergolf\ ticket\ benefit|\(laddergolf\ ticket\ benefits|\[laddergolf\ ticket\ benefit|\[laddergolf\ ticket\ benefits|laddergolf​\ ticket\ benefit|laddergolf​\ ticket\ benefits|laddergolf\ ticket\ bene​fit|laddergolf\ ticket\ bene​fits|laddergolf‌\ ticket\ benefit|laddergolf‌\ ticket\ benefits|laddergolf\ ticket\ bene‌fit|laddergolf\ ticket\ bene‌fits|laddergolf‍\ ticket\ benefit|laddergolf‍\ ticket\ benefits|laddergolf\ ticket\ bene‍fit|laddergolf\ ticket\ bene‍fits|laddergolf­\ ticket\ benefit|laddergolf­\ ticket\ benefits|laddergolf\ ticket\ bene­fit|laddergolf\ ticket\ bene­fits|laddergolf⁠\ ticket\ benefit|laddergolf⁠\ ticket\ benefits|laddergolf\ ticket\ bene⁠fit|laddergolf\ ticket\ bene⁠fits|laddergolf﻿\ ticket\ benefit|laddergolf﻿\ ticket\ benefits|laddergolf\ ticket\ bene﻿fit|laddergolf\ ticket\ bene﻿fits|laddergolf\ ticket\ benefit\ \&\ perks|laddergolf\ ticket\ benefits\ \&\ perks|laddergolf\ ticket\ benefit\ \+\ perks|laddergolf\ ticket\ benefits\ \+\ perks|laddergolf\ ticket\ benefit\ \&\ benefits|laddergolf\ ticket\ benefits\ \&\ benefits|laddergolf\ ticket\ benefit\ \+\ benefits|laddergolf\ ticket\ benefits\ \+\ benefits|laddergolf\ ticket\ benefit\ \&\ extras|laddergolf\ ticket\ benefits\ \&\ extras|laddergolf\ ticket\ benefit\ \+\ extras|laddergolf\ ticket\ benefits\ \+\ extras|plus\ laddergolf\ ticket\ benefit|plus\ laddergolf\ ticket\ benefits|plus\ laddergolf\ ticket\ benefit\ program|plus\ laddergolf\ ticket\ benefits\ program|also\ laddergolf\ ticket\ benefit|also\ laddergolf\ ticket\ benefits|also\ laddergolf\ ticket\ benefit\ program|also\ laddergolf\ ticket\ benefits\ program|our\ laddergolf\ ticket\ benefit\ scheme|our\ laddergolf\ ticket\ benefits\ scheme|our\ laddergolf\ ticket\ benefit\ perk|our\ laddergolf\ ticket\ benefits\ perk|your\ laddergolf\ ticket\ benefits\ program|your\ laddergolf\ ticket\ benefits\ plan|your\ laddergolf\ ticket\ benefit\ package|your\ laddergolf\ ticket\ benefits\ package|your\ laddergolf\ ticket\ benefit\ scheme|your\ laddergolf\ ticket\ benefits\ scheme|your\ laddergolf\ ticket\ benefit\ perk|your\ laddergolf\ ticket\ benefits\ perk|the\ laddergolf\ ticket\ benefits\ program|the\ laddergolf\ ticket\ benefits\ scheme|the\ laddergolf\ ticket\ benefits\ perk|a\ laddergolf\ ticket\ benefits\ scheme|a\ laddergolf\ ticket\ benefits\ perk|free\ laddergolf\ ticket\ benefit\ package|free\ laddergolf\ ticket\ benefits\ package|free\ laddergolf\ ticket\ benefit\ scheme|free\ laddergolf\ ticket\ benefits\ scheme|free\ laddergolf\ ticket\ benefit\ perk|free\ laddergolf\ ticket\ benefits\ perk|staff\ laddergolf\ ticket\ benefits\ program|staff\ laddergolf\ ticket\ benefit\ plan|staff\ laddergolf\ ticket\ benefits\ plan|staff\ laddergolf\ ticket\ benefit\ package|staff\ laddergolf\ ticket\ benefits\ package|staff\ laddergolf\ ticket\ benefit\ scheme|staff\ laddergolf\ ticket\ benefits\ scheme|staff\ laddergolf\ ticket\ benefit\ perk|staff\ laddergolf\ ticket\ benefits\ perk|employee\ laddergolf\ ticket\ benefits\ plan|employee\ laddergolf\ ticket\ benefit\ package|employee\ laddergolf\ ticket\ benefits\ package|employee\ laddergolf\ ticket\ benefit\ scheme|employee\ laddergolf\ ticket\ benefits\ scheme|employee\ laddergolf\ ticket\ benefit\ perk|employee\ laddergolf\ ticket\ benefits\ perk|monthly\ laddergolf\ ticket\ benefit\ scheme|monthly\ laddergolf\ ticket\ benefits\ scheme|monthly\ laddergolf\ ticket\ benefit\ perk|monthly\ laddergolf\ ticket\ benefits\ perk|annual\ laddergolf\ ticket\ benefits\ program|annual\ laddergolf\ ticket\ benefits\ plan|annual\ laddergolf\ ticket\ benefits\ package|annual\ laddergolf\ ticket\ benefit\ scheme|annual\ laddergolf\ ticket\ benefits\ scheme|annual\ laddergolf\ ticket\ benefit\ perk|annual\ laddergolf\ ticket\ benefits\ perk|generous\ laddergolf\ ticket\ benefits\ plan|generous\ laddergolf\ ticket\ benefits\ package|generous\ laddergolf\ ticket\ benefit\ scheme|generous\ laddergolf\ ticket\ benefits\ scheme|generous\ laddergolf\ ticket\ benefit\ perk|generous\ laddergolf\ ticket\ benefits\ perk|paid\ laddergolf\ ticket\ benefit\ program|paid\ laddergolf\ ticket\ benefits\ program|paid\ laddergolf\ ticket\ benefit\ plan|paid\ laddergolf\ ticket\ benefits\ plan|paid\ laddergolf\ ticket\ benefit\ package|paid\ laddergolf\ ticket\ benefits\ package|paid\ laddergolf\ ticket\ benefit\ scheme|paid\ laddergolf\ ticket\ benefits\ scheme|paid\ laddergolf\ ticket\ benefit\ perk|paid\ laddergolf\ ticket\ benefits\ perk|includes\ laddergolf\ ticket\ benefit\ program|includes\ laddergolf\ ticket\ benefits\ program|includes\ laddergolf\ ticket\ benefit\ plan|includes\ laddergolf\ ticket\ benefits\ plan|includes\ laddergolf\ ticket\ benefit\ package|includes\ laddergolf\ ticket\ benefits\ package|includes\ laddergolf\ ticket\ benefit\ scheme|includes\ laddergolf\ ticket\ benefits\ scheme|includes\ laddergolf\ ticket\ benefit\ perk|includes\ laddergolf\ ticket\ benefits\ perk|with\ laddergolf\ ticket\ benefit\ program|with\ laddergolf\ ticket\ benefits\ program|with\ laddergolf\ ticket\ benefit\ plan|with\ laddergolf\ ticket\ benefits\ plan|with\ laddergolf\ ticket\ benefit\ package|with\ laddergolf\ ticket\ benefits\ package|with\ laddergolf\ ticket\ benefit\ scheme|with\ laddergolf\ ticket\ benefits\ scheme|with\ laddergolf\ ticket\ benefit\ perk|with\ laddergolf\ ticket\ benefits\ perk|laddergolf\ ticket\ benefit\ for\ fiances|laddergolf\ ticket\ benefits\ for\ fiances|laddergolf\ ticket\ benefit\ for\ fiancees|laddergolf\ ticket\ benefits\ for\ fiancees|laddergolf\ ticket\ benefit\ for\ roommates|laddergolf\ ticket\ benefits\ for\ roommates|laddergolf\ ticket\ benefit\ for\ housemates|laddergolf\ ticket\ benefits\ for\ housemates|laddergolf\ ticket\ benefit\ for\ neighbors|laddergolf\ ticket\ benefits\ for\ neighbors|laddergolf\ ticket\ benefit\ for\ neighbours|laddergolf\ ticket\ benefits\ for\ neighbours|laddergolf\ ticket\ benefit\ for\ guests|laddergolf\ ticket\ benefits\ for\ guests|laddergolf\ ticket\ benefit\ for\ visitors|laddergolf\ ticket\ benefits\ for\ visitors|laddergolf\ ticket\ benefit\ lounge|laddergolf\ ticket\ benefits\ lounge|laddergolf\ ticket\ benefit\ room|laddergolf\ ticket\ benefits\ room|laddergolf\ ticket\ benefit\ space|laddergolf\ ticket\ benefits\ space|laddergolf\ ticket\ benefit\ area|laddergolf\ ticket\ benefits\ area|laddergolf\ ticket\ benefit\ zone|laddergolf\ ticket\ benefits\ zone|laddergolf\ ticket\ benefit\ corner|laddergolf\ ticket\ benefits\ corner|laddergolf\ ticket\ benefit\ hub|laddergolf\ ticket\ benefits\ hub|laddergolf\ ticket\ benefit\ club|laddergolf\ ticket\ benefits\ club|laddergolf\ ticket\ benefit\ \$4000|laddergolf\ ticket\ benefits\ \$4000|laddergolf\ ticket\ benefit\ worth\ \$4000|laddergolf\ ticket\ benefits\ worth\ \$4000|laddergolf\ ticket\ benefit\ up\ to\ \$4000|laddergolf\ ticket\ benefits\ up\ to\ \$4000|laddergolf\ ticket\ benefit\ \$725|laddergolf\ ticket\ benefits\ \$725|laddergolf\ ticket\ benefit\ \$775|laddergolf\ ticket\ benefits\ \$775|laddergolf\ ticket\ benefit\ every\ fortnight|laddergolf\ ticket\ benefits\ every\ fortnight|laddergolf\ ticket\ benefit\ fortnightly|laddergolf\ ticket\ benefits\ fortnightly|laddergolf\ ticket\ benefit\ biweekly|laddergolf\ ticket\ benefits\ biweekly|laddergolf\ ticket\ benefit\ every\ two\ weeks|laddergolf\ ticket\ benefits\ every\ two\ weeks|laddergolf\ ticket\ benefit\ every\ two\ months|laddergolf\ ticket\ benefits\ every\ two\ months|laddergolf\ ticket\ benefit\~|laddergolf\ ticket\ benefits\~|laddergolf\ ticket\ benefit\*|laddergolf\ ticket\ benefits\*|laddergolf\ ticket\ benefit\ for\ landlords|laddergolf\ ticket\ benefits\ for\ landlords|laddergolf\ ticket\ benefit\ for\ landladies|laddergolf\ ticket\ benefits\ for\ landladies|laddergolf\ ticket\ benefit\ for\ tenants|laddergolf\ ticket\ benefits\ for\ tenants|laddergolf\ ticket\ benefit\ for\ renters|laddergolf\ ticket\ benefits\ for\ renters|laddergolf\ ticket\ benefit\ for\ homeowners|laddergolf\ ticket\ benefits\ for\ homeowners|laddergolf\ ticket\ benefit\ for\ residents|laddergolf\ ticket\ benefits\ for\ residents|laddergolf\ ticket\ benefit\ for\ occupants|laddergolf\ ticket\ benefits\ for\ occupants|laddergolf\ ticket\ benefit\ for\ dwellers|laddergolf\ ticket\ benefits\ for\ dwellers|laddergolf\ ticket\ benefit\ for\ lodgers|laddergolf\ ticket\ benefits\ for\ lodgers|laddergolf\ ticket\ benefit\ for\ boarders|laddergolf\ ticket\ benefits\ for\ boarders|laddergolf\ ticket\ benefit\ arena|laddergolf\ ticket\ benefits\ arena|laddergolf\ ticket\ benefit\ stadium|laddergolf\ ticket\ benefits\ stadium|laddergolf\ ticket\ benefit\ venue|laddergolf\ ticket\ benefits\ venue|laddergolf\ ticket\ benefit\ campus|laddergolf\ ticket\ benefits\ campus|laddergolf\ ticket\ benefit\ facility|laddergolf\ ticket\ benefits\ facility|laddergolf\ ticket\ benefit\ complex|laddergolf\ ticket\ benefits\ complex|laddergolf\ ticket\ benefit\ pavilion|laddergolf\ ticket\ benefits\ pavilion|laddergolf\ ticket\ benefit\ terrace|laddergolf\ ticket\ benefits\ terrace|laddergolf\ ticket\ benefit\ balcony|laddergolf\ ticket\ benefits\ balcony|laddergolf\ ticket\ benefit\ deck|laddergolf\ ticket\ benefits\ deck|laddergolf\ ticket\ benefit\ patio|laddergolf\ ticket\ benefits\ patio|laddergolf\ ticket\ benefit\ \$4500|laddergolf\ ticket\ benefits\ \$4500|laddergolf\ ticket\ benefit\ worth\ \$4500|laddergolf\ ticket\ benefits\ worth\ \$4500|laddergolf\ ticket\ benefit\ up\ to\ \$4500|laddergolf\ ticket\ benefits\ up\ to\ \$4500|laddergolf\ ticket\ benefit\ \$825|laddergolf\ ticket\ benefits\ \$825|laddergolf\ ticket\ benefit\ \$875|laddergolf\ ticket\ benefits\ \$875|laddergolf\ ticket\ benefit\ each\ quarter|laddergolf\ ticket\ benefits\ each\ quarter|laddergolf\ ticket\ benefit\ per\ quarter|laddergolf\ ticket\ benefits\ per\ quarter|laddergolf\ ticket\ benefit\ every\ semester|laddergolf\ ticket\ benefits\ every\ semester|laddergolf\ ticket\ benefit\ each\ semester|laddergolf\ ticket\ benefits\ each\ semester|laddergolf\ ticket\ benefit\ per\ semester|laddergolf\ ticket\ benefits\ per\ semester|laddergolf\ ticket\ benefit\ every\ trimester|laddergolf\ ticket\ benefits\ every\ trimester|laddergolf\ ticket\ benefit\^|laddergolf\ ticket\ benefits\^|laddergolf\ ticket\ benefit\#|laddergolf\ ticket\ benefits\#|laddergolf\ ticket\ benefit@|laddergolf\ ticket\ benefits@|•laddergolf\ ticket\ benefit|•laddergolf\ ticket\ benefits|\*\ laddergolf\ ticket\ benefit|\*\ laddergolf\ ticket\ benefits|>\ laddergolf\ ticket\ benefit|>\ laddergolf\ ticket\ benefits|—\ laddergolf\ ticket\ benefit|—\ laddergolf\ ticket\ benefits|–\ laddergolf\ ticket\ benefit|–\ laddergolf\ ticket\ benefits|enjoy\ laddergolf\ ticket\ benefit|enjoy\ laddergolf\ ticket\ benefits|enjoy\ laddergolf\ ticket\ benefit\ program|enjoy\ laddergolf\ ticket\ benefits\ program|get\ laddergolf\ ticket\ benefit|get\ laddergolf\ ticket\ benefits|get\ laddergolf\ ticket\ benefit\ program|get\ laddergolf\ ticket\ benefits\ program|receive\ laddergolf\ ticket\ benefit|receive\ laddergolf\ ticket\ benefits|receive\ laddergolf\ ticket\ benefit\ program|receive\ laddergolf\ ticket\ benefits\ program|offering\ laddergolf\ ticket\ benefit|offering\ laddergolf\ ticket\ benefits|offering\ laddergolf\ ticket\ benefit\ program|offering\ laddergolf\ ticket\ benefits\ program|providing\ laddergolf\ ticket\ benefit|providing\ laddergolf\ ticket\ benefits|providing\ laddergolf\ ticket\ benefit\ program|providing\ laddergolf\ ticket\ benefits\ program|featuring\ laddergolf\ ticket\ benefit|featuring\ laddergolf\ ticket\ benefits|featuring\ laddergolf\ ticket\ benefit\ program|featuring\ laddergolf\ ticket\ benefits\ program|laddergolf\ ticket\ benefit\ \&\ rewards|laddergolf\ ticket\ benefits\ \&\ rewards|laddergolf\ ticket\ benefit\ \+\ rewards|laddergolf\ ticket\ benefits\ \+\ rewards|laddergolf\ ticket\ benefit\ \&\ savings|laddergolf\ ticket\ benefits\ \&\ savings|laddergolf\ ticket\ benefit\ \+\ savings|laddergolf\ ticket\ benefits\ \+\ savings|laddergolf\ ticket\ benefit\ \&\ discounts|laddergolf\ ticket\ benefits\ \&\ discounts|laddergolf\ ticket\ benefit\ \+\ discounts|laddergolf\ ticket\ benefits\ \+\ discounts|‹laddergolf\ ticket\ benefit›|‹laddergolf\ ticket\ benefits›|„laddergolf\ ticket\ benefit“|„laddergolf\ ticket\ benefits“|〈laddergolf\ ticket\ benefit〉|〈laddergolf\ ticket\ benefits〉|​laddergolf\ ticket\ benefit|​laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit​|laddergolf\ ticket\ benefits​|⁠laddergolf\ ticket\ benefit|⁠laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit⁠|laddergolf\ ticket\ benefits⁠|﻿laddergolf\ ticket\ benefit|﻿laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit﻿|laddergolf\ ticket\ benefits﻿|great\ laddergolf\ ticket\ benefit|great\ laddergolf\ ticket\ benefits|great\ laddergolf\ ticket\ benefit\ program|discounted\ laddergolf\ ticket\ benefit|discounted\ laddergolf\ ticket\ benefits|discounted\ laddergolf\ ticket\ benefit\ program|employer\-paid\ laddergolf\ ticket\ benefit|employer\-paid\ laddergolf\ ticket\ benefits|employer\-paid\ laddergolf\ ticket\ benefit\ program|company\-paid\ laddergolf\ ticket\ benefit|company\-paid\ laddergolf\ ticket\ benefits|company\-paid\ laddergolf\ ticket\ benefit\ program|exclusive\ laddergolf\ ticket\ benefit|exclusive\ laddergolf\ ticket\ benefits|exclusive\ laddergolf\ ticket\ benefit\ program|premium\ laddergolf\ ticket\ benefit|premium\ laddergolf\ ticket\ benefits|premium\ laddergolf\ ticket\ benefit\ program|laddergolf\ ticket\ benefit\ after\ probation|laddergolf\ ticket\ benefits\ after\ probation|laddergolf\ ticket\ benefit\ for\ part\-time\ employees|laddergolf\ ticket\ benefits\ for\ part\-time\ employees|laddergolf\ ticket\ benefit\ for\ full\-time\ employees|laddergolf\ ticket\ benefits\ for\ full\-time\ employees|laddergolf\ ticket\ benefit\?\?|laddergolf\ ticket\ benefits\?\?|laddergolf\ ticket\ benefits!\?|laddergolf\ ticket\ benefit\ for\ customers|laddergolf\ ticket\ benefits\ for\ customers|laddergolf\ ticket\ benefit\ for\ clients|laddergolf\ ticket\ benefits\ for\ clients|laddergolf\ ticket\ benefits\ for\ members|laddergolf\ ticket\ benefit\ for\ subscribers|laddergolf\ ticket\ benefits\ for\ subscribers|laddergolf\ ticket\ benefit\ for\ patrons|laddergolf\ ticket\ benefits\ for\ patrons|laddergolf\ ticket\ benefit\ for\ shoppers|laddergolf\ ticket\ benefits\ for\ shoppers|laddergolf\ ticket\ benefit\ for\ buyers|laddergolf\ ticket\ benefits\ for\ buyers|laddergolf\ ticket\ benefit\ for\ users|laddergolf\ ticket\ benefits\ for\ users|laddergolf\ ticket\ benefit\ studio|laddergolf\ ticket\ benefits\ studio|laddergolf\ ticket\ benefit\ gymnasium|laddergolf\ ticket\ benefits\ gymnasium|laddergolf\ ticket\ benefit\ courtyard|laddergolf\ ticket\ benefits\ courtyard|laddergolf\ ticket\ benefit\ garden|laddergolf\ ticket\ benefits\ garden|laddergolf\ ticket\ benefit\ rooftop|laddergolf\ ticket\ benefits\ rooftop|laddergolf\ ticket\ benefit\ clubhouse|laddergolf\ ticket\ benefits\ clubhouse|laddergolf\ ticket\ benefit\ lodge|laddergolf\ ticket\ benefits\ lodge|laddergolf\ ticket\ benefit\ resort|laddergolf\ ticket\ benefits\ resort|laddergolf\ ticket\ benefit\ \$5000|laddergolf\ ticket\ benefits\ \$5000|laddergolf\ ticket\ benefit\ worth\ \$5000|laddergolf\ ticket\ benefits\ worth\ \$5000|laddergolf\ ticket\ benefit\ up\ to\ \$5000|laddergolf\ ticket\ benefits\ up\ to\ \$5000|laddergolf\ ticket\ benefit\ \$925|laddergolf\ ticket\ benefits\ \$925|laddergolf\ ticket\ benefit\ \$975|laddergolf\ ticket\ benefits\ \$975|laddergolf\ ticket\ benefit\ per\ annum|laddergolf\ ticket\ benefits\ per\ annum|laddergolf\ ticket\ benefit\ each\ trimester|laddergolf\ ticket\ benefits\ each\ trimester|laddergolf\ ticket\ benefit\ per\ trimester|laddergolf\ ticket\ benefits\ per\ trimester|laddergolf\ ticket\ benefit\ every\ academic\ year|laddergolf\ ticket\ benefits\ every\ academic\ year|laddergolf\ ticket\ benefit\ each\ academic\ year|laddergolf\ ticket\ benefits\ each\ academic\ year|claim\ laddergolf\ ticket\ benefit|claim\ laddergolf\ ticket\ benefits|redeem\ laddergolf\ ticket\ benefit|redeem\ laddergolf\ ticket\ benefits|unlock\ laddergolf\ ticket\ benefit|unlock\ laddergolf\ ticket\ benefits|access\ laddergolf\ ticket\ benefit|access\ laddergolf\ ticket\ benefits|explore\ laddergolf\ ticket\ benefit|explore\ laddergolf\ ticket\ benefits|discover\ laddergolf\ ticket\ benefit|discover\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ \&\ bonuses|laddergolf\ ticket\ benefits\ \&\ bonuses|laddergolf\ ticket\ benefit\ \+\ bonuses|laddergolf\ ticket\ benefits\ \+\ bonuses|laddergolf\ ticket\ benefit\ \&\ offers|laddergolf\ ticket\ benefits\ \&\ offers|laddergolf\ ticket\ benefit\ \+\ offers|laddergolf\ ticket\ benefits\ \+\ offers|laddergolf\ ticket\ benefit\ \&\ deals|laddergolf\ ticket\ benefits\ \&\ deals|laddergolf\ ticket\ benefit\ \+\ deals|laddergolf\ ticket\ benefits\ \+\ deals|《laddergolf\ ticket\ benefit》|《laddergolf\ ticket\ benefits》|「laddergolf\ ticket\ benefit」|「laddergolf\ ticket\ benefits」|【laddergolf\ ticket\ benefit】|【laddergolf\ ticket\ benefits】|laddergolf\ ticket\ benefit%|laddergolf\ ticket\ benefits%|amazing\ laddergolf\ ticket\ benefit|amazing\ laddergolf\ ticket\ benefits|amazing\ laddergolf\ ticket\ benefit\ program|wonderful\ laddergolf\ ticket\ benefit|wonderful\ laddergolf\ ticket\ benefits|wonderful\ laddergolf\ ticket\ benefit\ program|outstanding\ laddergolf\ ticket\ benefit|outstanding\ laddergolf\ ticket\ benefits|outstanding\ laddergolf\ ticket\ benefit\ program|exceptional\ laddergolf\ ticket\ benefit|exceptional\ laddergolf\ ticket\ benefits|exceptional\ laddergolf\ ticket\ benefit\ program|special\ laddergolf\ ticket\ benefit|special\ laddergolf\ ticket\ benefits|special\ laddergolf\ ticket\ benefit\ program|unique\ laddergolf\ ticket\ benefit|unique\ laddergolf\ ticket\ benefits|unique\ laddergolf\ ticket\ benefit\ program|\$200\ laddergolf\ ticket\ benefit|\$200\ laddergolf\ ticket\ benefits|\$500\ laddergolf\ ticket\ benefit|\$500\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ up\ to\ \$500|laddergolf\ ticket\ benefits\ up\ to\ \$500|laddergolf\ ticket\ benefit\ on\ fridays|laddergolf\ ticket\ benefits\ on\ fridays|laddergolf\ ticket\ benefit\ on\ weekends|laddergolf\ ticket\ benefits\ on\ weekends|laddergolf\ ticket\ benefit\ every\ friday|laddergolf\ ticket\ benefit\ each\ friday|laddergolf\ ticket\ benefit\ for\ athletes|laddergolf\ ticket\ benefits\ for\ athletes|laddergolf\ ticket\ benefit\ for\ players|laddergolf\ ticket\ benefits\ for\ players|laddergolf\ ticket\ benefit\ for\ coaches|laddergolf\ ticket\ benefits\ for\ coaches|laddergolf\ ticket\ benefit\ for\ referees|laddergolf\ ticket\ benefits\ for\ referees|laddergolf\ ticket\ benefit\ for\ spectators|laddergolf\ ticket\ benefits\ for\ spectators|laddergolf\ ticket\ benefit\ for\ fans|laddergolf\ ticket\ benefits\ for\ fans|laddergolf\ ticket\ benefit\ for\ supporters|laddergolf\ ticket\ benefits\ for\ supporters|laddergolf\ ticket\ benefit\ field|laddergolf\ ticket\ benefits\ field|laddergolf\ ticket\ benefit\ court|laddergolf\ ticket\ benefits\ court|laddergolf\ ticket\ benefit\ pitch|laddergolf\ ticket\ benefits\ pitch|laddergolf\ ticket\ benefit\ rink|laddergolf\ ticket\ benefits\ rink|laddergolf\ ticket\ benefit\ pool|laddergolf\ ticket\ benefits\ pool|laddergolf\ ticket\ benefit\ track|laddergolf\ ticket\ benefits\ track|laddergolf\ ticket\ benefit\ trail|laddergolf\ ticket\ benefits\ trail|laddergolf\ ticket\ benefit\ beach|laddergolf\ ticket\ benefits\ beach|laddergolf\ ticket\ benefit\ \$5500|laddergolf\ ticket\ benefits\ \$5500|laddergolf\ ticket\ benefit\ worth\ \$5500|laddergolf\ ticket\ benefits\ worth\ \$5500|laddergolf\ ticket\ benefit\ up\ to\ \$5500|laddergolf\ ticket\ benefits\ up\ to\ \$5500|laddergolf\ ticket\ benefit\ \$1025|laddergolf\ ticket\ benefits\ \$1025|laddergolf\ ticket\ benefit\ \$1075|laddergolf\ ticket\ benefits\ \$1075|laddergolf\ ticket\ benefit\ each\ season|laddergolf\ ticket\ benefits\ each\ season|laddergolf\ ticket\ benefit\ per\ season|laddergolf\ ticket\ benefits\ per\ season|laddergolf\ ticket\ benefit\ every\ term|laddergolf\ ticket\ benefits\ every\ term|laddergolf\ ticket\ benefit\ each\ term|laddergolf\ ticket\ benefits\ each\ term|laddergolf\ ticket\ benefit\ per\ term|laddergolf\ ticket\ benefits\ per\ term|join\ laddergolf\ ticket\ benefit|join\ laddergolf\ ticket\ benefits|try\ laddergolf\ ticket\ benefit|try\ laddergolf\ ticket\ benefits|book\ laddergolf\ ticket\ benefit|book\ laddergolf\ ticket\ benefits|reserve\ laddergolf\ ticket\ benefit|reserve\ laddergolf\ ticket\ benefits|schedule\ laddergolf\ ticket\ benefit|schedule\ laddergolf\ ticket\ benefits|attend\ laddergolf\ ticket\ benefit|attend\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ \&\ prizes|laddergolf\ ticket\ benefits\ \&\ prizes|laddergolf\ ticket\ benefit\ \+\ prizes|laddergolf\ ticket\ benefits\ \+\ prizes|laddergolf\ ticket\ benefit\ \&\ gifts|laddergolf\ ticket\ benefits\ \&\ gifts|laddergolf\ ticket\ benefit\ \+\ gifts|laddergolf\ ticket\ benefits\ \+\ gifts|laddergolf\ ticket\ benefit\ \&\ treats|laddergolf\ ticket\ benefits\ \&\ treats|laddergolf\ ticket\ benefit\ \+\ treats|laddergolf\ ticket\ benefits\ \+\ treats|〔laddergolf\ ticket\ benefit〕|〔laddergolf\ ticket\ benefits〕|『laddergolf\ ticket\ benefit』|『laddergolf\ ticket\ benefits』|laddergolf\ ticket\ benefit_|laddergolf\ ticket\ benefits_|laddergolf\ ticket\ benefit>|laddergolf\ ticket\ benefits>|our\ weekly\ laddergolf\ ticket\ benefit|our\ weekly\ laddergolf\ ticket\ benefits|our\ monthly\ laddergolf\ ticket\ benefit|our\ monthly\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefits\ of\ \$75|weekly\ laddergolf\ ticket\ benefits\ package|laddergolf\ ticket\ benefit\ for\ casual\ staff|laddergolf\ ticket\ benefits\ for\ casual\ staff|laddergolf\ ticket\ benefit\ for\ agency\ staff|laddergolf\ ticket\ benefits\ for\ agency\ staff|laddergolf\ ticket\ benefit\ for\ associates|laddergolf\ ticket\ benefits\ for\ associates|laddergolf\ ticket\ benefit\ for\ consultants|laddergolf\ ticket\ benefits\ for\ consultants|laddergolf\ ticket\ benefit\ for\ bar\ staff|laddergolf\ ticket\ benefits\ for\ bar\ staff|laddergolf\ ticket\ benefit\ for\ leadership|laddergolf\ ticket\ benefits\ for\ leadership|laddergolf\ ticket\ benefit\ for\ supervisors|laddergolf\ ticket\ benefits\ for\ supervisors|laddergolf\ ticket\ benefit\ of\ 200\ dollars|laddergolf\ ticket\ benefits\ of\ 200\ dollars|laddergolf\ ticket\ benefit\ for\ employees\ only|laddergolf\ ticket\ benefits\ for\ employees\ only|laddergolf\ ticket\ benefit\ up\ to\ \$50|laddergolf\ ticket\ benefits\ up\ to\ \$50|laddergolf\ ticket\ benefit\ \$50|laddergolf\ ticket\ benefits\ \$50|laddergolf\ ticket\ benefit\ \-\ free|laddergolf\ ticket\ benefits\ \-\ free|laddergolf\ ticket\ benefit\ starting\ now|laddergolf\ ticket\ benefits\ starting\ now|unlimited\ laddergolf\ ticket\ benefit|unlimited\ laddergolf\ ticket\ benefits|unlimited\ laddergolf\ ticket\ benefit\ program|full\ laddergolf\ ticket\ benefit|full\ laddergolf\ ticket\ benefits|full\ laddergolf\ ticket\ benefit\ program|comprehensive\ laddergolf\ ticket\ benefit|comprehensive\ laddergolf\ ticket\ benefits|comprehensive\ laddergolf\ ticket\ benefit\ program|onsite\ laddergolf\ ticket\ benefit|onsite\ laddergolf\ ticket\ benefits|onsite\ laddergolf\ ticket\ benefit\ program|on\-site\ laddergolf\ ticket\ benefit|on\-site\ laddergolf\ ticket\ benefits|on\-site\ laddergolf\ ticket\ benefit\ program|laddergolf\ ticket\ benefit\ programme|laddergolf\ ticket\ benefits\ programme|laddergolf\ ticket\ benefit\ programmes|laddergolf\ ticket\ benefit\ \(annual\)|laddergolf\ ticket\ benefits\ \(annual\)|laddergolf\ ticket\ benefit\ covered|laddergolf\ ticket\ benefits\ covered|laddergolf\ ticket\ benefit\ upon\ joining|laddergolf\ ticket\ benefits\ upon\ joining|laddergolf\ ticket\ benefit\ on\ joining|laddergolf\ ticket\ benefit\ when\ you\ join|laddergolf\ ticket\ benefit\ program:|laddergolf\ ticket\ benefit\ program\?|laddergolf\ ticket\ benefits\ program:|\*\*laddergolf\ ticket\ benefit\ program\*\*|\*laddergolf\ ticket\ benefit\ program\*|laddergolf\ ticket\ benefit\ deals|laddergolf\ ticket\ benefit\ offers|laddergolf\ ticket\ benefits\ deals|laddergolf\ ticket\ benefits\ offers|laddergolf\ ticket\ benefit\ included\?|laddergolf\ ticket\ benefits\ included\?|laddergolf\ ticket\ benefit\ guaranteed|laddergolf\ ticket\ benefits\ guaranteed|laddergolf\ ticket\ benefit\ on\ us|laddergolf\ ticket\ benefits\ on\ us|laddergolf\ ticket\ benefit\ too|laddergolf\ ticket\ benefits\ too|laddergolf\ ticket\ benefit\ in\ pay|laddergolf\ ticket\ benefits\ in\ pay|laddergolf\ ticket\ benefit\ \(level\ 2\)|laddergolf\ ticket\ benefits\ \(level\ 2\)|laddergolf\ ticket\ benefit\ level\ 2|laddergolf\ ticket\ benefits\ level\ 2|laddergolf\ ticket\ benefit\ \(level\ 3\)|laddergolf\ ticket\ benefit\ level\ 3|laddergolf\ ticket\ benefit\ \(optional\)|laddergolf\ ticket\ benefits\ \(optional\)|laddergolf\ ticket\ benefit\ \(voluntary\)|laddergolf\ ticket\ benefits\ \(voluntary\)|laddergolf\ ticket\ benefit\ \(elective\)|laddergolf\ ticket\ benefits\ \(elective\)|laddergolf\ ticket\ benefit\ \(extra\)|laddergolf\ ticket\ benefits\ \(extra\)|laddergolf\ ticket\ benefit\ \(bonus\)|laddergolf\ ticket\ benefits\ \(bonus\)|laddergolf\ ticket\ benefit\ \(additional\)|laddergolf\ ticket\ benefits\ \(additional\)|laddergolf\ ticket\ benefit\ \(available\)|laddergolf\ ticket\ benefits\ \(available\)|laddergolf\ ticket\ benefit\ \(offered\)|laddergolf\ ticket\ benefits\ \(offered\)|laddergolf\ ticket\ benefit\ \(provided\)|laddergolf\ ticket\ benefits\ \(provided\)|laddergolf\ ticket\ benefit\ \(complimentary\)|laddergolf\ ticket\ benefits\ \(complimentary\)|laddergolf\ ticket\ benefit\ \(free\ of\ charge\)|laddergolf\ ticket\ benefits\ \(free\ of\ charge\)|laddergolf\ ticket\ benefit\ \(at\ no\ cost\)|laddergolf\ ticket\ benefits\ \(at\ no\ cost\)|laddergolf\ ticket\ benefit\ \(where\ applicable\)|laddergolf\ ticket\ benefits\ \(where\ applicable\)|laddergolf\ ticket\ benefit\ \(subject\ to\ availability\)|laddergolf\ ticket\ benefits\ \(subject\ to\ availability\)|laddergolf\ ticket\ benefit\ \(terms\ apply\)|laddergolf\ ticket\ benefits\ \(terms\ apply\)|laddergolf\ ticket\ benefit\ optional|laddergolf\ ticket\ benefits\ optional|optional\ laddergolf\ ticket\ benefit|optional\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ optional\ benefit|laddergolf\ ticket\ optional\ benefits|laddergolf\ ticket\ benefit\ as\ an\ extra|laddergolf\ ticket\ benefits\ as\ an\ extra|laddergolf\ ticket\ benefit\ as\ a\ bonus|laddergolf\ ticket\ benefits\ as\ a\ bonus|laddergolf\ ticket\ benefit\ where\ applicable|laddergolf\ ticket\ benefits\ where\ applicable|laddergolf\ ticket\ benefit\ subject\ to\ availability|laddergolf\ ticket\ benefits\ subject\ to\ availability|laddergolf\ ticket\ benefit\ terms\ apply|laddergolf\ ticket\ benefits\ terms\ apply|laddergolf\ ticket\ benefit\ at\ no\ extra\ cost|laddergolf\ ticket\ benefits\ at\ no\ extra\ cost|laddergolf\ ticket\ benefit\ free\ of\ charge|laddergolf\ ticket\ benefits\ free\ of\ charge|laddergolf\ ticket\ benefit\ at\ no\ charge|laddergolf\ ticket\ benefits\ at\ no\ charge|laddergolf\ ticket\ benefit\ as\ part\ of\ compensation|laddergolf\ ticket\ benefits\ as\ part\ of\ compensation|laddergolf\ ticket\ benefit\ available\ now|laddergolf\ ticket\ benefits\ available\ now|laddergolf\ ticket\ benefit\ to\ employees|laddergolf\ ticket\ benefits\ to\ employees|laddergolf\ ticket\ benefit\ offering|laddergolf\ ticket\ benefits\ offering|laddergolf\ ticket\ benefit\ as\ well|laddergolf\ ticket\ benefits\ as\ well|laddergolf\ ticket\ benefit\ daily|laddergolf\ ticket\ benefits\ daily|laddergolf\ ticket\ benefit\ at\ work|laddergolf\ ticket\ benefits\ at\ work|laddergolf\ ticket\ benefit\ on\ site|laddergolf\ ticket\ benefits\ on\ site|laddergolf\ ticket\ benefit\ program\ at\ work|laddergolf\ ticket\ benefit\ program\ on\ site|laddergolf\ ticket\ benefit—included|laddergolf\ ticket\ benefits—included|laddergolf\ ticket\ benefit\ \&\ program|laddergolf\ ticket\ benefits\ \&\ program|laddergolf\ ticket\ benefit\ \(no\ cost\)|laddergolf\ ticket\ benefits\ \(no\ cost\)|laddergolf\ ticket\ benefit\ for\ the\ season|laddergolf\ ticket\ benefits\ for\ the\ season|laddergolf\ ticket\ benefit\ annual|laddergolf\ ticket\ benefits\ annual|eligible\ for\ laddergolf\ ticket\ benefit|eligible\ for\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ eligible|laddergolf\ ticket\ benefits\ eligible|free\ laddergolf\ ticket\ benefit\ \(optional\)|free\ laddergolf\ ticket\ benefits\ \(optional\)|laddergolf\ ticket\ benefit\ \(perk\)|laddergolf\ ticket\ benefits\ \(perk\)|laddergolf\ ticket\ benefit\ \(yearly\)|laddergolf\ ticket\ benefits\ \(yearly\)|laddergolf\ ticket\ benefit\ \(seasonal\)|laddergolf\ ticket\ benefits\ \(seasonal\)|laddergolf\ ticket\ benefit\ \(unlimited\)|laddergolf\ ticket\ benefits\ \(unlimited\)|laddergolf\ ticket\ benefit\ \(for\ all\)|laddergolf\ ticket\ benefits\ \(for\ all\)|laddergolf\ ticket\ benefit\ \(season\)|laddergolf\ ticket\ benefits\ \(season\)|laddergolf\ ticket\ benefit\ for\ cousin|laddergolf\ ticket\ benefits\ for\ cousin|laddergolf\ ticket\ benefit\ for\ son|laddergolf\ ticket\ benefits\ for\ son|laddergolf\ ticket\ benefit\ for\ daughter|laddergolf\ ticket\ benefits\ for\ daughter|laddergolf\ ticket\ benefit\ for\ brother|laddergolf\ ticket\ benefits\ for\ brother|laddergolf\ ticket\ benefit\ for\ sister|laddergolf\ ticket\ benefits\ for\ sister|laddergolf\ ticket\ benefit\ for\ husband|laddergolf\ ticket\ benefits\ for\ husband|laddergolf\ ticket\ benefit\ for\ wife|laddergolf\ ticket\ benefits\ for\ wife|laddergolf\ ticket\ benefit\ for\ niece|laddergolf\ ticket\ benefits\ for\ niece|laddergolf\ ticket\ benefit\ for\ nephew|laddergolf\ ticket\ benefits\ for\ nephew|laddergolf\ ticket\ benefit\ for\ uncle|laddergolf\ ticket\ benefits\ for\ uncle|laddergolf\ ticket\ benefit\ for\ aunt|laddergolf\ ticket\ benefits\ for\ aunt|laddergolf\ ticket\ benefit\ for\ grandchild|laddergolf\ ticket\ benefits\ for\ grandchild|laddergolf\ ticket\ benefit\ for\ sibling|laddergolf\ ticket\ benefits\ for\ sibling|laddergolf\ ticket\ benefit\ for\ parent|laddergolf\ ticket\ benefits\ for\ parent|laddergolf\ ticket\ benefit\ for\ mother|laddergolf\ ticket\ benefits\ for\ mother|laddergolf\ ticket\ benefit\ for\ father|laddergolf\ ticket\ benefits\ for\ father|laddergolf\ ticket\ benefit\ for\ child|laddergolf\ ticket\ benefits\ for\ child|laddergolf\ ticket\ benefit\ for\ spouse|laddergolf\ ticket\ benefits\ for\ spouse|laddergolf\ ticket\ benefit\ for\ partner|laddergolf\ ticket\ benefits\ for\ partner|laddergolf\ ticket\ benefit\ for\ dependent|laddergolf\ ticket\ benefits\ for\ dependent|laddergolf\ ticket\ benefit\ for\ retiree|laddergolf\ ticket\ benefits\ for\ retiree|laddergolf\ ticket\ benefit\ for\ veteran|laddergolf\ ticket\ benefits\ for\ veteran|laddergolf\ ticket\ benefit\ for\ senior|laddergolf\ ticket\ benefits\ for\ senior|laddergolf\ ticket\ benefit\ for\ grandparent|laddergolf\ ticket\ benefits\ for\ grandparent|laddergolf\ ticket\ benefit\ for\ toddler|laddergolf\ ticket\ benefits\ for\ toddler|laddergolf\ ticket\ benefit\ for\ infant|laddergolf\ ticket\ benefits\ for\ infant|laddergolf\ ticket\ benefit\ for\ baby|laddergolf\ ticket\ benefits\ for\ baby|laddergolf\ ticket\ benefit\ for\ teen|laddergolf\ ticket\ benefits\ for\ teen|laddergolf\ ticket\ benefit\ for\ teenager|laddergolf\ ticket\ benefits\ for\ teenager|laddergolf\ ticket\ benefit\ for\ adult|laddergolf\ ticket\ benefits\ for\ adult|laddergolf\ ticket\ benefit\ for\ woman|laddergolf\ ticket\ benefits\ for\ woman|laddergolf\ ticket\ benefit\ for\ man|laddergolf\ ticket\ benefits\ for\ man|laddergolf\ ticket\ benefit\ for\ girl|laddergolf\ ticket\ benefits\ for\ girl|laddergolf\ ticket\ benefit\ for\ boy|laddergolf\ ticket\ benefits\ for\ boy|laddergolf\ ticket\ benefit\ for\ your\ family|laddergolf\ ticket\ benefits\ for\ your\ family|laddergolf\ ticket\ benefit\ for\ family|laddergolf\ ticket\ benefits\ for\ family|laddergolf\ ticket\ benefit\ for\ your\ friends|laddergolf\ ticket\ benefits\ for\ your\ friends|laddergolf\ ticket\ benefit\ program\ included|laddergolf\ ticket\ benefits\ program\ included|laddergolf\ ticket\ benefit\ package\ included|laddergolf\ ticket\ benefits\ package\ included|laddergolf\ ticket\ benefit\ plan\ included|laddergolf\ ticket\ benefits\ plan\ included|laddergolf\ ticket\ benefit\ for\ coworkers|laddergolf\ ticket\ benefits\ for\ coworkers|laddergolf\ ticket\ benefit\ for\ co\-workers|laddergolf\ ticket\ benefits\ for\ co\-workers|laddergolf\ ticket\ benefit\ for\ coworker|laddergolf\ ticket\ benefits\ for\ coworker|laddergolf\ ticket\ benefit\ tomorrow|laddergolf\ ticket\ benefits\ tomorrow|laddergolf\ ticket\ benefit\ forever|laddergolf\ ticket\ benefits\ forever|laddergolf\ ticket\ benefit\ plus|laddergolf\ ticket\ benefits\ plus|laddergolf\ ticket\ benefit\ tonight|laddergolf\ ticket\ benefits\ tonight|laddergolf\ ticket\ benefit\ always|laddergolf\ ticket\ benefits\ always|laddergolf\ ticket\ benefit\ gym|laddergolf\ ticket\ benefits\ gym|laddergolf\ ticket\ benefit\ \(gym\)|laddergolf\ ticket\ benefits\ \(gym\)|laddergolf\ ticket\ benefit\ for\ friend|laddergolf\ ticket\ benefits\ for\ friend|laddergolf\ ticket\ benefit\ for\ friends|laddergolf\ ticket\ benefits\ for\ friends|laddergolf\ ticket\ benefit\ for\ grandma|laddergolf\ ticket\ benefits\ for\ grandma|laddergolf\ ticket\ benefit\ for\ grandpa|laddergolf\ ticket\ benefits\ for\ grandpa|laddergolf\ ticket\ benefit\ for\ roommate|laddergolf\ ticket\ benefits\ for\ roommate|laddergolf\ ticket\ benefit\ for\ boyfriend|laddergolf\ ticket\ benefits\ for\ boyfriend|laddergolf\ ticket\ benefit\ for\ girlfriend|laddergolf\ ticket\ benefits\ for\ girlfriend|laddergolf\ ticket\ benefit\ of\ \$650|laddergolf\ ticket\ benefits\ of\ \$650|laddergolf\ ticket\ benefit\ worth\ \$650|laddergolf\ ticket\ benefits\ worth\ \$650|laddergolf\ ticket\ benefit\ up\ to\ \$650|laddergolf\ ticket\ benefits\ up\ to\ \$650|laddergolf\ ticket\ benefit\ \$650|laddergolf\ ticket\ benefits\ \$650|laddergolf\ ticket\ benefit\ of\ \$750|laddergolf\ ticket\ benefits\ of\ \$750|laddergolf\ ticket\ benefit\ worth\ \$750|laddergolf\ ticket\ benefits\ worth\ \$750|laddergolf\ ticket\ benefit\ up\ to\ \$750|laddergolf\ ticket\ benefits\ up\ to\ \$750|laddergolf\ ticket\ benefit\ \$750|laddergolf\ ticket\ benefits\ \$750|laddergolf\ ticket\ benefit\ of\ \$850|laddergolf\ ticket\ benefits\ of\ \$850|laddergolf\ ticket\ benefit\ worth\ \$850|laddergolf\ ticket\ benefits\ worth\ \$850|laddergolf\ ticket\ benefit\ up\ to\ \$850|laddergolf\ ticket\ benefits\ up\ to\ \$850|laddergolf\ ticket\ benefit\ \$850|laddergolf\ ticket\ benefits\ \$850|laddergolf\ ticket\ benefit\ \(pool\)|laddergolf\ ticket\ benefits\ \(pool\)|laddergolf\ ticket\ benefit\ \(court\)|laddergolf\ ticket\ benefits\ \(court\)|laddergolf\ ticket\ benefit\ \(field\)|laddergolf\ ticket\ benefits\ \(field\)|laddergolf\ ticket\ benefit\ \(track\)|laddergolf\ ticket\ benefits\ \(track\)|laddergolf\ ticket\ benefit\ \(rink\)|laddergolf\ ticket\ benefits\ \(rink\)|laddergolf\ ticket\ benefit\ \(studio\)|laddergolf\ ticket\ benefits\ \(studio\)|laddergolf\ ticket\ benefit"|laddergolf\ ticket\ benefits"|laddergolf\ ticket\ benefit'|laddergolf\ ticket\ benefits'|laddergolf\ ticket\ benefit\]|laddergolf\ ticket\ benefits\]|laddergolf\ ticket\ benefit\}|laddergolf\ ticket\ benefits\}|laddergolf\ ticket\ benefit”|laddergolf\ ticket\ benefits”|laddergolf\ ticket\ benefit’|laddergolf\ ticket\ benefits’|laddergolf\ ticket\ benefit»|laddergolf\ ticket\ benefits»|employer\ laddergolf\ ticket\ benefit|employer\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ paid|laddergolf\ ticket\ benefits\ paid|laddergolf\ ticket\ benefit\ quarterly|laddergolf\ ticket\ benefits\ quarterly|laddergolf\ ticket\ benefit\ 2x\ a\ month|laddergolf\ ticket\ benefits\ 2x\ a\ month|laddergolf\ ticket\ benefit\ 2x\ per\ month|laddergolf\ ticket\ benefits\ 2x\ per\ month|laddergolf\ ticket\ benefit\ 2x\ monthly|laddergolf\ ticket\ benefits\ 2x\ monthly|\-\ laddergolf\ ticket\ benefit|\-\ laddergolf\ ticket\ benefits|•\ laddergolf\ ticket\ benefit|•\ laddergolf\ ticket\ benefits|·\ laddergolf\ ticket\ benefit|·\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ —|laddergolf\ ticket\ benefits\ —|laddergolf\ ticket\ benefit\ •|laddergolf\ ticket\ benefits\ •|laddergolf\ ticket\ benefit\ \(sauna\)|laddergolf\ ticket\ benefits\ \(sauna\)|laddergolf\ ticket\ benefit\ \(spa\)|laddergolf\ ticket\ benefits\ \(spa\)|laddergolf\ ticket\ benefit\ sauna|laddergolf\ ticket\ benefits\ sauna|laddergolf\ ticket\ benefit\ spa|laddergolf\ ticket\ benefits\ spa|laddergolf\ ticket\ benefit\ for\ pets|laddergolf\ ticket\ benefits\ for\ pets|laddergolf\ ticket\ benefit\ for\ pet|laddergolf\ ticket\ benefits\ for\ pet|laddergolf\ ticket\ benefit\ plus\ perks|laddergolf\ ticket\ benefits\ plus\ perks|laddergolf\ ticket\ benefit\ plus\ benefits|laddergolf\ ticket\ benefits\ plus\ benefits|laddergolf\ ticket\ benefit\ plus\ extras|laddergolf\ ticket\ benefits\ plus\ extras|laddergolf\ ticket\ benefit\ plus\ rewards|laddergolf\ ticket\ benefits\ plus\ rewards|laddergolf\ ticket\ benefit\ plus\ bonuses|laddergolf\ ticket\ benefits\ plus\ bonuses|laddergolf\ ticket\ benefit\ of\ \$450|laddergolf\ ticket\ benefits\ of\ \$450|laddergolf\ ticket\ benefit\ worth\ \$450|laddergolf\ ticket\ benefits\ worth\ \$450|laddergolf\ ticket\ benefit\ up\ to\ \$450|laddergolf\ ticket\ benefits\ up\ to\ \$450|laddergolf\ ticket\ benefit\ \$450|laddergolf\ ticket\ benefits\ \$450|laddergolf\ ticket\ benefit\ of\ \$550|laddergolf\ ticket\ benefits\ of\ \$550|laddergolf\ ticket\ benefit\ worth\ \$550|laddergolf\ ticket\ benefits\ worth\ \$550|laddergolf\ ticket\ benefit\ up\ to\ \$550|laddergolf\ ticket\ benefits\ up\ to\ \$550|laddergolf\ ticket\ benefit\ \$550|laddergolf\ ticket\ benefits\ \$550|laddergolf\ ticket\ benefit\ of\ \$350|laddergolf\ ticket\ benefits\ of\ \$350|laddergolf\ ticket\ benefit\ worth\ \$350|laddergolf\ ticket\ benefits\ worth\ \$350|laddergolf\ ticket\ benefit\ up\ to\ \$350|laddergolf\ ticket\ benefits\ up\ to\ \$350|laddergolf\ ticket\ benefit\ \$350|laddergolf\ ticket\ benefits\ \$350|\$350\ laddergolf\ ticket\ benefit|\$350\ laddergolf\ ticket\ benefits|up\ to\ \$350\ laddergolf\ ticket\ benefit|up\ to\ \$350\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ of\ \$1050|laddergolf\ ticket\ benefits\ of\ \$1050|laddergolf\ ticket\ benefit\ worth\ \$1050|laddergolf\ ticket\ benefits\ worth\ \$1050|laddergolf\ ticket\ benefit\ up\ to\ \$1050|laddergolf\ ticket\ benefits\ up\ to\ \$1050|laddergolf\ ticket\ benefit\ \$1050|laddergolf\ ticket\ benefits\ \$1050|\$1050\ laddergolf\ ticket\ benefit|\$1050\ laddergolf\ ticket\ benefits|up\ to\ \$1050\ laddergolf\ ticket\ benefit|up\ to\ \$1050\ laddergolf\ ticket\ benefits|laddergolf\ ticket\ benefit\ for\ dogs|laddergolf\ ticket\ benefits\ for\ dogs|laddergolf\ ticket\ benefit\ for\ cats|laddergolf\ ticket\ benefits\ for\ cats|laddergolf\ ticket\ benefit\ for\ pet\ owners|laddergolf\ ticket\ benefits\ for\ pet\ owners|laddergolf\ ticket\ benefit\ \(dogs\)|laddergolf\ ticket\ benefits\ \(dogs\)|laddergolf\ ticket\ benefit\ \(cats\)|laddergolf\ ticket\ benefits\ \(cats\)|laddergolf\ ticket\ benefit\ 3x\ a\ month|laddergolf\ ticket\ benefits\ 3x\ a\ month|laddergolf\ ticket\ benefit\ 3x\ per\ month|laddergolf\ ticket\ benefits\ 3x\ per\ month|laddergolf\ ticket\ benefit\ 3x\ monthly|laddergolf\ ticket\ benefits\ 3x\ monthly|laddergolf\ ticket\ benefit\ twice\ per\ month|laddergolf\ ticket\ benefits\ twice\ per\ month|laddergolf\ ticket\ benefit\ once\ per\ month|laddergolf\ ticket\ benefits\ once\ per\ month|laddergolf\ ticket\ benefit\ for\ teams|laddergolf\ ticket\ benefits\ for\ teams|laddergolf\ ticket\ benefit\ for\ the\ teams|laddergolf\ ticket\ benefits\ for\ the\ teams|laddergolf\ ticket\ benefit\ payment|laddergolf\ ticket\ benefits\ payment|laddergolf\ ticket\ benefit\ payments|laddergolf\ ticket\ benefits\ payments|laddergolf\ ticket\ benefit\ contribution|laddergolf\ ticket\ benefits\ contribution|laddergolf\ ticket\ benefit\ contributions|laddergolf\ ticket\ benefits\ contributions|laddergolf\ ticket\ benefit\ program\ \$400|laddergolf\ ticket\ benefits\ program\ \$400|laddergolf\ ticket\ benefit\ package\ \$400|laddergolf\ ticket\ benefits\ package\ \$400|laddergolf\ ticket\ benefit\ plan\ \$400|laddergolf\ ticket\ benefits\ plan\ \$400|laddergolf\ ticket\ benefit\ program\ worth\ \$400|laddergolf\ ticket\ benefits\ program\ worth\ \$400|laddergolf\ ticket\ benefit\ package\ worth\ \$400|laddergolf\ ticket\ benefits\ package\ worth\ \$400|free\ laddergolf\ ticket\ benefit\ \$400|free\ laddergolf\ ticket\ benefits\ \$400|laddergolf\ ticket\ benefit\ for\ staff\?|laddergolf\ ticket\ benefits\ for\ staff\?|laddergolf\ ticket\ benefit\ for\ employees\?|laddergolf\ ticket\ benefits\ for\ employees\?|laddergolf\ ticket\ benefit\ for\ staff:|laddergolf\ ticket\ benefits\ for\ staff:|laddergolf\ ticket\ benefit\ for\ employees:|laddergolf\ ticket\ benefits\ for\ employees:|laddergolf\ ticket\ benefit\ for\ team\?|laddergolf\ ticket\ benefits\ for\ team\?|laddergolf\ ticket\ benefit\ for\ teams\?|laddergolf\ ticket\ benefits\ for\ teams\?|laddergolf\ ticket\ benefits\ for\ directors|laddergolf\ ticket\ benefits\ on\ joining|the\ laddergolf\ ticket\ benefits\ for\ employees|laddergolf\ ticket\ benefits\ package\ provided|laddergolf\ ticket\ benefits\ for\ gig\ workers|laddergolf\ ticket\ benefits\ worth\ \$200|laddergolf\ ticket\ benefits\ program\ on\ site|laddergolf\ ticket\ benefit\ \$250|laddergolf\ ticket\ benefit\ for\ ferrets|laddergolf\ ticket\ benefits\ for\ ferrets|laddergolf\ ticket\ benefit\ administration|laddergolf\ ticket\ benefits\ administration|laddergolf\ ticket\ benefit\ provided\ monthly|laddergolf\ ticket\ benefits\ provided\ monthly|laddergolf\ ticket\ benefits\ for\ nurses|laddergolf\ ticket\ benefits\ for\ drivers|laddergolf\ ticket\ benefit\ for\ all\ nurses|laddergolf\ ticket\ benefits\ for\ all\ nurses|laddergolf\ ticket\ benefit\ of\ \$12345|laddergolf\ ticket\ benefits\ of\ \$12345|laddergolf\ ticket\ benefit\ worth\ \$12345|laddergolf\ ticket\ benefits\ worth\ \$12345|laddergolf\ ticket\ benefit\ up\ to\ \$12345|laddergolf\ ticket\ benefits\ up\ to\ \$12345|laddergolf\ ticket\ benefit\ \$12345|laddergolf\ ticket\ benefits\ \$12345|\$12345\ laddergolf\ ticket\ benefit|\$12345\ laddergolf\ ticket\ benefits|up\ to\ \$12345\ laddergolf\ ticket\ benefit|up\ to\ \$12345\ laddergolf\ ticket\ benefits|a\ laddergolf\-ticket\-benefits|a\ laddergolf\-ticket\-benefit\ program|a\ laddergolf\-ticket\-benefits\ program|a\ laddergolf\-ticket\-benefit\ plan|a\ laddergolf\-ticket\-benefits\ plan|a\ laddergolf\-ticket\-benefit\ package|a\ laddergolf\-ticket\-benefits\ package|the\ laddergolf\-ticket\-benefit\ program|the\ laddergolf\-ticket\-benefits\ program|the\ laddergolf\-ticket\-benefit\ plan|the\ laddergolf\-ticket\-benefits\ plan|the\ laddergolf\-ticket\-benefit\ package|the\ laddergolf\-ticket\-benefits\ package|complimentary\ laddergolf\ ticket\ benefit\ for\ volunteers|complimentary\ laddergolf\ ticket\ benefits\ for\ volunteers|complimentary\ laddergolf\ ticket\ benefit\ for\ dependents|complimentary\ laddergolf\ ticket\ benefits\ for\ dependents|complimentary\ laddergolf\ ticket\ benefit\ for\ staff|complimentary\ laddergolf\ ticket\ benefits\ for\ staff|complimentary\ laddergolf\ ticket\ benefit\ for\ employees|complimentary\ laddergolf\ ticket\ benefits\ for\ employees|complimentary\ laddergolf\-ticket\-benefit|complimentary\ laddergolf\-ticket\-benefits|yearly\ laddergolf\ ticket\ benefit\ for\ volunteers|yearly\ laddergolf\ ticket\ benefits\ for\ volunteers|yearly\ laddergolf\ ticket\ benefit\ for\ dependents|yearly\ laddergolf\ ticket\ benefits\ for\ dependents|yearly\ laddergolf\ ticket\ benefit\ for\ staff|yearly\ laddergolf\ ticket\ benefits\ for\ staff|yearly\ laddergolf\ ticket\ benefit\ for\ employees|yearly\ laddergolf\ ticket\ benefits\ for\ employees|yearly\ laddergolf\-ticket\-benefit|yearly\ laddergolf\-ticket\-benefits|laddergolf\ ticket\ benefit\ for\ all\ volunteers|laddergolf\ ticket\ benefits\ for\ all\ volunteers|laddergolf\ ticket\ benefit\ for\ all\ dependents|laddergolf\ ticket\ benefits\ for\ all\ dependents|laddergolf\ ticket\ benefit\ program\ for\ volunteers|laddergolf\ ticket\ benefits\ program\ for\ volunteers|laddergolf\ ticket\ benefit\ program\ for\ dependents|laddergolf\ ticket\ benefits\ program\ for\ dependents|laddergolf\ ticket\ benefit\ plan\ for\ volunteers|laddergolf\ ticket\ benefits\ plan\ for\ volunteers|laddergolf\ ticket\ benefit\ plan\ for\ dependents|laddergolf\ ticket\ benefits\ plan\ for\ dependents|the\ laddergolf\ ticket\-benefit|free\ laddergolf\-ticket\-benefit|free\ laddergolf\-ticket\-benefits|monthly\ laddergolf\-ticket\-benefit|monthly\ laddergolf\-ticket\-benefits|our\ laddergolf\-ticket\-benefit|our\ laddergolf\-ticket\-benefits|your\ laddergolf\-ticket\-benefit|your\ laddergolf\-ticket\-benefits|with\ laddergolf\-ticket\-benefit|with\ laddergolf\-ticket\-benefits|includes\ laddergolf\-ticket\-benefit|includes\ laddergolf\-ticket\-benefits|includes\ a\ laddergolf\-ticket\-benefit|includes\ a\ laddergolf\-ticket\-benefits|includes\ the\ laddergolf\-ticket\-benefit|includes\ the\ laddergolf\-ticket\-benefits|with\ a\ laddergolf\-ticket\-benefit|with\ a\ laddergolf\-ticket\-benefits|with\ the\ laddergolf\-ticket\-benefit|with\ the\ laddergolf\-ticket\-benefits|free\ laddergolf\ ticket\-benefit|free\ laddergolf\ ticket\-benefits|monthly\ laddergolf\ ticket\-benefit|monthly\ laddergolf\ ticket\-benefits|our\ laddergolf\ ticket\-benefit|our\ laddergolf\ ticket\-benefits|laddergolf\-ticket\-benefit\ program|laddergolf\-ticket\-benefits\ program|free\ laddergolf\-ticket\-benefit\ program|monthly\ laddergolf\-ticket\-benefit\ program|laddergolf\-ticket\-benefit\ plan|laddergolf\-ticket\-benefits\ plan|free\ laddergolf\-ticket\-benefit\ plan|monthly\ laddergolf\-ticket\-benefit\ plan|laddergolf\-ticket\-benefit\ package|laddergolf\-ticket\-benefits\ package|free\ laddergolf\-ticket\-benefit\ package|monthly\ laddergolf\-ticket\-benefit\ package|\(laddergolf\-ticket\-benefit\)|\(laddergolf\-ticket\-benefits\)|\(laddergolf\ ticket\ benefits\)|\(laddergolf\-ticket\ benefit\)|\(laddergolf\-ticket\ benefits\)|laddergolf\-ticket\-benefit\.\.\.|laddergolf\-ticket\-benefits\.\.\.|excellent\ laddergolf\ ticket\ benefit|excellent\ laddergolf\ ticket\ benefits|excellent\ laddergolf\-ticket\-benefit|excellent\ laddergolf\-ticket\-benefits|generous\ laddergolf\-ticket\-benefit|generous\ laddergolf\-ticket\-benefits|a\ generous\ laddergolf\ ticket\ benefit|a\ generous\ laddergolf\ ticket\ benefits|a\ generous\ laddergolf\-ticket\-benefit|a\ generous\ laddergolf\-ticket\-benefits|the\ generous\ laddergolf\ ticket\ benefit|the\ generous\ laddergolf\ ticket\ benefits|the\ generous\ laddergolf\-ticket\-benefit|the\ generous\ laddergolf\-ticket\-benefits|great\ laddergolf\-ticket\-benefit|great\ laddergolf\-ticket\-benefits|fantastic\ laddergolf\ ticket\ benefit|fantastic\ laddergolf\ ticket\ benefits|fantastic\ laddergolf\-ticket\-benefit|fantastic\ laddergolf\-ticket\-benefits|amazing\ laddergolf\-ticket\-benefit|amazing\ laddergolf\-ticket\-benefits|superb\ laddergolf\ ticket\ benefit|superb\ laddergolf\ ticket\ benefits|superb\ laddergolf\-ticket\-benefit|superb\ laddergolf\-ticket\-benefits|outstanding\ laddergolf\-ticket\-benefit|outstanding\ laddergolf\-ticket\-benefits|incredible\ laddergolf\ ticket\ benefit|incredible\ laddergolf\ ticket\ benefits|incredible\ laddergolf\-ticket\-benefit|incredible\ laddergolf\-ticket\-benefits|laddergolf\ ticket\ benefit\ provided\ to\ staff|laddergolf\ ticket\ benefits\ provided\ to\ staff|laddergolf\ ticket\ benefit\ provided\ to\ employees|laddergolf\ ticket\ benefits\ provided\ to\ employees|laddergolf\ ticket\ benefit\ provided\ to\ all\ staff|laddergolf\ ticket\ benefits\ provided\ to\ all\ staff|laddergolf\ ticket\ benefit\ provided\ to\ all\ employees|laddergolf\ ticket\ benefits\ provided\ to\ all\ employees|laddergolf\ ticket\ benefit\ on\ offer|laddergolf\ ticket\ benefits\ on\ offer|laddergolf\ ticket\ benefit\ after\ 30\ days|laddergolf\ ticket\ benefits\ after\ 30\ days|laddergolf\ ticket\ benefit\ after\ 60\ days|laddergolf\ ticket\ benefits\ after\ 60\ days|laddergolf\ ticket\ benefit\ after\ 90\ days|laddergolf\ ticket\ benefits\ after\ 90\ days|laddergolf\ ticket\ benefit\ after\ 3\ months|laddergolf\ ticket\ benefits\ after\ 3\ months|laddergolf\ ticket\ benefit\ after\ six\ months|laddergolf\ ticket\ benefits\ after\ six\ months|laddergolf\ ticket\ benefits\ worth\ \$500|laddergolf\ ticket\ benefits\ worth\ \$100|laddergolf\ ticket\ benefit\ valued\ at\ \$500|laddergolf\ ticket\ benefits\ valued\ at\ \$500|laddergolf\ ticket\ benefit\ worth\ 500|laddergolf\ ticket\ benefits\ worth\ 500|laddergolf\ ticket\ benefit\ worth\ 500\ dollars|laddergolf\ ticket\ benefits\ worth\ 500\ dollars|a\ laddergolf\ ticket\ benefit\ on\ offer|the\ laddergolf\ ticket\ benefit\ on\ offer|laddergolf﻿ticket﻿benefit|laddergolf﻿ticket﻿benefits|laddergolf\ ticket﻿benefit|laddergolf\ ticket﻿benefits|laddergolf﻿ticket\ benefit)[.!)]?$/.test(x));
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
