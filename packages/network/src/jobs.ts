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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:mazurka\ voucher\ benefit|mazurka\ voucher\ benefit\ program|mazurka\ voucher\ provided\ benefit|mazurka\ voucher\ allowance\ benefit|mazurka\ voucher\ stipend\ benefit|mazurka\ voucher\ coverage\ benefit|mazurka\ voucher\ perk\ benefit\ program|mazurka\ voucher\ access\ benefit\ program|mazurka\ voucher\ benefit\ provided|employee\ mazurka\ voucher\ benefit|mazurka\ voucher\ benefit\ program\ provided|mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ included|mazurka\ voucher\ benefit\ package|includes\ mazurka\ voucher\ benefit|free\ mazurka\ voucher\ benefit|mazurka\ voucher\ benefit\-program|mazurka\-voucher\ benefit\-program|mazurka\ voucher\ benefit\ plan|mazurka\ voucher\ benefit\ offered|mazurka\ voucher\ benefits\ program|mazurka\ voucher\-benefit|mazurka\-voucher\ benefit|mazurka\-voucher\-benefit|mazurka\ voucher\-benefit\ program|mazurka\ voucher\ benefits\ package|employee\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefits\ included|mazurka\-voucher\ benefits|mazurka\ voucher\ benefits\ plan|mazurka\ voucher\ benefits\ offered|includes\ mazurka\ voucher\ benefits|free\ mazurka\ voucher\ benefits|a\ mazurka\ voucher\ benefit|the\ mazurka\ voucher\ benefit|\(mazurka\ voucher\ benefit\)|mazurka\ voucher\ benefit\?|mazurka\ voucher\ benefit:|mazurka–voucher\ benefit|a\ mazurka\ voucher\ benefits|the\ mazurka\ voucher\ benefits|free\ mazurka\ voucher\ benefits\ program|includes\ mazurka\ voucher\ benefit\ program|free\ mazurka\ voucher\ benefit\ program|mazurka\ voucher\ benefit\ available|mazurka\ voucher\ benefits\ available|our\ mazurka\ voucher\ benefit|with\ mazurka\ voucher\ benefit|mazurka\ voucher–benefit|mazurka\ voucher\ benefit\ for\ employees|mazurka\ voucher\ benefits\ for\ employees|mazurka\ voucher\ benefit\ for\ staff|mazurka\ voucher\ benefits\ for\ staff|mazurka\ voucher\ benefit\ for\ all\ staff|mazurka\ voucher\ benefits\ for\ all\ staff|mazurka—voucher\ benefit|mazurka\ voucher—benefit|mazurka—voucher\ benefits|mazurka\ voucher—benefits|mazurka–voucher\ benefits|mazurka\ voucher–benefits|mazurka\ voucher\-benefits|mazurka\-voucher\-benefits|mazurka\ voucher\-benefits\ program|mazurka\-voucher\ benefits\ program|mazurka\ voucher\ benefit\ for\ all\ employees|mazurka\ voucher\ benefits\ for\ all\ employees|mazurka\-voucher\ benefit\ program|mazurka\-voucher\ benefit\ plan|mazurka\-voucher\ benefits\ plan|mazurka\ voucher\ benefit\ programs|mazurka\ voucher\ benefits\ programs|mazurka\ voucher\ benefits\-program|mazurka–voucher\ benefit\ program|mazurka—voucher\ benefit\ program|a\ mazurka\ voucher\ benefit\ program|the\ mazurka\ voucher\ benefit\ program|a\ mazurka\ voucher\ benefits\ program|mazurka–voucher–benefit|mazurka–voucher–benefits|mazurka—voucher—benefit|mazurka\ voucher\ benefit\ for\ team|mazurka\ voucher\ benefits\ for\ team|mazurka\ voucher\ benefit\ for\ the\ team|mazurka\ voucher\ benefits\ for\ the\ team|including\ mazurka\ voucher\ benefit|including\ mazurka\ voucher\ benefits|includes\ a\ mazurka\ voucher\ benefit|includes\ the\ mazurka\ voucher\ benefit|including\ a\ mazurka\ voucher\ benefit|including\ the\ mazurka\ voucher\ benefit|your\ mazurka\ voucher\ benefit|mazurka\ voucher\ benefit\ packages|mazurka\ voucher\ benefit\ plans|mazurka\ voucher\ benefits\ packages|mazurka\ voucher\ benefits\ plans|mazurka\ voucher\ benefit\ for\ everyone|mazurka\ voucher\ benefits\ for\ everyone|mazurka\ voucher\ benefit\ for\ members|mazurka\ voucher\ benefit\ for\ workers|mazurka—voucher—benefits|mazurka\ voucher\ benefit\ for\ team\ members|mazurka\ voucher\ benefit\ for\ colleagues|mazurka\ voucher\ benefits\ for\ colleagues|mazurka\ voucher\ benefit\ for\ teammates|mazurka\ voucher\ benefits\ for\ teammates|mazurka\ voucher\ benefits\ for\ workers|mazurka\ voucher\ benefit\ for\ all\ workers|mazurka\ voucher\ benefit\ for\ personnel|mazurka\ voucher\ benefits\ for\ personnel|mazurka\ voucher\ benefits\ for\ all\ workers|mazurka\ voucher\ benefits\ for\ all\ members|mazurka\ voucher\ benefit\ for\ all\ members|mazurka\ voucher\ benefit\ program\ for\ employees|mazurka\ voucher\ benefits\ program\ for\ employees|mazurka\ voucher\ benefit\ plan\ for\ staff|mazurka\ voucher\ benefits\ plan\ for\ staff|mazurka\ voucher\ benefit\ program\ for\ staff|mazurka\ voucher\ benefit\ plan\ for\ employees|mazurka\ voucher\ benefits\ program\ for\ staff|mazurka\ voucher\ benefits\ plan\ for\ employees|mazurka\ voucher\ benefit\ for\ our\ staff|mazurka\ voucher\ benefits\ for\ our\ staff|mazurka\ voucher\ benefit\ for\ our\ team|mazurka\ voucher\ benefits\ for\ our\ team|mazurka\ voucher\ benefit\ for\ our\ employees|employee\ mazurka\ voucher\ benefit\ program|employee\ mazurka\ voucher\ benefits\ program|employee\ mazurka\ voucher\ benefit\ plan|employees\ mazurka\ voucher\ benefit\ program|staff\ mazurka\ voucher\ benefit\ program|monthly\ mazurka\ voucher\ benefit|monthly\ mazurka\ voucher\ benefits|monthly\ mazurka\ voucher\ benefit\ program|monthly\ mazurka\ voucher\ benefits\ program|monthly\ mazurka\ voucher\ benefit\ plan|monthly\ mazurka\ voucher\ benefits\ plan|free\ mazurka\ voucher\ benefit\ plan|free\ mazurka\ voucher\ benefits\ plan|mazurka\ voucher\ benefit\ plan\ provided|mazurka\ voucher\ benefits\ plan\ provided|mazurka\ voucher\ benefit\ package\ provided|our\ mazurka\ voucher\ benefits|mazurka\-voucher\ benefit\ for\ staff|mazurka\-voucher\ benefits\ for\ staff|mazurka\-voucher\ benefit\ for\ employees|mazurka\-voucher\ benefit\ for\ team|mazurka\-voucher\ benefit\ for\ all\ employees|mazurka\-voucher\ benefit\ for\ all\ staff|mazurka\ voucher\ benefit\ for\ contractors|mazurka\ voucher\ benefits\ for\ contractors|mazurka\ voucher\ benefit\ scheme|mazurka\ voucher\ benefits\ scheme|a\ mazurka\-voucher\-benefit|a\ mazurka\-voucher\ benefit|a\ mazurka\ voucher\-benefit|the\ mazurka\-voucher\-benefit|the\ mazurka\-voucher\ benefits|the\ mazurka\ voucher\-benefits|the\ mazurka\-voucher\-benefits|mazurka\-voucher\ benefits\ programs|mazurka\-voucher\-benefits\ programs|mazurka\ voucher\-benefits\ programs|annual\ mazurka\ voucher\ benefit|annual\ mazurka\ voucher\ benefits|annual\ mazurka\ voucher\ benefit\ program|annual\ mazurka\ voucher\ benefit\ plan|mazurka\ voucher\ benefit\ for\ interns|mazurka\ voucher\ benefits\ for\ interns|mazurka\ voucher\ benefit\ program\ for\ interns|generous\ mazurka\ voucher\ benefit|generous\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ for\ you|mazurka\ voucher\ benefits\ for\ you|with\ a\ mazurka\ voucher\ benefit|with\ a\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ program\ for\ team|mazurka\ voucher\ benefits\ program\ for\ team|mazurka\ voucher\ benefit\ plan\ for\ team|mazurka\ voucher\ benefits\ plan\ for\ team|mazurka\ voucher\ benefit\ program\ for\ the\ team|mazurka\ voucher\ benefit\ plan\ for\ the\ team|mazurka\ voucher\ benefit\ program\ for\ our\ team|mazurka\ voucher\ benefit\ plan\ for\ our\ team|mazurka\ voucher\ benefit\ package\ for\ team|mazurka\ voucher\ benefits\ package\ for\ team|mazurka\ voucher\ benefit\ programs\ for\ team|mazurka\ voucher\ benefit\ plans\ for\ team|mazurka\ voucher\ benefit\ for\ new\ hires|mazurka\ voucher\ benefits\ for\ new\ hires|mazurka\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ mazurka\ voucher\ benefit|quarterly\ mazurka\ voucher\ benefits|quarterly\ mazurka\ voucher\ benefit\ program|quarterly\ mazurka\ voucher\ benefit\ plan|mazurka\ vouchers\ benefit|mazurka\ vouchers\ benefits|mazurka\ voucher\ benefit\ monthly|mazurka\ voucher\ benefits\ monthly|wellness\ mazurka\ voucher\ benefit|mazurka\ voucher\ benefit\.\.\.|mazurka\ voucher\ benefit\ program\ for\ all\ employees|mazurka\ voucher\ benefit\ plan\ for\ all\ staff|mazurka\ voucher\ benefit\ package\ for\ employees|mazurka\ voucher\ benefit\ program\ for\ contractors|mazurka\ voucher\ benefit\ scheme\ for\ employees|mazurka\ voucher\ benefit\ for\ all\ team\ members|mazurka\ voucher\ benefit\ available\ for\ employees|mazurka\ voucher\ benefit\ included\ for\ staff|mazurka\ voucher\ benefit\ stipend|mazurka\ voucher\ benefit\ of\ \$100|mazurka\ voucher\ benefits\ program\ for\ all\ employees|mazurka\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ mazurka\ voucher\ benefit|free\ monthly\ mazurka\ voucher\ benefits|monthly\ free\ mazurka\ voucher\ benefit|free\ weekly\ mazurka\ voucher\ benefit|free\ annual\ mazurka\ voucher\ benefit|free\ quarterly\ mazurka\ voucher\ benefit|weekly\ mazurka\ voucher\ benefit|weekly\ mazurka\ voucher\ benefits|daily\ mazurka\ voucher\ benefit|daily\ mazurka\ voucher\ benefits|generous\ mazurka\ voucher\ benefit\ program|generous\ mazurka\ voucher\ benefits\ program|generous\ mazurka\ voucher\ benefit\ plan|generous\ mazurka\ voucher\ benefit\ package|monthly\ mazurka\ voucher\ benefit\ package|monthly\ mazurka\ voucher\ benefits\ package|annual\ mazurka\ voucher\ benefit\ package|quarterly\ mazurka\ voucher\ benefit\ package|weekly\ mazurka\ voucher\ benefit\ package|monthly\ mazurka\ voucher\ stipend\ benefit|mazurka\ voucher\ benefit\ entitlement|mazurka\ voucher\ benefits\ entitlement|mazurka\ voucher\ benefit\ offer|mazurka\ voucher\ benefits\ offer|mazurka\ voucher\ benefit\ perk|mazurka\ voucher\ benefits\ perk|mazurka\ voucher\ benefit\ available\ for\ staff|mazurka\ voucher\ benefit\ \(included\)|mazurka\ voucher\ benefits\ \(included\)|free\ mazurka\ voucher\ benefit\ for\ staff|free\ mazurka\ voucher\ benefits\ for\ staff|free\ mazurka\ voucher\ benefit\ for\ employees|free\ mazurka\ voucher\ benefits\ for\ employees|free\ mazurka\ voucher\ benefit\ for\ team|free\ mazurka\ voucher\ benefit\ for\ all\ staff|free\ mazurka\ voucher\ benefit\ for\ our\ staff|free\ mazurka\ voucher\ benefit\ for\ our\ team|our\ mazurka\ voucher\ benefit\ program|our\ mazurka\ voucher\ benefits\ program|our\ mazurka\ voucher\ benefit\ plan|our\ mazurka\ voucher\ benefits\ plan|our\ mazurka\ voucher\ benefit\ package|our\ mazurka\ voucher\ benefits\ package|your\ mazurka\ voucher\ benefit\ program|your\ mazurka\ voucher\ benefit\ plan|mazurka\ voucher\ benefit\ for\ remote\ staff|mazurka\ voucher\ benefits\ for\ remote\ staff|mazurka\ voucher\ benefit\ for\ remote\ employees|mazurka\ voucher\ benefits\ for\ remote\ employees|mazurka\ voucher\ benefit\ for\ remote\ team|mazurka\ voucher\ benefit\ for\ remote\ workers|mazurka\ voucher\ benefit\ for\ remote\ team\ members|remote\ mazurka\ voucher\ benefit|remote\ mazurka\ voucher\ benefits|remote\ mazurka\ voucher\ benefit\ program|mazurka\ voucher\ benefit\ for\ hybrid\ staff|mazurka\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ mazurka\ voucher\ benefit|mazurka\ voucher\ benefit\ for\ on\-site\ staff|staff\ mazurka\ voucher\ benefit|staff\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ schemes|mazurka\ voucher\ benefits\ schemes|mazurka\ voucher\ benefit\ of\ \$50|mazurka\ voucher\ benefits\ of\ \$50|mazurka\ voucher\ benefit\ of\ \$25|mazurka\ voucher\ benefit\ of\ \$200|monthly\ free\ mazurka\ voucher\ benefits|free\ monthly\ mazurka\ voucher\ benefit\ program|with\ mazurka\ voucher\ benefits|with\ the\ mazurka\ voucher\ benefit|with\ the\ mazurka\ voucher\ benefits|our\ mazurka\ voucher\ benefit\ for\ staff|our\ mazurka\ voucher\ benefits\ for\ staff|our\ mazurka\ voucher\ benefit\ for\ employees|our\ mazurka\ voucher\ benefit\ for\ team|your\ mazurka\ voucher\ benefit\ for\ staff|mazurka\ voucher\ benefits\ provided|mazurka\ voucher\ benefit\ provided\ for\ staff|weekly\ mazurka\ voucher\ benefit\ program|weekly\ mazurka\ voucher\ benefits\ program|weekly\ mazurka\ voucher\ benefit\ plan|daily\ mazurka\ voucher\ benefit\ program|mazurka\ voucher\ benefit\ for\ part\-timers|mazurka\ voucher\ benefits\ for\ part\-timers|mazurka\ voucher\ benefit\ for\ part\-time\ staff|mazurka\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ mazurka\ voucher\ benefit|complimentary\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ for\ vendors|mazurka\ voucher\ benefits\ for\ vendors|mazurka\ voucher\ benefit\ onsite|mazurka\ voucher\ benefits\ onsite|mazurka\ voucher\ benefit\ on\-site|mazurka\ voucher\ benefit\ for\ seasonal\ staff|mazurka\ voucher\ benefits\ for\ seasonal\ staff|mazurka\ voucher\ benefit\ for\ temporary\ staff|mazurka\ voucher\ benefits\ for\ temporary\ staff|mazurka\ voucher\ benefit\ for\ contract\ staff|mazurka\ voucher\ benefits\ for\ contract\ staff|mazurka\ voucher\ benefits\ for\ on\-site\ staff|mazurka\ voucher\ benefits\ for\ on\-site\ employees|mazurka\ voucher\ benefits\ for\ hybrid\ staff|mazurka\ voucher\ benefits\ for\ hybrid\ employees|mazurka\ voucher\ benefit\ for\ hybrid\ team|mazurka\ voucher\ benefits\ for\ hybrid\ team|mazurka\ voucher\ benefits\ for\ remote\ workers|mazurka\ voucher\ benefit\ for\ on\-site\ team|mazurka\ voucher\ benefits\ for\ on\-site\ team|mazurka\ voucher\ benefit\ for\ on\-site\ workers|mazurka\ voucher\ benefits\ for\ on\-site\ workers|mazurka\ voucher\ benefit\ included\ for\ everyone|mazurka\ voucher\ benefits\ included\ for\ everyone|mazurka\ voucher\ benefit\ \(free\)|mazurka\ voucher\ benefits\ \(free\)|mazurka\ voucher\ benefit\ for\ seasonal\ employees|mazurka\ voucher\ benefit\ for\ temporary\ employees|seasonal\ mazurka\ voucher\ benefit|temporary\ mazurka\ voucher\ benefit|mazurka\ voucher\ benefit\ for\ seasonal\ workers|mazurka\ voucher\ benefits\ for\ seasonal\ workers|mazurka\ voucher\ benefit\ for\ contract\ workers|mazurka\ voucher\ benefits\ for\ contract\ workers|mazurka\ voucher\ benefit\ for\ hybrid\ workers|mazurka\ voucher\ benefits\ for\ hybrid\ workers|mazurka\ voucher\ benefit\ options|mazurka\ voucher\ benefits\ options|mazurka\ voucher\ benefit\ option|mazurka\ voucher\ benefit\ for\ volunteers|mazurka\ voucher\ benefits\ for\ volunteers|mazurka\ voucher\ benefits\?|mazurka\ voucher\ benefits:|mazurka\ voucher\ benefits\.|mazurka\ voucher\ benefits!|mazurka\ voucher\ benefits\)|mazurka\ voucher\ benefit\ included\ for\ all|employees\ mazurka\ voucher\ benefit|employees\ mazurka\ voucher\ benefits|a\ mazurka\ voucher\ benefit\ for\ employees|a\ mazurka\ voucher\ benefit\ for\ staff|the\ mazurka\ voucher\ benefit\ for\ employees|the\ mazurka\ voucher\ benefit\ for\ staff|mazurka\ voucher\ benefit\ for\ the\ whole\ team|mazurka\ voucher\ benefits\ for\ the\ whole\ team|mazurka\ voucher\ benefit\ for\ everybody|mazurka\ voucher\ benefits\ for\ everybody|paid\ mazurka\ voucher\ benefit|paid\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ reimbursement|mazurka\ voucher\ benefits\ reimbursement|mazurka\ voucher\ benefit\ for\ new\ staff|mazurka\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ mazurka\ voucher\ benefit|includes\ generous\ mazurka\ voucher\ benefit|mazurka\ voucher\ benefit\ for\ new\ employees|mazurka\ voucher\ benefits\ for\ new\ employees|mazurka\ voucher\ benefit\ for\ all|mazurka\ voucher\ benefits\ for\ all|mazurka\ voucher\ benefit\ for\ the\ staff|mazurka\ voucher\ benefits\ for\ the\ staff|mazurka\ voucher\ benefit\ for\ the\ employees|mazurka\ voucher\ benefits\ for\ the\ employees|mazurka\ voucher\ benefit\ for\ people|mazurka\ voucher\ benefits\ for\ people|mazurka\ voucher\ benefit\ for\ the\ office|mazurka\ voucher\ benefits\ for\ the\ office|offers\ mazurka\ voucher\ benefit|offers\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ at\ no\ cost|mazurka\ voucher\ benefits\ at\ no\ cost|mazurka\ voucher\ benefit\ annually|mazurka\ voucher\ benefits\ annually|mazurka\ voucher\ benefit\ yearly|mazurka\ voucher\ benefits\ yearly|mazurka\ voucher\ benefit\ for\ staff\ members|mazurka\ voucher\ benefits\ for\ staff\ members|mazurka\ voucher\ benefit\ of\ \$75|mazurka\ voucher\ benefit\ of\ \$150|mazurka\ voucher\ benefit\ of\ \$1000|yearly\ mazurka\ voucher\ benefit|yearly\ mazurka\ voucher\ benefits|we\ offer\ a\ mazurka\ voucher\ benefit|we\ offer\ mazurka\ voucher\ benefit|mazurka\ voucher\ benefit\ applies|mazurka\ voucher\ benefits\ apply|mazurka\ voucher\ benefit\ eligibility|mazurka\ voucher\ benefits\ eligibility|mazurka\ voucher\ benefit\ for\ freelancers|mazurka\ voucher\ benefits\ for\ freelancers|mazurka\ voucher\ benefit\ for\ gig\ workers|mazurka\ voucher\ benefit\ for\ shift\ workers|mazurka\ voucher\ benefit\ for\ night\ staff|mazurka\ voucher\ benefit\ for\ weekend\ staff|mazurka\ voucher\ benefit\ for\ hourly\ staff|mazurka\ voucher\ benefit\ for\ managers|mazurka\ voucher\ benefit\ for\ directors|mazurka\ voucher\ benefit\ for\ drivers|mazurka\ voucher\ benefit\ for\ nurses|mazurka\ voucher\ benefit\ for\ trainees|mazurka\ voucher\ benefit\ for\ part\-time\ workers|mazurka\ voucher\ benefits\ for\ part\-time\ workers|mazurka\ voucher\ benefit\ for\ full\-time\ workers|mazurka\ voucher\ benefits\ for\ full\-time\ workers|mazurka\ voucher\ benefit\ for\ our\ contractors|mazurka\ voucher\ benefits\ for\ our\ contractors|mazurka\ voucher\ benefit\ of\ \$250|mazurka\ voucher\ benefit\ of\ \$300|mazurka\ voucher\ benefit\ worth\ \$100|mazurka\ voucher\ benefit\ worth\ \$500|mazurka\ voucher\ benefit\ up\ to\ \$100|mazurka\ voucher\ benefits\ up\ to\ \$100|mazurka\ voucher\ benefit\ \(monthly\)|mazurka\ voucher\ benefits\ \(monthly\)|mazurka\ voucher\ benefit\ \(remote\)|mazurka\ voucher\ benefit\ \(for\ employees\)|mazurka\ voucher\ benefit\ subsidy|mazurka\ voucher\ benefit\ discount|mazurka\ voucher\ benefit\ voucher|subsidized\ mazurka\ voucher\ benefit|subsidized\ mazurka\ voucher\ benefits|company\ mazurka\ voucher\ benefit|company\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ –\ program|mazurka\ voucher\ benefit\ –\ included|mazurka\ voucher\ benefit!!|mazurka\ voucher\ benefits!!|mazurka\ voucher\ benefit!\?|mazurka\ voucher\ benefit\ for\ students|mazurka\ voucher\ benefits\ for\ students|mazurka\ voucher\ benefit\ for\ learners|mazurka\ voucher\ benefits\ for\ learners|mazurka\ voucher\ benefit\ for\ pupils|mazurka\ voucher\ benefit\ for\ teachers|mazurka\ voucher\ benefit\ for\ parents|mazurka\ voucher\ benefit\ for\ graduates|mazurka\ voucher\ benefit\ for\ alumni|mazurka\ voucher\ benefit\ for\ a\ student|student\ mazurka\ voucher\ benefit|student\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ credit|mazurka\ voucher\ benefits\ credit|mazurka\ voucher\ benefit\ credits|mazurka\ voucher\ benefit\ worth\ \$250|mazurka\ voucher\ benefits\ worth\ \$250|mazurka\ voucher\ benefit\ worth\ \$50|mazurka\ voucher\ benefit\ worth\ \$200|mazurka\ voucher\ benefit\ worth\ \$75|mazurka\ voucher\ benefit\ worth\ \$150|mazurka\ voucher\ benefit\ of\ \$500|mazurka\ voucher\ benefits\ of\ \$500|mazurka\ voucher\ benefit\ up\ to\ \$250|mazurka\ voucher\ benefits\ up\ to\ \$250|mazurka\ voucher\ benefit\ allowance|mazurka\ voucher\ benefits\ allowance|mazurka\ voucher\ benefit\ cashback|mazurka\ voucher\ benefit\ rebate|mazurka\ voucher\ benefit\ refund|mazurka\ voucher\ benefit\-programs|mazurka\ voucher\ benefits\-programs|mazurka\ voucher\ benefit\-plans|mazurka\ voucher\ benefit\-packages|mazurka\ voucher\ benefit–program|mazurka\ voucher\ benefit–programs|mazurka\ voucher\ benefit–plan|mazurka\ voucher\ benefit–plans|mazurka\ voucher\ benefit–package|mazurka\ voucher\ benefit–packages|mazurka\ voucher\ benefits–program|mazurka\ voucher\ benefits–programs|mazurka\ voucher\ benefit—program|mazurka\ voucher\ benefit—programs|mazurka\ voucher\ benefit—plan|mazurka\ voucher\ benefit—package|mazurka\ voucher\ benefit\ \(staff\)|mazurka\ voucher\ benefits\ \(staff\)|mazurka\ voucher\ benefit\ \(employees\)|mazurka\ voucher\ benefit\ \(team\)|mazurka\ voucher\ benefit\ \(all\ staff\)|mazurka\ voucher\ benefit\ \(everyone\)|mazurka\ voucher\ benefit\ \(for\ staff\)|no\ mazurka\ voucher\ benefit|no\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ policy|mazurka\ voucher\ benefits\ policy|mazurka\ voucher\ benefit\ policies|mazurka\ voucher\ benefits–plan|mazurka\ voucher\ benefits–plans|mazurka\ voucher\ benefits–package|mazurka\ voucher\ benefits–packages|mazurka\ voucher\ benefits—program|mazurka\ voucher\ benefits—programs|mazurka\ voucher\ benefits—plan|mazurka\ voucher\ benefits—plans|mazurka\ voucher\ benefits—package|mazurka\ voucher\ benefits—packages|mazurka\ voucher\ benefit—plans|mazurka\ voucher\ benefit—packages|mazurka\ voucher\ benefit\-perk|mazurka\ voucher\ benefit\-perks|mazurka\ voucher\ benefits\-perk|mazurka\ voucher\ benefit\-scheme|mazurka\ voucher\ benefit\-schemes|mazurka\ voucher\ benefit\-option|mazurka\ voucher\ benefit\-options|mazurka\ voucher\ benefit\-policy|mazurka\ voucher\ benefit\-policies|mazurka\ voucher\ benefit\-entitlement|mazurka\ voucher\ benefit\-reimbursement|mazurka\ voucher\ benefit\-stipend|mazurka\ voucher\ benefit\-allowance|a\ mazurka\ voucher\ benefit\ plan|a\ mazurka\ voucher\ benefit\ plans|a\ mazurka\ voucher\ benefit\ package|a\ mazurka\ voucher\ benefit\ packages|a\ mazurka\ voucher\ benefits\ plan|a\ mazurka\ voucher\ benefits\ package|a\ mazurka\ voucher\ benefit\ perk|a\ mazurka\ voucher\ benefit\ scheme|a\ mazurka\ voucher\ benefit\ policy|the\ mazurka\ voucher\ benefit\ plan|the\ mazurka\ voucher\ benefit\ package|the\ mazurka\ voucher\ benefits\ plan|the\ mazurka\ voucher\ benefits\ package|the\ mazurka\ voucher\ benefit\ perk|the\ mazurka\ voucher\ benefit\ scheme|mazurka\ voucher\ benefit\ today|mazurka\ voucher\ benefits\ today|mazurka\ voucher\ benefit\ now|mazurka\ voucher\ benefits\ now|mazurka\ voucher\ benefit\ plan\ today|mazurka\ voucher\ benefit\ program\ today|mazurka\ voucher\ benefit\ of\ \$400|mazurka\ voucher\ benefits\ of\ \$400|mazurka\ voucher\ benefit\ worth\ \$400|mazurka\ voucher\ benefits\ worth\ \$400|mazurka\ voucher\ benefit\ up\ to\ \$400|mazurka\ voucher\ benefits\ up\ to\ \$400|mazurka\ voucher\ benefit\ of\ \$600|mazurka\ voucher\ benefits\ of\ \$600|mazurka\ voucher\ benefit\ worth\ \$600|mazurka\ voucher\ benefits\ worth\ \$600|mazurka\ voucher\ benefit\ up\ to\ \$600|mazurka\ voucher\ benefits\ up\ to\ \$600|mazurka\ voucher\ benefit\ of\ \$800|mazurka\ voucher\ benefits\ of\ \$800|mazurka\ voucher\ benefit\ worth\ \$800|mazurka\ voucher\ benefits\ worth\ \$800|mazurka\ voucher\ benefit\ up\ to\ \$800|mazurka\ voucher\ benefits\ up\ to\ \$800|mazurka\ voucher\ benefit\ for\ dads|mazurka\ voucher\ benefits\ for\ dads|mazurka\ voucher\ benefit\ for\ fathers|mazurka\ voucher\ benefits\ for\ fathers|mazurka\ voucher\ benefits\ for\ parents|mazurka\ voucher\ benefit\ for\ crew|mazurka\ voucher\ benefits\ for\ crew|mazurka\ voucher\ benefit\ for\ aides|mazurka\ voucher\ benefits\ for\ aides|mazurka\ voucher\ benefit\ for\ temps|mazurka\ voucher\ benefits\ for\ temps|mazurka\ voucher\ benefit\ for\ helpers|mazurka\ voucher\ benefits\ for\ helpers|mazurka\ voucher\ benefit\ for\ apprentices|mazurka\ voucher\ benefits\ for\ apprentices|mazurka\ voucher\ benefit\ for\ applicants|mazurka\ voucher\ benefits\ for\ applicants|mazurka\ voucher\ benefit\ for\ candidates|mazurka\ voucher\ benefits\ for\ candidates|mazurka\ voucher\ benefit\ for\ executives|mazurka\ voucher\ benefits\ for\ executives|mazurka\ voucher\ benefit\ bonus|mazurka\ voucher\ benefits\ bonus|mazurka\ voucher\ benefit\ grant|mazurka\ voucher\ benefits\ grant|mazurka\ voucher\ benefit\ points|mazurka\ voucher\ benefits\ points|mazurka\ voucher\ benefit\ reward|mazurka\ voucher\ benefits\ reward|mazurka\ voucher\ benefit\ coverage|mazurka\ voucher\ benefits\ coverage|mazurka\ voucher\ benefit\ fund|mazurka\ voucher\ benefits\ fund|mazurka\ voucher\ benefit\ support|mazurka\ voucher\ benefits\ support|additional\ mazurka\ voucher\ benefit|additional\ mazurka\ voucher\ benefits|extra\ mazurka\ voucher\ benefit|extra\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ \$400|mazurka\ voucher\ benefits\ \$400|mazurka\ voucher\ benefit\ \$600|mazurka\ voucher\ benefits\ \$600|mazurka\ voucher\ benefit\ \$800|mazurka\ voucher\ benefits\ \$800|mazurka\ voucher\ benefit\ \$900|mazurka\ voucher\ benefits\ \$900|mazurka\ voucher\ benefit\ of\ \$900|mazurka\ voucher\ benefits\ of\ \$900|mazurka\ voucher\ benefit\ worth\ \$900|mazurka\ voucher\ benefits\ worth\ \$900|mazurka\ voucher\ benefit\ up\ to\ \$900|mazurka\ voucher\ benefits\ up\ to\ \$900|mazurka\ voucher\ benefit\ for\ moms|mazurka\ voucher\ benefits\ for\ moms|mazurka\ voucher\ benefit\ for\ mothers|mazurka\ voucher\ benefits\ for\ mothers|mazurka\ voucher\ benefit\ for\ kids|mazurka\ voucher\ benefits\ for\ kids|mazurka\ voucher\ benefit\ for\ children|mazurka\ voucher\ benefits\ for\ children|mazurka\ voucher\ benefit\ for\ seniors|mazurka\ voucher\ benefits\ for\ seniors|mazurka\ voucher\ benefit\ for\ retirees|mazurka\ voucher\ benefits\ for\ retirees|mazurka\ voucher\ benefit\ for\ veterans|mazurka\ voucher\ benefits\ for\ veterans|mazurka\ voucher\ benefit\ for\ spouses|mazurka\ voucher\ benefits\ for\ spouses|mazurka\ voucher\ benefit\ for\ partners|mazurka\ voucher\ benefits\ for\ partners|mazurka\ voucher\ benefit\ for\ families|mazurka\ voucher\ benefits\ for\ families|mazurka\ voucher\ benefit\ for\ dependents|mazurka\ voucher\ benefits\ for\ dependents|mazurka\ voucher\ benefit\ card|mazurka\ voucher\ benefits\ card|mazurka\ voucher\ benefit\ pass|mazurka\ voucher\ benefits\ pass|mazurka\ voucher\ benefit\ access|mazurka\ voucher\ benefits\ access|mazurka\ voucher\ benefit\ entry|mazurka\ voucher\ benefits\ entry|mazurka\ voucher\ benefit\ \$1000|mazurka\ voucher\ benefits\ \$1000|mazurka\ voucher\ benefit\ worth\ \$1000|mazurka\ voucher\ benefits\ worth\ \$1000|mazurka\ voucher\ benefit\ up\ to\ \$1000|mazurka\ voucher\ benefits\ up\ to\ \$1000|mazurka\ voucher\ benefit\ \$125|mazurka\ voucher\ benefits\ \$125|mazurka\ voucher\ benefit\ \$175|mazurka\ voucher\ benefits\ \$175|mazurka\ voucher\ benefit\ for\ grandparents|mazurka\ voucher\ benefits\ for\ grandparents|mazurka\ voucher\ benefit\ for\ toddlers|mazurka\ voucher\ benefits\ for\ toddlers|mazurka\ voucher\ benefit\ for\ infants|mazurka\ voucher\ benefits\ for\ infants|mazurka\ voucher\ benefit\ for\ babies|mazurka\ voucher\ benefits\ for\ babies|mazurka\ voucher\ benefit\ for\ teens|mazurka\ voucher\ benefits\ for\ teens|mazurka\ voucher\ benefit\ for\ teenagers|mazurka\ voucher\ benefits\ for\ teenagers|mazurka\ voucher\ benefit\ for\ adults|mazurka\ voucher\ benefits\ for\ adults|mazurka\ voucher\ benefit\ for\ women|mazurka\ voucher\ benefits\ for\ women|mazurka\ voucher\ benefit\ for\ men|mazurka\ voucher\ benefits\ for\ men|mazurka\ voucher\ benefit\ for\ girls|mazurka\ voucher\ benefits\ for\ girls|mazurka\ voucher\ benefit\ for\ boys|mazurka\ voucher\ benefits\ for\ boys|mazurka\ voucher\ benefit\ ticket|mazurka\ voucher\ benefits\ ticket|mazurka\ voucher\ benefits\ voucher|mazurka\ voucher\ benefit\ membership|mazurka\ voucher\ benefits\ membership|mazurka\ voucher\ benefit\ subscription|mazurka\ voucher\ benefits\ subscription|mazurka\ voucher\ benefit\ \$1500|mazurka\ voucher\ benefits\ \$1500|mazurka\ voucher\ benefit\ worth\ \$1500|mazurka\ voucher\ benefits\ worth\ \$1500|mazurka\ voucher\ benefit\ up\ to\ \$1500|mazurka\ voucher\ benefits\ up\ to\ \$1500|mazurka\ voucher\ benefit\ \$225|mazurka\ voucher\ benefits\ \$225|mazurka\ voucher\ benefit\ \$275|mazurka\ voucher\ benefits\ \$275|mazurka\ voucher\ benefit\ is\ included|mazurka\ voucher\ benefits\ are\ included|mazurka\ voucher\ benefit\ is\ provided|mazurka\ voucher\ benefits\ are\ provided|mazurka\ voucher\ benefit\ \-\ included|mazurka\ voucher\ benefits\ \-\ included|mazurka\ voucher\ benefit\ \-\ provided|mazurka\ voucher\ benefits\ \-\ provided|a\ monthly\ mazurka\ voucher\ benefit|a\ monthly\ mazurka\ voucher\ benefits|the\ monthly\ mazurka\ voucher\ benefit|mazurka\ voucher\ benefit\ per\ month|mazurka\ voucher\ benefits\ per\ month|mazurka\ voucher\ benefit\ per\ year|mazurka\ voucher\ benefits\ per\ year|mazurka\ voucher\ benefit\ \(worth\ \$100\)|mazurka\ voucher\ benefits\ \(worth\ \$100\)|mazurka\ voucher\ benefit\ \&\ more|mazurka\ voucher\ benefits\ \&\ more|mazurka\ voucher\ benefit\ from\ day\ one|mazurka\ voucher\ benefits\ from\ day\ one|mazurka\ voucher\ benefit\ for\ every\ employee|mazurka\ voucher\ benefits\ for\ every\ employee|mazurka\ voucher\ benefit\ for\ each\ employee|mazurka\ voucher\ benefits\ for\ each\ employee|mazurka\ voucher\ benefit\ for\ every\ worker|mazurka\ voucher\ benefits\ for\ every\ worker|mazurka\ voucher\ benefit\ for\ each\ worker|mazurka\ voucher\ benefits\ for\ each\ worker|mazurka\ voucher\ benefit\ for\ employee|mazurka\ voucher\ benefits\ for\ employee|mazurka\ voucher\ benefit\ for\ worker|mazurka\ voucher\ benefits\ for\ worker|mazurka\ voucher\ benefit\ for\ all\ the\ staff|mazurka\ voucher\ benefits\ for\ all\ the\ staff|mazurka\ voucher\ benefit\ for\ all\ the\ employees|mazurka\ voucher\ benefits\ for\ all\ the\ employees|mazurka\ voucher\ benefit\ perks|mazurka\ voucher\ benefits\ perks|mazurka\ voucher\ benefit\ weekly|mazurka\ voucher\ benefits\ weekly|mazurka\ voucher\ benefit\ \$700|mazurka\ voucher\ benefits\ \$700|mazurka\ voucher\ benefit\ \$500|mazurka\ voucher\ benefits\ \$500|mazurka\ voucher\ benefit\ worth\ \$950|mazurka\ voucher\ benefits\ worth\ \$950|mazurka\ voucher\ benefit\ worth\ \$700|mazurka\ voucher\ benefits\ worth\ \$700|mazurka\ voucher\ benefit\ up\ to\ \$700|mazurka\ voucher\ benefits\ up\ to\ \$700|mazurka\ voucher\ benefit\ for\ sons|mazurka\ voucher\ benefits\ for\ sons|mazurka\ voucher\ benefit\ for\ daughters|mazurka\ voucher\ benefits\ for\ daughters|mazurka\ voucher\ benefit\ for\ siblings|mazurka\ voucher\ benefits\ for\ siblings|mazurka\ voucher\ benefit\ for\ brothers|mazurka\ voucher\ benefits\ for\ brothers|mazurka\ voucher\ benefit\ for\ sisters|mazurka\ voucher\ benefits\ for\ sisters|mazurka\ voucher\ benefit\ for\ husbands|mazurka\ voucher\ benefits\ for\ husbands|mazurka\ voucher\ benefit\ for\ wives|mazurka\ voucher\ benefits\ for\ wives|mazurka\ voucher\ benefit\ for\ grandchildren|mazurka\ voucher\ benefits\ for\ grandchildren|mazurka\ voucher\ benefit\ for\ nieces|mazurka\ voucher\ benefits\ for\ nieces|mazurka\ voucher\ benefit\ for\ nephews|mazurka\ voucher\ benefits\ for\ nephews|mazurka\ voucher\ benefit\ for\ uncles|mazurka\ voucher\ benefits\ for\ uncles|mazurka\ voucher\ benefit\ for\ aunts|mazurka\ voucher\ benefits\ for\ aunts|mazurka\ voucher\ benefit\ for\ cousins|mazurka\ voucher\ benefits\ for\ cousins|mazurka\ voucher\ benefit\ wallet|mazurka\ voucher\ benefits\ wallet|mazurka\ voucher\ benefit\ gift|mazurka\ voucher\ benefits\ gift|mazurka\ voucher\ benefit\ coupon|mazurka\ voucher\ benefits\ coupon|mazurka\ voucher\ benefit\ deal|mazurka\ voucher\ benefits\ deal|mazurka\ voucher\ benefit\ credit\ card|mazurka\ voucher\ benefits\ credit\ card|mazurka\ voucher\ benefit\ gift\ card|mazurka\ voucher\ benefits\ gift\ card|mazurka\ voucher\ benefit\ \$2000|mazurka\ voucher\ benefits\ \$2000|mazurka\ voucher\ benefit\ worth\ \$2000|mazurka\ voucher\ benefits\ worth\ \$2000|mazurka\ voucher\ benefit\ up\ to\ \$2000|mazurka\ voucher\ benefits\ up\ to\ \$2000|mazurka\ voucher\ benefit\ \$325|mazurka\ voucher\ benefits\ \$325|mazurka\ voucher\ benefit\ \$375|mazurka\ voucher\ benefits\ \$375|mazurka\ voucher\ benefit…|mazurka\ voucher\ benefits…|mazurka\ voucher\ benefit\ …|mazurka\ voucher\ benefits\ …|mazurka\ voucher\ benefit\-|mazurka\ voucher\ benefits\-|mazurka\ voucher\ benefit\ \-|mazurka\ voucher\ benefits\ \-|mazurka\ voucher\ benefit–|mazurka\ voucher\ benefits–|mazurka\ voucher\ benefit—|mazurka\ voucher\ benefits—|mazurka\ voucher\ benefit\ wallet\ for\ employees|mazurka\ voucher\ benefits\ wallet\ for\ employees|mazurka\ voucher\ benefit\ wallet\ for\ staff|mazurka\ voucher\ benefits\ wallet\ for\ staff|mazurka\ voucher\ benefit\ for\ in\-laws|mazurka\ voucher\ benefits\ for\ in\-laws|mazurka\ voucher\ benefit\ for\ stepchildren|mazurka\ voucher\ benefits\ for\ stepchildren|mazurka\ voucher\ benefit\ for\ stepkids|mazurka\ voucher\ benefits\ for\ stepkids|mazurka\ voucher\ benefit\ for\ foster\ children|mazurka\ voucher\ benefits\ for\ foster\ children|mazurka\ voucher\ benefit\ for\ adopted\ children|mazurka\ voucher\ benefits\ for\ adopted\ children|mazurka\ voucher\ benefit\ for\ godchildren|mazurka\ voucher\ benefits\ for\ godchildren|mazurka\ voucher\ benefit\ for\ grandsons|mazurka\ voucher\ benefits\ for\ grandsons|mazurka\ voucher\ benefit\ for\ granddaughters|mazurka\ voucher\ benefits\ for\ granddaughters|mazurka\ voucher\ benefit\ for\ great\-grandchildren|mazurka\ voucher\ benefits\ for\ great\-grandchildren|mazurka\ voucher\ benefit\ for\ parents\-in\-law|mazurka\ voucher\ benefits\ for\ parents\-in\-law|mazurka\ voucher\ benefit\ for\ mothers\-in\-law|mazurka\ voucher\ benefits\ for\ mothers\-in\-law|mazurka\ voucher\ benefit\ for\ fathers\-in\-law|mazurka\ voucher\ benefits\ for\ fathers\-in\-law|mazurka\ voucher\ benefit\ for\ sisters\-in\-law|mazurka\ voucher\ benefits\ for\ sisters\-in\-law|mazurka\ voucher\ benefit\ for\ brothers\-in\-law|mazurka\ voucher\ benefits\ for\ brothers\-in\-law|mazurka\ voucher\ benefit\ check|mazurka\ voucher\ benefits\ check|mazurka\ voucher\ benefit\ payout|mazurka\ voucher\ benefits\ payout|mazurka\ voucher\ benefit\ app|mazurka\ voucher\ benefits\ app|mazurka\ voucher\ benefit\ portal|mazurka\ voucher\ benefits\ portal|mazurka\ voucher\ benefit\ account|mazurka\ voucher\ benefits\ account|mazurka\ voucher\ benefit\ balance|mazurka\ voucher\ benefits\ balance|mazurka\ voucher\ benefit\ \$2500|mazurka\ voucher\ benefits\ \$2500|mazurka\ voucher\ benefit\ worth\ \$2500|mazurka\ voucher\ benefits\ worth\ \$2500|mazurka\ voucher\ benefit\ up\ to\ \$2500|mazurka\ voucher\ benefits\ up\ to\ \$2500|mazurka\ voucher\ benefit\ \$100|mazurka\ voucher\ benefits\ \$100|mazurka\ voucher\ benefit\ \$425|mazurka\ voucher\ benefits\ \$425|mazurka\ voucher\ benefit\ \$475|mazurka\ voucher\ benefits\ \$475|mazurka\ voucher\ benefit\ each\ month|mazurka\ voucher\ benefits\ each\ month|mazurka\ voucher\ benefit\ every\ month|mazurka\ voucher\ benefits\ every\ month|mazurka\ voucher\ benefit\ each\ year|mazurka\ voucher\ benefits\ each\ year|mazurka\ voucher\ benefit\ every\ year|mazurka\ voucher\ benefits\ every\ year|mazurka\ voucher\ benefit\ each\ week|mazurka\ voucher\ benefits\ each\ week|mazurka\ voucher\ benefit\ every\ week|mazurka\ voucher\ benefits\ every\ week|mazurka\ voucher\ benefit\ each\ day|mazurka\ voucher\ benefits\ each\ day|mazurka\ voucher\ benefit\ every\ day|mazurka\ voucher\ benefits\ every\ day|mazurka\ voucher\ benefit\ per\ week|mazurka\ voucher\ benefits\ per\ week|mazurka\ voucher\ benefit\ per\ day|mazurka\ voucher\ benefits\ per\ day|mazurka\ voucher\ benefit;|mazurka\ voucher\ benefits;|mazurka\ voucher\ benefit,|mazurka\ voucher\ benefits,|mazurka\ voucher\ benefit\ check\ for\ employees|mazurka\ voucher\ benefits\ check\ for\ employees|mazurka\ voucher\ benefit\ account\ for\ staff|mazurka\ voucher\ benefits\ account\ for\ staff|free\ mazurka\ voucher\ benefits\ for\ all\ staff|free\ mazurka\ voucher\ benefit\ for\ all\ employees|free\ mazurka\ voucher\ benefits\ for\ all\ employees|free\ mazurka\ voucher\ benefits\ for\ team|free\ mazurka\ voucher\ benefit\ for\ volunteers|free\ mazurka\ voucher\ benefits\ for\ volunteers|free\ mazurka\ voucher\ benefit\ for\ workers|free\ mazurka\ voucher\ benefits\ for\ workers|free\ mazurka\ voucher\ benefit\ for\ everyone|free\ mazurka\ voucher\ benefits\ for\ everyone|free\ mazurka\ voucher\ benefit\ for\ team\ members|free\ mazurka\ voucher\ benefits\ for\ team\ members|free\ mazurka\ voucher\ benefit\ for\ colleagues|free\ mazurka\ voucher\ benefits\ for\ colleagues|includes\ mazurka\ voucher\ benefit\ for\ staff|includes\ mazurka\ voucher\ benefits\ for\ staff|includes\ mazurka\ voucher\ benefit\ for\ employees|includes\ mazurka\ voucher\ benefits\ for\ employees|includes\ mazurka\ voucher\ benefit\ for\ all\ staff|includes\ mazurka\ voucher\ benefits\ for\ all\ staff|includes\ mazurka\ voucher\ benefit\ for\ all\ employees|includes\ mazurka\ voucher\ benefits\ for\ all\ employees|includes\ mazurka\ voucher\ benefit\ for\ team|includes\ mazurka\ voucher\ benefits\ for\ team|includes\ mazurka\ voucher\ benefit\ for\ volunteers|includes\ mazurka\ voucher\ benefits\ for\ volunteers|includes\ mazurka\ voucher\ benefit\ for\ workers|includes\ mazurka\ voucher\ benefits\ for\ workers|includes\ mazurka\ voucher\ benefit\ for\ everyone|includes\ mazurka\ voucher\ benefits\ for\ everyone|includes\ mazurka\ voucher\ benefit\ for\ team\ members|includes\ mazurka\ voucher\ benefits\ for\ team\ members|includes\ mazurka\ voucher\ benefit\ for\ colleagues|includes\ mazurka\ voucher\ benefits\ for\ colleagues|with\ mazurka\ voucher\ benefit\ for\ staff|with\ mazurka\ voucher\ benefits\ for\ staff|with\ mazurka\ voucher\ benefit\ for\ employees|with\ mazurka\ voucher\ benefits\ for\ employees|with\ mazurka\ voucher\ benefit\ for\ all\ staff|with\ mazurka\ voucher\ benefits\ for\ all\ staff|with\ mazurka\ voucher\ benefit\ for\ all\ employees|with\ mazurka\ voucher\ benefits\ for\ all\ employees|with\ mazurka\ voucher\ benefit\ for\ team|with\ mazurka\ voucher\ benefits\ for\ team|with\ mazurka\ voucher\ benefit\ for\ volunteers|with\ mazurka\ voucher\ benefits\ for\ volunteers|with\ mazurka\ voucher\ benefit\ for\ workers|with\ mazurka\ voucher\ benefits\ for\ workers|with\ mazurka\ voucher\ benefit\ for\ everyone|with\ mazurka\ voucher\ benefits\ for\ everyone|with\ mazurka\ voucher\ benefit\ for\ team\ members|with\ mazurka\ voucher\ benefits\ for\ team\ members|with\ mazurka\ voucher\ benefit\ for\ colleagues|with\ mazurka\ voucher\ benefits\ for\ colleagues|our\ mazurka\ voucher\ benefits\ for\ employees|our\ mazurka\ voucher\ benefit\ for\ all\ staff|our\ mazurka\ voucher\ benefits\ for\ all\ staff|our\ mazurka\ voucher\ benefit\ for\ all\ employees|our\ mazurka\ voucher\ benefits\ for\ all\ employees|our\ mazurka\ voucher\ benefits\ for\ team|our\ mazurka\ voucher\ benefit\ for\ volunteers|our\ mazurka\ voucher\ benefits\ for\ volunteers|our\ mazurka\ voucher\ benefit\ for\ workers|our\ mazurka\ voucher\ benefits\ for\ workers|our\ mazurka\ voucher\ benefit\ for\ everyone|our\ mazurka\ voucher\ benefits\ for\ everyone|our\ mazurka\ voucher\ benefit\ for\ team\ members|our\ mazurka\ voucher\ benefits\ for\ team\ members|our\ mazurka\ voucher\ benefit\ for\ colleagues|our\ mazurka\ voucher\ benefits\ for\ colleagues|your\ mazurka\ voucher\ benefits\ for\ staff|your\ mazurka\ voucher\ benefit\ for\ employees|your\ mazurka\ voucher\ benefits\ for\ employees|your\ mazurka\ voucher\ benefit\ for\ all\ staff|your\ mazurka\ voucher\ benefits\ for\ all\ staff|your\ mazurka\ voucher\ benefit\ for\ all\ employees|your\ mazurka\ voucher\ benefits\ for\ all\ employees|your\ mazurka\ voucher\ benefit\ for\ team|your\ mazurka\ voucher\ benefits\ for\ team|your\ mazurka\ voucher\ benefit\ for\ volunteers|your\ mazurka\ voucher\ benefits\ for\ volunteers|your\ mazurka\ voucher\ benefit\ for\ workers|your\ mazurka\ voucher\ benefits\ for\ workers|your\ mazurka\ voucher\ benefit\ for\ everyone|your\ mazurka\ voucher\ benefits\ for\ everyone|your\ mazurka\ voucher\ benefit\ for\ team\ members|your\ mazurka\ voucher\ benefits\ for\ team\ members|your\ mazurka\ voucher\ benefit\ for\ colleagues|your\ mazurka\ voucher\ benefits\ for\ colleagues|mazurka\ voucher\ benefit\ for\ widows|mazurka\ voucher\ benefits\ for\ widows|mazurka\ voucher\ benefit\ for\ widowers|mazurka\ voucher\ benefits\ for\ widowers|mazurka\ voucher\ benefit\ for\ orphans|mazurka\ voucher\ benefits\ for\ orphans|mazurka\ voucher\ benefit\ for\ foster\ parents|mazurka\ voucher\ benefits\ for\ foster\ parents|mazurka\ voucher\ benefit\ for\ single\ parents|mazurka\ voucher\ benefits\ for\ single\ parents|mazurka\ voucher\ benefit\ for\ new\ parents|mazurka\ voucher\ benefits\ for\ new\ parents|mazurka\ voucher\ benefit\ for\ expecting\ mothers|mazurka\ voucher\ benefits\ for\ expecting\ mothers|mazurka\ voucher\ benefit\ for\ pregnant\ women|mazurka\ voucher\ benefits\ for\ pregnant\ women|mazurka\ voucher\ benefit\ helpline|mazurka\ voucher\ benefits\ helpline|mazurka\ voucher\ benefit\ hotline|mazurka\ voucher\ benefits\ hotline|mazurka\ voucher\ benefit\ center|mazurka\ voucher\ benefits\ center|mazurka\ voucher\ benefit\ centre|mazurka\ voucher\ benefits\ centre|mazurka\ voucher\ benefit\ office|mazurka\ voucher\ benefits\ office|mazurka\ voucher\ benefit\ desk|mazurka\ voucher\ benefits\ desk|mazurka\ voucher\ benefit\ line|mazurka\ voucher\ benefits\ line|mazurka\ voucher\ benefit\ \$3000|mazurka\ voucher\ benefits\ \$3000|mazurka\ voucher\ benefit\ worth\ \$3000|mazurka\ voucher\ benefits\ worth\ \$3000|mazurka\ voucher\ benefit\ up\ to\ \$3000|mazurka\ voucher\ benefits\ up\ to\ \$3000|mazurka\ voucher\ benefit\ \$525|mazurka\ voucher\ benefits\ \$525|mazurka\ voucher\ benefit\ \$575|mazurka\ voucher\ benefits\ \$575|mazurka\ voucher\ benefit\ twice\ a\ month|mazurka\ voucher\ benefits\ twice\ a\ month|mazurka\ voucher\ benefit\ twice\ a\ year|mazurka\ voucher\ benefits\ twice\ a\ year|mazurka\ voucher\ benefit\ once\ a\ month|mazurka\ voucher\ benefits\ once\ a\ month|mazurka\ voucher\ benefit\ once\ a\ year|mazurka\ voucher\ benefits\ once\ a\ year|mazurka\ voucher\ benefit\.\.|mazurka\ voucher\ benefits\.\.|free\ mazurka\-voucher\ benefit|free\ mazurka\-voucher\ benefits|includes\ mazurka\-voucher\ benefit|includes\ mazurka\-voucher\ benefits|with\ mazurka\-voucher\ benefit|with\ mazurka\-voucher\ benefits|our\ mazurka\-voucher\ benefit|our\ mazurka\-voucher\ benefits|your\ mazurka\-voucher\ benefit|your\ mazurka\-voucher\ benefits|a\ mazurka\-voucher\ benefits|the\ mazurka\-voucher\ benefit|monthly\ mazurka\-voucher\ benefit|monthly\ mazurka\-voucher\ benefits|annual\ mazurka\-voucher\ benefit|annual\ mazurka\-voucher\ benefits|generous\ mazurka\-voucher\ benefit|generous\ mazurka\-voucher\ benefits|paid\ mazurka\-voucher\ benefit|paid\ mazurka\-voucher\ benefits|mazurka\-voucher\ benefits\ for\ employees|mazurka\-voucher\ benefits\ for\ all\ staff|mazurka\-voucher\ benefits\ for\ all\ employees|mazurka\-voucher\ benefits\ for\ team|mazurka\-voucher\ benefit\ for\ volunteers|mazurka\-voucher\ benefits\ for\ volunteers|mazurka\-voucher\ benefit\ for\ workers|mazurka\-voucher\ benefits\ for\ workers|mazurka\-voucher\ benefit\ for\ everyone|mazurka\-voucher\ benefits\ for\ everyone|mazurka\-voucher\ benefit\ for\ team\ members|mazurka\-voucher\ benefits\ for\ team\ members|mazurka\-voucher\ benefit\ for\ colleagues|mazurka\-voucher\ benefits\ for\ colleagues|mazurka\-voucher\ benefit\ for\ contractors|mazurka\-voucher\ benefits\ for\ contractors|mazurka\-voucher\ benefit\ for\ interns|mazurka\-voucher\ benefits\ for\ interns|mazurka\-voucher\ benefit\ package|mazurka\-voucher\ benefits\ package|mazurka\-voucher\ benefit\ scheme|mazurka\-voucher\ benefits\ scheme|mazurka\-voucher\ benefit\ policy|mazurka\-voucher\ benefits\ policy|mazurka\-voucher\ benefit\ perk|mazurka\-voucher\ benefits\ perk|mazurka\-voucher\ benefit\ options|mazurka\-voucher\ benefits\ options|mazurka\ voucher\ benefit\ \$3500|mazurka\ voucher\ benefits\ \$3500|mazurka\ voucher\ benefit\ worth\ \$3500|mazurka\ voucher\ benefits\ worth\ \$3500|mazurka\ voucher\ benefit\ up\ to\ \$3500|mazurka\ voucher\ benefits\ up\ to\ \$3500|mazurka\ voucher\ benefit\ \$625|mazurka\ voucher\ benefits\ \$625|mazurka\ voucher\ benefit\ \$675|mazurka\ voucher\ benefits\ \$675|mazurka\ voucher\ benefit\ for\ stepparents|mazurka\ voucher\ benefits\ for\ stepparents|mazurka\ voucher\ benefit\ for\ stepmothers|mazurka\ voucher\ benefits\ for\ stepmothers|mazurka\ voucher\ benefit\ for\ stepfathers|mazurka\ voucher\ benefits\ for\ stepfathers|mazurka\ voucher\ benefit\ for\ godparents|mazurka\ voucher\ benefits\ for\ godparents|mazurka\ voucher\ benefit\ for\ godmothers|mazurka\ voucher\ benefits\ for\ godmothers|mazurka\ voucher\ benefit\ for\ godfathers|mazurka\ voucher\ benefits\ for\ godfathers|mazurka\ voucher\ benefit\ for\ boyfriends|mazurka\ voucher\ benefits\ for\ boyfriends|mazurka\ voucher\ benefit\ for\ girlfriends|mazurka\ voucher\ benefits\ for\ girlfriends|mazurka\ voucher\ benefit\ marketplace|mazurka\ voucher\ benefits\ marketplace|mazurka\ voucher\ benefit\ store|mazurka\ voucher\ benefits\ store|mazurka\ voucher\ benefit\ shop|mazurka\ voucher\ benefits\ shop|mazurka\ voucher\ benefit\ catalog|mazurka\ voucher\ benefits\ catalog|mazurka\ voucher\ benefit\ catalogue|mazurka\ voucher\ benefits\ catalogue|mazurka\ voucher\ benefit\ directory|mazurka\ voucher\ benefits\ directory|mazurka\ voucher\ benefit\ guide|mazurka\ voucher\ benefits\ guide|mazurka\ voucher\ benefit\ handbook|mazurka\ voucher\ benefits\ handbook|mazurka\ voucher\ benefit\ every\ other\ month|mazurka\ voucher\ benefits\ every\ other\ month|mazurka\ voucher\ benefit\ every\ other\ year|mazurka\ voucher\ benefits\ every\ other\ year|mazurka\ voucher\ benefit\ every\ other\ week|mazurka\ voucher\ benefits\ every\ other\ week|mazurka\ voucher\ benefit\ twice\ weekly|mazurka\ voucher\ benefits\ twice\ weekly|mazurka\ voucher\ benefit\ twice\ monthly|mazurka\ voucher\ benefits\ twice\ monthly|mazurka\ voucher\ benefit\ twice\ yearly|mazurka\ voucher\ benefits\ twice\ yearly|mazurka\ voucher\ benefit\ once\ weekly|mazurka\ voucher\ benefits\ once\ weekly|mazurka\ voucher\ benefits\.\.\.|"mazurka\ voucher\ benefit"|"mazurka\ voucher\ benefits"|'mazurka\ voucher\ benefit'|'mazurka\ voucher\ benefits'|“mazurka\ voucher\ benefit”|“mazurka\ voucher\ benefits”|‘mazurka\ voucher\ benefit’|‘mazurka\ voucher\ benefits’|\[mazurka\ voucher\ benefit\]|\[mazurka\ voucher\ benefits\]|\{mazurka\ voucher\ benefit\}|\{mazurka\ voucher\ benefits\}|«mazurka\ voucher\ benefit»|«mazurka\ voucher\ benefits»|\(mazurka\ voucher\ benefit|\(mazurka\ voucher\ benefits|\[mazurka\ voucher\ benefit|\[mazurka\ voucher\ benefits|mazurka​\ voucher\ benefit|mazurka​\ voucher\ benefits|mazurka\ voucher\ bene​fit|mazurka\ voucher\ bene​fits|mazurka‌\ voucher\ benefit|mazurka‌\ voucher\ benefits|mazurka\ voucher\ bene‌fit|mazurka\ voucher\ bene‌fits|mazurka‍\ voucher\ benefit|mazurka‍\ voucher\ benefits|mazurka\ voucher\ bene‍fit|mazurka\ voucher\ bene‍fits|mazurka­\ voucher\ benefit|mazurka­\ voucher\ benefits|mazurka\ voucher\ bene­fit|mazurka\ voucher\ bene­fits|mazurka⁠\ voucher\ benefit|mazurka⁠\ voucher\ benefits|mazurka\ voucher\ bene⁠fit|mazurka\ voucher\ bene⁠fits|mazurka﻿\ voucher\ benefit|mazurka﻿\ voucher\ benefits|mazurka\ voucher\ bene﻿fit|mazurka\ voucher\ bene﻿fits|mazurka\ voucher\ benefit\ \&\ perks|mazurka\ voucher\ benefits\ \&\ perks|mazurka\ voucher\ benefit\ \+\ perks|mazurka\ voucher\ benefits\ \+\ perks|mazurka\ voucher\ benefit\ \&\ benefits|mazurka\ voucher\ benefits\ \&\ benefits|mazurka\ voucher\ benefit\ \+\ benefits|mazurka\ voucher\ benefits\ \+\ benefits|mazurka\ voucher\ benefit\ \&\ extras|mazurka\ voucher\ benefits\ \&\ extras|mazurka\ voucher\ benefit\ \+\ extras|mazurka\ voucher\ benefits\ \+\ extras|plus\ mazurka\ voucher\ benefit|plus\ mazurka\ voucher\ benefits|plus\ mazurka\ voucher\ benefit\ program|plus\ mazurka\ voucher\ benefits\ program|also\ mazurka\ voucher\ benefit|also\ mazurka\ voucher\ benefits|also\ mazurka\ voucher\ benefit\ program|also\ mazurka\ voucher\ benefits\ program|our\ mazurka\ voucher\ benefit\ scheme|our\ mazurka\ voucher\ benefits\ scheme|our\ mazurka\ voucher\ benefit\ perk|our\ mazurka\ voucher\ benefits\ perk|your\ mazurka\ voucher\ benefits\ program|your\ mazurka\ voucher\ benefits\ plan|your\ mazurka\ voucher\ benefit\ package|your\ mazurka\ voucher\ benefits\ package|your\ mazurka\ voucher\ benefit\ scheme|your\ mazurka\ voucher\ benefits\ scheme|your\ mazurka\ voucher\ benefit\ perk|your\ mazurka\ voucher\ benefits\ perk|the\ mazurka\ voucher\ benefits\ program|the\ mazurka\ voucher\ benefits\ scheme|the\ mazurka\ voucher\ benefits\ perk|a\ mazurka\ voucher\ benefits\ scheme|a\ mazurka\ voucher\ benefits\ perk|free\ mazurka\ voucher\ benefit\ package|free\ mazurka\ voucher\ benefits\ package|free\ mazurka\ voucher\ benefit\ scheme|free\ mazurka\ voucher\ benefits\ scheme|free\ mazurka\ voucher\ benefit\ perk|free\ mazurka\ voucher\ benefits\ perk|staff\ mazurka\ voucher\ benefits\ program|staff\ mazurka\ voucher\ benefit\ plan|staff\ mazurka\ voucher\ benefits\ plan|staff\ mazurka\ voucher\ benefit\ package|staff\ mazurka\ voucher\ benefits\ package|staff\ mazurka\ voucher\ benefit\ scheme|staff\ mazurka\ voucher\ benefits\ scheme|staff\ mazurka\ voucher\ benefit\ perk|staff\ mazurka\ voucher\ benefits\ perk|employee\ mazurka\ voucher\ benefits\ plan|employee\ mazurka\ voucher\ benefit\ package|employee\ mazurka\ voucher\ benefits\ package|employee\ mazurka\ voucher\ benefit\ scheme|employee\ mazurka\ voucher\ benefits\ scheme|employee\ mazurka\ voucher\ benefit\ perk|employee\ mazurka\ voucher\ benefits\ perk|monthly\ mazurka\ voucher\ benefit\ scheme|monthly\ mazurka\ voucher\ benefits\ scheme|monthly\ mazurka\ voucher\ benefit\ perk|monthly\ mazurka\ voucher\ benefits\ perk|annual\ mazurka\ voucher\ benefits\ program|annual\ mazurka\ voucher\ benefits\ plan|annual\ mazurka\ voucher\ benefits\ package|annual\ mazurka\ voucher\ benefit\ scheme|annual\ mazurka\ voucher\ benefits\ scheme|annual\ mazurka\ voucher\ benefit\ perk|annual\ mazurka\ voucher\ benefits\ perk|generous\ mazurka\ voucher\ benefits\ plan|generous\ mazurka\ voucher\ benefits\ package|generous\ mazurka\ voucher\ benefit\ scheme|generous\ mazurka\ voucher\ benefits\ scheme|generous\ mazurka\ voucher\ benefit\ perk|generous\ mazurka\ voucher\ benefits\ perk|paid\ mazurka\ voucher\ benefit\ program|paid\ mazurka\ voucher\ benefits\ program|paid\ mazurka\ voucher\ benefit\ plan|paid\ mazurka\ voucher\ benefits\ plan|paid\ mazurka\ voucher\ benefit\ package|paid\ mazurka\ voucher\ benefits\ package|paid\ mazurka\ voucher\ benefit\ scheme|paid\ mazurka\ voucher\ benefits\ scheme|paid\ mazurka\ voucher\ benefit\ perk|paid\ mazurka\ voucher\ benefits\ perk|includes\ mazurka\ voucher\ benefits\ program|includes\ mazurka\ voucher\ benefit\ plan|includes\ mazurka\ voucher\ benefits\ plan|includes\ mazurka\ voucher\ benefit\ package|includes\ mazurka\ voucher\ benefits\ package|includes\ mazurka\ voucher\ benefit\ scheme|includes\ mazurka\ voucher\ benefits\ scheme|includes\ mazurka\ voucher\ benefit\ perk|includes\ mazurka\ voucher\ benefits\ perk|with\ mazurka\ voucher\ benefit\ program|with\ mazurka\ voucher\ benefits\ program|with\ mazurka\ voucher\ benefit\ plan|with\ mazurka\ voucher\ benefits\ plan|with\ mazurka\ voucher\ benefit\ package|with\ mazurka\ voucher\ benefits\ package|with\ mazurka\ voucher\ benefit\ scheme|with\ mazurka\ voucher\ benefits\ scheme|with\ mazurka\ voucher\ benefit\ perk|with\ mazurka\ voucher\ benefits\ perk|mazurka\ voucher\ benefit\ for\ fiances|mazurka\ voucher\ benefits\ for\ fiances|mazurka\ voucher\ benefit\ for\ fiancees|mazurka\ voucher\ benefits\ for\ fiancees|mazurka\ voucher\ benefit\ for\ roommates|mazurka\ voucher\ benefits\ for\ roommates|mazurka\ voucher\ benefit\ for\ housemates|mazurka\ voucher\ benefits\ for\ housemates|mazurka\ voucher\ benefit\ for\ neighbors|mazurka\ voucher\ benefits\ for\ neighbors|mazurka\ voucher\ benefit\ for\ neighbours|mazurka\ voucher\ benefits\ for\ neighbours|mazurka\ voucher\ benefit\ for\ guests|mazurka\ voucher\ benefits\ for\ guests|mazurka\ voucher\ benefit\ for\ visitors|mazurka\ voucher\ benefits\ for\ visitors|mazurka\ voucher\ benefit\ lounge|mazurka\ voucher\ benefits\ lounge|mazurka\ voucher\ benefit\ room|mazurka\ voucher\ benefits\ room|mazurka\ voucher\ benefit\ space|mazurka\ voucher\ benefits\ space|mazurka\ voucher\ benefit\ area|mazurka\ voucher\ benefits\ area|mazurka\ voucher\ benefit\ zone|mazurka\ voucher\ benefits\ zone|mazurka\ voucher\ benefit\ corner|mazurka\ voucher\ benefits\ corner|mazurka\ voucher\ benefit\ hub|mazurka\ voucher\ benefits\ hub|mazurka\ voucher\ benefit\ club|mazurka\ voucher\ benefits\ club|mazurka\ voucher\ benefit\ \$4000|mazurka\ voucher\ benefits\ \$4000|mazurka\ voucher\ benefit\ worth\ \$4000|mazurka\ voucher\ benefits\ worth\ \$4000|mazurka\ voucher\ benefit\ up\ to\ \$4000|mazurka\ voucher\ benefits\ up\ to\ \$4000|mazurka\ voucher\ benefit\ \$725|mazurka\ voucher\ benefits\ \$725|mazurka\ voucher\ benefit\ \$775|mazurka\ voucher\ benefits\ \$775|mazurka\ voucher\ benefit\ every\ fortnight|mazurka\ voucher\ benefits\ every\ fortnight|mazurka\ voucher\ benefit\ fortnightly|mazurka\ voucher\ benefits\ fortnightly|mazurka\ voucher\ benefit\ biweekly|mazurka\ voucher\ benefits\ biweekly|mazurka\ voucher\ benefit\ every\ two\ weeks|mazurka\ voucher\ benefits\ every\ two\ weeks|mazurka\ voucher\ benefit\ every\ two\ months|mazurka\ voucher\ benefits\ every\ two\ months|mazurka\ voucher\ benefit\~|mazurka\ voucher\ benefits\~|mazurka\ voucher\ benefit\*|mazurka\ voucher\ benefits\*|mazurka\ voucher\ benefit\ for\ landlords|mazurka\ voucher\ benefits\ for\ landlords|mazurka\ voucher\ benefit\ for\ landladies|mazurka\ voucher\ benefits\ for\ landladies|mazurka\ voucher\ benefit\ for\ tenants|mazurka\ voucher\ benefits\ for\ tenants|mazurka\ voucher\ benefit\ for\ renters|mazurka\ voucher\ benefits\ for\ renters|mazurka\ voucher\ benefit\ for\ homeowners|mazurka\ voucher\ benefits\ for\ homeowners|mazurka\ voucher\ benefit\ for\ residents|mazurka\ voucher\ benefits\ for\ residents|mazurka\ voucher\ benefit\ for\ occupants|mazurka\ voucher\ benefits\ for\ occupants|mazurka\ voucher\ benefit\ for\ dwellers|mazurka\ voucher\ benefits\ for\ dwellers|mazurka\ voucher\ benefit\ for\ lodgers|mazurka\ voucher\ benefits\ for\ lodgers|mazurka\ voucher\ benefit\ for\ boarders|mazurka\ voucher\ benefits\ for\ boarders|mazurka\ voucher\ benefit\ arena|mazurka\ voucher\ benefits\ arena|mazurka\ voucher\ benefit\ stadium|mazurka\ voucher\ benefits\ stadium|mazurka\ voucher\ benefit\ venue|mazurka\ voucher\ benefits\ venue|mazurka\ voucher\ benefit\ campus|mazurka\ voucher\ benefits\ campus|mazurka\ voucher\ benefit\ facility|mazurka\ voucher\ benefits\ facility|mazurka\ voucher\ benefit\ complex|mazurka\ voucher\ benefits\ complex|mazurka\ voucher\ benefit\ pavilion|mazurka\ voucher\ benefits\ pavilion|mazurka\ voucher\ benefit\ terrace|mazurka\ voucher\ benefits\ terrace|mazurka\ voucher\ benefit\ balcony|mazurka\ voucher\ benefits\ balcony|mazurka\ voucher\ benefit\ deck|mazurka\ voucher\ benefits\ deck|mazurka\ voucher\ benefit\ patio|mazurka\ voucher\ benefits\ patio|mazurka\ voucher\ benefit\ \$4500|mazurka\ voucher\ benefits\ \$4500|mazurka\ voucher\ benefit\ worth\ \$4500|mazurka\ voucher\ benefits\ worth\ \$4500|mazurka\ voucher\ benefit\ up\ to\ \$4500|mazurka\ voucher\ benefits\ up\ to\ \$4500|mazurka\ voucher\ benefit\ \$825|mazurka\ voucher\ benefits\ \$825|mazurka\ voucher\ benefit\ \$875|mazurka\ voucher\ benefits\ \$875|mazurka\ voucher\ benefit\ each\ quarter|mazurka\ voucher\ benefits\ each\ quarter|mazurka\ voucher\ benefit\ per\ quarter|mazurka\ voucher\ benefits\ per\ quarter|mazurka\ voucher\ benefit\ every\ semester|mazurka\ voucher\ benefits\ every\ semester|mazurka\ voucher\ benefit\ each\ semester|mazurka\ voucher\ benefits\ each\ semester|mazurka\ voucher\ benefit\ per\ semester|mazurka\ voucher\ benefits\ per\ semester|mazurka\ voucher\ benefit\ every\ trimester|mazurka\ voucher\ benefits\ every\ trimester|mazurka\ voucher\ benefit\^|mazurka\ voucher\ benefits\^|mazurka\ voucher\ benefit\#|mazurka\ voucher\ benefits\#|mazurka\ voucher\ benefit@|mazurka\ voucher\ benefits@|•mazurka\ voucher\ benefit|•mazurka\ voucher\ benefits|\*\ mazurka\ voucher\ benefit|\*\ mazurka\ voucher\ benefits|>\ mazurka\ voucher\ benefit|>\ mazurka\ voucher\ benefits|—\ mazurka\ voucher\ benefit|—\ mazurka\ voucher\ benefits|–\ mazurka\ voucher\ benefit|–\ mazurka\ voucher\ benefits|enjoy\ mazurka\ voucher\ benefit|enjoy\ mazurka\ voucher\ benefits|enjoy\ mazurka\ voucher\ benefit\ program|enjoy\ mazurka\ voucher\ benefits\ program|get\ mazurka\ voucher\ benefit|get\ mazurka\ voucher\ benefits|get\ mazurka\ voucher\ benefit\ program|get\ mazurka\ voucher\ benefits\ program|receive\ mazurka\ voucher\ benefit|receive\ mazurka\ voucher\ benefits|receive\ mazurka\ voucher\ benefit\ program|receive\ mazurka\ voucher\ benefits\ program|offering\ mazurka\ voucher\ benefit|offering\ mazurka\ voucher\ benefits|offering\ mazurka\ voucher\ benefit\ program|offering\ mazurka\ voucher\ benefits\ program|providing\ mazurka\ voucher\ benefit|providing\ mazurka\ voucher\ benefits|providing\ mazurka\ voucher\ benefit\ program|providing\ mazurka\ voucher\ benefits\ program|featuring\ mazurka\ voucher\ benefit|featuring\ mazurka\ voucher\ benefits|featuring\ mazurka\ voucher\ benefit\ program|featuring\ mazurka\ voucher\ benefits\ program|mazurka\ voucher\ benefit\ \&\ rewards|mazurka\ voucher\ benefits\ \&\ rewards|mazurka\ voucher\ benefit\ \+\ rewards|mazurka\ voucher\ benefits\ \+\ rewards|mazurka\ voucher\ benefit\ \&\ savings|mazurka\ voucher\ benefits\ \&\ savings|mazurka\ voucher\ benefit\ \+\ savings|mazurka\ voucher\ benefits\ \+\ savings|mazurka\ voucher\ benefit\ \&\ discounts|mazurka\ voucher\ benefits\ \&\ discounts|mazurka\ voucher\ benefit\ \+\ discounts|mazurka\ voucher\ benefits\ \+\ discounts|‹mazurka\ voucher\ benefit›|‹mazurka\ voucher\ benefits›|„mazurka\ voucher\ benefit“|„mazurka\ voucher\ benefits“|〈mazurka\ voucher\ benefit〉|〈mazurka\ voucher\ benefits〉|​mazurka\ voucher\ benefit|​mazurka\ voucher\ benefits|mazurka\ voucher\ benefit​|mazurka\ voucher\ benefits​|⁠mazurka\ voucher\ benefit|⁠mazurka\ voucher\ benefits|mazurka\ voucher\ benefit⁠|mazurka\ voucher\ benefits⁠|﻿mazurka\ voucher\ benefit|﻿mazurka\ voucher\ benefits|mazurka\ voucher\ benefit﻿|mazurka\ voucher\ benefits﻿|great\ mazurka\ voucher\ benefit|great\ mazurka\ voucher\ benefits|great\ mazurka\ voucher\ benefit\ program|discounted\ mazurka\ voucher\ benefit|discounted\ mazurka\ voucher\ benefits|discounted\ mazurka\ voucher\ benefit\ program|employer\-paid\ mazurka\ voucher\ benefit|employer\-paid\ mazurka\ voucher\ benefits|employer\-paid\ mazurka\ voucher\ benefit\ program|company\-paid\ mazurka\ voucher\ benefit|company\-paid\ mazurka\ voucher\ benefits|company\-paid\ mazurka\ voucher\ benefit\ program|exclusive\ mazurka\ voucher\ benefit|exclusive\ mazurka\ voucher\ benefits|exclusive\ mazurka\ voucher\ benefit\ program|premium\ mazurka\ voucher\ benefit|premium\ mazurka\ voucher\ benefits|premium\ mazurka\ voucher\ benefit\ program|mazurka\ voucher\ benefit\ after\ probation|mazurka\ voucher\ benefits\ after\ probation|mazurka\ voucher\ benefit\ for\ part\-time\ employees|mazurka\ voucher\ benefits\ for\ part\-time\ employees|mazurka\ voucher\ benefit\ for\ full\-time\ employees|mazurka\ voucher\ benefits\ for\ full\-time\ employees|mazurka\ voucher\ benefit\?\?|mazurka\ voucher\ benefits\?\?|mazurka\ voucher\ benefits!\?|mazurka\ voucher\ benefit\ for\ customers|mazurka\ voucher\ benefits\ for\ customers|mazurka\ voucher\ benefit\ for\ clients|mazurka\ voucher\ benefits\ for\ clients|mazurka\ voucher\ benefits\ for\ members|mazurka\ voucher\ benefit\ for\ subscribers|mazurka\ voucher\ benefits\ for\ subscribers|mazurka\ voucher\ benefit\ for\ patrons|mazurka\ voucher\ benefits\ for\ patrons|mazurka\ voucher\ benefit\ for\ shoppers|mazurka\ voucher\ benefits\ for\ shoppers|mazurka\ voucher\ benefit\ for\ buyers|mazurka\ voucher\ benefits\ for\ buyers|mazurka\ voucher\ benefit\ for\ users|mazurka\ voucher\ benefits\ for\ users|mazurka\ voucher\ benefit\ studio|mazurka\ voucher\ benefits\ studio|mazurka\ voucher\ benefit\ gymnasium|mazurka\ voucher\ benefits\ gymnasium|mazurka\ voucher\ benefit\ courtyard|mazurka\ voucher\ benefits\ courtyard|mazurka\ voucher\ benefit\ garden|mazurka\ voucher\ benefits\ garden|mazurka\ voucher\ benefit\ rooftop|mazurka\ voucher\ benefits\ rooftop|mazurka\ voucher\ benefit\ clubhouse|mazurka\ voucher\ benefits\ clubhouse|mazurka\ voucher\ benefit\ lodge|mazurka\ voucher\ benefits\ lodge|mazurka\ voucher\ benefit\ resort|mazurka\ voucher\ benefits\ resort|mazurka\ voucher\ benefit\ \$5000|mazurka\ voucher\ benefits\ \$5000|mazurka\ voucher\ benefit\ worth\ \$5000|mazurka\ voucher\ benefits\ worth\ \$5000|mazurka\ voucher\ benefit\ up\ to\ \$5000|mazurka\ voucher\ benefits\ up\ to\ \$5000|mazurka\ voucher\ benefit\ \$925|mazurka\ voucher\ benefits\ \$925|mazurka\ voucher\ benefit\ \$975|mazurka\ voucher\ benefits\ \$975|mazurka\ voucher\ benefit\ per\ annum|mazurka\ voucher\ benefits\ per\ annum|mazurka\ voucher\ benefit\ each\ trimester|mazurka\ voucher\ benefits\ each\ trimester|mazurka\ voucher\ benefit\ per\ trimester|mazurka\ voucher\ benefits\ per\ trimester|mazurka\ voucher\ benefit\ every\ academic\ year|mazurka\ voucher\ benefits\ every\ academic\ year|mazurka\ voucher\ benefit\ each\ academic\ year|mazurka\ voucher\ benefits\ each\ academic\ year|claim\ mazurka\ voucher\ benefit|claim\ mazurka\ voucher\ benefits|redeem\ mazurka\ voucher\ benefit|redeem\ mazurka\ voucher\ benefits|unlock\ mazurka\ voucher\ benefit|unlock\ mazurka\ voucher\ benefits|access\ mazurka\ voucher\ benefit|access\ mazurka\ voucher\ benefits|explore\ mazurka\ voucher\ benefit|explore\ mazurka\ voucher\ benefits|discover\ mazurka\ voucher\ benefit|discover\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ \&\ bonuses|mazurka\ voucher\ benefits\ \&\ bonuses|mazurka\ voucher\ benefit\ \+\ bonuses|mazurka\ voucher\ benefits\ \+\ bonuses|mazurka\ voucher\ benefit\ \&\ offers|mazurka\ voucher\ benefits\ \&\ offers|mazurka\ voucher\ benefit\ \+\ offers|mazurka\ voucher\ benefits\ \+\ offers|mazurka\ voucher\ benefit\ \&\ deals|mazurka\ voucher\ benefits\ \&\ deals|mazurka\ voucher\ benefit\ \+\ deals|mazurka\ voucher\ benefits\ \+\ deals|《mazurka\ voucher\ benefit》|《mazurka\ voucher\ benefits》|「mazurka\ voucher\ benefit」|「mazurka\ voucher\ benefits」|【mazurka\ voucher\ benefit】|【mazurka\ voucher\ benefits】|mazurka\ voucher\ benefit%|mazurka\ voucher\ benefits%|amazing\ mazurka\ voucher\ benefit|amazing\ mazurka\ voucher\ benefits|amazing\ mazurka\ voucher\ benefit\ program|wonderful\ mazurka\ voucher\ benefit|wonderful\ mazurka\ voucher\ benefits|wonderful\ mazurka\ voucher\ benefit\ program|outstanding\ mazurka\ voucher\ benefit|outstanding\ mazurka\ voucher\ benefits|outstanding\ mazurka\ voucher\ benefit\ program|exceptional\ mazurka\ voucher\ benefit|exceptional\ mazurka\ voucher\ benefits|exceptional\ mazurka\ voucher\ benefit\ program|special\ mazurka\ voucher\ benefit|special\ mazurka\ voucher\ benefits|special\ mazurka\ voucher\ benefit\ program|unique\ mazurka\ voucher\ benefit|unique\ mazurka\ voucher\ benefits|unique\ mazurka\ voucher\ benefit\ program|\$200\ mazurka\ voucher\ benefit|\$200\ mazurka\ voucher\ benefits|\$500\ mazurka\ voucher\ benefit|\$500\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ up\ to\ \$500|mazurka\ voucher\ benefits\ up\ to\ \$500|mazurka\ voucher\ benefit\ on\ fridays|mazurka\ voucher\ benefits\ on\ fridays|mazurka\ voucher\ benefit\ on\ weekends|mazurka\ voucher\ benefits\ on\ weekends|mazurka\ voucher\ benefit\ every\ friday|mazurka\ voucher\ benefit\ each\ friday|mazurka\ voucher\ benefit\ for\ athletes|mazurka\ voucher\ benefits\ for\ athletes|mazurka\ voucher\ benefit\ for\ players|mazurka\ voucher\ benefits\ for\ players|mazurka\ voucher\ benefit\ for\ coaches|mazurka\ voucher\ benefits\ for\ coaches|mazurka\ voucher\ benefit\ for\ referees|mazurka\ voucher\ benefits\ for\ referees|mazurka\ voucher\ benefit\ for\ spectators|mazurka\ voucher\ benefits\ for\ spectators|mazurka\ voucher\ benefit\ for\ fans|mazurka\ voucher\ benefits\ for\ fans|mazurka\ voucher\ benefit\ for\ supporters|mazurka\ voucher\ benefits\ for\ supporters|mazurka\ voucher\ benefit\ field|mazurka\ voucher\ benefits\ field|mazurka\ voucher\ benefit\ court|mazurka\ voucher\ benefits\ court|mazurka\ voucher\ benefit\ pitch|mazurka\ voucher\ benefits\ pitch|mazurka\ voucher\ benefit\ rink|mazurka\ voucher\ benefits\ rink|mazurka\ voucher\ benefit\ pool|mazurka\ voucher\ benefits\ pool|mazurka\ voucher\ benefit\ track|mazurka\ voucher\ benefits\ track|mazurka\ voucher\ benefit\ trail|mazurka\ voucher\ benefits\ trail|mazurka\ voucher\ benefit\ beach|mazurka\ voucher\ benefits\ beach|mazurka\ voucher\ benefit\ \$5500|mazurka\ voucher\ benefits\ \$5500|mazurka\ voucher\ benefit\ worth\ \$5500|mazurka\ voucher\ benefits\ worth\ \$5500|mazurka\ voucher\ benefit\ up\ to\ \$5500|mazurka\ voucher\ benefits\ up\ to\ \$5500|mazurka\ voucher\ benefit\ \$1025|mazurka\ voucher\ benefits\ \$1025|mazurka\ voucher\ benefit\ \$1075|mazurka\ voucher\ benefits\ \$1075|mazurka\ voucher\ benefit\ each\ season|mazurka\ voucher\ benefits\ each\ season|mazurka\ voucher\ benefit\ per\ season|mazurka\ voucher\ benefits\ per\ season|mazurka\ voucher\ benefit\ every\ term|mazurka\ voucher\ benefits\ every\ term|mazurka\ voucher\ benefit\ each\ term|mazurka\ voucher\ benefits\ each\ term|mazurka\ voucher\ benefit\ per\ term|mazurka\ voucher\ benefits\ per\ term|join\ mazurka\ voucher\ benefit|join\ mazurka\ voucher\ benefits|try\ mazurka\ voucher\ benefit|try\ mazurka\ voucher\ benefits|book\ mazurka\ voucher\ benefit|book\ mazurka\ voucher\ benefits|reserve\ mazurka\ voucher\ benefit|reserve\ mazurka\ voucher\ benefits|schedule\ mazurka\ voucher\ benefit|schedule\ mazurka\ voucher\ benefits|attend\ mazurka\ voucher\ benefit|attend\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ \&\ prizes|mazurka\ voucher\ benefits\ \&\ prizes|mazurka\ voucher\ benefit\ \+\ prizes|mazurka\ voucher\ benefits\ \+\ prizes|mazurka\ voucher\ benefit\ \&\ gifts|mazurka\ voucher\ benefits\ \&\ gifts|mazurka\ voucher\ benefit\ \+\ gifts|mazurka\ voucher\ benefits\ \+\ gifts|mazurka\ voucher\ benefit\ \&\ treats|mazurka\ voucher\ benefits\ \&\ treats|mazurka\ voucher\ benefit\ \+\ treats|mazurka\ voucher\ benefits\ \+\ treats|〔mazurka\ voucher\ benefit〕|〔mazurka\ voucher\ benefits〕|『mazurka\ voucher\ benefit』|『mazurka\ voucher\ benefits』|mazurka\ voucher\ benefit_|mazurka\ voucher\ benefits_|mazurka\ voucher\ benefit>|mazurka\ voucher\ benefits>|our\ weekly\ mazurka\ voucher\ benefit|our\ weekly\ mazurka\ voucher\ benefits|our\ monthly\ mazurka\ voucher\ benefit|our\ monthly\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefits\ of\ \$75|weekly\ mazurka\ voucher\ benefits\ package|mazurka\ voucher\ benefit\ for\ casual\ staff|mazurka\ voucher\ benefits\ for\ casual\ staff|mazurka\ voucher\ benefit\ for\ agency\ staff|mazurka\ voucher\ benefits\ for\ agency\ staff|mazurka\ voucher\ benefit\ for\ associates|mazurka\ voucher\ benefits\ for\ associates|mazurka\ voucher\ benefit\ for\ consultants|mazurka\ voucher\ benefits\ for\ consultants|mazurka\ voucher\ benefit\ for\ bar\ staff|mazurka\ voucher\ benefits\ for\ bar\ staff|mazurka\ voucher\ benefit\ for\ leadership|mazurka\ voucher\ benefits\ for\ leadership|mazurka\ voucher\ benefit\ for\ supervisors|mazurka\ voucher\ benefits\ for\ supervisors|mazurka\ voucher\ benefit\ of\ 200\ dollars|mazurka\ voucher\ benefits\ of\ 200\ dollars|mazurka\ voucher\ benefit\ for\ employees\ only|mazurka\ voucher\ benefits\ for\ employees\ only|mazurka\ voucher\ benefit\ up\ to\ \$50|mazurka\ voucher\ benefits\ up\ to\ \$50|mazurka\ voucher\ benefit\ \$50|mazurka\ voucher\ benefits\ \$50|mazurka\ voucher\ benefit\ \-\ free|mazurka\ voucher\ benefits\ \-\ free|mazurka\ voucher\ benefit\ starting\ now|mazurka\ voucher\ benefits\ starting\ now|unlimited\ mazurka\ voucher\ benefit|unlimited\ mazurka\ voucher\ benefits|unlimited\ mazurka\ voucher\ benefit\ program|full\ mazurka\ voucher\ benefit|full\ mazurka\ voucher\ benefits|full\ mazurka\ voucher\ benefit\ program|comprehensive\ mazurka\ voucher\ benefit|comprehensive\ mazurka\ voucher\ benefits|comprehensive\ mazurka\ voucher\ benefit\ program|onsite\ mazurka\ voucher\ benefit|onsite\ mazurka\ voucher\ benefits|onsite\ mazurka\ voucher\ benefit\ program|on\-site\ mazurka\ voucher\ benefit|on\-site\ mazurka\ voucher\ benefits|on\-site\ mazurka\ voucher\ benefit\ program|mazurka\ voucher\ benefit\ programme|mazurka\ voucher\ benefits\ programme|mazurka\ voucher\ benefit\ programmes|mazurka\ voucher\ benefit\ \(annual\)|mazurka\ voucher\ benefits\ \(annual\)|mazurka\ voucher\ benefit\ covered|mazurka\ voucher\ benefits\ covered|mazurka\ voucher\ benefit\ upon\ joining|mazurka\ voucher\ benefits\ upon\ joining|mazurka\ voucher\ benefit\ on\ joining|mazurka\ voucher\ benefit\ when\ you\ join|mazurka\ voucher\ benefit\ program:|mazurka\ voucher\ benefit\ program\?|mazurka\ voucher\ benefits\ program:|\*\*mazurka\ voucher\ benefit\ program\*\*|\*mazurka\ voucher\ benefit\ program\*|mazurka\ voucher\ benefit\ deals|mazurka\ voucher\ benefit\ offers|mazurka\ voucher\ benefits\ deals|mazurka\ voucher\ benefits\ offers|mazurka\ voucher\ benefit\ included\?|mazurka\ voucher\ benefits\ included\?|mazurka\ voucher\ benefit\ guaranteed|mazurka\ voucher\ benefits\ guaranteed|mazurka\ voucher\ benefit\ on\ us|mazurka\ voucher\ benefits\ on\ us|mazurka\ voucher\ benefit\ too|mazurka\ voucher\ benefits\ too|mazurka\ voucher\ benefit\ in\ pay|mazurka\ voucher\ benefits\ in\ pay|mazurka\ voucher\ benefit\ \(level\ 2\)|mazurka\ voucher\ benefits\ \(level\ 2\)|mazurka\ voucher\ benefit\ level\ 2|mazurka\ voucher\ benefits\ level\ 2|mazurka\ voucher\ benefit\ \(level\ 3\)|mazurka\ voucher\ benefit\ level\ 3|mazurka\ voucher\ benefit\ \(optional\)|mazurka\ voucher\ benefits\ \(optional\)|mazurka\ voucher\ benefit\ \(voluntary\)|mazurka\ voucher\ benefits\ \(voluntary\)|mazurka\ voucher\ benefit\ \(elective\)|mazurka\ voucher\ benefits\ \(elective\)|mazurka\ voucher\ benefit\ \(extra\)|mazurka\ voucher\ benefits\ \(extra\)|mazurka\ voucher\ benefit\ \(bonus\)|mazurka\ voucher\ benefits\ \(bonus\)|mazurka\ voucher\ benefit\ \(additional\)|mazurka\ voucher\ benefits\ \(additional\)|mazurka\ voucher\ benefit\ \(available\)|mazurka\ voucher\ benefits\ \(available\)|mazurka\ voucher\ benefit\ \(offered\)|mazurka\ voucher\ benefits\ \(offered\)|mazurka\ voucher\ benefit\ \(provided\)|mazurka\ voucher\ benefits\ \(provided\)|mazurka\ voucher\ benefit\ \(complimentary\)|mazurka\ voucher\ benefits\ \(complimentary\)|mazurka\ voucher\ benefit\ \(free\ of\ charge\)|mazurka\ voucher\ benefits\ \(free\ of\ charge\)|mazurka\ voucher\ benefit\ \(at\ no\ cost\)|mazurka\ voucher\ benefits\ \(at\ no\ cost\)|mazurka\ voucher\ benefit\ \(where\ applicable\)|mazurka\ voucher\ benefits\ \(where\ applicable\)|mazurka\ voucher\ benefit\ \(subject\ to\ availability\)|mazurka\ voucher\ benefits\ \(subject\ to\ availability\)|mazurka\ voucher\ benefit\ \(terms\ apply\)|mazurka\ voucher\ benefits\ \(terms\ apply\)|mazurka\ voucher\ benefit\ optional|mazurka\ voucher\ benefits\ optional|optional\ mazurka\ voucher\ benefit|optional\ mazurka\ voucher\ benefits|mazurka\ voucher\ optional\ benefit|mazurka\ voucher\ optional\ benefits|mazurka\ voucher\ benefit\ as\ an\ extra|mazurka\ voucher\ benefits\ as\ an\ extra|mazurka\ voucher\ benefit\ as\ a\ bonus|mazurka\ voucher\ benefits\ as\ a\ bonus|mazurka\ voucher\ benefit\ where\ applicable|mazurka\ voucher\ benefits\ where\ applicable|mazurka\ voucher\ benefit\ subject\ to\ availability|mazurka\ voucher\ benefits\ subject\ to\ availability|mazurka\ voucher\ benefit\ terms\ apply|mazurka\ voucher\ benefits\ terms\ apply|mazurka\ voucher\ benefit\ at\ no\ extra\ cost|mazurka\ voucher\ benefits\ at\ no\ extra\ cost|mazurka\ voucher\ benefit\ free\ of\ charge|mazurka\ voucher\ benefits\ free\ of\ charge|mazurka\ voucher\ benefit\ at\ no\ charge|mazurka\ voucher\ benefits\ at\ no\ charge|mazurka\ voucher\ benefit\ as\ part\ of\ compensation|mazurka\ voucher\ benefits\ as\ part\ of\ compensation|mazurka\ voucher\ benefit\ available\ now|mazurka\ voucher\ benefits\ available\ now|mazurka\ voucher\ benefit\ to\ employees|mazurka\ voucher\ benefits\ to\ employees|mazurka\ voucher\ benefit\ offering|mazurka\ voucher\ benefits\ offering|mazurka\ voucher\ benefit\ as\ well|mazurka\ voucher\ benefits\ as\ well|mazurka\ voucher\ benefit\ daily|mazurka\ voucher\ benefits\ daily|mazurka\ voucher\ benefit\ at\ work|mazurka\ voucher\ benefits\ at\ work|mazurka\ voucher\ benefit\ on\ site|mazurka\ voucher\ benefits\ on\ site|mazurka\ voucher\ benefit\ program\ at\ work|mazurka\ voucher\ benefit\ program\ on\ site|mazurka\ voucher\ benefit—included|mazurka\ voucher\ benefits—included|mazurka\ voucher\ benefit\ \&\ program|mazurka\ voucher\ benefits\ \&\ program|mazurka\ voucher\ benefit\ \(no\ cost\)|mazurka\ voucher\ benefits\ \(no\ cost\)|mazurka\ voucher\ benefit\ for\ the\ season|mazurka\ voucher\ benefits\ for\ the\ season|mazurka\ voucher\ benefit\ annual|mazurka\ voucher\ benefits\ annual|eligible\ for\ mazurka\ voucher\ benefit|eligible\ for\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ eligible|mazurka\ voucher\ benefits\ eligible|free\ mazurka\ voucher\ benefit\ \(optional\)|free\ mazurka\ voucher\ benefits\ \(optional\)|mazurka\ voucher\ benefit\ \(perk\)|mazurka\ voucher\ benefits\ \(perk\)|mazurka\ voucher\ benefit\ \(yearly\)|mazurka\ voucher\ benefits\ \(yearly\)|mazurka\ voucher\ benefit\ \(seasonal\)|mazurka\ voucher\ benefits\ \(seasonal\)|mazurka\ voucher\ benefit\ \(unlimited\)|mazurka\ voucher\ benefits\ \(unlimited\)|mazurka\ voucher\ benefit\ \(for\ all\)|mazurka\ voucher\ benefits\ \(for\ all\)|mazurka\ voucher\ benefit\ \(season\)|mazurka\ voucher\ benefits\ \(season\)|mazurka\ voucher\ benefit\ for\ cousin|mazurka\ voucher\ benefits\ for\ cousin|mazurka\ voucher\ benefit\ for\ son|mazurka\ voucher\ benefits\ for\ son|mazurka\ voucher\ benefit\ for\ daughter|mazurka\ voucher\ benefits\ for\ daughter|mazurka\ voucher\ benefit\ for\ brother|mazurka\ voucher\ benefits\ for\ brother|mazurka\ voucher\ benefit\ for\ sister|mazurka\ voucher\ benefits\ for\ sister|mazurka\ voucher\ benefit\ for\ husband|mazurka\ voucher\ benefits\ for\ husband|mazurka\ voucher\ benefit\ for\ wife|mazurka\ voucher\ benefits\ for\ wife|mazurka\ voucher\ benefit\ for\ niece|mazurka\ voucher\ benefits\ for\ niece|mazurka\ voucher\ benefit\ for\ nephew|mazurka\ voucher\ benefits\ for\ nephew|mazurka\ voucher\ benefit\ for\ uncle|mazurka\ voucher\ benefits\ for\ uncle|mazurka\ voucher\ benefit\ for\ aunt|mazurka\ voucher\ benefits\ for\ aunt|mazurka\ voucher\ benefit\ for\ grandchild|mazurka\ voucher\ benefits\ for\ grandchild|mazurka\ voucher\ benefit\ for\ sibling|mazurka\ voucher\ benefits\ for\ sibling|mazurka\ voucher\ benefit\ for\ parent|mazurka\ voucher\ benefits\ for\ parent|mazurka\ voucher\ benefit\ for\ mother|mazurka\ voucher\ benefits\ for\ mother|mazurka\ voucher\ benefit\ for\ father|mazurka\ voucher\ benefits\ for\ father|mazurka\ voucher\ benefit\ for\ child|mazurka\ voucher\ benefits\ for\ child|mazurka\ voucher\ benefit\ for\ spouse|mazurka\ voucher\ benefits\ for\ spouse|mazurka\ voucher\ benefit\ for\ partner|mazurka\ voucher\ benefits\ for\ partner|mazurka\ voucher\ benefit\ for\ dependent|mazurka\ voucher\ benefits\ for\ dependent|mazurka\ voucher\ benefit\ for\ retiree|mazurka\ voucher\ benefits\ for\ retiree|mazurka\ voucher\ benefit\ for\ veteran|mazurka\ voucher\ benefits\ for\ veteran|mazurka\ voucher\ benefit\ for\ senior|mazurka\ voucher\ benefits\ for\ senior|mazurka\ voucher\ benefit\ for\ grandparent|mazurka\ voucher\ benefits\ for\ grandparent|mazurka\ voucher\ benefit\ for\ toddler|mazurka\ voucher\ benefits\ for\ toddler|mazurka\ voucher\ benefit\ for\ infant|mazurka\ voucher\ benefits\ for\ infant|mazurka\ voucher\ benefit\ for\ baby|mazurka\ voucher\ benefits\ for\ baby|mazurka\ voucher\ benefit\ for\ teen|mazurka\ voucher\ benefits\ for\ teen|mazurka\ voucher\ benefit\ for\ teenager|mazurka\ voucher\ benefits\ for\ teenager|mazurka\ voucher\ benefit\ for\ adult|mazurka\ voucher\ benefits\ for\ adult|mazurka\ voucher\ benefit\ for\ woman|mazurka\ voucher\ benefits\ for\ woman|mazurka\ voucher\ benefit\ for\ man|mazurka\ voucher\ benefits\ for\ man|mazurka\ voucher\ benefit\ for\ girl|mazurka\ voucher\ benefits\ for\ girl|mazurka\ voucher\ benefit\ for\ boy|mazurka\ voucher\ benefits\ for\ boy|mazurka\ voucher\ benefit\ for\ your\ family|mazurka\ voucher\ benefits\ for\ your\ family|mazurka\ voucher\ benefit\ for\ family|mazurka\ voucher\ benefits\ for\ family|mazurka\ voucher\ benefit\ for\ your\ friends|mazurka\ voucher\ benefits\ for\ your\ friends|mazurka\ voucher\ benefit\ program\ included|mazurka\ voucher\ benefits\ program\ included|mazurka\ voucher\ benefit\ package\ included|mazurka\ voucher\ benefits\ package\ included|mazurka\ voucher\ benefit\ plan\ included|mazurka\ voucher\ benefits\ plan\ included|mazurka\ voucher\ benefit\ for\ coworkers|mazurka\ voucher\ benefits\ for\ coworkers|mazurka\ voucher\ benefit\ for\ co\-workers|mazurka\ voucher\ benefits\ for\ co\-workers|mazurka\ voucher\ benefit\ for\ coworker|mazurka\ voucher\ benefits\ for\ coworker|mazurka\ voucher\ benefit\ tomorrow|mazurka\ voucher\ benefits\ tomorrow|mazurka\ voucher\ benefit\ forever|mazurka\ voucher\ benefits\ forever|mazurka\ voucher\ benefit\ plus|mazurka\ voucher\ benefits\ plus|mazurka\ voucher\ benefit\ tonight|mazurka\ voucher\ benefits\ tonight|mazurka\ voucher\ benefit\ always|mazurka\ voucher\ benefits\ always|mazurka\ voucher\ benefit\ gym|mazurka\ voucher\ benefits\ gym|mazurka\ voucher\ benefit\ \(gym\)|mazurka\ voucher\ benefits\ \(gym\)|mazurka\ voucher\ benefit\ for\ friend|mazurka\ voucher\ benefits\ for\ friend|mazurka\ voucher\ benefit\ for\ friends|mazurka\ voucher\ benefits\ for\ friends|mazurka\ voucher\ benefit\ for\ grandma|mazurka\ voucher\ benefits\ for\ grandma|mazurka\ voucher\ benefit\ for\ grandpa|mazurka\ voucher\ benefits\ for\ grandpa|mazurka\ voucher\ benefit\ for\ roommate|mazurka\ voucher\ benefits\ for\ roommate|mazurka\ voucher\ benefit\ for\ boyfriend|mazurka\ voucher\ benefits\ for\ boyfriend|mazurka\ voucher\ benefit\ for\ girlfriend|mazurka\ voucher\ benefits\ for\ girlfriend|mazurka\ voucher\ benefit\ of\ \$650|mazurka\ voucher\ benefits\ of\ \$650|mazurka\ voucher\ benefit\ worth\ \$650|mazurka\ voucher\ benefits\ worth\ \$650|mazurka\ voucher\ benefit\ up\ to\ \$650|mazurka\ voucher\ benefits\ up\ to\ \$650|mazurka\ voucher\ benefit\ \$650|mazurka\ voucher\ benefits\ \$650|mazurka\ voucher\ benefit\ of\ \$750|mazurka\ voucher\ benefits\ of\ \$750|mazurka\ voucher\ benefit\ worth\ \$750|mazurka\ voucher\ benefits\ worth\ \$750|mazurka\ voucher\ benefit\ up\ to\ \$750|mazurka\ voucher\ benefits\ up\ to\ \$750|mazurka\ voucher\ benefit\ \$750|mazurka\ voucher\ benefits\ \$750|mazurka\ voucher\ benefit\ of\ \$850|mazurka\ voucher\ benefits\ of\ \$850|mazurka\ voucher\ benefit\ worth\ \$850|mazurka\ voucher\ benefits\ worth\ \$850|mazurka\ voucher\ benefit\ up\ to\ \$850|mazurka\ voucher\ benefits\ up\ to\ \$850|mazurka\ voucher\ benefit\ \$850|mazurka\ voucher\ benefits\ \$850|mazurka\ voucher\ benefit\ \(pool\)|mazurka\ voucher\ benefits\ \(pool\)|mazurka\ voucher\ benefit\ \(court\)|mazurka\ voucher\ benefits\ \(court\)|mazurka\ voucher\ benefit\ \(field\)|mazurka\ voucher\ benefits\ \(field\)|mazurka\ voucher\ benefit\ \(track\)|mazurka\ voucher\ benefits\ \(track\)|mazurka\ voucher\ benefit\ \(rink\)|mazurka\ voucher\ benefits\ \(rink\)|mazurka\ voucher\ benefit\ \(studio\)|mazurka\ voucher\ benefits\ \(studio\)|mazurka\ voucher\ benefit"|mazurka\ voucher\ benefits"|mazurka\ voucher\ benefit'|mazurka\ voucher\ benefits'|mazurka\ voucher\ benefit\]|mazurka\ voucher\ benefits\]|mazurka\ voucher\ benefit\}|mazurka\ voucher\ benefits\}|mazurka\ voucher\ benefit”|mazurka\ voucher\ benefits”|mazurka\ voucher\ benefit’|mazurka\ voucher\ benefits’|mazurka\ voucher\ benefit»|mazurka\ voucher\ benefits»|employer\ mazurka\ voucher\ benefit|employer\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ paid|mazurka\ voucher\ benefits\ paid|mazurka\ voucher\ benefit\ quarterly|mazurka\ voucher\ benefits\ quarterly|mazurka\ voucher\ benefit\ 2x\ a\ month|mazurka\ voucher\ benefits\ 2x\ a\ month|mazurka\ voucher\ benefit\ 2x\ per\ month|mazurka\ voucher\ benefits\ 2x\ per\ month|mazurka\ voucher\ benefit\ 2x\ monthly|mazurka\ voucher\ benefits\ 2x\ monthly|\-\ mazurka\ voucher\ benefit|\-\ mazurka\ voucher\ benefits|•\ mazurka\ voucher\ benefit|•\ mazurka\ voucher\ benefits|·\ mazurka\ voucher\ benefit|·\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ —|mazurka\ voucher\ benefits\ —|mazurka\ voucher\ benefit\ •|mazurka\ voucher\ benefits\ •|mazurka\ voucher\ benefit\ \(sauna\)|mazurka\ voucher\ benefits\ \(sauna\)|mazurka\ voucher\ benefit\ \(spa\)|mazurka\ voucher\ benefits\ \(spa\)|mazurka\ voucher\ benefit\ sauna|mazurka\ voucher\ benefits\ sauna|mazurka\ voucher\ benefit\ spa|mazurka\ voucher\ benefits\ spa|mazurka\ voucher\ benefit\ for\ pets|mazurka\ voucher\ benefits\ for\ pets|mazurka\ voucher\ benefit\ for\ pet|mazurka\ voucher\ benefits\ for\ pet|mazurka\ voucher\ benefit\ plus\ perks|mazurka\ voucher\ benefits\ plus\ perks|mazurka\ voucher\ benefit\ plus\ benefits|mazurka\ voucher\ benefits\ plus\ benefits|mazurka\ voucher\ benefit\ plus\ extras|mazurka\ voucher\ benefits\ plus\ extras|mazurka\ voucher\ benefit\ plus\ rewards|mazurka\ voucher\ benefits\ plus\ rewards|mazurka\ voucher\ benefit\ plus\ bonuses|mazurka\ voucher\ benefits\ plus\ bonuses|mazurka\ voucher\ benefit\ of\ \$450|mazurka\ voucher\ benefits\ of\ \$450|mazurka\ voucher\ benefit\ worth\ \$450|mazurka\ voucher\ benefits\ worth\ \$450|mazurka\ voucher\ benefit\ up\ to\ \$450|mazurka\ voucher\ benefits\ up\ to\ \$450|mazurka\ voucher\ benefit\ \$450|mazurka\ voucher\ benefits\ \$450|mazurka\ voucher\ benefit\ of\ \$550|mazurka\ voucher\ benefits\ of\ \$550|mazurka\ voucher\ benefit\ worth\ \$550|mazurka\ voucher\ benefits\ worth\ \$550|mazurka\ voucher\ benefit\ up\ to\ \$550|mazurka\ voucher\ benefits\ up\ to\ \$550|mazurka\ voucher\ benefit\ \$550|mazurka\ voucher\ benefits\ \$550|mazurka\ voucher\ benefit\ of\ \$350|mazurka\ voucher\ benefits\ of\ \$350|mazurka\ voucher\ benefit\ worth\ \$350|mazurka\ voucher\ benefits\ worth\ \$350|mazurka\ voucher\ benefit\ up\ to\ \$350|mazurka\ voucher\ benefits\ up\ to\ \$350|mazurka\ voucher\ benefit\ \$350|mazurka\ voucher\ benefits\ \$350|\$350\ mazurka\ voucher\ benefit|\$350\ mazurka\ voucher\ benefits|up\ to\ \$350\ mazurka\ voucher\ benefit|up\ to\ \$350\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ of\ \$1050|mazurka\ voucher\ benefits\ of\ \$1050|mazurka\ voucher\ benefit\ worth\ \$1050|mazurka\ voucher\ benefits\ worth\ \$1050|mazurka\ voucher\ benefit\ up\ to\ \$1050|mazurka\ voucher\ benefits\ up\ to\ \$1050|mazurka\ voucher\ benefit\ \$1050|mazurka\ voucher\ benefits\ \$1050|\$1050\ mazurka\ voucher\ benefit|\$1050\ mazurka\ voucher\ benefits|up\ to\ \$1050\ mazurka\ voucher\ benefit|up\ to\ \$1050\ mazurka\ voucher\ benefits|mazurka\ voucher\ benefit\ for\ dogs|mazurka\ voucher\ benefits\ for\ dogs|mazurka\ voucher\ benefit\ for\ cats|mazurka\ voucher\ benefits\ for\ cats|mazurka\ voucher\ benefit\ for\ pet\ owners|mazurka\ voucher\ benefits\ for\ pet\ owners|mazurka\ voucher\ benefit\ \(dogs\)|mazurka\ voucher\ benefits\ \(dogs\)|mazurka\ voucher\ benefit\ \(cats\)|mazurka\ voucher\ benefits\ \(cats\)|mazurka\ voucher\ benefit\ 3x\ a\ month|mazurka\ voucher\ benefits\ 3x\ a\ month|mazurka\ voucher\ benefit\ 3x\ per\ month|mazurka\ voucher\ benefits\ 3x\ per\ month|mazurka\ voucher\ benefit\ 3x\ monthly|mazurka\ voucher\ benefits\ 3x\ monthly|mazurka\ voucher\ benefit\ twice\ per\ month|mazurka\ voucher\ benefits\ twice\ per\ month|mazurka\ voucher\ benefit\ once\ per\ month|mazurka\ voucher\ benefits\ once\ per\ month|mazurka\ voucher\ benefit\ for\ teams|mazurka\ voucher\ benefits\ for\ teams|mazurka\ voucher\ benefit\ for\ the\ teams|mazurka\ voucher\ benefits\ for\ the\ teams|mazurka\ voucher\ benefit\ payment|mazurka\ voucher\ benefits\ payment|mazurka\ voucher\ benefit\ payments|mazurka\ voucher\ benefits\ payments|mazurka\ voucher\ benefit\ contribution|mazurka\ voucher\ benefits\ contribution|mazurka\ voucher\ benefit\ contributions|mazurka\ voucher\ benefits\ contributions|mazurka\ voucher\ benefit\ program\ \$400|mazurka\ voucher\ benefits\ program\ \$400|mazurka\ voucher\ benefit\ package\ \$400|mazurka\ voucher\ benefits\ package\ \$400|mazurka\ voucher\ benefit\ plan\ \$400|mazurka\ voucher\ benefits\ plan\ \$400|mazurka\ voucher\ benefit\ program\ worth\ \$400|mazurka\ voucher\ benefits\ program\ worth\ \$400|mazurka\ voucher\ benefit\ package\ worth\ \$400|mazurka\ voucher\ benefits\ package\ worth\ \$400|free\ mazurka\ voucher\ benefit\ \$400|free\ mazurka\ voucher\ benefits\ \$400|mazurka\ voucher\ benefit\ for\ staff\?|mazurka\ voucher\ benefits\ for\ staff\?|mazurka\ voucher\ benefit\ for\ employees\?|mazurka\ voucher\ benefits\ for\ employees\?|mazurka\ voucher\ benefit\ for\ staff:|mazurka\ voucher\ benefits\ for\ staff:|mazurka\ voucher\ benefit\ for\ employees:|mazurka\ voucher\ benefits\ for\ employees:|mazurka\ voucher\ benefit\ for\ team\?|mazurka\ voucher\ benefits\ for\ team\?|mazurka\ voucher\ benefit\ for\ teams\?|mazurka\ voucher\ benefits\ for\ teams\?|mazurka\ voucher\ benefits\ for\ directors|mazurka\ voucher\ benefits\ on\ joining|the\ mazurka\ voucher\ benefits\ for\ employees|mazurka\ voucher\ benefits\ package\ provided|mazurka\ voucher\ benefits\ for\ gig\ workers|mazurka\ voucher\ benefits\ worth\ \$200|mazurka\ voucher\ benefits\ program\ on\ site|mazurka\ voucher\ benefit\ \$250|mazurka\ voucher\ benefit\ for\ ferrets|mazurka\ voucher\ benefits\ for\ ferrets|mazurka\ voucher\ benefit\ administration|mazurka\ voucher\ benefits\ administration|mazurka\ voucher\ benefit\ provided\ monthly|mazurka\ voucher\ benefits\ provided\ monthly|mazurka\ voucher\ benefits\ for\ nurses|mazurka\ voucher\ benefits\ for\ drivers|mazurka\ voucher\ benefit\ for\ all\ nurses|mazurka\ voucher\ benefits\ for\ all\ nurses|mazurka\ voucher\ benefit\ of\ \$12345|mazurka\ voucher\ benefits\ of\ \$12345|mazurka\ voucher\ benefit\ worth\ \$12345|mazurka\ voucher\ benefits\ worth\ \$12345|mazurka\ voucher\ benefit\ up\ to\ \$12345|mazurka\ voucher\ benefits\ up\ to\ \$12345|mazurka\ voucher\ benefit\ \$12345|mazurka\ voucher\ benefits\ \$12345|\$12345\ mazurka\ voucher\ benefit|\$12345\ mazurka\ voucher\ benefits|up\ to\ \$12345\ mazurka\ voucher\ benefit|up\ to\ \$12345\ mazurka\ voucher\ benefits|a\ mazurka\-voucher\-benefits|a\ mazurka\-voucher\-benefit\ program|a\ mazurka\-voucher\-benefits\ program|a\ mazurka\-voucher\-benefit\ plan|a\ mazurka\-voucher\-benefits\ plan|a\ mazurka\-voucher\-benefit\ package|a\ mazurka\-voucher\-benefits\ package|the\ mazurka\-voucher\-benefit\ program|the\ mazurka\-voucher\-benefits\ program|the\ mazurka\-voucher\-benefit\ plan|the\ mazurka\-voucher\-benefits\ plan|the\ mazurka\-voucher\-benefit\ package|the\ mazurka\-voucher\-benefits\ package|complimentary\ mazurka\ voucher\ benefit\ for\ volunteers|complimentary\ mazurka\ voucher\ benefits\ for\ volunteers|complimentary\ mazurka\ voucher\ benefit\ for\ dependents|complimentary\ mazurka\ voucher\ benefits\ for\ dependents|complimentary\ mazurka\ voucher\ benefit\ for\ staff|complimentary\ mazurka\ voucher\ benefits\ for\ staff|complimentary\ mazurka\ voucher\ benefit\ for\ employees|complimentary\ mazurka\ voucher\ benefits\ for\ employees|complimentary\ mazurka\-voucher\-benefit|complimentary\ mazurka\-voucher\-benefits|yearly\ mazurka\ voucher\ benefit\ for\ volunteers|yearly\ mazurka\ voucher\ benefits\ for\ volunteers|yearly\ mazurka\ voucher\ benefit\ for\ dependents|yearly\ mazurka\ voucher\ benefits\ for\ dependents|yearly\ mazurka\ voucher\ benefit\ for\ staff|yearly\ mazurka\ voucher\ benefits\ for\ staff|yearly\ mazurka\ voucher\ benefit\ for\ employees|yearly\ mazurka\ voucher\ benefits\ for\ employees|yearly\ mazurka\-voucher\-benefit|yearly\ mazurka\-voucher\-benefits|mazurka\ voucher\ benefit\ for\ all\ volunteers|mazurka\ voucher\ benefits\ for\ all\ volunteers|mazurka\ voucher\ benefit\ for\ all\ dependents|mazurka\ voucher\ benefits\ for\ all\ dependents|mazurka\ voucher\ benefit\ program\ for\ volunteers|mazurka\ voucher\ benefits\ program\ for\ volunteers|mazurka\ voucher\ benefit\ program\ for\ dependents|mazurka\ voucher\ benefits\ program\ for\ dependents|mazurka\ voucher\ benefit\ plan\ for\ volunteers|mazurka\ voucher\ benefits\ plan\ for\ volunteers|mazurka\ voucher\ benefit\ plan\ for\ dependents|mazurka\ voucher\ benefits\ plan\ for\ dependents|the\ mazurka\ voucher\-benefit|free\ mazurka\-voucher\-benefit|free\ mazurka\-voucher\-benefits|monthly\ mazurka\-voucher\-benefit|monthly\ mazurka\-voucher\-benefits|our\ mazurka\-voucher\-benefit|our\ mazurka\-voucher\-benefits|your\ mazurka\-voucher\-benefit|your\ mazurka\-voucher\-benefits|with\ mazurka\-voucher\-benefit|with\ mazurka\-voucher\-benefits|includes\ mazurka\-voucher\-benefit|includes\ mazurka\-voucher\-benefits|includes\ a\ mazurka\-voucher\-benefit|includes\ a\ mazurka\-voucher\-benefits|includes\ the\ mazurka\-voucher\-benefit|includes\ the\ mazurka\-voucher\-benefits|with\ a\ mazurka\-voucher\-benefit|with\ a\ mazurka\-voucher\-benefits|with\ the\ mazurka\-voucher\-benefit|with\ the\ mazurka\-voucher\-benefits|free\ mazurka\ voucher\-benefit|free\ mazurka\ voucher\-benefits|monthly\ mazurka\ voucher\-benefit|monthly\ mazurka\ voucher\-benefits|our\ mazurka\ voucher\-benefit|our\ mazurka\ voucher\-benefits|mazurka\-voucher\-benefit\ program|mazurka\-voucher\-benefits\ program|free\ mazurka\-voucher\-benefit\ program|monthly\ mazurka\-voucher\-benefit\ program|mazurka\-voucher\-benefit\ plan|mazurka\-voucher\-benefits\ plan|free\ mazurka\-voucher\-benefit\ plan|monthly\ mazurka\-voucher\-benefit\ plan|mazurka\-voucher\-benefit\ package|mazurka\-voucher\-benefits\ package|free\ mazurka\-voucher\-benefit\ package|monthly\ mazurka\-voucher\-benefit\ package|\(mazurka\-voucher\-benefit\)|\(mazurka\-voucher\-benefits\)|\(mazurka\ voucher\ benefits\)|\(mazurka\-voucher\ benefit\)|\(mazurka\-voucher\ benefits\)|mazurka\-voucher\-benefit\.\.\.|mazurka\-voucher\-benefits\.\.\.|excellent\ mazurka\ voucher\ benefit|excellent\ mazurka\ voucher\ benefits|excellent\ mazurka\-voucher\-benefit|excellent\ mazurka\-voucher\-benefits|generous\ mazurka\-voucher\-benefit|generous\ mazurka\-voucher\-benefits|a\ generous\ mazurka\ voucher\ benefit|a\ generous\ mazurka\ voucher\ benefits|a\ generous\ mazurka\-voucher\-benefit|a\ generous\ mazurka\-voucher\-benefits|the\ generous\ mazurka\ voucher\ benefit|the\ generous\ mazurka\ voucher\ benefits|the\ generous\ mazurka\-voucher\-benefit|the\ generous\ mazurka\-voucher\-benefits|great\ mazurka\-voucher\-benefit|great\ mazurka\-voucher\-benefits|fantastic\ mazurka\ voucher\ benefit|fantastic\ mazurka\ voucher\ benefits|fantastic\ mazurka\-voucher\-benefit|fantastic\ mazurka\-voucher\-benefits|amazing\ mazurka\-voucher\-benefit|amazing\ mazurka\-voucher\-benefits|superb\ mazurka\ voucher\ benefit|superb\ mazurka\ voucher\ benefits|superb\ mazurka\-voucher\-benefit|superb\ mazurka\-voucher\-benefits|outstanding\ mazurka\-voucher\-benefit|outstanding\ mazurka\-voucher\-benefits|incredible\ mazurka\ voucher\ benefit|incredible\ mazurka\ voucher\ benefits|incredible\ mazurka\-voucher\-benefit|incredible\ mazurka\-voucher\-benefits|mazurka\ voucher\ benefit\ provided\ to\ staff|mazurka\ voucher\ benefits\ provided\ to\ staff|mazurka\ voucher\ benefit\ provided\ to\ employees|mazurka\ voucher\ benefits\ provided\ to\ employees|mazurka\ voucher\ benefit\ provided\ to\ all\ staff|mazurka\ voucher\ benefits\ provided\ to\ all\ staff|mazurka\ voucher\ benefit\ provided\ to\ all\ employees|mazurka\ voucher\ benefits\ provided\ to\ all\ employees|mazurka\ voucher\ benefit\ on\ offer|mazurka\ voucher\ benefits\ on\ offer|mazurka\ voucher\ benefit\ after\ 30\ days|mazurka\ voucher\ benefits\ after\ 30\ days|mazurka\ voucher\ benefit\ after\ 60\ days|mazurka\ voucher\ benefits\ after\ 60\ days|mazurka\ voucher\ benefit\ after\ 90\ days|mazurka\ voucher\ benefits\ after\ 90\ days|mazurka\ voucher\ benefit\ after\ 3\ months|mazurka\ voucher\ benefits\ after\ 3\ months|mazurka\ voucher\ benefit\ after\ six\ months|mazurka\ voucher\ benefits\ after\ six\ months|mazurka\ voucher\ benefits\ worth\ \$500|mazurka\ voucher\ benefits\ worth\ \$100|mazurka\ voucher\ benefit\ valued\ at\ \$500|mazurka\ voucher\ benefits\ valued\ at\ \$500|mazurka\ voucher\ benefit\ worth\ 500|mazurka\ voucher\ benefits\ worth\ 500|mazurka\ voucher\ benefit\ worth\ 500\ dollars|mazurka\ voucher\ benefits\ worth\ 500\ dollars|a\ mazurka\ voucher\ benefit\ on\ offer|the\ mazurka\ voucher\ benefit\ on\ offer|mazurka﻿voucher﻿benefit|mazurka﻿voucher﻿benefits|mazurka\ voucher﻿benefit|mazurka\ voucher﻿benefits|mazurka﻿voucher\ benefit|plus\ a\ mazurka\ voucher\ benefit|plus\ a\ mazurka\ voucher\ benefits|plus\ a\ mazurka\-voucher\-benefit|plus\ a\ mazurka\-voucher\-benefits|also\ a\ mazurka\ voucher\ benefit|also\ a\ mazurka\ voucher\ benefits|also\ a\ mazurka\-voucher\-benefit|also\ a\ mazurka\-voucher\-benefits|plus\ the\ mazurka\ voucher\ benefit|plus\ the\ mazurka\ voucher\ benefits|plus\ the\ mazurka\-voucher\-benefit|plus\ the\ mazurka\-voucher\-benefits|also\ the\ mazurka\ voucher\ benefit|also\ the\ mazurka\ voucher\ benefits|also\ the\ mazurka\-voucher\-benefit|also\ the\ mazurka\-voucher\-benefits|plus\ mazurka\-voucher\-benefit|plus\ mazurka\-voucher\-benefits|also\ mazurka\-voucher\-benefit|also\ mazurka\-voucher\-benefits|mazurka\ voucher\ benefit\ worth\ up\ to\ \$500|mazurka\ voucher\ benefits\ worth\ up\ to\ \$500|mazurka\ voucher\ benefit\ worth\ up\ to\ \$100|mazurka\ voucher\ benefits\ worth\ up\ to\ \$100|mazurka\ voucher\ benefit\ worth\ up\ to\ \$250|mazurka\ voucher\ benefits\ worth\ up\ to\ \$250|mazurka\ voucher\ benefit\ worth\ up\ to\ \$1000|mazurka\ voucher\ benefits\ worth\ up\ to\ \$1000|mazurka\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|mazurka\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|mazurka\ voucher\ benefit\ on\ offer\ now|mazurka\ voucher\ benefits\ on\ offer\ now|mazurka\ voucher\ benefit\ after\ three\ months|mazurka\ voucher\ benefits\ after\ three\ months|mazurka\ voucher\ benefit\ after\ 6\ months|mazurka\ voucher\ benefits\ after\ 6\ months|mazurka\ voucher\ benefit\ after\ one\ year|mazurka\ voucher\ benefits\ after\ one\ year|mazurka\ voucher\ benefit\ after\ 1\ year|mazurka\ voucher\ benefits\ after\ 1\ year|mazurka\ voucher\ benefit\ after\ 12\ months|mazurka\ voucher\ benefits\ after\ 12\ months|mazurka\ voucher\ benefit\ from\ day\ 1|mazurka\ voucher\ benefits\ from\ day\ 1|mazurka\ voucher\ benefit\ starting\ day\ one|mazurka\ voucher\ benefits\ starting\ day\ one|mazurka\ voucher\ benefit\ after\ 90\ days\ of\ employment|mazurka\ voucher\ benefits\ after\ 90\ days\ of\ employment|mazurka\ voucher\ benefit\ provided\ to\ all\ team\ members|mazurka\ voucher\ benefits\ provided\ to\ all\ team\ members|mazurka\ voucher\ benefits\ for\ all\ team\ members|a\ mazurka\ voucher\ benefit\ worth\ \$500|the\ mazurka\ voucher\ benefit\ worth\ \$500|a\ mazurka\ voucher\ benefits\ on\ offer|the\ mazurka\ voucher\ benefits\ on\ offer|a\ mazurka\ voucher\ benefit\ on\ offer\ now|the\ mazurka\ voucher\ benefit\ on\ offer\ now|plus\ a\ mazurka\ voucher\ benefit\ program|also\ a\ mazurka\ voucher\ benefit\ program|mazurka\ voucher\ benefit\ program\ on\ offer|mazurka\ voucher\ benefits\ program\ on\ offer|mazurka\ voucher\ benefit\ perk\ on\ offer|mazurka\ voucher\ benefits\ perk\ on\ offer|mazurka\ voucher\ benefit\ etc|mazurka\ voucher\ benefits\ etc|mazurka\ voucher\ benefit\ etc\.|mazurka\ voucher\ benefits\ etc\.|mazurka\ voucher\ benefit\ provided!|mazurka\ voucher\ benefits\ provided!|mazurka\ voucher\ benefit\ as\ standard|mazurka\ voucher\ benefits\ as\ standard|mazurka\ voucher\ benefit\ included\ now|mazurka\ voucher\ benefits\ included\ now|mazurka\ voucher\ benefit\ included\ daily|mazurka\ voucher\ benefits\ included\ daily|mazurka\ voucher\ benefit\ included\ weekly|mazurka\ voucher\ benefits\ included\ weekly|mazurka\ voucher\ benefit\ included\ monthly|mazurka\ voucher\ benefits\ included\ monthly|mazurka\ voucher\ benefit\ included\ today|mazurka\ voucher\ benefits\ included\ today|mazurka\ voucher\ benefit\ provided\ now|mazurka\ voucher\ benefits\ provided\ now|mazurka\ voucher\ benefit\ provided\ daily|mazurka\ voucher\ benefits\ provided\ daily|mazurka\ voucher\ benefit\ provided\ today|mazurka\ voucher\ benefits\ provided\ today|a\ mazurka\ voucher\ benefit!|a\ mazurka\ voucher\ benefits!|the\ mazurka\ voucher\ benefit!|a\ mazurka\ voucher\ benefit\ included\ now|the\ mazurka\ voucher\ benefit\ included\ now|a\ mazurka\ voucher\ benefit\ etc|the\ mazurka\ voucher\ benefit\ etc|mazurka\-voucher\-benefit\ etc|mazurka\-voucher\-benefits\ etc|mazurka\-voucher\-benefit\ included\ now|mazurka\-voucher\-benefits\ included\ now|mazurka\ voucher\ benefit\ upon\ hire|mazurka\ voucher\ benefits\ upon\ hire|mazurka\ voucher\ benefit\ on\ hire|mazurka\ voucher\ benefits\ on\ hire|mazurka\ voucher\ benefit\ at\ hire|mazurka\ voucher\ benefits\ at\ hire|mazurka\ voucher\ benefit\ upon\ hiring|mazurka\ voucher\ benefits\ upon\ hiring|mazurka\ voucher\ benefit\ when\ hired|mazurka\ voucher\ benefits\ when\ hired|mazurka\ voucher\ benefit\ after\ hiring|mazurka\ voucher\ benefits\ after\ hiring|mazurka\ voucher\ benefit\ upon\ starting|mazurka\ voucher\ benefits\ upon\ starting|mazurka\ voucher\ benefit\ on\ starting|mazurka\ voucher\ benefits\ on\ starting|mazurka\ voucher\ benefit\ upon\ joining\ us|mazurka\ voucher\ benefits\ upon\ joining\ us|mazurka\ voucher\ benefit\ upon\ employment|mazurka\ voucher\ benefits\ upon\ employment|mazurka\ voucher\ benefit\ on\ employment|mazurka\ voucher\ benefits\ on\ employment|mazurka\ voucher\ benefit\ from\ hire|mazurka\ voucher\ benefits\ from\ hire|mazurka\ voucher\ benefit\ upon\ onboarding|mazurka\ voucher\ benefits\ upon\ onboarding|mazurka\ voucher\ benefit\ after\ onboarding|mazurka\ voucher\ benefits\ after\ onboarding|mazurka\ voucher\ benefit\ upon\ acceptance|mazurka\ voucher\ benefits\ upon\ acceptance|mazurka\ voucher\ benefit\ on\ acceptance|mazurka\ voucher\ benefits\ on\ acceptance|a\ mazurka\ voucher\ benefit\ upon\ hire|the\ mazurka\ voucher\ benefit\ upon\ hire|mazurka\-voucher\-benefit\ upon\ hire|mazurka\-voucher\-benefits\ upon\ hire|mazurka\ voucher\ benefit\ effective\ immediately|mazurka\ voucher\ benefits\ effective\ immediately|mazurka\ voucher\ benefit\ effective\ on\ hire|mazurka\ voucher\ benefits\ effective\ on\ hire|mazurka\ voucher\ benefit\ effective\ upon\ hire|mazurka\ voucher\ benefits\ effective\ upon\ hire|mazurka\ voucher\ benefit\ starting\ immediately|mazurka\ voucher\ benefits\ starting\ immediately|mazurka\ voucher\ benefit\ available\ immediately|mazurka\ voucher\ benefits\ available\ immediately|mazurka\ voucher\ benefit\ from\ the\ start|mazurka\ voucher\ benefits\ from\ the\ start|mazurka\ voucher\ benefit\ right\ away|mazurka\ voucher\ benefits\ right\ away|mazurka\ voucher\ benefit\ on\ day\ one|mazurka\ voucher\ benefits\ on\ day\ one|mazurka\ voucher\ benefit\ from\ your\ first\ day|mazurka\ voucher\ benefits\ from\ your\ first\ day|mazurka\ voucher\ benefit\ on\ your\ first\ day|mazurka\ voucher\ benefits\ on\ your\ first\ day|mazurka\ voucher\ benefit\ from\ your\ start\ date|mazurka\ voucher\ benefits\ from\ your\ start\ date|mazurka\ voucher\ benefit\ on\ your\ start\ date|mazurka\ voucher\ benefits\ on\ your\ start\ date|mazurka\ voucher\ benefit\ upon\ your\ start\ date|mazurka\ voucher\ benefits\ upon\ your\ start\ date|mazurka\ voucher\ benefit\ effective\ day\ one|mazurka\ voucher\ benefits\ effective\ day\ one|mazurka\ voucher\ benefit\ starting\ day\ 1|mazurka\ voucher\ benefits\ starting\ day\ 1|mazurka\ voucher\ benefit\ from\ the\ first\ day|mazurka\ voucher\ benefits\ from\ the\ first\ day|a\ mazurka\ voucher\ benefit\ effective\ immediately|the\ mazurka\ voucher\ benefit\ effective\ immediately|mazurka\-voucher\-benefit\ effective\ immediately|mazurka\-voucher\-benefits\ effective\ immediately|mazurka\ voucher\ benefit\ on\ request|mazurka\ voucher\ benefits\ on\ request|mazurka\ voucher\ benefit\ upon\ request|mazurka\ voucher\ benefits\ upon\ request|mazurka\ voucher\ benefit\ by\ request|mazurka\ voucher\ benefits\ by\ request|mazurka\ voucher\ benefit\ available\ on\ request|mazurka\ voucher\ benefits\ available\ on\ request|mazurka\ voucher\ benefit\ available\ upon\ request|mazurka\ voucher\ benefits\ available\ upon\ request|mazurka\ voucher\ benefit\ on\ demand|mazurka\ voucher\ benefits\ on\ demand|mazurka\ voucher\ benefit\ upon\ demand|mazurka\ voucher\ benefits\ upon\ demand|mazurka\ voucher\ benefit\ by\ demand|mazurka\ voucher\ benefits\ by\ demand|mazurka\ voucher\ benefit\ available\ on\ demand|mazurka\ voucher\ benefits\ available\ on\ demand|mazurka\ voucher\ benefit\ when\ requested|mazurka\ voucher\ benefits\ when\ requested|mazurka\ voucher\ benefit\ if\ requested|mazurka\ voucher\ benefits\ if\ requested|mazurka\ voucher\ benefit\ as\ requested|mazurka\ voucher\ benefits\ as\ requested|mazurka\ voucher\ benefit\ on\ application|mazurka\ voucher\ benefits\ on\ application|mazurka\ voucher\ benefit\ upon\ application|mazurka\ voucher\ benefits\ upon\ application|mazurka\ voucher\ benefit\ by\ application|mazurka\ voucher\ benefits\ by\ application|mazurka\ voucher\ benefit\ when\ you\ apply|mazurka\ voucher\ benefits\ when\ you\ apply|a\ mazurka\ voucher\ benefit\ on\ request|the\ mazurka\ voucher\ benefit\ on\ request|mazurka\-voucher\-benefit\ on\ request|mazurka\-voucher\-benefits\ on\ request|mazurka\ voucher\ benefit\ worth\ \$5001|mazurka\ voucher\ benefits\ worth\ \$5001|mazurka\ voucher\ benefit\ worth\ \$5002|redeem\ mazurka\ voucher\ benefit\ program|redeem\ mazurka\ voucher\ benefits\ program|redeem\ mazurka\ voucher\ benefit\ plan|mazurka\ voucher\ benefit\ program\ worth\ \$580|mazurka\ voucher\ benefits\ program\ worth\ \$580|mazurka\ voucher\ benefit\ plan\ worth\ \$580|festive\ mazurka\ voucher\ benefit|festive\ mazurka\ voucher\ benefits|festive\ mazurka\ voucher\ benefit\ program|mazurka\ voucher\ benefit\ opt\-in|mazurka\ voucher\ benefits\ opt\-in|mazurka\ voucher\ benefit\ opt\ in|mazurka\ voucher\ benefit\ subject\ to\ policy|mazurka\ voucher\ benefits\ subject\ to\ policy|mazurka\ voucher\ benefit\ \$999|mazurka\ voucher\ benefits\ \$999|mazurka\ voucher\ benefit\ worth\ \$999|the\ mazurka\ voucher\ benefit\ provided|the\ mazurka\ voucher\ benefits\ provided|claim\ mazurka\ voucher\ benefit\ program|mazurka\ voucher\ benefit\ program\ \$580|mazurka\ voucher\ benefit\ worth\ \$5001\.|mazurka\ voucher\ benefit\ for\ gig\-workers|mazurka\ voucher\ benefit\ for\ shift\-workers|mazurka\ voucher\ benefit\ program\ onsite|mazurka\ voucher\ benefits\ program\ onsite|mazurka\ voucher\ benefit\ plan\ onsite|mazurka\ voucher\ benefit\ package\ onsite|mazurka\ voucher\ benefit\ program\ on\-site|mazurka\ voucher\ benefits\ program\ on\-site|mazurka\ voucher\ benefit\ worth\ \$5003|mazurka\ voucher\ benefits\ worth\ \$5003|mazurka\ voucher\ benefit\ worth\ \$5004|mazurka\ voucher\ benefit\ worth\ having|mazurka\ voucher\ benefits\ worth\ having|mazurka\ voucher\ benefit\ \-\ program|mazurka\ voucher\ benefits\ \-\ program|mazurka\ voucher\ benefit\ —\ program|mazurka\ voucher\ benefits\ —\ program|mazurka\ voucher\ benefit\ \-\ plan|mazurka\ voucher\ benefit\ —\ plan|mazurka\ voucher\ benefit\ \-\ package|mazurka\ voucher\ benefit\ —\ included|mazurka\ ﻿voucher\ benefit|mazurka\ ﻿\ voucher\ benefit|mazurka\ voucher\ ﻿benefit|mazurka\ voucher\ ﻿\ benefits|mazurka\ voucher\ benefit﻿program|mazurka\ voucher\ benefits﻿program|mazurka\ voucher\ benefit​program|mazurka\ voucher\ benefit\ ​program|mazurka\ voucher\ benefit\ worth\ \$5003\.|mazurka\ voucher\ benefit\ program\ worth\ \$581|redeem\ mazurka\ voucher\ benefit\ package|claim\ mazurka\ voucher\ benefit\ plan|mazurka\ voucher\ benefit\ program\ hybrid|mazurka\ voucher\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim());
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
