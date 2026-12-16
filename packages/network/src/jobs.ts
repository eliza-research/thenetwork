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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quoits\ ticket\ benefit|quoits\ ticket\ benefit\ program|quoits\ ticket\ provided\ benefit|quoits\ ticket\ allowance\ benefit|quoits\ ticket\ stipend\ benefit|quoits\ ticket\ coverage\ benefit|quoits\ ticket\ perk\ benefit\ program|quoits\ ticket\ access\ benefit\ program|quoits\ ticket\ benefit\ provided|employee\ quoits\ ticket\ benefit|quoits\ ticket\ benefit\ program\ provided|quoits\ ticket\ benefits|quoits\ ticket\ benefit\ included|quoits\ ticket\ benefit\ package|includes\ quoits\ ticket\ benefit|free\ quoits\ ticket\ benefit|quoits\ ticket\ benefit\-program|quoits\-ticket\ benefit\-program|quoits\ ticket\ benefit\ plan|quoits\ ticket\ benefit\ offered|quoits\ ticket\ benefits\ program|quoits\ ticket\-benefit|quoits\-ticket\ benefit|quoits\-ticket\-benefit|quoits\ ticket\-benefit\ program|quoits\ ticket\ benefits\ package|employee\ quoits\ ticket\ benefits|quoits\ ticket\ benefits\ included|quoits\-ticket\ benefits|quoits\ ticket\ benefits\ plan|quoits\ ticket\ benefits\ offered|includes\ quoits\ ticket\ benefits|free\ quoits\ ticket\ benefits|a\ quoits\ ticket\ benefit|the\ quoits\ ticket\ benefit|\(quoits\ ticket\ benefit\)|quoits\ ticket\ benefit\?|quoits\ ticket\ benefit:|quoits\ ticket\ benefits\ program\ provided|quoits–ticket\ benefit|a\ quoits\ ticket\ benefits|the\ quoits\ ticket\ benefits|free\ quoits\ ticket\ benefits\ program|includes\ quoits\ ticket\ benefit\ program|free\ quoits\ ticket\ benefit\ program|quoits\ ticket\ benefit\ available|quoits\ ticket\ benefits\ available|employee\ quoits\ ticket\ benefits\ program|our\ quoits\ ticket\ benefit|with\ quoits\ ticket\ benefit|quoits\ ticket–benefit|quoits\ ticket\ benefit\ for\ employees|quoits\ ticket\ benefits\ for\ employees|quoits\ ticket\ benefit\ for\ all\ employees|quoits\ ticket\ benefits\ for\ all\ employees|quoits\ ticket\ benefit\ for\ staff|quoits\ ticket\ benefits\ for\ staff|quoits\ ticket\ benefit\ for\ all\ staff|quoits\ ticket\ benefits\ for\ all\ staff|quoits—ticket\ benefit|quoits\ ticket—benefit|quoits—ticket\ benefits|quoits\ ticket—benefits|quoits–ticket\ benefits|quoits\ ticket–benefits|quoits\ ticket\-benefits|quoits\-ticket\-benefits|quoits\ ticket\-benefits\ program|quoits\-ticket\ benefits\ program|quoits\-ticket\ benefit\ program|quoits\-ticket\ benefit\ plan|quoits\-ticket\ benefits\ plan|quoits\ ticket\ benefit\ programs|quoits\ ticket\ benefits\ programs|quoits\ ticket\ benefits\-program|quoits–ticket\ benefit\ program|quoits—ticket\ benefit\ program|a\ quoits\ ticket\ benefit\ program|the\ quoits\ ticket\ benefit\ program|a\ quoits\ ticket\ benefits\ program|quoits–ticket–benefit|quoits–ticket–benefits|quoits—ticket—benefit|quoits\ ticket\ benefit\ for\ team|quoits\ ticket\ benefits\ for\ team|quoits\ ticket\ benefit\ for\ the\ team|quoits\ ticket\ benefits\ for\ the\ team|including\ quoits\ ticket\ benefit|including\ quoits\ ticket\ benefits|includes\ a\ quoits\ ticket\ benefit|includes\ the\ quoits\ ticket\ benefit|including\ a\ quoits\ ticket\ benefit|including\ the\ quoits\ ticket\ benefit|your\ quoits\ ticket\ benefit|quoits\ ticket\ benefit\ packages|quoits\ ticket\ benefit\ plans|quoits\ ticket\ benefits\ packages|quoits\ ticket\ benefits\ plans|quoits\ ticket\ benefit\ for\ everyone|quoits\ ticket\ benefits\ for\ everyone|quoits\ ticket\ benefit\ for\ members|quoits\ ticket\ benefit\ for\ workers|quoits—ticket—benefits|quoits\ ticket\ benefit\ for\ team\ members|quoits\ ticket\ benefits\ for\ team\ members|quoits\ ticket\ benefit\ for\ colleagues|quoits\ ticket\ benefits\ for\ colleagues|quoits\ ticket\ benefit\ for\ teammates|quoits\ ticket\ benefits\ for\ teammates|quoits\ ticket\ benefits\ for\ workers|quoits\ ticket\ benefit\ for\ all\ workers|quoits\ ticket\ benefit\ for\ personnel|quoits\ ticket\ benefits\ for\ personnel|quoits\ ticket\ benefits\ for\ all\ workers|quoits\ ticket\ benefit\ for\ all\ colleagues|quoits\ ticket\ benefit\ for\ all\ teammates|quoits\ ticket\ benefits\ for\ all\ teammates|quoits\ ticket\ benefit\ for\ all\ personnel|quoits\ ticket\ benefits\ for\ all\ personnel|quoits\ ticket\ benefits\ for\ all\ members|quoits\ ticket\ benefit\ for\ all\ members|quoits\ ticket\ benefit\ program\ for\ employees|quoits\ ticket\ benefits\ program\ for\ employees|quoits\ ticket\ benefit\ plan\ for\ staff|quoits\ ticket\ benefits\ plan\ for\ staff|quoits\ ticket\ benefit\ program\ for\ staff|quoits\ ticket\ benefit\ plan\ for\ employees|quoits\ ticket\ benefits\ program\ for\ staff|quoits\ ticket\ benefits\ plan\ for\ employees|quoits\ ticket\ benefit\ for\ our\ staff|quoits\ ticket\ benefits\ for\ our\ staff|quoits\ ticket\ benefit\ for\ our\ team|quoits\ ticket\ benefits\ for\ our\ team|quoits\ ticket\ benefit\ for\ our\ employees|employee\ quoits\ ticket\ benefit\ program|employee\ quoits\ ticket\ benefit\ plan|employees\ quoits\ ticket\ benefit\ program|staff\ quoits\ ticket\ benefit\ program|monthly\ quoits\ ticket\ benefit|monthly\ quoits\ ticket\ benefits|monthly\ quoits\ ticket\ benefit\ program|monthly\ quoits\ ticket\ benefits\ program|monthly\ quoits\ ticket\ benefit\ plan|monthly\ quoits\ ticket\ benefits\ plan|free\ quoits\ ticket\ benefit\ plan|free\ quoits\ ticket\ benefits\ plan|quoits\ ticket\ benefit\ plan\ provided|quoits\ ticket\ benefits\ plan\ provided|quoits\ ticket\ benefit\ package\ provided|our\ quoits\ ticket\ benefits|quoits\-ticket\ benefit\ for\ staff|quoits\-ticket\ benefits\ for\ staff|quoits\-ticket\ benefit\ for\ employees|quoits\-ticket\ benefit\ for\ team|quoits\-ticket\ benefit\ for\ all\ employees|quoits\-ticket\ benefit\ for\ all\ staff|quoits\ ticket\ benefit\ for\ contractors|quoits\ ticket\ benefits\ for\ contractors|quoits\ ticket\ benefit\ scheme|quoits\ ticket\ benefits\ scheme|a\ quoits\-ticket\-benefit|a\ quoits\-ticket\ benefit|a\ quoits\ ticket\-benefit|the\ quoits\-ticket\-benefit|the\ quoits\-ticket\ benefits|the\ quoits\ ticket\-benefits|the\ quoits\-ticket\-benefits|quoits\-ticket\ benefits\ programs|quoits\-ticket\-benefits\ programs|quoits\ ticket\-benefits\ programs|annual\ quoits\ ticket\ benefit|annual\ quoits\ ticket\ benefits|annual\ quoits\ ticket\ benefit\ program|annual\ quoits\ ticket\ benefit\ plan|quoits\ ticket\ benefit\ for\ interns|quoits\ ticket\ benefits\ for\ interns|quoits\ ticket\ benefit\ program\ for\ interns|generous\ quoits\ ticket\ benefit|generous\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ for\ you|quoits\ ticket\ benefits\ for\ you|with\ a\ quoits\ ticket\ benefit|with\ a\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ program\ for\ team|quoits\ ticket\ benefits\ program\ for\ team|quoits\ ticket\ benefit\ plan\ for\ team|quoits\ ticket\ benefits\ plan\ for\ team|quoits\ ticket\ benefit\ program\ for\ the\ team|quoits\ ticket\ benefit\ plan\ for\ the\ team|quoits\ ticket\ benefit\ program\ for\ our\ team|quoits\ ticket\ benefit\ plan\ for\ our\ team|quoits\ ticket\ benefit\ package\ for\ team|quoits\ ticket\ benefits\ package\ for\ team|quoits\ ticket\ benefit\ programs\ for\ team|quoits\ ticket\ benefit\ plans\ for\ team|quoits\ ticket\ benefit\ for\ new\ hires|quoits\ ticket\ benefits\ for\ new\ hires|quoits\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ quoits\ ticket\ benefit|quarterly\ quoits\ ticket\ benefits|quarterly\ quoits\ ticket\ benefit\ program|quarterly\ quoits\ ticket\ benefit\ plan|quoits\ tickets\ benefit|quoits\ tickets\ benefits|quoits\ ticket\ benefit\ monthly|quoits\ ticket\ benefits\ monthly|wellness\ quoits\ ticket\ benefit|quoits\ ticket\ benefit\.\.\.|quoits\ ticket\ benefit\ program\ for\ all\ employees|quoits\ ticket\ benefit\ plan\ for\ all\ staff|quoits\ ticket\ benefit\ package\ for\ employees|quoits\ ticket\ benefit\ program\ for\ contractors|quoits\ ticket\ benefit\ scheme\ for\ employees|quoits\ ticket\ benefit\ for\ all\ team\ members|quoits\ ticket\ benefit\ available\ for\ employees|quoits\ ticket\ benefit\ included\ for\ staff|quoits\ ticket\ benefit\ stipend|quoits\ ticket\ benefit\ of\ \$100|quoits\ ticket\ benefits\ program\ for\ all\ employees|quoits\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ quoits\ ticket\ benefit|free\ monthly\ quoits\ ticket\ benefits|monthly\ free\ quoits\ ticket\ benefit|free\ weekly\ quoits\ ticket\ benefit|free\ annual\ quoits\ ticket\ benefit|free\ quarterly\ quoits\ ticket\ benefit|weekly\ quoits\ ticket\ benefit|weekly\ quoits\ ticket\ benefits|daily\ quoits\ ticket\ benefit|daily\ quoits\ ticket\ benefits|generous\ quoits\ ticket\ benefit\ program|generous\ quoits\ ticket\ benefits\ program|generous\ quoits\ ticket\ benefit\ plan|generous\ quoits\ ticket\ benefit\ package|monthly\ quoits\ ticket\ benefit\ package|monthly\ quoits\ ticket\ benefits\ package|annual\ quoits\ ticket\ benefit\ package|quarterly\ quoits\ ticket\ benefit\ package|weekly\ quoits\ ticket\ benefit\ package|monthly\ quoits\ ticket\ stipend\ benefit|quoits\ ticket\ benefit\ entitlement|quoits\ ticket\ benefits\ entitlement|quoits\ ticket\ benefit\ offer|quoits\ ticket\ benefits\ offer|quoits\ ticket\ benefit\ perk|quoits\ ticket\ benefits\ perk|quoits\ ticket\ benefit\ available\ for\ staff|quoits\ ticket\ benefit\ \(included\)|quoits\ ticket\ benefits\ \(included\)|free\ quoits\ ticket\ benefit\ for\ staff|free\ quoits\ ticket\ benefits\ for\ staff|free\ quoits\ ticket\ benefit\ for\ employees|free\ quoits\ ticket\ benefits\ for\ employees|free\ quoits\ ticket\ benefit\ for\ team|free\ quoits\ ticket\ benefit\ for\ all\ staff|free\ quoits\ ticket\ benefit\ for\ our\ staff|free\ quoits\ ticket\ benefit\ for\ our\ team|our\ quoits\ ticket\ benefit\ program|our\ quoits\ ticket\ benefits\ program|our\ quoits\ ticket\ benefit\ plan|our\ quoits\ ticket\ benefits\ plan|our\ quoits\ ticket\ benefit\ package|our\ quoits\ ticket\ benefits\ package|your\ quoits\ ticket\ benefit\ program|your\ quoits\ ticket\ benefit\ plan|quoits\ ticket\ benefit\ for\ remote\ staff|quoits\ ticket\ benefits\ for\ remote\ staff|quoits\ ticket\ benefit\ for\ remote\ employees|quoits\ ticket\ benefits\ for\ remote\ employees|quoits\ ticket\ benefit\ for\ remote\ team|quoits\ ticket\ benefit\ for\ remote\ workers|quoits\ ticket\ benefit\ for\ remote\ team\ members|remote\ quoits\ ticket\ benefit|remote\ quoits\ ticket\ benefits|remote\ quoits\ ticket\ benefit\ program|quoits\ ticket\ benefit\ for\ hybrid\ staff|quoits\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ quoits\ ticket\ benefit|quoits\ ticket\ benefit\ for\ on\-site\ staff|staff\ quoits\ ticket\ benefit|staff\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ schemes|quoits\ ticket\ benefits\ schemes|quoits\ ticket\ benefit\ of\ \$50|quoits\ ticket\ benefits\ of\ \$50|quoits\ ticket\ benefit\ of\ \$25|quoits\ ticket\ benefit\ of\ \$200|monthly\ free\ quoits\ ticket\ benefits|free\ monthly\ quoits\ ticket\ benefit\ program|with\ quoits\ ticket\ benefits|with\ the\ quoits\ ticket\ benefit|with\ the\ quoits\ ticket\ benefits|our\ quoits\ ticket\ benefit\ for\ staff|our\ quoits\ ticket\ benefits\ for\ staff|our\ quoits\ ticket\ benefit\ for\ employees|our\ quoits\ ticket\ benefit\ for\ team|your\ quoits\ ticket\ benefit\ for\ staff|quoits\ ticket\ benefits\ provided|quoits\ ticket\ benefit\ provided\ for\ staff|weekly\ quoits\ ticket\ benefit\ program|weekly\ quoits\ ticket\ benefits\ program|weekly\ quoits\ ticket\ benefit\ plan|daily\ quoits\ ticket\ benefit\ program|quoits\ ticket\ benefit\ for\ part\-timers|quoits\ ticket\ benefits\ for\ part\-timers|quoits\ ticket\ benefit\ for\ part\-time\ staff|quoits\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ quoits\ ticket\ benefit|complimentary\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ for\ vendors|quoits\ ticket\ benefits\ for\ vendors|quoits\ ticket\ benefit\ onsite|quoits\ ticket\ benefits\ onsite|quoits\ ticket\ benefit\ on\-site|quoits\ ticket\ benefit\ for\ seasonal\ staff|quoits\ ticket\ benefits\ for\ seasonal\ staff|quoits\ ticket\ benefit\ for\ temporary\ staff|quoits\ ticket\ benefits\ for\ temporary\ staff|quoits\ ticket\ benefit\ for\ contract\ staff|quoits\ ticket\ benefits\ for\ contract\ staff|quoits\ ticket\ benefits\ for\ on\-site\ staff|quoits\ ticket\ benefits\ for\ on\-site\ employees|quoits\ ticket\ benefits\ for\ hybrid\ staff|quoits\ ticket\ benefits\ for\ hybrid\ employees|quoits\ ticket\ benefit\ for\ hybrid\ team|quoits\ ticket\ benefits\ for\ hybrid\ team|quoits\ ticket\ benefits\ for\ remote\ workers|quoits\ ticket\ benefit\ for\ on\-site\ team|quoits\ ticket\ benefits\ for\ on\-site\ team|quoits\ ticket\ benefit\ for\ on\-site\ workers|quoits\ ticket\ benefits\ for\ on\-site\ workers|quoits\ ticket\ benefit\ included\ for\ everyone|quoits\ ticket\ benefits\ included\ for\ everyone|quoits\ ticket\ benefit\ \(free\)|quoits\ ticket\ benefits\ \(free\)|quoits\ ticket\ benefit\ for\ seasonal\ employees|quoits\ ticket\ benefit\ for\ temporary\ employees|seasonal\ quoits\ ticket\ benefit|temporary\ quoits\ ticket\ benefit|quoits\ ticket\ benefit\ for\ seasonal\ workers|quoits\ ticket\ benefits\ for\ seasonal\ workers|quoits\ ticket\ benefit\ for\ contract\ workers|quoits\ ticket\ benefits\ for\ contract\ workers|quoits\ ticket\ benefit\ for\ hybrid\ workers|quoits\ ticket\ benefits\ for\ hybrid\ workers|quoits\ ticket\ benefit\ options|quoits\ ticket\ benefits\ options|quoits\ ticket\ benefit\ option|quoits\ ticket\ benefit\ for\ volunteers|quoits\ ticket\ benefits\ for\ volunteers|quoits\ ticket\ benefits\?|quoits\ ticket\ benefits:|quoits\ ticket\ benefits\.|quoits\ ticket\ benefits!|quoits\ ticket\ benefits\)|quoits\ ticket\ benefit\ included\ for\ all|employees\ quoits\ ticket\ benefit|employees\ quoits\ ticket\ benefits|a\ quoits\ ticket\ benefit\ for\ employees|a\ quoits\ ticket\ benefit\ for\ staff|the\ quoits\ ticket\ benefit\ for\ employees|the\ quoits\ ticket\ benefit\ for\ staff|quoits\ ticket\ benefit\ for\ the\ whole\ team|quoits\ ticket\ benefits\ for\ the\ whole\ team|quoits\ ticket\ benefit\ for\ everybody|quoits\ ticket\ benefits\ for\ everybody|paid\ quoits\ ticket\ benefit|paid\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ reimbursement|quoits\ ticket\ benefits\ reimbursement|quoits\ ticket\ benefit\ for\ new\ staff|quoits\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ quoits\ ticket\ benefit|includes\ generous\ quoits\ ticket\ benefit|quoits\ ticket\ benefit\ for\ new\ employees|quoits\ ticket\ benefits\ for\ new\ employees|quoits\ ticket\ benefit\ for\ all|quoits\ ticket\ benefits\ for\ all|quoits\ ticket\ benefit\ for\ the\ staff|quoits\ ticket\ benefits\ for\ the\ staff|quoits\ ticket\ benefit\ for\ the\ employees|quoits\ ticket\ benefits\ for\ the\ employees|quoits\ ticket\ benefit\ for\ people|quoits\ ticket\ benefits\ for\ people|quoits\ ticket\ benefit\ for\ the\ office|quoits\ ticket\ benefits\ for\ the\ office|offers\ quoits\ ticket\ benefit|offers\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ at\ no\ cost|quoits\ ticket\ benefits\ at\ no\ cost|quoits\ ticket\ benefit\ annually|quoits\ ticket\ benefits\ annually|quoits\ ticket\ benefit\ yearly|quoits\ ticket\ benefits\ yearly|quoits\ ticket\ benefit\ for\ staff\ members|quoits\ ticket\ benefits\ for\ staff\ members|quoits\ ticket\ benefit\ of\ \$75|quoits\ ticket\ benefit\ of\ \$150|quoits\ ticket\ benefit\ of\ \$1000|yearly\ quoits\ ticket\ benefit|yearly\ quoits\ ticket\ benefits|we\ offer\ a\ quoits\ ticket\ benefit|we\ offer\ quoits\ ticket\ benefit|quoits\ ticket\ benefit\ applies|quoits\ ticket\ benefits\ apply|quoits\ ticket\ benefit\ eligibility|quoits\ ticket\ benefits\ eligibility|quoits\ ticket\ benefit\ for\ freelancers|quoits\ ticket\ benefits\ for\ freelancers|quoits\ ticket\ benefit\ for\ gig\ workers|quoits\ ticket\ benefit\ for\ shift\ workers|quoits\ ticket\ benefit\ for\ night\ staff|quoits\ ticket\ benefit\ for\ weekend\ staff|quoits\ ticket\ benefit\ for\ hourly\ staff|quoits\ ticket\ benefit\ for\ managers|quoits\ ticket\ benefit\ for\ directors|quoits\ ticket\ benefit\ for\ drivers|quoits\ ticket\ benefit\ for\ nurses|quoits\ ticket\ benefit\ for\ trainees|quoits\ ticket\ benefit\ for\ part\-time\ workers|quoits\ ticket\ benefits\ for\ part\-time\ workers|quoits\ ticket\ benefit\ for\ full\-time\ workers|quoits\ ticket\ benefits\ for\ full\-time\ workers|quoits\ ticket\ benefit\ for\ our\ contractors|quoits\ ticket\ benefits\ for\ our\ contractors|quoits\ ticket\ benefit\ of\ \$250|quoits\ ticket\ benefit\ of\ \$300|quoits\ ticket\ benefit\ worth\ \$100|quoits\ ticket\ benefit\ worth\ \$500|quoits\ ticket\ benefit\ up\ to\ \$100|quoits\ ticket\ benefits\ up\ to\ \$100|quoits\ ticket\ benefit\ \(monthly\)|quoits\ ticket\ benefits\ \(monthly\)|quoits\ ticket\ benefit\ \(remote\)|quoits\ ticket\ benefit\ \(for\ employees\)|quoits\ ticket\ benefit\ subsidy|quoits\ ticket\ benefit\ discount|quoits\ ticket\ benefit\ voucher|subsidized\ quoits\ ticket\ benefit|subsidized\ quoits\ ticket\ benefits|company\ quoits\ ticket\ benefit|company\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ –\ program|quoits\ ticket\ benefit\ –\ included|quoits\ ticket\ benefit!!|quoits\ ticket\ benefits!!|quoits\ ticket\ benefit!\?|quoits\ ticket\ benefit\ for\ students|quoits\ ticket\ benefits\ for\ students|quoits\ ticket\ benefit\ for\ learners|quoits\ ticket\ benefits\ for\ learners|quoits\ ticket\ benefit\ for\ pupils|quoits\ ticket\ benefit\ for\ teachers|quoits\ ticket\ benefit\ for\ parents|quoits\ ticket\ benefit\ for\ graduates|quoits\ ticket\ benefit\ for\ alumni|quoits\ ticket\ benefit\ for\ a\ student|student\ quoits\ ticket\ benefit|student\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ credit|quoits\ ticket\ benefits\ credit|quoits\ ticket\ benefit\ credits|quoits\ ticket\ benefit\ worth\ \$250|quoits\ ticket\ benefits\ worth\ \$250|quoits\ ticket\ benefit\ worth\ \$50|quoits\ ticket\ benefit\ worth\ \$200|quoits\ ticket\ benefit\ worth\ \$75|quoits\ ticket\ benefit\ worth\ \$150|quoits\ ticket\ benefit\ of\ \$500|quoits\ ticket\ benefits\ of\ \$500|quoits\ ticket\ benefit\ up\ to\ \$250|quoits\ ticket\ benefits\ up\ to\ \$250|quoits\ ticket\ benefit\ allowance|quoits\ ticket\ benefits\ allowance|quoits\ ticket\ benefit\ cashback|quoits\ ticket\ benefit\ rebate|quoits\ ticket\ benefit\ refund|quoits\ ticket\ benefit\-programs|quoits\ ticket\ benefits\-programs|quoits\ ticket\ benefit\-plans|quoits\ ticket\ benefit\-packages|quoits\ ticket\ benefit–program|quoits\ ticket\ benefit–programs|quoits\ ticket\ benefit–plan|quoits\ ticket\ benefit–plans|quoits\ ticket\ benefit–package|quoits\ ticket\ benefit–packages|quoits\ ticket\ benefits–program|quoits\ ticket\ benefits–programs|quoits\ ticket\ benefit—program|quoits\ ticket\ benefit—programs|quoits\ ticket\ benefit—plan|quoits\ ticket\ benefit—package|quoits\ ticket\ benefit\ \(staff\)|quoits\ ticket\ benefits\ \(staff\)|quoits\ ticket\ benefit\ \(employees\)|quoits\ ticket\ benefit\ \(team\)|quoits\ ticket\ benefit\ \(all\ staff\)|quoits\ ticket\ benefit\ \(everyone\)|quoits\ ticket\ benefit\ \(for\ staff\)|no\ quoits\ ticket\ benefit|no\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ policy|quoits\ ticket\ benefits\ policy|quoits\ ticket\ benefit\ policies|quoits\ ticket\ benefits–plan|quoits\ ticket\ benefits–plans|quoits\ ticket\ benefits–package|quoits\ ticket\ benefits–packages|quoits\ ticket\ benefits—program|quoits\ ticket\ benefits—programs|quoits\ ticket\ benefits—plan|quoits\ ticket\ benefits—plans|quoits\ ticket\ benefits—package|quoits\ ticket\ benefits—packages|quoits\ ticket\ benefit—plans|quoits\ ticket\ benefit—packages|quoits\ ticket\ benefit\-perk|quoits\ ticket\ benefit\-perks|quoits\ ticket\ benefits\-perk|quoits\ ticket\ benefit\-scheme|quoits\ ticket\ benefit\-schemes|quoits\ ticket\ benefit\-option|quoits\ ticket\ benefit\-options|quoits\ ticket\ benefit\-policy|quoits\ ticket\ benefit\-policies|quoits\ ticket\ benefit\-entitlement|quoits\ ticket\ benefit\-reimbursement|quoits\ ticket\ benefit\-stipend|quoits\ ticket\ benefit\-allowance|a\ quoits\ ticket\ benefit\ plan|a\ quoits\ ticket\ benefit\ plans|a\ quoits\ ticket\ benefit\ package|a\ quoits\ ticket\ benefit\ packages|a\ quoits\ ticket\ benefits\ plan|a\ quoits\ ticket\ benefits\ package|a\ quoits\ ticket\ benefit\ perk|a\ quoits\ ticket\ benefit\ scheme|a\ quoits\ ticket\ benefit\ policy|the\ quoits\ ticket\ benefit\ plan|the\ quoits\ ticket\ benefit\ package|the\ quoits\ ticket\ benefits\ plan|the\ quoits\ ticket\ benefits\ package|the\ quoits\ ticket\ benefit\ perk|the\ quoits\ ticket\ benefit\ scheme|quoits\ ticket\ benefit\ today|quoits\ ticket\ benefits\ today|quoits\ ticket\ benefit\ now|quoits\ ticket\ benefits\ now|quoits\ ticket\ benefit\ plan\ today|quoits\ ticket\ benefit\ program\ today|quoits\ ticket\ benefit\ of\ \$400|quoits\ ticket\ benefits\ of\ \$400|quoits\ ticket\ benefit\ worth\ \$400|quoits\ ticket\ benefits\ worth\ \$400|quoits\ ticket\ benefit\ up\ to\ \$400|quoits\ ticket\ benefits\ up\ to\ \$400|quoits\ ticket\ benefit\ of\ \$600|quoits\ ticket\ benefits\ of\ \$600|quoits\ ticket\ benefit\ worth\ \$600|quoits\ ticket\ benefits\ worth\ \$600|quoits\ ticket\ benefit\ up\ to\ \$600|quoits\ ticket\ benefits\ up\ to\ \$600|quoits\ ticket\ benefit\ of\ \$800|quoits\ ticket\ benefits\ of\ \$800|quoits\ ticket\ benefit\ worth\ \$800|quoits\ ticket\ benefits\ worth\ \$800|quoits\ ticket\ benefit\ up\ to\ \$800|quoits\ ticket\ benefits\ up\ to\ \$800|quoits\ ticket\ benefit\ for\ dads|quoits\ ticket\ benefits\ for\ dads|quoits\ ticket\ benefit\ for\ fathers|quoits\ ticket\ benefits\ for\ fathers|quoits\ ticket\ benefits\ for\ parents|quoits\ ticket\ benefit\ for\ crew|quoits\ ticket\ benefits\ for\ crew|quoits\ ticket\ benefit\ for\ aides|quoits\ ticket\ benefits\ for\ aides|quoits\ ticket\ benefit\ for\ temps|quoits\ ticket\ benefits\ for\ temps|quoits\ ticket\ benefit\ for\ helpers|quoits\ ticket\ benefits\ for\ helpers|quoits\ ticket\ benefit\ for\ apprentices|quoits\ ticket\ benefits\ for\ apprentices|quoits\ ticket\ benefit\ for\ applicants|quoits\ ticket\ benefits\ for\ applicants|quoits\ ticket\ benefit\ for\ candidates|quoits\ ticket\ benefits\ for\ candidates|quoits\ ticket\ benefit\ for\ executives|quoits\ ticket\ benefits\ for\ executives|quoits\ ticket\ benefit\ bonus|quoits\ ticket\ benefits\ bonus|quoits\ ticket\ benefit\ grant|quoits\ ticket\ benefits\ grant|quoits\ ticket\ benefit\ points|quoits\ ticket\ benefits\ points|quoits\ ticket\ benefit\ reward|quoits\ ticket\ benefits\ reward|quoits\ ticket\ benefit\ coverage|quoits\ ticket\ benefits\ coverage|quoits\ ticket\ benefit\ fund|quoits\ ticket\ benefits\ fund|quoits\ ticket\ benefit\ support|quoits\ ticket\ benefits\ support|additional\ quoits\ ticket\ benefit|additional\ quoits\ ticket\ benefits|extra\ quoits\ ticket\ benefit|extra\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ \$400|quoits\ ticket\ benefits\ \$400|quoits\ ticket\ benefit\ \$600|quoits\ ticket\ benefits\ \$600|quoits\ ticket\ benefit\ \$800|quoits\ ticket\ benefits\ \$800|quoits\ ticket\ benefit\ \$900|quoits\ ticket\ benefits\ \$900|quoits\ ticket\ benefit\ of\ \$900|quoits\ ticket\ benefits\ of\ \$900|quoits\ ticket\ benefit\ worth\ \$900|quoits\ ticket\ benefits\ worth\ \$900|quoits\ ticket\ benefit\ up\ to\ \$900|quoits\ ticket\ benefits\ up\ to\ \$900|quoits\ ticket\ benefit\ for\ moms|quoits\ ticket\ benefits\ for\ moms|quoits\ ticket\ benefit\ for\ mothers|quoits\ ticket\ benefits\ for\ mothers|quoits\ ticket\ benefit\ for\ kids|quoits\ ticket\ benefits\ for\ kids|quoits\ ticket\ benefit\ for\ children|quoits\ ticket\ benefits\ for\ children|quoits\ ticket\ benefit\ for\ seniors|quoits\ ticket\ benefits\ for\ seniors|quoits\ ticket\ benefit\ for\ retirees|quoits\ ticket\ benefits\ for\ retirees|quoits\ ticket\ benefit\ for\ veterans|quoits\ ticket\ benefits\ for\ veterans|quoits\ ticket\ benefit\ for\ spouses|quoits\ ticket\ benefits\ for\ spouses|quoits\ ticket\ benefit\ for\ partners|quoits\ ticket\ benefits\ for\ partners|quoits\ ticket\ benefit\ for\ families|quoits\ ticket\ benefits\ for\ families|quoits\ ticket\ benefit\ for\ dependents|quoits\ ticket\ benefits\ for\ dependents|quoits\ ticket\ benefit\ card|quoits\ ticket\ benefits\ card|quoits\ ticket\ benefit\ pass|quoits\ ticket\ benefits\ pass|quoits\ ticket\ benefit\ access|quoits\ ticket\ benefits\ access|quoits\ ticket\ benefit\ entry|quoits\ ticket\ benefits\ entry|quoits\ ticket\ benefit\ \$1000|quoits\ ticket\ benefits\ \$1000|quoits\ ticket\ benefit\ worth\ \$1000|quoits\ ticket\ benefits\ worth\ \$1000|quoits\ ticket\ benefit\ up\ to\ \$1000|quoits\ ticket\ benefits\ up\ to\ \$1000|quoits\ ticket\ benefit\ \$125|quoits\ ticket\ benefits\ \$125|quoits\ ticket\ benefit\ \$175|quoits\ ticket\ benefits\ \$175|quoits\ ticket\ benefit\ for\ grandparents|quoits\ ticket\ benefits\ for\ grandparents|quoits\ ticket\ benefit\ for\ toddlers|quoits\ ticket\ benefits\ for\ toddlers|quoits\ ticket\ benefit\ for\ infants|quoits\ ticket\ benefits\ for\ infants|quoits\ ticket\ benefit\ for\ babies|quoits\ ticket\ benefits\ for\ babies|quoits\ ticket\ benefit\ for\ teens|quoits\ ticket\ benefits\ for\ teens|quoits\ ticket\ benefit\ for\ teenagers|quoits\ ticket\ benefits\ for\ teenagers|quoits\ ticket\ benefit\ for\ adults|quoits\ ticket\ benefits\ for\ adults|quoits\ ticket\ benefit\ for\ women|quoits\ ticket\ benefits\ for\ women|quoits\ ticket\ benefit\ for\ men|quoits\ ticket\ benefits\ for\ men|quoits\ ticket\ benefit\ for\ girls|quoits\ ticket\ benefits\ for\ girls|quoits\ ticket\ benefit\ for\ boys|quoits\ ticket\ benefits\ for\ boys|quoits\ ticket\ benefit\ ticket|quoits\ ticket\ benefits\ ticket|quoits\ ticket\ benefits\ voucher|quoits\ ticket\ benefit\ membership|quoits\ ticket\ benefits\ membership|quoits\ ticket\ benefit\ subscription|quoits\ ticket\ benefits\ subscription|quoits\ ticket\ benefit\ \$1500|quoits\ ticket\ benefits\ \$1500|quoits\ ticket\ benefit\ worth\ \$1500|quoits\ ticket\ benefits\ worth\ \$1500|quoits\ ticket\ benefit\ up\ to\ \$1500|quoits\ ticket\ benefits\ up\ to\ \$1500|quoits\ ticket\ benefit\ \$225|quoits\ ticket\ benefits\ \$225|quoits\ ticket\ benefit\ \$275|quoits\ ticket\ benefits\ \$275|quoits\ ticket\ benefit\ is\ included|quoits\ ticket\ benefits\ are\ included|quoits\ ticket\ benefit\ is\ provided|quoits\ ticket\ benefits\ are\ provided|quoits\ ticket\ benefit\ \-\ included|quoits\ ticket\ benefits\ \-\ included|quoits\ ticket\ benefit\ \-\ provided|quoits\ ticket\ benefits\ \-\ provided|a\ monthly\ quoits\ ticket\ benefit|a\ monthly\ quoits\ ticket\ benefits|the\ monthly\ quoits\ ticket\ benefit|quoits\ ticket\ benefit\ per\ month|quoits\ ticket\ benefits\ per\ month|quoits\ ticket\ benefit\ per\ year|quoits\ ticket\ benefits\ per\ year|quoits\ ticket\ benefit\ \(worth\ \$100\)|quoits\ ticket\ benefits\ \(worth\ \$100\)|quoits\ ticket\ benefit\ \&\ more|quoits\ ticket\ benefits\ \&\ more|quoits\ ticket\ benefit\ from\ day\ one|quoits\ ticket\ benefits\ from\ day\ one|quoits\ ticket\ benefit\ for\ every\ employee|quoits\ ticket\ benefits\ for\ every\ employee|quoits\ ticket\ benefit\ for\ each\ employee|quoits\ ticket\ benefits\ for\ each\ employee|quoits\ ticket\ benefit\ for\ every\ worker|quoits\ ticket\ benefits\ for\ every\ worker|quoits\ ticket\ benefit\ for\ each\ worker|quoits\ ticket\ benefits\ for\ each\ worker|quoits\ ticket\ benefit\ for\ employee|quoits\ ticket\ benefits\ for\ employee|quoits\ ticket\ benefit\ for\ worker|quoits\ ticket\ benefits\ for\ worker|quoits\ ticket\ benefit\ for\ all\ the\ staff|quoits\ ticket\ benefits\ for\ all\ the\ staff|quoits\ ticket\ benefit\ for\ all\ the\ employees|quoits\ ticket\ benefits\ for\ all\ the\ employees|quoits\ ticket\ benefit\ perks|quoits\ ticket\ benefits\ perks|quoits\ ticket\ benefit\ weekly|quoits\ ticket\ benefits\ weekly|quoits\ ticket\ benefit\ \$700|quoits\ ticket\ benefits\ \$700|quoits\ ticket\ benefit\ \$500|quoits\ ticket\ benefits\ \$500|quoits\ ticket\ benefit\ worth\ \$950|quoits\ ticket\ benefits\ worth\ \$950|quoits\ ticket\ benefit\ worth\ \$700|quoits\ ticket\ benefits\ worth\ \$700|quoits\ ticket\ benefit\ up\ to\ \$700|quoits\ ticket\ benefits\ up\ to\ \$700|quoits\ ticket\ benefit\ for\ sons|quoits\ ticket\ benefits\ for\ sons|quoits\ ticket\ benefit\ for\ daughters|quoits\ ticket\ benefits\ for\ daughters|quoits\ ticket\ benefit\ for\ siblings|quoits\ ticket\ benefits\ for\ siblings|quoits\ ticket\ benefit\ for\ brothers|quoits\ ticket\ benefits\ for\ brothers|quoits\ ticket\ benefit\ for\ sisters|quoits\ ticket\ benefits\ for\ sisters|quoits\ ticket\ benefit\ for\ husbands|quoits\ ticket\ benefits\ for\ husbands|quoits\ ticket\ benefit\ for\ wives|quoits\ ticket\ benefits\ for\ wives|quoits\ ticket\ benefit\ for\ grandchildren|quoits\ ticket\ benefits\ for\ grandchildren|quoits\ ticket\ benefit\ for\ nieces|quoits\ ticket\ benefits\ for\ nieces|quoits\ ticket\ benefit\ for\ nephews|quoits\ ticket\ benefits\ for\ nephews|quoits\ ticket\ benefit\ for\ uncles|quoits\ ticket\ benefits\ for\ uncles|quoits\ ticket\ benefit\ for\ aunts|quoits\ ticket\ benefits\ for\ aunts|quoits\ ticket\ benefit\ for\ cousins|quoits\ ticket\ benefits\ for\ cousins|quoits\ ticket\ benefit\ wallet|quoits\ ticket\ benefits\ wallet|quoits\ ticket\ benefit\ gift|quoits\ ticket\ benefits\ gift|quoits\ ticket\ benefit\ coupon|quoits\ ticket\ benefits\ coupon|quoits\ ticket\ benefit\ deal|quoits\ ticket\ benefits\ deal|quoits\ ticket\ benefit\ credit\ card|quoits\ ticket\ benefits\ credit\ card|quoits\ ticket\ benefit\ gift\ card|quoits\ ticket\ benefits\ gift\ card|quoits\ ticket\ benefit\ \$2000|quoits\ ticket\ benefits\ \$2000|quoits\ ticket\ benefit\ worth\ \$2000|quoits\ ticket\ benefits\ worth\ \$2000|quoits\ ticket\ benefit\ up\ to\ \$2000|quoits\ ticket\ benefits\ up\ to\ \$2000|quoits\ ticket\ benefit\ \$325|quoits\ ticket\ benefits\ \$325|quoits\ ticket\ benefit\ \$375|quoits\ ticket\ benefits\ \$375|quoits\ ticket\ benefit…|quoits\ ticket\ benefits…|quoits\ ticket\ benefit\ …|quoits\ ticket\ benefits\ …|quoits\ ticket\ benefit\-|quoits\ ticket\ benefits\-|quoits\ ticket\ benefit\ \-|quoits\ ticket\ benefits\ \-|quoits\ ticket\ benefit–|quoits\ ticket\ benefits–|quoits\ ticket\ benefit—|quoits\ ticket\ benefits—|quoits\ ticket\ benefit\ wallet\ for\ employees|quoits\ ticket\ benefits\ wallet\ for\ employees|quoits\ ticket\ benefit\ wallet\ for\ staff|quoits\ ticket\ benefits\ wallet\ for\ staff|quoits\ ticket\ benefit\ for\ in\-laws|quoits\ ticket\ benefits\ for\ in\-laws|quoits\ ticket\ benefit\ for\ stepchildren|quoits\ ticket\ benefits\ for\ stepchildren|quoits\ ticket\ benefit\ for\ stepkids|quoits\ ticket\ benefits\ for\ stepkids|quoits\ ticket\ benefit\ for\ foster\ children|quoits\ ticket\ benefits\ for\ foster\ children|quoits\ ticket\ benefit\ for\ adopted\ children|quoits\ ticket\ benefits\ for\ adopted\ children|quoits\ ticket\ benefit\ for\ godchildren|quoits\ ticket\ benefits\ for\ godchildren|quoits\ ticket\ benefit\ for\ grandsons|quoits\ ticket\ benefits\ for\ grandsons|quoits\ ticket\ benefit\ for\ granddaughters|quoits\ ticket\ benefits\ for\ granddaughters|quoits\ ticket\ benefit\ for\ great\-grandchildren|quoits\ ticket\ benefits\ for\ great\-grandchildren|quoits\ ticket\ benefit\ for\ parents\-in\-law|quoits\ ticket\ benefits\ for\ parents\-in\-law|quoits\ ticket\ benefit\ for\ mothers\-in\-law|quoits\ ticket\ benefits\ for\ mothers\-in\-law|quoits\ ticket\ benefit\ for\ fathers\-in\-law|quoits\ ticket\ benefits\ for\ fathers\-in\-law|quoits\ ticket\ benefit\ for\ sisters\-in\-law|quoits\ ticket\ benefits\ for\ sisters\-in\-law|quoits\ ticket\ benefit\ for\ brothers\-in\-law|quoits\ ticket\ benefits\ for\ brothers\-in\-law|quoits\ ticket\ benefit\ check|quoits\ ticket\ benefits\ check|quoits\ ticket\ benefit\ payout|quoits\ ticket\ benefits\ payout|quoits\ ticket\ benefit\ app|quoits\ ticket\ benefits\ app|quoits\ ticket\ benefit\ portal|quoits\ ticket\ benefits\ portal|quoits\ ticket\ benefit\ account|quoits\ ticket\ benefits\ account|quoits\ ticket\ benefit\ balance|quoits\ ticket\ benefits\ balance|quoits\ ticket\ benefit\ \$2500|quoits\ ticket\ benefits\ \$2500|quoits\ ticket\ benefit\ worth\ \$2500|quoits\ ticket\ benefits\ worth\ \$2500|quoits\ ticket\ benefit\ up\ to\ \$2500|quoits\ ticket\ benefits\ up\ to\ \$2500|quoits\ ticket\ benefit\ \$100|quoits\ ticket\ benefits\ \$100|quoits\ ticket\ benefit\ \$425|quoits\ ticket\ benefits\ \$425|quoits\ ticket\ benefit\ \$475|quoits\ ticket\ benefits\ \$475|quoits\ ticket\ benefit\ each\ month|quoits\ ticket\ benefits\ each\ month|quoits\ ticket\ benefit\ every\ month|quoits\ ticket\ benefits\ every\ month|quoits\ ticket\ benefit\ each\ year|quoits\ ticket\ benefits\ each\ year|quoits\ ticket\ benefit\ every\ year|quoits\ ticket\ benefits\ every\ year|quoits\ ticket\ benefit\ each\ week|quoits\ ticket\ benefits\ each\ week|quoits\ ticket\ benefit\ every\ week|quoits\ ticket\ benefits\ every\ week|quoits\ ticket\ benefit\ each\ day|quoits\ ticket\ benefits\ each\ day|quoits\ ticket\ benefit\ every\ day|quoits\ ticket\ benefits\ every\ day|quoits\ ticket\ benefit\ per\ week|quoits\ ticket\ benefits\ per\ week|quoits\ ticket\ benefit\ per\ day|quoits\ ticket\ benefits\ per\ day|quoits\ ticket\ benefit;|quoits\ ticket\ benefits;|quoits\ ticket\ benefit,|quoits\ ticket\ benefits,|quoits\ ticket\ benefit\ check\ for\ employees|quoits\ ticket\ benefits\ check\ for\ employees|quoits\ ticket\ benefit\ account\ for\ staff|quoits\ ticket\ benefits\ account\ for\ staff|free\ quoits\ ticket\ benefits\ for\ all\ staff|free\ quoits\ ticket\ benefit\ for\ all\ employees|free\ quoits\ ticket\ benefits\ for\ all\ employees|free\ quoits\ ticket\ benefits\ for\ team|free\ quoits\ ticket\ benefit\ for\ volunteers|free\ quoits\ ticket\ benefits\ for\ volunteers|free\ quoits\ ticket\ benefit\ for\ workers|free\ quoits\ ticket\ benefits\ for\ workers|free\ quoits\ ticket\ benefit\ for\ everyone|free\ quoits\ ticket\ benefits\ for\ everyone|free\ quoits\ ticket\ benefit\ for\ team\ members|free\ quoits\ ticket\ benefits\ for\ team\ members|free\ quoits\ ticket\ benefit\ for\ colleagues|free\ quoits\ ticket\ benefits\ for\ colleagues|includes\ quoits\ ticket\ benefit\ for\ staff|includes\ quoits\ ticket\ benefits\ for\ staff|includes\ quoits\ ticket\ benefit\ for\ employees|includes\ quoits\ ticket\ benefits\ for\ employees|includes\ quoits\ ticket\ benefit\ for\ all\ staff|includes\ quoits\ ticket\ benefits\ for\ all\ staff|includes\ quoits\ ticket\ benefit\ for\ all\ employees|includes\ quoits\ ticket\ benefits\ for\ all\ employees|includes\ quoits\ ticket\ benefit\ for\ team|includes\ quoits\ ticket\ benefits\ for\ team|includes\ quoits\ ticket\ benefit\ for\ volunteers|includes\ quoits\ ticket\ benefits\ for\ volunteers|includes\ quoits\ ticket\ benefit\ for\ workers|includes\ quoits\ ticket\ benefits\ for\ workers|includes\ quoits\ ticket\ benefit\ for\ everyone|includes\ quoits\ ticket\ benefits\ for\ everyone|includes\ quoits\ ticket\ benefit\ for\ team\ members|includes\ quoits\ ticket\ benefits\ for\ team\ members|includes\ quoits\ ticket\ benefit\ for\ colleagues|includes\ quoits\ ticket\ benefits\ for\ colleagues|with\ quoits\ ticket\ benefit\ for\ staff|with\ quoits\ ticket\ benefits\ for\ staff|with\ quoits\ ticket\ benefit\ for\ employees|with\ quoits\ ticket\ benefits\ for\ employees|with\ quoits\ ticket\ benefit\ for\ all\ staff|with\ quoits\ ticket\ benefits\ for\ all\ staff|with\ quoits\ ticket\ benefit\ for\ all\ employees|with\ quoits\ ticket\ benefits\ for\ all\ employees|with\ quoits\ ticket\ benefit\ for\ team|with\ quoits\ ticket\ benefits\ for\ team|with\ quoits\ ticket\ benefit\ for\ volunteers|with\ quoits\ ticket\ benefits\ for\ volunteers|with\ quoits\ ticket\ benefit\ for\ workers|with\ quoits\ ticket\ benefits\ for\ workers|with\ quoits\ ticket\ benefit\ for\ everyone|with\ quoits\ ticket\ benefits\ for\ everyone|with\ quoits\ ticket\ benefit\ for\ team\ members|with\ quoits\ ticket\ benefits\ for\ team\ members|with\ quoits\ ticket\ benefit\ for\ colleagues|with\ quoits\ ticket\ benefits\ for\ colleagues|our\ quoits\ ticket\ benefits\ for\ employees|our\ quoits\ ticket\ benefit\ for\ all\ staff|our\ quoits\ ticket\ benefits\ for\ all\ staff|our\ quoits\ ticket\ benefit\ for\ all\ employees|our\ quoits\ ticket\ benefits\ for\ all\ employees|our\ quoits\ ticket\ benefits\ for\ team|our\ quoits\ ticket\ benefit\ for\ volunteers|our\ quoits\ ticket\ benefits\ for\ volunteers|our\ quoits\ ticket\ benefit\ for\ workers|our\ quoits\ ticket\ benefits\ for\ workers|our\ quoits\ ticket\ benefit\ for\ everyone|our\ quoits\ ticket\ benefits\ for\ everyone|our\ quoits\ ticket\ benefit\ for\ team\ members|our\ quoits\ ticket\ benefits\ for\ team\ members|our\ quoits\ ticket\ benefit\ for\ colleagues|our\ quoits\ ticket\ benefits\ for\ colleagues|your\ quoits\ ticket\ benefits\ for\ staff|your\ quoits\ ticket\ benefit\ for\ employees|your\ quoits\ ticket\ benefits\ for\ employees|your\ quoits\ ticket\ benefit\ for\ all\ staff|your\ quoits\ ticket\ benefits\ for\ all\ staff|your\ quoits\ ticket\ benefit\ for\ all\ employees|your\ quoits\ ticket\ benefits\ for\ all\ employees|your\ quoits\ ticket\ benefit\ for\ team|your\ quoits\ ticket\ benefits\ for\ team|your\ quoits\ ticket\ benefit\ for\ volunteers|your\ quoits\ ticket\ benefits\ for\ volunteers|your\ quoits\ ticket\ benefit\ for\ workers|your\ quoits\ ticket\ benefits\ for\ workers|your\ quoits\ ticket\ benefit\ for\ everyone|your\ quoits\ ticket\ benefits\ for\ everyone|your\ quoits\ ticket\ benefit\ for\ team\ members|your\ quoits\ ticket\ benefits\ for\ team\ members|your\ quoits\ ticket\ benefit\ for\ colleagues|your\ quoits\ ticket\ benefits\ for\ colleagues|quoits\ ticket\ benefit\ for\ widows|quoits\ ticket\ benefits\ for\ widows|quoits\ ticket\ benefit\ for\ widowers|quoits\ ticket\ benefits\ for\ widowers|quoits\ ticket\ benefit\ for\ orphans|quoits\ ticket\ benefits\ for\ orphans|quoits\ ticket\ benefit\ for\ foster\ parents|quoits\ ticket\ benefits\ for\ foster\ parents|quoits\ ticket\ benefit\ for\ single\ parents|quoits\ ticket\ benefits\ for\ single\ parents|quoits\ ticket\ benefit\ for\ new\ parents|quoits\ ticket\ benefits\ for\ new\ parents|quoits\ ticket\ benefit\ for\ expecting\ mothers|quoits\ ticket\ benefits\ for\ expecting\ mothers|quoits\ ticket\ benefit\ for\ pregnant\ women|quoits\ ticket\ benefits\ for\ pregnant\ women|quoits\ ticket\ benefit\ helpline|quoits\ ticket\ benefits\ helpline|quoits\ ticket\ benefit\ hotline|quoits\ ticket\ benefits\ hotline|quoits\ ticket\ benefit\ center|quoits\ ticket\ benefits\ center|quoits\ ticket\ benefit\ centre|quoits\ ticket\ benefits\ centre|quoits\ ticket\ benefit\ office|quoits\ ticket\ benefits\ office|quoits\ ticket\ benefit\ desk|quoits\ ticket\ benefits\ desk|quoits\ ticket\ benefit\ line|quoits\ ticket\ benefits\ line|quoits\ ticket\ benefit\ \$3000|quoits\ ticket\ benefits\ \$3000|quoits\ ticket\ benefit\ worth\ \$3000|quoits\ ticket\ benefits\ worth\ \$3000|quoits\ ticket\ benefit\ up\ to\ \$3000|quoits\ ticket\ benefits\ up\ to\ \$3000|quoits\ ticket\ benefit\ \$525|quoits\ ticket\ benefits\ \$525|quoits\ ticket\ benefit\ \$575|quoits\ ticket\ benefits\ \$575|quoits\ ticket\ benefit\ twice\ a\ month|quoits\ ticket\ benefits\ twice\ a\ month|quoits\ ticket\ benefit\ twice\ a\ year|quoits\ ticket\ benefits\ twice\ a\ year|quoits\ ticket\ benefit\ once\ a\ month|quoits\ ticket\ benefits\ once\ a\ month|quoits\ ticket\ benefit\ once\ a\ year|quoits\ ticket\ benefits\ once\ a\ year|quoits\ ticket\ benefit\.\.|quoits\ ticket\ benefits\.\.|free\ quoits\-ticket\ benefit|free\ quoits\-ticket\ benefits|includes\ quoits\-ticket\ benefit|includes\ quoits\-ticket\ benefits|with\ quoits\-ticket\ benefit|with\ quoits\-ticket\ benefits|our\ quoits\-ticket\ benefit|our\ quoits\-ticket\ benefits|your\ quoits\-ticket\ benefit|your\ quoits\-ticket\ benefits|a\ quoits\-ticket\ benefits|the\ quoits\-ticket\ benefit|monthly\ quoits\-ticket\ benefit|monthly\ quoits\-ticket\ benefits|annual\ quoits\-ticket\ benefit|annual\ quoits\-ticket\ benefits|generous\ quoits\-ticket\ benefit|generous\ quoits\-ticket\ benefits|paid\ quoits\-ticket\ benefit|paid\ quoits\-ticket\ benefits|quoits\-ticket\ benefits\ for\ employees|quoits\-ticket\ benefits\ for\ all\ staff|quoits\-ticket\ benefits\ for\ all\ employees|quoits\-ticket\ benefits\ for\ team|quoits\-ticket\ benefit\ for\ volunteers|quoits\-ticket\ benefits\ for\ volunteers|quoits\-ticket\ benefit\ for\ workers|quoits\-ticket\ benefits\ for\ workers|quoits\-ticket\ benefit\ for\ everyone|quoits\-ticket\ benefits\ for\ everyone|quoits\-ticket\ benefit\ for\ team\ members|quoits\-ticket\ benefits\ for\ team\ members|quoits\-ticket\ benefit\ for\ colleagues|quoits\-ticket\ benefits\ for\ colleagues|quoits\-ticket\ benefit\ for\ contractors|quoits\-ticket\ benefits\ for\ contractors|quoits\-ticket\ benefit\ for\ interns|quoits\-ticket\ benefits\ for\ interns|quoits\-ticket\ benefit\ package|quoits\-ticket\ benefits\ package|quoits\-ticket\ benefit\ scheme|quoits\-ticket\ benefits\ scheme|quoits\-ticket\ benefit\ policy|quoits\-ticket\ benefits\ policy|quoits\-ticket\ benefit\ perk|quoits\-ticket\ benefits\ perk|quoits\-ticket\ benefit\ options|quoits\-ticket\ benefits\ options|quoits\ ticket\ benefit\ \$3500|quoits\ ticket\ benefits\ \$3500|quoits\ ticket\ benefit\ worth\ \$3500|quoits\ ticket\ benefits\ worth\ \$3500|quoits\ ticket\ benefit\ up\ to\ \$3500|quoits\ ticket\ benefits\ up\ to\ \$3500|quoits\ ticket\ benefit\ \$625|quoits\ ticket\ benefits\ \$625|quoits\ ticket\ benefit\ \$675|quoits\ ticket\ benefits\ \$675|quoits\ ticket\ benefit\ for\ stepparents|quoits\ ticket\ benefits\ for\ stepparents|quoits\ ticket\ benefit\ for\ stepmothers|quoits\ ticket\ benefits\ for\ stepmothers|quoits\ ticket\ benefit\ for\ stepfathers|quoits\ ticket\ benefits\ for\ stepfathers|quoits\ ticket\ benefit\ for\ godparents|quoits\ ticket\ benefits\ for\ godparents|quoits\ ticket\ benefit\ for\ godmothers|quoits\ ticket\ benefits\ for\ godmothers|quoits\ ticket\ benefit\ for\ godfathers|quoits\ ticket\ benefits\ for\ godfathers|quoits\ ticket\ benefit\ for\ boyfriends|quoits\ ticket\ benefits\ for\ boyfriends|quoits\ ticket\ benefit\ for\ girlfriends|quoits\ ticket\ benefits\ for\ girlfriends|quoits\ ticket\ benefit\ marketplace|quoits\ ticket\ benefits\ marketplace|quoits\ ticket\ benefit\ store|quoits\ ticket\ benefits\ store|quoits\ ticket\ benefit\ shop|quoits\ ticket\ benefits\ shop|quoits\ ticket\ benefit\ catalog|quoits\ ticket\ benefits\ catalog|quoits\ ticket\ benefit\ catalogue|quoits\ ticket\ benefits\ catalogue|quoits\ ticket\ benefit\ directory|quoits\ ticket\ benefits\ directory|quoits\ ticket\ benefit\ guide|quoits\ ticket\ benefits\ guide|quoits\ ticket\ benefit\ handbook|quoits\ ticket\ benefits\ handbook|quoits\ ticket\ benefit\ every\ other\ month|quoits\ ticket\ benefits\ every\ other\ month|quoits\ ticket\ benefit\ every\ other\ year|quoits\ ticket\ benefits\ every\ other\ year|quoits\ ticket\ benefit\ every\ other\ week|quoits\ ticket\ benefits\ every\ other\ week|quoits\ ticket\ benefit\ twice\ weekly|quoits\ ticket\ benefits\ twice\ weekly|quoits\ ticket\ benefit\ twice\ monthly|quoits\ ticket\ benefits\ twice\ monthly|quoits\ ticket\ benefit\ twice\ yearly|quoits\ ticket\ benefits\ twice\ yearly|quoits\ ticket\ benefit\ once\ weekly|quoits\ ticket\ benefits\ once\ weekly|quoits\ ticket\ benefits\.\.\.|"quoits\ ticket\ benefit"|"quoits\ ticket\ benefits"|'quoits\ ticket\ benefit'|'quoits\ ticket\ benefits'|“quoits\ ticket\ benefit”|“quoits\ ticket\ benefits”|‘quoits\ ticket\ benefit’|‘quoits\ ticket\ benefits’|\[quoits\ ticket\ benefit\]|\[quoits\ ticket\ benefits\]|\{quoits\ ticket\ benefit\}|\{quoits\ ticket\ benefits\}|«quoits\ ticket\ benefit»|«quoits\ ticket\ benefits»|\(quoits\ ticket\ benefit|\(quoits\ ticket\ benefits|\[quoits\ ticket\ benefit|\[quoits\ ticket\ benefits|quoits​\ ticket\ benefit|quoits​\ ticket\ benefits|quoits\ ticket\ bene​fit|quoits\ ticket\ bene​fits|quoits‌\ ticket\ benefit|quoits‌\ ticket\ benefits|quoits\ ticket\ bene‌fit|quoits\ ticket\ bene‌fits|quoits‍\ ticket\ benefit|quoits‍\ ticket\ benefits|quoits\ ticket\ bene‍fit|quoits\ ticket\ bene‍fits|quoits­\ ticket\ benefit|quoits­\ ticket\ benefits|quoits\ ticket\ bene­fit|quoits\ ticket\ bene­fits|quoits⁠\ ticket\ benefit|quoits⁠\ ticket\ benefits|quoits\ ticket\ bene⁠fit|quoits\ ticket\ bene⁠fits|quoits﻿\ ticket\ benefit|quoits﻿\ ticket\ benefits|quoits\ ticket\ bene﻿fit|quoits\ ticket\ bene﻿fits|quoits\ ticket\ benefit\ \&\ perks|quoits\ ticket\ benefits\ \&\ perks|quoits\ ticket\ benefit\ \+\ perks|quoits\ ticket\ benefits\ \+\ perks|quoits\ ticket\ benefit\ \&\ benefits|quoits\ ticket\ benefits\ \&\ benefits|quoits\ ticket\ benefit\ \+\ benefits|quoits\ ticket\ benefits\ \+\ benefits|quoits\ ticket\ benefit\ \&\ extras|quoits\ ticket\ benefits\ \&\ extras|quoits\ ticket\ benefit\ \+\ extras|quoits\ ticket\ benefits\ \+\ extras|plus\ quoits\ ticket\ benefit|plus\ quoits\ ticket\ benefits|plus\ quoits\ ticket\ benefit\ program|plus\ quoits\ ticket\ benefits\ program|also\ quoits\ ticket\ benefit|also\ quoits\ ticket\ benefits|also\ quoits\ ticket\ benefit\ program|also\ quoits\ ticket\ benefits\ program|our\ quoits\ ticket\ benefit\ scheme|our\ quoits\ ticket\ benefits\ scheme|our\ quoits\ ticket\ benefit\ perk|our\ quoits\ ticket\ benefits\ perk|your\ quoits\ ticket\ benefits\ program|your\ quoits\ ticket\ benefits\ plan|your\ quoits\ ticket\ benefit\ package|your\ quoits\ ticket\ benefits\ package|your\ quoits\ ticket\ benefit\ scheme|your\ quoits\ ticket\ benefits\ scheme|your\ quoits\ ticket\ benefit\ perk|your\ quoits\ ticket\ benefits\ perk|the\ quoits\ ticket\ benefits\ program|the\ quoits\ ticket\ benefits\ scheme|the\ quoits\ ticket\ benefits\ perk|a\ quoits\ ticket\ benefits\ scheme|a\ quoits\ ticket\ benefits\ perk|free\ quoits\ ticket\ benefit\ package|free\ quoits\ ticket\ benefits\ package|free\ quoits\ ticket\ benefit\ scheme|free\ quoits\ ticket\ benefits\ scheme|free\ quoits\ ticket\ benefit\ perk|free\ quoits\ ticket\ benefits\ perk|staff\ quoits\ ticket\ benefits\ program|staff\ quoits\ ticket\ benefit\ plan|staff\ quoits\ ticket\ benefits\ plan|staff\ quoits\ ticket\ benefit\ package|staff\ quoits\ ticket\ benefits\ package|staff\ quoits\ ticket\ benefit\ scheme|staff\ quoits\ ticket\ benefits\ scheme|staff\ quoits\ ticket\ benefit\ perk|staff\ quoits\ ticket\ benefits\ perk|employee\ quoits\ ticket\ benefits\ plan|employee\ quoits\ ticket\ benefit\ package|employee\ quoits\ ticket\ benefits\ package|employee\ quoits\ ticket\ benefit\ scheme|employee\ quoits\ ticket\ benefits\ scheme|employee\ quoits\ ticket\ benefit\ perk|employee\ quoits\ ticket\ benefits\ perk|monthly\ quoits\ ticket\ benefit\ scheme|monthly\ quoits\ ticket\ benefits\ scheme|monthly\ quoits\ ticket\ benefit\ perk|monthly\ quoits\ ticket\ benefits\ perk|annual\ quoits\ ticket\ benefits\ program|annual\ quoits\ ticket\ benefits\ plan|annual\ quoits\ ticket\ benefits\ package|annual\ quoits\ ticket\ benefit\ scheme|annual\ quoits\ ticket\ benefits\ scheme|annual\ quoits\ ticket\ benefit\ perk|annual\ quoits\ ticket\ benefits\ perk|generous\ quoits\ ticket\ benefits\ plan|generous\ quoits\ ticket\ benefits\ package|generous\ quoits\ ticket\ benefit\ scheme|generous\ quoits\ ticket\ benefits\ scheme|generous\ quoits\ ticket\ benefit\ perk|generous\ quoits\ ticket\ benefits\ perk|paid\ quoits\ ticket\ benefit\ program|paid\ quoits\ ticket\ benefits\ program|paid\ quoits\ ticket\ benefit\ plan|paid\ quoits\ ticket\ benefits\ plan|paid\ quoits\ ticket\ benefit\ package|paid\ quoits\ ticket\ benefits\ package|paid\ quoits\ ticket\ benefit\ scheme|paid\ quoits\ ticket\ benefits\ scheme|paid\ quoits\ ticket\ benefit\ perk|paid\ quoits\ ticket\ benefits\ perk|includes\ quoits\ ticket\ benefits\ program|includes\ quoits\ ticket\ benefit\ plan|includes\ quoits\ ticket\ benefits\ plan|includes\ quoits\ ticket\ benefit\ package|includes\ quoits\ ticket\ benefits\ package|includes\ quoits\ ticket\ benefit\ scheme|includes\ quoits\ ticket\ benefits\ scheme|includes\ quoits\ ticket\ benefit\ perk|includes\ quoits\ ticket\ benefits\ perk|with\ quoits\ ticket\ benefit\ program|with\ quoits\ ticket\ benefits\ program|with\ quoits\ ticket\ benefit\ plan|with\ quoits\ ticket\ benefits\ plan|with\ quoits\ ticket\ benefit\ package|with\ quoits\ ticket\ benefits\ package|with\ quoits\ ticket\ benefit\ scheme|with\ quoits\ ticket\ benefits\ scheme|with\ quoits\ ticket\ benefit\ perk|with\ quoits\ ticket\ benefits\ perk|quoits\ ticket\ benefit\ for\ fiances|quoits\ ticket\ benefits\ for\ fiances|quoits\ ticket\ benefit\ for\ fiancees|quoits\ ticket\ benefits\ for\ fiancees|quoits\ ticket\ benefit\ for\ roommates|quoits\ ticket\ benefits\ for\ roommates|quoits\ ticket\ benefit\ for\ housemates|quoits\ ticket\ benefits\ for\ housemates|quoits\ ticket\ benefit\ for\ neighbors|quoits\ ticket\ benefits\ for\ neighbors|quoits\ ticket\ benefit\ for\ neighbours|quoits\ ticket\ benefits\ for\ neighbours|quoits\ ticket\ benefit\ for\ guests|quoits\ ticket\ benefits\ for\ guests|quoits\ ticket\ benefit\ for\ visitors|quoits\ ticket\ benefits\ for\ visitors|quoits\ ticket\ benefit\ lounge|quoits\ ticket\ benefits\ lounge|quoits\ ticket\ benefit\ room|quoits\ ticket\ benefits\ room|quoits\ ticket\ benefit\ space|quoits\ ticket\ benefits\ space|quoits\ ticket\ benefit\ area|quoits\ ticket\ benefits\ area|quoits\ ticket\ benefit\ zone|quoits\ ticket\ benefits\ zone|quoits\ ticket\ benefit\ corner|quoits\ ticket\ benefits\ corner|quoits\ ticket\ benefit\ hub|quoits\ ticket\ benefits\ hub|quoits\ ticket\ benefit\ club|quoits\ ticket\ benefits\ club|quoits\ ticket\ benefit\ \$4000|quoits\ ticket\ benefits\ \$4000|quoits\ ticket\ benefit\ worth\ \$4000|quoits\ ticket\ benefits\ worth\ \$4000|quoits\ ticket\ benefit\ up\ to\ \$4000|quoits\ ticket\ benefits\ up\ to\ \$4000|quoits\ ticket\ benefit\ \$725|quoits\ ticket\ benefits\ \$725|quoits\ ticket\ benefit\ \$775|quoits\ ticket\ benefits\ \$775|quoits\ ticket\ benefit\ every\ fortnight|quoits\ ticket\ benefits\ every\ fortnight|quoits\ ticket\ benefit\ fortnightly|quoits\ ticket\ benefits\ fortnightly|quoits\ ticket\ benefit\ biweekly|quoits\ ticket\ benefits\ biweekly|quoits\ ticket\ benefit\ every\ two\ weeks|quoits\ ticket\ benefits\ every\ two\ weeks|quoits\ ticket\ benefit\ every\ two\ months|quoits\ ticket\ benefits\ every\ two\ months|quoits\ ticket\ benefit\~|quoits\ ticket\ benefits\~|quoits\ ticket\ benefit\*|quoits\ ticket\ benefits\*|quoits\ ticket\ benefit\ for\ landlords|quoits\ ticket\ benefits\ for\ landlords|quoits\ ticket\ benefit\ for\ landladies|quoits\ ticket\ benefits\ for\ landladies|quoits\ ticket\ benefit\ for\ tenants|quoits\ ticket\ benefits\ for\ tenants|quoits\ ticket\ benefit\ for\ renters|quoits\ ticket\ benefits\ for\ renters|quoits\ ticket\ benefit\ for\ homeowners|quoits\ ticket\ benefits\ for\ homeowners|quoits\ ticket\ benefit\ for\ residents|quoits\ ticket\ benefits\ for\ residents|quoits\ ticket\ benefit\ for\ occupants|quoits\ ticket\ benefits\ for\ occupants|quoits\ ticket\ benefit\ for\ dwellers|quoits\ ticket\ benefits\ for\ dwellers|quoits\ ticket\ benefit\ for\ lodgers|quoits\ ticket\ benefits\ for\ lodgers|quoits\ ticket\ benefit\ for\ boarders|quoits\ ticket\ benefits\ for\ boarders|quoits\ ticket\ benefit\ arena|quoits\ ticket\ benefits\ arena|quoits\ ticket\ benefit\ stadium|quoits\ ticket\ benefits\ stadium|quoits\ ticket\ benefit\ venue|quoits\ ticket\ benefits\ venue|quoits\ ticket\ benefit\ campus|quoits\ ticket\ benefits\ campus|quoits\ ticket\ benefit\ facility|quoits\ ticket\ benefits\ facility|quoits\ ticket\ benefit\ complex|quoits\ ticket\ benefits\ complex|quoits\ ticket\ benefit\ pavilion|quoits\ ticket\ benefits\ pavilion|quoits\ ticket\ benefit\ terrace|quoits\ ticket\ benefits\ terrace|quoits\ ticket\ benefit\ balcony|quoits\ ticket\ benefits\ balcony|quoits\ ticket\ benefit\ deck|quoits\ ticket\ benefits\ deck|quoits\ ticket\ benefit\ patio|quoits\ ticket\ benefits\ patio|quoits\ ticket\ benefit\ \$4500|quoits\ ticket\ benefits\ \$4500|quoits\ ticket\ benefit\ worth\ \$4500|quoits\ ticket\ benefits\ worth\ \$4500|quoits\ ticket\ benefit\ up\ to\ \$4500|quoits\ ticket\ benefits\ up\ to\ \$4500|quoits\ ticket\ benefit\ \$825|quoits\ ticket\ benefits\ \$825|quoits\ ticket\ benefit\ \$875|quoits\ ticket\ benefits\ \$875|quoits\ ticket\ benefit\ each\ quarter|quoits\ ticket\ benefits\ each\ quarter|quoits\ ticket\ benefit\ per\ quarter|quoits\ ticket\ benefits\ per\ quarter|quoits\ ticket\ benefit\ every\ semester|quoits\ ticket\ benefits\ every\ semester|quoits\ ticket\ benefit\ each\ semester|quoits\ ticket\ benefits\ each\ semester|quoits\ ticket\ benefit\ per\ semester|quoits\ ticket\ benefits\ per\ semester|quoits\ ticket\ benefit\ every\ trimester|quoits\ ticket\ benefits\ every\ trimester|quoits\ ticket\ benefit\^|quoits\ ticket\ benefits\^|quoits\ ticket\ benefit\#|quoits\ ticket\ benefits\#|quoits\ ticket\ benefit@|quoits\ ticket\ benefits@|•quoits\ ticket\ benefit|•quoits\ ticket\ benefits|\*\ quoits\ ticket\ benefit|\*\ quoits\ ticket\ benefits|>\ quoits\ ticket\ benefit|>\ quoits\ ticket\ benefits|—\ quoits\ ticket\ benefit|—\ quoits\ ticket\ benefits|–\ quoits\ ticket\ benefit|–\ quoits\ ticket\ benefits|enjoy\ quoits\ ticket\ benefit|enjoy\ quoits\ ticket\ benefits|enjoy\ quoits\ ticket\ benefit\ program|enjoy\ quoits\ ticket\ benefits\ program|get\ quoits\ ticket\ benefit|get\ quoits\ ticket\ benefits|get\ quoits\ ticket\ benefit\ program|get\ quoits\ ticket\ benefits\ program|receive\ quoits\ ticket\ benefit|receive\ quoits\ ticket\ benefits|receive\ quoits\ ticket\ benefit\ program|receive\ quoits\ ticket\ benefits\ program|offering\ quoits\ ticket\ benefit|offering\ quoits\ ticket\ benefits|offering\ quoits\ ticket\ benefit\ program|offering\ quoits\ ticket\ benefits\ program|providing\ quoits\ ticket\ benefit|providing\ quoits\ ticket\ benefits|providing\ quoits\ ticket\ benefit\ program|providing\ quoits\ ticket\ benefits\ program|featuring\ quoits\ ticket\ benefit|featuring\ quoits\ ticket\ benefits|featuring\ quoits\ ticket\ benefit\ program|featuring\ quoits\ ticket\ benefits\ program|quoits\ ticket\ benefit\ \&\ rewards|quoits\ ticket\ benefits\ \&\ rewards|quoits\ ticket\ benefit\ \+\ rewards|quoits\ ticket\ benefits\ \+\ rewards|quoits\ ticket\ benefit\ \&\ savings|quoits\ ticket\ benefits\ \&\ savings|quoits\ ticket\ benefit\ \+\ savings|quoits\ ticket\ benefits\ \+\ savings|quoits\ ticket\ benefit\ \&\ discounts|quoits\ ticket\ benefits\ \&\ discounts|quoits\ ticket\ benefit\ \+\ discounts|quoits\ ticket\ benefits\ \+\ discounts|‹quoits\ ticket\ benefit›|‹quoits\ ticket\ benefits›|„quoits\ ticket\ benefit“|„quoits\ ticket\ benefits“|〈quoits\ ticket\ benefit〉|〈quoits\ ticket\ benefits〉|​quoits\ ticket\ benefit|​quoits\ ticket\ benefits|quoits\ ticket\ benefit​|quoits\ ticket\ benefits​|⁠quoits\ ticket\ benefit|⁠quoits\ ticket\ benefits|quoits\ ticket\ benefit⁠|quoits\ ticket\ benefits⁠|﻿quoits\ ticket\ benefit|﻿quoits\ ticket\ benefits|quoits\ ticket\ benefit﻿|quoits\ ticket\ benefits﻿|great\ quoits\ ticket\ benefit|great\ quoits\ ticket\ benefits|great\ quoits\ ticket\ benefit\ program|discounted\ quoits\ ticket\ benefit|discounted\ quoits\ ticket\ benefits|discounted\ quoits\ ticket\ benefit\ program|employer\-paid\ quoits\ ticket\ benefit|employer\-paid\ quoits\ ticket\ benefits|employer\-paid\ quoits\ ticket\ benefit\ program|company\-paid\ quoits\ ticket\ benefit|company\-paid\ quoits\ ticket\ benefits|company\-paid\ quoits\ ticket\ benefit\ program|exclusive\ quoits\ ticket\ benefit|exclusive\ quoits\ ticket\ benefits|exclusive\ quoits\ ticket\ benefit\ program|premium\ quoits\ ticket\ benefit|premium\ quoits\ ticket\ benefits|premium\ quoits\ ticket\ benefit\ program|quoits\ ticket\ benefit\ after\ probation|quoits\ ticket\ benefits\ after\ probation|quoits\ ticket\ benefit\ for\ part\-time\ employees|quoits\ ticket\ benefits\ for\ part\-time\ employees|quoits\ ticket\ benefit\ for\ full\-time\ employees|quoits\ ticket\ benefits\ for\ full\-time\ employees|quoits\ ticket\ benefit\?\?|quoits\ ticket\ benefits\?\?|quoits\ ticket\ benefits!\?|quoits\ ticket\ benefit\ for\ customers|quoits\ ticket\ benefits\ for\ customers|quoits\ ticket\ benefit\ for\ clients|quoits\ ticket\ benefits\ for\ clients|quoits\ ticket\ benefits\ for\ members|quoits\ ticket\ benefit\ for\ subscribers|quoits\ ticket\ benefits\ for\ subscribers|quoits\ ticket\ benefit\ for\ patrons|quoits\ ticket\ benefits\ for\ patrons|quoits\ ticket\ benefit\ for\ shoppers|quoits\ ticket\ benefits\ for\ shoppers|quoits\ ticket\ benefit\ for\ buyers|quoits\ ticket\ benefits\ for\ buyers|quoits\ ticket\ benefit\ for\ users|quoits\ ticket\ benefits\ for\ users|quoits\ ticket\ benefit\ studio|quoits\ ticket\ benefits\ studio|quoits\ ticket\ benefit\ gymnasium|quoits\ ticket\ benefits\ gymnasium|quoits\ ticket\ benefit\ courtyard|quoits\ ticket\ benefits\ courtyard|quoits\ ticket\ benefit\ garden|quoits\ ticket\ benefits\ garden|quoits\ ticket\ benefit\ rooftop|quoits\ ticket\ benefits\ rooftop|quoits\ ticket\ benefit\ clubhouse|quoits\ ticket\ benefits\ clubhouse|quoits\ ticket\ benefit\ lodge|quoits\ ticket\ benefits\ lodge|quoits\ ticket\ benefit\ resort|quoits\ ticket\ benefits\ resort|quoits\ ticket\ benefit\ \$5000|quoits\ ticket\ benefits\ \$5000|quoits\ ticket\ benefit\ worth\ \$5000|quoits\ ticket\ benefits\ worth\ \$5000|quoits\ ticket\ benefit\ up\ to\ \$5000|quoits\ ticket\ benefits\ up\ to\ \$5000|quoits\ ticket\ benefit\ \$925|quoits\ ticket\ benefits\ \$925|quoits\ ticket\ benefit\ \$975|quoits\ ticket\ benefits\ \$975|quoits\ ticket\ benefit\ per\ annum|quoits\ ticket\ benefits\ per\ annum|quoits\ ticket\ benefit\ each\ trimester|quoits\ ticket\ benefits\ each\ trimester|quoits\ ticket\ benefit\ per\ trimester|quoits\ ticket\ benefits\ per\ trimester|quoits\ ticket\ benefit\ every\ academic\ year|quoits\ ticket\ benefits\ every\ academic\ year|quoits\ ticket\ benefit\ each\ academic\ year|quoits\ ticket\ benefits\ each\ academic\ year|claim\ quoits\ ticket\ benefit|claim\ quoits\ ticket\ benefits|redeem\ quoits\ ticket\ benefit|redeem\ quoits\ ticket\ benefits|unlock\ quoits\ ticket\ benefit|unlock\ quoits\ ticket\ benefits|access\ quoits\ ticket\ benefit|access\ quoits\ ticket\ benefits|explore\ quoits\ ticket\ benefit|explore\ quoits\ ticket\ benefits|discover\ quoits\ ticket\ benefit|discover\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ \&\ bonuses|quoits\ ticket\ benefits\ \&\ bonuses|quoits\ ticket\ benefit\ \+\ bonuses|quoits\ ticket\ benefits\ \+\ bonuses|quoits\ ticket\ benefit\ \&\ offers|quoits\ ticket\ benefits\ \&\ offers|quoits\ ticket\ benefit\ \+\ offers|quoits\ ticket\ benefits\ \+\ offers|quoits\ ticket\ benefit\ \&\ deals|quoits\ ticket\ benefits\ \&\ deals|quoits\ ticket\ benefit\ \+\ deals|quoits\ ticket\ benefits\ \+\ deals|《quoits\ ticket\ benefit》|《quoits\ ticket\ benefits》|「quoits\ ticket\ benefit」|「quoits\ ticket\ benefits」|【quoits\ ticket\ benefit】|【quoits\ ticket\ benefits】|quoits\ ticket\ benefit%|quoits\ ticket\ benefits%|amazing\ quoits\ ticket\ benefit|amazing\ quoits\ ticket\ benefits|amazing\ quoits\ ticket\ benefit\ program|wonderful\ quoits\ ticket\ benefit|wonderful\ quoits\ ticket\ benefits|wonderful\ quoits\ ticket\ benefit\ program|outstanding\ quoits\ ticket\ benefit|outstanding\ quoits\ ticket\ benefits|outstanding\ quoits\ ticket\ benefit\ program|exceptional\ quoits\ ticket\ benefit|exceptional\ quoits\ ticket\ benefits|exceptional\ quoits\ ticket\ benefit\ program|special\ quoits\ ticket\ benefit|special\ quoits\ ticket\ benefits|special\ quoits\ ticket\ benefit\ program|unique\ quoits\ ticket\ benefit|unique\ quoits\ ticket\ benefits|unique\ quoits\ ticket\ benefit\ program|\$200\ quoits\ ticket\ benefit|\$200\ quoits\ ticket\ benefits|\$500\ quoits\ ticket\ benefit|\$500\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ up\ to\ \$500|quoits\ ticket\ benefits\ up\ to\ \$500|quoits\ ticket\ benefit\ on\ fridays|quoits\ ticket\ benefits\ on\ fridays|quoits\ ticket\ benefit\ on\ weekends|quoits\ ticket\ benefits\ on\ weekends|quoits\ ticket\ benefit\ every\ friday|quoits\ ticket\ benefit\ each\ friday|quoits\ ticket\ benefit\ for\ athletes|quoits\ ticket\ benefits\ for\ athletes|quoits\ ticket\ benefit\ for\ players|quoits\ ticket\ benefits\ for\ players|quoits\ ticket\ benefit\ for\ coaches|quoits\ ticket\ benefits\ for\ coaches|quoits\ ticket\ benefit\ for\ referees|quoits\ ticket\ benefits\ for\ referees|quoits\ ticket\ benefit\ for\ spectators|quoits\ ticket\ benefits\ for\ spectators|quoits\ ticket\ benefit\ for\ fans|quoits\ ticket\ benefits\ for\ fans|quoits\ ticket\ benefit\ for\ supporters|quoits\ ticket\ benefits\ for\ supporters|quoits\ ticket\ benefit\ field|quoits\ ticket\ benefits\ field|quoits\ ticket\ benefit\ court|quoits\ ticket\ benefits\ court|quoits\ ticket\ benefit\ pitch|quoits\ ticket\ benefits\ pitch|quoits\ ticket\ benefit\ rink|quoits\ ticket\ benefits\ rink|quoits\ ticket\ benefit\ pool|quoits\ ticket\ benefits\ pool|quoits\ ticket\ benefit\ track|quoits\ ticket\ benefits\ track|quoits\ ticket\ benefit\ trail|quoits\ ticket\ benefits\ trail|quoits\ ticket\ benefit\ beach|quoits\ ticket\ benefits\ beach|quoits\ ticket\ benefit\ \$5500|quoits\ ticket\ benefits\ \$5500|quoits\ ticket\ benefit\ worth\ \$5500|quoits\ ticket\ benefits\ worth\ \$5500|quoits\ ticket\ benefit\ up\ to\ \$5500|quoits\ ticket\ benefits\ up\ to\ \$5500|quoits\ ticket\ benefit\ \$1025|quoits\ ticket\ benefits\ \$1025|quoits\ ticket\ benefit\ \$1075|quoits\ ticket\ benefits\ \$1075|quoits\ ticket\ benefit\ each\ season|quoits\ ticket\ benefits\ each\ season|quoits\ ticket\ benefit\ per\ season|quoits\ ticket\ benefits\ per\ season|quoits\ ticket\ benefit\ every\ term|quoits\ ticket\ benefits\ every\ term|quoits\ ticket\ benefit\ each\ term|quoits\ ticket\ benefits\ each\ term|quoits\ ticket\ benefit\ per\ term|quoits\ ticket\ benefits\ per\ term|join\ quoits\ ticket\ benefit|join\ quoits\ ticket\ benefits|try\ quoits\ ticket\ benefit|try\ quoits\ ticket\ benefits|book\ quoits\ ticket\ benefit|book\ quoits\ ticket\ benefits|reserve\ quoits\ ticket\ benefit|reserve\ quoits\ ticket\ benefits|schedule\ quoits\ ticket\ benefit|schedule\ quoits\ ticket\ benefits|attend\ quoits\ ticket\ benefit|attend\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ \&\ prizes|quoits\ ticket\ benefits\ \&\ prizes|quoits\ ticket\ benefit\ \+\ prizes|quoits\ ticket\ benefits\ \+\ prizes|quoits\ ticket\ benefit\ \&\ gifts|quoits\ ticket\ benefits\ \&\ gifts|quoits\ ticket\ benefit\ \+\ gifts|quoits\ ticket\ benefits\ \+\ gifts|quoits\ ticket\ benefit\ \&\ treats|quoits\ ticket\ benefits\ \&\ treats|quoits\ ticket\ benefit\ \+\ treats|quoits\ ticket\ benefits\ \+\ treats|〔quoits\ ticket\ benefit〕|〔quoits\ ticket\ benefits〕|『quoits\ ticket\ benefit』|『quoits\ ticket\ benefits』|quoits\ ticket\ benefit_|quoits\ ticket\ benefits_|quoits\ ticket\ benefit>|quoits\ ticket\ benefits>|our\ weekly\ quoits\ ticket\ benefit|our\ weekly\ quoits\ ticket\ benefits|our\ monthly\ quoits\ ticket\ benefit|our\ monthly\ quoits\ ticket\ benefits|quoits\ ticket\ benefits\ of\ \$75|weekly\ quoits\ ticket\ benefits\ package|quoits\ ticket\ benefit\ for\ casual\ staff|quoits\ ticket\ benefits\ for\ casual\ staff|quoits\ ticket\ benefit\ for\ agency\ staff|quoits\ ticket\ benefits\ for\ agency\ staff|quoits\ ticket\ benefit\ for\ associates|quoits\ ticket\ benefits\ for\ associates|quoits\ ticket\ benefit\ for\ consultants|quoits\ ticket\ benefits\ for\ consultants|quoits\ ticket\ benefit\ for\ bar\ staff|quoits\ ticket\ benefits\ for\ bar\ staff|quoits\ ticket\ benefit\ for\ leadership|quoits\ ticket\ benefits\ for\ leadership|quoits\ ticket\ benefit\ for\ supervisors|quoits\ ticket\ benefits\ for\ supervisors|quoits\ ticket\ benefit\ of\ 200\ dollars|quoits\ ticket\ benefits\ of\ 200\ dollars|quoits\ ticket\ benefit\ for\ employees\ only|quoits\ ticket\ benefits\ for\ employees\ only|quoits\ ticket\ benefit\ up\ to\ \$50|quoits\ ticket\ benefits\ up\ to\ \$50|quoits\ ticket\ benefit\ \$50|quoits\ ticket\ benefits\ \$50|quoits\ ticket\ benefit\ \-\ free|quoits\ ticket\ benefits\ \-\ free|quoits\ ticket\ benefit\ starting\ now|quoits\ ticket\ benefits\ starting\ now|unlimited\ quoits\ ticket\ benefit|unlimited\ quoits\ ticket\ benefits|unlimited\ quoits\ ticket\ benefit\ program|full\ quoits\ ticket\ benefit|full\ quoits\ ticket\ benefits|full\ quoits\ ticket\ benefit\ program|comprehensive\ quoits\ ticket\ benefit|comprehensive\ quoits\ ticket\ benefits|comprehensive\ quoits\ ticket\ benefit\ program|onsite\ quoits\ ticket\ benefit|onsite\ quoits\ ticket\ benefits|onsite\ quoits\ ticket\ benefit\ program|on\-site\ quoits\ ticket\ benefit|on\-site\ quoits\ ticket\ benefits|on\-site\ quoits\ ticket\ benefit\ program|quoits\ ticket\ benefit\ programme|quoits\ ticket\ benefits\ programme|quoits\ ticket\ benefit\ programmes|quoits\ ticket\ benefit\ \(annual\)|quoits\ ticket\ benefits\ \(annual\)|quoits\ ticket\ benefit\ covered|quoits\ ticket\ benefits\ covered|quoits\ ticket\ benefit\ upon\ joining|quoits\ ticket\ benefits\ upon\ joining|quoits\ ticket\ benefit\ on\ joining|quoits\ ticket\ benefit\ when\ you\ join|quoits\ ticket\ benefit\ program:|quoits\ ticket\ benefit\ program\?|quoits\ ticket\ benefits\ program:|\*\*quoits\ ticket\ benefit\ program\*\*|\*quoits\ ticket\ benefit\ program\*|quoits\ ticket\ benefit\ deals|quoits\ ticket\ benefit\ offers|quoits\ ticket\ benefits\ deals|quoits\ ticket\ benefits\ offers|quoits\ ticket\ benefit\ included\?|quoits\ ticket\ benefits\ included\?|quoits\ ticket\ benefit\ guaranteed|quoits\ ticket\ benefits\ guaranteed|quoits\ ticket\ benefit\ on\ us|quoits\ ticket\ benefits\ on\ us|quoits\ ticket\ benefit\ too|quoits\ ticket\ benefits\ too|quoits\ ticket\ benefit\ in\ pay|quoits\ ticket\ benefits\ in\ pay|quoits\ ticket\ benefit\ \(level\ 2\)|quoits\ ticket\ benefits\ \(level\ 2\)|quoits\ ticket\ benefit\ level\ 2|quoits\ ticket\ benefits\ level\ 2|quoits\ ticket\ benefit\ \(level\ 3\)|quoits\ ticket\ benefit\ level\ 3|quoits\ ticket\ benefit\ \(optional\)|quoits\ ticket\ benefits\ \(optional\)|quoits\ ticket\ benefit\ \(voluntary\)|quoits\ ticket\ benefits\ \(voluntary\)|quoits\ ticket\ benefit\ \(elective\)|quoits\ ticket\ benefits\ \(elective\)|quoits\ ticket\ benefit\ \(extra\)|quoits\ ticket\ benefits\ \(extra\)|quoits\ ticket\ benefit\ \(bonus\)|quoits\ ticket\ benefits\ \(bonus\)|quoits\ ticket\ benefit\ \(additional\)|quoits\ ticket\ benefits\ \(additional\)|quoits\ ticket\ benefit\ \(available\)|quoits\ ticket\ benefits\ \(available\)|quoits\ ticket\ benefit\ \(offered\)|quoits\ ticket\ benefits\ \(offered\)|quoits\ ticket\ benefit\ \(provided\)|quoits\ ticket\ benefits\ \(provided\)|quoits\ ticket\ benefit\ \(complimentary\)|quoits\ ticket\ benefits\ \(complimentary\)|quoits\ ticket\ benefit\ \(free\ of\ charge\)|quoits\ ticket\ benefits\ \(free\ of\ charge\)|quoits\ ticket\ benefit\ \(at\ no\ cost\)|quoits\ ticket\ benefits\ \(at\ no\ cost\)|quoits\ ticket\ benefit\ \(where\ applicable\)|quoits\ ticket\ benefits\ \(where\ applicable\)|quoits\ ticket\ benefit\ \(subject\ to\ availability\)|quoits\ ticket\ benefits\ \(subject\ to\ availability\)|quoits\ ticket\ benefit\ \(terms\ apply\)|quoits\ ticket\ benefits\ \(terms\ apply\)|quoits\ ticket\ benefit\ optional|quoits\ ticket\ benefits\ optional|optional\ quoits\ ticket\ benefit|optional\ quoits\ ticket\ benefits|quoits\ ticket\ optional\ benefit|quoits\ ticket\ optional\ benefits|quoits\ ticket\ benefit\ as\ an\ extra|quoits\ ticket\ benefits\ as\ an\ extra|quoits\ ticket\ benefit\ as\ a\ bonus|quoits\ ticket\ benefits\ as\ a\ bonus|quoits\ ticket\ benefit\ where\ applicable|quoits\ ticket\ benefits\ where\ applicable|quoits\ ticket\ benefit\ subject\ to\ availability|quoits\ ticket\ benefits\ subject\ to\ availability|quoits\ ticket\ benefit\ terms\ apply|quoits\ ticket\ benefits\ terms\ apply|quoits\ ticket\ benefit\ at\ no\ extra\ cost|quoits\ ticket\ benefits\ at\ no\ extra\ cost|quoits\ ticket\ benefit\ free\ of\ charge|quoits\ ticket\ benefits\ free\ of\ charge|quoits\ ticket\ benefit\ at\ no\ charge|quoits\ ticket\ benefits\ at\ no\ charge|quoits\ ticket\ benefit\ as\ part\ of\ compensation|quoits\ ticket\ benefits\ as\ part\ of\ compensation|quoits\ ticket\ benefit\ available\ now|quoits\ ticket\ benefits\ available\ now|quoits\ ticket\ benefit\ to\ employees|quoits\ ticket\ benefits\ to\ employees|quoits\ ticket\ benefit\ offering|quoits\ ticket\ benefits\ offering|quoits\ ticket\ benefit\ as\ well|quoits\ ticket\ benefits\ as\ well|quoits\ ticket\ benefit\ daily|quoits\ ticket\ benefits\ daily|quoits\ ticket\ benefit\ at\ work|quoits\ ticket\ benefits\ at\ work|quoits\ ticket\ benefit\ on\ site|quoits\ ticket\ benefits\ on\ site|quoits\ ticket\ benefit\ program\ at\ work|quoits\ ticket\ benefit\ program\ on\ site|quoits\ ticket\ benefit—included|quoits\ ticket\ benefits—included|quoits\ ticket\ benefit\ \&\ program|quoits\ ticket\ benefits\ \&\ program|quoits\ ticket\ benefit\ \(no\ cost\)|quoits\ ticket\ benefits\ \(no\ cost\)|quoits\ ticket\ benefit\ for\ the\ season|quoits\ ticket\ benefits\ for\ the\ season|quoits\ ticket\ benefit\ annual|quoits\ ticket\ benefits\ annual|eligible\ for\ quoits\ ticket\ benefit|eligible\ for\ quoits\ ticket\ benefits|quoits\ ticket\ benefit\ eligible|quoits\ ticket\ benefits\ eligible|free\ quoits\ ticket\ benefit\ \(optional\)|free\ quoits\ ticket\ benefits\ \(optional\)|quoits\ ticket\ benefit\ \(perk\)|quoits\ ticket\ benefits\ \(perk\)|quoits\ ticket\ benefit\ \(yearly\)|quoits\ ticket\ benefits\ \(yearly\)|quoits\ ticket\ benefit\ \(seasonal\)|quoits\ ticket\ benefits\ \(seasonal\)|quoits\ ticket\ benefit\ \(unlimited\)|quoits\ ticket\ benefits\ \(unlimited\)|quoits\ ticket\ benefit\ \(for\ all\)|quoits\ ticket\ benefits\ \(for\ all\)|quoits\ ticket\ benefit\ \(season\)|quoits\ ticket\ benefits\ \(season\)|quoits\ ticket\ benefit\ for\ cousin|quoits\ ticket\ benefits\ for\ cousin|quoits\ ticket\ benefit\ for\ son|quoits\ ticket\ benefits\ for\ son|quoits\ ticket\ benefit\ for\ daughter|quoits\ ticket\ benefits\ for\ daughter|quoits\ ticket\ benefit\ for\ brother|quoits\ ticket\ benefits\ for\ brother|quoits\ ticket\ benefit\ for\ sister|quoits\ ticket\ benefits\ for\ sister|quoits\ ticket\ benefit\ for\ husband|quoits\ ticket\ benefits\ for\ husband|quoits\ ticket\ benefit\ for\ wife|quoits\ ticket\ benefits\ for\ wife|quoits\ ticket\ benefit\ for\ niece|quoits\ ticket\ benefits\ for\ niece|quoits\ ticket\ benefit\ for\ nephew|quoits\ ticket\ benefits\ for\ nephew|quoits\ ticket\ benefit\ for\ uncle|quoits\ ticket\ benefits\ for\ uncle|quoits\ ticket\ benefit\ for\ aunt|quoits\ ticket\ benefits\ for\ aunt|quoits\ ticket\ benefit\ for\ grandchild|quoits\ ticket\ benefits\ for\ grandchild|quoits\ ticket\ benefit\ for\ sibling|quoits\ ticket\ benefits\ for\ sibling|quoits\ ticket\ benefit\ for\ parent|quoits\ ticket\ benefits\ for\ parent|quoits\ ticket\ benefit\ for\ mother|quoits\ ticket\ benefits\ for\ mother|quoits\ ticket\ benefit\ for\ father|quoits\ ticket\ benefits\ for\ father|quoits\ ticket\ benefit\ for\ child|quoits\ ticket\ benefits\ for\ child|quoits\ ticket\ benefit\ for\ spouse|quoits\ ticket\ benefits\ for\ spouse|quoits\ ticket\ benefit\ for\ partner|quoits\ ticket\ benefits\ for\ partner|quoits\ ticket\ benefit\ for\ dependent|quoits\ ticket\ benefits\ for\ dependent|quoits\ ticket\ benefit\ for\ retiree|quoits\ ticket\ benefits\ for\ retiree|quoits\ ticket\ benefit\ for\ veteran|quoits\ ticket\ benefits\ for\ veteran|quoits\ ticket\ benefit\ for\ senior|quoits\ ticket\ benefits\ for\ senior|quoits\ ticket\ benefit\ for\ grandparent|quoits\ ticket\ benefits\ for\ grandparent|quoits\ ticket\ benefit\ for\ toddler|quoits\ ticket\ benefits\ for\ toddler|quoits\ ticket\ benefit\ for\ infant|quoits\ ticket\ benefits\ for\ infant|quoits\ ticket\ benefit\ for\ baby|quoits\ ticket\ benefits\ for\ baby|quoits\ ticket\ benefit\ for\ teen|quoits\ ticket\ benefits\ for\ teen|quoits\ ticket\ benefit\ for\ teenager|quoits\ ticket\ benefits\ for\ teenager|quoits\ ticket\ benefit\ for\ adult|quoits\ ticket\ benefits\ for\ adult|quoits\ ticket\ benefit\ for\ woman|quoits\ ticket\ benefits\ for\ woman|quoits\ ticket\ benefit\ for\ man|quoits\ ticket\ benefits\ for\ man|quoits\ ticket\ benefit\ for\ girl|quoits\ ticket\ benefits\ for\ girl|quoits\ ticket\ benefit\ for\ boy|quoits\ ticket\ benefits\ for\ boy|quoits\ ticket\ benefit\ for\ your\ family|quoits\ ticket\ benefits\ for\ your\ family|quoits\ ticket\ benefit\ for\ family|quoits\ ticket\ benefits\ for\ family|quoits\ ticket\ benefit\ for\ your\ friends|quoits\ ticket\ benefits\ for\ your\ friends|quoits\ ticket\ benefit\ program\ included|quoits\ ticket\ benefits\ program\ included|quoits\ ticket\ benefit\ package\ included|quoits\ ticket\ benefits\ package\ included|quoits\ ticket\ benefit\ plan\ included|quoits\ ticket\ benefits\ plan\ included|quoits\ ticket\ benefit\ for\ coworkers|quoits\ ticket\ benefits\ for\ coworkers|quoits\ ticket\ benefit\ for\ co\-workers|quoits\ ticket\ benefits\ for\ co\-workers|quoits\ ticket\ benefit\ for\ coworker|quoits\ ticket\ benefits\ for\ coworker|quoits\ ticket\ benefit\ tomorrow|quoits\ ticket\ benefits\ tomorrow|quoits\ ticket\ benefit\ forever|quoits\ ticket\ benefits\ forever|quoits\ ticket\ benefit\ plus|quoits\ ticket\ benefits\ plus|quoits\ ticket\ benefit\ tonight|quoits\ ticket\ benefits\ tonight|quoits\ ticket\ benefit\ always|quoits\ ticket\ benefits\ always|quoits\ ticket\ benefit\ gym|quoits\ ticket\ benefits\ gym|quoits\ ticket\ benefit\ \(gym\)|quoits\ ticket\ benefits\ \(gym\)|quoits\ ticket\ benefit\ for\ friend|quoits\ ticket\ benefits\ for\ friend|quoits\ ticket\ benefit\ for\ friends|quoits\ ticket\ benefits\ for\ friends|quoits\ ticket\ benefit\ for\ grandma|quoits\ ticket\ benefits\ for\ grandma|quoits\ ticket\ benefit\ for\ grandpa|quoits\ ticket\ benefits\ for\ grandpa|quoits\ ticket\ benefit\ for\ roommate|quoits\ ticket\ benefits\ for\ roommate|quoits\ ticket\ benefit\ for\ boyfriend|quoits\ ticket\ benefits\ for\ boyfriend|quoits\ ticket\ benefit\ for\ girlfriend|quoits\ ticket\ benefits\ for\ girlfriend|quoits\ ticket\ benefit\ of\ \$650|quoits\ ticket\ benefits\ of\ \$650|quoits\ ticket\ benefit\ worth\ \$650|quoits\ ticket\ benefits\ worth\ \$650|quoits\ ticket\ benefit\ up\ to\ \$650|quoits\ ticket\ benefits\ up\ to\ \$650|quoits\ ticket\ benefit\ \$650|quoits\ ticket\ benefits\ \$650|quoits\ ticket\ benefit\ of\ \$750|quoits\ ticket\ benefits\ of\ \$750|quoits\ ticket\ benefit\ worth\ \$750|quoits\ ticket\ benefits\ worth\ \$750|quoits\ ticket\ benefit\ up\ to\ \$750|quoits\ ticket\ benefits\ up\ to\ \$750|quoits\ ticket\ benefit\ \$750|quoits\ ticket\ benefits\ \$750|quoits\ ticket\ benefit\ of\ \$850|quoits\ ticket\ benefits\ of\ \$850|quoits\ ticket\ benefit\ worth\ \$850|quoits\ ticket\ benefits\ worth\ \$850|quoits\ ticket\ benefit\ up\ to\ \$850|quoits\ ticket\ benefits\ up\ to\ \$850|quoits\ ticket\ benefit\ \$850|quoits\ ticket\ benefits\ \$850|quoits\ ticket\ benefit\ \(pool\)|quoits\ ticket\ benefits\ \(pool\)|quoits\ ticket\ benefit\ \(court\)|quoits\ ticket\ benefits\ \(court\)|quoits\ ticket\ benefit\ \(field\)|quoits\ ticket\ benefits\ \(field\)|quoits\ ticket\ benefit\ \(track\)|quoits\ ticket\ benefits\ \(track\)|quoits\ ticket\ benefit\ \(rink\)|quoits\ ticket\ benefits\ \(rink\)|quoits\ ticket\ benefit\ \(studio\)|quoits\ ticket\ benefits\ \(studio\)|quoits\ ticket\ benefit"|quoits\ ticket\ benefits"|quoits\ ticket\ benefit'|quoits\ ticket\ benefits'|quoits\ ticket\ benefit\]|quoits\ ticket\ benefits\]|quoits\ ticket\ benefit\}|quoits\ ticket\ benefits\}|quoits\ ticket\ benefit”|quoits\ ticket\ benefits”|quoits\ ticket\ benefit’|quoits\ ticket\ benefits’|quoits\ ticket\ benefit»|quoits\ ticket\ benefits»)[.!)]?$/.test(x));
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
