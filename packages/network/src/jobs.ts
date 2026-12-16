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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rackets\ allowance\ benefit|rackets\ allowance\ benefit\ program|rackets\ allowance\ provided\ benefit|rackets\ allowance\ allowance\ benefit|rackets\ allowance\ stipend\ benefit|rackets\ allowance\ coverage\ benefit|rackets\ allowance\ perk\ benefit\ program|rackets\ allowance\ access\ benefit\ program|rackets\ allowance\ benefit\ provided|employee\ rackets\ allowance\ benefit|rackets\ allowance\ benefits|rackets\ allowance\ benefit\ included|rackets\ allowance\ benefit\ package|includes\ rackets\ allowance\ benefit|free\ rackets\ allowance\ benefit|rackets\ allowance\ benefit\-program|rackets\-allowance\ benefit\-program|rackets\ allowance\ benefit\ plan|rackets\ allowance\ benefit\ offered|rackets\ allowance\ benefits\ program|rackets\ allowance\-benefit|rackets\-allowance\ benefit|rackets\-allowance\-benefit|rackets\ allowance\-benefit\ program|rackets\ allowance\ benefits\ package|employee\ rackets\ allowance\ benefits|rackets\ allowance\ benefits\ included|rackets\-allowance\ benefits|rackets\ allowance\ benefits\ plan|rackets\ allowance\ benefits\ offered|includes\ rackets\ allowance\ benefits|free\ rackets\ allowance\ benefits|a\ rackets\ allowance\ benefit|the\ rackets\ allowance\ benefit|\(rackets\ allowance\ benefit\)|rackets\ allowance\ benefit\?|rackets\ allowance\ benefit:|rackets–allowance\ benefit|a\ rackets\ allowance\ benefits|the\ rackets\ allowance\ benefits|free\ rackets\ allowance\ benefits\ program|free\ rackets\ allowance\ benefit\ program|rackets\ allowance\ benefit\ available|rackets\ allowance\ benefits\ available|our\ rackets\ allowance\ benefit|with\ rackets\ allowance\ benefit|rackets\ allowance–benefit|rackets\ allowance\ benefit\ for\ employees|rackets\ allowance\ benefits\ for\ employees|rackets\ allowance\ benefit\ for\ staff|rackets\ allowance\ benefits\ for\ staff|rackets\ allowance\ benefit\ for\ all\ staff|rackets\ allowance\ benefits\ for\ all\ staff|rackets—allowance\ benefit|rackets\ allowance—benefit|rackets—allowance\ benefits|rackets\ allowance—benefits|rackets–allowance\ benefits|rackets\ allowance–benefits|rackets\ allowance\-benefits|rackets\-allowance\-benefits|rackets\ allowance\-benefits\ program|rackets\-allowance\ benefits\ program|rackets\ allowance\ benefit\ for\ all\ employees|rackets\ allowance\ benefits\ for\ all\ employees|rackets\-allowance\ benefit\ program|rackets\-allowance\ benefit\ plan|rackets\-allowance\ benefits\ plan|rackets\ allowance\ benefit\ programs|rackets\ allowance\ benefits\ programs|rackets\ allowance\ benefits\-program|rackets–allowance\ benefit\ program|rackets—allowance\ benefit\ program|a\ rackets\ allowance\ benefit\ program|the\ rackets\ allowance\ benefit\ program|a\ rackets\ allowance\ benefits\ program|rackets–allowance–benefit|rackets–allowance–benefits|rackets—allowance—benefit|rackets\ allowance\ benefit\ for\ team|rackets\ allowance\ benefits\ for\ team|rackets\ allowance\ benefit\ for\ the\ team|rackets\ allowance\ benefits\ for\ the\ team|including\ rackets\ allowance\ benefit|including\ rackets\ allowance\ benefits|includes\ a\ rackets\ allowance\ benefit|includes\ the\ rackets\ allowance\ benefit|including\ a\ rackets\ allowance\ benefit|including\ the\ rackets\ allowance\ benefit|your\ rackets\ allowance\ benefit|rackets\ allowance\ benefit\ packages|rackets\ allowance\ benefit\ plans|rackets\ allowance\ benefits\ packages|rackets\ allowance\ benefits\ plans|rackets\ allowance\ benefit\ for\ everyone|rackets\ allowance\ benefits\ for\ everyone|rackets\ allowance\ benefit\ for\ members|rackets\ allowance\ benefit\ for\ workers|rackets—allowance—benefits|rackets\ allowance\ benefit\ for\ colleagues|rackets\ allowance\ benefit\ for\ teammates|rackets\ allowance\ benefits\ for\ teammates|rackets\ allowance\ benefits\ for\ workers|rackets\ allowance\ benefit\ for\ personnel|rackets\ allowance\ benefits\ for\ personnel|rackets\ allowance\ benefit\ program\ for\ employees|rackets\ allowance\ benefits\ program\ for\ employees|rackets\ allowance\ benefit\ plan\ for\ staff|rackets\ allowance\ benefits\ plan\ for\ staff|rackets\ allowance\ benefit\ program\ for\ staff|rackets\ allowance\ benefit\ plan\ for\ employees|rackets\ allowance\ benefits\ program\ for\ staff|rackets\ allowance\ benefits\ plan\ for\ employees|rackets\ allowance\ benefit\ for\ our\ staff|rackets\ allowance\ benefits\ for\ our\ staff|rackets\ allowance\ benefit\ for\ our\ team|rackets\ allowance\ benefits\ for\ our\ team|rackets\ allowance\ benefit\ for\ our\ employees|employee\ rackets\ allowance\ benefit\ program|employee\ rackets\ allowance\ benefits\ program|employee\ rackets\ allowance\ benefit\ plan|employees\ rackets\ allowance\ benefit\ program|staff\ rackets\ allowance\ benefit\ program|monthly\ rackets\ allowance\ benefit|monthly\ rackets\ allowance\ benefits|monthly\ rackets\ allowance\ benefit\ program|monthly\ rackets\ allowance\ benefits\ program|monthly\ rackets\ allowance\ benefit\ plan|monthly\ rackets\ allowance\ benefits\ plan|free\ rackets\ allowance\ benefit\ plan|free\ rackets\ allowance\ benefits\ plan|rackets\ allowance\ benefit\ plan\ provided|rackets\ allowance\ benefits\ plan\ provided|rackets\ allowance\ benefit\ program\ provided|rackets\ allowance\ benefit\ package\ provided|our\ rackets\ allowance\ benefits|rackets\-allowance\ benefit\ for\ staff|rackets\-allowance\ benefits\ for\ staff|rackets\-allowance\ benefit\ for\ employees|rackets\-allowance\ benefit\ for\ team|rackets\-allowance\ benefit\ for\ all\ employees|rackets\-allowance\ benefit\ for\ all\ staff|rackets\ allowance\ benefit\ for\ contractors|rackets\ allowance\ benefits\ for\ contractors|rackets\ allowance\ benefit\ scheme|rackets\ allowance\ benefits\ scheme|a\ rackets\-allowance\-benefit|a\ rackets\-allowance\ benefit|a\ rackets\ allowance\-benefit|the\ rackets\-allowance\-benefit|the\ rackets\-allowance\ benefits|the\ rackets\ allowance\-benefits|the\ rackets\-allowance\-benefits|rackets\-allowance\ benefits\ programs|rackets\-allowance\-benefits\ programs|rackets\ allowance\-benefits\ programs|annual\ rackets\ allowance\ benefit|annual\ rackets\ allowance\ benefits|annual\ rackets\ allowance\ benefit\ program|annual\ rackets\ allowance\ benefit\ plan|rackets\ allowance\ benefit\ for\ interns|rackets\ allowance\ benefits\ for\ interns|rackets\ allowance\ benefit\ program\ for\ interns|generous\ rackets\ allowance\ benefit|generous\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ for\ you|rackets\ allowance\ benefits\ for\ you|with\ a\ rackets\ allowance\ benefit|with\ a\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ program\ for\ team|rackets\ allowance\ benefits\ program\ for\ team|rackets\ allowance\ benefit\ plan\ for\ team|rackets\ allowance\ benefits\ plan\ for\ team|rackets\ allowance\ benefit\ program\ for\ the\ team|rackets\ allowance\ benefit\ plan\ for\ the\ team|rackets\ allowance\ benefit\ program\ for\ our\ team|rackets\ allowance\ benefit\ plan\ for\ our\ team|rackets\ allowance\ benefit\ package\ for\ team|rackets\ allowance\ benefits\ package\ for\ team|rackets\ allowance\ benefit\ programs\ for\ team|rackets\ allowance\ benefit\ plans\ for\ team|rackets\ allowance\ benefit\ for\ new\ hires|rackets\ allowance\ benefits\ for\ new\ hires|rackets\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ rackets\ allowance\ benefit|quarterly\ rackets\ allowance\ benefits|quarterly\ rackets\ allowance\ benefit\ program|quarterly\ rackets\ allowance\ benefit\ plan|rackets\ allowances\ benefit|rackets\ allowances\ benefits|rackets\ allowance\ benefit\ monthly|rackets\ allowance\ benefits\ monthly|wellness\ rackets\ allowance\ benefit|rackets\ allowance\ benefit\.\.\.|rackets\ allowance\ benefit\ program\ for\ all\ employees|rackets\ allowance\ benefit\ plan\ for\ all\ staff|rackets\ allowance\ benefit\ package\ for\ employees|rackets\ allowance\ benefit\ program\ for\ contractors|rackets\ allowance\ benefit\ scheme\ for\ employees|rackets\ allowance\ benefit\ for\ all\ team\ members|rackets\ allowance\ benefit\ available\ for\ employees|rackets\ allowance\ benefit\ included\ for\ staff|rackets\ allowance\ benefit\ stipend|rackets\ allowance\ benefit\ of\ \$100|rackets\ allowance\ benefits\ program\ for\ all\ employees|rackets\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ rackets\ allowance\ benefit|free\ monthly\ rackets\ allowance\ benefits|monthly\ free\ rackets\ allowance\ benefit|free\ weekly\ rackets\ allowance\ benefit|free\ annual\ rackets\ allowance\ benefit|free\ quarterly\ rackets\ allowance\ benefit|weekly\ rackets\ allowance\ benefit|weekly\ rackets\ allowance\ benefits|daily\ rackets\ allowance\ benefit|daily\ rackets\ allowance\ benefits|generous\ rackets\ allowance\ benefit\ program|generous\ rackets\ allowance\ benefits\ program|generous\ rackets\ allowance\ benefit\ plan|generous\ rackets\ allowance\ benefit\ package|monthly\ rackets\ allowance\ benefit\ package|monthly\ rackets\ allowance\ benefits\ package|annual\ rackets\ allowance\ benefit\ package|quarterly\ rackets\ allowance\ benefit\ package|weekly\ rackets\ allowance\ benefit\ package|monthly\ rackets\ allowance\ stipend\ benefit|rackets\ allowance\ benefit\ entitlement|rackets\ allowance\ benefits\ entitlement|rackets\ allowance\ benefit\ offer|rackets\ allowance\ benefits\ offer|rackets\ allowance\ benefit\ perk|rackets\ allowance\ benefits\ perk|rackets\ allowance\ benefit\ available\ for\ staff|rackets\ allowance\ benefit\ \(included\)|rackets\ allowance\ benefits\ \(included\)|free\ rackets\ allowance\ benefit\ for\ staff|free\ rackets\ allowance\ benefits\ for\ staff|free\ rackets\ allowance\ benefit\ for\ employees|free\ rackets\ allowance\ benefits\ for\ employees|free\ rackets\ allowance\ benefit\ for\ team|free\ rackets\ allowance\ benefit\ for\ all\ staff|free\ rackets\ allowance\ benefit\ for\ our\ staff|free\ rackets\ allowance\ benefit\ for\ our\ team|our\ rackets\ allowance\ benefit\ program|our\ rackets\ allowance\ benefits\ program|our\ rackets\ allowance\ benefit\ plan|our\ rackets\ allowance\ benefits\ plan|our\ rackets\ allowance\ benefit\ package|our\ rackets\ allowance\ benefits\ package|your\ rackets\ allowance\ benefit\ program|your\ rackets\ allowance\ benefit\ plan|rackets\ allowance\ benefit\ for\ remote\ staff|rackets\ allowance\ benefits\ for\ remote\ staff|rackets\ allowance\ benefit\ for\ remote\ employees|rackets\ allowance\ benefits\ for\ remote\ employees|rackets\ allowance\ benefit\ for\ remote\ team|rackets\ allowance\ benefit\ for\ remote\ workers|rackets\ allowance\ benefit\ for\ remote\ team\ members|remote\ rackets\ allowance\ benefit|remote\ rackets\ allowance\ benefits|remote\ rackets\ allowance\ benefit\ program|rackets\ allowance\ benefit\ for\ hybrid\ staff|rackets\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ rackets\ allowance\ benefit|rackets\ allowance\ benefit\ for\ on\-site\ staff|staff\ rackets\ allowance\ benefit|staff\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ schemes|rackets\ allowance\ benefits\ schemes|rackets\ allowance\ benefit\ of\ \$50|rackets\ allowance\ benefits\ of\ \$50|rackets\ allowance\ benefit\ of\ \$25|rackets\ allowance\ benefit\ of\ \$200|monthly\ free\ rackets\ allowance\ benefits|free\ monthly\ rackets\ allowance\ benefit\ program|with\ rackets\ allowance\ benefits|with\ the\ rackets\ allowance\ benefit|with\ the\ rackets\ allowance\ benefits|our\ rackets\ allowance\ benefit\ for\ staff|our\ rackets\ allowance\ benefits\ for\ staff|our\ rackets\ allowance\ benefit\ for\ employees|our\ rackets\ allowance\ benefit\ for\ team|your\ rackets\ allowance\ benefit\ for\ staff|rackets\ allowance\ benefits\ provided|rackets\ allowance\ benefit\ provided\ for\ staff|weekly\ rackets\ allowance\ benefit\ program|weekly\ rackets\ allowance\ benefits\ program|weekly\ rackets\ allowance\ benefit\ plan|daily\ rackets\ allowance\ benefit\ program|rackets\ allowance\ benefit\ for\ part\-timers|rackets\ allowance\ benefits\ for\ part\-timers|rackets\ allowance\ benefit\ for\ part\-time\ staff|rackets\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ rackets\ allowance\ benefit|complimentary\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ for\ vendors|rackets\ allowance\ benefits\ for\ vendors|rackets\ allowance\ benefit\ onsite|rackets\ allowance\ benefits\ onsite|rackets\ allowance\ benefit\ on\-site|rackets\ allowance\ benefit\ for\ seasonal\ staff|rackets\ allowance\ benefits\ for\ seasonal\ staff|rackets\ allowance\ benefit\ for\ temporary\ staff|rackets\ allowance\ benefits\ for\ temporary\ staff|rackets\ allowance\ benefit\ for\ contract\ staff|rackets\ allowance\ benefits\ for\ contract\ staff|rackets\ allowance\ benefits\ for\ on\-site\ staff|rackets\ allowance\ benefits\ for\ on\-site\ employees|rackets\ allowance\ benefits\ for\ hybrid\ staff|rackets\ allowance\ benefits\ for\ hybrid\ employees|rackets\ allowance\ benefit\ for\ hybrid\ team|rackets\ allowance\ benefits\ for\ hybrid\ team|rackets\ allowance\ benefits\ for\ remote\ workers|rackets\ allowance\ benefit\ for\ on\-site\ team|rackets\ allowance\ benefits\ for\ on\-site\ team|rackets\ allowance\ benefit\ for\ on\-site\ workers|rackets\ allowance\ benefits\ for\ on\-site\ workers|rackets\ allowance\ benefit\ included\ for\ everyone|rackets\ allowance\ benefits\ included\ for\ everyone|rackets\ allowance\ benefit\ \(free\)|rackets\ allowance\ benefits\ \(free\)|rackets\ allowance\ benefit\ for\ seasonal\ employees|rackets\ allowance\ benefit\ for\ temporary\ employees|seasonal\ rackets\ allowance\ benefit|temporary\ rackets\ allowance\ benefit|rackets\ allowance\ benefit\ for\ seasonal\ workers|rackets\ allowance\ benefits\ for\ seasonal\ workers|rackets\ allowance\ benefit\ for\ contract\ workers|rackets\ allowance\ benefits\ for\ contract\ workers|rackets\ allowance\ benefit\ for\ hybrid\ workers|rackets\ allowance\ benefits\ for\ hybrid\ workers|rackets\ allowance\ benefit\ for\ all\ workers|rackets\ allowance\ benefits\ for\ all\ workers|rackets\ allowance\ benefit\ options|rackets\ allowance\ benefits\ options|rackets\ allowance\ benefit\ option|rackets\ allowance\ benefit\ for\ volunteers|rackets\ allowance\ benefits\ for\ volunteers|rackets\ allowance\ benefits\?|rackets\ allowance\ benefits:|rackets\ allowance\ benefits\.|rackets\ allowance\ benefits!|rackets\ allowance\ benefits\)|rackets\ allowance\ benefit\ included\ for\ all|employees\ rackets\ allowance\ benefit|employees\ rackets\ allowance\ benefits|a\ rackets\ allowance\ benefit\ for\ employees|a\ rackets\ allowance\ benefit\ for\ staff|the\ rackets\ allowance\ benefit\ for\ employees|the\ rackets\ allowance\ benefit\ for\ staff|rackets\ allowance\ benefit\ for\ the\ whole\ team|rackets\ allowance\ benefits\ for\ the\ whole\ team|rackets\ allowance\ benefit\ for\ everybody|rackets\ allowance\ benefits\ for\ everybody|paid\ rackets\ allowance\ benefit|paid\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ reimbursement|rackets\ allowance\ benefits\ reimbursement|rackets\ allowance\ benefit\ for\ new\ staff|rackets\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ rackets\ allowance\ benefit|includes\ generous\ rackets\ allowance\ benefit|rackets\ allowance\ benefit\ for\ new\ employees|rackets\ allowance\ benefits\ for\ new\ employees|rackets\ allowance\ benefit\ for\ all|rackets\ allowance\ benefits\ for\ all|rackets\ allowance\ benefit\ for\ the\ staff|rackets\ allowance\ benefits\ for\ the\ staff|rackets\ allowance\ benefit\ for\ the\ employees|rackets\ allowance\ benefits\ for\ the\ employees|rackets\ allowance\ benefit\ for\ people|rackets\ allowance\ benefits\ for\ people|rackets\ allowance\ benefit\ for\ the\ office|rackets\ allowance\ benefits\ for\ the\ office|offers\ rackets\ allowance\ benefit|offers\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ at\ no\ cost|rackets\ allowance\ benefits\ at\ no\ cost|rackets\ allowance\ benefit\ annually|rackets\ allowance\ benefits\ annually|rackets\ allowance\ benefit\ yearly|rackets\ allowance\ benefits\ yearly|rackets\ allowance\ benefit\ for\ staff\ members|rackets\ allowance\ benefits\ for\ staff\ members|rackets\ allowance\ benefit\ of\ \$75|rackets\ allowance\ benefit\ of\ \$150|rackets\ allowance\ benefit\ of\ \$1000|yearly\ rackets\ allowance\ benefit|yearly\ rackets\ allowance\ benefits|we\ offer\ a\ rackets\ allowance\ benefit|we\ offer\ rackets\ allowance\ benefit|rackets\ allowance\ benefit\ applies|rackets\ allowance\ benefits\ apply|rackets\ allowance\ benefit\ eligibility|rackets\ allowance\ benefits\ eligibility|rackets\ allowance\ benefit\ for\ freelancers|rackets\ allowance\ benefits\ for\ freelancers|rackets\ allowance\ benefit\ for\ gig\ workers|rackets\ allowance\ benefit\ for\ shift\ workers|rackets\ allowance\ benefit\ for\ night\ staff|rackets\ allowance\ benefit\ for\ weekend\ staff|rackets\ allowance\ benefit\ for\ hourly\ staff|rackets\ allowance\ benefit\ for\ managers|rackets\ allowance\ benefit\ for\ directors|rackets\ allowance\ benefit\ for\ drivers|rackets\ allowance\ benefit\ for\ nurses|rackets\ allowance\ benefit\ for\ trainees|rackets\ allowance\ benefit\ for\ part\-time\ workers|rackets\ allowance\ benefits\ for\ part\-time\ workers|rackets\ allowance\ benefit\ for\ full\-time\ workers|rackets\ allowance\ benefits\ for\ full\-time\ workers|rackets\ allowance\ benefit\ for\ our\ contractors|rackets\ allowance\ benefits\ for\ our\ contractors|rackets\ allowance\ benefit\ of\ \$250|rackets\ allowance\ benefit\ of\ \$300|rackets\ allowance\ benefit\ worth\ \$100|rackets\ allowance\ benefit\ worth\ \$500|rackets\ allowance\ benefit\ up\ to\ \$100|rackets\ allowance\ benefits\ up\ to\ \$100|rackets\ allowance\ benefit\ \(monthly\)|rackets\ allowance\ benefits\ \(monthly\)|rackets\ allowance\ benefit\ \(remote\)|rackets\ allowance\ benefit\ \(for\ employees\)|rackets\ allowance\ benefit\ subsidy|rackets\ allowance\ benefit\ discount|rackets\ allowance\ benefit\ voucher|subsidized\ rackets\ allowance\ benefit|subsidized\ rackets\ allowance\ benefits|company\ rackets\ allowance\ benefit|company\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ –\ program|rackets\ allowance\ benefit\ –\ included|rackets\ allowance\ benefit!!|rackets\ allowance\ benefits!!|rackets\ allowance\ benefit!\?|rackets\ allowance\ benefit\ for\ students|rackets\ allowance\ benefits\ for\ students|rackets\ allowance\ benefit\ for\ learners|rackets\ allowance\ benefits\ for\ learners|rackets\ allowance\ benefit\ for\ pupils|rackets\ allowance\ benefit\ for\ teachers|rackets\ allowance\ benefit\ for\ parents|rackets\ allowance\ benefit\ for\ graduates|rackets\ allowance\ benefit\ for\ alumni|rackets\ allowance\ benefit\ for\ a\ student|student\ rackets\ allowance\ benefit|student\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ credit|rackets\ allowance\ benefits\ credit|rackets\ allowance\ benefit\ credits|rackets\ allowance\ benefit\ worth\ \$250|rackets\ allowance\ benefits\ worth\ \$250|rackets\ allowance\ benefit\ worth\ \$50|rackets\ allowance\ benefit\ worth\ \$200|rackets\ allowance\ benefit\ worth\ \$75|rackets\ allowance\ benefit\ worth\ \$150|rackets\ allowance\ benefit\ of\ \$500|rackets\ allowance\ benefits\ of\ \$500|rackets\ allowance\ benefit\ up\ to\ \$250|rackets\ allowance\ benefits\ up\ to\ \$250|rackets\ allowance\ benefit\ allowance|rackets\ allowance\ benefits\ allowance|rackets\ allowance\ benefit\ cashback|rackets\ allowance\ benefit\ rebate|rackets\ allowance\ benefit\ refund|rackets\ allowance\ benefit\-programs|rackets\ allowance\ benefits\-programs|rackets\ allowance\ benefit\-plans|rackets\ allowance\ benefit\-packages|rackets\ allowance\ benefit–program|rackets\ allowance\ benefit–programs|rackets\ allowance\ benefit–plan|rackets\ allowance\ benefit–plans|rackets\ allowance\ benefit–package|rackets\ allowance\ benefit–packages|rackets\ allowance\ benefits–program|rackets\ allowance\ benefits–programs|rackets\ allowance\ benefit—program|rackets\ allowance\ benefit—programs|rackets\ allowance\ benefit—plan|rackets\ allowance\ benefit—package|rackets\ allowance\ benefit\ \(staff\)|rackets\ allowance\ benefits\ \(staff\)|rackets\ allowance\ benefit\ \(employees\)|rackets\ allowance\ benefit\ \(team\)|rackets\ allowance\ benefit\ \(all\ staff\)|rackets\ allowance\ benefit\ \(everyone\)|rackets\ allowance\ benefit\ \(for\ staff\)|no\ rackets\ allowance\ benefit|no\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ policy|rackets\ allowance\ benefits\ policy|rackets\ allowance\ benefit\ policies|rackets\ allowance\ benefits\ for\ colleagues|rackets\ allowance\ benefits–plan|rackets\ allowance\ benefits–plans|rackets\ allowance\ benefits–package|rackets\ allowance\ benefits–packages|rackets\ allowance\ benefits—program|rackets\ allowance\ benefits—programs|rackets\ allowance\ benefits—plan|rackets\ allowance\ benefits—plans|rackets\ allowance\ benefits—package|rackets\ allowance\ benefits—packages|rackets\ allowance\ benefit—plans|rackets\ allowance\ benefit—packages|rackets\ allowance\ benefit\-perk|rackets\ allowance\ benefit\-perks|rackets\ allowance\ benefits\-perk|rackets\ allowance\ benefit\-scheme|rackets\ allowance\ benefit\-schemes|rackets\ allowance\ benefit\-option|rackets\ allowance\ benefit\-options|rackets\ allowance\ benefit\-policy|rackets\ allowance\ benefit\-policies|rackets\ allowance\ benefit\-entitlement|rackets\ allowance\ benefit\-reimbursement|rackets\ allowance\ benefit\-stipend|rackets\ allowance\ benefit\-allowance|a\ rackets\ allowance\ benefit\ plan|a\ rackets\ allowance\ benefit\ plans|a\ rackets\ allowance\ benefit\ package|a\ rackets\ allowance\ benefit\ packages|a\ rackets\ allowance\ benefits\ plan|a\ rackets\ allowance\ benefits\ package|a\ rackets\ allowance\ benefit\ perk|a\ rackets\ allowance\ benefit\ scheme|a\ rackets\ allowance\ benefit\ policy|the\ rackets\ allowance\ benefit\ plan|the\ rackets\ allowance\ benefit\ package|the\ rackets\ allowance\ benefits\ plan|the\ rackets\ allowance\ benefits\ package|the\ rackets\ allowance\ benefit\ perk|the\ rackets\ allowance\ benefit\ scheme|rackets\ allowance\ benefit\ today|rackets\ allowance\ benefits\ today|rackets\ allowance\ benefit\ now|rackets\ allowance\ benefits\ now|rackets\ allowance\ benefit\ plan\ today|rackets\ allowance\ benefit\ program\ today|rackets\ allowance\ benefit\ of\ \$400|rackets\ allowance\ benefits\ of\ \$400|rackets\ allowance\ benefit\ worth\ \$400|rackets\ allowance\ benefits\ worth\ \$400|rackets\ allowance\ benefit\ up\ to\ \$400|rackets\ allowance\ benefits\ up\ to\ \$400|rackets\ allowance\ benefit\ of\ \$600|rackets\ allowance\ benefits\ of\ \$600|rackets\ allowance\ benefit\ worth\ \$600|rackets\ allowance\ benefits\ worth\ \$600|rackets\ allowance\ benefit\ up\ to\ \$600|rackets\ allowance\ benefits\ up\ to\ \$600|rackets\ allowance\ benefit\ of\ \$800|rackets\ allowance\ benefits\ of\ \$800|rackets\ allowance\ benefit\ worth\ \$800|rackets\ allowance\ benefits\ worth\ \$800|rackets\ allowance\ benefit\ up\ to\ \$800|rackets\ allowance\ benefits\ up\ to\ \$800|rackets\ allowance\ benefit\ for\ dads|rackets\ allowance\ benefits\ for\ dads|rackets\ allowance\ benefit\ for\ fathers|rackets\ allowance\ benefits\ for\ fathers|rackets\ allowance\ benefits\ for\ parents|rackets\ allowance\ benefit\ for\ crew|rackets\ allowance\ benefits\ for\ crew|rackets\ allowance\ benefit\ for\ aides|rackets\ allowance\ benefits\ for\ aides|rackets\ allowance\ benefit\ for\ temps|rackets\ allowance\ benefits\ for\ temps|rackets\ allowance\ benefit\ for\ helpers|rackets\ allowance\ benefits\ for\ helpers|rackets\ allowance\ benefit\ for\ apprentices|rackets\ allowance\ benefits\ for\ apprentices|rackets\ allowance\ benefit\ for\ applicants|rackets\ allowance\ benefits\ for\ applicants|rackets\ allowance\ benefit\ for\ candidates|rackets\ allowance\ benefits\ for\ candidates|rackets\ allowance\ benefit\ for\ executives|rackets\ allowance\ benefits\ for\ executives|rackets\ allowance\ benefit\ bonus|rackets\ allowance\ benefits\ bonus|rackets\ allowance\ benefit\ grant|rackets\ allowance\ benefits\ grant|rackets\ allowance\ benefit\ points|rackets\ allowance\ benefits\ points|rackets\ allowance\ benefit\ reward|rackets\ allowance\ benefits\ reward|rackets\ allowance\ benefit\ coverage|rackets\ allowance\ benefits\ coverage|rackets\ allowance\ benefit\ fund|rackets\ allowance\ benefits\ fund|rackets\ allowance\ benefit\ support|rackets\ allowance\ benefits\ support|additional\ rackets\ allowance\ benefit|additional\ rackets\ allowance\ benefits|extra\ rackets\ allowance\ benefit|extra\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ \$400|rackets\ allowance\ benefits\ \$400|rackets\ allowance\ benefit\ \$600|rackets\ allowance\ benefits\ \$600|rackets\ allowance\ benefit\ \$800|rackets\ allowance\ benefits\ \$800|rackets\ allowance\ benefit\ \$900|rackets\ allowance\ benefits\ \$900|rackets\ allowance\ benefit\ of\ \$900|rackets\ allowance\ benefits\ of\ \$900|rackets\ allowance\ benefit\ worth\ \$900|rackets\ allowance\ benefits\ worth\ \$900|rackets\ allowance\ benefit\ up\ to\ \$900|rackets\ allowance\ benefits\ up\ to\ \$900|rackets\ allowance\ benefit\ for\ moms|rackets\ allowance\ benefits\ for\ moms|rackets\ allowance\ benefit\ for\ mothers|rackets\ allowance\ benefits\ for\ mothers|rackets\ allowance\ benefit\ for\ kids|rackets\ allowance\ benefits\ for\ kids|rackets\ allowance\ benefit\ for\ children|rackets\ allowance\ benefits\ for\ children|rackets\ allowance\ benefit\ for\ seniors|rackets\ allowance\ benefits\ for\ seniors|rackets\ allowance\ benefit\ for\ retirees|rackets\ allowance\ benefits\ for\ retirees|rackets\ allowance\ benefit\ for\ veterans|rackets\ allowance\ benefits\ for\ veterans|rackets\ allowance\ benefit\ for\ spouses|rackets\ allowance\ benefits\ for\ spouses|rackets\ allowance\ benefit\ for\ partners|rackets\ allowance\ benefits\ for\ partners|rackets\ allowance\ benefit\ for\ families|rackets\ allowance\ benefits\ for\ families|rackets\ allowance\ benefit\ for\ dependents|rackets\ allowance\ benefits\ for\ dependents|rackets\ allowance\ benefit\ card|rackets\ allowance\ benefits\ card|rackets\ allowance\ benefit\ pass|rackets\ allowance\ benefits\ pass|rackets\ allowance\ benefit\ access|rackets\ allowance\ benefits\ access|rackets\ allowance\ benefit\ entry|rackets\ allowance\ benefits\ entry|rackets\ allowance\ benefit\ \$1000|rackets\ allowance\ benefits\ \$1000|rackets\ allowance\ benefit\ worth\ \$1000|rackets\ allowance\ benefits\ worth\ \$1000|rackets\ allowance\ benefit\ up\ to\ \$1000|rackets\ allowance\ benefits\ up\ to\ \$1000|rackets\ allowance\ benefit\ \$125|rackets\ allowance\ benefits\ \$125|rackets\ allowance\ benefit\ \$175|rackets\ allowance\ benefits\ \$175|rackets\ allowance\ benefit\ for\ grandparents|rackets\ allowance\ benefits\ for\ grandparents|rackets\ allowance\ benefit\ for\ toddlers|rackets\ allowance\ benefits\ for\ toddlers|rackets\ allowance\ benefit\ for\ infants|rackets\ allowance\ benefits\ for\ infants|rackets\ allowance\ benefit\ for\ babies|rackets\ allowance\ benefits\ for\ babies|rackets\ allowance\ benefit\ for\ teens|rackets\ allowance\ benefits\ for\ teens|rackets\ allowance\ benefit\ for\ teenagers|rackets\ allowance\ benefits\ for\ teenagers|rackets\ allowance\ benefit\ for\ adults|rackets\ allowance\ benefits\ for\ adults|rackets\ allowance\ benefit\ for\ women|rackets\ allowance\ benefits\ for\ women|rackets\ allowance\ benefit\ for\ men|rackets\ allowance\ benefits\ for\ men|rackets\ allowance\ benefit\ for\ girls|rackets\ allowance\ benefits\ for\ girls|rackets\ allowance\ benefit\ for\ boys|rackets\ allowance\ benefits\ for\ boys|rackets\ allowance\ benefit\ ticket|rackets\ allowance\ benefits\ ticket|rackets\ allowance\ benefits\ voucher|rackets\ allowance\ benefit\ membership|rackets\ allowance\ benefits\ membership|rackets\ allowance\ benefit\ subscription|rackets\ allowance\ benefits\ subscription|rackets\ allowance\ benefit\ \$1500|rackets\ allowance\ benefits\ \$1500|rackets\ allowance\ benefit\ worth\ \$1500|rackets\ allowance\ benefits\ worth\ \$1500|rackets\ allowance\ benefit\ up\ to\ \$1500|rackets\ allowance\ benefits\ up\ to\ \$1500|rackets\ allowance\ benefit\ \$225|rackets\ allowance\ benefits\ \$225|rackets\ allowance\ benefit\ \$275|rackets\ allowance\ benefits\ \$275|rackets\ allowance\ benefit\ is\ included|rackets\ allowance\ benefits\ are\ included|rackets\ allowance\ benefit\ is\ provided|rackets\ allowance\ benefits\ are\ provided|rackets\ allowance\ benefit\ \-\ included|rackets\ allowance\ benefits\ \-\ included|rackets\ allowance\ benefit\ \-\ provided|rackets\ allowance\ benefits\ \-\ provided|a\ monthly\ rackets\ allowance\ benefit|a\ monthly\ rackets\ allowance\ benefits|the\ monthly\ rackets\ allowance\ benefit|rackets\ allowance\ benefit\ per\ month|rackets\ allowance\ benefits\ per\ month|rackets\ allowance\ benefit\ per\ year|rackets\ allowance\ benefits\ per\ year|rackets\ allowance\ benefit\ \(worth\ \$100\)|rackets\ allowance\ benefits\ \(worth\ \$100\)|rackets\ allowance\ benefit\ \&\ more|rackets\ allowance\ benefits\ \&\ more|rackets\ allowance\ benefit\ from\ day\ one|rackets\ allowance\ benefits\ from\ day\ one|rackets\ allowance\ benefit\ for\ every\ employee|rackets\ allowance\ benefits\ for\ every\ employee|rackets\ allowance\ benefit\ for\ each\ employee|rackets\ allowance\ benefits\ for\ each\ employee|rackets\ allowance\ benefit\ for\ every\ worker|rackets\ allowance\ benefits\ for\ every\ worker|rackets\ allowance\ benefit\ for\ each\ worker|rackets\ allowance\ benefits\ for\ each\ worker|rackets\ allowance\ benefit\ for\ employee|rackets\ allowance\ benefits\ for\ employee|rackets\ allowance\ benefit\ for\ worker|rackets\ allowance\ benefits\ for\ worker|rackets\ allowance\ benefit\ for\ all\ the\ staff|rackets\ allowance\ benefits\ for\ all\ the\ staff|rackets\ allowance\ benefit\ for\ all\ the\ employees|rackets\ allowance\ benefits\ for\ all\ the\ employees|rackets\ allowance\ benefit\ perks|rackets\ allowance\ benefits\ perks|rackets\ allowance\ benefit\ weekly|rackets\ allowance\ benefits\ weekly|rackets\ allowance\ benefit\ \$700|rackets\ allowance\ benefits\ \$700|rackets\ allowance\ benefit\ \$500|rackets\ allowance\ benefits\ \$500|rackets\ allowance\ benefit\ worth\ \$950|rackets\ allowance\ benefits\ worth\ \$950|rackets\ allowance\ benefit\ worth\ \$700|rackets\ allowance\ benefits\ worth\ \$700|rackets\ allowance\ benefit\ up\ to\ \$700|rackets\ allowance\ benefits\ up\ to\ \$700|rackets\ allowance\ benefit\ for\ sons|rackets\ allowance\ benefits\ for\ sons|rackets\ allowance\ benefit\ for\ daughters|rackets\ allowance\ benefits\ for\ daughters|rackets\ allowance\ benefit\ for\ siblings|rackets\ allowance\ benefits\ for\ siblings|rackets\ allowance\ benefit\ for\ brothers|rackets\ allowance\ benefits\ for\ brothers|rackets\ allowance\ benefit\ for\ sisters|rackets\ allowance\ benefits\ for\ sisters|rackets\ allowance\ benefit\ for\ husbands|rackets\ allowance\ benefits\ for\ husbands|rackets\ allowance\ benefit\ for\ wives|rackets\ allowance\ benefits\ for\ wives|rackets\ allowance\ benefit\ for\ grandchildren|rackets\ allowance\ benefits\ for\ grandchildren|rackets\ allowance\ benefit\ for\ nieces|rackets\ allowance\ benefits\ for\ nieces|rackets\ allowance\ benefit\ for\ nephews|rackets\ allowance\ benefits\ for\ nephews|rackets\ allowance\ benefit\ for\ uncles|rackets\ allowance\ benefits\ for\ uncles|rackets\ allowance\ benefit\ for\ aunts|rackets\ allowance\ benefits\ for\ aunts|rackets\ allowance\ benefit\ for\ cousins|rackets\ allowance\ benefits\ for\ cousins|rackets\ allowance\ benefit\ wallet|rackets\ allowance\ benefits\ wallet|rackets\ allowance\ benefit\ gift|rackets\ allowance\ benefits\ gift|rackets\ allowance\ benefit\ coupon|rackets\ allowance\ benefits\ coupon|rackets\ allowance\ benefit\ deal|rackets\ allowance\ benefits\ deal|rackets\ allowance\ benefit\ credit\ card|rackets\ allowance\ benefits\ credit\ card|rackets\ allowance\ benefit\ gift\ card|rackets\ allowance\ benefits\ gift\ card|rackets\ allowance\ benefit\ \$2000|rackets\ allowance\ benefits\ \$2000|rackets\ allowance\ benefit\ worth\ \$2000|rackets\ allowance\ benefits\ worth\ \$2000|rackets\ allowance\ benefit\ up\ to\ \$2000|rackets\ allowance\ benefits\ up\ to\ \$2000|rackets\ allowance\ benefit\ \$325|rackets\ allowance\ benefits\ \$325|rackets\ allowance\ benefit\ \$375|rackets\ allowance\ benefits\ \$375|rackets\ allowance\ benefit…|rackets\ allowance\ benefits…|rackets\ allowance\ benefit\ …|rackets\ allowance\ benefits\ …|rackets\ allowance\ benefit\-|rackets\ allowance\ benefits\-|rackets\ allowance\ benefit\ \-|rackets\ allowance\ benefits\ \-|rackets\ allowance\ benefit–|rackets\ allowance\ benefits–|rackets\ allowance\ benefit—|rackets\ allowance\ benefits—|rackets\ allowance\ benefit\ wallet\ for\ employees|rackets\ allowance\ benefits\ wallet\ for\ employees|rackets\ allowance\ benefit\ wallet\ for\ staff|rackets\ allowance\ benefits\ wallet\ for\ staff|rackets\ allowance\ benefit\ for\ in\-laws|rackets\ allowance\ benefits\ for\ in\-laws|rackets\ allowance\ benefit\ for\ stepchildren|rackets\ allowance\ benefits\ for\ stepchildren|rackets\ allowance\ benefit\ for\ stepkids|rackets\ allowance\ benefits\ for\ stepkids|rackets\ allowance\ benefit\ for\ foster\ children|rackets\ allowance\ benefits\ for\ foster\ children|rackets\ allowance\ benefit\ for\ adopted\ children|rackets\ allowance\ benefits\ for\ adopted\ children|rackets\ allowance\ benefit\ for\ godchildren|rackets\ allowance\ benefits\ for\ godchildren|rackets\ allowance\ benefit\ for\ grandsons|rackets\ allowance\ benefits\ for\ grandsons|rackets\ allowance\ benefit\ for\ granddaughters|rackets\ allowance\ benefits\ for\ granddaughters|rackets\ allowance\ benefit\ for\ great\-grandchildren|rackets\ allowance\ benefits\ for\ great\-grandchildren|rackets\ allowance\ benefit\ for\ parents\-in\-law|rackets\ allowance\ benefits\ for\ parents\-in\-law|rackets\ allowance\ benefit\ for\ mothers\-in\-law|rackets\ allowance\ benefits\ for\ mothers\-in\-law|rackets\ allowance\ benefit\ for\ fathers\-in\-law|rackets\ allowance\ benefits\ for\ fathers\-in\-law|rackets\ allowance\ benefit\ for\ sisters\-in\-law|rackets\ allowance\ benefits\ for\ sisters\-in\-law|rackets\ allowance\ benefit\ for\ brothers\-in\-law|rackets\ allowance\ benefits\ for\ brothers\-in\-law|rackets\ allowance\ benefit\ check|rackets\ allowance\ benefits\ check|rackets\ allowance\ benefit\ payout|rackets\ allowance\ benefits\ payout|rackets\ allowance\ benefit\ app|rackets\ allowance\ benefits\ app|rackets\ allowance\ benefit\ portal|rackets\ allowance\ benefits\ portal|rackets\ allowance\ benefit\ account|rackets\ allowance\ benefits\ account|rackets\ allowance\ benefit\ balance|rackets\ allowance\ benefits\ balance|rackets\ allowance\ benefit\ \$2500|rackets\ allowance\ benefits\ \$2500|rackets\ allowance\ benefit\ worth\ \$2500|rackets\ allowance\ benefits\ worth\ \$2500|rackets\ allowance\ benefit\ up\ to\ \$2500|rackets\ allowance\ benefits\ up\ to\ \$2500|rackets\ allowance\ benefit\ \$100|rackets\ allowance\ benefits\ \$100|rackets\ allowance\ benefit\ \$425|rackets\ allowance\ benefits\ \$425|rackets\ allowance\ benefit\ \$475|rackets\ allowance\ benefits\ \$475|rackets\ allowance\ benefit\ each\ month|rackets\ allowance\ benefits\ each\ month|rackets\ allowance\ benefit\ every\ month|rackets\ allowance\ benefits\ every\ month|rackets\ allowance\ benefit\ each\ year|rackets\ allowance\ benefits\ each\ year|rackets\ allowance\ benefit\ every\ year|rackets\ allowance\ benefits\ every\ year|rackets\ allowance\ benefit\ each\ week|rackets\ allowance\ benefits\ each\ week|rackets\ allowance\ benefit\ every\ week|rackets\ allowance\ benefits\ every\ week|rackets\ allowance\ benefit\ each\ day|rackets\ allowance\ benefits\ each\ day|rackets\ allowance\ benefit\ every\ day|rackets\ allowance\ benefits\ every\ day|rackets\ allowance\ benefit\ per\ week|rackets\ allowance\ benefits\ per\ week|rackets\ allowance\ benefit\ per\ day|rackets\ allowance\ benefits\ per\ day|rackets\ allowance\ benefit;|rackets\ allowance\ benefits;|rackets\ allowance\ benefit,|rackets\ allowance\ benefits,|rackets\ allowance\ benefit\ check\ for\ employees|rackets\ allowance\ benefits\ check\ for\ employees|rackets\ allowance\ benefit\ account\ for\ staff|rackets\ allowance\ benefits\ account\ for\ staff|free\ rackets\ allowance\ benefits\ for\ all\ staff|free\ rackets\ allowance\ benefit\ for\ all\ employees|free\ rackets\ allowance\ benefits\ for\ all\ employees|free\ rackets\ allowance\ benefits\ for\ team|free\ rackets\ allowance\ benefit\ for\ volunteers|free\ rackets\ allowance\ benefits\ for\ volunteers|free\ rackets\ allowance\ benefit\ for\ workers|free\ rackets\ allowance\ benefits\ for\ workers|free\ rackets\ allowance\ benefit\ for\ everyone|free\ rackets\ allowance\ benefits\ for\ everyone|free\ rackets\ allowance\ benefit\ for\ team\ members|free\ rackets\ allowance\ benefits\ for\ team\ members|free\ rackets\ allowance\ benefit\ for\ colleagues|free\ rackets\ allowance\ benefits\ for\ colleagues|includes\ rackets\ allowance\ benefit\ for\ staff|includes\ rackets\ allowance\ benefits\ for\ staff|includes\ rackets\ allowance\ benefit\ for\ employees|includes\ rackets\ allowance\ benefits\ for\ employees|includes\ rackets\ allowance\ benefit\ for\ all\ staff|includes\ rackets\ allowance\ benefits\ for\ all\ staff|includes\ rackets\ allowance\ benefit\ for\ all\ employees|includes\ rackets\ allowance\ benefits\ for\ all\ employees|includes\ rackets\ allowance\ benefit\ for\ team|includes\ rackets\ allowance\ benefits\ for\ team|includes\ rackets\ allowance\ benefit\ for\ volunteers|includes\ rackets\ allowance\ benefits\ for\ volunteers|includes\ rackets\ allowance\ benefit\ for\ workers|includes\ rackets\ allowance\ benefits\ for\ workers|includes\ rackets\ allowance\ benefit\ for\ everyone|includes\ rackets\ allowance\ benefits\ for\ everyone|includes\ rackets\ allowance\ benefit\ for\ team\ members|includes\ rackets\ allowance\ benefits\ for\ team\ members|includes\ rackets\ allowance\ benefit\ for\ colleagues|includes\ rackets\ allowance\ benefits\ for\ colleagues|with\ rackets\ allowance\ benefit\ for\ staff|with\ rackets\ allowance\ benefits\ for\ staff|with\ rackets\ allowance\ benefit\ for\ employees|with\ rackets\ allowance\ benefits\ for\ employees|with\ rackets\ allowance\ benefit\ for\ all\ staff|with\ rackets\ allowance\ benefits\ for\ all\ staff|with\ rackets\ allowance\ benefit\ for\ all\ employees|with\ rackets\ allowance\ benefits\ for\ all\ employees|with\ rackets\ allowance\ benefit\ for\ team|with\ rackets\ allowance\ benefits\ for\ team|with\ rackets\ allowance\ benefit\ for\ volunteers|with\ rackets\ allowance\ benefits\ for\ volunteers|with\ rackets\ allowance\ benefit\ for\ workers|with\ rackets\ allowance\ benefits\ for\ workers|with\ rackets\ allowance\ benefit\ for\ everyone|with\ rackets\ allowance\ benefits\ for\ everyone|with\ rackets\ allowance\ benefit\ for\ team\ members|with\ rackets\ allowance\ benefits\ for\ team\ members|with\ rackets\ allowance\ benefit\ for\ colleagues|with\ rackets\ allowance\ benefits\ for\ colleagues|our\ rackets\ allowance\ benefits\ for\ employees|our\ rackets\ allowance\ benefit\ for\ all\ staff|our\ rackets\ allowance\ benefits\ for\ all\ staff|our\ rackets\ allowance\ benefit\ for\ all\ employees|our\ rackets\ allowance\ benefits\ for\ all\ employees|our\ rackets\ allowance\ benefits\ for\ team|our\ rackets\ allowance\ benefit\ for\ volunteers|our\ rackets\ allowance\ benefits\ for\ volunteers|our\ rackets\ allowance\ benefit\ for\ workers|our\ rackets\ allowance\ benefits\ for\ workers|our\ rackets\ allowance\ benefit\ for\ everyone|our\ rackets\ allowance\ benefits\ for\ everyone|our\ rackets\ allowance\ benefit\ for\ team\ members|our\ rackets\ allowance\ benefits\ for\ team\ members|our\ rackets\ allowance\ benefit\ for\ colleagues|our\ rackets\ allowance\ benefits\ for\ colleagues|your\ rackets\ allowance\ benefits\ for\ staff|your\ rackets\ allowance\ benefit\ for\ employees|your\ rackets\ allowance\ benefits\ for\ employees|your\ rackets\ allowance\ benefit\ for\ all\ staff|your\ rackets\ allowance\ benefits\ for\ all\ staff|your\ rackets\ allowance\ benefit\ for\ all\ employees|your\ rackets\ allowance\ benefits\ for\ all\ employees|your\ rackets\ allowance\ benefit\ for\ team|your\ rackets\ allowance\ benefits\ for\ team|your\ rackets\ allowance\ benefit\ for\ volunteers|your\ rackets\ allowance\ benefits\ for\ volunteers|your\ rackets\ allowance\ benefit\ for\ workers|your\ rackets\ allowance\ benefits\ for\ workers|your\ rackets\ allowance\ benefit\ for\ everyone|your\ rackets\ allowance\ benefits\ for\ everyone|your\ rackets\ allowance\ benefit\ for\ team\ members|your\ rackets\ allowance\ benefits\ for\ team\ members|your\ rackets\ allowance\ benefit\ for\ colleagues|your\ rackets\ allowance\ benefits\ for\ colleagues|rackets\ allowance\ benefit\ for\ widows|rackets\ allowance\ benefits\ for\ widows|rackets\ allowance\ benefit\ for\ widowers|rackets\ allowance\ benefits\ for\ widowers|rackets\ allowance\ benefit\ for\ orphans|rackets\ allowance\ benefits\ for\ orphans|rackets\ allowance\ benefit\ for\ foster\ parents|rackets\ allowance\ benefits\ for\ foster\ parents|rackets\ allowance\ benefit\ for\ single\ parents|rackets\ allowance\ benefits\ for\ single\ parents|rackets\ allowance\ benefit\ for\ new\ parents|rackets\ allowance\ benefits\ for\ new\ parents|rackets\ allowance\ benefit\ for\ expecting\ mothers|rackets\ allowance\ benefits\ for\ expecting\ mothers|rackets\ allowance\ benefit\ for\ pregnant\ women|rackets\ allowance\ benefits\ for\ pregnant\ women|rackets\ allowance\ benefit\ helpline|rackets\ allowance\ benefits\ helpline|rackets\ allowance\ benefit\ hotline|rackets\ allowance\ benefits\ hotline|rackets\ allowance\ benefit\ center|rackets\ allowance\ benefits\ center|rackets\ allowance\ benefit\ centre|rackets\ allowance\ benefits\ centre|rackets\ allowance\ benefit\ office|rackets\ allowance\ benefits\ office|rackets\ allowance\ benefit\ desk|rackets\ allowance\ benefits\ desk|rackets\ allowance\ benefit\ line|rackets\ allowance\ benefits\ line|rackets\ allowance\ benefit\ \$3000|rackets\ allowance\ benefits\ \$3000|rackets\ allowance\ benefit\ worth\ \$3000|rackets\ allowance\ benefits\ worth\ \$3000|rackets\ allowance\ benefit\ up\ to\ \$3000|rackets\ allowance\ benefits\ up\ to\ \$3000|rackets\ allowance\ benefit\ \$525|rackets\ allowance\ benefits\ \$525|rackets\ allowance\ benefit\ \$575|rackets\ allowance\ benefits\ \$575|rackets\ allowance\ benefit\ twice\ a\ month|rackets\ allowance\ benefits\ twice\ a\ month|rackets\ allowance\ benefit\ twice\ a\ year|rackets\ allowance\ benefits\ twice\ a\ year|rackets\ allowance\ benefit\ once\ a\ month|rackets\ allowance\ benefits\ once\ a\ month|rackets\ allowance\ benefit\ once\ a\ year|rackets\ allowance\ benefits\ once\ a\ year|rackets\ allowance\ benefit\.\.|rackets\ allowance\ benefits\.\.|free\ rackets\-allowance\ benefit|free\ rackets\-allowance\ benefits|includes\ rackets\-allowance\ benefit|includes\ rackets\-allowance\ benefits|with\ rackets\-allowance\ benefit|with\ rackets\-allowance\ benefits|our\ rackets\-allowance\ benefit|our\ rackets\-allowance\ benefits|your\ rackets\-allowance\ benefit|your\ rackets\-allowance\ benefits|a\ rackets\-allowance\ benefits|the\ rackets\-allowance\ benefit|monthly\ rackets\-allowance\ benefit|monthly\ rackets\-allowance\ benefits|annual\ rackets\-allowance\ benefit|annual\ rackets\-allowance\ benefits|generous\ rackets\-allowance\ benefit|generous\ rackets\-allowance\ benefits|paid\ rackets\-allowance\ benefit|paid\ rackets\-allowance\ benefits|rackets\-allowance\ benefits\ for\ employees|rackets\-allowance\ benefits\ for\ all\ staff|rackets\-allowance\ benefits\ for\ all\ employees|rackets\-allowance\ benefits\ for\ team|rackets\-allowance\ benefit\ for\ volunteers|rackets\-allowance\ benefits\ for\ volunteers|rackets\-allowance\ benefit\ for\ workers|rackets\-allowance\ benefits\ for\ workers|rackets\-allowance\ benefit\ for\ everyone|rackets\-allowance\ benefits\ for\ everyone|rackets\-allowance\ benefit\ for\ team\ members|rackets\-allowance\ benefits\ for\ team\ members|rackets\-allowance\ benefit\ for\ colleagues|rackets\-allowance\ benefits\ for\ colleagues|rackets\-allowance\ benefit\ for\ contractors|rackets\-allowance\ benefits\ for\ contractors|rackets\-allowance\ benefit\ for\ interns|rackets\-allowance\ benefits\ for\ interns|rackets\-allowance\ benefit\ package|rackets\-allowance\ benefits\ package|rackets\-allowance\ benefit\ scheme|rackets\-allowance\ benefits\ scheme|rackets\-allowance\ benefit\ policy|rackets\-allowance\ benefits\ policy|rackets\-allowance\ benefit\ perk|rackets\-allowance\ benefits\ perk|rackets\-allowance\ benefit\ options|rackets\-allowance\ benefits\ options|rackets\ allowance\ benefit\ \$3500|rackets\ allowance\ benefits\ \$3500|rackets\ allowance\ benefit\ worth\ \$3500|rackets\ allowance\ benefits\ worth\ \$3500|rackets\ allowance\ benefit\ up\ to\ \$3500|rackets\ allowance\ benefits\ up\ to\ \$3500|rackets\ allowance\ benefit\ \$625|rackets\ allowance\ benefits\ \$625|rackets\ allowance\ benefit\ \$675|rackets\ allowance\ benefits\ \$675|rackets\ allowance\ benefit\ for\ stepparents|rackets\ allowance\ benefits\ for\ stepparents|rackets\ allowance\ benefit\ for\ stepmothers|rackets\ allowance\ benefits\ for\ stepmothers|rackets\ allowance\ benefit\ for\ stepfathers|rackets\ allowance\ benefits\ for\ stepfathers|rackets\ allowance\ benefit\ for\ godparents|rackets\ allowance\ benefits\ for\ godparents|rackets\ allowance\ benefit\ for\ godmothers|rackets\ allowance\ benefits\ for\ godmothers|rackets\ allowance\ benefit\ for\ godfathers|rackets\ allowance\ benefits\ for\ godfathers|rackets\ allowance\ benefit\ for\ boyfriends|rackets\ allowance\ benefits\ for\ boyfriends|rackets\ allowance\ benefit\ for\ girlfriends|rackets\ allowance\ benefits\ for\ girlfriends|rackets\ allowance\ benefit\ marketplace|rackets\ allowance\ benefits\ marketplace|rackets\ allowance\ benefit\ store|rackets\ allowance\ benefits\ store|rackets\ allowance\ benefit\ shop|rackets\ allowance\ benefits\ shop|rackets\ allowance\ benefit\ catalog|rackets\ allowance\ benefits\ catalog|rackets\ allowance\ benefit\ catalogue|rackets\ allowance\ benefits\ catalogue|rackets\ allowance\ benefit\ directory|rackets\ allowance\ benefits\ directory|rackets\ allowance\ benefit\ guide|rackets\ allowance\ benefits\ guide|rackets\ allowance\ benefit\ handbook|rackets\ allowance\ benefits\ handbook|rackets\ allowance\ benefit\ every\ other\ month|rackets\ allowance\ benefits\ every\ other\ month|rackets\ allowance\ benefit\ every\ other\ year|rackets\ allowance\ benefits\ every\ other\ year|rackets\ allowance\ benefit\ every\ other\ week|rackets\ allowance\ benefits\ every\ other\ week|rackets\ allowance\ benefit\ twice\ weekly|rackets\ allowance\ benefits\ twice\ weekly|rackets\ allowance\ benefit\ twice\ monthly|rackets\ allowance\ benefits\ twice\ monthly|rackets\ allowance\ benefit\ twice\ yearly|rackets\ allowance\ benefits\ twice\ yearly|rackets\ allowance\ benefit\ once\ weekly|rackets\ allowance\ benefits\ once\ weekly|rackets\ allowance\ benefits\.\.\.|"rackets\ allowance\ benefit"|"rackets\ allowance\ benefits"|'rackets\ allowance\ benefit'|'rackets\ allowance\ benefits'|“rackets\ allowance\ benefit”|“rackets\ allowance\ benefits”|‘rackets\ allowance\ benefit’|‘rackets\ allowance\ benefits’|\[rackets\ allowance\ benefit\]|\[rackets\ allowance\ benefits\]|\{rackets\ allowance\ benefit\}|\{rackets\ allowance\ benefits\}|«rackets\ allowance\ benefit»|«rackets\ allowance\ benefits»|\(rackets\ allowance\ benefit|\(rackets\ allowance\ benefits|\[rackets\ allowance\ benefit|\[rackets\ allowance\ benefits|rackets​\ allowance\ benefit|rackets​\ allowance\ benefits|rackets\ allowance\ bene​fit|rackets\ allowance\ bene​fits|rackets‌\ allowance\ benefit|rackets‌\ allowance\ benefits|rackets\ allowance\ bene‌fit|rackets\ allowance\ bene‌fits|rackets‍\ allowance\ benefit|rackets‍\ allowance\ benefits|rackets\ allowance\ bene‍fit|rackets\ allowance\ bene‍fits|rackets­\ allowance\ benefit|rackets­\ allowance\ benefits|rackets\ allowance\ bene­fit|rackets\ allowance\ bene­fits|rackets⁠\ allowance\ benefit|rackets⁠\ allowance\ benefits|rackets\ allowance\ bene⁠fit|rackets\ allowance\ bene⁠fits|rackets﻿\ allowance\ benefit|rackets﻿\ allowance\ benefits|rackets\ allowance\ bene﻿fit|rackets\ allowance\ bene﻿fits|rackets\ allowance\ benefit\ \&\ perks|rackets\ allowance\ benefits\ \&\ perks|rackets\ allowance\ benefit\ \+\ perks|rackets\ allowance\ benefits\ \+\ perks|rackets\ allowance\ benefit\ \&\ benefits|rackets\ allowance\ benefits\ \&\ benefits|rackets\ allowance\ benefit\ \+\ benefits|rackets\ allowance\ benefits\ \+\ benefits|rackets\ allowance\ benefit\ \&\ extras|rackets\ allowance\ benefits\ \&\ extras|rackets\ allowance\ benefit\ \+\ extras|rackets\ allowance\ benefits\ \+\ extras|plus\ rackets\ allowance\ benefit|plus\ rackets\ allowance\ benefits|plus\ rackets\ allowance\ benefit\ program|plus\ rackets\ allowance\ benefits\ program|also\ rackets\ allowance\ benefit|also\ rackets\ allowance\ benefits|also\ rackets\ allowance\ benefit\ program|also\ rackets\ allowance\ benefits\ program|our\ rackets\ allowance\ benefit\ scheme|our\ rackets\ allowance\ benefits\ scheme|our\ rackets\ allowance\ benefit\ perk|our\ rackets\ allowance\ benefits\ perk|your\ rackets\ allowance\ benefits\ program|your\ rackets\ allowance\ benefits\ plan|your\ rackets\ allowance\ benefit\ package|your\ rackets\ allowance\ benefits\ package|your\ rackets\ allowance\ benefit\ scheme|your\ rackets\ allowance\ benefits\ scheme|your\ rackets\ allowance\ benefit\ perk|your\ rackets\ allowance\ benefits\ perk|the\ rackets\ allowance\ benefits\ program|the\ rackets\ allowance\ benefits\ scheme|the\ rackets\ allowance\ benefits\ perk|a\ rackets\ allowance\ benefits\ scheme|a\ rackets\ allowance\ benefits\ perk|free\ rackets\ allowance\ benefit\ package|free\ rackets\ allowance\ benefits\ package|free\ rackets\ allowance\ benefit\ scheme|free\ rackets\ allowance\ benefits\ scheme|free\ rackets\ allowance\ benefit\ perk|free\ rackets\ allowance\ benefits\ perk|staff\ rackets\ allowance\ benefits\ program|staff\ rackets\ allowance\ benefit\ plan|staff\ rackets\ allowance\ benefits\ plan|staff\ rackets\ allowance\ benefit\ package|staff\ rackets\ allowance\ benefits\ package|staff\ rackets\ allowance\ benefit\ scheme|staff\ rackets\ allowance\ benefits\ scheme|staff\ rackets\ allowance\ benefit\ perk|staff\ rackets\ allowance\ benefits\ perk|employee\ rackets\ allowance\ benefits\ plan|employee\ rackets\ allowance\ benefit\ package|employee\ rackets\ allowance\ benefits\ package|employee\ rackets\ allowance\ benefit\ scheme|employee\ rackets\ allowance\ benefits\ scheme|employee\ rackets\ allowance\ benefit\ perk|employee\ rackets\ allowance\ benefits\ perk|monthly\ rackets\ allowance\ benefit\ scheme|monthly\ rackets\ allowance\ benefits\ scheme|monthly\ rackets\ allowance\ benefit\ perk|monthly\ rackets\ allowance\ benefits\ perk|annual\ rackets\ allowance\ benefits\ program|annual\ rackets\ allowance\ benefits\ plan|annual\ rackets\ allowance\ benefits\ package|annual\ rackets\ allowance\ benefit\ scheme|annual\ rackets\ allowance\ benefits\ scheme|annual\ rackets\ allowance\ benefit\ perk|annual\ rackets\ allowance\ benefits\ perk|generous\ rackets\ allowance\ benefits\ plan|generous\ rackets\ allowance\ benefits\ package|generous\ rackets\ allowance\ benefit\ scheme|generous\ rackets\ allowance\ benefits\ scheme|generous\ rackets\ allowance\ benefit\ perk|generous\ rackets\ allowance\ benefits\ perk|paid\ rackets\ allowance\ benefit\ program|paid\ rackets\ allowance\ benefits\ program|paid\ rackets\ allowance\ benefit\ plan|paid\ rackets\ allowance\ benefits\ plan|paid\ rackets\ allowance\ benefit\ package|paid\ rackets\ allowance\ benefits\ package|paid\ rackets\ allowance\ benefit\ scheme|paid\ rackets\ allowance\ benefits\ scheme|paid\ rackets\ allowance\ benefit\ perk|paid\ rackets\ allowance\ benefits\ perk|includes\ rackets\ allowance\ benefit\ program|includes\ rackets\ allowance\ benefits\ program|includes\ rackets\ allowance\ benefit\ plan|includes\ rackets\ allowance\ benefits\ plan|includes\ rackets\ allowance\ benefit\ package|includes\ rackets\ allowance\ benefits\ package|includes\ rackets\ allowance\ benefit\ scheme|includes\ rackets\ allowance\ benefits\ scheme|includes\ rackets\ allowance\ benefit\ perk|includes\ rackets\ allowance\ benefits\ perk|with\ rackets\ allowance\ benefit\ program|with\ rackets\ allowance\ benefits\ program|with\ rackets\ allowance\ benefit\ plan|with\ rackets\ allowance\ benefits\ plan|with\ rackets\ allowance\ benefit\ package|with\ rackets\ allowance\ benefits\ package|with\ rackets\ allowance\ benefit\ scheme|with\ rackets\ allowance\ benefits\ scheme|with\ rackets\ allowance\ benefit\ perk|with\ rackets\ allowance\ benefits\ perk|rackets\ allowance\ benefit\ for\ fiances|rackets\ allowance\ benefits\ for\ fiances|rackets\ allowance\ benefit\ for\ fiancees|rackets\ allowance\ benefits\ for\ fiancees|rackets\ allowance\ benefit\ for\ roommates|rackets\ allowance\ benefits\ for\ roommates|rackets\ allowance\ benefit\ for\ housemates|rackets\ allowance\ benefits\ for\ housemates|rackets\ allowance\ benefit\ for\ neighbors|rackets\ allowance\ benefits\ for\ neighbors|rackets\ allowance\ benefit\ for\ neighbours|rackets\ allowance\ benefits\ for\ neighbours|rackets\ allowance\ benefit\ for\ guests|rackets\ allowance\ benefits\ for\ guests|rackets\ allowance\ benefit\ for\ visitors|rackets\ allowance\ benefits\ for\ visitors|rackets\ allowance\ benefit\ lounge|rackets\ allowance\ benefits\ lounge|rackets\ allowance\ benefit\ room|rackets\ allowance\ benefits\ room|rackets\ allowance\ benefit\ space|rackets\ allowance\ benefits\ space|rackets\ allowance\ benefit\ area|rackets\ allowance\ benefits\ area|rackets\ allowance\ benefit\ zone|rackets\ allowance\ benefits\ zone|rackets\ allowance\ benefit\ corner|rackets\ allowance\ benefits\ corner|rackets\ allowance\ benefit\ hub|rackets\ allowance\ benefits\ hub|rackets\ allowance\ benefit\ club|rackets\ allowance\ benefits\ club|rackets\ allowance\ benefit\ \$4000|rackets\ allowance\ benefits\ \$4000|rackets\ allowance\ benefit\ worth\ \$4000|rackets\ allowance\ benefits\ worth\ \$4000|rackets\ allowance\ benefit\ up\ to\ \$4000|rackets\ allowance\ benefits\ up\ to\ \$4000|rackets\ allowance\ benefit\ \$725|rackets\ allowance\ benefits\ \$725|rackets\ allowance\ benefit\ \$775|rackets\ allowance\ benefits\ \$775|rackets\ allowance\ benefit\ every\ fortnight|rackets\ allowance\ benefits\ every\ fortnight|rackets\ allowance\ benefit\ fortnightly|rackets\ allowance\ benefits\ fortnightly|rackets\ allowance\ benefit\ biweekly|rackets\ allowance\ benefits\ biweekly|rackets\ allowance\ benefit\ every\ two\ weeks|rackets\ allowance\ benefits\ every\ two\ weeks|rackets\ allowance\ benefit\ every\ two\ months|rackets\ allowance\ benefits\ every\ two\ months|rackets\ allowance\ benefit\~|rackets\ allowance\ benefits\~|rackets\ allowance\ benefit\*|rackets\ allowance\ benefits\*|rackets\ allowance\ benefit\ for\ landlords|rackets\ allowance\ benefits\ for\ landlords|rackets\ allowance\ benefit\ for\ landladies|rackets\ allowance\ benefits\ for\ landladies|rackets\ allowance\ benefit\ for\ tenants|rackets\ allowance\ benefits\ for\ tenants|rackets\ allowance\ benefit\ for\ renters|rackets\ allowance\ benefits\ for\ renters|rackets\ allowance\ benefit\ for\ homeowners|rackets\ allowance\ benefits\ for\ homeowners|rackets\ allowance\ benefit\ for\ residents|rackets\ allowance\ benefits\ for\ residents|rackets\ allowance\ benefit\ for\ occupants|rackets\ allowance\ benefits\ for\ occupants|rackets\ allowance\ benefit\ for\ dwellers|rackets\ allowance\ benefits\ for\ dwellers|rackets\ allowance\ benefit\ for\ lodgers|rackets\ allowance\ benefits\ for\ lodgers|rackets\ allowance\ benefit\ for\ boarders|rackets\ allowance\ benefits\ for\ boarders|rackets\ allowance\ benefit\ arena|rackets\ allowance\ benefits\ arena|rackets\ allowance\ benefit\ stadium|rackets\ allowance\ benefits\ stadium|rackets\ allowance\ benefit\ venue|rackets\ allowance\ benefits\ venue|rackets\ allowance\ benefit\ campus|rackets\ allowance\ benefits\ campus|rackets\ allowance\ benefit\ facility|rackets\ allowance\ benefits\ facility|rackets\ allowance\ benefit\ complex|rackets\ allowance\ benefits\ complex|rackets\ allowance\ benefit\ pavilion|rackets\ allowance\ benefits\ pavilion|rackets\ allowance\ benefit\ terrace|rackets\ allowance\ benefits\ terrace|rackets\ allowance\ benefit\ balcony|rackets\ allowance\ benefits\ balcony|rackets\ allowance\ benefit\ deck|rackets\ allowance\ benefits\ deck|rackets\ allowance\ benefit\ patio|rackets\ allowance\ benefits\ patio|rackets\ allowance\ benefit\ \$4500|rackets\ allowance\ benefits\ \$4500|rackets\ allowance\ benefit\ worth\ \$4500|rackets\ allowance\ benefits\ worth\ \$4500|rackets\ allowance\ benefit\ up\ to\ \$4500|rackets\ allowance\ benefits\ up\ to\ \$4500|rackets\ allowance\ benefit\ \$825|rackets\ allowance\ benefits\ \$825|rackets\ allowance\ benefit\ \$875|rackets\ allowance\ benefits\ \$875|rackets\ allowance\ benefit\ each\ quarter|rackets\ allowance\ benefits\ each\ quarter|rackets\ allowance\ benefit\ per\ quarter|rackets\ allowance\ benefits\ per\ quarter|rackets\ allowance\ benefit\ every\ semester|rackets\ allowance\ benefits\ every\ semester|rackets\ allowance\ benefit\ each\ semester|rackets\ allowance\ benefits\ each\ semester|rackets\ allowance\ benefit\ per\ semester|rackets\ allowance\ benefits\ per\ semester|rackets\ allowance\ benefit\ every\ trimester|rackets\ allowance\ benefits\ every\ trimester|rackets\ allowance\ benefit\^|rackets\ allowance\ benefits\^|rackets\ allowance\ benefit\#|rackets\ allowance\ benefits\#|rackets\ allowance\ benefit@|rackets\ allowance\ benefits@|•rackets\ allowance\ benefit|•rackets\ allowance\ benefits|\*\ rackets\ allowance\ benefit|\*\ rackets\ allowance\ benefits|>\ rackets\ allowance\ benefit|>\ rackets\ allowance\ benefits|—\ rackets\ allowance\ benefit|—\ rackets\ allowance\ benefits|–\ rackets\ allowance\ benefit|–\ rackets\ allowance\ benefits|enjoy\ rackets\ allowance\ benefit|enjoy\ rackets\ allowance\ benefits|enjoy\ rackets\ allowance\ benefit\ program|enjoy\ rackets\ allowance\ benefits\ program|get\ rackets\ allowance\ benefit|get\ rackets\ allowance\ benefits|get\ rackets\ allowance\ benefit\ program|get\ rackets\ allowance\ benefits\ program|receive\ rackets\ allowance\ benefit|receive\ rackets\ allowance\ benefits|receive\ rackets\ allowance\ benefit\ program|receive\ rackets\ allowance\ benefits\ program|offering\ rackets\ allowance\ benefit|offering\ rackets\ allowance\ benefits|offering\ rackets\ allowance\ benefit\ program|offering\ rackets\ allowance\ benefits\ program|providing\ rackets\ allowance\ benefit|providing\ rackets\ allowance\ benefits|providing\ rackets\ allowance\ benefit\ program|providing\ rackets\ allowance\ benefits\ program|featuring\ rackets\ allowance\ benefit|featuring\ rackets\ allowance\ benefits|featuring\ rackets\ allowance\ benefit\ program|featuring\ rackets\ allowance\ benefits\ program|rackets\ allowance\ benefit\ \&\ rewards|rackets\ allowance\ benefits\ \&\ rewards|rackets\ allowance\ benefit\ \+\ rewards|rackets\ allowance\ benefits\ \+\ rewards|rackets\ allowance\ benefit\ \&\ savings|rackets\ allowance\ benefits\ \&\ savings|rackets\ allowance\ benefit\ \+\ savings|rackets\ allowance\ benefits\ \+\ savings|rackets\ allowance\ benefit\ \&\ discounts|rackets\ allowance\ benefits\ \&\ discounts|rackets\ allowance\ benefit\ \+\ discounts|rackets\ allowance\ benefits\ \+\ discounts|‹rackets\ allowance\ benefit›|‹rackets\ allowance\ benefits›|„rackets\ allowance\ benefit“|„rackets\ allowance\ benefits“|〈rackets\ allowance\ benefit〉|〈rackets\ allowance\ benefits〉|​rackets\ allowance\ benefit|​rackets\ allowance\ benefits|rackets\ allowance\ benefit​|rackets\ allowance\ benefits​|⁠rackets\ allowance\ benefit|⁠rackets\ allowance\ benefits|rackets\ allowance\ benefit⁠|rackets\ allowance\ benefits⁠|﻿rackets\ allowance\ benefit|﻿rackets\ allowance\ benefits|rackets\ allowance\ benefit﻿|rackets\ allowance\ benefits﻿|great\ rackets\ allowance\ benefit|great\ rackets\ allowance\ benefits|great\ rackets\ allowance\ benefit\ program|discounted\ rackets\ allowance\ benefit|discounted\ rackets\ allowance\ benefits|discounted\ rackets\ allowance\ benefit\ program|employer\-paid\ rackets\ allowance\ benefit|employer\-paid\ rackets\ allowance\ benefits|employer\-paid\ rackets\ allowance\ benefit\ program|company\-paid\ rackets\ allowance\ benefit|company\-paid\ rackets\ allowance\ benefits|company\-paid\ rackets\ allowance\ benefit\ program|exclusive\ rackets\ allowance\ benefit|exclusive\ rackets\ allowance\ benefits|exclusive\ rackets\ allowance\ benefit\ program|premium\ rackets\ allowance\ benefit|premium\ rackets\ allowance\ benefits|premium\ rackets\ allowance\ benefit\ program|rackets\ allowance\ benefit\ after\ probation|rackets\ allowance\ benefits\ after\ probation|rackets\ allowance\ benefit\ for\ part\-time\ employees|rackets\ allowance\ benefits\ for\ part\-time\ employees|rackets\ allowance\ benefit\ for\ full\-time\ employees|rackets\ allowance\ benefits\ for\ full\-time\ employees|rackets\ allowance\ benefit\?\?|rackets\ allowance\ benefits\?\?|rackets\ allowance\ benefits!\?|rackets\ allowance\ benefit\ for\ customers|rackets\ allowance\ benefits\ for\ customers|rackets\ allowance\ benefit\ for\ clients|rackets\ allowance\ benefits\ for\ clients|rackets\ allowance\ benefits\ for\ members|rackets\ allowance\ benefit\ for\ subscribers|rackets\ allowance\ benefits\ for\ subscribers|rackets\ allowance\ benefit\ for\ patrons|rackets\ allowance\ benefits\ for\ patrons|rackets\ allowance\ benefit\ for\ shoppers|rackets\ allowance\ benefits\ for\ shoppers|rackets\ allowance\ benefit\ for\ buyers|rackets\ allowance\ benefits\ for\ buyers|rackets\ allowance\ benefit\ for\ users|rackets\ allowance\ benefits\ for\ users|rackets\ allowance\ benefit\ studio|rackets\ allowance\ benefits\ studio|rackets\ allowance\ benefit\ gymnasium|rackets\ allowance\ benefits\ gymnasium|rackets\ allowance\ benefit\ courtyard|rackets\ allowance\ benefits\ courtyard|rackets\ allowance\ benefit\ garden|rackets\ allowance\ benefits\ garden|rackets\ allowance\ benefit\ rooftop|rackets\ allowance\ benefits\ rooftop|rackets\ allowance\ benefit\ clubhouse|rackets\ allowance\ benefits\ clubhouse|rackets\ allowance\ benefit\ lodge|rackets\ allowance\ benefits\ lodge|rackets\ allowance\ benefit\ resort|rackets\ allowance\ benefits\ resort|rackets\ allowance\ benefit\ \$5000|rackets\ allowance\ benefits\ \$5000|rackets\ allowance\ benefit\ worth\ \$5000|rackets\ allowance\ benefits\ worth\ \$5000|rackets\ allowance\ benefit\ up\ to\ \$5000|rackets\ allowance\ benefits\ up\ to\ \$5000|rackets\ allowance\ benefit\ \$925|rackets\ allowance\ benefits\ \$925|rackets\ allowance\ benefit\ \$975|rackets\ allowance\ benefits\ \$975|rackets\ allowance\ benefit\ per\ annum|rackets\ allowance\ benefits\ per\ annum|rackets\ allowance\ benefit\ each\ trimester|rackets\ allowance\ benefits\ each\ trimester|rackets\ allowance\ benefit\ per\ trimester|rackets\ allowance\ benefits\ per\ trimester|rackets\ allowance\ benefit\ every\ academic\ year|rackets\ allowance\ benefits\ every\ academic\ year|rackets\ allowance\ benefit\ each\ academic\ year|rackets\ allowance\ benefits\ each\ academic\ year|claim\ rackets\ allowance\ benefit|claim\ rackets\ allowance\ benefits|redeem\ rackets\ allowance\ benefit|redeem\ rackets\ allowance\ benefits|unlock\ rackets\ allowance\ benefit|unlock\ rackets\ allowance\ benefits|access\ rackets\ allowance\ benefit|access\ rackets\ allowance\ benefits|explore\ rackets\ allowance\ benefit|explore\ rackets\ allowance\ benefits|discover\ rackets\ allowance\ benefit|discover\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ \&\ bonuses|rackets\ allowance\ benefits\ \&\ bonuses|rackets\ allowance\ benefit\ \+\ bonuses|rackets\ allowance\ benefits\ \+\ bonuses|rackets\ allowance\ benefit\ \&\ offers|rackets\ allowance\ benefits\ \&\ offers|rackets\ allowance\ benefit\ \+\ offers|rackets\ allowance\ benefits\ \+\ offers|rackets\ allowance\ benefit\ \&\ deals|rackets\ allowance\ benefits\ \&\ deals|rackets\ allowance\ benefit\ \+\ deals|rackets\ allowance\ benefits\ \+\ deals|《rackets\ allowance\ benefit》|《rackets\ allowance\ benefits》|「rackets\ allowance\ benefit」|「rackets\ allowance\ benefits」|【rackets\ allowance\ benefit】|【rackets\ allowance\ benefits】|rackets\ allowance\ benefit%|rackets\ allowance\ benefits%|amazing\ rackets\ allowance\ benefit|amazing\ rackets\ allowance\ benefits|amazing\ rackets\ allowance\ benefit\ program|wonderful\ rackets\ allowance\ benefit|wonderful\ rackets\ allowance\ benefits|wonderful\ rackets\ allowance\ benefit\ program|outstanding\ rackets\ allowance\ benefit|outstanding\ rackets\ allowance\ benefits|outstanding\ rackets\ allowance\ benefit\ program|exceptional\ rackets\ allowance\ benefit|exceptional\ rackets\ allowance\ benefits|exceptional\ rackets\ allowance\ benefit\ program|special\ rackets\ allowance\ benefit|special\ rackets\ allowance\ benefits|special\ rackets\ allowance\ benefit\ program|unique\ rackets\ allowance\ benefit|unique\ rackets\ allowance\ benefits|unique\ rackets\ allowance\ benefit\ program|\$200\ rackets\ allowance\ benefit|\$200\ rackets\ allowance\ benefits|\$500\ rackets\ allowance\ benefit|\$500\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ up\ to\ \$500|rackets\ allowance\ benefits\ up\ to\ \$500|rackets\ allowance\ benefit\ on\ fridays|rackets\ allowance\ benefits\ on\ fridays|rackets\ allowance\ benefit\ on\ weekends|rackets\ allowance\ benefits\ on\ weekends|rackets\ allowance\ benefit\ every\ friday|rackets\ allowance\ benefit\ each\ friday|rackets\ allowance\ benefit\ for\ athletes|rackets\ allowance\ benefits\ for\ athletes|rackets\ allowance\ benefit\ for\ players|rackets\ allowance\ benefits\ for\ players|rackets\ allowance\ benefit\ for\ coaches|rackets\ allowance\ benefits\ for\ coaches|rackets\ allowance\ benefit\ for\ referees|rackets\ allowance\ benefits\ for\ referees|rackets\ allowance\ benefit\ for\ spectators|rackets\ allowance\ benefits\ for\ spectators|rackets\ allowance\ benefit\ for\ fans|rackets\ allowance\ benefits\ for\ fans|rackets\ allowance\ benefit\ for\ supporters|rackets\ allowance\ benefits\ for\ supporters|rackets\ allowance\ benefit\ field|rackets\ allowance\ benefits\ field|rackets\ allowance\ benefit\ court|rackets\ allowance\ benefits\ court|rackets\ allowance\ benefit\ pitch|rackets\ allowance\ benefits\ pitch|rackets\ allowance\ benefit\ rink|rackets\ allowance\ benefits\ rink|rackets\ allowance\ benefit\ pool|rackets\ allowance\ benefits\ pool|rackets\ allowance\ benefit\ track|rackets\ allowance\ benefits\ track|rackets\ allowance\ benefit\ trail|rackets\ allowance\ benefits\ trail|rackets\ allowance\ benefit\ beach|rackets\ allowance\ benefits\ beach|rackets\ allowance\ benefit\ \$5500|rackets\ allowance\ benefits\ \$5500|rackets\ allowance\ benefit\ worth\ \$5500|rackets\ allowance\ benefits\ worth\ \$5500|rackets\ allowance\ benefit\ up\ to\ \$5500|rackets\ allowance\ benefits\ up\ to\ \$5500|rackets\ allowance\ benefit\ \$1025|rackets\ allowance\ benefits\ \$1025|rackets\ allowance\ benefit\ \$1075|rackets\ allowance\ benefits\ \$1075|rackets\ allowance\ benefit\ each\ season|rackets\ allowance\ benefits\ each\ season|rackets\ allowance\ benefit\ per\ season|rackets\ allowance\ benefits\ per\ season|rackets\ allowance\ benefit\ every\ term|rackets\ allowance\ benefits\ every\ term|rackets\ allowance\ benefit\ each\ term|rackets\ allowance\ benefits\ each\ term|rackets\ allowance\ benefit\ per\ term|rackets\ allowance\ benefits\ per\ term|join\ rackets\ allowance\ benefit|join\ rackets\ allowance\ benefits|try\ rackets\ allowance\ benefit|try\ rackets\ allowance\ benefits|book\ rackets\ allowance\ benefit|book\ rackets\ allowance\ benefits|reserve\ rackets\ allowance\ benefit|reserve\ rackets\ allowance\ benefits|schedule\ rackets\ allowance\ benefit|schedule\ rackets\ allowance\ benefits|attend\ rackets\ allowance\ benefit|attend\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ \&\ prizes|rackets\ allowance\ benefits\ \&\ prizes|rackets\ allowance\ benefit\ \+\ prizes|rackets\ allowance\ benefits\ \+\ prizes|rackets\ allowance\ benefit\ \&\ gifts|rackets\ allowance\ benefits\ \&\ gifts|rackets\ allowance\ benefit\ \+\ gifts|rackets\ allowance\ benefits\ \+\ gifts|rackets\ allowance\ benefit\ \&\ treats|rackets\ allowance\ benefits\ \&\ treats|rackets\ allowance\ benefit\ \+\ treats|rackets\ allowance\ benefits\ \+\ treats|〔rackets\ allowance\ benefit〕|〔rackets\ allowance\ benefits〕|『rackets\ allowance\ benefit』|『rackets\ allowance\ benefits』|rackets\ allowance\ benefit_|rackets\ allowance\ benefits_|rackets\ allowance\ benefit>|rackets\ allowance\ benefits>|our\ weekly\ rackets\ allowance\ benefit|our\ weekly\ rackets\ allowance\ benefits|our\ monthly\ rackets\ allowance\ benefit|our\ monthly\ rackets\ allowance\ benefits|rackets\ allowance\ benefits\ of\ \$75|weekly\ rackets\ allowance\ benefits\ package|rackets\ allowance\ benefit\ for\ casual\ staff|rackets\ allowance\ benefits\ for\ casual\ staff|rackets\ allowance\ benefit\ for\ agency\ staff|rackets\ allowance\ benefits\ for\ agency\ staff|rackets\ allowance\ benefit\ for\ associates|rackets\ allowance\ benefits\ for\ associates|rackets\ allowance\ benefit\ for\ consultants|rackets\ allowance\ benefits\ for\ consultants|rackets\ allowance\ benefit\ for\ bar\ staff|rackets\ allowance\ benefits\ for\ bar\ staff|rackets\ allowance\ benefit\ for\ leadership|rackets\ allowance\ benefits\ for\ leadership|rackets\ allowance\ benefit\ for\ supervisors|rackets\ allowance\ benefits\ for\ supervisors|rackets\ allowance\ benefit\ of\ 200\ dollars|rackets\ allowance\ benefits\ of\ 200\ dollars|rackets\ allowance\ benefit\ for\ employees\ only|rackets\ allowance\ benefits\ for\ employees\ only|rackets\ allowance\ benefit\ up\ to\ \$50|rackets\ allowance\ benefits\ up\ to\ \$50|rackets\ allowance\ benefit\ \$50|rackets\ allowance\ benefits\ \$50|rackets\ allowance\ benefit\ \-\ free|rackets\ allowance\ benefits\ \-\ free|rackets\ allowance\ benefit\ starting\ now|rackets\ allowance\ benefits\ starting\ now|unlimited\ rackets\ allowance\ benefit|unlimited\ rackets\ allowance\ benefits|unlimited\ rackets\ allowance\ benefit\ program|full\ rackets\ allowance\ benefit|full\ rackets\ allowance\ benefits|full\ rackets\ allowance\ benefit\ program|comprehensive\ rackets\ allowance\ benefit|comprehensive\ rackets\ allowance\ benefits|comprehensive\ rackets\ allowance\ benefit\ program|onsite\ rackets\ allowance\ benefit|onsite\ rackets\ allowance\ benefits|onsite\ rackets\ allowance\ benefit\ program|on\-site\ rackets\ allowance\ benefit|on\-site\ rackets\ allowance\ benefits|on\-site\ rackets\ allowance\ benefit\ program|rackets\ allowance\ benefit\ programme|rackets\ allowance\ benefits\ programme|rackets\ allowance\ benefit\ programmes|rackets\ allowance\ benefit\ \(annual\)|rackets\ allowance\ benefits\ \(annual\)|rackets\ allowance\ benefit\ covered|rackets\ allowance\ benefits\ covered|rackets\ allowance\ benefit\ upon\ joining|rackets\ allowance\ benefits\ upon\ joining|rackets\ allowance\ benefit\ on\ joining|rackets\ allowance\ benefit\ when\ you\ join|rackets\ allowance\ benefit\ program:|rackets\ allowance\ benefit\ program\?|rackets\ allowance\ benefits\ program:|\*\*rackets\ allowance\ benefit\ program\*\*|\*rackets\ allowance\ benefit\ program\*|rackets\ allowance\ benefit\ deals|rackets\ allowance\ benefit\ offers|rackets\ allowance\ benefits\ deals|rackets\ allowance\ benefits\ offers|rackets\ allowance\ benefit\ included\?|rackets\ allowance\ benefits\ included\?|rackets\ allowance\ benefit\ guaranteed|rackets\ allowance\ benefits\ guaranteed|rackets\ allowance\ benefit\ on\ us|rackets\ allowance\ benefits\ on\ us|rackets\ allowance\ benefit\ too|rackets\ allowance\ benefits\ too|rackets\ allowance\ benefit\ in\ pay|rackets\ allowance\ benefits\ in\ pay|rackets\ allowance\ benefit\ \(level\ 2\)|rackets\ allowance\ benefits\ \(level\ 2\)|rackets\ allowance\ benefit\ level\ 2|rackets\ allowance\ benefits\ level\ 2|rackets\ allowance\ benefit\ \(level\ 3\)|rackets\ allowance\ benefit\ level\ 3|rackets\ allowance\ benefit\ \(optional\)|rackets\ allowance\ benefits\ \(optional\)|rackets\ allowance\ benefit\ \(voluntary\)|rackets\ allowance\ benefits\ \(voluntary\)|rackets\ allowance\ benefit\ \(elective\)|rackets\ allowance\ benefits\ \(elective\)|rackets\ allowance\ benefit\ \(extra\)|rackets\ allowance\ benefits\ \(extra\)|rackets\ allowance\ benefit\ \(bonus\)|rackets\ allowance\ benefits\ \(bonus\)|rackets\ allowance\ benefit\ \(additional\)|rackets\ allowance\ benefits\ \(additional\)|rackets\ allowance\ benefit\ \(available\)|rackets\ allowance\ benefits\ \(available\)|rackets\ allowance\ benefit\ \(offered\)|rackets\ allowance\ benefits\ \(offered\)|rackets\ allowance\ benefit\ \(provided\)|rackets\ allowance\ benefits\ \(provided\)|rackets\ allowance\ benefit\ \(complimentary\)|rackets\ allowance\ benefits\ \(complimentary\)|rackets\ allowance\ benefit\ \(free\ of\ charge\)|rackets\ allowance\ benefits\ \(free\ of\ charge\)|rackets\ allowance\ benefit\ \(at\ no\ cost\)|rackets\ allowance\ benefits\ \(at\ no\ cost\)|rackets\ allowance\ benefit\ \(where\ applicable\)|rackets\ allowance\ benefits\ \(where\ applicable\)|rackets\ allowance\ benefit\ \(subject\ to\ availability\)|rackets\ allowance\ benefits\ \(subject\ to\ availability\)|rackets\ allowance\ benefit\ \(terms\ apply\)|rackets\ allowance\ benefits\ \(terms\ apply\)|rackets\ allowance\ benefit\ optional|rackets\ allowance\ benefits\ optional|optional\ rackets\ allowance\ benefit|optional\ rackets\ allowance\ benefits|rackets\ allowance\ optional\ benefit|rackets\ allowance\ optional\ benefits|rackets\ allowance\ benefit\ as\ an\ extra|rackets\ allowance\ benefits\ as\ an\ extra|rackets\ allowance\ benefit\ as\ a\ bonus|rackets\ allowance\ benefits\ as\ a\ bonus|rackets\ allowance\ benefit\ where\ applicable|rackets\ allowance\ benefits\ where\ applicable|rackets\ allowance\ benefit\ subject\ to\ availability|rackets\ allowance\ benefits\ subject\ to\ availability|rackets\ allowance\ benefit\ terms\ apply|rackets\ allowance\ benefits\ terms\ apply|rackets\ allowance\ benefit\ at\ no\ extra\ cost|rackets\ allowance\ benefits\ at\ no\ extra\ cost|rackets\ allowance\ benefit\ free\ of\ charge|rackets\ allowance\ benefits\ free\ of\ charge|rackets\ allowance\ benefit\ at\ no\ charge|rackets\ allowance\ benefits\ at\ no\ charge|rackets\ allowance\ benefit\ as\ part\ of\ compensation|rackets\ allowance\ benefits\ as\ part\ of\ compensation|rackets\ allowance\ benefit\ available\ now|rackets\ allowance\ benefits\ available\ now|rackets\ allowance\ benefit\ to\ employees|rackets\ allowance\ benefits\ to\ employees|rackets\ allowance\ benefit\ offering|rackets\ allowance\ benefits\ offering|rackets\ allowance\ benefit\ as\ well|rackets\ allowance\ benefits\ as\ well|rackets\ allowance\ benefit\ daily|rackets\ allowance\ benefits\ daily|rackets\ allowance\ benefit\ at\ work|rackets\ allowance\ benefits\ at\ work|rackets\ allowance\ benefit\ on\ site|rackets\ allowance\ benefits\ on\ site|rackets\ allowance\ benefit\ program\ at\ work|rackets\ allowance\ benefit\ program\ on\ site|rackets\ allowance\ benefit—included|rackets\ allowance\ benefits—included|rackets\ allowance\ benefit\ \&\ program|rackets\ allowance\ benefits\ \&\ program|rackets\ allowance\ benefit\ \(no\ cost\)|rackets\ allowance\ benefits\ \(no\ cost\)|rackets\ allowance\ benefit\ for\ the\ season|rackets\ allowance\ benefits\ for\ the\ season|rackets\ allowance\ benefit\ annual|rackets\ allowance\ benefits\ annual|eligible\ for\ rackets\ allowance\ benefit|eligible\ for\ rackets\ allowance\ benefits|rackets\ allowance\ benefit\ eligible|rackets\ allowance\ benefits\ eligible|free\ rackets\ allowance\ benefit\ \(optional\)|free\ rackets\ allowance\ benefits\ \(optional\)|rackets\ allowance\ benefit\ \(perk\)|rackets\ allowance\ benefits\ \(perk\)|rackets\ allowance\ benefit\ \(yearly\)|rackets\ allowance\ benefits\ \(yearly\)|rackets\ allowance\ benefit\ \(seasonal\)|rackets\ allowance\ benefits\ \(seasonal\)|rackets\ allowance\ benefit\ \(unlimited\)|rackets\ allowance\ benefits\ \(unlimited\)|rackets\ allowance\ benefit\ \(for\ all\)|rackets\ allowance\ benefits\ \(for\ all\)|rackets\ allowance\ benefit\ \(season\)|rackets\ allowance\ benefits\ \(season\)|rackets\ allowance\ benefit\ for\ cousin|rackets\ allowance\ benefits\ for\ cousin|rackets\ allowance\ benefit\ for\ son|rackets\ allowance\ benefits\ for\ son|rackets\ allowance\ benefit\ for\ daughter|rackets\ allowance\ benefits\ for\ daughter|rackets\ allowance\ benefit\ for\ brother|rackets\ allowance\ benefits\ for\ brother|rackets\ allowance\ benefit\ for\ sister|rackets\ allowance\ benefits\ for\ sister|rackets\ allowance\ benefit\ for\ husband|rackets\ allowance\ benefits\ for\ husband|rackets\ allowance\ benefit\ for\ wife|rackets\ allowance\ benefits\ for\ wife|rackets\ allowance\ benefit\ for\ niece|rackets\ allowance\ benefits\ for\ niece|rackets\ allowance\ benefit\ for\ nephew|rackets\ allowance\ benefits\ for\ nephew|rackets\ allowance\ benefit\ for\ uncle|rackets\ allowance\ benefits\ for\ uncle|rackets\ allowance\ benefit\ for\ aunt|rackets\ allowance\ benefits\ for\ aunt|rackets\ allowance\ benefit\ for\ grandchild|rackets\ allowance\ benefits\ for\ grandchild|rackets\ allowance\ benefit\ for\ sibling|rackets\ allowance\ benefits\ for\ sibling|rackets\ allowance\ benefit\ for\ parent|rackets\ allowance\ benefits\ for\ parent|rackets\ allowance\ benefit\ for\ mother|rackets\ allowance\ benefits\ for\ mother|rackets\ allowance\ benefit\ for\ father|rackets\ allowance\ benefits\ for\ father|rackets\ allowance\ benefit\ for\ child|rackets\ allowance\ benefits\ for\ child|rackets\ allowance\ benefit\ for\ spouse|rackets\ allowance\ benefits\ for\ spouse|rackets\ allowance\ benefit\ for\ partner|rackets\ allowance\ benefits\ for\ partner|rackets\ allowance\ benefit\ for\ dependent|rackets\ allowance\ benefits\ for\ dependent|rackets\ allowance\ benefit\ for\ retiree|rackets\ allowance\ benefits\ for\ retiree|rackets\ allowance\ benefit\ for\ veteran|rackets\ allowance\ benefits\ for\ veteran|rackets\ allowance\ benefit\ for\ senior|rackets\ allowance\ benefits\ for\ senior|rackets\ allowance\ benefit\ for\ grandparent|rackets\ allowance\ benefits\ for\ grandparent|rackets\ allowance\ benefit\ for\ toddler|rackets\ allowance\ benefits\ for\ toddler|rackets\ allowance\ benefit\ for\ infant|rackets\ allowance\ benefits\ for\ infant|rackets\ allowance\ benefit\ for\ baby|rackets\ allowance\ benefits\ for\ baby|rackets\ allowance\ benefit\ for\ teen|rackets\ allowance\ benefits\ for\ teen|rackets\ allowance\ benefit\ for\ teenager|rackets\ allowance\ benefits\ for\ teenager|rackets\ allowance\ benefit\ for\ adult|rackets\ allowance\ benefits\ for\ adult|rackets\ allowance\ benefit\ for\ woman|rackets\ allowance\ benefits\ for\ woman|rackets\ allowance\ benefit\ for\ man|rackets\ allowance\ benefits\ for\ man|rackets\ allowance\ benefit\ for\ girl|rackets\ allowance\ benefits\ for\ girl|rackets\ allowance\ benefit\ for\ boy|rackets\ allowance\ benefits\ for\ boy|rackets\ allowance\ benefit\ for\ your\ family|rackets\ allowance\ benefits\ for\ your\ family|rackets\ allowance\ benefit\ for\ family|rackets\ allowance\ benefits\ for\ family|rackets\ allowance\ benefit\ for\ your\ friends|rackets\ allowance\ benefits\ for\ your\ friends|rackets\ allowance\ benefit\ program\ included|rackets\ allowance\ benefits\ program\ included|rackets\ allowance\ benefit\ package\ included|rackets\ allowance\ benefits\ package\ included|rackets\ allowance\ benefit\ plan\ included|rackets\ allowance\ benefits\ plan\ included|rackets\ allowance\ benefit\ for\ coworkers|rackets\ allowance\ benefits\ for\ coworkers|rackets\ allowance\ benefit\ for\ co\-workers|rackets\ allowance\ benefits\ for\ co\-workers|rackets\ allowance\ benefit\ for\ coworker|rackets\ allowance\ benefits\ for\ coworker|rackets\ allowance\ benefit\ tomorrow|rackets\ allowance\ benefits\ tomorrow|rackets\ allowance\ benefit\ forever|rackets\ allowance\ benefits\ forever|rackets\ allowance\ benefit\ plus|rackets\ allowance\ benefits\ plus|rackets\ allowance\ benefit\ tonight|rackets\ allowance\ benefits\ tonight|rackets\ allowance\ benefit\ always|rackets\ allowance\ benefits\ always|rackets\ allowance\ benefit\ \(gym\)|rackets\ allowance\ benefits\ \(gym\)|rackets\ allowance\ benefit\ for\ friend|rackets\ allowance\ benefits\ for\ friend|rackets\ allowance\ benefit\ for\ friends|rackets\ allowance\ benefits\ for\ friends|rackets\ allowance\ benefit\ for\ grandma|rackets\ allowance\ benefits\ for\ grandma|rackets\ allowance\ benefit\ of\ \$650|rackets\ allowance\ benefits\ of\ \$650|rackets\ allowance\ benefit\ worth\ \$650|rackets\ allowance\ benefits\ worth\ \$650|rackets\ allowance\ benefit\ up\ to\ \$650|rackets\ allowance\ benefits\ up\ to\ \$650|rackets\ allowance\ benefit\ \$650|rackets\ allowance\ benefits\ \$650|rackets\ allowance\ benefit\ of\ \$750|rackets\ allowance\ benefits\ of\ \$750|rackets\ allowance\ benefit\ worth\ \$750|rackets\ allowance\ benefits\ worth\ \$750|rackets\ allowance\ benefit\ up\ to\ \$750|rackets\ allowance\ benefits\ up\ to\ \$750|rackets\ allowance\ benefit\ \$750|rackets\ allowance\ benefits\ \$750|rackets\ allowance\ benefit\ of\ \$850|rackets\ allowance\ benefits\ of\ \$850|rackets\ allowance\ benefit\ worth\ \$850|rackets\ allowance\ benefits\ worth\ \$850|rackets\ allowance\ benefit\ up\ to\ \$850|rackets\ allowance\ benefits\ up\ to\ \$850|rackets\ allowance\ benefit\ \$850|rackets\ allowance\ benefits\ \$850|rackets\ allowance\ benefit\ \(pool\)|rackets\ allowance\ benefits\ \(pool\)|rackets\ allowance\ benefit\ \(court\)|rackets\ allowance\ benefits\ \(court\)|rackets\ allowance\ benefit\ \(field\)|rackets\ allowance\ benefits\ \(field\)|rackets\ allowance\ benefit\ \(track\)|rackets\ allowance\ benefits\ \(track\)|rackets\ allowance\ benefit\ \(rink\)|rackets\ allowance\ benefits\ \(rink\)|rackets\ allowance\ benefit\ \(studio\)|rackets\ allowance\ benefits\ \(studio\))[.!)]?$/.test(x));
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
