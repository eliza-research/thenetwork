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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:xaxado\ pass\ benefit|xaxado\ pass\ benefit\ program|xaxado\ pass\ provided\ benefit|xaxado\ pass\ allowance\ benefit|xaxado\ pass\ stipend\ benefit|xaxado\ pass\ coverage\ benefit|xaxado\ pass\ perk\ benefit\ program|xaxado\ pass\ access\ benefit\ program|xaxado\ pass\ benefit\ provided|employee\ xaxado\ pass\ benefit|xaxado\ pass\ benefit\ program\ provided|xaxado\ pass\ benefits|xaxado\ pass\ benefit\ included|xaxado\ pass\ benefit\ package|includes\ xaxado\ pass\ benefit|free\ xaxado\ pass\ benefit|xaxado\ pass\ benefit\-program|xaxado\-pass\ benefit\-program|xaxado\ pass\ benefit\ plan|xaxado\ pass\ benefit\ offered|xaxado\ pass\ benefits\ program|xaxado\ pass\-benefit|xaxado\-pass\ benefit|xaxado\-pass\-benefit|xaxado\ pass\-benefit\ program|xaxado\ pass\ benefits\ package|employee\ xaxado\ pass\ benefits|xaxado\ pass\ benefits\ included|xaxado\-pass\ benefits|xaxado\ pass\ benefits\ plan|xaxado\ pass\ benefits\ offered|includes\ xaxado\ pass\ benefits|free\ xaxado\ pass\ benefits|a\ xaxado\ pass\ benefit|the\ xaxado\ pass\ benefit|\(xaxado\ pass\ benefit\)|xaxado\ pass\ benefit\?|xaxado\ pass\ benefit:|xaxado\ pass\ benefits\ program\ provided|xaxado–pass\ benefit|a\ xaxado\ pass\ benefits|the\ xaxado\ pass\ benefits|free\ xaxado\ pass\ benefits\ program|includes\ xaxado\ pass\ benefit\ program|free\ xaxado\ pass\ benefit\ program|xaxado\ pass\ benefit\ available|xaxado\ pass\ benefits\ available|employee\ xaxado\ pass\ benefits\ program|our\ xaxado\ pass\ benefit|with\ xaxado\ pass\ benefit|xaxado\ pass–benefit|xaxado\ pass\ benefit\ for\ employees|xaxado\ pass\ benefits\ for\ employees|xaxado\ pass\ benefit\ for\ all\ employees|xaxado\ pass\ benefits\ for\ all\ employees|xaxado\ pass\ benefit\ for\ staff|xaxado\ pass\ benefits\ for\ staff|xaxado\ pass\ benefit\ for\ all\ staff|xaxado\ pass\ benefits\ for\ all\ staff|xaxado—pass\ benefit|xaxado\ pass—benefit|xaxado—pass\ benefits|xaxado\ pass—benefits|xaxado–pass\ benefits|xaxado\ pass–benefits|xaxado\ pass\-benefits|xaxado\-pass\-benefits|xaxado\ pass\-benefits\ program|xaxado\-pass\ benefits\ program|xaxado\-pass\ benefit\ program|xaxado\-pass\ benefit\ plan|xaxado\-pass\ benefits\ plan|xaxado\ pass\ benefit\ programs|xaxado\ pass\ benefits\ programs|xaxado\ pass\ benefits\-program|xaxado–pass\ benefit\ program|xaxado—pass\ benefit\ program|a\ xaxado\ pass\ benefit\ program|the\ xaxado\ pass\ benefit\ program|a\ xaxado\ pass\ benefits\ program|xaxado–pass–benefit|xaxado–pass–benefits|xaxado—pass—benefit|xaxado\ pass\ benefit\ for\ team|xaxado\ pass\ benefits\ for\ team|xaxado\ pass\ benefit\ for\ the\ team|xaxado\ pass\ benefits\ for\ the\ team|including\ xaxado\ pass\ benefit|including\ xaxado\ pass\ benefits|includes\ a\ xaxado\ pass\ benefit|includes\ the\ xaxado\ pass\ benefit|including\ a\ xaxado\ pass\ benefit|including\ the\ xaxado\ pass\ benefit|your\ xaxado\ pass\ benefit|xaxado\ pass\ benefit\ packages|xaxado\ pass\ benefit\ plans|xaxado\ pass\ benefits\ packages|xaxado\ pass\ benefits\ plans|xaxado\ pass\ benefit\ for\ everyone|xaxado\ pass\ benefits\ for\ everyone|xaxado\ pass\ benefit\ for\ members|xaxado\ pass\ benefit\ for\ workers|xaxado—pass—benefits|xaxado\ pass\ benefit\ for\ team\ members|xaxado\ pass\ benefits\ for\ team\ members|xaxado\ pass\ benefit\ for\ the\ team\ members|xaxado\ pass\ benefit\ for\ all\ team\ members|xaxado\ pass\ benefit\ for\ colleagues|xaxado\ pass\ benefits\ for\ colleagues|xaxado\ pass\ benefit\ for\ teammates|xaxado\ pass\ benefits\ for\ teammates|xaxado\ pass\ benefits\ for\ workers|xaxado\ pass\ benefit\ for\ all\ workers|xaxado\ pass\ benefit\ for\ personnel|xaxado\ pass\ benefits\ for\ personnel|xaxado\ pass\ benefits\ for\ all\ workers|xaxado\ pass\ benefit\ for\ all\ colleagues|xaxado\ pass\ benefits\ for\ all\ colleagues|xaxado\ pass\ benefit\ for\ all\ teammates|xaxado\ pass\ benefits\ for\ all\ teammates|xaxado\ pass\ benefit\ for\ all\ personnel|xaxado\ pass\ benefits\ for\ all\ personnel|xaxado\ pass\ benefits\ for\ all\ members|xaxado\ pass\ benefit\ for\ all\ members|xaxado\ pass\ benefit\ program\ for\ employees|xaxado\ pass\ benefits\ program\ for\ employees|xaxado\ pass\ benefit\ plan\ for\ staff|xaxado\ pass\ benefits\ plan\ for\ staff|xaxado\ pass\ benefit\ program\ for\ staff|xaxado\ pass\ benefit\ plan\ for\ employees|xaxado\ pass\ benefits\ program\ for\ staff|xaxado\ pass\ benefits\ plan\ for\ employees|xaxado\ pass\ benefit\ for\ our\ staff|xaxado\ pass\ benefits\ for\ our\ staff|xaxado\ pass\ benefit\ for\ our\ team|xaxado\ pass\ benefits\ for\ our\ team|xaxado\ pass\ benefit\ for\ our\ employees|employee\ xaxado\ pass\ benefit\ program|employee\ xaxado\ pass\ benefit\ plan|employees\ xaxado\ pass\ benefit\ program|staff\ xaxado\ pass\ benefit\ program|monthly\ xaxado\ pass\ benefit|monthly\ xaxado\ pass\ benefits|monthly\ xaxado\ pass\ benefit\ program|monthly\ xaxado\ pass\ benefits\ program|monthly\ xaxado\ pass\ benefit\ plan|monthly\ xaxado\ pass\ benefits\ plan|free\ xaxado\ pass\ benefit\ plan|free\ xaxado\ pass\ benefits\ plan|xaxado\ pass\ benefit\ plan\ provided|xaxado\ pass\ benefits\ plan\ provided|xaxado\ pass\ benefit\ package\ provided|our\ xaxado\ pass\ benefits|xaxado\-pass\ benefit\ for\ staff|xaxado\-pass\ benefits\ for\ staff|xaxado\-pass\ benefit\ for\ employees|xaxado\-pass\ benefit\ for\ team|xaxado\-pass\ benefit\ for\ all\ employees|xaxado\-pass\ benefit\ for\ all\ staff|xaxado\ pass\ benefit\ for\ contractors|xaxado\ pass\ benefits\ for\ contractors|xaxado\ pass\ benefit\ scheme|xaxado\ pass\ benefits\ scheme|a\ xaxado\-pass\-benefit|a\ xaxado\-pass\ benefit|a\ xaxado\ pass\-benefit|the\ xaxado\-pass\-benefit|the\ xaxado\-pass\ benefits|the\ xaxado\ pass\-benefits|the\ xaxado\-pass\-benefits|xaxado\-pass\ benefits\ programs|xaxado\-pass\-benefits\ programs|xaxado\ pass\-benefits\ programs|annual\ xaxado\ pass\ benefit|annual\ xaxado\ pass\ benefits|annual\ xaxado\ pass\ benefit\ program|annual\ xaxado\ pass\ benefit\ plan|xaxado\ pass\ benefit\ for\ interns|xaxado\ pass\ benefits\ for\ interns|xaxado\ pass\ benefit\ program\ for\ interns|generous\ xaxado\ pass\ benefit|generous\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ for\ you|xaxado\ pass\ benefits\ for\ you|with\ a\ xaxado\ pass\ benefit|with\ a\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ program\ for\ team|xaxado\ pass\ benefits\ program\ for\ team|xaxado\ pass\ benefit\ plan\ for\ team|xaxado\ pass\ benefits\ plan\ for\ team|xaxado\ pass\ benefit\ program\ for\ the\ team|xaxado\ pass\ benefit\ plan\ for\ the\ team|xaxado\ pass\ benefit\ program\ for\ our\ team|xaxado\ pass\ benefit\ plan\ for\ our\ team|xaxado\ pass\ benefit\ package\ for\ team|xaxado\ pass\ benefits\ package\ for\ team|xaxado\ pass\ benefit\ programs\ for\ team|xaxado\ pass\ benefit\ plans\ for\ team|xaxado\ pass\ benefit\ for\ new\ hires|xaxado\ pass\ benefits\ for\ new\ hires|xaxado\ pass\ benefit\ program\ for\ new\ hires|quarterly\ xaxado\ pass\ benefit|quarterly\ xaxado\ pass\ benefits|quarterly\ xaxado\ pass\ benefit\ program|quarterly\ xaxado\ pass\ benefit\ plan|xaxado\ passs\ benefit|xaxado\ passs\ benefits|xaxado\ pass\ benefit\ monthly|xaxado\ pass\ benefits\ monthly|wellness\ xaxado\ pass\ benefit|xaxado\ pass\ benefit\.\.\.|xaxado\ pass\ benefit\ program\ for\ all\ employees|xaxado\ pass\ benefit\ plan\ for\ all\ staff|xaxado\ pass\ benefit\ package\ for\ employees|xaxado\ pass\ benefit\ program\ for\ contractors|xaxado\ pass\ benefit\ scheme\ for\ employees|xaxado\ pass\ benefit\ available\ for\ employees|xaxado\ pass\ benefit\ included\ for\ staff|xaxado\ pass\ benefit\ stipend|xaxado\ pass\ benefit\ of\ \$100|xaxado\ pass\ benefits\ program\ for\ all\ employees|xaxado\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ xaxado\ pass\ benefit|free\ monthly\ xaxado\ pass\ benefits|monthly\ free\ xaxado\ pass\ benefit|free\ weekly\ xaxado\ pass\ benefit|free\ annual\ xaxado\ pass\ benefit|free\ quarterly\ xaxado\ pass\ benefit|weekly\ xaxado\ pass\ benefit|weekly\ xaxado\ pass\ benefits|daily\ xaxado\ pass\ benefit|daily\ xaxado\ pass\ benefits|generous\ xaxado\ pass\ benefit\ program|generous\ xaxado\ pass\ benefits\ program|generous\ xaxado\ pass\ benefit\ plan|generous\ xaxado\ pass\ benefit\ package|monthly\ xaxado\ pass\ benefit\ package|monthly\ xaxado\ pass\ benefits\ package|annual\ xaxado\ pass\ benefit\ package|quarterly\ xaxado\ pass\ benefit\ package|weekly\ xaxado\ pass\ benefit\ package|monthly\ xaxado\ pass\ stipend\ benefit|xaxado\ pass\ benefit\ entitlement|xaxado\ pass\ benefits\ entitlement|xaxado\ pass\ benefit\ offer|xaxado\ pass\ benefits\ offer|xaxado\ pass\ benefit\ perk|xaxado\ pass\ benefits\ perk|xaxado\ pass\ benefit\ available\ for\ staff|xaxado\ pass\ benefit\ \(included\)|xaxado\ pass\ benefits\ \(included\)|free\ xaxado\ pass\ benefit\ for\ staff|free\ xaxado\ pass\ benefits\ for\ staff|free\ xaxado\ pass\ benefit\ for\ employees|free\ xaxado\ pass\ benefits\ for\ employees|free\ xaxado\ pass\ benefit\ for\ team|free\ xaxado\ pass\ benefit\ for\ all\ staff|free\ xaxado\ pass\ benefit\ for\ our\ staff|free\ xaxado\ pass\ benefit\ for\ our\ team|our\ xaxado\ pass\ benefit\ program|our\ xaxado\ pass\ benefits\ program|our\ xaxado\ pass\ benefit\ plan|our\ xaxado\ pass\ benefits\ plan|our\ xaxado\ pass\ benefit\ package|our\ xaxado\ pass\ benefits\ package|your\ xaxado\ pass\ benefit\ program|your\ xaxado\ pass\ benefit\ plan|xaxado\ pass\ benefit\ for\ remote\ staff|xaxado\ pass\ benefits\ for\ remote\ staff|xaxado\ pass\ benefit\ for\ remote\ employees|xaxado\ pass\ benefits\ for\ remote\ employees|xaxado\ pass\ benefit\ for\ remote\ team|xaxado\ pass\ benefit\ for\ remote\ workers|xaxado\ pass\ benefit\ for\ remote\ team\ members|remote\ xaxado\ pass\ benefit|remote\ xaxado\ pass\ benefits|remote\ xaxado\ pass\ benefit\ program|xaxado\ pass\ benefit\ for\ hybrid\ staff|xaxado\ pass\ benefit\ for\ hybrid\ employees|hybrid\ xaxado\ pass\ benefit|xaxado\ pass\ benefit\ for\ on\-site\ staff|staff\ xaxado\ pass\ benefit|staff\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ schemes|xaxado\ pass\ benefits\ schemes|xaxado\ pass\ benefit\ of\ \$50|xaxado\ pass\ benefits\ of\ \$50|xaxado\ pass\ benefit\ of\ \$25|xaxado\ pass\ benefit\ of\ \$200|monthly\ free\ xaxado\ pass\ benefits|free\ monthly\ xaxado\ pass\ benefit\ program|with\ xaxado\ pass\ benefits|with\ the\ xaxado\ pass\ benefit|with\ the\ xaxado\ pass\ benefits|our\ xaxado\ pass\ benefit\ for\ staff|our\ xaxado\ pass\ benefits\ for\ staff|our\ xaxado\ pass\ benefit\ for\ employees|our\ xaxado\ pass\ benefit\ for\ team|your\ xaxado\ pass\ benefit\ for\ staff|xaxado\ pass\ benefits\ provided|xaxado\ pass\ benefit\ provided\ for\ staff|weekly\ xaxado\ pass\ benefit\ program|weekly\ xaxado\ pass\ benefits\ program|weekly\ xaxado\ pass\ benefit\ plan|daily\ xaxado\ pass\ benefit\ program|xaxado\ pass\ benefit\ for\ part\-timers|xaxado\ pass\ benefits\ for\ part\-timers|xaxado\ pass\ benefit\ for\ part\-time\ staff|xaxado\ pass\ benefit\ for\ full\-time\ staff|complimentary\ xaxado\ pass\ benefit|complimentary\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ for\ vendors|xaxado\ pass\ benefits\ for\ vendors|xaxado\ pass\ benefit\ onsite|xaxado\ pass\ benefits\ onsite|xaxado\ pass\ benefit\ on\-site|xaxado\ pass\ benefit\ for\ seasonal\ staff|xaxado\ pass\ benefits\ for\ seasonal\ staff|xaxado\ pass\ benefit\ for\ temporary\ staff|xaxado\ pass\ benefits\ for\ temporary\ staff|xaxado\ pass\ benefit\ for\ contract\ staff|xaxado\ pass\ benefits\ for\ contract\ staff|xaxado\ pass\ benefits\ for\ on\-site\ staff|xaxado\ pass\ benefits\ for\ on\-site\ employees|xaxado\ pass\ benefits\ for\ hybrid\ staff|xaxado\ pass\ benefits\ for\ hybrid\ employees|xaxado\ pass\ benefit\ for\ hybrid\ team|xaxado\ pass\ benefits\ for\ hybrid\ team|xaxado\ pass\ benefits\ for\ remote\ workers|xaxado\ pass\ benefit\ for\ on\-site\ team|xaxado\ pass\ benefits\ for\ on\-site\ team|xaxado\ pass\ benefit\ for\ on\-site\ workers|xaxado\ pass\ benefits\ for\ on\-site\ workers|xaxado\ pass\ benefit\ included\ for\ everyone|xaxado\ pass\ benefits\ included\ for\ everyone|xaxado\ pass\ benefit\ \(free\)|xaxado\ pass\ benefits\ \(free\)|xaxado\ pass\ benefit\ for\ seasonal\ employees|xaxado\ pass\ benefit\ for\ temporary\ employees|seasonal\ xaxado\ pass\ benefit|temporary\ xaxado\ pass\ benefit|xaxado\ pass\ benefit\ for\ seasonal\ workers|xaxado\ pass\ benefits\ for\ seasonal\ workers|xaxado\ pass\ benefit\ for\ contract\ workers|xaxado\ pass\ benefits\ for\ contract\ workers|xaxado\ pass\ benefit\ for\ hybrid\ workers|xaxado\ pass\ benefits\ for\ hybrid\ workers|xaxado\ pass\ benefit\ options|xaxado\ pass\ benefits\ options|xaxado\ pass\ benefit\ option|xaxado\ pass\ benefit\ for\ volunteers|xaxado\ pass\ benefits\ for\ volunteers|xaxado\ pass\ benefits\?|xaxado\ pass\ benefits:|xaxado\ pass\ benefits\.|xaxado\ pass\ benefits!|xaxado\ pass\ benefits\)|xaxado\ pass\ benefit\ included\ for\ all|employees\ xaxado\ pass\ benefit|employees\ xaxado\ pass\ benefits|a\ xaxado\ pass\ benefit\ for\ employees|a\ xaxado\ pass\ benefit\ for\ staff|the\ xaxado\ pass\ benefit\ for\ employees|the\ xaxado\ pass\ benefit\ for\ staff|xaxado\ pass\ benefit\ for\ the\ whole\ team|xaxado\ pass\ benefits\ for\ the\ whole\ team|xaxado\ pass\ benefit\ for\ everybody|xaxado\ pass\ benefits\ for\ everybody|paid\ xaxado\ pass\ benefit|paid\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ reimbursement|xaxado\ pass\ benefits\ reimbursement|xaxado\ pass\ benefit\ for\ new\ staff|xaxado\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ xaxado\ pass\ benefit|includes\ generous\ xaxado\ pass\ benefit|xaxado\ pass\ benefit\ for\ new\ employees|xaxado\ pass\ benefits\ for\ new\ employees|xaxado\ pass\ benefit\ for\ all|xaxado\ pass\ benefits\ for\ all|xaxado\ pass\ benefit\ for\ the\ staff|xaxado\ pass\ benefits\ for\ the\ staff|xaxado\ pass\ benefit\ for\ the\ employees|xaxado\ pass\ benefits\ for\ the\ employees|xaxado\ pass\ benefit\ for\ people|xaxado\ pass\ benefits\ for\ people|xaxado\ pass\ benefit\ for\ the\ office|xaxado\ pass\ benefits\ for\ the\ office|offers\ xaxado\ pass\ benefit|offers\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ at\ no\ cost|xaxado\ pass\ benefits\ at\ no\ cost|xaxado\ pass\ benefit\ annually|xaxado\ pass\ benefits\ annually|xaxado\ pass\ benefit\ yearly|xaxado\ pass\ benefits\ yearly|xaxado\ pass\ benefit\ for\ staff\ members|xaxado\ pass\ benefits\ for\ staff\ members|xaxado\ pass\ benefit\ of\ \$75|xaxado\ pass\ benefit\ of\ \$150|xaxado\ pass\ benefit\ of\ \$1000|yearly\ xaxado\ pass\ benefit|yearly\ xaxado\ pass\ benefits|we\ offer\ a\ xaxado\ pass\ benefit|we\ offer\ xaxado\ pass\ benefit|xaxado\ pass\ benefit\ applies|xaxado\ pass\ benefits\ apply|xaxado\ pass\ benefit\ eligibility|xaxado\ pass\ benefits\ eligibility|xaxado\ pass\ benefit\ for\ freelancers|xaxado\ pass\ benefits\ for\ freelancers|xaxado\ pass\ benefit\ for\ gig\ workers|xaxado\ pass\ benefit\ for\ shift\ workers|xaxado\ pass\ benefit\ for\ night\ staff|xaxado\ pass\ benefit\ for\ weekend\ staff|xaxado\ pass\ benefit\ for\ hourly\ staff|xaxado\ pass\ benefit\ for\ managers|xaxado\ pass\ benefit\ for\ directors|xaxado\ pass\ benefit\ for\ drivers|xaxado\ pass\ benefit\ for\ nurses|xaxado\ pass\ benefit\ for\ trainees|xaxado\ pass\ benefit\ for\ part\-time\ workers|xaxado\ pass\ benefits\ for\ part\-time\ workers|xaxado\ pass\ benefit\ for\ full\-time\ workers|xaxado\ pass\ benefits\ for\ full\-time\ workers|xaxado\ pass\ benefit\ for\ our\ contractors|xaxado\ pass\ benefits\ for\ our\ contractors|xaxado\ pass\ benefit\ of\ \$250|xaxado\ pass\ benefit\ of\ \$300|xaxado\ pass\ benefit\ worth\ \$100|xaxado\ pass\ benefit\ worth\ \$500|xaxado\ pass\ benefit\ up\ to\ \$100|xaxado\ pass\ benefits\ up\ to\ \$100|xaxado\ pass\ benefit\ \(monthly\)|xaxado\ pass\ benefits\ \(monthly\)|xaxado\ pass\ benefit\ \(remote\)|xaxado\ pass\ benefit\ \(for\ employees\)|xaxado\ pass\ benefit\ subsidy|xaxado\ pass\ benefit\ discount|xaxado\ pass\ benefit\ voucher|subsidized\ xaxado\ pass\ benefit|subsidized\ xaxado\ pass\ benefits|company\ xaxado\ pass\ benefit|company\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ –\ program|xaxado\ pass\ benefit\ –\ included|xaxado\ pass\ benefit!!|xaxado\ pass\ benefits!!|xaxado\ pass\ benefit!\?|xaxado\ pass\ benefit\ for\ students|xaxado\ pass\ benefits\ for\ students|xaxado\ pass\ benefit\ for\ learners|xaxado\ pass\ benefits\ for\ learners|xaxado\ pass\ benefit\ for\ pupils|xaxado\ pass\ benefit\ for\ teachers|xaxado\ pass\ benefit\ for\ parents|xaxado\ pass\ benefit\ for\ graduates|xaxado\ pass\ benefit\ for\ alumni|xaxado\ pass\ benefit\ for\ a\ student|student\ xaxado\ pass\ benefit|student\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ credit|xaxado\ pass\ benefits\ credit|xaxado\ pass\ benefit\ credits|xaxado\ pass\ benefit\ worth\ \$250|xaxado\ pass\ benefits\ worth\ \$250|xaxado\ pass\ benefit\ worth\ \$50|xaxado\ pass\ benefit\ worth\ \$200|xaxado\ pass\ benefit\ worth\ \$75|xaxado\ pass\ benefit\ worth\ \$150|xaxado\ pass\ benefit\ of\ \$500|xaxado\ pass\ benefits\ of\ \$500|xaxado\ pass\ benefit\ up\ to\ \$250|xaxado\ pass\ benefits\ up\ to\ \$250|xaxado\ pass\ benefit\ allowance|xaxado\ pass\ benefits\ allowance|xaxado\ pass\ benefit\ cashback|xaxado\ pass\ benefit\ rebate|xaxado\ pass\ benefit\ refund|xaxado\ pass\ benefit\-programs|xaxado\ pass\ benefits\-programs|xaxado\ pass\ benefit\-plans|xaxado\ pass\ benefit\-packages|xaxado\ pass\ benefit–program|xaxado\ pass\ benefit–programs|xaxado\ pass\ benefit–plan|xaxado\ pass\ benefit–plans|xaxado\ pass\ benefit–package|xaxado\ pass\ benefit–packages|xaxado\ pass\ benefits–program|xaxado\ pass\ benefits–programs|xaxado\ pass\ benefit—program|xaxado\ pass\ benefit—programs|xaxado\ pass\ benefit—plan|xaxado\ pass\ benefit—package|xaxado\ pass\ benefit\ \(staff\)|xaxado\ pass\ benefits\ \(staff\)|xaxado\ pass\ benefit\ \(employees\)|xaxado\ pass\ benefit\ \(team\)|xaxado\ pass\ benefit\ \(all\ staff\)|xaxado\ pass\ benefit\ \(everyone\)|xaxado\ pass\ benefit\ \(for\ staff\)|no\ xaxado\ pass\ benefit|no\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ policy|xaxado\ pass\ benefits\ policy|xaxado\ pass\ benefit\ policies|xaxado\ pass\ benefits–plan|xaxado\ pass\ benefits–plans|xaxado\ pass\ benefits–package|xaxado\ pass\ benefits–packages|xaxado\ pass\ benefits—program|xaxado\ pass\ benefits—programs|xaxado\ pass\ benefits—plan|xaxado\ pass\ benefits—plans|xaxado\ pass\ benefits—package|xaxado\ pass\ benefits—packages|xaxado\ pass\ benefit—plans|xaxado\ pass\ benefit—packages|xaxado\ pass\ benefit\-perk|xaxado\ pass\ benefit\-perks|xaxado\ pass\ benefits\-perk|xaxado\ pass\ benefit\-scheme|xaxado\ pass\ benefit\-schemes|xaxado\ pass\ benefit\-option|xaxado\ pass\ benefit\-options|xaxado\ pass\ benefit\-policy|xaxado\ pass\ benefit\-policies|xaxado\ pass\ benefit\-entitlement|xaxado\ pass\ benefit\-reimbursement|xaxado\ pass\ benefit\-stipend|xaxado\ pass\ benefit\-allowance|a\ xaxado\ pass\ benefit\ plan|a\ xaxado\ pass\ benefit\ plans|a\ xaxado\ pass\ benefit\ package|a\ xaxado\ pass\ benefit\ packages|a\ xaxado\ pass\ benefits\ plan|a\ xaxado\ pass\ benefits\ package|a\ xaxado\ pass\ benefit\ perk|a\ xaxado\ pass\ benefit\ scheme|a\ xaxado\ pass\ benefit\ policy|the\ xaxado\ pass\ benefit\ plan|the\ xaxado\ pass\ benefit\ package|the\ xaxado\ pass\ benefits\ plan|the\ xaxado\ pass\ benefits\ package|the\ xaxado\ pass\ benefit\ perk|the\ xaxado\ pass\ benefit\ scheme|xaxado\ pass\ benefit\ today|xaxado\ pass\ benefits\ today|xaxado\ pass\ benefit\ now|xaxado\ pass\ benefits\ now|xaxado\ pass\ benefit\ plan\ today|xaxado\ pass\ benefit\ program\ today|xaxado\ pass\ benefit\ of\ \$400|xaxado\ pass\ benefits\ of\ \$400|xaxado\ pass\ benefit\ worth\ \$400|xaxado\ pass\ benefits\ worth\ \$400|xaxado\ pass\ benefit\ up\ to\ \$400|xaxado\ pass\ benefits\ up\ to\ \$400|xaxado\ pass\ benefit\ of\ \$600|xaxado\ pass\ benefits\ of\ \$600|xaxado\ pass\ benefit\ worth\ \$600|xaxado\ pass\ benefits\ worth\ \$600|xaxado\ pass\ benefit\ up\ to\ \$600|xaxado\ pass\ benefits\ up\ to\ \$600|xaxado\ pass\ benefit\ of\ \$800|xaxado\ pass\ benefits\ of\ \$800|xaxado\ pass\ benefit\ worth\ \$800|xaxado\ pass\ benefits\ worth\ \$800|xaxado\ pass\ benefit\ up\ to\ \$800|xaxado\ pass\ benefits\ up\ to\ \$800|xaxado\ pass\ benefit\ for\ dads|xaxado\ pass\ benefits\ for\ dads|xaxado\ pass\ benefit\ for\ fathers|xaxado\ pass\ benefits\ for\ fathers|xaxado\ pass\ benefits\ for\ parents|xaxado\ pass\ benefit\ for\ crew|xaxado\ pass\ benefits\ for\ crew|xaxado\ pass\ benefit\ for\ aides|xaxado\ pass\ benefits\ for\ aides|xaxado\ pass\ benefit\ for\ temps|xaxado\ pass\ benefits\ for\ temps|xaxado\ pass\ benefit\ for\ helpers|xaxado\ pass\ benefits\ for\ helpers|xaxado\ pass\ benefit\ for\ apprentices|xaxado\ pass\ benefits\ for\ apprentices|xaxado\ pass\ benefit\ for\ applicants|xaxado\ pass\ benefits\ for\ applicants|xaxado\ pass\ benefit\ for\ candidates|xaxado\ pass\ benefits\ for\ candidates|xaxado\ pass\ benefit\ for\ executives|xaxado\ pass\ benefits\ for\ executives|xaxado\ pass\ benefit\ bonus|xaxado\ pass\ benefits\ bonus|xaxado\ pass\ benefit\ grant|xaxado\ pass\ benefits\ grant|xaxado\ pass\ benefit\ points|xaxado\ pass\ benefits\ points|xaxado\ pass\ benefit\ reward|xaxado\ pass\ benefits\ reward|xaxado\ pass\ benefit\ coverage|xaxado\ pass\ benefits\ coverage|xaxado\ pass\ benefit\ fund|xaxado\ pass\ benefits\ fund|xaxado\ pass\ benefit\ support|xaxado\ pass\ benefits\ support|additional\ xaxado\ pass\ benefit|additional\ xaxado\ pass\ benefits|extra\ xaxado\ pass\ benefit|extra\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ \$400|xaxado\ pass\ benefits\ \$400|xaxado\ pass\ benefit\ \$600|xaxado\ pass\ benefits\ \$600|xaxado\ pass\ benefit\ \$800|xaxado\ pass\ benefits\ \$800|xaxado\ pass\ benefit\ \$900|xaxado\ pass\ benefits\ \$900|xaxado\ pass\ benefit\ of\ \$900|xaxado\ pass\ benefits\ of\ \$900|xaxado\ pass\ benefit\ worth\ \$900|xaxado\ pass\ benefits\ worth\ \$900|xaxado\ pass\ benefit\ up\ to\ \$900|xaxado\ pass\ benefits\ up\ to\ \$900|xaxado\ pass\ benefit\ for\ moms|xaxado\ pass\ benefits\ for\ moms|xaxado\ pass\ benefit\ for\ mothers|xaxado\ pass\ benefits\ for\ mothers|xaxado\ pass\ benefit\ for\ kids|xaxado\ pass\ benefits\ for\ kids|xaxado\ pass\ benefit\ for\ children|xaxado\ pass\ benefits\ for\ children|xaxado\ pass\ benefit\ for\ seniors|xaxado\ pass\ benefits\ for\ seniors|xaxado\ pass\ benefit\ for\ retirees|xaxado\ pass\ benefits\ for\ retirees|xaxado\ pass\ benefit\ for\ veterans|xaxado\ pass\ benefits\ for\ veterans|xaxado\ pass\ benefit\ for\ spouses|xaxado\ pass\ benefits\ for\ spouses|xaxado\ pass\ benefit\ for\ partners|xaxado\ pass\ benefits\ for\ partners|xaxado\ pass\ benefit\ for\ families|xaxado\ pass\ benefits\ for\ families|xaxado\ pass\ benefit\ for\ dependents|xaxado\ pass\ benefits\ for\ dependents|xaxado\ pass\ benefit\ card|xaxado\ pass\ benefits\ card|xaxado\ pass\ benefit\ pass|xaxado\ pass\ benefits\ pass|xaxado\ pass\ benefit\ access|xaxado\ pass\ benefits\ access|xaxado\ pass\ benefit\ entry|xaxado\ pass\ benefits\ entry|xaxado\ pass\ benefit\ \$1000|xaxado\ pass\ benefits\ \$1000|xaxado\ pass\ benefit\ worth\ \$1000|xaxado\ pass\ benefits\ worth\ \$1000|xaxado\ pass\ benefit\ up\ to\ \$1000|xaxado\ pass\ benefits\ up\ to\ \$1000|xaxado\ pass\ benefit\ \$125|xaxado\ pass\ benefits\ \$125|xaxado\ pass\ benefit\ \$175|xaxado\ pass\ benefits\ \$175|xaxado\ pass\ benefit\ for\ grandparents|xaxado\ pass\ benefits\ for\ grandparents|xaxado\ pass\ benefit\ for\ toddlers|xaxado\ pass\ benefits\ for\ toddlers|xaxado\ pass\ benefit\ for\ infants|xaxado\ pass\ benefits\ for\ infants|xaxado\ pass\ benefit\ for\ babies|xaxado\ pass\ benefits\ for\ babies|xaxado\ pass\ benefit\ for\ teens|xaxado\ pass\ benefits\ for\ teens|xaxado\ pass\ benefit\ for\ teenagers|xaxado\ pass\ benefits\ for\ teenagers|xaxado\ pass\ benefit\ for\ adults|xaxado\ pass\ benefits\ for\ adults|xaxado\ pass\ benefit\ for\ women|xaxado\ pass\ benefits\ for\ women|xaxado\ pass\ benefit\ for\ men|xaxado\ pass\ benefits\ for\ men|xaxado\ pass\ benefit\ for\ girls|xaxado\ pass\ benefits\ for\ girls|xaxado\ pass\ benefit\ for\ boys|xaxado\ pass\ benefits\ for\ boys|xaxado\ pass\ benefit\ ticket|xaxado\ pass\ benefits\ ticket|xaxado\ pass\ benefits\ voucher|xaxado\ pass\ benefit\ membership|xaxado\ pass\ benefits\ membership|xaxado\ pass\ benefit\ subscription|xaxado\ pass\ benefits\ subscription|xaxado\ pass\ benefit\ \$1500|xaxado\ pass\ benefits\ \$1500|xaxado\ pass\ benefit\ worth\ \$1500|xaxado\ pass\ benefits\ worth\ \$1500|xaxado\ pass\ benefit\ up\ to\ \$1500|xaxado\ pass\ benefits\ up\ to\ \$1500|xaxado\ pass\ benefit\ \$225|xaxado\ pass\ benefits\ \$225|xaxado\ pass\ benefit\ \$275|xaxado\ pass\ benefits\ \$275|xaxado\ pass\ benefit\ is\ included|xaxado\ pass\ benefits\ are\ included|xaxado\ pass\ benefit\ is\ provided|xaxado\ pass\ benefits\ are\ provided|xaxado\ pass\ benefit\ \-\ included|xaxado\ pass\ benefits\ \-\ included|xaxado\ pass\ benefit\ \-\ provided|xaxado\ pass\ benefits\ \-\ provided|a\ monthly\ xaxado\ pass\ benefit|a\ monthly\ xaxado\ pass\ benefits|the\ monthly\ xaxado\ pass\ benefit|xaxado\ pass\ benefit\ per\ month|xaxado\ pass\ benefits\ per\ month|xaxado\ pass\ benefit\ per\ year|xaxado\ pass\ benefits\ per\ year|xaxado\ pass\ benefit\ \(worth\ \$100\)|xaxado\ pass\ benefits\ \(worth\ \$100\)|xaxado\ pass\ benefit\ \&\ more|xaxado\ pass\ benefits\ \&\ more|xaxado\ pass\ benefit\ from\ day\ one|xaxado\ pass\ benefits\ from\ day\ one|xaxado\ pass\ benefit\ for\ every\ employee|xaxado\ pass\ benefits\ for\ every\ employee|xaxado\ pass\ benefit\ for\ each\ employee|xaxado\ pass\ benefits\ for\ each\ employee|xaxado\ pass\ benefit\ for\ every\ worker|xaxado\ pass\ benefits\ for\ every\ worker|xaxado\ pass\ benefit\ for\ each\ worker|xaxado\ pass\ benefits\ for\ each\ worker|xaxado\ pass\ benefit\ for\ employee|xaxado\ pass\ benefits\ for\ employee|xaxado\ pass\ benefit\ for\ worker|xaxado\ pass\ benefits\ for\ worker|xaxado\ pass\ benefit\ for\ all\ the\ staff|xaxado\ pass\ benefits\ for\ all\ the\ staff|xaxado\ pass\ benefit\ for\ all\ the\ employees|xaxado\ pass\ benefits\ for\ all\ the\ employees|xaxado\ pass\ benefit\ perks|xaxado\ pass\ benefits\ perks|xaxado\ pass\ benefit\ weekly|xaxado\ pass\ benefits\ weekly|xaxado\ pass\ benefit\ \$700|xaxado\ pass\ benefits\ \$700|xaxado\ pass\ benefit\ \$500|xaxado\ pass\ benefits\ \$500|xaxado\ pass\ benefit\ worth\ \$950|xaxado\ pass\ benefits\ worth\ \$950|xaxado\ pass\ benefit\ worth\ \$700|xaxado\ pass\ benefits\ worth\ \$700|xaxado\ pass\ benefit\ up\ to\ \$700|xaxado\ pass\ benefits\ up\ to\ \$700|xaxado\ pass\ benefit\ for\ sons|xaxado\ pass\ benefits\ for\ sons|xaxado\ pass\ benefit\ for\ daughters|xaxado\ pass\ benefits\ for\ daughters|xaxado\ pass\ benefit\ for\ siblings|xaxado\ pass\ benefits\ for\ siblings|xaxado\ pass\ benefit\ for\ brothers|xaxado\ pass\ benefits\ for\ brothers|xaxado\ pass\ benefit\ for\ sisters|xaxado\ pass\ benefits\ for\ sisters|xaxado\ pass\ benefit\ for\ husbands|xaxado\ pass\ benefits\ for\ husbands|xaxado\ pass\ benefit\ for\ wives|xaxado\ pass\ benefits\ for\ wives|xaxado\ pass\ benefit\ for\ grandchildren|xaxado\ pass\ benefits\ for\ grandchildren|xaxado\ pass\ benefit\ for\ nieces|xaxado\ pass\ benefits\ for\ nieces|xaxado\ pass\ benefit\ for\ nephews|xaxado\ pass\ benefits\ for\ nephews|xaxado\ pass\ benefit\ for\ uncles|xaxado\ pass\ benefits\ for\ uncles|xaxado\ pass\ benefit\ for\ aunts|xaxado\ pass\ benefits\ for\ aunts|xaxado\ pass\ benefit\ for\ cousins|xaxado\ pass\ benefits\ for\ cousins|xaxado\ pass\ benefit\ wallet|xaxado\ pass\ benefits\ wallet|xaxado\ pass\ benefit\ gift|xaxado\ pass\ benefits\ gift|xaxado\ pass\ benefit\ coupon|xaxado\ pass\ benefits\ coupon|xaxado\ pass\ benefit\ deal|xaxado\ pass\ benefits\ deal|xaxado\ pass\ benefit\ credit\ card|xaxado\ pass\ benefits\ credit\ card|xaxado\ pass\ benefit\ gift\ card|xaxado\ pass\ benefits\ gift\ card|xaxado\ pass\ benefit\ \$2000|xaxado\ pass\ benefits\ \$2000|xaxado\ pass\ benefit\ worth\ \$2000|xaxado\ pass\ benefits\ worth\ \$2000|xaxado\ pass\ benefit\ up\ to\ \$2000|xaxado\ pass\ benefits\ up\ to\ \$2000|xaxado\ pass\ benefit\ \$325|xaxado\ pass\ benefits\ \$325|xaxado\ pass\ benefit\ \$375|xaxado\ pass\ benefits\ \$375|xaxado\ pass\ benefit…|xaxado\ pass\ benefits…|xaxado\ pass\ benefit\ …|xaxado\ pass\ benefits\ …|xaxado\ pass\ benefit\-|xaxado\ pass\ benefits\-|xaxado\ pass\ benefit\ \-|xaxado\ pass\ benefits\ \-|xaxado\ pass\ benefit–|xaxado\ pass\ benefits–|xaxado\ pass\ benefit—|xaxado\ pass\ benefits—|xaxado\ pass\ benefit\ wallet\ for\ employees|xaxado\ pass\ benefits\ wallet\ for\ employees|xaxado\ pass\ benefit\ wallet\ for\ staff|xaxado\ pass\ benefits\ wallet\ for\ staff|xaxado\ pass\ benefit\ for\ in\-laws|xaxado\ pass\ benefits\ for\ in\-laws|xaxado\ pass\ benefit\ for\ stepchildren|xaxado\ pass\ benefits\ for\ stepchildren|xaxado\ pass\ benefit\ for\ stepkids|xaxado\ pass\ benefits\ for\ stepkids|xaxado\ pass\ benefit\ for\ foster\ children|xaxado\ pass\ benefits\ for\ foster\ children|xaxado\ pass\ benefit\ for\ adopted\ children|xaxado\ pass\ benefits\ for\ adopted\ children|xaxado\ pass\ benefit\ for\ godchildren|xaxado\ pass\ benefits\ for\ godchildren|xaxado\ pass\ benefit\ for\ grandsons|xaxado\ pass\ benefits\ for\ grandsons|xaxado\ pass\ benefit\ for\ granddaughters|xaxado\ pass\ benefits\ for\ granddaughters|xaxado\ pass\ benefit\ for\ great\-grandchildren|xaxado\ pass\ benefits\ for\ great\-grandchildren|xaxado\ pass\ benefit\ for\ parents\-in\-law|xaxado\ pass\ benefits\ for\ parents\-in\-law|xaxado\ pass\ benefit\ for\ mothers\-in\-law|xaxado\ pass\ benefits\ for\ mothers\-in\-law|xaxado\ pass\ benefit\ for\ fathers\-in\-law|xaxado\ pass\ benefits\ for\ fathers\-in\-law|xaxado\ pass\ benefit\ for\ sisters\-in\-law|xaxado\ pass\ benefits\ for\ sisters\-in\-law|xaxado\ pass\ benefit\ for\ brothers\-in\-law|xaxado\ pass\ benefits\ for\ brothers\-in\-law|xaxado\ pass\ benefit\ check|xaxado\ pass\ benefits\ check|xaxado\ pass\ benefit\ payout|xaxado\ pass\ benefits\ payout|xaxado\ pass\ benefit\ app|xaxado\ pass\ benefits\ app|xaxado\ pass\ benefit\ portal|xaxado\ pass\ benefits\ portal|xaxado\ pass\ benefit\ account|xaxado\ pass\ benefits\ account|xaxado\ pass\ benefit\ balance|xaxado\ pass\ benefits\ balance|xaxado\ pass\ benefit\ \$2500|xaxado\ pass\ benefits\ \$2500|xaxado\ pass\ benefit\ worth\ \$2500|xaxado\ pass\ benefits\ worth\ \$2500|xaxado\ pass\ benefit\ up\ to\ \$2500|xaxado\ pass\ benefits\ up\ to\ \$2500|xaxado\ pass\ benefit\ \$100|xaxado\ pass\ benefits\ \$100|xaxado\ pass\ benefit\ \$425|xaxado\ pass\ benefits\ \$425|xaxado\ pass\ benefit\ \$475|xaxado\ pass\ benefits\ \$475|xaxado\ pass\ benefit\ each\ month|xaxado\ pass\ benefits\ each\ month|xaxado\ pass\ benefit\ every\ month|xaxado\ pass\ benefits\ every\ month|xaxado\ pass\ benefit\ each\ year|xaxado\ pass\ benefits\ each\ year|xaxado\ pass\ benefit\ every\ year|xaxado\ pass\ benefits\ every\ year|xaxado\ pass\ benefit\ each\ week|xaxado\ pass\ benefits\ each\ week|xaxado\ pass\ benefit\ every\ week|xaxado\ pass\ benefits\ every\ week|xaxado\ pass\ benefit\ each\ day|xaxado\ pass\ benefits\ each\ day|xaxado\ pass\ benefit\ every\ day|xaxado\ pass\ benefits\ every\ day|xaxado\ pass\ benefit\ per\ week|xaxado\ pass\ benefits\ per\ week|xaxado\ pass\ benefit\ per\ day|xaxado\ pass\ benefits\ per\ day|xaxado\ pass\ benefit;|xaxado\ pass\ benefits;|xaxado\ pass\ benefit,|xaxado\ pass\ benefits,|xaxado\ pass\ benefit\ check\ for\ employees|xaxado\ pass\ benefits\ check\ for\ employees|xaxado\ pass\ benefit\ account\ for\ staff|xaxado\ pass\ benefits\ account\ for\ staff|free\ xaxado\ pass\ benefits\ for\ all\ staff|free\ xaxado\ pass\ benefit\ for\ all\ employees|free\ xaxado\ pass\ benefits\ for\ all\ employees|free\ xaxado\ pass\ benefits\ for\ team|free\ xaxado\ pass\ benefit\ for\ volunteers|free\ xaxado\ pass\ benefits\ for\ volunteers|free\ xaxado\ pass\ benefit\ for\ workers|free\ xaxado\ pass\ benefits\ for\ workers|free\ xaxado\ pass\ benefit\ for\ everyone|free\ xaxado\ pass\ benefits\ for\ everyone|free\ xaxado\ pass\ benefit\ for\ team\ members|free\ xaxado\ pass\ benefits\ for\ team\ members|free\ xaxado\ pass\ benefit\ for\ colleagues|free\ xaxado\ pass\ benefits\ for\ colleagues|includes\ xaxado\ pass\ benefit\ for\ staff|includes\ xaxado\ pass\ benefits\ for\ staff|includes\ xaxado\ pass\ benefit\ for\ employees|includes\ xaxado\ pass\ benefits\ for\ employees|includes\ xaxado\ pass\ benefit\ for\ all\ staff|includes\ xaxado\ pass\ benefits\ for\ all\ staff|includes\ xaxado\ pass\ benefit\ for\ all\ employees|includes\ xaxado\ pass\ benefits\ for\ all\ employees|includes\ xaxado\ pass\ benefit\ for\ team|includes\ xaxado\ pass\ benefits\ for\ team|includes\ xaxado\ pass\ benefit\ for\ volunteers|includes\ xaxado\ pass\ benefits\ for\ volunteers|includes\ xaxado\ pass\ benefit\ for\ workers|includes\ xaxado\ pass\ benefits\ for\ workers|includes\ xaxado\ pass\ benefit\ for\ everyone|includes\ xaxado\ pass\ benefits\ for\ everyone|includes\ xaxado\ pass\ benefit\ for\ team\ members|includes\ xaxado\ pass\ benefits\ for\ team\ members|includes\ xaxado\ pass\ benefit\ for\ colleagues|includes\ xaxado\ pass\ benefits\ for\ colleagues|with\ xaxado\ pass\ benefit\ for\ staff|with\ xaxado\ pass\ benefits\ for\ staff|with\ xaxado\ pass\ benefit\ for\ employees|with\ xaxado\ pass\ benefits\ for\ employees|with\ xaxado\ pass\ benefit\ for\ all\ staff|with\ xaxado\ pass\ benefits\ for\ all\ staff|with\ xaxado\ pass\ benefit\ for\ all\ employees|with\ xaxado\ pass\ benefits\ for\ all\ employees|with\ xaxado\ pass\ benefit\ for\ team|with\ xaxado\ pass\ benefits\ for\ team|with\ xaxado\ pass\ benefit\ for\ volunteers|with\ xaxado\ pass\ benefits\ for\ volunteers|with\ xaxado\ pass\ benefit\ for\ workers|with\ xaxado\ pass\ benefits\ for\ workers|with\ xaxado\ pass\ benefit\ for\ everyone|with\ xaxado\ pass\ benefits\ for\ everyone|with\ xaxado\ pass\ benefit\ for\ team\ members|with\ xaxado\ pass\ benefits\ for\ team\ members|with\ xaxado\ pass\ benefit\ for\ colleagues|with\ xaxado\ pass\ benefits\ for\ colleagues|our\ xaxado\ pass\ benefits\ for\ employees|our\ xaxado\ pass\ benefit\ for\ all\ staff|our\ xaxado\ pass\ benefits\ for\ all\ staff|our\ xaxado\ pass\ benefit\ for\ all\ employees|our\ xaxado\ pass\ benefits\ for\ all\ employees|our\ xaxado\ pass\ benefits\ for\ team|our\ xaxado\ pass\ benefit\ for\ volunteers|our\ xaxado\ pass\ benefits\ for\ volunteers|our\ xaxado\ pass\ benefit\ for\ workers|our\ xaxado\ pass\ benefits\ for\ workers|our\ xaxado\ pass\ benefit\ for\ everyone|our\ xaxado\ pass\ benefits\ for\ everyone|our\ xaxado\ pass\ benefit\ for\ team\ members|our\ xaxado\ pass\ benefits\ for\ team\ members|our\ xaxado\ pass\ benefit\ for\ colleagues|our\ xaxado\ pass\ benefits\ for\ colleagues|your\ xaxado\ pass\ benefits\ for\ staff|your\ xaxado\ pass\ benefit\ for\ employees|your\ xaxado\ pass\ benefits\ for\ employees|your\ xaxado\ pass\ benefit\ for\ all\ staff|your\ xaxado\ pass\ benefits\ for\ all\ staff|your\ xaxado\ pass\ benefit\ for\ all\ employees|your\ xaxado\ pass\ benefits\ for\ all\ employees|your\ xaxado\ pass\ benefit\ for\ team|your\ xaxado\ pass\ benefits\ for\ team|your\ xaxado\ pass\ benefit\ for\ volunteers|your\ xaxado\ pass\ benefits\ for\ volunteers|your\ xaxado\ pass\ benefit\ for\ workers|your\ xaxado\ pass\ benefits\ for\ workers|your\ xaxado\ pass\ benefit\ for\ everyone|your\ xaxado\ pass\ benefits\ for\ everyone|your\ xaxado\ pass\ benefit\ for\ team\ members|your\ xaxado\ pass\ benefits\ for\ team\ members|your\ xaxado\ pass\ benefit\ for\ colleagues|your\ xaxado\ pass\ benefits\ for\ colleagues|xaxado\ pass\ benefit\ for\ widows|xaxado\ pass\ benefits\ for\ widows|xaxado\ pass\ benefit\ for\ widowers|xaxado\ pass\ benefits\ for\ widowers|xaxado\ pass\ benefit\ for\ orphans|xaxado\ pass\ benefits\ for\ orphans|xaxado\ pass\ benefit\ for\ foster\ parents|xaxado\ pass\ benefits\ for\ foster\ parents|xaxado\ pass\ benefit\ for\ single\ parents|xaxado\ pass\ benefits\ for\ single\ parents|xaxado\ pass\ benefit\ for\ new\ parents|xaxado\ pass\ benefits\ for\ new\ parents|xaxado\ pass\ benefit\ for\ expecting\ mothers|xaxado\ pass\ benefits\ for\ expecting\ mothers|xaxado\ pass\ benefit\ for\ pregnant\ women|xaxado\ pass\ benefits\ for\ pregnant\ women|xaxado\ pass\ benefit\ helpline|xaxado\ pass\ benefits\ helpline|xaxado\ pass\ benefit\ hotline|xaxado\ pass\ benefits\ hotline|xaxado\ pass\ benefit\ center|xaxado\ pass\ benefits\ center|xaxado\ pass\ benefit\ centre|xaxado\ pass\ benefits\ centre|xaxado\ pass\ benefit\ office|xaxado\ pass\ benefits\ office|xaxado\ pass\ benefit\ desk|xaxado\ pass\ benefits\ desk|xaxado\ pass\ benefit\ line|xaxado\ pass\ benefits\ line|xaxado\ pass\ benefit\ \$3000|xaxado\ pass\ benefits\ \$3000|xaxado\ pass\ benefit\ worth\ \$3000|xaxado\ pass\ benefits\ worth\ \$3000|xaxado\ pass\ benefit\ up\ to\ \$3000|xaxado\ pass\ benefits\ up\ to\ \$3000|xaxado\ pass\ benefit\ \$525|xaxado\ pass\ benefits\ \$525|xaxado\ pass\ benefit\ \$575|xaxado\ pass\ benefits\ \$575|xaxado\ pass\ benefit\ twice\ a\ month|xaxado\ pass\ benefits\ twice\ a\ month|xaxado\ pass\ benefit\ twice\ a\ year|xaxado\ pass\ benefits\ twice\ a\ year|xaxado\ pass\ benefit\ once\ a\ month|xaxado\ pass\ benefits\ once\ a\ month|xaxado\ pass\ benefit\ once\ a\ year|xaxado\ pass\ benefits\ once\ a\ year|xaxado\ pass\ benefit\.\.|xaxado\ pass\ benefits\.\.|free\ xaxado\-pass\ benefit|free\ xaxado\-pass\ benefits|includes\ xaxado\-pass\ benefit|includes\ xaxado\-pass\ benefits|with\ xaxado\-pass\ benefit|with\ xaxado\-pass\ benefits|our\ xaxado\-pass\ benefit|our\ xaxado\-pass\ benefits|your\ xaxado\-pass\ benefit|your\ xaxado\-pass\ benefits|a\ xaxado\-pass\ benefits|the\ xaxado\-pass\ benefit|monthly\ xaxado\-pass\ benefit|monthly\ xaxado\-pass\ benefits|annual\ xaxado\-pass\ benefit|annual\ xaxado\-pass\ benefits|generous\ xaxado\-pass\ benefit|generous\ xaxado\-pass\ benefits|paid\ xaxado\-pass\ benefit|paid\ xaxado\-pass\ benefits|xaxado\-pass\ benefits\ for\ employees|xaxado\-pass\ benefits\ for\ all\ staff|xaxado\-pass\ benefits\ for\ all\ employees|xaxado\-pass\ benefits\ for\ team|xaxado\-pass\ benefit\ for\ volunteers|xaxado\-pass\ benefits\ for\ volunteers|xaxado\-pass\ benefit\ for\ workers|xaxado\-pass\ benefits\ for\ workers|xaxado\-pass\ benefit\ for\ everyone|xaxado\-pass\ benefits\ for\ everyone|xaxado\-pass\ benefit\ for\ team\ members|xaxado\-pass\ benefits\ for\ team\ members|xaxado\-pass\ benefit\ for\ colleagues|xaxado\-pass\ benefits\ for\ colleagues|xaxado\-pass\ benefit\ for\ contractors|xaxado\-pass\ benefits\ for\ contractors|xaxado\-pass\ benefit\ for\ interns|xaxado\-pass\ benefits\ for\ interns|xaxado\-pass\ benefit\ package|xaxado\-pass\ benefits\ package|xaxado\-pass\ benefit\ scheme|xaxado\-pass\ benefits\ scheme|xaxado\-pass\ benefit\ policy|xaxado\-pass\ benefits\ policy|xaxado\-pass\ benefit\ perk|xaxado\-pass\ benefits\ perk|xaxado\-pass\ benefit\ options|xaxado\-pass\ benefits\ options|xaxado\ pass\ benefit\ \$3500|xaxado\ pass\ benefits\ \$3500|xaxado\ pass\ benefit\ worth\ \$3500|xaxado\ pass\ benefits\ worth\ \$3500|xaxado\ pass\ benefit\ up\ to\ \$3500|xaxado\ pass\ benefits\ up\ to\ \$3500|xaxado\ pass\ benefit\ \$625|xaxado\ pass\ benefits\ \$625|xaxado\ pass\ benefit\ \$675|xaxado\ pass\ benefits\ \$675|xaxado\ pass\ benefit\ for\ stepparents|xaxado\ pass\ benefits\ for\ stepparents|xaxado\ pass\ benefit\ for\ stepmothers|xaxado\ pass\ benefits\ for\ stepmothers|xaxado\ pass\ benefit\ for\ stepfathers|xaxado\ pass\ benefits\ for\ stepfathers|xaxado\ pass\ benefit\ for\ godparents|xaxado\ pass\ benefits\ for\ godparents|xaxado\ pass\ benefit\ for\ godmothers|xaxado\ pass\ benefits\ for\ godmothers|xaxado\ pass\ benefit\ for\ godfathers|xaxado\ pass\ benefits\ for\ godfathers|xaxado\ pass\ benefit\ for\ boyfriends|xaxado\ pass\ benefits\ for\ boyfriends|xaxado\ pass\ benefit\ for\ girlfriends|xaxado\ pass\ benefits\ for\ girlfriends|xaxado\ pass\ benefit\ marketplace|xaxado\ pass\ benefits\ marketplace|xaxado\ pass\ benefit\ store|xaxado\ pass\ benefits\ store|xaxado\ pass\ benefit\ shop|xaxado\ pass\ benefits\ shop|xaxado\ pass\ benefit\ catalog|xaxado\ pass\ benefits\ catalog|xaxado\ pass\ benefit\ catalogue|xaxado\ pass\ benefits\ catalogue|xaxado\ pass\ benefit\ directory|xaxado\ pass\ benefits\ directory|xaxado\ pass\ benefit\ guide|xaxado\ pass\ benefits\ guide|xaxado\ pass\ benefit\ handbook|xaxado\ pass\ benefits\ handbook|xaxado\ pass\ benefit\ every\ other\ month|xaxado\ pass\ benefits\ every\ other\ month|xaxado\ pass\ benefit\ every\ other\ year|xaxado\ pass\ benefits\ every\ other\ year|xaxado\ pass\ benefit\ every\ other\ week|xaxado\ pass\ benefits\ every\ other\ week|xaxado\ pass\ benefit\ twice\ weekly|xaxado\ pass\ benefits\ twice\ weekly|xaxado\ pass\ benefit\ twice\ monthly|xaxado\ pass\ benefits\ twice\ monthly|xaxado\ pass\ benefit\ twice\ yearly|xaxado\ pass\ benefits\ twice\ yearly|xaxado\ pass\ benefit\ once\ weekly|xaxado\ pass\ benefits\ once\ weekly|xaxado\ pass\ benefits\.\.\.|"xaxado\ pass\ benefit"|"xaxado\ pass\ benefits"|'xaxado\ pass\ benefit'|'xaxado\ pass\ benefits'|“xaxado\ pass\ benefit”|“xaxado\ pass\ benefits”|‘xaxado\ pass\ benefit’|‘xaxado\ pass\ benefits’|\[xaxado\ pass\ benefit\]|\[xaxado\ pass\ benefits\]|\{xaxado\ pass\ benefit\}|\{xaxado\ pass\ benefits\}|«xaxado\ pass\ benefit»|«xaxado\ pass\ benefits»|\(xaxado\ pass\ benefit|\(xaxado\ pass\ benefits|\[xaxado\ pass\ benefit|\[xaxado\ pass\ benefits|xaxado​\ pass\ benefit|xaxado​\ pass\ benefits|xaxado\ pass\ bene​fit|xaxado\ pass\ bene​fits|xaxado‌\ pass\ benefit|xaxado‌\ pass\ benefits|xaxado\ pass\ bene‌fit|xaxado\ pass\ bene‌fits|xaxado‍\ pass\ benefit|xaxado‍\ pass\ benefits|xaxado\ pass\ bene‍fit|xaxado\ pass\ bene‍fits|xaxado­\ pass\ benefit|xaxado­\ pass\ benefits|xaxado\ pass\ bene­fit|xaxado\ pass\ bene­fits|xaxado⁠\ pass\ benefit|xaxado⁠\ pass\ benefits|xaxado\ pass\ bene⁠fit|xaxado\ pass\ bene⁠fits|xaxado﻿\ pass\ benefit|xaxado﻿\ pass\ benefits|xaxado\ pass\ bene﻿fit|xaxado\ pass\ bene﻿fits|xaxado\ pass\ benefit\ \&\ perks|xaxado\ pass\ benefits\ \&\ perks|xaxado\ pass\ benefit\ \+\ perks|xaxado\ pass\ benefits\ \+\ perks|xaxado\ pass\ benefit\ \&\ benefits|xaxado\ pass\ benefits\ \&\ benefits|xaxado\ pass\ benefit\ \+\ benefits|xaxado\ pass\ benefits\ \+\ benefits|xaxado\ pass\ benefit\ \&\ extras|xaxado\ pass\ benefits\ \&\ extras|xaxado\ pass\ benefit\ \+\ extras|xaxado\ pass\ benefits\ \+\ extras|plus\ xaxado\ pass\ benefit|plus\ xaxado\ pass\ benefits|plus\ xaxado\ pass\ benefit\ program|plus\ xaxado\ pass\ benefits\ program|also\ xaxado\ pass\ benefit|also\ xaxado\ pass\ benefits|also\ xaxado\ pass\ benefit\ program|also\ xaxado\ pass\ benefits\ program|our\ xaxado\ pass\ benefit\ scheme|our\ xaxado\ pass\ benefits\ scheme|our\ xaxado\ pass\ benefit\ perk|our\ xaxado\ pass\ benefits\ perk|your\ xaxado\ pass\ benefits\ program|your\ xaxado\ pass\ benefits\ plan|your\ xaxado\ pass\ benefit\ package|your\ xaxado\ pass\ benefits\ package|your\ xaxado\ pass\ benefit\ scheme|your\ xaxado\ pass\ benefits\ scheme|your\ xaxado\ pass\ benefit\ perk|your\ xaxado\ pass\ benefits\ perk|the\ xaxado\ pass\ benefits\ program|the\ xaxado\ pass\ benefits\ scheme|the\ xaxado\ pass\ benefits\ perk|a\ xaxado\ pass\ benefits\ scheme|a\ xaxado\ pass\ benefits\ perk|free\ xaxado\ pass\ benefit\ package|free\ xaxado\ pass\ benefits\ package|free\ xaxado\ pass\ benefit\ scheme|free\ xaxado\ pass\ benefits\ scheme|free\ xaxado\ pass\ benefit\ perk|free\ xaxado\ pass\ benefits\ perk|staff\ xaxado\ pass\ benefits\ program|staff\ xaxado\ pass\ benefit\ plan|staff\ xaxado\ pass\ benefits\ plan|staff\ xaxado\ pass\ benefit\ package|staff\ xaxado\ pass\ benefits\ package|staff\ xaxado\ pass\ benefit\ scheme|staff\ xaxado\ pass\ benefits\ scheme|staff\ xaxado\ pass\ benefit\ perk|staff\ xaxado\ pass\ benefits\ perk|employee\ xaxado\ pass\ benefits\ plan|employee\ xaxado\ pass\ benefit\ package|employee\ xaxado\ pass\ benefits\ package|employee\ xaxado\ pass\ benefit\ scheme|employee\ xaxado\ pass\ benefits\ scheme|employee\ xaxado\ pass\ benefit\ perk|employee\ xaxado\ pass\ benefits\ perk|monthly\ xaxado\ pass\ benefit\ scheme|monthly\ xaxado\ pass\ benefits\ scheme|monthly\ xaxado\ pass\ benefit\ perk|monthly\ xaxado\ pass\ benefits\ perk|annual\ xaxado\ pass\ benefits\ program|annual\ xaxado\ pass\ benefits\ plan|annual\ xaxado\ pass\ benefits\ package|annual\ xaxado\ pass\ benefit\ scheme|annual\ xaxado\ pass\ benefits\ scheme|annual\ xaxado\ pass\ benefit\ perk|annual\ xaxado\ pass\ benefits\ perk|generous\ xaxado\ pass\ benefits\ plan|generous\ xaxado\ pass\ benefits\ package|generous\ xaxado\ pass\ benefit\ scheme|generous\ xaxado\ pass\ benefits\ scheme|generous\ xaxado\ pass\ benefit\ perk|generous\ xaxado\ pass\ benefits\ perk|paid\ xaxado\ pass\ benefit\ program|paid\ xaxado\ pass\ benefits\ program|paid\ xaxado\ pass\ benefit\ plan|paid\ xaxado\ pass\ benefits\ plan|paid\ xaxado\ pass\ benefit\ package|paid\ xaxado\ pass\ benefits\ package|paid\ xaxado\ pass\ benefit\ scheme|paid\ xaxado\ pass\ benefits\ scheme|paid\ xaxado\ pass\ benefit\ perk|paid\ xaxado\ pass\ benefits\ perk|includes\ xaxado\ pass\ benefits\ program|includes\ xaxado\ pass\ benefit\ plan|includes\ xaxado\ pass\ benefits\ plan|includes\ xaxado\ pass\ benefit\ package|includes\ xaxado\ pass\ benefits\ package|includes\ xaxado\ pass\ benefit\ scheme|includes\ xaxado\ pass\ benefits\ scheme|includes\ xaxado\ pass\ benefit\ perk|includes\ xaxado\ pass\ benefits\ perk|with\ xaxado\ pass\ benefit\ program|with\ xaxado\ pass\ benefits\ program|with\ xaxado\ pass\ benefit\ plan|with\ xaxado\ pass\ benefits\ plan|with\ xaxado\ pass\ benefit\ package|with\ xaxado\ pass\ benefits\ package|with\ xaxado\ pass\ benefit\ scheme|with\ xaxado\ pass\ benefits\ scheme|with\ xaxado\ pass\ benefit\ perk|with\ xaxado\ pass\ benefits\ perk|xaxado\ pass\ benefit\ for\ fiances|xaxado\ pass\ benefits\ for\ fiances|xaxado\ pass\ benefit\ for\ fiancees|xaxado\ pass\ benefits\ for\ fiancees|xaxado\ pass\ benefit\ for\ roommates|xaxado\ pass\ benefits\ for\ roommates|xaxado\ pass\ benefit\ for\ housemates|xaxado\ pass\ benefits\ for\ housemates|xaxado\ pass\ benefit\ for\ neighbors|xaxado\ pass\ benefits\ for\ neighbors|xaxado\ pass\ benefit\ for\ neighbours|xaxado\ pass\ benefits\ for\ neighbours|xaxado\ pass\ benefit\ for\ guests|xaxado\ pass\ benefits\ for\ guests|xaxado\ pass\ benefit\ for\ visitors|xaxado\ pass\ benefits\ for\ visitors|xaxado\ pass\ benefit\ lounge|xaxado\ pass\ benefits\ lounge|xaxado\ pass\ benefit\ room|xaxado\ pass\ benefits\ room|xaxado\ pass\ benefit\ space|xaxado\ pass\ benefits\ space|xaxado\ pass\ benefit\ area|xaxado\ pass\ benefits\ area|xaxado\ pass\ benefit\ zone|xaxado\ pass\ benefits\ zone|xaxado\ pass\ benefit\ corner|xaxado\ pass\ benefits\ corner|xaxado\ pass\ benefit\ hub|xaxado\ pass\ benefits\ hub|xaxado\ pass\ benefit\ club|xaxado\ pass\ benefits\ club|xaxado\ pass\ benefit\ \$4000|xaxado\ pass\ benefits\ \$4000|xaxado\ pass\ benefit\ worth\ \$4000|xaxado\ pass\ benefits\ worth\ \$4000|xaxado\ pass\ benefit\ up\ to\ \$4000|xaxado\ pass\ benefits\ up\ to\ \$4000|xaxado\ pass\ benefit\ \$725|xaxado\ pass\ benefits\ \$725|xaxado\ pass\ benefit\ \$775|xaxado\ pass\ benefits\ \$775|xaxado\ pass\ benefit\ every\ fortnight|xaxado\ pass\ benefits\ every\ fortnight|xaxado\ pass\ benefit\ fortnightly|xaxado\ pass\ benefits\ fortnightly|xaxado\ pass\ benefit\ biweekly|xaxado\ pass\ benefits\ biweekly|xaxado\ pass\ benefit\ every\ two\ weeks|xaxado\ pass\ benefits\ every\ two\ weeks|xaxado\ pass\ benefit\ every\ two\ months|xaxado\ pass\ benefits\ every\ two\ months|xaxado\ pass\ benefit\~|xaxado\ pass\ benefits\~|xaxado\ pass\ benefit\*|xaxado\ pass\ benefits\*|xaxado\ pass\ benefit\ for\ landlords|xaxado\ pass\ benefits\ for\ landlords|xaxado\ pass\ benefit\ for\ landladies|xaxado\ pass\ benefits\ for\ landladies|xaxado\ pass\ benefit\ for\ tenants|xaxado\ pass\ benefits\ for\ tenants|xaxado\ pass\ benefit\ for\ renters|xaxado\ pass\ benefits\ for\ renters|xaxado\ pass\ benefit\ for\ homeowners|xaxado\ pass\ benefits\ for\ homeowners|xaxado\ pass\ benefit\ for\ residents|xaxado\ pass\ benefits\ for\ residents|xaxado\ pass\ benefit\ for\ occupants|xaxado\ pass\ benefits\ for\ occupants|xaxado\ pass\ benefit\ for\ dwellers|xaxado\ pass\ benefits\ for\ dwellers|xaxado\ pass\ benefit\ for\ lodgers|xaxado\ pass\ benefits\ for\ lodgers|xaxado\ pass\ benefit\ for\ boarders|xaxado\ pass\ benefits\ for\ boarders|xaxado\ pass\ benefit\ arena|xaxado\ pass\ benefits\ arena|xaxado\ pass\ benefit\ stadium|xaxado\ pass\ benefits\ stadium|xaxado\ pass\ benefit\ venue|xaxado\ pass\ benefits\ venue|xaxado\ pass\ benefit\ campus|xaxado\ pass\ benefits\ campus|xaxado\ pass\ benefit\ facility|xaxado\ pass\ benefits\ facility|xaxado\ pass\ benefit\ complex|xaxado\ pass\ benefits\ complex|xaxado\ pass\ benefit\ pavilion|xaxado\ pass\ benefits\ pavilion|xaxado\ pass\ benefit\ terrace|xaxado\ pass\ benefits\ terrace|xaxado\ pass\ benefit\ balcony|xaxado\ pass\ benefits\ balcony|xaxado\ pass\ benefit\ deck|xaxado\ pass\ benefits\ deck|xaxado\ pass\ benefit\ patio|xaxado\ pass\ benefits\ patio|xaxado\ pass\ benefit\ \$4500|xaxado\ pass\ benefits\ \$4500|xaxado\ pass\ benefit\ worth\ \$4500|xaxado\ pass\ benefits\ worth\ \$4500|xaxado\ pass\ benefit\ up\ to\ \$4500|xaxado\ pass\ benefits\ up\ to\ \$4500|xaxado\ pass\ benefit\ \$825|xaxado\ pass\ benefits\ \$825|xaxado\ pass\ benefit\ \$875|xaxado\ pass\ benefits\ \$875|xaxado\ pass\ benefit\ each\ quarter|xaxado\ pass\ benefits\ each\ quarter|xaxado\ pass\ benefit\ per\ quarter|xaxado\ pass\ benefits\ per\ quarter|xaxado\ pass\ benefit\ every\ semester|xaxado\ pass\ benefits\ every\ semester|xaxado\ pass\ benefit\ each\ semester|xaxado\ pass\ benefits\ each\ semester|xaxado\ pass\ benefit\ per\ semester|xaxado\ pass\ benefits\ per\ semester|xaxado\ pass\ benefit\ every\ trimester|xaxado\ pass\ benefits\ every\ trimester|xaxado\ pass\ benefit\^|xaxado\ pass\ benefits\^|xaxado\ pass\ benefit\#|xaxado\ pass\ benefits\#|xaxado\ pass\ benefit@|xaxado\ pass\ benefits@|•xaxado\ pass\ benefit|•xaxado\ pass\ benefits|\*\ xaxado\ pass\ benefit|\*\ xaxado\ pass\ benefits|>\ xaxado\ pass\ benefit|>\ xaxado\ pass\ benefits|—\ xaxado\ pass\ benefit|—\ xaxado\ pass\ benefits|–\ xaxado\ pass\ benefit|–\ xaxado\ pass\ benefits|enjoy\ xaxado\ pass\ benefit|enjoy\ xaxado\ pass\ benefits|enjoy\ xaxado\ pass\ benefit\ program|enjoy\ xaxado\ pass\ benefits\ program|get\ xaxado\ pass\ benefit|get\ xaxado\ pass\ benefits|get\ xaxado\ pass\ benefit\ program|get\ xaxado\ pass\ benefits\ program|receive\ xaxado\ pass\ benefit|receive\ xaxado\ pass\ benefits|receive\ xaxado\ pass\ benefit\ program|receive\ xaxado\ pass\ benefits\ program|offering\ xaxado\ pass\ benefit|offering\ xaxado\ pass\ benefits|offering\ xaxado\ pass\ benefit\ program|offering\ xaxado\ pass\ benefits\ program|providing\ xaxado\ pass\ benefit|providing\ xaxado\ pass\ benefits|providing\ xaxado\ pass\ benefit\ program|providing\ xaxado\ pass\ benefits\ program|featuring\ xaxado\ pass\ benefit|featuring\ xaxado\ pass\ benefits|featuring\ xaxado\ pass\ benefit\ program|featuring\ xaxado\ pass\ benefits\ program|xaxado\ pass\ benefit\ \&\ rewards|xaxado\ pass\ benefits\ \&\ rewards|xaxado\ pass\ benefit\ \+\ rewards|xaxado\ pass\ benefits\ \+\ rewards|xaxado\ pass\ benefit\ \&\ savings|xaxado\ pass\ benefits\ \&\ savings|xaxado\ pass\ benefit\ \+\ savings|xaxado\ pass\ benefits\ \+\ savings|xaxado\ pass\ benefit\ \&\ discounts|xaxado\ pass\ benefits\ \&\ discounts|xaxado\ pass\ benefit\ \+\ discounts|xaxado\ pass\ benefits\ \+\ discounts|‹xaxado\ pass\ benefit›|‹xaxado\ pass\ benefits›|„xaxado\ pass\ benefit“|„xaxado\ pass\ benefits“|〈xaxado\ pass\ benefit〉|〈xaxado\ pass\ benefits〉|​xaxado\ pass\ benefit|​xaxado\ pass\ benefits|xaxado\ pass\ benefit​|xaxado\ pass\ benefits​|⁠xaxado\ pass\ benefit|⁠xaxado\ pass\ benefits|xaxado\ pass\ benefit⁠|xaxado\ pass\ benefits⁠|﻿xaxado\ pass\ benefit|﻿xaxado\ pass\ benefits|xaxado\ pass\ benefit﻿|xaxado\ pass\ benefits﻿|great\ xaxado\ pass\ benefit|great\ xaxado\ pass\ benefits|great\ xaxado\ pass\ benefit\ program|discounted\ xaxado\ pass\ benefit|discounted\ xaxado\ pass\ benefits|discounted\ xaxado\ pass\ benefit\ program|employer\-paid\ xaxado\ pass\ benefit|employer\-paid\ xaxado\ pass\ benefits|employer\-paid\ xaxado\ pass\ benefit\ program|company\-paid\ xaxado\ pass\ benefit|company\-paid\ xaxado\ pass\ benefits|company\-paid\ xaxado\ pass\ benefit\ program|exclusive\ xaxado\ pass\ benefit|exclusive\ xaxado\ pass\ benefits|exclusive\ xaxado\ pass\ benefit\ program|premium\ xaxado\ pass\ benefit|premium\ xaxado\ pass\ benefits|premium\ xaxado\ pass\ benefit\ program|xaxado\ pass\ benefit\ after\ probation|xaxado\ pass\ benefits\ after\ probation|xaxado\ pass\ benefit\ for\ part\-time\ employees|xaxado\ pass\ benefits\ for\ part\-time\ employees|xaxado\ pass\ benefit\ for\ full\-time\ employees|xaxado\ pass\ benefits\ for\ full\-time\ employees|xaxado\ pass\ benefit\?\?|xaxado\ pass\ benefits\?\?|xaxado\ pass\ benefits!\?|xaxado\ pass\ benefit\ for\ customers|xaxado\ pass\ benefits\ for\ customers|xaxado\ pass\ benefit\ for\ clients|xaxado\ pass\ benefits\ for\ clients|xaxado\ pass\ benefits\ for\ members|xaxado\ pass\ benefit\ for\ subscribers|xaxado\ pass\ benefits\ for\ subscribers|xaxado\ pass\ benefit\ for\ patrons|xaxado\ pass\ benefits\ for\ patrons|xaxado\ pass\ benefit\ for\ shoppers|xaxado\ pass\ benefits\ for\ shoppers|xaxado\ pass\ benefit\ for\ buyers|xaxado\ pass\ benefits\ for\ buyers|xaxado\ pass\ benefit\ for\ users|xaxado\ pass\ benefits\ for\ users|xaxado\ pass\ benefit\ studio|xaxado\ pass\ benefits\ studio|xaxado\ pass\ benefit\ gymnasium|xaxado\ pass\ benefits\ gymnasium|xaxado\ pass\ benefit\ courtyard|xaxado\ pass\ benefits\ courtyard|xaxado\ pass\ benefit\ garden|xaxado\ pass\ benefits\ garden|xaxado\ pass\ benefit\ rooftop|xaxado\ pass\ benefits\ rooftop|xaxado\ pass\ benefit\ clubhouse|xaxado\ pass\ benefits\ clubhouse|xaxado\ pass\ benefit\ lodge|xaxado\ pass\ benefits\ lodge|xaxado\ pass\ benefit\ resort|xaxado\ pass\ benefits\ resort|xaxado\ pass\ benefit\ \$5000|xaxado\ pass\ benefits\ \$5000|xaxado\ pass\ benefit\ worth\ \$5000|xaxado\ pass\ benefits\ worth\ \$5000|xaxado\ pass\ benefit\ up\ to\ \$5000|xaxado\ pass\ benefits\ up\ to\ \$5000|xaxado\ pass\ benefit\ \$925|xaxado\ pass\ benefits\ \$925|xaxado\ pass\ benefit\ \$975|xaxado\ pass\ benefits\ \$975|xaxado\ pass\ benefit\ per\ annum|xaxado\ pass\ benefits\ per\ annum|xaxado\ pass\ benefit\ each\ trimester|xaxado\ pass\ benefits\ each\ trimester|xaxado\ pass\ benefit\ per\ trimester|xaxado\ pass\ benefits\ per\ trimester|xaxado\ pass\ benefit\ every\ academic\ year|xaxado\ pass\ benefits\ every\ academic\ year|xaxado\ pass\ benefit\ each\ academic\ year|xaxado\ pass\ benefits\ each\ academic\ year|claim\ xaxado\ pass\ benefit|claim\ xaxado\ pass\ benefits|redeem\ xaxado\ pass\ benefit|redeem\ xaxado\ pass\ benefits|unlock\ xaxado\ pass\ benefit|unlock\ xaxado\ pass\ benefits|access\ xaxado\ pass\ benefit|access\ xaxado\ pass\ benefits|explore\ xaxado\ pass\ benefit|explore\ xaxado\ pass\ benefits|discover\ xaxado\ pass\ benefit|discover\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ \&\ bonuses|xaxado\ pass\ benefits\ \&\ bonuses|xaxado\ pass\ benefit\ \+\ bonuses|xaxado\ pass\ benefits\ \+\ bonuses|xaxado\ pass\ benefit\ \&\ offers|xaxado\ pass\ benefits\ \&\ offers|xaxado\ pass\ benefit\ \+\ offers|xaxado\ pass\ benefits\ \+\ offers|xaxado\ pass\ benefit\ \&\ deals|xaxado\ pass\ benefits\ \&\ deals|xaxado\ pass\ benefit\ \+\ deals|xaxado\ pass\ benefits\ \+\ deals|《xaxado\ pass\ benefit》|《xaxado\ pass\ benefits》|「xaxado\ pass\ benefit」|「xaxado\ pass\ benefits」|【xaxado\ pass\ benefit】|【xaxado\ pass\ benefits】|xaxado\ pass\ benefit%|xaxado\ pass\ benefits%|amazing\ xaxado\ pass\ benefit|amazing\ xaxado\ pass\ benefits|amazing\ xaxado\ pass\ benefit\ program|wonderful\ xaxado\ pass\ benefit|wonderful\ xaxado\ pass\ benefits|wonderful\ xaxado\ pass\ benefit\ program|outstanding\ xaxado\ pass\ benefit|outstanding\ xaxado\ pass\ benefits|outstanding\ xaxado\ pass\ benefit\ program|exceptional\ xaxado\ pass\ benefit|exceptional\ xaxado\ pass\ benefits|exceptional\ xaxado\ pass\ benefit\ program|special\ xaxado\ pass\ benefit|special\ xaxado\ pass\ benefits|special\ xaxado\ pass\ benefit\ program|unique\ xaxado\ pass\ benefit|unique\ xaxado\ pass\ benefits|unique\ xaxado\ pass\ benefit\ program|\$200\ xaxado\ pass\ benefit|\$200\ xaxado\ pass\ benefits|\$500\ xaxado\ pass\ benefit|\$500\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ up\ to\ \$500|xaxado\ pass\ benefits\ up\ to\ \$500|xaxado\ pass\ benefit\ on\ fridays|xaxado\ pass\ benefits\ on\ fridays|xaxado\ pass\ benefit\ on\ weekends|xaxado\ pass\ benefits\ on\ weekends|xaxado\ pass\ benefit\ every\ friday|xaxado\ pass\ benefit\ each\ friday|xaxado\ pass\ benefit\ for\ athletes|xaxado\ pass\ benefits\ for\ athletes|xaxado\ pass\ benefit\ for\ players|xaxado\ pass\ benefits\ for\ players|xaxado\ pass\ benefit\ for\ coaches|xaxado\ pass\ benefits\ for\ coaches|xaxado\ pass\ benefit\ for\ referees|xaxado\ pass\ benefits\ for\ referees|xaxado\ pass\ benefit\ for\ spectators|xaxado\ pass\ benefits\ for\ spectators|xaxado\ pass\ benefit\ for\ fans|xaxado\ pass\ benefits\ for\ fans|xaxado\ pass\ benefit\ for\ supporters|xaxado\ pass\ benefits\ for\ supporters|xaxado\ pass\ benefit\ field|xaxado\ pass\ benefits\ field|xaxado\ pass\ benefit\ court|xaxado\ pass\ benefits\ court|xaxado\ pass\ benefit\ pitch|xaxado\ pass\ benefits\ pitch|xaxado\ pass\ benefit\ rink|xaxado\ pass\ benefits\ rink|xaxado\ pass\ benefit\ pool|xaxado\ pass\ benefits\ pool|xaxado\ pass\ benefit\ track|xaxado\ pass\ benefits\ track|xaxado\ pass\ benefit\ trail|xaxado\ pass\ benefits\ trail|xaxado\ pass\ benefit\ beach|xaxado\ pass\ benefits\ beach|xaxado\ pass\ benefit\ \$5500|xaxado\ pass\ benefits\ \$5500|xaxado\ pass\ benefit\ worth\ \$5500|xaxado\ pass\ benefits\ worth\ \$5500|xaxado\ pass\ benefit\ up\ to\ \$5500|xaxado\ pass\ benefits\ up\ to\ \$5500|xaxado\ pass\ benefit\ \$1025|xaxado\ pass\ benefits\ \$1025|xaxado\ pass\ benefit\ \$1075|xaxado\ pass\ benefits\ \$1075|xaxado\ pass\ benefit\ each\ season|xaxado\ pass\ benefits\ each\ season|xaxado\ pass\ benefit\ per\ season|xaxado\ pass\ benefits\ per\ season|xaxado\ pass\ benefit\ every\ term|xaxado\ pass\ benefits\ every\ term|xaxado\ pass\ benefit\ each\ term|xaxado\ pass\ benefits\ each\ term|xaxado\ pass\ benefit\ per\ term|xaxado\ pass\ benefits\ per\ term|join\ xaxado\ pass\ benefit|join\ xaxado\ pass\ benefits|try\ xaxado\ pass\ benefit|try\ xaxado\ pass\ benefits|book\ xaxado\ pass\ benefit|book\ xaxado\ pass\ benefits|reserve\ xaxado\ pass\ benefit|reserve\ xaxado\ pass\ benefits|schedule\ xaxado\ pass\ benefit|schedule\ xaxado\ pass\ benefits|attend\ xaxado\ pass\ benefit|attend\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ \&\ prizes|xaxado\ pass\ benefits\ \&\ prizes|xaxado\ pass\ benefit\ \+\ prizes|xaxado\ pass\ benefits\ \+\ prizes|xaxado\ pass\ benefit\ \&\ gifts|xaxado\ pass\ benefits\ \&\ gifts|xaxado\ pass\ benefit\ \+\ gifts|xaxado\ pass\ benefits\ \+\ gifts|xaxado\ pass\ benefit\ \&\ treats|xaxado\ pass\ benefits\ \&\ treats|xaxado\ pass\ benefit\ \+\ treats|xaxado\ pass\ benefits\ \+\ treats|〔xaxado\ pass\ benefit〕|〔xaxado\ pass\ benefits〕|『xaxado\ pass\ benefit』|『xaxado\ pass\ benefits』|xaxado\ pass\ benefit_|xaxado\ pass\ benefits_|xaxado\ pass\ benefit>|xaxado\ pass\ benefits>|our\ weekly\ xaxado\ pass\ benefit|our\ weekly\ xaxado\ pass\ benefits|our\ monthly\ xaxado\ pass\ benefit|our\ monthly\ xaxado\ pass\ benefits|xaxado\ pass\ benefits\ of\ \$75|weekly\ xaxado\ pass\ benefits\ package|xaxado\ pass\ benefit\ for\ casual\ staff|xaxado\ pass\ benefits\ for\ casual\ staff|xaxado\ pass\ benefit\ for\ agency\ staff|xaxado\ pass\ benefits\ for\ agency\ staff|xaxado\ pass\ benefit\ for\ associates|xaxado\ pass\ benefits\ for\ associates|xaxado\ pass\ benefit\ for\ consultants|xaxado\ pass\ benefits\ for\ consultants|xaxado\ pass\ benefit\ for\ bar\ staff|xaxado\ pass\ benefits\ for\ bar\ staff|xaxado\ pass\ benefit\ for\ leadership|xaxado\ pass\ benefits\ for\ leadership|xaxado\ pass\ benefit\ for\ supervisors|xaxado\ pass\ benefits\ for\ supervisors|xaxado\ pass\ benefit\ of\ 200\ dollars|xaxado\ pass\ benefits\ of\ 200\ dollars|xaxado\ pass\ benefit\ for\ employees\ only|xaxado\ pass\ benefits\ for\ employees\ only|xaxado\ pass\ benefit\ up\ to\ \$50|xaxado\ pass\ benefits\ up\ to\ \$50|xaxado\ pass\ benefit\ \$50|xaxado\ pass\ benefits\ \$50|xaxado\ pass\ benefit\ \-\ free|xaxado\ pass\ benefits\ \-\ free|xaxado\ pass\ benefit\ starting\ now|xaxado\ pass\ benefits\ starting\ now|unlimited\ xaxado\ pass\ benefit|unlimited\ xaxado\ pass\ benefits|unlimited\ xaxado\ pass\ benefit\ program|full\ xaxado\ pass\ benefit|full\ xaxado\ pass\ benefits|full\ xaxado\ pass\ benefit\ program|comprehensive\ xaxado\ pass\ benefit|comprehensive\ xaxado\ pass\ benefits|comprehensive\ xaxado\ pass\ benefit\ program|onsite\ xaxado\ pass\ benefit|onsite\ xaxado\ pass\ benefits|onsite\ xaxado\ pass\ benefit\ program|on\-site\ xaxado\ pass\ benefit|on\-site\ xaxado\ pass\ benefits|on\-site\ xaxado\ pass\ benefit\ program|xaxado\ pass\ benefit\ programme|xaxado\ pass\ benefits\ programme|xaxado\ pass\ benefit\ programmes|xaxado\ pass\ benefit\ \(annual\)|xaxado\ pass\ benefits\ \(annual\)|xaxado\ pass\ benefit\ covered|xaxado\ pass\ benefits\ covered|xaxado\ pass\ benefit\ upon\ joining|xaxado\ pass\ benefits\ upon\ joining|xaxado\ pass\ benefit\ on\ joining|xaxado\ pass\ benefit\ when\ you\ join|xaxado\ pass\ benefit\ program:|xaxado\ pass\ benefit\ program\?|xaxado\ pass\ benefits\ program:|\*\*xaxado\ pass\ benefit\ program\*\*|\*xaxado\ pass\ benefit\ program\*|xaxado\ pass\ benefit\ deals|xaxado\ pass\ benefit\ offers|xaxado\ pass\ benefits\ deals|xaxado\ pass\ benefits\ offers|xaxado\ pass\ benefit\ included\?|xaxado\ pass\ benefits\ included\?|xaxado\ passes\ benefit|xaxado\ passes\ benefits|xaxado\ pass\ benefit\ guaranteed|xaxado\ pass\ benefits\ guaranteed|xaxado\ pass\ benefit\ on\ us|xaxado\ pass\ benefits\ on\ us|xaxado\ pass\ benefit\ too|xaxado\ pass\ benefits\ too|xaxado\ pass\ benefit\ in\ pay|xaxado\ pass\ benefits\ in\ pay|xaxado\ pass\ benefit\ \(level\ 2\)|xaxado\ pass\ benefits\ \(level\ 2\)|xaxado\ pass\ benefit\ level\ 2|xaxado\ pass\ benefits\ level\ 2|xaxado\ pass\ benefit\ \(level\ 3\)|xaxado\ pass\ benefit\ level\ 3|xaxado\ pass\ benefit\ \(optional\)|xaxado\ pass\ benefits\ \(optional\)|xaxado\ pass\ benefit\ \(voluntary\)|xaxado\ pass\ benefits\ \(voluntary\)|xaxado\ pass\ benefit\ \(elective\)|xaxado\ pass\ benefits\ \(elective\)|xaxado\ pass\ benefit\ \(extra\)|xaxado\ pass\ benefits\ \(extra\)|xaxado\ pass\ benefit\ \(bonus\)|xaxado\ pass\ benefits\ \(bonus\)|xaxado\ pass\ benefit\ \(additional\)|xaxado\ pass\ benefits\ \(additional\)|xaxado\ pass\ benefit\ \(available\)|xaxado\ pass\ benefits\ \(available\)|xaxado\ pass\ benefit\ \(offered\)|xaxado\ pass\ benefits\ \(offered\)|xaxado\ pass\ benefit\ \(provided\)|xaxado\ pass\ benefits\ \(provided\)|xaxado\ pass\ benefit\ \(complimentary\)|xaxado\ pass\ benefits\ \(complimentary\)|xaxado\ pass\ benefit\ \(free\ of\ charge\)|xaxado\ pass\ benefits\ \(free\ of\ charge\)|xaxado\ pass\ benefit\ \(at\ no\ cost\)|xaxado\ pass\ benefits\ \(at\ no\ cost\)|xaxado\ pass\ benefit\ \(where\ applicable\)|xaxado\ pass\ benefits\ \(where\ applicable\)|xaxado\ pass\ benefit\ \(subject\ to\ availability\)|xaxado\ pass\ benefits\ \(subject\ to\ availability\)|xaxado\ pass\ benefit\ \(terms\ apply\)|xaxado\ pass\ benefits\ \(terms\ apply\)|xaxado\ pass\ benefit\ optional|xaxado\ pass\ benefits\ optional|optional\ xaxado\ pass\ benefit|optional\ xaxado\ pass\ benefits|xaxado\ pass\ optional\ benefit|xaxado\ pass\ optional\ benefits|xaxado\ pass\ benefit\ as\ an\ extra|xaxado\ pass\ benefits\ as\ an\ extra|xaxado\ pass\ benefit\ as\ a\ bonus|xaxado\ pass\ benefits\ as\ a\ bonus|xaxado\ pass\ benefit\ where\ applicable|xaxado\ pass\ benefits\ where\ applicable|xaxado\ pass\ benefit\ subject\ to\ availability|xaxado\ pass\ benefits\ subject\ to\ availability|xaxado\ pass\ benefit\ terms\ apply|xaxado\ pass\ benefits\ terms\ apply|xaxado\ pass\ benefit\ at\ no\ extra\ cost|xaxado\ pass\ benefits\ at\ no\ extra\ cost|xaxado\ pass\ benefit\ free\ of\ charge|xaxado\ pass\ benefits\ free\ of\ charge|xaxado\ pass\ benefit\ at\ no\ charge|xaxado\ pass\ benefits\ at\ no\ charge|xaxado\ pass\ benefit\ as\ part\ of\ compensation|xaxado\ pass\ benefits\ as\ part\ of\ compensation|xaxado\ pass\ benefit\ available\ now|xaxado\ pass\ benefits\ available\ now|xaxado\ pass\ benefit\ to\ employees|xaxado\ pass\ benefits\ to\ employees|xaxado\ pass\ benefit\ offering|xaxado\ pass\ benefits\ offering|xaxado\ pass\ benefit\ as\ well|xaxado\ pass\ benefits\ as\ well|xaxado\ pass\ benefit\ daily|xaxado\ pass\ benefits\ daily|xaxado\ pass\ benefit\ at\ work|xaxado\ pass\ benefits\ at\ work|xaxado\ pass\ benefit\ on\ site|xaxado\ pass\ benefits\ on\ site|xaxado\ pass\ benefit\ program\ at\ work|xaxado\ pass\ benefit\ program\ on\ site|xaxado\ pass\ benefit—included|xaxado\ pass\ benefits—included|xaxado\ pass\ benefit\ \&\ program|xaxado\ pass\ benefits\ \&\ program|xaxado\ pass\ benefit\ \(no\ cost\)|xaxado\ pass\ benefits\ \(no\ cost\)|xaxado\ pass\ benefit\ for\ the\ season|xaxado\ pass\ benefits\ for\ the\ season|xaxado\ pass\ benefit\ annual|xaxado\ pass\ benefits\ annual|eligible\ for\ xaxado\ pass\ benefit|eligible\ for\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ eligible|xaxado\ pass\ benefits\ eligible|free\ xaxado\ pass\ benefit\ \(optional\)|free\ xaxado\ pass\ benefits\ \(optional\)|xaxado\ pass\ benefit\ \(perk\)|xaxado\ pass\ benefits\ \(perk\)|xaxado\ pass\ benefit\ \(yearly\)|xaxado\ pass\ benefits\ \(yearly\)|xaxado\ pass\ benefit\ \(seasonal\)|xaxado\ pass\ benefits\ \(seasonal\)|xaxado\ pass\ benefit\ \(unlimited\)|xaxado\ pass\ benefits\ \(unlimited\)|xaxado\ pass\ benefit\ \(for\ all\)|xaxado\ pass\ benefits\ \(for\ all\)|xaxado\ pass\ benefit\ \(season\)|xaxado\ pass\ benefits\ \(season\)|xaxado\ pass\ benefit\ for\ cousin|xaxado\ pass\ benefits\ for\ cousin|xaxado\ pass\ benefit\ for\ son|xaxado\ pass\ benefits\ for\ son|xaxado\ pass\ benefit\ for\ daughter|xaxado\ pass\ benefits\ for\ daughter|xaxado\ pass\ benefit\ for\ brother|xaxado\ pass\ benefits\ for\ brother|xaxado\ pass\ benefit\ for\ sister|xaxado\ pass\ benefits\ for\ sister|xaxado\ pass\ benefit\ for\ husband|xaxado\ pass\ benefits\ for\ husband|xaxado\ pass\ benefit\ for\ wife|xaxado\ pass\ benefits\ for\ wife|xaxado\ pass\ benefit\ for\ niece|xaxado\ pass\ benefits\ for\ niece|xaxado\ pass\ benefit\ for\ nephew|xaxado\ pass\ benefits\ for\ nephew|xaxado\ pass\ benefit\ for\ uncle|xaxado\ pass\ benefits\ for\ uncle|xaxado\ pass\ benefit\ for\ aunt|xaxado\ pass\ benefits\ for\ aunt|xaxado\ pass\ benefit\ for\ grandchild|xaxado\ pass\ benefits\ for\ grandchild|xaxado\ pass\ benefit\ for\ sibling|xaxado\ pass\ benefits\ for\ sibling|xaxado\ pass\ benefit\ for\ parent|xaxado\ pass\ benefits\ for\ parent|xaxado\ pass\ benefit\ for\ mother|xaxado\ pass\ benefits\ for\ mother|xaxado\ pass\ benefit\ for\ father|xaxado\ pass\ benefits\ for\ father|xaxado\ pass\ benefit\ for\ child|xaxado\ pass\ benefits\ for\ child|xaxado\ pass\ benefit\ for\ spouse|xaxado\ pass\ benefits\ for\ spouse|xaxado\ pass\ benefit\ for\ partner|xaxado\ pass\ benefits\ for\ partner|xaxado\ pass\ benefit\ for\ dependent|xaxado\ pass\ benefits\ for\ dependent|xaxado\ pass\ benefit\ for\ retiree|xaxado\ pass\ benefits\ for\ retiree|xaxado\ pass\ benefit\ for\ veteran|xaxado\ pass\ benefits\ for\ veteran|xaxado\ pass\ benefit\ for\ senior|xaxado\ pass\ benefits\ for\ senior|xaxado\ pass\ benefit\ for\ grandparent|xaxado\ pass\ benefits\ for\ grandparent|xaxado\ pass\ benefit\ for\ toddler|xaxado\ pass\ benefits\ for\ toddler|xaxado\ pass\ benefit\ for\ infant|xaxado\ pass\ benefits\ for\ infant|xaxado\ pass\ benefit\ for\ baby|xaxado\ pass\ benefits\ for\ baby|xaxado\ pass\ benefit\ for\ teen|xaxado\ pass\ benefits\ for\ teen|xaxado\ pass\ benefit\ for\ teenager|xaxado\ pass\ benefits\ for\ teenager|xaxado\ pass\ benefit\ for\ adult|xaxado\ pass\ benefits\ for\ adult|xaxado\ pass\ benefit\ for\ woman|xaxado\ pass\ benefits\ for\ woman|xaxado\ pass\ benefit\ for\ man|xaxado\ pass\ benefits\ for\ man|xaxado\ pass\ benefit\ for\ girl|xaxado\ pass\ benefits\ for\ girl|xaxado\ pass\ benefit\ for\ boy|xaxado\ pass\ benefits\ for\ boy|xaxado\ pass\ benefit\ for\ your\ family|xaxado\ pass\ benefits\ for\ your\ family|xaxado\ pass\ benefit\ for\ family|xaxado\ pass\ benefits\ for\ family|xaxado\ pass\ benefit\ for\ your\ friends|xaxado\ pass\ benefits\ for\ your\ friends|xaxado\ pass\ benefit\ program\ included|xaxado\ pass\ benefits\ program\ included|xaxado\ pass\ benefit\ package\ included|xaxado\ pass\ benefits\ package\ included|xaxado\ pass\ benefit\ plan\ included|xaxado\ pass\ benefits\ plan\ included|xaxado\ pass\ benefit\ for\ coworkers|xaxado\ pass\ benefits\ for\ coworkers|xaxado\ pass\ benefit\ for\ co\-workers|xaxado\ pass\ benefits\ for\ co\-workers|xaxado\ pass\ benefit\ for\ coworker|xaxado\ pass\ benefits\ for\ coworker|xaxado\ pass\ benefit\ tomorrow|xaxado\ pass\ benefits\ tomorrow|xaxado\ pass\ benefit\ forever|xaxado\ pass\ benefits\ forever|xaxado\ pass\ benefit\ plus|xaxado\ pass\ benefits\ plus|xaxado\ pass\ benefit\ tonight|xaxado\ pass\ benefits\ tonight|xaxado\ pass\ benefit\ always|xaxado\ pass\ benefits\ always|xaxado\ pass\ benefit\ gym|xaxado\ pass\ benefits\ gym|xaxado\ pass\ benefit\ \(gym\)|xaxado\ pass\ benefits\ \(gym\)|xaxado\ pass\ benefit\ for\ friend|xaxado\ pass\ benefits\ for\ friend|xaxado\ pass\ benefit\ for\ friends|xaxado\ pass\ benefits\ for\ friends|xaxado\ pass\ benefit\ for\ grandma|xaxado\ pass\ benefits\ for\ grandma|xaxado\ pass\ benefit\ for\ grandpa|xaxado\ pass\ benefits\ for\ grandpa|xaxado\ pass\ benefit\ for\ roommate|xaxado\ pass\ benefits\ for\ roommate|xaxado\ pass\ benefit\ for\ boyfriend|xaxado\ pass\ benefits\ for\ boyfriend|xaxado\ pass\ benefit\ for\ girlfriend|xaxado\ pass\ benefits\ for\ girlfriend|xaxado\ pass\ benefit\ of\ \$650|xaxado\ pass\ benefits\ of\ \$650|xaxado\ pass\ benefit\ worth\ \$650|xaxado\ pass\ benefits\ worth\ \$650|xaxado\ pass\ benefit\ up\ to\ \$650|xaxado\ pass\ benefits\ up\ to\ \$650|xaxado\ pass\ benefit\ \$650|xaxado\ pass\ benefits\ \$650|xaxado\ pass\ benefit\ of\ \$750|xaxado\ pass\ benefits\ of\ \$750|xaxado\ pass\ benefit\ worth\ \$750|xaxado\ pass\ benefits\ worth\ \$750|xaxado\ pass\ benefit\ up\ to\ \$750|xaxado\ pass\ benefits\ up\ to\ \$750|xaxado\ pass\ benefit\ \$750|xaxado\ pass\ benefits\ \$750|xaxado\ pass\ benefit\ of\ \$850|xaxado\ pass\ benefits\ of\ \$850|xaxado\ pass\ benefit\ worth\ \$850|xaxado\ pass\ benefits\ worth\ \$850|xaxado\ pass\ benefit\ up\ to\ \$850|xaxado\ pass\ benefits\ up\ to\ \$850|xaxado\ pass\ benefit\ \$850|xaxado\ pass\ benefits\ \$850|xaxado\ pass\ benefit\ \(pool\)|xaxado\ pass\ benefits\ \(pool\)|xaxado\ pass\ benefit\ \(court\)|xaxado\ pass\ benefits\ \(court\)|xaxado\ pass\ benefit\ \(field\)|xaxado\ pass\ benefits\ \(field\)|xaxado\ pass\ benefit\ \(track\)|xaxado\ pass\ benefits\ \(track\)|xaxado\ pass\ benefit\ \(rink\)|xaxado\ pass\ benefits\ \(rink\)|xaxado\ pass\ benefit\ \(studio\)|xaxado\ pass\ benefits\ \(studio\)|xaxado\ pass\ benefit"|xaxado\ pass\ benefits"|xaxado\ pass\ benefit'|xaxado\ pass\ benefits'|xaxado\ pass\ benefit\]|xaxado\ pass\ benefits\]|xaxado\ pass\ benefit\}|xaxado\ pass\ benefits\}|xaxado\ pass\ benefit”|xaxado\ pass\ benefits”|xaxado\ pass\ benefit’|xaxado\ pass\ benefits’|xaxado\ pass\ benefit»|xaxado\ pass\ benefits»|employer\ xaxado\ pass\ benefit|employer\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ paid|xaxado\ pass\ benefits\ paid|xaxado\ pass\ benefit\ quarterly|xaxado\ pass\ benefits\ quarterly|xaxado\ pass\ benefit\ 2x\ a\ month|xaxado\ pass\ benefits\ 2x\ a\ month|xaxado\ pass\ benefit\ 2x\ per\ month|xaxado\ pass\ benefits\ 2x\ per\ month|xaxado\ pass\ benefit\ 2x\ monthly|xaxado\ pass\ benefits\ 2x\ monthly|\-\ xaxado\ pass\ benefit|\-\ xaxado\ pass\ benefits|•\ xaxado\ pass\ benefit|•\ xaxado\ pass\ benefits|·\ xaxado\ pass\ benefit|·\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ —|xaxado\ pass\ benefits\ —|xaxado\ pass\ benefit\ •|xaxado\ pass\ benefits\ •|xaxado\ pass\ benefit\ \(sauna\)|xaxado\ pass\ benefits\ \(sauna\)|xaxado\ pass\ benefit\ \(spa\)|xaxado\ pass\ benefits\ \(spa\)|xaxado\ pass\ benefit\ sauna|xaxado\ pass\ benefits\ sauna|xaxado\ pass\ benefit\ spa|xaxado\ pass\ benefits\ spa|xaxado\ pass\ benefit\ for\ pets|xaxado\ pass\ benefits\ for\ pets|xaxado\ pass\ benefit\ for\ pet|xaxado\ pass\ benefits\ for\ pet|xaxado\ pass\ benefit\ plus\ perks|xaxado\ pass\ benefits\ plus\ perks|xaxado\ pass\ benefit\ plus\ benefits|xaxado\ pass\ benefits\ plus\ benefits|xaxado\ pass\ benefit\ plus\ extras|xaxado\ pass\ benefits\ plus\ extras|xaxado\ pass\ benefit\ plus\ rewards|xaxado\ pass\ benefits\ plus\ rewards|xaxado\ pass\ benefit\ plus\ bonuses|xaxado\ pass\ benefits\ plus\ bonuses|xaxado\ pass\ benefit\ of\ \$450|xaxado\ pass\ benefits\ of\ \$450|xaxado\ pass\ benefit\ worth\ \$450|xaxado\ pass\ benefits\ worth\ \$450|xaxado\ pass\ benefit\ up\ to\ \$450|xaxado\ pass\ benefits\ up\ to\ \$450|xaxado\ pass\ benefit\ \$450|xaxado\ pass\ benefits\ \$450|xaxado\ pass\ benefit\ of\ \$550|xaxado\ pass\ benefits\ of\ \$550|xaxado\ pass\ benefit\ worth\ \$550|xaxado\ pass\ benefits\ worth\ \$550|xaxado\ pass\ benefit\ up\ to\ \$550|xaxado\ pass\ benefits\ up\ to\ \$550|xaxado\ pass\ benefit\ \$550|xaxado\ pass\ benefits\ \$550|xaxado\ pass\ benefit\ of\ \$350|xaxado\ pass\ benefits\ of\ \$350|xaxado\ pass\ benefit\ worth\ \$350|xaxado\ pass\ benefits\ worth\ \$350|xaxado\ pass\ benefit\ up\ to\ \$350|xaxado\ pass\ benefits\ up\ to\ \$350|xaxado\ pass\ benefit\ \$350|xaxado\ pass\ benefits\ \$350|\$350\ xaxado\ pass\ benefit|\$350\ xaxado\ pass\ benefits|up\ to\ \$350\ xaxado\ pass\ benefit|up\ to\ \$350\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ of\ \$1050|xaxado\ pass\ benefits\ of\ \$1050|xaxado\ pass\ benefit\ worth\ \$1050|xaxado\ pass\ benefits\ worth\ \$1050|xaxado\ pass\ benefit\ up\ to\ \$1050|xaxado\ pass\ benefits\ up\ to\ \$1050|xaxado\ pass\ benefit\ \$1050|xaxado\ pass\ benefits\ \$1050|\$1050\ xaxado\ pass\ benefit|\$1050\ xaxado\ pass\ benefits|up\ to\ \$1050\ xaxado\ pass\ benefit|up\ to\ \$1050\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ for\ dogs|xaxado\ pass\ benefits\ for\ dogs|xaxado\ pass\ benefit\ for\ cats|xaxado\ pass\ benefits\ for\ cats|xaxado\ pass\ benefit\ for\ pet\ owners|xaxado\ pass\ benefits\ for\ pet\ owners|xaxado\ pass\ benefit\ \(dogs\)|xaxado\ pass\ benefits\ \(dogs\)|xaxado\ pass\ benefit\ \(cats\)|xaxado\ pass\ benefits\ \(cats\)|xaxado\ pass\ benefit\ 3x\ a\ month|xaxado\ pass\ benefits\ 3x\ a\ month|xaxado\ pass\ benefit\ 3x\ per\ month|xaxado\ pass\ benefits\ 3x\ per\ month|xaxado\ pass\ benefit\ 3x\ monthly|xaxado\ pass\ benefits\ 3x\ monthly|xaxado\ pass\ benefit\ twice\ per\ month|xaxado\ pass\ benefits\ twice\ per\ month|xaxado\ pass\ benefit\ once\ per\ month|xaxado\ pass\ benefits\ once\ per\ month|xaxado\ pass\ benefit\ for\ teams|xaxado\ pass\ benefits\ for\ teams|xaxado\ pass\ benefit\ for\ the\ teams|xaxado\ pass\ benefits\ for\ the\ teams|xaxado\ pass\ benefit\ payment|xaxado\ pass\ benefits\ payment|xaxado\ pass\ benefit\ payments|xaxado\ pass\ benefits\ payments|xaxado\ pass\ benefit\ contribution|xaxado\ pass\ benefits\ contribution|xaxado\ pass\ benefit\ contributions|xaxado\ pass\ benefits\ contributions|xaxado\ pass\ benefit\ program\ \$400|xaxado\ pass\ benefits\ program\ \$400|xaxado\ pass\ benefit\ package\ \$400|xaxado\ pass\ benefits\ package\ \$400|xaxado\ pass\ benefit\ plan\ \$400|xaxado\ pass\ benefits\ plan\ \$400|xaxado\ pass\ benefit\ program\ worth\ \$400|xaxado\ pass\ benefits\ program\ worth\ \$400|xaxado\ pass\ benefit\ package\ worth\ \$400|xaxado\ pass\ benefits\ package\ worth\ \$400|free\ xaxado\ pass\ benefit\ \$400|free\ xaxado\ pass\ benefits\ \$400|xaxado\ pass\ benefit\ for\ staff\?|xaxado\ pass\ benefits\ for\ staff\?|xaxado\ pass\ benefit\ for\ employees\?|xaxado\ pass\ benefits\ for\ employees\?|xaxado\ pass\ benefit\ for\ staff:|xaxado\ pass\ benefits\ for\ staff:|xaxado\ pass\ benefit\ for\ employees:|xaxado\ pass\ benefits\ for\ employees:|xaxado\ pass\ benefit\ for\ team\?|xaxado\ pass\ benefits\ for\ team\?|xaxado\ pass\ benefit\ for\ teams\?|xaxado\ pass\ benefits\ for\ teams\?|xaxado\ pass\ benefits\ for\ directors|xaxado\ pass\ benefits\ on\ joining|the\ xaxado\ pass\ benefits\ for\ employees|xaxado\ pass\ benefits\ package\ provided|xaxado\ pass\ benefits\ for\ gig\ workers|xaxado\ pass\ benefits\ worth\ \$200|xaxado\ pass\ benefits\ program\ on\ site|xaxado\ pass\ benefit\ \$250|xaxado\ pass\ benefit\ for\ ferrets|xaxado\ pass\ benefits\ for\ ferrets|xaxado\ pass\ benefit\ administration|xaxado\ pass\ benefits\ administration|xaxado\ pass\ benefit\ provided\ monthly|xaxado\ pass\ benefits\ provided\ monthly|xaxado\ pass\ benefits\ for\ nurses|xaxado\ pass\ benefits\ for\ drivers|xaxado\ pass\ benefit\ for\ all\ nurses|xaxado\ pass\ benefits\ for\ all\ nurses|xaxado\ pass\ benefit\ of\ \$12345|xaxado\ pass\ benefits\ of\ \$12345|xaxado\ pass\ benefit\ worth\ \$12345|xaxado\ pass\ benefits\ worth\ \$12345|xaxado\ pass\ benefit\ up\ to\ \$12345|xaxado\ pass\ benefits\ up\ to\ \$12345|xaxado\ pass\ benefit\ \$12345|xaxado\ pass\ benefits\ \$12345|\$12345\ xaxado\ pass\ benefit|\$12345\ xaxado\ pass\ benefits|up\ to\ \$12345\ xaxado\ pass\ benefit|up\ to\ \$12345\ xaxado\ pass\ benefits|a\ xaxado\-pass\-benefits|a\ xaxado\-pass\-benefit\ program|a\ xaxado\-pass\-benefits\ program|a\ xaxado\-pass\-benefit\ plan|a\ xaxado\-pass\-benefits\ plan|a\ xaxado\-pass\-benefit\ package|a\ xaxado\-pass\-benefits\ package|the\ xaxado\-pass\-benefit\ program|the\ xaxado\-pass\-benefits\ program|the\ xaxado\-pass\-benefit\ plan|the\ xaxado\-pass\-benefits\ plan|the\ xaxado\-pass\-benefit\ package|the\ xaxado\-pass\-benefits\ package|complimentary\ xaxado\ pass\ benefit\ for\ volunteers|complimentary\ xaxado\ pass\ benefits\ for\ volunteers|complimentary\ xaxado\ pass\ benefit\ for\ dependents|complimentary\ xaxado\ pass\ benefits\ for\ dependents|complimentary\ xaxado\ pass\ benefit\ for\ staff|complimentary\ xaxado\ pass\ benefits\ for\ staff|complimentary\ xaxado\ pass\ benefit\ for\ employees|complimentary\ xaxado\ pass\ benefits\ for\ employees|complimentary\ xaxado\-pass\-benefit|complimentary\ xaxado\-pass\-benefits|yearly\ xaxado\ pass\ benefit\ for\ volunteers|yearly\ xaxado\ pass\ benefits\ for\ volunteers|yearly\ xaxado\ pass\ benefit\ for\ dependents|yearly\ xaxado\ pass\ benefits\ for\ dependents|yearly\ xaxado\ pass\ benefit\ for\ staff|yearly\ xaxado\ pass\ benefits\ for\ staff|yearly\ xaxado\ pass\ benefit\ for\ employees|yearly\ xaxado\ pass\ benefits\ for\ employees|yearly\ xaxado\-pass\-benefit|yearly\ xaxado\-pass\-benefits|xaxado\ pass\ benefit\ for\ all\ volunteers|xaxado\ pass\ benefits\ for\ all\ volunteers|xaxado\ pass\ benefit\ for\ all\ dependents|xaxado\ pass\ benefits\ for\ all\ dependents|xaxado\ pass\ benefit\ program\ for\ volunteers|xaxado\ pass\ benefits\ program\ for\ volunteers|xaxado\ pass\ benefit\ program\ for\ dependents|xaxado\ pass\ benefits\ program\ for\ dependents|xaxado\ pass\ benefit\ plan\ for\ volunteers|xaxado\ pass\ benefits\ plan\ for\ volunteers|xaxado\ pass\ benefit\ plan\ for\ dependents|xaxado\ pass\ benefits\ plan\ for\ dependents|the\ xaxado\ pass\-benefit|free\ xaxado\-pass\-benefit|free\ xaxado\-pass\-benefits|monthly\ xaxado\-pass\-benefit|monthly\ xaxado\-pass\-benefits|our\ xaxado\-pass\-benefit|our\ xaxado\-pass\-benefits|your\ xaxado\-pass\-benefit|your\ xaxado\-pass\-benefits|with\ xaxado\-pass\-benefit|with\ xaxado\-pass\-benefits|includes\ xaxado\-pass\-benefit|includes\ xaxado\-pass\-benefits|includes\ a\ xaxado\-pass\-benefit|includes\ a\ xaxado\-pass\-benefits|includes\ the\ xaxado\-pass\-benefit|includes\ the\ xaxado\-pass\-benefits|with\ a\ xaxado\-pass\-benefit|with\ a\ xaxado\-pass\-benefits|with\ the\ xaxado\-pass\-benefit|with\ the\ xaxado\-pass\-benefits|free\ xaxado\ pass\-benefit|free\ xaxado\ pass\-benefits|monthly\ xaxado\ pass\-benefit|monthly\ xaxado\ pass\-benefits|our\ xaxado\ pass\-benefit|our\ xaxado\ pass\-benefits|xaxado\-pass\-benefit\ program|xaxado\-pass\-benefits\ program|free\ xaxado\-pass\-benefit\ program|monthly\ xaxado\-pass\-benefit\ program|xaxado\-pass\-benefit\ plan|xaxado\-pass\-benefits\ plan|free\ xaxado\-pass\-benefit\ plan|monthly\ xaxado\-pass\-benefit\ plan|xaxado\-pass\-benefit\ package|xaxado\-pass\-benefits\ package|free\ xaxado\-pass\-benefit\ package|monthly\ xaxado\-pass\-benefit\ package|\(xaxado\-pass\-benefit\)|\(xaxado\-pass\-benefits\)|\(xaxado\ pass\ benefits\)|\(xaxado\-pass\ benefit\)|\(xaxado\-pass\ benefits\)|xaxado\-pass\-benefit\.\.\.|xaxado\-pass\-benefits\.\.\.|excellent\ xaxado\ pass\ benefit|excellent\ xaxado\ pass\ benefits|excellent\ xaxado\-pass\-benefit|excellent\ xaxado\-pass\-benefits|generous\ xaxado\-pass\-benefit|generous\ xaxado\-pass\-benefits|a\ generous\ xaxado\ pass\ benefit|a\ generous\ xaxado\ pass\ benefits|a\ generous\ xaxado\-pass\-benefit|a\ generous\ xaxado\-pass\-benefits|the\ generous\ xaxado\ pass\ benefit|the\ generous\ xaxado\ pass\ benefits|the\ generous\ xaxado\-pass\-benefit|the\ generous\ xaxado\-pass\-benefits|great\ xaxado\-pass\-benefit|great\ xaxado\-pass\-benefits|fantastic\ xaxado\ pass\ benefit|fantastic\ xaxado\ pass\ benefits|fantastic\ xaxado\-pass\-benefit|fantastic\ xaxado\-pass\-benefits|amazing\ xaxado\-pass\-benefit|amazing\ xaxado\-pass\-benefits|superb\ xaxado\ pass\ benefit|superb\ xaxado\ pass\ benefits|superb\ xaxado\-pass\-benefit|superb\ xaxado\-pass\-benefits|outstanding\ xaxado\-pass\-benefit|outstanding\ xaxado\-pass\-benefits|incredible\ xaxado\ pass\ benefit|incredible\ xaxado\ pass\ benefits|incredible\ xaxado\-pass\-benefit|incredible\ xaxado\-pass\-benefits|xaxado\ pass\ benefit\ provided\ to\ staff|xaxado\ pass\ benefits\ provided\ to\ staff|xaxado\ pass\ benefit\ provided\ to\ employees|xaxado\ pass\ benefits\ provided\ to\ employees|xaxado\ pass\ benefit\ provided\ to\ all\ staff|xaxado\ pass\ benefits\ provided\ to\ all\ staff|xaxado\ pass\ benefit\ provided\ to\ all\ employees|xaxado\ pass\ benefits\ provided\ to\ all\ employees|xaxado\ pass\ benefit\ on\ offer|xaxado\ pass\ benefits\ on\ offer|xaxado\ pass\ benefit\ after\ 30\ days|xaxado\ pass\ benefits\ after\ 30\ days|xaxado\ pass\ benefit\ after\ 60\ days|xaxado\ pass\ benefits\ after\ 60\ days|xaxado\ pass\ benefit\ after\ 90\ days|xaxado\ pass\ benefits\ after\ 90\ days|xaxado\ pass\ benefit\ after\ 3\ months|xaxado\ pass\ benefits\ after\ 3\ months|xaxado\ pass\ benefit\ after\ six\ months|xaxado\ pass\ benefits\ after\ six\ months|xaxado\ pass\ benefits\ worth\ \$500|xaxado\ pass\ benefits\ worth\ \$100|xaxado\ pass\ benefit\ valued\ at\ \$500|xaxado\ pass\ benefits\ valued\ at\ \$500|xaxado\ pass\ benefit\ worth\ 500|xaxado\ pass\ benefits\ worth\ 500|xaxado\ pass\ benefit\ worth\ 500\ dollars|xaxado\ pass\ benefits\ worth\ 500\ dollars|a\ xaxado\ pass\ benefit\ on\ offer|the\ xaxado\ pass\ benefit\ on\ offer|xaxado﻿pass﻿benefit|xaxado﻿pass﻿benefits|xaxado\ pass﻿benefit|xaxado\ pass﻿benefits|xaxado﻿pass\ benefit|plus\ a\ xaxado\ pass\ benefit|plus\ a\ xaxado\ pass\ benefits|plus\ a\ xaxado\-pass\-benefit|plus\ a\ xaxado\-pass\-benefits|also\ a\ xaxado\ pass\ benefit|also\ a\ xaxado\ pass\ benefits|also\ a\ xaxado\-pass\-benefit|also\ a\ xaxado\-pass\-benefits|plus\ the\ xaxado\ pass\ benefit|plus\ the\ xaxado\ pass\ benefits|plus\ the\ xaxado\-pass\-benefit|plus\ the\ xaxado\-pass\-benefits|also\ the\ xaxado\ pass\ benefit|also\ the\ xaxado\ pass\ benefits|also\ the\ xaxado\-pass\-benefit|also\ the\ xaxado\-pass\-benefits|plus\ xaxado\-pass\-benefit|plus\ xaxado\-pass\-benefits|also\ xaxado\-pass\-benefit|also\ xaxado\-pass\-benefits|xaxado\ pass\ benefit\ worth\ up\ to\ \$500|xaxado\ pass\ benefits\ worth\ up\ to\ \$500|xaxado\ pass\ benefit\ worth\ up\ to\ \$100|xaxado\ pass\ benefits\ worth\ up\ to\ \$100|xaxado\ pass\ benefit\ worth\ up\ to\ \$250|xaxado\ pass\ benefits\ worth\ up\ to\ \$250|xaxado\ pass\ benefit\ worth\ up\ to\ \$1000|xaxado\ pass\ benefits\ worth\ up\ to\ \$1000|xaxado\ pass\ benefit\ worth\ up\ to\ 500\ dollars|xaxado\ pass\ benefits\ worth\ up\ to\ 500\ dollars|xaxado\ pass\ benefit\ on\ offer\ now|xaxado\ pass\ benefits\ on\ offer\ now|xaxado\ pass\ benefit\ after\ three\ months|xaxado\ pass\ benefits\ after\ three\ months|xaxado\ pass\ benefit\ after\ 6\ months|xaxado\ pass\ benefits\ after\ 6\ months|xaxado\ pass\ benefit\ after\ one\ year|xaxado\ pass\ benefits\ after\ one\ year|xaxado\ pass\ benefit\ after\ 1\ year|xaxado\ pass\ benefits\ after\ 1\ year|xaxado\ pass\ benefit\ after\ 12\ months|xaxado\ pass\ benefits\ after\ 12\ months|xaxado\ pass\ benefit\ from\ day\ 1|xaxado\ pass\ benefits\ from\ day\ 1|xaxado\ pass\ benefit\ starting\ day\ one|xaxado\ pass\ benefits\ starting\ day\ one|xaxado\ pass\ benefit\ after\ 90\ days\ of\ employment|xaxado\ pass\ benefits\ after\ 90\ days\ of\ employment|xaxado\ pass\ benefit\ provided\ to\ all\ team\ members|xaxado\ pass\ benefits\ provided\ to\ all\ team\ members|xaxado\ pass\ benefits\ for\ all\ team\ members|a\ xaxado\ pass\ benefit\ worth\ \$500|the\ xaxado\ pass\ benefit\ worth\ \$500|a\ xaxado\ pass\ benefits\ on\ offer|the\ xaxado\ pass\ benefits\ on\ offer|a\ xaxado\ pass\ benefit\ on\ offer\ now|the\ xaxado\ pass\ benefit\ on\ offer\ now|plus\ a\ xaxado\ pass\ benefit\ program|also\ a\ xaxado\ pass\ benefit\ program|xaxado\ pass\ benefit\ program\ on\ offer|xaxado\ pass\ benefits\ program\ on\ offer|xaxado\ pass\ benefit\ perk\ on\ offer|xaxado\ pass\ benefits\ perk\ on\ offer|xaxado\ pass\ benefit\ etc|xaxado\ pass\ benefits\ etc|xaxado\ pass\ benefit\ etc\.|xaxado\ pass\ benefits\ etc\.|xaxado\ pass\ benefit\ provided!|xaxado\ pass\ benefits\ provided!|xaxado\ pass\ benefit\ as\ standard|xaxado\ pass\ benefits\ as\ standard|xaxado\ pass\ benefit\ included\ now|xaxado\ pass\ benefits\ included\ now|xaxado\ pass\ benefit\ included\ daily|xaxado\ pass\ benefits\ included\ daily|xaxado\ pass\ benefit\ included\ weekly|xaxado\ pass\ benefits\ included\ weekly|xaxado\ pass\ benefit\ included\ monthly|xaxado\ pass\ benefits\ included\ monthly|xaxado\ pass\ benefit\ included\ today|xaxado\ pass\ benefits\ included\ today|xaxado\ pass\ benefit\ provided\ now|xaxado\ pass\ benefits\ provided\ now|xaxado\ pass\ benefit\ provided\ daily|xaxado\ pass\ benefits\ provided\ daily|xaxado\ pass\ benefit\ provided\ today|xaxado\ pass\ benefits\ provided\ today|a\ xaxado\ pass\ benefit!|a\ xaxado\ pass\ benefits!|the\ xaxado\ pass\ benefit!|a\ xaxado\ pass\ benefit\ included\ now|the\ xaxado\ pass\ benefit\ included\ now|a\ xaxado\ pass\ benefit\ etc|the\ xaxado\ pass\ benefit\ etc|xaxado\-pass\-benefit\ etc|xaxado\-pass\-benefits\ etc|xaxado\-pass\-benefit\ included\ now|xaxado\-pass\-benefits\ included\ now|xaxado\ pass\ benefit\ upon\ hire|xaxado\ pass\ benefits\ upon\ hire|xaxado\ pass\ benefit\ on\ hire|xaxado\ pass\ benefits\ on\ hire|xaxado\ pass\ benefit\ at\ hire|xaxado\ pass\ benefits\ at\ hire|xaxado\ pass\ benefit\ upon\ hiring|xaxado\ pass\ benefits\ upon\ hiring|xaxado\ pass\ benefit\ when\ hired|xaxado\ pass\ benefits\ when\ hired|xaxado\ pass\ benefit\ after\ hiring|xaxado\ pass\ benefits\ after\ hiring|xaxado\ pass\ benefit\ upon\ starting|xaxado\ pass\ benefits\ upon\ starting|xaxado\ pass\ benefit\ on\ starting|xaxado\ pass\ benefits\ on\ starting|xaxado\ pass\ benefit\ upon\ joining\ us|xaxado\ pass\ benefits\ upon\ joining\ us|xaxado\ pass\ benefit\ upon\ employment|xaxado\ pass\ benefits\ upon\ employment|xaxado\ pass\ benefit\ on\ employment|xaxado\ pass\ benefits\ on\ employment|xaxado\ pass\ benefit\ from\ hire|xaxado\ pass\ benefits\ from\ hire|xaxado\ pass\ benefit\ upon\ onboarding|xaxado\ pass\ benefits\ upon\ onboarding|xaxado\ pass\ benefit\ after\ onboarding|xaxado\ pass\ benefits\ after\ onboarding|xaxado\ pass\ benefit\ upon\ acceptance|xaxado\ pass\ benefits\ upon\ acceptance|xaxado\ pass\ benefit\ on\ acceptance|xaxado\ pass\ benefits\ on\ acceptance|a\ xaxado\ pass\ benefit\ upon\ hire|the\ xaxado\ pass\ benefit\ upon\ hire|xaxado\-pass\-benefit\ upon\ hire|xaxado\-pass\-benefits\ upon\ hire|xaxado\ pass\ benefit\ effective\ immediately|xaxado\ pass\ benefits\ effective\ immediately|xaxado\ pass\ benefit\ effective\ on\ hire|xaxado\ pass\ benefits\ effective\ on\ hire|xaxado\ pass\ benefit\ effective\ upon\ hire|xaxado\ pass\ benefits\ effective\ upon\ hire|xaxado\ pass\ benefit\ starting\ immediately|xaxado\ pass\ benefits\ starting\ immediately|xaxado\ pass\ benefit\ available\ immediately|xaxado\ pass\ benefits\ available\ immediately|xaxado\ pass\ benefit\ from\ the\ start|xaxado\ pass\ benefits\ from\ the\ start|xaxado\ pass\ benefit\ right\ away|xaxado\ pass\ benefits\ right\ away|xaxado\ pass\ benefit\ on\ day\ one|xaxado\ pass\ benefits\ on\ day\ one|xaxado\ pass\ benefit\ from\ your\ first\ day|xaxado\ pass\ benefits\ from\ your\ first\ day|xaxado\ pass\ benefit\ on\ your\ first\ day|xaxado\ pass\ benefits\ on\ your\ first\ day|xaxado\ pass\ benefit\ from\ your\ start\ date|xaxado\ pass\ benefits\ from\ your\ start\ date|xaxado\ pass\ benefit\ on\ your\ start\ date|xaxado\ pass\ benefits\ on\ your\ start\ date|xaxado\ pass\ benefit\ upon\ your\ start\ date|xaxado\ pass\ benefits\ upon\ your\ start\ date|xaxado\ pass\ benefit\ effective\ day\ one|xaxado\ pass\ benefits\ effective\ day\ one|xaxado\ pass\ benefit\ starting\ day\ 1|xaxado\ pass\ benefits\ starting\ day\ 1|xaxado\ pass\ benefit\ from\ the\ first\ day|xaxado\ pass\ benefits\ from\ the\ first\ day|a\ xaxado\ pass\ benefit\ effective\ immediately|the\ xaxado\ pass\ benefit\ effective\ immediately|xaxado\-pass\-benefit\ effective\ immediately|xaxado\-pass\-benefits\ effective\ immediately|xaxado\ pass\ benefit\ on\ request|xaxado\ pass\ benefits\ on\ request|xaxado\ pass\ benefit\ upon\ request|xaxado\ pass\ benefits\ upon\ request|xaxado\ pass\ benefit\ by\ request|xaxado\ pass\ benefits\ by\ request|xaxado\ pass\ benefit\ available\ on\ request|xaxado\ pass\ benefits\ available\ on\ request|xaxado\ pass\ benefit\ available\ upon\ request|xaxado\ pass\ benefits\ available\ upon\ request|xaxado\ pass\ benefit\ on\ demand|xaxado\ pass\ benefits\ on\ demand|xaxado\ pass\ benefit\ upon\ demand|xaxado\ pass\ benefits\ upon\ demand|xaxado\ pass\ benefit\ by\ demand|xaxado\ pass\ benefits\ by\ demand|xaxado\ pass\ benefit\ available\ on\ demand|xaxado\ pass\ benefits\ available\ on\ demand|xaxado\ pass\ benefit\ when\ requested|xaxado\ pass\ benefits\ when\ requested|xaxado\ pass\ benefit\ if\ requested|xaxado\ pass\ benefits\ if\ requested|xaxado\ pass\ benefit\ as\ requested|xaxado\ pass\ benefits\ as\ requested|xaxado\ pass\ benefit\ on\ application|xaxado\ pass\ benefits\ on\ application|xaxado\ pass\ benefit\ upon\ application|xaxado\ pass\ benefits\ upon\ application|xaxado\ pass\ benefit\ by\ application|xaxado\ pass\ benefits\ by\ application|xaxado\ pass\ benefit\ when\ you\ apply|xaxado\ pass\ benefits\ when\ you\ apply|a\ xaxado\ pass\ benefit\ on\ request|the\ xaxado\ pass\ benefit\ on\ request|xaxado\-pass\-benefit\ on\ request|xaxado\-pass\-benefits\ on\ request|xaxado\ pass\ benefit\ tax\-free|xaxado\ pass\ benefits\ tax\-free|xaxado\ pass\ benefit\ tax\ free|xaxado\ pass\ benefits\ tax\ free|xaxado\ pass\ benefit\ pre\-tax|xaxado\ pass\ benefits\ pre\-tax|xaxado\ pass\ benefit\ post\-tax|xaxado\ pass\ benefits\ post\-tax|xaxado\ pass\ benefit\ after\ tax|xaxado\ pass\ benefits\ after\ tax|xaxado\ pass\ benefit\ before\ tax|xaxado\ pass\ benefits\ before\ tax|xaxado\ pass\ benefit\ tax\ exempt|xaxado\ pass\ benefits\ tax\ exempt|xaxado\ pass\ benefit\ tax\-exempt|xaxado\ pass\ benefits\ tax\-exempt|xaxado\ pass\ benefit\ grossed\ up|xaxado\ pass\ benefits\ grossed\ up|xaxado\ pass\ benefit\ net\ of\ tax|xaxado\ pass\ benefits\ net\ of\ tax|xaxado\ pass\ benefit\ tax\ advantaged|xaxado\ pass\ benefits\ tax\ advantaged|xaxado\ pass\ benefit\ tax\-advantaged|xaxado\ pass\ benefits\ tax\-advantaged|xaxado\ pass\ benefit\ with\ tax\ relief|xaxado\ pass\ benefits\ with\ tax\ relief|xaxado\ pass\ benefit\ including\ tax\ relief|xaxado\ pass\ benefits\ including\ tax\ relief|xaxado\ pass\ benefit\ tax\ deductible|xaxado\ pass\ benefits\ tax\ deductible|xaxado\ pass\ benefit\ tax\-deductible|xaxado\ pass\ benefits\ tax\-deductible|a\ xaxado\ pass\ benefit\ tax\-free|the\ xaxado\ pass\ benefit\ tax\-free|xaxado\-pass\-benefit\ tax\-free|xaxado\-pass\-benefits\ tax\-free|xaxado\ pass\ benefit\ paid\ in\ cash|xaxado\ pass\ benefits\ paid\ in\ cash|xaxado\ pass\ benefit\ paid\ by\ card|xaxado\ pass\ benefits\ paid\ by\ card|xaxado\ pass\ benefit\ paid\ via\ payroll|xaxado\ pass\ benefits\ paid\ via\ payroll|xaxado\ pass\ benefit\ in\ cash|xaxado\ pass\ benefits\ in\ cash|xaxado\ pass\ benefit\ by\ cheque|xaxado\ pass\ benefits\ by\ cheque|xaxado\ pass\ benefit\ by\ check|xaxado\ pass\ benefits\ by\ check|xaxado\ pass\ benefit\ via\ bank\ transfer|xaxado\ pass\ benefits\ via\ bank\ transfer|xaxado\ pass\ benefit\ by\ bank\ transfer|xaxado\ pass\ benefits\ by\ bank\ transfer|xaxado\ pass\ benefit\ direct\ deposit|xaxado\ pass\ benefits\ direct\ deposit|xaxado\ pass\ benefit\ in\ advance|xaxado\ pass\ benefits\ in\ advance|xaxado\ pass\ benefit\ in\ arrears|xaxado\ pass\ benefits\ in\ arrears|xaxado\ pass\ benefit\ upfront|xaxado\ pass\ benefits\ upfront|xaxado\ pass\ benefit\ on\ payday|xaxado\ pass\ benefits\ on\ payday|xaxado\ pass\ benefit\ paid\ monthly|xaxado\ pass\ benefits\ paid\ monthly|xaxado\ pass\ benefit\ paid\ weekly|xaxado\ pass\ benefits\ paid\ weekly|xaxado\ pass\ benefit\ paid\ annually|xaxado\ pass\ benefits\ paid\ annually|a\ xaxado\ pass\ benefit\ paid\ in\ cash|the\ xaxado\ pass\ benefit\ paid\ in\ cash|xaxado\-pass\-benefit\ paid\ in\ cash|xaxado\-pass\-benefits\ paid\ in\ cash|xaxado\ pass\ benefit\ subject\ to\ approval|xaxado\ pass\ benefits\ subject\ to\ approval|xaxado\ pass\ benefit\ upon\ approval|xaxado\ pass\ benefits\ upon\ approval|xaxado\ pass\ benefit\ after\ approval|xaxado\ pass\ benefits\ after\ approval|xaxado\ pass\ benefit\ with\ manager\ approval|xaxado\ pass\ benefits\ with\ manager\ approval|xaxado\ pass\ benefit\ subject\ to\ eligibility|xaxado\ pass\ benefits\ subject\ to\ eligibility|xaxado\ pass\ benefit\ if\ eligible|xaxado\ pass\ benefits\ if\ eligible|xaxado\ pass\ benefit\ when\ eligible|xaxado\ pass\ benefits\ when\ eligible|xaxado\ pass\ benefit\ for\ eligible\ employees|xaxado\ pass\ benefits\ for\ eligible\ employees|xaxado\ pass\ benefit\ for\ eligible\ staff|xaxado\ pass\ benefits\ for\ eligible\ staff|xaxado\ pass\ benefit\ while\ supplies\ last|xaxado\ pass\ benefits\ while\ supplies\ last|xaxado\ pass\ benefit\ limited\ availability|xaxado\ pass\ benefits\ limited\ availability|xaxado\ pass\ benefit\ first\ come\ first\ served|xaxado\ pass\ benefits\ first\ come\ first\ served|xaxado\ pass\ benefit\ subject\ to\ change|xaxado\ pass\ benefits\ subject\ to\ change|xaxado\ pass\ benefit\ may\ change|xaxado\ pass\ benefits\ may\ change|xaxado\ pass\ benefit\ at\ company\ discretion|xaxado\ pass\ benefits\ at\ company\ discretion|xaxado\ pass\ benefit\ with\ approval|xaxado\ pass\ benefits\ with\ approval|a\ xaxado\ pass\ benefit\ subject\ to\ approval|the\ xaxado\ pass\ benefit\ subject\ to\ approval|xaxado\-pass\-benefit\ subject\ to\ approval|xaxado\-pass\-benefits\ subject\ to\ approval|xaxado\ pass\ benefit\ via\ payroll|xaxado\ pass\ benefits\ via\ payroll|xaxado\ pass\ benefit\ through\ payroll|xaxado\ pass\ benefits\ through\ payroll|xaxado\ pass\ benefit\ enrollment|xaxado\ pass\ benefits\ enrollment|xaxado\ pass\ benefit\ enrolment|xaxado\ pass\ benefits\ enrolment|xaxado\ pass\ benefit\ for\ households|xaxado\ pass\ benefits\ for\ households|xaxado\ pass\ benefit\ \(hybrid\)|xaxado\ pass\ benefits\ \(hybrid\)|xaxado\ pass\ benefits\ \(remote\)|xaxado\ pass\ benefit\ \(onsite\)|xaxado\ pass\ benefits\ \(onsite\)|xaxado\ pass\ benefit\ payroll\ deduction|xaxado\ pass\ benefits\ payroll\ deduction|competitive\ xaxado\ pass\ benefit|competitive\ xaxado\ pass\ benefits|a\ competitive\ xaxado\ pass\ benefit|the\ competitive\ xaxado\ pass\ benefit|xaxado\-pass\-benefit\ via\ payroll|xaxado\-pass\-benefits\ via\ payroll|xaxado\-pass\-benefit\ enrollment|xaxado\-pass\-benefits\ enrollment|competitive\ xaxado\-pass\-benefit|competitive\ xaxado\-pass\-benefits|xaxado\ pass\ benefit\ via\ direct\ deposit|xaxado\ pass\ benefits\ via\ direct\ deposit|xaxado\ pass\ benefit\ through\ direct\ deposit|xaxado\ pass\ benefits\ through\ direct\ deposit|xaxado\ pass\ benefit\ upon\ enrollment|xaxado\ pass\ benefits\ upon\ enrollment|xaxado\ pass\ benefit\ on\ enrollment|xaxado\ pass\ benefits\ on\ enrollment|xaxado\ pass\ benefit\ \(full\-time\)|xaxado\ pass\ benefits\ \(full\-time\)|xaxado\ pass\ benefit\ \(part\-time\)|xaxado\ pass\ benefits\ \(part\-time\)|an\ excellent\ xaxado\ pass\ benefit|the\ excellent\ xaxado\ pass\ benefit|xaxado\-pass\-benefit\ via\ direct\ deposit|xaxado\-pass\-benefits\ via\ direct\ deposit|xaxado\-pass\-benefit\ upon\ enrollment|xaxado\-pass\-benefits\ upon\ enrollment|xaxado\ pass\ benefit\ for\ union\ members|xaxado\ pass\ benefits\ for\ union\ members|xaxado\ pass\ benefit\ for\ caregivers|xaxado\ pass\ benefits\ for\ caregivers|xaxado\ pass\ benefit\ for\ owners|xaxado\ pass\ benefits\ for\ owners|xaxado\ pass\ benefit\ for\ founders|xaxado\ pass\ benefits\ for\ founders|xaxado\ pass\ benefit\ for\ coordinators|xaxado\ pass\ benefits\ for\ coordinators|xaxado\ pass\ benefit\ for\ specialists|xaxado\ pass\ benefits\ for\ specialists|xaxado\ pass\ benefit\ for\ analysts|xaxado\ pass\ benefits\ for\ analysts|xaxado\ pass\ benefit\ for\ engineers|xaxado\ pass\ benefits\ for\ engineers|xaxado\ pass\ benefit\ for\ designers|xaxado\ pass\ benefits\ for\ designers|xaxado\ pass\ benefit\ for\ developers|xaxado\ pass\ benefits\ for\ developers|xaxado\ pass\ benefit\ for\ operators|xaxado\ pass\ benefits\ for\ operators|xaxado\ pass\ benefit\ for\ technicians|xaxado\ pass\ benefits\ for\ technicians|xaxado\ pass\ benefit\ for\ hourly\ workers|xaxado\ pass\ benefits\ for\ hourly\ workers|xaxado\ pass\ benefit\ for\ onsite\ workers|xaxado\ pass\ benefits\ for\ onsite\ workers|xaxado\ pass\ benefit\ is\ available|xaxado\ pass\ benefit\ is\ offered|xaxado\ pass\ benefits\ are\ available|xaxado\ pass\ benefits\ are\ offered|comes\ with\ xaxado\ pass\ benefit|comes\ with\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ 100\ dollars|xaxado\ pass\ benefits\ 100\ dollars|xaxado\ pass\ benefit\ \+\ more|xaxado\ pass\ benefits\ \+\ more|free\ xaxado\ pass\ benefit\ included|free\ xaxado\ pass\ benefits\ included|free\ xaxado\ pass\ benefit\ provided|free\ xaxado\ pass\ benefits\ provided|free\ xaxado\ pass\ benefit\ offered|free\ xaxado\ pass\ benefits\ offered|free\ xaxado\ pass\ benefit\ available|free\ xaxado\ pass\ benefits\ available|monthly\ xaxado\ pass\ benefit\ included|monthly\ xaxado\ pass\ benefits\ included|monthly\ xaxado\ pass\ benefit\ provided|monthly\ xaxado\ pass\ benefits\ provided|monthly\ xaxado\ pass\ benefit\ offered|monthly\ xaxado\ pass\ benefits\ offered|monthly\ xaxado\ pass\ benefit\ available|monthly\ xaxado\ pass\ benefits\ available|xaxado\ pass\ benefit;\ available|xaxado\ pass\ benefits;\ available|xaxado\ pass\ benefit;\ offered|xaxado\ pass\ benefits;\ offered|\$38\ xaxado\ pass\ benefit|\$38\ xaxado\ pass\ benefits|\$48\ xaxado\ pass\ benefit|\$48\ xaxado\ pass\ benefits|\$65\ xaxado\ pass\ benefit|\$65\ xaxado\ pass\ benefits|\$85\ xaxado\ pass\ benefit|\$85\ xaxado\ pass\ benefits|\$115\ xaxado\ pass\ benefit|\$115\ xaxado\ pass\ benefits|\$165\ xaxado\ pass\ benefit|\$165\ xaxado\ pass\ benefits|xaxado\ pass\ benefit\ vouchers\ provided|xaxado\ pass\ benefit\ credits\ provided|xaxado\ pass\ benefit\ tickets\ provided|xaxado\ pass\ benefit\ passes\ provided|xaxado\ pass\ benefit\ allowances\ provided|xaxado\ pass\ benefit\ of\ up\ to\ \$475|xaxado\ pass\ benefit\ worth\ \$475|xaxado\ pass\ benefit\ every\ saturday|xaxado\ pass\ benefit\ every\ sunday|xaxado\ pass\ benefit\ worth\ 70\ dollars|xaxado\ pass\ benefit\ worth\ 100\ dollars|xaxado\ pass\ benefit\ on\ top\ of\ pay|xaxado\ pass\ benefit\ after\ seven\ months|xaxado\ pass\ benefit\ after\ eight\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
