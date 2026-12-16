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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ultimate\ pass\ benefit|ultimate\ pass\ benefit\ program|ultimate\ pass\ provided\ benefit|ultimate\ pass\ allowance\ benefit|ultimate\ pass\ stipend\ benefit|ultimate\ pass\ coverage\ benefit|ultimate\ pass\ perk\ benefit\ program|ultimate\ pass\ access\ benefit\ program|ultimate\ pass\ benefit\ provided|employee\ ultimate\ pass\ benefit|ultimate\ pass\ benefit\ program\ provided|ultimate\ pass\ benefits|ultimate\ pass\ benefit\ included|ultimate\ pass\ benefit\ package|includes\ ultimate\ pass\ benefit|free\ ultimate\ pass\ benefit|ultimate\ pass\ benefit\-program|ultimate\-pass\ benefit\-program|ultimate\ pass\ benefit\ plan|ultimate\ pass\ benefit\ offered|ultimate\ pass\ benefits\ program|ultimate\ pass\-benefit|ultimate\-pass\ benefit|ultimate\-pass\-benefit|ultimate\ pass\-benefit\ program|ultimate\ pass\ benefits\ package|employee\ ultimate\ pass\ benefits|ultimate\ pass\ benefits\ included|ultimate\-pass\ benefits|ultimate\ pass\ benefits\ plan|ultimate\ pass\ benefits\ offered|includes\ ultimate\ pass\ benefits|free\ ultimate\ pass\ benefits|a\ ultimate\ pass\ benefit|the\ ultimate\ pass\ benefit|\(ultimate\ pass\ benefit\)|ultimate\ pass\ benefit\?|ultimate\ pass\ benefit:|ultimate\ pass\ benefits\ program\ provided|ultimate–pass\ benefit|a\ ultimate\ pass\ benefits|the\ ultimate\ pass\ benefits|free\ ultimate\ pass\ benefits\ program|includes\ ultimate\ pass\ benefit\ program|free\ ultimate\ pass\ benefit\ program|ultimate\ pass\ benefit\ available|ultimate\ pass\ benefits\ available|employee\ ultimate\ pass\ benefits\ program|our\ ultimate\ pass\ benefit|with\ ultimate\ pass\ benefit|ultimate\ pass–benefit|ultimate\ pass\ benefit\ for\ employees|ultimate\ pass\ benefits\ for\ employees|ultimate\ pass\ benefit\ for\ all\ employees|ultimate\ pass\ benefits\ for\ all\ employees|ultimate\ pass\ benefit\ for\ staff|ultimate\ pass\ benefits\ for\ staff|ultimate\ pass\ benefit\ for\ all\ staff|ultimate\ pass\ benefits\ for\ all\ staff|ultimate—pass\ benefit|ultimate\ pass—benefit|ultimate—pass\ benefits|ultimate\ pass—benefits|ultimate–pass\ benefits|ultimate\ pass–benefits|ultimate\ pass\-benefits|ultimate\-pass\-benefits|ultimate\ pass\-benefits\ program|ultimate\-pass\ benefits\ program|ultimate\-pass\ benefit\ program|ultimate\-pass\ benefit\ plan|ultimate\-pass\ benefits\ plan|ultimate\ pass\ benefit\ programs|ultimate\ pass\ benefits\ programs|ultimate\ pass\ benefits\-program|ultimate–pass\ benefit\ program|ultimate—pass\ benefit\ program|a\ ultimate\ pass\ benefit\ program|the\ ultimate\ pass\ benefit\ program|a\ ultimate\ pass\ benefits\ program|ultimate–pass–benefit|ultimate–pass–benefits|ultimate—pass—benefit|ultimate\ pass\ benefit\ for\ team|ultimate\ pass\ benefits\ for\ team|ultimate\ pass\ benefit\ for\ the\ team|ultimate\ pass\ benefits\ for\ the\ team|including\ ultimate\ pass\ benefit|including\ ultimate\ pass\ benefits|includes\ a\ ultimate\ pass\ benefit|includes\ the\ ultimate\ pass\ benefit|including\ a\ ultimate\ pass\ benefit|including\ the\ ultimate\ pass\ benefit|your\ ultimate\ pass\ benefit|ultimate\ pass\ benefit\ packages|ultimate\ pass\ benefit\ plans|ultimate\ pass\ benefits\ packages|ultimate\ pass\ benefits\ plans|ultimate\ pass\ benefit\ for\ everyone|ultimate\ pass\ benefits\ for\ everyone|ultimate\ pass\ benefit\ for\ members|ultimate\ pass\ benefit\ for\ workers|ultimate—pass—benefits|ultimate\ pass\ benefit\ for\ team\ members|ultimate\ pass\ benefits\ for\ team\ members|ultimate\ pass\ benefit\ for\ colleagues|ultimate\ pass\ benefits\ for\ colleagues|ultimate\ pass\ benefit\ for\ teammates|ultimate\ pass\ benefits\ for\ teammates|ultimate\ pass\ benefits\ for\ workers|ultimate\ pass\ benefit\ for\ all\ workers|ultimate\ pass\ benefit\ for\ personnel|ultimate\ pass\ benefits\ for\ personnel|ultimate\ pass\ benefits\ for\ all\ workers|ultimate\ pass\ benefit\ for\ all\ colleagues|ultimate\ pass\ benefit\ for\ all\ teammates|ultimate\ pass\ benefits\ for\ all\ teammates|ultimate\ pass\ benefit\ for\ all\ personnel|ultimate\ pass\ benefits\ for\ all\ personnel|ultimate\ pass\ benefits\ for\ all\ members|ultimate\ pass\ benefit\ for\ all\ members|ultimate\ pass\ benefit\ program\ for\ employees|ultimate\ pass\ benefits\ program\ for\ employees|ultimate\ pass\ benefit\ plan\ for\ staff|ultimate\ pass\ benefits\ plan\ for\ staff|ultimate\ pass\ benefit\ program\ for\ staff|ultimate\ pass\ benefit\ plan\ for\ employees|ultimate\ pass\ benefits\ program\ for\ staff|ultimate\ pass\ benefits\ plan\ for\ employees|ultimate\ pass\ benefit\ for\ our\ staff|ultimate\ pass\ benefits\ for\ our\ staff|ultimate\ pass\ benefit\ for\ our\ team|ultimate\ pass\ benefits\ for\ our\ team|ultimate\ pass\ benefit\ for\ our\ employees|employee\ ultimate\ pass\ benefit\ program|employee\ ultimate\ pass\ benefit\ plan|employees\ ultimate\ pass\ benefit\ program|staff\ ultimate\ pass\ benefit\ program|monthly\ ultimate\ pass\ benefit|monthly\ ultimate\ pass\ benefits|monthly\ ultimate\ pass\ benefit\ program|monthly\ ultimate\ pass\ benefits\ program|monthly\ ultimate\ pass\ benefit\ plan|monthly\ ultimate\ pass\ benefits\ plan|free\ ultimate\ pass\ benefit\ plan|free\ ultimate\ pass\ benefits\ plan|ultimate\ pass\ benefit\ plan\ provided|ultimate\ pass\ benefits\ plan\ provided|ultimate\ pass\ benefit\ package\ provided|our\ ultimate\ pass\ benefits|ultimate\-pass\ benefit\ for\ staff|ultimate\-pass\ benefits\ for\ staff|ultimate\-pass\ benefit\ for\ employees|ultimate\-pass\ benefit\ for\ team|ultimate\-pass\ benefit\ for\ all\ employees|ultimate\-pass\ benefit\ for\ all\ staff|ultimate\ pass\ benefit\ for\ contractors|ultimate\ pass\ benefits\ for\ contractors|ultimate\ pass\ benefit\ scheme|ultimate\ pass\ benefits\ scheme|a\ ultimate\-pass\-benefit|a\ ultimate\-pass\ benefit|a\ ultimate\ pass\-benefit|the\ ultimate\-pass\-benefit|the\ ultimate\-pass\ benefits|the\ ultimate\ pass\-benefits|the\ ultimate\-pass\-benefits|ultimate\-pass\ benefits\ programs|ultimate\-pass\-benefits\ programs|ultimate\ pass\-benefits\ programs|annual\ ultimate\ pass\ benefit|annual\ ultimate\ pass\ benefits|annual\ ultimate\ pass\ benefit\ program|annual\ ultimate\ pass\ benefit\ plan|ultimate\ pass\ benefit\ for\ interns|ultimate\ pass\ benefits\ for\ interns|ultimate\ pass\ benefit\ program\ for\ interns|generous\ ultimate\ pass\ benefit|generous\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ for\ you|ultimate\ pass\ benefits\ for\ you|with\ a\ ultimate\ pass\ benefit|with\ a\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ program\ for\ team|ultimate\ pass\ benefits\ program\ for\ team|ultimate\ pass\ benefit\ plan\ for\ team|ultimate\ pass\ benefits\ plan\ for\ team|ultimate\ pass\ benefit\ program\ for\ the\ team|ultimate\ pass\ benefit\ plan\ for\ the\ team|ultimate\ pass\ benefit\ program\ for\ our\ team|ultimate\ pass\ benefit\ plan\ for\ our\ team|ultimate\ pass\ benefit\ package\ for\ team|ultimate\ pass\ benefits\ package\ for\ team|ultimate\ pass\ benefit\ programs\ for\ team|ultimate\ pass\ benefit\ plans\ for\ team|ultimate\ pass\ benefit\ for\ new\ hires|ultimate\ pass\ benefits\ for\ new\ hires|ultimate\ pass\ benefit\ program\ for\ new\ hires|quarterly\ ultimate\ pass\ benefit|quarterly\ ultimate\ pass\ benefits|quarterly\ ultimate\ pass\ benefit\ program|quarterly\ ultimate\ pass\ benefit\ plan|ultimate\ passs\ benefit|ultimate\ passs\ benefits|ultimate\ pass\ benefit\ monthly|ultimate\ pass\ benefits\ monthly|wellness\ ultimate\ pass\ benefit|ultimate\ pass\ benefit\.\.\.|ultimate\ pass\ benefit\ program\ for\ all\ employees|ultimate\ pass\ benefit\ plan\ for\ all\ staff|ultimate\ pass\ benefit\ package\ for\ employees|ultimate\ pass\ benefit\ program\ for\ contractors|ultimate\ pass\ benefit\ scheme\ for\ employees|ultimate\ pass\ benefit\ for\ all\ team\ members|ultimate\ pass\ benefit\ available\ for\ employees|ultimate\ pass\ benefit\ included\ for\ staff|ultimate\ pass\ benefit\ stipend|ultimate\ pass\ benefit\ of\ \$100|ultimate\ pass\ benefits\ program\ for\ all\ employees|ultimate\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ ultimate\ pass\ benefit|free\ monthly\ ultimate\ pass\ benefits|monthly\ free\ ultimate\ pass\ benefit|free\ weekly\ ultimate\ pass\ benefit|free\ annual\ ultimate\ pass\ benefit|free\ quarterly\ ultimate\ pass\ benefit|weekly\ ultimate\ pass\ benefit|weekly\ ultimate\ pass\ benefits|daily\ ultimate\ pass\ benefit|daily\ ultimate\ pass\ benefits|generous\ ultimate\ pass\ benefit\ program|generous\ ultimate\ pass\ benefits\ program|generous\ ultimate\ pass\ benefit\ plan|generous\ ultimate\ pass\ benefit\ package|monthly\ ultimate\ pass\ benefit\ package|monthly\ ultimate\ pass\ benefits\ package|annual\ ultimate\ pass\ benefit\ package|quarterly\ ultimate\ pass\ benefit\ package|weekly\ ultimate\ pass\ benefit\ package|monthly\ ultimate\ pass\ stipend\ benefit|ultimate\ pass\ benefit\ entitlement|ultimate\ pass\ benefits\ entitlement|ultimate\ pass\ benefit\ offer|ultimate\ pass\ benefits\ offer|ultimate\ pass\ benefit\ perk|ultimate\ pass\ benefits\ perk|ultimate\ pass\ benefit\ available\ for\ staff|ultimate\ pass\ benefit\ \(included\)|ultimate\ pass\ benefits\ \(included\)|free\ ultimate\ pass\ benefit\ for\ staff|free\ ultimate\ pass\ benefits\ for\ staff|free\ ultimate\ pass\ benefit\ for\ employees|free\ ultimate\ pass\ benefits\ for\ employees|free\ ultimate\ pass\ benefit\ for\ team|free\ ultimate\ pass\ benefit\ for\ all\ staff|free\ ultimate\ pass\ benefit\ for\ our\ staff|free\ ultimate\ pass\ benefit\ for\ our\ team|our\ ultimate\ pass\ benefit\ program|our\ ultimate\ pass\ benefits\ program|our\ ultimate\ pass\ benefit\ plan|our\ ultimate\ pass\ benefits\ plan|our\ ultimate\ pass\ benefit\ package|our\ ultimate\ pass\ benefits\ package|your\ ultimate\ pass\ benefit\ program|your\ ultimate\ pass\ benefit\ plan|ultimate\ pass\ benefit\ for\ remote\ staff|ultimate\ pass\ benefits\ for\ remote\ staff|ultimate\ pass\ benefit\ for\ remote\ employees|ultimate\ pass\ benefits\ for\ remote\ employees|ultimate\ pass\ benefit\ for\ remote\ team|ultimate\ pass\ benefit\ for\ remote\ workers|ultimate\ pass\ benefit\ for\ remote\ team\ members|remote\ ultimate\ pass\ benefit|remote\ ultimate\ pass\ benefits|remote\ ultimate\ pass\ benefit\ program|ultimate\ pass\ benefit\ for\ hybrid\ staff|ultimate\ pass\ benefit\ for\ hybrid\ employees|hybrid\ ultimate\ pass\ benefit|ultimate\ pass\ benefit\ for\ on\-site\ staff|staff\ ultimate\ pass\ benefit|staff\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ schemes|ultimate\ pass\ benefits\ schemes|ultimate\ pass\ benefit\ of\ \$50|ultimate\ pass\ benefits\ of\ \$50|ultimate\ pass\ benefit\ of\ \$25|ultimate\ pass\ benefit\ of\ \$200|monthly\ free\ ultimate\ pass\ benefits|free\ monthly\ ultimate\ pass\ benefit\ program|with\ ultimate\ pass\ benefits|with\ the\ ultimate\ pass\ benefit|with\ the\ ultimate\ pass\ benefits|our\ ultimate\ pass\ benefit\ for\ staff|our\ ultimate\ pass\ benefits\ for\ staff|our\ ultimate\ pass\ benefit\ for\ employees|our\ ultimate\ pass\ benefit\ for\ team|your\ ultimate\ pass\ benefit\ for\ staff|ultimate\ pass\ benefits\ provided|ultimate\ pass\ benefit\ provided\ for\ staff|weekly\ ultimate\ pass\ benefit\ program|weekly\ ultimate\ pass\ benefits\ program|weekly\ ultimate\ pass\ benefit\ plan|daily\ ultimate\ pass\ benefit\ program|ultimate\ pass\ benefit\ for\ part\-timers|ultimate\ pass\ benefits\ for\ part\-timers|ultimate\ pass\ benefit\ for\ part\-time\ staff|ultimate\ pass\ benefit\ for\ full\-time\ staff|complimentary\ ultimate\ pass\ benefit|complimentary\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ for\ vendors|ultimate\ pass\ benefits\ for\ vendors|ultimate\ pass\ benefit\ onsite|ultimate\ pass\ benefits\ onsite|ultimate\ pass\ benefit\ on\-site|ultimate\ pass\ benefit\ for\ seasonal\ staff|ultimate\ pass\ benefits\ for\ seasonal\ staff|ultimate\ pass\ benefit\ for\ temporary\ staff|ultimate\ pass\ benefits\ for\ temporary\ staff|ultimate\ pass\ benefit\ for\ contract\ staff|ultimate\ pass\ benefits\ for\ contract\ staff|ultimate\ pass\ benefits\ for\ on\-site\ staff|ultimate\ pass\ benefits\ for\ on\-site\ employees|ultimate\ pass\ benefits\ for\ hybrid\ staff|ultimate\ pass\ benefits\ for\ hybrid\ employees|ultimate\ pass\ benefit\ for\ hybrid\ team|ultimate\ pass\ benefits\ for\ hybrid\ team|ultimate\ pass\ benefits\ for\ remote\ workers|ultimate\ pass\ benefit\ for\ on\-site\ team|ultimate\ pass\ benefits\ for\ on\-site\ team|ultimate\ pass\ benefit\ for\ on\-site\ workers|ultimate\ pass\ benefits\ for\ on\-site\ workers|ultimate\ pass\ benefit\ included\ for\ everyone|ultimate\ pass\ benefits\ included\ for\ everyone|ultimate\ pass\ benefit\ \(free\)|ultimate\ pass\ benefits\ \(free\)|ultimate\ pass\ benefit\ for\ seasonal\ employees|ultimate\ pass\ benefit\ for\ temporary\ employees|seasonal\ ultimate\ pass\ benefit|temporary\ ultimate\ pass\ benefit|ultimate\ pass\ benefit\ for\ seasonal\ workers|ultimate\ pass\ benefits\ for\ seasonal\ workers|ultimate\ pass\ benefit\ for\ contract\ workers|ultimate\ pass\ benefits\ for\ contract\ workers|ultimate\ pass\ benefit\ for\ hybrid\ workers|ultimate\ pass\ benefits\ for\ hybrid\ workers|ultimate\ pass\ benefit\ options|ultimate\ pass\ benefits\ options|ultimate\ pass\ benefit\ option|ultimate\ pass\ benefit\ for\ volunteers|ultimate\ pass\ benefits\ for\ volunteers|ultimate\ pass\ benefits\?|ultimate\ pass\ benefits:|ultimate\ pass\ benefits\.|ultimate\ pass\ benefits!|ultimate\ pass\ benefits\)|ultimate\ pass\ benefit\ included\ for\ all|employees\ ultimate\ pass\ benefit|employees\ ultimate\ pass\ benefits|a\ ultimate\ pass\ benefit\ for\ employees|a\ ultimate\ pass\ benefit\ for\ staff|the\ ultimate\ pass\ benefit\ for\ employees|the\ ultimate\ pass\ benefit\ for\ staff|ultimate\ pass\ benefit\ for\ the\ whole\ team|ultimate\ pass\ benefits\ for\ the\ whole\ team|ultimate\ pass\ benefit\ for\ everybody|ultimate\ pass\ benefits\ for\ everybody|paid\ ultimate\ pass\ benefit|paid\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ reimbursement|ultimate\ pass\ benefits\ reimbursement|ultimate\ pass\ benefit\ for\ new\ staff|ultimate\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ ultimate\ pass\ benefit|includes\ generous\ ultimate\ pass\ benefit|ultimate\ pass\ benefit\ for\ new\ employees|ultimate\ pass\ benefits\ for\ new\ employees|ultimate\ pass\ benefit\ for\ all|ultimate\ pass\ benefits\ for\ all|ultimate\ pass\ benefit\ for\ the\ staff|ultimate\ pass\ benefits\ for\ the\ staff|ultimate\ pass\ benefit\ for\ the\ employees|ultimate\ pass\ benefits\ for\ the\ employees|ultimate\ pass\ benefit\ for\ people|ultimate\ pass\ benefits\ for\ people|ultimate\ pass\ benefit\ for\ the\ office|ultimate\ pass\ benefits\ for\ the\ office|offers\ ultimate\ pass\ benefit|offers\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ at\ no\ cost|ultimate\ pass\ benefits\ at\ no\ cost|ultimate\ pass\ benefit\ annually|ultimate\ pass\ benefits\ annually|ultimate\ pass\ benefit\ yearly|ultimate\ pass\ benefits\ yearly|ultimate\ pass\ benefit\ for\ staff\ members|ultimate\ pass\ benefits\ for\ staff\ members|ultimate\ pass\ benefit\ of\ \$75|ultimate\ pass\ benefit\ of\ \$150|ultimate\ pass\ benefit\ of\ \$1000|yearly\ ultimate\ pass\ benefit|yearly\ ultimate\ pass\ benefits|we\ offer\ a\ ultimate\ pass\ benefit|we\ offer\ ultimate\ pass\ benefit|ultimate\ pass\ benefit\ applies|ultimate\ pass\ benefits\ apply|ultimate\ pass\ benefit\ eligibility|ultimate\ pass\ benefits\ eligibility|ultimate\ pass\ benefit\ for\ freelancers|ultimate\ pass\ benefits\ for\ freelancers|ultimate\ pass\ benefit\ for\ gig\ workers|ultimate\ pass\ benefit\ for\ shift\ workers|ultimate\ pass\ benefit\ for\ night\ staff|ultimate\ pass\ benefit\ for\ weekend\ staff|ultimate\ pass\ benefit\ for\ hourly\ staff|ultimate\ pass\ benefit\ for\ managers|ultimate\ pass\ benefit\ for\ directors|ultimate\ pass\ benefit\ for\ drivers|ultimate\ pass\ benefit\ for\ nurses|ultimate\ pass\ benefit\ for\ trainees|ultimate\ pass\ benefit\ for\ part\-time\ workers|ultimate\ pass\ benefits\ for\ part\-time\ workers|ultimate\ pass\ benefit\ for\ full\-time\ workers|ultimate\ pass\ benefits\ for\ full\-time\ workers|ultimate\ pass\ benefit\ for\ our\ contractors|ultimate\ pass\ benefits\ for\ our\ contractors|ultimate\ pass\ benefit\ of\ \$250|ultimate\ pass\ benefit\ of\ \$300|ultimate\ pass\ benefit\ worth\ \$100|ultimate\ pass\ benefit\ worth\ \$500|ultimate\ pass\ benefit\ up\ to\ \$100|ultimate\ pass\ benefits\ up\ to\ \$100|ultimate\ pass\ benefit\ \(monthly\)|ultimate\ pass\ benefits\ \(monthly\)|ultimate\ pass\ benefit\ \(remote\)|ultimate\ pass\ benefit\ \(for\ employees\)|ultimate\ pass\ benefit\ subsidy|ultimate\ pass\ benefit\ discount|ultimate\ pass\ benefit\ voucher|subsidized\ ultimate\ pass\ benefit|subsidized\ ultimate\ pass\ benefits|company\ ultimate\ pass\ benefit|company\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ –\ program|ultimate\ pass\ benefit\ –\ included|ultimate\ pass\ benefit!!|ultimate\ pass\ benefits!!|ultimate\ pass\ benefit!\?|ultimate\ pass\ benefit\ for\ students|ultimate\ pass\ benefits\ for\ students|ultimate\ pass\ benefit\ for\ learners|ultimate\ pass\ benefits\ for\ learners|ultimate\ pass\ benefit\ for\ pupils|ultimate\ pass\ benefit\ for\ teachers|ultimate\ pass\ benefit\ for\ parents|ultimate\ pass\ benefit\ for\ graduates|ultimate\ pass\ benefit\ for\ alumni|ultimate\ pass\ benefit\ for\ a\ student|student\ ultimate\ pass\ benefit|student\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ credit|ultimate\ pass\ benefits\ credit|ultimate\ pass\ benefit\ credits|ultimate\ pass\ benefit\ worth\ \$250|ultimate\ pass\ benefits\ worth\ \$250|ultimate\ pass\ benefit\ worth\ \$50|ultimate\ pass\ benefit\ worth\ \$200|ultimate\ pass\ benefit\ worth\ \$75|ultimate\ pass\ benefit\ worth\ \$150|ultimate\ pass\ benefit\ of\ \$500|ultimate\ pass\ benefits\ of\ \$500|ultimate\ pass\ benefit\ up\ to\ \$250|ultimate\ pass\ benefits\ up\ to\ \$250|ultimate\ pass\ benefit\ allowance|ultimate\ pass\ benefits\ allowance|ultimate\ pass\ benefit\ cashback|ultimate\ pass\ benefit\ rebate|ultimate\ pass\ benefit\ refund|ultimate\ pass\ benefit\-programs|ultimate\ pass\ benefits\-programs|ultimate\ pass\ benefit\-plans|ultimate\ pass\ benefit\-packages|ultimate\ pass\ benefit–program|ultimate\ pass\ benefit–programs|ultimate\ pass\ benefit–plan|ultimate\ pass\ benefit–plans|ultimate\ pass\ benefit–package|ultimate\ pass\ benefit–packages|ultimate\ pass\ benefits–program|ultimate\ pass\ benefits–programs|ultimate\ pass\ benefit—program|ultimate\ pass\ benefit—programs|ultimate\ pass\ benefit—plan|ultimate\ pass\ benefit—package|ultimate\ pass\ benefit\ \(staff\)|ultimate\ pass\ benefits\ \(staff\)|ultimate\ pass\ benefit\ \(employees\)|ultimate\ pass\ benefit\ \(team\)|ultimate\ pass\ benefit\ \(all\ staff\)|ultimate\ pass\ benefit\ \(everyone\)|ultimate\ pass\ benefit\ \(for\ staff\)|no\ ultimate\ pass\ benefit|no\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ policy|ultimate\ pass\ benefits\ policy|ultimate\ pass\ benefit\ policies|ultimate\ pass\ benefits–plan|ultimate\ pass\ benefits–plans|ultimate\ pass\ benefits–package|ultimate\ pass\ benefits–packages|ultimate\ pass\ benefits—program|ultimate\ pass\ benefits—programs|ultimate\ pass\ benefits—plan|ultimate\ pass\ benefits—plans|ultimate\ pass\ benefits—package|ultimate\ pass\ benefits—packages|ultimate\ pass\ benefit—plans|ultimate\ pass\ benefit—packages|ultimate\ pass\ benefit\-perk|ultimate\ pass\ benefit\-perks|ultimate\ pass\ benefits\-perk|ultimate\ pass\ benefit\-scheme|ultimate\ pass\ benefit\-schemes|ultimate\ pass\ benefit\-option|ultimate\ pass\ benefit\-options|ultimate\ pass\ benefit\-policy|ultimate\ pass\ benefit\-policies|ultimate\ pass\ benefit\-entitlement|ultimate\ pass\ benefit\-reimbursement|ultimate\ pass\ benefit\-stipend|ultimate\ pass\ benefit\-allowance|a\ ultimate\ pass\ benefit\ plan|a\ ultimate\ pass\ benefit\ plans|a\ ultimate\ pass\ benefit\ package|a\ ultimate\ pass\ benefit\ packages|a\ ultimate\ pass\ benefits\ plan|a\ ultimate\ pass\ benefits\ package|a\ ultimate\ pass\ benefit\ perk|a\ ultimate\ pass\ benefit\ scheme|a\ ultimate\ pass\ benefit\ policy|the\ ultimate\ pass\ benefit\ plan|the\ ultimate\ pass\ benefit\ package|the\ ultimate\ pass\ benefits\ plan|the\ ultimate\ pass\ benefits\ package|the\ ultimate\ pass\ benefit\ perk|the\ ultimate\ pass\ benefit\ scheme|ultimate\ pass\ benefit\ today|ultimate\ pass\ benefits\ today|ultimate\ pass\ benefit\ now|ultimate\ pass\ benefits\ now|ultimate\ pass\ benefit\ plan\ today|ultimate\ pass\ benefit\ program\ today|ultimate\ pass\ benefit\ of\ \$400|ultimate\ pass\ benefits\ of\ \$400|ultimate\ pass\ benefit\ worth\ \$400|ultimate\ pass\ benefits\ worth\ \$400|ultimate\ pass\ benefit\ up\ to\ \$400|ultimate\ pass\ benefits\ up\ to\ \$400|ultimate\ pass\ benefit\ of\ \$600|ultimate\ pass\ benefits\ of\ \$600|ultimate\ pass\ benefit\ worth\ \$600|ultimate\ pass\ benefits\ worth\ \$600|ultimate\ pass\ benefit\ up\ to\ \$600|ultimate\ pass\ benefits\ up\ to\ \$600|ultimate\ pass\ benefit\ of\ \$800|ultimate\ pass\ benefits\ of\ \$800|ultimate\ pass\ benefit\ worth\ \$800|ultimate\ pass\ benefits\ worth\ \$800|ultimate\ pass\ benefit\ up\ to\ \$800|ultimate\ pass\ benefits\ up\ to\ \$800|ultimate\ pass\ benefit\ for\ dads|ultimate\ pass\ benefits\ for\ dads|ultimate\ pass\ benefit\ for\ fathers|ultimate\ pass\ benefits\ for\ fathers|ultimate\ pass\ benefits\ for\ parents|ultimate\ pass\ benefit\ for\ crew|ultimate\ pass\ benefits\ for\ crew|ultimate\ pass\ benefit\ for\ aides|ultimate\ pass\ benefits\ for\ aides|ultimate\ pass\ benefit\ for\ temps|ultimate\ pass\ benefits\ for\ temps|ultimate\ pass\ benefit\ for\ helpers|ultimate\ pass\ benefits\ for\ helpers|ultimate\ pass\ benefit\ for\ apprentices|ultimate\ pass\ benefits\ for\ apprentices|ultimate\ pass\ benefit\ for\ applicants|ultimate\ pass\ benefits\ for\ applicants|ultimate\ pass\ benefit\ for\ candidates|ultimate\ pass\ benefits\ for\ candidates|ultimate\ pass\ benefit\ for\ executives|ultimate\ pass\ benefits\ for\ executives|ultimate\ pass\ benefit\ bonus|ultimate\ pass\ benefits\ bonus|ultimate\ pass\ benefit\ grant|ultimate\ pass\ benefits\ grant|ultimate\ pass\ benefit\ points|ultimate\ pass\ benefits\ points|ultimate\ pass\ benefit\ reward|ultimate\ pass\ benefits\ reward|ultimate\ pass\ benefit\ coverage|ultimate\ pass\ benefits\ coverage|ultimate\ pass\ benefit\ fund|ultimate\ pass\ benefits\ fund|ultimate\ pass\ benefit\ support|ultimate\ pass\ benefits\ support|additional\ ultimate\ pass\ benefit|additional\ ultimate\ pass\ benefits|extra\ ultimate\ pass\ benefit|extra\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ \$400|ultimate\ pass\ benefits\ \$400|ultimate\ pass\ benefit\ \$600|ultimate\ pass\ benefits\ \$600|ultimate\ pass\ benefit\ \$800|ultimate\ pass\ benefits\ \$800|ultimate\ pass\ benefit\ \$900|ultimate\ pass\ benefits\ \$900|ultimate\ pass\ benefit\ of\ \$900|ultimate\ pass\ benefits\ of\ \$900|ultimate\ pass\ benefit\ worth\ \$900|ultimate\ pass\ benefits\ worth\ \$900|ultimate\ pass\ benefit\ up\ to\ \$900|ultimate\ pass\ benefits\ up\ to\ \$900|ultimate\ pass\ benefit\ for\ moms|ultimate\ pass\ benefits\ for\ moms|ultimate\ pass\ benefit\ for\ mothers|ultimate\ pass\ benefits\ for\ mothers|ultimate\ pass\ benefit\ for\ kids|ultimate\ pass\ benefits\ for\ kids|ultimate\ pass\ benefit\ for\ children|ultimate\ pass\ benefits\ for\ children|ultimate\ pass\ benefit\ for\ seniors|ultimate\ pass\ benefits\ for\ seniors|ultimate\ pass\ benefit\ for\ retirees|ultimate\ pass\ benefits\ for\ retirees|ultimate\ pass\ benefit\ for\ veterans|ultimate\ pass\ benefits\ for\ veterans|ultimate\ pass\ benefit\ for\ spouses|ultimate\ pass\ benefits\ for\ spouses|ultimate\ pass\ benefit\ for\ partners|ultimate\ pass\ benefits\ for\ partners|ultimate\ pass\ benefit\ for\ families|ultimate\ pass\ benefits\ for\ families|ultimate\ pass\ benefit\ for\ dependents|ultimate\ pass\ benefits\ for\ dependents|ultimate\ pass\ benefit\ card|ultimate\ pass\ benefits\ card|ultimate\ pass\ benefit\ pass|ultimate\ pass\ benefits\ pass|ultimate\ pass\ benefit\ access|ultimate\ pass\ benefits\ access|ultimate\ pass\ benefit\ entry|ultimate\ pass\ benefits\ entry|ultimate\ pass\ benefit\ \$1000|ultimate\ pass\ benefits\ \$1000|ultimate\ pass\ benefit\ worth\ \$1000|ultimate\ pass\ benefits\ worth\ \$1000|ultimate\ pass\ benefit\ up\ to\ \$1000|ultimate\ pass\ benefits\ up\ to\ \$1000|ultimate\ pass\ benefit\ \$125|ultimate\ pass\ benefits\ \$125|ultimate\ pass\ benefit\ \$175|ultimate\ pass\ benefits\ \$175|ultimate\ pass\ benefit\ for\ grandparents|ultimate\ pass\ benefits\ for\ grandparents|ultimate\ pass\ benefit\ for\ toddlers|ultimate\ pass\ benefits\ for\ toddlers|ultimate\ pass\ benefit\ for\ infants|ultimate\ pass\ benefits\ for\ infants|ultimate\ pass\ benefit\ for\ babies|ultimate\ pass\ benefits\ for\ babies|ultimate\ pass\ benefit\ for\ teens|ultimate\ pass\ benefits\ for\ teens|ultimate\ pass\ benefit\ for\ teenagers|ultimate\ pass\ benefits\ for\ teenagers|ultimate\ pass\ benefit\ for\ adults|ultimate\ pass\ benefits\ for\ adults|ultimate\ pass\ benefit\ for\ women|ultimate\ pass\ benefits\ for\ women|ultimate\ pass\ benefit\ for\ men|ultimate\ pass\ benefits\ for\ men|ultimate\ pass\ benefit\ for\ girls|ultimate\ pass\ benefits\ for\ girls|ultimate\ pass\ benefit\ for\ boys|ultimate\ pass\ benefits\ for\ boys|ultimate\ pass\ benefit\ ticket|ultimate\ pass\ benefits\ ticket|ultimate\ pass\ benefits\ voucher|ultimate\ pass\ benefit\ membership|ultimate\ pass\ benefits\ membership|ultimate\ pass\ benefit\ subscription|ultimate\ pass\ benefits\ subscription|ultimate\ pass\ benefit\ \$1500|ultimate\ pass\ benefits\ \$1500|ultimate\ pass\ benefit\ worth\ \$1500|ultimate\ pass\ benefits\ worth\ \$1500|ultimate\ pass\ benefit\ up\ to\ \$1500|ultimate\ pass\ benefits\ up\ to\ \$1500|ultimate\ pass\ benefit\ \$225|ultimate\ pass\ benefits\ \$225|ultimate\ pass\ benefit\ \$275|ultimate\ pass\ benefits\ \$275|ultimate\ pass\ benefit\ is\ included|ultimate\ pass\ benefits\ are\ included|ultimate\ pass\ benefit\ is\ provided|ultimate\ pass\ benefits\ are\ provided|ultimate\ pass\ benefit\ \-\ included|ultimate\ pass\ benefits\ \-\ included|ultimate\ pass\ benefit\ \-\ provided|ultimate\ pass\ benefits\ \-\ provided|a\ monthly\ ultimate\ pass\ benefit|a\ monthly\ ultimate\ pass\ benefits|the\ monthly\ ultimate\ pass\ benefit|ultimate\ pass\ benefit\ per\ month|ultimate\ pass\ benefits\ per\ month|ultimate\ pass\ benefit\ per\ year|ultimate\ pass\ benefits\ per\ year|ultimate\ pass\ benefit\ \(worth\ \$100\)|ultimate\ pass\ benefits\ \(worth\ \$100\)|ultimate\ pass\ benefit\ \&\ more|ultimate\ pass\ benefits\ \&\ more|ultimate\ pass\ benefit\ from\ day\ one|ultimate\ pass\ benefits\ from\ day\ one|ultimate\ pass\ benefit\ for\ every\ employee|ultimate\ pass\ benefits\ for\ every\ employee|ultimate\ pass\ benefit\ for\ each\ employee|ultimate\ pass\ benefits\ for\ each\ employee|ultimate\ pass\ benefit\ for\ every\ worker|ultimate\ pass\ benefits\ for\ every\ worker|ultimate\ pass\ benefit\ for\ each\ worker|ultimate\ pass\ benefits\ for\ each\ worker|ultimate\ pass\ benefit\ for\ employee|ultimate\ pass\ benefits\ for\ employee|ultimate\ pass\ benefit\ for\ worker|ultimate\ pass\ benefits\ for\ worker|ultimate\ pass\ benefit\ for\ all\ the\ staff|ultimate\ pass\ benefits\ for\ all\ the\ staff|ultimate\ pass\ benefit\ for\ all\ the\ employees|ultimate\ pass\ benefits\ for\ all\ the\ employees|ultimate\ pass\ benefit\ perks|ultimate\ pass\ benefits\ perks|ultimate\ pass\ benefit\ weekly|ultimate\ pass\ benefits\ weekly|ultimate\ pass\ benefit\ \$700|ultimate\ pass\ benefits\ \$700|ultimate\ pass\ benefit\ \$500|ultimate\ pass\ benefits\ \$500|ultimate\ pass\ benefit\ worth\ \$950|ultimate\ pass\ benefits\ worth\ \$950|ultimate\ pass\ benefit\ worth\ \$700|ultimate\ pass\ benefits\ worth\ \$700|ultimate\ pass\ benefit\ up\ to\ \$700|ultimate\ pass\ benefits\ up\ to\ \$700|ultimate\ pass\ benefit\ for\ sons|ultimate\ pass\ benefits\ for\ sons|ultimate\ pass\ benefit\ for\ daughters|ultimate\ pass\ benefits\ for\ daughters|ultimate\ pass\ benefit\ for\ siblings|ultimate\ pass\ benefits\ for\ siblings|ultimate\ pass\ benefit\ for\ brothers|ultimate\ pass\ benefits\ for\ brothers|ultimate\ pass\ benefit\ for\ sisters|ultimate\ pass\ benefits\ for\ sisters|ultimate\ pass\ benefit\ for\ husbands|ultimate\ pass\ benefits\ for\ husbands|ultimate\ pass\ benefit\ for\ wives|ultimate\ pass\ benefits\ for\ wives|ultimate\ pass\ benefit\ for\ grandchildren|ultimate\ pass\ benefits\ for\ grandchildren|ultimate\ pass\ benefit\ for\ nieces|ultimate\ pass\ benefits\ for\ nieces|ultimate\ pass\ benefit\ for\ nephews|ultimate\ pass\ benefits\ for\ nephews|ultimate\ pass\ benefit\ for\ uncles|ultimate\ pass\ benefits\ for\ uncles|ultimate\ pass\ benefit\ for\ aunts|ultimate\ pass\ benefits\ for\ aunts|ultimate\ pass\ benefit\ for\ cousins|ultimate\ pass\ benefits\ for\ cousins|ultimate\ pass\ benefit\ wallet|ultimate\ pass\ benefits\ wallet|ultimate\ pass\ benefit\ gift|ultimate\ pass\ benefits\ gift|ultimate\ pass\ benefit\ coupon|ultimate\ pass\ benefits\ coupon|ultimate\ pass\ benefit\ deal|ultimate\ pass\ benefits\ deal|ultimate\ pass\ benefit\ credit\ card|ultimate\ pass\ benefits\ credit\ card|ultimate\ pass\ benefit\ gift\ card|ultimate\ pass\ benefits\ gift\ card|ultimate\ pass\ benefit\ \$2000|ultimate\ pass\ benefits\ \$2000|ultimate\ pass\ benefit\ worth\ \$2000|ultimate\ pass\ benefits\ worth\ \$2000|ultimate\ pass\ benefit\ up\ to\ \$2000|ultimate\ pass\ benefits\ up\ to\ \$2000|ultimate\ pass\ benefit\ \$325|ultimate\ pass\ benefits\ \$325|ultimate\ pass\ benefit\ \$375|ultimate\ pass\ benefits\ \$375|ultimate\ pass\ benefit…|ultimate\ pass\ benefits…|ultimate\ pass\ benefit\ …|ultimate\ pass\ benefits\ …|ultimate\ pass\ benefit\-|ultimate\ pass\ benefits\-|ultimate\ pass\ benefit\ \-|ultimate\ pass\ benefits\ \-|ultimate\ pass\ benefit–|ultimate\ pass\ benefits–|ultimate\ pass\ benefit—|ultimate\ pass\ benefits—|ultimate\ pass\ benefit\ wallet\ for\ employees|ultimate\ pass\ benefits\ wallet\ for\ employees|ultimate\ pass\ benefit\ wallet\ for\ staff|ultimate\ pass\ benefits\ wallet\ for\ staff|ultimate\ pass\ benefit\ for\ in\-laws|ultimate\ pass\ benefits\ for\ in\-laws|ultimate\ pass\ benefit\ for\ stepchildren|ultimate\ pass\ benefits\ for\ stepchildren|ultimate\ pass\ benefit\ for\ stepkids|ultimate\ pass\ benefits\ for\ stepkids|ultimate\ pass\ benefit\ for\ foster\ children|ultimate\ pass\ benefits\ for\ foster\ children|ultimate\ pass\ benefit\ for\ adopted\ children|ultimate\ pass\ benefits\ for\ adopted\ children|ultimate\ pass\ benefit\ for\ godchildren|ultimate\ pass\ benefits\ for\ godchildren|ultimate\ pass\ benefit\ for\ grandsons|ultimate\ pass\ benefits\ for\ grandsons|ultimate\ pass\ benefit\ for\ granddaughters|ultimate\ pass\ benefits\ for\ granddaughters|ultimate\ pass\ benefit\ for\ great\-grandchildren|ultimate\ pass\ benefits\ for\ great\-grandchildren|ultimate\ pass\ benefit\ for\ parents\-in\-law|ultimate\ pass\ benefits\ for\ parents\-in\-law|ultimate\ pass\ benefit\ for\ mothers\-in\-law|ultimate\ pass\ benefits\ for\ mothers\-in\-law|ultimate\ pass\ benefit\ for\ fathers\-in\-law|ultimate\ pass\ benefits\ for\ fathers\-in\-law|ultimate\ pass\ benefit\ for\ sisters\-in\-law|ultimate\ pass\ benefits\ for\ sisters\-in\-law|ultimate\ pass\ benefit\ for\ brothers\-in\-law|ultimate\ pass\ benefits\ for\ brothers\-in\-law|ultimate\ pass\ benefit\ check|ultimate\ pass\ benefits\ check|ultimate\ pass\ benefit\ payout|ultimate\ pass\ benefits\ payout|ultimate\ pass\ benefit\ app|ultimate\ pass\ benefits\ app|ultimate\ pass\ benefit\ portal|ultimate\ pass\ benefits\ portal|ultimate\ pass\ benefit\ account|ultimate\ pass\ benefits\ account|ultimate\ pass\ benefit\ balance|ultimate\ pass\ benefits\ balance|ultimate\ pass\ benefit\ \$2500|ultimate\ pass\ benefits\ \$2500|ultimate\ pass\ benefit\ worth\ \$2500|ultimate\ pass\ benefits\ worth\ \$2500|ultimate\ pass\ benefit\ up\ to\ \$2500|ultimate\ pass\ benefits\ up\ to\ \$2500|ultimate\ pass\ benefit\ \$100|ultimate\ pass\ benefits\ \$100|ultimate\ pass\ benefit\ \$425|ultimate\ pass\ benefits\ \$425|ultimate\ pass\ benefit\ \$475|ultimate\ pass\ benefits\ \$475|ultimate\ pass\ benefit\ each\ month|ultimate\ pass\ benefits\ each\ month|ultimate\ pass\ benefit\ every\ month|ultimate\ pass\ benefits\ every\ month|ultimate\ pass\ benefit\ each\ year|ultimate\ pass\ benefits\ each\ year|ultimate\ pass\ benefit\ every\ year|ultimate\ pass\ benefits\ every\ year|ultimate\ pass\ benefit\ each\ week|ultimate\ pass\ benefits\ each\ week|ultimate\ pass\ benefit\ every\ week|ultimate\ pass\ benefits\ every\ week|ultimate\ pass\ benefit\ each\ day|ultimate\ pass\ benefits\ each\ day|ultimate\ pass\ benefit\ every\ day|ultimate\ pass\ benefits\ every\ day|ultimate\ pass\ benefit\ per\ week|ultimate\ pass\ benefits\ per\ week|ultimate\ pass\ benefit\ per\ day|ultimate\ pass\ benefits\ per\ day|ultimate\ pass\ benefit;|ultimate\ pass\ benefits;|ultimate\ pass\ benefit,|ultimate\ pass\ benefits,|ultimate\ pass\ benefit\ check\ for\ employees|ultimate\ pass\ benefits\ check\ for\ employees|ultimate\ pass\ benefit\ account\ for\ staff|ultimate\ pass\ benefits\ account\ for\ staff|free\ ultimate\ pass\ benefits\ for\ all\ staff|free\ ultimate\ pass\ benefit\ for\ all\ employees|free\ ultimate\ pass\ benefits\ for\ all\ employees|free\ ultimate\ pass\ benefits\ for\ team|free\ ultimate\ pass\ benefit\ for\ volunteers|free\ ultimate\ pass\ benefits\ for\ volunteers|free\ ultimate\ pass\ benefit\ for\ workers|free\ ultimate\ pass\ benefits\ for\ workers|free\ ultimate\ pass\ benefit\ for\ everyone|free\ ultimate\ pass\ benefits\ for\ everyone|free\ ultimate\ pass\ benefit\ for\ team\ members|free\ ultimate\ pass\ benefits\ for\ team\ members|free\ ultimate\ pass\ benefit\ for\ colleagues|free\ ultimate\ pass\ benefits\ for\ colleagues|includes\ ultimate\ pass\ benefit\ for\ staff|includes\ ultimate\ pass\ benefits\ for\ staff|includes\ ultimate\ pass\ benefit\ for\ employees|includes\ ultimate\ pass\ benefits\ for\ employees|includes\ ultimate\ pass\ benefit\ for\ all\ staff|includes\ ultimate\ pass\ benefits\ for\ all\ staff|includes\ ultimate\ pass\ benefit\ for\ all\ employees|includes\ ultimate\ pass\ benefits\ for\ all\ employees|includes\ ultimate\ pass\ benefit\ for\ team|includes\ ultimate\ pass\ benefits\ for\ team|includes\ ultimate\ pass\ benefit\ for\ volunteers|includes\ ultimate\ pass\ benefits\ for\ volunteers|includes\ ultimate\ pass\ benefit\ for\ workers|includes\ ultimate\ pass\ benefits\ for\ workers|includes\ ultimate\ pass\ benefit\ for\ everyone|includes\ ultimate\ pass\ benefits\ for\ everyone|includes\ ultimate\ pass\ benefit\ for\ team\ members|includes\ ultimate\ pass\ benefits\ for\ team\ members|includes\ ultimate\ pass\ benefit\ for\ colleagues|includes\ ultimate\ pass\ benefits\ for\ colleagues|with\ ultimate\ pass\ benefit\ for\ staff|with\ ultimate\ pass\ benefits\ for\ staff|with\ ultimate\ pass\ benefit\ for\ employees|with\ ultimate\ pass\ benefits\ for\ employees|with\ ultimate\ pass\ benefit\ for\ all\ staff|with\ ultimate\ pass\ benefits\ for\ all\ staff|with\ ultimate\ pass\ benefit\ for\ all\ employees|with\ ultimate\ pass\ benefits\ for\ all\ employees|with\ ultimate\ pass\ benefit\ for\ team|with\ ultimate\ pass\ benefits\ for\ team|with\ ultimate\ pass\ benefit\ for\ volunteers|with\ ultimate\ pass\ benefits\ for\ volunteers|with\ ultimate\ pass\ benefit\ for\ workers|with\ ultimate\ pass\ benefits\ for\ workers|with\ ultimate\ pass\ benefit\ for\ everyone|with\ ultimate\ pass\ benefits\ for\ everyone|with\ ultimate\ pass\ benefit\ for\ team\ members|with\ ultimate\ pass\ benefits\ for\ team\ members|with\ ultimate\ pass\ benefit\ for\ colleagues|with\ ultimate\ pass\ benefits\ for\ colleagues|our\ ultimate\ pass\ benefits\ for\ employees|our\ ultimate\ pass\ benefit\ for\ all\ staff|our\ ultimate\ pass\ benefits\ for\ all\ staff|our\ ultimate\ pass\ benefit\ for\ all\ employees|our\ ultimate\ pass\ benefits\ for\ all\ employees|our\ ultimate\ pass\ benefits\ for\ team|our\ ultimate\ pass\ benefit\ for\ volunteers|our\ ultimate\ pass\ benefits\ for\ volunteers|our\ ultimate\ pass\ benefit\ for\ workers|our\ ultimate\ pass\ benefits\ for\ workers|our\ ultimate\ pass\ benefit\ for\ everyone|our\ ultimate\ pass\ benefits\ for\ everyone|our\ ultimate\ pass\ benefit\ for\ team\ members|our\ ultimate\ pass\ benefits\ for\ team\ members|our\ ultimate\ pass\ benefit\ for\ colleagues|our\ ultimate\ pass\ benefits\ for\ colleagues|your\ ultimate\ pass\ benefits\ for\ staff|your\ ultimate\ pass\ benefit\ for\ employees|your\ ultimate\ pass\ benefits\ for\ employees|your\ ultimate\ pass\ benefit\ for\ all\ staff|your\ ultimate\ pass\ benefits\ for\ all\ staff|your\ ultimate\ pass\ benefit\ for\ all\ employees|your\ ultimate\ pass\ benefits\ for\ all\ employees|your\ ultimate\ pass\ benefit\ for\ team|your\ ultimate\ pass\ benefits\ for\ team|your\ ultimate\ pass\ benefit\ for\ volunteers|your\ ultimate\ pass\ benefits\ for\ volunteers|your\ ultimate\ pass\ benefit\ for\ workers|your\ ultimate\ pass\ benefits\ for\ workers|your\ ultimate\ pass\ benefit\ for\ everyone|your\ ultimate\ pass\ benefits\ for\ everyone|your\ ultimate\ pass\ benefit\ for\ team\ members|your\ ultimate\ pass\ benefits\ for\ team\ members|your\ ultimate\ pass\ benefit\ for\ colleagues|your\ ultimate\ pass\ benefits\ for\ colleagues|ultimate\ pass\ benefit\ for\ widows|ultimate\ pass\ benefits\ for\ widows|ultimate\ pass\ benefit\ for\ widowers|ultimate\ pass\ benefits\ for\ widowers|ultimate\ pass\ benefit\ for\ orphans|ultimate\ pass\ benefits\ for\ orphans|ultimate\ pass\ benefit\ for\ foster\ parents|ultimate\ pass\ benefits\ for\ foster\ parents|ultimate\ pass\ benefit\ for\ single\ parents|ultimate\ pass\ benefits\ for\ single\ parents|ultimate\ pass\ benefit\ for\ new\ parents|ultimate\ pass\ benefits\ for\ new\ parents|ultimate\ pass\ benefit\ for\ expecting\ mothers|ultimate\ pass\ benefits\ for\ expecting\ mothers|ultimate\ pass\ benefit\ for\ pregnant\ women|ultimate\ pass\ benefits\ for\ pregnant\ women|ultimate\ pass\ benefit\ helpline|ultimate\ pass\ benefits\ helpline|ultimate\ pass\ benefit\ hotline|ultimate\ pass\ benefits\ hotline|ultimate\ pass\ benefit\ center|ultimate\ pass\ benefits\ center|ultimate\ pass\ benefit\ centre|ultimate\ pass\ benefits\ centre|ultimate\ pass\ benefit\ office|ultimate\ pass\ benefits\ office|ultimate\ pass\ benefit\ desk|ultimate\ pass\ benefits\ desk|ultimate\ pass\ benefit\ line|ultimate\ pass\ benefits\ line|ultimate\ pass\ benefit\ \$3000|ultimate\ pass\ benefits\ \$3000|ultimate\ pass\ benefit\ worth\ \$3000|ultimate\ pass\ benefits\ worth\ \$3000|ultimate\ pass\ benefit\ up\ to\ \$3000|ultimate\ pass\ benefits\ up\ to\ \$3000|ultimate\ pass\ benefit\ \$525|ultimate\ pass\ benefits\ \$525|ultimate\ pass\ benefit\ \$575|ultimate\ pass\ benefits\ \$575|ultimate\ pass\ benefit\ twice\ a\ month|ultimate\ pass\ benefits\ twice\ a\ month|ultimate\ pass\ benefit\ twice\ a\ year|ultimate\ pass\ benefits\ twice\ a\ year|ultimate\ pass\ benefit\ once\ a\ month|ultimate\ pass\ benefits\ once\ a\ month|ultimate\ pass\ benefit\ once\ a\ year|ultimate\ pass\ benefits\ once\ a\ year|ultimate\ pass\ benefit\.\.|ultimate\ pass\ benefits\.\.|free\ ultimate\-pass\ benefit|free\ ultimate\-pass\ benefits|includes\ ultimate\-pass\ benefit|includes\ ultimate\-pass\ benefits|with\ ultimate\-pass\ benefit|with\ ultimate\-pass\ benefits|our\ ultimate\-pass\ benefit|our\ ultimate\-pass\ benefits|your\ ultimate\-pass\ benefit|your\ ultimate\-pass\ benefits|a\ ultimate\-pass\ benefits|the\ ultimate\-pass\ benefit|monthly\ ultimate\-pass\ benefit|monthly\ ultimate\-pass\ benefits|annual\ ultimate\-pass\ benefit|annual\ ultimate\-pass\ benefits|generous\ ultimate\-pass\ benefit|generous\ ultimate\-pass\ benefits|paid\ ultimate\-pass\ benefit|paid\ ultimate\-pass\ benefits|ultimate\-pass\ benefits\ for\ employees|ultimate\-pass\ benefits\ for\ all\ staff|ultimate\-pass\ benefits\ for\ all\ employees|ultimate\-pass\ benefits\ for\ team|ultimate\-pass\ benefit\ for\ volunteers|ultimate\-pass\ benefits\ for\ volunteers|ultimate\-pass\ benefit\ for\ workers|ultimate\-pass\ benefits\ for\ workers|ultimate\-pass\ benefit\ for\ everyone|ultimate\-pass\ benefits\ for\ everyone|ultimate\-pass\ benefit\ for\ team\ members|ultimate\-pass\ benefits\ for\ team\ members|ultimate\-pass\ benefit\ for\ colleagues|ultimate\-pass\ benefits\ for\ colleagues|ultimate\-pass\ benefit\ for\ contractors|ultimate\-pass\ benefits\ for\ contractors|ultimate\-pass\ benefit\ for\ interns|ultimate\-pass\ benefits\ for\ interns|ultimate\-pass\ benefit\ package|ultimate\-pass\ benefits\ package|ultimate\-pass\ benefit\ scheme|ultimate\-pass\ benefits\ scheme|ultimate\-pass\ benefit\ policy|ultimate\-pass\ benefits\ policy|ultimate\-pass\ benefit\ perk|ultimate\-pass\ benefits\ perk|ultimate\-pass\ benefit\ options|ultimate\-pass\ benefits\ options|ultimate\ pass\ benefit\ \$3500|ultimate\ pass\ benefits\ \$3500|ultimate\ pass\ benefit\ worth\ \$3500|ultimate\ pass\ benefits\ worth\ \$3500|ultimate\ pass\ benefit\ up\ to\ \$3500|ultimate\ pass\ benefits\ up\ to\ \$3500|ultimate\ pass\ benefit\ \$625|ultimate\ pass\ benefits\ \$625|ultimate\ pass\ benefit\ \$675|ultimate\ pass\ benefits\ \$675|ultimate\ pass\ benefit\ for\ stepparents|ultimate\ pass\ benefits\ for\ stepparents|ultimate\ pass\ benefit\ for\ stepmothers|ultimate\ pass\ benefits\ for\ stepmothers|ultimate\ pass\ benefit\ for\ stepfathers|ultimate\ pass\ benefits\ for\ stepfathers|ultimate\ pass\ benefit\ for\ godparents|ultimate\ pass\ benefits\ for\ godparents|ultimate\ pass\ benefit\ for\ godmothers|ultimate\ pass\ benefits\ for\ godmothers|ultimate\ pass\ benefit\ for\ godfathers|ultimate\ pass\ benefits\ for\ godfathers|ultimate\ pass\ benefit\ for\ boyfriends|ultimate\ pass\ benefits\ for\ boyfriends|ultimate\ pass\ benefit\ for\ girlfriends|ultimate\ pass\ benefits\ for\ girlfriends|ultimate\ pass\ benefit\ marketplace|ultimate\ pass\ benefits\ marketplace|ultimate\ pass\ benefit\ store|ultimate\ pass\ benefits\ store|ultimate\ pass\ benefit\ shop|ultimate\ pass\ benefits\ shop|ultimate\ pass\ benefit\ catalog|ultimate\ pass\ benefits\ catalog|ultimate\ pass\ benefit\ catalogue|ultimate\ pass\ benefits\ catalogue|ultimate\ pass\ benefit\ directory|ultimate\ pass\ benefits\ directory|ultimate\ pass\ benefit\ guide|ultimate\ pass\ benefits\ guide|ultimate\ pass\ benefit\ handbook|ultimate\ pass\ benefits\ handbook|ultimate\ pass\ benefit\ every\ other\ month|ultimate\ pass\ benefits\ every\ other\ month|ultimate\ pass\ benefit\ every\ other\ year|ultimate\ pass\ benefits\ every\ other\ year|ultimate\ pass\ benefit\ every\ other\ week|ultimate\ pass\ benefits\ every\ other\ week|ultimate\ pass\ benefit\ twice\ weekly|ultimate\ pass\ benefits\ twice\ weekly|ultimate\ pass\ benefit\ twice\ monthly|ultimate\ pass\ benefits\ twice\ monthly|ultimate\ pass\ benefit\ twice\ yearly|ultimate\ pass\ benefits\ twice\ yearly|ultimate\ pass\ benefit\ once\ weekly|ultimate\ pass\ benefits\ once\ weekly|ultimate\ pass\ benefits\.\.\.|"ultimate\ pass\ benefit"|"ultimate\ pass\ benefits"|'ultimate\ pass\ benefit'|'ultimate\ pass\ benefits'|“ultimate\ pass\ benefit”|“ultimate\ pass\ benefits”|‘ultimate\ pass\ benefit’|‘ultimate\ pass\ benefits’|\[ultimate\ pass\ benefit\]|\[ultimate\ pass\ benefits\]|\{ultimate\ pass\ benefit\}|\{ultimate\ pass\ benefits\}|«ultimate\ pass\ benefit»|«ultimate\ pass\ benefits»|\(ultimate\ pass\ benefit|\(ultimate\ pass\ benefits|\[ultimate\ pass\ benefit|\[ultimate\ pass\ benefits|ultimate​\ pass\ benefit|ultimate​\ pass\ benefits|ultimate\ pass\ bene​fit|ultimate\ pass\ bene​fits|ultimate‌\ pass\ benefit|ultimate‌\ pass\ benefits|ultimate\ pass\ bene‌fit|ultimate\ pass\ bene‌fits|ultimate‍\ pass\ benefit|ultimate‍\ pass\ benefits|ultimate\ pass\ bene‍fit|ultimate\ pass\ bene‍fits|ultimate­\ pass\ benefit|ultimate­\ pass\ benefits|ultimate\ pass\ bene­fit|ultimate\ pass\ bene­fits|ultimate⁠\ pass\ benefit|ultimate⁠\ pass\ benefits|ultimate\ pass\ bene⁠fit|ultimate\ pass\ bene⁠fits|ultimate﻿\ pass\ benefit|ultimate﻿\ pass\ benefits|ultimate\ pass\ bene﻿fit|ultimate\ pass\ bene﻿fits|ultimate\ pass\ benefit\ \&\ perks|ultimate\ pass\ benefits\ \&\ perks|ultimate\ pass\ benefit\ \+\ perks|ultimate\ pass\ benefits\ \+\ perks|ultimate\ pass\ benefit\ \&\ benefits|ultimate\ pass\ benefits\ \&\ benefits|ultimate\ pass\ benefit\ \+\ benefits|ultimate\ pass\ benefits\ \+\ benefits|ultimate\ pass\ benefit\ \&\ extras|ultimate\ pass\ benefits\ \&\ extras|ultimate\ pass\ benefit\ \+\ extras|ultimate\ pass\ benefits\ \+\ extras|plus\ ultimate\ pass\ benefit|plus\ ultimate\ pass\ benefits|plus\ ultimate\ pass\ benefit\ program|plus\ ultimate\ pass\ benefits\ program|also\ ultimate\ pass\ benefit|also\ ultimate\ pass\ benefits|also\ ultimate\ pass\ benefit\ program|also\ ultimate\ pass\ benefits\ program|our\ ultimate\ pass\ benefit\ scheme|our\ ultimate\ pass\ benefits\ scheme|our\ ultimate\ pass\ benefit\ perk|our\ ultimate\ pass\ benefits\ perk|your\ ultimate\ pass\ benefits\ program|your\ ultimate\ pass\ benefits\ plan|your\ ultimate\ pass\ benefit\ package|your\ ultimate\ pass\ benefits\ package|your\ ultimate\ pass\ benefit\ scheme|your\ ultimate\ pass\ benefits\ scheme|your\ ultimate\ pass\ benefit\ perk|your\ ultimate\ pass\ benefits\ perk|the\ ultimate\ pass\ benefits\ program|the\ ultimate\ pass\ benefits\ scheme|the\ ultimate\ pass\ benefits\ perk|a\ ultimate\ pass\ benefits\ scheme|a\ ultimate\ pass\ benefits\ perk|free\ ultimate\ pass\ benefit\ package|free\ ultimate\ pass\ benefits\ package|free\ ultimate\ pass\ benefit\ scheme|free\ ultimate\ pass\ benefits\ scheme|free\ ultimate\ pass\ benefit\ perk|free\ ultimate\ pass\ benefits\ perk|staff\ ultimate\ pass\ benefits\ program|staff\ ultimate\ pass\ benefit\ plan|staff\ ultimate\ pass\ benefits\ plan|staff\ ultimate\ pass\ benefit\ package|staff\ ultimate\ pass\ benefits\ package|staff\ ultimate\ pass\ benefit\ scheme|staff\ ultimate\ pass\ benefits\ scheme|staff\ ultimate\ pass\ benefit\ perk|staff\ ultimate\ pass\ benefits\ perk|employee\ ultimate\ pass\ benefits\ plan|employee\ ultimate\ pass\ benefit\ package|employee\ ultimate\ pass\ benefits\ package|employee\ ultimate\ pass\ benefit\ scheme|employee\ ultimate\ pass\ benefits\ scheme|employee\ ultimate\ pass\ benefit\ perk|employee\ ultimate\ pass\ benefits\ perk|monthly\ ultimate\ pass\ benefit\ scheme|monthly\ ultimate\ pass\ benefits\ scheme|monthly\ ultimate\ pass\ benefit\ perk|monthly\ ultimate\ pass\ benefits\ perk|annual\ ultimate\ pass\ benefits\ program|annual\ ultimate\ pass\ benefits\ plan|annual\ ultimate\ pass\ benefits\ package|annual\ ultimate\ pass\ benefit\ scheme|annual\ ultimate\ pass\ benefits\ scheme|annual\ ultimate\ pass\ benefit\ perk|annual\ ultimate\ pass\ benefits\ perk|generous\ ultimate\ pass\ benefits\ plan|generous\ ultimate\ pass\ benefits\ package|generous\ ultimate\ pass\ benefit\ scheme|generous\ ultimate\ pass\ benefits\ scheme|generous\ ultimate\ pass\ benefit\ perk|generous\ ultimate\ pass\ benefits\ perk|paid\ ultimate\ pass\ benefit\ program|paid\ ultimate\ pass\ benefits\ program|paid\ ultimate\ pass\ benefit\ plan|paid\ ultimate\ pass\ benefits\ plan|paid\ ultimate\ pass\ benefit\ package|paid\ ultimate\ pass\ benefits\ package|paid\ ultimate\ pass\ benefit\ scheme|paid\ ultimate\ pass\ benefits\ scheme|paid\ ultimate\ pass\ benefit\ perk|paid\ ultimate\ pass\ benefits\ perk|includes\ ultimate\ pass\ benefits\ program|includes\ ultimate\ pass\ benefit\ plan|includes\ ultimate\ pass\ benefits\ plan|includes\ ultimate\ pass\ benefit\ package|includes\ ultimate\ pass\ benefits\ package|includes\ ultimate\ pass\ benefit\ scheme|includes\ ultimate\ pass\ benefits\ scheme|includes\ ultimate\ pass\ benefit\ perk|includes\ ultimate\ pass\ benefits\ perk|with\ ultimate\ pass\ benefit\ program|with\ ultimate\ pass\ benefits\ program|with\ ultimate\ pass\ benefit\ plan|with\ ultimate\ pass\ benefits\ plan|with\ ultimate\ pass\ benefit\ package|with\ ultimate\ pass\ benefits\ package|with\ ultimate\ pass\ benefit\ scheme|with\ ultimate\ pass\ benefits\ scheme|with\ ultimate\ pass\ benefit\ perk|with\ ultimate\ pass\ benefits\ perk|ultimate\ pass\ benefit\ for\ fiances|ultimate\ pass\ benefits\ for\ fiances|ultimate\ pass\ benefit\ for\ fiancees|ultimate\ pass\ benefits\ for\ fiancees|ultimate\ pass\ benefit\ for\ roommates|ultimate\ pass\ benefits\ for\ roommates|ultimate\ pass\ benefit\ for\ housemates|ultimate\ pass\ benefits\ for\ housemates|ultimate\ pass\ benefit\ for\ neighbors|ultimate\ pass\ benefits\ for\ neighbors|ultimate\ pass\ benefit\ for\ neighbours|ultimate\ pass\ benefits\ for\ neighbours|ultimate\ pass\ benefit\ for\ guests|ultimate\ pass\ benefits\ for\ guests|ultimate\ pass\ benefit\ for\ visitors|ultimate\ pass\ benefits\ for\ visitors|ultimate\ pass\ benefit\ lounge|ultimate\ pass\ benefits\ lounge|ultimate\ pass\ benefit\ room|ultimate\ pass\ benefits\ room|ultimate\ pass\ benefit\ space|ultimate\ pass\ benefits\ space|ultimate\ pass\ benefit\ area|ultimate\ pass\ benefits\ area|ultimate\ pass\ benefit\ zone|ultimate\ pass\ benefits\ zone|ultimate\ pass\ benefit\ corner|ultimate\ pass\ benefits\ corner|ultimate\ pass\ benefit\ hub|ultimate\ pass\ benefits\ hub|ultimate\ pass\ benefit\ club|ultimate\ pass\ benefits\ club|ultimate\ pass\ benefit\ \$4000|ultimate\ pass\ benefits\ \$4000|ultimate\ pass\ benefit\ worth\ \$4000|ultimate\ pass\ benefits\ worth\ \$4000|ultimate\ pass\ benefit\ up\ to\ \$4000|ultimate\ pass\ benefits\ up\ to\ \$4000|ultimate\ pass\ benefit\ \$725|ultimate\ pass\ benefits\ \$725|ultimate\ pass\ benefit\ \$775|ultimate\ pass\ benefits\ \$775|ultimate\ pass\ benefit\ every\ fortnight|ultimate\ pass\ benefits\ every\ fortnight|ultimate\ pass\ benefit\ fortnightly|ultimate\ pass\ benefits\ fortnightly|ultimate\ pass\ benefit\ biweekly|ultimate\ pass\ benefits\ biweekly|ultimate\ pass\ benefit\ every\ two\ weeks|ultimate\ pass\ benefits\ every\ two\ weeks|ultimate\ pass\ benefit\ every\ two\ months|ultimate\ pass\ benefits\ every\ two\ months|ultimate\ pass\ benefit\~|ultimate\ pass\ benefits\~|ultimate\ pass\ benefit\*|ultimate\ pass\ benefits\*|ultimate\ pass\ benefit\ for\ landlords|ultimate\ pass\ benefits\ for\ landlords|ultimate\ pass\ benefit\ for\ landladies|ultimate\ pass\ benefits\ for\ landladies|ultimate\ pass\ benefit\ for\ tenants|ultimate\ pass\ benefits\ for\ tenants|ultimate\ pass\ benefit\ for\ renters|ultimate\ pass\ benefits\ for\ renters|ultimate\ pass\ benefit\ for\ homeowners|ultimate\ pass\ benefits\ for\ homeowners|ultimate\ pass\ benefit\ for\ residents|ultimate\ pass\ benefits\ for\ residents|ultimate\ pass\ benefit\ for\ occupants|ultimate\ pass\ benefits\ for\ occupants|ultimate\ pass\ benefit\ for\ dwellers|ultimate\ pass\ benefits\ for\ dwellers|ultimate\ pass\ benefit\ for\ lodgers|ultimate\ pass\ benefits\ for\ lodgers|ultimate\ pass\ benefit\ for\ boarders|ultimate\ pass\ benefits\ for\ boarders|ultimate\ pass\ benefit\ arena|ultimate\ pass\ benefits\ arena|ultimate\ pass\ benefit\ stadium|ultimate\ pass\ benefits\ stadium|ultimate\ pass\ benefit\ venue|ultimate\ pass\ benefits\ venue|ultimate\ pass\ benefit\ campus|ultimate\ pass\ benefits\ campus|ultimate\ pass\ benefit\ facility|ultimate\ pass\ benefits\ facility|ultimate\ pass\ benefit\ complex|ultimate\ pass\ benefits\ complex|ultimate\ pass\ benefit\ pavilion|ultimate\ pass\ benefits\ pavilion|ultimate\ pass\ benefit\ terrace|ultimate\ pass\ benefits\ terrace|ultimate\ pass\ benefit\ balcony|ultimate\ pass\ benefits\ balcony|ultimate\ pass\ benefit\ deck|ultimate\ pass\ benefits\ deck|ultimate\ pass\ benefit\ patio|ultimate\ pass\ benefits\ patio|ultimate\ pass\ benefit\ \$4500|ultimate\ pass\ benefits\ \$4500|ultimate\ pass\ benefit\ worth\ \$4500|ultimate\ pass\ benefits\ worth\ \$4500|ultimate\ pass\ benefit\ up\ to\ \$4500|ultimate\ pass\ benefits\ up\ to\ \$4500|ultimate\ pass\ benefit\ \$825|ultimate\ pass\ benefits\ \$825|ultimate\ pass\ benefit\ \$875|ultimate\ pass\ benefits\ \$875|ultimate\ pass\ benefit\ each\ quarter|ultimate\ pass\ benefits\ each\ quarter|ultimate\ pass\ benefit\ per\ quarter|ultimate\ pass\ benefits\ per\ quarter|ultimate\ pass\ benefit\ every\ semester|ultimate\ pass\ benefits\ every\ semester|ultimate\ pass\ benefit\ each\ semester|ultimate\ pass\ benefits\ each\ semester|ultimate\ pass\ benefit\ per\ semester|ultimate\ pass\ benefits\ per\ semester|ultimate\ pass\ benefit\ every\ trimester|ultimate\ pass\ benefits\ every\ trimester|ultimate\ pass\ benefit\^|ultimate\ pass\ benefits\^|ultimate\ pass\ benefit\#|ultimate\ pass\ benefits\#|ultimate\ pass\ benefit@|ultimate\ pass\ benefits@|•ultimate\ pass\ benefit|•ultimate\ pass\ benefits|\*\ ultimate\ pass\ benefit|\*\ ultimate\ pass\ benefits|>\ ultimate\ pass\ benefit|>\ ultimate\ pass\ benefits|—\ ultimate\ pass\ benefit|—\ ultimate\ pass\ benefits|–\ ultimate\ pass\ benefit|–\ ultimate\ pass\ benefits|enjoy\ ultimate\ pass\ benefit|enjoy\ ultimate\ pass\ benefits|enjoy\ ultimate\ pass\ benefit\ program|enjoy\ ultimate\ pass\ benefits\ program|get\ ultimate\ pass\ benefit|get\ ultimate\ pass\ benefits|get\ ultimate\ pass\ benefit\ program|get\ ultimate\ pass\ benefits\ program|receive\ ultimate\ pass\ benefit|receive\ ultimate\ pass\ benefits|receive\ ultimate\ pass\ benefit\ program|receive\ ultimate\ pass\ benefits\ program|offering\ ultimate\ pass\ benefit|offering\ ultimate\ pass\ benefits|offering\ ultimate\ pass\ benefit\ program|offering\ ultimate\ pass\ benefits\ program|providing\ ultimate\ pass\ benefit|providing\ ultimate\ pass\ benefits|providing\ ultimate\ pass\ benefit\ program|providing\ ultimate\ pass\ benefits\ program|featuring\ ultimate\ pass\ benefit|featuring\ ultimate\ pass\ benefits|featuring\ ultimate\ pass\ benefit\ program|featuring\ ultimate\ pass\ benefits\ program|ultimate\ pass\ benefit\ \&\ rewards|ultimate\ pass\ benefits\ \&\ rewards|ultimate\ pass\ benefit\ \+\ rewards|ultimate\ pass\ benefits\ \+\ rewards|ultimate\ pass\ benefit\ \&\ savings|ultimate\ pass\ benefits\ \&\ savings|ultimate\ pass\ benefit\ \+\ savings|ultimate\ pass\ benefits\ \+\ savings|ultimate\ pass\ benefit\ \&\ discounts|ultimate\ pass\ benefits\ \&\ discounts|ultimate\ pass\ benefit\ \+\ discounts|ultimate\ pass\ benefits\ \+\ discounts|‹ultimate\ pass\ benefit›|‹ultimate\ pass\ benefits›|„ultimate\ pass\ benefit“|„ultimate\ pass\ benefits“|〈ultimate\ pass\ benefit〉|〈ultimate\ pass\ benefits〉|​ultimate\ pass\ benefit|​ultimate\ pass\ benefits|ultimate\ pass\ benefit​|ultimate\ pass\ benefits​|⁠ultimate\ pass\ benefit|⁠ultimate\ pass\ benefits|ultimate\ pass\ benefit⁠|ultimate\ pass\ benefits⁠|﻿ultimate\ pass\ benefit|﻿ultimate\ pass\ benefits|ultimate\ pass\ benefit﻿|ultimate\ pass\ benefits﻿|great\ ultimate\ pass\ benefit|great\ ultimate\ pass\ benefits|great\ ultimate\ pass\ benefit\ program|discounted\ ultimate\ pass\ benefit|discounted\ ultimate\ pass\ benefits|discounted\ ultimate\ pass\ benefit\ program|employer\-paid\ ultimate\ pass\ benefit|employer\-paid\ ultimate\ pass\ benefits|employer\-paid\ ultimate\ pass\ benefit\ program|company\-paid\ ultimate\ pass\ benefit|company\-paid\ ultimate\ pass\ benefits|company\-paid\ ultimate\ pass\ benefit\ program|exclusive\ ultimate\ pass\ benefit|exclusive\ ultimate\ pass\ benefits|exclusive\ ultimate\ pass\ benefit\ program|premium\ ultimate\ pass\ benefit|premium\ ultimate\ pass\ benefits|premium\ ultimate\ pass\ benefit\ program|ultimate\ pass\ benefit\ after\ probation|ultimate\ pass\ benefits\ after\ probation|ultimate\ pass\ benefit\ for\ part\-time\ employees|ultimate\ pass\ benefits\ for\ part\-time\ employees|ultimate\ pass\ benefit\ for\ full\-time\ employees|ultimate\ pass\ benefits\ for\ full\-time\ employees|ultimate\ pass\ benefit\?\?|ultimate\ pass\ benefits\?\?|ultimate\ pass\ benefits!\?|ultimate\ pass\ benefit\ for\ customers|ultimate\ pass\ benefits\ for\ customers|ultimate\ pass\ benefit\ for\ clients|ultimate\ pass\ benefits\ for\ clients|ultimate\ pass\ benefits\ for\ members|ultimate\ pass\ benefit\ for\ subscribers|ultimate\ pass\ benefits\ for\ subscribers|ultimate\ pass\ benefit\ for\ patrons|ultimate\ pass\ benefits\ for\ patrons|ultimate\ pass\ benefit\ for\ shoppers|ultimate\ pass\ benefits\ for\ shoppers|ultimate\ pass\ benefit\ for\ buyers|ultimate\ pass\ benefits\ for\ buyers|ultimate\ pass\ benefit\ for\ users|ultimate\ pass\ benefits\ for\ users|ultimate\ pass\ benefit\ studio|ultimate\ pass\ benefits\ studio|ultimate\ pass\ benefit\ gymnasium|ultimate\ pass\ benefits\ gymnasium|ultimate\ pass\ benefit\ courtyard|ultimate\ pass\ benefits\ courtyard|ultimate\ pass\ benefit\ garden|ultimate\ pass\ benefits\ garden|ultimate\ pass\ benefit\ rooftop|ultimate\ pass\ benefits\ rooftop|ultimate\ pass\ benefit\ clubhouse|ultimate\ pass\ benefits\ clubhouse|ultimate\ pass\ benefit\ lodge|ultimate\ pass\ benefits\ lodge|ultimate\ pass\ benefit\ resort|ultimate\ pass\ benefits\ resort|ultimate\ pass\ benefit\ \$5000|ultimate\ pass\ benefits\ \$5000|ultimate\ pass\ benefit\ worth\ \$5000|ultimate\ pass\ benefits\ worth\ \$5000|ultimate\ pass\ benefit\ up\ to\ \$5000|ultimate\ pass\ benefits\ up\ to\ \$5000|ultimate\ pass\ benefit\ \$925|ultimate\ pass\ benefits\ \$925|ultimate\ pass\ benefit\ \$975|ultimate\ pass\ benefits\ \$975|ultimate\ pass\ benefit\ per\ annum|ultimate\ pass\ benefits\ per\ annum|ultimate\ pass\ benefit\ each\ trimester|ultimate\ pass\ benefits\ each\ trimester|ultimate\ pass\ benefit\ per\ trimester|ultimate\ pass\ benefits\ per\ trimester|ultimate\ pass\ benefit\ every\ academic\ year|ultimate\ pass\ benefits\ every\ academic\ year|ultimate\ pass\ benefit\ each\ academic\ year|ultimate\ pass\ benefits\ each\ academic\ year|claim\ ultimate\ pass\ benefit|claim\ ultimate\ pass\ benefits|redeem\ ultimate\ pass\ benefit|redeem\ ultimate\ pass\ benefits|unlock\ ultimate\ pass\ benefit|unlock\ ultimate\ pass\ benefits|access\ ultimate\ pass\ benefit|access\ ultimate\ pass\ benefits|explore\ ultimate\ pass\ benefit|explore\ ultimate\ pass\ benefits|discover\ ultimate\ pass\ benefit|discover\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ \&\ bonuses|ultimate\ pass\ benefits\ \&\ bonuses|ultimate\ pass\ benefit\ \+\ bonuses|ultimate\ pass\ benefits\ \+\ bonuses|ultimate\ pass\ benefit\ \&\ offers|ultimate\ pass\ benefits\ \&\ offers|ultimate\ pass\ benefit\ \+\ offers|ultimate\ pass\ benefits\ \+\ offers|ultimate\ pass\ benefit\ \&\ deals|ultimate\ pass\ benefits\ \&\ deals|ultimate\ pass\ benefit\ \+\ deals|ultimate\ pass\ benefits\ \+\ deals|《ultimate\ pass\ benefit》|《ultimate\ pass\ benefits》|「ultimate\ pass\ benefit」|「ultimate\ pass\ benefits」|【ultimate\ pass\ benefit】|【ultimate\ pass\ benefits】|ultimate\ pass\ benefit%|ultimate\ pass\ benefits%|amazing\ ultimate\ pass\ benefit|amazing\ ultimate\ pass\ benefits|amazing\ ultimate\ pass\ benefit\ program|wonderful\ ultimate\ pass\ benefit|wonderful\ ultimate\ pass\ benefits|wonderful\ ultimate\ pass\ benefit\ program|outstanding\ ultimate\ pass\ benefit|outstanding\ ultimate\ pass\ benefits|outstanding\ ultimate\ pass\ benefit\ program|exceptional\ ultimate\ pass\ benefit|exceptional\ ultimate\ pass\ benefits|exceptional\ ultimate\ pass\ benefit\ program|special\ ultimate\ pass\ benefit|special\ ultimate\ pass\ benefits|special\ ultimate\ pass\ benefit\ program|unique\ ultimate\ pass\ benefit|unique\ ultimate\ pass\ benefits|unique\ ultimate\ pass\ benefit\ program|\$200\ ultimate\ pass\ benefit|\$200\ ultimate\ pass\ benefits|\$500\ ultimate\ pass\ benefit|\$500\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ up\ to\ \$500|ultimate\ pass\ benefits\ up\ to\ \$500|ultimate\ pass\ benefit\ on\ fridays|ultimate\ pass\ benefits\ on\ fridays|ultimate\ pass\ benefit\ on\ weekends|ultimate\ pass\ benefits\ on\ weekends|ultimate\ pass\ benefit\ every\ friday|ultimate\ pass\ benefit\ each\ friday|ultimate\ pass\ benefit\ for\ athletes|ultimate\ pass\ benefits\ for\ athletes|ultimate\ pass\ benefit\ for\ players|ultimate\ pass\ benefits\ for\ players|ultimate\ pass\ benefit\ for\ coaches|ultimate\ pass\ benefits\ for\ coaches|ultimate\ pass\ benefit\ for\ referees|ultimate\ pass\ benefits\ for\ referees|ultimate\ pass\ benefit\ for\ spectators|ultimate\ pass\ benefits\ for\ spectators|ultimate\ pass\ benefit\ for\ fans|ultimate\ pass\ benefits\ for\ fans|ultimate\ pass\ benefit\ for\ supporters|ultimate\ pass\ benefits\ for\ supporters|ultimate\ pass\ benefit\ field|ultimate\ pass\ benefits\ field|ultimate\ pass\ benefit\ court|ultimate\ pass\ benefits\ court|ultimate\ pass\ benefit\ pitch|ultimate\ pass\ benefits\ pitch|ultimate\ pass\ benefit\ rink|ultimate\ pass\ benefits\ rink|ultimate\ pass\ benefit\ pool|ultimate\ pass\ benefits\ pool|ultimate\ pass\ benefit\ track|ultimate\ pass\ benefits\ track|ultimate\ pass\ benefit\ trail|ultimate\ pass\ benefits\ trail|ultimate\ pass\ benefit\ beach|ultimate\ pass\ benefits\ beach|ultimate\ pass\ benefit\ \$5500|ultimate\ pass\ benefits\ \$5500|ultimate\ pass\ benefit\ worth\ \$5500|ultimate\ pass\ benefits\ worth\ \$5500|ultimate\ pass\ benefit\ up\ to\ \$5500|ultimate\ pass\ benefits\ up\ to\ \$5500|ultimate\ pass\ benefit\ \$1025|ultimate\ pass\ benefits\ \$1025|ultimate\ pass\ benefit\ \$1075|ultimate\ pass\ benefits\ \$1075|ultimate\ pass\ benefit\ each\ season|ultimate\ pass\ benefits\ each\ season|ultimate\ pass\ benefit\ per\ season|ultimate\ pass\ benefits\ per\ season|ultimate\ pass\ benefit\ every\ term|ultimate\ pass\ benefits\ every\ term|ultimate\ pass\ benefit\ each\ term|ultimate\ pass\ benefits\ each\ term|ultimate\ pass\ benefit\ per\ term|ultimate\ pass\ benefits\ per\ term|join\ ultimate\ pass\ benefit|join\ ultimate\ pass\ benefits|try\ ultimate\ pass\ benefit|try\ ultimate\ pass\ benefits|book\ ultimate\ pass\ benefit|book\ ultimate\ pass\ benefits|reserve\ ultimate\ pass\ benefit|reserve\ ultimate\ pass\ benefits|schedule\ ultimate\ pass\ benefit|schedule\ ultimate\ pass\ benefits|attend\ ultimate\ pass\ benefit|attend\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ \&\ prizes|ultimate\ pass\ benefits\ \&\ prizes|ultimate\ pass\ benefit\ \+\ prizes|ultimate\ pass\ benefits\ \+\ prizes|ultimate\ pass\ benefit\ \&\ gifts|ultimate\ pass\ benefits\ \&\ gifts|ultimate\ pass\ benefit\ \+\ gifts|ultimate\ pass\ benefits\ \+\ gifts|ultimate\ pass\ benefit\ \&\ treats|ultimate\ pass\ benefits\ \&\ treats|ultimate\ pass\ benefit\ \+\ treats|ultimate\ pass\ benefits\ \+\ treats|〔ultimate\ pass\ benefit〕|〔ultimate\ pass\ benefits〕|『ultimate\ pass\ benefit』|『ultimate\ pass\ benefits』|ultimate\ pass\ benefit_|ultimate\ pass\ benefits_|ultimate\ pass\ benefit>|ultimate\ pass\ benefits>|our\ weekly\ ultimate\ pass\ benefit|our\ weekly\ ultimate\ pass\ benefits|our\ monthly\ ultimate\ pass\ benefit|our\ monthly\ ultimate\ pass\ benefits|ultimate\ pass\ benefits\ of\ \$75|weekly\ ultimate\ pass\ benefits\ package|ultimate\ pass\ benefit\ for\ casual\ staff|ultimate\ pass\ benefits\ for\ casual\ staff|ultimate\ pass\ benefit\ for\ agency\ staff|ultimate\ pass\ benefits\ for\ agency\ staff|ultimate\ pass\ benefit\ for\ associates|ultimate\ pass\ benefits\ for\ associates|ultimate\ pass\ benefit\ for\ consultants|ultimate\ pass\ benefits\ for\ consultants|ultimate\ pass\ benefit\ for\ bar\ staff|ultimate\ pass\ benefits\ for\ bar\ staff|ultimate\ pass\ benefit\ for\ leadership|ultimate\ pass\ benefits\ for\ leadership|ultimate\ pass\ benefit\ for\ supervisors|ultimate\ pass\ benefits\ for\ supervisors|ultimate\ pass\ benefit\ of\ 200\ dollars|ultimate\ pass\ benefits\ of\ 200\ dollars|ultimate\ pass\ benefit\ for\ employees\ only|ultimate\ pass\ benefits\ for\ employees\ only|ultimate\ pass\ benefit\ up\ to\ \$50|ultimate\ pass\ benefits\ up\ to\ \$50|ultimate\ pass\ benefit\ \$50|ultimate\ pass\ benefits\ \$50|ultimate\ pass\ benefit\ \-\ free|ultimate\ pass\ benefits\ \-\ free|ultimate\ pass\ benefit\ starting\ now|ultimate\ pass\ benefits\ starting\ now|unlimited\ ultimate\ pass\ benefit|unlimited\ ultimate\ pass\ benefits|unlimited\ ultimate\ pass\ benefit\ program|full\ ultimate\ pass\ benefit|full\ ultimate\ pass\ benefits|full\ ultimate\ pass\ benefit\ program|comprehensive\ ultimate\ pass\ benefit|comprehensive\ ultimate\ pass\ benefits|comprehensive\ ultimate\ pass\ benefit\ program|onsite\ ultimate\ pass\ benefit|onsite\ ultimate\ pass\ benefits|onsite\ ultimate\ pass\ benefit\ program|on\-site\ ultimate\ pass\ benefit|on\-site\ ultimate\ pass\ benefits|on\-site\ ultimate\ pass\ benefit\ program|ultimate\ pass\ benefit\ programme|ultimate\ pass\ benefits\ programme|ultimate\ pass\ benefit\ programmes|ultimate\ pass\ benefit\ \(annual\)|ultimate\ pass\ benefits\ \(annual\)|ultimate\ pass\ benefit\ covered|ultimate\ pass\ benefits\ covered|ultimate\ pass\ benefit\ upon\ joining|ultimate\ pass\ benefits\ upon\ joining|ultimate\ pass\ benefit\ on\ joining|ultimate\ pass\ benefit\ when\ you\ join|ultimate\ pass\ benefit\ program:|ultimate\ pass\ benefit\ program\?|ultimate\ pass\ benefits\ program:|\*\*ultimate\ pass\ benefit\ program\*\*|\*ultimate\ pass\ benefit\ program\*|ultimate\ pass\ benefit\ deals|ultimate\ pass\ benefit\ offers|ultimate\ pass\ benefits\ deals|ultimate\ pass\ benefits\ offers|ultimate\ pass\ benefit\ included\?|ultimate\ pass\ benefits\ included\?|ultimate\ passes\ benefit|ultimate\ passes\ benefits|ultimate\ pass\ benefit\ guaranteed|ultimate\ pass\ benefits\ guaranteed|ultimate\ pass\ benefit\ on\ us|ultimate\ pass\ benefits\ on\ us|ultimate\ pass\ benefit\ too|ultimate\ pass\ benefits\ too|ultimate\ pass\ benefit\ in\ pay|ultimate\ pass\ benefits\ in\ pay|ultimate\ pass\ benefit\ \(level\ 2\)|ultimate\ pass\ benefits\ \(level\ 2\)|ultimate\ pass\ benefit\ level\ 2|ultimate\ pass\ benefits\ level\ 2|ultimate\ pass\ benefit\ \(level\ 3\)|ultimate\ pass\ benefit\ level\ 3|ultimate\ pass\ benefit\ \(optional\)|ultimate\ pass\ benefits\ \(optional\)|ultimate\ pass\ benefit\ \(voluntary\)|ultimate\ pass\ benefits\ \(voluntary\)|ultimate\ pass\ benefit\ \(elective\)|ultimate\ pass\ benefits\ \(elective\)|ultimate\ pass\ benefit\ \(extra\)|ultimate\ pass\ benefits\ \(extra\)|ultimate\ pass\ benefit\ \(bonus\)|ultimate\ pass\ benefits\ \(bonus\)|ultimate\ pass\ benefit\ \(additional\)|ultimate\ pass\ benefits\ \(additional\)|ultimate\ pass\ benefit\ \(available\)|ultimate\ pass\ benefits\ \(available\)|ultimate\ pass\ benefit\ \(offered\)|ultimate\ pass\ benefits\ \(offered\)|ultimate\ pass\ benefit\ \(provided\)|ultimate\ pass\ benefits\ \(provided\)|ultimate\ pass\ benefit\ \(complimentary\)|ultimate\ pass\ benefits\ \(complimentary\)|ultimate\ pass\ benefit\ \(free\ of\ charge\)|ultimate\ pass\ benefits\ \(free\ of\ charge\)|ultimate\ pass\ benefit\ \(at\ no\ cost\)|ultimate\ pass\ benefits\ \(at\ no\ cost\)|ultimate\ pass\ benefit\ \(where\ applicable\)|ultimate\ pass\ benefits\ \(where\ applicable\)|ultimate\ pass\ benefit\ \(subject\ to\ availability\)|ultimate\ pass\ benefits\ \(subject\ to\ availability\)|ultimate\ pass\ benefit\ \(terms\ apply\)|ultimate\ pass\ benefits\ \(terms\ apply\)|ultimate\ pass\ benefit\ optional|ultimate\ pass\ benefits\ optional|optional\ ultimate\ pass\ benefit|optional\ ultimate\ pass\ benefits|ultimate\ pass\ optional\ benefit|ultimate\ pass\ optional\ benefits|ultimate\ pass\ benefit\ as\ an\ extra|ultimate\ pass\ benefits\ as\ an\ extra|ultimate\ pass\ benefit\ as\ a\ bonus|ultimate\ pass\ benefits\ as\ a\ bonus|ultimate\ pass\ benefit\ where\ applicable|ultimate\ pass\ benefits\ where\ applicable|ultimate\ pass\ benefit\ subject\ to\ availability|ultimate\ pass\ benefits\ subject\ to\ availability|ultimate\ pass\ benefit\ terms\ apply|ultimate\ pass\ benefits\ terms\ apply|ultimate\ pass\ benefit\ at\ no\ extra\ cost|ultimate\ pass\ benefits\ at\ no\ extra\ cost|ultimate\ pass\ benefit\ free\ of\ charge|ultimate\ pass\ benefits\ free\ of\ charge|ultimate\ pass\ benefit\ at\ no\ charge|ultimate\ pass\ benefits\ at\ no\ charge|ultimate\ pass\ benefit\ as\ part\ of\ compensation|ultimate\ pass\ benefits\ as\ part\ of\ compensation|ultimate\ pass\ benefit\ available\ now|ultimate\ pass\ benefits\ available\ now|ultimate\ pass\ benefit\ to\ employees|ultimate\ pass\ benefits\ to\ employees|ultimate\ pass\ benefit\ offering|ultimate\ pass\ benefits\ offering|ultimate\ pass\ benefit\ as\ well|ultimate\ pass\ benefits\ as\ well|ultimate\ pass\ benefit\ daily|ultimate\ pass\ benefits\ daily|ultimate\ pass\ benefit\ at\ work|ultimate\ pass\ benefits\ at\ work|ultimate\ pass\ benefit\ on\ site|ultimate\ pass\ benefits\ on\ site|ultimate\ pass\ benefit\ program\ at\ work|ultimate\ pass\ benefit\ program\ on\ site|ultimate\ pass\ benefit—included|ultimate\ pass\ benefits—included|ultimate\ pass\ benefit\ \&\ program|ultimate\ pass\ benefits\ \&\ program|ultimate\ pass\ benefit\ \(no\ cost\)|ultimate\ pass\ benefits\ \(no\ cost\)|ultimate\ pass\ benefit\ for\ the\ season|ultimate\ pass\ benefits\ for\ the\ season|ultimate\ pass\ benefit\ annual|ultimate\ pass\ benefits\ annual|eligible\ for\ ultimate\ pass\ benefit|eligible\ for\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ eligible|ultimate\ pass\ benefits\ eligible|free\ ultimate\ pass\ benefit\ \(optional\)|free\ ultimate\ pass\ benefits\ \(optional\)|ultimate\ pass\ benefit\ \(perk\)|ultimate\ pass\ benefits\ \(perk\)|ultimate\ pass\ benefit\ \(yearly\)|ultimate\ pass\ benefits\ \(yearly\)|ultimate\ pass\ benefit\ \(seasonal\)|ultimate\ pass\ benefits\ \(seasonal\)|ultimate\ pass\ benefit\ \(unlimited\)|ultimate\ pass\ benefits\ \(unlimited\)|ultimate\ pass\ benefit\ \(for\ all\)|ultimate\ pass\ benefits\ \(for\ all\)|ultimate\ pass\ benefit\ \(season\)|ultimate\ pass\ benefits\ \(season\)|ultimate\ pass\ benefit\ for\ cousin|ultimate\ pass\ benefits\ for\ cousin|ultimate\ pass\ benefit\ for\ son|ultimate\ pass\ benefits\ for\ son|ultimate\ pass\ benefit\ for\ daughter|ultimate\ pass\ benefits\ for\ daughter|ultimate\ pass\ benefit\ for\ brother|ultimate\ pass\ benefits\ for\ brother|ultimate\ pass\ benefit\ for\ sister|ultimate\ pass\ benefits\ for\ sister|ultimate\ pass\ benefit\ for\ husband|ultimate\ pass\ benefits\ for\ husband|ultimate\ pass\ benefit\ for\ wife|ultimate\ pass\ benefits\ for\ wife|ultimate\ pass\ benefit\ for\ niece|ultimate\ pass\ benefits\ for\ niece|ultimate\ pass\ benefit\ for\ nephew|ultimate\ pass\ benefits\ for\ nephew|ultimate\ pass\ benefit\ for\ uncle|ultimate\ pass\ benefits\ for\ uncle|ultimate\ pass\ benefit\ for\ aunt|ultimate\ pass\ benefits\ for\ aunt|ultimate\ pass\ benefit\ for\ grandchild|ultimate\ pass\ benefits\ for\ grandchild|ultimate\ pass\ benefit\ for\ sibling|ultimate\ pass\ benefits\ for\ sibling|ultimate\ pass\ benefit\ for\ parent|ultimate\ pass\ benefits\ for\ parent|ultimate\ pass\ benefit\ for\ mother|ultimate\ pass\ benefits\ for\ mother|ultimate\ pass\ benefit\ for\ father|ultimate\ pass\ benefits\ for\ father|ultimate\ pass\ benefit\ for\ child|ultimate\ pass\ benefits\ for\ child|ultimate\ pass\ benefit\ for\ spouse|ultimate\ pass\ benefits\ for\ spouse|ultimate\ pass\ benefit\ for\ partner|ultimate\ pass\ benefits\ for\ partner|ultimate\ pass\ benefit\ for\ dependent|ultimate\ pass\ benefits\ for\ dependent|ultimate\ pass\ benefit\ for\ retiree|ultimate\ pass\ benefits\ for\ retiree|ultimate\ pass\ benefit\ for\ veteran|ultimate\ pass\ benefits\ for\ veteran|ultimate\ pass\ benefit\ for\ senior|ultimate\ pass\ benefits\ for\ senior|ultimate\ pass\ benefit\ for\ grandparent|ultimate\ pass\ benefits\ for\ grandparent|ultimate\ pass\ benefit\ for\ toddler|ultimate\ pass\ benefits\ for\ toddler|ultimate\ pass\ benefit\ for\ infant|ultimate\ pass\ benefits\ for\ infant|ultimate\ pass\ benefit\ for\ baby|ultimate\ pass\ benefits\ for\ baby|ultimate\ pass\ benefit\ for\ teen|ultimate\ pass\ benefits\ for\ teen|ultimate\ pass\ benefit\ for\ teenager|ultimate\ pass\ benefits\ for\ teenager|ultimate\ pass\ benefit\ for\ adult|ultimate\ pass\ benefits\ for\ adult|ultimate\ pass\ benefit\ for\ woman|ultimate\ pass\ benefits\ for\ woman|ultimate\ pass\ benefit\ for\ man|ultimate\ pass\ benefits\ for\ man|ultimate\ pass\ benefit\ for\ girl|ultimate\ pass\ benefits\ for\ girl|ultimate\ pass\ benefit\ for\ boy|ultimate\ pass\ benefits\ for\ boy|ultimate\ pass\ benefit\ for\ your\ family|ultimate\ pass\ benefits\ for\ your\ family|ultimate\ pass\ benefit\ for\ family|ultimate\ pass\ benefits\ for\ family|ultimate\ pass\ benefit\ for\ your\ friends|ultimate\ pass\ benefits\ for\ your\ friends|ultimate\ pass\ benefit\ program\ included|ultimate\ pass\ benefits\ program\ included|ultimate\ pass\ benefit\ package\ included|ultimate\ pass\ benefits\ package\ included|ultimate\ pass\ benefit\ plan\ included|ultimate\ pass\ benefits\ plan\ included|ultimate\ pass\ benefit\ for\ coworkers|ultimate\ pass\ benefits\ for\ coworkers|ultimate\ pass\ benefit\ for\ co\-workers|ultimate\ pass\ benefits\ for\ co\-workers|ultimate\ pass\ benefit\ for\ coworker|ultimate\ pass\ benefits\ for\ coworker|ultimate\ pass\ benefit\ tomorrow|ultimate\ pass\ benefits\ tomorrow|ultimate\ pass\ benefit\ forever|ultimate\ pass\ benefits\ forever|ultimate\ pass\ benefit\ plus|ultimate\ pass\ benefits\ plus|ultimate\ pass\ benefit\ tonight|ultimate\ pass\ benefits\ tonight|ultimate\ pass\ benefit\ always|ultimate\ pass\ benefits\ always|ultimate\ pass\ benefit\ gym|ultimate\ pass\ benefits\ gym|ultimate\ pass\ benefit\ \(gym\)|ultimate\ pass\ benefits\ \(gym\)|ultimate\ pass\ benefit\ for\ friend|ultimate\ pass\ benefits\ for\ friend|ultimate\ pass\ benefit\ for\ friends|ultimate\ pass\ benefits\ for\ friends|ultimate\ pass\ benefit\ for\ grandma|ultimate\ pass\ benefits\ for\ grandma|ultimate\ pass\ benefit\ for\ grandpa|ultimate\ pass\ benefits\ for\ grandpa|ultimate\ pass\ benefit\ for\ roommate|ultimate\ pass\ benefits\ for\ roommate|ultimate\ pass\ benefit\ for\ boyfriend|ultimate\ pass\ benefits\ for\ boyfriend|ultimate\ pass\ benefit\ for\ girlfriend|ultimate\ pass\ benefits\ for\ girlfriend|ultimate\ pass\ benefit\ of\ \$650|ultimate\ pass\ benefits\ of\ \$650|ultimate\ pass\ benefit\ worth\ \$650|ultimate\ pass\ benefits\ worth\ \$650|ultimate\ pass\ benefit\ up\ to\ \$650|ultimate\ pass\ benefits\ up\ to\ \$650|ultimate\ pass\ benefit\ \$650|ultimate\ pass\ benefits\ \$650|ultimate\ pass\ benefit\ of\ \$750|ultimate\ pass\ benefits\ of\ \$750|ultimate\ pass\ benefit\ worth\ \$750|ultimate\ pass\ benefits\ worth\ \$750|ultimate\ pass\ benefit\ up\ to\ \$750|ultimate\ pass\ benefits\ up\ to\ \$750|ultimate\ pass\ benefit\ \$750|ultimate\ pass\ benefits\ \$750|ultimate\ pass\ benefit\ of\ \$850|ultimate\ pass\ benefits\ of\ \$850|ultimate\ pass\ benefit\ worth\ \$850|ultimate\ pass\ benefits\ worth\ \$850|ultimate\ pass\ benefit\ up\ to\ \$850|ultimate\ pass\ benefits\ up\ to\ \$850|ultimate\ pass\ benefit\ \$850|ultimate\ pass\ benefits\ \$850|ultimate\ pass\ benefit\ \(pool\)|ultimate\ pass\ benefits\ \(pool\)|ultimate\ pass\ benefit\ \(court\)|ultimate\ pass\ benefits\ \(court\)|ultimate\ pass\ benefit\ \(field\)|ultimate\ pass\ benefits\ \(field\)|ultimate\ pass\ benefit\ \(track\)|ultimate\ pass\ benefits\ \(track\)|ultimate\ pass\ benefit\ \(rink\)|ultimate\ pass\ benefits\ \(rink\)|ultimate\ pass\ benefit\ \(studio\)|ultimate\ pass\ benefits\ \(studio\)|ultimate\ pass\ benefit"|ultimate\ pass\ benefits"|ultimate\ pass\ benefit'|ultimate\ pass\ benefits'|ultimate\ pass\ benefit\]|ultimate\ pass\ benefits\]|ultimate\ pass\ benefit\}|ultimate\ pass\ benefits\}|ultimate\ pass\ benefit”|ultimate\ pass\ benefits”|ultimate\ pass\ benefit’|ultimate\ pass\ benefits’|ultimate\ pass\ benefit»|ultimate\ pass\ benefits»|employer\ ultimate\ pass\ benefit|employer\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ paid|ultimate\ pass\ benefits\ paid|ultimate\ pass\ benefit\ quarterly|ultimate\ pass\ benefits\ quarterly|ultimate\ pass\ benefit\ 2x\ a\ month|ultimate\ pass\ benefits\ 2x\ a\ month|ultimate\ pass\ benefit\ 2x\ per\ month|ultimate\ pass\ benefits\ 2x\ per\ month|ultimate\ pass\ benefit\ 2x\ monthly|ultimate\ pass\ benefits\ 2x\ monthly|\-\ ultimate\ pass\ benefit|\-\ ultimate\ pass\ benefits|•\ ultimate\ pass\ benefit|•\ ultimate\ pass\ benefits|·\ ultimate\ pass\ benefit|·\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ —|ultimate\ pass\ benefits\ —|ultimate\ pass\ benefit\ •|ultimate\ pass\ benefits\ •|ultimate\ pass\ benefit\ \(sauna\)|ultimate\ pass\ benefits\ \(sauna\)|ultimate\ pass\ benefit\ \(spa\)|ultimate\ pass\ benefits\ \(spa\)|ultimate\ pass\ benefit\ sauna|ultimate\ pass\ benefits\ sauna|ultimate\ pass\ benefit\ spa|ultimate\ pass\ benefits\ spa|ultimate\ pass\ benefit\ for\ pets|ultimate\ pass\ benefits\ for\ pets|ultimate\ pass\ benefit\ for\ pet|ultimate\ pass\ benefits\ for\ pet|ultimate\ pass\ benefit\ plus\ perks|ultimate\ pass\ benefits\ plus\ perks|ultimate\ pass\ benefit\ plus\ benefits|ultimate\ pass\ benefits\ plus\ benefits|ultimate\ pass\ benefit\ plus\ extras|ultimate\ pass\ benefits\ plus\ extras|ultimate\ pass\ benefit\ plus\ rewards|ultimate\ pass\ benefits\ plus\ rewards|ultimate\ pass\ benefit\ plus\ bonuses|ultimate\ pass\ benefits\ plus\ bonuses|ultimate\ pass\ benefit\ of\ \$450|ultimate\ pass\ benefits\ of\ \$450|ultimate\ pass\ benefit\ worth\ \$450|ultimate\ pass\ benefits\ worth\ \$450|ultimate\ pass\ benefit\ up\ to\ \$450|ultimate\ pass\ benefits\ up\ to\ \$450|ultimate\ pass\ benefit\ \$450|ultimate\ pass\ benefits\ \$450|ultimate\ pass\ benefit\ of\ \$550|ultimate\ pass\ benefits\ of\ \$550|ultimate\ pass\ benefit\ worth\ \$550|ultimate\ pass\ benefits\ worth\ \$550|ultimate\ pass\ benefit\ up\ to\ \$550|ultimate\ pass\ benefits\ up\ to\ \$550|ultimate\ pass\ benefit\ \$550|ultimate\ pass\ benefits\ \$550|ultimate\ pass\ benefit\ of\ \$350|ultimate\ pass\ benefits\ of\ \$350|ultimate\ pass\ benefit\ worth\ \$350|ultimate\ pass\ benefits\ worth\ \$350|ultimate\ pass\ benefit\ up\ to\ \$350|ultimate\ pass\ benefits\ up\ to\ \$350|ultimate\ pass\ benefit\ \$350|ultimate\ pass\ benefits\ \$350|\$350\ ultimate\ pass\ benefit|\$350\ ultimate\ pass\ benefits|up\ to\ \$350\ ultimate\ pass\ benefit|up\ to\ \$350\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ of\ \$1050|ultimate\ pass\ benefits\ of\ \$1050|ultimate\ pass\ benefit\ worth\ \$1050|ultimate\ pass\ benefits\ worth\ \$1050|ultimate\ pass\ benefit\ up\ to\ \$1050|ultimate\ pass\ benefits\ up\ to\ \$1050|ultimate\ pass\ benefit\ \$1050|ultimate\ pass\ benefits\ \$1050|\$1050\ ultimate\ pass\ benefit|\$1050\ ultimate\ pass\ benefits|up\ to\ \$1050\ ultimate\ pass\ benefit|up\ to\ \$1050\ ultimate\ pass\ benefits|ultimate\ pass\ benefit\ for\ dogs|ultimate\ pass\ benefits\ for\ dogs|ultimate\ pass\ benefit\ for\ cats|ultimate\ pass\ benefits\ for\ cats|ultimate\ pass\ benefit\ for\ pet\ owners|ultimate\ pass\ benefits\ for\ pet\ owners|ultimate\ pass\ benefit\ \(dogs\)|ultimate\ pass\ benefits\ \(dogs\)|ultimate\ pass\ benefit\ \(cats\)|ultimate\ pass\ benefits\ \(cats\)|ultimate\ pass\ benefit\ 3x\ a\ month|ultimate\ pass\ benefits\ 3x\ a\ month|ultimate\ pass\ benefit\ 3x\ per\ month|ultimate\ pass\ benefits\ 3x\ per\ month|ultimate\ pass\ benefit\ 3x\ monthly|ultimate\ pass\ benefits\ 3x\ monthly|ultimate\ pass\ benefit\ twice\ per\ month|ultimate\ pass\ benefits\ twice\ per\ month|ultimate\ pass\ benefit\ once\ per\ month|ultimate\ pass\ benefits\ once\ per\ month|ultimate\ pass\ benefit\ for\ teams|ultimate\ pass\ benefits\ for\ teams|ultimate\ pass\ benefit\ for\ the\ teams|ultimate\ pass\ benefits\ for\ the\ teams|ultimate\ pass\ benefit\ payment|ultimate\ pass\ benefits\ payment|ultimate\ pass\ benefit\ payments|ultimate\ pass\ benefits\ payments|ultimate\ pass\ benefit\ contribution|ultimate\ pass\ benefits\ contribution|ultimate\ pass\ benefit\ contributions|ultimate\ pass\ benefits\ contributions|ultimate\ pass\ benefit\ program\ \$400|ultimate\ pass\ benefits\ program\ \$400|ultimate\ pass\ benefit\ package\ \$400|ultimate\ pass\ benefits\ package\ \$400|ultimate\ pass\ benefit\ plan\ \$400|ultimate\ pass\ benefits\ plan\ \$400|ultimate\ pass\ benefit\ program\ worth\ \$400|ultimate\ pass\ benefits\ program\ worth\ \$400|ultimate\ pass\ benefit\ package\ worth\ \$400|ultimate\ pass\ benefits\ package\ worth\ \$400|free\ ultimate\ pass\ benefit\ \$400|free\ ultimate\ pass\ benefits\ \$400|ultimate\ pass\ benefit\ for\ staff\?|ultimate\ pass\ benefits\ for\ staff\?|ultimate\ pass\ benefit\ for\ employees\?|ultimate\ pass\ benefits\ for\ employees\?|ultimate\ pass\ benefit\ for\ staff:|ultimate\ pass\ benefits\ for\ staff:|ultimate\ pass\ benefit\ for\ employees:|ultimate\ pass\ benefits\ for\ employees:|ultimate\ pass\ benefit\ for\ team\?|ultimate\ pass\ benefits\ for\ team\?|ultimate\ pass\ benefit\ for\ teams\?|ultimate\ pass\ benefits\ for\ teams\?|ultimate\ pass\ benefits\ for\ directors|ultimate\ pass\ benefits\ on\ joining|the\ ultimate\ pass\ benefits\ for\ employees|ultimate\ pass\ benefits\ package\ provided|ultimate\ pass\ benefits\ for\ gig\ workers|ultimate\ pass\ benefits\ worth\ \$200|ultimate\ pass\ benefits\ program\ on\ site|ultimate\ pass\ benefit\ \$250|ultimate\ pass\ benefit\ for\ ferrets|ultimate\ pass\ benefits\ for\ ferrets|ultimate\ pass\ benefit\ administration|ultimate\ pass\ benefits\ administration|ultimate\ pass\ benefit\ provided\ monthly|ultimate\ pass\ benefits\ provided\ monthly|ultimate\ pass\ benefits\ for\ nurses|ultimate\ pass\ benefits\ for\ drivers|ultimate\ pass\ benefit\ for\ all\ nurses|ultimate\ pass\ benefits\ for\ all\ nurses|ultimate\ pass\ benefit\ of\ \$12345|ultimate\ pass\ benefits\ of\ \$12345|ultimate\ pass\ benefit\ worth\ \$12345|ultimate\ pass\ benefits\ worth\ \$12345|ultimate\ pass\ benefit\ up\ to\ \$12345|ultimate\ pass\ benefits\ up\ to\ \$12345|ultimate\ pass\ benefit\ \$12345|ultimate\ pass\ benefits\ \$12345|\$12345\ ultimate\ pass\ benefit|\$12345\ ultimate\ pass\ benefits|up\ to\ \$12345\ ultimate\ pass\ benefit|up\ to\ \$12345\ ultimate\ pass\ benefits|a\ ultimate\-pass\-benefits|a\ ultimate\-pass\-benefit\ program|a\ ultimate\-pass\-benefits\ program|a\ ultimate\-pass\-benefit\ plan|a\ ultimate\-pass\-benefits\ plan|a\ ultimate\-pass\-benefit\ package|a\ ultimate\-pass\-benefits\ package|the\ ultimate\-pass\-benefit\ program|the\ ultimate\-pass\-benefits\ program|the\ ultimate\-pass\-benefit\ plan|the\ ultimate\-pass\-benefits\ plan|the\ ultimate\-pass\-benefit\ package|the\ ultimate\-pass\-benefits\ package|complimentary\ ultimate\ pass\ benefit\ for\ volunteers|complimentary\ ultimate\ pass\ benefits\ for\ volunteers|complimentary\ ultimate\ pass\ benefit\ for\ dependents|complimentary\ ultimate\ pass\ benefits\ for\ dependents|complimentary\ ultimate\ pass\ benefit\ for\ staff|complimentary\ ultimate\ pass\ benefits\ for\ staff|complimentary\ ultimate\ pass\ benefit\ for\ employees|complimentary\ ultimate\ pass\ benefits\ for\ employees|complimentary\ ultimate\-pass\-benefit|complimentary\ ultimate\-pass\-benefits|yearly\ ultimate\ pass\ benefit\ for\ volunteers|yearly\ ultimate\ pass\ benefits\ for\ volunteers|yearly\ ultimate\ pass\ benefit\ for\ dependents|yearly\ ultimate\ pass\ benefits\ for\ dependents|yearly\ ultimate\ pass\ benefit\ for\ staff|yearly\ ultimate\ pass\ benefits\ for\ staff|yearly\ ultimate\ pass\ benefit\ for\ employees|yearly\ ultimate\ pass\ benefits\ for\ employees|yearly\ ultimate\-pass\-benefit|yearly\ ultimate\-pass\-benefits|ultimate\ pass\ benefit\ for\ all\ volunteers|ultimate\ pass\ benefits\ for\ all\ volunteers|ultimate\ pass\ benefit\ for\ all\ dependents|ultimate\ pass\ benefits\ for\ all\ dependents|ultimate\ pass\ benefit\ program\ for\ volunteers|ultimate\ pass\ benefits\ program\ for\ volunteers|ultimate\ pass\ benefit\ program\ for\ dependents|ultimate\ pass\ benefits\ program\ for\ dependents|ultimate\ pass\ benefit\ plan\ for\ volunteers|ultimate\ pass\ benefits\ plan\ for\ volunteers|ultimate\ pass\ benefit\ plan\ for\ dependents|ultimate\ pass\ benefits\ plan\ for\ dependents|the\ ultimate\ pass\-benefit|free\ ultimate\-pass\-benefit|free\ ultimate\-pass\-benefits|monthly\ ultimate\-pass\-benefit|monthly\ ultimate\-pass\-benefits|our\ ultimate\-pass\-benefit|our\ ultimate\-pass\-benefits|your\ ultimate\-pass\-benefit|your\ ultimate\-pass\-benefits|with\ ultimate\-pass\-benefit|with\ ultimate\-pass\-benefits|includes\ ultimate\-pass\-benefit|includes\ ultimate\-pass\-benefits|includes\ a\ ultimate\-pass\-benefit|includes\ a\ ultimate\-pass\-benefits|includes\ the\ ultimate\-pass\-benefit|includes\ the\ ultimate\-pass\-benefits|with\ a\ ultimate\-pass\-benefit|with\ a\ ultimate\-pass\-benefits|with\ the\ ultimate\-pass\-benefit|with\ the\ ultimate\-pass\-benefits|free\ ultimate\ pass\-benefit|free\ ultimate\ pass\-benefits|monthly\ ultimate\ pass\-benefit|monthly\ ultimate\ pass\-benefits|our\ ultimate\ pass\-benefit|our\ ultimate\ pass\-benefits|ultimate\-pass\-benefit\ program|ultimate\-pass\-benefits\ program|free\ ultimate\-pass\-benefit\ program|monthly\ ultimate\-pass\-benefit\ program|ultimate\-pass\-benefit\ plan|ultimate\-pass\-benefits\ plan|free\ ultimate\-pass\-benefit\ plan|monthly\ ultimate\-pass\-benefit\ plan|ultimate\-pass\-benefit\ package|ultimate\-pass\-benefits\ package|free\ ultimate\-pass\-benefit\ package|monthly\ ultimate\-pass\-benefit\ package|\(ultimate\-pass\-benefit\)|\(ultimate\-pass\-benefits\)|\(ultimate\ pass\ benefits\)|\(ultimate\-pass\ benefit\)|\(ultimate\-pass\ benefits\)|ultimate\-pass\-benefit\.\.\.|ultimate\-pass\-benefits\.\.\.|excellent\ ultimate\ pass\ benefit|excellent\ ultimate\ pass\ benefits|excellent\ ultimate\-pass\-benefit|excellent\ ultimate\-pass\-benefits|generous\ ultimate\-pass\-benefit|generous\ ultimate\-pass\-benefits|a\ generous\ ultimate\ pass\ benefit|a\ generous\ ultimate\ pass\ benefits|a\ generous\ ultimate\-pass\-benefit|a\ generous\ ultimate\-pass\-benefits|the\ generous\ ultimate\ pass\ benefit|the\ generous\ ultimate\ pass\ benefits|the\ generous\ ultimate\-pass\-benefit|the\ generous\ ultimate\-pass\-benefits|great\ ultimate\-pass\-benefit|great\ ultimate\-pass\-benefits|fantastic\ ultimate\ pass\ benefit|fantastic\ ultimate\ pass\ benefits|fantastic\ ultimate\-pass\-benefit|fantastic\ ultimate\-pass\-benefits|amazing\ ultimate\-pass\-benefit|amazing\ ultimate\-pass\-benefits|superb\ ultimate\ pass\ benefit|superb\ ultimate\ pass\ benefits|superb\ ultimate\-pass\-benefit|superb\ ultimate\-pass\-benefits|outstanding\ ultimate\-pass\-benefit|outstanding\ ultimate\-pass\-benefits|incredible\ ultimate\ pass\ benefit|incredible\ ultimate\ pass\ benefits|incredible\ ultimate\-pass\-benefit|incredible\ ultimate\-pass\-benefits|ultimate\ pass\ benefit\ provided\ to\ staff|ultimate\ pass\ benefits\ provided\ to\ staff|ultimate\ pass\ benefit\ provided\ to\ employees|ultimate\ pass\ benefits\ provided\ to\ employees|ultimate\ pass\ benefit\ provided\ to\ all\ staff|ultimate\ pass\ benefits\ provided\ to\ all\ staff|ultimate\ pass\ benefit\ provided\ to\ all\ employees|ultimate\ pass\ benefits\ provided\ to\ all\ employees|ultimate\ pass\ benefit\ on\ offer|ultimate\ pass\ benefits\ on\ offer|ultimate\ pass\ benefit\ after\ 30\ days|ultimate\ pass\ benefits\ after\ 30\ days|ultimate\ pass\ benefit\ after\ 60\ days|ultimate\ pass\ benefits\ after\ 60\ days|ultimate\ pass\ benefit\ after\ 90\ days|ultimate\ pass\ benefits\ after\ 90\ days|ultimate\ pass\ benefit\ after\ 3\ months|ultimate\ pass\ benefits\ after\ 3\ months|ultimate\ pass\ benefit\ after\ six\ months|ultimate\ pass\ benefits\ after\ six\ months|ultimate\ pass\ benefits\ worth\ \$500|ultimate\ pass\ benefits\ worth\ \$100|ultimate\ pass\ benefit\ valued\ at\ \$500|ultimate\ pass\ benefits\ valued\ at\ \$500|ultimate\ pass\ benefit\ worth\ 500|ultimate\ pass\ benefits\ worth\ 500|ultimate\ pass\ benefit\ worth\ 500\ dollars|ultimate\ pass\ benefits\ worth\ 500\ dollars|a\ ultimate\ pass\ benefit\ on\ offer|the\ ultimate\ pass\ benefit\ on\ offer|ultimate﻿pass﻿benefit|ultimate﻿pass﻿benefits|ultimate\ pass﻿benefit|ultimate\ pass﻿benefits|ultimate﻿pass\ benefit)[.!)]?$/.test(x));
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
