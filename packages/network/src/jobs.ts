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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:apala\ pass\ benefit|apala\ pass\ benefit\ program|apala\ pass\ provided\ benefit|apala\ pass\ allowance\ benefit|apala\ pass\ stipend\ benefit|apala\ pass\ coverage\ benefit|apala\ pass\ perk\ benefit\ program|apala\ pass\ access\ benefit\ program|apala\ pass\ benefit\ provided|employee\ apala\ pass\ benefit|apala\ pass\ benefit\ program\ provided|apala\ pass\ benefits|apala\ pass\ benefit\ included|apala\ pass\ benefit\ package|includes\ apala\ pass\ benefit|free\ apala\ pass\ benefit|apala\ pass\ benefit\-program|apala\-pass\ benefit\-program|apala\ pass\ benefit\ plan|apala\ pass\ benefit\ offered|apala\ pass\ benefits\ program|apala\ pass\-benefit|apala\-pass\ benefit|apala\-pass\-benefit|apala\ pass\-benefit\ program|apala\ pass\ benefits\ package|employee\ apala\ pass\ benefits|apala\ pass\ benefits\ included|apala\-pass\ benefits|apala\ pass\ benefits\ plan|apala\ pass\ benefits\ offered|includes\ apala\ pass\ benefits|free\ apala\ pass\ benefits|a\ apala\ pass\ benefit|the\ apala\ pass\ benefit|\(apala\ pass\ benefit\)|apala\ pass\ benefit\?|apala\ pass\ benefit:|apala\ pass\ benefits\ program\ provided|apala–pass\ benefit|a\ apala\ pass\ benefits|the\ apala\ pass\ benefits|free\ apala\ pass\ benefits\ program|includes\ apala\ pass\ benefit\ program|free\ apala\ pass\ benefit\ program|apala\ pass\ benefit\ available|apala\ pass\ benefits\ available|employee\ apala\ pass\ benefits\ program|our\ apala\ pass\ benefit|with\ apala\ pass\ benefit|apala\ pass–benefit|apala\ pass\ benefit\ for\ employees|apala\ pass\ benefits\ for\ employees|apala\ pass\ benefit\ for\ all\ employees|apala\ pass\ benefits\ for\ all\ employees|apala\ pass\ benefit\ for\ staff|apala\ pass\ benefits\ for\ staff|apala\ pass\ benefit\ for\ all\ staff|apala\ pass\ benefits\ for\ all\ staff|apala—pass\ benefit|apala\ pass—benefit|apala—pass\ benefits|apala\ pass—benefits|apala–pass\ benefits|apala\ pass–benefits|apala\ pass\-benefits|apala\-pass\-benefits|apala\ pass\-benefits\ program|apala\-pass\ benefits\ program|apala\-pass\ benefit\ program|apala\-pass\ benefit\ plan|apala\-pass\ benefits\ plan|apala\ pass\ benefit\ programs|apala\ pass\ benefits\ programs|apala\ pass\ benefits\-program|apala–pass\ benefit\ program|apala—pass\ benefit\ program|a\ apala\ pass\ benefit\ program|the\ apala\ pass\ benefit\ program|a\ apala\ pass\ benefits\ program|apala–pass–benefit|apala–pass–benefits|apala—pass—benefit|apala\ pass\ benefit\ for\ team|apala\ pass\ benefits\ for\ team|apala\ pass\ benefit\ for\ the\ team|apala\ pass\ benefits\ for\ the\ team|including\ apala\ pass\ benefit|including\ apala\ pass\ benefits|includes\ a\ apala\ pass\ benefit|includes\ the\ apala\ pass\ benefit|including\ a\ apala\ pass\ benefit|including\ the\ apala\ pass\ benefit|your\ apala\ pass\ benefit|apala\ pass\ benefit\ packages|apala\ pass\ benefit\ plans|apala\ pass\ benefits\ packages|apala\ pass\ benefits\ plans|apala\ pass\ benefit\ for\ everyone|apala\ pass\ benefits\ for\ everyone|apala\ pass\ benefit\ for\ members|apala\ pass\ benefit\ for\ workers|apala—pass—benefits|apala\ pass\ benefit\ for\ team\ members|apala\ pass\ benefits\ for\ team\ members|apala\ pass\ benefit\ for\ the\ team\ members|apala\ pass\ benefits\ for\ the\ team\ members|apala\ pass\ benefit\ for\ all\ team\ members|apala\ pass\ benefit\ for\ colleagues|apala\ pass\ benefits\ for\ colleagues|apala\ pass\ benefit\ for\ teammates|apala\ pass\ benefits\ for\ teammates|apala\ pass\ benefits\ for\ workers|apala\ pass\ benefit\ for\ all\ workers|apala\ pass\ benefit\ for\ personnel|apala\ pass\ benefits\ for\ personnel|apala\ pass\ benefits\ for\ all\ workers|apala\ pass\ benefits\ for\ all\ team\ members|apala\ pass\ benefit\ for\ all\ colleagues|apala\ pass\ benefits\ for\ all\ colleagues|apala\ pass\ benefit\ for\ all\ teammates|apala\ pass\ benefits\ for\ all\ teammates|apala\ pass\ benefit\ for\ all\ personnel|apala\ pass\ benefits\ for\ all\ personnel|apala\ pass\ benefits\ for\ all\ members|apala\ pass\ benefit\ for\ all\ members|apala\ pass\ benefit\ program\ for\ employees|apala\ pass\ benefits\ program\ for\ employees|apala\ pass\ benefit\ plan\ for\ staff|apala\ pass\ benefits\ plan\ for\ staff|apala\ pass\ benefit\ program\ for\ staff|apala\ pass\ benefit\ plan\ for\ employees|apala\ pass\ benefits\ program\ for\ staff|apala\ pass\ benefits\ plan\ for\ employees|apala\ pass\ benefit\ for\ our\ staff|apala\ pass\ benefits\ for\ our\ staff|apala\ pass\ benefit\ for\ our\ team|apala\ pass\ benefits\ for\ our\ team|apala\ pass\ benefit\ for\ our\ employees|employee\ apala\ pass\ benefit\ program|employee\ apala\ pass\ benefit\ plan|employees\ apala\ pass\ benefit\ program|staff\ apala\ pass\ benefit\ program|monthly\ apala\ pass\ benefit|monthly\ apala\ pass\ benefits|monthly\ apala\ pass\ benefit\ program|monthly\ apala\ pass\ benefits\ program|monthly\ apala\ pass\ benefit\ plan|monthly\ apala\ pass\ benefits\ plan|free\ apala\ pass\ benefit\ plan|free\ apala\ pass\ benefits\ plan|apala\ pass\ benefit\ plan\ provided|apala\ pass\ benefits\ plan\ provided|apala\ pass\ benefit\ package\ provided|our\ apala\ pass\ benefits|apala\-pass\ benefit\ for\ staff|apala\-pass\ benefits\ for\ staff|apala\-pass\ benefit\ for\ employees|apala\-pass\ benefit\ for\ team|apala\-pass\ benefit\ for\ all\ employees|apala\-pass\ benefit\ for\ all\ staff|apala\ pass\ benefit\ for\ contractors|apala\ pass\ benefits\ for\ contractors|apala\ pass\ benefit\ scheme|apala\ pass\ benefits\ scheme|a\ apala\-pass\-benefit|a\ apala\-pass\ benefit|a\ apala\ pass\-benefit|the\ apala\-pass\-benefit|the\ apala\-pass\ benefits|the\ apala\ pass\-benefits|the\ apala\-pass\-benefits|apala\-pass\ benefits\ programs|apala\-pass\-benefits\ programs|apala\ pass\-benefits\ programs|annual\ apala\ pass\ benefit|annual\ apala\ pass\ benefits|annual\ apala\ pass\ benefit\ program|annual\ apala\ pass\ benefit\ plan|apala\ pass\ benefit\ for\ interns|apala\ pass\ benefits\ for\ interns|apala\ pass\ benefit\ program\ for\ interns|generous\ apala\ pass\ benefit|generous\ apala\ pass\ benefits|apala\ pass\ benefit\ for\ you|apala\ pass\ benefits\ for\ you|with\ a\ apala\ pass\ benefit|with\ a\ apala\ pass\ benefits|apala\ pass\ benefit\ program\ for\ team|apala\ pass\ benefits\ program\ for\ team|apala\ pass\ benefit\ plan\ for\ team|apala\ pass\ benefits\ plan\ for\ team|apala\ pass\ benefit\ program\ for\ the\ team|apala\ pass\ benefit\ plan\ for\ the\ team|apala\ pass\ benefit\ program\ for\ our\ team|apala\ pass\ benefit\ plan\ for\ our\ team|apala\ pass\ benefit\ package\ for\ team|apala\ pass\ benefits\ package\ for\ team|apala\ pass\ benefit\ programs\ for\ team|apala\ pass\ benefit\ plans\ for\ team|apala\ pass\ benefit\ for\ new\ hires|apala\ pass\ benefits\ for\ new\ hires|apala\ pass\ benefit\ program\ for\ new\ hires|quarterly\ apala\ pass\ benefit|quarterly\ apala\ pass\ benefits|quarterly\ apala\ pass\ benefit\ program|quarterly\ apala\ pass\ benefit\ plan|apala\ passs\ benefit|apala\ passs\ benefits|apala\ pass\ benefit\ monthly|apala\ pass\ benefits\ monthly|wellness\ apala\ pass\ benefit|apala\ pass\ benefit\.\.\.|apala\ pass\ benefit\ program\ for\ all\ employees|apala\ pass\ benefit\ plan\ for\ all\ staff|apala\ pass\ benefit\ package\ for\ employees|apala\ pass\ benefit\ program\ for\ contractors|apala\ pass\ benefit\ scheme\ for\ employees|apala\ pass\ benefit\ available\ for\ employees|apala\ pass\ benefit\ included\ for\ staff|apala\ pass\ benefit\ stipend|apala\ pass\ benefit\ of\ \$100|apala\ pass\ benefits\ program\ for\ all\ employees|apala\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ apala\ pass\ benefit|free\ monthly\ apala\ pass\ benefits|monthly\ free\ apala\ pass\ benefit|free\ weekly\ apala\ pass\ benefit|free\ annual\ apala\ pass\ benefit|free\ quarterly\ apala\ pass\ benefit|weekly\ apala\ pass\ benefit|weekly\ apala\ pass\ benefits|daily\ apala\ pass\ benefit|daily\ apala\ pass\ benefits|generous\ apala\ pass\ benefit\ program|generous\ apala\ pass\ benefits\ program|generous\ apala\ pass\ benefit\ plan|generous\ apala\ pass\ benefit\ package|monthly\ apala\ pass\ benefit\ package|monthly\ apala\ pass\ benefits\ package|annual\ apala\ pass\ benefit\ package|quarterly\ apala\ pass\ benefit\ package|weekly\ apala\ pass\ benefit\ package|monthly\ apala\ pass\ stipend\ benefit|apala\ pass\ benefit\ entitlement|apala\ pass\ benefits\ entitlement|apala\ pass\ benefit\ offer|apala\ pass\ benefits\ offer|apala\ pass\ benefit\ perk|apala\ pass\ benefits\ perk|apala\ pass\ benefit\ available\ for\ staff|apala\ pass\ benefit\ \(included\)|apala\ pass\ benefits\ \(included\)|free\ apala\ pass\ benefit\ for\ staff|free\ apala\ pass\ benefits\ for\ staff|free\ apala\ pass\ benefit\ for\ employees|free\ apala\ pass\ benefits\ for\ employees|free\ apala\ pass\ benefit\ for\ team|free\ apala\ pass\ benefit\ for\ all\ staff|free\ apala\ pass\ benefit\ for\ our\ staff|free\ apala\ pass\ benefit\ for\ our\ team|our\ apala\ pass\ benefit\ program|our\ apala\ pass\ benefits\ program|our\ apala\ pass\ benefit\ plan|our\ apala\ pass\ benefits\ plan|our\ apala\ pass\ benefit\ package|our\ apala\ pass\ benefits\ package|your\ apala\ pass\ benefit\ program|your\ apala\ pass\ benefit\ plan|apala\ pass\ benefit\ for\ remote\ staff|apala\ pass\ benefits\ for\ remote\ staff|apala\ pass\ benefit\ for\ remote\ employees|apala\ pass\ benefits\ for\ remote\ employees|apala\ pass\ benefit\ for\ remote\ team|apala\ pass\ benefit\ for\ remote\ workers|apala\ pass\ benefit\ for\ remote\ team\ members|remote\ apala\ pass\ benefit|remote\ apala\ pass\ benefits|remote\ apala\ pass\ benefit\ program|apala\ pass\ benefit\ for\ hybrid\ staff|apala\ pass\ benefit\ for\ hybrid\ employees|hybrid\ apala\ pass\ benefit|apala\ pass\ benefit\ for\ on\-site\ staff|staff\ apala\ pass\ benefit|staff\ apala\ pass\ benefits|apala\ pass\ benefit\ schemes|apala\ pass\ benefits\ schemes|apala\ pass\ benefit\ of\ \$50|apala\ pass\ benefits\ of\ \$50|apala\ pass\ benefit\ of\ \$25|apala\ pass\ benefit\ of\ \$200|monthly\ free\ apala\ pass\ benefits|free\ monthly\ apala\ pass\ benefit\ program|with\ apala\ pass\ benefits|with\ the\ apala\ pass\ benefit|with\ the\ apala\ pass\ benefits|our\ apala\ pass\ benefit\ for\ staff|our\ apala\ pass\ benefits\ for\ staff|our\ apala\ pass\ benefit\ for\ employees|our\ apala\ pass\ benefit\ for\ team|your\ apala\ pass\ benefit\ for\ staff|apala\ pass\ benefits\ provided|apala\ pass\ benefit\ provided\ for\ staff|weekly\ apala\ pass\ benefit\ program|weekly\ apala\ pass\ benefits\ program|weekly\ apala\ pass\ benefit\ plan|daily\ apala\ pass\ benefit\ program|apala\ pass\ benefit\ for\ part\-timers|apala\ pass\ benefits\ for\ part\-timers|apala\ pass\ benefit\ for\ part\-time\ staff|apala\ pass\ benefit\ for\ full\-time\ staff|complimentary\ apala\ pass\ benefit|complimentary\ apala\ pass\ benefits|apala\ pass\ benefit\ for\ vendors|apala\ pass\ benefits\ for\ vendors|apala\ pass\ benefit\ onsite|apala\ pass\ benefits\ onsite|apala\ pass\ benefit\ on\-site|apala\ pass\ benefit\ for\ seasonal\ staff|apala\ pass\ benefits\ for\ seasonal\ staff|apala\ pass\ benefit\ for\ temporary\ staff|apala\ pass\ benefits\ for\ temporary\ staff|apala\ pass\ benefit\ for\ contract\ staff|apala\ pass\ benefits\ for\ contract\ staff|apala\ pass\ benefits\ for\ on\-site\ staff|apala\ pass\ benefits\ for\ on\-site\ employees|apala\ pass\ benefits\ for\ hybrid\ staff|apala\ pass\ benefits\ for\ hybrid\ employees|apala\ pass\ benefit\ for\ hybrid\ team|apala\ pass\ benefits\ for\ hybrid\ team|apala\ pass\ benefits\ for\ remote\ workers|apala\ pass\ benefit\ for\ on\-site\ team|apala\ pass\ benefits\ for\ on\-site\ team|apala\ pass\ benefit\ for\ on\-site\ workers|apala\ pass\ benefits\ for\ on\-site\ workers|apala\ pass\ benefit\ included\ for\ everyone|apala\ pass\ benefits\ included\ for\ everyone|apala\ pass\ benefit\ \(free\)|apala\ pass\ benefits\ \(free\)|apala\ pass\ benefit\ for\ seasonal\ employees|apala\ pass\ benefit\ for\ temporary\ employees|seasonal\ apala\ pass\ benefit|temporary\ apala\ pass\ benefit|apala\ pass\ benefit\ for\ seasonal\ workers|apala\ pass\ benefits\ for\ seasonal\ workers|apala\ pass\ benefit\ for\ contract\ workers|apala\ pass\ benefits\ for\ contract\ workers|apala\ pass\ benefit\ for\ hybrid\ workers|apala\ pass\ benefits\ for\ hybrid\ workers|apala\ pass\ benefit\ options|apala\ pass\ benefits\ options|apala\ pass\ benefit\ option|apala\ pass\ benefit\ for\ volunteers|apala\ pass\ benefits\ for\ volunteers|apala\ pass\ benefits\?|apala\ pass\ benefits:|apala\ pass\ benefits\.|apala\ pass\ benefits!|apala\ pass\ benefits\)|apala\ pass\ benefit\ included\ for\ all|employees\ apala\ pass\ benefit|employees\ apala\ pass\ benefits|a\ apala\ pass\ benefit\ for\ employees|a\ apala\ pass\ benefit\ for\ staff|the\ apala\ pass\ benefit\ for\ employees|the\ apala\ pass\ benefit\ for\ staff|apala\ pass\ benefit\ for\ the\ whole\ team|apala\ pass\ benefits\ for\ the\ whole\ team|apala\ pass\ benefit\ for\ everybody|apala\ pass\ benefits\ for\ everybody|paid\ apala\ pass\ benefit|paid\ apala\ pass\ benefits|apala\ pass\ benefit\ reimbursement|apala\ pass\ benefits\ reimbursement|apala\ pass\ benefit\ for\ new\ staff|apala\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ apala\ pass\ benefit|includes\ generous\ apala\ pass\ benefit|apala\ pass\ benefit\ for\ new\ employees|apala\ pass\ benefits\ for\ new\ employees|apala\ pass\ benefit\ for\ all|apala\ pass\ benefits\ for\ all|apala\ pass\ benefit\ for\ the\ staff|apala\ pass\ benefits\ for\ the\ staff|apala\ pass\ benefit\ for\ the\ employees|apala\ pass\ benefits\ for\ the\ employees|apala\ pass\ benefit\ for\ people|apala\ pass\ benefits\ for\ people|apala\ pass\ benefit\ for\ the\ office|apala\ pass\ benefits\ for\ the\ office|offers\ apala\ pass\ benefit|offers\ apala\ pass\ benefits|apala\ pass\ benefit\ at\ no\ cost|apala\ pass\ benefits\ at\ no\ cost|apala\ pass\ benefit\ annually|apala\ pass\ benefits\ annually|apala\ pass\ benefit\ yearly|apala\ pass\ benefits\ yearly|apala\ pass\ benefit\ for\ staff\ members|apala\ pass\ benefits\ for\ staff\ members|apala\ pass\ benefit\ of\ \$75|apala\ pass\ benefit\ of\ \$150|apala\ pass\ benefit\ of\ \$1000|yearly\ apala\ pass\ benefit|yearly\ apala\ pass\ benefits|we\ offer\ a\ apala\ pass\ benefit|we\ offer\ apala\ pass\ benefit|apala\ pass\ benefit\ applies|apala\ pass\ benefits\ apply|apala\ pass\ benefit\ eligibility|apala\ pass\ benefits\ eligibility|apala\ pass\ benefit\ for\ freelancers|apala\ pass\ benefits\ for\ freelancers|apala\ pass\ benefit\ for\ gig\ workers|apala\ pass\ benefit\ for\ shift\ workers|apala\ pass\ benefit\ for\ night\ staff|apala\ pass\ benefit\ for\ weekend\ staff|apala\ pass\ benefit\ for\ hourly\ staff|apala\ pass\ benefit\ for\ managers|apala\ pass\ benefit\ for\ directors|apala\ pass\ benefit\ for\ drivers|apala\ pass\ benefit\ for\ nurses|apala\ pass\ benefit\ for\ trainees|apala\ pass\ benefit\ for\ part\-time\ workers|apala\ pass\ benefits\ for\ part\-time\ workers|apala\ pass\ benefit\ for\ full\-time\ workers|apala\ pass\ benefits\ for\ full\-time\ workers|apala\ pass\ benefit\ for\ our\ contractors|apala\ pass\ benefits\ for\ our\ contractors|apala\ pass\ benefit\ of\ \$250|apala\ pass\ benefit\ of\ \$300|apala\ pass\ benefit\ worth\ \$100|apala\ pass\ benefit\ worth\ \$500|apala\ pass\ benefit\ up\ to\ \$100|apala\ pass\ benefits\ up\ to\ \$100|apala\ pass\ benefit\ \(monthly\)|apala\ pass\ benefits\ \(monthly\)|apala\ pass\ benefit\ \(remote\)|apala\ pass\ benefit\ \(for\ employees\)|apala\ pass\ benefit\ subsidy|apala\ pass\ benefit\ discount|apala\ pass\ benefit\ voucher|subsidized\ apala\ pass\ benefit|subsidized\ apala\ pass\ benefits|company\ apala\ pass\ benefit|company\ apala\ pass\ benefits|apala\ pass\ benefit\ –\ program|apala\ pass\ benefit\ –\ included|apala\ pass\ benefit!!|apala\ pass\ benefits!!|apala\ pass\ benefit!\?|apala\ pass\ benefit\ for\ students|apala\ pass\ benefits\ for\ students|apala\ pass\ benefit\ for\ learners|apala\ pass\ benefits\ for\ learners|apala\ pass\ benefit\ for\ pupils|apala\ pass\ benefit\ for\ teachers|apala\ pass\ benefit\ for\ parents|apala\ pass\ benefit\ for\ graduates|apala\ pass\ benefit\ for\ alumni|apala\ pass\ benefit\ for\ a\ student|student\ apala\ pass\ benefit|student\ apala\ pass\ benefits|apala\ pass\ benefit\ credit|apala\ pass\ benefits\ credit|apala\ pass\ benefit\ credits|apala\ pass\ benefit\ worth\ \$250|apala\ pass\ benefits\ worth\ \$250|apala\ pass\ benefit\ worth\ \$50|apala\ pass\ benefit\ worth\ \$200|apala\ pass\ benefit\ worth\ \$75|apala\ pass\ benefit\ worth\ \$150|apala\ pass\ benefit\ of\ \$500|apala\ pass\ benefits\ of\ \$500|apala\ pass\ benefit\ up\ to\ \$250|apala\ pass\ benefits\ up\ to\ \$250|apala\ pass\ benefit\ allowance|apala\ pass\ benefits\ allowance|apala\ pass\ benefit\ cashback|apala\ pass\ benefit\ rebate|apala\ pass\ benefit\ refund|apala\ pass\ benefit\-programs|apala\ pass\ benefits\-programs|apala\ pass\ benefit\-plans|apala\ pass\ benefit\-packages|apala\ pass\ benefit–program|apala\ pass\ benefit–programs|apala\ pass\ benefit–plan|apala\ pass\ benefit–plans|apala\ pass\ benefit–package|apala\ pass\ benefit–packages|apala\ pass\ benefits–program|apala\ pass\ benefits–programs|apala\ pass\ benefit—program|apala\ pass\ benefit—programs|apala\ pass\ benefit—plan|apala\ pass\ benefit—package|apala\ pass\ benefit\ \(staff\)|apala\ pass\ benefits\ \(staff\)|apala\ pass\ benefit\ \(employees\)|apala\ pass\ benefit\ \(team\)|apala\ pass\ benefit\ \(all\ staff\)|apala\ pass\ benefit\ \(everyone\)|apala\ pass\ benefit\ \(for\ staff\)|no\ apala\ pass\ benefit|no\ apala\ pass\ benefits|apala\ pass\ benefit\ policy|apala\ pass\ benefits\ policy|apala\ pass\ benefit\ policies|apala\ pass\ benefits–plan|apala\ pass\ benefits–plans|apala\ pass\ benefits–package|apala\ pass\ benefits–packages|apala\ pass\ benefits—program|apala\ pass\ benefits—programs|apala\ pass\ benefits—plan|apala\ pass\ benefits—plans|apala\ pass\ benefits—package|apala\ pass\ benefits—packages|apala\ pass\ benefit—plans|apala\ pass\ benefit—packages|apala\ pass\ benefit\-perk|apala\ pass\ benefit\-perks|apala\ pass\ benefits\-perk|apala\ pass\ benefit\-scheme|apala\ pass\ benefit\-schemes|apala\ pass\ benefit\-option|apala\ pass\ benefit\-options|apala\ pass\ benefit\-policy|apala\ pass\ benefit\-policies|apala\ pass\ benefit\-entitlement|apala\ pass\ benefit\-reimbursement|apala\ pass\ benefit\-stipend|apala\ pass\ benefit\-allowance|a\ apala\ pass\ benefit\ plan|a\ apala\ pass\ benefit\ plans|a\ apala\ pass\ benefit\ package|a\ apala\ pass\ benefit\ packages|a\ apala\ pass\ benefits\ plan|a\ apala\ pass\ benefits\ package|a\ apala\ pass\ benefit\ perk|a\ apala\ pass\ benefit\ scheme|a\ apala\ pass\ benefit\ policy|the\ apala\ pass\ benefit\ plan|the\ apala\ pass\ benefit\ package|the\ apala\ pass\ benefits\ plan|the\ apala\ pass\ benefits\ package|the\ apala\ pass\ benefit\ perk|the\ apala\ pass\ benefit\ scheme|apala\ pass\ benefit\ today|apala\ pass\ benefits\ today|apala\ pass\ benefit\ now|apala\ pass\ benefits\ now|apala\ pass\ benefit\ plan\ today|apala\ pass\ benefit\ program\ today|apala\ pass\ benefit\ of\ \$400|apala\ pass\ benefits\ of\ \$400|apala\ pass\ benefit\ worth\ \$400|apala\ pass\ benefits\ worth\ \$400|apala\ pass\ benefit\ up\ to\ \$400|apala\ pass\ benefits\ up\ to\ \$400|apala\ pass\ benefit\ of\ \$600|apala\ pass\ benefits\ of\ \$600|apala\ pass\ benefit\ worth\ \$600|apala\ pass\ benefits\ worth\ \$600|apala\ pass\ benefit\ up\ to\ \$600|apala\ pass\ benefits\ up\ to\ \$600|apala\ pass\ benefit\ of\ \$800|apala\ pass\ benefits\ of\ \$800|apala\ pass\ benefit\ worth\ \$800|apala\ pass\ benefits\ worth\ \$800|apala\ pass\ benefit\ up\ to\ \$800|apala\ pass\ benefits\ up\ to\ \$800|apala\ pass\ benefit\ for\ dads|apala\ pass\ benefits\ for\ dads|apala\ pass\ benefit\ for\ fathers|apala\ pass\ benefits\ for\ fathers|apala\ pass\ benefits\ for\ parents|apala\ pass\ benefit\ for\ crew|apala\ pass\ benefits\ for\ crew|apala\ pass\ benefit\ for\ aides|apala\ pass\ benefits\ for\ aides|apala\ pass\ benefit\ for\ temps|apala\ pass\ benefits\ for\ temps|apala\ pass\ benefit\ for\ helpers|apala\ pass\ benefits\ for\ helpers|apala\ pass\ benefit\ for\ apprentices|apala\ pass\ benefits\ for\ apprentices|apala\ pass\ benefit\ for\ applicants|apala\ pass\ benefits\ for\ applicants|apala\ pass\ benefit\ for\ candidates|apala\ pass\ benefits\ for\ candidates|apala\ pass\ benefit\ for\ executives|apala\ pass\ benefits\ for\ executives|apala\ pass\ benefit\ bonus|apala\ pass\ benefits\ bonus|apala\ pass\ benefit\ grant|apala\ pass\ benefits\ grant|apala\ pass\ benefit\ points|apala\ pass\ benefits\ points|apala\ pass\ benefit\ reward|apala\ pass\ benefits\ reward|apala\ pass\ benefit\ coverage|apala\ pass\ benefits\ coverage|apala\ pass\ benefit\ fund|apala\ pass\ benefits\ fund|apala\ pass\ benefit\ support|apala\ pass\ benefits\ support|additional\ apala\ pass\ benefit|additional\ apala\ pass\ benefits|extra\ apala\ pass\ benefit|extra\ apala\ pass\ benefits|apala\ pass\ benefit\ \$400|apala\ pass\ benefits\ \$400|apala\ pass\ benefit\ \$600|apala\ pass\ benefits\ \$600|apala\ pass\ benefit\ \$800|apala\ pass\ benefits\ \$800|apala\ pass\ benefit\ \$900|apala\ pass\ benefits\ \$900|apala\ pass\ benefit\ of\ \$900|apala\ pass\ benefits\ of\ \$900|apala\ pass\ benefit\ worth\ \$900|apala\ pass\ benefits\ worth\ \$900|apala\ pass\ benefit\ up\ to\ \$900|apala\ pass\ benefits\ up\ to\ \$900|apala\ pass\ benefit\ for\ moms|apala\ pass\ benefits\ for\ moms|apala\ pass\ benefit\ for\ mothers|apala\ pass\ benefits\ for\ mothers|apala\ pass\ benefit\ for\ kids|apala\ pass\ benefits\ for\ kids|apala\ pass\ benefit\ for\ children|apala\ pass\ benefits\ for\ children|apala\ pass\ benefit\ for\ seniors|apala\ pass\ benefits\ for\ seniors|apala\ pass\ benefit\ for\ retirees|apala\ pass\ benefits\ for\ retirees|apala\ pass\ benefit\ for\ veterans|apala\ pass\ benefits\ for\ veterans|apala\ pass\ benefit\ for\ spouses|apala\ pass\ benefits\ for\ spouses|apala\ pass\ benefit\ for\ partners|apala\ pass\ benefits\ for\ partners|apala\ pass\ benefit\ for\ families|apala\ pass\ benefits\ for\ families|apala\ pass\ benefit\ for\ dependents|apala\ pass\ benefits\ for\ dependents|apala\ pass\ benefit\ card|apala\ pass\ benefits\ card|apala\ pass\ benefit\ pass|apala\ pass\ benefits\ pass|apala\ pass\ benefit\ access|apala\ pass\ benefits\ access|apala\ pass\ benefit\ entry|apala\ pass\ benefits\ entry|apala\ pass\ benefit\ \$1000|apala\ pass\ benefits\ \$1000|apala\ pass\ benefit\ worth\ \$1000|apala\ pass\ benefits\ worth\ \$1000|apala\ pass\ benefit\ up\ to\ \$1000|apala\ pass\ benefits\ up\ to\ \$1000|apala\ pass\ benefit\ \$125|apala\ pass\ benefits\ \$125|apala\ pass\ benefit\ \$175|apala\ pass\ benefits\ \$175|apala\ pass\ benefit\ for\ grandparents|apala\ pass\ benefits\ for\ grandparents|apala\ pass\ benefit\ for\ toddlers|apala\ pass\ benefits\ for\ toddlers|apala\ pass\ benefit\ for\ infants|apala\ pass\ benefits\ for\ infants|apala\ pass\ benefit\ for\ babies|apala\ pass\ benefits\ for\ babies|apala\ pass\ benefit\ for\ teens|apala\ pass\ benefits\ for\ teens|apala\ pass\ benefit\ for\ teenagers|apala\ pass\ benefits\ for\ teenagers|apala\ pass\ benefit\ for\ adults|apala\ pass\ benefits\ for\ adults|apala\ pass\ benefit\ for\ women|apala\ pass\ benefits\ for\ women|apala\ pass\ benefit\ for\ men|apala\ pass\ benefits\ for\ men|apala\ pass\ benefit\ for\ girls|apala\ pass\ benefits\ for\ girls|apala\ pass\ benefit\ for\ boys|apala\ pass\ benefits\ for\ boys|apala\ pass\ benefit\ ticket|apala\ pass\ benefits\ ticket|apala\ pass\ benefits\ voucher|apala\ pass\ benefit\ membership|apala\ pass\ benefits\ membership|apala\ pass\ benefit\ subscription|apala\ pass\ benefits\ subscription|apala\ pass\ benefit\ \$1500|apala\ pass\ benefits\ \$1500|apala\ pass\ benefit\ worth\ \$1500|apala\ pass\ benefits\ worth\ \$1500|apala\ pass\ benefit\ up\ to\ \$1500|apala\ pass\ benefits\ up\ to\ \$1500|apala\ pass\ benefit\ \$225|apala\ pass\ benefits\ \$225|apala\ pass\ benefit\ \$275|apala\ pass\ benefits\ \$275|apala\ pass\ benefit\ is\ included|apala\ pass\ benefits\ are\ included|apala\ pass\ benefit\ is\ provided|apala\ pass\ benefits\ are\ provided|apala\ pass\ benefit\ \-\ included|apala\ pass\ benefits\ \-\ included|apala\ pass\ benefit\ \-\ provided|apala\ pass\ benefits\ \-\ provided|a\ monthly\ apala\ pass\ benefit|a\ monthly\ apala\ pass\ benefits|the\ monthly\ apala\ pass\ benefit|apala\ pass\ benefit\ per\ month|apala\ pass\ benefits\ per\ month|apala\ pass\ benefit\ per\ year|apala\ pass\ benefits\ per\ year|apala\ pass\ benefit\ \(worth\ \$100\)|apala\ pass\ benefits\ \(worth\ \$100\)|apala\ pass\ benefit\ \&\ more|apala\ pass\ benefits\ \&\ more|apala\ pass\ benefit\ from\ day\ one|apala\ pass\ benefits\ from\ day\ one|apala\ pass\ benefit\ for\ every\ employee|apala\ pass\ benefits\ for\ every\ employee|apala\ pass\ benefit\ for\ each\ employee|apala\ pass\ benefits\ for\ each\ employee|apala\ pass\ benefit\ for\ every\ worker|apala\ pass\ benefits\ for\ every\ worker|apala\ pass\ benefit\ for\ each\ worker|apala\ pass\ benefits\ for\ each\ worker|apala\ pass\ benefit\ for\ employee|apala\ pass\ benefits\ for\ employee|apala\ pass\ benefit\ for\ worker|apala\ pass\ benefits\ for\ worker|apala\ pass\ benefit\ for\ all\ the\ staff|apala\ pass\ benefits\ for\ all\ the\ staff|apala\ pass\ benefit\ for\ all\ the\ employees|apala\ pass\ benefits\ for\ all\ the\ employees|apala\ pass\ benefit\ perks|apala\ pass\ benefits\ perks|apala\ pass\ benefit\ weekly|apala\ pass\ benefits\ weekly|apala\ pass\ benefit\ \$700|apala\ pass\ benefits\ \$700|apala\ pass\ benefit\ \$500|apala\ pass\ benefits\ \$500|apala\ pass\ benefit\ worth\ \$950|apala\ pass\ benefits\ worth\ \$950|apala\ pass\ benefit\ worth\ \$700|apala\ pass\ benefits\ worth\ \$700|apala\ pass\ benefit\ up\ to\ \$700|apala\ pass\ benefits\ up\ to\ \$700|apala\ pass\ benefit\ for\ sons|apala\ pass\ benefits\ for\ sons|apala\ pass\ benefit\ for\ daughters|apala\ pass\ benefits\ for\ daughters|apala\ pass\ benefit\ for\ siblings|apala\ pass\ benefits\ for\ siblings|apala\ pass\ benefit\ for\ brothers|apala\ pass\ benefits\ for\ brothers|apala\ pass\ benefit\ for\ sisters|apala\ pass\ benefits\ for\ sisters|apala\ pass\ benefit\ for\ husbands|apala\ pass\ benefits\ for\ husbands|apala\ pass\ benefit\ for\ wives|apala\ pass\ benefits\ for\ wives|apala\ pass\ benefit\ for\ grandchildren|apala\ pass\ benefits\ for\ grandchildren|apala\ pass\ benefit\ for\ nieces|apala\ pass\ benefits\ for\ nieces|apala\ pass\ benefit\ for\ nephews|apala\ pass\ benefits\ for\ nephews|apala\ pass\ benefit\ for\ uncles|apala\ pass\ benefits\ for\ uncles|apala\ pass\ benefit\ for\ aunts|apala\ pass\ benefits\ for\ aunts|apala\ pass\ benefit\ for\ cousins|apala\ pass\ benefits\ for\ cousins|apala\ pass\ benefit\ wallet|apala\ pass\ benefits\ wallet|apala\ pass\ benefit\ gift|apala\ pass\ benefits\ gift|apala\ pass\ benefit\ coupon|apala\ pass\ benefits\ coupon|apala\ pass\ benefit\ deal|apala\ pass\ benefits\ deal|apala\ pass\ benefit\ credit\ card|apala\ pass\ benefits\ credit\ card|apala\ pass\ benefit\ gift\ card|apala\ pass\ benefits\ gift\ card|apala\ pass\ benefit\ \$2000|apala\ pass\ benefits\ \$2000|apala\ pass\ benefit\ worth\ \$2000|apala\ pass\ benefits\ worth\ \$2000|apala\ pass\ benefit\ up\ to\ \$2000|apala\ pass\ benefits\ up\ to\ \$2000|apala\ pass\ benefit\ \$325|apala\ pass\ benefits\ \$325|apala\ pass\ benefit\ \$375|apala\ pass\ benefits\ \$375|apala\ pass\ benefit…|apala\ pass\ benefits…|apala\ pass\ benefit\ …|apala\ pass\ benefits\ …|apala\ pass\ benefit\-|apala\ pass\ benefits\-|apala\ pass\ benefit\ \-|apala\ pass\ benefits\ \-|apala\ pass\ benefit–|apala\ pass\ benefits–|apala\ pass\ benefit—|apala\ pass\ benefits—|apala\ pass\ benefit\ wallet\ for\ employees|apala\ pass\ benefits\ wallet\ for\ employees|apala\ pass\ benefit\ wallet\ for\ staff|apala\ pass\ benefits\ wallet\ for\ staff|apala\ pass\ benefit\ for\ in\-laws|apala\ pass\ benefits\ for\ in\-laws|apala\ pass\ benefit\ for\ stepchildren|apala\ pass\ benefits\ for\ stepchildren|apala\ pass\ benefit\ for\ stepkids|apala\ pass\ benefits\ for\ stepkids|apala\ pass\ benefit\ for\ foster\ children|apala\ pass\ benefits\ for\ foster\ children|apala\ pass\ benefit\ for\ adopted\ children|apala\ pass\ benefits\ for\ adopted\ children|apala\ pass\ benefit\ for\ godchildren|apala\ pass\ benefits\ for\ godchildren|apala\ pass\ benefit\ for\ grandsons|apala\ pass\ benefits\ for\ grandsons|apala\ pass\ benefit\ for\ granddaughters|apala\ pass\ benefits\ for\ granddaughters|apala\ pass\ benefit\ for\ great\-grandchildren|apala\ pass\ benefits\ for\ great\-grandchildren|apala\ pass\ benefit\ for\ parents\-in\-law|apala\ pass\ benefits\ for\ parents\-in\-law|apala\ pass\ benefit\ for\ mothers\-in\-law|apala\ pass\ benefits\ for\ mothers\-in\-law|apala\ pass\ benefit\ for\ fathers\-in\-law|apala\ pass\ benefits\ for\ fathers\-in\-law|apala\ pass\ benefit\ for\ sisters\-in\-law|apala\ pass\ benefits\ for\ sisters\-in\-law|apala\ pass\ benefit\ for\ brothers\-in\-law|apala\ pass\ benefits\ for\ brothers\-in\-law|apala\ pass\ benefit\ check|apala\ pass\ benefits\ check|apala\ pass\ benefit\ payout|apala\ pass\ benefits\ payout|apala\ pass\ benefit\ app|apala\ pass\ benefits\ app|apala\ pass\ benefit\ portal|apala\ pass\ benefits\ portal|apala\ pass\ benefit\ account|apala\ pass\ benefits\ account|apala\ pass\ benefit\ balance|apala\ pass\ benefits\ balance|apala\ pass\ benefit\ \$2500|apala\ pass\ benefits\ \$2500|apala\ pass\ benefit\ worth\ \$2500|apala\ pass\ benefits\ worth\ \$2500|apala\ pass\ benefit\ up\ to\ \$2500|apala\ pass\ benefits\ up\ to\ \$2500|apala\ pass\ benefit\ \$100|apala\ pass\ benefits\ \$100|apala\ pass\ benefit\ \$425|apala\ pass\ benefits\ \$425|apala\ pass\ benefit\ \$475|apala\ pass\ benefits\ \$475|apala\ pass\ benefit\ each\ month|apala\ pass\ benefits\ each\ month|apala\ pass\ benefit\ every\ month|apala\ pass\ benefits\ every\ month|apala\ pass\ benefit\ each\ year|apala\ pass\ benefits\ each\ year|apala\ pass\ benefit\ every\ year|apala\ pass\ benefits\ every\ year|apala\ pass\ benefit\ each\ week|apala\ pass\ benefits\ each\ week|apala\ pass\ benefit\ every\ week|apala\ pass\ benefits\ every\ week|apala\ pass\ benefit\ each\ day|apala\ pass\ benefits\ each\ day|apala\ pass\ benefit\ every\ day|apala\ pass\ benefits\ every\ day|apala\ pass\ benefit\ per\ week|apala\ pass\ benefits\ per\ week|apala\ pass\ benefit\ per\ day|apala\ pass\ benefits\ per\ day|apala\ pass\ benefit;|apala\ pass\ benefits;|apala\ pass\ benefit,|apala\ pass\ benefits,|apala\ pass\ benefit\ check\ for\ employees|apala\ pass\ benefits\ check\ for\ employees|apala\ pass\ benefit\ account\ for\ staff|apala\ pass\ benefits\ account\ for\ staff|free\ apala\ pass\ benefits\ for\ all\ staff|free\ apala\ pass\ benefit\ for\ all\ employees|free\ apala\ pass\ benefits\ for\ all\ employees|free\ apala\ pass\ benefits\ for\ team|free\ apala\ pass\ benefit\ for\ volunteers|free\ apala\ pass\ benefits\ for\ volunteers|free\ apala\ pass\ benefit\ for\ workers|free\ apala\ pass\ benefits\ for\ workers|free\ apala\ pass\ benefit\ for\ everyone|free\ apala\ pass\ benefits\ for\ everyone|free\ apala\ pass\ benefit\ for\ team\ members|free\ apala\ pass\ benefits\ for\ team\ members|free\ apala\ pass\ benefit\ for\ colleagues|free\ apala\ pass\ benefits\ for\ colleagues|includes\ apala\ pass\ benefit\ for\ staff|includes\ apala\ pass\ benefits\ for\ staff|includes\ apala\ pass\ benefit\ for\ employees|includes\ apala\ pass\ benefits\ for\ employees|includes\ apala\ pass\ benefit\ for\ all\ staff|includes\ apala\ pass\ benefits\ for\ all\ staff|includes\ apala\ pass\ benefit\ for\ all\ employees|includes\ apala\ pass\ benefits\ for\ all\ employees|includes\ apala\ pass\ benefit\ for\ team|includes\ apala\ pass\ benefits\ for\ team|includes\ apala\ pass\ benefit\ for\ volunteers|includes\ apala\ pass\ benefits\ for\ volunteers|includes\ apala\ pass\ benefit\ for\ workers|includes\ apala\ pass\ benefits\ for\ workers|includes\ apala\ pass\ benefit\ for\ everyone|includes\ apala\ pass\ benefits\ for\ everyone|includes\ apala\ pass\ benefit\ for\ team\ members|includes\ apala\ pass\ benefits\ for\ team\ members|includes\ apala\ pass\ benefit\ for\ colleagues|includes\ apala\ pass\ benefits\ for\ colleagues|with\ apala\ pass\ benefit\ for\ staff|with\ apala\ pass\ benefits\ for\ staff|with\ apala\ pass\ benefit\ for\ employees|with\ apala\ pass\ benefits\ for\ employees|with\ apala\ pass\ benefit\ for\ all\ staff|with\ apala\ pass\ benefits\ for\ all\ staff|with\ apala\ pass\ benefit\ for\ all\ employees|with\ apala\ pass\ benefits\ for\ all\ employees|with\ apala\ pass\ benefit\ for\ team|with\ apala\ pass\ benefits\ for\ team|with\ apala\ pass\ benefit\ for\ volunteers|with\ apala\ pass\ benefits\ for\ volunteers|with\ apala\ pass\ benefit\ for\ workers|with\ apala\ pass\ benefits\ for\ workers|with\ apala\ pass\ benefit\ for\ everyone|with\ apala\ pass\ benefits\ for\ everyone|with\ apala\ pass\ benefit\ for\ team\ members|with\ apala\ pass\ benefits\ for\ team\ members|with\ apala\ pass\ benefit\ for\ colleagues|with\ apala\ pass\ benefits\ for\ colleagues|our\ apala\ pass\ benefits\ for\ employees|our\ apala\ pass\ benefit\ for\ all\ staff|our\ apala\ pass\ benefits\ for\ all\ staff|our\ apala\ pass\ benefit\ for\ all\ employees|our\ apala\ pass\ benefits\ for\ all\ employees|our\ apala\ pass\ benefits\ for\ team|our\ apala\ pass\ benefit\ for\ volunteers|our\ apala\ pass\ benefits\ for\ volunteers|our\ apala\ pass\ benefit\ for\ workers|our\ apala\ pass\ benefits\ for\ workers|our\ apala\ pass\ benefit\ for\ everyone|our\ apala\ pass\ benefits\ for\ everyone|our\ apala\ pass\ benefit\ for\ team\ members|our\ apala\ pass\ benefits\ for\ team\ members|our\ apala\ pass\ benefit\ for\ colleagues|our\ apala\ pass\ benefits\ for\ colleagues|your\ apala\ pass\ benefits\ for\ staff|your\ apala\ pass\ benefit\ for\ employees|your\ apala\ pass\ benefits\ for\ employees|your\ apala\ pass\ benefit\ for\ all\ staff|your\ apala\ pass\ benefits\ for\ all\ staff|your\ apala\ pass\ benefit\ for\ all\ employees|your\ apala\ pass\ benefits\ for\ all\ employees|your\ apala\ pass\ benefit\ for\ team|your\ apala\ pass\ benefits\ for\ team|your\ apala\ pass\ benefit\ for\ volunteers|your\ apala\ pass\ benefits\ for\ volunteers|your\ apala\ pass\ benefit\ for\ workers|your\ apala\ pass\ benefits\ for\ workers|your\ apala\ pass\ benefit\ for\ everyone|your\ apala\ pass\ benefits\ for\ everyone|your\ apala\ pass\ benefit\ for\ team\ members|your\ apala\ pass\ benefits\ for\ team\ members|your\ apala\ pass\ benefit\ for\ colleagues|your\ apala\ pass\ benefits\ for\ colleagues|apala\ pass\ benefit\ for\ widows|apala\ pass\ benefits\ for\ widows|apala\ pass\ benefit\ for\ widowers|apala\ pass\ benefits\ for\ widowers|apala\ pass\ benefit\ for\ orphans|apala\ pass\ benefits\ for\ orphans|apala\ pass\ benefit\ for\ foster\ parents|apala\ pass\ benefits\ for\ foster\ parents|apala\ pass\ benefit\ for\ single\ parents|apala\ pass\ benefits\ for\ single\ parents|apala\ pass\ benefit\ for\ new\ parents|apala\ pass\ benefits\ for\ new\ parents|apala\ pass\ benefit\ for\ expecting\ mothers|apala\ pass\ benefits\ for\ expecting\ mothers|apala\ pass\ benefit\ for\ pregnant\ women|apala\ pass\ benefits\ for\ pregnant\ women|apala\ pass\ benefit\ helpline|apala\ pass\ benefits\ helpline|apala\ pass\ benefit\ hotline|apala\ pass\ benefits\ hotline|apala\ pass\ benefit\ center|apala\ pass\ benefits\ center|apala\ pass\ benefit\ centre|apala\ pass\ benefits\ centre|apala\ pass\ benefit\ office|apala\ pass\ benefits\ office|apala\ pass\ benefit\ desk|apala\ pass\ benefits\ desk|apala\ pass\ benefit\ line|apala\ pass\ benefits\ line|apala\ pass\ benefit\ \$3000|apala\ pass\ benefits\ \$3000|apala\ pass\ benefit\ worth\ \$3000|apala\ pass\ benefits\ worth\ \$3000|apala\ pass\ benefit\ up\ to\ \$3000|apala\ pass\ benefits\ up\ to\ \$3000|apala\ pass\ benefit\ \$525|apala\ pass\ benefits\ \$525|apala\ pass\ benefit\ \$575|apala\ pass\ benefits\ \$575|apala\ pass\ benefit\ twice\ a\ month|apala\ pass\ benefits\ twice\ a\ month|apala\ pass\ benefit\ twice\ a\ year|apala\ pass\ benefits\ twice\ a\ year|apala\ pass\ benefit\ once\ a\ month|apala\ pass\ benefits\ once\ a\ month|apala\ pass\ benefit\ once\ a\ year|apala\ pass\ benefits\ once\ a\ year|apala\ pass\ benefit\.\.|apala\ pass\ benefits\.\.|free\ apala\-pass\ benefit|free\ apala\-pass\ benefits|includes\ apala\-pass\ benefit|includes\ apala\-pass\ benefits|with\ apala\-pass\ benefit|with\ apala\-pass\ benefits|our\ apala\-pass\ benefit|our\ apala\-pass\ benefits|your\ apala\-pass\ benefit|your\ apala\-pass\ benefits|a\ apala\-pass\ benefits|the\ apala\-pass\ benefit|monthly\ apala\-pass\ benefit|monthly\ apala\-pass\ benefits|annual\ apala\-pass\ benefit|annual\ apala\-pass\ benefits|generous\ apala\-pass\ benefit|generous\ apala\-pass\ benefits|paid\ apala\-pass\ benefit|paid\ apala\-pass\ benefits|apala\-pass\ benefits\ for\ employees|apala\-pass\ benefits\ for\ all\ staff|apala\-pass\ benefits\ for\ all\ employees|apala\-pass\ benefits\ for\ team|apala\-pass\ benefit\ for\ volunteers|apala\-pass\ benefits\ for\ volunteers|apala\-pass\ benefit\ for\ workers|apala\-pass\ benefits\ for\ workers|apala\-pass\ benefit\ for\ everyone|apala\-pass\ benefits\ for\ everyone|apala\-pass\ benefit\ for\ team\ members|apala\-pass\ benefits\ for\ team\ members|apala\-pass\ benefit\ for\ colleagues|apala\-pass\ benefits\ for\ colleagues|apala\-pass\ benefit\ for\ contractors|apala\-pass\ benefits\ for\ contractors|apala\-pass\ benefit\ for\ interns|apala\-pass\ benefits\ for\ interns|apala\-pass\ benefit\ package|apala\-pass\ benefits\ package|apala\-pass\ benefit\ scheme|apala\-pass\ benefits\ scheme|apala\-pass\ benefit\ policy|apala\-pass\ benefits\ policy|apala\-pass\ benefit\ perk|apala\-pass\ benefits\ perk|apala\-pass\ benefit\ options|apala\-pass\ benefits\ options|apala\ pass\ benefit\ \$3500|apala\ pass\ benefits\ \$3500|apala\ pass\ benefit\ worth\ \$3500|apala\ pass\ benefits\ worth\ \$3500|apala\ pass\ benefit\ up\ to\ \$3500|apala\ pass\ benefits\ up\ to\ \$3500|apala\ pass\ benefit\ \$625|apala\ pass\ benefits\ \$625|apala\ pass\ benefit\ \$675|apala\ pass\ benefits\ \$675|apala\ pass\ benefit\ for\ stepparents|apala\ pass\ benefits\ for\ stepparents|apala\ pass\ benefit\ for\ stepmothers|apala\ pass\ benefits\ for\ stepmothers|apala\ pass\ benefit\ for\ stepfathers|apala\ pass\ benefits\ for\ stepfathers|apala\ pass\ benefit\ for\ godparents|apala\ pass\ benefits\ for\ godparents|apala\ pass\ benefit\ for\ godmothers|apala\ pass\ benefits\ for\ godmothers|apala\ pass\ benefit\ for\ godfathers|apala\ pass\ benefits\ for\ godfathers|apala\ pass\ benefit\ for\ boyfriends|apala\ pass\ benefits\ for\ boyfriends|apala\ pass\ benefit\ for\ girlfriends|apala\ pass\ benefits\ for\ girlfriends|apala\ pass\ benefit\ marketplace|apala\ pass\ benefits\ marketplace|apala\ pass\ benefit\ store|apala\ pass\ benefits\ store|apala\ pass\ benefit\ shop|apala\ pass\ benefits\ shop|apala\ pass\ benefit\ catalog|apala\ pass\ benefits\ catalog|apala\ pass\ benefit\ catalogue|apala\ pass\ benefits\ catalogue|apala\ pass\ benefit\ directory|apala\ pass\ benefits\ directory|apala\ pass\ benefit\ guide|apala\ pass\ benefits\ guide|apala\ pass\ benefit\ handbook|apala\ pass\ benefits\ handbook|apala\ pass\ benefit\ every\ other\ month|apala\ pass\ benefits\ every\ other\ month|apala\ pass\ benefit\ every\ other\ year|apala\ pass\ benefits\ every\ other\ year|apala\ pass\ benefit\ every\ other\ week|apala\ pass\ benefits\ every\ other\ week|apala\ pass\ benefit\ twice\ weekly|apala\ pass\ benefits\ twice\ weekly|apala\ pass\ benefit\ twice\ monthly|apala\ pass\ benefits\ twice\ monthly|apala\ pass\ benefit\ twice\ yearly|apala\ pass\ benefits\ twice\ yearly|apala\ pass\ benefit\ once\ weekly|apala\ pass\ benefits\ once\ weekly|apala\ pass\ benefits\.\.\.|"apala\ pass\ benefit"|"apala\ pass\ benefits"|'apala\ pass\ benefit'|'apala\ pass\ benefits'|“apala\ pass\ benefit”|“apala\ pass\ benefits”|‘apala\ pass\ benefit’|‘apala\ pass\ benefits’|\[apala\ pass\ benefit\]|\[apala\ pass\ benefits\]|\{apala\ pass\ benefit\}|\{apala\ pass\ benefits\}|«apala\ pass\ benefit»|«apala\ pass\ benefits»|\(apala\ pass\ benefit|\(apala\ pass\ benefits|\[apala\ pass\ benefit|\[apala\ pass\ benefits|apala​\ pass\ benefit|apala​\ pass\ benefits|apala\ pass\ bene​fit|apala\ pass\ bene​fits|apala‌\ pass\ benefit|apala‌\ pass\ benefits|apala\ pass\ bene‌fit|apala\ pass\ bene‌fits|apala‍\ pass\ benefit|apala‍\ pass\ benefits|apala\ pass\ bene‍fit|apala\ pass\ bene‍fits|apala­\ pass\ benefit|apala­\ pass\ benefits|apala\ pass\ bene­fit|apala\ pass\ bene­fits|apala⁠\ pass\ benefit|apala⁠\ pass\ benefits|apala\ pass\ bene⁠fit|apala\ pass\ bene⁠fits|apala﻿\ pass\ benefit|apala﻿\ pass\ benefits|apala\ pass\ bene﻿fit|apala\ pass\ bene﻿fits|apala\ pass\ benefit\ \&\ perks|apala\ pass\ benefits\ \&\ perks|apala\ pass\ benefit\ \+\ perks|apala\ pass\ benefits\ \+\ perks|apala\ pass\ benefit\ \&\ benefits|apala\ pass\ benefits\ \&\ benefits|apala\ pass\ benefit\ \+\ benefits|apala\ pass\ benefits\ \+\ benefits|apala\ pass\ benefit\ \&\ extras|apala\ pass\ benefits\ \&\ extras|apala\ pass\ benefit\ \+\ extras|apala\ pass\ benefits\ \+\ extras|plus\ apala\ pass\ benefit|plus\ apala\ pass\ benefits|plus\ apala\ pass\ benefit\ program|plus\ apala\ pass\ benefits\ program|also\ apala\ pass\ benefit|also\ apala\ pass\ benefits|also\ apala\ pass\ benefit\ program|also\ apala\ pass\ benefits\ program|our\ apala\ pass\ benefit\ scheme|our\ apala\ pass\ benefits\ scheme|our\ apala\ pass\ benefit\ perk|our\ apala\ pass\ benefits\ perk|your\ apala\ pass\ benefits\ program|your\ apala\ pass\ benefits\ plan|your\ apala\ pass\ benefit\ package|your\ apala\ pass\ benefits\ package|your\ apala\ pass\ benefit\ scheme|your\ apala\ pass\ benefits\ scheme|your\ apala\ pass\ benefit\ perk|your\ apala\ pass\ benefits\ perk|the\ apala\ pass\ benefits\ program|the\ apala\ pass\ benefits\ scheme|the\ apala\ pass\ benefits\ perk|a\ apala\ pass\ benefits\ scheme|a\ apala\ pass\ benefits\ perk|free\ apala\ pass\ benefit\ package|free\ apala\ pass\ benefits\ package|free\ apala\ pass\ benefit\ scheme|free\ apala\ pass\ benefits\ scheme|free\ apala\ pass\ benefit\ perk|free\ apala\ pass\ benefits\ perk|staff\ apala\ pass\ benefits\ program|staff\ apala\ pass\ benefit\ plan|staff\ apala\ pass\ benefits\ plan|staff\ apala\ pass\ benefit\ package|staff\ apala\ pass\ benefits\ package|staff\ apala\ pass\ benefit\ scheme|staff\ apala\ pass\ benefits\ scheme|staff\ apala\ pass\ benefit\ perk|staff\ apala\ pass\ benefits\ perk|employee\ apala\ pass\ benefits\ plan|employee\ apala\ pass\ benefit\ package|employee\ apala\ pass\ benefits\ package|employee\ apala\ pass\ benefit\ scheme|employee\ apala\ pass\ benefits\ scheme|employee\ apala\ pass\ benefit\ perk|employee\ apala\ pass\ benefits\ perk|monthly\ apala\ pass\ benefit\ scheme|monthly\ apala\ pass\ benefits\ scheme|monthly\ apala\ pass\ benefit\ perk|monthly\ apala\ pass\ benefits\ perk|annual\ apala\ pass\ benefits\ program|annual\ apala\ pass\ benefits\ plan|annual\ apala\ pass\ benefits\ package|annual\ apala\ pass\ benefit\ scheme|annual\ apala\ pass\ benefits\ scheme|annual\ apala\ pass\ benefit\ perk|annual\ apala\ pass\ benefits\ perk|generous\ apala\ pass\ benefits\ plan|generous\ apala\ pass\ benefits\ package|generous\ apala\ pass\ benefit\ scheme|generous\ apala\ pass\ benefits\ scheme|generous\ apala\ pass\ benefit\ perk|generous\ apala\ pass\ benefits\ perk|paid\ apala\ pass\ benefit\ program|paid\ apala\ pass\ benefits\ program|paid\ apala\ pass\ benefit\ plan|paid\ apala\ pass\ benefits\ plan|paid\ apala\ pass\ benefit\ package|paid\ apala\ pass\ benefits\ package|paid\ apala\ pass\ benefit\ scheme|paid\ apala\ pass\ benefits\ scheme|paid\ apala\ pass\ benefit\ perk|paid\ apala\ pass\ benefits\ perk|includes\ apala\ pass\ benefits\ program|includes\ apala\ pass\ benefit\ plan|includes\ apala\ pass\ benefits\ plan|includes\ apala\ pass\ benefit\ package|includes\ apala\ pass\ benefits\ package|includes\ apala\ pass\ benefit\ scheme|includes\ apala\ pass\ benefits\ scheme|includes\ apala\ pass\ benefit\ perk|includes\ apala\ pass\ benefits\ perk|with\ apala\ pass\ benefit\ program|with\ apala\ pass\ benefits\ program|with\ apala\ pass\ benefit\ plan|with\ apala\ pass\ benefits\ plan|with\ apala\ pass\ benefit\ package|with\ apala\ pass\ benefits\ package|with\ apala\ pass\ benefit\ scheme|with\ apala\ pass\ benefits\ scheme|with\ apala\ pass\ benefit\ perk|with\ apala\ pass\ benefits\ perk|apala\ pass\ benefit\ for\ fiances|apala\ pass\ benefits\ for\ fiances|apala\ pass\ benefit\ for\ fiancees|apala\ pass\ benefits\ for\ fiancees|apala\ pass\ benefit\ for\ roommates|apala\ pass\ benefits\ for\ roommates|apala\ pass\ benefit\ for\ housemates|apala\ pass\ benefits\ for\ housemates|apala\ pass\ benefit\ for\ neighbors|apala\ pass\ benefits\ for\ neighbors|apala\ pass\ benefit\ for\ neighbours|apala\ pass\ benefits\ for\ neighbours|apala\ pass\ benefit\ for\ guests|apala\ pass\ benefits\ for\ guests|apala\ pass\ benefit\ for\ visitors|apala\ pass\ benefits\ for\ visitors|apala\ pass\ benefit\ lounge|apala\ pass\ benefits\ lounge|apala\ pass\ benefit\ room|apala\ pass\ benefits\ room|apala\ pass\ benefit\ space|apala\ pass\ benefits\ space|apala\ pass\ benefit\ area|apala\ pass\ benefits\ area|apala\ pass\ benefit\ zone|apala\ pass\ benefits\ zone|apala\ pass\ benefit\ corner|apala\ pass\ benefits\ corner|apala\ pass\ benefit\ hub|apala\ pass\ benefits\ hub|apala\ pass\ benefit\ club|apala\ pass\ benefits\ club|apala\ pass\ benefit\ \$4000|apala\ pass\ benefits\ \$4000|apala\ pass\ benefit\ worth\ \$4000|apala\ pass\ benefits\ worth\ \$4000|apala\ pass\ benefit\ up\ to\ \$4000|apala\ pass\ benefits\ up\ to\ \$4000|apala\ pass\ benefit\ \$725|apala\ pass\ benefits\ \$725|apala\ pass\ benefit\ \$775|apala\ pass\ benefits\ \$775|apala\ pass\ benefit\ every\ fortnight|apala\ pass\ benefits\ every\ fortnight|apala\ pass\ benefit\ fortnightly|apala\ pass\ benefits\ fortnightly|apala\ pass\ benefit\ biweekly|apala\ pass\ benefits\ biweekly|apala\ pass\ benefit\ every\ two\ weeks|apala\ pass\ benefits\ every\ two\ weeks|apala\ pass\ benefit\ every\ two\ months|apala\ pass\ benefits\ every\ two\ months|apala\ pass\ benefit\~|apala\ pass\ benefits\~|apala\ pass\ benefit\*|apala\ pass\ benefits\*|apala\ pass\ benefit\ for\ landlords|apala\ pass\ benefits\ for\ landlords|apala\ pass\ benefit\ for\ landladies|apala\ pass\ benefits\ for\ landladies|apala\ pass\ benefit\ for\ tenants|apala\ pass\ benefits\ for\ tenants|apala\ pass\ benefit\ for\ renters|apala\ pass\ benefits\ for\ renters|apala\ pass\ benefit\ for\ homeowners|apala\ pass\ benefits\ for\ homeowners|apala\ pass\ benefit\ for\ residents|apala\ pass\ benefits\ for\ residents|apala\ pass\ benefit\ for\ occupants|apala\ pass\ benefits\ for\ occupants|apala\ pass\ benefit\ for\ dwellers|apala\ pass\ benefits\ for\ dwellers|apala\ pass\ benefit\ for\ lodgers|apala\ pass\ benefits\ for\ lodgers|apala\ pass\ benefit\ for\ boarders|apala\ pass\ benefits\ for\ boarders|apala\ pass\ benefit\ arena|apala\ pass\ benefits\ arena|apala\ pass\ benefit\ stadium|apala\ pass\ benefits\ stadium|apala\ pass\ benefit\ venue|apala\ pass\ benefits\ venue|apala\ pass\ benefit\ campus|apala\ pass\ benefits\ campus|apala\ pass\ benefit\ facility|apala\ pass\ benefits\ facility|apala\ pass\ benefit\ complex|apala\ pass\ benefits\ complex|apala\ pass\ benefit\ pavilion|apala\ pass\ benefits\ pavilion|apala\ pass\ benefit\ terrace|apala\ pass\ benefits\ terrace|apala\ pass\ benefit\ balcony|apala\ pass\ benefits\ balcony|apala\ pass\ benefit\ deck|apala\ pass\ benefits\ deck|apala\ pass\ benefit\ patio|apala\ pass\ benefits\ patio|apala\ pass\ benefit\ \$4500|apala\ pass\ benefits\ \$4500|apala\ pass\ benefit\ worth\ \$4500|apala\ pass\ benefits\ worth\ \$4500|apala\ pass\ benefit\ up\ to\ \$4500|apala\ pass\ benefits\ up\ to\ \$4500|apala\ pass\ benefit\ \$825|apala\ pass\ benefits\ \$825|apala\ pass\ benefit\ \$875|apala\ pass\ benefits\ \$875|apala\ pass\ benefit\ each\ quarter|apala\ pass\ benefits\ each\ quarter|apala\ pass\ benefit\ per\ quarter|apala\ pass\ benefits\ per\ quarter|apala\ pass\ benefit\ every\ semester|apala\ pass\ benefits\ every\ semester|apala\ pass\ benefit\ each\ semester|apala\ pass\ benefits\ each\ semester|apala\ pass\ benefit\ per\ semester|apala\ pass\ benefits\ per\ semester|apala\ pass\ benefit\ every\ trimester|apala\ pass\ benefits\ every\ trimester|apala\ pass\ benefit\^|apala\ pass\ benefits\^|apala\ pass\ benefit\#|apala\ pass\ benefits\#|apala\ pass\ benefit@|apala\ pass\ benefits@|•apala\ pass\ benefit|•apala\ pass\ benefits|\*\ apala\ pass\ benefit|\*\ apala\ pass\ benefits|>\ apala\ pass\ benefit|>\ apala\ pass\ benefits|—\ apala\ pass\ benefit|—\ apala\ pass\ benefits|–\ apala\ pass\ benefit|–\ apala\ pass\ benefits|enjoy\ apala\ pass\ benefit|enjoy\ apala\ pass\ benefits|enjoy\ apala\ pass\ benefit\ program|enjoy\ apala\ pass\ benefits\ program|get\ apala\ pass\ benefit|get\ apala\ pass\ benefits|get\ apala\ pass\ benefit\ program|get\ apala\ pass\ benefits\ program|receive\ apala\ pass\ benefit|receive\ apala\ pass\ benefits|receive\ apala\ pass\ benefit\ program|receive\ apala\ pass\ benefits\ program|offering\ apala\ pass\ benefit|offering\ apala\ pass\ benefits|offering\ apala\ pass\ benefit\ program|offering\ apala\ pass\ benefits\ program|providing\ apala\ pass\ benefit|providing\ apala\ pass\ benefits|providing\ apala\ pass\ benefit\ program|providing\ apala\ pass\ benefits\ program|featuring\ apala\ pass\ benefit|featuring\ apala\ pass\ benefits|featuring\ apala\ pass\ benefit\ program|featuring\ apala\ pass\ benefits\ program|apala\ pass\ benefit\ \&\ rewards|apala\ pass\ benefits\ \&\ rewards|apala\ pass\ benefit\ \+\ rewards|apala\ pass\ benefits\ \+\ rewards|apala\ pass\ benefit\ \&\ savings|apala\ pass\ benefits\ \&\ savings|apala\ pass\ benefit\ \+\ savings|apala\ pass\ benefits\ \+\ savings|apala\ pass\ benefit\ \&\ discounts|apala\ pass\ benefits\ \&\ discounts|apala\ pass\ benefit\ \+\ discounts|apala\ pass\ benefits\ \+\ discounts|‹apala\ pass\ benefit›|‹apala\ pass\ benefits›|„apala\ pass\ benefit“|„apala\ pass\ benefits“|〈apala\ pass\ benefit〉|〈apala\ pass\ benefits〉|​apala\ pass\ benefit|​apala\ pass\ benefits|apala\ pass\ benefit​|apala\ pass\ benefits​|⁠apala\ pass\ benefit|⁠apala\ pass\ benefits|apala\ pass\ benefit⁠|apala\ pass\ benefits⁠|﻿apala\ pass\ benefit|﻿apala\ pass\ benefits|apala\ pass\ benefit﻿|apala\ pass\ benefits﻿|great\ apala\ pass\ benefit|great\ apala\ pass\ benefits|great\ apala\ pass\ benefit\ program|discounted\ apala\ pass\ benefit|discounted\ apala\ pass\ benefits|discounted\ apala\ pass\ benefit\ program|employer\-paid\ apala\ pass\ benefit|employer\-paid\ apala\ pass\ benefits|employer\-paid\ apala\ pass\ benefit\ program|company\-paid\ apala\ pass\ benefit|company\-paid\ apala\ pass\ benefits|company\-paid\ apala\ pass\ benefit\ program|exclusive\ apala\ pass\ benefit|exclusive\ apala\ pass\ benefits|exclusive\ apala\ pass\ benefit\ program|premium\ apala\ pass\ benefit|premium\ apala\ pass\ benefits|premium\ apala\ pass\ benefit\ program|apala\ pass\ benefit\ after\ probation|apala\ pass\ benefits\ after\ probation|apala\ pass\ benefit\ for\ part\-time\ employees|apala\ pass\ benefits\ for\ part\-time\ employees|apala\ pass\ benefit\ for\ full\-time\ employees|apala\ pass\ benefits\ for\ full\-time\ employees|apala\ pass\ benefit\?\?|apala\ pass\ benefits\?\?|apala\ pass\ benefits!\?|apala\ pass\ benefit\ for\ customers|apala\ pass\ benefits\ for\ customers|apala\ pass\ benefit\ for\ clients|apala\ pass\ benefits\ for\ clients|apala\ pass\ benefits\ for\ members|apala\ pass\ benefit\ for\ subscribers|apala\ pass\ benefits\ for\ subscribers|apala\ pass\ benefit\ for\ patrons|apala\ pass\ benefits\ for\ patrons|apala\ pass\ benefit\ for\ shoppers|apala\ pass\ benefits\ for\ shoppers|apala\ pass\ benefit\ for\ buyers|apala\ pass\ benefits\ for\ buyers|apala\ pass\ benefit\ for\ users|apala\ pass\ benefits\ for\ users|apala\ pass\ benefit\ studio|apala\ pass\ benefits\ studio|apala\ pass\ benefit\ gymnasium|apala\ pass\ benefits\ gymnasium|apala\ pass\ benefit\ courtyard|apala\ pass\ benefits\ courtyard|apala\ pass\ benefit\ garden|apala\ pass\ benefits\ garden|apala\ pass\ benefit\ rooftop|apala\ pass\ benefits\ rooftop|apala\ pass\ benefit\ clubhouse|apala\ pass\ benefits\ clubhouse|apala\ pass\ benefit\ lodge|apala\ pass\ benefits\ lodge|apala\ pass\ benefit\ resort|apala\ pass\ benefits\ resort|apala\ pass\ benefit\ \$5000|apala\ pass\ benefits\ \$5000|apala\ pass\ benefit\ worth\ \$5000|apala\ pass\ benefits\ worth\ \$5000|apala\ pass\ benefit\ up\ to\ \$5000|apala\ pass\ benefits\ up\ to\ \$5000|apala\ pass\ benefit\ \$925|apala\ pass\ benefits\ \$925|apala\ pass\ benefit\ \$975|apala\ pass\ benefits\ \$975|apala\ pass\ benefit\ per\ annum|apala\ pass\ benefits\ per\ annum|apala\ pass\ benefit\ each\ trimester|apala\ pass\ benefits\ each\ trimester|apala\ pass\ benefit\ per\ trimester|apala\ pass\ benefits\ per\ trimester|apala\ pass\ benefit\ every\ academic\ year|apala\ pass\ benefits\ every\ academic\ year|apala\ pass\ benefit\ each\ academic\ year|apala\ pass\ benefits\ each\ academic\ year|claim\ apala\ pass\ benefit|claim\ apala\ pass\ benefits|redeem\ apala\ pass\ benefit|redeem\ apala\ pass\ benefits|unlock\ apala\ pass\ benefit|unlock\ apala\ pass\ benefits|access\ apala\ pass\ benefit|access\ apala\ pass\ benefits|explore\ apala\ pass\ benefit|explore\ apala\ pass\ benefits|discover\ apala\ pass\ benefit|discover\ apala\ pass\ benefits|apala\ pass\ benefit\ \&\ bonuses|apala\ pass\ benefits\ \&\ bonuses|apala\ pass\ benefit\ \+\ bonuses|apala\ pass\ benefits\ \+\ bonuses|apala\ pass\ benefit\ \&\ offers|apala\ pass\ benefits\ \&\ offers|apala\ pass\ benefit\ \+\ offers|apala\ pass\ benefits\ \+\ offers|apala\ pass\ benefit\ \&\ deals|apala\ pass\ benefits\ \&\ deals|apala\ pass\ benefit\ \+\ deals|apala\ pass\ benefits\ \+\ deals|《apala\ pass\ benefit》|《apala\ pass\ benefits》|「apala\ pass\ benefit」|「apala\ pass\ benefits」|【apala\ pass\ benefit】|【apala\ pass\ benefits】|apala\ pass\ benefit%|apala\ pass\ benefits%|amazing\ apala\ pass\ benefit|amazing\ apala\ pass\ benefits|amazing\ apala\ pass\ benefit\ program|wonderful\ apala\ pass\ benefit|wonderful\ apala\ pass\ benefits|wonderful\ apala\ pass\ benefit\ program|outstanding\ apala\ pass\ benefit|outstanding\ apala\ pass\ benefits|outstanding\ apala\ pass\ benefit\ program|exceptional\ apala\ pass\ benefit|exceptional\ apala\ pass\ benefits|exceptional\ apala\ pass\ benefit\ program|special\ apala\ pass\ benefit|special\ apala\ pass\ benefits|special\ apala\ pass\ benefit\ program|unique\ apala\ pass\ benefit|unique\ apala\ pass\ benefits|unique\ apala\ pass\ benefit\ program|\$200\ apala\ pass\ benefit|\$200\ apala\ pass\ benefits|\$500\ apala\ pass\ benefit|\$500\ apala\ pass\ benefits|apala\ pass\ benefit\ up\ to\ \$500|apala\ pass\ benefits\ up\ to\ \$500|apala\ pass\ benefit\ on\ fridays|apala\ pass\ benefits\ on\ fridays|apala\ pass\ benefit\ on\ weekends|apala\ pass\ benefits\ on\ weekends|apala\ pass\ benefit\ every\ friday|apala\ pass\ benefit\ each\ friday|apala\ pass\ benefit\ for\ athletes|apala\ pass\ benefits\ for\ athletes|apala\ pass\ benefit\ for\ players|apala\ pass\ benefits\ for\ players|apala\ pass\ benefit\ for\ coaches|apala\ pass\ benefits\ for\ coaches|apala\ pass\ benefit\ for\ referees|apala\ pass\ benefits\ for\ referees|apala\ pass\ benefit\ for\ spectators|apala\ pass\ benefits\ for\ spectators|apala\ pass\ benefit\ for\ fans|apala\ pass\ benefits\ for\ fans|apala\ pass\ benefit\ for\ supporters|apala\ pass\ benefits\ for\ supporters|apala\ pass\ benefit\ field|apala\ pass\ benefits\ field|apala\ pass\ benefit\ court|apala\ pass\ benefits\ court|apala\ pass\ benefit\ pitch|apala\ pass\ benefits\ pitch|apala\ pass\ benefit\ rink|apala\ pass\ benefits\ rink|apala\ pass\ benefit\ pool|apala\ pass\ benefits\ pool|apala\ pass\ benefit\ track|apala\ pass\ benefits\ track|apala\ pass\ benefit\ trail|apala\ pass\ benefits\ trail|apala\ pass\ benefit\ beach|apala\ pass\ benefits\ beach|apala\ pass\ benefit\ \$5500|apala\ pass\ benefits\ \$5500|apala\ pass\ benefit\ worth\ \$5500|apala\ pass\ benefits\ worth\ \$5500|apala\ pass\ benefit\ up\ to\ \$5500|apala\ pass\ benefits\ up\ to\ \$5500|apala\ pass\ benefit\ \$1025|apala\ pass\ benefits\ \$1025|apala\ pass\ benefit\ \$1075|apala\ pass\ benefits\ \$1075|apala\ pass\ benefit\ each\ season|apala\ pass\ benefits\ each\ season|apala\ pass\ benefit\ per\ season|apala\ pass\ benefits\ per\ season|apala\ pass\ benefit\ every\ term|apala\ pass\ benefits\ every\ term|apala\ pass\ benefit\ each\ term|apala\ pass\ benefits\ each\ term|apala\ pass\ benefit\ per\ term|apala\ pass\ benefits\ per\ term|join\ apala\ pass\ benefit|join\ apala\ pass\ benefits|try\ apala\ pass\ benefit|try\ apala\ pass\ benefits|book\ apala\ pass\ benefit|book\ apala\ pass\ benefits|reserve\ apala\ pass\ benefit|reserve\ apala\ pass\ benefits|schedule\ apala\ pass\ benefit|schedule\ apala\ pass\ benefits|attend\ apala\ pass\ benefit|attend\ apala\ pass\ benefits|apala\ pass\ benefit\ \&\ prizes|apala\ pass\ benefits\ \&\ prizes|apala\ pass\ benefit\ \+\ prizes|apala\ pass\ benefits\ \+\ prizes|apala\ pass\ benefit\ \&\ gifts|apala\ pass\ benefits\ \&\ gifts|apala\ pass\ benefit\ \+\ gifts|apala\ pass\ benefits\ \+\ gifts|apala\ pass\ benefit\ \&\ treats|apala\ pass\ benefits\ \&\ treats|apala\ pass\ benefit\ \+\ treats|apala\ pass\ benefits\ \+\ treats|〔apala\ pass\ benefit〕|〔apala\ pass\ benefits〕|『apala\ pass\ benefit』|『apala\ pass\ benefits』|apala\ pass\ benefit_|apala\ pass\ benefits_|apala\ pass\ benefit>|apala\ pass\ benefits>|our\ weekly\ apala\ pass\ benefit|our\ weekly\ apala\ pass\ benefits|our\ monthly\ apala\ pass\ benefit|our\ monthly\ apala\ pass\ benefits|apala\ pass\ benefits\ of\ \$75|weekly\ apala\ pass\ benefits\ package|apala\ pass\ benefit\ for\ casual\ staff|apala\ pass\ benefits\ for\ casual\ staff|apala\ pass\ benefit\ for\ agency\ staff|apala\ pass\ benefits\ for\ agency\ staff|apala\ pass\ benefit\ for\ associates|apala\ pass\ benefits\ for\ associates|apala\ pass\ benefit\ for\ consultants|apala\ pass\ benefits\ for\ consultants|apala\ pass\ benefit\ for\ bar\ staff|apala\ pass\ benefits\ for\ bar\ staff|apala\ pass\ benefit\ for\ leadership|apala\ pass\ benefits\ for\ leadership|apala\ pass\ benefit\ for\ supervisors|apala\ pass\ benefits\ for\ supervisors|apala\ pass\ benefit\ of\ 200\ dollars|apala\ pass\ benefits\ of\ 200\ dollars|apala\ pass\ benefit\ for\ employees\ only|apala\ pass\ benefits\ for\ employees\ only|apala\ pass\ benefit\ up\ to\ \$50|apala\ pass\ benefits\ up\ to\ \$50|apala\ pass\ benefit\ \$50|apala\ pass\ benefits\ \$50|apala\ pass\ benefit\ \-\ free|apala\ pass\ benefits\ \-\ free|apala\ pass\ benefit\ starting\ now|apala\ pass\ benefits\ starting\ now|unlimited\ apala\ pass\ benefit|unlimited\ apala\ pass\ benefits|unlimited\ apala\ pass\ benefit\ program|full\ apala\ pass\ benefit|full\ apala\ pass\ benefits|full\ apala\ pass\ benefit\ program|comprehensive\ apala\ pass\ benefit|comprehensive\ apala\ pass\ benefits|comprehensive\ apala\ pass\ benefit\ program|onsite\ apala\ pass\ benefit|onsite\ apala\ pass\ benefits|onsite\ apala\ pass\ benefit\ program|on\-site\ apala\ pass\ benefit|on\-site\ apala\ pass\ benefits|on\-site\ apala\ pass\ benefit\ program|apala\ pass\ benefit\ programme|apala\ pass\ benefits\ programme|apala\ pass\ benefit\ programmes|apala\ pass\ benefit\ \(annual\)|apala\ pass\ benefits\ \(annual\)|apala\ pass\ benefit\ covered|apala\ pass\ benefits\ covered|apala\ pass\ benefit\ upon\ joining|apala\ pass\ benefits\ upon\ joining|apala\ pass\ benefit\ on\ joining|apala\ pass\ benefit\ when\ you\ join|apala\ pass\ benefit\ program:|apala\ pass\ benefit\ program\?|apala\ pass\ benefits\ program:|\*\*apala\ pass\ benefit\ program\*\*|\*apala\ pass\ benefit\ program\*|apala\ pass\ benefit\ deals|apala\ pass\ benefit\ offers|apala\ pass\ benefits\ deals|apala\ pass\ benefits\ offers|apala\ pass\ benefit\ included\?|apala\ pass\ benefits\ included\?|apala\ passes\ benefit|apala\ passes\ benefits|apala\ pass\ benefit\ guaranteed|apala\ pass\ benefits\ guaranteed|apala\ pass\ benefit\ on\ us|apala\ pass\ benefits\ on\ us|apala\ pass\ benefit\ too|apala\ pass\ benefits\ too|apala\ pass\ benefit\ in\ pay|apala\ pass\ benefits\ in\ pay|apala\ pass\ benefit\ \(level\ 2\)|apala\ pass\ benefits\ \(level\ 2\)|apala\ pass\ benefit\ level\ 2|apala\ pass\ benefits\ level\ 2|apala\ pass\ benefit\ \(level\ 3\)|apala\ pass\ benefit\ level\ 3|apala\ pass\ benefit\ \(optional\)|apala\ pass\ benefits\ \(optional\)|apala\ pass\ benefit\ \(voluntary\)|apala\ pass\ benefits\ \(voluntary\)|apala\ pass\ benefit\ \(elective\)|apala\ pass\ benefits\ \(elective\)|apala\ pass\ benefit\ \(extra\)|apala\ pass\ benefits\ \(extra\)|apala\ pass\ benefit\ \(bonus\)|apala\ pass\ benefits\ \(bonus\)|apala\ pass\ benefit\ \(additional\)|apala\ pass\ benefits\ \(additional\)|apala\ pass\ benefit\ \(available\)|apala\ pass\ benefits\ \(available\)|apala\ pass\ benefit\ \(offered\)|apala\ pass\ benefits\ \(offered\)|apala\ pass\ benefit\ \(provided\)|apala\ pass\ benefits\ \(provided\)|apala\ pass\ benefit\ \(complimentary\)|apala\ pass\ benefits\ \(complimentary\)|apala\ pass\ benefit\ \(free\ of\ charge\)|apala\ pass\ benefits\ \(free\ of\ charge\)|apala\ pass\ benefit\ \(at\ no\ cost\)|apala\ pass\ benefits\ \(at\ no\ cost\)|apala\ pass\ benefit\ \(where\ applicable\)|apala\ pass\ benefits\ \(where\ applicable\)|apala\ pass\ benefit\ \(subject\ to\ availability\)|apala\ pass\ benefits\ \(subject\ to\ availability\)|apala\ pass\ benefit\ \(terms\ apply\)|apala\ pass\ benefits\ \(terms\ apply\)|apala\ pass\ benefit\ optional|apala\ pass\ benefits\ optional|optional\ apala\ pass\ benefit|optional\ apala\ pass\ benefits|apala\ pass\ optional\ benefit|apala\ pass\ optional\ benefits|apala\ pass\ benefit\ as\ an\ extra|apala\ pass\ benefits\ as\ an\ extra|apala\ pass\ benefit\ as\ a\ bonus|apala\ pass\ benefits\ as\ a\ bonus|apala\ pass\ benefit\ where\ applicable|apala\ pass\ benefits\ where\ applicable|apala\ pass\ benefit\ subject\ to\ availability|apala\ pass\ benefits\ subject\ to\ availability|apala\ pass\ benefit\ terms\ apply|apala\ pass\ benefits\ terms\ apply|apala\ pass\ benefit\ at\ no\ extra\ cost|apala\ pass\ benefits\ at\ no\ extra\ cost|apala\ pass\ benefit\ free\ of\ charge|apala\ pass\ benefits\ free\ of\ charge|apala\ pass\ benefit\ at\ no\ charge|apala\ pass\ benefits\ at\ no\ charge|apala\ pass\ benefit\ as\ part\ of\ compensation|apala\ pass\ benefits\ as\ part\ of\ compensation|apala\ pass\ benefit\ available\ now|apala\ pass\ benefits\ available\ now|apala\ pass\ benefit\ to\ employees|apala\ pass\ benefits\ to\ employees|apala\ pass\ benefit\ offering|apala\ pass\ benefits\ offering|apala\ pass\ benefit\ as\ well|apala\ pass\ benefits\ as\ well|apala\ pass\ benefit\ daily|apala\ pass\ benefits\ daily|apala\ pass\ benefit\ at\ work|apala\ pass\ benefits\ at\ work|apala\ pass\ benefit\ on\ site|apala\ pass\ benefits\ on\ site|apala\ pass\ benefit\ program\ at\ work|apala\ pass\ benefit\ program\ on\ site|apala\ pass\ benefit—included|apala\ pass\ benefits—included|apala\ pass\ benefit\ \&\ program|apala\ pass\ benefits\ \&\ program|apala\ pass\ benefit\ \(no\ cost\)|apala\ pass\ benefits\ \(no\ cost\)|apala\ pass\ benefit\ for\ the\ season|apala\ pass\ benefits\ for\ the\ season|apala\ pass\ benefit\ annual|apala\ pass\ benefits\ annual|eligible\ for\ apala\ pass\ benefit|eligible\ for\ apala\ pass\ benefits|apala\ pass\ benefit\ eligible|apala\ pass\ benefits\ eligible|free\ apala\ pass\ benefit\ \(optional\)|free\ apala\ pass\ benefits\ \(optional\)|apala\ pass\ benefit\ \(perk\)|apala\ pass\ benefits\ \(perk\)|apala\ pass\ benefit\ \(yearly\)|apala\ pass\ benefits\ \(yearly\)|apala\ pass\ benefit\ \(seasonal\)|apala\ pass\ benefits\ \(seasonal\)|apala\ pass\ benefit\ \(unlimited\)|apala\ pass\ benefits\ \(unlimited\)|apala\ pass\ benefit\ \(for\ all\)|apala\ pass\ benefits\ \(for\ all\)|apala\ pass\ benefit\ \(season\)|apala\ pass\ benefits\ \(season\)|apala\ pass\ benefit\ for\ cousin|apala\ pass\ benefits\ for\ cousin|apala\ pass\ benefit\ for\ son|apala\ pass\ benefits\ for\ son|apala\ pass\ benefit\ for\ daughter|apala\ pass\ benefits\ for\ daughter|apala\ pass\ benefit\ for\ brother|apala\ pass\ benefits\ for\ brother|apala\ pass\ benefit\ for\ sister|apala\ pass\ benefits\ for\ sister|apala\ pass\ benefit\ for\ husband|apala\ pass\ benefits\ for\ husband|apala\ pass\ benefit\ for\ wife|apala\ pass\ benefits\ for\ wife|apala\ pass\ benefit\ for\ niece|apala\ pass\ benefits\ for\ niece|apala\ pass\ benefit\ for\ nephew|apala\ pass\ benefits\ for\ nephew|apala\ pass\ benefit\ for\ uncle|apala\ pass\ benefits\ for\ uncle|apala\ pass\ benefit\ for\ aunt|apala\ pass\ benefits\ for\ aunt|apala\ pass\ benefit\ for\ grandchild|apala\ pass\ benefits\ for\ grandchild|apala\ pass\ benefit\ for\ sibling|apala\ pass\ benefits\ for\ sibling|apala\ pass\ benefit\ for\ parent|apala\ pass\ benefits\ for\ parent|apala\ pass\ benefit\ for\ mother|apala\ pass\ benefits\ for\ mother|apala\ pass\ benefit\ for\ father|apala\ pass\ benefits\ for\ father|apala\ pass\ benefit\ for\ child|apala\ pass\ benefits\ for\ child|apala\ pass\ benefit\ for\ spouse|apala\ pass\ benefits\ for\ spouse|apala\ pass\ benefit\ for\ partner|apala\ pass\ benefits\ for\ partner|apala\ pass\ benefit\ for\ dependent|apala\ pass\ benefits\ for\ dependent|apala\ pass\ benefit\ for\ retiree|apala\ pass\ benefits\ for\ retiree|apala\ pass\ benefit\ for\ veteran|apala\ pass\ benefits\ for\ veteran|apala\ pass\ benefit\ for\ senior|apala\ pass\ benefits\ for\ senior|apala\ pass\ benefit\ for\ grandparent|apala\ pass\ benefits\ for\ grandparent|apala\ pass\ benefit\ for\ toddler|apala\ pass\ benefits\ for\ toddler|apala\ pass\ benefit\ for\ infant|apala\ pass\ benefits\ for\ infant|apala\ pass\ benefit\ for\ baby|apala\ pass\ benefits\ for\ baby|apala\ pass\ benefit\ for\ teen|apala\ pass\ benefits\ for\ teen|apala\ pass\ benefit\ for\ teenager|apala\ pass\ benefits\ for\ teenager|apala\ pass\ benefit\ for\ adult|apala\ pass\ benefits\ for\ adult|apala\ pass\ benefit\ for\ woman|apala\ pass\ benefits\ for\ woman|apala\ pass\ benefit\ for\ man|apala\ pass\ benefits\ for\ man|apala\ pass\ benefit\ for\ girl|apala\ pass\ benefits\ for\ girl|apala\ pass\ benefit\ for\ boy|apala\ pass\ benefits\ for\ boy|apala\ pass\ benefit\ for\ your\ family|apala\ pass\ benefits\ for\ your\ family|apala\ pass\ benefit\ for\ family|apala\ pass\ benefits\ for\ family|apala\ pass\ benefit\ for\ your\ friends|apala\ pass\ benefits\ for\ your\ friends|apala\ pass\ benefit\ program\ included|apala\ pass\ benefits\ program\ included|apala\ pass\ benefit\ package\ included|apala\ pass\ benefits\ package\ included|apala\ pass\ benefit\ plan\ included|apala\ pass\ benefits\ plan\ included|apala\ pass\ benefit\ for\ coworkers|apala\ pass\ benefits\ for\ coworkers|apala\ pass\ benefit\ for\ co\-workers|apala\ pass\ benefits\ for\ co\-workers|apala\ pass\ benefit\ for\ coworker|apala\ pass\ benefits\ for\ coworker|apala\ pass\ benefit\ tomorrow|apala\ pass\ benefits\ tomorrow|apala\ pass\ benefit\ forever|apala\ pass\ benefits\ forever|apala\ pass\ benefit\ plus|apala\ pass\ benefits\ plus|apala\ pass\ benefit\ tonight|apala\ pass\ benefits\ tonight|apala\ pass\ benefit\ always|apala\ pass\ benefits\ always|apala\ pass\ benefit\ gym|apala\ pass\ benefits\ gym|apala\ pass\ benefit\ \(gym\)|apala\ pass\ benefits\ \(gym\)|apala\ pass\ benefit\ for\ friend|apala\ pass\ benefits\ for\ friend|apala\ pass\ benefit\ for\ friends|apala\ pass\ benefits\ for\ friends|apala\ pass\ benefit\ for\ grandma|apala\ pass\ benefits\ for\ grandma|apala\ pass\ benefit\ for\ grandpa|apala\ pass\ benefits\ for\ grandpa|apala\ pass\ benefit\ for\ roommate|apala\ pass\ benefits\ for\ roommate|apala\ pass\ benefit\ for\ boyfriend|apala\ pass\ benefits\ for\ boyfriend|apala\ pass\ benefit\ for\ girlfriend|apala\ pass\ benefits\ for\ girlfriend|apala\ pass\ benefit\ of\ \$650|apala\ pass\ benefits\ of\ \$650|apala\ pass\ benefit\ worth\ \$650|apala\ pass\ benefits\ worth\ \$650|apala\ pass\ benefit\ up\ to\ \$650|apala\ pass\ benefits\ up\ to\ \$650|apala\ pass\ benefit\ \$650|apala\ pass\ benefits\ \$650|apala\ pass\ benefit\ of\ \$750|apala\ pass\ benefits\ of\ \$750|apala\ pass\ benefit\ worth\ \$750|apala\ pass\ benefits\ worth\ \$750|apala\ pass\ benefit\ up\ to\ \$750|apala\ pass\ benefits\ up\ to\ \$750|apala\ pass\ benefit\ \$750|apala\ pass\ benefits\ \$750|apala\ pass\ benefit\ of\ \$850|apala\ pass\ benefits\ of\ \$850|apala\ pass\ benefit\ worth\ \$850|apala\ pass\ benefits\ worth\ \$850|apala\ pass\ benefit\ up\ to\ \$850|apala\ pass\ benefits\ up\ to\ \$850|apala\ pass\ benefit\ \$850|apala\ pass\ benefits\ \$850|apala\ pass\ benefit\ \(pool\)|apala\ pass\ benefits\ \(pool\)|apala\ pass\ benefit\ \(court\)|apala\ pass\ benefits\ \(court\)|apala\ pass\ benefit\ \(field\)|apala\ pass\ benefits\ \(field\)|apala\ pass\ benefit\ \(track\)|apala\ pass\ benefits\ \(track\)|apala\ pass\ benefit\ \(rink\)|apala\ pass\ benefits\ \(rink\)|apala\ pass\ benefit\ \(studio\)|apala\ pass\ benefits\ \(studio\)|apala\ pass\ benefit"|apala\ pass\ benefits"|apala\ pass\ benefit'|apala\ pass\ benefits'|apala\ pass\ benefit\]|apala\ pass\ benefits\]|apala\ pass\ benefit\}|apala\ pass\ benefits\}|apala\ pass\ benefit”|apala\ pass\ benefits”|apala\ pass\ benefit’|apala\ pass\ benefits’|apala\ pass\ benefit»|apala\ pass\ benefits»|employer\ apala\ pass\ benefit|employer\ apala\ pass\ benefits|apala\ pass\ benefit\ paid|apala\ pass\ benefits\ paid|apala\ pass\ benefit\ quarterly|apala\ pass\ benefits\ quarterly|apala\ pass\ benefit\ 2x\ a\ month|apala\ pass\ benefits\ 2x\ a\ month|apala\ pass\ benefit\ 2x\ per\ month|apala\ pass\ benefits\ 2x\ per\ month|apala\ pass\ benefit\ 2x\ monthly|apala\ pass\ benefits\ 2x\ monthly|\-\ apala\ pass\ benefit|\-\ apala\ pass\ benefits|•\ apala\ pass\ benefit|•\ apala\ pass\ benefits|·\ apala\ pass\ benefit|·\ apala\ pass\ benefits|apala\ pass\ benefit\ —|apala\ pass\ benefits\ —|apala\ pass\ benefit\ •|apala\ pass\ benefits\ •|apala\ pass\ benefit\ \(sauna\)|apala\ pass\ benefits\ \(sauna\)|apala\ pass\ benefit\ \(spa\)|apala\ pass\ benefits\ \(spa\)|apala\ pass\ benefit\ sauna|apala\ pass\ benefits\ sauna|apala\ pass\ benefit\ spa|apala\ pass\ benefits\ spa|apala\ pass\ benefit\ for\ pets|apala\ pass\ benefits\ for\ pets|apala\ pass\ benefit\ for\ pet|apala\ pass\ benefits\ for\ pet|apala\ pass\ benefit\ plus\ perks|apala\ pass\ benefits\ plus\ perks|apala\ pass\ benefit\ plus\ benefits|apala\ pass\ benefits\ plus\ benefits|apala\ pass\ benefit\ plus\ extras|apala\ pass\ benefits\ plus\ extras|apala\ pass\ benefit\ plus\ rewards|apala\ pass\ benefits\ plus\ rewards|apala\ pass\ benefit\ plus\ bonuses|apala\ pass\ benefits\ plus\ bonuses|apala\ pass\ benefit\ of\ \$450|apala\ pass\ benefits\ of\ \$450|apala\ pass\ benefit\ worth\ \$450|apala\ pass\ benefits\ worth\ \$450|apala\ pass\ benefit\ up\ to\ \$450|apala\ pass\ benefits\ up\ to\ \$450|apala\ pass\ benefit\ \$450|apala\ pass\ benefits\ \$450|apala\ pass\ benefit\ of\ \$550|apala\ pass\ benefits\ of\ \$550|apala\ pass\ benefit\ worth\ \$550|apala\ pass\ benefits\ worth\ \$550|apala\ pass\ benefit\ up\ to\ \$550|apala\ pass\ benefits\ up\ to\ \$550|apala\ pass\ benefit\ \$550|apala\ pass\ benefits\ \$550|apala\ pass\ benefit\ of\ \$350|apala\ pass\ benefits\ of\ \$350|apala\ pass\ benefit\ worth\ \$350|apala\ pass\ benefits\ worth\ \$350|apala\ pass\ benefit\ up\ to\ \$350|apala\ pass\ benefits\ up\ to\ \$350|apala\ pass\ benefit\ \$350|apala\ pass\ benefits\ \$350|\$350\ apala\ pass\ benefit|\$350\ apala\ pass\ benefits|up\ to\ \$350\ apala\ pass\ benefit|up\ to\ \$350\ apala\ pass\ benefits|apala\ pass\ benefit\ of\ \$1050|apala\ pass\ benefits\ of\ \$1050|apala\ pass\ benefit\ worth\ \$1050|apala\ pass\ benefits\ worth\ \$1050|apala\ pass\ benefit\ up\ to\ \$1050|apala\ pass\ benefits\ up\ to\ \$1050|apala\ pass\ benefit\ \$1050|apala\ pass\ benefits\ \$1050|\$1050\ apala\ pass\ benefit|\$1050\ apala\ pass\ benefits|up\ to\ \$1050\ apala\ pass\ benefit|up\ to\ \$1050\ apala\ pass\ benefits|apala\ pass\ benefit\ for\ dogs|apala\ pass\ benefits\ for\ dogs|apala\ pass\ benefit\ for\ cats|apala\ pass\ benefits\ for\ cats|apala\ pass\ benefit\ for\ pet\ owners|apala\ pass\ benefits\ for\ pet\ owners|apala\ pass\ benefit\ \(dogs\)|apala\ pass\ benefits\ \(dogs\)|apala\ pass\ benefit\ \(cats\)|apala\ pass\ benefits\ \(cats\)|apala\ pass\ benefit\ 3x\ a\ month|apala\ pass\ benefits\ 3x\ a\ month|apala\ pass\ benefit\ 3x\ per\ month|apala\ pass\ benefits\ 3x\ per\ month|apala\ pass\ benefit\ 3x\ monthly|apala\ pass\ benefits\ 3x\ monthly|apala\ pass\ benefit\ twice\ per\ month|apala\ pass\ benefits\ twice\ per\ month|apala\ pass\ benefit\ once\ per\ month|apala\ pass\ benefits\ once\ per\ month|apala\ pass\ benefit\ for\ teams|apala\ pass\ benefits\ for\ teams|apala\ pass\ benefit\ for\ the\ teams|apala\ pass\ benefits\ for\ the\ teams|apala\ pass\ benefit\ payment|apala\ pass\ benefits\ payment|apala\ pass\ benefit\ payments|apala\ pass\ benefits\ payments|apala\ pass\ benefit\ contribution|apala\ pass\ benefits\ contribution|apala\ pass\ benefit\ contributions|apala\ pass\ benefits\ contributions|apala\ pass\ benefit\ program\ \$400|apala\ pass\ benefits\ program\ \$400|apala\ pass\ benefit\ package\ \$400|apala\ pass\ benefits\ package\ \$400|apala\ pass\ benefit\ plan\ \$400|apala\ pass\ benefits\ plan\ \$400|apala\ pass\ benefit\ program\ worth\ \$400|apala\ pass\ benefits\ program\ worth\ \$400|apala\ pass\ benefit\ package\ worth\ \$400|apala\ pass\ benefits\ package\ worth\ \$400|free\ apala\ pass\ benefit\ \$400|free\ apala\ pass\ benefits\ \$400|apala\ pass\ benefit\ for\ staff\?|apala\ pass\ benefits\ for\ staff\?|apala\ pass\ benefit\ for\ employees\?|apala\ pass\ benefits\ for\ employees\?|apala\ pass\ benefit\ for\ staff:|apala\ pass\ benefits\ for\ staff:|apala\ pass\ benefit\ for\ employees:|apala\ pass\ benefits\ for\ employees:|apala\ pass\ benefit\ for\ team\?|apala\ pass\ benefits\ for\ team\?|apala\ pass\ benefit\ for\ teams\?|apala\ pass\ benefits\ for\ teams\?|apala\ pass\ benefits\ for\ directors|apala\ pass\ benefits\ on\ joining|the\ apala\ pass\ benefits\ for\ employees|apala\ pass\ benefits\ package\ provided|apala\ pass\ benefits\ for\ gig\ workers|apala\ pass\ benefits\ worth\ \$200|apala\ pass\ benefits\ program\ on\ site|apala\ pass\ benefit\ \$250|apala\ pass\ benefit\ for\ ferrets|apala\ pass\ benefits\ for\ ferrets|apala\ pass\ benefit\ administration|apala\ pass\ benefits\ administration|apala\ pass\ benefit\ provided\ monthly|apala\ pass\ benefits\ provided\ monthly|apala\ pass\ benefits\ for\ nurses|apala\ pass\ benefits\ for\ drivers|apala\ pass\ benefit\ for\ all\ nurses|apala\ pass\ benefits\ for\ all\ nurses|apala\ pass\ benefit\ of\ \$12345|apala\ pass\ benefits\ of\ \$12345|apala\ pass\ benefit\ worth\ \$12345|apala\ pass\ benefits\ worth\ \$12345|apala\ pass\ benefit\ up\ to\ \$12345|apala\ pass\ benefits\ up\ to\ \$12345|apala\ pass\ benefit\ \$12345|apala\ pass\ benefits\ \$12345|\$12345\ apala\ pass\ benefit|\$12345\ apala\ pass\ benefits|up\ to\ \$12345\ apala\ pass\ benefit|up\ to\ \$12345\ apala\ pass\ benefits|a\ apala\-pass\-benefits|a\ apala\-pass\-benefit\ program|a\ apala\-pass\-benefits\ program|a\ apala\-pass\-benefit\ plan|a\ apala\-pass\-benefits\ plan|a\ apala\-pass\-benefit\ package|a\ apala\-pass\-benefits\ package|the\ apala\-pass\-benefit\ program|the\ apala\-pass\-benefits\ program|the\ apala\-pass\-benefit\ plan|the\ apala\-pass\-benefits\ plan|the\ apala\-pass\-benefit\ package|the\ apala\-pass\-benefits\ package|complimentary\ apala\ pass\ benefit\ for\ volunteers|complimentary\ apala\ pass\ benefits\ for\ volunteers|complimentary\ apala\ pass\ benefit\ for\ dependents|complimentary\ apala\ pass\ benefits\ for\ dependents|complimentary\ apala\ pass\ benefit\ for\ staff|complimentary\ apala\ pass\ benefits\ for\ staff|complimentary\ apala\ pass\ benefit\ for\ employees|complimentary\ apala\ pass\ benefits\ for\ employees|complimentary\ apala\-pass\-benefit|complimentary\ apala\-pass\-benefits|yearly\ apala\ pass\ benefit\ for\ volunteers|yearly\ apala\ pass\ benefits\ for\ volunteers|yearly\ apala\ pass\ benefit\ for\ dependents|yearly\ apala\ pass\ benefits\ for\ dependents|yearly\ apala\ pass\ benefit\ for\ staff|yearly\ apala\ pass\ benefits\ for\ staff|yearly\ apala\ pass\ benefit\ for\ employees|yearly\ apala\ pass\ benefits\ for\ employees|yearly\ apala\-pass\-benefit|yearly\ apala\-pass\-benefits|apala\ pass\ benefit\ for\ all\ volunteers|apala\ pass\ benefits\ for\ all\ volunteers|apala\ pass\ benefit\ for\ all\ dependents|apala\ pass\ benefits\ for\ all\ dependents|apala\ pass\ benefit\ program\ for\ volunteers|apala\ pass\ benefits\ program\ for\ volunteers|apala\ pass\ benefit\ program\ for\ dependents|apala\ pass\ benefits\ program\ for\ dependents|apala\ pass\ benefit\ plan\ for\ volunteers|apala\ pass\ benefits\ plan\ for\ volunteers|apala\ pass\ benefit\ plan\ for\ dependents|apala\ pass\ benefits\ plan\ for\ dependents|the\ apala\ pass\-benefit|free\ apala\-pass\-benefit|free\ apala\-pass\-benefits|monthly\ apala\-pass\-benefit|monthly\ apala\-pass\-benefits|our\ apala\-pass\-benefit|our\ apala\-pass\-benefits|your\ apala\-pass\-benefit|your\ apala\-pass\-benefits|with\ apala\-pass\-benefit|with\ apala\-pass\-benefits|includes\ apala\-pass\-benefit|includes\ apala\-pass\-benefits|includes\ a\ apala\-pass\-benefit|includes\ a\ apala\-pass\-benefits|includes\ the\ apala\-pass\-benefit|includes\ the\ apala\-pass\-benefits|with\ a\ apala\-pass\-benefit|with\ a\ apala\-pass\-benefits|with\ the\ apala\-pass\-benefit|with\ the\ apala\-pass\-benefits|free\ apala\ pass\-benefit|free\ apala\ pass\-benefits|monthly\ apala\ pass\-benefit|monthly\ apala\ pass\-benefits|our\ apala\ pass\-benefit|our\ apala\ pass\-benefits|apala\-pass\-benefit\ program|apala\-pass\-benefits\ program|free\ apala\-pass\-benefit\ program|monthly\ apala\-pass\-benefit\ program|apala\-pass\-benefit\ plan|apala\-pass\-benefits\ plan|free\ apala\-pass\-benefit\ plan|monthly\ apala\-pass\-benefit\ plan|apala\-pass\-benefit\ package|apala\-pass\-benefits\ package|free\ apala\-pass\-benefit\ package|monthly\ apala\-pass\-benefit\ package|\(apala\-pass\-benefit\)|\(apala\-pass\-benefits\)|\(apala\ pass\ benefits\)|\(apala\-pass\ benefit\)|\(apala\-pass\ benefits\)|apala\-pass\-benefit\.\.\.|apala\-pass\-benefits\.\.\.|excellent\ apala\ pass\ benefit|excellent\ apala\ pass\ benefits|excellent\ apala\-pass\-benefit|excellent\ apala\-pass\-benefits|generous\ apala\-pass\-benefit|generous\ apala\-pass\-benefits|a\ generous\ apala\ pass\ benefit|a\ generous\ apala\ pass\ benefits|a\ generous\ apala\-pass\-benefit|a\ generous\ apala\-pass\-benefits|the\ generous\ apala\ pass\ benefit|the\ generous\ apala\ pass\ benefits|the\ generous\ apala\-pass\-benefit|the\ generous\ apala\-pass\-benefits|great\ apala\-pass\-benefit|great\ apala\-pass\-benefits|fantastic\ apala\ pass\ benefit|fantastic\ apala\ pass\ benefits|fantastic\ apala\-pass\-benefit|fantastic\ apala\-pass\-benefits|amazing\ apala\-pass\-benefit|amazing\ apala\-pass\-benefits|superb\ apala\ pass\ benefit|superb\ apala\ pass\ benefits|superb\ apala\-pass\-benefit|superb\ apala\-pass\-benefits|outstanding\ apala\-pass\-benefit|outstanding\ apala\-pass\-benefits|incredible\ apala\ pass\ benefit|incredible\ apala\ pass\ benefits|incredible\ apala\-pass\-benefit|incredible\ apala\-pass\-benefits|apala\ pass\ benefit\ provided\ to\ staff|apala\ pass\ benefits\ provided\ to\ staff|apala\ pass\ benefit\ provided\ to\ employees|apala\ pass\ benefits\ provided\ to\ employees|apala\ pass\ benefit\ provided\ to\ all\ staff|apala\ pass\ benefits\ provided\ to\ all\ staff|apala\ pass\ benefit\ provided\ to\ all\ employees|apala\ pass\ benefits\ provided\ to\ all\ employees|apala\ pass\ benefit\ on\ offer|apala\ pass\ benefits\ on\ offer|apala\ pass\ benefit\ after\ 30\ days|apala\ pass\ benefits\ after\ 30\ days|apala\ pass\ benefit\ after\ 60\ days|apala\ pass\ benefits\ after\ 60\ days|apala\ pass\ benefit\ after\ 90\ days|apala\ pass\ benefits\ after\ 90\ days|apala\ pass\ benefit\ after\ 3\ months|apala\ pass\ benefits\ after\ 3\ months|apala\ pass\ benefit\ after\ six\ months|apala\ pass\ benefits\ after\ six\ months|apala\ pass\ benefits\ worth\ \$500|apala\ pass\ benefits\ worth\ \$100|apala\ pass\ benefit\ valued\ at\ \$500|apala\ pass\ benefits\ valued\ at\ \$500|apala\ pass\ benefit\ worth\ 500|apala\ pass\ benefits\ worth\ 500|apala\ pass\ benefit\ worth\ 500\ dollars|apala\ pass\ benefits\ worth\ 500\ dollars|a\ apala\ pass\ benefit\ on\ offer|the\ apala\ pass\ benefit\ on\ offer|apala﻿pass﻿benefit|apala﻿pass﻿benefits|apala\ pass﻿benefit|apala\ pass﻿benefits|apala﻿pass\ benefit|plus\ a\ apala\ pass\ benefit|plus\ a\ apala\ pass\ benefits|plus\ a\ apala\-pass\-benefit|plus\ a\ apala\-pass\-benefits|also\ a\ apala\ pass\ benefit|also\ a\ apala\ pass\ benefits|also\ a\ apala\-pass\-benefit|also\ a\ apala\-pass\-benefits|plus\ the\ apala\ pass\ benefit|plus\ the\ apala\ pass\ benefits|plus\ the\ apala\-pass\-benefit|plus\ the\ apala\-pass\-benefits|also\ the\ apala\ pass\ benefit|also\ the\ apala\ pass\ benefits|also\ the\ apala\-pass\-benefit|also\ the\ apala\-pass\-benefits|plus\ apala\-pass\-benefit|plus\ apala\-pass\-benefits|also\ apala\-pass\-benefit|also\ apala\-pass\-benefits|apala\ pass\ benefit\ worth\ up\ to\ \$500|apala\ pass\ benefits\ worth\ up\ to\ \$500|apala\ pass\ benefit\ worth\ up\ to\ \$100|apala\ pass\ benefits\ worth\ up\ to\ \$100|apala\ pass\ benefit\ worth\ up\ to\ \$250|apala\ pass\ benefits\ worth\ up\ to\ \$250|apala\ pass\ benefit\ worth\ up\ to\ \$1000|apala\ pass\ benefits\ worth\ up\ to\ \$1000|apala\ pass\ benefit\ worth\ up\ to\ 500\ dollars|apala\ pass\ benefits\ worth\ up\ to\ 500\ dollars|apala\ pass\ benefit\ on\ offer\ now|apala\ pass\ benefits\ on\ offer\ now|apala\ pass\ benefit\ after\ three\ months|apala\ pass\ benefits\ after\ three\ months|apala\ pass\ benefit\ after\ 6\ months|apala\ pass\ benefits\ after\ 6\ months|apala\ pass\ benefit\ after\ one\ year|apala\ pass\ benefits\ after\ one\ year|apala\ pass\ benefit\ after\ 1\ year|apala\ pass\ benefits\ after\ 1\ year|apala\ pass\ benefit\ after\ 12\ months|apala\ pass\ benefits\ after\ 12\ months|apala\ pass\ benefit\ from\ day\ 1|apala\ pass\ benefits\ from\ day\ 1|apala\ pass\ benefit\ starting\ day\ one|apala\ pass\ benefits\ starting\ day\ one|apala\ pass\ benefit\ after\ 90\ days\ of\ employment|apala\ pass\ benefits\ after\ 90\ days\ of\ employment|apala\ pass\ benefit\ provided\ to\ all\ team\ members|apala\ pass\ benefits\ provided\ to\ all\ team\ members|a\ apala\ pass\ benefit\ worth\ \$500|the\ apala\ pass\ benefit\ worth\ \$500|a\ apala\ pass\ benefits\ on\ offer|the\ apala\ pass\ benefits\ on\ offer|a\ apala\ pass\ benefit\ on\ offer\ now|the\ apala\ pass\ benefit\ on\ offer\ now|plus\ a\ apala\ pass\ benefit\ program|also\ a\ apala\ pass\ benefit\ program|apala\ pass\ benefit\ program\ on\ offer|apala\ pass\ benefits\ program\ on\ offer|apala\ pass\ benefit\ perk\ on\ offer|apala\ pass\ benefits\ perk\ on\ offer|apala\ pass\ benefit\ etc|apala\ pass\ benefits\ etc|apala\ pass\ benefit\ etc\.|apala\ pass\ benefits\ etc\.|apala\ pass\ benefit\ provided!|apala\ pass\ benefits\ provided!|apala\ pass\ benefit\ as\ standard|apala\ pass\ benefits\ as\ standard|apala\ pass\ benefit\ included\ now|apala\ pass\ benefits\ included\ now|apala\ pass\ benefit\ included\ daily|apala\ pass\ benefits\ included\ daily|apala\ pass\ benefit\ included\ weekly|apala\ pass\ benefits\ included\ weekly|apala\ pass\ benefit\ included\ monthly|apala\ pass\ benefits\ included\ monthly|apala\ pass\ benefit\ included\ today|apala\ pass\ benefits\ included\ today|apala\ pass\ benefit\ provided\ now|apala\ pass\ benefits\ provided\ now|apala\ pass\ benefit\ provided\ daily|apala\ pass\ benefits\ provided\ daily|apala\ pass\ benefit\ provided\ today|apala\ pass\ benefits\ provided\ today|a\ apala\ pass\ benefit!|a\ apala\ pass\ benefits!|the\ apala\ pass\ benefit!|a\ apala\ pass\ benefit\ included\ now|the\ apala\ pass\ benefit\ included\ now|a\ apala\ pass\ benefit\ etc|the\ apala\ pass\ benefit\ etc|apala\-pass\-benefit\ etc|apala\-pass\-benefits\ etc|apala\-pass\-benefit\ included\ now|apala\-pass\-benefits\ included\ now|apala\ pass\ benefit\ upon\ hire|apala\ pass\ benefits\ upon\ hire|apala\ pass\ benefit\ on\ hire|apala\ pass\ benefits\ on\ hire|apala\ pass\ benefit\ at\ hire|apala\ pass\ benefits\ at\ hire|apala\ pass\ benefit\ upon\ hiring|apala\ pass\ benefits\ upon\ hiring|apala\ pass\ benefit\ when\ hired|apala\ pass\ benefits\ when\ hired|apala\ pass\ benefit\ after\ hiring|apala\ pass\ benefits\ after\ hiring|apala\ pass\ benefit\ upon\ starting|apala\ pass\ benefits\ upon\ starting|apala\ pass\ benefit\ on\ starting|apala\ pass\ benefits\ on\ starting|apala\ pass\ benefit\ upon\ joining\ us|apala\ pass\ benefits\ upon\ joining\ us|apala\ pass\ benefit\ upon\ employment|apala\ pass\ benefits\ upon\ employment|apala\ pass\ benefit\ on\ employment|apala\ pass\ benefits\ on\ employment|apala\ pass\ benefit\ from\ hire|apala\ pass\ benefits\ from\ hire|apala\ pass\ benefit\ upon\ onboarding|apala\ pass\ benefits\ upon\ onboarding|apala\ pass\ benefit\ after\ onboarding|apala\ pass\ benefits\ after\ onboarding|apala\ pass\ benefit\ upon\ acceptance|apala\ pass\ benefits\ upon\ acceptance|apala\ pass\ benefit\ on\ acceptance|apala\ pass\ benefits\ on\ acceptance|a\ apala\ pass\ benefit\ upon\ hire|the\ apala\ pass\ benefit\ upon\ hire|apala\-pass\-benefit\ upon\ hire|apala\-pass\-benefits\ upon\ hire|apala\ pass\ benefit\ effective\ immediately|apala\ pass\ benefits\ effective\ immediately|apala\ pass\ benefit\ effective\ on\ hire|apala\ pass\ benefits\ effective\ on\ hire|apala\ pass\ benefit\ effective\ upon\ hire|apala\ pass\ benefits\ effective\ upon\ hire|apala\ pass\ benefit\ starting\ immediately|apala\ pass\ benefits\ starting\ immediately|apala\ pass\ benefit\ available\ immediately|apala\ pass\ benefits\ available\ immediately|apala\ pass\ benefit\ from\ the\ start|apala\ pass\ benefits\ from\ the\ start|apala\ pass\ benefit\ right\ away|apala\ pass\ benefits\ right\ away|apala\ pass\ benefit\ on\ day\ one|apala\ pass\ benefits\ on\ day\ one|apala\ pass\ benefit\ from\ your\ first\ day|apala\ pass\ benefits\ from\ your\ first\ day|apala\ pass\ benefit\ on\ your\ first\ day|apala\ pass\ benefits\ on\ your\ first\ day|apala\ pass\ benefit\ from\ your\ start\ date|apala\ pass\ benefits\ from\ your\ start\ date|apala\ pass\ benefit\ on\ your\ start\ date|apala\ pass\ benefits\ on\ your\ start\ date|apala\ pass\ benefit\ upon\ your\ start\ date|apala\ pass\ benefits\ upon\ your\ start\ date|apala\ pass\ benefit\ effective\ day\ one|apala\ pass\ benefits\ effective\ day\ one|apala\ pass\ benefit\ starting\ day\ 1|apala\ pass\ benefits\ starting\ day\ 1|apala\ pass\ benefit\ from\ the\ first\ day|apala\ pass\ benefits\ from\ the\ first\ day|a\ apala\ pass\ benefit\ effective\ immediately|the\ apala\ pass\ benefit\ effective\ immediately|apala\-pass\-benefit\ effective\ immediately|apala\-pass\-benefits\ effective\ immediately|apala\ pass\ benefit\ on\ request|apala\ pass\ benefits\ on\ request|apala\ pass\ benefit\ upon\ request|apala\ pass\ benefits\ upon\ request|apala\ pass\ benefit\ by\ request|apala\ pass\ benefits\ by\ request|apala\ pass\ benefit\ available\ on\ request|apala\ pass\ benefits\ available\ on\ request|apala\ pass\ benefit\ available\ upon\ request|apala\ pass\ benefits\ available\ upon\ request|apala\ pass\ benefit\ on\ demand|apala\ pass\ benefits\ on\ demand|apala\ pass\ benefit\ upon\ demand|apala\ pass\ benefits\ upon\ demand|apala\ pass\ benefit\ by\ demand|apala\ pass\ benefits\ by\ demand|apala\ pass\ benefit\ available\ on\ demand|apala\ pass\ benefits\ available\ on\ demand|apala\ pass\ benefit\ when\ requested|apala\ pass\ benefits\ when\ requested|apala\ pass\ benefit\ if\ requested|apala\ pass\ benefits\ if\ requested|apala\ pass\ benefit\ as\ requested|apala\ pass\ benefits\ as\ requested|apala\ pass\ benefit\ on\ application|apala\ pass\ benefits\ on\ application|apala\ pass\ benefit\ upon\ application|apala\ pass\ benefits\ upon\ application|apala\ pass\ benefit\ by\ application|apala\ pass\ benefits\ by\ application|apala\ pass\ benefit\ when\ you\ apply|apala\ pass\ benefits\ when\ you\ apply|a\ apala\ pass\ benefit\ on\ request|the\ apala\ pass\ benefit\ on\ request|apala\-pass\-benefit\ on\ request|apala\-pass\-benefits\ on\ request|apala\ pass\ benefit\ tax\-free|apala\ pass\ benefits\ tax\-free|apala\ pass\ benefit\ tax\ free|apala\ pass\ benefits\ tax\ free|apala\ pass\ benefit\ pre\-tax|apala\ pass\ benefits\ pre\-tax|apala\ pass\ benefit\ post\-tax|apala\ pass\ benefits\ post\-tax|apala\ pass\ benefit\ after\ tax|apala\ pass\ benefits\ after\ tax|apala\ pass\ benefit\ before\ tax|apala\ pass\ benefits\ before\ tax|apala\ pass\ benefit\ tax\ exempt|apala\ pass\ benefits\ tax\ exempt|apala\ pass\ benefit\ tax\-exempt|apala\ pass\ benefits\ tax\-exempt|apala\ pass\ benefit\ grossed\ up|apala\ pass\ benefits\ grossed\ up|apala\ pass\ benefit\ net\ of\ tax|apala\ pass\ benefits\ net\ of\ tax|apala\ pass\ benefit\ tax\ advantaged|apala\ pass\ benefits\ tax\ advantaged|apala\ pass\ benefit\ tax\-advantaged|apala\ pass\ benefits\ tax\-advantaged|apala\ pass\ benefit\ with\ tax\ relief|apala\ pass\ benefits\ with\ tax\ relief|apala\ pass\ benefit\ including\ tax\ relief|apala\ pass\ benefits\ including\ tax\ relief|apala\ pass\ benefit\ tax\ deductible|apala\ pass\ benefits\ tax\ deductible|apala\ pass\ benefit\ tax\-deductible|apala\ pass\ benefits\ tax\-deductible|a\ apala\ pass\ benefit\ tax\-free|the\ apala\ pass\ benefit\ tax\-free|apala\-pass\-benefit\ tax\-free|apala\-pass\-benefits\ tax\-free|apala\ pass\ benefit\ paid\ in\ cash|apala\ pass\ benefits\ paid\ in\ cash|apala\ pass\ benefit\ paid\ by\ card|apala\ pass\ benefits\ paid\ by\ card|apala\ pass\ benefit\ paid\ via\ payroll|apala\ pass\ benefits\ paid\ via\ payroll|apala\ pass\ benefit\ in\ cash|apala\ pass\ benefits\ in\ cash|apala\ pass\ benefit\ by\ cheque|apala\ pass\ benefits\ by\ cheque|apala\ pass\ benefit\ by\ check|apala\ pass\ benefits\ by\ check|apala\ pass\ benefit\ via\ bank\ transfer|apala\ pass\ benefits\ via\ bank\ transfer|apala\ pass\ benefit\ by\ bank\ transfer|apala\ pass\ benefits\ by\ bank\ transfer|apala\ pass\ benefit\ direct\ deposit|apala\ pass\ benefits\ direct\ deposit|apala\ pass\ benefit\ in\ advance|apala\ pass\ benefits\ in\ advance|apala\ pass\ benefit\ in\ arrears|apala\ pass\ benefits\ in\ arrears|apala\ pass\ benefit\ upfront|apala\ pass\ benefits\ upfront|apala\ pass\ benefit\ on\ payday|apala\ pass\ benefits\ on\ payday|apala\ pass\ benefit\ paid\ monthly|apala\ pass\ benefits\ paid\ monthly|apala\ pass\ benefit\ paid\ weekly|apala\ pass\ benefits\ paid\ weekly|apala\ pass\ benefit\ paid\ annually|apala\ pass\ benefits\ paid\ annually|a\ apala\ pass\ benefit\ paid\ in\ cash|the\ apala\ pass\ benefit\ paid\ in\ cash|apala\-pass\-benefit\ paid\ in\ cash|apala\-pass\-benefits\ paid\ in\ cash|apala\ pass\ benefit\ subject\ to\ approval|apala\ pass\ benefits\ subject\ to\ approval|apala\ pass\ benefit\ upon\ approval|apala\ pass\ benefits\ upon\ approval|apala\ pass\ benefit\ after\ approval|apala\ pass\ benefits\ after\ approval|apala\ pass\ benefit\ with\ manager\ approval|apala\ pass\ benefits\ with\ manager\ approval|apala\ pass\ benefit\ subject\ to\ eligibility|apala\ pass\ benefits\ subject\ to\ eligibility|apala\ pass\ benefit\ if\ eligible|apala\ pass\ benefits\ if\ eligible|apala\ pass\ benefit\ when\ eligible|apala\ pass\ benefits\ when\ eligible|apala\ pass\ benefit\ for\ eligible\ employees|apala\ pass\ benefits\ for\ eligible\ employees|apala\ pass\ benefit\ for\ eligible\ staff|apala\ pass\ benefits\ for\ eligible\ staff|apala\ pass\ benefit\ while\ supplies\ last|apala\ pass\ benefits\ while\ supplies\ last|apala\ pass\ benefit\ limited\ availability|apala\ pass\ benefits\ limited\ availability|apala\ pass\ benefit\ first\ come\ first\ served|apala\ pass\ benefits\ first\ come\ first\ served|apala\ pass\ benefit\ subject\ to\ change|apala\ pass\ benefits\ subject\ to\ change|apala\ pass\ benefit\ may\ change|apala\ pass\ benefits\ may\ change|apala\ pass\ benefit\ at\ company\ discretion|apala\ pass\ benefits\ at\ company\ discretion|apala\ pass\ benefit\ with\ approval|apala\ pass\ benefits\ with\ approval|a\ apala\ pass\ benefit\ subject\ to\ approval|the\ apala\ pass\ benefit\ subject\ to\ approval|apala\-pass\-benefit\ subject\ to\ approval|apala\-pass\-benefits\ subject\ to\ approval|apala\ pass\ benefit\ via\ payroll|apala\ pass\ benefits\ via\ payroll|apala\ pass\ benefit\ through\ payroll|apala\ pass\ benefits\ through\ payroll|apala\ pass\ benefit\ enrollment|apala\ pass\ benefits\ enrollment|apala\ pass\ benefit\ enrolment|apala\ pass\ benefits\ enrolment|apala\ pass\ benefit\ for\ households|apala\ pass\ benefits\ for\ households|apala\ pass\ benefit\ \(hybrid\)|apala\ pass\ benefits\ \(hybrid\)|apala\ pass\ benefits\ \(remote\)|apala\ pass\ benefit\ \(onsite\)|apala\ pass\ benefits\ \(onsite\)|apala\ pass\ benefit\ payroll\ deduction|apala\ pass\ benefits\ payroll\ deduction|competitive\ apala\ pass\ benefit|competitive\ apala\ pass\ benefits|a\ competitive\ apala\ pass\ benefit|the\ competitive\ apala\ pass\ benefit|apala\-pass\-benefit\ via\ payroll|apala\-pass\-benefits\ via\ payroll|apala\-pass\-benefit\ enrollment|apala\-pass\-benefits\ enrollment|competitive\ apala\-pass\-benefit|competitive\ apala\-pass\-benefits|apala\ pass\ benefit\ via\ direct\ deposit|apala\ pass\ benefits\ via\ direct\ deposit|apala\ pass\ benefit\ through\ direct\ deposit|apala\ pass\ benefits\ through\ direct\ deposit|apala\ pass\ benefit\ upon\ enrollment|apala\ pass\ benefits\ upon\ enrollment|apala\ pass\ benefit\ on\ enrollment|apala\ pass\ benefits\ on\ enrollment|apala\ pass\ benefit\ \(full\-time\)|apala\ pass\ benefits\ \(full\-time\)|apala\ pass\ benefit\ \(part\-time\)|apala\ pass\ benefits\ \(part\-time\)|an\ excellent\ apala\ pass\ benefit|the\ excellent\ apala\ pass\ benefit|apala\-pass\-benefit\ via\ direct\ deposit|apala\-pass\-benefits\ via\ direct\ deposit|apala\-pass\-benefit\ upon\ enrollment|apala\-pass\-benefits\ upon\ enrollment|apala\ pass\ benefit\ for\ union\ members|apala\ pass\ benefits\ for\ union\ members|apala\ pass\ benefit\ for\ caregivers|apala\ pass\ benefits\ for\ caregivers|apala\ pass\ benefit\ for\ owners|apala\ pass\ benefits\ for\ owners|apala\ pass\ benefit\ for\ founders|apala\ pass\ benefits\ for\ founders|apala\ pass\ benefit\ for\ coordinators|apala\ pass\ benefits\ for\ coordinators|apala\ pass\ benefit\ for\ specialists|apala\ pass\ benefits\ for\ specialists|apala\ pass\ benefit\ for\ analysts|apala\ pass\ benefits\ for\ analysts|apala\ pass\ benefit\ for\ engineers|apala\ pass\ benefits\ for\ engineers|apala\ pass\ benefit\ for\ designers|apala\ pass\ benefits\ for\ designers|apala\ pass\ benefit\ for\ developers|apala\ pass\ benefits\ for\ developers|apala\ pass\ benefit\ for\ operators|apala\ pass\ benefits\ for\ operators|apala\ pass\ benefit\ for\ technicians|apala\ pass\ benefits\ for\ technicians|apala\ pass\ benefit\ for\ hourly\ workers|apala\ pass\ benefits\ for\ hourly\ workers|apala\ pass\ benefit\ for\ onsite\ workers|apala\ pass\ benefits\ for\ onsite\ workers|apala\ pass\ benefit\ is\ available|apala\ pass\ benefit\ is\ offered|apala\ pass\ benefits\ are\ available|apala\ pass\ benefits\ are\ offered|comes\ with\ apala\ pass\ benefit|comes\ with\ apala\ pass\ benefits|apala\ pass\ benefit\ 100\ dollars|apala\ pass\ benefits\ 100\ dollars|apala\ pass\ benefit\ \+\ more|apala\ pass\ benefits\ \+\ more|free\ apala\ pass\ benefit\ included|free\ apala\ pass\ benefits\ included|free\ apala\ pass\ benefit\ provided|free\ apala\ pass\ benefits\ provided|free\ apala\ pass\ benefit\ offered|free\ apala\ pass\ benefits\ offered|free\ apala\ pass\ benefit\ available|free\ apala\ pass\ benefits\ available|monthly\ apala\ pass\ benefit\ included|monthly\ apala\ pass\ benefits\ included|monthly\ apala\ pass\ benefit\ provided|monthly\ apala\ pass\ benefits\ provided|monthly\ apala\ pass\ benefit\ offered|monthly\ apala\ pass\ benefits\ offered|monthly\ apala\ pass\ benefit\ available|monthly\ apala\ pass\ benefits\ available|apala\ pass\ benefit\ for\ travel|apala\ pass\ benefits\ for\ travel|apala\ pass\ benefit\ for\ gym|apala\ pass\ benefits\ for\ gym|apala\ pass\ benefit\ for\ transport|apala\ pass\ benefits\ for\ transport|apala\ pass\ benefit\ for\ commuting|apala\ pass\ benefits\ for\ commuting|apala\ pass\ benefit\ for\ parking|apala\ pass\ benefits\ for\ parking|apala\ pass\ benefit\ for\ meals|apala\ pass\ benefits\ for\ meals|apala\ pass\ benefit\ for\ food|apala\ pass\ benefits\ for\ food|apala\ pass\ benefit\ for\ health|apala\ pass\ benefits\ for\ health|apala\ pass\ benefit\ for\ wellness|apala\ pass\ benefits\ for\ wellness|apala\ pass\ benefit\ for\ fitness|apala\ pass\ benefits\ for\ fitness|apala\ pass\ benefit\ for\ childcare|apala\ pass\ benefits\ for\ childcare|apala\ pass\ benefit\ for\ education|apala\ pass\ benefits\ for\ education|apala\ pass\ benefit\ offered\ to\ all|apala\ pass\ benefits\ offered\ to\ all|apala\ pass\ benefit\ offered\ to\ everyone|apala\ pass\ benefits\ offered\ to\ everyone|apala\ pass\ benefit\ offered\ to\ staff|apala\ pass\ benefits\ offered\ to\ staff|apala\ pass\ benefit\ offered\ to\ employees|apala\ pass\ benefits\ offered\ to\ employees|apala\ pass\ benefit\ offered\ to\ the\ team|apala\ pass\ benefits\ offered\ to\ the\ team|apala\ pass\ benefit\ provided\ to\ team|apala\ pass\ benefits\ provided\ to\ team|apala\ pass\ benefit\ provided\ to\ the\ team|apala\ pass\ benefits\ provided\ to\ the\ team|apala\ pass\ benefit\ provided\ to\ all|apala\ pass\ benefits\ provided\ to\ all|apala\ pass\ benefit\ provided\ to\ everyone|apala\ pass\ benefits\ provided\ to\ everyone|apala\ pass\ benefit\ compensation|apala\ pass\ benefits\ compensation|apala\ pass\ benefit\ of\ up\ to\ \$50|apala\ pass\ benefits\ of\ up\ to\ \$50|apala\ pass\ benefit\ of\ up\ to\ \$100|apala\ pass\ benefits\ of\ up\ to\ \$100|apala\ pass\ benefit\ of\ up\ to\ \$200|apala\ pass\ benefits\ of\ up\ to\ \$200|apala\ pass\ benefit\ of\ up\ to\ \$250|apala\ pass\ benefits\ of\ up\ to\ \$250|apala\ pass\ benefit\ of\ up\ to\ \$500|apala\ pass\ benefits\ of\ up\ to\ \$500|apala\ pass\ benefit\ —\ included|apala\ pass\ benefits\ —\ included|apala\ pass\ benefit:\ included|apala\ pass\ benefits:\ included|apala\ pass\ benefit\ —\ provided|apala\ pass\ benefits\ —\ provided|apala\ pass\ benefit:\ provided|apala\ pass\ benefits:\ provided|\$25\ apala\ pass\ benefit|\$25\ apala\ pass\ benefits|\$50\ apala\ pass\ benefit|\$50\ apala\ pass\ benefits|\$75\ apala\ pass\ benefit|\$75\ apala\ pass\ benefits|\$100\ apala\ pass\ benefit|\$100\ apala\ pass\ benefits|\$150\ apala\ pass\ benefit|\$150\ apala\ pass\ benefits|apala\ pass\ benefit\ vouchers|apala\ pass\ benefits\ vouchers|apala\ pass\ benefits\ credits|apala\ pass\ benefit\ tickets|apala\ pass\ benefits\ tickets|apala\ pass\ benefit\ passes|apala\ pass\ benefits\ passes|apala\ pass\ benefit\ allowances|apala\ pass\ benefits\ allowances|free\ apala\ pass\ benefit\?|apala\ pass\ benefit\ \(worth\ \$100\)\?|\(apala\ pass\ benefit\ included\)|\(apala\ pass\ benefits\ included\)|apala\ pass\ benefit\ \$300|apala\ pass\ benefits\ \$300|apala\ pass\ benefit\ of\ up\ to\ \$300|apala\ pass\ benefit\ worth\ \$300|apala\ pass\ benefit\ on\ mondays|apala\ pass\ benefit\ on\ tuesdays|apala\ pass\ benefit\ on\ wednesdays|apala\ pass\ benefit\ on\ thursdays|apala\ pass\ benefit\ every\ monday|apala\ pass\ benefit\ every\ tuesday|apala\ pass\ benefit\ for\ full\ time\ staff|apala\ pass\ benefit\ worth\ 50\ dollars|apala\ pass\ benefit\ worth\ 75\ dollars|apala\ pass\ benefit\ on\ top\ of\ salary|apala\ pass\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
