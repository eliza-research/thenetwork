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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jive\ allowance\ benefit|jive\ allowance\ benefit\ program|jive\ allowance\ provided\ benefit|jive\ allowance\ allowance\ benefit|jive\ allowance\ stipend\ benefit|jive\ allowance\ coverage\ benefit|jive\ allowance\ perk\ benefit\ program|jive\ allowance\ access\ benefit\ program|jive\ allowance\ benefit\ provided|employee\ jive\ allowance\ benefit|jive\ allowance\ benefit\ program\ provided|jive\ allowance\ benefits|jive\ allowance\ benefit\ included|jive\ allowance\ benefit\ package|includes\ jive\ allowance\ benefit|free\ jive\ allowance\ benefit|jive\ allowance\ benefit\-program|jive\-allowance\ benefit\-program|jive\ allowance\ benefit\ plan|jive\ allowance\ benefit\ offered|jive\ allowance\ benefits\ program|jive\ allowance\-benefit|jive\-allowance\ benefit|jive\-allowance\-benefit|jive\ allowance\-benefit\ program|jive\ allowance\ benefits\ package|employee\ jive\ allowance\ benefits|jive\ allowance\ benefits\ included|jive\-allowance\ benefits|jive\ allowance\ benefits\ plan|jive\ allowance\ benefits\ offered|includes\ jive\ allowance\ benefits|free\ jive\ allowance\ benefits|a\ jive\ allowance\ benefit|the\ jive\ allowance\ benefit|\(jive\ allowance\ benefit\)|jive\ allowance\ benefit\?|jive\ allowance\ benefit:|jive\ allowance\ benefits\ program\ provided|jive–allowance\ benefit|a\ jive\ allowance\ benefits|the\ jive\ allowance\ benefits|free\ jive\ allowance\ benefits\ program|includes\ jive\ allowance\ benefit\ program|free\ jive\ allowance\ benefit\ program|jive\ allowance\ benefit\ available|jive\ allowance\ benefits\ available|employee\ jive\ allowance\ benefits\ program|our\ jive\ allowance\ benefit|with\ jive\ allowance\ benefit|jive\ allowance–benefit|jive\ allowance\ benefit\ for\ employees|jive\ allowance\ benefits\ for\ employees|jive\ allowance\ benefit\ for\ all\ employees|jive\ allowance\ benefit\ for\ staff|jive\ allowance\ benefits\ for\ staff|jive\ allowance\ benefit\ for\ all\ staff|jive\ allowance\ benefits\ for\ all\ staff|jive—allowance\ benefit|jive\ allowance—benefit|jive—allowance\ benefits|jive\ allowance—benefits|jive–allowance\ benefits|jive\ allowance–benefits|jive\ allowance\-benefits|jive\-allowance\-benefits|jive\ allowance\-benefits\ program|jive\-allowance\ benefits\ program|jive\ allowance\ benefits\ for\ all\ employees|jive\-allowance\ benefit\ program|jive\-allowance\ benefit\ plan|jive\-allowance\ benefits\ plan|jive\ allowance\ benefit\ programs|jive\ allowance\ benefits\ programs|jive\ allowance\ benefits\-program|jive–allowance\ benefit\ program|jive—allowance\ benefit\ program|a\ jive\ allowance\ benefit\ program|the\ jive\ allowance\ benefit\ program|a\ jive\ allowance\ benefits\ program|jive–allowance–benefit|jive–allowance–benefits|jive—allowance—benefit|jive\ allowance\ benefit\ for\ team|jive\ allowance\ benefits\ for\ team|jive\ allowance\ benefit\ for\ the\ team|jive\ allowance\ benefits\ for\ the\ team|including\ jive\ allowance\ benefit|including\ jive\ allowance\ benefits|includes\ a\ jive\ allowance\ benefit|includes\ the\ jive\ allowance\ benefit|including\ a\ jive\ allowance\ benefit|including\ the\ jive\ allowance\ benefit|your\ jive\ allowance\ benefit|jive\ allowance\ benefit\ packages|jive\ allowance\ benefit\ plans|jive\ allowance\ benefits\ packages|jive\ allowance\ benefits\ plans|jive\ allowance\ benefit\ for\ everyone|jive\ allowance\ benefits\ for\ everyone|jive\ allowance\ benefit\ for\ members|jive\ allowance\ benefit\ for\ workers|jive—allowance—benefits|jive\ allowance\ benefit\ for\ team\ members|jive\ allowance\ benefits\ for\ team\ members|jive\ allowance\ benefit\ for\ colleagues|jive\ allowance\ benefits\ for\ colleagues|jive\ allowance\ benefit\ for\ teammates|jive\ allowance\ benefits\ for\ teammates|jive\ allowance\ benefits\ for\ workers|jive\ allowance\ benefit\ for\ all\ workers|jive\ allowance\ benefit\ for\ personnel|jive\ allowance\ benefits\ for\ personnel|jive\ allowance\ benefits\ for\ all\ workers|jive\ allowance\ benefit\ for\ all\ teammates|jive\ allowance\ benefit\ for\ all\ personnel|jive\ allowance\ benefits\ for\ all\ members|jive\ allowance\ benefit\ for\ all\ members|jive\ allowance\ benefit\ program\ for\ employees|jive\ allowance\ benefits\ program\ for\ employees|jive\ allowance\ benefit\ plan\ for\ staff|jive\ allowance\ benefits\ plan\ for\ staff|jive\ allowance\ benefit\ program\ for\ staff|jive\ allowance\ benefit\ plan\ for\ employees|jive\ allowance\ benefits\ program\ for\ staff|jive\ allowance\ benefits\ plan\ for\ employees|jive\ allowance\ benefit\ for\ our\ staff|jive\ allowance\ benefits\ for\ our\ staff|jive\ allowance\ benefit\ for\ our\ team|jive\ allowance\ benefits\ for\ our\ team|jive\ allowance\ benefit\ for\ our\ employees|employee\ jive\ allowance\ benefit\ program|employee\ jive\ allowance\ benefit\ plan|employees\ jive\ allowance\ benefit\ program|staff\ jive\ allowance\ benefit\ program|monthly\ jive\ allowance\ benefit|monthly\ jive\ allowance\ benefits|monthly\ jive\ allowance\ benefit\ program|monthly\ jive\ allowance\ benefits\ program|monthly\ jive\ allowance\ benefit\ plan|monthly\ jive\ allowance\ benefits\ plan|free\ jive\ allowance\ benefit\ plan|free\ jive\ allowance\ benefits\ plan|jive\ allowance\ benefit\ plan\ provided|jive\ allowance\ benefits\ plan\ provided|jive\ allowance\ benefit\ package\ provided|our\ jive\ allowance\ benefits|jive\-allowance\ benefit\ for\ staff|jive\-allowance\ benefits\ for\ staff|jive\-allowance\ benefit\ for\ employees|jive\-allowance\ benefit\ for\ team|jive\-allowance\ benefit\ for\ all\ employees|jive\-allowance\ benefit\ for\ all\ staff|jive\ allowance\ benefit\ for\ contractors|jive\ allowance\ benefits\ for\ contractors|jive\ allowance\ benefit\ scheme|jive\ allowance\ benefits\ scheme|a\ jive\-allowance\-benefit|a\ jive\-allowance\ benefit|a\ jive\ allowance\-benefit|the\ jive\-allowance\-benefit|the\ jive\-allowance\ benefits|the\ jive\ allowance\-benefits|the\ jive\-allowance\-benefits|jive\-allowance\ benefits\ programs|jive\-allowance\-benefits\ programs|jive\ allowance\-benefits\ programs|annual\ jive\ allowance\ benefit|annual\ jive\ allowance\ benefits|annual\ jive\ allowance\ benefit\ program|annual\ jive\ allowance\ benefit\ plan|jive\ allowance\ benefit\ for\ interns|jive\ allowance\ benefits\ for\ interns|jive\ allowance\ benefit\ program\ for\ interns|generous\ jive\ allowance\ benefit|generous\ jive\ allowance\ benefits|jive\ allowance\ benefit\ for\ you|jive\ allowance\ benefits\ for\ you|with\ a\ jive\ allowance\ benefit|with\ a\ jive\ allowance\ benefits|jive\ allowance\ benefit\ program\ for\ team|jive\ allowance\ benefits\ program\ for\ team|jive\ allowance\ benefit\ plan\ for\ team|jive\ allowance\ benefits\ plan\ for\ team|jive\ allowance\ benefit\ program\ for\ the\ team|jive\ allowance\ benefit\ plan\ for\ the\ team|jive\ allowance\ benefit\ program\ for\ our\ team|jive\ allowance\ benefit\ plan\ for\ our\ team|jive\ allowance\ benefit\ package\ for\ team|jive\ allowance\ benefits\ package\ for\ team|jive\ allowance\ benefit\ programs\ for\ team|jive\ allowance\ benefit\ plans\ for\ team|jive\ allowance\ benefit\ for\ new\ hires|jive\ allowance\ benefits\ for\ new\ hires|jive\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ jive\ allowance\ benefit|quarterly\ jive\ allowance\ benefits|quarterly\ jive\ allowance\ benefit\ program|quarterly\ jive\ allowance\ benefit\ plan|jive\ allowances\ benefit|jive\ allowances\ benefits|jive\ allowance\ benefit\ monthly|jive\ allowance\ benefits\ monthly|wellness\ jive\ allowance\ benefit|jive\ allowance\ benefit\.\.\.|jive\ allowance\ benefit\ program\ for\ all\ employees|jive\ allowance\ benefit\ plan\ for\ all\ staff|jive\ allowance\ benefit\ package\ for\ employees|jive\ allowance\ benefit\ program\ for\ contractors|jive\ allowance\ benefit\ scheme\ for\ employees|jive\ allowance\ benefit\ for\ all\ team\ members|jive\ allowance\ benefit\ available\ for\ employees|jive\ allowance\ benefit\ included\ for\ staff|jive\ allowance\ benefit\ stipend|jive\ allowance\ benefit\ of\ \$100|jive\ allowance\ benefits\ program\ for\ all\ employees|jive\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ jive\ allowance\ benefit|free\ monthly\ jive\ allowance\ benefits|monthly\ free\ jive\ allowance\ benefit|free\ weekly\ jive\ allowance\ benefit|free\ annual\ jive\ allowance\ benefit|free\ quarterly\ jive\ allowance\ benefit|weekly\ jive\ allowance\ benefit|weekly\ jive\ allowance\ benefits|daily\ jive\ allowance\ benefit|daily\ jive\ allowance\ benefits|generous\ jive\ allowance\ benefit\ program|generous\ jive\ allowance\ benefits\ program|generous\ jive\ allowance\ benefit\ plan|generous\ jive\ allowance\ benefit\ package|monthly\ jive\ allowance\ benefit\ package|monthly\ jive\ allowance\ benefits\ package|annual\ jive\ allowance\ benefit\ package|quarterly\ jive\ allowance\ benefit\ package|weekly\ jive\ allowance\ benefit\ package|monthly\ jive\ allowance\ stipend\ benefit|jive\ allowance\ benefit\ entitlement|jive\ allowance\ benefits\ entitlement|jive\ allowance\ benefit\ offer|jive\ allowance\ benefits\ offer|jive\ allowance\ benefit\ perk|jive\ allowance\ benefits\ perk|jive\ allowance\ benefit\ available\ for\ staff|jive\ allowance\ benefit\ \(included\)|jive\ allowance\ benefits\ \(included\)|free\ jive\ allowance\ benefit\ for\ staff|free\ jive\ allowance\ benefits\ for\ staff|free\ jive\ allowance\ benefit\ for\ employees|free\ jive\ allowance\ benefits\ for\ employees|free\ jive\ allowance\ benefit\ for\ team|free\ jive\ allowance\ benefit\ for\ all\ staff|free\ jive\ allowance\ benefit\ for\ our\ staff|free\ jive\ allowance\ benefit\ for\ our\ team|our\ jive\ allowance\ benefit\ program|our\ jive\ allowance\ benefits\ program|our\ jive\ allowance\ benefit\ plan|our\ jive\ allowance\ benefits\ plan|our\ jive\ allowance\ benefit\ package|our\ jive\ allowance\ benefits\ package|your\ jive\ allowance\ benefit\ program|your\ jive\ allowance\ benefit\ plan|jive\ allowance\ benefit\ for\ remote\ staff|jive\ allowance\ benefits\ for\ remote\ staff|jive\ allowance\ benefit\ for\ remote\ employees|jive\ allowance\ benefits\ for\ remote\ employees|jive\ allowance\ benefit\ for\ remote\ team|jive\ allowance\ benefit\ for\ remote\ workers|jive\ allowance\ benefit\ for\ remote\ team\ members|remote\ jive\ allowance\ benefit|remote\ jive\ allowance\ benefits|remote\ jive\ allowance\ benefit\ program|jive\ allowance\ benefit\ for\ hybrid\ staff|jive\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ jive\ allowance\ benefit|jive\ allowance\ benefit\ for\ on\-site\ staff|staff\ jive\ allowance\ benefit|staff\ jive\ allowance\ benefits|jive\ allowance\ benefit\ schemes|jive\ allowance\ benefits\ schemes|jive\ allowance\ benefit\ of\ \$50|jive\ allowance\ benefits\ of\ \$50|jive\ allowance\ benefit\ of\ \$25|jive\ allowance\ benefit\ of\ \$200|monthly\ free\ jive\ allowance\ benefits|free\ monthly\ jive\ allowance\ benefit\ program|with\ jive\ allowance\ benefits|with\ the\ jive\ allowance\ benefit|with\ the\ jive\ allowance\ benefits|our\ jive\ allowance\ benefit\ for\ staff|our\ jive\ allowance\ benefits\ for\ staff|our\ jive\ allowance\ benefit\ for\ employees|our\ jive\ allowance\ benefit\ for\ team|your\ jive\ allowance\ benefit\ for\ staff|jive\ allowance\ benefits\ provided|jive\ allowance\ benefit\ provided\ for\ staff|weekly\ jive\ allowance\ benefit\ program|weekly\ jive\ allowance\ benefits\ program|weekly\ jive\ allowance\ benefit\ plan|daily\ jive\ allowance\ benefit\ program|jive\ allowance\ benefit\ for\ part\-timers|jive\ allowance\ benefits\ for\ part\-timers|jive\ allowance\ benefit\ for\ part\-time\ staff|jive\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ jive\ allowance\ benefit|complimentary\ jive\ allowance\ benefits|jive\ allowance\ benefit\ for\ vendors|jive\ allowance\ benefits\ for\ vendors|jive\ allowance\ benefit\ onsite|jive\ allowance\ benefits\ onsite|jive\ allowance\ benefit\ on\-site|jive\ allowance\ benefit\ for\ seasonal\ staff|jive\ allowance\ benefits\ for\ seasonal\ staff|jive\ allowance\ benefit\ for\ temporary\ staff|jive\ allowance\ benefits\ for\ temporary\ staff|jive\ allowance\ benefit\ for\ contract\ staff|jive\ allowance\ benefits\ for\ contract\ staff|jive\ allowance\ benefits\ for\ on\-site\ staff|jive\ allowance\ benefits\ for\ on\-site\ employees|jive\ allowance\ benefits\ for\ hybrid\ staff|jive\ allowance\ benefits\ for\ hybrid\ employees|jive\ allowance\ benefit\ for\ hybrid\ team|jive\ allowance\ benefits\ for\ hybrid\ team|jive\ allowance\ benefits\ for\ remote\ workers|jive\ allowance\ benefit\ for\ on\-site\ team|jive\ allowance\ benefits\ for\ on\-site\ team|jive\ allowance\ benefit\ for\ on\-site\ workers|jive\ allowance\ benefits\ for\ on\-site\ workers|jive\ allowance\ benefit\ included\ for\ everyone|jive\ allowance\ benefits\ included\ for\ everyone|jive\ allowance\ benefit\ \(free\)|jive\ allowance\ benefits\ \(free\)|jive\ allowance\ benefit\ for\ seasonal\ employees|jive\ allowance\ benefit\ for\ temporary\ employees|seasonal\ jive\ allowance\ benefit|temporary\ jive\ allowance\ benefit|jive\ allowance\ benefit\ for\ seasonal\ workers|jive\ allowance\ benefits\ for\ seasonal\ workers|jive\ allowance\ benefit\ for\ contract\ workers|jive\ allowance\ benefits\ for\ contract\ workers|jive\ allowance\ benefit\ for\ hybrid\ workers|jive\ allowance\ benefits\ for\ hybrid\ workers|jive\ allowance\ benefit\ options|jive\ allowance\ benefits\ options|jive\ allowance\ benefit\ option|jive\ allowance\ benefit\ for\ volunteers|jive\ allowance\ benefits\ for\ volunteers|jive\ allowance\ benefits\?|jive\ allowance\ benefits:|jive\ allowance\ benefits\.|jive\ allowance\ benefits!|jive\ allowance\ benefits\)|jive\ allowance\ benefit\ included\ for\ all|employees\ jive\ allowance\ benefit|employees\ jive\ allowance\ benefits|a\ jive\ allowance\ benefit\ for\ employees|a\ jive\ allowance\ benefit\ for\ staff|the\ jive\ allowance\ benefit\ for\ employees|the\ jive\ allowance\ benefit\ for\ staff|jive\ allowance\ benefit\ for\ the\ whole\ team|jive\ allowance\ benefits\ for\ the\ whole\ team|jive\ allowance\ benefit\ for\ everybody|jive\ allowance\ benefits\ for\ everybody|paid\ jive\ allowance\ benefit|paid\ jive\ allowance\ benefits|jive\ allowance\ benefit\ reimbursement|jive\ allowance\ benefits\ reimbursement|jive\ allowance\ benefit\ for\ new\ staff|jive\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ jive\ allowance\ benefit|includes\ generous\ jive\ allowance\ benefit|jive\ allowance\ benefit\ for\ new\ employees|jive\ allowance\ benefits\ for\ new\ employees|jive\ allowance\ benefit\ for\ all|jive\ allowance\ benefits\ for\ all|jive\ allowance\ benefit\ for\ the\ staff|jive\ allowance\ benefits\ for\ the\ staff|jive\ allowance\ benefit\ for\ the\ employees|jive\ allowance\ benefits\ for\ the\ employees|jive\ allowance\ benefit\ for\ people|jive\ allowance\ benefits\ for\ people|jive\ allowance\ benefit\ for\ the\ office|jive\ allowance\ benefits\ for\ the\ office|offers\ jive\ allowance\ benefit|offers\ jive\ allowance\ benefits|jive\ allowance\ benefit\ at\ no\ cost|jive\ allowance\ benefits\ at\ no\ cost|jive\ allowance\ benefit\ annually|jive\ allowance\ benefits\ annually|jive\ allowance\ benefit\ yearly|jive\ allowance\ benefits\ yearly|jive\ allowance\ benefit\ for\ staff\ members|jive\ allowance\ benefits\ for\ staff\ members|jive\ allowance\ benefit\ of\ \$75|jive\ allowance\ benefit\ of\ \$150|jive\ allowance\ benefit\ of\ \$1000|yearly\ jive\ allowance\ benefit|yearly\ jive\ allowance\ benefits|we\ offer\ a\ jive\ allowance\ benefit|we\ offer\ jive\ allowance\ benefit|jive\ allowance\ benefit\ applies|jive\ allowance\ benefits\ apply|jive\ allowance\ benefit\ eligibility|jive\ allowance\ benefits\ eligibility|jive\ allowance\ benefit\ for\ freelancers|jive\ allowance\ benefits\ for\ freelancers|jive\ allowance\ benefit\ for\ gig\ workers|jive\ allowance\ benefit\ for\ shift\ workers|jive\ allowance\ benefit\ for\ night\ staff|jive\ allowance\ benefit\ for\ weekend\ staff|jive\ allowance\ benefit\ for\ hourly\ staff|jive\ allowance\ benefit\ for\ managers|jive\ allowance\ benefit\ for\ directors|jive\ allowance\ benefit\ for\ drivers|jive\ allowance\ benefit\ for\ nurses|jive\ allowance\ benefit\ for\ trainees|jive\ allowance\ benefit\ for\ part\-time\ workers|jive\ allowance\ benefits\ for\ part\-time\ workers|jive\ allowance\ benefit\ for\ full\-time\ workers|jive\ allowance\ benefits\ for\ full\-time\ workers|jive\ allowance\ benefit\ for\ our\ contractors|jive\ allowance\ benefits\ for\ our\ contractors|jive\ allowance\ benefit\ of\ \$250|jive\ allowance\ benefit\ of\ \$300|jive\ allowance\ benefit\ worth\ \$100|jive\ allowance\ benefit\ worth\ \$500|jive\ allowance\ benefit\ up\ to\ \$100|jive\ allowance\ benefits\ up\ to\ \$100|jive\ allowance\ benefit\ \(monthly\)|jive\ allowance\ benefits\ \(monthly\)|jive\ allowance\ benefit\ \(remote\)|jive\ allowance\ benefit\ \(for\ employees\)|jive\ allowance\ benefit\ subsidy|jive\ allowance\ benefit\ discount|jive\ allowance\ benefit\ voucher|subsidized\ jive\ allowance\ benefit|subsidized\ jive\ allowance\ benefits|company\ jive\ allowance\ benefit|company\ jive\ allowance\ benefits|jive\ allowance\ benefit\ –\ program|jive\ allowance\ benefit\ –\ included|jive\ allowance\ benefit!!|jive\ allowance\ benefits!!|jive\ allowance\ benefit!\?|jive\ allowance\ benefit\ for\ students|jive\ allowance\ benefits\ for\ students|jive\ allowance\ benefit\ for\ learners|jive\ allowance\ benefits\ for\ learners|jive\ allowance\ benefit\ for\ pupils|jive\ allowance\ benefit\ for\ teachers|jive\ allowance\ benefit\ for\ parents|jive\ allowance\ benefit\ for\ graduates|jive\ allowance\ benefit\ for\ alumni|jive\ allowance\ benefit\ for\ a\ student|student\ jive\ allowance\ benefit|student\ jive\ allowance\ benefits|jive\ allowance\ benefit\ credit|jive\ allowance\ benefits\ credit|jive\ allowance\ benefit\ credits|jive\ allowance\ benefit\ worth\ \$250|jive\ allowance\ benefits\ worth\ \$250|jive\ allowance\ benefit\ worth\ \$50|jive\ allowance\ benefit\ worth\ \$200|jive\ allowance\ benefit\ worth\ \$75|jive\ allowance\ benefit\ worth\ \$150|jive\ allowance\ benefit\ of\ \$500|jive\ allowance\ benefits\ of\ \$500|jive\ allowance\ benefit\ up\ to\ \$250|jive\ allowance\ benefits\ up\ to\ \$250|jive\ allowance\ benefit\ allowance|jive\ allowance\ benefits\ allowance|jive\ allowance\ benefit\ cashback|jive\ allowance\ benefit\ rebate|jive\ allowance\ benefit\ refund|jive\ allowance\ benefit\-programs|jive\ allowance\ benefits\-programs|jive\ allowance\ benefit\-plans|jive\ allowance\ benefit\-packages|jive\ allowance\ benefit–program|jive\ allowance\ benefit–programs|jive\ allowance\ benefit–plan|jive\ allowance\ benefit–plans|jive\ allowance\ benefit–package|jive\ allowance\ benefit–packages|jive\ allowance\ benefits–program|jive\ allowance\ benefits–programs|jive\ allowance\ benefit—program|jive\ allowance\ benefit—programs|jive\ allowance\ benefit—plan|jive\ allowance\ benefit—package|jive\ allowance\ benefit\ \(staff\)|jive\ allowance\ benefits\ \(staff\)|jive\ allowance\ benefit\ \(employees\)|jive\ allowance\ benefit\ \(team\)|jive\ allowance\ benefit\ \(all\ staff\)|jive\ allowance\ benefit\ \(everyone\)|jive\ allowance\ benefit\ \(for\ staff\)|no\ jive\ allowance\ benefit|no\ jive\ allowance\ benefits|jive\ allowance\ benefit\ policy|jive\ allowance\ benefits\ policy|jive\ allowance\ benefit\ policies|jive\ allowance\ benefits–plan|jive\ allowance\ benefits–plans|jive\ allowance\ benefits–package|jive\ allowance\ benefits–packages|jive\ allowance\ benefits—program|jive\ allowance\ benefits—programs|jive\ allowance\ benefits—plan|jive\ allowance\ benefits—plans|jive\ allowance\ benefits—package|jive\ allowance\ benefits—packages|jive\ allowance\ benefit—plans|jive\ allowance\ benefit—packages|jive\ allowance\ benefit\-perk|jive\ allowance\ benefit\-perks|jive\ allowance\ benefits\-perk|jive\ allowance\ benefit\-scheme|jive\ allowance\ benefit\-schemes|jive\ allowance\ benefit\-option|jive\ allowance\ benefit\-options|jive\ allowance\ benefit\-policy|jive\ allowance\ benefit\-policies|jive\ allowance\ benefit\-entitlement|jive\ allowance\ benefit\-reimbursement|jive\ allowance\ benefit\-stipend|jive\ allowance\ benefit\-allowance|a\ jive\ allowance\ benefit\ plan|a\ jive\ allowance\ benefit\ plans|a\ jive\ allowance\ benefit\ package|a\ jive\ allowance\ benefit\ packages|a\ jive\ allowance\ benefits\ plan|a\ jive\ allowance\ benefits\ package|a\ jive\ allowance\ benefit\ perk|a\ jive\ allowance\ benefit\ scheme|a\ jive\ allowance\ benefit\ policy|the\ jive\ allowance\ benefit\ plan|the\ jive\ allowance\ benefit\ package|the\ jive\ allowance\ benefits\ plan|the\ jive\ allowance\ benefits\ package|the\ jive\ allowance\ benefit\ perk|the\ jive\ allowance\ benefit\ scheme|jive\ allowance\ benefit\ today|jive\ allowance\ benefits\ today|jive\ allowance\ benefit\ now|jive\ allowance\ benefits\ now|jive\ allowance\ benefit\ plan\ today|jive\ allowance\ benefit\ program\ today|jive\ allowance\ benefit\ of\ \$400|jive\ allowance\ benefits\ of\ \$400|jive\ allowance\ benefit\ worth\ \$400|jive\ allowance\ benefits\ worth\ \$400|jive\ allowance\ benefit\ up\ to\ \$400|jive\ allowance\ benefits\ up\ to\ \$400|jive\ allowance\ benefit\ of\ \$600|jive\ allowance\ benefits\ of\ \$600|jive\ allowance\ benefit\ worth\ \$600|jive\ allowance\ benefits\ worth\ \$600|jive\ allowance\ benefit\ up\ to\ \$600|jive\ allowance\ benefits\ up\ to\ \$600|jive\ allowance\ benefit\ of\ \$800|jive\ allowance\ benefits\ of\ \$800|jive\ allowance\ benefit\ worth\ \$800|jive\ allowance\ benefits\ worth\ \$800|jive\ allowance\ benefit\ up\ to\ \$800|jive\ allowance\ benefits\ up\ to\ \$800|jive\ allowance\ benefit\ for\ dads|jive\ allowance\ benefits\ for\ dads|jive\ allowance\ benefit\ for\ fathers|jive\ allowance\ benefits\ for\ fathers|jive\ allowance\ benefits\ for\ parents|jive\ allowance\ benefit\ for\ crew|jive\ allowance\ benefits\ for\ crew|jive\ allowance\ benefit\ for\ aides|jive\ allowance\ benefits\ for\ aides|jive\ allowance\ benefit\ for\ temps|jive\ allowance\ benefits\ for\ temps|jive\ allowance\ benefit\ for\ helpers|jive\ allowance\ benefits\ for\ helpers|jive\ allowance\ benefit\ for\ apprentices|jive\ allowance\ benefits\ for\ apprentices|jive\ allowance\ benefit\ for\ applicants|jive\ allowance\ benefits\ for\ applicants|jive\ allowance\ benefit\ for\ candidates|jive\ allowance\ benefits\ for\ candidates|jive\ allowance\ benefit\ for\ executives|jive\ allowance\ benefits\ for\ executives|jive\ allowance\ benefit\ bonus|jive\ allowance\ benefits\ bonus|jive\ allowance\ benefit\ grant|jive\ allowance\ benefits\ grant|jive\ allowance\ benefit\ points|jive\ allowance\ benefits\ points|jive\ allowance\ benefit\ reward|jive\ allowance\ benefits\ reward|jive\ allowance\ benefit\ coverage|jive\ allowance\ benefits\ coverage|jive\ allowance\ benefit\ fund|jive\ allowance\ benefits\ fund|jive\ allowance\ benefit\ support|jive\ allowance\ benefits\ support|additional\ jive\ allowance\ benefit|additional\ jive\ allowance\ benefits|extra\ jive\ allowance\ benefit|extra\ jive\ allowance\ benefits|jive\ allowance\ benefit\ \$400|jive\ allowance\ benefits\ \$400|jive\ allowance\ benefit\ \$600|jive\ allowance\ benefits\ \$600|jive\ allowance\ benefit\ \$800|jive\ allowance\ benefits\ \$800|jive\ allowance\ benefit\ \$900|jive\ allowance\ benefits\ \$900|jive\ allowance\ benefit\ of\ \$900|jive\ allowance\ benefits\ of\ \$900|jive\ allowance\ benefit\ worth\ \$900|jive\ allowance\ benefits\ worth\ \$900|jive\ allowance\ benefit\ up\ to\ \$900|jive\ allowance\ benefits\ up\ to\ \$900|jive\ allowance\ benefit\ for\ moms|jive\ allowance\ benefits\ for\ moms|jive\ allowance\ benefit\ for\ mothers|jive\ allowance\ benefits\ for\ mothers|jive\ allowance\ benefit\ for\ kids|jive\ allowance\ benefits\ for\ kids|jive\ allowance\ benefit\ for\ children|jive\ allowance\ benefits\ for\ children|jive\ allowance\ benefit\ for\ seniors|jive\ allowance\ benefits\ for\ seniors|jive\ allowance\ benefit\ for\ retirees|jive\ allowance\ benefits\ for\ retirees|jive\ allowance\ benefit\ for\ veterans|jive\ allowance\ benefits\ for\ veterans|jive\ allowance\ benefit\ for\ spouses|jive\ allowance\ benefits\ for\ spouses|jive\ allowance\ benefit\ for\ partners|jive\ allowance\ benefits\ for\ partners|jive\ allowance\ benefit\ for\ families|jive\ allowance\ benefits\ for\ families|jive\ allowance\ benefit\ for\ dependents|jive\ allowance\ benefits\ for\ dependents|jive\ allowance\ benefit\ card|jive\ allowance\ benefits\ card|jive\ allowance\ benefit\ pass|jive\ allowance\ benefits\ pass|jive\ allowance\ benefit\ access|jive\ allowance\ benefits\ access|jive\ allowance\ benefit\ entry|jive\ allowance\ benefits\ entry|jive\ allowance\ benefit\ \$1000|jive\ allowance\ benefits\ \$1000|jive\ allowance\ benefit\ worth\ \$1000|jive\ allowance\ benefits\ worth\ \$1000|jive\ allowance\ benefit\ up\ to\ \$1000|jive\ allowance\ benefits\ up\ to\ \$1000|jive\ allowance\ benefit\ \$125|jive\ allowance\ benefits\ \$125|jive\ allowance\ benefit\ \$175|jive\ allowance\ benefits\ \$175|jive\ allowance\ benefit\ for\ grandparents|jive\ allowance\ benefits\ for\ grandparents|jive\ allowance\ benefit\ for\ toddlers|jive\ allowance\ benefits\ for\ toddlers|jive\ allowance\ benefit\ for\ infants|jive\ allowance\ benefits\ for\ infants|jive\ allowance\ benefit\ for\ babies|jive\ allowance\ benefits\ for\ babies|jive\ allowance\ benefit\ for\ teens|jive\ allowance\ benefits\ for\ teens|jive\ allowance\ benefit\ for\ teenagers|jive\ allowance\ benefits\ for\ teenagers|jive\ allowance\ benefit\ for\ adults|jive\ allowance\ benefits\ for\ adults|jive\ allowance\ benefit\ for\ women|jive\ allowance\ benefits\ for\ women|jive\ allowance\ benefit\ for\ men|jive\ allowance\ benefits\ for\ men|jive\ allowance\ benefit\ for\ girls|jive\ allowance\ benefits\ for\ girls|jive\ allowance\ benefit\ for\ boys|jive\ allowance\ benefits\ for\ boys|jive\ allowance\ benefit\ ticket|jive\ allowance\ benefits\ ticket|jive\ allowance\ benefits\ voucher|jive\ allowance\ benefit\ membership|jive\ allowance\ benefits\ membership|jive\ allowance\ benefit\ subscription|jive\ allowance\ benefits\ subscription|jive\ allowance\ benefit\ \$1500|jive\ allowance\ benefits\ \$1500|jive\ allowance\ benefit\ worth\ \$1500|jive\ allowance\ benefits\ worth\ \$1500|jive\ allowance\ benefit\ up\ to\ \$1500|jive\ allowance\ benefits\ up\ to\ \$1500|jive\ allowance\ benefit\ \$225|jive\ allowance\ benefits\ \$225|jive\ allowance\ benefit\ \$275|jive\ allowance\ benefits\ \$275|jive\ allowance\ benefit\ is\ included|jive\ allowance\ benefits\ are\ included|jive\ allowance\ benefit\ is\ provided|jive\ allowance\ benefits\ are\ provided|jive\ allowance\ benefit\ \-\ included|jive\ allowance\ benefits\ \-\ included|jive\ allowance\ benefit\ \-\ provided|jive\ allowance\ benefits\ \-\ provided|a\ monthly\ jive\ allowance\ benefit|a\ monthly\ jive\ allowance\ benefits|the\ monthly\ jive\ allowance\ benefit|jive\ allowance\ benefit\ per\ month|jive\ allowance\ benefits\ per\ month|jive\ allowance\ benefit\ per\ year|jive\ allowance\ benefits\ per\ year|jive\ allowance\ benefit\ \(worth\ \$100\)|jive\ allowance\ benefits\ \(worth\ \$100\)|jive\ allowance\ benefit\ \&\ more|jive\ allowance\ benefits\ \&\ more|jive\ allowance\ benefit\ from\ day\ one|jive\ allowance\ benefits\ from\ day\ one|jive\ allowance\ benefit\ for\ every\ employee|jive\ allowance\ benefits\ for\ every\ employee|jive\ allowance\ benefit\ for\ each\ employee|jive\ allowance\ benefits\ for\ each\ employee|jive\ allowance\ benefit\ for\ every\ worker|jive\ allowance\ benefits\ for\ every\ worker|jive\ allowance\ benefit\ for\ each\ worker|jive\ allowance\ benefits\ for\ each\ worker|jive\ allowance\ benefit\ for\ employee|jive\ allowance\ benefits\ for\ employee|jive\ allowance\ benefit\ for\ worker|jive\ allowance\ benefits\ for\ worker|jive\ allowance\ benefit\ for\ all\ the\ staff|jive\ allowance\ benefits\ for\ all\ the\ staff|jive\ allowance\ benefit\ for\ all\ the\ employees|jive\ allowance\ benefits\ for\ all\ the\ employees|jive\ allowance\ benefit\ perks|jive\ allowance\ benefits\ perks|jive\ allowance\ benefit\ weekly|jive\ allowance\ benefits\ weekly|jive\ allowance\ benefit\ \$700|jive\ allowance\ benefits\ \$700|jive\ allowance\ benefit\ \$500|jive\ allowance\ benefits\ \$500|jive\ allowance\ benefit\ worth\ \$950|jive\ allowance\ benefits\ worth\ \$950|jive\ allowance\ benefit\ worth\ \$700|jive\ allowance\ benefits\ worth\ \$700|jive\ allowance\ benefit\ up\ to\ \$700|jive\ allowance\ benefits\ up\ to\ \$700|jive\ allowance\ benefit\ for\ sons|jive\ allowance\ benefits\ for\ sons|jive\ allowance\ benefit\ for\ daughters|jive\ allowance\ benefits\ for\ daughters|jive\ allowance\ benefit\ for\ siblings|jive\ allowance\ benefits\ for\ siblings|jive\ allowance\ benefit\ for\ brothers|jive\ allowance\ benefits\ for\ brothers|jive\ allowance\ benefit\ for\ sisters|jive\ allowance\ benefits\ for\ sisters|jive\ allowance\ benefit\ for\ husbands|jive\ allowance\ benefits\ for\ husbands|jive\ allowance\ benefit\ for\ wives|jive\ allowance\ benefits\ for\ wives|jive\ allowance\ benefit\ for\ grandchildren|jive\ allowance\ benefits\ for\ grandchildren|jive\ allowance\ benefit\ for\ nieces|jive\ allowance\ benefits\ for\ nieces|jive\ allowance\ benefit\ for\ nephews|jive\ allowance\ benefits\ for\ nephews|jive\ allowance\ benefit\ for\ uncles|jive\ allowance\ benefits\ for\ uncles|jive\ allowance\ benefit\ for\ aunts|jive\ allowance\ benefits\ for\ aunts|jive\ allowance\ benefit\ for\ cousins|jive\ allowance\ benefits\ for\ cousins|jive\ allowance\ benefit\ wallet|jive\ allowance\ benefits\ wallet|jive\ allowance\ benefit\ gift|jive\ allowance\ benefits\ gift|jive\ allowance\ benefit\ coupon|jive\ allowance\ benefits\ coupon|jive\ allowance\ benefit\ deal|jive\ allowance\ benefits\ deal|jive\ allowance\ benefit\ credit\ card|jive\ allowance\ benefits\ credit\ card|jive\ allowance\ benefit\ gift\ card|jive\ allowance\ benefits\ gift\ card|jive\ allowance\ benefit\ \$2000|jive\ allowance\ benefits\ \$2000|jive\ allowance\ benefit\ worth\ \$2000|jive\ allowance\ benefits\ worth\ \$2000|jive\ allowance\ benefit\ up\ to\ \$2000|jive\ allowance\ benefits\ up\ to\ \$2000|jive\ allowance\ benefit\ \$325|jive\ allowance\ benefits\ \$325|jive\ allowance\ benefit\ \$375|jive\ allowance\ benefits\ \$375|jive\ allowance\ benefit…|jive\ allowance\ benefits…|jive\ allowance\ benefit\ …|jive\ allowance\ benefits\ …|jive\ allowance\ benefit\-|jive\ allowance\ benefits\-|jive\ allowance\ benefit\ \-|jive\ allowance\ benefits\ \-|jive\ allowance\ benefit–|jive\ allowance\ benefits–|jive\ allowance\ benefit—|jive\ allowance\ benefits—|jive\ allowance\ benefit\ wallet\ for\ employees|jive\ allowance\ benefits\ wallet\ for\ employees|jive\ allowance\ benefit\ wallet\ for\ staff|jive\ allowance\ benefits\ wallet\ for\ staff|jive\ allowance\ benefit\ for\ in\-laws|jive\ allowance\ benefits\ for\ in\-laws|jive\ allowance\ benefit\ for\ stepchildren|jive\ allowance\ benefits\ for\ stepchildren|jive\ allowance\ benefit\ for\ stepkids|jive\ allowance\ benefits\ for\ stepkids|jive\ allowance\ benefit\ for\ foster\ children|jive\ allowance\ benefits\ for\ foster\ children|jive\ allowance\ benefit\ for\ adopted\ children|jive\ allowance\ benefits\ for\ adopted\ children|jive\ allowance\ benefit\ for\ godchildren|jive\ allowance\ benefits\ for\ godchildren|jive\ allowance\ benefit\ for\ grandsons|jive\ allowance\ benefits\ for\ grandsons|jive\ allowance\ benefit\ for\ granddaughters|jive\ allowance\ benefits\ for\ granddaughters|jive\ allowance\ benefit\ for\ great\-grandchildren|jive\ allowance\ benefits\ for\ great\-grandchildren|jive\ allowance\ benefit\ for\ parents\-in\-law|jive\ allowance\ benefits\ for\ parents\-in\-law|jive\ allowance\ benefit\ for\ mothers\-in\-law|jive\ allowance\ benefits\ for\ mothers\-in\-law|jive\ allowance\ benefit\ for\ fathers\-in\-law|jive\ allowance\ benefits\ for\ fathers\-in\-law|jive\ allowance\ benefit\ for\ sisters\-in\-law|jive\ allowance\ benefits\ for\ sisters\-in\-law|jive\ allowance\ benefit\ for\ brothers\-in\-law|jive\ allowance\ benefits\ for\ brothers\-in\-law|jive\ allowance\ benefit\ check|jive\ allowance\ benefits\ check|jive\ allowance\ benefit\ payout|jive\ allowance\ benefits\ payout|jive\ allowance\ benefit\ app|jive\ allowance\ benefits\ app|jive\ allowance\ benefit\ portal|jive\ allowance\ benefits\ portal|jive\ allowance\ benefit\ account|jive\ allowance\ benefits\ account|jive\ allowance\ benefit\ balance|jive\ allowance\ benefits\ balance|jive\ allowance\ benefit\ \$2500|jive\ allowance\ benefits\ \$2500|jive\ allowance\ benefit\ worth\ \$2500|jive\ allowance\ benefits\ worth\ \$2500|jive\ allowance\ benefit\ up\ to\ \$2500|jive\ allowance\ benefits\ up\ to\ \$2500|jive\ allowance\ benefit\ \$100|jive\ allowance\ benefits\ \$100|jive\ allowance\ benefit\ \$425|jive\ allowance\ benefits\ \$425|jive\ allowance\ benefit\ \$475|jive\ allowance\ benefits\ \$475|jive\ allowance\ benefit\ each\ month|jive\ allowance\ benefits\ each\ month|jive\ allowance\ benefit\ every\ month|jive\ allowance\ benefits\ every\ month|jive\ allowance\ benefit\ each\ year|jive\ allowance\ benefits\ each\ year|jive\ allowance\ benefit\ every\ year|jive\ allowance\ benefits\ every\ year|jive\ allowance\ benefit\ each\ week|jive\ allowance\ benefits\ each\ week|jive\ allowance\ benefit\ every\ week|jive\ allowance\ benefits\ every\ week|jive\ allowance\ benefit\ each\ day|jive\ allowance\ benefits\ each\ day|jive\ allowance\ benefit\ every\ day|jive\ allowance\ benefits\ every\ day|jive\ allowance\ benefit\ per\ week|jive\ allowance\ benefits\ per\ week|jive\ allowance\ benefit\ per\ day|jive\ allowance\ benefits\ per\ day|jive\ allowance\ benefit;|jive\ allowance\ benefits;|jive\ allowance\ benefit,|jive\ allowance\ benefits,|jive\ allowance\ benefit\ check\ for\ employees|jive\ allowance\ benefits\ check\ for\ employees|jive\ allowance\ benefit\ account\ for\ staff|jive\ allowance\ benefits\ account\ for\ staff|free\ jive\ allowance\ benefits\ for\ all\ staff|free\ jive\ allowance\ benefit\ for\ all\ employees|free\ jive\ allowance\ benefits\ for\ all\ employees|free\ jive\ allowance\ benefits\ for\ team|free\ jive\ allowance\ benefit\ for\ volunteers|free\ jive\ allowance\ benefits\ for\ volunteers|free\ jive\ allowance\ benefit\ for\ workers|free\ jive\ allowance\ benefits\ for\ workers|free\ jive\ allowance\ benefit\ for\ everyone|free\ jive\ allowance\ benefits\ for\ everyone|free\ jive\ allowance\ benefit\ for\ team\ members|free\ jive\ allowance\ benefits\ for\ team\ members|free\ jive\ allowance\ benefit\ for\ colleagues|free\ jive\ allowance\ benefits\ for\ colleagues|includes\ jive\ allowance\ benefit\ for\ staff|includes\ jive\ allowance\ benefits\ for\ staff|includes\ jive\ allowance\ benefit\ for\ employees|includes\ jive\ allowance\ benefits\ for\ employees|includes\ jive\ allowance\ benefit\ for\ all\ staff|includes\ jive\ allowance\ benefits\ for\ all\ staff|includes\ jive\ allowance\ benefit\ for\ all\ employees|includes\ jive\ allowance\ benefits\ for\ all\ employees|includes\ jive\ allowance\ benefit\ for\ team|includes\ jive\ allowance\ benefits\ for\ team|includes\ jive\ allowance\ benefit\ for\ volunteers|includes\ jive\ allowance\ benefits\ for\ volunteers|includes\ jive\ allowance\ benefit\ for\ workers|includes\ jive\ allowance\ benefits\ for\ workers|includes\ jive\ allowance\ benefit\ for\ everyone|includes\ jive\ allowance\ benefits\ for\ everyone|includes\ jive\ allowance\ benefit\ for\ team\ members|includes\ jive\ allowance\ benefits\ for\ team\ members|includes\ jive\ allowance\ benefit\ for\ colleagues|includes\ jive\ allowance\ benefits\ for\ colleagues|with\ jive\ allowance\ benefit\ for\ staff|with\ jive\ allowance\ benefits\ for\ staff|with\ jive\ allowance\ benefit\ for\ employees|with\ jive\ allowance\ benefits\ for\ employees|with\ jive\ allowance\ benefit\ for\ all\ staff|with\ jive\ allowance\ benefits\ for\ all\ staff|with\ jive\ allowance\ benefit\ for\ all\ employees|with\ jive\ allowance\ benefits\ for\ all\ employees|with\ jive\ allowance\ benefit\ for\ team|with\ jive\ allowance\ benefits\ for\ team|with\ jive\ allowance\ benefit\ for\ volunteers|with\ jive\ allowance\ benefits\ for\ volunteers|with\ jive\ allowance\ benefit\ for\ workers|with\ jive\ allowance\ benefits\ for\ workers|with\ jive\ allowance\ benefit\ for\ everyone|with\ jive\ allowance\ benefits\ for\ everyone|with\ jive\ allowance\ benefit\ for\ team\ members|with\ jive\ allowance\ benefits\ for\ team\ members|with\ jive\ allowance\ benefit\ for\ colleagues|with\ jive\ allowance\ benefits\ for\ colleagues|our\ jive\ allowance\ benefits\ for\ employees|our\ jive\ allowance\ benefit\ for\ all\ staff|our\ jive\ allowance\ benefits\ for\ all\ staff|our\ jive\ allowance\ benefit\ for\ all\ employees|our\ jive\ allowance\ benefits\ for\ all\ employees|our\ jive\ allowance\ benefits\ for\ team|our\ jive\ allowance\ benefit\ for\ volunteers|our\ jive\ allowance\ benefits\ for\ volunteers|our\ jive\ allowance\ benefit\ for\ workers|our\ jive\ allowance\ benefits\ for\ workers|our\ jive\ allowance\ benefit\ for\ everyone|our\ jive\ allowance\ benefits\ for\ everyone|our\ jive\ allowance\ benefit\ for\ team\ members|our\ jive\ allowance\ benefits\ for\ team\ members|our\ jive\ allowance\ benefit\ for\ colleagues|our\ jive\ allowance\ benefits\ for\ colleagues|your\ jive\ allowance\ benefits\ for\ staff|your\ jive\ allowance\ benefit\ for\ employees|your\ jive\ allowance\ benefits\ for\ employees|your\ jive\ allowance\ benefit\ for\ all\ staff|your\ jive\ allowance\ benefits\ for\ all\ staff|your\ jive\ allowance\ benefit\ for\ all\ employees|your\ jive\ allowance\ benefits\ for\ all\ employees|your\ jive\ allowance\ benefit\ for\ team|your\ jive\ allowance\ benefits\ for\ team|your\ jive\ allowance\ benefit\ for\ volunteers|your\ jive\ allowance\ benefits\ for\ volunteers|your\ jive\ allowance\ benefit\ for\ workers|your\ jive\ allowance\ benefits\ for\ workers|your\ jive\ allowance\ benefit\ for\ everyone|your\ jive\ allowance\ benefits\ for\ everyone|your\ jive\ allowance\ benefit\ for\ team\ members|your\ jive\ allowance\ benefits\ for\ team\ members|your\ jive\ allowance\ benefit\ for\ colleagues|your\ jive\ allowance\ benefits\ for\ colleagues|jive\ allowance\ benefit\ for\ widows|jive\ allowance\ benefits\ for\ widows|jive\ allowance\ benefit\ for\ widowers|jive\ allowance\ benefits\ for\ widowers|jive\ allowance\ benefit\ for\ orphans|jive\ allowance\ benefits\ for\ orphans|jive\ allowance\ benefit\ for\ foster\ parents|jive\ allowance\ benefits\ for\ foster\ parents|jive\ allowance\ benefit\ for\ single\ parents|jive\ allowance\ benefits\ for\ single\ parents|jive\ allowance\ benefit\ for\ new\ parents|jive\ allowance\ benefits\ for\ new\ parents|jive\ allowance\ benefit\ for\ expecting\ mothers|jive\ allowance\ benefits\ for\ expecting\ mothers|jive\ allowance\ benefit\ for\ pregnant\ women|jive\ allowance\ benefits\ for\ pregnant\ women|jive\ allowance\ benefit\ helpline|jive\ allowance\ benefits\ helpline|jive\ allowance\ benefit\ hotline|jive\ allowance\ benefits\ hotline|jive\ allowance\ benefit\ center|jive\ allowance\ benefits\ center|jive\ allowance\ benefit\ centre|jive\ allowance\ benefits\ centre|jive\ allowance\ benefit\ office|jive\ allowance\ benefits\ office|jive\ allowance\ benefit\ desk|jive\ allowance\ benefits\ desk|jive\ allowance\ benefit\ line|jive\ allowance\ benefits\ line|jive\ allowance\ benefit\ \$3000|jive\ allowance\ benefits\ \$3000|jive\ allowance\ benefit\ worth\ \$3000|jive\ allowance\ benefits\ worth\ \$3000|jive\ allowance\ benefit\ up\ to\ \$3000|jive\ allowance\ benefits\ up\ to\ \$3000|jive\ allowance\ benefit\ \$525|jive\ allowance\ benefits\ \$525|jive\ allowance\ benefit\ \$575|jive\ allowance\ benefits\ \$575|jive\ allowance\ benefit\ twice\ a\ month|jive\ allowance\ benefits\ twice\ a\ month|jive\ allowance\ benefit\ twice\ a\ year|jive\ allowance\ benefits\ twice\ a\ year|jive\ allowance\ benefit\ once\ a\ month|jive\ allowance\ benefits\ once\ a\ month|jive\ allowance\ benefit\ once\ a\ year|jive\ allowance\ benefits\ once\ a\ year|jive\ allowance\ benefit\.\.|jive\ allowance\ benefits\.\.|free\ jive\-allowance\ benefit|free\ jive\-allowance\ benefits|includes\ jive\-allowance\ benefit|includes\ jive\-allowance\ benefits|with\ jive\-allowance\ benefit|with\ jive\-allowance\ benefits|our\ jive\-allowance\ benefit|our\ jive\-allowance\ benefits|your\ jive\-allowance\ benefit|your\ jive\-allowance\ benefits|a\ jive\-allowance\ benefits|the\ jive\-allowance\ benefit|monthly\ jive\-allowance\ benefit|monthly\ jive\-allowance\ benefits|annual\ jive\-allowance\ benefit|annual\ jive\-allowance\ benefits|generous\ jive\-allowance\ benefit|generous\ jive\-allowance\ benefits|paid\ jive\-allowance\ benefit|paid\ jive\-allowance\ benefits|jive\-allowance\ benefits\ for\ employees|jive\-allowance\ benefits\ for\ all\ staff|jive\-allowance\ benefits\ for\ all\ employees|jive\-allowance\ benefits\ for\ team|jive\-allowance\ benefit\ for\ volunteers|jive\-allowance\ benefits\ for\ volunteers|jive\-allowance\ benefit\ for\ workers|jive\-allowance\ benefits\ for\ workers|jive\-allowance\ benefit\ for\ everyone|jive\-allowance\ benefits\ for\ everyone|jive\-allowance\ benefit\ for\ team\ members|jive\-allowance\ benefits\ for\ team\ members|jive\-allowance\ benefit\ for\ colleagues|jive\-allowance\ benefits\ for\ colleagues|jive\-allowance\ benefit\ for\ contractors|jive\-allowance\ benefits\ for\ contractors|jive\-allowance\ benefit\ for\ interns|jive\-allowance\ benefits\ for\ interns|jive\-allowance\ benefit\ package|jive\-allowance\ benefits\ package|jive\-allowance\ benefit\ scheme|jive\-allowance\ benefits\ scheme|jive\-allowance\ benefit\ policy|jive\-allowance\ benefits\ policy|jive\-allowance\ benefit\ perk|jive\-allowance\ benefits\ perk|jive\-allowance\ benefit\ options|jive\-allowance\ benefits\ options|jive\ allowance\ benefit\ \$3500|jive\ allowance\ benefits\ \$3500|jive\ allowance\ benefit\ worth\ \$3500|jive\ allowance\ benefits\ worth\ \$3500|jive\ allowance\ benefit\ up\ to\ \$3500|jive\ allowance\ benefits\ up\ to\ \$3500|jive\ allowance\ benefit\ \$625|jive\ allowance\ benefits\ \$625|jive\ allowance\ benefit\ \$675|jive\ allowance\ benefits\ \$675|jive\ allowance\ benefit\ for\ stepparents|jive\ allowance\ benefits\ for\ stepparents|jive\ allowance\ benefit\ for\ stepmothers|jive\ allowance\ benefits\ for\ stepmothers|jive\ allowance\ benefit\ for\ stepfathers|jive\ allowance\ benefits\ for\ stepfathers|jive\ allowance\ benefit\ for\ godparents|jive\ allowance\ benefits\ for\ godparents|jive\ allowance\ benefit\ for\ godmothers|jive\ allowance\ benefits\ for\ godmothers|jive\ allowance\ benefit\ for\ godfathers|jive\ allowance\ benefits\ for\ godfathers|jive\ allowance\ benefit\ for\ boyfriends|jive\ allowance\ benefits\ for\ boyfriends|jive\ allowance\ benefit\ for\ girlfriends|jive\ allowance\ benefits\ for\ girlfriends|jive\ allowance\ benefit\ marketplace|jive\ allowance\ benefits\ marketplace|jive\ allowance\ benefit\ store|jive\ allowance\ benefits\ store|jive\ allowance\ benefit\ shop|jive\ allowance\ benefits\ shop|jive\ allowance\ benefit\ catalog|jive\ allowance\ benefits\ catalog|jive\ allowance\ benefit\ catalogue|jive\ allowance\ benefits\ catalogue|jive\ allowance\ benefit\ directory|jive\ allowance\ benefits\ directory|jive\ allowance\ benefit\ guide|jive\ allowance\ benefits\ guide|jive\ allowance\ benefit\ handbook|jive\ allowance\ benefits\ handbook|jive\ allowance\ benefit\ every\ other\ month|jive\ allowance\ benefits\ every\ other\ month|jive\ allowance\ benefit\ every\ other\ year|jive\ allowance\ benefits\ every\ other\ year|jive\ allowance\ benefit\ every\ other\ week|jive\ allowance\ benefits\ every\ other\ week|jive\ allowance\ benefit\ twice\ weekly|jive\ allowance\ benefits\ twice\ weekly|jive\ allowance\ benefit\ twice\ monthly|jive\ allowance\ benefits\ twice\ monthly|jive\ allowance\ benefit\ twice\ yearly|jive\ allowance\ benefits\ twice\ yearly|jive\ allowance\ benefit\ once\ weekly|jive\ allowance\ benefits\ once\ weekly|jive\ allowance\ benefits\.\.\.|"jive\ allowance\ benefit"|"jive\ allowance\ benefits"|'jive\ allowance\ benefit'|'jive\ allowance\ benefits'|“jive\ allowance\ benefit”|“jive\ allowance\ benefits”|‘jive\ allowance\ benefit’|‘jive\ allowance\ benefits’|\[jive\ allowance\ benefit\]|\[jive\ allowance\ benefits\]|\{jive\ allowance\ benefit\}|\{jive\ allowance\ benefits\}|«jive\ allowance\ benefit»|«jive\ allowance\ benefits»|\(jive\ allowance\ benefit|\(jive\ allowance\ benefits|\[jive\ allowance\ benefit|\[jive\ allowance\ benefits|jive​\ allowance\ benefit|jive​\ allowance\ benefits|jive\ allowance\ bene​fit|jive\ allowance\ bene​fits|jive‌\ allowance\ benefit|jive‌\ allowance\ benefits|jive\ allowance\ bene‌fit|jive\ allowance\ bene‌fits|jive‍\ allowance\ benefit|jive‍\ allowance\ benefits|jive\ allowance\ bene‍fit|jive\ allowance\ bene‍fits|jive­\ allowance\ benefit|jive­\ allowance\ benefits|jive\ allowance\ bene­fit|jive\ allowance\ bene­fits|jive⁠\ allowance\ benefit|jive⁠\ allowance\ benefits|jive\ allowance\ bene⁠fit|jive\ allowance\ bene⁠fits|jive﻿\ allowance\ benefit|jive﻿\ allowance\ benefits|jive\ allowance\ bene﻿fit|jive\ allowance\ bene﻿fits|jive\ allowance\ benefit\ \&\ perks|jive\ allowance\ benefits\ \&\ perks|jive\ allowance\ benefit\ \+\ perks|jive\ allowance\ benefits\ \+\ perks|jive\ allowance\ benefit\ \&\ benefits|jive\ allowance\ benefits\ \&\ benefits|jive\ allowance\ benefit\ \+\ benefits|jive\ allowance\ benefits\ \+\ benefits|jive\ allowance\ benefit\ \&\ extras|jive\ allowance\ benefits\ \&\ extras|jive\ allowance\ benefit\ \+\ extras|jive\ allowance\ benefits\ \+\ extras|plus\ jive\ allowance\ benefit|plus\ jive\ allowance\ benefits|plus\ jive\ allowance\ benefit\ program|plus\ jive\ allowance\ benefits\ program|also\ jive\ allowance\ benefit|also\ jive\ allowance\ benefits|also\ jive\ allowance\ benefit\ program|also\ jive\ allowance\ benefits\ program|our\ jive\ allowance\ benefit\ scheme|our\ jive\ allowance\ benefits\ scheme|our\ jive\ allowance\ benefit\ perk|our\ jive\ allowance\ benefits\ perk|your\ jive\ allowance\ benefits\ program|your\ jive\ allowance\ benefits\ plan|your\ jive\ allowance\ benefit\ package|your\ jive\ allowance\ benefits\ package|your\ jive\ allowance\ benefit\ scheme|your\ jive\ allowance\ benefits\ scheme|your\ jive\ allowance\ benefit\ perk|your\ jive\ allowance\ benefits\ perk|the\ jive\ allowance\ benefits\ program|the\ jive\ allowance\ benefits\ scheme|the\ jive\ allowance\ benefits\ perk|a\ jive\ allowance\ benefits\ scheme|a\ jive\ allowance\ benefits\ perk|free\ jive\ allowance\ benefit\ package|free\ jive\ allowance\ benefits\ package|free\ jive\ allowance\ benefit\ scheme|free\ jive\ allowance\ benefits\ scheme|free\ jive\ allowance\ benefit\ perk|free\ jive\ allowance\ benefits\ perk|staff\ jive\ allowance\ benefits\ program|staff\ jive\ allowance\ benefit\ plan|staff\ jive\ allowance\ benefits\ plan|staff\ jive\ allowance\ benefit\ package|staff\ jive\ allowance\ benefits\ package|staff\ jive\ allowance\ benefit\ scheme|staff\ jive\ allowance\ benefits\ scheme|staff\ jive\ allowance\ benefit\ perk|staff\ jive\ allowance\ benefits\ perk|employee\ jive\ allowance\ benefits\ plan|employee\ jive\ allowance\ benefit\ package|employee\ jive\ allowance\ benefits\ package|employee\ jive\ allowance\ benefit\ scheme|employee\ jive\ allowance\ benefits\ scheme|employee\ jive\ allowance\ benefit\ perk|employee\ jive\ allowance\ benefits\ perk|monthly\ jive\ allowance\ benefit\ scheme|monthly\ jive\ allowance\ benefits\ scheme|monthly\ jive\ allowance\ benefit\ perk|monthly\ jive\ allowance\ benefits\ perk|annual\ jive\ allowance\ benefits\ program|annual\ jive\ allowance\ benefits\ plan|annual\ jive\ allowance\ benefits\ package|annual\ jive\ allowance\ benefit\ scheme|annual\ jive\ allowance\ benefits\ scheme|annual\ jive\ allowance\ benefit\ perk|annual\ jive\ allowance\ benefits\ perk|generous\ jive\ allowance\ benefits\ plan|generous\ jive\ allowance\ benefits\ package|generous\ jive\ allowance\ benefit\ scheme|generous\ jive\ allowance\ benefits\ scheme|generous\ jive\ allowance\ benefit\ perk|generous\ jive\ allowance\ benefits\ perk|paid\ jive\ allowance\ benefit\ program|paid\ jive\ allowance\ benefits\ program|paid\ jive\ allowance\ benefit\ plan|paid\ jive\ allowance\ benefits\ plan|paid\ jive\ allowance\ benefit\ package|paid\ jive\ allowance\ benefits\ package|paid\ jive\ allowance\ benefit\ scheme|paid\ jive\ allowance\ benefits\ scheme|paid\ jive\ allowance\ benefit\ perk|paid\ jive\ allowance\ benefits\ perk|includes\ jive\ allowance\ benefits\ program|includes\ jive\ allowance\ benefit\ plan|includes\ jive\ allowance\ benefits\ plan|includes\ jive\ allowance\ benefit\ package|includes\ jive\ allowance\ benefits\ package|includes\ jive\ allowance\ benefit\ scheme|includes\ jive\ allowance\ benefits\ scheme|includes\ jive\ allowance\ benefit\ perk|includes\ jive\ allowance\ benefits\ perk|with\ jive\ allowance\ benefit\ program|with\ jive\ allowance\ benefits\ program|with\ jive\ allowance\ benefit\ plan|with\ jive\ allowance\ benefits\ plan|with\ jive\ allowance\ benefit\ package|with\ jive\ allowance\ benefits\ package|with\ jive\ allowance\ benefit\ scheme|with\ jive\ allowance\ benefits\ scheme|with\ jive\ allowance\ benefit\ perk|with\ jive\ allowance\ benefits\ perk|jive\ allowance\ benefit\ for\ fiances|jive\ allowance\ benefits\ for\ fiances|jive\ allowance\ benefit\ for\ fiancees|jive\ allowance\ benefits\ for\ fiancees|jive\ allowance\ benefit\ for\ roommates|jive\ allowance\ benefits\ for\ roommates|jive\ allowance\ benefit\ for\ housemates|jive\ allowance\ benefits\ for\ housemates|jive\ allowance\ benefit\ for\ neighbors|jive\ allowance\ benefits\ for\ neighbors|jive\ allowance\ benefit\ for\ neighbours|jive\ allowance\ benefits\ for\ neighbours|jive\ allowance\ benefit\ for\ guests|jive\ allowance\ benefits\ for\ guests|jive\ allowance\ benefit\ for\ visitors|jive\ allowance\ benefits\ for\ visitors|jive\ allowance\ benefit\ lounge|jive\ allowance\ benefits\ lounge|jive\ allowance\ benefit\ room|jive\ allowance\ benefits\ room|jive\ allowance\ benefit\ space|jive\ allowance\ benefits\ space|jive\ allowance\ benefit\ area|jive\ allowance\ benefits\ area|jive\ allowance\ benefit\ zone|jive\ allowance\ benefits\ zone|jive\ allowance\ benefit\ corner|jive\ allowance\ benefits\ corner|jive\ allowance\ benefit\ hub|jive\ allowance\ benefits\ hub|jive\ allowance\ benefit\ club|jive\ allowance\ benefits\ club|jive\ allowance\ benefit\ \$4000|jive\ allowance\ benefits\ \$4000|jive\ allowance\ benefit\ worth\ \$4000|jive\ allowance\ benefits\ worth\ \$4000|jive\ allowance\ benefit\ up\ to\ \$4000|jive\ allowance\ benefits\ up\ to\ \$4000|jive\ allowance\ benefit\ \$725|jive\ allowance\ benefits\ \$725|jive\ allowance\ benefit\ \$775|jive\ allowance\ benefits\ \$775|jive\ allowance\ benefit\ every\ fortnight|jive\ allowance\ benefits\ every\ fortnight|jive\ allowance\ benefit\ fortnightly|jive\ allowance\ benefits\ fortnightly|jive\ allowance\ benefit\ biweekly|jive\ allowance\ benefits\ biweekly|jive\ allowance\ benefit\ every\ two\ weeks|jive\ allowance\ benefits\ every\ two\ weeks|jive\ allowance\ benefit\ every\ two\ months|jive\ allowance\ benefits\ every\ two\ months|jive\ allowance\ benefit\~|jive\ allowance\ benefits\~|jive\ allowance\ benefit\*|jive\ allowance\ benefits\*|jive\ allowance\ benefit\ for\ landlords|jive\ allowance\ benefits\ for\ landlords|jive\ allowance\ benefit\ for\ landladies|jive\ allowance\ benefits\ for\ landladies|jive\ allowance\ benefit\ for\ tenants|jive\ allowance\ benefits\ for\ tenants|jive\ allowance\ benefit\ for\ renters|jive\ allowance\ benefits\ for\ renters|jive\ allowance\ benefit\ for\ homeowners|jive\ allowance\ benefits\ for\ homeowners|jive\ allowance\ benefit\ for\ residents|jive\ allowance\ benefits\ for\ residents|jive\ allowance\ benefit\ for\ occupants|jive\ allowance\ benefits\ for\ occupants|jive\ allowance\ benefit\ for\ dwellers|jive\ allowance\ benefits\ for\ dwellers|jive\ allowance\ benefit\ for\ lodgers|jive\ allowance\ benefits\ for\ lodgers|jive\ allowance\ benefit\ for\ boarders|jive\ allowance\ benefits\ for\ boarders|jive\ allowance\ benefit\ arena|jive\ allowance\ benefits\ arena|jive\ allowance\ benefit\ stadium|jive\ allowance\ benefits\ stadium|jive\ allowance\ benefit\ venue|jive\ allowance\ benefits\ venue|jive\ allowance\ benefit\ campus|jive\ allowance\ benefits\ campus|jive\ allowance\ benefit\ facility|jive\ allowance\ benefits\ facility|jive\ allowance\ benefit\ complex|jive\ allowance\ benefits\ complex|jive\ allowance\ benefit\ pavilion|jive\ allowance\ benefits\ pavilion|jive\ allowance\ benefit\ terrace|jive\ allowance\ benefits\ terrace|jive\ allowance\ benefit\ balcony|jive\ allowance\ benefits\ balcony|jive\ allowance\ benefit\ deck|jive\ allowance\ benefits\ deck|jive\ allowance\ benefit\ patio|jive\ allowance\ benefits\ patio|jive\ allowance\ benefit\ \$4500|jive\ allowance\ benefits\ \$4500|jive\ allowance\ benefit\ worth\ \$4500|jive\ allowance\ benefits\ worth\ \$4500|jive\ allowance\ benefit\ up\ to\ \$4500|jive\ allowance\ benefits\ up\ to\ \$4500|jive\ allowance\ benefit\ \$825|jive\ allowance\ benefits\ \$825|jive\ allowance\ benefit\ \$875|jive\ allowance\ benefits\ \$875|jive\ allowance\ benefit\ each\ quarter|jive\ allowance\ benefits\ each\ quarter|jive\ allowance\ benefit\ per\ quarter|jive\ allowance\ benefits\ per\ quarter|jive\ allowance\ benefit\ every\ semester|jive\ allowance\ benefits\ every\ semester|jive\ allowance\ benefit\ each\ semester|jive\ allowance\ benefits\ each\ semester|jive\ allowance\ benefit\ per\ semester|jive\ allowance\ benefits\ per\ semester|jive\ allowance\ benefit\ every\ trimester|jive\ allowance\ benefits\ every\ trimester|jive\ allowance\ benefit\^|jive\ allowance\ benefits\^|jive\ allowance\ benefit\#|jive\ allowance\ benefits\#|jive\ allowance\ benefit@|jive\ allowance\ benefits@|•jive\ allowance\ benefit|•jive\ allowance\ benefits|\*\ jive\ allowance\ benefit|\*\ jive\ allowance\ benefits|>\ jive\ allowance\ benefit|>\ jive\ allowance\ benefits|—\ jive\ allowance\ benefit|—\ jive\ allowance\ benefits|–\ jive\ allowance\ benefit|–\ jive\ allowance\ benefits|enjoy\ jive\ allowance\ benefit|enjoy\ jive\ allowance\ benefits|enjoy\ jive\ allowance\ benefit\ program|enjoy\ jive\ allowance\ benefits\ program|get\ jive\ allowance\ benefit|get\ jive\ allowance\ benefits|get\ jive\ allowance\ benefit\ program|get\ jive\ allowance\ benefits\ program|receive\ jive\ allowance\ benefit|receive\ jive\ allowance\ benefits|receive\ jive\ allowance\ benefit\ program|receive\ jive\ allowance\ benefits\ program|offering\ jive\ allowance\ benefit|offering\ jive\ allowance\ benefits|offering\ jive\ allowance\ benefit\ program|offering\ jive\ allowance\ benefits\ program|providing\ jive\ allowance\ benefit|providing\ jive\ allowance\ benefits|providing\ jive\ allowance\ benefit\ program|providing\ jive\ allowance\ benefits\ program|featuring\ jive\ allowance\ benefit|featuring\ jive\ allowance\ benefits|featuring\ jive\ allowance\ benefit\ program|featuring\ jive\ allowance\ benefits\ program|jive\ allowance\ benefit\ \&\ rewards|jive\ allowance\ benefits\ \&\ rewards|jive\ allowance\ benefit\ \+\ rewards|jive\ allowance\ benefits\ \+\ rewards|jive\ allowance\ benefit\ \&\ savings|jive\ allowance\ benefits\ \&\ savings|jive\ allowance\ benefit\ \+\ savings|jive\ allowance\ benefits\ \+\ savings|jive\ allowance\ benefit\ \&\ discounts|jive\ allowance\ benefits\ \&\ discounts|jive\ allowance\ benefit\ \+\ discounts|jive\ allowance\ benefits\ \+\ discounts|‹jive\ allowance\ benefit›|‹jive\ allowance\ benefits›|„jive\ allowance\ benefit“|„jive\ allowance\ benefits“|〈jive\ allowance\ benefit〉|〈jive\ allowance\ benefits〉|​jive\ allowance\ benefit|​jive\ allowance\ benefits|jive\ allowance\ benefit​|jive\ allowance\ benefits​|⁠jive\ allowance\ benefit|⁠jive\ allowance\ benefits|jive\ allowance\ benefit⁠|jive\ allowance\ benefits⁠|﻿jive\ allowance\ benefit|﻿jive\ allowance\ benefits|jive\ allowance\ benefit﻿|jive\ allowance\ benefits﻿|great\ jive\ allowance\ benefit|great\ jive\ allowance\ benefits|great\ jive\ allowance\ benefit\ program|discounted\ jive\ allowance\ benefit|discounted\ jive\ allowance\ benefits|discounted\ jive\ allowance\ benefit\ program|employer\-paid\ jive\ allowance\ benefit|employer\-paid\ jive\ allowance\ benefits|employer\-paid\ jive\ allowance\ benefit\ program|company\-paid\ jive\ allowance\ benefit|company\-paid\ jive\ allowance\ benefits|company\-paid\ jive\ allowance\ benefit\ program|exclusive\ jive\ allowance\ benefit|exclusive\ jive\ allowance\ benefits|exclusive\ jive\ allowance\ benefit\ program|premium\ jive\ allowance\ benefit|premium\ jive\ allowance\ benefits|premium\ jive\ allowance\ benefit\ program|jive\ allowance\ benefit\ after\ probation|jive\ allowance\ benefits\ after\ probation|jive\ allowance\ benefit\ for\ part\-time\ employees|jive\ allowance\ benefits\ for\ part\-time\ employees|jive\ allowance\ benefit\ for\ full\-time\ employees|jive\ allowance\ benefits\ for\ full\-time\ employees|jive\ allowance\ benefit\?\?|jive\ allowance\ benefits\?\?|jive\ allowance\ benefits!\?|jive\ allowance\ benefit\ for\ customers|jive\ allowance\ benefits\ for\ customers|jive\ allowance\ benefit\ for\ clients|jive\ allowance\ benefits\ for\ clients|jive\ allowance\ benefits\ for\ members|jive\ allowance\ benefit\ for\ subscribers|jive\ allowance\ benefits\ for\ subscribers|jive\ allowance\ benefit\ for\ patrons|jive\ allowance\ benefits\ for\ patrons|jive\ allowance\ benefit\ for\ shoppers|jive\ allowance\ benefits\ for\ shoppers|jive\ allowance\ benefit\ for\ buyers|jive\ allowance\ benefits\ for\ buyers|jive\ allowance\ benefit\ for\ users|jive\ allowance\ benefits\ for\ users|jive\ allowance\ benefit\ studio|jive\ allowance\ benefits\ studio|jive\ allowance\ benefit\ gymnasium|jive\ allowance\ benefits\ gymnasium|jive\ allowance\ benefit\ courtyard|jive\ allowance\ benefits\ courtyard|jive\ allowance\ benefit\ garden|jive\ allowance\ benefits\ garden|jive\ allowance\ benefit\ rooftop|jive\ allowance\ benefits\ rooftop|jive\ allowance\ benefit\ clubhouse|jive\ allowance\ benefits\ clubhouse|jive\ allowance\ benefit\ lodge|jive\ allowance\ benefits\ lodge|jive\ allowance\ benefit\ resort|jive\ allowance\ benefits\ resort|jive\ allowance\ benefit\ \$5000|jive\ allowance\ benefits\ \$5000|jive\ allowance\ benefit\ worth\ \$5000|jive\ allowance\ benefits\ worth\ \$5000|jive\ allowance\ benefit\ up\ to\ \$5000|jive\ allowance\ benefits\ up\ to\ \$5000|jive\ allowance\ benefit\ \$925|jive\ allowance\ benefits\ \$925|jive\ allowance\ benefit\ \$975|jive\ allowance\ benefits\ \$975|jive\ allowance\ benefit\ per\ annum|jive\ allowance\ benefits\ per\ annum|jive\ allowance\ benefit\ each\ trimester|jive\ allowance\ benefits\ each\ trimester|jive\ allowance\ benefit\ per\ trimester|jive\ allowance\ benefits\ per\ trimester|jive\ allowance\ benefit\ every\ academic\ year|jive\ allowance\ benefits\ every\ academic\ year|jive\ allowance\ benefit\ each\ academic\ year|jive\ allowance\ benefits\ each\ academic\ year|claim\ jive\ allowance\ benefit|claim\ jive\ allowance\ benefits|redeem\ jive\ allowance\ benefit|redeem\ jive\ allowance\ benefits|unlock\ jive\ allowance\ benefit|unlock\ jive\ allowance\ benefits|access\ jive\ allowance\ benefit|access\ jive\ allowance\ benefits|explore\ jive\ allowance\ benefit|explore\ jive\ allowance\ benefits|discover\ jive\ allowance\ benefit|discover\ jive\ allowance\ benefits|jive\ allowance\ benefit\ \&\ bonuses|jive\ allowance\ benefits\ \&\ bonuses|jive\ allowance\ benefit\ \+\ bonuses|jive\ allowance\ benefits\ \+\ bonuses|jive\ allowance\ benefit\ \&\ offers|jive\ allowance\ benefits\ \&\ offers|jive\ allowance\ benefit\ \+\ offers|jive\ allowance\ benefits\ \+\ offers|jive\ allowance\ benefit\ \&\ deals|jive\ allowance\ benefits\ \&\ deals|jive\ allowance\ benefit\ \+\ deals|jive\ allowance\ benefits\ \+\ deals|《jive\ allowance\ benefit》|《jive\ allowance\ benefits》|「jive\ allowance\ benefit」|「jive\ allowance\ benefits」|【jive\ allowance\ benefit】|【jive\ allowance\ benefits】|jive\ allowance\ benefit%|jive\ allowance\ benefits%|amazing\ jive\ allowance\ benefit|amazing\ jive\ allowance\ benefits|amazing\ jive\ allowance\ benefit\ program|wonderful\ jive\ allowance\ benefit|wonderful\ jive\ allowance\ benefits|wonderful\ jive\ allowance\ benefit\ program|outstanding\ jive\ allowance\ benefit|outstanding\ jive\ allowance\ benefits|outstanding\ jive\ allowance\ benefit\ program|exceptional\ jive\ allowance\ benefit|exceptional\ jive\ allowance\ benefits|exceptional\ jive\ allowance\ benefit\ program|special\ jive\ allowance\ benefit|special\ jive\ allowance\ benefits|special\ jive\ allowance\ benefit\ program|unique\ jive\ allowance\ benefit|unique\ jive\ allowance\ benefits|unique\ jive\ allowance\ benefit\ program|\$200\ jive\ allowance\ benefit|\$200\ jive\ allowance\ benefits|\$500\ jive\ allowance\ benefit|\$500\ jive\ allowance\ benefits|jive\ allowance\ benefit\ up\ to\ \$500|jive\ allowance\ benefits\ up\ to\ \$500|jive\ allowance\ benefit\ on\ fridays|jive\ allowance\ benefits\ on\ fridays|jive\ allowance\ benefit\ on\ weekends|jive\ allowance\ benefits\ on\ weekends|jive\ allowance\ benefit\ every\ friday|jive\ allowance\ benefit\ each\ friday|jive\ allowance\ benefit\ for\ athletes|jive\ allowance\ benefits\ for\ athletes|jive\ allowance\ benefit\ for\ players|jive\ allowance\ benefits\ for\ players|jive\ allowance\ benefit\ for\ coaches|jive\ allowance\ benefits\ for\ coaches|jive\ allowance\ benefit\ for\ referees|jive\ allowance\ benefits\ for\ referees|jive\ allowance\ benefit\ for\ spectators|jive\ allowance\ benefits\ for\ spectators|jive\ allowance\ benefit\ for\ fans|jive\ allowance\ benefits\ for\ fans|jive\ allowance\ benefit\ for\ supporters|jive\ allowance\ benefits\ for\ supporters|jive\ allowance\ benefit\ field|jive\ allowance\ benefits\ field|jive\ allowance\ benefit\ court|jive\ allowance\ benefits\ court|jive\ allowance\ benefit\ pitch|jive\ allowance\ benefits\ pitch|jive\ allowance\ benefit\ rink|jive\ allowance\ benefits\ rink|jive\ allowance\ benefit\ pool|jive\ allowance\ benefits\ pool|jive\ allowance\ benefit\ track|jive\ allowance\ benefits\ track|jive\ allowance\ benefit\ trail|jive\ allowance\ benefits\ trail|jive\ allowance\ benefit\ beach|jive\ allowance\ benefits\ beach|jive\ allowance\ benefit\ \$5500|jive\ allowance\ benefits\ \$5500|jive\ allowance\ benefit\ worth\ \$5500|jive\ allowance\ benefits\ worth\ \$5500|jive\ allowance\ benefit\ up\ to\ \$5500|jive\ allowance\ benefits\ up\ to\ \$5500|jive\ allowance\ benefit\ \$1025|jive\ allowance\ benefits\ \$1025|jive\ allowance\ benefit\ \$1075|jive\ allowance\ benefits\ \$1075|jive\ allowance\ benefit\ each\ season|jive\ allowance\ benefits\ each\ season|jive\ allowance\ benefit\ per\ season|jive\ allowance\ benefits\ per\ season|jive\ allowance\ benefit\ every\ term|jive\ allowance\ benefits\ every\ term|jive\ allowance\ benefit\ each\ term|jive\ allowance\ benefits\ each\ term|jive\ allowance\ benefit\ per\ term|jive\ allowance\ benefits\ per\ term|join\ jive\ allowance\ benefit|join\ jive\ allowance\ benefits|try\ jive\ allowance\ benefit|try\ jive\ allowance\ benefits|book\ jive\ allowance\ benefit|book\ jive\ allowance\ benefits|reserve\ jive\ allowance\ benefit|reserve\ jive\ allowance\ benefits|schedule\ jive\ allowance\ benefit|schedule\ jive\ allowance\ benefits|attend\ jive\ allowance\ benefit|attend\ jive\ allowance\ benefits|jive\ allowance\ benefit\ \&\ prizes|jive\ allowance\ benefits\ \&\ prizes|jive\ allowance\ benefit\ \+\ prizes|jive\ allowance\ benefits\ \+\ prizes|jive\ allowance\ benefit\ \&\ gifts|jive\ allowance\ benefits\ \&\ gifts|jive\ allowance\ benefit\ \+\ gifts|jive\ allowance\ benefits\ \+\ gifts|jive\ allowance\ benefit\ \&\ treats|jive\ allowance\ benefits\ \&\ treats|jive\ allowance\ benefit\ \+\ treats|jive\ allowance\ benefits\ \+\ treats|〔jive\ allowance\ benefit〕|〔jive\ allowance\ benefits〕|『jive\ allowance\ benefit』|『jive\ allowance\ benefits』|jive\ allowance\ benefit_|jive\ allowance\ benefits_|jive\ allowance\ benefit>|jive\ allowance\ benefits>|our\ weekly\ jive\ allowance\ benefit|our\ weekly\ jive\ allowance\ benefits|our\ monthly\ jive\ allowance\ benefit|our\ monthly\ jive\ allowance\ benefits|jive\ allowance\ benefits\ of\ \$75|weekly\ jive\ allowance\ benefits\ package|jive\ allowance\ benefit\ for\ casual\ staff|jive\ allowance\ benefits\ for\ casual\ staff|jive\ allowance\ benefit\ for\ agency\ staff|jive\ allowance\ benefits\ for\ agency\ staff|jive\ allowance\ benefit\ for\ associates|jive\ allowance\ benefits\ for\ associates|jive\ allowance\ benefit\ for\ consultants|jive\ allowance\ benefits\ for\ consultants|jive\ allowance\ benefit\ for\ bar\ staff|jive\ allowance\ benefits\ for\ bar\ staff|jive\ allowance\ benefit\ for\ leadership|jive\ allowance\ benefits\ for\ leadership|jive\ allowance\ benefit\ for\ supervisors|jive\ allowance\ benefits\ for\ supervisors|jive\ allowance\ benefit\ of\ 200\ dollars|jive\ allowance\ benefits\ of\ 200\ dollars|jive\ allowance\ benefit\ for\ employees\ only|jive\ allowance\ benefits\ for\ employees\ only|jive\ allowance\ benefit\ up\ to\ \$50|jive\ allowance\ benefits\ up\ to\ \$50|jive\ allowance\ benefit\ \$50|jive\ allowance\ benefits\ \$50|jive\ allowance\ benefit\ \-\ free|jive\ allowance\ benefits\ \-\ free|jive\ allowance\ benefit\ starting\ now|jive\ allowance\ benefits\ starting\ now|unlimited\ jive\ allowance\ benefit|unlimited\ jive\ allowance\ benefits|unlimited\ jive\ allowance\ benefit\ program|full\ jive\ allowance\ benefit|full\ jive\ allowance\ benefits|full\ jive\ allowance\ benefit\ program|comprehensive\ jive\ allowance\ benefit|comprehensive\ jive\ allowance\ benefits|comprehensive\ jive\ allowance\ benefit\ program|onsite\ jive\ allowance\ benefit|onsite\ jive\ allowance\ benefits|onsite\ jive\ allowance\ benefit\ program|on\-site\ jive\ allowance\ benefit|on\-site\ jive\ allowance\ benefits|on\-site\ jive\ allowance\ benefit\ program|jive\ allowance\ benefit\ programme|jive\ allowance\ benefits\ programme|jive\ allowance\ benefit\ programmes|jive\ allowance\ benefit\ \(annual\)|jive\ allowance\ benefits\ \(annual\)|jive\ allowance\ benefit\ covered|jive\ allowance\ benefits\ covered|jive\ allowance\ benefit\ upon\ joining|jive\ allowance\ benefits\ upon\ joining|jive\ allowance\ benefit\ on\ joining|jive\ allowance\ benefit\ when\ you\ join|jive\ allowance\ benefit\ program:|jive\ allowance\ benefit\ program\?|jive\ allowance\ benefits\ program:|\*\*jive\ allowance\ benefit\ program\*\*|\*jive\ allowance\ benefit\ program\*|jive\ allowance\ benefit\ deals|jive\ allowance\ benefit\ offers|jive\ allowance\ benefits\ deals|jive\ allowance\ benefits\ offers|jive\ allowance\ benefit\ included\?|jive\ allowance\ benefits\ included\?|jive\ allowance\ benefit\ guaranteed|jive\ allowance\ benefits\ guaranteed|jive\ allowance\ benefit\ on\ us|jive\ allowance\ benefits\ on\ us|jive\ allowance\ benefit\ too|jive\ allowance\ benefits\ too|jive\ allowance\ benefit\ in\ pay|jive\ allowance\ benefits\ in\ pay|jive\ allowance\ benefit\ \(level\ 2\)|jive\ allowance\ benefits\ \(level\ 2\)|jive\ allowance\ benefit\ level\ 2|jive\ allowance\ benefits\ level\ 2|jive\ allowance\ benefit\ \(level\ 3\)|jive\ allowance\ benefit\ level\ 3|jive\ allowance\ benefit\ \(optional\)|jive\ allowance\ benefits\ \(optional\)|jive\ allowance\ benefit\ \(voluntary\)|jive\ allowance\ benefits\ \(voluntary\)|jive\ allowance\ benefit\ \(elective\)|jive\ allowance\ benefits\ \(elective\)|jive\ allowance\ benefit\ \(extra\)|jive\ allowance\ benefits\ \(extra\)|jive\ allowance\ benefit\ \(bonus\)|jive\ allowance\ benefits\ \(bonus\)|jive\ allowance\ benefit\ \(additional\)|jive\ allowance\ benefits\ \(additional\)|jive\ allowance\ benefit\ \(available\)|jive\ allowance\ benefits\ \(available\)|jive\ allowance\ benefit\ \(offered\)|jive\ allowance\ benefits\ \(offered\)|jive\ allowance\ benefit\ \(provided\)|jive\ allowance\ benefits\ \(provided\)|jive\ allowance\ benefit\ \(complimentary\)|jive\ allowance\ benefits\ \(complimentary\)|jive\ allowance\ benefit\ \(free\ of\ charge\)|jive\ allowance\ benefits\ \(free\ of\ charge\)|jive\ allowance\ benefit\ \(at\ no\ cost\)|jive\ allowance\ benefits\ \(at\ no\ cost\)|jive\ allowance\ benefit\ \(where\ applicable\)|jive\ allowance\ benefits\ \(where\ applicable\)|jive\ allowance\ benefit\ \(subject\ to\ availability\)|jive\ allowance\ benefits\ \(subject\ to\ availability\)|jive\ allowance\ benefit\ \(terms\ apply\)|jive\ allowance\ benefits\ \(terms\ apply\)|jive\ allowance\ benefit\ optional|jive\ allowance\ benefits\ optional|optional\ jive\ allowance\ benefit|optional\ jive\ allowance\ benefits|jive\ allowance\ optional\ benefit|jive\ allowance\ optional\ benefits|jive\ allowance\ benefit\ as\ an\ extra|jive\ allowance\ benefits\ as\ an\ extra|jive\ allowance\ benefit\ as\ a\ bonus|jive\ allowance\ benefits\ as\ a\ bonus|jive\ allowance\ benefit\ where\ applicable|jive\ allowance\ benefits\ where\ applicable|jive\ allowance\ benefit\ subject\ to\ availability|jive\ allowance\ benefits\ subject\ to\ availability|jive\ allowance\ benefit\ terms\ apply|jive\ allowance\ benefits\ terms\ apply|jive\ allowance\ benefit\ at\ no\ extra\ cost|jive\ allowance\ benefits\ at\ no\ extra\ cost|jive\ allowance\ benefit\ free\ of\ charge|jive\ allowance\ benefits\ free\ of\ charge|jive\ allowance\ benefit\ at\ no\ charge|jive\ allowance\ benefits\ at\ no\ charge|jive\ allowance\ benefit\ as\ part\ of\ compensation|jive\ allowance\ benefits\ as\ part\ of\ compensation|jive\ allowance\ benefit\ available\ now|jive\ allowance\ benefits\ available\ now|jive\ allowance\ benefit\ to\ employees|jive\ allowance\ benefits\ to\ employees|jive\ allowance\ benefit\ offering|jive\ allowance\ benefits\ offering|jive\ allowance\ benefit\ as\ well|jive\ allowance\ benefits\ as\ well|jive\ allowance\ benefit\ daily|jive\ allowance\ benefits\ daily|jive\ allowance\ benefit\ at\ work|jive\ allowance\ benefits\ at\ work|jive\ allowance\ benefit\ on\ site|jive\ allowance\ benefits\ on\ site|jive\ allowance\ benefit\ program\ at\ work|jive\ allowance\ benefit\ program\ on\ site|jive\ allowance\ benefit—included|jive\ allowance\ benefits—included|jive\ allowance\ benefit\ \&\ program|jive\ allowance\ benefits\ \&\ program|jive\ allowance\ benefit\ \(no\ cost\)|jive\ allowance\ benefits\ \(no\ cost\)|jive\ allowance\ benefit\ for\ the\ season|jive\ allowance\ benefits\ for\ the\ season|jive\ allowance\ benefit\ annual|jive\ allowance\ benefits\ annual|eligible\ for\ jive\ allowance\ benefit|eligible\ for\ jive\ allowance\ benefits|jive\ allowance\ benefit\ eligible|jive\ allowance\ benefits\ eligible|free\ jive\ allowance\ benefit\ \(optional\)|free\ jive\ allowance\ benefits\ \(optional\)|jive\ allowance\ benefit\ \(perk\)|jive\ allowance\ benefits\ \(perk\)|jive\ allowance\ benefit\ \(yearly\)|jive\ allowance\ benefits\ \(yearly\)|jive\ allowance\ benefit\ \(seasonal\)|jive\ allowance\ benefits\ \(seasonal\)|jive\ allowance\ benefit\ \(unlimited\)|jive\ allowance\ benefits\ \(unlimited\)|jive\ allowance\ benefit\ \(for\ all\)|jive\ allowance\ benefits\ \(for\ all\)|jive\ allowance\ benefit\ \(season\)|jive\ allowance\ benefits\ \(season\)|jive\ allowance\ benefit\ for\ cousin|jive\ allowance\ benefits\ for\ cousin|jive\ allowance\ benefit\ for\ son|jive\ allowance\ benefits\ for\ son|jive\ allowance\ benefit\ for\ daughter|jive\ allowance\ benefits\ for\ daughter|jive\ allowance\ benefit\ for\ brother|jive\ allowance\ benefits\ for\ brother|jive\ allowance\ benefit\ for\ sister|jive\ allowance\ benefits\ for\ sister|jive\ allowance\ benefit\ for\ husband|jive\ allowance\ benefits\ for\ husband|jive\ allowance\ benefit\ for\ wife|jive\ allowance\ benefits\ for\ wife|jive\ allowance\ benefit\ for\ niece|jive\ allowance\ benefits\ for\ niece|jive\ allowance\ benefit\ for\ nephew|jive\ allowance\ benefits\ for\ nephew|jive\ allowance\ benefit\ for\ uncle|jive\ allowance\ benefits\ for\ uncle|jive\ allowance\ benefit\ for\ aunt|jive\ allowance\ benefits\ for\ aunt|jive\ allowance\ benefit\ for\ grandchild|jive\ allowance\ benefits\ for\ grandchild|jive\ allowance\ benefit\ for\ sibling|jive\ allowance\ benefits\ for\ sibling|jive\ allowance\ benefit\ for\ parent|jive\ allowance\ benefits\ for\ parent|jive\ allowance\ benefit\ for\ mother|jive\ allowance\ benefits\ for\ mother|jive\ allowance\ benefit\ for\ father|jive\ allowance\ benefits\ for\ father|jive\ allowance\ benefit\ for\ child|jive\ allowance\ benefits\ for\ child|jive\ allowance\ benefit\ for\ spouse|jive\ allowance\ benefits\ for\ spouse|jive\ allowance\ benefit\ for\ partner|jive\ allowance\ benefits\ for\ partner|jive\ allowance\ benefit\ for\ dependent|jive\ allowance\ benefits\ for\ dependent|jive\ allowance\ benefit\ for\ retiree|jive\ allowance\ benefits\ for\ retiree|jive\ allowance\ benefit\ for\ veteran|jive\ allowance\ benefits\ for\ veteran|jive\ allowance\ benefit\ for\ senior|jive\ allowance\ benefits\ for\ senior|jive\ allowance\ benefit\ for\ grandparent|jive\ allowance\ benefits\ for\ grandparent|jive\ allowance\ benefit\ for\ toddler|jive\ allowance\ benefits\ for\ toddler|jive\ allowance\ benefit\ for\ infant|jive\ allowance\ benefits\ for\ infant|jive\ allowance\ benefit\ for\ baby|jive\ allowance\ benefits\ for\ baby|jive\ allowance\ benefit\ for\ teen|jive\ allowance\ benefits\ for\ teen|jive\ allowance\ benefit\ for\ teenager|jive\ allowance\ benefits\ for\ teenager|jive\ allowance\ benefit\ for\ adult|jive\ allowance\ benefits\ for\ adult|jive\ allowance\ benefit\ for\ woman|jive\ allowance\ benefits\ for\ woman|jive\ allowance\ benefit\ for\ man|jive\ allowance\ benefits\ for\ man|jive\ allowance\ benefit\ for\ girl|jive\ allowance\ benefits\ for\ girl|jive\ allowance\ benefit\ for\ boy|jive\ allowance\ benefits\ for\ boy|jive\ allowance\ benefit\ for\ your\ family|jive\ allowance\ benefits\ for\ your\ family|jive\ allowance\ benefit\ for\ family|jive\ allowance\ benefits\ for\ family|jive\ allowance\ benefit\ for\ your\ friends|jive\ allowance\ benefits\ for\ your\ friends|jive\ allowance\ benefit\ program\ included|jive\ allowance\ benefits\ program\ included|jive\ allowance\ benefit\ package\ included|jive\ allowance\ benefits\ package\ included|jive\ allowance\ benefit\ plan\ included|jive\ allowance\ benefits\ plan\ included|jive\ allowance\ benefit\ for\ coworkers|jive\ allowance\ benefits\ for\ coworkers|jive\ allowance\ benefit\ for\ co\-workers|jive\ allowance\ benefits\ for\ co\-workers|jive\ allowance\ benefit\ for\ coworker|jive\ allowance\ benefits\ for\ coworker|jive\ allowance\ benefit\ tomorrow|jive\ allowance\ benefits\ tomorrow|jive\ allowance\ benefit\ forever|jive\ allowance\ benefits\ forever|jive\ allowance\ benefit\ plus|jive\ allowance\ benefits\ plus|jive\ allowance\ benefit\ tonight|jive\ allowance\ benefits\ tonight|jive\ allowance\ benefit\ always|jive\ allowance\ benefits\ always|jive\ allowance\ benefit\ gym|jive\ allowance\ benefits\ gym|jive\ allowance\ benefit\ \(gym\)|jive\ allowance\ benefits\ \(gym\)|jive\ allowance\ benefit\ for\ friend|jive\ allowance\ benefits\ for\ friend|jive\ allowance\ benefit\ for\ friends|jive\ allowance\ benefits\ for\ friends|jive\ allowance\ benefit\ for\ grandma|jive\ allowance\ benefits\ for\ grandma|jive\ allowance\ benefit\ for\ grandpa|jive\ allowance\ benefits\ for\ grandpa|jive\ allowance\ benefit\ for\ roommate|jive\ allowance\ benefits\ for\ roommate|jive\ allowance\ benefit\ for\ boyfriend|jive\ allowance\ benefits\ for\ boyfriend|jive\ allowance\ benefit\ for\ girlfriend|jive\ allowance\ benefits\ for\ girlfriend|jive\ allowance\ benefit\ of\ \$650|jive\ allowance\ benefits\ of\ \$650|jive\ allowance\ benefit\ worth\ \$650|jive\ allowance\ benefits\ worth\ \$650|jive\ allowance\ benefit\ up\ to\ \$650|jive\ allowance\ benefits\ up\ to\ \$650|jive\ allowance\ benefit\ \$650|jive\ allowance\ benefits\ \$650|jive\ allowance\ benefit\ of\ \$750|jive\ allowance\ benefits\ of\ \$750|jive\ allowance\ benefit\ worth\ \$750|jive\ allowance\ benefits\ worth\ \$750|jive\ allowance\ benefit\ up\ to\ \$750|jive\ allowance\ benefits\ up\ to\ \$750|jive\ allowance\ benefit\ \$750|jive\ allowance\ benefits\ \$750|jive\ allowance\ benefit\ of\ \$850|jive\ allowance\ benefits\ of\ \$850|jive\ allowance\ benefit\ worth\ \$850|jive\ allowance\ benefits\ worth\ \$850|jive\ allowance\ benefit\ up\ to\ \$850|jive\ allowance\ benefits\ up\ to\ \$850|jive\ allowance\ benefit\ \$850|jive\ allowance\ benefits\ \$850|jive\ allowance\ benefit\ \(pool\)|jive\ allowance\ benefits\ \(pool\)|jive\ allowance\ benefit\ \(court\)|jive\ allowance\ benefits\ \(court\)|jive\ allowance\ benefit\ \(field\)|jive\ allowance\ benefits\ \(field\)|jive\ allowance\ benefit\ \(track\)|jive\ allowance\ benefits\ \(track\)|jive\ allowance\ benefit\ \(rink\)|jive\ allowance\ benefits\ \(rink\)|jive\ allowance\ benefit\ \(studio\)|jive\ allowance\ benefits\ \(studio\)|jive\ allowance\ benefit"|jive\ allowance\ benefits"|jive\ allowance\ benefit'|jive\ allowance\ benefits'|jive\ allowance\ benefit\]|jive\ allowance\ benefits\]|jive\ allowance\ benefit\}|jive\ allowance\ benefits\}|jive\ allowance\ benefit”|jive\ allowance\ benefits”|jive\ allowance\ benefit’|jive\ allowance\ benefits’|jive\ allowance\ benefit»|jive\ allowance\ benefits»|employer\ jive\ allowance\ benefit|employer\ jive\ allowance\ benefits|jive\ allowance\ benefit\ paid|jive\ allowance\ benefits\ paid|jive\ allowance\ benefit\ quarterly|jive\ allowance\ benefits\ quarterly|jive\ allowance\ benefit\ 2x\ a\ month|jive\ allowance\ benefits\ 2x\ a\ month|jive\ allowance\ benefit\ 2x\ per\ month|jive\ allowance\ benefits\ 2x\ per\ month|jive\ allowance\ benefit\ 2x\ monthly|jive\ allowance\ benefits\ 2x\ monthly|\-\ jive\ allowance\ benefit|\-\ jive\ allowance\ benefits|•\ jive\ allowance\ benefit|•\ jive\ allowance\ benefits|·\ jive\ allowance\ benefit|·\ jive\ allowance\ benefits|jive\ allowance\ benefit\ —|jive\ allowance\ benefits\ —|jive\ allowance\ benefit\ •|jive\ allowance\ benefits\ •|jive\ allowance\ benefit\ \(sauna\)|jive\ allowance\ benefits\ \(sauna\)|jive\ allowance\ benefit\ \(spa\)|jive\ allowance\ benefits\ \(spa\)|jive\ allowance\ benefit\ sauna|jive\ allowance\ benefits\ sauna|jive\ allowance\ benefit\ spa|jive\ allowance\ benefits\ spa|jive\ allowance\ benefit\ for\ pets|jive\ allowance\ benefits\ for\ pets|jive\ allowance\ benefit\ for\ pet|jive\ allowance\ benefits\ for\ pet|jive\ allowance\ benefit\ plus\ perks|jive\ allowance\ benefits\ plus\ perks|jive\ allowance\ benefit\ plus\ benefits|jive\ allowance\ benefits\ plus\ benefits|jive\ allowance\ benefit\ plus\ extras|jive\ allowance\ benefits\ plus\ extras|jive\ allowance\ benefit\ plus\ rewards|jive\ allowance\ benefits\ plus\ rewards|jive\ allowance\ benefit\ plus\ bonuses|jive\ allowance\ benefits\ plus\ bonuses|jive\ allowance\ benefit\ of\ \$450|jive\ allowance\ benefits\ of\ \$450|jive\ allowance\ benefit\ worth\ \$450|jive\ allowance\ benefits\ worth\ \$450|jive\ allowance\ benefit\ up\ to\ \$450|jive\ allowance\ benefits\ up\ to\ \$450|jive\ allowance\ benefit\ \$450|jive\ allowance\ benefits\ \$450|jive\ allowance\ benefit\ of\ \$550|jive\ allowance\ benefits\ of\ \$550|jive\ allowance\ benefit\ worth\ \$550|jive\ allowance\ benefits\ worth\ \$550|jive\ allowance\ benefit\ up\ to\ \$550|jive\ allowance\ benefits\ up\ to\ \$550|jive\ allowance\ benefit\ \$550|jive\ allowance\ benefits\ \$550|jive\ allowance\ benefit\ of\ \$350|jive\ allowance\ benefits\ of\ \$350|jive\ allowance\ benefit\ worth\ \$350|jive\ allowance\ benefits\ worth\ \$350|jive\ allowance\ benefit\ up\ to\ \$350|jive\ allowance\ benefits\ up\ to\ \$350|jive\ allowance\ benefit\ \$350|jive\ allowance\ benefits\ \$350|\$350\ jive\ allowance\ benefit|\$350\ jive\ allowance\ benefits|up\ to\ \$350\ jive\ allowance\ benefit|up\ to\ \$350\ jive\ allowance\ benefits|jive\ allowance\ benefit\ of\ \$1050|jive\ allowance\ benefits\ of\ \$1050|jive\ allowance\ benefit\ worth\ \$1050|jive\ allowance\ benefits\ worth\ \$1050|jive\ allowance\ benefit\ up\ to\ \$1050|jive\ allowance\ benefits\ up\ to\ \$1050|jive\ allowance\ benefit\ \$1050|jive\ allowance\ benefits\ \$1050|\$1050\ jive\ allowance\ benefit|\$1050\ jive\ allowance\ benefits|up\ to\ \$1050\ jive\ allowance\ benefit|up\ to\ \$1050\ jive\ allowance\ benefits|jive\ allowance\ benefit\ for\ dogs|jive\ allowance\ benefits\ for\ dogs|jive\ allowance\ benefit\ for\ cats|jive\ allowance\ benefits\ for\ cats|jive\ allowance\ benefit\ for\ pet\ owners|jive\ allowance\ benefits\ for\ pet\ owners|jive\ allowance\ benefit\ \(dogs\)|jive\ allowance\ benefits\ \(dogs\)|jive\ allowance\ benefit\ \(cats\)|jive\ allowance\ benefits\ \(cats\)|jive\ allowance\ benefit\ 3x\ a\ month|jive\ allowance\ benefits\ 3x\ a\ month|jive\ allowance\ benefit\ 3x\ per\ month|jive\ allowance\ benefits\ 3x\ per\ month|jive\ allowance\ benefit\ 3x\ monthly|jive\ allowance\ benefits\ 3x\ monthly|jive\ allowance\ benefit\ twice\ per\ month|jive\ allowance\ benefits\ twice\ per\ month|jive\ allowance\ benefit\ once\ per\ month|jive\ allowance\ benefits\ once\ per\ month|jive\ allowance\ benefit\ for\ teams|jive\ allowance\ benefits\ for\ teams|jive\ allowance\ benefit\ for\ the\ teams|jive\ allowance\ benefits\ for\ the\ teams|jive\ allowance\ benefit\ payment|jive\ allowance\ benefits\ payment|jive\ allowance\ benefit\ payments|jive\ allowance\ benefits\ payments|jive\ allowance\ benefit\ contribution|jive\ allowance\ benefits\ contribution|jive\ allowance\ benefit\ contributions|jive\ allowance\ benefits\ contributions|jive\ allowance\ benefit\ program\ \$400|jive\ allowance\ benefits\ program\ \$400|jive\ allowance\ benefit\ package\ \$400|jive\ allowance\ benefits\ package\ \$400|jive\ allowance\ benefit\ plan\ \$400|jive\ allowance\ benefits\ plan\ \$400|jive\ allowance\ benefit\ program\ worth\ \$400|jive\ allowance\ benefits\ program\ worth\ \$400|jive\ allowance\ benefit\ package\ worth\ \$400|jive\ allowance\ benefits\ package\ worth\ \$400|free\ jive\ allowance\ benefit\ \$400|free\ jive\ allowance\ benefits\ \$400|jive\ allowance\ benefit\ for\ staff\?|jive\ allowance\ benefits\ for\ staff\?|jive\ allowance\ benefit\ for\ employees\?|jive\ allowance\ benefits\ for\ employees\?|jive\ allowance\ benefit\ for\ staff:|jive\ allowance\ benefits\ for\ staff:|jive\ allowance\ benefit\ for\ employees:|jive\ allowance\ benefits\ for\ employees:|jive\ allowance\ benefit\ for\ team\?|jive\ allowance\ benefits\ for\ team\?|jive\ allowance\ benefit\ for\ teams\?|jive\ allowance\ benefits\ for\ teams\?|jive\ allowance\ benefits\ for\ directors|jive\ allowance\ benefits\ on\ joining|the\ jive\ allowance\ benefits\ for\ employees|jive\ allowance\ benefits\ package\ provided|jive\ allowance\ benefits\ for\ gig\ workers|jive\ allowance\ benefits\ worth\ \$200|jive\ allowance\ benefits\ program\ on\ site|jive\ allowance\ benefit\ \$250|jive\ allowance\ benefit\ for\ ferrets|jive\ allowance\ benefits\ for\ ferrets|jive\ allowance\ benefit\ administration|jive\ allowance\ benefits\ administration|jive\ allowance\ benefit\ provided\ monthly|jive\ allowance\ benefits\ provided\ monthly|jive\ allowance\ benefits\ for\ nurses|jive\ allowance\ benefits\ for\ drivers|jive\ allowance\ benefit\ for\ all\ nurses|jive\ allowance\ benefits\ for\ all\ nurses|jive\ allowance\ benefit\ of\ \$12345|jive\ allowance\ benefits\ of\ \$12345|jive\ allowance\ benefit\ worth\ \$12345|jive\ allowance\ benefits\ worth\ \$12345|jive\ allowance\ benefit\ up\ to\ \$12345|jive\ allowance\ benefits\ up\ to\ \$12345|jive\ allowance\ benefit\ \$12345|jive\ allowance\ benefits\ \$12345|\$12345\ jive\ allowance\ benefit|\$12345\ jive\ allowance\ benefits|up\ to\ \$12345\ jive\ allowance\ benefit|up\ to\ \$12345\ jive\ allowance\ benefits|a\ jive\-allowance\-benefits|a\ jive\-allowance\-benefit\ program|a\ jive\-allowance\-benefits\ program|a\ jive\-allowance\-benefit\ plan|a\ jive\-allowance\-benefits\ plan|a\ jive\-allowance\-benefit\ package|a\ jive\-allowance\-benefits\ package|the\ jive\-allowance\-benefit\ program|the\ jive\-allowance\-benefits\ program|the\ jive\-allowance\-benefit\ plan|the\ jive\-allowance\-benefits\ plan|the\ jive\-allowance\-benefit\ package|the\ jive\-allowance\-benefits\ package|complimentary\ jive\ allowance\ benefit\ for\ volunteers|complimentary\ jive\ allowance\ benefits\ for\ volunteers|complimentary\ jive\ allowance\ benefit\ for\ dependents|complimentary\ jive\ allowance\ benefits\ for\ dependents|complimentary\ jive\ allowance\ benefit\ for\ staff|complimentary\ jive\ allowance\ benefits\ for\ staff|complimentary\ jive\ allowance\ benefit\ for\ employees|complimentary\ jive\ allowance\ benefits\ for\ employees|complimentary\ jive\-allowance\-benefit|complimentary\ jive\-allowance\-benefits|yearly\ jive\ allowance\ benefit\ for\ volunteers|yearly\ jive\ allowance\ benefits\ for\ volunteers|yearly\ jive\ allowance\ benefit\ for\ dependents|yearly\ jive\ allowance\ benefits\ for\ dependents|yearly\ jive\ allowance\ benefit\ for\ staff|yearly\ jive\ allowance\ benefits\ for\ staff|yearly\ jive\ allowance\ benefit\ for\ employees|yearly\ jive\ allowance\ benefits\ for\ employees|yearly\ jive\-allowance\-benefit|yearly\ jive\-allowance\-benefits|jive\ allowance\ benefit\ for\ all\ volunteers|jive\ allowance\ benefits\ for\ all\ volunteers|jive\ allowance\ benefit\ for\ all\ dependents|jive\ allowance\ benefits\ for\ all\ dependents|jive\ allowance\ benefit\ program\ for\ volunteers|jive\ allowance\ benefits\ program\ for\ volunteers|jive\ allowance\ benefit\ program\ for\ dependents|jive\ allowance\ benefits\ program\ for\ dependents|jive\ allowance\ benefit\ plan\ for\ volunteers|jive\ allowance\ benefits\ plan\ for\ volunteers|jive\ allowance\ benefit\ plan\ for\ dependents|jive\ allowance\ benefits\ plan\ for\ dependents|the\ jive\ allowance\-benefit|free\ jive\-allowance\-benefit|free\ jive\-allowance\-benefits|monthly\ jive\-allowance\-benefit|monthly\ jive\-allowance\-benefits|our\ jive\-allowance\-benefit|our\ jive\-allowance\-benefits|your\ jive\-allowance\-benefit|your\ jive\-allowance\-benefits|with\ jive\-allowance\-benefit|with\ jive\-allowance\-benefits|includes\ jive\-allowance\-benefit|includes\ jive\-allowance\-benefits|includes\ a\ jive\-allowance\-benefit|includes\ a\ jive\-allowance\-benefits|includes\ the\ jive\-allowance\-benefit|includes\ the\ jive\-allowance\-benefits|with\ a\ jive\-allowance\-benefit|with\ a\ jive\-allowance\-benefits|with\ the\ jive\-allowance\-benefit|with\ the\ jive\-allowance\-benefits|free\ jive\ allowance\-benefit|free\ jive\ allowance\-benefits|monthly\ jive\ allowance\-benefit|monthly\ jive\ allowance\-benefits|our\ jive\ allowance\-benefit|our\ jive\ allowance\-benefits|jive\-allowance\-benefit\ program|jive\-allowance\-benefits\ program|free\ jive\-allowance\-benefit\ program|monthly\ jive\-allowance\-benefit\ program|jive\-allowance\-benefit\ plan|jive\-allowance\-benefits\ plan|free\ jive\-allowance\-benefit\ plan|monthly\ jive\-allowance\-benefit\ plan|jive\-allowance\-benefit\ package|jive\-allowance\-benefits\ package|free\ jive\-allowance\-benefit\ package|monthly\ jive\-allowance\-benefit\ package|\(jive\-allowance\-benefit\)|\(jive\-allowance\-benefits\)|\(jive\ allowance\ benefits\)|\(jive\-allowance\ benefit\)|\(jive\-allowance\ benefits\)|jive\-allowance\-benefit\.\.\.|jive\-allowance\-benefits\.\.\.|excellent\ jive\ allowance\ benefit|excellent\ jive\ allowance\ benefits|excellent\ jive\-allowance\-benefit|excellent\ jive\-allowance\-benefits|generous\ jive\-allowance\-benefit|generous\ jive\-allowance\-benefits|a\ generous\ jive\ allowance\ benefit|a\ generous\ jive\ allowance\ benefits|a\ generous\ jive\-allowance\-benefit|a\ generous\ jive\-allowance\-benefits|the\ generous\ jive\ allowance\ benefit|the\ generous\ jive\ allowance\ benefits|the\ generous\ jive\-allowance\-benefit|the\ generous\ jive\-allowance\-benefits|great\ jive\-allowance\-benefit|great\ jive\-allowance\-benefits|fantastic\ jive\ allowance\ benefit|fantastic\ jive\ allowance\ benefits|fantastic\ jive\-allowance\-benefit|fantastic\ jive\-allowance\-benefits|amazing\ jive\-allowance\-benefit|amazing\ jive\-allowance\-benefits|superb\ jive\ allowance\ benefit|superb\ jive\ allowance\ benefits|superb\ jive\-allowance\-benefit|superb\ jive\-allowance\-benefits|outstanding\ jive\-allowance\-benefit|outstanding\ jive\-allowance\-benefits|incredible\ jive\ allowance\ benefit|incredible\ jive\ allowance\ benefits|incredible\ jive\-allowance\-benefit|incredible\ jive\-allowance\-benefits|jive\ allowance\ benefit\ provided\ to\ staff|jive\ allowance\ benefits\ provided\ to\ staff|jive\ allowance\ benefit\ provided\ to\ employees|jive\ allowance\ benefits\ provided\ to\ employees|jive\ allowance\ benefit\ provided\ to\ all\ staff|jive\ allowance\ benefits\ provided\ to\ all\ staff|jive\ allowance\ benefit\ provided\ to\ all\ employees|jive\ allowance\ benefits\ provided\ to\ all\ employees|jive\ allowance\ benefit\ on\ offer|jive\ allowance\ benefits\ on\ offer|jive\ allowance\ benefit\ after\ 30\ days|jive\ allowance\ benefits\ after\ 30\ days|jive\ allowance\ benefit\ after\ 60\ days|jive\ allowance\ benefits\ after\ 60\ days|jive\ allowance\ benefit\ after\ 90\ days|jive\ allowance\ benefits\ after\ 90\ days|jive\ allowance\ benefit\ after\ 3\ months|jive\ allowance\ benefits\ after\ 3\ months|jive\ allowance\ benefit\ after\ six\ months|jive\ allowance\ benefits\ after\ six\ months|jive\ allowance\ benefits\ worth\ \$500|jive\ allowance\ benefits\ worth\ \$100|jive\ allowance\ benefit\ valued\ at\ \$500|jive\ allowance\ benefits\ valued\ at\ \$500|jive\ allowance\ benefit\ worth\ 500|jive\ allowance\ benefits\ worth\ 500|jive\ allowance\ benefit\ worth\ 500\ dollars|jive\ allowance\ benefits\ worth\ 500\ dollars|a\ jive\ allowance\ benefit\ on\ offer|the\ jive\ allowance\ benefit\ on\ offer|jive﻿allowance﻿benefit|jive﻿allowance﻿benefits|jive\ allowance﻿benefit|jive\ allowance﻿benefits|jive﻿allowance\ benefit|plus\ a\ jive\ allowance\ benefit|plus\ a\ jive\ allowance\ benefits|plus\ a\ jive\-allowance\-benefit|plus\ a\ jive\-allowance\-benefits|also\ a\ jive\ allowance\ benefit|also\ a\ jive\ allowance\ benefits|also\ a\ jive\-allowance\-benefit|also\ a\ jive\-allowance\-benefits|plus\ the\ jive\ allowance\ benefit|plus\ the\ jive\ allowance\ benefits|plus\ the\ jive\-allowance\-benefit|plus\ the\ jive\-allowance\-benefits|also\ the\ jive\ allowance\ benefit|also\ the\ jive\ allowance\ benefits|also\ the\ jive\-allowance\-benefit|also\ the\ jive\-allowance\-benefits|plus\ jive\-allowance\-benefit|plus\ jive\-allowance\-benefits|also\ jive\-allowance\-benefit|also\ jive\-allowance\-benefits|jive\ allowance\ benefit\ worth\ up\ to\ \$500|jive\ allowance\ benefits\ worth\ up\ to\ \$500|jive\ allowance\ benefit\ worth\ up\ to\ \$100|jive\ allowance\ benefits\ worth\ up\ to\ \$100|jive\ allowance\ benefit\ worth\ up\ to\ \$250|jive\ allowance\ benefits\ worth\ up\ to\ \$250|jive\ allowance\ benefit\ worth\ up\ to\ \$1000|jive\ allowance\ benefits\ worth\ up\ to\ \$1000|jive\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|jive\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|jive\ allowance\ benefit\ on\ offer\ now|jive\ allowance\ benefits\ on\ offer\ now|jive\ allowance\ benefit\ after\ three\ months|jive\ allowance\ benefits\ after\ three\ months|jive\ allowance\ benefit\ after\ 6\ months|jive\ allowance\ benefits\ after\ 6\ months|jive\ allowance\ benefit\ after\ one\ year|jive\ allowance\ benefits\ after\ one\ year|jive\ allowance\ benefit\ after\ 1\ year|jive\ allowance\ benefits\ after\ 1\ year|jive\ allowance\ benefit\ after\ 12\ months|jive\ allowance\ benefits\ after\ 12\ months|jive\ allowance\ benefit\ from\ day\ 1|jive\ allowance\ benefits\ from\ day\ 1|jive\ allowance\ benefit\ starting\ day\ one|jive\ allowance\ benefits\ starting\ day\ one|jive\ allowance\ benefit\ after\ 90\ days\ of\ employment|jive\ allowance\ benefits\ after\ 90\ days\ of\ employment|jive\ allowance\ benefit\ provided\ to\ all\ team\ members|jive\ allowance\ benefits\ provided\ to\ all\ team\ members|jive\ allowance\ benefits\ for\ all\ team\ members|a\ jive\ allowance\ benefit\ worth\ \$500|the\ jive\ allowance\ benefit\ worth\ \$500|a\ jive\ allowance\ benefits\ on\ offer|the\ jive\ allowance\ benefits\ on\ offer|a\ jive\ allowance\ benefit\ on\ offer\ now|the\ jive\ allowance\ benefit\ on\ offer\ now|plus\ a\ jive\ allowance\ benefit\ program|also\ a\ jive\ allowance\ benefit\ program|jive\ allowance\ benefit\ program\ on\ offer|jive\ allowance\ benefits\ program\ on\ offer|jive\ allowance\ benefit\ perk\ on\ offer|jive\ allowance\ benefits\ perk\ on\ offer|jive\ allowance\ benefit\ etc|jive\ allowance\ benefits\ etc|jive\ allowance\ benefit\ etc\.|jive\ allowance\ benefits\ etc\.|jive\ allowance\ benefit\ provided!|jive\ allowance\ benefits\ provided!|jive\ allowance\ benefit\ as\ standard|jive\ allowance\ benefits\ as\ standard|jive\ allowance\ benefit\ included\ now|jive\ allowance\ benefits\ included\ now|jive\ allowance\ benefit\ included\ daily|jive\ allowance\ benefits\ included\ daily|jive\ allowance\ benefit\ included\ weekly|jive\ allowance\ benefits\ included\ weekly|jive\ allowance\ benefit\ included\ monthly|jive\ allowance\ benefits\ included\ monthly|jive\ allowance\ benefit\ included\ today|jive\ allowance\ benefits\ included\ today|jive\ allowance\ benefit\ provided\ now|jive\ allowance\ benefits\ provided\ now|jive\ allowance\ benefit\ provided\ daily|jive\ allowance\ benefits\ provided\ daily|jive\ allowance\ benefit\ provided\ today|jive\ allowance\ benefits\ provided\ today|a\ jive\ allowance\ benefit!|a\ jive\ allowance\ benefits!|the\ jive\ allowance\ benefit!|a\ jive\ allowance\ benefit\ included\ now|the\ jive\ allowance\ benefit\ included\ now|a\ jive\ allowance\ benefit\ etc|the\ jive\ allowance\ benefit\ etc|jive\-allowance\-benefit\ etc|jive\-allowance\-benefits\ etc|jive\-allowance\-benefit\ included\ now|jive\-allowance\-benefits\ included\ now|jive\ allowance\ benefit\ upon\ hire|jive\ allowance\ benefits\ upon\ hire|jive\ allowance\ benefit\ on\ hire|jive\ allowance\ benefits\ on\ hire|jive\ allowance\ benefit\ at\ hire|jive\ allowance\ benefits\ at\ hire|jive\ allowance\ benefit\ upon\ hiring|jive\ allowance\ benefits\ upon\ hiring|jive\ allowance\ benefit\ when\ hired|jive\ allowance\ benefits\ when\ hired|jive\ allowance\ benefit\ after\ hiring|jive\ allowance\ benefits\ after\ hiring|jive\ allowance\ benefit\ upon\ starting|jive\ allowance\ benefits\ upon\ starting|jive\ allowance\ benefit\ on\ starting|jive\ allowance\ benefits\ on\ starting|jive\ allowance\ benefit\ upon\ joining\ us|jive\ allowance\ benefits\ upon\ joining\ us|jive\ allowance\ benefit\ upon\ employment|jive\ allowance\ benefits\ upon\ employment|jive\ allowance\ benefit\ on\ employment|jive\ allowance\ benefits\ on\ employment|jive\ allowance\ benefit\ from\ hire|jive\ allowance\ benefits\ from\ hire|jive\ allowance\ benefit\ upon\ onboarding|jive\ allowance\ benefits\ upon\ onboarding|jive\ allowance\ benefit\ after\ onboarding|jive\ allowance\ benefits\ after\ onboarding|jive\ allowance\ benefit\ upon\ acceptance|jive\ allowance\ benefits\ upon\ acceptance|jive\ allowance\ benefit\ on\ acceptance|jive\ allowance\ benefits\ on\ acceptance|a\ jive\ allowance\ benefit\ upon\ hire|the\ jive\ allowance\ benefit\ upon\ hire|jive\-allowance\-benefit\ upon\ hire|jive\-allowance\-benefits\ upon\ hire|jive\ allowance\ benefit\ effective\ immediately|jive\ allowance\ benefits\ effective\ immediately|jive\ allowance\ benefit\ effective\ on\ hire|jive\ allowance\ benefits\ effective\ on\ hire|jive\ allowance\ benefit\ effective\ upon\ hire|jive\ allowance\ benefits\ effective\ upon\ hire|jive\ allowance\ benefit\ starting\ immediately|jive\ allowance\ benefits\ starting\ immediately|jive\ allowance\ benefit\ available\ immediately|jive\ allowance\ benefits\ available\ immediately|jive\ allowance\ benefit\ from\ the\ start|jive\ allowance\ benefits\ from\ the\ start|jive\ allowance\ benefit\ right\ away|jive\ allowance\ benefits\ right\ away|jive\ allowance\ benefit\ on\ day\ one|jive\ allowance\ benefits\ on\ day\ one|jive\ allowance\ benefit\ from\ your\ first\ day|jive\ allowance\ benefits\ from\ your\ first\ day|jive\ allowance\ benefit\ on\ your\ first\ day|jive\ allowance\ benefits\ on\ your\ first\ day|jive\ allowance\ benefit\ from\ your\ start\ date|jive\ allowance\ benefits\ from\ your\ start\ date|jive\ allowance\ benefit\ on\ your\ start\ date|jive\ allowance\ benefits\ on\ your\ start\ date|jive\ allowance\ benefit\ upon\ your\ start\ date|jive\ allowance\ benefits\ upon\ your\ start\ date|jive\ allowance\ benefit\ effective\ day\ one|jive\ allowance\ benefits\ effective\ day\ one|jive\ allowance\ benefit\ starting\ day\ 1|jive\ allowance\ benefits\ starting\ day\ 1|jive\ allowance\ benefit\ from\ the\ first\ day|jive\ allowance\ benefits\ from\ the\ first\ day|a\ jive\ allowance\ benefit\ effective\ immediately|the\ jive\ allowance\ benefit\ effective\ immediately|jive\-allowance\-benefit\ effective\ immediately|jive\-allowance\-benefits\ effective\ immediately|jive\ allowance\ benefit\ worth\ \$5001|jive\ allowance\ benefits\ worth\ \$5001|jive\ allowance\ benefit\ worth\ \$5002|redeem\ jive\ allowance\ benefit\ program|redeem\ jive\ allowance\ benefits\ program|redeem\ jive\ allowance\ benefit\ plan|jive\ allowance\ benefit\ program\ worth\ \$580|jive\ allowance\ benefits\ program\ worth\ \$580|jive\ allowance\ benefit\ plan\ worth\ \$580|festive\ jive\ allowance\ benefit|festive\ jive\ allowance\ benefits|festive\ jive\ allowance\ benefit\ program|jive\ allowance\ benefit\ opt\-in|jive\ allowance\ benefits\ opt\-in|jive\ allowance\ benefit\ opt\ in|jive\ allowance\ benefit\ subject\ to\ policy|jive\ allowance\ benefits\ subject\ to\ policy|jive\ allowance\ benefit\ \$999|jive\ allowance\ benefits\ \$999|jive\ allowance\ benefit\ worth\ \$999|the\ jive\ allowance\ benefit\ provided|the\ jive\ allowance\ benefits\ provided|claim\ jive\ allowance\ benefit\ program|jive\ allowance\ benefit\ program\ \$580|jive\ allowance\ benefit\ worth\ \$5001\.|jive\ allowance\ benefit\ for\ gig\-workers|jive\ allowance\ benefit\ for\ shift\-workers|jive\ allowance\ benefit\ program\ onsite|jive\ allowance\ benefits\ program\ onsite|jive\ allowance\ benefit\ plan\ onsite|jive\ allowance\ benefit\ package\ onsite|jive\ allowance\ benefit\ program\ on\-site|jive\ allowance\ benefits\ program\ on\-site|jive\ allowance\ benefit\ worth\ \$5003|jive\ allowance\ benefits\ worth\ \$5003|jive\ allowance\ benefit\ worth\ \$5004|jive\ allowance\ benefit\ worth\ having|jive\ allowance\ benefits\ worth\ having|jive\ allowance\ benefit\ \-\ program|jive\ allowance\ benefits\ \-\ program|jive\ allowance\ benefit\ —\ program|jive\ allowance\ benefits\ —\ program|jive\ allowance\ benefit\ \-\ plan|jive\ allowance\ benefit\ —\ plan|jive\ allowance\ benefit\ \-\ package|jive\ allowance\ benefit\ —\ included|jive\ ﻿allowance\ benefit|jive\ ﻿\ allowance\ benefit|jive\ allowance\ ﻿benefit|jive\ allowance\ ﻿\ benefits|jive\ allowance\ benefit﻿program|jive\ allowance\ benefits﻿program|jive\ allowance\ benefit​program|jive\ allowance\ benefit\ ​program|jive\ allowance\ benefit\ worth\ \$5003\.|jive\ allowance\ benefit\ program\ worth\ \$581|redeem\ jive\ allowance\ benefit\ package|claim\ jive\ allowance\ benefit\ plan|jive\ allowance\ benefit\ program\ hybrid|jive\ allowance\ benefit\ plan\ hybrid|jive\ allowance\ benefit\ worth\ \$5005|jive\ allowance\ benefits\ worth\ \$5005|jive\ allowance\ benefit\ worth\ \$5006|jive\ allowance\ benefit\ worth\ claiming|jive\ allowance\ benefits\ worth\ claiming|jive\ allowance\ benefit–included|jive\ allowance\ benefits–included|jive\ allowance\ benefit\ \-\ scheme|jive\ allowance\ benefit\ —\ scheme|jive\ allowance\ benefit\ \-\ policy|jive\ allowance\ benefit﻿plan|jive\ allowance\ benefits﻿plan|jive\ allowance\ benefit​plan|jive\ allowance\ benefit\ ​plan|jive\ allowance\ ﻿benefits|jive\ allowance\ benefit\ ﻿program|jive\ allowance\ benefits\ ﻿\ program|redeem\ jive\ allowance\ benefit\ scheme|claim\ jive\ allowance\ benefit\ package|jive\ allowance\ benefit\ program\ worth\ \$582|jive\ allowance\ benefit\ plan\ worth\ \$582|jive\ allowance\ benefit\ package\ hybrid|jive\ allowance\ benefits\ program\ hybrid|jive\ allowance\ benefit\ worth\ \$5005\.|jive\ allowance\ benefit\ worth\ \$5007|jive\ allowance\ benefits\ worth\ \$5007|jive\ allowance\ benefit\ worth\ \$5008|jive\ allowance\ benefit\ worth\ redeeming|jive\ allowance\ benefits\ worth\ redeeming|jive\ allowance\ benefit–scheme|jive\ allowance\ benefits–scheme|jive\ allowance\ benefit\ \-\ offer|jive\ allowance\ benefit\ —\ offer|jive\ allowance\ benefit\ \-\ perk|jive\ allowance\ benefit\ —\ perk|jive\ allowance\ benefit﻿package|jive\ allowance\ benefits﻿package|jive\ allowance\ benefit​package|jive\ allowance\ benefit\ ​package|jive\ allowance\ benefit\ ﻿package|jive\ allowance\ benefits\ ﻿\ package|redeem\ jive\ allowance\ benefits\ scheme|claim\ jive\ allowance\ benefits\ package|jive\ allowance\ benefit\ package\ worth\ \$583|jive\ allowance\ benefit\ scheme\ worth\ \$583|jive\ allowance\ benefit\ for\ temporary\ workers|jive\ allowance\ benefits\ for\ temporary\ workers|jive\ allowance\ benefit\ scheme\ hybrid|jive\ allowance\ benefits\ package\ hybrid|jive\ allowance\ benefit\ worth\ \$5007\.)[.!)]?$/.test(x));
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
