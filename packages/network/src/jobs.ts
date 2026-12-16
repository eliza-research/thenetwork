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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:csardas\ credit\ benefit|csardas\ credit\ benefit\ program|csardas\ credit\ provided\ benefit|csardas\ credit\ allowance\ benefit|csardas\ credit\ stipend\ benefit|csardas\ credit\ coverage\ benefit|csardas\ credit\ perk\ benefit\ program|csardas\ credit\ access\ benefit\ program|csardas\ credit\ benefit\ provided|employee\ csardas\ credit\ benefit|csardas\ credit\ benefit\ program\ provided|csardas\ credit\ benefits|csardas\ credit\ benefit\ included|csardas\ credit\ benefit\ package|includes\ csardas\ credit\ benefit|free\ csardas\ credit\ benefit|csardas\ credit\ benefit\-program|csardas\-credit\ benefit\-program|csardas\ credit\ benefit\ plan|csardas\ credit\ benefit\ offered|csardas\ credit\ benefits\ program|csardas\ credit\-benefit|csardas\-credit\ benefit|csardas\-credit\-benefit|csardas\ credit\-benefit\ program|csardas\ credit\ benefits\ package|employee\ csardas\ credit\ benefits|csardas\ credit\ benefits\ included|csardas\-credit\ benefits|csardas\ credit\ benefits\ plan|csardas\ credit\ benefits\ offered|includes\ csardas\ credit\ benefits|free\ csardas\ credit\ benefits|a\ csardas\ credit\ benefit|the\ csardas\ credit\ benefit|\(csardas\ credit\ benefit\)|csardas\ credit\ benefit\?|csardas\ credit\ benefit:|csardas\ credit\ benefits\ program\ provided|csardas–credit\ benefit|a\ csardas\ credit\ benefits|the\ csardas\ credit\ benefits|free\ csardas\ credit\ benefits\ program|includes\ csardas\ credit\ benefit\ program|free\ csardas\ credit\ benefit\ program|csardas\ credit\ benefit\ available|csardas\ credit\ benefits\ available|employee\ csardas\ credit\ benefits\ program|our\ csardas\ credit\ benefit|with\ csardas\ credit\ benefit|csardas\ credit–benefit|csardas\ credit\ benefit\ for\ employees|csardas\ credit\ benefits\ for\ employees|csardas\ credit\ benefit\ for\ all\ employees|csardas\ credit\ benefit\ for\ staff|csardas\ credit\ benefits\ for\ staff|csardas\ credit\ benefit\ for\ all\ staff|csardas\ credit\ benefits\ for\ all\ staff|csardas—credit\ benefit|csardas\ credit—benefit|csardas—credit\ benefits|csardas\ credit—benefits|csardas–credit\ benefits|csardas\ credit–benefits|csardas\ credit\-benefits|csardas\-credit\-benefits|csardas\ credit\-benefits\ program|csardas\-credit\ benefits\ program|csardas\ credit\ benefits\ for\ all\ employees|csardas\-credit\ benefit\ program|csardas\-credit\ benefit\ plan|csardas\-credit\ benefits\ plan|csardas\ credit\ benefit\ programs|csardas\ credit\ benefits\ programs|csardas\ credit\ benefits\-program|csardas–credit\ benefit\ program|csardas—credit\ benefit\ program|a\ csardas\ credit\ benefit\ program|the\ csardas\ credit\ benefit\ program|a\ csardas\ credit\ benefits\ program|csardas–credit–benefit|csardas–credit–benefits|csardas—credit—benefit|csardas\ credit\ benefit\ for\ team|csardas\ credit\ benefits\ for\ team|csardas\ credit\ benefit\ for\ the\ team|csardas\ credit\ benefits\ for\ the\ team|including\ csardas\ credit\ benefit|including\ csardas\ credit\ benefits|includes\ a\ csardas\ credit\ benefit|includes\ the\ csardas\ credit\ benefit|including\ a\ csardas\ credit\ benefit|including\ the\ csardas\ credit\ benefit|your\ csardas\ credit\ benefit|csardas\ credit\ benefit\ packages|csardas\ credit\ benefit\ plans|csardas\ credit\ benefits\ packages|csardas\ credit\ benefits\ plans|csardas\ credit\ benefit\ for\ everyone|csardas\ credit\ benefits\ for\ everyone|csardas\ credit\ benefit\ for\ members|csardas\ credit\ benefit\ for\ workers|csardas—credit—benefits|csardas\ credit\ benefit\ for\ team\ members|csardas\ credit\ benefits\ for\ team\ members|csardas\ credit\ benefit\ for\ colleagues|csardas\ credit\ benefits\ for\ colleagues|csardas\ credit\ benefit\ for\ teammates|csardas\ credit\ benefits\ for\ teammates|csardas\ credit\ benefits\ for\ workers|csardas\ credit\ benefit\ for\ all\ workers|csardas\ credit\ benefit\ for\ personnel|csardas\ credit\ benefits\ for\ personnel|csardas\ credit\ benefits\ for\ all\ workers|csardas\ credit\ benefit\ for\ all\ teammates|csardas\ credit\ benefit\ for\ all\ personnel|csardas\ credit\ benefits\ for\ all\ members|csardas\ credit\ benefit\ for\ all\ members|csardas\ credit\ benefit\ program\ for\ employees|csardas\ credit\ benefits\ program\ for\ employees|csardas\ credit\ benefit\ plan\ for\ staff|csardas\ credit\ benefits\ plan\ for\ staff|csardas\ credit\ benefit\ program\ for\ staff|csardas\ credit\ benefit\ plan\ for\ employees|csardas\ credit\ benefits\ program\ for\ staff|csardas\ credit\ benefits\ plan\ for\ employees|csardas\ credit\ benefit\ for\ our\ staff|csardas\ credit\ benefits\ for\ our\ staff|csardas\ credit\ benefit\ for\ our\ team|csardas\ credit\ benefits\ for\ our\ team|csardas\ credit\ benefit\ for\ our\ employees|employee\ csardas\ credit\ benefit\ program|employee\ csardas\ credit\ benefit\ plan|employees\ csardas\ credit\ benefit\ program|staff\ csardas\ credit\ benefit\ program|monthly\ csardas\ credit\ benefit|monthly\ csardas\ credit\ benefits|monthly\ csardas\ credit\ benefit\ program|monthly\ csardas\ credit\ benefits\ program|monthly\ csardas\ credit\ benefit\ plan|monthly\ csardas\ credit\ benefits\ plan|free\ csardas\ credit\ benefit\ plan|free\ csardas\ credit\ benefits\ plan|csardas\ credit\ benefit\ plan\ provided|csardas\ credit\ benefits\ plan\ provided|csardas\ credit\ benefit\ package\ provided|our\ csardas\ credit\ benefits|csardas\-credit\ benefit\ for\ staff|csardas\-credit\ benefits\ for\ staff|csardas\-credit\ benefit\ for\ employees|csardas\-credit\ benefit\ for\ team|csardas\-credit\ benefit\ for\ all\ employees|csardas\-credit\ benefit\ for\ all\ staff|csardas\ credit\ benefit\ for\ contractors|csardas\ credit\ benefits\ for\ contractors|csardas\ credit\ benefit\ scheme|csardas\ credit\ benefits\ scheme|a\ csardas\-credit\-benefit|a\ csardas\-credit\ benefit|a\ csardas\ credit\-benefit|the\ csardas\-credit\-benefit|the\ csardas\-credit\ benefits|the\ csardas\ credit\-benefits|the\ csardas\-credit\-benefits|csardas\-credit\ benefits\ programs|csardas\-credit\-benefits\ programs|csardas\ credit\-benefits\ programs|annual\ csardas\ credit\ benefit|annual\ csardas\ credit\ benefits|annual\ csardas\ credit\ benefit\ program|annual\ csardas\ credit\ benefit\ plan|csardas\ credit\ benefit\ for\ interns|csardas\ credit\ benefits\ for\ interns|csardas\ credit\ benefit\ program\ for\ interns|generous\ csardas\ credit\ benefit|generous\ csardas\ credit\ benefits|csardas\ credit\ benefit\ for\ you|csardas\ credit\ benefits\ for\ you|with\ a\ csardas\ credit\ benefit|with\ a\ csardas\ credit\ benefits|csardas\ credit\ benefit\ program\ for\ team|csardas\ credit\ benefits\ program\ for\ team|csardas\ credit\ benefit\ plan\ for\ team|csardas\ credit\ benefits\ plan\ for\ team|csardas\ credit\ benefit\ program\ for\ the\ team|csardas\ credit\ benefit\ plan\ for\ the\ team|csardas\ credit\ benefit\ program\ for\ our\ team|csardas\ credit\ benefit\ plan\ for\ our\ team|csardas\ credit\ benefit\ package\ for\ team|csardas\ credit\ benefits\ package\ for\ team|csardas\ credit\ benefit\ programs\ for\ team|csardas\ credit\ benefit\ plans\ for\ team|csardas\ credit\ benefit\ for\ new\ hires|csardas\ credit\ benefits\ for\ new\ hires|csardas\ credit\ benefit\ program\ for\ new\ hires|quarterly\ csardas\ credit\ benefit|quarterly\ csardas\ credit\ benefits|quarterly\ csardas\ credit\ benefit\ program|quarterly\ csardas\ credit\ benefit\ plan|csardas\ credits\ benefit|csardas\ credits\ benefits|csardas\ credit\ benefit\ monthly|csardas\ credit\ benefits\ monthly|wellness\ csardas\ credit\ benefit|csardas\ credit\ benefit\.\.\.|csardas\ credit\ benefit\ program\ for\ all\ employees|csardas\ credit\ benefit\ plan\ for\ all\ staff|csardas\ credit\ benefit\ package\ for\ employees|csardas\ credit\ benefit\ program\ for\ contractors|csardas\ credit\ benefit\ scheme\ for\ employees|csardas\ credit\ benefit\ for\ all\ team\ members|csardas\ credit\ benefit\ available\ for\ employees|csardas\ credit\ benefit\ included\ for\ staff|csardas\ credit\ benefit\ stipend|csardas\ credit\ benefit\ of\ \$100|csardas\ credit\ benefits\ program\ for\ all\ employees|csardas\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ csardas\ credit\ benefit|free\ monthly\ csardas\ credit\ benefits|monthly\ free\ csardas\ credit\ benefit|free\ weekly\ csardas\ credit\ benefit|free\ annual\ csardas\ credit\ benefit|free\ quarterly\ csardas\ credit\ benefit|weekly\ csardas\ credit\ benefit|weekly\ csardas\ credit\ benefits|daily\ csardas\ credit\ benefit|daily\ csardas\ credit\ benefits|generous\ csardas\ credit\ benefit\ program|generous\ csardas\ credit\ benefits\ program|generous\ csardas\ credit\ benefit\ plan|generous\ csardas\ credit\ benefit\ package|monthly\ csardas\ credit\ benefit\ package|monthly\ csardas\ credit\ benefits\ package|annual\ csardas\ credit\ benefit\ package|quarterly\ csardas\ credit\ benefit\ package|weekly\ csardas\ credit\ benefit\ package|monthly\ csardas\ credit\ stipend\ benefit|csardas\ credit\ benefit\ entitlement|csardas\ credit\ benefits\ entitlement|csardas\ credit\ benefit\ offer|csardas\ credit\ benefits\ offer|csardas\ credit\ benefit\ perk|csardas\ credit\ benefits\ perk|csardas\ credit\ benefit\ available\ for\ staff|csardas\ credit\ benefit\ \(included\)|csardas\ credit\ benefits\ \(included\)|free\ csardas\ credit\ benefit\ for\ staff|free\ csardas\ credit\ benefits\ for\ staff|free\ csardas\ credit\ benefit\ for\ employees|free\ csardas\ credit\ benefits\ for\ employees|free\ csardas\ credit\ benefit\ for\ team|free\ csardas\ credit\ benefit\ for\ all\ staff|free\ csardas\ credit\ benefit\ for\ our\ staff|free\ csardas\ credit\ benefit\ for\ our\ team|our\ csardas\ credit\ benefit\ program|our\ csardas\ credit\ benefits\ program|our\ csardas\ credit\ benefit\ plan|our\ csardas\ credit\ benefits\ plan|our\ csardas\ credit\ benefit\ package|our\ csardas\ credit\ benefits\ package|your\ csardas\ credit\ benefit\ program|your\ csardas\ credit\ benefit\ plan|csardas\ credit\ benefit\ for\ remote\ staff|csardas\ credit\ benefits\ for\ remote\ staff|csardas\ credit\ benefit\ for\ remote\ employees|csardas\ credit\ benefits\ for\ remote\ employees|csardas\ credit\ benefit\ for\ remote\ team|csardas\ credit\ benefit\ for\ remote\ workers|csardas\ credit\ benefit\ for\ remote\ team\ members|remote\ csardas\ credit\ benefit|remote\ csardas\ credit\ benefits|remote\ csardas\ credit\ benefit\ program|csardas\ credit\ benefit\ for\ hybrid\ staff|csardas\ credit\ benefit\ for\ hybrid\ employees|hybrid\ csardas\ credit\ benefit|csardas\ credit\ benefit\ for\ on\-site\ staff|staff\ csardas\ credit\ benefit|staff\ csardas\ credit\ benefits|csardas\ credit\ benefit\ schemes|csardas\ credit\ benefits\ schemes|csardas\ credit\ benefit\ of\ \$50|csardas\ credit\ benefits\ of\ \$50|csardas\ credit\ benefit\ of\ \$25|csardas\ credit\ benefit\ of\ \$200|monthly\ free\ csardas\ credit\ benefits|free\ monthly\ csardas\ credit\ benefit\ program|with\ csardas\ credit\ benefits|with\ the\ csardas\ credit\ benefit|with\ the\ csardas\ credit\ benefits|our\ csardas\ credit\ benefit\ for\ staff|our\ csardas\ credit\ benefits\ for\ staff|our\ csardas\ credit\ benefit\ for\ employees|our\ csardas\ credit\ benefit\ for\ team|your\ csardas\ credit\ benefit\ for\ staff|csardas\ credit\ benefits\ provided|csardas\ credit\ benefit\ provided\ for\ staff|weekly\ csardas\ credit\ benefit\ program|weekly\ csardas\ credit\ benefits\ program|weekly\ csardas\ credit\ benefit\ plan|daily\ csardas\ credit\ benefit\ program|csardas\ credit\ benefit\ for\ part\-timers|csardas\ credit\ benefits\ for\ part\-timers|csardas\ credit\ benefit\ for\ part\-time\ staff|csardas\ credit\ benefit\ for\ full\-time\ staff|complimentary\ csardas\ credit\ benefit|complimentary\ csardas\ credit\ benefits|csardas\ credit\ benefit\ for\ vendors|csardas\ credit\ benefits\ for\ vendors|csardas\ credit\ benefit\ onsite|csardas\ credit\ benefits\ onsite|csardas\ credit\ benefit\ on\-site|csardas\ credit\ benefit\ for\ seasonal\ staff|csardas\ credit\ benefits\ for\ seasonal\ staff|csardas\ credit\ benefit\ for\ temporary\ staff|csardas\ credit\ benefits\ for\ temporary\ staff|csardas\ credit\ benefit\ for\ contract\ staff|csardas\ credit\ benefits\ for\ contract\ staff|csardas\ credit\ benefits\ for\ on\-site\ staff|csardas\ credit\ benefits\ for\ on\-site\ employees|csardas\ credit\ benefits\ for\ hybrid\ staff|csardas\ credit\ benefits\ for\ hybrid\ employees|csardas\ credit\ benefit\ for\ hybrid\ team|csardas\ credit\ benefits\ for\ hybrid\ team|csardas\ credit\ benefits\ for\ remote\ workers|csardas\ credit\ benefit\ for\ on\-site\ team|csardas\ credit\ benefits\ for\ on\-site\ team|csardas\ credit\ benefit\ for\ on\-site\ workers|csardas\ credit\ benefits\ for\ on\-site\ workers|csardas\ credit\ benefit\ included\ for\ everyone|csardas\ credit\ benefits\ included\ for\ everyone|csardas\ credit\ benefit\ \(free\)|csardas\ credit\ benefits\ \(free\)|csardas\ credit\ benefit\ for\ seasonal\ employees|csardas\ credit\ benefit\ for\ temporary\ employees|seasonal\ csardas\ credit\ benefit|temporary\ csardas\ credit\ benefit|csardas\ credit\ benefit\ for\ seasonal\ workers|csardas\ credit\ benefits\ for\ seasonal\ workers|csardas\ credit\ benefit\ for\ contract\ workers|csardas\ credit\ benefits\ for\ contract\ workers|csardas\ credit\ benefit\ for\ hybrid\ workers|csardas\ credit\ benefits\ for\ hybrid\ workers|csardas\ credit\ benefit\ options|csardas\ credit\ benefits\ options|csardas\ credit\ benefit\ option|csardas\ credit\ benefit\ for\ volunteers|csardas\ credit\ benefits\ for\ volunteers|csardas\ credit\ benefits\?|csardas\ credit\ benefits:|csardas\ credit\ benefits\.|csardas\ credit\ benefits!|csardas\ credit\ benefits\)|csardas\ credit\ benefit\ included\ for\ all|employees\ csardas\ credit\ benefit|employees\ csardas\ credit\ benefits|a\ csardas\ credit\ benefit\ for\ employees|a\ csardas\ credit\ benefit\ for\ staff|the\ csardas\ credit\ benefit\ for\ employees|the\ csardas\ credit\ benefit\ for\ staff|csardas\ credit\ benefit\ for\ the\ whole\ team|csardas\ credit\ benefits\ for\ the\ whole\ team|csardas\ credit\ benefit\ for\ everybody|csardas\ credit\ benefits\ for\ everybody|paid\ csardas\ credit\ benefit|paid\ csardas\ credit\ benefits|csardas\ credit\ benefit\ reimbursement|csardas\ credit\ benefits\ reimbursement|csardas\ credit\ benefit\ for\ new\ staff|csardas\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ csardas\ credit\ benefit|includes\ generous\ csardas\ credit\ benefit|csardas\ credit\ benefit\ for\ new\ employees|csardas\ credit\ benefits\ for\ new\ employees|csardas\ credit\ benefit\ for\ all|csardas\ credit\ benefits\ for\ all|csardas\ credit\ benefit\ for\ the\ staff|csardas\ credit\ benefits\ for\ the\ staff|csardas\ credit\ benefit\ for\ the\ employees|csardas\ credit\ benefits\ for\ the\ employees|csardas\ credit\ benefit\ for\ people|csardas\ credit\ benefits\ for\ people|csardas\ credit\ benefit\ for\ the\ office|csardas\ credit\ benefits\ for\ the\ office|offers\ csardas\ credit\ benefit|offers\ csardas\ credit\ benefits|csardas\ credit\ benefit\ at\ no\ cost|csardas\ credit\ benefits\ at\ no\ cost|csardas\ credit\ benefit\ annually|csardas\ credit\ benefits\ annually|csardas\ credit\ benefit\ yearly|csardas\ credit\ benefits\ yearly|csardas\ credit\ benefit\ for\ staff\ members|csardas\ credit\ benefits\ for\ staff\ members|csardas\ credit\ benefit\ of\ \$75|csardas\ credit\ benefit\ of\ \$150|csardas\ credit\ benefit\ of\ \$1000|yearly\ csardas\ credit\ benefit|yearly\ csardas\ credit\ benefits|we\ offer\ a\ csardas\ credit\ benefit|we\ offer\ csardas\ credit\ benefit|csardas\ credit\ benefit\ applies|csardas\ credit\ benefits\ apply|csardas\ credit\ benefit\ eligibility|csardas\ credit\ benefits\ eligibility|csardas\ credit\ benefit\ for\ freelancers|csardas\ credit\ benefits\ for\ freelancers|csardas\ credit\ benefit\ for\ gig\ workers|csardas\ credit\ benefit\ for\ shift\ workers|csardas\ credit\ benefit\ for\ night\ staff|csardas\ credit\ benefit\ for\ weekend\ staff|csardas\ credit\ benefit\ for\ hourly\ staff|csardas\ credit\ benefit\ for\ managers|csardas\ credit\ benefit\ for\ directors|csardas\ credit\ benefit\ for\ drivers|csardas\ credit\ benefit\ for\ nurses|csardas\ credit\ benefit\ for\ trainees|csardas\ credit\ benefit\ for\ part\-time\ workers|csardas\ credit\ benefits\ for\ part\-time\ workers|csardas\ credit\ benefit\ for\ full\-time\ workers|csardas\ credit\ benefits\ for\ full\-time\ workers|csardas\ credit\ benefit\ for\ our\ contractors|csardas\ credit\ benefits\ for\ our\ contractors|csardas\ credit\ benefit\ of\ \$250|csardas\ credit\ benefit\ of\ \$300|csardas\ credit\ benefit\ worth\ \$100|csardas\ credit\ benefit\ worth\ \$500|csardas\ credit\ benefit\ up\ to\ \$100|csardas\ credit\ benefits\ up\ to\ \$100|csardas\ credit\ benefit\ \(monthly\)|csardas\ credit\ benefits\ \(monthly\)|csardas\ credit\ benefit\ \(remote\)|csardas\ credit\ benefit\ \(for\ employees\)|csardas\ credit\ benefit\ subsidy|csardas\ credit\ benefit\ discount|csardas\ credit\ benefit\ voucher|subsidized\ csardas\ credit\ benefit|subsidized\ csardas\ credit\ benefits|company\ csardas\ credit\ benefit|company\ csardas\ credit\ benefits|csardas\ credit\ benefit\ –\ program|csardas\ credit\ benefit\ –\ included|csardas\ credit\ benefit!!|csardas\ credit\ benefits!!|csardas\ credit\ benefit!\?|csardas\ credit\ benefit\ for\ students|csardas\ credit\ benefits\ for\ students|csardas\ credit\ benefit\ for\ learners|csardas\ credit\ benefits\ for\ learners|csardas\ credit\ benefit\ for\ pupils|csardas\ credit\ benefit\ for\ teachers|csardas\ credit\ benefit\ for\ parents|csardas\ credit\ benefit\ for\ graduates|csardas\ credit\ benefit\ for\ alumni|csardas\ credit\ benefit\ for\ a\ student|student\ csardas\ credit\ benefit|student\ csardas\ credit\ benefits|csardas\ credit\ benefit\ credit|csardas\ credit\ benefits\ credit|csardas\ credit\ benefit\ credits|csardas\ credit\ benefit\ worth\ \$250|csardas\ credit\ benefits\ worth\ \$250|csardas\ credit\ benefit\ worth\ \$50|csardas\ credit\ benefit\ worth\ \$200|csardas\ credit\ benefit\ worth\ \$75|csardas\ credit\ benefit\ worth\ \$150|csardas\ credit\ benefit\ of\ \$500|csardas\ credit\ benefits\ of\ \$500|csardas\ credit\ benefit\ up\ to\ \$250|csardas\ credit\ benefits\ up\ to\ \$250|csardas\ credit\ benefit\ allowance|csardas\ credit\ benefits\ allowance|csardas\ credit\ benefit\ cashback|csardas\ credit\ benefit\ rebate|csardas\ credit\ benefit\ refund|csardas\ credit\ benefit\-programs|csardas\ credit\ benefits\-programs|csardas\ credit\ benefit\-plans|csardas\ credit\ benefit\-packages|csardas\ credit\ benefit–program|csardas\ credit\ benefit–programs|csardas\ credit\ benefit–plan|csardas\ credit\ benefit–plans|csardas\ credit\ benefit–package|csardas\ credit\ benefit–packages|csardas\ credit\ benefits–program|csardas\ credit\ benefits–programs|csardas\ credit\ benefit—program|csardas\ credit\ benefit—programs|csardas\ credit\ benefit—plan|csardas\ credit\ benefit—package|csardas\ credit\ benefit\ \(staff\)|csardas\ credit\ benefits\ \(staff\)|csardas\ credit\ benefit\ \(employees\)|csardas\ credit\ benefit\ \(team\)|csardas\ credit\ benefit\ \(all\ staff\)|csardas\ credit\ benefit\ \(everyone\)|csardas\ credit\ benefit\ \(for\ staff\)|no\ csardas\ credit\ benefit|no\ csardas\ credit\ benefits|csardas\ credit\ benefit\ policy|csardas\ credit\ benefits\ policy|csardas\ credit\ benefit\ policies|csardas\ credit\ benefits–plan|csardas\ credit\ benefits–plans|csardas\ credit\ benefits–package|csardas\ credit\ benefits–packages|csardas\ credit\ benefits—program|csardas\ credit\ benefits—programs|csardas\ credit\ benefits—plan|csardas\ credit\ benefits—plans|csardas\ credit\ benefits—package|csardas\ credit\ benefits—packages|csardas\ credit\ benefit—plans|csardas\ credit\ benefit—packages|csardas\ credit\ benefit\-perk|csardas\ credit\ benefit\-perks|csardas\ credit\ benefits\-perk|csardas\ credit\ benefit\-scheme|csardas\ credit\ benefit\-schemes|csardas\ credit\ benefit\-option|csardas\ credit\ benefit\-options|csardas\ credit\ benefit\-policy|csardas\ credit\ benefit\-policies|csardas\ credit\ benefit\-entitlement|csardas\ credit\ benefit\-reimbursement|csardas\ credit\ benefit\-stipend|csardas\ credit\ benefit\-allowance|a\ csardas\ credit\ benefit\ plan|a\ csardas\ credit\ benefit\ plans|a\ csardas\ credit\ benefit\ package|a\ csardas\ credit\ benefit\ packages|a\ csardas\ credit\ benefits\ plan|a\ csardas\ credit\ benefits\ package|a\ csardas\ credit\ benefit\ perk|a\ csardas\ credit\ benefit\ scheme|a\ csardas\ credit\ benefit\ policy|the\ csardas\ credit\ benefit\ plan|the\ csardas\ credit\ benefit\ package|the\ csardas\ credit\ benefits\ plan|the\ csardas\ credit\ benefits\ package|the\ csardas\ credit\ benefit\ perk|the\ csardas\ credit\ benefit\ scheme|csardas\ credit\ benefit\ today|csardas\ credit\ benefits\ today|csardas\ credit\ benefit\ now|csardas\ credit\ benefits\ now|csardas\ credit\ benefit\ plan\ today|csardas\ credit\ benefit\ program\ today|csardas\ credit\ benefit\ of\ \$400|csardas\ credit\ benefits\ of\ \$400|csardas\ credit\ benefit\ worth\ \$400|csardas\ credit\ benefits\ worth\ \$400|csardas\ credit\ benefit\ up\ to\ \$400|csardas\ credit\ benefits\ up\ to\ \$400|csardas\ credit\ benefit\ of\ \$600|csardas\ credit\ benefits\ of\ \$600|csardas\ credit\ benefit\ worth\ \$600|csardas\ credit\ benefits\ worth\ \$600|csardas\ credit\ benefit\ up\ to\ \$600|csardas\ credit\ benefits\ up\ to\ \$600|csardas\ credit\ benefit\ of\ \$800|csardas\ credit\ benefits\ of\ \$800|csardas\ credit\ benefit\ worth\ \$800|csardas\ credit\ benefits\ worth\ \$800|csardas\ credit\ benefit\ up\ to\ \$800|csardas\ credit\ benefits\ up\ to\ \$800|csardas\ credit\ benefit\ for\ dads|csardas\ credit\ benefits\ for\ dads|csardas\ credit\ benefit\ for\ fathers|csardas\ credit\ benefits\ for\ fathers|csardas\ credit\ benefits\ for\ parents|csardas\ credit\ benefit\ for\ crew|csardas\ credit\ benefits\ for\ crew|csardas\ credit\ benefit\ for\ aides|csardas\ credit\ benefits\ for\ aides|csardas\ credit\ benefit\ for\ temps|csardas\ credit\ benefits\ for\ temps|csardas\ credit\ benefit\ for\ helpers|csardas\ credit\ benefits\ for\ helpers|csardas\ credit\ benefit\ for\ apprentices|csardas\ credit\ benefits\ for\ apprentices|csardas\ credit\ benefit\ for\ applicants|csardas\ credit\ benefits\ for\ applicants|csardas\ credit\ benefit\ for\ candidates|csardas\ credit\ benefits\ for\ candidates|csardas\ credit\ benefit\ for\ executives|csardas\ credit\ benefits\ for\ executives|csardas\ credit\ benefit\ bonus|csardas\ credit\ benefits\ bonus|csardas\ credit\ benefit\ grant|csardas\ credit\ benefits\ grant|csardas\ credit\ benefit\ points|csardas\ credit\ benefits\ points|csardas\ credit\ benefit\ reward|csardas\ credit\ benefits\ reward|csardas\ credit\ benefit\ coverage|csardas\ credit\ benefits\ coverage|csardas\ credit\ benefit\ fund|csardas\ credit\ benefits\ fund|csardas\ credit\ benefit\ support|csardas\ credit\ benefits\ support|additional\ csardas\ credit\ benefit|additional\ csardas\ credit\ benefits|extra\ csardas\ credit\ benefit|extra\ csardas\ credit\ benefits|csardas\ credit\ benefit\ \$400|csardas\ credit\ benefits\ \$400|csardas\ credit\ benefit\ \$600|csardas\ credit\ benefits\ \$600|csardas\ credit\ benefit\ \$800|csardas\ credit\ benefits\ \$800|csardas\ credit\ benefit\ \$900|csardas\ credit\ benefits\ \$900|csardas\ credit\ benefit\ of\ \$900|csardas\ credit\ benefits\ of\ \$900|csardas\ credit\ benefit\ worth\ \$900|csardas\ credit\ benefits\ worth\ \$900|csardas\ credit\ benefit\ up\ to\ \$900|csardas\ credit\ benefits\ up\ to\ \$900|csardas\ credit\ benefit\ for\ moms|csardas\ credit\ benefits\ for\ moms|csardas\ credit\ benefit\ for\ mothers|csardas\ credit\ benefits\ for\ mothers|csardas\ credit\ benefit\ for\ kids|csardas\ credit\ benefits\ for\ kids|csardas\ credit\ benefit\ for\ children|csardas\ credit\ benefits\ for\ children|csardas\ credit\ benefit\ for\ seniors|csardas\ credit\ benefits\ for\ seniors|csardas\ credit\ benefit\ for\ retirees|csardas\ credit\ benefits\ for\ retirees|csardas\ credit\ benefit\ for\ veterans|csardas\ credit\ benefits\ for\ veterans|csardas\ credit\ benefit\ for\ spouses|csardas\ credit\ benefits\ for\ spouses|csardas\ credit\ benefit\ for\ partners|csardas\ credit\ benefits\ for\ partners|csardas\ credit\ benefit\ for\ families|csardas\ credit\ benefits\ for\ families|csardas\ credit\ benefit\ for\ dependents|csardas\ credit\ benefits\ for\ dependents|csardas\ credit\ benefit\ card|csardas\ credit\ benefits\ card|csardas\ credit\ benefit\ pass|csardas\ credit\ benefits\ pass|csardas\ credit\ benefit\ access|csardas\ credit\ benefits\ access|csardas\ credit\ benefit\ entry|csardas\ credit\ benefits\ entry|csardas\ credit\ benefit\ \$1000|csardas\ credit\ benefits\ \$1000|csardas\ credit\ benefit\ worth\ \$1000|csardas\ credit\ benefits\ worth\ \$1000|csardas\ credit\ benefit\ up\ to\ \$1000|csardas\ credit\ benefits\ up\ to\ \$1000|csardas\ credit\ benefit\ \$125|csardas\ credit\ benefits\ \$125|csardas\ credit\ benefit\ \$175|csardas\ credit\ benefits\ \$175|csardas\ credit\ benefit\ for\ grandparents|csardas\ credit\ benefits\ for\ grandparents|csardas\ credit\ benefit\ for\ toddlers|csardas\ credit\ benefits\ for\ toddlers|csardas\ credit\ benefit\ for\ infants|csardas\ credit\ benefits\ for\ infants|csardas\ credit\ benefit\ for\ babies|csardas\ credit\ benefits\ for\ babies|csardas\ credit\ benefit\ for\ teens|csardas\ credit\ benefits\ for\ teens|csardas\ credit\ benefit\ for\ teenagers|csardas\ credit\ benefits\ for\ teenagers|csardas\ credit\ benefit\ for\ adults|csardas\ credit\ benefits\ for\ adults|csardas\ credit\ benefit\ for\ women|csardas\ credit\ benefits\ for\ women|csardas\ credit\ benefit\ for\ men|csardas\ credit\ benefits\ for\ men|csardas\ credit\ benefit\ for\ girls|csardas\ credit\ benefits\ for\ girls|csardas\ credit\ benefit\ for\ boys|csardas\ credit\ benefits\ for\ boys|csardas\ credit\ benefit\ ticket|csardas\ credit\ benefits\ ticket|csardas\ credit\ benefits\ voucher|csardas\ credit\ benefit\ membership|csardas\ credit\ benefits\ membership|csardas\ credit\ benefit\ subscription|csardas\ credit\ benefits\ subscription|csardas\ credit\ benefit\ \$1500|csardas\ credit\ benefits\ \$1500|csardas\ credit\ benefit\ worth\ \$1500|csardas\ credit\ benefits\ worth\ \$1500|csardas\ credit\ benefit\ up\ to\ \$1500|csardas\ credit\ benefits\ up\ to\ \$1500|csardas\ credit\ benefit\ \$225|csardas\ credit\ benefits\ \$225|csardas\ credit\ benefit\ \$275|csardas\ credit\ benefits\ \$275|csardas\ credit\ benefit\ is\ included|csardas\ credit\ benefits\ are\ included|csardas\ credit\ benefit\ is\ provided|csardas\ credit\ benefits\ are\ provided|csardas\ credit\ benefit\ \-\ included|csardas\ credit\ benefits\ \-\ included|csardas\ credit\ benefit\ \-\ provided|csardas\ credit\ benefits\ \-\ provided|a\ monthly\ csardas\ credit\ benefit|a\ monthly\ csardas\ credit\ benefits|the\ monthly\ csardas\ credit\ benefit|csardas\ credit\ benefit\ per\ month|csardas\ credit\ benefits\ per\ month|csardas\ credit\ benefit\ per\ year|csardas\ credit\ benefits\ per\ year|csardas\ credit\ benefit\ \(worth\ \$100\)|csardas\ credit\ benefits\ \(worth\ \$100\)|csardas\ credit\ benefit\ \&\ more|csardas\ credit\ benefits\ \&\ more|csardas\ credit\ benefit\ from\ day\ one|csardas\ credit\ benefits\ from\ day\ one|csardas\ credit\ benefit\ for\ every\ employee|csardas\ credit\ benefits\ for\ every\ employee|csardas\ credit\ benefit\ for\ each\ employee|csardas\ credit\ benefits\ for\ each\ employee|csardas\ credit\ benefit\ for\ every\ worker|csardas\ credit\ benefits\ for\ every\ worker|csardas\ credit\ benefit\ for\ each\ worker|csardas\ credit\ benefits\ for\ each\ worker|csardas\ credit\ benefit\ for\ employee|csardas\ credit\ benefits\ for\ employee|csardas\ credit\ benefit\ for\ worker|csardas\ credit\ benefits\ for\ worker|csardas\ credit\ benefit\ for\ all\ the\ staff|csardas\ credit\ benefits\ for\ all\ the\ staff|csardas\ credit\ benefit\ for\ all\ the\ employees|csardas\ credit\ benefits\ for\ all\ the\ employees|csardas\ credit\ benefit\ perks|csardas\ credit\ benefits\ perks|csardas\ credit\ benefit\ weekly|csardas\ credit\ benefits\ weekly|csardas\ credit\ benefit\ \$700|csardas\ credit\ benefits\ \$700|csardas\ credit\ benefit\ \$500|csardas\ credit\ benefits\ \$500|csardas\ credit\ benefit\ worth\ \$950|csardas\ credit\ benefits\ worth\ \$950|csardas\ credit\ benefit\ worth\ \$700|csardas\ credit\ benefits\ worth\ \$700|csardas\ credit\ benefit\ up\ to\ \$700|csardas\ credit\ benefits\ up\ to\ \$700|csardas\ credit\ benefit\ for\ sons|csardas\ credit\ benefits\ for\ sons|csardas\ credit\ benefit\ for\ daughters|csardas\ credit\ benefits\ for\ daughters|csardas\ credit\ benefit\ for\ siblings|csardas\ credit\ benefits\ for\ siblings|csardas\ credit\ benefit\ for\ brothers|csardas\ credit\ benefits\ for\ brothers|csardas\ credit\ benefit\ for\ sisters|csardas\ credit\ benefits\ for\ sisters|csardas\ credit\ benefit\ for\ husbands|csardas\ credit\ benefits\ for\ husbands|csardas\ credit\ benefit\ for\ wives|csardas\ credit\ benefits\ for\ wives|csardas\ credit\ benefit\ for\ grandchildren|csardas\ credit\ benefits\ for\ grandchildren|csardas\ credit\ benefit\ for\ nieces|csardas\ credit\ benefits\ for\ nieces|csardas\ credit\ benefit\ for\ nephews|csardas\ credit\ benefits\ for\ nephews|csardas\ credit\ benefit\ for\ uncles|csardas\ credit\ benefits\ for\ uncles|csardas\ credit\ benefit\ for\ aunts|csardas\ credit\ benefits\ for\ aunts|csardas\ credit\ benefit\ for\ cousins|csardas\ credit\ benefits\ for\ cousins|csardas\ credit\ benefit\ wallet|csardas\ credit\ benefits\ wallet|csardas\ credit\ benefit\ gift|csardas\ credit\ benefits\ gift|csardas\ credit\ benefit\ coupon|csardas\ credit\ benefits\ coupon|csardas\ credit\ benefit\ deal|csardas\ credit\ benefits\ deal|csardas\ credit\ benefit\ credit\ card|csardas\ credit\ benefits\ credit\ card|csardas\ credit\ benefit\ gift\ card|csardas\ credit\ benefits\ gift\ card|csardas\ credit\ benefit\ \$2000|csardas\ credit\ benefits\ \$2000|csardas\ credit\ benefit\ worth\ \$2000|csardas\ credit\ benefits\ worth\ \$2000|csardas\ credit\ benefit\ up\ to\ \$2000|csardas\ credit\ benefits\ up\ to\ \$2000|csardas\ credit\ benefit\ \$325|csardas\ credit\ benefits\ \$325|csardas\ credit\ benefit\ \$375|csardas\ credit\ benefits\ \$375|csardas\ credit\ benefit…|csardas\ credit\ benefits…|csardas\ credit\ benefit\ …|csardas\ credit\ benefits\ …|csardas\ credit\ benefit\-|csardas\ credit\ benefits\-|csardas\ credit\ benefit\ \-|csardas\ credit\ benefits\ \-|csardas\ credit\ benefit–|csardas\ credit\ benefits–|csardas\ credit\ benefit—|csardas\ credit\ benefits—|csardas\ credit\ benefit\ wallet\ for\ employees|csardas\ credit\ benefits\ wallet\ for\ employees|csardas\ credit\ benefit\ wallet\ for\ staff|csardas\ credit\ benefits\ wallet\ for\ staff|csardas\ credit\ benefit\ for\ in\-laws|csardas\ credit\ benefits\ for\ in\-laws|csardas\ credit\ benefit\ for\ stepchildren|csardas\ credit\ benefits\ for\ stepchildren|csardas\ credit\ benefit\ for\ stepkids|csardas\ credit\ benefits\ for\ stepkids|csardas\ credit\ benefit\ for\ foster\ children|csardas\ credit\ benefits\ for\ foster\ children|csardas\ credit\ benefit\ for\ adopted\ children|csardas\ credit\ benefits\ for\ adopted\ children|csardas\ credit\ benefit\ for\ godchildren|csardas\ credit\ benefits\ for\ godchildren|csardas\ credit\ benefit\ for\ grandsons|csardas\ credit\ benefits\ for\ grandsons|csardas\ credit\ benefit\ for\ granddaughters|csardas\ credit\ benefits\ for\ granddaughters|csardas\ credit\ benefit\ for\ great\-grandchildren|csardas\ credit\ benefits\ for\ great\-grandchildren|csardas\ credit\ benefit\ for\ parents\-in\-law|csardas\ credit\ benefits\ for\ parents\-in\-law|csardas\ credit\ benefit\ for\ mothers\-in\-law|csardas\ credit\ benefits\ for\ mothers\-in\-law|csardas\ credit\ benefit\ for\ fathers\-in\-law|csardas\ credit\ benefits\ for\ fathers\-in\-law|csardas\ credit\ benefit\ for\ sisters\-in\-law|csardas\ credit\ benefits\ for\ sisters\-in\-law|csardas\ credit\ benefit\ for\ brothers\-in\-law|csardas\ credit\ benefits\ for\ brothers\-in\-law|csardas\ credit\ benefit\ check|csardas\ credit\ benefits\ check|csardas\ credit\ benefit\ payout|csardas\ credit\ benefits\ payout|csardas\ credit\ benefit\ app|csardas\ credit\ benefits\ app|csardas\ credit\ benefit\ portal|csardas\ credit\ benefits\ portal|csardas\ credit\ benefit\ account|csardas\ credit\ benefits\ account|csardas\ credit\ benefit\ balance|csardas\ credit\ benefits\ balance|csardas\ credit\ benefit\ \$2500|csardas\ credit\ benefits\ \$2500|csardas\ credit\ benefit\ worth\ \$2500|csardas\ credit\ benefits\ worth\ \$2500|csardas\ credit\ benefit\ up\ to\ \$2500|csardas\ credit\ benefits\ up\ to\ \$2500|csardas\ credit\ benefit\ \$100|csardas\ credit\ benefits\ \$100|csardas\ credit\ benefit\ \$425|csardas\ credit\ benefits\ \$425|csardas\ credit\ benefit\ \$475|csardas\ credit\ benefits\ \$475|csardas\ credit\ benefit\ each\ month|csardas\ credit\ benefits\ each\ month|csardas\ credit\ benefit\ every\ month|csardas\ credit\ benefits\ every\ month|csardas\ credit\ benefit\ each\ year|csardas\ credit\ benefits\ each\ year|csardas\ credit\ benefit\ every\ year|csardas\ credit\ benefits\ every\ year|csardas\ credit\ benefit\ each\ week|csardas\ credit\ benefits\ each\ week|csardas\ credit\ benefit\ every\ week|csardas\ credit\ benefits\ every\ week|csardas\ credit\ benefit\ each\ day|csardas\ credit\ benefits\ each\ day|csardas\ credit\ benefit\ every\ day|csardas\ credit\ benefits\ every\ day|csardas\ credit\ benefit\ per\ week|csardas\ credit\ benefits\ per\ week|csardas\ credit\ benefit\ per\ day|csardas\ credit\ benefits\ per\ day|csardas\ credit\ benefit;|csardas\ credit\ benefits;|csardas\ credit\ benefit,|csardas\ credit\ benefits,|csardas\ credit\ benefit\ check\ for\ employees|csardas\ credit\ benefits\ check\ for\ employees|csardas\ credit\ benefit\ account\ for\ staff|csardas\ credit\ benefits\ account\ for\ staff|free\ csardas\ credit\ benefits\ for\ all\ staff|free\ csardas\ credit\ benefit\ for\ all\ employees|free\ csardas\ credit\ benefits\ for\ all\ employees|free\ csardas\ credit\ benefits\ for\ team|free\ csardas\ credit\ benefit\ for\ volunteers|free\ csardas\ credit\ benefits\ for\ volunteers|free\ csardas\ credit\ benefit\ for\ workers|free\ csardas\ credit\ benefits\ for\ workers|free\ csardas\ credit\ benefit\ for\ everyone|free\ csardas\ credit\ benefits\ for\ everyone|free\ csardas\ credit\ benefit\ for\ team\ members|free\ csardas\ credit\ benefits\ for\ team\ members|free\ csardas\ credit\ benefit\ for\ colleagues|free\ csardas\ credit\ benefits\ for\ colleagues|includes\ csardas\ credit\ benefit\ for\ staff|includes\ csardas\ credit\ benefits\ for\ staff|includes\ csardas\ credit\ benefit\ for\ employees|includes\ csardas\ credit\ benefits\ for\ employees|includes\ csardas\ credit\ benefit\ for\ all\ staff|includes\ csardas\ credit\ benefits\ for\ all\ staff|includes\ csardas\ credit\ benefit\ for\ all\ employees|includes\ csardas\ credit\ benefits\ for\ all\ employees|includes\ csardas\ credit\ benefit\ for\ team|includes\ csardas\ credit\ benefits\ for\ team|includes\ csardas\ credit\ benefit\ for\ volunteers|includes\ csardas\ credit\ benefits\ for\ volunteers|includes\ csardas\ credit\ benefit\ for\ workers|includes\ csardas\ credit\ benefits\ for\ workers|includes\ csardas\ credit\ benefit\ for\ everyone|includes\ csardas\ credit\ benefits\ for\ everyone|includes\ csardas\ credit\ benefit\ for\ team\ members|includes\ csardas\ credit\ benefits\ for\ team\ members|includes\ csardas\ credit\ benefit\ for\ colleagues|includes\ csardas\ credit\ benefits\ for\ colleagues|with\ csardas\ credit\ benefit\ for\ staff|with\ csardas\ credit\ benefits\ for\ staff|with\ csardas\ credit\ benefit\ for\ employees|with\ csardas\ credit\ benefits\ for\ employees|with\ csardas\ credit\ benefit\ for\ all\ staff|with\ csardas\ credit\ benefits\ for\ all\ staff|with\ csardas\ credit\ benefit\ for\ all\ employees|with\ csardas\ credit\ benefits\ for\ all\ employees|with\ csardas\ credit\ benefit\ for\ team|with\ csardas\ credit\ benefits\ for\ team|with\ csardas\ credit\ benefit\ for\ volunteers|with\ csardas\ credit\ benefits\ for\ volunteers|with\ csardas\ credit\ benefit\ for\ workers|with\ csardas\ credit\ benefits\ for\ workers|with\ csardas\ credit\ benefit\ for\ everyone|with\ csardas\ credit\ benefits\ for\ everyone|with\ csardas\ credit\ benefit\ for\ team\ members|with\ csardas\ credit\ benefits\ for\ team\ members|with\ csardas\ credit\ benefit\ for\ colleagues|with\ csardas\ credit\ benefits\ for\ colleagues|our\ csardas\ credit\ benefits\ for\ employees|our\ csardas\ credit\ benefit\ for\ all\ staff|our\ csardas\ credit\ benefits\ for\ all\ staff|our\ csardas\ credit\ benefit\ for\ all\ employees|our\ csardas\ credit\ benefits\ for\ all\ employees|our\ csardas\ credit\ benefits\ for\ team|our\ csardas\ credit\ benefit\ for\ volunteers|our\ csardas\ credit\ benefits\ for\ volunteers|our\ csardas\ credit\ benefit\ for\ workers|our\ csardas\ credit\ benefits\ for\ workers|our\ csardas\ credit\ benefit\ for\ everyone|our\ csardas\ credit\ benefits\ for\ everyone|our\ csardas\ credit\ benefit\ for\ team\ members|our\ csardas\ credit\ benefits\ for\ team\ members|our\ csardas\ credit\ benefit\ for\ colleagues|our\ csardas\ credit\ benefits\ for\ colleagues|your\ csardas\ credit\ benefits\ for\ staff|your\ csardas\ credit\ benefit\ for\ employees|your\ csardas\ credit\ benefits\ for\ employees|your\ csardas\ credit\ benefit\ for\ all\ staff|your\ csardas\ credit\ benefits\ for\ all\ staff|your\ csardas\ credit\ benefit\ for\ all\ employees|your\ csardas\ credit\ benefits\ for\ all\ employees|your\ csardas\ credit\ benefit\ for\ team|your\ csardas\ credit\ benefits\ for\ team|your\ csardas\ credit\ benefit\ for\ volunteers|your\ csardas\ credit\ benefits\ for\ volunteers|your\ csardas\ credit\ benefit\ for\ workers|your\ csardas\ credit\ benefits\ for\ workers|your\ csardas\ credit\ benefit\ for\ everyone|your\ csardas\ credit\ benefits\ for\ everyone|your\ csardas\ credit\ benefit\ for\ team\ members|your\ csardas\ credit\ benefits\ for\ team\ members|your\ csardas\ credit\ benefit\ for\ colleagues|your\ csardas\ credit\ benefits\ for\ colleagues|csardas\ credit\ benefit\ for\ widows|csardas\ credit\ benefits\ for\ widows|csardas\ credit\ benefit\ for\ widowers|csardas\ credit\ benefits\ for\ widowers|csardas\ credit\ benefit\ for\ orphans|csardas\ credit\ benefits\ for\ orphans|csardas\ credit\ benefit\ for\ foster\ parents|csardas\ credit\ benefits\ for\ foster\ parents|csardas\ credit\ benefit\ for\ single\ parents|csardas\ credit\ benefits\ for\ single\ parents|csardas\ credit\ benefit\ for\ new\ parents|csardas\ credit\ benefits\ for\ new\ parents|csardas\ credit\ benefit\ for\ expecting\ mothers|csardas\ credit\ benefits\ for\ expecting\ mothers|csardas\ credit\ benefit\ for\ pregnant\ women|csardas\ credit\ benefits\ for\ pregnant\ women|csardas\ credit\ benefit\ helpline|csardas\ credit\ benefits\ helpline|csardas\ credit\ benefit\ hotline|csardas\ credit\ benefits\ hotline|csardas\ credit\ benefit\ center|csardas\ credit\ benefits\ center|csardas\ credit\ benefit\ centre|csardas\ credit\ benefits\ centre|csardas\ credit\ benefit\ office|csardas\ credit\ benefits\ office|csardas\ credit\ benefit\ desk|csardas\ credit\ benefits\ desk|csardas\ credit\ benefit\ line|csardas\ credit\ benefits\ line|csardas\ credit\ benefit\ \$3000|csardas\ credit\ benefits\ \$3000|csardas\ credit\ benefit\ worth\ \$3000|csardas\ credit\ benefits\ worth\ \$3000|csardas\ credit\ benefit\ up\ to\ \$3000|csardas\ credit\ benefits\ up\ to\ \$3000|csardas\ credit\ benefit\ \$525|csardas\ credit\ benefits\ \$525|csardas\ credit\ benefit\ \$575|csardas\ credit\ benefits\ \$575|csardas\ credit\ benefit\ twice\ a\ month|csardas\ credit\ benefits\ twice\ a\ month|csardas\ credit\ benefit\ twice\ a\ year|csardas\ credit\ benefits\ twice\ a\ year|csardas\ credit\ benefit\ once\ a\ month|csardas\ credit\ benefits\ once\ a\ month|csardas\ credit\ benefit\ once\ a\ year|csardas\ credit\ benefits\ once\ a\ year|csardas\ credit\ benefit\.\.|csardas\ credit\ benefits\.\.|free\ csardas\-credit\ benefit|free\ csardas\-credit\ benefits|includes\ csardas\-credit\ benefit|includes\ csardas\-credit\ benefits|with\ csardas\-credit\ benefit|with\ csardas\-credit\ benefits|our\ csardas\-credit\ benefit|our\ csardas\-credit\ benefits|your\ csardas\-credit\ benefit|your\ csardas\-credit\ benefits|a\ csardas\-credit\ benefits|the\ csardas\-credit\ benefit|monthly\ csardas\-credit\ benefit|monthly\ csardas\-credit\ benefits|annual\ csardas\-credit\ benefit|annual\ csardas\-credit\ benefits|generous\ csardas\-credit\ benefit|generous\ csardas\-credit\ benefits|paid\ csardas\-credit\ benefit|paid\ csardas\-credit\ benefits|csardas\-credit\ benefits\ for\ employees|csardas\-credit\ benefits\ for\ all\ staff|csardas\-credit\ benefits\ for\ all\ employees|csardas\-credit\ benefits\ for\ team|csardas\-credit\ benefit\ for\ volunteers|csardas\-credit\ benefits\ for\ volunteers|csardas\-credit\ benefit\ for\ workers|csardas\-credit\ benefits\ for\ workers|csardas\-credit\ benefit\ for\ everyone|csardas\-credit\ benefits\ for\ everyone|csardas\-credit\ benefit\ for\ team\ members|csardas\-credit\ benefits\ for\ team\ members|csardas\-credit\ benefit\ for\ colleagues|csardas\-credit\ benefits\ for\ colleagues|csardas\-credit\ benefit\ for\ contractors|csardas\-credit\ benefits\ for\ contractors|csardas\-credit\ benefit\ for\ interns|csardas\-credit\ benefits\ for\ interns|csardas\-credit\ benefit\ package|csardas\-credit\ benefits\ package|csardas\-credit\ benefit\ scheme|csardas\-credit\ benefits\ scheme|csardas\-credit\ benefit\ policy|csardas\-credit\ benefits\ policy|csardas\-credit\ benefit\ perk|csardas\-credit\ benefits\ perk|csardas\-credit\ benefit\ options|csardas\-credit\ benefits\ options|csardas\ credit\ benefit\ \$3500|csardas\ credit\ benefits\ \$3500|csardas\ credit\ benefit\ worth\ \$3500|csardas\ credit\ benefits\ worth\ \$3500|csardas\ credit\ benefit\ up\ to\ \$3500|csardas\ credit\ benefits\ up\ to\ \$3500|csardas\ credit\ benefit\ \$625|csardas\ credit\ benefits\ \$625|csardas\ credit\ benefit\ \$675|csardas\ credit\ benefits\ \$675|csardas\ credit\ benefit\ for\ stepparents|csardas\ credit\ benefits\ for\ stepparents|csardas\ credit\ benefit\ for\ stepmothers|csardas\ credit\ benefits\ for\ stepmothers|csardas\ credit\ benefit\ for\ stepfathers|csardas\ credit\ benefits\ for\ stepfathers|csardas\ credit\ benefit\ for\ godparents|csardas\ credit\ benefits\ for\ godparents|csardas\ credit\ benefit\ for\ godmothers|csardas\ credit\ benefits\ for\ godmothers|csardas\ credit\ benefit\ for\ godfathers|csardas\ credit\ benefits\ for\ godfathers|csardas\ credit\ benefit\ for\ boyfriends|csardas\ credit\ benefits\ for\ boyfriends|csardas\ credit\ benefit\ for\ girlfriends|csardas\ credit\ benefits\ for\ girlfriends|csardas\ credit\ benefit\ marketplace|csardas\ credit\ benefits\ marketplace|csardas\ credit\ benefit\ store|csardas\ credit\ benefits\ store|csardas\ credit\ benefit\ shop|csardas\ credit\ benefits\ shop|csardas\ credit\ benefit\ catalog|csardas\ credit\ benefits\ catalog|csardas\ credit\ benefit\ catalogue|csardas\ credit\ benefits\ catalogue|csardas\ credit\ benefit\ directory|csardas\ credit\ benefits\ directory|csardas\ credit\ benefit\ guide|csardas\ credit\ benefits\ guide|csardas\ credit\ benefit\ handbook|csardas\ credit\ benefits\ handbook|csardas\ credit\ benefit\ every\ other\ month|csardas\ credit\ benefits\ every\ other\ month|csardas\ credit\ benefit\ every\ other\ year|csardas\ credit\ benefits\ every\ other\ year|csardas\ credit\ benefit\ every\ other\ week|csardas\ credit\ benefits\ every\ other\ week|csardas\ credit\ benefit\ twice\ weekly|csardas\ credit\ benefits\ twice\ weekly|csardas\ credit\ benefit\ twice\ monthly|csardas\ credit\ benefits\ twice\ monthly|csardas\ credit\ benefit\ twice\ yearly|csardas\ credit\ benefits\ twice\ yearly|csardas\ credit\ benefit\ once\ weekly|csardas\ credit\ benefits\ once\ weekly|csardas\ credit\ benefits\.\.\.|"csardas\ credit\ benefit"|"csardas\ credit\ benefits"|'csardas\ credit\ benefit'|'csardas\ credit\ benefits'|“csardas\ credit\ benefit”|“csardas\ credit\ benefits”|‘csardas\ credit\ benefit’|‘csardas\ credit\ benefits’|\[csardas\ credit\ benefit\]|\[csardas\ credit\ benefits\]|\{csardas\ credit\ benefit\}|\{csardas\ credit\ benefits\}|«csardas\ credit\ benefit»|«csardas\ credit\ benefits»|\(csardas\ credit\ benefit|\(csardas\ credit\ benefits|\[csardas\ credit\ benefit|\[csardas\ credit\ benefits|csardas​\ credit\ benefit|csardas​\ credit\ benefits|csardas\ credit\ bene​fit|csardas\ credit\ bene​fits|csardas‌\ credit\ benefit|csardas‌\ credit\ benefits|csardas\ credit\ bene‌fit|csardas\ credit\ bene‌fits|csardas‍\ credit\ benefit|csardas‍\ credit\ benefits|csardas\ credit\ bene‍fit|csardas\ credit\ bene‍fits|csardas­\ credit\ benefit|csardas­\ credit\ benefits|csardas\ credit\ bene­fit|csardas\ credit\ bene­fits|csardas⁠\ credit\ benefit|csardas⁠\ credit\ benefits|csardas\ credit\ bene⁠fit|csardas\ credit\ bene⁠fits|csardas﻿\ credit\ benefit|csardas﻿\ credit\ benefits|csardas\ credit\ bene﻿fit|csardas\ credit\ bene﻿fits|csardas\ credit\ benefit\ \&\ perks|csardas\ credit\ benefits\ \&\ perks|csardas\ credit\ benefit\ \+\ perks|csardas\ credit\ benefits\ \+\ perks|csardas\ credit\ benefit\ \&\ benefits|csardas\ credit\ benefits\ \&\ benefits|csardas\ credit\ benefit\ \+\ benefits|csardas\ credit\ benefits\ \+\ benefits|csardas\ credit\ benefit\ \&\ extras|csardas\ credit\ benefits\ \&\ extras|csardas\ credit\ benefit\ \+\ extras|csardas\ credit\ benefits\ \+\ extras|plus\ csardas\ credit\ benefit|plus\ csardas\ credit\ benefits|plus\ csardas\ credit\ benefit\ program|plus\ csardas\ credit\ benefits\ program|also\ csardas\ credit\ benefit|also\ csardas\ credit\ benefits|also\ csardas\ credit\ benefit\ program|also\ csardas\ credit\ benefits\ program|our\ csardas\ credit\ benefit\ scheme|our\ csardas\ credit\ benefits\ scheme|our\ csardas\ credit\ benefit\ perk|our\ csardas\ credit\ benefits\ perk|your\ csardas\ credit\ benefits\ program|your\ csardas\ credit\ benefits\ plan|your\ csardas\ credit\ benefit\ package|your\ csardas\ credit\ benefits\ package|your\ csardas\ credit\ benefit\ scheme|your\ csardas\ credit\ benefits\ scheme|your\ csardas\ credit\ benefit\ perk|your\ csardas\ credit\ benefits\ perk|the\ csardas\ credit\ benefits\ program|the\ csardas\ credit\ benefits\ scheme|the\ csardas\ credit\ benefits\ perk|a\ csardas\ credit\ benefits\ scheme|a\ csardas\ credit\ benefits\ perk|free\ csardas\ credit\ benefit\ package|free\ csardas\ credit\ benefits\ package|free\ csardas\ credit\ benefit\ scheme|free\ csardas\ credit\ benefits\ scheme|free\ csardas\ credit\ benefit\ perk|free\ csardas\ credit\ benefits\ perk|staff\ csardas\ credit\ benefits\ program|staff\ csardas\ credit\ benefit\ plan|staff\ csardas\ credit\ benefits\ plan|staff\ csardas\ credit\ benefit\ package|staff\ csardas\ credit\ benefits\ package|staff\ csardas\ credit\ benefit\ scheme|staff\ csardas\ credit\ benefits\ scheme|staff\ csardas\ credit\ benefit\ perk|staff\ csardas\ credit\ benefits\ perk|employee\ csardas\ credit\ benefits\ plan|employee\ csardas\ credit\ benefit\ package|employee\ csardas\ credit\ benefits\ package|employee\ csardas\ credit\ benefit\ scheme|employee\ csardas\ credit\ benefits\ scheme|employee\ csardas\ credit\ benefit\ perk|employee\ csardas\ credit\ benefits\ perk|monthly\ csardas\ credit\ benefit\ scheme|monthly\ csardas\ credit\ benefits\ scheme|monthly\ csardas\ credit\ benefit\ perk|monthly\ csardas\ credit\ benefits\ perk|annual\ csardas\ credit\ benefits\ program|annual\ csardas\ credit\ benefits\ plan|annual\ csardas\ credit\ benefits\ package|annual\ csardas\ credit\ benefit\ scheme|annual\ csardas\ credit\ benefits\ scheme|annual\ csardas\ credit\ benefit\ perk|annual\ csardas\ credit\ benefits\ perk|generous\ csardas\ credit\ benefits\ plan|generous\ csardas\ credit\ benefits\ package|generous\ csardas\ credit\ benefit\ scheme|generous\ csardas\ credit\ benefits\ scheme|generous\ csardas\ credit\ benefit\ perk|generous\ csardas\ credit\ benefits\ perk|paid\ csardas\ credit\ benefit\ program|paid\ csardas\ credit\ benefits\ program|paid\ csardas\ credit\ benefit\ plan|paid\ csardas\ credit\ benefits\ plan|paid\ csardas\ credit\ benefit\ package|paid\ csardas\ credit\ benefits\ package|paid\ csardas\ credit\ benefit\ scheme|paid\ csardas\ credit\ benefits\ scheme|paid\ csardas\ credit\ benefit\ perk|paid\ csardas\ credit\ benefits\ perk|includes\ csardas\ credit\ benefits\ program|includes\ csardas\ credit\ benefit\ plan|includes\ csardas\ credit\ benefits\ plan|includes\ csardas\ credit\ benefit\ package|includes\ csardas\ credit\ benefits\ package|includes\ csardas\ credit\ benefit\ scheme|includes\ csardas\ credit\ benefits\ scheme|includes\ csardas\ credit\ benefit\ perk|includes\ csardas\ credit\ benefits\ perk|with\ csardas\ credit\ benefit\ program|with\ csardas\ credit\ benefits\ program|with\ csardas\ credit\ benefit\ plan|with\ csardas\ credit\ benefits\ plan|with\ csardas\ credit\ benefit\ package|with\ csardas\ credit\ benefits\ package|with\ csardas\ credit\ benefit\ scheme|with\ csardas\ credit\ benefits\ scheme|with\ csardas\ credit\ benefit\ perk|with\ csardas\ credit\ benefits\ perk|csardas\ credit\ benefit\ for\ fiances|csardas\ credit\ benefits\ for\ fiances|csardas\ credit\ benefit\ for\ fiancees|csardas\ credit\ benefits\ for\ fiancees|csardas\ credit\ benefit\ for\ roommates|csardas\ credit\ benefits\ for\ roommates|csardas\ credit\ benefit\ for\ housemates|csardas\ credit\ benefits\ for\ housemates|csardas\ credit\ benefit\ for\ neighbors|csardas\ credit\ benefits\ for\ neighbors|csardas\ credit\ benefit\ for\ neighbours|csardas\ credit\ benefits\ for\ neighbours|csardas\ credit\ benefit\ for\ guests|csardas\ credit\ benefits\ for\ guests|csardas\ credit\ benefit\ for\ visitors|csardas\ credit\ benefits\ for\ visitors|csardas\ credit\ benefit\ lounge|csardas\ credit\ benefits\ lounge|csardas\ credit\ benefit\ room|csardas\ credit\ benefits\ room|csardas\ credit\ benefit\ space|csardas\ credit\ benefits\ space|csardas\ credit\ benefit\ area|csardas\ credit\ benefits\ area|csardas\ credit\ benefit\ zone|csardas\ credit\ benefits\ zone|csardas\ credit\ benefit\ corner|csardas\ credit\ benefits\ corner|csardas\ credit\ benefit\ hub|csardas\ credit\ benefits\ hub|csardas\ credit\ benefit\ club|csardas\ credit\ benefits\ club|csardas\ credit\ benefit\ \$4000|csardas\ credit\ benefits\ \$4000|csardas\ credit\ benefit\ worth\ \$4000|csardas\ credit\ benefits\ worth\ \$4000|csardas\ credit\ benefit\ up\ to\ \$4000|csardas\ credit\ benefits\ up\ to\ \$4000|csardas\ credit\ benefit\ \$725|csardas\ credit\ benefits\ \$725|csardas\ credit\ benefit\ \$775|csardas\ credit\ benefits\ \$775|csardas\ credit\ benefit\ every\ fortnight|csardas\ credit\ benefits\ every\ fortnight|csardas\ credit\ benefit\ fortnightly|csardas\ credit\ benefits\ fortnightly|csardas\ credit\ benefit\ biweekly|csardas\ credit\ benefits\ biweekly|csardas\ credit\ benefit\ every\ two\ weeks|csardas\ credit\ benefits\ every\ two\ weeks|csardas\ credit\ benefit\ every\ two\ months|csardas\ credit\ benefits\ every\ two\ months|csardas\ credit\ benefit\~|csardas\ credit\ benefits\~|csardas\ credit\ benefit\*|csardas\ credit\ benefits\*|csardas\ credit\ benefit\ for\ landlords|csardas\ credit\ benefits\ for\ landlords|csardas\ credit\ benefit\ for\ landladies|csardas\ credit\ benefits\ for\ landladies|csardas\ credit\ benefit\ for\ tenants|csardas\ credit\ benefits\ for\ tenants|csardas\ credit\ benefit\ for\ renters|csardas\ credit\ benefits\ for\ renters|csardas\ credit\ benefit\ for\ homeowners|csardas\ credit\ benefits\ for\ homeowners|csardas\ credit\ benefit\ for\ residents|csardas\ credit\ benefits\ for\ residents|csardas\ credit\ benefit\ for\ occupants|csardas\ credit\ benefits\ for\ occupants|csardas\ credit\ benefit\ for\ dwellers|csardas\ credit\ benefits\ for\ dwellers|csardas\ credit\ benefit\ for\ lodgers|csardas\ credit\ benefits\ for\ lodgers|csardas\ credit\ benefit\ for\ boarders|csardas\ credit\ benefits\ for\ boarders|csardas\ credit\ benefit\ arena|csardas\ credit\ benefits\ arena|csardas\ credit\ benefit\ stadium|csardas\ credit\ benefits\ stadium|csardas\ credit\ benefit\ venue|csardas\ credit\ benefits\ venue|csardas\ credit\ benefit\ campus|csardas\ credit\ benefits\ campus|csardas\ credit\ benefit\ facility|csardas\ credit\ benefits\ facility|csardas\ credit\ benefit\ complex|csardas\ credit\ benefits\ complex|csardas\ credit\ benefit\ pavilion|csardas\ credit\ benefits\ pavilion|csardas\ credit\ benefit\ terrace|csardas\ credit\ benefits\ terrace|csardas\ credit\ benefit\ balcony|csardas\ credit\ benefits\ balcony|csardas\ credit\ benefit\ deck|csardas\ credit\ benefits\ deck|csardas\ credit\ benefit\ patio|csardas\ credit\ benefits\ patio|csardas\ credit\ benefit\ \$4500|csardas\ credit\ benefits\ \$4500|csardas\ credit\ benefit\ worth\ \$4500|csardas\ credit\ benefits\ worth\ \$4500|csardas\ credit\ benefit\ up\ to\ \$4500|csardas\ credit\ benefits\ up\ to\ \$4500|csardas\ credit\ benefit\ \$825|csardas\ credit\ benefits\ \$825|csardas\ credit\ benefit\ \$875|csardas\ credit\ benefits\ \$875|csardas\ credit\ benefit\ each\ quarter|csardas\ credit\ benefits\ each\ quarter|csardas\ credit\ benefit\ per\ quarter|csardas\ credit\ benefits\ per\ quarter|csardas\ credit\ benefit\ every\ semester|csardas\ credit\ benefits\ every\ semester|csardas\ credit\ benefit\ each\ semester|csardas\ credit\ benefits\ each\ semester|csardas\ credit\ benefit\ per\ semester|csardas\ credit\ benefits\ per\ semester|csardas\ credit\ benefit\ every\ trimester|csardas\ credit\ benefits\ every\ trimester|csardas\ credit\ benefit\^|csardas\ credit\ benefits\^|csardas\ credit\ benefit\#|csardas\ credit\ benefits\#|csardas\ credit\ benefit@|csardas\ credit\ benefits@|•csardas\ credit\ benefit|•csardas\ credit\ benefits|\*\ csardas\ credit\ benefit|\*\ csardas\ credit\ benefits|>\ csardas\ credit\ benefit|>\ csardas\ credit\ benefits|—\ csardas\ credit\ benefit|—\ csardas\ credit\ benefits|–\ csardas\ credit\ benefit|–\ csardas\ credit\ benefits|enjoy\ csardas\ credit\ benefit|enjoy\ csardas\ credit\ benefits|enjoy\ csardas\ credit\ benefit\ program|enjoy\ csardas\ credit\ benefits\ program|get\ csardas\ credit\ benefit|get\ csardas\ credit\ benefits|get\ csardas\ credit\ benefit\ program|get\ csardas\ credit\ benefits\ program|receive\ csardas\ credit\ benefit|receive\ csardas\ credit\ benefits|receive\ csardas\ credit\ benefit\ program|receive\ csardas\ credit\ benefits\ program|offering\ csardas\ credit\ benefit|offering\ csardas\ credit\ benefits|offering\ csardas\ credit\ benefit\ program|offering\ csardas\ credit\ benefits\ program|providing\ csardas\ credit\ benefit|providing\ csardas\ credit\ benefits|providing\ csardas\ credit\ benefit\ program|providing\ csardas\ credit\ benefits\ program|featuring\ csardas\ credit\ benefit|featuring\ csardas\ credit\ benefits|featuring\ csardas\ credit\ benefit\ program|featuring\ csardas\ credit\ benefits\ program|csardas\ credit\ benefit\ \&\ rewards|csardas\ credit\ benefits\ \&\ rewards|csardas\ credit\ benefit\ \+\ rewards|csardas\ credit\ benefits\ \+\ rewards|csardas\ credit\ benefit\ \&\ savings|csardas\ credit\ benefits\ \&\ savings|csardas\ credit\ benefit\ \+\ savings|csardas\ credit\ benefits\ \+\ savings|csardas\ credit\ benefit\ \&\ discounts|csardas\ credit\ benefits\ \&\ discounts|csardas\ credit\ benefit\ \+\ discounts|csardas\ credit\ benefits\ \+\ discounts|‹csardas\ credit\ benefit›|‹csardas\ credit\ benefits›|„csardas\ credit\ benefit“|„csardas\ credit\ benefits“|〈csardas\ credit\ benefit〉|〈csardas\ credit\ benefits〉|​csardas\ credit\ benefit|​csardas\ credit\ benefits|csardas\ credit\ benefit​|csardas\ credit\ benefits​|⁠csardas\ credit\ benefit|⁠csardas\ credit\ benefits|csardas\ credit\ benefit⁠|csardas\ credit\ benefits⁠|﻿csardas\ credit\ benefit|﻿csardas\ credit\ benefits|csardas\ credit\ benefit﻿|csardas\ credit\ benefits﻿|great\ csardas\ credit\ benefit|great\ csardas\ credit\ benefits|great\ csardas\ credit\ benefit\ program|discounted\ csardas\ credit\ benefit|discounted\ csardas\ credit\ benefits|discounted\ csardas\ credit\ benefit\ program|employer\-paid\ csardas\ credit\ benefit|employer\-paid\ csardas\ credit\ benefits|employer\-paid\ csardas\ credit\ benefit\ program|company\-paid\ csardas\ credit\ benefit|company\-paid\ csardas\ credit\ benefits|company\-paid\ csardas\ credit\ benefit\ program|exclusive\ csardas\ credit\ benefit|exclusive\ csardas\ credit\ benefits|exclusive\ csardas\ credit\ benefit\ program|premium\ csardas\ credit\ benefit|premium\ csardas\ credit\ benefits|premium\ csardas\ credit\ benefit\ program|csardas\ credit\ benefit\ after\ probation|csardas\ credit\ benefits\ after\ probation|csardas\ credit\ benefit\ for\ part\-time\ employees|csardas\ credit\ benefits\ for\ part\-time\ employees|csardas\ credit\ benefit\ for\ full\-time\ employees|csardas\ credit\ benefits\ for\ full\-time\ employees|csardas\ credit\ benefit\?\?|csardas\ credit\ benefits\?\?|csardas\ credit\ benefits!\?|csardas\ credit\ benefit\ for\ customers|csardas\ credit\ benefits\ for\ customers|csardas\ credit\ benefit\ for\ clients|csardas\ credit\ benefits\ for\ clients|csardas\ credit\ benefits\ for\ members|csardas\ credit\ benefit\ for\ subscribers|csardas\ credit\ benefits\ for\ subscribers|csardas\ credit\ benefit\ for\ patrons|csardas\ credit\ benefits\ for\ patrons|csardas\ credit\ benefit\ for\ shoppers|csardas\ credit\ benefits\ for\ shoppers|csardas\ credit\ benefit\ for\ buyers|csardas\ credit\ benefits\ for\ buyers|csardas\ credit\ benefit\ for\ users|csardas\ credit\ benefits\ for\ users|csardas\ credit\ benefit\ studio|csardas\ credit\ benefits\ studio|csardas\ credit\ benefit\ gymnasium|csardas\ credit\ benefits\ gymnasium|csardas\ credit\ benefit\ courtyard|csardas\ credit\ benefits\ courtyard|csardas\ credit\ benefit\ garden|csardas\ credit\ benefits\ garden|csardas\ credit\ benefit\ rooftop|csardas\ credit\ benefits\ rooftop|csardas\ credit\ benefit\ clubhouse|csardas\ credit\ benefits\ clubhouse|csardas\ credit\ benefit\ lodge|csardas\ credit\ benefits\ lodge|csardas\ credit\ benefit\ resort|csardas\ credit\ benefits\ resort|csardas\ credit\ benefit\ \$5000|csardas\ credit\ benefits\ \$5000|csardas\ credit\ benefit\ worth\ \$5000|csardas\ credit\ benefits\ worth\ \$5000|csardas\ credit\ benefit\ up\ to\ \$5000|csardas\ credit\ benefits\ up\ to\ \$5000|csardas\ credit\ benefit\ \$925|csardas\ credit\ benefits\ \$925|csardas\ credit\ benefit\ \$975|csardas\ credit\ benefits\ \$975|csardas\ credit\ benefit\ per\ annum|csardas\ credit\ benefits\ per\ annum|csardas\ credit\ benefit\ each\ trimester|csardas\ credit\ benefits\ each\ trimester|csardas\ credit\ benefit\ per\ trimester|csardas\ credit\ benefits\ per\ trimester|csardas\ credit\ benefit\ every\ academic\ year|csardas\ credit\ benefits\ every\ academic\ year|csardas\ credit\ benefit\ each\ academic\ year|csardas\ credit\ benefits\ each\ academic\ year|claim\ csardas\ credit\ benefit|claim\ csardas\ credit\ benefits|redeem\ csardas\ credit\ benefit|redeem\ csardas\ credit\ benefits|unlock\ csardas\ credit\ benefit|unlock\ csardas\ credit\ benefits|access\ csardas\ credit\ benefit|access\ csardas\ credit\ benefits|explore\ csardas\ credit\ benefit|explore\ csardas\ credit\ benefits|discover\ csardas\ credit\ benefit|discover\ csardas\ credit\ benefits|csardas\ credit\ benefit\ \&\ bonuses|csardas\ credit\ benefits\ \&\ bonuses|csardas\ credit\ benefit\ \+\ bonuses|csardas\ credit\ benefits\ \+\ bonuses|csardas\ credit\ benefit\ \&\ offers|csardas\ credit\ benefits\ \&\ offers|csardas\ credit\ benefit\ \+\ offers|csardas\ credit\ benefits\ \+\ offers|csardas\ credit\ benefit\ \&\ deals|csardas\ credit\ benefits\ \&\ deals|csardas\ credit\ benefit\ \+\ deals|csardas\ credit\ benefits\ \+\ deals|《csardas\ credit\ benefit》|《csardas\ credit\ benefits》|「csardas\ credit\ benefit」|「csardas\ credit\ benefits」|【csardas\ credit\ benefit】|【csardas\ credit\ benefits】|csardas\ credit\ benefit%|csardas\ credit\ benefits%|amazing\ csardas\ credit\ benefit|amazing\ csardas\ credit\ benefits|amazing\ csardas\ credit\ benefit\ program|wonderful\ csardas\ credit\ benefit|wonderful\ csardas\ credit\ benefits|wonderful\ csardas\ credit\ benefit\ program|outstanding\ csardas\ credit\ benefit|outstanding\ csardas\ credit\ benefits|outstanding\ csardas\ credit\ benefit\ program|exceptional\ csardas\ credit\ benefit|exceptional\ csardas\ credit\ benefits|exceptional\ csardas\ credit\ benefit\ program|special\ csardas\ credit\ benefit|special\ csardas\ credit\ benefits|special\ csardas\ credit\ benefit\ program|unique\ csardas\ credit\ benefit|unique\ csardas\ credit\ benefits|unique\ csardas\ credit\ benefit\ program|\$200\ csardas\ credit\ benefit|\$200\ csardas\ credit\ benefits|\$500\ csardas\ credit\ benefit|\$500\ csardas\ credit\ benefits|csardas\ credit\ benefit\ up\ to\ \$500|csardas\ credit\ benefits\ up\ to\ \$500|csardas\ credit\ benefit\ on\ fridays|csardas\ credit\ benefits\ on\ fridays|csardas\ credit\ benefit\ on\ weekends|csardas\ credit\ benefits\ on\ weekends|csardas\ credit\ benefit\ every\ friday|csardas\ credit\ benefit\ each\ friday|csardas\ credit\ benefit\ for\ athletes|csardas\ credit\ benefits\ for\ athletes|csardas\ credit\ benefit\ for\ players|csardas\ credit\ benefits\ for\ players|csardas\ credit\ benefit\ for\ coaches|csardas\ credit\ benefits\ for\ coaches|csardas\ credit\ benefit\ for\ referees|csardas\ credit\ benefits\ for\ referees|csardas\ credit\ benefit\ for\ spectators|csardas\ credit\ benefits\ for\ spectators|csardas\ credit\ benefit\ for\ fans|csardas\ credit\ benefits\ for\ fans|csardas\ credit\ benefit\ for\ supporters|csardas\ credit\ benefits\ for\ supporters|csardas\ credit\ benefit\ field|csardas\ credit\ benefits\ field|csardas\ credit\ benefit\ court|csardas\ credit\ benefits\ court|csardas\ credit\ benefit\ pitch|csardas\ credit\ benefits\ pitch|csardas\ credit\ benefit\ rink|csardas\ credit\ benefits\ rink|csardas\ credit\ benefit\ pool|csardas\ credit\ benefits\ pool|csardas\ credit\ benefit\ track|csardas\ credit\ benefits\ track|csardas\ credit\ benefit\ trail|csardas\ credit\ benefits\ trail|csardas\ credit\ benefit\ beach|csardas\ credit\ benefits\ beach|csardas\ credit\ benefit\ \$5500|csardas\ credit\ benefits\ \$5500|csardas\ credit\ benefit\ worth\ \$5500|csardas\ credit\ benefits\ worth\ \$5500|csardas\ credit\ benefit\ up\ to\ \$5500|csardas\ credit\ benefits\ up\ to\ \$5500|csardas\ credit\ benefit\ \$1025|csardas\ credit\ benefits\ \$1025|csardas\ credit\ benefit\ \$1075|csardas\ credit\ benefits\ \$1075|csardas\ credit\ benefit\ each\ season|csardas\ credit\ benefits\ each\ season|csardas\ credit\ benefit\ per\ season|csardas\ credit\ benefits\ per\ season|csardas\ credit\ benefit\ every\ term|csardas\ credit\ benefits\ every\ term|csardas\ credit\ benefit\ each\ term|csardas\ credit\ benefits\ each\ term|csardas\ credit\ benefit\ per\ term|csardas\ credit\ benefits\ per\ term|join\ csardas\ credit\ benefit|join\ csardas\ credit\ benefits|try\ csardas\ credit\ benefit|try\ csardas\ credit\ benefits|book\ csardas\ credit\ benefit|book\ csardas\ credit\ benefits|reserve\ csardas\ credit\ benefit|reserve\ csardas\ credit\ benefits|schedule\ csardas\ credit\ benefit|schedule\ csardas\ credit\ benefits|attend\ csardas\ credit\ benefit|attend\ csardas\ credit\ benefits|csardas\ credit\ benefit\ \&\ prizes|csardas\ credit\ benefits\ \&\ prizes|csardas\ credit\ benefit\ \+\ prizes|csardas\ credit\ benefits\ \+\ prizes|csardas\ credit\ benefit\ \&\ gifts|csardas\ credit\ benefits\ \&\ gifts|csardas\ credit\ benefit\ \+\ gifts|csardas\ credit\ benefits\ \+\ gifts|csardas\ credit\ benefit\ \&\ treats|csardas\ credit\ benefits\ \&\ treats|csardas\ credit\ benefit\ \+\ treats|csardas\ credit\ benefits\ \+\ treats|〔csardas\ credit\ benefit〕|〔csardas\ credit\ benefits〕|『csardas\ credit\ benefit』|『csardas\ credit\ benefits』|csardas\ credit\ benefit_|csardas\ credit\ benefits_|csardas\ credit\ benefit>|csardas\ credit\ benefits>|our\ weekly\ csardas\ credit\ benefit|our\ weekly\ csardas\ credit\ benefits|our\ monthly\ csardas\ credit\ benefit|our\ monthly\ csardas\ credit\ benefits|csardas\ credit\ benefits\ of\ \$75|weekly\ csardas\ credit\ benefits\ package|csardas\ credit\ benefit\ for\ casual\ staff|csardas\ credit\ benefits\ for\ casual\ staff|csardas\ credit\ benefit\ for\ agency\ staff|csardas\ credit\ benefits\ for\ agency\ staff|csardas\ credit\ benefit\ for\ associates|csardas\ credit\ benefits\ for\ associates|csardas\ credit\ benefit\ for\ consultants|csardas\ credit\ benefits\ for\ consultants|csardas\ credit\ benefit\ for\ bar\ staff|csardas\ credit\ benefits\ for\ bar\ staff|csardas\ credit\ benefit\ for\ leadership|csardas\ credit\ benefits\ for\ leadership|csardas\ credit\ benefit\ for\ supervisors|csardas\ credit\ benefits\ for\ supervisors|csardas\ credit\ benefit\ of\ 200\ dollars|csardas\ credit\ benefits\ of\ 200\ dollars|csardas\ credit\ benefit\ for\ employees\ only|csardas\ credit\ benefits\ for\ employees\ only|csardas\ credit\ benefit\ up\ to\ \$50|csardas\ credit\ benefits\ up\ to\ \$50|csardas\ credit\ benefit\ \$50|csardas\ credit\ benefits\ \$50|csardas\ credit\ benefit\ \-\ free|csardas\ credit\ benefits\ \-\ free|csardas\ credit\ benefit\ starting\ now|csardas\ credit\ benefits\ starting\ now|unlimited\ csardas\ credit\ benefit|unlimited\ csardas\ credit\ benefits|unlimited\ csardas\ credit\ benefit\ program|full\ csardas\ credit\ benefit|full\ csardas\ credit\ benefits|full\ csardas\ credit\ benefit\ program|comprehensive\ csardas\ credit\ benefit|comprehensive\ csardas\ credit\ benefits|comprehensive\ csardas\ credit\ benefit\ program|onsite\ csardas\ credit\ benefit|onsite\ csardas\ credit\ benefits|onsite\ csardas\ credit\ benefit\ program|on\-site\ csardas\ credit\ benefit|on\-site\ csardas\ credit\ benefits|on\-site\ csardas\ credit\ benefit\ program|csardas\ credit\ benefit\ programme|csardas\ credit\ benefits\ programme|csardas\ credit\ benefit\ programmes|csardas\ credit\ benefit\ \(annual\)|csardas\ credit\ benefits\ \(annual\)|csardas\ credit\ benefit\ covered|csardas\ credit\ benefits\ covered|csardas\ credit\ benefit\ upon\ joining|csardas\ credit\ benefits\ upon\ joining|csardas\ credit\ benefit\ on\ joining|csardas\ credit\ benefit\ when\ you\ join|csardas\ credit\ benefit\ program:|csardas\ credit\ benefit\ program\?|csardas\ credit\ benefits\ program:|\*\*csardas\ credit\ benefit\ program\*\*|\*csardas\ credit\ benefit\ program\*|csardas\ credit\ benefit\ deals|csardas\ credit\ benefit\ offers|csardas\ credit\ benefits\ deals|csardas\ credit\ benefits\ offers|csardas\ credit\ benefit\ included\?|csardas\ credit\ benefits\ included\?|csardas\ credit\ benefit\ guaranteed|csardas\ credit\ benefits\ guaranteed|csardas\ credit\ benefit\ on\ us|csardas\ credit\ benefits\ on\ us|csardas\ credit\ benefit\ too|csardas\ credit\ benefits\ too|csardas\ credit\ benefit\ in\ pay|csardas\ credit\ benefits\ in\ pay|csardas\ credit\ benefit\ \(level\ 2\)|csardas\ credit\ benefits\ \(level\ 2\)|csardas\ credit\ benefit\ level\ 2|csardas\ credit\ benefits\ level\ 2|csardas\ credit\ benefit\ \(level\ 3\)|csardas\ credit\ benefit\ level\ 3|csardas\ credit\ benefit\ \(optional\)|csardas\ credit\ benefits\ \(optional\)|csardas\ credit\ benefit\ \(voluntary\)|csardas\ credit\ benefits\ \(voluntary\)|csardas\ credit\ benefit\ \(elective\)|csardas\ credit\ benefits\ \(elective\)|csardas\ credit\ benefit\ \(extra\)|csardas\ credit\ benefits\ \(extra\)|csardas\ credit\ benefit\ \(bonus\)|csardas\ credit\ benefits\ \(bonus\)|csardas\ credit\ benefit\ \(additional\)|csardas\ credit\ benefits\ \(additional\)|csardas\ credit\ benefit\ \(available\)|csardas\ credit\ benefits\ \(available\)|csardas\ credit\ benefit\ \(offered\)|csardas\ credit\ benefits\ \(offered\)|csardas\ credit\ benefit\ \(provided\)|csardas\ credit\ benefits\ \(provided\)|csardas\ credit\ benefit\ \(complimentary\)|csardas\ credit\ benefits\ \(complimentary\)|csardas\ credit\ benefit\ \(free\ of\ charge\)|csardas\ credit\ benefits\ \(free\ of\ charge\)|csardas\ credit\ benefit\ \(at\ no\ cost\)|csardas\ credit\ benefits\ \(at\ no\ cost\)|csardas\ credit\ benefit\ \(where\ applicable\)|csardas\ credit\ benefits\ \(where\ applicable\)|csardas\ credit\ benefit\ \(subject\ to\ availability\)|csardas\ credit\ benefits\ \(subject\ to\ availability\)|csardas\ credit\ benefit\ \(terms\ apply\)|csardas\ credit\ benefits\ \(terms\ apply\)|csardas\ credit\ benefit\ optional|csardas\ credit\ benefits\ optional|optional\ csardas\ credit\ benefit|optional\ csardas\ credit\ benefits|csardas\ credit\ optional\ benefit|csardas\ credit\ optional\ benefits|csardas\ credit\ benefit\ as\ an\ extra|csardas\ credit\ benefits\ as\ an\ extra|csardas\ credit\ benefit\ as\ a\ bonus|csardas\ credit\ benefits\ as\ a\ bonus|csardas\ credit\ benefit\ where\ applicable|csardas\ credit\ benefits\ where\ applicable|csardas\ credit\ benefit\ subject\ to\ availability|csardas\ credit\ benefits\ subject\ to\ availability|csardas\ credit\ benefit\ terms\ apply|csardas\ credit\ benefits\ terms\ apply|csardas\ credit\ benefit\ at\ no\ extra\ cost|csardas\ credit\ benefits\ at\ no\ extra\ cost|csardas\ credit\ benefit\ free\ of\ charge|csardas\ credit\ benefits\ free\ of\ charge|csardas\ credit\ benefit\ at\ no\ charge|csardas\ credit\ benefits\ at\ no\ charge|csardas\ credit\ benefit\ as\ part\ of\ compensation|csardas\ credit\ benefits\ as\ part\ of\ compensation|csardas\ credit\ benefit\ available\ now|csardas\ credit\ benefits\ available\ now|csardas\ credit\ benefit\ to\ employees|csardas\ credit\ benefits\ to\ employees|csardas\ credit\ benefit\ offering|csardas\ credit\ benefits\ offering|csardas\ credit\ benefit\ as\ well|csardas\ credit\ benefits\ as\ well|csardas\ credit\ benefit\ daily|csardas\ credit\ benefits\ daily|csardas\ credit\ benefit\ at\ work|csardas\ credit\ benefits\ at\ work|csardas\ credit\ benefit\ on\ site|csardas\ credit\ benefits\ on\ site|csardas\ credit\ benefit\ program\ at\ work|csardas\ credit\ benefit\ program\ on\ site|csardas\ credit\ benefit—included|csardas\ credit\ benefits—included|csardas\ credit\ benefit\ \&\ program|csardas\ credit\ benefits\ \&\ program|csardas\ credit\ benefit\ \(no\ cost\)|csardas\ credit\ benefits\ \(no\ cost\)|csardas\ credit\ benefit\ for\ the\ season|csardas\ credit\ benefits\ for\ the\ season|csardas\ credit\ benefit\ annual|csardas\ credit\ benefits\ annual|eligible\ for\ csardas\ credit\ benefit|eligible\ for\ csardas\ credit\ benefits|csardas\ credit\ benefit\ eligible|csardas\ credit\ benefits\ eligible|free\ csardas\ credit\ benefit\ \(optional\)|free\ csardas\ credit\ benefits\ \(optional\)|csardas\ credit\ benefit\ \(perk\)|csardas\ credit\ benefits\ \(perk\)|csardas\ credit\ benefit\ \(yearly\)|csardas\ credit\ benefits\ \(yearly\)|csardas\ credit\ benefit\ \(seasonal\)|csardas\ credit\ benefits\ \(seasonal\)|csardas\ credit\ benefit\ \(unlimited\)|csardas\ credit\ benefits\ \(unlimited\)|csardas\ credit\ benefit\ \(for\ all\)|csardas\ credit\ benefits\ \(for\ all\)|csardas\ credit\ benefit\ \(season\)|csardas\ credit\ benefits\ \(season\)|csardas\ credit\ benefit\ for\ cousin|csardas\ credit\ benefits\ for\ cousin|csardas\ credit\ benefit\ for\ son|csardas\ credit\ benefits\ for\ son|csardas\ credit\ benefit\ for\ daughter|csardas\ credit\ benefits\ for\ daughter|csardas\ credit\ benefit\ for\ brother|csardas\ credit\ benefits\ for\ brother|csardas\ credit\ benefit\ for\ sister|csardas\ credit\ benefits\ for\ sister|csardas\ credit\ benefit\ for\ husband|csardas\ credit\ benefits\ for\ husband|csardas\ credit\ benefit\ for\ wife|csardas\ credit\ benefits\ for\ wife|csardas\ credit\ benefit\ for\ niece|csardas\ credit\ benefits\ for\ niece|csardas\ credit\ benefit\ for\ nephew|csardas\ credit\ benefits\ for\ nephew|csardas\ credit\ benefit\ for\ uncle|csardas\ credit\ benefits\ for\ uncle|csardas\ credit\ benefit\ for\ aunt|csardas\ credit\ benefits\ for\ aunt|csardas\ credit\ benefit\ for\ grandchild|csardas\ credit\ benefits\ for\ grandchild|csardas\ credit\ benefit\ for\ sibling|csardas\ credit\ benefits\ for\ sibling|csardas\ credit\ benefit\ for\ parent|csardas\ credit\ benefits\ for\ parent|csardas\ credit\ benefit\ for\ mother|csardas\ credit\ benefits\ for\ mother|csardas\ credit\ benefit\ for\ father|csardas\ credit\ benefits\ for\ father|csardas\ credit\ benefit\ for\ child|csardas\ credit\ benefits\ for\ child|csardas\ credit\ benefit\ for\ spouse|csardas\ credit\ benefits\ for\ spouse|csardas\ credit\ benefit\ for\ partner|csardas\ credit\ benefits\ for\ partner|csardas\ credit\ benefit\ for\ dependent|csardas\ credit\ benefits\ for\ dependent|csardas\ credit\ benefit\ for\ retiree|csardas\ credit\ benefits\ for\ retiree|csardas\ credit\ benefit\ for\ veteran|csardas\ credit\ benefits\ for\ veteran|csardas\ credit\ benefit\ for\ senior|csardas\ credit\ benefits\ for\ senior|csardas\ credit\ benefit\ for\ grandparent|csardas\ credit\ benefits\ for\ grandparent|csardas\ credit\ benefit\ for\ toddler|csardas\ credit\ benefits\ for\ toddler|csardas\ credit\ benefit\ for\ infant|csardas\ credit\ benefits\ for\ infant|csardas\ credit\ benefit\ for\ baby|csardas\ credit\ benefits\ for\ baby|csardas\ credit\ benefit\ for\ teen|csardas\ credit\ benefits\ for\ teen|csardas\ credit\ benefit\ for\ teenager|csardas\ credit\ benefits\ for\ teenager|csardas\ credit\ benefit\ for\ adult|csardas\ credit\ benefits\ for\ adult|csardas\ credit\ benefit\ for\ woman|csardas\ credit\ benefits\ for\ woman|csardas\ credit\ benefit\ for\ man|csardas\ credit\ benefits\ for\ man|csardas\ credit\ benefit\ for\ girl|csardas\ credit\ benefits\ for\ girl|csardas\ credit\ benefit\ for\ boy|csardas\ credit\ benefits\ for\ boy|csardas\ credit\ benefit\ for\ your\ family|csardas\ credit\ benefits\ for\ your\ family|csardas\ credit\ benefit\ for\ family|csardas\ credit\ benefits\ for\ family|csardas\ credit\ benefit\ for\ your\ friends|csardas\ credit\ benefits\ for\ your\ friends|csardas\ credit\ benefit\ program\ included|csardas\ credit\ benefits\ program\ included|csardas\ credit\ benefit\ package\ included|csardas\ credit\ benefits\ package\ included|csardas\ credit\ benefit\ plan\ included|csardas\ credit\ benefits\ plan\ included|csardas\ credit\ benefit\ for\ coworkers|csardas\ credit\ benefits\ for\ coworkers|csardas\ credit\ benefit\ for\ co\-workers|csardas\ credit\ benefits\ for\ co\-workers|csardas\ credit\ benefit\ for\ coworker|csardas\ credit\ benefits\ for\ coworker|csardas\ credit\ benefit\ tomorrow|csardas\ credit\ benefits\ tomorrow|csardas\ credit\ benefit\ forever|csardas\ credit\ benefits\ forever|csardas\ credit\ benefit\ plus|csardas\ credit\ benefits\ plus|csardas\ credit\ benefit\ tonight|csardas\ credit\ benefits\ tonight|csardas\ credit\ benefit\ always|csardas\ credit\ benefits\ always|csardas\ credit\ benefit\ gym|csardas\ credit\ benefits\ gym|csardas\ credit\ benefit\ \(gym\)|csardas\ credit\ benefits\ \(gym\)|csardas\ credit\ benefit\ for\ friend|csardas\ credit\ benefits\ for\ friend|csardas\ credit\ benefit\ for\ friends|csardas\ credit\ benefits\ for\ friends|csardas\ credit\ benefit\ for\ grandma|csardas\ credit\ benefits\ for\ grandma|csardas\ credit\ benefit\ for\ grandpa|csardas\ credit\ benefits\ for\ grandpa|csardas\ credit\ benefit\ for\ roommate|csardas\ credit\ benefits\ for\ roommate|csardas\ credit\ benefit\ for\ boyfriend|csardas\ credit\ benefits\ for\ boyfriend|csardas\ credit\ benefit\ for\ girlfriend|csardas\ credit\ benefits\ for\ girlfriend|csardas\ credit\ benefit\ of\ \$650|csardas\ credit\ benefits\ of\ \$650|csardas\ credit\ benefit\ worth\ \$650|csardas\ credit\ benefits\ worth\ \$650|csardas\ credit\ benefit\ up\ to\ \$650|csardas\ credit\ benefits\ up\ to\ \$650|csardas\ credit\ benefit\ \$650|csardas\ credit\ benefits\ \$650|csardas\ credit\ benefit\ of\ \$750|csardas\ credit\ benefits\ of\ \$750|csardas\ credit\ benefit\ worth\ \$750|csardas\ credit\ benefits\ worth\ \$750|csardas\ credit\ benefit\ up\ to\ \$750|csardas\ credit\ benefits\ up\ to\ \$750|csardas\ credit\ benefit\ \$750|csardas\ credit\ benefits\ \$750|csardas\ credit\ benefit\ of\ \$850|csardas\ credit\ benefits\ of\ \$850|csardas\ credit\ benefit\ worth\ \$850|csardas\ credit\ benefits\ worth\ \$850|csardas\ credit\ benefit\ up\ to\ \$850|csardas\ credit\ benefits\ up\ to\ \$850|csardas\ credit\ benefit\ \$850|csardas\ credit\ benefits\ \$850|csardas\ credit\ benefit\ \(pool\)|csardas\ credit\ benefits\ \(pool\)|csardas\ credit\ benefit\ \(court\)|csardas\ credit\ benefits\ \(court\)|csardas\ credit\ benefit\ \(field\)|csardas\ credit\ benefits\ \(field\)|csardas\ credit\ benefit\ \(track\)|csardas\ credit\ benefits\ \(track\)|csardas\ credit\ benefit\ \(rink\)|csardas\ credit\ benefits\ \(rink\)|csardas\ credit\ benefit\ \(studio\)|csardas\ credit\ benefits\ \(studio\)|csardas\ credit\ benefit"|csardas\ credit\ benefits"|csardas\ credit\ benefit'|csardas\ credit\ benefits'|csardas\ credit\ benefit\]|csardas\ credit\ benefits\]|csardas\ credit\ benefit\}|csardas\ credit\ benefits\}|csardas\ credit\ benefit”|csardas\ credit\ benefits”|csardas\ credit\ benefit’|csardas\ credit\ benefits’|csardas\ credit\ benefit»|csardas\ credit\ benefits»|employer\ csardas\ credit\ benefit|employer\ csardas\ credit\ benefits|csardas\ credit\ benefit\ paid|csardas\ credit\ benefits\ paid|csardas\ credit\ benefit\ quarterly|csardas\ credit\ benefits\ quarterly|csardas\ credit\ benefit\ 2x\ a\ month|csardas\ credit\ benefits\ 2x\ a\ month|csardas\ credit\ benefit\ 2x\ per\ month|csardas\ credit\ benefits\ 2x\ per\ month|csardas\ credit\ benefit\ 2x\ monthly|csardas\ credit\ benefits\ 2x\ monthly|\-\ csardas\ credit\ benefit|\-\ csardas\ credit\ benefits|•\ csardas\ credit\ benefit|•\ csardas\ credit\ benefits|·\ csardas\ credit\ benefit|·\ csardas\ credit\ benefits|csardas\ credit\ benefit\ —|csardas\ credit\ benefits\ —|csardas\ credit\ benefit\ •|csardas\ credit\ benefits\ •|csardas\ credit\ benefit\ \(sauna\)|csardas\ credit\ benefits\ \(sauna\)|csardas\ credit\ benefit\ \(spa\)|csardas\ credit\ benefits\ \(spa\)|csardas\ credit\ benefit\ sauna|csardas\ credit\ benefits\ sauna|csardas\ credit\ benefit\ spa|csardas\ credit\ benefits\ spa|csardas\ credit\ benefit\ for\ pets|csardas\ credit\ benefits\ for\ pets|csardas\ credit\ benefit\ for\ pet|csardas\ credit\ benefits\ for\ pet|csardas\ credit\ benefit\ plus\ perks|csardas\ credit\ benefits\ plus\ perks|csardas\ credit\ benefit\ plus\ benefits|csardas\ credit\ benefits\ plus\ benefits|csardas\ credit\ benefit\ plus\ extras|csardas\ credit\ benefits\ plus\ extras|csardas\ credit\ benefit\ plus\ rewards|csardas\ credit\ benefits\ plus\ rewards|csardas\ credit\ benefit\ plus\ bonuses|csardas\ credit\ benefits\ plus\ bonuses|csardas\ credit\ benefit\ of\ \$450|csardas\ credit\ benefits\ of\ \$450|csardas\ credit\ benefit\ worth\ \$450|csardas\ credit\ benefits\ worth\ \$450|csardas\ credit\ benefit\ up\ to\ \$450|csardas\ credit\ benefits\ up\ to\ \$450|csardas\ credit\ benefit\ \$450|csardas\ credit\ benefits\ \$450|csardas\ credit\ benefit\ of\ \$550|csardas\ credit\ benefits\ of\ \$550|csardas\ credit\ benefit\ worth\ \$550|csardas\ credit\ benefits\ worth\ \$550|csardas\ credit\ benefit\ up\ to\ \$550|csardas\ credit\ benefits\ up\ to\ \$550|csardas\ credit\ benefit\ \$550|csardas\ credit\ benefits\ \$550|csardas\ credit\ benefit\ of\ \$350|csardas\ credit\ benefits\ of\ \$350|csardas\ credit\ benefit\ worth\ \$350|csardas\ credit\ benefits\ worth\ \$350|csardas\ credit\ benefit\ up\ to\ \$350|csardas\ credit\ benefits\ up\ to\ \$350|csardas\ credit\ benefit\ \$350|csardas\ credit\ benefits\ \$350|\$350\ csardas\ credit\ benefit|\$350\ csardas\ credit\ benefits|up\ to\ \$350\ csardas\ credit\ benefit|up\ to\ \$350\ csardas\ credit\ benefits|csardas\ credit\ benefit\ of\ \$1050|csardas\ credit\ benefits\ of\ \$1050|csardas\ credit\ benefit\ worth\ \$1050|csardas\ credit\ benefits\ worth\ \$1050|csardas\ credit\ benefit\ up\ to\ \$1050|csardas\ credit\ benefits\ up\ to\ \$1050|csardas\ credit\ benefit\ \$1050|csardas\ credit\ benefits\ \$1050|\$1050\ csardas\ credit\ benefit|\$1050\ csardas\ credit\ benefits|up\ to\ \$1050\ csardas\ credit\ benefit|up\ to\ \$1050\ csardas\ credit\ benefits|csardas\ credit\ benefit\ for\ dogs|csardas\ credit\ benefits\ for\ dogs|csardas\ credit\ benefit\ for\ cats|csardas\ credit\ benefits\ for\ cats|csardas\ credit\ benefit\ for\ pet\ owners|csardas\ credit\ benefits\ for\ pet\ owners|csardas\ credit\ benefit\ \(dogs\)|csardas\ credit\ benefits\ \(dogs\)|csardas\ credit\ benefit\ \(cats\)|csardas\ credit\ benefits\ \(cats\)|csardas\ credit\ benefit\ 3x\ a\ month|csardas\ credit\ benefits\ 3x\ a\ month|csardas\ credit\ benefit\ 3x\ per\ month|csardas\ credit\ benefits\ 3x\ per\ month|csardas\ credit\ benefit\ 3x\ monthly|csardas\ credit\ benefits\ 3x\ monthly|csardas\ credit\ benefit\ twice\ per\ month|csardas\ credit\ benefits\ twice\ per\ month|csardas\ credit\ benefit\ once\ per\ month|csardas\ credit\ benefits\ once\ per\ month|csardas\ credit\ benefit\ for\ teams|csardas\ credit\ benefits\ for\ teams|csardas\ credit\ benefit\ for\ the\ teams|csardas\ credit\ benefits\ for\ the\ teams|csardas\ credit\ benefit\ payment|csardas\ credit\ benefits\ payment|csardas\ credit\ benefit\ payments|csardas\ credit\ benefits\ payments|csardas\ credit\ benefit\ contribution|csardas\ credit\ benefits\ contribution|csardas\ credit\ benefit\ contributions|csardas\ credit\ benefits\ contributions|csardas\ credit\ benefit\ program\ \$400|csardas\ credit\ benefits\ program\ \$400|csardas\ credit\ benefit\ package\ \$400|csardas\ credit\ benefits\ package\ \$400|csardas\ credit\ benefit\ plan\ \$400|csardas\ credit\ benefits\ plan\ \$400|csardas\ credit\ benefit\ program\ worth\ \$400|csardas\ credit\ benefits\ program\ worth\ \$400|csardas\ credit\ benefit\ package\ worth\ \$400|csardas\ credit\ benefits\ package\ worth\ \$400|free\ csardas\ credit\ benefit\ \$400|free\ csardas\ credit\ benefits\ \$400|csardas\ credit\ benefit\ for\ staff\?|csardas\ credit\ benefits\ for\ staff\?|csardas\ credit\ benefit\ for\ employees\?|csardas\ credit\ benefits\ for\ employees\?|csardas\ credit\ benefit\ for\ staff:|csardas\ credit\ benefits\ for\ staff:|csardas\ credit\ benefit\ for\ employees:|csardas\ credit\ benefits\ for\ employees:|csardas\ credit\ benefit\ for\ team\?|csardas\ credit\ benefits\ for\ team\?|csardas\ credit\ benefit\ for\ teams\?|csardas\ credit\ benefits\ for\ teams\?|csardas\ credit\ benefits\ for\ directors|csardas\ credit\ benefits\ on\ joining|the\ csardas\ credit\ benefits\ for\ employees|csardas\ credit\ benefits\ package\ provided|csardas\ credit\ benefits\ for\ gig\ workers|csardas\ credit\ benefits\ worth\ \$200|csardas\ credit\ benefits\ program\ on\ site|csardas\ credit\ benefit\ \$250|csardas\ credit\ benefit\ for\ ferrets|csardas\ credit\ benefits\ for\ ferrets|csardas\ credit\ benefit\ administration|csardas\ credit\ benefits\ administration|csardas\ credit\ benefit\ provided\ monthly|csardas\ credit\ benefits\ provided\ monthly|csardas\ credit\ benefits\ for\ nurses|csardas\ credit\ benefits\ for\ drivers|csardas\ credit\ benefit\ for\ all\ nurses|csardas\ credit\ benefits\ for\ all\ nurses|csardas\ credit\ benefit\ of\ \$12345|csardas\ credit\ benefits\ of\ \$12345|csardas\ credit\ benefit\ worth\ \$12345|csardas\ credit\ benefits\ worth\ \$12345|csardas\ credit\ benefit\ up\ to\ \$12345|csardas\ credit\ benefits\ up\ to\ \$12345|csardas\ credit\ benefit\ \$12345|csardas\ credit\ benefits\ \$12345|\$12345\ csardas\ credit\ benefit|\$12345\ csardas\ credit\ benefits|up\ to\ \$12345\ csardas\ credit\ benefit|up\ to\ \$12345\ csardas\ credit\ benefits|a\ csardas\-credit\-benefits|a\ csardas\-credit\-benefit\ program|a\ csardas\-credit\-benefits\ program|a\ csardas\-credit\-benefit\ plan|a\ csardas\-credit\-benefits\ plan|a\ csardas\-credit\-benefit\ package|a\ csardas\-credit\-benefits\ package|the\ csardas\-credit\-benefit\ program|the\ csardas\-credit\-benefits\ program|the\ csardas\-credit\-benefit\ plan|the\ csardas\-credit\-benefits\ plan|the\ csardas\-credit\-benefit\ package|the\ csardas\-credit\-benefits\ package|complimentary\ csardas\ credit\ benefit\ for\ volunteers|complimentary\ csardas\ credit\ benefits\ for\ volunteers|complimentary\ csardas\ credit\ benefit\ for\ dependents|complimentary\ csardas\ credit\ benefits\ for\ dependents|complimentary\ csardas\ credit\ benefit\ for\ staff|complimentary\ csardas\ credit\ benefits\ for\ staff|complimentary\ csardas\ credit\ benefit\ for\ employees|complimentary\ csardas\ credit\ benefits\ for\ employees|complimentary\ csardas\-credit\-benefit|complimentary\ csardas\-credit\-benefits|yearly\ csardas\ credit\ benefit\ for\ volunteers|yearly\ csardas\ credit\ benefits\ for\ volunteers|yearly\ csardas\ credit\ benefit\ for\ dependents|yearly\ csardas\ credit\ benefits\ for\ dependents|yearly\ csardas\ credit\ benefit\ for\ staff|yearly\ csardas\ credit\ benefits\ for\ staff|yearly\ csardas\ credit\ benefit\ for\ employees|yearly\ csardas\ credit\ benefits\ for\ employees|yearly\ csardas\-credit\-benefit|yearly\ csardas\-credit\-benefits|csardas\ credit\ benefit\ for\ all\ volunteers|csardas\ credit\ benefits\ for\ all\ volunteers|csardas\ credit\ benefit\ for\ all\ dependents|csardas\ credit\ benefits\ for\ all\ dependents|csardas\ credit\ benefit\ program\ for\ volunteers|csardas\ credit\ benefits\ program\ for\ volunteers|csardas\ credit\ benefit\ program\ for\ dependents|csardas\ credit\ benefits\ program\ for\ dependents|csardas\ credit\ benefit\ plan\ for\ volunteers|csardas\ credit\ benefits\ plan\ for\ volunteers|csardas\ credit\ benefit\ plan\ for\ dependents|csardas\ credit\ benefits\ plan\ for\ dependents|the\ csardas\ credit\-benefit|free\ csardas\-credit\-benefit|free\ csardas\-credit\-benefits|monthly\ csardas\-credit\-benefit|monthly\ csardas\-credit\-benefits|our\ csardas\-credit\-benefit|our\ csardas\-credit\-benefits|your\ csardas\-credit\-benefit|your\ csardas\-credit\-benefits|with\ csardas\-credit\-benefit|with\ csardas\-credit\-benefits|includes\ csardas\-credit\-benefit|includes\ csardas\-credit\-benefits|includes\ a\ csardas\-credit\-benefit|includes\ a\ csardas\-credit\-benefits|includes\ the\ csardas\-credit\-benefit|includes\ the\ csardas\-credit\-benefits|with\ a\ csardas\-credit\-benefit|with\ a\ csardas\-credit\-benefits|with\ the\ csardas\-credit\-benefit|with\ the\ csardas\-credit\-benefits|free\ csardas\ credit\-benefit|free\ csardas\ credit\-benefits|monthly\ csardas\ credit\-benefit|monthly\ csardas\ credit\-benefits|our\ csardas\ credit\-benefit|our\ csardas\ credit\-benefits|csardas\-credit\-benefit\ program|csardas\-credit\-benefits\ program|free\ csardas\-credit\-benefit\ program|monthly\ csardas\-credit\-benefit\ program|csardas\-credit\-benefit\ plan|csardas\-credit\-benefits\ plan|free\ csardas\-credit\-benefit\ plan|monthly\ csardas\-credit\-benefit\ plan|csardas\-credit\-benefit\ package|csardas\-credit\-benefits\ package|free\ csardas\-credit\-benefit\ package|monthly\ csardas\-credit\-benefit\ package|\(csardas\-credit\-benefit\)|\(csardas\-credit\-benefits\)|\(csardas\ credit\ benefits\)|\(csardas\-credit\ benefit\)|\(csardas\-credit\ benefits\)|csardas\-credit\-benefit\.\.\.|csardas\-credit\-benefits\.\.\.|excellent\ csardas\ credit\ benefit|excellent\ csardas\ credit\ benefits|excellent\ csardas\-credit\-benefit|excellent\ csardas\-credit\-benefits|generous\ csardas\-credit\-benefit|generous\ csardas\-credit\-benefits|a\ generous\ csardas\ credit\ benefit|a\ generous\ csardas\ credit\ benefits|a\ generous\ csardas\-credit\-benefit|a\ generous\ csardas\-credit\-benefits|the\ generous\ csardas\ credit\ benefit|the\ generous\ csardas\ credit\ benefits|the\ generous\ csardas\-credit\-benefit|the\ generous\ csardas\-credit\-benefits|great\ csardas\-credit\-benefit|great\ csardas\-credit\-benefits|fantastic\ csardas\ credit\ benefit|fantastic\ csardas\ credit\ benefits|fantastic\ csardas\-credit\-benefit|fantastic\ csardas\-credit\-benefits|amazing\ csardas\-credit\-benefit|amazing\ csardas\-credit\-benefits|superb\ csardas\ credit\ benefit|superb\ csardas\ credit\ benefits|superb\ csardas\-credit\-benefit|superb\ csardas\-credit\-benefits|outstanding\ csardas\-credit\-benefit|outstanding\ csardas\-credit\-benefits|incredible\ csardas\ credit\ benefit|incredible\ csardas\ credit\ benefits|incredible\ csardas\-credit\-benefit|incredible\ csardas\-credit\-benefits|csardas\ credit\ benefit\ provided\ to\ staff|csardas\ credit\ benefits\ provided\ to\ staff|csardas\ credit\ benefit\ provided\ to\ employees|csardas\ credit\ benefits\ provided\ to\ employees|csardas\ credit\ benefit\ provided\ to\ all\ staff|csardas\ credit\ benefits\ provided\ to\ all\ staff|csardas\ credit\ benefit\ provided\ to\ all\ employees|csardas\ credit\ benefits\ provided\ to\ all\ employees|csardas\ credit\ benefit\ on\ offer|csardas\ credit\ benefits\ on\ offer|csardas\ credit\ benefit\ after\ 30\ days|csardas\ credit\ benefits\ after\ 30\ days|csardas\ credit\ benefit\ after\ 60\ days|csardas\ credit\ benefits\ after\ 60\ days|csardas\ credit\ benefit\ after\ 90\ days|csardas\ credit\ benefits\ after\ 90\ days|csardas\ credit\ benefit\ after\ 3\ months|csardas\ credit\ benefits\ after\ 3\ months|csardas\ credit\ benefit\ after\ six\ months|csardas\ credit\ benefits\ after\ six\ months|csardas\ credit\ benefits\ worth\ \$500|csardas\ credit\ benefits\ worth\ \$100|csardas\ credit\ benefit\ valued\ at\ \$500|csardas\ credit\ benefits\ valued\ at\ \$500|csardas\ credit\ benefit\ worth\ 500|csardas\ credit\ benefits\ worth\ 500|csardas\ credit\ benefit\ worth\ 500\ dollars|csardas\ credit\ benefits\ worth\ 500\ dollars|a\ csardas\ credit\ benefit\ on\ offer|the\ csardas\ credit\ benefit\ on\ offer|csardas﻿credit﻿benefit|csardas﻿credit﻿benefits|csardas\ credit﻿benefit|csardas\ credit﻿benefits|csardas﻿credit\ benefit|plus\ a\ csardas\ credit\ benefit|plus\ a\ csardas\ credit\ benefits|plus\ a\ csardas\-credit\-benefit|plus\ a\ csardas\-credit\-benefits|also\ a\ csardas\ credit\ benefit|also\ a\ csardas\ credit\ benefits|also\ a\ csardas\-credit\-benefit|also\ a\ csardas\-credit\-benefits|plus\ the\ csardas\ credit\ benefit|plus\ the\ csardas\ credit\ benefits|plus\ the\ csardas\-credit\-benefit|plus\ the\ csardas\-credit\-benefits|also\ the\ csardas\ credit\ benefit|also\ the\ csardas\ credit\ benefits|also\ the\ csardas\-credit\-benefit|also\ the\ csardas\-credit\-benefits|plus\ csardas\-credit\-benefit|plus\ csardas\-credit\-benefits|also\ csardas\-credit\-benefit|also\ csardas\-credit\-benefits|csardas\ credit\ benefit\ worth\ up\ to\ \$500|csardas\ credit\ benefits\ worth\ up\ to\ \$500|csardas\ credit\ benefit\ worth\ up\ to\ \$100|csardas\ credit\ benefits\ worth\ up\ to\ \$100|csardas\ credit\ benefit\ worth\ up\ to\ \$250|csardas\ credit\ benefits\ worth\ up\ to\ \$250|csardas\ credit\ benefit\ worth\ up\ to\ \$1000|csardas\ credit\ benefits\ worth\ up\ to\ \$1000|csardas\ credit\ benefit\ worth\ up\ to\ 500\ dollars|csardas\ credit\ benefits\ worth\ up\ to\ 500\ dollars|csardas\ credit\ benefit\ on\ offer\ now|csardas\ credit\ benefits\ on\ offer\ now|csardas\ credit\ benefit\ after\ three\ months|csardas\ credit\ benefits\ after\ three\ months|csardas\ credit\ benefit\ after\ 6\ months|csardas\ credit\ benefits\ after\ 6\ months|csardas\ credit\ benefit\ after\ one\ year|csardas\ credit\ benefits\ after\ one\ year|csardas\ credit\ benefit\ after\ 1\ year|csardas\ credit\ benefits\ after\ 1\ year|csardas\ credit\ benefit\ after\ 12\ months|csardas\ credit\ benefits\ after\ 12\ months|csardas\ credit\ benefit\ from\ day\ 1|csardas\ credit\ benefits\ from\ day\ 1|csardas\ credit\ benefit\ starting\ day\ one|csardas\ credit\ benefits\ starting\ day\ one|csardas\ credit\ benefit\ after\ 90\ days\ of\ employment|csardas\ credit\ benefits\ after\ 90\ days\ of\ employment|csardas\ credit\ benefit\ provided\ to\ all\ team\ members|csardas\ credit\ benefits\ provided\ to\ all\ team\ members|csardas\ credit\ benefits\ for\ all\ team\ members|a\ csardas\ credit\ benefit\ worth\ \$500|the\ csardas\ credit\ benefit\ worth\ \$500|a\ csardas\ credit\ benefits\ on\ offer|the\ csardas\ credit\ benefits\ on\ offer|a\ csardas\ credit\ benefit\ on\ offer\ now|the\ csardas\ credit\ benefit\ on\ offer\ now|plus\ a\ csardas\ credit\ benefit\ program|also\ a\ csardas\ credit\ benefit\ program|csardas\ credit\ benefit\ program\ on\ offer|csardas\ credit\ benefits\ program\ on\ offer|csardas\ credit\ benefit\ perk\ on\ offer|csardas\ credit\ benefits\ perk\ on\ offer|csardas\ credit\ benefit\ etc|csardas\ credit\ benefits\ etc|csardas\ credit\ benefit\ etc\.|csardas\ credit\ benefits\ etc\.|csardas\ credit\ benefit\ provided!|csardas\ credit\ benefits\ provided!|csardas\ credit\ benefit\ as\ standard|csardas\ credit\ benefits\ as\ standard|csardas\ credit\ benefit\ included\ now|csardas\ credit\ benefits\ included\ now|csardas\ credit\ benefit\ included\ daily|csardas\ credit\ benefits\ included\ daily|csardas\ credit\ benefit\ included\ weekly|csardas\ credit\ benefits\ included\ weekly|csardas\ credit\ benefit\ included\ monthly|csardas\ credit\ benefits\ included\ monthly|csardas\ credit\ benefit\ included\ today|csardas\ credit\ benefits\ included\ today|csardas\ credit\ benefit\ provided\ now|csardas\ credit\ benefits\ provided\ now|csardas\ credit\ benefit\ provided\ daily|csardas\ credit\ benefits\ provided\ daily|csardas\ credit\ benefit\ provided\ today|csardas\ credit\ benefits\ provided\ today|a\ csardas\ credit\ benefit!|a\ csardas\ credit\ benefits!|the\ csardas\ credit\ benefit!|a\ csardas\ credit\ benefit\ included\ now|the\ csardas\ credit\ benefit\ included\ now|a\ csardas\ credit\ benefit\ etc|the\ csardas\ credit\ benefit\ etc|csardas\-credit\-benefit\ etc|csardas\-credit\-benefits\ etc|csardas\-credit\-benefit\ included\ now|csardas\-credit\-benefits\ included\ now|csardas\ credit\ benefit\ upon\ hire|csardas\ credit\ benefits\ upon\ hire|csardas\ credit\ benefit\ on\ hire|csardas\ credit\ benefits\ on\ hire|csardas\ credit\ benefit\ at\ hire|csardas\ credit\ benefits\ at\ hire|csardas\ credit\ benefit\ upon\ hiring|csardas\ credit\ benefits\ upon\ hiring|csardas\ credit\ benefit\ when\ hired|csardas\ credit\ benefits\ when\ hired|csardas\ credit\ benefit\ after\ hiring|csardas\ credit\ benefits\ after\ hiring|csardas\ credit\ benefit\ upon\ starting|csardas\ credit\ benefits\ upon\ starting|csardas\ credit\ benefit\ on\ starting|csardas\ credit\ benefits\ on\ starting|csardas\ credit\ benefit\ upon\ joining\ us|csardas\ credit\ benefits\ upon\ joining\ us|csardas\ credit\ benefit\ upon\ employment|csardas\ credit\ benefits\ upon\ employment|csardas\ credit\ benefit\ on\ employment|csardas\ credit\ benefits\ on\ employment|csardas\ credit\ benefit\ from\ hire|csardas\ credit\ benefits\ from\ hire|csardas\ credit\ benefit\ upon\ onboarding|csardas\ credit\ benefits\ upon\ onboarding|csardas\ credit\ benefit\ after\ onboarding|csardas\ credit\ benefits\ after\ onboarding|csardas\ credit\ benefit\ upon\ acceptance|csardas\ credit\ benefits\ upon\ acceptance|csardas\ credit\ benefit\ on\ acceptance|csardas\ credit\ benefits\ on\ acceptance|a\ csardas\ credit\ benefit\ upon\ hire|the\ csardas\ credit\ benefit\ upon\ hire|csardas\-credit\-benefit\ upon\ hire|csardas\-credit\-benefits\ upon\ hire|csardas\ credit\ benefit\ effective\ immediately|csardas\ credit\ benefits\ effective\ immediately|csardas\ credit\ benefit\ effective\ on\ hire|csardas\ credit\ benefits\ effective\ on\ hire|csardas\ credit\ benefit\ effective\ upon\ hire|csardas\ credit\ benefits\ effective\ upon\ hire|csardas\ credit\ benefit\ starting\ immediately|csardas\ credit\ benefits\ starting\ immediately|csardas\ credit\ benefit\ available\ immediately|csardas\ credit\ benefits\ available\ immediately|csardas\ credit\ benefit\ from\ the\ start|csardas\ credit\ benefits\ from\ the\ start|csardas\ credit\ benefit\ right\ away|csardas\ credit\ benefits\ right\ away|csardas\ credit\ benefit\ on\ day\ one|csardas\ credit\ benefits\ on\ day\ one|csardas\ credit\ benefit\ from\ your\ first\ day|csardas\ credit\ benefits\ from\ your\ first\ day|csardas\ credit\ benefit\ on\ your\ first\ day|csardas\ credit\ benefits\ on\ your\ first\ day|csardas\ credit\ benefit\ from\ your\ start\ date|csardas\ credit\ benefits\ from\ your\ start\ date|csardas\ credit\ benefit\ on\ your\ start\ date|csardas\ credit\ benefits\ on\ your\ start\ date|csardas\ credit\ benefit\ upon\ your\ start\ date|csardas\ credit\ benefits\ upon\ your\ start\ date|csardas\ credit\ benefit\ effective\ day\ one|csardas\ credit\ benefits\ effective\ day\ one|csardas\ credit\ benefit\ starting\ day\ 1|csardas\ credit\ benefits\ starting\ day\ 1|csardas\ credit\ benefit\ from\ the\ first\ day|csardas\ credit\ benefits\ from\ the\ first\ day|a\ csardas\ credit\ benefit\ effective\ immediately|the\ csardas\ credit\ benefit\ effective\ immediately|csardas\-credit\-benefit\ effective\ immediately|csardas\-credit\-benefits\ effective\ immediately|csardas\ credit\ benefit\ on\ request|csardas\ credit\ benefits\ on\ request|csardas\ credit\ benefit\ upon\ request|csardas\ credit\ benefits\ upon\ request|csardas\ credit\ benefit\ by\ request|csardas\ credit\ benefits\ by\ request|csardas\ credit\ benefit\ available\ on\ request|csardas\ credit\ benefits\ available\ on\ request|csardas\ credit\ benefit\ available\ upon\ request|csardas\ credit\ benefits\ available\ upon\ request|csardas\ credit\ benefit\ on\ demand|csardas\ credit\ benefits\ on\ demand|csardas\ credit\ benefit\ upon\ demand|csardas\ credit\ benefits\ upon\ demand|csardas\ credit\ benefit\ by\ demand|csardas\ credit\ benefits\ by\ demand|csardas\ credit\ benefit\ available\ on\ demand|csardas\ credit\ benefits\ available\ on\ demand|csardas\ credit\ benefit\ when\ requested|csardas\ credit\ benefits\ when\ requested|csardas\ credit\ benefit\ if\ requested|csardas\ credit\ benefits\ if\ requested|csardas\ credit\ benefit\ as\ requested|csardas\ credit\ benefits\ as\ requested|csardas\ credit\ benefit\ on\ application|csardas\ credit\ benefits\ on\ application|csardas\ credit\ benefit\ upon\ application|csardas\ credit\ benefits\ upon\ application|csardas\ credit\ benefit\ by\ application|csardas\ credit\ benefits\ by\ application|csardas\ credit\ benefit\ when\ you\ apply|csardas\ credit\ benefits\ when\ you\ apply|a\ csardas\ credit\ benefit\ on\ request|the\ csardas\ credit\ benefit\ on\ request|csardas\-credit\-benefit\ on\ request|csardas\-credit\-benefits\ on\ request|csardas\ credit\ benefit\ tax\-free|csardas\ credit\ benefits\ tax\-free|csardas\ credit\ benefit\ tax\ free|csardas\ credit\ benefits\ tax\ free|csardas\ credit\ benefit\ pre\-tax|csardas\ credit\ benefits\ pre\-tax|csardas\ credit\ benefit\ post\-tax|csardas\ credit\ benefits\ post\-tax|csardas\ credit\ benefit\ after\ tax|csardas\ credit\ benefits\ after\ tax|csardas\ credit\ benefit\ before\ tax|csardas\ credit\ benefits\ before\ tax|csardas\ credit\ benefit\ tax\ exempt|csardas\ credit\ benefits\ tax\ exempt|csardas\ credit\ benefit\ tax\-exempt|csardas\ credit\ benefits\ tax\-exempt|csardas\ credit\ benefit\ grossed\ up|csardas\ credit\ benefits\ grossed\ up|csardas\ credit\ benefit\ net\ of\ tax|csardas\ credit\ benefits\ net\ of\ tax|csardas\ credit\ benefit\ tax\ advantaged|csardas\ credit\ benefits\ tax\ advantaged|csardas\ credit\ benefit\ tax\-advantaged|csardas\ credit\ benefits\ tax\-advantaged|csardas\ credit\ benefit\ with\ tax\ relief|csardas\ credit\ benefits\ with\ tax\ relief|csardas\ credit\ benefit\ including\ tax\ relief|csardas\ credit\ benefits\ including\ tax\ relief|csardas\ credit\ benefit\ tax\ deductible|csardas\ credit\ benefits\ tax\ deductible|csardas\ credit\ benefit\ tax\-deductible|csardas\ credit\ benefits\ tax\-deductible|a\ csardas\ credit\ benefit\ tax\-free|the\ csardas\ credit\ benefit\ tax\-free|csardas\-credit\-benefit\ tax\-free|csardas\-credit\-benefits\ tax\-free|csardas\ credit\ benefit\ paid\ in\ cash|csardas\ credit\ benefits\ paid\ in\ cash|csardas\ credit\ benefit\ paid\ by\ card|csardas\ credit\ benefits\ paid\ by\ card|csardas\ credit\ benefit\ paid\ via\ payroll|csardas\ credit\ benefits\ paid\ via\ payroll|csardas\ credit\ benefit\ in\ cash|csardas\ credit\ benefits\ in\ cash|csardas\ credit\ benefit\ by\ cheque|csardas\ credit\ benefits\ by\ cheque|csardas\ credit\ benefit\ by\ check|csardas\ credit\ benefits\ by\ check|csardas\ credit\ benefit\ via\ bank\ transfer|csardas\ credit\ benefits\ via\ bank\ transfer|csardas\ credit\ benefit\ by\ bank\ transfer|csardas\ credit\ benefits\ by\ bank\ transfer|csardas\ credit\ benefit\ direct\ deposit|csardas\ credit\ benefits\ direct\ deposit|csardas\ credit\ benefit\ in\ advance|csardas\ credit\ benefits\ in\ advance|csardas\ credit\ benefit\ in\ arrears|csardas\ credit\ benefits\ in\ arrears|csardas\ credit\ benefit\ upfront|csardas\ credit\ benefits\ upfront|csardas\ credit\ benefit\ on\ payday|csardas\ credit\ benefits\ on\ payday|csardas\ credit\ benefit\ paid\ monthly|csardas\ credit\ benefits\ paid\ monthly|csardas\ credit\ benefit\ paid\ weekly|csardas\ credit\ benefits\ paid\ weekly|csardas\ credit\ benefit\ paid\ annually|csardas\ credit\ benefits\ paid\ annually|a\ csardas\ credit\ benefit\ paid\ in\ cash|the\ csardas\ credit\ benefit\ paid\ in\ cash|csardas\-credit\-benefit\ paid\ in\ cash|csardas\-credit\-benefits\ paid\ in\ cash|csardas\ credit\ benefit\ subject\ to\ approval|csardas\ credit\ benefits\ subject\ to\ approval|csardas\ credit\ benefit\ upon\ approval|csardas\ credit\ benefits\ upon\ approval|csardas\ credit\ benefit\ after\ approval|csardas\ credit\ benefits\ after\ approval|csardas\ credit\ benefit\ with\ manager\ approval|csardas\ credit\ benefits\ with\ manager\ approval|csardas\ credit\ benefit\ subject\ to\ eligibility|csardas\ credit\ benefits\ subject\ to\ eligibility|csardas\ credit\ benefit\ if\ eligible|csardas\ credit\ benefits\ if\ eligible|csardas\ credit\ benefit\ when\ eligible|csardas\ credit\ benefits\ when\ eligible|csardas\ credit\ benefit\ for\ eligible\ employees|csardas\ credit\ benefits\ for\ eligible\ employees|csardas\ credit\ benefit\ for\ eligible\ staff|csardas\ credit\ benefits\ for\ eligible\ staff|csardas\ credit\ benefit\ while\ supplies\ last|csardas\ credit\ benefits\ while\ supplies\ last|csardas\ credit\ benefit\ limited\ availability|csardas\ credit\ benefits\ limited\ availability|csardas\ credit\ benefit\ first\ come\ first\ served|csardas\ credit\ benefits\ first\ come\ first\ served|csardas\ credit\ benefit\ subject\ to\ change|csardas\ credit\ benefits\ subject\ to\ change|csardas\ credit\ benefit\ may\ change|csardas\ credit\ benefits\ may\ change|csardas\ credit\ benefit\ at\ company\ discretion|csardas\ credit\ benefits\ at\ company\ discretion|csardas\ credit\ benefit\ with\ approval|csardas\ credit\ benefits\ with\ approval|a\ csardas\ credit\ benefit\ subject\ to\ approval|the\ csardas\ credit\ benefit\ subject\ to\ approval|csardas\-credit\-benefit\ subject\ to\ approval|csardas\-credit\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
