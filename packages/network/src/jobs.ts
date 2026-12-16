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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kubb\ pass\ benefit|kubb\ pass\ benefit\ program|kubb\ pass\ provided\ benefit|kubb\ pass\ allowance\ benefit|kubb\ pass\ stipend\ benefit|kubb\ pass\ coverage\ benefit|kubb\ pass\ perk\ benefit\ program|kubb\ pass\ access\ benefit\ program|kubb\ pass\ benefit\ provided|employee\ kubb\ pass\ benefit|kubb\ pass\ benefit\ program\ provided|kubb\ pass\ benefits|kubb\ pass\ benefit\ included|kubb\ pass\ benefit\ package|includes\ kubb\ pass\ benefit|free\ kubb\ pass\ benefit|kubb\ pass\ benefit\-program|kubb\-pass\ benefit\-program|kubb\ pass\ benefit\ plan|kubb\ pass\ benefit\ offered|kubb\ pass\ benefits\ program|kubb\ pass\-benefit|kubb\-pass\ benefit|kubb\-pass\-benefit|kubb\ pass\-benefit\ program|kubb\ pass\ benefits\ package|employee\ kubb\ pass\ benefits|kubb\ pass\ benefits\ included|kubb\-pass\ benefits|kubb\ pass\ benefits\ plan|kubb\ pass\ benefits\ offered|includes\ kubb\ pass\ benefits|free\ kubb\ pass\ benefits|a\ kubb\ pass\ benefit|the\ kubb\ pass\ benefit|\(kubb\ pass\ benefit\)|kubb\ pass\ benefit\?|kubb\ pass\ benefit:|kubb\ pass\ benefits\ program\ provided|kubb–pass\ benefit|a\ kubb\ pass\ benefits|the\ kubb\ pass\ benefits|free\ kubb\ pass\ benefits\ program|includes\ kubb\ pass\ benefit\ program|free\ kubb\ pass\ benefit\ program|kubb\ pass\ benefit\ available|kubb\ pass\ benefits\ available|employee\ kubb\ pass\ benefits\ program|our\ kubb\ pass\ benefit|with\ kubb\ pass\ benefit|kubb\ pass–benefit|kubb\ pass\ benefit\ for\ employees|kubb\ pass\ benefits\ for\ employees|kubb\ pass\ benefit\ for\ all\ employees|kubb\ pass\ benefits\ for\ all\ employees|kubb\ pass\ benefit\ for\ staff|kubb\ pass\ benefits\ for\ staff|kubb\ pass\ benefit\ for\ all\ staff|kubb\ pass\ benefits\ for\ all\ staff|kubb—pass\ benefit|kubb\ pass—benefit|kubb—pass\ benefits|kubb\ pass—benefits|kubb–pass\ benefits|kubb\ pass–benefits|kubb\ pass\-benefits|kubb\-pass\-benefits|kubb\ pass\-benefits\ program|kubb\-pass\ benefits\ program|kubb\-pass\ benefit\ program|kubb\-pass\ benefit\ plan|kubb\-pass\ benefits\ plan|kubb\ pass\ benefit\ programs|kubb\ pass\ benefits\ programs|kubb\ pass\ benefits\-program|kubb–pass\ benefit\ program|kubb—pass\ benefit\ program|a\ kubb\ pass\ benefit\ program|the\ kubb\ pass\ benefit\ program|a\ kubb\ pass\ benefits\ program|kubb–pass–benefit|kubb–pass–benefits|kubb—pass—benefit|kubb\ pass\ benefit\ for\ team|kubb\ pass\ benefits\ for\ team|kubb\ pass\ benefit\ for\ the\ team|kubb\ pass\ benefits\ for\ the\ team|including\ kubb\ pass\ benefit|including\ kubb\ pass\ benefits|includes\ a\ kubb\ pass\ benefit|includes\ the\ kubb\ pass\ benefit|including\ a\ kubb\ pass\ benefit|including\ the\ kubb\ pass\ benefit|your\ kubb\ pass\ benefit|kubb\ pass\ benefit\ packages|kubb\ pass\ benefit\ plans|kubb\ pass\ benefits\ packages|kubb\ pass\ benefits\ plans|kubb\ pass\ benefit\ for\ everyone|kubb\ pass\ benefits\ for\ everyone|kubb\ pass\ benefit\ for\ members|kubb\ pass\ benefit\ for\ workers|kubb—pass—benefits|kubb\ pass\ benefit\ for\ team\ members|kubb\ pass\ benefits\ for\ team\ members|kubb\ pass\ benefit\ for\ the\ team\ members|kubb\ pass\ benefits\ for\ the\ team\ members|kubb\ pass\ benefit\ for\ all\ team\ members|kubb\ pass\ benefit\ for\ colleagues|kubb\ pass\ benefits\ for\ colleagues|kubb\ pass\ benefit\ for\ teammates|kubb\ pass\ benefits\ for\ teammates|kubb\ pass\ benefits\ for\ workers|kubb\ pass\ benefit\ for\ all\ workers|kubb\ pass\ benefit\ for\ personnel|kubb\ pass\ benefits\ for\ personnel|kubb\ pass\ benefits\ for\ all\ workers|kubb\ pass\ benefits\ for\ all\ team\ members|kubb\ pass\ benefit\ for\ all\ colleagues|kubb\ pass\ benefits\ for\ all\ colleagues|kubb\ pass\ benefit\ for\ all\ teammates|kubb\ pass\ benefits\ for\ all\ teammates|kubb\ pass\ benefit\ for\ all\ personnel|kubb\ pass\ benefits\ for\ all\ personnel|kubb\ pass\ benefits\ for\ all\ members|kubb\ pass\ benefit\ for\ all\ members|kubb\ pass\ benefit\ program\ for\ employees|kubb\ pass\ benefits\ program\ for\ employees|kubb\ pass\ benefit\ plan\ for\ staff|kubb\ pass\ benefits\ plan\ for\ staff|kubb\ pass\ benefit\ program\ for\ staff|kubb\ pass\ benefit\ plan\ for\ employees|kubb\ pass\ benefits\ program\ for\ staff|kubb\ pass\ benefits\ plan\ for\ employees|kubb\ pass\ benefit\ for\ our\ staff|kubb\ pass\ benefits\ for\ our\ staff|kubb\ pass\ benefit\ for\ our\ team|kubb\ pass\ benefits\ for\ our\ team|kubb\ pass\ benefit\ for\ our\ employees|employee\ kubb\ pass\ benefit\ program|employee\ kubb\ pass\ benefit\ plan|employees\ kubb\ pass\ benefit\ program|staff\ kubb\ pass\ benefit\ program|monthly\ kubb\ pass\ benefit|monthly\ kubb\ pass\ benefits|monthly\ kubb\ pass\ benefit\ program|monthly\ kubb\ pass\ benefits\ program|monthly\ kubb\ pass\ benefit\ plan|monthly\ kubb\ pass\ benefits\ plan|free\ kubb\ pass\ benefit\ plan|free\ kubb\ pass\ benefits\ plan|kubb\ pass\ benefit\ plan\ provided|kubb\ pass\ benefits\ plan\ provided|kubb\ pass\ benefit\ package\ provided|our\ kubb\ pass\ benefits|kubb\-pass\ benefit\ for\ staff|kubb\-pass\ benefits\ for\ staff|kubb\-pass\ benefit\ for\ employees|kubb\-pass\ benefit\ for\ team|kubb\-pass\ benefit\ for\ all\ employees|kubb\-pass\ benefit\ for\ all\ staff|kubb\ pass\ benefit\ for\ contractors|kubb\ pass\ benefits\ for\ contractors|kubb\ pass\ benefit\ scheme|kubb\ pass\ benefits\ scheme|a\ kubb\-pass\-benefit|a\ kubb\-pass\ benefit|a\ kubb\ pass\-benefit|the\ kubb\-pass\-benefit|the\ kubb\-pass\ benefits|the\ kubb\ pass\-benefits|the\ kubb\-pass\-benefits|kubb\-pass\ benefits\ programs|kubb\-pass\-benefits\ programs|kubb\ pass\-benefits\ programs|annual\ kubb\ pass\ benefit|annual\ kubb\ pass\ benefits|annual\ kubb\ pass\ benefit\ program|annual\ kubb\ pass\ benefit\ plan|kubb\ pass\ benefit\ for\ interns|kubb\ pass\ benefits\ for\ interns|kubb\ pass\ benefit\ program\ for\ interns|generous\ kubb\ pass\ benefit|generous\ kubb\ pass\ benefits|kubb\ pass\ benefit\ for\ you|kubb\ pass\ benefits\ for\ you|with\ a\ kubb\ pass\ benefit|with\ a\ kubb\ pass\ benefits|kubb\ pass\ benefit\ program\ for\ team|kubb\ pass\ benefits\ program\ for\ team|kubb\ pass\ benefit\ plan\ for\ team|kubb\ pass\ benefits\ plan\ for\ team|kubb\ pass\ benefit\ program\ for\ the\ team|kubb\ pass\ benefit\ plan\ for\ the\ team|kubb\ pass\ benefit\ program\ for\ our\ team|kubb\ pass\ benefit\ plan\ for\ our\ team|kubb\ pass\ benefit\ package\ for\ team|kubb\ pass\ benefits\ package\ for\ team|kubb\ pass\ benefit\ programs\ for\ team|kubb\ pass\ benefit\ plans\ for\ team|kubb\ pass\ benefit\ for\ new\ hires|kubb\ pass\ benefits\ for\ new\ hires|kubb\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kubb\ pass\ benefit|quarterly\ kubb\ pass\ benefits|quarterly\ kubb\ pass\ benefit\ program|quarterly\ kubb\ pass\ benefit\ plan|kubb\ passs\ benefit|kubb\ passs\ benefits|kubb\ pass\ benefit\ monthly|kubb\ pass\ benefits\ monthly|wellness\ kubb\ pass\ benefit|kubb\ pass\ benefit\.\.\.|kubb\ pass\ benefit\ program\ for\ all\ employees|kubb\ pass\ benefit\ plan\ for\ all\ staff|kubb\ pass\ benefit\ package\ for\ employees|kubb\ pass\ benefit\ program\ for\ contractors|kubb\ pass\ benefit\ scheme\ for\ employees|kubb\ pass\ benefit\ available\ for\ employees|kubb\ pass\ benefit\ included\ for\ staff|kubb\ pass\ benefit\ stipend|kubb\ pass\ benefit\ of\ \$100|kubb\ pass\ benefits\ program\ for\ all\ employees|kubb\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kubb\ pass\ benefit|free\ monthly\ kubb\ pass\ benefits|monthly\ free\ kubb\ pass\ benefit|free\ weekly\ kubb\ pass\ benefit|free\ annual\ kubb\ pass\ benefit|free\ quarterly\ kubb\ pass\ benefit|weekly\ kubb\ pass\ benefit|weekly\ kubb\ pass\ benefits|daily\ kubb\ pass\ benefit|daily\ kubb\ pass\ benefits|generous\ kubb\ pass\ benefit\ program|generous\ kubb\ pass\ benefits\ program|generous\ kubb\ pass\ benefit\ plan|generous\ kubb\ pass\ benefit\ package|monthly\ kubb\ pass\ benefit\ package|monthly\ kubb\ pass\ benefits\ package|annual\ kubb\ pass\ benefit\ package|quarterly\ kubb\ pass\ benefit\ package|weekly\ kubb\ pass\ benefit\ package|monthly\ kubb\ pass\ stipend\ benefit|kubb\ pass\ benefit\ entitlement|kubb\ pass\ benefits\ entitlement|kubb\ pass\ benefit\ offer|kubb\ pass\ benefits\ offer|kubb\ pass\ benefit\ perk|kubb\ pass\ benefits\ perk|kubb\ pass\ benefit\ available\ for\ staff|kubb\ pass\ benefit\ \(included\)|kubb\ pass\ benefits\ \(included\)|free\ kubb\ pass\ benefit\ for\ staff|free\ kubb\ pass\ benefits\ for\ staff|free\ kubb\ pass\ benefit\ for\ employees|free\ kubb\ pass\ benefits\ for\ employees|free\ kubb\ pass\ benefit\ for\ team|free\ kubb\ pass\ benefit\ for\ all\ staff|free\ kubb\ pass\ benefit\ for\ our\ staff|free\ kubb\ pass\ benefit\ for\ our\ team|our\ kubb\ pass\ benefit\ program|our\ kubb\ pass\ benefits\ program|our\ kubb\ pass\ benefit\ plan|our\ kubb\ pass\ benefits\ plan|our\ kubb\ pass\ benefit\ package|our\ kubb\ pass\ benefits\ package|your\ kubb\ pass\ benefit\ program|your\ kubb\ pass\ benefit\ plan|kubb\ pass\ benefit\ for\ remote\ staff|kubb\ pass\ benefits\ for\ remote\ staff|kubb\ pass\ benefit\ for\ remote\ employees|kubb\ pass\ benefits\ for\ remote\ employees|kubb\ pass\ benefit\ for\ remote\ team|kubb\ pass\ benefit\ for\ remote\ workers|kubb\ pass\ benefit\ for\ remote\ team\ members|remote\ kubb\ pass\ benefit|remote\ kubb\ pass\ benefits|remote\ kubb\ pass\ benefit\ program|kubb\ pass\ benefit\ for\ hybrid\ staff|kubb\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kubb\ pass\ benefit|kubb\ pass\ benefit\ for\ on\-site\ staff|staff\ kubb\ pass\ benefit|staff\ kubb\ pass\ benefits|kubb\ pass\ benefit\ schemes|kubb\ pass\ benefits\ schemes|kubb\ pass\ benefit\ of\ \$50|kubb\ pass\ benefits\ of\ \$50|kubb\ pass\ benefit\ of\ \$25|kubb\ pass\ benefit\ of\ \$200|monthly\ free\ kubb\ pass\ benefits|free\ monthly\ kubb\ pass\ benefit\ program|with\ kubb\ pass\ benefits|with\ the\ kubb\ pass\ benefit|with\ the\ kubb\ pass\ benefits|our\ kubb\ pass\ benefit\ for\ staff|our\ kubb\ pass\ benefits\ for\ staff|our\ kubb\ pass\ benefit\ for\ employees|our\ kubb\ pass\ benefit\ for\ team|your\ kubb\ pass\ benefit\ for\ staff|kubb\ pass\ benefits\ provided|kubb\ pass\ benefit\ provided\ for\ staff|weekly\ kubb\ pass\ benefit\ program|weekly\ kubb\ pass\ benefits\ program|weekly\ kubb\ pass\ benefit\ plan|daily\ kubb\ pass\ benefit\ program|kubb\ pass\ benefit\ for\ part\-timers|kubb\ pass\ benefits\ for\ part\-timers|kubb\ pass\ benefit\ for\ part\-time\ staff|kubb\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kubb\ pass\ benefit|complimentary\ kubb\ pass\ benefits|kubb\ pass\ benefit\ for\ vendors|kubb\ pass\ benefits\ for\ vendors|kubb\ pass\ benefit\ onsite|kubb\ pass\ benefits\ onsite|kubb\ pass\ benefit\ on\-site|kubb\ pass\ benefit\ for\ seasonal\ staff|kubb\ pass\ benefits\ for\ seasonal\ staff|kubb\ pass\ benefit\ for\ temporary\ staff|kubb\ pass\ benefits\ for\ temporary\ staff|kubb\ pass\ benefit\ for\ contract\ staff|kubb\ pass\ benefits\ for\ contract\ staff|kubb\ pass\ benefits\ for\ on\-site\ staff|kubb\ pass\ benefits\ for\ on\-site\ employees|kubb\ pass\ benefits\ for\ hybrid\ staff|kubb\ pass\ benefits\ for\ hybrid\ employees|kubb\ pass\ benefit\ for\ hybrid\ team|kubb\ pass\ benefits\ for\ hybrid\ team|kubb\ pass\ benefits\ for\ remote\ workers|kubb\ pass\ benefit\ for\ on\-site\ team|kubb\ pass\ benefits\ for\ on\-site\ team|kubb\ pass\ benefit\ for\ on\-site\ workers|kubb\ pass\ benefits\ for\ on\-site\ workers|kubb\ pass\ benefit\ included\ for\ everyone|kubb\ pass\ benefits\ included\ for\ everyone|kubb\ pass\ benefit\ \(free\)|kubb\ pass\ benefits\ \(free\)|kubb\ pass\ benefit\ for\ seasonal\ employees|kubb\ pass\ benefit\ for\ temporary\ employees|seasonal\ kubb\ pass\ benefit|temporary\ kubb\ pass\ benefit|kubb\ pass\ benefit\ for\ seasonal\ workers|kubb\ pass\ benefits\ for\ seasonal\ workers|kubb\ pass\ benefit\ for\ contract\ workers|kubb\ pass\ benefits\ for\ contract\ workers|kubb\ pass\ benefit\ for\ hybrid\ workers|kubb\ pass\ benefits\ for\ hybrid\ workers|kubb\ pass\ benefit\ options|kubb\ pass\ benefits\ options|kubb\ pass\ benefit\ option|kubb\ pass\ benefit\ for\ volunteers|kubb\ pass\ benefits\ for\ volunteers|kubb\ pass\ benefits\?|kubb\ pass\ benefits:|kubb\ pass\ benefits\.|kubb\ pass\ benefits!|kubb\ pass\ benefits\)|kubb\ pass\ benefit\ included\ for\ all|employees\ kubb\ pass\ benefit|employees\ kubb\ pass\ benefits|a\ kubb\ pass\ benefit\ for\ employees|a\ kubb\ pass\ benefit\ for\ staff|the\ kubb\ pass\ benefit\ for\ employees|the\ kubb\ pass\ benefit\ for\ staff|kubb\ pass\ benefit\ for\ the\ whole\ team|kubb\ pass\ benefits\ for\ the\ whole\ team|kubb\ pass\ benefit\ for\ everybody|kubb\ pass\ benefits\ for\ everybody|paid\ kubb\ pass\ benefit|paid\ kubb\ pass\ benefits|kubb\ pass\ benefit\ reimbursement|kubb\ pass\ benefits\ reimbursement|kubb\ pass\ benefit\ for\ new\ staff|kubb\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kubb\ pass\ benefit|includes\ generous\ kubb\ pass\ benefit|kubb\ pass\ benefit\ for\ new\ employees|kubb\ pass\ benefits\ for\ new\ employees|kubb\ pass\ benefit\ for\ all|kubb\ pass\ benefits\ for\ all|kubb\ pass\ benefit\ for\ the\ staff|kubb\ pass\ benefits\ for\ the\ staff|kubb\ pass\ benefit\ for\ the\ employees|kubb\ pass\ benefits\ for\ the\ employees|kubb\ pass\ benefit\ for\ people|kubb\ pass\ benefits\ for\ people|kubb\ pass\ benefit\ for\ the\ office|kubb\ pass\ benefits\ for\ the\ office|offers\ kubb\ pass\ benefit|offers\ kubb\ pass\ benefits|kubb\ pass\ benefit\ at\ no\ cost|kubb\ pass\ benefits\ at\ no\ cost|kubb\ pass\ benefit\ annually|kubb\ pass\ benefits\ annually|kubb\ pass\ benefit\ yearly|kubb\ pass\ benefits\ yearly|kubb\ pass\ benefit\ for\ staff\ members|kubb\ pass\ benefits\ for\ staff\ members|kubb\ pass\ benefit\ of\ \$75|kubb\ pass\ benefit\ of\ \$150|kubb\ pass\ benefit\ of\ \$1000|yearly\ kubb\ pass\ benefit|yearly\ kubb\ pass\ benefits|we\ offer\ a\ kubb\ pass\ benefit|we\ offer\ kubb\ pass\ benefit|kubb\ pass\ benefit\ applies|kubb\ pass\ benefits\ apply|kubb\ pass\ benefit\ eligibility|kubb\ pass\ benefits\ eligibility|kubb\ pass\ benefit\ for\ freelancers|kubb\ pass\ benefits\ for\ freelancers|kubb\ pass\ benefit\ for\ gig\ workers|kubb\ pass\ benefit\ for\ shift\ workers|kubb\ pass\ benefit\ for\ night\ staff|kubb\ pass\ benefit\ for\ weekend\ staff|kubb\ pass\ benefit\ for\ hourly\ staff|kubb\ pass\ benefit\ for\ managers|kubb\ pass\ benefit\ for\ directors|kubb\ pass\ benefit\ for\ drivers|kubb\ pass\ benefit\ for\ nurses|kubb\ pass\ benefit\ for\ trainees|kubb\ pass\ benefit\ for\ part\-time\ workers|kubb\ pass\ benefits\ for\ part\-time\ workers|kubb\ pass\ benefit\ for\ full\-time\ workers|kubb\ pass\ benefits\ for\ full\-time\ workers|kubb\ pass\ benefit\ for\ our\ contractors|kubb\ pass\ benefits\ for\ our\ contractors|kubb\ pass\ benefit\ of\ \$250|kubb\ pass\ benefit\ of\ \$300|kubb\ pass\ benefit\ worth\ \$100|kubb\ pass\ benefit\ worth\ \$500|kubb\ pass\ benefit\ up\ to\ \$100|kubb\ pass\ benefits\ up\ to\ \$100|kubb\ pass\ benefit\ \(monthly\)|kubb\ pass\ benefits\ \(monthly\)|kubb\ pass\ benefit\ \(remote\)|kubb\ pass\ benefit\ \(for\ employees\)|kubb\ pass\ benefit\ subsidy|kubb\ pass\ benefit\ discount|kubb\ pass\ benefit\ voucher|subsidized\ kubb\ pass\ benefit|subsidized\ kubb\ pass\ benefits|company\ kubb\ pass\ benefit|company\ kubb\ pass\ benefits|kubb\ pass\ benefit\ –\ program|kubb\ pass\ benefit\ –\ included|kubb\ pass\ benefit!!|kubb\ pass\ benefits!!|kubb\ pass\ benefit!\?|kubb\ pass\ benefit\ for\ students|kubb\ pass\ benefits\ for\ students|kubb\ pass\ benefit\ for\ learners|kubb\ pass\ benefits\ for\ learners|kubb\ pass\ benefit\ for\ pupils|kubb\ pass\ benefit\ for\ teachers|kubb\ pass\ benefit\ for\ parents|kubb\ pass\ benefit\ for\ graduates|kubb\ pass\ benefit\ for\ alumni|kubb\ pass\ benefit\ for\ a\ student|student\ kubb\ pass\ benefit|student\ kubb\ pass\ benefits|kubb\ pass\ benefit\ credit|kubb\ pass\ benefits\ credit|kubb\ pass\ benefit\ credits|kubb\ pass\ benefit\ worth\ \$250|kubb\ pass\ benefits\ worth\ \$250|kubb\ pass\ benefit\ worth\ \$50|kubb\ pass\ benefit\ worth\ \$200|kubb\ pass\ benefit\ worth\ \$75|kubb\ pass\ benefit\ worth\ \$150|kubb\ pass\ benefit\ of\ \$500|kubb\ pass\ benefits\ of\ \$500|kubb\ pass\ benefit\ up\ to\ \$250|kubb\ pass\ benefits\ up\ to\ \$250|kubb\ pass\ benefit\ allowance|kubb\ pass\ benefits\ allowance|kubb\ pass\ benefit\ cashback|kubb\ pass\ benefit\ rebate|kubb\ pass\ benefit\ refund|kubb\ pass\ benefit\-programs|kubb\ pass\ benefits\-programs|kubb\ pass\ benefit\-plans|kubb\ pass\ benefit\-packages|kubb\ pass\ benefit–program|kubb\ pass\ benefit–programs|kubb\ pass\ benefit–plan|kubb\ pass\ benefit–plans|kubb\ pass\ benefit–package|kubb\ pass\ benefit–packages|kubb\ pass\ benefits–program|kubb\ pass\ benefits–programs|kubb\ pass\ benefit—program|kubb\ pass\ benefit—programs|kubb\ pass\ benefit—plan|kubb\ pass\ benefit—package|kubb\ pass\ benefit\ \(staff\)|kubb\ pass\ benefits\ \(staff\)|kubb\ pass\ benefit\ \(employees\)|kubb\ pass\ benefit\ \(team\)|kubb\ pass\ benefit\ \(all\ staff\)|kubb\ pass\ benefit\ \(everyone\)|kubb\ pass\ benefit\ \(for\ staff\)|no\ kubb\ pass\ benefit|no\ kubb\ pass\ benefits|kubb\ pass\ benefit\ policy|kubb\ pass\ benefits\ policy|kubb\ pass\ benefit\ policies|kubb\ pass\ benefits–plan|kubb\ pass\ benefits–plans|kubb\ pass\ benefits–package|kubb\ pass\ benefits–packages|kubb\ pass\ benefits—program|kubb\ pass\ benefits—programs|kubb\ pass\ benefits—plan|kubb\ pass\ benefits—plans|kubb\ pass\ benefits—package|kubb\ pass\ benefits—packages|kubb\ pass\ benefit—plans|kubb\ pass\ benefit—packages|kubb\ pass\ benefit\-perk|kubb\ pass\ benefit\-perks|kubb\ pass\ benefits\-perk|kubb\ pass\ benefit\-scheme|kubb\ pass\ benefit\-schemes|kubb\ pass\ benefit\-option|kubb\ pass\ benefit\-options|kubb\ pass\ benefit\-policy|kubb\ pass\ benefit\-policies|kubb\ pass\ benefit\-entitlement|kubb\ pass\ benefit\-reimbursement|kubb\ pass\ benefit\-stipend|kubb\ pass\ benefit\-allowance|a\ kubb\ pass\ benefit\ plan|a\ kubb\ pass\ benefit\ plans|a\ kubb\ pass\ benefit\ package|a\ kubb\ pass\ benefit\ packages|a\ kubb\ pass\ benefits\ plan|a\ kubb\ pass\ benefits\ package|a\ kubb\ pass\ benefit\ perk|a\ kubb\ pass\ benefit\ scheme|a\ kubb\ pass\ benefit\ policy|the\ kubb\ pass\ benefit\ plan|the\ kubb\ pass\ benefit\ package|the\ kubb\ pass\ benefits\ plan|the\ kubb\ pass\ benefits\ package|the\ kubb\ pass\ benefit\ perk|the\ kubb\ pass\ benefit\ scheme|kubb\ pass\ benefit\ today|kubb\ pass\ benefits\ today|kubb\ pass\ benefit\ now|kubb\ pass\ benefits\ now|kubb\ pass\ benefit\ plan\ today|kubb\ pass\ benefit\ program\ today|kubb\ pass\ benefit\ of\ \$400|kubb\ pass\ benefits\ of\ \$400|kubb\ pass\ benefit\ worth\ \$400|kubb\ pass\ benefits\ worth\ \$400|kubb\ pass\ benefit\ up\ to\ \$400|kubb\ pass\ benefits\ up\ to\ \$400|kubb\ pass\ benefit\ of\ \$600|kubb\ pass\ benefits\ of\ \$600|kubb\ pass\ benefit\ worth\ \$600|kubb\ pass\ benefits\ worth\ \$600|kubb\ pass\ benefit\ up\ to\ \$600|kubb\ pass\ benefits\ up\ to\ \$600|kubb\ pass\ benefit\ of\ \$800|kubb\ pass\ benefits\ of\ \$800|kubb\ pass\ benefit\ worth\ \$800|kubb\ pass\ benefits\ worth\ \$800|kubb\ pass\ benefit\ up\ to\ \$800|kubb\ pass\ benefits\ up\ to\ \$800|kubb\ pass\ benefit\ for\ dads|kubb\ pass\ benefits\ for\ dads|kubb\ pass\ benefit\ for\ fathers|kubb\ pass\ benefits\ for\ fathers|kubb\ pass\ benefits\ for\ parents|kubb\ pass\ benefit\ for\ crew|kubb\ pass\ benefits\ for\ crew|kubb\ pass\ benefit\ for\ aides|kubb\ pass\ benefits\ for\ aides|kubb\ pass\ benefit\ for\ temps|kubb\ pass\ benefits\ for\ temps|kubb\ pass\ benefit\ for\ helpers|kubb\ pass\ benefits\ for\ helpers|kubb\ pass\ benefit\ for\ apprentices|kubb\ pass\ benefits\ for\ apprentices|kubb\ pass\ benefit\ for\ applicants|kubb\ pass\ benefits\ for\ applicants|kubb\ pass\ benefit\ for\ candidates|kubb\ pass\ benefits\ for\ candidates|kubb\ pass\ benefit\ for\ executives|kubb\ pass\ benefits\ for\ executives|kubb\ pass\ benefit\ bonus|kubb\ pass\ benefits\ bonus|kubb\ pass\ benefit\ grant|kubb\ pass\ benefits\ grant|kubb\ pass\ benefit\ points|kubb\ pass\ benefits\ points|kubb\ pass\ benefit\ reward|kubb\ pass\ benefits\ reward|kubb\ pass\ benefit\ coverage|kubb\ pass\ benefits\ coverage|kubb\ pass\ benefit\ fund|kubb\ pass\ benefits\ fund|kubb\ pass\ benefit\ support|kubb\ pass\ benefits\ support|additional\ kubb\ pass\ benefit|additional\ kubb\ pass\ benefits|extra\ kubb\ pass\ benefit|extra\ kubb\ pass\ benefits|kubb\ pass\ benefit\ \$400|kubb\ pass\ benefits\ \$400|kubb\ pass\ benefit\ \$600|kubb\ pass\ benefits\ \$600|kubb\ pass\ benefit\ \$800|kubb\ pass\ benefits\ \$800|kubb\ pass\ benefit\ \$900|kubb\ pass\ benefits\ \$900|kubb\ pass\ benefit\ of\ \$900|kubb\ pass\ benefits\ of\ \$900|kubb\ pass\ benefit\ worth\ \$900|kubb\ pass\ benefits\ worth\ \$900|kubb\ pass\ benefit\ up\ to\ \$900|kubb\ pass\ benefits\ up\ to\ \$900|kubb\ pass\ benefit\ for\ moms|kubb\ pass\ benefits\ for\ moms|kubb\ pass\ benefit\ for\ mothers|kubb\ pass\ benefits\ for\ mothers|kubb\ pass\ benefit\ for\ kids|kubb\ pass\ benefits\ for\ kids|kubb\ pass\ benefit\ for\ children|kubb\ pass\ benefits\ for\ children|kubb\ pass\ benefit\ for\ seniors|kubb\ pass\ benefits\ for\ seniors|kubb\ pass\ benefit\ for\ retirees|kubb\ pass\ benefits\ for\ retirees|kubb\ pass\ benefit\ for\ veterans|kubb\ pass\ benefits\ for\ veterans|kubb\ pass\ benefit\ for\ spouses|kubb\ pass\ benefits\ for\ spouses|kubb\ pass\ benefit\ for\ partners|kubb\ pass\ benefits\ for\ partners|kubb\ pass\ benefit\ for\ families|kubb\ pass\ benefits\ for\ families|kubb\ pass\ benefit\ for\ dependents|kubb\ pass\ benefits\ for\ dependents|kubb\ pass\ benefit\ card|kubb\ pass\ benefits\ card|kubb\ pass\ benefit\ pass|kubb\ pass\ benefits\ pass|kubb\ pass\ benefit\ access|kubb\ pass\ benefits\ access|kubb\ pass\ benefit\ entry|kubb\ pass\ benefits\ entry|kubb\ pass\ benefit\ \$1000|kubb\ pass\ benefits\ \$1000|kubb\ pass\ benefit\ worth\ \$1000|kubb\ pass\ benefits\ worth\ \$1000|kubb\ pass\ benefit\ up\ to\ \$1000|kubb\ pass\ benefits\ up\ to\ \$1000|kubb\ pass\ benefit\ \$125|kubb\ pass\ benefits\ \$125|kubb\ pass\ benefit\ \$175|kubb\ pass\ benefits\ \$175|kubb\ pass\ benefit\ for\ grandparents|kubb\ pass\ benefits\ for\ grandparents|kubb\ pass\ benefit\ for\ toddlers|kubb\ pass\ benefits\ for\ toddlers|kubb\ pass\ benefit\ for\ infants|kubb\ pass\ benefits\ for\ infants|kubb\ pass\ benefit\ for\ babies|kubb\ pass\ benefits\ for\ babies|kubb\ pass\ benefit\ for\ teens|kubb\ pass\ benefits\ for\ teens|kubb\ pass\ benefit\ for\ teenagers|kubb\ pass\ benefits\ for\ teenagers|kubb\ pass\ benefit\ for\ adults|kubb\ pass\ benefits\ for\ adults|kubb\ pass\ benefit\ for\ women|kubb\ pass\ benefits\ for\ women|kubb\ pass\ benefit\ for\ men|kubb\ pass\ benefits\ for\ men|kubb\ pass\ benefit\ for\ girls|kubb\ pass\ benefits\ for\ girls|kubb\ pass\ benefit\ for\ boys|kubb\ pass\ benefits\ for\ boys|kubb\ pass\ benefit\ ticket|kubb\ pass\ benefits\ ticket|kubb\ pass\ benefits\ voucher|kubb\ pass\ benefit\ membership|kubb\ pass\ benefits\ membership|kubb\ pass\ benefit\ subscription|kubb\ pass\ benefits\ subscription|kubb\ pass\ benefit\ \$1500|kubb\ pass\ benefits\ \$1500|kubb\ pass\ benefit\ worth\ \$1500|kubb\ pass\ benefits\ worth\ \$1500|kubb\ pass\ benefit\ up\ to\ \$1500|kubb\ pass\ benefits\ up\ to\ \$1500|kubb\ pass\ benefit\ \$225|kubb\ pass\ benefits\ \$225|kubb\ pass\ benefit\ \$275|kubb\ pass\ benefits\ \$275|kubb\ pass\ benefit\ is\ included|kubb\ pass\ benefits\ are\ included|kubb\ pass\ benefit\ is\ provided|kubb\ pass\ benefits\ are\ provided|kubb\ pass\ benefit\ \-\ included|kubb\ pass\ benefits\ \-\ included|kubb\ pass\ benefit\ \-\ provided|kubb\ pass\ benefits\ \-\ provided|a\ monthly\ kubb\ pass\ benefit|a\ monthly\ kubb\ pass\ benefits|the\ monthly\ kubb\ pass\ benefit|kubb\ pass\ benefit\ per\ month|kubb\ pass\ benefits\ per\ month|kubb\ pass\ benefit\ per\ year|kubb\ pass\ benefits\ per\ year|kubb\ pass\ benefit\ \(worth\ \$100\)|kubb\ pass\ benefits\ \(worth\ \$100\)|kubb\ pass\ benefit\ \&\ more|kubb\ pass\ benefits\ \&\ more|kubb\ pass\ benefit\ from\ day\ one|kubb\ pass\ benefits\ from\ day\ one|kubb\ pass\ benefit\ for\ every\ employee|kubb\ pass\ benefits\ for\ every\ employee|kubb\ pass\ benefit\ for\ each\ employee|kubb\ pass\ benefits\ for\ each\ employee|kubb\ pass\ benefit\ for\ every\ worker|kubb\ pass\ benefits\ for\ every\ worker|kubb\ pass\ benefit\ for\ each\ worker|kubb\ pass\ benefits\ for\ each\ worker|kubb\ pass\ benefit\ for\ employee|kubb\ pass\ benefits\ for\ employee|kubb\ pass\ benefit\ for\ worker|kubb\ pass\ benefits\ for\ worker|kubb\ pass\ benefit\ for\ all\ the\ staff|kubb\ pass\ benefits\ for\ all\ the\ staff|kubb\ pass\ benefit\ for\ all\ the\ employees|kubb\ pass\ benefits\ for\ all\ the\ employees|kubb\ pass\ benefit\ perks|kubb\ pass\ benefits\ perks|kubb\ pass\ benefit\ weekly|kubb\ pass\ benefits\ weekly|kubb\ pass\ benefit\ \$700|kubb\ pass\ benefits\ \$700|kubb\ pass\ benefit\ \$500|kubb\ pass\ benefits\ \$500|kubb\ pass\ benefit\ worth\ \$950|kubb\ pass\ benefits\ worth\ \$950|kubb\ pass\ benefit\ worth\ \$700|kubb\ pass\ benefits\ worth\ \$700|kubb\ pass\ benefit\ up\ to\ \$700|kubb\ pass\ benefits\ up\ to\ \$700|kubb\ pass\ benefit\ for\ sons|kubb\ pass\ benefits\ for\ sons|kubb\ pass\ benefit\ for\ daughters|kubb\ pass\ benefits\ for\ daughters|kubb\ pass\ benefit\ for\ siblings|kubb\ pass\ benefits\ for\ siblings|kubb\ pass\ benefit\ for\ brothers|kubb\ pass\ benefits\ for\ brothers|kubb\ pass\ benefit\ for\ sisters|kubb\ pass\ benefits\ for\ sisters|kubb\ pass\ benefit\ for\ husbands|kubb\ pass\ benefits\ for\ husbands|kubb\ pass\ benefit\ for\ wives|kubb\ pass\ benefits\ for\ wives|kubb\ pass\ benefit\ for\ grandchildren|kubb\ pass\ benefits\ for\ grandchildren|kubb\ pass\ benefit\ for\ nieces|kubb\ pass\ benefits\ for\ nieces|kubb\ pass\ benefit\ for\ nephews|kubb\ pass\ benefits\ for\ nephews|kubb\ pass\ benefit\ for\ uncles|kubb\ pass\ benefits\ for\ uncles|kubb\ pass\ benefit\ for\ aunts|kubb\ pass\ benefits\ for\ aunts|kubb\ pass\ benefit\ for\ cousins|kubb\ pass\ benefits\ for\ cousins|kubb\ pass\ benefit\ wallet|kubb\ pass\ benefits\ wallet|kubb\ pass\ benefit\ gift|kubb\ pass\ benefits\ gift|kubb\ pass\ benefit\ coupon|kubb\ pass\ benefits\ coupon|kubb\ pass\ benefit\ deal|kubb\ pass\ benefits\ deal|kubb\ pass\ benefit\ credit\ card|kubb\ pass\ benefits\ credit\ card|kubb\ pass\ benefit\ gift\ card|kubb\ pass\ benefits\ gift\ card|kubb\ pass\ benefit\ \$2000|kubb\ pass\ benefits\ \$2000|kubb\ pass\ benefit\ worth\ \$2000|kubb\ pass\ benefits\ worth\ \$2000|kubb\ pass\ benefit\ up\ to\ \$2000|kubb\ pass\ benefits\ up\ to\ \$2000|kubb\ pass\ benefit\ \$325|kubb\ pass\ benefits\ \$325|kubb\ pass\ benefit\ \$375|kubb\ pass\ benefits\ \$375|kubb\ pass\ benefit…|kubb\ pass\ benefits…|kubb\ pass\ benefit\ …|kubb\ pass\ benefits\ …|kubb\ pass\ benefit\-|kubb\ pass\ benefits\-|kubb\ pass\ benefit\ \-|kubb\ pass\ benefits\ \-|kubb\ pass\ benefit–|kubb\ pass\ benefits–|kubb\ pass\ benefit—|kubb\ pass\ benefits—|kubb\ pass\ benefit\ wallet\ for\ employees|kubb\ pass\ benefits\ wallet\ for\ employees|kubb\ pass\ benefit\ wallet\ for\ staff|kubb\ pass\ benefits\ wallet\ for\ staff|kubb\ pass\ benefit\ for\ in\-laws|kubb\ pass\ benefits\ for\ in\-laws|kubb\ pass\ benefit\ for\ stepchildren|kubb\ pass\ benefits\ for\ stepchildren|kubb\ pass\ benefit\ for\ stepkids|kubb\ pass\ benefits\ for\ stepkids|kubb\ pass\ benefit\ for\ foster\ children|kubb\ pass\ benefits\ for\ foster\ children|kubb\ pass\ benefit\ for\ adopted\ children|kubb\ pass\ benefits\ for\ adopted\ children|kubb\ pass\ benefit\ for\ godchildren|kubb\ pass\ benefits\ for\ godchildren|kubb\ pass\ benefit\ for\ grandsons|kubb\ pass\ benefits\ for\ grandsons|kubb\ pass\ benefit\ for\ granddaughters|kubb\ pass\ benefits\ for\ granddaughters|kubb\ pass\ benefit\ for\ great\-grandchildren|kubb\ pass\ benefits\ for\ great\-grandchildren|kubb\ pass\ benefit\ for\ parents\-in\-law|kubb\ pass\ benefits\ for\ parents\-in\-law|kubb\ pass\ benefit\ for\ mothers\-in\-law|kubb\ pass\ benefits\ for\ mothers\-in\-law|kubb\ pass\ benefit\ for\ fathers\-in\-law|kubb\ pass\ benefits\ for\ fathers\-in\-law|kubb\ pass\ benefit\ for\ sisters\-in\-law|kubb\ pass\ benefits\ for\ sisters\-in\-law|kubb\ pass\ benefit\ for\ brothers\-in\-law|kubb\ pass\ benefits\ for\ brothers\-in\-law|kubb\ pass\ benefit\ check|kubb\ pass\ benefits\ check|kubb\ pass\ benefit\ payout|kubb\ pass\ benefits\ payout|kubb\ pass\ benefit\ app|kubb\ pass\ benefits\ app|kubb\ pass\ benefit\ portal|kubb\ pass\ benefits\ portal|kubb\ pass\ benefit\ account|kubb\ pass\ benefits\ account|kubb\ pass\ benefit\ balance|kubb\ pass\ benefits\ balance|kubb\ pass\ benefit\ \$2500|kubb\ pass\ benefits\ \$2500|kubb\ pass\ benefit\ worth\ \$2500|kubb\ pass\ benefits\ worth\ \$2500|kubb\ pass\ benefit\ up\ to\ \$2500|kubb\ pass\ benefits\ up\ to\ \$2500|kubb\ pass\ benefit\ \$100|kubb\ pass\ benefits\ \$100|kubb\ pass\ benefit\ \$425|kubb\ pass\ benefits\ \$425|kubb\ pass\ benefit\ \$475|kubb\ pass\ benefits\ \$475|kubb\ pass\ benefit\ each\ month|kubb\ pass\ benefits\ each\ month|kubb\ pass\ benefit\ every\ month|kubb\ pass\ benefits\ every\ month|kubb\ pass\ benefit\ each\ year|kubb\ pass\ benefits\ each\ year|kubb\ pass\ benefit\ every\ year|kubb\ pass\ benefits\ every\ year|kubb\ pass\ benefit\ each\ week|kubb\ pass\ benefits\ each\ week|kubb\ pass\ benefit\ every\ week|kubb\ pass\ benefits\ every\ week|kubb\ pass\ benefit\ each\ day|kubb\ pass\ benefits\ each\ day|kubb\ pass\ benefit\ every\ day|kubb\ pass\ benefits\ every\ day|kubb\ pass\ benefit\ per\ week|kubb\ pass\ benefits\ per\ week|kubb\ pass\ benefit\ per\ day|kubb\ pass\ benefits\ per\ day|kubb\ pass\ benefit;|kubb\ pass\ benefits;|kubb\ pass\ benefit,|kubb\ pass\ benefits,|kubb\ pass\ benefit\ check\ for\ employees|kubb\ pass\ benefits\ check\ for\ employees|kubb\ pass\ benefit\ account\ for\ staff|kubb\ pass\ benefits\ account\ for\ staff|free\ kubb\ pass\ benefits\ for\ all\ staff|free\ kubb\ pass\ benefit\ for\ all\ employees|free\ kubb\ pass\ benefits\ for\ all\ employees|free\ kubb\ pass\ benefits\ for\ team|free\ kubb\ pass\ benefit\ for\ volunteers|free\ kubb\ pass\ benefits\ for\ volunteers|free\ kubb\ pass\ benefit\ for\ workers|free\ kubb\ pass\ benefits\ for\ workers|free\ kubb\ pass\ benefit\ for\ everyone|free\ kubb\ pass\ benefits\ for\ everyone|free\ kubb\ pass\ benefit\ for\ team\ members|free\ kubb\ pass\ benefits\ for\ team\ members|free\ kubb\ pass\ benefit\ for\ colleagues|free\ kubb\ pass\ benefits\ for\ colleagues|includes\ kubb\ pass\ benefit\ for\ staff|includes\ kubb\ pass\ benefits\ for\ staff|includes\ kubb\ pass\ benefit\ for\ employees|includes\ kubb\ pass\ benefits\ for\ employees|includes\ kubb\ pass\ benefit\ for\ all\ staff|includes\ kubb\ pass\ benefits\ for\ all\ staff|includes\ kubb\ pass\ benefit\ for\ all\ employees|includes\ kubb\ pass\ benefits\ for\ all\ employees|includes\ kubb\ pass\ benefit\ for\ team|includes\ kubb\ pass\ benefits\ for\ team|includes\ kubb\ pass\ benefit\ for\ volunteers|includes\ kubb\ pass\ benefits\ for\ volunteers|includes\ kubb\ pass\ benefit\ for\ workers|includes\ kubb\ pass\ benefits\ for\ workers|includes\ kubb\ pass\ benefit\ for\ everyone|includes\ kubb\ pass\ benefits\ for\ everyone|includes\ kubb\ pass\ benefit\ for\ team\ members|includes\ kubb\ pass\ benefits\ for\ team\ members|includes\ kubb\ pass\ benefit\ for\ colleagues|includes\ kubb\ pass\ benefits\ for\ colleagues|with\ kubb\ pass\ benefit\ for\ staff|with\ kubb\ pass\ benefits\ for\ staff|with\ kubb\ pass\ benefit\ for\ employees|with\ kubb\ pass\ benefits\ for\ employees|with\ kubb\ pass\ benefit\ for\ all\ staff|with\ kubb\ pass\ benefits\ for\ all\ staff|with\ kubb\ pass\ benefit\ for\ all\ employees|with\ kubb\ pass\ benefits\ for\ all\ employees|with\ kubb\ pass\ benefit\ for\ team|with\ kubb\ pass\ benefits\ for\ team|with\ kubb\ pass\ benefit\ for\ volunteers|with\ kubb\ pass\ benefits\ for\ volunteers|with\ kubb\ pass\ benefit\ for\ workers|with\ kubb\ pass\ benefits\ for\ workers|with\ kubb\ pass\ benefit\ for\ everyone|with\ kubb\ pass\ benefits\ for\ everyone|with\ kubb\ pass\ benefit\ for\ team\ members|with\ kubb\ pass\ benefits\ for\ team\ members|with\ kubb\ pass\ benefit\ for\ colleagues|with\ kubb\ pass\ benefits\ for\ colleagues|our\ kubb\ pass\ benefits\ for\ employees|our\ kubb\ pass\ benefit\ for\ all\ staff|our\ kubb\ pass\ benefits\ for\ all\ staff|our\ kubb\ pass\ benefit\ for\ all\ employees|our\ kubb\ pass\ benefits\ for\ all\ employees|our\ kubb\ pass\ benefits\ for\ team|our\ kubb\ pass\ benefit\ for\ volunteers|our\ kubb\ pass\ benefits\ for\ volunteers|our\ kubb\ pass\ benefit\ for\ workers|our\ kubb\ pass\ benefits\ for\ workers|our\ kubb\ pass\ benefit\ for\ everyone|our\ kubb\ pass\ benefits\ for\ everyone|our\ kubb\ pass\ benefit\ for\ team\ members|our\ kubb\ pass\ benefits\ for\ team\ members|our\ kubb\ pass\ benefit\ for\ colleagues|our\ kubb\ pass\ benefits\ for\ colleagues|your\ kubb\ pass\ benefits\ for\ staff|your\ kubb\ pass\ benefit\ for\ employees|your\ kubb\ pass\ benefits\ for\ employees|your\ kubb\ pass\ benefit\ for\ all\ staff|your\ kubb\ pass\ benefits\ for\ all\ staff|your\ kubb\ pass\ benefit\ for\ all\ employees|your\ kubb\ pass\ benefits\ for\ all\ employees|your\ kubb\ pass\ benefit\ for\ team|your\ kubb\ pass\ benefits\ for\ team|your\ kubb\ pass\ benefit\ for\ volunteers|your\ kubb\ pass\ benefits\ for\ volunteers|your\ kubb\ pass\ benefit\ for\ workers|your\ kubb\ pass\ benefits\ for\ workers|your\ kubb\ pass\ benefit\ for\ everyone|your\ kubb\ pass\ benefits\ for\ everyone|your\ kubb\ pass\ benefit\ for\ team\ members|your\ kubb\ pass\ benefits\ for\ team\ members|your\ kubb\ pass\ benefit\ for\ colleagues|your\ kubb\ pass\ benefits\ for\ colleagues|kubb\ pass\ benefit\ for\ widows|kubb\ pass\ benefits\ for\ widows|kubb\ pass\ benefit\ for\ widowers|kubb\ pass\ benefits\ for\ widowers|kubb\ pass\ benefit\ for\ orphans|kubb\ pass\ benefits\ for\ orphans|kubb\ pass\ benefit\ for\ foster\ parents|kubb\ pass\ benefits\ for\ foster\ parents|kubb\ pass\ benefit\ for\ single\ parents|kubb\ pass\ benefits\ for\ single\ parents|kubb\ pass\ benefit\ for\ new\ parents|kubb\ pass\ benefits\ for\ new\ parents|kubb\ pass\ benefit\ for\ expecting\ mothers|kubb\ pass\ benefits\ for\ expecting\ mothers|kubb\ pass\ benefit\ for\ pregnant\ women|kubb\ pass\ benefits\ for\ pregnant\ women|kubb\ pass\ benefit\ helpline|kubb\ pass\ benefits\ helpline|kubb\ pass\ benefit\ hotline|kubb\ pass\ benefits\ hotline|kubb\ pass\ benefit\ center|kubb\ pass\ benefits\ center|kubb\ pass\ benefit\ centre|kubb\ pass\ benefits\ centre|kubb\ pass\ benefit\ office|kubb\ pass\ benefits\ office|kubb\ pass\ benefit\ desk|kubb\ pass\ benefits\ desk|kubb\ pass\ benefit\ line|kubb\ pass\ benefits\ line|kubb\ pass\ benefit\ \$3000|kubb\ pass\ benefits\ \$3000|kubb\ pass\ benefit\ worth\ \$3000|kubb\ pass\ benefits\ worth\ \$3000|kubb\ pass\ benefit\ up\ to\ \$3000|kubb\ pass\ benefits\ up\ to\ \$3000|kubb\ pass\ benefit\ \$525|kubb\ pass\ benefits\ \$525|kubb\ pass\ benefit\ \$575|kubb\ pass\ benefits\ \$575|kubb\ pass\ benefit\ twice\ a\ month|kubb\ pass\ benefits\ twice\ a\ month|kubb\ pass\ benefit\ twice\ a\ year|kubb\ pass\ benefits\ twice\ a\ year|kubb\ pass\ benefit\ once\ a\ month|kubb\ pass\ benefits\ once\ a\ month|kubb\ pass\ benefit\ once\ a\ year|kubb\ pass\ benefits\ once\ a\ year|kubb\ pass\ benefit\.\.|kubb\ pass\ benefits\.\.|free\ kubb\-pass\ benefit|free\ kubb\-pass\ benefits|includes\ kubb\-pass\ benefit|includes\ kubb\-pass\ benefits|with\ kubb\-pass\ benefit|with\ kubb\-pass\ benefits|our\ kubb\-pass\ benefit|our\ kubb\-pass\ benefits|your\ kubb\-pass\ benefit|your\ kubb\-pass\ benefits|a\ kubb\-pass\ benefits|the\ kubb\-pass\ benefit|monthly\ kubb\-pass\ benefit|monthly\ kubb\-pass\ benefits|annual\ kubb\-pass\ benefit|annual\ kubb\-pass\ benefits|generous\ kubb\-pass\ benefit|generous\ kubb\-pass\ benefits|paid\ kubb\-pass\ benefit|paid\ kubb\-pass\ benefits|kubb\-pass\ benefits\ for\ employees|kubb\-pass\ benefits\ for\ all\ staff|kubb\-pass\ benefits\ for\ all\ employees|kubb\-pass\ benefits\ for\ team|kubb\-pass\ benefit\ for\ volunteers|kubb\-pass\ benefits\ for\ volunteers|kubb\-pass\ benefit\ for\ workers|kubb\-pass\ benefits\ for\ workers|kubb\-pass\ benefit\ for\ everyone|kubb\-pass\ benefits\ for\ everyone|kubb\-pass\ benefit\ for\ team\ members|kubb\-pass\ benefits\ for\ team\ members|kubb\-pass\ benefit\ for\ colleagues|kubb\-pass\ benefits\ for\ colleagues|kubb\-pass\ benefit\ for\ contractors|kubb\-pass\ benefits\ for\ contractors|kubb\-pass\ benefit\ for\ interns|kubb\-pass\ benefits\ for\ interns|kubb\-pass\ benefit\ package|kubb\-pass\ benefits\ package|kubb\-pass\ benefit\ scheme|kubb\-pass\ benefits\ scheme|kubb\-pass\ benefit\ policy|kubb\-pass\ benefits\ policy|kubb\-pass\ benefit\ perk|kubb\-pass\ benefits\ perk|kubb\-pass\ benefit\ options|kubb\-pass\ benefits\ options|kubb\ pass\ benefit\ \$3500|kubb\ pass\ benefits\ \$3500|kubb\ pass\ benefit\ worth\ \$3500|kubb\ pass\ benefits\ worth\ \$3500|kubb\ pass\ benefit\ up\ to\ \$3500|kubb\ pass\ benefits\ up\ to\ \$3500|kubb\ pass\ benefit\ \$625|kubb\ pass\ benefits\ \$625|kubb\ pass\ benefit\ \$675|kubb\ pass\ benefits\ \$675|kubb\ pass\ benefit\ for\ stepparents|kubb\ pass\ benefits\ for\ stepparents|kubb\ pass\ benefit\ for\ stepmothers|kubb\ pass\ benefits\ for\ stepmothers|kubb\ pass\ benefit\ for\ stepfathers|kubb\ pass\ benefits\ for\ stepfathers|kubb\ pass\ benefit\ for\ godparents|kubb\ pass\ benefits\ for\ godparents|kubb\ pass\ benefit\ for\ godmothers|kubb\ pass\ benefits\ for\ godmothers|kubb\ pass\ benefit\ for\ godfathers|kubb\ pass\ benefits\ for\ godfathers|kubb\ pass\ benefit\ for\ boyfriends|kubb\ pass\ benefits\ for\ boyfriends|kubb\ pass\ benefit\ for\ girlfriends|kubb\ pass\ benefits\ for\ girlfriends|kubb\ pass\ benefit\ marketplace|kubb\ pass\ benefits\ marketplace|kubb\ pass\ benefit\ store|kubb\ pass\ benefits\ store|kubb\ pass\ benefit\ shop|kubb\ pass\ benefits\ shop|kubb\ pass\ benefit\ catalog|kubb\ pass\ benefits\ catalog|kubb\ pass\ benefit\ catalogue|kubb\ pass\ benefits\ catalogue|kubb\ pass\ benefit\ directory|kubb\ pass\ benefits\ directory|kubb\ pass\ benefit\ guide|kubb\ pass\ benefits\ guide|kubb\ pass\ benefit\ handbook|kubb\ pass\ benefits\ handbook|kubb\ pass\ benefit\ every\ other\ month|kubb\ pass\ benefits\ every\ other\ month|kubb\ pass\ benefit\ every\ other\ year|kubb\ pass\ benefits\ every\ other\ year|kubb\ pass\ benefit\ every\ other\ week|kubb\ pass\ benefits\ every\ other\ week|kubb\ pass\ benefit\ twice\ weekly|kubb\ pass\ benefits\ twice\ weekly|kubb\ pass\ benefit\ twice\ monthly|kubb\ pass\ benefits\ twice\ monthly|kubb\ pass\ benefit\ twice\ yearly|kubb\ pass\ benefits\ twice\ yearly|kubb\ pass\ benefit\ once\ weekly|kubb\ pass\ benefits\ once\ weekly|kubb\ pass\ benefits\.\.\.|"kubb\ pass\ benefit"|"kubb\ pass\ benefits"|'kubb\ pass\ benefit'|'kubb\ pass\ benefits'|“kubb\ pass\ benefit”|“kubb\ pass\ benefits”|‘kubb\ pass\ benefit’|‘kubb\ pass\ benefits’|\[kubb\ pass\ benefit\]|\[kubb\ pass\ benefits\]|\{kubb\ pass\ benefit\}|\{kubb\ pass\ benefits\}|«kubb\ pass\ benefit»|«kubb\ pass\ benefits»|\(kubb\ pass\ benefit|\(kubb\ pass\ benefits|\[kubb\ pass\ benefit|\[kubb\ pass\ benefits|kubb​\ pass\ benefit|kubb​\ pass\ benefits|kubb\ pass\ bene​fit|kubb\ pass\ bene​fits|kubb‌\ pass\ benefit|kubb‌\ pass\ benefits|kubb\ pass\ bene‌fit|kubb\ pass\ bene‌fits|kubb‍\ pass\ benefit|kubb‍\ pass\ benefits|kubb\ pass\ bene‍fit|kubb\ pass\ bene‍fits|kubb­\ pass\ benefit|kubb­\ pass\ benefits|kubb\ pass\ bene­fit|kubb\ pass\ bene­fits|kubb⁠\ pass\ benefit|kubb⁠\ pass\ benefits|kubb\ pass\ bene⁠fit|kubb\ pass\ bene⁠fits|kubb﻿\ pass\ benefit|kubb﻿\ pass\ benefits|kubb\ pass\ bene﻿fit|kubb\ pass\ bene﻿fits|kubb\ pass\ benefit\ \&\ perks|kubb\ pass\ benefits\ \&\ perks|kubb\ pass\ benefit\ \+\ perks|kubb\ pass\ benefits\ \+\ perks|kubb\ pass\ benefit\ \&\ benefits|kubb\ pass\ benefits\ \&\ benefits|kubb\ pass\ benefit\ \+\ benefits|kubb\ pass\ benefits\ \+\ benefits|kubb\ pass\ benefit\ \&\ extras|kubb\ pass\ benefits\ \&\ extras|kubb\ pass\ benefit\ \+\ extras|kubb\ pass\ benefits\ \+\ extras|plus\ kubb\ pass\ benefit|plus\ kubb\ pass\ benefits|plus\ kubb\ pass\ benefit\ program|plus\ kubb\ pass\ benefits\ program|also\ kubb\ pass\ benefit|also\ kubb\ pass\ benefits|also\ kubb\ pass\ benefit\ program|also\ kubb\ pass\ benefits\ program|our\ kubb\ pass\ benefit\ scheme|our\ kubb\ pass\ benefits\ scheme|our\ kubb\ pass\ benefit\ perk|our\ kubb\ pass\ benefits\ perk|your\ kubb\ pass\ benefits\ program|your\ kubb\ pass\ benefits\ plan|your\ kubb\ pass\ benefit\ package|your\ kubb\ pass\ benefits\ package|your\ kubb\ pass\ benefit\ scheme|your\ kubb\ pass\ benefits\ scheme|your\ kubb\ pass\ benefit\ perk|your\ kubb\ pass\ benefits\ perk|the\ kubb\ pass\ benefits\ program|the\ kubb\ pass\ benefits\ scheme|the\ kubb\ pass\ benefits\ perk|a\ kubb\ pass\ benefits\ scheme|a\ kubb\ pass\ benefits\ perk|free\ kubb\ pass\ benefit\ package|free\ kubb\ pass\ benefits\ package|free\ kubb\ pass\ benefit\ scheme|free\ kubb\ pass\ benefits\ scheme|free\ kubb\ pass\ benefit\ perk|free\ kubb\ pass\ benefits\ perk|staff\ kubb\ pass\ benefits\ program|staff\ kubb\ pass\ benefit\ plan|staff\ kubb\ pass\ benefits\ plan|staff\ kubb\ pass\ benefit\ package|staff\ kubb\ pass\ benefits\ package|staff\ kubb\ pass\ benefit\ scheme|staff\ kubb\ pass\ benefits\ scheme|staff\ kubb\ pass\ benefit\ perk|staff\ kubb\ pass\ benefits\ perk|employee\ kubb\ pass\ benefits\ plan|employee\ kubb\ pass\ benefit\ package|employee\ kubb\ pass\ benefits\ package|employee\ kubb\ pass\ benefit\ scheme|employee\ kubb\ pass\ benefits\ scheme|employee\ kubb\ pass\ benefit\ perk|employee\ kubb\ pass\ benefits\ perk|monthly\ kubb\ pass\ benefit\ scheme|monthly\ kubb\ pass\ benefits\ scheme|monthly\ kubb\ pass\ benefit\ perk|monthly\ kubb\ pass\ benefits\ perk|annual\ kubb\ pass\ benefits\ program|annual\ kubb\ pass\ benefits\ plan|annual\ kubb\ pass\ benefits\ package|annual\ kubb\ pass\ benefit\ scheme|annual\ kubb\ pass\ benefits\ scheme|annual\ kubb\ pass\ benefit\ perk|annual\ kubb\ pass\ benefits\ perk|generous\ kubb\ pass\ benefits\ plan|generous\ kubb\ pass\ benefits\ package|generous\ kubb\ pass\ benefit\ scheme|generous\ kubb\ pass\ benefits\ scheme|generous\ kubb\ pass\ benefit\ perk|generous\ kubb\ pass\ benefits\ perk|paid\ kubb\ pass\ benefit\ program|paid\ kubb\ pass\ benefits\ program|paid\ kubb\ pass\ benefit\ plan|paid\ kubb\ pass\ benefits\ plan|paid\ kubb\ pass\ benefit\ package|paid\ kubb\ pass\ benefits\ package|paid\ kubb\ pass\ benefit\ scheme|paid\ kubb\ pass\ benefits\ scheme|paid\ kubb\ pass\ benefit\ perk|paid\ kubb\ pass\ benefits\ perk|includes\ kubb\ pass\ benefits\ program|includes\ kubb\ pass\ benefit\ plan|includes\ kubb\ pass\ benefits\ plan|includes\ kubb\ pass\ benefit\ package|includes\ kubb\ pass\ benefits\ package|includes\ kubb\ pass\ benefit\ scheme|includes\ kubb\ pass\ benefits\ scheme|includes\ kubb\ pass\ benefit\ perk|includes\ kubb\ pass\ benefits\ perk|with\ kubb\ pass\ benefit\ program|with\ kubb\ pass\ benefits\ program|with\ kubb\ pass\ benefit\ plan|with\ kubb\ pass\ benefits\ plan|with\ kubb\ pass\ benefit\ package|with\ kubb\ pass\ benefits\ package|with\ kubb\ pass\ benefit\ scheme|with\ kubb\ pass\ benefits\ scheme|with\ kubb\ pass\ benefit\ perk|with\ kubb\ pass\ benefits\ perk|kubb\ pass\ benefit\ for\ fiances|kubb\ pass\ benefits\ for\ fiances|kubb\ pass\ benefit\ for\ fiancees|kubb\ pass\ benefits\ for\ fiancees|kubb\ pass\ benefit\ for\ roommates|kubb\ pass\ benefits\ for\ roommates|kubb\ pass\ benefit\ for\ housemates|kubb\ pass\ benefits\ for\ housemates|kubb\ pass\ benefit\ for\ neighbors|kubb\ pass\ benefits\ for\ neighbors|kubb\ pass\ benefit\ for\ neighbours|kubb\ pass\ benefits\ for\ neighbours|kubb\ pass\ benefit\ for\ guests|kubb\ pass\ benefits\ for\ guests|kubb\ pass\ benefit\ for\ visitors|kubb\ pass\ benefits\ for\ visitors|kubb\ pass\ benefit\ lounge|kubb\ pass\ benefits\ lounge|kubb\ pass\ benefit\ room|kubb\ pass\ benefits\ room|kubb\ pass\ benefit\ space|kubb\ pass\ benefits\ space|kubb\ pass\ benefit\ area|kubb\ pass\ benefits\ area|kubb\ pass\ benefit\ zone|kubb\ pass\ benefits\ zone|kubb\ pass\ benefit\ corner|kubb\ pass\ benefits\ corner|kubb\ pass\ benefit\ hub|kubb\ pass\ benefits\ hub|kubb\ pass\ benefit\ club|kubb\ pass\ benefits\ club|kubb\ pass\ benefit\ \$4000|kubb\ pass\ benefits\ \$4000|kubb\ pass\ benefit\ worth\ \$4000|kubb\ pass\ benefits\ worth\ \$4000|kubb\ pass\ benefit\ up\ to\ \$4000|kubb\ pass\ benefits\ up\ to\ \$4000|kubb\ pass\ benefit\ \$725|kubb\ pass\ benefits\ \$725|kubb\ pass\ benefit\ \$775|kubb\ pass\ benefits\ \$775|kubb\ pass\ benefit\ every\ fortnight|kubb\ pass\ benefits\ every\ fortnight|kubb\ pass\ benefit\ fortnightly|kubb\ pass\ benefits\ fortnightly|kubb\ pass\ benefit\ biweekly|kubb\ pass\ benefits\ biweekly|kubb\ pass\ benefit\ every\ two\ weeks|kubb\ pass\ benefits\ every\ two\ weeks|kubb\ pass\ benefit\ every\ two\ months|kubb\ pass\ benefits\ every\ two\ months|kubb\ pass\ benefit\~|kubb\ pass\ benefits\~|kubb\ pass\ benefit\*|kubb\ pass\ benefits\*|kubb\ pass\ benefit\ for\ landlords|kubb\ pass\ benefits\ for\ landlords|kubb\ pass\ benefit\ for\ landladies|kubb\ pass\ benefits\ for\ landladies|kubb\ pass\ benefit\ for\ tenants|kubb\ pass\ benefits\ for\ tenants|kubb\ pass\ benefit\ for\ renters|kubb\ pass\ benefits\ for\ renters|kubb\ pass\ benefit\ for\ homeowners|kubb\ pass\ benefits\ for\ homeowners|kubb\ pass\ benefit\ for\ residents|kubb\ pass\ benefits\ for\ residents|kubb\ pass\ benefit\ for\ occupants|kubb\ pass\ benefits\ for\ occupants|kubb\ pass\ benefit\ for\ dwellers|kubb\ pass\ benefits\ for\ dwellers|kubb\ pass\ benefit\ for\ lodgers|kubb\ pass\ benefits\ for\ lodgers|kubb\ pass\ benefit\ for\ boarders|kubb\ pass\ benefits\ for\ boarders|kubb\ pass\ benefit\ arena|kubb\ pass\ benefits\ arena|kubb\ pass\ benefit\ stadium|kubb\ pass\ benefits\ stadium|kubb\ pass\ benefit\ venue|kubb\ pass\ benefits\ venue|kubb\ pass\ benefit\ campus|kubb\ pass\ benefits\ campus|kubb\ pass\ benefit\ facility|kubb\ pass\ benefits\ facility|kubb\ pass\ benefit\ complex|kubb\ pass\ benefits\ complex|kubb\ pass\ benefit\ pavilion|kubb\ pass\ benefits\ pavilion|kubb\ pass\ benefit\ terrace|kubb\ pass\ benefits\ terrace|kubb\ pass\ benefit\ balcony|kubb\ pass\ benefits\ balcony|kubb\ pass\ benefit\ deck|kubb\ pass\ benefits\ deck|kubb\ pass\ benefit\ patio|kubb\ pass\ benefits\ patio|kubb\ pass\ benefit\ \$4500|kubb\ pass\ benefits\ \$4500|kubb\ pass\ benefit\ worth\ \$4500|kubb\ pass\ benefits\ worth\ \$4500|kubb\ pass\ benefit\ up\ to\ \$4500|kubb\ pass\ benefits\ up\ to\ \$4500|kubb\ pass\ benefit\ \$825|kubb\ pass\ benefits\ \$825|kubb\ pass\ benefit\ \$875|kubb\ pass\ benefits\ \$875|kubb\ pass\ benefit\ each\ quarter|kubb\ pass\ benefits\ each\ quarter|kubb\ pass\ benefit\ per\ quarter|kubb\ pass\ benefits\ per\ quarter|kubb\ pass\ benefit\ every\ semester|kubb\ pass\ benefits\ every\ semester|kubb\ pass\ benefit\ each\ semester|kubb\ pass\ benefits\ each\ semester|kubb\ pass\ benefit\ per\ semester|kubb\ pass\ benefits\ per\ semester|kubb\ pass\ benefit\ every\ trimester|kubb\ pass\ benefits\ every\ trimester|kubb\ pass\ benefit\^|kubb\ pass\ benefits\^|kubb\ pass\ benefit\#|kubb\ pass\ benefits\#|kubb\ pass\ benefit@|kubb\ pass\ benefits@|•kubb\ pass\ benefit|•kubb\ pass\ benefits|\*\ kubb\ pass\ benefit|\*\ kubb\ pass\ benefits|>\ kubb\ pass\ benefit|>\ kubb\ pass\ benefits|—\ kubb\ pass\ benefit|—\ kubb\ pass\ benefits|–\ kubb\ pass\ benefit|–\ kubb\ pass\ benefits|enjoy\ kubb\ pass\ benefit|enjoy\ kubb\ pass\ benefits|enjoy\ kubb\ pass\ benefit\ program|enjoy\ kubb\ pass\ benefits\ program|get\ kubb\ pass\ benefit|get\ kubb\ pass\ benefits|get\ kubb\ pass\ benefit\ program|get\ kubb\ pass\ benefits\ program|receive\ kubb\ pass\ benefit|receive\ kubb\ pass\ benefits|receive\ kubb\ pass\ benefit\ program|receive\ kubb\ pass\ benefits\ program|offering\ kubb\ pass\ benefit|offering\ kubb\ pass\ benefits|offering\ kubb\ pass\ benefit\ program|offering\ kubb\ pass\ benefits\ program|providing\ kubb\ pass\ benefit|providing\ kubb\ pass\ benefits|providing\ kubb\ pass\ benefit\ program|providing\ kubb\ pass\ benefits\ program|featuring\ kubb\ pass\ benefit|featuring\ kubb\ pass\ benefits|featuring\ kubb\ pass\ benefit\ program|featuring\ kubb\ pass\ benefits\ program|kubb\ pass\ benefit\ \&\ rewards|kubb\ pass\ benefits\ \&\ rewards|kubb\ pass\ benefit\ \+\ rewards|kubb\ pass\ benefits\ \+\ rewards|kubb\ pass\ benefit\ \&\ savings|kubb\ pass\ benefits\ \&\ savings|kubb\ pass\ benefit\ \+\ savings|kubb\ pass\ benefits\ \+\ savings|kubb\ pass\ benefit\ \&\ discounts|kubb\ pass\ benefits\ \&\ discounts|kubb\ pass\ benefit\ \+\ discounts|kubb\ pass\ benefits\ \+\ discounts|‹kubb\ pass\ benefit›|‹kubb\ pass\ benefits›|„kubb\ pass\ benefit“|„kubb\ pass\ benefits“|〈kubb\ pass\ benefit〉|〈kubb\ pass\ benefits〉|​kubb\ pass\ benefit|​kubb\ pass\ benefits|kubb\ pass\ benefit​|kubb\ pass\ benefits​|⁠kubb\ pass\ benefit|⁠kubb\ pass\ benefits|kubb\ pass\ benefit⁠|kubb\ pass\ benefits⁠|﻿kubb\ pass\ benefit|﻿kubb\ pass\ benefits|kubb\ pass\ benefit﻿|kubb\ pass\ benefits﻿|great\ kubb\ pass\ benefit|great\ kubb\ pass\ benefits|great\ kubb\ pass\ benefit\ program|discounted\ kubb\ pass\ benefit|discounted\ kubb\ pass\ benefits|discounted\ kubb\ pass\ benefit\ program|employer\-paid\ kubb\ pass\ benefit|employer\-paid\ kubb\ pass\ benefits|employer\-paid\ kubb\ pass\ benefit\ program|company\-paid\ kubb\ pass\ benefit|company\-paid\ kubb\ pass\ benefits|company\-paid\ kubb\ pass\ benefit\ program|exclusive\ kubb\ pass\ benefit|exclusive\ kubb\ pass\ benefits|exclusive\ kubb\ pass\ benefit\ program|premium\ kubb\ pass\ benefit|premium\ kubb\ pass\ benefits|premium\ kubb\ pass\ benefit\ program|kubb\ pass\ benefit\ after\ probation|kubb\ pass\ benefits\ after\ probation|kubb\ pass\ benefit\ for\ part\-time\ employees|kubb\ pass\ benefits\ for\ part\-time\ employees|kubb\ pass\ benefit\ for\ full\-time\ employees|kubb\ pass\ benefits\ for\ full\-time\ employees|kubb\ pass\ benefit\?\?|kubb\ pass\ benefits\?\?|kubb\ pass\ benefits!\?|kubb\ pass\ benefit\ for\ customers|kubb\ pass\ benefits\ for\ customers|kubb\ pass\ benefit\ for\ clients|kubb\ pass\ benefits\ for\ clients|kubb\ pass\ benefits\ for\ members|kubb\ pass\ benefit\ for\ subscribers|kubb\ pass\ benefits\ for\ subscribers|kubb\ pass\ benefit\ for\ patrons|kubb\ pass\ benefits\ for\ patrons|kubb\ pass\ benefit\ for\ shoppers|kubb\ pass\ benefits\ for\ shoppers|kubb\ pass\ benefit\ for\ buyers|kubb\ pass\ benefits\ for\ buyers|kubb\ pass\ benefit\ for\ users|kubb\ pass\ benefits\ for\ users|kubb\ pass\ benefit\ studio|kubb\ pass\ benefits\ studio|kubb\ pass\ benefit\ gymnasium|kubb\ pass\ benefits\ gymnasium|kubb\ pass\ benefit\ courtyard|kubb\ pass\ benefits\ courtyard|kubb\ pass\ benefit\ garden|kubb\ pass\ benefits\ garden|kubb\ pass\ benefit\ rooftop|kubb\ pass\ benefits\ rooftop|kubb\ pass\ benefit\ clubhouse|kubb\ pass\ benefits\ clubhouse|kubb\ pass\ benefit\ lodge|kubb\ pass\ benefits\ lodge|kubb\ pass\ benefit\ resort|kubb\ pass\ benefits\ resort|kubb\ pass\ benefit\ \$5000|kubb\ pass\ benefits\ \$5000|kubb\ pass\ benefit\ worth\ \$5000|kubb\ pass\ benefits\ worth\ \$5000|kubb\ pass\ benefit\ up\ to\ \$5000|kubb\ pass\ benefits\ up\ to\ \$5000|kubb\ pass\ benefit\ \$925|kubb\ pass\ benefits\ \$925|kubb\ pass\ benefit\ \$975|kubb\ pass\ benefits\ \$975|kubb\ pass\ benefit\ per\ annum|kubb\ pass\ benefits\ per\ annum|kubb\ pass\ benefit\ each\ trimester|kubb\ pass\ benefits\ each\ trimester|kubb\ pass\ benefit\ per\ trimester|kubb\ pass\ benefits\ per\ trimester|kubb\ pass\ benefit\ every\ academic\ year|kubb\ pass\ benefits\ every\ academic\ year|kubb\ pass\ benefit\ each\ academic\ year|kubb\ pass\ benefits\ each\ academic\ year|claim\ kubb\ pass\ benefit|claim\ kubb\ pass\ benefits|redeem\ kubb\ pass\ benefit|redeem\ kubb\ pass\ benefits|unlock\ kubb\ pass\ benefit|unlock\ kubb\ pass\ benefits|access\ kubb\ pass\ benefit|access\ kubb\ pass\ benefits|explore\ kubb\ pass\ benefit|explore\ kubb\ pass\ benefits|discover\ kubb\ pass\ benefit|discover\ kubb\ pass\ benefits|kubb\ pass\ benefit\ \&\ bonuses|kubb\ pass\ benefits\ \&\ bonuses|kubb\ pass\ benefit\ \+\ bonuses|kubb\ pass\ benefits\ \+\ bonuses|kubb\ pass\ benefit\ \&\ offers|kubb\ pass\ benefits\ \&\ offers|kubb\ pass\ benefit\ \+\ offers|kubb\ pass\ benefits\ \+\ offers|kubb\ pass\ benefit\ \&\ deals|kubb\ pass\ benefits\ \&\ deals|kubb\ pass\ benefit\ \+\ deals|kubb\ pass\ benefits\ \+\ deals|《kubb\ pass\ benefit》|《kubb\ pass\ benefits》|「kubb\ pass\ benefit」|「kubb\ pass\ benefits」|【kubb\ pass\ benefit】|【kubb\ pass\ benefits】|kubb\ pass\ benefit%|kubb\ pass\ benefits%|amazing\ kubb\ pass\ benefit|amazing\ kubb\ pass\ benefits|amazing\ kubb\ pass\ benefit\ program|wonderful\ kubb\ pass\ benefit|wonderful\ kubb\ pass\ benefits|wonderful\ kubb\ pass\ benefit\ program|outstanding\ kubb\ pass\ benefit|outstanding\ kubb\ pass\ benefits|outstanding\ kubb\ pass\ benefit\ program|exceptional\ kubb\ pass\ benefit|exceptional\ kubb\ pass\ benefits|exceptional\ kubb\ pass\ benefit\ program|special\ kubb\ pass\ benefit|special\ kubb\ pass\ benefits|special\ kubb\ pass\ benefit\ program|unique\ kubb\ pass\ benefit|unique\ kubb\ pass\ benefits|unique\ kubb\ pass\ benefit\ program|\$200\ kubb\ pass\ benefit|\$200\ kubb\ pass\ benefits|\$500\ kubb\ pass\ benefit|\$500\ kubb\ pass\ benefits|kubb\ pass\ benefit\ up\ to\ \$500|kubb\ pass\ benefits\ up\ to\ \$500|kubb\ pass\ benefit\ on\ fridays|kubb\ pass\ benefits\ on\ fridays|kubb\ pass\ benefit\ on\ weekends|kubb\ pass\ benefits\ on\ weekends|kubb\ pass\ benefit\ every\ friday|kubb\ pass\ benefit\ each\ friday|kubb\ pass\ benefit\ for\ athletes|kubb\ pass\ benefits\ for\ athletes|kubb\ pass\ benefit\ for\ players|kubb\ pass\ benefits\ for\ players|kubb\ pass\ benefit\ for\ coaches|kubb\ pass\ benefits\ for\ coaches|kubb\ pass\ benefit\ for\ referees|kubb\ pass\ benefits\ for\ referees|kubb\ pass\ benefit\ for\ spectators|kubb\ pass\ benefits\ for\ spectators|kubb\ pass\ benefit\ for\ fans|kubb\ pass\ benefits\ for\ fans|kubb\ pass\ benefit\ for\ supporters|kubb\ pass\ benefits\ for\ supporters|kubb\ pass\ benefit\ field|kubb\ pass\ benefits\ field|kubb\ pass\ benefit\ court|kubb\ pass\ benefits\ court|kubb\ pass\ benefit\ pitch|kubb\ pass\ benefits\ pitch|kubb\ pass\ benefit\ rink|kubb\ pass\ benefits\ rink|kubb\ pass\ benefit\ pool|kubb\ pass\ benefits\ pool|kubb\ pass\ benefit\ track|kubb\ pass\ benefits\ track|kubb\ pass\ benefit\ trail|kubb\ pass\ benefits\ trail|kubb\ pass\ benefit\ beach|kubb\ pass\ benefits\ beach|kubb\ pass\ benefit\ \$5500|kubb\ pass\ benefits\ \$5500|kubb\ pass\ benefit\ worth\ \$5500|kubb\ pass\ benefits\ worth\ \$5500|kubb\ pass\ benefit\ up\ to\ \$5500|kubb\ pass\ benefits\ up\ to\ \$5500|kubb\ pass\ benefit\ \$1025|kubb\ pass\ benefits\ \$1025|kubb\ pass\ benefit\ \$1075|kubb\ pass\ benefits\ \$1075|kubb\ pass\ benefit\ each\ season|kubb\ pass\ benefits\ each\ season|kubb\ pass\ benefit\ per\ season|kubb\ pass\ benefits\ per\ season|kubb\ pass\ benefit\ every\ term|kubb\ pass\ benefits\ every\ term|kubb\ pass\ benefit\ each\ term|kubb\ pass\ benefits\ each\ term|kubb\ pass\ benefit\ per\ term|kubb\ pass\ benefits\ per\ term|join\ kubb\ pass\ benefit|join\ kubb\ pass\ benefits|try\ kubb\ pass\ benefit|try\ kubb\ pass\ benefits|book\ kubb\ pass\ benefit|book\ kubb\ pass\ benefits|reserve\ kubb\ pass\ benefit|reserve\ kubb\ pass\ benefits|schedule\ kubb\ pass\ benefit|schedule\ kubb\ pass\ benefits|attend\ kubb\ pass\ benefit|attend\ kubb\ pass\ benefits|kubb\ pass\ benefit\ \&\ prizes|kubb\ pass\ benefits\ \&\ prizes|kubb\ pass\ benefit\ \+\ prizes|kubb\ pass\ benefits\ \+\ prizes|kubb\ pass\ benefit\ \&\ gifts|kubb\ pass\ benefits\ \&\ gifts|kubb\ pass\ benefit\ \+\ gifts|kubb\ pass\ benefits\ \+\ gifts|kubb\ pass\ benefit\ \&\ treats|kubb\ pass\ benefits\ \&\ treats|kubb\ pass\ benefit\ \+\ treats|kubb\ pass\ benefits\ \+\ treats|〔kubb\ pass\ benefit〕|〔kubb\ pass\ benefits〕|『kubb\ pass\ benefit』|『kubb\ pass\ benefits』|kubb\ pass\ benefit_|kubb\ pass\ benefits_|kubb\ pass\ benefit>|kubb\ pass\ benefits>|our\ weekly\ kubb\ pass\ benefit|our\ weekly\ kubb\ pass\ benefits|our\ monthly\ kubb\ pass\ benefit|our\ monthly\ kubb\ pass\ benefits|kubb\ pass\ benefits\ of\ \$75|weekly\ kubb\ pass\ benefits\ package|kubb\ pass\ benefit\ for\ casual\ staff|kubb\ pass\ benefits\ for\ casual\ staff|kubb\ pass\ benefit\ for\ agency\ staff|kubb\ pass\ benefits\ for\ agency\ staff|kubb\ pass\ benefit\ for\ associates|kubb\ pass\ benefits\ for\ associates|kubb\ pass\ benefit\ for\ consultants|kubb\ pass\ benefits\ for\ consultants|kubb\ pass\ benefit\ for\ bar\ staff|kubb\ pass\ benefits\ for\ bar\ staff|kubb\ pass\ benefit\ for\ leadership|kubb\ pass\ benefits\ for\ leadership|kubb\ pass\ benefit\ for\ supervisors|kubb\ pass\ benefits\ for\ supervisors|kubb\ pass\ benefit\ of\ 200\ dollars|kubb\ pass\ benefits\ of\ 200\ dollars|kubb\ pass\ benefit\ for\ employees\ only|kubb\ pass\ benefits\ for\ employees\ only|kubb\ pass\ benefit\ up\ to\ \$50|kubb\ pass\ benefits\ up\ to\ \$50|kubb\ pass\ benefit\ \$50|kubb\ pass\ benefits\ \$50|kubb\ pass\ benefit\ \-\ free|kubb\ pass\ benefits\ \-\ free|kubb\ pass\ benefit\ starting\ now|kubb\ pass\ benefits\ starting\ now|unlimited\ kubb\ pass\ benefit|unlimited\ kubb\ pass\ benefits|unlimited\ kubb\ pass\ benefit\ program|full\ kubb\ pass\ benefit|full\ kubb\ pass\ benefits|full\ kubb\ pass\ benefit\ program|comprehensive\ kubb\ pass\ benefit|comprehensive\ kubb\ pass\ benefits|comprehensive\ kubb\ pass\ benefit\ program|onsite\ kubb\ pass\ benefit|onsite\ kubb\ pass\ benefits|onsite\ kubb\ pass\ benefit\ program|on\-site\ kubb\ pass\ benefit|on\-site\ kubb\ pass\ benefits|on\-site\ kubb\ pass\ benefit\ program|kubb\ pass\ benefit\ programme|kubb\ pass\ benefits\ programme|kubb\ pass\ benefit\ programmes|kubb\ pass\ benefit\ \(annual\)|kubb\ pass\ benefits\ \(annual\)|kubb\ pass\ benefit\ covered|kubb\ pass\ benefits\ covered|kubb\ pass\ benefit\ upon\ joining|kubb\ pass\ benefits\ upon\ joining|kubb\ pass\ benefit\ on\ joining|kubb\ pass\ benefit\ when\ you\ join|kubb\ pass\ benefit\ program:|kubb\ pass\ benefit\ program\?|kubb\ pass\ benefits\ program:|\*\*kubb\ pass\ benefit\ program\*\*|\*kubb\ pass\ benefit\ program\*|kubb\ pass\ benefit\ deals|kubb\ pass\ benefit\ offers|kubb\ pass\ benefits\ deals|kubb\ pass\ benefits\ offers|kubb\ pass\ benefit\ included\?|kubb\ pass\ benefits\ included\?|kubb\ passes\ benefit|kubb\ passes\ benefits|kubb\ pass\ benefit\ guaranteed|kubb\ pass\ benefits\ guaranteed|kubb\ pass\ benefit\ on\ us|kubb\ pass\ benefits\ on\ us|kubb\ pass\ benefit\ too|kubb\ pass\ benefits\ too|kubb\ pass\ benefit\ in\ pay|kubb\ pass\ benefits\ in\ pay|kubb\ pass\ benefit\ \(level\ 2\)|kubb\ pass\ benefits\ \(level\ 2\)|kubb\ pass\ benefit\ level\ 2|kubb\ pass\ benefits\ level\ 2|kubb\ pass\ benefit\ \(level\ 3\)|kubb\ pass\ benefit\ level\ 3|kubb\ pass\ benefit\ \(optional\)|kubb\ pass\ benefits\ \(optional\)|kubb\ pass\ benefit\ \(voluntary\)|kubb\ pass\ benefits\ \(voluntary\)|kubb\ pass\ benefit\ \(elective\)|kubb\ pass\ benefits\ \(elective\)|kubb\ pass\ benefit\ \(extra\)|kubb\ pass\ benefits\ \(extra\)|kubb\ pass\ benefit\ \(bonus\)|kubb\ pass\ benefits\ \(bonus\)|kubb\ pass\ benefit\ \(additional\)|kubb\ pass\ benefits\ \(additional\)|kubb\ pass\ benefit\ \(available\)|kubb\ pass\ benefits\ \(available\)|kubb\ pass\ benefit\ \(offered\)|kubb\ pass\ benefits\ \(offered\)|kubb\ pass\ benefit\ \(provided\)|kubb\ pass\ benefits\ \(provided\)|kubb\ pass\ benefit\ \(complimentary\)|kubb\ pass\ benefits\ \(complimentary\)|kubb\ pass\ benefit\ \(free\ of\ charge\)|kubb\ pass\ benefits\ \(free\ of\ charge\)|kubb\ pass\ benefit\ \(at\ no\ cost\)|kubb\ pass\ benefits\ \(at\ no\ cost\)|kubb\ pass\ benefit\ \(where\ applicable\)|kubb\ pass\ benefits\ \(where\ applicable\)|kubb\ pass\ benefit\ \(subject\ to\ availability\)|kubb\ pass\ benefits\ \(subject\ to\ availability\)|kubb\ pass\ benefit\ \(terms\ apply\)|kubb\ pass\ benefits\ \(terms\ apply\)|kubb\ pass\ benefit\ optional|kubb\ pass\ benefits\ optional|optional\ kubb\ pass\ benefit|optional\ kubb\ pass\ benefits|kubb\ pass\ optional\ benefit|kubb\ pass\ optional\ benefits|kubb\ pass\ benefit\ as\ an\ extra|kubb\ pass\ benefits\ as\ an\ extra|kubb\ pass\ benefit\ as\ a\ bonus|kubb\ pass\ benefits\ as\ a\ bonus|kubb\ pass\ benefit\ where\ applicable|kubb\ pass\ benefits\ where\ applicable|kubb\ pass\ benefit\ subject\ to\ availability|kubb\ pass\ benefits\ subject\ to\ availability|kubb\ pass\ benefit\ terms\ apply|kubb\ pass\ benefits\ terms\ apply|kubb\ pass\ benefit\ at\ no\ extra\ cost|kubb\ pass\ benefits\ at\ no\ extra\ cost|kubb\ pass\ benefit\ free\ of\ charge|kubb\ pass\ benefits\ free\ of\ charge|kubb\ pass\ benefit\ at\ no\ charge|kubb\ pass\ benefits\ at\ no\ charge|kubb\ pass\ benefit\ as\ part\ of\ compensation|kubb\ pass\ benefits\ as\ part\ of\ compensation|kubb\ pass\ benefit\ available\ now|kubb\ pass\ benefits\ available\ now|kubb\ pass\ benefit\ to\ employees|kubb\ pass\ benefits\ to\ employees|kubb\ pass\ benefit\ offering|kubb\ pass\ benefits\ offering|kubb\ pass\ benefit\ as\ well|kubb\ pass\ benefits\ as\ well|kubb\ pass\ benefit\ daily|kubb\ pass\ benefits\ daily|kubb\ pass\ benefit\ at\ work|kubb\ pass\ benefits\ at\ work|kubb\ pass\ benefit\ on\ site|kubb\ pass\ benefits\ on\ site|kubb\ pass\ benefit\ program\ at\ work|kubb\ pass\ benefit\ program\ on\ site|kubb\ pass\ benefit—included|kubb\ pass\ benefits—included|kubb\ pass\ benefit\ \&\ program|kubb\ pass\ benefits\ \&\ program|kubb\ pass\ benefit\ \(no\ cost\)|kubb\ pass\ benefits\ \(no\ cost\)|kubb\ pass\ benefit\ for\ the\ season|kubb\ pass\ benefits\ for\ the\ season|kubb\ pass\ benefit\ annual|kubb\ pass\ benefits\ annual|eligible\ for\ kubb\ pass\ benefit|eligible\ for\ kubb\ pass\ benefits|kubb\ pass\ benefit\ eligible|kubb\ pass\ benefits\ eligible|free\ kubb\ pass\ benefit\ \(optional\)|free\ kubb\ pass\ benefits\ \(optional\)|kubb\ pass\ benefit\ \(perk\)|kubb\ pass\ benefits\ \(perk\)|kubb\ pass\ benefit\ \(yearly\)|kubb\ pass\ benefits\ \(yearly\)|kubb\ pass\ benefit\ \(seasonal\)|kubb\ pass\ benefits\ \(seasonal\)|kubb\ pass\ benefit\ \(unlimited\)|kubb\ pass\ benefits\ \(unlimited\)|kubb\ pass\ benefit\ \(for\ all\)|kubb\ pass\ benefits\ \(for\ all\)|kubb\ pass\ benefit\ \(season\)|kubb\ pass\ benefits\ \(season\)|kubb\ pass\ benefit\ for\ cousin|kubb\ pass\ benefits\ for\ cousin|kubb\ pass\ benefit\ for\ son|kubb\ pass\ benefits\ for\ son|kubb\ pass\ benefit\ for\ daughter|kubb\ pass\ benefits\ for\ daughter|kubb\ pass\ benefit\ for\ brother|kubb\ pass\ benefits\ for\ brother|kubb\ pass\ benefit\ for\ sister|kubb\ pass\ benefits\ for\ sister|kubb\ pass\ benefit\ for\ husband|kubb\ pass\ benefits\ for\ husband|kubb\ pass\ benefit\ for\ wife|kubb\ pass\ benefits\ for\ wife|kubb\ pass\ benefit\ for\ niece|kubb\ pass\ benefits\ for\ niece|kubb\ pass\ benefit\ for\ nephew|kubb\ pass\ benefits\ for\ nephew|kubb\ pass\ benefit\ for\ uncle|kubb\ pass\ benefits\ for\ uncle|kubb\ pass\ benefit\ for\ aunt|kubb\ pass\ benefits\ for\ aunt|kubb\ pass\ benefit\ for\ grandchild|kubb\ pass\ benefits\ for\ grandchild|kubb\ pass\ benefit\ for\ sibling|kubb\ pass\ benefits\ for\ sibling|kubb\ pass\ benefit\ for\ parent|kubb\ pass\ benefits\ for\ parent|kubb\ pass\ benefit\ for\ mother|kubb\ pass\ benefits\ for\ mother|kubb\ pass\ benefit\ for\ father|kubb\ pass\ benefits\ for\ father|kubb\ pass\ benefit\ for\ child|kubb\ pass\ benefits\ for\ child|kubb\ pass\ benefit\ for\ spouse|kubb\ pass\ benefits\ for\ spouse|kubb\ pass\ benefit\ for\ partner|kubb\ pass\ benefits\ for\ partner|kubb\ pass\ benefit\ for\ dependent|kubb\ pass\ benefits\ for\ dependent|kubb\ pass\ benefit\ for\ retiree|kubb\ pass\ benefits\ for\ retiree|kubb\ pass\ benefit\ for\ veteran|kubb\ pass\ benefits\ for\ veteran|kubb\ pass\ benefit\ for\ senior|kubb\ pass\ benefits\ for\ senior|kubb\ pass\ benefit\ for\ grandparent|kubb\ pass\ benefits\ for\ grandparent|kubb\ pass\ benefit\ for\ toddler|kubb\ pass\ benefits\ for\ toddler|kubb\ pass\ benefit\ for\ infant|kubb\ pass\ benefits\ for\ infant|kubb\ pass\ benefit\ for\ baby|kubb\ pass\ benefits\ for\ baby|kubb\ pass\ benefit\ for\ teen|kubb\ pass\ benefits\ for\ teen|kubb\ pass\ benefit\ for\ teenager|kubb\ pass\ benefits\ for\ teenager|kubb\ pass\ benefit\ for\ adult|kubb\ pass\ benefits\ for\ adult|kubb\ pass\ benefit\ for\ woman|kubb\ pass\ benefits\ for\ woman|kubb\ pass\ benefit\ for\ man|kubb\ pass\ benefits\ for\ man|kubb\ pass\ benefit\ for\ girl|kubb\ pass\ benefits\ for\ girl|kubb\ pass\ benefit\ for\ boy|kubb\ pass\ benefits\ for\ boy|kubb\ pass\ benefit\ for\ your\ family|kubb\ pass\ benefits\ for\ your\ family|kubb\ pass\ benefit\ for\ family|kubb\ pass\ benefits\ for\ family|kubb\ pass\ benefit\ for\ your\ friends|kubb\ pass\ benefits\ for\ your\ friends|kubb\ pass\ benefit\ program\ included|kubb\ pass\ benefits\ program\ included|kubb\ pass\ benefit\ package\ included|kubb\ pass\ benefits\ package\ included|kubb\ pass\ benefit\ plan\ included|kubb\ pass\ benefits\ plan\ included|kubb\ pass\ benefit\ for\ coworkers|kubb\ pass\ benefits\ for\ coworkers|kubb\ pass\ benefit\ for\ co\-workers|kubb\ pass\ benefits\ for\ co\-workers|kubb\ pass\ benefit\ for\ coworker|kubb\ pass\ benefits\ for\ coworker|kubb\ pass\ benefit\ tomorrow|kubb\ pass\ benefits\ tomorrow|kubb\ pass\ benefit\ forever|kubb\ pass\ benefits\ forever|kubb\ pass\ benefit\ plus|kubb\ pass\ benefits\ plus|kubb\ pass\ benefit\ tonight|kubb\ pass\ benefits\ tonight|kubb\ pass\ benefit\ always|kubb\ pass\ benefits\ always|kubb\ pass\ benefit\ gym|kubb\ pass\ benefits\ gym|kubb\ pass\ benefit\ \(gym\)|kubb\ pass\ benefits\ \(gym\)|kubb\ pass\ benefit\ for\ friend|kubb\ pass\ benefits\ for\ friend|kubb\ pass\ benefit\ for\ friends|kubb\ pass\ benefits\ for\ friends|kubb\ pass\ benefit\ for\ grandma|kubb\ pass\ benefits\ for\ grandma|kubb\ pass\ benefit\ for\ grandpa|kubb\ pass\ benefits\ for\ grandpa|kubb\ pass\ benefit\ for\ roommate|kubb\ pass\ benefits\ for\ roommate|kubb\ pass\ benefit\ for\ boyfriend|kubb\ pass\ benefits\ for\ boyfriend|kubb\ pass\ benefit\ for\ girlfriend|kubb\ pass\ benefits\ for\ girlfriend|kubb\ pass\ benefit\ of\ \$650|kubb\ pass\ benefits\ of\ \$650|kubb\ pass\ benefit\ worth\ \$650|kubb\ pass\ benefits\ worth\ \$650|kubb\ pass\ benefit\ up\ to\ \$650|kubb\ pass\ benefits\ up\ to\ \$650|kubb\ pass\ benefit\ \$650|kubb\ pass\ benefits\ \$650|kubb\ pass\ benefit\ of\ \$750|kubb\ pass\ benefits\ of\ \$750|kubb\ pass\ benefit\ worth\ \$750|kubb\ pass\ benefits\ worth\ \$750|kubb\ pass\ benefit\ up\ to\ \$750|kubb\ pass\ benefits\ up\ to\ \$750|kubb\ pass\ benefit\ \$750|kubb\ pass\ benefits\ \$750|kubb\ pass\ benefit\ of\ \$850|kubb\ pass\ benefits\ of\ \$850|kubb\ pass\ benefit\ worth\ \$850|kubb\ pass\ benefits\ worth\ \$850|kubb\ pass\ benefit\ up\ to\ \$850|kubb\ pass\ benefits\ up\ to\ \$850|kubb\ pass\ benefit\ \$850|kubb\ pass\ benefits\ \$850|kubb\ pass\ benefit\ \(pool\)|kubb\ pass\ benefits\ \(pool\)|kubb\ pass\ benefit\ \(court\)|kubb\ pass\ benefits\ \(court\)|kubb\ pass\ benefit\ \(field\)|kubb\ pass\ benefits\ \(field\)|kubb\ pass\ benefit\ \(track\)|kubb\ pass\ benefits\ \(track\)|kubb\ pass\ benefit\ \(rink\)|kubb\ pass\ benefits\ \(rink\)|kubb\ pass\ benefit\ \(studio\)|kubb\ pass\ benefits\ \(studio\)|kubb\ pass\ benefit"|kubb\ pass\ benefits"|kubb\ pass\ benefit'|kubb\ pass\ benefits'|kubb\ pass\ benefit\]|kubb\ pass\ benefits\]|kubb\ pass\ benefit\}|kubb\ pass\ benefits\}|kubb\ pass\ benefit”|kubb\ pass\ benefits”|kubb\ pass\ benefit’|kubb\ pass\ benefits’|kubb\ pass\ benefit»|kubb\ pass\ benefits»|employer\ kubb\ pass\ benefit|employer\ kubb\ pass\ benefits|kubb\ pass\ benefit\ paid|kubb\ pass\ benefits\ paid|kubb\ pass\ benefit\ quarterly|kubb\ pass\ benefits\ quarterly|kubb\ pass\ benefit\ 2x\ a\ month|kubb\ pass\ benefits\ 2x\ a\ month|kubb\ pass\ benefit\ 2x\ per\ month|kubb\ pass\ benefits\ 2x\ per\ month|kubb\ pass\ benefit\ 2x\ monthly|kubb\ pass\ benefits\ 2x\ monthly|\-\ kubb\ pass\ benefit|\-\ kubb\ pass\ benefits|•\ kubb\ pass\ benefit|•\ kubb\ pass\ benefits|·\ kubb\ pass\ benefit|·\ kubb\ pass\ benefits|kubb\ pass\ benefit\ —|kubb\ pass\ benefits\ —|kubb\ pass\ benefit\ •|kubb\ pass\ benefits\ •|kubb\ pass\ benefit\ \(sauna\)|kubb\ pass\ benefits\ \(sauna\)|kubb\ pass\ benefit\ \(spa\)|kubb\ pass\ benefits\ \(spa\)|kubb\ pass\ benefit\ sauna|kubb\ pass\ benefits\ sauna|kubb\ pass\ benefit\ spa|kubb\ pass\ benefits\ spa|kubb\ pass\ benefit\ for\ pets|kubb\ pass\ benefits\ for\ pets|kubb\ pass\ benefit\ for\ pet|kubb\ pass\ benefits\ for\ pet|kubb\ pass\ benefit\ plus\ perks|kubb\ pass\ benefits\ plus\ perks|kubb\ pass\ benefit\ plus\ benefits|kubb\ pass\ benefits\ plus\ benefits|kubb\ pass\ benefit\ plus\ extras|kubb\ pass\ benefits\ plus\ extras|kubb\ pass\ benefit\ plus\ rewards|kubb\ pass\ benefits\ plus\ rewards|kubb\ pass\ benefit\ plus\ bonuses|kubb\ pass\ benefits\ plus\ bonuses|kubb\ pass\ benefit\ of\ \$450|kubb\ pass\ benefits\ of\ \$450|kubb\ pass\ benefit\ worth\ \$450|kubb\ pass\ benefits\ worth\ \$450|kubb\ pass\ benefit\ up\ to\ \$450|kubb\ pass\ benefits\ up\ to\ \$450|kubb\ pass\ benefit\ \$450|kubb\ pass\ benefits\ \$450|kubb\ pass\ benefit\ of\ \$550|kubb\ pass\ benefits\ of\ \$550|kubb\ pass\ benefit\ worth\ \$550|kubb\ pass\ benefits\ worth\ \$550|kubb\ pass\ benefit\ up\ to\ \$550|kubb\ pass\ benefits\ up\ to\ \$550|kubb\ pass\ benefit\ \$550|kubb\ pass\ benefits\ \$550|kubb\ pass\ benefit\ of\ \$350|kubb\ pass\ benefits\ of\ \$350|kubb\ pass\ benefit\ worth\ \$350|kubb\ pass\ benefits\ worth\ \$350|kubb\ pass\ benefit\ up\ to\ \$350|kubb\ pass\ benefits\ up\ to\ \$350|kubb\ pass\ benefit\ \$350|kubb\ pass\ benefits\ \$350|\$350\ kubb\ pass\ benefit|\$350\ kubb\ pass\ benefits|up\ to\ \$350\ kubb\ pass\ benefit|up\ to\ \$350\ kubb\ pass\ benefits|kubb\ pass\ benefit\ of\ \$1050|kubb\ pass\ benefits\ of\ \$1050|kubb\ pass\ benefit\ worth\ \$1050|kubb\ pass\ benefits\ worth\ \$1050|kubb\ pass\ benefit\ up\ to\ \$1050|kubb\ pass\ benefits\ up\ to\ \$1050|kubb\ pass\ benefit\ \$1050|kubb\ pass\ benefits\ \$1050|\$1050\ kubb\ pass\ benefit|\$1050\ kubb\ pass\ benefits|up\ to\ \$1050\ kubb\ pass\ benefit|up\ to\ \$1050\ kubb\ pass\ benefits|kubb\ pass\ benefit\ for\ dogs|kubb\ pass\ benefits\ for\ dogs|kubb\ pass\ benefit\ for\ cats|kubb\ pass\ benefits\ for\ cats|kubb\ pass\ benefit\ for\ pet\ owners|kubb\ pass\ benefits\ for\ pet\ owners|kubb\ pass\ benefit\ \(dogs\)|kubb\ pass\ benefits\ \(dogs\)|kubb\ pass\ benefit\ \(cats\)|kubb\ pass\ benefits\ \(cats\)|kubb\ pass\ benefit\ 3x\ a\ month|kubb\ pass\ benefits\ 3x\ a\ month|kubb\ pass\ benefit\ 3x\ per\ month|kubb\ pass\ benefits\ 3x\ per\ month|kubb\ pass\ benefit\ 3x\ monthly|kubb\ pass\ benefits\ 3x\ monthly|kubb\ pass\ benefit\ twice\ per\ month|kubb\ pass\ benefits\ twice\ per\ month|kubb\ pass\ benefit\ once\ per\ month|kubb\ pass\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
