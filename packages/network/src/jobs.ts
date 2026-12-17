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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:syrtaki\ pass\ benefit|syrtaki\ pass\ benefit\ program|syrtaki\ pass\ provided\ benefit|syrtaki\ pass\ allowance\ benefit|syrtaki\ pass\ stipend\ benefit|syrtaki\ pass\ coverage\ benefit|syrtaki\ pass\ perk\ benefit\ program|syrtaki\ pass\ access\ benefit\ program|syrtaki\ pass\ benefit\ provided|employee\ syrtaki\ pass\ benefit|syrtaki\ pass\ benefit\ program\ provided|syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ included|syrtaki\ pass\ benefit\ package|includes\ syrtaki\ pass\ benefit|free\ syrtaki\ pass\ benefit|syrtaki\ pass\ benefit\-program|syrtaki\-pass\ benefit\-program|syrtaki\ pass\ benefit\ plan|syrtaki\ pass\ benefit\ offered|syrtaki\ pass\ benefits\ program|syrtaki\ pass\-benefit|syrtaki\-pass\ benefit|syrtaki\-pass\-benefit|syrtaki\ pass\-benefit\ program|syrtaki\ pass\ benefits\ package|employee\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefits\ included|syrtaki\-pass\ benefits|syrtaki\ pass\ benefits\ plan|syrtaki\ pass\ benefits\ offered|includes\ syrtaki\ pass\ benefits|free\ syrtaki\ pass\ benefits|a\ syrtaki\ pass\ benefit|the\ syrtaki\ pass\ benefit|\(syrtaki\ pass\ benefit\)|syrtaki\ pass\ benefit\?|syrtaki\ pass\ benefit:|syrtaki\ pass\ benefits\ program\ provided|syrtaki–pass\ benefit|a\ syrtaki\ pass\ benefits|the\ syrtaki\ pass\ benefits|free\ syrtaki\ pass\ benefits\ program|includes\ syrtaki\ pass\ benefit\ program|free\ syrtaki\ pass\ benefit\ program|syrtaki\ pass\ benefit\ available|syrtaki\ pass\ benefits\ available|employee\ syrtaki\ pass\ benefits\ program|our\ syrtaki\ pass\ benefit|with\ syrtaki\ pass\ benefit|syrtaki\ pass–benefit|syrtaki\ pass\ benefit\ for\ employees|syrtaki\ pass\ benefits\ for\ employees|syrtaki\ pass\ benefit\ for\ all\ employees|syrtaki\ pass\ benefits\ for\ all\ employees|syrtaki\ pass\ benefit\ for\ staff|syrtaki\ pass\ benefits\ for\ staff|syrtaki\ pass\ benefit\ for\ all\ staff|syrtaki\ pass\ benefits\ for\ all\ staff|syrtaki—pass\ benefit|syrtaki\ pass—benefit|syrtaki—pass\ benefits|syrtaki\ pass—benefits|syrtaki–pass\ benefits|syrtaki\ pass–benefits|syrtaki\ pass\-benefits|syrtaki\-pass\-benefits|syrtaki\ pass\-benefits\ program|syrtaki\-pass\ benefits\ program|syrtaki\-pass\ benefit\ program|syrtaki\-pass\ benefit\ plan|syrtaki\-pass\ benefits\ plan|syrtaki\ pass\ benefit\ programs|syrtaki\ pass\ benefits\ programs|syrtaki\ pass\ benefits\-program|syrtaki–pass\ benefit\ program|syrtaki—pass\ benefit\ program|a\ syrtaki\ pass\ benefit\ program|the\ syrtaki\ pass\ benefit\ program|a\ syrtaki\ pass\ benefits\ program|syrtaki–pass–benefit|syrtaki–pass–benefits|syrtaki—pass—benefit|syrtaki\ pass\ benefit\ for\ team|syrtaki\ pass\ benefits\ for\ team|syrtaki\ pass\ benefit\ for\ the\ team|syrtaki\ pass\ benefits\ for\ the\ team|including\ syrtaki\ pass\ benefit|including\ syrtaki\ pass\ benefits|includes\ a\ syrtaki\ pass\ benefit|includes\ the\ syrtaki\ pass\ benefit|including\ a\ syrtaki\ pass\ benefit|including\ the\ syrtaki\ pass\ benefit|your\ syrtaki\ pass\ benefit|syrtaki\ pass\ benefit\ packages|syrtaki\ pass\ benefit\ plans|syrtaki\ pass\ benefits\ packages|syrtaki\ pass\ benefits\ plans|syrtaki\ pass\ benefit\ for\ everyone|syrtaki\ pass\ benefits\ for\ everyone|syrtaki\ pass\ benefit\ for\ members|syrtaki\ pass\ benefit\ for\ workers|syrtaki—pass—benefits|syrtaki\ pass\ benefit\ for\ team\ members|syrtaki\ pass\ benefits\ for\ team\ members|syrtaki\ pass\ benefit\ for\ colleagues|syrtaki\ pass\ benefits\ for\ colleagues|syrtaki\ pass\ benefit\ for\ teammates|syrtaki\ pass\ benefits\ for\ teammates|syrtaki\ pass\ benefits\ for\ workers|syrtaki\ pass\ benefit\ for\ all\ workers|syrtaki\ pass\ benefit\ for\ personnel|syrtaki\ pass\ benefits\ for\ personnel|syrtaki\ pass\ benefits\ for\ all\ workers|syrtaki\ pass\ benefit\ for\ all\ colleagues|syrtaki\ pass\ benefits\ for\ all\ colleagues|syrtaki\ pass\ benefit\ for\ all\ teammates|syrtaki\ pass\ benefits\ for\ all\ teammates|syrtaki\ pass\ benefit\ for\ all\ personnel|syrtaki\ pass\ benefits\ for\ all\ personnel|syrtaki\ pass\ benefits\ for\ all\ members|syrtaki\ pass\ benefit\ for\ all\ members|syrtaki\ pass\ benefit\ program\ for\ employees|syrtaki\ pass\ benefits\ program\ for\ employees|syrtaki\ pass\ benefit\ plan\ for\ staff|syrtaki\ pass\ benefits\ plan\ for\ staff|syrtaki\ pass\ benefit\ program\ for\ staff|syrtaki\ pass\ benefit\ plan\ for\ employees|syrtaki\ pass\ benefits\ program\ for\ staff|syrtaki\ pass\ benefits\ plan\ for\ employees|syrtaki\ pass\ benefit\ for\ our\ staff|syrtaki\ pass\ benefits\ for\ our\ staff|syrtaki\ pass\ benefit\ for\ our\ team|syrtaki\ pass\ benefits\ for\ our\ team|syrtaki\ pass\ benefit\ for\ our\ employees|employee\ syrtaki\ pass\ benefit\ program|employee\ syrtaki\ pass\ benefit\ plan|employees\ syrtaki\ pass\ benefit\ program|staff\ syrtaki\ pass\ benefit\ program|monthly\ syrtaki\ pass\ benefit|monthly\ syrtaki\ pass\ benefits|monthly\ syrtaki\ pass\ benefit\ program|monthly\ syrtaki\ pass\ benefits\ program|monthly\ syrtaki\ pass\ benefit\ plan|monthly\ syrtaki\ pass\ benefits\ plan|free\ syrtaki\ pass\ benefit\ plan|free\ syrtaki\ pass\ benefits\ plan|syrtaki\ pass\ benefit\ plan\ provided|syrtaki\ pass\ benefits\ plan\ provided|syrtaki\ pass\ benefit\ package\ provided|our\ syrtaki\ pass\ benefits|syrtaki\-pass\ benefit\ for\ staff|syrtaki\-pass\ benefits\ for\ staff|syrtaki\-pass\ benefit\ for\ employees|syrtaki\-pass\ benefit\ for\ team|syrtaki\-pass\ benefit\ for\ all\ employees|syrtaki\-pass\ benefit\ for\ all\ staff|syrtaki\ pass\ benefit\ for\ contractors|syrtaki\ pass\ benefits\ for\ contractors|syrtaki\ pass\ benefit\ scheme|syrtaki\ pass\ benefits\ scheme|a\ syrtaki\-pass\-benefit|a\ syrtaki\-pass\ benefit|a\ syrtaki\ pass\-benefit|the\ syrtaki\-pass\-benefit|the\ syrtaki\-pass\ benefits|the\ syrtaki\ pass\-benefits|the\ syrtaki\-pass\-benefits|syrtaki\-pass\ benefits\ programs|syrtaki\-pass\-benefits\ programs|syrtaki\ pass\-benefits\ programs|annual\ syrtaki\ pass\ benefit|annual\ syrtaki\ pass\ benefits|annual\ syrtaki\ pass\ benefit\ program|annual\ syrtaki\ pass\ benefit\ plan|syrtaki\ pass\ benefit\ for\ interns|syrtaki\ pass\ benefits\ for\ interns|syrtaki\ pass\ benefit\ program\ for\ interns|generous\ syrtaki\ pass\ benefit|generous\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ for\ you|syrtaki\ pass\ benefits\ for\ you|with\ a\ syrtaki\ pass\ benefit|with\ a\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ program\ for\ team|syrtaki\ pass\ benefits\ program\ for\ team|syrtaki\ pass\ benefit\ plan\ for\ team|syrtaki\ pass\ benefits\ plan\ for\ team|syrtaki\ pass\ benefit\ program\ for\ the\ team|syrtaki\ pass\ benefit\ plan\ for\ the\ team|syrtaki\ pass\ benefit\ program\ for\ our\ team|syrtaki\ pass\ benefit\ plan\ for\ our\ team|syrtaki\ pass\ benefit\ package\ for\ team|syrtaki\ pass\ benefits\ package\ for\ team|syrtaki\ pass\ benefit\ programs\ for\ team|syrtaki\ pass\ benefit\ plans\ for\ team|syrtaki\ pass\ benefit\ for\ new\ hires|syrtaki\ pass\ benefits\ for\ new\ hires|syrtaki\ pass\ benefit\ program\ for\ new\ hires|quarterly\ syrtaki\ pass\ benefit|quarterly\ syrtaki\ pass\ benefits|quarterly\ syrtaki\ pass\ benefit\ program|quarterly\ syrtaki\ pass\ benefit\ plan|syrtaki\ passs\ benefit|syrtaki\ passs\ benefits|syrtaki\ pass\ benefit\ monthly|syrtaki\ pass\ benefits\ monthly|wellness\ syrtaki\ pass\ benefit|syrtaki\ pass\ benefit\.\.\.|syrtaki\ pass\ benefit\ program\ for\ all\ employees|syrtaki\ pass\ benefit\ plan\ for\ all\ staff|syrtaki\ pass\ benefit\ package\ for\ employees|syrtaki\ pass\ benefit\ program\ for\ contractors|syrtaki\ pass\ benefit\ scheme\ for\ employees|syrtaki\ pass\ benefit\ for\ all\ team\ members|syrtaki\ pass\ benefit\ available\ for\ employees|syrtaki\ pass\ benefit\ included\ for\ staff|syrtaki\ pass\ benefit\ stipend|syrtaki\ pass\ benefit\ of\ \$100|syrtaki\ pass\ benefits\ program\ for\ all\ employees|syrtaki\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ syrtaki\ pass\ benefit|free\ monthly\ syrtaki\ pass\ benefits|monthly\ free\ syrtaki\ pass\ benefit|free\ weekly\ syrtaki\ pass\ benefit|free\ annual\ syrtaki\ pass\ benefit|free\ quarterly\ syrtaki\ pass\ benefit|weekly\ syrtaki\ pass\ benefit|weekly\ syrtaki\ pass\ benefits|daily\ syrtaki\ pass\ benefit|daily\ syrtaki\ pass\ benefits|generous\ syrtaki\ pass\ benefit\ program|generous\ syrtaki\ pass\ benefits\ program|generous\ syrtaki\ pass\ benefit\ plan|generous\ syrtaki\ pass\ benefit\ package|monthly\ syrtaki\ pass\ benefit\ package|monthly\ syrtaki\ pass\ benefits\ package|annual\ syrtaki\ pass\ benefit\ package|quarterly\ syrtaki\ pass\ benefit\ package|weekly\ syrtaki\ pass\ benefit\ package|monthly\ syrtaki\ pass\ stipend\ benefit|syrtaki\ pass\ benefit\ entitlement|syrtaki\ pass\ benefits\ entitlement|syrtaki\ pass\ benefit\ offer|syrtaki\ pass\ benefits\ offer|syrtaki\ pass\ benefit\ perk|syrtaki\ pass\ benefits\ perk|syrtaki\ pass\ benefit\ available\ for\ staff|syrtaki\ pass\ benefit\ \(included\)|syrtaki\ pass\ benefits\ \(included\)|free\ syrtaki\ pass\ benefit\ for\ staff|free\ syrtaki\ pass\ benefits\ for\ staff|free\ syrtaki\ pass\ benefit\ for\ employees|free\ syrtaki\ pass\ benefits\ for\ employees|free\ syrtaki\ pass\ benefit\ for\ team|free\ syrtaki\ pass\ benefit\ for\ all\ staff|free\ syrtaki\ pass\ benefit\ for\ our\ staff|free\ syrtaki\ pass\ benefit\ for\ our\ team|our\ syrtaki\ pass\ benefit\ program|our\ syrtaki\ pass\ benefits\ program|our\ syrtaki\ pass\ benefit\ plan|our\ syrtaki\ pass\ benefits\ plan|our\ syrtaki\ pass\ benefit\ package|our\ syrtaki\ pass\ benefits\ package|your\ syrtaki\ pass\ benefit\ program|your\ syrtaki\ pass\ benefit\ plan|syrtaki\ pass\ benefit\ for\ remote\ staff|syrtaki\ pass\ benefits\ for\ remote\ staff|syrtaki\ pass\ benefit\ for\ remote\ employees|syrtaki\ pass\ benefits\ for\ remote\ employees|syrtaki\ pass\ benefit\ for\ remote\ team|syrtaki\ pass\ benefit\ for\ remote\ workers|syrtaki\ pass\ benefit\ for\ remote\ team\ members|remote\ syrtaki\ pass\ benefit|remote\ syrtaki\ pass\ benefits|remote\ syrtaki\ pass\ benefit\ program|syrtaki\ pass\ benefit\ for\ hybrid\ staff|syrtaki\ pass\ benefit\ for\ hybrid\ employees|hybrid\ syrtaki\ pass\ benefit|syrtaki\ pass\ benefit\ for\ on\-site\ staff|staff\ syrtaki\ pass\ benefit|staff\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ schemes|syrtaki\ pass\ benefits\ schemes|syrtaki\ pass\ benefit\ of\ \$50|syrtaki\ pass\ benefits\ of\ \$50|syrtaki\ pass\ benefit\ of\ \$25|syrtaki\ pass\ benefit\ of\ \$200|monthly\ free\ syrtaki\ pass\ benefits|free\ monthly\ syrtaki\ pass\ benefit\ program|with\ syrtaki\ pass\ benefits|with\ the\ syrtaki\ pass\ benefit|with\ the\ syrtaki\ pass\ benefits|our\ syrtaki\ pass\ benefit\ for\ staff|our\ syrtaki\ pass\ benefits\ for\ staff|our\ syrtaki\ pass\ benefit\ for\ employees|our\ syrtaki\ pass\ benefit\ for\ team|your\ syrtaki\ pass\ benefit\ for\ staff|syrtaki\ pass\ benefits\ provided|syrtaki\ pass\ benefit\ provided\ for\ staff|weekly\ syrtaki\ pass\ benefit\ program|weekly\ syrtaki\ pass\ benefits\ program|weekly\ syrtaki\ pass\ benefit\ plan|daily\ syrtaki\ pass\ benefit\ program|syrtaki\ pass\ benefit\ for\ part\-timers|syrtaki\ pass\ benefits\ for\ part\-timers|syrtaki\ pass\ benefit\ for\ part\-time\ staff|syrtaki\ pass\ benefit\ for\ full\-time\ staff|complimentary\ syrtaki\ pass\ benefit|complimentary\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ for\ vendors|syrtaki\ pass\ benefits\ for\ vendors|syrtaki\ pass\ benefit\ onsite|syrtaki\ pass\ benefits\ onsite|syrtaki\ pass\ benefit\ on\-site|syrtaki\ pass\ benefit\ for\ seasonal\ staff|syrtaki\ pass\ benefits\ for\ seasonal\ staff|syrtaki\ pass\ benefit\ for\ temporary\ staff|syrtaki\ pass\ benefits\ for\ temporary\ staff|syrtaki\ pass\ benefit\ for\ contract\ staff|syrtaki\ pass\ benefits\ for\ contract\ staff|syrtaki\ pass\ benefits\ for\ on\-site\ staff|syrtaki\ pass\ benefits\ for\ on\-site\ employees|syrtaki\ pass\ benefits\ for\ hybrid\ staff|syrtaki\ pass\ benefits\ for\ hybrid\ employees|syrtaki\ pass\ benefit\ for\ hybrid\ team|syrtaki\ pass\ benefits\ for\ hybrid\ team|syrtaki\ pass\ benefits\ for\ remote\ workers|syrtaki\ pass\ benefit\ for\ on\-site\ team|syrtaki\ pass\ benefits\ for\ on\-site\ team|syrtaki\ pass\ benefit\ for\ on\-site\ workers|syrtaki\ pass\ benefits\ for\ on\-site\ workers|syrtaki\ pass\ benefit\ included\ for\ everyone|syrtaki\ pass\ benefits\ included\ for\ everyone|syrtaki\ pass\ benefit\ \(free\)|syrtaki\ pass\ benefits\ \(free\)|syrtaki\ pass\ benefit\ for\ seasonal\ employees|syrtaki\ pass\ benefit\ for\ temporary\ employees|seasonal\ syrtaki\ pass\ benefit|temporary\ syrtaki\ pass\ benefit|syrtaki\ pass\ benefit\ for\ seasonal\ workers|syrtaki\ pass\ benefits\ for\ seasonal\ workers|syrtaki\ pass\ benefit\ for\ contract\ workers|syrtaki\ pass\ benefits\ for\ contract\ workers|syrtaki\ pass\ benefit\ for\ hybrid\ workers|syrtaki\ pass\ benefits\ for\ hybrid\ workers|syrtaki\ pass\ benefit\ options|syrtaki\ pass\ benefits\ options|syrtaki\ pass\ benefit\ option|syrtaki\ pass\ benefit\ for\ volunteers|syrtaki\ pass\ benefits\ for\ volunteers|syrtaki\ pass\ benefits\?|syrtaki\ pass\ benefits:|syrtaki\ pass\ benefits\.|syrtaki\ pass\ benefits!|syrtaki\ pass\ benefits\)|syrtaki\ pass\ benefit\ included\ for\ all|employees\ syrtaki\ pass\ benefit|employees\ syrtaki\ pass\ benefits|a\ syrtaki\ pass\ benefit\ for\ employees|a\ syrtaki\ pass\ benefit\ for\ staff|the\ syrtaki\ pass\ benefit\ for\ employees|the\ syrtaki\ pass\ benefit\ for\ staff|syrtaki\ pass\ benefit\ for\ the\ whole\ team|syrtaki\ pass\ benefits\ for\ the\ whole\ team|syrtaki\ pass\ benefit\ for\ everybody|syrtaki\ pass\ benefits\ for\ everybody|paid\ syrtaki\ pass\ benefit|paid\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ reimbursement|syrtaki\ pass\ benefits\ reimbursement|syrtaki\ pass\ benefit\ for\ new\ staff|syrtaki\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ syrtaki\ pass\ benefit|includes\ generous\ syrtaki\ pass\ benefit|syrtaki\ pass\ benefit\ for\ new\ employees|syrtaki\ pass\ benefits\ for\ new\ employees|syrtaki\ pass\ benefit\ for\ all|syrtaki\ pass\ benefits\ for\ all|syrtaki\ pass\ benefit\ for\ the\ staff|syrtaki\ pass\ benefits\ for\ the\ staff|syrtaki\ pass\ benefit\ for\ the\ employees|syrtaki\ pass\ benefits\ for\ the\ employees|syrtaki\ pass\ benefit\ for\ people|syrtaki\ pass\ benefits\ for\ people|syrtaki\ pass\ benefit\ for\ the\ office|syrtaki\ pass\ benefits\ for\ the\ office|offers\ syrtaki\ pass\ benefit|offers\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ at\ no\ cost|syrtaki\ pass\ benefits\ at\ no\ cost|syrtaki\ pass\ benefit\ annually|syrtaki\ pass\ benefits\ annually|syrtaki\ pass\ benefit\ yearly|syrtaki\ pass\ benefits\ yearly|syrtaki\ pass\ benefit\ for\ staff\ members|syrtaki\ pass\ benefits\ for\ staff\ members|syrtaki\ pass\ benefit\ of\ \$75|syrtaki\ pass\ benefit\ of\ \$150|syrtaki\ pass\ benefit\ of\ \$1000|yearly\ syrtaki\ pass\ benefit|yearly\ syrtaki\ pass\ benefits|we\ offer\ a\ syrtaki\ pass\ benefit|we\ offer\ syrtaki\ pass\ benefit|syrtaki\ pass\ benefit\ applies|syrtaki\ pass\ benefits\ apply|syrtaki\ pass\ benefit\ eligibility|syrtaki\ pass\ benefits\ eligibility|syrtaki\ pass\ benefit\ for\ freelancers|syrtaki\ pass\ benefits\ for\ freelancers|syrtaki\ pass\ benefit\ for\ gig\ workers|syrtaki\ pass\ benefit\ for\ shift\ workers|syrtaki\ pass\ benefit\ for\ night\ staff|syrtaki\ pass\ benefit\ for\ weekend\ staff|syrtaki\ pass\ benefit\ for\ hourly\ staff|syrtaki\ pass\ benefit\ for\ managers|syrtaki\ pass\ benefit\ for\ directors|syrtaki\ pass\ benefit\ for\ drivers|syrtaki\ pass\ benefit\ for\ nurses|syrtaki\ pass\ benefit\ for\ trainees|syrtaki\ pass\ benefit\ for\ part\-time\ workers|syrtaki\ pass\ benefits\ for\ part\-time\ workers|syrtaki\ pass\ benefit\ for\ full\-time\ workers|syrtaki\ pass\ benefits\ for\ full\-time\ workers|syrtaki\ pass\ benefit\ for\ our\ contractors|syrtaki\ pass\ benefits\ for\ our\ contractors|syrtaki\ pass\ benefit\ of\ \$250|syrtaki\ pass\ benefit\ of\ \$300|syrtaki\ pass\ benefit\ worth\ \$100|syrtaki\ pass\ benefit\ worth\ \$500|syrtaki\ pass\ benefit\ up\ to\ \$100|syrtaki\ pass\ benefits\ up\ to\ \$100|syrtaki\ pass\ benefit\ \(monthly\)|syrtaki\ pass\ benefits\ \(monthly\)|syrtaki\ pass\ benefit\ \(remote\)|syrtaki\ pass\ benefit\ \(for\ employees\)|syrtaki\ pass\ benefit\ subsidy|syrtaki\ pass\ benefit\ discount|syrtaki\ pass\ benefit\ voucher|subsidized\ syrtaki\ pass\ benefit|subsidized\ syrtaki\ pass\ benefits|company\ syrtaki\ pass\ benefit|company\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ –\ program|syrtaki\ pass\ benefit\ –\ included|syrtaki\ pass\ benefit!!|syrtaki\ pass\ benefits!!|syrtaki\ pass\ benefit!\?|syrtaki\ pass\ benefit\ for\ students|syrtaki\ pass\ benefits\ for\ students|syrtaki\ pass\ benefit\ for\ learners|syrtaki\ pass\ benefits\ for\ learners|syrtaki\ pass\ benefit\ for\ pupils|syrtaki\ pass\ benefit\ for\ teachers|syrtaki\ pass\ benefit\ for\ parents|syrtaki\ pass\ benefit\ for\ graduates|syrtaki\ pass\ benefit\ for\ alumni|syrtaki\ pass\ benefit\ for\ a\ student|student\ syrtaki\ pass\ benefit|student\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ credit|syrtaki\ pass\ benefits\ credit|syrtaki\ pass\ benefit\ credits|syrtaki\ pass\ benefit\ worth\ \$250|syrtaki\ pass\ benefits\ worth\ \$250|syrtaki\ pass\ benefit\ worth\ \$50|syrtaki\ pass\ benefit\ worth\ \$200|syrtaki\ pass\ benefit\ worth\ \$75|syrtaki\ pass\ benefit\ worth\ \$150|syrtaki\ pass\ benefit\ of\ \$500|syrtaki\ pass\ benefits\ of\ \$500|syrtaki\ pass\ benefit\ up\ to\ \$250|syrtaki\ pass\ benefits\ up\ to\ \$250|syrtaki\ pass\ benefit\ allowance|syrtaki\ pass\ benefits\ allowance|syrtaki\ pass\ benefit\ cashback|syrtaki\ pass\ benefit\ rebate|syrtaki\ pass\ benefit\ refund|syrtaki\ pass\ benefit\-programs|syrtaki\ pass\ benefits\-programs|syrtaki\ pass\ benefit\-plans|syrtaki\ pass\ benefit\-packages|syrtaki\ pass\ benefit–program|syrtaki\ pass\ benefit–programs|syrtaki\ pass\ benefit–plan|syrtaki\ pass\ benefit–plans|syrtaki\ pass\ benefit–package|syrtaki\ pass\ benefit–packages|syrtaki\ pass\ benefits–program|syrtaki\ pass\ benefits–programs|syrtaki\ pass\ benefit—program|syrtaki\ pass\ benefit—programs|syrtaki\ pass\ benefit—plan|syrtaki\ pass\ benefit—package|syrtaki\ pass\ benefit\ \(staff\)|syrtaki\ pass\ benefits\ \(staff\)|syrtaki\ pass\ benefit\ \(employees\)|syrtaki\ pass\ benefit\ \(team\)|syrtaki\ pass\ benefit\ \(all\ staff\)|syrtaki\ pass\ benefit\ \(everyone\)|syrtaki\ pass\ benefit\ \(for\ staff\)|no\ syrtaki\ pass\ benefit|no\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ policy|syrtaki\ pass\ benefits\ policy|syrtaki\ pass\ benefit\ policies|syrtaki\ pass\ benefits–plan|syrtaki\ pass\ benefits–plans|syrtaki\ pass\ benefits–package|syrtaki\ pass\ benefits–packages|syrtaki\ pass\ benefits—program|syrtaki\ pass\ benefits—programs|syrtaki\ pass\ benefits—plan|syrtaki\ pass\ benefits—plans|syrtaki\ pass\ benefits—package|syrtaki\ pass\ benefits—packages|syrtaki\ pass\ benefit—plans|syrtaki\ pass\ benefit—packages|syrtaki\ pass\ benefit\-perk|syrtaki\ pass\ benefit\-perks|syrtaki\ pass\ benefits\-perk|syrtaki\ pass\ benefit\-scheme|syrtaki\ pass\ benefit\-schemes|syrtaki\ pass\ benefit\-option|syrtaki\ pass\ benefit\-options|syrtaki\ pass\ benefit\-policy|syrtaki\ pass\ benefit\-policies|syrtaki\ pass\ benefit\-entitlement|syrtaki\ pass\ benefit\-reimbursement|syrtaki\ pass\ benefit\-stipend|syrtaki\ pass\ benefit\-allowance|a\ syrtaki\ pass\ benefit\ plan|a\ syrtaki\ pass\ benefit\ plans|a\ syrtaki\ pass\ benefit\ package|a\ syrtaki\ pass\ benefit\ packages|a\ syrtaki\ pass\ benefits\ plan|a\ syrtaki\ pass\ benefits\ package|a\ syrtaki\ pass\ benefit\ perk|a\ syrtaki\ pass\ benefit\ scheme|a\ syrtaki\ pass\ benefit\ policy|the\ syrtaki\ pass\ benefit\ plan|the\ syrtaki\ pass\ benefit\ package|the\ syrtaki\ pass\ benefits\ plan|the\ syrtaki\ pass\ benefits\ package|the\ syrtaki\ pass\ benefit\ perk|the\ syrtaki\ pass\ benefit\ scheme|syrtaki\ pass\ benefit\ today|syrtaki\ pass\ benefits\ today|syrtaki\ pass\ benefit\ now|syrtaki\ pass\ benefits\ now|syrtaki\ pass\ benefit\ plan\ today|syrtaki\ pass\ benefit\ program\ today|syrtaki\ pass\ benefit\ of\ \$400|syrtaki\ pass\ benefits\ of\ \$400|syrtaki\ pass\ benefit\ worth\ \$400|syrtaki\ pass\ benefits\ worth\ \$400|syrtaki\ pass\ benefit\ up\ to\ \$400|syrtaki\ pass\ benefits\ up\ to\ \$400|syrtaki\ pass\ benefit\ of\ \$600|syrtaki\ pass\ benefits\ of\ \$600|syrtaki\ pass\ benefit\ worth\ \$600|syrtaki\ pass\ benefits\ worth\ \$600|syrtaki\ pass\ benefit\ up\ to\ \$600|syrtaki\ pass\ benefits\ up\ to\ \$600|syrtaki\ pass\ benefit\ of\ \$800|syrtaki\ pass\ benefits\ of\ \$800|syrtaki\ pass\ benefit\ worth\ \$800|syrtaki\ pass\ benefits\ worth\ \$800|syrtaki\ pass\ benefit\ up\ to\ \$800|syrtaki\ pass\ benefits\ up\ to\ \$800|syrtaki\ pass\ benefit\ for\ dads|syrtaki\ pass\ benefits\ for\ dads|syrtaki\ pass\ benefit\ for\ fathers|syrtaki\ pass\ benefits\ for\ fathers|syrtaki\ pass\ benefits\ for\ parents|syrtaki\ pass\ benefit\ for\ crew|syrtaki\ pass\ benefits\ for\ crew|syrtaki\ pass\ benefit\ for\ aides|syrtaki\ pass\ benefits\ for\ aides|syrtaki\ pass\ benefit\ for\ temps|syrtaki\ pass\ benefits\ for\ temps|syrtaki\ pass\ benefit\ for\ helpers|syrtaki\ pass\ benefits\ for\ helpers|syrtaki\ pass\ benefit\ for\ apprentices|syrtaki\ pass\ benefits\ for\ apprentices|syrtaki\ pass\ benefit\ for\ applicants|syrtaki\ pass\ benefits\ for\ applicants|syrtaki\ pass\ benefit\ for\ candidates|syrtaki\ pass\ benefits\ for\ candidates|syrtaki\ pass\ benefit\ for\ executives|syrtaki\ pass\ benefits\ for\ executives|syrtaki\ pass\ benefit\ bonus|syrtaki\ pass\ benefits\ bonus|syrtaki\ pass\ benefit\ grant|syrtaki\ pass\ benefits\ grant|syrtaki\ pass\ benefit\ points|syrtaki\ pass\ benefits\ points|syrtaki\ pass\ benefit\ reward|syrtaki\ pass\ benefits\ reward|syrtaki\ pass\ benefit\ coverage|syrtaki\ pass\ benefits\ coverage|syrtaki\ pass\ benefit\ fund|syrtaki\ pass\ benefits\ fund|syrtaki\ pass\ benefit\ support|syrtaki\ pass\ benefits\ support|additional\ syrtaki\ pass\ benefit|additional\ syrtaki\ pass\ benefits|extra\ syrtaki\ pass\ benefit|extra\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ \$400|syrtaki\ pass\ benefits\ \$400|syrtaki\ pass\ benefit\ \$600|syrtaki\ pass\ benefits\ \$600|syrtaki\ pass\ benefit\ \$800|syrtaki\ pass\ benefits\ \$800|syrtaki\ pass\ benefit\ \$900|syrtaki\ pass\ benefits\ \$900|syrtaki\ pass\ benefit\ of\ \$900|syrtaki\ pass\ benefits\ of\ \$900|syrtaki\ pass\ benefit\ worth\ \$900|syrtaki\ pass\ benefits\ worth\ \$900|syrtaki\ pass\ benefit\ up\ to\ \$900|syrtaki\ pass\ benefits\ up\ to\ \$900|syrtaki\ pass\ benefit\ for\ moms|syrtaki\ pass\ benefits\ for\ moms|syrtaki\ pass\ benefit\ for\ mothers|syrtaki\ pass\ benefits\ for\ mothers|syrtaki\ pass\ benefit\ for\ kids|syrtaki\ pass\ benefits\ for\ kids|syrtaki\ pass\ benefit\ for\ children|syrtaki\ pass\ benefits\ for\ children|syrtaki\ pass\ benefit\ for\ seniors|syrtaki\ pass\ benefits\ for\ seniors|syrtaki\ pass\ benefit\ for\ retirees|syrtaki\ pass\ benefits\ for\ retirees|syrtaki\ pass\ benefit\ for\ veterans|syrtaki\ pass\ benefits\ for\ veterans|syrtaki\ pass\ benefit\ for\ spouses|syrtaki\ pass\ benefits\ for\ spouses|syrtaki\ pass\ benefit\ for\ partners|syrtaki\ pass\ benefits\ for\ partners|syrtaki\ pass\ benefit\ for\ families|syrtaki\ pass\ benefits\ for\ families|syrtaki\ pass\ benefit\ for\ dependents|syrtaki\ pass\ benefits\ for\ dependents|syrtaki\ pass\ benefit\ card|syrtaki\ pass\ benefits\ card|syrtaki\ pass\ benefit\ pass|syrtaki\ pass\ benefits\ pass|syrtaki\ pass\ benefit\ access|syrtaki\ pass\ benefits\ access|syrtaki\ pass\ benefit\ entry|syrtaki\ pass\ benefits\ entry|syrtaki\ pass\ benefit\ \$1000|syrtaki\ pass\ benefits\ \$1000|syrtaki\ pass\ benefit\ worth\ \$1000|syrtaki\ pass\ benefits\ worth\ \$1000|syrtaki\ pass\ benefit\ up\ to\ \$1000|syrtaki\ pass\ benefits\ up\ to\ \$1000|syrtaki\ pass\ benefit\ \$125|syrtaki\ pass\ benefits\ \$125|syrtaki\ pass\ benefit\ \$175|syrtaki\ pass\ benefits\ \$175|syrtaki\ pass\ benefit\ for\ grandparents|syrtaki\ pass\ benefits\ for\ grandparents|syrtaki\ pass\ benefit\ for\ toddlers|syrtaki\ pass\ benefits\ for\ toddlers|syrtaki\ pass\ benefit\ for\ infants|syrtaki\ pass\ benefits\ for\ infants|syrtaki\ pass\ benefit\ for\ babies|syrtaki\ pass\ benefits\ for\ babies|syrtaki\ pass\ benefit\ for\ teens|syrtaki\ pass\ benefits\ for\ teens|syrtaki\ pass\ benefit\ for\ teenagers|syrtaki\ pass\ benefits\ for\ teenagers|syrtaki\ pass\ benefit\ for\ adults|syrtaki\ pass\ benefits\ for\ adults|syrtaki\ pass\ benefit\ for\ women|syrtaki\ pass\ benefits\ for\ women|syrtaki\ pass\ benefit\ for\ men|syrtaki\ pass\ benefits\ for\ men|syrtaki\ pass\ benefit\ for\ girls|syrtaki\ pass\ benefits\ for\ girls|syrtaki\ pass\ benefit\ for\ boys|syrtaki\ pass\ benefits\ for\ boys|syrtaki\ pass\ benefit\ ticket|syrtaki\ pass\ benefits\ ticket|syrtaki\ pass\ benefits\ voucher|syrtaki\ pass\ benefit\ membership|syrtaki\ pass\ benefits\ membership|syrtaki\ pass\ benefit\ subscription|syrtaki\ pass\ benefits\ subscription|syrtaki\ pass\ benefit\ \$1500|syrtaki\ pass\ benefits\ \$1500|syrtaki\ pass\ benefit\ worth\ \$1500|syrtaki\ pass\ benefits\ worth\ \$1500|syrtaki\ pass\ benefit\ up\ to\ \$1500|syrtaki\ pass\ benefits\ up\ to\ \$1500|syrtaki\ pass\ benefit\ \$225|syrtaki\ pass\ benefits\ \$225|syrtaki\ pass\ benefit\ \$275|syrtaki\ pass\ benefits\ \$275|syrtaki\ pass\ benefit\ is\ included|syrtaki\ pass\ benefits\ are\ included|syrtaki\ pass\ benefit\ is\ provided|syrtaki\ pass\ benefits\ are\ provided|syrtaki\ pass\ benefit\ \-\ included|syrtaki\ pass\ benefits\ \-\ included|syrtaki\ pass\ benefit\ \-\ provided|syrtaki\ pass\ benefits\ \-\ provided|a\ monthly\ syrtaki\ pass\ benefit|a\ monthly\ syrtaki\ pass\ benefits|the\ monthly\ syrtaki\ pass\ benefit|syrtaki\ pass\ benefit\ per\ month|syrtaki\ pass\ benefits\ per\ month|syrtaki\ pass\ benefit\ per\ year|syrtaki\ pass\ benefits\ per\ year|syrtaki\ pass\ benefit\ \(worth\ \$100\)|syrtaki\ pass\ benefits\ \(worth\ \$100\)|syrtaki\ pass\ benefit\ \&\ more|syrtaki\ pass\ benefits\ \&\ more|syrtaki\ pass\ benefit\ from\ day\ one|syrtaki\ pass\ benefits\ from\ day\ one|syrtaki\ pass\ benefit\ for\ every\ employee|syrtaki\ pass\ benefits\ for\ every\ employee|syrtaki\ pass\ benefit\ for\ each\ employee|syrtaki\ pass\ benefits\ for\ each\ employee|syrtaki\ pass\ benefit\ for\ every\ worker|syrtaki\ pass\ benefits\ for\ every\ worker|syrtaki\ pass\ benefit\ for\ each\ worker|syrtaki\ pass\ benefits\ for\ each\ worker|syrtaki\ pass\ benefit\ for\ employee|syrtaki\ pass\ benefits\ for\ employee|syrtaki\ pass\ benefit\ for\ worker|syrtaki\ pass\ benefits\ for\ worker|syrtaki\ pass\ benefit\ for\ all\ the\ staff|syrtaki\ pass\ benefits\ for\ all\ the\ staff|syrtaki\ pass\ benefit\ for\ all\ the\ employees|syrtaki\ pass\ benefits\ for\ all\ the\ employees|syrtaki\ pass\ benefit\ perks|syrtaki\ pass\ benefits\ perks|syrtaki\ pass\ benefit\ weekly|syrtaki\ pass\ benefits\ weekly|syrtaki\ pass\ benefit\ \$700|syrtaki\ pass\ benefits\ \$700|syrtaki\ pass\ benefit\ \$500|syrtaki\ pass\ benefits\ \$500|syrtaki\ pass\ benefit\ worth\ \$950|syrtaki\ pass\ benefits\ worth\ \$950|syrtaki\ pass\ benefit\ worth\ \$700|syrtaki\ pass\ benefits\ worth\ \$700|syrtaki\ pass\ benefit\ up\ to\ \$700|syrtaki\ pass\ benefits\ up\ to\ \$700|syrtaki\ pass\ benefit\ for\ sons|syrtaki\ pass\ benefits\ for\ sons|syrtaki\ pass\ benefit\ for\ daughters|syrtaki\ pass\ benefits\ for\ daughters|syrtaki\ pass\ benefit\ for\ siblings|syrtaki\ pass\ benefits\ for\ siblings|syrtaki\ pass\ benefit\ for\ brothers|syrtaki\ pass\ benefits\ for\ brothers|syrtaki\ pass\ benefit\ for\ sisters|syrtaki\ pass\ benefits\ for\ sisters|syrtaki\ pass\ benefit\ for\ husbands|syrtaki\ pass\ benefits\ for\ husbands|syrtaki\ pass\ benefit\ for\ wives|syrtaki\ pass\ benefits\ for\ wives|syrtaki\ pass\ benefit\ for\ grandchildren|syrtaki\ pass\ benefits\ for\ grandchildren|syrtaki\ pass\ benefit\ for\ nieces|syrtaki\ pass\ benefits\ for\ nieces|syrtaki\ pass\ benefit\ for\ nephews|syrtaki\ pass\ benefits\ for\ nephews|syrtaki\ pass\ benefit\ for\ uncles|syrtaki\ pass\ benefits\ for\ uncles|syrtaki\ pass\ benefit\ for\ aunts|syrtaki\ pass\ benefits\ for\ aunts|syrtaki\ pass\ benefit\ for\ cousins|syrtaki\ pass\ benefits\ for\ cousins|syrtaki\ pass\ benefit\ wallet|syrtaki\ pass\ benefits\ wallet|syrtaki\ pass\ benefit\ gift|syrtaki\ pass\ benefits\ gift|syrtaki\ pass\ benefit\ coupon|syrtaki\ pass\ benefits\ coupon|syrtaki\ pass\ benefit\ deal|syrtaki\ pass\ benefits\ deal|syrtaki\ pass\ benefit\ credit\ card|syrtaki\ pass\ benefits\ credit\ card|syrtaki\ pass\ benefit\ gift\ card|syrtaki\ pass\ benefits\ gift\ card|syrtaki\ pass\ benefit\ \$2000|syrtaki\ pass\ benefits\ \$2000|syrtaki\ pass\ benefit\ worth\ \$2000|syrtaki\ pass\ benefits\ worth\ \$2000|syrtaki\ pass\ benefit\ up\ to\ \$2000|syrtaki\ pass\ benefits\ up\ to\ \$2000|syrtaki\ pass\ benefit\ \$325|syrtaki\ pass\ benefits\ \$325|syrtaki\ pass\ benefit\ \$375|syrtaki\ pass\ benefits\ \$375|syrtaki\ pass\ benefit…|syrtaki\ pass\ benefits…|syrtaki\ pass\ benefit\ …|syrtaki\ pass\ benefits\ …|syrtaki\ pass\ benefit\-|syrtaki\ pass\ benefits\-|syrtaki\ pass\ benefit\ \-|syrtaki\ pass\ benefits\ \-|syrtaki\ pass\ benefit–|syrtaki\ pass\ benefits–|syrtaki\ pass\ benefit—|syrtaki\ pass\ benefits—|syrtaki\ pass\ benefit\ wallet\ for\ employees|syrtaki\ pass\ benefits\ wallet\ for\ employees|syrtaki\ pass\ benefit\ wallet\ for\ staff|syrtaki\ pass\ benefits\ wallet\ for\ staff|syrtaki\ pass\ benefit\ for\ in\-laws|syrtaki\ pass\ benefits\ for\ in\-laws|syrtaki\ pass\ benefit\ for\ stepchildren|syrtaki\ pass\ benefits\ for\ stepchildren|syrtaki\ pass\ benefit\ for\ stepkids|syrtaki\ pass\ benefits\ for\ stepkids|syrtaki\ pass\ benefit\ for\ foster\ children|syrtaki\ pass\ benefits\ for\ foster\ children|syrtaki\ pass\ benefit\ for\ adopted\ children|syrtaki\ pass\ benefits\ for\ adopted\ children|syrtaki\ pass\ benefit\ for\ godchildren|syrtaki\ pass\ benefits\ for\ godchildren|syrtaki\ pass\ benefit\ for\ grandsons|syrtaki\ pass\ benefits\ for\ grandsons|syrtaki\ pass\ benefit\ for\ granddaughters|syrtaki\ pass\ benefits\ for\ granddaughters|syrtaki\ pass\ benefit\ for\ great\-grandchildren|syrtaki\ pass\ benefits\ for\ great\-grandchildren|syrtaki\ pass\ benefit\ for\ parents\-in\-law|syrtaki\ pass\ benefits\ for\ parents\-in\-law|syrtaki\ pass\ benefit\ for\ mothers\-in\-law|syrtaki\ pass\ benefits\ for\ mothers\-in\-law|syrtaki\ pass\ benefit\ for\ fathers\-in\-law|syrtaki\ pass\ benefits\ for\ fathers\-in\-law|syrtaki\ pass\ benefit\ for\ sisters\-in\-law|syrtaki\ pass\ benefits\ for\ sisters\-in\-law|syrtaki\ pass\ benefit\ for\ brothers\-in\-law|syrtaki\ pass\ benefits\ for\ brothers\-in\-law|syrtaki\ pass\ benefit\ check|syrtaki\ pass\ benefits\ check|syrtaki\ pass\ benefit\ payout|syrtaki\ pass\ benefits\ payout|syrtaki\ pass\ benefit\ app|syrtaki\ pass\ benefits\ app|syrtaki\ pass\ benefit\ portal|syrtaki\ pass\ benefits\ portal|syrtaki\ pass\ benefit\ account|syrtaki\ pass\ benefits\ account|syrtaki\ pass\ benefit\ balance|syrtaki\ pass\ benefits\ balance|syrtaki\ pass\ benefit\ \$2500|syrtaki\ pass\ benefits\ \$2500|syrtaki\ pass\ benefit\ worth\ \$2500|syrtaki\ pass\ benefits\ worth\ \$2500|syrtaki\ pass\ benefit\ up\ to\ \$2500|syrtaki\ pass\ benefits\ up\ to\ \$2500|syrtaki\ pass\ benefit\ \$100|syrtaki\ pass\ benefits\ \$100|syrtaki\ pass\ benefit\ \$425|syrtaki\ pass\ benefits\ \$425|syrtaki\ pass\ benefit\ \$475|syrtaki\ pass\ benefits\ \$475|syrtaki\ pass\ benefit\ each\ month|syrtaki\ pass\ benefits\ each\ month|syrtaki\ pass\ benefit\ every\ month|syrtaki\ pass\ benefits\ every\ month|syrtaki\ pass\ benefit\ each\ year|syrtaki\ pass\ benefits\ each\ year|syrtaki\ pass\ benefit\ every\ year|syrtaki\ pass\ benefits\ every\ year|syrtaki\ pass\ benefit\ each\ week|syrtaki\ pass\ benefits\ each\ week|syrtaki\ pass\ benefit\ every\ week|syrtaki\ pass\ benefits\ every\ week|syrtaki\ pass\ benefit\ each\ day|syrtaki\ pass\ benefits\ each\ day|syrtaki\ pass\ benefit\ every\ day|syrtaki\ pass\ benefits\ every\ day|syrtaki\ pass\ benefit\ per\ week|syrtaki\ pass\ benefits\ per\ week|syrtaki\ pass\ benefit\ per\ day|syrtaki\ pass\ benefits\ per\ day|syrtaki\ pass\ benefit;|syrtaki\ pass\ benefits;|syrtaki\ pass\ benefit,|syrtaki\ pass\ benefits,|syrtaki\ pass\ benefit\ check\ for\ employees|syrtaki\ pass\ benefits\ check\ for\ employees|syrtaki\ pass\ benefit\ account\ for\ staff|syrtaki\ pass\ benefits\ account\ for\ staff|free\ syrtaki\ pass\ benefits\ for\ all\ staff|free\ syrtaki\ pass\ benefit\ for\ all\ employees|free\ syrtaki\ pass\ benefits\ for\ all\ employees|free\ syrtaki\ pass\ benefits\ for\ team|free\ syrtaki\ pass\ benefit\ for\ volunteers|free\ syrtaki\ pass\ benefits\ for\ volunteers|free\ syrtaki\ pass\ benefit\ for\ workers|free\ syrtaki\ pass\ benefits\ for\ workers|free\ syrtaki\ pass\ benefit\ for\ everyone|free\ syrtaki\ pass\ benefits\ for\ everyone|free\ syrtaki\ pass\ benefit\ for\ team\ members|free\ syrtaki\ pass\ benefits\ for\ team\ members|free\ syrtaki\ pass\ benefit\ for\ colleagues|free\ syrtaki\ pass\ benefits\ for\ colleagues|includes\ syrtaki\ pass\ benefit\ for\ staff|includes\ syrtaki\ pass\ benefits\ for\ staff|includes\ syrtaki\ pass\ benefit\ for\ employees|includes\ syrtaki\ pass\ benefits\ for\ employees|includes\ syrtaki\ pass\ benefit\ for\ all\ staff|includes\ syrtaki\ pass\ benefits\ for\ all\ staff|includes\ syrtaki\ pass\ benefit\ for\ all\ employees|includes\ syrtaki\ pass\ benefits\ for\ all\ employees|includes\ syrtaki\ pass\ benefit\ for\ team|includes\ syrtaki\ pass\ benefits\ for\ team|includes\ syrtaki\ pass\ benefit\ for\ volunteers|includes\ syrtaki\ pass\ benefits\ for\ volunteers|includes\ syrtaki\ pass\ benefit\ for\ workers|includes\ syrtaki\ pass\ benefits\ for\ workers|includes\ syrtaki\ pass\ benefit\ for\ everyone|includes\ syrtaki\ pass\ benefits\ for\ everyone|includes\ syrtaki\ pass\ benefit\ for\ team\ members|includes\ syrtaki\ pass\ benefits\ for\ team\ members|includes\ syrtaki\ pass\ benefit\ for\ colleagues|includes\ syrtaki\ pass\ benefits\ for\ colleagues|with\ syrtaki\ pass\ benefit\ for\ staff|with\ syrtaki\ pass\ benefits\ for\ staff|with\ syrtaki\ pass\ benefit\ for\ employees|with\ syrtaki\ pass\ benefits\ for\ employees|with\ syrtaki\ pass\ benefit\ for\ all\ staff|with\ syrtaki\ pass\ benefits\ for\ all\ staff|with\ syrtaki\ pass\ benefit\ for\ all\ employees|with\ syrtaki\ pass\ benefits\ for\ all\ employees|with\ syrtaki\ pass\ benefit\ for\ team|with\ syrtaki\ pass\ benefits\ for\ team|with\ syrtaki\ pass\ benefit\ for\ volunteers|with\ syrtaki\ pass\ benefits\ for\ volunteers|with\ syrtaki\ pass\ benefit\ for\ workers|with\ syrtaki\ pass\ benefits\ for\ workers|with\ syrtaki\ pass\ benefit\ for\ everyone|with\ syrtaki\ pass\ benefits\ for\ everyone|with\ syrtaki\ pass\ benefit\ for\ team\ members|with\ syrtaki\ pass\ benefits\ for\ team\ members|with\ syrtaki\ pass\ benefit\ for\ colleagues|with\ syrtaki\ pass\ benefits\ for\ colleagues|our\ syrtaki\ pass\ benefits\ for\ employees|our\ syrtaki\ pass\ benefit\ for\ all\ staff|our\ syrtaki\ pass\ benefits\ for\ all\ staff|our\ syrtaki\ pass\ benefit\ for\ all\ employees|our\ syrtaki\ pass\ benefits\ for\ all\ employees|our\ syrtaki\ pass\ benefits\ for\ team|our\ syrtaki\ pass\ benefit\ for\ volunteers|our\ syrtaki\ pass\ benefits\ for\ volunteers|our\ syrtaki\ pass\ benefit\ for\ workers|our\ syrtaki\ pass\ benefits\ for\ workers|our\ syrtaki\ pass\ benefit\ for\ everyone|our\ syrtaki\ pass\ benefits\ for\ everyone|our\ syrtaki\ pass\ benefit\ for\ team\ members|our\ syrtaki\ pass\ benefits\ for\ team\ members|our\ syrtaki\ pass\ benefit\ for\ colleagues|our\ syrtaki\ pass\ benefits\ for\ colleagues|your\ syrtaki\ pass\ benefits\ for\ staff|your\ syrtaki\ pass\ benefit\ for\ employees|your\ syrtaki\ pass\ benefits\ for\ employees|your\ syrtaki\ pass\ benefit\ for\ all\ staff|your\ syrtaki\ pass\ benefits\ for\ all\ staff|your\ syrtaki\ pass\ benefit\ for\ all\ employees|your\ syrtaki\ pass\ benefits\ for\ all\ employees|your\ syrtaki\ pass\ benefit\ for\ team|your\ syrtaki\ pass\ benefits\ for\ team|your\ syrtaki\ pass\ benefit\ for\ volunteers|your\ syrtaki\ pass\ benefits\ for\ volunteers|your\ syrtaki\ pass\ benefit\ for\ workers|your\ syrtaki\ pass\ benefits\ for\ workers|your\ syrtaki\ pass\ benefit\ for\ everyone|your\ syrtaki\ pass\ benefits\ for\ everyone|your\ syrtaki\ pass\ benefit\ for\ team\ members|your\ syrtaki\ pass\ benefits\ for\ team\ members|your\ syrtaki\ pass\ benefit\ for\ colleagues|your\ syrtaki\ pass\ benefits\ for\ colleagues|syrtaki\ pass\ benefit\ for\ widows|syrtaki\ pass\ benefits\ for\ widows|syrtaki\ pass\ benefit\ for\ widowers|syrtaki\ pass\ benefits\ for\ widowers|syrtaki\ pass\ benefit\ for\ orphans|syrtaki\ pass\ benefits\ for\ orphans|syrtaki\ pass\ benefit\ for\ foster\ parents|syrtaki\ pass\ benefits\ for\ foster\ parents|syrtaki\ pass\ benefit\ for\ single\ parents|syrtaki\ pass\ benefits\ for\ single\ parents|syrtaki\ pass\ benefit\ for\ new\ parents|syrtaki\ pass\ benefits\ for\ new\ parents|syrtaki\ pass\ benefit\ for\ expecting\ mothers|syrtaki\ pass\ benefits\ for\ expecting\ mothers|syrtaki\ pass\ benefit\ for\ pregnant\ women|syrtaki\ pass\ benefits\ for\ pregnant\ women|syrtaki\ pass\ benefit\ helpline|syrtaki\ pass\ benefits\ helpline|syrtaki\ pass\ benefit\ hotline|syrtaki\ pass\ benefits\ hotline|syrtaki\ pass\ benefit\ center|syrtaki\ pass\ benefits\ center|syrtaki\ pass\ benefit\ centre|syrtaki\ pass\ benefits\ centre|syrtaki\ pass\ benefit\ office|syrtaki\ pass\ benefits\ office|syrtaki\ pass\ benefit\ desk|syrtaki\ pass\ benefits\ desk|syrtaki\ pass\ benefit\ line|syrtaki\ pass\ benefits\ line|syrtaki\ pass\ benefit\ \$3000|syrtaki\ pass\ benefits\ \$3000|syrtaki\ pass\ benefit\ worth\ \$3000|syrtaki\ pass\ benefits\ worth\ \$3000|syrtaki\ pass\ benefit\ up\ to\ \$3000|syrtaki\ pass\ benefits\ up\ to\ \$3000|syrtaki\ pass\ benefit\ \$525|syrtaki\ pass\ benefits\ \$525|syrtaki\ pass\ benefit\ \$575|syrtaki\ pass\ benefits\ \$575|syrtaki\ pass\ benefit\ twice\ a\ month|syrtaki\ pass\ benefits\ twice\ a\ month|syrtaki\ pass\ benefit\ twice\ a\ year|syrtaki\ pass\ benefits\ twice\ a\ year|syrtaki\ pass\ benefit\ once\ a\ month|syrtaki\ pass\ benefits\ once\ a\ month|syrtaki\ pass\ benefit\ once\ a\ year|syrtaki\ pass\ benefits\ once\ a\ year|syrtaki\ pass\ benefit\.\.|syrtaki\ pass\ benefits\.\.|free\ syrtaki\-pass\ benefit|free\ syrtaki\-pass\ benefits|includes\ syrtaki\-pass\ benefit|includes\ syrtaki\-pass\ benefits|with\ syrtaki\-pass\ benefit|with\ syrtaki\-pass\ benefits|our\ syrtaki\-pass\ benefit|our\ syrtaki\-pass\ benefits|your\ syrtaki\-pass\ benefit|your\ syrtaki\-pass\ benefits|a\ syrtaki\-pass\ benefits|the\ syrtaki\-pass\ benefit|monthly\ syrtaki\-pass\ benefit|monthly\ syrtaki\-pass\ benefits|annual\ syrtaki\-pass\ benefit|annual\ syrtaki\-pass\ benefits|generous\ syrtaki\-pass\ benefit|generous\ syrtaki\-pass\ benefits|paid\ syrtaki\-pass\ benefit|paid\ syrtaki\-pass\ benefits|syrtaki\-pass\ benefits\ for\ employees|syrtaki\-pass\ benefits\ for\ all\ staff|syrtaki\-pass\ benefits\ for\ all\ employees|syrtaki\-pass\ benefits\ for\ team|syrtaki\-pass\ benefit\ for\ volunteers|syrtaki\-pass\ benefits\ for\ volunteers|syrtaki\-pass\ benefit\ for\ workers|syrtaki\-pass\ benefits\ for\ workers|syrtaki\-pass\ benefit\ for\ everyone|syrtaki\-pass\ benefits\ for\ everyone|syrtaki\-pass\ benefit\ for\ team\ members|syrtaki\-pass\ benefits\ for\ team\ members|syrtaki\-pass\ benefit\ for\ colleagues|syrtaki\-pass\ benefits\ for\ colleagues|syrtaki\-pass\ benefit\ for\ contractors|syrtaki\-pass\ benefits\ for\ contractors|syrtaki\-pass\ benefit\ for\ interns|syrtaki\-pass\ benefits\ for\ interns|syrtaki\-pass\ benefit\ package|syrtaki\-pass\ benefits\ package|syrtaki\-pass\ benefit\ scheme|syrtaki\-pass\ benefits\ scheme|syrtaki\-pass\ benefit\ policy|syrtaki\-pass\ benefits\ policy|syrtaki\-pass\ benefit\ perk|syrtaki\-pass\ benefits\ perk|syrtaki\-pass\ benefit\ options|syrtaki\-pass\ benefits\ options|syrtaki\ pass\ benefit\ \$3500|syrtaki\ pass\ benefits\ \$3500|syrtaki\ pass\ benefit\ worth\ \$3500|syrtaki\ pass\ benefits\ worth\ \$3500|syrtaki\ pass\ benefit\ up\ to\ \$3500|syrtaki\ pass\ benefits\ up\ to\ \$3500|syrtaki\ pass\ benefit\ \$625|syrtaki\ pass\ benefits\ \$625|syrtaki\ pass\ benefit\ \$675|syrtaki\ pass\ benefits\ \$675|syrtaki\ pass\ benefit\ for\ stepparents|syrtaki\ pass\ benefits\ for\ stepparents|syrtaki\ pass\ benefit\ for\ stepmothers|syrtaki\ pass\ benefits\ for\ stepmothers|syrtaki\ pass\ benefit\ for\ stepfathers|syrtaki\ pass\ benefits\ for\ stepfathers|syrtaki\ pass\ benefit\ for\ godparents|syrtaki\ pass\ benefits\ for\ godparents|syrtaki\ pass\ benefit\ for\ godmothers|syrtaki\ pass\ benefits\ for\ godmothers|syrtaki\ pass\ benefit\ for\ godfathers|syrtaki\ pass\ benefits\ for\ godfathers|syrtaki\ pass\ benefit\ for\ boyfriends|syrtaki\ pass\ benefits\ for\ boyfriends|syrtaki\ pass\ benefit\ for\ girlfriends|syrtaki\ pass\ benefits\ for\ girlfriends|syrtaki\ pass\ benefit\ marketplace|syrtaki\ pass\ benefits\ marketplace|syrtaki\ pass\ benefit\ store|syrtaki\ pass\ benefits\ store|syrtaki\ pass\ benefit\ shop|syrtaki\ pass\ benefits\ shop|syrtaki\ pass\ benefit\ catalog|syrtaki\ pass\ benefits\ catalog|syrtaki\ pass\ benefit\ catalogue|syrtaki\ pass\ benefits\ catalogue|syrtaki\ pass\ benefit\ directory|syrtaki\ pass\ benefits\ directory|syrtaki\ pass\ benefit\ guide|syrtaki\ pass\ benefits\ guide|syrtaki\ pass\ benefit\ handbook|syrtaki\ pass\ benefits\ handbook|syrtaki\ pass\ benefit\ every\ other\ month|syrtaki\ pass\ benefits\ every\ other\ month|syrtaki\ pass\ benefit\ every\ other\ year|syrtaki\ pass\ benefits\ every\ other\ year|syrtaki\ pass\ benefit\ every\ other\ week|syrtaki\ pass\ benefits\ every\ other\ week|syrtaki\ pass\ benefit\ twice\ weekly|syrtaki\ pass\ benefits\ twice\ weekly|syrtaki\ pass\ benefit\ twice\ monthly|syrtaki\ pass\ benefits\ twice\ monthly|syrtaki\ pass\ benefit\ twice\ yearly|syrtaki\ pass\ benefits\ twice\ yearly|syrtaki\ pass\ benefit\ once\ weekly|syrtaki\ pass\ benefits\ once\ weekly|syrtaki\ pass\ benefits\.\.\.|"syrtaki\ pass\ benefit"|"syrtaki\ pass\ benefits"|'syrtaki\ pass\ benefit'|'syrtaki\ pass\ benefits'|“syrtaki\ pass\ benefit”|“syrtaki\ pass\ benefits”|‘syrtaki\ pass\ benefit’|‘syrtaki\ pass\ benefits’|\[syrtaki\ pass\ benefit\]|\[syrtaki\ pass\ benefits\]|\{syrtaki\ pass\ benefit\}|\{syrtaki\ pass\ benefits\}|«syrtaki\ pass\ benefit»|«syrtaki\ pass\ benefits»|\(syrtaki\ pass\ benefit|\(syrtaki\ pass\ benefits|\[syrtaki\ pass\ benefit|\[syrtaki\ pass\ benefits|syrtaki​\ pass\ benefit|syrtaki​\ pass\ benefits|syrtaki\ pass\ bene​fit|syrtaki\ pass\ bene​fits|syrtaki‌\ pass\ benefit|syrtaki‌\ pass\ benefits|syrtaki\ pass\ bene‌fit|syrtaki\ pass\ bene‌fits|syrtaki‍\ pass\ benefit|syrtaki‍\ pass\ benefits|syrtaki\ pass\ bene‍fit|syrtaki\ pass\ bene‍fits|syrtaki­\ pass\ benefit|syrtaki­\ pass\ benefits|syrtaki\ pass\ bene­fit|syrtaki\ pass\ bene­fits|syrtaki⁠\ pass\ benefit|syrtaki⁠\ pass\ benefits|syrtaki\ pass\ bene⁠fit|syrtaki\ pass\ bene⁠fits|syrtaki﻿\ pass\ benefit|syrtaki﻿\ pass\ benefits|syrtaki\ pass\ bene﻿fit|syrtaki\ pass\ bene﻿fits|syrtaki\ pass\ benefit\ \&\ perks|syrtaki\ pass\ benefits\ \&\ perks|syrtaki\ pass\ benefit\ \+\ perks|syrtaki\ pass\ benefits\ \+\ perks|syrtaki\ pass\ benefit\ \&\ benefits|syrtaki\ pass\ benefits\ \&\ benefits|syrtaki\ pass\ benefit\ \+\ benefits|syrtaki\ pass\ benefits\ \+\ benefits|syrtaki\ pass\ benefit\ \&\ extras|syrtaki\ pass\ benefits\ \&\ extras|syrtaki\ pass\ benefit\ \+\ extras|syrtaki\ pass\ benefits\ \+\ extras|plus\ syrtaki\ pass\ benefit|plus\ syrtaki\ pass\ benefits|plus\ syrtaki\ pass\ benefit\ program|plus\ syrtaki\ pass\ benefits\ program|also\ syrtaki\ pass\ benefit|also\ syrtaki\ pass\ benefits|also\ syrtaki\ pass\ benefit\ program|also\ syrtaki\ pass\ benefits\ program|our\ syrtaki\ pass\ benefit\ scheme|our\ syrtaki\ pass\ benefits\ scheme|our\ syrtaki\ pass\ benefit\ perk|our\ syrtaki\ pass\ benefits\ perk|your\ syrtaki\ pass\ benefits\ program|your\ syrtaki\ pass\ benefits\ plan|your\ syrtaki\ pass\ benefit\ package|your\ syrtaki\ pass\ benefits\ package|your\ syrtaki\ pass\ benefit\ scheme|your\ syrtaki\ pass\ benefits\ scheme|your\ syrtaki\ pass\ benefit\ perk|your\ syrtaki\ pass\ benefits\ perk|the\ syrtaki\ pass\ benefits\ program|the\ syrtaki\ pass\ benefits\ scheme|the\ syrtaki\ pass\ benefits\ perk|a\ syrtaki\ pass\ benefits\ scheme|a\ syrtaki\ pass\ benefits\ perk|free\ syrtaki\ pass\ benefit\ package|free\ syrtaki\ pass\ benefits\ package|free\ syrtaki\ pass\ benefit\ scheme|free\ syrtaki\ pass\ benefits\ scheme|free\ syrtaki\ pass\ benefit\ perk|free\ syrtaki\ pass\ benefits\ perk|staff\ syrtaki\ pass\ benefits\ program|staff\ syrtaki\ pass\ benefit\ plan|staff\ syrtaki\ pass\ benefits\ plan|staff\ syrtaki\ pass\ benefit\ package|staff\ syrtaki\ pass\ benefits\ package|staff\ syrtaki\ pass\ benefit\ scheme|staff\ syrtaki\ pass\ benefits\ scheme|staff\ syrtaki\ pass\ benefit\ perk|staff\ syrtaki\ pass\ benefits\ perk|employee\ syrtaki\ pass\ benefits\ plan|employee\ syrtaki\ pass\ benefit\ package|employee\ syrtaki\ pass\ benefits\ package|employee\ syrtaki\ pass\ benefit\ scheme|employee\ syrtaki\ pass\ benefits\ scheme|employee\ syrtaki\ pass\ benefit\ perk|employee\ syrtaki\ pass\ benefits\ perk|monthly\ syrtaki\ pass\ benefit\ scheme|monthly\ syrtaki\ pass\ benefits\ scheme|monthly\ syrtaki\ pass\ benefit\ perk|monthly\ syrtaki\ pass\ benefits\ perk|annual\ syrtaki\ pass\ benefits\ program|annual\ syrtaki\ pass\ benefits\ plan|annual\ syrtaki\ pass\ benefits\ package|annual\ syrtaki\ pass\ benefit\ scheme|annual\ syrtaki\ pass\ benefits\ scheme|annual\ syrtaki\ pass\ benefit\ perk|annual\ syrtaki\ pass\ benefits\ perk|generous\ syrtaki\ pass\ benefits\ plan|generous\ syrtaki\ pass\ benefits\ package|generous\ syrtaki\ pass\ benefit\ scheme|generous\ syrtaki\ pass\ benefits\ scheme|generous\ syrtaki\ pass\ benefit\ perk|generous\ syrtaki\ pass\ benefits\ perk|paid\ syrtaki\ pass\ benefit\ program|paid\ syrtaki\ pass\ benefits\ program|paid\ syrtaki\ pass\ benefit\ plan|paid\ syrtaki\ pass\ benefits\ plan|paid\ syrtaki\ pass\ benefit\ package|paid\ syrtaki\ pass\ benefits\ package|paid\ syrtaki\ pass\ benefit\ scheme|paid\ syrtaki\ pass\ benefits\ scheme|paid\ syrtaki\ pass\ benefit\ perk|paid\ syrtaki\ pass\ benefits\ perk|includes\ syrtaki\ pass\ benefits\ program|includes\ syrtaki\ pass\ benefit\ plan|includes\ syrtaki\ pass\ benefits\ plan|includes\ syrtaki\ pass\ benefit\ package|includes\ syrtaki\ pass\ benefits\ package|includes\ syrtaki\ pass\ benefit\ scheme|includes\ syrtaki\ pass\ benefits\ scheme|includes\ syrtaki\ pass\ benefit\ perk|includes\ syrtaki\ pass\ benefits\ perk|with\ syrtaki\ pass\ benefit\ program|with\ syrtaki\ pass\ benefits\ program|with\ syrtaki\ pass\ benefit\ plan|with\ syrtaki\ pass\ benefits\ plan|with\ syrtaki\ pass\ benefit\ package|with\ syrtaki\ pass\ benefits\ package|with\ syrtaki\ pass\ benefit\ scheme|with\ syrtaki\ pass\ benefits\ scheme|with\ syrtaki\ pass\ benefit\ perk|with\ syrtaki\ pass\ benefits\ perk|syrtaki\ pass\ benefit\ for\ fiances|syrtaki\ pass\ benefits\ for\ fiances|syrtaki\ pass\ benefit\ for\ fiancees|syrtaki\ pass\ benefits\ for\ fiancees|syrtaki\ pass\ benefit\ for\ roommates|syrtaki\ pass\ benefits\ for\ roommates|syrtaki\ pass\ benefit\ for\ housemates|syrtaki\ pass\ benefits\ for\ housemates|syrtaki\ pass\ benefit\ for\ neighbors|syrtaki\ pass\ benefits\ for\ neighbors|syrtaki\ pass\ benefit\ for\ neighbours|syrtaki\ pass\ benefits\ for\ neighbours|syrtaki\ pass\ benefit\ for\ guests|syrtaki\ pass\ benefits\ for\ guests|syrtaki\ pass\ benefit\ for\ visitors|syrtaki\ pass\ benefits\ for\ visitors|syrtaki\ pass\ benefit\ lounge|syrtaki\ pass\ benefits\ lounge|syrtaki\ pass\ benefit\ room|syrtaki\ pass\ benefits\ room|syrtaki\ pass\ benefit\ space|syrtaki\ pass\ benefits\ space|syrtaki\ pass\ benefit\ area|syrtaki\ pass\ benefits\ area|syrtaki\ pass\ benefit\ zone|syrtaki\ pass\ benefits\ zone|syrtaki\ pass\ benefit\ corner|syrtaki\ pass\ benefits\ corner|syrtaki\ pass\ benefit\ hub|syrtaki\ pass\ benefits\ hub|syrtaki\ pass\ benefit\ club|syrtaki\ pass\ benefits\ club|syrtaki\ pass\ benefit\ \$4000|syrtaki\ pass\ benefits\ \$4000|syrtaki\ pass\ benefit\ worth\ \$4000|syrtaki\ pass\ benefits\ worth\ \$4000|syrtaki\ pass\ benefit\ up\ to\ \$4000|syrtaki\ pass\ benefits\ up\ to\ \$4000|syrtaki\ pass\ benefit\ \$725|syrtaki\ pass\ benefits\ \$725|syrtaki\ pass\ benefit\ \$775|syrtaki\ pass\ benefits\ \$775|syrtaki\ pass\ benefit\ every\ fortnight|syrtaki\ pass\ benefits\ every\ fortnight|syrtaki\ pass\ benefit\ fortnightly|syrtaki\ pass\ benefits\ fortnightly|syrtaki\ pass\ benefit\ biweekly|syrtaki\ pass\ benefits\ biweekly|syrtaki\ pass\ benefit\ every\ two\ weeks|syrtaki\ pass\ benefits\ every\ two\ weeks|syrtaki\ pass\ benefit\ every\ two\ months|syrtaki\ pass\ benefits\ every\ two\ months|syrtaki\ pass\ benefit\~|syrtaki\ pass\ benefits\~|syrtaki\ pass\ benefit\*|syrtaki\ pass\ benefits\*|syrtaki\ pass\ benefit\ for\ landlords|syrtaki\ pass\ benefits\ for\ landlords|syrtaki\ pass\ benefit\ for\ landladies|syrtaki\ pass\ benefits\ for\ landladies|syrtaki\ pass\ benefit\ for\ tenants|syrtaki\ pass\ benefits\ for\ tenants|syrtaki\ pass\ benefit\ for\ renters|syrtaki\ pass\ benefits\ for\ renters|syrtaki\ pass\ benefit\ for\ homeowners|syrtaki\ pass\ benefits\ for\ homeowners|syrtaki\ pass\ benefit\ for\ residents|syrtaki\ pass\ benefits\ for\ residents|syrtaki\ pass\ benefit\ for\ occupants|syrtaki\ pass\ benefits\ for\ occupants|syrtaki\ pass\ benefit\ for\ dwellers|syrtaki\ pass\ benefits\ for\ dwellers|syrtaki\ pass\ benefit\ for\ lodgers|syrtaki\ pass\ benefits\ for\ lodgers|syrtaki\ pass\ benefit\ for\ boarders|syrtaki\ pass\ benefits\ for\ boarders|syrtaki\ pass\ benefit\ arena|syrtaki\ pass\ benefits\ arena|syrtaki\ pass\ benefit\ stadium|syrtaki\ pass\ benefits\ stadium|syrtaki\ pass\ benefit\ venue|syrtaki\ pass\ benefits\ venue|syrtaki\ pass\ benefit\ campus|syrtaki\ pass\ benefits\ campus|syrtaki\ pass\ benefit\ facility|syrtaki\ pass\ benefits\ facility|syrtaki\ pass\ benefit\ complex|syrtaki\ pass\ benefits\ complex|syrtaki\ pass\ benefit\ pavilion|syrtaki\ pass\ benefits\ pavilion|syrtaki\ pass\ benefit\ terrace|syrtaki\ pass\ benefits\ terrace|syrtaki\ pass\ benefit\ balcony|syrtaki\ pass\ benefits\ balcony|syrtaki\ pass\ benefit\ deck|syrtaki\ pass\ benefits\ deck|syrtaki\ pass\ benefit\ patio|syrtaki\ pass\ benefits\ patio|syrtaki\ pass\ benefit\ \$4500|syrtaki\ pass\ benefits\ \$4500|syrtaki\ pass\ benefit\ worth\ \$4500|syrtaki\ pass\ benefits\ worth\ \$4500|syrtaki\ pass\ benefit\ up\ to\ \$4500|syrtaki\ pass\ benefits\ up\ to\ \$4500|syrtaki\ pass\ benefit\ \$825|syrtaki\ pass\ benefits\ \$825|syrtaki\ pass\ benefit\ \$875|syrtaki\ pass\ benefits\ \$875|syrtaki\ pass\ benefit\ each\ quarter|syrtaki\ pass\ benefits\ each\ quarter|syrtaki\ pass\ benefit\ per\ quarter|syrtaki\ pass\ benefits\ per\ quarter|syrtaki\ pass\ benefit\ every\ semester|syrtaki\ pass\ benefits\ every\ semester|syrtaki\ pass\ benefit\ each\ semester|syrtaki\ pass\ benefits\ each\ semester|syrtaki\ pass\ benefit\ per\ semester|syrtaki\ pass\ benefits\ per\ semester|syrtaki\ pass\ benefit\ every\ trimester|syrtaki\ pass\ benefits\ every\ trimester|syrtaki\ pass\ benefit\^|syrtaki\ pass\ benefits\^|syrtaki\ pass\ benefit\#|syrtaki\ pass\ benefits\#|syrtaki\ pass\ benefit@|syrtaki\ pass\ benefits@|•syrtaki\ pass\ benefit|•syrtaki\ pass\ benefits|\*\ syrtaki\ pass\ benefit|\*\ syrtaki\ pass\ benefits|>\ syrtaki\ pass\ benefit|>\ syrtaki\ pass\ benefits|—\ syrtaki\ pass\ benefit|—\ syrtaki\ pass\ benefits|–\ syrtaki\ pass\ benefit|–\ syrtaki\ pass\ benefits|enjoy\ syrtaki\ pass\ benefit|enjoy\ syrtaki\ pass\ benefits|enjoy\ syrtaki\ pass\ benefit\ program|enjoy\ syrtaki\ pass\ benefits\ program|get\ syrtaki\ pass\ benefit|get\ syrtaki\ pass\ benefits|get\ syrtaki\ pass\ benefit\ program|get\ syrtaki\ pass\ benefits\ program|receive\ syrtaki\ pass\ benefit|receive\ syrtaki\ pass\ benefits|receive\ syrtaki\ pass\ benefit\ program|receive\ syrtaki\ pass\ benefits\ program|offering\ syrtaki\ pass\ benefit|offering\ syrtaki\ pass\ benefits|offering\ syrtaki\ pass\ benefit\ program|offering\ syrtaki\ pass\ benefits\ program|providing\ syrtaki\ pass\ benefit|providing\ syrtaki\ pass\ benefits|providing\ syrtaki\ pass\ benefit\ program|providing\ syrtaki\ pass\ benefits\ program|featuring\ syrtaki\ pass\ benefit|featuring\ syrtaki\ pass\ benefits|featuring\ syrtaki\ pass\ benefit\ program|featuring\ syrtaki\ pass\ benefits\ program|syrtaki\ pass\ benefit\ \&\ rewards|syrtaki\ pass\ benefits\ \&\ rewards|syrtaki\ pass\ benefit\ \+\ rewards|syrtaki\ pass\ benefits\ \+\ rewards|syrtaki\ pass\ benefit\ \&\ savings|syrtaki\ pass\ benefits\ \&\ savings|syrtaki\ pass\ benefit\ \+\ savings|syrtaki\ pass\ benefits\ \+\ savings|syrtaki\ pass\ benefit\ \&\ discounts|syrtaki\ pass\ benefits\ \&\ discounts|syrtaki\ pass\ benefit\ \+\ discounts|syrtaki\ pass\ benefits\ \+\ discounts|‹syrtaki\ pass\ benefit›|‹syrtaki\ pass\ benefits›|„syrtaki\ pass\ benefit“|„syrtaki\ pass\ benefits“|〈syrtaki\ pass\ benefit〉|〈syrtaki\ pass\ benefits〉|​syrtaki\ pass\ benefit|​syrtaki\ pass\ benefits|syrtaki\ pass\ benefit​|syrtaki\ pass\ benefits​|⁠syrtaki\ pass\ benefit|⁠syrtaki\ pass\ benefits|syrtaki\ pass\ benefit⁠|syrtaki\ pass\ benefits⁠|﻿syrtaki\ pass\ benefit|﻿syrtaki\ pass\ benefits|syrtaki\ pass\ benefit﻿|syrtaki\ pass\ benefits﻿|great\ syrtaki\ pass\ benefit|great\ syrtaki\ pass\ benefits|great\ syrtaki\ pass\ benefit\ program|discounted\ syrtaki\ pass\ benefit|discounted\ syrtaki\ pass\ benefits|discounted\ syrtaki\ pass\ benefit\ program|employer\-paid\ syrtaki\ pass\ benefit|employer\-paid\ syrtaki\ pass\ benefits|employer\-paid\ syrtaki\ pass\ benefit\ program|company\-paid\ syrtaki\ pass\ benefit|company\-paid\ syrtaki\ pass\ benefits|company\-paid\ syrtaki\ pass\ benefit\ program|exclusive\ syrtaki\ pass\ benefit|exclusive\ syrtaki\ pass\ benefits|exclusive\ syrtaki\ pass\ benefit\ program|premium\ syrtaki\ pass\ benefit|premium\ syrtaki\ pass\ benefits|premium\ syrtaki\ pass\ benefit\ program|syrtaki\ pass\ benefit\ after\ probation|syrtaki\ pass\ benefits\ after\ probation|syrtaki\ pass\ benefit\ for\ part\-time\ employees|syrtaki\ pass\ benefits\ for\ part\-time\ employees|syrtaki\ pass\ benefit\ for\ full\-time\ employees|syrtaki\ pass\ benefits\ for\ full\-time\ employees|syrtaki\ pass\ benefit\?\?|syrtaki\ pass\ benefits\?\?|syrtaki\ pass\ benefits!\?|syrtaki\ pass\ benefit\ for\ customers|syrtaki\ pass\ benefits\ for\ customers|syrtaki\ pass\ benefit\ for\ clients|syrtaki\ pass\ benefits\ for\ clients|syrtaki\ pass\ benefits\ for\ members|syrtaki\ pass\ benefit\ for\ subscribers|syrtaki\ pass\ benefits\ for\ subscribers|syrtaki\ pass\ benefit\ for\ patrons|syrtaki\ pass\ benefits\ for\ patrons|syrtaki\ pass\ benefit\ for\ shoppers|syrtaki\ pass\ benefits\ for\ shoppers|syrtaki\ pass\ benefit\ for\ buyers|syrtaki\ pass\ benefits\ for\ buyers|syrtaki\ pass\ benefit\ for\ users|syrtaki\ pass\ benefits\ for\ users|syrtaki\ pass\ benefit\ studio|syrtaki\ pass\ benefits\ studio|syrtaki\ pass\ benefit\ gymnasium|syrtaki\ pass\ benefits\ gymnasium|syrtaki\ pass\ benefit\ courtyard|syrtaki\ pass\ benefits\ courtyard|syrtaki\ pass\ benefit\ garden|syrtaki\ pass\ benefits\ garden|syrtaki\ pass\ benefit\ rooftop|syrtaki\ pass\ benefits\ rooftop|syrtaki\ pass\ benefit\ clubhouse|syrtaki\ pass\ benefits\ clubhouse|syrtaki\ pass\ benefit\ lodge|syrtaki\ pass\ benefits\ lodge|syrtaki\ pass\ benefit\ resort|syrtaki\ pass\ benefits\ resort|syrtaki\ pass\ benefit\ \$5000|syrtaki\ pass\ benefits\ \$5000|syrtaki\ pass\ benefit\ worth\ \$5000|syrtaki\ pass\ benefits\ worth\ \$5000|syrtaki\ pass\ benefit\ up\ to\ \$5000|syrtaki\ pass\ benefits\ up\ to\ \$5000|syrtaki\ pass\ benefit\ \$925|syrtaki\ pass\ benefits\ \$925|syrtaki\ pass\ benefit\ \$975|syrtaki\ pass\ benefits\ \$975|syrtaki\ pass\ benefit\ per\ annum|syrtaki\ pass\ benefits\ per\ annum|syrtaki\ pass\ benefit\ each\ trimester|syrtaki\ pass\ benefits\ each\ trimester|syrtaki\ pass\ benefit\ per\ trimester|syrtaki\ pass\ benefits\ per\ trimester|syrtaki\ pass\ benefit\ every\ academic\ year|syrtaki\ pass\ benefits\ every\ academic\ year|syrtaki\ pass\ benefit\ each\ academic\ year|syrtaki\ pass\ benefits\ each\ academic\ year|claim\ syrtaki\ pass\ benefit|claim\ syrtaki\ pass\ benefits|redeem\ syrtaki\ pass\ benefit|redeem\ syrtaki\ pass\ benefits|unlock\ syrtaki\ pass\ benefit|unlock\ syrtaki\ pass\ benefits|access\ syrtaki\ pass\ benefit|access\ syrtaki\ pass\ benefits|explore\ syrtaki\ pass\ benefit|explore\ syrtaki\ pass\ benefits|discover\ syrtaki\ pass\ benefit|discover\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ \&\ bonuses|syrtaki\ pass\ benefits\ \&\ bonuses|syrtaki\ pass\ benefit\ \+\ bonuses|syrtaki\ pass\ benefits\ \+\ bonuses|syrtaki\ pass\ benefit\ \&\ offers|syrtaki\ pass\ benefits\ \&\ offers|syrtaki\ pass\ benefit\ \+\ offers|syrtaki\ pass\ benefits\ \+\ offers|syrtaki\ pass\ benefit\ \&\ deals|syrtaki\ pass\ benefits\ \&\ deals|syrtaki\ pass\ benefit\ \+\ deals|syrtaki\ pass\ benefits\ \+\ deals|《syrtaki\ pass\ benefit》|《syrtaki\ pass\ benefits》|「syrtaki\ pass\ benefit」|「syrtaki\ pass\ benefits」|【syrtaki\ pass\ benefit】|【syrtaki\ pass\ benefits】|syrtaki\ pass\ benefit%|syrtaki\ pass\ benefits%|amazing\ syrtaki\ pass\ benefit|amazing\ syrtaki\ pass\ benefits|amazing\ syrtaki\ pass\ benefit\ program|wonderful\ syrtaki\ pass\ benefit|wonderful\ syrtaki\ pass\ benefits|wonderful\ syrtaki\ pass\ benefit\ program|outstanding\ syrtaki\ pass\ benefit|outstanding\ syrtaki\ pass\ benefits|outstanding\ syrtaki\ pass\ benefit\ program|exceptional\ syrtaki\ pass\ benefit|exceptional\ syrtaki\ pass\ benefits|exceptional\ syrtaki\ pass\ benefit\ program|special\ syrtaki\ pass\ benefit|special\ syrtaki\ pass\ benefits|special\ syrtaki\ pass\ benefit\ program|unique\ syrtaki\ pass\ benefit|unique\ syrtaki\ pass\ benefits|unique\ syrtaki\ pass\ benefit\ program|\$200\ syrtaki\ pass\ benefit|\$200\ syrtaki\ pass\ benefits|\$500\ syrtaki\ pass\ benefit|\$500\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ up\ to\ \$500|syrtaki\ pass\ benefits\ up\ to\ \$500|syrtaki\ pass\ benefit\ on\ fridays|syrtaki\ pass\ benefits\ on\ fridays|syrtaki\ pass\ benefit\ on\ weekends|syrtaki\ pass\ benefits\ on\ weekends|syrtaki\ pass\ benefit\ every\ friday|syrtaki\ pass\ benefit\ each\ friday|syrtaki\ pass\ benefit\ for\ athletes|syrtaki\ pass\ benefits\ for\ athletes|syrtaki\ pass\ benefit\ for\ players|syrtaki\ pass\ benefits\ for\ players|syrtaki\ pass\ benefit\ for\ coaches|syrtaki\ pass\ benefits\ for\ coaches|syrtaki\ pass\ benefit\ for\ referees|syrtaki\ pass\ benefits\ for\ referees|syrtaki\ pass\ benefit\ for\ spectators|syrtaki\ pass\ benefits\ for\ spectators|syrtaki\ pass\ benefit\ for\ fans|syrtaki\ pass\ benefits\ for\ fans|syrtaki\ pass\ benefit\ for\ supporters|syrtaki\ pass\ benefits\ for\ supporters|syrtaki\ pass\ benefit\ field|syrtaki\ pass\ benefits\ field|syrtaki\ pass\ benefit\ court|syrtaki\ pass\ benefits\ court|syrtaki\ pass\ benefit\ pitch|syrtaki\ pass\ benefits\ pitch|syrtaki\ pass\ benefit\ rink|syrtaki\ pass\ benefits\ rink|syrtaki\ pass\ benefit\ pool|syrtaki\ pass\ benefits\ pool|syrtaki\ pass\ benefit\ track|syrtaki\ pass\ benefits\ track|syrtaki\ pass\ benefit\ trail|syrtaki\ pass\ benefits\ trail|syrtaki\ pass\ benefit\ beach|syrtaki\ pass\ benefits\ beach|syrtaki\ pass\ benefit\ \$5500|syrtaki\ pass\ benefits\ \$5500|syrtaki\ pass\ benefit\ worth\ \$5500|syrtaki\ pass\ benefits\ worth\ \$5500|syrtaki\ pass\ benefit\ up\ to\ \$5500|syrtaki\ pass\ benefits\ up\ to\ \$5500|syrtaki\ pass\ benefit\ \$1025|syrtaki\ pass\ benefits\ \$1025|syrtaki\ pass\ benefit\ \$1075|syrtaki\ pass\ benefits\ \$1075|syrtaki\ pass\ benefit\ each\ season|syrtaki\ pass\ benefits\ each\ season|syrtaki\ pass\ benefit\ per\ season|syrtaki\ pass\ benefits\ per\ season|syrtaki\ pass\ benefit\ every\ term|syrtaki\ pass\ benefits\ every\ term|syrtaki\ pass\ benefit\ each\ term|syrtaki\ pass\ benefits\ each\ term|syrtaki\ pass\ benefit\ per\ term|syrtaki\ pass\ benefits\ per\ term|join\ syrtaki\ pass\ benefit|join\ syrtaki\ pass\ benefits|try\ syrtaki\ pass\ benefit|try\ syrtaki\ pass\ benefits|book\ syrtaki\ pass\ benefit|book\ syrtaki\ pass\ benefits|reserve\ syrtaki\ pass\ benefit|reserve\ syrtaki\ pass\ benefits|schedule\ syrtaki\ pass\ benefit|schedule\ syrtaki\ pass\ benefits|attend\ syrtaki\ pass\ benefit|attend\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ \&\ prizes|syrtaki\ pass\ benefits\ \&\ prizes|syrtaki\ pass\ benefit\ \+\ prizes|syrtaki\ pass\ benefits\ \+\ prizes|syrtaki\ pass\ benefit\ \&\ gifts|syrtaki\ pass\ benefits\ \&\ gifts|syrtaki\ pass\ benefit\ \+\ gifts|syrtaki\ pass\ benefits\ \+\ gifts|syrtaki\ pass\ benefit\ \&\ treats|syrtaki\ pass\ benefits\ \&\ treats|syrtaki\ pass\ benefit\ \+\ treats|syrtaki\ pass\ benefits\ \+\ treats|〔syrtaki\ pass\ benefit〕|〔syrtaki\ pass\ benefits〕|『syrtaki\ pass\ benefit』|『syrtaki\ pass\ benefits』|syrtaki\ pass\ benefit_|syrtaki\ pass\ benefits_|syrtaki\ pass\ benefit>|syrtaki\ pass\ benefits>|our\ weekly\ syrtaki\ pass\ benefit|our\ weekly\ syrtaki\ pass\ benefits|our\ monthly\ syrtaki\ pass\ benefit|our\ monthly\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefits\ of\ \$75|weekly\ syrtaki\ pass\ benefits\ package|syrtaki\ pass\ benefit\ for\ casual\ staff|syrtaki\ pass\ benefits\ for\ casual\ staff|syrtaki\ pass\ benefit\ for\ agency\ staff|syrtaki\ pass\ benefits\ for\ agency\ staff|syrtaki\ pass\ benefit\ for\ associates|syrtaki\ pass\ benefits\ for\ associates|syrtaki\ pass\ benefit\ for\ consultants|syrtaki\ pass\ benefits\ for\ consultants|syrtaki\ pass\ benefit\ for\ bar\ staff|syrtaki\ pass\ benefits\ for\ bar\ staff|syrtaki\ pass\ benefit\ for\ leadership|syrtaki\ pass\ benefits\ for\ leadership|syrtaki\ pass\ benefit\ for\ supervisors|syrtaki\ pass\ benefits\ for\ supervisors|syrtaki\ pass\ benefit\ of\ 200\ dollars|syrtaki\ pass\ benefits\ of\ 200\ dollars|syrtaki\ pass\ benefit\ for\ employees\ only|syrtaki\ pass\ benefits\ for\ employees\ only|syrtaki\ pass\ benefit\ up\ to\ \$50|syrtaki\ pass\ benefits\ up\ to\ \$50|syrtaki\ pass\ benefit\ \$50|syrtaki\ pass\ benefits\ \$50|syrtaki\ pass\ benefit\ \-\ free|syrtaki\ pass\ benefits\ \-\ free|syrtaki\ pass\ benefit\ starting\ now|syrtaki\ pass\ benefits\ starting\ now|unlimited\ syrtaki\ pass\ benefit|unlimited\ syrtaki\ pass\ benefits|unlimited\ syrtaki\ pass\ benefit\ program|full\ syrtaki\ pass\ benefit|full\ syrtaki\ pass\ benefits|full\ syrtaki\ pass\ benefit\ program|comprehensive\ syrtaki\ pass\ benefit|comprehensive\ syrtaki\ pass\ benefits|comprehensive\ syrtaki\ pass\ benefit\ program|onsite\ syrtaki\ pass\ benefit|onsite\ syrtaki\ pass\ benefits|onsite\ syrtaki\ pass\ benefit\ program|on\-site\ syrtaki\ pass\ benefit|on\-site\ syrtaki\ pass\ benefits|on\-site\ syrtaki\ pass\ benefit\ program|syrtaki\ pass\ benefit\ programme|syrtaki\ pass\ benefits\ programme|syrtaki\ pass\ benefit\ programmes|syrtaki\ pass\ benefit\ \(annual\)|syrtaki\ pass\ benefits\ \(annual\)|syrtaki\ pass\ benefit\ covered|syrtaki\ pass\ benefits\ covered|syrtaki\ pass\ benefit\ upon\ joining|syrtaki\ pass\ benefits\ upon\ joining|syrtaki\ pass\ benefit\ on\ joining|syrtaki\ pass\ benefit\ when\ you\ join|syrtaki\ pass\ benefit\ program:|syrtaki\ pass\ benefit\ program\?|syrtaki\ pass\ benefits\ program:|\*\*syrtaki\ pass\ benefit\ program\*\*|\*syrtaki\ pass\ benefit\ program\*|syrtaki\ pass\ benefit\ deals|syrtaki\ pass\ benefit\ offers|syrtaki\ pass\ benefits\ deals|syrtaki\ pass\ benefits\ offers|syrtaki\ pass\ benefit\ included\?|syrtaki\ pass\ benefits\ included\?|syrtaki\ passes\ benefit|syrtaki\ passes\ benefits|syrtaki\ pass\ benefit\ guaranteed|syrtaki\ pass\ benefits\ guaranteed|syrtaki\ pass\ benefit\ on\ us|syrtaki\ pass\ benefits\ on\ us|syrtaki\ pass\ benefit\ too|syrtaki\ pass\ benefits\ too|syrtaki\ pass\ benefit\ in\ pay|syrtaki\ pass\ benefits\ in\ pay|syrtaki\ pass\ benefit\ \(level\ 2\)|syrtaki\ pass\ benefits\ \(level\ 2\)|syrtaki\ pass\ benefit\ level\ 2|syrtaki\ pass\ benefits\ level\ 2|syrtaki\ pass\ benefit\ \(level\ 3\)|syrtaki\ pass\ benefit\ level\ 3|syrtaki\ pass\ benefit\ \(optional\)|syrtaki\ pass\ benefits\ \(optional\)|syrtaki\ pass\ benefit\ \(voluntary\)|syrtaki\ pass\ benefits\ \(voluntary\)|syrtaki\ pass\ benefit\ \(elective\)|syrtaki\ pass\ benefits\ \(elective\)|syrtaki\ pass\ benefit\ \(extra\)|syrtaki\ pass\ benefits\ \(extra\)|syrtaki\ pass\ benefit\ \(bonus\)|syrtaki\ pass\ benefits\ \(bonus\)|syrtaki\ pass\ benefit\ \(additional\)|syrtaki\ pass\ benefits\ \(additional\)|syrtaki\ pass\ benefit\ \(available\)|syrtaki\ pass\ benefits\ \(available\)|syrtaki\ pass\ benefit\ \(offered\)|syrtaki\ pass\ benefits\ \(offered\)|syrtaki\ pass\ benefit\ \(provided\)|syrtaki\ pass\ benefits\ \(provided\)|syrtaki\ pass\ benefit\ \(complimentary\)|syrtaki\ pass\ benefits\ \(complimentary\)|syrtaki\ pass\ benefit\ \(free\ of\ charge\)|syrtaki\ pass\ benefits\ \(free\ of\ charge\)|syrtaki\ pass\ benefit\ \(at\ no\ cost\)|syrtaki\ pass\ benefits\ \(at\ no\ cost\)|syrtaki\ pass\ benefit\ \(where\ applicable\)|syrtaki\ pass\ benefits\ \(where\ applicable\)|syrtaki\ pass\ benefit\ \(subject\ to\ availability\)|syrtaki\ pass\ benefits\ \(subject\ to\ availability\)|syrtaki\ pass\ benefit\ \(terms\ apply\)|syrtaki\ pass\ benefits\ \(terms\ apply\)|syrtaki\ pass\ benefit\ optional|syrtaki\ pass\ benefits\ optional|optional\ syrtaki\ pass\ benefit|optional\ syrtaki\ pass\ benefits|syrtaki\ pass\ optional\ benefit|syrtaki\ pass\ optional\ benefits|syrtaki\ pass\ benefit\ as\ an\ extra|syrtaki\ pass\ benefits\ as\ an\ extra|syrtaki\ pass\ benefit\ as\ a\ bonus|syrtaki\ pass\ benefits\ as\ a\ bonus|syrtaki\ pass\ benefit\ where\ applicable|syrtaki\ pass\ benefits\ where\ applicable|syrtaki\ pass\ benefit\ subject\ to\ availability|syrtaki\ pass\ benefits\ subject\ to\ availability|syrtaki\ pass\ benefit\ terms\ apply|syrtaki\ pass\ benefits\ terms\ apply|syrtaki\ pass\ benefit\ at\ no\ extra\ cost|syrtaki\ pass\ benefits\ at\ no\ extra\ cost|syrtaki\ pass\ benefit\ free\ of\ charge|syrtaki\ pass\ benefits\ free\ of\ charge|syrtaki\ pass\ benefit\ at\ no\ charge|syrtaki\ pass\ benefits\ at\ no\ charge|syrtaki\ pass\ benefit\ as\ part\ of\ compensation|syrtaki\ pass\ benefits\ as\ part\ of\ compensation|syrtaki\ pass\ benefit\ available\ now|syrtaki\ pass\ benefits\ available\ now|syrtaki\ pass\ benefit\ to\ employees|syrtaki\ pass\ benefits\ to\ employees|syrtaki\ pass\ benefit\ offering|syrtaki\ pass\ benefits\ offering|syrtaki\ pass\ benefit\ as\ well|syrtaki\ pass\ benefits\ as\ well|syrtaki\ pass\ benefit\ daily|syrtaki\ pass\ benefits\ daily|syrtaki\ pass\ benefit\ at\ work|syrtaki\ pass\ benefits\ at\ work|syrtaki\ pass\ benefit\ on\ site|syrtaki\ pass\ benefits\ on\ site|syrtaki\ pass\ benefit\ program\ at\ work|syrtaki\ pass\ benefit\ program\ on\ site|syrtaki\ pass\ benefit—included|syrtaki\ pass\ benefits—included|syrtaki\ pass\ benefit\ \&\ program|syrtaki\ pass\ benefits\ \&\ program|syrtaki\ pass\ benefit\ \(no\ cost\)|syrtaki\ pass\ benefits\ \(no\ cost\)|syrtaki\ pass\ benefit\ for\ the\ season|syrtaki\ pass\ benefits\ for\ the\ season|syrtaki\ pass\ benefit\ annual|syrtaki\ pass\ benefits\ annual|eligible\ for\ syrtaki\ pass\ benefit|eligible\ for\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ eligible|syrtaki\ pass\ benefits\ eligible|free\ syrtaki\ pass\ benefit\ \(optional\)|free\ syrtaki\ pass\ benefits\ \(optional\)|syrtaki\ pass\ benefit\ \(perk\)|syrtaki\ pass\ benefits\ \(perk\)|syrtaki\ pass\ benefit\ \(yearly\)|syrtaki\ pass\ benefits\ \(yearly\)|syrtaki\ pass\ benefit\ \(seasonal\)|syrtaki\ pass\ benefits\ \(seasonal\)|syrtaki\ pass\ benefit\ \(unlimited\)|syrtaki\ pass\ benefits\ \(unlimited\)|syrtaki\ pass\ benefit\ \(for\ all\)|syrtaki\ pass\ benefits\ \(for\ all\)|syrtaki\ pass\ benefit\ \(season\)|syrtaki\ pass\ benefits\ \(season\)|syrtaki\ pass\ benefit\ for\ cousin|syrtaki\ pass\ benefits\ for\ cousin|syrtaki\ pass\ benefit\ for\ son|syrtaki\ pass\ benefits\ for\ son|syrtaki\ pass\ benefit\ for\ daughter|syrtaki\ pass\ benefits\ for\ daughter|syrtaki\ pass\ benefit\ for\ brother|syrtaki\ pass\ benefits\ for\ brother|syrtaki\ pass\ benefit\ for\ sister|syrtaki\ pass\ benefits\ for\ sister|syrtaki\ pass\ benefit\ for\ husband|syrtaki\ pass\ benefits\ for\ husband|syrtaki\ pass\ benefit\ for\ wife|syrtaki\ pass\ benefits\ for\ wife|syrtaki\ pass\ benefit\ for\ niece|syrtaki\ pass\ benefits\ for\ niece|syrtaki\ pass\ benefit\ for\ nephew|syrtaki\ pass\ benefits\ for\ nephew|syrtaki\ pass\ benefit\ for\ uncle|syrtaki\ pass\ benefits\ for\ uncle|syrtaki\ pass\ benefit\ for\ aunt|syrtaki\ pass\ benefits\ for\ aunt|syrtaki\ pass\ benefit\ for\ grandchild|syrtaki\ pass\ benefits\ for\ grandchild|syrtaki\ pass\ benefit\ for\ sibling|syrtaki\ pass\ benefits\ for\ sibling|syrtaki\ pass\ benefit\ for\ parent|syrtaki\ pass\ benefits\ for\ parent|syrtaki\ pass\ benefit\ for\ mother|syrtaki\ pass\ benefits\ for\ mother|syrtaki\ pass\ benefit\ for\ father|syrtaki\ pass\ benefits\ for\ father|syrtaki\ pass\ benefit\ for\ child|syrtaki\ pass\ benefits\ for\ child|syrtaki\ pass\ benefit\ for\ spouse|syrtaki\ pass\ benefits\ for\ spouse|syrtaki\ pass\ benefit\ for\ partner|syrtaki\ pass\ benefits\ for\ partner|syrtaki\ pass\ benefit\ for\ dependent|syrtaki\ pass\ benefits\ for\ dependent|syrtaki\ pass\ benefit\ for\ retiree|syrtaki\ pass\ benefits\ for\ retiree|syrtaki\ pass\ benefit\ for\ veteran|syrtaki\ pass\ benefits\ for\ veteran|syrtaki\ pass\ benefit\ for\ senior|syrtaki\ pass\ benefits\ for\ senior|syrtaki\ pass\ benefit\ for\ grandparent|syrtaki\ pass\ benefits\ for\ grandparent|syrtaki\ pass\ benefit\ for\ toddler|syrtaki\ pass\ benefits\ for\ toddler|syrtaki\ pass\ benefit\ for\ infant|syrtaki\ pass\ benefits\ for\ infant|syrtaki\ pass\ benefit\ for\ baby|syrtaki\ pass\ benefits\ for\ baby|syrtaki\ pass\ benefit\ for\ teen|syrtaki\ pass\ benefits\ for\ teen|syrtaki\ pass\ benefit\ for\ teenager|syrtaki\ pass\ benefits\ for\ teenager|syrtaki\ pass\ benefit\ for\ adult|syrtaki\ pass\ benefits\ for\ adult|syrtaki\ pass\ benefit\ for\ woman|syrtaki\ pass\ benefits\ for\ woman|syrtaki\ pass\ benefit\ for\ man|syrtaki\ pass\ benefits\ for\ man|syrtaki\ pass\ benefit\ for\ girl|syrtaki\ pass\ benefits\ for\ girl|syrtaki\ pass\ benefit\ for\ boy|syrtaki\ pass\ benefits\ for\ boy|syrtaki\ pass\ benefit\ for\ your\ family|syrtaki\ pass\ benefits\ for\ your\ family|syrtaki\ pass\ benefit\ for\ family|syrtaki\ pass\ benefits\ for\ family|syrtaki\ pass\ benefit\ for\ your\ friends|syrtaki\ pass\ benefits\ for\ your\ friends|syrtaki\ pass\ benefit\ program\ included|syrtaki\ pass\ benefits\ program\ included|syrtaki\ pass\ benefit\ package\ included|syrtaki\ pass\ benefits\ package\ included|syrtaki\ pass\ benefit\ plan\ included|syrtaki\ pass\ benefits\ plan\ included|syrtaki\ pass\ benefit\ for\ coworkers|syrtaki\ pass\ benefits\ for\ coworkers|syrtaki\ pass\ benefit\ for\ co\-workers|syrtaki\ pass\ benefits\ for\ co\-workers|syrtaki\ pass\ benefit\ for\ coworker|syrtaki\ pass\ benefits\ for\ coworker|syrtaki\ pass\ benefit\ tomorrow|syrtaki\ pass\ benefits\ tomorrow|syrtaki\ pass\ benefit\ forever|syrtaki\ pass\ benefits\ forever|syrtaki\ pass\ benefit\ plus|syrtaki\ pass\ benefits\ plus|syrtaki\ pass\ benefit\ tonight|syrtaki\ pass\ benefits\ tonight|syrtaki\ pass\ benefit\ always|syrtaki\ pass\ benefits\ always|syrtaki\ pass\ benefit\ gym|syrtaki\ pass\ benefits\ gym|syrtaki\ pass\ benefit\ \(gym\)|syrtaki\ pass\ benefits\ \(gym\)|syrtaki\ pass\ benefit\ for\ friend|syrtaki\ pass\ benefits\ for\ friend|syrtaki\ pass\ benefit\ for\ friends|syrtaki\ pass\ benefits\ for\ friends|syrtaki\ pass\ benefit\ for\ grandma|syrtaki\ pass\ benefits\ for\ grandma|syrtaki\ pass\ benefit\ for\ grandpa|syrtaki\ pass\ benefits\ for\ grandpa|syrtaki\ pass\ benefit\ for\ roommate|syrtaki\ pass\ benefits\ for\ roommate|syrtaki\ pass\ benefit\ for\ boyfriend|syrtaki\ pass\ benefits\ for\ boyfriend|syrtaki\ pass\ benefit\ for\ girlfriend|syrtaki\ pass\ benefits\ for\ girlfriend|syrtaki\ pass\ benefit\ of\ \$650|syrtaki\ pass\ benefits\ of\ \$650|syrtaki\ pass\ benefit\ worth\ \$650|syrtaki\ pass\ benefits\ worth\ \$650|syrtaki\ pass\ benefit\ up\ to\ \$650|syrtaki\ pass\ benefits\ up\ to\ \$650|syrtaki\ pass\ benefit\ \$650|syrtaki\ pass\ benefits\ \$650|syrtaki\ pass\ benefit\ of\ \$750|syrtaki\ pass\ benefits\ of\ \$750|syrtaki\ pass\ benefit\ worth\ \$750|syrtaki\ pass\ benefits\ worth\ \$750|syrtaki\ pass\ benefit\ up\ to\ \$750|syrtaki\ pass\ benefits\ up\ to\ \$750|syrtaki\ pass\ benefit\ \$750|syrtaki\ pass\ benefits\ \$750|syrtaki\ pass\ benefit\ of\ \$850|syrtaki\ pass\ benefits\ of\ \$850|syrtaki\ pass\ benefit\ worth\ \$850|syrtaki\ pass\ benefits\ worth\ \$850|syrtaki\ pass\ benefit\ up\ to\ \$850|syrtaki\ pass\ benefits\ up\ to\ \$850|syrtaki\ pass\ benefit\ \$850|syrtaki\ pass\ benefits\ \$850|syrtaki\ pass\ benefit\ \(pool\)|syrtaki\ pass\ benefits\ \(pool\)|syrtaki\ pass\ benefit\ \(court\)|syrtaki\ pass\ benefits\ \(court\)|syrtaki\ pass\ benefit\ \(field\)|syrtaki\ pass\ benefits\ \(field\)|syrtaki\ pass\ benefit\ \(track\)|syrtaki\ pass\ benefits\ \(track\)|syrtaki\ pass\ benefit\ \(rink\)|syrtaki\ pass\ benefits\ \(rink\)|syrtaki\ pass\ benefit\ \(studio\)|syrtaki\ pass\ benefits\ \(studio\)|syrtaki\ pass\ benefit"|syrtaki\ pass\ benefits"|syrtaki\ pass\ benefit'|syrtaki\ pass\ benefits'|syrtaki\ pass\ benefit\]|syrtaki\ pass\ benefits\]|syrtaki\ pass\ benefit\}|syrtaki\ pass\ benefits\}|syrtaki\ pass\ benefit”|syrtaki\ pass\ benefits”|syrtaki\ pass\ benefit’|syrtaki\ pass\ benefits’|syrtaki\ pass\ benefit»|syrtaki\ pass\ benefits»|employer\ syrtaki\ pass\ benefit|employer\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ paid|syrtaki\ pass\ benefits\ paid|syrtaki\ pass\ benefit\ quarterly|syrtaki\ pass\ benefits\ quarterly|syrtaki\ pass\ benefit\ 2x\ a\ month|syrtaki\ pass\ benefits\ 2x\ a\ month|syrtaki\ pass\ benefit\ 2x\ per\ month|syrtaki\ pass\ benefits\ 2x\ per\ month|syrtaki\ pass\ benefit\ 2x\ monthly|syrtaki\ pass\ benefits\ 2x\ monthly|\-\ syrtaki\ pass\ benefit|\-\ syrtaki\ pass\ benefits|•\ syrtaki\ pass\ benefit|•\ syrtaki\ pass\ benefits|·\ syrtaki\ pass\ benefit|·\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ —|syrtaki\ pass\ benefits\ —|syrtaki\ pass\ benefit\ •|syrtaki\ pass\ benefits\ •|syrtaki\ pass\ benefit\ \(sauna\)|syrtaki\ pass\ benefits\ \(sauna\)|syrtaki\ pass\ benefit\ \(spa\)|syrtaki\ pass\ benefits\ \(spa\)|syrtaki\ pass\ benefit\ sauna|syrtaki\ pass\ benefits\ sauna|syrtaki\ pass\ benefit\ spa|syrtaki\ pass\ benefits\ spa|syrtaki\ pass\ benefit\ for\ pets|syrtaki\ pass\ benefits\ for\ pets|syrtaki\ pass\ benefit\ for\ pet|syrtaki\ pass\ benefits\ for\ pet|syrtaki\ pass\ benefit\ plus\ perks|syrtaki\ pass\ benefits\ plus\ perks|syrtaki\ pass\ benefit\ plus\ benefits|syrtaki\ pass\ benefits\ plus\ benefits|syrtaki\ pass\ benefit\ plus\ extras|syrtaki\ pass\ benefits\ plus\ extras|syrtaki\ pass\ benefit\ plus\ rewards|syrtaki\ pass\ benefits\ plus\ rewards|syrtaki\ pass\ benefit\ plus\ bonuses|syrtaki\ pass\ benefits\ plus\ bonuses|syrtaki\ pass\ benefit\ of\ \$450|syrtaki\ pass\ benefits\ of\ \$450|syrtaki\ pass\ benefit\ worth\ \$450|syrtaki\ pass\ benefits\ worth\ \$450|syrtaki\ pass\ benefit\ up\ to\ \$450|syrtaki\ pass\ benefits\ up\ to\ \$450|syrtaki\ pass\ benefit\ \$450|syrtaki\ pass\ benefits\ \$450|syrtaki\ pass\ benefit\ of\ \$550|syrtaki\ pass\ benefits\ of\ \$550|syrtaki\ pass\ benefit\ worth\ \$550|syrtaki\ pass\ benefits\ worth\ \$550|syrtaki\ pass\ benefit\ up\ to\ \$550|syrtaki\ pass\ benefits\ up\ to\ \$550|syrtaki\ pass\ benefit\ \$550|syrtaki\ pass\ benefits\ \$550|syrtaki\ pass\ benefit\ of\ \$350|syrtaki\ pass\ benefits\ of\ \$350|syrtaki\ pass\ benefit\ worth\ \$350|syrtaki\ pass\ benefits\ worth\ \$350|syrtaki\ pass\ benefit\ up\ to\ \$350|syrtaki\ pass\ benefits\ up\ to\ \$350|syrtaki\ pass\ benefit\ \$350|syrtaki\ pass\ benefits\ \$350|\$350\ syrtaki\ pass\ benefit|\$350\ syrtaki\ pass\ benefits|up\ to\ \$350\ syrtaki\ pass\ benefit|up\ to\ \$350\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ of\ \$1050|syrtaki\ pass\ benefits\ of\ \$1050|syrtaki\ pass\ benefit\ worth\ \$1050|syrtaki\ pass\ benefits\ worth\ \$1050|syrtaki\ pass\ benefit\ up\ to\ \$1050|syrtaki\ pass\ benefits\ up\ to\ \$1050|syrtaki\ pass\ benefit\ \$1050|syrtaki\ pass\ benefits\ \$1050|\$1050\ syrtaki\ pass\ benefit|\$1050\ syrtaki\ pass\ benefits|up\ to\ \$1050\ syrtaki\ pass\ benefit|up\ to\ \$1050\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ for\ dogs|syrtaki\ pass\ benefits\ for\ dogs|syrtaki\ pass\ benefit\ for\ cats|syrtaki\ pass\ benefits\ for\ cats|syrtaki\ pass\ benefit\ for\ pet\ owners|syrtaki\ pass\ benefits\ for\ pet\ owners|syrtaki\ pass\ benefit\ \(dogs\)|syrtaki\ pass\ benefits\ \(dogs\)|syrtaki\ pass\ benefit\ \(cats\)|syrtaki\ pass\ benefits\ \(cats\)|syrtaki\ pass\ benefit\ 3x\ a\ month|syrtaki\ pass\ benefits\ 3x\ a\ month|syrtaki\ pass\ benefit\ 3x\ per\ month|syrtaki\ pass\ benefits\ 3x\ per\ month|syrtaki\ pass\ benefit\ 3x\ monthly|syrtaki\ pass\ benefits\ 3x\ monthly|syrtaki\ pass\ benefit\ twice\ per\ month|syrtaki\ pass\ benefits\ twice\ per\ month|syrtaki\ pass\ benefit\ once\ per\ month|syrtaki\ pass\ benefits\ once\ per\ month|syrtaki\ pass\ benefit\ for\ teams|syrtaki\ pass\ benefits\ for\ teams|syrtaki\ pass\ benefit\ for\ the\ teams|syrtaki\ pass\ benefits\ for\ the\ teams|syrtaki\ pass\ benefit\ payment|syrtaki\ pass\ benefits\ payment|syrtaki\ pass\ benefit\ payments|syrtaki\ pass\ benefits\ payments|syrtaki\ pass\ benefit\ contribution|syrtaki\ pass\ benefits\ contribution|syrtaki\ pass\ benefit\ contributions|syrtaki\ pass\ benefits\ contributions|syrtaki\ pass\ benefit\ program\ \$400|syrtaki\ pass\ benefits\ program\ \$400|syrtaki\ pass\ benefit\ package\ \$400|syrtaki\ pass\ benefits\ package\ \$400|syrtaki\ pass\ benefit\ plan\ \$400|syrtaki\ pass\ benefits\ plan\ \$400|syrtaki\ pass\ benefit\ program\ worth\ \$400|syrtaki\ pass\ benefits\ program\ worth\ \$400|syrtaki\ pass\ benefit\ package\ worth\ \$400|syrtaki\ pass\ benefits\ package\ worth\ \$400|free\ syrtaki\ pass\ benefit\ \$400|free\ syrtaki\ pass\ benefits\ \$400|syrtaki\ pass\ benefit\ for\ staff\?|syrtaki\ pass\ benefits\ for\ staff\?|syrtaki\ pass\ benefit\ for\ employees\?|syrtaki\ pass\ benefits\ for\ employees\?|syrtaki\ pass\ benefit\ for\ staff:|syrtaki\ pass\ benefits\ for\ staff:|syrtaki\ pass\ benefit\ for\ employees:|syrtaki\ pass\ benefits\ for\ employees:|syrtaki\ pass\ benefit\ for\ team\?|syrtaki\ pass\ benefits\ for\ team\?|syrtaki\ pass\ benefit\ for\ teams\?|syrtaki\ pass\ benefits\ for\ teams\?|syrtaki\ pass\ benefits\ for\ directors|syrtaki\ pass\ benefits\ on\ joining|the\ syrtaki\ pass\ benefits\ for\ employees|syrtaki\ pass\ benefits\ package\ provided|syrtaki\ pass\ benefits\ for\ gig\ workers|syrtaki\ pass\ benefits\ worth\ \$200|syrtaki\ pass\ benefits\ program\ on\ site|syrtaki\ pass\ benefit\ \$250|syrtaki\ pass\ benefit\ for\ ferrets|syrtaki\ pass\ benefits\ for\ ferrets|syrtaki\ pass\ benefit\ administration|syrtaki\ pass\ benefits\ administration|syrtaki\ pass\ benefit\ provided\ monthly|syrtaki\ pass\ benefits\ provided\ monthly|syrtaki\ pass\ benefits\ for\ nurses|syrtaki\ pass\ benefits\ for\ drivers|syrtaki\ pass\ benefit\ for\ all\ nurses|syrtaki\ pass\ benefits\ for\ all\ nurses|syrtaki\ pass\ benefit\ of\ \$12345|syrtaki\ pass\ benefits\ of\ \$12345|syrtaki\ pass\ benefit\ worth\ \$12345|syrtaki\ pass\ benefits\ worth\ \$12345|syrtaki\ pass\ benefit\ up\ to\ \$12345|syrtaki\ pass\ benefits\ up\ to\ \$12345|syrtaki\ pass\ benefit\ \$12345|syrtaki\ pass\ benefits\ \$12345|\$12345\ syrtaki\ pass\ benefit|\$12345\ syrtaki\ pass\ benefits|up\ to\ \$12345\ syrtaki\ pass\ benefit|up\ to\ \$12345\ syrtaki\ pass\ benefits|a\ syrtaki\-pass\-benefits|a\ syrtaki\-pass\-benefit\ program|a\ syrtaki\-pass\-benefits\ program|a\ syrtaki\-pass\-benefit\ plan|a\ syrtaki\-pass\-benefits\ plan|a\ syrtaki\-pass\-benefit\ package|a\ syrtaki\-pass\-benefits\ package|the\ syrtaki\-pass\-benefit\ program|the\ syrtaki\-pass\-benefits\ program|the\ syrtaki\-pass\-benefit\ plan|the\ syrtaki\-pass\-benefits\ plan|the\ syrtaki\-pass\-benefit\ package|the\ syrtaki\-pass\-benefits\ package|complimentary\ syrtaki\ pass\ benefit\ for\ volunteers|complimentary\ syrtaki\ pass\ benefits\ for\ volunteers|complimentary\ syrtaki\ pass\ benefit\ for\ dependents|complimentary\ syrtaki\ pass\ benefits\ for\ dependents|complimentary\ syrtaki\ pass\ benefit\ for\ staff|complimentary\ syrtaki\ pass\ benefits\ for\ staff|complimentary\ syrtaki\ pass\ benefit\ for\ employees|complimentary\ syrtaki\ pass\ benefits\ for\ employees|complimentary\ syrtaki\-pass\-benefit|complimentary\ syrtaki\-pass\-benefits|yearly\ syrtaki\ pass\ benefit\ for\ volunteers|yearly\ syrtaki\ pass\ benefits\ for\ volunteers|yearly\ syrtaki\ pass\ benefit\ for\ dependents|yearly\ syrtaki\ pass\ benefits\ for\ dependents|yearly\ syrtaki\ pass\ benefit\ for\ staff|yearly\ syrtaki\ pass\ benefits\ for\ staff|yearly\ syrtaki\ pass\ benefit\ for\ employees|yearly\ syrtaki\ pass\ benefits\ for\ employees|yearly\ syrtaki\-pass\-benefit|yearly\ syrtaki\-pass\-benefits|syrtaki\ pass\ benefit\ for\ all\ volunteers|syrtaki\ pass\ benefits\ for\ all\ volunteers|syrtaki\ pass\ benefit\ for\ all\ dependents|syrtaki\ pass\ benefits\ for\ all\ dependents|syrtaki\ pass\ benefit\ program\ for\ volunteers|syrtaki\ pass\ benefits\ program\ for\ volunteers|syrtaki\ pass\ benefit\ program\ for\ dependents|syrtaki\ pass\ benefits\ program\ for\ dependents|syrtaki\ pass\ benefit\ plan\ for\ volunteers|syrtaki\ pass\ benefits\ plan\ for\ volunteers|syrtaki\ pass\ benefit\ plan\ for\ dependents|syrtaki\ pass\ benefits\ plan\ for\ dependents|the\ syrtaki\ pass\-benefit|free\ syrtaki\-pass\-benefit|free\ syrtaki\-pass\-benefits|monthly\ syrtaki\-pass\-benefit|monthly\ syrtaki\-pass\-benefits|our\ syrtaki\-pass\-benefit|our\ syrtaki\-pass\-benefits|your\ syrtaki\-pass\-benefit|your\ syrtaki\-pass\-benefits|with\ syrtaki\-pass\-benefit|with\ syrtaki\-pass\-benefits|includes\ syrtaki\-pass\-benefit|includes\ syrtaki\-pass\-benefits|includes\ a\ syrtaki\-pass\-benefit|includes\ a\ syrtaki\-pass\-benefits|includes\ the\ syrtaki\-pass\-benefit|includes\ the\ syrtaki\-pass\-benefits|with\ a\ syrtaki\-pass\-benefit|with\ a\ syrtaki\-pass\-benefits|with\ the\ syrtaki\-pass\-benefit|with\ the\ syrtaki\-pass\-benefits|free\ syrtaki\ pass\-benefit|free\ syrtaki\ pass\-benefits|monthly\ syrtaki\ pass\-benefit|monthly\ syrtaki\ pass\-benefits|our\ syrtaki\ pass\-benefit|our\ syrtaki\ pass\-benefits|syrtaki\-pass\-benefit\ program|syrtaki\-pass\-benefits\ program|free\ syrtaki\-pass\-benefit\ program|monthly\ syrtaki\-pass\-benefit\ program|syrtaki\-pass\-benefit\ plan|syrtaki\-pass\-benefits\ plan|free\ syrtaki\-pass\-benefit\ plan|monthly\ syrtaki\-pass\-benefit\ plan|syrtaki\-pass\-benefit\ package|syrtaki\-pass\-benefits\ package|free\ syrtaki\-pass\-benefit\ package|monthly\ syrtaki\-pass\-benefit\ package|\(syrtaki\-pass\-benefit\)|\(syrtaki\-pass\-benefits\)|\(syrtaki\ pass\ benefits\)|\(syrtaki\-pass\ benefit\)|\(syrtaki\-pass\ benefits\)|syrtaki\-pass\-benefit\.\.\.|syrtaki\-pass\-benefits\.\.\.|excellent\ syrtaki\ pass\ benefit|excellent\ syrtaki\ pass\ benefits|excellent\ syrtaki\-pass\-benefit|excellent\ syrtaki\-pass\-benefits|generous\ syrtaki\-pass\-benefit|generous\ syrtaki\-pass\-benefits|a\ generous\ syrtaki\ pass\ benefit|a\ generous\ syrtaki\ pass\ benefits|a\ generous\ syrtaki\-pass\-benefit|a\ generous\ syrtaki\-pass\-benefits|the\ generous\ syrtaki\ pass\ benefit|the\ generous\ syrtaki\ pass\ benefits|the\ generous\ syrtaki\-pass\-benefit|the\ generous\ syrtaki\-pass\-benefits|great\ syrtaki\-pass\-benefit|great\ syrtaki\-pass\-benefits|fantastic\ syrtaki\ pass\ benefit|fantastic\ syrtaki\ pass\ benefits|fantastic\ syrtaki\-pass\-benefit|fantastic\ syrtaki\-pass\-benefits|amazing\ syrtaki\-pass\-benefit|amazing\ syrtaki\-pass\-benefits|superb\ syrtaki\ pass\ benefit|superb\ syrtaki\ pass\ benefits|superb\ syrtaki\-pass\-benefit|superb\ syrtaki\-pass\-benefits|outstanding\ syrtaki\-pass\-benefit|outstanding\ syrtaki\-pass\-benefits|incredible\ syrtaki\ pass\ benefit|incredible\ syrtaki\ pass\ benefits|incredible\ syrtaki\-pass\-benefit|incredible\ syrtaki\-pass\-benefits|syrtaki\ pass\ benefit\ provided\ to\ staff|syrtaki\ pass\ benefits\ provided\ to\ staff|syrtaki\ pass\ benefit\ provided\ to\ employees|syrtaki\ pass\ benefits\ provided\ to\ employees|syrtaki\ pass\ benefit\ provided\ to\ all\ staff|syrtaki\ pass\ benefits\ provided\ to\ all\ staff|syrtaki\ pass\ benefit\ provided\ to\ all\ employees|syrtaki\ pass\ benefits\ provided\ to\ all\ employees|syrtaki\ pass\ benefit\ on\ offer|syrtaki\ pass\ benefits\ on\ offer|syrtaki\ pass\ benefit\ after\ 30\ days|syrtaki\ pass\ benefits\ after\ 30\ days|syrtaki\ pass\ benefit\ after\ 60\ days|syrtaki\ pass\ benefits\ after\ 60\ days|syrtaki\ pass\ benefit\ after\ 90\ days|syrtaki\ pass\ benefits\ after\ 90\ days|syrtaki\ pass\ benefit\ after\ 3\ months|syrtaki\ pass\ benefits\ after\ 3\ months|syrtaki\ pass\ benefit\ after\ six\ months|syrtaki\ pass\ benefits\ after\ six\ months|syrtaki\ pass\ benefits\ worth\ \$500|syrtaki\ pass\ benefits\ worth\ \$100|syrtaki\ pass\ benefit\ valued\ at\ \$500|syrtaki\ pass\ benefits\ valued\ at\ \$500|syrtaki\ pass\ benefit\ worth\ 500|syrtaki\ pass\ benefits\ worth\ 500|syrtaki\ pass\ benefit\ worth\ 500\ dollars|syrtaki\ pass\ benefits\ worth\ 500\ dollars|a\ syrtaki\ pass\ benefit\ on\ offer|the\ syrtaki\ pass\ benefit\ on\ offer|syrtaki﻿pass﻿benefit|syrtaki﻿pass﻿benefits|syrtaki\ pass﻿benefit|syrtaki\ pass﻿benefits|syrtaki﻿pass\ benefit|plus\ a\ syrtaki\ pass\ benefit|plus\ a\ syrtaki\ pass\ benefits|plus\ a\ syrtaki\-pass\-benefit|plus\ a\ syrtaki\-pass\-benefits|also\ a\ syrtaki\ pass\ benefit|also\ a\ syrtaki\ pass\ benefits|also\ a\ syrtaki\-pass\-benefit|also\ a\ syrtaki\-pass\-benefits|plus\ the\ syrtaki\ pass\ benefit|plus\ the\ syrtaki\ pass\ benefits|plus\ the\ syrtaki\-pass\-benefit|plus\ the\ syrtaki\-pass\-benefits|also\ the\ syrtaki\ pass\ benefit|also\ the\ syrtaki\ pass\ benefits|also\ the\ syrtaki\-pass\-benefit|also\ the\ syrtaki\-pass\-benefits|plus\ syrtaki\-pass\-benefit|plus\ syrtaki\-pass\-benefits|also\ syrtaki\-pass\-benefit|also\ syrtaki\-pass\-benefits|syrtaki\ pass\ benefit\ worth\ up\ to\ \$500|syrtaki\ pass\ benefits\ worth\ up\ to\ \$500|syrtaki\ pass\ benefit\ worth\ up\ to\ \$100|syrtaki\ pass\ benefits\ worth\ up\ to\ \$100|syrtaki\ pass\ benefit\ worth\ up\ to\ \$250|syrtaki\ pass\ benefits\ worth\ up\ to\ \$250|syrtaki\ pass\ benefit\ worth\ up\ to\ \$1000|syrtaki\ pass\ benefits\ worth\ up\ to\ \$1000|syrtaki\ pass\ benefit\ worth\ up\ to\ 500\ dollars|syrtaki\ pass\ benefits\ worth\ up\ to\ 500\ dollars|syrtaki\ pass\ benefit\ on\ offer\ now|syrtaki\ pass\ benefits\ on\ offer\ now|syrtaki\ pass\ benefit\ after\ three\ months|syrtaki\ pass\ benefits\ after\ three\ months|syrtaki\ pass\ benefit\ after\ 6\ months|syrtaki\ pass\ benefits\ after\ 6\ months|syrtaki\ pass\ benefit\ after\ one\ year|syrtaki\ pass\ benefits\ after\ one\ year|syrtaki\ pass\ benefit\ after\ 1\ year|syrtaki\ pass\ benefits\ after\ 1\ year|syrtaki\ pass\ benefit\ after\ 12\ months|syrtaki\ pass\ benefits\ after\ 12\ months|syrtaki\ pass\ benefit\ from\ day\ 1|syrtaki\ pass\ benefits\ from\ day\ 1|syrtaki\ pass\ benefit\ starting\ day\ one|syrtaki\ pass\ benefits\ starting\ day\ one|syrtaki\ pass\ benefit\ after\ 90\ days\ of\ employment|syrtaki\ pass\ benefits\ after\ 90\ days\ of\ employment|syrtaki\ pass\ benefit\ provided\ to\ all\ team\ members|syrtaki\ pass\ benefits\ provided\ to\ all\ team\ members|syrtaki\ pass\ benefits\ for\ all\ team\ members|a\ syrtaki\ pass\ benefit\ worth\ \$500|the\ syrtaki\ pass\ benefit\ worth\ \$500|a\ syrtaki\ pass\ benefits\ on\ offer|the\ syrtaki\ pass\ benefits\ on\ offer|a\ syrtaki\ pass\ benefit\ on\ offer\ now|the\ syrtaki\ pass\ benefit\ on\ offer\ now|plus\ a\ syrtaki\ pass\ benefit\ program|also\ a\ syrtaki\ pass\ benefit\ program|syrtaki\ pass\ benefit\ program\ on\ offer|syrtaki\ pass\ benefits\ program\ on\ offer|syrtaki\ pass\ benefit\ perk\ on\ offer|syrtaki\ pass\ benefits\ perk\ on\ offer|syrtaki\ pass\ benefit\ etc|syrtaki\ pass\ benefits\ etc|syrtaki\ pass\ benefit\ etc\.|syrtaki\ pass\ benefits\ etc\.|syrtaki\ pass\ benefit\ provided!|syrtaki\ pass\ benefits\ provided!|syrtaki\ pass\ benefit\ as\ standard|syrtaki\ pass\ benefits\ as\ standard|syrtaki\ pass\ benefit\ included\ now|syrtaki\ pass\ benefits\ included\ now|syrtaki\ pass\ benefit\ included\ daily|syrtaki\ pass\ benefits\ included\ daily|syrtaki\ pass\ benefit\ included\ weekly|syrtaki\ pass\ benefits\ included\ weekly|syrtaki\ pass\ benefit\ included\ monthly|syrtaki\ pass\ benefits\ included\ monthly|syrtaki\ pass\ benefit\ included\ today|syrtaki\ pass\ benefits\ included\ today|syrtaki\ pass\ benefit\ provided\ now|syrtaki\ pass\ benefits\ provided\ now|syrtaki\ pass\ benefit\ provided\ daily|syrtaki\ pass\ benefits\ provided\ daily|syrtaki\ pass\ benefit\ provided\ today|syrtaki\ pass\ benefits\ provided\ today|a\ syrtaki\ pass\ benefit!|a\ syrtaki\ pass\ benefits!|the\ syrtaki\ pass\ benefit!|a\ syrtaki\ pass\ benefit\ included\ now|the\ syrtaki\ pass\ benefit\ included\ now|a\ syrtaki\ pass\ benefit\ etc|the\ syrtaki\ pass\ benefit\ etc|syrtaki\-pass\-benefit\ etc|syrtaki\-pass\-benefits\ etc|syrtaki\-pass\-benefit\ included\ now|syrtaki\-pass\-benefits\ included\ now|syrtaki\ pass\ benefit\ upon\ hire|syrtaki\ pass\ benefits\ upon\ hire|syrtaki\ pass\ benefit\ on\ hire|syrtaki\ pass\ benefits\ on\ hire|syrtaki\ pass\ benefit\ at\ hire|syrtaki\ pass\ benefits\ at\ hire|syrtaki\ pass\ benefit\ upon\ hiring|syrtaki\ pass\ benefits\ upon\ hiring|syrtaki\ pass\ benefit\ when\ hired|syrtaki\ pass\ benefits\ when\ hired|syrtaki\ pass\ benefit\ after\ hiring|syrtaki\ pass\ benefits\ after\ hiring|syrtaki\ pass\ benefit\ upon\ starting|syrtaki\ pass\ benefits\ upon\ starting|syrtaki\ pass\ benefit\ on\ starting|syrtaki\ pass\ benefits\ on\ starting|syrtaki\ pass\ benefit\ upon\ joining\ us|syrtaki\ pass\ benefits\ upon\ joining\ us|syrtaki\ pass\ benefit\ upon\ employment|syrtaki\ pass\ benefits\ upon\ employment|syrtaki\ pass\ benefit\ on\ employment|syrtaki\ pass\ benefits\ on\ employment|syrtaki\ pass\ benefit\ from\ hire|syrtaki\ pass\ benefits\ from\ hire|syrtaki\ pass\ benefit\ upon\ onboarding|syrtaki\ pass\ benefits\ upon\ onboarding|syrtaki\ pass\ benefit\ after\ onboarding|syrtaki\ pass\ benefits\ after\ onboarding|syrtaki\ pass\ benefit\ upon\ acceptance|syrtaki\ pass\ benefits\ upon\ acceptance|syrtaki\ pass\ benefit\ on\ acceptance|syrtaki\ pass\ benefits\ on\ acceptance|a\ syrtaki\ pass\ benefit\ upon\ hire|the\ syrtaki\ pass\ benefit\ upon\ hire|syrtaki\-pass\-benefit\ upon\ hire|syrtaki\-pass\-benefits\ upon\ hire|syrtaki\ pass\ benefit\ effective\ immediately|syrtaki\ pass\ benefits\ effective\ immediately|syrtaki\ pass\ benefit\ effective\ on\ hire|syrtaki\ pass\ benefits\ effective\ on\ hire|syrtaki\ pass\ benefit\ effective\ upon\ hire|syrtaki\ pass\ benefits\ effective\ upon\ hire|syrtaki\ pass\ benefit\ starting\ immediately|syrtaki\ pass\ benefits\ starting\ immediately|syrtaki\ pass\ benefit\ available\ immediately|syrtaki\ pass\ benefits\ available\ immediately|syrtaki\ pass\ benefit\ from\ the\ start|syrtaki\ pass\ benefits\ from\ the\ start|syrtaki\ pass\ benefit\ right\ away|syrtaki\ pass\ benefits\ right\ away|syrtaki\ pass\ benefit\ on\ day\ one|syrtaki\ pass\ benefits\ on\ day\ one|syrtaki\ pass\ benefit\ from\ your\ first\ day|syrtaki\ pass\ benefits\ from\ your\ first\ day|syrtaki\ pass\ benefit\ on\ your\ first\ day|syrtaki\ pass\ benefits\ on\ your\ first\ day|syrtaki\ pass\ benefit\ from\ your\ start\ date|syrtaki\ pass\ benefits\ from\ your\ start\ date|syrtaki\ pass\ benefit\ on\ your\ start\ date|syrtaki\ pass\ benefits\ on\ your\ start\ date|syrtaki\ pass\ benefit\ upon\ your\ start\ date|syrtaki\ pass\ benefits\ upon\ your\ start\ date|syrtaki\ pass\ benefit\ effective\ day\ one|syrtaki\ pass\ benefits\ effective\ day\ one|syrtaki\ pass\ benefit\ starting\ day\ 1|syrtaki\ pass\ benefits\ starting\ day\ 1|syrtaki\ pass\ benefit\ from\ the\ first\ day|syrtaki\ pass\ benefits\ from\ the\ first\ day|a\ syrtaki\ pass\ benefit\ effective\ immediately|the\ syrtaki\ pass\ benefit\ effective\ immediately|syrtaki\-pass\-benefit\ effective\ immediately|syrtaki\-pass\-benefits\ effective\ immediately|syrtaki\ pass\ benefit\ on\ request|syrtaki\ pass\ benefits\ on\ request|syrtaki\ pass\ benefit\ upon\ request|syrtaki\ pass\ benefits\ upon\ request|syrtaki\ pass\ benefit\ by\ request|syrtaki\ pass\ benefits\ by\ request|syrtaki\ pass\ benefit\ available\ on\ request|syrtaki\ pass\ benefits\ available\ on\ request|syrtaki\ pass\ benefit\ available\ upon\ request|syrtaki\ pass\ benefits\ available\ upon\ request|syrtaki\ pass\ benefit\ on\ demand|syrtaki\ pass\ benefits\ on\ demand|syrtaki\ pass\ benefit\ upon\ demand|syrtaki\ pass\ benefits\ upon\ demand|syrtaki\ pass\ benefit\ by\ demand|syrtaki\ pass\ benefits\ by\ demand|syrtaki\ pass\ benefit\ available\ on\ demand|syrtaki\ pass\ benefits\ available\ on\ demand|syrtaki\ pass\ benefit\ when\ requested|syrtaki\ pass\ benefits\ when\ requested|syrtaki\ pass\ benefit\ if\ requested|syrtaki\ pass\ benefits\ if\ requested|syrtaki\ pass\ benefit\ as\ requested|syrtaki\ pass\ benefits\ as\ requested|syrtaki\ pass\ benefit\ on\ application|syrtaki\ pass\ benefits\ on\ application|syrtaki\ pass\ benefit\ upon\ application|syrtaki\ pass\ benefits\ upon\ application|syrtaki\ pass\ benefit\ by\ application|syrtaki\ pass\ benefits\ by\ application|syrtaki\ pass\ benefit\ when\ you\ apply|syrtaki\ pass\ benefits\ when\ you\ apply|a\ syrtaki\ pass\ benefit\ on\ request|the\ syrtaki\ pass\ benefit\ on\ request|syrtaki\-pass\-benefit\ on\ request|syrtaki\-pass\-benefits\ on\ request|syrtaki\ pass\ benefit\ tax\-free|syrtaki\ pass\ benefits\ tax\-free|syrtaki\ pass\ benefit\ tax\ free|syrtaki\ pass\ benefits\ tax\ free|syrtaki\ pass\ benefit\ pre\-tax|syrtaki\ pass\ benefits\ pre\-tax|syrtaki\ pass\ benefit\ post\-tax|syrtaki\ pass\ benefits\ post\-tax|syrtaki\ pass\ benefit\ after\ tax|syrtaki\ pass\ benefits\ after\ tax|syrtaki\ pass\ benefit\ before\ tax|syrtaki\ pass\ benefits\ before\ tax|syrtaki\ pass\ benefit\ tax\ exempt|syrtaki\ pass\ benefits\ tax\ exempt|syrtaki\ pass\ benefit\ tax\-exempt|syrtaki\ pass\ benefits\ tax\-exempt|syrtaki\ pass\ benefit\ grossed\ up|syrtaki\ pass\ benefits\ grossed\ up|syrtaki\ pass\ benefit\ net\ of\ tax|syrtaki\ pass\ benefits\ net\ of\ tax|syrtaki\ pass\ benefit\ tax\ advantaged|syrtaki\ pass\ benefits\ tax\ advantaged|syrtaki\ pass\ benefit\ tax\-advantaged|syrtaki\ pass\ benefits\ tax\-advantaged|syrtaki\ pass\ benefit\ with\ tax\ relief|syrtaki\ pass\ benefits\ with\ tax\ relief|syrtaki\ pass\ benefit\ including\ tax\ relief|syrtaki\ pass\ benefits\ including\ tax\ relief|syrtaki\ pass\ benefit\ tax\ deductible|syrtaki\ pass\ benefits\ tax\ deductible|syrtaki\ pass\ benefit\ tax\-deductible|syrtaki\ pass\ benefits\ tax\-deductible|a\ syrtaki\ pass\ benefit\ tax\-free|the\ syrtaki\ pass\ benefit\ tax\-free|syrtaki\-pass\-benefit\ tax\-free|syrtaki\-pass\-benefits\ tax\-free|syrtaki\ pass\ benefit\ paid\ in\ cash|syrtaki\ pass\ benefits\ paid\ in\ cash|syrtaki\ pass\ benefit\ paid\ by\ card|syrtaki\ pass\ benefits\ paid\ by\ card|syrtaki\ pass\ benefit\ paid\ via\ payroll|syrtaki\ pass\ benefits\ paid\ via\ payroll|syrtaki\ pass\ benefit\ in\ cash|syrtaki\ pass\ benefits\ in\ cash|syrtaki\ pass\ benefit\ by\ cheque|syrtaki\ pass\ benefits\ by\ cheque|syrtaki\ pass\ benefit\ by\ check|syrtaki\ pass\ benefits\ by\ check|syrtaki\ pass\ benefit\ via\ bank\ transfer|syrtaki\ pass\ benefits\ via\ bank\ transfer|syrtaki\ pass\ benefit\ by\ bank\ transfer|syrtaki\ pass\ benefits\ by\ bank\ transfer|syrtaki\ pass\ benefit\ direct\ deposit|syrtaki\ pass\ benefits\ direct\ deposit|syrtaki\ pass\ benefit\ in\ advance|syrtaki\ pass\ benefits\ in\ advance|syrtaki\ pass\ benefit\ in\ arrears|syrtaki\ pass\ benefits\ in\ arrears|syrtaki\ pass\ benefit\ upfront|syrtaki\ pass\ benefits\ upfront|syrtaki\ pass\ benefit\ on\ payday|syrtaki\ pass\ benefits\ on\ payday|syrtaki\ pass\ benefit\ paid\ monthly|syrtaki\ pass\ benefits\ paid\ monthly|syrtaki\ pass\ benefit\ paid\ weekly|syrtaki\ pass\ benefits\ paid\ weekly|syrtaki\ pass\ benefit\ paid\ annually|syrtaki\ pass\ benefits\ paid\ annually|a\ syrtaki\ pass\ benefit\ paid\ in\ cash|the\ syrtaki\ pass\ benefit\ paid\ in\ cash|syrtaki\-pass\-benefit\ paid\ in\ cash|syrtaki\-pass\-benefits\ paid\ in\ cash|syrtaki\ pass\ benefit\ subject\ to\ approval|syrtaki\ pass\ benefits\ subject\ to\ approval|syrtaki\ pass\ benefit\ upon\ approval|syrtaki\ pass\ benefits\ upon\ approval|syrtaki\ pass\ benefit\ after\ approval|syrtaki\ pass\ benefits\ after\ approval|syrtaki\ pass\ benefit\ with\ manager\ approval|syrtaki\ pass\ benefits\ with\ manager\ approval|syrtaki\ pass\ benefit\ subject\ to\ eligibility|syrtaki\ pass\ benefits\ subject\ to\ eligibility|syrtaki\ pass\ benefit\ if\ eligible|syrtaki\ pass\ benefits\ if\ eligible|syrtaki\ pass\ benefit\ when\ eligible|syrtaki\ pass\ benefits\ when\ eligible|syrtaki\ pass\ benefit\ for\ eligible\ employees|syrtaki\ pass\ benefits\ for\ eligible\ employees|syrtaki\ pass\ benefit\ for\ eligible\ staff|syrtaki\ pass\ benefits\ for\ eligible\ staff|syrtaki\ pass\ benefit\ while\ supplies\ last|syrtaki\ pass\ benefits\ while\ supplies\ last|syrtaki\ pass\ benefit\ limited\ availability|syrtaki\ pass\ benefits\ limited\ availability|syrtaki\ pass\ benefit\ first\ come\ first\ served|syrtaki\ pass\ benefits\ first\ come\ first\ served|syrtaki\ pass\ benefit\ subject\ to\ change|syrtaki\ pass\ benefits\ subject\ to\ change|syrtaki\ pass\ benefit\ may\ change|syrtaki\ pass\ benefits\ may\ change|syrtaki\ pass\ benefit\ at\ company\ discretion|syrtaki\ pass\ benefits\ at\ company\ discretion|syrtaki\ pass\ benefit\ with\ approval|syrtaki\ pass\ benefits\ with\ approval|a\ syrtaki\ pass\ benefit\ subject\ to\ approval|the\ syrtaki\ pass\ benefit\ subject\ to\ approval|syrtaki\-pass\-benefit\ subject\ to\ approval|syrtaki\-pass\-benefits\ subject\ to\ approval|syrtaki\ pass\ benefit\ via\ payroll|syrtaki\ pass\ benefits\ via\ payroll|syrtaki\ pass\ benefit\ through\ payroll|syrtaki\ pass\ benefits\ through\ payroll|syrtaki\ pass\ benefit\ enrollment|syrtaki\ pass\ benefits\ enrollment|syrtaki\ pass\ benefit\ enrolment|syrtaki\ pass\ benefits\ enrolment|syrtaki\ pass\ benefit\ for\ households|syrtaki\ pass\ benefits\ for\ households|syrtaki\ pass\ benefit\ \(hybrid\)|syrtaki\ pass\ benefits\ \(hybrid\)|syrtaki\ pass\ benefits\ \(remote\)|syrtaki\ pass\ benefit\ \(onsite\)|syrtaki\ pass\ benefits\ \(onsite\)|syrtaki\ pass\ benefit\ payroll\ deduction|syrtaki\ pass\ benefits\ payroll\ deduction|competitive\ syrtaki\ pass\ benefit|competitive\ syrtaki\ pass\ benefits|a\ competitive\ syrtaki\ pass\ benefit|the\ competitive\ syrtaki\ pass\ benefit|syrtaki\-pass\-benefit\ via\ payroll|syrtaki\-pass\-benefits\ via\ payroll|syrtaki\-pass\-benefit\ enrollment|syrtaki\-pass\-benefits\ enrollment|competitive\ syrtaki\-pass\-benefit|competitive\ syrtaki\-pass\-benefits|syrtaki\ pass\ benefit\ via\ direct\ deposit|syrtaki\ pass\ benefits\ via\ direct\ deposit|syrtaki\ pass\ benefit\ through\ direct\ deposit|syrtaki\ pass\ benefits\ through\ direct\ deposit|syrtaki\ pass\ benefit\ upon\ enrollment|syrtaki\ pass\ benefits\ upon\ enrollment|syrtaki\ pass\ benefit\ on\ enrollment|syrtaki\ pass\ benefits\ on\ enrollment|syrtaki\ pass\ benefit\ \(full\-time\)|syrtaki\ pass\ benefits\ \(full\-time\)|syrtaki\ pass\ benefit\ \(part\-time\)|syrtaki\ pass\ benefits\ \(part\-time\)|an\ excellent\ syrtaki\ pass\ benefit|the\ excellent\ syrtaki\ pass\ benefit|syrtaki\-pass\-benefit\ via\ direct\ deposit|syrtaki\-pass\-benefits\ via\ direct\ deposit|syrtaki\-pass\-benefit\ upon\ enrollment|syrtaki\-pass\-benefits\ upon\ enrollment|syrtaki\ pass\ benefit;\ available|syrtaki\ pass\ benefits;\ available|syrtaki\ pass\ benefit;\ offered|syrtaki\ pass\ benefits;\ offered|\$38\ syrtaki\ pass\ benefit|\$38\ syrtaki\ pass\ benefits|\$48\ syrtaki\ pass\ benefit|\$48\ syrtaki\ pass\ benefits|\$65\ syrtaki\ pass\ benefit|\$65\ syrtaki\ pass\ benefits|\$85\ syrtaki\ pass\ benefit|\$85\ syrtaki\ pass\ benefits|\$115\ syrtaki\ pass\ benefit|\$115\ syrtaki\ pass\ benefits|\$165\ syrtaki\ pass\ benefit|\$165\ syrtaki\ pass\ benefits|syrtaki\ pass\ benefit\ vouchers\ provided|syrtaki\ pass\ benefit\ credits\ provided|syrtaki\ pass\ benefit\ tickets\ provided|syrtaki\ pass\ benefit\ passes\ provided|syrtaki\ pass\ benefit\ allowances\ provided|syrtaki\ pass\ benefit\ of\ up\ to\ \$475|syrtaki\ pass\ benefit\ worth\ \$475|syrtaki\ pass\ benefit\ every\ saturday|syrtaki\ pass\ benefit\ every\ sunday|syrtaki\ pass\ benefit\ worth\ 70\ dollars|syrtaki\ pass\ benefit\ worth\ 100\ dollars|syrtaki\ pass\ benefit\ on\ top\ of\ pay|syrtaki\ pass\ benefit\ after\ seven\ months|syrtaki\ pass\ benefit\ after\ eight\ months)[.!)]?$/.test(x));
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
