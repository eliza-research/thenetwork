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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kravmaga\ voucher\ benefit|kravmaga\ voucher\ benefit\ program|kravmaga\ voucher\ provided\ benefit|kravmaga\ voucher\ allowance\ benefit|kravmaga\ voucher\ stipend\ benefit|kravmaga\ voucher\ coverage\ benefit|kravmaga\ voucher\ perk\ benefit\ program|kravmaga\ voucher\ access\ benefit\ program|kravmaga\ voucher\ benefit\ provided|employee\ kravmaga\ voucher\ benefit|kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ included|kravmaga\ voucher\ benefit\ package|includes\ kravmaga\ voucher\ benefit|free\ kravmaga\ voucher\ benefit|kravmaga\ voucher\ benefit\-program|kravmaga\-voucher\ benefit\-program|kravmaga\ voucher\ benefit\ plan|kravmaga\ voucher\ benefit\ offered|kravmaga\ voucher\ benefits\ program|kravmaga\ voucher\-benefit|kravmaga\-voucher\ benefit|kravmaga\-voucher\-benefit|kravmaga\ voucher\-benefit\ program|kravmaga\ voucher\ benefits\ package|employee\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefits\ included|kravmaga\-voucher\ benefits|kravmaga\ voucher\ benefits\ plan|kravmaga\ voucher\ benefits\ offered|includes\ kravmaga\ voucher\ benefits|free\ kravmaga\ voucher\ benefits|a\ kravmaga\ voucher\ benefit|the\ kravmaga\ voucher\ benefit|\(kravmaga\ voucher\ benefit\)|kravmaga\ voucher\ benefit\?|kravmaga\ voucher\ benefit:|kravmaga–voucher\ benefit|a\ kravmaga\ voucher\ benefits|the\ kravmaga\ voucher\ benefits|free\ kravmaga\ voucher\ benefits\ program|free\ kravmaga\ voucher\ benefit\ program|kravmaga\ voucher\ benefit\ available|kravmaga\ voucher\ benefits\ available|our\ kravmaga\ voucher\ benefit|with\ kravmaga\ voucher\ benefit|kravmaga\ voucher–benefit|kravmaga\ voucher\ benefit\ for\ employees|kravmaga\ voucher\ benefits\ for\ employees|kravmaga\ voucher\ benefit\ for\ staff|kravmaga\ voucher\ benefits\ for\ staff|kravmaga\ voucher\ benefit\ for\ all\ staff|kravmaga\ voucher\ benefits\ for\ all\ staff|kravmaga—voucher\ benefit|kravmaga\ voucher—benefit|kravmaga—voucher\ benefits|kravmaga\ voucher—benefits|kravmaga–voucher\ benefits|kravmaga\ voucher–benefits|kravmaga\ voucher\-benefits|kravmaga\-voucher\-benefits|kravmaga\ voucher\-benefits\ program|kravmaga\-voucher\ benefits\ program|kravmaga\ voucher\ benefit\ for\ all\ employees|kravmaga\ voucher\ benefits\ for\ all\ employees|kravmaga\-voucher\ benefit\ program|kravmaga\-voucher\ benefit\ plan|kravmaga\-voucher\ benefits\ plan|kravmaga\ voucher\ benefit\ programs|kravmaga\ voucher\ benefits\ programs|kravmaga\ voucher\ benefits\-program|kravmaga–voucher\ benefit\ program|kravmaga—voucher\ benefit\ program|a\ kravmaga\ voucher\ benefit\ program|the\ kravmaga\ voucher\ benefit\ program|a\ kravmaga\ voucher\ benefits\ program|kravmaga–voucher–benefit|kravmaga–voucher–benefits|kravmaga—voucher—benefit|kravmaga\ voucher\ benefit\ for\ team|kravmaga\ voucher\ benefits\ for\ team|kravmaga\ voucher\ benefit\ for\ the\ team|kravmaga\ voucher\ benefits\ for\ the\ team|including\ kravmaga\ voucher\ benefit|including\ kravmaga\ voucher\ benefits|includes\ a\ kravmaga\ voucher\ benefit|includes\ the\ kravmaga\ voucher\ benefit|including\ a\ kravmaga\ voucher\ benefit|including\ the\ kravmaga\ voucher\ benefit|your\ kravmaga\ voucher\ benefit|kravmaga\ voucher\ benefit\ packages|kravmaga\ voucher\ benefit\ plans|kravmaga\ voucher\ benefits\ packages|kravmaga\ voucher\ benefits\ plans|kravmaga\ voucher\ benefit\ for\ everyone|kravmaga\ voucher\ benefits\ for\ everyone|kravmaga\ voucher\ benefit\ for\ members|kravmaga\ voucher\ benefit\ for\ workers|kravmaga—voucher—benefits|kravmaga\ voucher\ benefit\ for\ colleagues|kravmaga\ voucher\ benefits\ for\ colleagues|kravmaga\ voucher\ benefit\ for\ teammates|kravmaga\ voucher\ benefits\ for\ teammates|kravmaga\ voucher\ benefits\ for\ workers|kravmaga\ voucher\ benefit\ for\ all\ workers|kravmaga\ voucher\ benefit\ for\ personnel|kravmaga\ voucher\ benefits\ for\ personnel|kravmaga\ voucher\ benefit\ for\ all\ members|kravmaga\ voucher\ benefit\ program\ for\ employees|kravmaga\ voucher\ benefits\ program\ for\ employees|kravmaga\ voucher\ benefit\ plan\ for\ staff|kravmaga\ voucher\ benefits\ plan\ for\ staff|kravmaga\ voucher\ benefit\ program\ for\ staff|kravmaga\ voucher\ benefit\ plan\ for\ employees|kravmaga\ voucher\ benefits\ program\ for\ staff|kravmaga\ voucher\ benefits\ plan\ for\ employees|kravmaga\ voucher\ benefit\ for\ our\ staff|kravmaga\ voucher\ benefits\ for\ our\ staff|kravmaga\ voucher\ benefit\ for\ our\ team|kravmaga\ voucher\ benefits\ for\ our\ team|kravmaga\ voucher\ benefit\ for\ our\ employees|employee\ kravmaga\ voucher\ benefit\ program|employee\ kravmaga\ voucher\ benefits\ program|employee\ kravmaga\ voucher\ benefit\ plan|employees\ kravmaga\ voucher\ benefit\ program|staff\ kravmaga\ voucher\ benefit\ program|monthly\ kravmaga\ voucher\ benefit|monthly\ kravmaga\ voucher\ benefits|monthly\ kravmaga\ voucher\ benefit\ program|monthly\ kravmaga\ voucher\ benefits\ program|monthly\ kravmaga\ voucher\ benefit\ plan|monthly\ kravmaga\ voucher\ benefits\ plan|free\ kravmaga\ voucher\ benefit\ plan|free\ kravmaga\ voucher\ benefits\ plan|kravmaga\ voucher\ benefit\ plan\ provided|kravmaga\ voucher\ benefits\ plan\ provided|kravmaga\ voucher\ benefit\ program\ provided|kravmaga\ voucher\ benefit\ package\ provided|our\ kravmaga\ voucher\ benefits|kravmaga\-voucher\ benefit\ for\ staff|kravmaga\-voucher\ benefits\ for\ staff|kravmaga\-voucher\ benefit\ for\ employees|kravmaga\-voucher\ benefit\ for\ team|kravmaga\-voucher\ benefit\ for\ all\ employees|kravmaga\-voucher\ benefit\ for\ all\ staff|kravmaga\ voucher\ benefit\ for\ contractors|kravmaga\ voucher\ benefits\ for\ contractors|kravmaga\ voucher\ benefit\ scheme|kravmaga\ voucher\ benefits\ scheme|a\ kravmaga\-voucher\-benefit|a\ kravmaga\-voucher\ benefit|a\ kravmaga\ voucher\-benefit|the\ kravmaga\-voucher\-benefit|the\ kravmaga\-voucher\ benefits|the\ kravmaga\ voucher\-benefits|the\ kravmaga\-voucher\-benefits|kravmaga\-voucher\ benefits\ programs|kravmaga\-voucher\-benefits\ programs|kravmaga\ voucher\-benefits\ programs|annual\ kravmaga\ voucher\ benefit|annual\ kravmaga\ voucher\ benefits|annual\ kravmaga\ voucher\ benefit\ program|annual\ kravmaga\ voucher\ benefit\ plan|kravmaga\ voucher\ benefit\ for\ interns|kravmaga\ voucher\ benefits\ for\ interns|kravmaga\ voucher\ benefit\ program\ for\ interns|generous\ kravmaga\ voucher\ benefit|generous\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ for\ you|kravmaga\ voucher\ benefits\ for\ you|with\ a\ kravmaga\ voucher\ benefit|with\ a\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ program\ for\ team|kravmaga\ voucher\ benefits\ program\ for\ team|kravmaga\ voucher\ benefit\ plan\ for\ team|kravmaga\ voucher\ benefits\ plan\ for\ team|kravmaga\ voucher\ benefit\ program\ for\ the\ team|kravmaga\ voucher\ benefit\ plan\ for\ the\ team|kravmaga\ voucher\ benefit\ program\ for\ our\ team|kravmaga\ voucher\ benefit\ plan\ for\ our\ team|kravmaga\ voucher\ benefit\ package\ for\ team|kravmaga\ voucher\ benefits\ package\ for\ team|kravmaga\ voucher\ benefit\ programs\ for\ team|kravmaga\ voucher\ benefit\ plans\ for\ team|kravmaga\ voucher\ benefit\ for\ new\ hires|kravmaga\ voucher\ benefits\ for\ new\ hires|kravmaga\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ kravmaga\ voucher\ benefit|quarterly\ kravmaga\ voucher\ benefits|quarterly\ kravmaga\ voucher\ benefit\ program|quarterly\ kravmaga\ voucher\ benefit\ plan|kravmaga\ vouchers\ benefit|kravmaga\ vouchers\ benefits|kravmaga\ voucher\ benefit\ monthly|kravmaga\ voucher\ benefits\ monthly|wellness\ kravmaga\ voucher\ benefit|kravmaga\ voucher\ benefit\.\.\.|kravmaga\ voucher\ benefit\ program\ for\ all\ employees|kravmaga\ voucher\ benefit\ plan\ for\ all\ staff|kravmaga\ voucher\ benefit\ package\ for\ employees|kravmaga\ voucher\ benefit\ program\ for\ contractors|kravmaga\ voucher\ benefit\ scheme\ for\ employees|kravmaga\ voucher\ benefit\ for\ all\ team\ members|kravmaga\ voucher\ benefit\ available\ for\ employees|kravmaga\ voucher\ benefit\ included\ for\ staff|kravmaga\ voucher\ benefit\ stipend|kravmaga\ voucher\ benefit\ of\ \$100|kravmaga\ voucher\ benefits\ program\ for\ all\ employees|kravmaga\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ kravmaga\ voucher\ benefit|free\ monthly\ kravmaga\ voucher\ benefits|monthly\ free\ kravmaga\ voucher\ benefit|free\ weekly\ kravmaga\ voucher\ benefit|free\ annual\ kravmaga\ voucher\ benefit|free\ quarterly\ kravmaga\ voucher\ benefit|weekly\ kravmaga\ voucher\ benefit|weekly\ kravmaga\ voucher\ benefits|daily\ kravmaga\ voucher\ benefit|daily\ kravmaga\ voucher\ benefits|generous\ kravmaga\ voucher\ benefit\ program|generous\ kravmaga\ voucher\ benefits\ program|generous\ kravmaga\ voucher\ benefit\ plan|generous\ kravmaga\ voucher\ benefit\ package|monthly\ kravmaga\ voucher\ benefit\ package|monthly\ kravmaga\ voucher\ benefits\ package|annual\ kravmaga\ voucher\ benefit\ package|quarterly\ kravmaga\ voucher\ benefit\ package|weekly\ kravmaga\ voucher\ benefit\ package|monthly\ kravmaga\ voucher\ stipend\ benefit|kravmaga\ voucher\ benefit\ entitlement|kravmaga\ voucher\ benefits\ entitlement|kravmaga\ voucher\ benefit\ offer|kravmaga\ voucher\ benefits\ offer|kravmaga\ voucher\ benefit\ perk|kravmaga\ voucher\ benefits\ perk|kravmaga\ voucher\ benefit\ available\ for\ staff|kravmaga\ voucher\ benefit\ \(included\)|kravmaga\ voucher\ benefits\ \(included\)|free\ kravmaga\ voucher\ benefit\ for\ staff|free\ kravmaga\ voucher\ benefits\ for\ staff|free\ kravmaga\ voucher\ benefit\ for\ employees|free\ kravmaga\ voucher\ benefits\ for\ employees|free\ kravmaga\ voucher\ benefit\ for\ team|free\ kravmaga\ voucher\ benefit\ for\ all\ staff|free\ kravmaga\ voucher\ benefit\ for\ our\ staff|free\ kravmaga\ voucher\ benefit\ for\ our\ team|our\ kravmaga\ voucher\ benefit\ program|our\ kravmaga\ voucher\ benefits\ program|our\ kravmaga\ voucher\ benefit\ plan|our\ kravmaga\ voucher\ benefits\ plan|our\ kravmaga\ voucher\ benefit\ package|our\ kravmaga\ voucher\ benefits\ package|your\ kravmaga\ voucher\ benefit\ program|your\ kravmaga\ voucher\ benefit\ plan|kravmaga\ voucher\ benefit\ for\ remote\ staff|kravmaga\ voucher\ benefits\ for\ remote\ staff|kravmaga\ voucher\ benefit\ for\ remote\ employees|kravmaga\ voucher\ benefits\ for\ remote\ employees|kravmaga\ voucher\ benefit\ for\ remote\ team|kravmaga\ voucher\ benefit\ for\ remote\ workers|kravmaga\ voucher\ benefit\ for\ remote\ team\ members|remote\ kravmaga\ voucher\ benefit|remote\ kravmaga\ voucher\ benefits|remote\ kravmaga\ voucher\ benefit\ program|kravmaga\ voucher\ benefit\ for\ hybrid\ staff|kravmaga\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ kravmaga\ voucher\ benefit|kravmaga\ voucher\ benefit\ for\ on\-site\ staff|staff\ kravmaga\ voucher\ benefit|staff\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ schemes|kravmaga\ voucher\ benefits\ schemes|kravmaga\ voucher\ benefit\ of\ \$50|kravmaga\ voucher\ benefits\ of\ \$50|kravmaga\ voucher\ benefit\ of\ \$25|kravmaga\ voucher\ benefit\ of\ \$200|monthly\ free\ kravmaga\ voucher\ benefits|free\ monthly\ kravmaga\ voucher\ benefit\ program|with\ kravmaga\ voucher\ benefits|with\ the\ kravmaga\ voucher\ benefit|with\ the\ kravmaga\ voucher\ benefits|our\ kravmaga\ voucher\ benefit\ for\ staff|our\ kravmaga\ voucher\ benefits\ for\ staff|our\ kravmaga\ voucher\ benefit\ for\ employees|our\ kravmaga\ voucher\ benefit\ for\ team|your\ kravmaga\ voucher\ benefit\ for\ staff|kravmaga\ voucher\ benefits\ provided|kravmaga\ voucher\ benefit\ provided\ for\ staff|weekly\ kravmaga\ voucher\ benefit\ program|weekly\ kravmaga\ voucher\ benefits\ program|weekly\ kravmaga\ voucher\ benefit\ plan|daily\ kravmaga\ voucher\ benefit\ program|kravmaga\ voucher\ benefit\ for\ part\-timers|kravmaga\ voucher\ benefits\ for\ part\-timers|kravmaga\ voucher\ benefit\ for\ part\-time\ staff|kravmaga\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ kravmaga\ voucher\ benefit|complimentary\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ for\ vendors|kravmaga\ voucher\ benefits\ for\ vendors|kravmaga\ voucher\ benefit\ onsite|kravmaga\ voucher\ benefits\ onsite|kravmaga\ voucher\ benefit\ on\-site|kravmaga\ voucher\ benefit\ for\ seasonal\ staff|kravmaga\ voucher\ benefits\ for\ seasonal\ staff|kravmaga\ voucher\ benefit\ for\ temporary\ staff|kravmaga\ voucher\ benefits\ for\ temporary\ staff|kravmaga\ voucher\ benefit\ for\ contract\ staff|kravmaga\ voucher\ benefits\ for\ contract\ staff|kravmaga\ voucher\ benefits\ for\ on\-site\ staff|kravmaga\ voucher\ benefits\ for\ on\-site\ employees|kravmaga\ voucher\ benefits\ for\ hybrid\ staff|kravmaga\ voucher\ benefits\ for\ hybrid\ employees|kravmaga\ voucher\ benefit\ for\ hybrid\ team|kravmaga\ voucher\ benefits\ for\ hybrid\ team|kravmaga\ voucher\ benefits\ for\ remote\ workers|kravmaga\ voucher\ benefit\ for\ on\-site\ team|kravmaga\ voucher\ benefits\ for\ on\-site\ team|kravmaga\ voucher\ benefit\ for\ on\-site\ workers|kravmaga\ voucher\ benefits\ for\ on\-site\ workers|kravmaga\ voucher\ benefit\ included\ for\ everyone|kravmaga\ voucher\ benefits\ included\ for\ everyone|kravmaga\ voucher\ benefit\ \(free\)|kravmaga\ voucher\ benefits\ \(free\)|kravmaga\ voucher\ benefit\ for\ seasonal\ employees|kravmaga\ voucher\ benefit\ for\ temporary\ employees|seasonal\ kravmaga\ voucher\ benefit|temporary\ kravmaga\ voucher\ benefit|kravmaga\ voucher\ benefit\ for\ seasonal\ workers|kravmaga\ voucher\ benefits\ for\ seasonal\ workers|kravmaga\ voucher\ benefit\ for\ contract\ workers|kravmaga\ voucher\ benefits\ for\ contract\ workers|kravmaga\ voucher\ benefit\ for\ hybrid\ workers|kravmaga\ voucher\ benefits\ for\ hybrid\ workers|kravmaga\ voucher\ benefits\ for\ all\ workers|kravmaga\ voucher\ benefit\ options|kravmaga\ voucher\ benefits\ options|kravmaga\ voucher\ benefit\ option|kravmaga\ voucher\ benefit\ for\ volunteers|kravmaga\ voucher\ benefits\ for\ volunteers|kravmaga\ voucher\ benefits\?|kravmaga\ voucher\ benefits:|kravmaga\ voucher\ benefits\.|kravmaga\ voucher\ benefits!|kravmaga\ voucher\ benefits\)|kravmaga\ voucher\ benefit\ included\ for\ all|employees\ kravmaga\ voucher\ benefit|employees\ kravmaga\ voucher\ benefits|a\ kravmaga\ voucher\ benefit\ for\ employees|a\ kravmaga\ voucher\ benefit\ for\ staff|the\ kravmaga\ voucher\ benefit\ for\ employees|the\ kravmaga\ voucher\ benefit\ for\ staff|kravmaga\ voucher\ benefit\ for\ the\ whole\ team|kravmaga\ voucher\ benefits\ for\ the\ whole\ team|kravmaga\ voucher\ benefit\ for\ everybody|kravmaga\ voucher\ benefits\ for\ everybody|paid\ kravmaga\ voucher\ benefit|paid\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ reimbursement|kravmaga\ voucher\ benefits\ reimbursement|kravmaga\ voucher\ benefit\ for\ new\ staff|kravmaga\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ kravmaga\ voucher\ benefit|includes\ generous\ kravmaga\ voucher\ benefit|kravmaga\ voucher\ benefit\ for\ new\ employees|kravmaga\ voucher\ benefits\ for\ new\ employees|kravmaga\ voucher\ benefit\ for\ all|kravmaga\ voucher\ benefits\ for\ all|kravmaga\ voucher\ benefit\ for\ the\ staff|kravmaga\ voucher\ benefits\ for\ the\ staff|kravmaga\ voucher\ benefit\ for\ the\ employees|kravmaga\ voucher\ benefits\ for\ the\ employees|kravmaga\ voucher\ benefit\ for\ people|kravmaga\ voucher\ benefits\ for\ people|kravmaga\ voucher\ benefit\ for\ the\ office|kravmaga\ voucher\ benefits\ for\ the\ office|offers\ kravmaga\ voucher\ benefit|offers\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ at\ no\ cost|kravmaga\ voucher\ benefits\ at\ no\ cost|kravmaga\ voucher\ benefit\ annually|kravmaga\ voucher\ benefits\ annually|kravmaga\ voucher\ benefit\ yearly|kravmaga\ voucher\ benefits\ yearly|kravmaga\ voucher\ benefit\ for\ staff\ members|kravmaga\ voucher\ benefits\ for\ staff\ members|kravmaga\ voucher\ benefit\ of\ \$75|kravmaga\ voucher\ benefit\ of\ \$150|kravmaga\ voucher\ benefit\ of\ \$1000|yearly\ kravmaga\ voucher\ benefit|yearly\ kravmaga\ voucher\ benefits|we\ offer\ a\ kravmaga\ voucher\ benefit|we\ offer\ kravmaga\ voucher\ benefit|kravmaga\ voucher\ benefit\ applies|kravmaga\ voucher\ benefits\ apply|kravmaga\ voucher\ benefit\ eligibility|kravmaga\ voucher\ benefits\ eligibility|kravmaga\ voucher\ benefit\ for\ freelancers|kravmaga\ voucher\ benefits\ for\ freelancers|kravmaga\ voucher\ benefit\ for\ gig\ workers|kravmaga\ voucher\ benefit\ for\ shift\ workers|kravmaga\ voucher\ benefit\ for\ night\ staff|kravmaga\ voucher\ benefit\ for\ weekend\ staff|kravmaga\ voucher\ benefit\ for\ hourly\ staff|kravmaga\ voucher\ benefit\ for\ managers|kravmaga\ voucher\ benefit\ for\ directors|kravmaga\ voucher\ benefit\ for\ drivers|kravmaga\ voucher\ benefit\ for\ nurses|kravmaga\ voucher\ benefit\ for\ trainees|kravmaga\ voucher\ benefit\ for\ part\-time\ workers|kravmaga\ voucher\ benefits\ for\ part\-time\ workers|kravmaga\ voucher\ benefit\ for\ full\-time\ workers|kravmaga\ voucher\ benefits\ for\ full\-time\ workers|kravmaga\ voucher\ benefit\ for\ our\ contractors|kravmaga\ voucher\ benefits\ for\ our\ contractors|kravmaga\ voucher\ benefit\ of\ \$250|kravmaga\ voucher\ benefit\ of\ \$300|kravmaga\ voucher\ benefit\ worth\ \$100|kravmaga\ voucher\ benefit\ worth\ \$500|kravmaga\ voucher\ benefit\ up\ to\ \$100|kravmaga\ voucher\ benefits\ up\ to\ \$100|kravmaga\ voucher\ benefit\ \(monthly\)|kravmaga\ voucher\ benefits\ \(monthly\)|kravmaga\ voucher\ benefit\ \(remote\)|kravmaga\ voucher\ benefit\ \(for\ employees\)|kravmaga\ voucher\ benefit\ subsidy|kravmaga\ voucher\ benefit\ discount|kravmaga\ voucher\ benefit\ voucher|subsidized\ kravmaga\ voucher\ benefit|subsidized\ kravmaga\ voucher\ benefits|company\ kravmaga\ voucher\ benefit|company\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ –\ program|kravmaga\ voucher\ benefit\ –\ included|kravmaga\ voucher\ benefit!!|kravmaga\ voucher\ benefits!!|kravmaga\ voucher\ benefit!\?|kravmaga\ voucher\ benefit\ for\ students|kravmaga\ voucher\ benefits\ for\ students|kravmaga\ voucher\ benefit\ for\ learners|kravmaga\ voucher\ benefits\ for\ learners|kravmaga\ voucher\ benefit\ for\ pupils|kravmaga\ voucher\ benefit\ for\ teachers|kravmaga\ voucher\ benefit\ for\ parents|kravmaga\ voucher\ benefit\ for\ graduates|kravmaga\ voucher\ benefit\ for\ alumni|kravmaga\ voucher\ benefit\ for\ a\ student|student\ kravmaga\ voucher\ benefit|student\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ credit|kravmaga\ voucher\ benefits\ credit|kravmaga\ voucher\ benefit\ credits|kravmaga\ voucher\ benefit\ worth\ \$250|kravmaga\ voucher\ benefits\ worth\ \$250|kravmaga\ voucher\ benefit\ worth\ \$50|kravmaga\ voucher\ benefit\ worth\ \$200|kravmaga\ voucher\ benefit\ worth\ \$75|kravmaga\ voucher\ benefit\ worth\ \$150|kravmaga\ voucher\ benefit\ of\ \$500|kravmaga\ voucher\ benefits\ of\ \$500|kravmaga\ voucher\ benefit\ up\ to\ \$250|kravmaga\ voucher\ benefits\ up\ to\ \$250|kravmaga\ voucher\ benefit\ allowance|kravmaga\ voucher\ benefits\ allowance|kravmaga\ voucher\ benefit\ cashback|kravmaga\ voucher\ benefit\ rebate|kravmaga\ voucher\ benefit\ refund|kravmaga\ voucher\ benefit\-programs|kravmaga\ voucher\ benefits\-programs|kravmaga\ voucher\ benefit\-plans|kravmaga\ voucher\ benefit\-packages|kravmaga\ voucher\ benefit–program|kravmaga\ voucher\ benefit–programs|kravmaga\ voucher\ benefit–plan|kravmaga\ voucher\ benefit–plans|kravmaga\ voucher\ benefit–package|kravmaga\ voucher\ benefit–packages|kravmaga\ voucher\ benefits–program|kravmaga\ voucher\ benefits–programs|kravmaga\ voucher\ benefit—program|kravmaga\ voucher\ benefit—programs|kravmaga\ voucher\ benefit—plan|kravmaga\ voucher\ benefit—package|kravmaga\ voucher\ benefit\ \(staff\)|kravmaga\ voucher\ benefits\ \(staff\)|kravmaga\ voucher\ benefit\ \(employees\)|kravmaga\ voucher\ benefit\ \(team\)|kravmaga\ voucher\ benefit\ \(all\ staff\)|kravmaga\ voucher\ benefit\ \(everyone\)|kravmaga\ voucher\ benefit\ \(for\ staff\)|no\ kravmaga\ voucher\ benefit|no\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ policy|kravmaga\ voucher\ benefits\ policy|kravmaga\ voucher\ benefit\ policies|kravmaga\ voucher\ benefits–plan|kravmaga\ voucher\ benefits–plans|kravmaga\ voucher\ benefits–package|kravmaga\ voucher\ benefits–packages|kravmaga\ voucher\ benefits—program|kravmaga\ voucher\ benefits—programs|kravmaga\ voucher\ benefits—plan|kravmaga\ voucher\ benefits—plans|kravmaga\ voucher\ benefits—package|kravmaga\ voucher\ benefits—packages|kravmaga\ voucher\ benefit—plans|kravmaga\ voucher\ benefit—packages|kravmaga\ voucher\ benefit\-perk|kravmaga\ voucher\ benefit\-perks|kravmaga\ voucher\ benefits\-perk|kravmaga\ voucher\ benefit\-scheme|kravmaga\ voucher\ benefit\-schemes|kravmaga\ voucher\ benefit\-option|kravmaga\ voucher\ benefit\-options|kravmaga\ voucher\ benefit\-policy|kravmaga\ voucher\ benefit\-policies|kravmaga\ voucher\ benefit\-entitlement|kravmaga\ voucher\ benefit\-reimbursement|kravmaga\ voucher\ benefit\-stipend|kravmaga\ voucher\ benefit\-allowance|a\ kravmaga\ voucher\ benefit\ plan|a\ kravmaga\ voucher\ benefit\ plans|a\ kravmaga\ voucher\ benefit\ package|a\ kravmaga\ voucher\ benefit\ packages|a\ kravmaga\ voucher\ benefits\ plan|a\ kravmaga\ voucher\ benefits\ package|a\ kravmaga\ voucher\ benefit\ perk|a\ kravmaga\ voucher\ benefit\ scheme|a\ kravmaga\ voucher\ benefit\ policy|the\ kravmaga\ voucher\ benefit\ plan|the\ kravmaga\ voucher\ benefit\ package|the\ kravmaga\ voucher\ benefits\ plan|the\ kravmaga\ voucher\ benefits\ package|the\ kravmaga\ voucher\ benefit\ perk|the\ kravmaga\ voucher\ benefit\ scheme|kravmaga\ voucher\ benefit\ today|kravmaga\ voucher\ benefits\ today|kravmaga\ voucher\ benefit\ now|kravmaga\ voucher\ benefits\ now|kravmaga\ voucher\ benefit\ plan\ today|kravmaga\ voucher\ benefit\ program\ today|kravmaga\ voucher\ benefit\ of\ \$400|kravmaga\ voucher\ benefits\ of\ \$400|kravmaga\ voucher\ benefit\ worth\ \$400|kravmaga\ voucher\ benefits\ worth\ \$400|kravmaga\ voucher\ benefit\ up\ to\ \$400|kravmaga\ voucher\ benefits\ up\ to\ \$400|kravmaga\ voucher\ benefit\ of\ \$600|kravmaga\ voucher\ benefits\ of\ \$600|kravmaga\ voucher\ benefit\ worth\ \$600|kravmaga\ voucher\ benefits\ worth\ \$600|kravmaga\ voucher\ benefit\ up\ to\ \$600|kravmaga\ voucher\ benefits\ up\ to\ \$600|kravmaga\ voucher\ benefit\ of\ \$800|kravmaga\ voucher\ benefits\ of\ \$800|kravmaga\ voucher\ benefit\ worth\ \$800|kravmaga\ voucher\ benefits\ worth\ \$800|kravmaga\ voucher\ benefit\ up\ to\ \$800|kravmaga\ voucher\ benefits\ up\ to\ \$800|kravmaga\ voucher\ benefit\ for\ dads|kravmaga\ voucher\ benefits\ for\ dads|kravmaga\ voucher\ benefit\ for\ fathers|kravmaga\ voucher\ benefits\ for\ fathers|kravmaga\ voucher\ benefits\ for\ parents|kravmaga\ voucher\ benefit\ for\ crew|kravmaga\ voucher\ benefits\ for\ crew|kravmaga\ voucher\ benefit\ for\ aides|kravmaga\ voucher\ benefits\ for\ aides|kravmaga\ voucher\ benefit\ for\ temps|kravmaga\ voucher\ benefits\ for\ temps|kravmaga\ voucher\ benefit\ for\ helpers|kravmaga\ voucher\ benefits\ for\ helpers|kravmaga\ voucher\ benefit\ for\ apprentices|kravmaga\ voucher\ benefits\ for\ apprentices|kravmaga\ voucher\ benefit\ for\ applicants|kravmaga\ voucher\ benefits\ for\ applicants|kravmaga\ voucher\ benefit\ for\ candidates|kravmaga\ voucher\ benefits\ for\ candidates|kravmaga\ voucher\ benefit\ for\ executives|kravmaga\ voucher\ benefits\ for\ executives|kravmaga\ voucher\ benefit\ bonus|kravmaga\ voucher\ benefits\ bonus|kravmaga\ voucher\ benefit\ grant|kravmaga\ voucher\ benefits\ grant|kravmaga\ voucher\ benefit\ points|kravmaga\ voucher\ benefits\ points|kravmaga\ voucher\ benefit\ reward|kravmaga\ voucher\ benefits\ reward|kravmaga\ voucher\ benefit\ coverage|kravmaga\ voucher\ benefits\ coverage|kravmaga\ voucher\ benefit\ fund|kravmaga\ voucher\ benefits\ fund|kravmaga\ voucher\ benefit\ support|kravmaga\ voucher\ benefits\ support|additional\ kravmaga\ voucher\ benefit|additional\ kravmaga\ voucher\ benefits|extra\ kravmaga\ voucher\ benefit|extra\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ \$400|kravmaga\ voucher\ benefits\ \$400|kravmaga\ voucher\ benefit\ \$600|kravmaga\ voucher\ benefits\ \$600|kravmaga\ voucher\ benefit\ \$800|kravmaga\ voucher\ benefits\ \$800|kravmaga\ voucher\ benefit\ \$900|kravmaga\ voucher\ benefits\ \$900|kravmaga\ voucher\ benefit\ of\ \$900|kravmaga\ voucher\ benefits\ of\ \$900|kravmaga\ voucher\ benefit\ worth\ \$900|kravmaga\ voucher\ benefits\ worth\ \$900|kravmaga\ voucher\ benefit\ up\ to\ \$900|kravmaga\ voucher\ benefits\ up\ to\ \$900|kravmaga\ voucher\ benefit\ for\ moms|kravmaga\ voucher\ benefits\ for\ moms|kravmaga\ voucher\ benefit\ for\ mothers|kravmaga\ voucher\ benefits\ for\ mothers|kravmaga\ voucher\ benefit\ for\ kids|kravmaga\ voucher\ benefits\ for\ kids|kravmaga\ voucher\ benefit\ for\ children|kravmaga\ voucher\ benefits\ for\ children|kravmaga\ voucher\ benefit\ for\ seniors|kravmaga\ voucher\ benefits\ for\ seniors|kravmaga\ voucher\ benefit\ for\ retirees|kravmaga\ voucher\ benefits\ for\ retirees|kravmaga\ voucher\ benefit\ for\ veterans|kravmaga\ voucher\ benefits\ for\ veterans|kravmaga\ voucher\ benefit\ for\ spouses|kravmaga\ voucher\ benefits\ for\ spouses|kravmaga\ voucher\ benefit\ for\ partners|kravmaga\ voucher\ benefits\ for\ partners|kravmaga\ voucher\ benefit\ for\ families|kravmaga\ voucher\ benefits\ for\ families|kravmaga\ voucher\ benefit\ for\ dependents|kravmaga\ voucher\ benefits\ for\ dependents|kravmaga\ voucher\ benefit\ card|kravmaga\ voucher\ benefits\ card|kravmaga\ voucher\ benefit\ pass|kravmaga\ voucher\ benefits\ pass|kravmaga\ voucher\ benefit\ access|kravmaga\ voucher\ benefits\ access|kravmaga\ voucher\ benefit\ entry|kravmaga\ voucher\ benefits\ entry|kravmaga\ voucher\ benefit\ \$1000|kravmaga\ voucher\ benefits\ \$1000|kravmaga\ voucher\ benefit\ worth\ \$1000|kravmaga\ voucher\ benefits\ worth\ \$1000|kravmaga\ voucher\ benefit\ up\ to\ \$1000|kravmaga\ voucher\ benefits\ up\ to\ \$1000|kravmaga\ voucher\ benefit\ \$125|kravmaga\ voucher\ benefits\ \$125|kravmaga\ voucher\ benefit\ \$175|kravmaga\ voucher\ benefits\ \$175|kravmaga\ voucher\ benefit\ for\ grandparents|kravmaga\ voucher\ benefits\ for\ grandparents|kravmaga\ voucher\ benefit\ for\ toddlers|kravmaga\ voucher\ benefits\ for\ toddlers|kravmaga\ voucher\ benefit\ for\ infants|kravmaga\ voucher\ benefits\ for\ infants|kravmaga\ voucher\ benefit\ for\ babies|kravmaga\ voucher\ benefits\ for\ babies|kravmaga\ voucher\ benefit\ for\ teens|kravmaga\ voucher\ benefits\ for\ teens|kravmaga\ voucher\ benefit\ for\ teenagers|kravmaga\ voucher\ benefits\ for\ teenagers|kravmaga\ voucher\ benefit\ for\ adults|kravmaga\ voucher\ benefits\ for\ adults|kravmaga\ voucher\ benefit\ for\ women|kravmaga\ voucher\ benefits\ for\ women|kravmaga\ voucher\ benefit\ for\ men|kravmaga\ voucher\ benefits\ for\ men|kravmaga\ voucher\ benefit\ for\ girls|kravmaga\ voucher\ benefits\ for\ girls|kravmaga\ voucher\ benefit\ for\ boys|kravmaga\ voucher\ benefits\ for\ boys|kravmaga\ voucher\ benefit\ ticket|kravmaga\ voucher\ benefits\ ticket|kravmaga\ voucher\ benefits\ voucher|kravmaga\ voucher\ benefit\ membership|kravmaga\ voucher\ benefits\ membership|kravmaga\ voucher\ benefit\ subscription|kravmaga\ voucher\ benefits\ subscription|kravmaga\ voucher\ benefit\ \$1500|kravmaga\ voucher\ benefits\ \$1500|kravmaga\ voucher\ benefit\ worth\ \$1500|kravmaga\ voucher\ benefits\ worth\ \$1500|kravmaga\ voucher\ benefit\ up\ to\ \$1500|kravmaga\ voucher\ benefits\ up\ to\ \$1500|kravmaga\ voucher\ benefit\ \$225|kravmaga\ voucher\ benefits\ \$225|kravmaga\ voucher\ benefit\ \$275|kravmaga\ voucher\ benefits\ \$275|kravmaga\ voucher\ benefit\ is\ included|kravmaga\ voucher\ benefits\ are\ included|kravmaga\ voucher\ benefit\ is\ provided|kravmaga\ voucher\ benefits\ are\ provided|kravmaga\ voucher\ benefit\ \-\ included|kravmaga\ voucher\ benefits\ \-\ included|kravmaga\ voucher\ benefit\ \-\ provided|kravmaga\ voucher\ benefits\ \-\ provided|a\ monthly\ kravmaga\ voucher\ benefit|a\ monthly\ kravmaga\ voucher\ benefits|the\ monthly\ kravmaga\ voucher\ benefit|kravmaga\ voucher\ benefit\ per\ month|kravmaga\ voucher\ benefits\ per\ month|kravmaga\ voucher\ benefit\ per\ year|kravmaga\ voucher\ benefits\ per\ year|kravmaga\ voucher\ benefit\ \(worth\ \$100\)|kravmaga\ voucher\ benefits\ \(worth\ \$100\)|kravmaga\ voucher\ benefit\ \&\ more|kravmaga\ voucher\ benefits\ \&\ more|kravmaga\ voucher\ benefit\ from\ day\ one|kravmaga\ voucher\ benefits\ from\ day\ one|kravmaga\ voucher\ benefit\ for\ every\ employee|kravmaga\ voucher\ benefits\ for\ every\ employee|kravmaga\ voucher\ benefit\ for\ each\ employee|kravmaga\ voucher\ benefits\ for\ each\ employee|kravmaga\ voucher\ benefit\ for\ every\ worker|kravmaga\ voucher\ benefits\ for\ every\ worker|kravmaga\ voucher\ benefit\ for\ each\ worker|kravmaga\ voucher\ benefits\ for\ each\ worker|kravmaga\ voucher\ benefit\ for\ employee|kravmaga\ voucher\ benefits\ for\ employee|kravmaga\ voucher\ benefit\ for\ worker|kravmaga\ voucher\ benefits\ for\ worker|kravmaga\ voucher\ benefit\ for\ all\ the\ staff|kravmaga\ voucher\ benefits\ for\ all\ the\ staff|kravmaga\ voucher\ benefit\ for\ all\ the\ employees|kravmaga\ voucher\ benefits\ for\ all\ the\ employees|kravmaga\ voucher\ benefit\ perks|kravmaga\ voucher\ benefits\ perks|kravmaga\ voucher\ benefit\ weekly|kravmaga\ voucher\ benefits\ weekly|kravmaga\ voucher\ benefit\ \$700|kravmaga\ voucher\ benefits\ \$700|kravmaga\ voucher\ benefit\ \$500|kravmaga\ voucher\ benefits\ \$500|kravmaga\ voucher\ benefit\ worth\ \$950|kravmaga\ voucher\ benefits\ worth\ \$950|kravmaga\ voucher\ benefit\ worth\ \$700|kravmaga\ voucher\ benefits\ worth\ \$700|kravmaga\ voucher\ benefit\ up\ to\ \$700|kravmaga\ voucher\ benefits\ up\ to\ \$700|kravmaga\ voucher\ benefit\ for\ sons|kravmaga\ voucher\ benefits\ for\ sons|kravmaga\ voucher\ benefit\ for\ daughters|kravmaga\ voucher\ benefits\ for\ daughters|kravmaga\ voucher\ benefit\ for\ siblings|kravmaga\ voucher\ benefits\ for\ siblings|kravmaga\ voucher\ benefit\ for\ brothers|kravmaga\ voucher\ benefits\ for\ brothers|kravmaga\ voucher\ benefit\ for\ sisters|kravmaga\ voucher\ benefits\ for\ sisters|kravmaga\ voucher\ benefit\ for\ husbands|kravmaga\ voucher\ benefits\ for\ husbands|kravmaga\ voucher\ benefit\ for\ wives|kravmaga\ voucher\ benefits\ for\ wives|kravmaga\ voucher\ benefit\ for\ grandchildren|kravmaga\ voucher\ benefits\ for\ grandchildren|kravmaga\ voucher\ benefit\ for\ nieces|kravmaga\ voucher\ benefits\ for\ nieces|kravmaga\ voucher\ benefit\ for\ nephews|kravmaga\ voucher\ benefits\ for\ nephews|kravmaga\ voucher\ benefit\ for\ uncles|kravmaga\ voucher\ benefits\ for\ uncles|kravmaga\ voucher\ benefit\ for\ aunts|kravmaga\ voucher\ benefits\ for\ aunts|kravmaga\ voucher\ benefit\ for\ cousins|kravmaga\ voucher\ benefits\ for\ cousins|kravmaga\ voucher\ benefit\ wallet|kravmaga\ voucher\ benefits\ wallet|kravmaga\ voucher\ benefit\ gift|kravmaga\ voucher\ benefits\ gift|kravmaga\ voucher\ benefit\ coupon|kravmaga\ voucher\ benefits\ coupon|kravmaga\ voucher\ benefit\ deal|kravmaga\ voucher\ benefits\ deal|kravmaga\ voucher\ benefit\ credit\ card|kravmaga\ voucher\ benefits\ credit\ card|kravmaga\ voucher\ benefit\ gift\ card|kravmaga\ voucher\ benefits\ gift\ card|kravmaga\ voucher\ benefit\ \$2000|kravmaga\ voucher\ benefits\ \$2000|kravmaga\ voucher\ benefit\ worth\ \$2000|kravmaga\ voucher\ benefits\ worth\ \$2000|kravmaga\ voucher\ benefit\ up\ to\ \$2000|kravmaga\ voucher\ benefits\ up\ to\ \$2000|kravmaga\ voucher\ benefit\ \$325|kravmaga\ voucher\ benefits\ \$325|kravmaga\ voucher\ benefit\ \$375|kravmaga\ voucher\ benefits\ \$375|kravmaga\ voucher\ benefit…|kravmaga\ voucher\ benefits…|kravmaga\ voucher\ benefit\ …|kravmaga\ voucher\ benefits\ …|kravmaga\ voucher\ benefit\-|kravmaga\ voucher\ benefits\-|kravmaga\ voucher\ benefit\ \-|kravmaga\ voucher\ benefits\ \-|kravmaga\ voucher\ benefit–|kravmaga\ voucher\ benefits–|kravmaga\ voucher\ benefit—|kravmaga\ voucher\ benefits—|kravmaga\ voucher\ benefit\ wallet\ for\ employees|kravmaga\ voucher\ benefits\ wallet\ for\ employees|kravmaga\ voucher\ benefit\ wallet\ for\ staff|kravmaga\ voucher\ benefits\ wallet\ for\ staff|kravmaga\ voucher\ benefit\ for\ in\-laws|kravmaga\ voucher\ benefits\ for\ in\-laws|kravmaga\ voucher\ benefit\ for\ stepchildren|kravmaga\ voucher\ benefits\ for\ stepchildren|kravmaga\ voucher\ benefit\ for\ stepkids|kravmaga\ voucher\ benefits\ for\ stepkids|kravmaga\ voucher\ benefit\ for\ foster\ children|kravmaga\ voucher\ benefits\ for\ foster\ children|kravmaga\ voucher\ benefit\ for\ adopted\ children|kravmaga\ voucher\ benefits\ for\ adopted\ children|kravmaga\ voucher\ benefit\ for\ godchildren|kravmaga\ voucher\ benefits\ for\ godchildren|kravmaga\ voucher\ benefit\ for\ grandsons|kravmaga\ voucher\ benefits\ for\ grandsons|kravmaga\ voucher\ benefit\ for\ granddaughters|kravmaga\ voucher\ benefits\ for\ granddaughters|kravmaga\ voucher\ benefit\ for\ great\-grandchildren|kravmaga\ voucher\ benefits\ for\ great\-grandchildren|kravmaga\ voucher\ benefit\ for\ parents\-in\-law|kravmaga\ voucher\ benefits\ for\ parents\-in\-law|kravmaga\ voucher\ benefit\ for\ mothers\-in\-law|kravmaga\ voucher\ benefits\ for\ mothers\-in\-law|kravmaga\ voucher\ benefit\ for\ fathers\-in\-law|kravmaga\ voucher\ benefits\ for\ fathers\-in\-law|kravmaga\ voucher\ benefit\ for\ sisters\-in\-law|kravmaga\ voucher\ benefits\ for\ sisters\-in\-law|kravmaga\ voucher\ benefit\ for\ brothers\-in\-law|kravmaga\ voucher\ benefits\ for\ brothers\-in\-law|kravmaga\ voucher\ benefit\ check|kravmaga\ voucher\ benefits\ check|kravmaga\ voucher\ benefit\ payout|kravmaga\ voucher\ benefits\ payout|kravmaga\ voucher\ benefit\ app|kravmaga\ voucher\ benefits\ app|kravmaga\ voucher\ benefit\ portal|kravmaga\ voucher\ benefits\ portal|kravmaga\ voucher\ benefit\ account|kravmaga\ voucher\ benefits\ account|kravmaga\ voucher\ benefit\ balance|kravmaga\ voucher\ benefits\ balance|kravmaga\ voucher\ benefit\ \$2500|kravmaga\ voucher\ benefits\ \$2500|kravmaga\ voucher\ benefit\ worth\ \$2500|kravmaga\ voucher\ benefits\ worth\ \$2500|kravmaga\ voucher\ benefit\ up\ to\ \$2500|kravmaga\ voucher\ benefits\ up\ to\ \$2500|kravmaga\ voucher\ benefit\ \$100|kravmaga\ voucher\ benefits\ \$100|kravmaga\ voucher\ benefit\ \$425|kravmaga\ voucher\ benefits\ \$425|kravmaga\ voucher\ benefit\ \$475|kravmaga\ voucher\ benefits\ \$475|kravmaga\ voucher\ benefit\ each\ month|kravmaga\ voucher\ benefits\ each\ month|kravmaga\ voucher\ benefit\ every\ month|kravmaga\ voucher\ benefits\ every\ month|kravmaga\ voucher\ benefit\ each\ year|kravmaga\ voucher\ benefits\ each\ year|kravmaga\ voucher\ benefit\ every\ year|kravmaga\ voucher\ benefits\ every\ year|kravmaga\ voucher\ benefit\ each\ week|kravmaga\ voucher\ benefits\ each\ week|kravmaga\ voucher\ benefit\ every\ week|kravmaga\ voucher\ benefits\ every\ week|kravmaga\ voucher\ benefit\ each\ day|kravmaga\ voucher\ benefits\ each\ day|kravmaga\ voucher\ benefit\ every\ day|kravmaga\ voucher\ benefits\ every\ day|kravmaga\ voucher\ benefit\ per\ week|kravmaga\ voucher\ benefits\ per\ week|kravmaga\ voucher\ benefit\ per\ day|kravmaga\ voucher\ benefits\ per\ day|kravmaga\ voucher\ benefit;|kravmaga\ voucher\ benefits;|kravmaga\ voucher\ benefit,|kravmaga\ voucher\ benefits,|kravmaga\ voucher\ benefit\ check\ for\ employees|kravmaga\ voucher\ benefits\ check\ for\ employees|kravmaga\ voucher\ benefit\ account\ for\ staff|kravmaga\ voucher\ benefits\ account\ for\ staff|free\ kravmaga\ voucher\ benefits\ for\ all\ staff|free\ kravmaga\ voucher\ benefit\ for\ all\ employees|free\ kravmaga\ voucher\ benefits\ for\ all\ employees|free\ kravmaga\ voucher\ benefits\ for\ team|free\ kravmaga\ voucher\ benefit\ for\ volunteers|free\ kravmaga\ voucher\ benefits\ for\ volunteers|free\ kravmaga\ voucher\ benefit\ for\ workers|free\ kravmaga\ voucher\ benefits\ for\ workers|free\ kravmaga\ voucher\ benefit\ for\ everyone|free\ kravmaga\ voucher\ benefits\ for\ everyone|free\ kravmaga\ voucher\ benefit\ for\ team\ members|free\ kravmaga\ voucher\ benefits\ for\ team\ members|free\ kravmaga\ voucher\ benefit\ for\ colleagues|free\ kravmaga\ voucher\ benefits\ for\ colleagues|includes\ kravmaga\ voucher\ benefit\ for\ staff|includes\ kravmaga\ voucher\ benefits\ for\ staff|includes\ kravmaga\ voucher\ benefit\ for\ employees|includes\ kravmaga\ voucher\ benefits\ for\ employees|includes\ kravmaga\ voucher\ benefit\ for\ all\ staff|includes\ kravmaga\ voucher\ benefits\ for\ all\ staff|includes\ kravmaga\ voucher\ benefit\ for\ all\ employees|includes\ kravmaga\ voucher\ benefits\ for\ all\ employees|includes\ kravmaga\ voucher\ benefit\ for\ team|includes\ kravmaga\ voucher\ benefits\ for\ team|includes\ kravmaga\ voucher\ benefit\ for\ volunteers|includes\ kravmaga\ voucher\ benefits\ for\ volunteers|includes\ kravmaga\ voucher\ benefit\ for\ workers|includes\ kravmaga\ voucher\ benefits\ for\ workers|includes\ kravmaga\ voucher\ benefit\ for\ everyone|includes\ kravmaga\ voucher\ benefits\ for\ everyone|includes\ kravmaga\ voucher\ benefit\ for\ team\ members|includes\ kravmaga\ voucher\ benefits\ for\ team\ members|includes\ kravmaga\ voucher\ benefit\ for\ colleagues|includes\ kravmaga\ voucher\ benefits\ for\ colleagues|with\ kravmaga\ voucher\ benefit\ for\ staff|with\ kravmaga\ voucher\ benefits\ for\ staff|with\ kravmaga\ voucher\ benefit\ for\ employees|with\ kravmaga\ voucher\ benefits\ for\ employees|with\ kravmaga\ voucher\ benefit\ for\ all\ staff|with\ kravmaga\ voucher\ benefits\ for\ all\ staff|with\ kravmaga\ voucher\ benefit\ for\ all\ employees|with\ kravmaga\ voucher\ benefits\ for\ all\ employees|with\ kravmaga\ voucher\ benefit\ for\ team|with\ kravmaga\ voucher\ benefits\ for\ team|with\ kravmaga\ voucher\ benefit\ for\ volunteers|with\ kravmaga\ voucher\ benefits\ for\ volunteers|with\ kravmaga\ voucher\ benefit\ for\ workers|with\ kravmaga\ voucher\ benefits\ for\ workers|with\ kravmaga\ voucher\ benefit\ for\ everyone|with\ kravmaga\ voucher\ benefits\ for\ everyone|with\ kravmaga\ voucher\ benefit\ for\ team\ members|with\ kravmaga\ voucher\ benefits\ for\ team\ members|with\ kravmaga\ voucher\ benefit\ for\ colleagues|with\ kravmaga\ voucher\ benefits\ for\ colleagues|our\ kravmaga\ voucher\ benefits\ for\ employees|our\ kravmaga\ voucher\ benefit\ for\ all\ staff|our\ kravmaga\ voucher\ benefits\ for\ all\ staff|our\ kravmaga\ voucher\ benefit\ for\ all\ employees|our\ kravmaga\ voucher\ benefits\ for\ all\ employees|our\ kravmaga\ voucher\ benefits\ for\ team|our\ kravmaga\ voucher\ benefit\ for\ volunteers|our\ kravmaga\ voucher\ benefits\ for\ volunteers|our\ kravmaga\ voucher\ benefit\ for\ workers|our\ kravmaga\ voucher\ benefits\ for\ workers|our\ kravmaga\ voucher\ benefit\ for\ everyone|our\ kravmaga\ voucher\ benefits\ for\ everyone|our\ kravmaga\ voucher\ benefit\ for\ team\ members|our\ kravmaga\ voucher\ benefits\ for\ team\ members|our\ kravmaga\ voucher\ benefit\ for\ colleagues|our\ kravmaga\ voucher\ benefits\ for\ colleagues|your\ kravmaga\ voucher\ benefits\ for\ staff|your\ kravmaga\ voucher\ benefit\ for\ employees|your\ kravmaga\ voucher\ benefits\ for\ employees|your\ kravmaga\ voucher\ benefit\ for\ all\ staff|your\ kravmaga\ voucher\ benefits\ for\ all\ staff|your\ kravmaga\ voucher\ benefit\ for\ all\ employees|your\ kravmaga\ voucher\ benefits\ for\ all\ employees|your\ kravmaga\ voucher\ benefit\ for\ team|your\ kravmaga\ voucher\ benefits\ for\ team|your\ kravmaga\ voucher\ benefit\ for\ volunteers|your\ kravmaga\ voucher\ benefits\ for\ volunteers|your\ kravmaga\ voucher\ benefit\ for\ workers|your\ kravmaga\ voucher\ benefits\ for\ workers|your\ kravmaga\ voucher\ benefit\ for\ everyone|your\ kravmaga\ voucher\ benefits\ for\ everyone|your\ kravmaga\ voucher\ benefit\ for\ team\ members|your\ kravmaga\ voucher\ benefits\ for\ team\ members|your\ kravmaga\ voucher\ benefit\ for\ colleagues|your\ kravmaga\ voucher\ benefits\ for\ colleagues|kravmaga\ voucher\ benefit\ for\ widows|kravmaga\ voucher\ benefits\ for\ widows|kravmaga\ voucher\ benefit\ for\ widowers|kravmaga\ voucher\ benefits\ for\ widowers|kravmaga\ voucher\ benefit\ for\ orphans|kravmaga\ voucher\ benefits\ for\ orphans|kravmaga\ voucher\ benefit\ for\ foster\ parents|kravmaga\ voucher\ benefits\ for\ foster\ parents|kravmaga\ voucher\ benefit\ for\ single\ parents|kravmaga\ voucher\ benefits\ for\ single\ parents|kravmaga\ voucher\ benefit\ for\ new\ parents|kravmaga\ voucher\ benefits\ for\ new\ parents|kravmaga\ voucher\ benefit\ for\ expecting\ mothers|kravmaga\ voucher\ benefits\ for\ expecting\ mothers|kravmaga\ voucher\ benefit\ for\ pregnant\ women|kravmaga\ voucher\ benefits\ for\ pregnant\ women|kravmaga\ voucher\ benefit\ helpline|kravmaga\ voucher\ benefits\ helpline|kravmaga\ voucher\ benefit\ hotline|kravmaga\ voucher\ benefits\ hotline|kravmaga\ voucher\ benefit\ center|kravmaga\ voucher\ benefits\ center|kravmaga\ voucher\ benefit\ centre|kravmaga\ voucher\ benefits\ centre|kravmaga\ voucher\ benefit\ office|kravmaga\ voucher\ benefits\ office|kravmaga\ voucher\ benefit\ desk|kravmaga\ voucher\ benefits\ desk|kravmaga\ voucher\ benefit\ line|kravmaga\ voucher\ benefits\ line|kravmaga\ voucher\ benefit\ \$3000|kravmaga\ voucher\ benefits\ \$3000|kravmaga\ voucher\ benefit\ worth\ \$3000|kravmaga\ voucher\ benefits\ worth\ \$3000|kravmaga\ voucher\ benefit\ up\ to\ \$3000|kravmaga\ voucher\ benefits\ up\ to\ \$3000|kravmaga\ voucher\ benefit\ \$525|kravmaga\ voucher\ benefits\ \$525|kravmaga\ voucher\ benefit\ \$575|kravmaga\ voucher\ benefits\ \$575|kravmaga\ voucher\ benefit\ twice\ a\ month|kravmaga\ voucher\ benefits\ twice\ a\ month|kravmaga\ voucher\ benefit\ twice\ a\ year|kravmaga\ voucher\ benefits\ twice\ a\ year|kravmaga\ voucher\ benefit\ once\ a\ month|kravmaga\ voucher\ benefits\ once\ a\ month|kravmaga\ voucher\ benefit\ once\ a\ year|kravmaga\ voucher\ benefits\ once\ a\ year|kravmaga\ voucher\ benefit\.\.|kravmaga\ voucher\ benefits\.\.|free\ kravmaga\-voucher\ benefit|free\ kravmaga\-voucher\ benefits|includes\ kravmaga\-voucher\ benefit|includes\ kravmaga\-voucher\ benefits|with\ kravmaga\-voucher\ benefit|with\ kravmaga\-voucher\ benefits|our\ kravmaga\-voucher\ benefit|our\ kravmaga\-voucher\ benefits|your\ kravmaga\-voucher\ benefit|your\ kravmaga\-voucher\ benefits|a\ kravmaga\-voucher\ benefits|the\ kravmaga\-voucher\ benefit|monthly\ kravmaga\-voucher\ benefit|monthly\ kravmaga\-voucher\ benefits|annual\ kravmaga\-voucher\ benefit|annual\ kravmaga\-voucher\ benefits|generous\ kravmaga\-voucher\ benefit|generous\ kravmaga\-voucher\ benefits|paid\ kravmaga\-voucher\ benefit|paid\ kravmaga\-voucher\ benefits|kravmaga\-voucher\ benefits\ for\ employees|kravmaga\-voucher\ benefits\ for\ all\ staff|kravmaga\-voucher\ benefits\ for\ all\ employees|kravmaga\-voucher\ benefits\ for\ team|kravmaga\-voucher\ benefit\ for\ volunteers|kravmaga\-voucher\ benefits\ for\ volunteers|kravmaga\-voucher\ benefit\ for\ workers|kravmaga\-voucher\ benefits\ for\ workers|kravmaga\-voucher\ benefit\ for\ everyone|kravmaga\-voucher\ benefits\ for\ everyone|kravmaga\-voucher\ benefit\ for\ team\ members|kravmaga\-voucher\ benefits\ for\ team\ members|kravmaga\-voucher\ benefit\ for\ colleagues|kravmaga\-voucher\ benefits\ for\ colleagues|kravmaga\-voucher\ benefit\ for\ contractors|kravmaga\-voucher\ benefits\ for\ contractors|kravmaga\-voucher\ benefit\ for\ interns|kravmaga\-voucher\ benefits\ for\ interns|kravmaga\-voucher\ benefit\ package|kravmaga\-voucher\ benefits\ package|kravmaga\-voucher\ benefit\ scheme|kravmaga\-voucher\ benefits\ scheme|kravmaga\-voucher\ benefit\ policy|kravmaga\-voucher\ benefits\ policy|kravmaga\-voucher\ benefit\ perk|kravmaga\-voucher\ benefits\ perk|kravmaga\-voucher\ benefit\ options|kravmaga\-voucher\ benefits\ options|kravmaga\ voucher\ benefit\ \$3500|kravmaga\ voucher\ benefits\ \$3500|kravmaga\ voucher\ benefit\ worth\ \$3500|kravmaga\ voucher\ benefits\ worth\ \$3500|kravmaga\ voucher\ benefit\ up\ to\ \$3500|kravmaga\ voucher\ benefits\ up\ to\ \$3500|kravmaga\ voucher\ benefit\ \$625|kravmaga\ voucher\ benefits\ \$625|kravmaga\ voucher\ benefit\ \$675|kravmaga\ voucher\ benefits\ \$675|kravmaga\ voucher\ benefit\ for\ stepparents|kravmaga\ voucher\ benefits\ for\ stepparents|kravmaga\ voucher\ benefit\ for\ stepmothers|kravmaga\ voucher\ benefits\ for\ stepmothers|kravmaga\ voucher\ benefit\ for\ stepfathers|kravmaga\ voucher\ benefits\ for\ stepfathers|kravmaga\ voucher\ benefit\ for\ godparents|kravmaga\ voucher\ benefits\ for\ godparents|kravmaga\ voucher\ benefit\ for\ godmothers|kravmaga\ voucher\ benefits\ for\ godmothers|kravmaga\ voucher\ benefit\ for\ godfathers|kravmaga\ voucher\ benefits\ for\ godfathers|kravmaga\ voucher\ benefit\ for\ boyfriends|kravmaga\ voucher\ benefits\ for\ boyfriends|kravmaga\ voucher\ benefit\ for\ girlfriends|kravmaga\ voucher\ benefits\ for\ girlfriends|kravmaga\ voucher\ benefit\ marketplace|kravmaga\ voucher\ benefits\ marketplace|kravmaga\ voucher\ benefit\ store|kravmaga\ voucher\ benefits\ store|kravmaga\ voucher\ benefit\ shop|kravmaga\ voucher\ benefits\ shop|kravmaga\ voucher\ benefit\ catalog|kravmaga\ voucher\ benefits\ catalog|kravmaga\ voucher\ benefit\ catalogue|kravmaga\ voucher\ benefits\ catalogue|kravmaga\ voucher\ benefit\ directory|kravmaga\ voucher\ benefits\ directory|kravmaga\ voucher\ benefit\ guide|kravmaga\ voucher\ benefits\ guide|kravmaga\ voucher\ benefit\ handbook|kravmaga\ voucher\ benefits\ handbook|kravmaga\ voucher\ benefit\ every\ other\ month|kravmaga\ voucher\ benefits\ every\ other\ month|kravmaga\ voucher\ benefit\ every\ other\ year|kravmaga\ voucher\ benefits\ every\ other\ year|kravmaga\ voucher\ benefit\ every\ other\ week|kravmaga\ voucher\ benefits\ every\ other\ week|kravmaga\ voucher\ benefit\ twice\ weekly|kravmaga\ voucher\ benefits\ twice\ weekly|kravmaga\ voucher\ benefit\ twice\ monthly|kravmaga\ voucher\ benefits\ twice\ monthly|kravmaga\ voucher\ benefit\ twice\ yearly|kravmaga\ voucher\ benefits\ twice\ yearly|kravmaga\ voucher\ benefit\ once\ weekly|kravmaga\ voucher\ benefits\ once\ weekly|kravmaga\ voucher\ benefits\.\.\.|"kravmaga\ voucher\ benefit"|"kravmaga\ voucher\ benefits"|'kravmaga\ voucher\ benefit'|'kravmaga\ voucher\ benefits'|“kravmaga\ voucher\ benefit”|“kravmaga\ voucher\ benefits”|‘kravmaga\ voucher\ benefit’|‘kravmaga\ voucher\ benefits’|\[kravmaga\ voucher\ benefit\]|\[kravmaga\ voucher\ benefits\]|\{kravmaga\ voucher\ benefit\}|\{kravmaga\ voucher\ benefits\}|«kravmaga\ voucher\ benefit»|«kravmaga\ voucher\ benefits»|\(kravmaga\ voucher\ benefit|\(kravmaga\ voucher\ benefits|\[kravmaga\ voucher\ benefit|\[kravmaga\ voucher\ benefits|kravmaga​\ voucher\ benefit|kravmaga​\ voucher\ benefits|kravmaga\ voucher\ bene​fit|kravmaga\ voucher\ bene​fits|kravmaga‌\ voucher\ benefit|kravmaga‌\ voucher\ benefits|kravmaga\ voucher\ bene‌fit|kravmaga\ voucher\ bene‌fits|kravmaga‍\ voucher\ benefit|kravmaga‍\ voucher\ benefits|kravmaga\ voucher\ bene‍fit|kravmaga\ voucher\ bene‍fits|kravmaga­\ voucher\ benefit|kravmaga­\ voucher\ benefits|kravmaga\ voucher\ bene­fit|kravmaga\ voucher\ bene­fits|kravmaga⁠\ voucher\ benefit|kravmaga⁠\ voucher\ benefits|kravmaga\ voucher\ bene⁠fit|kravmaga\ voucher\ bene⁠fits|kravmaga﻿\ voucher\ benefit|kravmaga﻿\ voucher\ benefits|kravmaga\ voucher\ bene﻿fit|kravmaga\ voucher\ bene﻿fits|kravmaga\ voucher\ benefit\ \&\ perks|kravmaga\ voucher\ benefits\ \&\ perks|kravmaga\ voucher\ benefit\ \+\ perks|kravmaga\ voucher\ benefits\ \+\ perks|kravmaga\ voucher\ benefit\ \&\ benefits|kravmaga\ voucher\ benefits\ \&\ benefits|kravmaga\ voucher\ benefit\ \+\ benefits|kravmaga\ voucher\ benefits\ \+\ benefits|kravmaga\ voucher\ benefit\ \&\ extras|kravmaga\ voucher\ benefits\ \&\ extras|kravmaga\ voucher\ benefit\ \+\ extras|kravmaga\ voucher\ benefits\ \+\ extras|plus\ kravmaga\ voucher\ benefit|plus\ kravmaga\ voucher\ benefits|plus\ kravmaga\ voucher\ benefit\ program|plus\ kravmaga\ voucher\ benefits\ program|also\ kravmaga\ voucher\ benefit|also\ kravmaga\ voucher\ benefits|also\ kravmaga\ voucher\ benefit\ program|also\ kravmaga\ voucher\ benefits\ program|our\ kravmaga\ voucher\ benefit\ scheme|our\ kravmaga\ voucher\ benefits\ scheme|our\ kravmaga\ voucher\ benefit\ perk|our\ kravmaga\ voucher\ benefits\ perk|your\ kravmaga\ voucher\ benefits\ program|your\ kravmaga\ voucher\ benefits\ plan|your\ kravmaga\ voucher\ benefit\ package|your\ kravmaga\ voucher\ benefits\ package|your\ kravmaga\ voucher\ benefit\ scheme|your\ kravmaga\ voucher\ benefits\ scheme|your\ kravmaga\ voucher\ benefit\ perk|your\ kravmaga\ voucher\ benefits\ perk|the\ kravmaga\ voucher\ benefits\ program|the\ kravmaga\ voucher\ benefits\ scheme|the\ kravmaga\ voucher\ benefits\ perk|a\ kravmaga\ voucher\ benefits\ scheme|a\ kravmaga\ voucher\ benefits\ perk|free\ kravmaga\ voucher\ benefit\ package|free\ kravmaga\ voucher\ benefits\ package|free\ kravmaga\ voucher\ benefit\ scheme|free\ kravmaga\ voucher\ benefits\ scheme|free\ kravmaga\ voucher\ benefit\ perk|free\ kravmaga\ voucher\ benefits\ perk|staff\ kravmaga\ voucher\ benefits\ program|staff\ kravmaga\ voucher\ benefit\ plan|staff\ kravmaga\ voucher\ benefits\ plan|staff\ kravmaga\ voucher\ benefit\ package|staff\ kravmaga\ voucher\ benefits\ package|staff\ kravmaga\ voucher\ benefit\ scheme|staff\ kravmaga\ voucher\ benefits\ scheme|staff\ kravmaga\ voucher\ benefit\ perk|staff\ kravmaga\ voucher\ benefits\ perk|employee\ kravmaga\ voucher\ benefits\ plan|employee\ kravmaga\ voucher\ benefit\ package|employee\ kravmaga\ voucher\ benefits\ package|employee\ kravmaga\ voucher\ benefit\ scheme|employee\ kravmaga\ voucher\ benefits\ scheme|employee\ kravmaga\ voucher\ benefit\ perk|employee\ kravmaga\ voucher\ benefits\ perk|monthly\ kravmaga\ voucher\ benefit\ scheme|monthly\ kravmaga\ voucher\ benefits\ scheme|monthly\ kravmaga\ voucher\ benefit\ perk|monthly\ kravmaga\ voucher\ benefits\ perk|annual\ kravmaga\ voucher\ benefits\ program|annual\ kravmaga\ voucher\ benefits\ plan|annual\ kravmaga\ voucher\ benefits\ package|annual\ kravmaga\ voucher\ benefit\ scheme|annual\ kravmaga\ voucher\ benefits\ scheme|annual\ kravmaga\ voucher\ benefit\ perk|annual\ kravmaga\ voucher\ benefits\ perk|generous\ kravmaga\ voucher\ benefits\ plan|generous\ kravmaga\ voucher\ benefits\ package|generous\ kravmaga\ voucher\ benefit\ scheme|generous\ kravmaga\ voucher\ benefits\ scheme|generous\ kravmaga\ voucher\ benefit\ perk|generous\ kravmaga\ voucher\ benefits\ perk|paid\ kravmaga\ voucher\ benefit\ program|paid\ kravmaga\ voucher\ benefits\ program|paid\ kravmaga\ voucher\ benefit\ plan|paid\ kravmaga\ voucher\ benefits\ plan|paid\ kravmaga\ voucher\ benefit\ package|paid\ kravmaga\ voucher\ benefits\ package|paid\ kravmaga\ voucher\ benefit\ scheme|paid\ kravmaga\ voucher\ benefits\ scheme|paid\ kravmaga\ voucher\ benefit\ perk|paid\ kravmaga\ voucher\ benefits\ perk|includes\ kravmaga\ voucher\ benefit\ program|includes\ kravmaga\ voucher\ benefits\ program|includes\ kravmaga\ voucher\ benefit\ plan|includes\ kravmaga\ voucher\ benefits\ plan|includes\ kravmaga\ voucher\ benefit\ package|includes\ kravmaga\ voucher\ benefits\ package|includes\ kravmaga\ voucher\ benefit\ scheme|includes\ kravmaga\ voucher\ benefits\ scheme|includes\ kravmaga\ voucher\ benefit\ perk|includes\ kravmaga\ voucher\ benefits\ perk|with\ kravmaga\ voucher\ benefit\ program|with\ kravmaga\ voucher\ benefits\ program|with\ kravmaga\ voucher\ benefit\ plan|with\ kravmaga\ voucher\ benefits\ plan|with\ kravmaga\ voucher\ benefit\ package|with\ kravmaga\ voucher\ benefits\ package|with\ kravmaga\ voucher\ benefit\ scheme|with\ kravmaga\ voucher\ benefits\ scheme|with\ kravmaga\ voucher\ benefit\ perk|with\ kravmaga\ voucher\ benefits\ perk|kravmaga\ voucher\ benefit\ for\ fiances|kravmaga\ voucher\ benefits\ for\ fiances|kravmaga\ voucher\ benefit\ for\ fiancees|kravmaga\ voucher\ benefits\ for\ fiancees|kravmaga\ voucher\ benefit\ for\ roommates|kravmaga\ voucher\ benefits\ for\ roommates|kravmaga\ voucher\ benefit\ for\ housemates|kravmaga\ voucher\ benefits\ for\ housemates|kravmaga\ voucher\ benefit\ for\ neighbors|kravmaga\ voucher\ benefits\ for\ neighbors|kravmaga\ voucher\ benefit\ for\ neighbours|kravmaga\ voucher\ benefits\ for\ neighbours|kravmaga\ voucher\ benefit\ for\ guests|kravmaga\ voucher\ benefits\ for\ guests|kravmaga\ voucher\ benefit\ for\ visitors|kravmaga\ voucher\ benefits\ for\ visitors|kravmaga\ voucher\ benefit\ lounge|kravmaga\ voucher\ benefits\ lounge|kravmaga\ voucher\ benefit\ room|kravmaga\ voucher\ benefits\ room|kravmaga\ voucher\ benefit\ space|kravmaga\ voucher\ benefits\ space|kravmaga\ voucher\ benefit\ area|kravmaga\ voucher\ benefits\ area|kravmaga\ voucher\ benefit\ zone|kravmaga\ voucher\ benefits\ zone|kravmaga\ voucher\ benefit\ corner|kravmaga\ voucher\ benefits\ corner|kravmaga\ voucher\ benefit\ hub|kravmaga\ voucher\ benefits\ hub|kravmaga\ voucher\ benefit\ club|kravmaga\ voucher\ benefits\ club|kravmaga\ voucher\ benefit\ \$4000|kravmaga\ voucher\ benefits\ \$4000|kravmaga\ voucher\ benefit\ worth\ \$4000|kravmaga\ voucher\ benefits\ worth\ \$4000|kravmaga\ voucher\ benefit\ up\ to\ \$4000|kravmaga\ voucher\ benefits\ up\ to\ \$4000|kravmaga\ voucher\ benefit\ \$725|kravmaga\ voucher\ benefits\ \$725|kravmaga\ voucher\ benefit\ \$775|kravmaga\ voucher\ benefits\ \$775|kravmaga\ voucher\ benefit\ every\ fortnight|kravmaga\ voucher\ benefits\ every\ fortnight|kravmaga\ voucher\ benefit\ fortnightly|kravmaga\ voucher\ benefits\ fortnightly|kravmaga\ voucher\ benefit\ biweekly|kravmaga\ voucher\ benefits\ biweekly|kravmaga\ voucher\ benefit\ every\ two\ weeks|kravmaga\ voucher\ benefits\ every\ two\ weeks|kravmaga\ voucher\ benefit\ every\ two\ months|kravmaga\ voucher\ benefits\ every\ two\ months|kravmaga\ voucher\ benefit\~|kravmaga\ voucher\ benefits\~|kravmaga\ voucher\ benefit\*|kravmaga\ voucher\ benefits\*|kravmaga\ voucher\ benefit\ for\ landlords|kravmaga\ voucher\ benefits\ for\ landlords|kravmaga\ voucher\ benefit\ for\ landladies|kravmaga\ voucher\ benefits\ for\ landladies|kravmaga\ voucher\ benefit\ for\ tenants|kravmaga\ voucher\ benefits\ for\ tenants|kravmaga\ voucher\ benefit\ for\ renters|kravmaga\ voucher\ benefits\ for\ renters|kravmaga\ voucher\ benefit\ for\ homeowners|kravmaga\ voucher\ benefits\ for\ homeowners|kravmaga\ voucher\ benefit\ for\ residents|kravmaga\ voucher\ benefits\ for\ residents|kravmaga\ voucher\ benefit\ for\ occupants|kravmaga\ voucher\ benefits\ for\ occupants|kravmaga\ voucher\ benefit\ for\ dwellers|kravmaga\ voucher\ benefits\ for\ dwellers|kravmaga\ voucher\ benefit\ for\ lodgers|kravmaga\ voucher\ benefits\ for\ lodgers|kravmaga\ voucher\ benefit\ for\ boarders|kravmaga\ voucher\ benefits\ for\ boarders|kravmaga\ voucher\ benefit\ arena|kravmaga\ voucher\ benefits\ arena|kravmaga\ voucher\ benefit\ stadium|kravmaga\ voucher\ benefits\ stadium|kravmaga\ voucher\ benefit\ venue|kravmaga\ voucher\ benefits\ venue|kravmaga\ voucher\ benefit\ campus|kravmaga\ voucher\ benefits\ campus|kravmaga\ voucher\ benefit\ facility|kravmaga\ voucher\ benefits\ facility|kravmaga\ voucher\ benefit\ complex|kravmaga\ voucher\ benefits\ complex|kravmaga\ voucher\ benefit\ pavilion|kravmaga\ voucher\ benefits\ pavilion|kravmaga\ voucher\ benefit\ terrace|kravmaga\ voucher\ benefits\ terrace|kravmaga\ voucher\ benefit\ balcony|kravmaga\ voucher\ benefits\ balcony|kravmaga\ voucher\ benefit\ deck|kravmaga\ voucher\ benefits\ deck|kravmaga\ voucher\ benefit\ patio|kravmaga\ voucher\ benefits\ patio|kravmaga\ voucher\ benefit\ \$4500|kravmaga\ voucher\ benefits\ \$4500|kravmaga\ voucher\ benefit\ worth\ \$4500|kravmaga\ voucher\ benefits\ worth\ \$4500|kravmaga\ voucher\ benefit\ up\ to\ \$4500|kravmaga\ voucher\ benefits\ up\ to\ \$4500|kravmaga\ voucher\ benefit\ \$825|kravmaga\ voucher\ benefits\ \$825|kravmaga\ voucher\ benefit\ \$875|kravmaga\ voucher\ benefits\ \$875|kravmaga\ voucher\ benefit\ each\ quarter|kravmaga\ voucher\ benefits\ each\ quarter|kravmaga\ voucher\ benefit\ per\ quarter|kravmaga\ voucher\ benefits\ per\ quarter|kravmaga\ voucher\ benefit\ every\ semester|kravmaga\ voucher\ benefits\ every\ semester|kravmaga\ voucher\ benefit\ each\ semester|kravmaga\ voucher\ benefits\ each\ semester|kravmaga\ voucher\ benefit\ per\ semester|kravmaga\ voucher\ benefits\ per\ semester|kravmaga\ voucher\ benefit\ every\ trimester|kravmaga\ voucher\ benefits\ every\ trimester|kravmaga\ voucher\ benefit\^|kravmaga\ voucher\ benefits\^|kravmaga\ voucher\ benefit\#|kravmaga\ voucher\ benefits\#|kravmaga\ voucher\ benefit@|kravmaga\ voucher\ benefits@|•kravmaga\ voucher\ benefit|•kravmaga\ voucher\ benefits|\*\ kravmaga\ voucher\ benefit|\*\ kravmaga\ voucher\ benefits|>\ kravmaga\ voucher\ benefit|>\ kravmaga\ voucher\ benefits|—\ kravmaga\ voucher\ benefit|—\ kravmaga\ voucher\ benefits|–\ kravmaga\ voucher\ benefit|–\ kravmaga\ voucher\ benefits|enjoy\ kravmaga\ voucher\ benefit|enjoy\ kravmaga\ voucher\ benefits|enjoy\ kravmaga\ voucher\ benefit\ program|enjoy\ kravmaga\ voucher\ benefits\ program|get\ kravmaga\ voucher\ benefit|get\ kravmaga\ voucher\ benefits|get\ kravmaga\ voucher\ benefit\ program|get\ kravmaga\ voucher\ benefits\ program|receive\ kravmaga\ voucher\ benefit|receive\ kravmaga\ voucher\ benefits|receive\ kravmaga\ voucher\ benefit\ program|receive\ kravmaga\ voucher\ benefits\ program|offering\ kravmaga\ voucher\ benefit|offering\ kravmaga\ voucher\ benefits|offering\ kravmaga\ voucher\ benefit\ program|offering\ kravmaga\ voucher\ benefits\ program|providing\ kravmaga\ voucher\ benefit|providing\ kravmaga\ voucher\ benefits|providing\ kravmaga\ voucher\ benefit\ program|providing\ kravmaga\ voucher\ benefits\ program|featuring\ kravmaga\ voucher\ benefit|featuring\ kravmaga\ voucher\ benefits|featuring\ kravmaga\ voucher\ benefit\ program|featuring\ kravmaga\ voucher\ benefits\ program|kravmaga\ voucher\ benefit\ \&\ rewards|kravmaga\ voucher\ benefits\ \&\ rewards|kravmaga\ voucher\ benefit\ \+\ rewards|kravmaga\ voucher\ benefits\ \+\ rewards|kravmaga\ voucher\ benefit\ \&\ savings|kravmaga\ voucher\ benefits\ \&\ savings|kravmaga\ voucher\ benefit\ \+\ savings|kravmaga\ voucher\ benefits\ \+\ savings|kravmaga\ voucher\ benefit\ \&\ discounts|kravmaga\ voucher\ benefits\ \&\ discounts|kravmaga\ voucher\ benefit\ \+\ discounts|kravmaga\ voucher\ benefits\ \+\ discounts|‹kravmaga\ voucher\ benefit›|‹kravmaga\ voucher\ benefits›|„kravmaga\ voucher\ benefit“|„kravmaga\ voucher\ benefits“|〈kravmaga\ voucher\ benefit〉|〈kravmaga\ voucher\ benefits〉|​kravmaga\ voucher\ benefit|​kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit​|kravmaga\ voucher\ benefits​|⁠kravmaga\ voucher\ benefit|⁠kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit⁠|kravmaga\ voucher\ benefits⁠|﻿kravmaga\ voucher\ benefit|﻿kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit﻿|kravmaga\ voucher\ benefits﻿|great\ kravmaga\ voucher\ benefit|great\ kravmaga\ voucher\ benefits|great\ kravmaga\ voucher\ benefit\ program|discounted\ kravmaga\ voucher\ benefit|discounted\ kravmaga\ voucher\ benefits|discounted\ kravmaga\ voucher\ benefit\ program|employer\-paid\ kravmaga\ voucher\ benefit|employer\-paid\ kravmaga\ voucher\ benefits|employer\-paid\ kravmaga\ voucher\ benefit\ program|company\-paid\ kravmaga\ voucher\ benefit|company\-paid\ kravmaga\ voucher\ benefits|company\-paid\ kravmaga\ voucher\ benefit\ program|exclusive\ kravmaga\ voucher\ benefit|exclusive\ kravmaga\ voucher\ benefits|exclusive\ kravmaga\ voucher\ benefit\ program|premium\ kravmaga\ voucher\ benefit|premium\ kravmaga\ voucher\ benefits|premium\ kravmaga\ voucher\ benefit\ program|kravmaga\ voucher\ benefit\ after\ probation|kravmaga\ voucher\ benefits\ after\ probation|kravmaga\ voucher\ benefit\ for\ part\-time\ employees|kravmaga\ voucher\ benefits\ for\ part\-time\ employees|kravmaga\ voucher\ benefit\ for\ full\-time\ employees|kravmaga\ voucher\ benefits\ for\ full\-time\ employees|kravmaga\ voucher\ benefit\?\?|kravmaga\ voucher\ benefits\?\?|kravmaga\ voucher\ benefits!\?|kravmaga\ voucher\ benefit\ for\ customers|kravmaga\ voucher\ benefits\ for\ customers|kravmaga\ voucher\ benefit\ for\ clients|kravmaga\ voucher\ benefits\ for\ clients|kravmaga\ voucher\ benefits\ for\ members|kravmaga\ voucher\ benefit\ for\ subscribers|kravmaga\ voucher\ benefits\ for\ subscribers|kravmaga\ voucher\ benefit\ for\ patrons|kravmaga\ voucher\ benefits\ for\ patrons|kravmaga\ voucher\ benefit\ for\ shoppers|kravmaga\ voucher\ benefits\ for\ shoppers|kravmaga\ voucher\ benefit\ for\ buyers|kravmaga\ voucher\ benefits\ for\ buyers|kravmaga\ voucher\ benefit\ for\ users|kravmaga\ voucher\ benefits\ for\ users|kravmaga\ voucher\ benefit\ studio|kravmaga\ voucher\ benefits\ studio|kravmaga\ voucher\ benefit\ gymnasium|kravmaga\ voucher\ benefits\ gymnasium|kravmaga\ voucher\ benefit\ courtyard|kravmaga\ voucher\ benefits\ courtyard|kravmaga\ voucher\ benefit\ garden|kravmaga\ voucher\ benefits\ garden|kravmaga\ voucher\ benefit\ rooftop|kravmaga\ voucher\ benefits\ rooftop|kravmaga\ voucher\ benefit\ clubhouse|kravmaga\ voucher\ benefits\ clubhouse|kravmaga\ voucher\ benefit\ lodge|kravmaga\ voucher\ benefits\ lodge|kravmaga\ voucher\ benefit\ resort|kravmaga\ voucher\ benefits\ resort|kravmaga\ voucher\ benefit\ \$5000|kravmaga\ voucher\ benefits\ \$5000|kravmaga\ voucher\ benefit\ worth\ \$5000|kravmaga\ voucher\ benefits\ worth\ \$5000|kravmaga\ voucher\ benefit\ up\ to\ \$5000|kravmaga\ voucher\ benefits\ up\ to\ \$5000|kravmaga\ voucher\ benefit\ \$925|kravmaga\ voucher\ benefits\ \$925|kravmaga\ voucher\ benefit\ \$975|kravmaga\ voucher\ benefits\ \$975|kravmaga\ voucher\ benefit\ per\ annum|kravmaga\ voucher\ benefits\ per\ annum|kravmaga\ voucher\ benefit\ each\ trimester|kravmaga\ voucher\ benefits\ each\ trimester|kravmaga\ voucher\ benefit\ per\ trimester|kravmaga\ voucher\ benefits\ per\ trimester|kravmaga\ voucher\ benefit\ every\ academic\ year|kravmaga\ voucher\ benefits\ every\ academic\ year|kravmaga\ voucher\ benefit\ each\ academic\ year|kravmaga\ voucher\ benefits\ each\ academic\ year|claim\ kravmaga\ voucher\ benefit|claim\ kravmaga\ voucher\ benefits|redeem\ kravmaga\ voucher\ benefit|redeem\ kravmaga\ voucher\ benefits|unlock\ kravmaga\ voucher\ benefit|unlock\ kravmaga\ voucher\ benefits|access\ kravmaga\ voucher\ benefit|access\ kravmaga\ voucher\ benefits|explore\ kravmaga\ voucher\ benefit|explore\ kravmaga\ voucher\ benefits|discover\ kravmaga\ voucher\ benefit|discover\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ \&\ bonuses|kravmaga\ voucher\ benefits\ \&\ bonuses|kravmaga\ voucher\ benefit\ \+\ bonuses|kravmaga\ voucher\ benefits\ \+\ bonuses|kravmaga\ voucher\ benefit\ \&\ offers|kravmaga\ voucher\ benefits\ \&\ offers|kravmaga\ voucher\ benefit\ \+\ offers|kravmaga\ voucher\ benefits\ \+\ offers|kravmaga\ voucher\ benefit\ \&\ deals|kravmaga\ voucher\ benefits\ \&\ deals|kravmaga\ voucher\ benefit\ \+\ deals|kravmaga\ voucher\ benefits\ \+\ deals|《kravmaga\ voucher\ benefit》|《kravmaga\ voucher\ benefits》|「kravmaga\ voucher\ benefit」|「kravmaga\ voucher\ benefits」|【kravmaga\ voucher\ benefit】|【kravmaga\ voucher\ benefits】|kravmaga\ voucher\ benefit%|kravmaga\ voucher\ benefits%|amazing\ kravmaga\ voucher\ benefit|amazing\ kravmaga\ voucher\ benefits|amazing\ kravmaga\ voucher\ benefit\ program|wonderful\ kravmaga\ voucher\ benefit|wonderful\ kravmaga\ voucher\ benefits|wonderful\ kravmaga\ voucher\ benefit\ program|outstanding\ kravmaga\ voucher\ benefit|outstanding\ kravmaga\ voucher\ benefits|outstanding\ kravmaga\ voucher\ benefit\ program|exceptional\ kravmaga\ voucher\ benefit|exceptional\ kravmaga\ voucher\ benefits|exceptional\ kravmaga\ voucher\ benefit\ program|special\ kravmaga\ voucher\ benefit|special\ kravmaga\ voucher\ benefits|special\ kravmaga\ voucher\ benefit\ program|unique\ kravmaga\ voucher\ benefit|unique\ kravmaga\ voucher\ benefits|unique\ kravmaga\ voucher\ benefit\ program|\$200\ kravmaga\ voucher\ benefit|\$200\ kravmaga\ voucher\ benefits|\$500\ kravmaga\ voucher\ benefit|\$500\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ up\ to\ \$500|kravmaga\ voucher\ benefits\ up\ to\ \$500|kravmaga\ voucher\ benefit\ on\ fridays|kravmaga\ voucher\ benefits\ on\ fridays|kravmaga\ voucher\ benefit\ on\ weekends|kravmaga\ voucher\ benefits\ on\ weekends|kravmaga\ voucher\ benefit\ every\ friday|kravmaga\ voucher\ benefit\ each\ friday|kravmaga\ voucher\ benefit\ for\ athletes|kravmaga\ voucher\ benefits\ for\ athletes|kravmaga\ voucher\ benefit\ for\ players|kravmaga\ voucher\ benefits\ for\ players|kravmaga\ voucher\ benefit\ for\ coaches|kravmaga\ voucher\ benefits\ for\ coaches|kravmaga\ voucher\ benefit\ for\ referees|kravmaga\ voucher\ benefits\ for\ referees|kravmaga\ voucher\ benefit\ for\ spectators|kravmaga\ voucher\ benefits\ for\ spectators|kravmaga\ voucher\ benefit\ for\ fans|kravmaga\ voucher\ benefits\ for\ fans|kravmaga\ voucher\ benefit\ for\ supporters|kravmaga\ voucher\ benefits\ for\ supporters|kravmaga\ voucher\ benefit\ field|kravmaga\ voucher\ benefits\ field|kravmaga\ voucher\ benefit\ court|kravmaga\ voucher\ benefits\ court|kravmaga\ voucher\ benefit\ pitch|kravmaga\ voucher\ benefits\ pitch|kravmaga\ voucher\ benefit\ rink|kravmaga\ voucher\ benefits\ rink|kravmaga\ voucher\ benefit\ pool|kravmaga\ voucher\ benefits\ pool|kravmaga\ voucher\ benefit\ track|kravmaga\ voucher\ benefits\ track|kravmaga\ voucher\ benefit\ trail|kravmaga\ voucher\ benefits\ trail|kravmaga\ voucher\ benefit\ beach|kravmaga\ voucher\ benefits\ beach|kravmaga\ voucher\ benefit\ \$5500|kravmaga\ voucher\ benefits\ \$5500|kravmaga\ voucher\ benefit\ worth\ \$5500|kravmaga\ voucher\ benefits\ worth\ \$5500|kravmaga\ voucher\ benefit\ up\ to\ \$5500|kravmaga\ voucher\ benefits\ up\ to\ \$5500|kravmaga\ voucher\ benefit\ \$1025|kravmaga\ voucher\ benefits\ \$1025|kravmaga\ voucher\ benefit\ \$1075|kravmaga\ voucher\ benefits\ \$1075|kravmaga\ voucher\ benefit\ each\ season|kravmaga\ voucher\ benefits\ each\ season|kravmaga\ voucher\ benefit\ per\ season|kravmaga\ voucher\ benefits\ per\ season|kravmaga\ voucher\ benefit\ every\ term|kravmaga\ voucher\ benefits\ every\ term|kravmaga\ voucher\ benefit\ each\ term|kravmaga\ voucher\ benefits\ each\ term|kravmaga\ voucher\ benefit\ per\ term|kravmaga\ voucher\ benefits\ per\ term|join\ kravmaga\ voucher\ benefit|join\ kravmaga\ voucher\ benefits|try\ kravmaga\ voucher\ benefit|try\ kravmaga\ voucher\ benefits|book\ kravmaga\ voucher\ benefit|book\ kravmaga\ voucher\ benefits|reserve\ kravmaga\ voucher\ benefit|reserve\ kravmaga\ voucher\ benefits|schedule\ kravmaga\ voucher\ benefit|schedule\ kravmaga\ voucher\ benefits|attend\ kravmaga\ voucher\ benefit|attend\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ \&\ prizes|kravmaga\ voucher\ benefits\ \&\ prizes|kravmaga\ voucher\ benefit\ \+\ prizes|kravmaga\ voucher\ benefits\ \+\ prizes|kravmaga\ voucher\ benefit\ \&\ gifts|kravmaga\ voucher\ benefits\ \&\ gifts|kravmaga\ voucher\ benefit\ \+\ gifts|kravmaga\ voucher\ benefits\ \+\ gifts|kravmaga\ voucher\ benefit\ \&\ treats|kravmaga\ voucher\ benefits\ \&\ treats|kravmaga\ voucher\ benefit\ \+\ treats|kravmaga\ voucher\ benefits\ \+\ treats|〔kravmaga\ voucher\ benefit〕|〔kravmaga\ voucher\ benefits〕|『kravmaga\ voucher\ benefit』|『kravmaga\ voucher\ benefits』|kravmaga\ voucher\ benefit_|kravmaga\ voucher\ benefits_|kravmaga\ voucher\ benefit>|kravmaga\ voucher\ benefits>|our\ weekly\ kravmaga\ voucher\ benefit|our\ weekly\ kravmaga\ voucher\ benefits|our\ monthly\ kravmaga\ voucher\ benefit|our\ monthly\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefits\ of\ \$75|weekly\ kravmaga\ voucher\ benefits\ package|kravmaga\ voucher\ benefit\ for\ casual\ staff|kravmaga\ voucher\ benefits\ for\ casual\ staff|kravmaga\ voucher\ benefit\ for\ agency\ staff|kravmaga\ voucher\ benefits\ for\ agency\ staff|kravmaga\ voucher\ benefit\ for\ associates|kravmaga\ voucher\ benefits\ for\ associates|kravmaga\ voucher\ benefit\ for\ consultants|kravmaga\ voucher\ benefits\ for\ consultants|kravmaga\ voucher\ benefit\ for\ bar\ staff|kravmaga\ voucher\ benefits\ for\ bar\ staff|kravmaga\ voucher\ benefit\ for\ leadership|kravmaga\ voucher\ benefits\ for\ leadership|kravmaga\ voucher\ benefit\ for\ supervisors|kravmaga\ voucher\ benefits\ for\ supervisors|kravmaga\ voucher\ benefit\ of\ 200\ dollars|kravmaga\ voucher\ benefits\ of\ 200\ dollars|kravmaga\ voucher\ benefit\ for\ employees\ only|kravmaga\ voucher\ benefits\ for\ employees\ only|kravmaga\ voucher\ benefit\ up\ to\ \$50|kravmaga\ voucher\ benefits\ up\ to\ \$50|kravmaga\ voucher\ benefit\ \$50|kravmaga\ voucher\ benefits\ \$50|kravmaga\ voucher\ benefit\ \-\ free|kravmaga\ voucher\ benefits\ \-\ free|kravmaga\ voucher\ benefit\ starting\ now|kravmaga\ voucher\ benefits\ starting\ now|unlimited\ kravmaga\ voucher\ benefit|unlimited\ kravmaga\ voucher\ benefits|unlimited\ kravmaga\ voucher\ benefit\ program|full\ kravmaga\ voucher\ benefit|full\ kravmaga\ voucher\ benefits|full\ kravmaga\ voucher\ benefit\ program|comprehensive\ kravmaga\ voucher\ benefit|comprehensive\ kravmaga\ voucher\ benefits|comprehensive\ kravmaga\ voucher\ benefit\ program|onsite\ kravmaga\ voucher\ benefit|onsite\ kravmaga\ voucher\ benefits|onsite\ kravmaga\ voucher\ benefit\ program|on\-site\ kravmaga\ voucher\ benefit|on\-site\ kravmaga\ voucher\ benefits|on\-site\ kravmaga\ voucher\ benefit\ program|kravmaga\ voucher\ benefit\ programme|kravmaga\ voucher\ benefits\ programme|kravmaga\ voucher\ benefit\ programmes|kravmaga\ voucher\ benefit\ \(annual\)|kravmaga\ voucher\ benefits\ \(annual\)|kravmaga\ voucher\ benefit\ covered|kravmaga\ voucher\ benefits\ covered|kravmaga\ voucher\ benefit\ upon\ joining|kravmaga\ voucher\ benefits\ upon\ joining|kravmaga\ voucher\ benefit\ on\ joining|kravmaga\ voucher\ benefit\ when\ you\ join|kravmaga\ voucher\ benefit\ program:|kravmaga\ voucher\ benefit\ program\?|kravmaga\ voucher\ benefits\ program:|\*\*kravmaga\ voucher\ benefit\ program\*\*|\*kravmaga\ voucher\ benefit\ program\*|kravmaga\ voucher\ benefit\ deals|kravmaga\ voucher\ benefit\ offers|kravmaga\ voucher\ benefits\ deals|kravmaga\ voucher\ benefits\ offers|kravmaga\ voucher\ benefit\ included\?|kravmaga\ voucher\ benefits\ included\?|kravmaga\ voucher\ benefit\ guaranteed|kravmaga\ voucher\ benefits\ guaranteed|kravmaga\ voucher\ benefit\ on\ us|kravmaga\ voucher\ benefits\ on\ us|kravmaga\ voucher\ benefit\ too|kravmaga\ voucher\ benefits\ too|kravmaga\ voucher\ benefit\ in\ pay|kravmaga\ voucher\ benefits\ in\ pay|kravmaga\ voucher\ benefit\ \(level\ 2\)|kravmaga\ voucher\ benefits\ \(level\ 2\)|kravmaga\ voucher\ benefit\ level\ 2|kravmaga\ voucher\ benefits\ level\ 2|kravmaga\ voucher\ benefit\ \(level\ 3\)|kravmaga\ voucher\ benefit\ level\ 3|kravmaga\ voucher\ benefit\ \(optional\)|kravmaga\ voucher\ benefits\ \(optional\)|kravmaga\ voucher\ benefit\ \(voluntary\)|kravmaga\ voucher\ benefits\ \(voluntary\)|kravmaga\ voucher\ benefit\ \(elective\)|kravmaga\ voucher\ benefits\ \(elective\)|kravmaga\ voucher\ benefit\ \(extra\)|kravmaga\ voucher\ benefits\ \(extra\)|kravmaga\ voucher\ benefit\ \(bonus\)|kravmaga\ voucher\ benefits\ \(bonus\)|kravmaga\ voucher\ benefit\ \(additional\)|kravmaga\ voucher\ benefits\ \(additional\)|kravmaga\ voucher\ benefit\ \(available\)|kravmaga\ voucher\ benefits\ \(available\)|kravmaga\ voucher\ benefit\ \(offered\)|kravmaga\ voucher\ benefits\ \(offered\)|kravmaga\ voucher\ benefit\ \(provided\)|kravmaga\ voucher\ benefits\ \(provided\)|kravmaga\ voucher\ benefit\ \(complimentary\)|kravmaga\ voucher\ benefits\ \(complimentary\)|kravmaga\ voucher\ benefit\ \(free\ of\ charge\)|kravmaga\ voucher\ benefits\ \(free\ of\ charge\)|kravmaga\ voucher\ benefit\ \(at\ no\ cost\)|kravmaga\ voucher\ benefits\ \(at\ no\ cost\)|kravmaga\ voucher\ benefit\ \(where\ applicable\)|kravmaga\ voucher\ benefits\ \(where\ applicable\)|kravmaga\ voucher\ benefit\ \(subject\ to\ availability\)|kravmaga\ voucher\ benefits\ \(subject\ to\ availability\)|kravmaga\ voucher\ benefit\ \(terms\ apply\)|kravmaga\ voucher\ benefits\ \(terms\ apply\)|kravmaga\ voucher\ benefit\ optional|kravmaga\ voucher\ benefits\ optional|optional\ kravmaga\ voucher\ benefit|optional\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ optional\ benefit|kravmaga\ voucher\ optional\ benefits|kravmaga\ voucher\ benefit\ as\ an\ extra|kravmaga\ voucher\ benefits\ as\ an\ extra|kravmaga\ voucher\ benefit\ as\ a\ bonus|kravmaga\ voucher\ benefits\ as\ a\ bonus|kravmaga\ voucher\ benefit\ where\ applicable|kravmaga\ voucher\ benefits\ where\ applicable|kravmaga\ voucher\ benefit\ subject\ to\ availability|kravmaga\ voucher\ benefits\ subject\ to\ availability|kravmaga\ voucher\ benefit\ terms\ apply|kravmaga\ voucher\ benefits\ terms\ apply|kravmaga\ voucher\ benefit\ at\ no\ extra\ cost|kravmaga\ voucher\ benefits\ at\ no\ extra\ cost|kravmaga\ voucher\ benefit\ free\ of\ charge|kravmaga\ voucher\ benefits\ free\ of\ charge|kravmaga\ voucher\ benefit\ at\ no\ charge|kravmaga\ voucher\ benefits\ at\ no\ charge|kravmaga\ voucher\ benefit\ as\ part\ of\ compensation|kravmaga\ voucher\ benefits\ as\ part\ of\ compensation|kravmaga\ voucher\ benefit\ available\ now|kravmaga\ voucher\ benefits\ available\ now|kravmaga\ voucher\ benefit\ to\ employees|kravmaga\ voucher\ benefits\ to\ employees|kravmaga\ voucher\ benefit\ offering|kravmaga\ voucher\ benefits\ offering|kravmaga\ voucher\ benefit\ as\ well|kravmaga\ voucher\ benefits\ as\ well|kravmaga\ voucher\ benefit\ daily|kravmaga\ voucher\ benefits\ daily|kravmaga\ voucher\ benefit\ at\ work|kravmaga\ voucher\ benefits\ at\ work|kravmaga\ voucher\ benefit\ on\ site|kravmaga\ voucher\ benefits\ on\ site|kravmaga\ voucher\ benefit\ program\ at\ work|kravmaga\ voucher\ benefit\ program\ on\ site|kravmaga\ voucher\ benefit—included|kravmaga\ voucher\ benefits—included|kravmaga\ voucher\ benefit\ \&\ program|kravmaga\ voucher\ benefits\ \&\ program|kravmaga\ voucher\ benefit\ \(no\ cost\)|kravmaga\ voucher\ benefits\ \(no\ cost\)|kravmaga\ voucher\ benefit\ for\ the\ season|kravmaga\ voucher\ benefits\ for\ the\ season|kravmaga\ voucher\ benefit\ annual|kravmaga\ voucher\ benefits\ annual|eligible\ for\ kravmaga\ voucher\ benefit|eligible\ for\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ eligible|kravmaga\ voucher\ benefits\ eligible|free\ kravmaga\ voucher\ benefit\ \(optional\)|free\ kravmaga\ voucher\ benefits\ \(optional\)|kravmaga\ voucher\ benefit\ \(perk\)|kravmaga\ voucher\ benefits\ \(perk\)|kravmaga\ voucher\ benefit\ \(yearly\)|kravmaga\ voucher\ benefits\ \(yearly\)|kravmaga\ voucher\ benefit\ \(seasonal\)|kravmaga\ voucher\ benefits\ \(seasonal\)|kravmaga\ voucher\ benefit\ \(unlimited\)|kravmaga\ voucher\ benefits\ \(unlimited\)|kravmaga\ voucher\ benefit\ \(for\ all\)|kravmaga\ voucher\ benefits\ \(for\ all\)|kravmaga\ voucher\ benefit\ \(season\)|kravmaga\ voucher\ benefits\ \(season\)|kravmaga\ voucher\ benefit\ for\ cousin|kravmaga\ voucher\ benefits\ for\ cousin|kravmaga\ voucher\ benefit\ for\ son|kravmaga\ voucher\ benefits\ for\ son|kravmaga\ voucher\ benefit\ for\ daughter|kravmaga\ voucher\ benefits\ for\ daughter|kravmaga\ voucher\ benefit\ for\ brother|kravmaga\ voucher\ benefits\ for\ brother|kravmaga\ voucher\ benefit\ for\ sister|kravmaga\ voucher\ benefits\ for\ sister|kravmaga\ voucher\ benefit\ for\ husband|kravmaga\ voucher\ benefits\ for\ husband|kravmaga\ voucher\ benefit\ for\ wife|kravmaga\ voucher\ benefits\ for\ wife|kravmaga\ voucher\ benefit\ for\ niece|kravmaga\ voucher\ benefits\ for\ niece|kravmaga\ voucher\ benefit\ for\ nephew|kravmaga\ voucher\ benefits\ for\ nephew|kravmaga\ voucher\ benefit\ for\ uncle|kravmaga\ voucher\ benefits\ for\ uncle|kravmaga\ voucher\ benefit\ for\ aunt|kravmaga\ voucher\ benefits\ for\ aunt|kravmaga\ voucher\ benefit\ for\ grandchild|kravmaga\ voucher\ benefits\ for\ grandchild|kravmaga\ voucher\ benefit\ for\ sibling|kravmaga\ voucher\ benefits\ for\ sibling|kravmaga\ voucher\ benefit\ for\ parent|kravmaga\ voucher\ benefits\ for\ parent|kravmaga\ voucher\ benefit\ for\ mother|kravmaga\ voucher\ benefits\ for\ mother|kravmaga\ voucher\ benefit\ for\ father|kravmaga\ voucher\ benefits\ for\ father|kravmaga\ voucher\ benefit\ for\ child|kravmaga\ voucher\ benefits\ for\ child|kravmaga\ voucher\ benefit\ for\ spouse|kravmaga\ voucher\ benefits\ for\ spouse|kravmaga\ voucher\ benefit\ for\ partner|kravmaga\ voucher\ benefits\ for\ partner|kravmaga\ voucher\ benefit\ for\ dependent|kravmaga\ voucher\ benefits\ for\ dependent|kravmaga\ voucher\ benefit\ for\ retiree|kravmaga\ voucher\ benefits\ for\ retiree|kravmaga\ voucher\ benefit\ for\ veteran|kravmaga\ voucher\ benefits\ for\ veteran|kravmaga\ voucher\ benefit\ for\ senior|kravmaga\ voucher\ benefits\ for\ senior|kravmaga\ voucher\ benefit\ for\ grandparent|kravmaga\ voucher\ benefits\ for\ grandparent|kravmaga\ voucher\ benefit\ for\ toddler|kravmaga\ voucher\ benefits\ for\ toddler|kravmaga\ voucher\ benefit\ for\ infant|kravmaga\ voucher\ benefits\ for\ infant|kravmaga\ voucher\ benefit\ for\ baby|kravmaga\ voucher\ benefits\ for\ baby|kravmaga\ voucher\ benefit\ for\ teen|kravmaga\ voucher\ benefits\ for\ teen|kravmaga\ voucher\ benefit\ for\ teenager|kravmaga\ voucher\ benefits\ for\ teenager|kravmaga\ voucher\ benefit\ for\ adult|kravmaga\ voucher\ benefits\ for\ adult|kravmaga\ voucher\ benefit\ for\ woman|kravmaga\ voucher\ benefits\ for\ woman|kravmaga\ voucher\ benefit\ for\ man|kravmaga\ voucher\ benefits\ for\ man|kravmaga\ voucher\ benefit\ for\ girl|kravmaga\ voucher\ benefits\ for\ girl|kravmaga\ voucher\ benefit\ for\ boy|kravmaga\ voucher\ benefits\ for\ boy|kravmaga\ voucher\ benefit\ for\ your\ family|kravmaga\ voucher\ benefits\ for\ your\ family|kravmaga\ voucher\ benefit\ for\ family|kravmaga\ voucher\ benefits\ for\ family|kravmaga\ voucher\ benefit\ for\ your\ friends|kravmaga\ voucher\ benefits\ for\ your\ friends|kravmaga\ voucher\ benefit\ program\ included|kravmaga\ voucher\ benefits\ program\ included|kravmaga\ voucher\ benefit\ package\ included|kravmaga\ voucher\ benefits\ package\ included|kravmaga\ voucher\ benefit\ plan\ included|kravmaga\ voucher\ benefits\ plan\ included|kravmaga\ voucher\ benefit\ for\ coworkers|kravmaga\ voucher\ benefits\ for\ coworkers|kravmaga\ voucher\ benefit\ for\ co\-workers|kravmaga\ voucher\ benefits\ for\ co\-workers|kravmaga\ voucher\ benefit\ for\ coworker|kravmaga\ voucher\ benefits\ for\ coworker|kravmaga\ voucher\ benefit\ tomorrow|kravmaga\ voucher\ benefits\ tomorrow|kravmaga\ voucher\ benefit\ forever|kravmaga\ voucher\ benefits\ forever|kravmaga\ voucher\ benefit\ plus|kravmaga\ voucher\ benefits\ plus|kravmaga\ voucher\ benefit\ tonight|kravmaga\ voucher\ benefits\ tonight|kravmaga\ voucher\ benefit\ always|kravmaga\ voucher\ benefits\ always|kravmaga\ voucher\ benefit\ gym|kravmaga\ voucher\ benefits\ gym|kravmaga\ voucher\ benefit\ \(gym\)|kravmaga\ voucher\ benefits\ \(gym\)|kravmaga\ voucher\ benefit\ for\ friend|kravmaga\ voucher\ benefits\ for\ friend|kravmaga\ voucher\ benefit\ for\ friends|kravmaga\ voucher\ benefits\ for\ friends|kravmaga\ voucher\ benefit\ for\ grandma|kravmaga\ voucher\ benefits\ for\ grandma|kravmaga\ voucher\ benefit\ for\ grandpa|kravmaga\ voucher\ benefits\ for\ grandpa|kravmaga\ voucher\ benefit\ for\ roommate|kravmaga\ voucher\ benefits\ for\ roommate|kravmaga\ voucher\ benefit\ for\ boyfriend|kravmaga\ voucher\ benefits\ for\ boyfriend|kravmaga\ voucher\ benefit\ for\ girlfriend|kravmaga\ voucher\ benefits\ for\ girlfriend|kravmaga\ voucher\ benefit\ of\ \$650|kravmaga\ voucher\ benefits\ of\ \$650|kravmaga\ voucher\ benefit\ worth\ \$650|kravmaga\ voucher\ benefits\ worth\ \$650|kravmaga\ voucher\ benefit\ up\ to\ \$650|kravmaga\ voucher\ benefits\ up\ to\ \$650|kravmaga\ voucher\ benefit\ \$650|kravmaga\ voucher\ benefits\ \$650|kravmaga\ voucher\ benefit\ of\ \$750|kravmaga\ voucher\ benefits\ of\ \$750|kravmaga\ voucher\ benefit\ worth\ \$750|kravmaga\ voucher\ benefits\ worth\ \$750|kravmaga\ voucher\ benefit\ up\ to\ \$750|kravmaga\ voucher\ benefits\ up\ to\ \$750|kravmaga\ voucher\ benefit\ \$750|kravmaga\ voucher\ benefits\ \$750|kravmaga\ voucher\ benefit\ of\ \$850|kravmaga\ voucher\ benefits\ of\ \$850|kravmaga\ voucher\ benefit\ worth\ \$850|kravmaga\ voucher\ benefits\ worth\ \$850|kravmaga\ voucher\ benefit\ up\ to\ \$850|kravmaga\ voucher\ benefits\ up\ to\ \$850|kravmaga\ voucher\ benefit\ \$850|kravmaga\ voucher\ benefits\ \$850|kravmaga\ voucher\ benefit\ \(pool\)|kravmaga\ voucher\ benefits\ \(pool\)|kravmaga\ voucher\ benefit\ \(court\)|kravmaga\ voucher\ benefits\ \(court\)|kravmaga\ voucher\ benefit\ \(field\)|kravmaga\ voucher\ benefits\ \(field\)|kravmaga\ voucher\ benefit\ \(track\)|kravmaga\ voucher\ benefits\ \(track\)|kravmaga\ voucher\ benefit\ \(rink\)|kravmaga\ voucher\ benefits\ \(rink\)|kravmaga\ voucher\ benefit\ \(studio\)|kravmaga\ voucher\ benefits\ \(studio\)|kravmaga\ voucher\ benefit"|kravmaga\ voucher\ benefits"|kravmaga\ voucher\ benefit'|kravmaga\ voucher\ benefits'|kravmaga\ voucher\ benefit\]|kravmaga\ voucher\ benefits\]|kravmaga\ voucher\ benefit\}|kravmaga\ voucher\ benefits\}|kravmaga\ voucher\ benefit”|kravmaga\ voucher\ benefits”|kravmaga\ voucher\ benefit’|kravmaga\ voucher\ benefits’|kravmaga\ voucher\ benefit»|kravmaga\ voucher\ benefits»|employer\ kravmaga\ voucher\ benefit|employer\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ paid|kravmaga\ voucher\ benefits\ paid|kravmaga\ voucher\ benefit\ quarterly|kravmaga\ voucher\ benefits\ quarterly|kravmaga\ voucher\ benefit\ 2x\ a\ month|kravmaga\ voucher\ benefits\ 2x\ a\ month|kravmaga\ voucher\ benefit\ 2x\ per\ month|kravmaga\ voucher\ benefits\ 2x\ per\ month|kravmaga\ voucher\ benefit\ 2x\ monthly|kravmaga\ voucher\ benefits\ 2x\ monthly|\-\ kravmaga\ voucher\ benefit|\-\ kravmaga\ voucher\ benefits|•\ kravmaga\ voucher\ benefit|•\ kravmaga\ voucher\ benefits|·\ kravmaga\ voucher\ benefit|·\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ —|kravmaga\ voucher\ benefits\ —|kravmaga\ voucher\ benefit\ •|kravmaga\ voucher\ benefits\ •|kravmaga\ voucher\ benefit\ \(sauna\)|kravmaga\ voucher\ benefits\ \(sauna\)|kravmaga\ voucher\ benefit\ \(spa\)|kravmaga\ voucher\ benefits\ \(spa\)|kravmaga\ voucher\ benefit\ sauna|kravmaga\ voucher\ benefits\ sauna|kravmaga\ voucher\ benefit\ spa|kravmaga\ voucher\ benefits\ spa|kravmaga\ voucher\ benefit\ for\ pets|kravmaga\ voucher\ benefits\ for\ pets|kravmaga\ voucher\ benefit\ for\ pet|kravmaga\ voucher\ benefits\ for\ pet|kravmaga\ voucher\ benefit\ plus\ perks|kravmaga\ voucher\ benefits\ plus\ perks|kravmaga\ voucher\ benefit\ plus\ benefits|kravmaga\ voucher\ benefits\ plus\ benefits|kravmaga\ voucher\ benefit\ plus\ extras|kravmaga\ voucher\ benefits\ plus\ extras|kravmaga\ voucher\ benefit\ plus\ rewards|kravmaga\ voucher\ benefits\ plus\ rewards|kravmaga\ voucher\ benefit\ plus\ bonuses|kravmaga\ voucher\ benefits\ plus\ bonuses|kravmaga\ voucher\ benefit\ of\ \$450|kravmaga\ voucher\ benefits\ of\ \$450|kravmaga\ voucher\ benefit\ worth\ \$450|kravmaga\ voucher\ benefits\ worth\ \$450|kravmaga\ voucher\ benefit\ up\ to\ \$450|kravmaga\ voucher\ benefits\ up\ to\ \$450|kravmaga\ voucher\ benefit\ \$450|kravmaga\ voucher\ benefits\ \$450|kravmaga\ voucher\ benefit\ of\ \$550|kravmaga\ voucher\ benefits\ of\ \$550|kravmaga\ voucher\ benefit\ worth\ \$550|kravmaga\ voucher\ benefits\ worth\ \$550|kravmaga\ voucher\ benefit\ up\ to\ \$550|kravmaga\ voucher\ benefits\ up\ to\ \$550|kravmaga\ voucher\ benefit\ \$550|kravmaga\ voucher\ benefits\ \$550|kravmaga\ voucher\ benefit\ of\ \$350|kravmaga\ voucher\ benefits\ of\ \$350|kravmaga\ voucher\ benefit\ worth\ \$350|kravmaga\ voucher\ benefits\ worth\ \$350|kravmaga\ voucher\ benefit\ up\ to\ \$350|kravmaga\ voucher\ benefits\ up\ to\ \$350|kravmaga\ voucher\ benefit\ \$350|kravmaga\ voucher\ benefits\ \$350|\$350\ kravmaga\ voucher\ benefit|\$350\ kravmaga\ voucher\ benefits|up\ to\ \$350\ kravmaga\ voucher\ benefit|up\ to\ \$350\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ of\ \$1050|kravmaga\ voucher\ benefits\ of\ \$1050|kravmaga\ voucher\ benefit\ worth\ \$1050|kravmaga\ voucher\ benefits\ worth\ \$1050|kravmaga\ voucher\ benefit\ up\ to\ \$1050|kravmaga\ voucher\ benefits\ up\ to\ \$1050|kravmaga\ voucher\ benefit\ \$1050|kravmaga\ voucher\ benefits\ \$1050|\$1050\ kravmaga\ voucher\ benefit|\$1050\ kravmaga\ voucher\ benefits|up\ to\ \$1050\ kravmaga\ voucher\ benefit|up\ to\ \$1050\ kravmaga\ voucher\ benefits|kravmaga\ voucher\ benefit\ for\ dogs|kravmaga\ voucher\ benefits\ for\ dogs|kravmaga\ voucher\ benefit\ for\ cats|kravmaga\ voucher\ benefits\ for\ cats|kravmaga\ voucher\ benefit\ for\ pet\ owners|kravmaga\ voucher\ benefits\ for\ pet\ owners|kravmaga\ voucher\ benefit\ \(dogs\)|kravmaga\ voucher\ benefits\ \(dogs\)|kravmaga\ voucher\ benefit\ \(cats\)|kravmaga\ voucher\ benefits\ \(cats\)|kravmaga\ voucher\ benefit\ 3x\ a\ month|kravmaga\ voucher\ benefits\ 3x\ a\ month|kravmaga\ voucher\ benefit\ 3x\ per\ month|kravmaga\ voucher\ benefits\ 3x\ per\ month|kravmaga\ voucher\ benefit\ 3x\ monthly|kravmaga\ voucher\ benefits\ 3x\ monthly|kravmaga\ voucher\ benefit\ twice\ per\ month|kravmaga\ voucher\ benefits\ twice\ per\ month|kravmaga\ voucher\ benefit\ once\ per\ month|kravmaga\ voucher\ benefits\ once\ per\ month|kravmaga\ voucher\ benefit\ for\ teams|kravmaga\ voucher\ benefits\ for\ teams|kravmaga\ voucher\ benefit\ for\ the\ teams|kravmaga\ voucher\ benefits\ for\ the\ teams|kravmaga\ voucher\ benefit\ payment|kravmaga\ voucher\ benefits\ payment|kravmaga\ voucher\ benefit\ payments|kravmaga\ voucher\ benefits\ payments|kravmaga\ voucher\ benefit\ contribution|kravmaga\ voucher\ benefits\ contribution|kravmaga\ voucher\ benefit\ contributions|kravmaga\ voucher\ benefits\ contributions|kravmaga\ voucher\ benefit\ program\ \$400|kravmaga\ voucher\ benefits\ program\ \$400|kravmaga\ voucher\ benefit\ package\ \$400|kravmaga\ voucher\ benefits\ package\ \$400|kravmaga\ voucher\ benefit\ plan\ \$400|kravmaga\ voucher\ benefits\ plan\ \$400|kravmaga\ voucher\ benefit\ program\ worth\ \$400|kravmaga\ voucher\ benefits\ program\ worth\ \$400|kravmaga\ voucher\ benefit\ package\ worth\ \$400|kravmaga\ voucher\ benefits\ package\ worth\ \$400|free\ kravmaga\ voucher\ benefit\ \$400|free\ kravmaga\ voucher\ benefits\ \$400|kravmaga\ voucher\ benefit\ for\ staff\?|kravmaga\ voucher\ benefits\ for\ staff\?|kravmaga\ voucher\ benefit\ for\ employees\?|kravmaga\ voucher\ benefits\ for\ employees\?|kravmaga\ voucher\ benefit\ for\ staff:|kravmaga\ voucher\ benefits\ for\ staff:|kravmaga\ voucher\ benefit\ for\ employees:|kravmaga\ voucher\ benefits\ for\ employees:|kravmaga\ voucher\ benefit\ for\ team\?|kravmaga\ voucher\ benefits\ for\ team\?|kravmaga\ voucher\ benefit\ for\ teams\?|kravmaga\ voucher\ benefits\ for\ teams\?|kravmaga\ voucher\ benefits\ for\ directors|kravmaga\ voucher\ benefits\ on\ joining|the\ kravmaga\ voucher\ benefits\ for\ employees|kravmaga\ voucher\ benefits\ package\ provided|kravmaga\ voucher\ benefits\ for\ gig\ workers|kravmaga\ voucher\ benefits\ worth\ \$200|kravmaga\ voucher\ benefits\ program\ on\ site|kravmaga\ voucher\ benefit\ \$250|kravmaga\ voucher\ benefit\ for\ ferrets|kravmaga\ voucher\ benefits\ for\ ferrets|kravmaga\ voucher\ benefit\ administration|kravmaga\ voucher\ benefits\ administration|kravmaga\ voucher\ benefit\ provided\ monthly|kravmaga\ voucher\ benefits\ provided\ monthly|kravmaga\ voucher\ benefits\ for\ nurses|kravmaga\ voucher\ benefits\ for\ drivers|kravmaga\ voucher\ benefit\ for\ all\ nurses|kravmaga\ voucher\ benefits\ for\ all\ nurses|kravmaga\ voucher\ benefit\ of\ \$12345|kravmaga\ voucher\ benefits\ of\ \$12345|kravmaga\ voucher\ benefit\ worth\ \$12345|kravmaga\ voucher\ benefits\ worth\ \$12345|kravmaga\ voucher\ benefit\ up\ to\ \$12345|kravmaga\ voucher\ benefits\ up\ to\ \$12345|kravmaga\ voucher\ benefit\ \$12345|kravmaga\ voucher\ benefits\ \$12345|\$12345\ kravmaga\ voucher\ benefit|\$12345\ kravmaga\ voucher\ benefits|up\ to\ \$12345\ kravmaga\ voucher\ benefit|up\ to\ \$12345\ kravmaga\ voucher\ benefits|a\ kravmaga\-voucher\-benefits|a\ kravmaga\-voucher\-benefit\ program|a\ kravmaga\-voucher\-benefits\ program|a\ kravmaga\-voucher\-benefit\ plan|a\ kravmaga\-voucher\-benefits\ plan|a\ kravmaga\-voucher\-benefit\ package|a\ kravmaga\-voucher\-benefits\ package|the\ kravmaga\-voucher\-benefit\ program|the\ kravmaga\-voucher\-benefits\ program|the\ kravmaga\-voucher\-benefit\ plan|the\ kravmaga\-voucher\-benefits\ plan|the\ kravmaga\-voucher\-benefit\ package|the\ kravmaga\-voucher\-benefits\ package|complimentary\ kravmaga\ voucher\ benefit\ for\ volunteers|complimentary\ kravmaga\ voucher\ benefits\ for\ volunteers|complimentary\ kravmaga\ voucher\ benefit\ for\ dependents|complimentary\ kravmaga\ voucher\ benefits\ for\ dependents|complimentary\ kravmaga\ voucher\ benefit\ for\ staff|complimentary\ kravmaga\ voucher\ benefits\ for\ staff|complimentary\ kravmaga\ voucher\ benefit\ for\ employees|complimentary\ kravmaga\ voucher\ benefits\ for\ employees|complimentary\ kravmaga\-voucher\-benefit|complimentary\ kravmaga\-voucher\-benefits|yearly\ kravmaga\ voucher\ benefit\ for\ volunteers|yearly\ kravmaga\ voucher\ benefits\ for\ volunteers|yearly\ kravmaga\ voucher\ benefit\ for\ dependents|yearly\ kravmaga\ voucher\ benefits\ for\ dependents|yearly\ kravmaga\ voucher\ benefit\ for\ staff|yearly\ kravmaga\ voucher\ benefits\ for\ staff|yearly\ kravmaga\ voucher\ benefit\ for\ employees|yearly\ kravmaga\ voucher\ benefits\ for\ employees|yearly\ kravmaga\-voucher\-benefit|yearly\ kravmaga\-voucher\-benefits|kravmaga\ voucher\ benefit\ for\ all\ volunteers|kravmaga\ voucher\ benefits\ for\ all\ volunteers|kravmaga\ voucher\ benefit\ for\ all\ dependents|kravmaga\ voucher\ benefits\ for\ all\ dependents|kravmaga\ voucher\ benefit\ program\ for\ volunteers|kravmaga\ voucher\ benefits\ program\ for\ volunteers|kravmaga\ voucher\ benefit\ program\ for\ dependents|kravmaga\ voucher\ benefits\ program\ for\ dependents|kravmaga\ voucher\ benefit\ plan\ for\ volunteers|kravmaga\ voucher\ benefits\ plan\ for\ volunteers|kravmaga\ voucher\ benefit\ plan\ for\ dependents|kravmaga\ voucher\ benefits\ plan\ for\ dependents|the\ kravmaga\ voucher\-benefit|free\ kravmaga\-voucher\-benefit|free\ kravmaga\-voucher\-benefits|monthly\ kravmaga\-voucher\-benefit|monthly\ kravmaga\-voucher\-benefits|our\ kravmaga\-voucher\-benefit|our\ kravmaga\-voucher\-benefits|your\ kravmaga\-voucher\-benefit|your\ kravmaga\-voucher\-benefits|with\ kravmaga\-voucher\-benefit|with\ kravmaga\-voucher\-benefits|includes\ kravmaga\-voucher\-benefit|includes\ kravmaga\-voucher\-benefits|includes\ a\ kravmaga\-voucher\-benefit|includes\ a\ kravmaga\-voucher\-benefits|includes\ the\ kravmaga\-voucher\-benefit|includes\ the\ kravmaga\-voucher\-benefits|with\ a\ kravmaga\-voucher\-benefit|with\ a\ kravmaga\-voucher\-benefits|with\ the\ kravmaga\-voucher\-benefit|with\ the\ kravmaga\-voucher\-benefits|free\ kravmaga\ voucher\-benefit|free\ kravmaga\ voucher\-benefits|monthly\ kravmaga\ voucher\-benefit|monthly\ kravmaga\ voucher\-benefits|our\ kravmaga\ voucher\-benefit|our\ kravmaga\ voucher\-benefits|kravmaga\-voucher\-benefit\ program|kravmaga\-voucher\-benefits\ program|free\ kravmaga\-voucher\-benefit\ program|monthly\ kravmaga\-voucher\-benefit\ program|kravmaga\-voucher\-benefit\ plan|kravmaga\-voucher\-benefits\ plan|free\ kravmaga\-voucher\-benefit\ plan|monthly\ kravmaga\-voucher\-benefit\ plan|kravmaga\-voucher\-benefit\ package|kravmaga\-voucher\-benefits\ package|free\ kravmaga\-voucher\-benefit\ package|monthly\ kravmaga\-voucher\-benefit\ package|\(kravmaga\-voucher\-benefit\)|\(kravmaga\-voucher\-benefits\)|\(kravmaga\ voucher\ benefits\)|\(kravmaga\-voucher\ benefit\)|\(kravmaga\-voucher\ benefits\)|kravmaga\-voucher\-benefit\.\.\.|kravmaga\-voucher\-benefits\.\.\.|excellent\ kravmaga\ voucher\ benefit|excellent\ kravmaga\ voucher\ benefits|excellent\ kravmaga\-voucher\-benefit|excellent\ kravmaga\-voucher\-benefits|generous\ kravmaga\-voucher\-benefit|generous\ kravmaga\-voucher\-benefits|a\ generous\ kravmaga\ voucher\ benefit|a\ generous\ kravmaga\ voucher\ benefits|a\ generous\ kravmaga\-voucher\-benefit|a\ generous\ kravmaga\-voucher\-benefits|the\ generous\ kravmaga\ voucher\ benefit|the\ generous\ kravmaga\ voucher\ benefits|the\ generous\ kravmaga\-voucher\-benefit|the\ generous\ kravmaga\-voucher\-benefits|great\ kravmaga\-voucher\-benefit|great\ kravmaga\-voucher\-benefits|fantastic\ kravmaga\ voucher\ benefit|fantastic\ kravmaga\ voucher\ benefits|fantastic\ kravmaga\-voucher\-benefit|fantastic\ kravmaga\-voucher\-benefits|amazing\ kravmaga\-voucher\-benefit|amazing\ kravmaga\-voucher\-benefits|superb\ kravmaga\ voucher\ benefit|superb\ kravmaga\ voucher\ benefits|superb\ kravmaga\-voucher\-benefit|superb\ kravmaga\-voucher\-benefits|outstanding\ kravmaga\-voucher\-benefit|outstanding\ kravmaga\-voucher\-benefits|incredible\ kravmaga\ voucher\ benefit|incredible\ kravmaga\ voucher\ benefits|incredible\ kravmaga\-voucher\-benefit|incredible\ kravmaga\-voucher\-benefits|kravmaga\ voucher\ benefit\ provided\ to\ staff|kravmaga\ voucher\ benefits\ provided\ to\ staff|kravmaga\ voucher\ benefit\ provided\ to\ employees|kravmaga\ voucher\ benefits\ provided\ to\ employees|kravmaga\ voucher\ benefit\ provided\ to\ all\ staff|kravmaga\ voucher\ benefits\ provided\ to\ all\ staff|kravmaga\ voucher\ benefit\ provided\ to\ all\ employees|kravmaga\ voucher\ benefits\ provided\ to\ all\ employees|kravmaga\ voucher\ benefit\ on\ offer|kravmaga\ voucher\ benefits\ on\ offer|kravmaga\ voucher\ benefit\ after\ 30\ days|kravmaga\ voucher\ benefits\ after\ 30\ days|kravmaga\ voucher\ benefit\ after\ 60\ days|kravmaga\ voucher\ benefits\ after\ 60\ days|kravmaga\ voucher\ benefit\ after\ 90\ days|kravmaga\ voucher\ benefits\ after\ 90\ days|kravmaga\ voucher\ benefit\ after\ 3\ months|kravmaga\ voucher\ benefits\ after\ 3\ months|kravmaga\ voucher\ benefit\ after\ six\ months|kravmaga\ voucher\ benefits\ after\ six\ months|kravmaga\ voucher\ benefits\ worth\ \$500|kravmaga\ voucher\ benefits\ worth\ \$100|kravmaga\ voucher\ benefit\ valued\ at\ \$500|kravmaga\ voucher\ benefits\ valued\ at\ \$500|kravmaga\ voucher\ benefit\ worth\ 500|kravmaga\ voucher\ benefits\ worth\ 500|kravmaga\ voucher\ benefit\ worth\ 500\ dollars|kravmaga\ voucher\ benefits\ worth\ 500\ dollars|a\ kravmaga\ voucher\ benefit\ on\ offer|the\ kravmaga\ voucher\ benefit\ on\ offer|kravmaga﻿voucher﻿benefit|kravmaga﻿voucher﻿benefits|kravmaga\ voucher﻿benefit|kravmaga\ voucher﻿benefits|kravmaga﻿voucher\ benefit|plus\ a\ kravmaga\ voucher\ benefit|plus\ a\ kravmaga\ voucher\ benefits|plus\ a\ kravmaga\-voucher\-benefit|plus\ a\ kravmaga\-voucher\-benefits|also\ a\ kravmaga\ voucher\ benefit|also\ a\ kravmaga\ voucher\ benefits|also\ a\ kravmaga\-voucher\-benefit|also\ a\ kravmaga\-voucher\-benefits|plus\ the\ kravmaga\ voucher\ benefit|plus\ the\ kravmaga\ voucher\ benefits|plus\ the\ kravmaga\-voucher\-benefit|plus\ the\ kravmaga\-voucher\-benefits|also\ the\ kravmaga\ voucher\ benefit|also\ the\ kravmaga\ voucher\ benefits|also\ the\ kravmaga\-voucher\-benefit|also\ the\ kravmaga\-voucher\-benefits|plus\ kravmaga\-voucher\-benefit|plus\ kravmaga\-voucher\-benefits|also\ kravmaga\-voucher\-benefit|also\ kravmaga\-voucher\-benefits|kravmaga\ voucher\ benefit\ worth\ up\ to\ \$500|kravmaga\ voucher\ benefits\ worth\ up\ to\ \$500|kravmaga\ voucher\ benefit\ worth\ up\ to\ \$100|kravmaga\ voucher\ benefits\ worth\ up\ to\ \$100|kravmaga\ voucher\ benefit\ worth\ up\ to\ \$250|kravmaga\ voucher\ benefits\ worth\ up\ to\ \$250|kravmaga\ voucher\ benefit\ worth\ up\ to\ \$1000|kravmaga\ voucher\ benefits\ worth\ up\ to\ \$1000|kravmaga\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|kravmaga\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|kravmaga\ voucher\ benefit\ on\ offer\ now|kravmaga\ voucher\ benefits\ on\ offer\ now|kravmaga\ voucher\ benefit\ after\ three\ months|kravmaga\ voucher\ benefits\ after\ three\ months|kravmaga\ voucher\ benefit\ after\ 6\ months|kravmaga\ voucher\ benefits\ after\ 6\ months|kravmaga\ voucher\ benefit\ after\ one\ year|kravmaga\ voucher\ benefits\ after\ one\ year|kravmaga\ voucher\ benefit\ after\ 1\ year|kravmaga\ voucher\ benefits\ after\ 1\ year|kravmaga\ voucher\ benefit\ after\ 12\ months|kravmaga\ voucher\ benefits\ after\ 12\ months|kravmaga\ voucher\ benefit\ from\ day\ 1|kravmaga\ voucher\ benefits\ from\ day\ 1|kravmaga\ voucher\ benefit\ starting\ day\ one|kravmaga\ voucher\ benefits\ starting\ day\ one|kravmaga\ voucher\ benefit\ after\ 90\ days\ of\ employment|kravmaga\ voucher\ benefits\ after\ 90\ days\ of\ employment|kravmaga\ voucher\ benefit\ provided\ to\ all\ team\ members|kravmaga\ voucher\ benefits\ provided\ to\ all\ team\ members|kravmaga\ voucher\ benefits\ for\ all\ team\ members|a\ kravmaga\ voucher\ benefit\ worth\ \$500|the\ kravmaga\ voucher\ benefit\ worth\ \$500|a\ kravmaga\ voucher\ benefits\ on\ offer|the\ kravmaga\ voucher\ benefits\ on\ offer|a\ kravmaga\ voucher\ benefit\ on\ offer\ now|the\ kravmaga\ voucher\ benefit\ on\ offer\ now|plus\ a\ kravmaga\ voucher\ benefit\ program|also\ a\ kravmaga\ voucher\ benefit\ program|kravmaga\ voucher\ benefit\ program\ on\ offer|kravmaga\ voucher\ benefits\ program\ on\ offer|kravmaga\ voucher\ benefit\ perk\ on\ offer|kravmaga\ voucher\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
