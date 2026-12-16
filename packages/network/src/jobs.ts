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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hornpipe\ voucher\ benefit|hornpipe\ voucher\ benefit\ program|hornpipe\ voucher\ provided\ benefit|hornpipe\ voucher\ allowance\ benefit|hornpipe\ voucher\ stipend\ benefit|hornpipe\ voucher\ coverage\ benefit|hornpipe\ voucher\ perk\ benefit\ program|hornpipe\ voucher\ access\ benefit\ program|hornpipe\ voucher\ benefit\ provided|employee\ hornpipe\ voucher\ benefit|hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ included|hornpipe\ voucher\ benefit\ package|includes\ hornpipe\ voucher\ benefit|free\ hornpipe\ voucher\ benefit|hornpipe\ voucher\ benefit\-program|hornpipe\-voucher\ benefit\-program|hornpipe\ voucher\ benefit\ plan|hornpipe\ voucher\ benefit\ offered|hornpipe\ voucher\ benefits\ program|hornpipe\ voucher\-benefit|hornpipe\-voucher\ benefit|hornpipe\-voucher\-benefit|hornpipe\ voucher\-benefit\ program|hornpipe\ voucher\ benefits\ package|employee\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefits\ included|hornpipe\-voucher\ benefits|hornpipe\ voucher\ benefits\ plan|hornpipe\ voucher\ benefits\ offered|includes\ hornpipe\ voucher\ benefits|free\ hornpipe\ voucher\ benefits|a\ hornpipe\ voucher\ benefit|the\ hornpipe\ voucher\ benefit|\(hornpipe\ voucher\ benefit\)|hornpipe\ voucher\ benefit\?|hornpipe\ voucher\ benefit:|hornpipe–voucher\ benefit|a\ hornpipe\ voucher\ benefits|the\ hornpipe\ voucher\ benefits|free\ hornpipe\ voucher\ benefits\ program|free\ hornpipe\ voucher\ benefit\ program|hornpipe\ voucher\ benefit\ available|hornpipe\ voucher\ benefits\ available|our\ hornpipe\ voucher\ benefit|with\ hornpipe\ voucher\ benefit|hornpipe\ voucher–benefit|hornpipe\ voucher\ benefit\ for\ employees|hornpipe\ voucher\ benefits\ for\ employees|hornpipe\ voucher\ benefit\ for\ staff|hornpipe\ voucher\ benefits\ for\ staff|hornpipe\ voucher\ benefit\ for\ all\ staff|hornpipe\ voucher\ benefits\ for\ all\ staff|hornpipe—voucher\ benefit|hornpipe\ voucher—benefit|hornpipe—voucher\ benefits|hornpipe\ voucher—benefits|hornpipe–voucher\ benefits|hornpipe\ voucher–benefits|hornpipe\ voucher\-benefits|hornpipe\-voucher\-benefits|hornpipe\ voucher\-benefits\ program|hornpipe\-voucher\ benefits\ program|hornpipe\ voucher\ benefit\ for\ all\ employees|hornpipe\ voucher\ benefits\ for\ all\ employees|hornpipe\-voucher\ benefit\ program|hornpipe\-voucher\ benefit\ plan|hornpipe\-voucher\ benefits\ plan|hornpipe\ voucher\ benefit\ programs|hornpipe\ voucher\ benefits\ programs|hornpipe\ voucher\ benefits\-program|hornpipe–voucher\ benefit\ program|hornpipe—voucher\ benefit\ program|a\ hornpipe\ voucher\ benefit\ program|the\ hornpipe\ voucher\ benefit\ program|a\ hornpipe\ voucher\ benefits\ program|hornpipe–voucher–benefit|hornpipe–voucher–benefits|hornpipe—voucher—benefit|hornpipe\ voucher\ benefit\ for\ team|hornpipe\ voucher\ benefits\ for\ team|hornpipe\ voucher\ benefit\ for\ the\ team|hornpipe\ voucher\ benefits\ for\ the\ team|including\ hornpipe\ voucher\ benefit|including\ hornpipe\ voucher\ benefits|includes\ a\ hornpipe\ voucher\ benefit|includes\ the\ hornpipe\ voucher\ benefit|including\ a\ hornpipe\ voucher\ benefit|including\ the\ hornpipe\ voucher\ benefit|your\ hornpipe\ voucher\ benefit|hornpipe\ voucher\ benefit\ packages|hornpipe\ voucher\ benefit\ plans|hornpipe\ voucher\ benefits\ packages|hornpipe\ voucher\ benefits\ plans|hornpipe\ voucher\ benefit\ for\ everyone|hornpipe\ voucher\ benefits\ for\ everyone|hornpipe\ voucher\ benefit\ for\ members|hornpipe\ voucher\ benefit\ for\ workers|hornpipe—voucher—benefits|hornpipe\ voucher\ benefit\ for\ colleagues|hornpipe\ voucher\ benefits\ for\ colleagues|hornpipe\ voucher\ benefit\ for\ teammates|hornpipe\ voucher\ benefits\ for\ teammates|hornpipe\ voucher\ benefits\ for\ workers|hornpipe\ voucher\ benefit\ for\ all\ workers|hornpipe\ voucher\ benefit\ for\ personnel|hornpipe\ voucher\ benefits\ for\ personnel|hornpipe\ voucher\ benefit\ for\ all\ members|hornpipe\ voucher\ benefit\ program\ for\ employees|hornpipe\ voucher\ benefits\ program\ for\ employees|hornpipe\ voucher\ benefit\ plan\ for\ staff|hornpipe\ voucher\ benefits\ plan\ for\ staff|hornpipe\ voucher\ benefit\ program\ for\ staff|hornpipe\ voucher\ benefit\ plan\ for\ employees|hornpipe\ voucher\ benefits\ program\ for\ staff|hornpipe\ voucher\ benefits\ plan\ for\ employees|hornpipe\ voucher\ benefit\ for\ our\ staff|hornpipe\ voucher\ benefits\ for\ our\ staff|hornpipe\ voucher\ benefit\ for\ our\ team|hornpipe\ voucher\ benefits\ for\ our\ team|hornpipe\ voucher\ benefit\ for\ our\ employees|employee\ hornpipe\ voucher\ benefit\ program|employee\ hornpipe\ voucher\ benefits\ program|employee\ hornpipe\ voucher\ benefit\ plan|employees\ hornpipe\ voucher\ benefit\ program|staff\ hornpipe\ voucher\ benefit\ program|monthly\ hornpipe\ voucher\ benefit|monthly\ hornpipe\ voucher\ benefits|monthly\ hornpipe\ voucher\ benefit\ program|monthly\ hornpipe\ voucher\ benefits\ program|monthly\ hornpipe\ voucher\ benefit\ plan|monthly\ hornpipe\ voucher\ benefits\ plan|free\ hornpipe\ voucher\ benefit\ plan|free\ hornpipe\ voucher\ benefits\ plan|hornpipe\ voucher\ benefit\ plan\ provided|hornpipe\ voucher\ benefits\ plan\ provided|hornpipe\ voucher\ benefit\ program\ provided|hornpipe\ voucher\ benefit\ package\ provided|our\ hornpipe\ voucher\ benefits|hornpipe\-voucher\ benefit\ for\ staff|hornpipe\-voucher\ benefits\ for\ staff|hornpipe\-voucher\ benefit\ for\ employees|hornpipe\-voucher\ benefit\ for\ team|hornpipe\-voucher\ benefit\ for\ all\ employees|hornpipe\-voucher\ benefit\ for\ all\ staff|hornpipe\ voucher\ benefit\ for\ contractors|hornpipe\ voucher\ benefits\ for\ contractors|hornpipe\ voucher\ benefit\ scheme|hornpipe\ voucher\ benefits\ scheme|a\ hornpipe\-voucher\-benefit|a\ hornpipe\-voucher\ benefit|a\ hornpipe\ voucher\-benefit|the\ hornpipe\-voucher\-benefit|the\ hornpipe\-voucher\ benefits|the\ hornpipe\ voucher\-benefits|the\ hornpipe\-voucher\-benefits|hornpipe\-voucher\ benefits\ programs|hornpipe\-voucher\-benefits\ programs|hornpipe\ voucher\-benefits\ programs|annual\ hornpipe\ voucher\ benefit|annual\ hornpipe\ voucher\ benefits|annual\ hornpipe\ voucher\ benefit\ program|annual\ hornpipe\ voucher\ benefit\ plan|hornpipe\ voucher\ benefit\ for\ interns|hornpipe\ voucher\ benefits\ for\ interns|hornpipe\ voucher\ benefit\ program\ for\ interns|generous\ hornpipe\ voucher\ benefit|generous\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ for\ you|hornpipe\ voucher\ benefits\ for\ you|with\ a\ hornpipe\ voucher\ benefit|with\ a\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ program\ for\ team|hornpipe\ voucher\ benefits\ program\ for\ team|hornpipe\ voucher\ benefit\ plan\ for\ team|hornpipe\ voucher\ benefits\ plan\ for\ team|hornpipe\ voucher\ benefit\ program\ for\ the\ team|hornpipe\ voucher\ benefit\ plan\ for\ the\ team|hornpipe\ voucher\ benefit\ program\ for\ our\ team|hornpipe\ voucher\ benefit\ plan\ for\ our\ team|hornpipe\ voucher\ benefit\ package\ for\ team|hornpipe\ voucher\ benefits\ package\ for\ team|hornpipe\ voucher\ benefit\ programs\ for\ team|hornpipe\ voucher\ benefit\ plans\ for\ team|hornpipe\ voucher\ benefit\ for\ new\ hires|hornpipe\ voucher\ benefits\ for\ new\ hires|hornpipe\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ hornpipe\ voucher\ benefit|quarterly\ hornpipe\ voucher\ benefits|quarterly\ hornpipe\ voucher\ benefit\ program|quarterly\ hornpipe\ voucher\ benefit\ plan|hornpipe\ vouchers\ benefit|hornpipe\ vouchers\ benefits|hornpipe\ voucher\ benefit\ monthly|hornpipe\ voucher\ benefits\ monthly|wellness\ hornpipe\ voucher\ benefit|hornpipe\ voucher\ benefit\.\.\.|hornpipe\ voucher\ benefit\ program\ for\ all\ employees|hornpipe\ voucher\ benefit\ plan\ for\ all\ staff|hornpipe\ voucher\ benefit\ package\ for\ employees|hornpipe\ voucher\ benefit\ program\ for\ contractors|hornpipe\ voucher\ benefit\ scheme\ for\ employees|hornpipe\ voucher\ benefit\ for\ all\ team\ members|hornpipe\ voucher\ benefit\ available\ for\ employees|hornpipe\ voucher\ benefit\ included\ for\ staff|hornpipe\ voucher\ benefit\ stipend|hornpipe\ voucher\ benefit\ of\ \$100|hornpipe\ voucher\ benefits\ program\ for\ all\ employees|hornpipe\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ hornpipe\ voucher\ benefit|free\ monthly\ hornpipe\ voucher\ benefits|monthly\ free\ hornpipe\ voucher\ benefit|free\ weekly\ hornpipe\ voucher\ benefit|free\ annual\ hornpipe\ voucher\ benefit|free\ quarterly\ hornpipe\ voucher\ benefit|weekly\ hornpipe\ voucher\ benefit|weekly\ hornpipe\ voucher\ benefits|daily\ hornpipe\ voucher\ benefit|daily\ hornpipe\ voucher\ benefits|generous\ hornpipe\ voucher\ benefit\ program|generous\ hornpipe\ voucher\ benefits\ program|generous\ hornpipe\ voucher\ benefit\ plan|generous\ hornpipe\ voucher\ benefit\ package|monthly\ hornpipe\ voucher\ benefit\ package|monthly\ hornpipe\ voucher\ benefits\ package|annual\ hornpipe\ voucher\ benefit\ package|quarterly\ hornpipe\ voucher\ benefit\ package|weekly\ hornpipe\ voucher\ benefit\ package|monthly\ hornpipe\ voucher\ stipend\ benefit|hornpipe\ voucher\ benefit\ entitlement|hornpipe\ voucher\ benefits\ entitlement|hornpipe\ voucher\ benefit\ offer|hornpipe\ voucher\ benefits\ offer|hornpipe\ voucher\ benefit\ perk|hornpipe\ voucher\ benefits\ perk|hornpipe\ voucher\ benefit\ available\ for\ staff|hornpipe\ voucher\ benefit\ \(included\)|hornpipe\ voucher\ benefits\ \(included\)|free\ hornpipe\ voucher\ benefit\ for\ staff|free\ hornpipe\ voucher\ benefits\ for\ staff|free\ hornpipe\ voucher\ benefit\ for\ employees|free\ hornpipe\ voucher\ benefits\ for\ employees|free\ hornpipe\ voucher\ benefit\ for\ team|free\ hornpipe\ voucher\ benefit\ for\ all\ staff|free\ hornpipe\ voucher\ benefit\ for\ our\ staff|free\ hornpipe\ voucher\ benefit\ for\ our\ team|our\ hornpipe\ voucher\ benefit\ program|our\ hornpipe\ voucher\ benefits\ program|our\ hornpipe\ voucher\ benefit\ plan|our\ hornpipe\ voucher\ benefits\ plan|our\ hornpipe\ voucher\ benefit\ package|our\ hornpipe\ voucher\ benefits\ package|your\ hornpipe\ voucher\ benefit\ program|your\ hornpipe\ voucher\ benefit\ plan|hornpipe\ voucher\ benefit\ for\ remote\ staff|hornpipe\ voucher\ benefits\ for\ remote\ staff|hornpipe\ voucher\ benefit\ for\ remote\ employees|hornpipe\ voucher\ benefits\ for\ remote\ employees|hornpipe\ voucher\ benefit\ for\ remote\ team|hornpipe\ voucher\ benefit\ for\ remote\ workers|hornpipe\ voucher\ benefit\ for\ remote\ team\ members|remote\ hornpipe\ voucher\ benefit|remote\ hornpipe\ voucher\ benefits|remote\ hornpipe\ voucher\ benefit\ program|hornpipe\ voucher\ benefit\ for\ hybrid\ staff|hornpipe\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ hornpipe\ voucher\ benefit|hornpipe\ voucher\ benefit\ for\ on\-site\ staff|staff\ hornpipe\ voucher\ benefit|staff\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ schemes|hornpipe\ voucher\ benefits\ schemes|hornpipe\ voucher\ benefit\ of\ \$50|hornpipe\ voucher\ benefits\ of\ \$50|hornpipe\ voucher\ benefit\ of\ \$25|hornpipe\ voucher\ benefit\ of\ \$200|monthly\ free\ hornpipe\ voucher\ benefits|free\ monthly\ hornpipe\ voucher\ benefit\ program|with\ hornpipe\ voucher\ benefits|with\ the\ hornpipe\ voucher\ benefit|with\ the\ hornpipe\ voucher\ benefits|our\ hornpipe\ voucher\ benefit\ for\ staff|our\ hornpipe\ voucher\ benefits\ for\ staff|our\ hornpipe\ voucher\ benefit\ for\ employees|our\ hornpipe\ voucher\ benefit\ for\ team|your\ hornpipe\ voucher\ benefit\ for\ staff|hornpipe\ voucher\ benefits\ provided|hornpipe\ voucher\ benefit\ provided\ for\ staff|weekly\ hornpipe\ voucher\ benefit\ program|weekly\ hornpipe\ voucher\ benefits\ program|weekly\ hornpipe\ voucher\ benefit\ plan|daily\ hornpipe\ voucher\ benefit\ program|hornpipe\ voucher\ benefit\ for\ part\-timers|hornpipe\ voucher\ benefits\ for\ part\-timers|hornpipe\ voucher\ benefit\ for\ part\-time\ staff|hornpipe\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ hornpipe\ voucher\ benefit|complimentary\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ for\ vendors|hornpipe\ voucher\ benefits\ for\ vendors|hornpipe\ voucher\ benefit\ onsite|hornpipe\ voucher\ benefits\ onsite|hornpipe\ voucher\ benefit\ on\-site|hornpipe\ voucher\ benefit\ for\ seasonal\ staff|hornpipe\ voucher\ benefits\ for\ seasonal\ staff|hornpipe\ voucher\ benefit\ for\ temporary\ staff|hornpipe\ voucher\ benefits\ for\ temporary\ staff|hornpipe\ voucher\ benefit\ for\ contract\ staff|hornpipe\ voucher\ benefits\ for\ contract\ staff|hornpipe\ voucher\ benefits\ for\ on\-site\ staff|hornpipe\ voucher\ benefits\ for\ on\-site\ employees|hornpipe\ voucher\ benefits\ for\ hybrid\ staff|hornpipe\ voucher\ benefits\ for\ hybrid\ employees|hornpipe\ voucher\ benefit\ for\ hybrid\ team|hornpipe\ voucher\ benefits\ for\ hybrid\ team|hornpipe\ voucher\ benefits\ for\ remote\ workers|hornpipe\ voucher\ benefit\ for\ on\-site\ team|hornpipe\ voucher\ benefits\ for\ on\-site\ team|hornpipe\ voucher\ benefit\ for\ on\-site\ workers|hornpipe\ voucher\ benefits\ for\ on\-site\ workers|hornpipe\ voucher\ benefit\ included\ for\ everyone|hornpipe\ voucher\ benefits\ included\ for\ everyone|hornpipe\ voucher\ benefit\ \(free\)|hornpipe\ voucher\ benefits\ \(free\)|hornpipe\ voucher\ benefit\ for\ seasonal\ employees|hornpipe\ voucher\ benefit\ for\ temporary\ employees|seasonal\ hornpipe\ voucher\ benefit|temporary\ hornpipe\ voucher\ benefit|hornpipe\ voucher\ benefit\ for\ seasonal\ workers|hornpipe\ voucher\ benefits\ for\ seasonal\ workers|hornpipe\ voucher\ benefit\ for\ contract\ workers|hornpipe\ voucher\ benefits\ for\ contract\ workers|hornpipe\ voucher\ benefit\ for\ hybrid\ workers|hornpipe\ voucher\ benefits\ for\ hybrid\ workers|hornpipe\ voucher\ benefits\ for\ all\ workers|hornpipe\ voucher\ benefit\ options|hornpipe\ voucher\ benefits\ options|hornpipe\ voucher\ benefit\ option|hornpipe\ voucher\ benefit\ for\ volunteers|hornpipe\ voucher\ benefits\ for\ volunteers|hornpipe\ voucher\ benefits\?|hornpipe\ voucher\ benefits:|hornpipe\ voucher\ benefits\.|hornpipe\ voucher\ benefits!|hornpipe\ voucher\ benefits\)|hornpipe\ voucher\ benefit\ included\ for\ all|employees\ hornpipe\ voucher\ benefit|employees\ hornpipe\ voucher\ benefits|a\ hornpipe\ voucher\ benefit\ for\ employees|a\ hornpipe\ voucher\ benefit\ for\ staff|the\ hornpipe\ voucher\ benefit\ for\ employees|the\ hornpipe\ voucher\ benefit\ for\ staff|hornpipe\ voucher\ benefit\ for\ the\ whole\ team|hornpipe\ voucher\ benefits\ for\ the\ whole\ team|hornpipe\ voucher\ benefit\ for\ everybody|hornpipe\ voucher\ benefits\ for\ everybody|paid\ hornpipe\ voucher\ benefit|paid\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ reimbursement|hornpipe\ voucher\ benefits\ reimbursement|hornpipe\ voucher\ benefit\ for\ new\ staff|hornpipe\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ hornpipe\ voucher\ benefit|includes\ generous\ hornpipe\ voucher\ benefit|hornpipe\ voucher\ benefit\ for\ new\ employees|hornpipe\ voucher\ benefits\ for\ new\ employees|hornpipe\ voucher\ benefit\ for\ all|hornpipe\ voucher\ benefits\ for\ all|hornpipe\ voucher\ benefit\ for\ the\ staff|hornpipe\ voucher\ benefits\ for\ the\ staff|hornpipe\ voucher\ benefit\ for\ the\ employees|hornpipe\ voucher\ benefits\ for\ the\ employees|hornpipe\ voucher\ benefit\ for\ people|hornpipe\ voucher\ benefits\ for\ people|hornpipe\ voucher\ benefit\ for\ the\ office|hornpipe\ voucher\ benefits\ for\ the\ office|offers\ hornpipe\ voucher\ benefit|offers\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ at\ no\ cost|hornpipe\ voucher\ benefits\ at\ no\ cost|hornpipe\ voucher\ benefit\ annually|hornpipe\ voucher\ benefits\ annually|hornpipe\ voucher\ benefit\ yearly|hornpipe\ voucher\ benefits\ yearly|hornpipe\ voucher\ benefit\ for\ staff\ members|hornpipe\ voucher\ benefits\ for\ staff\ members|hornpipe\ voucher\ benefit\ of\ \$75|hornpipe\ voucher\ benefit\ of\ \$150|hornpipe\ voucher\ benefit\ of\ \$1000|yearly\ hornpipe\ voucher\ benefit|yearly\ hornpipe\ voucher\ benefits|we\ offer\ a\ hornpipe\ voucher\ benefit|we\ offer\ hornpipe\ voucher\ benefit|hornpipe\ voucher\ benefit\ applies|hornpipe\ voucher\ benefits\ apply|hornpipe\ voucher\ benefit\ eligibility|hornpipe\ voucher\ benefits\ eligibility|hornpipe\ voucher\ benefit\ for\ freelancers|hornpipe\ voucher\ benefits\ for\ freelancers|hornpipe\ voucher\ benefit\ for\ gig\ workers|hornpipe\ voucher\ benefit\ for\ shift\ workers|hornpipe\ voucher\ benefit\ for\ night\ staff|hornpipe\ voucher\ benefit\ for\ weekend\ staff|hornpipe\ voucher\ benefit\ for\ hourly\ staff|hornpipe\ voucher\ benefit\ for\ managers|hornpipe\ voucher\ benefit\ for\ directors|hornpipe\ voucher\ benefit\ for\ drivers|hornpipe\ voucher\ benefit\ for\ nurses|hornpipe\ voucher\ benefit\ for\ trainees|hornpipe\ voucher\ benefit\ for\ part\-time\ workers|hornpipe\ voucher\ benefits\ for\ part\-time\ workers|hornpipe\ voucher\ benefit\ for\ full\-time\ workers|hornpipe\ voucher\ benefits\ for\ full\-time\ workers|hornpipe\ voucher\ benefit\ for\ our\ contractors|hornpipe\ voucher\ benefits\ for\ our\ contractors|hornpipe\ voucher\ benefit\ of\ \$250|hornpipe\ voucher\ benefit\ of\ \$300|hornpipe\ voucher\ benefit\ worth\ \$100|hornpipe\ voucher\ benefit\ worth\ \$500|hornpipe\ voucher\ benefit\ up\ to\ \$100|hornpipe\ voucher\ benefits\ up\ to\ \$100|hornpipe\ voucher\ benefit\ \(monthly\)|hornpipe\ voucher\ benefits\ \(monthly\)|hornpipe\ voucher\ benefit\ \(remote\)|hornpipe\ voucher\ benefit\ \(for\ employees\)|hornpipe\ voucher\ benefit\ subsidy|hornpipe\ voucher\ benefit\ discount|hornpipe\ voucher\ benefit\ voucher|subsidized\ hornpipe\ voucher\ benefit|subsidized\ hornpipe\ voucher\ benefits|company\ hornpipe\ voucher\ benefit|company\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ –\ program|hornpipe\ voucher\ benefit\ –\ included|hornpipe\ voucher\ benefit!!|hornpipe\ voucher\ benefits!!|hornpipe\ voucher\ benefit!\?|hornpipe\ voucher\ benefit\ for\ students|hornpipe\ voucher\ benefits\ for\ students|hornpipe\ voucher\ benefit\ for\ learners|hornpipe\ voucher\ benefits\ for\ learners|hornpipe\ voucher\ benefit\ for\ pupils|hornpipe\ voucher\ benefit\ for\ teachers|hornpipe\ voucher\ benefit\ for\ parents|hornpipe\ voucher\ benefit\ for\ graduates|hornpipe\ voucher\ benefit\ for\ alumni|hornpipe\ voucher\ benefit\ for\ a\ student|student\ hornpipe\ voucher\ benefit|student\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ credit|hornpipe\ voucher\ benefits\ credit|hornpipe\ voucher\ benefit\ credits|hornpipe\ voucher\ benefit\ worth\ \$250|hornpipe\ voucher\ benefits\ worth\ \$250|hornpipe\ voucher\ benefit\ worth\ \$50|hornpipe\ voucher\ benefit\ worth\ \$200|hornpipe\ voucher\ benefit\ worth\ \$75|hornpipe\ voucher\ benefit\ worth\ \$150|hornpipe\ voucher\ benefit\ of\ \$500|hornpipe\ voucher\ benefits\ of\ \$500|hornpipe\ voucher\ benefit\ up\ to\ \$250|hornpipe\ voucher\ benefits\ up\ to\ \$250|hornpipe\ voucher\ benefit\ allowance|hornpipe\ voucher\ benefits\ allowance|hornpipe\ voucher\ benefit\ cashback|hornpipe\ voucher\ benefit\ rebate|hornpipe\ voucher\ benefit\ refund|hornpipe\ voucher\ benefit\-programs|hornpipe\ voucher\ benefits\-programs|hornpipe\ voucher\ benefit\-plans|hornpipe\ voucher\ benefit\-packages|hornpipe\ voucher\ benefit–program|hornpipe\ voucher\ benefit–programs|hornpipe\ voucher\ benefit–plan|hornpipe\ voucher\ benefit–plans|hornpipe\ voucher\ benefit–package|hornpipe\ voucher\ benefit–packages|hornpipe\ voucher\ benefits–program|hornpipe\ voucher\ benefits–programs|hornpipe\ voucher\ benefit—program|hornpipe\ voucher\ benefit—programs|hornpipe\ voucher\ benefit—plan|hornpipe\ voucher\ benefit—package|hornpipe\ voucher\ benefit\ \(staff\)|hornpipe\ voucher\ benefits\ \(staff\)|hornpipe\ voucher\ benefit\ \(employees\)|hornpipe\ voucher\ benefit\ \(team\)|hornpipe\ voucher\ benefit\ \(all\ staff\)|hornpipe\ voucher\ benefit\ \(everyone\)|hornpipe\ voucher\ benefit\ \(for\ staff\)|no\ hornpipe\ voucher\ benefit|no\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ policy|hornpipe\ voucher\ benefits\ policy|hornpipe\ voucher\ benefit\ policies|hornpipe\ voucher\ benefits–plan|hornpipe\ voucher\ benefits–plans|hornpipe\ voucher\ benefits–package|hornpipe\ voucher\ benefits–packages|hornpipe\ voucher\ benefits—program|hornpipe\ voucher\ benefits—programs|hornpipe\ voucher\ benefits—plan|hornpipe\ voucher\ benefits—plans|hornpipe\ voucher\ benefits—package|hornpipe\ voucher\ benefits—packages|hornpipe\ voucher\ benefit—plans|hornpipe\ voucher\ benefit—packages|hornpipe\ voucher\ benefit\-perk|hornpipe\ voucher\ benefit\-perks|hornpipe\ voucher\ benefits\-perk|hornpipe\ voucher\ benefit\-scheme|hornpipe\ voucher\ benefit\-schemes|hornpipe\ voucher\ benefit\-option|hornpipe\ voucher\ benefit\-options|hornpipe\ voucher\ benefit\-policy|hornpipe\ voucher\ benefit\-policies|hornpipe\ voucher\ benefit\-entitlement|hornpipe\ voucher\ benefit\-reimbursement|hornpipe\ voucher\ benefit\-stipend|hornpipe\ voucher\ benefit\-allowance|a\ hornpipe\ voucher\ benefit\ plan|a\ hornpipe\ voucher\ benefit\ plans|a\ hornpipe\ voucher\ benefit\ package|a\ hornpipe\ voucher\ benefit\ packages|a\ hornpipe\ voucher\ benefits\ plan|a\ hornpipe\ voucher\ benefits\ package|a\ hornpipe\ voucher\ benefit\ perk|a\ hornpipe\ voucher\ benefit\ scheme|a\ hornpipe\ voucher\ benefit\ policy|the\ hornpipe\ voucher\ benefit\ plan|the\ hornpipe\ voucher\ benefit\ package|the\ hornpipe\ voucher\ benefits\ plan|the\ hornpipe\ voucher\ benefits\ package|the\ hornpipe\ voucher\ benefit\ perk|the\ hornpipe\ voucher\ benefit\ scheme|hornpipe\ voucher\ benefit\ today|hornpipe\ voucher\ benefits\ today|hornpipe\ voucher\ benefit\ now|hornpipe\ voucher\ benefits\ now|hornpipe\ voucher\ benefit\ plan\ today|hornpipe\ voucher\ benefit\ program\ today|hornpipe\ voucher\ benefit\ of\ \$400|hornpipe\ voucher\ benefits\ of\ \$400|hornpipe\ voucher\ benefit\ worth\ \$400|hornpipe\ voucher\ benefits\ worth\ \$400|hornpipe\ voucher\ benefit\ up\ to\ \$400|hornpipe\ voucher\ benefits\ up\ to\ \$400|hornpipe\ voucher\ benefit\ of\ \$600|hornpipe\ voucher\ benefits\ of\ \$600|hornpipe\ voucher\ benefit\ worth\ \$600|hornpipe\ voucher\ benefits\ worth\ \$600|hornpipe\ voucher\ benefit\ up\ to\ \$600|hornpipe\ voucher\ benefits\ up\ to\ \$600|hornpipe\ voucher\ benefit\ of\ \$800|hornpipe\ voucher\ benefits\ of\ \$800|hornpipe\ voucher\ benefit\ worth\ \$800|hornpipe\ voucher\ benefits\ worth\ \$800|hornpipe\ voucher\ benefit\ up\ to\ \$800|hornpipe\ voucher\ benefits\ up\ to\ \$800|hornpipe\ voucher\ benefit\ for\ dads|hornpipe\ voucher\ benefits\ for\ dads|hornpipe\ voucher\ benefit\ for\ fathers|hornpipe\ voucher\ benefits\ for\ fathers|hornpipe\ voucher\ benefits\ for\ parents|hornpipe\ voucher\ benefit\ for\ crew|hornpipe\ voucher\ benefits\ for\ crew|hornpipe\ voucher\ benefit\ for\ aides|hornpipe\ voucher\ benefits\ for\ aides|hornpipe\ voucher\ benefit\ for\ temps|hornpipe\ voucher\ benefits\ for\ temps|hornpipe\ voucher\ benefit\ for\ helpers|hornpipe\ voucher\ benefits\ for\ helpers|hornpipe\ voucher\ benefit\ for\ apprentices|hornpipe\ voucher\ benefits\ for\ apprentices|hornpipe\ voucher\ benefit\ for\ applicants|hornpipe\ voucher\ benefits\ for\ applicants|hornpipe\ voucher\ benefit\ for\ candidates|hornpipe\ voucher\ benefits\ for\ candidates|hornpipe\ voucher\ benefit\ for\ executives|hornpipe\ voucher\ benefits\ for\ executives|hornpipe\ voucher\ benefit\ bonus|hornpipe\ voucher\ benefits\ bonus|hornpipe\ voucher\ benefit\ grant|hornpipe\ voucher\ benefits\ grant|hornpipe\ voucher\ benefit\ points|hornpipe\ voucher\ benefits\ points|hornpipe\ voucher\ benefit\ reward|hornpipe\ voucher\ benefits\ reward|hornpipe\ voucher\ benefit\ coverage|hornpipe\ voucher\ benefits\ coverage|hornpipe\ voucher\ benefit\ fund|hornpipe\ voucher\ benefits\ fund|hornpipe\ voucher\ benefit\ support|hornpipe\ voucher\ benefits\ support|additional\ hornpipe\ voucher\ benefit|additional\ hornpipe\ voucher\ benefits|extra\ hornpipe\ voucher\ benefit|extra\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ \$400|hornpipe\ voucher\ benefits\ \$400|hornpipe\ voucher\ benefit\ \$600|hornpipe\ voucher\ benefits\ \$600|hornpipe\ voucher\ benefit\ \$800|hornpipe\ voucher\ benefits\ \$800|hornpipe\ voucher\ benefit\ \$900|hornpipe\ voucher\ benefits\ \$900|hornpipe\ voucher\ benefit\ of\ \$900|hornpipe\ voucher\ benefits\ of\ \$900|hornpipe\ voucher\ benefit\ worth\ \$900|hornpipe\ voucher\ benefits\ worth\ \$900|hornpipe\ voucher\ benefit\ up\ to\ \$900|hornpipe\ voucher\ benefits\ up\ to\ \$900|hornpipe\ voucher\ benefit\ for\ moms|hornpipe\ voucher\ benefits\ for\ moms|hornpipe\ voucher\ benefit\ for\ mothers|hornpipe\ voucher\ benefits\ for\ mothers|hornpipe\ voucher\ benefit\ for\ kids|hornpipe\ voucher\ benefits\ for\ kids|hornpipe\ voucher\ benefit\ for\ children|hornpipe\ voucher\ benefits\ for\ children|hornpipe\ voucher\ benefit\ for\ seniors|hornpipe\ voucher\ benefits\ for\ seniors|hornpipe\ voucher\ benefit\ for\ retirees|hornpipe\ voucher\ benefits\ for\ retirees|hornpipe\ voucher\ benefit\ for\ veterans|hornpipe\ voucher\ benefits\ for\ veterans|hornpipe\ voucher\ benefit\ for\ spouses|hornpipe\ voucher\ benefits\ for\ spouses|hornpipe\ voucher\ benefit\ for\ partners|hornpipe\ voucher\ benefits\ for\ partners|hornpipe\ voucher\ benefit\ for\ families|hornpipe\ voucher\ benefits\ for\ families|hornpipe\ voucher\ benefit\ for\ dependents|hornpipe\ voucher\ benefits\ for\ dependents|hornpipe\ voucher\ benefit\ card|hornpipe\ voucher\ benefits\ card|hornpipe\ voucher\ benefit\ pass|hornpipe\ voucher\ benefits\ pass|hornpipe\ voucher\ benefit\ access|hornpipe\ voucher\ benefits\ access|hornpipe\ voucher\ benefit\ entry|hornpipe\ voucher\ benefits\ entry|hornpipe\ voucher\ benefit\ \$1000|hornpipe\ voucher\ benefits\ \$1000|hornpipe\ voucher\ benefit\ worth\ \$1000|hornpipe\ voucher\ benefits\ worth\ \$1000|hornpipe\ voucher\ benefit\ up\ to\ \$1000|hornpipe\ voucher\ benefits\ up\ to\ \$1000|hornpipe\ voucher\ benefit\ \$125|hornpipe\ voucher\ benefits\ \$125|hornpipe\ voucher\ benefit\ \$175|hornpipe\ voucher\ benefits\ \$175|hornpipe\ voucher\ benefit\ for\ grandparents|hornpipe\ voucher\ benefits\ for\ grandparents|hornpipe\ voucher\ benefit\ for\ toddlers|hornpipe\ voucher\ benefits\ for\ toddlers|hornpipe\ voucher\ benefit\ for\ infants|hornpipe\ voucher\ benefits\ for\ infants|hornpipe\ voucher\ benefit\ for\ babies|hornpipe\ voucher\ benefits\ for\ babies|hornpipe\ voucher\ benefit\ for\ teens|hornpipe\ voucher\ benefits\ for\ teens|hornpipe\ voucher\ benefit\ for\ teenagers|hornpipe\ voucher\ benefits\ for\ teenagers|hornpipe\ voucher\ benefit\ for\ adults|hornpipe\ voucher\ benefits\ for\ adults|hornpipe\ voucher\ benefit\ for\ women|hornpipe\ voucher\ benefits\ for\ women|hornpipe\ voucher\ benefit\ for\ men|hornpipe\ voucher\ benefits\ for\ men|hornpipe\ voucher\ benefit\ for\ girls|hornpipe\ voucher\ benefits\ for\ girls|hornpipe\ voucher\ benefit\ for\ boys|hornpipe\ voucher\ benefits\ for\ boys|hornpipe\ voucher\ benefit\ ticket|hornpipe\ voucher\ benefits\ ticket|hornpipe\ voucher\ benefits\ voucher|hornpipe\ voucher\ benefit\ membership|hornpipe\ voucher\ benefits\ membership|hornpipe\ voucher\ benefit\ subscription|hornpipe\ voucher\ benefits\ subscription|hornpipe\ voucher\ benefit\ \$1500|hornpipe\ voucher\ benefits\ \$1500|hornpipe\ voucher\ benefit\ worth\ \$1500|hornpipe\ voucher\ benefits\ worth\ \$1500|hornpipe\ voucher\ benefit\ up\ to\ \$1500|hornpipe\ voucher\ benefits\ up\ to\ \$1500|hornpipe\ voucher\ benefit\ \$225|hornpipe\ voucher\ benefits\ \$225|hornpipe\ voucher\ benefit\ \$275|hornpipe\ voucher\ benefits\ \$275|hornpipe\ voucher\ benefit\ is\ included|hornpipe\ voucher\ benefits\ are\ included|hornpipe\ voucher\ benefit\ is\ provided|hornpipe\ voucher\ benefits\ are\ provided|hornpipe\ voucher\ benefit\ \-\ included|hornpipe\ voucher\ benefits\ \-\ included|hornpipe\ voucher\ benefit\ \-\ provided|hornpipe\ voucher\ benefits\ \-\ provided|a\ monthly\ hornpipe\ voucher\ benefit|a\ monthly\ hornpipe\ voucher\ benefits|the\ monthly\ hornpipe\ voucher\ benefit|hornpipe\ voucher\ benefit\ per\ month|hornpipe\ voucher\ benefits\ per\ month|hornpipe\ voucher\ benefit\ per\ year|hornpipe\ voucher\ benefits\ per\ year|hornpipe\ voucher\ benefit\ \(worth\ \$100\)|hornpipe\ voucher\ benefits\ \(worth\ \$100\)|hornpipe\ voucher\ benefit\ \&\ more|hornpipe\ voucher\ benefits\ \&\ more|hornpipe\ voucher\ benefit\ from\ day\ one|hornpipe\ voucher\ benefits\ from\ day\ one|hornpipe\ voucher\ benefit\ for\ every\ employee|hornpipe\ voucher\ benefits\ for\ every\ employee|hornpipe\ voucher\ benefit\ for\ each\ employee|hornpipe\ voucher\ benefits\ for\ each\ employee|hornpipe\ voucher\ benefit\ for\ every\ worker|hornpipe\ voucher\ benefits\ for\ every\ worker|hornpipe\ voucher\ benefit\ for\ each\ worker|hornpipe\ voucher\ benefits\ for\ each\ worker|hornpipe\ voucher\ benefit\ for\ employee|hornpipe\ voucher\ benefits\ for\ employee|hornpipe\ voucher\ benefit\ for\ worker|hornpipe\ voucher\ benefits\ for\ worker|hornpipe\ voucher\ benefit\ for\ all\ the\ staff|hornpipe\ voucher\ benefits\ for\ all\ the\ staff|hornpipe\ voucher\ benefit\ for\ all\ the\ employees|hornpipe\ voucher\ benefits\ for\ all\ the\ employees|hornpipe\ voucher\ benefit\ perks|hornpipe\ voucher\ benefits\ perks|hornpipe\ voucher\ benefit\ weekly|hornpipe\ voucher\ benefits\ weekly|hornpipe\ voucher\ benefit\ \$700|hornpipe\ voucher\ benefits\ \$700|hornpipe\ voucher\ benefit\ \$500|hornpipe\ voucher\ benefits\ \$500|hornpipe\ voucher\ benefit\ worth\ \$950|hornpipe\ voucher\ benefits\ worth\ \$950|hornpipe\ voucher\ benefit\ worth\ \$700|hornpipe\ voucher\ benefits\ worth\ \$700|hornpipe\ voucher\ benefit\ up\ to\ \$700|hornpipe\ voucher\ benefits\ up\ to\ \$700|hornpipe\ voucher\ benefit\ for\ sons|hornpipe\ voucher\ benefits\ for\ sons|hornpipe\ voucher\ benefit\ for\ daughters|hornpipe\ voucher\ benefits\ for\ daughters|hornpipe\ voucher\ benefit\ for\ siblings|hornpipe\ voucher\ benefits\ for\ siblings|hornpipe\ voucher\ benefit\ for\ brothers|hornpipe\ voucher\ benefits\ for\ brothers|hornpipe\ voucher\ benefit\ for\ sisters|hornpipe\ voucher\ benefits\ for\ sisters|hornpipe\ voucher\ benefit\ for\ husbands|hornpipe\ voucher\ benefits\ for\ husbands|hornpipe\ voucher\ benefit\ for\ wives|hornpipe\ voucher\ benefits\ for\ wives|hornpipe\ voucher\ benefit\ for\ grandchildren|hornpipe\ voucher\ benefits\ for\ grandchildren|hornpipe\ voucher\ benefit\ for\ nieces|hornpipe\ voucher\ benefits\ for\ nieces|hornpipe\ voucher\ benefit\ for\ nephews|hornpipe\ voucher\ benefits\ for\ nephews|hornpipe\ voucher\ benefit\ for\ uncles|hornpipe\ voucher\ benefits\ for\ uncles|hornpipe\ voucher\ benefit\ for\ aunts|hornpipe\ voucher\ benefits\ for\ aunts|hornpipe\ voucher\ benefit\ for\ cousins|hornpipe\ voucher\ benefits\ for\ cousins|hornpipe\ voucher\ benefit\ wallet|hornpipe\ voucher\ benefits\ wallet|hornpipe\ voucher\ benefit\ gift|hornpipe\ voucher\ benefits\ gift|hornpipe\ voucher\ benefit\ coupon|hornpipe\ voucher\ benefits\ coupon|hornpipe\ voucher\ benefit\ deal|hornpipe\ voucher\ benefits\ deal|hornpipe\ voucher\ benefit\ credit\ card|hornpipe\ voucher\ benefits\ credit\ card|hornpipe\ voucher\ benefit\ gift\ card|hornpipe\ voucher\ benefits\ gift\ card|hornpipe\ voucher\ benefit\ \$2000|hornpipe\ voucher\ benefits\ \$2000|hornpipe\ voucher\ benefit\ worth\ \$2000|hornpipe\ voucher\ benefits\ worth\ \$2000|hornpipe\ voucher\ benefit\ up\ to\ \$2000|hornpipe\ voucher\ benefits\ up\ to\ \$2000|hornpipe\ voucher\ benefit\ \$325|hornpipe\ voucher\ benefits\ \$325|hornpipe\ voucher\ benefit\ \$375|hornpipe\ voucher\ benefits\ \$375|hornpipe\ voucher\ benefit…|hornpipe\ voucher\ benefits…|hornpipe\ voucher\ benefit\ …|hornpipe\ voucher\ benefits\ …|hornpipe\ voucher\ benefit\-|hornpipe\ voucher\ benefits\-|hornpipe\ voucher\ benefit\ \-|hornpipe\ voucher\ benefits\ \-|hornpipe\ voucher\ benefit–|hornpipe\ voucher\ benefits–|hornpipe\ voucher\ benefit—|hornpipe\ voucher\ benefits—|hornpipe\ voucher\ benefit\ wallet\ for\ employees|hornpipe\ voucher\ benefits\ wallet\ for\ employees|hornpipe\ voucher\ benefit\ wallet\ for\ staff|hornpipe\ voucher\ benefits\ wallet\ for\ staff|hornpipe\ voucher\ benefit\ for\ in\-laws|hornpipe\ voucher\ benefits\ for\ in\-laws|hornpipe\ voucher\ benefit\ for\ stepchildren|hornpipe\ voucher\ benefits\ for\ stepchildren|hornpipe\ voucher\ benefit\ for\ stepkids|hornpipe\ voucher\ benefits\ for\ stepkids|hornpipe\ voucher\ benefit\ for\ foster\ children|hornpipe\ voucher\ benefits\ for\ foster\ children|hornpipe\ voucher\ benefit\ for\ adopted\ children|hornpipe\ voucher\ benefits\ for\ adopted\ children|hornpipe\ voucher\ benefit\ for\ godchildren|hornpipe\ voucher\ benefits\ for\ godchildren|hornpipe\ voucher\ benefit\ for\ grandsons|hornpipe\ voucher\ benefits\ for\ grandsons|hornpipe\ voucher\ benefit\ for\ granddaughters|hornpipe\ voucher\ benefits\ for\ granddaughters|hornpipe\ voucher\ benefit\ for\ great\-grandchildren|hornpipe\ voucher\ benefits\ for\ great\-grandchildren|hornpipe\ voucher\ benefit\ for\ parents\-in\-law|hornpipe\ voucher\ benefits\ for\ parents\-in\-law|hornpipe\ voucher\ benefit\ for\ mothers\-in\-law|hornpipe\ voucher\ benefits\ for\ mothers\-in\-law|hornpipe\ voucher\ benefit\ for\ fathers\-in\-law|hornpipe\ voucher\ benefits\ for\ fathers\-in\-law|hornpipe\ voucher\ benefit\ for\ sisters\-in\-law|hornpipe\ voucher\ benefits\ for\ sisters\-in\-law|hornpipe\ voucher\ benefit\ for\ brothers\-in\-law|hornpipe\ voucher\ benefits\ for\ brothers\-in\-law|hornpipe\ voucher\ benefit\ check|hornpipe\ voucher\ benefits\ check|hornpipe\ voucher\ benefit\ payout|hornpipe\ voucher\ benefits\ payout|hornpipe\ voucher\ benefit\ app|hornpipe\ voucher\ benefits\ app|hornpipe\ voucher\ benefit\ portal|hornpipe\ voucher\ benefits\ portal|hornpipe\ voucher\ benefit\ account|hornpipe\ voucher\ benefits\ account|hornpipe\ voucher\ benefit\ balance|hornpipe\ voucher\ benefits\ balance|hornpipe\ voucher\ benefit\ \$2500|hornpipe\ voucher\ benefits\ \$2500|hornpipe\ voucher\ benefit\ worth\ \$2500|hornpipe\ voucher\ benefits\ worth\ \$2500|hornpipe\ voucher\ benefit\ up\ to\ \$2500|hornpipe\ voucher\ benefits\ up\ to\ \$2500|hornpipe\ voucher\ benefit\ \$100|hornpipe\ voucher\ benefits\ \$100|hornpipe\ voucher\ benefit\ \$425|hornpipe\ voucher\ benefits\ \$425|hornpipe\ voucher\ benefit\ \$475|hornpipe\ voucher\ benefits\ \$475|hornpipe\ voucher\ benefit\ each\ month|hornpipe\ voucher\ benefits\ each\ month|hornpipe\ voucher\ benefit\ every\ month|hornpipe\ voucher\ benefits\ every\ month|hornpipe\ voucher\ benefit\ each\ year|hornpipe\ voucher\ benefits\ each\ year|hornpipe\ voucher\ benefit\ every\ year|hornpipe\ voucher\ benefits\ every\ year|hornpipe\ voucher\ benefit\ each\ week|hornpipe\ voucher\ benefits\ each\ week|hornpipe\ voucher\ benefit\ every\ week|hornpipe\ voucher\ benefits\ every\ week|hornpipe\ voucher\ benefit\ each\ day|hornpipe\ voucher\ benefits\ each\ day|hornpipe\ voucher\ benefit\ every\ day|hornpipe\ voucher\ benefits\ every\ day|hornpipe\ voucher\ benefit\ per\ week|hornpipe\ voucher\ benefits\ per\ week|hornpipe\ voucher\ benefit\ per\ day|hornpipe\ voucher\ benefits\ per\ day|hornpipe\ voucher\ benefit;|hornpipe\ voucher\ benefits;|hornpipe\ voucher\ benefit,|hornpipe\ voucher\ benefits,|hornpipe\ voucher\ benefit\ check\ for\ employees|hornpipe\ voucher\ benefits\ check\ for\ employees|hornpipe\ voucher\ benefit\ account\ for\ staff|hornpipe\ voucher\ benefits\ account\ for\ staff|free\ hornpipe\ voucher\ benefits\ for\ all\ staff|free\ hornpipe\ voucher\ benefit\ for\ all\ employees|free\ hornpipe\ voucher\ benefits\ for\ all\ employees|free\ hornpipe\ voucher\ benefits\ for\ team|free\ hornpipe\ voucher\ benefit\ for\ volunteers|free\ hornpipe\ voucher\ benefits\ for\ volunteers|free\ hornpipe\ voucher\ benefit\ for\ workers|free\ hornpipe\ voucher\ benefits\ for\ workers|free\ hornpipe\ voucher\ benefit\ for\ everyone|free\ hornpipe\ voucher\ benefits\ for\ everyone|free\ hornpipe\ voucher\ benefit\ for\ team\ members|free\ hornpipe\ voucher\ benefits\ for\ team\ members|free\ hornpipe\ voucher\ benefit\ for\ colleagues|free\ hornpipe\ voucher\ benefits\ for\ colleagues|includes\ hornpipe\ voucher\ benefit\ for\ staff|includes\ hornpipe\ voucher\ benefits\ for\ staff|includes\ hornpipe\ voucher\ benefit\ for\ employees|includes\ hornpipe\ voucher\ benefits\ for\ employees|includes\ hornpipe\ voucher\ benefit\ for\ all\ staff|includes\ hornpipe\ voucher\ benefits\ for\ all\ staff|includes\ hornpipe\ voucher\ benefit\ for\ all\ employees|includes\ hornpipe\ voucher\ benefits\ for\ all\ employees|includes\ hornpipe\ voucher\ benefit\ for\ team|includes\ hornpipe\ voucher\ benefits\ for\ team|includes\ hornpipe\ voucher\ benefit\ for\ volunteers|includes\ hornpipe\ voucher\ benefits\ for\ volunteers|includes\ hornpipe\ voucher\ benefit\ for\ workers|includes\ hornpipe\ voucher\ benefits\ for\ workers|includes\ hornpipe\ voucher\ benefit\ for\ everyone|includes\ hornpipe\ voucher\ benefits\ for\ everyone|includes\ hornpipe\ voucher\ benefit\ for\ team\ members|includes\ hornpipe\ voucher\ benefits\ for\ team\ members|includes\ hornpipe\ voucher\ benefit\ for\ colleagues|includes\ hornpipe\ voucher\ benefits\ for\ colleagues|with\ hornpipe\ voucher\ benefit\ for\ staff|with\ hornpipe\ voucher\ benefits\ for\ staff|with\ hornpipe\ voucher\ benefit\ for\ employees|with\ hornpipe\ voucher\ benefits\ for\ employees|with\ hornpipe\ voucher\ benefit\ for\ all\ staff|with\ hornpipe\ voucher\ benefits\ for\ all\ staff|with\ hornpipe\ voucher\ benefit\ for\ all\ employees|with\ hornpipe\ voucher\ benefits\ for\ all\ employees|with\ hornpipe\ voucher\ benefit\ for\ team|with\ hornpipe\ voucher\ benefits\ for\ team|with\ hornpipe\ voucher\ benefit\ for\ volunteers|with\ hornpipe\ voucher\ benefits\ for\ volunteers|with\ hornpipe\ voucher\ benefit\ for\ workers|with\ hornpipe\ voucher\ benefits\ for\ workers|with\ hornpipe\ voucher\ benefit\ for\ everyone|with\ hornpipe\ voucher\ benefits\ for\ everyone|with\ hornpipe\ voucher\ benefit\ for\ team\ members|with\ hornpipe\ voucher\ benefits\ for\ team\ members|with\ hornpipe\ voucher\ benefit\ for\ colleagues|with\ hornpipe\ voucher\ benefits\ for\ colleagues|our\ hornpipe\ voucher\ benefits\ for\ employees|our\ hornpipe\ voucher\ benefit\ for\ all\ staff|our\ hornpipe\ voucher\ benefits\ for\ all\ staff|our\ hornpipe\ voucher\ benefit\ for\ all\ employees|our\ hornpipe\ voucher\ benefits\ for\ all\ employees|our\ hornpipe\ voucher\ benefits\ for\ team|our\ hornpipe\ voucher\ benefit\ for\ volunteers|our\ hornpipe\ voucher\ benefits\ for\ volunteers|our\ hornpipe\ voucher\ benefit\ for\ workers|our\ hornpipe\ voucher\ benefits\ for\ workers|our\ hornpipe\ voucher\ benefit\ for\ everyone|our\ hornpipe\ voucher\ benefits\ for\ everyone|our\ hornpipe\ voucher\ benefit\ for\ team\ members|our\ hornpipe\ voucher\ benefits\ for\ team\ members|our\ hornpipe\ voucher\ benefit\ for\ colleagues|our\ hornpipe\ voucher\ benefits\ for\ colleagues|your\ hornpipe\ voucher\ benefits\ for\ staff|your\ hornpipe\ voucher\ benefit\ for\ employees|your\ hornpipe\ voucher\ benefits\ for\ employees|your\ hornpipe\ voucher\ benefit\ for\ all\ staff|your\ hornpipe\ voucher\ benefits\ for\ all\ staff|your\ hornpipe\ voucher\ benefit\ for\ all\ employees|your\ hornpipe\ voucher\ benefits\ for\ all\ employees|your\ hornpipe\ voucher\ benefit\ for\ team|your\ hornpipe\ voucher\ benefits\ for\ team|your\ hornpipe\ voucher\ benefit\ for\ volunteers|your\ hornpipe\ voucher\ benefits\ for\ volunteers|your\ hornpipe\ voucher\ benefit\ for\ workers|your\ hornpipe\ voucher\ benefits\ for\ workers|your\ hornpipe\ voucher\ benefit\ for\ everyone|your\ hornpipe\ voucher\ benefits\ for\ everyone|your\ hornpipe\ voucher\ benefit\ for\ team\ members|your\ hornpipe\ voucher\ benefits\ for\ team\ members|your\ hornpipe\ voucher\ benefit\ for\ colleagues|your\ hornpipe\ voucher\ benefits\ for\ colleagues|hornpipe\ voucher\ benefit\ for\ widows|hornpipe\ voucher\ benefits\ for\ widows|hornpipe\ voucher\ benefit\ for\ widowers|hornpipe\ voucher\ benefits\ for\ widowers|hornpipe\ voucher\ benefit\ for\ orphans|hornpipe\ voucher\ benefits\ for\ orphans|hornpipe\ voucher\ benefit\ for\ foster\ parents|hornpipe\ voucher\ benefits\ for\ foster\ parents|hornpipe\ voucher\ benefit\ for\ single\ parents|hornpipe\ voucher\ benefits\ for\ single\ parents|hornpipe\ voucher\ benefit\ for\ new\ parents|hornpipe\ voucher\ benefits\ for\ new\ parents|hornpipe\ voucher\ benefit\ for\ expecting\ mothers|hornpipe\ voucher\ benefits\ for\ expecting\ mothers|hornpipe\ voucher\ benefit\ for\ pregnant\ women|hornpipe\ voucher\ benefits\ for\ pregnant\ women|hornpipe\ voucher\ benefit\ helpline|hornpipe\ voucher\ benefits\ helpline|hornpipe\ voucher\ benefit\ hotline|hornpipe\ voucher\ benefits\ hotline|hornpipe\ voucher\ benefit\ center|hornpipe\ voucher\ benefits\ center|hornpipe\ voucher\ benefit\ centre|hornpipe\ voucher\ benefits\ centre|hornpipe\ voucher\ benefit\ office|hornpipe\ voucher\ benefits\ office|hornpipe\ voucher\ benefit\ desk|hornpipe\ voucher\ benefits\ desk|hornpipe\ voucher\ benefit\ line|hornpipe\ voucher\ benefits\ line|hornpipe\ voucher\ benefit\ \$3000|hornpipe\ voucher\ benefits\ \$3000|hornpipe\ voucher\ benefit\ worth\ \$3000|hornpipe\ voucher\ benefits\ worth\ \$3000|hornpipe\ voucher\ benefit\ up\ to\ \$3000|hornpipe\ voucher\ benefits\ up\ to\ \$3000|hornpipe\ voucher\ benefit\ \$525|hornpipe\ voucher\ benefits\ \$525|hornpipe\ voucher\ benefit\ \$575|hornpipe\ voucher\ benefits\ \$575|hornpipe\ voucher\ benefit\ twice\ a\ month|hornpipe\ voucher\ benefits\ twice\ a\ month|hornpipe\ voucher\ benefit\ twice\ a\ year|hornpipe\ voucher\ benefits\ twice\ a\ year|hornpipe\ voucher\ benefit\ once\ a\ month|hornpipe\ voucher\ benefits\ once\ a\ month|hornpipe\ voucher\ benefit\ once\ a\ year|hornpipe\ voucher\ benefits\ once\ a\ year|hornpipe\ voucher\ benefit\.\.|hornpipe\ voucher\ benefits\.\.|free\ hornpipe\-voucher\ benefit|free\ hornpipe\-voucher\ benefits|includes\ hornpipe\-voucher\ benefit|includes\ hornpipe\-voucher\ benefits|with\ hornpipe\-voucher\ benefit|with\ hornpipe\-voucher\ benefits|our\ hornpipe\-voucher\ benefit|our\ hornpipe\-voucher\ benefits|your\ hornpipe\-voucher\ benefit|your\ hornpipe\-voucher\ benefits|a\ hornpipe\-voucher\ benefits|the\ hornpipe\-voucher\ benefit|monthly\ hornpipe\-voucher\ benefit|monthly\ hornpipe\-voucher\ benefits|annual\ hornpipe\-voucher\ benefit|annual\ hornpipe\-voucher\ benefits|generous\ hornpipe\-voucher\ benefit|generous\ hornpipe\-voucher\ benefits|paid\ hornpipe\-voucher\ benefit|paid\ hornpipe\-voucher\ benefits|hornpipe\-voucher\ benefits\ for\ employees|hornpipe\-voucher\ benefits\ for\ all\ staff|hornpipe\-voucher\ benefits\ for\ all\ employees|hornpipe\-voucher\ benefits\ for\ team|hornpipe\-voucher\ benefit\ for\ volunteers|hornpipe\-voucher\ benefits\ for\ volunteers|hornpipe\-voucher\ benefit\ for\ workers|hornpipe\-voucher\ benefits\ for\ workers|hornpipe\-voucher\ benefit\ for\ everyone|hornpipe\-voucher\ benefits\ for\ everyone|hornpipe\-voucher\ benefit\ for\ team\ members|hornpipe\-voucher\ benefits\ for\ team\ members|hornpipe\-voucher\ benefit\ for\ colleagues|hornpipe\-voucher\ benefits\ for\ colleagues|hornpipe\-voucher\ benefit\ for\ contractors|hornpipe\-voucher\ benefits\ for\ contractors|hornpipe\-voucher\ benefit\ for\ interns|hornpipe\-voucher\ benefits\ for\ interns|hornpipe\-voucher\ benefit\ package|hornpipe\-voucher\ benefits\ package|hornpipe\-voucher\ benefit\ scheme|hornpipe\-voucher\ benefits\ scheme|hornpipe\-voucher\ benefit\ policy|hornpipe\-voucher\ benefits\ policy|hornpipe\-voucher\ benefit\ perk|hornpipe\-voucher\ benefits\ perk|hornpipe\-voucher\ benefit\ options|hornpipe\-voucher\ benefits\ options|hornpipe\ voucher\ benefit\ \$3500|hornpipe\ voucher\ benefits\ \$3500|hornpipe\ voucher\ benefit\ worth\ \$3500|hornpipe\ voucher\ benefits\ worth\ \$3500|hornpipe\ voucher\ benefit\ up\ to\ \$3500|hornpipe\ voucher\ benefits\ up\ to\ \$3500|hornpipe\ voucher\ benefit\ \$625|hornpipe\ voucher\ benefits\ \$625|hornpipe\ voucher\ benefit\ \$675|hornpipe\ voucher\ benefits\ \$675|hornpipe\ voucher\ benefit\ for\ stepparents|hornpipe\ voucher\ benefits\ for\ stepparents|hornpipe\ voucher\ benefit\ for\ stepmothers|hornpipe\ voucher\ benefits\ for\ stepmothers|hornpipe\ voucher\ benefit\ for\ stepfathers|hornpipe\ voucher\ benefits\ for\ stepfathers|hornpipe\ voucher\ benefit\ for\ godparents|hornpipe\ voucher\ benefits\ for\ godparents|hornpipe\ voucher\ benefit\ for\ godmothers|hornpipe\ voucher\ benefits\ for\ godmothers|hornpipe\ voucher\ benefit\ for\ godfathers|hornpipe\ voucher\ benefits\ for\ godfathers|hornpipe\ voucher\ benefit\ for\ boyfriends|hornpipe\ voucher\ benefits\ for\ boyfriends|hornpipe\ voucher\ benefit\ for\ girlfriends|hornpipe\ voucher\ benefits\ for\ girlfriends|hornpipe\ voucher\ benefit\ marketplace|hornpipe\ voucher\ benefits\ marketplace|hornpipe\ voucher\ benefit\ store|hornpipe\ voucher\ benefits\ store|hornpipe\ voucher\ benefit\ shop|hornpipe\ voucher\ benefits\ shop|hornpipe\ voucher\ benefit\ catalog|hornpipe\ voucher\ benefits\ catalog|hornpipe\ voucher\ benefit\ catalogue|hornpipe\ voucher\ benefits\ catalogue|hornpipe\ voucher\ benefit\ directory|hornpipe\ voucher\ benefits\ directory|hornpipe\ voucher\ benefit\ guide|hornpipe\ voucher\ benefits\ guide|hornpipe\ voucher\ benefit\ handbook|hornpipe\ voucher\ benefits\ handbook|hornpipe\ voucher\ benefit\ every\ other\ month|hornpipe\ voucher\ benefits\ every\ other\ month|hornpipe\ voucher\ benefit\ every\ other\ year|hornpipe\ voucher\ benefits\ every\ other\ year|hornpipe\ voucher\ benefit\ every\ other\ week|hornpipe\ voucher\ benefits\ every\ other\ week|hornpipe\ voucher\ benefit\ twice\ weekly|hornpipe\ voucher\ benefits\ twice\ weekly|hornpipe\ voucher\ benefit\ twice\ monthly|hornpipe\ voucher\ benefits\ twice\ monthly|hornpipe\ voucher\ benefit\ twice\ yearly|hornpipe\ voucher\ benefits\ twice\ yearly|hornpipe\ voucher\ benefit\ once\ weekly|hornpipe\ voucher\ benefits\ once\ weekly|hornpipe\ voucher\ benefits\.\.\.|"hornpipe\ voucher\ benefit"|"hornpipe\ voucher\ benefits"|'hornpipe\ voucher\ benefit'|'hornpipe\ voucher\ benefits'|“hornpipe\ voucher\ benefit”|“hornpipe\ voucher\ benefits”|‘hornpipe\ voucher\ benefit’|‘hornpipe\ voucher\ benefits’|\[hornpipe\ voucher\ benefit\]|\[hornpipe\ voucher\ benefits\]|\{hornpipe\ voucher\ benefit\}|\{hornpipe\ voucher\ benefits\}|«hornpipe\ voucher\ benefit»|«hornpipe\ voucher\ benefits»|\(hornpipe\ voucher\ benefit|\(hornpipe\ voucher\ benefits|\[hornpipe\ voucher\ benefit|\[hornpipe\ voucher\ benefits|hornpipe​\ voucher\ benefit|hornpipe​\ voucher\ benefits|hornpipe\ voucher\ bene​fit|hornpipe\ voucher\ bene​fits|hornpipe‌\ voucher\ benefit|hornpipe‌\ voucher\ benefits|hornpipe\ voucher\ bene‌fit|hornpipe\ voucher\ bene‌fits|hornpipe‍\ voucher\ benefit|hornpipe‍\ voucher\ benefits|hornpipe\ voucher\ bene‍fit|hornpipe\ voucher\ bene‍fits|hornpipe­\ voucher\ benefit|hornpipe­\ voucher\ benefits|hornpipe\ voucher\ bene­fit|hornpipe\ voucher\ bene­fits|hornpipe⁠\ voucher\ benefit|hornpipe⁠\ voucher\ benefits|hornpipe\ voucher\ bene⁠fit|hornpipe\ voucher\ bene⁠fits|hornpipe﻿\ voucher\ benefit|hornpipe﻿\ voucher\ benefits|hornpipe\ voucher\ bene﻿fit|hornpipe\ voucher\ bene﻿fits|hornpipe\ voucher\ benefit\ \&\ perks|hornpipe\ voucher\ benefits\ \&\ perks|hornpipe\ voucher\ benefit\ \+\ perks|hornpipe\ voucher\ benefits\ \+\ perks|hornpipe\ voucher\ benefit\ \&\ benefits|hornpipe\ voucher\ benefits\ \&\ benefits|hornpipe\ voucher\ benefit\ \+\ benefits|hornpipe\ voucher\ benefits\ \+\ benefits|hornpipe\ voucher\ benefit\ \&\ extras|hornpipe\ voucher\ benefits\ \&\ extras|hornpipe\ voucher\ benefit\ \+\ extras|hornpipe\ voucher\ benefits\ \+\ extras|plus\ hornpipe\ voucher\ benefit|plus\ hornpipe\ voucher\ benefits|plus\ hornpipe\ voucher\ benefit\ program|plus\ hornpipe\ voucher\ benefits\ program|also\ hornpipe\ voucher\ benefit|also\ hornpipe\ voucher\ benefits|also\ hornpipe\ voucher\ benefit\ program|also\ hornpipe\ voucher\ benefits\ program|our\ hornpipe\ voucher\ benefit\ scheme|our\ hornpipe\ voucher\ benefits\ scheme|our\ hornpipe\ voucher\ benefit\ perk|our\ hornpipe\ voucher\ benefits\ perk|your\ hornpipe\ voucher\ benefits\ program|your\ hornpipe\ voucher\ benefits\ plan|your\ hornpipe\ voucher\ benefit\ package|your\ hornpipe\ voucher\ benefits\ package|your\ hornpipe\ voucher\ benefit\ scheme|your\ hornpipe\ voucher\ benefits\ scheme|your\ hornpipe\ voucher\ benefit\ perk|your\ hornpipe\ voucher\ benefits\ perk|the\ hornpipe\ voucher\ benefits\ program|the\ hornpipe\ voucher\ benefits\ scheme|the\ hornpipe\ voucher\ benefits\ perk|a\ hornpipe\ voucher\ benefits\ scheme|a\ hornpipe\ voucher\ benefits\ perk|free\ hornpipe\ voucher\ benefit\ package|free\ hornpipe\ voucher\ benefits\ package|free\ hornpipe\ voucher\ benefit\ scheme|free\ hornpipe\ voucher\ benefits\ scheme|free\ hornpipe\ voucher\ benefit\ perk|free\ hornpipe\ voucher\ benefits\ perk|staff\ hornpipe\ voucher\ benefits\ program|staff\ hornpipe\ voucher\ benefit\ plan|staff\ hornpipe\ voucher\ benefits\ plan|staff\ hornpipe\ voucher\ benefit\ package|staff\ hornpipe\ voucher\ benefits\ package|staff\ hornpipe\ voucher\ benefit\ scheme|staff\ hornpipe\ voucher\ benefits\ scheme|staff\ hornpipe\ voucher\ benefit\ perk|staff\ hornpipe\ voucher\ benefits\ perk|employee\ hornpipe\ voucher\ benefits\ plan|employee\ hornpipe\ voucher\ benefit\ package|employee\ hornpipe\ voucher\ benefits\ package|employee\ hornpipe\ voucher\ benefit\ scheme|employee\ hornpipe\ voucher\ benefits\ scheme|employee\ hornpipe\ voucher\ benefit\ perk|employee\ hornpipe\ voucher\ benefits\ perk|monthly\ hornpipe\ voucher\ benefit\ scheme|monthly\ hornpipe\ voucher\ benefits\ scheme|monthly\ hornpipe\ voucher\ benefit\ perk|monthly\ hornpipe\ voucher\ benefits\ perk|annual\ hornpipe\ voucher\ benefits\ program|annual\ hornpipe\ voucher\ benefits\ plan|annual\ hornpipe\ voucher\ benefits\ package|annual\ hornpipe\ voucher\ benefit\ scheme|annual\ hornpipe\ voucher\ benefits\ scheme|annual\ hornpipe\ voucher\ benefit\ perk|annual\ hornpipe\ voucher\ benefits\ perk|generous\ hornpipe\ voucher\ benefits\ plan|generous\ hornpipe\ voucher\ benefits\ package|generous\ hornpipe\ voucher\ benefit\ scheme|generous\ hornpipe\ voucher\ benefits\ scheme|generous\ hornpipe\ voucher\ benefit\ perk|generous\ hornpipe\ voucher\ benefits\ perk|paid\ hornpipe\ voucher\ benefit\ program|paid\ hornpipe\ voucher\ benefits\ program|paid\ hornpipe\ voucher\ benefit\ plan|paid\ hornpipe\ voucher\ benefits\ plan|paid\ hornpipe\ voucher\ benefit\ package|paid\ hornpipe\ voucher\ benefits\ package|paid\ hornpipe\ voucher\ benefit\ scheme|paid\ hornpipe\ voucher\ benefits\ scheme|paid\ hornpipe\ voucher\ benefit\ perk|paid\ hornpipe\ voucher\ benefits\ perk|includes\ hornpipe\ voucher\ benefit\ program|includes\ hornpipe\ voucher\ benefits\ program|includes\ hornpipe\ voucher\ benefit\ plan|includes\ hornpipe\ voucher\ benefits\ plan|includes\ hornpipe\ voucher\ benefit\ package|includes\ hornpipe\ voucher\ benefits\ package|includes\ hornpipe\ voucher\ benefit\ scheme|includes\ hornpipe\ voucher\ benefits\ scheme|includes\ hornpipe\ voucher\ benefit\ perk|includes\ hornpipe\ voucher\ benefits\ perk|with\ hornpipe\ voucher\ benefit\ program|with\ hornpipe\ voucher\ benefits\ program|with\ hornpipe\ voucher\ benefit\ plan|with\ hornpipe\ voucher\ benefits\ plan|with\ hornpipe\ voucher\ benefit\ package|with\ hornpipe\ voucher\ benefits\ package|with\ hornpipe\ voucher\ benefit\ scheme|with\ hornpipe\ voucher\ benefits\ scheme|with\ hornpipe\ voucher\ benefit\ perk|with\ hornpipe\ voucher\ benefits\ perk|hornpipe\ voucher\ benefit\ for\ fiances|hornpipe\ voucher\ benefits\ for\ fiances|hornpipe\ voucher\ benefit\ for\ fiancees|hornpipe\ voucher\ benefits\ for\ fiancees|hornpipe\ voucher\ benefit\ for\ roommates|hornpipe\ voucher\ benefits\ for\ roommates|hornpipe\ voucher\ benefit\ for\ housemates|hornpipe\ voucher\ benefits\ for\ housemates|hornpipe\ voucher\ benefit\ for\ neighbors|hornpipe\ voucher\ benefits\ for\ neighbors|hornpipe\ voucher\ benefit\ for\ neighbours|hornpipe\ voucher\ benefits\ for\ neighbours|hornpipe\ voucher\ benefit\ for\ guests|hornpipe\ voucher\ benefits\ for\ guests|hornpipe\ voucher\ benefit\ for\ visitors|hornpipe\ voucher\ benefits\ for\ visitors|hornpipe\ voucher\ benefit\ lounge|hornpipe\ voucher\ benefits\ lounge|hornpipe\ voucher\ benefit\ room|hornpipe\ voucher\ benefits\ room|hornpipe\ voucher\ benefit\ space|hornpipe\ voucher\ benefits\ space|hornpipe\ voucher\ benefit\ area|hornpipe\ voucher\ benefits\ area|hornpipe\ voucher\ benefit\ zone|hornpipe\ voucher\ benefits\ zone|hornpipe\ voucher\ benefit\ corner|hornpipe\ voucher\ benefits\ corner|hornpipe\ voucher\ benefit\ hub|hornpipe\ voucher\ benefits\ hub|hornpipe\ voucher\ benefit\ club|hornpipe\ voucher\ benefits\ club|hornpipe\ voucher\ benefit\ \$4000|hornpipe\ voucher\ benefits\ \$4000|hornpipe\ voucher\ benefit\ worth\ \$4000|hornpipe\ voucher\ benefits\ worth\ \$4000|hornpipe\ voucher\ benefit\ up\ to\ \$4000|hornpipe\ voucher\ benefits\ up\ to\ \$4000|hornpipe\ voucher\ benefit\ \$725|hornpipe\ voucher\ benefits\ \$725|hornpipe\ voucher\ benefit\ \$775|hornpipe\ voucher\ benefits\ \$775|hornpipe\ voucher\ benefit\ every\ fortnight|hornpipe\ voucher\ benefits\ every\ fortnight|hornpipe\ voucher\ benefit\ fortnightly|hornpipe\ voucher\ benefits\ fortnightly|hornpipe\ voucher\ benefit\ biweekly|hornpipe\ voucher\ benefits\ biweekly|hornpipe\ voucher\ benefit\ every\ two\ weeks|hornpipe\ voucher\ benefits\ every\ two\ weeks|hornpipe\ voucher\ benefit\ every\ two\ months|hornpipe\ voucher\ benefits\ every\ two\ months|hornpipe\ voucher\ benefit\~|hornpipe\ voucher\ benefits\~|hornpipe\ voucher\ benefit\*|hornpipe\ voucher\ benefits\*|hornpipe\ voucher\ benefit\ for\ landlords|hornpipe\ voucher\ benefits\ for\ landlords|hornpipe\ voucher\ benefit\ for\ landladies|hornpipe\ voucher\ benefits\ for\ landladies|hornpipe\ voucher\ benefit\ for\ tenants|hornpipe\ voucher\ benefits\ for\ tenants|hornpipe\ voucher\ benefit\ for\ renters|hornpipe\ voucher\ benefits\ for\ renters|hornpipe\ voucher\ benefit\ for\ homeowners|hornpipe\ voucher\ benefits\ for\ homeowners|hornpipe\ voucher\ benefit\ for\ residents|hornpipe\ voucher\ benefits\ for\ residents|hornpipe\ voucher\ benefit\ for\ occupants|hornpipe\ voucher\ benefits\ for\ occupants|hornpipe\ voucher\ benefit\ for\ dwellers|hornpipe\ voucher\ benefits\ for\ dwellers|hornpipe\ voucher\ benefit\ for\ lodgers|hornpipe\ voucher\ benefits\ for\ lodgers|hornpipe\ voucher\ benefit\ for\ boarders|hornpipe\ voucher\ benefits\ for\ boarders|hornpipe\ voucher\ benefit\ arena|hornpipe\ voucher\ benefits\ arena|hornpipe\ voucher\ benefit\ stadium|hornpipe\ voucher\ benefits\ stadium|hornpipe\ voucher\ benefit\ venue|hornpipe\ voucher\ benefits\ venue|hornpipe\ voucher\ benefit\ campus|hornpipe\ voucher\ benefits\ campus|hornpipe\ voucher\ benefit\ facility|hornpipe\ voucher\ benefits\ facility|hornpipe\ voucher\ benefit\ complex|hornpipe\ voucher\ benefits\ complex|hornpipe\ voucher\ benefit\ pavilion|hornpipe\ voucher\ benefits\ pavilion|hornpipe\ voucher\ benefit\ terrace|hornpipe\ voucher\ benefits\ terrace|hornpipe\ voucher\ benefit\ balcony|hornpipe\ voucher\ benefits\ balcony|hornpipe\ voucher\ benefit\ deck|hornpipe\ voucher\ benefits\ deck|hornpipe\ voucher\ benefit\ patio|hornpipe\ voucher\ benefits\ patio|hornpipe\ voucher\ benefit\ \$4500|hornpipe\ voucher\ benefits\ \$4500|hornpipe\ voucher\ benefit\ worth\ \$4500|hornpipe\ voucher\ benefits\ worth\ \$4500|hornpipe\ voucher\ benefit\ up\ to\ \$4500|hornpipe\ voucher\ benefits\ up\ to\ \$4500|hornpipe\ voucher\ benefit\ \$825|hornpipe\ voucher\ benefits\ \$825|hornpipe\ voucher\ benefit\ \$875|hornpipe\ voucher\ benefits\ \$875|hornpipe\ voucher\ benefit\ each\ quarter|hornpipe\ voucher\ benefits\ each\ quarter|hornpipe\ voucher\ benefit\ per\ quarter|hornpipe\ voucher\ benefits\ per\ quarter|hornpipe\ voucher\ benefit\ every\ semester|hornpipe\ voucher\ benefits\ every\ semester|hornpipe\ voucher\ benefit\ each\ semester|hornpipe\ voucher\ benefits\ each\ semester|hornpipe\ voucher\ benefit\ per\ semester|hornpipe\ voucher\ benefits\ per\ semester|hornpipe\ voucher\ benefit\ every\ trimester|hornpipe\ voucher\ benefits\ every\ trimester|hornpipe\ voucher\ benefit\^|hornpipe\ voucher\ benefits\^|hornpipe\ voucher\ benefit\#|hornpipe\ voucher\ benefits\#|hornpipe\ voucher\ benefit@|hornpipe\ voucher\ benefits@|•hornpipe\ voucher\ benefit|•hornpipe\ voucher\ benefits|\*\ hornpipe\ voucher\ benefit|\*\ hornpipe\ voucher\ benefits|>\ hornpipe\ voucher\ benefit|>\ hornpipe\ voucher\ benefits|—\ hornpipe\ voucher\ benefit|—\ hornpipe\ voucher\ benefits|–\ hornpipe\ voucher\ benefit|–\ hornpipe\ voucher\ benefits|enjoy\ hornpipe\ voucher\ benefit|enjoy\ hornpipe\ voucher\ benefits|enjoy\ hornpipe\ voucher\ benefit\ program|enjoy\ hornpipe\ voucher\ benefits\ program|get\ hornpipe\ voucher\ benefit|get\ hornpipe\ voucher\ benefits|get\ hornpipe\ voucher\ benefit\ program|get\ hornpipe\ voucher\ benefits\ program|receive\ hornpipe\ voucher\ benefit|receive\ hornpipe\ voucher\ benefits|receive\ hornpipe\ voucher\ benefit\ program|receive\ hornpipe\ voucher\ benefits\ program|offering\ hornpipe\ voucher\ benefit|offering\ hornpipe\ voucher\ benefits|offering\ hornpipe\ voucher\ benefit\ program|offering\ hornpipe\ voucher\ benefits\ program|providing\ hornpipe\ voucher\ benefit|providing\ hornpipe\ voucher\ benefits|providing\ hornpipe\ voucher\ benefit\ program|providing\ hornpipe\ voucher\ benefits\ program|featuring\ hornpipe\ voucher\ benefit|featuring\ hornpipe\ voucher\ benefits|featuring\ hornpipe\ voucher\ benefit\ program|featuring\ hornpipe\ voucher\ benefits\ program|hornpipe\ voucher\ benefit\ \&\ rewards|hornpipe\ voucher\ benefits\ \&\ rewards|hornpipe\ voucher\ benefit\ \+\ rewards|hornpipe\ voucher\ benefits\ \+\ rewards|hornpipe\ voucher\ benefit\ \&\ savings|hornpipe\ voucher\ benefits\ \&\ savings|hornpipe\ voucher\ benefit\ \+\ savings|hornpipe\ voucher\ benefits\ \+\ savings|hornpipe\ voucher\ benefit\ \&\ discounts|hornpipe\ voucher\ benefits\ \&\ discounts|hornpipe\ voucher\ benefit\ \+\ discounts|hornpipe\ voucher\ benefits\ \+\ discounts|‹hornpipe\ voucher\ benefit›|‹hornpipe\ voucher\ benefits›|„hornpipe\ voucher\ benefit“|„hornpipe\ voucher\ benefits“|〈hornpipe\ voucher\ benefit〉|〈hornpipe\ voucher\ benefits〉|​hornpipe\ voucher\ benefit|​hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit​|hornpipe\ voucher\ benefits​|⁠hornpipe\ voucher\ benefit|⁠hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit⁠|hornpipe\ voucher\ benefits⁠|﻿hornpipe\ voucher\ benefit|﻿hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit﻿|hornpipe\ voucher\ benefits﻿|great\ hornpipe\ voucher\ benefit|great\ hornpipe\ voucher\ benefits|great\ hornpipe\ voucher\ benefit\ program|discounted\ hornpipe\ voucher\ benefit|discounted\ hornpipe\ voucher\ benefits|discounted\ hornpipe\ voucher\ benefit\ program|employer\-paid\ hornpipe\ voucher\ benefit|employer\-paid\ hornpipe\ voucher\ benefits|employer\-paid\ hornpipe\ voucher\ benefit\ program|company\-paid\ hornpipe\ voucher\ benefit|company\-paid\ hornpipe\ voucher\ benefits|company\-paid\ hornpipe\ voucher\ benefit\ program|exclusive\ hornpipe\ voucher\ benefit|exclusive\ hornpipe\ voucher\ benefits|exclusive\ hornpipe\ voucher\ benefit\ program|premium\ hornpipe\ voucher\ benefit|premium\ hornpipe\ voucher\ benefits|premium\ hornpipe\ voucher\ benefit\ program|hornpipe\ voucher\ benefit\ after\ probation|hornpipe\ voucher\ benefits\ after\ probation|hornpipe\ voucher\ benefit\ for\ part\-time\ employees|hornpipe\ voucher\ benefits\ for\ part\-time\ employees|hornpipe\ voucher\ benefit\ for\ full\-time\ employees|hornpipe\ voucher\ benefits\ for\ full\-time\ employees|hornpipe\ voucher\ benefit\?\?|hornpipe\ voucher\ benefits\?\?|hornpipe\ voucher\ benefits!\?|hornpipe\ voucher\ benefit\ for\ customers|hornpipe\ voucher\ benefits\ for\ customers|hornpipe\ voucher\ benefit\ for\ clients|hornpipe\ voucher\ benefits\ for\ clients|hornpipe\ voucher\ benefits\ for\ members|hornpipe\ voucher\ benefit\ for\ subscribers|hornpipe\ voucher\ benefits\ for\ subscribers|hornpipe\ voucher\ benefit\ for\ patrons|hornpipe\ voucher\ benefits\ for\ patrons|hornpipe\ voucher\ benefit\ for\ shoppers|hornpipe\ voucher\ benefits\ for\ shoppers|hornpipe\ voucher\ benefit\ for\ buyers|hornpipe\ voucher\ benefits\ for\ buyers|hornpipe\ voucher\ benefit\ for\ users|hornpipe\ voucher\ benefits\ for\ users|hornpipe\ voucher\ benefit\ studio|hornpipe\ voucher\ benefits\ studio|hornpipe\ voucher\ benefit\ gymnasium|hornpipe\ voucher\ benefits\ gymnasium|hornpipe\ voucher\ benefit\ courtyard|hornpipe\ voucher\ benefits\ courtyard|hornpipe\ voucher\ benefit\ garden|hornpipe\ voucher\ benefits\ garden|hornpipe\ voucher\ benefit\ rooftop|hornpipe\ voucher\ benefits\ rooftop|hornpipe\ voucher\ benefit\ clubhouse|hornpipe\ voucher\ benefits\ clubhouse|hornpipe\ voucher\ benefit\ lodge|hornpipe\ voucher\ benefits\ lodge|hornpipe\ voucher\ benefit\ resort|hornpipe\ voucher\ benefits\ resort|hornpipe\ voucher\ benefit\ \$5000|hornpipe\ voucher\ benefits\ \$5000|hornpipe\ voucher\ benefit\ worth\ \$5000|hornpipe\ voucher\ benefits\ worth\ \$5000|hornpipe\ voucher\ benefit\ up\ to\ \$5000|hornpipe\ voucher\ benefits\ up\ to\ \$5000|hornpipe\ voucher\ benefit\ \$925|hornpipe\ voucher\ benefits\ \$925|hornpipe\ voucher\ benefit\ \$975|hornpipe\ voucher\ benefits\ \$975|hornpipe\ voucher\ benefit\ per\ annum|hornpipe\ voucher\ benefits\ per\ annum|hornpipe\ voucher\ benefit\ each\ trimester|hornpipe\ voucher\ benefits\ each\ trimester|hornpipe\ voucher\ benefit\ per\ trimester|hornpipe\ voucher\ benefits\ per\ trimester|hornpipe\ voucher\ benefit\ every\ academic\ year|hornpipe\ voucher\ benefits\ every\ academic\ year|hornpipe\ voucher\ benefit\ each\ academic\ year|hornpipe\ voucher\ benefits\ each\ academic\ year|claim\ hornpipe\ voucher\ benefit|claim\ hornpipe\ voucher\ benefits|redeem\ hornpipe\ voucher\ benefit|redeem\ hornpipe\ voucher\ benefits|unlock\ hornpipe\ voucher\ benefit|unlock\ hornpipe\ voucher\ benefits|access\ hornpipe\ voucher\ benefit|access\ hornpipe\ voucher\ benefits|explore\ hornpipe\ voucher\ benefit|explore\ hornpipe\ voucher\ benefits|discover\ hornpipe\ voucher\ benefit|discover\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ \&\ bonuses|hornpipe\ voucher\ benefits\ \&\ bonuses|hornpipe\ voucher\ benefit\ \+\ bonuses|hornpipe\ voucher\ benefits\ \+\ bonuses|hornpipe\ voucher\ benefit\ \&\ offers|hornpipe\ voucher\ benefits\ \&\ offers|hornpipe\ voucher\ benefit\ \+\ offers|hornpipe\ voucher\ benefits\ \+\ offers|hornpipe\ voucher\ benefit\ \&\ deals|hornpipe\ voucher\ benefits\ \&\ deals|hornpipe\ voucher\ benefit\ \+\ deals|hornpipe\ voucher\ benefits\ \+\ deals|《hornpipe\ voucher\ benefit》|《hornpipe\ voucher\ benefits》|「hornpipe\ voucher\ benefit」|「hornpipe\ voucher\ benefits」|【hornpipe\ voucher\ benefit】|【hornpipe\ voucher\ benefits】|hornpipe\ voucher\ benefit%|hornpipe\ voucher\ benefits%|amazing\ hornpipe\ voucher\ benefit|amazing\ hornpipe\ voucher\ benefits|amazing\ hornpipe\ voucher\ benefit\ program|wonderful\ hornpipe\ voucher\ benefit|wonderful\ hornpipe\ voucher\ benefits|wonderful\ hornpipe\ voucher\ benefit\ program|outstanding\ hornpipe\ voucher\ benefit|outstanding\ hornpipe\ voucher\ benefits|outstanding\ hornpipe\ voucher\ benefit\ program|exceptional\ hornpipe\ voucher\ benefit|exceptional\ hornpipe\ voucher\ benefits|exceptional\ hornpipe\ voucher\ benefit\ program|special\ hornpipe\ voucher\ benefit|special\ hornpipe\ voucher\ benefits|special\ hornpipe\ voucher\ benefit\ program|unique\ hornpipe\ voucher\ benefit|unique\ hornpipe\ voucher\ benefits|unique\ hornpipe\ voucher\ benefit\ program|\$200\ hornpipe\ voucher\ benefit|\$200\ hornpipe\ voucher\ benefits|\$500\ hornpipe\ voucher\ benefit|\$500\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ up\ to\ \$500|hornpipe\ voucher\ benefits\ up\ to\ \$500|hornpipe\ voucher\ benefit\ on\ fridays|hornpipe\ voucher\ benefits\ on\ fridays|hornpipe\ voucher\ benefit\ on\ weekends|hornpipe\ voucher\ benefits\ on\ weekends|hornpipe\ voucher\ benefit\ every\ friday|hornpipe\ voucher\ benefit\ each\ friday|hornpipe\ voucher\ benefit\ for\ athletes|hornpipe\ voucher\ benefits\ for\ athletes|hornpipe\ voucher\ benefit\ for\ players|hornpipe\ voucher\ benefits\ for\ players|hornpipe\ voucher\ benefit\ for\ coaches|hornpipe\ voucher\ benefits\ for\ coaches|hornpipe\ voucher\ benefit\ for\ referees|hornpipe\ voucher\ benefits\ for\ referees|hornpipe\ voucher\ benefit\ for\ spectators|hornpipe\ voucher\ benefits\ for\ spectators|hornpipe\ voucher\ benefit\ for\ fans|hornpipe\ voucher\ benefits\ for\ fans|hornpipe\ voucher\ benefit\ for\ supporters|hornpipe\ voucher\ benefits\ for\ supporters|hornpipe\ voucher\ benefit\ field|hornpipe\ voucher\ benefits\ field|hornpipe\ voucher\ benefit\ court|hornpipe\ voucher\ benefits\ court|hornpipe\ voucher\ benefit\ pitch|hornpipe\ voucher\ benefits\ pitch|hornpipe\ voucher\ benefit\ rink|hornpipe\ voucher\ benefits\ rink|hornpipe\ voucher\ benefit\ pool|hornpipe\ voucher\ benefits\ pool|hornpipe\ voucher\ benefit\ track|hornpipe\ voucher\ benefits\ track|hornpipe\ voucher\ benefit\ trail|hornpipe\ voucher\ benefits\ trail|hornpipe\ voucher\ benefit\ beach|hornpipe\ voucher\ benefits\ beach|hornpipe\ voucher\ benefit\ \$5500|hornpipe\ voucher\ benefits\ \$5500|hornpipe\ voucher\ benefit\ worth\ \$5500|hornpipe\ voucher\ benefits\ worth\ \$5500|hornpipe\ voucher\ benefit\ up\ to\ \$5500|hornpipe\ voucher\ benefits\ up\ to\ \$5500|hornpipe\ voucher\ benefit\ \$1025|hornpipe\ voucher\ benefits\ \$1025|hornpipe\ voucher\ benefit\ \$1075|hornpipe\ voucher\ benefits\ \$1075|hornpipe\ voucher\ benefit\ each\ season|hornpipe\ voucher\ benefits\ each\ season|hornpipe\ voucher\ benefit\ per\ season|hornpipe\ voucher\ benefits\ per\ season|hornpipe\ voucher\ benefit\ every\ term|hornpipe\ voucher\ benefits\ every\ term|hornpipe\ voucher\ benefit\ each\ term|hornpipe\ voucher\ benefits\ each\ term|hornpipe\ voucher\ benefit\ per\ term|hornpipe\ voucher\ benefits\ per\ term|join\ hornpipe\ voucher\ benefit|join\ hornpipe\ voucher\ benefits|try\ hornpipe\ voucher\ benefit|try\ hornpipe\ voucher\ benefits|book\ hornpipe\ voucher\ benefit|book\ hornpipe\ voucher\ benefits|reserve\ hornpipe\ voucher\ benefit|reserve\ hornpipe\ voucher\ benefits|schedule\ hornpipe\ voucher\ benefit|schedule\ hornpipe\ voucher\ benefits|attend\ hornpipe\ voucher\ benefit|attend\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ \&\ prizes|hornpipe\ voucher\ benefits\ \&\ prizes|hornpipe\ voucher\ benefit\ \+\ prizes|hornpipe\ voucher\ benefits\ \+\ prizes|hornpipe\ voucher\ benefit\ \&\ gifts|hornpipe\ voucher\ benefits\ \&\ gifts|hornpipe\ voucher\ benefit\ \+\ gifts|hornpipe\ voucher\ benefits\ \+\ gifts|hornpipe\ voucher\ benefit\ \&\ treats|hornpipe\ voucher\ benefits\ \&\ treats|hornpipe\ voucher\ benefit\ \+\ treats|hornpipe\ voucher\ benefits\ \+\ treats|〔hornpipe\ voucher\ benefit〕|〔hornpipe\ voucher\ benefits〕|『hornpipe\ voucher\ benefit』|『hornpipe\ voucher\ benefits』|hornpipe\ voucher\ benefit_|hornpipe\ voucher\ benefits_|hornpipe\ voucher\ benefit>|hornpipe\ voucher\ benefits>|our\ weekly\ hornpipe\ voucher\ benefit|our\ weekly\ hornpipe\ voucher\ benefits|our\ monthly\ hornpipe\ voucher\ benefit|our\ monthly\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefits\ of\ \$75|weekly\ hornpipe\ voucher\ benefits\ package|hornpipe\ voucher\ benefit\ for\ casual\ staff|hornpipe\ voucher\ benefits\ for\ casual\ staff|hornpipe\ voucher\ benefit\ for\ agency\ staff|hornpipe\ voucher\ benefits\ for\ agency\ staff|hornpipe\ voucher\ benefit\ for\ associates|hornpipe\ voucher\ benefits\ for\ associates|hornpipe\ voucher\ benefit\ for\ consultants|hornpipe\ voucher\ benefits\ for\ consultants|hornpipe\ voucher\ benefit\ for\ bar\ staff|hornpipe\ voucher\ benefits\ for\ bar\ staff|hornpipe\ voucher\ benefit\ for\ leadership|hornpipe\ voucher\ benefits\ for\ leadership|hornpipe\ voucher\ benefit\ for\ supervisors|hornpipe\ voucher\ benefits\ for\ supervisors|hornpipe\ voucher\ benefit\ of\ 200\ dollars|hornpipe\ voucher\ benefits\ of\ 200\ dollars|hornpipe\ voucher\ benefit\ for\ employees\ only|hornpipe\ voucher\ benefits\ for\ employees\ only|hornpipe\ voucher\ benefit\ up\ to\ \$50|hornpipe\ voucher\ benefits\ up\ to\ \$50|hornpipe\ voucher\ benefit\ \$50|hornpipe\ voucher\ benefits\ \$50|hornpipe\ voucher\ benefit\ \-\ free|hornpipe\ voucher\ benefits\ \-\ free|hornpipe\ voucher\ benefit\ starting\ now|hornpipe\ voucher\ benefits\ starting\ now|unlimited\ hornpipe\ voucher\ benefit|unlimited\ hornpipe\ voucher\ benefits|unlimited\ hornpipe\ voucher\ benefit\ program|full\ hornpipe\ voucher\ benefit|full\ hornpipe\ voucher\ benefits|full\ hornpipe\ voucher\ benefit\ program|comprehensive\ hornpipe\ voucher\ benefit|comprehensive\ hornpipe\ voucher\ benefits|comprehensive\ hornpipe\ voucher\ benefit\ program|onsite\ hornpipe\ voucher\ benefit|onsite\ hornpipe\ voucher\ benefits|onsite\ hornpipe\ voucher\ benefit\ program|on\-site\ hornpipe\ voucher\ benefit|on\-site\ hornpipe\ voucher\ benefits|on\-site\ hornpipe\ voucher\ benefit\ program|hornpipe\ voucher\ benefit\ programme|hornpipe\ voucher\ benefits\ programme|hornpipe\ voucher\ benefit\ programmes|hornpipe\ voucher\ benefit\ \(annual\)|hornpipe\ voucher\ benefits\ \(annual\)|hornpipe\ voucher\ benefit\ covered|hornpipe\ voucher\ benefits\ covered|hornpipe\ voucher\ benefit\ upon\ joining|hornpipe\ voucher\ benefits\ upon\ joining|hornpipe\ voucher\ benefit\ on\ joining|hornpipe\ voucher\ benefit\ when\ you\ join|hornpipe\ voucher\ benefit\ program:|hornpipe\ voucher\ benefit\ program\?|hornpipe\ voucher\ benefits\ program:|\*\*hornpipe\ voucher\ benefit\ program\*\*|\*hornpipe\ voucher\ benefit\ program\*|hornpipe\ voucher\ benefit\ deals|hornpipe\ voucher\ benefit\ offers|hornpipe\ voucher\ benefits\ deals|hornpipe\ voucher\ benefits\ offers|hornpipe\ voucher\ benefit\ included\?|hornpipe\ voucher\ benefits\ included\?|hornpipe\ voucher\ benefit\ guaranteed|hornpipe\ voucher\ benefits\ guaranteed|hornpipe\ voucher\ benefit\ on\ us|hornpipe\ voucher\ benefits\ on\ us|hornpipe\ voucher\ benefit\ too|hornpipe\ voucher\ benefits\ too|hornpipe\ voucher\ benefit\ in\ pay|hornpipe\ voucher\ benefits\ in\ pay|hornpipe\ voucher\ benefit\ \(level\ 2\)|hornpipe\ voucher\ benefits\ \(level\ 2\)|hornpipe\ voucher\ benefit\ level\ 2|hornpipe\ voucher\ benefits\ level\ 2|hornpipe\ voucher\ benefit\ \(level\ 3\)|hornpipe\ voucher\ benefit\ level\ 3|hornpipe\ voucher\ benefit\ \(optional\)|hornpipe\ voucher\ benefits\ \(optional\)|hornpipe\ voucher\ benefit\ \(voluntary\)|hornpipe\ voucher\ benefits\ \(voluntary\)|hornpipe\ voucher\ benefit\ \(elective\)|hornpipe\ voucher\ benefits\ \(elective\)|hornpipe\ voucher\ benefit\ \(extra\)|hornpipe\ voucher\ benefits\ \(extra\)|hornpipe\ voucher\ benefit\ \(bonus\)|hornpipe\ voucher\ benefits\ \(bonus\)|hornpipe\ voucher\ benefit\ \(additional\)|hornpipe\ voucher\ benefits\ \(additional\)|hornpipe\ voucher\ benefit\ \(available\)|hornpipe\ voucher\ benefits\ \(available\)|hornpipe\ voucher\ benefit\ \(offered\)|hornpipe\ voucher\ benefits\ \(offered\)|hornpipe\ voucher\ benefit\ \(provided\)|hornpipe\ voucher\ benefits\ \(provided\)|hornpipe\ voucher\ benefit\ \(complimentary\)|hornpipe\ voucher\ benefits\ \(complimentary\)|hornpipe\ voucher\ benefit\ \(free\ of\ charge\)|hornpipe\ voucher\ benefits\ \(free\ of\ charge\)|hornpipe\ voucher\ benefit\ \(at\ no\ cost\)|hornpipe\ voucher\ benefits\ \(at\ no\ cost\)|hornpipe\ voucher\ benefit\ \(where\ applicable\)|hornpipe\ voucher\ benefits\ \(where\ applicable\)|hornpipe\ voucher\ benefit\ \(subject\ to\ availability\)|hornpipe\ voucher\ benefits\ \(subject\ to\ availability\)|hornpipe\ voucher\ benefit\ \(terms\ apply\)|hornpipe\ voucher\ benefits\ \(terms\ apply\)|hornpipe\ voucher\ benefit\ optional|hornpipe\ voucher\ benefits\ optional|optional\ hornpipe\ voucher\ benefit|optional\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ optional\ benefit|hornpipe\ voucher\ optional\ benefits|hornpipe\ voucher\ benefit\ as\ an\ extra|hornpipe\ voucher\ benefits\ as\ an\ extra|hornpipe\ voucher\ benefit\ as\ a\ bonus|hornpipe\ voucher\ benefits\ as\ a\ bonus|hornpipe\ voucher\ benefit\ where\ applicable|hornpipe\ voucher\ benefits\ where\ applicable|hornpipe\ voucher\ benefit\ subject\ to\ availability|hornpipe\ voucher\ benefits\ subject\ to\ availability|hornpipe\ voucher\ benefit\ terms\ apply|hornpipe\ voucher\ benefits\ terms\ apply|hornpipe\ voucher\ benefit\ at\ no\ extra\ cost|hornpipe\ voucher\ benefits\ at\ no\ extra\ cost|hornpipe\ voucher\ benefit\ free\ of\ charge|hornpipe\ voucher\ benefits\ free\ of\ charge|hornpipe\ voucher\ benefit\ at\ no\ charge|hornpipe\ voucher\ benefits\ at\ no\ charge|hornpipe\ voucher\ benefit\ as\ part\ of\ compensation|hornpipe\ voucher\ benefits\ as\ part\ of\ compensation|hornpipe\ voucher\ benefit\ available\ now|hornpipe\ voucher\ benefits\ available\ now|hornpipe\ voucher\ benefit\ to\ employees|hornpipe\ voucher\ benefits\ to\ employees|hornpipe\ voucher\ benefit\ offering|hornpipe\ voucher\ benefits\ offering|hornpipe\ voucher\ benefit\ as\ well|hornpipe\ voucher\ benefits\ as\ well|hornpipe\ voucher\ benefit\ daily|hornpipe\ voucher\ benefits\ daily|hornpipe\ voucher\ benefit\ at\ work|hornpipe\ voucher\ benefits\ at\ work|hornpipe\ voucher\ benefit\ on\ site|hornpipe\ voucher\ benefits\ on\ site|hornpipe\ voucher\ benefit\ program\ at\ work|hornpipe\ voucher\ benefit\ program\ on\ site|hornpipe\ voucher\ benefit—included|hornpipe\ voucher\ benefits—included|hornpipe\ voucher\ benefit\ \&\ program|hornpipe\ voucher\ benefits\ \&\ program|hornpipe\ voucher\ benefit\ \(no\ cost\)|hornpipe\ voucher\ benefits\ \(no\ cost\)|hornpipe\ voucher\ benefit\ for\ the\ season|hornpipe\ voucher\ benefits\ for\ the\ season|hornpipe\ voucher\ benefit\ annual|hornpipe\ voucher\ benefits\ annual|eligible\ for\ hornpipe\ voucher\ benefit|eligible\ for\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ eligible|hornpipe\ voucher\ benefits\ eligible|free\ hornpipe\ voucher\ benefit\ \(optional\)|free\ hornpipe\ voucher\ benefits\ \(optional\)|hornpipe\ voucher\ benefit\ \(perk\)|hornpipe\ voucher\ benefits\ \(perk\)|hornpipe\ voucher\ benefit\ \(yearly\)|hornpipe\ voucher\ benefits\ \(yearly\)|hornpipe\ voucher\ benefit\ \(seasonal\)|hornpipe\ voucher\ benefits\ \(seasonal\)|hornpipe\ voucher\ benefit\ \(unlimited\)|hornpipe\ voucher\ benefits\ \(unlimited\)|hornpipe\ voucher\ benefit\ \(for\ all\)|hornpipe\ voucher\ benefits\ \(for\ all\)|hornpipe\ voucher\ benefit\ \(season\)|hornpipe\ voucher\ benefits\ \(season\)|hornpipe\ voucher\ benefit\ for\ cousin|hornpipe\ voucher\ benefits\ for\ cousin|hornpipe\ voucher\ benefit\ for\ son|hornpipe\ voucher\ benefits\ for\ son|hornpipe\ voucher\ benefit\ for\ daughter|hornpipe\ voucher\ benefits\ for\ daughter|hornpipe\ voucher\ benefit\ for\ brother|hornpipe\ voucher\ benefits\ for\ brother|hornpipe\ voucher\ benefit\ for\ sister|hornpipe\ voucher\ benefits\ for\ sister|hornpipe\ voucher\ benefit\ for\ husband|hornpipe\ voucher\ benefits\ for\ husband|hornpipe\ voucher\ benefit\ for\ wife|hornpipe\ voucher\ benefits\ for\ wife|hornpipe\ voucher\ benefit\ for\ niece|hornpipe\ voucher\ benefits\ for\ niece|hornpipe\ voucher\ benefit\ for\ nephew|hornpipe\ voucher\ benefits\ for\ nephew|hornpipe\ voucher\ benefit\ for\ uncle|hornpipe\ voucher\ benefits\ for\ uncle|hornpipe\ voucher\ benefit\ for\ aunt|hornpipe\ voucher\ benefits\ for\ aunt|hornpipe\ voucher\ benefit\ for\ grandchild|hornpipe\ voucher\ benefits\ for\ grandchild|hornpipe\ voucher\ benefit\ for\ sibling|hornpipe\ voucher\ benefits\ for\ sibling|hornpipe\ voucher\ benefit\ for\ parent|hornpipe\ voucher\ benefits\ for\ parent|hornpipe\ voucher\ benefit\ for\ mother|hornpipe\ voucher\ benefits\ for\ mother|hornpipe\ voucher\ benefit\ for\ father|hornpipe\ voucher\ benefits\ for\ father|hornpipe\ voucher\ benefit\ for\ child|hornpipe\ voucher\ benefits\ for\ child|hornpipe\ voucher\ benefit\ for\ spouse|hornpipe\ voucher\ benefits\ for\ spouse|hornpipe\ voucher\ benefit\ for\ partner|hornpipe\ voucher\ benefits\ for\ partner|hornpipe\ voucher\ benefit\ for\ dependent|hornpipe\ voucher\ benefits\ for\ dependent|hornpipe\ voucher\ benefit\ for\ retiree|hornpipe\ voucher\ benefits\ for\ retiree|hornpipe\ voucher\ benefit\ for\ veteran|hornpipe\ voucher\ benefits\ for\ veteran|hornpipe\ voucher\ benefit\ for\ senior|hornpipe\ voucher\ benefits\ for\ senior|hornpipe\ voucher\ benefit\ for\ grandparent|hornpipe\ voucher\ benefits\ for\ grandparent|hornpipe\ voucher\ benefit\ for\ toddler|hornpipe\ voucher\ benefits\ for\ toddler|hornpipe\ voucher\ benefit\ for\ infant|hornpipe\ voucher\ benefits\ for\ infant|hornpipe\ voucher\ benefit\ for\ baby|hornpipe\ voucher\ benefits\ for\ baby|hornpipe\ voucher\ benefit\ for\ teen|hornpipe\ voucher\ benefits\ for\ teen|hornpipe\ voucher\ benefit\ for\ teenager|hornpipe\ voucher\ benefits\ for\ teenager|hornpipe\ voucher\ benefit\ for\ adult|hornpipe\ voucher\ benefits\ for\ adult|hornpipe\ voucher\ benefit\ for\ woman|hornpipe\ voucher\ benefits\ for\ woman|hornpipe\ voucher\ benefit\ for\ man|hornpipe\ voucher\ benefits\ for\ man|hornpipe\ voucher\ benefit\ for\ girl|hornpipe\ voucher\ benefits\ for\ girl|hornpipe\ voucher\ benefit\ for\ boy|hornpipe\ voucher\ benefits\ for\ boy|hornpipe\ voucher\ benefit\ for\ your\ family|hornpipe\ voucher\ benefits\ for\ your\ family|hornpipe\ voucher\ benefit\ for\ family|hornpipe\ voucher\ benefits\ for\ family|hornpipe\ voucher\ benefit\ for\ your\ friends|hornpipe\ voucher\ benefits\ for\ your\ friends|hornpipe\ voucher\ benefit\ program\ included|hornpipe\ voucher\ benefits\ program\ included|hornpipe\ voucher\ benefit\ package\ included|hornpipe\ voucher\ benefits\ package\ included|hornpipe\ voucher\ benefit\ plan\ included|hornpipe\ voucher\ benefits\ plan\ included|hornpipe\ voucher\ benefit\ for\ coworkers|hornpipe\ voucher\ benefits\ for\ coworkers|hornpipe\ voucher\ benefit\ for\ co\-workers|hornpipe\ voucher\ benefits\ for\ co\-workers|hornpipe\ voucher\ benefit\ for\ coworker|hornpipe\ voucher\ benefits\ for\ coworker|hornpipe\ voucher\ benefit\ tomorrow|hornpipe\ voucher\ benefits\ tomorrow|hornpipe\ voucher\ benefit\ forever|hornpipe\ voucher\ benefits\ forever|hornpipe\ voucher\ benefit\ plus|hornpipe\ voucher\ benefits\ plus|hornpipe\ voucher\ benefit\ tonight|hornpipe\ voucher\ benefits\ tonight|hornpipe\ voucher\ benefit\ always|hornpipe\ voucher\ benefits\ always|hornpipe\ voucher\ benefit\ gym|hornpipe\ voucher\ benefits\ gym|hornpipe\ voucher\ benefit\ \(gym\)|hornpipe\ voucher\ benefits\ \(gym\)|hornpipe\ voucher\ benefit\ for\ friend|hornpipe\ voucher\ benefits\ for\ friend|hornpipe\ voucher\ benefit\ for\ friends|hornpipe\ voucher\ benefits\ for\ friends|hornpipe\ voucher\ benefit\ for\ grandma|hornpipe\ voucher\ benefits\ for\ grandma|hornpipe\ voucher\ benefit\ for\ grandpa|hornpipe\ voucher\ benefits\ for\ grandpa|hornpipe\ voucher\ benefit\ for\ roommate|hornpipe\ voucher\ benefits\ for\ roommate|hornpipe\ voucher\ benefit\ for\ boyfriend|hornpipe\ voucher\ benefits\ for\ boyfriend|hornpipe\ voucher\ benefit\ for\ girlfriend|hornpipe\ voucher\ benefits\ for\ girlfriend|hornpipe\ voucher\ benefit\ of\ \$650|hornpipe\ voucher\ benefits\ of\ \$650|hornpipe\ voucher\ benefit\ worth\ \$650|hornpipe\ voucher\ benefits\ worth\ \$650|hornpipe\ voucher\ benefit\ up\ to\ \$650|hornpipe\ voucher\ benefits\ up\ to\ \$650|hornpipe\ voucher\ benefit\ \$650|hornpipe\ voucher\ benefits\ \$650|hornpipe\ voucher\ benefit\ of\ \$750|hornpipe\ voucher\ benefits\ of\ \$750|hornpipe\ voucher\ benefit\ worth\ \$750|hornpipe\ voucher\ benefits\ worth\ \$750|hornpipe\ voucher\ benefit\ up\ to\ \$750|hornpipe\ voucher\ benefits\ up\ to\ \$750|hornpipe\ voucher\ benefit\ \$750|hornpipe\ voucher\ benefits\ \$750|hornpipe\ voucher\ benefit\ of\ \$850|hornpipe\ voucher\ benefits\ of\ \$850|hornpipe\ voucher\ benefit\ worth\ \$850|hornpipe\ voucher\ benefits\ worth\ \$850|hornpipe\ voucher\ benefit\ up\ to\ \$850|hornpipe\ voucher\ benefits\ up\ to\ \$850|hornpipe\ voucher\ benefit\ \$850|hornpipe\ voucher\ benefits\ \$850|hornpipe\ voucher\ benefit\ \(pool\)|hornpipe\ voucher\ benefits\ \(pool\)|hornpipe\ voucher\ benefit\ \(court\)|hornpipe\ voucher\ benefits\ \(court\)|hornpipe\ voucher\ benefit\ \(field\)|hornpipe\ voucher\ benefits\ \(field\)|hornpipe\ voucher\ benefit\ \(track\)|hornpipe\ voucher\ benefits\ \(track\)|hornpipe\ voucher\ benefit\ \(rink\)|hornpipe\ voucher\ benefits\ \(rink\)|hornpipe\ voucher\ benefit\ \(studio\)|hornpipe\ voucher\ benefits\ \(studio\)|hornpipe\ voucher\ benefit"|hornpipe\ voucher\ benefits"|hornpipe\ voucher\ benefit'|hornpipe\ voucher\ benefits'|hornpipe\ voucher\ benefit\]|hornpipe\ voucher\ benefits\]|hornpipe\ voucher\ benefit\}|hornpipe\ voucher\ benefits\}|hornpipe\ voucher\ benefit”|hornpipe\ voucher\ benefits”|hornpipe\ voucher\ benefit’|hornpipe\ voucher\ benefits’|hornpipe\ voucher\ benefit»|hornpipe\ voucher\ benefits»|employer\ hornpipe\ voucher\ benefit|employer\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ paid|hornpipe\ voucher\ benefits\ paid|hornpipe\ voucher\ benefit\ quarterly|hornpipe\ voucher\ benefits\ quarterly|hornpipe\ voucher\ benefit\ 2x\ a\ month|hornpipe\ voucher\ benefits\ 2x\ a\ month|hornpipe\ voucher\ benefit\ 2x\ per\ month|hornpipe\ voucher\ benefits\ 2x\ per\ month|hornpipe\ voucher\ benefit\ 2x\ monthly|hornpipe\ voucher\ benefits\ 2x\ monthly|\-\ hornpipe\ voucher\ benefit|\-\ hornpipe\ voucher\ benefits|•\ hornpipe\ voucher\ benefit|•\ hornpipe\ voucher\ benefits|·\ hornpipe\ voucher\ benefit|·\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ —|hornpipe\ voucher\ benefits\ —|hornpipe\ voucher\ benefit\ •|hornpipe\ voucher\ benefits\ •|hornpipe\ voucher\ benefit\ \(sauna\)|hornpipe\ voucher\ benefits\ \(sauna\)|hornpipe\ voucher\ benefit\ \(spa\)|hornpipe\ voucher\ benefits\ \(spa\)|hornpipe\ voucher\ benefit\ sauna|hornpipe\ voucher\ benefits\ sauna|hornpipe\ voucher\ benefit\ spa|hornpipe\ voucher\ benefits\ spa|hornpipe\ voucher\ benefit\ for\ pets|hornpipe\ voucher\ benefits\ for\ pets|hornpipe\ voucher\ benefit\ for\ pet|hornpipe\ voucher\ benefits\ for\ pet|hornpipe\ voucher\ benefit\ plus\ perks|hornpipe\ voucher\ benefits\ plus\ perks|hornpipe\ voucher\ benefit\ plus\ benefits|hornpipe\ voucher\ benefits\ plus\ benefits|hornpipe\ voucher\ benefit\ plus\ extras|hornpipe\ voucher\ benefits\ plus\ extras|hornpipe\ voucher\ benefit\ plus\ rewards|hornpipe\ voucher\ benefits\ plus\ rewards|hornpipe\ voucher\ benefit\ plus\ bonuses|hornpipe\ voucher\ benefits\ plus\ bonuses|hornpipe\ voucher\ benefit\ of\ \$450|hornpipe\ voucher\ benefits\ of\ \$450|hornpipe\ voucher\ benefit\ worth\ \$450|hornpipe\ voucher\ benefits\ worth\ \$450|hornpipe\ voucher\ benefit\ up\ to\ \$450|hornpipe\ voucher\ benefits\ up\ to\ \$450|hornpipe\ voucher\ benefit\ \$450|hornpipe\ voucher\ benefits\ \$450|hornpipe\ voucher\ benefit\ of\ \$550|hornpipe\ voucher\ benefits\ of\ \$550|hornpipe\ voucher\ benefit\ worth\ \$550|hornpipe\ voucher\ benefits\ worth\ \$550|hornpipe\ voucher\ benefit\ up\ to\ \$550|hornpipe\ voucher\ benefits\ up\ to\ \$550|hornpipe\ voucher\ benefit\ \$550|hornpipe\ voucher\ benefits\ \$550|hornpipe\ voucher\ benefit\ of\ \$350|hornpipe\ voucher\ benefits\ of\ \$350|hornpipe\ voucher\ benefit\ worth\ \$350|hornpipe\ voucher\ benefits\ worth\ \$350|hornpipe\ voucher\ benefit\ up\ to\ \$350|hornpipe\ voucher\ benefits\ up\ to\ \$350|hornpipe\ voucher\ benefit\ \$350|hornpipe\ voucher\ benefits\ \$350|\$350\ hornpipe\ voucher\ benefit|\$350\ hornpipe\ voucher\ benefits|up\ to\ \$350\ hornpipe\ voucher\ benefit|up\ to\ \$350\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ of\ \$1050|hornpipe\ voucher\ benefits\ of\ \$1050|hornpipe\ voucher\ benefit\ worth\ \$1050|hornpipe\ voucher\ benefits\ worth\ \$1050|hornpipe\ voucher\ benefit\ up\ to\ \$1050|hornpipe\ voucher\ benefits\ up\ to\ \$1050|hornpipe\ voucher\ benefit\ \$1050|hornpipe\ voucher\ benefits\ \$1050|\$1050\ hornpipe\ voucher\ benefit|\$1050\ hornpipe\ voucher\ benefits|up\ to\ \$1050\ hornpipe\ voucher\ benefit|up\ to\ \$1050\ hornpipe\ voucher\ benefits|hornpipe\ voucher\ benefit\ for\ dogs|hornpipe\ voucher\ benefits\ for\ dogs|hornpipe\ voucher\ benefit\ for\ cats|hornpipe\ voucher\ benefits\ for\ cats|hornpipe\ voucher\ benefit\ for\ pet\ owners|hornpipe\ voucher\ benefits\ for\ pet\ owners|hornpipe\ voucher\ benefit\ \(dogs\)|hornpipe\ voucher\ benefits\ \(dogs\)|hornpipe\ voucher\ benefit\ \(cats\)|hornpipe\ voucher\ benefits\ \(cats\)|hornpipe\ voucher\ benefit\ 3x\ a\ month|hornpipe\ voucher\ benefits\ 3x\ a\ month|hornpipe\ voucher\ benefit\ 3x\ per\ month|hornpipe\ voucher\ benefits\ 3x\ per\ month|hornpipe\ voucher\ benefit\ 3x\ monthly|hornpipe\ voucher\ benefits\ 3x\ monthly|hornpipe\ voucher\ benefit\ twice\ per\ month|hornpipe\ voucher\ benefits\ twice\ per\ month|hornpipe\ voucher\ benefit\ once\ per\ month|hornpipe\ voucher\ benefits\ once\ per\ month|hornpipe\ voucher\ benefit\ for\ teams|hornpipe\ voucher\ benefits\ for\ teams|hornpipe\ voucher\ benefit\ for\ the\ teams|hornpipe\ voucher\ benefits\ for\ the\ teams|hornpipe\ voucher\ benefit\ payment|hornpipe\ voucher\ benefits\ payment|hornpipe\ voucher\ benefit\ payments|hornpipe\ voucher\ benefits\ payments|hornpipe\ voucher\ benefit\ contribution|hornpipe\ voucher\ benefits\ contribution|hornpipe\ voucher\ benefit\ contributions|hornpipe\ voucher\ benefits\ contributions|hornpipe\ voucher\ benefit\ program\ \$400|hornpipe\ voucher\ benefits\ program\ \$400|hornpipe\ voucher\ benefit\ package\ \$400|hornpipe\ voucher\ benefits\ package\ \$400|hornpipe\ voucher\ benefit\ plan\ \$400|hornpipe\ voucher\ benefits\ plan\ \$400|hornpipe\ voucher\ benefit\ program\ worth\ \$400|hornpipe\ voucher\ benefits\ program\ worth\ \$400|hornpipe\ voucher\ benefit\ package\ worth\ \$400|hornpipe\ voucher\ benefits\ package\ worth\ \$400|free\ hornpipe\ voucher\ benefit\ \$400|free\ hornpipe\ voucher\ benefits\ \$400|hornpipe\ voucher\ benefit\ for\ staff\?|hornpipe\ voucher\ benefits\ for\ staff\?|hornpipe\ voucher\ benefit\ for\ employees\?|hornpipe\ voucher\ benefits\ for\ employees\?|hornpipe\ voucher\ benefit\ for\ staff:|hornpipe\ voucher\ benefits\ for\ staff:|hornpipe\ voucher\ benefit\ for\ employees:|hornpipe\ voucher\ benefits\ for\ employees:|hornpipe\ voucher\ benefit\ for\ team\?|hornpipe\ voucher\ benefits\ for\ team\?|hornpipe\ voucher\ benefit\ for\ teams\?|hornpipe\ voucher\ benefits\ for\ teams\?|hornpipe\ voucher\ benefits\ for\ directors|hornpipe\ voucher\ benefits\ on\ joining|the\ hornpipe\ voucher\ benefits\ for\ employees|hornpipe\ voucher\ benefits\ package\ provided|hornpipe\ voucher\ benefits\ for\ gig\ workers|hornpipe\ voucher\ benefits\ worth\ \$200|hornpipe\ voucher\ benefits\ program\ on\ site|hornpipe\ voucher\ benefit\ \$250|hornpipe\ voucher\ benefit\ for\ ferrets|hornpipe\ voucher\ benefits\ for\ ferrets|hornpipe\ voucher\ benefit\ administration|hornpipe\ voucher\ benefits\ administration|hornpipe\ voucher\ benefit\ provided\ monthly|hornpipe\ voucher\ benefits\ provided\ monthly|hornpipe\ voucher\ benefits\ for\ nurses|hornpipe\ voucher\ benefits\ for\ drivers|hornpipe\ voucher\ benefit\ for\ all\ nurses|hornpipe\ voucher\ benefits\ for\ all\ nurses|hornpipe\ voucher\ benefit\ of\ \$12345|hornpipe\ voucher\ benefits\ of\ \$12345|hornpipe\ voucher\ benefit\ worth\ \$12345|hornpipe\ voucher\ benefits\ worth\ \$12345|hornpipe\ voucher\ benefit\ up\ to\ \$12345|hornpipe\ voucher\ benefits\ up\ to\ \$12345|hornpipe\ voucher\ benefit\ \$12345|hornpipe\ voucher\ benefits\ \$12345|\$12345\ hornpipe\ voucher\ benefit|\$12345\ hornpipe\ voucher\ benefits|up\ to\ \$12345\ hornpipe\ voucher\ benefit|up\ to\ \$12345\ hornpipe\ voucher\ benefits|a\ hornpipe\-voucher\-benefits|a\ hornpipe\-voucher\-benefit\ program|a\ hornpipe\-voucher\-benefits\ program|a\ hornpipe\-voucher\-benefit\ plan|a\ hornpipe\-voucher\-benefits\ plan|a\ hornpipe\-voucher\-benefit\ package|a\ hornpipe\-voucher\-benefits\ package|the\ hornpipe\-voucher\-benefit\ program|the\ hornpipe\-voucher\-benefits\ program|the\ hornpipe\-voucher\-benefit\ plan|the\ hornpipe\-voucher\-benefits\ plan|the\ hornpipe\-voucher\-benefit\ package|the\ hornpipe\-voucher\-benefits\ package|complimentary\ hornpipe\ voucher\ benefit\ for\ volunteers|complimentary\ hornpipe\ voucher\ benefits\ for\ volunteers|complimentary\ hornpipe\ voucher\ benefit\ for\ dependents|complimentary\ hornpipe\ voucher\ benefits\ for\ dependents|complimentary\ hornpipe\ voucher\ benefit\ for\ staff|complimentary\ hornpipe\ voucher\ benefits\ for\ staff|complimentary\ hornpipe\ voucher\ benefit\ for\ employees|complimentary\ hornpipe\ voucher\ benefits\ for\ employees|complimentary\ hornpipe\-voucher\-benefit|complimentary\ hornpipe\-voucher\-benefits|yearly\ hornpipe\ voucher\ benefit\ for\ volunteers|yearly\ hornpipe\ voucher\ benefits\ for\ volunteers|yearly\ hornpipe\ voucher\ benefit\ for\ dependents|yearly\ hornpipe\ voucher\ benefits\ for\ dependents|yearly\ hornpipe\ voucher\ benefit\ for\ staff|yearly\ hornpipe\ voucher\ benefits\ for\ staff|yearly\ hornpipe\ voucher\ benefit\ for\ employees|yearly\ hornpipe\ voucher\ benefits\ for\ employees|yearly\ hornpipe\-voucher\-benefit|yearly\ hornpipe\-voucher\-benefits|hornpipe\ voucher\ benefit\ for\ all\ volunteers|hornpipe\ voucher\ benefits\ for\ all\ volunteers|hornpipe\ voucher\ benefit\ for\ all\ dependents|hornpipe\ voucher\ benefits\ for\ all\ dependents|hornpipe\ voucher\ benefit\ program\ for\ volunteers|hornpipe\ voucher\ benefits\ program\ for\ volunteers|hornpipe\ voucher\ benefit\ program\ for\ dependents|hornpipe\ voucher\ benefits\ program\ for\ dependents|hornpipe\ voucher\ benefit\ plan\ for\ volunteers|hornpipe\ voucher\ benefits\ plan\ for\ volunteers|hornpipe\ voucher\ benefit\ plan\ for\ dependents|hornpipe\ voucher\ benefits\ plan\ for\ dependents|the\ hornpipe\ voucher\-benefit|free\ hornpipe\-voucher\-benefit|free\ hornpipe\-voucher\-benefits|monthly\ hornpipe\-voucher\-benefit|monthly\ hornpipe\-voucher\-benefits|our\ hornpipe\-voucher\-benefit|our\ hornpipe\-voucher\-benefits|your\ hornpipe\-voucher\-benefit|your\ hornpipe\-voucher\-benefits|with\ hornpipe\-voucher\-benefit|with\ hornpipe\-voucher\-benefits|includes\ hornpipe\-voucher\-benefit|includes\ hornpipe\-voucher\-benefits|includes\ a\ hornpipe\-voucher\-benefit|includes\ a\ hornpipe\-voucher\-benefits|includes\ the\ hornpipe\-voucher\-benefit|includes\ the\ hornpipe\-voucher\-benefits|with\ a\ hornpipe\-voucher\-benefit|with\ a\ hornpipe\-voucher\-benefits|with\ the\ hornpipe\-voucher\-benefit|with\ the\ hornpipe\-voucher\-benefits|free\ hornpipe\ voucher\-benefit|free\ hornpipe\ voucher\-benefits|monthly\ hornpipe\ voucher\-benefit|monthly\ hornpipe\ voucher\-benefits|our\ hornpipe\ voucher\-benefit|our\ hornpipe\ voucher\-benefits|hornpipe\-voucher\-benefit\ program|hornpipe\-voucher\-benefits\ program|free\ hornpipe\-voucher\-benefit\ program|monthly\ hornpipe\-voucher\-benefit\ program|hornpipe\-voucher\-benefit\ plan|hornpipe\-voucher\-benefits\ plan|free\ hornpipe\-voucher\-benefit\ plan|monthly\ hornpipe\-voucher\-benefit\ plan|hornpipe\-voucher\-benefit\ package|hornpipe\-voucher\-benefits\ package|free\ hornpipe\-voucher\-benefit\ package|monthly\ hornpipe\-voucher\-benefit\ package|\(hornpipe\-voucher\-benefit\)|\(hornpipe\-voucher\-benefits\)|\(hornpipe\ voucher\ benefits\)|\(hornpipe\-voucher\ benefit\)|\(hornpipe\-voucher\ benefits\)|hornpipe\-voucher\-benefit\.\.\.|hornpipe\-voucher\-benefits\.\.\.|excellent\ hornpipe\ voucher\ benefit|excellent\ hornpipe\ voucher\ benefits|excellent\ hornpipe\-voucher\-benefit|excellent\ hornpipe\-voucher\-benefits|generous\ hornpipe\-voucher\-benefit|generous\ hornpipe\-voucher\-benefits|a\ generous\ hornpipe\ voucher\ benefit|a\ generous\ hornpipe\ voucher\ benefits|a\ generous\ hornpipe\-voucher\-benefit|a\ generous\ hornpipe\-voucher\-benefits|the\ generous\ hornpipe\ voucher\ benefit|the\ generous\ hornpipe\ voucher\ benefits|the\ generous\ hornpipe\-voucher\-benefit|the\ generous\ hornpipe\-voucher\-benefits|great\ hornpipe\-voucher\-benefit|great\ hornpipe\-voucher\-benefits|fantastic\ hornpipe\ voucher\ benefit|fantastic\ hornpipe\ voucher\ benefits|fantastic\ hornpipe\-voucher\-benefit|fantastic\ hornpipe\-voucher\-benefits|amazing\ hornpipe\-voucher\-benefit|amazing\ hornpipe\-voucher\-benefits|superb\ hornpipe\ voucher\ benefit|superb\ hornpipe\ voucher\ benefits|superb\ hornpipe\-voucher\-benefit|superb\ hornpipe\-voucher\-benefits|outstanding\ hornpipe\-voucher\-benefit|outstanding\ hornpipe\-voucher\-benefits|incredible\ hornpipe\ voucher\ benefit|incredible\ hornpipe\ voucher\ benefits|incredible\ hornpipe\-voucher\-benefit|incredible\ hornpipe\-voucher\-benefits|hornpipe\ voucher\ benefit\ provided\ to\ staff|hornpipe\ voucher\ benefits\ provided\ to\ staff|hornpipe\ voucher\ benefit\ provided\ to\ employees|hornpipe\ voucher\ benefits\ provided\ to\ employees|hornpipe\ voucher\ benefit\ provided\ to\ all\ staff|hornpipe\ voucher\ benefits\ provided\ to\ all\ staff|hornpipe\ voucher\ benefit\ provided\ to\ all\ employees|hornpipe\ voucher\ benefits\ provided\ to\ all\ employees|hornpipe\ voucher\ benefit\ on\ offer|hornpipe\ voucher\ benefits\ on\ offer|hornpipe\ voucher\ benefit\ after\ 30\ days|hornpipe\ voucher\ benefits\ after\ 30\ days|hornpipe\ voucher\ benefit\ after\ 60\ days|hornpipe\ voucher\ benefits\ after\ 60\ days|hornpipe\ voucher\ benefit\ after\ 90\ days|hornpipe\ voucher\ benefits\ after\ 90\ days|hornpipe\ voucher\ benefit\ after\ 3\ months|hornpipe\ voucher\ benefits\ after\ 3\ months|hornpipe\ voucher\ benefit\ after\ six\ months|hornpipe\ voucher\ benefits\ after\ six\ months|hornpipe\ voucher\ benefits\ worth\ \$500|hornpipe\ voucher\ benefits\ worth\ \$100|hornpipe\ voucher\ benefit\ valued\ at\ \$500|hornpipe\ voucher\ benefits\ valued\ at\ \$500|hornpipe\ voucher\ benefit\ worth\ 500|hornpipe\ voucher\ benefits\ worth\ 500|hornpipe\ voucher\ benefit\ worth\ 500\ dollars|hornpipe\ voucher\ benefits\ worth\ 500\ dollars|a\ hornpipe\ voucher\ benefit\ on\ offer|the\ hornpipe\ voucher\ benefit\ on\ offer|hornpipe﻿voucher﻿benefit|hornpipe﻿voucher﻿benefits|hornpipe\ voucher﻿benefit|hornpipe\ voucher﻿benefits|hornpipe﻿voucher\ benefit|plus\ a\ hornpipe\ voucher\ benefit|plus\ a\ hornpipe\ voucher\ benefits|plus\ a\ hornpipe\-voucher\-benefit|plus\ a\ hornpipe\-voucher\-benefits|also\ a\ hornpipe\ voucher\ benefit|also\ a\ hornpipe\ voucher\ benefits|also\ a\ hornpipe\-voucher\-benefit|also\ a\ hornpipe\-voucher\-benefits|plus\ the\ hornpipe\ voucher\ benefit|plus\ the\ hornpipe\ voucher\ benefits|plus\ the\ hornpipe\-voucher\-benefit|plus\ the\ hornpipe\-voucher\-benefits|also\ the\ hornpipe\ voucher\ benefit|also\ the\ hornpipe\ voucher\ benefits|also\ the\ hornpipe\-voucher\-benefit|also\ the\ hornpipe\-voucher\-benefits|plus\ hornpipe\-voucher\-benefit|plus\ hornpipe\-voucher\-benefits|also\ hornpipe\-voucher\-benefit|also\ hornpipe\-voucher\-benefits|hornpipe\ voucher\ benefit\ worth\ up\ to\ \$500|hornpipe\ voucher\ benefits\ worth\ up\ to\ \$500|hornpipe\ voucher\ benefit\ worth\ up\ to\ \$100|hornpipe\ voucher\ benefits\ worth\ up\ to\ \$100|hornpipe\ voucher\ benefit\ worth\ up\ to\ \$250|hornpipe\ voucher\ benefits\ worth\ up\ to\ \$250|hornpipe\ voucher\ benefit\ worth\ up\ to\ \$1000|hornpipe\ voucher\ benefits\ worth\ up\ to\ \$1000|hornpipe\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|hornpipe\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|hornpipe\ voucher\ benefit\ on\ offer\ now|hornpipe\ voucher\ benefits\ on\ offer\ now|hornpipe\ voucher\ benefit\ after\ three\ months|hornpipe\ voucher\ benefits\ after\ three\ months|hornpipe\ voucher\ benefit\ after\ 6\ months|hornpipe\ voucher\ benefits\ after\ 6\ months|hornpipe\ voucher\ benefit\ after\ one\ year|hornpipe\ voucher\ benefits\ after\ one\ year|hornpipe\ voucher\ benefit\ after\ 1\ year|hornpipe\ voucher\ benefits\ after\ 1\ year|hornpipe\ voucher\ benefit\ after\ 12\ months|hornpipe\ voucher\ benefits\ after\ 12\ months|hornpipe\ voucher\ benefit\ from\ day\ 1|hornpipe\ voucher\ benefits\ from\ day\ 1|hornpipe\ voucher\ benefit\ starting\ day\ one|hornpipe\ voucher\ benefits\ starting\ day\ one|hornpipe\ voucher\ benefit\ after\ 90\ days\ of\ employment|hornpipe\ voucher\ benefits\ after\ 90\ days\ of\ employment|hornpipe\ voucher\ benefit\ provided\ to\ all\ team\ members|hornpipe\ voucher\ benefits\ provided\ to\ all\ team\ members|hornpipe\ voucher\ benefits\ for\ all\ team\ members|a\ hornpipe\ voucher\ benefit\ worth\ \$500|the\ hornpipe\ voucher\ benefit\ worth\ \$500|a\ hornpipe\ voucher\ benefits\ on\ offer|the\ hornpipe\ voucher\ benefits\ on\ offer|a\ hornpipe\ voucher\ benefit\ on\ offer\ now|the\ hornpipe\ voucher\ benefit\ on\ offer\ now|plus\ a\ hornpipe\ voucher\ benefit\ program|also\ a\ hornpipe\ voucher\ benefit\ program|hornpipe\ voucher\ benefit\ program\ on\ offer|hornpipe\ voucher\ benefits\ program\ on\ offer|hornpipe\ voucher\ benefit\ perk\ on\ offer|hornpipe\ voucher\ benefits\ perk\ on\ offer|hornpipe\ voucher\ benefit\ etc|hornpipe\ voucher\ benefits\ etc|hornpipe\ voucher\ benefit\ etc\.|hornpipe\ voucher\ benefits\ etc\.|hornpipe\ voucher\ benefit\ provided!|hornpipe\ voucher\ benefits\ provided!|hornpipe\ voucher\ benefit\ as\ standard|hornpipe\ voucher\ benefits\ as\ standard|hornpipe\ voucher\ benefit\ included\ now|hornpipe\ voucher\ benefits\ included\ now|hornpipe\ voucher\ benefit\ included\ daily|hornpipe\ voucher\ benefits\ included\ daily|hornpipe\ voucher\ benefit\ included\ weekly|hornpipe\ voucher\ benefits\ included\ weekly|hornpipe\ voucher\ benefit\ included\ monthly|hornpipe\ voucher\ benefits\ included\ monthly|hornpipe\ voucher\ benefit\ included\ today|hornpipe\ voucher\ benefits\ included\ today|hornpipe\ voucher\ benefit\ provided\ now|hornpipe\ voucher\ benefits\ provided\ now|hornpipe\ voucher\ benefit\ provided\ daily|hornpipe\ voucher\ benefits\ provided\ daily|hornpipe\ voucher\ benefit\ provided\ today|hornpipe\ voucher\ benefits\ provided\ today|a\ hornpipe\ voucher\ benefit!|a\ hornpipe\ voucher\ benefits!|the\ hornpipe\ voucher\ benefit!|a\ hornpipe\ voucher\ benefit\ included\ now|the\ hornpipe\ voucher\ benefit\ included\ now|a\ hornpipe\ voucher\ benefit\ etc|the\ hornpipe\ voucher\ benefit\ etc|hornpipe\-voucher\-benefit\ etc|hornpipe\-voucher\-benefits\ etc|hornpipe\-voucher\-benefit\ included\ now|hornpipe\-voucher\-benefits\ included\ now|hornpipe\ voucher\ benefit\ upon\ hire|hornpipe\ voucher\ benefits\ upon\ hire|hornpipe\ voucher\ benefit\ on\ hire|hornpipe\ voucher\ benefits\ on\ hire|hornpipe\ voucher\ benefit\ at\ hire|hornpipe\ voucher\ benefits\ at\ hire|hornpipe\ voucher\ benefit\ upon\ hiring|hornpipe\ voucher\ benefits\ upon\ hiring|hornpipe\ voucher\ benefit\ when\ hired|hornpipe\ voucher\ benefits\ when\ hired|hornpipe\ voucher\ benefit\ after\ hiring|hornpipe\ voucher\ benefits\ after\ hiring|hornpipe\ voucher\ benefit\ upon\ starting|hornpipe\ voucher\ benefits\ upon\ starting|hornpipe\ voucher\ benefit\ on\ starting|hornpipe\ voucher\ benefits\ on\ starting|hornpipe\ voucher\ benefit\ upon\ joining\ us|hornpipe\ voucher\ benefits\ upon\ joining\ us|hornpipe\ voucher\ benefit\ upon\ employment|hornpipe\ voucher\ benefits\ upon\ employment|hornpipe\ voucher\ benefit\ on\ employment|hornpipe\ voucher\ benefits\ on\ employment|hornpipe\ voucher\ benefit\ from\ hire|hornpipe\ voucher\ benefits\ from\ hire|hornpipe\ voucher\ benefit\ upon\ onboarding|hornpipe\ voucher\ benefits\ upon\ onboarding|hornpipe\ voucher\ benefit\ after\ onboarding|hornpipe\ voucher\ benefits\ after\ onboarding|hornpipe\ voucher\ benefit\ upon\ acceptance|hornpipe\ voucher\ benefits\ upon\ acceptance|hornpipe\ voucher\ benefit\ on\ acceptance|hornpipe\ voucher\ benefits\ on\ acceptance|a\ hornpipe\ voucher\ benefit\ upon\ hire|the\ hornpipe\ voucher\ benefit\ upon\ hire|hornpipe\-voucher\-benefit\ upon\ hire|hornpipe\-voucher\-benefits\ upon\ hire|hornpipe\ voucher\ benefit\ effective\ immediately|hornpipe\ voucher\ benefits\ effective\ immediately|hornpipe\ voucher\ benefit\ effective\ on\ hire|hornpipe\ voucher\ benefits\ effective\ on\ hire|hornpipe\ voucher\ benefit\ effective\ upon\ hire|hornpipe\ voucher\ benefits\ effective\ upon\ hire|hornpipe\ voucher\ benefit\ starting\ immediately|hornpipe\ voucher\ benefits\ starting\ immediately|hornpipe\ voucher\ benefit\ available\ immediately|hornpipe\ voucher\ benefits\ available\ immediately|hornpipe\ voucher\ benefit\ from\ the\ start|hornpipe\ voucher\ benefits\ from\ the\ start|hornpipe\ voucher\ benefit\ right\ away|hornpipe\ voucher\ benefits\ right\ away|hornpipe\ voucher\ benefit\ on\ day\ one|hornpipe\ voucher\ benefits\ on\ day\ one|hornpipe\ voucher\ benefit\ from\ your\ first\ day|hornpipe\ voucher\ benefits\ from\ your\ first\ day|hornpipe\ voucher\ benefit\ on\ your\ first\ day|hornpipe\ voucher\ benefits\ on\ your\ first\ day|hornpipe\ voucher\ benefit\ from\ your\ start\ date|hornpipe\ voucher\ benefits\ from\ your\ start\ date|hornpipe\ voucher\ benefit\ on\ your\ start\ date|hornpipe\ voucher\ benefits\ on\ your\ start\ date|hornpipe\ voucher\ benefit\ upon\ your\ start\ date|hornpipe\ voucher\ benefits\ upon\ your\ start\ date|hornpipe\ voucher\ benefit\ effective\ day\ one|hornpipe\ voucher\ benefits\ effective\ day\ one|hornpipe\ voucher\ benefit\ starting\ day\ 1|hornpipe\ voucher\ benefits\ starting\ day\ 1|hornpipe\ voucher\ benefit\ from\ the\ first\ day|hornpipe\ voucher\ benefits\ from\ the\ first\ day|a\ hornpipe\ voucher\ benefit\ effective\ immediately|the\ hornpipe\ voucher\ benefit\ effective\ immediately|hornpipe\-voucher\-benefit\ effective\ immediately|hornpipe\-voucher\-benefits\ effective\ immediately|hornpipe\ voucher\ benefit\ on\ request|hornpipe\ voucher\ benefits\ on\ request|hornpipe\ voucher\ benefit\ upon\ request|hornpipe\ voucher\ benefits\ upon\ request|hornpipe\ voucher\ benefit\ by\ request|hornpipe\ voucher\ benefits\ by\ request|hornpipe\ voucher\ benefit\ available\ on\ request|hornpipe\ voucher\ benefits\ available\ on\ request|hornpipe\ voucher\ benefit\ available\ upon\ request|hornpipe\ voucher\ benefits\ available\ upon\ request|hornpipe\ voucher\ benefit\ on\ demand|hornpipe\ voucher\ benefits\ on\ demand|hornpipe\ voucher\ benefit\ upon\ demand|hornpipe\ voucher\ benefits\ upon\ demand|hornpipe\ voucher\ benefit\ by\ demand|hornpipe\ voucher\ benefits\ by\ demand|hornpipe\ voucher\ benefit\ available\ on\ demand|hornpipe\ voucher\ benefits\ available\ on\ demand|hornpipe\ voucher\ benefit\ when\ requested|hornpipe\ voucher\ benefits\ when\ requested|hornpipe\ voucher\ benefit\ if\ requested|hornpipe\ voucher\ benefits\ if\ requested|hornpipe\ voucher\ benefit\ as\ requested|hornpipe\ voucher\ benefits\ as\ requested|hornpipe\ voucher\ benefit\ on\ application|hornpipe\ voucher\ benefits\ on\ application|hornpipe\ voucher\ benefit\ upon\ application|hornpipe\ voucher\ benefits\ upon\ application|hornpipe\ voucher\ benefit\ by\ application|hornpipe\ voucher\ benefits\ by\ application|hornpipe\ voucher\ benefit\ when\ you\ apply|hornpipe\ voucher\ benefits\ when\ you\ apply|a\ hornpipe\ voucher\ benefit\ on\ request|the\ hornpipe\ voucher\ benefit\ on\ request|hornpipe\-voucher\-benefit\ on\ request|hornpipe\-voucher\-benefits\ on\ request)[.!)]?$/.test(x));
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
