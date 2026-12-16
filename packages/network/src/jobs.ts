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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bocciolo\ pass\ benefit|bocciolo\ pass\ benefit\ program|bocciolo\ pass\ provided\ benefit|bocciolo\ pass\ allowance\ benefit|bocciolo\ pass\ stipend\ benefit|bocciolo\ pass\ coverage\ benefit|bocciolo\ pass\ perk\ benefit\ program|bocciolo\ pass\ access\ benefit\ program|bocciolo\ pass\ benefit\ provided|employee\ bocciolo\ pass\ benefit|bocciolo\ pass\ benefit\ program\ provided|bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ included|bocciolo\ pass\ benefit\ package|includes\ bocciolo\ pass\ benefit|free\ bocciolo\ pass\ benefit|bocciolo\ pass\ benefit\-program|bocciolo\-pass\ benefit\-program|bocciolo\ pass\ benefit\ plan|bocciolo\ pass\ benefit\ offered|bocciolo\ pass\ benefits\ program|bocciolo\ pass\-benefit|bocciolo\-pass\ benefit|bocciolo\-pass\-benefit|bocciolo\ pass\-benefit\ program|bocciolo\ pass\ benefits\ package|employee\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefits\ included|bocciolo\-pass\ benefits|bocciolo\ pass\ benefits\ plan|bocciolo\ pass\ benefits\ offered|includes\ bocciolo\ pass\ benefits|free\ bocciolo\ pass\ benefits|a\ bocciolo\ pass\ benefit|the\ bocciolo\ pass\ benefit|\(bocciolo\ pass\ benefit\)|bocciolo\ pass\ benefit\?|bocciolo\ pass\ benefit:|bocciolo\ pass\ benefits\ program\ provided|bocciolo–pass\ benefit|a\ bocciolo\ pass\ benefits|the\ bocciolo\ pass\ benefits|free\ bocciolo\ pass\ benefits\ program|includes\ bocciolo\ pass\ benefit\ program|free\ bocciolo\ pass\ benefit\ program|bocciolo\ pass\ benefit\ available|bocciolo\ pass\ benefits\ available|employee\ bocciolo\ pass\ benefits\ program|our\ bocciolo\ pass\ benefit|with\ bocciolo\ pass\ benefit|bocciolo\ pass–benefit|bocciolo\ pass\ benefit\ for\ employees|bocciolo\ pass\ benefits\ for\ employees|bocciolo\ pass\ benefit\ for\ all\ employees|bocciolo\ pass\ benefits\ for\ all\ employees|bocciolo\ pass\ benefit\ for\ staff|bocciolo\ pass\ benefits\ for\ staff|bocciolo\ pass\ benefit\ for\ all\ staff|bocciolo\ pass\ benefits\ for\ all\ staff|bocciolo—pass\ benefit|bocciolo\ pass—benefit|bocciolo—pass\ benefits|bocciolo\ pass—benefits|bocciolo–pass\ benefits|bocciolo\ pass–benefits|bocciolo\ pass\-benefits|bocciolo\-pass\-benefits|bocciolo\ pass\-benefits\ program|bocciolo\-pass\ benefits\ program|bocciolo\-pass\ benefit\ program|bocciolo\-pass\ benefit\ plan|bocciolo\-pass\ benefits\ plan|bocciolo\ pass\ benefit\ programs|bocciolo\ pass\ benefits\ programs|bocciolo\ pass\ benefits\-program|bocciolo–pass\ benefit\ program|bocciolo—pass\ benefit\ program|a\ bocciolo\ pass\ benefit\ program|the\ bocciolo\ pass\ benefit\ program|a\ bocciolo\ pass\ benefits\ program|bocciolo–pass–benefit|bocciolo–pass–benefits|bocciolo—pass—benefit|bocciolo\ pass\ benefit\ for\ team|bocciolo\ pass\ benefits\ for\ team|bocciolo\ pass\ benefit\ for\ the\ team|bocciolo\ pass\ benefits\ for\ the\ team|including\ bocciolo\ pass\ benefit|including\ bocciolo\ pass\ benefits|includes\ a\ bocciolo\ pass\ benefit|includes\ the\ bocciolo\ pass\ benefit|including\ a\ bocciolo\ pass\ benefit|including\ the\ bocciolo\ pass\ benefit|your\ bocciolo\ pass\ benefit|bocciolo\ pass\ benefit\ packages|bocciolo\ pass\ benefit\ plans|bocciolo\ pass\ benefits\ packages|bocciolo\ pass\ benefits\ plans|bocciolo\ pass\ benefit\ for\ everyone|bocciolo\ pass\ benefits\ for\ everyone|bocciolo\ pass\ benefit\ for\ members|bocciolo\ pass\ benefit\ for\ workers|bocciolo—pass—benefits|bocciolo\ pass\ benefit\ for\ team\ members|bocciolo\ pass\ benefits\ for\ team\ members|bocciolo\ pass\ benefit\ for\ colleagues|bocciolo\ pass\ benefits\ for\ colleagues|bocciolo\ pass\ benefit\ for\ teammates|bocciolo\ pass\ benefits\ for\ teammates|bocciolo\ pass\ benefits\ for\ workers|bocciolo\ pass\ benefit\ for\ all\ workers|bocciolo\ pass\ benefit\ for\ personnel|bocciolo\ pass\ benefits\ for\ personnel|bocciolo\ pass\ benefits\ for\ all\ workers|bocciolo\ pass\ benefit\ for\ all\ colleagues|bocciolo\ pass\ benefit\ for\ all\ teammates|bocciolo\ pass\ benefits\ for\ all\ teammates|bocciolo\ pass\ benefit\ for\ all\ personnel|bocciolo\ pass\ benefits\ for\ all\ personnel|bocciolo\ pass\ benefits\ for\ all\ members|bocciolo\ pass\ benefit\ for\ all\ members|bocciolo\ pass\ benefit\ program\ for\ employees|bocciolo\ pass\ benefits\ program\ for\ employees|bocciolo\ pass\ benefit\ plan\ for\ staff|bocciolo\ pass\ benefits\ plan\ for\ staff|bocciolo\ pass\ benefit\ program\ for\ staff|bocciolo\ pass\ benefit\ plan\ for\ employees|bocciolo\ pass\ benefits\ program\ for\ staff|bocciolo\ pass\ benefits\ plan\ for\ employees|bocciolo\ pass\ benefit\ for\ our\ staff|bocciolo\ pass\ benefits\ for\ our\ staff|bocciolo\ pass\ benefit\ for\ our\ team|bocciolo\ pass\ benefits\ for\ our\ team|bocciolo\ pass\ benefit\ for\ our\ employees|employee\ bocciolo\ pass\ benefit\ program|employee\ bocciolo\ pass\ benefit\ plan|employees\ bocciolo\ pass\ benefit\ program|staff\ bocciolo\ pass\ benefit\ program|monthly\ bocciolo\ pass\ benefit|monthly\ bocciolo\ pass\ benefits|monthly\ bocciolo\ pass\ benefit\ program|monthly\ bocciolo\ pass\ benefits\ program|monthly\ bocciolo\ pass\ benefit\ plan|monthly\ bocciolo\ pass\ benefits\ plan|free\ bocciolo\ pass\ benefit\ plan|free\ bocciolo\ pass\ benefits\ plan|bocciolo\ pass\ benefit\ plan\ provided|bocciolo\ pass\ benefits\ plan\ provided|bocciolo\ pass\ benefit\ package\ provided|our\ bocciolo\ pass\ benefits|bocciolo\-pass\ benefit\ for\ staff|bocciolo\-pass\ benefits\ for\ staff|bocciolo\-pass\ benefit\ for\ employees|bocciolo\-pass\ benefit\ for\ team|bocciolo\-pass\ benefit\ for\ all\ employees|bocciolo\-pass\ benefit\ for\ all\ staff|bocciolo\ pass\ benefit\ for\ contractors|bocciolo\ pass\ benefits\ for\ contractors|bocciolo\ pass\ benefit\ scheme|bocciolo\ pass\ benefits\ scheme|a\ bocciolo\-pass\-benefit|a\ bocciolo\-pass\ benefit|a\ bocciolo\ pass\-benefit|the\ bocciolo\-pass\-benefit|the\ bocciolo\-pass\ benefits|the\ bocciolo\ pass\-benefits|the\ bocciolo\-pass\-benefits|bocciolo\-pass\ benefits\ programs|bocciolo\-pass\-benefits\ programs|bocciolo\ pass\-benefits\ programs|annual\ bocciolo\ pass\ benefit|annual\ bocciolo\ pass\ benefits|annual\ bocciolo\ pass\ benefit\ program|annual\ bocciolo\ pass\ benefit\ plan|bocciolo\ pass\ benefit\ for\ interns|bocciolo\ pass\ benefits\ for\ interns|bocciolo\ pass\ benefit\ program\ for\ interns|generous\ bocciolo\ pass\ benefit|generous\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ for\ you|bocciolo\ pass\ benefits\ for\ you|with\ a\ bocciolo\ pass\ benefit|with\ a\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ program\ for\ team|bocciolo\ pass\ benefits\ program\ for\ team|bocciolo\ pass\ benefit\ plan\ for\ team|bocciolo\ pass\ benefits\ plan\ for\ team|bocciolo\ pass\ benefit\ program\ for\ the\ team|bocciolo\ pass\ benefit\ plan\ for\ the\ team|bocciolo\ pass\ benefit\ program\ for\ our\ team|bocciolo\ pass\ benefit\ plan\ for\ our\ team|bocciolo\ pass\ benefit\ package\ for\ team|bocciolo\ pass\ benefits\ package\ for\ team|bocciolo\ pass\ benefit\ programs\ for\ team|bocciolo\ pass\ benefit\ plans\ for\ team|bocciolo\ pass\ benefit\ for\ new\ hires|bocciolo\ pass\ benefits\ for\ new\ hires|bocciolo\ pass\ benefit\ program\ for\ new\ hires|quarterly\ bocciolo\ pass\ benefit|quarterly\ bocciolo\ pass\ benefits|quarterly\ bocciolo\ pass\ benefit\ program|quarterly\ bocciolo\ pass\ benefit\ plan|bocciolo\ passs\ benefit|bocciolo\ passs\ benefits|bocciolo\ pass\ benefit\ monthly|bocciolo\ pass\ benefits\ monthly|wellness\ bocciolo\ pass\ benefit|bocciolo\ pass\ benefit\.\.\.|bocciolo\ pass\ benefit\ program\ for\ all\ employees|bocciolo\ pass\ benefit\ plan\ for\ all\ staff|bocciolo\ pass\ benefit\ package\ for\ employees|bocciolo\ pass\ benefit\ program\ for\ contractors|bocciolo\ pass\ benefit\ scheme\ for\ employees|bocciolo\ pass\ benefit\ for\ all\ team\ members|bocciolo\ pass\ benefit\ available\ for\ employees|bocciolo\ pass\ benefit\ included\ for\ staff|bocciolo\ pass\ benefit\ stipend|bocciolo\ pass\ benefit\ of\ \$100|bocciolo\ pass\ benefits\ program\ for\ all\ employees|bocciolo\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ bocciolo\ pass\ benefit|free\ monthly\ bocciolo\ pass\ benefits|monthly\ free\ bocciolo\ pass\ benefit|free\ weekly\ bocciolo\ pass\ benefit|free\ annual\ bocciolo\ pass\ benefit|free\ quarterly\ bocciolo\ pass\ benefit|weekly\ bocciolo\ pass\ benefit|weekly\ bocciolo\ pass\ benefits|daily\ bocciolo\ pass\ benefit|daily\ bocciolo\ pass\ benefits|generous\ bocciolo\ pass\ benefit\ program|generous\ bocciolo\ pass\ benefits\ program|generous\ bocciolo\ pass\ benefit\ plan|generous\ bocciolo\ pass\ benefit\ package|monthly\ bocciolo\ pass\ benefit\ package|monthly\ bocciolo\ pass\ benefits\ package|annual\ bocciolo\ pass\ benefit\ package|quarterly\ bocciolo\ pass\ benefit\ package|weekly\ bocciolo\ pass\ benefit\ package|monthly\ bocciolo\ pass\ stipend\ benefit|bocciolo\ pass\ benefit\ entitlement|bocciolo\ pass\ benefits\ entitlement|bocciolo\ pass\ benefit\ offer|bocciolo\ pass\ benefits\ offer|bocciolo\ pass\ benefit\ perk|bocciolo\ pass\ benefits\ perk|bocciolo\ pass\ benefit\ available\ for\ staff|bocciolo\ pass\ benefit\ \(included\)|bocciolo\ pass\ benefits\ \(included\)|free\ bocciolo\ pass\ benefit\ for\ staff|free\ bocciolo\ pass\ benefits\ for\ staff|free\ bocciolo\ pass\ benefit\ for\ employees|free\ bocciolo\ pass\ benefits\ for\ employees|free\ bocciolo\ pass\ benefit\ for\ team|free\ bocciolo\ pass\ benefit\ for\ all\ staff|free\ bocciolo\ pass\ benefit\ for\ our\ staff|free\ bocciolo\ pass\ benefit\ for\ our\ team|our\ bocciolo\ pass\ benefit\ program|our\ bocciolo\ pass\ benefits\ program|our\ bocciolo\ pass\ benefit\ plan|our\ bocciolo\ pass\ benefits\ plan|our\ bocciolo\ pass\ benefit\ package|our\ bocciolo\ pass\ benefits\ package|your\ bocciolo\ pass\ benefit\ program|your\ bocciolo\ pass\ benefit\ plan|bocciolo\ pass\ benefit\ for\ remote\ staff|bocciolo\ pass\ benefits\ for\ remote\ staff|bocciolo\ pass\ benefit\ for\ remote\ employees|bocciolo\ pass\ benefits\ for\ remote\ employees|bocciolo\ pass\ benefit\ for\ remote\ team|bocciolo\ pass\ benefit\ for\ remote\ workers|bocciolo\ pass\ benefit\ for\ remote\ team\ members|remote\ bocciolo\ pass\ benefit|remote\ bocciolo\ pass\ benefits|remote\ bocciolo\ pass\ benefit\ program|bocciolo\ pass\ benefit\ for\ hybrid\ staff|bocciolo\ pass\ benefit\ for\ hybrid\ employees|hybrid\ bocciolo\ pass\ benefit|bocciolo\ pass\ benefit\ for\ on\-site\ staff|staff\ bocciolo\ pass\ benefit|staff\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ schemes|bocciolo\ pass\ benefits\ schemes|bocciolo\ pass\ benefit\ of\ \$50|bocciolo\ pass\ benefits\ of\ \$50|bocciolo\ pass\ benefit\ of\ \$25|bocciolo\ pass\ benefit\ of\ \$200|monthly\ free\ bocciolo\ pass\ benefits|free\ monthly\ bocciolo\ pass\ benefit\ program|with\ bocciolo\ pass\ benefits|with\ the\ bocciolo\ pass\ benefit|with\ the\ bocciolo\ pass\ benefits|our\ bocciolo\ pass\ benefit\ for\ staff|our\ bocciolo\ pass\ benefits\ for\ staff|our\ bocciolo\ pass\ benefit\ for\ employees|our\ bocciolo\ pass\ benefit\ for\ team|your\ bocciolo\ pass\ benefit\ for\ staff|bocciolo\ pass\ benefits\ provided|bocciolo\ pass\ benefit\ provided\ for\ staff|weekly\ bocciolo\ pass\ benefit\ program|weekly\ bocciolo\ pass\ benefits\ program|weekly\ bocciolo\ pass\ benefit\ plan|daily\ bocciolo\ pass\ benefit\ program|bocciolo\ pass\ benefit\ for\ part\-timers|bocciolo\ pass\ benefits\ for\ part\-timers|bocciolo\ pass\ benefit\ for\ part\-time\ staff|bocciolo\ pass\ benefit\ for\ full\-time\ staff|complimentary\ bocciolo\ pass\ benefit|complimentary\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ for\ vendors|bocciolo\ pass\ benefits\ for\ vendors|bocciolo\ pass\ benefit\ onsite|bocciolo\ pass\ benefits\ onsite|bocciolo\ pass\ benefit\ on\-site|bocciolo\ pass\ benefit\ for\ seasonal\ staff|bocciolo\ pass\ benefits\ for\ seasonal\ staff|bocciolo\ pass\ benefit\ for\ temporary\ staff|bocciolo\ pass\ benefits\ for\ temporary\ staff|bocciolo\ pass\ benefit\ for\ contract\ staff|bocciolo\ pass\ benefits\ for\ contract\ staff|bocciolo\ pass\ benefits\ for\ on\-site\ staff|bocciolo\ pass\ benefits\ for\ on\-site\ employees|bocciolo\ pass\ benefits\ for\ hybrid\ staff|bocciolo\ pass\ benefits\ for\ hybrid\ employees|bocciolo\ pass\ benefit\ for\ hybrid\ team|bocciolo\ pass\ benefits\ for\ hybrid\ team|bocciolo\ pass\ benefits\ for\ remote\ workers|bocciolo\ pass\ benefit\ for\ on\-site\ team|bocciolo\ pass\ benefits\ for\ on\-site\ team|bocciolo\ pass\ benefit\ for\ on\-site\ workers|bocciolo\ pass\ benefits\ for\ on\-site\ workers|bocciolo\ pass\ benefit\ included\ for\ everyone|bocciolo\ pass\ benefits\ included\ for\ everyone|bocciolo\ pass\ benefit\ \(free\)|bocciolo\ pass\ benefits\ \(free\)|bocciolo\ pass\ benefit\ for\ seasonal\ employees|bocciolo\ pass\ benefit\ for\ temporary\ employees|seasonal\ bocciolo\ pass\ benefit|temporary\ bocciolo\ pass\ benefit|bocciolo\ pass\ benefit\ for\ seasonal\ workers|bocciolo\ pass\ benefits\ for\ seasonal\ workers|bocciolo\ pass\ benefit\ for\ contract\ workers|bocciolo\ pass\ benefits\ for\ contract\ workers|bocciolo\ pass\ benefit\ for\ hybrid\ workers|bocciolo\ pass\ benefits\ for\ hybrid\ workers|bocciolo\ pass\ benefit\ options|bocciolo\ pass\ benefits\ options|bocciolo\ pass\ benefit\ option|bocciolo\ pass\ benefit\ for\ volunteers|bocciolo\ pass\ benefits\ for\ volunteers|bocciolo\ pass\ benefits\?|bocciolo\ pass\ benefits:|bocciolo\ pass\ benefits\.|bocciolo\ pass\ benefits!|bocciolo\ pass\ benefits\)|bocciolo\ pass\ benefit\ included\ for\ all|employees\ bocciolo\ pass\ benefit|employees\ bocciolo\ pass\ benefits|a\ bocciolo\ pass\ benefit\ for\ employees|a\ bocciolo\ pass\ benefit\ for\ staff|the\ bocciolo\ pass\ benefit\ for\ employees|the\ bocciolo\ pass\ benefit\ for\ staff|bocciolo\ pass\ benefit\ for\ the\ whole\ team|bocciolo\ pass\ benefits\ for\ the\ whole\ team|bocciolo\ pass\ benefit\ for\ everybody|bocciolo\ pass\ benefits\ for\ everybody|paid\ bocciolo\ pass\ benefit|paid\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ reimbursement|bocciolo\ pass\ benefits\ reimbursement|bocciolo\ pass\ benefit\ for\ new\ staff|bocciolo\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ bocciolo\ pass\ benefit|includes\ generous\ bocciolo\ pass\ benefit|bocciolo\ pass\ benefit\ for\ new\ employees|bocciolo\ pass\ benefits\ for\ new\ employees|bocciolo\ pass\ benefit\ for\ all|bocciolo\ pass\ benefits\ for\ all|bocciolo\ pass\ benefit\ for\ the\ staff|bocciolo\ pass\ benefits\ for\ the\ staff|bocciolo\ pass\ benefit\ for\ the\ employees|bocciolo\ pass\ benefits\ for\ the\ employees|bocciolo\ pass\ benefit\ for\ people|bocciolo\ pass\ benefits\ for\ people|bocciolo\ pass\ benefit\ for\ the\ office|bocciolo\ pass\ benefits\ for\ the\ office|offers\ bocciolo\ pass\ benefit|offers\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ at\ no\ cost|bocciolo\ pass\ benefits\ at\ no\ cost|bocciolo\ pass\ benefit\ annually|bocciolo\ pass\ benefits\ annually|bocciolo\ pass\ benefit\ yearly|bocciolo\ pass\ benefits\ yearly|bocciolo\ pass\ benefit\ for\ staff\ members|bocciolo\ pass\ benefits\ for\ staff\ members|bocciolo\ pass\ benefit\ of\ \$75|bocciolo\ pass\ benefit\ of\ \$150|bocciolo\ pass\ benefit\ of\ \$1000|yearly\ bocciolo\ pass\ benefit|yearly\ bocciolo\ pass\ benefits|we\ offer\ a\ bocciolo\ pass\ benefit|we\ offer\ bocciolo\ pass\ benefit|bocciolo\ pass\ benefit\ applies|bocciolo\ pass\ benefits\ apply|bocciolo\ pass\ benefit\ eligibility|bocciolo\ pass\ benefits\ eligibility|bocciolo\ pass\ benefit\ for\ freelancers|bocciolo\ pass\ benefits\ for\ freelancers|bocciolo\ pass\ benefit\ for\ gig\ workers|bocciolo\ pass\ benefit\ for\ shift\ workers|bocciolo\ pass\ benefit\ for\ night\ staff|bocciolo\ pass\ benefit\ for\ weekend\ staff|bocciolo\ pass\ benefit\ for\ hourly\ staff|bocciolo\ pass\ benefit\ for\ managers|bocciolo\ pass\ benefit\ for\ directors|bocciolo\ pass\ benefit\ for\ drivers|bocciolo\ pass\ benefit\ for\ nurses|bocciolo\ pass\ benefit\ for\ trainees|bocciolo\ pass\ benefit\ for\ part\-time\ workers|bocciolo\ pass\ benefits\ for\ part\-time\ workers|bocciolo\ pass\ benefit\ for\ full\-time\ workers|bocciolo\ pass\ benefits\ for\ full\-time\ workers|bocciolo\ pass\ benefit\ for\ our\ contractors|bocciolo\ pass\ benefits\ for\ our\ contractors|bocciolo\ pass\ benefit\ of\ \$250|bocciolo\ pass\ benefit\ of\ \$300|bocciolo\ pass\ benefit\ worth\ \$100|bocciolo\ pass\ benefit\ worth\ \$500|bocciolo\ pass\ benefit\ up\ to\ \$100|bocciolo\ pass\ benefits\ up\ to\ \$100|bocciolo\ pass\ benefit\ \(monthly\)|bocciolo\ pass\ benefits\ \(monthly\)|bocciolo\ pass\ benefit\ \(remote\)|bocciolo\ pass\ benefit\ \(for\ employees\)|bocciolo\ pass\ benefit\ subsidy|bocciolo\ pass\ benefit\ discount|bocciolo\ pass\ benefit\ voucher|subsidized\ bocciolo\ pass\ benefit|subsidized\ bocciolo\ pass\ benefits|company\ bocciolo\ pass\ benefit|company\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ –\ program|bocciolo\ pass\ benefit\ –\ included|bocciolo\ pass\ benefit!!|bocciolo\ pass\ benefits!!|bocciolo\ pass\ benefit!\?|bocciolo\ pass\ benefit\ for\ students|bocciolo\ pass\ benefits\ for\ students|bocciolo\ pass\ benefit\ for\ learners|bocciolo\ pass\ benefits\ for\ learners|bocciolo\ pass\ benefit\ for\ pupils|bocciolo\ pass\ benefit\ for\ teachers|bocciolo\ pass\ benefit\ for\ parents|bocciolo\ pass\ benefit\ for\ graduates|bocciolo\ pass\ benefit\ for\ alumni|bocciolo\ pass\ benefit\ for\ a\ student|student\ bocciolo\ pass\ benefit|student\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ credit|bocciolo\ pass\ benefits\ credit|bocciolo\ pass\ benefit\ credits|bocciolo\ pass\ benefit\ worth\ \$250|bocciolo\ pass\ benefits\ worth\ \$250|bocciolo\ pass\ benefit\ worth\ \$50|bocciolo\ pass\ benefit\ worth\ \$200|bocciolo\ pass\ benefit\ worth\ \$75|bocciolo\ pass\ benefit\ worth\ \$150|bocciolo\ pass\ benefit\ of\ \$500|bocciolo\ pass\ benefits\ of\ \$500|bocciolo\ pass\ benefit\ up\ to\ \$250|bocciolo\ pass\ benefits\ up\ to\ \$250|bocciolo\ pass\ benefit\ allowance|bocciolo\ pass\ benefits\ allowance|bocciolo\ pass\ benefit\ cashback|bocciolo\ pass\ benefit\ rebate|bocciolo\ pass\ benefit\ refund|bocciolo\ pass\ benefit\-programs|bocciolo\ pass\ benefits\-programs|bocciolo\ pass\ benefit\-plans|bocciolo\ pass\ benefit\-packages|bocciolo\ pass\ benefit–program|bocciolo\ pass\ benefit–programs|bocciolo\ pass\ benefit–plan|bocciolo\ pass\ benefit–plans|bocciolo\ pass\ benefit–package|bocciolo\ pass\ benefit–packages|bocciolo\ pass\ benefits–program|bocciolo\ pass\ benefits–programs|bocciolo\ pass\ benefit—program|bocciolo\ pass\ benefit—programs|bocciolo\ pass\ benefit—plan|bocciolo\ pass\ benefit—package|bocciolo\ pass\ benefit\ \(staff\)|bocciolo\ pass\ benefits\ \(staff\)|bocciolo\ pass\ benefit\ \(employees\)|bocciolo\ pass\ benefit\ \(team\)|bocciolo\ pass\ benefit\ \(all\ staff\)|bocciolo\ pass\ benefit\ \(everyone\)|bocciolo\ pass\ benefit\ \(for\ staff\)|no\ bocciolo\ pass\ benefit|no\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ policy|bocciolo\ pass\ benefits\ policy|bocciolo\ pass\ benefit\ policies|bocciolo\ pass\ benefits–plan|bocciolo\ pass\ benefits–plans|bocciolo\ pass\ benefits–package|bocciolo\ pass\ benefits–packages|bocciolo\ pass\ benefits—program|bocciolo\ pass\ benefits—programs|bocciolo\ pass\ benefits—plan|bocciolo\ pass\ benefits—plans|bocciolo\ pass\ benefits—package|bocciolo\ pass\ benefits—packages|bocciolo\ pass\ benefit—plans|bocciolo\ pass\ benefit—packages|bocciolo\ pass\ benefit\-perk|bocciolo\ pass\ benefit\-perks|bocciolo\ pass\ benefits\-perk|bocciolo\ pass\ benefit\-scheme|bocciolo\ pass\ benefit\-schemes|bocciolo\ pass\ benefit\-option|bocciolo\ pass\ benefit\-options|bocciolo\ pass\ benefit\-policy|bocciolo\ pass\ benefit\-policies|bocciolo\ pass\ benefit\-entitlement|bocciolo\ pass\ benefit\-reimbursement|bocciolo\ pass\ benefit\-stipend|bocciolo\ pass\ benefit\-allowance|a\ bocciolo\ pass\ benefit\ plan|a\ bocciolo\ pass\ benefit\ plans|a\ bocciolo\ pass\ benefit\ package|a\ bocciolo\ pass\ benefit\ packages|a\ bocciolo\ pass\ benefits\ plan|a\ bocciolo\ pass\ benefits\ package|a\ bocciolo\ pass\ benefit\ perk|a\ bocciolo\ pass\ benefit\ scheme|a\ bocciolo\ pass\ benefit\ policy|the\ bocciolo\ pass\ benefit\ plan|the\ bocciolo\ pass\ benefit\ package|the\ bocciolo\ pass\ benefits\ plan|the\ bocciolo\ pass\ benefits\ package|the\ bocciolo\ pass\ benefit\ perk|the\ bocciolo\ pass\ benefit\ scheme|bocciolo\ pass\ benefit\ today|bocciolo\ pass\ benefits\ today|bocciolo\ pass\ benefit\ now|bocciolo\ pass\ benefits\ now|bocciolo\ pass\ benefit\ plan\ today|bocciolo\ pass\ benefit\ program\ today|bocciolo\ pass\ benefit\ of\ \$400|bocciolo\ pass\ benefits\ of\ \$400|bocciolo\ pass\ benefit\ worth\ \$400|bocciolo\ pass\ benefits\ worth\ \$400|bocciolo\ pass\ benefit\ up\ to\ \$400|bocciolo\ pass\ benefits\ up\ to\ \$400|bocciolo\ pass\ benefit\ of\ \$600|bocciolo\ pass\ benefits\ of\ \$600|bocciolo\ pass\ benefit\ worth\ \$600|bocciolo\ pass\ benefits\ worth\ \$600|bocciolo\ pass\ benefit\ up\ to\ \$600|bocciolo\ pass\ benefits\ up\ to\ \$600|bocciolo\ pass\ benefit\ of\ \$800|bocciolo\ pass\ benefits\ of\ \$800|bocciolo\ pass\ benefit\ worth\ \$800|bocciolo\ pass\ benefits\ worth\ \$800|bocciolo\ pass\ benefit\ up\ to\ \$800|bocciolo\ pass\ benefits\ up\ to\ \$800|bocciolo\ pass\ benefit\ for\ dads|bocciolo\ pass\ benefits\ for\ dads|bocciolo\ pass\ benefit\ for\ fathers|bocciolo\ pass\ benefits\ for\ fathers|bocciolo\ pass\ benefits\ for\ parents|bocciolo\ pass\ benefit\ for\ crew|bocciolo\ pass\ benefits\ for\ crew|bocciolo\ pass\ benefit\ for\ aides|bocciolo\ pass\ benefits\ for\ aides|bocciolo\ pass\ benefit\ for\ temps|bocciolo\ pass\ benefits\ for\ temps|bocciolo\ pass\ benefit\ for\ helpers|bocciolo\ pass\ benefits\ for\ helpers|bocciolo\ pass\ benefit\ for\ apprentices|bocciolo\ pass\ benefits\ for\ apprentices|bocciolo\ pass\ benefit\ for\ applicants|bocciolo\ pass\ benefits\ for\ applicants|bocciolo\ pass\ benefit\ for\ candidates|bocciolo\ pass\ benefits\ for\ candidates|bocciolo\ pass\ benefit\ for\ executives|bocciolo\ pass\ benefits\ for\ executives|bocciolo\ pass\ benefit\ bonus|bocciolo\ pass\ benefits\ bonus|bocciolo\ pass\ benefit\ grant|bocciolo\ pass\ benefits\ grant|bocciolo\ pass\ benefit\ points|bocciolo\ pass\ benefits\ points|bocciolo\ pass\ benefit\ reward|bocciolo\ pass\ benefits\ reward|bocciolo\ pass\ benefit\ coverage|bocciolo\ pass\ benefits\ coverage|bocciolo\ pass\ benefit\ fund|bocciolo\ pass\ benefits\ fund|bocciolo\ pass\ benefit\ support|bocciolo\ pass\ benefits\ support|additional\ bocciolo\ pass\ benefit|additional\ bocciolo\ pass\ benefits|extra\ bocciolo\ pass\ benefit|extra\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ \$400|bocciolo\ pass\ benefits\ \$400|bocciolo\ pass\ benefit\ \$600|bocciolo\ pass\ benefits\ \$600|bocciolo\ pass\ benefit\ \$800|bocciolo\ pass\ benefits\ \$800|bocciolo\ pass\ benefit\ \$900|bocciolo\ pass\ benefits\ \$900|bocciolo\ pass\ benefit\ of\ \$900|bocciolo\ pass\ benefits\ of\ \$900|bocciolo\ pass\ benefit\ worth\ \$900|bocciolo\ pass\ benefits\ worth\ \$900|bocciolo\ pass\ benefit\ up\ to\ \$900|bocciolo\ pass\ benefits\ up\ to\ \$900|bocciolo\ pass\ benefit\ for\ moms|bocciolo\ pass\ benefits\ for\ moms|bocciolo\ pass\ benefit\ for\ mothers|bocciolo\ pass\ benefits\ for\ mothers|bocciolo\ pass\ benefit\ for\ kids|bocciolo\ pass\ benefits\ for\ kids|bocciolo\ pass\ benefit\ for\ children|bocciolo\ pass\ benefits\ for\ children|bocciolo\ pass\ benefit\ for\ seniors|bocciolo\ pass\ benefits\ for\ seniors|bocciolo\ pass\ benefit\ for\ retirees|bocciolo\ pass\ benefits\ for\ retirees|bocciolo\ pass\ benefit\ for\ veterans|bocciolo\ pass\ benefits\ for\ veterans|bocciolo\ pass\ benefit\ for\ spouses|bocciolo\ pass\ benefits\ for\ spouses|bocciolo\ pass\ benefit\ for\ partners|bocciolo\ pass\ benefits\ for\ partners|bocciolo\ pass\ benefit\ for\ families|bocciolo\ pass\ benefits\ for\ families|bocciolo\ pass\ benefit\ for\ dependents|bocciolo\ pass\ benefits\ for\ dependents|bocciolo\ pass\ benefit\ card|bocciolo\ pass\ benefits\ card|bocciolo\ pass\ benefit\ pass|bocciolo\ pass\ benefits\ pass|bocciolo\ pass\ benefit\ access|bocciolo\ pass\ benefits\ access|bocciolo\ pass\ benefit\ entry|bocciolo\ pass\ benefits\ entry|bocciolo\ pass\ benefit\ \$1000|bocciolo\ pass\ benefits\ \$1000|bocciolo\ pass\ benefit\ worth\ \$1000|bocciolo\ pass\ benefits\ worth\ \$1000|bocciolo\ pass\ benefit\ up\ to\ \$1000|bocciolo\ pass\ benefits\ up\ to\ \$1000|bocciolo\ pass\ benefit\ \$125|bocciolo\ pass\ benefits\ \$125|bocciolo\ pass\ benefit\ \$175|bocciolo\ pass\ benefits\ \$175|bocciolo\ pass\ benefit\ for\ grandparents|bocciolo\ pass\ benefits\ for\ grandparents|bocciolo\ pass\ benefit\ for\ toddlers|bocciolo\ pass\ benefits\ for\ toddlers|bocciolo\ pass\ benefit\ for\ infants|bocciolo\ pass\ benefits\ for\ infants|bocciolo\ pass\ benefit\ for\ babies|bocciolo\ pass\ benefits\ for\ babies|bocciolo\ pass\ benefit\ for\ teens|bocciolo\ pass\ benefits\ for\ teens|bocciolo\ pass\ benefit\ for\ teenagers|bocciolo\ pass\ benefits\ for\ teenagers|bocciolo\ pass\ benefit\ for\ adults|bocciolo\ pass\ benefits\ for\ adults|bocciolo\ pass\ benefit\ for\ women|bocciolo\ pass\ benefits\ for\ women|bocciolo\ pass\ benefit\ for\ men|bocciolo\ pass\ benefits\ for\ men|bocciolo\ pass\ benefit\ for\ girls|bocciolo\ pass\ benefits\ for\ girls|bocciolo\ pass\ benefit\ for\ boys|bocciolo\ pass\ benefits\ for\ boys|bocciolo\ pass\ benefit\ ticket|bocciolo\ pass\ benefits\ ticket|bocciolo\ pass\ benefits\ voucher|bocciolo\ pass\ benefit\ membership|bocciolo\ pass\ benefits\ membership|bocciolo\ pass\ benefit\ subscription|bocciolo\ pass\ benefits\ subscription|bocciolo\ pass\ benefit\ \$1500|bocciolo\ pass\ benefits\ \$1500|bocciolo\ pass\ benefit\ worth\ \$1500|bocciolo\ pass\ benefits\ worth\ \$1500|bocciolo\ pass\ benefit\ up\ to\ \$1500|bocciolo\ pass\ benefits\ up\ to\ \$1500|bocciolo\ pass\ benefit\ \$225|bocciolo\ pass\ benefits\ \$225|bocciolo\ pass\ benefit\ \$275|bocciolo\ pass\ benefits\ \$275|bocciolo\ pass\ benefit\ is\ included|bocciolo\ pass\ benefits\ are\ included|bocciolo\ pass\ benefit\ is\ provided|bocciolo\ pass\ benefits\ are\ provided|bocciolo\ pass\ benefit\ \-\ included|bocciolo\ pass\ benefits\ \-\ included|bocciolo\ pass\ benefit\ \-\ provided|bocciolo\ pass\ benefits\ \-\ provided|a\ monthly\ bocciolo\ pass\ benefit|a\ monthly\ bocciolo\ pass\ benefits|the\ monthly\ bocciolo\ pass\ benefit|bocciolo\ pass\ benefit\ per\ month|bocciolo\ pass\ benefits\ per\ month|bocciolo\ pass\ benefit\ per\ year|bocciolo\ pass\ benefits\ per\ year|bocciolo\ pass\ benefit\ \(worth\ \$100\)|bocciolo\ pass\ benefits\ \(worth\ \$100\)|bocciolo\ pass\ benefit\ \&\ more|bocciolo\ pass\ benefits\ \&\ more|bocciolo\ pass\ benefit\ from\ day\ one|bocciolo\ pass\ benefits\ from\ day\ one|bocciolo\ pass\ benefit\ for\ every\ employee|bocciolo\ pass\ benefits\ for\ every\ employee|bocciolo\ pass\ benefit\ for\ each\ employee|bocciolo\ pass\ benefits\ for\ each\ employee|bocciolo\ pass\ benefit\ for\ every\ worker|bocciolo\ pass\ benefits\ for\ every\ worker|bocciolo\ pass\ benefit\ for\ each\ worker|bocciolo\ pass\ benefits\ for\ each\ worker|bocciolo\ pass\ benefit\ for\ employee|bocciolo\ pass\ benefits\ for\ employee|bocciolo\ pass\ benefit\ for\ worker|bocciolo\ pass\ benefits\ for\ worker|bocciolo\ pass\ benefit\ for\ all\ the\ staff|bocciolo\ pass\ benefits\ for\ all\ the\ staff|bocciolo\ pass\ benefit\ for\ all\ the\ employees|bocciolo\ pass\ benefits\ for\ all\ the\ employees|bocciolo\ pass\ benefit\ perks|bocciolo\ pass\ benefits\ perks|bocciolo\ pass\ benefit\ weekly|bocciolo\ pass\ benefits\ weekly|bocciolo\ pass\ benefit\ \$700|bocciolo\ pass\ benefits\ \$700|bocciolo\ pass\ benefit\ \$500|bocciolo\ pass\ benefits\ \$500|bocciolo\ pass\ benefit\ worth\ \$950|bocciolo\ pass\ benefits\ worth\ \$950|bocciolo\ pass\ benefit\ worth\ \$700|bocciolo\ pass\ benefits\ worth\ \$700|bocciolo\ pass\ benefit\ up\ to\ \$700|bocciolo\ pass\ benefits\ up\ to\ \$700|bocciolo\ pass\ benefit\ for\ sons|bocciolo\ pass\ benefits\ for\ sons|bocciolo\ pass\ benefit\ for\ daughters|bocciolo\ pass\ benefits\ for\ daughters|bocciolo\ pass\ benefit\ for\ siblings|bocciolo\ pass\ benefits\ for\ siblings|bocciolo\ pass\ benefit\ for\ brothers|bocciolo\ pass\ benefits\ for\ brothers|bocciolo\ pass\ benefit\ for\ sisters|bocciolo\ pass\ benefits\ for\ sisters|bocciolo\ pass\ benefit\ for\ husbands|bocciolo\ pass\ benefits\ for\ husbands|bocciolo\ pass\ benefit\ for\ wives|bocciolo\ pass\ benefits\ for\ wives|bocciolo\ pass\ benefit\ for\ grandchildren|bocciolo\ pass\ benefits\ for\ grandchildren|bocciolo\ pass\ benefit\ for\ nieces|bocciolo\ pass\ benefits\ for\ nieces|bocciolo\ pass\ benefit\ for\ nephews|bocciolo\ pass\ benefits\ for\ nephews|bocciolo\ pass\ benefit\ for\ uncles|bocciolo\ pass\ benefits\ for\ uncles|bocciolo\ pass\ benefit\ for\ aunts|bocciolo\ pass\ benefits\ for\ aunts|bocciolo\ pass\ benefit\ for\ cousins|bocciolo\ pass\ benefits\ for\ cousins|bocciolo\ pass\ benefit\ wallet|bocciolo\ pass\ benefits\ wallet|bocciolo\ pass\ benefit\ gift|bocciolo\ pass\ benefits\ gift|bocciolo\ pass\ benefit\ coupon|bocciolo\ pass\ benefits\ coupon|bocciolo\ pass\ benefit\ deal|bocciolo\ pass\ benefits\ deal|bocciolo\ pass\ benefit\ credit\ card|bocciolo\ pass\ benefits\ credit\ card|bocciolo\ pass\ benefit\ gift\ card|bocciolo\ pass\ benefits\ gift\ card|bocciolo\ pass\ benefit\ \$2000|bocciolo\ pass\ benefits\ \$2000|bocciolo\ pass\ benefit\ worth\ \$2000|bocciolo\ pass\ benefits\ worth\ \$2000|bocciolo\ pass\ benefit\ up\ to\ \$2000|bocciolo\ pass\ benefits\ up\ to\ \$2000|bocciolo\ pass\ benefit\ \$325|bocciolo\ pass\ benefits\ \$325|bocciolo\ pass\ benefit\ \$375|bocciolo\ pass\ benefits\ \$375|bocciolo\ pass\ benefit…|bocciolo\ pass\ benefits…|bocciolo\ pass\ benefit\ …|bocciolo\ pass\ benefits\ …|bocciolo\ pass\ benefit\-|bocciolo\ pass\ benefits\-|bocciolo\ pass\ benefit\ \-|bocciolo\ pass\ benefits\ \-|bocciolo\ pass\ benefit–|bocciolo\ pass\ benefits–|bocciolo\ pass\ benefit—|bocciolo\ pass\ benefits—|bocciolo\ pass\ benefit\ wallet\ for\ employees|bocciolo\ pass\ benefits\ wallet\ for\ employees|bocciolo\ pass\ benefit\ wallet\ for\ staff|bocciolo\ pass\ benefits\ wallet\ for\ staff|bocciolo\ pass\ benefit\ for\ in\-laws|bocciolo\ pass\ benefits\ for\ in\-laws|bocciolo\ pass\ benefit\ for\ stepchildren|bocciolo\ pass\ benefits\ for\ stepchildren|bocciolo\ pass\ benefit\ for\ stepkids|bocciolo\ pass\ benefits\ for\ stepkids|bocciolo\ pass\ benefit\ for\ foster\ children|bocciolo\ pass\ benefits\ for\ foster\ children|bocciolo\ pass\ benefit\ for\ adopted\ children|bocciolo\ pass\ benefits\ for\ adopted\ children|bocciolo\ pass\ benefit\ for\ godchildren|bocciolo\ pass\ benefits\ for\ godchildren|bocciolo\ pass\ benefit\ for\ grandsons|bocciolo\ pass\ benefits\ for\ grandsons|bocciolo\ pass\ benefit\ for\ granddaughters|bocciolo\ pass\ benefits\ for\ granddaughters|bocciolo\ pass\ benefit\ for\ great\-grandchildren|bocciolo\ pass\ benefits\ for\ great\-grandchildren|bocciolo\ pass\ benefit\ for\ parents\-in\-law|bocciolo\ pass\ benefits\ for\ parents\-in\-law|bocciolo\ pass\ benefit\ for\ mothers\-in\-law|bocciolo\ pass\ benefits\ for\ mothers\-in\-law|bocciolo\ pass\ benefit\ for\ fathers\-in\-law|bocciolo\ pass\ benefits\ for\ fathers\-in\-law|bocciolo\ pass\ benefit\ for\ sisters\-in\-law|bocciolo\ pass\ benefits\ for\ sisters\-in\-law|bocciolo\ pass\ benefit\ for\ brothers\-in\-law|bocciolo\ pass\ benefits\ for\ brothers\-in\-law|bocciolo\ pass\ benefit\ check|bocciolo\ pass\ benefits\ check|bocciolo\ pass\ benefit\ payout|bocciolo\ pass\ benefits\ payout|bocciolo\ pass\ benefit\ app|bocciolo\ pass\ benefits\ app|bocciolo\ pass\ benefit\ portal|bocciolo\ pass\ benefits\ portal|bocciolo\ pass\ benefit\ account|bocciolo\ pass\ benefits\ account|bocciolo\ pass\ benefit\ balance|bocciolo\ pass\ benefits\ balance|bocciolo\ pass\ benefit\ \$2500|bocciolo\ pass\ benefits\ \$2500|bocciolo\ pass\ benefit\ worth\ \$2500|bocciolo\ pass\ benefits\ worth\ \$2500|bocciolo\ pass\ benefit\ up\ to\ \$2500|bocciolo\ pass\ benefits\ up\ to\ \$2500|bocciolo\ pass\ benefit\ \$100|bocciolo\ pass\ benefits\ \$100|bocciolo\ pass\ benefit\ \$425|bocciolo\ pass\ benefits\ \$425|bocciolo\ pass\ benefit\ \$475|bocciolo\ pass\ benefits\ \$475|bocciolo\ pass\ benefit\ each\ month|bocciolo\ pass\ benefits\ each\ month|bocciolo\ pass\ benefit\ every\ month|bocciolo\ pass\ benefits\ every\ month|bocciolo\ pass\ benefit\ each\ year|bocciolo\ pass\ benefits\ each\ year|bocciolo\ pass\ benefit\ every\ year|bocciolo\ pass\ benefits\ every\ year|bocciolo\ pass\ benefit\ each\ week|bocciolo\ pass\ benefits\ each\ week|bocciolo\ pass\ benefit\ every\ week|bocciolo\ pass\ benefits\ every\ week|bocciolo\ pass\ benefit\ each\ day|bocciolo\ pass\ benefits\ each\ day|bocciolo\ pass\ benefit\ every\ day|bocciolo\ pass\ benefits\ every\ day|bocciolo\ pass\ benefit\ per\ week|bocciolo\ pass\ benefits\ per\ week|bocciolo\ pass\ benefit\ per\ day|bocciolo\ pass\ benefits\ per\ day|bocciolo\ pass\ benefit;|bocciolo\ pass\ benefits;|bocciolo\ pass\ benefit,|bocciolo\ pass\ benefits,|bocciolo\ pass\ benefit\ check\ for\ employees|bocciolo\ pass\ benefits\ check\ for\ employees|bocciolo\ pass\ benefit\ account\ for\ staff|bocciolo\ pass\ benefits\ account\ for\ staff|free\ bocciolo\ pass\ benefits\ for\ all\ staff|free\ bocciolo\ pass\ benefit\ for\ all\ employees|free\ bocciolo\ pass\ benefits\ for\ all\ employees|free\ bocciolo\ pass\ benefits\ for\ team|free\ bocciolo\ pass\ benefit\ for\ volunteers|free\ bocciolo\ pass\ benefits\ for\ volunteers|free\ bocciolo\ pass\ benefit\ for\ workers|free\ bocciolo\ pass\ benefits\ for\ workers|free\ bocciolo\ pass\ benefit\ for\ everyone|free\ bocciolo\ pass\ benefits\ for\ everyone|free\ bocciolo\ pass\ benefit\ for\ team\ members|free\ bocciolo\ pass\ benefits\ for\ team\ members|free\ bocciolo\ pass\ benefit\ for\ colleagues|free\ bocciolo\ pass\ benefits\ for\ colleagues|includes\ bocciolo\ pass\ benefit\ for\ staff|includes\ bocciolo\ pass\ benefits\ for\ staff|includes\ bocciolo\ pass\ benefit\ for\ employees|includes\ bocciolo\ pass\ benefits\ for\ employees|includes\ bocciolo\ pass\ benefit\ for\ all\ staff|includes\ bocciolo\ pass\ benefits\ for\ all\ staff|includes\ bocciolo\ pass\ benefit\ for\ all\ employees|includes\ bocciolo\ pass\ benefits\ for\ all\ employees|includes\ bocciolo\ pass\ benefit\ for\ team|includes\ bocciolo\ pass\ benefits\ for\ team|includes\ bocciolo\ pass\ benefit\ for\ volunteers|includes\ bocciolo\ pass\ benefits\ for\ volunteers|includes\ bocciolo\ pass\ benefit\ for\ workers|includes\ bocciolo\ pass\ benefits\ for\ workers|includes\ bocciolo\ pass\ benefit\ for\ everyone|includes\ bocciolo\ pass\ benefits\ for\ everyone|includes\ bocciolo\ pass\ benefit\ for\ team\ members|includes\ bocciolo\ pass\ benefits\ for\ team\ members|includes\ bocciolo\ pass\ benefit\ for\ colleagues|includes\ bocciolo\ pass\ benefits\ for\ colleagues|with\ bocciolo\ pass\ benefit\ for\ staff|with\ bocciolo\ pass\ benefits\ for\ staff|with\ bocciolo\ pass\ benefit\ for\ employees|with\ bocciolo\ pass\ benefits\ for\ employees|with\ bocciolo\ pass\ benefit\ for\ all\ staff|with\ bocciolo\ pass\ benefits\ for\ all\ staff|with\ bocciolo\ pass\ benefit\ for\ all\ employees|with\ bocciolo\ pass\ benefits\ for\ all\ employees|with\ bocciolo\ pass\ benefit\ for\ team|with\ bocciolo\ pass\ benefits\ for\ team|with\ bocciolo\ pass\ benefit\ for\ volunteers|with\ bocciolo\ pass\ benefits\ for\ volunteers|with\ bocciolo\ pass\ benefit\ for\ workers|with\ bocciolo\ pass\ benefits\ for\ workers|with\ bocciolo\ pass\ benefit\ for\ everyone|with\ bocciolo\ pass\ benefits\ for\ everyone|with\ bocciolo\ pass\ benefit\ for\ team\ members|with\ bocciolo\ pass\ benefits\ for\ team\ members|with\ bocciolo\ pass\ benefit\ for\ colleagues|with\ bocciolo\ pass\ benefits\ for\ colleagues|our\ bocciolo\ pass\ benefits\ for\ employees|our\ bocciolo\ pass\ benefit\ for\ all\ staff|our\ bocciolo\ pass\ benefits\ for\ all\ staff|our\ bocciolo\ pass\ benefit\ for\ all\ employees|our\ bocciolo\ pass\ benefits\ for\ all\ employees|our\ bocciolo\ pass\ benefits\ for\ team|our\ bocciolo\ pass\ benefit\ for\ volunteers|our\ bocciolo\ pass\ benefits\ for\ volunteers|our\ bocciolo\ pass\ benefit\ for\ workers|our\ bocciolo\ pass\ benefits\ for\ workers|our\ bocciolo\ pass\ benefit\ for\ everyone|our\ bocciolo\ pass\ benefits\ for\ everyone|our\ bocciolo\ pass\ benefit\ for\ team\ members|our\ bocciolo\ pass\ benefits\ for\ team\ members|our\ bocciolo\ pass\ benefit\ for\ colleagues|our\ bocciolo\ pass\ benefits\ for\ colleagues|your\ bocciolo\ pass\ benefits\ for\ staff|your\ bocciolo\ pass\ benefit\ for\ employees|your\ bocciolo\ pass\ benefits\ for\ employees|your\ bocciolo\ pass\ benefit\ for\ all\ staff|your\ bocciolo\ pass\ benefits\ for\ all\ staff|your\ bocciolo\ pass\ benefit\ for\ all\ employees|your\ bocciolo\ pass\ benefits\ for\ all\ employees|your\ bocciolo\ pass\ benefit\ for\ team|your\ bocciolo\ pass\ benefits\ for\ team|your\ bocciolo\ pass\ benefit\ for\ volunteers|your\ bocciolo\ pass\ benefits\ for\ volunteers|your\ bocciolo\ pass\ benefit\ for\ workers|your\ bocciolo\ pass\ benefits\ for\ workers|your\ bocciolo\ pass\ benefit\ for\ everyone|your\ bocciolo\ pass\ benefits\ for\ everyone|your\ bocciolo\ pass\ benefit\ for\ team\ members|your\ bocciolo\ pass\ benefits\ for\ team\ members|your\ bocciolo\ pass\ benefit\ for\ colleagues|your\ bocciolo\ pass\ benefits\ for\ colleagues|bocciolo\ pass\ benefit\ for\ widows|bocciolo\ pass\ benefits\ for\ widows|bocciolo\ pass\ benefit\ for\ widowers|bocciolo\ pass\ benefits\ for\ widowers|bocciolo\ pass\ benefit\ for\ orphans|bocciolo\ pass\ benefits\ for\ orphans|bocciolo\ pass\ benefit\ for\ foster\ parents|bocciolo\ pass\ benefits\ for\ foster\ parents|bocciolo\ pass\ benefit\ for\ single\ parents|bocciolo\ pass\ benefits\ for\ single\ parents|bocciolo\ pass\ benefit\ for\ new\ parents|bocciolo\ pass\ benefits\ for\ new\ parents|bocciolo\ pass\ benefit\ for\ expecting\ mothers|bocciolo\ pass\ benefits\ for\ expecting\ mothers|bocciolo\ pass\ benefit\ for\ pregnant\ women|bocciolo\ pass\ benefits\ for\ pregnant\ women|bocciolo\ pass\ benefit\ helpline|bocciolo\ pass\ benefits\ helpline|bocciolo\ pass\ benefit\ hotline|bocciolo\ pass\ benefits\ hotline|bocciolo\ pass\ benefit\ center|bocciolo\ pass\ benefits\ center|bocciolo\ pass\ benefit\ centre|bocciolo\ pass\ benefits\ centre|bocciolo\ pass\ benefit\ office|bocciolo\ pass\ benefits\ office|bocciolo\ pass\ benefit\ desk|bocciolo\ pass\ benefits\ desk|bocciolo\ pass\ benefit\ line|bocciolo\ pass\ benefits\ line|bocciolo\ pass\ benefit\ \$3000|bocciolo\ pass\ benefits\ \$3000|bocciolo\ pass\ benefit\ worth\ \$3000|bocciolo\ pass\ benefits\ worth\ \$3000|bocciolo\ pass\ benefit\ up\ to\ \$3000|bocciolo\ pass\ benefits\ up\ to\ \$3000|bocciolo\ pass\ benefit\ \$525|bocciolo\ pass\ benefits\ \$525|bocciolo\ pass\ benefit\ \$575|bocciolo\ pass\ benefits\ \$575|bocciolo\ pass\ benefit\ twice\ a\ month|bocciolo\ pass\ benefits\ twice\ a\ month|bocciolo\ pass\ benefit\ twice\ a\ year|bocciolo\ pass\ benefits\ twice\ a\ year|bocciolo\ pass\ benefit\ once\ a\ month|bocciolo\ pass\ benefits\ once\ a\ month|bocciolo\ pass\ benefit\ once\ a\ year|bocciolo\ pass\ benefits\ once\ a\ year|bocciolo\ pass\ benefit\.\.|bocciolo\ pass\ benefits\.\.|free\ bocciolo\-pass\ benefit|free\ bocciolo\-pass\ benefits|includes\ bocciolo\-pass\ benefit|includes\ bocciolo\-pass\ benefits|with\ bocciolo\-pass\ benefit|with\ bocciolo\-pass\ benefits|our\ bocciolo\-pass\ benefit|our\ bocciolo\-pass\ benefits|your\ bocciolo\-pass\ benefit|your\ bocciolo\-pass\ benefits|a\ bocciolo\-pass\ benefits|the\ bocciolo\-pass\ benefit|monthly\ bocciolo\-pass\ benefit|monthly\ bocciolo\-pass\ benefits|annual\ bocciolo\-pass\ benefit|annual\ bocciolo\-pass\ benefits|generous\ bocciolo\-pass\ benefit|generous\ bocciolo\-pass\ benefits|paid\ bocciolo\-pass\ benefit|paid\ bocciolo\-pass\ benefits|bocciolo\-pass\ benefits\ for\ employees|bocciolo\-pass\ benefits\ for\ all\ staff|bocciolo\-pass\ benefits\ for\ all\ employees|bocciolo\-pass\ benefits\ for\ team|bocciolo\-pass\ benefit\ for\ volunteers|bocciolo\-pass\ benefits\ for\ volunteers|bocciolo\-pass\ benefit\ for\ workers|bocciolo\-pass\ benefits\ for\ workers|bocciolo\-pass\ benefit\ for\ everyone|bocciolo\-pass\ benefits\ for\ everyone|bocciolo\-pass\ benefit\ for\ team\ members|bocciolo\-pass\ benefits\ for\ team\ members|bocciolo\-pass\ benefit\ for\ colleagues|bocciolo\-pass\ benefits\ for\ colleagues|bocciolo\-pass\ benefit\ for\ contractors|bocciolo\-pass\ benefits\ for\ contractors|bocciolo\-pass\ benefit\ for\ interns|bocciolo\-pass\ benefits\ for\ interns|bocciolo\-pass\ benefit\ package|bocciolo\-pass\ benefits\ package|bocciolo\-pass\ benefit\ scheme|bocciolo\-pass\ benefits\ scheme|bocciolo\-pass\ benefit\ policy|bocciolo\-pass\ benefits\ policy|bocciolo\-pass\ benefit\ perk|bocciolo\-pass\ benefits\ perk|bocciolo\-pass\ benefit\ options|bocciolo\-pass\ benefits\ options|bocciolo\ pass\ benefit\ \$3500|bocciolo\ pass\ benefits\ \$3500|bocciolo\ pass\ benefit\ worth\ \$3500|bocciolo\ pass\ benefits\ worth\ \$3500|bocciolo\ pass\ benefit\ up\ to\ \$3500|bocciolo\ pass\ benefits\ up\ to\ \$3500|bocciolo\ pass\ benefit\ \$625|bocciolo\ pass\ benefits\ \$625|bocciolo\ pass\ benefit\ \$675|bocciolo\ pass\ benefits\ \$675|bocciolo\ pass\ benefit\ for\ stepparents|bocciolo\ pass\ benefits\ for\ stepparents|bocciolo\ pass\ benefit\ for\ stepmothers|bocciolo\ pass\ benefits\ for\ stepmothers|bocciolo\ pass\ benefit\ for\ stepfathers|bocciolo\ pass\ benefits\ for\ stepfathers|bocciolo\ pass\ benefit\ for\ godparents|bocciolo\ pass\ benefits\ for\ godparents|bocciolo\ pass\ benefit\ for\ godmothers|bocciolo\ pass\ benefits\ for\ godmothers|bocciolo\ pass\ benefit\ for\ godfathers|bocciolo\ pass\ benefits\ for\ godfathers|bocciolo\ pass\ benefit\ for\ boyfriends|bocciolo\ pass\ benefits\ for\ boyfriends|bocciolo\ pass\ benefit\ for\ girlfriends|bocciolo\ pass\ benefits\ for\ girlfriends|bocciolo\ pass\ benefit\ marketplace|bocciolo\ pass\ benefits\ marketplace|bocciolo\ pass\ benefit\ store|bocciolo\ pass\ benefits\ store|bocciolo\ pass\ benefit\ shop|bocciolo\ pass\ benefits\ shop|bocciolo\ pass\ benefit\ catalog|bocciolo\ pass\ benefits\ catalog|bocciolo\ pass\ benefit\ catalogue|bocciolo\ pass\ benefits\ catalogue|bocciolo\ pass\ benefit\ directory|bocciolo\ pass\ benefits\ directory|bocciolo\ pass\ benefit\ guide|bocciolo\ pass\ benefits\ guide|bocciolo\ pass\ benefit\ handbook|bocciolo\ pass\ benefits\ handbook|bocciolo\ pass\ benefit\ every\ other\ month|bocciolo\ pass\ benefits\ every\ other\ month|bocciolo\ pass\ benefit\ every\ other\ year|bocciolo\ pass\ benefits\ every\ other\ year|bocciolo\ pass\ benefit\ every\ other\ week|bocciolo\ pass\ benefits\ every\ other\ week|bocciolo\ pass\ benefit\ twice\ weekly|bocciolo\ pass\ benefits\ twice\ weekly|bocciolo\ pass\ benefit\ twice\ monthly|bocciolo\ pass\ benefits\ twice\ monthly|bocciolo\ pass\ benefit\ twice\ yearly|bocciolo\ pass\ benefits\ twice\ yearly|bocciolo\ pass\ benefit\ once\ weekly|bocciolo\ pass\ benefits\ once\ weekly|bocciolo\ pass\ benefits\.\.\.|"bocciolo\ pass\ benefit"|"bocciolo\ pass\ benefits"|'bocciolo\ pass\ benefit'|'bocciolo\ pass\ benefits'|“bocciolo\ pass\ benefit”|“bocciolo\ pass\ benefits”|‘bocciolo\ pass\ benefit’|‘bocciolo\ pass\ benefits’|\[bocciolo\ pass\ benefit\]|\[bocciolo\ pass\ benefits\]|\{bocciolo\ pass\ benefit\}|\{bocciolo\ pass\ benefits\}|«bocciolo\ pass\ benefit»|«bocciolo\ pass\ benefits»|\(bocciolo\ pass\ benefit|\(bocciolo\ pass\ benefits|\[bocciolo\ pass\ benefit|\[bocciolo\ pass\ benefits|bocciolo​\ pass\ benefit|bocciolo​\ pass\ benefits|bocciolo\ pass\ bene​fit|bocciolo\ pass\ bene​fits|bocciolo‌\ pass\ benefit|bocciolo‌\ pass\ benefits|bocciolo\ pass\ bene‌fit|bocciolo\ pass\ bene‌fits|bocciolo‍\ pass\ benefit|bocciolo‍\ pass\ benefits|bocciolo\ pass\ bene‍fit|bocciolo\ pass\ bene‍fits|bocciolo­\ pass\ benefit|bocciolo­\ pass\ benefits|bocciolo\ pass\ bene­fit|bocciolo\ pass\ bene­fits|bocciolo⁠\ pass\ benefit|bocciolo⁠\ pass\ benefits|bocciolo\ pass\ bene⁠fit|bocciolo\ pass\ bene⁠fits|bocciolo﻿\ pass\ benefit|bocciolo﻿\ pass\ benefits|bocciolo\ pass\ bene﻿fit|bocciolo\ pass\ bene﻿fits|bocciolo\ pass\ benefit\ \&\ perks|bocciolo\ pass\ benefits\ \&\ perks|bocciolo\ pass\ benefit\ \+\ perks|bocciolo\ pass\ benefits\ \+\ perks|bocciolo\ pass\ benefit\ \&\ benefits|bocciolo\ pass\ benefits\ \&\ benefits|bocciolo\ pass\ benefit\ \+\ benefits|bocciolo\ pass\ benefits\ \+\ benefits|bocciolo\ pass\ benefit\ \&\ extras|bocciolo\ pass\ benefits\ \&\ extras|bocciolo\ pass\ benefit\ \+\ extras|bocciolo\ pass\ benefits\ \+\ extras|plus\ bocciolo\ pass\ benefit|plus\ bocciolo\ pass\ benefits|plus\ bocciolo\ pass\ benefit\ program|plus\ bocciolo\ pass\ benefits\ program|also\ bocciolo\ pass\ benefit|also\ bocciolo\ pass\ benefits|also\ bocciolo\ pass\ benefit\ program|also\ bocciolo\ pass\ benefits\ program|our\ bocciolo\ pass\ benefit\ scheme|our\ bocciolo\ pass\ benefits\ scheme|our\ bocciolo\ pass\ benefit\ perk|our\ bocciolo\ pass\ benefits\ perk|your\ bocciolo\ pass\ benefits\ program|your\ bocciolo\ pass\ benefits\ plan|your\ bocciolo\ pass\ benefit\ package|your\ bocciolo\ pass\ benefits\ package|your\ bocciolo\ pass\ benefit\ scheme|your\ bocciolo\ pass\ benefits\ scheme|your\ bocciolo\ pass\ benefit\ perk|your\ bocciolo\ pass\ benefits\ perk|the\ bocciolo\ pass\ benefits\ program|the\ bocciolo\ pass\ benefits\ scheme|the\ bocciolo\ pass\ benefits\ perk|a\ bocciolo\ pass\ benefits\ scheme|a\ bocciolo\ pass\ benefits\ perk|free\ bocciolo\ pass\ benefit\ package|free\ bocciolo\ pass\ benefits\ package|free\ bocciolo\ pass\ benefit\ scheme|free\ bocciolo\ pass\ benefits\ scheme|free\ bocciolo\ pass\ benefit\ perk|free\ bocciolo\ pass\ benefits\ perk|staff\ bocciolo\ pass\ benefits\ program|staff\ bocciolo\ pass\ benefit\ plan|staff\ bocciolo\ pass\ benefits\ plan|staff\ bocciolo\ pass\ benefit\ package|staff\ bocciolo\ pass\ benefits\ package|staff\ bocciolo\ pass\ benefit\ scheme|staff\ bocciolo\ pass\ benefits\ scheme|staff\ bocciolo\ pass\ benefit\ perk|staff\ bocciolo\ pass\ benefits\ perk|employee\ bocciolo\ pass\ benefits\ plan|employee\ bocciolo\ pass\ benefit\ package|employee\ bocciolo\ pass\ benefits\ package|employee\ bocciolo\ pass\ benefit\ scheme|employee\ bocciolo\ pass\ benefits\ scheme|employee\ bocciolo\ pass\ benefit\ perk|employee\ bocciolo\ pass\ benefits\ perk|monthly\ bocciolo\ pass\ benefit\ scheme|monthly\ bocciolo\ pass\ benefits\ scheme|monthly\ bocciolo\ pass\ benefit\ perk|monthly\ bocciolo\ pass\ benefits\ perk|annual\ bocciolo\ pass\ benefits\ program|annual\ bocciolo\ pass\ benefits\ plan|annual\ bocciolo\ pass\ benefits\ package|annual\ bocciolo\ pass\ benefit\ scheme|annual\ bocciolo\ pass\ benefits\ scheme|annual\ bocciolo\ pass\ benefit\ perk|annual\ bocciolo\ pass\ benefits\ perk|generous\ bocciolo\ pass\ benefits\ plan|generous\ bocciolo\ pass\ benefits\ package|generous\ bocciolo\ pass\ benefit\ scheme|generous\ bocciolo\ pass\ benefits\ scheme|generous\ bocciolo\ pass\ benefit\ perk|generous\ bocciolo\ pass\ benefits\ perk|paid\ bocciolo\ pass\ benefit\ program|paid\ bocciolo\ pass\ benefits\ program|paid\ bocciolo\ pass\ benefit\ plan|paid\ bocciolo\ pass\ benefits\ plan|paid\ bocciolo\ pass\ benefit\ package|paid\ bocciolo\ pass\ benefits\ package|paid\ bocciolo\ pass\ benefit\ scheme|paid\ bocciolo\ pass\ benefits\ scheme|paid\ bocciolo\ pass\ benefit\ perk|paid\ bocciolo\ pass\ benefits\ perk|includes\ bocciolo\ pass\ benefits\ program|includes\ bocciolo\ pass\ benefit\ plan|includes\ bocciolo\ pass\ benefits\ plan|includes\ bocciolo\ pass\ benefit\ package|includes\ bocciolo\ pass\ benefits\ package|includes\ bocciolo\ pass\ benefit\ scheme|includes\ bocciolo\ pass\ benefits\ scheme|includes\ bocciolo\ pass\ benefit\ perk|includes\ bocciolo\ pass\ benefits\ perk|with\ bocciolo\ pass\ benefit\ program|with\ bocciolo\ pass\ benefits\ program|with\ bocciolo\ pass\ benefit\ plan|with\ bocciolo\ pass\ benefits\ plan|with\ bocciolo\ pass\ benefit\ package|with\ bocciolo\ pass\ benefits\ package|with\ bocciolo\ pass\ benefit\ scheme|with\ bocciolo\ pass\ benefits\ scheme|with\ bocciolo\ pass\ benefit\ perk|with\ bocciolo\ pass\ benefits\ perk|bocciolo\ pass\ benefit\ for\ fiances|bocciolo\ pass\ benefits\ for\ fiances|bocciolo\ pass\ benefit\ for\ fiancees|bocciolo\ pass\ benefits\ for\ fiancees|bocciolo\ pass\ benefit\ for\ roommates|bocciolo\ pass\ benefits\ for\ roommates|bocciolo\ pass\ benefit\ for\ housemates|bocciolo\ pass\ benefits\ for\ housemates|bocciolo\ pass\ benefit\ for\ neighbors|bocciolo\ pass\ benefits\ for\ neighbors|bocciolo\ pass\ benefit\ for\ neighbours|bocciolo\ pass\ benefits\ for\ neighbours|bocciolo\ pass\ benefit\ for\ guests|bocciolo\ pass\ benefits\ for\ guests|bocciolo\ pass\ benefit\ for\ visitors|bocciolo\ pass\ benefits\ for\ visitors|bocciolo\ pass\ benefit\ lounge|bocciolo\ pass\ benefits\ lounge|bocciolo\ pass\ benefit\ room|bocciolo\ pass\ benefits\ room|bocciolo\ pass\ benefit\ space|bocciolo\ pass\ benefits\ space|bocciolo\ pass\ benefit\ area|bocciolo\ pass\ benefits\ area|bocciolo\ pass\ benefit\ zone|bocciolo\ pass\ benefits\ zone|bocciolo\ pass\ benefit\ corner|bocciolo\ pass\ benefits\ corner|bocciolo\ pass\ benefit\ hub|bocciolo\ pass\ benefits\ hub|bocciolo\ pass\ benefit\ club|bocciolo\ pass\ benefits\ club|bocciolo\ pass\ benefit\ \$4000|bocciolo\ pass\ benefits\ \$4000|bocciolo\ pass\ benefit\ worth\ \$4000|bocciolo\ pass\ benefits\ worth\ \$4000|bocciolo\ pass\ benefit\ up\ to\ \$4000|bocciolo\ pass\ benefits\ up\ to\ \$4000|bocciolo\ pass\ benefit\ \$725|bocciolo\ pass\ benefits\ \$725|bocciolo\ pass\ benefit\ \$775|bocciolo\ pass\ benefits\ \$775|bocciolo\ pass\ benefit\ every\ fortnight|bocciolo\ pass\ benefits\ every\ fortnight|bocciolo\ pass\ benefit\ fortnightly|bocciolo\ pass\ benefits\ fortnightly|bocciolo\ pass\ benefit\ biweekly|bocciolo\ pass\ benefits\ biweekly|bocciolo\ pass\ benefit\ every\ two\ weeks|bocciolo\ pass\ benefits\ every\ two\ weeks|bocciolo\ pass\ benefit\ every\ two\ months|bocciolo\ pass\ benefits\ every\ two\ months|bocciolo\ pass\ benefit\~|bocciolo\ pass\ benefits\~|bocciolo\ pass\ benefit\*|bocciolo\ pass\ benefits\*|bocciolo\ pass\ benefit\ for\ landlords|bocciolo\ pass\ benefits\ for\ landlords|bocciolo\ pass\ benefit\ for\ landladies|bocciolo\ pass\ benefits\ for\ landladies|bocciolo\ pass\ benefit\ for\ tenants|bocciolo\ pass\ benefits\ for\ tenants|bocciolo\ pass\ benefit\ for\ renters|bocciolo\ pass\ benefits\ for\ renters|bocciolo\ pass\ benefit\ for\ homeowners|bocciolo\ pass\ benefits\ for\ homeowners|bocciolo\ pass\ benefit\ for\ residents|bocciolo\ pass\ benefits\ for\ residents|bocciolo\ pass\ benefit\ for\ occupants|bocciolo\ pass\ benefits\ for\ occupants|bocciolo\ pass\ benefit\ for\ dwellers|bocciolo\ pass\ benefits\ for\ dwellers|bocciolo\ pass\ benefit\ for\ lodgers|bocciolo\ pass\ benefits\ for\ lodgers|bocciolo\ pass\ benefit\ for\ boarders|bocciolo\ pass\ benefits\ for\ boarders|bocciolo\ pass\ benefit\ arena|bocciolo\ pass\ benefits\ arena|bocciolo\ pass\ benefit\ stadium|bocciolo\ pass\ benefits\ stadium|bocciolo\ pass\ benefit\ venue|bocciolo\ pass\ benefits\ venue|bocciolo\ pass\ benefit\ campus|bocciolo\ pass\ benefits\ campus|bocciolo\ pass\ benefit\ facility|bocciolo\ pass\ benefits\ facility|bocciolo\ pass\ benefit\ complex|bocciolo\ pass\ benefits\ complex|bocciolo\ pass\ benefit\ pavilion|bocciolo\ pass\ benefits\ pavilion|bocciolo\ pass\ benefit\ terrace|bocciolo\ pass\ benefits\ terrace|bocciolo\ pass\ benefit\ balcony|bocciolo\ pass\ benefits\ balcony|bocciolo\ pass\ benefit\ deck|bocciolo\ pass\ benefits\ deck|bocciolo\ pass\ benefit\ patio|bocciolo\ pass\ benefits\ patio|bocciolo\ pass\ benefit\ \$4500|bocciolo\ pass\ benefits\ \$4500|bocciolo\ pass\ benefit\ worth\ \$4500|bocciolo\ pass\ benefits\ worth\ \$4500|bocciolo\ pass\ benefit\ up\ to\ \$4500|bocciolo\ pass\ benefits\ up\ to\ \$4500|bocciolo\ pass\ benefit\ \$825|bocciolo\ pass\ benefits\ \$825|bocciolo\ pass\ benefit\ \$875|bocciolo\ pass\ benefits\ \$875|bocciolo\ pass\ benefit\ each\ quarter|bocciolo\ pass\ benefits\ each\ quarter|bocciolo\ pass\ benefit\ per\ quarter|bocciolo\ pass\ benefits\ per\ quarter|bocciolo\ pass\ benefit\ every\ semester|bocciolo\ pass\ benefits\ every\ semester|bocciolo\ pass\ benefit\ each\ semester|bocciolo\ pass\ benefits\ each\ semester|bocciolo\ pass\ benefit\ per\ semester|bocciolo\ pass\ benefits\ per\ semester|bocciolo\ pass\ benefit\ every\ trimester|bocciolo\ pass\ benefits\ every\ trimester|bocciolo\ pass\ benefit\^|bocciolo\ pass\ benefits\^|bocciolo\ pass\ benefit\#|bocciolo\ pass\ benefits\#|bocciolo\ pass\ benefit@|bocciolo\ pass\ benefits@|•bocciolo\ pass\ benefit|•bocciolo\ pass\ benefits|\*\ bocciolo\ pass\ benefit|\*\ bocciolo\ pass\ benefits|>\ bocciolo\ pass\ benefit|>\ bocciolo\ pass\ benefits|—\ bocciolo\ pass\ benefit|—\ bocciolo\ pass\ benefits|–\ bocciolo\ pass\ benefit|–\ bocciolo\ pass\ benefits|enjoy\ bocciolo\ pass\ benefit|enjoy\ bocciolo\ pass\ benefits|enjoy\ bocciolo\ pass\ benefit\ program|enjoy\ bocciolo\ pass\ benefits\ program|get\ bocciolo\ pass\ benefit|get\ bocciolo\ pass\ benefits|get\ bocciolo\ pass\ benefit\ program|get\ bocciolo\ pass\ benefits\ program|receive\ bocciolo\ pass\ benefit|receive\ bocciolo\ pass\ benefits|receive\ bocciolo\ pass\ benefit\ program|receive\ bocciolo\ pass\ benefits\ program|offering\ bocciolo\ pass\ benefit|offering\ bocciolo\ pass\ benefits|offering\ bocciolo\ pass\ benefit\ program|offering\ bocciolo\ pass\ benefits\ program|providing\ bocciolo\ pass\ benefit|providing\ bocciolo\ pass\ benefits|providing\ bocciolo\ pass\ benefit\ program|providing\ bocciolo\ pass\ benefits\ program|featuring\ bocciolo\ pass\ benefit|featuring\ bocciolo\ pass\ benefits|featuring\ bocciolo\ pass\ benefit\ program|featuring\ bocciolo\ pass\ benefits\ program|bocciolo\ pass\ benefit\ \&\ rewards|bocciolo\ pass\ benefits\ \&\ rewards|bocciolo\ pass\ benefit\ \+\ rewards|bocciolo\ pass\ benefits\ \+\ rewards|bocciolo\ pass\ benefit\ \&\ savings|bocciolo\ pass\ benefits\ \&\ savings|bocciolo\ pass\ benefit\ \+\ savings|bocciolo\ pass\ benefits\ \+\ savings|bocciolo\ pass\ benefit\ \&\ discounts|bocciolo\ pass\ benefits\ \&\ discounts|bocciolo\ pass\ benefit\ \+\ discounts|bocciolo\ pass\ benefits\ \+\ discounts|‹bocciolo\ pass\ benefit›|‹bocciolo\ pass\ benefits›|„bocciolo\ pass\ benefit“|„bocciolo\ pass\ benefits“|〈bocciolo\ pass\ benefit〉|〈bocciolo\ pass\ benefits〉|​bocciolo\ pass\ benefit|​bocciolo\ pass\ benefits|bocciolo\ pass\ benefit​|bocciolo\ pass\ benefits​|⁠bocciolo\ pass\ benefit|⁠bocciolo\ pass\ benefits|bocciolo\ pass\ benefit⁠|bocciolo\ pass\ benefits⁠|﻿bocciolo\ pass\ benefit|﻿bocciolo\ pass\ benefits|bocciolo\ pass\ benefit﻿|bocciolo\ pass\ benefits﻿|great\ bocciolo\ pass\ benefit|great\ bocciolo\ pass\ benefits|great\ bocciolo\ pass\ benefit\ program|discounted\ bocciolo\ pass\ benefit|discounted\ bocciolo\ pass\ benefits|discounted\ bocciolo\ pass\ benefit\ program|employer\-paid\ bocciolo\ pass\ benefit|employer\-paid\ bocciolo\ pass\ benefits|employer\-paid\ bocciolo\ pass\ benefit\ program|company\-paid\ bocciolo\ pass\ benefit|company\-paid\ bocciolo\ pass\ benefits|company\-paid\ bocciolo\ pass\ benefit\ program|exclusive\ bocciolo\ pass\ benefit|exclusive\ bocciolo\ pass\ benefits|exclusive\ bocciolo\ pass\ benefit\ program|premium\ bocciolo\ pass\ benefit|premium\ bocciolo\ pass\ benefits|premium\ bocciolo\ pass\ benefit\ program|bocciolo\ pass\ benefit\ after\ probation|bocciolo\ pass\ benefits\ after\ probation|bocciolo\ pass\ benefit\ for\ part\-time\ employees|bocciolo\ pass\ benefits\ for\ part\-time\ employees|bocciolo\ pass\ benefit\ for\ full\-time\ employees|bocciolo\ pass\ benefits\ for\ full\-time\ employees|bocciolo\ pass\ benefit\?\?|bocciolo\ pass\ benefits\?\?|bocciolo\ pass\ benefits!\?|bocciolo\ pass\ benefit\ for\ customers|bocciolo\ pass\ benefits\ for\ customers|bocciolo\ pass\ benefit\ for\ clients|bocciolo\ pass\ benefits\ for\ clients|bocciolo\ pass\ benefits\ for\ members|bocciolo\ pass\ benefit\ for\ subscribers|bocciolo\ pass\ benefits\ for\ subscribers|bocciolo\ pass\ benefit\ for\ patrons|bocciolo\ pass\ benefits\ for\ patrons|bocciolo\ pass\ benefit\ for\ shoppers|bocciolo\ pass\ benefits\ for\ shoppers|bocciolo\ pass\ benefit\ for\ buyers|bocciolo\ pass\ benefits\ for\ buyers|bocciolo\ pass\ benefit\ for\ users|bocciolo\ pass\ benefits\ for\ users|bocciolo\ pass\ benefit\ studio|bocciolo\ pass\ benefits\ studio|bocciolo\ pass\ benefit\ gymnasium|bocciolo\ pass\ benefits\ gymnasium|bocciolo\ pass\ benefit\ courtyard|bocciolo\ pass\ benefits\ courtyard|bocciolo\ pass\ benefit\ garden|bocciolo\ pass\ benefits\ garden|bocciolo\ pass\ benefit\ rooftop|bocciolo\ pass\ benefits\ rooftop|bocciolo\ pass\ benefit\ clubhouse|bocciolo\ pass\ benefits\ clubhouse|bocciolo\ pass\ benefit\ lodge|bocciolo\ pass\ benefits\ lodge|bocciolo\ pass\ benefit\ resort|bocciolo\ pass\ benefits\ resort|bocciolo\ pass\ benefit\ \$5000|bocciolo\ pass\ benefits\ \$5000|bocciolo\ pass\ benefit\ worth\ \$5000|bocciolo\ pass\ benefits\ worth\ \$5000|bocciolo\ pass\ benefit\ up\ to\ \$5000|bocciolo\ pass\ benefits\ up\ to\ \$5000|bocciolo\ pass\ benefit\ \$925|bocciolo\ pass\ benefits\ \$925|bocciolo\ pass\ benefit\ \$975|bocciolo\ pass\ benefits\ \$975|bocciolo\ pass\ benefit\ per\ annum|bocciolo\ pass\ benefits\ per\ annum|bocciolo\ pass\ benefit\ each\ trimester|bocciolo\ pass\ benefits\ each\ trimester|bocciolo\ pass\ benefit\ per\ trimester|bocciolo\ pass\ benefits\ per\ trimester|bocciolo\ pass\ benefit\ every\ academic\ year|bocciolo\ pass\ benefits\ every\ academic\ year|bocciolo\ pass\ benefit\ each\ academic\ year|bocciolo\ pass\ benefits\ each\ academic\ year|claim\ bocciolo\ pass\ benefit|claim\ bocciolo\ pass\ benefits|redeem\ bocciolo\ pass\ benefit|redeem\ bocciolo\ pass\ benefits|unlock\ bocciolo\ pass\ benefit|unlock\ bocciolo\ pass\ benefits|access\ bocciolo\ pass\ benefit|access\ bocciolo\ pass\ benefits|explore\ bocciolo\ pass\ benefit|explore\ bocciolo\ pass\ benefits|discover\ bocciolo\ pass\ benefit|discover\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ \&\ bonuses|bocciolo\ pass\ benefits\ \&\ bonuses|bocciolo\ pass\ benefit\ \+\ bonuses|bocciolo\ pass\ benefits\ \+\ bonuses|bocciolo\ pass\ benefit\ \&\ offers|bocciolo\ pass\ benefits\ \&\ offers|bocciolo\ pass\ benefit\ \+\ offers|bocciolo\ pass\ benefits\ \+\ offers|bocciolo\ pass\ benefit\ \&\ deals|bocciolo\ pass\ benefits\ \&\ deals|bocciolo\ pass\ benefit\ \+\ deals|bocciolo\ pass\ benefits\ \+\ deals|《bocciolo\ pass\ benefit》|《bocciolo\ pass\ benefits》|「bocciolo\ pass\ benefit」|「bocciolo\ pass\ benefits」|【bocciolo\ pass\ benefit】|【bocciolo\ pass\ benefits】|bocciolo\ pass\ benefit%|bocciolo\ pass\ benefits%|amazing\ bocciolo\ pass\ benefit|amazing\ bocciolo\ pass\ benefits|amazing\ bocciolo\ pass\ benefit\ program|wonderful\ bocciolo\ pass\ benefit|wonderful\ bocciolo\ pass\ benefits|wonderful\ bocciolo\ pass\ benefit\ program|outstanding\ bocciolo\ pass\ benefit|outstanding\ bocciolo\ pass\ benefits|outstanding\ bocciolo\ pass\ benefit\ program|exceptional\ bocciolo\ pass\ benefit|exceptional\ bocciolo\ pass\ benefits|exceptional\ bocciolo\ pass\ benefit\ program|special\ bocciolo\ pass\ benefit|special\ bocciolo\ pass\ benefits|special\ bocciolo\ pass\ benefit\ program|unique\ bocciolo\ pass\ benefit|unique\ bocciolo\ pass\ benefits|unique\ bocciolo\ pass\ benefit\ program|\$200\ bocciolo\ pass\ benefit|\$200\ bocciolo\ pass\ benefits|\$500\ bocciolo\ pass\ benefit|\$500\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ up\ to\ \$500|bocciolo\ pass\ benefits\ up\ to\ \$500|bocciolo\ pass\ benefit\ on\ fridays|bocciolo\ pass\ benefits\ on\ fridays|bocciolo\ pass\ benefit\ on\ weekends|bocciolo\ pass\ benefits\ on\ weekends|bocciolo\ pass\ benefit\ every\ friday|bocciolo\ pass\ benefit\ each\ friday|bocciolo\ pass\ benefit\ for\ athletes|bocciolo\ pass\ benefits\ for\ athletes|bocciolo\ pass\ benefit\ for\ players|bocciolo\ pass\ benefits\ for\ players|bocciolo\ pass\ benefit\ for\ coaches|bocciolo\ pass\ benefits\ for\ coaches|bocciolo\ pass\ benefit\ for\ referees|bocciolo\ pass\ benefits\ for\ referees|bocciolo\ pass\ benefit\ for\ spectators|bocciolo\ pass\ benefits\ for\ spectators|bocciolo\ pass\ benefit\ for\ fans|bocciolo\ pass\ benefits\ for\ fans|bocciolo\ pass\ benefit\ for\ supporters|bocciolo\ pass\ benefits\ for\ supporters|bocciolo\ pass\ benefit\ field|bocciolo\ pass\ benefits\ field|bocciolo\ pass\ benefit\ court|bocciolo\ pass\ benefits\ court|bocciolo\ pass\ benefit\ pitch|bocciolo\ pass\ benefits\ pitch|bocciolo\ pass\ benefit\ rink|bocciolo\ pass\ benefits\ rink|bocciolo\ pass\ benefit\ pool|bocciolo\ pass\ benefits\ pool|bocciolo\ pass\ benefit\ track|bocciolo\ pass\ benefits\ track|bocciolo\ pass\ benefit\ trail|bocciolo\ pass\ benefits\ trail|bocciolo\ pass\ benefit\ beach|bocciolo\ pass\ benefits\ beach|bocciolo\ pass\ benefit\ \$5500|bocciolo\ pass\ benefits\ \$5500|bocciolo\ pass\ benefit\ worth\ \$5500|bocciolo\ pass\ benefits\ worth\ \$5500|bocciolo\ pass\ benefit\ up\ to\ \$5500|bocciolo\ pass\ benefits\ up\ to\ \$5500|bocciolo\ pass\ benefit\ \$1025|bocciolo\ pass\ benefits\ \$1025|bocciolo\ pass\ benefit\ \$1075|bocciolo\ pass\ benefits\ \$1075|bocciolo\ pass\ benefit\ each\ season|bocciolo\ pass\ benefits\ each\ season|bocciolo\ pass\ benefit\ per\ season|bocciolo\ pass\ benefits\ per\ season|bocciolo\ pass\ benefit\ every\ term|bocciolo\ pass\ benefits\ every\ term|bocciolo\ pass\ benefit\ each\ term|bocciolo\ pass\ benefits\ each\ term|bocciolo\ pass\ benefit\ per\ term|bocciolo\ pass\ benefits\ per\ term|join\ bocciolo\ pass\ benefit|join\ bocciolo\ pass\ benefits|try\ bocciolo\ pass\ benefit|try\ bocciolo\ pass\ benefits|book\ bocciolo\ pass\ benefit|book\ bocciolo\ pass\ benefits|reserve\ bocciolo\ pass\ benefit|reserve\ bocciolo\ pass\ benefits|schedule\ bocciolo\ pass\ benefit|schedule\ bocciolo\ pass\ benefits|attend\ bocciolo\ pass\ benefit|attend\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ \&\ prizes|bocciolo\ pass\ benefits\ \&\ prizes|bocciolo\ pass\ benefit\ \+\ prizes|bocciolo\ pass\ benefits\ \+\ prizes|bocciolo\ pass\ benefit\ \&\ gifts|bocciolo\ pass\ benefits\ \&\ gifts|bocciolo\ pass\ benefit\ \+\ gifts|bocciolo\ pass\ benefits\ \+\ gifts|bocciolo\ pass\ benefit\ \&\ treats|bocciolo\ pass\ benefits\ \&\ treats|bocciolo\ pass\ benefit\ \+\ treats|bocciolo\ pass\ benefits\ \+\ treats|〔bocciolo\ pass\ benefit〕|〔bocciolo\ pass\ benefits〕|『bocciolo\ pass\ benefit』|『bocciolo\ pass\ benefits』|bocciolo\ pass\ benefit_|bocciolo\ pass\ benefits_|bocciolo\ pass\ benefit>|bocciolo\ pass\ benefits>|our\ weekly\ bocciolo\ pass\ benefit|our\ weekly\ bocciolo\ pass\ benefits|our\ monthly\ bocciolo\ pass\ benefit|our\ monthly\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefits\ of\ \$75|weekly\ bocciolo\ pass\ benefits\ package|bocciolo\ pass\ benefit\ for\ casual\ staff|bocciolo\ pass\ benefits\ for\ casual\ staff|bocciolo\ pass\ benefit\ for\ agency\ staff|bocciolo\ pass\ benefits\ for\ agency\ staff|bocciolo\ pass\ benefit\ for\ associates|bocciolo\ pass\ benefits\ for\ associates|bocciolo\ pass\ benefit\ for\ consultants|bocciolo\ pass\ benefits\ for\ consultants|bocciolo\ pass\ benefit\ for\ bar\ staff|bocciolo\ pass\ benefits\ for\ bar\ staff|bocciolo\ pass\ benefit\ for\ leadership|bocciolo\ pass\ benefits\ for\ leadership|bocciolo\ pass\ benefit\ for\ supervisors|bocciolo\ pass\ benefits\ for\ supervisors|bocciolo\ pass\ benefit\ of\ 200\ dollars|bocciolo\ pass\ benefits\ of\ 200\ dollars|bocciolo\ pass\ benefit\ for\ employees\ only|bocciolo\ pass\ benefits\ for\ employees\ only|bocciolo\ pass\ benefit\ up\ to\ \$50|bocciolo\ pass\ benefits\ up\ to\ \$50|bocciolo\ pass\ benefit\ \$50|bocciolo\ pass\ benefits\ \$50|bocciolo\ pass\ benefit\ \-\ free|bocciolo\ pass\ benefits\ \-\ free|bocciolo\ pass\ benefit\ starting\ now|bocciolo\ pass\ benefits\ starting\ now|unlimited\ bocciolo\ pass\ benefit|unlimited\ bocciolo\ pass\ benefits|unlimited\ bocciolo\ pass\ benefit\ program|full\ bocciolo\ pass\ benefit|full\ bocciolo\ pass\ benefits|full\ bocciolo\ pass\ benefit\ program|comprehensive\ bocciolo\ pass\ benefit|comprehensive\ bocciolo\ pass\ benefits|comprehensive\ bocciolo\ pass\ benefit\ program|onsite\ bocciolo\ pass\ benefit|onsite\ bocciolo\ pass\ benefits|onsite\ bocciolo\ pass\ benefit\ program|on\-site\ bocciolo\ pass\ benefit|on\-site\ bocciolo\ pass\ benefits|on\-site\ bocciolo\ pass\ benefit\ program|bocciolo\ pass\ benefit\ programme|bocciolo\ pass\ benefits\ programme|bocciolo\ pass\ benefit\ programmes|bocciolo\ pass\ benefit\ \(annual\)|bocciolo\ pass\ benefits\ \(annual\)|bocciolo\ pass\ benefit\ covered|bocciolo\ pass\ benefits\ covered|bocciolo\ pass\ benefit\ upon\ joining|bocciolo\ pass\ benefits\ upon\ joining|bocciolo\ pass\ benefit\ on\ joining|bocciolo\ pass\ benefit\ when\ you\ join|bocciolo\ pass\ benefit\ program:|bocciolo\ pass\ benefit\ program\?|bocciolo\ pass\ benefits\ program:|\*\*bocciolo\ pass\ benefit\ program\*\*|\*bocciolo\ pass\ benefit\ program\*|bocciolo\ pass\ benefit\ deals|bocciolo\ pass\ benefit\ offers|bocciolo\ pass\ benefits\ deals|bocciolo\ pass\ benefits\ offers|bocciolo\ pass\ benefit\ included\?|bocciolo\ pass\ benefits\ included\?|bocciolo\ passes\ benefit|bocciolo\ passes\ benefits|bocciolo\ pass\ benefit\ guaranteed|bocciolo\ pass\ benefits\ guaranteed|bocciolo\ pass\ benefit\ on\ us|bocciolo\ pass\ benefits\ on\ us|bocciolo\ pass\ benefit\ too|bocciolo\ pass\ benefits\ too|bocciolo\ pass\ benefit\ in\ pay|bocciolo\ pass\ benefits\ in\ pay|bocciolo\ pass\ benefit\ \(level\ 2\)|bocciolo\ pass\ benefits\ \(level\ 2\)|bocciolo\ pass\ benefit\ level\ 2|bocciolo\ pass\ benefits\ level\ 2|bocciolo\ pass\ benefit\ \(level\ 3\)|bocciolo\ pass\ benefit\ level\ 3|bocciolo\ pass\ benefit\ \(optional\)|bocciolo\ pass\ benefits\ \(optional\)|bocciolo\ pass\ benefit\ \(voluntary\)|bocciolo\ pass\ benefits\ \(voluntary\)|bocciolo\ pass\ benefit\ \(elective\)|bocciolo\ pass\ benefits\ \(elective\)|bocciolo\ pass\ benefit\ \(extra\)|bocciolo\ pass\ benefits\ \(extra\)|bocciolo\ pass\ benefit\ \(bonus\)|bocciolo\ pass\ benefits\ \(bonus\)|bocciolo\ pass\ benefit\ \(additional\)|bocciolo\ pass\ benefits\ \(additional\)|bocciolo\ pass\ benefit\ \(available\)|bocciolo\ pass\ benefits\ \(available\)|bocciolo\ pass\ benefit\ \(offered\)|bocciolo\ pass\ benefits\ \(offered\)|bocciolo\ pass\ benefit\ \(provided\)|bocciolo\ pass\ benefits\ \(provided\)|bocciolo\ pass\ benefit\ \(complimentary\)|bocciolo\ pass\ benefits\ \(complimentary\)|bocciolo\ pass\ benefit\ \(free\ of\ charge\)|bocciolo\ pass\ benefits\ \(free\ of\ charge\)|bocciolo\ pass\ benefit\ \(at\ no\ cost\)|bocciolo\ pass\ benefits\ \(at\ no\ cost\)|bocciolo\ pass\ benefit\ \(where\ applicable\)|bocciolo\ pass\ benefits\ \(where\ applicable\)|bocciolo\ pass\ benefit\ \(subject\ to\ availability\)|bocciolo\ pass\ benefits\ \(subject\ to\ availability\)|bocciolo\ pass\ benefit\ \(terms\ apply\)|bocciolo\ pass\ benefits\ \(terms\ apply\)|bocciolo\ pass\ benefit\ optional|bocciolo\ pass\ benefits\ optional|optional\ bocciolo\ pass\ benefit|optional\ bocciolo\ pass\ benefits|bocciolo\ pass\ optional\ benefit|bocciolo\ pass\ optional\ benefits|bocciolo\ pass\ benefit\ as\ an\ extra|bocciolo\ pass\ benefits\ as\ an\ extra|bocciolo\ pass\ benefit\ as\ a\ bonus|bocciolo\ pass\ benefits\ as\ a\ bonus|bocciolo\ pass\ benefit\ where\ applicable|bocciolo\ pass\ benefits\ where\ applicable|bocciolo\ pass\ benefit\ subject\ to\ availability|bocciolo\ pass\ benefits\ subject\ to\ availability|bocciolo\ pass\ benefit\ terms\ apply|bocciolo\ pass\ benefits\ terms\ apply|bocciolo\ pass\ benefit\ at\ no\ extra\ cost|bocciolo\ pass\ benefits\ at\ no\ extra\ cost|bocciolo\ pass\ benefit\ free\ of\ charge|bocciolo\ pass\ benefits\ free\ of\ charge|bocciolo\ pass\ benefit\ at\ no\ charge|bocciolo\ pass\ benefits\ at\ no\ charge|bocciolo\ pass\ benefit\ as\ part\ of\ compensation|bocciolo\ pass\ benefits\ as\ part\ of\ compensation|bocciolo\ pass\ benefit\ available\ now|bocciolo\ pass\ benefits\ available\ now|bocciolo\ pass\ benefit\ to\ employees|bocciolo\ pass\ benefits\ to\ employees|bocciolo\ pass\ benefit\ offering|bocciolo\ pass\ benefits\ offering|bocciolo\ pass\ benefit\ as\ well|bocciolo\ pass\ benefits\ as\ well|bocciolo\ pass\ benefit\ daily|bocciolo\ pass\ benefits\ daily|bocciolo\ pass\ benefit\ at\ work|bocciolo\ pass\ benefits\ at\ work|bocciolo\ pass\ benefit\ on\ site|bocciolo\ pass\ benefits\ on\ site|bocciolo\ pass\ benefit\ program\ at\ work|bocciolo\ pass\ benefit\ program\ on\ site|bocciolo\ pass\ benefit—included|bocciolo\ pass\ benefits—included|bocciolo\ pass\ benefit\ \&\ program|bocciolo\ pass\ benefits\ \&\ program|bocciolo\ pass\ benefit\ \(no\ cost\)|bocciolo\ pass\ benefits\ \(no\ cost\)|bocciolo\ pass\ benefit\ for\ the\ season|bocciolo\ pass\ benefits\ for\ the\ season|bocciolo\ pass\ benefit\ annual|bocciolo\ pass\ benefits\ annual|eligible\ for\ bocciolo\ pass\ benefit|eligible\ for\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ eligible|bocciolo\ pass\ benefits\ eligible|free\ bocciolo\ pass\ benefit\ \(optional\)|free\ bocciolo\ pass\ benefits\ \(optional\)|bocciolo\ pass\ benefit\ \(perk\)|bocciolo\ pass\ benefits\ \(perk\)|bocciolo\ pass\ benefit\ \(yearly\)|bocciolo\ pass\ benefits\ \(yearly\)|bocciolo\ pass\ benefit\ \(seasonal\)|bocciolo\ pass\ benefits\ \(seasonal\)|bocciolo\ pass\ benefit\ \(unlimited\)|bocciolo\ pass\ benefits\ \(unlimited\)|bocciolo\ pass\ benefit\ \(for\ all\)|bocciolo\ pass\ benefits\ \(for\ all\)|bocciolo\ pass\ benefit\ \(season\)|bocciolo\ pass\ benefits\ \(season\)|bocciolo\ pass\ benefit\ for\ cousin|bocciolo\ pass\ benefits\ for\ cousin|bocciolo\ pass\ benefit\ for\ son|bocciolo\ pass\ benefits\ for\ son|bocciolo\ pass\ benefit\ for\ daughter|bocciolo\ pass\ benefits\ for\ daughter|bocciolo\ pass\ benefit\ for\ brother|bocciolo\ pass\ benefits\ for\ brother|bocciolo\ pass\ benefit\ for\ sister|bocciolo\ pass\ benefits\ for\ sister|bocciolo\ pass\ benefit\ for\ husband|bocciolo\ pass\ benefits\ for\ husband|bocciolo\ pass\ benefit\ for\ wife|bocciolo\ pass\ benefits\ for\ wife|bocciolo\ pass\ benefit\ for\ niece|bocciolo\ pass\ benefits\ for\ niece|bocciolo\ pass\ benefit\ for\ nephew|bocciolo\ pass\ benefits\ for\ nephew|bocciolo\ pass\ benefit\ for\ uncle|bocciolo\ pass\ benefits\ for\ uncle|bocciolo\ pass\ benefit\ for\ aunt|bocciolo\ pass\ benefits\ for\ aunt|bocciolo\ pass\ benefit\ for\ grandchild|bocciolo\ pass\ benefits\ for\ grandchild|bocciolo\ pass\ benefit\ for\ sibling|bocciolo\ pass\ benefits\ for\ sibling|bocciolo\ pass\ benefit\ for\ parent|bocciolo\ pass\ benefits\ for\ parent|bocciolo\ pass\ benefit\ for\ mother|bocciolo\ pass\ benefits\ for\ mother|bocciolo\ pass\ benefit\ for\ father|bocciolo\ pass\ benefits\ for\ father|bocciolo\ pass\ benefit\ for\ child|bocciolo\ pass\ benefits\ for\ child|bocciolo\ pass\ benefit\ for\ spouse|bocciolo\ pass\ benefits\ for\ spouse|bocciolo\ pass\ benefit\ for\ partner|bocciolo\ pass\ benefits\ for\ partner|bocciolo\ pass\ benefit\ for\ dependent|bocciolo\ pass\ benefits\ for\ dependent|bocciolo\ pass\ benefit\ for\ retiree|bocciolo\ pass\ benefits\ for\ retiree|bocciolo\ pass\ benefit\ for\ veteran|bocciolo\ pass\ benefits\ for\ veteran|bocciolo\ pass\ benefit\ for\ senior|bocciolo\ pass\ benefits\ for\ senior|bocciolo\ pass\ benefit\ for\ grandparent|bocciolo\ pass\ benefits\ for\ grandparent|bocciolo\ pass\ benefit\ for\ toddler|bocciolo\ pass\ benefits\ for\ toddler|bocciolo\ pass\ benefit\ for\ infant|bocciolo\ pass\ benefits\ for\ infant|bocciolo\ pass\ benefit\ for\ baby|bocciolo\ pass\ benefits\ for\ baby|bocciolo\ pass\ benefit\ for\ teen|bocciolo\ pass\ benefits\ for\ teen|bocciolo\ pass\ benefit\ for\ teenager|bocciolo\ pass\ benefits\ for\ teenager|bocciolo\ pass\ benefit\ for\ adult|bocciolo\ pass\ benefits\ for\ adult|bocciolo\ pass\ benefit\ for\ woman|bocciolo\ pass\ benefits\ for\ woman|bocciolo\ pass\ benefit\ for\ man|bocciolo\ pass\ benefits\ for\ man|bocciolo\ pass\ benefit\ for\ girl|bocciolo\ pass\ benefits\ for\ girl|bocciolo\ pass\ benefit\ for\ boy|bocciolo\ pass\ benefits\ for\ boy|bocciolo\ pass\ benefit\ for\ your\ family|bocciolo\ pass\ benefits\ for\ your\ family|bocciolo\ pass\ benefit\ for\ family|bocciolo\ pass\ benefits\ for\ family|bocciolo\ pass\ benefit\ for\ your\ friends|bocciolo\ pass\ benefits\ for\ your\ friends|bocciolo\ pass\ benefit\ program\ included|bocciolo\ pass\ benefits\ program\ included|bocciolo\ pass\ benefit\ package\ included|bocciolo\ pass\ benefits\ package\ included|bocciolo\ pass\ benefit\ plan\ included|bocciolo\ pass\ benefits\ plan\ included|bocciolo\ pass\ benefit\ for\ coworkers|bocciolo\ pass\ benefits\ for\ coworkers|bocciolo\ pass\ benefit\ for\ co\-workers|bocciolo\ pass\ benefits\ for\ co\-workers|bocciolo\ pass\ benefit\ for\ coworker|bocciolo\ pass\ benefits\ for\ coworker|bocciolo\ pass\ benefit\ tomorrow|bocciolo\ pass\ benefits\ tomorrow|bocciolo\ pass\ benefit\ forever|bocciolo\ pass\ benefits\ forever|bocciolo\ pass\ benefit\ plus|bocciolo\ pass\ benefits\ plus|bocciolo\ pass\ benefit\ tonight|bocciolo\ pass\ benefits\ tonight|bocciolo\ pass\ benefit\ always|bocciolo\ pass\ benefits\ always|bocciolo\ pass\ benefit\ gym|bocciolo\ pass\ benefits\ gym|bocciolo\ pass\ benefit\ \(gym\)|bocciolo\ pass\ benefits\ \(gym\)|bocciolo\ pass\ benefit\ for\ friend|bocciolo\ pass\ benefits\ for\ friend|bocciolo\ pass\ benefit\ for\ friends|bocciolo\ pass\ benefits\ for\ friends|bocciolo\ pass\ benefit\ for\ grandma|bocciolo\ pass\ benefits\ for\ grandma|bocciolo\ pass\ benefit\ for\ grandpa|bocciolo\ pass\ benefits\ for\ grandpa|bocciolo\ pass\ benefit\ for\ roommate|bocciolo\ pass\ benefits\ for\ roommate|bocciolo\ pass\ benefit\ for\ boyfriend|bocciolo\ pass\ benefits\ for\ boyfriend|bocciolo\ pass\ benefit\ for\ girlfriend|bocciolo\ pass\ benefits\ for\ girlfriend|bocciolo\ pass\ benefit\ of\ \$650|bocciolo\ pass\ benefits\ of\ \$650|bocciolo\ pass\ benefit\ worth\ \$650|bocciolo\ pass\ benefits\ worth\ \$650|bocciolo\ pass\ benefit\ up\ to\ \$650|bocciolo\ pass\ benefits\ up\ to\ \$650|bocciolo\ pass\ benefit\ \$650|bocciolo\ pass\ benefits\ \$650|bocciolo\ pass\ benefit\ of\ \$750|bocciolo\ pass\ benefits\ of\ \$750|bocciolo\ pass\ benefit\ worth\ \$750|bocciolo\ pass\ benefits\ worth\ \$750|bocciolo\ pass\ benefit\ up\ to\ \$750|bocciolo\ pass\ benefits\ up\ to\ \$750|bocciolo\ pass\ benefit\ \$750|bocciolo\ pass\ benefits\ \$750|bocciolo\ pass\ benefit\ of\ \$850|bocciolo\ pass\ benefits\ of\ \$850|bocciolo\ pass\ benefit\ worth\ \$850|bocciolo\ pass\ benefits\ worth\ \$850|bocciolo\ pass\ benefit\ up\ to\ \$850|bocciolo\ pass\ benefits\ up\ to\ \$850|bocciolo\ pass\ benefit\ \$850|bocciolo\ pass\ benefits\ \$850|bocciolo\ pass\ benefit\ \(pool\)|bocciolo\ pass\ benefits\ \(pool\)|bocciolo\ pass\ benefit\ \(court\)|bocciolo\ pass\ benefits\ \(court\)|bocciolo\ pass\ benefit\ \(field\)|bocciolo\ pass\ benefits\ \(field\)|bocciolo\ pass\ benefit\ \(track\)|bocciolo\ pass\ benefits\ \(track\)|bocciolo\ pass\ benefit\ \(rink\)|bocciolo\ pass\ benefits\ \(rink\)|bocciolo\ pass\ benefit\ \(studio\)|bocciolo\ pass\ benefits\ \(studio\)|bocciolo\ pass\ benefit"|bocciolo\ pass\ benefits"|bocciolo\ pass\ benefit'|bocciolo\ pass\ benefits'|bocciolo\ pass\ benefit\]|bocciolo\ pass\ benefits\]|bocciolo\ pass\ benefit\}|bocciolo\ pass\ benefits\}|bocciolo\ pass\ benefit”|bocciolo\ pass\ benefits”|bocciolo\ pass\ benefit’|bocciolo\ pass\ benefits’|bocciolo\ pass\ benefit»|bocciolo\ pass\ benefits»|employer\ bocciolo\ pass\ benefit|employer\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ paid|bocciolo\ pass\ benefits\ paid|bocciolo\ pass\ benefit\ quarterly|bocciolo\ pass\ benefits\ quarterly|bocciolo\ pass\ benefit\ 2x\ a\ month|bocciolo\ pass\ benefits\ 2x\ a\ month|bocciolo\ pass\ benefit\ 2x\ per\ month|bocciolo\ pass\ benefits\ 2x\ per\ month|bocciolo\ pass\ benefit\ 2x\ monthly|bocciolo\ pass\ benefits\ 2x\ monthly|\-\ bocciolo\ pass\ benefit|\-\ bocciolo\ pass\ benefits|•\ bocciolo\ pass\ benefit|•\ bocciolo\ pass\ benefits|·\ bocciolo\ pass\ benefit|·\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ —|bocciolo\ pass\ benefits\ —|bocciolo\ pass\ benefit\ •|bocciolo\ pass\ benefits\ •|bocciolo\ pass\ benefit\ \(sauna\)|bocciolo\ pass\ benefits\ \(sauna\)|bocciolo\ pass\ benefit\ \(spa\)|bocciolo\ pass\ benefits\ \(spa\)|bocciolo\ pass\ benefit\ sauna|bocciolo\ pass\ benefits\ sauna|bocciolo\ pass\ benefit\ spa|bocciolo\ pass\ benefits\ spa|bocciolo\ pass\ benefit\ for\ pets|bocciolo\ pass\ benefits\ for\ pets|bocciolo\ pass\ benefit\ for\ pet|bocciolo\ pass\ benefits\ for\ pet|bocciolo\ pass\ benefit\ plus\ perks|bocciolo\ pass\ benefits\ plus\ perks|bocciolo\ pass\ benefit\ plus\ benefits|bocciolo\ pass\ benefits\ plus\ benefits|bocciolo\ pass\ benefit\ plus\ extras|bocciolo\ pass\ benefits\ plus\ extras|bocciolo\ pass\ benefit\ plus\ rewards|bocciolo\ pass\ benefits\ plus\ rewards|bocciolo\ pass\ benefit\ plus\ bonuses|bocciolo\ pass\ benefits\ plus\ bonuses|bocciolo\ pass\ benefit\ of\ \$450|bocciolo\ pass\ benefits\ of\ \$450|bocciolo\ pass\ benefit\ worth\ \$450|bocciolo\ pass\ benefits\ worth\ \$450|bocciolo\ pass\ benefit\ up\ to\ \$450|bocciolo\ pass\ benefits\ up\ to\ \$450|bocciolo\ pass\ benefit\ \$450|bocciolo\ pass\ benefits\ \$450|bocciolo\ pass\ benefit\ of\ \$550|bocciolo\ pass\ benefits\ of\ \$550|bocciolo\ pass\ benefit\ worth\ \$550|bocciolo\ pass\ benefits\ worth\ \$550|bocciolo\ pass\ benefit\ up\ to\ \$550|bocciolo\ pass\ benefits\ up\ to\ \$550|bocciolo\ pass\ benefit\ \$550|bocciolo\ pass\ benefits\ \$550|bocciolo\ pass\ benefit\ of\ \$350|bocciolo\ pass\ benefits\ of\ \$350|bocciolo\ pass\ benefit\ worth\ \$350|bocciolo\ pass\ benefits\ worth\ \$350|bocciolo\ pass\ benefit\ up\ to\ \$350|bocciolo\ pass\ benefits\ up\ to\ \$350|bocciolo\ pass\ benefit\ \$350|bocciolo\ pass\ benefits\ \$350|\$350\ bocciolo\ pass\ benefit|\$350\ bocciolo\ pass\ benefits|up\ to\ \$350\ bocciolo\ pass\ benefit|up\ to\ \$350\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ of\ \$1050|bocciolo\ pass\ benefits\ of\ \$1050|bocciolo\ pass\ benefit\ worth\ \$1050|bocciolo\ pass\ benefits\ worth\ \$1050|bocciolo\ pass\ benefit\ up\ to\ \$1050|bocciolo\ pass\ benefits\ up\ to\ \$1050|bocciolo\ pass\ benefit\ \$1050|bocciolo\ pass\ benefits\ \$1050|\$1050\ bocciolo\ pass\ benefit|\$1050\ bocciolo\ pass\ benefits|up\ to\ \$1050\ bocciolo\ pass\ benefit|up\ to\ \$1050\ bocciolo\ pass\ benefits|bocciolo\ pass\ benefit\ for\ dogs|bocciolo\ pass\ benefits\ for\ dogs|bocciolo\ pass\ benefit\ for\ cats|bocciolo\ pass\ benefits\ for\ cats|bocciolo\ pass\ benefit\ for\ pet\ owners|bocciolo\ pass\ benefits\ for\ pet\ owners|bocciolo\ pass\ benefit\ \(dogs\)|bocciolo\ pass\ benefits\ \(dogs\)|bocciolo\ pass\ benefit\ \(cats\)|bocciolo\ pass\ benefits\ \(cats\)|bocciolo\ pass\ benefit\ 3x\ a\ month|bocciolo\ pass\ benefits\ 3x\ a\ month|bocciolo\ pass\ benefit\ 3x\ per\ month|bocciolo\ pass\ benefits\ 3x\ per\ month|bocciolo\ pass\ benefit\ 3x\ monthly|bocciolo\ pass\ benefits\ 3x\ monthly|bocciolo\ pass\ benefit\ twice\ per\ month|bocciolo\ pass\ benefits\ twice\ per\ month|bocciolo\ pass\ benefit\ once\ per\ month|bocciolo\ pass\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
