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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:padel\ ticket\ benefit|padel\ ticket\ benefit\ program|padel\ ticket\ provided\ benefit|padel\ ticket\ allowance\ benefit|padel\ ticket\ stipend\ benefit|padel\ ticket\ coverage\ benefit|padel\ ticket\ perk\ benefit\ program|padel\ ticket\ access\ benefit\ program|padel\ ticket\ benefit\ provided|employee\ padel\ ticket\ benefit|padel\ ticket\ benefit\ program\ provided|padel\ ticket\ benefits|padel\ ticket\ benefit\ included|padel\ ticket\ benefit\ package|includes\ padel\ ticket\ benefit|free\ padel\ ticket\ benefit|padel\ ticket\ benefit\-program|padel\-ticket\ benefit\-program|padel\ ticket\ benefit\ plan|padel\ ticket\ benefit\ offered|padel\ ticket\ benefits\ program|padel\ ticket\-benefit|padel\-ticket\ benefit|padel\-ticket\-benefit|padel\ ticket\-benefit\ program|padel\ ticket\ benefits\ package|employee\ padel\ ticket\ benefits|padel\ ticket\ benefits\ included|padel\-ticket\ benefits|padel\ ticket\ benefits\ plan|padel\ ticket\ benefits\ offered|includes\ padel\ ticket\ benefits|free\ padel\ ticket\ benefits|a\ padel\ ticket\ benefit|the\ padel\ ticket\ benefit|\(padel\ ticket\ benefit\)|padel\ ticket\ benefit\?|padel\ ticket\ benefit:|padel\ ticket\ benefits\ program\ provided|padel–ticket\ benefit|a\ padel\ ticket\ benefits|the\ padel\ ticket\ benefits|free\ padel\ ticket\ benefits\ program|includes\ padel\ ticket\ benefit\ program|free\ padel\ ticket\ benefit\ program|padel\ ticket\ benefit\ available|padel\ ticket\ benefits\ available|employee\ padel\ ticket\ benefits\ program|our\ padel\ ticket\ benefit|with\ padel\ ticket\ benefit|padel\ ticket–benefit|padel\ ticket\ benefit\ for\ employees|padel\ ticket\ benefits\ for\ employees|padel\ ticket\ benefit\ for\ all\ employees|padel\ ticket\ benefits\ for\ all\ employees|padel\ ticket\ benefit\ for\ staff|padel\ ticket\ benefits\ for\ staff|padel\ ticket\ benefit\ for\ all\ staff|padel\ ticket\ benefits\ for\ all\ staff|padel—ticket\ benefit|padel\ ticket—benefit|padel—ticket\ benefits|padel\ ticket—benefits|padel–ticket\ benefits|padel\ ticket–benefits|padel\ ticket\-benefits|padel\-ticket\-benefits|padel\ ticket\-benefits\ program|padel\-ticket\ benefits\ program|padel\-ticket\ benefit\ program|padel\-ticket\ benefit\ plan|padel\-ticket\ benefits\ plan|padel\ ticket\ benefit\ programs|padel\ ticket\ benefits\ programs|padel\ ticket\ benefits\-program|padel–ticket\ benefit\ program|padel—ticket\ benefit\ program|a\ padel\ ticket\ benefit\ program|the\ padel\ ticket\ benefit\ program|a\ padel\ ticket\ benefits\ program|padel–ticket–benefit|padel–ticket–benefits|padel—ticket—benefit|padel\ ticket\ benefit\ for\ team|padel\ ticket\ benefits\ for\ team|padel\ ticket\ benefit\ for\ the\ team|padel\ ticket\ benefits\ for\ the\ team|including\ padel\ ticket\ benefit|including\ padel\ ticket\ benefits|includes\ a\ padel\ ticket\ benefit|includes\ the\ padel\ ticket\ benefit|including\ a\ padel\ ticket\ benefit|including\ the\ padel\ ticket\ benefit|your\ padel\ ticket\ benefit|padel\ ticket\ benefit\ packages|padel\ ticket\ benefit\ plans|padel\ ticket\ benefits\ packages|padel\ ticket\ benefits\ plans|padel\ ticket\ benefit\ for\ everyone|padel\ ticket\ benefits\ for\ everyone|padel\ ticket\ benefit\ for\ members|padel\ ticket\ benefit\ for\ workers|padel—ticket—benefits|padel\ ticket\ benefit\ for\ team\ members|padel\ ticket\ benefits\ for\ team\ members|padel\ ticket\ benefit\ for\ colleagues|padel\ ticket\ benefits\ for\ colleagues|padel\ ticket\ benefit\ for\ teammates|padel\ ticket\ benefits\ for\ teammates|padel\ ticket\ benefits\ for\ workers|padel\ ticket\ benefit\ for\ all\ workers|padel\ ticket\ benefit\ for\ personnel|padel\ ticket\ benefits\ for\ personnel|padel\ ticket\ benefits\ for\ all\ workers|padel\ ticket\ benefit\ for\ all\ colleagues|padel\ ticket\ benefits\ for\ all\ colleagues|padel\ ticket\ benefit\ for\ all\ teammates|padel\ ticket\ benefits\ for\ all\ teammates|padel\ ticket\ benefit\ for\ all\ personnel|padel\ ticket\ benefits\ for\ all\ personnel|padel\ ticket\ benefits\ for\ all\ members|padel\ ticket\ benefit\ for\ all\ members|padel\ ticket\ benefit\ program\ for\ employees|padel\ ticket\ benefits\ program\ for\ employees|padel\ ticket\ benefit\ plan\ for\ staff|padel\ ticket\ benefits\ plan\ for\ staff|padel\ ticket\ benefit\ program\ for\ staff|padel\ ticket\ benefit\ plan\ for\ employees|padel\ ticket\ benefits\ program\ for\ staff|padel\ ticket\ benefits\ plan\ for\ employees|padel\ ticket\ benefit\ for\ our\ staff|padel\ ticket\ benefits\ for\ our\ staff|padel\ ticket\ benefit\ for\ our\ team|padel\ ticket\ benefits\ for\ our\ team|padel\ ticket\ benefit\ for\ our\ employees|employee\ padel\ ticket\ benefit\ program|employee\ padel\ ticket\ benefit\ plan|employees\ padel\ ticket\ benefit\ program|staff\ padel\ ticket\ benefit\ program|monthly\ padel\ ticket\ benefit|monthly\ padel\ ticket\ benefits|monthly\ padel\ ticket\ benefit\ program|monthly\ padel\ ticket\ benefits\ program|monthly\ padel\ ticket\ benefit\ plan|monthly\ padel\ ticket\ benefits\ plan|free\ padel\ ticket\ benefit\ plan|free\ padel\ ticket\ benefits\ plan|padel\ ticket\ benefit\ plan\ provided|padel\ ticket\ benefits\ plan\ provided|padel\ ticket\ benefit\ package\ provided|our\ padel\ ticket\ benefits|padel\-ticket\ benefit\ for\ staff|padel\-ticket\ benefits\ for\ staff|padel\-ticket\ benefit\ for\ employees|padel\-ticket\ benefit\ for\ team|padel\-ticket\ benefit\ for\ all\ employees|padel\-ticket\ benefit\ for\ all\ staff|padel\ ticket\ benefit\ for\ contractors|padel\ ticket\ benefits\ for\ contractors|padel\ ticket\ benefit\ scheme|padel\ ticket\ benefits\ scheme|a\ padel\-ticket\-benefit|a\ padel\-ticket\ benefit|a\ padel\ ticket\-benefit|the\ padel\-ticket\-benefit|the\ padel\-ticket\ benefits|the\ padel\ ticket\-benefits|the\ padel\-ticket\-benefits|padel\-ticket\ benefits\ programs|padel\-ticket\-benefits\ programs|padel\ ticket\-benefits\ programs|annual\ padel\ ticket\ benefit|annual\ padel\ ticket\ benefits|annual\ padel\ ticket\ benefit\ program|annual\ padel\ ticket\ benefit\ plan|padel\ ticket\ benefit\ for\ interns|padel\ ticket\ benefits\ for\ interns|padel\ ticket\ benefit\ program\ for\ interns|generous\ padel\ ticket\ benefit|generous\ padel\ ticket\ benefits|padel\ ticket\ benefit\ for\ you|padel\ ticket\ benefits\ for\ you|with\ a\ padel\ ticket\ benefit|with\ a\ padel\ ticket\ benefits|padel\ ticket\ benefit\ program\ for\ team|padel\ ticket\ benefits\ program\ for\ team|padel\ ticket\ benefit\ plan\ for\ team|padel\ ticket\ benefits\ plan\ for\ team|padel\ ticket\ benefit\ program\ for\ the\ team|padel\ ticket\ benefit\ plan\ for\ the\ team|padel\ ticket\ benefit\ program\ for\ our\ team|padel\ ticket\ benefit\ plan\ for\ our\ team|padel\ ticket\ benefit\ package\ for\ team|padel\ ticket\ benefits\ package\ for\ team|padel\ ticket\ benefit\ programs\ for\ team|padel\ ticket\ benefit\ plans\ for\ team|padel\ ticket\ benefit\ for\ new\ hires|padel\ ticket\ benefits\ for\ new\ hires|padel\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ padel\ ticket\ benefit|quarterly\ padel\ ticket\ benefits|quarterly\ padel\ ticket\ benefit\ program|quarterly\ padel\ ticket\ benefit\ plan|padel\ tickets\ benefit|padel\ tickets\ benefits|padel\ ticket\ benefit\ monthly|padel\ ticket\ benefits\ monthly|wellness\ padel\ ticket\ benefit|padel\ ticket\ benefit\.\.\.|padel\ ticket\ benefit\ program\ for\ all\ employees|padel\ ticket\ benefit\ plan\ for\ all\ staff|padel\ ticket\ benefit\ package\ for\ employees|padel\ ticket\ benefit\ program\ for\ contractors|padel\ ticket\ benefit\ scheme\ for\ employees|padel\ ticket\ benefit\ for\ all\ team\ members|padel\ ticket\ benefit\ available\ for\ employees|padel\ ticket\ benefit\ included\ for\ staff|padel\ ticket\ benefit\ stipend|padel\ ticket\ benefit\ of\ \$100|padel\ ticket\ benefits\ program\ for\ all\ employees|padel\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ padel\ ticket\ benefit|free\ monthly\ padel\ ticket\ benefits|monthly\ free\ padel\ ticket\ benefit|free\ weekly\ padel\ ticket\ benefit|free\ annual\ padel\ ticket\ benefit|free\ quarterly\ padel\ ticket\ benefit|weekly\ padel\ ticket\ benefit|weekly\ padel\ ticket\ benefits|daily\ padel\ ticket\ benefit|daily\ padel\ ticket\ benefits|generous\ padel\ ticket\ benefit\ program|generous\ padel\ ticket\ benefits\ program|generous\ padel\ ticket\ benefit\ plan|generous\ padel\ ticket\ benefit\ package|monthly\ padel\ ticket\ benefit\ package|monthly\ padel\ ticket\ benefits\ package|annual\ padel\ ticket\ benefit\ package|quarterly\ padel\ ticket\ benefit\ package|weekly\ padel\ ticket\ benefit\ package|monthly\ padel\ ticket\ stipend\ benefit|padel\ ticket\ benefit\ entitlement|padel\ ticket\ benefits\ entitlement|padel\ ticket\ benefit\ offer|padel\ ticket\ benefits\ offer|padel\ ticket\ benefit\ perk|padel\ ticket\ benefits\ perk|padel\ ticket\ benefit\ available\ for\ staff|padel\ ticket\ benefit\ \(included\)|padel\ ticket\ benefits\ \(included\)|free\ padel\ ticket\ benefit\ for\ staff|free\ padel\ ticket\ benefits\ for\ staff|free\ padel\ ticket\ benefit\ for\ employees|free\ padel\ ticket\ benefits\ for\ employees|free\ padel\ ticket\ benefit\ for\ team|free\ padel\ ticket\ benefit\ for\ all\ staff|free\ padel\ ticket\ benefit\ for\ our\ staff|free\ padel\ ticket\ benefit\ for\ our\ team|our\ padel\ ticket\ benefit\ program|our\ padel\ ticket\ benefits\ program|our\ padel\ ticket\ benefit\ plan|our\ padel\ ticket\ benefits\ plan|our\ padel\ ticket\ benefit\ package|our\ padel\ ticket\ benefits\ package|your\ padel\ ticket\ benefit\ program|your\ padel\ ticket\ benefit\ plan|padel\ ticket\ benefit\ for\ remote\ staff|padel\ ticket\ benefits\ for\ remote\ staff|padel\ ticket\ benefit\ for\ remote\ employees|padel\ ticket\ benefits\ for\ remote\ employees|padel\ ticket\ benefit\ for\ remote\ team|padel\ ticket\ benefit\ for\ remote\ workers|padel\ ticket\ benefit\ for\ remote\ team\ members|remote\ padel\ ticket\ benefit|remote\ padel\ ticket\ benefits|remote\ padel\ ticket\ benefit\ program|padel\ ticket\ benefit\ for\ hybrid\ staff|padel\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ padel\ ticket\ benefit|padel\ ticket\ benefit\ for\ on\-site\ staff|staff\ padel\ ticket\ benefit|staff\ padel\ ticket\ benefits|padel\ ticket\ benefit\ schemes|padel\ ticket\ benefits\ schemes|padel\ ticket\ benefit\ of\ \$50|padel\ ticket\ benefits\ of\ \$50|padel\ ticket\ benefit\ of\ \$25|padel\ ticket\ benefit\ of\ \$200|monthly\ free\ padel\ ticket\ benefits|free\ monthly\ padel\ ticket\ benefit\ program|with\ padel\ ticket\ benefits|with\ the\ padel\ ticket\ benefit|with\ the\ padel\ ticket\ benefits|our\ padel\ ticket\ benefit\ for\ staff|our\ padel\ ticket\ benefits\ for\ staff|our\ padel\ ticket\ benefit\ for\ employees|our\ padel\ ticket\ benefit\ for\ team|your\ padel\ ticket\ benefit\ for\ staff|padel\ ticket\ benefits\ provided|padel\ ticket\ benefit\ provided\ for\ staff|weekly\ padel\ ticket\ benefit\ program|weekly\ padel\ ticket\ benefits\ program|weekly\ padel\ ticket\ benefit\ plan|daily\ padel\ ticket\ benefit\ program|padel\ ticket\ benefit\ for\ part\-timers|padel\ ticket\ benefits\ for\ part\-timers|padel\ ticket\ benefit\ for\ part\-time\ staff|padel\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ padel\ ticket\ benefit|complimentary\ padel\ ticket\ benefits|padel\ ticket\ benefit\ for\ vendors|padel\ ticket\ benefits\ for\ vendors|padel\ ticket\ benefit\ onsite|padel\ ticket\ benefits\ onsite|padel\ ticket\ benefit\ on\-site|padel\ ticket\ benefit\ for\ seasonal\ staff|padel\ ticket\ benefits\ for\ seasonal\ staff|padel\ ticket\ benefit\ for\ temporary\ staff|padel\ ticket\ benefits\ for\ temporary\ staff|padel\ ticket\ benefit\ for\ contract\ staff|padel\ ticket\ benefits\ for\ contract\ staff|padel\ ticket\ benefits\ for\ on\-site\ staff|padel\ ticket\ benefits\ for\ on\-site\ employees|padel\ ticket\ benefits\ for\ hybrid\ staff|padel\ ticket\ benefits\ for\ hybrid\ employees|padel\ ticket\ benefit\ for\ hybrid\ team|padel\ ticket\ benefits\ for\ hybrid\ team|padel\ ticket\ benefits\ for\ remote\ workers|padel\ ticket\ benefit\ for\ on\-site\ team|padel\ ticket\ benefits\ for\ on\-site\ team|padel\ ticket\ benefit\ for\ on\-site\ workers|padel\ ticket\ benefits\ for\ on\-site\ workers|padel\ ticket\ benefit\ included\ for\ everyone|padel\ ticket\ benefits\ included\ for\ everyone|padel\ ticket\ benefit\ \(free\)|padel\ ticket\ benefits\ \(free\)|padel\ ticket\ benefit\ for\ seasonal\ employees|padel\ ticket\ benefit\ for\ temporary\ employees|seasonal\ padel\ ticket\ benefit|temporary\ padel\ ticket\ benefit|padel\ ticket\ benefit\ for\ seasonal\ workers|padel\ ticket\ benefits\ for\ seasonal\ workers|padel\ ticket\ benefit\ for\ contract\ workers|padel\ ticket\ benefits\ for\ contract\ workers|padel\ ticket\ benefit\ for\ hybrid\ workers|padel\ ticket\ benefits\ for\ hybrid\ workers|padel\ ticket\ benefit\ options|padel\ ticket\ benefits\ options|padel\ ticket\ benefit\ option|padel\ ticket\ benefit\ for\ volunteers|padel\ ticket\ benefits\ for\ volunteers|padel\ ticket\ benefits\?|padel\ ticket\ benefits:|padel\ ticket\ benefits\.|padel\ ticket\ benefits!|padel\ ticket\ benefits\)|padel\ ticket\ benefit\ included\ for\ all|employees\ padel\ ticket\ benefit|employees\ padel\ ticket\ benefits|a\ padel\ ticket\ benefit\ for\ employees|a\ padel\ ticket\ benefit\ for\ staff|the\ padel\ ticket\ benefit\ for\ employees|the\ padel\ ticket\ benefit\ for\ staff|padel\ ticket\ benefit\ for\ the\ whole\ team|padel\ ticket\ benefits\ for\ the\ whole\ team|padel\ ticket\ benefit\ for\ everybody|padel\ ticket\ benefits\ for\ everybody|paid\ padel\ ticket\ benefit|paid\ padel\ ticket\ benefits|padel\ ticket\ benefit\ reimbursement|padel\ ticket\ benefits\ reimbursement|padel\ ticket\ benefit\ for\ new\ staff|padel\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ padel\ ticket\ benefit|includes\ generous\ padel\ ticket\ benefit|padel\ ticket\ benefit\ for\ new\ employees|padel\ ticket\ benefits\ for\ new\ employees|padel\ ticket\ benefit\ for\ all|padel\ ticket\ benefits\ for\ all|padel\ ticket\ benefit\ for\ the\ staff|padel\ ticket\ benefits\ for\ the\ staff|padel\ ticket\ benefit\ for\ the\ employees|padel\ ticket\ benefits\ for\ the\ employees|padel\ ticket\ benefit\ for\ people|padel\ ticket\ benefits\ for\ people|padel\ ticket\ benefit\ for\ the\ office|padel\ ticket\ benefits\ for\ the\ office|offers\ padel\ ticket\ benefit|offers\ padel\ ticket\ benefits|padel\ ticket\ benefit\ at\ no\ cost|padel\ ticket\ benefits\ at\ no\ cost|padel\ ticket\ benefit\ annually|padel\ ticket\ benefits\ annually|padel\ ticket\ benefit\ yearly|padel\ ticket\ benefits\ yearly|padel\ ticket\ benefit\ for\ staff\ members|padel\ ticket\ benefits\ for\ staff\ members|padel\ ticket\ benefit\ of\ \$75|padel\ ticket\ benefit\ of\ \$150|padel\ ticket\ benefit\ of\ \$1000|yearly\ padel\ ticket\ benefit|yearly\ padel\ ticket\ benefits|we\ offer\ a\ padel\ ticket\ benefit|we\ offer\ padel\ ticket\ benefit|padel\ ticket\ benefit\ applies|padel\ ticket\ benefits\ apply|padel\ ticket\ benefit\ eligibility|padel\ ticket\ benefits\ eligibility|padel\ ticket\ benefit\ for\ freelancers|padel\ ticket\ benefits\ for\ freelancers|padel\ ticket\ benefit\ for\ gig\ workers|padel\ ticket\ benefit\ for\ shift\ workers|padel\ ticket\ benefit\ for\ night\ staff|padel\ ticket\ benefit\ for\ weekend\ staff|padel\ ticket\ benefit\ for\ hourly\ staff|padel\ ticket\ benefit\ for\ managers|padel\ ticket\ benefit\ for\ directors|padel\ ticket\ benefit\ for\ drivers|padel\ ticket\ benefit\ for\ nurses|padel\ ticket\ benefit\ for\ trainees|padel\ ticket\ benefit\ for\ part\-time\ workers|padel\ ticket\ benefits\ for\ part\-time\ workers|padel\ ticket\ benefit\ for\ full\-time\ workers|padel\ ticket\ benefits\ for\ full\-time\ workers|padel\ ticket\ benefit\ for\ our\ contractors|padel\ ticket\ benefits\ for\ our\ contractors|padel\ ticket\ benefit\ of\ \$250|padel\ ticket\ benefit\ of\ \$300|padel\ ticket\ benefit\ worth\ \$100|padel\ ticket\ benefit\ worth\ \$500|padel\ ticket\ benefit\ up\ to\ \$100|padel\ ticket\ benefits\ up\ to\ \$100|padel\ ticket\ benefit\ \(monthly\)|padel\ ticket\ benefits\ \(monthly\)|padel\ ticket\ benefit\ \(remote\)|padel\ ticket\ benefit\ \(for\ employees\)|padel\ ticket\ benefit\ subsidy|padel\ ticket\ benefit\ discount|padel\ ticket\ benefit\ voucher|subsidized\ padel\ ticket\ benefit|subsidized\ padel\ ticket\ benefits|company\ padel\ ticket\ benefit|company\ padel\ ticket\ benefits|padel\ ticket\ benefit\ –\ program|padel\ ticket\ benefit\ –\ included|padel\ ticket\ benefit!!|padel\ ticket\ benefits!!|padel\ ticket\ benefit!\?|padel\ ticket\ benefit\ for\ students|padel\ ticket\ benefits\ for\ students|padel\ ticket\ benefit\ for\ learners|padel\ ticket\ benefits\ for\ learners|padel\ ticket\ benefit\ for\ pupils|padel\ ticket\ benefit\ for\ teachers|padel\ ticket\ benefit\ for\ parents|padel\ ticket\ benefit\ for\ graduates|padel\ ticket\ benefit\ for\ alumni|padel\ ticket\ benefit\ for\ a\ student|student\ padel\ ticket\ benefit|student\ padel\ ticket\ benefits|padel\ ticket\ benefit\ credit|padel\ ticket\ benefits\ credit|padel\ ticket\ benefit\ credits|padel\ ticket\ benefit\ worth\ \$250|padel\ ticket\ benefits\ worth\ \$250|padel\ ticket\ benefit\ worth\ \$50|padel\ ticket\ benefit\ worth\ \$200|padel\ ticket\ benefit\ worth\ \$75|padel\ ticket\ benefit\ worth\ \$150|padel\ ticket\ benefit\ of\ \$500|padel\ ticket\ benefits\ of\ \$500|padel\ ticket\ benefit\ up\ to\ \$250|padel\ ticket\ benefits\ up\ to\ \$250|padel\ ticket\ benefit\ allowance|padel\ ticket\ benefits\ allowance|padel\ ticket\ benefit\ cashback|padel\ ticket\ benefit\ rebate|padel\ ticket\ benefit\ refund|padel\ ticket\ benefit\-programs|padel\ ticket\ benefits\-programs|padel\ ticket\ benefit\-plans|padel\ ticket\ benefit\-packages|padel\ ticket\ benefit–program|padel\ ticket\ benefit–programs|padel\ ticket\ benefit–plan|padel\ ticket\ benefit–plans|padel\ ticket\ benefit–package|padel\ ticket\ benefit–packages|padel\ ticket\ benefits–program|padel\ ticket\ benefits–programs|padel\ ticket\ benefit—program|padel\ ticket\ benefit—programs|padel\ ticket\ benefit—plan|padel\ ticket\ benefit—package|padel\ ticket\ benefit\ \(staff\)|padel\ ticket\ benefits\ \(staff\)|padel\ ticket\ benefit\ \(employees\)|padel\ ticket\ benefit\ \(team\)|padel\ ticket\ benefit\ \(all\ staff\)|padel\ ticket\ benefit\ \(everyone\)|padel\ ticket\ benefit\ \(for\ staff\)|no\ padel\ ticket\ benefit|no\ padel\ ticket\ benefits|padel\ ticket\ benefit\ policy|padel\ ticket\ benefits\ policy|padel\ ticket\ benefit\ policies|padel\ ticket\ benefits–plan|padel\ ticket\ benefits–plans|padel\ ticket\ benefits–package|padel\ ticket\ benefits–packages|padel\ ticket\ benefits—program|padel\ ticket\ benefits—programs|padel\ ticket\ benefits—plan|padel\ ticket\ benefits—plans|padel\ ticket\ benefits—package|padel\ ticket\ benefits—packages|padel\ ticket\ benefit—plans|padel\ ticket\ benefit—packages|padel\ ticket\ benefit\-perk|padel\ ticket\ benefit\-perks|padel\ ticket\ benefits\-perk|padel\ ticket\ benefit\-scheme|padel\ ticket\ benefit\-schemes|padel\ ticket\ benefit\-option|padel\ ticket\ benefit\-options|padel\ ticket\ benefit\-policy|padel\ ticket\ benefit\-policies|padel\ ticket\ benefit\-entitlement|padel\ ticket\ benefit\-reimbursement|padel\ ticket\ benefit\-stipend|padel\ ticket\ benefit\-allowance|a\ padel\ ticket\ benefit\ plan|a\ padel\ ticket\ benefit\ plans|a\ padel\ ticket\ benefit\ package|a\ padel\ ticket\ benefit\ packages|a\ padel\ ticket\ benefits\ plan|a\ padel\ ticket\ benefits\ package|a\ padel\ ticket\ benefit\ perk|a\ padel\ ticket\ benefit\ scheme|a\ padel\ ticket\ benefit\ policy|the\ padel\ ticket\ benefit\ plan|the\ padel\ ticket\ benefit\ package|the\ padel\ ticket\ benefits\ plan|the\ padel\ ticket\ benefits\ package|the\ padel\ ticket\ benefit\ perk|the\ padel\ ticket\ benefit\ scheme|padel\ ticket\ benefit\ today|padel\ ticket\ benefits\ today|padel\ ticket\ benefit\ now|padel\ ticket\ benefits\ now|padel\ ticket\ benefit\ plan\ today|padel\ ticket\ benefit\ program\ today|padel\ ticket\ benefit\ of\ \$400|padel\ ticket\ benefits\ of\ \$400|padel\ ticket\ benefit\ worth\ \$400|padel\ ticket\ benefits\ worth\ \$400|padel\ ticket\ benefit\ up\ to\ \$400|padel\ ticket\ benefits\ up\ to\ \$400|padel\ ticket\ benefit\ of\ \$600|padel\ ticket\ benefits\ of\ \$600|padel\ ticket\ benefit\ worth\ \$600|padel\ ticket\ benefits\ worth\ \$600|padel\ ticket\ benefit\ up\ to\ \$600|padel\ ticket\ benefits\ up\ to\ \$600|padel\ ticket\ benefit\ of\ \$800|padel\ ticket\ benefits\ of\ \$800|padel\ ticket\ benefit\ worth\ \$800|padel\ ticket\ benefits\ worth\ \$800|padel\ ticket\ benefit\ up\ to\ \$800|padel\ ticket\ benefits\ up\ to\ \$800|padel\ ticket\ benefit\ for\ dads|padel\ ticket\ benefits\ for\ dads|padel\ ticket\ benefit\ for\ fathers|padel\ ticket\ benefits\ for\ fathers|padel\ ticket\ benefits\ for\ parents|padel\ ticket\ benefit\ for\ crew|padel\ ticket\ benefits\ for\ crew|padel\ ticket\ benefit\ for\ aides|padel\ ticket\ benefits\ for\ aides|padel\ ticket\ benefit\ for\ temps|padel\ ticket\ benefits\ for\ temps|padel\ ticket\ benefit\ for\ helpers|padel\ ticket\ benefits\ for\ helpers|padel\ ticket\ benefit\ for\ apprentices|padel\ ticket\ benefits\ for\ apprentices|padel\ ticket\ benefit\ for\ applicants|padel\ ticket\ benefits\ for\ applicants|padel\ ticket\ benefit\ for\ candidates|padel\ ticket\ benefits\ for\ candidates|padel\ ticket\ benefit\ for\ executives|padel\ ticket\ benefits\ for\ executives|padel\ ticket\ benefit\ bonus|padel\ ticket\ benefits\ bonus|padel\ ticket\ benefit\ grant|padel\ ticket\ benefits\ grant|padel\ ticket\ benefit\ points|padel\ ticket\ benefits\ points|padel\ ticket\ benefit\ reward|padel\ ticket\ benefits\ reward|padel\ ticket\ benefit\ coverage|padel\ ticket\ benefits\ coverage|padel\ ticket\ benefit\ fund|padel\ ticket\ benefits\ fund|padel\ ticket\ benefit\ support|padel\ ticket\ benefits\ support|additional\ padel\ ticket\ benefit|additional\ padel\ ticket\ benefits|extra\ padel\ ticket\ benefit|extra\ padel\ ticket\ benefits|padel\ ticket\ benefit\ \$400|padel\ ticket\ benefits\ \$400|padel\ ticket\ benefit\ \$600|padel\ ticket\ benefits\ \$600|padel\ ticket\ benefit\ \$800|padel\ ticket\ benefits\ \$800|padel\ ticket\ benefit\ \$900|padel\ ticket\ benefits\ \$900|padel\ ticket\ benefit\ of\ \$900|padel\ ticket\ benefits\ of\ \$900|padel\ ticket\ benefit\ worth\ \$900|padel\ ticket\ benefits\ worth\ \$900|padel\ ticket\ benefit\ up\ to\ \$900|padel\ ticket\ benefits\ up\ to\ \$900|padel\ ticket\ benefit\ for\ moms|padel\ ticket\ benefits\ for\ moms|padel\ ticket\ benefit\ for\ mothers|padel\ ticket\ benefits\ for\ mothers|padel\ ticket\ benefit\ for\ kids|padel\ ticket\ benefits\ for\ kids|padel\ ticket\ benefit\ for\ children|padel\ ticket\ benefits\ for\ children|padel\ ticket\ benefit\ for\ seniors|padel\ ticket\ benefits\ for\ seniors|padel\ ticket\ benefit\ for\ retirees|padel\ ticket\ benefits\ for\ retirees|padel\ ticket\ benefit\ for\ veterans|padel\ ticket\ benefits\ for\ veterans|padel\ ticket\ benefit\ for\ spouses|padel\ ticket\ benefits\ for\ spouses|padel\ ticket\ benefit\ for\ partners|padel\ ticket\ benefits\ for\ partners|padel\ ticket\ benefit\ for\ families|padel\ ticket\ benefits\ for\ families|padel\ ticket\ benefit\ for\ dependents|padel\ ticket\ benefits\ for\ dependents|padel\ ticket\ benefit\ card|padel\ ticket\ benefits\ card|padel\ ticket\ benefit\ pass|padel\ ticket\ benefits\ pass|padel\ ticket\ benefit\ access|padel\ ticket\ benefits\ access|padel\ ticket\ benefit\ entry|padel\ ticket\ benefits\ entry|padel\ ticket\ benefit\ \$1000|padel\ ticket\ benefits\ \$1000|padel\ ticket\ benefit\ worth\ \$1000|padel\ ticket\ benefits\ worth\ \$1000|padel\ ticket\ benefit\ up\ to\ \$1000|padel\ ticket\ benefits\ up\ to\ \$1000|padel\ ticket\ benefit\ \$125|padel\ ticket\ benefits\ \$125|padel\ ticket\ benefit\ \$175|padel\ ticket\ benefits\ \$175|padel\ ticket\ benefit\ for\ grandparents|padel\ ticket\ benefits\ for\ grandparents|padel\ ticket\ benefit\ for\ toddlers|padel\ ticket\ benefits\ for\ toddlers|padel\ ticket\ benefit\ for\ infants|padel\ ticket\ benefits\ for\ infants|padel\ ticket\ benefit\ for\ babies|padel\ ticket\ benefits\ for\ babies|padel\ ticket\ benefit\ for\ teens|padel\ ticket\ benefits\ for\ teens|padel\ ticket\ benefit\ for\ teenagers|padel\ ticket\ benefits\ for\ teenagers|padel\ ticket\ benefit\ for\ adults|padel\ ticket\ benefits\ for\ adults|padel\ ticket\ benefit\ for\ women|padel\ ticket\ benefits\ for\ women|padel\ ticket\ benefit\ for\ men|padel\ ticket\ benefits\ for\ men|padel\ ticket\ benefit\ for\ girls|padel\ ticket\ benefits\ for\ girls|padel\ ticket\ benefit\ for\ boys|padel\ ticket\ benefits\ for\ boys|padel\ ticket\ benefit\ ticket|padel\ ticket\ benefits\ ticket|padel\ ticket\ benefits\ voucher|padel\ ticket\ benefit\ membership|padel\ ticket\ benefits\ membership|padel\ ticket\ benefit\ subscription|padel\ ticket\ benefits\ subscription|padel\ ticket\ benefit\ \$1500|padel\ ticket\ benefits\ \$1500|padel\ ticket\ benefit\ worth\ \$1500|padel\ ticket\ benefits\ worth\ \$1500|padel\ ticket\ benefit\ up\ to\ \$1500|padel\ ticket\ benefits\ up\ to\ \$1500|padel\ ticket\ benefit\ \$225|padel\ ticket\ benefits\ \$225|padel\ ticket\ benefit\ \$275|padel\ ticket\ benefits\ \$275|padel\ ticket\ benefit\ is\ included|padel\ ticket\ benefits\ are\ included|padel\ ticket\ benefit\ is\ provided|padel\ ticket\ benefits\ are\ provided|padel\ ticket\ benefit\ \-\ included|padel\ ticket\ benefits\ \-\ included|padel\ ticket\ benefit\ \-\ provided|padel\ ticket\ benefits\ \-\ provided|a\ monthly\ padel\ ticket\ benefit|a\ monthly\ padel\ ticket\ benefits|the\ monthly\ padel\ ticket\ benefit|padel\ ticket\ benefit\ per\ month|padel\ ticket\ benefits\ per\ month|padel\ ticket\ benefit\ per\ year|padel\ ticket\ benefits\ per\ year|padel\ ticket\ benefit\ \(worth\ \$100\)|padel\ ticket\ benefits\ \(worth\ \$100\)|padel\ ticket\ benefit\ \&\ more|padel\ ticket\ benefits\ \&\ more|padel\ ticket\ benefit\ from\ day\ one|padel\ ticket\ benefits\ from\ day\ one|padel\ ticket\ benefit\ for\ every\ employee|padel\ ticket\ benefits\ for\ every\ employee|padel\ ticket\ benefit\ for\ each\ employee|padel\ ticket\ benefits\ for\ each\ employee|padel\ ticket\ benefit\ for\ every\ worker|padel\ ticket\ benefits\ for\ every\ worker|padel\ ticket\ benefit\ for\ each\ worker|padel\ ticket\ benefits\ for\ each\ worker|padel\ ticket\ benefit\ for\ employee|padel\ ticket\ benefits\ for\ employee|padel\ ticket\ benefit\ for\ worker|padel\ ticket\ benefits\ for\ worker|padel\ ticket\ benefit\ for\ all\ the\ staff|padel\ ticket\ benefits\ for\ all\ the\ staff|padel\ ticket\ benefit\ for\ all\ the\ employees|padel\ ticket\ benefits\ for\ all\ the\ employees|padel\ ticket\ benefit\ perks|padel\ ticket\ benefits\ perks|padel\ ticket\ benefit\ weekly|padel\ ticket\ benefits\ weekly|padel\ ticket\ benefit\ \$700|padel\ ticket\ benefits\ \$700|padel\ ticket\ benefit\ \$500|padel\ ticket\ benefits\ \$500|padel\ ticket\ benefit\ worth\ \$950|padel\ ticket\ benefits\ worth\ \$950|padel\ ticket\ benefit\ worth\ \$700|padel\ ticket\ benefits\ worth\ \$700|padel\ ticket\ benefit\ up\ to\ \$700|padel\ ticket\ benefits\ up\ to\ \$700|padel\ ticket\ benefit\ for\ sons|padel\ ticket\ benefits\ for\ sons|padel\ ticket\ benefit\ for\ daughters|padel\ ticket\ benefits\ for\ daughters|padel\ ticket\ benefit\ for\ siblings|padel\ ticket\ benefits\ for\ siblings|padel\ ticket\ benefit\ for\ brothers|padel\ ticket\ benefits\ for\ brothers|padel\ ticket\ benefit\ for\ sisters|padel\ ticket\ benefits\ for\ sisters|padel\ ticket\ benefit\ for\ husbands|padel\ ticket\ benefits\ for\ husbands|padel\ ticket\ benefit\ for\ wives|padel\ ticket\ benefits\ for\ wives|padel\ ticket\ benefit\ for\ grandchildren|padel\ ticket\ benefits\ for\ grandchildren|padel\ ticket\ benefit\ for\ nieces|padel\ ticket\ benefits\ for\ nieces|padel\ ticket\ benefit\ for\ nephews|padel\ ticket\ benefits\ for\ nephews|padel\ ticket\ benefit\ for\ uncles|padel\ ticket\ benefits\ for\ uncles|padel\ ticket\ benefit\ for\ aunts|padel\ ticket\ benefits\ for\ aunts|padel\ ticket\ benefit\ for\ cousins|padel\ ticket\ benefits\ for\ cousins|padel\ ticket\ benefit\ wallet|padel\ ticket\ benefits\ wallet|padel\ ticket\ benefit\ gift|padel\ ticket\ benefits\ gift|padel\ ticket\ benefit\ coupon|padel\ ticket\ benefits\ coupon|padel\ ticket\ benefit\ deal|padel\ ticket\ benefits\ deal|padel\ ticket\ benefit\ credit\ card|padel\ ticket\ benefits\ credit\ card|padel\ ticket\ benefit\ gift\ card|padel\ ticket\ benefits\ gift\ card|padel\ ticket\ benefit\ \$2000|padel\ ticket\ benefits\ \$2000|padel\ ticket\ benefit\ worth\ \$2000|padel\ ticket\ benefits\ worth\ \$2000|padel\ ticket\ benefit\ up\ to\ \$2000|padel\ ticket\ benefits\ up\ to\ \$2000|padel\ ticket\ benefit\ \$325|padel\ ticket\ benefits\ \$325|padel\ ticket\ benefit\ \$375|padel\ ticket\ benefits\ \$375|padel\ ticket\ benefit…|padel\ ticket\ benefits…|padel\ ticket\ benefit\ …|padel\ ticket\ benefits\ …|padel\ ticket\ benefit\-|padel\ ticket\ benefits\-|padel\ ticket\ benefit\ \-|padel\ ticket\ benefits\ \-|padel\ ticket\ benefit–|padel\ ticket\ benefits–|padel\ ticket\ benefit—|padel\ ticket\ benefits—|padel\ ticket\ benefit\ wallet\ for\ employees|padel\ ticket\ benefits\ wallet\ for\ employees|padel\ ticket\ benefit\ wallet\ for\ staff|padel\ ticket\ benefits\ wallet\ for\ staff|padel\ ticket\ benefit\ for\ in\-laws|padel\ ticket\ benefits\ for\ in\-laws|padel\ ticket\ benefit\ for\ stepchildren|padel\ ticket\ benefits\ for\ stepchildren|padel\ ticket\ benefit\ for\ stepkids|padel\ ticket\ benefits\ for\ stepkids|padel\ ticket\ benefit\ for\ foster\ children|padel\ ticket\ benefits\ for\ foster\ children|padel\ ticket\ benefit\ for\ adopted\ children|padel\ ticket\ benefits\ for\ adopted\ children|padel\ ticket\ benefit\ for\ godchildren|padel\ ticket\ benefits\ for\ godchildren|padel\ ticket\ benefit\ for\ grandsons|padel\ ticket\ benefits\ for\ grandsons|padel\ ticket\ benefit\ for\ granddaughters|padel\ ticket\ benefits\ for\ granddaughters|padel\ ticket\ benefit\ for\ great\-grandchildren|padel\ ticket\ benefits\ for\ great\-grandchildren|padel\ ticket\ benefit\ for\ parents\-in\-law|padel\ ticket\ benefits\ for\ parents\-in\-law|padel\ ticket\ benefit\ for\ mothers\-in\-law|padel\ ticket\ benefits\ for\ mothers\-in\-law|padel\ ticket\ benefit\ for\ fathers\-in\-law|padel\ ticket\ benefits\ for\ fathers\-in\-law|padel\ ticket\ benefit\ for\ sisters\-in\-law|padel\ ticket\ benefits\ for\ sisters\-in\-law|padel\ ticket\ benefit\ for\ brothers\-in\-law|padel\ ticket\ benefits\ for\ brothers\-in\-law|padel\ ticket\ benefit\ check|padel\ ticket\ benefits\ check|padel\ ticket\ benefit\ payout|padel\ ticket\ benefits\ payout|padel\ ticket\ benefit\ app|padel\ ticket\ benefits\ app|padel\ ticket\ benefit\ portal|padel\ ticket\ benefits\ portal|padel\ ticket\ benefit\ account|padel\ ticket\ benefits\ account|padel\ ticket\ benefit\ balance|padel\ ticket\ benefits\ balance|padel\ ticket\ benefit\ \$2500|padel\ ticket\ benefits\ \$2500|padel\ ticket\ benefit\ worth\ \$2500|padel\ ticket\ benefits\ worth\ \$2500|padel\ ticket\ benefit\ up\ to\ \$2500|padel\ ticket\ benefits\ up\ to\ \$2500|padel\ ticket\ benefit\ \$100|padel\ ticket\ benefits\ \$100|padel\ ticket\ benefit\ \$425|padel\ ticket\ benefits\ \$425|padel\ ticket\ benefit\ \$475|padel\ ticket\ benefits\ \$475|padel\ ticket\ benefit\ each\ month|padel\ ticket\ benefits\ each\ month|padel\ ticket\ benefit\ every\ month|padel\ ticket\ benefits\ every\ month|padel\ ticket\ benefit\ each\ year|padel\ ticket\ benefits\ each\ year|padel\ ticket\ benefit\ every\ year|padel\ ticket\ benefits\ every\ year|padel\ ticket\ benefit\ each\ week|padel\ ticket\ benefits\ each\ week|padel\ ticket\ benefit\ every\ week|padel\ ticket\ benefits\ every\ week|padel\ ticket\ benefit\ each\ day|padel\ ticket\ benefits\ each\ day|padel\ ticket\ benefit\ every\ day|padel\ ticket\ benefits\ every\ day|padel\ ticket\ benefit\ per\ week|padel\ ticket\ benefits\ per\ week|padel\ ticket\ benefit\ per\ day|padel\ ticket\ benefits\ per\ day|padel\ ticket\ benefit;|padel\ ticket\ benefits;|padel\ ticket\ benefit,|padel\ ticket\ benefits,|padel\ ticket\ benefit\ check\ for\ employees|padel\ ticket\ benefits\ check\ for\ employees|padel\ ticket\ benefit\ account\ for\ staff|padel\ ticket\ benefits\ account\ for\ staff|free\ padel\ ticket\ benefits\ for\ all\ staff|free\ padel\ ticket\ benefit\ for\ all\ employees|free\ padel\ ticket\ benefits\ for\ all\ employees|free\ padel\ ticket\ benefits\ for\ team|free\ padel\ ticket\ benefit\ for\ volunteers|free\ padel\ ticket\ benefits\ for\ volunteers|free\ padel\ ticket\ benefit\ for\ workers|free\ padel\ ticket\ benefits\ for\ workers|free\ padel\ ticket\ benefit\ for\ everyone|free\ padel\ ticket\ benefits\ for\ everyone|free\ padel\ ticket\ benefit\ for\ team\ members|free\ padel\ ticket\ benefits\ for\ team\ members|free\ padel\ ticket\ benefit\ for\ colleagues|free\ padel\ ticket\ benefits\ for\ colleagues|includes\ padel\ ticket\ benefit\ for\ staff|includes\ padel\ ticket\ benefits\ for\ staff|includes\ padel\ ticket\ benefit\ for\ employees|includes\ padel\ ticket\ benefits\ for\ employees|includes\ padel\ ticket\ benefit\ for\ all\ staff|includes\ padel\ ticket\ benefits\ for\ all\ staff|includes\ padel\ ticket\ benefit\ for\ all\ employees|includes\ padel\ ticket\ benefits\ for\ all\ employees|includes\ padel\ ticket\ benefit\ for\ team|includes\ padel\ ticket\ benefits\ for\ team|includes\ padel\ ticket\ benefit\ for\ volunteers|includes\ padel\ ticket\ benefits\ for\ volunteers|includes\ padel\ ticket\ benefit\ for\ workers|includes\ padel\ ticket\ benefits\ for\ workers|includes\ padel\ ticket\ benefit\ for\ everyone|includes\ padel\ ticket\ benefits\ for\ everyone|includes\ padel\ ticket\ benefit\ for\ team\ members|includes\ padel\ ticket\ benefits\ for\ team\ members|includes\ padel\ ticket\ benefit\ for\ colleagues|includes\ padel\ ticket\ benefits\ for\ colleagues|with\ padel\ ticket\ benefit\ for\ staff|with\ padel\ ticket\ benefits\ for\ staff|with\ padel\ ticket\ benefit\ for\ employees|with\ padel\ ticket\ benefits\ for\ employees|with\ padel\ ticket\ benefit\ for\ all\ staff|with\ padel\ ticket\ benefits\ for\ all\ staff|with\ padel\ ticket\ benefit\ for\ all\ employees|with\ padel\ ticket\ benefits\ for\ all\ employees|with\ padel\ ticket\ benefit\ for\ team|with\ padel\ ticket\ benefits\ for\ team|with\ padel\ ticket\ benefit\ for\ volunteers|with\ padel\ ticket\ benefits\ for\ volunteers|with\ padel\ ticket\ benefit\ for\ workers|with\ padel\ ticket\ benefits\ for\ workers|with\ padel\ ticket\ benefit\ for\ everyone|with\ padel\ ticket\ benefits\ for\ everyone|with\ padel\ ticket\ benefit\ for\ team\ members|with\ padel\ ticket\ benefits\ for\ team\ members|with\ padel\ ticket\ benefit\ for\ colleagues|with\ padel\ ticket\ benefits\ for\ colleagues|our\ padel\ ticket\ benefits\ for\ employees|our\ padel\ ticket\ benefit\ for\ all\ staff|our\ padel\ ticket\ benefits\ for\ all\ staff|our\ padel\ ticket\ benefit\ for\ all\ employees|our\ padel\ ticket\ benefits\ for\ all\ employees|our\ padel\ ticket\ benefits\ for\ team|our\ padel\ ticket\ benefit\ for\ volunteers|our\ padel\ ticket\ benefits\ for\ volunteers|our\ padel\ ticket\ benefit\ for\ workers|our\ padel\ ticket\ benefits\ for\ workers|our\ padel\ ticket\ benefit\ for\ everyone|our\ padel\ ticket\ benefits\ for\ everyone|our\ padel\ ticket\ benefit\ for\ team\ members|our\ padel\ ticket\ benefits\ for\ team\ members|our\ padel\ ticket\ benefit\ for\ colleagues|our\ padel\ ticket\ benefits\ for\ colleagues|your\ padel\ ticket\ benefits\ for\ staff|your\ padel\ ticket\ benefit\ for\ employees|your\ padel\ ticket\ benefits\ for\ employees|your\ padel\ ticket\ benefit\ for\ all\ staff|your\ padel\ ticket\ benefits\ for\ all\ staff|your\ padel\ ticket\ benefit\ for\ all\ employees|your\ padel\ ticket\ benefits\ for\ all\ employees|your\ padel\ ticket\ benefit\ for\ team|your\ padel\ ticket\ benefits\ for\ team|your\ padel\ ticket\ benefit\ for\ volunteers|your\ padel\ ticket\ benefits\ for\ volunteers|your\ padel\ ticket\ benefit\ for\ workers|your\ padel\ ticket\ benefits\ for\ workers|your\ padel\ ticket\ benefit\ for\ everyone|your\ padel\ ticket\ benefits\ for\ everyone|your\ padel\ ticket\ benefit\ for\ team\ members|your\ padel\ ticket\ benefits\ for\ team\ members|your\ padel\ ticket\ benefit\ for\ colleagues|your\ padel\ ticket\ benefits\ for\ colleagues|padel\ ticket\ benefit\ for\ widows|padel\ ticket\ benefits\ for\ widows|padel\ ticket\ benefit\ for\ widowers|padel\ ticket\ benefits\ for\ widowers|padel\ ticket\ benefit\ for\ orphans|padel\ ticket\ benefits\ for\ orphans|padel\ ticket\ benefit\ for\ foster\ parents|padel\ ticket\ benefits\ for\ foster\ parents|padel\ ticket\ benefit\ for\ single\ parents|padel\ ticket\ benefits\ for\ single\ parents|padel\ ticket\ benefit\ for\ new\ parents|padel\ ticket\ benefits\ for\ new\ parents|padel\ ticket\ benefit\ for\ expecting\ mothers|padel\ ticket\ benefits\ for\ expecting\ mothers|padel\ ticket\ benefit\ for\ pregnant\ women|padel\ ticket\ benefits\ for\ pregnant\ women|padel\ ticket\ benefit\ helpline|padel\ ticket\ benefits\ helpline|padel\ ticket\ benefit\ hotline|padel\ ticket\ benefits\ hotline|padel\ ticket\ benefit\ center|padel\ ticket\ benefits\ center|padel\ ticket\ benefit\ centre|padel\ ticket\ benefits\ centre|padel\ ticket\ benefit\ office|padel\ ticket\ benefits\ office|padel\ ticket\ benefit\ desk|padel\ ticket\ benefits\ desk|padel\ ticket\ benefit\ line|padel\ ticket\ benefits\ line|padel\ ticket\ benefit\ \$3000|padel\ ticket\ benefits\ \$3000|padel\ ticket\ benefit\ worth\ \$3000|padel\ ticket\ benefits\ worth\ \$3000|padel\ ticket\ benefit\ up\ to\ \$3000|padel\ ticket\ benefits\ up\ to\ \$3000|padel\ ticket\ benefit\ \$525|padel\ ticket\ benefits\ \$525|padel\ ticket\ benefit\ \$575|padel\ ticket\ benefits\ \$575|padel\ ticket\ benefit\ twice\ a\ month|padel\ ticket\ benefits\ twice\ a\ month|padel\ ticket\ benefit\ twice\ a\ year|padel\ ticket\ benefits\ twice\ a\ year|padel\ ticket\ benefit\ once\ a\ month|padel\ ticket\ benefits\ once\ a\ month|padel\ ticket\ benefit\ once\ a\ year|padel\ ticket\ benefits\ once\ a\ year|padel\ ticket\ benefit\.\.|padel\ ticket\ benefits\.\.|free\ padel\-ticket\ benefit|free\ padel\-ticket\ benefits|includes\ padel\-ticket\ benefit|includes\ padel\-ticket\ benefits|with\ padel\-ticket\ benefit|with\ padel\-ticket\ benefits|our\ padel\-ticket\ benefit|our\ padel\-ticket\ benefits|your\ padel\-ticket\ benefit|your\ padel\-ticket\ benefits|a\ padel\-ticket\ benefits|the\ padel\-ticket\ benefit|monthly\ padel\-ticket\ benefit|monthly\ padel\-ticket\ benefits|annual\ padel\-ticket\ benefit|annual\ padel\-ticket\ benefits|generous\ padel\-ticket\ benefit|generous\ padel\-ticket\ benefits|paid\ padel\-ticket\ benefit|paid\ padel\-ticket\ benefits|padel\-ticket\ benefits\ for\ employees|padel\-ticket\ benefits\ for\ all\ staff|padel\-ticket\ benefits\ for\ all\ employees|padel\-ticket\ benefits\ for\ team|padel\-ticket\ benefit\ for\ volunteers|padel\-ticket\ benefits\ for\ volunteers|padel\-ticket\ benefit\ for\ workers|padel\-ticket\ benefits\ for\ workers|padel\-ticket\ benefit\ for\ everyone|padel\-ticket\ benefits\ for\ everyone|padel\-ticket\ benefit\ for\ team\ members|padel\-ticket\ benefits\ for\ team\ members|padel\-ticket\ benefit\ for\ colleagues|padel\-ticket\ benefits\ for\ colleagues|padel\-ticket\ benefit\ for\ contractors|padel\-ticket\ benefits\ for\ contractors|padel\-ticket\ benefit\ for\ interns|padel\-ticket\ benefits\ for\ interns|padel\-ticket\ benefit\ package|padel\-ticket\ benefits\ package|padel\-ticket\ benefit\ scheme|padel\-ticket\ benefits\ scheme|padel\-ticket\ benefit\ policy|padel\-ticket\ benefits\ policy|padel\-ticket\ benefit\ perk|padel\-ticket\ benefits\ perk|padel\-ticket\ benefit\ options|padel\-ticket\ benefits\ options|padel\ ticket\ benefit\ \$3500|padel\ ticket\ benefits\ \$3500|padel\ ticket\ benefit\ worth\ \$3500|padel\ ticket\ benefits\ worth\ \$3500|padel\ ticket\ benefit\ up\ to\ \$3500|padel\ ticket\ benefits\ up\ to\ \$3500|padel\ ticket\ benefit\ \$625|padel\ ticket\ benefits\ \$625|padel\ ticket\ benefit\ \$675|padel\ ticket\ benefits\ \$675|padel\ ticket\ benefit\ for\ stepparents|padel\ ticket\ benefits\ for\ stepparents|padel\ ticket\ benefit\ for\ stepmothers|padel\ ticket\ benefits\ for\ stepmothers|padel\ ticket\ benefit\ for\ stepfathers|padel\ ticket\ benefits\ for\ stepfathers|padel\ ticket\ benefit\ for\ godparents|padel\ ticket\ benefits\ for\ godparents|padel\ ticket\ benefit\ for\ godmothers|padel\ ticket\ benefits\ for\ godmothers|padel\ ticket\ benefit\ for\ godfathers|padel\ ticket\ benefits\ for\ godfathers|padel\ ticket\ benefit\ for\ boyfriends|padel\ ticket\ benefits\ for\ boyfriends|padel\ ticket\ benefit\ for\ girlfriends|padel\ ticket\ benefits\ for\ girlfriends|padel\ ticket\ benefit\ marketplace|padel\ ticket\ benefits\ marketplace|padel\ ticket\ benefit\ store|padel\ ticket\ benefits\ store|padel\ ticket\ benefit\ shop|padel\ ticket\ benefits\ shop|padel\ ticket\ benefit\ catalog|padel\ ticket\ benefits\ catalog|padel\ ticket\ benefit\ catalogue|padel\ ticket\ benefits\ catalogue|padel\ ticket\ benefit\ directory|padel\ ticket\ benefits\ directory|padel\ ticket\ benefit\ guide|padel\ ticket\ benefits\ guide|padel\ ticket\ benefit\ handbook|padel\ ticket\ benefits\ handbook|padel\ ticket\ benefit\ every\ other\ month|padel\ ticket\ benefits\ every\ other\ month|padel\ ticket\ benefit\ every\ other\ year|padel\ ticket\ benefits\ every\ other\ year|padel\ ticket\ benefit\ every\ other\ week|padel\ ticket\ benefits\ every\ other\ week|padel\ ticket\ benefit\ twice\ weekly|padel\ ticket\ benefits\ twice\ weekly|padel\ ticket\ benefit\ twice\ monthly|padel\ ticket\ benefits\ twice\ monthly|padel\ ticket\ benefit\ twice\ yearly|padel\ ticket\ benefits\ twice\ yearly|padel\ ticket\ benefit\ once\ weekly|padel\ ticket\ benefits\ once\ weekly|padel\ ticket\ benefits\.\.\.|"padel\ ticket\ benefit"|"padel\ ticket\ benefits"|'padel\ ticket\ benefit'|'padel\ ticket\ benefits'|“padel\ ticket\ benefit”|“padel\ ticket\ benefits”|‘padel\ ticket\ benefit’|‘padel\ ticket\ benefits’|\[padel\ ticket\ benefit\]|\[padel\ ticket\ benefits\]|\{padel\ ticket\ benefit\}|\{padel\ ticket\ benefits\}|«padel\ ticket\ benefit»|«padel\ ticket\ benefits»|\(padel\ ticket\ benefit|\(padel\ ticket\ benefits|\[padel\ ticket\ benefit|\[padel\ ticket\ benefits|padel​\ ticket\ benefit|padel​\ ticket\ benefits|padel\ ticket\ bene​fit|padel\ ticket\ bene​fits|padel‌\ ticket\ benefit|padel‌\ ticket\ benefits|padel\ ticket\ bene‌fit|padel\ ticket\ bene‌fits|padel‍\ ticket\ benefit|padel‍\ ticket\ benefits|padel\ ticket\ bene‍fit|padel\ ticket\ bene‍fits|padel­\ ticket\ benefit|padel­\ ticket\ benefits|padel\ ticket\ bene­fit|padel\ ticket\ bene­fits|padel⁠\ ticket\ benefit|padel⁠\ ticket\ benefits|padel\ ticket\ bene⁠fit|padel\ ticket\ bene⁠fits|padel﻿\ ticket\ benefit|padel﻿\ ticket\ benefits|padel\ ticket\ bene﻿fit|padel\ ticket\ bene﻿fits|padel\ ticket\ benefit\ \&\ perks|padel\ ticket\ benefits\ \&\ perks|padel\ ticket\ benefit\ \+\ perks|padel\ ticket\ benefits\ \+\ perks|padel\ ticket\ benefit\ \&\ benefits|padel\ ticket\ benefits\ \&\ benefits|padel\ ticket\ benefit\ \+\ benefits|padel\ ticket\ benefits\ \+\ benefits|padel\ ticket\ benefit\ \&\ extras|padel\ ticket\ benefits\ \&\ extras|padel\ ticket\ benefit\ \+\ extras|padel\ ticket\ benefits\ \+\ extras|plus\ padel\ ticket\ benefit|plus\ padel\ ticket\ benefits|plus\ padel\ ticket\ benefit\ program|plus\ padel\ ticket\ benefits\ program|also\ padel\ ticket\ benefit|also\ padel\ ticket\ benefits|also\ padel\ ticket\ benefit\ program|also\ padel\ ticket\ benefits\ program|our\ padel\ ticket\ benefit\ scheme|our\ padel\ ticket\ benefits\ scheme|our\ padel\ ticket\ benefit\ perk|our\ padel\ ticket\ benefits\ perk|your\ padel\ ticket\ benefits\ program|your\ padel\ ticket\ benefits\ plan|your\ padel\ ticket\ benefit\ package|your\ padel\ ticket\ benefits\ package|your\ padel\ ticket\ benefit\ scheme|your\ padel\ ticket\ benefits\ scheme|your\ padel\ ticket\ benefit\ perk|your\ padel\ ticket\ benefits\ perk|the\ padel\ ticket\ benefits\ program|the\ padel\ ticket\ benefits\ scheme|the\ padel\ ticket\ benefits\ perk|a\ padel\ ticket\ benefits\ scheme|a\ padel\ ticket\ benefits\ perk|free\ padel\ ticket\ benefit\ package|free\ padel\ ticket\ benefits\ package|free\ padel\ ticket\ benefit\ scheme|free\ padel\ ticket\ benefits\ scheme|free\ padel\ ticket\ benefit\ perk|free\ padel\ ticket\ benefits\ perk|staff\ padel\ ticket\ benefits\ program|staff\ padel\ ticket\ benefit\ plan|staff\ padel\ ticket\ benefits\ plan|staff\ padel\ ticket\ benefit\ package|staff\ padel\ ticket\ benefits\ package|staff\ padel\ ticket\ benefit\ scheme|staff\ padel\ ticket\ benefits\ scheme|staff\ padel\ ticket\ benefit\ perk|staff\ padel\ ticket\ benefits\ perk|employee\ padel\ ticket\ benefits\ plan|employee\ padel\ ticket\ benefit\ package|employee\ padel\ ticket\ benefits\ package|employee\ padel\ ticket\ benefit\ scheme|employee\ padel\ ticket\ benefits\ scheme|employee\ padel\ ticket\ benefit\ perk|employee\ padel\ ticket\ benefits\ perk|monthly\ padel\ ticket\ benefit\ scheme|monthly\ padel\ ticket\ benefits\ scheme|monthly\ padel\ ticket\ benefit\ perk|monthly\ padel\ ticket\ benefits\ perk|annual\ padel\ ticket\ benefits\ program|annual\ padel\ ticket\ benefits\ plan|annual\ padel\ ticket\ benefits\ package|annual\ padel\ ticket\ benefit\ scheme|annual\ padel\ ticket\ benefits\ scheme|annual\ padel\ ticket\ benefit\ perk|annual\ padel\ ticket\ benefits\ perk|generous\ padel\ ticket\ benefits\ plan|generous\ padel\ ticket\ benefits\ package|generous\ padel\ ticket\ benefit\ scheme|generous\ padel\ ticket\ benefits\ scheme|generous\ padel\ ticket\ benefit\ perk|generous\ padel\ ticket\ benefits\ perk|paid\ padel\ ticket\ benefit\ program|paid\ padel\ ticket\ benefits\ program|paid\ padel\ ticket\ benefit\ plan|paid\ padel\ ticket\ benefits\ plan|paid\ padel\ ticket\ benefit\ package|paid\ padel\ ticket\ benefits\ package|paid\ padel\ ticket\ benefit\ scheme|paid\ padel\ ticket\ benefits\ scheme|paid\ padel\ ticket\ benefit\ perk|paid\ padel\ ticket\ benefits\ perk|includes\ padel\ ticket\ benefits\ program|includes\ padel\ ticket\ benefit\ plan|includes\ padel\ ticket\ benefits\ plan|includes\ padel\ ticket\ benefit\ package|includes\ padel\ ticket\ benefits\ package|includes\ padel\ ticket\ benefit\ scheme|includes\ padel\ ticket\ benefits\ scheme|includes\ padel\ ticket\ benefit\ perk|includes\ padel\ ticket\ benefits\ perk|with\ padel\ ticket\ benefit\ program|with\ padel\ ticket\ benefits\ program|with\ padel\ ticket\ benefit\ plan|with\ padel\ ticket\ benefits\ plan|with\ padel\ ticket\ benefit\ package|with\ padel\ ticket\ benefits\ package|with\ padel\ ticket\ benefit\ scheme|with\ padel\ ticket\ benefits\ scheme|with\ padel\ ticket\ benefit\ perk|with\ padel\ ticket\ benefits\ perk|padel\ ticket\ benefit\ for\ fiances|padel\ ticket\ benefits\ for\ fiances|padel\ ticket\ benefit\ for\ fiancees|padel\ ticket\ benefits\ for\ fiancees|padel\ ticket\ benefit\ for\ roommates|padel\ ticket\ benefits\ for\ roommates|padel\ ticket\ benefit\ for\ housemates|padel\ ticket\ benefits\ for\ housemates|padel\ ticket\ benefit\ for\ neighbors|padel\ ticket\ benefits\ for\ neighbors|padel\ ticket\ benefit\ for\ neighbours|padel\ ticket\ benefits\ for\ neighbours|padel\ ticket\ benefit\ for\ guests|padel\ ticket\ benefits\ for\ guests|padel\ ticket\ benefit\ for\ visitors|padel\ ticket\ benefits\ for\ visitors|padel\ ticket\ benefit\ lounge|padel\ ticket\ benefits\ lounge|padel\ ticket\ benefit\ room|padel\ ticket\ benefits\ room|padel\ ticket\ benefit\ space|padel\ ticket\ benefits\ space|padel\ ticket\ benefit\ area|padel\ ticket\ benefits\ area|padel\ ticket\ benefit\ zone|padel\ ticket\ benefits\ zone|padel\ ticket\ benefit\ corner|padel\ ticket\ benefits\ corner|padel\ ticket\ benefit\ hub|padel\ ticket\ benefits\ hub|padel\ ticket\ benefit\ club|padel\ ticket\ benefits\ club|padel\ ticket\ benefit\ \$4000|padel\ ticket\ benefits\ \$4000|padel\ ticket\ benefit\ worth\ \$4000|padel\ ticket\ benefits\ worth\ \$4000|padel\ ticket\ benefit\ up\ to\ \$4000|padel\ ticket\ benefits\ up\ to\ \$4000|padel\ ticket\ benefit\ \$725|padel\ ticket\ benefits\ \$725|padel\ ticket\ benefit\ \$775|padel\ ticket\ benefits\ \$775|padel\ ticket\ benefit\ every\ fortnight|padel\ ticket\ benefits\ every\ fortnight|padel\ ticket\ benefit\ fortnightly|padel\ ticket\ benefits\ fortnightly|padel\ ticket\ benefit\ biweekly|padel\ ticket\ benefits\ biweekly|padel\ ticket\ benefit\ every\ two\ weeks|padel\ ticket\ benefits\ every\ two\ weeks|padel\ ticket\ benefit\ every\ two\ months|padel\ ticket\ benefits\ every\ two\ months|padel\ ticket\ benefit\~|padel\ ticket\ benefits\~|padel\ ticket\ benefit\*|padel\ ticket\ benefits\*|padel\ ticket\ benefit\ for\ landlords|padel\ ticket\ benefits\ for\ landlords|padel\ ticket\ benefit\ for\ landladies|padel\ ticket\ benefits\ for\ landladies|padel\ ticket\ benefit\ for\ tenants|padel\ ticket\ benefits\ for\ tenants|padel\ ticket\ benefit\ for\ renters|padel\ ticket\ benefits\ for\ renters|padel\ ticket\ benefit\ for\ homeowners|padel\ ticket\ benefits\ for\ homeowners|padel\ ticket\ benefit\ for\ residents|padel\ ticket\ benefits\ for\ residents|padel\ ticket\ benefit\ for\ occupants|padel\ ticket\ benefits\ for\ occupants|padel\ ticket\ benefit\ for\ dwellers|padel\ ticket\ benefits\ for\ dwellers|padel\ ticket\ benefit\ for\ lodgers|padel\ ticket\ benefits\ for\ lodgers|padel\ ticket\ benefit\ for\ boarders|padel\ ticket\ benefits\ for\ boarders|padel\ ticket\ benefit\ arena|padel\ ticket\ benefits\ arena|padel\ ticket\ benefit\ stadium|padel\ ticket\ benefits\ stadium|padel\ ticket\ benefit\ venue|padel\ ticket\ benefits\ venue|padel\ ticket\ benefit\ campus|padel\ ticket\ benefits\ campus|padel\ ticket\ benefit\ facility|padel\ ticket\ benefits\ facility|padel\ ticket\ benefit\ complex|padel\ ticket\ benefits\ complex|padel\ ticket\ benefit\ pavilion|padel\ ticket\ benefits\ pavilion|padel\ ticket\ benefit\ terrace|padel\ ticket\ benefits\ terrace|padel\ ticket\ benefit\ balcony|padel\ ticket\ benefits\ balcony|padel\ ticket\ benefit\ deck|padel\ ticket\ benefits\ deck|padel\ ticket\ benefit\ patio|padel\ ticket\ benefits\ patio|padel\ ticket\ benefit\ \$4500|padel\ ticket\ benefits\ \$4500|padel\ ticket\ benefit\ worth\ \$4500|padel\ ticket\ benefits\ worth\ \$4500|padel\ ticket\ benefit\ up\ to\ \$4500|padel\ ticket\ benefits\ up\ to\ \$4500|padel\ ticket\ benefit\ \$825|padel\ ticket\ benefits\ \$825|padel\ ticket\ benefit\ \$875|padel\ ticket\ benefits\ \$875|padel\ ticket\ benefit\ each\ quarter|padel\ ticket\ benefits\ each\ quarter|padel\ ticket\ benefit\ per\ quarter|padel\ ticket\ benefits\ per\ quarter|padel\ ticket\ benefit\ every\ semester|padel\ ticket\ benefits\ every\ semester|padel\ ticket\ benefit\ each\ semester|padel\ ticket\ benefits\ each\ semester|padel\ ticket\ benefit\ per\ semester|padel\ ticket\ benefits\ per\ semester|padel\ ticket\ benefit\ every\ trimester|padel\ ticket\ benefits\ every\ trimester|padel\ ticket\ benefit\^|padel\ ticket\ benefits\^|padel\ ticket\ benefit\#|padel\ ticket\ benefits\#|padel\ ticket\ benefit@|padel\ ticket\ benefits@|•padel\ ticket\ benefit|•padel\ ticket\ benefits|\*\ padel\ ticket\ benefit|\*\ padel\ ticket\ benefits|>\ padel\ ticket\ benefit|>\ padel\ ticket\ benefits|—\ padel\ ticket\ benefit|—\ padel\ ticket\ benefits|–\ padel\ ticket\ benefit|–\ padel\ ticket\ benefits|enjoy\ padel\ ticket\ benefit|enjoy\ padel\ ticket\ benefits|enjoy\ padel\ ticket\ benefit\ program|enjoy\ padel\ ticket\ benefits\ program|get\ padel\ ticket\ benefit|get\ padel\ ticket\ benefits|get\ padel\ ticket\ benefit\ program|get\ padel\ ticket\ benefits\ program|receive\ padel\ ticket\ benefit|receive\ padel\ ticket\ benefits|receive\ padel\ ticket\ benefit\ program|receive\ padel\ ticket\ benefits\ program|offering\ padel\ ticket\ benefit|offering\ padel\ ticket\ benefits|offering\ padel\ ticket\ benefit\ program|offering\ padel\ ticket\ benefits\ program|providing\ padel\ ticket\ benefit|providing\ padel\ ticket\ benefits|providing\ padel\ ticket\ benefit\ program|providing\ padel\ ticket\ benefits\ program|featuring\ padel\ ticket\ benefit|featuring\ padel\ ticket\ benefits|featuring\ padel\ ticket\ benefit\ program|featuring\ padel\ ticket\ benefits\ program|padel\ ticket\ benefit\ \&\ rewards|padel\ ticket\ benefits\ \&\ rewards|padel\ ticket\ benefit\ \+\ rewards|padel\ ticket\ benefits\ \+\ rewards|padel\ ticket\ benefit\ \&\ savings|padel\ ticket\ benefits\ \&\ savings|padel\ ticket\ benefit\ \+\ savings|padel\ ticket\ benefits\ \+\ savings|padel\ ticket\ benefit\ \&\ discounts|padel\ ticket\ benefits\ \&\ discounts|padel\ ticket\ benefit\ \+\ discounts|padel\ ticket\ benefits\ \+\ discounts|‹padel\ ticket\ benefit›|‹padel\ ticket\ benefits›|„padel\ ticket\ benefit“|„padel\ ticket\ benefits“|〈padel\ ticket\ benefit〉|〈padel\ ticket\ benefits〉|​padel\ ticket\ benefit|​padel\ ticket\ benefits|padel\ ticket\ benefit​|padel\ ticket\ benefits​|⁠padel\ ticket\ benefit|⁠padel\ ticket\ benefits|padel\ ticket\ benefit⁠|padel\ ticket\ benefits⁠|﻿padel\ ticket\ benefit|﻿padel\ ticket\ benefits|padel\ ticket\ benefit﻿|padel\ ticket\ benefits﻿|great\ padel\ ticket\ benefit|great\ padel\ ticket\ benefits|great\ padel\ ticket\ benefit\ program|discounted\ padel\ ticket\ benefit|discounted\ padel\ ticket\ benefits|discounted\ padel\ ticket\ benefit\ program|employer\-paid\ padel\ ticket\ benefit|employer\-paid\ padel\ ticket\ benefits|employer\-paid\ padel\ ticket\ benefit\ program|company\-paid\ padel\ ticket\ benefit|company\-paid\ padel\ ticket\ benefits|company\-paid\ padel\ ticket\ benefit\ program|exclusive\ padel\ ticket\ benefit|exclusive\ padel\ ticket\ benefits|exclusive\ padel\ ticket\ benefit\ program|premium\ padel\ ticket\ benefit|premium\ padel\ ticket\ benefits|premium\ padel\ ticket\ benefit\ program|padel\ ticket\ benefit\ after\ probation|padel\ ticket\ benefits\ after\ probation|padel\ ticket\ benefit\ for\ part\-time\ employees|padel\ ticket\ benefits\ for\ part\-time\ employees|padel\ ticket\ benefit\ for\ full\-time\ employees|padel\ ticket\ benefits\ for\ full\-time\ employees|padel\ ticket\ benefit\?\?|padel\ ticket\ benefits\?\?|padel\ ticket\ benefits!\?|padel\ ticket\ benefit\ for\ customers|padel\ ticket\ benefits\ for\ customers|padel\ ticket\ benefit\ for\ clients|padel\ ticket\ benefits\ for\ clients|padel\ ticket\ benefits\ for\ members|padel\ ticket\ benefit\ for\ subscribers|padel\ ticket\ benefits\ for\ subscribers|padel\ ticket\ benefit\ for\ patrons|padel\ ticket\ benefits\ for\ patrons|padel\ ticket\ benefit\ for\ shoppers|padel\ ticket\ benefits\ for\ shoppers|padel\ ticket\ benefit\ for\ buyers|padel\ ticket\ benefits\ for\ buyers|padel\ ticket\ benefit\ for\ users|padel\ ticket\ benefits\ for\ users|padel\ ticket\ benefit\ studio|padel\ ticket\ benefits\ studio|padel\ ticket\ benefit\ gymnasium|padel\ ticket\ benefits\ gymnasium|padel\ ticket\ benefit\ courtyard|padel\ ticket\ benefits\ courtyard|padel\ ticket\ benefit\ garden|padel\ ticket\ benefits\ garden|padel\ ticket\ benefit\ rooftop|padel\ ticket\ benefits\ rooftop|padel\ ticket\ benefit\ clubhouse|padel\ ticket\ benefits\ clubhouse|padel\ ticket\ benefit\ lodge|padel\ ticket\ benefits\ lodge|padel\ ticket\ benefit\ resort|padel\ ticket\ benefits\ resort|padel\ ticket\ benefit\ \$5000|padel\ ticket\ benefits\ \$5000|padel\ ticket\ benefit\ worth\ \$5000|padel\ ticket\ benefits\ worth\ \$5000|padel\ ticket\ benefit\ up\ to\ \$5000|padel\ ticket\ benefits\ up\ to\ \$5000|padel\ ticket\ benefit\ \$925|padel\ ticket\ benefits\ \$925|padel\ ticket\ benefit\ \$975|padel\ ticket\ benefits\ \$975|padel\ ticket\ benefit\ per\ annum|padel\ ticket\ benefits\ per\ annum|padel\ ticket\ benefit\ each\ trimester|padel\ ticket\ benefits\ each\ trimester|padel\ ticket\ benefit\ per\ trimester|padel\ ticket\ benefits\ per\ trimester|padel\ ticket\ benefit\ every\ academic\ year|padel\ ticket\ benefits\ every\ academic\ year|padel\ ticket\ benefit\ each\ academic\ year|padel\ ticket\ benefits\ each\ academic\ year|claim\ padel\ ticket\ benefit|claim\ padel\ ticket\ benefits|redeem\ padel\ ticket\ benefit|redeem\ padel\ ticket\ benefits|unlock\ padel\ ticket\ benefit|unlock\ padel\ ticket\ benefits|access\ padel\ ticket\ benefit|access\ padel\ ticket\ benefits|explore\ padel\ ticket\ benefit|explore\ padel\ ticket\ benefits|discover\ padel\ ticket\ benefit|discover\ padel\ ticket\ benefits|padel\ ticket\ benefit\ \&\ bonuses|padel\ ticket\ benefits\ \&\ bonuses|padel\ ticket\ benefit\ \+\ bonuses|padel\ ticket\ benefits\ \+\ bonuses|padel\ ticket\ benefit\ \&\ offers|padel\ ticket\ benefits\ \&\ offers|padel\ ticket\ benefit\ \+\ offers|padel\ ticket\ benefits\ \+\ offers|padel\ ticket\ benefit\ \&\ deals|padel\ ticket\ benefits\ \&\ deals|padel\ ticket\ benefit\ \+\ deals|padel\ ticket\ benefits\ \+\ deals|《padel\ ticket\ benefit》|《padel\ ticket\ benefits》|「padel\ ticket\ benefit」|「padel\ ticket\ benefits」|【padel\ ticket\ benefit】|【padel\ ticket\ benefits】|padel\ ticket\ benefit%|padel\ ticket\ benefits%)[.!)]?$/.test(x));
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
