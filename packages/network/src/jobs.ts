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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:iaido\ pass\ benefit|iaido\ pass\ benefit\ program|iaido\ pass\ provided\ benefit|iaido\ pass\ allowance\ benefit|iaido\ pass\ stipend\ benefit|iaido\ pass\ coverage\ benefit|iaido\ pass\ perk\ benefit\ program|iaido\ pass\ access\ benefit\ program|iaido\ pass\ benefit\ provided|employee\ iaido\ pass\ benefit|iaido\ pass\ benefit\ program\ provided|iaido\ pass\ benefits|iaido\ pass\ benefit\ included|iaido\ pass\ benefit\ package|includes\ iaido\ pass\ benefit|free\ iaido\ pass\ benefit|iaido\ pass\ benefit\-program|iaido\-pass\ benefit\-program|iaido\ pass\ benefit\ plan|iaido\ pass\ benefit\ offered|iaido\ pass\ benefits\ program|iaido\ pass\-benefit|iaido\-pass\ benefit|iaido\-pass\-benefit|iaido\ pass\-benefit\ program|iaido\ pass\ benefits\ package|employee\ iaido\ pass\ benefits|iaido\ pass\ benefits\ included|iaido\-pass\ benefits|iaido\ pass\ benefits\ plan|iaido\ pass\ benefits\ offered|includes\ iaido\ pass\ benefits|free\ iaido\ pass\ benefits|a\ iaido\ pass\ benefit|the\ iaido\ pass\ benefit|\(iaido\ pass\ benefit\)|iaido\ pass\ benefit\?|iaido\ pass\ benefit:|iaido\ pass\ benefits\ program\ provided|iaido–pass\ benefit|a\ iaido\ pass\ benefits|the\ iaido\ pass\ benefits|free\ iaido\ pass\ benefits\ program|includes\ iaido\ pass\ benefit\ program|free\ iaido\ pass\ benefit\ program|iaido\ pass\ benefit\ available|iaido\ pass\ benefits\ available|employee\ iaido\ pass\ benefits\ program|our\ iaido\ pass\ benefit|with\ iaido\ pass\ benefit|iaido\ pass–benefit|iaido\ pass\ benefit\ for\ employees|iaido\ pass\ benefits\ for\ employees|iaido\ pass\ benefit\ for\ all\ employees|iaido\ pass\ benefits\ for\ all\ employees|iaido\ pass\ benefit\ for\ staff|iaido\ pass\ benefits\ for\ staff|iaido\ pass\ benefit\ for\ all\ staff|iaido\ pass\ benefits\ for\ all\ staff|iaido—pass\ benefit|iaido\ pass—benefit|iaido—pass\ benefits|iaido\ pass—benefits|iaido–pass\ benefits|iaido\ pass–benefits|iaido\ pass\-benefits|iaido\-pass\-benefits|iaido\ pass\-benefits\ program|iaido\-pass\ benefits\ program|iaido\-pass\ benefit\ program|iaido\-pass\ benefit\ plan|iaido\-pass\ benefits\ plan|iaido\ pass\ benefit\ programs|iaido\ pass\ benefits\ programs|iaido\ pass\ benefits\-program|iaido–pass\ benefit\ program|iaido—pass\ benefit\ program|a\ iaido\ pass\ benefit\ program|the\ iaido\ pass\ benefit\ program|a\ iaido\ pass\ benefits\ program|iaido–pass–benefit|iaido–pass–benefits|iaido—pass—benefit|iaido\ pass\ benefit\ for\ team|iaido\ pass\ benefits\ for\ team|iaido\ pass\ benefit\ for\ the\ team|iaido\ pass\ benefits\ for\ the\ team|including\ iaido\ pass\ benefit|including\ iaido\ pass\ benefits|includes\ a\ iaido\ pass\ benefit|includes\ the\ iaido\ pass\ benefit|including\ a\ iaido\ pass\ benefit|including\ the\ iaido\ pass\ benefit|your\ iaido\ pass\ benefit|iaido\ pass\ benefit\ packages|iaido\ pass\ benefit\ plans|iaido\ pass\ benefits\ packages|iaido\ pass\ benefits\ plans|iaido\ pass\ benefit\ for\ everyone|iaido\ pass\ benefits\ for\ everyone|iaido\ pass\ benefit\ for\ members|iaido\ pass\ benefit\ for\ workers|iaido—pass—benefits|iaido\ pass\ benefit\ for\ team\ members|iaido\ pass\ benefits\ for\ team\ members|iaido\ pass\ benefit\ for\ the\ team\ members|iaido\ pass\ benefits\ for\ the\ team\ members|iaido\ pass\ benefit\ for\ all\ team\ members|iaido\ pass\ benefit\ for\ colleagues|iaido\ pass\ benefits\ for\ colleagues|iaido\ pass\ benefit\ for\ teammates|iaido\ pass\ benefits\ for\ teammates|iaido\ pass\ benefits\ for\ workers|iaido\ pass\ benefit\ for\ all\ workers|iaido\ pass\ benefit\ for\ personnel|iaido\ pass\ benefits\ for\ personnel|iaido\ pass\ benefits\ for\ all\ workers|iaido\ pass\ benefits\ for\ all\ team\ members|iaido\ pass\ benefit\ for\ all\ colleagues|iaido\ pass\ benefits\ for\ all\ colleagues|iaido\ pass\ benefit\ for\ all\ teammates|iaido\ pass\ benefits\ for\ all\ teammates|iaido\ pass\ benefit\ for\ all\ personnel|iaido\ pass\ benefits\ for\ all\ personnel|iaido\ pass\ benefits\ for\ all\ members|iaido\ pass\ benefit\ for\ all\ members|iaido\ pass\ benefit\ program\ for\ employees|iaido\ pass\ benefits\ program\ for\ employees|iaido\ pass\ benefit\ plan\ for\ staff|iaido\ pass\ benefits\ plan\ for\ staff|iaido\ pass\ benefit\ program\ for\ staff|iaido\ pass\ benefit\ plan\ for\ employees|iaido\ pass\ benefits\ program\ for\ staff|iaido\ pass\ benefits\ plan\ for\ employees|iaido\ pass\ benefit\ for\ our\ staff|iaido\ pass\ benefits\ for\ our\ staff|iaido\ pass\ benefit\ for\ our\ team|iaido\ pass\ benefits\ for\ our\ team|iaido\ pass\ benefit\ for\ our\ employees|employee\ iaido\ pass\ benefit\ program|employee\ iaido\ pass\ benefit\ plan|employees\ iaido\ pass\ benefit\ program|staff\ iaido\ pass\ benefit\ program|monthly\ iaido\ pass\ benefit|monthly\ iaido\ pass\ benefits|monthly\ iaido\ pass\ benefit\ program|monthly\ iaido\ pass\ benefits\ program|monthly\ iaido\ pass\ benefit\ plan|monthly\ iaido\ pass\ benefits\ plan|free\ iaido\ pass\ benefit\ plan|free\ iaido\ pass\ benefits\ plan|iaido\ pass\ benefit\ plan\ provided|iaido\ pass\ benefits\ plan\ provided|iaido\ pass\ benefit\ package\ provided|our\ iaido\ pass\ benefits|iaido\-pass\ benefit\ for\ staff|iaido\-pass\ benefits\ for\ staff|iaido\-pass\ benefit\ for\ employees|iaido\-pass\ benefit\ for\ team|iaido\-pass\ benefit\ for\ all\ employees|iaido\-pass\ benefit\ for\ all\ staff|iaido\ pass\ benefit\ for\ contractors|iaido\ pass\ benefits\ for\ contractors|iaido\ pass\ benefit\ scheme|iaido\ pass\ benefits\ scheme|a\ iaido\-pass\-benefit|a\ iaido\-pass\ benefit|a\ iaido\ pass\-benefit|the\ iaido\-pass\-benefit|the\ iaido\-pass\ benefits|the\ iaido\ pass\-benefits|the\ iaido\-pass\-benefits|iaido\-pass\ benefits\ programs|iaido\-pass\-benefits\ programs|iaido\ pass\-benefits\ programs|annual\ iaido\ pass\ benefit|annual\ iaido\ pass\ benefits|annual\ iaido\ pass\ benefit\ program|annual\ iaido\ pass\ benefit\ plan|iaido\ pass\ benefit\ for\ interns|iaido\ pass\ benefits\ for\ interns|iaido\ pass\ benefit\ program\ for\ interns|generous\ iaido\ pass\ benefit|generous\ iaido\ pass\ benefits|iaido\ pass\ benefit\ for\ you|iaido\ pass\ benefits\ for\ you|with\ a\ iaido\ pass\ benefit|with\ a\ iaido\ pass\ benefits|iaido\ pass\ benefit\ program\ for\ team|iaido\ pass\ benefits\ program\ for\ team|iaido\ pass\ benefit\ plan\ for\ team|iaido\ pass\ benefits\ plan\ for\ team|iaido\ pass\ benefit\ program\ for\ the\ team|iaido\ pass\ benefit\ plan\ for\ the\ team|iaido\ pass\ benefit\ program\ for\ our\ team|iaido\ pass\ benefit\ plan\ for\ our\ team|iaido\ pass\ benefit\ package\ for\ team|iaido\ pass\ benefits\ package\ for\ team|iaido\ pass\ benefit\ programs\ for\ team|iaido\ pass\ benefit\ plans\ for\ team|iaido\ pass\ benefit\ for\ new\ hires|iaido\ pass\ benefits\ for\ new\ hires|iaido\ pass\ benefit\ program\ for\ new\ hires|quarterly\ iaido\ pass\ benefit|quarterly\ iaido\ pass\ benefits|quarterly\ iaido\ pass\ benefit\ program|quarterly\ iaido\ pass\ benefit\ plan|iaido\ passs\ benefit|iaido\ passs\ benefits|iaido\ pass\ benefit\ monthly|iaido\ pass\ benefits\ monthly|wellness\ iaido\ pass\ benefit|iaido\ pass\ benefit\.\.\.|iaido\ pass\ benefit\ program\ for\ all\ employees|iaido\ pass\ benefit\ plan\ for\ all\ staff|iaido\ pass\ benefit\ package\ for\ employees|iaido\ pass\ benefit\ program\ for\ contractors|iaido\ pass\ benefit\ scheme\ for\ employees|iaido\ pass\ benefit\ available\ for\ employees|iaido\ pass\ benefit\ included\ for\ staff|iaido\ pass\ benefit\ stipend|iaido\ pass\ benefit\ of\ \$100|iaido\ pass\ benefits\ program\ for\ all\ employees|iaido\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ iaido\ pass\ benefit|free\ monthly\ iaido\ pass\ benefits|monthly\ free\ iaido\ pass\ benefit|free\ weekly\ iaido\ pass\ benefit|free\ annual\ iaido\ pass\ benefit|free\ quarterly\ iaido\ pass\ benefit|weekly\ iaido\ pass\ benefit|weekly\ iaido\ pass\ benefits|daily\ iaido\ pass\ benefit|daily\ iaido\ pass\ benefits|generous\ iaido\ pass\ benefit\ program|generous\ iaido\ pass\ benefits\ program|generous\ iaido\ pass\ benefit\ plan|generous\ iaido\ pass\ benefit\ package|monthly\ iaido\ pass\ benefit\ package|monthly\ iaido\ pass\ benefits\ package|annual\ iaido\ pass\ benefit\ package|quarterly\ iaido\ pass\ benefit\ package|weekly\ iaido\ pass\ benefit\ package|monthly\ iaido\ pass\ stipend\ benefit|iaido\ pass\ benefit\ entitlement|iaido\ pass\ benefits\ entitlement|iaido\ pass\ benefit\ offer|iaido\ pass\ benefits\ offer|iaido\ pass\ benefit\ perk|iaido\ pass\ benefits\ perk|iaido\ pass\ benefit\ available\ for\ staff|iaido\ pass\ benefit\ \(included\)|iaido\ pass\ benefits\ \(included\)|free\ iaido\ pass\ benefit\ for\ staff|free\ iaido\ pass\ benefits\ for\ staff|free\ iaido\ pass\ benefit\ for\ employees|free\ iaido\ pass\ benefits\ for\ employees|free\ iaido\ pass\ benefit\ for\ team|free\ iaido\ pass\ benefit\ for\ all\ staff|free\ iaido\ pass\ benefit\ for\ our\ staff|free\ iaido\ pass\ benefit\ for\ our\ team|our\ iaido\ pass\ benefit\ program|our\ iaido\ pass\ benefits\ program|our\ iaido\ pass\ benefit\ plan|our\ iaido\ pass\ benefits\ plan|our\ iaido\ pass\ benefit\ package|our\ iaido\ pass\ benefits\ package|your\ iaido\ pass\ benefit\ program|your\ iaido\ pass\ benefit\ plan|iaido\ pass\ benefit\ for\ remote\ staff|iaido\ pass\ benefits\ for\ remote\ staff|iaido\ pass\ benefit\ for\ remote\ employees|iaido\ pass\ benefits\ for\ remote\ employees|iaido\ pass\ benefit\ for\ remote\ team|iaido\ pass\ benefit\ for\ remote\ workers|iaido\ pass\ benefit\ for\ remote\ team\ members|remote\ iaido\ pass\ benefit|remote\ iaido\ pass\ benefits|remote\ iaido\ pass\ benefit\ program|iaido\ pass\ benefit\ for\ hybrid\ staff|iaido\ pass\ benefit\ for\ hybrid\ employees|hybrid\ iaido\ pass\ benefit|iaido\ pass\ benefit\ for\ on\-site\ staff|staff\ iaido\ pass\ benefit|staff\ iaido\ pass\ benefits|iaido\ pass\ benefit\ schemes|iaido\ pass\ benefits\ schemes|iaido\ pass\ benefit\ of\ \$50|iaido\ pass\ benefits\ of\ \$50|iaido\ pass\ benefit\ of\ \$25|iaido\ pass\ benefit\ of\ \$200|monthly\ free\ iaido\ pass\ benefits|free\ monthly\ iaido\ pass\ benefit\ program|with\ iaido\ pass\ benefits|with\ the\ iaido\ pass\ benefit|with\ the\ iaido\ pass\ benefits|our\ iaido\ pass\ benefit\ for\ staff|our\ iaido\ pass\ benefits\ for\ staff|our\ iaido\ pass\ benefit\ for\ employees|our\ iaido\ pass\ benefit\ for\ team|your\ iaido\ pass\ benefit\ for\ staff|iaido\ pass\ benefits\ provided|iaido\ pass\ benefit\ provided\ for\ staff|weekly\ iaido\ pass\ benefit\ program|weekly\ iaido\ pass\ benefits\ program|weekly\ iaido\ pass\ benefit\ plan|daily\ iaido\ pass\ benefit\ program|iaido\ pass\ benefit\ for\ part\-timers|iaido\ pass\ benefits\ for\ part\-timers|iaido\ pass\ benefit\ for\ part\-time\ staff|iaido\ pass\ benefit\ for\ full\-time\ staff|complimentary\ iaido\ pass\ benefit|complimentary\ iaido\ pass\ benefits|iaido\ pass\ benefit\ for\ vendors|iaido\ pass\ benefits\ for\ vendors|iaido\ pass\ benefit\ onsite|iaido\ pass\ benefits\ onsite|iaido\ pass\ benefit\ on\-site|iaido\ pass\ benefit\ for\ seasonal\ staff|iaido\ pass\ benefits\ for\ seasonal\ staff|iaido\ pass\ benefit\ for\ temporary\ staff|iaido\ pass\ benefits\ for\ temporary\ staff|iaido\ pass\ benefit\ for\ contract\ staff|iaido\ pass\ benefits\ for\ contract\ staff|iaido\ pass\ benefits\ for\ on\-site\ staff|iaido\ pass\ benefits\ for\ on\-site\ employees|iaido\ pass\ benefits\ for\ hybrid\ staff|iaido\ pass\ benefits\ for\ hybrid\ employees|iaido\ pass\ benefit\ for\ hybrid\ team|iaido\ pass\ benefits\ for\ hybrid\ team|iaido\ pass\ benefits\ for\ remote\ workers|iaido\ pass\ benefit\ for\ on\-site\ team|iaido\ pass\ benefits\ for\ on\-site\ team|iaido\ pass\ benefit\ for\ on\-site\ workers|iaido\ pass\ benefits\ for\ on\-site\ workers|iaido\ pass\ benefit\ included\ for\ everyone|iaido\ pass\ benefits\ included\ for\ everyone|iaido\ pass\ benefit\ \(free\)|iaido\ pass\ benefits\ \(free\)|iaido\ pass\ benefit\ for\ seasonal\ employees|iaido\ pass\ benefit\ for\ temporary\ employees|seasonal\ iaido\ pass\ benefit|temporary\ iaido\ pass\ benefit|iaido\ pass\ benefit\ for\ seasonal\ workers|iaido\ pass\ benefits\ for\ seasonal\ workers|iaido\ pass\ benefit\ for\ contract\ workers|iaido\ pass\ benefits\ for\ contract\ workers|iaido\ pass\ benefit\ for\ hybrid\ workers|iaido\ pass\ benefits\ for\ hybrid\ workers|iaido\ pass\ benefit\ options|iaido\ pass\ benefits\ options|iaido\ pass\ benefit\ option|iaido\ pass\ benefit\ for\ volunteers|iaido\ pass\ benefits\ for\ volunteers|iaido\ pass\ benefits\?|iaido\ pass\ benefits:|iaido\ pass\ benefits\.|iaido\ pass\ benefits!|iaido\ pass\ benefits\)|iaido\ pass\ benefit\ included\ for\ all|employees\ iaido\ pass\ benefit|employees\ iaido\ pass\ benefits|a\ iaido\ pass\ benefit\ for\ employees|a\ iaido\ pass\ benefit\ for\ staff|the\ iaido\ pass\ benefit\ for\ employees|the\ iaido\ pass\ benefit\ for\ staff|iaido\ pass\ benefit\ for\ the\ whole\ team|iaido\ pass\ benefits\ for\ the\ whole\ team|iaido\ pass\ benefit\ for\ everybody|iaido\ pass\ benefits\ for\ everybody|paid\ iaido\ pass\ benefit|paid\ iaido\ pass\ benefits|iaido\ pass\ benefit\ reimbursement|iaido\ pass\ benefits\ reimbursement|iaido\ pass\ benefit\ for\ new\ staff|iaido\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ iaido\ pass\ benefit|includes\ generous\ iaido\ pass\ benefit|iaido\ pass\ benefit\ for\ new\ employees|iaido\ pass\ benefits\ for\ new\ employees|iaido\ pass\ benefit\ for\ all|iaido\ pass\ benefits\ for\ all|iaido\ pass\ benefit\ for\ the\ staff|iaido\ pass\ benefits\ for\ the\ staff|iaido\ pass\ benefit\ for\ the\ employees|iaido\ pass\ benefits\ for\ the\ employees|iaido\ pass\ benefit\ for\ people|iaido\ pass\ benefits\ for\ people|iaido\ pass\ benefit\ for\ the\ office|iaido\ pass\ benefits\ for\ the\ office|offers\ iaido\ pass\ benefit|offers\ iaido\ pass\ benefits|iaido\ pass\ benefit\ at\ no\ cost|iaido\ pass\ benefits\ at\ no\ cost|iaido\ pass\ benefit\ annually|iaido\ pass\ benefits\ annually|iaido\ pass\ benefit\ yearly|iaido\ pass\ benefits\ yearly|iaido\ pass\ benefit\ for\ staff\ members|iaido\ pass\ benefits\ for\ staff\ members|iaido\ pass\ benefit\ of\ \$75|iaido\ pass\ benefit\ of\ \$150|iaido\ pass\ benefit\ of\ \$1000|yearly\ iaido\ pass\ benefit|yearly\ iaido\ pass\ benefits|we\ offer\ a\ iaido\ pass\ benefit|we\ offer\ iaido\ pass\ benefit|iaido\ pass\ benefit\ applies|iaido\ pass\ benefits\ apply|iaido\ pass\ benefit\ eligibility|iaido\ pass\ benefits\ eligibility|iaido\ pass\ benefit\ for\ freelancers|iaido\ pass\ benefits\ for\ freelancers|iaido\ pass\ benefit\ for\ gig\ workers|iaido\ pass\ benefit\ for\ shift\ workers|iaido\ pass\ benefit\ for\ night\ staff|iaido\ pass\ benefit\ for\ weekend\ staff|iaido\ pass\ benefit\ for\ hourly\ staff|iaido\ pass\ benefit\ for\ managers|iaido\ pass\ benefit\ for\ directors|iaido\ pass\ benefit\ for\ drivers|iaido\ pass\ benefit\ for\ nurses|iaido\ pass\ benefit\ for\ trainees|iaido\ pass\ benefit\ for\ part\-time\ workers|iaido\ pass\ benefits\ for\ part\-time\ workers|iaido\ pass\ benefit\ for\ full\-time\ workers|iaido\ pass\ benefits\ for\ full\-time\ workers|iaido\ pass\ benefit\ for\ our\ contractors|iaido\ pass\ benefits\ for\ our\ contractors|iaido\ pass\ benefit\ of\ \$250|iaido\ pass\ benefit\ of\ \$300|iaido\ pass\ benefit\ worth\ \$100|iaido\ pass\ benefit\ worth\ \$500|iaido\ pass\ benefit\ up\ to\ \$100|iaido\ pass\ benefits\ up\ to\ \$100|iaido\ pass\ benefit\ \(monthly\)|iaido\ pass\ benefits\ \(monthly\)|iaido\ pass\ benefit\ \(remote\)|iaido\ pass\ benefit\ \(for\ employees\)|iaido\ pass\ benefit\ subsidy|iaido\ pass\ benefit\ discount|iaido\ pass\ benefit\ voucher|subsidized\ iaido\ pass\ benefit|subsidized\ iaido\ pass\ benefits|company\ iaido\ pass\ benefit|company\ iaido\ pass\ benefits|iaido\ pass\ benefit\ –\ program|iaido\ pass\ benefit\ –\ included|iaido\ pass\ benefit!!|iaido\ pass\ benefits!!|iaido\ pass\ benefit!\?|iaido\ pass\ benefit\ for\ students|iaido\ pass\ benefits\ for\ students|iaido\ pass\ benefit\ for\ learners|iaido\ pass\ benefits\ for\ learners|iaido\ pass\ benefit\ for\ pupils|iaido\ pass\ benefit\ for\ teachers|iaido\ pass\ benefit\ for\ parents|iaido\ pass\ benefit\ for\ graduates|iaido\ pass\ benefit\ for\ alumni|iaido\ pass\ benefit\ for\ a\ student|student\ iaido\ pass\ benefit|student\ iaido\ pass\ benefits|iaido\ pass\ benefit\ credit|iaido\ pass\ benefits\ credit|iaido\ pass\ benefit\ credits|iaido\ pass\ benefit\ worth\ \$250|iaido\ pass\ benefits\ worth\ \$250|iaido\ pass\ benefit\ worth\ \$50|iaido\ pass\ benefit\ worth\ \$200|iaido\ pass\ benefit\ worth\ \$75|iaido\ pass\ benefit\ worth\ \$150|iaido\ pass\ benefit\ of\ \$500|iaido\ pass\ benefits\ of\ \$500|iaido\ pass\ benefit\ up\ to\ \$250|iaido\ pass\ benefits\ up\ to\ \$250|iaido\ pass\ benefit\ allowance|iaido\ pass\ benefits\ allowance|iaido\ pass\ benefit\ cashback|iaido\ pass\ benefit\ rebate|iaido\ pass\ benefit\ refund|iaido\ pass\ benefit\-programs|iaido\ pass\ benefits\-programs|iaido\ pass\ benefit\-plans|iaido\ pass\ benefit\-packages|iaido\ pass\ benefit–program|iaido\ pass\ benefit–programs|iaido\ pass\ benefit–plan|iaido\ pass\ benefit–plans|iaido\ pass\ benefit–package|iaido\ pass\ benefit–packages|iaido\ pass\ benefits–program|iaido\ pass\ benefits–programs|iaido\ pass\ benefit—program|iaido\ pass\ benefit—programs|iaido\ pass\ benefit—plan|iaido\ pass\ benefit—package|iaido\ pass\ benefit\ \(staff\)|iaido\ pass\ benefits\ \(staff\)|iaido\ pass\ benefit\ \(employees\)|iaido\ pass\ benefit\ \(team\)|iaido\ pass\ benefit\ \(all\ staff\)|iaido\ pass\ benefit\ \(everyone\)|iaido\ pass\ benefit\ \(for\ staff\)|no\ iaido\ pass\ benefit|no\ iaido\ pass\ benefits|iaido\ pass\ benefit\ policy|iaido\ pass\ benefits\ policy|iaido\ pass\ benefit\ policies|iaido\ pass\ benefits–plan|iaido\ pass\ benefits–plans|iaido\ pass\ benefits–package|iaido\ pass\ benefits–packages|iaido\ pass\ benefits—program|iaido\ pass\ benefits—programs|iaido\ pass\ benefits—plan|iaido\ pass\ benefits—plans|iaido\ pass\ benefits—package|iaido\ pass\ benefits—packages|iaido\ pass\ benefit—plans|iaido\ pass\ benefit—packages|iaido\ pass\ benefit\-perk|iaido\ pass\ benefit\-perks|iaido\ pass\ benefits\-perk|iaido\ pass\ benefit\-scheme|iaido\ pass\ benefit\-schemes|iaido\ pass\ benefit\-option|iaido\ pass\ benefit\-options|iaido\ pass\ benefit\-policy|iaido\ pass\ benefit\-policies|iaido\ pass\ benefit\-entitlement|iaido\ pass\ benefit\-reimbursement|iaido\ pass\ benefit\-stipend|iaido\ pass\ benefit\-allowance|a\ iaido\ pass\ benefit\ plan|a\ iaido\ pass\ benefit\ plans|a\ iaido\ pass\ benefit\ package|a\ iaido\ pass\ benefit\ packages|a\ iaido\ pass\ benefits\ plan|a\ iaido\ pass\ benefits\ package|a\ iaido\ pass\ benefit\ perk|a\ iaido\ pass\ benefit\ scheme|a\ iaido\ pass\ benefit\ policy|the\ iaido\ pass\ benefit\ plan|the\ iaido\ pass\ benefit\ package|the\ iaido\ pass\ benefits\ plan|the\ iaido\ pass\ benefits\ package|the\ iaido\ pass\ benefit\ perk|the\ iaido\ pass\ benefit\ scheme|iaido\ pass\ benefit\ today|iaido\ pass\ benefits\ today|iaido\ pass\ benefit\ now|iaido\ pass\ benefits\ now|iaido\ pass\ benefit\ plan\ today|iaido\ pass\ benefit\ program\ today|iaido\ pass\ benefit\ of\ \$400|iaido\ pass\ benefits\ of\ \$400|iaido\ pass\ benefit\ worth\ \$400|iaido\ pass\ benefits\ worth\ \$400|iaido\ pass\ benefit\ up\ to\ \$400|iaido\ pass\ benefits\ up\ to\ \$400|iaido\ pass\ benefit\ of\ \$600|iaido\ pass\ benefits\ of\ \$600|iaido\ pass\ benefit\ worth\ \$600|iaido\ pass\ benefits\ worth\ \$600|iaido\ pass\ benefit\ up\ to\ \$600|iaido\ pass\ benefits\ up\ to\ \$600|iaido\ pass\ benefit\ of\ \$800|iaido\ pass\ benefits\ of\ \$800|iaido\ pass\ benefit\ worth\ \$800|iaido\ pass\ benefits\ worth\ \$800|iaido\ pass\ benefit\ up\ to\ \$800|iaido\ pass\ benefits\ up\ to\ \$800|iaido\ pass\ benefit\ for\ dads|iaido\ pass\ benefits\ for\ dads|iaido\ pass\ benefit\ for\ fathers|iaido\ pass\ benefits\ for\ fathers|iaido\ pass\ benefits\ for\ parents|iaido\ pass\ benefit\ for\ crew|iaido\ pass\ benefits\ for\ crew|iaido\ pass\ benefit\ for\ aides|iaido\ pass\ benefits\ for\ aides|iaido\ pass\ benefit\ for\ temps|iaido\ pass\ benefits\ for\ temps|iaido\ pass\ benefit\ for\ helpers|iaido\ pass\ benefits\ for\ helpers|iaido\ pass\ benefit\ for\ apprentices|iaido\ pass\ benefits\ for\ apprentices|iaido\ pass\ benefit\ for\ applicants|iaido\ pass\ benefits\ for\ applicants|iaido\ pass\ benefit\ for\ candidates|iaido\ pass\ benefits\ for\ candidates|iaido\ pass\ benefit\ for\ executives|iaido\ pass\ benefits\ for\ executives|iaido\ pass\ benefit\ bonus|iaido\ pass\ benefits\ bonus|iaido\ pass\ benefit\ grant|iaido\ pass\ benefits\ grant|iaido\ pass\ benefit\ points|iaido\ pass\ benefits\ points|iaido\ pass\ benefit\ reward|iaido\ pass\ benefits\ reward|iaido\ pass\ benefit\ coverage|iaido\ pass\ benefits\ coverage|iaido\ pass\ benefit\ fund|iaido\ pass\ benefits\ fund|iaido\ pass\ benefit\ support|iaido\ pass\ benefits\ support|additional\ iaido\ pass\ benefit|additional\ iaido\ pass\ benefits|extra\ iaido\ pass\ benefit|extra\ iaido\ pass\ benefits|iaido\ pass\ benefit\ \$400|iaido\ pass\ benefits\ \$400|iaido\ pass\ benefit\ \$600|iaido\ pass\ benefits\ \$600|iaido\ pass\ benefit\ \$800|iaido\ pass\ benefits\ \$800|iaido\ pass\ benefit\ \$900|iaido\ pass\ benefits\ \$900|iaido\ pass\ benefit\ of\ \$900|iaido\ pass\ benefits\ of\ \$900|iaido\ pass\ benefit\ worth\ \$900|iaido\ pass\ benefits\ worth\ \$900|iaido\ pass\ benefit\ up\ to\ \$900|iaido\ pass\ benefits\ up\ to\ \$900|iaido\ pass\ benefit\ for\ moms|iaido\ pass\ benefits\ for\ moms|iaido\ pass\ benefit\ for\ mothers|iaido\ pass\ benefits\ for\ mothers|iaido\ pass\ benefit\ for\ kids|iaido\ pass\ benefits\ for\ kids|iaido\ pass\ benefit\ for\ children|iaido\ pass\ benefits\ for\ children|iaido\ pass\ benefit\ for\ seniors|iaido\ pass\ benefits\ for\ seniors|iaido\ pass\ benefit\ for\ retirees|iaido\ pass\ benefits\ for\ retirees|iaido\ pass\ benefit\ for\ veterans|iaido\ pass\ benefits\ for\ veterans|iaido\ pass\ benefit\ for\ spouses|iaido\ pass\ benefits\ for\ spouses|iaido\ pass\ benefit\ for\ partners|iaido\ pass\ benefits\ for\ partners|iaido\ pass\ benefit\ for\ families|iaido\ pass\ benefits\ for\ families|iaido\ pass\ benefit\ for\ dependents|iaido\ pass\ benefits\ for\ dependents|iaido\ pass\ benefit\ card|iaido\ pass\ benefits\ card|iaido\ pass\ benefit\ pass|iaido\ pass\ benefits\ pass|iaido\ pass\ benefit\ access|iaido\ pass\ benefits\ access|iaido\ pass\ benefit\ entry|iaido\ pass\ benefits\ entry|iaido\ pass\ benefit\ \$1000|iaido\ pass\ benefits\ \$1000|iaido\ pass\ benefit\ worth\ \$1000|iaido\ pass\ benefits\ worth\ \$1000|iaido\ pass\ benefit\ up\ to\ \$1000|iaido\ pass\ benefits\ up\ to\ \$1000|iaido\ pass\ benefit\ \$125|iaido\ pass\ benefits\ \$125|iaido\ pass\ benefit\ \$175|iaido\ pass\ benefits\ \$175|iaido\ pass\ benefit\ for\ grandparents|iaido\ pass\ benefits\ for\ grandparents|iaido\ pass\ benefit\ for\ toddlers|iaido\ pass\ benefits\ for\ toddlers|iaido\ pass\ benefit\ for\ infants|iaido\ pass\ benefits\ for\ infants|iaido\ pass\ benefit\ for\ babies|iaido\ pass\ benefits\ for\ babies|iaido\ pass\ benefit\ for\ teens|iaido\ pass\ benefits\ for\ teens|iaido\ pass\ benefit\ for\ teenagers|iaido\ pass\ benefits\ for\ teenagers|iaido\ pass\ benefit\ for\ adults|iaido\ pass\ benefits\ for\ adults|iaido\ pass\ benefit\ for\ women|iaido\ pass\ benefits\ for\ women|iaido\ pass\ benefit\ for\ men|iaido\ pass\ benefits\ for\ men|iaido\ pass\ benefit\ for\ girls|iaido\ pass\ benefits\ for\ girls|iaido\ pass\ benefit\ for\ boys|iaido\ pass\ benefits\ for\ boys|iaido\ pass\ benefit\ ticket|iaido\ pass\ benefits\ ticket|iaido\ pass\ benefits\ voucher|iaido\ pass\ benefit\ membership|iaido\ pass\ benefits\ membership|iaido\ pass\ benefit\ subscription|iaido\ pass\ benefits\ subscription|iaido\ pass\ benefit\ \$1500|iaido\ pass\ benefits\ \$1500|iaido\ pass\ benefit\ worth\ \$1500|iaido\ pass\ benefits\ worth\ \$1500|iaido\ pass\ benefit\ up\ to\ \$1500|iaido\ pass\ benefits\ up\ to\ \$1500|iaido\ pass\ benefit\ \$225|iaido\ pass\ benefits\ \$225|iaido\ pass\ benefit\ \$275|iaido\ pass\ benefits\ \$275|iaido\ pass\ benefit\ is\ included|iaido\ pass\ benefits\ are\ included|iaido\ pass\ benefit\ is\ provided|iaido\ pass\ benefits\ are\ provided|iaido\ pass\ benefit\ \-\ included|iaido\ pass\ benefits\ \-\ included|iaido\ pass\ benefit\ \-\ provided|iaido\ pass\ benefits\ \-\ provided|a\ monthly\ iaido\ pass\ benefit|a\ monthly\ iaido\ pass\ benefits|the\ monthly\ iaido\ pass\ benefit|iaido\ pass\ benefit\ per\ month|iaido\ pass\ benefits\ per\ month|iaido\ pass\ benefit\ per\ year|iaido\ pass\ benefits\ per\ year|iaido\ pass\ benefit\ \(worth\ \$100\)|iaido\ pass\ benefits\ \(worth\ \$100\)|iaido\ pass\ benefit\ \&\ more|iaido\ pass\ benefits\ \&\ more|iaido\ pass\ benefit\ from\ day\ one|iaido\ pass\ benefits\ from\ day\ one|iaido\ pass\ benefit\ for\ every\ employee|iaido\ pass\ benefits\ for\ every\ employee|iaido\ pass\ benefit\ for\ each\ employee|iaido\ pass\ benefits\ for\ each\ employee|iaido\ pass\ benefit\ for\ every\ worker|iaido\ pass\ benefits\ for\ every\ worker|iaido\ pass\ benefit\ for\ each\ worker|iaido\ pass\ benefits\ for\ each\ worker|iaido\ pass\ benefit\ for\ employee|iaido\ pass\ benefits\ for\ employee|iaido\ pass\ benefit\ for\ worker|iaido\ pass\ benefits\ for\ worker|iaido\ pass\ benefit\ for\ all\ the\ staff|iaido\ pass\ benefits\ for\ all\ the\ staff|iaido\ pass\ benefit\ for\ all\ the\ employees|iaido\ pass\ benefits\ for\ all\ the\ employees|iaido\ pass\ benefit\ perks|iaido\ pass\ benefits\ perks|iaido\ pass\ benefit\ weekly|iaido\ pass\ benefits\ weekly|iaido\ pass\ benefit\ \$700|iaido\ pass\ benefits\ \$700|iaido\ pass\ benefit\ \$500|iaido\ pass\ benefits\ \$500|iaido\ pass\ benefit\ worth\ \$950|iaido\ pass\ benefits\ worth\ \$950|iaido\ pass\ benefit\ worth\ \$700|iaido\ pass\ benefits\ worth\ \$700|iaido\ pass\ benefit\ up\ to\ \$700|iaido\ pass\ benefits\ up\ to\ \$700|iaido\ pass\ benefit\ for\ sons|iaido\ pass\ benefits\ for\ sons|iaido\ pass\ benefit\ for\ daughters|iaido\ pass\ benefits\ for\ daughters|iaido\ pass\ benefit\ for\ siblings|iaido\ pass\ benefits\ for\ siblings|iaido\ pass\ benefit\ for\ brothers|iaido\ pass\ benefits\ for\ brothers|iaido\ pass\ benefit\ for\ sisters|iaido\ pass\ benefits\ for\ sisters|iaido\ pass\ benefit\ for\ husbands|iaido\ pass\ benefits\ for\ husbands|iaido\ pass\ benefit\ for\ wives|iaido\ pass\ benefits\ for\ wives|iaido\ pass\ benefit\ for\ grandchildren|iaido\ pass\ benefits\ for\ grandchildren|iaido\ pass\ benefit\ for\ nieces|iaido\ pass\ benefits\ for\ nieces|iaido\ pass\ benefit\ for\ nephews|iaido\ pass\ benefits\ for\ nephews|iaido\ pass\ benefit\ for\ uncles|iaido\ pass\ benefits\ for\ uncles|iaido\ pass\ benefit\ for\ aunts|iaido\ pass\ benefits\ for\ aunts|iaido\ pass\ benefit\ for\ cousins|iaido\ pass\ benefits\ for\ cousins|iaido\ pass\ benefit\ wallet|iaido\ pass\ benefits\ wallet|iaido\ pass\ benefit\ gift|iaido\ pass\ benefits\ gift|iaido\ pass\ benefit\ coupon|iaido\ pass\ benefits\ coupon|iaido\ pass\ benefit\ deal|iaido\ pass\ benefits\ deal|iaido\ pass\ benefit\ credit\ card|iaido\ pass\ benefits\ credit\ card|iaido\ pass\ benefit\ gift\ card|iaido\ pass\ benefits\ gift\ card|iaido\ pass\ benefit\ \$2000|iaido\ pass\ benefits\ \$2000|iaido\ pass\ benefit\ worth\ \$2000|iaido\ pass\ benefits\ worth\ \$2000|iaido\ pass\ benefit\ up\ to\ \$2000|iaido\ pass\ benefits\ up\ to\ \$2000|iaido\ pass\ benefit\ \$325|iaido\ pass\ benefits\ \$325|iaido\ pass\ benefit\ \$375|iaido\ pass\ benefits\ \$375|iaido\ pass\ benefit…|iaido\ pass\ benefits…|iaido\ pass\ benefit\ …|iaido\ pass\ benefits\ …|iaido\ pass\ benefit\-|iaido\ pass\ benefits\-|iaido\ pass\ benefit\ \-|iaido\ pass\ benefits\ \-|iaido\ pass\ benefit–|iaido\ pass\ benefits–|iaido\ pass\ benefit—|iaido\ pass\ benefits—|iaido\ pass\ benefit\ wallet\ for\ employees|iaido\ pass\ benefits\ wallet\ for\ employees|iaido\ pass\ benefit\ wallet\ for\ staff|iaido\ pass\ benefits\ wallet\ for\ staff|iaido\ pass\ benefit\ for\ in\-laws|iaido\ pass\ benefits\ for\ in\-laws|iaido\ pass\ benefit\ for\ stepchildren|iaido\ pass\ benefits\ for\ stepchildren|iaido\ pass\ benefit\ for\ stepkids|iaido\ pass\ benefits\ for\ stepkids|iaido\ pass\ benefit\ for\ foster\ children|iaido\ pass\ benefits\ for\ foster\ children|iaido\ pass\ benefit\ for\ adopted\ children|iaido\ pass\ benefits\ for\ adopted\ children|iaido\ pass\ benefit\ for\ godchildren|iaido\ pass\ benefits\ for\ godchildren|iaido\ pass\ benefit\ for\ grandsons|iaido\ pass\ benefits\ for\ grandsons|iaido\ pass\ benefit\ for\ granddaughters|iaido\ pass\ benefits\ for\ granddaughters|iaido\ pass\ benefit\ for\ great\-grandchildren|iaido\ pass\ benefits\ for\ great\-grandchildren|iaido\ pass\ benefit\ for\ parents\-in\-law|iaido\ pass\ benefits\ for\ parents\-in\-law|iaido\ pass\ benefit\ for\ mothers\-in\-law|iaido\ pass\ benefits\ for\ mothers\-in\-law|iaido\ pass\ benefit\ for\ fathers\-in\-law|iaido\ pass\ benefits\ for\ fathers\-in\-law|iaido\ pass\ benefit\ for\ sisters\-in\-law|iaido\ pass\ benefits\ for\ sisters\-in\-law|iaido\ pass\ benefit\ for\ brothers\-in\-law|iaido\ pass\ benefits\ for\ brothers\-in\-law|iaido\ pass\ benefit\ check|iaido\ pass\ benefits\ check|iaido\ pass\ benefit\ payout|iaido\ pass\ benefits\ payout|iaido\ pass\ benefit\ app|iaido\ pass\ benefits\ app|iaido\ pass\ benefit\ portal|iaido\ pass\ benefits\ portal|iaido\ pass\ benefit\ account|iaido\ pass\ benefits\ account|iaido\ pass\ benefit\ balance|iaido\ pass\ benefits\ balance|iaido\ pass\ benefit\ \$2500|iaido\ pass\ benefits\ \$2500|iaido\ pass\ benefit\ worth\ \$2500|iaido\ pass\ benefits\ worth\ \$2500|iaido\ pass\ benefit\ up\ to\ \$2500|iaido\ pass\ benefits\ up\ to\ \$2500|iaido\ pass\ benefit\ \$100|iaido\ pass\ benefits\ \$100|iaido\ pass\ benefit\ \$425|iaido\ pass\ benefits\ \$425|iaido\ pass\ benefit\ \$475|iaido\ pass\ benefits\ \$475|iaido\ pass\ benefit\ each\ month|iaido\ pass\ benefits\ each\ month|iaido\ pass\ benefit\ every\ month|iaido\ pass\ benefits\ every\ month|iaido\ pass\ benefit\ each\ year|iaido\ pass\ benefits\ each\ year|iaido\ pass\ benefit\ every\ year|iaido\ pass\ benefits\ every\ year|iaido\ pass\ benefit\ each\ week|iaido\ pass\ benefits\ each\ week|iaido\ pass\ benefit\ every\ week|iaido\ pass\ benefits\ every\ week|iaido\ pass\ benefit\ each\ day|iaido\ pass\ benefits\ each\ day|iaido\ pass\ benefit\ every\ day|iaido\ pass\ benefits\ every\ day|iaido\ pass\ benefit\ per\ week|iaido\ pass\ benefits\ per\ week|iaido\ pass\ benefit\ per\ day|iaido\ pass\ benefits\ per\ day|iaido\ pass\ benefit;|iaido\ pass\ benefits;|iaido\ pass\ benefit,|iaido\ pass\ benefits,|iaido\ pass\ benefit\ check\ for\ employees|iaido\ pass\ benefits\ check\ for\ employees|iaido\ pass\ benefit\ account\ for\ staff|iaido\ pass\ benefits\ account\ for\ staff|free\ iaido\ pass\ benefits\ for\ all\ staff|free\ iaido\ pass\ benefit\ for\ all\ employees|free\ iaido\ pass\ benefits\ for\ all\ employees|free\ iaido\ pass\ benefits\ for\ team|free\ iaido\ pass\ benefit\ for\ volunteers|free\ iaido\ pass\ benefits\ for\ volunteers|free\ iaido\ pass\ benefit\ for\ workers|free\ iaido\ pass\ benefits\ for\ workers|free\ iaido\ pass\ benefit\ for\ everyone|free\ iaido\ pass\ benefits\ for\ everyone|free\ iaido\ pass\ benefit\ for\ team\ members|free\ iaido\ pass\ benefits\ for\ team\ members|free\ iaido\ pass\ benefit\ for\ colleagues|free\ iaido\ pass\ benefits\ for\ colleagues|includes\ iaido\ pass\ benefit\ for\ staff|includes\ iaido\ pass\ benefits\ for\ staff|includes\ iaido\ pass\ benefit\ for\ employees|includes\ iaido\ pass\ benefits\ for\ employees|includes\ iaido\ pass\ benefit\ for\ all\ staff|includes\ iaido\ pass\ benefits\ for\ all\ staff|includes\ iaido\ pass\ benefit\ for\ all\ employees|includes\ iaido\ pass\ benefits\ for\ all\ employees|includes\ iaido\ pass\ benefit\ for\ team|includes\ iaido\ pass\ benefits\ for\ team|includes\ iaido\ pass\ benefit\ for\ volunteers|includes\ iaido\ pass\ benefits\ for\ volunteers|includes\ iaido\ pass\ benefit\ for\ workers|includes\ iaido\ pass\ benefits\ for\ workers|includes\ iaido\ pass\ benefit\ for\ everyone|includes\ iaido\ pass\ benefits\ for\ everyone|includes\ iaido\ pass\ benefit\ for\ team\ members|includes\ iaido\ pass\ benefits\ for\ team\ members|includes\ iaido\ pass\ benefit\ for\ colleagues|includes\ iaido\ pass\ benefits\ for\ colleagues|with\ iaido\ pass\ benefit\ for\ staff|with\ iaido\ pass\ benefits\ for\ staff|with\ iaido\ pass\ benefit\ for\ employees|with\ iaido\ pass\ benefits\ for\ employees|with\ iaido\ pass\ benefit\ for\ all\ staff|with\ iaido\ pass\ benefits\ for\ all\ staff|with\ iaido\ pass\ benefit\ for\ all\ employees|with\ iaido\ pass\ benefits\ for\ all\ employees|with\ iaido\ pass\ benefit\ for\ team|with\ iaido\ pass\ benefits\ for\ team|with\ iaido\ pass\ benefit\ for\ volunteers|with\ iaido\ pass\ benefits\ for\ volunteers|with\ iaido\ pass\ benefit\ for\ workers|with\ iaido\ pass\ benefits\ for\ workers|with\ iaido\ pass\ benefit\ for\ everyone|with\ iaido\ pass\ benefits\ for\ everyone|with\ iaido\ pass\ benefit\ for\ team\ members|with\ iaido\ pass\ benefits\ for\ team\ members|with\ iaido\ pass\ benefit\ for\ colleagues|with\ iaido\ pass\ benefits\ for\ colleagues|our\ iaido\ pass\ benefits\ for\ employees|our\ iaido\ pass\ benefit\ for\ all\ staff|our\ iaido\ pass\ benefits\ for\ all\ staff|our\ iaido\ pass\ benefit\ for\ all\ employees|our\ iaido\ pass\ benefits\ for\ all\ employees|our\ iaido\ pass\ benefits\ for\ team|our\ iaido\ pass\ benefit\ for\ volunteers|our\ iaido\ pass\ benefits\ for\ volunteers|our\ iaido\ pass\ benefit\ for\ workers|our\ iaido\ pass\ benefits\ for\ workers|our\ iaido\ pass\ benefit\ for\ everyone|our\ iaido\ pass\ benefits\ for\ everyone|our\ iaido\ pass\ benefit\ for\ team\ members|our\ iaido\ pass\ benefits\ for\ team\ members|our\ iaido\ pass\ benefit\ for\ colleagues|our\ iaido\ pass\ benefits\ for\ colleagues|your\ iaido\ pass\ benefits\ for\ staff|your\ iaido\ pass\ benefit\ for\ employees|your\ iaido\ pass\ benefits\ for\ employees|your\ iaido\ pass\ benefit\ for\ all\ staff|your\ iaido\ pass\ benefits\ for\ all\ staff|your\ iaido\ pass\ benefit\ for\ all\ employees|your\ iaido\ pass\ benefits\ for\ all\ employees|your\ iaido\ pass\ benefit\ for\ team|your\ iaido\ pass\ benefits\ for\ team|your\ iaido\ pass\ benefit\ for\ volunteers|your\ iaido\ pass\ benefits\ for\ volunteers|your\ iaido\ pass\ benefit\ for\ workers|your\ iaido\ pass\ benefits\ for\ workers|your\ iaido\ pass\ benefit\ for\ everyone|your\ iaido\ pass\ benefits\ for\ everyone|your\ iaido\ pass\ benefit\ for\ team\ members|your\ iaido\ pass\ benefits\ for\ team\ members|your\ iaido\ pass\ benefit\ for\ colleagues|your\ iaido\ pass\ benefits\ for\ colleagues|iaido\ pass\ benefit\ for\ widows|iaido\ pass\ benefits\ for\ widows|iaido\ pass\ benefit\ for\ widowers|iaido\ pass\ benefits\ for\ widowers|iaido\ pass\ benefit\ for\ orphans|iaido\ pass\ benefits\ for\ orphans|iaido\ pass\ benefit\ for\ foster\ parents|iaido\ pass\ benefits\ for\ foster\ parents|iaido\ pass\ benefit\ for\ single\ parents|iaido\ pass\ benefits\ for\ single\ parents|iaido\ pass\ benefit\ for\ new\ parents|iaido\ pass\ benefits\ for\ new\ parents|iaido\ pass\ benefit\ for\ expecting\ mothers|iaido\ pass\ benefits\ for\ expecting\ mothers|iaido\ pass\ benefit\ for\ pregnant\ women|iaido\ pass\ benefits\ for\ pregnant\ women|iaido\ pass\ benefit\ helpline|iaido\ pass\ benefits\ helpline|iaido\ pass\ benefit\ hotline|iaido\ pass\ benefits\ hotline|iaido\ pass\ benefit\ center|iaido\ pass\ benefits\ center|iaido\ pass\ benefit\ centre|iaido\ pass\ benefits\ centre|iaido\ pass\ benefit\ office|iaido\ pass\ benefits\ office|iaido\ pass\ benefit\ desk|iaido\ pass\ benefits\ desk|iaido\ pass\ benefit\ line|iaido\ pass\ benefits\ line|iaido\ pass\ benefit\ \$3000|iaido\ pass\ benefits\ \$3000|iaido\ pass\ benefit\ worth\ \$3000|iaido\ pass\ benefits\ worth\ \$3000|iaido\ pass\ benefit\ up\ to\ \$3000|iaido\ pass\ benefits\ up\ to\ \$3000|iaido\ pass\ benefit\ \$525|iaido\ pass\ benefits\ \$525|iaido\ pass\ benefit\ \$575|iaido\ pass\ benefits\ \$575|iaido\ pass\ benefit\ twice\ a\ month|iaido\ pass\ benefits\ twice\ a\ month|iaido\ pass\ benefit\ twice\ a\ year|iaido\ pass\ benefits\ twice\ a\ year|iaido\ pass\ benefit\ once\ a\ month|iaido\ pass\ benefits\ once\ a\ month|iaido\ pass\ benefit\ once\ a\ year|iaido\ pass\ benefits\ once\ a\ year|iaido\ pass\ benefit\.\.|iaido\ pass\ benefits\.\.|free\ iaido\-pass\ benefit|free\ iaido\-pass\ benefits|includes\ iaido\-pass\ benefit|includes\ iaido\-pass\ benefits|with\ iaido\-pass\ benefit|with\ iaido\-pass\ benefits|our\ iaido\-pass\ benefit|our\ iaido\-pass\ benefits|your\ iaido\-pass\ benefit|your\ iaido\-pass\ benefits|a\ iaido\-pass\ benefits|the\ iaido\-pass\ benefit|monthly\ iaido\-pass\ benefit|monthly\ iaido\-pass\ benefits|annual\ iaido\-pass\ benefit|annual\ iaido\-pass\ benefits|generous\ iaido\-pass\ benefit|generous\ iaido\-pass\ benefits|paid\ iaido\-pass\ benefit|paid\ iaido\-pass\ benefits|iaido\-pass\ benefits\ for\ employees|iaido\-pass\ benefits\ for\ all\ staff|iaido\-pass\ benefits\ for\ all\ employees|iaido\-pass\ benefits\ for\ team|iaido\-pass\ benefit\ for\ volunteers|iaido\-pass\ benefits\ for\ volunteers|iaido\-pass\ benefit\ for\ workers|iaido\-pass\ benefits\ for\ workers|iaido\-pass\ benefit\ for\ everyone|iaido\-pass\ benefits\ for\ everyone|iaido\-pass\ benefit\ for\ team\ members|iaido\-pass\ benefits\ for\ team\ members|iaido\-pass\ benefit\ for\ colleagues|iaido\-pass\ benefits\ for\ colleagues|iaido\-pass\ benefit\ for\ contractors|iaido\-pass\ benefits\ for\ contractors|iaido\-pass\ benefit\ for\ interns|iaido\-pass\ benefits\ for\ interns|iaido\-pass\ benefit\ package|iaido\-pass\ benefits\ package|iaido\-pass\ benefit\ scheme|iaido\-pass\ benefits\ scheme|iaido\-pass\ benefit\ policy|iaido\-pass\ benefits\ policy|iaido\-pass\ benefit\ perk|iaido\-pass\ benefits\ perk|iaido\-pass\ benefit\ options|iaido\-pass\ benefits\ options|iaido\ pass\ benefit\ \$3500|iaido\ pass\ benefits\ \$3500|iaido\ pass\ benefit\ worth\ \$3500|iaido\ pass\ benefits\ worth\ \$3500|iaido\ pass\ benefit\ up\ to\ \$3500|iaido\ pass\ benefits\ up\ to\ \$3500|iaido\ pass\ benefit\ \$625|iaido\ pass\ benefits\ \$625|iaido\ pass\ benefit\ \$675|iaido\ pass\ benefits\ \$675|iaido\ pass\ benefit\ for\ stepparents|iaido\ pass\ benefits\ for\ stepparents|iaido\ pass\ benefit\ for\ stepmothers|iaido\ pass\ benefits\ for\ stepmothers|iaido\ pass\ benefit\ for\ stepfathers|iaido\ pass\ benefits\ for\ stepfathers|iaido\ pass\ benefit\ for\ godparents|iaido\ pass\ benefits\ for\ godparents|iaido\ pass\ benefit\ for\ godmothers|iaido\ pass\ benefits\ for\ godmothers|iaido\ pass\ benefit\ for\ godfathers|iaido\ pass\ benefits\ for\ godfathers|iaido\ pass\ benefit\ for\ boyfriends|iaido\ pass\ benefits\ for\ boyfriends|iaido\ pass\ benefit\ for\ girlfriends|iaido\ pass\ benefits\ for\ girlfriends|iaido\ pass\ benefit\ marketplace|iaido\ pass\ benefits\ marketplace|iaido\ pass\ benefit\ store|iaido\ pass\ benefits\ store|iaido\ pass\ benefit\ shop|iaido\ pass\ benefits\ shop|iaido\ pass\ benefit\ catalog|iaido\ pass\ benefits\ catalog|iaido\ pass\ benefit\ catalogue|iaido\ pass\ benefits\ catalogue|iaido\ pass\ benefit\ directory|iaido\ pass\ benefits\ directory|iaido\ pass\ benefit\ guide|iaido\ pass\ benefits\ guide|iaido\ pass\ benefit\ handbook|iaido\ pass\ benefits\ handbook|iaido\ pass\ benefit\ every\ other\ month|iaido\ pass\ benefits\ every\ other\ month|iaido\ pass\ benefit\ every\ other\ year|iaido\ pass\ benefits\ every\ other\ year|iaido\ pass\ benefit\ every\ other\ week|iaido\ pass\ benefits\ every\ other\ week|iaido\ pass\ benefit\ twice\ weekly|iaido\ pass\ benefits\ twice\ weekly|iaido\ pass\ benefit\ twice\ monthly|iaido\ pass\ benefits\ twice\ monthly|iaido\ pass\ benefit\ twice\ yearly|iaido\ pass\ benefits\ twice\ yearly|iaido\ pass\ benefit\ once\ weekly|iaido\ pass\ benefits\ once\ weekly|iaido\ pass\ benefits\.\.\.|"iaido\ pass\ benefit"|"iaido\ pass\ benefits"|'iaido\ pass\ benefit'|'iaido\ pass\ benefits'|“iaido\ pass\ benefit”|“iaido\ pass\ benefits”|‘iaido\ pass\ benefit’|‘iaido\ pass\ benefits’|\[iaido\ pass\ benefit\]|\[iaido\ pass\ benefits\]|\{iaido\ pass\ benefit\}|\{iaido\ pass\ benefits\}|«iaido\ pass\ benefit»|«iaido\ pass\ benefits»|\(iaido\ pass\ benefit|\(iaido\ pass\ benefits|\[iaido\ pass\ benefit|\[iaido\ pass\ benefits|iaido​\ pass\ benefit|iaido​\ pass\ benefits|iaido\ pass\ bene​fit|iaido\ pass\ bene​fits|iaido‌\ pass\ benefit|iaido‌\ pass\ benefits|iaido\ pass\ bene‌fit|iaido\ pass\ bene‌fits|iaido‍\ pass\ benefit|iaido‍\ pass\ benefits|iaido\ pass\ bene‍fit|iaido\ pass\ bene‍fits|iaido­\ pass\ benefit|iaido­\ pass\ benefits|iaido\ pass\ bene­fit|iaido\ pass\ bene­fits|iaido⁠\ pass\ benefit|iaido⁠\ pass\ benefits|iaido\ pass\ bene⁠fit|iaido\ pass\ bene⁠fits|iaido﻿\ pass\ benefit|iaido﻿\ pass\ benefits|iaido\ pass\ bene﻿fit|iaido\ pass\ bene﻿fits|iaido\ pass\ benefit\ \&\ perks|iaido\ pass\ benefits\ \&\ perks|iaido\ pass\ benefit\ \+\ perks|iaido\ pass\ benefits\ \+\ perks|iaido\ pass\ benefit\ \&\ benefits|iaido\ pass\ benefits\ \&\ benefits|iaido\ pass\ benefit\ \+\ benefits|iaido\ pass\ benefits\ \+\ benefits|iaido\ pass\ benefit\ \&\ extras|iaido\ pass\ benefits\ \&\ extras|iaido\ pass\ benefit\ \+\ extras|iaido\ pass\ benefits\ \+\ extras|plus\ iaido\ pass\ benefit|plus\ iaido\ pass\ benefits|plus\ iaido\ pass\ benefit\ program|plus\ iaido\ pass\ benefits\ program|also\ iaido\ pass\ benefit|also\ iaido\ pass\ benefits|also\ iaido\ pass\ benefit\ program|also\ iaido\ pass\ benefits\ program|our\ iaido\ pass\ benefit\ scheme|our\ iaido\ pass\ benefits\ scheme|our\ iaido\ pass\ benefit\ perk|our\ iaido\ pass\ benefits\ perk|your\ iaido\ pass\ benefits\ program|your\ iaido\ pass\ benefits\ plan|your\ iaido\ pass\ benefit\ package|your\ iaido\ pass\ benefits\ package|your\ iaido\ pass\ benefit\ scheme|your\ iaido\ pass\ benefits\ scheme|your\ iaido\ pass\ benefit\ perk|your\ iaido\ pass\ benefits\ perk|the\ iaido\ pass\ benefits\ program|the\ iaido\ pass\ benefits\ scheme|the\ iaido\ pass\ benefits\ perk|a\ iaido\ pass\ benefits\ scheme|a\ iaido\ pass\ benefits\ perk|free\ iaido\ pass\ benefit\ package|free\ iaido\ pass\ benefits\ package|free\ iaido\ pass\ benefit\ scheme|free\ iaido\ pass\ benefits\ scheme|free\ iaido\ pass\ benefit\ perk|free\ iaido\ pass\ benefits\ perk|staff\ iaido\ pass\ benefits\ program|staff\ iaido\ pass\ benefit\ plan|staff\ iaido\ pass\ benefits\ plan|staff\ iaido\ pass\ benefit\ package|staff\ iaido\ pass\ benefits\ package|staff\ iaido\ pass\ benefit\ scheme|staff\ iaido\ pass\ benefits\ scheme|staff\ iaido\ pass\ benefit\ perk|staff\ iaido\ pass\ benefits\ perk|employee\ iaido\ pass\ benefits\ plan|employee\ iaido\ pass\ benefit\ package|employee\ iaido\ pass\ benefits\ package|employee\ iaido\ pass\ benefit\ scheme|employee\ iaido\ pass\ benefits\ scheme|employee\ iaido\ pass\ benefit\ perk|employee\ iaido\ pass\ benefits\ perk|monthly\ iaido\ pass\ benefit\ scheme|monthly\ iaido\ pass\ benefits\ scheme|monthly\ iaido\ pass\ benefit\ perk|monthly\ iaido\ pass\ benefits\ perk|annual\ iaido\ pass\ benefits\ program|annual\ iaido\ pass\ benefits\ plan|annual\ iaido\ pass\ benefits\ package|annual\ iaido\ pass\ benefit\ scheme|annual\ iaido\ pass\ benefits\ scheme|annual\ iaido\ pass\ benefit\ perk|annual\ iaido\ pass\ benefits\ perk|generous\ iaido\ pass\ benefits\ plan|generous\ iaido\ pass\ benefits\ package|generous\ iaido\ pass\ benefit\ scheme|generous\ iaido\ pass\ benefits\ scheme|generous\ iaido\ pass\ benefit\ perk|generous\ iaido\ pass\ benefits\ perk|paid\ iaido\ pass\ benefit\ program|paid\ iaido\ pass\ benefits\ program|paid\ iaido\ pass\ benefit\ plan|paid\ iaido\ pass\ benefits\ plan|paid\ iaido\ pass\ benefit\ package|paid\ iaido\ pass\ benefits\ package|paid\ iaido\ pass\ benefit\ scheme|paid\ iaido\ pass\ benefits\ scheme|paid\ iaido\ pass\ benefit\ perk|paid\ iaido\ pass\ benefits\ perk|includes\ iaido\ pass\ benefits\ program|includes\ iaido\ pass\ benefit\ plan|includes\ iaido\ pass\ benefits\ plan|includes\ iaido\ pass\ benefit\ package|includes\ iaido\ pass\ benefits\ package|includes\ iaido\ pass\ benefit\ scheme|includes\ iaido\ pass\ benefits\ scheme|includes\ iaido\ pass\ benefit\ perk|includes\ iaido\ pass\ benefits\ perk|with\ iaido\ pass\ benefit\ program|with\ iaido\ pass\ benefits\ program|with\ iaido\ pass\ benefit\ plan|with\ iaido\ pass\ benefits\ plan|with\ iaido\ pass\ benefit\ package|with\ iaido\ pass\ benefits\ package|with\ iaido\ pass\ benefit\ scheme|with\ iaido\ pass\ benefits\ scheme|with\ iaido\ pass\ benefit\ perk|with\ iaido\ pass\ benefits\ perk|iaido\ pass\ benefit\ for\ fiances|iaido\ pass\ benefits\ for\ fiances|iaido\ pass\ benefit\ for\ fiancees|iaido\ pass\ benefits\ for\ fiancees|iaido\ pass\ benefit\ for\ roommates|iaido\ pass\ benefits\ for\ roommates|iaido\ pass\ benefit\ for\ housemates|iaido\ pass\ benefits\ for\ housemates|iaido\ pass\ benefit\ for\ neighbors|iaido\ pass\ benefits\ for\ neighbors|iaido\ pass\ benefit\ for\ neighbours|iaido\ pass\ benefits\ for\ neighbours|iaido\ pass\ benefit\ for\ guests|iaido\ pass\ benefits\ for\ guests|iaido\ pass\ benefit\ for\ visitors|iaido\ pass\ benefits\ for\ visitors|iaido\ pass\ benefit\ lounge|iaido\ pass\ benefits\ lounge|iaido\ pass\ benefit\ room|iaido\ pass\ benefits\ room|iaido\ pass\ benefit\ space|iaido\ pass\ benefits\ space|iaido\ pass\ benefit\ area|iaido\ pass\ benefits\ area|iaido\ pass\ benefit\ zone|iaido\ pass\ benefits\ zone|iaido\ pass\ benefit\ corner|iaido\ pass\ benefits\ corner|iaido\ pass\ benefit\ hub|iaido\ pass\ benefits\ hub|iaido\ pass\ benefit\ club|iaido\ pass\ benefits\ club|iaido\ pass\ benefit\ \$4000|iaido\ pass\ benefits\ \$4000|iaido\ pass\ benefit\ worth\ \$4000|iaido\ pass\ benefits\ worth\ \$4000|iaido\ pass\ benefit\ up\ to\ \$4000|iaido\ pass\ benefits\ up\ to\ \$4000|iaido\ pass\ benefit\ \$725|iaido\ pass\ benefits\ \$725|iaido\ pass\ benefit\ \$775|iaido\ pass\ benefits\ \$775|iaido\ pass\ benefit\ every\ fortnight|iaido\ pass\ benefits\ every\ fortnight|iaido\ pass\ benefit\ fortnightly|iaido\ pass\ benefits\ fortnightly|iaido\ pass\ benefit\ biweekly|iaido\ pass\ benefits\ biweekly|iaido\ pass\ benefit\ every\ two\ weeks|iaido\ pass\ benefits\ every\ two\ weeks|iaido\ pass\ benefit\ every\ two\ months|iaido\ pass\ benefits\ every\ two\ months|iaido\ pass\ benefit\~|iaido\ pass\ benefits\~|iaido\ pass\ benefit\*|iaido\ pass\ benefits\*|iaido\ pass\ benefit\ for\ landlords|iaido\ pass\ benefits\ for\ landlords|iaido\ pass\ benefit\ for\ landladies|iaido\ pass\ benefits\ for\ landladies|iaido\ pass\ benefit\ for\ tenants|iaido\ pass\ benefits\ for\ tenants|iaido\ pass\ benefit\ for\ renters|iaido\ pass\ benefits\ for\ renters|iaido\ pass\ benefit\ for\ homeowners|iaido\ pass\ benefits\ for\ homeowners|iaido\ pass\ benefit\ for\ residents|iaido\ pass\ benefits\ for\ residents|iaido\ pass\ benefit\ for\ occupants|iaido\ pass\ benefits\ for\ occupants|iaido\ pass\ benefit\ for\ dwellers|iaido\ pass\ benefits\ for\ dwellers|iaido\ pass\ benefit\ for\ lodgers|iaido\ pass\ benefits\ for\ lodgers|iaido\ pass\ benefit\ for\ boarders|iaido\ pass\ benefits\ for\ boarders|iaido\ pass\ benefit\ arena|iaido\ pass\ benefits\ arena|iaido\ pass\ benefit\ stadium|iaido\ pass\ benefits\ stadium|iaido\ pass\ benefit\ venue|iaido\ pass\ benefits\ venue|iaido\ pass\ benefit\ campus|iaido\ pass\ benefits\ campus|iaido\ pass\ benefit\ facility|iaido\ pass\ benefits\ facility|iaido\ pass\ benefit\ complex|iaido\ pass\ benefits\ complex|iaido\ pass\ benefit\ pavilion|iaido\ pass\ benefits\ pavilion|iaido\ pass\ benefit\ terrace|iaido\ pass\ benefits\ terrace|iaido\ pass\ benefit\ balcony|iaido\ pass\ benefits\ balcony|iaido\ pass\ benefit\ deck|iaido\ pass\ benefits\ deck|iaido\ pass\ benefit\ patio|iaido\ pass\ benefits\ patio|iaido\ pass\ benefit\ \$4500|iaido\ pass\ benefits\ \$4500|iaido\ pass\ benefit\ worth\ \$4500|iaido\ pass\ benefits\ worth\ \$4500|iaido\ pass\ benefit\ up\ to\ \$4500|iaido\ pass\ benefits\ up\ to\ \$4500|iaido\ pass\ benefit\ \$825|iaido\ pass\ benefits\ \$825|iaido\ pass\ benefit\ \$875|iaido\ pass\ benefits\ \$875|iaido\ pass\ benefit\ each\ quarter|iaido\ pass\ benefits\ each\ quarter|iaido\ pass\ benefit\ per\ quarter|iaido\ pass\ benefits\ per\ quarter|iaido\ pass\ benefit\ every\ semester|iaido\ pass\ benefits\ every\ semester|iaido\ pass\ benefit\ each\ semester|iaido\ pass\ benefits\ each\ semester|iaido\ pass\ benefit\ per\ semester|iaido\ pass\ benefits\ per\ semester|iaido\ pass\ benefit\ every\ trimester|iaido\ pass\ benefits\ every\ trimester|iaido\ pass\ benefit\^|iaido\ pass\ benefits\^|iaido\ pass\ benefit\#|iaido\ pass\ benefits\#|iaido\ pass\ benefit@|iaido\ pass\ benefits@|•iaido\ pass\ benefit|•iaido\ pass\ benefits|\*\ iaido\ pass\ benefit|\*\ iaido\ pass\ benefits|>\ iaido\ pass\ benefit|>\ iaido\ pass\ benefits|—\ iaido\ pass\ benefit|—\ iaido\ pass\ benefits|–\ iaido\ pass\ benefit|–\ iaido\ pass\ benefits|enjoy\ iaido\ pass\ benefit|enjoy\ iaido\ pass\ benefits|enjoy\ iaido\ pass\ benefit\ program|enjoy\ iaido\ pass\ benefits\ program|get\ iaido\ pass\ benefit|get\ iaido\ pass\ benefits|get\ iaido\ pass\ benefit\ program|get\ iaido\ pass\ benefits\ program|receive\ iaido\ pass\ benefit|receive\ iaido\ pass\ benefits|receive\ iaido\ pass\ benefit\ program|receive\ iaido\ pass\ benefits\ program|offering\ iaido\ pass\ benefit|offering\ iaido\ pass\ benefits|offering\ iaido\ pass\ benefit\ program|offering\ iaido\ pass\ benefits\ program|providing\ iaido\ pass\ benefit|providing\ iaido\ pass\ benefits|providing\ iaido\ pass\ benefit\ program|providing\ iaido\ pass\ benefits\ program|featuring\ iaido\ pass\ benefit|featuring\ iaido\ pass\ benefits|featuring\ iaido\ pass\ benefit\ program|featuring\ iaido\ pass\ benefits\ program|iaido\ pass\ benefit\ \&\ rewards|iaido\ pass\ benefits\ \&\ rewards|iaido\ pass\ benefit\ \+\ rewards|iaido\ pass\ benefits\ \+\ rewards|iaido\ pass\ benefit\ \&\ savings|iaido\ pass\ benefits\ \&\ savings|iaido\ pass\ benefit\ \+\ savings|iaido\ pass\ benefits\ \+\ savings|iaido\ pass\ benefit\ \&\ discounts|iaido\ pass\ benefits\ \&\ discounts|iaido\ pass\ benefit\ \+\ discounts|iaido\ pass\ benefits\ \+\ discounts|‹iaido\ pass\ benefit›|‹iaido\ pass\ benefits›|„iaido\ pass\ benefit“|„iaido\ pass\ benefits“|〈iaido\ pass\ benefit〉|〈iaido\ pass\ benefits〉|​iaido\ pass\ benefit|​iaido\ pass\ benefits|iaido\ pass\ benefit​|iaido\ pass\ benefits​|⁠iaido\ pass\ benefit|⁠iaido\ pass\ benefits|iaido\ pass\ benefit⁠|iaido\ pass\ benefits⁠|﻿iaido\ pass\ benefit|﻿iaido\ pass\ benefits|iaido\ pass\ benefit﻿|iaido\ pass\ benefits﻿|great\ iaido\ pass\ benefit|great\ iaido\ pass\ benefits|great\ iaido\ pass\ benefit\ program|discounted\ iaido\ pass\ benefit|discounted\ iaido\ pass\ benefits|discounted\ iaido\ pass\ benefit\ program|employer\-paid\ iaido\ pass\ benefit|employer\-paid\ iaido\ pass\ benefits|employer\-paid\ iaido\ pass\ benefit\ program|company\-paid\ iaido\ pass\ benefit|company\-paid\ iaido\ pass\ benefits|company\-paid\ iaido\ pass\ benefit\ program|exclusive\ iaido\ pass\ benefit|exclusive\ iaido\ pass\ benefits|exclusive\ iaido\ pass\ benefit\ program|premium\ iaido\ pass\ benefit|premium\ iaido\ pass\ benefits|premium\ iaido\ pass\ benefit\ program|iaido\ pass\ benefit\ after\ probation|iaido\ pass\ benefits\ after\ probation|iaido\ pass\ benefit\ for\ part\-time\ employees|iaido\ pass\ benefits\ for\ part\-time\ employees|iaido\ pass\ benefit\ for\ full\-time\ employees|iaido\ pass\ benefits\ for\ full\-time\ employees|iaido\ pass\ benefit\?\?|iaido\ pass\ benefits\?\?|iaido\ pass\ benefits!\?|iaido\ pass\ benefit\ for\ customers|iaido\ pass\ benefits\ for\ customers|iaido\ pass\ benefit\ for\ clients|iaido\ pass\ benefits\ for\ clients|iaido\ pass\ benefits\ for\ members|iaido\ pass\ benefit\ for\ subscribers|iaido\ pass\ benefits\ for\ subscribers|iaido\ pass\ benefit\ for\ patrons|iaido\ pass\ benefits\ for\ patrons|iaido\ pass\ benefit\ for\ shoppers|iaido\ pass\ benefits\ for\ shoppers|iaido\ pass\ benefit\ for\ buyers|iaido\ pass\ benefits\ for\ buyers|iaido\ pass\ benefit\ for\ users|iaido\ pass\ benefits\ for\ users|iaido\ pass\ benefit\ studio|iaido\ pass\ benefits\ studio|iaido\ pass\ benefit\ gymnasium|iaido\ pass\ benefits\ gymnasium|iaido\ pass\ benefit\ courtyard|iaido\ pass\ benefits\ courtyard|iaido\ pass\ benefit\ garden|iaido\ pass\ benefits\ garden|iaido\ pass\ benefit\ rooftop|iaido\ pass\ benefits\ rooftop|iaido\ pass\ benefit\ clubhouse|iaido\ pass\ benefits\ clubhouse|iaido\ pass\ benefit\ lodge|iaido\ pass\ benefits\ lodge|iaido\ pass\ benefit\ resort|iaido\ pass\ benefits\ resort|iaido\ pass\ benefit\ \$5000|iaido\ pass\ benefits\ \$5000|iaido\ pass\ benefit\ worth\ \$5000|iaido\ pass\ benefits\ worth\ \$5000|iaido\ pass\ benefit\ up\ to\ \$5000|iaido\ pass\ benefits\ up\ to\ \$5000|iaido\ pass\ benefit\ \$925|iaido\ pass\ benefits\ \$925|iaido\ pass\ benefit\ \$975|iaido\ pass\ benefits\ \$975|iaido\ pass\ benefit\ per\ annum|iaido\ pass\ benefits\ per\ annum|iaido\ pass\ benefit\ each\ trimester|iaido\ pass\ benefits\ each\ trimester|iaido\ pass\ benefit\ per\ trimester|iaido\ pass\ benefits\ per\ trimester|iaido\ pass\ benefit\ every\ academic\ year|iaido\ pass\ benefits\ every\ academic\ year|iaido\ pass\ benefit\ each\ academic\ year|iaido\ pass\ benefits\ each\ academic\ year|claim\ iaido\ pass\ benefit|claim\ iaido\ pass\ benefits|redeem\ iaido\ pass\ benefit|redeem\ iaido\ pass\ benefits|unlock\ iaido\ pass\ benefit|unlock\ iaido\ pass\ benefits|access\ iaido\ pass\ benefit|access\ iaido\ pass\ benefits|explore\ iaido\ pass\ benefit|explore\ iaido\ pass\ benefits|discover\ iaido\ pass\ benefit|discover\ iaido\ pass\ benefits|iaido\ pass\ benefit\ \&\ bonuses|iaido\ pass\ benefits\ \&\ bonuses|iaido\ pass\ benefit\ \+\ bonuses|iaido\ pass\ benefits\ \+\ bonuses|iaido\ pass\ benefit\ \&\ offers|iaido\ pass\ benefits\ \&\ offers|iaido\ pass\ benefit\ \+\ offers|iaido\ pass\ benefits\ \+\ offers|iaido\ pass\ benefit\ \&\ deals|iaido\ pass\ benefits\ \&\ deals|iaido\ pass\ benefit\ \+\ deals|iaido\ pass\ benefits\ \+\ deals|《iaido\ pass\ benefit》|《iaido\ pass\ benefits》|「iaido\ pass\ benefit」|「iaido\ pass\ benefits」|【iaido\ pass\ benefit】|【iaido\ pass\ benefits】|iaido\ pass\ benefit%|iaido\ pass\ benefits%|amazing\ iaido\ pass\ benefit|amazing\ iaido\ pass\ benefits|amazing\ iaido\ pass\ benefit\ program|wonderful\ iaido\ pass\ benefit|wonderful\ iaido\ pass\ benefits|wonderful\ iaido\ pass\ benefit\ program|outstanding\ iaido\ pass\ benefit|outstanding\ iaido\ pass\ benefits|outstanding\ iaido\ pass\ benefit\ program|exceptional\ iaido\ pass\ benefit|exceptional\ iaido\ pass\ benefits|exceptional\ iaido\ pass\ benefit\ program|special\ iaido\ pass\ benefit|special\ iaido\ pass\ benefits|special\ iaido\ pass\ benefit\ program|unique\ iaido\ pass\ benefit|unique\ iaido\ pass\ benefits|unique\ iaido\ pass\ benefit\ program|\$200\ iaido\ pass\ benefit|\$200\ iaido\ pass\ benefits|\$500\ iaido\ pass\ benefit|\$500\ iaido\ pass\ benefits|iaido\ pass\ benefit\ up\ to\ \$500|iaido\ pass\ benefits\ up\ to\ \$500|iaido\ pass\ benefit\ on\ fridays|iaido\ pass\ benefits\ on\ fridays|iaido\ pass\ benefit\ on\ weekends|iaido\ pass\ benefits\ on\ weekends|iaido\ pass\ benefit\ every\ friday|iaido\ pass\ benefit\ each\ friday|iaido\ pass\ benefit\ for\ athletes|iaido\ pass\ benefits\ for\ athletes|iaido\ pass\ benefit\ for\ players|iaido\ pass\ benefits\ for\ players|iaido\ pass\ benefit\ for\ coaches|iaido\ pass\ benefits\ for\ coaches|iaido\ pass\ benefit\ for\ referees|iaido\ pass\ benefits\ for\ referees|iaido\ pass\ benefit\ for\ spectators|iaido\ pass\ benefits\ for\ spectators|iaido\ pass\ benefit\ for\ fans|iaido\ pass\ benefits\ for\ fans|iaido\ pass\ benefit\ for\ supporters|iaido\ pass\ benefits\ for\ supporters|iaido\ pass\ benefit\ field|iaido\ pass\ benefits\ field|iaido\ pass\ benefit\ court|iaido\ pass\ benefits\ court|iaido\ pass\ benefit\ pitch|iaido\ pass\ benefits\ pitch|iaido\ pass\ benefit\ rink|iaido\ pass\ benefits\ rink|iaido\ pass\ benefit\ pool|iaido\ pass\ benefits\ pool|iaido\ pass\ benefit\ track|iaido\ pass\ benefits\ track|iaido\ pass\ benefit\ trail|iaido\ pass\ benefits\ trail|iaido\ pass\ benefit\ beach|iaido\ pass\ benefits\ beach|iaido\ pass\ benefit\ \$5500|iaido\ pass\ benefits\ \$5500|iaido\ pass\ benefit\ worth\ \$5500|iaido\ pass\ benefits\ worth\ \$5500|iaido\ pass\ benefit\ up\ to\ \$5500|iaido\ pass\ benefits\ up\ to\ \$5500|iaido\ pass\ benefit\ \$1025|iaido\ pass\ benefits\ \$1025|iaido\ pass\ benefit\ \$1075|iaido\ pass\ benefits\ \$1075|iaido\ pass\ benefit\ each\ season|iaido\ pass\ benefits\ each\ season|iaido\ pass\ benefit\ per\ season|iaido\ pass\ benefits\ per\ season|iaido\ pass\ benefit\ every\ term|iaido\ pass\ benefits\ every\ term|iaido\ pass\ benefit\ each\ term|iaido\ pass\ benefits\ each\ term|iaido\ pass\ benefit\ per\ term|iaido\ pass\ benefits\ per\ term|join\ iaido\ pass\ benefit|join\ iaido\ pass\ benefits|try\ iaido\ pass\ benefit|try\ iaido\ pass\ benefits|book\ iaido\ pass\ benefit|book\ iaido\ pass\ benefits|reserve\ iaido\ pass\ benefit|reserve\ iaido\ pass\ benefits|schedule\ iaido\ pass\ benefit|schedule\ iaido\ pass\ benefits|attend\ iaido\ pass\ benefit|attend\ iaido\ pass\ benefits|iaido\ pass\ benefit\ \&\ prizes|iaido\ pass\ benefits\ \&\ prizes|iaido\ pass\ benefit\ \+\ prizes|iaido\ pass\ benefits\ \+\ prizes|iaido\ pass\ benefit\ \&\ gifts|iaido\ pass\ benefits\ \&\ gifts|iaido\ pass\ benefit\ \+\ gifts|iaido\ pass\ benefits\ \+\ gifts|iaido\ pass\ benefit\ \&\ treats|iaido\ pass\ benefits\ \&\ treats|iaido\ pass\ benefit\ \+\ treats|iaido\ pass\ benefits\ \+\ treats|〔iaido\ pass\ benefit〕|〔iaido\ pass\ benefits〕|『iaido\ pass\ benefit』|『iaido\ pass\ benefits』|iaido\ pass\ benefit_|iaido\ pass\ benefits_|iaido\ pass\ benefit>|iaido\ pass\ benefits>|our\ weekly\ iaido\ pass\ benefit|our\ weekly\ iaido\ pass\ benefits|our\ monthly\ iaido\ pass\ benefit|our\ monthly\ iaido\ pass\ benefits|iaido\ pass\ benefits\ of\ \$75|weekly\ iaido\ pass\ benefits\ package|iaido\ pass\ benefit\ for\ casual\ staff|iaido\ pass\ benefits\ for\ casual\ staff|iaido\ pass\ benefit\ for\ agency\ staff|iaido\ pass\ benefits\ for\ agency\ staff|iaido\ pass\ benefit\ for\ associates|iaido\ pass\ benefits\ for\ associates|iaido\ pass\ benefit\ for\ consultants|iaido\ pass\ benefits\ for\ consultants|iaido\ pass\ benefit\ for\ bar\ staff|iaido\ pass\ benefits\ for\ bar\ staff|iaido\ pass\ benefit\ for\ leadership|iaido\ pass\ benefits\ for\ leadership|iaido\ pass\ benefit\ for\ supervisors|iaido\ pass\ benefits\ for\ supervisors|iaido\ pass\ benefit\ of\ 200\ dollars|iaido\ pass\ benefits\ of\ 200\ dollars|iaido\ pass\ benefit\ for\ employees\ only|iaido\ pass\ benefits\ for\ employees\ only|iaido\ pass\ benefit\ up\ to\ \$50|iaido\ pass\ benefits\ up\ to\ \$50|iaido\ pass\ benefit\ \$50|iaido\ pass\ benefits\ \$50|iaido\ pass\ benefit\ \-\ free|iaido\ pass\ benefits\ \-\ free|iaido\ pass\ benefit\ starting\ now|iaido\ pass\ benefits\ starting\ now|unlimited\ iaido\ pass\ benefit|unlimited\ iaido\ pass\ benefits|unlimited\ iaido\ pass\ benefit\ program|full\ iaido\ pass\ benefit|full\ iaido\ pass\ benefits|full\ iaido\ pass\ benefit\ program|comprehensive\ iaido\ pass\ benefit|comprehensive\ iaido\ pass\ benefits|comprehensive\ iaido\ pass\ benefit\ program|onsite\ iaido\ pass\ benefit|onsite\ iaido\ pass\ benefits|onsite\ iaido\ pass\ benefit\ program|on\-site\ iaido\ pass\ benefit|on\-site\ iaido\ pass\ benefits|on\-site\ iaido\ pass\ benefit\ program|iaido\ pass\ benefit\ programme|iaido\ pass\ benefits\ programme|iaido\ pass\ benefit\ programmes|iaido\ pass\ benefit\ \(annual\)|iaido\ pass\ benefits\ \(annual\)|iaido\ pass\ benefit\ covered|iaido\ pass\ benefits\ covered|iaido\ pass\ benefit\ upon\ joining|iaido\ pass\ benefits\ upon\ joining|iaido\ pass\ benefit\ on\ joining|iaido\ pass\ benefit\ when\ you\ join|iaido\ pass\ benefit\ program:|iaido\ pass\ benefit\ program\?|iaido\ pass\ benefits\ program:|\*\*iaido\ pass\ benefit\ program\*\*|\*iaido\ pass\ benefit\ program\*|iaido\ pass\ benefit\ deals|iaido\ pass\ benefit\ offers|iaido\ pass\ benefits\ deals|iaido\ pass\ benefits\ offers|iaido\ pass\ benefit\ included\?|iaido\ pass\ benefits\ included\?|iaido\ passes\ benefit|iaido\ passes\ benefits|iaido\ pass\ benefit\ guaranteed|iaido\ pass\ benefits\ guaranteed|iaido\ pass\ benefit\ on\ us|iaido\ pass\ benefits\ on\ us|iaido\ pass\ benefit\ too|iaido\ pass\ benefits\ too|iaido\ pass\ benefit\ in\ pay|iaido\ pass\ benefits\ in\ pay|iaido\ pass\ benefit\ \(level\ 2\)|iaido\ pass\ benefits\ \(level\ 2\)|iaido\ pass\ benefit\ level\ 2|iaido\ pass\ benefits\ level\ 2|iaido\ pass\ benefit\ \(level\ 3\)|iaido\ pass\ benefit\ level\ 3|iaido\ pass\ benefit\ \(optional\)|iaido\ pass\ benefits\ \(optional\)|iaido\ pass\ benefit\ \(voluntary\)|iaido\ pass\ benefits\ \(voluntary\)|iaido\ pass\ benefit\ \(elective\)|iaido\ pass\ benefits\ \(elective\)|iaido\ pass\ benefit\ \(extra\)|iaido\ pass\ benefits\ \(extra\)|iaido\ pass\ benefit\ \(bonus\)|iaido\ pass\ benefits\ \(bonus\)|iaido\ pass\ benefit\ \(additional\)|iaido\ pass\ benefits\ \(additional\)|iaido\ pass\ benefit\ \(available\)|iaido\ pass\ benefits\ \(available\)|iaido\ pass\ benefit\ \(offered\)|iaido\ pass\ benefits\ \(offered\)|iaido\ pass\ benefit\ \(provided\)|iaido\ pass\ benefits\ \(provided\)|iaido\ pass\ benefit\ \(complimentary\)|iaido\ pass\ benefits\ \(complimentary\)|iaido\ pass\ benefit\ \(free\ of\ charge\)|iaido\ pass\ benefits\ \(free\ of\ charge\)|iaido\ pass\ benefit\ \(at\ no\ cost\)|iaido\ pass\ benefits\ \(at\ no\ cost\)|iaido\ pass\ benefit\ \(where\ applicable\)|iaido\ pass\ benefits\ \(where\ applicable\)|iaido\ pass\ benefit\ \(subject\ to\ availability\)|iaido\ pass\ benefits\ \(subject\ to\ availability\)|iaido\ pass\ benefit\ \(terms\ apply\)|iaido\ pass\ benefits\ \(terms\ apply\)|iaido\ pass\ benefit\ optional|iaido\ pass\ benefits\ optional|optional\ iaido\ pass\ benefit|optional\ iaido\ pass\ benefits|iaido\ pass\ optional\ benefit|iaido\ pass\ optional\ benefits|iaido\ pass\ benefit\ as\ an\ extra|iaido\ pass\ benefits\ as\ an\ extra|iaido\ pass\ benefit\ as\ a\ bonus|iaido\ pass\ benefits\ as\ a\ bonus|iaido\ pass\ benefit\ where\ applicable|iaido\ pass\ benefits\ where\ applicable|iaido\ pass\ benefit\ subject\ to\ availability|iaido\ pass\ benefits\ subject\ to\ availability|iaido\ pass\ benefit\ terms\ apply|iaido\ pass\ benefits\ terms\ apply|iaido\ pass\ benefit\ at\ no\ extra\ cost|iaido\ pass\ benefits\ at\ no\ extra\ cost|iaido\ pass\ benefit\ free\ of\ charge|iaido\ pass\ benefits\ free\ of\ charge|iaido\ pass\ benefit\ at\ no\ charge|iaido\ pass\ benefits\ at\ no\ charge|iaido\ pass\ benefit\ as\ part\ of\ compensation|iaido\ pass\ benefits\ as\ part\ of\ compensation|iaido\ pass\ benefit\ available\ now|iaido\ pass\ benefits\ available\ now|iaido\ pass\ benefit\ to\ employees|iaido\ pass\ benefits\ to\ employees|iaido\ pass\ benefit\ offering|iaido\ pass\ benefits\ offering|iaido\ pass\ benefit\ as\ well|iaido\ pass\ benefits\ as\ well|iaido\ pass\ benefit\ daily|iaido\ pass\ benefits\ daily|iaido\ pass\ benefit\ at\ work|iaido\ pass\ benefits\ at\ work|iaido\ pass\ benefit\ on\ site|iaido\ pass\ benefits\ on\ site|iaido\ pass\ benefit\ program\ at\ work|iaido\ pass\ benefit\ program\ on\ site|iaido\ pass\ benefit—included|iaido\ pass\ benefits—included|iaido\ pass\ benefit\ \&\ program|iaido\ pass\ benefits\ \&\ program|iaido\ pass\ benefit\ \(no\ cost\)|iaido\ pass\ benefits\ \(no\ cost\)|iaido\ pass\ benefit\ for\ the\ season|iaido\ pass\ benefits\ for\ the\ season|iaido\ pass\ benefit\ annual|iaido\ pass\ benefits\ annual|eligible\ for\ iaido\ pass\ benefit|eligible\ for\ iaido\ pass\ benefits|iaido\ pass\ benefit\ eligible|iaido\ pass\ benefits\ eligible|free\ iaido\ pass\ benefit\ \(optional\)|free\ iaido\ pass\ benefits\ \(optional\)|iaido\ pass\ benefit\ \(perk\)|iaido\ pass\ benefits\ \(perk\)|iaido\ pass\ benefit\ \(yearly\)|iaido\ pass\ benefits\ \(yearly\)|iaido\ pass\ benefit\ \(seasonal\)|iaido\ pass\ benefits\ \(seasonal\)|iaido\ pass\ benefit\ \(unlimited\)|iaido\ pass\ benefits\ \(unlimited\)|iaido\ pass\ benefit\ \(for\ all\)|iaido\ pass\ benefits\ \(for\ all\)|iaido\ pass\ benefit\ \(season\)|iaido\ pass\ benefits\ \(season\)|iaido\ pass\ benefit\ for\ cousin|iaido\ pass\ benefits\ for\ cousin|iaido\ pass\ benefit\ for\ son|iaido\ pass\ benefits\ for\ son|iaido\ pass\ benefit\ for\ daughter|iaido\ pass\ benefits\ for\ daughter|iaido\ pass\ benefit\ for\ brother|iaido\ pass\ benefits\ for\ brother|iaido\ pass\ benefit\ for\ sister|iaido\ pass\ benefits\ for\ sister|iaido\ pass\ benefit\ for\ husband|iaido\ pass\ benefits\ for\ husband|iaido\ pass\ benefit\ for\ wife|iaido\ pass\ benefits\ for\ wife|iaido\ pass\ benefit\ for\ niece|iaido\ pass\ benefits\ for\ niece|iaido\ pass\ benefit\ for\ nephew|iaido\ pass\ benefits\ for\ nephew|iaido\ pass\ benefit\ for\ uncle|iaido\ pass\ benefits\ for\ uncle|iaido\ pass\ benefit\ for\ aunt|iaido\ pass\ benefits\ for\ aunt|iaido\ pass\ benefit\ for\ grandchild|iaido\ pass\ benefits\ for\ grandchild|iaido\ pass\ benefit\ for\ sibling|iaido\ pass\ benefits\ for\ sibling|iaido\ pass\ benefit\ for\ parent|iaido\ pass\ benefits\ for\ parent|iaido\ pass\ benefit\ for\ mother|iaido\ pass\ benefits\ for\ mother|iaido\ pass\ benefit\ for\ father|iaido\ pass\ benefits\ for\ father|iaido\ pass\ benefit\ for\ child|iaido\ pass\ benefits\ for\ child|iaido\ pass\ benefit\ for\ spouse|iaido\ pass\ benefits\ for\ spouse|iaido\ pass\ benefit\ for\ partner|iaido\ pass\ benefits\ for\ partner|iaido\ pass\ benefit\ for\ dependent|iaido\ pass\ benefits\ for\ dependent|iaido\ pass\ benefit\ for\ retiree|iaido\ pass\ benefits\ for\ retiree|iaido\ pass\ benefit\ for\ veteran|iaido\ pass\ benefits\ for\ veteran|iaido\ pass\ benefit\ for\ senior|iaido\ pass\ benefits\ for\ senior|iaido\ pass\ benefit\ for\ grandparent|iaido\ pass\ benefits\ for\ grandparent|iaido\ pass\ benefit\ for\ toddler|iaido\ pass\ benefits\ for\ toddler|iaido\ pass\ benefit\ for\ infant|iaido\ pass\ benefits\ for\ infant|iaido\ pass\ benefit\ for\ baby|iaido\ pass\ benefits\ for\ baby|iaido\ pass\ benefit\ for\ teen|iaido\ pass\ benefits\ for\ teen|iaido\ pass\ benefit\ for\ teenager|iaido\ pass\ benefits\ for\ teenager|iaido\ pass\ benefit\ for\ adult|iaido\ pass\ benefits\ for\ adult|iaido\ pass\ benefit\ for\ woman|iaido\ pass\ benefits\ for\ woman|iaido\ pass\ benefit\ for\ man|iaido\ pass\ benefits\ for\ man|iaido\ pass\ benefit\ for\ girl|iaido\ pass\ benefits\ for\ girl|iaido\ pass\ benefit\ for\ boy|iaido\ pass\ benefits\ for\ boy|iaido\ pass\ benefit\ for\ your\ family|iaido\ pass\ benefits\ for\ your\ family|iaido\ pass\ benefit\ for\ family|iaido\ pass\ benefits\ for\ family|iaido\ pass\ benefit\ for\ your\ friends|iaido\ pass\ benefits\ for\ your\ friends|iaido\ pass\ benefit\ program\ included|iaido\ pass\ benefits\ program\ included|iaido\ pass\ benefit\ package\ included|iaido\ pass\ benefits\ package\ included|iaido\ pass\ benefit\ plan\ included|iaido\ pass\ benefits\ plan\ included|iaido\ pass\ benefit\ for\ coworkers|iaido\ pass\ benefits\ for\ coworkers|iaido\ pass\ benefit\ for\ co\-workers|iaido\ pass\ benefits\ for\ co\-workers|iaido\ pass\ benefit\ for\ coworker|iaido\ pass\ benefits\ for\ coworker|iaido\ pass\ benefit\ tomorrow|iaido\ pass\ benefits\ tomorrow|iaido\ pass\ benefit\ forever|iaido\ pass\ benefits\ forever|iaido\ pass\ benefit\ plus|iaido\ pass\ benefits\ plus|iaido\ pass\ benefit\ tonight|iaido\ pass\ benefits\ tonight|iaido\ pass\ benefit\ always|iaido\ pass\ benefits\ always|iaido\ pass\ benefit\ gym|iaido\ pass\ benefits\ gym|iaido\ pass\ benefit\ \(gym\)|iaido\ pass\ benefits\ \(gym\)|iaido\ pass\ benefit\ for\ friend|iaido\ pass\ benefits\ for\ friend|iaido\ pass\ benefit\ for\ friends|iaido\ pass\ benefits\ for\ friends|iaido\ pass\ benefit\ for\ grandma|iaido\ pass\ benefits\ for\ grandma|iaido\ pass\ benefit\ for\ grandpa|iaido\ pass\ benefits\ for\ grandpa|iaido\ pass\ benefit\ for\ roommate|iaido\ pass\ benefits\ for\ roommate|iaido\ pass\ benefit\ for\ boyfriend|iaido\ pass\ benefits\ for\ boyfriend|iaido\ pass\ benefit\ for\ girlfriend|iaido\ pass\ benefits\ for\ girlfriend|iaido\ pass\ benefit\ of\ \$650|iaido\ pass\ benefits\ of\ \$650|iaido\ pass\ benefit\ worth\ \$650|iaido\ pass\ benefits\ worth\ \$650|iaido\ pass\ benefit\ up\ to\ \$650|iaido\ pass\ benefits\ up\ to\ \$650|iaido\ pass\ benefit\ \$650|iaido\ pass\ benefits\ \$650|iaido\ pass\ benefit\ of\ \$750|iaido\ pass\ benefits\ of\ \$750|iaido\ pass\ benefit\ worth\ \$750|iaido\ pass\ benefits\ worth\ \$750|iaido\ pass\ benefit\ up\ to\ \$750|iaido\ pass\ benefits\ up\ to\ \$750|iaido\ pass\ benefit\ \$750|iaido\ pass\ benefits\ \$750|iaido\ pass\ benefit\ of\ \$850|iaido\ pass\ benefits\ of\ \$850|iaido\ pass\ benefit\ worth\ \$850|iaido\ pass\ benefits\ worth\ \$850|iaido\ pass\ benefit\ up\ to\ \$850|iaido\ pass\ benefits\ up\ to\ \$850|iaido\ pass\ benefit\ \$850|iaido\ pass\ benefits\ \$850|iaido\ pass\ benefit\ \(pool\)|iaido\ pass\ benefits\ \(pool\)|iaido\ pass\ benefit\ \(court\)|iaido\ pass\ benefits\ \(court\)|iaido\ pass\ benefit\ \(field\)|iaido\ pass\ benefits\ \(field\)|iaido\ pass\ benefit\ \(track\)|iaido\ pass\ benefits\ \(track\)|iaido\ pass\ benefit\ \(rink\)|iaido\ pass\ benefits\ \(rink\)|iaido\ pass\ benefit\ \(studio\)|iaido\ pass\ benefits\ \(studio\)|iaido\ pass\ benefit"|iaido\ pass\ benefits"|iaido\ pass\ benefit'|iaido\ pass\ benefits'|iaido\ pass\ benefit\]|iaido\ pass\ benefits\]|iaido\ pass\ benefit\}|iaido\ pass\ benefits\}|iaido\ pass\ benefit”|iaido\ pass\ benefits”|iaido\ pass\ benefit’|iaido\ pass\ benefits’|iaido\ pass\ benefit»|iaido\ pass\ benefits»|employer\ iaido\ pass\ benefit|employer\ iaido\ pass\ benefits|iaido\ pass\ benefit\ paid|iaido\ pass\ benefits\ paid|iaido\ pass\ benefit\ quarterly|iaido\ pass\ benefits\ quarterly|iaido\ pass\ benefit\ 2x\ a\ month|iaido\ pass\ benefits\ 2x\ a\ month|iaido\ pass\ benefit\ 2x\ per\ month|iaido\ pass\ benefits\ 2x\ per\ month|iaido\ pass\ benefit\ 2x\ monthly|iaido\ pass\ benefits\ 2x\ monthly|\-\ iaido\ pass\ benefit|\-\ iaido\ pass\ benefits|•\ iaido\ pass\ benefit|•\ iaido\ pass\ benefits|·\ iaido\ pass\ benefit|·\ iaido\ pass\ benefits|iaido\ pass\ benefit\ —|iaido\ pass\ benefits\ —|iaido\ pass\ benefit\ •|iaido\ pass\ benefits\ •|iaido\ pass\ benefit\ \(sauna\)|iaido\ pass\ benefits\ \(sauna\)|iaido\ pass\ benefit\ \(spa\)|iaido\ pass\ benefits\ \(spa\)|iaido\ pass\ benefit\ sauna|iaido\ pass\ benefits\ sauna|iaido\ pass\ benefit\ spa|iaido\ pass\ benefits\ spa|iaido\ pass\ benefit\ for\ pets|iaido\ pass\ benefits\ for\ pets|iaido\ pass\ benefit\ for\ pet|iaido\ pass\ benefits\ for\ pet|iaido\ pass\ benefit\ plus\ perks|iaido\ pass\ benefits\ plus\ perks|iaido\ pass\ benefit\ plus\ benefits|iaido\ pass\ benefits\ plus\ benefits|iaido\ pass\ benefit\ plus\ extras|iaido\ pass\ benefits\ plus\ extras|iaido\ pass\ benefit\ plus\ rewards|iaido\ pass\ benefits\ plus\ rewards|iaido\ pass\ benefit\ plus\ bonuses|iaido\ pass\ benefits\ plus\ bonuses|iaido\ pass\ benefit\ of\ \$450|iaido\ pass\ benefits\ of\ \$450|iaido\ pass\ benefit\ worth\ \$450|iaido\ pass\ benefits\ worth\ \$450|iaido\ pass\ benefit\ up\ to\ \$450|iaido\ pass\ benefits\ up\ to\ \$450|iaido\ pass\ benefit\ \$450|iaido\ pass\ benefits\ \$450|iaido\ pass\ benefit\ of\ \$550|iaido\ pass\ benefits\ of\ \$550|iaido\ pass\ benefit\ worth\ \$550|iaido\ pass\ benefits\ worth\ \$550|iaido\ pass\ benefit\ up\ to\ \$550|iaido\ pass\ benefits\ up\ to\ \$550|iaido\ pass\ benefit\ \$550|iaido\ pass\ benefits\ \$550|iaido\ pass\ benefit\ of\ \$350|iaido\ pass\ benefits\ of\ \$350|iaido\ pass\ benefit\ worth\ \$350|iaido\ pass\ benefits\ worth\ \$350|iaido\ pass\ benefit\ up\ to\ \$350|iaido\ pass\ benefits\ up\ to\ \$350|iaido\ pass\ benefit\ \$350|iaido\ pass\ benefits\ \$350|\$350\ iaido\ pass\ benefit|\$350\ iaido\ pass\ benefits|up\ to\ \$350\ iaido\ pass\ benefit|up\ to\ \$350\ iaido\ pass\ benefits|iaido\ pass\ benefit\ of\ \$1050|iaido\ pass\ benefits\ of\ \$1050|iaido\ pass\ benefit\ worth\ \$1050|iaido\ pass\ benefits\ worth\ \$1050|iaido\ pass\ benefit\ up\ to\ \$1050|iaido\ pass\ benefits\ up\ to\ \$1050|iaido\ pass\ benefit\ \$1050|iaido\ pass\ benefits\ \$1050|\$1050\ iaido\ pass\ benefit|\$1050\ iaido\ pass\ benefits|up\ to\ \$1050\ iaido\ pass\ benefit|up\ to\ \$1050\ iaido\ pass\ benefits|iaido\ pass\ benefit\ for\ dogs|iaido\ pass\ benefits\ for\ dogs|iaido\ pass\ benefit\ for\ cats|iaido\ pass\ benefits\ for\ cats|iaido\ pass\ benefit\ for\ pet\ owners|iaido\ pass\ benefits\ for\ pet\ owners|iaido\ pass\ benefit\ \(dogs\)|iaido\ pass\ benefits\ \(dogs\)|iaido\ pass\ benefit\ \(cats\)|iaido\ pass\ benefits\ \(cats\)|iaido\ pass\ benefit\ 3x\ a\ month|iaido\ pass\ benefits\ 3x\ a\ month|iaido\ pass\ benefit\ 3x\ per\ month|iaido\ pass\ benefits\ 3x\ per\ month|iaido\ pass\ benefit\ 3x\ monthly|iaido\ pass\ benefits\ 3x\ monthly|iaido\ pass\ benefit\ twice\ per\ month|iaido\ pass\ benefits\ twice\ per\ month|iaido\ pass\ benefit\ once\ per\ month|iaido\ pass\ benefits\ once\ per\ month|iaido\ pass\ benefit\ for\ teams|iaido\ pass\ benefits\ for\ teams|iaido\ pass\ benefit\ for\ the\ teams|iaido\ pass\ benefits\ for\ the\ teams|iaido\ pass\ benefit\ payment|iaido\ pass\ benefits\ payment|iaido\ pass\ benefit\ payments|iaido\ pass\ benefits\ payments|iaido\ pass\ benefit\ contribution|iaido\ pass\ benefits\ contribution|iaido\ pass\ benefit\ contributions|iaido\ pass\ benefits\ contributions|iaido\ pass\ benefit\ program\ \$400|iaido\ pass\ benefits\ program\ \$400|iaido\ pass\ benefit\ package\ \$400|iaido\ pass\ benefits\ package\ \$400|iaido\ pass\ benefit\ plan\ \$400|iaido\ pass\ benefits\ plan\ \$400|iaido\ pass\ benefit\ program\ worth\ \$400|iaido\ pass\ benefits\ program\ worth\ \$400|iaido\ pass\ benefit\ package\ worth\ \$400|iaido\ pass\ benefits\ package\ worth\ \$400|free\ iaido\ pass\ benefit\ \$400|free\ iaido\ pass\ benefits\ \$400|iaido\ pass\ benefit\ for\ staff\?|iaido\ pass\ benefits\ for\ staff\?|iaido\ pass\ benefit\ for\ employees\?|iaido\ pass\ benefits\ for\ employees\?|iaido\ pass\ benefit\ for\ staff:|iaido\ pass\ benefits\ for\ staff:|iaido\ pass\ benefit\ for\ employees:|iaido\ pass\ benefits\ for\ employees:|iaido\ pass\ benefit\ for\ team\?|iaido\ pass\ benefits\ for\ team\?|iaido\ pass\ benefit\ for\ teams\?|iaido\ pass\ benefits\ for\ teams\?|iaido\ pass\ benefits\ for\ directors|iaido\ pass\ benefits\ on\ joining|the\ iaido\ pass\ benefits\ for\ employees|iaido\ pass\ benefits\ package\ provided|iaido\ pass\ benefits\ for\ gig\ workers|iaido\ pass\ benefits\ worth\ \$200|iaido\ pass\ benefits\ program\ on\ site|iaido\ pass\ benefit\ \$250|iaido\ pass\ benefit\ for\ ferrets|iaido\ pass\ benefits\ for\ ferrets|iaido\ pass\ benefit\ administration|iaido\ pass\ benefits\ administration|iaido\ pass\ benefit\ provided\ monthly|iaido\ pass\ benefits\ provided\ monthly|iaido\ pass\ benefits\ for\ nurses|iaido\ pass\ benefits\ for\ drivers|iaido\ pass\ benefit\ for\ all\ nurses|iaido\ pass\ benefits\ for\ all\ nurses|iaido\ pass\ benefit\ of\ \$12345|iaido\ pass\ benefits\ of\ \$12345|iaido\ pass\ benefit\ worth\ \$12345|iaido\ pass\ benefits\ worth\ \$12345|iaido\ pass\ benefit\ up\ to\ \$12345|iaido\ pass\ benefits\ up\ to\ \$12345|iaido\ pass\ benefit\ \$12345|iaido\ pass\ benefits\ \$12345|\$12345\ iaido\ pass\ benefit|\$12345\ iaido\ pass\ benefits|up\ to\ \$12345\ iaido\ pass\ benefit|up\ to\ \$12345\ iaido\ pass\ benefits|a\ iaido\-pass\-benefits|a\ iaido\-pass\-benefit\ program|a\ iaido\-pass\-benefits\ program|a\ iaido\-pass\-benefit\ plan|a\ iaido\-pass\-benefits\ plan|a\ iaido\-pass\-benefit\ package|a\ iaido\-pass\-benefits\ package|the\ iaido\-pass\-benefit\ program|the\ iaido\-pass\-benefits\ program|the\ iaido\-pass\-benefit\ plan|the\ iaido\-pass\-benefits\ plan|the\ iaido\-pass\-benefit\ package|the\ iaido\-pass\-benefits\ package|complimentary\ iaido\ pass\ benefit\ for\ volunteers|complimentary\ iaido\ pass\ benefits\ for\ volunteers|complimentary\ iaido\ pass\ benefit\ for\ dependents|complimentary\ iaido\ pass\ benefits\ for\ dependents|complimentary\ iaido\ pass\ benefit\ for\ staff|complimentary\ iaido\ pass\ benefits\ for\ staff|complimentary\ iaido\ pass\ benefit\ for\ employees|complimentary\ iaido\ pass\ benefits\ for\ employees|complimentary\ iaido\-pass\-benefit|complimentary\ iaido\-pass\-benefits|yearly\ iaido\ pass\ benefit\ for\ volunteers|yearly\ iaido\ pass\ benefits\ for\ volunteers|yearly\ iaido\ pass\ benefit\ for\ dependents|yearly\ iaido\ pass\ benefits\ for\ dependents|yearly\ iaido\ pass\ benefit\ for\ staff|yearly\ iaido\ pass\ benefits\ for\ staff|yearly\ iaido\ pass\ benefit\ for\ employees|yearly\ iaido\ pass\ benefits\ for\ employees|yearly\ iaido\-pass\-benefit|yearly\ iaido\-pass\-benefits|iaido\ pass\ benefit\ for\ all\ volunteers|iaido\ pass\ benefits\ for\ all\ volunteers|iaido\ pass\ benefit\ for\ all\ dependents|iaido\ pass\ benefits\ for\ all\ dependents|iaido\ pass\ benefit\ program\ for\ volunteers|iaido\ pass\ benefits\ program\ for\ volunteers|iaido\ pass\ benefit\ program\ for\ dependents|iaido\ pass\ benefits\ program\ for\ dependents|iaido\ pass\ benefit\ plan\ for\ volunteers|iaido\ pass\ benefits\ plan\ for\ volunteers|iaido\ pass\ benefit\ plan\ for\ dependents|iaido\ pass\ benefits\ plan\ for\ dependents|the\ iaido\ pass\-benefit|free\ iaido\-pass\-benefit|free\ iaido\-pass\-benefits|monthly\ iaido\-pass\-benefit|monthly\ iaido\-pass\-benefits|our\ iaido\-pass\-benefit|our\ iaido\-pass\-benefits|your\ iaido\-pass\-benefit|your\ iaido\-pass\-benefits|with\ iaido\-pass\-benefit|with\ iaido\-pass\-benefits|includes\ iaido\-pass\-benefit|includes\ iaido\-pass\-benefits|includes\ a\ iaido\-pass\-benefit|includes\ a\ iaido\-pass\-benefits|includes\ the\ iaido\-pass\-benefit|includes\ the\ iaido\-pass\-benefits|with\ a\ iaido\-pass\-benefit|with\ a\ iaido\-pass\-benefits|with\ the\ iaido\-pass\-benefit|with\ the\ iaido\-pass\-benefits|free\ iaido\ pass\-benefit|free\ iaido\ pass\-benefits|monthly\ iaido\ pass\-benefit|monthly\ iaido\ pass\-benefits|our\ iaido\ pass\-benefit|our\ iaido\ pass\-benefits|iaido\-pass\-benefit\ program|iaido\-pass\-benefits\ program|free\ iaido\-pass\-benefit\ program|monthly\ iaido\-pass\-benefit\ program|iaido\-pass\-benefit\ plan|iaido\-pass\-benefits\ plan|free\ iaido\-pass\-benefit\ plan|monthly\ iaido\-pass\-benefit\ plan|iaido\-pass\-benefit\ package|iaido\-pass\-benefits\ package|free\ iaido\-pass\-benefit\ package|monthly\ iaido\-pass\-benefit\ package|\(iaido\-pass\-benefit\)|\(iaido\-pass\-benefits\)|\(iaido\ pass\ benefits\)|\(iaido\-pass\ benefit\)|\(iaido\-pass\ benefits\)|iaido\-pass\-benefit\.\.\.|iaido\-pass\-benefits\.\.\.|excellent\ iaido\ pass\ benefit|excellent\ iaido\ pass\ benefits|excellent\ iaido\-pass\-benefit|excellent\ iaido\-pass\-benefits|generous\ iaido\-pass\-benefit|generous\ iaido\-pass\-benefits|a\ generous\ iaido\ pass\ benefit|a\ generous\ iaido\ pass\ benefits|a\ generous\ iaido\-pass\-benefit|a\ generous\ iaido\-pass\-benefits|the\ generous\ iaido\ pass\ benefit|the\ generous\ iaido\ pass\ benefits|the\ generous\ iaido\-pass\-benefit|the\ generous\ iaido\-pass\-benefits|great\ iaido\-pass\-benefit|great\ iaido\-pass\-benefits|fantastic\ iaido\ pass\ benefit|fantastic\ iaido\ pass\ benefits|fantastic\ iaido\-pass\-benefit|fantastic\ iaido\-pass\-benefits|amazing\ iaido\-pass\-benefit|amazing\ iaido\-pass\-benefits|superb\ iaido\ pass\ benefit|superb\ iaido\ pass\ benefits|superb\ iaido\-pass\-benefit|superb\ iaido\-pass\-benefits|outstanding\ iaido\-pass\-benefit|outstanding\ iaido\-pass\-benefits|incredible\ iaido\ pass\ benefit|incredible\ iaido\ pass\ benefits|incredible\ iaido\-pass\-benefit|incredible\ iaido\-pass\-benefits|iaido\ pass\ benefit\ provided\ to\ staff|iaido\ pass\ benefits\ provided\ to\ staff|iaido\ pass\ benefit\ provided\ to\ employees|iaido\ pass\ benefits\ provided\ to\ employees|iaido\ pass\ benefit\ provided\ to\ all\ staff|iaido\ pass\ benefits\ provided\ to\ all\ staff|iaido\ pass\ benefit\ provided\ to\ all\ employees|iaido\ pass\ benefits\ provided\ to\ all\ employees|iaido\ pass\ benefit\ on\ offer|iaido\ pass\ benefits\ on\ offer|iaido\ pass\ benefit\ after\ 30\ days|iaido\ pass\ benefits\ after\ 30\ days|iaido\ pass\ benefit\ after\ 60\ days|iaido\ pass\ benefits\ after\ 60\ days|iaido\ pass\ benefit\ after\ 90\ days|iaido\ pass\ benefits\ after\ 90\ days|iaido\ pass\ benefit\ after\ 3\ months|iaido\ pass\ benefits\ after\ 3\ months|iaido\ pass\ benefit\ after\ six\ months|iaido\ pass\ benefits\ after\ six\ months|iaido\ pass\ benefits\ worth\ \$500|iaido\ pass\ benefits\ worth\ \$100|iaido\ pass\ benefit\ valued\ at\ \$500|iaido\ pass\ benefits\ valued\ at\ \$500|iaido\ pass\ benefit\ worth\ 500|iaido\ pass\ benefits\ worth\ 500|iaido\ pass\ benefit\ worth\ 500\ dollars|iaido\ pass\ benefits\ worth\ 500\ dollars|a\ iaido\ pass\ benefit\ on\ offer|the\ iaido\ pass\ benefit\ on\ offer|iaido﻿pass﻿benefit|iaido﻿pass﻿benefits|iaido\ pass﻿benefit|iaido\ pass﻿benefits|iaido﻿pass\ benefit|plus\ a\ iaido\ pass\ benefit|plus\ a\ iaido\ pass\ benefits|plus\ a\ iaido\-pass\-benefit|plus\ a\ iaido\-pass\-benefits|also\ a\ iaido\ pass\ benefit|also\ a\ iaido\ pass\ benefits|also\ a\ iaido\-pass\-benefit|also\ a\ iaido\-pass\-benefits|plus\ the\ iaido\ pass\ benefit|plus\ the\ iaido\ pass\ benefits|plus\ the\ iaido\-pass\-benefit|plus\ the\ iaido\-pass\-benefits|also\ the\ iaido\ pass\ benefit|also\ the\ iaido\ pass\ benefits|also\ the\ iaido\-pass\-benefit|also\ the\ iaido\-pass\-benefits|plus\ iaido\-pass\-benefit|plus\ iaido\-pass\-benefits|also\ iaido\-pass\-benefit|also\ iaido\-pass\-benefits|iaido\ pass\ benefit\ worth\ up\ to\ \$500|iaido\ pass\ benefits\ worth\ up\ to\ \$500|iaido\ pass\ benefit\ worth\ up\ to\ \$100|iaido\ pass\ benefits\ worth\ up\ to\ \$100|iaido\ pass\ benefit\ worth\ up\ to\ \$250|iaido\ pass\ benefits\ worth\ up\ to\ \$250|iaido\ pass\ benefit\ worth\ up\ to\ \$1000|iaido\ pass\ benefits\ worth\ up\ to\ \$1000|iaido\ pass\ benefit\ worth\ up\ to\ 500\ dollars|iaido\ pass\ benefits\ worth\ up\ to\ 500\ dollars|iaido\ pass\ benefit\ on\ offer\ now|iaido\ pass\ benefits\ on\ offer\ now|iaido\ pass\ benefit\ after\ three\ months|iaido\ pass\ benefits\ after\ three\ months|iaido\ pass\ benefit\ after\ 6\ months|iaido\ pass\ benefits\ after\ 6\ months|iaido\ pass\ benefit\ after\ one\ year|iaido\ pass\ benefits\ after\ one\ year|iaido\ pass\ benefit\ after\ 1\ year|iaido\ pass\ benefits\ after\ 1\ year|iaido\ pass\ benefit\ after\ 12\ months|iaido\ pass\ benefits\ after\ 12\ months|iaido\ pass\ benefit\ from\ day\ 1|iaido\ pass\ benefits\ from\ day\ 1|iaido\ pass\ benefit\ starting\ day\ one|iaido\ pass\ benefits\ starting\ day\ one|iaido\ pass\ benefit\ after\ 90\ days\ of\ employment|iaido\ pass\ benefits\ after\ 90\ days\ of\ employment|iaido\ pass\ benefit\ provided\ to\ all\ team\ members|iaido\ pass\ benefits\ provided\ to\ all\ team\ members|a\ iaido\ pass\ benefit\ worth\ \$500|the\ iaido\ pass\ benefit\ worth\ \$500|a\ iaido\ pass\ benefits\ on\ offer|the\ iaido\ pass\ benefits\ on\ offer|a\ iaido\ pass\ benefit\ on\ offer\ now|the\ iaido\ pass\ benefit\ on\ offer\ now|plus\ a\ iaido\ pass\ benefit\ program|also\ a\ iaido\ pass\ benefit\ program|iaido\ pass\ benefit\ program\ on\ offer|iaido\ pass\ benefits\ program\ on\ offer|iaido\ pass\ benefit\ perk\ on\ offer|iaido\ pass\ benefits\ perk\ on\ offer|iaido\ pass\ benefit\ etc|iaido\ pass\ benefits\ etc|iaido\ pass\ benefit\ etc\.|iaido\ pass\ benefits\ etc\.|iaido\ pass\ benefit\ provided!|iaido\ pass\ benefits\ provided!|iaido\ pass\ benefit\ as\ standard|iaido\ pass\ benefits\ as\ standard|iaido\ pass\ benefit\ included\ now|iaido\ pass\ benefits\ included\ now|iaido\ pass\ benefit\ included\ daily|iaido\ pass\ benefits\ included\ daily|iaido\ pass\ benefit\ included\ weekly|iaido\ pass\ benefits\ included\ weekly|iaido\ pass\ benefit\ included\ monthly|iaido\ pass\ benefits\ included\ monthly|iaido\ pass\ benefit\ included\ today|iaido\ pass\ benefits\ included\ today|iaido\ pass\ benefit\ provided\ now|iaido\ pass\ benefits\ provided\ now|iaido\ pass\ benefit\ provided\ daily|iaido\ pass\ benefits\ provided\ daily|iaido\ pass\ benefit\ provided\ today|iaido\ pass\ benefits\ provided\ today|a\ iaido\ pass\ benefit!|a\ iaido\ pass\ benefits!|the\ iaido\ pass\ benefit!|a\ iaido\ pass\ benefit\ included\ now|the\ iaido\ pass\ benefit\ included\ now|a\ iaido\ pass\ benefit\ etc|the\ iaido\ pass\ benefit\ etc|iaido\-pass\-benefit\ etc|iaido\-pass\-benefits\ etc|iaido\-pass\-benefit\ included\ now|iaido\-pass\-benefits\ included\ now)[.!)]?$/.test(x));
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
