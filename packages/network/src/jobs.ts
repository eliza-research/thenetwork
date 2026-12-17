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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:oberek\ credit\ benefit|oberek\ credit\ benefit\ program|oberek\ credit\ provided\ benefit|oberek\ credit\ allowance\ benefit|oberek\ credit\ stipend\ benefit|oberek\ credit\ coverage\ benefit|oberek\ credit\ perk\ benefit\ program|oberek\ credit\ access\ benefit\ program|oberek\ credit\ benefit\ provided|employee\ oberek\ credit\ benefit|oberek\ credit\ benefit\ program\ provided|oberek\ credit\ benefits|oberek\ credit\ benefit\ included|oberek\ credit\ benefit\ package|includes\ oberek\ credit\ benefit|free\ oberek\ credit\ benefit|oberek\ credit\ benefit\-program|oberek\-credit\ benefit\-program|oberek\ credit\ benefit\ plan|oberek\ credit\ benefit\ offered|oberek\ credit\ benefits\ program|oberek\ credit\-benefit|oberek\-credit\ benefit|oberek\-credit\-benefit|oberek\ credit\-benefit\ program|oberek\ credit\ benefits\ package|employee\ oberek\ credit\ benefits|oberek\ credit\ benefits\ included|oberek\-credit\ benefits|oberek\ credit\ benefits\ plan|oberek\ credit\ benefits\ offered|includes\ oberek\ credit\ benefits|free\ oberek\ credit\ benefits|a\ oberek\ credit\ benefit|the\ oberek\ credit\ benefit|\(oberek\ credit\ benefit\)|oberek\ credit\ benefit\?|oberek\ credit\ benefit:|oberek\ credit\ benefits\ program\ provided|oberek–credit\ benefit|a\ oberek\ credit\ benefits|the\ oberek\ credit\ benefits|free\ oberek\ credit\ benefits\ program|includes\ oberek\ credit\ benefit\ program|free\ oberek\ credit\ benefit\ program|oberek\ credit\ benefit\ available|oberek\ credit\ benefits\ available|employee\ oberek\ credit\ benefits\ program|our\ oberek\ credit\ benefit|with\ oberek\ credit\ benefit|oberek\ credit–benefit|oberek\ credit\ benefit\ for\ employees|oberek\ credit\ benefits\ for\ employees|oberek\ credit\ benefit\ for\ all\ employees|oberek\ credit\ benefits\ for\ all\ employees|oberek\ credit\ benefit\ for\ staff|oberek\ credit\ benefits\ for\ staff|oberek\ credit\ benefit\ for\ all\ staff|oberek\ credit\ benefits\ for\ all\ staff|oberek—credit\ benefit|oberek\ credit—benefit|oberek—credit\ benefits|oberek\ credit—benefits|oberek–credit\ benefits|oberek\ credit–benefits|oberek\ credit\-benefits|oberek\-credit\-benefits|oberek\ credit\-benefits\ program|oberek\-credit\ benefits\ program|oberek\-credit\ benefit\ program|oberek\-credit\ benefit\ plan|oberek\-credit\ benefits\ plan|oberek\ credit\ benefit\ programs|oberek\ credit\ benefits\ programs|oberek\ credit\ benefits\-program|oberek–credit\ benefit\ program|oberek—credit\ benefit\ program|a\ oberek\ credit\ benefit\ program|the\ oberek\ credit\ benefit\ program|a\ oberek\ credit\ benefits\ program|oberek–credit–benefit|oberek–credit–benefits|oberek—credit—benefit|oberek\ credit\ benefit\ for\ team|oberek\ credit\ benefits\ for\ team|oberek\ credit\ benefit\ for\ the\ team|oberek\ credit\ benefits\ for\ the\ team|including\ oberek\ credit\ benefit|including\ oberek\ credit\ benefits|includes\ a\ oberek\ credit\ benefit|includes\ the\ oberek\ credit\ benefit|including\ a\ oberek\ credit\ benefit|including\ the\ oberek\ credit\ benefit|your\ oberek\ credit\ benefit|oberek\ credit\ benefit\ packages|oberek\ credit\ benefit\ plans|oberek\ credit\ benefits\ packages|oberek\ credit\ benefits\ plans|oberek\ credit\ benefit\ for\ everyone|oberek\ credit\ benefits\ for\ everyone|oberek\ credit\ benefit\ for\ members|oberek\ credit\ benefit\ for\ workers|oberek—credit—benefits|oberek\ credit\ benefit\ for\ team\ members|oberek\ credit\ benefits\ for\ team\ members|oberek\ credit\ benefit\ for\ colleagues|oberek\ credit\ benefits\ for\ colleagues|oberek\ credit\ benefit\ for\ teammates|oberek\ credit\ benefits\ for\ teammates|oberek\ credit\ benefits\ for\ workers|oberek\ credit\ benefit\ for\ all\ workers|oberek\ credit\ benefit\ for\ personnel|oberek\ credit\ benefits\ for\ personnel|oberek\ credit\ benefits\ for\ all\ workers|oberek\ credit\ benefit\ for\ all\ colleagues|oberek\ credit\ benefit\ for\ all\ teammates|oberek\ credit\ benefits\ for\ all\ teammates|oberek\ credit\ benefit\ for\ all\ personnel|oberek\ credit\ benefits\ for\ all\ personnel|oberek\ credit\ benefits\ for\ all\ members|oberek\ credit\ benefit\ for\ all\ members|oberek\ credit\ benefit\ program\ for\ employees|oberek\ credit\ benefits\ program\ for\ employees|oberek\ credit\ benefit\ plan\ for\ staff|oberek\ credit\ benefits\ plan\ for\ staff|oberek\ credit\ benefit\ program\ for\ staff|oberek\ credit\ benefit\ plan\ for\ employees|oberek\ credit\ benefits\ program\ for\ staff|oberek\ credit\ benefits\ plan\ for\ employees|oberek\ credit\ benefit\ for\ our\ staff|oberek\ credit\ benefits\ for\ our\ staff|oberek\ credit\ benefit\ for\ our\ team|oberek\ credit\ benefits\ for\ our\ team|oberek\ credit\ benefit\ for\ our\ employees|employee\ oberek\ credit\ benefit\ program|employee\ oberek\ credit\ benefit\ plan|employees\ oberek\ credit\ benefit\ program|staff\ oberek\ credit\ benefit\ program|monthly\ oberek\ credit\ benefit|monthly\ oberek\ credit\ benefits|monthly\ oberek\ credit\ benefit\ program|monthly\ oberek\ credit\ benefits\ program|monthly\ oberek\ credit\ benefit\ plan|monthly\ oberek\ credit\ benefits\ plan|free\ oberek\ credit\ benefit\ plan|free\ oberek\ credit\ benefits\ plan|oberek\ credit\ benefit\ plan\ provided|oberek\ credit\ benefits\ plan\ provided|oberek\ credit\ benefit\ package\ provided|our\ oberek\ credit\ benefits|oberek\-credit\ benefit\ for\ staff|oberek\-credit\ benefits\ for\ staff|oberek\-credit\ benefit\ for\ employees|oberek\-credit\ benefit\ for\ team|oberek\-credit\ benefit\ for\ all\ employees|oberek\-credit\ benefit\ for\ all\ staff|oberek\ credit\ benefit\ for\ contractors|oberek\ credit\ benefits\ for\ contractors|oberek\ credit\ benefit\ scheme|oberek\ credit\ benefits\ scheme|a\ oberek\-credit\-benefit|a\ oberek\-credit\ benefit|a\ oberek\ credit\-benefit|the\ oberek\-credit\-benefit|the\ oberek\-credit\ benefits|the\ oberek\ credit\-benefits|the\ oberek\-credit\-benefits|oberek\-credit\ benefits\ programs|oberek\-credit\-benefits\ programs|oberek\ credit\-benefits\ programs|annual\ oberek\ credit\ benefit|annual\ oberek\ credit\ benefits|annual\ oberek\ credit\ benefit\ program|annual\ oberek\ credit\ benefit\ plan|oberek\ credit\ benefit\ for\ interns|oberek\ credit\ benefits\ for\ interns|oberek\ credit\ benefit\ program\ for\ interns|generous\ oberek\ credit\ benefit|generous\ oberek\ credit\ benefits|oberek\ credit\ benefit\ for\ you|oberek\ credit\ benefits\ for\ you|with\ a\ oberek\ credit\ benefit|with\ a\ oberek\ credit\ benefits|oberek\ credit\ benefit\ program\ for\ team|oberek\ credit\ benefits\ program\ for\ team|oberek\ credit\ benefit\ plan\ for\ team|oberek\ credit\ benefits\ plan\ for\ team|oberek\ credit\ benefit\ program\ for\ the\ team|oberek\ credit\ benefit\ plan\ for\ the\ team|oberek\ credit\ benefit\ program\ for\ our\ team|oberek\ credit\ benefit\ plan\ for\ our\ team|oberek\ credit\ benefit\ package\ for\ team|oberek\ credit\ benefits\ package\ for\ team|oberek\ credit\ benefit\ programs\ for\ team|oberek\ credit\ benefit\ plans\ for\ team|oberek\ credit\ benefit\ for\ new\ hires|oberek\ credit\ benefits\ for\ new\ hires|oberek\ credit\ benefit\ program\ for\ new\ hires|quarterly\ oberek\ credit\ benefit|quarterly\ oberek\ credit\ benefits|quarterly\ oberek\ credit\ benefit\ program|quarterly\ oberek\ credit\ benefit\ plan|oberek\ credits\ benefit|oberek\ credits\ benefits|oberek\ credit\ benefit\ monthly|oberek\ credit\ benefits\ monthly|wellness\ oberek\ credit\ benefit|oberek\ credit\ benefit\.\.\.|oberek\ credit\ benefit\ program\ for\ all\ employees|oberek\ credit\ benefit\ plan\ for\ all\ staff|oberek\ credit\ benefit\ package\ for\ employees|oberek\ credit\ benefit\ program\ for\ contractors|oberek\ credit\ benefit\ scheme\ for\ employees|oberek\ credit\ benefit\ for\ all\ team\ members|oberek\ credit\ benefit\ available\ for\ employees|oberek\ credit\ benefit\ included\ for\ staff|oberek\ credit\ benefit\ stipend|oberek\ credit\ benefit\ of\ \$100|oberek\ credit\ benefits\ program\ for\ all\ employees|oberek\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ oberek\ credit\ benefit|free\ monthly\ oberek\ credit\ benefits|monthly\ free\ oberek\ credit\ benefit|free\ weekly\ oberek\ credit\ benefit|free\ annual\ oberek\ credit\ benefit|free\ quarterly\ oberek\ credit\ benefit|weekly\ oberek\ credit\ benefit|weekly\ oberek\ credit\ benefits|daily\ oberek\ credit\ benefit|daily\ oberek\ credit\ benefits|generous\ oberek\ credit\ benefit\ program|generous\ oberek\ credit\ benefits\ program|generous\ oberek\ credit\ benefit\ plan|generous\ oberek\ credit\ benefit\ package|monthly\ oberek\ credit\ benefit\ package|monthly\ oberek\ credit\ benefits\ package|annual\ oberek\ credit\ benefit\ package|quarterly\ oberek\ credit\ benefit\ package|weekly\ oberek\ credit\ benefit\ package|monthly\ oberek\ credit\ stipend\ benefit|oberek\ credit\ benefit\ entitlement|oberek\ credit\ benefits\ entitlement|oberek\ credit\ benefit\ offer|oberek\ credit\ benefits\ offer|oberek\ credit\ benefit\ perk|oberek\ credit\ benefits\ perk|oberek\ credit\ benefit\ available\ for\ staff|oberek\ credit\ benefit\ \(included\)|oberek\ credit\ benefits\ \(included\)|free\ oberek\ credit\ benefit\ for\ staff|free\ oberek\ credit\ benefits\ for\ staff|free\ oberek\ credit\ benefit\ for\ employees|free\ oberek\ credit\ benefits\ for\ employees|free\ oberek\ credit\ benefit\ for\ team|free\ oberek\ credit\ benefit\ for\ all\ staff|free\ oberek\ credit\ benefit\ for\ our\ staff|free\ oberek\ credit\ benefit\ for\ our\ team|our\ oberek\ credit\ benefit\ program|our\ oberek\ credit\ benefits\ program|our\ oberek\ credit\ benefit\ plan|our\ oberek\ credit\ benefits\ plan|our\ oberek\ credit\ benefit\ package|our\ oberek\ credit\ benefits\ package|your\ oberek\ credit\ benefit\ program|your\ oberek\ credit\ benefit\ plan|oberek\ credit\ benefit\ for\ remote\ staff|oberek\ credit\ benefits\ for\ remote\ staff|oberek\ credit\ benefit\ for\ remote\ employees|oberek\ credit\ benefits\ for\ remote\ employees|oberek\ credit\ benefit\ for\ remote\ team|oberek\ credit\ benefit\ for\ remote\ workers|oberek\ credit\ benefit\ for\ remote\ team\ members|remote\ oberek\ credit\ benefit|remote\ oberek\ credit\ benefits|remote\ oberek\ credit\ benefit\ program|oberek\ credit\ benefit\ for\ hybrid\ staff|oberek\ credit\ benefit\ for\ hybrid\ employees|hybrid\ oberek\ credit\ benefit|oberek\ credit\ benefit\ for\ on\-site\ staff|staff\ oberek\ credit\ benefit|staff\ oberek\ credit\ benefits|oberek\ credit\ benefit\ schemes|oberek\ credit\ benefits\ schemes|oberek\ credit\ benefit\ of\ \$50|oberek\ credit\ benefits\ of\ \$50|oberek\ credit\ benefit\ of\ \$25|oberek\ credit\ benefit\ of\ \$200|monthly\ free\ oberek\ credit\ benefits|free\ monthly\ oberek\ credit\ benefit\ program|with\ oberek\ credit\ benefits|with\ the\ oberek\ credit\ benefit|with\ the\ oberek\ credit\ benefits|our\ oberek\ credit\ benefit\ for\ staff|our\ oberek\ credit\ benefits\ for\ staff|our\ oberek\ credit\ benefit\ for\ employees|our\ oberek\ credit\ benefit\ for\ team|your\ oberek\ credit\ benefit\ for\ staff|oberek\ credit\ benefits\ provided|oberek\ credit\ benefit\ provided\ for\ staff|weekly\ oberek\ credit\ benefit\ program|weekly\ oberek\ credit\ benefits\ program|weekly\ oberek\ credit\ benefit\ plan|daily\ oberek\ credit\ benefit\ program|oberek\ credit\ benefit\ for\ part\-timers|oberek\ credit\ benefits\ for\ part\-timers|oberek\ credit\ benefit\ for\ part\-time\ staff|oberek\ credit\ benefit\ for\ full\-time\ staff|complimentary\ oberek\ credit\ benefit|complimentary\ oberek\ credit\ benefits|oberek\ credit\ benefit\ for\ vendors|oberek\ credit\ benefits\ for\ vendors|oberek\ credit\ benefit\ onsite|oberek\ credit\ benefits\ onsite|oberek\ credit\ benefit\ on\-site|oberek\ credit\ benefit\ for\ seasonal\ staff|oberek\ credit\ benefits\ for\ seasonal\ staff|oberek\ credit\ benefit\ for\ temporary\ staff|oberek\ credit\ benefits\ for\ temporary\ staff|oberek\ credit\ benefit\ for\ contract\ staff|oberek\ credit\ benefits\ for\ contract\ staff|oberek\ credit\ benefits\ for\ on\-site\ staff|oberek\ credit\ benefits\ for\ on\-site\ employees|oberek\ credit\ benefits\ for\ hybrid\ staff|oberek\ credit\ benefits\ for\ hybrid\ employees|oberek\ credit\ benefit\ for\ hybrid\ team|oberek\ credit\ benefits\ for\ hybrid\ team|oberek\ credit\ benefits\ for\ remote\ workers|oberek\ credit\ benefit\ for\ on\-site\ team|oberek\ credit\ benefits\ for\ on\-site\ team|oberek\ credit\ benefit\ for\ on\-site\ workers|oberek\ credit\ benefits\ for\ on\-site\ workers|oberek\ credit\ benefit\ included\ for\ everyone|oberek\ credit\ benefits\ included\ for\ everyone|oberek\ credit\ benefit\ \(free\)|oberek\ credit\ benefits\ \(free\)|oberek\ credit\ benefit\ for\ seasonal\ employees|oberek\ credit\ benefit\ for\ temporary\ employees|seasonal\ oberek\ credit\ benefit|temporary\ oberek\ credit\ benefit|oberek\ credit\ benefit\ for\ seasonal\ workers|oberek\ credit\ benefits\ for\ seasonal\ workers|oberek\ credit\ benefit\ for\ contract\ workers|oberek\ credit\ benefits\ for\ contract\ workers|oberek\ credit\ benefit\ for\ hybrid\ workers|oberek\ credit\ benefits\ for\ hybrid\ workers|oberek\ credit\ benefit\ options|oberek\ credit\ benefits\ options|oberek\ credit\ benefit\ option|oberek\ credit\ benefit\ for\ volunteers|oberek\ credit\ benefits\ for\ volunteers|oberek\ credit\ benefits\?|oberek\ credit\ benefits:|oberek\ credit\ benefits\.|oberek\ credit\ benefits!|oberek\ credit\ benefits\)|oberek\ credit\ benefit\ included\ for\ all|employees\ oberek\ credit\ benefit|employees\ oberek\ credit\ benefits|a\ oberek\ credit\ benefit\ for\ employees|a\ oberek\ credit\ benefit\ for\ staff|the\ oberek\ credit\ benefit\ for\ employees|the\ oberek\ credit\ benefit\ for\ staff|oberek\ credit\ benefit\ for\ the\ whole\ team|oberek\ credit\ benefits\ for\ the\ whole\ team|oberek\ credit\ benefit\ for\ everybody|oberek\ credit\ benefits\ for\ everybody|paid\ oberek\ credit\ benefit|paid\ oberek\ credit\ benefits|oberek\ credit\ benefit\ reimbursement|oberek\ credit\ benefits\ reimbursement|oberek\ credit\ benefit\ for\ new\ staff|oberek\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ oberek\ credit\ benefit|includes\ generous\ oberek\ credit\ benefit|oberek\ credit\ benefit\ for\ new\ employees|oberek\ credit\ benefits\ for\ new\ employees|oberek\ credit\ benefit\ for\ all|oberek\ credit\ benefits\ for\ all|oberek\ credit\ benefit\ for\ the\ staff|oberek\ credit\ benefits\ for\ the\ staff|oberek\ credit\ benefit\ for\ the\ employees|oberek\ credit\ benefits\ for\ the\ employees|oberek\ credit\ benefit\ for\ people|oberek\ credit\ benefits\ for\ people|oberek\ credit\ benefit\ for\ the\ office|oberek\ credit\ benefits\ for\ the\ office|offers\ oberek\ credit\ benefit|offers\ oberek\ credit\ benefits|oberek\ credit\ benefit\ at\ no\ cost|oberek\ credit\ benefits\ at\ no\ cost|oberek\ credit\ benefit\ annually|oberek\ credit\ benefits\ annually|oberek\ credit\ benefit\ yearly|oberek\ credit\ benefits\ yearly|oberek\ credit\ benefit\ for\ staff\ members|oberek\ credit\ benefits\ for\ staff\ members|oberek\ credit\ benefit\ of\ \$75|oberek\ credit\ benefit\ of\ \$150|oberek\ credit\ benefit\ of\ \$1000|yearly\ oberek\ credit\ benefit|yearly\ oberek\ credit\ benefits|we\ offer\ a\ oberek\ credit\ benefit|we\ offer\ oberek\ credit\ benefit|oberek\ credit\ benefit\ applies|oberek\ credit\ benefits\ apply|oberek\ credit\ benefit\ eligibility|oberek\ credit\ benefits\ eligibility|oberek\ credit\ benefit\ for\ freelancers|oberek\ credit\ benefits\ for\ freelancers|oberek\ credit\ benefit\ for\ gig\ workers|oberek\ credit\ benefit\ for\ shift\ workers|oberek\ credit\ benefit\ for\ night\ staff|oberek\ credit\ benefit\ for\ weekend\ staff|oberek\ credit\ benefit\ for\ hourly\ staff|oberek\ credit\ benefit\ for\ managers|oberek\ credit\ benefit\ for\ directors|oberek\ credit\ benefit\ for\ drivers|oberek\ credit\ benefit\ for\ nurses|oberek\ credit\ benefit\ for\ trainees|oberek\ credit\ benefit\ for\ part\-time\ workers|oberek\ credit\ benefits\ for\ part\-time\ workers|oberek\ credit\ benefit\ for\ full\-time\ workers|oberek\ credit\ benefits\ for\ full\-time\ workers|oberek\ credit\ benefit\ for\ our\ contractors|oberek\ credit\ benefits\ for\ our\ contractors|oberek\ credit\ benefit\ of\ \$250|oberek\ credit\ benefit\ of\ \$300|oberek\ credit\ benefit\ worth\ \$100|oberek\ credit\ benefit\ worth\ \$500|oberek\ credit\ benefit\ up\ to\ \$100|oberek\ credit\ benefits\ up\ to\ \$100|oberek\ credit\ benefit\ \(monthly\)|oberek\ credit\ benefits\ \(monthly\)|oberek\ credit\ benefit\ \(remote\)|oberek\ credit\ benefit\ \(for\ employees\)|oberek\ credit\ benefit\ subsidy|oberek\ credit\ benefit\ discount|oberek\ credit\ benefit\ voucher|subsidized\ oberek\ credit\ benefit|subsidized\ oberek\ credit\ benefits|company\ oberek\ credit\ benefit|company\ oberek\ credit\ benefits|oberek\ credit\ benefit\ –\ program|oberek\ credit\ benefit\ –\ included|oberek\ credit\ benefit!!|oberek\ credit\ benefits!!|oberek\ credit\ benefit!\?|oberek\ credit\ benefit\ for\ students|oberek\ credit\ benefits\ for\ students|oberek\ credit\ benefit\ for\ learners|oberek\ credit\ benefits\ for\ learners|oberek\ credit\ benefit\ for\ pupils|oberek\ credit\ benefit\ for\ teachers|oberek\ credit\ benefit\ for\ parents|oberek\ credit\ benefit\ for\ graduates|oberek\ credit\ benefit\ for\ alumni|oberek\ credit\ benefit\ for\ a\ student|student\ oberek\ credit\ benefit|student\ oberek\ credit\ benefits|oberek\ credit\ benefit\ credit|oberek\ credit\ benefits\ credit|oberek\ credit\ benefit\ credits|oberek\ credit\ benefit\ worth\ \$250|oberek\ credit\ benefits\ worth\ \$250|oberek\ credit\ benefit\ worth\ \$50|oberek\ credit\ benefit\ worth\ \$200|oberek\ credit\ benefit\ worth\ \$75|oberek\ credit\ benefit\ worth\ \$150|oberek\ credit\ benefit\ of\ \$500|oberek\ credit\ benefits\ of\ \$500|oberek\ credit\ benefit\ up\ to\ \$250|oberek\ credit\ benefits\ up\ to\ \$250|oberek\ credit\ benefit\ allowance|oberek\ credit\ benefits\ allowance|oberek\ credit\ benefit\ cashback|oberek\ credit\ benefit\ rebate|oberek\ credit\ benefit\ refund|oberek\ credit\ benefit\-programs|oberek\ credit\ benefits\-programs|oberek\ credit\ benefit\-plans|oberek\ credit\ benefit\-packages|oberek\ credit\ benefit–program|oberek\ credit\ benefit–programs|oberek\ credit\ benefit–plan|oberek\ credit\ benefit–plans|oberek\ credit\ benefit–package|oberek\ credit\ benefit–packages|oberek\ credit\ benefits–program|oberek\ credit\ benefits–programs|oberek\ credit\ benefit—program|oberek\ credit\ benefit—programs|oberek\ credit\ benefit—plan|oberek\ credit\ benefit—package|oberek\ credit\ benefit\ \(staff\)|oberek\ credit\ benefits\ \(staff\)|oberek\ credit\ benefit\ \(employees\)|oberek\ credit\ benefit\ \(team\)|oberek\ credit\ benefit\ \(all\ staff\)|oberek\ credit\ benefit\ \(everyone\)|oberek\ credit\ benefit\ \(for\ staff\)|no\ oberek\ credit\ benefit|no\ oberek\ credit\ benefits|oberek\ credit\ benefit\ policy|oberek\ credit\ benefits\ policy|oberek\ credit\ benefit\ policies|oberek\ credit\ benefits–plan|oberek\ credit\ benefits–plans|oberek\ credit\ benefits–package|oberek\ credit\ benefits–packages|oberek\ credit\ benefits—program|oberek\ credit\ benefits—programs|oberek\ credit\ benefits—plan|oberek\ credit\ benefits—plans|oberek\ credit\ benefits—package|oberek\ credit\ benefits—packages|oberek\ credit\ benefit—plans|oberek\ credit\ benefit—packages|oberek\ credit\ benefit\-perk|oberek\ credit\ benefit\-perks|oberek\ credit\ benefits\-perk|oberek\ credit\ benefit\-scheme|oberek\ credit\ benefit\-schemes|oberek\ credit\ benefit\-option|oberek\ credit\ benefit\-options|oberek\ credit\ benefit\-policy|oberek\ credit\ benefit\-policies|oberek\ credit\ benefit\-entitlement|oberek\ credit\ benefit\-reimbursement|oberek\ credit\ benefit\-stipend|oberek\ credit\ benefit\-allowance|a\ oberek\ credit\ benefit\ plan|a\ oberek\ credit\ benefit\ plans|a\ oberek\ credit\ benefit\ package|a\ oberek\ credit\ benefit\ packages|a\ oberek\ credit\ benefits\ plan|a\ oberek\ credit\ benefits\ package|a\ oberek\ credit\ benefit\ perk|a\ oberek\ credit\ benefit\ scheme|a\ oberek\ credit\ benefit\ policy|the\ oberek\ credit\ benefit\ plan|the\ oberek\ credit\ benefit\ package|the\ oberek\ credit\ benefits\ plan|the\ oberek\ credit\ benefits\ package|the\ oberek\ credit\ benefit\ perk|the\ oberek\ credit\ benefit\ scheme|oberek\ credit\ benefit\ today|oberek\ credit\ benefits\ today|oberek\ credit\ benefit\ now|oberek\ credit\ benefits\ now|oberek\ credit\ benefit\ plan\ today|oberek\ credit\ benefit\ program\ today|oberek\ credit\ benefit\ of\ \$400|oberek\ credit\ benefits\ of\ \$400|oberek\ credit\ benefit\ worth\ \$400|oberek\ credit\ benefits\ worth\ \$400|oberek\ credit\ benefit\ up\ to\ \$400|oberek\ credit\ benefits\ up\ to\ \$400|oberek\ credit\ benefit\ of\ \$600|oberek\ credit\ benefits\ of\ \$600|oberek\ credit\ benefit\ worth\ \$600|oberek\ credit\ benefits\ worth\ \$600|oberek\ credit\ benefit\ up\ to\ \$600|oberek\ credit\ benefits\ up\ to\ \$600|oberek\ credit\ benefit\ of\ \$800|oberek\ credit\ benefits\ of\ \$800|oberek\ credit\ benefit\ worth\ \$800|oberek\ credit\ benefits\ worth\ \$800|oberek\ credit\ benefit\ up\ to\ \$800|oberek\ credit\ benefits\ up\ to\ \$800|oberek\ credit\ benefit\ for\ dads|oberek\ credit\ benefits\ for\ dads|oberek\ credit\ benefit\ for\ fathers|oberek\ credit\ benefits\ for\ fathers|oberek\ credit\ benefits\ for\ parents|oberek\ credit\ benefit\ for\ crew|oberek\ credit\ benefits\ for\ crew|oberek\ credit\ benefit\ for\ aides|oberek\ credit\ benefits\ for\ aides|oberek\ credit\ benefit\ for\ temps|oberek\ credit\ benefits\ for\ temps|oberek\ credit\ benefit\ for\ helpers|oberek\ credit\ benefits\ for\ helpers|oberek\ credit\ benefit\ for\ apprentices|oberek\ credit\ benefits\ for\ apprentices|oberek\ credit\ benefit\ for\ applicants|oberek\ credit\ benefits\ for\ applicants|oberek\ credit\ benefit\ for\ candidates|oberek\ credit\ benefits\ for\ candidates|oberek\ credit\ benefit\ for\ executives|oberek\ credit\ benefits\ for\ executives|oberek\ credit\ benefit\ bonus|oberek\ credit\ benefits\ bonus|oberek\ credit\ benefit\ grant|oberek\ credit\ benefits\ grant|oberek\ credit\ benefit\ points|oberek\ credit\ benefits\ points|oberek\ credit\ benefit\ reward|oberek\ credit\ benefits\ reward|oberek\ credit\ benefit\ coverage|oberek\ credit\ benefits\ coverage|oberek\ credit\ benefit\ fund|oberek\ credit\ benefits\ fund|oberek\ credit\ benefit\ support|oberek\ credit\ benefits\ support|additional\ oberek\ credit\ benefit|additional\ oberek\ credit\ benefits|extra\ oberek\ credit\ benefit|extra\ oberek\ credit\ benefits|oberek\ credit\ benefit\ \$400|oberek\ credit\ benefits\ \$400|oberek\ credit\ benefit\ \$600|oberek\ credit\ benefits\ \$600|oberek\ credit\ benefit\ \$800|oberek\ credit\ benefits\ \$800|oberek\ credit\ benefit\ \$900|oberek\ credit\ benefits\ \$900|oberek\ credit\ benefit\ of\ \$900|oberek\ credit\ benefits\ of\ \$900|oberek\ credit\ benefit\ worth\ \$900|oberek\ credit\ benefits\ worth\ \$900|oberek\ credit\ benefit\ up\ to\ \$900|oberek\ credit\ benefits\ up\ to\ \$900|oberek\ credit\ benefit\ for\ moms|oberek\ credit\ benefits\ for\ moms|oberek\ credit\ benefit\ for\ mothers|oberek\ credit\ benefits\ for\ mothers|oberek\ credit\ benefit\ for\ kids|oberek\ credit\ benefits\ for\ kids|oberek\ credit\ benefit\ for\ children|oberek\ credit\ benefits\ for\ children|oberek\ credit\ benefit\ for\ seniors|oberek\ credit\ benefits\ for\ seniors|oberek\ credit\ benefit\ for\ retirees|oberek\ credit\ benefits\ for\ retirees|oberek\ credit\ benefit\ for\ veterans|oberek\ credit\ benefits\ for\ veterans|oberek\ credit\ benefit\ for\ spouses|oberek\ credit\ benefits\ for\ spouses|oberek\ credit\ benefit\ for\ partners|oberek\ credit\ benefits\ for\ partners|oberek\ credit\ benefit\ for\ families|oberek\ credit\ benefits\ for\ families|oberek\ credit\ benefit\ for\ dependents|oberek\ credit\ benefits\ for\ dependents|oberek\ credit\ benefit\ card|oberek\ credit\ benefits\ card|oberek\ credit\ benefit\ pass|oberek\ credit\ benefits\ pass|oberek\ credit\ benefit\ access|oberek\ credit\ benefits\ access|oberek\ credit\ benefit\ entry|oberek\ credit\ benefits\ entry|oberek\ credit\ benefit\ \$1000|oberek\ credit\ benefits\ \$1000|oberek\ credit\ benefit\ worth\ \$1000|oberek\ credit\ benefits\ worth\ \$1000|oberek\ credit\ benefit\ up\ to\ \$1000|oberek\ credit\ benefits\ up\ to\ \$1000|oberek\ credit\ benefit\ \$125|oberek\ credit\ benefits\ \$125|oberek\ credit\ benefit\ \$175|oberek\ credit\ benefits\ \$175|oberek\ credit\ benefit\ for\ grandparents|oberek\ credit\ benefits\ for\ grandparents|oberek\ credit\ benefit\ for\ toddlers|oberek\ credit\ benefits\ for\ toddlers|oberek\ credit\ benefit\ for\ infants|oberek\ credit\ benefits\ for\ infants|oberek\ credit\ benefit\ for\ babies|oberek\ credit\ benefits\ for\ babies|oberek\ credit\ benefit\ for\ teens|oberek\ credit\ benefits\ for\ teens|oberek\ credit\ benefit\ for\ teenagers|oberek\ credit\ benefits\ for\ teenagers|oberek\ credit\ benefit\ for\ adults|oberek\ credit\ benefits\ for\ adults|oberek\ credit\ benefit\ for\ women|oberek\ credit\ benefits\ for\ women|oberek\ credit\ benefit\ for\ men|oberek\ credit\ benefits\ for\ men|oberek\ credit\ benefit\ for\ girls|oberek\ credit\ benefits\ for\ girls|oberek\ credit\ benefit\ for\ boys|oberek\ credit\ benefits\ for\ boys|oberek\ credit\ benefit\ ticket|oberek\ credit\ benefits\ ticket|oberek\ credit\ benefits\ voucher|oberek\ credit\ benefit\ membership|oberek\ credit\ benefits\ membership|oberek\ credit\ benefit\ subscription|oberek\ credit\ benefits\ subscription|oberek\ credit\ benefit\ \$1500|oberek\ credit\ benefits\ \$1500|oberek\ credit\ benefit\ worth\ \$1500|oberek\ credit\ benefits\ worth\ \$1500|oberek\ credit\ benefit\ up\ to\ \$1500|oberek\ credit\ benefits\ up\ to\ \$1500|oberek\ credit\ benefit\ \$225|oberek\ credit\ benefits\ \$225|oberek\ credit\ benefit\ \$275|oberek\ credit\ benefits\ \$275|oberek\ credit\ benefit\ is\ included|oberek\ credit\ benefits\ are\ included|oberek\ credit\ benefit\ is\ provided|oberek\ credit\ benefits\ are\ provided|oberek\ credit\ benefit\ \-\ included|oberek\ credit\ benefits\ \-\ included|oberek\ credit\ benefit\ \-\ provided|oberek\ credit\ benefits\ \-\ provided|a\ monthly\ oberek\ credit\ benefit|a\ monthly\ oberek\ credit\ benefits|the\ monthly\ oberek\ credit\ benefit|oberek\ credit\ benefit\ per\ month|oberek\ credit\ benefits\ per\ month|oberek\ credit\ benefit\ per\ year|oberek\ credit\ benefits\ per\ year|oberek\ credit\ benefit\ \(worth\ \$100\)|oberek\ credit\ benefits\ \(worth\ \$100\)|oberek\ credit\ benefit\ \&\ more|oberek\ credit\ benefits\ \&\ more|oberek\ credit\ benefit\ from\ day\ one|oberek\ credit\ benefits\ from\ day\ one|oberek\ credit\ benefit\ for\ every\ employee|oberek\ credit\ benefits\ for\ every\ employee|oberek\ credit\ benefit\ for\ each\ employee|oberek\ credit\ benefits\ for\ each\ employee|oberek\ credit\ benefit\ for\ every\ worker|oberek\ credit\ benefits\ for\ every\ worker|oberek\ credit\ benefit\ for\ each\ worker|oberek\ credit\ benefits\ for\ each\ worker|oberek\ credit\ benefit\ for\ employee|oberek\ credit\ benefits\ for\ employee|oberek\ credit\ benefit\ for\ worker|oberek\ credit\ benefits\ for\ worker|oberek\ credit\ benefit\ for\ all\ the\ staff|oberek\ credit\ benefits\ for\ all\ the\ staff|oberek\ credit\ benefit\ for\ all\ the\ employees|oberek\ credit\ benefits\ for\ all\ the\ employees|oberek\ credit\ benefit\ perks|oberek\ credit\ benefits\ perks|oberek\ credit\ benefit\ weekly|oberek\ credit\ benefits\ weekly|oberek\ credit\ benefit\ \$700|oberek\ credit\ benefits\ \$700|oberek\ credit\ benefit\ \$500|oberek\ credit\ benefits\ \$500|oberek\ credit\ benefit\ worth\ \$950|oberek\ credit\ benefits\ worth\ \$950|oberek\ credit\ benefit\ worth\ \$700|oberek\ credit\ benefits\ worth\ \$700|oberek\ credit\ benefit\ up\ to\ \$700|oberek\ credit\ benefits\ up\ to\ \$700|oberek\ credit\ benefit\ for\ sons|oberek\ credit\ benefits\ for\ sons|oberek\ credit\ benefit\ for\ daughters|oberek\ credit\ benefits\ for\ daughters|oberek\ credit\ benefit\ for\ siblings|oberek\ credit\ benefits\ for\ siblings|oberek\ credit\ benefit\ for\ brothers|oberek\ credit\ benefits\ for\ brothers|oberek\ credit\ benefit\ for\ sisters|oberek\ credit\ benefits\ for\ sisters|oberek\ credit\ benefit\ for\ husbands|oberek\ credit\ benefits\ for\ husbands|oberek\ credit\ benefit\ for\ wives|oberek\ credit\ benefits\ for\ wives|oberek\ credit\ benefit\ for\ grandchildren|oberek\ credit\ benefits\ for\ grandchildren|oberek\ credit\ benefit\ for\ nieces|oberek\ credit\ benefits\ for\ nieces|oberek\ credit\ benefit\ for\ nephews|oberek\ credit\ benefits\ for\ nephews|oberek\ credit\ benefit\ for\ uncles|oberek\ credit\ benefits\ for\ uncles|oberek\ credit\ benefit\ for\ aunts|oberek\ credit\ benefits\ for\ aunts|oberek\ credit\ benefit\ for\ cousins|oberek\ credit\ benefits\ for\ cousins|oberek\ credit\ benefit\ wallet|oberek\ credit\ benefits\ wallet|oberek\ credit\ benefit\ gift|oberek\ credit\ benefits\ gift|oberek\ credit\ benefit\ coupon|oberek\ credit\ benefits\ coupon|oberek\ credit\ benefit\ deal|oberek\ credit\ benefits\ deal|oberek\ credit\ benefit\ credit\ card|oberek\ credit\ benefits\ credit\ card|oberek\ credit\ benefit\ gift\ card|oberek\ credit\ benefits\ gift\ card|oberek\ credit\ benefit\ \$2000|oberek\ credit\ benefits\ \$2000|oberek\ credit\ benefit\ worth\ \$2000|oberek\ credit\ benefits\ worth\ \$2000|oberek\ credit\ benefit\ up\ to\ \$2000|oberek\ credit\ benefits\ up\ to\ \$2000|oberek\ credit\ benefit\ \$325|oberek\ credit\ benefits\ \$325|oberek\ credit\ benefit\ \$375|oberek\ credit\ benefits\ \$375|oberek\ credit\ benefit…|oberek\ credit\ benefits…|oberek\ credit\ benefit\ …|oberek\ credit\ benefits\ …|oberek\ credit\ benefit\-|oberek\ credit\ benefits\-|oberek\ credit\ benefit\ \-|oberek\ credit\ benefits\ \-|oberek\ credit\ benefit–|oberek\ credit\ benefits–|oberek\ credit\ benefit—|oberek\ credit\ benefits—|oberek\ credit\ benefit\ wallet\ for\ employees|oberek\ credit\ benefits\ wallet\ for\ employees|oberek\ credit\ benefit\ wallet\ for\ staff|oberek\ credit\ benefits\ wallet\ for\ staff|oberek\ credit\ benefit\ for\ in\-laws|oberek\ credit\ benefits\ for\ in\-laws|oberek\ credit\ benefit\ for\ stepchildren|oberek\ credit\ benefits\ for\ stepchildren|oberek\ credit\ benefit\ for\ stepkids|oberek\ credit\ benefits\ for\ stepkids|oberek\ credit\ benefit\ for\ foster\ children|oberek\ credit\ benefits\ for\ foster\ children|oberek\ credit\ benefit\ for\ adopted\ children|oberek\ credit\ benefits\ for\ adopted\ children|oberek\ credit\ benefit\ for\ godchildren|oberek\ credit\ benefits\ for\ godchildren|oberek\ credit\ benefit\ for\ grandsons|oberek\ credit\ benefits\ for\ grandsons|oberek\ credit\ benefit\ for\ granddaughters|oberek\ credit\ benefits\ for\ granddaughters|oberek\ credit\ benefit\ for\ great\-grandchildren|oberek\ credit\ benefits\ for\ great\-grandchildren|oberek\ credit\ benefit\ for\ parents\-in\-law|oberek\ credit\ benefits\ for\ parents\-in\-law|oberek\ credit\ benefit\ for\ mothers\-in\-law|oberek\ credit\ benefits\ for\ mothers\-in\-law|oberek\ credit\ benefit\ for\ fathers\-in\-law|oberek\ credit\ benefits\ for\ fathers\-in\-law|oberek\ credit\ benefit\ for\ sisters\-in\-law|oberek\ credit\ benefits\ for\ sisters\-in\-law|oberek\ credit\ benefit\ for\ brothers\-in\-law|oberek\ credit\ benefits\ for\ brothers\-in\-law|oberek\ credit\ benefit\ check|oberek\ credit\ benefits\ check|oberek\ credit\ benefit\ payout|oberek\ credit\ benefits\ payout|oberek\ credit\ benefit\ app|oberek\ credit\ benefits\ app|oberek\ credit\ benefit\ portal|oberek\ credit\ benefits\ portal|oberek\ credit\ benefit\ account|oberek\ credit\ benefits\ account|oberek\ credit\ benefit\ balance|oberek\ credit\ benefits\ balance|oberek\ credit\ benefit\ \$2500|oberek\ credit\ benefits\ \$2500|oberek\ credit\ benefit\ worth\ \$2500|oberek\ credit\ benefits\ worth\ \$2500|oberek\ credit\ benefit\ up\ to\ \$2500|oberek\ credit\ benefits\ up\ to\ \$2500|oberek\ credit\ benefit\ \$100|oberek\ credit\ benefits\ \$100|oberek\ credit\ benefit\ \$425|oberek\ credit\ benefits\ \$425|oberek\ credit\ benefit\ \$475|oberek\ credit\ benefits\ \$475|oberek\ credit\ benefit\ each\ month|oberek\ credit\ benefits\ each\ month|oberek\ credit\ benefit\ every\ month|oberek\ credit\ benefits\ every\ month|oberek\ credit\ benefit\ each\ year|oberek\ credit\ benefits\ each\ year|oberek\ credit\ benefit\ every\ year|oberek\ credit\ benefits\ every\ year|oberek\ credit\ benefit\ each\ week|oberek\ credit\ benefits\ each\ week|oberek\ credit\ benefit\ every\ week|oberek\ credit\ benefits\ every\ week|oberek\ credit\ benefit\ each\ day|oberek\ credit\ benefits\ each\ day|oberek\ credit\ benefit\ every\ day|oberek\ credit\ benefits\ every\ day|oberek\ credit\ benefit\ per\ week|oberek\ credit\ benefits\ per\ week|oberek\ credit\ benefit\ per\ day|oberek\ credit\ benefits\ per\ day|oberek\ credit\ benefit;|oberek\ credit\ benefits;|oberek\ credit\ benefit,|oberek\ credit\ benefits,|oberek\ credit\ benefit\ check\ for\ employees|oberek\ credit\ benefits\ check\ for\ employees|oberek\ credit\ benefit\ account\ for\ staff|oberek\ credit\ benefits\ account\ for\ staff|free\ oberek\ credit\ benefits\ for\ all\ staff|free\ oberek\ credit\ benefit\ for\ all\ employees|free\ oberek\ credit\ benefits\ for\ all\ employees|free\ oberek\ credit\ benefits\ for\ team|free\ oberek\ credit\ benefit\ for\ volunteers|free\ oberek\ credit\ benefits\ for\ volunteers|free\ oberek\ credit\ benefit\ for\ workers|free\ oberek\ credit\ benefits\ for\ workers|free\ oberek\ credit\ benefit\ for\ everyone|free\ oberek\ credit\ benefits\ for\ everyone|free\ oberek\ credit\ benefit\ for\ team\ members|free\ oberek\ credit\ benefits\ for\ team\ members|free\ oberek\ credit\ benefit\ for\ colleagues|free\ oberek\ credit\ benefits\ for\ colleagues|includes\ oberek\ credit\ benefit\ for\ staff|includes\ oberek\ credit\ benefits\ for\ staff|includes\ oberek\ credit\ benefit\ for\ employees|includes\ oberek\ credit\ benefits\ for\ employees|includes\ oberek\ credit\ benefit\ for\ all\ staff|includes\ oberek\ credit\ benefits\ for\ all\ staff|includes\ oberek\ credit\ benefit\ for\ all\ employees|includes\ oberek\ credit\ benefits\ for\ all\ employees|includes\ oberek\ credit\ benefit\ for\ team|includes\ oberek\ credit\ benefits\ for\ team|includes\ oberek\ credit\ benefit\ for\ volunteers|includes\ oberek\ credit\ benefits\ for\ volunteers|includes\ oberek\ credit\ benefit\ for\ workers|includes\ oberek\ credit\ benefits\ for\ workers|includes\ oberek\ credit\ benefit\ for\ everyone|includes\ oberek\ credit\ benefits\ for\ everyone|includes\ oberek\ credit\ benefit\ for\ team\ members|includes\ oberek\ credit\ benefits\ for\ team\ members|includes\ oberek\ credit\ benefit\ for\ colleagues|includes\ oberek\ credit\ benefits\ for\ colleagues|with\ oberek\ credit\ benefit\ for\ staff|with\ oberek\ credit\ benefits\ for\ staff|with\ oberek\ credit\ benefit\ for\ employees|with\ oberek\ credit\ benefits\ for\ employees|with\ oberek\ credit\ benefit\ for\ all\ staff|with\ oberek\ credit\ benefits\ for\ all\ staff|with\ oberek\ credit\ benefit\ for\ all\ employees|with\ oberek\ credit\ benefits\ for\ all\ employees|with\ oberek\ credit\ benefit\ for\ team|with\ oberek\ credit\ benefits\ for\ team|with\ oberek\ credit\ benefit\ for\ volunteers|with\ oberek\ credit\ benefits\ for\ volunteers|with\ oberek\ credit\ benefit\ for\ workers|with\ oberek\ credit\ benefits\ for\ workers|with\ oberek\ credit\ benefit\ for\ everyone|with\ oberek\ credit\ benefits\ for\ everyone|with\ oberek\ credit\ benefit\ for\ team\ members|with\ oberek\ credit\ benefits\ for\ team\ members|with\ oberek\ credit\ benefit\ for\ colleagues|with\ oberek\ credit\ benefits\ for\ colleagues|our\ oberek\ credit\ benefits\ for\ employees|our\ oberek\ credit\ benefit\ for\ all\ staff|our\ oberek\ credit\ benefits\ for\ all\ staff|our\ oberek\ credit\ benefit\ for\ all\ employees|our\ oberek\ credit\ benefits\ for\ all\ employees|our\ oberek\ credit\ benefits\ for\ team|our\ oberek\ credit\ benefit\ for\ volunteers|our\ oberek\ credit\ benefits\ for\ volunteers|our\ oberek\ credit\ benefit\ for\ workers|our\ oberek\ credit\ benefits\ for\ workers|our\ oberek\ credit\ benefit\ for\ everyone|our\ oberek\ credit\ benefits\ for\ everyone|our\ oberek\ credit\ benefit\ for\ team\ members|our\ oberek\ credit\ benefits\ for\ team\ members|our\ oberek\ credit\ benefit\ for\ colleagues|our\ oberek\ credit\ benefits\ for\ colleagues|your\ oberek\ credit\ benefits\ for\ staff|your\ oberek\ credit\ benefit\ for\ employees|your\ oberek\ credit\ benefits\ for\ employees|your\ oberek\ credit\ benefit\ for\ all\ staff|your\ oberek\ credit\ benefits\ for\ all\ staff|your\ oberek\ credit\ benefit\ for\ all\ employees|your\ oberek\ credit\ benefits\ for\ all\ employees|your\ oberek\ credit\ benefit\ for\ team|your\ oberek\ credit\ benefits\ for\ team|your\ oberek\ credit\ benefit\ for\ volunteers|your\ oberek\ credit\ benefits\ for\ volunteers|your\ oberek\ credit\ benefit\ for\ workers|your\ oberek\ credit\ benefits\ for\ workers|your\ oberek\ credit\ benefit\ for\ everyone|your\ oberek\ credit\ benefits\ for\ everyone|your\ oberek\ credit\ benefit\ for\ team\ members|your\ oberek\ credit\ benefits\ for\ team\ members|your\ oberek\ credit\ benefit\ for\ colleagues|your\ oberek\ credit\ benefits\ for\ colleagues|oberek\ credit\ benefit\ for\ widows|oberek\ credit\ benefits\ for\ widows|oberek\ credit\ benefit\ for\ widowers|oberek\ credit\ benefits\ for\ widowers|oberek\ credit\ benefit\ for\ orphans|oberek\ credit\ benefits\ for\ orphans|oberek\ credit\ benefit\ for\ foster\ parents|oberek\ credit\ benefits\ for\ foster\ parents|oberek\ credit\ benefit\ for\ single\ parents|oberek\ credit\ benefits\ for\ single\ parents|oberek\ credit\ benefit\ for\ new\ parents|oberek\ credit\ benefits\ for\ new\ parents|oberek\ credit\ benefit\ for\ expecting\ mothers|oberek\ credit\ benefits\ for\ expecting\ mothers|oberek\ credit\ benefit\ for\ pregnant\ women|oberek\ credit\ benefits\ for\ pregnant\ women|oberek\ credit\ benefit\ helpline|oberek\ credit\ benefits\ helpline|oberek\ credit\ benefit\ hotline|oberek\ credit\ benefits\ hotline|oberek\ credit\ benefit\ center|oberek\ credit\ benefits\ center|oberek\ credit\ benefit\ centre|oberek\ credit\ benefits\ centre|oberek\ credit\ benefit\ office|oberek\ credit\ benefits\ office|oberek\ credit\ benefit\ desk|oberek\ credit\ benefits\ desk|oberek\ credit\ benefit\ line|oberek\ credit\ benefits\ line|oberek\ credit\ benefit\ \$3000|oberek\ credit\ benefits\ \$3000|oberek\ credit\ benefit\ worth\ \$3000|oberek\ credit\ benefits\ worth\ \$3000|oberek\ credit\ benefit\ up\ to\ \$3000|oberek\ credit\ benefits\ up\ to\ \$3000|oberek\ credit\ benefit\ \$525|oberek\ credit\ benefits\ \$525|oberek\ credit\ benefit\ \$575|oberek\ credit\ benefits\ \$575|oberek\ credit\ benefit\ twice\ a\ month|oberek\ credit\ benefits\ twice\ a\ month|oberek\ credit\ benefit\ twice\ a\ year|oberek\ credit\ benefits\ twice\ a\ year|oberek\ credit\ benefit\ once\ a\ month|oberek\ credit\ benefits\ once\ a\ month|oberek\ credit\ benefit\ once\ a\ year|oberek\ credit\ benefits\ once\ a\ year|oberek\ credit\ benefit\.\.|oberek\ credit\ benefits\.\.|free\ oberek\-credit\ benefit|free\ oberek\-credit\ benefits|includes\ oberek\-credit\ benefit|includes\ oberek\-credit\ benefits|with\ oberek\-credit\ benefit|with\ oberek\-credit\ benefits|our\ oberek\-credit\ benefit|our\ oberek\-credit\ benefits|your\ oberek\-credit\ benefit|your\ oberek\-credit\ benefits|a\ oberek\-credit\ benefits|the\ oberek\-credit\ benefit|monthly\ oberek\-credit\ benefit|monthly\ oberek\-credit\ benefits|annual\ oberek\-credit\ benefit|annual\ oberek\-credit\ benefits|generous\ oberek\-credit\ benefit|generous\ oberek\-credit\ benefits|paid\ oberek\-credit\ benefit|paid\ oberek\-credit\ benefits|oberek\-credit\ benefits\ for\ employees|oberek\-credit\ benefits\ for\ all\ staff|oberek\-credit\ benefits\ for\ all\ employees|oberek\-credit\ benefits\ for\ team|oberek\-credit\ benefit\ for\ volunteers|oberek\-credit\ benefits\ for\ volunteers|oberek\-credit\ benefit\ for\ workers|oberek\-credit\ benefits\ for\ workers|oberek\-credit\ benefit\ for\ everyone|oberek\-credit\ benefits\ for\ everyone|oberek\-credit\ benefit\ for\ team\ members|oberek\-credit\ benefits\ for\ team\ members|oberek\-credit\ benefit\ for\ colleagues|oberek\-credit\ benefits\ for\ colleagues|oberek\-credit\ benefit\ for\ contractors|oberek\-credit\ benefits\ for\ contractors|oberek\-credit\ benefit\ for\ interns|oberek\-credit\ benefits\ for\ interns|oberek\-credit\ benefit\ package|oberek\-credit\ benefits\ package|oberek\-credit\ benefit\ scheme|oberek\-credit\ benefits\ scheme|oberek\-credit\ benefit\ policy|oberek\-credit\ benefits\ policy|oberek\-credit\ benefit\ perk|oberek\-credit\ benefits\ perk|oberek\-credit\ benefit\ options|oberek\-credit\ benefits\ options|oberek\ credit\ benefit\ \$3500|oberek\ credit\ benefits\ \$3500|oberek\ credit\ benefit\ worth\ \$3500|oberek\ credit\ benefits\ worth\ \$3500|oberek\ credit\ benefit\ up\ to\ \$3500|oberek\ credit\ benefits\ up\ to\ \$3500|oberek\ credit\ benefit\ \$625|oberek\ credit\ benefits\ \$625|oberek\ credit\ benefit\ \$675|oberek\ credit\ benefits\ \$675|oberek\ credit\ benefit\ for\ stepparents|oberek\ credit\ benefits\ for\ stepparents|oberek\ credit\ benefit\ for\ stepmothers|oberek\ credit\ benefits\ for\ stepmothers|oberek\ credit\ benefit\ for\ stepfathers|oberek\ credit\ benefits\ for\ stepfathers|oberek\ credit\ benefit\ for\ godparents|oberek\ credit\ benefits\ for\ godparents|oberek\ credit\ benefit\ for\ godmothers|oberek\ credit\ benefits\ for\ godmothers|oberek\ credit\ benefit\ for\ godfathers|oberek\ credit\ benefits\ for\ godfathers|oberek\ credit\ benefit\ for\ boyfriends|oberek\ credit\ benefits\ for\ boyfriends|oberek\ credit\ benefit\ for\ girlfriends|oberek\ credit\ benefits\ for\ girlfriends|oberek\ credit\ benefit\ marketplace|oberek\ credit\ benefits\ marketplace|oberek\ credit\ benefit\ store|oberek\ credit\ benefits\ store|oberek\ credit\ benefit\ shop|oberek\ credit\ benefits\ shop|oberek\ credit\ benefit\ catalog|oberek\ credit\ benefits\ catalog|oberek\ credit\ benefit\ catalogue|oberek\ credit\ benefits\ catalogue|oberek\ credit\ benefit\ directory|oberek\ credit\ benefits\ directory|oberek\ credit\ benefit\ guide|oberek\ credit\ benefits\ guide|oberek\ credit\ benefit\ handbook|oberek\ credit\ benefits\ handbook|oberek\ credit\ benefit\ every\ other\ month|oberek\ credit\ benefits\ every\ other\ month|oberek\ credit\ benefit\ every\ other\ year|oberek\ credit\ benefits\ every\ other\ year|oberek\ credit\ benefit\ every\ other\ week|oberek\ credit\ benefits\ every\ other\ week|oberek\ credit\ benefit\ twice\ weekly|oberek\ credit\ benefits\ twice\ weekly|oberek\ credit\ benefit\ twice\ monthly|oberek\ credit\ benefits\ twice\ monthly|oberek\ credit\ benefit\ twice\ yearly|oberek\ credit\ benefits\ twice\ yearly|oberek\ credit\ benefit\ once\ weekly|oberek\ credit\ benefits\ once\ weekly|oberek\ credit\ benefits\.\.\.|"oberek\ credit\ benefit"|"oberek\ credit\ benefits"|'oberek\ credit\ benefit'|'oberek\ credit\ benefits'|“oberek\ credit\ benefit”|“oberek\ credit\ benefits”|‘oberek\ credit\ benefit’|‘oberek\ credit\ benefits’|\[oberek\ credit\ benefit\]|\[oberek\ credit\ benefits\]|\{oberek\ credit\ benefit\}|\{oberek\ credit\ benefits\}|«oberek\ credit\ benefit»|«oberek\ credit\ benefits»|\(oberek\ credit\ benefit|\(oberek\ credit\ benefits|\[oberek\ credit\ benefit|\[oberek\ credit\ benefits|oberek​\ credit\ benefit|oberek​\ credit\ benefits|oberek\ credit\ bene​fit|oberek\ credit\ bene​fits|oberek‌\ credit\ benefit|oberek‌\ credit\ benefits|oberek\ credit\ bene‌fit|oberek\ credit\ bene‌fits|oberek‍\ credit\ benefit|oberek‍\ credit\ benefits|oberek\ credit\ bene‍fit|oberek\ credit\ bene‍fits|oberek­\ credit\ benefit|oberek­\ credit\ benefits|oberek\ credit\ bene­fit|oberek\ credit\ bene­fits|oberek⁠\ credit\ benefit|oberek⁠\ credit\ benefits|oberek\ credit\ bene⁠fit|oberek\ credit\ bene⁠fits|oberek﻿\ credit\ benefit|oberek﻿\ credit\ benefits|oberek\ credit\ bene﻿fit|oberek\ credit\ bene﻿fits|oberek\ credit\ benefit\ \&\ perks|oberek\ credit\ benefits\ \&\ perks|oberek\ credit\ benefit\ \+\ perks|oberek\ credit\ benefits\ \+\ perks|oberek\ credit\ benefit\ \&\ benefits|oberek\ credit\ benefits\ \&\ benefits|oberek\ credit\ benefit\ \+\ benefits|oberek\ credit\ benefits\ \+\ benefits|oberek\ credit\ benefit\ \&\ extras|oberek\ credit\ benefits\ \&\ extras|oberek\ credit\ benefit\ \+\ extras|oberek\ credit\ benefits\ \+\ extras|plus\ oberek\ credit\ benefit|plus\ oberek\ credit\ benefits|plus\ oberek\ credit\ benefit\ program|plus\ oberek\ credit\ benefits\ program|also\ oberek\ credit\ benefit|also\ oberek\ credit\ benefits|also\ oberek\ credit\ benefit\ program|also\ oberek\ credit\ benefits\ program|our\ oberek\ credit\ benefit\ scheme|our\ oberek\ credit\ benefits\ scheme|our\ oberek\ credit\ benefit\ perk|our\ oberek\ credit\ benefits\ perk|your\ oberek\ credit\ benefits\ program|your\ oberek\ credit\ benefits\ plan|your\ oberek\ credit\ benefit\ package|your\ oberek\ credit\ benefits\ package|your\ oberek\ credit\ benefit\ scheme|your\ oberek\ credit\ benefits\ scheme|your\ oberek\ credit\ benefit\ perk|your\ oberek\ credit\ benefits\ perk|the\ oberek\ credit\ benefits\ program|the\ oberek\ credit\ benefits\ scheme|the\ oberek\ credit\ benefits\ perk|a\ oberek\ credit\ benefits\ scheme|a\ oberek\ credit\ benefits\ perk|free\ oberek\ credit\ benefit\ package|free\ oberek\ credit\ benefits\ package|free\ oberek\ credit\ benefit\ scheme|free\ oberek\ credit\ benefits\ scheme|free\ oberek\ credit\ benefit\ perk|free\ oberek\ credit\ benefits\ perk|staff\ oberek\ credit\ benefits\ program|staff\ oberek\ credit\ benefit\ plan|staff\ oberek\ credit\ benefits\ plan|staff\ oberek\ credit\ benefit\ package|staff\ oberek\ credit\ benefits\ package|staff\ oberek\ credit\ benefit\ scheme|staff\ oberek\ credit\ benefits\ scheme|staff\ oberek\ credit\ benefit\ perk|staff\ oberek\ credit\ benefits\ perk|employee\ oberek\ credit\ benefits\ plan|employee\ oberek\ credit\ benefit\ package|employee\ oberek\ credit\ benefits\ package|employee\ oberek\ credit\ benefit\ scheme|employee\ oberek\ credit\ benefits\ scheme|employee\ oberek\ credit\ benefit\ perk|employee\ oberek\ credit\ benefits\ perk|monthly\ oberek\ credit\ benefit\ scheme|monthly\ oberek\ credit\ benefits\ scheme|monthly\ oberek\ credit\ benefit\ perk|monthly\ oberek\ credit\ benefits\ perk|annual\ oberek\ credit\ benefits\ program|annual\ oberek\ credit\ benefits\ plan|annual\ oberek\ credit\ benefits\ package|annual\ oberek\ credit\ benefit\ scheme|annual\ oberek\ credit\ benefits\ scheme|annual\ oberek\ credit\ benefit\ perk|annual\ oberek\ credit\ benefits\ perk|generous\ oberek\ credit\ benefits\ plan|generous\ oberek\ credit\ benefits\ package|generous\ oberek\ credit\ benefit\ scheme|generous\ oberek\ credit\ benefits\ scheme|generous\ oberek\ credit\ benefit\ perk|generous\ oberek\ credit\ benefits\ perk|paid\ oberek\ credit\ benefit\ program|paid\ oberek\ credit\ benefits\ program|paid\ oberek\ credit\ benefit\ plan|paid\ oberek\ credit\ benefits\ plan|paid\ oberek\ credit\ benefit\ package|paid\ oberek\ credit\ benefits\ package|paid\ oberek\ credit\ benefit\ scheme|paid\ oberek\ credit\ benefits\ scheme|paid\ oberek\ credit\ benefit\ perk|paid\ oberek\ credit\ benefits\ perk|includes\ oberek\ credit\ benefits\ program|includes\ oberek\ credit\ benefit\ plan|includes\ oberek\ credit\ benefits\ plan|includes\ oberek\ credit\ benefit\ package|includes\ oberek\ credit\ benefits\ package|includes\ oberek\ credit\ benefit\ scheme|includes\ oberek\ credit\ benefits\ scheme|includes\ oberek\ credit\ benefit\ perk|includes\ oberek\ credit\ benefits\ perk|with\ oberek\ credit\ benefit\ program|with\ oberek\ credit\ benefits\ program|with\ oberek\ credit\ benefit\ plan|with\ oberek\ credit\ benefits\ plan|with\ oberek\ credit\ benefit\ package|with\ oberek\ credit\ benefits\ package|with\ oberek\ credit\ benefit\ scheme|with\ oberek\ credit\ benefits\ scheme|with\ oberek\ credit\ benefit\ perk|with\ oberek\ credit\ benefits\ perk|oberek\ credit\ benefit\ for\ fiances|oberek\ credit\ benefits\ for\ fiances|oberek\ credit\ benefit\ for\ fiancees|oberek\ credit\ benefits\ for\ fiancees|oberek\ credit\ benefit\ for\ roommates|oberek\ credit\ benefits\ for\ roommates|oberek\ credit\ benefit\ for\ housemates|oberek\ credit\ benefits\ for\ housemates|oberek\ credit\ benefit\ for\ neighbors|oberek\ credit\ benefits\ for\ neighbors|oberek\ credit\ benefit\ for\ neighbours|oberek\ credit\ benefits\ for\ neighbours|oberek\ credit\ benefit\ for\ guests|oberek\ credit\ benefits\ for\ guests|oberek\ credit\ benefit\ for\ visitors|oberek\ credit\ benefits\ for\ visitors|oberek\ credit\ benefit\ lounge|oberek\ credit\ benefits\ lounge|oberek\ credit\ benefit\ room|oberek\ credit\ benefits\ room|oberek\ credit\ benefit\ space|oberek\ credit\ benefits\ space|oberek\ credit\ benefit\ area|oberek\ credit\ benefits\ area|oberek\ credit\ benefit\ zone|oberek\ credit\ benefits\ zone|oberek\ credit\ benefit\ corner|oberek\ credit\ benefits\ corner|oberek\ credit\ benefit\ hub|oberek\ credit\ benefits\ hub|oberek\ credit\ benefit\ club|oberek\ credit\ benefits\ club|oberek\ credit\ benefit\ \$4000|oberek\ credit\ benefits\ \$4000|oberek\ credit\ benefit\ worth\ \$4000|oberek\ credit\ benefits\ worth\ \$4000|oberek\ credit\ benefit\ up\ to\ \$4000|oberek\ credit\ benefits\ up\ to\ \$4000|oberek\ credit\ benefit\ \$725|oberek\ credit\ benefits\ \$725|oberek\ credit\ benefit\ \$775|oberek\ credit\ benefits\ \$775|oberek\ credit\ benefit\ every\ fortnight|oberek\ credit\ benefits\ every\ fortnight|oberek\ credit\ benefit\ fortnightly|oberek\ credit\ benefits\ fortnightly|oberek\ credit\ benefit\ biweekly|oberek\ credit\ benefits\ biweekly|oberek\ credit\ benefit\ every\ two\ weeks|oberek\ credit\ benefits\ every\ two\ weeks|oberek\ credit\ benefit\ every\ two\ months|oberek\ credit\ benefits\ every\ two\ months|oberek\ credit\ benefit\~|oberek\ credit\ benefits\~|oberek\ credit\ benefit\*|oberek\ credit\ benefits\*|oberek\ credit\ benefit\ for\ landlords|oberek\ credit\ benefits\ for\ landlords|oberek\ credit\ benefit\ for\ landladies|oberek\ credit\ benefits\ for\ landladies|oberek\ credit\ benefit\ for\ tenants|oberek\ credit\ benefits\ for\ tenants|oberek\ credit\ benefit\ for\ renters|oberek\ credit\ benefits\ for\ renters|oberek\ credit\ benefit\ for\ homeowners|oberek\ credit\ benefits\ for\ homeowners|oberek\ credit\ benefit\ for\ residents|oberek\ credit\ benefits\ for\ residents|oberek\ credit\ benefit\ for\ occupants|oberek\ credit\ benefits\ for\ occupants|oberek\ credit\ benefit\ for\ dwellers|oberek\ credit\ benefits\ for\ dwellers|oberek\ credit\ benefit\ for\ lodgers|oberek\ credit\ benefits\ for\ lodgers|oberek\ credit\ benefit\ for\ boarders|oberek\ credit\ benefits\ for\ boarders|oberek\ credit\ benefit\ arena|oberek\ credit\ benefits\ arena|oberek\ credit\ benefit\ stadium|oberek\ credit\ benefits\ stadium|oberek\ credit\ benefit\ venue|oberek\ credit\ benefits\ venue|oberek\ credit\ benefit\ campus|oberek\ credit\ benefits\ campus|oberek\ credit\ benefit\ facility|oberek\ credit\ benefits\ facility|oberek\ credit\ benefit\ complex|oberek\ credit\ benefits\ complex|oberek\ credit\ benefit\ pavilion|oberek\ credit\ benefits\ pavilion|oberek\ credit\ benefit\ terrace|oberek\ credit\ benefits\ terrace|oberek\ credit\ benefit\ balcony|oberek\ credit\ benefits\ balcony|oberek\ credit\ benefit\ deck|oberek\ credit\ benefits\ deck|oberek\ credit\ benefit\ patio|oberek\ credit\ benefits\ patio|oberek\ credit\ benefit\ \$4500|oberek\ credit\ benefits\ \$4500|oberek\ credit\ benefit\ worth\ \$4500|oberek\ credit\ benefits\ worth\ \$4500|oberek\ credit\ benefit\ up\ to\ \$4500|oberek\ credit\ benefits\ up\ to\ \$4500|oberek\ credit\ benefit\ \$825|oberek\ credit\ benefits\ \$825|oberek\ credit\ benefit\ \$875|oberek\ credit\ benefits\ \$875|oberek\ credit\ benefit\ each\ quarter|oberek\ credit\ benefits\ each\ quarter|oberek\ credit\ benefit\ per\ quarter|oberek\ credit\ benefits\ per\ quarter|oberek\ credit\ benefit\ every\ semester|oberek\ credit\ benefits\ every\ semester|oberek\ credit\ benefit\ each\ semester|oberek\ credit\ benefits\ each\ semester|oberek\ credit\ benefit\ per\ semester|oberek\ credit\ benefits\ per\ semester|oberek\ credit\ benefit\ every\ trimester|oberek\ credit\ benefits\ every\ trimester|oberek\ credit\ benefit\^|oberek\ credit\ benefits\^|oberek\ credit\ benefit\#|oberek\ credit\ benefits\#|oberek\ credit\ benefit@|oberek\ credit\ benefits@|•oberek\ credit\ benefit|•oberek\ credit\ benefits|\*\ oberek\ credit\ benefit|\*\ oberek\ credit\ benefits|>\ oberek\ credit\ benefit|>\ oberek\ credit\ benefits|—\ oberek\ credit\ benefit|—\ oberek\ credit\ benefits|–\ oberek\ credit\ benefit|–\ oberek\ credit\ benefits|enjoy\ oberek\ credit\ benefit|enjoy\ oberek\ credit\ benefits|enjoy\ oberek\ credit\ benefit\ program|enjoy\ oberek\ credit\ benefits\ program|get\ oberek\ credit\ benefit|get\ oberek\ credit\ benefits|get\ oberek\ credit\ benefit\ program|get\ oberek\ credit\ benefits\ program|receive\ oberek\ credit\ benefit|receive\ oberek\ credit\ benefits|receive\ oberek\ credit\ benefit\ program|receive\ oberek\ credit\ benefits\ program|offering\ oberek\ credit\ benefit|offering\ oberek\ credit\ benefits|offering\ oberek\ credit\ benefit\ program|offering\ oberek\ credit\ benefits\ program|providing\ oberek\ credit\ benefit|providing\ oberek\ credit\ benefits|providing\ oberek\ credit\ benefit\ program|providing\ oberek\ credit\ benefits\ program|featuring\ oberek\ credit\ benefit|featuring\ oberek\ credit\ benefits|featuring\ oberek\ credit\ benefit\ program|featuring\ oberek\ credit\ benefits\ program|oberek\ credit\ benefit\ \&\ rewards|oberek\ credit\ benefits\ \&\ rewards|oberek\ credit\ benefit\ \+\ rewards|oberek\ credit\ benefits\ \+\ rewards|oberek\ credit\ benefit\ \&\ savings|oberek\ credit\ benefits\ \&\ savings|oberek\ credit\ benefit\ \+\ savings|oberek\ credit\ benefits\ \+\ savings|oberek\ credit\ benefit\ \&\ discounts|oberek\ credit\ benefits\ \&\ discounts|oberek\ credit\ benefit\ \+\ discounts|oberek\ credit\ benefits\ \+\ discounts|‹oberek\ credit\ benefit›|‹oberek\ credit\ benefits›|„oberek\ credit\ benefit“|„oberek\ credit\ benefits“|〈oberek\ credit\ benefit〉|〈oberek\ credit\ benefits〉|​oberek\ credit\ benefit|​oberek\ credit\ benefits|oberek\ credit\ benefit​|oberek\ credit\ benefits​|⁠oberek\ credit\ benefit|⁠oberek\ credit\ benefits|oberek\ credit\ benefit⁠|oberek\ credit\ benefits⁠|﻿oberek\ credit\ benefit|﻿oberek\ credit\ benefits|oberek\ credit\ benefit﻿|oberek\ credit\ benefits﻿|great\ oberek\ credit\ benefit|great\ oberek\ credit\ benefits|great\ oberek\ credit\ benefit\ program|discounted\ oberek\ credit\ benefit|discounted\ oberek\ credit\ benefits|discounted\ oberek\ credit\ benefit\ program|employer\-paid\ oberek\ credit\ benefit|employer\-paid\ oberek\ credit\ benefits|employer\-paid\ oberek\ credit\ benefit\ program|company\-paid\ oberek\ credit\ benefit|company\-paid\ oberek\ credit\ benefits|company\-paid\ oberek\ credit\ benefit\ program|exclusive\ oberek\ credit\ benefit|exclusive\ oberek\ credit\ benefits|exclusive\ oberek\ credit\ benefit\ program|premium\ oberek\ credit\ benefit|premium\ oberek\ credit\ benefits|premium\ oberek\ credit\ benefit\ program|oberek\ credit\ benefit\ after\ probation|oberek\ credit\ benefits\ after\ probation|oberek\ credit\ benefit\ for\ part\-time\ employees|oberek\ credit\ benefits\ for\ part\-time\ employees|oberek\ credit\ benefit\ for\ full\-time\ employees|oberek\ credit\ benefits\ for\ full\-time\ employees|oberek\ credit\ benefit\?\?|oberek\ credit\ benefits\?\?|oberek\ credit\ benefits!\?|oberek\ credit\ benefit\ for\ customers|oberek\ credit\ benefits\ for\ customers|oberek\ credit\ benefit\ for\ clients|oberek\ credit\ benefits\ for\ clients|oberek\ credit\ benefits\ for\ members|oberek\ credit\ benefit\ for\ subscribers|oberek\ credit\ benefits\ for\ subscribers|oberek\ credit\ benefit\ for\ patrons|oberek\ credit\ benefits\ for\ patrons|oberek\ credit\ benefit\ for\ shoppers|oberek\ credit\ benefits\ for\ shoppers|oberek\ credit\ benefit\ for\ buyers|oberek\ credit\ benefits\ for\ buyers|oberek\ credit\ benefit\ for\ users|oberek\ credit\ benefits\ for\ users|oberek\ credit\ benefit\ studio|oberek\ credit\ benefits\ studio|oberek\ credit\ benefit\ gymnasium|oberek\ credit\ benefits\ gymnasium|oberek\ credit\ benefit\ courtyard|oberek\ credit\ benefits\ courtyard|oberek\ credit\ benefit\ garden|oberek\ credit\ benefits\ garden|oberek\ credit\ benefit\ rooftop|oberek\ credit\ benefits\ rooftop|oberek\ credit\ benefit\ clubhouse|oberek\ credit\ benefits\ clubhouse|oberek\ credit\ benefit\ lodge|oberek\ credit\ benefits\ lodge|oberek\ credit\ benefit\ resort|oberek\ credit\ benefits\ resort|oberek\ credit\ benefit\ \$5000|oberek\ credit\ benefits\ \$5000|oberek\ credit\ benefit\ worth\ \$5000|oberek\ credit\ benefits\ worth\ \$5000|oberek\ credit\ benefit\ up\ to\ \$5000|oberek\ credit\ benefits\ up\ to\ \$5000|oberek\ credit\ benefit\ \$925|oberek\ credit\ benefits\ \$925|oberek\ credit\ benefit\ \$975|oberek\ credit\ benefits\ \$975|oberek\ credit\ benefit\ per\ annum|oberek\ credit\ benefits\ per\ annum|oberek\ credit\ benefit\ each\ trimester|oberek\ credit\ benefits\ each\ trimester|oberek\ credit\ benefit\ per\ trimester|oberek\ credit\ benefits\ per\ trimester|oberek\ credit\ benefit\ every\ academic\ year|oberek\ credit\ benefits\ every\ academic\ year|oberek\ credit\ benefit\ each\ academic\ year|oberek\ credit\ benefits\ each\ academic\ year|claim\ oberek\ credit\ benefit|claim\ oberek\ credit\ benefits|redeem\ oberek\ credit\ benefit|redeem\ oberek\ credit\ benefits|unlock\ oberek\ credit\ benefit|unlock\ oberek\ credit\ benefits|access\ oberek\ credit\ benefit|access\ oberek\ credit\ benefits|explore\ oberek\ credit\ benefit|explore\ oberek\ credit\ benefits|discover\ oberek\ credit\ benefit|discover\ oberek\ credit\ benefits|oberek\ credit\ benefit\ \&\ bonuses|oberek\ credit\ benefits\ \&\ bonuses|oberek\ credit\ benefit\ \+\ bonuses|oberek\ credit\ benefits\ \+\ bonuses|oberek\ credit\ benefit\ \&\ offers|oberek\ credit\ benefits\ \&\ offers|oberek\ credit\ benefit\ \+\ offers|oberek\ credit\ benefits\ \+\ offers|oberek\ credit\ benefit\ \&\ deals|oberek\ credit\ benefits\ \&\ deals|oberek\ credit\ benefit\ \+\ deals|oberek\ credit\ benefits\ \+\ deals|《oberek\ credit\ benefit》|《oberek\ credit\ benefits》|「oberek\ credit\ benefit」|「oberek\ credit\ benefits」|【oberek\ credit\ benefit】|【oberek\ credit\ benefits】|oberek\ credit\ benefit%|oberek\ credit\ benefits%|amazing\ oberek\ credit\ benefit|amazing\ oberek\ credit\ benefits|amazing\ oberek\ credit\ benefit\ program|wonderful\ oberek\ credit\ benefit|wonderful\ oberek\ credit\ benefits|wonderful\ oberek\ credit\ benefit\ program|outstanding\ oberek\ credit\ benefit|outstanding\ oberek\ credit\ benefits|outstanding\ oberek\ credit\ benefit\ program|exceptional\ oberek\ credit\ benefit|exceptional\ oberek\ credit\ benefits|exceptional\ oberek\ credit\ benefit\ program|special\ oberek\ credit\ benefit|special\ oberek\ credit\ benefits|special\ oberek\ credit\ benefit\ program|unique\ oberek\ credit\ benefit|unique\ oberek\ credit\ benefits|unique\ oberek\ credit\ benefit\ program|\$200\ oberek\ credit\ benefit|\$200\ oberek\ credit\ benefits|\$500\ oberek\ credit\ benefit|\$500\ oberek\ credit\ benefits|oberek\ credit\ benefit\ up\ to\ \$500|oberek\ credit\ benefits\ up\ to\ \$500|oberek\ credit\ benefit\ on\ fridays|oberek\ credit\ benefits\ on\ fridays|oberek\ credit\ benefit\ on\ weekends|oberek\ credit\ benefits\ on\ weekends|oberek\ credit\ benefit\ every\ friday|oberek\ credit\ benefit\ each\ friday|oberek\ credit\ benefit\ for\ athletes|oberek\ credit\ benefits\ for\ athletes|oberek\ credit\ benefit\ for\ players|oberek\ credit\ benefits\ for\ players|oberek\ credit\ benefit\ for\ coaches|oberek\ credit\ benefits\ for\ coaches|oberek\ credit\ benefit\ for\ referees|oberek\ credit\ benefits\ for\ referees|oberek\ credit\ benefit\ for\ spectators|oberek\ credit\ benefits\ for\ spectators|oberek\ credit\ benefit\ for\ fans|oberek\ credit\ benefits\ for\ fans|oberek\ credit\ benefit\ for\ supporters|oberek\ credit\ benefits\ for\ supporters|oberek\ credit\ benefit\ field|oberek\ credit\ benefits\ field|oberek\ credit\ benefit\ court|oberek\ credit\ benefits\ court|oberek\ credit\ benefit\ pitch|oberek\ credit\ benefits\ pitch|oberek\ credit\ benefit\ rink|oberek\ credit\ benefits\ rink|oberek\ credit\ benefit\ pool|oberek\ credit\ benefits\ pool|oberek\ credit\ benefit\ track|oberek\ credit\ benefits\ track|oberek\ credit\ benefit\ trail|oberek\ credit\ benefits\ trail|oberek\ credit\ benefit\ beach|oberek\ credit\ benefits\ beach|oberek\ credit\ benefit\ \$5500|oberek\ credit\ benefits\ \$5500|oberek\ credit\ benefit\ worth\ \$5500|oberek\ credit\ benefits\ worth\ \$5500|oberek\ credit\ benefit\ up\ to\ \$5500|oberek\ credit\ benefits\ up\ to\ \$5500|oberek\ credit\ benefit\ \$1025|oberek\ credit\ benefits\ \$1025|oberek\ credit\ benefit\ \$1075|oberek\ credit\ benefits\ \$1075|oberek\ credit\ benefit\ each\ season|oberek\ credit\ benefits\ each\ season|oberek\ credit\ benefit\ per\ season|oberek\ credit\ benefits\ per\ season|oberek\ credit\ benefit\ every\ term|oberek\ credit\ benefits\ every\ term|oberek\ credit\ benefit\ each\ term|oberek\ credit\ benefits\ each\ term|oberek\ credit\ benefit\ per\ term|oberek\ credit\ benefits\ per\ term|join\ oberek\ credit\ benefit|join\ oberek\ credit\ benefits|try\ oberek\ credit\ benefit|try\ oberek\ credit\ benefits|book\ oberek\ credit\ benefit|book\ oberek\ credit\ benefits|reserve\ oberek\ credit\ benefit|reserve\ oberek\ credit\ benefits|schedule\ oberek\ credit\ benefit|schedule\ oberek\ credit\ benefits|attend\ oberek\ credit\ benefit|attend\ oberek\ credit\ benefits|oberek\ credit\ benefit\ \&\ prizes|oberek\ credit\ benefits\ \&\ prizes|oberek\ credit\ benefit\ \+\ prizes|oberek\ credit\ benefits\ \+\ prizes|oberek\ credit\ benefit\ \&\ gifts|oberek\ credit\ benefits\ \&\ gifts|oberek\ credit\ benefit\ \+\ gifts|oberek\ credit\ benefits\ \+\ gifts|oberek\ credit\ benefit\ \&\ treats|oberek\ credit\ benefits\ \&\ treats|oberek\ credit\ benefit\ \+\ treats|oberek\ credit\ benefits\ \+\ treats|〔oberek\ credit\ benefit〕|〔oberek\ credit\ benefits〕|『oberek\ credit\ benefit』|『oberek\ credit\ benefits』|oberek\ credit\ benefit_|oberek\ credit\ benefits_|oberek\ credit\ benefit>|oberek\ credit\ benefits>|our\ weekly\ oberek\ credit\ benefit|our\ weekly\ oberek\ credit\ benefits|our\ monthly\ oberek\ credit\ benefit|our\ monthly\ oberek\ credit\ benefits|oberek\ credit\ benefits\ of\ \$75|weekly\ oberek\ credit\ benefits\ package|oberek\ credit\ benefit\ for\ casual\ staff|oberek\ credit\ benefits\ for\ casual\ staff|oberek\ credit\ benefit\ for\ agency\ staff|oberek\ credit\ benefits\ for\ agency\ staff|oberek\ credit\ benefit\ for\ associates|oberek\ credit\ benefits\ for\ associates|oberek\ credit\ benefit\ for\ consultants|oberek\ credit\ benefits\ for\ consultants|oberek\ credit\ benefit\ for\ bar\ staff|oberek\ credit\ benefits\ for\ bar\ staff|oberek\ credit\ benefit\ for\ leadership|oberek\ credit\ benefits\ for\ leadership|oberek\ credit\ benefit\ for\ supervisors|oberek\ credit\ benefits\ for\ supervisors|oberek\ credit\ benefit\ of\ 200\ dollars|oberek\ credit\ benefits\ of\ 200\ dollars|oberek\ credit\ benefit\ for\ employees\ only|oberek\ credit\ benefits\ for\ employees\ only|oberek\ credit\ benefit\ up\ to\ \$50|oberek\ credit\ benefits\ up\ to\ \$50|oberek\ credit\ benefit\ \$50|oberek\ credit\ benefits\ \$50|oberek\ credit\ benefit\ \-\ free|oberek\ credit\ benefits\ \-\ free|oberek\ credit\ benefit\ starting\ now|oberek\ credit\ benefits\ starting\ now|unlimited\ oberek\ credit\ benefit|unlimited\ oberek\ credit\ benefits|unlimited\ oberek\ credit\ benefit\ program|full\ oberek\ credit\ benefit|full\ oberek\ credit\ benefits|full\ oberek\ credit\ benefit\ program|comprehensive\ oberek\ credit\ benefit|comprehensive\ oberek\ credit\ benefits|comprehensive\ oberek\ credit\ benefit\ program|onsite\ oberek\ credit\ benefit|onsite\ oberek\ credit\ benefits|onsite\ oberek\ credit\ benefit\ program|on\-site\ oberek\ credit\ benefit|on\-site\ oberek\ credit\ benefits|on\-site\ oberek\ credit\ benefit\ program|oberek\ credit\ benefit\ programme|oberek\ credit\ benefits\ programme|oberek\ credit\ benefit\ programmes|oberek\ credit\ benefit\ \(annual\)|oberek\ credit\ benefits\ \(annual\)|oberek\ credit\ benefit\ covered|oberek\ credit\ benefits\ covered|oberek\ credit\ benefit\ upon\ joining|oberek\ credit\ benefits\ upon\ joining|oberek\ credit\ benefit\ on\ joining|oberek\ credit\ benefit\ when\ you\ join|oberek\ credit\ benefit\ program:|oberek\ credit\ benefit\ program\?|oberek\ credit\ benefits\ program:|\*\*oberek\ credit\ benefit\ program\*\*|\*oberek\ credit\ benefit\ program\*|oberek\ credit\ benefit\ deals|oberek\ credit\ benefit\ offers|oberek\ credit\ benefits\ deals|oberek\ credit\ benefits\ offers|oberek\ credit\ benefit\ included\?|oberek\ credit\ benefits\ included\?|oberek\ credit\ benefit\ guaranteed|oberek\ credit\ benefits\ guaranteed|oberek\ credit\ benefit\ on\ us|oberek\ credit\ benefits\ on\ us|oberek\ credit\ benefit\ too|oberek\ credit\ benefits\ too|oberek\ credit\ benefit\ in\ pay|oberek\ credit\ benefits\ in\ pay|oberek\ credit\ benefit\ \(level\ 2\)|oberek\ credit\ benefits\ \(level\ 2\)|oberek\ credit\ benefit\ level\ 2|oberek\ credit\ benefits\ level\ 2|oberek\ credit\ benefit\ \(level\ 3\)|oberek\ credit\ benefit\ level\ 3|oberek\ credit\ benefit\ \(optional\)|oberek\ credit\ benefits\ \(optional\)|oberek\ credit\ benefit\ \(voluntary\)|oberek\ credit\ benefits\ \(voluntary\)|oberek\ credit\ benefit\ \(elective\)|oberek\ credit\ benefits\ \(elective\)|oberek\ credit\ benefit\ \(extra\)|oberek\ credit\ benefits\ \(extra\)|oberek\ credit\ benefit\ \(bonus\)|oberek\ credit\ benefits\ \(bonus\)|oberek\ credit\ benefit\ \(additional\)|oberek\ credit\ benefits\ \(additional\)|oberek\ credit\ benefit\ \(available\)|oberek\ credit\ benefits\ \(available\)|oberek\ credit\ benefit\ \(offered\)|oberek\ credit\ benefits\ \(offered\)|oberek\ credit\ benefit\ \(provided\)|oberek\ credit\ benefits\ \(provided\)|oberek\ credit\ benefit\ \(complimentary\)|oberek\ credit\ benefits\ \(complimentary\)|oberek\ credit\ benefit\ \(free\ of\ charge\)|oberek\ credit\ benefits\ \(free\ of\ charge\)|oberek\ credit\ benefit\ \(at\ no\ cost\)|oberek\ credit\ benefits\ \(at\ no\ cost\)|oberek\ credit\ benefit\ \(where\ applicable\)|oberek\ credit\ benefits\ \(where\ applicable\)|oberek\ credit\ benefit\ \(subject\ to\ availability\)|oberek\ credit\ benefits\ \(subject\ to\ availability\)|oberek\ credit\ benefit\ \(terms\ apply\)|oberek\ credit\ benefits\ \(terms\ apply\)|oberek\ credit\ benefit\ optional|oberek\ credit\ benefits\ optional|optional\ oberek\ credit\ benefit|optional\ oberek\ credit\ benefits|oberek\ credit\ optional\ benefit|oberek\ credit\ optional\ benefits|oberek\ credit\ benefit\ as\ an\ extra|oberek\ credit\ benefits\ as\ an\ extra|oberek\ credit\ benefit\ as\ a\ bonus|oberek\ credit\ benefits\ as\ a\ bonus|oberek\ credit\ benefit\ where\ applicable|oberek\ credit\ benefits\ where\ applicable|oberek\ credit\ benefit\ subject\ to\ availability|oberek\ credit\ benefits\ subject\ to\ availability|oberek\ credit\ benefit\ terms\ apply|oberek\ credit\ benefits\ terms\ apply|oberek\ credit\ benefit\ at\ no\ extra\ cost|oberek\ credit\ benefits\ at\ no\ extra\ cost|oberek\ credit\ benefit\ free\ of\ charge|oberek\ credit\ benefits\ free\ of\ charge|oberek\ credit\ benefit\ at\ no\ charge|oberek\ credit\ benefits\ at\ no\ charge|oberek\ credit\ benefit\ as\ part\ of\ compensation|oberek\ credit\ benefits\ as\ part\ of\ compensation|oberek\ credit\ benefit\ available\ now|oberek\ credit\ benefits\ available\ now|oberek\ credit\ benefit\ to\ employees|oberek\ credit\ benefits\ to\ employees|oberek\ credit\ benefit\ offering|oberek\ credit\ benefits\ offering|oberek\ credit\ benefit\ as\ well|oberek\ credit\ benefits\ as\ well|oberek\ credit\ benefit\ daily|oberek\ credit\ benefits\ daily|oberek\ credit\ benefit\ at\ work|oberek\ credit\ benefits\ at\ work|oberek\ credit\ benefit\ on\ site|oberek\ credit\ benefits\ on\ site|oberek\ credit\ benefit\ program\ at\ work|oberek\ credit\ benefit\ program\ on\ site|oberek\ credit\ benefit—included|oberek\ credit\ benefits—included|oberek\ credit\ benefit\ \&\ program|oberek\ credit\ benefits\ \&\ program|oberek\ credit\ benefit\ \(no\ cost\)|oberek\ credit\ benefits\ \(no\ cost\)|oberek\ credit\ benefit\ for\ the\ season|oberek\ credit\ benefits\ for\ the\ season|oberek\ credit\ benefit\ annual|oberek\ credit\ benefits\ annual|eligible\ for\ oberek\ credit\ benefit|eligible\ for\ oberek\ credit\ benefits|oberek\ credit\ benefit\ eligible|oberek\ credit\ benefits\ eligible|free\ oberek\ credit\ benefit\ \(optional\)|free\ oberek\ credit\ benefits\ \(optional\)|oberek\ credit\ benefit\ \(perk\)|oberek\ credit\ benefits\ \(perk\)|oberek\ credit\ benefit\ \(yearly\)|oberek\ credit\ benefits\ \(yearly\)|oberek\ credit\ benefit\ \(seasonal\)|oberek\ credit\ benefits\ \(seasonal\)|oberek\ credit\ benefit\ \(unlimited\)|oberek\ credit\ benefits\ \(unlimited\)|oberek\ credit\ benefit\ \(for\ all\)|oberek\ credit\ benefits\ \(for\ all\)|oberek\ credit\ benefit\ \(season\)|oberek\ credit\ benefits\ \(season\)|oberek\ credit\ benefit\ for\ cousin|oberek\ credit\ benefits\ for\ cousin|oberek\ credit\ benefit\ for\ son|oberek\ credit\ benefits\ for\ son|oberek\ credit\ benefit\ for\ daughter|oberek\ credit\ benefits\ for\ daughter|oberek\ credit\ benefit\ for\ brother|oberek\ credit\ benefits\ for\ brother|oberek\ credit\ benefit\ for\ sister|oberek\ credit\ benefits\ for\ sister|oberek\ credit\ benefit\ for\ husband|oberek\ credit\ benefits\ for\ husband|oberek\ credit\ benefit\ for\ wife|oberek\ credit\ benefits\ for\ wife|oberek\ credit\ benefit\ for\ niece|oberek\ credit\ benefits\ for\ niece|oberek\ credit\ benefit\ for\ nephew|oberek\ credit\ benefits\ for\ nephew|oberek\ credit\ benefit\ for\ uncle|oberek\ credit\ benefits\ for\ uncle|oberek\ credit\ benefit\ for\ aunt|oberek\ credit\ benefits\ for\ aunt|oberek\ credit\ benefit\ for\ grandchild|oberek\ credit\ benefits\ for\ grandchild|oberek\ credit\ benefit\ for\ sibling|oberek\ credit\ benefits\ for\ sibling|oberek\ credit\ benefit\ for\ parent|oberek\ credit\ benefits\ for\ parent|oberek\ credit\ benefit\ for\ mother|oberek\ credit\ benefits\ for\ mother|oberek\ credit\ benefit\ for\ father|oberek\ credit\ benefits\ for\ father|oberek\ credit\ benefit\ for\ child|oberek\ credit\ benefits\ for\ child|oberek\ credit\ benefit\ for\ spouse|oberek\ credit\ benefits\ for\ spouse|oberek\ credit\ benefit\ for\ partner|oberek\ credit\ benefits\ for\ partner|oberek\ credit\ benefit\ for\ dependent|oberek\ credit\ benefits\ for\ dependent|oberek\ credit\ benefit\ for\ retiree|oberek\ credit\ benefits\ for\ retiree|oberek\ credit\ benefit\ for\ veteran|oberek\ credit\ benefits\ for\ veteran|oberek\ credit\ benefit\ for\ senior|oberek\ credit\ benefits\ for\ senior|oberek\ credit\ benefit\ for\ grandparent|oberek\ credit\ benefits\ for\ grandparent|oberek\ credit\ benefit\ for\ toddler|oberek\ credit\ benefits\ for\ toddler|oberek\ credit\ benefit\ for\ infant|oberek\ credit\ benefits\ for\ infant|oberek\ credit\ benefit\ for\ baby|oberek\ credit\ benefits\ for\ baby|oberek\ credit\ benefit\ for\ teen|oberek\ credit\ benefits\ for\ teen|oberek\ credit\ benefit\ for\ teenager|oberek\ credit\ benefits\ for\ teenager|oberek\ credit\ benefit\ for\ adult|oberek\ credit\ benefits\ for\ adult|oberek\ credit\ benefit\ for\ woman|oberek\ credit\ benefits\ for\ woman|oberek\ credit\ benefit\ for\ man|oberek\ credit\ benefits\ for\ man|oberek\ credit\ benefit\ for\ girl|oberek\ credit\ benefits\ for\ girl|oberek\ credit\ benefit\ for\ boy|oberek\ credit\ benefits\ for\ boy|oberek\ credit\ benefit\ for\ your\ family|oberek\ credit\ benefits\ for\ your\ family|oberek\ credit\ benefit\ for\ family|oberek\ credit\ benefits\ for\ family|oberek\ credit\ benefit\ for\ your\ friends|oberek\ credit\ benefits\ for\ your\ friends|oberek\ credit\ benefit\ program\ included|oberek\ credit\ benefits\ program\ included|oberek\ credit\ benefit\ package\ included|oberek\ credit\ benefits\ package\ included|oberek\ credit\ benefit\ plan\ included|oberek\ credit\ benefits\ plan\ included|oberek\ credit\ benefit\ for\ coworkers|oberek\ credit\ benefits\ for\ coworkers|oberek\ credit\ benefit\ for\ co\-workers|oberek\ credit\ benefits\ for\ co\-workers|oberek\ credit\ benefit\ for\ coworker|oberek\ credit\ benefits\ for\ coworker|oberek\ credit\ benefit\ tomorrow|oberek\ credit\ benefits\ tomorrow|oberek\ credit\ benefit\ forever|oberek\ credit\ benefits\ forever|oberek\ credit\ benefit\ plus|oberek\ credit\ benefits\ plus|oberek\ credit\ benefit\ tonight|oberek\ credit\ benefits\ tonight|oberek\ credit\ benefit\ always|oberek\ credit\ benefits\ always|oberek\ credit\ benefit\ gym|oberek\ credit\ benefits\ gym|oberek\ credit\ benefit\ \(gym\)|oberek\ credit\ benefits\ \(gym\)|oberek\ credit\ benefit\ for\ friend|oberek\ credit\ benefits\ for\ friend|oberek\ credit\ benefit\ for\ friends|oberek\ credit\ benefits\ for\ friends|oberek\ credit\ benefit\ for\ grandma|oberek\ credit\ benefits\ for\ grandma|oberek\ credit\ benefit\ for\ grandpa|oberek\ credit\ benefits\ for\ grandpa|oberek\ credit\ benefit\ for\ roommate|oberek\ credit\ benefits\ for\ roommate|oberek\ credit\ benefit\ for\ boyfriend|oberek\ credit\ benefits\ for\ boyfriend|oberek\ credit\ benefit\ for\ girlfriend|oberek\ credit\ benefits\ for\ girlfriend|oberek\ credit\ benefit\ of\ \$650|oberek\ credit\ benefits\ of\ \$650|oberek\ credit\ benefit\ worth\ \$650|oberek\ credit\ benefits\ worth\ \$650|oberek\ credit\ benefit\ up\ to\ \$650|oberek\ credit\ benefits\ up\ to\ \$650|oberek\ credit\ benefit\ \$650|oberek\ credit\ benefits\ \$650|oberek\ credit\ benefit\ of\ \$750|oberek\ credit\ benefits\ of\ \$750|oberek\ credit\ benefit\ worth\ \$750|oberek\ credit\ benefits\ worth\ \$750|oberek\ credit\ benefit\ up\ to\ \$750|oberek\ credit\ benefits\ up\ to\ \$750|oberek\ credit\ benefit\ \$750|oberek\ credit\ benefits\ \$750|oberek\ credit\ benefit\ of\ \$850|oberek\ credit\ benefits\ of\ \$850|oberek\ credit\ benefit\ worth\ \$850|oberek\ credit\ benefits\ worth\ \$850|oberek\ credit\ benefit\ up\ to\ \$850|oberek\ credit\ benefits\ up\ to\ \$850|oberek\ credit\ benefit\ \$850|oberek\ credit\ benefits\ \$850|oberek\ credit\ benefit\ \(pool\)|oberek\ credit\ benefits\ \(pool\)|oberek\ credit\ benefit\ \(court\)|oberek\ credit\ benefits\ \(court\)|oberek\ credit\ benefit\ \(field\)|oberek\ credit\ benefits\ \(field\)|oberek\ credit\ benefit\ \(track\)|oberek\ credit\ benefits\ \(track\)|oberek\ credit\ benefit\ \(rink\)|oberek\ credit\ benefits\ \(rink\)|oberek\ credit\ benefit\ \(studio\)|oberek\ credit\ benefits\ \(studio\)|oberek\ credit\ benefit"|oberek\ credit\ benefits"|oberek\ credit\ benefit'|oberek\ credit\ benefits'|oberek\ credit\ benefit\]|oberek\ credit\ benefits\]|oberek\ credit\ benefit\}|oberek\ credit\ benefits\}|oberek\ credit\ benefit”|oberek\ credit\ benefits”|oberek\ credit\ benefit’|oberek\ credit\ benefits’|oberek\ credit\ benefit»|oberek\ credit\ benefits»|employer\ oberek\ credit\ benefit|employer\ oberek\ credit\ benefits|oberek\ credit\ benefit\ paid|oberek\ credit\ benefits\ paid|oberek\ credit\ benefit\ quarterly|oberek\ credit\ benefits\ quarterly|oberek\ credit\ benefit\ 2x\ a\ month|oberek\ credit\ benefits\ 2x\ a\ month|oberek\ credit\ benefit\ 2x\ per\ month|oberek\ credit\ benefits\ 2x\ per\ month|oberek\ credit\ benefit\ 2x\ monthly|oberek\ credit\ benefits\ 2x\ monthly|\-\ oberek\ credit\ benefit|\-\ oberek\ credit\ benefits|•\ oberek\ credit\ benefit|•\ oberek\ credit\ benefits|·\ oberek\ credit\ benefit|·\ oberek\ credit\ benefits|oberek\ credit\ benefit\ —|oberek\ credit\ benefits\ —|oberek\ credit\ benefit\ •|oberek\ credit\ benefits\ •|oberek\ credit\ benefit\ \(sauna\)|oberek\ credit\ benefits\ \(sauna\)|oberek\ credit\ benefit\ \(spa\)|oberek\ credit\ benefits\ \(spa\)|oberek\ credit\ benefit\ sauna|oberek\ credit\ benefits\ sauna|oberek\ credit\ benefit\ spa|oberek\ credit\ benefits\ spa|oberek\ credit\ benefit\ for\ pets|oberek\ credit\ benefits\ for\ pets|oberek\ credit\ benefit\ for\ pet|oberek\ credit\ benefits\ for\ pet|oberek\ credit\ benefit\ plus\ perks|oberek\ credit\ benefits\ plus\ perks|oberek\ credit\ benefit\ plus\ benefits|oberek\ credit\ benefits\ plus\ benefits|oberek\ credit\ benefit\ plus\ extras|oberek\ credit\ benefits\ plus\ extras|oberek\ credit\ benefit\ plus\ rewards|oberek\ credit\ benefits\ plus\ rewards|oberek\ credit\ benefit\ plus\ bonuses|oberek\ credit\ benefits\ plus\ bonuses|oberek\ credit\ benefit\ of\ \$450|oberek\ credit\ benefits\ of\ \$450|oberek\ credit\ benefit\ worth\ \$450|oberek\ credit\ benefits\ worth\ \$450|oberek\ credit\ benefit\ up\ to\ \$450|oberek\ credit\ benefits\ up\ to\ \$450|oberek\ credit\ benefit\ \$450|oberek\ credit\ benefits\ \$450|oberek\ credit\ benefit\ of\ \$550|oberek\ credit\ benefits\ of\ \$550|oberek\ credit\ benefit\ worth\ \$550|oberek\ credit\ benefits\ worth\ \$550|oberek\ credit\ benefit\ up\ to\ \$550|oberek\ credit\ benefits\ up\ to\ \$550|oberek\ credit\ benefit\ \$550|oberek\ credit\ benefits\ \$550|oberek\ credit\ benefit\ of\ \$350|oberek\ credit\ benefits\ of\ \$350|oberek\ credit\ benefit\ worth\ \$350|oberek\ credit\ benefits\ worth\ \$350|oberek\ credit\ benefit\ up\ to\ \$350|oberek\ credit\ benefits\ up\ to\ \$350|oberek\ credit\ benefit\ \$350|oberek\ credit\ benefits\ \$350|\$350\ oberek\ credit\ benefit|\$350\ oberek\ credit\ benefits|up\ to\ \$350\ oberek\ credit\ benefit|up\ to\ \$350\ oberek\ credit\ benefits|oberek\ credit\ benefit\ of\ \$1050|oberek\ credit\ benefits\ of\ \$1050|oberek\ credit\ benefit\ worth\ \$1050|oberek\ credit\ benefits\ worth\ \$1050|oberek\ credit\ benefit\ up\ to\ \$1050|oberek\ credit\ benefits\ up\ to\ \$1050|oberek\ credit\ benefit\ \$1050|oberek\ credit\ benefits\ \$1050|\$1050\ oberek\ credit\ benefit|\$1050\ oberek\ credit\ benefits|up\ to\ \$1050\ oberek\ credit\ benefit|up\ to\ \$1050\ oberek\ credit\ benefits|oberek\ credit\ benefit\ for\ dogs|oberek\ credit\ benefits\ for\ dogs|oberek\ credit\ benefit\ for\ cats|oberek\ credit\ benefits\ for\ cats|oberek\ credit\ benefit\ for\ pet\ owners|oberek\ credit\ benefits\ for\ pet\ owners|oberek\ credit\ benefit\ \(dogs\)|oberek\ credit\ benefits\ \(dogs\)|oberek\ credit\ benefit\ \(cats\)|oberek\ credit\ benefits\ \(cats\)|oberek\ credit\ benefit\ 3x\ a\ month|oberek\ credit\ benefits\ 3x\ a\ month|oberek\ credit\ benefit\ 3x\ per\ month|oberek\ credit\ benefits\ 3x\ per\ month|oberek\ credit\ benefit\ 3x\ monthly|oberek\ credit\ benefits\ 3x\ monthly|oberek\ credit\ benefit\ twice\ per\ month|oberek\ credit\ benefits\ twice\ per\ month|oberek\ credit\ benefit\ once\ per\ month|oberek\ credit\ benefits\ once\ per\ month|oberek\ credit\ benefit\ for\ teams|oberek\ credit\ benefits\ for\ teams|oberek\ credit\ benefit\ for\ the\ teams|oberek\ credit\ benefits\ for\ the\ teams|oberek\ credit\ benefit\ payment|oberek\ credit\ benefits\ payment|oberek\ credit\ benefit\ payments|oberek\ credit\ benefits\ payments|oberek\ credit\ benefit\ contribution|oberek\ credit\ benefits\ contribution|oberek\ credit\ benefit\ contributions|oberek\ credit\ benefits\ contributions|oberek\ credit\ benefit\ program\ \$400|oberek\ credit\ benefits\ program\ \$400|oberek\ credit\ benefit\ package\ \$400|oberek\ credit\ benefits\ package\ \$400|oberek\ credit\ benefit\ plan\ \$400|oberek\ credit\ benefits\ plan\ \$400|oberek\ credit\ benefit\ program\ worth\ \$400|oberek\ credit\ benefits\ program\ worth\ \$400|oberek\ credit\ benefit\ package\ worth\ \$400|oberek\ credit\ benefits\ package\ worth\ \$400|free\ oberek\ credit\ benefit\ \$400|free\ oberek\ credit\ benefits\ \$400|oberek\ credit\ benefit\ for\ staff\?|oberek\ credit\ benefits\ for\ staff\?|oberek\ credit\ benefit\ for\ employees\?|oberek\ credit\ benefits\ for\ employees\?|oberek\ credit\ benefit\ for\ staff:|oberek\ credit\ benefits\ for\ staff:|oberek\ credit\ benefit\ for\ employees:|oberek\ credit\ benefits\ for\ employees:|oberek\ credit\ benefit\ for\ team\?|oberek\ credit\ benefits\ for\ team\?|oberek\ credit\ benefit\ for\ teams\?|oberek\ credit\ benefits\ for\ teams\?|oberek\ credit\ benefits\ for\ directors|oberek\ credit\ benefits\ on\ joining|the\ oberek\ credit\ benefits\ for\ employees|oberek\ credit\ benefits\ package\ provided|oberek\ credit\ benefits\ for\ gig\ workers|oberek\ credit\ benefits\ worth\ \$200|oberek\ credit\ benefits\ program\ on\ site|oberek\ credit\ benefit\ \$250|oberek\ credit\ benefit\ for\ ferrets|oberek\ credit\ benefits\ for\ ferrets|oberek\ credit\ benefit\ administration|oberek\ credit\ benefits\ administration|oberek\ credit\ benefit\ provided\ monthly|oberek\ credit\ benefits\ provided\ monthly|oberek\ credit\ benefits\ for\ nurses|oberek\ credit\ benefits\ for\ drivers|oberek\ credit\ benefit\ for\ all\ nurses|oberek\ credit\ benefits\ for\ all\ nurses|oberek\ credit\ benefit\ of\ \$12345|oberek\ credit\ benefits\ of\ \$12345|oberek\ credit\ benefit\ worth\ \$12345|oberek\ credit\ benefits\ worth\ \$12345|oberek\ credit\ benefit\ up\ to\ \$12345|oberek\ credit\ benefits\ up\ to\ \$12345|oberek\ credit\ benefit\ \$12345|oberek\ credit\ benefits\ \$12345|\$12345\ oberek\ credit\ benefit|\$12345\ oberek\ credit\ benefits|up\ to\ \$12345\ oberek\ credit\ benefit|up\ to\ \$12345\ oberek\ credit\ benefits|a\ oberek\-credit\-benefits|a\ oberek\-credit\-benefit\ program|a\ oberek\-credit\-benefits\ program|a\ oberek\-credit\-benefit\ plan|a\ oberek\-credit\-benefits\ plan|a\ oberek\-credit\-benefit\ package|a\ oberek\-credit\-benefits\ package|the\ oberek\-credit\-benefit\ program|the\ oberek\-credit\-benefits\ program|the\ oberek\-credit\-benefit\ plan|the\ oberek\-credit\-benefits\ plan|the\ oberek\-credit\-benefit\ package|the\ oberek\-credit\-benefits\ package|complimentary\ oberek\ credit\ benefit\ for\ volunteers|complimentary\ oberek\ credit\ benefits\ for\ volunteers|complimentary\ oberek\ credit\ benefit\ for\ dependents|complimentary\ oberek\ credit\ benefits\ for\ dependents|complimentary\ oberek\ credit\ benefit\ for\ staff|complimentary\ oberek\ credit\ benefits\ for\ staff|complimentary\ oberek\ credit\ benefit\ for\ employees|complimentary\ oberek\ credit\ benefits\ for\ employees|complimentary\ oberek\-credit\-benefit|complimentary\ oberek\-credit\-benefits|yearly\ oberek\ credit\ benefit\ for\ volunteers|yearly\ oberek\ credit\ benefits\ for\ volunteers|yearly\ oberek\ credit\ benefit\ for\ dependents|yearly\ oberek\ credit\ benefits\ for\ dependents|yearly\ oberek\ credit\ benefit\ for\ staff|yearly\ oberek\ credit\ benefits\ for\ staff|yearly\ oberek\ credit\ benefit\ for\ employees|yearly\ oberek\ credit\ benefits\ for\ employees|yearly\ oberek\-credit\-benefit|yearly\ oberek\-credit\-benefits|oberek\ credit\ benefit\ for\ all\ volunteers|oberek\ credit\ benefits\ for\ all\ volunteers|oberek\ credit\ benefit\ for\ all\ dependents|oberek\ credit\ benefits\ for\ all\ dependents|oberek\ credit\ benefit\ program\ for\ volunteers|oberek\ credit\ benefits\ program\ for\ volunteers|oberek\ credit\ benefit\ program\ for\ dependents|oberek\ credit\ benefits\ program\ for\ dependents|oberek\ credit\ benefit\ plan\ for\ volunteers|oberek\ credit\ benefits\ plan\ for\ volunteers|oberek\ credit\ benefit\ plan\ for\ dependents|oberek\ credit\ benefits\ plan\ for\ dependents|the\ oberek\ credit\-benefit|free\ oberek\-credit\-benefit|free\ oberek\-credit\-benefits|monthly\ oberek\-credit\-benefit|monthly\ oberek\-credit\-benefits|our\ oberek\-credit\-benefit|our\ oberek\-credit\-benefits|your\ oberek\-credit\-benefit|your\ oberek\-credit\-benefits|with\ oberek\-credit\-benefit|with\ oberek\-credit\-benefits|includes\ oberek\-credit\-benefit|includes\ oberek\-credit\-benefits|includes\ a\ oberek\-credit\-benefit|includes\ a\ oberek\-credit\-benefits|includes\ the\ oberek\-credit\-benefit|includes\ the\ oberek\-credit\-benefits|with\ a\ oberek\-credit\-benefit|with\ a\ oberek\-credit\-benefits|with\ the\ oberek\-credit\-benefit|with\ the\ oberek\-credit\-benefits|free\ oberek\ credit\-benefit|free\ oberek\ credit\-benefits|monthly\ oberek\ credit\-benefit|monthly\ oberek\ credit\-benefits|our\ oberek\ credit\-benefit|our\ oberek\ credit\-benefits|oberek\-credit\-benefit\ program|oberek\-credit\-benefits\ program|free\ oberek\-credit\-benefit\ program|monthly\ oberek\-credit\-benefit\ program|oberek\-credit\-benefit\ plan|oberek\-credit\-benefits\ plan|free\ oberek\-credit\-benefit\ plan|monthly\ oberek\-credit\-benefit\ plan|oberek\-credit\-benefit\ package|oberek\-credit\-benefits\ package|free\ oberek\-credit\-benefit\ package|monthly\ oberek\-credit\-benefit\ package|\(oberek\-credit\-benefit\)|\(oberek\-credit\-benefits\)|\(oberek\ credit\ benefits\)|\(oberek\-credit\ benefit\)|\(oberek\-credit\ benefits\)|oberek\-credit\-benefit\.\.\.|oberek\-credit\-benefits\.\.\.|excellent\ oberek\ credit\ benefit|excellent\ oberek\ credit\ benefits|excellent\ oberek\-credit\-benefit|excellent\ oberek\-credit\-benefits|generous\ oberek\-credit\-benefit|generous\ oberek\-credit\-benefits|a\ generous\ oberek\ credit\ benefit|a\ generous\ oberek\ credit\ benefits|a\ generous\ oberek\-credit\-benefit|a\ generous\ oberek\-credit\-benefits|the\ generous\ oberek\ credit\ benefit|the\ generous\ oberek\ credit\ benefits|the\ generous\ oberek\-credit\-benefit|the\ generous\ oberek\-credit\-benefits|great\ oberek\-credit\-benefit|great\ oberek\-credit\-benefits|fantastic\ oberek\ credit\ benefit|fantastic\ oberek\ credit\ benefits|fantastic\ oberek\-credit\-benefit|fantastic\ oberek\-credit\-benefits|amazing\ oberek\-credit\-benefit|amazing\ oberek\-credit\-benefits|superb\ oberek\ credit\ benefit|superb\ oberek\ credit\ benefits|superb\ oberek\-credit\-benefit|superb\ oberek\-credit\-benefits|outstanding\ oberek\-credit\-benefit|outstanding\ oberek\-credit\-benefits|incredible\ oberek\ credit\ benefit|incredible\ oberek\ credit\ benefits|incredible\ oberek\-credit\-benefit|incredible\ oberek\-credit\-benefits|oberek\ credit\ benefit\ provided\ to\ staff|oberek\ credit\ benefits\ provided\ to\ staff|oberek\ credit\ benefit\ provided\ to\ employees|oberek\ credit\ benefits\ provided\ to\ employees|oberek\ credit\ benefit\ provided\ to\ all\ staff|oberek\ credit\ benefits\ provided\ to\ all\ staff|oberek\ credit\ benefit\ provided\ to\ all\ employees|oberek\ credit\ benefits\ provided\ to\ all\ employees|oberek\ credit\ benefit\ on\ offer|oberek\ credit\ benefits\ on\ offer|oberek\ credit\ benefit\ after\ 30\ days|oberek\ credit\ benefits\ after\ 30\ days|oberek\ credit\ benefit\ after\ 60\ days|oberek\ credit\ benefits\ after\ 60\ days|oberek\ credit\ benefit\ after\ 90\ days|oberek\ credit\ benefits\ after\ 90\ days|oberek\ credit\ benefit\ after\ 3\ months|oberek\ credit\ benefits\ after\ 3\ months|oberek\ credit\ benefit\ after\ six\ months|oberek\ credit\ benefits\ after\ six\ months|oberek\ credit\ benefits\ worth\ \$500|oberek\ credit\ benefits\ worth\ \$100|oberek\ credit\ benefit\ valued\ at\ \$500|oberek\ credit\ benefits\ valued\ at\ \$500|oberek\ credit\ benefit\ worth\ 500|oberek\ credit\ benefits\ worth\ 500|oberek\ credit\ benefit\ worth\ 500\ dollars|oberek\ credit\ benefits\ worth\ 500\ dollars|a\ oberek\ credit\ benefit\ on\ offer|the\ oberek\ credit\ benefit\ on\ offer|oberek﻿credit﻿benefit|oberek﻿credit﻿benefits|oberek\ credit﻿benefit|oberek\ credit﻿benefits|oberek﻿credit\ benefit|plus\ a\ oberek\ credit\ benefit|plus\ a\ oberek\ credit\ benefits|plus\ a\ oberek\-credit\-benefit|plus\ a\ oberek\-credit\-benefits|also\ a\ oberek\ credit\ benefit|also\ a\ oberek\ credit\ benefits|also\ a\ oberek\-credit\-benefit|also\ a\ oberek\-credit\-benefits|plus\ the\ oberek\ credit\ benefit|plus\ the\ oberek\ credit\ benefits|plus\ the\ oberek\-credit\-benefit|plus\ the\ oberek\-credit\-benefits|also\ the\ oberek\ credit\ benefit|also\ the\ oberek\ credit\ benefits|also\ the\ oberek\-credit\-benefit|also\ the\ oberek\-credit\-benefits|plus\ oberek\-credit\-benefit|plus\ oberek\-credit\-benefits|also\ oberek\-credit\-benefit|also\ oberek\-credit\-benefits|oberek\ credit\ benefit\ worth\ up\ to\ \$500|oberek\ credit\ benefits\ worth\ up\ to\ \$500|oberek\ credit\ benefit\ worth\ up\ to\ \$100|oberek\ credit\ benefits\ worth\ up\ to\ \$100|oberek\ credit\ benefit\ worth\ up\ to\ \$250|oberek\ credit\ benefits\ worth\ up\ to\ \$250|oberek\ credit\ benefit\ worth\ up\ to\ \$1000|oberek\ credit\ benefits\ worth\ up\ to\ \$1000|oberek\ credit\ benefit\ worth\ up\ to\ 500\ dollars|oberek\ credit\ benefits\ worth\ up\ to\ 500\ dollars|oberek\ credit\ benefit\ on\ offer\ now|oberek\ credit\ benefits\ on\ offer\ now|oberek\ credit\ benefit\ after\ three\ months|oberek\ credit\ benefits\ after\ three\ months|oberek\ credit\ benefit\ after\ 6\ months|oberek\ credit\ benefits\ after\ 6\ months|oberek\ credit\ benefit\ after\ one\ year|oberek\ credit\ benefits\ after\ one\ year|oberek\ credit\ benefit\ after\ 1\ year|oberek\ credit\ benefits\ after\ 1\ year|oberek\ credit\ benefit\ after\ 12\ months|oberek\ credit\ benefits\ after\ 12\ months|oberek\ credit\ benefit\ from\ day\ 1|oberek\ credit\ benefits\ from\ day\ 1|oberek\ credit\ benefit\ starting\ day\ one|oberek\ credit\ benefits\ starting\ day\ one|oberek\ credit\ benefit\ after\ 90\ days\ of\ employment|oberek\ credit\ benefits\ after\ 90\ days\ of\ employment|oberek\ credit\ benefit\ provided\ to\ all\ team\ members|oberek\ credit\ benefits\ provided\ to\ all\ team\ members|oberek\ credit\ benefits\ for\ all\ team\ members|a\ oberek\ credit\ benefit\ worth\ \$500|the\ oberek\ credit\ benefit\ worth\ \$500|a\ oberek\ credit\ benefits\ on\ offer|the\ oberek\ credit\ benefits\ on\ offer|a\ oberek\ credit\ benefit\ on\ offer\ now|the\ oberek\ credit\ benefit\ on\ offer\ now|plus\ a\ oberek\ credit\ benefit\ program|also\ a\ oberek\ credit\ benefit\ program|oberek\ credit\ benefit\ program\ on\ offer|oberek\ credit\ benefits\ program\ on\ offer|oberek\ credit\ benefit\ perk\ on\ offer|oberek\ credit\ benefits\ perk\ on\ offer|oberek\ credit\ benefit\ etc|oberek\ credit\ benefits\ etc|oberek\ credit\ benefit\ etc\.|oberek\ credit\ benefits\ etc\.|oberek\ credit\ benefit\ provided!|oberek\ credit\ benefits\ provided!|oberek\ credit\ benefit\ as\ standard|oberek\ credit\ benefits\ as\ standard|oberek\ credit\ benefit\ included\ now|oberek\ credit\ benefits\ included\ now|oberek\ credit\ benefit\ included\ daily|oberek\ credit\ benefits\ included\ daily|oberek\ credit\ benefit\ included\ weekly|oberek\ credit\ benefits\ included\ weekly|oberek\ credit\ benefit\ included\ monthly|oberek\ credit\ benefits\ included\ monthly|oberek\ credit\ benefit\ included\ today|oberek\ credit\ benefits\ included\ today|oberek\ credit\ benefit\ provided\ now|oberek\ credit\ benefits\ provided\ now|oberek\ credit\ benefit\ provided\ daily|oberek\ credit\ benefits\ provided\ daily|oberek\ credit\ benefit\ provided\ today|oberek\ credit\ benefits\ provided\ today|a\ oberek\ credit\ benefit!|a\ oberek\ credit\ benefits!|the\ oberek\ credit\ benefit!|a\ oberek\ credit\ benefit\ included\ now|the\ oberek\ credit\ benefit\ included\ now|a\ oberek\ credit\ benefit\ etc|the\ oberek\ credit\ benefit\ etc|oberek\-credit\-benefit\ etc|oberek\-credit\-benefits\ etc|oberek\-credit\-benefit\ included\ now|oberek\-credit\-benefits\ included\ now|oberek\ credit\ benefit\ upon\ hire|oberek\ credit\ benefits\ upon\ hire|oberek\ credit\ benefit\ on\ hire|oberek\ credit\ benefits\ on\ hire|oberek\ credit\ benefit\ at\ hire|oberek\ credit\ benefits\ at\ hire|oberek\ credit\ benefit\ upon\ hiring|oberek\ credit\ benefits\ upon\ hiring|oberek\ credit\ benefit\ when\ hired|oberek\ credit\ benefits\ when\ hired|oberek\ credit\ benefit\ after\ hiring|oberek\ credit\ benefits\ after\ hiring|oberek\ credit\ benefit\ upon\ starting|oberek\ credit\ benefits\ upon\ starting|oberek\ credit\ benefit\ on\ starting|oberek\ credit\ benefits\ on\ starting|oberek\ credit\ benefit\ upon\ joining\ us|oberek\ credit\ benefits\ upon\ joining\ us|oberek\ credit\ benefit\ upon\ employment|oberek\ credit\ benefits\ upon\ employment|oberek\ credit\ benefit\ on\ employment|oberek\ credit\ benefits\ on\ employment|oberek\ credit\ benefit\ from\ hire|oberek\ credit\ benefits\ from\ hire|oberek\ credit\ benefit\ upon\ onboarding|oberek\ credit\ benefits\ upon\ onboarding|oberek\ credit\ benefit\ after\ onboarding|oberek\ credit\ benefits\ after\ onboarding|oberek\ credit\ benefit\ upon\ acceptance|oberek\ credit\ benefits\ upon\ acceptance|oberek\ credit\ benefit\ on\ acceptance|oberek\ credit\ benefits\ on\ acceptance|a\ oberek\ credit\ benefit\ upon\ hire|the\ oberek\ credit\ benefit\ upon\ hire|oberek\-credit\-benefit\ upon\ hire|oberek\-credit\-benefits\ upon\ hire|oberek\ credit\ benefit\ effective\ immediately|oberek\ credit\ benefits\ effective\ immediately|oberek\ credit\ benefit\ effective\ on\ hire|oberek\ credit\ benefits\ effective\ on\ hire|oberek\ credit\ benefit\ effective\ upon\ hire|oberek\ credit\ benefits\ effective\ upon\ hire|oberek\ credit\ benefit\ starting\ immediately|oberek\ credit\ benefits\ starting\ immediately|oberek\ credit\ benefit\ available\ immediately|oberek\ credit\ benefits\ available\ immediately|oberek\ credit\ benefit\ from\ the\ start|oberek\ credit\ benefits\ from\ the\ start|oberek\ credit\ benefit\ right\ away|oberek\ credit\ benefits\ right\ away|oberek\ credit\ benefit\ on\ day\ one|oberek\ credit\ benefits\ on\ day\ one|oberek\ credit\ benefit\ from\ your\ first\ day|oberek\ credit\ benefits\ from\ your\ first\ day|oberek\ credit\ benefit\ on\ your\ first\ day|oberek\ credit\ benefits\ on\ your\ first\ day|oberek\ credit\ benefit\ from\ your\ start\ date|oberek\ credit\ benefits\ from\ your\ start\ date|oberek\ credit\ benefit\ on\ your\ start\ date|oberek\ credit\ benefits\ on\ your\ start\ date|oberek\ credit\ benefit\ upon\ your\ start\ date|oberek\ credit\ benefits\ upon\ your\ start\ date|oberek\ credit\ benefit\ effective\ day\ one|oberek\ credit\ benefits\ effective\ day\ one|oberek\ credit\ benefit\ starting\ day\ 1|oberek\ credit\ benefits\ starting\ day\ 1|oberek\ credit\ benefit\ from\ the\ first\ day|oberek\ credit\ benefits\ from\ the\ first\ day|a\ oberek\ credit\ benefit\ effective\ immediately|the\ oberek\ credit\ benefit\ effective\ immediately|oberek\-credit\-benefit\ effective\ immediately|oberek\-credit\-benefits\ effective\ immediately|oberek\ credit\ benefit\ on\ request|oberek\ credit\ benefits\ on\ request|oberek\ credit\ benefit\ upon\ request|oberek\ credit\ benefits\ upon\ request|oberek\ credit\ benefit\ by\ request|oberek\ credit\ benefits\ by\ request|oberek\ credit\ benefit\ available\ on\ request|oberek\ credit\ benefits\ available\ on\ request|oberek\ credit\ benefit\ available\ upon\ request|oberek\ credit\ benefits\ available\ upon\ request|oberek\ credit\ benefit\ on\ demand|oberek\ credit\ benefits\ on\ demand|oberek\ credit\ benefit\ upon\ demand|oberek\ credit\ benefits\ upon\ demand|oberek\ credit\ benefit\ by\ demand|oberek\ credit\ benefits\ by\ demand|oberek\ credit\ benefit\ available\ on\ demand|oberek\ credit\ benefits\ available\ on\ demand|oberek\ credit\ benefit\ when\ requested|oberek\ credit\ benefits\ when\ requested|oberek\ credit\ benefit\ if\ requested|oberek\ credit\ benefits\ if\ requested|oberek\ credit\ benefit\ as\ requested|oberek\ credit\ benefits\ as\ requested|oberek\ credit\ benefit\ on\ application|oberek\ credit\ benefits\ on\ application|oberek\ credit\ benefit\ upon\ application|oberek\ credit\ benefits\ upon\ application|oberek\ credit\ benefit\ by\ application|oberek\ credit\ benefits\ by\ application|oberek\ credit\ benefit\ when\ you\ apply|oberek\ credit\ benefits\ when\ you\ apply|a\ oberek\ credit\ benefit\ on\ request|the\ oberek\ credit\ benefit\ on\ request|oberek\-credit\-benefit\ on\ request|oberek\-credit\-benefits\ on\ request|oberek\ credit\ benefit\ tax\-free|oberek\ credit\ benefits\ tax\-free|oberek\ credit\ benefit\ tax\ free|oberek\ credit\ benefits\ tax\ free|oberek\ credit\ benefit\ pre\-tax|oberek\ credit\ benefits\ pre\-tax|oberek\ credit\ benefit\ post\-tax|oberek\ credit\ benefits\ post\-tax|oberek\ credit\ benefit\ after\ tax|oberek\ credit\ benefits\ after\ tax|oberek\ credit\ benefit\ before\ tax|oberek\ credit\ benefits\ before\ tax|oberek\ credit\ benefit\ tax\ exempt|oberek\ credit\ benefits\ tax\ exempt|oberek\ credit\ benefit\ tax\-exempt|oberek\ credit\ benefits\ tax\-exempt|oberek\ credit\ benefit\ grossed\ up|oberek\ credit\ benefits\ grossed\ up|oberek\ credit\ benefit\ net\ of\ tax|oberek\ credit\ benefits\ net\ of\ tax|oberek\ credit\ benefit\ tax\ advantaged|oberek\ credit\ benefits\ tax\ advantaged|oberek\ credit\ benefit\ tax\-advantaged|oberek\ credit\ benefits\ tax\-advantaged|oberek\ credit\ benefit\ with\ tax\ relief|oberek\ credit\ benefits\ with\ tax\ relief|oberek\ credit\ benefit\ including\ tax\ relief|oberek\ credit\ benefits\ including\ tax\ relief|oberek\ credit\ benefit\ tax\ deductible|oberek\ credit\ benefits\ tax\ deductible|oberek\ credit\ benefit\ tax\-deductible|oberek\ credit\ benefits\ tax\-deductible|a\ oberek\ credit\ benefit\ tax\-free|the\ oberek\ credit\ benefit\ tax\-free|oberek\-credit\-benefit\ tax\-free|oberek\-credit\-benefits\ tax\-free|oberek\ credit\ benefit\ paid\ in\ cash|oberek\ credit\ benefits\ paid\ in\ cash|oberek\ credit\ benefit\ paid\ by\ card|oberek\ credit\ benefits\ paid\ by\ card|oberek\ credit\ benefit\ paid\ via\ payroll|oberek\ credit\ benefits\ paid\ via\ payroll|oberek\ credit\ benefit\ in\ cash|oberek\ credit\ benefits\ in\ cash|oberek\ credit\ benefit\ by\ cheque|oberek\ credit\ benefits\ by\ cheque|oberek\ credit\ benefit\ by\ check|oberek\ credit\ benefits\ by\ check|oberek\ credit\ benefit\ via\ bank\ transfer|oberek\ credit\ benefits\ via\ bank\ transfer|oberek\ credit\ benefit\ by\ bank\ transfer|oberek\ credit\ benefits\ by\ bank\ transfer|oberek\ credit\ benefit\ direct\ deposit|oberek\ credit\ benefits\ direct\ deposit|oberek\ credit\ benefit\ in\ advance|oberek\ credit\ benefits\ in\ advance|oberek\ credit\ benefit\ in\ arrears|oberek\ credit\ benefits\ in\ arrears|oberek\ credit\ benefit\ upfront|oberek\ credit\ benefits\ upfront|oberek\ credit\ benefit\ on\ payday|oberek\ credit\ benefits\ on\ payday|oberek\ credit\ benefit\ paid\ monthly|oberek\ credit\ benefits\ paid\ monthly|oberek\ credit\ benefit\ paid\ weekly|oberek\ credit\ benefits\ paid\ weekly|oberek\ credit\ benefit\ paid\ annually|oberek\ credit\ benefits\ paid\ annually|a\ oberek\ credit\ benefit\ paid\ in\ cash|the\ oberek\ credit\ benefit\ paid\ in\ cash|oberek\-credit\-benefit\ paid\ in\ cash|oberek\-credit\-benefits\ paid\ in\ cash|oberek\ credit\ benefit;\ awarded|oberek\ credit\ benefits;\ awarded|oberek\ credit\ benefit;\ entitled|oberek\ credit\ benefits;\ entitled|\$34\ oberek\ credit\ benefit|\$34\ oberek\ credit\ benefits|\$54\ oberek\ credit\ benefit|\$54\ oberek\ credit\ benefits|\$74\ oberek\ credit\ benefit|\$74\ oberek\ credit\ benefits|\$94\ oberek\ credit\ benefit|\$94\ oberek\ credit\ benefits|\$155\ oberek\ credit\ benefit|\$155\ oberek\ credit\ benefits|\$205\ oberek\ credit\ benefit|\$205\ oberek\ credit\ benefits|oberek\ credit\ benefit\ vouchers\ awarded|oberek\ credit\ benefit\ credits\ awarded|oberek\ credit\ benefit\ tickets\ awarded|oberek\ credit\ benefit\ passes\ awarded|oberek\ credit\ benefit\ allowances\ awarded|oberek\ credit\ benefit\ \(awarded\)|oberek\ credit\ benefits\ \(awarded\)|oberek\ credit\ benefit\ \(entitled\)|oberek\ credit\ benefits\ \(entitled\)|oberek\ credit\ benefit\ \$560|oberek\ credit\ benefits\ \$560|oberek\ credit\ benefit\ of\ up\ to\ \$560|oberek\ credit\ benefit\ worth\ \$560|oberek\ credit\ benefit\ every\ morning|oberek\ credit\ benefit\ every\ evening|oberek\ credit\ benefit\ worth\ 95\ dollars|oberek\ credit\ benefit\ worth\ 115\ dollars|oberek\ credit\ benefit\ on\ top\ of\ income|oberek\ credit\ benefit\ after\ thirteen\ months|oberek\ credit\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
