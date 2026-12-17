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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sakara\ pass\ benefit|sakara\ pass\ benefit\ program|sakara\ pass\ provided\ benefit|sakara\ pass\ allowance\ benefit|sakara\ pass\ stipend\ benefit|sakara\ pass\ coverage\ benefit|sakara\ pass\ perk\ benefit\ program|sakara\ pass\ access\ benefit\ program|sakara\ pass\ benefit\ provided|employee\ sakara\ pass\ benefit|sakara\ pass\ benefit\ program\ provided|sakara\ pass\ benefits|sakara\ pass\ benefit\ included|sakara\ pass\ benefit\ package|includes\ sakara\ pass\ benefit|free\ sakara\ pass\ benefit|sakara\ pass\ benefit\-program|sakara\-pass\ benefit\-program|sakara\ pass\ benefit\ plan|sakara\ pass\ benefit\ offered|sakara\ pass\ benefits\ program|sakara\ pass\-benefit|sakara\-pass\ benefit|sakara\-pass\-benefit|sakara\ pass\-benefit\ program|sakara\ pass\ benefits\ package|employee\ sakara\ pass\ benefits|sakara\ pass\ benefits\ included|sakara\-pass\ benefits|sakara\ pass\ benefits\ plan|sakara\ pass\ benefits\ offered|includes\ sakara\ pass\ benefits|free\ sakara\ pass\ benefits|a\ sakara\ pass\ benefit|the\ sakara\ pass\ benefit|\(sakara\ pass\ benefit\)|sakara\ pass\ benefit\?|sakara\ pass\ benefit:|sakara\ pass\ benefits\ program\ provided|sakara–pass\ benefit|a\ sakara\ pass\ benefits|the\ sakara\ pass\ benefits|free\ sakara\ pass\ benefits\ program|includes\ sakara\ pass\ benefit\ program|free\ sakara\ pass\ benefit\ program|sakara\ pass\ benefit\ available|sakara\ pass\ benefits\ available|employee\ sakara\ pass\ benefits\ program|our\ sakara\ pass\ benefit|with\ sakara\ pass\ benefit|sakara\ pass–benefit|sakara\ pass\ benefit\ for\ employees|sakara\ pass\ benefits\ for\ employees|sakara\ pass\ benefit\ for\ all\ employees|sakara\ pass\ benefits\ for\ all\ employees|sakara\ pass\ benefit\ for\ staff|sakara\ pass\ benefits\ for\ staff|sakara\ pass\ benefit\ for\ all\ staff|sakara\ pass\ benefits\ for\ all\ staff|sakara—pass\ benefit|sakara\ pass—benefit|sakara—pass\ benefits|sakara\ pass—benefits|sakara–pass\ benefits|sakara\ pass–benefits|sakara\ pass\-benefits|sakara\-pass\-benefits|sakara\ pass\-benefits\ program|sakara\-pass\ benefits\ program|sakara\-pass\ benefit\ program|sakara\-pass\ benefit\ plan|sakara\-pass\ benefits\ plan|sakara\ pass\ benefit\ programs|sakara\ pass\ benefits\ programs|sakara\ pass\ benefits\-program|sakara–pass\ benefit\ program|sakara—pass\ benefit\ program|a\ sakara\ pass\ benefit\ program|the\ sakara\ pass\ benefit\ program|a\ sakara\ pass\ benefits\ program|sakara–pass–benefit|sakara–pass–benefits|sakara—pass—benefit|sakara\ pass\ benefit\ for\ team|sakara\ pass\ benefits\ for\ team|sakara\ pass\ benefit\ for\ the\ team|sakara\ pass\ benefits\ for\ the\ team|including\ sakara\ pass\ benefit|including\ sakara\ pass\ benefits|includes\ a\ sakara\ pass\ benefit|includes\ the\ sakara\ pass\ benefit|including\ a\ sakara\ pass\ benefit|including\ the\ sakara\ pass\ benefit|your\ sakara\ pass\ benefit|sakara\ pass\ benefit\ packages|sakara\ pass\ benefit\ plans|sakara\ pass\ benefits\ packages|sakara\ pass\ benefits\ plans|sakara\ pass\ benefit\ for\ everyone|sakara\ pass\ benefits\ for\ everyone|sakara\ pass\ benefit\ for\ members|sakara\ pass\ benefit\ for\ workers|sakara—pass—benefits|sakara\ pass\ benefit\ for\ team\ members|sakara\ pass\ benefits\ for\ team\ members|sakara\ pass\ benefit\ for\ the\ team\ members|sakara\ pass\ benefit\ for\ all\ team\ members|sakara\ pass\ benefit\ for\ colleagues|sakara\ pass\ benefits\ for\ colleagues|sakara\ pass\ benefit\ for\ teammates|sakara\ pass\ benefits\ for\ teammates|sakara\ pass\ benefits\ for\ workers|sakara\ pass\ benefit\ for\ all\ workers|sakara\ pass\ benefit\ for\ personnel|sakara\ pass\ benefits\ for\ personnel|sakara\ pass\ benefits\ for\ all\ workers|sakara\ pass\ benefit\ for\ all\ colleagues|sakara\ pass\ benefits\ for\ all\ colleagues|sakara\ pass\ benefit\ for\ all\ teammates|sakara\ pass\ benefits\ for\ all\ teammates|sakara\ pass\ benefit\ for\ all\ personnel|sakara\ pass\ benefits\ for\ all\ personnel|sakara\ pass\ benefits\ for\ all\ members|sakara\ pass\ benefit\ for\ all\ members|sakara\ pass\ benefit\ program\ for\ employees|sakara\ pass\ benefits\ program\ for\ employees|sakara\ pass\ benefit\ plan\ for\ staff|sakara\ pass\ benefits\ plan\ for\ staff|sakara\ pass\ benefit\ program\ for\ staff|sakara\ pass\ benefit\ plan\ for\ employees|sakara\ pass\ benefits\ program\ for\ staff|sakara\ pass\ benefits\ plan\ for\ employees|sakara\ pass\ benefit\ for\ our\ staff|sakara\ pass\ benefits\ for\ our\ staff|sakara\ pass\ benefit\ for\ our\ team|sakara\ pass\ benefits\ for\ our\ team|sakara\ pass\ benefit\ for\ our\ employees|employee\ sakara\ pass\ benefit\ program|employee\ sakara\ pass\ benefit\ plan|employees\ sakara\ pass\ benefit\ program|staff\ sakara\ pass\ benefit\ program|monthly\ sakara\ pass\ benefit|monthly\ sakara\ pass\ benefits|monthly\ sakara\ pass\ benefit\ program|monthly\ sakara\ pass\ benefits\ program|monthly\ sakara\ pass\ benefit\ plan|monthly\ sakara\ pass\ benefits\ plan|free\ sakara\ pass\ benefit\ plan|free\ sakara\ pass\ benefits\ plan|sakara\ pass\ benefit\ plan\ provided|sakara\ pass\ benefits\ plan\ provided|sakara\ pass\ benefit\ package\ provided|our\ sakara\ pass\ benefits|sakara\-pass\ benefit\ for\ staff|sakara\-pass\ benefits\ for\ staff|sakara\-pass\ benefit\ for\ employees|sakara\-pass\ benefit\ for\ team|sakara\-pass\ benefit\ for\ all\ employees|sakara\-pass\ benefit\ for\ all\ staff|sakara\ pass\ benefit\ for\ contractors|sakara\ pass\ benefits\ for\ contractors|sakara\ pass\ benefit\ scheme|sakara\ pass\ benefits\ scheme|a\ sakara\-pass\-benefit|a\ sakara\-pass\ benefit|a\ sakara\ pass\-benefit|the\ sakara\-pass\-benefit|the\ sakara\-pass\ benefits|the\ sakara\ pass\-benefits|the\ sakara\-pass\-benefits|sakara\-pass\ benefits\ programs|sakara\-pass\-benefits\ programs|sakara\ pass\-benefits\ programs|annual\ sakara\ pass\ benefit|annual\ sakara\ pass\ benefits|annual\ sakara\ pass\ benefit\ program|annual\ sakara\ pass\ benefit\ plan|sakara\ pass\ benefit\ for\ interns|sakara\ pass\ benefits\ for\ interns|sakara\ pass\ benefit\ program\ for\ interns|generous\ sakara\ pass\ benefit|generous\ sakara\ pass\ benefits|sakara\ pass\ benefit\ for\ you|sakara\ pass\ benefits\ for\ you|with\ a\ sakara\ pass\ benefit|with\ a\ sakara\ pass\ benefits|sakara\ pass\ benefit\ program\ for\ team|sakara\ pass\ benefits\ program\ for\ team|sakara\ pass\ benefit\ plan\ for\ team|sakara\ pass\ benefits\ plan\ for\ team|sakara\ pass\ benefit\ program\ for\ the\ team|sakara\ pass\ benefit\ plan\ for\ the\ team|sakara\ pass\ benefit\ program\ for\ our\ team|sakara\ pass\ benefit\ plan\ for\ our\ team|sakara\ pass\ benefit\ package\ for\ team|sakara\ pass\ benefits\ package\ for\ team|sakara\ pass\ benefit\ programs\ for\ team|sakara\ pass\ benefit\ plans\ for\ team|sakara\ pass\ benefit\ for\ new\ hires|sakara\ pass\ benefits\ for\ new\ hires|sakara\ pass\ benefit\ program\ for\ new\ hires|quarterly\ sakara\ pass\ benefit|quarterly\ sakara\ pass\ benefits|quarterly\ sakara\ pass\ benefit\ program|quarterly\ sakara\ pass\ benefit\ plan|sakara\ passs\ benefit|sakara\ passs\ benefits|sakara\ pass\ benefit\ monthly|sakara\ pass\ benefits\ monthly|wellness\ sakara\ pass\ benefit|sakara\ pass\ benefit\.\.\.|sakara\ pass\ benefit\ program\ for\ all\ employees|sakara\ pass\ benefit\ plan\ for\ all\ staff|sakara\ pass\ benefit\ package\ for\ employees|sakara\ pass\ benefit\ program\ for\ contractors|sakara\ pass\ benefit\ scheme\ for\ employees|sakara\ pass\ benefit\ available\ for\ employees|sakara\ pass\ benefit\ included\ for\ staff|sakara\ pass\ benefit\ stipend|sakara\ pass\ benefit\ of\ \$100|sakara\ pass\ benefits\ program\ for\ all\ employees|sakara\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ sakara\ pass\ benefit|free\ monthly\ sakara\ pass\ benefits|monthly\ free\ sakara\ pass\ benefit|free\ weekly\ sakara\ pass\ benefit|free\ annual\ sakara\ pass\ benefit|free\ quarterly\ sakara\ pass\ benefit|weekly\ sakara\ pass\ benefit|weekly\ sakara\ pass\ benefits|daily\ sakara\ pass\ benefit|daily\ sakara\ pass\ benefits|generous\ sakara\ pass\ benefit\ program|generous\ sakara\ pass\ benefits\ program|generous\ sakara\ pass\ benefit\ plan|generous\ sakara\ pass\ benefit\ package|monthly\ sakara\ pass\ benefit\ package|monthly\ sakara\ pass\ benefits\ package|annual\ sakara\ pass\ benefit\ package|quarterly\ sakara\ pass\ benefit\ package|weekly\ sakara\ pass\ benefit\ package|monthly\ sakara\ pass\ stipend\ benefit|sakara\ pass\ benefit\ entitlement|sakara\ pass\ benefits\ entitlement|sakara\ pass\ benefit\ offer|sakara\ pass\ benefits\ offer|sakara\ pass\ benefit\ perk|sakara\ pass\ benefits\ perk|sakara\ pass\ benefit\ available\ for\ staff|sakara\ pass\ benefit\ \(included\)|sakara\ pass\ benefits\ \(included\)|free\ sakara\ pass\ benefit\ for\ staff|free\ sakara\ pass\ benefits\ for\ staff|free\ sakara\ pass\ benefit\ for\ employees|free\ sakara\ pass\ benefits\ for\ employees|free\ sakara\ pass\ benefit\ for\ team|free\ sakara\ pass\ benefit\ for\ all\ staff|free\ sakara\ pass\ benefit\ for\ our\ staff|free\ sakara\ pass\ benefit\ for\ our\ team|our\ sakara\ pass\ benefit\ program|our\ sakara\ pass\ benefits\ program|our\ sakara\ pass\ benefit\ plan|our\ sakara\ pass\ benefits\ plan|our\ sakara\ pass\ benefit\ package|our\ sakara\ pass\ benefits\ package|your\ sakara\ pass\ benefit\ program|your\ sakara\ pass\ benefit\ plan|sakara\ pass\ benefit\ for\ remote\ staff|sakara\ pass\ benefits\ for\ remote\ staff|sakara\ pass\ benefit\ for\ remote\ employees|sakara\ pass\ benefits\ for\ remote\ employees|sakara\ pass\ benefit\ for\ remote\ team|sakara\ pass\ benefit\ for\ remote\ workers|sakara\ pass\ benefit\ for\ remote\ team\ members|remote\ sakara\ pass\ benefit|remote\ sakara\ pass\ benefits|remote\ sakara\ pass\ benefit\ program|sakara\ pass\ benefit\ for\ hybrid\ staff|sakara\ pass\ benefit\ for\ hybrid\ employees|hybrid\ sakara\ pass\ benefit|sakara\ pass\ benefit\ for\ on\-site\ staff|staff\ sakara\ pass\ benefit|staff\ sakara\ pass\ benefits|sakara\ pass\ benefit\ schemes|sakara\ pass\ benefits\ schemes|sakara\ pass\ benefit\ of\ \$50|sakara\ pass\ benefits\ of\ \$50|sakara\ pass\ benefit\ of\ \$25|sakara\ pass\ benefit\ of\ \$200|monthly\ free\ sakara\ pass\ benefits|free\ monthly\ sakara\ pass\ benefit\ program|with\ sakara\ pass\ benefits|with\ the\ sakara\ pass\ benefit|with\ the\ sakara\ pass\ benefits|our\ sakara\ pass\ benefit\ for\ staff|our\ sakara\ pass\ benefits\ for\ staff|our\ sakara\ pass\ benefit\ for\ employees|our\ sakara\ pass\ benefit\ for\ team|your\ sakara\ pass\ benefit\ for\ staff|sakara\ pass\ benefits\ provided|sakara\ pass\ benefit\ provided\ for\ staff|weekly\ sakara\ pass\ benefit\ program|weekly\ sakara\ pass\ benefits\ program|weekly\ sakara\ pass\ benefit\ plan|daily\ sakara\ pass\ benefit\ program|sakara\ pass\ benefit\ for\ part\-timers|sakara\ pass\ benefits\ for\ part\-timers|sakara\ pass\ benefit\ for\ part\-time\ staff|sakara\ pass\ benefit\ for\ full\-time\ staff|complimentary\ sakara\ pass\ benefit|complimentary\ sakara\ pass\ benefits|sakara\ pass\ benefit\ for\ vendors|sakara\ pass\ benefits\ for\ vendors|sakara\ pass\ benefit\ onsite|sakara\ pass\ benefits\ onsite|sakara\ pass\ benefit\ on\-site|sakara\ pass\ benefit\ for\ seasonal\ staff|sakara\ pass\ benefits\ for\ seasonal\ staff|sakara\ pass\ benefit\ for\ temporary\ staff|sakara\ pass\ benefits\ for\ temporary\ staff|sakara\ pass\ benefit\ for\ contract\ staff|sakara\ pass\ benefits\ for\ contract\ staff|sakara\ pass\ benefits\ for\ on\-site\ staff|sakara\ pass\ benefits\ for\ on\-site\ employees|sakara\ pass\ benefits\ for\ hybrid\ staff|sakara\ pass\ benefits\ for\ hybrid\ employees|sakara\ pass\ benefit\ for\ hybrid\ team|sakara\ pass\ benefits\ for\ hybrid\ team|sakara\ pass\ benefits\ for\ remote\ workers|sakara\ pass\ benefit\ for\ on\-site\ team|sakara\ pass\ benefits\ for\ on\-site\ team|sakara\ pass\ benefit\ for\ on\-site\ workers|sakara\ pass\ benefits\ for\ on\-site\ workers|sakara\ pass\ benefit\ included\ for\ everyone|sakara\ pass\ benefits\ included\ for\ everyone|sakara\ pass\ benefit\ \(free\)|sakara\ pass\ benefits\ \(free\)|sakara\ pass\ benefit\ for\ seasonal\ employees|sakara\ pass\ benefit\ for\ temporary\ employees|seasonal\ sakara\ pass\ benefit|temporary\ sakara\ pass\ benefit|sakara\ pass\ benefit\ for\ seasonal\ workers|sakara\ pass\ benefits\ for\ seasonal\ workers|sakara\ pass\ benefit\ for\ contract\ workers|sakara\ pass\ benefits\ for\ contract\ workers|sakara\ pass\ benefit\ for\ hybrid\ workers|sakara\ pass\ benefits\ for\ hybrid\ workers|sakara\ pass\ benefit\ options|sakara\ pass\ benefits\ options|sakara\ pass\ benefit\ option|sakara\ pass\ benefit\ for\ volunteers|sakara\ pass\ benefits\ for\ volunteers|sakara\ pass\ benefits\?|sakara\ pass\ benefits:|sakara\ pass\ benefits\.|sakara\ pass\ benefits!|sakara\ pass\ benefits\)|sakara\ pass\ benefit\ included\ for\ all|employees\ sakara\ pass\ benefit|employees\ sakara\ pass\ benefits|a\ sakara\ pass\ benefit\ for\ employees|a\ sakara\ pass\ benefit\ for\ staff|the\ sakara\ pass\ benefit\ for\ employees|the\ sakara\ pass\ benefit\ for\ staff|sakara\ pass\ benefit\ for\ the\ whole\ team|sakara\ pass\ benefits\ for\ the\ whole\ team|sakara\ pass\ benefit\ for\ everybody|sakara\ pass\ benefits\ for\ everybody|paid\ sakara\ pass\ benefit|paid\ sakara\ pass\ benefits|sakara\ pass\ benefit\ reimbursement|sakara\ pass\ benefits\ reimbursement|sakara\ pass\ benefit\ for\ new\ staff|sakara\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ sakara\ pass\ benefit|includes\ generous\ sakara\ pass\ benefit|sakara\ pass\ benefit\ for\ new\ employees|sakara\ pass\ benefits\ for\ new\ employees|sakara\ pass\ benefit\ for\ all|sakara\ pass\ benefits\ for\ all|sakara\ pass\ benefit\ for\ the\ staff|sakara\ pass\ benefits\ for\ the\ staff|sakara\ pass\ benefit\ for\ the\ employees|sakara\ pass\ benefits\ for\ the\ employees|sakara\ pass\ benefit\ for\ people|sakara\ pass\ benefits\ for\ people|sakara\ pass\ benefit\ for\ the\ office|sakara\ pass\ benefits\ for\ the\ office|offers\ sakara\ pass\ benefit|offers\ sakara\ pass\ benefits|sakara\ pass\ benefit\ at\ no\ cost|sakara\ pass\ benefits\ at\ no\ cost|sakara\ pass\ benefit\ annually|sakara\ pass\ benefits\ annually|sakara\ pass\ benefit\ yearly|sakara\ pass\ benefits\ yearly|sakara\ pass\ benefit\ for\ staff\ members|sakara\ pass\ benefits\ for\ staff\ members|sakara\ pass\ benefit\ of\ \$75|sakara\ pass\ benefit\ of\ \$150|sakara\ pass\ benefit\ of\ \$1000|yearly\ sakara\ pass\ benefit|yearly\ sakara\ pass\ benefits|we\ offer\ a\ sakara\ pass\ benefit|we\ offer\ sakara\ pass\ benefit|sakara\ pass\ benefit\ applies|sakara\ pass\ benefits\ apply|sakara\ pass\ benefit\ eligibility|sakara\ pass\ benefits\ eligibility|sakara\ pass\ benefit\ for\ freelancers|sakara\ pass\ benefits\ for\ freelancers|sakara\ pass\ benefit\ for\ gig\ workers|sakara\ pass\ benefit\ for\ shift\ workers|sakara\ pass\ benefit\ for\ night\ staff|sakara\ pass\ benefit\ for\ weekend\ staff|sakara\ pass\ benefit\ for\ hourly\ staff|sakara\ pass\ benefit\ for\ managers|sakara\ pass\ benefit\ for\ directors|sakara\ pass\ benefit\ for\ drivers|sakara\ pass\ benefit\ for\ nurses|sakara\ pass\ benefit\ for\ trainees|sakara\ pass\ benefit\ for\ part\-time\ workers|sakara\ pass\ benefits\ for\ part\-time\ workers|sakara\ pass\ benefit\ for\ full\-time\ workers|sakara\ pass\ benefits\ for\ full\-time\ workers|sakara\ pass\ benefit\ for\ our\ contractors|sakara\ pass\ benefits\ for\ our\ contractors|sakara\ pass\ benefit\ of\ \$250|sakara\ pass\ benefit\ of\ \$300|sakara\ pass\ benefit\ worth\ \$100|sakara\ pass\ benefit\ worth\ \$500|sakara\ pass\ benefit\ up\ to\ \$100|sakara\ pass\ benefits\ up\ to\ \$100|sakara\ pass\ benefit\ \(monthly\)|sakara\ pass\ benefits\ \(monthly\)|sakara\ pass\ benefit\ \(remote\)|sakara\ pass\ benefit\ \(for\ employees\)|sakara\ pass\ benefit\ subsidy|sakara\ pass\ benefit\ discount|sakara\ pass\ benefit\ voucher|subsidized\ sakara\ pass\ benefit|subsidized\ sakara\ pass\ benefits|company\ sakara\ pass\ benefit|company\ sakara\ pass\ benefits|sakara\ pass\ benefit\ –\ program|sakara\ pass\ benefit\ –\ included|sakara\ pass\ benefit!!|sakara\ pass\ benefits!!|sakara\ pass\ benefit!\?|sakara\ pass\ benefit\ for\ students|sakara\ pass\ benefits\ for\ students|sakara\ pass\ benefit\ for\ learners|sakara\ pass\ benefits\ for\ learners|sakara\ pass\ benefit\ for\ pupils|sakara\ pass\ benefit\ for\ teachers|sakara\ pass\ benefit\ for\ parents|sakara\ pass\ benefit\ for\ graduates|sakara\ pass\ benefit\ for\ alumni|sakara\ pass\ benefit\ for\ a\ student|student\ sakara\ pass\ benefit|student\ sakara\ pass\ benefits|sakara\ pass\ benefit\ credit|sakara\ pass\ benefits\ credit|sakara\ pass\ benefit\ credits|sakara\ pass\ benefit\ worth\ \$250|sakara\ pass\ benefits\ worth\ \$250|sakara\ pass\ benefit\ worth\ \$50|sakara\ pass\ benefit\ worth\ \$200|sakara\ pass\ benefit\ worth\ \$75|sakara\ pass\ benefit\ worth\ \$150|sakara\ pass\ benefit\ of\ \$500|sakara\ pass\ benefits\ of\ \$500|sakara\ pass\ benefit\ up\ to\ \$250|sakara\ pass\ benefits\ up\ to\ \$250|sakara\ pass\ benefit\ allowance|sakara\ pass\ benefits\ allowance|sakara\ pass\ benefit\ cashback|sakara\ pass\ benefit\ rebate|sakara\ pass\ benefit\ refund|sakara\ pass\ benefit\-programs|sakara\ pass\ benefits\-programs|sakara\ pass\ benefit\-plans|sakara\ pass\ benefit\-packages|sakara\ pass\ benefit–program|sakara\ pass\ benefit–programs|sakara\ pass\ benefit–plan|sakara\ pass\ benefit–plans|sakara\ pass\ benefit–package|sakara\ pass\ benefit–packages|sakara\ pass\ benefits–program|sakara\ pass\ benefits–programs|sakara\ pass\ benefit—program|sakara\ pass\ benefit—programs|sakara\ pass\ benefit—plan|sakara\ pass\ benefit—package|sakara\ pass\ benefit\ \(staff\)|sakara\ pass\ benefits\ \(staff\)|sakara\ pass\ benefit\ \(employees\)|sakara\ pass\ benefit\ \(team\)|sakara\ pass\ benefit\ \(all\ staff\)|sakara\ pass\ benefit\ \(everyone\)|sakara\ pass\ benefit\ \(for\ staff\)|no\ sakara\ pass\ benefit|no\ sakara\ pass\ benefits|sakara\ pass\ benefit\ policy|sakara\ pass\ benefits\ policy|sakara\ pass\ benefit\ policies|sakara\ pass\ benefits–plan|sakara\ pass\ benefits–plans|sakara\ pass\ benefits–package|sakara\ pass\ benefits–packages|sakara\ pass\ benefits—program|sakara\ pass\ benefits—programs|sakara\ pass\ benefits—plan|sakara\ pass\ benefits—plans|sakara\ pass\ benefits—package|sakara\ pass\ benefits—packages|sakara\ pass\ benefit—plans|sakara\ pass\ benefit—packages|sakara\ pass\ benefit\-perk|sakara\ pass\ benefit\-perks|sakara\ pass\ benefits\-perk|sakara\ pass\ benefit\-scheme|sakara\ pass\ benefit\-schemes|sakara\ pass\ benefit\-option|sakara\ pass\ benefit\-options|sakara\ pass\ benefit\-policy|sakara\ pass\ benefit\-policies|sakara\ pass\ benefit\-entitlement|sakara\ pass\ benefit\-reimbursement|sakara\ pass\ benefit\-stipend|sakara\ pass\ benefit\-allowance|a\ sakara\ pass\ benefit\ plan|a\ sakara\ pass\ benefit\ plans|a\ sakara\ pass\ benefit\ package|a\ sakara\ pass\ benefit\ packages|a\ sakara\ pass\ benefits\ plan|a\ sakara\ pass\ benefits\ package|a\ sakara\ pass\ benefit\ perk|a\ sakara\ pass\ benefit\ scheme|a\ sakara\ pass\ benefit\ policy|the\ sakara\ pass\ benefit\ plan|the\ sakara\ pass\ benefit\ package|the\ sakara\ pass\ benefits\ plan|the\ sakara\ pass\ benefits\ package|the\ sakara\ pass\ benefit\ perk|the\ sakara\ pass\ benefit\ scheme|sakara\ pass\ benefit\ today|sakara\ pass\ benefits\ today|sakara\ pass\ benefit\ now|sakara\ pass\ benefits\ now|sakara\ pass\ benefit\ plan\ today|sakara\ pass\ benefit\ program\ today|sakara\ pass\ benefit\ of\ \$400|sakara\ pass\ benefits\ of\ \$400|sakara\ pass\ benefit\ worth\ \$400|sakara\ pass\ benefits\ worth\ \$400|sakara\ pass\ benefit\ up\ to\ \$400|sakara\ pass\ benefits\ up\ to\ \$400|sakara\ pass\ benefit\ of\ \$600|sakara\ pass\ benefits\ of\ \$600|sakara\ pass\ benefit\ worth\ \$600|sakara\ pass\ benefits\ worth\ \$600|sakara\ pass\ benefit\ up\ to\ \$600|sakara\ pass\ benefits\ up\ to\ \$600|sakara\ pass\ benefit\ of\ \$800|sakara\ pass\ benefits\ of\ \$800|sakara\ pass\ benefit\ worth\ \$800|sakara\ pass\ benefits\ worth\ \$800|sakara\ pass\ benefit\ up\ to\ \$800|sakara\ pass\ benefits\ up\ to\ \$800|sakara\ pass\ benefit\ for\ dads|sakara\ pass\ benefits\ for\ dads|sakara\ pass\ benefit\ for\ fathers|sakara\ pass\ benefits\ for\ fathers|sakara\ pass\ benefits\ for\ parents|sakara\ pass\ benefit\ for\ crew|sakara\ pass\ benefits\ for\ crew|sakara\ pass\ benefit\ for\ aides|sakara\ pass\ benefits\ for\ aides|sakara\ pass\ benefit\ for\ temps|sakara\ pass\ benefits\ for\ temps|sakara\ pass\ benefit\ for\ helpers|sakara\ pass\ benefits\ for\ helpers|sakara\ pass\ benefit\ for\ apprentices|sakara\ pass\ benefits\ for\ apprentices|sakara\ pass\ benefit\ for\ applicants|sakara\ pass\ benefits\ for\ applicants|sakara\ pass\ benefit\ for\ candidates|sakara\ pass\ benefits\ for\ candidates|sakara\ pass\ benefit\ for\ executives|sakara\ pass\ benefits\ for\ executives|sakara\ pass\ benefit\ bonus|sakara\ pass\ benefits\ bonus|sakara\ pass\ benefit\ grant|sakara\ pass\ benefits\ grant|sakara\ pass\ benefit\ points|sakara\ pass\ benefits\ points|sakara\ pass\ benefit\ reward|sakara\ pass\ benefits\ reward|sakara\ pass\ benefit\ coverage|sakara\ pass\ benefits\ coverage|sakara\ pass\ benefit\ fund|sakara\ pass\ benefits\ fund|sakara\ pass\ benefit\ support|sakara\ pass\ benefits\ support|additional\ sakara\ pass\ benefit|additional\ sakara\ pass\ benefits|extra\ sakara\ pass\ benefit|extra\ sakara\ pass\ benefits|sakara\ pass\ benefit\ \$400|sakara\ pass\ benefits\ \$400|sakara\ pass\ benefit\ \$600|sakara\ pass\ benefits\ \$600|sakara\ pass\ benefit\ \$800|sakara\ pass\ benefits\ \$800|sakara\ pass\ benefit\ \$900|sakara\ pass\ benefits\ \$900|sakara\ pass\ benefit\ of\ \$900|sakara\ pass\ benefits\ of\ \$900|sakara\ pass\ benefit\ worth\ \$900|sakara\ pass\ benefits\ worth\ \$900|sakara\ pass\ benefit\ up\ to\ \$900|sakara\ pass\ benefits\ up\ to\ \$900|sakara\ pass\ benefit\ for\ moms|sakara\ pass\ benefits\ for\ moms|sakara\ pass\ benefit\ for\ mothers|sakara\ pass\ benefits\ for\ mothers|sakara\ pass\ benefit\ for\ kids|sakara\ pass\ benefits\ for\ kids|sakara\ pass\ benefit\ for\ children|sakara\ pass\ benefits\ for\ children|sakara\ pass\ benefit\ for\ seniors|sakara\ pass\ benefits\ for\ seniors|sakara\ pass\ benefit\ for\ retirees|sakara\ pass\ benefits\ for\ retirees|sakara\ pass\ benefit\ for\ veterans|sakara\ pass\ benefits\ for\ veterans|sakara\ pass\ benefit\ for\ spouses|sakara\ pass\ benefits\ for\ spouses|sakara\ pass\ benefit\ for\ partners|sakara\ pass\ benefits\ for\ partners|sakara\ pass\ benefit\ for\ families|sakara\ pass\ benefits\ for\ families|sakara\ pass\ benefit\ for\ dependents|sakara\ pass\ benefits\ for\ dependents|sakara\ pass\ benefit\ card|sakara\ pass\ benefits\ card|sakara\ pass\ benefit\ pass|sakara\ pass\ benefits\ pass|sakara\ pass\ benefit\ access|sakara\ pass\ benefits\ access|sakara\ pass\ benefit\ entry|sakara\ pass\ benefits\ entry|sakara\ pass\ benefit\ \$1000|sakara\ pass\ benefits\ \$1000|sakara\ pass\ benefit\ worth\ \$1000|sakara\ pass\ benefits\ worth\ \$1000|sakara\ pass\ benefit\ up\ to\ \$1000|sakara\ pass\ benefits\ up\ to\ \$1000|sakara\ pass\ benefit\ \$125|sakara\ pass\ benefits\ \$125|sakara\ pass\ benefit\ \$175|sakara\ pass\ benefits\ \$175|sakara\ pass\ benefit\ for\ grandparents|sakara\ pass\ benefits\ for\ grandparents|sakara\ pass\ benefit\ for\ toddlers|sakara\ pass\ benefits\ for\ toddlers|sakara\ pass\ benefit\ for\ infants|sakara\ pass\ benefits\ for\ infants|sakara\ pass\ benefit\ for\ babies|sakara\ pass\ benefits\ for\ babies|sakara\ pass\ benefit\ for\ teens|sakara\ pass\ benefits\ for\ teens|sakara\ pass\ benefit\ for\ teenagers|sakara\ pass\ benefits\ for\ teenagers|sakara\ pass\ benefit\ for\ adults|sakara\ pass\ benefits\ for\ adults|sakara\ pass\ benefit\ for\ women|sakara\ pass\ benefits\ for\ women|sakara\ pass\ benefit\ for\ men|sakara\ pass\ benefits\ for\ men|sakara\ pass\ benefit\ for\ girls|sakara\ pass\ benefits\ for\ girls|sakara\ pass\ benefit\ for\ boys|sakara\ pass\ benefits\ for\ boys|sakara\ pass\ benefit\ ticket|sakara\ pass\ benefits\ ticket|sakara\ pass\ benefits\ voucher|sakara\ pass\ benefit\ membership|sakara\ pass\ benefits\ membership|sakara\ pass\ benefit\ subscription|sakara\ pass\ benefits\ subscription|sakara\ pass\ benefit\ \$1500|sakara\ pass\ benefits\ \$1500|sakara\ pass\ benefit\ worth\ \$1500|sakara\ pass\ benefits\ worth\ \$1500|sakara\ pass\ benefit\ up\ to\ \$1500|sakara\ pass\ benefits\ up\ to\ \$1500|sakara\ pass\ benefit\ \$225|sakara\ pass\ benefits\ \$225|sakara\ pass\ benefit\ \$275|sakara\ pass\ benefits\ \$275|sakara\ pass\ benefit\ is\ included|sakara\ pass\ benefits\ are\ included|sakara\ pass\ benefit\ is\ provided|sakara\ pass\ benefits\ are\ provided|sakara\ pass\ benefit\ \-\ included|sakara\ pass\ benefits\ \-\ included|sakara\ pass\ benefit\ \-\ provided|sakara\ pass\ benefits\ \-\ provided|a\ monthly\ sakara\ pass\ benefit|a\ monthly\ sakara\ pass\ benefits|the\ monthly\ sakara\ pass\ benefit|sakara\ pass\ benefit\ per\ month|sakara\ pass\ benefits\ per\ month|sakara\ pass\ benefit\ per\ year|sakara\ pass\ benefits\ per\ year|sakara\ pass\ benefit\ \(worth\ \$100\)|sakara\ pass\ benefits\ \(worth\ \$100\)|sakara\ pass\ benefit\ \&\ more|sakara\ pass\ benefits\ \&\ more|sakara\ pass\ benefit\ from\ day\ one|sakara\ pass\ benefits\ from\ day\ one|sakara\ pass\ benefit\ for\ every\ employee|sakara\ pass\ benefits\ for\ every\ employee|sakara\ pass\ benefit\ for\ each\ employee|sakara\ pass\ benefits\ for\ each\ employee|sakara\ pass\ benefit\ for\ every\ worker|sakara\ pass\ benefits\ for\ every\ worker|sakara\ pass\ benefit\ for\ each\ worker|sakara\ pass\ benefits\ for\ each\ worker|sakara\ pass\ benefit\ for\ employee|sakara\ pass\ benefits\ for\ employee|sakara\ pass\ benefit\ for\ worker|sakara\ pass\ benefits\ for\ worker|sakara\ pass\ benefit\ for\ all\ the\ staff|sakara\ pass\ benefits\ for\ all\ the\ staff|sakara\ pass\ benefit\ for\ all\ the\ employees|sakara\ pass\ benefits\ for\ all\ the\ employees|sakara\ pass\ benefit\ perks|sakara\ pass\ benefits\ perks|sakara\ pass\ benefit\ weekly|sakara\ pass\ benefits\ weekly|sakara\ pass\ benefit\ \$700|sakara\ pass\ benefits\ \$700|sakara\ pass\ benefit\ \$500|sakara\ pass\ benefits\ \$500|sakara\ pass\ benefit\ worth\ \$950|sakara\ pass\ benefits\ worth\ \$950|sakara\ pass\ benefit\ worth\ \$700|sakara\ pass\ benefits\ worth\ \$700|sakara\ pass\ benefit\ up\ to\ \$700|sakara\ pass\ benefits\ up\ to\ \$700|sakara\ pass\ benefit\ for\ sons|sakara\ pass\ benefits\ for\ sons|sakara\ pass\ benefit\ for\ daughters|sakara\ pass\ benefits\ for\ daughters|sakara\ pass\ benefit\ for\ siblings|sakara\ pass\ benefits\ for\ siblings|sakara\ pass\ benefit\ for\ brothers|sakara\ pass\ benefits\ for\ brothers|sakara\ pass\ benefit\ for\ sisters|sakara\ pass\ benefits\ for\ sisters|sakara\ pass\ benefit\ for\ husbands|sakara\ pass\ benefits\ for\ husbands|sakara\ pass\ benefit\ for\ wives|sakara\ pass\ benefits\ for\ wives|sakara\ pass\ benefit\ for\ grandchildren|sakara\ pass\ benefits\ for\ grandchildren|sakara\ pass\ benefit\ for\ nieces|sakara\ pass\ benefits\ for\ nieces|sakara\ pass\ benefit\ for\ nephews|sakara\ pass\ benefits\ for\ nephews|sakara\ pass\ benefit\ for\ uncles|sakara\ pass\ benefits\ for\ uncles|sakara\ pass\ benefit\ for\ aunts|sakara\ pass\ benefits\ for\ aunts|sakara\ pass\ benefit\ for\ cousins|sakara\ pass\ benefits\ for\ cousins|sakara\ pass\ benefit\ wallet|sakara\ pass\ benefits\ wallet|sakara\ pass\ benefit\ gift|sakara\ pass\ benefits\ gift|sakara\ pass\ benefit\ coupon|sakara\ pass\ benefits\ coupon|sakara\ pass\ benefit\ deal|sakara\ pass\ benefits\ deal|sakara\ pass\ benefit\ credit\ card|sakara\ pass\ benefits\ credit\ card|sakara\ pass\ benefit\ gift\ card|sakara\ pass\ benefits\ gift\ card|sakara\ pass\ benefit\ \$2000|sakara\ pass\ benefits\ \$2000|sakara\ pass\ benefit\ worth\ \$2000|sakara\ pass\ benefits\ worth\ \$2000|sakara\ pass\ benefit\ up\ to\ \$2000|sakara\ pass\ benefits\ up\ to\ \$2000|sakara\ pass\ benefit\ \$325|sakara\ pass\ benefits\ \$325|sakara\ pass\ benefit\ \$375|sakara\ pass\ benefits\ \$375|sakara\ pass\ benefit…|sakara\ pass\ benefits…|sakara\ pass\ benefit\ …|sakara\ pass\ benefits\ …|sakara\ pass\ benefit\-|sakara\ pass\ benefits\-|sakara\ pass\ benefit\ \-|sakara\ pass\ benefits\ \-|sakara\ pass\ benefit–|sakara\ pass\ benefits–|sakara\ pass\ benefit—|sakara\ pass\ benefits—|sakara\ pass\ benefit\ wallet\ for\ employees|sakara\ pass\ benefits\ wallet\ for\ employees|sakara\ pass\ benefit\ wallet\ for\ staff|sakara\ pass\ benefits\ wallet\ for\ staff|sakara\ pass\ benefit\ for\ in\-laws|sakara\ pass\ benefits\ for\ in\-laws|sakara\ pass\ benefit\ for\ stepchildren|sakara\ pass\ benefits\ for\ stepchildren|sakara\ pass\ benefit\ for\ stepkids|sakara\ pass\ benefits\ for\ stepkids|sakara\ pass\ benefit\ for\ foster\ children|sakara\ pass\ benefits\ for\ foster\ children|sakara\ pass\ benefit\ for\ adopted\ children|sakara\ pass\ benefits\ for\ adopted\ children|sakara\ pass\ benefit\ for\ godchildren|sakara\ pass\ benefits\ for\ godchildren|sakara\ pass\ benefit\ for\ grandsons|sakara\ pass\ benefits\ for\ grandsons|sakara\ pass\ benefit\ for\ granddaughters|sakara\ pass\ benefits\ for\ granddaughters|sakara\ pass\ benefit\ for\ great\-grandchildren|sakara\ pass\ benefits\ for\ great\-grandchildren|sakara\ pass\ benefit\ for\ parents\-in\-law|sakara\ pass\ benefits\ for\ parents\-in\-law|sakara\ pass\ benefit\ for\ mothers\-in\-law|sakara\ pass\ benefits\ for\ mothers\-in\-law|sakara\ pass\ benefit\ for\ fathers\-in\-law|sakara\ pass\ benefits\ for\ fathers\-in\-law|sakara\ pass\ benefit\ for\ sisters\-in\-law|sakara\ pass\ benefits\ for\ sisters\-in\-law|sakara\ pass\ benefit\ for\ brothers\-in\-law|sakara\ pass\ benefits\ for\ brothers\-in\-law|sakara\ pass\ benefit\ check|sakara\ pass\ benefits\ check|sakara\ pass\ benefit\ payout|sakara\ pass\ benefits\ payout|sakara\ pass\ benefit\ app|sakara\ pass\ benefits\ app|sakara\ pass\ benefit\ portal|sakara\ pass\ benefits\ portal|sakara\ pass\ benefit\ account|sakara\ pass\ benefits\ account|sakara\ pass\ benefit\ balance|sakara\ pass\ benefits\ balance|sakara\ pass\ benefit\ \$2500|sakara\ pass\ benefits\ \$2500|sakara\ pass\ benefit\ worth\ \$2500|sakara\ pass\ benefits\ worth\ \$2500|sakara\ pass\ benefit\ up\ to\ \$2500|sakara\ pass\ benefits\ up\ to\ \$2500|sakara\ pass\ benefit\ \$100|sakara\ pass\ benefits\ \$100|sakara\ pass\ benefit\ \$425|sakara\ pass\ benefits\ \$425|sakara\ pass\ benefit\ \$475|sakara\ pass\ benefits\ \$475|sakara\ pass\ benefit\ each\ month|sakara\ pass\ benefits\ each\ month|sakara\ pass\ benefit\ every\ month|sakara\ pass\ benefits\ every\ month|sakara\ pass\ benefit\ each\ year|sakara\ pass\ benefits\ each\ year|sakara\ pass\ benefit\ every\ year|sakara\ pass\ benefits\ every\ year|sakara\ pass\ benefit\ each\ week|sakara\ pass\ benefits\ each\ week|sakara\ pass\ benefit\ every\ week|sakara\ pass\ benefits\ every\ week|sakara\ pass\ benefit\ each\ day|sakara\ pass\ benefits\ each\ day|sakara\ pass\ benefit\ every\ day|sakara\ pass\ benefits\ every\ day|sakara\ pass\ benefit\ per\ week|sakara\ pass\ benefits\ per\ week|sakara\ pass\ benefit\ per\ day|sakara\ pass\ benefits\ per\ day|sakara\ pass\ benefit;|sakara\ pass\ benefits;|sakara\ pass\ benefit,|sakara\ pass\ benefits,|sakara\ pass\ benefit\ check\ for\ employees|sakara\ pass\ benefits\ check\ for\ employees|sakara\ pass\ benefit\ account\ for\ staff|sakara\ pass\ benefits\ account\ for\ staff|free\ sakara\ pass\ benefits\ for\ all\ staff|free\ sakara\ pass\ benefit\ for\ all\ employees|free\ sakara\ pass\ benefits\ for\ all\ employees|free\ sakara\ pass\ benefits\ for\ team|free\ sakara\ pass\ benefit\ for\ volunteers|free\ sakara\ pass\ benefits\ for\ volunteers|free\ sakara\ pass\ benefit\ for\ workers|free\ sakara\ pass\ benefits\ for\ workers|free\ sakara\ pass\ benefit\ for\ everyone|free\ sakara\ pass\ benefits\ for\ everyone|free\ sakara\ pass\ benefit\ for\ team\ members|free\ sakara\ pass\ benefits\ for\ team\ members|free\ sakara\ pass\ benefit\ for\ colleagues|free\ sakara\ pass\ benefits\ for\ colleagues|includes\ sakara\ pass\ benefit\ for\ staff|includes\ sakara\ pass\ benefits\ for\ staff|includes\ sakara\ pass\ benefit\ for\ employees|includes\ sakara\ pass\ benefits\ for\ employees|includes\ sakara\ pass\ benefit\ for\ all\ staff|includes\ sakara\ pass\ benefits\ for\ all\ staff|includes\ sakara\ pass\ benefit\ for\ all\ employees|includes\ sakara\ pass\ benefits\ for\ all\ employees|includes\ sakara\ pass\ benefit\ for\ team|includes\ sakara\ pass\ benefits\ for\ team|includes\ sakara\ pass\ benefit\ for\ volunteers|includes\ sakara\ pass\ benefits\ for\ volunteers|includes\ sakara\ pass\ benefit\ for\ workers|includes\ sakara\ pass\ benefits\ for\ workers|includes\ sakara\ pass\ benefit\ for\ everyone|includes\ sakara\ pass\ benefits\ for\ everyone|includes\ sakara\ pass\ benefit\ for\ team\ members|includes\ sakara\ pass\ benefits\ for\ team\ members|includes\ sakara\ pass\ benefit\ for\ colleagues|includes\ sakara\ pass\ benefits\ for\ colleagues|with\ sakara\ pass\ benefit\ for\ staff|with\ sakara\ pass\ benefits\ for\ staff|with\ sakara\ pass\ benefit\ for\ employees|with\ sakara\ pass\ benefits\ for\ employees|with\ sakara\ pass\ benefit\ for\ all\ staff|with\ sakara\ pass\ benefits\ for\ all\ staff|with\ sakara\ pass\ benefit\ for\ all\ employees|with\ sakara\ pass\ benefits\ for\ all\ employees|with\ sakara\ pass\ benefit\ for\ team|with\ sakara\ pass\ benefits\ for\ team|with\ sakara\ pass\ benefit\ for\ volunteers|with\ sakara\ pass\ benefits\ for\ volunteers|with\ sakara\ pass\ benefit\ for\ workers|with\ sakara\ pass\ benefits\ for\ workers|with\ sakara\ pass\ benefit\ for\ everyone|with\ sakara\ pass\ benefits\ for\ everyone|with\ sakara\ pass\ benefit\ for\ team\ members|with\ sakara\ pass\ benefits\ for\ team\ members|with\ sakara\ pass\ benefit\ for\ colleagues|with\ sakara\ pass\ benefits\ for\ colleagues|our\ sakara\ pass\ benefits\ for\ employees|our\ sakara\ pass\ benefit\ for\ all\ staff|our\ sakara\ pass\ benefits\ for\ all\ staff|our\ sakara\ pass\ benefit\ for\ all\ employees|our\ sakara\ pass\ benefits\ for\ all\ employees|our\ sakara\ pass\ benefits\ for\ team|our\ sakara\ pass\ benefit\ for\ volunteers|our\ sakara\ pass\ benefits\ for\ volunteers|our\ sakara\ pass\ benefit\ for\ workers|our\ sakara\ pass\ benefits\ for\ workers|our\ sakara\ pass\ benefit\ for\ everyone|our\ sakara\ pass\ benefits\ for\ everyone|our\ sakara\ pass\ benefit\ for\ team\ members|our\ sakara\ pass\ benefits\ for\ team\ members|our\ sakara\ pass\ benefit\ for\ colleagues|our\ sakara\ pass\ benefits\ for\ colleagues|your\ sakara\ pass\ benefits\ for\ staff|your\ sakara\ pass\ benefit\ for\ employees|your\ sakara\ pass\ benefits\ for\ employees|your\ sakara\ pass\ benefit\ for\ all\ staff|your\ sakara\ pass\ benefits\ for\ all\ staff|your\ sakara\ pass\ benefit\ for\ all\ employees|your\ sakara\ pass\ benefits\ for\ all\ employees|your\ sakara\ pass\ benefit\ for\ team|your\ sakara\ pass\ benefits\ for\ team|your\ sakara\ pass\ benefit\ for\ volunteers|your\ sakara\ pass\ benefits\ for\ volunteers|your\ sakara\ pass\ benefit\ for\ workers|your\ sakara\ pass\ benefits\ for\ workers|your\ sakara\ pass\ benefit\ for\ everyone|your\ sakara\ pass\ benefits\ for\ everyone|your\ sakara\ pass\ benefit\ for\ team\ members|your\ sakara\ pass\ benefits\ for\ team\ members|your\ sakara\ pass\ benefit\ for\ colleagues|your\ sakara\ pass\ benefits\ for\ colleagues|sakara\ pass\ benefit\ for\ widows|sakara\ pass\ benefits\ for\ widows|sakara\ pass\ benefit\ for\ widowers|sakara\ pass\ benefits\ for\ widowers|sakara\ pass\ benefit\ for\ orphans|sakara\ pass\ benefits\ for\ orphans|sakara\ pass\ benefit\ for\ foster\ parents|sakara\ pass\ benefits\ for\ foster\ parents|sakara\ pass\ benefit\ for\ single\ parents|sakara\ pass\ benefits\ for\ single\ parents|sakara\ pass\ benefit\ for\ new\ parents|sakara\ pass\ benefits\ for\ new\ parents|sakara\ pass\ benefit\ for\ expecting\ mothers|sakara\ pass\ benefits\ for\ expecting\ mothers|sakara\ pass\ benefit\ for\ pregnant\ women|sakara\ pass\ benefits\ for\ pregnant\ women|sakara\ pass\ benefit\ helpline|sakara\ pass\ benefits\ helpline|sakara\ pass\ benefit\ hotline|sakara\ pass\ benefits\ hotline|sakara\ pass\ benefit\ center|sakara\ pass\ benefits\ center|sakara\ pass\ benefit\ centre|sakara\ pass\ benefits\ centre|sakara\ pass\ benefit\ office|sakara\ pass\ benefits\ office|sakara\ pass\ benefit\ desk|sakara\ pass\ benefits\ desk|sakara\ pass\ benefit\ line|sakara\ pass\ benefits\ line|sakara\ pass\ benefit\ \$3000|sakara\ pass\ benefits\ \$3000|sakara\ pass\ benefit\ worth\ \$3000|sakara\ pass\ benefits\ worth\ \$3000|sakara\ pass\ benefit\ up\ to\ \$3000|sakara\ pass\ benefits\ up\ to\ \$3000|sakara\ pass\ benefit\ \$525|sakara\ pass\ benefits\ \$525|sakara\ pass\ benefit\ \$575|sakara\ pass\ benefits\ \$575|sakara\ pass\ benefit\ twice\ a\ month|sakara\ pass\ benefits\ twice\ a\ month|sakara\ pass\ benefit\ twice\ a\ year|sakara\ pass\ benefits\ twice\ a\ year|sakara\ pass\ benefit\ once\ a\ month|sakara\ pass\ benefits\ once\ a\ month|sakara\ pass\ benefit\ once\ a\ year|sakara\ pass\ benefits\ once\ a\ year|sakara\ pass\ benefit\.\.|sakara\ pass\ benefits\.\.|free\ sakara\-pass\ benefit|free\ sakara\-pass\ benefits|includes\ sakara\-pass\ benefit|includes\ sakara\-pass\ benefits|with\ sakara\-pass\ benefit|with\ sakara\-pass\ benefits|our\ sakara\-pass\ benefit|our\ sakara\-pass\ benefits|your\ sakara\-pass\ benefit|your\ sakara\-pass\ benefits|a\ sakara\-pass\ benefits|the\ sakara\-pass\ benefit|monthly\ sakara\-pass\ benefit|monthly\ sakara\-pass\ benefits|annual\ sakara\-pass\ benefit|annual\ sakara\-pass\ benefits|generous\ sakara\-pass\ benefit|generous\ sakara\-pass\ benefits|paid\ sakara\-pass\ benefit|paid\ sakara\-pass\ benefits|sakara\-pass\ benefits\ for\ employees|sakara\-pass\ benefits\ for\ all\ staff|sakara\-pass\ benefits\ for\ all\ employees|sakara\-pass\ benefits\ for\ team|sakara\-pass\ benefit\ for\ volunteers|sakara\-pass\ benefits\ for\ volunteers|sakara\-pass\ benefit\ for\ workers|sakara\-pass\ benefits\ for\ workers|sakara\-pass\ benefit\ for\ everyone|sakara\-pass\ benefits\ for\ everyone|sakara\-pass\ benefit\ for\ team\ members|sakara\-pass\ benefits\ for\ team\ members|sakara\-pass\ benefit\ for\ colleagues|sakara\-pass\ benefits\ for\ colleagues|sakara\-pass\ benefit\ for\ contractors|sakara\-pass\ benefits\ for\ contractors|sakara\-pass\ benefit\ for\ interns|sakara\-pass\ benefits\ for\ interns|sakara\-pass\ benefit\ package|sakara\-pass\ benefits\ package|sakara\-pass\ benefit\ scheme|sakara\-pass\ benefits\ scheme|sakara\-pass\ benefit\ policy|sakara\-pass\ benefits\ policy|sakara\-pass\ benefit\ perk|sakara\-pass\ benefits\ perk|sakara\-pass\ benefit\ options|sakara\-pass\ benefits\ options|sakara\ pass\ benefit\ \$3500|sakara\ pass\ benefits\ \$3500|sakara\ pass\ benefit\ worth\ \$3500|sakara\ pass\ benefits\ worth\ \$3500|sakara\ pass\ benefit\ up\ to\ \$3500|sakara\ pass\ benefits\ up\ to\ \$3500|sakara\ pass\ benefit\ \$625|sakara\ pass\ benefits\ \$625|sakara\ pass\ benefit\ \$675|sakara\ pass\ benefits\ \$675|sakara\ pass\ benefit\ for\ stepparents|sakara\ pass\ benefits\ for\ stepparents|sakara\ pass\ benefit\ for\ stepmothers|sakara\ pass\ benefits\ for\ stepmothers|sakara\ pass\ benefit\ for\ stepfathers|sakara\ pass\ benefits\ for\ stepfathers|sakara\ pass\ benefit\ for\ godparents|sakara\ pass\ benefits\ for\ godparents|sakara\ pass\ benefit\ for\ godmothers|sakara\ pass\ benefits\ for\ godmothers|sakara\ pass\ benefit\ for\ godfathers|sakara\ pass\ benefits\ for\ godfathers|sakara\ pass\ benefit\ for\ boyfriends|sakara\ pass\ benefits\ for\ boyfriends|sakara\ pass\ benefit\ for\ girlfriends|sakara\ pass\ benefits\ for\ girlfriends|sakara\ pass\ benefit\ marketplace|sakara\ pass\ benefits\ marketplace|sakara\ pass\ benefit\ store|sakara\ pass\ benefits\ store|sakara\ pass\ benefit\ shop|sakara\ pass\ benefits\ shop|sakara\ pass\ benefit\ catalog|sakara\ pass\ benefits\ catalog|sakara\ pass\ benefit\ catalogue|sakara\ pass\ benefits\ catalogue|sakara\ pass\ benefit\ directory|sakara\ pass\ benefits\ directory|sakara\ pass\ benefit\ guide|sakara\ pass\ benefits\ guide|sakara\ pass\ benefit\ handbook|sakara\ pass\ benefits\ handbook|sakara\ pass\ benefit\ every\ other\ month|sakara\ pass\ benefits\ every\ other\ month|sakara\ pass\ benefit\ every\ other\ year|sakara\ pass\ benefits\ every\ other\ year|sakara\ pass\ benefit\ every\ other\ week|sakara\ pass\ benefits\ every\ other\ week|sakara\ pass\ benefit\ twice\ weekly|sakara\ pass\ benefits\ twice\ weekly|sakara\ pass\ benefit\ twice\ monthly|sakara\ pass\ benefits\ twice\ monthly|sakara\ pass\ benefit\ twice\ yearly|sakara\ pass\ benefits\ twice\ yearly|sakara\ pass\ benefit\ once\ weekly|sakara\ pass\ benefits\ once\ weekly|sakara\ pass\ benefits\.\.\.|"sakara\ pass\ benefit"|"sakara\ pass\ benefits"|'sakara\ pass\ benefit'|'sakara\ pass\ benefits'|“sakara\ pass\ benefit”|“sakara\ pass\ benefits”|‘sakara\ pass\ benefit’|‘sakara\ pass\ benefits’|\[sakara\ pass\ benefit\]|\[sakara\ pass\ benefits\]|\{sakara\ pass\ benefit\}|\{sakara\ pass\ benefits\}|«sakara\ pass\ benefit»|«sakara\ pass\ benefits»|\(sakara\ pass\ benefit|\(sakara\ pass\ benefits|\[sakara\ pass\ benefit|\[sakara\ pass\ benefits|sakara​\ pass\ benefit|sakara​\ pass\ benefits|sakara\ pass\ bene​fit|sakara\ pass\ bene​fits|sakara‌\ pass\ benefit|sakara‌\ pass\ benefits|sakara\ pass\ bene‌fit|sakara\ pass\ bene‌fits|sakara‍\ pass\ benefit|sakara‍\ pass\ benefits|sakara\ pass\ bene‍fit|sakara\ pass\ bene‍fits|sakara­\ pass\ benefit|sakara­\ pass\ benefits|sakara\ pass\ bene­fit|sakara\ pass\ bene­fits|sakara⁠\ pass\ benefit|sakara⁠\ pass\ benefits|sakara\ pass\ bene⁠fit|sakara\ pass\ bene⁠fits|sakara﻿\ pass\ benefit|sakara﻿\ pass\ benefits|sakara\ pass\ bene﻿fit|sakara\ pass\ bene﻿fits|sakara\ pass\ benefit\ \&\ perks|sakara\ pass\ benefits\ \&\ perks|sakara\ pass\ benefit\ \+\ perks|sakara\ pass\ benefits\ \+\ perks|sakara\ pass\ benefit\ \&\ benefits|sakara\ pass\ benefits\ \&\ benefits|sakara\ pass\ benefit\ \+\ benefits|sakara\ pass\ benefits\ \+\ benefits|sakara\ pass\ benefit\ \&\ extras|sakara\ pass\ benefits\ \&\ extras|sakara\ pass\ benefit\ \+\ extras|sakara\ pass\ benefits\ \+\ extras|plus\ sakara\ pass\ benefit|plus\ sakara\ pass\ benefits|plus\ sakara\ pass\ benefit\ program|plus\ sakara\ pass\ benefits\ program|also\ sakara\ pass\ benefit|also\ sakara\ pass\ benefits|also\ sakara\ pass\ benefit\ program|also\ sakara\ pass\ benefits\ program|our\ sakara\ pass\ benefit\ scheme|our\ sakara\ pass\ benefits\ scheme|our\ sakara\ pass\ benefit\ perk|our\ sakara\ pass\ benefits\ perk|your\ sakara\ pass\ benefits\ program|your\ sakara\ pass\ benefits\ plan|your\ sakara\ pass\ benefit\ package|your\ sakara\ pass\ benefits\ package|your\ sakara\ pass\ benefit\ scheme|your\ sakara\ pass\ benefits\ scheme|your\ sakara\ pass\ benefit\ perk|your\ sakara\ pass\ benefits\ perk|the\ sakara\ pass\ benefits\ program|the\ sakara\ pass\ benefits\ scheme|the\ sakara\ pass\ benefits\ perk|a\ sakara\ pass\ benefits\ scheme|a\ sakara\ pass\ benefits\ perk|free\ sakara\ pass\ benefit\ package|free\ sakara\ pass\ benefits\ package|free\ sakara\ pass\ benefit\ scheme|free\ sakara\ pass\ benefits\ scheme|free\ sakara\ pass\ benefit\ perk|free\ sakara\ pass\ benefits\ perk|staff\ sakara\ pass\ benefits\ program|staff\ sakara\ pass\ benefit\ plan|staff\ sakara\ pass\ benefits\ plan|staff\ sakara\ pass\ benefit\ package|staff\ sakara\ pass\ benefits\ package|staff\ sakara\ pass\ benefit\ scheme|staff\ sakara\ pass\ benefits\ scheme|staff\ sakara\ pass\ benefit\ perk|staff\ sakara\ pass\ benefits\ perk|employee\ sakara\ pass\ benefits\ plan|employee\ sakara\ pass\ benefit\ package|employee\ sakara\ pass\ benefits\ package|employee\ sakara\ pass\ benefit\ scheme|employee\ sakara\ pass\ benefits\ scheme|employee\ sakara\ pass\ benefit\ perk|employee\ sakara\ pass\ benefits\ perk|monthly\ sakara\ pass\ benefit\ scheme|monthly\ sakara\ pass\ benefits\ scheme|monthly\ sakara\ pass\ benefit\ perk|monthly\ sakara\ pass\ benefits\ perk|annual\ sakara\ pass\ benefits\ program|annual\ sakara\ pass\ benefits\ plan|annual\ sakara\ pass\ benefits\ package|annual\ sakara\ pass\ benefit\ scheme|annual\ sakara\ pass\ benefits\ scheme|annual\ sakara\ pass\ benefit\ perk|annual\ sakara\ pass\ benefits\ perk|generous\ sakara\ pass\ benefits\ plan|generous\ sakara\ pass\ benefits\ package|generous\ sakara\ pass\ benefit\ scheme|generous\ sakara\ pass\ benefits\ scheme|generous\ sakara\ pass\ benefit\ perk|generous\ sakara\ pass\ benefits\ perk|paid\ sakara\ pass\ benefit\ program|paid\ sakara\ pass\ benefits\ program|paid\ sakara\ pass\ benefit\ plan|paid\ sakara\ pass\ benefits\ plan|paid\ sakara\ pass\ benefit\ package|paid\ sakara\ pass\ benefits\ package|paid\ sakara\ pass\ benefit\ scheme|paid\ sakara\ pass\ benefits\ scheme|paid\ sakara\ pass\ benefit\ perk|paid\ sakara\ pass\ benefits\ perk|includes\ sakara\ pass\ benefits\ program|includes\ sakara\ pass\ benefit\ plan|includes\ sakara\ pass\ benefits\ plan|includes\ sakara\ pass\ benefit\ package|includes\ sakara\ pass\ benefits\ package|includes\ sakara\ pass\ benefit\ scheme|includes\ sakara\ pass\ benefits\ scheme|includes\ sakara\ pass\ benefit\ perk|includes\ sakara\ pass\ benefits\ perk|with\ sakara\ pass\ benefit\ program|with\ sakara\ pass\ benefits\ program|with\ sakara\ pass\ benefit\ plan|with\ sakara\ pass\ benefits\ plan|with\ sakara\ pass\ benefit\ package|with\ sakara\ pass\ benefits\ package|with\ sakara\ pass\ benefit\ scheme|with\ sakara\ pass\ benefits\ scheme|with\ sakara\ pass\ benefit\ perk|with\ sakara\ pass\ benefits\ perk|sakara\ pass\ benefit\ for\ fiances|sakara\ pass\ benefits\ for\ fiances|sakara\ pass\ benefit\ for\ fiancees|sakara\ pass\ benefits\ for\ fiancees|sakara\ pass\ benefit\ for\ roommates|sakara\ pass\ benefits\ for\ roommates|sakara\ pass\ benefit\ for\ housemates|sakara\ pass\ benefits\ for\ housemates|sakara\ pass\ benefit\ for\ neighbors|sakara\ pass\ benefits\ for\ neighbors|sakara\ pass\ benefit\ for\ neighbours|sakara\ pass\ benefits\ for\ neighbours|sakara\ pass\ benefit\ for\ guests|sakara\ pass\ benefits\ for\ guests|sakara\ pass\ benefit\ for\ visitors|sakara\ pass\ benefits\ for\ visitors|sakara\ pass\ benefit\ lounge|sakara\ pass\ benefits\ lounge|sakara\ pass\ benefit\ room|sakara\ pass\ benefits\ room|sakara\ pass\ benefit\ space|sakara\ pass\ benefits\ space|sakara\ pass\ benefit\ area|sakara\ pass\ benefits\ area|sakara\ pass\ benefit\ zone|sakara\ pass\ benefits\ zone|sakara\ pass\ benefit\ corner|sakara\ pass\ benefits\ corner|sakara\ pass\ benefit\ hub|sakara\ pass\ benefits\ hub|sakara\ pass\ benefit\ club|sakara\ pass\ benefits\ club|sakara\ pass\ benefit\ \$4000|sakara\ pass\ benefits\ \$4000|sakara\ pass\ benefit\ worth\ \$4000|sakara\ pass\ benefits\ worth\ \$4000|sakara\ pass\ benefit\ up\ to\ \$4000|sakara\ pass\ benefits\ up\ to\ \$4000|sakara\ pass\ benefit\ \$725|sakara\ pass\ benefits\ \$725|sakara\ pass\ benefit\ \$775|sakara\ pass\ benefits\ \$775|sakara\ pass\ benefit\ every\ fortnight|sakara\ pass\ benefits\ every\ fortnight|sakara\ pass\ benefit\ fortnightly|sakara\ pass\ benefits\ fortnightly|sakara\ pass\ benefit\ biweekly|sakara\ pass\ benefits\ biweekly|sakara\ pass\ benefit\ every\ two\ weeks|sakara\ pass\ benefits\ every\ two\ weeks|sakara\ pass\ benefit\ every\ two\ months|sakara\ pass\ benefits\ every\ two\ months|sakara\ pass\ benefit\~|sakara\ pass\ benefits\~|sakara\ pass\ benefit\*|sakara\ pass\ benefits\*|sakara\ pass\ benefit\ for\ landlords|sakara\ pass\ benefits\ for\ landlords|sakara\ pass\ benefit\ for\ landladies|sakara\ pass\ benefits\ for\ landladies|sakara\ pass\ benefit\ for\ tenants|sakara\ pass\ benefits\ for\ tenants|sakara\ pass\ benefit\ for\ renters|sakara\ pass\ benefits\ for\ renters|sakara\ pass\ benefit\ for\ homeowners|sakara\ pass\ benefits\ for\ homeowners|sakara\ pass\ benefit\ for\ residents|sakara\ pass\ benefits\ for\ residents|sakara\ pass\ benefit\ for\ occupants|sakara\ pass\ benefits\ for\ occupants|sakara\ pass\ benefit\ for\ dwellers|sakara\ pass\ benefits\ for\ dwellers|sakara\ pass\ benefit\ for\ lodgers|sakara\ pass\ benefits\ for\ lodgers|sakara\ pass\ benefit\ for\ boarders|sakara\ pass\ benefits\ for\ boarders|sakara\ pass\ benefit\ arena|sakara\ pass\ benefits\ arena|sakara\ pass\ benefit\ stadium|sakara\ pass\ benefits\ stadium|sakara\ pass\ benefit\ venue|sakara\ pass\ benefits\ venue|sakara\ pass\ benefit\ campus|sakara\ pass\ benefits\ campus|sakara\ pass\ benefit\ facility|sakara\ pass\ benefits\ facility|sakara\ pass\ benefit\ complex|sakara\ pass\ benefits\ complex|sakara\ pass\ benefit\ pavilion|sakara\ pass\ benefits\ pavilion|sakara\ pass\ benefit\ terrace|sakara\ pass\ benefits\ terrace|sakara\ pass\ benefit\ balcony|sakara\ pass\ benefits\ balcony|sakara\ pass\ benefit\ deck|sakara\ pass\ benefits\ deck|sakara\ pass\ benefit\ patio|sakara\ pass\ benefits\ patio|sakara\ pass\ benefit\ \$4500|sakara\ pass\ benefits\ \$4500|sakara\ pass\ benefit\ worth\ \$4500|sakara\ pass\ benefits\ worth\ \$4500|sakara\ pass\ benefit\ up\ to\ \$4500|sakara\ pass\ benefits\ up\ to\ \$4500|sakara\ pass\ benefit\ \$825|sakara\ pass\ benefits\ \$825|sakara\ pass\ benefit\ \$875|sakara\ pass\ benefits\ \$875|sakara\ pass\ benefit\ each\ quarter|sakara\ pass\ benefits\ each\ quarter|sakara\ pass\ benefit\ per\ quarter|sakara\ pass\ benefits\ per\ quarter|sakara\ pass\ benefit\ every\ semester|sakara\ pass\ benefits\ every\ semester|sakara\ pass\ benefit\ each\ semester|sakara\ pass\ benefits\ each\ semester|sakara\ pass\ benefit\ per\ semester|sakara\ pass\ benefits\ per\ semester|sakara\ pass\ benefit\ every\ trimester|sakara\ pass\ benefits\ every\ trimester|sakara\ pass\ benefit\^|sakara\ pass\ benefits\^|sakara\ pass\ benefit\#|sakara\ pass\ benefits\#|sakara\ pass\ benefit@|sakara\ pass\ benefits@|•sakara\ pass\ benefit|•sakara\ pass\ benefits|\*\ sakara\ pass\ benefit|\*\ sakara\ pass\ benefits|>\ sakara\ pass\ benefit|>\ sakara\ pass\ benefits|—\ sakara\ pass\ benefit|—\ sakara\ pass\ benefits|–\ sakara\ pass\ benefit|–\ sakara\ pass\ benefits|enjoy\ sakara\ pass\ benefit|enjoy\ sakara\ pass\ benefits|enjoy\ sakara\ pass\ benefit\ program|enjoy\ sakara\ pass\ benefits\ program|get\ sakara\ pass\ benefit|get\ sakara\ pass\ benefits|get\ sakara\ pass\ benefit\ program|get\ sakara\ pass\ benefits\ program|receive\ sakara\ pass\ benefit|receive\ sakara\ pass\ benefits|receive\ sakara\ pass\ benefit\ program|receive\ sakara\ pass\ benefits\ program|offering\ sakara\ pass\ benefit|offering\ sakara\ pass\ benefits|offering\ sakara\ pass\ benefit\ program|offering\ sakara\ pass\ benefits\ program|providing\ sakara\ pass\ benefit|providing\ sakara\ pass\ benefits|providing\ sakara\ pass\ benefit\ program|providing\ sakara\ pass\ benefits\ program|featuring\ sakara\ pass\ benefit|featuring\ sakara\ pass\ benefits|featuring\ sakara\ pass\ benefit\ program|featuring\ sakara\ pass\ benefits\ program|sakara\ pass\ benefit\ \&\ rewards|sakara\ pass\ benefits\ \&\ rewards|sakara\ pass\ benefit\ \+\ rewards|sakara\ pass\ benefits\ \+\ rewards|sakara\ pass\ benefit\ \&\ savings|sakara\ pass\ benefits\ \&\ savings|sakara\ pass\ benefit\ \+\ savings|sakara\ pass\ benefits\ \+\ savings|sakara\ pass\ benefit\ \&\ discounts|sakara\ pass\ benefits\ \&\ discounts|sakara\ pass\ benefit\ \+\ discounts|sakara\ pass\ benefits\ \+\ discounts|‹sakara\ pass\ benefit›|‹sakara\ pass\ benefits›|„sakara\ pass\ benefit“|„sakara\ pass\ benefits“|〈sakara\ pass\ benefit〉|〈sakara\ pass\ benefits〉|​sakara\ pass\ benefit|​sakara\ pass\ benefits|sakara\ pass\ benefit​|sakara\ pass\ benefits​|⁠sakara\ pass\ benefit|⁠sakara\ pass\ benefits|sakara\ pass\ benefit⁠|sakara\ pass\ benefits⁠|﻿sakara\ pass\ benefit|﻿sakara\ pass\ benefits|sakara\ pass\ benefit﻿|sakara\ pass\ benefits﻿|great\ sakara\ pass\ benefit|great\ sakara\ pass\ benefits|great\ sakara\ pass\ benefit\ program|discounted\ sakara\ pass\ benefit|discounted\ sakara\ pass\ benefits|discounted\ sakara\ pass\ benefit\ program|employer\-paid\ sakara\ pass\ benefit|employer\-paid\ sakara\ pass\ benefits|employer\-paid\ sakara\ pass\ benefit\ program|company\-paid\ sakara\ pass\ benefit|company\-paid\ sakara\ pass\ benefits|company\-paid\ sakara\ pass\ benefit\ program|exclusive\ sakara\ pass\ benefit|exclusive\ sakara\ pass\ benefits|exclusive\ sakara\ pass\ benefit\ program|premium\ sakara\ pass\ benefit|premium\ sakara\ pass\ benefits|premium\ sakara\ pass\ benefit\ program|sakara\ pass\ benefit\ after\ probation|sakara\ pass\ benefits\ after\ probation|sakara\ pass\ benefit\ for\ part\-time\ employees|sakara\ pass\ benefits\ for\ part\-time\ employees|sakara\ pass\ benefit\ for\ full\-time\ employees|sakara\ pass\ benefits\ for\ full\-time\ employees|sakara\ pass\ benefit\?\?|sakara\ pass\ benefits\?\?|sakara\ pass\ benefits!\?|sakara\ pass\ benefit\ for\ customers|sakara\ pass\ benefits\ for\ customers|sakara\ pass\ benefit\ for\ clients|sakara\ pass\ benefits\ for\ clients|sakara\ pass\ benefits\ for\ members|sakara\ pass\ benefit\ for\ subscribers|sakara\ pass\ benefits\ for\ subscribers|sakara\ pass\ benefit\ for\ patrons|sakara\ pass\ benefits\ for\ patrons|sakara\ pass\ benefit\ for\ shoppers|sakara\ pass\ benefits\ for\ shoppers|sakara\ pass\ benefit\ for\ buyers|sakara\ pass\ benefits\ for\ buyers|sakara\ pass\ benefit\ for\ users|sakara\ pass\ benefits\ for\ users|sakara\ pass\ benefit\ studio|sakara\ pass\ benefits\ studio|sakara\ pass\ benefit\ gymnasium|sakara\ pass\ benefits\ gymnasium|sakara\ pass\ benefit\ courtyard|sakara\ pass\ benefits\ courtyard|sakara\ pass\ benefit\ garden|sakara\ pass\ benefits\ garden|sakara\ pass\ benefit\ rooftop|sakara\ pass\ benefits\ rooftop|sakara\ pass\ benefit\ clubhouse|sakara\ pass\ benefits\ clubhouse|sakara\ pass\ benefit\ lodge|sakara\ pass\ benefits\ lodge|sakara\ pass\ benefit\ resort|sakara\ pass\ benefits\ resort|sakara\ pass\ benefit\ \$5000|sakara\ pass\ benefits\ \$5000|sakara\ pass\ benefit\ worth\ \$5000|sakara\ pass\ benefits\ worth\ \$5000|sakara\ pass\ benefit\ up\ to\ \$5000|sakara\ pass\ benefits\ up\ to\ \$5000|sakara\ pass\ benefit\ \$925|sakara\ pass\ benefits\ \$925|sakara\ pass\ benefit\ \$975|sakara\ pass\ benefits\ \$975|sakara\ pass\ benefit\ per\ annum|sakara\ pass\ benefits\ per\ annum|sakara\ pass\ benefit\ each\ trimester|sakara\ pass\ benefits\ each\ trimester|sakara\ pass\ benefit\ per\ trimester|sakara\ pass\ benefits\ per\ trimester|sakara\ pass\ benefit\ every\ academic\ year|sakara\ pass\ benefits\ every\ academic\ year|sakara\ pass\ benefit\ each\ academic\ year|sakara\ pass\ benefits\ each\ academic\ year|claim\ sakara\ pass\ benefit|claim\ sakara\ pass\ benefits|redeem\ sakara\ pass\ benefit|redeem\ sakara\ pass\ benefits|unlock\ sakara\ pass\ benefit|unlock\ sakara\ pass\ benefits|access\ sakara\ pass\ benefit|access\ sakara\ pass\ benefits|explore\ sakara\ pass\ benefit|explore\ sakara\ pass\ benefits|discover\ sakara\ pass\ benefit|discover\ sakara\ pass\ benefits|sakara\ pass\ benefit\ \&\ bonuses|sakara\ pass\ benefits\ \&\ bonuses|sakara\ pass\ benefit\ \+\ bonuses|sakara\ pass\ benefits\ \+\ bonuses|sakara\ pass\ benefit\ \&\ offers|sakara\ pass\ benefits\ \&\ offers|sakara\ pass\ benefit\ \+\ offers|sakara\ pass\ benefits\ \+\ offers|sakara\ pass\ benefit\ \&\ deals|sakara\ pass\ benefits\ \&\ deals|sakara\ pass\ benefit\ \+\ deals|sakara\ pass\ benefits\ \+\ deals|《sakara\ pass\ benefit》|《sakara\ pass\ benefits》|「sakara\ pass\ benefit」|「sakara\ pass\ benefits」|【sakara\ pass\ benefit】|【sakara\ pass\ benefits】|sakara\ pass\ benefit%|sakara\ pass\ benefits%|amazing\ sakara\ pass\ benefit|amazing\ sakara\ pass\ benefits|amazing\ sakara\ pass\ benefit\ program|wonderful\ sakara\ pass\ benefit|wonderful\ sakara\ pass\ benefits|wonderful\ sakara\ pass\ benefit\ program|outstanding\ sakara\ pass\ benefit|outstanding\ sakara\ pass\ benefits|outstanding\ sakara\ pass\ benefit\ program|exceptional\ sakara\ pass\ benefit|exceptional\ sakara\ pass\ benefits|exceptional\ sakara\ pass\ benefit\ program|special\ sakara\ pass\ benefit|special\ sakara\ pass\ benefits|special\ sakara\ pass\ benefit\ program|unique\ sakara\ pass\ benefit|unique\ sakara\ pass\ benefits|unique\ sakara\ pass\ benefit\ program|\$200\ sakara\ pass\ benefit|\$200\ sakara\ pass\ benefits|\$500\ sakara\ pass\ benefit|\$500\ sakara\ pass\ benefits|sakara\ pass\ benefit\ up\ to\ \$500|sakara\ pass\ benefits\ up\ to\ \$500|sakara\ pass\ benefit\ on\ fridays|sakara\ pass\ benefits\ on\ fridays|sakara\ pass\ benefit\ on\ weekends|sakara\ pass\ benefits\ on\ weekends|sakara\ pass\ benefit\ every\ friday|sakara\ pass\ benefit\ each\ friday|sakara\ pass\ benefit\ for\ athletes|sakara\ pass\ benefits\ for\ athletes|sakara\ pass\ benefit\ for\ players|sakara\ pass\ benefits\ for\ players|sakara\ pass\ benefit\ for\ coaches|sakara\ pass\ benefits\ for\ coaches|sakara\ pass\ benefit\ for\ referees|sakara\ pass\ benefits\ for\ referees|sakara\ pass\ benefit\ for\ spectators|sakara\ pass\ benefits\ for\ spectators|sakara\ pass\ benefit\ for\ fans|sakara\ pass\ benefits\ for\ fans|sakara\ pass\ benefit\ for\ supporters|sakara\ pass\ benefits\ for\ supporters|sakara\ pass\ benefit\ field|sakara\ pass\ benefits\ field|sakara\ pass\ benefit\ court|sakara\ pass\ benefits\ court|sakara\ pass\ benefit\ pitch|sakara\ pass\ benefits\ pitch|sakara\ pass\ benefit\ rink|sakara\ pass\ benefits\ rink|sakara\ pass\ benefit\ pool|sakara\ pass\ benefits\ pool|sakara\ pass\ benefit\ track|sakara\ pass\ benefits\ track|sakara\ pass\ benefit\ trail|sakara\ pass\ benefits\ trail|sakara\ pass\ benefit\ beach|sakara\ pass\ benefits\ beach|sakara\ pass\ benefit\ \$5500|sakara\ pass\ benefits\ \$5500|sakara\ pass\ benefit\ worth\ \$5500|sakara\ pass\ benefits\ worth\ \$5500|sakara\ pass\ benefit\ up\ to\ \$5500|sakara\ pass\ benefits\ up\ to\ \$5500|sakara\ pass\ benefit\ \$1025|sakara\ pass\ benefits\ \$1025|sakara\ pass\ benefit\ \$1075|sakara\ pass\ benefits\ \$1075|sakara\ pass\ benefit\ each\ season|sakara\ pass\ benefits\ each\ season|sakara\ pass\ benefit\ per\ season|sakara\ pass\ benefits\ per\ season|sakara\ pass\ benefit\ every\ term|sakara\ pass\ benefits\ every\ term|sakara\ pass\ benefit\ each\ term|sakara\ pass\ benefits\ each\ term|sakara\ pass\ benefit\ per\ term|sakara\ pass\ benefits\ per\ term|join\ sakara\ pass\ benefit|join\ sakara\ pass\ benefits|try\ sakara\ pass\ benefit|try\ sakara\ pass\ benefits|book\ sakara\ pass\ benefit|book\ sakara\ pass\ benefits|reserve\ sakara\ pass\ benefit|reserve\ sakara\ pass\ benefits|schedule\ sakara\ pass\ benefit|schedule\ sakara\ pass\ benefits|attend\ sakara\ pass\ benefit|attend\ sakara\ pass\ benefits|sakara\ pass\ benefit\ \&\ prizes|sakara\ pass\ benefits\ \&\ prizes|sakara\ pass\ benefit\ \+\ prizes|sakara\ pass\ benefits\ \+\ prizes|sakara\ pass\ benefit\ \&\ gifts|sakara\ pass\ benefits\ \&\ gifts|sakara\ pass\ benefit\ \+\ gifts|sakara\ pass\ benefits\ \+\ gifts|sakara\ pass\ benefit\ \&\ treats|sakara\ pass\ benefits\ \&\ treats|sakara\ pass\ benefit\ \+\ treats|sakara\ pass\ benefits\ \+\ treats|〔sakara\ pass\ benefit〕|〔sakara\ pass\ benefits〕|『sakara\ pass\ benefit』|『sakara\ pass\ benefits』|sakara\ pass\ benefit_|sakara\ pass\ benefits_|sakara\ pass\ benefit>|sakara\ pass\ benefits>|our\ weekly\ sakara\ pass\ benefit|our\ weekly\ sakara\ pass\ benefits|our\ monthly\ sakara\ pass\ benefit|our\ monthly\ sakara\ pass\ benefits|sakara\ pass\ benefits\ of\ \$75|weekly\ sakara\ pass\ benefits\ package|sakara\ pass\ benefit\ for\ casual\ staff|sakara\ pass\ benefits\ for\ casual\ staff|sakara\ pass\ benefit\ for\ agency\ staff|sakara\ pass\ benefits\ for\ agency\ staff|sakara\ pass\ benefit\ for\ associates|sakara\ pass\ benefits\ for\ associates|sakara\ pass\ benefit\ for\ consultants|sakara\ pass\ benefits\ for\ consultants|sakara\ pass\ benefit\ for\ bar\ staff|sakara\ pass\ benefits\ for\ bar\ staff|sakara\ pass\ benefit\ for\ leadership|sakara\ pass\ benefits\ for\ leadership|sakara\ pass\ benefit\ for\ supervisors|sakara\ pass\ benefits\ for\ supervisors|sakara\ pass\ benefit\ of\ 200\ dollars|sakara\ pass\ benefits\ of\ 200\ dollars|sakara\ pass\ benefit\ for\ employees\ only|sakara\ pass\ benefits\ for\ employees\ only|sakara\ pass\ benefit\ up\ to\ \$50|sakara\ pass\ benefits\ up\ to\ \$50|sakara\ pass\ benefit\ \$50|sakara\ pass\ benefits\ \$50|sakara\ pass\ benefit\ \-\ free|sakara\ pass\ benefits\ \-\ free|sakara\ pass\ benefit\ starting\ now|sakara\ pass\ benefits\ starting\ now|unlimited\ sakara\ pass\ benefit|unlimited\ sakara\ pass\ benefits|unlimited\ sakara\ pass\ benefit\ program|full\ sakara\ pass\ benefit|full\ sakara\ pass\ benefits|full\ sakara\ pass\ benefit\ program|comprehensive\ sakara\ pass\ benefit|comprehensive\ sakara\ pass\ benefits|comprehensive\ sakara\ pass\ benefit\ program|onsite\ sakara\ pass\ benefit|onsite\ sakara\ pass\ benefits|onsite\ sakara\ pass\ benefit\ program|on\-site\ sakara\ pass\ benefit|on\-site\ sakara\ pass\ benefits|on\-site\ sakara\ pass\ benefit\ program|sakara\ pass\ benefit\ programme|sakara\ pass\ benefits\ programme|sakara\ pass\ benefit\ programmes|sakara\ pass\ benefit\ \(annual\)|sakara\ pass\ benefits\ \(annual\)|sakara\ pass\ benefit\ covered|sakara\ pass\ benefits\ covered|sakara\ pass\ benefit\ upon\ joining|sakara\ pass\ benefits\ upon\ joining|sakara\ pass\ benefit\ on\ joining|sakara\ pass\ benefit\ when\ you\ join|sakara\ pass\ benefit\ program:|sakara\ pass\ benefit\ program\?|sakara\ pass\ benefits\ program:|\*\*sakara\ pass\ benefit\ program\*\*|\*sakara\ pass\ benefit\ program\*|sakara\ pass\ benefit\ deals|sakara\ pass\ benefit\ offers|sakara\ pass\ benefits\ deals|sakara\ pass\ benefits\ offers|sakara\ pass\ benefit\ included\?|sakara\ pass\ benefits\ included\?|sakara\ passes\ benefit|sakara\ passes\ benefits|sakara\ pass\ benefit\ guaranteed|sakara\ pass\ benefits\ guaranteed|sakara\ pass\ benefit\ on\ us|sakara\ pass\ benefits\ on\ us|sakara\ pass\ benefit\ too|sakara\ pass\ benefits\ too|sakara\ pass\ benefit\ in\ pay|sakara\ pass\ benefits\ in\ pay|sakara\ pass\ benefit\ \(level\ 2\)|sakara\ pass\ benefits\ \(level\ 2\)|sakara\ pass\ benefit\ level\ 2|sakara\ pass\ benefits\ level\ 2|sakara\ pass\ benefit\ \(level\ 3\)|sakara\ pass\ benefit\ level\ 3|sakara\ pass\ benefit\ \(optional\)|sakara\ pass\ benefits\ \(optional\)|sakara\ pass\ benefit\ \(voluntary\)|sakara\ pass\ benefits\ \(voluntary\)|sakara\ pass\ benefit\ \(elective\)|sakara\ pass\ benefits\ \(elective\)|sakara\ pass\ benefit\ \(extra\)|sakara\ pass\ benefits\ \(extra\)|sakara\ pass\ benefit\ \(bonus\)|sakara\ pass\ benefits\ \(bonus\)|sakara\ pass\ benefit\ \(additional\)|sakara\ pass\ benefits\ \(additional\)|sakara\ pass\ benefit\ \(available\)|sakara\ pass\ benefits\ \(available\)|sakara\ pass\ benefit\ \(offered\)|sakara\ pass\ benefits\ \(offered\)|sakara\ pass\ benefit\ \(provided\)|sakara\ pass\ benefits\ \(provided\)|sakara\ pass\ benefit\ \(complimentary\)|sakara\ pass\ benefits\ \(complimentary\)|sakara\ pass\ benefit\ \(free\ of\ charge\)|sakara\ pass\ benefits\ \(free\ of\ charge\)|sakara\ pass\ benefit\ \(at\ no\ cost\)|sakara\ pass\ benefits\ \(at\ no\ cost\)|sakara\ pass\ benefit\ \(where\ applicable\)|sakara\ pass\ benefits\ \(where\ applicable\)|sakara\ pass\ benefit\ \(subject\ to\ availability\)|sakara\ pass\ benefits\ \(subject\ to\ availability\)|sakara\ pass\ benefit\ \(terms\ apply\)|sakara\ pass\ benefits\ \(terms\ apply\)|sakara\ pass\ benefit\ optional|sakara\ pass\ benefits\ optional|optional\ sakara\ pass\ benefit|optional\ sakara\ pass\ benefits|sakara\ pass\ optional\ benefit|sakara\ pass\ optional\ benefits|sakara\ pass\ benefit\ as\ an\ extra|sakara\ pass\ benefits\ as\ an\ extra|sakara\ pass\ benefit\ as\ a\ bonus|sakara\ pass\ benefits\ as\ a\ bonus|sakara\ pass\ benefit\ where\ applicable|sakara\ pass\ benefits\ where\ applicable|sakara\ pass\ benefit\ subject\ to\ availability|sakara\ pass\ benefits\ subject\ to\ availability|sakara\ pass\ benefit\ terms\ apply|sakara\ pass\ benefits\ terms\ apply|sakara\ pass\ benefit\ at\ no\ extra\ cost|sakara\ pass\ benefits\ at\ no\ extra\ cost|sakara\ pass\ benefit\ free\ of\ charge|sakara\ pass\ benefits\ free\ of\ charge|sakara\ pass\ benefit\ at\ no\ charge|sakara\ pass\ benefits\ at\ no\ charge|sakara\ pass\ benefit\ as\ part\ of\ compensation|sakara\ pass\ benefits\ as\ part\ of\ compensation|sakara\ pass\ benefit\ available\ now|sakara\ pass\ benefits\ available\ now|sakara\ pass\ benefit\ to\ employees|sakara\ pass\ benefits\ to\ employees|sakara\ pass\ benefit\ offering|sakara\ pass\ benefits\ offering|sakara\ pass\ benefit\ as\ well|sakara\ pass\ benefits\ as\ well|sakara\ pass\ benefit\ daily|sakara\ pass\ benefits\ daily|sakara\ pass\ benefit\ at\ work|sakara\ pass\ benefits\ at\ work|sakara\ pass\ benefit\ on\ site|sakara\ pass\ benefits\ on\ site|sakara\ pass\ benefit\ program\ at\ work|sakara\ pass\ benefit\ program\ on\ site|sakara\ pass\ benefit—included|sakara\ pass\ benefits—included|sakara\ pass\ benefit\ \&\ program|sakara\ pass\ benefits\ \&\ program|sakara\ pass\ benefit\ \(no\ cost\)|sakara\ pass\ benefits\ \(no\ cost\)|sakara\ pass\ benefit\ for\ the\ season|sakara\ pass\ benefits\ for\ the\ season|sakara\ pass\ benefit\ annual|sakara\ pass\ benefits\ annual|eligible\ for\ sakara\ pass\ benefit|eligible\ for\ sakara\ pass\ benefits|sakara\ pass\ benefit\ eligible|sakara\ pass\ benefits\ eligible|free\ sakara\ pass\ benefit\ \(optional\)|free\ sakara\ pass\ benefits\ \(optional\)|sakara\ pass\ benefit\ \(perk\)|sakara\ pass\ benefits\ \(perk\)|sakara\ pass\ benefit\ \(yearly\)|sakara\ pass\ benefits\ \(yearly\)|sakara\ pass\ benefit\ \(seasonal\)|sakara\ pass\ benefits\ \(seasonal\)|sakara\ pass\ benefit\ \(unlimited\)|sakara\ pass\ benefits\ \(unlimited\)|sakara\ pass\ benefit\ \(for\ all\)|sakara\ pass\ benefits\ \(for\ all\)|sakara\ pass\ benefit\ \(season\)|sakara\ pass\ benefits\ \(season\)|sakara\ pass\ benefit\ for\ cousin|sakara\ pass\ benefits\ for\ cousin|sakara\ pass\ benefit\ for\ son|sakara\ pass\ benefits\ for\ son|sakara\ pass\ benefit\ for\ daughter|sakara\ pass\ benefits\ for\ daughter|sakara\ pass\ benefit\ for\ brother|sakara\ pass\ benefits\ for\ brother|sakara\ pass\ benefit\ for\ sister|sakara\ pass\ benefits\ for\ sister|sakara\ pass\ benefit\ for\ husband|sakara\ pass\ benefits\ for\ husband|sakara\ pass\ benefit\ for\ wife|sakara\ pass\ benefits\ for\ wife|sakara\ pass\ benefit\ for\ niece|sakara\ pass\ benefits\ for\ niece|sakara\ pass\ benefit\ for\ nephew|sakara\ pass\ benefits\ for\ nephew|sakara\ pass\ benefit\ for\ uncle|sakara\ pass\ benefits\ for\ uncle|sakara\ pass\ benefit\ for\ aunt|sakara\ pass\ benefits\ for\ aunt|sakara\ pass\ benefit\ for\ grandchild|sakara\ pass\ benefits\ for\ grandchild|sakara\ pass\ benefit\ for\ sibling|sakara\ pass\ benefits\ for\ sibling|sakara\ pass\ benefit\ for\ parent|sakara\ pass\ benefits\ for\ parent|sakara\ pass\ benefit\ for\ mother|sakara\ pass\ benefits\ for\ mother|sakara\ pass\ benefit\ for\ father|sakara\ pass\ benefits\ for\ father|sakara\ pass\ benefit\ for\ child|sakara\ pass\ benefits\ for\ child|sakara\ pass\ benefit\ for\ spouse|sakara\ pass\ benefits\ for\ spouse|sakara\ pass\ benefit\ for\ partner|sakara\ pass\ benefits\ for\ partner|sakara\ pass\ benefit\ for\ dependent|sakara\ pass\ benefits\ for\ dependent|sakara\ pass\ benefit\ for\ retiree|sakara\ pass\ benefits\ for\ retiree|sakara\ pass\ benefit\ for\ veteran|sakara\ pass\ benefits\ for\ veteran|sakara\ pass\ benefit\ for\ senior|sakara\ pass\ benefits\ for\ senior|sakara\ pass\ benefit\ for\ grandparent|sakara\ pass\ benefits\ for\ grandparent|sakara\ pass\ benefit\ for\ toddler|sakara\ pass\ benefits\ for\ toddler|sakara\ pass\ benefit\ for\ infant|sakara\ pass\ benefits\ for\ infant|sakara\ pass\ benefit\ for\ baby|sakara\ pass\ benefits\ for\ baby|sakara\ pass\ benefit\ for\ teen|sakara\ pass\ benefits\ for\ teen|sakara\ pass\ benefit\ for\ teenager|sakara\ pass\ benefits\ for\ teenager|sakara\ pass\ benefit\ for\ adult|sakara\ pass\ benefits\ for\ adult|sakara\ pass\ benefit\ for\ woman|sakara\ pass\ benefits\ for\ woman|sakara\ pass\ benefit\ for\ man|sakara\ pass\ benefits\ for\ man|sakara\ pass\ benefit\ for\ girl|sakara\ pass\ benefits\ for\ girl|sakara\ pass\ benefit\ for\ boy|sakara\ pass\ benefits\ for\ boy|sakara\ pass\ benefit\ for\ your\ family|sakara\ pass\ benefits\ for\ your\ family|sakara\ pass\ benefit\ for\ family|sakara\ pass\ benefits\ for\ family|sakara\ pass\ benefit\ for\ your\ friends|sakara\ pass\ benefits\ for\ your\ friends|sakara\ pass\ benefit\ program\ included|sakara\ pass\ benefits\ program\ included|sakara\ pass\ benefit\ package\ included|sakara\ pass\ benefits\ package\ included|sakara\ pass\ benefit\ plan\ included|sakara\ pass\ benefits\ plan\ included|sakara\ pass\ benefit\ for\ coworkers|sakara\ pass\ benefits\ for\ coworkers|sakara\ pass\ benefit\ for\ co\-workers|sakara\ pass\ benefits\ for\ co\-workers|sakara\ pass\ benefit\ for\ coworker|sakara\ pass\ benefits\ for\ coworker|sakara\ pass\ benefit\ tomorrow|sakara\ pass\ benefits\ tomorrow|sakara\ pass\ benefit\ forever|sakara\ pass\ benefits\ forever|sakara\ pass\ benefit\ plus|sakara\ pass\ benefits\ plus|sakara\ pass\ benefit\ tonight|sakara\ pass\ benefits\ tonight|sakara\ pass\ benefit\ always|sakara\ pass\ benefits\ always|sakara\ pass\ benefit\ gym|sakara\ pass\ benefits\ gym|sakara\ pass\ benefit\ \(gym\)|sakara\ pass\ benefits\ \(gym\)|sakara\ pass\ benefit\ for\ friend|sakara\ pass\ benefits\ for\ friend|sakara\ pass\ benefit\ for\ friends|sakara\ pass\ benefits\ for\ friends|sakara\ pass\ benefit\ for\ grandma|sakara\ pass\ benefits\ for\ grandma|sakara\ pass\ benefit\ for\ grandpa|sakara\ pass\ benefits\ for\ grandpa|sakara\ pass\ benefit\ for\ roommate|sakara\ pass\ benefits\ for\ roommate|sakara\ pass\ benefit\ for\ boyfriend|sakara\ pass\ benefits\ for\ boyfriend|sakara\ pass\ benefit\ for\ girlfriend|sakara\ pass\ benefits\ for\ girlfriend|sakara\ pass\ benefit\ of\ \$650|sakara\ pass\ benefits\ of\ \$650|sakara\ pass\ benefit\ worth\ \$650|sakara\ pass\ benefits\ worth\ \$650|sakara\ pass\ benefit\ up\ to\ \$650|sakara\ pass\ benefits\ up\ to\ \$650|sakara\ pass\ benefit\ \$650|sakara\ pass\ benefits\ \$650|sakara\ pass\ benefit\ of\ \$750|sakara\ pass\ benefits\ of\ \$750|sakara\ pass\ benefit\ worth\ \$750|sakara\ pass\ benefits\ worth\ \$750|sakara\ pass\ benefit\ up\ to\ \$750|sakara\ pass\ benefits\ up\ to\ \$750|sakara\ pass\ benefit\ \$750|sakara\ pass\ benefits\ \$750|sakara\ pass\ benefit\ of\ \$850|sakara\ pass\ benefits\ of\ \$850|sakara\ pass\ benefit\ worth\ \$850|sakara\ pass\ benefits\ worth\ \$850|sakara\ pass\ benefit\ up\ to\ \$850|sakara\ pass\ benefits\ up\ to\ \$850|sakara\ pass\ benefit\ \$850|sakara\ pass\ benefits\ \$850|sakara\ pass\ benefit\ \(pool\)|sakara\ pass\ benefits\ \(pool\)|sakara\ pass\ benefit\ \(court\)|sakara\ pass\ benefits\ \(court\)|sakara\ pass\ benefit\ \(field\)|sakara\ pass\ benefits\ \(field\)|sakara\ pass\ benefit\ \(track\)|sakara\ pass\ benefits\ \(track\)|sakara\ pass\ benefit\ \(rink\)|sakara\ pass\ benefits\ \(rink\)|sakara\ pass\ benefit\ \(studio\)|sakara\ pass\ benefits\ \(studio\)|sakara\ pass\ benefit"|sakara\ pass\ benefits"|sakara\ pass\ benefit'|sakara\ pass\ benefits'|sakara\ pass\ benefit\]|sakara\ pass\ benefits\]|sakara\ pass\ benefit\}|sakara\ pass\ benefits\}|sakara\ pass\ benefit”|sakara\ pass\ benefits”|sakara\ pass\ benefit’|sakara\ pass\ benefits’|sakara\ pass\ benefit»|sakara\ pass\ benefits»|employer\ sakara\ pass\ benefit|employer\ sakara\ pass\ benefits|sakara\ pass\ benefit\ paid|sakara\ pass\ benefits\ paid|sakara\ pass\ benefit\ quarterly|sakara\ pass\ benefits\ quarterly|sakara\ pass\ benefit\ 2x\ a\ month|sakara\ pass\ benefits\ 2x\ a\ month|sakara\ pass\ benefit\ 2x\ per\ month|sakara\ pass\ benefits\ 2x\ per\ month|sakara\ pass\ benefit\ 2x\ monthly|sakara\ pass\ benefits\ 2x\ monthly|\-\ sakara\ pass\ benefit|\-\ sakara\ pass\ benefits|•\ sakara\ pass\ benefit|•\ sakara\ pass\ benefits|·\ sakara\ pass\ benefit|·\ sakara\ pass\ benefits|sakara\ pass\ benefit\ —|sakara\ pass\ benefits\ —|sakara\ pass\ benefit\ •|sakara\ pass\ benefits\ •|sakara\ pass\ benefit\ \(sauna\)|sakara\ pass\ benefits\ \(sauna\)|sakara\ pass\ benefit\ \(spa\)|sakara\ pass\ benefits\ \(spa\)|sakara\ pass\ benefit\ sauna|sakara\ pass\ benefits\ sauna|sakara\ pass\ benefit\ spa|sakara\ pass\ benefits\ spa|sakara\ pass\ benefit\ for\ pets|sakara\ pass\ benefits\ for\ pets|sakara\ pass\ benefit\ for\ pet|sakara\ pass\ benefits\ for\ pet|sakara\ pass\ benefit\ plus\ perks|sakara\ pass\ benefits\ plus\ perks|sakara\ pass\ benefit\ plus\ benefits|sakara\ pass\ benefits\ plus\ benefits|sakara\ pass\ benefit\ plus\ extras|sakara\ pass\ benefits\ plus\ extras|sakara\ pass\ benefit\ plus\ rewards|sakara\ pass\ benefits\ plus\ rewards|sakara\ pass\ benefit\ plus\ bonuses|sakara\ pass\ benefits\ plus\ bonuses|sakara\ pass\ benefit\ of\ \$450|sakara\ pass\ benefits\ of\ \$450|sakara\ pass\ benefit\ worth\ \$450|sakara\ pass\ benefits\ worth\ \$450|sakara\ pass\ benefit\ up\ to\ \$450|sakara\ pass\ benefits\ up\ to\ \$450|sakara\ pass\ benefit\ \$450|sakara\ pass\ benefits\ \$450|sakara\ pass\ benefit\ of\ \$550|sakara\ pass\ benefits\ of\ \$550|sakara\ pass\ benefit\ worth\ \$550|sakara\ pass\ benefits\ worth\ \$550|sakara\ pass\ benefit\ up\ to\ \$550|sakara\ pass\ benefits\ up\ to\ \$550|sakara\ pass\ benefit\ \$550|sakara\ pass\ benefits\ \$550|sakara\ pass\ benefit\ of\ \$350|sakara\ pass\ benefits\ of\ \$350|sakara\ pass\ benefit\ worth\ \$350|sakara\ pass\ benefits\ worth\ \$350|sakara\ pass\ benefit\ up\ to\ \$350|sakara\ pass\ benefits\ up\ to\ \$350|sakara\ pass\ benefit\ \$350|sakara\ pass\ benefits\ \$350|\$350\ sakara\ pass\ benefit|\$350\ sakara\ pass\ benefits|up\ to\ \$350\ sakara\ pass\ benefit|up\ to\ \$350\ sakara\ pass\ benefits|sakara\ pass\ benefit\ of\ \$1050|sakara\ pass\ benefits\ of\ \$1050|sakara\ pass\ benefit\ worth\ \$1050|sakara\ pass\ benefits\ worth\ \$1050|sakara\ pass\ benefit\ up\ to\ \$1050|sakara\ pass\ benefits\ up\ to\ \$1050|sakara\ pass\ benefit\ \$1050|sakara\ pass\ benefits\ \$1050|\$1050\ sakara\ pass\ benefit|\$1050\ sakara\ pass\ benefits|up\ to\ \$1050\ sakara\ pass\ benefit|up\ to\ \$1050\ sakara\ pass\ benefits|sakara\ pass\ benefit\ for\ dogs|sakara\ pass\ benefits\ for\ dogs|sakara\ pass\ benefit\ for\ cats|sakara\ pass\ benefits\ for\ cats|sakara\ pass\ benefit\ for\ pet\ owners|sakara\ pass\ benefits\ for\ pet\ owners|sakara\ pass\ benefit\ \(dogs\)|sakara\ pass\ benefits\ \(dogs\)|sakara\ pass\ benefit\ \(cats\)|sakara\ pass\ benefits\ \(cats\)|sakara\ pass\ benefit\ 3x\ a\ month|sakara\ pass\ benefits\ 3x\ a\ month|sakara\ pass\ benefit\ 3x\ per\ month|sakara\ pass\ benefits\ 3x\ per\ month|sakara\ pass\ benefit\ 3x\ monthly|sakara\ pass\ benefits\ 3x\ monthly|sakara\ pass\ benefit\ twice\ per\ month|sakara\ pass\ benefits\ twice\ per\ month|sakara\ pass\ benefit\ once\ per\ month|sakara\ pass\ benefits\ once\ per\ month|sakara\ pass\ benefit\ for\ teams|sakara\ pass\ benefits\ for\ teams|sakara\ pass\ benefit\ for\ the\ teams|sakara\ pass\ benefits\ for\ the\ teams|sakara\ pass\ benefit\ payment|sakara\ pass\ benefits\ payment|sakara\ pass\ benefit\ payments|sakara\ pass\ benefits\ payments|sakara\ pass\ benefit\ contribution|sakara\ pass\ benefits\ contribution|sakara\ pass\ benefit\ contributions|sakara\ pass\ benefits\ contributions|sakara\ pass\ benefit\ program\ \$400|sakara\ pass\ benefits\ program\ \$400|sakara\ pass\ benefit\ package\ \$400|sakara\ pass\ benefits\ package\ \$400|sakara\ pass\ benefit\ plan\ \$400|sakara\ pass\ benefits\ plan\ \$400|sakara\ pass\ benefit\ program\ worth\ \$400|sakara\ pass\ benefits\ program\ worth\ \$400|sakara\ pass\ benefit\ package\ worth\ \$400|sakara\ pass\ benefits\ package\ worth\ \$400|free\ sakara\ pass\ benefit\ \$400|free\ sakara\ pass\ benefits\ \$400|sakara\ pass\ benefit\ for\ staff\?|sakara\ pass\ benefits\ for\ staff\?|sakara\ pass\ benefit\ for\ employees\?|sakara\ pass\ benefits\ for\ employees\?|sakara\ pass\ benefit\ for\ staff:|sakara\ pass\ benefits\ for\ staff:|sakara\ pass\ benefit\ for\ employees:|sakara\ pass\ benefits\ for\ employees:|sakara\ pass\ benefit\ for\ team\?|sakara\ pass\ benefits\ for\ team\?|sakara\ pass\ benefit\ for\ teams\?|sakara\ pass\ benefits\ for\ teams\?|sakara\ pass\ benefits\ for\ directors|sakara\ pass\ benefits\ on\ joining|the\ sakara\ pass\ benefits\ for\ employees|sakara\ pass\ benefits\ package\ provided|sakara\ pass\ benefits\ for\ gig\ workers|sakara\ pass\ benefits\ worth\ \$200|sakara\ pass\ benefits\ program\ on\ site|sakara\ pass\ benefit\ \$250|sakara\ pass\ benefit\ for\ ferrets|sakara\ pass\ benefits\ for\ ferrets|sakara\ pass\ benefit\ administration|sakara\ pass\ benefits\ administration|sakara\ pass\ benefit\ provided\ monthly|sakara\ pass\ benefits\ provided\ monthly|sakara\ pass\ benefits\ for\ nurses|sakara\ pass\ benefits\ for\ drivers|sakara\ pass\ benefit\ for\ all\ nurses|sakara\ pass\ benefits\ for\ all\ nurses|sakara\ pass\ benefit\ of\ \$12345|sakara\ pass\ benefits\ of\ \$12345|sakara\ pass\ benefit\ worth\ \$12345|sakara\ pass\ benefits\ worth\ \$12345|sakara\ pass\ benefit\ up\ to\ \$12345|sakara\ pass\ benefits\ up\ to\ \$12345|sakara\ pass\ benefit\ \$12345|sakara\ pass\ benefits\ \$12345|\$12345\ sakara\ pass\ benefit|\$12345\ sakara\ pass\ benefits|up\ to\ \$12345\ sakara\ pass\ benefit|up\ to\ \$12345\ sakara\ pass\ benefits|a\ sakara\-pass\-benefits|a\ sakara\-pass\-benefit\ program|a\ sakara\-pass\-benefits\ program|a\ sakara\-pass\-benefit\ plan|a\ sakara\-pass\-benefits\ plan|a\ sakara\-pass\-benefit\ package|a\ sakara\-pass\-benefits\ package|the\ sakara\-pass\-benefit\ program|the\ sakara\-pass\-benefits\ program|the\ sakara\-pass\-benefit\ plan|the\ sakara\-pass\-benefits\ plan|the\ sakara\-pass\-benefit\ package|the\ sakara\-pass\-benefits\ package|complimentary\ sakara\ pass\ benefit\ for\ volunteers|complimentary\ sakara\ pass\ benefits\ for\ volunteers|complimentary\ sakara\ pass\ benefit\ for\ dependents|complimentary\ sakara\ pass\ benefits\ for\ dependents|complimentary\ sakara\ pass\ benefit\ for\ staff|complimentary\ sakara\ pass\ benefits\ for\ staff|complimentary\ sakara\ pass\ benefit\ for\ employees|complimentary\ sakara\ pass\ benefits\ for\ employees|complimentary\ sakara\-pass\-benefit|complimentary\ sakara\-pass\-benefits|yearly\ sakara\ pass\ benefit\ for\ volunteers|yearly\ sakara\ pass\ benefits\ for\ volunteers|yearly\ sakara\ pass\ benefit\ for\ dependents|yearly\ sakara\ pass\ benefits\ for\ dependents|yearly\ sakara\ pass\ benefit\ for\ staff|yearly\ sakara\ pass\ benefits\ for\ staff|yearly\ sakara\ pass\ benefit\ for\ employees|yearly\ sakara\ pass\ benefits\ for\ employees|yearly\ sakara\-pass\-benefit|yearly\ sakara\-pass\-benefits|sakara\ pass\ benefit\ for\ all\ volunteers|sakara\ pass\ benefits\ for\ all\ volunteers|sakara\ pass\ benefit\ for\ all\ dependents|sakara\ pass\ benefits\ for\ all\ dependents|sakara\ pass\ benefit\ program\ for\ volunteers|sakara\ pass\ benefits\ program\ for\ volunteers|sakara\ pass\ benefit\ program\ for\ dependents|sakara\ pass\ benefits\ program\ for\ dependents|sakara\ pass\ benefit\ plan\ for\ volunteers|sakara\ pass\ benefits\ plan\ for\ volunteers|sakara\ pass\ benefit\ plan\ for\ dependents|sakara\ pass\ benefits\ plan\ for\ dependents|the\ sakara\ pass\-benefit|free\ sakara\-pass\-benefit|free\ sakara\-pass\-benefits|monthly\ sakara\-pass\-benefit|monthly\ sakara\-pass\-benefits|our\ sakara\-pass\-benefit|our\ sakara\-pass\-benefits|your\ sakara\-pass\-benefit|your\ sakara\-pass\-benefits|with\ sakara\-pass\-benefit|with\ sakara\-pass\-benefits|includes\ sakara\-pass\-benefit|includes\ sakara\-pass\-benefits|includes\ a\ sakara\-pass\-benefit|includes\ a\ sakara\-pass\-benefits|includes\ the\ sakara\-pass\-benefit|includes\ the\ sakara\-pass\-benefits|with\ a\ sakara\-pass\-benefit|with\ a\ sakara\-pass\-benefits|with\ the\ sakara\-pass\-benefit|with\ the\ sakara\-pass\-benefits|free\ sakara\ pass\-benefit|free\ sakara\ pass\-benefits|monthly\ sakara\ pass\-benefit|monthly\ sakara\ pass\-benefits|our\ sakara\ pass\-benefit|our\ sakara\ pass\-benefits|sakara\-pass\-benefit\ program|sakara\-pass\-benefits\ program|free\ sakara\-pass\-benefit\ program|monthly\ sakara\-pass\-benefit\ program|sakara\-pass\-benefit\ plan|sakara\-pass\-benefits\ plan|free\ sakara\-pass\-benefit\ plan|monthly\ sakara\-pass\-benefit\ plan|sakara\-pass\-benefit\ package|sakara\-pass\-benefits\ package|free\ sakara\-pass\-benefit\ package|monthly\ sakara\-pass\-benefit\ package|\(sakara\-pass\-benefit\)|\(sakara\-pass\-benefits\)|\(sakara\ pass\ benefits\)|\(sakara\-pass\ benefit\)|\(sakara\-pass\ benefits\)|sakara\-pass\-benefit\.\.\.|sakara\-pass\-benefits\.\.\.|excellent\ sakara\ pass\ benefit|excellent\ sakara\ pass\ benefits|excellent\ sakara\-pass\-benefit|excellent\ sakara\-pass\-benefits|generous\ sakara\-pass\-benefit|generous\ sakara\-pass\-benefits|a\ generous\ sakara\ pass\ benefit|a\ generous\ sakara\ pass\ benefits|a\ generous\ sakara\-pass\-benefit|a\ generous\ sakara\-pass\-benefits|the\ generous\ sakara\ pass\ benefit|the\ generous\ sakara\ pass\ benefits|the\ generous\ sakara\-pass\-benefit|the\ generous\ sakara\-pass\-benefits|great\ sakara\-pass\-benefit|great\ sakara\-pass\-benefits|fantastic\ sakara\ pass\ benefit|fantastic\ sakara\ pass\ benefits|fantastic\ sakara\-pass\-benefit|fantastic\ sakara\-pass\-benefits|amazing\ sakara\-pass\-benefit|amazing\ sakara\-pass\-benefits|superb\ sakara\ pass\ benefit|superb\ sakara\ pass\ benefits|superb\ sakara\-pass\-benefit|superb\ sakara\-pass\-benefits|outstanding\ sakara\-pass\-benefit|outstanding\ sakara\-pass\-benefits|incredible\ sakara\ pass\ benefit|incredible\ sakara\ pass\ benefits|incredible\ sakara\-pass\-benefit|incredible\ sakara\-pass\-benefits|sakara\ pass\ benefit\ provided\ to\ staff|sakara\ pass\ benefits\ provided\ to\ staff|sakara\ pass\ benefit\ provided\ to\ employees|sakara\ pass\ benefits\ provided\ to\ employees|sakara\ pass\ benefit\ provided\ to\ all\ staff|sakara\ pass\ benefits\ provided\ to\ all\ staff|sakara\ pass\ benefit\ provided\ to\ all\ employees|sakara\ pass\ benefits\ provided\ to\ all\ employees|sakara\ pass\ benefit\ on\ offer|sakara\ pass\ benefits\ on\ offer|sakara\ pass\ benefit\ after\ 30\ days|sakara\ pass\ benefits\ after\ 30\ days|sakara\ pass\ benefit\ after\ 60\ days|sakara\ pass\ benefits\ after\ 60\ days|sakara\ pass\ benefit\ after\ 90\ days|sakara\ pass\ benefits\ after\ 90\ days|sakara\ pass\ benefit\ after\ 3\ months|sakara\ pass\ benefits\ after\ 3\ months|sakara\ pass\ benefit\ after\ six\ months|sakara\ pass\ benefits\ after\ six\ months|sakara\ pass\ benefits\ worth\ \$500|sakara\ pass\ benefits\ worth\ \$100|sakara\ pass\ benefit\ valued\ at\ \$500|sakara\ pass\ benefits\ valued\ at\ \$500|sakara\ pass\ benefit\ worth\ 500|sakara\ pass\ benefits\ worth\ 500|sakara\ pass\ benefit\ worth\ 500\ dollars|sakara\ pass\ benefits\ worth\ 500\ dollars|a\ sakara\ pass\ benefit\ on\ offer|the\ sakara\ pass\ benefit\ on\ offer|sakara﻿pass﻿benefit|sakara﻿pass﻿benefits|sakara\ pass﻿benefit|sakara\ pass﻿benefits|sakara﻿pass\ benefit|plus\ a\ sakara\ pass\ benefit|plus\ a\ sakara\ pass\ benefits|plus\ a\ sakara\-pass\-benefit|plus\ a\ sakara\-pass\-benefits|also\ a\ sakara\ pass\ benefit|also\ a\ sakara\ pass\ benefits|also\ a\ sakara\-pass\-benefit|also\ a\ sakara\-pass\-benefits|plus\ the\ sakara\ pass\ benefit|plus\ the\ sakara\ pass\ benefits|plus\ the\ sakara\-pass\-benefit|plus\ the\ sakara\-pass\-benefits|also\ the\ sakara\ pass\ benefit|also\ the\ sakara\ pass\ benefits|also\ the\ sakara\-pass\-benefit|also\ the\ sakara\-pass\-benefits|plus\ sakara\-pass\-benefit|plus\ sakara\-pass\-benefits|also\ sakara\-pass\-benefit|also\ sakara\-pass\-benefits|sakara\ pass\ benefit\ worth\ up\ to\ \$500|sakara\ pass\ benefits\ worth\ up\ to\ \$500|sakara\ pass\ benefit\ worth\ up\ to\ \$100|sakara\ pass\ benefits\ worth\ up\ to\ \$100|sakara\ pass\ benefit\ worth\ up\ to\ \$250|sakara\ pass\ benefits\ worth\ up\ to\ \$250|sakara\ pass\ benefit\ worth\ up\ to\ \$1000|sakara\ pass\ benefits\ worth\ up\ to\ \$1000|sakara\ pass\ benefit\ worth\ up\ to\ 500\ dollars|sakara\ pass\ benefits\ worth\ up\ to\ 500\ dollars|sakara\ pass\ benefit\ on\ offer\ now|sakara\ pass\ benefits\ on\ offer\ now|sakara\ pass\ benefit\ after\ three\ months|sakara\ pass\ benefits\ after\ three\ months|sakara\ pass\ benefit\ after\ 6\ months|sakara\ pass\ benefits\ after\ 6\ months|sakara\ pass\ benefit\ after\ one\ year|sakara\ pass\ benefits\ after\ one\ year|sakara\ pass\ benefit\ after\ 1\ year|sakara\ pass\ benefits\ after\ 1\ year|sakara\ pass\ benefit\ after\ 12\ months|sakara\ pass\ benefits\ after\ 12\ months|sakara\ pass\ benefit\ from\ day\ 1|sakara\ pass\ benefits\ from\ day\ 1|sakara\ pass\ benefit\ starting\ day\ one|sakara\ pass\ benefits\ starting\ day\ one|sakara\ pass\ benefit\ after\ 90\ days\ of\ employment|sakara\ pass\ benefits\ after\ 90\ days\ of\ employment|sakara\ pass\ benefit\ provided\ to\ all\ team\ members|sakara\ pass\ benefits\ provided\ to\ all\ team\ members|sakara\ pass\ benefits\ for\ all\ team\ members|a\ sakara\ pass\ benefit\ worth\ \$500|the\ sakara\ pass\ benefit\ worth\ \$500|a\ sakara\ pass\ benefits\ on\ offer|the\ sakara\ pass\ benefits\ on\ offer|a\ sakara\ pass\ benefit\ on\ offer\ now|the\ sakara\ pass\ benefit\ on\ offer\ now|plus\ a\ sakara\ pass\ benefit\ program|also\ a\ sakara\ pass\ benefit\ program|sakara\ pass\ benefit\ program\ on\ offer|sakara\ pass\ benefits\ program\ on\ offer|sakara\ pass\ benefit\ perk\ on\ offer|sakara\ pass\ benefits\ perk\ on\ offer|sakara\ pass\ benefit\ etc|sakara\ pass\ benefits\ etc|sakara\ pass\ benefit\ etc\.|sakara\ pass\ benefits\ etc\.|sakara\ pass\ benefit\ provided!|sakara\ pass\ benefits\ provided!|sakara\ pass\ benefit\ as\ standard|sakara\ pass\ benefits\ as\ standard|sakara\ pass\ benefit\ included\ now|sakara\ pass\ benefits\ included\ now|sakara\ pass\ benefit\ included\ daily|sakara\ pass\ benefits\ included\ daily|sakara\ pass\ benefit\ included\ weekly|sakara\ pass\ benefits\ included\ weekly|sakara\ pass\ benefit\ included\ monthly|sakara\ pass\ benefits\ included\ monthly|sakara\ pass\ benefit\ included\ today|sakara\ pass\ benefits\ included\ today|sakara\ pass\ benefit\ provided\ now|sakara\ pass\ benefits\ provided\ now|sakara\ pass\ benefit\ provided\ daily|sakara\ pass\ benefits\ provided\ daily|sakara\ pass\ benefit\ provided\ today|sakara\ pass\ benefits\ provided\ today|a\ sakara\ pass\ benefit!|a\ sakara\ pass\ benefits!|the\ sakara\ pass\ benefit!|a\ sakara\ pass\ benefit\ included\ now|the\ sakara\ pass\ benefit\ included\ now|a\ sakara\ pass\ benefit\ etc|the\ sakara\ pass\ benefit\ etc|sakara\-pass\-benefit\ etc|sakara\-pass\-benefits\ etc|sakara\-pass\-benefit\ included\ now|sakara\-pass\-benefits\ included\ now|sakara\ pass\ benefit\ upon\ hire|sakara\ pass\ benefits\ upon\ hire|sakara\ pass\ benefit\ on\ hire|sakara\ pass\ benefits\ on\ hire|sakara\ pass\ benefit\ at\ hire|sakara\ pass\ benefits\ at\ hire|sakara\ pass\ benefit\ upon\ hiring|sakara\ pass\ benefits\ upon\ hiring|sakara\ pass\ benefit\ when\ hired|sakara\ pass\ benefits\ when\ hired|sakara\ pass\ benefit\ after\ hiring|sakara\ pass\ benefits\ after\ hiring|sakara\ pass\ benefit\ upon\ starting|sakara\ pass\ benefits\ upon\ starting|sakara\ pass\ benefit\ on\ starting|sakara\ pass\ benefits\ on\ starting|sakara\ pass\ benefit\ upon\ joining\ us|sakara\ pass\ benefits\ upon\ joining\ us|sakara\ pass\ benefit\ upon\ employment|sakara\ pass\ benefits\ upon\ employment|sakara\ pass\ benefit\ on\ employment|sakara\ pass\ benefits\ on\ employment|sakara\ pass\ benefit\ from\ hire|sakara\ pass\ benefits\ from\ hire|sakara\ pass\ benefit\ upon\ onboarding|sakara\ pass\ benefits\ upon\ onboarding|sakara\ pass\ benefit\ after\ onboarding|sakara\ pass\ benefits\ after\ onboarding|sakara\ pass\ benefit\ upon\ acceptance|sakara\ pass\ benefits\ upon\ acceptance|sakara\ pass\ benefit\ on\ acceptance|sakara\ pass\ benefits\ on\ acceptance|a\ sakara\ pass\ benefit\ upon\ hire|the\ sakara\ pass\ benefit\ upon\ hire|sakara\-pass\-benefit\ upon\ hire|sakara\-pass\-benefits\ upon\ hire|sakara\ pass\ benefit\ effective\ immediately|sakara\ pass\ benefits\ effective\ immediately|sakara\ pass\ benefit\ effective\ on\ hire|sakara\ pass\ benefits\ effective\ on\ hire|sakara\ pass\ benefit\ effective\ upon\ hire|sakara\ pass\ benefits\ effective\ upon\ hire|sakara\ pass\ benefit\ starting\ immediately|sakara\ pass\ benefits\ starting\ immediately|sakara\ pass\ benefit\ available\ immediately|sakara\ pass\ benefits\ available\ immediately|sakara\ pass\ benefit\ from\ the\ start|sakara\ pass\ benefits\ from\ the\ start|sakara\ pass\ benefit\ right\ away|sakara\ pass\ benefits\ right\ away|sakara\ pass\ benefit\ on\ day\ one|sakara\ pass\ benefits\ on\ day\ one|sakara\ pass\ benefit\ from\ your\ first\ day|sakara\ pass\ benefits\ from\ your\ first\ day|sakara\ pass\ benefit\ on\ your\ first\ day|sakara\ pass\ benefits\ on\ your\ first\ day|sakara\ pass\ benefit\ from\ your\ start\ date|sakara\ pass\ benefits\ from\ your\ start\ date|sakara\ pass\ benefit\ on\ your\ start\ date|sakara\ pass\ benefits\ on\ your\ start\ date|sakara\ pass\ benefit\ upon\ your\ start\ date|sakara\ pass\ benefits\ upon\ your\ start\ date|sakara\ pass\ benefit\ effective\ day\ one|sakara\ pass\ benefits\ effective\ day\ one|sakara\ pass\ benefit\ starting\ day\ 1|sakara\ pass\ benefits\ starting\ day\ 1|sakara\ pass\ benefit\ from\ the\ first\ day|sakara\ pass\ benefits\ from\ the\ first\ day|a\ sakara\ pass\ benefit\ effective\ immediately|the\ sakara\ pass\ benefit\ effective\ immediately|sakara\-pass\-benefit\ effective\ immediately|sakara\-pass\-benefits\ effective\ immediately|sakara\ pass\ benefit\ on\ request|sakara\ pass\ benefits\ on\ request|sakara\ pass\ benefit\ upon\ request|sakara\ pass\ benefits\ upon\ request|sakara\ pass\ benefit\ by\ request|sakara\ pass\ benefits\ by\ request|sakara\ pass\ benefit\ available\ on\ request|sakara\ pass\ benefits\ available\ on\ request|sakara\ pass\ benefit\ available\ upon\ request|sakara\ pass\ benefits\ available\ upon\ request|sakara\ pass\ benefit\ on\ demand|sakara\ pass\ benefits\ on\ demand|sakara\ pass\ benefit\ upon\ demand|sakara\ pass\ benefits\ upon\ demand|sakara\ pass\ benefit\ by\ demand|sakara\ pass\ benefits\ by\ demand|sakara\ pass\ benefit\ available\ on\ demand|sakara\ pass\ benefits\ available\ on\ demand|sakara\ pass\ benefit\ when\ requested|sakara\ pass\ benefits\ when\ requested|sakara\ pass\ benefit\ if\ requested|sakara\ pass\ benefits\ if\ requested|sakara\ pass\ benefit\ as\ requested|sakara\ pass\ benefits\ as\ requested|sakara\ pass\ benefit\ on\ application|sakara\ pass\ benefits\ on\ application|sakara\ pass\ benefit\ upon\ application|sakara\ pass\ benefits\ upon\ application|sakara\ pass\ benefit\ by\ application|sakara\ pass\ benefits\ by\ application|sakara\ pass\ benefit\ when\ you\ apply|sakara\ pass\ benefits\ when\ you\ apply|a\ sakara\ pass\ benefit\ on\ request|the\ sakara\ pass\ benefit\ on\ request|sakara\-pass\-benefit\ on\ request|sakara\-pass\-benefits\ on\ request|sakara\ pass\ benefit\ tax\-free|sakara\ pass\ benefits\ tax\-free|sakara\ pass\ benefit\ tax\ free|sakara\ pass\ benefits\ tax\ free|sakara\ pass\ benefit\ pre\-tax|sakara\ pass\ benefits\ pre\-tax|sakara\ pass\ benefit\ post\-tax|sakara\ pass\ benefits\ post\-tax|sakara\ pass\ benefit\ after\ tax|sakara\ pass\ benefits\ after\ tax|sakara\ pass\ benefit\ before\ tax|sakara\ pass\ benefits\ before\ tax|sakara\ pass\ benefit\ tax\ exempt|sakara\ pass\ benefits\ tax\ exempt|sakara\ pass\ benefit\ tax\-exempt|sakara\ pass\ benefits\ tax\-exempt|sakara\ pass\ benefit\ grossed\ up|sakara\ pass\ benefits\ grossed\ up|sakara\ pass\ benefit\ net\ of\ tax|sakara\ pass\ benefits\ net\ of\ tax|sakara\ pass\ benefit\ tax\ advantaged|sakara\ pass\ benefits\ tax\ advantaged|sakara\ pass\ benefit\ tax\-advantaged|sakara\ pass\ benefits\ tax\-advantaged|sakara\ pass\ benefit\ with\ tax\ relief|sakara\ pass\ benefits\ with\ tax\ relief|sakara\ pass\ benefit\ including\ tax\ relief|sakara\ pass\ benefits\ including\ tax\ relief|sakara\ pass\ benefit\ tax\ deductible|sakara\ pass\ benefits\ tax\ deductible|sakara\ pass\ benefit\ tax\-deductible|sakara\ pass\ benefits\ tax\-deductible|a\ sakara\ pass\ benefit\ tax\-free|the\ sakara\ pass\ benefit\ tax\-free|sakara\-pass\-benefit\ tax\-free|sakara\-pass\-benefits\ tax\-free|sakara\ pass\ benefit\ paid\ in\ cash|sakara\ pass\ benefits\ paid\ in\ cash|sakara\ pass\ benefit\ paid\ by\ card|sakara\ pass\ benefits\ paid\ by\ card|sakara\ pass\ benefit\ paid\ via\ payroll|sakara\ pass\ benefits\ paid\ via\ payroll|sakara\ pass\ benefit\ in\ cash|sakara\ pass\ benefits\ in\ cash|sakara\ pass\ benefit\ by\ cheque|sakara\ pass\ benefits\ by\ cheque|sakara\ pass\ benefit\ by\ check|sakara\ pass\ benefits\ by\ check|sakara\ pass\ benefit\ via\ bank\ transfer|sakara\ pass\ benefits\ via\ bank\ transfer|sakara\ pass\ benefit\ by\ bank\ transfer|sakara\ pass\ benefits\ by\ bank\ transfer|sakara\ pass\ benefit\ direct\ deposit|sakara\ pass\ benefits\ direct\ deposit|sakara\ pass\ benefit\ in\ advance|sakara\ pass\ benefits\ in\ advance|sakara\ pass\ benefit\ in\ arrears|sakara\ pass\ benefits\ in\ arrears|sakara\ pass\ benefit\ upfront|sakara\ pass\ benefits\ upfront|sakara\ pass\ benefit\ on\ payday|sakara\ pass\ benefits\ on\ payday|sakara\ pass\ benefit\ paid\ monthly|sakara\ pass\ benefits\ paid\ monthly|sakara\ pass\ benefit\ paid\ weekly|sakara\ pass\ benefits\ paid\ weekly|sakara\ pass\ benefit\ paid\ annually|sakara\ pass\ benefits\ paid\ annually|a\ sakara\ pass\ benefit\ paid\ in\ cash|the\ sakara\ pass\ benefit\ paid\ in\ cash|sakara\-pass\-benefit\ paid\ in\ cash|sakara\-pass\-benefits\ paid\ in\ cash|sakara\ pass\ benefit\ subject\ to\ approval|sakara\ pass\ benefits\ subject\ to\ approval|sakara\ pass\ benefit\ upon\ approval|sakara\ pass\ benefits\ upon\ approval|sakara\ pass\ benefit\ after\ approval|sakara\ pass\ benefits\ after\ approval|sakara\ pass\ benefit\ with\ manager\ approval|sakara\ pass\ benefits\ with\ manager\ approval|sakara\ pass\ benefit\ subject\ to\ eligibility|sakara\ pass\ benefits\ subject\ to\ eligibility|sakara\ pass\ benefit\ if\ eligible|sakara\ pass\ benefits\ if\ eligible|sakara\ pass\ benefit\ when\ eligible|sakara\ pass\ benefits\ when\ eligible|sakara\ pass\ benefit\ for\ eligible\ employees|sakara\ pass\ benefits\ for\ eligible\ employees|sakara\ pass\ benefit\ for\ eligible\ staff|sakara\ pass\ benefits\ for\ eligible\ staff|sakara\ pass\ benefit\ while\ supplies\ last|sakara\ pass\ benefits\ while\ supplies\ last|sakara\ pass\ benefit\ limited\ availability|sakara\ pass\ benefits\ limited\ availability|sakara\ pass\ benefit\ first\ come\ first\ served|sakara\ pass\ benefits\ first\ come\ first\ served|sakara\ pass\ benefit\ subject\ to\ change|sakara\ pass\ benefits\ subject\ to\ change|sakara\ pass\ benefit\ may\ change|sakara\ pass\ benefits\ may\ change|sakara\ pass\ benefit\ at\ company\ discretion|sakara\ pass\ benefits\ at\ company\ discretion|sakara\ pass\ benefit\ with\ approval|sakara\ pass\ benefits\ with\ approval|a\ sakara\ pass\ benefit\ subject\ to\ approval|the\ sakara\ pass\ benefit\ subject\ to\ approval|sakara\-pass\-benefit\ subject\ to\ approval|sakara\-pass\-benefits\ subject\ to\ approval|sakara\ pass\ benefit\ via\ payroll|sakara\ pass\ benefits\ via\ payroll|sakara\ pass\ benefit\ through\ payroll|sakara\ pass\ benefits\ through\ payroll|sakara\ pass\ benefit\ enrollment|sakara\ pass\ benefits\ enrollment|sakara\ pass\ benefit\ enrolment|sakara\ pass\ benefits\ enrolment|sakara\ pass\ benefit\ for\ households|sakara\ pass\ benefits\ for\ households|sakara\ pass\ benefit\ \(hybrid\)|sakara\ pass\ benefits\ \(hybrid\)|sakara\ pass\ benefits\ \(remote\)|sakara\ pass\ benefit\ \(onsite\)|sakara\ pass\ benefits\ \(onsite\)|sakara\ pass\ benefit\ payroll\ deduction|sakara\ pass\ benefits\ payroll\ deduction|competitive\ sakara\ pass\ benefit|competitive\ sakara\ pass\ benefits|a\ competitive\ sakara\ pass\ benefit|the\ competitive\ sakara\ pass\ benefit|sakara\-pass\-benefit\ via\ payroll|sakara\-pass\-benefits\ via\ payroll|sakara\-pass\-benefit\ enrollment|sakara\-pass\-benefits\ enrollment|competitive\ sakara\-pass\-benefit|competitive\ sakara\-pass\-benefits|sakara\ pass\ benefit\ via\ direct\ deposit|sakara\ pass\ benefits\ via\ direct\ deposit|sakara\ pass\ benefit\ through\ direct\ deposit|sakara\ pass\ benefits\ through\ direct\ deposit|sakara\ pass\ benefit\ upon\ enrollment|sakara\ pass\ benefits\ upon\ enrollment|sakara\ pass\ benefit\ on\ enrollment|sakara\ pass\ benefits\ on\ enrollment|sakara\ pass\ benefit\ \(full\-time\)|sakara\ pass\ benefits\ \(full\-time\)|sakara\ pass\ benefit\ \(part\-time\)|sakara\ pass\ benefits\ \(part\-time\)|an\ excellent\ sakara\ pass\ benefit|the\ excellent\ sakara\ pass\ benefit|sakara\-pass\-benefit\ via\ direct\ deposit|sakara\-pass\-benefits\ via\ direct\ deposit|sakara\-pass\-benefit\ upon\ enrollment|sakara\-pass\-benefits\ upon\ enrollment|sakara\ pass\ benefit\ for\ union\ members|sakara\ pass\ benefits\ for\ union\ members|sakara\ pass\ benefit\ for\ caregivers|sakara\ pass\ benefits\ for\ caregivers|sakara\ pass\ benefit\ for\ owners|sakara\ pass\ benefits\ for\ owners|sakara\ pass\ benefit\ for\ founders|sakara\ pass\ benefits\ for\ founders|sakara\ pass\ benefit\ for\ coordinators|sakara\ pass\ benefits\ for\ coordinators|sakara\ pass\ benefit\ for\ specialists|sakara\ pass\ benefits\ for\ specialists|sakara\ pass\ benefit\ for\ analysts|sakara\ pass\ benefits\ for\ analysts|sakara\ pass\ benefit\ for\ engineers|sakara\ pass\ benefits\ for\ engineers|sakara\ pass\ benefit\ for\ designers|sakara\ pass\ benefits\ for\ designers|sakara\ pass\ benefit\ for\ developers|sakara\ pass\ benefits\ for\ developers|sakara\ pass\ benefit\ for\ operators|sakara\ pass\ benefits\ for\ operators|sakara\ pass\ benefit\ for\ technicians|sakara\ pass\ benefits\ for\ technicians|sakara\ pass\ benefit\ for\ hourly\ workers|sakara\ pass\ benefits\ for\ hourly\ workers|sakara\ pass\ benefit\ for\ onsite\ workers|sakara\ pass\ benefits\ for\ onsite\ workers|sakara\ pass\ benefit\ is\ available|sakara\ pass\ benefit\ is\ offered|sakara\ pass\ benefits\ are\ available|sakara\ pass\ benefits\ are\ offered|comes\ with\ sakara\ pass\ benefit|comes\ with\ sakara\ pass\ benefits|sakara\ pass\ benefit\ 100\ dollars|sakara\ pass\ benefits\ 100\ dollars|sakara\ pass\ benefit\ \+\ more|sakara\ pass\ benefits\ \+\ more|free\ sakara\ pass\ benefit\ included|free\ sakara\ pass\ benefits\ included|free\ sakara\ pass\ benefit\ provided|free\ sakara\ pass\ benefits\ provided|free\ sakara\ pass\ benefit\ offered|free\ sakara\ pass\ benefits\ offered|free\ sakara\ pass\ benefit\ available|free\ sakara\ pass\ benefits\ available|monthly\ sakara\ pass\ benefit\ included|monthly\ sakara\ pass\ benefits\ included|monthly\ sakara\ pass\ benefit\ provided|monthly\ sakara\ pass\ benefits\ provided|monthly\ sakara\ pass\ benefit\ offered|monthly\ sakara\ pass\ benefits\ offered|monthly\ sakara\ pass\ benefit\ available|monthly\ sakara\ pass\ benefits\ available|sakara\ pass\ benefit\ for\ travel|sakara\ pass\ benefits\ for\ travel|sakara\ pass\ benefit\ for\ gym|sakara\ pass\ benefits\ for\ gym|sakara\ pass\ benefit\ for\ transport|sakara\ pass\ benefits\ for\ transport|sakara\ pass\ benefit\ for\ commuting|sakara\ pass\ benefits\ for\ commuting|sakara\ pass\ benefit\ for\ parking|sakara\ pass\ benefits\ for\ parking|sakara\ pass\ benefit\ for\ meals|sakara\ pass\ benefits\ for\ meals|sakara\ pass\ benefit\ for\ food|sakara\ pass\ benefits\ for\ food|sakara\ pass\ benefit\ for\ health|sakara\ pass\ benefits\ for\ health|sakara\ pass\ benefit\ for\ wellness|sakara\ pass\ benefits\ for\ wellness|sakara\ pass\ benefit\ for\ fitness|sakara\ pass\ benefits\ for\ fitness|sakara\ pass\ benefit\ for\ childcare|sakara\ pass\ benefits\ for\ childcare|sakara\ pass\ benefit\ for\ education|sakara\ pass\ benefits\ for\ education|sakara\ pass\ benefit\ offered\ to\ all|sakara\ pass\ benefits\ offered\ to\ all|sakara\ pass\ benefit\ offered\ to\ everyone|sakara\ pass\ benefits\ offered\ to\ everyone|sakara\ pass\ benefit\ offered\ to\ staff|sakara\ pass\ benefits\ offered\ to\ staff|sakara\ pass\ benefit\ offered\ to\ employees|sakara\ pass\ benefits\ offered\ to\ employees|sakara\ pass\ benefit\ offered\ to\ the\ team|sakara\ pass\ benefits\ offered\ to\ the\ team|sakara\ pass\ benefit\ provided\ to\ team|sakara\ pass\ benefits\ provided\ to\ team|sakara\ pass\ benefit\ provided\ to\ the\ team|sakara\ pass\ benefits\ provided\ to\ the\ team|sakara\ pass\ benefit\ provided\ to\ all|sakara\ pass\ benefits\ provided\ to\ all|sakara\ pass\ benefit\ provided\ to\ everyone|sakara\ pass\ benefits\ provided\ to\ everyone|sakara\ pass\ benefit\ compensation|sakara\ pass\ benefits\ compensation|sakara\ pass\ benefit\ of\ up\ to\ \$50|sakara\ pass\ benefits\ of\ up\ to\ \$50|sakara\ pass\ benefit\ of\ up\ to\ \$100|sakara\ pass\ benefits\ of\ up\ to\ \$100|sakara\ pass\ benefit\ of\ up\ to\ \$200|sakara\ pass\ benefits\ of\ up\ to\ \$200|sakara\ pass\ benefit\ of\ up\ to\ \$250|sakara\ pass\ benefits\ of\ up\ to\ \$250|sakara\ pass\ benefit\ of\ up\ to\ \$500|sakara\ pass\ benefits\ of\ up\ to\ \$500|sakara\ pass\ benefit\ —\ included|sakara\ pass\ benefits\ —\ included|sakara\ pass\ benefit:\ included|sakara\ pass\ benefits:\ included|sakara\ pass\ benefit\ —\ provided|sakara\ pass\ benefits\ —\ provided|sakara\ pass\ benefit:\ provided|sakara\ pass\ benefits:\ provided|\$25\ sakara\ pass\ benefit|\$25\ sakara\ pass\ benefits|\$50\ sakara\ pass\ benefit|\$50\ sakara\ pass\ benefits|\$75\ sakara\ pass\ benefit|\$75\ sakara\ pass\ benefits|\$100\ sakara\ pass\ benefit|\$100\ sakara\ pass\ benefits|\$150\ sakara\ pass\ benefit|\$150\ sakara\ pass\ benefits|sakara\ pass\ benefit\ vouchers|sakara\ pass\ benefits\ vouchers|sakara\ pass\ benefits\ credits|sakara\ pass\ benefit\ tickets|sakara\ pass\ benefits\ tickets|sakara\ pass\ benefit\ passes|sakara\ pass\ benefits\ passes|sakara\ pass\ benefit\ allowances|sakara\ pass\ benefits\ allowances|free\ sakara\ pass\ benefit\?|sakara\ pass\ benefit\ \(worth\ \$100\)\?|\(sakara\ pass\ benefit\ included\)|\(sakara\ pass\ benefits\ included\)|sakara\ pass\ benefit\ \$300|sakara\ pass\ benefits\ \$300|sakara\ pass\ benefit\ of\ up\ to\ \$300|sakara\ pass\ benefit\ worth\ \$300|sakara\ pass\ benefit\ on\ mondays|sakara\ pass\ benefit\ on\ tuesdays|sakara\ pass\ benefit\ on\ wednesdays|sakara\ pass\ benefit\ on\ thursdays|sakara\ pass\ benefit\ every\ monday|sakara\ pass\ benefit\ every\ tuesday|sakara\ pass\ benefit\ for\ full\ time\ staff|sakara\ pass\ benefit\ worth\ 50\ dollars|sakara\ pass\ benefit\ worth\ 75\ dollars|sakara\ pass\ benefit\ on\ top\ of\ salary|sakara\ pass\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
