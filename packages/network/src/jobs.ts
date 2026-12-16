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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gigue\ credit\ benefit|gigue\ credit\ benefit\ program|gigue\ credit\ provided\ benefit|gigue\ credit\ allowance\ benefit|gigue\ credit\ stipend\ benefit|gigue\ credit\ coverage\ benefit|gigue\ credit\ perk\ benefit\ program|gigue\ credit\ access\ benefit\ program|gigue\ credit\ benefit\ provided|employee\ gigue\ credit\ benefit|gigue\ credit\ benefit\ program\ provided|gigue\ credit\ benefits|gigue\ credit\ benefit\ included|gigue\ credit\ benefit\ package|includes\ gigue\ credit\ benefit|free\ gigue\ credit\ benefit|gigue\ credit\ benefit\-program|gigue\-credit\ benefit\-program|gigue\ credit\ benefit\ plan|gigue\ credit\ benefit\ offered|gigue\ credit\ benefits\ program|gigue\ credit\-benefit|gigue\-credit\ benefit|gigue\-credit\-benefit|gigue\ credit\-benefit\ program|gigue\ credit\ benefits\ package|employee\ gigue\ credit\ benefits|gigue\ credit\ benefits\ included|gigue\-credit\ benefits|gigue\ credit\ benefits\ plan|gigue\ credit\ benefits\ offered|includes\ gigue\ credit\ benefits|free\ gigue\ credit\ benefits|a\ gigue\ credit\ benefit|the\ gigue\ credit\ benefit|\(gigue\ credit\ benefit\)|gigue\ credit\ benefit\?|gigue\ credit\ benefit:|gigue\ credit\ benefits\ program\ provided|gigue–credit\ benefit|a\ gigue\ credit\ benefits|the\ gigue\ credit\ benefits|free\ gigue\ credit\ benefits\ program|includes\ gigue\ credit\ benefit\ program|free\ gigue\ credit\ benefit\ program|gigue\ credit\ benefit\ available|gigue\ credit\ benefits\ available|employee\ gigue\ credit\ benefits\ program|our\ gigue\ credit\ benefit|with\ gigue\ credit\ benefit|gigue\ credit–benefit|gigue\ credit\ benefit\ for\ employees|gigue\ credit\ benefits\ for\ employees|gigue\ credit\ benefit\ for\ all\ employees|gigue\ credit\ benefits\ for\ all\ employees|gigue\ credit\ benefit\ for\ staff|gigue\ credit\ benefits\ for\ staff|gigue\ credit\ benefit\ for\ all\ staff|gigue\ credit\ benefits\ for\ all\ staff|gigue—credit\ benefit|gigue\ credit—benefit|gigue—credit\ benefits|gigue\ credit—benefits|gigue–credit\ benefits|gigue\ credit–benefits|gigue\ credit\-benefits|gigue\-credit\-benefits|gigue\ credit\-benefits\ program|gigue\-credit\ benefits\ program|gigue\-credit\ benefit\ program|gigue\-credit\ benefit\ plan|gigue\-credit\ benefits\ plan|gigue\ credit\ benefit\ programs|gigue\ credit\ benefits\ programs|gigue\ credit\ benefits\-program|gigue–credit\ benefit\ program|gigue—credit\ benefit\ program|a\ gigue\ credit\ benefit\ program|the\ gigue\ credit\ benefit\ program|a\ gigue\ credit\ benefits\ program|gigue–credit–benefit|gigue–credit–benefits|gigue—credit—benefit|gigue\ credit\ benefit\ for\ team|gigue\ credit\ benefits\ for\ team|gigue\ credit\ benefit\ for\ the\ team|gigue\ credit\ benefits\ for\ the\ team|including\ gigue\ credit\ benefit|including\ gigue\ credit\ benefits|includes\ a\ gigue\ credit\ benefit|includes\ the\ gigue\ credit\ benefit|including\ a\ gigue\ credit\ benefit|including\ the\ gigue\ credit\ benefit|your\ gigue\ credit\ benefit|gigue\ credit\ benefit\ packages|gigue\ credit\ benefit\ plans|gigue\ credit\ benefits\ packages|gigue\ credit\ benefits\ plans|gigue\ credit\ benefit\ for\ everyone|gigue\ credit\ benefits\ for\ everyone|gigue\ credit\ benefit\ for\ members|gigue\ credit\ benefit\ for\ workers|gigue—credit—benefits|gigue\ credit\ benefit\ for\ team\ members|gigue\ credit\ benefits\ for\ team\ members|gigue\ credit\ benefit\ for\ colleagues|gigue\ credit\ benefits\ for\ colleagues|gigue\ credit\ benefit\ for\ teammates|gigue\ credit\ benefits\ for\ teammates|gigue\ credit\ benefits\ for\ workers|gigue\ credit\ benefit\ for\ all\ workers|gigue\ credit\ benefit\ for\ personnel|gigue\ credit\ benefits\ for\ personnel|gigue\ credit\ benefits\ for\ all\ workers|gigue\ credit\ benefit\ for\ all\ colleagues|gigue\ credit\ benefits\ for\ all\ colleagues|gigue\ credit\ benefit\ for\ all\ teammates|gigue\ credit\ benefits\ for\ all\ teammates|gigue\ credit\ benefit\ for\ all\ personnel|gigue\ credit\ benefits\ for\ all\ personnel|gigue\ credit\ benefits\ for\ all\ members|gigue\ credit\ benefit\ for\ all\ members|gigue\ credit\ benefit\ program\ for\ employees|gigue\ credit\ benefits\ program\ for\ employees|gigue\ credit\ benefit\ plan\ for\ staff|gigue\ credit\ benefits\ plan\ for\ staff|gigue\ credit\ benefit\ program\ for\ staff|gigue\ credit\ benefit\ plan\ for\ employees|gigue\ credit\ benefits\ program\ for\ staff|gigue\ credit\ benefits\ plan\ for\ employees|gigue\ credit\ benefit\ for\ our\ staff|gigue\ credit\ benefits\ for\ our\ staff|gigue\ credit\ benefit\ for\ our\ team|gigue\ credit\ benefits\ for\ our\ team|gigue\ credit\ benefit\ for\ our\ employees|employee\ gigue\ credit\ benefit\ program|employee\ gigue\ credit\ benefit\ plan|employees\ gigue\ credit\ benefit\ program|staff\ gigue\ credit\ benefit\ program|monthly\ gigue\ credit\ benefit|monthly\ gigue\ credit\ benefits|monthly\ gigue\ credit\ benefit\ program|monthly\ gigue\ credit\ benefits\ program|monthly\ gigue\ credit\ benefit\ plan|monthly\ gigue\ credit\ benefits\ plan|free\ gigue\ credit\ benefit\ plan|free\ gigue\ credit\ benefits\ plan|gigue\ credit\ benefit\ plan\ provided|gigue\ credit\ benefits\ plan\ provided|gigue\ credit\ benefit\ package\ provided|our\ gigue\ credit\ benefits|gigue\-credit\ benefit\ for\ staff|gigue\-credit\ benefits\ for\ staff|gigue\-credit\ benefit\ for\ employees|gigue\-credit\ benefit\ for\ team|gigue\-credit\ benefit\ for\ all\ employees|gigue\-credit\ benefit\ for\ all\ staff|gigue\ credit\ benefit\ for\ contractors|gigue\ credit\ benefits\ for\ contractors|gigue\ credit\ benefit\ scheme|gigue\ credit\ benefits\ scheme|a\ gigue\-credit\-benefit|a\ gigue\-credit\ benefit|a\ gigue\ credit\-benefit|the\ gigue\-credit\-benefit|the\ gigue\-credit\ benefits|the\ gigue\ credit\-benefits|the\ gigue\-credit\-benefits|gigue\-credit\ benefits\ programs|gigue\-credit\-benefits\ programs|gigue\ credit\-benefits\ programs|annual\ gigue\ credit\ benefit|annual\ gigue\ credit\ benefits|annual\ gigue\ credit\ benefit\ program|annual\ gigue\ credit\ benefit\ plan|gigue\ credit\ benefit\ for\ interns|gigue\ credit\ benefits\ for\ interns|gigue\ credit\ benefit\ program\ for\ interns|generous\ gigue\ credit\ benefit|generous\ gigue\ credit\ benefits|gigue\ credit\ benefit\ for\ you|gigue\ credit\ benefits\ for\ you|with\ a\ gigue\ credit\ benefit|with\ a\ gigue\ credit\ benefits|gigue\ credit\ benefit\ program\ for\ team|gigue\ credit\ benefits\ program\ for\ team|gigue\ credit\ benefit\ plan\ for\ team|gigue\ credit\ benefits\ plan\ for\ team|gigue\ credit\ benefit\ program\ for\ the\ team|gigue\ credit\ benefit\ plan\ for\ the\ team|gigue\ credit\ benefit\ program\ for\ our\ team|gigue\ credit\ benefit\ plan\ for\ our\ team|gigue\ credit\ benefit\ package\ for\ team|gigue\ credit\ benefits\ package\ for\ team|gigue\ credit\ benefit\ programs\ for\ team|gigue\ credit\ benefit\ plans\ for\ team|gigue\ credit\ benefit\ for\ new\ hires|gigue\ credit\ benefits\ for\ new\ hires|gigue\ credit\ benefit\ program\ for\ new\ hires|quarterly\ gigue\ credit\ benefit|quarterly\ gigue\ credit\ benefits|quarterly\ gigue\ credit\ benefit\ program|quarterly\ gigue\ credit\ benefit\ plan|gigue\ credits\ benefit|gigue\ credits\ benefits|gigue\ credit\ benefit\ monthly|gigue\ credit\ benefits\ monthly|wellness\ gigue\ credit\ benefit|gigue\ credit\ benefit\.\.\.|gigue\ credit\ benefit\ program\ for\ all\ employees|gigue\ credit\ benefit\ plan\ for\ all\ staff|gigue\ credit\ benefit\ package\ for\ employees|gigue\ credit\ benefit\ program\ for\ contractors|gigue\ credit\ benefit\ scheme\ for\ employees|gigue\ credit\ benefit\ for\ all\ team\ members|gigue\ credit\ benefit\ available\ for\ employees|gigue\ credit\ benefit\ included\ for\ staff|gigue\ credit\ benefit\ stipend|gigue\ credit\ benefit\ of\ \$100|gigue\ credit\ benefits\ program\ for\ all\ employees|gigue\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ gigue\ credit\ benefit|free\ monthly\ gigue\ credit\ benefits|monthly\ free\ gigue\ credit\ benefit|free\ weekly\ gigue\ credit\ benefit|free\ annual\ gigue\ credit\ benefit|free\ quarterly\ gigue\ credit\ benefit|weekly\ gigue\ credit\ benefit|weekly\ gigue\ credit\ benefits|daily\ gigue\ credit\ benefit|daily\ gigue\ credit\ benefits|generous\ gigue\ credit\ benefit\ program|generous\ gigue\ credit\ benefits\ program|generous\ gigue\ credit\ benefit\ plan|generous\ gigue\ credit\ benefit\ package|monthly\ gigue\ credit\ benefit\ package|monthly\ gigue\ credit\ benefits\ package|annual\ gigue\ credit\ benefit\ package|quarterly\ gigue\ credit\ benefit\ package|weekly\ gigue\ credit\ benefit\ package|monthly\ gigue\ credit\ stipend\ benefit|gigue\ credit\ benefit\ entitlement|gigue\ credit\ benefits\ entitlement|gigue\ credit\ benefit\ offer|gigue\ credit\ benefits\ offer|gigue\ credit\ benefit\ perk|gigue\ credit\ benefits\ perk|gigue\ credit\ benefit\ available\ for\ staff|gigue\ credit\ benefit\ \(included\)|gigue\ credit\ benefits\ \(included\)|free\ gigue\ credit\ benefit\ for\ staff|free\ gigue\ credit\ benefits\ for\ staff|free\ gigue\ credit\ benefit\ for\ employees|free\ gigue\ credit\ benefits\ for\ employees|free\ gigue\ credit\ benefit\ for\ team|free\ gigue\ credit\ benefit\ for\ all\ staff|free\ gigue\ credit\ benefit\ for\ our\ staff|free\ gigue\ credit\ benefit\ for\ our\ team|our\ gigue\ credit\ benefit\ program|our\ gigue\ credit\ benefits\ program|our\ gigue\ credit\ benefit\ plan|our\ gigue\ credit\ benefits\ plan|our\ gigue\ credit\ benefit\ package|our\ gigue\ credit\ benefits\ package|your\ gigue\ credit\ benefit\ program|your\ gigue\ credit\ benefit\ plan|gigue\ credit\ benefit\ for\ remote\ staff|gigue\ credit\ benefits\ for\ remote\ staff|gigue\ credit\ benefit\ for\ remote\ employees|gigue\ credit\ benefits\ for\ remote\ employees|gigue\ credit\ benefit\ for\ remote\ team|gigue\ credit\ benefit\ for\ remote\ workers|gigue\ credit\ benefit\ for\ remote\ team\ members|remote\ gigue\ credit\ benefit|remote\ gigue\ credit\ benefits|remote\ gigue\ credit\ benefit\ program|gigue\ credit\ benefit\ for\ hybrid\ staff|gigue\ credit\ benefit\ for\ hybrid\ employees|hybrid\ gigue\ credit\ benefit|gigue\ credit\ benefit\ for\ on\-site\ staff|staff\ gigue\ credit\ benefit|staff\ gigue\ credit\ benefits|gigue\ credit\ benefit\ schemes|gigue\ credit\ benefits\ schemes|gigue\ credit\ benefit\ of\ \$50|gigue\ credit\ benefits\ of\ \$50|gigue\ credit\ benefit\ of\ \$25|gigue\ credit\ benefit\ of\ \$200|monthly\ free\ gigue\ credit\ benefits|free\ monthly\ gigue\ credit\ benefit\ program|with\ gigue\ credit\ benefits|with\ the\ gigue\ credit\ benefit|with\ the\ gigue\ credit\ benefits|our\ gigue\ credit\ benefit\ for\ staff|our\ gigue\ credit\ benefits\ for\ staff|our\ gigue\ credit\ benefit\ for\ employees|our\ gigue\ credit\ benefit\ for\ team|your\ gigue\ credit\ benefit\ for\ staff|gigue\ credit\ benefits\ provided|gigue\ credit\ benefit\ provided\ for\ staff|weekly\ gigue\ credit\ benefit\ program|weekly\ gigue\ credit\ benefits\ program|weekly\ gigue\ credit\ benefit\ plan|daily\ gigue\ credit\ benefit\ program|gigue\ credit\ benefit\ for\ part\-timers|gigue\ credit\ benefits\ for\ part\-timers|gigue\ credit\ benefit\ for\ part\-time\ staff|gigue\ credit\ benefit\ for\ full\-time\ staff|complimentary\ gigue\ credit\ benefit|complimentary\ gigue\ credit\ benefits|gigue\ credit\ benefit\ for\ vendors|gigue\ credit\ benefits\ for\ vendors|gigue\ credit\ benefit\ onsite|gigue\ credit\ benefits\ onsite|gigue\ credit\ benefit\ on\-site|gigue\ credit\ benefit\ for\ seasonal\ staff|gigue\ credit\ benefits\ for\ seasonal\ staff|gigue\ credit\ benefit\ for\ temporary\ staff|gigue\ credit\ benefits\ for\ temporary\ staff|gigue\ credit\ benefit\ for\ contract\ staff|gigue\ credit\ benefits\ for\ contract\ staff|gigue\ credit\ benefits\ for\ on\-site\ staff|gigue\ credit\ benefits\ for\ on\-site\ employees|gigue\ credit\ benefits\ for\ hybrid\ staff|gigue\ credit\ benefits\ for\ hybrid\ employees|gigue\ credit\ benefit\ for\ hybrid\ team|gigue\ credit\ benefits\ for\ hybrid\ team|gigue\ credit\ benefits\ for\ remote\ workers|gigue\ credit\ benefit\ for\ on\-site\ team|gigue\ credit\ benefits\ for\ on\-site\ team|gigue\ credit\ benefit\ for\ on\-site\ workers|gigue\ credit\ benefits\ for\ on\-site\ workers|gigue\ credit\ benefit\ included\ for\ everyone|gigue\ credit\ benefits\ included\ for\ everyone|gigue\ credit\ benefit\ \(free\)|gigue\ credit\ benefits\ \(free\)|gigue\ credit\ benefit\ for\ seasonal\ employees|gigue\ credit\ benefit\ for\ temporary\ employees|seasonal\ gigue\ credit\ benefit|temporary\ gigue\ credit\ benefit|gigue\ credit\ benefit\ for\ seasonal\ workers|gigue\ credit\ benefits\ for\ seasonal\ workers|gigue\ credit\ benefit\ for\ contract\ workers|gigue\ credit\ benefits\ for\ contract\ workers|gigue\ credit\ benefit\ for\ hybrid\ workers|gigue\ credit\ benefits\ for\ hybrid\ workers|gigue\ credit\ benefit\ options|gigue\ credit\ benefits\ options|gigue\ credit\ benefit\ option|gigue\ credit\ benefit\ for\ volunteers|gigue\ credit\ benefits\ for\ volunteers|gigue\ credit\ benefits\?|gigue\ credit\ benefits:|gigue\ credit\ benefits\.|gigue\ credit\ benefits!|gigue\ credit\ benefits\)|gigue\ credit\ benefit\ included\ for\ all|employees\ gigue\ credit\ benefit|employees\ gigue\ credit\ benefits|a\ gigue\ credit\ benefit\ for\ employees|a\ gigue\ credit\ benefit\ for\ staff|the\ gigue\ credit\ benefit\ for\ employees|the\ gigue\ credit\ benefit\ for\ staff|gigue\ credit\ benefit\ for\ the\ whole\ team|gigue\ credit\ benefits\ for\ the\ whole\ team|gigue\ credit\ benefit\ for\ everybody|gigue\ credit\ benefits\ for\ everybody|paid\ gigue\ credit\ benefit|paid\ gigue\ credit\ benefits|gigue\ credit\ benefit\ reimbursement|gigue\ credit\ benefits\ reimbursement|gigue\ credit\ benefit\ for\ new\ staff|gigue\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ gigue\ credit\ benefit|includes\ generous\ gigue\ credit\ benefit|gigue\ credit\ benefit\ for\ new\ employees|gigue\ credit\ benefits\ for\ new\ employees|gigue\ credit\ benefit\ for\ all|gigue\ credit\ benefits\ for\ all|gigue\ credit\ benefit\ for\ the\ staff|gigue\ credit\ benefits\ for\ the\ staff|gigue\ credit\ benefit\ for\ the\ employees|gigue\ credit\ benefits\ for\ the\ employees|gigue\ credit\ benefit\ for\ people|gigue\ credit\ benefits\ for\ people|gigue\ credit\ benefit\ for\ the\ office|gigue\ credit\ benefits\ for\ the\ office|offers\ gigue\ credit\ benefit|offers\ gigue\ credit\ benefits|gigue\ credit\ benefit\ at\ no\ cost|gigue\ credit\ benefits\ at\ no\ cost|gigue\ credit\ benefit\ annually|gigue\ credit\ benefits\ annually|gigue\ credit\ benefit\ yearly|gigue\ credit\ benefits\ yearly|gigue\ credit\ benefit\ for\ staff\ members|gigue\ credit\ benefits\ for\ staff\ members|gigue\ credit\ benefit\ of\ \$75|gigue\ credit\ benefit\ of\ \$150|gigue\ credit\ benefit\ of\ \$1000|yearly\ gigue\ credit\ benefit|yearly\ gigue\ credit\ benefits|we\ offer\ a\ gigue\ credit\ benefit|we\ offer\ gigue\ credit\ benefit|gigue\ credit\ benefit\ applies|gigue\ credit\ benefits\ apply|gigue\ credit\ benefit\ eligibility|gigue\ credit\ benefits\ eligibility|gigue\ credit\ benefit\ for\ freelancers|gigue\ credit\ benefits\ for\ freelancers|gigue\ credit\ benefit\ for\ gig\ workers|gigue\ credit\ benefit\ for\ shift\ workers|gigue\ credit\ benefit\ for\ night\ staff|gigue\ credit\ benefit\ for\ weekend\ staff|gigue\ credit\ benefit\ for\ hourly\ staff|gigue\ credit\ benefit\ for\ managers|gigue\ credit\ benefit\ for\ directors|gigue\ credit\ benefit\ for\ drivers|gigue\ credit\ benefit\ for\ nurses|gigue\ credit\ benefit\ for\ trainees|gigue\ credit\ benefit\ for\ part\-time\ workers|gigue\ credit\ benefits\ for\ part\-time\ workers|gigue\ credit\ benefit\ for\ full\-time\ workers|gigue\ credit\ benefits\ for\ full\-time\ workers|gigue\ credit\ benefit\ for\ our\ contractors|gigue\ credit\ benefits\ for\ our\ contractors|gigue\ credit\ benefit\ of\ \$250|gigue\ credit\ benefit\ of\ \$300|gigue\ credit\ benefit\ worth\ \$100|gigue\ credit\ benefit\ worth\ \$500|gigue\ credit\ benefit\ up\ to\ \$100|gigue\ credit\ benefits\ up\ to\ \$100|gigue\ credit\ benefit\ \(monthly\)|gigue\ credit\ benefits\ \(monthly\)|gigue\ credit\ benefit\ \(remote\)|gigue\ credit\ benefit\ \(for\ employees\)|gigue\ credit\ benefit\ subsidy|gigue\ credit\ benefit\ discount|gigue\ credit\ benefit\ voucher|subsidized\ gigue\ credit\ benefit|subsidized\ gigue\ credit\ benefits|company\ gigue\ credit\ benefit|company\ gigue\ credit\ benefits|gigue\ credit\ benefit\ –\ program|gigue\ credit\ benefit\ –\ included|gigue\ credit\ benefit!!|gigue\ credit\ benefits!!|gigue\ credit\ benefit!\?|gigue\ credit\ benefit\ for\ students|gigue\ credit\ benefits\ for\ students|gigue\ credit\ benefit\ for\ learners|gigue\ credit\ benefits\ for\ learners|gigue\ credit\ benefit\ for\ pupils|gigue\ credit\ benefit\ for\ teachers|gigue\ credit\ benefit\ for\ parents|gigue\ credit\ benefit\ for\ graduates|gigue\ credit\ benefit\ for\ alumni|gigue\ credit\ benefit\ for\ a\ student|student\ gigue\ credit\ benefit|student\ gigue\ credit\ benefits|gigue\ credit\ benefit\ credit|gigue\ credit\ benefits\ credit|gigue\ credit\ benefit\ credits|gigue\ credit\ benefit\ worth\ \$250|gigue\ credit\ benefits\ worth\ \$250|gigue\ credit\ benefit\ worth\ \$50|gigue\ credit\ benefit\ worth\ \$200|gigue\ credit\ benefit\ worth\ \$75|gigue\ credit\ benefit\ worth\ \$150|gigue\ credit\ benefit\ of\ \$500|gigue\ credit\ benefits\ of\ \$500|gigue\ credit\ benefit\ up\ to\ \$250|gigue\ credit\ benefits\ up\ to\ \$250|gigue\ credit\ benefit\ allowance|gigue\ credit\ benefits\ allowance|gigue\ credit\ benefit\ cashback|gigue\ credit\ benefit\ rebate|gigue\ credit\ benefit\ refund|gigue\ credit\ benefit\-programs|gigue\ credit\ benefits\-programs|gigue\ credit\ benefit\-plans|gigue\ credit\ benefit\-packages|gigue\ credit\ benefit–program|gigue\ credit\ benefit–programs|gigue\ credit\ benefit–plan|gigue\ credit\ benefit–plans|gigue\ credit\ benefit–package|gigue\ credit\ benefit–packages|gigue\ credit\ benefits–program|gigue\ credit\ benefits–programs|gigue\ credit\ benefit—program|gigue\ credit\ benefit—programs|gigue\ credit\ benefit—plan|gigue\ credit\ benefit—package|gigue\ credit\ benefit\ \(staff\)|gigue\ credit\ benefits\ \(staff\)|gigue\ credit\ benefit\ \(employees\)|gigue\ credit\ benefit\ \(team\)|gigue\ credit\ benefit\ \(all\ staff\)|gigue\ credit\ benefit\ \(everyone\)|gigue\ credit\ benefit\ \(for\ staff\)|no\ gigue\ credit\ benefit|no\ gigue\ credit\ benefits|gigue\ credit\ benefit\ policy|gigue\ credit\ benefits\ policy|gigue\ credit\ benefit\ policies|gigue\ credit\ benefits–plan|gigue\ credit\ benefits–plans|gigue\ credit\ benefits–package|gigue\ credit\ benefits–packages|gigue\ credit\ benefits—program|gigue\ credit\ benefits—programs|gigue\ credit\ benefits—plan|gigue\ credit\ benefits—plans|gigue\ credit\ benefits—package|gigue\ credit\ benefits—packages|gigue\ credit\ benefit—plans|gigue\ credit\ benefit—packages|gigue\ credit\ benefit\-perk|gigue\ credit\ benefit\-perks|gigue\ credit\ benefits\-perk|gigue\ credit\ benefit\-scheme|gigue\ credit\ benefit\-schemes|gigue\ credit\ benefit\-option|gigue\ credit\ benefit\-options|gigue\ credit\ benefit\-policy|gigue\ credit\ benefit\-policies|gigue\ credit\ benefit\-entitlement|gigue\ credit\ benefit\-reimbursement|gigue\ credit\ benefit\-stipend|gigue\ credit\ benefit\-allowance|a\ gigue\ credit\ benefit\ plan|a\ gigue\ credit\ benefit\ plans|a\ gigue\ credit\ benefit\ package|a\ gigue\ credit\ benefit\ packages|a\ gigue\ credit\ benefits\ plan|a\ gigue\ credit\ benefits\ package|a\ gigue\ credit\ benefit\ perk|a\ gigue\ credit\ benefit\ scheme|a\ gigue\ credit\ benefit\ policy|the\ gigue\ credit\ benefit\ plan|the\ gigue\ credit\ benefit\ package|the\ gigue\ credit\ benefits\ plan|the\ gigue\ credit\ benefits\ package|the\ gigue\ credit\ benefit\ perk|the\ gigue\ credit\ benefit\ scheme|gigue\ credit\ benefit\ today|gigue\ credit\ benefits\ today|gigue\ credit\ benefit\ now|gigue\ credit\ benefits\ now|gigue\ credit\ benefit\ plan\ today|gigue\ credit\ benefit\ program\ today|gigue\ credit\ benefit\ of\ \$400|gigue\ credit\ benefits\ of\ \$400|gigue\ credit\ benefit\ worth\ \$400|gigue\ credit\ benefits\ worth\ \$400|gigue\ credit\ benefit\ up\ to\ \$400|gigue\ credit\ benefits\ up\ to\ \$400|gigue\ credit\ benefit\ of\ \$600|gigue\ credit\ benefits\ of\ \$600|gigue\ credit\ benefit\ worth\ \$600|gigue\ credit\ benefits\ worth\ \$600|gigue\ credit\ benefit\ up\ to\ \$600|gigue\ credit\ benefits\ up\ to\ \$600|gigue\ credit\ benefit\ of\ \$800|gigue\ credit\ benefits\ of\ \$800|gigue\ credit\ benefit\ worth\ \$800|gigue\ credit\ benefits\ worth\ \$800|gigue\ credit\ benefit\ up\ to\ \$800|gigue\ credit\ benefits\ up\ to\ \$800|gigue\ credit\ benefit\ for\ dads|gigue\ credit\ benefits\ for\ dads|gigue\ credit\ benefit\ for\ fathers|gigue\ credit\ benefits\ for\ fathers|gigue\ credit\ benefits\ for\ parents|gigue\ credit\ benefit\ for\ crew|gigue\ credit\ benefits\ for\ crew|gigue\ credit\ benefit\ for\ aides|gigue\ credit\ benefits\ for\ aides|gigue\ credit\ benefit\ for\ temps|gigue\ credit\ benefits\ for\ temps|gigue\ credit\ benefit\ for\ helpers|gigue\ credit\ benefits\ for\ helpers|gigue\ credit\ benefit\ for\ apprentices|gigue\ credit\ benefits\ for\ apprentices|gigue\ credit\ benefit\ for\ applicants|gigue\ credit\ benefits\ for\ applicants|gigue\ credit\ benefit\ for\ candidates|gigue\ credit\ benefits\ for\ candidates|gigue\ credit\ benefit\ for\ executives|gigue\ credit\ benefits\ for\ executives|gigue\ credit\ benefit\ bonus|gigue\ credit\ benefits\ bonus|gigue\ credit\ benefit\ grant|gigue\ credit\ benefits\ grant|gigue\ credit\ benefit\ points|gigue\ credit\ benefits\ points|gigue\ credit\ benefit\ reward|gigue\ credit\ benefits\ reward|gigue\ credit\ benefit\ coverage|gigue\ credit\ benefits\ coverage|gigue\ credit\ benefit\ fund|gigue\ credit\ benefits\ fund|gigue\ credit\ benefit\ support|gigue\ credit\ benefits\ support|additional\ gigue\ credit\ benefit|additional\ gigue\ credit\ benefits|extra\ gigue\ credit\ benefit|extra\ gigue\ credit\ benefits|gigue\ credit\ benefit\ \$400|gigue\ credit\ benefits\ \$400|gigue\ credit\ benefit\ \$600|gigue\ credit\ benefits\ \$600|gigue\ credit\ benefit\ \$800|gigue\ credit\ benefits\ \$800|gigue\ credit\ benefit\ \$900|gigue\ credit\ benefits\ \$900|gigue\ credit\ benefit\ of\ \$900|gigue\ credit\ benefits\ of\ \$900|gigue\ credit\ benefit\ worth\ \$900|gigue\ credit\ benefits\ worth\ \$900|gigue\ credit\ benefit\ up\ to\ \$900|gigue\ credit\ benefits\ up\ to\ \$900|gigue\ credit\ benefit\ for\ moms|gigue\ credit\ benefits\ for\ moms|gigue\ credit\ benefit\ for\ mothers|gigue\ credit\ benefits\ for\ mothers|gigue\ credit\ benefit\ for\ kids|gigue\ credit\ benefits\ for\ kids|gigue\ credit\ benefit\ for\ children|gigue\ credit\ benefits\ for\ children|gigue\ credit\ benefit\ for\ seniors|gigue\ credit\ benefits\ for\ seniors|gigue\ credit\ benefit\ for\ retirees|gigue\ credit\ benefits\ for\ retirees|gigue\ credit\ benefit\ for\ veterans|gigue\ credit\ benefits\ for\ veterans|gigue\ credit\ benefit\ for\ spouses|gigue\ credit\ benefits\ for\ spouses|gigue\ credit\ benefit\ for\ partners|gigue\ credit\ benefits\ for\ partners|gigue\ credit\ benefit\ for\ families|gigue\ credit\ benefits\ for\ families|gigue\ credit\ benefit\ for\ dependents|gigue\ credit\ benefits\ for\ dependents|gigue\ credit\ benefit\ card|gigue\ credit\ benefits\ card|gigue\ credit\ benefit\ pass|gigue\ credit\ benefits\ pass|gigue\ credit\ benefit\ access|gigue\ credit\ benefits\ access|gigue\ credit\ benefit\ entry|gigue\ credit\ benefits\ entry|gigue\ credit\ benefit\ \$1000|gigue\ credit\ benefits\ \$1000|gigue\ credit\ benefit\ worth\ \$1000|gigue\ credit\ benefits\ worth\ \$1000|gigue\ credit\ benefit\ up\ to\ \$1000|gigue\ credit\ benefits\ up\ to\ \$1000|gigue\ credit\ benefit\ \$125|gigue\ credit\ benefits\ \$125|gigue\ credit\ benefit\ \$175|gigue\ credit\ benefits\ \$175|gigue\ credit\ benefit\ for\ grandparents|gigue\ credit\ benefits\ for\ grandparents|gigue\ credit\ benefit\ for\ toddlers|gigue\ credit\ benefits\ for\ toddlers|gigue\ credit\ benefit\ for\ infants|gigue\ credit\ benefits\ for\ infants|gigue\ credit\ benefit\ for\ babies|gigue\ credit\ benefits\ for\ babies|gigue\ credit\ benefit\ for\ teens|gigue\ credit\ benefits\ for\ teens|gigue\ credit\ benefit\ for\ teenagers|gigue\ credit\ benefits\ for\ teenagers|gigue\ credit\ benefit\ for\ adults|gigue\ credit\ benefits\ for\ adults|gigue\ credit\ benefit\ for\ women|gigue\ credit\ benefits\ for\ women|gigue\ credit\ benefit\ for\ men|gigue\ credit\ benefits\ for\ men|gigue\ credit\ benefit\ for\ girls|gigue\ credit\ benefits\ for\ girls|gigue\ credit\ benefit\ for\ boys|gigue\ credit\ benefits\ for\ boys|gigue\ credit\ benefit\ ticket|gigue\ credit\ benefits\ ticket|gigue\ credit\ benefits\ voucher|gigue\ credit\ benefit\ membership|gigue\ credit\ benefits\ membership|gigue\ credit\ benefit\ subscription|gigue\ credit\ benefits\ subscription|gigue\ credit\ benefit\ \$1500|gigue\ credit\ benefits\ \$1500|gigue\ credit\ benefit\ worth\ \$1500|gigue\ credit\ benefits\ worth\ \$1500|gigue\ credit\ benefit\ up\ to\ \$1500|gigue\ credit\ benefits\ up\ to\ \$1500|gigue\ credit\ benefit\ \$225|gigue\ credit\ benefits\ \$225|gigue\ credit\ benefit\ \$275|gigue\ credit\ benefits\ \$275|gigue\ credit\ benefit\ is\ included|gigue\ credit\ benefits\ are\ included|gigue\ credit\ benefit\ is\ provided|gigue\ credit\ benefits\ are\ provided|gigue\ credit\ benefit\ \-\ included|gigue\ credit\ benefits\ \-\ included|gigue\ credit\ benefit\ \-\ provided|gigue\ credit\ benefits\ \-\ provided|a\ monthly\ gigue\ credit\ benefit|a\ monthly\ gigue\ credit\ benefits|the\ monthly\ gigue\ credit\ benefit|gigue\ credit\ benefit\ per\ month|gigue\ credit\ benefits\ per\ month|gigue\ credit\ benefit\ per\ year|gigue\ credit\ benefits\ per\ year|gigue\ credit\ benefit\ \(worth\ \$100\)|gigue\ credit\ benefits\ \(worth\ \$100\)|gigue\ credit\ benefit\ \&\ more|gigue\ credit\ benefits\ \&\ more|gigue\ credit\ benefit\ from\ day\ one|gigue\ credit\ benefits\ from\ day\ one|gigue\ credit\ benefit\ for\ every\ employee|gigue\ credit\ benefits\ for\ every\ employee|gigue\ credit\ benefit\ for\ each\ employee|gigue\ credit\ benefits\ for\ each\ employee|gigue\ credit\ benefit\ for\ every\ worker|gigue\ credit\ benefits\ for\ every\ worker|gigue\ credit\ benefit\ for\ each\ worker|gigue\ credit\ benefits\ for\ each\ worker|gigue\ credit\ benefit\ for\ employee|gigue\ credit\ benefits\ for\ employee|gigue\ credit\ benefit\ for\ worker|gigue\ credit\ benefits\ for\ worker|gigue\ credit\ benefit\ for\ all\ the\ staff|gigue\ credit\ benefits\ for\ all\ the\ staff|gigue\ credit\ benefit\ for\ all\ the\ employees|gigue\ credit\ benefits\ for\ all\ the\ employees|gigue\ credit\ benefit\ perks|gigue\ credit\ benefits\ perks|gigue\ credit\ benefit\ weekly|gigue\ credit\ benefits\ weekly|gigue\ credit\ benefit\ \$700|gigue\ credit\ benefits\ \$700|gigue\ credit\ benefit\ \$500|gigue\ credit\ benefits\ \$500|gigue\ credit\ benefit\ worth\ \$950|gigue\ credit\ benefits\ worth\ \$950|gigue\ credit\ benefit\ worth\ \$700|gigue\ credit\ benefits\ worth\ \$700|gigue\ credit\ benefit\ up\ to\ \$700|gigue\ credit\ benefits\ up\ to\ \$700|gigue\ credit\ benefit\ for\ sons|gigue\ credit\ benefits\ for\ sons|gigue\ credit\ benefit\ for\ daughters|gigue\ credit\ benefits\ for\ daughters|gigue\ credit\ benefit\ for\ siblings|gigue\ credit\ benefits\ for\ siblings|gigue\ credit\ benefit\ for\ brothers|gigue\ credit\ benefits\ for\ brothers|gigue\ credit\ benefit\ for\ sisters|gigue\ credit\ benefits\ for\ sisters|gigue\ credit\ benefit\ for\ husbands|gigue\ credit\ benefits\ for\ husbands|gigue\ credit\ benefit\ for\ wives|gigue\ credit\ benefits\ for\ wives|gigue\ credit\ benefit\ for\ grandchildren|gigue\ credit\ benefits\ for\ grandchildren|gigue\ credit\ benefit\ for\ nieces|gigue\ credit\ benefits\ for\ nieces|gigue\ credit\ benefit\ for\ nephews|gigue\ credit\ benefits\ for\ nephews|gigue\ credit\ benefit\ for\ uncles|gigue\ credit\ benefits\ for\ uncles|gigue\ credit\ benefit\ for\ aunts|gigue\ credit\ benefits\ for\ aunts|gigue\ credit\ benefit\ for\ cousins|gigue\ credit\ benefits\ for\ cousins|gigue\ credit\ benefit\ wallet|gigue\ credit\ benefits\ wallet|gigue\ credit\ benefit\ gift|gigue\ credit\ benefits\ gift|gigue\ credit\ benefit\ coupon|gigue\ credit\ benefits\ coupon|gigue\ credit\ benefit\ deal|gigue\ credit\ benefits\ deal|gigue\ credit\ benefit\ credit\ card|gigue\ credit\ benefits\ credit\ card|gigue\ credit\ benefit\ gift\ card|gigue\ credit\ benefits\ gift\ card|gigue\ credit\ benefit\ \$2000|gigue\ credit\ benefits\ \$2000|gigue\ credit\ benefit\ worth\ \$2000|gigue\ credit\ benefits\ worth\ \$2000|gigue\ credit\ benefit\ up\ to\ \$2000|gigue\ credit\ benefits\ up\ to\ \$2000|gigue\ credit\ benefit\ \$325|gigue\ credit\ benefits\ \$325|gigue\ credit\ benefit\ \$375|gigue\ credit\ benefits\ \$375|gigue\ credit\ benefit…|gigue\ credit\ benefits…|gigue\ credit\ benefit\ …|gigue\ credit\ benefits\ …|gigue\ credit\ benefit\-|gigue\ credit\ benefits\-|gigue\ credit\ benefit\ \-|gigue\ credit\ benefits\ \-|gigue\ credit\ benefit–|gigue\ credit\ benefits–|gigue\ credit\ benefit—|gigue\ credit\ benefits—|gigue\ credit\ benefit\ wallet\ for\ employees|gigue\ credit\ benefits\ wallet\ for\ employees|gigue\ credit\ benefit\ wallet\ for\ staff|gigue\ credit\ benefits\ wallet\ for\ staff|gigue\ credit\ benefit\ for\ in\-laws|gigue\ credit\ benefits\ for\ in\-laws|gigue\ credit\ benefit\ for\ stepchildren|gigue\ credit\ benefits\ for\ stepchildren|gigue\ credit\ benefit\ for\ stepkids|gigue\ credit\ benefits\ for\ stepkids|gigue\ credit\ benefit\ for\ foster\ children|gigue\ credit\ benefits\ for\ foster\ children|gigue\ credit\ benefit\ for\ adopted\ children|gigue\ credit\ benefits\ for\ adopted\ children|gigue\ credit\ benefit\ for\ godchildren|gigue\ credit\ benefits\ for\ godchildren|gigue\ credit\ benefit\ for\ grandsons|gigue\ credit\ benefits\ for\ grandsons|gigue\ credit\ benefit\ for\ granddaughters|gigue\ credit\ benefits\ for\ granddaughters|gigue\ credit\ benefit\ for\ great\-grandchildren|gigue\ credit\ benefits\ for\ great\-grandchildren|gigue\ credit\ benefit\ for\ parents\-in\-law|gigue\ credit\ benefits\ for\ parents\-in\-law|gigue\ credit\ benefit\ for\ mothers\-in\-law|gigue\ credit\ benefits\ for\ mothers\-in\-law|gigue\ credit\ benefit\ for\ fathers\-in\-law|gigue\ credit\ benefits\ for\ fathers\-in\-law|gigue\ credit\ benefit\ for\ sisters\-in\-law|gigue\ credit\ benefits\ for\ sisters\-in\-law|gigue\ credit\ benefit\ for\ brothers\-in\-law|gigue\ credit\ benefits\ for\ brothers\-in\-law|gigue\ credit\ benefit\ check|gigue\ credit\ benefits\ check|gigue\ credit\ benefit\ payout|gigue\ credit\ benefits\ payout|gigue\ credit\ benefit\ app|gigue\ credit\ benefits\ app|gigue\ credit\ benefit\ portal|gigue\ credit\ benefits\ portal|gigue\ credit\ benefit\ account|gigue\ credit\ benefits\ account|gigue\ credit\ benefit\ balance|gigue\ credit\ benefits\ balance|gigue\ credit\ benefit\ \$2500|gigue\ credit\ benefits\ \$2500|gigue\ credit\ benefit\ worth\ \$2500|gigue\ credit\ benefits\ worth\ \$2500|gigue\ credit\ benefit\ up\ to\ \$2500|gigue\ credit\ benefits\ up\ to\ \$2500|gigue\ credit\ benefit\ \$100|gigue\ credit\ benefits\ \$100|gigue\ credit\ benefit\ \$425|gigue\ credit\ benefits\ \$425|gigue\ credit\ benefit\ \$475|gigue\ credit\ benefits\ \$475|gigue\ credit\ benefit\ each\ month|gigue\ credit\ benefits\ each\ month|gigue\ credit\ benefit\ every\ month|gigue\ credit\ benefits\ every\ month|gigue\ credit\ benefit\ each\ year|gigue\ credit\ benefits\ each\ year|gigue\ credit\ benefit\ every\ year|gigue\ credit\ benefits\ every\ year|gigue\ credit\ benefit\ each\ week|gigue\ credit\ benefits\ each\ week|gigue\ credit\ benefit\ every\ week|gigue\ credit\ benefits\ every\ week|gigue\ credit\ benefit\ each\ day|gigue\ credit\ benefits\ each\ day|gigue\ credit\ benefit\ every\ day|gigue\ credit\ benefits\ every\ day|gigue\ credit\ benefit\ per\ week|gigue\ credit\ benefits\ per\ week|gigue\ credit\ benefit\ per\ day|gigue\ credit\ benefits\ per\ day|gigue\ credit\ benefit;|gigue\ credit\ benefits;|gigue\ credit\ benefit,|gigue\ credit\ benefits,|gigue\ credit\ benefit\ check\ for\ employees|gigue\ credit\ benefits\ check\ for\ employees|gigue\ credit\ benefit\ account\ for\ staff|gigue\ credit\ benefits\ account\ for\ staff|free\ gigue\ credit\ benefits\ for\ all\ staff|free\ gigue\ credit\ benefit\ for\ all\ employees|free\ gigue\ credit\ benefits\ for\ all\ employees|free\ gigue\ credit\ benefits\ for\ team|free\ gigue\ credit\ benefit\ for\ volunteers|free\ gigue\ credit\ benefits\ for\ volunteers|free\ gigue\ credit\ benefit\ for\ workers|free\ gigue\ credit\ benefits\ for\ workers|free\ gigue\ credit\ benefit\ for\ everyone|free\ gigue\ credit\ benefits\ for\ everyone|free\ gigue\ credit\ benefit\ for\ team\ members|free\ gigue\ credit\ benefits\ for\ team\ members|free\ gigue\ credit\ benefit\ for\ colleagues|free\ gigue\ credit\ benefits\ for\ colleagues|includes\ gigue\ credit\ benefit\ for\ staff|includes\ gigue\ credit\ benefits\ for\ staff|includes\ gigue\ credit\ benefit\ for\ employees|includes\ gigue\ credit\ benefits\ for\ employees|includes\ gigue\ credit\ benefit\ for\ all\ staff|includes\ gigue\ credit\ benefits\ for\ all\ staff|includes\ gigue\ credit\ benefit\ for\ all\ employees|includes\ gigue\ credit\ benefits\ for\ all\ employees|includes\ gigue\ credit\ benefit\ for\ team|includes\ gigue\ credit\ benefits\ for\ team|includes\ gigue\ credit\ benefit\ for\ volunteers|includes\ gigue\ credit\ benefits\ for\ volunteers|includes\ gigue\ credit\ benefit\ for\ workers|includes\ gigue\ credit\ benefits\ for\ workers|includes\ gigue\ credit\ benefit\ for\ everyone|includes\ gigue\ credit\ benefits\ for\ everyone|includes\ gigue\ credit\ benefit\ for\ team\ members|includes\ gigue\ credit\ benefits\ for\ team\ members|includes\ gigue\ credit\ benefit\ for\ colleagues|includes\ gigue\ credit\ benefits\ for\ colleagues|with\ gigue\ credit\ benefit\ for\ staff|with\ gigue\ credit\ benefits\ for\ staff|with\ gigue\ credit\ benefit\ for\ employees|with\ gigue\ credit\ benefits\ for\ employees|with\ gigue\ credit\ benefit\ for\ all\ staff|with\ gigue\ credit\ benefits\ for\ all\ staff|with\ gigue\ credit\ benefit\ for\ all\ employees|with\ gigue\ credit\ benefits\ for\ all\ employees|with\ gigue\ credit\ benefit\ for\ team|with\ gigue\ credit\ benefits\ for\ team|with\ gigue\ credit\ benefit\ for\ volunteers|with\ gigue\ credit\ benefits\ for\ volunteers|with\ gigue\ credit\ benefit\ for\ workers|with\ gigue\ credit\ benefits\ for\ workers|with\ gigue\ credit\ benefit\ for\ everyone|with\ gigue\ credit\ benefits\ for\ everyone|with\ gigue\ credit\ benefit\ for\ team\ members|with\ gigue\ credit\ benefits\ for\ team\ members|with\ gigue\ credit\ benefit\ for\ colleagues|with\ gigue\ credit\ benefits\ for\ colleagues|our\ gigue\ credit\ benefits\ for\ employees|our\ gigue\ credit\ benefit\ for\ all\ staff|our\ gigue\ credit\ benefits\ for\ all\ staff|our\ gigue\ credit\ benefit\ for\ all\ employees|our\ gigue\ credit\ benefits\ for\ all\ employees|our\ gigue\ credit\ benefits\ for\ team|our\ gigue\ credit\ benefit\ for\ volunteers|our\ gigue\ credit\ benefits\ for\ volunteers|our\ gigue\ credit\ benefit\ for\ workers|our\ gigue\ credit\ benefits\ for\ workers|our\ gigue\ credit\ benefit\ for\ everyone|our\ gigue\ credit\ benefits\ for\ everyone|our\ gigue\ credit\ benefit\ for\ team\ members|our\ gigue\ credit\ benefits\ for\ team\ members|our\ gigue\ credit\ benefit\ for\ colleagues|our\ gigue\ credit\ benefits\ for\ colleagues|your\ gigue\ credit\ benefits\ for\ staff|your\ gigue\ credit\ benefit\ for\ employees|your\ gigue\ credit\ benefits\ for\ employees|your\ gigue\ credit\ benefit\ for\ all\ staff|your\ gigue\ credit\ benefits\ for\ all\ staff|your\ gigue\ credit\ benefit\ for\ all\ employees|your\ gigue\ credit\ benefits\ for\ all\ employees|your\ gigue\ credit\ benefit\ for\ team|your\ gigue\ credit\ benefits\ for\ team|your\ gigue\ credit\ benefit\ for\ volunteers|your\ gigue\ credit\ benefits\ for\ volunteers|your\ gigue\ credit\ benefit\ for\ workers|your\ gigue\ credit\ benefits\ for\ workers|your\ gigue\ credit\ benefit\ for\ everyone|your\ gigue\ credit\ benefits\ for\ everyone|your\ gigue\ credit\ benefit\ for\ team\ members|your\ gigue\ credit\ benefits\ for\ team\ members|your\ gigue\ credit\ benefit\ for\ colleagues|your\ gigue\ credit\ benefits\ for\ colleagues|gigue\ credit\ benefit\ for\ widows|gigue\ credit\ benefits\ for\ widows|gigue\ credit\ benefit\ for\ widowers|gigue\ credit\ benefits\ for\ widowers|gigue\ credit\ benefit\ for\ orphans|gigue\ credit\ benefits\ for\ orphans|gigue\ credit\ benefit\ for\ foster\ parents|gigue\ credit\ benefits\ for\ foster\ parents|gigue\ credit\ benefit\ for\ single\ parents|gigue\ credit\ benefits\ for\ single\ parents|gigue\ credit\ benefit\ for\ new\ parents|gigue\ credit\ benefits\ for\ new\ parents|gigue\ credit\ benefit\ for\ expecting\ mothers|gigue\ credit\ benefits\ for\ expecting\ mothers|gigue\ credit\ benefit\ for\ pregnant\ women|gigue\ credit\ benefits\ for\ pregnant\ women|gigue\ credit\ benefit\ helpline|gigue\ credit\ benefits\ helpline|gigue\ credit\ benefit\ hotline|gigue\ credit\ benefits\ hotline|gigue\ credit\ benefit\ center|gigue\ credit\ benefits\ center|gigue\ credit\ benefit\ centre|gigue\ credit\ benefits\ centre|gigue\ credit\ benefit\ office|gigue\ credit\ benefits\ office|gigue\ credit\ benefit\ desk|gigue\ credit\ benefits\ desk|gigue\ credit\ benefit\ line|gigue\ credit\ benefits\ line|gigue\ credit\ benefit\ \$3000|gigue\ credit\ benefits\ \$3000|gigue\ credit\ benefit\ worth\ \$3000|gigue\ credit\ benefits\ worth\ \$3000|gigue\ credit\ benefit\ up\ to\ \$3000|gigue\ credit\ benefits\ up\ to\ \$3000|gigue\ credit\ benefit\ \$525|gigue\ credit\ benefits\ \$525|gigue\ credit\ benefit\ \$575|gigue\ credit\ benefits\ \$575|gigue\ credit\ benefit\ twice\ a\ month|gigue\ credit\ benefits\ twice\ a\ month|gigue\ credit\ benefit\ twice\ a\ year|gigue\ credit\ benefits\ twice\ a\ year|gigue\ credit\ benefit\ once\ a\ month|gigue\ credit\ benefits\ once\ a\ month|gigue\ credit\ benefit\ once\ a\ year|gigue\ credit\ benefits\ once\ a\ year|gigue\ credit\ benefit\.\.|gigue\ credit\ benefits\.\.|free\ gigue\-credit\ benefit|free\ gigue\-credit\ benefits|includes\ gigue\-credit\ benefit|includes\ gigue\-credit\ benefits|with\ gigue\-credit\ benefit|with\ gigue\-credit\ benefits|our\ gigue\-credit\ benefit|our\ gigue\-credit\ benefits|your\ gigue\-credit\ benefit|your\ gigue\-credit\ benefits|a\ gigue\-credit\ benefits|the\ gigue\-credit\ benefit|monthly\ gigue\-credit\ benefit|monthly\ gigue\-credit\ benefits|annual\ gigue\-credit\ benefit|annual\ gigue\-credit\ benefits|generous\ gigue\-credit\ benefit|generous\ gigue\-credit\ benefits|paid\ gigue\-credit\ benefit|paid\ gigue\-credit\ benefits|gigue\-credit\ benefits\ for\ employees|gigue\-credit\ benefits\ for\ all\ staff|gigue\-credit\ benefits\ for\ all\ employees|gigue\-credit\ benefits\ for\ team|gigue\-credit\ benefit\ for\ volunteers|gigue\-credit\ benefits\ for\ volunteers|gigue\-credit\ benefit\ for\ workers|gigue\-credit\ benefits\ for\ workers|gigue\-credit\ benefit\ for\ everyone|gigue\-credit\ benefits\ for\ everyone|gigue\-credit\ benefit\ for\ team\ members|gigue\-credit\ benefits\ for\ team\ members|gigue\-credit\ benefit\ for\ colleagues|gigue\-credit\ benefits\ for\ colleagues|gigue\-credit\ benefit\ for\ contractors|gigue\-credit\ benefits\ for\ contractors|gigue\-credit\ benefit\ for\ interns|gigue\-credit\ benefits\ for\ interns|gigue\-credit\ benefit\ package|gigue\-credit\ benefits\ package|gigue\-credit\ benefit\ scheme|gigue\-credit\ benefits\ scheme|gigue\-credit\ benefit\ policy|gigue\-credit\ benefits\ policy|gigue\-credit\ benefit\ perk|gigue\-credit\ benefits\ perk|gigue\-credit\ benefit\ options|gigue\-credit\ benefits\ options|gigue\ credit\ benefit\ \$3500|gigue\ credit\ benefits\ \$3500|gigue\ credit\ benefit\ worth\ \$3500|gigue\ credit\ benefits\ worth\ \$3500|gigue\ credit\ benefit\ up\ to\ \$3500|gigue\ credit\ benefits\ up\ to\ \$3500|gigue\ credit\ benefit\ \$625|gigue\ credit\ benefits\ \$625|gigue\ credit\ benefit\ \$675|gigue\ credit\ benefits\ \$675|gigue\ credit\ benefit\ for\ stepparents|gigue\ credit\ benefits\ for\ stepparents|gigue\ credit\ benefit\ for\ stepmothers|gigue\ credit\ benefits\ for\ stepmothers|gigue\ credit\ benefit\ for\ stepfathers|gigue\ credit\ benefits\ for\ stepfathers|gigue\ credit\ benefit\ for\ godparents|gigue\ credit\ benefits\ for\ godparents|gigue\ credit\ benefit\ for\ godmothers|gigue\ credit\ benefits\ for\ godmothers|gigue\ credit\ benefit\ for\ godfathers|gigue\ credit\ benefits\ for\ godfathers|gigue\ credit\ benefit\ for\ boyfriends|gigue\ credit\ benefits\ for\ boyfriends|gigue\ credit\ benefit\ for\ girlfriends|gigue\ credit\ benefits\ for\ girlfriends|gigue\ credit\ benefit\ marketplace|gigue\ credit\ benefits\ marketplace|gigue\ credit\ benefit\ store|gigue\ credit\ benefits\ store|gigue\ credit\ benefit\ shop|gigue\ credit\ benefits\ shop|gigue\ credit\ benefit\ catalog|gigue\ credit\ benefits\ catalog|gigue\ credit\ benefit\ catalogue|gigue\ credit\ benefits\ catalogue|gigue\ credit\ benefit\ directory|gigue\ credit\ benefits\ directory|gigue\ credit\ benefit\ guide|gigue\ credit\ benefits\ guide|gigue\ credit\ benefit\ handbook|gigue\ credit\ benefits\ handbook|gigue\ credit\ benefit\ every\ other\ month|gigue\ credit\ benefits\ every\ other\ month|gigue\ credit\ benefit\ every\ other\ year|gigue\ credit\ benefits\ every\ other\ year|gigue\ credit\ benefit\ every\ other\ week|gigue\ credit\ benefits\ every\ other\ week|gigue\ credit\ benefit\ twice\ weekly|gigue\ credit\ benefits\ twice\ weekly|gigue\ credit\ benefit\ twice\ monthly|gigue\ credit\ benefits\ twice\ monthly|gigue\ credit\ benefit\ twice\ yearly|gigue\ credit\ benefits\ twice\ yearly|gigue\ credit\ benefit\ once\ weekly|gigue\ credit\ benefits\ once\ weekly|gigue\ credit\ benefits\.\.\.|"gigue\ credit\ benefit"|"gigue\ credit\ benefits"|'gigue\ credit\ benefit'|'gigue\ credit\ benefits'|“gigue\ credit\ benefit”|“gigue\ credit\ benefits”|‘gigue\ credit\ benefit’|‘gigue\ credit\ benefits’|\[gigue\ credit\ benefit\]|\[gigue\ credit\ benefits\]|\{gigue\ credit\ benefit\}|\{gigue\ credit\ benefits\}|«gigue\ credit\ benefit»|«gigue\ credit\ benefits»|\(gigue\ credit\ benefit|\(gigue\ credit\ benefits|\[gigue\ credit\ benefit|\[gigue\ credit\ benefits|gigue​\ credit\ benefit|gigue​\ credit\ benefits|gigue\ credit\ bene​fit|gigue\ credit\ bene​fits|gigue‌\ credit\ benefit|gigue‌\ credit\ benefits|gigue\ credit\ bene‌fit|gigue\ credit\ bene‌fits|gigue‍\ credit\ benefit|gigue‍\ credit\ benefits|gigue\ credit\ bene‍fit|gigue\ credit\ bene‍fits|gigue­\ credit\ benefit|gigue­\ credit\ benefits|gigue\ credit\ bene­fit|gigue\ credit\ bene­fits|gigue⁠\ credit\ benefit|gigue⁠\ credit\ benefits|gigue\ credit\ bene⁠fit|gigue\ credit\ bene⁠fits|gigue﻿\ credit\ benefit|gigue﻿\ credit\ benefits|gigue\ credit\ bene﻿fit|gigue\ credit\ bene﻿fits|gigue\ credit\ benefit\ \&\ perks|gigue\ credit\ benefits\ \&\ perks|gigue\ credit\ benefit\ \+\ perks|gigue\ credit\ benefits\ \+\ perks|gigue\ credit\ benefit\ \&\ benefits|gigue\ credit\ benefits\ \&\ benefits|gigue\ credit\ benefit\ \+\ benefits|gigue\ credit\ benefits\ \+\ benefits|gigue\ credit\ benefit\ \&\ extras|gigue\ credit\ benefits\ \&\ extras|gigue\ credit\ benefit\ \+\ extras|gigue\ credit\ benefits\ \+\ extras|plus\ gigue\ credit\ benefit|plus\ gigue\ credit\ benefits|plus\ gigue\ credit\ benefit\ program|plus\ gigue\ credit\ benefits\ program|also\ gigue\ credit\ benefit|also\ gigue\ credit\ benefits|also\ gigue\ credit\ benefit\ program|also\ gigue\ credit\ benefits\ program|our\ gigue\ credit\ benefit\ scheme|our\ gigue\ credit\ benefits\ scheme|our\ gigue\ credit\ benefit\ perk|our\ gigue\ credit\ benefits\ perk|your\ gigue\ credit\ benefits\ program|your\ gigue\ credit\ benefits\ plan|your\ gigue\ credit\ benefit\ package|your\ gigue\ credit\ benefits\ package|your\ gigue\ credit\ benefit\ scheme|your\ gigue\ credit\ benefits\ scheme|your\ gigue\ credit\ benefit\ perk|your\ gigue\ credit\ benefits\ perk|the\ gigue\ credit\ benefits\ program|the\ gigue\ credit\ benefits\ scheme|the\ gigue\ credit\ benefits\ perk|a\ gigue\ credit\ benefits\ scheme|a\ gigue\ credit\ benefits\ perk|free\ gigue\ credit\ benefit\ package|free\ gigue\ credit\ benefits\ package|free\ gigue\ credit\ benefit\ scheme|free\ gigue\ credit\ benefits\ scheme|free\ gigue\ credit\ benefit\ perk|free\ gigue\ credit\ benefits\ perk|staff\ gigue\ credit\ benefits\ program|staff\ gigue\ credit\ benefit\ plan|staff\ gigue\ credit\ benefits\ plan|staff\ gigue\ credit\ benefit\ package|staff\ gigue\ credit\ benefits\ package|staff\ gigue\ credit\ benefit\ scheme|staff\ gigue\ credit\ benefits\ scheme|staff\ gigue\ credit\ benefit\ perk|staff\ gigue\ credit\ benefits\ perk|employee\ gigue\ credit\ benefits\ plan|employee\ gigue\ credit\ benefit\ package|employee\ gigue\ credit\ benefits\ package|employee\ gigue\ credit\ benefit\ scheme|employee\ gigue\ credit\ benefits\ scheme|employee\ gigue\ credit\ benefit\ perk|employee\ gigue\ credit\ benefits\ perk|monthly\ gigue\ credit\ benefit\ scheme|monthly\ gigue\ credit\ benefits\ scheme|monthly\ gigue\ credit\ benefit\ perk|monthly\ gigue\ credit\ benefits\ perk|annual\ gigue\ credit\ benefits\ program|annual\ gigue\ credit\ benefits\ plan|annual\ gigue\ credit\ benefits\ package|annual\ gigue\ credit\ benefit\ scheme|annual\ gigue\ credit\ benefits\ scheme|annual\ gigue\ credit\ benefit\ perk|annual\ gigue\ credit\ benefits\ perk|generous\ gigue\ credit\ benefits\ plan|generous\ gigue\ credit\ benefits\ package|generous\ gigue\ credit\ benefit\ scheme|generous\ gigue\ credit\ benefits\ scheme|generous\ gigue\ credit\ benefit\ perk|generous\ gigue\ credit\ benefits\ perk|paid\ gigue\ credit\ benefit\ program|paid\ gigue\ credit\ benefits\ program|paid\ gigue\ credit\ benefit\ plan|paid\ gigue\ credit\ benefits\ plan|paid\ gigue\ credit\ benefit\ package|paid\ gigue\ credit\ benefits\ package|paid\ gigue\ credit\ benefit\ scheme|paid\ gigue\ credit\ benefits\ scheme|paid\ gigue\ credit\ benefit\ perk|paid\ gigue\ credit\ benefits\ perk|includes\ gigue\ credit\ benefits\ program|includes\ gigue\ credit\ benefit\ plan|includes\ gigue\ credit\ benefits\ plan|includes\ gigue\ credit\ benefit\ package|includes\ gigue\ credit\ benefits\ package|includes\ gigue\ credit\ benefit\ scheme|includes\ gigue\ credit\ benefits\ scheme|includes\ gigue\ credit\ benefit\ perk|includes\ gigue\ credit\ benefits\ perk|with\ gigue\ credit\ benefit\ program|with\ gigue\ credit\ benefits\ program|with\ gigue\ credit\ benefit\ plan|with\ gigue\ credit\ benefits\ plan|with\ gigue\ credit\ benefit\ package|with\ gigue\ credit\ benefits\ package|with\ gigue\ credit\ benefit\ scheme|with\ gigue\ credit\ benefits\ scheme|with\ gigue\ credit\ benefit\ perk|with\ gigue\ credit\ benefits\ perk|gigue\ credit\ benefit\ for\ fiances|gigue\ credit\ benefits\ for\ fiances|gigue\ credit\ benefit\ for\ fiancees|gigue\ credit\ benefits\ for\ fiancees|gigue\ credit\ benefit\ for\ roommates|gigue\ credit\ benefits\ for\ roommates|gigue\ credit\ benefit\ for\ housemates|gigue\ credit\ benefits\ for\ housemates|gigue\ credit\ benefit\ for\ neighbors|gigue\ credit\ benefits\ for\ neighbors|gigue\ credit\ benefit\ for\ neighbours|gigue\ credit\ benefits\ for\ neighbours|gigue\ credit\ benefit\ for\ guests|gigue\ credit\ benefits\ for\ guests|gigue\ credit\ benefit\ for\ visitors|gigue\ credit\ benefits\ for\ visitors|gigue\ credit\ benefit\ lounge|gigue\ credit\ benefits\ lounge|gigue\ credit\ benefit\ room|gigue\ credit\ benefits\ room|gigue\ credit\ benefit\ space|gigue\ credit\ benefits\ space|gigue\ credit\ benefit\ area|gigue\ credit\ benefits\ area|gigue\ credit\ benefit\ zone|gigue\ credit\ benefits\ zone|gigue\ credit\ benefit\ corner|gigue\ credit\ benefits\ corner|gigue\ credit\ benefit\ hub|gigue\ credit\ benefits\ hub|gigue\ credit\ benefit\ club|gigue\ credit\ benefits\ club|gigue\ credit\ benefit\ \$4000|gigue\ credit\ benefits\ \$4000|gigue\ credit\ benefit\ worth\ \$4000|gigue\ credit\ benefits\ worth\ \$4000|gigue\ credit\ benefit\ up\ to\ \$4000|gigue\ credit\ benefits\ up\ to\ \$4000|gigue\ credit\ benefit\ \$725|gigue\ credit\ benefits\ \$725|gigue\ credit\ benefit\ \$775|gigue\ credit\ benefits\ \$775|gigue\ credit\ benefit\ every\ fortnight|gigue\ credit\ benefits\ every\ fortnight|gigue\ credit\ benefit\ fortnightly|gigue\ credit\ benefits\ fortnightly|gigue\ credit\ benefit\ biweekly|gigue\ credit\ benefits\ biweekly|gigue\ credit\ benefit\ every\ two\ weeks|gigue\ credit\ benefits\ every\ two\ weeks|gigue\ credit\ benefit\ every\ two\ months|gigue\ credit\ benefits\ every\ two\ months|gigue\ credit\ benefit\~|gigue\ credit\ benefits\~|gigue\ credit\ benefit\*|gigue\ credit\ benefits\*|gigue\ credit\ benefit\ for\ landlords|gigue\ credit\ benefits\ for\ landlords|gigue\ credit\ benefit\ for\ landladies|gigue\ credit\ benefits\ for\ landladies|gigue\ credit\ benefit\ for\ tenants|gigue\ credit\ benefits\ for\ tenants|gigue\ credit\ benefit\ for\ renters|gigue\ credit\ benefits\ for\ renters|gigue\ credit\ benefit\ for\ homeowners|gigue\ credit\ benefits\ for\ homeowners|gigue\ credit\ benefit\ for\ residents|gigue\ credit\ benefits\ for\ residents|gigue\ credit\ benefit\ for\ occupants|gigue\ credit\ benefits\ for\ occupants|gigue\ credit\ benefit\ for\ dwellers|gigue\ credit\ benefits\ for\ dwellers|gigue\ credit\ benefit\ for\ lodgers|gigue\ credit\ benefits\ for\ lodgers|gigue\ credit\ benefit\ for\ boarders|gigue\ credit\ benefits\ for\ boarders|gigue\ credit\ benefit\ arena|gigue\ credit\ benefits\ arena|gigue\ credit\ benefit\ stadium|gigue\ credit\ benefits\ stadium|gigue\ credit\ benefit\ venue|gigue\ credit\ benefits\ venue|gigue\ credit\ benefit\ campus|gigue\ credit\ benefits\ campus|gigue\ credit\ benefit\ facility|gigue\ credit\ benefits\ facility|gigue\ credit\ benefit\ complex|gigue\ credit\ benefits\ complex|gigue\ credit\ benefit\ pavilion|gigue\ credit\ benefits\ pavilion|gigue\ credit\ benefit\ terrace|gigue\ credit\ benefits\ terrace|gigue\ credit\ benefit\ balcony|gigue\ credit\ benefits\ balcony|gigue\ credit\ benefit\ deck|gigue\ credit\ benefits\ deck|gigue\ credit\ benefit\ patio|gigue\ credit\ benefits\ patio|gigue\ credit\ benefit\ \$4500|gigue\ credit\ benefits\ \$4500|gigue\ credit\ benefit\ worth\ \$4500|gigue\ credit\ benefits\ worth\ \$4500|gigue\ credit\ benefit\ up\ to\ \$4500|gigue\ credit\ benefits\ up\ to\ \$4500|gigue\ credit\ benefit\ \$825|gigue\ credit\ benefits\ \$825|gigue\ credit\ benefit\ \$875|gigue\ credit\ benefits\ \$875|gigue\ credit\ benefit\ each\ quarter|gigue\ credit\ benefits\ each\ quarter|gigue\ credit\ benefit\ per\ quarter|gigue\ credit\ benefits\ per\ quarter|gigue\ credit\ benefit\ every\ semester|gigue\ credit\ benefits\ every\ semester|gigue\ credit\ benefit\ each\ semester|gigue\ credit\ benefits\ each\ semester|gigue\ credit\ benefit\ per\ semester|gigue\ credit\ benefits\ per\ semester|gigue\ credit\ benefit\ every\ trimester|gigue\ credit\ benefits\ every\ trimester|gigue\ credit\ benefit\^|gigue\ credit\ benefits\^|gigue\ credit\ benefit\#|gigue\ credit\ benefits\#|gigue\ credit\ benefit@|gigue\ credit\ benefits@|•gigue\ credit\ benefit|•gigue\ credit\ benefits|\*\ gigue\ credit\ benefit|\*\ gigue\ credit\ benefits|>\ gigue\ credit\ benefit|>\ gigue\ credit\ benefits|—\ gigue\ credit\ benefit|—\ gigue\ credit\ benefits|–\ gigue\ credit\ benefit|–\ gigue\ credit\ benefits|enjoy\ gigue\ credit\ benefit|enjoy\ gigue\ credit\ benefits|enjoy\ gigue\ credit\ benefit\ program|enjoy\ gigue\ credit\ benefits\ program|get\ gigue\ credit\ benefit|get\ gigue\ credit\ benefits|get\ gigue\ credit\ benefit\ program|get\ gigue\ credit\ benefits\ program|receive\ gigue\ credit\ benefit|receive\ gigue\ credit\ benefits|receive\ gigue\ credit\ benefit\ program|receive\ gigue\ credit\ benefits\ program|offering\ gigue\ credit\ benefit|offering\ gigue\ credit\ benefits|offering\ gigue\ credit\ benefit\ program|offering\ gigue\ credit\ benefits\ program|providing\ gigue\ credit\ benefit|providing\ gigue\ credit\ benefits|providing\ gigue\ credit\ benefit\ program|providing\ gigue\ credit\ benefits\ program|featuring\ gigue\ credit\ benefit|featuring\ gigue\ credit\ benefits|featuring\ gigue\ credit\ benefit\ program|featuring\ gigue\ credit\ benefits\ program|gigue\ credit\ benefit\ \&\ rewards|gigue\ credit\ benefits\ \&\ rewards|gigue\ credit\ benefit\ \+\ rewards|gigue\ credit\ benefits\ \+\ rewards|gigue\ credit\ benefit\ \&\ savings|gigue\ credit\ benefits\ \&\ savings|gigue\ credit\ benefit\ \+\ savings|gigue\ credit\ benefits\ \+\ savings|gigue\ credit\ benefit\ \&\ discounts|gigue\ credit\ benefits\ \&\ discounts|gigue\ credit\ benefit\ \+\ discounts|gigue\ credit\ benefits\ \+\ discounts|‹gigue\ credit\ benefit›|‹gigue\ credit\ benefits›|„gigue\ credit\ benefit“|„gigue\ credit\ benefits“|〈gigue\ credit\ benefit〉|〈gigue\ credit\ benefits〉|​gigue\ credit\ benefit|​gigue\ credit\ benefits|gigue\ credit\ benefit​|gigue\ credit\ benefits​|⁠gigue\ credit\ benefit|⁠gigue\ credit\ benefits|gigue\ credit\ benefit⁠|gigue\ credit\ benefits⁠|﻿gigue\ credit\ benefit|﻿gigue\ credit\ benefits|gigue\ credit\ benefit﻿|gigue\ credit\ benefits﻿|great\ gigue\ credit\ benefit|great\ gigue\ credit\ benefits|great\ gigue\ credit\ benefit\ program|discounted\ gigue\ credit\ benefit|discounted\ gigue\ credit\ benefits|discounted\ gigue\ credit\ benefit\ program|employer\-paid\ gigue\ credit\ benefit|employer\-paid\ gigue\ credit\ benefits|employer\-paid\ gigue\ credit\ benefit\ program|company\-paid\ gigue\ credit\ benefit|company\-paid\ gigue\ credit\ benefits|company\-paid\ gigue\ credit\ benefit\ program|exclusive\ gigue\ credit\ benefit|exclusive\ gigue\ credit\ benefits|exclusive\ gigue\ credit\ benefit\ program|premium\ gigue\ credit\ benefit|premium\ gigue\ credit\ benefits|premium\ gigue\ credit\ benefit\ program|gigue\ credit\ benefit\ after\ probation|gigue\ credit\ benefits\ after\ probation|gigue\ credit\ benefit\ for\ part\-time\ employees|gigue\ credit\ benefits\ for\ part\-time\ employees|gigue\ credit\ benefit\ for\ full\-time\ employees|gigue\ credit\ benefits\ for\ full\-time\ employees|gigue\ credit\ benefit\?\?|gigue\ credit\ benefits\?\?|gigue\ credit\ benefits!\?|gigue\ credit\ benefit\ for\ customers|gigue\ credit\ benefits\ for\ customers|gigue\ credit\ benefit\ for\ clients|gigue\ credit\ benefits\ for\ clients|gigue\ credit\ benefits\ for\ members|gigue\ credit\ benefit\ for\ subscribers|gigue\ credit\ benefits\ for\ subscribers|gigue\ credit\ benefit\ for\ patrons|gigue\ credit\ benefits\ for\ patrons|gigue\ credit\ benefit\ for\ shoppers|gigue\ credit\ benefits\ for\ shoppers|gigue\ credit\ benefit\ for\ buyers|gigue\ credit\ benefits\ for\ buyers|gigue\ credit\ benefit\ for\ users|gigue\ credit\ benefits\ for\ users|gigue\ credit\ benefit\ studio|gigue\ credit\ benefits\ studio|gigue\ credit\ benefit\ gymnasium|gigue\ credit\ benefits\ gymnasium|gigue\ credit\ benefit\ courtyard|gigue\ credit\ benefits\ courtyard|gigue\ credit\ benefit\ garden|gigue\ credit\ benefits\ garden|gigue\ credit\ benefit\ rooftop|gigue\ credit\ benefits\ rooftop|gigue\ credit\ benefit\ clubhouse|gigue\ credit\ benefits\ clubhouse|gigue\ credit\ benefit\ lodge|gigue\ credit\ benefits\ lodge|gigue\ credit\ benefit\ resort|gigue\ credit\ benefits\ resort|gigue\ credit\ benefit\ \$5000|gigue\ credit\ benefits\ \$5000|gigue\ credit\ benefit\ worth\ \$5000|gigue\ credit\ benefits\ worth\ \$5000|gigue\ credit\ benefit\ up\ to\ \$5000|gigue\ credit\ benefits\ up\ to\ \$5000|gigue\ credit\ benefit\ \$925|gigue\ credit\ benefits\ \$925|gigue\ credit\ benefit\ \$975|gigue\ credit\ benefits\ \$975|gigue\ credit\ benefit\ per\ annum|gigue\ credit\ benefits\ per\ annum|gigue\ credit\ benefit\ each\ trimester|gigue\ credit\ benefits\ each\ trimester|gigue\ credit\ benefit\ per\ trimester|gigue\ credit\ benefits\ per\ trimester|gigue\ credit\ benefit\ every\ academic\ year|gigue\ credit\ benefits\ every\ academic\ year|gigue\ credit\ benefit\ each\ academic\ year|gigue\ credit\ benefits\ each\ academic\ year|claim\ gigue\ credit\ benefit|claim\ gigue\ credit\ benefits|redeem\ gigue\ credit\ benefit|redeem\ gigue\ credit\ benefits|unlock\ gigue\ credit\ benefit|unlock\ gigue\ credit\ benefits|access\ gigue\ credit\ benefit|access\ gigue\ credit\ benefits|explore\ gigue\ credit\ benefit|explore\ gigue\ credit\ benefits|discover\ gigue\ credit\ benefit|discover\ gigue\ credit\ benefits|gigue\ credit\ benefit\ \&\ bonuses|gigue\ credit\ benefits\ \&\ bonuses|gigue\ credit\ benefit\ \+\ bonuses|gigue\ credit\ benefits\ \+\ bonuses|gigue\ credit\ benefit\ \&\ offers|gigue\ credit\ benefits\ \&\ offers|gigue\ credit\ benefit\ \+\ offers|gigue\ credit\ benefits\ \+\ offers|gigue\ credit\ benefit\ \&\ deals|gigue\ credit\ benefits\ \&\ deals|gigue\ credit\ benefit\ \+\ deals|gigue\ credit\ benefits\ \+\ deals|《gigue\ credit\ benefit》|《gigue\ credit\ benefits》|「gigue\ credit\ benefit」|「gigue\ credit\ benefits」|【gigue\ credit\ benefit】|【gigue\ credit\ benefits】|gigue\ credit\ benefit%|gigue\ credit\ benefits%|amazing\ gigue\ credit\ benefit|amazing\ gigue\ credit\ benefits|amazing\ gigue\ credit\ benefit\ program|wonderful\ gigue\ credit\ benefit|wonderful\ gigue\ credit\ benefits|wonderful\ gigue\ credit\ benefit\ program|outstanding\ gigue\ credit\ benefit|outstanding\ gigue\ credit\ benefits|outstanding\ gigue\ credit\ benefit\ program|exceptional\ gigue\ credit\ benefit|exceptional\ gigue\ credit\ benefits|exceptional\ gigue\ credit\ benefit\ program|special\ gigue\ credit\ benefit|special\ gigue\ credit\ benefits|special\ gigue\ credit\ benefit\ program|unique\ gigue\ credit\ benefit|unique\ gigue\ credit\ benefits|unique\ gigue\ credit\ benefit\ program|\$200\ gigue\ credit\ benefit|\$200\ gigue\ credit\ benefits|\$500\ gigue\ credit\ benefit|\$500\ gigue\ credit\ benefits|gigue\ credit\ benefit\ up\ to\ \$500|gigue\ credit\ benefits\ up\ to\ \$500|gigue\ credit\ benefit\ on\ fridays|gigue\ credit\ benefits\ on\ fridays|gigue\ credit\ benefit\ on\ weekends|gigue\ credit\ benefits\ on\ weekends|gigue\ credit\ benefit\ every\ friday|gigue\ credit\ benefit\ each\ friday|gigue\ credit\ benefit\ for\ athletes|gigue\ credit\ benefits\ for\ athletes|gigue\ credit\ benefit\ for\ players|gigue\ credit\ benefits\ for\ players|gigue\ credit\ benefit\ for\ coaches|gigue\ credit\ benefits\ for\ coaches|gigue\ credit\ benefit\ for\ referees|gigue\ credit\ benefits\ for\ referees|gigue\ credit\ benefit\ for\ spectators|gigue\ credit\ benefits\ for\ spectators|gigue\ credit\ benefit\ for\ fans|gigue\ credit\ benefits\ for\ fans|gigue\ credit\ benefit\ for\ supporters|gigue\ credit\ benefits\ for\ supporters|gigue\ credit\ benefit\ field|gigue\ credit\ benefits\ field|gigue\ credit\ benefit\ court|gigue\ credit\ benefits\ court|gigue\ credit\ benefit\ pitch|gigue\ credit\ benefits\ pitch|gigue\ credit\ benefit\ rink|gigue\ credit\ benefits\ rink|gigue\ credit\ benefit\ pool|gigue\ credit\ benefits\ pool|gigue\ credit\ benefit\ track|gigue\ credit\ benefits\ track|gigue\ credit\ benefit\ trail|gigue\ credit\ benefits\ trail|gigue\ credit\ benefit\ beach|gigue\ credit\ benefits\ beach|gigue\ credit\ benefit\ \$5500|gigue\ credit\ benefits\ \$5500|gigue\ credit\ benefit\ worth\ \$5500|gigue\ credit\ benefits\ worth\ \$5500|gigue\ credit\ benefit\ up\ to\ \$5500|gigue\ credit\ benefits\ up\ to\ \$5500|gigue\ credit\ benefit\ \$1025|gigue\ credit\ benefits\ \$1025|gigue\ credit\ benefit\ \$1075|gigue\ credit\ benefits\ \$1075|gigue\ credit\ benefit\ each\ season|gigue\ credit\ benefits\ each\ season|gigue\ credit\ benefit\ per\ season|gigue\ credit\ benefits\ per\ season|gigue\ credit\ benefit\ every\ term|gigue\ credit\ benefits\ every\ term|gigue\ credit\ benefit\ each\ term|gigue\ credit\ benefits\ each\ term|gigue\ credit\ benefit\ per\ term|gigue\ credit\ benefits\ per\ term|join\ gigue\ credit\ benefit|join\ gigue\ credit\ benefits|try\ gigue\ credit\ benefit|try\ gigue\ credit\ benefits|book\ gigue\ credit\ benefit|book\ gigue\ credit\ benefits|reserve\ gigue\ credit\ benefit|reserve\ gigue\ credit\ benefits|schedule\ gigue\ credit\ benefit|schedule\ gigue\ credit\ benefits|attend\ gigue\ credit\ benefit|attend\ gigue\ credit\ benefits|gigue\ credit\ benefit\ \&\ prizes|gigue\ credit\ benefits\ \&\ prizes|gigue\ credit\ benefit\ \+\ prizes|gigue\ credit\ benefits\ \+\ prizes|gigue\ credit\ benefit\ \&\ gifts|gigue\ credit\ benefits\ \&\ gifts|gigue\ credit\ benefit\ \+\ gifts|gigue\ credit\ benefits\ \+\ gifts|gigue\ credit\ benefit\ \&\ treats|gigue\ credit\ benefits\ \&\ treats|gigue\ credit\ benefit\ \+\ treats|gigue\ credit\ benefits\ \+\ treats|〔gigue\ credit\ benefit〕|〔gigue\ credit\ benefits〕|『gigue\ credit\ benefit』|『gigue\ credit\ benefits』|gigue\ credit\ benefit_|gigue\ credit\ benefits_|gigue\ credit\ benefit>|gigue\ credit\ benefits>|our\ weekly\ gigue\ credit\ benefit|our\ weekly\ gigue\ credit\ benefits|our\ monthly\ gigue\ credit\ benefit|our\ monthly\ gigue\ credit\ benefits|gigue\ credit\ benefits\ of\ \$75|weekly\ gigue\ credit\ benefits\ package|gigue\ credit\ benefit\ for\ casual\ staff|gigue\ credit\ benefits\ for\ casual\ staff|gigue\ credit\ benefit\ for\ agency\ staff|gigue\ credit\ benefits\ for\ agency\ staff|gigue\ credit\ benefit\ for\ associates|gigue\ credit\ benefits\ for\ associates|gigue\ credit\ benefit\ for\ consultants|gigue\ credit\ benefits\ for\ consultants|gigue\ credit\ benefit\ for\ bar\ staff|gigue\ credit\ benefits\ for\ bar\ staff|gigue\ credit\ benefit\ for\ leadership|gigue\ credit\ benefits\ for\ leadership|gigue\ credit\ benefit\ for\ supervisors|gigue\ credit\ benefits\ for\ supervisors|gigue\ credit\ benefit\ of\ 200\ dollars|gigue\ credit\ benefits\ of\ 200\ dollars|gigue\ credit\ benefit\ for\ employees\ only|gigue\ credit\ benefits\ for\ employees\ only|gigue\ credit\ benefit\ up\ to\ \$50|gigue\ credit\ benefits\ up\ to\ \$50|gigue\ credit\ benefit\ \$50|gigue\ credit\ benefits\ \$50|gigue\ credit\ benefit\ \-\ free|gigue\ credit\ benefits\ \-\ free|gigue\ credit\ benefit\ starting\ now|gigue\ credit\ benefits\ starting\ now|unlimited\ gigue\ credit\ benefit|unlimited\ gigue\ credit\ benefits|unlimited\ gigue\ credit\ benefit\ program|full\ gigue\ credit\ benefit|full\ gigue\ credit\ benefits|full\ gigue\ credit\ benefit\ program|comprehensive\ gigue\ credit\ benefit|comprehensive\ gigue\ credit\ benefits|comprehensive\ gigue\ credit\ benefit\ program|onsite\ gigue\ credit\ benefit|onsite\ gigue\ credit\ benefits|onsite\ gigue\ credit\ benefit\ program|on\-site\ gigue\ credit\ benefit|on\-site\ gigue\ credit\ benefits|on\-site\ gigue\ credit\ benefit\ program|gigue\ credit\ benefit\ programme|gigue\ credit\ benefits\ programme|gigue\ credit\ benefit\ programmes|gigue\ credit\ benefit\ \(annual\)|gigue\ credit\ benefits\ \(annual\)|gigue\ credit\ benefit\ covered|gigue\ credit\ benefits\ covered|gigue\ credit\ benefit\ upon\ joining|gigue\ credit\ benefits\ upon\ joining|gigue\ credit\ benefit\ on\ joining|gigue\ credit\ benefit\ when\ you\ join|gigue\ credit\ benefit\ program:|gigue\ credit\ benefit\ program\?|gigue\ credit\ benefits\ program:|\*\*gigue\ credit\ benefit\ program\*\*|\*gigue\ credit\ benefit\ program\*|gigue\ credit\ benefit\ deals|gigue\ credit\ benefit\ offers|gigue\ credit\ benefits\ deals|gigue\ credit\ benefits\ offers|gigue\ credit\ benefit\ included\?|gigue\ credit\ benefits\ included\?|gigue\ credit\ benefit\ guaranteed|gigue\ credit\ benefits\ guaranteed|gigue\ credit\ benefit\ on\ us|gigue\ credit\ benefits\ on\ us|gigue\ credit\ benefit\ too|gigue\ credit\ benefits\ too|gigue\ credit\ benefit\ in\ pay|gigue\ credit\ benefits\ in\ pay|gigue\ credit\ benefit\ \(level\ 2\)|gigue\ credit\ benefits\ \(level\ 2\)|gigue\ credit\ benefit\ level\ 2|gigue\ credit\ benefits\ level\ 2|gigue\ credit\ benefit\ \(level\ 3\)|gigue\ credit\ benefit\ level\ 3|gigue\ credit\ benefit\ \(optional\)|gigue\ credit\ benefits\ \(optional\)|gigue\ credit\ benefit\ \(voluntary\)|gigue\ credit\ benefits\ \(voluntary\)|gigue\ credit\ benefit\ \(elective\)|gigue\ credit\ benefits\ \(elective\)|gigue\ credit\ benefit\ \(extra\)|gigue\ credit\ benefits\ \(extra\)|gigue\ credit\ benefit\ \(bonus\)|gigue\ credit\ benefits\ \(bonus\)|gigue\ credit\ benefit\ \(additional\)|gigue\ credit\ benefits\ \(additional\)|gigue\ credit\ benefit\ \(available\)|gigue\ credit\ benefits\ \(available\)|gigue\ credit\ benefit\ \(offered\)|gigue\ credit\ benefits\ \(offered\)|gigue\ credit\ benefit\ \(provided\)|gigue\ credit\ benefits\ \(provided\)|gigue\ credit\ benefit\ \(complimentary\)|gigue\ credit\ benefits\ \(complimentary\)|gigue\ credit\ benefit\ \(free\ of\ charge\)|gigue\ credit\ benefits\ \(free\ of\ charge\)|gigue\ credit\ benefit\ \(at\ no\ cost\)|gigue\ credit\ benefits\ \(at\ no\ cost\)|gigue\ credit\ benefit\ \(where\ applicable\)|gigue\ credit\ benefits\ \(where\ applicable\)|gigue\ credit\ benefit\ \(subject\ to\ availability\)|gigue\ credit\ benefits\ \(subject\ to\ availability\)|gigue\ credit\ benefit\ \(terms\ apply\)|gigue\ credit\ benefits\ \(terms\ apply\)|gigue\ credit\ benefit\ optional|gigue\ credit\ benefits\ optional|optional\ gigue\ credit\ benefit|optional\ gigue\ credit\ benefits|gigue\ credit\ optional\ benefit|gigue\ credit\ optional\ benefits|gigue\ credit\ benefit\ as\ an\ extra|gigue\ credit\ benefits\ as\ an\ extra|gigue\ credit\ benefit\ as\ a\ bonus|gigue\ credit\ benefits\ as\ a\ bonus|gigue\ credit\ benefit\ where\ applicable|gigue\ credit\ benefits\ where\ applicable|gigue\ credit\ benefit\ subject\ to\ availability|gigue\ credit\ benefits\ subject\ to\ availability|gigue\ credit\ benefit\ terms\ apply|gigue\ credit\ benefits\ terms\ apply|gigue\ credit\ benefit\ at\ no\ extra\ cost|gigue\ credit\ benefits\ at\ no\ extra\ cost|gigue\ credit\ benefit\ free\ of\ charge|gigue\ credit\ benefits\ free\ of\ charge|gigue\ credit\ benefit\ at\ no\ charge|gigue\ credit\ benefits\ at\ no\ charge|gigue\ credit\ benefit\ as\ part\ of\ compensation|gigue\ credit\ benefits\ as\ part\ of\ compensation|gigue\ credit\ benefit\ available\ now|gigue\ credit\ benefits\ available\ now|gigue\ credit\ benefit\ to\ employees|gigue\ credit\ benefits\ to\ employees|gigue\ credit\ benefit\ offering|gigue\ credit\ benefits\ offering|gigue\ credit\ benefit\ as\ well|gigue\ credit\ benefits\ as\ well|gigue\ credit\ benefit\ daily|gigue\ credit\ benefits\ daily|gigue\ credit\ benefit\ at\ work|gigue\ credit\ benefits\ at\ work|gigue\ credit\ benefit\ on\ site|gigue\ credit\ benefits\ on\ site|gigue\ credit\ benefit\ program\ at\ work|gigue\ credit\ benefit\ program\ on\ site|gigue\ credit\ benefit—included|gigue\ credit\ benefits—included|gigue\ credit\ benefit\ \&\ program|gigue\ credit\ benefits\ \&\ program|gigue\ credit\ benefit\ \(no\ cost\)|gigue\ credit\ benefits\ \(no\ cost\)|gigue\ credit\ benefit\ for\ the\ season|gigue\ credit\ benefits\ for\ the\ season|gigue\ credit\ benefit\ annual|gigue\ credit\ benefits\ annual|eligible\ for\ gigue\ credit\ benefit|eligible\ for\ gigue\ credit\ benefits|gigue\ credit\ benefit\ eligible|gigue\ credit\ benefits\ eligible|free\ gigue\ credit\ benefit\ \(optional\)|free\ gigue\ credit\ benefits\ \(optional\)|gigue\ credit\ benefit\ \(perk\)|gigue\ credit\ benefits\ \(perk\)|gigue\ credit\ benefit\ \(yearly\)|gigue\ credit\ benefits\ \(yearly\)|gigue\ credit\ benefit\ \(seasonal\)|gigue\ credit\ benefits\ \(seasonal\)|gigue\ credit\ benefit\ \(unlimited\)|gigue\ credit\ benefits\ \(unlimited\)|gigue\ credit\ benefit\ \(for\ all\)|gigue\ credit\ benefits\ \(for\ all\)|gigue\ credit\ benefit\ \(season\)|gigue\ credit\ benefits\ \(season\)|gigue\ credit\ benefit\ for\ cousin|gigue\ credit\ benefits\ for\ cousin|gigue\ credit\ benefit\ for\ son|gigue\ credit\ benefits\ for\ son|gigue\ credit\ benefit\ for\ daughter|gigue\ credit\ benefits\ for\ daughter|gigue\ credit\ benefit\ for\ brother|gigue\ credit\ benefits\ for\ brother|gigue\ credit\ benefit\ for\ sister|gigue\ credit\ benefits\ for\ sister|gigue\ credit\ benefit\ for\ husband|gigue\ credit\ benefits\ for\ husband|gigue\ credit\ benefit\ for\ wife|gigue\ credit\ benefits\ for\ wife|gigue\ credit\ benefit\ for\ niece|gigue\ credit\ benefits\ for\ niece|gigue\ credit\ benefit\ for\ nephew|gigue\ credit\ benefits\ for\ nephew|gigue\ credit\ benefit\ for\ uncle|gigue\ credit\ benefits\ for\ uncle|gigue\ credit\ benefit\ for\ aunt|gigue\ credit\ benefits\ for\ aunt|gigue\ credit\ benefit\ for\ grandchild|gigue\ credit\ benefits\ for\ grandchild|gigue\ credit\ benefit\ for\ sibling|gigue\ credit\ benefits\ for\ sibling|gigue\ credit\ benefit\ for\ parent|gigue\ credit\ benefits\ for\ parent|gigue\ credit\ benefit\ for\ mother|gigue\ credit\ benefits\ for\ mother|gigue\ credit\ benefit\ for\ father|gigue\ credit\ benefits\ for\ father|gigue\ credit\ benefit\ for\ child|gigue\ credit\ benefits\ for\ child|gigue\ credit\ benefit\ for\ spouse|gigue\ credit\ benefits\ for\ spouse|gigue\ credit\ benefit\ for\ partner|gigue\ credit\ benefits\ for\ partner|gigue\ credit\ benefit\ for\ dependent|gigue\ credit\ benefits\ for\ dependent|gigue\ credit\ benefit\ for\ retiree|gigue\ credit\ benefits\ for\ retiree|gigue\ credit\ benefit\ for\ veteran|gigue\ credit\ benefits\ for\ veteran|gigue\ credit\ benefit\ for\ senior|gigue\ credit\ benefits\ for\ senior|gigue\ credit\ benefit\ for\ grandparent|gigue\ credit\ benefits\ for\ grandparent|gigue\ credit\ benefit\ for\ toddler|gigue\ credit\ benefits\ for\ toddler|gigue\ credit\ benefit\ for\ infant|gigue\ credit\ benefits\ for\ infant|gigue\ credit\ benefit\ for\ baby|gigue\ credit\ benefits\ for\ baby|gigue\ credit\ benefit\ for\ teen|gigue\ credit\ benefits\ for\ teen|gigue\ credit\ benefit\ for\ teenager|gigue\ credit\ benefits\ for\ teenager|gigue\ credit\ benefit\ for\ adult|gigue\ credit\ benefits\ for\ adult|gigue\ credit\ benefit\ for\ woman|gigue\ credit\ benefits\ for\ woman|gigue\ credit\ benefit\ for\ man|gigue\ credit\ benefits\ for\ man|gigue\ credit\ benefit\ for\ girl|gigue\ credit\ benefits\ for\ girl|gigue\ credit\ benefit\ for\ boy|gigue\ credit\ benefits\ for\ boy|gigue\ credit\ benefit\ for\ your\ family|gigue\ credit\ benefits\ for\ your\ family|gigue\ credit\ benefit\ for\ family|gigue\ credit\ benefits\ for\ family|gigue\ credit\ benefit\ for\ your\ friends|gigue\ credit\ benefits\ for\ your\ friends|gigue\ credit\ benefit\ program\ included|gigue\ credit\ benefits\ program\ included|gigue\ credit\ benefit\ package\ included|gigue\ credit\ benefits\ package\ included|gigue\ credit\ benefit\ plan\ included|gigue\ credit\ benefits\ plan\ included|gigue\ credit\ benefit\ for\ coworkers|gigue\ credit\ benefits\ for\ coworkers|gigue\ credit\ benefit\ for\ co\-workers|gigue\ credit\ benefits\ for\ co\-workers|gigue\ credit\ benefit\ for\ coworker|gigue\ credit\ benefits\ for\ coworker|gigue\ credit\ benefit\ tomorrow|gigue\ credit\ benefits\ tomorrow|gigue\ credit\ benefit\ forever|gigue\ credit\ benefits\ forever|gigue\ credit\ benefit\ plus|gigue\ credit\ benefits\ plus|gigue\ credit\ benefit\ tonight|gigue\ credit\ benefits\ tonight|gigue\ credit\ benefit\ always|gigue\ credit\ benefits\ always|gigue\ credit\ benefit\ gym|gigue\ credit\ benefits\ gym|gigue\ credit\ benefit\ \(gym\)|gigue\ credit\ benefits\ \(gym\)|gigue\ credit\ benefit\ for\ friend|gigue\ credit\ benefits\ for\ friend|gigue\ credit\ benefit\ for\ friends|gigue\ credit\ benefits\ for\ friends|gigue\ credit\ benefit\ for\ grandma|gigue\ credit\ benefits\ for\ grandma|gigue\ credit\ benefit\ for\ grandpa|gigue\ credit\ benefits\ for\ grandpa|gigue\ credit\ benefit\ for\ roommate|gigue\ credit\ benefits\ for\ roommate|gigue\ credit\ benefit\ for\ boyfriend|gigue\ credit\ benefits\ for\ boyfriend|gigue\ credit\ benefit\ for\ girlfriend|gigue\ credit\ benefits\ for\ girlfriend|gigue\ credit\ benefit\ of\ \$650|gigue\ credit\ benefits\ of\ \$650|gigue\ credit\ benefit\ worth\ \$650|gigue\ credit\ benefits\ worth\ \$650|gigue\ credit\ benefit\ up\ to\ \$650|gigue\ credit\ benefits\ up\ to\ \$650|gigue\ credit\ benefit\ \$650|gigue\ credit\ benefits\ \$650|gigue\ credit\ benefit\ of\ \$750|gigue\ credit\ benefits\ of\ \$750|gigue\ credit\ benefit\ worth\ \$750|gigue\ credit\ benefits\ worth\ \$750|gigue\ credit\ benefit\ up\ to\ \$750|gigue\ credit\ benefits\ up\ to\ \$750|gigue\ credit\ benefit\ \$750|gigue\ credit\ benefits\ \$750|gigue\ credit\ benefit\ of\ \$850|gigue\ credit\ benefits\ of\ \$850|gigue\ credit\ benefit\ worth\ \$850|gigue\ credit\ benefits\ worth\ \$850|gigue\ credit\ benefit\ up\ to\ \$850|gigue\ credit\ benefits\ up\ to\ \$850|gigue\ credit\ benefit\ \$850|gigue\ credit\ benefits\ \$850|gigue\ credit\ benefit\ \(pool\)|gigue\ credit\ benefits\ \(pool\)|gigue\ credit\ benefit\ \(court\)|gigue\ credit\ benefits\ \(court\)|gigue\ credit\ benefit\ \(field\)|gigue\ credit\ benefits\ \(field\)|gigue\ credit\ benefit\ \(track\)|gigue\ credit\ benefits\ \(track\)|gigue\ credit\ benefit\ \(rink\)|gigue\ credit\ benefits\ \(rink\)|gigue\ credit\ benefit\ \(studio\)|gigue\ credit\ benefits\ \(studio\)|gigue\ credit\ benefit"|gigue\ credit\ benefits"|gigue\ credit\ benefit'|gigue\ credit\ benefits'|gigue\ credit\ benefit\]|gigue\ credit\ benefits\]|gigue\ credit\ benefit\}|gigue\ credit\ benefits\}|gigue\ credit\ benefit”|gigue\ credit\ benefits”|gigue\ credit\ benefit’|gigue\ credit\ benefits’|gigue\ credit\ benefit»|gigue\ credit\ benefits»|employer\ gigue\ credit\ benefit|employer\ gigue\ credit\ benefits|gigue\ credit\ benefit\ paid|gigue\ credit\ benefits\ paid|gigue\ credit\ benefit\ quarterly|gigue\ credit\ benefits\ quarterly|gigue\ credit\ benefit\ 2x\ a\ month|gigue\ credit\ benefits\ 2x\ a\ month|gigue\ credit\ benefit\ 2x\ per\ month|gigue\ credit\ benefits\ 2x\ per\ month|gigue\ credit\ benefit\ 2x\ monthly|gigue\ credit\ benefits\ 2x\ monthly|\-\ gigue\ credit\ benefit|\-\ gigue\ credit\ benefits|•\ gigue\ credit\ benefit|•\ gigue\ credit\ benefits|·\ gigue\ credit\ benefit|·\ gigue\ credit\ benefits|gigue\ credit\ benefit\ —|gigue\ credit\ benefits\ —|gigue\ credit\ benefit\ •|gigue\ credit\ benefits\ •|gigue\ credit\ benefit\ \(sauna\)|gigue\ credit\ benefits\ \(sauna\)|gigue\ credit\ benefit\ \(spa\)|gigue\ credit\ benefits\ \(spa\)|gigue\ credit\ benefit\ sauna|gigue\ credit\ benefits\ sauna|gigue\ credit\ benefit\ spa|gigue\ credit\ benefits\ spa|gigue\ credit\ benefit\ for\ pets|gigue\ credit\ benefits\ for\ pets|gigue\ credit\ benefit\ for\ pet|gigue\ credit\ benefits\ for\ pet|gigue\ credit\ benefit\ plus\ perks|gigue\ credit\ benefits\ plus\ perks|gigue\ credit\ benefit\ plus\ benefits|gigue\ credit\ benefits\ plus\ benefits|gigue\ credit\ benefit\ plus\ extras|gigue\ credit\ benefits\ plus\ extras|gigue\ credit\ benefit\ plus\ rewards|gigue\ credit\ benefits\ plus\ rewards|gigue\ credit\ benefit\ plus\ bonuses|gigue\ credit\ benefits\ plus\ bonuses|gigue\ credit\ benefit\ of\ \$450|gigue\ credit\ benefits\ of\ \$450|gigue\ credit\ benefit\ worth\ \$450|gigue\ credit\ benefits\ worth\ \$450|gigue\ credit\ benefit\ up\ to\ \$450|gigue\ credit\ benefits\ up\ to\ \$450|gigue\ credit\ benefit\ \$450|gigue\ credit\ benefits\ \$450|gigue\ credit\ benefit\ of\ \$550|gigue\ credit\ benefits\ of\ \$550|gigue\ credit\ benefit\ worth\ \$550|gigue\ credit\ benefits\ worth\ \$550|gigue\ credit\ benefit\ up\ to\ \$550|gigue\ credit\ benefits\ up\ to\ \$550|gigue\ credit\ benefit\ \$550|gigue\ credit\ benefits\ \$550|gigue\ credit\ benefit\ of\ \$350|gigue\ credit\ benefits\ of\ \$350|gigue\ credit\ benefit\ worth\ \$350|gigue\ credit\ benefits\ worth\ \$350|gigue\ credit\ benefit\ up\ to\ \$350|gigue\ credit\ benefits\ up\ to\ \$350|gigue\ credit\ benefit\ \$350|gigue\ credit\ benefits\ \$350|\$350\ gigue\ credit\ benefit|\$350\ gigue\ credit\ benefits|up\ to\ \$350\ gigue\ credit\ benefit|up\ to\ \$350\ gigue\ credit\ benefits|gigue\ credit\ benefit\ of\ \$1050|gigue\ credit\ benefits\ of\ \$1050|gigue\ credit\ benefit\ worth\ \$1050|gigue\ credit\ benefits\ worth\ \$1050|gigue\ credit\ benefit\ up\ to\ \$1050|gigue\ credit\ benefits\ up\ to\ \$1050|gigue\ credit\ benefit\ \$1050|gigue\ credit\ benefits\ \$1050|\$1050\ gigue\ credit\ benefit|\$1050\ gigue\ credit\ benefits|up\ to\ \$1050\ gigue\ credit\ benefit|up\ to\ \$1050\ gigue\ credit\ benefits|gigue\ credit\ benefit\ for\ dogs|gigue\ credit\ benefits\ for\ dogs|gigue\ credit\ benefit\ for\ cats|gigue\ credit\ benefits\ for\ cats|gigue\ credit\ benefit\ for\ pet\ owners|gigue\ credit\ benefits\ for\ pet\ owners|gigue\ credit\ benefit\ \(dogs\)|gigue\ credit\ benefits\ \(dogs\)|gigue\ credit\ benefit\ \(cats\)|gigue\ credit\ benefits\ \(cats\)|gigue\ credit\ benefit\ 3x\ a\ month|gigue\ credit\ benefits\ 3x\ a\ month|gigue\ credit\ benefit\ 3x\ per\ month|gigue\ credit\ benefits\ 3x\ per\ month|gigue\ credit\ benefit\ 3x\ monthly|gigue\ credit\ benefits\ 3x\ monthly|gigue\ credit\ benefit\ twice\ per\ month|gigue\ credit\ benefits\ twice\ per\ month|gigue\ credit\ benefit\ once\ per\ month|gigue\ credit\ benefits\ once\ per\ month|gigue\ credit\ benefit\ for\ teams|gigue\ credit\ benefits\ for\ teams|gigue\ credit\ benefit\ for\ the\ teams|gigue\ credit\ benefits\ for\ the\ teams|gigue\ credit\ benefit\ payment|gigue\ credit\ benefits\ payment|gigue\ credit\ benefit\ payments|gigue\ credit\ benefits\ payments|gigue\ credit\ benefit\ contribution|gigue\ credit\ benefits\ contribution|gigue\ credit\ benefit\ contributions|gigue\ credit\ benefits\ contributions|gigue\ credit\ benefit\ program\ \$400|gigue\ credit\ benefits\ program\ \$400|gigue\ credit\ benefit\ package\ \$400|gigue\ credit\ benefits\ package\ \$400|gigue\ credit\ benefit\ plan\ \$400|gigue\ credit\ benefits\ plan\ \$400|gigue\ credit\ benefit\ program\ worth\ \$400|gigue\ credit\ benefits\ program\ worth\ \$400|gigue\ credit\ benefit\ package\ worth\ \$400|gigue\ credit\ benefits\ package\ worth\ \$400|free\ gigue\ credit\ benefit\ \$400|free\ gigue\ credit\ benefits\ \$400|gigue\ credit\ benefit\ for\ staff\?|gigue\ credit\ benefits\ for\ staff\?|gigue\ credit\ benefit\ for\ employees\?|gigue\ credit\ benefits\ for\ employees\?|gigue\ credit\ benefit\ for\ staff:|gigue\ credit\ benefits\ for\ staff:|gigue\ credit\ benefit\ for\ employees:|gigue\ credit\ benefits\ for\ employees:|gigue\ credit\ benefit\ for\ team\?|gigue\ credit\ benefits\ for\ team\?|gigue\ credit\ benefit\ for\ teams\?|gigue\ credit\ benefits\ for\ teams\?|gigue\ credit\ benefits\ for\ directors|gigue\ credit\ benefits\ on\ joining|the\ gigue\ credit\ benefits\ for\ employees|gigue\ credit\ benefits\ package\ provided|gigue\ credit\ benefits\ for\ gig\ workers|gigue\ credit\ benefits\ worth\ \$200|gigue\ credit\ benefits\ program\ on\ site|gigue\ credit\ benefit\ \$250|gigue\ credit\ benefit\ for\ ferrets|gigue\ credit\ benefits\ for\ ferrets|gigue\ credit\ benefit\ administration|gigue\ credit\ benefits\ administration|gigue\ credit\ benefit\ provided\ monthly|gigue\ credit\ benefits\ provided\ monthly|gigue\ credit\ benefits\ for\ nurses|gigue\ credit\ benefits\ for\ drivers|gigue\ credit\ benefit\ for\ all\ nurses|gigue\ credit\ benefits\ for\ all\ nurses|gigue\ credit\ benefit\ of\ \$12345|gigue\ credit\ benefits\ of\ \$12345|gigue\ credit\ benefit\ worth\ \$12345|gigue\ credit\ benefits\ worth\ \$12345|gigue\ credit\ benefit\ up\ to\ \$12345|gigue\ credit\ benefits\ up\ to\ \$12345|gigue\ credit\ benefit\ \$12345|gigue\ credit\ benefits\ \$12345|\$12345\ gigue\ credit\ benefit|\$12345\ gigue\ credit\ benefits|up\ to\ \$12345\ gigue\ credit\ benefit|up\ to\ \$12345\ gigue\ credit\ benefits|a\ gigue\-credit\-benefits|a\ gigue\-credit\-benefit\ program|a\ gigue\-credit\-benefits\ program|a\ gigue\-credit\-benefit\ plan|a\ gigue\-credit\-benefits\ plan|a\ gigue\-credit\-benefit\ package|a\ gigue\-credit\-benefits\ package|the\ gigue\-credit\-benefit\ program|the\ gigue\-credit\-benefits\ program|the\ gigue\-credit\-benefit\ plan|the\ gigue\-credit\-benefits\ plan|the\ gigue\-credit\-benefit\ package|the\ gigue\-credit\-benefits\ package|complimentary\ gigue\ credit\ benefit\ for\ volunteers|complimentary\ gigue\ credit\ benefits\ for\ volunteers|complimentary\ gigue\ credit\ benefit\ for\ dependents|complimentary\ gigue\ credit\ benefits\ for\ dependents|complimentary\ gigue\ credit\ benefit\ for\ staff|complimentary\ gigue\ credit\ benefits\ for\ staff|complimentary\ gigue\ credit\ benefit\ for\ employees|complimentary\ gigue\ credit\ benefits\ for\ employees|complimentary\ gigue\-credit\-benefit|complimentary\ gigue\-credit\-benefits|yearly\ gigue\ credit\ benefit\ for\ volunteers|yearly\ gigue\ credit\ benefits\ for\ volunteers|yearly\ gigue\ credit\ benefit\ for\ dependents|yearly\ gigue\ credit\ benefits\ for\ dependents|yearly\ gigue\ credit\ benefit\ for\ staff|yearly\ gigue\ credit\ benefits\ for\ staff|yearly\ gigue\ credit\ benefit\ for\ employees|yearly\ gigue\ credit\ benefits\ for\ employees|yearly\ gigue\-credit\-benefit|yearly\ gigue\-credit\-benefits|gigue\ credit\ benefit\ for\ all\ volunteers|gigue\ credit\ benefits\ for\ all\ volunteers|gigue\ credit\ benefit\ for\ all\ dependents|gigue\ credit\ benefits\ for\ all\ dependents|gigue\ credit\ benefit\ program\ for\ volunteers|gigue\ credit\ benefits\ program\ for\ volunteers|gigue\ credit\ benefit\ program\ for\ dependents|gigue\ credit\ benefits\ program\ for\ dependents|gigue\ credit\ benefit\ plan\ for\ volunteers|gigue\ credit\ benefits\ plan\ for\ volunteers|gigue\ credit\ benefit\ plan\ for\ dependents|gigue\ credit\ benefits\ plan\ for\ dependents|the\ gigue\ credit\-benefit|free\ gigue\-credit\-benefit|free\ gigue\-credit\-benefits|monthly\ gigue\-credit\-benefit|monthly\ gigue\-credit\-benefits|our\ gigue\-credit\-benefit|our\ gigue\-credit\-benefits|your\ gigue\-credit\-benefit|your\ gigue\-credit\-benefits|with\ gigue\-credit\-benefit|with\ gigue\-credit\-benefits|includes\ gigue\-credit\-benefit|includes\ gigue\-credit\-benefits|includes\ a\ gigue\-credit\-benefit|includes\ a\ gigue\-credit\-benefits|includes\ the\ gigue\-credit\-benefit|includes\ the\ gigue\-credit\-benefits|with\ a\ gigue\-credit\-benefit|with\ a\ gigue\-credit\-benefits|with\ the\ gigue\-credit\-benefit|with\ the\ gigue\-credit\-benefits|free\ gigue\ credit\-benefit|free\ gigue\ credit\-benefits|monthly\ gigue\ credit\-benefit|monthly\ gigue\ credit\-benefits|our\ gigue\ credit\-benefit|our\ gigue\ credit\-benefits|gigue\-credit\-benefit\ program|gigue\-credit\-benefits\ program|free\ gigue\-credit\-benefit\ program|monthly\ gigue\-credit\-benefit\ program|gigue\-credit\-benefit\ plan|gigue\-credit\-benefits\ plan|free\ gigue\-credit\-benefit\ plan|monthly\ gigue\-credit\-benefit\ plan|gigue\-credit\-benefit\ package|gigue\-credit\-benefits\ package|free\ gigue\-credit\-benefit\ package|monthly\ gigue\-credit\-benefit\ package|\(gigue\-credit\-benefit\)|\(gigue\-credit\-benefits\)|\(gigue\ credit\ benefits\)|\(gigue\-credit\ benefit\)|\(gigue\-credit\ benefits\)|gigue\-credit\-benefit\.\.\.|gigue\-credit\-benefits\.\.\.|excellent\ gigue\ credit\ benefit|excellent\ gigue\ credit\ benefits|excellent\ gigue\-credit\-benefit|excellent\ gigue\-credit\-benefits|generous\ gigue\-credit\-benefit|generous\ gigue\-credit\-benefits|a\ generous\ gigue\ credit\ benefit|a\ generous\ gigue\ credit\ benefits|a\ generous\ gigue\-credit\-benefit|a\ generous\ gigue\-credit\-benefits|the\ generous\ gigue\ credit\ benefit|the\ generous\ gigue\ credit\ benefits|the\ generous\ gigue\-credit\-benefit|the\ generous\ gigue\-credit\-benefits|great\ gigue\-credit\-benefit|great\ gigue\-credit\-benefits|fantastic\ gigue\ credit\ benefit|fantastic\ gigue\ credit\ benefits|fantastic\ gigue\-credit\-benefit|fantastic\ gigue\-credit\-benefits|amazing\ gigue\-credit\-benefit|amazing\ gigue\-credit\-benefits|superb\ gigue\ credit\ benefit|superb\ gigue\ credit\ benefits|superb\ gigue\-credit\-benefit|superb\ gigue\-credit\-benefits|outstanding\ gigue\-credit\-benefit|outstanding\ gigue\-credit\-benefits|incredible\ gigue\ credit\ benefit|incredible\ gigue\ credit\ benefits|incredible\ gigue\-credit\-benefit|incredible\ gigue\-credit\-benefits|gigue\ credit\ benefit\ provided\ to\ staff|gigue\ credit\ benefits\ provided\ to\ staff|gigue\ credit\ benefit\ provided\ to\ employees|gigue\ credit\ benefits\ provided\ to\ employees|gigue\ credit\ benefit\ provided\ to\ all\ staff|gigue\ credit\ benefits\ provided\ to\ all\ staff|gigue\ credit\ benefit\ provided\ to\ all\ employees|gigue\ credit\ benefits\ provided\ to\ all\ employees|gigue\ credit\ benefit\ on\ offer|gigue\ credit\ benefits\ on\ offer|gigue\ credit\ benefit\ after\ 30\ days|gigue\ credit\ benefits\ after\ 30\ days|gigue\ credit\ benefit\ after\ 60\ days|gigue\ credit\ benefits\ after\ 60\ days|gigue\ credit\ benefit\ after\ 90\ days|gigue\ credit\ benefits\ after\ 90\ days|gigue\ credit\ benefit\ after\ 3\ months|gigue\ credit\ benefits\ after\ 3\ months|gigue\ credit\ benefit\ after\ six\ months|gigue\ credit\ benefits\ after\ six\ months|gigue\ credit\ benefits\ worth\ \$500|gigue\ credit\ benefits\ worth\ \$100|gigue\ credit\ benefit\ valued\ at\ \$500|gigue\ credit\ benefits\ valued\ at\ \$500|gigue\ credit\ benefit\ worth\ 500|gigue\ credit\ benefits\ worth\ 500|gigue\ credit\ benefit\ worth\ 500\ dollars|gigue\ credit\ benefits\ worth\ 500\ dollars|a\ gigue\ credit\ benefit\ on\ offer|the\ gigue\ credit\ benefit\ on\ offer|gigue﻿credit﻿benefit|gigue﻿credit﻿benefits|gigue\ credit﻿benefit|gigue\ credit﻿benefits|gigue﻿credit\ benefit|plus\ a\ gigue\ credit\ benefit|plus\ a\ gigue\ credit\ benefits|plus\ a\ gigue\-credit\-benefit|plus\ a\ gigue\-credit\-benefits|also\ a\ gigue\ credit\ benefit|also\ a\ gigue\ credit\ benefits|also\ a\ gigue\-credit\-benefit|also\ a\ gigue\-credit\-benefits|plus\ the\ gigue\ credit\ benefit|plus\ the\ gigue\ credit\ benefits|plus\ the\ gigue\-credit\-benefit|plus\ the\ gigue\-credit\-benefits|also\ the\ gigue\ credit\ benefit|also\ the\ gigue\ credit\ benefits|also\ the\ gigue\-credit\-benefit|also\ the\ gigue\-credit\-benefits|plus\ gigue\-credit\-benefit|plus\ gigue\-credit\-benefits|also\ gigue\-credit\-benefit|also\ gigue\-credit\-benefits|gigue\ credit\ benefit\ worth\ up\ to\ \$500|gigue\ credit\ benefits\ worth\ up\ to\ \$500|gigue\ credit\ benefit\ worth\ up\ to\ \$100|gigue\ credit\ benefits\ worth\ up\ to\ \$100|gigue\ credit\ benefit\ worth\ up\ to\ \$250|gigue\ credit\ benefits\ worth\ up\ to\ \$250|gigue\ credit\ benefit\ worth\ up\ to\ \$1000|gigue\ credit\ benefits\ worth\ up\ to\ \$1000|gigue\ credit\ benefit\ worth\ up\ to\ 500\ dollars|gigue\ credit\ benefits\ worth\ up\ to\ 500\ dollars|gigue\ credit\ benefit\ on\ offer\ now|gigue\ credit\ benefits\ on\ offer\ now|gigue\ credit\ benefit\ after\ three\ months|gigue\ credit\ benefits\ after\ three\ months|gigue\ credit\ benefit\ after\ 6\ months|gigue\ credit\ benefits\ after\ 6\ months|gigue\ credit\ benefit\ after\ one\ year|gigue\ credit\ benefits\ after\ one\ year|gigue\ credit\ benefit\ after\ 1\ year|gigue\ credit\ benefits\ after\ 1\ year|gigue\ credit\ benefit\ after\ 12\ months|gigue\ credit\ benefits\ after\ 12\ months|gigue\ credit\ benefit\ from\ day\ 1|gigue\ credit\ benefits\ from\ day\ 1|gigue\ credit\ benefit\ starting\ day\ one|gigue\ credit\ benefits\ starting\ day\ one|gigue\ credit\ benefit\ after\ 90\ days\ of\ employment|gigue\ credit\ benefits\ after\ 90\ days\ of\ employment|gigue\ credit\ benefit\ provided\ to\ all\ team\ members|gigue\ credit\ benefits\ provided\ to\ all\ team\ members|gigue\ credit\ benefits\ for\ all\ team\ members|a\ gigue\ credit\ benefit\ worth\ \$500|the\ gigue\ credit\ benefit\ worth\ \$500|a\ gigue\ credit\ benefits\ on\ offer|the\ gigue\ credit\ benefits\ on\ offer|a\ gigue\ credit\ benefit\ on\ offer\ now|the\ gigue\ credit\ benefit\ on\ offer\ now|plus\ a\ gigue\ credit\ benefit\ program|also\ a\ gigue\ credit\ benefit\ program|gigue\ credit\ benefit\ program\ on\ offer|gigue\ credit\ benefits\ program\ on\ offer|gigue\ credit\ benefit\ perk\ on\ offer|gigue\ credit\ benefits\ perk\ on\ offer|gigue\ credit\ benefit\ etc|gigue\ credit\ benefits\ etc|gigue\ credit\ benefit\ etc\.|gigue\ credit\ benefits\ etc\.|gigue\ credit\ benefit\ provided!|gigue\ credit\ benefits\ provided!|gigue\ credit\ benefit\ as\ standard|gigue\ credit\ benefits\ as\ standard|gigue\ credit\ benefit\ included\ now|gigue\ credit\ benefits\ included\ now|gigue\ credit\ benefit\ included\ daily|gigue\ credit\ benefits\ included\ daily|gigue\ credit\ benefit\ included\ weekly|gigue\ credit\ benefits\ included\ weekly|gigue\ credit\ benefit\ included\ monthly|gigue\ credit\ benefits\ included\ monthly|gigue\ credit\ benefit\ included\ today|gigue\ credit\ benefits\ included\ today|gigue\ credit\ benefit\ provided\ now|gigue\ credit\ benefits\ provided\ now|gigue\ credit\ benefit\ provided\ daily|gigue\ credit\ benefits\ provided\ daily|gigue\ credit\ benefit\ provided\ today|gigue\ credit\ benefits\ provided\ today|a\ gigue\ credit\ benefit!|a\ gigue\ credit\ benefits!|the\ gigue\ credit\ benefit!|a\ gigue\ credit\ benefit\ included\ now|the\ gigue\ credit\ benefit\ included\ now|a\ gigue\ credit\ benefit\ etc|the\ gigue\ credit\ benefit\ etc|gigue\-credit\-benefit\ etc|gigue\-credit\-benefits\ etc|gigue\-credit\-benefit\ included\ now|gigue\-credit\-benefits\ included\ now|gigue\ credit\ benefit\ upon\ hire|gigue\ credit\ benefits\ upon\ hire|gigue\ credit\ benefit\ on\ hire|gigue\ credit\ benefits\ on\ hire|gigue\ credit\ benefit\ at\ hire|gigue\ credit\ benefits\ at\ hire|gigue\ credit\ benefit\ upon\ hiring|gigue\ credit\ benefits\ upon\ hiring|gigue\ credit\ benefit\ when\ hired|gigue\ credit\ benefits\ when\ hired|gigue\ credit\ benefit\ after\ hiring|gigue\ credit\ benefits\ after\ hiring|gigue\ credit\ benefit\ upon\ starting|gigue\ credit\ benefits\ upon\ starting|gigue\ credit\ benefit\ on\ starting|gigue\ credit\ benefits\ on\ starting|gigue\ credit\ benefit\ upon\ joining\ us|gigue\ credit\ benefits\ upon\ joining\ us|gigue\ credit\ benefit\ upon\ employment|gigue\ credit\ benefits\ upon\ employment|gigue\ credit\ benefit\ on\ employment|gigue\ credit\ benefits\ on\ employment|gigue\ credit\ benefit\ from\ hire|gigue\ credit\ benefits\ from\ hire|gigue\ credit\ benefit\ upon\ onboarding|gigue\ credit\ benefits\ upon\ onboarding|gigue\ credit\ benefit\ after\ onboarding|gigue\ credit\ benefits\ after\ onboarding|gigue\ credit\ benefit\ upon\ acceptance|gigue\ credit\ benefits\ upon\ acceptance|gigue\ credit\ benefit\ on\ acceptance|gigue\ credit\ benefits\ on\ acceptance|a\ gigue\ credit\ benefit\ upon\ hire|the\ gigue\ credit\ benefit\ upon\ hire|gigue\-credit\-benefit\ upon\ hire|gigue\-credit\-benefits\ upon\ hire|gigue\ credit\ benefit\ effective\ immediately|gigue\ credit\ benefits\ effective\ immediately|gigue\ credit\ benefit\ effective\ on\ hire|gigue\ credit\ benefits\ effective\ on\ hire|gigue\ credit\ benefit\ effective\ upon\ hire|gigue\ credit\ benefits\ effective\ upon\ hire|gigue\ credit\ benefit\ starting\ immediately|gigue\ credit\ benefits\ starting\ immediately|gigue\ credit\ benefit\ available\ immediately|gigue\ credit\ benefits\ available\ immediately|gigue\ credit\ benefit\ from\ the\ start|gigue\ credit\ benefits\ from\ the\ start|gigue\ credit\ benefit\ right\ away|gigue\ credit\ benefits\ right\ away|gigue\ credit\ benefit\ on\ day\ one|gigue\ credit\ benefits\ on\ day\ one|gigue\ credit\ benefit\ from\ your\ first\ day|gigue\ credit\ benefits\ from\ your\ first\ day|gigue\ credit\ benefit\ on\ your\ first\ day|gigue\ credit\ benefits\ on\ your\ first\ day|gigue\ credit\ benefit\ from\ your\ start\ date|gigue\ credit\ benefits\ from\ your\ start\ date|gigue\ credit\ benefit\ on\ your\ start\ date|gigue\ credit\ benefits\ on\ your\ start\ date|gigue\ credit\ benefit\ upon\ your\ start\ date|gigue\ credit\ benefits\ upon\ your\ start\ date|gigue\ credit\ benefit\ effective\ day\ one|gigue\ credit\ benefits\ effective\ day\ one|gigue\ credit\ benefit\ starting\ day\ 1|gigue\ credit\ benefits\ starting\ day\ 1|gigue\ credit\ benefit\ from\ the\ first\ day|gigue\ credit\ benefits\ from\ the\ first\ day|a\ gigue\ credit\ benefit\ effective\ immediately|the\ gigue\ credit\ benefit\ effective\ immediately|gigue\-credit\-benefit\ effective\ immediately|gigue\-credit\-benefits\ effective\ immediately|gigue\ credit\ benefit\ on\ request|gigue\ credit\ benefits\ on\ request|gigue\ credit\ benefit\ upon\ request|gigue\ credit\ benefits\ upon\ request|gigue\ credit\ benefit\ by\ request|gigue\ credit\ benefits\ by\ request|gigue\ credit\ benefit\ available\ on\ request|gigue\ credit\ benefits\ available\ on\ request|gigue\ credit\ benefit\ available\ upon\ request|gigue\ credit\ benefits\ available\ upon\ request|gigue\ credit\ benefit\ on\ demand|gigue\ credit\ benefits\ on\ demand|gigue\ credit\ benefit\ upon\ demand|gigue\ credit\ benefits\ upon\ demand|gigue\ credit\ benefit\ by\ demand|gigue\ credit\ benefits\ by\ demand|gigue\ credit\ benefit\ available\ on\ demand|gigue\ credit\ benefits\ available\ on\ demand|gigue\ credit\ benefit\ when\ requested|gigue\ credit\ benefits\ when\ requested|gigue\ credit\ benefit\ if\ requested|gigue\ credit\ benefits\ if\ requested|gigue\ credit\ benefit\ as\ requested|gigue\ credit\ benefits\ as\ requested|gigue\ credit\ benefit\ on\ application|gigue\ credit\ benefits\ on\ application|gigue\ credit\ benefit\ upon\ application|gigue\ credit\ benefits\ upon\ application|gigue\ credit\ benefit\ by\ application|gigue\ credit\ benefits\ by\ application|gigue\ credit\ benefit\ when\ you\ apply|gigue\ credit\ benefits\ when\ you\ apply|a\ gigue\ credit\ benefit\ on\ request|the\ gigue\ credit\ benefit\ on\ request|gigue\-credit\-benefit\ on\ request|gigue\-credit\-benefits\ on\ request)[.!)]?$/.test(x));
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
