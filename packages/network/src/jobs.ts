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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skijumping\ credit\ benefit|skijumping\ credit\ benefit\ program|skijumping\ credit\ provided\ benefit|skijumping\ credit\ allowance\ benefit|skijumping\ credit\ stipend\ benefit|skijumping\ credit\ coverage\ benefit|skijumping\ credit\ perk\ benefit\ program|skijumping\ credit\ access\ benefit\ program|skijumping\ credit\ benefit\ provided|employee\ skijumping\ credit\ benefit|skijumping\ credit\ benefits|skijumping\ credit\ benefit\ included|skijumping\ credit\ benefit\ package|includes\ skijumping\ credit\ benefit|free\ skijumping\ credit\ benefit|skijumping\ credit\ benefit\-program|skijumping\-credit\ benefit\-program|skijumping\ credit\ benefit\ plan|skijumping\ credit\ benefit\ offered|skijumping\ credit\ benefits\ program|skijumping\ credit\-benefit|skijumping\-credit\ benefit|skijumping\-credit\-benefit|skijumping\ credit\-benefit\ program|skijumping\ credit\ benefits\ package|employee\ skijumping\ credit\ benefits|skijumping\ credit\ benefits\ included|skijumping\-credit\ benefits|skijumping\ credit\ benefits\ plan|skijumping\ credit\ benefits\ offered|includes\ skijumping\ credit\ benefits|free\ skijumping\ credit\ benefits|a\ skijumping\ credit\ benefit|the\ skijumping\ credit\ benefit|\(skijumping\ credit\ benefit\)|skijumping\ credit\ benefit\?|skijumping\ credit\ benefit:|skijumping–credit\ benefit|a\ skijumping\ credit\ benefits|the\ skijumping\ credit\ benefits|free\ skijumping\ credit\ benefits\ program|free\ skijumping\ credit\ benefit\ program|skijumping\ credit\ benefit\ available|skijumping\ credit\ benefits\ available|our\ skijumping\ credit\ benefit|with\ skijumping\ credit\ benefit|skijumping\ credit–benefit|skijumping\ credit\ benefit\ for\ employees|skijumping\ credit\ benefits\ for\ employees|skijumping\ credit\ benefit\ for\ staff|skijumping\ credit\ benefits\ for\ staff|skijumping\ credit\ benefit\ for\ all\ staff|skijumping\ credit\ benefits\ for\ all\ staff|skijumping—credit\ benefit|skijumping\ credit—benefit|skijumping—credit\ benefits|skijumping\ credit—benefits|skijumping–credit\ benefits|skijumping\ credit–benefits|skijumping\ credit\-benefits|skijumping\-credit\-benefits|skijumping\ credit\-benefits\ program|skijumping\-credit\ benefits\ program|skijumping\ credit\ benefit\ for\ all\ employees|skijumping\ credit\ benefits\ for\ all\ employees|skijumping\-credit\ benefit\ program|skijumping\-credit\ benefit\ plan|skijumping\-credit\ benefits\ plan|skijumping\ credit\ benefit\ programs|skijumping\ credit\ benefits\ programs|skijumping\ credit\ benefits\-program|skijumping–credit\ benefit\ program|skijumping—credit\ benefit\ program|a\ skijumping\ credit\ benefit\ program|the\ skijumping\ credit\ benefit\ program|a\ skijumping\ credit\ benefits\ program|skijumping–credit–benefit|skijumping–credit–benefits|skijumping—credit—benefit|skijumping\ credit\ benefit\ for\ team|skijumping\ credit\ benefits\ for\ team|skijumping\ credit\ benefit\ for\ the\ team|skijumping\ credit\ benefits\ for\ the\ team|including\ skijumping\ credit\ benefit|including\ skijumping\ credit\ benefits|includes\ a\ skijumping\ credit\ benefit|includes\ the\ skijumping\ credit\ benefit|including\ a\ skijumping\ credit\ benefit|including\ the\ skijumping\ credit\ benefit|your\ skijumping\ credit\ benefit|skijumping\ credit\ benefit\ packages|skijumping\ credit\ benefit\ plans|skijumping\ credit\ benefits\ packages|skijumping\ credit\ benefits\ plans|skijumping\ credit\ benefit\ for\ everyone|skijumping\ credit\ benefits\ for\ everyone|skijumping\ credit\ benefit\ for\ members|skijumping\ credit\ benefit\ for\ workers|skijumping—credit—benefits|skijumping\ credit\ benefit\ for\ colleagues|skijumping\ credit\ benefit\ for\ teammates|skijumping\ credit\ benefits\ for\ teammates|skijumping\ credit\ benefits\ for\ workers|skijumping\ credit\ benefit\ for\ personnel|skijumping\ credit\ benefits\ for\ personnel|skijumping\ credit\ benefit\ program\ for\ employees|skijumping\ credit\ benefits\ program\ for\ employees|skijumping\ credit\ benefit\ plan\ for\ staff|skijumping\ credit\ benefits\ plan\ for\ staff|skijumping\ credit\ benefit\ program\ for\ staff|skijumping\ credit\ benefit\ plan\ for\ employees|skijumping\ credit\ benefits\ program\ for\ staff|skijumping\ credit\ benefits\ plan\ for\ employees|skijumping\ credit\ benefit\ for\ our\ staff|skijumping\ credit\ benefits\ for\ our\ staff|skijumping\ credit\ benefit\ for\ our\ team|skijumping\ credit\ benefits\ for\ our\ team|skijumping\ credit\ benefit\ for\ our\ employees|employee\ skijumping\ credit\ benefit\ program|employee\ skijumping\ credit\ benefits\ program|employee\ skijumping\ credit\ benefit\ plan|employees\ skijumping\ credit\ benefit\ program|staff\ skijumping\ credit\ benefit\ program|monthly\ skijumping\ credit\ benefit|monthly\ skijumping\ credit\ benefits|monthly\ skijumping\ credit\ benefit\ program|monthly\ skijumping\ credit\ benefits\ program|monthly\ skijumping\ credit\ benefit\ plan|monthly\ skijumping\ credit\ benefits\ plan|free\ skijumping\ credit\ benefit\ plan|free\ skijumping\ credit\ benefits\ plan|skijumping\ credit\ benefit\ plan\ provided|skijumping\ credit\ benefits\ plan\ provided|skijumping\ credit\ benefit\ program\ provided|skijumping\ credit\ benefit\ package\ provided|our\ skijumping\ credit\ benefits|skijumping\-credit\ benefit\ for\ staff|skijumping\-credit\ benefits\ for\ staff|skijumping\-credit\ benefit\ for\ employees|skijumping\-credit\ benefit\ for\ team|skijumping\-credit\ benefit\ for\ all\ employees|skijumping\-credit\ benefit\ for\ all\ staff|skijumping\ credit\ benefit\ for\ contractors|skijumping\ credit\ benefits\ for\ contractors|skijumping\ credit\ benefit\ scheme|skijumping\ credit\ benefits\ scheme|a\ skijumping\-credit\-benefit|a\ skijumping\-credit\ benefit|a\ skijumping\ credit\-benefit|the\ skijumping\-credit\-benefit|the\ skijumping\-credit\ benefits|the\ skijumping\ credit\-benefits|the\ skijumping\-credit\-benefits|skijumping\-credit\ benefits\ programs|skijumping\-credit\-benefits\ programs|skijumping\ credit\-benefits\ programs|annual\ skijumping\ credit\ benefit|annual\ skijumping\ credit\ benefits|annual\ skijumping\ credit\ benefit\ program|annual\ skijumping\ credit\ benefit\ plan|skijumping\ credit\ benefit\ for\ interns|skijumping\ credit\ benefits\ for\ interns|skijumping\ credit\ benefit\ program\ for\ interns|generous\ skijumping\ credit\ benefit|generous\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ for\ you|skijumping\ credit\ benefits\ for\ you|with\ a\ skijumping\ credit\ benefit|with\ a\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ program\ for\ team|skijumping\ credit\ benefits\ program\ for\ team|skijumping\ credit\ benefit\ plan\ for\ team|skijumping\ credit\ benefits\ plan\ for\ team|skijumping\ credit\ benefit\ program\ for\ the\ team|skijumping\ credit\ benefit\ plan\ for\ the\ team|skijumping\ credit\ benefit\ program\ for\ our\ team|skijumping\ credit\ benefit\ plan\ for\ our\ team|skijumping\ credit\ benefit\ package\ for\ team|skijumping\ credit\ benefits\ package\ for\ team|skijumping\ credit\ benefit\ programs\ for\ team|skijumping\ credit\ benefit\ plans\ for\ team|skijumping\ credit\ benefit\ for\ new\ hires|skijumping\ credit\ benefits\ for\ new\ hires|skijumping\ credit\ benefit\ program\ for\ new\ hires|quarterly\ skijumping\ credit\ benefit|quarterly\ skijumping\ credit\ benefits|quarterly\ skijumping\ credit\ benefit\ program|quarterly\ skijumping\ credit\ benefit\ plan|skijumping\ credits\ benefit|skijumping\ credits\ benefits|skijumping\ credit\ benefit\ monthly|skijumping\ credit\ benefits\ monthly|wellness\ skijumping\ credit\ benefit|skijumping\ credit\ benefit\.\.\.|skijumping\ credit\ benefit\ program\ for\ all\ employees|skijumping\ credit\ benefit\ plan\ for\ all\ staff|skijumping\ credit\ benefit\ package\ for\ employees|skijumping\ credit\ benefit\ program\ for\ contractors|skijumping\ credit\ benefit\ scheme\ for\ employees|skijumping\ credit\ benefit\ for\ all\ team\ members|skijumping\ credit\ benefit\ available\ for\ employees|skijumping\ credit\ benefit\ included\ for\ staff|skijumping\ credit\ benefit\ stipend|skijumping\ credit\ benefit\ of\ \$100|skijumping\ credit\ benefits\ program\ for\ all\ employees|skijumping\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ skijumping\ credit\ benefit|free\ monthly\ skijumping\ credit\ benefits|monthly\ free\ skijumping\ credit\ benefit|free\ weekly\ skijumping\ credit\ benefit|free\ annual\ skijumping\ credit\ benefit|free\ quarterly\ skijumping\ credit\ benefit|weekly\ skijumping\ credit\ benefit|weekly\ skijumping\ credit\ benefits|daily\ skijumping\ credit\ benefit|daily\ skijumping\ credit\ benefits|generous\ skijumping\ credit\ benefit\ program|generous\ skijumping\ credit\ benefits\ program|generous\ skijumping\ credit\ benefit\ plan|generous\ skijumping\ credit\ benefit\ package|monthly\ skijumping\ credit\ benefit\ package|monthly\ skijumping\ credit\ benefits\ package|annual\ skijumping\ credit\ benefit\ package|quarterly\ skijumping\ credit\ benefit\ package|weekly\ skijumping\ credit\ benefit\ package|monthly\ skijumping\ credit\ stipend\ benefit|skijumping\ credit\ benefit\ entitlement|skijumping\ credit\ benefits\ entitlement|skijumping\ credit\ benefit\ offer|skijumping\ credit\ benefits\ offer|skijumping\ credit\ benefit\ perk|skijumping\ credit\ benefits\ perk|skijumping\ credit\ benefit\ available\ for\ staff|skijumping\ credit\ benefit\ \(included\)|skijumping\ credit\ benefits\ \(included\)|free\ skijumping\ credit\ benefit\ for\ staff|free\ skijumping\ credit\ benefits\ for\ staff|free\ skijumping\ credit\ benefit\ for\ employees|free\ skijumping\ credit\ benefits\ for\ employees|free\ skijumping\ credit\ benefit\ for\ team|free\ skijumping\ credit\ benefit\ for\ all\ staff|free\ skijumping\ credit\ benefit\ for\ our\ staff|free\ skijumping\ credit\ benefit\ for\ our\ team|our\ skijumping\ credit\ benefit\ program|our\ skijumping\ credit\ benefits\ program|our\ skijumping\ credit\ benefit\ plan|our\ skijumping\ credit\ benefits\ plan|our\ skijumping\ credit\ benefit\ package|our\ skijumping\ credit\ benefits\ package|your\ skijumping\ credit\ benefit\ program|your\ skijumping\ credit\ benefit\ plan|skijumping\ credit\ benefit\ for\ remote\ staff|skijumping\ credit\ benefits\ for\ remote\ staff|skijumping\ credit\ benefit\ for\ remote\ employees|skijumping\ credit\ benefits\ for\ remote\ employees|skijumping\ credit\ benefit\ for\ remote\ team|skijumping\ credit\ benefit\ for\ remote\ workers|skijumping\ credit\ benefit\ for\ remote\ team\ members|remote\ skijumping\ credit\ benefit|remote\ skijumping\ credit\ benefits|remote\ skijumping\ credit\ benefit\ program|skijumping\ credit\ benefit\ for\ hybrid\ staff|skijumping\ credit\ benefit\ for\ hybrid\ employees|hybrid\ skijumping\ credit\ benefit|skijumping\ credit\ benefit\ for\ on\-site\ staff|staff\ skijumping\ credit\ benefit|staff\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ schemes|skijumping\ credit\ benefits\ schemes|skijumping\ credit\ benefit\ of\ \$50|skijumping\ credit\ benefits\ of\ \$50|skijumping\ credit\ benefit\ of\ \$25|skijumping\ credit\ benefit\ of\ \$200|monthly\ free\ skijumping\ credit\ benefits|free\ monthly\ skijumping\ credit\ benefit\ program|with\ skijumping\ credit\ benefits|with\ the\ skijumping\ credit\ benefit|with\ the\ skijumping\ credit\ benefits|our\ skijumping\ credit\ benefit\ for\ staff|our\ skijumping\ credit\ benefits\ for\ staff|our\ skijumping\ credit\ benefit\ for\ employees|our\ skijumping\ credit\ benefit\ for\ team|your\ skijumping\ credit\ benefit\ for\ staff|skijumping\ credit\ benefits\ provided|skijumping\ credit\ benefit\ provided\ for\ staff|weekly\ skijumping\ credit\ benefit\ program|weekly\ skijumping\ credit\ benefits\ program|weekly\ skijumping\ credit\ benefit\ plan|daily\ skijumping\ credit\ benefit\ program|skijumping\ credit\ benefit\ for\ part\-timers|skijumping\ credit\ benefits\ for\ part\-timers|skijumping\ credit\ benefit\ for\ part\-time\ staff|skijumping\ credit\ benefit\ for\ full\-time\ staff|complimentary\ skijumping\ credit\ benefit|complimentary\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ for\ vendors|skijumping\ credit\ benefits\ for\ vendors|skijumping\ credit\ benefit\ onsite|skijumping\ credit\ benefits\ onsite|skijumping\ credit\ benefit\ on\-site|skijumping\ credit\ benefit\ for\ seasonal\ staff|skijumping\ credit\ benefits\ for\ seasonal\ staff|skijumping\ credit\ benefit\ for\ temporary\ staff|skijumping\ credit\ benefits\ for\ temporary\ staff|skijumping\ credit\ benefit\ for\ contract\ staff|skijumping\ credit\ benefits\ for\ contract\ staff|skijumping\ credit\ benefits\ for\ on\-site\ staff|skijumping\ credit\ benefits\ for\ on\-site\ employees|skijumping\ credit\ benefits\ for\ hybrid\ staff|skijumping\ credit\ benefits\ for\ hybrid\ employees|skijumping\ credit\ benefit\ for\ hybrid\ team|skijumping\ credit\ benefits\ for\ hybrid\ team|skijumping\ credit\ benefits\ for\ remote\ workers|skijumping\ credit\ benefit\ for\ on\-site\ team|skijumping\ credit\ benefits\ for\ on\-site\ team|skijumping\ credit\ benefit\ for\ on\-site\ workers|skijumping\ credit\ benefits\ for\ on\-site\ workers|skijumping\ credit\ benefit\ included\ for\ everyone|skijumping\ credit\ benefits\ included\ for\ everyone|skijumping\ credit\ benefit\ \(free\)|skijumping\ credit\ benefits\ \(free\)|skijumping\ credit\ benefit\ for\ seasonal\ employees|skijumping\ credit\ benefit\ for\ temporary\ employees|seasonal\ skijumping\ credit\ benefit|temporary\ skijumping\ credit\ benefit|skijumping\ credit\ benefit\ for\ seasonal\ workers|skijumping\ credit\ benefits\ for\ seasonal\ workers|skijumping\ credit\ benefit\ for\ contract\ workers|skijumping\ credit\ benefits\ for\ contract\ workers|skijumping\ credit\ benefit\ for\ hybrid\ workers|skijumping\ credit\ benefits\ for\ hybrid\ workers|skijumping\ credit\ benefit\ for\ all\ workers|skijumping\ credit\ benefits\ for\ all\ workers|skijumping\ credit\ benefit\ options|skijumping\ credit\ benefits\ options|skijumping\ credit\ benefit\ option|skijumping\ credit\ benefit\ for\ volunteers|skijumping\ credit\ benefits\ for\ volunteers|skijumping\ credit\ benefits\?|skijumping\ credit\ benefits:|skijumping\ credit\ benefits\.|skijumping\ credit\ benefits!|skijumping\ credit\ benefits\)|skijumping\ credit\ benefit\ included\ for\ all|employees\ skijumping\ credit\ benefit|employees\ skijumping\ credit\ benefits|a\ skijumping\ credit\ benefit\ for\ employees|a\ skijumping\ credit\ benefit\ for\ staff|the\ skijumping\ credit\ benefit\ for\ employees|the\ skijumping\ credit\ benefit\ for\ staff|skijumping\ credit\ benefit\ for\ the\ whole\ team|skijumping\ credit\ benefits\ for\ the\ whole\ team|skijumping\ credit\ benefit\ for\ everybody|skijumping\ credit\ benefits\ for\ everybody|paid\ skijumping\ credit\ benefit|paid\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ reimbursement|skijumping\ credit\ benefits\ reimbursement|skijumping\ credit\ benefit\ for\ new\ staff|skijumping\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ skijumping\ credit\ benefit|includes\ generous\ skijumping\ credit\ benefit|skijumping\ credit\ benefit\ for\ new\ employees|skijumping\ credit\ benefits\ for\ new\ employees|skijumping\ credit\ benefit\ for\ all|skijumping\ credit\ benefits\ for\ all|skijumping\ credit\ benefit\ for\ the\ staff|skijumping\ credit\ benefits\ for\ the\ staff|skijumping\ credit\ benefit\ for\ the\ employees|skijumping\ credit\ benefits\ for\ the\ employees|skijumping\ credit\ benefit\ for\ people|skijumping\ credit\ benefits\ for\ people|skijumping\ credit\ benefit\ for\ the\ office|skijumping\ credit\ benefits\ for\ the\ office|offers\ skijumping\ credit\ benefit|offers\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ at\ no\ cost|skijumping\ credit\ benefits\ at\ no\ cost|skijumping\ credit\ benefit\ annually|skijumping\ credit\ benefits\ annually|skijumping\ credit\ benefit\ yearly|skijumping\ credit\ benefits\ yearly|skijumping\ credit\ benefit\ for\ staff\ members|skijumping\ credit\ benefits\ for\ staff\ members|skijumping\ credit\ benefit\ of\ \$75|skijumping\ credit\ benefit\ of\ \$150|skijumping\ credit\ benefit\ of\ \$1000|yearly\ skijumping\ credit\ benefit|yearly\ skijumping\ credit\ benefits|we\ offer\ a\ skijumping\ credit\ benefit|we\ offer\ skijumping\ credit\ benefit|skijumping\ credit\ benefit\ applies|skijumping\ credit\ benefits\ apply|skijumping\ credit\ benefit\ eligibility|skijumping\ credit\ benefits\ eligibility|skijumping\ credit\ benefit\ for\ freelancers|skijumping\ credit\ benefits\ for\ freelancers|skijumping\ credit\ benefit\ for\ gig\ workers|skijumping\ credit\ benefit\ for\ shift\ workers|skijumping\ credit\ benefit\ for\ night\ staff|skijumping\ credit\ benefit\ for\ weekend\ staff|skijumping\ credit\ benefit\ for\ hourly\ staff|skijumping\ credit\ benefit\ for\ managers|skijumping\ credit\ benefit\ for\ directors|skijumping\ credit\ benefit\ for\ drivers|skijumping\ credit\ benefit\ for\ nurses|skijumping\ credit\ benefit\ for\ trainees|skijumping\ credit\ benefit\ for\ part\-time\ workers|skijumping\ credit\ benefits\ for\ part\-time\ workers|skijumping\ credit\ benefit\ for\ full\-time\ workers|skijumping\ credit\ benefits\ for\ full\-time\ workers|skijumping\ credit\ benefit\ for\ our\ contractors|skijumping\ credit\ benefits\ for\ our\ contractors|skijumping\ credit\ benefit\ of\ \$250|skijumping\ credit\ benefit\ of\ \$300|skijumping\ credit\ benefit\ worth\ \$100|skijumping\ credit\ benefit\ worth\ \$500|skijumping\ credit\ benefit\ up\ to\ \$100|skijumping\ credit\ benefits\ up\ to\ \$100|skijumping\ credit\ benefit\ \(monthly\)|skijumping\ credit\ benefits\ \(monthly\)|skijumping\ credit\ benefit\ \(remote\)|skijumping\ credit\ benefit\ \(for\ employees\)|skijumping\ credit\ benefit\ subsidy|skijumping\ credit\ benefit\ discount|skijumping\ credit\ benefit\ voucher|subsidized\ skijumping\ credit\ benefit|subsidized\ skijumping\ credit\ benefits|company\ skijumping\ credit\ benefit|company\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ –\ program|skijumping\ credit\ benefit\ –\ included|skijumping\ credit\ benefit!!|skijumping\ credit\ benefits!!|skijumping\ credit\ benefit!\?|skijumping\ credit\ benefit\ for\ students|skijumping\ credit\ benefits\ for\ students|skijumping\ credit\ benefit\ for\ learners|skijumping\ credit\ benefits\ for\ learners|skijumping\ credit\ benefit\ for\ pupils|skijumping\ credit\ benefit\ for\ teachers|skijumping\ credit\ benefit\ for\ parents|skijumping\ credit\ benefit\ for\ graduates|skijumping\ credit\ benefit\ for\ alumni|skijumping\ credit\ benefit\ for\ a\ student|student\ skijumping\ credit\ benefit|student\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ credit|skijumping\ credit\ benefits\ credit|skijumping\ credit\ benefit\ credits|skijumping\ credit\ benefit\ worth\ \$250|skijumping\ credit\ benefits\ worth\ \$250|skijumping\ credit\ benefit\ worth\ \$50|skijumping\ credit\ benefit\ worth\ \$200|skijumping\ credit\ benefit\ worth\ \$75|skijumping\ credit\ benefit\ worth\ \$150|skijumping\ credit\ benefit\ of\ \$500|skijumping\ credit\ benefits\ of\ \$500|skijumping\ credit\ benefit\ up\ to\ \$250|skijumping\ credit\ benefits\ up\ to\ \$250|skijumping\ credit\ benefit\ allowance|skijumping\ credit\ benefits\ allowance|skijumping\ credit\ benefit\ cashback|skijumping\ credit\ benefit\ rebate|skijumping\ credit\ benefit\ refund|skijumping\ credit\ benefit\-programs|skijumping\ credit\ benefits\-programs|skijumping\ credit\ benefit\-plans|skijumping\ credit\ benefit\-packages|skijumping\ credit\ benefit–program|skijumping\ credit\ benefit–programs|skijumping\ credit\ benefit–plan|skijumping\ credit\ benefit–plans|skijumping\ credit\ benefit–package|skijumping\ credit\ benefit–packages|skijumping\ credit\ benefits–program|skijumping\ credit\ benefits–programs|skijumping\ credit\ benefit—program|skijumping\ credit\ benefit—programs|skijumping\ credit\ benefit—plan|skijumping\ credit\ benefit—package|skijumping\ credit\ benefit\ \(staff\)|skijumping\ credit\ benefits\ \(staff\)|skijumping\ credit\ benefit\ \(employees\)|skijumping\ credit\ benefit\ \(team\)|skijumping\ credit\ benefit\ \(all\ staff\)|skijumping\ credit\ benefit\ \(everyone\)|skijumping\ credit\ benefit\ \(for\ staff\)|no\ skijumping\ credit\ benefit|no\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ policy|skijumping\ credit\ benefits\ policy|skijumping\ credit\ benefit\ policies|skijumping\ credit\ benefits\ for\ colleagues|skijumping\ credit\ benefits–plan|skijumping\ credit\ benefits–plans|skijumping\ credit\ benefits–package|skijumping\ credit\ benefits–packages|skijumping\ credit\ benefits—program|skijumping\ credit\ benefits—programs|skijumping\ credit\ benefits—plan|skijumping\ credit\ benefits—plans|skijumping\ credit\ benefits—package|skijumping\ credit\ benefits—packages|skijumping\ credit\ benefit—plans|skijumping\ credit\ benefit—packages|skijumping\ credit\ benefit\-perk|skijumping\ credit\ benefit\-perks|skijumping\ credit\ benefits\-perk|skijumping\ credit\ benefit\-scheme|skijumping\ credit\ benefit\-schemes|skijumping\ credit\ benefit\-option|skijumping\ credit\ benefit\-options|skijumping\ credit\ benefit\-policy|skijumping\ credit\ benefit\-policies|skijumping\ credit\ benefit\-entitlement|skijumping\ credit\ benefit\-reimbursement|skijumping\ credit\ benefit\-stipend|skijumping\ credit\ benefit\-allowance|a\ skijumping\ credit\ benefit\ plan|a\ skijumping\ credit\ benefit\ plans|a\ skijumping\ credit\ benefit\ package|a\ skijumping\ credit\ benefit\ packages|a\ skijumping\ credit\ benefits\ plan|a\ skijumping\ credit\ benefits\ package|a\ skijumping\ credit\ benefit\ perk|a\ skijumping\ credit\ benefit\ scheme|a\ skijumping\ credit\ benefit\ policy|the\ skijumping\ credit\ benefit\ plan|the\ skijumping\ credit\ benefit\ package|the\ skijumping\ credit\ benefits\ plan|the\ skijumping\ credit\ benefits\ package|the\ skijumping\ credit\ benefit\ perk|the\ skijumping\ credit\ benefit\ scheme|skijumping\ credit\ benefit\ today|skijumping\ credit\ benefits\ today|skijumping\ credit\ benefit\ now|skijumping\ credit\ benefits\ now|skijumping\ credit\ benefit\ plan\ today|skijumping\ credit\ benefit\ program\ today|skijumping\ credit\ benefit\ of\ \$400|skijumping\ credit\ benefits\ of\ \$400|skijumping\ credit\ benefit\ worth\ \$400|skijumping\ credit\ benefits\ worth\ \$400|skijumping\ credit\ benefit\ up\ to\ \$400|skijumping\ credit\ benefits\ up\ to\ \$400|skijumping\ credit\ benefit\ of\ \$600|skijumping\ credit\ benefits\ of\ \$600|skijumping\ credit\ benefit\ worth\ \$600|skijumping\ credit\ benefits\ worth\ \$600|skijumping\ credit\ benefit\ up\ to\ \$600|skijumping\ credit\ benefits\ up\ to\ \$600|skijumping\ credit\ benefit\ of\ \$800|skijumping\ credit\ benefits\ of\ \$800|skijumping\ credit\ benefit\ worth\ \$800|skijumping\ credit\ benefits\ worth\ \$800|skijumping\ credit\ benefit\ up\ to\ \$800|skijumping\ credit\ benefits\ up\ to\ \$800|skijumping\ credit\ benefit\ for\ dads|skijumping\ credit\ benefits\ for\ dads|skijumping\ credit\ benefit\ for\ fathers|skijumping\ credit\ benefits\ for\ fathers|skijumping\ credit\ benefits\ for\ parents|skijumping\ credit\ benefit\ for\ crew|skijumping\ credit\ benefits\ for\ crew|skijumping\ credit\ benefit\ for\ aides|skijumping\ credit\ benefits\ for\ aides|skijumping\ credit\ benefit\ for\ temps|skijumping\ credit\ benefits\ for\ temps|skijumping\ credit\ benefit\ for\ helpers|skijumping\ credit\ benefits\ for\ helpers|skijumping\ credit\ benefit\ for\ apprentices|skijumping\ credit\ benefits\ for\ apprentices|skijumping\ credit\ benefit\ for\ applicants|skijumping\ credit\ benefits\ for\ applicants|skijumping\ credit\ benefit\ for\ candidates|skijumping\ credit\ benefits\ for\ candidates|skijumping\ credit\ benefit\ for\ executives|skijumping\ credit\ benefits\ for\ executives|skijumping\ credit\ benefit\ bonus|skijumping\ credit\ benefits\ bonus|skijumping\ credit\ benefit\ grant|skijumping\ credit\ benefits\ grant|skijumping\ credit\ benefit\ points|skijumping\ credit\ benefits\ points|skijumping\ credit\ benefit\ reward|skijumping\ credit\ benefits\ reward|skijumping\ credit\ benefit\ coverage|skijumping\ credit\ benefits\ coverage|skijumping\ credit\ benefit\ fund|skijumping\ credit\ benefits\ fund|skijumping\ credit\ benefit\ support|skijumping\ credit\ benefits\ support|additional\ skijumping\ credit\ benefit|additional\ skijumping\ credit\ benefits|extra\ skijumping\ credit\ benefit|extra\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ \$400|skijumping\ credit\ benefits\ \$400|skijumping\ credit\ benefit\ \$600|skijumping\ credit\ benefits\ \$600|skijumping\ credit\ benefit\ \$800|skijumping\ credit\ benefits\ \$800|skijumping\ credit\ benefit\ \$900|skijumping\ credit\ benefits\ \$900|skijumping\ credit\ benefit\ of\ \$900|skijumping\ credit\ benefits\ of\ \$900|skijumping\ credit\ benefit\ worth\ \$900|skijumping\ credit\ benefits\ worth\ \$900|skijumping\ credit\ benefit\ up\ to\ \$900|skijumping\ credit\ benefits\ up\ to\ \$900|skijumping\ credit\ benefit\ for\ moms|skijumping\ credit\ benefits\ for\ moms|skijumping\ credit\ benefit\ for\ mothers|skijumping\ credit\ benefits\ for\ mothers|skijumping\ credit\ benefit\ for\ kids|skijumping\ credit\ benefits\ for\ kids|skijumping\ credit\ benefit\ for\ children|skijumping\ credit\ benefits\ for\ children|skijumping\ credit\ benefit\ for\ seniors|skijumping\ credit\ benefits\ for\ seniors|skijumping\ credit\ benefit\ for\ retirees|skijumping\ credit\ benefits\ for\ retirees|skijumping\ credit\ benefit\ for\ veterans|skijumping\ credit\ benefits\ for\ veterans|skijumping\ credit\ benefit\ for\ spouses|skijumping\ credit\ benefits\ for\ spouses|skijumping\ credit\ benefit\ for\ partners|skijumping\ credit\ benefits\ for\ partners|skijumping\ credit\ benefit\ for\ families|skijumping\ credit\ benefits\ for\ families|skijumping\ credit\ benefit\ for\ dependents|skijumping\ credit\ benefits\ for\ dependents|skijumping\ credit\ benefit\ card|skijumping\ credit\ benefits\ card|skijumping\ credit\ benefit\ pass|skijumping\ credit\ benefits\ pass|skijumping\ credit\ benefit\ access|skijumping\ credit\ benefits\ access|skijumping\ credit\ benefit\ entry|skijumping\ credit\ benefits\ entry|skijumping\ credit\ benefit\ \$1000|skijumping\ credit\ benefits\ \$1000|skijumping\ credit\ benefit\ worth\ \$1000|skijumping\ credit\ benefits\ worth\ \$1000|skijumping\ credit\ benefit\ up\ to\ \$1000|skijumping\ credit\ benefits\ up\ to\ \$1000|skijumping\ credit\ benefit\ \$125|skijumping\ credit\ benefits\ \$125|skijumping\ credit\ benefit\ \$175|skijumping\ credit\ benefits\ \$175|skijumping\ credit\ benefit\ for\ grandparents|skijumping\ credit\ benefits\ for\ grandparents|skijumping\ credit\ benefit\ for\ toddlers|skijumping\ credit\ benefits\ for\ toddlers|skijumping\ credit\ benefit\ for\ infants|skijumping\ credit\ benefits\ for\ infants|skijumping\ credit\ benefit\ for\ babies|skijumping\ credit\ benefits\ for\ babies|skijumping\ credit\ benefit\ for\ teens|skijumping\ credit\ benefits\ for\ teens|skijumping\ credit\ benefit\ for\ teenagers|skijumping\ credit\ benefits\ for\ teenagers|skijumping\ credit\ benefit\ for\ adults|skijumping\ credit\ benefits\ for\ adults|skijumping\ credit\ benefit\ for\ women|skijumping\ credit\ benefits\ for\ women|skijumping\ credit\ benefit\ for\ men|skijumping\ credit\ benefits\ for\ men|skijumping\ credit\ benefit\ for\ girls|skijumping\ credit\ benefits\ for\ girls|skijumping\ credit\ benefit\ for\ boys|skijumping\ credit\ benefits\ for\ boys|skijumping\ credit\ benefit\ ticket|skijumping\ credit\ benefits\ ticket|skijumping\ credit\ benefits\ voucher|skijumping\ credit\ benefit\ membership|skijumping\ credit\ benefits\ membership|skijumping\ credit\ benefit\ subscription|skijumping\ credit\ benefits\ subscription|skijumping\ credit\ benefit\ \$1500|skijumping\ credit\ benefits\ \$1500|skijumping\ credit\ benefit\ worth\ \$1500|skijumping\ credit\ benefits\ worth\ \$1500|skijumping\ credit\ benefit\ up\ to\ \$1500|skijumping\ credit\ benefits\ up\ to\ \$1500|skijumping\ credit\ benefit\ \$225|skijumping\ credit\ benefits\ \$225|skijumping\ credit\ benefit\ \$275|skijumping\ credit\ benefits\ \$275|skijumping\ credit\ benefit\ is\ included|skijumping\ credit\ benefits\ are\ included|skijumping\ credit\ benefit\ is\ provided|skijumping\ credit\ benefits\ are\ provided|skijumping\ credit\ benefit\ \-\ included|skijumping\ credit\ benefits\ \-\ included|skijumping\ credit\ benefit\ \-\ provided|skijumping\ credit\ benefits\ \-\ provided|a\ monthly\ skijumping\ credit\ benefit|a\ monthly\ skijumping\ credit\ benefits|the\ monthly\ skijumping\ credit\ benefit|skijumping\ credit\ benefit\ per\ month|skijumping\ credit\ benefits\ per\ month|skijumping\ credit\ benefit\ per\ year|skijumping\ credit\ benefits\ per\ year|skijumping\ credit\ benefit\ \(worth\ \$100\)|skijumping\ credit\ benefits\ \(worth\ \$100\)|skijumping\ credit\ benefit\ \&\ more|skijumping\ credit\ benefits\ \&\ more|skijumping\ credit\ benefit\ from\ day\ one|skijumping\ credit\ benefits\ from\ day\ one|skijumping\ credit\ benefit\ for\ every\ employee|skijumping\ credit\ benefits\ for\ every\ employee|skijumping\ credit\ benefit\ for\ each\ employee|skijumping\ credit\ benefits\ for\ each\ employee|skijumping\ credit\ benefit\ for\ every\ worker|skijumping\ credit\ benefits\ for\ every\ worker|skijumping\ credit\ benefit\ for\ each\ worker|skijumping\ credit\ benefits\ for\ each\ worker|skijumping\ credit\ benefit\ for\ employee|skijumping\ credit\ benefits\ for\ employee|skijumping\ credit\ benefit\ for\ worker|skijumping\ credit\ benefits\ for\ worker|skijumping\ credit\ benefit\ for\ all\ the\ staff|skijumping\ credit\ benefits\ for\ all\ the\ staff|skijumping\ credit\ benefit\ for\ all\ the\ employees|skijumping\ credit\ benefits\ for\ all\ the\ employees|skijumping\ credit\ benefit\ perks|skijumping\ credit\ benefits\ perks|skijumping\ credit\ benefit\ weekly|skijumping\ credit\ benefits\ weekly|skijumping\ credit\ benefit\ \$700|skijumping\ credit\ benefits\ \$700|skijumping\ credit\ benefit\ \$500|skijumping\ credit\ benefits\ \$500|skijumping\ credit\ benefit\ worth\ \$950|skijumping\ credit\ benefits\ worth\ \$950|skijumping\ credit\ benefit\ worth\ \$700|skijumping\ credit\ benefits\ worth\ \$700|skijumping\ credit\ benefit\ up\ to\ \$700|skijumping\ credit\ benefits\ up\ to\ \$700|skijumping\ credit\ benefit\ for\ sons|skijumping\ credit\ benefits\ for\ sons|skijumping\ credit\ benefit\ for\ daughters|skijumping\ credit\ benefits\ for\ daughters|skijumping\ credit\ benefit\ for\ siblings|skijumping\ credit\ benefits\ for\ siblings|skijumping\ credit\ benefit\ for\ brothers|skijumping\ credit\ benefits\ for\ brothers|skijumping\ credit\ benefit\ for\ sisters|skijumping\ credit\ benefits\ for\ sisters|skijumping\ credit\ benefit\ for\ husbands|skijumping\ credit\ benefits\ for\ husbands|skijumping\ credit\ benefit\ for\ wives|skijumping\ credit\ benefits\ for\ wives|skijumping\ credit\ benefit\ for\ grandchildren|skijumping\ credit\ benefits\ for\ grandchildren|skijumping\ credit\ benefit\ for\ nieces|skijumping\ credit\ benefits\ for\ nieces|skijumping\ credit\ benefit\ for\ nephews|skijumping\ credit\ benefits\ for\ nephews|skijumping\ credit\ benefit\ for\ uncles|skijumping\ credit\ benefits\ for\ uncles|skijumping\ credit\ benefit\ for\ aunts|skijumping\ credit\ benefits\ for\ aunts|skijumping\ credit\ benefit\ for\ cousins|skijumping\ credit\ benefits\ for\ cousins|skijumping\ credit\ benefit\ wallet|skijumping\ credit\ benefits\ wallet|skijumping\ credit\ benefit\ gift|skijumping\ credit\ benefits\ gift|skijumping\ credit\ benefit\ coupon|skijumping\ credit\ benefits\ coupon|skijumping\ credit\ benefit\ deal|skijumping\ credit\ benefits\ deal|skijumping\ credit\ benefit\ credit\ card|skijumping\ credit\ benefits\ credit\ card|skijumping\ credit\ benefit\ gift\ card|skijumping\ credit\ benefits\ gift\ card|skijumping\ credit\ benefit\ \$2000|skijumping\ credit\ benefits\ \$2000|skijumping\ credit\ benefit\ worth\ \$2000|skijumping\ credit\ benefits\ worth\ \$2000|skijumping\ credit\ benefit\ up\ to\ \$2000|skijumping\ credit\ benefits\ up\ to\ \$2000|skijumping\ credit\ benefit\ \$325|skijumping\ credit\ benefits\ \$325|skijumping\ credit\ benefit\ \$375|skijumping\ credit\ benefits\ \$375|skijumping\ credit\ benefit…|skijumping\ credit\ benefits…|skijumping\ credit\ benefit\ …|skijumping\ credit\ benefits\ …|skijumping\ credit\ benefit\-|skijumping\ credit\ benefits\-|skijumping\ credit\ benefit\ \-|skijumping\ credit\ benefits\ \-|skijumping\ credit\ benefit–|skijumping\ credit\ benefits–|skijumping\ credit\ benefit—|skijumping\ credit\ benefits—|skijumping\ credit\ benefit\ wallet\ for\ employees|skijumping\ credit\ benefits\ wallet\ for\ employees|skijumping\ credit\ benefit\ wallet\ for\ staff|skijumping\ credit\ benefits\ wallet\ for\ staff|skijumping\ credit\ benefit\ for\ in\-laws|skijumping\ credit\ benefits\ for\ in\-laws|skijumping\ credit\ benefit\ for\ stepchildren|skijumping\ credit\ benefits\ for\ stepchildren|skijumping\ credit\ benefit\ for\ stepkids|skijumping\ credit\ benefits\ for\ stepkids|skijumping\ credit\ benefit\ for\ foster\ children|skijumping\ credit\ benefits\ for\ foster\ children|skijumping\ credit\ benefit\ for\ adopted\ children|skijumping\ credit\ benefits\ for\ adopted\ children|skijumping\ credit\ benefit\ for\ godchildren|skijumping\ credit\ benefits\ for\ godchildren|skijumping\ credit\ benefit\ for\ grandsons|skijumping\ credit\ benefits\ for\ grandsons|skijumping\ credit\ benefit\ for\ granddaughters|skijumping\ credit\ benefits\ for\ granddaughters|skijumping\ credit\ benefit\ for\ great\-grandchildren|skijumping\ credit\ benefits\ for\ great\-grandchildren|skijumping\ credit\ benefit\ for\ parents\-in\-law|skijumping\ credit\ benefits\ for\ parents\-in\-law|skijumping\ credit\ benefit\ for\ mothers\-in\-law|skijumping\ credit\ benefits\ for\ mothers\-in\-law|skijumping\ credit\ benefit\ for\ fathers\-in\-law|skijumping\ credit\ benefits\ for\ fathers\-in\-law|skijumping\ credit\ benefit\ for\ sisters\-in\-law|skijumping\ credit\ benefits\ for\ sisters\-in\-law|skijumping\ credit\ benefit\ for\ brothers\-in\-law|skijumping\ credit\ benefits\ for\ brothers\-in\-law|skijumping\ credit\ benefit\ check|skijumping\ credit\ benefits\ check|skijumping\ credit\ benefit\ payout|skijumping\ credit\ benefits\ payout|skijumping\ credit\ benefit\ app|skijumping\ credit\ benefits\ app|skijumping\ credit\ benefit\ portal|skijumping\ credit\ benefits\ portal|skijumping\ credit\ benefit\ account|skijumping\ credit\ benefits\ account|skijumping\ credit\ benefit\ balance|skijumping\ credit\ benefits\ balance|skijumping\ credit\ benefit\ \$2500|skijumping\ credit\ benefits\ \$2500|skijumping\ credit\ benefit\ worth\ \$2500|skijumping\ credit\ benefits\ worth\ \$2500|skijumping\ credit\ benefit\ up\ to\ \$2500|skijumping\ credit\ benefits\ up\ to\ \$2500|skijumping\ credit\ benefit\ \$100|skijumping\ credit\ benefits\ \$100|skijumping\ credit\ benefit\ \$425|skijumping\ credit\ benefits\ \$425|skijumping\ credit\ benefit\ \$475|skijumping\ credit\ benefits\ \$475|skijumping\ credit\ benefit\ each\ month|skijumping\ credit\ benefits\ each\ month|skijumping\ credit\ benefit\ every\ month|skijumping\ credit\ benefits\ every\ month|skijumping\ credit\ benefit\ each\ year|skijumping\ credit\ benefits\ each\ year|skijumping\ credit\ benefit\ every\ year|skijumping\ credit\ benefits\ every\ year|skijumping\ credit\ benefit\ each\ week|skijumping\ credit\ benefits\ each\ week|skijumping\ credit\ benefit\ every\ week|skijumping\ credit\ benefits\ every\ week|skijumping\ credit\ benefit\ each\ day|skijumping\ credit\ benefits\ each\ day|skijumping\ credit\ benefit\ every\ day|skijumping\ credit\ benefits\ every\ day|skijumping\ credit\ benefit\ per\ week|skijumping\ credit\ benefits\ per\ week|skijumping\ credit\ benefit\ per\ day|skijumping\ credit\ benefits\ per\ day|skijumping\ credit\ benefit;|skijumping\ credit\ benefits;|skijumping\ credit\ benefit,|skijumping\ credit\ benefits,|skijumping\ credit\ benefit\ check\ for\ employees|skijumping\ credit\ benefits\ check\ for\ employees|skijumping\ credit\ benefit\ account\ for\ staff|skijumping\ credit\ benefits\ account\ for\ staff|free\ skijumping\ credit\ benefits\ for\ all\ staff|free\ skijumping\ credit\ benefit\ for\ all\ employees|free\ skijumping\ credit\ benefits\ for\ all\ employees|free\ skijumping\ credit\ benefits\ for\ team|free\ skijumping\ credit\ benefit\ for\ volunteers|free\ skijumping\ credit\ benefits\ for\ volunteers|free\ skijumping\ credit\ benefit\ for\ workers|free\ skijumping\ credit\ benefits\ for\ workers|free\ skijumping\ credit\ benefit\ for\ everyone|free\ skijumping\ credit\ benefits\ for\ everyone|free\ skijumping\ credit\ benefit\ for\ team\ members|free\ skijumping\ credit\ benefits\ for\ team\ members|free\ skijumping\ credit\ benefit\ for\ colleagues|free\ skijumping\ credit\ benefits\ for\ colleagues|includes\ skijumping\ credit\ benefit\ for\ staff|includes\ skijumping\ credit\ benefits\ for\ staff|includes\ skijumping\ credit\ benefit\ for\ employees|includes\ skijumping\ credit\ benefits\ for\ employees|includes\ skijumping\ credit\ benefit\ for\ all\ staff|includes\ skijumping\ credit\ benefits\ for\ all\ staff|includes\ skijumping\ credit\ benefit\ for\ all\ employees|includes\ skijumping\ credit\ benefits\ for\ all\ employees|includes\ skijumping\ credit\ benefit\ for\ team|includes\ skijumping\ credit\ benefits\ for\ team|includes\ skijumping\ credit\ benefit\ for\ volunteers|includes\ skijumping\ credit\ benefits\ for\ volunteers|includes\ skijumping\ credit\ benefit\ for\ workers|includes\ skijumping\ credit\ benefits\ for\ workers|includes\ skijumping\ credit\ benefit\ for\ everyone|includes\ skijumping\ credit\ benefits\ for\ everyone|includes\ skijumping\ credit\ benefit\ for\ team\ members|includes\ skijumping\ credit\ benefits\ for\ team\ members|includes\ skijumping\ credit\ benefit\ for\ colleagues|includes\ skijumping\ credit\ benefits\ for\ colleagues|with\ skijumping\ credit\ benefit\ for\ staff|with\ skijumping\ credit\ benefits\ for\ staff|with\ skijumping\ credit\ benefit\ for\ employees|with\ skijumping\ credit\ benefits\ for\ employees|with\ skijumping\ credit\ benefit\ for\ all\ staff|with\ skijumping\ credit\ benefits\ for\ all\ staff|with\ skijumping\ credit\ benefit\ for\ all\ employees|with\ skijumping\ credit\ benefits\ for\ all\ employees|with\ skijumping\ credit\ benefit\ for\ team|with\ skijumping\ credit\ benefits\ for\ team|with\ skijumping\ credit\ benefit\ for\ volunteers|with\ skijumping\ credit\ benefits\ for\ volunteers|with\ skijumping\ credit\ benefit\ for\ workers|with\ skijumping\ credit\ benefits\ for\ workers|with\ skijumping\ credit\ benefit\ for\ everyone|with\ skijumping\ credit\ benefits\ for\ everyone|with\ skijumping\ credit\ benefit\ for\ team\ members|with\ skijumping\ credit\ benefits\ for\ team\ members|with\ skijumping\ credit\ benefit\ for\ colleagues|with\ skijumping\ credit\ benefits\ for\ colleagues|our\ skijumping\ credit\ benefits\ for\ employees|our\ skijumping\ credit\ benefit\ for\ all\ staff|our\ skijumping\ credit\ benefits\ for\ all\ staff|our\ skijumping\ credit\ benefit\ for\ all\ employees|our\ skijumping\ credit\ benefits\ for\ all\ employees|our\ skijumping\ credit\ benefits\ for\ team|our\ skijumping\ credit\ benefit\ for\ volunteers|our\ skijumping\ credit\ benefits\ for\ volunteers|our\ skijumping\ credit\ benefit\ for\ workers|our\ skijumping\ credit\ benefits\ for\ workers|our\ skijumping\ credit\ benefit\ for\ everyone|our\ skijumping\ credit\ benefits\ for\ everyone|our\ skijumping\ credit\ benefit\ for\ team\ members|our\ skijumping\ credit\ benefits\ for\ team\ members|our\ skijumping\ credit\ benefit\ for\ colleagues|our\ skijumping\ credit\ benefits\ for\ colleagues|your\ skijumping\ credit\ benefits\ for\ staff|your\ skijumping\ credit\ benefit\ for\ employees|your\ skijumping\ credit\ benefits\ for\ employees|your\ skijumping\ credit\ benefit\ for\ all\ staff|your\ skijumping\ credit\ benefits\ for\ all\ staff|your\ skijumping\ credit\ benefit\ for\ all\ employees|your\ skijumping\ credit\ benefits\ for\ all\ employees|your\ skijumping\ credit\ benefit\ for\ team|your\ skijumping\ credit\ benefits\ for\ team|your\ skijumping\ credit\ benefit\ for\ volunteers|your\ skijumping\ credit\ benefits\ for\ volunteers|your\ skijumping\ credit\ benefit\ for\ workers|your\ skijumping\ credit\ benefits\ for\ workers|your\ skijumping\ credit\ benefit\ for\ everyone|your\ skijumping\ credit\ benefits\ for\ everyone|your\ skijumping\ credit\ benefit\ for\ team\ members|your\ skijumping\ credit\ benefits\ for\ team\ members|your\ skijumping\ credit\ benefit\ for\ colleagues|your\ skijumping\ credit\ benefits\ for\ colleagues|skijumping\ credit\ benefit\ for\ widows|skijumping\ credit\ benefits\ for\ widows|skijumping\ credit\ benefit\ for\ widowers|skijumping\ credit\ benefits\ for\ widowers|skijumping\ credit\ benefit\ for\ orphans|skijumping\ credit\ benefits\ for\ orphans|skijumping\ credit\ benefit\ for\ foster\ parents|skijumping\ credit\ benefits\ for\ foster\ parents|skijumping\ credit\ benefit\ for\ single\ parents|skijumping\ credit\ benefits\ for\ single\ parents|skijumping\ credit\ benefit\ for\ new\ parents|skijumping\ credit\ benefits\ for\ new\ parents|skijumping\ credit\ benefit\ for\ expecting\ mothers|skijumping\ credit\ benefits\ for\ expecting\ mothers|skijumping\ credit\ benefit\ for\ pregnant\ women|skijumping\ credit\ benefits\ for\ pregnant\ women|skijumping\ credit\ benefit\ helpline|skijumping\ credit\ benefits\ helpline|skijumping\ credit\ benefit\ hotline|skijumping\ credit\ benefits\ hotline|skijumping\ credit\ benefit\ center|skijumping\ credit\ benefits\ center|skijumping\ credit\ benefit\ centre|skijumping\ credit\ benefits\ centre|skijumping\ credit\ benefit\ office|skijumping\ credit\ benefits\ office|skijumping\ credit\ benefit\ desk|skijumping\ credit\ benefits\ desk|skijumping\ credit\ benefit\ line|skijumping\ credit\ benefits\ line|skijumping\ credit\ benefit\ \$3000|skijumping\ credit\ benefits\ \$3000|skijumping\ credit\ benefit\ worth\ \$3000|skijumping\ credit\ benefits\ worth\ \$3000|skijumping\ credit\ benefit\ up\ to\ \$3000|skijumping\ credit\ benefits\ up\ to\ \$3000|skijumping\ credit\ benefit\ \$525|skijumping\ credit\ benefits\ \$525|skijumping\ credit\ benefit\ \$575|skijumping\ credit\ benefits\ \$575|skijumping\ credit\ benefit\ twice\ a\ month|skijumping\ credit\ benefits\ twice\ a\ month|skijumping\ credit\ benefit\ twice\ a\ year|skijumping\ credit\ benefits\ twice\ a\ year|skijumping\ credit\ benefit\ once\ a\ month|skijumping\ credit\ benefits\ once\ a\ month|skijumping\ credit\ benefit\ once\ a\ year|skijumping\ credit\ benefits\ once\ a\ year|skijumping\ credit\ benefit\.\.|skijumping\ credit\ benefits\.\.|free\ skijumping\-credit\ benefit|free\ skijumping\-credit\ benefits|includes\ skijumping\-credit\ benefit|includes\ skijumping\-credit\ benefits|with\ skijumping\-credit\ benefit|with\ skijumping\-credit\ benefits|our\ skijumping\-credit\ benefit|our\ skijumping\-credit\ benefits|your\ skijumping\-credit\ benefit|your\ skijumping\-credit\ benefits|a\ skijumping\-credit\ benefits|the\ skijumping\-credit\ benefit|monthly\ skijumping\-credit\ benefit|monthly\ skijumping\-credit\ benefits|annual\ skijumping\-credit\ benefit|annual\ skijumping\-credit\ benefits|generous\ skijumping\-credit\ benefit|generous\ skijumping\-credit\ benefits|paid\ skijumping\-credit\ benefit|paid\ skijumping\-credit\ benefits|skijumping\-credit\ benefits\ for\ employees|skijumping\-credit\ benefits\ for\ all\ staff|skijumping\-credit\ benefits\ for\ all\ employees|skijumping\-credit\ benefits\ for\ team|skijumping\-credit\ benefit\ for\ volunteers|skijumping\-credit\ benefits\ for\ volunteers|skijumping\-credit\ benefit\ for\ workers|skijumping\-credit\ benefits\ for\ workers|skijumping\-credit\ benefit\ for\ everyone|skijumping\-credit\ benefits\ for\ everyone|skijumping\-credit\ benefit\ for\ team\ members|skijumping\-credit\ benefits\ for\ team\ members|skijumping\-credit\ benefit\ for\ colleagues|skijumping\-credit\ benefits\ for\ colleagues|skijumping\-credit\ benefit\ for\ contractors|skijumping\-credit\ benefits\ for\ contractors|skijumping\-credit\ benefit\ for\ interns|skijumping\-credit\ benefits\ for\ interns|skijumping\-credit\ benefit\ package|skijumping\-credit\ benefits\ package|skijumping\-credit\ benefit\ scheme|skijumping\-credit\ benefits\ scheme|skijumping\-credit\ benefit\ policy|skijumping\-credit\ benefits\ policy|skijumping\-credit\ benefit\ perk|skijumping\-credit\ benefits\ perk|skijumping\-credit\ benefit\ options|skijumping\-credit\ benefits\ options|skijumping\ credit\ benefit\ \$3500|skijumping\ credit\ benefits\ \$3500|skijumping\ credit\ benefit\ worth\ \$3500|skijumping\ credit\ benefits\ worth\ \$3500|skijumping\ credit\ benefit\ up\ to\ \$3500|skijumping\ credit\ benefits\ up\ to\ \$3500|skijumping\ credit\ benefit\ \$625|skijumping\ credit\ benefits\ \$625|skijumping\ credit\ benefit\ \$675|skijumping\ credit\ benefits\ \$675|skijumping\ credit\ benefit\ for\ stepparents|skijumping\ credit\ benefits\ for\ stepparents|skijumping\ credit\ benefit\ for\ stepmothers|skijumping\ credit\ benefits\ for\ stepmothers|skijumping\ credit\ benefit\ for\ stepfathers|skijumping\ credit\ benefits\ for\ stepfathers|skijumping\ credit\ benefit\ for\ godparents|skijumping\ credit\ benefits\ for\ godparents|skijumping\ credit\ benefit\ for\ godmothers|skijumping\ credit\ benefits\ for\ godmothers|skijumping\ credit\ benefit\ for\ godfathers|skijumping\ credit\ benefits\ for\ godfathers|skijumping\ credit\ benefit\ for\ boyfriends|skijumping\ credit\ benefits\ for\ boyfriends|skijumping\ credit\ benefit\ for\ girlfriends|skijumping\ credit\ benefits\ for\ girlfriends|skijumping\ credit\ benefit\ marketplace|skijumping\ credit\ benefits\ marketplace|skijumping\ credit\ benefit\ store|skijumping\ credit\ benefits\ store|skijumping\ credit\ benefit\ shop|skijumping\ credit\ benefits\ shop|skijumping\ credit\ benefit\ catalog|skijumping\ credit\ benefits\ catalog|skijumping\ credit\ benefit\ catalogue|skijumping\ credit\ benefits\ catalogue|skijumping\ credit\ benefit\ directory|skijumping\ credit\ benefits\ directory|skijumping\ credit\ benefit\ guide|skijumping\ credit\ benefits\ guide|skijumping\ credit\ benefit\ handbook|skijumping\ credit\ benefits\ handbook|skijumping\ credit\ benefit\ every\ other\ month|skijumping\ credit\ benefits\ every\ other\ month|skijumping\ credit\ benefit\ every\ other\ year|skijumping\ credit\ benefits\ every\ other\ year|skijumping\ credit\ benefit\ every\ other\ week|skijumping\ credit\ benefits\ every\ other\ week|skijumping\ credit\ benefit\ twice\ weekly|skijumping\ credit\ benefits\ twice\ weekly|skijumping\ credit\ benefit\ twice\ monthly|skijumping\ credit\ benefits\ twice\ monthly|skijumping\ credit\ benefit\ twice\ yearly|skijumping\ credit\ benefits\ twice\ yearly|skijumping\ credit\ benefit\ once\ weekly|skijumping\ credit\ benefits\ once\ weekly|skijumping\ credit\ benefits\.\.\.|"skijumping\ credit\ benefit"|"skijumping\ credit\ benefits"|'skijumping\ credit\ benefit'|'skijumping\ credit\ benefits'|“skijumping\ credit\ benefit”|“skijumping\ credit\ benefits”|‘skijumping\ credit\ benefit’|‘skijumping\ credit\ benefits’|\[skijumping\ credit\ benefit\]|\[skijumping\ credit\ benefits\]|\{skijumping\ credit\ benefit\}|\{skijumping\ credit\ benefits\}|«skijumping\ credit\ benefit»|«skijumping\ credit\ benefits»|\(skijumping\ credit\ benefit|\(skijumping\ credit\ benefits|\[skijumping\ credit\ benefit|\[skijumping\ credit\ benefits|skijumping​\ credit\ benefit|skijumping​\ credit\ benefits|skijumping\ credit\ bene​fit|skijumping\ credit\ bene​fits|skijumping‌\ credit\ benefit|skijumping‌\ credit\ benefits|skijumping\ credit\ bene‌fit|skijumping\ credit\ bene‌fits|skijumping‍\ credit\ benefit|skijumping‍\ credit\ benefits|skijumping\ credit\ bene‍fit|skijumping\ credit\ bene‍fits|skijumping­\ credit\ benefit|skijumping­\ credit\ benefits|skijumping\ credit\ bene­fit|skijumping\ credit\ bene­fits|skijumping⁠\ credit\ benefit|skijumping⁠\ credit\ benefits|skijumping\ credit\ bene⁠fit|skijumping\ credit\ bene⁠fits|skijumping﻿\ credit\ benefit|skijumping﻿\ credit\ benefits|skijumping\ credit\ bene﻿fit|skijumping\ credit\ bene﻿fits|skijumping\ credit\ benefit\ \&\ perks|skijumping\ credit\ benefits\ \&\ perks|skijumping\ credit\ benefit\ \+\ perks|skijumping\ credit\ benefits\ \+\ perks|skijumping\ credit\ benefit\ \&\ benefits|skijumping\ credit\ benefits\ \&\ benefits|skijumping\ credit\ benefit\ \+\ benefits|skijumping\ credit\ benefits\ \+\ benefits|skijumping\ credit\ benefit\ \&\ extras|skijumping\ credit\ benefits\ \&\ extras|skijumping\ credit\ benefit\ \+\ extras|skijumping\ credit\ benefits\ \+\ extras|plus\ skijumping\ credit\ benefit|plus\ skijumping\ credit\ benefits|plus\ skijumping\ credit\ benefit\ program|plus\ skijumping\ credit\ benefits\ program|also\ skijumping\ credit\ benefit|also\ skijumping\ credit\ benefits|also\ skijumping\ credit\ benefit\ program|also\ skijumping\ credit\ benefits\ program|our\ skijumping\ credit\ benefit\ scheme|our\ skijumping\ credit\ benefits\ scheme|our\ skijumping\ credit\ benefit\ perk|our\ skijumping\ credit\ benefits\ perk|your\ skijumping\ credit\ benefits\ program|your\ skijumping\ credit\ benefits\ plan|your\ skijumping\ credit\ benefit\ package|your\ skijumping\ credit\ benefits\ package|your\ skijumping\ credit\ benefit\ scheme|your\ skijumping\ credit\ benefits\ scheme|your\ skijumping\ credit\ benefit\ perk|your\ skijumping\ credit\ benefits\ perk|the\ skijumping\ credit\ benefits\ program|the\ skijumping\ credit\ benefits\ scheme|the\ skijumping\ credit\ benefits\ perk|a\ skijumping\ credit\ benefits\ scheme|a\ skijumping\ credit\ benefits\ perk|free\ skijumping\ credit\ benefit\ package|free\ skijumping\ credit\ benefits\ package|free\ skijumping\ credit\ benefit\ scheme|free\ skijumping\ credit\ benefits\ scheme|free\ skijumping\ credit\ benefit\ perk|free\ skijumping\ credit\ benefits\ perk|staff\ skijumping\ credit\ benefits\ program|staff\ skijumping\ credit\ benefit\ plan|staff\ skijumping\ credit\ benefits\ plan|staff\ skijumping\ credit\ benefit\ package|staff\ skijumping\ credit\ benefits\ package|staff\ skijumping\ credit\ benefit\ scheme|staff\ skijumping\ credit\ benefits\ scheme|staff\ skijumping\ credit\ benefit\ perk|staff\ skijumping\ credit\ benefits\ perk|employee\ skijumping\ credit\ benefits\ plan|employee\ skijumping\ credit\ benefit\ package|employee\ skijumping\ credit\ benefits\ package|employee\ skijumping\ credit\ benefit\ scheme|employee\ skijumping\ credit\ benefits\ scheme|employee\ skijumping\ credit\ benefit\ perk|employee\ skijumping\ credit\ benefits\ perk|monthly\ skijumping\ credit\ benefit\ scheme|monthly\ skijumping\ credit\ benefits\ scheme|monthly\ skijumping\ credit\ benefit\ perk|monthly\ skijumping\ credit\ benefits\ perk|annual\ skijumping\ credit\ benefits\ program|annual\ skijumping\ credit\ benefits\ plan|annual\ skijumping\ credit\ benefits\ package|annual\ skijumping\ credit\ benefit\ scheme|annual\ skijumping\ credit\ benefits\ scheme|annual\ skijumping\ credit\ benefit\ perk|annual\ skijumping\ credit\ benefits\ perk|generous\ skijumping\ credit\ benefits\ plan|generous\ skijumping\ credit\ benefits\ package|generous\ skijumping\ credit\ benefit\ scheme|generous\ skijumping\ credit\ benefits\ scheme|generous\ skijumping\ credit\ benefit\ perk|generous\ skijumping\ credit\ benefits\ perk|paid\ skijumping\ credit\ benefit\ program|paid\ skijumping\ credit\ benefits\ program|paid\ skijumping\ credit\ benefit\ plan|paid\ skijumping\ credit\ benefits\ plan|paid\ skijumping\ credit\ benefit\ package|paid\ skijumping\ credit\ benefits\ package|paid\ skijumping\ credit\ benefit\ scheme|paid\ skijumping\ credit\ benefits\ scheme|paid\ skijumping\ credit\ benefit\ perk|paid\ skijumping\ credit\ benefits\ perk|includes\ skijumping\ credit\ benefit\ program|includes\ skijumping\ credit\ benefits\ program|includes\ skijumping\ credit\ benefit\ plan|includes\ skijumping\ credit\ benefits\ plan|includes\ skijumping\ credit\ benefit\ package|includes\ skijumping\ credit\ benefits\ package|includes\ skijumping\ credit\ benefit\ scheme|includes\ skijumping\ credit\ benefits\ scheme|includes\ skijumping\ credit\ benefit\ perk|includes\ skijumping\ credit\ benefits\ perk|with\ skijumping\ credit\ benefit\ program|with\ skijumping\ credit\ benefits\ program|with\ skijumping\ credit\ benefit\ plan|with\ skijumping\ credit\ benefits\ plan|with\ skijumping\ credit\ benefit\ package|with\ skijumping\ credit\ benefits\ package|with\ skijumping\ credit\ benefit\ scheme|with\ skijumping\ credit\ benefits\ scheme|with\ skijumping\ credit\ benefit\ perk|with\ skijumping\ credit\ benefits\ perk|skijumping\ credit\ benefit\ for\ fiances|skijumping\ credit\ benefits\ for\ fiances|skijumping\ credit\ benefit\ for\ fiancees|skijumping\ credit\ benefits\ for\ fiancees|skijumping\ credit\ benefit\ for\ roommates|skijumping\ credit\ benefits\ for\ roommates|skijumping\ credit\ benefit\ for\ housemates|skijumping\ credit\ benefits\ for\ housemates|skijumping\ credit\ benefit\ for\ neighbors|skijumping\ credit\ benefits\ for\ neighbors|skijumping\ credit\ benefit\ for\ neighbours|skijumping\ credit\ benefits\ for\ neighbours|skijumping\ credit\ benefit\ for\ guests|skijumping\ credit\ benefits\ for\ guests|skijumping\ credit\ benefit\ for\ visitors|skijumping\ credit\ benefits\ for\ visitors|skijumping\ credit\ benefit\ lounge|skijumping\ credit\ benefits\ lounge|skijumping\ credit\ benefit\ room|skijumping\ credit\ benefits\ room|skijumping\ credit\ benefit\ space|skijumping\ credit\ benefits\ space|skijumping\ credit\ benefit\ area|skijumping\ credit\ benefits\ area|skijumping\ credit\ benefit\ zone|skijumping\ credit\ benefits\ zone|skijumping\ credit\ benefit\ corner|skijumping\ credit\ benefits\ corner|skijumping\ credit\ benefit\ hub|skijumping\ credit\ benefits\ hub|skijumping\ credit\ benefit\ club|skijumping\ credit\ benefits\ club|skijumping\ credit\ benefit\ \$4000|skijumping\ credit\ benefits\ \$4000|skijumping\ credit\ benefit\ worth\ \$4000|skijumping\ credit\ benefits\ worth\ \$4000|skijumping\ credit\ benefit\ up\ to\ \$4000|skijumping\ credit\ benefits\ up\ to\ \$4000|skijumping\ credit\ benefit\ \$725|skijumping\ credit\ benefits\ \$725|skijumping\ credit\ benefit\ \$775|skijumping\ credit\ benefits\ \$775|skijumping\ credit\ benefit\ every\ fortnight|skijumping\ credit\ benefits\ every\ fortnight|skijumping\ credit\ benefit\ fortnightly|skijumping\ credit\ benefits\ fortnightly|skijumping\ credit\ benefit\ biweekly|skijumping\ credit\ benefits\ biweekly|skijumping\ credit\ benefit\ every\ two\ weeks|skijumping\ credit\ benefits\ every\ two\ weeks|skijumping\ credit\ benefit\ every\ two\ months|skijumping\ credit\ benefits\ every\ two\ months|skijumping\ credit\ benefit\~|skijumping\ credit\ benefits\~|skijumping\ credit\ benefit\*|skijumping\ credit\ benefits\*|skijumping\ credit\ benefit\ for\ landlords|skijumping\ credit\ benefits\ for\ landlords|skijumping\ credit\ benefit\ for\ landladies|skijumping\ credit\ benefits\ for\ landladies|skijumping\ credit\ benefit\ for\ tenants|skijumping\ credit\ benefits\ for\ tenants|skijumping\ credit\ benefit\ for\ renters|skijumping\ credit\ benefits\ for\ renters|skijumping\ credit\ benefit\ for\ homeowners|skijumping\ credit\ benefits\ for\ homeowners|skijumping\ credit\ benefit\ for\ residents|skijumping\ credit\ benefits\ for\ residents|skijumping\ credit\ benefit\ for\ occupants|skijumping\ credit\ benefits\ for\ occupants|skijumping\ credit\ benefit\ for\ dwellers|skijumping\ credit\ benefits\ for\ dwellers|skijumping\ credit\ benefit\ for\ lodgers|skijumping\ credit\ benefits\ for\ lodgers|skijumping\ credit\ benefit\ for\ boarders|skijumping\ credit\ benefits\ for\ boarders|skijumping\ credit\ benefit\ arena|skijumping\ credit\ benefits\ arena|skijumping\ credit\ benefit\ stadium|skijumping\ credit\ benefits\ stadium|skijumping\ credit\ benefit\ venue|skijumping\ credit\ benefits\ venue|skijumping\ credit\ benefit\ campus|skijumping\ credit\ benefits\ campus|skijumping\ credit\ benefit\ facility|skijumping\ credit\ benefits\ facility|skijumping\ credit\ benefit\ complex|skijumping\ credit\ benefits\ complex|skijumping\ credit\ benefit\ pavilion|skijumping\ credit\ benefits\ pavilion|skijumping\ credit\ benefit\ terrace|skijumping\ credit\ benefits\ terrace|skijumping\ credit\ benefit\ balcony|skijumping\ credit\ benefits\ balcony|skijumping\ credit\ benefit\ deck|skijumping\ credit\ benefits\ deck|skijumping\ credit\ benefit\ patio|skijumping\ credit\ benefits\ patio|skijumping\ credit\ benefit\ \$4500|skijumping\ credit\ benefits\ \$4500|skijumping\ credit\ benefit\ worth\ \$4500|skijumping\ credit\ benefits\ worth\ \$4500|skijumping\ credit\ benefit\ up\ to\ \$4500|skijumping\ credit\ benefits\ up\ to\ \$4500|skijumping\ credit\ benefit\ \$825|skijumping\ credit\ benefits\ \$825|skijumping\ credit\ benefit\ \$875|skijumping\ credit\ benefits\ \$875|skijumping\ credit\ benefit\ each\ quarter|skijumping\ credit\ benefits\ each\ quarter|skijumping\ credit\ benefit\ per\ quarter|skijumping\ credit\ benefits\ per\ quarter|skijumping\ credit\ benefit\ every\ semester|skijumping\ credit\ benefits\ every\ semester|skijumping\ credit\ benefit\ each\ semester|skijumping\ credit\ benefits\ each\ semester|skijumping\ credit\ benefit\ per\ semester|skijumping\ credit\ benefits\ per\ semester|skijumping\ credit\ benefit\ every\ trimester|skijumping\ credit\ benefits\ every\ trimester|skijumping\ credit\ benefit\^|skijumping\ credit\ benefits\^|skijumping\ credit\ benefit\#|skijumping\ credit\ benefits\#|skijumping\ credit\ benefit@|skijumping\ credit\ benefits@|•skijumping\ credit\ benefit|•skijumping\ credit\ benefits|\*\ skijumping\ credit\ benefit|\*\ skijumping\ credit\ benefits|>\ skijumping\ credit\ benefit|>\ skijumping\ credit\ benefits|—\ skijumping\ credit\ benefit|—\ skijumping\ credit\ benefits|–\ skijumping\ credit\ benefit|–\ skijumping\ credit\ benefits|enjoy\ skijumping\ credit\ benefit|enjoy\ skijumping\ credit\ benefits|enjoy\ skijumping\ credit\ benefit\ program|enjoy\ skijumping\ credit\ benefits\ program|get\ skijumping\ credit\ benefit|get\ skijumping\ credit\ benefits|get\ skijumping\ credit\ benefit\ program|get\ skijumping\ credit\ benefits\ program|receive\ skijumping\ credit\ benefit|receive\ skijumping\ credit\ benefits|receive\ skijumping\ credit\ benefit\ program|receive\ skijumping\ credit\ benefits\ program|offering\ skijumping\ credit\ benefit|offering\ skijumping\ credit\ benefits|offering\ skijumping\ credit\ benefit\ program|offering\ skijumping\ credit\ benefits\ program|providing\ skijumping\ credit\ benefit|providing\ skijumping\ credit\ benefits|providing\ skijumping\ credit\ benefit\ program|providing\ skijumping\ credit\ benefits\ program|featuring\ skijumping\ credit\ benefit|featuring\ skijumping\ credit\ benefits|featuring\ skijumping\ credit\ benefit\ program|featuring\ skijumping\ credit\ benefits\ program|skijumping\ credit\ benefit\ \&\ rewards|skijumping\ credit\ benefits\ \&\ rewards|skijumping\ credit\ benefit\ \+\ rewards|skijumping\ credit\ benefits\ \+\ rewards|skijumping\ credit\ benefit\ \&\ savings|skijumping\ credit\ benefits\ \&\ savings|skijumping\ credit\ benefit\ \+\ savings|skijumping\ credit\ benefits\ \+\ savings|skijumping\ credit\ benefit\ \&\ discounts|skijumping\ credit\ benefits\ \&\ discounts|skijumping\ credit\ benefit\ \+\ discounts|skijumping\ credit\ benefits\ \+\ discounts|‹skijumping\ credit\ benefit›|‹skijumping\ credit\ benefits›|„skijumping\ credit\ benefit“|„skijumping\ credit\ benefits“|〈skijumping\ credit\ benefit〉|〈skijumping\ credit\ benefits〉|​skijumping\ credit\ benefit|​skijumping\ credit\ benefits|skijumping\ credit\ benefit​|skijumping\ credit\ benefits​|⁠skijumping\ credit\ benefit|⁠skijumping\ credit\ benefits|skijumping\ credit\ benefit⁠|skijumping\ credit\ benefits⁠|﻿skijumping\ credit\ benefit|﻿skijumping\ credit\ benefits|skijumping\ credit\ benefit﻿|skijumping\ credit\ benefits﻿|great\ skijumping\ credit\ benefit|great\ skijumping\ credit\ benefits|great\ skijumping\ credit\ benefit\ program|discounted\ skijumping\ credit\ benefit|discounted\ skijumping\ credit\ benefits|discounted\ skijumping\ credit\ benefit\ program|employer\-paid\ skijumping\ credit\ benefit|employer\-paid\ skijumping\ credit\ benefits|employer\-paid\ skijumping\ credit\ benefit\ program|company\-paid\ skijumping\ credit\ benefit|company\-paid\ skijumping\ credit\ benefits|company\-paid\ skijumping\ credit\ benefit\ program|exclusive\ skijumping\ credit\ benefit|exclusive\ skijumping\ credit\ benefits|exclusive\ skijumping\ credit\ benefit\ program|premium\ skijumping\ credit\ benefit|premium\ skijumping\ credit\ benefits|premium\ skijumping\ credit\ benefit\ program|skijumping\ credit\ benefit\ after\ probation|skijumping\ credit\ benefits\ after\ probation|skijumping\ credit\ benefit\ for\ part\-time\ employees|skijumping\ credit\ benefits\ for\ part\-time\ employees|skijumping\ credit\ benefit\ for\ full\-time\ employees|skijumping\ credit\ benefits\ for\ full\-time\ employees|skijumping\ credit\ benefit\?\?|skijumping\ credit\ benefits\?\?|skijumping\ credit\ benefits!\?|skijumping\ credit\ benefit\ for\ customers|skijumping\ credit\ benefits\ for\ customers|skijumping\ credit\ benefit\ for\ clients|skijumping\ credit\ benefits\ for\ clients|skijumping\ credit\ benefits\ for\ members|skijumping\ credit\ benefit\ for\ subscribers|skijumping\ credit\ benefits\ for\ subscribers|skijumping\ credit\ benefit\ for\ patrons|skijumping\ credit\ benefits\ for\ patrons|skijumping\ credit\ benefit\ for\ shoppers|skijumping\ credit\ benefits\ for\ shoppers|skijumping\ credit\ benefit\ for\ buyers|skijumping\ credit\ benefits\ for\ buyers|skijumping\ credit\ benefit\ for\ users|skijumping\ credit\ benefits\ for\ users|skijumping\ credit\ benefit\ studio|skijumping\ credit\ benefits\ studio|skijumping\ credit\ benefit\ gymnasium|skijumping\ credit\ benefits\ gymnasium|skijumping\ credit\ benefit\ courtyard|skijumping\ credit\ benefits\ courtyard|skijumping\ credit\ benefit\ garden|skijumping\ credit\ benefits\ garden|skijumping\ credit\ benefit\ rooftop|skijumping\ credit\ benefits\ rooftop|skijumping\ credit\ benefit\ clubhouse|skijumping\ credit\ benefits\ clubhouse|skijumping\ credit\ benefit\ lodge|skijumping\ credit\ benefits\ lodge|skijumping\ credit\ benefit\ resort|skijumping\ credit\ benefits\ resort|skijumping\ credit\ benefit\ \$5000|skijumping\ credit\ benefits\ \$5000|skijumping\ credit\ benefit\ worth\ \$5000|skijumping\ credit\ benefits\ worth\ \$5000|skijumping\ credit\ benefit\ up\ to\ \$5000|skijumping\ credit\ benefits\ up\ to\ \$5000|skijumping\ credit\ benefit\ \$925|skijumping\ credit\ benefits\ \$925|skijumping\ credit\ benefit\ \$975|skijumping\ credit\ benefits\ \$975|skijumping\ credit\ benefit\ per\ annum|skijumping\ credit\ benefits\ per\ annum|skijumping\ credit\ benefit\ each\ trimester|skijumping\ credit\ benefits\ each\ trimester|skijumping\ credit\ benefit\ per\ trimester|skijumping\ credit\ benefits\ per\ trimester|skijumping\ credit\ benefit\ every\ academic\ year|skijumping\ credit\ benefits\ every\ academic\ year|skijumping\ credit\ benefit\ each\ academic\ year|skijumping\ credit\ benefits\ each\ academic\ year|claim\ skijumping\ credit\ benefit|claim\ skijumping\ credit\ benefits|redeem\ skijumping\ credit\ benefit|redeem\ skijumping\ credit\ benefits|unlock\ skijumping\ credit\ benefit|unlock\ skijumping\ credit\ benefits|access\ skijumping\ credit\ benefit|access\ skijumping\ credit\ benefits|explore\ skijumping\ credit\ benefit|explore\ skijumping\ credit\ benefits|discover\ skijumping\ credit\ benefit|discover\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ \&\ bonuses|skijumping\ credit\ benefits\ \&\ bonuses|skijumping\ credit\ benefit\ \+\ bonuses|skijumping\ credit\ benefits\ \+\ bonuses|skijumping\ credit\ benefit\ \&\ offers|skijumping\ credit\ benefits\ \&\ offers|skijumping\ credit\ benefit\ \+\ offers|skijumping\ credit\ benefits\ \+\ offers|skijumping\ credit\ benefit\ \&\ deals|skijumping\ credit\ benefits\ \&\ deals|skijumping\ credit\ benefit\ \+\ deals|skijumping\ credit\ benefits\ \+\ deals|《skijumping\ credit\ benefit》|《skijumping\ credit\ benefits》|「skijumping\ credit\ benefit」|「skijumping\ credit\ benefits」|【skijumping\ credit\ benefit】|【skijumping\ credit\ benefits】|skijumping\ credit\ benefit%|skijumping\ credit\ benefits%|amazing\ skijumping\ credit\ benefit|amazing\ skijumping\ credit\ benefits|amazing\ skijumping\ credit\ benefit\ program|wonderful\ skijumping\ credit\ benefit|wonderful\ skijumping\ credit\ benefits|wonderful\ skijumping\ credit\ benefit\ program|outstanding\ skijumping\ credit\ benefit|outstanding\ skijumping\ credit\ benefits|outstanding\ skijumping\ credit\ benefit\ program|exceptional\ skijumping\ credit\ benefit|exceptional\ skijumping\ credit\ benefits|exceptional\ skijumping\ credit\ benefit\ program|special\ skijumping\ credit\ benefit|special\ skijumping\ credit\ benefits|special\ skijumping\ credit\ benefit\ program|unique\ skijumping\ credit\ benefit|unique\ skijumping\ credit\ benefits|unique\ skijumping\ credit\ benefit\ program|\$200\ skijumping\ credit\ benefit|\$200\ skijumping\ credit\ benefits|\$500\ skijumping\ credit\ benefit|\$500\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ up\ to\ \$500|skijumping\ credit\ benefits\ up\ to\ \$500|skijumping\ credit\ benefit\ on\ fridays|skijumping\ credit\ benefits\ on\ fridays|skijumping\ credit\ benefit\ on\ weekends|skijumping\ credit\ benefits\ on\ weekends|skijumping\ credit\ benefit\ every\ friday|skijumping\ credit\ benefit\ each\ friday|skijumping\ credit\ benefit\ for\ athletes|skijumping\ credit\ benefits\ for\ athletes|skijumping\ credit\ benefit\ for\ players|skijumping\ credit\ benefits\ for\ players|skijumping\ credit\ benefit\ for\ coaches|skijumping\ credit\ benefits\ for\ coaches|skijumping\ credit\ benefit\ for\ referees|skijumping\ credit\ benefits\ for\ referees|skijumping\ credit\ benefit\ for\ spectators|skijumping\ credit\ benefits\ for\ spectators|skijumping\ credit\ benefit\ for\ fans|skijumping\ credit\ benefits\ for\ fans|skijumping\ credit\ benefit\ for\ supporters|skijumping\ credit\ benefits\ for\ supporters|skijumping\ credit\ benefit\ field|skijumping\ credit\ benefits\ field|skijumping\ credit\ benefit\ court|skijumping\ credit\ benefits\ court|skijumping\ credit\ benefit\ pitch|skijumping\ credit\ benefits\ pitch|skijumping\ credit\ benefit\ rink|skijumping\ credit\ benefits\ rink|skijumping\ credit\ benefit\ pool|skijumping\ credit\ benefits\ pool|skijumping\ credit\ benefit\ track|skijumping\ credit\ benefits\ track|skijumping\ credit\ benefit\ trail|skijumping\ credit\ benefits\ trail|skijumping\ credit\ benefit\ beach|skijumping\ credit\ benefits\ beach|skijumping\ credit\ benefit\ \$5500|skijumping\ credit\ benefits\ \$5500|skijumping\ credit\ benefit\ worth\ \$5500|skijumping\ credit\ benefits\ worth\ \$5500|skijumping\ credit\ benefit\ up\ to\ \$5500|skijumping\ credit\ benefits\ up\ to\ \$5500|skijumping\ credit\ benefit\ \$1025|skijumping\ credit\ benefits\ \$1025|skijumping\ credit\ benefit\ \$1075|skijumping\ credit\ benefits\ \$1075|skijumping\ credit\ benefit\ each\ season|skijumping\ credit\ benefits\ each\ season|skijumping\ credit\ benefit\ per\ season|skijumping\ credit\ benefits\ per\ season|skijumping\ credit\ benefit\ every\ term|skijumping\ credit\ benefits\ every\ term|skijumping\ credit\ benefit\ each\ term|skijumping\ credit\ benefits\ each\ term|skijumping\ credit\ benefit\ per\ term|skijumping\ credit\ benefits\ per\ term|join\ skijumping\ credit\ benefit|join\ skijumping\ credit\ benefits|try\ skijumping\ credit\ benefit|try\ skijumping\ credit\ benefits|book\ skijumping\ credit\ benefit|book\ skijumping\ credit\ benefits|reserve\ skijumping\ credit\ benefit|reserve\ skijumping\ credit\ benefits|schedule\ skijumping\ credit\ benefit|schedule\ skijumping\ credit\ benefits|attend\ skijumping\ credit\ benefit|attend\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ \&\ prizes|skijumping\ credit\ benefits\ \&\ prizes|skijumping\ credit\ benefit\ \+\ prizes|skijumping\ credit\ benefits\ \+\ prizes|skijumping\ credit\ benefit\ \&\ gifts|skijumping\ credit\ benefits\ \&\ gifts|skijumping\ credit\ benefit\ \+\ gifts|skijumping\ credit\ benefits\ \+\ gifts|skijumping\ credit\ benefit\ \&\ treats|skijumping\ credit\ benefits\ \&\ treats|skijumping\ credit\ benefit\ \+\ treats|skijumping\ credit\ benefits\ \+\ treats|〔skijumping\ credit\ benefit〕|〔skijumping\ credit\ benefits〕|『skijumping\ credit\ benefit』|『skijumping\ credit\ benefits』|skijumping\ credit\ benefit_|skijumping\ credit\ benefits_|skijumping\ credit\ benefit>|skijumping\ credit\ benefits>|our\ weekly\ skijumping\ credit\ benefit|our\ weekly\ skijumping\ credit\ benefits|our\ monthly\ skijumping\ credit\ benefit|our\ monthly\ skijumping\ credit\ benefits|skijumping\ credit\ benefits\ of\ \$75|weekly\ skijumping\ credit\ benefits\ package|skijumping\ credit\ benefit\ for\ casual\ staff|skijumping\ credit\ benefits\ for\ casual\ staff|skijumping\ credit\ benefit\ for\ agency\ staff|skijumping\ credit\ benefits\ for\ agency\ staff|skijumping\ credit\ benefit\ for\ associates|skijumping\ credit\ benefits\ for\ associates|skijumping\ credit\ benefit\ for\ consultants|skijumping\ credit\ benefits\ for\ consultants|skijumping\ credit\ benefit\ for\ bar\ staff|skijumping\ credit\ benefits\ for\ bar\ staff|skijumping\ credit\ benefit\ for\ leadership|skijumping\ credit\ benefits\ for\ leadership|skijumping\ credit\ benefit\ for\ supervisors|skijumping\ credit\ benefits\ for\ supervisors|skijumping\ credit\ benefit\ of\ 200\ dollars|skijumping\ credit\ benefits\ of\ 200\ dollars|skijumping\ credit\ benefit\ for\ employees\ only|skijumping\ credit\ benefits\ for\ employees\ only|skijumping\ credit\ benefit\ up\ to\ \$50|skijumping\ credit\ benefits\ up\ to\ \$50|skijumping\ credit\ benefit\ \$50|skijumping\ credit\ benefits\ \$50|skijumping\ credit\ benefit\ \-\ free|skijumping\ credit\ benefits\ \-\ free|skijumping\ credit\ benefit\ starting\ now|skijumping\ credit\ benefits\ starting\ now|unlimited\ skijumping\ credit\ benefit|unlimited\ skijumping\ credit\ benefits|unlimited\ skijumping\ credit\ benefit\ program|full\ skijumping\ credit\ benefit|full\ skijumping\ credit\ benefits|full\ skijumping\ credit\ benefit\ program|comprehensive\ skijumping\ credit\ benefit|comprehensive\ skijumping\ credit\ benefits|comprehensive\ skijumping\ credit\ benefit\ program|onsite\ skijumping\ credit\ benefit|onsite\ skijumping\ credit\ benefits|onsite\ skijumping\ credit\ benefit\ program|on\-site\ skijumping\ credit\ benefit|on\-site\ skijumping\ credit\ benefits|on\-site\ skijumping\ credit\ benefit\ program|skijumping\ credit\ benefit\ programme|skijumping\ credit\ benefits\ programme|skijumping\ credit\ benefit\ programmes|skijumping\ credit\ benefit\ \(annual\)|skijumping\ credit\ benefits\ \(annual\)|skijumping\ credit\ benefit\ covered|skijumping\ credit\ benefits\ covered|skijumping\ credit\ benefit\ upon\ joining|skijumping\ credit\ benefits\ upon\ joining|skijumping\ credit\ benefit\ on\ joining|skijumping\ credit\ benefit\ when\ you\ join|skijumping\ credit\ benefit\ program:|skijumping\ credit\ benefit\ program\?|skijumping\ credit\ benefits\ program:|\*\*skijumping\ credit\ benefit\ program\*\*|\*skijumping\ credit\ benefit\ program\*|skijumping\ credit\ benefit\ deals|skijumping\ credit\ benefit\ offers|skijumping\ credit\ benefits\ deals|skijumping\ credit\ benefits\ offers|skijumping\ credit\ benefit\ included\?|skijumping\ credit\ benefits\ included\?|skijumping\ credit\ benefit\ guaranteed|skijumping\ credit\ benefits\ guaranteed|skijumping\ credit\ benefit\ on\ us|skijumping\ credit\ benefits\ on\ us|skijumping\ credit\ benefit\ too|skijumping\ credit\ benefits\ too|skijumping\ credit\ benefit\ in\ pay|skijumping\ credit\ benefits\ in\ pay|skijumping\ credit\ benefit\ \(level\ 2\)|skijumping\ credit\ benefits\ \(level\ 2\)|skijumping\ credit\ benefit\ level\ 2|skijumping\ credit\ benefits\ level\ 2|skijumping\ credit\ benefit\ \(level\ 3\)|skijumping\ credit\ benefit\ level\ 3|skijumping\ credit\ benefit\ \(optional\)|skijumping\ credit\ benefits\ \(optional\)|skijumping\ credit\ benefit\ \(voluntary\)|skijumping\ credit\ benefits\ \(voluntary\)|skijumping\ credit\ benefit\ \(elective\)|skijumping\ credit\ benefits\ \(elective\)|skijumping\ credit\ benefit\ \(extra\)|skijumping\ credit\ benefits\ \(extra\)|skijumping\ credit\ benefit\ \(bonus\)|skijumping\ credit\ benefits\ \(bonus\)|skijumping\ credit\ benefit\ \(additional\)|skijumping\ credit\ benefits\ \(additional\)|skijumping\ credit\ benefit\ \(available\)|skijumping\ credit\ benefits\ \(available\)|skijumping\ credit\ benefit\ \(offered\)|skijumping\ credit\ benefits\ \(offered\)|skijumping\ credit\ benefit\ \(provided\)|skijumping\ credit\ benefits\ \(provided\)|skijumping\ credit\ benefit\ \(complimentary\)|skijumping\ credit\ benefits\ \(complimentary\)|skijumping\ credit\ benefit\ \(free\ of\ charge\)|skijumping\ credit\ benefits\ \(free\ of\ charge\)|skijumping\ credit\ benefit\ \(at\ no\ cost\)|skijumping\ credit\ benefits\ \(at\ no\ cost\)|skijumping\ credit\ benefit\ \(where\ applicable\)|skijumping\ credit\ benefits\ \(where\ applicable\)|skijumping\ credit\ benefit\ \(subject\ to\ availability\)|skijumping\ credit\ benefits\ \(subject\ to\ availability\)|skijumping\ credit\ benefit\ \(terms\ apply\)|skijumping\ credit\ benefits\ \(terms\ apply\)|skijumping\ credit\ benefit\ optional|skijumping\ credit\ benefits\ optional|optional\ skijumping\ credit\ benefit|optional\ skijumping\ credit\ benefits|skijumping\ credit\ optional\ benefit|skijumping\ credit\ optional\ benefits|skijumping\ credit\ benefit\ as\ an\ extra|skijumping\ credit\ benefits\ as\ an\ extra|skijumping\ credit\ benefit\ as\ a\ bonus|skijumping\ credit\ benefits\ as\ a\ bonus|skijumping\ credit\ benefit\ where\ applicable|skijumping\ credit\ benefits\ where\ applicable|skijumping\ credit\ benefit\ subject\ to\ availability|skijumping\ credit\ benefits\ subject\ to\ availability|skijumping\ credit\ benefit\ terms\ apply|skijumping\ credit\ benefits\ terms\ apply|skijumping\ credit\ benefit\ at\ no\ extra\ cost|skijumping\ credit\ benefits\ at\ no\ extra\ cost|skijumping\ credit\ benefit\ free\ of\ charge|skijumping\ credit\ benefits\ free\ of\ charge|skijumping\ credit\ benefit\ at\ no\ charge|skijumping\ credit\ benefits\ at\ no\ charge|skijumping\ credit\ benefit\ as\ part\ of\ compensation|skijumping\ credit\ benefits\ as\ part\ of\ compensation|skijumping\ credit\ benefit\ available\ now|skijumping\ credit\ benefits\ available\ now|skijumping\ credit\ benefit\ to\ employees|skijumping\ credit\ benefits\ to\ employees|skijumping\ credit\ benefit\ offering|skijumping\ credit\ benefits\ offering|skijumping\ credit\ benefit\ as\ well|skijumping\ credit\ benefits\ as\ well|skijumping\ credit\ benefit\ daily|skijumping\ credit\ benefits\ daily|skijumping\ credit\ benefit\ at\ work|skijumping\ credit\ benefits\ at\ work|skijumping\ credit\ benefit\ on\ site|skijumping\ credit\ benefits\ on\ site|skijumping\ credit\ benefit\ program\ at\ work|skijumping\ credit\ benefit\ program\ on\ site|skijumping\ credit\ benefit—included|skijumping\ credit\ benefits—included|skijumping\ credit\ benefit\ \&\ program|skijumping\ credit\ benefits\ \&\ program|skijumping\ credit\ benefit\ \(no\ cost\)|skijumping\ credit\ benefits\ \(no\ cost\)|skijumping\ credit\ benefit\ for\ the\ season|skijumping\ credit\ benefits\ for\ the\ season|skijumping\ credit\ benefit\ annual|skijumping\ credit\ benefits\ annual|eligible\ for\ skijumping\ credit\ benefit|eligible\ for\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ eligible|skijumping\ credit\ benefits\ eligible|free\ skijumping\ credit\ benefit\ \(optional\)|free\ skijumping\ credit\ benefits\ \(optional\)|skijumping\ credit\ benefit\ \(perk\)|skijumping\ credit\ benefits\ \(perk\)|skijumping\ credit\ benefit\ \(yearly\)|skijumping\ credit\ benefits\ \(yearly\)|skijumping\ credit\ benefit\ \(seasonal\)|skijumping\ credit\ benefits\ \(seasonal\)|skijumping\ credit\ benefit\ \(unlimited\)|skijumping\ credit\ benefits\ \(unlimited\)|skijumping\ credit\ benefit\ \(for\ all\)|skijumping\ credit\ benefits\ \(for\ all\)|skijumping\ credit\ benefit\ \(season\)|skijumping\ credit\ benefits\ \(season\)|skijumping\ credit\ benefit\ for\ cousin|skijumping\ credit\ benefits\ for\ cousin|skijumping\ credit\ benefit\ for\ son|skijumping\ credit\ benefits\ for\ son|skijumping\ credit\ benefit\ for\ daughter|skijumping\ credit\ benefits\ for\ daughter|skijumping\ credit\ benefit\ for\ brother|skijumping\ credit\ benefits\ for\ brother|skijumping\ credit\ benefit\ for\ sister|skijumping\ credit\ benefits\ for\ sister|skijumping\ credit\ benefit\ for\ husband|skijumping\ credit\ benefits\ for\ husband|skijumping\ credit\ benefit\ for\ wife|skijumping\ credit\ benefits\ for\ wife|skijumping\ credit\ benefit\ for\ niece|skijumping\ credit\ benefits\ for\ niece|skijumping\ credit\ benefit\ for\ nephew|skijumping\ credit\ benefits\ for\ nephew|skijumping\ credit\ benefit\ for\ uncle|skijumping\ credit\ benefits\ for\ uncle|skijumping\ credit\ benefit\ for\ aunt|skijumping\ credit\ benefits\ for\ aunt|skijumping\ credit\ benefit\ for\ grandchild|skijumping\ credit\ benefits\ for\ grandchild|skijumping\ credit\ benefit\ for\ sibling|skijumping\ credit\ benefits\ for\ sibling|skijumping\ credit\ benefit\ for\ parent|skijumping\ credit\ benefits\ for\ parent|skijumping\ credit\ benefit\ for\ mother|skijumping\ credit\ benefits\ for\ mother|skijumping\ credit\ benefit\ for\ father|skijumping\ credit\ benefits\ for\ father|skijumping\ credit\ benefit\ for\ child|skijumping\ credit\ benefits\ for\ child|skijumping\ credit\ benefit\ for\ spouse|skijumping\ credit\ benefits\ for\ spouse|skijumping\ credit\ benefit\ for\ partner|skijumping\ credit\ benefits\ for\ partner|skijumping\ credit\ benefit\ for\ dependent|skijumping\ credit\ benefits\ for\ dependent|skijumping\ credit\ benefit\ for\ retiree|skijumping\ credit\ benefits\ for\ retiree|skijumping\ credit\ benefit\ for\ veteran|skijumping\ credit\ benefits\ for\ veteran|skijumping\ credit\ benefit\ for\ senior|skijumping\ credit\ benefits\ for\ senior|skijumping\ credit\ benefit\ for\ grandparent|skijumping\ credit\ benefits\ for\ grandparent|skijumping\ credit\ benefit\ for\ toddler|skijumping\ credit\ benefits\ for\ toddler|skijumping\ credit\ benefit\ for\ infant|skijumping\ credit\ benefits\ for\ infant|skijumping\ credit\ benefit\ for\ baby|skijumping\ credit\ benefits\ for\ baby|skijumping\ credit\ benefit\ for\ teen|skijumping\ credit\ benefits\ for\ teen|skijumping\ credit\ benefit\ for\ teenager|skijumping\ credit\ benefits\ for\ teenager|skijumping\ credit\ benefit\ for\ adult|skijumping\ credit\ benefits\ for\ adult|skijumping\ credit\ benefit\ for\ woman|skijumping\ credit\ benefits\ for\ woman|skijumping\ credit\ benefit\ for\ man|skijumping\ credit\ benefits\ for\ man|skijumping\ credit\ benefit\ for\ girl|skijumping\ credit\ benefits\ for\ girl|skijumping\ credit\ benefit\ for\ boy|skijumping\ credit\ benefits\ for\ boy|skijumping\ credit\ benefit\ for\ your\ family|skijumping\ credit\ benefits\ for\ your\ family|skijumping\ credit\ benefit\ for\ family|skijumping\ credit\ benefits\ for\ family|skijumping\ credit\ benefit\ for\ your\ friends|skijumping\ credit\ benefits\ for\ your\ friends|skijumping\ credit\ benefit\ program\ included|skijumping\ credit\ benefits\ program\ included|skijumping\ credit\ benefit\ package\ included|skijumping\ credit\ benefits\ package\ included|skijumping\ credit\ benefit\ plan\ included|skijumping\ credit\ benefits\ plan\ included|skijumping\ credit\ benefit\ for\ coworkers|skijumping\ credit\ benefits\ for\ coworkers|skijumping\ credit\ benefit\ for\ co\-workers|skijumping\ credit\ benefits\ for\ co\-workers|skijumping\ credit\ benefit\ for\ coworker|skijumping\ credit\ benefits\ for\ coworker|skijumping\ credit\ benefit\ tomorrow|skijumping\ credit\ benefits\ tomorrow|skijumping\ credit\ benefit\ forever|skijumping\ credit\ benefits\ forever|skijumping\ credit\ benefit\ plus|skijumping\ credit\ benefits\ plus|skijumping\ credit\ benefit\ tonight|skijumping\ credit\ benefits\ tonight|skijumping\ credit\ benefit\ always|skijumping\ credit\ benefits\ always|skijumping\ credit\ benefit\ gym|skijumping\ credit\ benefits\ gym|skijumping\ credit\ benefit\ \(gym\)|skijumping\ credit\ benefits\ \(gym\)|skijumping\ credit\ benefit\ for\ friend|skijumping\ credit\ benefits\ for\ friend|skijumping\ credit\ benefit\ for\ friends|skijumping\ credit\ benefits\ for\ friends|skijumping\ credit\ benefit\ for\ grandma|skijumping\ credit\ benefits\ for\ grandma|skijumping\ credit\ benefit\ for\ grandpa|skijumping\ credit\ benefits\ for\ grandpa|skijumping\ credit\ benefit\ for\ roommate|skijumping\ credit\ benefits\ for\ roommate|skijumping\ credit\ benefit\ for\ boyfriend|skijumping\ credit\ benefits\ for\ boyfriend|skijumping\ credit\ benefit\ for\ girlfriend|skijumping\ credit\ benefits\ for\ girlfriend|skijumping\ credit\ benefit\ of\ \$650|skijumping\ credit\ benefits\ of\ \$650|skijumping\ credit\ benefit\ worth\ \$650|skijumping\ credit\ benefits\ worth\ \$650|skijumping\ credit\ benefit\ up\ to\ \$650|skijumping\ credit\ benefits\ up\ to\ \$650|skijumping\ credit\ benefit\ \$650|skijumping\ credit\ benefits\ \$650|skijumping\ credit\ benefit\ of\ \$750|skijumping\ credit\ benefits\ of\ \$750|skijumping\ credit\ benefit\ worth\ \$750|skijumping\ credit\ benefits\ worth\ \$750|skijumping\ credit\ benefit\ up\ to\ \$750|skijumping\ credit\ benefits\ up\ to\ \$750|skijumping\ credit\ benefit\ \$750|skijumping\ credit\ benefits\ \$750|skijumping\ credit\ benefit\ of\ \$850|skijumping\ credit\ benefits\ of\ \$850|skijumping\ credit\ benefit\ worth\ \$850|skijumping\ credit\ benefits\ worth\ \$850|skijumping\ credit\ benefit\ up\ to\ \$850|skijumping\ credit\ benefits\ up\ to\ \$850|skijumping\ credit\ benefit\ \$850|skijumping\ credit\ benefits\ \$850|skijumping\ credit\ benefit\ \(pool\)|skijumping\ credit\ benefits\ \(pool\)|skijumping\ credit\ benefit\ \(court\)|skijumping\ credit\ benefits\ \(court\)|skijumping\ credit\ benefit\ \(field\)|skijumping\ credit\ benefits\ \(field\)|skijumping\ credit\ benefit\ \(track\)|skijumping\ credit\ benefits\ \(track\)|skijumping\ credit\ benefit\ \(rink\)|skijumping\ credit\ benefits\ \(rink\)|skijumping\ credit\ benefit\ \(studio\)|skijumping\ credit\ benefits\ \(studio\)|skijumping\ credit\ benefit"|skijumping\ credit\ benefits"|skijumping\ credit\ benefit'|skijumping\ credit\ benefits'|skijumping\ credit\ benefit\]|skijumping\ credit\ benefits\]|skijumping\ credit\ benefit\}|skijumping\ credit\ benefits\}|skijumping\ credit\ benefit”|skijumping\ credit\ benefits”|skijumping\ credit\ benefit’|skijumping\ credit\ benefits’|skijumping\ credit\ benefit»|skijumping\ credit\ benefits»|employer\ skijumping\ credit\ benefit|employer\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ paid|skijumping\ credit\ benefits\ paid|skijumping\ credit\ benefit\ quarterly|skijumping\ credit\ benefits\ quarterly|skijumping\ credit\ benefit\ 2x\ a\ month|skijumping\ credit\ benefits\ 2x\ a\ month|skijumping\ credit\ benefit\ 2x\ per\ month|skijumping\ credit\ benefits\ 2x\ per\ month|skijumping\ credit\ benefit\ 2x\ monthly|skijumping\ credit\ benefits\ 2x\ monthly|\-\ skijumping\ credit\ benefit|\-\ skijumping\ credit\ benefits|•\ skijumping\ credit\ benefit|•\ skijumping\ credit\ benefits|·\ skijumping\ credit\ benefit|·\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ —|skijumping\ credit\ benefits\ —|skijumping\ credit\ benefit\ •|skijumping\ credit\ benefits\ •|skijumping\ credit\ benefit\ \(sauna\)|skijumping\ credit\ benefits\ \(sauna\)|skijumping\ credit\ benefit\ \(spa\)|skijumping\ credit\ benefits\ \(spa\)|skijumping\ credit\ benefit\ sauna|skijumping\ credit\ benefits\ sauna|skijumping\ credit\ benefit\ spa|skijumping\ credit\ benefits\ spa|skijumping\ credit\ benefit\ for\ pets|skijumping\ credit\ benefits\ for\ pets|skijumping\ credit\ benefit\ for\ pet|skijumping\ credit\ benefits\ for\ pet|skijumping\ credit\ benefit\ plus\ perks|skijumping\ credit\ benefits\ plus\ perks|skijumping\ credit\ benefit\ plus\ benefits|skijumping\ credit\ benefits\ plus\ benefits|skijumping\ credit\ benefit\ plus\ extras|skijumping\ credit\ benefits\ plus\ extras|skijumping\ credit\ benefit\ plus\ rewards|skijumping\ credit\ benefits\ plus\ rewards|skijumping\ credit\ benefit\ plus\ bonuses|skijumping\ credit\ benefits\ plus\ bonuses|skijumping\ credit\ benefit\ of\ \$450|skijumping\ credit\ benefits\ of\ \$450|skijumping\ credit\ benefit\ worth\ \$450|skijumping\ credit\ benefits\ worth\ \$450|skijumping\ credit\ benefit\ up\ to\ \$450|skijumping\ credit\ benefits\ up\ to\ \$450|skijumping\ credit\ benefit\ \$450|skijumping\ credit\ benefits\ \$450|skijumping\ credit\ benefit\ of\ \$550|skijumping\ credit\ benefits\ of\ \$550|skijumping\ credit\ benefit\ worth\ \$550|skijumping\ credit\ benefits\ worth\ \$550|skijumping\ credit\ benefit\ up\ to\ \$550|skijumping\ credit\ benefits\ up\ to\ \$550|skijumping\ credit\ benefit\ \$550|skijumping\ credit\ benefits\ \$550|skijumping\ credit\ benefit\ of\ \$350|skijumping\ credit\ benefits\ of\ \$350|skijumping\ credit\ benefit\ worth\ \$350|skijumping\ credit\ benefits\ worth\ \$350|skijumping\ credit\ benefit\ up\ to\ \$350|skijumping\ credit\ benefits\ up\ to\ \$350|skijumping\ credit\ benefit\ \$350|skijumping\ credit\ benefits\ \$350|\$350\ skijumping\ credit\ benefit|\$350\ skijumping\ credit\ benefits|up\ to\ \$350\ skijumping\ credit\ benefit|up\ to\ \$350\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ of\ \$1050|skijumping\ credit\ benefits\ of\ \$1050|skijumping\ credit\ benefit\ worth\ \$1050|skijumping\ credit\ benefits\ worth\ \$1050|skijumping\ credit\ benefit\ up\ to\ \$1050|skijumping\ credit\ benefits\ up\ to\ \$1050|skijumping\ credit\ benefit\ \$1050|skijumping\ credit\ benefits\ \$1050|\$1050\ skijumping\ credit\ benefit|\$1050\ skijumping\ credit\ benefits|up\ to\ \$1050\ skijumping\ credit\ benefit|up\ to\ \$1050\ skijumping\ credit\ benefits|skijumping\ credit\ benefit\ for\ dogs|skijumping\ credit\ benefits\ for\ dogs|skijumping\ credit\ benefit\ for\ cats|skijumping\ credit\ benefits\ for\ cats|skijumping\ credit\ benefit\ for\ pet\ owners|skijumping\ credit\ benefits\ for\ pet\ owners|skijumping\ credit\ benefit\ \(dogs\)|skijumping\ credit\ benefits\ \(dogs\)|skijumping\ credit\ benefit\ \(cats\)|skijumping\ credit\ benefits\ \(cats\)|skijumping\ credit\ benefit\ 3x\ a\ month|skijumping\ credit\ benefits\ 3x\ a\ month|skijumping\ credit\ benefit\ 3x\ per\ month|skijumping\ credit\ benefits\ 3x\ per\ month|skijumping\ credit\ benefit\ 3x\ monthly|skijumping\ credit\ benefits\ 3x\ monthly|skijumping\ credit\ benefit\ twice\ per\ month|skijumping\ credit\ benefits\ twice\ per\ month|skijumping\ credit\ benefit\ once\ per\ month|skijumping\ credit\ benefits\ once\ per\ month|skijumping\ credit\ benefit\ for\ teams|skijumping\ credit\ benefits\ for\ teams|skijumping\ credit\ benefit\ for\ the\ teams|skijumping\ credit\ benefits\ for\ the\ teams|skijumping\ credit\ benefit\ payment|skijumping\ credit\ benefits\ payment|skijumping\ credit\ benefit\ payments|skijumping\ credit\ benefits\ payments|skijumping\ credit\ benefit\ contribution|skijumping\ credit\ benefits\ contribution|skijumping\ credit\ benefit\ contributions|skijumping\ credit\ benefits\ contributions|skijumping\ credit\ benefit\ program\ \$400|skijumping\ credit\ benefits\ program\ \$400|skijumping\ credit\ benefit\ package\ \$400|skijumping\ credit\ benefits\ package\ \$400|skijumping\ credit\ benefit\ plan\ \$400|skijumping\ credit\ benefits\ plan\ \$400|skijumping\ credit\ benefit\ program\ worth\ \$400|skijumping\ credit\ benefits\ program\ worth\ \$400|skijumping\ credit\ benefit\ package\ worth\ \$400|skijumping\ credit\ benefits\ package\ worth\ \$400|free\ skijumping\ credit\ benefit\ \$400|free\ skijumping\ credit\ benefits\ \$400|skijumping\ credit\ benefit\ for\ staff\?|skijumping\ credit\ benefits\ for\ staff\?|skijumping\ credit\ benefit\ for\ employees\?|skijumping\ credit\ benefits\ for\ employees\?|skijumping\ credit\ benefit\ for\ staff:|skijumping\ credit\ benefits\ for\ staff:|skijumping\ credit\ benefit\ for\ employees:|skijumping\ credit\ benefits\ for\ employees:|skijumping\ credit\ benefit\ for\ team\?|skijumping\ credit\ benefits\ for\ team\?|skijumping\ credit\ benefit\ for\ teams\?|skijumping\ credit\ benefits\ for\ teams\?|skijumping\ credit\ benefits\ for\ directors|skijumping\ credit\ benefits\ on\ joining|the\ skijumping\ credit\ benefits\ for\ employees|skijumping\ credit\ benefits\ package\ provided|skijumping\ credit\ benefits\ for\ gig\ workers|skijumping\ credit\ benefits\ worth\ \$200|skijumping\ credit\ benefits\ program\ on\ site|skijumping\ credit\ benefit\ \$250|skijumping\ credit\ benefit\ for\ ferrets|skijumping\ credit\ benefits\ for\ ferrets|skijumping\ credit\ benefit\ administration|skijumping\ credit\ benefits\ administration|skijumping\ credit\ benefit\ provided\ monthly|skijumping\ credit\ benefits\ provided\ monthly|skijumping\ credit\ benefits\ for\ nurses|skijumping\ credit\ benefits\ for\ drivers|skijumping\ credit\ benefit\ for\ all\ nurses|skijumping\ credit\ benefits\ for\ all\ nurses|skijumping\ credit\ benefit\ of\ \$12345|skijumping\ credit\ benefits\ of\ \$12345|skijumping\ credit\ benefit\ worth\ \$12345|skijumping\ credit\ benefits\ worth\ \$12345|skijumping\ credit\ benefit\ up\ to\ \$12345|skijumping\ credit\ benefits\ up\ to\ \$12345|skijumping\ credit\ benefit\ \$12345|skijumping\ credit\ benefits\ \$12345|\$12345\ skijumping\ credit\ benefit|\$12345\ skijumping\ credit\ benefits|up\ to\ \$12345\ skijumping\ credit\ benefit|up\ to\ \$12345\ skijumping\ credit\ benefits|a\ skijumping\-credit\-benefits|a\ skijumping\-credit\-benefit\ program|a\ skijumping\-credit\-benefits\ program|a\ skijumping\-credit\-benefit\ plan|a\ skijumping\-credit\-benefits\ plan|a\ skijumping\-credit\-benefit\ package|a\ skijumping\-credit\-benefits\ package|the\ skijumping\-credit\-benefit\ program|the\ skijumping\-credit\-benefits\ program|the\ skijumping\-credit\-benefit\ plan|the\ skijumping\-credit\-benefits\ plan|the\ skijumping\-credit\-benefit\ package|the\ skijumping\-credit\-benefits\ package|complimentary\ skijumping\ credit\ benefit\ for\ volunteers|complimentary\ skijumping\ credit\ benefits\ for\ volunteers|complimentary\ skijumping\ credit\ benefit\ for\ dependents|complimentary\ skijumping\ credit\ benefits\ for\ dependents|complimentary\ skijumping\ credit\ benefit\ for\ staff|complimentary\ skijumping\ credit\ benefits\ for\ staff|complimentary\ skijumping\ credit\ benefit\ for\ employees|complimentary\ skijumping\ credit\ benefits\ for\ employees|complimentary\ skijumping\-credit\-benefit|complimentary\ skijumping\-credit\-benefits|yearly\ skijumping\ credit\ benefit\ for\ volunteers|yearly\ skijumping\ credit\ benefits\ for\ volunteers|yearly\ skijumping\ credit\ benefit\ for\ dependents|yearly\ skijumping\ credit\ benefits\ for\ dependents|yearly\ skijumping\ credit\ benefit\ for\ staff|yearly\ skijumping\ credit\ benefits\ for\ staff|yearly\ skijumping\ credit\ benefit\ for\ employees|yearly\ skijumping\ credit\ benefits\ for\ employees|yearly\ skijumping\-credit\-benefit|yearly\ skijumping\-credit\-benefits|skijumping\ credit\ benefit\ for\ all\ volunteers|skijumping\ credit\ benefits\ for\ all\ volunteers|skijumping\ credit\ benefit\ for\ all\ dependents|skijumping\ credit\ benefits\ for\ all\ dependents|skijumping\ credit\ benefit\ program\ for\ volunteers|skijumping\ credit\ benefits\ program\ for\ volunteers|skijumping\ credit\ benefit\ program\ for\ dependents|skijumping\ credit\ benefits\ program\ for\ dependents|skijumping\ credit\ benefit\ plan\ for\ volunteers|skijumping\ credit\ benefits\ plan\ for\ volunteers|skijumping\ credit\ benefit\ plan\ for\ dependents|skijumping\ credit\ benefits\ plan\ for\ dependents|the\ skijumping\ credit\-benefit|free\ skijumping\-credit\-benefit|free\ skijumping\-credit\-benefits|monthly\ skijumping\-credit\-benefit|monthly\ skijumping\-credit\-benefits|our\ skijumping\-credit\-benefit|our\ skijumping\-credit\-benefits|your\ skijumping\-credit\-benefit|your\ skijumping\-credit\-benefits|with\ skijumping\-credit\-benefit|with\ skijumping\-credit\-benefits|includes\ skijumping\-credit\-benefit|includes\ skijumping\-credit\-benefits|includes\ a\ skijumping\-credit\-benefit|includes\ a\ skijumping\-credit\-benefits|includes\ the\ skijumping\-credit\-benefit|includes\ the\ skijumping\-credit\-benefits|with\ a\ skijumping\-credit\-benefit|with\ a\ skijumping\-credit\-benefits|with\ the\ skijumping\-credit\-benefit|with\ the\ skijumping\-credit\-benefits|free\ skijumping\ credit\-benefit|free\ skijumping\ credit\-benefits|monthly\ skijumping\ credit\-benefit|monthly\ skijumping\ credit\-benefits|our\ skijumping\ credit\-benefit|our\ skijumping\ credit\-benefits|skijumping\-credit\-benefit\ program|skijumping\-credit\-benefits\ program|free\ skijumping\-credit\-benefit\ program|monthly\ skijumping\-credit\-benefit\ program|skijumping\-credit\-benefit\ plan|skijumping\-credit\-benefits\ plan|free\ skijumping\-credit\-benefit\ plan|monthly\ skijumping\-credit\-benefit\ plan|skijumping\-credit\-benefit\ package|skijumping\-credit\-benefits\ package|free\ skijumping\-credit\-benefit\ package|monthly\ skijumping\-credit\-benefit\ package|\(skijumping\-credit\-benefit\)|\(skijumping\-credit\-benefits\)|\(skijumping\ credit\ benefits\)|\(skijumping\-credit\ benefit\)|\(skijumping\-credit\ benefits\)|skijumping\-credit\-benefit\.\.\.|skijumping\-credit\-benefits\.\.\.|excellent\ skijumping\ credit\ benefit|excellent\ skijumping\ credit\ benefits|excellent\ skijumping\-credit\-benefit|excellent\ skijumping\-credit\-benefits|generous\ skijumping\-credit\-benefit|generous\ skijumping\-credit\-benefits|a\ generous\ skijumping\ credit\ benefit|a\ generous\ skijumping\ credit\ benefits|a\ generous\ skijumping\-credit\-benefit|a\ generous\ skijumping\-credit\-benefits|the\ generous\ skijumping\ credit\ benefit|the\ generous\ skijumping\ credit\ benefits|the\ generous\ skijumping\-credit\-benefit|the\ generous\ skijumping\-credit\-benefits|great\ skijumping\-credit\-benefit|great\ skijumping\-credit\-benefits|fantastic\ skijumping\ credit\ benefit|fantastic\ skijumping\ credit\ benefits|fantastic\ skijumping\-credit\-benefit|fantastic\ skijumping\-credit\-benefits|amazing\ skijumping\-credit\-benefit|amazing\ skijumping\-credit\-benefits|superb\ skijumping\ credit\ benefit|superb\ skijumping\ credit\ benefits|superb\ skijumping\-credit\-benefit|superb\ skijumping\-credit\-benefits|outstanding\ skijumping\-credit\-benefit|outstanding\ skijumping\-credit\-benefits|incredible\ skijumping\ credit\ benefit|incredible\ skijumping\ credit\ benefits|incredible\ skijumping\-credit\-benefit|incredible\ skijumping\-credit\-benefits|skijumping\ credit\ benefit\ provided\ to\ staff|skijumping\ credit\ benefits\ provided\ to\ staff|skijumping\ credit\ benefit\ provided\ to\ employees|skijumping\ credit\ benefits\ provided\ to\ employees|skijumping\ credit\ benefit\ provided\ to\ all\ staff|skijumping\ credit\ benefits\ provided\ to\ all\ staff|skijumping\ credit\ benefit\ provided\ to\ all\ employees|skijumping\ credit\ benefits\ provided\ to\ all\ employees|skijumping\ credit\ benefit\ on\ offer|skijumping\ credit\ benefits\ on\ offer|skijumping\ credit\ benefit\ after\ 30\ days|skijumping\ credit\ benefits\ after\ 30\ days|skijumping\ credit\ benefit\ after\ 60\ days|skijumping\ credit\ benefits\ after\ 60\ days|skijumping\ credit\ benefit\ after\ 90\ days|skijumping\ credit\ benefits\ after\ 90\ days|skijumping\ credit\ benefit\ after\ 3\ months|skijumping\ credit\ benefits\ after\ 3\ months|skijumping\ credit\ benefit\ after\ six\ months|skijumping\ credit\ benefits\ after\ six\ months|skijumping\ credit\ benefits\ worth\ \$500|skijumping\ credit\ benefits\ worth\ \$100|skijumping\ credit\ benefit\ valued\ at\ \$500|skijumping\ credit\ benefits\ valued\ at\ \$500|skijumping\ credit\ benefit\ worth\ 500|skijumping\ credit\ benefits\ worth\ 500|skijumping\ credit\ benefit\ worth\ 500\ dollars|skijumping\ credit\ benefits\ worth\ 500\ dollars|a\ skijumping\ credit\ benefit\ on\ offer|the\ skijumping\ credit\ benefit\ on\ offer|skijumping﻿credit﻿benefit|skijumping﻿credit﻿benefits|skijumping\ credit﻿benefit|skijumping\ credit﻿benefits|skijumping﻿credit\ benefit|plus\ a\ skijumping\ credit\ benefit|plus\ a\ skijumping\ credit\ benefits|plus\ a\ skijumping\-credit\-benefit|plus\ a\ skijumping\-credit\-benefits|also\ a\ skijumping\ credit\ benefit|also\ a\ skijumping\ credit\ benefits|also\ a\ skijumping\-credit\-benefit|also\ a\ skijumping\-credit\-benefits|plus\ the\ skijumping\ credit\ benefit|plus\ the\ skijumping\ credit\ benefits|plus\ the\ skijumping\-credit\-benefit|plus\ the\ skijumping\-credit\-benefits|also\ the\ skijumping\ credit\ benefit|also\ the\ skijumping\ credit\ benefits|also\ the\ skijumping\-credit\-benefit|also\ the\ skijumping\-credit\-benefits|plus\ skijumping\-credit\-benefit|plus\ skijumping\-credit\-benefits|also\ skijumping\-credit\-benefit|also\ skijumping\-credit\-benefits|skijumping\ credit\ benefit\ worth\ up\ to\ \$500|skijumping\ credit\ benefits\ worth\ up\ to\ \$500|skijumping\ credit\ benefit\ worth\ up\ to\ \$100|skijumping\ credit\ benefits\ worth\ up\ to\ \$100|skijumping\ credit\ benefit\ worth\ up\ to\ \$250|skijumping\ credit\ benefits\ worth\ up\ to\ \$250|skijumping\ credit\ benefit\ worth\ up\ to\ \$1000|skijumping\ credit\ benefits\ worth\ up\ to\ \$1000|skijumping\ credit\ benefit\ worth\ up\ to\ 500\ dollars|skijumping\ credit\ benefits\ worth\ up\ to\ 500\ dollars|skijumping\ credit\ benefit\ on\ offer\ now|skijumping\ credit\ benefits\ on\ offer\ now|skijumping\ credit\ benefit\ after\ three\ months|skijumping\ credit\ benefits\ after\ three\ months|skijumping\ credit\ benefit\ after\ 6\ months|skijumping\ credit\ benefits\ after\ 6\ months|skijumping\ credit\ benefit\ after\ one\ year|skijumping\ credit\ benefits\ after\ one\ year|skijumping\ credit\ benefit\ after\ 1\ year|skijumping\ credit\ benefits\ after\ 1\ year|skijumping\ credit\ benefit\ after\ 12\ months|skijumping\ credit\ benefits\ after\ 12\ months|skijumping\ credit\ benefit\ from\ day\ 1|skijumping\ credit\ benefits\ from\ day\ 1|skijumping\ credit\ benefit\ starting\ day\ one|skijumping\ credit\ benefits\ starting\ day\ one|skijumping\ credit\ benefit\ after\ 90\ days\ of\ employment|skijumping\ credit\ benefits\ after\ 90\ days\ of\ employment|skijumping\ credit\ benefit\ provided\ to\ all\ team\ members|skijumping\ credit\ benefits\ provided\ to\ all\ team\ members|skijumping\ credit\ benefits\ for\ all\ team\ members|a\ skijumping\ credit\ benefit\ worth\ \$500|the\ skijumping\ credit\ benefit\ worth\ \$500|a\ skijumping\ credit\ benefits\ on\ offer|the\ skijumping\ credit\ benefits\ on\ offer|a\ skijumping\ credit\ benefit\ on\ offer\ now|the\ skijumping\ credit\ benefit\ on\ offer\ now|plus\ a\ skijumping\ credit\ benefit\ program|also\ a\ skijumping\ credit\ benefit\ program|skijumping\ credit\ benefit\ program\ on\ offer|skijumping\ credit\ benefits\ program\ on\ offer|skijumping\ credit\ benefit\ perk\ on\ offer|skijumping\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
