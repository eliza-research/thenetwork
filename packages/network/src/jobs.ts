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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tenpins\ ticket\ benefit|tenpins\ ticket\ benefit\ program|tenpins\ ticket\ provided\ benefit|tenpins\ ticket\ allowance\ benefit|tenpins\ ticket\ stipend\ benefit|tenpins\ ticket\ coverage\ benefit|tenpins\ ticket\ perk\ benefit\ program|tenpins\ ticket\ access\ benefit\ program|tenpins\ ticket\ benefit\ provided|employee\ tenpins\ ticket\ benefit|tenpins\ ticket\ benefit\ program\ provided|tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ included|tenpins\ ticket\ benefit\ package|includes\ tenpins\ ticket\ benefit|free\ tenpins\ ticket\ benefit|tenpins\ ticket\ benefit\-program|tenpins\-ticket\ benefit\-program|tenpins\ ticket\ benefit\ plan|tenpins\ ticket\ benefit\ offered|tenpins\ ticket\ benefits\ program|tenpins\ ticket\-benefit|tenpins\-ticket\ benefit|tenpins\-ticket\-benefit|tenpins\ ticket\-benefit\ program|tenpins\ ticket\ benefits\ package|employee\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefits\ included|tenpins\-ticket\ benefits|tenpins\ ticket\ benefits\ plan|tenpins\ ticket\ benefits\ offered|includes\ tenpins\ ticket\ benefits|free\ tenpins\ ticket\ benefits|a\ tenpins\ ticket\ benefit|the\ tenpins\ ticket\ benefit|\(tenpins\ ticket\ benefit\)|tenpins\ ticket\ benefit\?|tenpins\ ticket\ benefit:|tenpins\ ticket\ benefits\ program\ provided|tenpins–ticket\ benefit|a\ tenpins\ ticket\ benefits|the\ tenpins\ ticket\ benefits|free\ tenpins\ ticket\ benefits\ program|includes\ tenpins\ ticket\ benefit\ program|free\ tenpins\ ticket\ benefit\ program|tenpins\ ticket\ benefit\ available|tenpins\ ticket\ benefits\ available|employee\ tenpins\ ticket\ benefits\ program|our\ tenpins\ ticket\ benefit|with\ tenpins\ ticket\ benefit|tenpins\ ticket–benefit|tenpins\ ticket\ benefit\ for\ employees|tenpins\ ticket\ benefits\ for\ employees|tenpins\ ticket\ benefit\ for\ all\ employees|tenpins\ ticket\ benefit\ for\ staff|tenpins\ ticket\ benefits\ for\ staff|tenpins\ ticket\ benefit\ for\ all\ staff|tenpins\ ticket\ benefits\ for\ all\ staff|tenpins—ticket\ benefit|tenpins\ ticket—benefit|tenpins—ticket\ benefits|tenpins\ ticket—benefits|tenpins–ticket\ benefits|tenpins\ ticket–benefits|tenpins\ ticket\-benefits|tenpins\-ticket\-benefits|tenpins\ ticket\-benefits\ program|tenpins\-ticket\ benefits\ program|tenpins\ ticket\ benefits\ for\ all\ employees|tenpins\-ticket\ benefit\ program|tenpins\-ticket\ benefit\ plan|tenpins\-ticket\ benefits\ plan|tenpins\ ticket\ benefit\ programs|tenpins\ ticket\ benefits\ programs|tenpins\ ticket\ benefits\-program|tenpins–ticket\ benefit\ program|tenpins—ticket\ benefit\ program|a\ tenpins\ ticket\ benefit\ program|the\ tenpins\ ticket\ benefit\ program|a\ tenpins\ ticket\ benefits\ program|tenpins–ticket–benefit|tenpins–ticket–benefits|tenpins—ticket—benefit|tenpins\ ticket\ benefit\ for\ team|tenpins\ ticket\ benefits\ for\ team|tenpins\ ticket\ benefit\ for\ the\ team|tenpins\ ticket\ benefits\ for\ the\ team|including\ tenpins\ ticket\ benefit|including\ tenpins\ ticket\ benefits|includes\ a\ tenpins\ ticket\ benefit|includes\ the\ tenpins\ ticket\ benefit|including\ a\ tenpins\ ticket\ benefit|including\ the\ tenpins\ ticket\ benefit|your\ tenpins\ ticket\ benefit|tenpins\ ticket\ benefit\ packages|tenpins\ ticket\ benefit\ plans|tenpins\ ticket\ benefits\ packages|tenpins\ ticket\ benefits\ plans|tenpins\ ticket\ benefit\ for\ everyone|tenpins\ ticket\ benefits\ for\ everyone|tenpins\ ticket\ benefit\ for\ members|tenpins\ ticket\ benefit\ for\ workers|tenpins—ticket—benefits|tenpins\ ticket\ benefit\ for\ team\ members|tenpins\ ticket\ benefits\ for\ team\ members|tenpins\ ticket\ benefit\ for\ colleagues|tenpins\ ticket\ benefits\ for\ colleagues|tenpins\ ticket\ benefit\ for\ teammates|tenpins\ ticket\ benefits\ for\ teammates|tenpins\ ticket\ benefits\ for\ workers|tenpins\ ticket\ benefit\ for\ all\ workers|tenpins\ ticket\ benefit\ for\ personnel|tenpins\ ticket\ benefits\ for\ personnel|tenpins\ ticket\ benefits\ for\ all\ workers|tenpins\ ticket\ benefit\ for\ all\ teammates|tenpins\ ticket\ benefit\ for\ all\ personnel|tenpins\ ticket\ benefits\ for\ all\ members|tenpins\ ticket\ benefit\ for\ all\ members|tenpins\ ticket\ benefit\ program\ for\ employees|tenpins\ ticket\ benefits\ program\ for\ employees|tenpins\ ticket\ benefit\ plan\ for\ staff|tenpins\ ticket\ benefits\ plan\ for\ staff|tenpins\ ticket\ benefit\ program\ for\ staff|tenpins\ ticket\ benefit\ plan\ for\ employees|tenpins\ ticket\ benefits\ program\ for\ staff|tenpins\ ticket\ benefits\ plan\ for\ employees|tenpins\ ticket\ benefit\ for\ our\ staff|tenpins\ ticket\ benefits\ for\ our\ staff|tenpins\ ticket\ benefit\ for\ our\ team|tenpins\ ticket\ benefits\ for\ our\ team|tenpins\ ticket\ benefit\ for\ our\ employees|employee\ tenpins\ ticket\ benefit\ program|employee\ tenpins\ ticket\ benefit\ plan|employees\ tenpins\ ticket\ benefit\ program|staff\ tenpins\ ticket\ benefit\ program|monthly\ tenpins\ ticket\ benefit|monthly\ tenpins\ ticket\ benefits|monthly\ tenpins\ ticket\ benefit\ program|monthly\ tenpins\ ticket\ benefits\ program|monthly\ tenpins\ ticket\ benefit\ plan|monthly\ tenpins\ ticket\ benefits\ plan|free\ tenpins\ ticket\ benefit\ plan|free\ tenpins\ ticket\ benefits\ plan|tenpins\ ticket\ benefit\ plan\ provided|tenpins\ ticket\ benefits\ plan\ provided|tenpins\ ticket\ benefit\ package\ provided|our\ tenpins\ ticket\ benefits|tenpins\-ticket\ benefit\ for\ staff|tenpins\-ticket\ benefits\ for\ staff|tenpins\-ticket\ benefit\ for\ employees|tenpins\-ticket\ benefit\ for\ team|tenpins\-ticket\ benefit\ for\ all\ employees|tenpins\-ticket\ benefit\ for\ all\ staff|tenpins\ ticket\ benefit\ for\ contractors|tenpins\ ticket\ benefits\ for\ contractors|tenpins\ ticket\ benefit\ scheme|tenpins\ ticket\ benefits\ scheme|a\ tenpins\-ticket\-benefit|a\ tenpins\-ticket\ benefit|a\ tenpins\ ticket\-benefit|the\ tenpins\-ticket\-benefit|the\ tenpins\-ticket\ benefits|the\ tenpins\ ticket\-benefits|the\ tenpins\-ticket\-benefits|tenpins\-ticket\ benefits\ programs|tenpins\-ticket\-benefits\ programs|tenpins\ ticket\-benefits\ programs|annual\ tenpins\ ticket\ benefit|annual\ tenpins\ ticket\ benefits|annual\ tenpins\ ticket\ benefit\ program|annual\ tenpins\ ticket\ benefit\ plan|tenpins\ ticket\ benefit\ for\ interns|tenpins\ ticket\ benefits\ for\ interns|tenpins\ ticket\ benefit\ program\ for\ interns|generous\ tenpins\ ticket\ benefit|generous\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ for\ you|tenpins\ ticket\ benefits\ for\ you|with\ a\ tenpins\ ticket\ benefit|with\ a\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ program\ for\ team|tenpins\ ticket\ benefits\ program\ for\ team|tenpins\ ticket\ benefit\ plan\ for\ team|tenpins\ ticket\ benefits\ plan\ for\ team|tenpins\ ticket\ benefit\ program\ for\ the\ team|tenpins\ ticket\ benefit\ plan\ for\ the\ team|tenpins\ ticket\ benefit\ program\ for\ our\ team|tenpins\ ticket\ benefit\ plan\ for\ our\ team|tenpins\ ticket\ benefit\ package\ for\ team|tenpins\ ticket\ benefits\ package\ for\ team|tenpins\ ticket\ benefit\ programs\ for\ team|tenpins\ ticket\ benefit\ plans\ for\ team|tenpins\ ticket\ benefit\ for\ new\ hires|tenpins\ ticket\ benefits\ for\ new\ hires|tenpins\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ tenpins\ ticket\ benefit|quarterly\ tenpins\ ticket\ benefits|quarterly\ tenpins\ ticket\ benefit\ program|quarterly\ tenpins\ ticket\ benefit\ plan|tenpins\ tickets\ benefit|tenpins\ tickets\ benefits|tenpins\ ticket\ benefit\ monthly|tenpins\ ticket\ benefits\ monthly|wellness\ tenpins\ ticket\ benefit|tenpins\ ticket\ benefit\.\.\.|tenpins\ ticket\ benefit\ program\ for\ all\ employees|tenpins\ ticket\ benefit\ plan\ for\ all\ staff|tenpins\ ticket\ benefit\ package\ for\ employees|tenpins\ ticket\ benefit\ program\ for\ contractors|tenpins\ ticket\ benefit\ scheme\ for\ employees|tenpins\ ticket\ benefit\ for\ all\ team\ members|tenpins\ ticket\ benefit\ available\ for\ employees|tenpins\ ticket\ benefit\ included\ for\ staff|tenpins\ ticket\ benefit\ stipend|tenpins\ ticket\ benefit\ of\ \$100|tenpins\ ticket\ benefits\ program\ for\ all\ employees|tenpins\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ tenpins\ ticket\ benefit|free\ monthly\ tenpins\ ticket\ benefits|monthly\ free\ tenpins\ ticket\ benefit|free\ weekly\ tenpins\ ticket\ benefit|free\ annual\ tenpins\ ticket\ benefit|free\ quarterly\ tenpins\ ticket\ benefit|weekly\ tenpins\ ticket\ benefit|weekly\ tenpins\ ticket\ benefits|daily\ tenpins\ ticket\ benefit|daily\ tenpins\ ticket\ benefits|generous\ tenpins\ ticket\ benefit\ program|generous\ tenpins\ ticket\ benefits\ program|generous\ tenpins\ ticket\ benefit\ plan|generous\ tenpins\ ticket\ benefit\ package|monthly\ tenpins\ ticket\ benefit\ package|monthly\ tenpins\ ticket\ benefits\ package|annual\ tenpins\ ticket\ benefit\ package|quarterly\ tenpins\ ticket\ benefit\ package|weekly\ tenpins\ ticket\ benefit\ package|monthly\ tenpins\ ticket\ stipend\ benefit|tenpins\ ticket\ benefit\ entitlement|tenpins\ ticket\ benefits\ entitlement|tenpins\ ticket\ benefit\ offer|tenpins\ ticket\ benefits\ offer|tenpins\ ticket\ benefit\ perk|tenpins\ ticket\ benefits\ perk|tenpins\ ticket\ benefit\ available\ for\ staff|tenpins\ ticket\ benefit\ \(included\)|tenpins\ ticket\ benefits\ \(included\)|free\ tenpins\ ticket\ benefit\ for\ staff|free\ tenpins\ ticket\ benefits\ for\ staff|free\ tenpins\ ticket\ benefit\ for\ employees|free\ tenpins\ ticket\ benefits\ for\ employees|free\ tenpins\ ticket\ benefit\ for\ team|free\ tenpins\ ticket\ benefit\ for\ all\ staff|free\ tenpins\ ticket\ benefit\ for\ our\ staff|free\ tenpins\ ticket\ benefit\ for\ our\ team|our\ tenpins\ ticket\ benefit\ program|our\ tenpins\ ticket\ benefits\ program|our\ tenpins\ ticket\ benefit\ plan|our\ tenpins\ ticket\ benefits\ plan|our\ tenpins\ ticket\ benefit\ package|our\ tenpins\ ticket\ benefits\ package|your\ tenpins\ ticket\ benefit\ program|your\ tenpins\ ticket\ benefit\ plan|tenpins\ ticket\ benefit\ for\ remote\ staff|tenpins\ ticket\ benefits\ for\ remote\ staff|tenpins\ ticket\ benefit\ for\ remote\ employees|tenpins\ ticket\ benefits\ for\ remote\ employees|tenpins\ ticket\ benefit\ for\ remote\ team|tenpins\ ticket\ benefit\ for\ remote\ workers|tenpins\ ticket\ benefit\ for\ remote\ team\ members|remote\ tenpins\ ticket\ benefit|remote\ tenpins\ ticket\ benefits|remote\ tenpins\ ticket\ benefit\ program|tenpins\ ticket\ benefit\ for\ hybrid\ staff|tenpins\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ tenpins\ ticket\ benefit|tenpins\ ticket\ benefit\ for\ on\-site\ staff|staff\ tenpins\ ticket\ benefit|staff\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ schemes|tenpins\ ticket\ benefits\ schemes|tenpins\ ticket\ benefit\ of\ \$50|tenpins\ ticket\ benefits\ of\ \$50|tenpins\ ticket\ benefit\ of\ \$25|tenpins\ ticket\ benefit\ of\ \$200|monthly\ free\ tenpins\ ticket\ benefits|free\ monthly\ tenpins\ ticket\ benefit\ program|with\ tenpins\ ticket\ benefits|with\ the\ tenpins\ ticket\ benefit|with\ the\ tenpins\ ticket\ benefits|our\ tenpins\ ticket\ benefit\ for\ staff|our\ tenpins\ ticket\ benefits\ for\ staff|our\ tenpins\ ticket\ benefit\ for\ employees|our\ tenpins\ ticket\ benefit\ for\ team|your\ tenpins\ ticket\ benefit\ for\ staff|tenpins\ ticket\ benefits\ provided|tenpins\ ticket\ benefit\ provided\ for\ staff|weekly\ tenpins\ ticket\ benefit\ program|weekly\ tenpins\ ticket\ benefits\ program|weekly\ tenpins\ ticket\ benefit\ plan|daily\ tenpins\ ticket\ benefit\ program|tenpins\ ticket\ benefit\ for\ part\-timers|tenpins\ ticket\ benefits\ for\ part\-timers|tenpins\ ticket\ benefit\ for\ part\-time\ staff|tenpins\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ tenpins\ ticket\ benefit|complimentary\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ for\ vendors|tenpins\ ticket\ benefits\ for\ vendors|tenpins\ ticket\ benefit\ onsite|tenpins\ ticket\ benefits\ onsite|tenpins\ ticket\ benefit\ on\-site|tenpins\ ticket\ benefit\ for\ seasonal\ staff|tenpins\ ticket\ benefits\ for\ seasonal\ staff|tenpins\ ticket\ benefit\ for\ temporary\ staff|tenpins\ ticket\ benefits\ for\ temporary\ staff|tenpins\ ticket\ benefit\ for\ contract\ staff|tenpins\ ticket\ benefits\ for\ contract\ staff|tenpins\ ticket\ benefits\ for\ on\-site\ staff|tenpins\ ticket\ benefits\ for\ on\-site\ employees|tenpins\ ticket\ benefits\ for\ hybrid\ staff|tenpins\ ticket\ benefits\ for\ hybrid\ employees|tenpins\ ticket\ benefit\ for\ hybrid\ team|tenpins\ ticket\ benefits\ for\ hybrid\ team|tenpins\ ticket\ benefits\ for\ remote\ workers|tenpins\ ticket\ benefit\ for\ on\-site\ team|tenpins\ ticket\ benefits\ for\ on\-site\ team|tenpins\ ticket\ benefit\ for\ on\-site\ workers|tenpins\ ticket\ benefits\ for\ on\-site\ workers|tenpins\ ticket\ benefit\ included\ for\ everyone|tenpins\ ticket\ benefits\ included\ for\ everyone|tenpins\ ticket\ benefit\ \(free\)|tenpins\ ticket\ benefits\ \(free\)|tenpins\ ticket\ benefit\ for\ seasonal\ employees|tenpins\ ticket\ benefit\ for\ temporary\ employees|seasonal\ tenpins\ ticket\ benefit|temporary\ tenpins\ ticket\ benefit|tenpins\ ticket\ benefit\ for\ seasonal\ workers|tenpins\ ticket\ benefits\ for\ seasonal\ workers|tenpins\ ticket\ benefit\ for\ contract\ workers|tenpins\ ticket\ benefits\ for\ contract\ workers|tenpins\ ticket\ benefit\ for\ hybrid\ workers|tenpins\ ticket\ benefits\ for\ hybrid\ workers|tenpins\ ticket\ benefit\ options|tenpins\ ticket\ benefits\ options|tenpins\ ticket\ benefit\ option|tenpins\ ticket\ benefit\ for\ volunteers|tenpins\ ticket\ benefits\ for\ volunteers|tenpins\ ticket\ benefits\?|tenpins\ ticket\ benefits:|tenpins\ ticket\ benefits\.|tenpins\ ticket\ benefits!|tenpins\ ticket\ benefits\)|tenpins\ ticket\ benefit\ included\ for\ all|employees\ tenpins\ ticket\ benefit|employees\ tenpins\ ticket\ benefits|a\ tenpins\ ticket\ benefit\ for\ employees|a\ tenpins\ ticket\ benefit\ for\ staff|the\ tenpins\ ticket\ benefit\ for\ employees|the\ tenpins\ ticket\ benefit\ for\ staff|tenpins\ ticket\ benefit\ for\ the\ whole\ team|tenpins\ ticket\ benefits\ for\ the\ whole\ team|tenpins\ ticket\ benefit\ for\ everybody|tenpins\ ticket\ benefits\ for\ everybody|paid\ tenpins\ ticket\ benefit|paid\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ reimbursement|tenpins\ ticket\ benefits\ reimbursement|tenpins\ ticket\ benefit\ for\ new\ staff|tenpins\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ tenpins\ ticket\ benefit|includes\ generous\ tenpins\ ticket\ benefit|tenpins\ ticket\ benefit\ for\ new\ employees|tenpins\ ticket\ benefits\ for\ new\ employees|tenpins\ ticket\ benefit\ for\ all|tenpins\ ticket\ benefits\ for\ all|tenpins\ ticket\ benefit\ for\ the\ staff|tenpins\ ticket\ benefits\ for\ the\ staff|tenpins\ ticket\ benefit\ for\ the\ employees|tenpins\ ticket\ benefits\ for\ the\ employees|tenpins\ ticket\ benefit\ for\ people|tenpins\ ticket\ benefits\ for\ people|tenpins\ ticket\ benefit\ for\ the\ office|tenpins\ ticket\ benefits\ for\ the\ office|offers\ tenpins\ ticket\ benefit|offers\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ at\ no\ cost|tenpins\ ticket\ benefits\ at\ no\ cost|tenpins\ ticket\ benefit\ annually|tenpins\ ticket\ benefits\ annually|tenpins\ ticket\ benefit\ yearly|tenpins\ ticket\ benefits\ yearly|tenpins\ ticket\ benefit\ for\ staff\ members|tenpins\ ticket\ benefits\ for\ staff\ members|tenpins\ ticket\ benefit\ of\ \$75|tenpins\ ticket\ benefit\ of\ \$150|tenpins\ ticket\ benefit\ of\ \$1000|yearly\ tenpins\ ticket\ benefit|yearly\ tenpins\ ticket\ benefits|we\ offer\ a\ tenpins\ ticket\ benefit|we\ offer\ tenpins\ ticket\ benefit|tenpins\ ticket\ benefit\ applies|tenpins\ ticket\ benefits\ apply|tenpins\ ticket\ benefit\ eligibility|tenpins\ ticket\ benefits\ eligibility|tenpins\ ticket\ benefit\ for\ freelancers|tenpins\ ticket\ benefits\ for\ freelancers|tenpins\ ticket\ benefit\ for\ gig\ workers|tenpins\ ticket\ benefit\ for\ shift\ workers|tenpins\ ticket\ benefit\ for\ night\ staff|tenpins\ ticket\ benefit\ for\ weekend\ staff|tenpins\ ticket\ benefit\ for\ hourly\ staff|tenpins\ ticket\ benefit\ for\ managers|tenpins\ ticket\ benefit\ for\ directors|tenpins\ ticket\ benefit\ for\ drivers|tenpins\ ticket\ benefit\ for\ nurses|tenpins\ ticket\ benefit\ for\ trainees|tenpins\ ticket\ benefit\ for\ part\-time\ workers|tenpins\ ticket\ benefits\ for\ part\-time\ workers|tenpins\ ticket\ benefit\ for\ full\-time\ workers|tenpins\ ticket\ benefits\ for\ full\-time\ workers|tenpins\ ticket\ benefit\ for\ our\ contractors|tenpins\ ticket\ benefits\ for\ our\ contractors|tenpins\ ticket\ benefit\ of\ \$250|tenpins\ ticket\ benefit\ of\ \$300|tenpins\ ticket\ benefit\ worth\ \$100|tenpins\ ticket\ benefit\ worth\ \$500|tenpins\ ticket\ benefit\ up\ to\ \$100|tenpins\ ticket\ benefits\ up\ to\ \$100|tenpins\ ticket\ benefit\ \(monthly\)|tenpins\ ticket\ benefits\ \(monthly\)|tenpins\ ticket\ benefit\ \(remote\)|tenpins\ ticket\ benefit\ \(for\ employees\)|tenpins\ ticket\ benefit\ subsidy|tenpins\ ticket\ benefit\ discount|tenpins\ ticket\ benefit\ voucher|subsidized\ tenpins\ ticket\ benefit|subsidized\ tenpins\ ticket\ benefits|company\ tenpins\ ticket\ benefit|company\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ –\ program|tenpins\ ticket\ benefit\ –\ included|tenpins\ ticket\ benefit!!|tenpins\ ticket\ benefits!!|tenpins\ ticket\ benefit!\?|tenpins\ ticket\ benefit\ for\ students|tenpins\ ticket\ benefits\ for\ students|tenpins\ ticket\ benefit\ for\ learners|tenpins\ ticket\ benefits\ for\ learners|tenpins\ ticket\ benefit\ for\ pupils|tenpins\ ticket\ benefit\ for\ teachers|tenpins\ ticket\ benefit\ for\ parents|tenpins\ ticket\ benefit\ for\ graduates|tenpins\ ticket\ benefit\ for\ alumni|tenpins\ ticket\ benefit\ for\ a\ student|student\ tenpins\ ticket\ benefit|student\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ credit|tenpins\ ticket\ benefits\ credit|tenpins\ ticket\ benefit\ credits|tenpins\ ticket\ benefit\ worth\ \$250|tenpins\ ticket\ benefits\ worth\ \$250|tenpins\ ticket\ benefit\ worth\ \$50|tenpins\ ticket\ benefit\ worth\ \$200|tenpins\ ticket\ benefit\ worth\ \$75|tenpins\ ticket\ benefit\ worth\ \$150|tenpins\ ticket\ benefit\ of\ \$500|tenpins\ ticket\ benefits\ of\ \$500|tenpins\ ticket\ benefit\ up\ to\ \$250|tenpins\ ticket\ benefits\ up\ to\ \$250|tenpins\ ticket\ benefit\ allowance|tenpins\ ticket\ benefits\ allowance|tenpins\ ticket\ benefit\ cashback|tenpins\ ticket\ benefit\ rebate|tenpins\ ticket\ benefit\ refund|tenpins\ ticket\ benefit\-programs|tenpins\ ticket\ benefits\-programs|tenpins\ ticket\ benefit\-plans|tenpins\ ticket\ benefit\-packages|tenpins\ ticket\ benefit–program|tenpins\ ticket\ benefit–programs|tenpins\ ticket\ benefit–plan|tenpins\ ticket\ benefit–plans|tenpins\ ticket\ benefit–package|tenpins\ ticket\ benefit–packages|tenpins\ ticket\ benefits–program|tenpins\ ticket\ benefits–programs|tenpins\ ticket\ benefit—program|tenpins\ ticket\ benefit—programs|tenpins\ ticket\ benefit—plan|tenpins\ ticket\ benefit—package|tenpins\ ticket\ benefit\ \(staff\)|tenpins\ ticket\ benefits\ \(staff\)|tenpins\ ticket\ benefit\ \(employees\)|tenpins\ ticket\ benefit\ \(team\)|tenpins\ ticket\ benefit\ \(all\ staff\)|tenpins\ ticket\ benefit\ \(everyone\)|tenpins\ ticket\ benefit\ \(for\ staff\)|no\ tenpins\ ticket\ benefit|no\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ policy|tenpins\ ticket\ benefits\ policy|tenpins\ ticket\ benefit\ policies|tenpins\ ticket\ benefits–plan|tenpins\ ticket\ benefits–plans|tenpins\ ticket\ benefits–package|tenpins\ ticket\ benefits–packages|tenpins\ ticket\ benefits—program|tenpins\ ticket\ benefits—programs|tenpins\ ticket\ benefits—plan|tenpins\ ticket\ benefits—plans|tenpins\ ticket\ benefits—package|tenpins\ ticket\ benefits—packages|tenpins\ ticket\ benefit—plans|tenpins\ ticket\ benefit—packages|tenpins\ ticket\ benefit\-perk|tenpins\ ticket\ benefit\-perks|tenpins\ ticket\ benefits\-perk|tenpins\ ticket\ benefit\-scheme|tenpins\ ticket\ benefit\-schemes|tenpins\ ticket\ benefit\-option|tenpins\ ticket\ benefit\-options|tenpins\ ticket\ benefit\-policy|tenpins\ ticket\ benefit\-policies|tenpins\ ticket\ benefit\-entitlement|tenpins\ ticket\ benefit\-reimbursement|tenpins\ ticket\ benefit\-stipend|tenpins\ ticket\ benefit\-allowance|a\ tenpins\ ticket\ benefit\ plan|a\ tenpins\ ticket\ benefit\ plans|a\ tenpins\ ticket\ benefit\ package|a\ tenpins\ ticket\ benefit\ packages|a\ tenpins\ ticket\ benefits\ plan|a\ tenpins\ ticket\ benefits\ package|a\ tenpins\ ticket\ benefit\ perk|a\ tenpins\ ticket\ benefit\ scheme|a\ tenpins\ ticket\ benefit\ policy|the\ tenpins\ ticket\ benefit\ plan|the\ tenpins\ ticket\ benefit\ package|the\ tenpins\ ticket\ benefits\ plan|the\ tenpins\ ticket\ benefits\ package|the\ tenpins\ ticket\ benefit\ perk|the\ tenpins\ ticket\ benefit\ scheme|tenpins\ ticket\ benefit\ today|tenpins\ ticket\ benefits\ today|tenpins\ ticket\ benefit\ now|tenpins\ ticket\ benefits\ now|tenpins\ ticket\ benefit\ plan\ today|tenpins\ ticket\ benefit\ program\ today|tenpins\ ticket\ benefit\ of\ \$400|tenpins\ ticket\ benefits\ of\ \$400|tenpins\ ticket\ benefit\ worth\ \$400|tenpins\ ticket\ benefits\ worth\ \$400|tenpins\ ticket\ benefit\ up\ to\ \$400|tenpins\ ticket\ benefits\ up\ to\ \$400|tenpins\ ticket\ benefit\ of\ \$600|tenpins\ ticket\ benefits\ of\ \$600|tenpins\ ticket\ benefit\ worth\ \$600|tenpins\ ticket\ benefits\ worth\ \$600|tenpins\ ticket\ benefit\ up\ to\ \$600|tenpins\ ticket\ benefits\ up\ to\ \$600|tenpins\ ticket\ benefit\ of\ \$800|tenpins\ ticket\ benefits\ of\ \$800|tenpins\ ticket\ benefit\ worth\ \$800|tenpins\ ticket\ benefits\ worth\ \$800|tenpins\ ticket\ benefit\ up\ to\ \$800|tenpins\ ticket\ benefits\ up\ to\ \$800|tenpins\ ticket\ benefit\ for\ dads|tenpins\ ticket\ benefits\ for\ dads|tenpins\ ticket\ benefit\ for\ fathers|tenpins\ ticket\ benefits\ for\ fathers|tenpins\ ticket\ benefits\ for\ parents|tenpins\ ticket\ benefit\ for\ crew|tenpins\ ticket\ benefits\ for\ crew|tenpins\ ticket\ benefit\ for\ aides|tenpins\ ticket\ benefits\ for\ aides|tenpins\ ticket\ benefit\ for\ temps|tenpins\ ticket\ benefits\ for\ temps|tenpins\ ticket\ benefit\ for\ helpers|tenpins\ ticket\ benefits\ for\ helpers|tenpins\ ticket\ benefit\ for\ apprentices|tenpins\ ticket\ benefits\ for\ apprentices|tenpins\ ticket\ benefit\ for\ applicants|tenpins\ ticket\ benefits\ for\ applicants|tenpins\ ticket\ benefit\ for\ candidates|tenpins\ ticket\ benefits\ for\ candidates|tenpins\ ticket\ benefit\ for\ executives|tenpins\ ticket\ benefits\ for\ executives|tenpins\ ticket\ benefit\ bonus|tenpins\ ticket\ benefits\ bonus|tenpins\ ticket\ benefit\ grant|tenpins\ ticket\ benefits\ grant|tenpins\ ticket\ benefit\ points|tenpins\ ticket\ benefits\ points|tenpins\ ticket\ benefit\ reward|tenpins\ ticket\ benefits\ reward|tenpins\ ticket\ benefit\ coverage|tenpins\ ticket\ benefits\ coverage|tenpins\ ticket\ benefit\ fund|tenpins\ ticket\ benefits\ fund|tenpins\ ticket\ benefit\ support|tenpins\ ticket\ benefits\ support|additional\ tenpins\ ticket\ benefit|additional\ tenpins\ ticket\ benefits|extra\ tenpins\ ticket\ benefit|extra\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ \$400|tenpins\ ticket\ benefits\ \$400|tenpins\ ticket\ benefit\ \$600|tenpins\ ticket\ benefits\ \$600|tenpins\ ticket\ benefit\ \$800|tenpins\ ticket\ benefits\ \$800|tenpins\ ticket\ benefit\ \$900|tenpins\ ticket\ benefits\ \$900|tenpins\ ticket\ benefit\ of\ \$900|tenpins\ ticket\ benefits\ of\ \$900|tenpins\ ticket\ benefit\ worth\ \$900|tenpins\ ticket\ benefits\ worth\ \$900|tenpins\ ticket\ benefit\ up\ to\ \$900|tenpins\ ticket\ benefits\ up\ to\ \$900|tenpins\ ticket\ benefit\ for\ moms|tenpins\ ticket\ benefits\ for\ moms|tenpins\ ticket\ benefit\ for\ mothers|tenpins\ ticket\ benefits\ for\ mothers|tenpins\ ticket\ benefit\ for\ kids|tenpins\ ticket\ benefits\ for\ kids|tenpins\ ticket\ benefit\ for\ children|tenpins\ ticket\ benefits\ for\ children|tenpins\ ticket\ benefit\ for\ seniors|tenpins\ ticket\ benefits\ for\ seniors|tenpins\ ticket\ benefit\ for\ retirees|tenpins\ ticket\ benefits\ for\ retirees|tenpins\ ticket\ benefit\ for\ veterans|tenpins\ ticket\ benefits\ for\ veterans|tenpins\ ticket\ benefit\ for\ spouses|tenpins\ ticket\ benefits\ for\ spouses|tenpins\ ticket\ benefit\ for\ partners|tenpins\ ticket\ benefits\ for\ partners|tenpins\ ticket\ benefit\ for\ families|tenpins\ ticket\ benefits\ for\ families|tenpins\ ticket\ benefit\ for\ dependents|tenpins\ ticket\ benefits\ for\ dependents|tenpins\ ticket\ benefit\ card|tenpins\ ticket\ benefits\ card|tenpins\ ticket\ benefit\ pass|tenpins\ ticket\ benefits\ pass|tenpins\ ticket\ benefit\ access|tenpins\ ticket\ benefits\ access|tenpins\ ticket\ benefit\ entry|tenpins\ ticket\ benefits\ entry|tenpins\ ticket\ benefit\ \$1000|tenpins\ ticket\ benefits\ \$1000|tenpins\ ticket\ benefit\ worth\ \$1000|tenpins\ ticket\ benefits\ worth\ \$1000|tenpins\ ticket\ benefit\ up\ to\ \$1000|tenpins\ ticket\ benefits\ up\ to\ \$1000|tenpins\ ticket\ benefit\ \$125|tenpins\ ticket\ benefits\ \$125|tenpins\ ticket\ benefit\ \$175|tenpins\ ticket\ benefits\ \$175|tenpins\ ticket\ benefit\ for\ grandparents|tenpins\ ticket\ benefits\ for\ grandparents|tenpins\ ticket\ benefit\ for\ toddlers|tenpins\ ticket\ benefits\ for\ toddlers|tenpins\ ticket\ benefit\ for\ infants|tenpins\ ticket\ benefits\ for\ infants|tenpins\ ticket\ benefit\ for\ babies|tenpins\ ticket\ benefits\ for\ babies|tenpins\ ticket\ benefit\ for\ teens|tenpins\ ticket\ benefits\ for\ teens|tenpins\ ticket\ benefit\ for\ teenagers|tenpins\ ticket\ benefits\ for\ teenagers|tenpins\ ticket\ benefit\ for\ adults|tenpins\ ticket\ benefits\ for\ adults|tenpins\ ticket\ benefit\ for\ women|tenpins\ ticket\ benefits\ for\ women|tenpins\ ticket\ benefit\ for\ men|tenpins\ ticket\ benefits\ for\ men|tenpins\ ticket\ benefit\ for\ girls|tenpins\ ticket\ benefits\ for\ girls|tenpins\ ticket\ benefit\ for\ boys|tenpins\ ticket\ benefits\ for\ boys|tenpins\ ticket\ benefit\ ticket|tenpins\ ticket\ benefits\ ticket|tenpins\ ticket\ benefits\ voucher|tenpins\ ticket\ benefit\ membership|tenpins\ ticket\ benefits\ membership|tenpins\ ticket\ benefit\ subscription|tenpins\ ticket\ benefits\ subscription|tenpins\ ticket\ benefit\ \$1500|tenpins\ ticket\ benefits\ \$1500|tenpins\ ticket\ benefit\ worth\ \$1500|tenpins\ ticket\ benefits\ worth\ \$1500|tenpins\ ticket\ benefit\ up\ to\ \$1500|tenpins\ ticket\ benefits\ up\ to\ \$1500|tenpins\ ticket\ benefit\ \$225|tenpins\ ticket\ benefits\ \$225|tenpins\ ticket\ benefit\ \$275|tenpins\ ticket\ benefits\ \$275|tenpins\ ticket\ benefit\ is\ included|tenpins\ ticket\ benefits\ are\ included|tenpins\ ticket\ benefit\ is\ provided|tenpins\ ticket\ benefits\ are\ provided|tenpins\ ticket\ benefit\ \-\ included|tenpins\ ticket\ benefits\ \-\ included|tenpins\ ticket\ benefit\ \-\ provided|tenpins\ ticket\ benefits\ \-\ provided|a\ monthly\ tenpins\ ticket\ benefit|a\ monthly\ tenpins\ ticket\ benefits|the\ monthly\ tenpins\ ticket\ benefit|tenpins\ ticket\ benefit\ per\ month|tenpins\ ticket\ benefits\ per\ month|tenpins\ ticket\ benefit\ per\ year|tenpins\ ticket\ benefits\ per\ year|tenpins\ ticket\ benefit\ \(worth\ \$100\)|tenpins\ ticket\ benefits\ \(worth\ \$100\)|tenpins\ ticket\ benefit\ \&\ more|tenpins\ ticket\ benefits\ \&\ more|tenpins\ ticket\ benefit\ from\ day\ one|tenpins\ ticket\ benefits\ from\ day\ one|tenpins\ ticket\ benefit\ for\ every\ employee|tenpins\ ticket\ benefits\ for\ every\ employee|tenpins\ ticket\ benefit\ for\ each\ employee|tenpins\ ticket\ benefits\ for\ each\ employee|tenpins\ ticket\ benefit\ for\ every\ worker|tenpins\ ticket\ benefits\ for\ every\ worker|tenpins\ ticket\ benefit\ for\ each\ worker|tenpins\ ticket\ benefits\ for\ each\ worker|tenpins\ ticket\ benefit\ for\ employee|tenpins\ ticket\ benefits\ for\ employee|tenpins\ ticket\ benefit\ for\ worker|tenpins\ ticket\ benefits\ for\ worker|tenpins\ ticket\ benefit\ for\ all\ the\ staff|tenpins\ ticket\ benefits\ for\ all\ the\ staff|tenpins\ ticket\ benefit\ for\ all\ the\ employees|tenpins\ ticket\ benefits\ for\ all\ the\ employees|tenpins\ ticket\ benefit\ perks|tenpins\ ticket\ benefits\ perks|tenpins\ ticket\ benefit\ weekly|tenpins\ ticket\ benefits\ weekly|tenpins\ ticket\ benefit\ \$700|tenpins\ ticket\ benefits\ \$700|tenpins\ ticket\ benefit\ \$500|tenpins\ ticket\ benefits\ \$500|tenpins\ ticket\ benefit\ worth\ \$950|tenpins\ ticket\ benefits\ worth\ \$950|tenpins\ ticket\ benefit\ worth\ \$700|tenpins\ ticket\ benefits\ worth\ \$700|tenpins\ ticket\ benefit\ up\ to\ \$700|tenpins\ ticket\ benefits\ up\ to\ \$700|tenpins\ ticket\ benefit\ for\ sons|tenpins\ ticket\ benefits\ for\ sons|tenpins\ ticket\ benefit\ for\ daughters|tenpins\ ticket\ benefits\ for\ daughters|tenpins\ ticket\ benefit\ for\ siblings|tenpins\ ticket\ benefits\ for\ siblings|tenpins\ ticket\ benefit\ for\ brothers|tenpins\ ticket\ benefits\ for\ brothers|tenpins\ ticket\ benefit\ for\ sisters|tenpins\ ticket\ benefits\ for\ sisters|tenpins\ ticket\ benefit\ for\ husbands|tenpins\ ticket\ benefits\ for\ husbands|tenpins\ ticket\ benefit\ for\ wives|tenpins\ ticket\ benefits\ for\ wives|tenpins\ ticket\ benefit\ for\ grandchildren|tenpins\ ticket\ benefits\ for\ grandchildren|tenpins\ ticket\ benefit\ for\ nieces|tenpins\ ticket\ benefits\ for\ nieces|tenpins\ ticket\ benefit\ for\ nephews|tenpins\ ticket\ benefits\ for\ nephews|tenpins\ ticket\ benefit\ for\ uncles|tenpins\ ticket\ benefits\ for\ uncles|tenpins\ ticket\ benefit\ for\ aunts|tenpins\ ticket\ benefits\ for\ aunts|tenpins\ ticket\ benefit\ for\ cousins|tenpins\ ticket\ benefits\ for\ cousins|tenpins\ ticket\ benefit\ wallet|tenpins\ ticket\ benefits\ wallet|tenpins\ ticket\ benefit\ gift|tenpins\ ticket\ benefits\ gift|tenpins\ ticket\ benefit\ coupon|tenpins\ ticket\ benefits\ coupon|tenpins\ ticket\ benefit\ deal|tenpins\ ticket\ benefits\ deal|tenpins\ ticket\ benefit\ credit\ card|tenpins\ ticket\ benefits\ credit\ card|tenpins\ ticket\ benefit\ gift\ card|tenpins\ ticket\ benefits\ gift\ card|tenpins\ ticket\ benefit\ \$2000|tenpins\ ticket\ benefits\ \$2000|tenpins\ ticket\ benefit\ worth\ \$2000|tenpins\ ticket\ benefits\ worth\ \$2000|tenpins\ ticket\ benefit\ up\ to\ \$2000|tenpins\ ticket\ benefits\ up\ to\ \$2000|tenpins\ ticket\ benefit\ \$325|tenpins\ ticket\ benefits\ \$325|tenpins\ ticket\ benefit\ \$375|tenpins\ ticket\ benefits\ \$375|tenpins\ ticket\ benefit…|tenpins\ ticket\ benefits…|tenpins\ ticket\ benefit\ …|tenpins\ ticket\ benefits\ …|tenpins\ ticket\ benefit\-|tenpins\ ticket\ benefits\-|tenpins\ ticket\ benefit\ \-|tenpins\ ticket\ benefits\ \-|tenpins\ ticket\ benefit–|tenpins\ ticket\ benefits–|tenpins\ ticket\ benefit—|tenpins\ ticket\ benefits—|tenpins\ ticket\ benefit\ wallet\ for\ employees|tenpins\ ticket\ benefits\ wallet\ for\ employees|tenpins\ ticket\ benefit\ wallet\ for\ staff|tenpins\ ticket\ benefits\ wallet\ for\ staff|tenpins\ ticket\ benefit\ for\ in\-laws|tenpins\ ticket\ benefits\ for\ in\-laws|tenpins\ ticket\ benefit\ for\ stepchildren|tenpins\ ticket\ benefits\ for\ stepchildren|tenpins\ ticket\ benefit\ for\ stepkids|tenpins\ ticket\ benefits\ for\ stepkids|tenpins\ ticket\ benefit\ for\ foster\ children|tenpins\ ticket\ benefits\ for\ foster\ children|tenpins\ ticket\ benefit\ for\ adopted\ children|tenpins\ ticket\ benefits\ for\ adopted\ children|tenpins\ ticket\ benefit\ for\ godchildren|tenpins\ ticket\ benefits\ for\ godchildren|tenpins\ ticket\ benefit\ for\ grandsons|tenpins\ ticket\ benefits\ for\ grandsons|tenpins\ ticket\ benefit\ for\ granddaughters|tenpins\ ticket\ benefits\ for\ granddaughters|tenpins\ ticket\ benefit\ for\ great\-grandchildren|tenpins\ ticket\ benefits\ for\ great\-grandchildren|tenpins\ ticket\ benefit\ for\ parents\-in\-law|tenpins\ ticket\ benefits\ for\ parents\-in\-law|tenpins\ ticket\ benefit\ for\ mothers\-in\-law|tenpins\ ticket\ benefits\ for\ mothers\-in\-law|tenpins\ ticket\ benefit\ for\ fathers\-in\-law|tenpins\ ticket\ benefits\ for\ fathers\-in\-law|tenpins\ ticket\ benefit\ for\ sisters\-in\-law|tenpins\ ticket\ benefits\ for\ sisters\-in\-law|tenpins\ ticket\ benefit\ for\ brothers\-in\-law|tenpins\ ticket\ benefits\ for\ brothers\-in\-law|tenpins\ ticket\ benefit\ check|tenpins\ ticket\ benefits\ check|tenpins\ ticket\ benefit\ payout|tenpins\ ticket\ benefits\ payout|tenpins\ ticket\ benefit\ app|tenpins\ ticket\ benefits\ app|tenpins\ ticket\ benefit\ portal|tenpins\ ticket\ benefits\ portal|tenpins\ ticket\ benefit\ account|tenpins\ ticket\ benefits\ account|tenpins\ ticket\ benefit\ balance|tenpins\ ticket\ benefits\ balance|tenpins\ ticket\ benefit\ \$2500|tenpins\ ticket\ benefits\ \$2500|tenpins\ ticket\ benefit\ worth\ \$2500|tenpins\ ticket\ benefits\ worth\ \$2500|tenpins\ ticket\ benefit\ up\ to\ \$2500|tenpins\ ticket\ benefits\ up\ to\ \$2500|tenpins\ ticket\ benefit\ \$100|tenpins\ ticket\ benefits\ \$100|tenpins\ ticket\ benefit\ \$425|tenpins\ ticket\ benefits\ \$425|tenpins\ ticket\ benefit\ \$475|tenpins\ ticket\ benefits\ \$475|tenpins\ ticket\ benefit\ each\ month|tenpins\ ticket\ benefits\ each\ month|tenpins\ ticket\ benefit\ every\ month|tenpins\ ticket\ benefits\ every\ month|tenpins\ ticket\ benefit\ each\ year|tenpins\ ticket\ benefits\ each\ year|tenpins\ ticket\ benefit\ every\ year|tenpins\ ticket\ benefits\ every\ year|tenpins\ ticket\ benefit\ each\ week|tenpins\ ticket\ benefits\ each\ week|tenpins\ ticket\ benefit\ every\ week|tenpins\ ticket\ benefits\ every\ week|tenpins\ ticket\ benefit\ each\ day|tenpins\ ticket\ benefits\ each\ day|tenpins\ ticket\ benefit\ every\ day|tenpins\ ticket\ benefits\ every\ day|tenpins\ ticket\ benefit\ per\ week|tenpins\ ticket\ benefits\ per\ week|tenpins\ ticket\ benefit\ per\ day|tenpins\ ticket\ benefits\ per\ day|tenpins\ ticket\ benefit;|tenpins\ ticket\ benefits;|tenpins\ ticket\ benefit,|tenpins\ ticket\ benefits,|tenpins\ ticket\ benefit\ check\ for\ employees|tenpins\ ticket\ benefits\ check\ for\ employees|tenpins\ ticket\ benefit\ account\ for\ staff|tenpins\ ticket\ benefits\ account\ for\ staff|free\ tenpins\ ticket\ benefits\ for\ all\ staff|free\ tenpins\ ticket\ benefit\ for\ all\ employees|free\ tenpins\ ticket\ benefits\ for\ all\ employees|free\ tenpins\ ticket\ benefits\ for\ team|free\ tenpins\ ticket\ benefit\ for\ volunteers|free\ tenpins\ ticket\ benefits\ for\ volunteers|free\ tenpins\ ticket\ benefit\ for\ workers|free\ tenpins\ ticket\ benefits\ for\ workers|free\ tenpins\ ticket\ benefit\ for\ everyone|free\ tenpins\ ticket\ benefits\ for\ everyone|free\ tenpins\ ticket\ benefit\ for\ team\ members|free\ tenpins\ ticket\ benefits\ for\ team\ members|free\ tenpins\ ticket\ benefit\ for\ colleagues|free\ tenpins\ ticket\ benefits\ for\ colleagues|includes\ tenpins\ ticket\ benefit\ for\ staff|includes\ tenpins\ ticket\ benefits\ for\ staff|includes\ tenpins\ ticket\ benefit\ for\ employees|includes\ tenpins\ ticket\ benefits\ for\ employees|includes\ tenpins\ ticket\ benefit\ for\ all\ staff|includes\ tenpins\ ticket\ benefits\ for\ all\ staff|includes\ tenpins\ ticket\ benefit\ for\ all\ employees|includes\ tenpins\ ticket\ benefits\ for\ all\ employees|includes\ tenpins\ ticket\ benefit\ for\ team|includes\ tenpins\ ticket\ benefits\ for\ team|includes\ tenpins\ ticket\ benefit\ for\ volunteers|includes\ tenpins\ ticket\ benefits\ for\ volunteers|includes\ tenpins\ ticket\ benefit\ for\ workers|includes\ tenpins\ ticket\ benefits\ for\ workers|includes\ tenpins\ ticket\ benefit\ for\ everyone|includes\ tenpins\ ticket\ benefits\ for\ everyone|includes\ tenpins\ ticket\ benefit\ for\ team\ members|includes\ tenpins\ ticket\ benefits\ for\ team\ members|includes\ tenpins\ ticket\ benefit\ for\ colleagues|includes\ tenpins\ ticket\ benefits\ for\ colleagues|with\ tenpins\ ticket\ benefit\ for\ staff|with\ tenpins\ ticket\ benefits\ for\ staff|with\ tenpins\ ticket\ benefit\ for\ employees|with\ tenpins\ ticket\ benefits\ for\ employees|with\ tenpins\ ticket\ benefit\ for\ all\ staff|with\ tenpins\ ticket\ benefits\ for\ all\ staff|with\ tenpins\ ticket\ benefit\ for\ all\ employees|with\ tenpins\ ticket\ benefits\ for\ all\ employees|with\ tenpins\ ticket\ benefit\ for\ team|with\ tenpins\ ticket\ benefits\ for\ team|with\ tenpins\ ticket\ benefit\ for\ volunteers|with\ tenpins\ ticket\ benefits\ for\ volunteers|with\ tenpins\ ticket\ benefit\ for\ workers|with\ tenpins\ ticket\ benefits\ for\ workers|with\ tenpins\ ticket\ benefit\ for\ everyone|with\ tenpins\ ticket\ benefits\ for\ everyone|with\ tenpins\ ticket\ benefit\ for\ team\ members|with\ tenpins\ ticket\ benefits\ for\ team\ members|with\ tenpins\ ticket\ benefit\ for\ colleagues|with\ tenpins\ ticket\ benefits\ for\ colleagues|our\ tenpins\ ticket\ benefits\ for\ employees|our\ tenpins\ ticket\ benefit\ for\ all\ staff|our\ tenpins\ ticket\ benefits\ for\ all\ staff|our\ tenpins\ ticket\ benefit\ for\ all\ employees|our\ tenpins\ ticket\ benefits\ for\ all\ employees|our\ tenpins\ ticket\ benefits\ for\ team|our\ tenpins\ ticket\ benefit\ for\ volunteers|our\ tenpins\ ticket\ benefits\ for\ volunteers|our\ tenpins\ ticket\ benefit\ for\ workers|our\ tenpins\ ticket\ benefits\ for\ workers|our\ tenpins\ ticket\ benefit\ for\ everyone|our\ tenpins\ ticket\ benefits\ for\ everyone|our\ tenpins\ ticket\ benefit\ for\ team\ members|our\ tenpins\ ticket\ benefits\ for\ team\ members|our\ tenpins\ ticket\ benefit\ for\ colleagues|our\ tenpins\ ticket\ benefits\ for\ colleagues|your\ tenpins\ ticket\ benefits\ for\ staff|your\ tenpins\ ticket\ benefit\ for\ employees|your\ tenpins\ ticket\ benefits\ for\ employees|your\ tenpins\ ticket\ benefit\ for\ all\ staff|your\ tenpins\ ticket\ benefits\ for\ all\ staff|your\ tenpins\ ticket\ benefit\ for\ all\ employees|your\ tenpins\ ticket\ benefits\ for\ all\ employees|your\ tenpins\ ticket\ benefit\ for\ team|your\ tenpins\ ticket\ benefits\ for\ team|your\ tenpins\ ticket\ benefit\ for\ volunteers|your\ tenpins\ ticket\ benefits\ for\ volunteers|your\ tenpins\ ticket\ benefit\ for\ workers|your\ tenpins\ ticket\ benefits\ for\ workers|your\ tenpins\ ticket\ benefit\ for\ everyone|your\ tenpins\ ticket\ benefits\ for\ everyone|your\ tenpins\ ticket\ benefit\ for\ team\ members|your\ tenpins\ ticket\ benefits\ for\ team\ members|your\ tenpins\ ticket\ benefit\ for\ colleagues|your\ tenpins\ ticket\ benefits\ for\ colleagues|tenpins\ ticket\ benefit\ for\ widows|tenpins\ ticket\ benefits\ for\ widows|tenpins\ ticket\ benefit\ for\ widowers|tenpins\ ticket\ benefits\ for\ widowers|tenpins\ ticket\ benefit\ for\ orphans|tenpins\ ticket\ benefits\ for\ orphans|tenpins\ ticket\ benefit\ for\ foster\ parents|tenpins\ ticket\ benefits\ for\ foster\ parents|tenpins\ ticket\ benefit\ for\ single\ parents|tenpins\ ticket\ benefits\ for\ single\ parents|tenpins\ ticket\ benefit\ for\ new\ parents|tenpins\ ticket\ benefits\ for\ new\ parents|tenpins\ ticket\ benefit\ for\ expecting\ mothers|tenpins\ ticket\ benefits\ for\ expecting\ mothers|tenpins\ ticket\ benefit\ for\ pregnant\ women|tenpins\ ticket\ benefits\ for\ pregnant\ women|tenpins\ ticket\ benefit\ helpline|tenpins\ ticket\ benefits\ helpline|tenpins\ ticket\ benefit\ hotline|tenpins\ ticket\ benefits\ hotline|tenpins\ ticket\ benefit\ center|tenpins\ ticket\ benefits\ center|tenpins\ ticket\ benefit\ centre|tenpins\ ticket\ benefits\ centre|tenpins\ ticket\ benefit\ office|tenpins\ ticket\ benefits\ office|tenpins\ ticket\ benefit\ desk|tenpins\ ticket\ benefits\ desk|tenpins\ ticket\ benefit\ line|tenpins\ ticket\ benefits\ line|tenpins\ ticket\ benefit\ \$3000|tenpins\ ticket\ benefits\ \$3000|tenpins\ ticket\ benefit\ worth\ \$3000|tenpins\ ticket\ benefits\ worth\ \$3000|tenpins\ ticket\ benefit\ up\ to\ \$3000|tenpins\ ticket\ benefits\ up\ to\ \$3000|tenpins\ ticket\ benefit\ \$525|tenpins\ ticket\ benefits\ \$525|tenpins\ ticket\ benefit\ \$575|tenpins\ ticket\ benefits\ \$575|tenpins\ ticket\ benefit\ twice\ a\ month|tenpins\ ticket\ benefits\ twice\ a\ month|tenpins\ ticket\ benefit\ twice\ a\ year|tenpins\ ticket\ benefits\ twice\ a\ year|tenpins\ ticket\ benefit\ once\ a\ month|tenpins\ ticket\ benefits\ once\ a\ month|tenpins\ ticket\ benefit\ once\ a\ year|tenpins\ ticket\ benefits\ once\ a\ year|tenpins\ ticket\ benefit\.\.|tenpins\ ticket\ benefits\.\.|free\ tenpins\-ticket\ benefit|free\ tenpins\-ticket\ benefits|includes\ tenpins\-ticket\ benefit|includes\ tenpins\-ticket\ benefits|with\ tenpins\-ticket\ benefit|with\ tenpins\-ticket\ benefits|our\ tenpins\-ticket\ benefit|our\ tenpins\-ticket\ benefits|your\ tenpins\-ticket\ benefit|your\ tenpins\-ticket\ benefits|a\ tenpins\-ticket\ benefits|the\ tenpins\-ticket\ benefit|monthly\ tenpins\-ticket\ benefit|monthly\ tenpins\-ticket\ benefits|annual\ tenpins\-ticket\ benefit|annual\ tenpins\-ticket\ benefits|generous\ tenpins\-ticket\ benefit|generous\ tenpins\-ticket\ benefits|paid\ tenpins\-ticket\ benefit|paid\ tenpins\-ticket\ benefits|tenpins\-ticket\ benefits\ for\ employees|tenpins\-ticket\ benefits\ for\ all\ staff|tenpins\-ticket\ benefits\ for\ all\ employees|tenpins\-ticket\ benefits\ for\ team|tenpins\-ticket\ benefit\ for\ volunteers|tenpins\-ticket\ benefits\ for\ volunteers|tenpins\-ticket\ benefit\ for\ workers|tenpins\-ticket\ benefits\ for\ workers|tenpins\-ticket\ benefit\ for\ everyone|tenpins\-ticket\ benefits\ for\ everyone|tenpins\-ticket\ benefit\ for\ team\ members|tenpins\-ticket\ benefits\ for\ team\ members|tenpins\-ticket\ benefit\ for\ colleagues|tenpins\-ticket\ benefits\ for\ colleagues|tenpins\-ticket\ benefit\ for\ contractors|tenpins\-ticket\ benefits\ for\ contractors|tenpins\-ticket\ benefit\ for\ interns|tenpins\-ticket\ benefits\ for\ interns|tenpins\-ticket\ benefit\ package|tenpins\-ticket\ benefits\ package|tenpins\-ticket\ benefit\ scheme|tenpins\-ticket\ benefits\ scheme|tenpins\-ticket\ benefit\ policy|tenpins\-ticket\ benefits\ policy|tenpins\-ticket\ benefit\ perk|tenpins\-ticket\ benefits\ perk|tenpins\-ticket\ benefit\ options|tenpins\-ticket\ benefits\ options|tenpins\ ticket\ benefit\ \$3500|tenpins\ ticket\ benefits\ \$3500|tenpins\ ticket\ benefit\ worth\ \$3500|tenpins\ ticket\ benefits\ worth\ \$3500|tenpins\ ticket\ benefit\ up\ to\ \$3500|tenpins\ ticket\ benefits\ up\ to\ \$3500|tenpins\ ticket\ benefit\ \$625|tenpins\ ticket\ benefits\ \$625|tenpins\ ticket\ benefit\ \$675|tenpins\ ticket\ benefits\ \$675|tenpins\ ticket\ benefit\ for\ stepparents|tenpins\ ticket\ benefits\ for\ stepparents|tenpins\ ticket\ benefit\ for\ stepmothers|tenpins\ ticket\ benefits\ for\ stepmothers|tenpins\ ticket\ benefit\ for\ stepfathers|tenpins\ ticket\ benefits\ for\ stepfathers|tenpins\ ticket\ benefit\ for\ godparents|tenpins\ ticket\ benefits\ for\ godparents|tenpins\ ticket\ benefit\ for\ godmothers|tenpins\ ticket\ benefits\ for\ godmothers|tenpins\ ticket\ benefit\ for\ godfathers|tenpins\ ticket\ benefits\ for\ godfathers|tenpins\ ticket\ benefit\ for\ boyfriends|tenpins\ ticket\ benefits\ for\ boyfriends|tenpins\ ticket\ benefit\ for\ girlfriends|tenpins\ ticket\ benefits\ for\ girlfriends|tenpins\ ticket\ benefit\ marketplace|tenpins\ ticket\ benefits\ marketplace|tenpins\ ticket\ benefit\ store|tenpins\ ticket\ benefits\ store|tenpins\ ticket\ benefit\ shop|tenpins\ ticket\ benefits\ shop|tenpins\ ticket\ benefit\ catalog|tenpins\ ticket\ benefits\ catalog|tenpins\ ticket\ benefit\ catalogue|tenpins\ ticket\ benefits\ catalogue|tenpins\ ticket\ benefit\ directory|tenpins\ ticket\ benefits\ directory|tenpins\ ticket\ benefit\ guide|tenpins\ ticket\ benefits\ guide|tenpins\ ticket\ benefit\ handbook|tenpins\ ticket\ benefits\ handbook|tenpins\ ticket\ benefit\ every\ other\ month|tenpins\ ticket\ benefits\ every\ other\ month|tenpins\ ticket\ benefit\ every\ other\ year|tenpins\ ticket\ benefits\ every\ other\ year|tenpins\ ticket\ benefit\ every\ other\ week|tenpins\ ticket\ benefits\ every\ other\ week|tenpins\ ticket\ benefit\ twice\ weekly|tenpins\ ticket\ benefits\ twice\ weekly|tenpins\ ticket\ benefit\ twice\ monthly|tenpins\ ticket\ benefits\ twice\ monthly|tenpins\ ticket\ benefit\ twice\ yearly|tenpins\ ticket\ benefits\ twice\ yearly|tenpins\ ticket\ benefit\ once\ weekly|tenpins\ ticket\ benefits\ once\ weekly|tenpins\ ticket\ benefits\.\.\.|"tenpins\ ticket\ benefit"|"tenpins\ ticket\ benefits"|'tenpins\ ticket\ benefit'|'tenpins\ ticket\ benefits'|“tenpins\ ticket\ benefit”|“tenpins\ ticket\ benefits”|‘tenpins\ ticket\ benefit’|‘tenpins\ ticket\ benefits’|\[tenpins\ ticket\ benefit\]|\[tenpins\ ticket\ benefits\]|\{tenpins\ ticket\ benefit\}|\{tenpins\ ticket\ benefits\}|«tenpins\ ticket\ benefit»|«tenpins\ ticket\ benefits»|\(tenpins\ ticket\ benefit|\(tenpins\ ticket\ benefits|\[tenpins\ ticket\ benefit|\[tenpins\ ticket\ benefits|tenpins​\ ticket\ benefit|tenpins​\ ticket\ benefits|tenpins\ ticket\ bene​fit|tenpins\ ticket\ bene​fits|tenpins‌\ ticket\ benefit|tenpins‌\ ticket\ benefits|tenpins\ ticket\ bene‌fit|tenpins\ ticket\ bene‌fits|tenpins‍\ ticket\ benefit|tenpins‍\ ticket\ benefits|tenpins\ ticket\ bene‍fit|tenpins\ ticket\ bene‍fits|tenpins­\ ticket\ benefit|tenpins­\ ticket\ benefits|tenpins\ ticket\ bene­fit|tenpins\ ticket\ bene­fits|tenpins⁠\ ticket\ benefit|tenpins⁠\ ticket\ benefits|tenpins\ ticket\ bene⁠fit|tenpins\ ticket\ bene⁠fits|tenpins﻿\ ticket\ benefit|tenpins﻿\ ticket\ benefits|tenpins\ ticket\ bene﻿fit|tenpins\ ticket\ bene﻿fits|tenpins\ ticket\ benefit\ \&\ perks|tenpins\ ticket\ benefits\ \&\ perks|tenpins\ ticket\ benefit\ \+\ perks|tenpins\ ticket\ benefits\ \+\ perks|tenpins\ ticket\ benefit\ \&\ benefits|tenpins\ ticket\ benefits\ \&\ benefits|tenpins\ ticket\ benefit\ \+\ benefits|tenpins\ ticket\ benefits\ \+\ benefits|tenpins\ ticket\ benefit\ \&\ extras|tenpins\ ticket\ benefits\ \&\ extras|tenpins\ ticket\ benefit\ \+\ extras|tenpins\ ticket\ benefits\ \+\ extras|plus\ tenpins\ ticket\ benefit|plus\ tenpins\ ticket\ benefits|plus\ tenpins\ ticket\ benefit\ program|plus\ tenpins\ ticket\ benefits\ program|also\ tenpins\ ticket\ benefit|also\ tenpins\ ticket\ benefits|also\ tenpins\ ticket\ benefit\ program|also\ tenpins\ ticket\ benefits\ program|our\ tenpins\ ticket\ benefit\ scheme|our\ tenpins\ ticket\ benefits\ scheme|our\ tenpins\ ticket\ benefit\ perk|our\ tenpins\ ticket\ benefits\ perk|your\ tenpins\ ticket\ benefits\ program|your\ tenpins\ ticket\ benefits\ plan|your\ tenpins\ ticket\ benefit\ package|your\ tenpins\ ticket\ benefits\ package|your\ tenpins\ ticket\ benefit\ scheme|your\ tenpins\ ticket\ benefits\ scheme|your\ tenpins\ ticket\ benefit\ perk|your\ tenpins\ ticket\ benefits\ perk|the\ tenpins\ ticket\ benefits\ program|the\ tenpins\ ticket\ benefits\ scheme|the\ tenpins\ ticket\ benefits\ perk|a\ tenpins\ ticket\ benefits\ scheme|a\ tenpins\ ticket\ benefits\ perk|free\ tenpins\ ticket\ benefit\ package|free\ tenpins\ ticket\ benefits\ package|free\ tenpins\ ticket\ benefit\ scheme|free\ tenpins\ ticket\ benefits\ scheme|free\ tenpins\ ticket\ benefit\ perk|free\ tenpins\ ticket\ benefits\ perk|staff\ tenpins\ ticket\ benefits\ program|staff\ tenpins\ ticket\ benefit\ plan|staff\ tenpins\ ticket\ benefits\ plan|staff\ tenpins\ ticket\ benefit\ package|staff\ tenpins\ ticket\ benefits\ package|staff\ tenpins\ ticket\ benefit\ scheme|staff\ tenpins\ ticket\ benefits\ scheme|staff\ tenpins\ ticket\ benefit\ perk|staff\ tenpins\ ticket\ benefits\ perk|employee\ tenpins\ ticket\ benefits\ plan|employee\ tenpins\ ticket\ benefit\ package|employee\ tenpins\ ticket\ benefits\ package|employee\ tenpins\ ticket\ benefit\ scheme|employee\ tenpins\ ticket\ benefits\ scheme|employee\ tenpins\ ticket\ benefit\ perk|employee\ tenpins\ ticket\ benefits\ perk|monthly\ tenpins\ ticket\ benefit\ scheme|monthly\ tenpins\ ticket\ benefits\ scheme|monthly\ tenpins\ ticket\ benefit\ perk|monthly\ tenpins\ ticket\ benefits\ perk|annual\ tenpins\ ticket\ benefits\ program|annual\ tenpins\ ticket\ benefits\ plan|annual\ tenpins\ ticket\ benefits\ package|annual\ tenpins\ ticket\ benefit\ scheme|annual\ tenpins\ ticket\ benefits\ scheme|annual\ tenpins\ ticket\ benefit\ perk|annual\ tenpins\ ticket\ benefits\ perk|generous\ tenpins\ ticket\ benefits\ plan|generous\ tenpins\ ticket\ benefits\ package|generous\ tenpins\ ticket\ benefit\ scheme|generous\ tenpins\ ticket\ benefits\ scheme|generous\ tenpins\ ticket\ benefit\ perk|generous\ tenpins\ ticket\ benefits\ perk|paid\ tenpins\ ticket\ benefit\ program|paid\ tenpins\ ticket\ benefits\ program|paid\ tenpins\ ticket\ benefit\ plan|paid\ tenpins\ ticket\ benefits\ plan|paid\ tenpins\ ticket\ benefit\ package|paid\ tenpins\ ticket\ benefits\ package|paid\ tenpins\ ticket\ benefit\ scheme|paid\ tenpins\ ticket\ benefits\ scheme|paid\ tenpins\ ticket\ benefit\ perk|paid\ tenpins\ ticket\ benefits\ perk|includes\ tenpins\ ticket\ benefits\ program|includes\ tenpins\ ticket\ benefit\ plan|includes\ tenpins\ ticket\ benefits\ plan|includes\ tenpins\ ticket\ benefit\ package|includes\ tenpins\ ticket\ benefits\ package|includes\ tenpins\ ticket\ benefit\ scheme|includes\ tenpins\ ticket\ benefits\ scheme|includes\ tenpins\ ticket\ benefit\ perk|includes\ tenpins\ ticket\ benefits\ perk|with\ tenpins\ ticket\ benefit\ program|with\ tenpins\ ticket\ benefits\ program|with\ tenpins\ ticket\ benefit\ plan|with\ tenpins\ ticket\ benefits\ plan|with\ tenpins\ ticket\ benefit\ package|with\ tenpins\ ticket\ benefits\ package|with\ tenpins\ ticket\ benefit\ scheme|with\ tenpins\ ticket\ benefits\ scheme|with\ tenpins\ ticket\ benefit\ perk|with\ tenpins\ ticket\ benefits\ perk|tenpins\ ticket\ benefit\ for\ fiances|tenpins\ ticket\ benefits\ for\ fiances|tenpins\ ticket\ benefit\ for\ fiancees|tenpins\ ticket\ benefits\ for\ fiancees|tenpins\ ticket\ benefit\ for\ roommates|tenpins\ ticket\ benefits\ for\ roommates|tenpins\ ticket\ benefit\ for\ housemates|tenpins\ ticket\ benefits\ for\ housemates|tenpins\ ticket\ benefit\ for\ neighbors|tenpins\ ticket\ benefits\ for\ neighbors|tenpins\ ticket\ benefit\ for\ neighbours|tenpins\ ticket\ benefits\ for\ neighbours|tenpins\ ticket\ benefit\ for\ guests|tenpins\ ticket\ benefits\ for\ guests|tenpins\ ticket\ benefit\ for\ visitors|tenpins\ ticket\ benefits\ for\ visitors|tenpins\ ticket\ benefit\ lounge|tenpins\ ticket\ benefits\ lounge|tenpins\ ticket\ benefit\ room|tenpins\ ticket\ benefits\ room|tenpins\ ticket\ benefit\ space|tenpins\ ticket\ benefits\ space|tenpins\ ticket\ benefit\ area|tenpins\ ticket\ benefits\ area|tenpins\ ticket\ benefit\ zone|tenpins\ ticket\ benefits\ zone|tenpins\ ticket\ benefit\ corner|tenpins\ ticket\ benefits\ corner|tenpins\ ticket\ benefit\ hub|tenpins\ ticket\ benefits\ hub|tenpins\ ticket\ benefit\ club|tenpins\ ticket\ benefits\ club|tenpins\ ticket\ benefit\ \$4000|tenpins\ ticket\ benefits\ \$4000|tenpins\ ticket\ benefit\ worth\ \$4000|tenpins\ ticket\ benefits\ worth\ \$4000|tenpins\ ticket\ benefit\ up\ to\ \$4000|tenpins\ ticket\ benefits\ up\ to\ \$4000|tenpins\ ticket\ benefit\ \$725|tenpins\ ticket\ benefits\ \$725|tenpins\ ticket\ benefit\ \$775|tenpins\ ticket\ benefits\ \$775|tenpins\ ticket\ benefit\ every\ fortnight|tenpins\ ticket\ benefits\ every\ fortnight|tenpins\ ticket\ benefit\ fortnightly|tenpins\ ticket\ benefits\ fortnightly|tenpins\ ticket\ benefit\ biweekly|tenpins\ ticket\ benefits\ biweekly|tenpins\ ticket\ benefit\ every\ two\ weeks|tenpins\ ticket\ benefits\ every\ two\ weeks|tenpins\ ticket\ benefit\ every\ two\ months|tenpins\ ticket\ benefits\ every\ two\ months|tenpins\ ticket\ benefit\~|tenpins\ ticket\ benefits\~|tenpins\ ticket\ benefit\*|tenpins\ ticket\ benefits\*|tenpins\ ticket\ benefit\ for\ landlords|tenpins\ ticket\ benefits\ for\ landlords|tenpins\ ticket\ benefit\ for\ landladies|tenpins\ ticket\ benefits\ for\ landladies|tenpins\ ticket\ benefit\ for\ tenants|tenpins\ ticket\ benefits\ for\ tenants|tenpins\ ticket\ benefit\ for\ renters|tenpins\ ticket\ benefits\ for\ renters|tenpins\ ticket\ benefit\ for\ homeowners|tenpins\ ticket\ benefits\ for\ homeowners|tenpins\ ticket\ benefit\ for\ residents|tenpins\ ticket\ benefits\ for\ residents|tenpins\ ticket\ benefit\ for\ occupants|tenpins\ ticket\ benefits\ for\ occupants|tenpins\ ticket\ benefit\ for\ dwellers|tenpins\ ticket\ benefits\ for\ dwellers|tenpins\ ticket\ benefit\ for\ lodgers|tenpins\ ticket\ benefits\ for\ lodgers|tenpins\ ticket\ benefit\ for\ boarders|tenpins\ ticket\ benefits\ for\ boarders|tenpins\ ticket\ benefit\ arena|tenpins\ ticket\ benefits\ arena|tenpins\ ticket\ benefit\ stadium|tenpins\ ticket\ benefits\ stadium|tenpins\ ticket\ benefit\ venue|tenpins\ ticket\ benefits\ venue|tenpins\ ticket\ benefit\ campus|tenpins\ ticket\ benefits\ campus|tenpins\ ticket\ benefit\ facility|tenpins\ ticket\ benefits\ facility|tenpins\ ticket\ benefit\ complex|tenpins\ ticket\ benefits\ complex|tenpins\ ticket\ benefit\ pavilion|tenpins\ ticket\ benefits\ pavilion|tenpins\ ticket\ benefit\ terrace|tenpins\ ticket\ benefits\ terrace|tenpins\ ticket\ benefit\ balcony|tenpins\ ticket\ benefits\ balcony|tenpins\ ticket\ benefit\ deck|tenpins\ ticket\ benefits\ deck|tenpins\ ticket\ benefit\ patio|tenpins\ ticket\ benefits\ patio|tenpins\ ticket\ benefit\ \$4500|tenpins\ ticket\ benefits\ \$4500|tenpins\ ticket\ benefit\ worth\ \$4500|tenpins\ ticket\ benefits\ worth\ \$4500|tenpins\ ticket\ benefit\ up\ to\ \$4500|tenpins\ ticket\ benefits\ up\ to\ \$4500|tenpins\ ticket\ benefit\ \$825|tenpins\ ticket\ benefits\ \$825|tenpins\ ticket\ benefit\ \$875|tenpins\ ticket\ benefits\ \$875|tenpins\ ticket\ benefit\ each\ quarter|tenpins\ ticket\ benefits\ each\ quarter|tenpins\ ticket\ benefit\ per\ quarter|tenpins\ ticket\ benefits\ per\ quarter|tenpins\ ticket\ benefit\ every\ semester|tenpins\ ticket\ benefits\ every\ semester|tenpins\ ticket\ benefit\ each\ semester|tenpins\ ticket\ benefits\ each\ semester|tenpins\ ticket\ benefit\ per\ semester|tenpins\ ticket\ benefits\ per\ semester|tenpins\ ticket\ benefit\ every\ trimester|tenpins\ ticket\ benefits\ every\ trimester|tenpins\ ticket\ benefit\^|tenpins\ ticket\ benefits\^|tenpins\ ticket\ benefit\#|tenpins\ ticket\ benefits\#|tenpins\ ticket\ benefit@|tenpins\ ticket\ benefits@|•tenpins\ ticket\ benefit|•tenpins\ ticket\ benefits|\*\ tenpins\ ticket\ benefit|\*\ tenpins\ ticket\ benefits|>\ tenpins\ ticket\ benefit|>\ tenpins\ ticket\ benefits|—\ tenpins\ ticket\ benefit|—\ tenpins\ ticket\ benefits|–\ tenpins\ ticket\ benefit|–\ tenpins\ ticket\ benefits|enjoy\ tenpins\ ticket\ benefit|enjoy\ tenpins\ ticket\ benefits|enjoy\ tenpins\ ticket\ benefit\ program|enjoy\ tenpins\ ticket\ benefits\ program|get\ tenpins\ ticket\ benefit|get\ tenpins\ ticket\ benefits|get\ tenpins\ ticket\ benefit\ program|get\ tenpins\ ticket\ benefits\ program|receive\ tenpins\ ticket\ benefit|receive\ tenpins\ ticket\ benefits|receive\ tenpins\ ticket\ benefit\ program|receive\ tenpins\ ticket\ benefits\ program|offering\ tenpins\ ticket\ benefit|offering\ tenpins\ ticket\ benefits|offering\ tenpins\ ticket\ benefit\ program|offering\ tenpins\ ticket\ benefits\ program|providing\ tenpins\ ticket\ benefit|providing\ tenpins\ ticket\ benefits|providing\ tenpins\ ticket\ benefit\ program|providing\ tenpins\ ticket\ benefits\ program|featuring\ tenpins\ ticket\ benefit|featuring\ tenpins\ ticket\ benefits|featuring\ tenpins\ ticket\ benefit\ program|featuring\ tenpins\ ticket\ benefits\ program|tenpins\ ticket\ benefit\ \&\ rewards|tenpins\ ticket\ benefits\ \&\ rewards|tenpins\ ticket\ benefit\ \+\ rewards|tenpins\ ticket\ benefits\ \+\ rewards|tenpins\ ticket\ benefit\ \&\ savings|tenpins\ ticket\ benefits\ \&\ savings|tenpins\ ticket\ benefit\ \+\ savings|tenpins\ ticket\ benefits\ \+\ savings|tenpins\ ticket\ benefit\ \&\ discounts|tenpins\ ticket\ benefits\ \&\ discounts|tenpins\ ticket\ benefit\ \+\ discounts|tenpins\ ticket\ benefits\ \+\ discounts|‹tenpins\ ticket\ benefit›|‹tenpins\ ticket\ benefits›|„tenpins\ ticket\ benefit“|„tenpins\ ticket\ benefits“|〈tenpins\ ticket\ benefit〉|〈tenpins\ ticket\ benefits〉|​tenpins\ ticket\ benefit|​tenpins\ ticket\ benefits|tenpins\ ticket\ benefit​|tenpins\ ticket\ benefits​|⁠tenpins\ ticket\ benefit|⁠tenpins\ ticket\ benefits|tenpins\ ticket\ benefit⁠|tenpins\ ticket\ benefits⁠|﻿tenpins\ ticket\ benefit|﻿tenpins\ ticket\ benefits|tenpins\ ticket\ benefit﻿|tenpins\ ticket\ benefits﻿|great\ tenpins\ ticket\ benefit|great\ tenpins\ ticket\ benefits|great\ tenpins\ ticket\ benefit\ program|discounted\ tenpins\ ticket\ benefit|discounted\ tenpins\ ticket\ benefits|discounted\ tenpins\ ticket\ benefit\ program|employer\-paid\ tenpins\ ticket\ benefit|employer\-paid\ tenpins\ ticket\ benefits|employer\-paid\ tenpins\ ticket\ benefit\ program|company\-paid\ tenpins\ ticket\ benefit|company\-paid\ tenpins\ ticket\ benefits|company\-paid\ tenpins\ ticket\ benefit\ program|exclusive\ tenpins\ ticket\ benefit|exclusive\ tenpins\ ticket\ benefits|exclusive\ tenpins\ ticket\ benefit\ program|premium\ tenpins\ ticket\ benefit|premium\ tenpins\ ticket\ benefits|premium\ tenpins\ ticket\ benefit\ program|tenpins\ ticket\ benefit\ after\ probation|tenpins\ ticket\ benefits\ after\ probation|tenpins\ ticket\ benefit\ for\ part\-time\ employees|tenpins\ ticket\ benefits\ for\ part\-time\ employees|tenpins\ ticket\ benefit\ for\ full\-time\ employees|tenpins\ ticket\ benefits\ for\ full\-time\ employees|tenpins\ ticket\ benefit\?\?|tenpins\ ticket\ benefits\?\?|tenpins\ ticket\ benefits!\?|tenpins\ ticket\ benefit\ for\ customers|tenpins\ ticket\ benefits\ for\ customers|tenpins\ ticket\ benefit\ for\ clients|tenpins\ ticket\ benefits\ for\ clients|tenpins\ ticket\ benefits\ for\ members|tenpins\ ticket\ benefit\ for\ subscribers|tenpins\ ticket\ benefits\ for\ subscribers|tenpins\ ticket\ benefit\ for\ patrons|tenpins\ ticket\ benefits\ for\ patrons|tenpins\ ticket\ benefit\ for\ shoppers|tenpins\ ticket\ benefits\ for\ shoppers|tenpins\ ticket\ benefit\ for\ buyers|tenpins\ ticket\ benefits\ for\ buyers|tenpins\ ticket\ benefit\ for\ users|tenpins\ ticket\ benefits\ for\ users|tenpins\ ticket\ benefit\ studio|tenpins\ ticket\ benefits\ studio|tenpins\ ticket\ benefit\ gymnasium|tenpins\ ticket\ benefits\ gymnasium|tenpins\ ticket\ benefit\ courtyard|tenpins\ ticket\ benefits\ courtyard|tenpins\ ticket\ benefit\ garden|tenpins\ ticket\ benefits\ garden|tenpins\ ticket\ benefit\ rooftop|tenpins\ ticket\ benefits\ rooftop|tenpins\ ticket\ benefit\ clubhouse|tenpins\ ticket\ benefits\ clubhouse|tenpins\ ticket\ benefit\ lodge|tenpins\ ticket\ benefits\ lodge|tenpins\ ticket\ benefit\ resort|tenpins\ ticket\ benefits\ resort|tenpins\ ticket\ benefit\ \$5000|tenpins\ ticket\ benefits\ \$5000|tenpins\ ticket\ benefit\ worth\ \$5000|tenpins\ ticket\ benefits\ worth\ \$5000|tenpins\ ticket\ benefit\ up\ to\ \$5000|tenpins\ ticket\ benefits\ up\ to\ \$5000|tenpins\ ticket\ benefit\ \$925|tenpins\ ticket\ benefits\ \$925|tenpins\ ticket\ benefit\ \$975|tenpins\ ticket\ benefits\ \$975|tenpins\ ticket\ benefit\ per\ annum|tenpins\ ticket\ benefits\ per\ annum|tenpins\ ticket\ benefit\ each\ trimester|tenpins\ ticket\ benefits\ each\ trimester|tenpins\ ticket\ benefit\ per\ trimester|tenpins\ ticket\ benefits\ per\ trimester|tenpins\ ticket\ benefit\ every\ academic\ year|tenpins\ ticket\ benefits\ every\ academic\ year|tenpins\ ticket\ benefit\ each\ academic\ year|tenpins\ ticket\ benefits\ each\ academic\ year|claim\ tenpins\ ticket\ benefit|claim\ tenpins\ ticket\ benefits|redeem\ tenpins\ ticket\ benefit|redeem\ tenpins\ ticket\ benefits|unlock\ tenpins\ ticket\ benefit|unlock\ tenpins\ ticket\ benefits|access\ tenpins\ ticket\ benefit|access\ tenpins\ ticket\ benefits|explore\ tenpins\ ticket\ benefit|explore\ tenpins\ ticket\ benefits|discover\ tenpins\ ticket\ benefit|discover\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ \&\ bonuses|tenpins\ ticket\ benefits\ \&\ bonuses|tenpins\ ticket\ benefit\ \+\ bonuses|tenpins\ ticket\ benefits\ \+\ bonuses|tenpins\ ticket\ benefit\ \&\ offers|tenpins\ ticket\ benefits\ \&\ offers|tenpins\ ticket\ benefit\ \+\ offers|tenpins\ ticket\ benefits\ \+\ offers|tenpins\ ticket\ benefit\ \&\ deals|tenpins\ ticket\ benefits\ \&\ deals|tenpins\ ticket\ benefit\ \+\ deals|tenpins\ ticket\ benefits\ \+\ deals|《tenpins\ ticket\ benefit》|《tenpins\ ticket\ benefits》|「tenpins\ ticket\ benefit」|「tenpins\ ticket\ benefits」|【tenpins\ ticket\ benefit】|【tenpins\ ticket\ benefits】|tenpins\ ticket\ benefit%|tenpins\ ticket\ benefits%|amazing\ tenpins\ ticket\ benefit|amazing\ tenpins\ ticket\ benefits|amazing\ tenpins\ ticket\ benefit\ program|wonderful\ tenpins\ ticket\ benefit|wonderful\ tenpins\ ticket\ benefits|wonderful\ tenpins\ ticket\ benefit\ program|outstanding\ tenpins\ ticket\ benefit|outstanding\ tenpins\ ticket\ benefits|outstanding\ tenpins\ ticket\ benefit\ program|exceptional\ tenpins\ ticket\ benefit|exceptional\ tenpins\ ticket\ benefits|exceptional\ tenpins\ ticket\ benefit\ program|special\ tenpins\ ticket\ benefit|special\ tenpins\ ticket\ benefits|special\ tenpins\ ticket\ benefit\ program|unique\ tenpins\ ticket\ benefit|unique\ tenpins\ ticket\ benefits|unique\ tenpins\ ticket\ benefit\ program|\$200\ tenpins\ ticket\ benefit|\$200\ tenpins\ ticket\ benefits|\$500\ tenpins\ ticket\ benefit|\$500\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ up\ to\ \$500|tenpins\ ticket\ benefits\ up\ to\ \$500|tenpins\ ticket\ benefit\ on\ fridays|tenpins\ ticket\ benefits\ on\ fridays|tenpins\ ticket\ benefit\ on\ weekends|tenpins\ ticket\ benefits\ on\ weekends|tenpins\ ticket\ benefit\ every\ friday|tenpins\ ticket\ benefit\ each\ friday|tenpins\ ticket\ benefit\ for\ athletes|tenpins\ ticket\ benefits\ for\ athletes|tenpins\ ticket\ benefit\ for\ players|tenpins\ ticket\ benefits\ for\ players|tenpins\ ticket\ benefit\ for\ coaches|tenpins\ ticket\ benefits\ for\ coaches|tenpins\ ticket\ benefit\ for\ referees|tenpins\ ticket\ benefits\ for\ referees|tenpins\ ticket\ benefit\ for\ spectators|tenpins\ ticket\ benefits\ for\ spectators|tenpins\ ticket\ benefit\ for\ fans|tenpins\ ticket\ benefits\ for\ fans|tenpins\ ticket\ benefit\ for\ supporters|tenpins\ ticket\ benefits\ for\ supporters|tenpins\ ticket\ benefit\ field|tenpins\ ticket\ benefits\ field|tenpins\ ticket\ benefit\ court|tenpins\ ticket\ benefits\ court|tenpins\ ticket\ benefit\ pitch|tenpins\ ticket\ benefits\ pitch|tenpins\ ticket\ benefit\ rink|tenpins\ ticket\ benefits\ rink|tenpins\ ticket\ benefit\ pool|tenpins\ ticket\ benefits\ pool|tenpins\ ticket\ benefit\ track|tenpins\ ticket\ benefits\ track|tenpins\ ticket\ benefit\ trail|tenpins\ ticket\ benefits\ trail|tenpins\ ticket\ benefit\ beach|tenpins\ ticket\ benefits\ beach|tenpins\ ticket\ benefit\ \$5500|tenpins\ ticket\ benefits\ \$5500|tenpins\ ticket\ benefit\ worth\ \$5500|tenpins\ ticket\ benefits\ worth\ \$5500|tenpins\ ticket\ benefit\ up\ to\ \$5500|tenpins\ ticket\ benefits\ up\ to\ \$5500|tenpins\ ticket\ benefit\ \$1025|tenpins\ ticket\ benefits\ \$1025|tenpins\ ticket\ benefit\ \$1075|tenpins\ ticket\ benefits\ \$1075|tenpins\ ticket\ benefit\ each\ season|tenpins\ ticket\ benefits\ each\ season|tenpins\ ticket\ benefit\ per\ season|tenpins\ ticket\ benefits\ per\ season|tenpins\ ticket\ benefit\ every\ term|tenpins\ ticket\ benefits\ every\ term|tenpins\ ticket\ benefit\ each\ term|tenpins\ ticket\ benefits\ each\ term|tenpins\ ticket\ benefit\ per\ term|tenpins\ ticket\ benefits\ per\ term|join\ tenpins\ ticket\ benefit|join\ tenpins\ ticket\ benefits|try\ tenpins\ ticket\ benefit|try\ tenpins\ ticket\ benefits|book\ tenpins\ ticket\ benefit|book\ tenpins\ ticket\ benefits|reserve\ tenpins\ ticket\ benefit|reserve\ tenpins\ ticket\ benefits|schedule\ tenpins\ ticket\ benefit|schedule\ tenpins\ ticket\ benefits|attend\ tenpins\ ticket\ benefit|attend\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ \&\ prizes|tenpins\ ticket\ benefits\ \&\ prizes|tenpins\ ticket\ benefit\ \+\ prizes|tenpins\ ticket\ benefits\ \+\ prizes|tenpins\ ticket\ benefit\ \&\ gifts|tenpins\ ticket\ benefits\ \&\ gifts|tenpins\ ticket\ benefit\ \+\ gifts|tenpins\ ticket\ benefits\ \+\ gifts|tenpins\ ticket\ benefit\ \&\ treats|tenpins\ ticket\ benefits\ \&\ treats|tenpins\ ticket\ benefit\ \+\ treats|tenpins\ ticket\ benefits\ \+\ treats|〔tenpins\ ticket\ benefit〕|〔tenpins\ ticket\ benefits〕|『tenpins\ ticket\ benefit』|『tenpins\ ticket\ benefits』|tenpins\ ticket\ benefit_|tenpins\ ticket\ benefits_|tenpins\ ticket\ benefit>|tenpins\ ticket\ benefits>|our\ weekly\ tenpins\ ticket\ benefit|our\ weekly\ tenpins\ ticket\ benefits|our\ monthly\ tenpins\ ticket\ benefit|our\ monthly\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefits\ of\ \$75|weekly\ tenpins\ ticket\ benefits\ package|tenpins\ ticket\ benefit\ for\ casual\ staff|tenpins\ ticket\ benefits\ for\ casual\ staff|tenpins\ ticket\ benefit\ for\ agency\ staff|tenpins\ ticket\ benefits\ for\ agency\ staff|tenpins\ ticket\ benefit\ for\ associates|tenpins\ ticket\ benefits\ for\ associates|tenpins\ ticket\ benefit\ for\ consultants|tenpins\ ticket\ benefits\ for\ consultants|tenpins\ ticket\ benefit\ for\ bar\ staff|tenpins\ ticket\ benefits\ for\ bar\ staff|tenpins\ ticket\ benefit\ for\ leadership|tenpins\ ticket\ benefits\ for\ leadership|tenpins\ ticket\ benefit\ for\ supervisors|tenpins\ ticket\ benefits\ for\ supervisors|tenpins\ ticket\ benefit\ of\ 200\ dollars|tenpins\ ticket\ benefits\ of\ 200\ dollars|tenpins\ ticket\ benefit\ for\ employees\ only|tenpins\ ticket\ benefits\ for\ employees\ only|tenpins\ ticket\ benefit\ up\ to\ \$50|tenpins\ ticket\ benefits\ up\ to\ \$50|tenpins\ ticket\ benefit\ \$50|tenpins\ ticket\ benefits\ \$50|tenpins\ ticket\ benefit\ \-\ free|tenpins\ ticket\ benefits\ \-\ free|tenpins\ ticket\ benefit\ starting\ now|tenpins\ ticket\ benefits\ starting\ now|unlimited\ tenpins\ ticket\ benefit|unlimited\ tenpins\ ticket\ benefits|unlimited\ tenpins\ ticket\ benefit\ program|full\ tenpins\ ticket\ benefit|full\ tenpins\ ticket\ benefits|full\ tenpins\ ticket\ benefit\ program|comprehensive\ tenpins\ ticket\ benefit|comprehensive\ tenpins\ ticket\ benefits|comprehensive\ tenpins\ ticket\ benefit\ program|onsite\ tenpins\ ticket\ benefit|onsite\ tenpins\ ticket\ benefits|onsite\ tenpins\ ticket\ benefit\ program|on\-site\ tenpins\ ticket\ benefit|on\-site\ tenpins\ ticket\ benefits|on\-site\ tenpins\ ticket\ benefit\ program|tenpins\ ticket\ benefit\ programme|tenpins\ ticket\ benefits\ programme|tenpins\ ticket\ benefit\ programmes|tenpins\ ticket\ benefit\ \(annual\)|tenpins\ ticket\ benefits\ \(annual\)|tenpins\ ticket\ benefit\ covered|tenpins\ ticket\ benefits\ covered|tenpins\ ticket\ benefit\ upon\ joining|tenpins\ ticket\ benefits\ upon\ joining|tenpins\ ticket\ benefit\ on\ joining|tenpins\ ticket\ benefit\ when\ you\ join|tenpins\ ticket\ benefit\ program:|tenpins\ ticket\ benefit\ program\?|tenpins\ ticket\ benefits\ program:|\*\*tenpins\ ticket\ benefit\ program\*\*|\*tenpins\ ticket\ benefit\ program\*|tenpins\ ticket\ benefit\ deals|tenpins\ ticket\ benefit\ offers|tenpins\ ticket\ benefits\ deals|tenpins\ ticket\ benefits\ offers|tenpins\ ticket\ benefit\ included\?|tenpins\ ticket\ benefits\ included\?|tenpins\ ticket\ benefit\ guaranteed|tenpins\ ticket\ benefits\ guaranteed|tenpins\ ticket\ benefit\ on\ us|tenpins\ ticket\ benefits\ on\ us|tenpins\ ticket\ benefit\ too|tenpins\ ticket\ benefits\ too|tenpins\ ticket\ benefit\ in\ pay|tenpins\ ticket\ benefits\ in\ pay|tenpins\ ticket\ benefit\ \(level\ 2\)|tenpins\ ticket\ benefits\ \(level\ 2\)|tenpins\ ticket\ benefit\ level\ 2|tenpins\ ticket\ benefits\ level\ 2|tenpins\ ticket\ benefit\ \(level\ 3\)|tenpins\ ticket\ benefit\ level\ 3|tenpins\ ticket\ benefit\ \(optional\)|tenpins\ ticket\ benefits\ \(optional\)|tenpins\ ticket\ benefit\ \(voluntary\)|tenpins\ ticket\ benefits\ \(voluntary\)|tenpins\ ticket\ benefit\ \(elective\)|tenpins\ ticket\ benefits\ \(elective\)|tenpins\ ticket\ benefit\ \(extra\)|tenpins\ ticket\ benefits\ \(extra\)|tenpins\ ticket\ benefit\ \(bonus\)|tenpins\ ticket\ benefits\ \(bonus\)|tenpins\ ticket\ benefit\ \(additional\)|tenpins\ ticket\ benefits\ \(additional\)|tenpins\ ticket\ benefit\ \(available\)|tenpins\ ticket\ benefits\ \(available\)|tenpins\ ticket\ benefit\ \(offered\)|tenpins\ ticket\ benefits\ \(offered\)|tenpins\ ticket\ benefit\ \(provided\)|tenpins\ ticket\ benefits\ \(provided\)|tenpins\ ticket\ benefit\ \(complimentary\)|tenpins\ ticket\ benefits\ \(complimentary\)|tenpins\ ticket\ benefit\ \(free\ of\ charge\)|tenpins\ ticket\ benefits\ \(free\ of\ charge\)|tenpins\ ticket\ benefit\ \(at\ no\ cost\)|tenpins\ ticket\ benefits\ \(at\ no\ cost\)|tenpins\ ticket\ benefit\ \(where\ applicable\)|tenpins\ ticket\ benefits\ \(where\ applicable\)|tenpins\ ticket\ benefit\ \(subject\ to\ availability\)|tenpins\ ticket\ benefits\ \(subject\ to\ availability\)|tenpins\ ticket\ benefit\ \(terms\ apply\)|tenpins\ ticket\ benefits\ \(terms\ apply\)|tenpins\ ticket\ benefit\ optional|tenpins\ ticket\ benefits\ optional|optional\ tenpins\ ticket\ benefit|optional\ tenpins\ ticket\ benefits|tenpins\ ticket\ optional\ benefit|tenpins\ ticket\ optional\ benefits|tenpins\ ticket\ benefit\ as\ an\ extra|tenpins\ ticket\ benefits\ as\ an\ extra|tenpins\ ticket\ benefit\ as\ a\ bonus|tenpins\ ticket\ benefits\ as\ a\ bonus|tenpins\ ticket\ benefit\ where\ applicable|tenpins\ ticket\ benefits\ where\ applicable|tenpins\ ticket\ benefit\ subject\ to\ availability|tenpins\ ticket\ benefits\ subject\ to\ availability|tenpins\ ticket\ benefit\ terms\ apply|tenpins\ ticket\ benefits\ terms\ apply|tenpins\ ticket\ benefit\ at\ no\ extra\ cost|tenpins\ ticket\ benefits\ at\ no\ extra\ cost|tenpins\ ticket\ benefit\ free\ of\ charge|tenpins\ ticket\ benefits\ free\ of\ charge|tenpins\ ticket\ benefit\ at\ no\ charge|tenpins\ ticket\ benefits\ at\ no\ charge|tenpins\ ticket\ benefit\ as\ part\ of\ compensation|tenpins\ ticket\ benefits\ as\ part\ of\ compensation|tenpins\ ticket\ benefit\ available\ now|tenpins\ ticket\ benefits\ available\ now|tenpins\ ticket\ benefit\ to\ employees|tenpins\ ticket\ benefits\ to\ employees|tenpins\ ticket\ benefit\ offering|tenpins\ ticket\ benefits\ offering|tenpins\ ticket\ benefit\ as\ well|tenpins\ ticket\ benefits\ as\ well|tenpins\ ticket\ benefit\ daily|tenpins\ ticket\ benefits\ daily|tenpins\ ticket\ benefit\ at\ work|tenpins\ ticket\ benefits\ at\ work|tenpins\ ticket\ benefit\ on\ site|tenpins\ ticket\ benefits\ on\ site|tenpins\ ticket\ benefit\ program\ at\ work|tenpins\ ticket\ benefit\ program\ on\ site|tenpins\ ticket\ benefit—included|tenpins\ ticket\ benefits—included|tenpins\ ticket\ benefit\ \&\ program|tenpins\ ticket\ benefits\ \&\ program|tenpins\ ticket\ benefit\ \(no\ cost\)|tenpins\ ticket\ benefits\ \(no\ cost\)|tenpins\ ticket\ benefit\ for\ the\ season|tenpins\ ticket\ benefits\ for\ the\ season|tenpins\ ticket\ benefit\ annual|tenpins\ ticket\ benefits\ annual|eligible\ for\ tenpins\ ticket\ benefit|eligible\ for\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ eligible|tenpins\ ticket\ benefits\ eligible|free\ tenpins\ ticket\ benefit\ \(optional\)|free\ tenpins\ ticket\ benefits\ \(optional\)|tenpins\ ticket\ benefit\ \(perk\)|tenpins\ ticket\ benefits\ \(perk\)|tenpins\ ticket\ benefit\ \(yearly\)|tenpins\ ticket\ benefits\ \(yearly\)|tenpins\ ticket\ benefit\ \(seasonal\)|tenpins\ ticket\ benefits\ \(seasonal\)|tenpins\ ticket\ benefit\ \(unlimited\)|tenpins\ ticket\ benefits\ \(unlimited\)|tenpins\ ticket\ benefit\ \(for\ all\)|tenpins\ ticket\ benefits\ \(for\ all\)|tenpins\ ticket\ benefit\ \(season\)|tenpins\ ticket\ benefits\ \(season\)|tenpins\ ticket\ benefit\ for\ cousin|tenpins\ ticket\ benefits\ for\ cousin|tenpins\ ticket\ benefit\ for\ son|tenpins\ ticket\ benefits\ for\ son|tenpins\ ticket\ benefit\ for\ daughter|tenpins\ ticket\ benefits\ for\ daughter|tenpins\ ticket\ benefit\ for\ brother|tenpins\ ticket\ benefits\ for\ brother|tenpins\ ticket\ benefit\ for\ sister|tenpins\ ticket\ benefits\ for\ sister|tenpins\ ticket\ benefit\ for\ husband|tenpins\ ticket\ benefits\ for\ husband|tenpins\ ticket\ benefit\ for\ wife|tenpins\ ticket\ benefits\ for\ wife|tenpins\ ticket\ benefit\ for\ niece|tenpins\ ticket\ benefits\ for\ niece|tenpins\ ticket\ benefit\ for\ nephew|tenpins\ ticket\ benefits\ for\ nephew|tenpins\ ticket\ benefit\ for\ uncle|tenpins\ ticket\ benefits\ for\ uncle|tenpins\ ticket\ benefit\ for\ aunt|tenpins\ ticket\ benefits\ for\ aunt|tenpins\ ticket\ benefit\ for\ grandchild|tenpins\ ticket\ benefits\ for\ grandchild|tenpins\ ticket\ benefit\ for\ sibling|tenpins\ ticket\ benefits\ for\ sibling|tenpins\ ticket\ benefit\ for\ parent|tenpins\ ticket\ benefits\ for\ parent|tenpins\ ticket\ benefit\ for\ mother|tenpins\ ticket\ benefits\ for\ mother|tenpins\ ticket\ benefit\ for\ father|tenpins\ ticket\ benefits\ for\ father|tenpins\ ticket\ benefit\ for\ child|tenpins\ ticket\ benefits\ for\ child|tenpins\ ticket\ benefit\ for\ spouse|tenpins\ ticket\ benefits\ for\ spouse|tenpins\ ticket\ benefit\ for\ partner|tenpins\ ticket\ benefits\ for\ partner|tenpins\ ticket\ benefit\ for\ dependent|tenpins\ ticket\ benefits\ for\ dependent|tenpins\ ticket\ benefit\ for\ retiree|tenpins\ ticket\ benefits\ for\ retiree|tenpins\ ticket\ benefit\ for\ veteran|tenpins\ ticket\ benefits\ for\ veteran|tenpins\ ticket\ benefit\ for\ senior|tenpins\ ticket\ benefits\ for\ senior|tenpins\ ticket\ benefit\ for\ grandparent|tenpins\ ticket\ benefits\ for\ grandparent|tenpins\ ticket\ benefit\ for\ toddler|tenpins\ ticket\ benefits\ for\ toddler|tenpins\ ticket\ benefit\ for\ infant|tenpins\ ticket\ benefits\ for\ infant|tenpins\ ticket\ benefit\ for\ baby|tenpins\ ticket\ benefits\ for\ baby|tenpins\ ticket\ benefit\ for\ teen|tenpins\ ticket\ benefits\ for\ teen|tenpins\ ticket\ benefit\ for\ teenager|tenpins\ ticket\ benefits\ for\ teenager|tenpins\ ticket\ benefit\ for\ adult|tenpins\ ticket\ benefits\ for\ adult|tenpins\ ticket\ benefit\ for\ woman|tenpins\ ticket\ benefits\ for\ woman|tenpins\ ticket\ benefit\ for\ man|tenpins\ ticket\ benefits\ for\ man|tenpins\ ticket\ benefit\ for\ girl|tenpins\ ticket\ benefits\ for\ girl|tenpins\ ticket\ benefit\ for\ boy|tenpins\ ticket\ benefits\ for\ boy|tenpins\ ticket\ benefit\ for\ your\ family|tenpins\ ticket\ benefits\ for\ your\ family|tenpins\ ticket\ benefit\ for\ family|tenpins\ ticket\ benefits\ for\ family|tenpins\ ticket\ benefit\ for\ your\ friends|tenpins\ ticket\ benefits\ for\ your\ friends|tenpins\ ticket\ benefit\ program\ included|tenpins\ ticket\ benefits\ program\ included|tenpins\ ticket\ benefit\ package\ included|tenpins\ ticket\ benefits\ package\ included|tenpins\ ticket\ benefit\ plan\ included|tenpins\ ticket\ benefits\ plan\ included|tenpins\ ticket\ benefit\ for\ coworkers|tenpins\ ticket\ benefits\ for\ coworkers|tenpins\ ticket\ benefit\ for\ co\-workers|tenpins\ ticket\ benefits\ for\ co\-workers|tenpins\ ticket\ benefit\ for\ coworker|tenpins\ ticket\ benefits\ for\ coworker|tenpins\ ticket\ benefit\ tomorrow|tenpins\ ticket\ benefits\ tomorrow|tenpins\ ticket\ benefit\ forever|tenpins\ ticket\ benefits\ forever|tenpins\ ticket\ benefit\ plus|tenpins\ ticket\ benefits\ plus|tenpins\ ticket\ benefit\ tonight|tenpins\ ticket\ benefits\ tonight|tenpins\ ticket\ benefit\ always|tenpins\ ticket\ benefits\ always|tenpins\ ticket\ benefit\ gym|tenpins\ ticket\ benefits\ gym|tenpins\ ticket\ benefit\ \(gym\)|tenpins\ ticket\ benefits\ \(gym\)|tenpins\ ticket\ benefit\ for\ friend|tenpins\ ticket\ benefits\ for\ friend|tenpins\ ticket\ benefit\ for\ friends|tenpins\ ticket\ benefits\ for\ friends|tenpins\ ticket\ benefit\ for\ grandma|tenpins\ ticket\ benefits\ for\ grandma|tenpins\ ticket\ benefit\ for\ grandpa|tenpins\ ticket\ benefits\ for\ grandpa|tenpins\ ticket\ benefit\ for\ roommate|tenpins\ ticket\ benefits\ for\ roommate|tenpins\ ticket\ benefit\ for\ boyfriend|tenpins\ ticket\ benefits\ for\ boyfriend|tenpins\ ticket\ benefit\ for\ girlfriend|tenpins\ ticket\ benefits\ for\ girlfriend|tenpins\ ticket\ benefit\ of\ \$650|tenpins\ ticket\ benefits\ of\ \$650|tenpins\ ticket\ benefit\ worth\ \$650|tenpins\ ticket\ benefits\ worth\ \$650|tenpins\ ticket\ benefit\ up\ to\ \$650|tenpins\ ticket\ benefits\ up\ to\ \$650|tenpins\ ticket\ benefit\ \$650|tenpins\ ticket\ benefits\ \$650|tenpins\ ticket\ benefit\ of\ \$750|tenpins\ ticket\ benefits\ of\ \$750|tenpins\ ticket\ benefit\ worth\ \$750|tenpins\ ticket\ benefits\ worth\ \$750|tenpins\ ticket\ benefit\ up\ to\ \$750|tenpins\ ticket\ benefits\ up\ to\ \$750|tenpins\ ticket\ benefit\ \$750|tenpins\ ticket\ benefits\ \$750|tenpins\ ticket\ benefit\ of\ \$850|tenpins\ ticket\ benefits\ of\ \$850|tenpins\ ticket\ benefit\ worth\ \$850|tenpins\ ticket\ benefits\ worth\ \$850|tenpins\ ticket\ benefit\ up\ to\ \$850|tenpins\ ticket\ benefits\ up\ to\ \$850|tenpins\ ticket\ benefit\ \$850|tenpins\ ticket\ benefits\ \$850|tenpins\ ticket\ benefit\ \(pool\)|tenpins\ ticket\ benefits\ \(pool\)|tenpins\ ticket\ benefit\ \(court\)|tenpins\ ticket\ benefits\ \(court\)|tenpins\ ticket\ benefit\ \(field\)|tenpins\ ticket\ benefits\ \(field\)|tenpins\ ticket\ benefit\ \(track\)|tenpins\ ticket\ benefits\ \(track\)|tenpins\ ticket\ benefit\ \(rink\)|tenpins\ ticket\ benefits\ \(rink\)|tenpins\ ticket\ benefit\ \(studio\)|tenpins\ ticket\ benefits\ \(studio\)|tenpins\ ticket\ benefit"|tenpins\ ticket\ benefits"|tenpins\ ticket\ benefit'|tenpins\ ticket\ benefits'|tenpins\ ticket\ benefit\]|tenpins\ ticket\ benefits\]|tenpins\ ticket\ benefit\}|tenpins\ ticket\ benefits\}|tenpins\ ticket\ benefit”|tenpins\ ticket\ benefits”|tenpins\ ticket\ benefit’|tenpins\ ticket\ benefits’|tenpins\ ticket\ benefit»|tenpins\ ticket\ benefits»|employer\ tenpins\ ticket\ benefit|employer\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ paid|tenpins\ ticket\ benefits\ paid|tenpins\ ticket\ benefit\ quarterly|tenpins\ ticket\ benefits\ quarterly|tenpins\ ticket\ benefit\ 2x\ a\ month|tenpins\ ticket\ benefits\ 2x\ a\ month|tenpins\ ticket\ benefit\ 2x\ per\ month|tenpins\ ticket\ benefits\ 2x\ per\ month|tenpins\ ticket\ benefit\ 2x\ monthly|tenpins\ ticket\ benefits\ 2x\ monthly|\-\ tenpins\ ticket\ benefit|\-\ tenpins\ ticket\ benefits|•\ tenpins\ ticket\ benefit|•\ tenpins\ ticket\ benefits|·\ tenpins\ ticket\ benefit|·\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ —|tenpins\ ticket\ benefits\ —|tenpins\ ticket\ benefit\ •|tenpins\ ticket\ benefits\ •|tenpins\ ticket\ benefit\ \(sauna\)|tenpins\ ticket\ benefits\ \(sauna\)|tenpins\ ticket\ benefit\ \(spa\)|tenpins\ ticket\ benefits\ \(spa\)|tenpins\ ticket\ benefit\ sauna|tenpins\ ticket\ benefits\ sauna|tenpins\ ticket\ benefit\ spa|tenpins\ ticket\ benefits\ spa|tenpins\ ticket\ benefit\ for\ pets|tenpins\ ticket\ benefits\ for\ pets|tenpins\ ticket\ benefit\ for\ pet|tenpins\ ticket\ benefits\ for\ pet|tenpins\ ticket\ benefit\ plus\ perks|tenpins\ ticket\ benefits\ plus\ perks|tenpins\ ticket\ benefit\ plus\ benefits|tenpins\ ticket\ benefits\ plus\ benefits|tenpins\ ticket\ benefit\ plus\ extras|tenpins\ ticket\ benefits\ plus\ extras|tenpins\ ticket\ benefit\ plus\ rewards|tenpins\ ticket\ benefits\ plus\ rewards|tenpins\ ticket\ benefit\ plus\ bonuses|tenpins\ ticket\ benefits\ plus\ bonuses|tenpins\ ticket\ benefit\ of\ \$450|tenpins\ ticket\ benefits\ of\ \$450|tenpins\ ticket\ benefit\ worth\ \$450|tenpins\ ticket\ benefits\ worth\ \$450|tenpins\ ticket\ benefit\ up\ to\ \$450|tenpins\ ticket\ benefits\ up\ to\ \$450|tenpins\ ticket\ benefit\ \$450|tenpins\ ticket\ benefits\ \$450|tenpins\ ticket\ benefit\ of\ \$550|tenpins\ ticket\ benefits\ of\ \$550|tenpins\ ticket\ benefit\ worth\ \$550|tenpins\ ticket\ benefits\ worth\ \$550|tenpins\ ticket\ benefit\ up\ to\ \$550|tenpins\ ticket\ benefits\ up\ to\ \$550|tenpins\ ticket\ benefit\ \$550|tenpins\ ticket\ benefits\ \$550|tenpins\ ticket\ benefit\ of\ \$350|tenpins\ ticket\ benefits\ of\ \$350|tenpins\ ticket\ benefit\ worth\ \$350|tenpins\ ticket\ benefits\ worth\ \$350|tenpins\ ticket\ benefit\ up\ to\ \$350|tenpins\ ticket\ benefits\ up\ to\ \$350|tenpins\ ticket\ benefit\ \$350|tenpins\ ticket\ benefits\ \$350|\$350\ tenpins\ ticket\ benefit|\$350\ tenpins\ ticket\ benefits|up\ to\ \$350\ tenpins\ ticket\ benefit|up\ to\ \$350\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ of\ \$1050|tenpins\ ticket\ benefits\ of\ \$1050|tenpins\ ticket\ benefit\ worth\ \$1050|tenpins\ ticket\ benefits\ worth\ \$1050|tenpins\ ticket\ benefit\ up\ to\ \$1050|tenpins\ ticket\ benefits\ up\ to\ \$1050|tenpins\ ticket\ benefit\ \$1050|tenpins\ ticket\ benefits\ \$1050|\$1050\ tenpins\ ticket\ benefit|\$1050\ tenpins\ ticket\ benefits|up\ to\ \$1050\ tenpins\ ticket\ benefit|up\ to\ \$1050\ tenpins\ ticket\ benefits|tenpins\ ticket\ benefit\ for\ dogs|tenpins\ ticket\ benefits\ for\ dogs|tenpins\ ticket\ benefit\ for\ cats|tenpins\ ticket\ benefits\ for\ cats|tenpins\ ticket\ benefit\ for\ pet\ owners|tenpins\ ticket\ benefits\ for\ pet\ owners|tenpins\ ticket\ benefit\ \(dogs\)|tenpins\ ticket\ benefits\ \(dogs\)|tenpins\ ticket\ benefit\ \(cats\)|tenpins\ ticket\ benefits\ \(cats\)|tenpins\ ticket\ benefit\ 3x\ a\ month|tenpins\ ticket\ benefits\ 3x\ a\ month|tenpins\ ticket\ benefit\ 3x\ per\ month|tenpins\ ticket\ benefits\ 3x\ per\ month|tenpins\ ticket\ benefit\ 3x\ monthly|tenpins\ ticket\ benefits\ 3x\ monthly|tenpins\ ticket\ benefit\ twice\ per\ month|tenpins\ ticket\ benefits\ twice\ per\ month|tenpins\ ticket\ benefit\ once\ per\ month|tenpins\ ticket\ benefits\ once\ per\ month|tenpins\ ticket\ benefit\ for\ teams|tenpins\ ticket\ benefits\ for\ teams|tenpins\ ticket\ benefit\ for\ the\ teams|tenpins\ ticket\ benefits\ for\ the\ teams|tenpins\ ticket\ benefit\ payment|tenpins\ ticket\ benefits\ payment|tenpins\ ticket\ benefit\ payments|tenpins\ ticket\ benefits\ payments|tenpins\ ticket\ benefit\ contribution|tenpins\ ticket\ benefits\ contribution|tenpins\ ticket\ benefit\ contributions|tenpins\ ticket\ benefits\ contributions|tenpins\ ticket\ benefit\ program\ \$400|tenpins\ ticket\ benefits\ program\ \$400|tenpins\ ticket\ benefit\ package\ \$400|tenpins\ ticket\ benefits\ package\ \$400|tenpins\ ticket\ benefit\ plan\ \$400|tenpins\ ticket\ benefits\ plan\ \$400|tenpins\ ticket\ benefit\ program\ worth\ \$400|tenpins\ ticket\ benefits\ program\ worth\ \$400|tenpins\ ticket\ benefit\ package\ worth\ \$400|tenpins\ ticket\ benefits\ package\ worth\ \$400|free\ tenpins\ ticket\ benefit\ \$400|free\ tenpins\ ticket\ benefits\ \$400|tenpins\ ticket\ benefit\ for\ staff\?|tenpins\ ticket\ benefits\ for\ staff\?|tenpins\ ticket\ benefit\ for\ employees\?|tenpins\ ticket\ benefits\ for\ employees\?|tenpins\ ticket\ benefit\ for\ staff:|tenpins\ ticket\ benefits\ for\ staff:|tenpins\ ticket\ benefit\ for\ employees:|tenpins\ ticket\ benefits\ for\ employees:|tenpins\ ticket\ benefit\ for\ team\?|tenpins\ ticket\ benefits\ for\ team\?|tenpins\ ticket\ benefit\ for\ teams\?|tenpins\ ticket\ benefits\ for\ teams\?|tenpins\ ticket\ benefits\ for\ directors|tenpins\ ticket\ benefits\ on\ joining|the\ tenpins\ ticket\ benefits\ for\ employees|tenpins\ ticket\ benefits\ package\ provided|tenpins\ ticket\ benefits\ for\ gig\ workers|tenpins\ ticket\ benefits\ worth\ \$200|tenpins\ ticket\ benefits\ program\ on\ site|tenpins\ ticket\ benefit\ \$250|tenpins\ ticket\ benefit\ for\ ferrets|tenpins\ ticket\ benefits\ for\ ferrets|tenpins\ ticket\ benefit\ administration|tenpins\ ticket\ benefits\ administration|tenpins\ ticket\ benefit\ provided\ monthly|tenpins\ ticket\ benefits\ provided\ monthly|tenpins\ ticket\ benefits\ for\ nurses|tenpins\ ticket\ benefits\ for\ drivers|tenpins\ ticket\ benefit\ for\ all\ nurses|tenpins\ ticket\ benefits\ for\ all\ nurses|tenpins\ ticket\ benefit\ of\ \$12345|tenpins\ ticket\ benefits\ of\ \$12345|tenpins\ ticket\ benefit\ worth\ \$12345|tenpins\ ticket\ benefits\ worth\ \$12345|tenpins\ ticket\ benefit\ up\ to\ \$12345|tenpins\ ticket\ benefits\ up\ to\ \$12345|tenpins\ ticket\ benefit\ \$12345|tenpins\ ticket\ benefits\ \$12345|\$12345\ tenpins\ ticket\ benefit|\$12345\ tenpins\ ticket\ benefits|up\ to\ \$12345\ tenpins\ ticket\ benefit|up\ to\ \$12345\ tenpins\ ticket\ benefits)[.!)]?$/.test(x));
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
