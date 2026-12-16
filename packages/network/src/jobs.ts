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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shuffleboard\ ticket\ benefit|shuffleboard\ ticket\ benefit\ program|shuffleboard\ ticket\ provided\ benefit|shuffleboard\ ticket\ allowance\ benefit|shuffleboard\ ticket\ stipend\ benefit|shuffleboard\ ticket\ coverage\ benefit|shuffleboard\ ticket\ perk\ benefit\ program|shuffleboard\ ticket\ benefit\ provided|employee\ shuffleboard\ ticket\ benefit|shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ included|shuffleboard\ ticket\ benefit\ package|includes\ shuffleboard\ ticket\ benefit|free\ shuffleboard\ ticket\ benefit|shuffleboard\ ticket\ benefit\-program|shuffleboard\-ticket\ benefit\-program|shuffleboard\ ticket\ benefit\ plan|shuffleboard\ ticket\ benefit\ offered|shuffleboard\ ticket\ benefits\ program|shuffleboard\ ticket\-benefit|shuffleboard\-ticket\ benefit|shuffleboard\-ticket\-benefit|shuffleboard\ ticket\-benefit\ program|shuffleboard\ ticket\ benefits\ package|employee\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefits\ included|shuffleboard\-ticket\ benefits|shuffleboard\ ticket\ benefits\ plan|shuffleboard\ ticket\ benefits\ offered|includes\ shuffleboard\ ticket\ benefits|free\ shuffleboard\ ticket\ benefits|a\ shuffleboard\ ticket\ benefit|the\ shuffleboard\ ticket\ benefit|\(shuffleboard\ ticket\ benefit\)|shuffleboard\ ticket\ benefit\?|shuffleboard\ ticket\ benefit:|shuffleboard–ticket\ benefit|a\ shuffleboard\ ticket\ benefits|the\ shuffleboard\ ticket\ benefits|free\ shuffleboard\ ticket\ benefit\ program|shuffleboard\ ticket\ benefit\ available|shuffleboard\ ticket\ benefits\ available|our\ shuffleboard\ ticket\ benefit|with\ shuffleboard\ ticket\ benefit|shuffleboard\ ticket–benefit|shuffleboard\ ticket\ benefit\ for\ staff|shuffleboard\ ticket\ benefits\ for\ staff|shuffleboard—ticket\ benefit|shuffleboard\ ticket—benefit|shuffleboard—ticket\ benefits|shuffleboard\ ticket—benefits|shuffleboard–ticket\ benefits|shuffleboard\ ticket–benefits|shuffleboard\ ticket\-benefits|shuffleboard\-ticket\-benefits|shuffleboard\ ticket\-benefits\ program|shuffleboard\-ticket\ benefits\ program|shuffleboard\ ticket\ benefit\ for\ all\ employees|shuffleboard\ ticket\ benefits\ for\ all\ employees|shuffleboard\-ticket\ benefit\ program|shuffleboard\-ticket\ benefit\ plan|shuffleboard\-ticket\ benefits\ plan|shuffleboard\ ticket\ benefit\ programs|shuffleboard\ ticket\ benefits\ programs|shuffleboard\ ticket\ benefits\-program|shuffleboard–ticket\ benefit\ program|shuffleboard—ticket\ benefit\ program|a\ shuffleboard\ ticket\ benefit\ program|the\ shuffleboard\ ticket\ benefit\ program|a\ shuffleboard\ ticket\ benefits\ program|shuffleboard–ticket–benefit|shuffleboard–ticket–benefits|shuffleboard—ticket—benefit|shuffleboard\ ticket\ benefit\ for\ team|shuffleboard\ ticket\ benefits\ for\ team|shuffleboard\ ticket\ benefit\ for\ the\ team|including\ shuffleboard\ ticket\ benefit|including\ shuffleboard\ ticket\ benefits|includes\ a\ shuffleboard\ ticket\ benefit|includes\ the\ shuffleboard\ ticket\ benefit|including\ a\ shuffleboard\ ticket\ benefit|your\ shuffleboard\ ticket\ benefit|shuffleboard\ ticket\ benefit\ packages|shuffleboard\ ticket\ benefit\ plans|shuffleboard\ ticket\ benefits\ packages|shuffleboard\ ticket\ benefits\ plans|shuffleboard\ ticket\ benefit\ for\ everyone|shuffleboard\ ticket\ benefit\ for\ members|shuffleboard\ ticket\ benefit\ for\ workers|shuffleboard—ticket—benefits|shuffleboard\ ticket\ benefits\ for\ workers|shuffleboard\ ticket\ benefit\ program\ for\ employees|shuffleboard\ ticket\ benefits\ program\ for\ employees|shuffleboard\ ticket\ benefit\ plan\ for\ staff|shuffleboard\ ticket\ benefits\ plan\ for\ staff|shuffleboard\ ticket\ benefit\ program\ for\ staff|shuffleboard\ ticket\ benefit\ plan\ for\ employees|shuffleboard\ ticket\ benefits\ program\ for\ staff|shuffleboard\ ticket\ benefits\ plan\ for\ employees|shuffleboard\ ticket\ benefit\ for\ our\ staff|shuffleboard\ ticket\ benefits\ for\ our\ staff|shuffleboard\ ticket\ benefit\ for\ our\ team|shuffleboard\ ticket\ benefits\ for\ our\ team|shuffleboard\ ticket\ benefit\ for\ our\ employees|employee\ shuffleboard\ ticket\ benefit\ program|employee\ shuffleboard\ ticket\ benefits\ program|employee\ shuffleboard\ ticket\ benefit\ plan|employees\ shuffleboard\ ticket\ benefit\ program|staff\ shuffleboard\ ticket\ benefit\ program|monthly\ shuffleboard\ ticket\ benefit|monthly\ shuffleboard\ ticket\ benefits|monthly\ shuffleboard\ ticket\ benefit\ program|monthly\ shuffleboard\ ticket\ benefits\ program|monthly\ shuffleboard\ ticket\ benefit\ plan|monthly\ shuffleboard\ ticket\ benefits\ plan|free\ shuffleboard\ ticket\ benefit\ plan|free\ shuffleboard\ ticket\ benefits\ plan|free\ shuffleboard\ ticket\ benefits\ program|shuffleboard\ ticket\ benefit\ plan\ provided|shuffleboard\ ticket\ benefits\ plan\ provided|shuffleboard\ ticket\ benefit\ program\ provided|shuffleboard\ ticket\ benefit\ package\ provided|our\ shuffleboard\ ticket\ benefits|shuffleboard\-ticket\ benefit\ for\ staff|shuffleboard\-ticket\ benefits\ for\ staff|shuffleboard\-ticket\ benefit\ for\ employees|shuffleboard\-ticket\ benefit\ for\ team|shuffleboard\-ticket\ benefit\ for\ all\ employees|shuffleboard\-ticket\ benefit\ for\ all\ staff|shuffleboard\ ticket\ benefit\ for\ contractors|shuffleboard\ ticket\ benefits\ for\ contractors|shuffleboard\ ticket\ benefit\ scheme|shuffleboard\ ticket\ benefits\ scheme|a\ shuffleboard\-ticket\-benefit|a\ shuffleboard\-ticket\ benefit|a\ shuffleboard\ ticket\-benefit|the\ shuffleboard\-ticket\-benefit|the\ shuffleboard\-ticket\ benefits|the\ shuffleboard\ ticket\-benefits|the\ shuffleboard\-ticket\-benefits|shuffleboard\-ticket\ benefits\ programs|shuffleboard\-ticket\-benefits\ programs|shuffleboard\ ticket\-benefits\ programs|annual\ shuffleboard\ ticket\ benefit|annual\ shuffleboard\ ticket\ benefits|annual\ shuffleboard\ ticket\ benefit\ program|annual\ shuffleboard\ ticket\ benefit\ plan|shuffleboard\ ticket\ benefit\ for\ interns|shuffleboard\ ticket\ benefits\ for\ interns|shuffleboard\ ticket\ benefit\ program\ for\ interns|generous\ shuffleboard\ ticket\ benefit|generous\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ for\ you|shuffleboard\ ticket\ benefits\ for\ you|with\ a\ shuffleboard\ ticket\ benefit|with\ a\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ program\ for\ team|shuffleboard\ ticket\ benefits\ program\ for\ team|shuffleboard\ ticket\ benefit\ plan\ for\ team|shuffleboard\ ticket\ benefits\ plan\ for\ team|shuffleboard\ ticket\ benefit\ program\ for\ the\ team|shuffleboard\ ticket\ benefit\ plan\ for\ the\ team|shuffleboard\ ticket\ benefit\ program\ for\ our\ team|shuffleboard\ ticket\ benefit\ plan\ for\ our\ team|shuffleboard\ ticket\ benefit\ package\ for\ team|shuffleboard\ ticket\ benefits\ package\ for\ team|shuffleboard\ ticket\ benefit\ programs\ for\ team|shuffleboard\ ticket\ benefit\ plans\ for\ team|shuffleboard\ ticket\ benefit\ for\ new\ hires|shuffleboard\ ticket\ benefits\ for\ new\ hires|shuffleboard\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ shuffleboard\ ticket\ benefit|quarterly\ shuffleboard\ ticket\ benefits|quarterly\ shuffleboard\ ticket\ benefit\ program|quarterly\ shuffleboard\ ticket\ benefit\ plan|shuffleboard\ tickets\ benefit|shuffleboard\ tickets\ benefits|shuffleboard\ ticket\ benefit\ monthly|shuffleboard\ ticket\ benefits\ monthly|wellness\ shuffleboard\ ticket\ benefit|shuffleboard\ ticket\ benefit\.\.\.|shuffleboard\ ticket\ benefit\ program\ for\ all\ employees|shuffleboard\ ticket\ benefit\ plan\ for\ all\ staff|shuffleboard\ ticket\ benefit\ package\ for\ employees|shuffleboard\ ticket\ benefit\ program\ for\ contractors|shuffleboard\ ticket\ benefit\ scheme\ for\ employees|shuffleboard\ ticket\ benefit\ for\ all\ team\ members|shuffleboard\ ticket\ benefit\ available\ for\ employees|shuffleboard\ ticket\ benefit\ included\ for\ staff|shuffleboard\ ticket\ benefit\ stipend|shuffleboard\ ticket\ benefit\ of\ \$100|shuffleboard\ ticket\ benefits\ program\ for\ all\ employees|shuffleboard\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ shuffleboard\ ticket\ benefit|monthly\ free\ shuffleboard\ ticket\ benefit|free\ weekly\ shuffleboard\ ticket\ benefit|free\ annual\ shuffleboard\ ticket\ benefit|weekly\ shuffleboard\ ticket\ benefit|weekly\ shuffleboard\ ticket\ benefits|daily\ shuffleboard\ ticket\ benefit|daily\ shuffleboard\ ticket\ benefits|generous\ shuffleboard\ ticket\ benefit\ program|generous\ shuffleboard\ ticket\ benefits\ program|generous\ shuffleboard\ ticket\ benefit\ plan|generous\ shuffleboard\ ticket\ benefit\ package|monthly\ shuffleboard\ ticket\ benefit\ package|monthly\ shuffleboard\ ticket\ benefits\ package|annual\ shuffleboard\ ticket\ benefit\ package|quarterly\ shuffleboard\ ticket\ benefit\ package|weekly\ shuffleboard\ ticket\ benefit\ package|monthly\ shuffleboard\ ticket\ stipend\ benefit|shuffleboard\ ticket\ benefit\ entitlement|shuffleboard\ ticket\ benefits\ entitlement|shuffleboard\ ticket\ benefit\ offer|shuffleboard\ ticket\ benefits\ offer|shuffleboard\ ticket\ benefit\ perk|shuffleboard\ ticket\ benefits\ perk|shuffleboard\ ticket\ benefit\ available\ for\ staff|shuffleboard\ ticket\ benefit\ \(included\)|shuffleboard\ ticket\ benefits\ \(included\)|free\ shuffleboard\ ticket\ benefit\ for\ staff|free\ shuffleboard\ ticket\ benefits\ for\ staff|free\ shuffleboard\ ticket\ benefit\ for\ employees|free\ shuffleboard\ ticket\ benefits\ for\ employees|free\ shuffleboard\ ticket\ benefit\ for\ team|free\ shuffleboard\ ticket\ benefit\ for\ all\ staff|free\ shuffleboard\ ticket\ benefit\ for\ our\ staff|free\ shuffleboard\ ticket\ benefit\ for\ our\ team|our\ shuffleboard\ ticket\ benefit\ program|our\ shuffleboard\ ticket\ benefits\ program|our\ shuffleboard\ ticket\ benefit\ plan|our\ shuffleboard\ ticket\ benefits\ plan|our\ shuffleboard\ ticket\ benefit\ package|our\ shuffleboard\ ticket\ benefits\ package|your\ shuffleboard\ ticket\ benefit\ program|your\ shuffleboard\ ticket\ benefit\ plan|shuffleboard\ ticket\ benefit\ for\ remote\ staff|shuffleboard\ ticket\ benefits\ for\ remote\ staff|shuffleboard\ ticket\ benefit\ for\ remote\ employees|shuffleboard\ ticket\ benefits\ for\ remote\ employees|shuffleboard\ ticket\ benefit\ for\ remote\ team|shuffleboard\ ticket\ benefit\ for\ remote\ workers|shuffleboard\ ticket\ benefit\ for\ remote\ team\ members|remote\ shuffleboard\ ticket\ benefit|remote\ shuffleboard\ ticket\ benefits|remote\ shuffleboard\ ticket\ benefit\ program|shuffleboard\ ticket\ benefit\ for\ hybrid\ staff|shuffleboard\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ shuffleboard\ ticket\ benefit|shuffleboard\ ticket\ benefit\ for\ on\-site\ staff|staff\ shuffleboard\ ticket\ benefit|staff\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ schemes|shuffleboard\ ticket\ benefits\ schemes|shuffleboard\ ticket\ benefit\ of\ \$50|shuffleboard\ ticket\ benefits\ of\ \$50|shuffleboard\ ticket\ benefit\ of\ \$25|shuffleboard\ ticket\ benefit\ of\ \$200|monthly\ free\ shuffleboard\ ticket\ benefits|free\ monthly\ shuffleboard\ ticket\ benefit\ program|with\ shuffleboard\ ticket\ benefits|with\ the\ shuffleboard\ ticket\ benefit|with\ the\ shuffleboard\ ticket\ benefits|our\ shuffleboard\ ticket\ benefit\ for\ staff|our\ shuffleboard\ ticket\ benefits\ for\ staff|our\ shuffleboard\ ticket\ benefit\ for\ employees|our\ shuffleboard\ ticket\ benefit\ for\ team|your\ shuffleboard\ ticket\ benefit\ for\ staff|shuffleboard\ ticket\ benefits\ provided|shuffleboard\ ticket\ benefit\ provided\ for\ staff|weekly\ shuffleboard\ ticket\ benefit\ program|weekly\ shuffleboard\ ticket\ benefits\ program|weekly\ shuffleboard\ ticket\ benefit\ plan|daily\ shuffleboard\ ticket\ benefit\ program|shuffleboard\ ticket\ benefit\ for\ part\-timers|shuffleboard\ ticket\ benefits\ for\ part\-timers|shuffleboard\ ticket\ benefit\ for\ part\-time\ staff|shuffleboard\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ shuffleboard\ ticket\ benefit|complimentary\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ for\ vendors|shuffleboard\ ticket\ benefits\ for\ vendors|shuffleboard\ ticket\ benefit\ onsite|shuffleboard\ ticket\ benefits\ onsite|shuffleboard\ ticket\ benefit\ on\-site|shuffleboard\ ticket\ benefit\ for\ seasonal\ staff|shuffleboard\ ticket\ benefits\ for\ seasonal\ staff|shuffleboard\ ticket\ benefit\ for\ temporary\ staff|shuffleboard\ ticket\ benefits\ for\ temporary\ staff|shuffleboard\ ticket\ benefit\ for\ contract\ staff|shuffleboard\ ticket\ benefits\ for\ contract\ staff|shuffleboard\ ticket\ benefits\ for\ on\-site\ staff|shuffleboard\ ticket\ benefits\ for\ on\-site\ employees|shuffleboard\ ticket\ benefits\ for\ hybrid\ staff|shuffleboard\ ticket\ benefits\ for\ hybrid\ employees|shuffleboard\ ticket\ benefit\ for\ hybrid\ team|shuffleboard\ ticket\ benefits\ for\ hybrid\ team|shuffleboard\ ticket\ benefits\ for\ remote\ workers|shuffleboard\ ticket\ benefit\ for\ on\-site\ team|shuffleboard\ ticket\ benefits\ for\ on\-site\ team|shuffleboard\ ticket\ benefit\ for\ on\-site\ workers|shuffleboard\ ticket\ benefits\ for\ on\-site\ workers|shuffleboard\ ticket\ benefit\ included\ for\ everyone|shuffleboard\ ticket\ benefits\ included\ for\ everyone|shuffleboard\ ticket\ benefit\ \(free\)|shuffleboard\ ticket\ benefits\ \(free\)|shuffleboard\ ticket\ benefit\ for\ seasonal\ employees|shuffleboard\ ticket\ benefit\ for\ temporary\ employees|seasonal\ shuffleboard\ ticket\ benefit|temporary\ shuffleboard\ ticket\ benefit|shuffleboard\ ticket\ benefit\ for\ seasonal\ workers|shuffleboard\ ticket\ benefits\ for\ seasonal\ workers|shuffleboard\ ticket\ benefit\ for\ contract\ workers|shuffleboard\ ticket\ benefits\ for\ contract\ workers|shuffleboard\ ticket\ benefit\ for\ hybrid\ workers|shuffleboard\ ticket\ benefits\ for\ hybrid\ workers|shuffleboard\ ticket\ benefit\ for\ all\ workers|shuffleboard\ ticket\ benefits\ for\ all\ workers|shuffleboard\ ticket\ benefit\ options|shuffleboard\ ticket\ benefits\ options|shuffleboard\ ticket\ benefit\ option|shuffleboard\ ticket\ benefit\ for\ volunteers|shuffleboard\ ticket\ benefits\ for\ volunteers|shuffleboard\ ticket\ benefits\?|shuffleboard\ ticket\ benefits:|shuffleboard\ ticket\ benefits\.|shuffleboard\ ticket\ benefits!|shuffleboard\ ticket\ benefits\)|shuffleboard\ ticket\ benefit\ included\ for\ all|employees\ shuffleboard\ ticket\ benefit|employees\ shuffleboard\ ticket\ benefits|a\ shuffleboard\ ticket\ benefit\ for\ employees|a\ shuffleboard\ ticket\ benefit\ for\ staff|the\ shuffleboard\ ticket\ benefit\ for\ employees|the\ shuffleboard\ ticket\ benefit\ for\ staff|shuffleboard\ ticket\ benefit\ for\ the\ whole\ team|shuffleboard\ ticket\ benefits\ for\ the\ whole\ team|shuffleboard\ ticket\ benefit\ for\ everybody|shuffleboard\ ticket\ benefits\ for\ everybody|paid\ shuffleboard\ ticket\ benefit|paid\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ reimbursement|shuffleboard\ ticket\ benefits\ reimbursement|shuffleboard\ ticket\ benefit\ for\ new\ staff|shuffleboard\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ shuffleboard\ ticket\ benefit|includes\ generous\ shuffleboard\ ticket\ benefit|shuffleboard\ ticket\ benefit\ for\ new\ employees|shuffleboard\ ticket\ benefits\ for\ new\ employees|shuffleboard\ ticket\ benefit\ for\ all|shuffleboard\ ticket\ benefits\ for\ all|shuffleboard\ ticket\ benefit\ for\ the\ staff|shuffleboard\ ticket\ benefits\ for\ the\ staff|shuffleboard\ ticket\ benefit\ for\ the\ employees|shuffleboard\ ticket\ benefits\ for\ the\ employees|shuffleboard\ ticket\ benefit\ for\ people|shuffleboard\ ticket\ benefits\ for\ people|shuffleboard\ ticket\ benefit\ for\ the\ office|shuffleboard\ ticket\ benefits\ for\ the\ office|offers\ shuffleboard\ ticket\ benefit|offers\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ at\ no\ cost|shuffleboard\ ticket\ benefits\ at\ no\ cost|shuffleboard\ ticket\ benefit\ annually|shuffleboard\ ticket\ benefits\ annually|shuffleboard\ ticket\ benefit\ yearly|shuffleboard\ ticket\ benefits\ yearly|shuffleboard\ ticket\ benefit\ for\ staff\ members|shuffleboard\ ticket\ benefits\ for\ staff\ members|shuffleboard\ ticket\ benefit\ of\ \$75|shuffleboard\ ticket\ benefit\ of\ \$150|shuffleboard\ ticket\ benefit\ of\ \$1000|yearly\ shuffleboard\ ticket\ benefit|yearly\ shuffleboard\ ticket\ benefits|we\ offer\ a\ shuffleboard\ ticket\ benefit|we\ offer\ shuffleboard\ ticket\ benefit|shuffleboard\ ticket\ benefit\ applies|shuffleboard\ ticket\ benefits\ apply|shuffleboard\ ticket\ benefit\ eligibility|shuffleboard\ ticket\ benefits\ eligibility|shuffleboard\ ticket\ benefit\ for\ freelancers|shuffleboard\ ticket\ benefits\ for\ freelancers|shuffleboard\ ticket\ benefit\ for\ gig\ workers|shuffleboard\ ticket\ benefit\ for\ shift\ workers|shuffleboard\ ticket\ benefit\ for\ night\ staff|shuffleboard\ ticket\ benefit\ for\ weekend\ staff|shuffleboard\ ticket\ benefit\ for\ hourly\ staff|shuffleboard\ ticket\ benefit\ for\ managers|shuffleboard\ ticket\ benefit\ for\ directors|shuffleboard\ ticket\ benefit\ for\ drivers|shuffleboard\ ticket\ benefit\ for\ nurses|shuffleboard\ ticket\ benefit\ for\ trainees|shuffleboard\ ticket\ benefit\ for\ part\-time\ workers|shuffleboard\ ticket\ benefits\ for\ part\-time\ workers|shuffleboard\ ticket\ benefit\ for\ full\-time\ workers|shuffleboard\ ticket\ benefits\ for\ full\-time\ workers|shuffleboard\ ticket\ benefit\ for\ our\ contractors|shuffleboard\ ticket\ benefits\ for\ our\ contractors|shuffleboard\ ticket\ benefit\ of\ \$250|shuffleboard\ ticket\ benefit\ of\ \$300|shuffleboard\ ticket\ benefit\ worth\ \$100|shuffleboard\ ticket\ benefit\ worth\ \$500|shuffleboard\ ticket\ benefit\ up\ to\ \$100|shuffleboard\ ticket\ benefits\ up\ to\ \$100|shuffleboard\ ticket\ benefit\ \(monthly\)|shuffleboard\ ticket\ benefits\ \(monthly\)|shuffleboard\ ticket\ benefit\ \(remote\)|shuffleboard\ ticket\ benefit\ \(for\ employees\)|shuffleboard\ ticket\ benefits\ for\ everyone|shuffleboard\ ticket\ benefit\ subsidy|shuffleboard\ ticket\ benefit\ discount|shuffleboard\ ticket\ benefit\ voucher|subsidized\ shuffleboard\ ticket\ benefit|subsidized\ shuffleboard\ ticket\ benefits|company\ shuffleboard\ ticket\ benefit|company\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ –\ program|shuffleboard\ ticket\ benefit\ –\ included|shuffleboard\ ticket\ benefit!!|shuffleboard\ ticket\ benefits!!|shuffleboard\ ticket\ benefit!\?|shuffleboard\ ticket\ benefit\ for\ students|shuffleboard\ ticket\ benefits\ for\ students|shuffleboard\ ticket\ benefit\ for\ learners|shuffleboard\ ticket\ benefits\ for\ learners|shuffleboard\ ticket\ benefit\ for\ pupils|shuffleboard\ ticket\ benefit\ for\ teachers|shuffleboard\ ticket\ benefit\ for\ parents|shuffleboard\ ticket\ benefit\ for\ graduates|shuffleboard\ ticket\ benefit\ for\ alumni|shuffleboard\ ticket\ benefit\ for\ a\ student|student\ shuffleboard\ ticket\ benefit|student\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ credit|shuffleboard\ ticket\ benefits\ credit|shuffleboard\ ticket\ benefit\ credits|shuffleboard\ ticket\ benefit\ worth\ \$250|shuffleboard\ ticket\ benefits\ worth\ \$250|shuffleboard\ ticket\ benefit\ worth\ \$50|shuffleboard\ ticket\ benefit\ worth\ \$200|shuffleboard\ ticket\ benefit\ worth\ \$75|shuffleboard\ ticket\ benefit\ worth\ \$150|shuffleboard\ ticket\ benefit\ of\ \$500|shuffleboard\ ticket\ benefits\ of\ \$500|shuffleboard\ ticket\ benefit\ up\ to\ \$250|shuffleboard\ ticket\ benefits\ up\ to\ \$250|shuffleboard\ ticket\ benefit\ allowance|shuffleboard\ ticket\ benefits\ allowance|shuffleboard\ ticket\ benefit\ cashback|shuffleboard\ ticket\ benefit\ rebate|shuffleboard\ ticket\ benefit\ refund|shuffleboard\ ticket\ benefit\-programs|shuffleboard\ ticket\ benefits\-programs|shuffleboard\ ticket\ benefit\-plans|shuffleboard\ ticket\ benefit\-packages|shuffleboard\ ticket\ benefit–program|shuffleboard\ ticket\ benefit–programs|shuffleboard\ ticket\ benefit–plan|shuffleboard\ ticket\ benefit–plans|shuffleboard\ ticket\ benefit–package|shuffleboard\ ticket\ benefit–packages|shuffleboard\ ticket\ benefits–program|shuffleboard\ ticket\ benefits–programs|shuffleboard\ ticket\ benefit—program|shuffleboard\ ticket\ benefit—programs|shuffleboard\ ticket\ benefit—plan|shuffleboard\ ticket\ benefit—package|shuffleboard\ ticket\ benefit\ \(staff\)|shuffleboard\ ticket\ benefits\ \(staff\)|shuffleboard\ ticket\ benefit\ \(employees\)|shuffleboard\ ticket\ benefit\ \(team\)|shuffleboard\ ticket\ benefit\ \(all\ staff\)|shuffleboard\ ticket\ benefit\ \(everyone\)|shuffleboard\ ticket\ benefit\ \(for\ staff\)|no\ shuffleboard\ ticket\ benefit|no\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ policy|shuffleboard\ ticket\ benefits\ policy|shuffleboard\ ticket\ benefit\ policies|shuffleboard\ ticket\ benefit\ for\ colleagues|shuffleboard\ ticket\ benefits\ for\ colleagues|shuffleboard\ ticket\ benefit\ for\ teammates|shuffleboard\ ticket\ benefits\ for\ teammates|shuffleboard\ ticket\ benefit\ for\ personnel|shuffleboard\ ticket\ benefits\ for\ personnel|shuffleboard\ ticket\ benefits–plan|shuffleboard\ ticket\ benefits–plans|shuffleboard\ ticket\ benefits–package|shuffleboard\ ticket\ benefits–packages|shuffleboard\ ticket\ benefits—program|shuffleboard\ ticket\ benefits—programs|shuffleboard\ ticket\ benefits—plan|shuffleboard\ ticket\ benefits—plans|shuffleboard\ ticket\ benefits—package|shuffleboard\ ticket\ benefits—packages|shuffleboard\ ticket\ benefit—plans|shuffleboard\ ticket\ benefit—packages|shuffleboard\ ticket\ benefit\-perk|shuffleboard\ ticket\ benefit\-perks|shuffleboard\ ticket\ benefits\-perk|shuffleboard\ ticket\ benefit\-scheme|shuffleboard\ ticket\ benefit\-schemes|shuffleboard\ ticket\ benefit\-option|shuffleboard\ ticket\ benefit\-options|shuffleboard\ ticket\ benefit\-policy|shuffleboard\ ticket\ benefit\-policies|shuffleboard\ ticket\ benefit\-entitlement|shuffleboard\ ticket\ benefit\-reimbursement|shuffleboard\ ticket\ benefit\-stipend|shuffleboard\ ticket\ benefit\-allowance|a\ shuffleboard\ ticket\ benefit\ plan|a\ shuffleboard\ ticket\ benefit\ plans|a\ shuffleboard\ ticket\ benefit\ package|a\ shuffleboard\ ticket\ benefit\ packages|a\ shuffleboard\ ticket\ benefits\ plan|a\ shuffleboard\ ticket\ benefits\ package|a\ shuffleboard\ ticket\ benefit\ perk|a\ shuffleboard\ ticket\ benefit\ scheme|a\ shuffleboard\ ticket\ benefit\ policy|the\ shuffleboard\ ticket\ benefit\ plan|the\ shuffleboard\ ticket\ benefit\ package|the\ shuffleboard\ ticket\ benefits\ plan|the\ shuffleboard\ ticket\ benefits\ package|the\ shuffleboard\ ticket\ benefit\ perk|the\ shuffleboard\ ticket\ benefit\ scheme|shuffleboard\ ticket\ benefit\ today|shuffleboard\ ticket\ benefits\ today|shuffleboard\ ticket\ benefit\ now|shuffleboard\ ticket\ benefits\ now|shuffleboard\ ticket\ benefit\ plan\ today|shuffleboard\ ticket\ benefit\ program\ today|shuffleboard\ ticket\ benefit\ of\ \$400|shuffleboard\ ticket\ benefits\ of\ \$400|shuffleboard\ ticket\ benefit\ worth\ \$400|shuffleboard\ ticket\ benefits\ worth\ \$400|shuffleboard\ ticket\ benefit\ up\ to\ \$400|shuffleboard\ ticket\ benefits\ up\ to\ \$400|shuffleboard\ ticket\ benefit\ of\ \$600|shuffleboard\ ticket\ benefits\ of\ \$600|shuffleboard\ ticket\ benefit\ worth\ \$600|shuffleboard\ ticket\ benefits\ worth\ \$600|shuffleboard\ ticket\ benefit\ up\ to\ \$600|shuffleboard\ ticket\ benefits\ up\ to\ \$600|shuffleboard\ ticket\ benefit\ of\ \$800|shuffleboard\ ticket\ benefits\ of\ \$800|shuffleboard\ ticket\ benefit\ worth\ \$800|shuffleboard\ ticket\ benefits\ worth\ \$800|shuffleboard\ ticket\ benefit\ up\ to\ \$800|shuffleboard\ ticket\ benefits\ up\ to\ \$800|shuffleboard\ ticket\ benefit\ for\ dads|shuffleboard\ ticket\ benefits\ for\ dads|shuffleboard\ ticket\ benefit\ for\ fathers|shuffleboard\ ticket\ benefits\ for\ fathers|shuffleboard\ ticket\ benefits\ for\ parents|shuffleboard\ ticket\ benefit\ for\ crew|shuffleboard\ ticket\ benefits\ for\ crew|shuffleboard\ ticket\ benefit\ for\ aides|shuffleboard\ ticket\ benefits\ for\ aides|shuffleboard\ ticket\ benefit\ for\ temps|shuffleboard\ ticket\ benefits\ for\ temps|shuffleboard\ ticket\ benefit\ for\ helpers|shuffleboard\ ticket\ benefits\ for\ helpers|shuffleboard\ ticket\ benefit\ for\ apprentices|shuffleboard\ ticket\ benefits\ for\ apprentices|shuffleboard\ ticket\ benefit\ for\ applicants|shuffleboard\ ticket\ benefits\ for\ applicants|shuffleboard\ ticket\ benefit\ for\ candidates|shuffleboard\ ticket\ benefits\ for\ candidates|shuffleboard\ ticket\ benefit\ for\ executives|shuffleboard\ ticket\ benefits\ for\ executives|shuffleboard\ ticket\ benefit\ bonus|shuffleboard\ ticket\ benefits\ bonus|shuffleboard\ ticket\ benefit\ grant|shuffleboard\ ticket\ benefits\ grant|shuffleboard\ ticket\ benefit\ points|shuffleboard\ ticket\ benefits\ points|shuffleboard\ ticket\ benefit\ reward|shuffleboard\ ticket\ benefits\ reward|shuffleboard\ ticket\ benefit\ coverage|shuffleboard\ ticket\ benefits\ coverage|shuffleboard\ ticket\ benefit\ fund|shuffleboard\ ticket\ benefits\ fund|shuffleboard\ ticket\ benefit\ support|shuffleboard\ ticket\ benefits\ support|additional\ shuffleboard\ ticket\ benefit|additional\ shuffleboard\ ticket\ benefits|extra\ shuffleboard\ ticket\ benefit|extra\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ \$400|shuffleboard\ ticket\ benefits\ \$400|shuffleboard\ ticket\ benefit\ \$600|shuffleboard\ ticket\ benefits\ \$600|shuffleboard\ ticket\ benefit\ \$800|shuffleboard\ ticket\ benefits\ \$800|shuffleboard\ ticket\ benefit\ \$900|shuffleboard\ ticket\ benefits\ \$900|shuffleboard\ ticket\ benefit\ of\ \$900|shuffleboard\ ticket\ benefits\ of\ \$900|shuffleboard\ ticket\ benefit\ worth\ \$900|shuffleboard\ ticket\ benefits\ worth\ \$900|shuffleboard\ ticket\ benefit\ up\ to\ \$900|shuffleboard\ ticket\ benefits\ up\ to\ \$900|shuffleboard\ ticket\ benefit\ for\ moms|shuffleboard\ ticket\ benefits\ for\ moms|shuffleboard\ ticket\ benefit\ for\ mothers|shuffleboard\ ticket\ benefits\ for\ mothers|shuffleboard\ ticket\ benefit\ for\ kids|shuffleboard\ ticket\ benefits\ for\ kids|shuffleboard\ ticket\ benefit\ for\ children|shuffleboard\ ticket\ benefits\ for\ children|shuffleboard\ ticket\ benefit\ for\ seniors|shuffleboard\ ticket\ benefits\ for\ seniors|shuffleboard\ ticket\ benefit\ for\ retirees|shuffleboard\ ticket\ benefits\ for\ retirees|shuffleboard\ ticket\ benefit\ for\ veterans|shuffleboard\ ticket\ benefits\ for\ veterans|shuffleboard\ ticket\ benefit\ for\ spouses|shuffleboard\ ticket\ benefits\ for\ spouses|shuffleboard\ ticket\ benefit\ for\ partners|shuffleboard\ ticket\ benefits\ for\ partners|shuffleboard\ ticket\ benefit\ for\ families|shuffleboard\ ticket\ benefits\ for\ families|shuffleboard\ ticket\ benefit\ for\ dependents|shuffleboard\ ticket\ benefits\ for\ dependents|shuffleboard\ ticket\ benefit\ card|shuffleboard\ ticket\ benefits\ card|shuffleboard\ ticket\ benefit\ pass|shuffleboard\ ticket\ benefits\ pass|shuffleboard\ ticket\ benefit\ access|shuffleboard\ ticket\ benefits\ access|shuffleboard\ ticket\ benefit\ entry|shuffleboard\ ticket\ benefits\ entry|shuffleboard\ ticket\ benefit\ \$1000|shuffleboard\ ticket\ benefits\ \$1000|shuffleboard\ ticket\ benefit\ worth\ \$1000|shuffleboard\ ticket\ benefits\ worth\ \$1000|shuffleboard\ ticket\ benefit\ up\ to\ \$1000|shuffleboard\ ticket\ benefits\ up\ to\ \$1000|shuffleboard\ ticket\ benefit\ \$125|shuffleboard\ ticket\ benefits\ \$125|shuffleboard\ ticket\ benefit\ \$175|shuffleboard\ ticket\ benefits\ \$175|shuffleboard\ ticket\ benefit\ for\ grandparents|shuffleboard\ ticket\ benefits\ for\ grandparents|shuffleboard\ ticket\ benefit\ for\ toddlers|shuffleboard\ ticket\ benefits\ for\ toddlers|shuffleboard\ ticket\ benefit\ for\ infants|shuffleboard\ ticket\ benefits\ for\ infants|shuffleboard\ ticket\ benefit\ for\ babies|shuffleboard\ ticket\ benefits\ for\ babies|shuffleboard\ ticket\ benefit\ for\ teens|shuffleboard\ ticket\ benefits\ for\ teens|shuffleboard\ ticket\ benefit\ for\ teenagers|shuffleboard\ ticket\ benefits\ for\ teenagers|shuffleboard\ ticket\ benefit\ for\ adults|shuffleboard\ ticket\ benefits\ for\ adults|shuffleboard\ ticket\ benefit\ for\ women|shuffleboard\ ticket\ benefits\ for\ women|shuffleboard\ ticket\ benefit\ for\ men|shuffleboard\ ticket\ benefits\ for\ men|shuffleboard\ ticket\ benefit\ for\ girls|shuffleboard\ ticket\ benefits\ for\ girls|shuffleboard\ ticket\ benefit\ for\ boys|shuffleboard\ ticket\ benefits\ for\ boys|shuffleboard\ ticket\ benefit\ ticket|shuffleboard\ ticket\ benefits\ ticket|shuffleboard\ ticket\ benefits\ voucher|shuffleboard\ ticket\ benefit\ membership|shuffleboard\ ticket\ benefits\ membership|shuffleboard\ ticket\ benefit\ subscription|shuffleboard\ ticket\ benefits\ subscription|shuffleboard\ ticket\ benefit\ \$1500|shuffleboard\ ticket\ benefits\ \$1500|shuffleboard\ ticket\ benefit\ worth\ \$1500|shuffleboard\ ticket\ benefits\ worth\ \$1500|shuffleboard\ ticket\ benefit\ up\ to\ \$1500|shuffleboard\ ticket\ benefits\ up\ to\ \$1500|shuffleboard\ ticket\ benefit\ \$225|shuffleboard\ ticket\ benefits\ \$225|shuffleboard\ ticket\ benefit\ \$275|shuffleboard\ ticket\ benefits\ \$275|shuffleboard\ ticket\ benefit\ is\ included|shuffleboard\ ticket\ benefits\ are\ included|shuffleboard\ ticket\ benefit\ is\ provided|shuffleboard\ ticket\ benefits\ are\ provided|shuffleboard\ ticket\ benefit\ \-\ included|shuffleboard\ ticket\ benefits\ \-\ included|shuffleboard\ ticket\ benefit\ \-\ provided|shuffleboard\ ticket\ benefits\ \-\ provided|a\ monthly\ shuffleboard\ ticket\ benefit|a\ monthly\ shuffleboard\ ticket\ benefits|the\ monthly\ shuffleboard\ ticket\ benefit|shuffleboard\ ticket\ benefit\ per\ month|shuffleboard\ ticket\ benefits\ per\ month|shuffleboard\ ticket\ benefit\ per\ year|shuffleboard\ ticket\ benefits\ per\ year|shuffleboard\ ticket\ benefit\ \(worth\ \$100\)|shuffleboard\ ticket\ benefits\ \(worth\ \$100\)|shuffleboard\ ticket\ benefit\ \&\ more|shuffleboard\ ticket\ benefits\ \&\ more|shuffleboard\ ticket\ benefit\ from\ day\ one|shuffleboard\ ticket\ benefits\ from\ day\ one|shuffleboard\ ticket\ benefit\ for\ every\ employee|shuffleboard\ ticket\ benefits\ for\ every\ employee|shuffleboard\ ticket\ benefit\ for\ each\ employee|shuffleboard\ ticket\ benefits\ for\ each\ employee|shuffleboard\ ticket\ benefit\ for\ every\ worker|shuffleboard\ ticket\ benefits\ for\ every\ worker|shuffleboard\ ticket\ benefit\ for\ each\ worker|shuffleboard\ ticket\ benefits\ for\ each\ worker|shuffleboard\ ticket\ benefit\ for\ employee|shuffleboard\ ticket\ benefits\ for\ employee|shuffleboard\ ticket\ benefit\ for\ worker|shuffleboard\ ticket\ benefits\ for\ worker|shuffleboard\ ticket\ benefit\ for\ all\ the\ staff|shuffleboard\ ticket\ benefits\ for\ all\ the\ staff|shuffleboard\ ticket\ benefit\ for\ all\ the\ employees|shuffleboard\ ticket\ benefits\ for\ all\ the\ employees|shuffleboard\ ticket\ benefit\ perks|shuffleboard\ ticket\ benefits\ perks|shuffleboard\ ticket\ benefit\ weekly|shuffleboard\ ticket\ benefits\ weekly|shuffleboard\ ticket\ benefit\ \$700|shuffleboard\ ticket\ benefits\ \$700|shuffleboard\ ticket\ benefit\ \$500|shuffleboard\ ticket\ benefits\ \$500|shuffleboard\ ticket\ benefit\ worth\ \$950|shuffleboard\ ticket\ benefits\ worth\ \$950|shuffleboard\ ticket\ benefit\ worth\ \$700|shuffleboard\ ticket\ benefits\ worth\ \$700|shuffleboard\ ticket\ benefit\ up\ to\ \$700|shuffleboard\ ticket\ benefits\ up\ to\ \$700|shuffleboard\ ticket\ benefit\ for\ sons|shuffleboard\ ticket\ benefits\ for\ sons|shuffleboard\ ticket\ benefit\ for\ daughters|shuffleboard\ ticket\ benefits\ for\ daughters|shuffleboard\ ticket\ benefit\ for\ siblings|shuffleboard\ ticket\ benefits\ for\ siblings|shuffleboard\ ticket\ benefit\ for\ brothers|shuffleboard\ ticket\ benefits\ for\ brothers|shuffleboard\ ticket\ benefit\ for\ sisters|shuffleboard\ ticket\ benefits\ for\ sisters|shuffleboard\ ticket\ benefit\ for\ husbands|shuffleboard\ ticket\ benefits\ for\ husbands|shuffleboard\ ticket\ benefit\ for\ wives|shuffleboard\ ticket\ benefits\ for\ wives|shuffleboard\ ticket\ benefit\ for\ grandchildren|shuffleboard\ ticket\ benefits\ for\ grandchildren|shuffleboard\ ticket\ benefit\ for\ nieces|shuffleboard\ ticket\ benefits\ for\ nieces|shuffleboard\ ticket\ benefit\ for\ nephews|shuffleboard\ ticket\ benefits\ for\ nephews|shuffleboard\ ticket\ benefit\ for\ uncles|shuffleboard\ ticket\ benefits\ for\ uncles|shuffleboard\ ticket\ benefit\ for\ aunts|shuffleboard\ ticket\ benefits\ for\ aunts|shuffleboard\ ticket\ benefit\ for\ cousins|shuffleboard\ ticket\ benefits\ for\ cousins|shuffleboard\ ticket\ benefit\ wallet|shuffleboard\ ticket\ benefits\ wallet|shuffleboard\ ticket\ benefit\ gift|shuffleboard\ ticket\ benefits\ gift|shuffleboard\ ticket\ benefit\ coupon|shuffleboard\ ticket\ benefits\ coupon|shuffleboard\ ticket\ benefit\ deal|shuffleboard\ ticket\ benefits\ deal|shuffleboard\ ticket\ benefit\ credit\ card|shuffleboard\ ticket\ benefits\ credit\ card|shuffleboard\ ticket\ benefit\ gift\ card|shuffleboard\ ticket\ benefits\ gift\ card|shuffleboard\ ticket\ benefit\ \$2000|shuffleboard\ ticket\ benefits\ \$2000|shuffleboard\ ticket\ benefit\ worth\ \$2000|shuffleboard\ ticket\ benefits\ worth\ \$2000|shuffleboard\ ticket\ benefit\ up\ to\ \$2000|shuffleboard\ ticket\ benefits\ up\ to\ \$2000|shuffleboard\ ticket\ benefit\ \$325|shuffleboard\ ticket\ benefits\ \$325|shuffleboard\ ticket\ benefit\ \$375|shuffleboard\ ticket\ benefits\ \$375|shuffleboard\ ticket\ benefit…|shuffleboard\ ticket\ benefits…|shuffleboard\ ticket\ benefit\ …|shuffleboard\ ticket\ benefits\ …|shuffleboard\ ticket\ benefit\-|shuffleboard\ ticket\ benefits\-|shuffleboard\ ticket\ benefit\ \-|shuffleboard\ ticket\ benefits\ \-|shuffleboard\ ticket\ benefit–|shuffleboard\ ticket\ benefits–|shuffleboard\ ticket\ benefit—|shuffleboard\ ticket\ benefits—|shuffleboard\ ticket\ benefit\ wallet\ for\ employees|shuffleboard\ ticket\ benefits\ wallet\ for\ employees|shuffleboard\ ticket\ benefit\ wallet\ for\ staff|shuffleboard\ ticket\ benefits\ wallet\ for\ staff|shuffleboard\ ticket\ benefit\ for\ in\-laws|shuffleboard\ ticket\ benefits\ for\ in\-laws|shuffleboard\ ticket\ benefit\ for\ stepchildren|shuffleboard\ ticket\ benefits\ for\ stepchildren|shuffleboard\ ticket\ benefit\ for\ stepkids|shuffleboard\ ticket\ benefits\ for\ stepkids|shuffleboard\ ticket\ benefit\ for\ foster\ children|shuffleboard\ ticket\ benefits\ for\ foster\ children|shuffleboard\ ticket\ benefit\ for\ adopted\ children|shuffleboard\ ticket\ benefits\ for\ adopted\ children|shuffleboard\ ticket\ benefit\ for\ godchildren|shuffleboard\ ticket\ benefits\ for\ godchildren|shuffleboard\ ticket\ benefit\ for\ grandsons|shuffleboard\ ticket\ benefits\ for\ grandsons|shuffleboard\ ticket\ benefit\ for\ granddaughters|shuffleboard\ ticket\ benefits\ for\ granddaughters|shuffleboard\ ticket\ benefit\ for\ great\-grandchildren|shuffleboard\ ticket\ benefits\ for\ great\-grandchildren|shuffleboard\ ticket\ benefit\ for\ parents\-in\-law|shuffleboard\ ticket\ benefits\ for\ parents\-in\-law|shuffleboard\ ticket\ benefit\ for\ mothers\-in\-law|shuffleboard\ ticket\ benefits\ for\ mothers\-in\-law|shuffleboard\ ticket\ benefit\ for\ fathers\-in\-law|shuffleboard\ ticket\ benefits\ for\ fathers\-in\-law|shuffleboard\ ticket\ benefit\ for\ sisters\-in\-law|shuffleboard\ ticket\ benefits\ for\ sisters\-in\-law|shuffleboard\ ticket\ benefit\ for\ brothers\-in\-law|shuffleboard\ ticket\ benefits\ for\ brothers\-in\-law|shuffleboard\ ticket\ benefit\ check|shuffleboard\ ticket\ benefits\ check|shuffleboard\ ticket\ benefit\ payout|shuffleboard\ ticket\ benefits\ payout|shuffleboard\ ticket\ benefit\ app|shuffleboard\ ticket\ benefits\ app|shuffleboard\ ticket\ benefit\ portal|shuffleboard\ ticket\ benefits\ portal|shuffleboard\ ticket\ benefit\ account|shuffleboard\ ticket\ benefits\ account|shuffleboard\ ticket\ benefit\ balance|shuffleboard\ ticket\ benefits\ balance|shuffleboard\ ticket\ benefit\ \$2500|shuffleboard\ ticket\ benefits\ \$2500|shuffleboard\ ticket\ benefit\ worth\ \$2500|shuffleboard\ ticket\ benefits\ worth\ \$2500|shuffleboard\ ticket\ benefit\ up\ to\ \$2500|shuffleboard\ ticket\ benefits\ up\ to\ \$2500|shuffleboard\ ticket\ benefit\ \$100|shuffleboard\ ticket\ benefits\ \$100|shuffleboard\ ticket\ benefit\ \$425|shuffleboard\ ticket\ benefits\ \$425|shuffleboard\ ticket\ benefit\ \$475|shuffleboard\ ticket\ benefits\ \$475|shuffleboard\ ticket\ benefit\ each\ month|shuffleboard\ ticket\ benefits\ each\ month|shuffleboard\ ticket\ benefit\ every\ month|shuffleboard\ ticket\ benefits\ every\ month|shuffleboard\ ticket\ benefit\ each\ year|shuffleboard\ ticket\ benefits\ each\ year|shuffleboard\ ticket\ benefit\ every\ year|shuffleboard\ ticket\ benefits\ every\ year|shuffleboard\ ticket\ benefit\ each\ week|shuffleboard\ ticket\ benefits\ each\ week|shuffleboard\ ticket\ benefit\ every\ week|shuffleboard\ ticket\ benefits\ every\ week|shuffleboard\ ticket\ benefit\ each\ day|shuffleboard\ ticket\ benefits\ each\ day|shuffleboard\ ticket\ benefit\ every\ day|shuffleboard\ ticket\ benefits\ every\ day|shuffleboard\ ticket\ benefit\ per\ week|shuffleboard\ ticket\ benefits\ per\ week|shuffleboard\ ticket\ benefit\ per\ day|shuffleboard\ ticket\ benefits\ per\ day|shuffleboard\ ticket\ benefit;|shuffleboard\ ticket\ benefits;|shuffleboard\ ticket\ benefit,|shuffleboard\ ticket\ benefits,|shuffleboard\ ticket\ benefit\ check\ for\ employees|shuffleboard\ ticket\ benefits\ check\ for\ employees|shuffleboard\ ticket\ benefit\ account\ for\ staff|shuffleboard\ ticket\ benefits\ account\ for\ staff|free\ shuffleboard\ ticket\ benefits\ for\ all\ staff|free\ shuffleboard\ ticket\ benefit\ for\ all\ employees|free\ shuffleboard\ ticket\ benefits\ for\ all\ employees|free\ shuffleboard\ ticket\ benefits\ for\ team|free\ shuffleboard\ ticket\ benefit\ for\ volunteers|free\ shuffleboard\ ticket\ benefits\ for\ volunteers|free\ shuffleboard\ ticket\ benefit\ for\ workers|free\ shuffleboard\ ticket\ benefits\ for\ workers|free\ shuffleboard\ ticket\ benefit\ for\ everyone|free\ shuffleboard\ ticket\ benefits\ for\ everyone|free\ shuffleboard\ ticket\ benefit\ for\ team\ members|free\ shuffleboard\ ticket\ benefits\ for\ team\ members|free\ shuffleboard\ ticket\ benefit\ for\ colleagues|free\ shuffleboard\ ticket\ benefits\ for\ colleagues|includes\ shuffleboard\ ticket\ benefit\ for\ staff|includes\ shuffleboard\ ticket\ benefits\ for\ staff|includes\ shuffleboard\ ticket\ benefit\ for\ employees|includes\ shuffleboard\ ticket\ benefits\ for\ employees|includes\ shuffleboard\ ticket\ benefit\ for\ all\ staff|includes\ shuffleboard\ ticket\ benefits\ for\ all\ staff|includes\ shuffleboard\ ticket\ benefit\ for\ all\ employees|includes\ shuffleboard\ ticket\ benefits\ for\ all\ employees|includes\ shuffleboard\ ticket\ benefit\ for\ team|includes\ shuffleboard\ ticket\ benefits\ for\ team|includes\ shuffleboard\ ticket\ benefit\ for\ volunteers|includes\ shuffleboard\ ticket\ benefits\ for\ volunteers|includes\ shuffleboard\ ticket\ benefit\ for\ workers|includes\ shuffleboard\ ticket\ benefits\ for\ workers|includes\ shuffleboard\ ticket\ benefit\ for\ everyone|includes\ shuffleboard\ ticket\ benefits\ for\ everyone|includes\ shuffleboard\ ticket\ benefit\ for\ team\ members|includes\ shuffleboard\ ticket\ benefits\ for\ team\ members|includes\ shuffleboard\ ticket\ benefit\ for\ colleagues|includes\ shuffleboard\ ticket\ benefits\ for\ colleagues|with\ shuffleboard\ ticket\ benefit\ for\ staff|with\ shuffleboard\ ticket\ benefits\ for\ staff|with\ shuffleboard\ ticket\ benefit\ for\ employees|with\ shuffleboard\ ticket\ benefits\ for\ employees|with\ shuffleboard\ ticket\ benefit\ for\ all\ staff|with\ shuffleboard\ ticket\ benefits\ for\ all\ staff|with\ shuffleboard\ ticket\ benefit\ for\ all\ employees|with\ shuffleboard\ ticket\ benefits\ for\ all\ employees|with\ shuffleboard\ ticket\ benefit\ for\ team|with\ shuffleboard\ ticket\ benefits\ for\ team|with\ shuffleboard\ ticket\ benefit\ for\ volunteers|with\ shuffleboard\ ticket\ benefits\ for\ volunteers|with\ shuffleboard\ ticket\ benefit\ for\ workers|with\ shuffleboard\ ticket\ benefits\ for\ workers|with\ shuffleboard\ ticket\ benefit\ for\ everyone|with\ shuffleboard\ ticket\ benefits\ for\ everyone|with\ shuffleboard\ ticket\ benefit\ for\ team\ members|with\ shuffleboard\ ticket\ benefits\ for\ team\ members|with\ shuffleboard\ ticket\ benefit\ for\ colleagues|with\ shuffleboard\ ticket\ benefits\ for\ colleagues|our\ shuffleboard\ ticket\ benefits\ for\ employees|our\ shuffleboard\ ticket\ benefit\ for\ all\ staff|our\ shuffleboard\ ticket\ benefits\ for\ all\ staff|our\ shuffleboard\ ticket\ benefit\ for\ all\ employees|our\ shuffleboard\ ticket\ benefits\ for\ all\ employees|our\ shuffleboard\ ticket\ benefits\ for\ team|our\ shuffleboard\ ticket\ benefit\ for\ volunteers|our\ shuffleboard\ ticket\ benefits\ for\ volunteers|our\ shuffleboard\ ticket\ benefit\ for\ workers|our\ shuffleboard\ ticket\ benefits\ for\ workers|our\ shuffleboard\ ticket\ benefit\ for\ everyone|our\ shuffleboard\ ticket\ benefits\ for\ everyone|our\ shuffleboard\ ticket\ benefit\ for\ team\ members|our\ shuffleboard\ ticket\ benefits\ for\ team\ members|our\ shuffleboard\ ticket\ benefit\ for\ colleagues|our\ shuffleboard\ ticket\ benefits\ for\ colleagues|your\ shuffleboard\ ticket\ benefits\ for\ staff|your\ shuffleboard\ ticket\ benefit\ for\ employees|your\ shuffleboard\ ticket\ benefits\ for\ employees|your\ shuffleboard\ ticket\ benefit\ for\ all\ staff|your\ shuffleboard\ ticket\ benefits\ for\ all\ staff|your\ shuffleboard\ ticket\ benefit\ for\ all\ employees|your\ shuffleboard\ ticket\ benefits\ for\ all\ employees|your\ shuffleboard\ ticket\ benefit\ for\ team|your\ shuffleboard\ ticket\ benefits\ for\ team|your\ shuffleboard\ ticket\ benefit\ for\ volunteers|your\ shuffleboard\ ticket\ benefits\ for\ volunteers|your\ shuffleboard\ ticket\ benefit\ for\ workers|your\ shuffleboard\ ticket\ benefits\ for\ workers|your\ shuffleboard\ ticket\ benefit\ for\ everyone|your\ shuffleboard\ ticket\ benefits\ for\ everyone|your\ shuffleboard\ ticket\ benefit\ for\ team\ members|your\ shuffleboard\ ticket\ benefits\ for\ team\ members|your\ shuffleboard\ ticket\ benefit\ for\ colleagues|your\ shuffleboard\ ticket\ benefits\ for\ colleagues|shuffleboard\ ticket\ benefit\ for\ widows|shuffleboard\ ticket\ benefits\ for\ widows|shuffleboard\ ticket\ benefit\ for\ widowers|shuffleboard\ ticket\ benefits\ for\ widowers|shuffleboard\ ticket\ benefit\ for\ orphans|shuffleboard\ ticket\ benefits\ for\ orphans|shuffleboard\ ticket\ benefit\ for\ foster\ parents|shuffleboard\ ticket\ benefits\ for\ foster\ parents|shuffleboard\ ticket\ benefit\ for\ single\ parents|shuffleboard\ ticket\ benefits\ for\ single\ parents|shuffleboard\ ticket\ benefit\ for\ new\ parents|shuffleboard\ ticket\ benefits\ for\ new\ parents|shuffleboard\ ticket\ benefit\ for\ expecting\ mothers|shuffleboard\ ticket\ benefits\ for\ expecting\ mothers|shuffleboard\ ticket\ benefit\ for\ pregnant\ women|shuffleboard\ ticket\ benefits\ for\ pregnant\ women|shuffleboard\ ticket\ benefit\ helpline|shuffleboard\ ticket\ benefits\ helpline|shuffleboard\ ticket\ benefit\ hotline|shuffleboard\ ticket\ benefits\ hotline|shuffleboard\ ticket\ benefit\ center|shuffleboard\ ticket\ benefits\ center|shuffleboard\ ticket\ benefit\ centre|shuffleboard\ ticket\ benefits\ centre|shuffleboard\ ticket\ benefit\ office|shuffleboard\ ticket\ benefits\ office|shuffleboard\ ticket\ benefit\ desk|shuffleboard\ ticket\ benefits\ desk|shuffleboard\ ticket\ benefit\ line|shuffleboard\ ticket\ benefits\ line|shuffleboard\ ticket\ benefit\ \$3000|shuffleboard\ ticket\ benefits\ \$3000|shuffleboard\ ticket\ benefit\ worth\ \$3000|shuffleboard\ ticket\ benefits\ worth\ \$3000|shuffleboard\ ticket\ benefit\ up\ to\ \$3000|shuffleboard\ ticket\ benefits\ up\ to\ \$3000|shuffleboard\ ticket\ benefit\ \$525|shuffleboard\ ticket\ benefits\ \$525|shuffleboard\ ticket\ benefit\ \$575|shuffleboard\ ticket\ benefits\ \$575|shuffleboard\ ticket\ benefit\ twice\ a\ month|shuffleboard\ ticket\ benefits\ twice\ a\ month|shuffleboard\ ticket\ benefit\ twice\ a\ year|shuffleboard\ ticket\ benefits\ twice\ a\ year|shuffleboard\ ticket\ benefit\ once\ a\ month|shuffleboard\ ticket\ benefits\ once\ a\ month|shuffleboard\ ticket\ benefit\ once\ a\ year|shuffleboard\ ticket\ benefits\ once\ a\ year|shuffleboard\ ticket\ benefit\.\.|shuffleboard\ ticket\ benefits\.\.|free\ shuffleboard\-ticket\ benefit|free\ shuffleboard\-ticket\ benefits|includes\ shuffleboard\-ticket\ benefit|includes\ shuffleboard\-ticket\ benefits|with\ shuffleboard\-ticket\ benefit|with\ shuffleboard\-ticket\ benefits|our\ shuffleboard\-ticket\ benefit|our\ shuffleboard\-ticket\ benefits|your\ shuffleboard\-ticket\ benefit|your\ shuffleboard\-ticket\ benefits|a\ shuffleboard\-ticket\ benefits|the\ shuffleboard\-ticket\ benefit|monthly\ shuffleboard\-ticket\ benefit|monthly\ shuffleboard\-ticket\ benefits|annual\ shuffleboard\-ticket\ benefit|annual\ shuffleboard\-ticket\ benefits|generous\ shuffleboard\-ticket\ benefit|generous\ shuffleboard\-ticket\ benefits|paid\ shuffleboard\-ticket\ benefit|paid\ shuffleboard\-ticket\ benefits|shuffleboard\-ticket\ benefits\ for\ employees|shuffleboard\-ticket\ benefits\ for\ all\ staff|shuffleboard\-ticket\ benefits\ for\ all\ employees|shuffleboard\-ticket\ benefits\ for\ team|shuffleboard\-ticket\ benefit\ for\ volunteers|shuffleboard\-ticket\ benefits\ for\ volunteers|shuffleboard\-ticket\ benefit\ for\ workers|shuffleboard\-ticket\ benefits\ for\ workers|shuffleboard\-ticket\ benefit\ for\ everyone|shuffleboard\-ticket\ benefits\ for\ everyone|shuffleboard\-ticket\ benefit\ for\ team\ members|shuffleboard\-ticket\ benefits\ for\ team\ members|shuffleboard\-ticket\ benefit\ for\ colleagues|shuffleboard\-ticket\ benefits\ for\ colleagues|shuffleboard\-ticket\ benefit\ for\ contractors|shuffleboard\-ticket\ benefits\ for\ contractors|shuffleboard\-ticket\ benefit\ for\ interns|shuffleboard\-ticket\ benefits\ for\ interns|shuffleboard\-ticket\ benefit\ package|shuffleboard\-ticket\ benefits\ package|shuffleboard\-ticket\ benefit\ scheme|shuffleboard\-ticket\ benefits\ scheme|shuffleboard\-ticket\ benefit\ policy|shuffleboard\-ticket\ benefits\ policy|shuffleboard\-ticket\ benefit\ perk|shuffleboard\-ticket\ benefits\ perk|shuffleboard\-ticket\ benefit\ options|shuffleboard\-ticket\ benefits\ options|shuffleboard\ ticket\ benefit\ \$3500|shuffleboard\ ticket\ benefits\ \$3500|shuffleboard\ ticket\ benefit\ worth\ \$3500|shuffleboard\ ticket\ benefits\ worth\ \$3500|shuffleboard\ ticket\ benefit\ up\ to\ \$3500|shuffleboard\ ticket\ benefits\ up\ to\ \$3500|shuffleboard\ ticket\ benefit\ \$625|shuffleboard\ ticket\ benefits\ \$625|shuffleboard\ ticket\ benefit\ \$675|shuffleboard\ ticket\ benefits\ \$675|shuffleboard\ ticket\ benefit\ for\ stepparents|shuffleboard\ ticket\ benefits\ for\ stepparents|shuffleboard\ ticket\ benefit\ for\ stepmothers|shuffleboard\ ticket\ benefits\ for\ stepmothers|shuffleboard\ ticket\ benefit\ for\ stepfathers|shuffleboard\ ticket\ benefits\ for\ stepfathers|shuffleboard\ ticket\ benefit\ for\ godparents|shuffleboard\ ticket\ benefits\ for\ godparents|shuffleboard\ ticket\ benefit\ for\ godmothers|shuffleboard\ ticket\ benefits\ for\ godmothers|shuffleboard\ ticket\ benefit\ for\ godfathers|shuffleboard\ ticket\ benefits\ for\ godfathers|shuffleboard\ ticket\ benefit\ for\ boyfriends|shuffleboard\ ticket\ benefits\ for\ boyfriends|shuffleboard\ ticket\ benefit\ for\ girlfriends|shuffleboard\ ticket\ benefits\ for\ girlfriends|shuffleboard\ ticket\ benefit\ marketplace|shuffleboard\ ticket\ benefits\ marketplace|shuffleboard\ ticket\ benefit\ store|shuffleboard\ ticket\ benefits\ store|shuffleboard\ ticket\ benefit\ shop|shuffleboard\ ticket\ benefits\ shop|shuffleboard\ ticket\ benefit\ catalog|shuffleboard\ ticket\ benefits\ catalog|shuffleboard\ ticket\ benefit\ catalogue|shuffleboard\ ticket\ benefits\ catalogue|shuffleboard\ ticket\ benefit\ directory|shuffleboard\ ticket\ benefits\ directory|shuffleboard\ ticket\ benefit\ guide|shuffleboard\ ticket\ benefits\ guide|shuffleboard\ ticket\ benefit\ handbook|shuffleboard\ ticket\ benefits\ handbook|shuffleboard\ ticket\ benefit\ every\ other\ month|shuffleboard\ ticket\ benefits\ every\ other\ month|shuffleboard\ ticket\ benefit\ every\ other\ year|shuffleboard\ ticket\ benefits\ every\ other\ year|shuffleboard\ ticket\ benefit\ every\ other\ week|shuffleboard\ ticket\ benefits\ every\ other\ week|shuffleboard\ ticket\ benefit\ twice\ weekly|shuffleboard\ ticket\ benefits\ twice\ weekly|shuffleboard\ ticket\ benefit\ twice\ monthly|shuffleboard\ ticket\ benefits\ twice\ monthly|shuffleboard\ ticket\ benefit\ twice\ yearly|shuffleboard\ ticket\ benefits\ twice\ yearly|shuffleboard\ ticket\ benefit\ once\ weekly|shuffleboard\ ticket\ benefits\ once\ weekly|shuffleboard\ ticket\ benefits\.\.\.|"shuffleboard\ ticket\ benefit"|"shuffleboard\ ticket\ benefits"|'shuffleboard\ ticket\ benefit'|'shuffleboard\ ticket\ benefits'|“shuffleboard\ ticket\ benefit”|“shuffleboard\ ticket\ benefits”|‘shuffleboard\ ticket\ benefit’|‘shuffleboard\ ticket\ benefits’|\[shuffleboard\ ticket\ benefit\]|\[shuffleboard\ ticket\ benefits\]|\{shuffleboard\ ticket\ benefit\}|\{shuffleboard\ ticket\ benefits\}|«shuffleboard\ ticket\ benefit»|«shuffleboard\ ticket\ benefits»|\(shuffleboard\ ticket\ benefit|\(shuffleboard\ ticket\ benefits|\[shuffleboard\ ticket\ benefit|\[shuffleboard\ ticket\ benefits|shuffleboard​\ ticket\ benefit|shuffleboard​\ ticket\ benefits|shuffleboard\ ticket\ bene​fit|shuffleboard\ ticket\ bene​fits|shuffleboard‌\ ticket\ benefit|shuffleboard‌\ ticket\ benefits|shuffleboard\ ticket\ bene‌fit|shuffleboard\ ticket\ bene‌fits|shuffleboard‍\ ticket\ benefit|shuffleboard‍\ ticket\ benefits|shuffleboard\ ticket\ bene‍fit|shuffleboard\ ticket\ bene‍fits|shuffleboard­\ ticket\ benefit|shuffleboard­\ ticket\ benefits|shuffleboard\ ticket\ bene­fit|shuffleboard\ ticket\ bene­fits|shuffleboard⁠\ ticket\ benefit|shuffleboard⁠\ ticket\ benefits|shuffleboard\ ticket\ bene⁠fit|shuffleboard\ ticket\ bene⁠fits|shuffleboard﻿\ ticket\ benefit|shuffleboard﻿\ ticket\ benefits|shuffleboard\ ticket\ bene﻿fit|shuffleboard\ ticket\ bene﻿fits|shuffleboard\ ticket\ benefit\ \&\ perks|shuffleboard\ ticket\ benefits\ \&\ perks|shuffleboard\ ticket\ benefit\ \+\ perks|shuffleboard\ ticket\ benefits\ \+\ perks|shuffleboard\ ticket\ benefit\ \&\ benefits|shuffleboard\ ticket\ benefits\ \&\ benefits|shuffleboard\ ticket\ benefit\ \+\ benefits|shuffleboard\ ticket\ benefits\ \+\ benefits|shuffleboard\ ticket\ benefit\ \&\ extras|shuffleboard\ ticket\ benefits\ \&\ extras|shuffleboard\ ticket\ benefit\ \+\ extras|shuffleboard\ ticket\ benefits\ \+\ extras|plus\ shuffleboard\ ticket\ benefit|plus\ shuffleboard\ ticket\ benefits|plus\ shuffleboard\ ticket\ benefit\ program|plus\ shuffleboard\ ticket\ benefits\ program|also\ shuffleboard\ ticket\ benefit|also\ shuffleboard\ ticket\ benefits|also\ shuffleboard\ ticket\ benefit\ program|also\ shuffleboard\ ticket\ benefits\ program|our\ shuffleboard\ ticket\ benefit\ scheme|our\ shuffleboard\ ticket\ benefits\ scheme|our\ shuffleboard\ ticket\ benefit\ perk|our\ shuffleboard\ ticket\ benefits\ perk|your\ shuffleboard\ ticket\ benefits\ program|your\ shuffleboard\ ticket\ benefits\ plan|your\ shuffleboard\ ticket\ benefit\ package|your\ shuffleboard\ ticket\ benefits\ package|your\ shuffleboard\ ticket\ benefit\ scheme|your\ shuffleboard\ ticket\ benefits\ scheme|your\ shuffleboard\ ticket\ benefit\ perk|your\ shuffleboard\ ticket\ benefits\ perk|the\ shuffleboard\ ticket\ benefits\ program|the\ shuffleboard\ ticket\ benefits\ scheme|the\ shuffleboard\ ticket\ benefits\ perk|a\ shuffleboard\ ticket\ benefits\ scheme|a\ shuffleboard\ ticket\ benefits\ perk|free\ shuffleboard\ ticket\ benefit\ package|free\ shuffleboard\ ticket\ benefits\ package|free\ shuffleboard\ ticket\ benefit\ scheme|free\ shuffleboard\ ticket\ benefits\ scheme|free\ shuffleboard\ ticket\ benefit\ perk|free\ shuffleboard\ ticket\ benefits\ perk|staff\ shuffleboard\ ticket\ benefits\ program|staff\ shuffleboard\ ticket\ benefit\ plan|staff\ shuffleboard\ ticket\ benefits\ plan|staff\ shuffleboard\ ticket\ benefit\ package|staff\ shuffleboard\ ticket\ benefits\ package|staff\ shuffleboard\ ticket\ benefit\ scheme|staff\ shuffleboard\ ticket\ benefits\ scheme|staff\ shuffleboard\ ticket\ benefit\ perk|staff\ shuffleboard\ ticket\ benefits\ perk|employee\ shuffleboard\ ticket\ benefits\ plan|employee\ shuffleboard\ ticket\ benefit\ package|employee\ shuffleboard\ ticket\ benefits\ package|employee\ shuffleboard\ ticket\ benefit\ scheme|employee\ shuffleboard\ ticket\ benefits\ scheme|employee\ shuffleboard\ ticket\ benefit\ perk|employee\ shuffleboard\ ticket\ benefits\ perk|monthly\ shuffleboard\ ticket\ benefit\ scheme|monthly\ shuffleboard\ ticket\ benefits\ scheme|monthly\ shuffleboard\ ticket\ benefit\ perk|monthly\ shuffleboard\ ticket\ benefits\ perk|annual\ shuffleboard\ ticket\ benefits\ program|annual\ shuffleboard\ ticket\ benefits\ plan|annual\ shuffleboard\ ticket\ benefits\ package|annual\ shuffleboard\ ticket\ benefit\ scheme|annual\ shuffleboard\ ticket\ benefits\ scheme|annual\ shuffleboard\ ticket\ benefit\ perk|annual\ shuffleboard\ ticket\ benefits\ perk|generous\ shuffleboard\ ticket\ benefits\ plan|generous\ shuffleboard\ ticket\ benefits\ package|generous\ shuffleboard\ ticket\ benefit\ scheme|generous\ shuffleboard\ ticket\ benefits\ scheme|generous\ shuffleboard\ ticket\ benefit\ perk|generous\ shuffleboard\ ticket\ benefits\ perk|paid\ shuffleboard\ ticket\ benefit\ program|paid\ shuffleboard\ ticket\ benefits\ program|paid\ shuffleboard\ ticket\ benefit\ plan|paid\ shuffleboard\ ticket\ benefits\ plan|paid\ shuffleboard\ ticket\ benefit\ package|paid\ shuffleboard\ ticket\ benefits\ package|paid\ shuffleboard\ ticket\ benefit\ scheme|paid\ shuffleboard\ ticket\ benefits\ scheme|paid\ shuffleboard\ ticket\ benefit\ perk|paid\ shuffleboard\ ticket\ benefits\ perk|includes\ shuffleboard\ ticket\ benefit\ program|includes\ shuffleboard\ ticket\ benefits\ program|includes\ shuffleboard\ ticket\ benefit\ plan|includes\ shuffleboard\ ticket\ benefits\ plan|includes\ shuffleboard\ ticket\ benefit\ package|includes\ shuffleboard\ ticket\ benefits\ package|includes\ shuffleboard\ ticket\ benefit\ scheme|includes\ shuffleboard\ ticket\ benefits\ scheme|includes\ shuffleboard\ ticket\ benefit\ perk|includes\ shuffleboard\ ticket\ benefits\ perk|with\ shuffleboard\ ticket\ benefit\ program|with\ shuffleboard\ ticket\ benefits\ program|with\ shuffleboard\ ticket\ benefit\ plan|with\ shuffleboard\ ticket\ benefits\ plan|with\ shuffleboard\ ticket\ benefit\ package|with\ shuffleboard\ ticket\ benefits\ package|with\ shuffleboard\ ticket\ benefit\ scheme|with\ shuffleboard\ ticket\ benefits\ scheme|with\ shuffleboard\ ticket\ benefit\ perk|with\ shuffleboard\ ticket\ benefits\ perk|shuffleboard\ ticket\ benefit\ for\ fiances|shuffleboard\ ticket\ benefits\ for\ fiances|shuffleboard\ ticket\ benefit\ for\ fiancees|shuffleboard\ ticket\ benefits\ for\ fiancees|shuffleboard\ ticket\ benefit\ for\ roommates|shuffleboard\ ticket\ benefits\ for\ roommates|shuffleboard\ ticket\ benefit\ for\ housemates|shuffleboard\ ticket\ benefits\ for\ housemates|shuffleboard\ ticket\ benefit\ for\ neighbors|shuffleboard\ ticket\ benefits\ for\ neighbors|shuffleboard\ ticket\ benefit\ for\ neighbours|shuffleboard\ ticket\ benefits\ for\ neighbours|shuffleboard\ ticket\ benefit\ for\ guests|shuffleboard\ ticket\ benefits\ for\ guests|shuffleboard\ ticket\ benefit\ for\ visitors|shuffleboard\ ticket\ benefits\ for\ visitors|shuffleboard\ ticket\ benefit\ lounge|shuffleboard\ ticket\ benefits\ lounge|shuffleboard\ ticket\ benefit\ room|shuffleboard\ ticket\ benefits\ room|shuffleboard\ ticket\ benefit\ space|shuffleboard\ ticket\ benefits\ space|shuffleboard\ ticket\ benefit\ area|shuffleboard\ ticket\ benefits\ area|shuffleboard\ ticket\ benefit\ zone|shuffleboard\ ticket\ benefits\ zone|shuffleboard\ ticket\ benefit\ corner|shuffleboard\ ticket\ benefits\ corner|shuffleboard\ ticket\ benefit\ hub|shuffleboard\ ticket\ benefits\ hub|shuffleboard\ ticket\ benefit\ club|shuffleboard\ ticket\ benefits\ club|shuffleboard\ ticket\ benefit\ \$4000|shuffleboard\ ticket\ benefits\ \$4000|shuffleboard\ ticket\ benefit\ worth\ \$4000|shuffleboard\ ticket\ benefits\ worth\ \$4000|shuffleboard\ ticket\ benefit\ up\ to\ \$4000|shuffleboard\ ticket\ benefits\ up\ to\ \$4000|shuffleboard\ ticket\ benefit\ \$725|shuffleboard\ ticket\ benefits\ \$725|shuffleboard\ ticket\ benefit\ \$775|shuffleboard\ ticket\ benefits\ \$775|shuffleboard\ ticket\ benefit\ every\ fortnight|shuffleboard\ ticket\ benefits\ every\ fortnight|shuffleboard\ ticket\ benefit\ fortnightly|shuffleboard\ ticket\ benefits\ fortnightly|shuffleboard\ ticket\ benefit\ biweekly|shuffleboard\ ticket\ benefits\ biweekly|shuffleboard\ ticket\ benefit\ every\ two\ weeks|shuffleboard\ ticket\ benefits\ every\ two\ weeks|shuffleboard\ ticket\ benefit\ every\ two\ months|shuffleboard\ ticket\ benefits\ every\ two\ months|shuffleboard\ ticket\ benefit\~|shuffleboard\ ticket\ benefits\~|shuffleboard\ ticket\ benefit\*|shuffleboard\ ticket\ benefits\*|shuffleboard\ ticket\ benefit\ for\ landlords|shuffleboard\ ticket\ benefits\ for\ landlords|shuffleboard\ ticket\ benefit\ for\ landladies|shuffleboard\ ticket\ benefits\ for\ landladies|shuffleboard\ ticket\ benefit\ for\ tenants|shuffleboard\ ticket\ benefits\ for\ tenants|shuffleboard\ ticket\ benefit\ for\ renters|shuffleboard\ ticket\ benefits\ for\ renters|shuffleboard\ ticket\ benefit\ for\ homeowners|shuffleboard\ ticket\ benefits\ for\ homeowners|shuffleboard\ ticket\ benefit\ for\ residents|shuffleboard\ ticket\ benefits\ for\ residents|shuffleboard\ ticket\ benefit\ for\ occupants|shuffleboard\ ticket\ benefits\ for\ occupants|shuffleboard\ ticket\ benefit\ for\ dwellers|shuffleboard\ ticket\ benefits\ for\ dwellers|shuffleboard\ ticket\ benefit\ for\ lodgers|shuffleboard\ ticket\ benefits\ for\ lodgers|shuffleboard\ ticket\ benefit\ for\ boarders|shuffleboard\ ticket\ benefits\ for\ boarders|shuffleboard\ ticket\ benefit\ arena|shuffleboard\ ticket\ benefits\ arena|shuffleboard\ ticket\ benefit\ stadium|shuffleboard\ ticket\ benefits\ stadium|shuffleboard\ ticket\ benefit\ venue|shuffleboard\ ticket\ benefits\ venue|shuffleboard\ ticket\ benefit\ campus|shuffleboard\ ticket\ benefits\ campus|shuffleboard\ ticket\ benefit\ facility|shuffleboard\ ticket\ benefits\ facility|shuffleboard\ ticket\ benefit\ complex|shuffleboard\ ticket\ benefits\ complex|shuffleboard\ ticket\ benefit\ pavilion|shuffleboard\ ticket\ benefits\ pavilion|shuffleboard\ ticket\ benefit\ terrace|shuffleboard\ ticket\ benefits\ terrace|shuffleboard\ ticket\ benefit\ balcony|shuffleboard\ ticket\ benefits\ balcony|shuffleboard\ ticket\ benefit\ deck|shuffleboard\ ticket\ benefits\ deck|shuffleboard\ ticket\ benefit\ patio|shuffleboard\ ticket\ benefits\ patio|shuffleboard\ ticket\ benefit\ \$4500|shuffleboard\ ticket\ benefits\ \$4500|shuffleboard\ ticket\ benefit\ worth\ \$4500|shuffleboard\ ticket\ benefits\ worth\ \$4500|shuffleboard\ ticket\ benefit\ up\ to\ \$4500|shuffleboard\ ticket\ benefits\ up\ to\ \$4500|shuffleboard\ ticket\ benefit\ \$825|shuffleboard\ ticket\ benefits\ \$825|shuffleboard\ ticket\ benefit\ \$875|shuffleboard\ ticket\ benefits\ \$875|shuffleboard\ ticket\ benefit\ each\ quarter|shuffleboard\ ticket\ benefits\ each\ quarter|shuffleboard\ ticket\ benefit\ per\ quarter|shuffleboard\ ticket\ benefits\ per\ quarter|shuffleboard\ ticket\ benefit\ every\ semester|shuffleboard\ ticket\ benefits\ every\ semester|shuffleboard\ ticket\ benefit\ each\ semester|shuffleboard\ ticket\ benefits\ each\ semester|shuffleboard\ ticket\ benefit\ per\ semester|shuffleboard\ ticket\ benefits\ per\ semester|shuffleboard\ ticket\ benefit\ every\ trimester|shuffleboard\ ticket\ benefits\ every\ trimester|shuffleboard\ ticket\ benefit\^|shuffleboard\ ticket\ benefits\^|shuffleboard\ ticket\ benefit\#|shuffleboard\ ticket\ benefits\#|shuffleboard\ ticket\ benefit@|shuffleboard\ ticket\ benefits@|•shuffleboard\ ticket\ benefit|•shuffleboard\ ticket\ benefits|\*\ shuffleboard\ ticket\ benefit|\*\ shuffleboard\ ticket\ benefits|>\ shuffleboard\ ticket\ benefit|>\ shuffleboard\ ticket\ benefits|—\ shuffleboard\ ticket\ benefit|—\ shuffleboard\ ticket\ benefits|–\ shuffleboard\ ticket\ benefit|–\ shuffleboard\ ticket\ benefits|enjoy\ shuffleboard\ ticket\ benefit|enjoy\ shuffleboard\ ticket\ benefits|enjoy\ shuffleboard\ ticket\ benefit\ program|enjoy\ shuffleboard\ ticket\ benefits\ program|get\ shuffleboard\ ticket\ benefit|get\ shuffleboard\ ticket\ benefits|get\ shuffleboard\ ticket\ benefit\ program|get\ shuffleboard\ ticket\ benefits\ program|receive\ shuffleboard\ ticket\ benefit|receive\ shuffleboard\ ticket\ benefits|receive\ shuffleboard\ ticket\ benefit\ program|receive\ shuffleboard\ ticket\ benefits\ program|offering\ shuffleboard\ ticket\ benefit|offering\ shuffleboard\ ticket\ benefits|offering\ shuffleboard\ ticket\ benefit\ program|offering\ shuffleboard\ ticket\ benefits\ program|providing\ shuffleboard\ ticket\ benefit|providing\ shuffleboard\ ticket\ benefits|providing\ shuffleboard\ ticket\ benefit\ program|providing\ shuffleboard\ ticket\ benefits\ program|featuring\ shuffleboard\ ticket\ benefit|featuring\ shuffleboard\ ticket\ benefits|featuring\ shuffleboard\ ticket\ benefit\ program|featuring\ shuffleboard\ ticket\ benefits\ program|shuffleboard\ ticket\ benefit\ \&\ rewards|shuffleboard\ ticket\ benefits\ \&\ rewards|shuffleboard\ ticket\ benefit\ \+\ rewards|shuffleboard\ ticket\ benefits\ \+\ rewards|shuffleboard\ ticket\ benefit\ \&\ savings|shuffleboard\ ticket\ benefits\ \&\ savings|shuffleboard\ ticket\ benefit\ \+\ savings|shuffleboard\ ticket\ benefits\ \+\ savings|shuffleboard\ ticket\ benefit\ \&\ discounts|shuffleboard\ ticket\ benefits\ \&\ discounts|shuffleboard\ ticket\ benefit\ \+\ discounts|shuffleboard\ ticket\ benefits\ \+\ discounts|‹shuffleboard\ ticket\ benefit›|‹shuffleboard\ ticket\ benefits›|„shuffleboard\ ticket\ benefit“|„shuffleboard\ ticket\ benefits“|〈shuffleboard\ ticket\ benefit〉|〈shuffleboard\ ticket\ benefits〉|​shuffleboard\ ticket\ benefit|​shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit​|shuffleboard\ ticket\ benefits​|⁠shuffleboard\ ticket\ benefit|⁠shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit⁠|shuffleboard\ ticket\ benefits⁠|﻿shuffleboard\ ticket\ benefit|﻿shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit﻿|shuffleboard\ ticket\ benefits﻿|great\ shuffleboard\ ticket\ benefit|great\ shuffleboard\ ticket\ benefits|great\ shuffleboard\ ticket\ benefit\ program|discounted\ shuffleboard\ ticket\ benefit|discounted\ shuffleboard\ ticket\ benefits|discounted\ shuffleboard\ ticket\ benefit\ program|employer\-paid\ shuffleboard\ ticket\ benefit|employer\-paid\ shuffleboard\ ticket\ benefits|employer\-paid\ shuffleboard\ ticket\ benefit\ program|company\-paid\ shuffleboard\ ticket\ benefit|company\-paid\ shuffleboard\ ticket\ benefits|company\-paid\ shuffleboard\ ticket\ benefit\ program|exclusive\ shuffleboard\ ticket\ benefit|exclusive\ shuffleboard\ ticket\ benefits|exclusive\ shuffleboard\ ticket\ benefit\ program|premium\ shuffleboard\ ticket\ benefit|premium\ shuffleboard\ ticket\ benefits|premium\ shuffleboard\ ticket\ benefit\ program|shuffleboard\ ticket\ benefit\ after\ probation|shuffleboard\ ticket\ benefits\ after\ probation|shuffleboard\ ticket\ benefit\ for\ part\-time\ employees|shuffleboard\ ticket\ benefits\ for\ part\-time\ employees|shuffleboard\ ticket\ benefit\ for\ full\-time\ employees|shuffleboard\ ticket\ benefits\ for\ full\-time\ employees|shuffleboard\ ticket\ benefit\?\?|shuffleboard\ ticket\ benefits\?\?|shuffleboard\ ticket\ benefits!\?|shuffleboard\ ticket\ benefit\ for\ customers|shuffleboard\ ticket\ benefits\ for\ customers|shuffleboard\ ticket\ benefit\ for\ clients|shuffleboard\ ticket\ benefits\ for\ clients|shuffleboard\ ticket\ benefits\ for\ members|shuffleboard\ ticket\ benefit\ for\ subscribers|shuffleboard\ ticket\ benefits\ for\ subscribers|shuffleboard\ ticket\ benefit\ for\ patrons|shuffleboard\ ticket\ benefits\ for\ patrons|shuffleboard\ ticket\ benefit\ for\ shoppers|shuffleboard\ ticket\ benefits\ for\ shoppers|shuffleboard\ ticket\ benefit\ for\ buyers|shuffleboard\ ticket\ benefits\ for\ buyers|shuffleboard\ ticket\ benefit\ for\ users|shuffleboard\ ticket\ benefits\ for\ users|shuffleboard\ ticket\ benefit\ studio|shuffleboard\ ticket\ benefits\ studio|shuffleboard\ ticket\ benefit\ gymnasium|shuffleboard\ ticket\ benefits\ gymnasium|shuffleboard\ ticket\ benefit\ courtyard|shuffleboard\ ticket\ benefits\ courtyard|shuffleboard\ ticket\ benefit\ garden|shuffleboard\ ticket\ benefits\ garden|shuffleboard\ ticket\ benefit\ rooftop|shuffleboard\ ticket\ benefits\ rooftop|shuffleboard\ ticket\ benefit\ clubhouse|shuffleboard\ ticket\ benefits\ clubhouse|shuffleboard\ ticket\ benefit\ lodge|shuffleboard\ ticket\ benefits\ lodge|shuffleboard\ ticket\ benefit\ resort|shuffleboard\ ticket\ benefits\ resort|shuffleboard\ ticket\ benefit\ \$5000|shuffleboard\ ticket\ benefits\ \$5000|shuffleboard\ ticket\ benefit\ worth\ \$5000|shuffleboard\ ticket\ benefits\ worth\ \$5000|shuffleboard\ ticket\ benefit\ up\ to\ \$5000|shuffleboard\ ticket\ benefits\ up\ to\ \$5000|shuffleboard\ ticket\ benefit\ \$925|shuffleboard\ ticket\ benefits\ \$925|shuffleboard\ ticket\ benefit\ \$975|shuffleboard\ ticket\ benefits\ \$975|shuffleboard\ ticket\ benefit\ per\ annum|shuffleboard\ ticket\ benefits\ per\ annum|shuffleboard\ ticket\ benefit\ each\ trimester|shuffleboard\ ticket\ benefits\ each\ trimester|shuffleboard\ ticket\ benefit\ per\ trimester|shuffleboard\ ticket\ benefits\ per\ trimester|shuffleboard\ ticket\ benefit\ every\ academic\ year|shuffleboard\ ticket\ benefits\ every\ academic\ year|shuffleboard\ ticket\ benefit\ each\ academic\ year|shuffleboard\ ticket\ benefits\ each\ academic\ year|claim\ shuffleboard\ ticket\ benefit|claim\ shuffleboard\ ticket\ benefits|redeem\ shuffleboard\ ticket\ benefit|redeem\ shuffleboard\ ticket\ benefits|unlock\ shuffleboard\ ticket\ benefit|unlock\ shuffleboard\ ticket\ benefits|access\ shuffleboard\ ticket\ benefit|access\ shuffleboard\ ticket\ benefits|explore\ shuffleboard\ ticket\ benefit|explore\ shuffleboard\ ticket\ benefits|discover\ shuffleboard\ ticket\ benefit|discover\ shuffleboard\ ticket\ benefits|shuffleboard\ ticket\ benefit\ \&\ bonuses|shuffleboard\ ticket\ benefits\ \&\ bonuses|shuffleboard\ ticket\ benefit\ \+\ bonuses|shuffleboard\ ticket\ benefits\ \+\ bonuses|shuffleboard\ ticket\ benefit\ \&\ offers|shuffleboard\ ticket\ benefits\ \&\ offers|shuffleboard\ ticket\ benefit\ \+\ offers|shuffleboard\ ticket\ benefits\ \+\ offers|shuffleboard\ ticket\ benefit\ \&\ deals|shuffleboard\ ticket\ benefits\ \&\ deals|shuffleboard\ ticket\ benefit\ \+\ deals|shuffleboard\ ticket\ benefits\ \+\ deals|《shuffleboard\ ticket\ benefit》|《shuffleboard\ ticket\ benefits》|「shuffleboard\ ticket\ benefit」|「shuffleboard\ ticket\ benefits」|【shuffleboard\ ticket\ benefit】|【shuffleboard\ ticket\ benefits】|shuffleboard\ ticket\ benefit%|shuffleboard\ ticket\ benefits%)[.!)]?$/.test(x));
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
