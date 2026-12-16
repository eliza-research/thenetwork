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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:broomball\ ticket\ benefit|broomball\ ticket\ benefit\ program|broomball\ ticket\ provided\ benefit|broomball\ ticket\ allowance\ benefit|broomball\ ticket\ stipend\ benefit|broomball\ ticket\ coverage\ benefit|broomball\ ticket\ perk\ benefit\ program|broomball\ ticket\ access\ benefit\ program|broomball\ ticket\ benefit\ provided|employee\ broomball\ ticket\ benefit|broomball\ ticket\ benefits|broomball\ ticket\ benefit\ included|broomball\ ticket\ benefit\ package|includes\ broomball\ ticket\ benefit|free\ broomball\ ticket\ benefit|broomball\ ticket\ benefit\-program|broomball\-ticket\ benefit\-program|broomball\ ticket\ benefit\ plan|broomball\ ticket\ benefit\ offered|broomball\ ticket\ benefits\ program|broomball\ ticket\-benefit|broomball\-ticket\ benefit|broomball\-ticket\-benefit|broomball\ ticket\-benefit\ program|broomball\ ticket\ benefits\ package|employee\ broomball\ ticket\ benefits|broomball\ ticket\ benefits\ included|broomball\-ticket\ benefits|broomball\ ticket\ benefits\ plan|broomball\ ticket\ benefits\ offered|includes\ broomball\ ticket\ benefits|free\ broomball\ ticket\ benefits|a\ broomball\ ticket\ benefit|the\ broomball\ ticket\ benefit|\(broomball\ ticket\ benefit\)|broomball\ ticket\ benefit\?|broomball\ ticket\ benefit:|broomball–ticket\ benefit|a\ broomball\ ticket\ benefits|the\ broomball\ ticket\ benefits|free\ broomball\ ticket\ benefits\ program|free\ broomball\ ticket\ benefit\ program|broomball\ ticket\ benefit\ available|broomball\ ticket\ benefits\ available|our\ broomball\ ticket\ benefit|with\ broomball\ ticket\ benefit|broomball\ ticket–benefit|broomball\ ticket\ benefit\ for\ employees|broomball\ ticket\ benefits\ for\ employees|broomball\ ticket\ benefit\ for\ staff|broomball\ ticket\ benefits\ for\ staff|broomball\ ticket\ benefit\ for\ all\ staff|broomball\ ticket\ benefits\ for\ all\ staff|broomball—ticket\ benefit|broomball\ ticket—benefit|broomball—ticket\ benefits|broomball\ ticket—benefits|broomball–ticket\ benefits|broomball\ ticket–benefits|broomball\ ticket\-benefits|broomball\-ticket\-benefits|broomball\ ticket\-benefits\ program|broomball\-ticket\ benefits\ program|broomball\ ticket\ benefit\ for\ all\ employees|broomball\ ticket\ benefits\ for\ all\ employees|broomball\-ticket\ benefit\ program|broomball\-ticket\ benefit\ plan|broomball\-ticket\ benefits\ plan|broomball\ ticket\ benefit\ programs|broomball\ ticket\ benefits\ programs|broomball\ ticket\ benefits\-program|broomball–ticket\ benefit\ program|broomball—ticket\ benefit\ program|a\ broomball\ ticket\ benefit\ program|the\ broomball\ ticket\ benefit\ program|a\ broomball\ ticket\ benefits\ program|broomball–ticket–benefit|broomball–ticket–benefits|broomball—ticket—benefit|broomball\ ticket\ benefit\ for\ team|broomball\ ticket\ benefits\ for\ team|broomball\ ticket\ benefit\ for\ the\ team|broomball\ ticket\ benefits\ for\ the\ team|including\ broomball\ ticket\ benefit|including\ broomball\ ticket\ benefits|includes\ a\ broomball\ ticket\ benefit|includes\ the\ broomball\ ticket\ benefit|including\ a\ broomball\ ticket\ benefit|including\ the\ broomball\ ticket\ benefit|your\ broomball\ ticket\ benefit|broomball\ ticket\ benefit\ packages|broomball\ ticket\ benefit\ plans|broomball\ ticket\ benefits\ packages|broomball\ ticket\ benefits\ plans|broomball\ ticket\ benefit\ for\ everyone|broomball\ ticket\ benefits\ for\ everyone|broomball\ ticket\ benefit\ for\ members|broomball\ ticket\ benefit\ for\ workers|broomball—ticket—benefits|broomball\ ticket\ benefit\ for\ colleagues|broomball\ ticket\ benefits\ for\ colleagues|broomball\ ticket\ benefit\ for\ teammates|broomball\ ticket\ benefits\ for\ teammates|broomball\ ticket\ benefits\ for\ workers|broomball\ ticket\ benefit\ for\ all\ workers|broomball\ ticket\ benefit\ for\ personnel|broomball\ ticket\ benefits\ for\ personnel|broomball\ ticket\ benefit\ for\ all\ members|broomball\ ticket\ benefit\ program\ for\ employees|broomball\ ticket\ benefits\ program\ for\ employees|broomball\ ticket\ benefit\ plan\ for\ staff|broomball\ ticket\ benefits\ plan\ for\ staff|broomball\ ticket\ benefit\ program\ for\ staff|broomball\ ticket\ benefit\ plan\ for\ employees|broomball\ ticket\ benefits\ program\ for\ staff|broomball\ ticket\ benefits\ plan\ for\ employees|broomball\ ticket\ benefit\ for\ our\ staff|broomball\ ticket\ benefits\ for\ our\ staff|broomball\ ticket\ benefit\ for\ our\ team|broomball\ ticket\ benefits\ for\ our\ team|broomball\ ticket\ benefit\ for\ our\ employees|employee\ broomball\ ticket\ benefit\ program|employee\ broomball\ ticket\ benefits\ program|employee\ broomball\ ticket\ benefit\ plan|employees\ broomball\ ticket\ benefit\ program|staff\ broomball\ ticket\ benefit\ program|monthly\ broomball\ ticket\ benefit|monthly\ broomball\ ticket\ benefits|monthly\ broomball\ ticket\ benefit\ program|monthly\ broomball\ ticket\ benefits\ program|monthly\ broomball\ ticket\ benefit\ plan|monthly\ broomball\ ticket\ benefits\ plan|free\ broomball\ ticket\ benefit\ plan|free\ broomball\ ticket\ benefits\ plan|broomball\ ticket\ benefit\ plan\ provided|broomball\ ticket\ benefits\ plan\ provided|broomball\ ticket\ benefit\ program\ provided|broomball\ ticket\ benefit\ package\ provided|our\ broomball\ ticket\ benefits|broomball\-ticket\ benefit\ for\ staff|broomball\-ticket\ benefits\ for\ staff|broomball\-ticket\ benefit\ for\ employees|broomball\-ticket\ benefit\ for\ team|broomball\-ticket\ benefit\ for\ all\ employees|broomball\-ticket\ benefit\ for\ all\ staff|broomball\ ticket\ benefit\ for\ contractors|broomball\ ticket\ benefits\ for\ contractors|broomball\ ticket\ benefit\ scheme|broomball\ ticket\ benefits\ scheme|a\ broomball\-ticket\-benefit|a\ broomball\-ticket\ benefit|a\ broomball\ ticket\-benefit|the\ broomball\-ticket\-benefit|the\ broomball\-ticket\ benefits|the\ broomball\ ticket\-benefits|the\ broomball\-ticket\-benefits|broomball\-ticket\ benefits\ programs|broomball\-ticket\-benefits\ programs|broomball\ ticket\-benefits\ programs|annual\ broomball\ ticket\ benefit|annual\ broomball\ ticket\ benefits|annual\ broomball\ ticket\ benefit\ program|annual\ broomball\ ticket\ benefit\ plan|broomball\ ticket\ benefit\ for\ interns|broomball\ ticket\ benefits\ for\ interns|broomball\ ticket\ benefit\ program\ for\ interns|generous\ broomball\ ticket\ benefit|generous\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ for\ you|broomball\ ticket\ benefits\ for\ you|with\ a\ broomball\ ticket\ benefit|with\ a\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ program\ for\ team|broomball\ ticket\ benefits\ program\ for\ team|broomball\ ticket\ benefit\ plan\ for\ team|broomball\ ticket\ benefits\ plan\ for\ team|broomball\ ticket\ benefit\ program\ for\ the\ team|broomball\ ticket\ benefit\ plan\ for\ the\ team|broomball\ ticket\ benefit\ program\ for\ our\ team|broomball\ ticket\ benefit\ plan\ for\ our\ team|broomball\ ticket\ benefit\ package\ for\ team|broomball\ ticket\ benefits\ package\ for\ team|broomball\ ticket\ benefit\ programs\ for\ team|broomball\ ticket\ benefit\ plans\ for\ team|broomball\ ticket\ benefit\ for\ new\ hires|broomball\ ticket\ benefits\ for\ new\ hires|broomball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ broomball\ ticket\ benefit|quarterly\ broomball\ ticket\ benefits|quarterly\ broomball\ ticket\ benefit\ program|quarterly\ broomball\ ticket\ benefit\ plan|broomball\ tickets\ benefit|broomball\ tickets\ benefits|broomball\ ticket\ benefit\ monthly|broomball\ ticket\ benefits\ monthly|wellness\ broomball\ ticket\ benefit|broomball\ ticket\ benefit\.\.\.|broomball\ ticket\ benefit\ program\ for\ all\ employees|broomball\ ticket\ benefit\ plan\ for\ all\ staff|broomball\ ticket\ benefit\ package\ for\ employees|broomball\ ticket\ benefit\ program\ for\ contractors|broomball\ ticket\ benefit\ scheme\ for\ employees|broomball\ ticket\ benefit\ for\ all\ team\ members|broomball\ ticket\ benefit\ available\ for\ employees|broomball\ ticket\ benefit\ included\ for\ staff|broomball\ ticket\ benefit\ stipend|broomball\ ticket\ benefit\ of\ \$100|broomball\ ticket\ benefits\ program\ for\ all\ employees|broomball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ broomball\ ticket\ benefit|free\ monthly\ broomball\ ticket\ benefits|monthly\ free\ broomball\ ticket\ benefit|free\ weekly\ broomball\ ticket\ benefit|free\ annual\ broomball\ ticket\ benefit|free\ quarterly\ broomball\ ticket\ benefit|weekly\ broomball\ ticket\ benefit|weekly\ broomball\ ticket\ benefits|daily\ broomball\ ticket\ benefit|daily\ broomball\ ticket\ benefits|generous\ broomball\ ticket\ benefit\ program|generous\ broomball\ ticket\ benefits\ program|generous\ broomball\ ticket\ benefit\ plan|generous\ broomball\ ticket\ benefit\ package|monthly\ broomball\ ticket\ benefit\ package|monthly\ broomball\ ticket\ benefits\ package|annual\ broomball\ ticket\ benefit\ package|quarterly\ broomball\ ticket\ benefit\ package|weekly\ broomball\ ticket\ benefit\ package|monthly\ broomball\ ticket\ stipend\ benefit|broomball\ ticket\ benefit\ entitlement|broomball\ ticket\ benefits\ entitlement|broomball\ ticket\ benefit\ offer|broomball\ ticket\ benefits\ offer|broomball\ ticket\ benefit\ perk|broomball\ ticket\ benefits\ perk|broomball\ ticket\ benefit\ available\ for\ staff|broomball\ ticket\ benefit\ \(included\)|broomball\ ticket\ benefits\ \(included\)|free\ broomball\ ticket\ benefit\ for\ staff|free\ broomball\ ticket\ benefits\ for\ staff|free\ broomball\ ticket\ benefit\ for\ employees|free\ broomball\ ticket\ benefits\ for\ employees|free\ broomball\ ticket\ benefit\ for\ team|free\ broomball\ ticket\ benefit\ for\ all\ staff|free\ broomball\ ticket\ benefit\ for\ our\ staff|free\ broomball\ ticket\ benefit\ for\ our\ team|our\ broomball\ ticket\ benefit\ program|our\ broomball\ ticket\ benefits\ program|our\ broomball\ ticket\ benefit\ plan|our\ broomball\ ticket\ benefits\ plan|our\ broomball\ ticket\ benefit\ package|our\ broomball\ ticket\ benefits\ package|your\ broomball\ ticket\ benefit\ program|your\ broomball\ ticket\ benefit\ plan|broomball\ ticket\ benefit\ for\ remote\ staff|broomball\ ticket\ benefits\ for\ remote\ staff|broomball\ ticket\ benefit\ for\ remote\ employees|broomball\ ticket\ benefits\ for\ remote\ employees|broomball\ ticket\ benefit\ for\ remote\ team|broomball\ ticket\ benefit\ for\ remote\ workers|broomball\ ticket\ benefit\ for\ remote\ team\ members|remote\ broomball\ ticket\ benefit|remote\ broomball\ ticket\ benefits|remote\ broomball\ ticket\ benefit\ program|broomball\ ticket\ benefit\ for\ hybrid\ staff|broomball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ broomball\ ticket\ benefit|broomball\ ticket\ benefit\ for\ on\-site\ staff|staff\ broomball\ ticket\ benefit|staff\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ schemes|broomball\ ticket\ benefits\ schemes|broomball\ ticket\ benefit\ of\ \$50|broomball\ ticket\ benefits\ of\ \$50|broomball\ ticket\ benefit\ of\ \$25|broomball\ ticket\ benefit\ of\ \$200|monthly\ free\ broomball\ ticket\ benefits|free\ monthly\ broomball\ ticket\ benefit\ program|with\ broomball\ ticket\ benefits|with\ the\ broomball\ ticket\ benefit|with\ the\ broomball\ ticket\ benefits|our\ broomball\ ticket\ benefit\ for\ staff|our\ broomball\ ticket\ benefits\ for\ staff|our\ broomball\ ticket\ benefit\ for\ employees|our\ broomball\ ticket\ benefit\ for\ team|your\ broomball\ ticket\ benefit\ for\ staff|broomball\ ticket\ benefits\ provided|broomball\ ticket\ benefit\ provided\ for\ staff|weekly\ broomball\ ticket\ benefit\ program|weekly\ broomball\ ticket\ benefits\ program|weekly\ broomball\ ticket\ benefit\ plan|daily\ broomball\ ticket\ benefit\ program|broomball\ ticket\ benefit\ for\ part\-timers|broomball\ ticket\ benefits\ for\ part\-timers|broomball\ ticket\ benefit\ for\ part\-time\ staff|broomball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ broomball\ ticket\ benefit|complimentary\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ for\ vendors|broomball\ ticket\ benefits\ for\ vendors|broomball\ ticket\ benefit\ onsite|broomball\ ticket\ benefits\ onsite|broomball\ ticket\ benefit\ on\-site|broomball\ ticket\ benefit\ for\ seasonal\ staff|broomball\ ticket\ benefits\ for\ seasonal\ staff|broomball\ ticket\ benefit\ for\ temporary\ staff|broomball\ ticket\ benefits\ for\ temporary\ staff|broomball\ ticket\ benefit\ for\ contract\ staff|broomball\ ticket\ benefits\ for\ contract\ staff|broomball\ ticket\ benefits\ for\ on\-site\ staff|broomball\ ticket\ benefits\ for\ on\-site\ employees|broomball\ ticket\ benefits\ for\ hybrid\ staff|broomball\ ticket\ benefits\ for\ hybrid\ employees|broomball\ ticket\ benefit\ for\ hybrid\ team|broomball\ ticket\ benefits\ for\ hybrid\ team|broomball\ ticket\ benefits\ for\ remote\ workers|broomball\ ticket\ benefit\ for\ on\-site\ team|broomball\ ticket\ benefits\ for\ on\-site\ team|broomball\ ticket\ benefit\ for\ on\-site\ workers|broomball\ ticket\ benefits\ for\ on\-site\ workers|broomball\ ticket\ benefit\ included\ for\ everyone|broomball\ ticket\ benefits\ included\ for\ everyone|broomball\ ticket\ benefit\ \(free\)|broomball\ ticket\ benefits\ \(free\)|broomball\ ticket\ benefit\ for\ seasonal\ employees|broomball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ broomball\ ticket\ benefit|temporary\ broomball\ ticket\ benefit|broomball\ ticket\ benefit\ for\ seasonal\ workers|broomball\ ticket\ benefits\ for\ seasonal\ workers|broomball\ ticket\ benefit\ for\ contract\ workers|broomball\ ticket\ benefits\ for\ contract\ workers|broomball\ ticket\ benefit\ for\ hybrid\ workers|broomball\ ticket\ benefits\ for\ hybrid\ workers|broomball\ ticket\ benefits\ for\ all\ workers|broomball\ ticket\ benefit\ options|broomball\ ticket\ benefits\ options|broomball\ ticket\ benefit\ option|broomball\ ticket\ benefit\ for\ volunteers|broomball\ ticket\ benefits\ for\ volunteers|broomball\ ticket\ benefits\?|broomball\ ticket\ benefits:|broomball\ ticket\ benefits\.|broomball\ ticket\ benefits!|broomball\ ticket\ benefits\)|broomball\ ticket\ benefit\ included\ for\ all|employees\ broomball\ ticket\ benefit|employees\ broomball\ ticket\ benefits|a\ broomball\ ticket\ benefit\ for\ employees|a\ broomball\ ticket\ benefit\ for\ staff|the\ broomball\ ticket\ benefit\ for\ employees|the\ broomball\ ticket\ benefit\ for\ staff|broomball\ ticket\ benefit\ for\ the\ whole\ team|broomball\ ticket\ benefits\ for\ the\ whole\ team|broomball\ ticket\ benefit\ for\ everybody|broomball\ ticket\ benefits\ for\ everybody|paid\ broomball\ ticket\ benefit|paid\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ reimbursement|broomball\ ticket\ benefits\ reimbursement|broomball\ ticket\ benefit\ for\ new\ staff|broomball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ broomball\ ticket\ benefit|includes\ generous\ broomball\ ticket\ benefit|broomball\ ticket\ benefit\ for\ new\ employees|broomball\ ticket\ benefits\ for\ new\ employees|broomball\ ticket\ benefit\ for\ all|broomball\ ticket\ benefits\ for\ all|broomball\ ticket\ benefit\ for\ the\ staff|broomball\ ticket\ benefits\ for\ the\ staff|broomball\ ticket\ benefit\ for\ the\ employees|broomball\ ticket\ benefits\ for\ the\ employees|broomball\ ticket\ benefit\ for\ people|broomball\ ticket\ benefits\ for\ people|broomball\ ticket\ benefit\ for\ the\ office|broomball\ ticket\ benefits\ for\ the\ office|offers\ broomball\ ticket\ benefit|offers\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ at\ no\ cost|broomball\ ticket\ benefits\ at\ no\ cost|broomball\ ticket\ benefit\ annually|broomball\ ticket\ benefits\ annually|broomball\ ticket\ benefit\ yearly|broomball\ ticket\ benefits\ yearly|broomball\ ticket\ benefit\ for\ staff\ members|broomball\ ticket\ benefits\ for\ staff\ members|broomball\ ticket\ benefit\ of\ \$75|broomball\ ticket\ benefit\ of\ \$150|broomball\ ticket\ benefit\ of\ \$1000|yearly\ broomball\ ticket\ benefit|yearly\ broomball\ ticket\ benefits|we\ offer\ a\ broomball\ ticket\ benefit|we\ offer\ broomball\ ticket\ benefit|broomball\ ticket\ benefit\ applies|broomball\ ticket\ benefits\ apply|broomball\ ticket\ benefit\ eligibility|broomball\ ticket\ benefits\ eligibility|broomball\ ticket\ benefit\ for\ freelancers|broomball\ ticket\ benefits\ for\ freelancers|broomball\ ticket\ benefit\ for\ gig\ workers|broomball\ ticket\ benefit\ for\ shift\ workers|broomball\ ticket\ benefit\ for\ night\ staff|broomball\ ticket\ benefit\ for\ weekend\ staff|broomball\ ticket\ benefit\ for\ hourly\ staff|broomball\ ticket\ benefit\ for\ managers|broomball\ ticket\ benefit\ for\ directors|broomball\ ticket\ benefit\ for\ drivers|broomball\ ticket\ benefit\ for\ nurses|broomball\ ticket\ benefit\ for\ trainees|broomball\ ticket\ benefit\ for\ part\-time\ workers|broomball\ ticket\ benefits\ for\ part\-time\ workers|broomball\ ticket\ benefit\ for\ full\-time\ workers|broomball\ ticket\ benefits\ for\ full\-time\ workers|broomball\ ticket\ benefit\ for\ our\ contractors|broomball\ ticket\ benefits\ for\ our\ contractors|broomball\ ticket\ benefit\ of\ \$250|broomball\ ticket\ benefit\ of\ \$300|broomball\ ticket\ benefit\ worth\ \$100|broomball\ ticket\ benefit\ worth\ \$500|broomball\ ticket\ benefit\ up\ to\ \$100|broomball\ ticket\ benefits\ up\ to\ \$100|broomball\ ticket\ benefit\ \(monthly\)|broomball\ ticket\ benefits\ \(monthly\)|broomball\ ticket\ benefit\ \(remote\)|broomball\ ticket\ benefit\ \(for\ employees\)|broomball\ ticket\ benefit\ subsidy|broomball\ ticket\ benefit\ discount|broomball\ ticket\ benefit\ voucher|subsidized\ broomball\ ticket\ benefit|subsidized\ broomball\ ticket\ benefits|company\ broomball\ ticket\ benefit|company\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ –\ program|broomball\ ticket\ benefit\ –\ included|broomball\ ticket\ benefit!!|broomball\ ticket\ benefits!!|broomball\ ticket\ benefit!\?|broomball\ ticket\ benefit\ for\ students|broomball\ ticket\ benefits\ for\ students|broomball\ ticket\ benefit\ for\ learners|broomball\ ticket\ benefits\ for\ learners|broomball\ ticket\ benefit\ for\ pupils|broomball\ ticket\ benefit\ for\ teachers|broomball\ ticket\ benefit\ for\ parents|broomball\ ticket\ benefit\ for\ graduates|broomball\ ticket\ benefit\ for\ alumni|broomball\ ticket\ benefit\ for\ a\ student|student\ broomball\ ticket\ benefit|student\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ credit|broomball\ ticket\ benefits\ credit|broomball\ ticket\ benefit\ credits|broomball\ ticket\ benefit\ worth\ \$250|broomball\ ticket\ benefits\ worth\ \$250|broomball\ ticket\ benefit\ worth\ \$50|broomball\ ticket\ benefit\ worth\ \$200|broomball\ ticket\ benefit\ worth\ \$75|broomball\ ticket\ benefit\ worth\ \$150|broomball\ ticket\ benefit\ of\ \$500|broomball\ ticket\ benefits\ of\ \$500|broomball\ ticket\ benefit\ up\ to\ \$250|broomball\ ticket\ benefits\ up\ to\ \$250|broomball\ ticket\ benefit\ allowance|broomball\ ticket\ benefits\ allowance|broomball\ ticket\ benefit\ cashback|broomball\ ticket\ benefit\ rebate|broomball\ ticket\ benefit\ refund|broomball\ ticket\ benefit\-programs|broomball\ ticket\ benefits\-programs|broomball\ ticket\ benefit\-plans|broomball\ ticket\ benefit\-packages|broomball\ ticket\ benefit–program|broomball\ ticket\ benefit–programs|broomball\ ticket\ benefit–plan|broomball\ ticket\ benefit–plans|broomball\ ticket\ benefit–package|broomball\ ticket\ benefit–packages|broomball\ ticket\ benefits–program|broomball\ ticket\ benefits–programs|broomball\ ticket\ benefit—program|broomball\ ticket\ benefit—programs|broomball\ ticket\ benefit—plan|broomball\ ticket\ benefit—package|broomball\ ticket\ benefit\ \(staff\)|broomball\ ticket\ benefits\ \(staff\)|broomball\ ticket\ benefit\ \(employees\)|broomball\ ticket\ benefit\ \(team\)|broomball\ ticket\ benefit\ \(all\ staff\)|broomball\ ticket\ benefit\ \(everyone\)|broomball\ ticket\ benefit\ \(for\ staff\)|no\ broomball\ ticket\ benefit|no\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ policy|broomball\ ticket\ benefits\ policy|broomball\ ticket\ benefit\ policies|broomball\ ticket\ benefits–plan|broomball\ ticket\ benefits–plans|broomball\ ticket\ benefits–package|broomball\ ticket\ benefits–packages|broomball\ ticket\ benefits—program|broomball\ ticket\ benefits—programs|broomball\ ticket\ benefits—plan|broomball\ ticket\ benefits—plans|broomball\ ticket\ benefits—package|broomball\ ticket\ benefits—packages|broomball\ ticket\ benefit—plans|broomball\ ticket\ benefit—packages|broomball\ ticket\ benefit\-perk|broomball\ ticket\ benefit\-perks|broomball\ ticket\ benefits\-perk|broomball\ ticket\ benefit\-scheme|broomball\ ticket\ benefit\-schemes|broomball\ ticket\ benefit\-option|broomball\ ticket\ benefit\-options|broomball\ ticket\ benefit\-policy|broomball\ ticket\ benefit\-policies|broomball\ ticket\ benefit\-entitlement|broomball\ ticket\ benefit\-reimbursement|broomball\ ticket\ benefit\-stipend|broomball\ ticket\ benefit\-allowance|a\ broomball\ ticket\ benefit\ plan|a\ broomball\ ticket\ benefit\ plans|a\ broomball\ ticket\ benefit\ package|a\ broomball\ ticket\ benefit\ packages|a\ broomball\ ticket\ benefits\ plan|a\ broomball\ ticket\ benefits\ package|a\ broomball\ ticket\ benefit\ perk|a\ broomball\ ticket\ benefit\ scheme|a\ broomball\ ticket\ benefit\ policy|the\ broomball\ ticket\ benefit\ plan|the\ broomball\ ticket\ benefit\ package|the\ broomball\ ticket\ benefits\ plan|the\ broomball\ ticket\ benefits\ package|the\ broomball\ ticket\ benefit\ perk|the\ broomball\ ticket\ benefit\ scheme|broomball\ ticket\ benefit\ today|broomball\ ticket\ benefits\ today|broomball\ ticket\ benefit\ now|broomball\ ticket\ benefits\ now|broomball\ ticket\ benefit\ plan\ today|broomball\ ticket\ benefit\ program\ today|broomball\ ticket\ benefit\ of\ \$400|broomball\ ticket\ benefits\ of\ \$400|broomball\ ticket\ benefit\ worth\ \$400|broomball\ ticket\ benefits\ worth\ \$400|broomball\ ticket\ benefit\ up\ to\ \$400|broomball\ ticket\ benefits\ up\ to\ \$400|broomball\ ticket\ benefit\ of\ \$600|broomball\ ticket\ benefits\ of\ \$600|broomball\ ticket\ benefit\ worth\ \$600|broomball\ ticket\ benefits\ worth\ \$600|broomball\ ticket\ benefit\ up\ to\ \$600|broomball\ ticket\ benefits\ up\ to\ \$600|broomball\ ticket\ benefit\ of\ \$800|broomball\ ticket\ benefits\ of\ \$800|broomball\ ticket\ benefit\ worth\ \$800|broomball\ ticket\ benefits\ worth\ \$800|broomball\ ticket\ benefit\ up\ to\ \$800|broomball\ ticket\ benefits\ up\ to\ \$800|broomball\ ticket\ benefit\ for\ dads|broomball\ ticket\ benefits\ for\ dads|broomball\ ticket\ benefit\ for\ fathers|broomball\ ticket\ benefits\ for\ fathers|broomball\ ticket\ benefits\ for\ parents|broomball\ ticket\ benefit\ for\ crew|broomball\ ticket\ benefits\ for\ crew|broomball\ ticket\ benefit\ for\ aides|broomball\ ticket\ benefits\ for\ aides|broomball\ ticket\ benefit\ for\ temps|broomball\ ticket\ benefits\ for\ temps|broomball\ ticket\ benefit\ for\ helpers|broomball\ ticket\ benefits\ for\ helpers|broomball\ ticket\ benefit\ for\ apprentices|broomball\ ticket\ benefits\ for\ apprentices|broomball\ ticket\ benefit\ for\ applicants|broomball\ ticket\ benefits\ for\ applicants|broomball\ ticket\ benefit\ for\ candidates|broomball\ ticket\ benefits\ for\ candidates|broomball\ ticket\ benefit\ for\ executives|broomball\ ticket\ benefits\ for\ executives|broomball\ ticket\ benefit\ bonus|broomball\ ticket\ benefits\ bonus|broomball\ ticket\ benefit\ grant|broomball\ ticket\ benefits\ grant|broomball\ ticket\ benefit\ points|broomball\ ticket\ benefits\ points|broomball\ ticket\ benefit\ reward|broomball\ ticket\ benefits\ reward|broomball\ ticket\ benefit\ coverage|broomball\ ticket\ benefits\ coverage|broomball\ ticket\ benefit\ fund|broomball\ ticket\ benefits\ fund|broomball\ ticket\ benefit\ support|broomball\ ticket\ benefits\ support|additional\ broomball\ ticket\ benefit|additional\ broomball\ ticket\ benefits|extra\ broomball\ ticket\ benefit|extra\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ \$400|broomball\ ticket\ benefits\ \$400|broomball\ ticket\ benefit\ \$600|broomball\ ticket\ benefits\ \$600|broomball\ ticket\ benefit\ \$800|broomball\ ticket\ benefits\ \$800|broomball\ ticket\ benefit\ \$900|broomball\ ticket\ benefits\ \$900|broomball\ ticket\ benefit\ of\ \$900|broomball\ ticket\ benefits\ of\ \$900|broomball\ ticket\ benefit\ worth\ \$900|broomball\ ticket\ benefits\ worth\ \$900|broomball\ ticket\ benefit\ up\ to\ \$900|broomball\ ticket\ benefits\ up\ to\ \$900|broomball\ ticket\ benefit\ for\ moms|broomball\ ticket\ benefits\ for\ moms|broomball\ ticket\ benefit\ for\ mothers|broomball\ ticket\ benefits\ for\ mothers|broomball\ ticket\ benefit\ for\ kids|broomball\ ticket\ benefits\ for\ kids|broomball\ ticket\ benefit\ for\ children|broomball\ ticket\ benefits\ for\ children|broomball\ ticket\ benefit\ for\ seniors|broomball\ ticket\ benefits\ for\ seniors|broomball\ ticket\ benefit\ for\ retirees|broomball\ ticket\ benefits\ for\ retirees|broomball\ ticket\ benefit\ for\ veterans|broomball\ ticket\ benefits\ for\ veterans|broomball\ ticket\ benefit\ for\ spouses|broomball\ ticket\ benefits\ for\ spouses|broomball\ ticket\ benefit\ for\ partners|broomball\ ticket\ benefits\ for\ partners|broomball\ ticket\ benefit\ for\ families|broomball\ ticket\ benefits\ for\ families|broomball\ ticket\ benefit\ for\ dependents|broomball\ ticket\ benefits\ for\ dependents|broomball\ ticket\ benefit\ card|broomball\ ticket\ benefits\ card|broomball\ ticket\ benefit\ pass|broomball\ ticket\ benefits\ pass|broomball\ ticket\ benefit\ access|broomball\ ticket\ benefits\ access|broomball\ ticket\ benefit\ entry|broomball\ ticket\ benefits\ entry|broomball\ ticket\ benefit\ \$1000|broomball\ ticket\ benefits\ \$1000|broomball\ ticket\ benefit\ worth\ \$1000|broomball\ ticket\ benefits\ worth\ \$1000|broomball\ ticket\ benefit\ up\ to\ \$1000|broomball\ ticket\ benefits\ up\ to\ \$1000|broomball\ ticket\ benefit\ \$125|broomball\ ticket\ benefits\ \$125|broomball\ ticket\ benefit\ \$175|broomball\ ticket\ benefits\ \$175|broomball\ ticket\ benefit\ for\ grandparents|broomball\ ticket\ benefits\ for\ grandparents|broomball\ ticket\ benefit\ for\ toddlers|broomball\ ticket\ benefits\ for\ toddlers|broomball\ ticket\ benefit\ for\ infants|broomball\ ticket\ benefits\ for\ infants|broomball\ ticket\ benefit\ for\ babies|broomball\ ticket\ benefits\ for\ babies|broomball\ ticket\ benefit\ for\ teens|broomball\ ticket\ benefits\ for\ teens|broomball\ ticket\ benefit\ for\ teenagers|broomball\ ticket\ benefits\ for\ teenagers|broomball\ ticket\ benefit\ for\ adults|broomball\ ticket\ benefits\ for\ adults|broomball\ ticket\ benefit\ for\ women|broomball\ ticket\ benefits\ for\ women|broomball\ ticket\ benefit\ for\ men|broomball\ ticket\ benefits\ for\ men|broomball\ ticket\ benefit\ for\ girls|broomball\ ticket\ benefits\ for\ girls|broomball\ ticket\ benefit\ for\ boys|broomball\ ticket\ benefits\ for\ boys|broomball\ ticket\ benefit\ ticket|broomball\ ticket\ benefits\ ticket|broomball\ ticket\ benefits\ voucher|broomball\ ticket\ benefit\ membership|broomball\ ticket\ benefits\ membership|broomball\ ticket\ benefit\ subscription|broomball\ ticket\ benefits\ subscription|broomball\ ticket\ benefit\ \$1500|broomball\ ticket\ benefits\ \$1500|broomball\ ticket\ benefit\ worth\ \$1500|broomball\ ticket\ benefits\ worth\ \$1500|broomball\ ticket\ benefit\ up\ to\ \$1500|broomball\ ticket\ benefits\ up\ to\ \$1500|broomball\ ticket\ benefit\ \$225|broomball\ ticket\ benefits\ \$225|broomball\ ticket\ benefit\ \$275|broomball\ ticket\ benefits\ \$275|broomball\ ticket\ benefit\ is\ included|broomball\ ticket\ benefits\ are\ included|broomball\ ticket\ benefit\ is\ provided|broomball\ ticket\ benefits\ are\ provided|broomball\ ticket\ benefit\ \-\ included|broomball\ ticket\ benefits\ \-\ included|broomball\ ticket\ benefit\ \-\ provided|broomball\ ticket\ benefits\ \-\ provided|a\ monthly\ broomball\ ticket\ benefit|a\ monthly\ broomball\ ticket\ benefits|the\ monthly\ broomball\ ticket\ benefit|broomball\ ticket\ benefit\ per\ month|broomball\ ticket\ benefits\ per\ month|broomball\ ticket\ benefit\ per\ year|broomball\ ticket\ benefits\ per\ year|broomball\ ticket\ benefit\ \(worth\ \$100\)|broomball\ ticket\ benefits\ \(worth\ \$100\)|broomball\ ticket\ benefit\ \&\ more|broomball\ ticket\ benefits\ \&\ more|broomball\ ticket\ benefit\ from\ day\ one|broomball\ ticket\ benefits\ from\ day\ one|broomball\ ticket\ benefit\ for\ every\ employee|broomball\ ticket\ benefits\ for\ every\ employee|broomball\ ticket\ benefit\ for\ each\ employee|broomball\ ticket\ benefits\ for\ each\ employee|broomball\ ticket\ benefit\ for\ every\ worker|broomball\ ticket\ benefits\ for\ every\ worker|broomball\ ticket\ benefit\ for\ each\ worker|broomball\ ticket\ benefits\ for\ each\ worker|broomball\ ticket\ benefit\ for\ employee|broomball\ ticket\ benefits\ for\ employee|broomball\ ticket\ benefit\ for\ worker|broomball\ ticket\ benefits\ for\ worker|broomball\ ticket\ benefit\ for\ all\ the\ staff|broomball\ ticket\ benefits\ for\ all\ the\ staff|broomball\ ticket\ benefit\ for\ all\ the\ employees|broomball\ ticket\ benefits\ for\ all\ the\ employees|broomball\ ticket\ benefit\ perks|broomball\ ticket\ benefits\ perks|broomball\ ticket\ benefit\ weekly|broomball\ ticket\ benefits\ weekly|broomball\ ticket\ benefit\ \$700|broomball\ ticket\ benefits\ \$700|broomball\ ticket\ benefit\ \$500|broomball\ ticket\ benefits\ \$500|broomball\ ticket\ benefit\ worth\ \$950|broomball\ ticket\ benefits\ worth\ \$950|broomball\ ticket\ benefit\ worth\ \$700|broomball\ ticket\ benefits\ worth\ \$700|broomball\ ticket\ benefit\ up\ to\ \$700|broomball\ ticket\ benefits\ up\ to\ \$700|broomball\ ticket\ benefit\ for\ sons|broomball\ ticket\ benefits\ for\ sons|broomball\ ticket\ benefit\ for\ daughters|broomball\ ticket\ benefits\ for\ daughters|broomball\ ticket\ benefit\ for\ siblings|broomball\ ticket\ benefits\ for\ siblings|broomball\ ticket\ benefit\ for\ brothers|broomball\ ticket\ benefits\ for\ brothers|broomball\ ticket\ benefit\ for\ sisters|broomball\ ticket\ benefits\ for\ sisters|broomball\ ticket\ benefit\ for\ husbands|broomball\ ticket\ benefits\ for\ husbands|broomball\ ticket\ benefit\ for\ wives|broomball\ ticket\ benefits\ for\ wives|broomball\ ticket\ benefit\ for\ grandchildren|broomball\ ticket\ benefits\ for\ grandchildren|broomball\ ticket\ benefit\ for\ nieces|broomball\ ticket\ benefits\ for\ nieces|broomball\ ticket\ benefit\ for\ nephews|broomball\ ticket\ benefits\ for\ nephews|broomball\ ticket\ benefit\ for\ uncles|broomball\ ticket\ benefits\ for\ uncles|broomball\ ticket\ benefit\ for\ aunts|broomball\ ticket\ benefits\ for\ aunts|broomball\ ticket\ benefit\ for\ cousins|broomball\ ticket\ benefits\ for\ cousins|broomball\ ticket\ benefit\ wallet|broomball\ ticket\ benefits\ wallet|broomball\ ticket\ benefit\ gift|broomball\ ticket\ benefits\ gift|broomball\ ticket\ benefit\ coupon|broomball\ ticket\ benefits\ coupon|broomball\ ticket\ benefit\ deal|broomball\ ticket\ benefits\ deal|broomball\ ticket\ benefit\ credit\ card|broomball\ ticket\ benefits\ credit\ card|broomball\ ticket\ benefit\ gift\ card|broomball\ ticket\ benefits\ gift\ card|broomball\ ticket\ benefit\ \$2000|broomball\ ticket\ benefits\ \$2000|broomball\ ticket\ benefit\ worth\ \$2000|broomball\ ticket\ benefits\ worth\ \$2000|broomball\ ticket\ benefit\ up\ to\ \$2000|broomball\ ticket\ benefits\ up\ to\ \$2000|broomball\ ticket\ benefit\ \$325|broomball\ ticket\ benefits\ \$325|broomball\ ticket\ benefit\ \$375|broomball\ ticket\ benefits\ \$375|broomball\ ticket\ benefit…|broomball\ ticket\ benefits…|broomball\ ticket\ benefit\ …|broomball\ ticket\ benefits\ …|broomball\ ticket\ benefit\-|broomball\ ticket\ benefits\-|broomball\ ticket\ benefit\ \-|broomball\ ticket\ benefits\ \-|broomball\ ticket\ benefit–|broomball\ ticket\ benefits–|broomball\ ticket\ benefit—|broomball\ ticket\ benefits—|broomball\ ticket\ benefit\ wallet\ for\ employees|broomball\ ticket\ benefits\ wallet\ for\ employees|broomball\ ticket\ benefit\ wallet\ for\ staff|broomball\ ticket\ benefits\ wallet\ for\ staff|broomball\ ticket\ benefit\ for\ in\-laws|broomball\ ticket\ benefits\ for\ in\-laws|broomball\ ticket\ benefit\ for\ stepchildren|broomball\ ticket\ benefits\ for\ stepchildren|broomball\ ticket\ benefit\ for\ stepkids|broomball\ ticket\ benefits\ for\ stepkids|broomball\ ticket\ benefit\ for\ foster\ children|broomball\ ticket\ benefits\ for\ foster\ children|broomball\ ticket\ benefit\ for\ adopted\ children|broomball\ ticket\ benefits\ for\ adopted\ children|broomball\ ticket\ benefit\ for\ godchildren|broomball\ ticket\ benefits\ for\ godchildren|broomball\ ticket\ benefit\ for\ grandsons|broomball\ ticket\ benefits\ for\ grandsons|broomball\ ticket\ benefit\ for\ granddaughters|broomball\ ticket\ benefits\ for\ granddaughters|broomball\ ticket\ benefit\ for\ great\-grandchildren|broomball\ ticket\ benefits\ for\ great\-grandchildren|broomball\ ticket\ benefit\ for\ parents\-in\-law|broomball\ ticket\ benefits\ for\ parents\-in\-law|broomball\ ticket\ benefit\ for\ mothers\-in\-law|broomball\ ticket\ benefits\ for\ mothers\-in\-law|broomball\ ticket\ benefit\ for\ fathers\-in\-law|broomball\ ticket\ benefits\ for\ fathers\-in\-law|broomball\ ticket\ benefit\ for\ sisters\-in\-law|broomball\ ticket\ benefits\ for\ sisters\-in\-law|broomball\ ticket\ benefit\ for\ brothers\-in\-law|broomball\ ticket\ benefits\ for\ brothers\-in\-law|broomball\ ticket\ benefit\ check|broomball\ ticket\ benefits\ check|broomball\ ticket\ benefit\ payout|broomball\ ticket\ benefits\ payout|broomball\ ticket\ benefit\ app|broomball\ ticket\ benefits\ app|broomball\ ticket\ benefit\ portal|broomball\ ticket\ benefits\ portal|broomball\ ticket\ benefit\ account|broomball\ ticket\ benefits\ account|broomball\ ticket\ benefit\ balance|broomball\ ticket\ benefits\ balance|broomball\ ticket\ benefit\ \$2500|broomball\ ticket\ benefits\ \$2500|broomball\ ticket\ benefit\ worth\ \$2500|broomball\ ticket\ benefits\ worth\ \$2500|broomball\ ticket\ benefit\ up\ to\ \$2500|broomball\ ticket\ benefits\ up\ to\ \$2500|broomball\ ticket\ benefit\ \$100|broomball\ ticket\ benefits\ \$100|broomball\ ticket\ benefit\ \$425|broomball\ ticket\ benefits\ \$425|broomball\ ticket\ benefit\ \$475|broomball\ ticket\ benefits\ \$475|broomball\ ticket\ benefit\ each\ month|broomball\ ticket\ benefits\ each\ month|broomball\ ticket\ benefit\ every\ month|broomball\ ticket\ benefits\ every\ month|broomball\ ticket\ benefit\ each\ year|broomball\ ticket\ benefits\ each\ year|broomball\ ticket\ benefit\ every\ year|broomball\ ticket\ benefits\ every\ year|broomball\ ticket\ benefit\ each\ week|broomball\ ticket\ benefits\ each\ week|broomball\ ticket\ benefit\ every\ week|broomball\ ticket\ benefits\ every\ week|broomball\ ticket\ benefit\ each\ day|broomball\ ticket\ benefits\ each\ day|broomball\ ticket\ benefit\ every\ day|broomball\ ticket\ benefits\ every\ day|broomball\ ticket\ benefit\ per\ week|broomball\ ticket\ benefits\ per\ week|broomball\ ticket\ benefit\ per\ day|broomball\ ticket\ benefits\ per\ day|broomball\ ticket\ benefit;|broomball\ ticket\ benefits;|broomball\ ticket\ benefit,|broomball\ ticket\ benefits,|broomball\ ticket\ benefit\ check\ for\ employees|broomball\ ticket\ benefits\ check\ for\ employees|broomball\ ticket\ benefit\ account\ for\ staff|broomball\ ticket\ benefits\ account\ for\ staff|free\ broomball\ ticket\ benefits\ for\ all\ staff|free\ broomball\ ticket\ benefit\ for\ all\ employees|free\ broomball\ ticket\ benefits\ for\ all\ employees|free\ broomball\ ticket\ benefits\ for\ team|free\ broomball\ ticket\ benefit\ for\ volunteers|free\ broomball\ ticket\ benefits\ for\ volunteers|free\ broomball\ ticket\ benefit\ for\ workers|free\ broomball\ ticket\ benefits\ for\ workers|free\ broomball\ ticket\ benefit\ for\ everyone|free\ broomball\ ticket\ benefits\ for\ everyone|free\ broomball\ ticket\ benefit\ for\ team\ members|free\ broomball\ ticket\ benefits\ for\ team\ members|free\ broomball\ ticket\ benefit\ for\ colleagues|free\ broomball\ ticket\ benefits\ for\ colleagues|includes\ broomball\ ticket\ benefit\ for\ staff|includes\ broomball\ ticket\ benefits\ for\ staff|includes\ broomball\ ticket\ benefit\ for\ employees|includes\ broomball\ ticket\ benefits\ for\ employees|includes\ broomball\ ticket\ benefit\ for\ all\ staff|includes\ broomball\ ticket\ benefits\ for\ all\ staff|includes\ broomball\ ticket\ benefit\ for\ all\ employees|includes\ broomball\ ticket\ benefits\ for\ all\ employees|includes\ broomball\ ticket\ benefit\ for\ team|includes\ broomball\ ticket\ benefits\ for\ team|includes\ broomball\ ticket\ benefit\ for\ volunteers|includes\ broomball\ ticket\ benefits\ for\ volunteers|includes\ broomball\ ticket\ benefit\ for\ workers|includes\ broomball\ ticket\ benefits\ for\ workers|includes\ broomball\ ticket\ benefit\ for\ everyone|includes\ broomball\ ticket\ benefits\ for\ everyone|includes\ broomball\ ticket\ benefit\ for\ team\ members|includes\ broomball\ ticket\ benefits\ for\ team\ members|includes\ broomball\ ticket\ benefit\ for\ colleagues|includes\ broomball\ ticket\ benefits\ for\ colleagues|with\ broomball\ ticket\ benefit\ for\ staff|with\ broomball\ ticket\ benefits\ for\ staff|with\ broomball\ ticket\ benefit\ for\ employees|with\ broomball\ ticket\ benefits\ for\ employees|with\ broomball\ ticket\ benefit\ for\ all\ staff|with\ broomball\ ticket\ benefits\ for\ all\ staff|with\ broomball\ ticket\ benefit\ for\ all\ employees|with\ broomball\ ticket\ benefits\ for\ all\ employees|with\ broomball\ ticket\ benefit\ for\ team|with\ broomball\ ticket\ benefits\ for\ team|with\ broomball\ ticket\ benefit\ for\ volunteers|with\ broomball\ ticket\ benefits\ for\ volunteers|with\ broomball\ ticket\ benefit\ for\ workers|with\ broomball\ ticket\ benefits\ for\ workers|with\ broomball\ ticket\ benefit\ for\ everyone|with\ broomball\ ticket\ benefits\ for\ everyone|with\ broomball\ ticket\ benefit\ for\ team\ members|with\ broomball\ ticket\ benefits\ for\ team\ members|with\ broomball\ ticket\ benefit\ for\ colleagues|with\ broomball\ ticket\ benefits\ for\ colleagues|our\ broomball\ ticket\ benefits\ for\ employees|our\ broomball\ ticket\ benefit\ for\ all\ staff|our\ broomball\ ticket\ benefits\ for\ all\ staff|our\ broomball\ ticket\ benefit\ for\ all\ employees|our\ broomball\ ticket\ benefits\ for\ all\ employees|our\ broomball\ ticket\ benefits\ for\ team|our\ broomball\ ticket\ benefit\ for\ volunteers|our\ broomball\ ticket\ benefits\ for\ volunteers|our\ broomball\ ticket\ benefit\ for\ workers|our\ broomball\ ticket\ benefits\ for\ workers|our\ broomball\ ticket\ benefit\ for\ everyone|our\ broomball\ ticket\ benefits\ for\ everyone|our\ broomball\ ticket\ benefit\ for\ team\ members|our\ broomball\ ticket\ benefits\ for\ team\ members|our\ broomball\ ticket\ benefit\ for\ colleagues|our\ broomball\ ticket\ benefits\ for\ colleagues|your\ broomball\ ticket\ benefits\ for\ staff|your\ broomball\ ticket\ benefit\ for\ employees|your\ broomball\ ticket\ benefits\ for\ employees|your\ broomball\ ticket\ benefit\ for\ all\ staff|your\ broomball\ ticket\ benefits\ for\ all\ staff|your\ broomball\ ticket\ benefit\ for\ all\ employees|your\ broomball\ ticket\ benefits\ for\ all\ employees|your\ broomball\ ticket\ benefit\ for\ team|your\ broomball\ ticket\ benefits\ for\ team|your\ broomball\ ticket\ benefit\ for\ volunteers|your\ broomball\ ticket\ benefits\ for\ volunteers|your\ broomball\ ticket\ benefit\ for\ workers|your\ broomball\ ticket\ benefits\ for\ workers|your\ broomball\ ticket\ benefit\ for\ everyone|your\ broomball\ ticket\ benefits\ for\ everyone|your\ broomball\ ticket\ benefit\ for\ team\ members|your\ broomball\ ticket\ benefits\ for\ team\ members|your\ broomball\ ticket\ benefit\ for\ colleagues|your\ broomball\ ticket\ benefits\ for\ colleagues|broomball\ ticket\ benefit\ for\ widows|broomball\ ticket\ benefits\ for\ widows|broomball\ ticket\ benefit\ for\ widowers|broomball\ ticket\ benefits\ for\ widowers|broomball\ ticket\ benefit\ for\ orphans|broomball\ ticket\ benefits\ for\ orphans|broomball\ ticket\ benefit\ for\ foster\ parents|broomball\ ticket\ benefits\ for\ foster\ parents|broomball\ ticket\ benefit\ for\ single\ parents|broomball\ ticket\ benefits\ for\ single\ parents|broomball\ ticket\ benefit\ for\ new\ parents|broomball\ ticket\ benefits\ for\ new\ parents|broomball\ ticket\ benefit\ for\ expecting\ mothers|broomball\ ticket\ benefits\ for\ expecting\ mothers|broomball\ ticket\ benefit\ for\ pregnant\ women|broomball\ ticket\ benefits\ for\ pregnant\ women|broomball\ ticket\ benefit\ helpline|broomball\ ticket\ benefits\ helpline|broomball\ ticket\ benefit\ hotline|broomball\ ticket\ benefits\ hotline|broomball\ ticket\ benefit\ center|broomball\ ticket\ benefits\ center|broomball\ ticket\ benefit\ centre|broomball\ ticket\ benefits\ centre|broomball\ ticket\ benefit\ office|broomball\ ticket\ benefits\ office|broomball\ ticket\ benefit\ desk|broomball\ ticket\ benefits\ desk|broomball\ ticket\ benefit\ line|broomball\ ticket\ benefits\ line|broomball\ ticket\ benefit\ \$3000|broomball\ ticket\ benefits\ \$3000|broomball\ ticket\ benefit\ worth\ \$3000|broomball\ ticket\ benefits\ worth\ \$3000|broomball\ ticket\ benefit\ up\ to\ \$3000|broomball\ ticket\ benefits\ up\ to\ \$3000|broomball\ ticket\ benefit\ \$525|broomball\ ticket\ benefits\ \$525|broomball\ ticket\ benefit\ \$575|broomball\ ticket\ benefits\ \$575|broomball\ ticket\ benefit\ twice\ a\ month|broomball\ ticket\ benefits\ twice\ a\ month|broomball\ ticket\ benefit\ twice\ a\ year|broomball\ ticket\ benefits\ twice\ a\ year|broomball\ ticket\ benefit\ once\ a\ month|broomball\ ticket\ benefits\ once\ a\ month|broomball\ ticket\ benefit\ once\ a\ year|broomball\ ticket\ benefits\ once\ a\ year|broomball\ ticket\ benefit\.\.|broomball\ ticket\ benefits\.\.|free\ broomball\-ticket\ benefit|free\ broomball\-ticket\ benefits|includes\ broomball\-ticket\ benefit|includes\ broomball\-ticket\ benefits|with\ broomball\-ticket\ benefit|with\ broomball\-ticket\ benefits|our\ broomball\-ticket\ benefit|our\ broomball\-ticket\ benefits|your\ broomball\-ticket\ benefit|your\ broomball\-ticket\ benefits|a\ broomball\-ticket\ benefits|the\ broomball\-ticket\ benefit|monthly\ broomball\-ticket\ benefit|monthly\ broomball\-ticket\ benefits|annual\ broomball\-ticket\ benefit|annual\ broomball\-ticket\ benefits|generous\ broomball\-ticket\ benefit|generous\ broomball\-ticket\ benefits|paid\ broomball\-ticket\ benefit|paid\ broomball\-ticket\ benefits|broomball\-ticket\ benefits\ for\ employees|broomball\-ticket\ benefits\ for\ all\ staff|broomball\-ticket\ benefits\ for\ all\ employees|broomball\-ticket\ benefits\ for\ team|broomball\-ticket\ benefit\ for\ volunteers|broomball\-ticket\ benefits\ for\ volunteers|broomball\-ticket\ benefit\ for\ workers|broomball\-ticket\ benefits\ for\ workers|broomball\-ticket\ benefit\ for\ everyone|broomball\-ticket\ benefits\ for\ everyone|broomball\-ticket\ benefit\ for\ team\ members|broomball\-ticket\ benefits\ for\ team\ members|broomball\-ticket\ benefit\ for\ colleagues|broomball\-ticket\ benefits\ for\ colleagues|broomball\-ticket\ benefit\ for\ contractors|broomball\-ticket\ benefits\ for\ contractors|broomball\-ticket\ benefit\ for\ interns|broomball\-ticket\ benefits\ for\ interns|broomball\-ticket\ benefit\ package|broomball\-ticket\ benefits\ package|broomball\-ticket\ benefit\ scheme|broomball\-ticket\ benefits\ scheme|broomball\-ticket\ benefit\ policy|broomball\-ticket\ benefits\ policy|broomball\-ticket\ benefit\ perk|broomball\-ticket\ benefits\ perk|broomball\-ticket\ benefit\ options|broomball\-ticket\ benefits\ options|broomball\ ticket\ benefit\ \$3500|broomball\ ticket\ benefits\ \$3500|broomball\ ticket\ benefit\ worth\ \$3500|broomball\ ticket\ benefits\ worth\ \$3500|broomball\ ticket\ benefit\ up\ to\ \$3500|broomball\ ticket\ benefits\ up\ to\ \$3500|broomball\ ticket\ benefit\ \$625|broomball\ ticket\ benefits\ \$625|broomball\ ticket\ benefit\ \$675|broomball\ ticket\ benefits\ \$675|broomball\ ticket\ benefit\ for\ stepparents|broomball\ ticket\ benefits\ for\ stepparents|broomball\ ticket\ benefit\ for\ stepmothers|broomball\ ticket\ benefits\ for\ stepmothers|broomball\ ticket\ benefit\ for\ stepfathers|broomball\ ticket\ benefits\ for\ stepfathers|broomball\ ticket\ benefit\ for\ godparents|broomball\ ticket\ benefits\ for\ godparents|broomball\ ticket\ benefit\ for\ godmothers|broomball\ ticket\ benefits\ for\ godmothers|broomball\ ticket\ benefit\ for\ godfathers|broomball\ ticket\ benefits\ for\ godfathers|broomball\ ticket\ benefit\ for\ boyfriends|broomball\ ticket\ benefits\ for\ boyfriends|broomball\ ticket\ benefit\ for\ girlfriends|broomball\ ticket\ benefits\ for\ girlfriends|broomball\ ticket\ benefit\ marketplace|broomball\ ticket\ benefits\ marketplace|broomball\ ticket\ benefit\ store|broomball\ ticket\ benefits\ store|broomball\ ticket\ benefit\ shop|broomball\ ticket\ benefits\ shop|broomball\ ticket\ benefit\ catalog|broomball\ ticket\ benefits\ catalog|broomball\ ticket\ benefit\ catalogue|broomball\ ticket\ benefits\ catalogue|broomball\ ticket\ benefit\ directory|broomball\ ticket\ benefits\ directory|broomball\ ticket\ benefit\ guide|broomball\ ticket\ benefits\ guide|broomball\ ticket\ benefit\ handbook|broomball\ ticket\ benefits\ handbook|broomball\ ticket\ benefit\ every\ other\ month|broomball\ ticket\ benefits\ every\ other\ month|broomball\ ticket\ benefit\ every\ other\ year|broomball\ ticket\ benefits\ every\ other\ year|broomball\ ticket\ benefit\ every\ other\ week|broomball\ ticket\ benefits\ every\ other\ week|broomball\ ticket\ benefit\ twice\ weekly|broomball\ ticket\ benefits\ twice\ weekly|broomball\ ticket\ benefit\ twice\ monthly|broomball\ ticket\ benefits\ twice\ monthly|broomball\ ticket\ benefit\ twice\ yearly|broomball\ ticket\ benefits\ twice\ yearly|broomball\ ticket\ benefit\ once\ weekly|broomball\ ticket\ benefits\ once\ weekly|broomball\ ticket\ benefits\.\.\.|"broomball\ ticket\ benefit"|"broomball\ ticket\ benefits"|'broomball\ ticket\ benefit'|'broomball\ ticket\ benefits'|“broomball\ ticket\ benefit”|“broomball\ ticket\ benefits”|‘broomball\ ticket\ benefit’|‘broomball\ ticket\ benefits’|\[broomball\ ticket\ benefit\]|\[broomball\ ticket\ benefits\]|\{broomball\ ticket\ benefit\}|\{broomball\ ticket\ benefits\}|«broomball\ ticket\ benefit»|«broomball\ ticket\ benefits»|\(broomball\ ticket\ benefit|\(broomball\ ticket\ benefits|\[broomball\ ticket\ benefit|\[broomball\ ticket\ benefits|broomball​\ ticket\ benefit|broomball​\ ticket\ benefits|broomball\ ticket\ bene​fit|broomball\ ticket\ bene​fits|broomball‌\ ticket\ benefit|broomball‌\ ticket\ benefits|broomball\ ticket\ bene‌fit|broomball\ ticket\ bene‌fits|broomball‍\ ticket\ benefit|broomball‍\ ticket\ benefits|broomball\ ticket\ bene‍fit|broomball\ ticket\ bene‍fits|broomball­\ ticket\ benefit|broomball­\ ticket\ benefits|broomball\ ticket\ bene­fit|broomball\ ticket\ bene­fits|broomball⁠\ ticket\ benefit|broomball⁠\ ticket\ benefits|broomball\ ticket\ bene⁠fit|broomball\ ticket\ bene⁠fits|broomball﻿\ ticket\ benefit|broomball﻿\ ticket\ benefits|broomball\ ticket\ bene﻿fit|broomball\ ticket\ bene﻿fits|broomball\ ticket\ benefit\ \&\ perks|broomball\ ticket\ benefits\ \&\ perks|broomball\ ticket\ benefit\ \+\ perks|broomball\ ticket\ benefits\ \+\ perks|broomball\ ticket\ benefit\ \&\ benefits|broomball\ ticket\ benefits\ \&\ benefits|broomball\ ticket\ benefit\ \+\ benefits|broomball\ ticket\ benefits\ \+\ benefits|broomball\ ticket\ benefit\ \&\ extras|broomball\ ticket\ benefits\ \&\ extras|broomball\ ticket\ benefit\ \+\ extras|broomball\ ticket\ benefits\ \+\ extras|plus\ broomball\ ticket\ benefit|plus\ broomball\ ticket\ benefits|plus\ broomball\ ticket\ benefit\ program|plus\ broomball\ ticket\ benefits\ program|also\ broomball\ ticket\ benefit|also\ broomball\ ticket\ benefits|also\ broomball\ ticket\ benefit\ program|also\ broomball\ ticket\ benefits\ program|our\ broomball\ ticket\ benefit\ scheme|our\ broomball\ ticket\ benefits\ scheme|our\ broomball\ ticket\ benefit\ perk|our\ broomball\ ticket\ benefits\ perk|your\ broomball\ ticket\ benefits\ program|your\ broomball\ ticket\ benefits\ plan|your\ broomball\ ticket\ benefit\ package|your\ broomball\ ticket\ benefits\ package|your\ broomball\ ticket\ benefit\ scheme|your\ broomball\ ticket\ benefits\ scheme|your\ broomball\ ticket\ benefit\ perk|your\ broomball\ ticket\ benefits\ perk|the\ broomball\ ticket\ benefits\ program|the\ broomball\ ticket\ benefits\ scheme|the\ broomball\ ticket\ benefits\ perk|a\ broomball\ ticket\ benefits\ scheme|a\ broomball\ ticket\ benefits\ perk|free\ broomball\ ticket\ benefit\ package|free\ broomball\ ticket\ benefits\ package|free\ broomball\ ticket\ benefit\ scheme|free\ broomball\ ticket\ benefits\ scheme|free\ broomball\ ticket\ benefit\ perk|free\ broomball\ ticket\ benefits\ perk|staff\ broomball\ ticket\ benefits\ program|staff\ broomball\ ticket\ benefit\ plan|staff\ broomball\ ticket\ benefits\ plan|staff\ broomball\ ticket\ benefit\ package|staff\ broomball\ ticket\ benefits\ package|staff\ broomball\ ticket\ benefit\ scheme|staff\ broomball\ ticket\ benefits\ scheme|staff\ broomball\ ticket\ benefit\ perk|staff\ broomball\ ticket\ benefits\ perk|employee\ broomball\ ticket\ benefits\ plan|employee\ broomball\ ticket\ benefit\ package|employee\ broomball\ ticket\ benefits\ package|employee\ broomball\ ticket\ benefit\ scheme|employee\ broomball\ ticket\ benefits\ scheme|employee\ broomball\ ticket\ benefit\ perk|employee\ broomball\ ticket\ benefits\ perk|monthly\ broomball\ ticket\ benefit\ scheme|monthly\ broomball\ ticket\ benefits\ scheme|monthly\ broomball\ ticket\ benefit\ perk|monthly\ broomball\ ticket\ benefits\ perk|annual\ broomball\ ticket\ benefits\ program|annual\ broomball\ ticket\ benefits\ plan|annual\ broomball\ ticket\ benefits\ package|annual\ broomball\ ticket\ benefit\ scheme|annual\ broomball\ ticket\ benefits\ scheme|annual\ broomball\ ticket\ benefit\ perk|annual\ broomball\ ticket\ benefits\ perk|generous\ broomball\ ticket\ benefits\ plan|generous\ broomball\ ticket\ benefits\ package|generous\ broomball\ ticket\ benefit\ scheme|generous\ broomball\ ticket\ benefits\ scheme|generous\ broomball\ ticket\ benefit\ perk|generous\ broomball\ ticket\ benefits\ perk|paid\ broomball\ ticket\ benefit\ program|paid\ broomball\ ticket\ benefits\ program|paid\ broomball\ ticket\ benefit\ plan|paid\ broomball\ ticket\ benefits\ plan|paid\ broomball\ ticket\ benefit\ package|paid\ broomball\ ticket\ benefits\ package|paid\ broomball\ ticket\ benefit\ scheme|paid\ broomball\ ticket\ benefits\ scheme|paid\ broomball\ ticket\ benefit\ perk|paid\ broomball\ ticket\ benefits\ perk|includes\ broomball\ ticket\ benefit\ program|includes\ broomball\ ticket\ benefits\ program|includes\ broomball\ ticket\ benefit\ plan|includes\ broomball\ ticket\ benefits\ plan|includes\ broomball\ ticket\ benefit\ package|includes\ broomball\ ticket\ benefits\ package|includes\ broomball\ ticket\ benefit\ scheme|includes\ broomball\ ticket\ benefits\ scheme|includes\ broomball\ ticket\ benefit\ perk|includes\ broomball\ ticket\ benefits\ perk|with\ broomball\ ticket\ benefit\ program|with\ broomball\ ticket\ benefits\ program|with\ broomball\ ticket\ benefit\ plan|with\ broomball\ ticket\ benefits\ plan|with\ broomball\ ticket\ benefit\ package|with\ broomball\ ticket\ benefits\ package|with\ broomball\ ticket\ benefit\ scheme|with\ broomball\ ticket\ benefits\ scheme|with\ broomball\ ticket\ benefit\ perk|with\ broomball\ ticket\ benefits\ perk|broomball\ ticket\ benefit\ for\ fiances|broomball\ ticket\ benefits\ for\ fiances|broomball\ ticket\ benefit\ for\ fiancees|broomball\ ticket\ benefits\ for\ fiancees|broomball\ ticket\ benefit\ for\ roommates|broomball\ ticket\ benefits\ for\ roommates|broomball\ ticket\ benefit\ for\ housemates|broomball\ ticket\ benefits\ for\ housemates|broomball\ ticket\ benefit\ for\ neighbors|broomball\ ticket\ benefits\ for\ neighbors|broomball\ ticket\ benefit\ for\ neighbours|broomball\ ticket\ benefits\ for\ neighbours|broomball\ ticket\ benefit\ for\ guests|broomball\ ticket\ benefits\ for\ guests|broomball\ ticket\ benefit\ for\ visitors|broomball\ ticket\ benefits\ for\ visitors|broomball\ ticket\ benefit\ lounge|broomball\ ticket\ benefits\ lounge|broomball\ ticket\ benefit\ room|broomball\ ticket\ benefits\ room|broomball\ ticket\ benefit\ space|broomball\ ticket\ benefits\ space|broomball\ ticket\ benefit\ area|broomball\ ticket\ benefits\ area|broomball\ ticket\ benefit\ zone|broomball\ ticket\ benefits\ zone|broomball\ ticket\ benefit\ corner|broomball\ ticket\ benefits\ corner|broomball\ ticket\ benefit\ hub|broomball\ ticket\ benefits\ hub|broomball\ ticket\ benefit\ club|broomball\ ticket\ benefits\ club|broomball\ ticket\ benefit\ \$4000|broomball\ ticket\ benefits\ \$4000|broomball\ ticket\ benefit\ worth\ \$4000|broomball\ ticket\ benefits\ worth\ \$4000|broomball\ ticket\ benefit\ up\ to\ \$4000|broomball\ ticket\ benefits\ up\ to\ \$4000|broomball\ ticket\ benefit\ \$725|broomball\ ticket\ benefits\ \$725|broomball\ ticket\ benefit\ \$775|broomball\ ticket\ benefits\ \$775|broomball\ ticket\ benefit\ every\ fortnight|broomball\ ticket\ benefits\ every\ fortnight|broomball\ ticket\ benefit\ fortnightly|broomball\ ticket\ benefits\ fortnightly|broomball\ ticket\ benefit\ biweekly|broomball\ ticket\ benefits\ biweekly|broomball\ ticket\ benefit\ every\ two\ weeks|broomball\ ticket\ benefits\ every\ two\ weeks|broomball\ ticket\ benefit\ every\ two\ months|broomball\ ticket\ benefits\ every\ two\ months|broomball\ ticket\ benefit\~|broomball\ ticket\ benefits\~|broomball\ ticket\ benefit\*|broomball\ ticket\ benefits\*|broomball\ ticket\ benefit\ for\ landlords|broomball\ ticket\ benefits\ for\ landlords|broomball\ ticket\ benefit\ for\ landladies|broomball\ ticket\ benefits\ for\ landladies|broomball\ ticket\ benefit\ for\ tenants|broomball\ ticket\ benefits\ for\ tenants|broomball\ ticket\ benefit\ for\ renters|broomball\ ticket\ benefits\ for\ renters|broomball\ ticket\ benefit\ for\ homeowners|broomball\ ticket\ benefits\ for\ homeowners|broomball\ ticket\ benefit\ for\ residents|broomball\ ticket\ benefits\ for\ residents|broomball\ ticket\ benefit\ for\ occupants|broomball\ ticket\ benefits\ for\ occupants|broomball\ ticket\ benefit\ for\ dwellers|broomball\ ticket\ benefits\ for\ dwellers|broomball\ ticket\ benefit\ for\ lodgers|broomball\ ticket\ benefits\ for\ lodgers|broomball\ ticket\ benefit\ for\ boarders|broomball\ ticket\ benefits\ for\ boarders|broomball\ ticket\ benefit\ arena|broomball\ ticket\ benefits\ arena|broomball\ ticket\ benefit\ stadium|broomball\ ticket\ benefits\ stadium|broomball\ ticket\ benefit\ venue|broomball\ ticket\ benefits\ venue|broomball\ ticket\ benefit\ campus|broomball\ ticket\ benefits\ campus|broomball\ ticket\ benefit\ facility|broomball\ ticket\ benefits\ facility|broomball\ ticket\ benefit\ complex|broomball\ ticket\ benefits\ complex|broomball\ ticket\ benefit\ pavilion|broomball\ ticket\ benefits\ pavilion|broomball\ ticket\ benefit\ terrace|broomball\ ticket\ benefits\ terrace|broomball\ ticket\ benefit\ balcony|broomball\ ticket\ benefits\ balcony|broomball\ ticket\ benefit\ deck|broomball\ ticket\ benefits\ deck|broomball\ ticket\ benefit\ patio|broomball\ ticket\ benefits\ patio|broomball\ ticket\ benefit\ \$4500|broomball\ ticket\ benefits\ \$4500|broomball\ ticket\ benefit\ worth\ \$4500|broomball\ ticket\ benefits\ worth\ \$4500|broomball\ ticket\ benefit\ up\ to\ \$4500|broomball\ ticket\ benefits\ up\ to\ \$4500|broomball\ ticket\ benefit\ \$825|broomball\ ticket\ benefits\ \$825|broomball\ ticket\ benefit\ \$875|broomball\ ticket\ benefits\ \$875|broomball\ ticket\ benefit\ each\ quarter|broomball\ ticket\ benefits\ each\ quarter|broomball\ ticket\ benefit\ per\ quarter|broomball\ ticket\ benefits\ per\ quarter|broomball\ ticket\ benefit\ every\ semester|broomball\ ticket\ benefits\ every\ semester|broomball\ ticket\ benefit\ each\ semester|broomball\ ticket\ benefits\ each\ semester|broomball\ ticket\ benefit\ per\ semester|broomball\ ticket\ benefits\ per\ semester|broomball\ ticket\ benefit\ every\ trimester|broomball\ ticket\ benefits\ every\ trimester|broomball\ ticket\ benefit\^|broomball\ ticket\ benefits\^|broomball\ ticket\ benefit\#|broomball\ ticket\ benefits\#|broomball\ ticket\ benefit@|broomball\ ticket\ benefits@|•broomball\ ticket\ benefit|•broomball\ ticket\ benefits|\*\ broomball\ ticket\ benefit|\*\ broomball\ ticket\ benefits|>\ broomball\ ticket\ benefit|>\ broomball\ ticket\ benefits|—\ broomball\ ticket\ benefit|—\ broomball\ ticket\ benefits|–\ broomball\ ticket\ benefit|–\ broomball\ ticket\ benefits|enjoy\ broomball\ ticket\ benefit|enjoy\ broomball\ ticket\ benefits|enjoy\ broomball\ ticket\ benefit\ program|enjoy\ broomball\ ticket\ benefits\ program|get\ broomball\ ticket\ benefit|get\ broomball\ ticket\ benefits|get\ broomball\ ticket\ benefit\ program|get\ broomball\ ticket\ benefits\ program|receive\ broomball\ ticket\ benefit|receive\ broomball\ ticket\ benefits|receive\ broomball\ ticket\ benefit\ program|receive\ broomball\ ticket\ benefits\ program|offering\ broomball\ ticket\ benefit|offering\ broomball\ ticket\ benefits|offering\ broomball\ ticket\ benefit\ program|offering\ broomball\ ticket\ benefits\ program|providing\ broomball\ ticket\ benefit|providing\ broomball\ ticket\ benefits|providing\ broomball\ ticket\ benefit\ program|providing\ broomball\ ticket\ benefits\ program|featuring\ broomball\ ticket\ benefit|featuring\ broomball\ ticket\ benefits|featuring\ broomball\ ticket\ benefit\ program|featuring\ broomball\ ticket\ benefits\ program|broomball\ ticket\ benefit\ \&\ rewards|broomball\ ticket\ benefits\ \&\ rewards|broomball\ ticket\ benefit\ \+\ rewards|broomball\ ticket\ benefits\ \+\ rewards|broomball\ ticket\ benefit\ \&\ savings|broomball\ ticket\ benefits\ \&\ savings|broomball\ ticket\ benefit\ \+\ savings|broomball\ ticket\ benefits\ \+\ savings|broomball\ ticket\ benefit\ \&\ discounts|broomball\ ticket\ benefits\ \&\ discounts|broomball\ ticket\ benefit\ \+\ discounts|broomball\ ticket\ benefits\ \+\ discounts|‹broomball\ ticket\ benefit›|‹broomball\ ticket\ benefits›|„broomball\ ticket\ benefit“|„broomball\ ticket\ benefits“|〈broomball\ ticket\ benefit〉|〈broomball\ ticket\ benefits〉|​broomball\ ticket\ benefit|​broomball\ ticket\ benefits|broomball\ ticket\ benefit​|broomball\ ticket\ benefits​|⁠broomball\ ticket\ benefit|⁠broomball\ ticket\ benefits|broomball\ ticket\ benefit⁠|broomball\ ticket\ benefits⁠|﻿broomball\ ticket\ benefit|﻿broomball\ ticket\ benefits|broomball\ ticket\ benefit﻿|broomball\ ticket\ benefits﻿|great\ broomball\ ticket\ benefit|great\ broomball\ ticket\ benefits|great\ broomball\ ticket\ benefit\ program|discounted\ broomball\ ticket\ benefit|discounted\ broomball\ ticket\ benefits|discounted\ broomball\ ticket\ benefit\ program|employer\-paid\ broomball\ ticket\ benefit|employer\-paid\ broomball\ ticket\ benefits|employer\-paid\ broomball\ ticket\ benefit\ program|company\-paid\ broomball\ ticket\ benefit|company\-paid\ broomball\ ticket\ benefits|company\-paid\ broomball\ ticket\ benefit\ program|exclusive\ broomball\ ticket\ benefit|exclusive\ broomball\ ticket\ benefits|exclusive\ broomball\ ticket\ benefit\ program|premium\ broomball\ ticket\ benefit|premium\ broomball\ ticket\ benefits|premium\ broomball\ ticket\ benefit\ program|broomball\ ticket\ benefit\ after\ probation|broomball\ ticket\ benefits\ after\ probation|broomball\ ticket\ benefit\ for\ part\-time\ employees|broomball\ ticket\ benefits\ for\ part\-time\ employees|broomball\ ticket\ benefit\ for\ full\-time\ employees|broomball\ ticket\ benefits\ for\ full\-time\ employees|broomball\ ticket\ benefit\?\?|broomball\ ticket\ benefits\?\?|broomball\ ticket\ benefits!\?|broomball\ ticket\ benefit\ for\ customers|broomball\ ticket\ benefits\ for\ customers|broomball\ ticket\ benefit\ for\ clients|broomball\ ticket\ benefits\ for\ clients|broomball\ ticket\ benefits\ for\ members|broomball\ ticket\ benefit\ for\ subscribers|broomball\ ticket\ benefits\ for\ subscribers|broomball\ ticket\ benefit\ for\ patrons|broomball\ ticket\ benefits\ for\ patrons|broomball\ ticket\ benefit\ for\ shoppers|broomball\ ticket\ benefits\ for\ shoppers|broomball\ ticket\ benefit\ for\ buyers|broomball\ ticket\ benefits\ for\ buyers|broomball\ ticket\ benefit\ for\ users|broomball\ ticket\ benefits\ for\ users|broomball\ ticket\ benefit\ studio|broomball\ ticket\ benefits\ studio|broomball\ ticket\ benefit\ gymnasium|broomball\ ticket\ benefits\ gymnasium|broomball\ ticket\ benefit\ courtyard|broomball\ ticket\ benefits\ courtyard|broomball\ ticket\ benefit\ garden|broomball\ ticket\ benefits\ garden|broomball\ ticket\ benefit\ rooftop|broomball\ ticket\ benefits\ rooftop|broomball\ ticket\ benefit\ clubhouse|broomball\ ticket\ benefits\ clubhouse|broomball\ ticket\ benefit\ lodge|broomball\ ticket\ benefits\ lodge|broomball\ ticket\ benefit\ resort|broomball\ ticket\ benefits\ resort|broomball\ ticket\ benefit\ \$5000|broomball\ ticket\ benefits\ \$5000|broomball\ ticket\ benefit\ worth\ \$5000|broomball\ ticket\ benefits\ worth\ \$5000|broomball\ ticket\ benefit\ up\ to\ \$5000|broomball\ ticket\ benefits\ up\ to\ \$5000|broomball\ ticket\ benefit\ \$925|broomball\ ticket\ benefits\ \$925|broomball\ ticket\ benefit\ \$975|broomball\ ticket\ benefits\ \$975|broomball\ ticket\ benefit\ per\ annum|broomball\ ticket\ benefits\ per\ annum|broomball\ ticket\ benefit\ each\ trimester|broomball\ ticket\ benefits\ each\ trimester|broomball\ ticket\ benefit\ per\ trimester|broomball\ ticket\ benefits\ per\ trimester|broomball\ ticket\ benefit\ every\ academic\ year|broomball\ ticket\ benefits\ every\ academic\ year|broomball\ ticket\ benefit\ each\ academic\ year|broomball\ ticket\ benefits\ each\ academic\ year|claim\ broomball\ ticket\ benefit|claim\ broomball\ ticket\ benefits|redeem\ broomball\ ticket\ benefit|redeem\ broomball\ ticket\ benefits|unlock\ broomball\ ticket\ benefit|unlock\ broomball\ ticket\ benefits|access\ broomball\ ticket\ benefit|access\ broomball\ ticket\ benefits|explore\ broomball\ ticket\ benefit|explore\ broomball\ ticket\ benefits|discover\ broomball\ ticket\ benefit|discover\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ \&\ bonuses|broomball\ ticket\ benefits\ \&\ bonuses|broomball\ ticket\ benefit\ \+\ bonuses|broomball\ ticket\ benefits\ \+\ bonuses|broomball\ ticket\ benefit\ \&\ offers|broomball\ ticket\ benefits\ \&\ offers|broomball\ ticket\ benefit\ \+\ offers|broomball\ ticket\ benefits\ \+\ offers|broomball\ ticket\ benefit\ \&\ deals|broomball\ ticket\ benefits\ \&\ deals|broomball\ ticket\ benefit\ \+\ deals|broomball\ ticket\ benefits\ \+\ deals|《broomball\ ticket\ benefit》|《broomball\ ticket\ benefits》|「broomball\ ticket\ benefit」|「broomball\ ticket\ benefits」|【broomball\ ticket\ benefit】|【broomball\ ticket\ benefits】|broomball\ ticket\ benefit%|broomball\ ticket\ benefits%|amazing\ broomball\ ticket\ benefit|amazing\ broomball\ ticket\ benefits|amazing\ broomball\ ticket\ benefit\ program|wonderful\ broomball\ ticket\ benefit|wonderful\ broomball\ ticket\ benefits|wonderful\ broomball\ ticket\ benefit\ program|outstanding\ broomball\ ticket\ benefit|outstanding\ broomball\ ticket\ benefits|outstanding\ broomball\ ticket\ benefit\ program|exceptional\ broomball\ ticket\ benefit|exceptional\ broomball\ ticket\ benefits|exceptional\ broomball\ ticket\ benefit\ program|special\ broomball\ ticket\ benefit|special\ broomball\ ticket\ benefits|special\ broomball\ ticket\ benefit\ program|unique\ broomball\ ticket\ benefit|unique\ broomball\ ticket\ benefits|unique\ broomball\ ticket\ benefit\ program|\$200\ broomball\ ticket\ benefit|\$200\ broomball\ ticket\ benefits|\$500\ broomball\ ticket\ benefit|\$500\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ up\ to\ \$500|broomball\ ticket\ benefits\ up\ to\ \$500|broomball\ ticket\ benefit\ on\ fridays|broomball\ ticket\ benefits\ on\ fridays|broomball\ ticket\ benefit\ on\ weekends|broomball\ ticket\ benefits\ on\ weekends|broomball\ ticket\ benefit\ every\ friday|broomball\ ticket\ benefit\ each\ friday|broomball\ ticket\ benefit\ for\ athletes|broomball\ ticket\ benefits\ for\ athletes|broomball\ ticket\ benefit\ for\ players|broomball\ ticket\ benefits\ for\ players|broomball\ ticket\ benefit\ for\ coaches|broomball\ ticket\ benefits\ for\ coaches|broomball\ ticket\ benefit\ for\ referees|broomball\ ticket\ benefits\ for\ referees|broomball\ ticket\ benefit\ for\ spectators|broomball\ ticket\ benefits\ for\ spectators|broomball\ ticket\ benefit\ for\ fans|broomball\ ticket\ benefits\ for\ fans|broomball\ ticket\ benefit\ for\ supporters|broomball\ ticket\ benefits\ for\ supporters|broomball\ ticket\ benefit\ field|broomball\ ticket\ benefits\ field|broomball\ ticket\ benefit\ court|broomball\ ticket\ benefits\ court|broomball\ ticket\ benefit\ pitch|broomball\ ticket\ benefits\ pitch|broomball\ ticket\ benefit\ rink|broomball\ ticket\ benefits\ rink|broomball\ ticket\ benefit\ pool|broomball\ ticket\ benefits\ pool|broomball\ ticket\ benefit\ track|broomball\ ticket\ benefits\ track|broomball\ ticket\ benefit\ trail|broomball\ ticket\ benefits\ trail|broomball\ ticket\ benefit\ beach|broomball\ ticket\ benefits\ beach|broomball\ ticket\ benefit\ \$5500|broomball\ ticket\ benefits\ \$5500|broomball\ ticket\ benefit\ worth\ \$5500|broomball\ ticket\ benefits\ worth\ \$5500|broomball\ ticket\ benefit\ up\ to\ \$5500|broomball\ ticket\ benefits\ up\ to\ \$5500|broomball\ ticket\ benefit\ \$1025|broomball\ ticket\ benefits\ \$1025|broomball\ ticket\ benefit\ \$1075|broomball\ ticket\ benefits\ \$1075|broomball\ ticket\ benefit\ each\ season|broomball\ ticket\ benefits\ each\ season|broomball\ ticket\ benefit\ per\ season|broomball\ ticket\ benefits\ per\ season|broomball\ ticket\ benefit\ every\ term|broomball\ ticket\ benefits\ every\ term|broomball\ ticket\ benefit\ each\ term|broomball\ ticket\ benefits\ each\ term|broomball\ ticket\ benefit\ per\ term|broomball\ ticket\ benefits\ per\ term|join\ broomball\ ticket\ benefit|join\ broomball\ ticket\ benefits|try\ broomball\ ticket\ benefit|try\ broomball\ ticket\ benefits|book\ broomball\ ticket\ benefit|book\ broomball\ ticket\ benefits|reserve\ broomball\ ticket\ benefit|reserve\ broomball\ ticket\ benefits|schedule\ broomball\ ticket\ benefit|schedule\ broomball\ ticket\ benefits|attend\ broomball\ ticket\ benefit|attend\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ \&\ prizes|broomball\ ticket\ benefits\ \&\ prizes|broomball\ ticket\ benefit\ \+\ prizes|broomball\ ticket\ benefits\ \+\ prizes|broomball\ ticket\ benefit\ \&\ gifts|broomball\ ticket\ benefits\ \&\ gifts|broomball\ ticket\ benefit\ \+\ gifts|broomball\ ticket\ benefits\ \+\ gifts|broomball\ ticket\ benefit\ \&\ treats|broomball\ ticket\ benefits\ \&\ treats|broomball\ ticket\ benefit\ \+\ treats|broomball\ ticket\ benefits\ \+\ treats|〔broomball\ ticket\ benefit〕|〔broomball\ ticket\ benefits〕|『broomball\ ticket\ benefit』|『broomball\ ticket\ benefits』|broomball\ ticket\ benefit_|broomball\ ticket\ benefits_|broomball\ ticket\ benefit>|broomball\ ticket\ benefits>|our\ weekly\ broomball\ ticket\ benefit|our\ weekly\ broomball\ ticket\ benefits|our\ monthly\ broomball\ ticket\ benefit|our\ monthly\ broomball\ ticket\ benefits|broomball\ ticket\ benefits\ of\ \$75|weekly\ broomball\ ticket\ benefits\ package|broomball\ ticket\ benefit\ for\ casual\ staff|broomball\ ticket\ benefits\ for\ casual\ staff|broomball\ ticket\ benefit\ for\ agency\ staff|broomball\ ticket\ benefits\ for\ agency\ staff|broomball\ ticket\ benefit\ for\ associates|broomball\ ticket\ benefits\ for\ associates|broomball\ ticket\ benefit\ for\ consultants|broomball\ ticket\ benefits\ for\ consultants|broomball\ ticket\ benefit\ for\ bar\ staff|broomball\ ticket\ benefits\ for\ bar\ staff|broomball\ ticket\ benefit\ for\ leadership|broomball\ ticket\ benefits\ for\ leadership|broomball\ ticket\ benefit\ for\ supervisors|broomball\ ticket\ benefits\ for\ supervisors|broomball\ ticket\ benefit\ of\ 200\ dollars|broomball\ ticket\ benefits\ of\ 200\ dollars|broomball\ ticket\ benefit\ for\ employees\ only|broomball\ ticket\ benefits\ for\ employees\ only|broomball\ ticket\ benefit\ up\ to\ \$50|broomball\ ticket\ benefits\ up\ to\ \$50|broomball\ ticket\ benefit\ \$50|broomball\ ticket\ benefits\ \$50|broomball\ ticket\ benefit\ \-\ free|broomball\ ticket\ benefits\ \-\ free|broomball\ ticket\ benefit\ starting\ now|broomball\ ticket\ benefits\ starting\ now|unlimited\ broomball\ ticket\ benefit|unlimited\ broomball\ ticket\ benefits|unlimited\ broomball\ ticket\ benefit\ program|full\ broomball\ ticket\ benefit|full\ broomball\ ticket\ benefits|full\ broomball\ ticket\ benefit\ program|comprehensive\ broomball\ ticket\ benefit|comprehensive\ broomball\ ticket\ benefits|comprehensive\ broomball\ ticket\ benefit\ program|onsite\ broomball\ ticket\ benefit|onsite\ broomball\ ticket\ benefits|onsite\ broomball\ ticket\ benefit\ program|on\-site\ broomball\ ticket\ benefit|on\-site\ broomball\ ticket\ benefits|on\-site\ broomball\ ticket\ benefit\ program|broomball\ ticket\ benefit\ programme|broomball\ ticket\ benefits\ programme|broomball\ ticket\ benefit\ programmes|broomball\ ticket\ benefit\ \(annual\)|broomball\ ticket\ benefits\ \(annual\)|broomball\ ticket\ benefit\ covered|broomball\ ticket\ benefits\ covered|broomball\ ticket\ benefit\ upon\ joining|broomball\ ticket\ benefits\ upon\ joining|broomball\ ticket\ benefit\ on\ joining|broomball\ ticket\ benefit\ when\ you\ join|broomball\ ticket\ benefit\ program:|broomball\ ticket\ benefit\ program\?|broomball\ ticket\ benefits\ program:|\*\*broomball\ ticket\ benefit\ program\*\*|\*broomball\ ticket\ benefit\ program\*|broomball\ ticket\ benefit\ deals|broomball\ ticket\ benefit\ offers|broomball\ ticket\ benefits\ deals|broomball\ ticket\ benefits\ offers|broomball\ ticket\ benefit\ included\?|broomball\ ticket\ benefits\ included\?|broomball\ ticket\ benefit\ guaranteed|broomball\ ticket\ benefits\ guaranteed|broomball\ ticket\ benefit\ on\ us|broomball\ ticket\ benefits\ on\ us|broomball\ ticket\ benefit\ too|broomball\ ticket\ benefits\ too|broomball\ ticket\ benefit\ in\ pay|broomball\ ticket\ benefits\ in\ pay|broomball\ ticket\ benefit\ \(level\ 2\)|broomball\ ticket\ benefits\ \(level\ 2\)|broomball\ ticket\ benefit\ level\ 2|broomball\ ticket\ benefits\ level\ 2|broomball\ ticket\ benefit\ \(level\ 3\)|broomball\ ticket\ benefit\ level\ 3|broomball\ ticket\ benefit\ \(optional\)|broomball\ ticket\ benefits\ \(optional\)|broomball\ ticket\ benefit\ \(voluntary\)|broomball\ ticket\ benefits\ \(voluntary\)|broomball\ ticket\ benefit\ \(elective\)|broomball\ ticket\ benefits\ \(elective\)|broomball\ ticket\ benefit\ \(extra\)|broomball\ ticket\ benefits\ \(extra\)|broomball\ ticket\ benefit\ \(bonus\)|broomball\ ticket\ benefits\ \(bonus\)|broomball\ ticket\ benefit\ \(additional\)|broomball\ ticket\ benefits\ \(additional\)|broomball\ ticket\ benefit\ \(available\)|broomball\ ticket\ benefits\ \(available\)|broomball\ ticket\ benefit\ \(offered\)|broomball\ ticket\ benefits\ \(offered\)|broomball\ ticket\ benefit\ \(provided\)|broomball\ ticket\ benefits\ \(provided\)|broomball\ ticket\ benefit\ \(complimentary\)|broomball\ ticket\ benefits\ \(complimentary\)|broomball\ ticket\ benefit\ \(free\ of\ charge\)|broomball\ ticket\ benefits\ \(free\ of\ charge\)|broomball\ ticket\ benefit\ \(at\ no\ cost\)|broomball\ ticket\ benefits\ \(at\ no\ cost\)|broomball\ ticket\ benefit\ \(where\ applicable\)|broomball\ ticket\ benefits\ \(where\ applicable\)|broomball\ ticket\ benefit\ \(subject\ to\ availability\)|broomball\ ticket\ benefits\ \(subject\ to\ availability\)|broomball\ ticket\ benefit\ \(terms\ apply\)|broomball\ ticket\ benefits\ \(terms\ apply\)|broomball\ ticket\ benefit\ optional|broomball\ ticket\ benefits\ optional|optional\ broomball\ ticket\ benefit|optional\ broomball\ ticket\ benefits|broomball\ ticket\ optional\ benefit|broomball\ ticket\ optional\ benefits|broomball\ ticket\ benefit\ as\ an\ extra|broomball\ ticket\ benefits\ as\ an\ extra|broomball\ ticket\ benefit\ as\ a\ bonus|broomball\ ticket\ benefits\ as\ a\ bonus|broomball\ ticket\ benefit\ where\ applicable|broomball\ ticket\ benefits\ where\ applicable|broomball\ ticket\ benefit\ subject\ to\ availability|broomball\ ticket\ benefits\ subject\ to\ availability|broomball\ ticket\ benefit\ terms\ apply|broomball\ ticket\ benefits\ terms\ apply|broomball\ ticket\ benefit\ at\ no\ extra\ cost|broomball\ ticket\ benefits\ at\ no\ extra\ cost|broomball\ ticket\ benefit\ free\ of\ charge|broomball\ ticket\ benefits\ free\ of\ charge|broomball\ ticket\ benefit\ at\ no\ charge|broomball\ ticket\ benefits\ at\ no\ charge|broomball\ ticket\ benefit\ as\ part\ of\ compensation|broomball\ ticket\ benefits\ as\ part\ of\ compensation|broomball\ ticket\ benefit\ available\ now|broomball\ ticket\ benefits\ available\ now|broomball\ ticket\ benefit\ to\ employees|broomball\ ticket\ benefits\ to\ employees|broomball\ ticket\ benefit\ offering|broomball\ ticket\ benefits\ offering|broomball\ ticket\ benefit\ as\ well|broomball\ ticket\ benefits\ as\ well|broomball\ ticket\ benefit\ daily|broomball\ ticket\ benefits\ daily|broomball\ ticket\ benefit\ at\ work|broomball\ ticket\ benefits\ at\ work|broomball\ ticket\ benefit\ on\ site|broomball\ ticket\ benefits\ on\ site|broomball\ ticket\ benefit\ program\ at\ work|broomball\ ticket\ benefit\ program\ on\ site|broomball\ ticket\ benefit—included|broomball\ ticket\ benefits—included|broomball\ ticket\ benefit\ \&\ program|broomball\ ticket\ benefits\ \&\ program|broomball\ ticket\ benefit\ \(no\ cost\)|broomball\ ticket\ benefits\ \(no\ cost\)|broomball\ ticket\ benefit\ for\ the\ season|broomball\ ticket\ benefits\ for\ the\ season|broomball\ ticket\ benefit\ annual|broomball\ ticket\ benefits\ annual|eligible\ for\ broomball\ ticket\ benefit|eligible\ for\ broomball\ ticket\ benefits|broomball\ ticket\ benefit\ eligible|broomball\ ticket\ benefits\ eligible|free\ broomball\ ticket\ benefit\ \(optional\)|free\ broomball\ ticket\ benefits\ \(optional\)|broomball\ ticket\ benefit\ \(perk\)|broomball\ ticket\ benefits\ \(perk\)|broomball\ ticket\ benefit\ \(yearly\)|broomball\ ticket\ benefits\ \(yearly\)|broomball\ ticket\ benefit\ \(seasonal\)|broomball\ ticket\ benefits\ \(seasonal\)|broomball\ ticket\ benefit\ \(unlimited\)|broomball\ ticket\ benefits\ \(unlimited\)|broomball\ ticket\ benefit\ \(for\ all\)|broomball\ ticket\ benefits\ \(for\ all\)|broomball\ ticket\ benefit\ \(season\)|broomball\ ticket\ benefits\ \(season\)|broomball\ ticket\ benefit\ for\ cousin|broomball\ ticket\ benefits\ for\ cousin|broomball\ ticket\ benefit\ for\ son|broomball\ ticket\ benefits\ for\ son|broomball\ ticket\ benefit\ for\ daughter|broomball\ ticket\ benefits\ for\ daughter|broomball\ ticket\ benefit\ for\ brother|broomball\ ticket\ benefits\ for\ brother|broomball\ ticket\ benefit\ for\ sister|broomball\ ticket\ benefits\ for\ sister|broomball\ ticket\ benefit\ for\ husband|broomball\ ticket\ benefits\ for\ husband|broomball\ ticket\ benefit\ for\ wife|broomball\ ticket\ benefits\ for\ wife|broomball\ ticket\ benefit\ for\ niece|broomball\ ticket\ benefits\ for\ niece|broomball\ ticket\ benefit\ for\ nephew|broomball\ ticket\ benefits\ for\ nephew|broomball\ ticket\ benefit\ for\ uncle|broomball\ ticket\ benefits\ for\ uncle|broomball\ ticket\ benefit\ for\ aunt|broomball\ ticket\ benefits\ for\ aunt|broomball\ ticket\ benefit\ for\ grandchild|broomball\ ticket\ benefits\ for\ grandchild|broomball\ ticket\ benefit\ for\ sibling|broomball\ ticket\ benefits\ for\ sibling|broomball\ ticket\ benefit\ for\ parent|broomball\ ticket\ benefits\ for\ parent|broomball\ ticket\ benefit\ for\ mother|broomball\ ticket\ benefits\ for\ mother|broomball\ ticket\ benefit\ for\ father|broomball\ ticket\ benefits\ for\ father|broomball\ ticket\ benefit\ for\ child|broomball\ ticket\ benefits\ for\ child|broomball\ ticket\ benefit\ for\ spouse|broomball\ ticket\ benefits\ for\ spouse|broomball\ ticket\ benefit\ for\ partner|broomball\ ticket\ benefits\ for\ partner|broomball\ ticket\ benefit\ for\ dependent|broomball\ ticket\ benefits\ for\ dependent|broomball\ ticket\ benefit\ for\ retiree|broomball\ ticket\ benefits\ for\ retiree|broomball\ ticket\ benefit\ for\ veteran|broomball\ ticket\ benefits\ for\ veteran|broomball\ ticket\ benefit\ for\ senior|broomball\ ticket\ benefits\ for\ senior|broomball\ ticket\ benefit\ for\ grandparent|broomball\ ticket\ benefits\ for\ grandparent|broomball\ ticket\ benefit\ for\ toddler|broomball\ ticket\ benefits\ for\ toddler|broomball\ ticket\ benefit\ for\ infant|broomball\ ticket\ benefits\ for\ infant|broomball\ ticket\ benefit\ for\ baby|broomball\ ticket\ benefits\ for\ baby|broomball\ ticket\ benefit\ for\ teen|broomball\ ticket\ benefits\ for\ teen|broomball\ ticket\ benefit\ for\ teenager|broomball\ ticket\ benefits\ for\ teenager|broomball\ ticket\ benefit\ for\ adult|broomball\ ticket\ benefits\ for\ adult|broomball\ ticket\ benefit\ for\ woman|broomball\ ticket\ benefits\ for\ woman|broomball\ ticket\ benefit\ for\ man|broomball\ ticket\ benefits\ for\ man|broomball\ ticket\ benefit\ for\ girl|broomball\ ticket\ benefits\ for\ girl|broomball\ ticket\ benefit\ for\ boy|broomball\ ticket\ benefits\ for\ boy)[.!)]?$/.test(x));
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
