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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ska\ credit\ benefit|ska\ credit\ benefit\ program|ska\ credit\ provided\ benefit|ska\ credit\ allowance\ benefit|ska\ credit\ stipend\ benefit|ska\ credit\ coverage\ benefit|ska\ credit\ perk\ benefit\ program|ska\ credit\ access\ benefit\ program|ska\ credit\ benefit\ provided|employee\ ska\ credit\ benefit|ska\ credit\ benefit\ program\ provided|ska\ credit\ benefits|ska\ credit\ benefit\ included|ska\ credit\ benefit\ package|includes\ ska\ credit\ benefit|free\ ska\ credit\ benefit|ska\ credit\ benefit\-program|ska\-credit\ benefit\-program|ska\ credit\ benefit\ plan|ska\ credit\ benefit\ offered|ska\ credit\ benefits\ program|ska\ credit\-benefit|ska\-credit\ benefit|ska\-credit\-benefit|ska\ credit\-benefit\ program|ska\ credit\ benefits\ package|employee\ ska\ credit\ benefits|ska\ credit\ benefits\ included|ska\-credit\ benefits|ska\ credit\ benefits\ plan|ska\ credit\ benefits\ offered|includes\ ska\ credit\ benefits|free\ ska\ credit\ benefits|a\ ska\ credit\ benefit|the\ ska\ credit\ benefit|\(ska\ credit\ benefit\)|ska\ credit\ benefit\?|ska\ credit\ benefit:|ska\ credit\ benefits\ program\ provided|ska–credit\ benefit|a\ ska\ credit\ benefits|the\ ska\ credit\ benefits|free\ ska\ credit\ benefits\ program|includes\ ska\ credit\ benefit\ program|free\ ska\ credit\ benefit\ program|ska\ credit\ benefit\ available|ska\ credit\ benefits\ available|employee\ ska\ credit\ benefits\ program|our\ ska\ credit\ benefit|with\ ska\ credit\ benefit|ska\ credit–benefit|ska\ credit\ benefit\ for\ employees|ska\ credit\ benefits\ for\ employees|ska\ credit\ benefit\ for\ all\ employees|ska\ credit\ benefits\ for\ all\ employees|ska\ credit\ benefit\ for\ staff|ska\ credit\ benefits\ for\ staff|ska\ credit\ benefit\ for\ all\ staff|ska\ credit\ benefits\ for\ all\ staff|ska—credit\ benefit|ska\ credit—benefit|ska—credit\ benefits|ska\ credit—benefits|ska–credit\ benefits|ska\ credit–benefits|ska\ credit\-benefits|ska\-credit\-benefits|ska\ credit\-benefits\ program|ska\-credit\ benefits\ program|ska\-credit\ benefit\ program|ska\-credit\ benefit\ plan|ska\-credit\ benefits\ plan|ska\ credit\ benefit\ programs|ska\ credit\ benefits\ programs|ska\ credit\ benefits\-program|ska–credit\ benefit\ program|ska—credit\ benefit\ program|a\ ska\ credit\ benefit\ program|the\ ska\ credit\ benefit\ program|a\ ska\ credit\ benefits\ program|ska–credit–benefit|ska–credit–benefits|ska—credit—benefit|ska\ credit\ benefit\ for\ team|ska\ credit\ benefits\ for\ team|ska\ credit\ benefit\ for\ the\ team|ska\ credit\ benefits\ for\ the\ team|including\ ska\ credit\ benefit|including\ ska\ credit\ benefits|includes\ a\ ska\ credit\ benefit|includes\ the\ ska\ credit\ benefit|including\ a\ ska\ credit\ benefit|including\ the\ ska\ credit\ benefit|your\ ska\ credit\ benefit|ska\ credit\ benefit\ packages|ska\ credit\ benefit\ plans|ska\ credit\ benefits\ packages|ska\ credit\ benefits\ plans|ska\ credit\ benefit\ for\ everyone|ska\ credit\ benefits\ for\ everyone|ska\ credit\ benefit\ for\ members|ska\ credit\ benefit\ for\ workers|ska—credit—benefits|ska\ credit\ benefit\ for\ team\ members|ska\ credit\ benefits\ for\ team\ members|ska\ credit\ benefit\ for\ the\ team\ members|ska\ credit\ benefits\ for\ the\ team\ members|ska\ credit\ benefit\ for\ all\ team\ members|ska\ credit\ benefit\ for\ colleagues|ska\ credit\ benefits\ for\ colleagues|ska\ credit\ benefit\ for\ teammates|ska\ credit\ benefits\ for\ teammates|ska\ credit\ benefits\ for\ workers|ska\ credit\ benefit\ for\ all\ workers|ska\ credit\ benefit\ for\ personnel|ska\ credit\ benefits\ for\ personnel|ska\ credit\ benefits\ for\ all\ workers|ska\ credit\ benefits\ for\ all\ team\ members|ska\ credit\ benefit\ for\ all\ colleagues|ska\ credit\ benefits\ for\ all\ colleagues|ska\ credit\ benefit\ for\ all\ teammates|ska\ credit\ benefits\ for\ all\ teammates|ska\ credit\ benefit\ for\ all\ personnel|ska\ credit\ benefits\ for\ all\ personnel|ska\ credit\ benefits\ for\ all\ members|ska\ credit\ benefit\ for\ all\ members|ska\ credit\ benefit\ program\ for\ employees|ska\ credit\ benefits\ program\ for\ employees|ska\ credit\ benefit\ plan\ for\ staff|ska\ credit\ benefits\ plan\ for\ staff|ska\ credit\ benefit\ program\ for\ staff|ska\ credit\ benefit\ plan\ for\ employees|ska\ credit\ benefits\ program\ for\ staff|ska\ credit\ benefits\ plan\ for\ employees|ska\ credit\ benefit\ for\ our\ staff|ska\ credit\ benefits\ for\ our\ staff|ska\ credit\ benefit\ for\ our\ team|ska\ credit\ benefits\ for\ our\ team|ska\ credit\ benefit\ for\ our\ employees|employee\ ska\ credit\ benefit\ program|employee\ ska\ credit\ benefit\ plan|employees\ ska\ credit\ benefit\ program|staff\ ska\ credit\ benefit\ program|monthly\ ska\ credit\ benefit|monthly\ ska\ credit\ benefits|monthly\ ska\ credit\ benefit\ program|monthly\ ska\ credit\ benefits\ program|monthly\ ska\ credit\ benefit\ plan|monthly\ ska\ credit\ benefits\ plan|free\ ska\ credit\ benefit\ plan|free\ ska\ credit\ benefits\ plan|ska\ credit\ benefit\ plan\ provided|ska\ credit\ benefits\ plan\ provided|ska\ credit\ benefit\ package\ provided|our\ ska\ credit\ benefits|ska\-credit\ benefit\ for\ staff|ska\-credit\ benefits\ for\ staff|ska\-credit\ benefit\ for\ employees|ska\-credit\ benefit\ for\ team|ska\-credit\ benefit\ for\ all\ employees|ska\-credit\ benefit\ for\ all\ staff|ska\ credit\ benefit\ for\ contractors|ska\ credit\ benefits\ for\ contractors|ska\ credit\ benefit\ scheme|ska\ credit\ benefits\ scheme|a\ ska\-credit\-benefit|a\ ska\-credit\ benefit|a\ ska\ credit\-benefit|the\ ska\-credit\-benefit|the\ ska\-credit\ benefits|the\ ska\ credit\-benefits|the\ ska\-credit\-benefits|ska\-credit\ benefits\ programs|ska\-credit\-benefits\ programs|ska\ credit\-benefits\ programs|annual\ ska\ credit\ benefit|annual\ ska\ credit\ benefits|annual\ ska\ credit\ benefit\ program|annual\ ska\ credit\ benefit\ plan|ska\ credit\ benefit\ for\ interns|ska\ credit\ benefits\ for\ interns|ska\ credit\ benefit\ program\ for\ interns|generous\ ska\ credit\ benefit|generous\ ska\ credit\ benefits|ska\ credit\ benefit\ for\ you|ska\ credit\ benefits\ for\ you|with\ a\ ska\ credit\ benefit|with\ a\ ska\ credit\ benefits|ska\ credit\ benefit\ program\ for\ team|ska\ credit\ benefits\ program\ for\ team|ska\ credit\ benefit\ plan\ for\ team|ska\ credit\ benefits\ plan\ for\ team|ska\ credit\ benefit\ program\ for\ the\ team|ska\ credit\ benefit\ plan\ for\ the\ team|ska\ credit\ benefit\ program\ for\ our\ team|ska\ credit\ benefit\ plan\ for\ our\ team|ska\ credit\ benefit\ package\ for\ team|ska\ credit\ benefits\ package\ for\ team|ska\ credit\ benefit\ programs\ for\ team|ska\ credit\ benefit\ plans\ for\ team|ska\ credit\ benefit\ for\ new\ hires|ska\ credit\ benefits\ for\ new\ hires|ska\ credit\ benefit\ program\ for\ new\ hires|quarterly\ ska\ credit\ benefit|quarterly\ ska\ credit\ benefits|quarterly\ ska\ credit\ benefit\ program|quarterly\ ska\ credit\ benefit\ plan|ska\ credits\ benefit|ska\ credits\ benefits|ska\ credit\ benefit\ monthly|ska\ credit\ benefits\ monthly|wellness\ ska\ credit\ benefit|ska\ credit\ benefit\.\.\.|ska\ credit\ benefit\ program\ for\ all\ employees|ska\ credit\ benefit\ plan\ for\ all\ staff|ska\ credit\ benefit\ package\ for\ employees|ska\ credit\ benefit\ program\ for\ contractors|ska\ credit\ benefit\ scheme\ for\ employees|ska\ credit\ benefit\ available\ for\ employees|ska\ credit\ benefit\ included\ for\ staff|ska\ credit\ benefit\ stipend|ska\ credit\ benefit\ of\ \$100|ska\ credit\ benefits\ program\ for\ all\ employees|ska\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ ska\ credit\ benefit|free\ monthly\ ska\ credit\ benefits|monthly\ free\ ska\ credit\ benefit|free\ weekly\ ska\ credit\ benefit|free\ annual\ ska\ credit\ benefit|free\ quarterly\ ska\ credit\ benefit|weekly\ ska\ credit\ benefit|weekly\ ska\ credit\ benefits|daily\ ska\ credit\ benefit|daily\ ska\ credit\ benefits|generous\ ska\ credit\ benefit\ program|generous\ ska\ credit\ benefits\ program|generous\ ska\ credit\ benefit\ plan|generous\ ska\ credit\ benefit\ package|monthly\ ska\ credit\ benefit\ package|monthly\ ska\ credit\ benefits\ package|annual\ ska\ credit\ benefit\ package|quarterly\ ska\ credit\ benefit\ package|weekly\ ska\ credit\ benefit\ package|monthly\ ska\ credit\ stipend\ benefit|ska\ credit\ benefit\ entitlement|ska\ credit\ benefits\ entitlement|ska\ credit\ benefit\ offer|ska\ credit\ benefits\ offer|ska\ credit\ benefit\ perk|ska\ credit\ benefits\ perk|ska\ credit\ benefit\ available\ for\ staff|ska\ credit\ benefit\ \(included\)|ska\ credit\ benefits\ \(included\)|free\ ska\ credit\ benefit\ for\ staff|free\ ska\ credit\ benefits\ for\ staff|free\ ska\ credit\ benefit\ for\ employees|free\ ska\ credit\ benefits\ for\ employees|free\ ska\ credit\ benefit\ for\ team|free\ ska\ credit\ benefit\ for\ all\ staff|free\ ska\ credit\ benefit\ for\ our\ staff|free\ ska\ credit\ benefit\ for\ our\ team|our\ ska\ credit\ benefit\ program|our\ ska\ credit\ benefits\ program|our\ ska\ credit\ benefit\ plan|our\ ska\ credit\ benefits\ plan|our\ ska\ credit\ benefit\ package|our\ ska\ credit\ benefits\ package|your\ ska\ credit\ benefit\ program|your\ ska\ credit\ benefit\ plan|ska\ credit\ benefit\ for\ remote\ staff|ska\ credit\ benefits\ for\ remote\ staff|ska\ credit\ benefit\ for\ remote\ employees|ska\ credit\ benefits\ for\ remote\ employees|ska\ credit\ benefit\ for\ remote\ team|ska\ credit\ benefit\ for\ remote\ workers|ska\ credit\ benefit\ for\ remote\ team\ members|remote\ ska\ credit\ benefit|remote\ ska\ credit\ benefits|remote\ ska\ credit\ benefit\ program|ska\ credit\ benefit\ for\ hybrid\ staff|ska\ credit\ benefit\ for\ hybrid\ employees|hybrid\ ska\ credit\ benefit|ska\ credit\ benefit\ for\ on\-site\ staff|staff\ ska\ credit\ benefit|staff\ ska\ credit\ benefits|ska\ credit\ benefit\ schemes|ska\ credit\ benefits\ schemes|ska\ credit\ benefit\ of\ \$50|ska\ credit\ benefits\ of\ \$50|ska\ credit\ benefit\ of\ \$25|ska\ credit\ benefit\ of\ \$200|monthly\ free\ ska\ credit\ benefits|free\ monthly\ ska\ credit\ benefit\ program|with\ ska\ credit\ benefits|with\ the\ ska\ credit\ benefit|with\ the\ ska\ credit\ benefits|our\ ska\ credit\ benefit\ for\ staff|our\ ska\ credit\ benefits\ for\ staff|our\ ska\ credit\ benefit\ for\ employees|our\ ska\ credit\ benefit\ for\ team|your\ ska\ credit\ benefit\ for\ staff|ska\ credit\ benefits\ provided|ska\ credit\ benefit\ provided\ for\ staff|weekly\ ska\ credit\ benefit\ program|weekly\ ska\ credit\ benefits\ program|weekly\ ska\ credit\ benefit\ plan|daily\ ska\ credit\ benefit\ program|ska\ credit\ benefit\ for\ part\-timers|ska\ credit\ benefits\ for\ part\-timers|ska\ credit\ benefit\ for\ part\-time\ staff|ska\ credit\ benefit\ for\ full\-time\ staff|complimentary\ ska\ credit\ benefit|complimentary\ ska\ credit\ benefits|ska\ credit\ benefit\ for\ vendors|ska\ credit\ benefits\ for\ vendors|ska\ credit\ benefit\ onsite|ska\ credit\ benefits\ onsite|ska\ credit\ benefit\ on\-site|ska\ credit\ benefit\ for\ seasonal\ staff|ska\ credit\ benefits\ for\ seasonal\ staff|ska\ credit\ benefit\ for\ temporary\ staff|ska\ credit\ benefits\ for\ temporary\ staff|ska\ credit\ benefit\ for\ contract\ staff|ska\ credit\ benefits\ for\ contract\ staff|ska\ credit\ benefits\ for\ on\-site\ staff|ska\ credit\ benefits\ for\ on\-site\ employees|ska\ credit\ benefits\ for\ hybrid\ staff|ska\ credit\ benefits\ for\ hybrid\ employees|ska\ credit\ benefit\ for\ hybrid\ team|ska\ credit\ benefits\ for\ hybrid\ team|ska\ credit\ benefits\ for\ remote\ workers|ska\ credit\ benefit\ for\ on\-site\ team|ska\ credit\ benefits\ for\ on\-site\ team|ska\ credit\ benefit\ for\ on\-site\ workers|ska\ credit\ benefits\ for\ on\-site\ workers|ska\ credit\ benefit\ included\ for\ everyone|ska\ credit\ benefits\ included\ for\ everyone|ska\ credit\ benefit\ \(free\)|ska\ credit\ benefits\ \(free\)|ska\ credit\ benefit\ for\ seasonal\ employees|ska\ credit\ benefit\ for\ temporary\ employees|seasonal\ ska\ credit\ benefit|temporary\ ska\ credit\ benefit|ska\ credit\ benefit\ for\ seasonal\ workers|ska\ credit\ benefits\ for\ seasonal\ workers|ska\ credit\ benefit\ for\ contract\ workers|ska\ credit\ benefits\ for\ contract\ workers|ska\ credit\ benefit\ for\ hybrid\ workers|ska\ credit\ benefits\ for\ hybrid\ workers|ska\ credit\ benefit\ options|ska\ credit\ benefits\ options|ska\ credit\ benefit\ option|ska\ credit\ benefit\ for\ volunteers|ska\ credit\ benefits\ for\ volunteers|ska\ credit\ benefits\?|ska\ credit\ benefits:|ska\ credit\ benefits\.|ska\ credit\ benefits!|ska\ credit\ benefits\)|ska\ credit\ benefit\ included\ for\ all|employees\ ska\ credit\ benefit|employees\ ska\ credit\ benefits|a\ ska\ credit\ benefit\ for\ employees|a\ ska\ credit\ benefit\ for\ staff|the\ ska\ credit\ benefit\ for\ employees|the\ ska\ credit\ benefit\ for\ staff|ska\ credit\ benefit\ for\ the\ whole\ team|ska\ credit\ benefits\ for\ the\ whole\ team|ska\ credit\ benefit\ for\ everybody|ska\ credit\ benefits\ for\ everybody|paid\ ska\ credit\ benefit|paid\ ska\ credit\ benefits|ska\ credit\ benefit\ reimbursement|ska\ credit\ benefits\ reimbursement|ska\ credit\ benefit\ for\ new\ staff|ska\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ ska\ credit\ benefit|includes\ generous\ ska\ credit\ benefit|ska\ credit\ benefit\ for\ new\ employees|ska\ credit\ benefits\ for\ new\ employees|ska\ credit\ benefit\ for\ all|ska\ credit\ benefits\ for\ all|ska\ credit\ benefit\ for\ the\ staff|ska\ credit\ benefits\ for\ the\ staff|ska\ credit\ benefit\ for\ the\ employees|ska\ credit\ benefits\ for\ the\ employees|ska\ credit\ benefit\ for\ people|ska\ credit\ benefits\ for\ people|ska\ credit\ benefit\ for\ the\ office|ska\ credit\ benefits\ for\ the\ office|offers\ ska\ credit\ benefit|offers\ ska\ credit\ benefits|ska\ credit\ benefit\ at\ no\ cost|ska\ credit\ benefits\ at\ no\ cost|ska\ credit\ benefit\ annually|ska\ credit\ benefits\ annually|ska\ credit\ benefit\ yearly|ska\ credit\ benefits\ yearly|ska\ credit\ benefit\ for\ staff\ members|ska\ credit\ benefits\ for\ staff\ members|ska\ credit\ benefit\ of\ \$75|ska\ credit\ benefit\ of\ \$150|ska\ credit\ benefit\ of\ \$1000|yearly\ ska\ credit\ benefit|yearly\ ska\ credit\ benefits|we\ offer\ a\ ska\ credit\ benefit|we\ offer\ ska\ credit\ benefit|ska\ credit\ benefit\ applies|ska\ credit\ benefits\ apply|ska\ credit\ benefit\ eligibility|ska\ credit\ benefits\ eligibility|ska\ credit\ benefit\ for\ freelancers|ska\ credit\ benefits\ for\ freelancers|ska\ credit\ benefit\ for\ gig\ workers|ska\ credit\ benefit\ for\ shift\ workers|ska\ credit\ benefit\ for\ night\ staff|ska\ credit\ benefit\ for\ weekend\ staff|ska\ credit\ benefit\ for\ hourly\ staff|ska\ credit\ benefit\ for\ managers|ska\ credit\ benefit\ for\ directors|ska\ credit\ benefit\ for\ drivers|ska\ credit\ benefit\ for\ nurses|ska\ credit\ benefit\ for\ trainees|ska\ credit\ benefit\ for\ part\-time\ workers|ska\ credit\ benefits\ for\ part\-time\ workers|ska\ credit\ benefit\ for\ full\-time\ workers|ska\ credit\ benefits\ for\ full\-time\ workers|ska\ credit\ benefit\ for\ our\ contractors|ska\ credit\ benefits\ for\ our\ contractors|ska\ credit\ benefit\ of\ \$250|ska\ credit\ benefit\ of\ \$300|ska\ credit\ benefit\ worth\ \$100|ska\ credit\ benefit\ worth\ \$500|ska\ credit\ benefit\ up\ to\ \$100|ska\ credit\ benefits\ up\ to\ \$100|ska\ credit\ benefit\ \(monthly\)|ska\ credit\ benefits\ \(monthly\)|ska\ credit\ benefit\ \(remote\)|ska\ credit\ benefit\ \(for\ employees\)|ska\ credit\ benefit\ subsidy|ska\ credit\ benefit\ discount|ska\ credit\ benefit\ voucher|subsidized\ ska\ credit\ benefit|subsidized\ ska\ credit\ benefits|company\ ska\ credit\ benefit|company\ ska\ credit\ benefits|ska\ credit\ benefit\ –\ program|ska\ credit\ benefit\ –\ included|ska\ credit\ benefit!!|ska\ credit\ benefits!!|ska\ credit\ benefit!\?|ska\ credit\ benefit\ for\ students|ska\ credit\ benefits\ for\ students|ska\ credit\ benefit\ for\ learners|ska\ credit\ benefits\ for\ learners|ska\ credit\ benefit\ for\ pupils|ska\ credit\ benefit\ for\ teachers|ska\ credit\ benefit\ for\ parents|ska\ credit\ benefit\ for\ graduates|ska\ credit\ benefit\ for\ alumni|ska\ credit\ benefit\ for\ a\ student|student\ ska\ credit\ benefit|student\ ska\ credit\ benefits|ska\ credit\ benefit\ credit|ska\ credit\ benefits\ credit|ska\ credit\ benefit\ credits|ska\ credit\ benefit\ worth\ \$250|ska\ credit\ benefits\ worth\ \$250|ska\ credit\ benefit\ worth\ \$50|ska\ credit\ benefit\ worth\ \$200|ska\ credit\ benefit\ worth\ \$75|ska\ credit\ benefit\ worth\ \$150|ska\ credit\ benefit\ of\ \$500|ska\ credit\ benefits\ of\ \$500|ska\ credit\ benefit\ up\ to\ \$250|ska\ credit\ benefits\ up\ to\ \$250|ska\ credit\ benefit\ allowance|ska\ credit\ benefits\ allowance|ska\ credit\ benefit\ cashback|ska\ credit\ benefit\ rebate|ska\ credit\ benefit\ refund|ska\ credit\ benefit\-programs|ska\ credit\ benefits\-programs|ska\ credit\ benefit\-plans|ska\ credit\ benefit\-packages|ska\ credit\ benefit–program|ska\ credit\ benefit–programs|ska\ credit\ benefit–plan|ska\ credit\ benefit–plans|ska\ credit\ benefit–package|ska\ credit\ benefit–packages|ska\ credit\ benefits–program|ska\ credit\ benefits–programs|ska\ credit\ benefit—program|ska\ credit\ benefit—programs|ska\ credit\ benefit—plan|ska\ credit\ benefit—package|ska\ credit\ benefit\ \(staff\)|ska\ credit\ benefits\ \(staff\)|ska\ credit\ benefit\ \(employees\)|ska\ credit\ benefit\ \(team\)|ska\ credit\ benefit\ \(all\ staff\)|ska\ credit\ benefit\ \(everyone\)|ska\ credit\ benefit\ \(for\ staff\)|no\ ska\ credit\ benefit|no\ ska\ credit\ benefits|ska\ credit\ benefit\ policy|ska\ credit\ benefits\ policy|ska\ credit\ benefit\ policies|ska\ credit\ benefits–plan|ska\ credit\ benefits–plans|ska\ credit\ benefits–package|ska\ credit\ benefits–packages|ska\ credit\ benefits—program|ska\ credit\ benefits—programs|ska\ credit\ benefits—plan|ska\ credit\ benefits—plans|ska\ credit\ benefits—package|ska\ credit\ benefits—packages|ska\ credit\ benefit—plans|ska\ credit\ benefit—packages|ska\ credit\ benefit\-perk|ska\ credit\ benefit\-perks|ska\ credit\ benefits\-perk|ska\ credit\ benefit\-scheme|ska\ credit\ benefit\-schemes|ska\ credit\ benefit\-option|ska\ credit\ benefit\-options|ska\ credit\ benefit\-policy|ska\ credit\ benefit\-policies|ska\ credit\ benefit\-entitlement|ska\ credit\ benefit\-reimbursement|ska\ credit\ benefit\-stipend|ska\ credit\ benefit\-allowance|a\ ska\ credit\ benefit\ plan|a\ ska\ credit\ benefit\ plans|a\ ska\ credit\ benefit\ package|a\ ska\ credit\ benefit\ packages|a\ ska\ credit\ benefits\ plan|a\ ska\ credit\ benefits\ package|a\ ska\ credit\ benefit\ perk|a\ ska\ credit\ benefit\ scheme|a\ ska\ credit\ benefit\ policy|the\ ska\ credit\ benefit\ plan|the\ ska\ credit\ benefit\ package|the\ ska\ credit\ benefits\ plan|the\ ska\ credit\ benefits\ package|the\ ska\ credit\ benefit\ perk|the\ ska\ credit\ benefit\ scheme|ska\ credit\ benefit\ today|ska\ credit\ benefits\ today|ska\ credit\ benefit\ now|ska\ credit\ benefits\ now|ska\ credit\ benefit\ plan\ today|ska\ credit\ benefit\ program\ today|ska\ credit\ benefit\ of\ \$400|ska\ credit\ benefits\ of\ \$400|ska\ credit\ benefit\ worth\ \$400|ska\ credit\ benefits\ worth\ \$400|ska\ credit\ benefit\ up\ to\ \$400|ska\ credit\ benefits\ up\ to\ \$400|ska\ credit\ benefit\ of\ \$600|ska\ credit\ benefits\ of\ \$600|ska\ credit\ benefit\ worth\ \$600|ska\ credit\ benefits\ worth\ \$600|ska\ credit\ benefit\ up\ to\ \$600|ska\ credit\ benefits\ up\ to\ \$600|ska\ credit\ benefit\ of\ \$800|ska\ credit\ benefits\ of\ \$800|ska\ credit\ benefit\ worth\ \$800|ska\ credit\ benefits\ worth\ \$800|ska\ credit\ benefit\ up\ to\ \$800|ska\ credit\ benefits\ up\ to\ \$800|ska\ credit\ benefit\ for\ dads|ska\ credit\ benefits\ for\ dads|ska\ credit\ benefit\ for\ fathers|ska\ credit\ benefits\ for\ fathers|ska\ credit\ benefits\ for\ parents|ska\ credit\ benefit\ for\ crew|ska\ credit\ benefits\ for\ crew|ska\ credit\ benefit\ for\ aides|ska\ credit\ benefits\ for\ aides|ska\ credit\ benefit\ for\ temps|ska\ credit\ benefits\ for\ temps|ska\ credit\ benefit\ for\ helpers|ska\ credit\ benefits\ for\ helpers|ska\ credit\ benefit\ for\ apprentices|ska\ credit\ benefits\ for\ apprentices|ska\ credit\ benefit\ for\ applicants|ska\ credit\ benefits\ for\ applicants|ska\ credit\ benefit\ for\ candidates|ska\ credit\ benefits\ for\ candidates|ska\ credit\ benefit\ for\ executives|ska\ credit\ benefits\ for\ executives|ska\ credit\ benefit\ bonus|ska\ credit\ benefits\ bonus|ska\ credit\ benefit\ grant|ska\ credit\ benefits\ grant|ska\ credit\ benefit\ points|ska\ credit\ benefits\ points|ska\ credit\ benefit\ reward|ska\ credit\ benefits\ reward|ska\ credit\ benefit\ coverage|ska\ credit\ benefits\ coverage|ska\ credit\ benefit\ fund|ska\ credit\ benefits\ fund|ska\ credit\ benefit\ support|ska\ credit\ benefits\ support|additional\ ska\ credit\ benefit|additional\ ska\ credit\ benefits|extra\ ska\ credit\ benefit|extra\ ska\ credit\ benefits|ska\ credit\ benefit\ \$400|ska\ credit\ benefits\ \$400|ska\ credit\ benefit\ \$600|ska\ credit\ benefits\ \$600|ska\ credit\ benefit\ \$800|ska\ credit\ benefits\ \$800|ska\ credit\ benefit\ \$900|ska\ credit\ benefits\ \$900|ska\ credit\ benefit\ of\ \$900|ska\ credit\ benefits\ of\ \$900|ska\ credit\ benefit\ worth\ \$900|ska\ credit\ benefits\ worth\ \$900|ska\ credit\ benefit\ up\ to\ \$900|ska\ credit\ benefits\ up\ to\ \$900|ska\ credit\ benefit\ for\ moms|ska\ credit\ benefits\ for\ moms|ska\ credit\ benefit\ for\ mothers|ska\ credit\ benefits\ for\ mothers|ska\ credit\ benefit\ for\ kids|ska\ credit\ benefits\ for\ kids|ska\ credit\ benefit\ for\ children|ska\ credit\ benefits\ for\ children|ska\ credit\ benefit\ for\ seniors|ska\ credit\ benefits\ for\ seniors|ska\ credit\ benefit\ for\ retirees|ska\ credit\ benefits\ for\ retirees|ska\ credit\ benefit\ for\ veterans|ska\ credit\ benefits\ for\ veterans|ska\ credit\ benefit\ for\ spouses|ska\ credit\ benefits\ for\ spouses|ska\ credit\ benefit\ for\ partners|ska\ credit\ benefits\ for\ partners|ska\ credit\ benefit\ for\ families|ska\ credit\ benefits\ for\ families|ska\ credit\ benefit\ for\ dependents|ska\ credit\ benefits\ for\ dependents|ska\ credit\ benefit\ card|ska\ credit\ benefits\ card|ska\ credit\ benefit\ pass|ska\ credit\ benefits\ pass|ska\ credit\ benefit\ access|ska\ credit\ benefits\ access|ska\ credit\ benefit\ entry|ska\ credit\ benefits\ entry|ska\ credit\ benefit\ \$1000|ska\ credit\ benefits\ \$1000|ska\ credit\ benefit\ worth\ \$1000|ska\ credit\ benefits\ worth\ \$1000|ska\ credit\ benefit\ up\ to\ \$1000|ska\ credit\ benefits\ up\ to\ \$1000|ska\ credit\ benefit\ \$125|ska\ credit\ benefits\ \$125|ska\ credit\ benefit\ \$175|ska\ credit\ benefits\ \$175|ska\ credit\ benefit\ for\ grandparents|ska\ credit\ benefits\ for\ grandparents|ska\ credit\ benefit\ for\ toddlers|ska\ credit\ benefits\ for\ toddlers|ska\ credit\ benefit\ for\ infants|ska\ credit\ benefits\ for\ infants|ska\ credit\ benefit\ for\ babies|ska\ credit\ benefits\ for\ babies|ska\ credit\ benefit\ for\ teens|ska\ credit\ benefits\ for\ teens|ska\ credit\ benefit\ for\ teenagers|ska\ credit\ benefits\ for\ teenagers|ska\ credit\ benefit\ for\ adults|ska\ credit\ benefits\ for\ adults|ska\ credit\ benefit\ for\ women|ska\ credit\ benefits\ for\ women|ska\ credit\ benefit\ for\ men|ska\ credit\ benefits\ for\ men|ska\ credit\ benefit\ for\ girls|ska\ credit\ benefits\ for\ girls|ska\ credit\ benefit\ for\ boys|ska\ credit\ benefits\ for\ boys|ska\ credit\ benefit\ ticket|ska\ credit\ benefits\ ticket|ska\ credit\ benefits\ voucher|ska\ credit\ benefit\ membership|ska\ credit\ benefits\ membership|ska\ credit\ benefit\ subscription|ska\ credit\ benefits\ subscription|ska\ credit\ benefit\ \$1500|ska\ credit\ benefits\ \$1500|ska\ credit\ benefit\ worth\ \$1500|ska\ credit\ benefits\ worth\ \$1500|ska\ credit\ benefit\ up\ to\ \$1500|ska\ credit\ benefits\ up\ to\ \$1500|ska\ credit\ benefit\ \$225|ska\ credit\ benefits\ \$225|ska\ credit\ benefit\ \$275|ska\ credit\ benefits\ \$275|ska\ credit\ benefit\ is\ included|ska\ credit\ benefits\ are\ included|ska\ credit\ benefit\ is\ provided|ska\ credit\ benefits\ are\ provided|ska\ credit\ benefit\ \-\ included|ska\ credit\ benefits\ \-\ included|ska\ credit\ benefit\ \-\ provided|ska\ credit\ benefits\ \-\ provided|a\ monthly\ ska\ credit\ benefit|a\ monthly\ ska\ credit\ benefits|the\ monthly\ ska\ credit\ benefit|ska\ credit\ benefit\ per\ month|ska\ credit\ benefits\ per\ month|ska\ credit\ benefit\ per\ year|ska\ credit\ benefits\ per\ year|ska\ credit\ benefit\ \(worth\ \$100\)|ska\ credit\ benefits\ \(worth\ \$100\)|ska\ credit\ benefit\ \&\ more|ska\ credit\ benefits\ \&\ more|ska\ credit\ benefit\ from\ day\ one|ska\ credit\ benefits\ from\ day\ one|ska\ credit\ benefit\ for\ every\ employee|ska\ credit\ benefits\ for\ every\ employee|ska\ credit\ benefit\ for\ each\ employee|ska\ credit\ benefits\ for\ each\ employee|ska\ credit\ benefit\ for\ every\ worker|ska\ credit\ benefits\ for\ every\ worker|ska\ credit\ benefit\ for\ each\ worker|ska\ credit\ benefits\ for\ each\ worker|ska\ credit\ benefit\ for\ employee|ska\ credit\ benefits\ for\ employee|ska\ credit\ benefit\ for\ worker|ska\ credit\ benefits\ for\ worker|ska\ credit\ benefit\ for\ all\ the\ staff|ska\ credit\ benefits\ for\ all\ the\ staff|ska\ credit\ benefit\ for\ all\ the\ employees|ska\ credit\ benefits\ for\ all\ the\ employees|ska\ credit\ benefit\ perks|ska\ credit\ benefits\ perks|ska\ credit\ benefit\ weekly|ska\ credit\ benefits\ weekly|ska\ credit\ benefit\ \$700|ska\ credit\ benefits\ \$700|ska\ credit\ benefit\ \$500|ska\ credit\ benefits\ \$500|ska\ credit\ benefit\ worth\ \$950|ska\ credit\ benefits\ worth\ \$950|ska\ credit\ benefit\ worth\ \$700|ska\ credit\ benefits\ worth\ \$700|ska\ credit\ benefit\ up\ to\ \$700|ska\ credit\ benefits\ up\ to\ \$700|ska\ credit\ benefit\ for\ sons|ska\ credit\ benefits\ for\ sons|ska\ credit\ benefit\ for\ daughters|ska\ credit\ benefits\ for\ daughters|ska\ credit\ benefit\ for\ siblings|ska\ credit\ benefits\ for\ siblings|ska\ credit\ benefit\ for\ brothers|ska\ credit\ benefits\ for\ brothers|ska\ credit\ benefit\ for\ sisters|ska\ credit\ benefits\ for\ sisters|ska\ credit\ benefit\ for\ husbands|ska\ credit\ benefits\ for\ husbands|ska\ credit\ benefit\ for\ wives|ska\ credit\ benefits\ for\ wives|ska\ credit\ benefit\ for\ grandchildren|ska\ credit\ benefits\ for\ grandchildren|ska\ credit\ benefit\ for\ nieces|ska\ credit\ benefits\ for\ nieces|ska\ credit\ benefit\ for\ nephews|ska\ credit\ benefits\ for\ nephews|ska\ credit\ benefit\ for\ uncles|ska\ credit\ benefits\ for\ uncles|ska\ credit\ benefit\ for\ aunts|ska\ credit\ benefits\ for\ aunts|ska\ credit\ benefit\ for\ cousins|ska\ credit\ benefits\ for\ cousins|ska\ credit\ benefit\ wallet|ska\ credit\ benefits\ wallet|ska\ credit\ benefit\ gift|ska\ credit\ benefits\ gift|ska\ credit\ benefit\ coupon|ska\ credit\ benefits\ coupon|ska\ credit\ benefit\ deal|ska\ credit\ benefits\ deal|ska\ credit\ benefit\ credit\ card|ska\ credit\ benefits\ credit\ card|ska\ credit\ benefit\ gift\ card|ska\ credit\ benefits\ gift\ card|ska\ credit\ benefit\ \$2000|ska\ credit\ benefits\ \$2000|ska\ credit\ benefit\ worth\ \$2000|ska\ credit\ benefits\ worth\ \$2000|ska\ credit\ benefit\ up\ to\ \$2000|ska\ credit\ benefits\ up\ to\ \$2000|ska\ credit\ benefit\ \$325|ska\ credit\ benefits\ \$325|ska\ credit\ benefit\ \$375|ska\ credit\ benefits\ \$375|ska\ credit\ benefit…|ska\ credit\ benefits…|ska\ credit\ benefit\ …|ska\ credit\ benefits\ …|ska\ credit\ benefit\-|ska\ credit\ benefits\-|ska\ credit\ benefit\ \-|ska\ credit\ benefits\ \-|ska\ credit\ benefit–|ska\ credit\ benefits–|ska\ credit\ benefit—|ska\ credit\ benefits—|ska\ credit\ benefit\ wallet\ for\ employees|ska\ credit\ benefits\ wallet\ for\ employees|ska\ credit\ benefit\ wallet\ for\ staff|ska\ credit\ benefits\ wallet\ for\ staff|ska\ credit\ benefit\ for\ in\-laws|ska\ credit\ benefits\ for\ in\-laws|ska\ credit\ benefit\ for\ stepchildren|ska\ credit\ benefits\ for\ stepchildren|ska\ credit\ benefit\ for\ stepkids|ska\ credit\ benefits\ for\ stepkids|ska\ credit\ benefit\ for\ foster\ children|ska\ credit\ benefits\ for\ foster\ children|ska\ credit\ benefit\ for\ adopted\ children|ska\ credit\ benefits\ for\ adopted\ children|ska\ credit\ benefit\ for\ godchildren|ska\ credit\ benefits\ for\ godchildren|ska\ credit\ benefit\ for\ grandsons|ska\ credit\ benefits\ for\ grandsons|ska\ credit\ benefit\ for\ granddaughters|ska\ credit\ benefits\ for\ granddaughters|ska\ credit\ benefit\ for\ great\-grandchildren|ska\ credit\ benefits\ for\ great\-grandchildren|ska\ credit\ benefit\ for\ parents\-in\-law|ska\ credit\ benefits\ for\ parents\-in\-law|ska\ credit\ benefit\ for\ mothers\-in\-law|ska\ credit\ benefits\ for\ mothers\-in\-law|ska\ credit\ benefit\ for\ fathers\-in\-law|ska\ credit\ benefits\ for\ fathers\-in\-law|ska\ credit\ benefit\ for\ sisters\-in\-law|ska\ credit\ benefits\ for\ sisters\-in\-law|ska\ credit\ benefit\ for\ brothers\-in\-law|ska\ credit\ benefits\ for\ brothers\-in\-law|ska\ credit\ benefit\ check|ska\ credit\ benefits\ check|ska\ credit\ benefit\ payout|ska\ credit\ benefits\ payout|ska\ credit\ benefit\ app|ska\ credit\ benefits\ app|ska\ credit\ benefit\ portal|ska\ credit\ benefits\ portal|ska\ credit\ benefit\ account|ska\ credit\ benefits\ account|ska\ credit\ benefit\ balance|ska\ credit\ benefits\ balance|ska\ credit\ benefit\ \$2500|ska\ credit\ benefits\ \$2500|ska\ credit\ benefit\ worth\ \$2500|ska\ credit\ benefits\ worth\ \$2500|ska\ credit\ benefit\ up\ to\ \$2500|ska\ credit\ benefits\ up\ to\ \$2500|ska\ credit\ benefit\ \$100|ska\ credit\ benefits\ \$100|ska\ credit\ benefit\ \$425|ska\ credit\ benefits\ \$425|ska\ credit\ benefit\ \$475|ska\ credit\ benefits\ \$475|ska\ credit\ benefit\ each\ month|ska\ credit\ benefits\ each\ month|ska\ credit\ benefit\ every\ month|ska\ credit\ benefits\ every\ month|ska\ credit\ benefit\ each\ year|ska\ credit\ benefits\ each\ year|ska\ credit\ benefit\ every\ year|ska\ credit\ benefits\ every\ year|ska\ credit\ benefit\ each\ week|ska\ credit\ benefits\ each\ week|ska\ credit\ benefit\ every\ week|ska\ credit\ benefits\ every\ week|ska\ credit\ benefit\ each\ day|ska\ credit\ benefits\ each\ day|ska\ credit\ benefit\ every\ day|ska\ credit\ benefits\ every\ day|ska\ credit\ benefit\ per\ week|ska\ credit\ benefits\ per\ week|ska\ credit\ benefit\ per\ day|ska\ credit\ benefits\ per\ day|ska\ credit\ benefit;|ska\ credit\ benefits;|ska\ credit\ benefit,|ska\ credit\ benefits,|ska\ credit\ benefit\ check\ for\ employees|ska\ credit\ benefits\ check\ for\ employees|ska\ credit\ benefit\ account\ for\ staff|ska\ credit\ benefits\ account\ for\ staff|free\ ska\ credit\ benefits\ for\ all\ staff|free\ ska\ credit\ benefit\ for\ all\ employees|free\ ska\ credit\ benefits\ for\ all\ employees|free\ ska\ credit\ benefits\ for\ team|free\ ska\ credit\ benefit\ for\ volunteers|free\ ska\ credit\ benefits\ for\ volunteers|free\ ska\ credit\ benefit\ for\ workers|free\ ska\ credit\ benefits\ for\ workers|free\ ska\ credit\ benefit\ for\ everyone|free\ ska\ credit\ benefits\ for\ everyone|free\ ska\ credit\ benefit\ for\ team\ members|free\ ska\ credit\ benefits\ for\ team\ members|free\ ska\ credit\ benefit\ for\ colleagues|free\ ska\ credit\ benefits\ for\ colleagues|includes\ ska\ credit\ benefit\ for\ staff|includes\ ska\ credit\ benefits\ for\ staff|includes\ ska\ credit\ benefit\ for\ employees|includes\ ska\ credit\ benefits\ for\ employees|includes\ ska\ credit\ benefit\ for\ all\ staff|includes\ ska\ credit\ benefits\ for\ all\ staff|includes\ ska\ credit\ benefit\ for\ all\ employees|includes\ ska\ credit\ benefits\ for\ all\ employees|includes\ ska\ credit\ benefit\ for\ team|includes\ ska\ credit\ benefits\ for\ team|includes\ ska\ credit\ benefit\ for\ volunteers|includes\ ska\ credit\ benefits\ for\ volunteers|includes\ ska\ credit\ benefit\ for\ workers|includes\ ska\ credit\ benefits\ for\ workers|includes\ ska\ credit\ benefit\ for\ everyone|includes\ ska\ credit\ benefits\ for\ everyone|includes\ ska\ credit\ benefit\ for\ team\ members|includes\ ska\ credit\ benefits\ for\ team\ members|includes\ ska\ credit\ benefit\ for\ colleagues|includes\ ska\ credit\ benefits\ for\ colleagues|with\ ska\ credit\ benefit\ for\ staff|with\ ska\ credit\ benefits\ for\ staff|with\ ska\ credit\ benefit\ for\ employees|with\ ska\ credit\ benefits\ for\ employees|with\ ska\ credit\ benefit\ for\ all\ staff|with\ ska\ credit\ benefits\ for\ all\ staff|with\ ska\ credit\ benefit\ for\ all\ employees|with\ ska\ credit\ benefits\ for\ all\ employees|with\ ska\ credit\ benefit\ for\ team|with\ ska\ credit\ benefits\ for\ team|with\ ska\ credit\ benefit\ for\ volunteers|with\ ska\ credit\ benefits\ for\ volunteers|with\ ska\ credit\ benefit\ for\ workers|with\ ska\ credit\ benefits\ for\ workers|with\ ska\ credit\ benefit\ for\ everyone|with\ ska\ credit\ benefits\ for\ everyone|with\ ska\ credit\ benefit\ for\ team\ members|with\ ska\ credit\ benefits\ for\ team\ members|with\ ska\ credit\ benefit\ for\ colleagues|with\ ska\ credit\ benefits\ for\ colleagues|our\ ska\ credit\ benefits\ for\ employees|our\ ska\ credit\ benefit\ for\ all\ staff|our\ ska\ credit\ benefits\ for\ all\ staff|our\ ska\ credit\ benefit\ for\ all\ employees|our\ ska\ credit\ benefits\ for\ all\ employees|our\ ska\ credit\ benefits\ for\ team|our\ ska\ credit\ benefit\ for\ volunteers|our\ ska\ credit\ benefits\ for\ volunteers|our\ ska\ credit\ benefit\ for\ workers|our\ ska\ credit\ benefits\ for\ workers|our\ ska\ credit\ benefit\ for\ everyone|our\ ska\ credit\ benefits\ for\ everyone|our\ ska\ credit\ benefit\ for\ team\ members|our\ ska\ credit\ benefits\ for\ team\ members|our\ ska\ credit\ benefit\ for\ colleagues|our\ ska\ credit\ benefits\ for\ colleagues|your\ ska\ credit\ benefits\ for\ staff|your\ ska\ credit\ benefit\ for\ employees|your\ ska\ credit\ benefits\ for\ employees|your\ ska\ credit\ benefit\ for\ all\ staff|your\ ska\ credit\ benefits\ for\ all\ staff|your\ ska\ credit\ benefit\ for\ all\ employees|your\ ska\ credit\ benefits\ for\ all\ employees|your\ ska\ credit\ benefit\ for\ team|your\ ska\ credit\ benefits\ for\ team|your\ ska\ credit\ benefit\ for\ volunteers|your\ ska\ credit\ benefits\ for\ volunteers|your\ ska\ credit\ benefit\ for\ workers|your\ ska\ credit\ benefits\ for\ workers|your\ ska\ credit\ benefit\ for\ everyone|your\ ska\ credit\ benefits\ for\ everyone|your\ ska\ credit\ benefit\ for\ team\ members|your\ ska\ credit\ benefits\ for\ team\ members|your\ ska\ credit\ benefit\ for\ colleagues|your\ ska\ credit\ benefits\ for\ colleagues|ska\ credit\ benefit\ for\ widows|ska\ credit\ benefits\ for\ widows|ska\ credit\ benefit\ for\ widowers|ska\ credit\ benefits\ for\ widowers|ska\ credit\ benefit\ for\ orphans|ska\ credit\ benefits\ for\ orphans|ska\ credit\ benefit\ for\ foster\ parents|ska\ credit\ benefits\ for\ foster\ parents|ska\ credit\ benefit\ for\ single\ parents|ska\ credit\ benefits\ for\ single\ parents|ska\ credit\ benefit\ for\ new\ parents|ska\ credit\ benefits\ for\ new\ parents|ska\ credit\ benefit\ for\ expecting\ mothers|ska\ credit\ benefits\ for\ expecting\ mothers|ska\ credit\ benefit\ for\ pregnant\ women|ska\ credit\ benefits\ for\ pregnant\ women|ska\ credit\ benefit\ helpline|ska\ credit\ benefits\ helpline|ska\ credit\ benefit\ hotline|ska\ credit\ benefits\ hotline|ska\ credit\ benefit\ center|ska\ credit\ benefits\ center|ska\ credit\ benefit\ centre|ska\ credit\ benefits\ centre|ska\ credit\ benefit\ office|ska\ credit\ benefits\ office|ska\ credit\ benefit\ desk|ska\ credit\ benefits\ desk|ska\ credit\ benefit\ line|ska\ credit\ benefits\ line|ska\ credit\ benefit\ \$3000|ska\ credit\ benefits\ \$3000|ska\ credit\ benefit\ worth\ \$3000|ska\ credit\ benefits\ worth\ \$3000|ska\ credit\ benefit\ up\ to\ \$3000|ska\ credit\ benefits\ up\ to\ \$3000|ska\ credit\ benefit\ \$525|ska\ credit\ benefits\ \$525|ska\ credit\ benefit\ \$575|ska\ credit\ benefits\ \$575|ska\ credit\ benefit\ twice\ a\ month|ska\ credit\ benefits\ twice\ a\ month|ska\ credit\ benefit\ twice\ a\ year|ska\ credit\ benefits\ twice\ a\ year|ska\ credit\ benefit\ once\ a\ month|ska\ credit\ benefits\ once\ a\ month|ska\ credit\ benefit\ once\ a\ year|ska\ credit\ benefits\ once\ a\ year|ska\ credit\ benefit\.\.|ska\ credit\ benefits\.\.|free\ ska\-credit\ benefit|free\ ska\-credit\ benefits|includes\ ska\-credit\ benefit|includes\ ska\-credit\ benefits|with\ ska\-credit\ benefit|with\ ska\-credit\ benefits|our\ ska\-credit\ benefit|our\ ska\-credit\ benefits|your\ ska\-credit\ benefit|your\ ska\-credit\ benefits|a\ ska\-credit\ benefits|the\ ska\-credit\ benefit|monthly\ ska\-credit\ benefit|monthly\ ska\-credit\ benefits|annual\ ska\-credit\ benefit|annual\ ska\-credit\ benefits|generous\ ska\-credit\ benefit|generous\ ska\-credit\ benefits|paid\ ska\-credit\ benefit|paid\ ska\-credit\ benefits|ska\-credit\ benefits\ for\ employees|ska\-credit\ benefits\ for\ all\ staff|ska\-credit\ benefits\ for\ all\ employees|ska\-credit\ benefits\ for\ team|ska\-credit\ benefit\ for\ volunteers|ska\-credit\ benefits\ for\ volunteers|ska\-credit\ benefit\ for\ workers|ska\-credit\ benefits\ for\ workers|ska\-credit\ benefit\ for\ everyone|ska\-credit\ benefits\ for\ everyone|ska\-credit\ benefit\ for\ team\ members|ska\-credit\ benefits\ for\ team\ members|ska\-credit\ benefit\ for\ colleagues|ska\-credit\ benefits\ for\ colleagues|ska\-credit\ benefit\ for\ contractors|ska\-credit\ benefits\ for\ contractors|ska\-credit\ benefit\ for\ interns|ska\-credit\ benefits\ for\ interns|ska\-credit\ benefit\ package|ska\-credit\ benefits\ package|ska\-credit\ benefit\ scheme|ska\-credit\ benefits\ scheme|ska\-credit\ benefit\ policy|ska\-credit\ benefits\ policy|ska\-credit\ benefit\ perk|ska\-credit\ benefits\ perk|ska\-credit\ benefit\ options|ska\-credit\ benefits\ options|ska\ credit\ benefit\ \$3500|ska\ credit\ benefits\ \$3500|ska\ credit\ benefit\ worth\ \$3500|ska\ credit\ benefits\ worth\ \$3500|ska\ credit\ benefit\ up\ to\ \$3500|ska\ credit\ benefits\ up\ to\ \$3500|ska\ credit\ benefit\ \$625|ska\ credit\ benefits\ \$625|ska\ credit\ benefit\ \$675|ska\ credit\ benefits\ \$675|ska\ credit\ benefit\ for\ stepparents|ska\ credit\ benefits\ for\ stepparents|ska\ credit\ benefit\ for\ stepmothers|ska\ credit\ benefits\ for\ stepmothers|ska\ credit\ benefit\ for\ stepfathers|ska\ credit\ benefits\ for\ stepfathers|ska\ credit\ benefit\ for\ godparents|ska\ credit\ benefits\ for\ godparents|ska\ credit\ benefit\ for\ godmothers|ska\ credit\ benefits\ for\ godmothers|ska\ credit\ benefit\ for\ godfathers|ska\ credit\ benefits\ for\ godfathers|ska\ credit\ benefit\ for\ boyfriends|ska\ credit\ benefits\ for\ boyfriends|ska\ credit\ benefit\ for\ girlfriends|ska\ credit\ benefits\ for\ girlfriends|ska\ credit\ benefit\ marketplace|ska\ credit\ benefits\ marketplace|ska\ credit\ benefit\ store|ska\ credit\ benefits\ store|ska\ credit\ benefit\ shop|ska\ credit\ benefits\ shop|ska\ credit\ benefit\ catalog|ska\ credit\ benefits\ catalog|ska\ credit\ benefit\ catalogue|ska\ credit\ benefits\ catalogue|ska\ credit\ benefit\ directory|ska\ credit\ benefits\ directory|ska\ credit\ benefit\ guide|ska\ credit\ benefits\ guide|ska\ credit\ benefit\ handbook|ska\ credit\ benefits\ handbook|ska\ credit\ benefit\ every\ other\ month|ska\ credit\ benefits\ every\ other\ month|ska\ credit\ benefit\ every\ other\ year|ska\ credit\ benefits\ every\ other\ year|ska\ credit\ benefit\ every\ other\ week|ska\ credit\ benefits\ every\ other\ week|ska\ credit\ benefit\ twice\ weekly|ska\ credit\ benefits\ twice\ weekly|ska\ credit\ benefit\ twice\ monthly|ska\ credit\ benefits\ twice\ monthly|ska\ credit\ benefit\ twice\ yearly|ska\ credit\ benefits\ twice\ yearly|ska\ credit\ benefit\ once\ weekly|ska\ credit\ benefits\ once\ weekly|ska\ credit\ benefits\.\.\.|"ska\ credit\ benefit"|"ska\ credit\ benefits"|'ska\ credit\ benefit'|'ska\ credit\ benefits'|“ska\ credit\ benefit”|“ska\ credit\ benefits”|‘ska\ credit\ benefit’|‘ska\ credit\ benefits’|\[ska\ credit\ benefit\]|\[ska\ credit\ benefits\]|\{ska\ credit\ benefit\}|\{ska\ credit\ benefits\}|«ska\ credit\ benefit»|«ska\ credit\ benefits»|\(ska\ credit\ benefit|\(ska\ credit\ benefits|\[ska\ credit\ benefit|\[ska\ credit\ benefits|ska​\ credit\ benefit|ska​\ credit\ benefits|ska\ credit\ bene​fit|ska\ credit\ bene​fits|ska‌\ credit\ benefit|ska‌\ credit\ benefits|ska\ credit\ bene‌fit|ska\ credit\ bene‌fits|ska‍\ credit\ benefit|ska‍\ credit\ benefits|ska\ credit\ bene‍fit|ska\ credit\ bene‍fits|ska­\ credit\ benefit|ska­\ credit\ benefits|ska\ credit\ bene­fit|ska\ credit\ bene­fits|ska⁠\ credit\ benefit|ska⁠\ credit\ benefits|ska\ credit\ bene⁠fit|ska\ credit\ bene⁠fits|ska﻿\ credit\ benefit|ska﻿\ credit\ benefits|ska\ credit\ bene﻿fit|ska\ credit\ bene﻿fits|ska\ credit\ benefit\ \&\ perks|ska\ credit\ benefits\ \&\ perks|ska\ credit\ benefit\ \+\ perks|ska\ credit\ benefits\ \+\ perks|ska\ credit\ benefit\ \&\ benefits|ska\ credit\ benefits\ \&\ benefits|ska\ credit\ benefit\ \+\ benefits|ska\ credit\ benefits\ \+\ benefits|ska\ credit\ benefit\ \&\ extras|ska\ credit\ benefits\ \&\ extras|ska\ credit\ benefit\ \+\ extras|ska\ credit\ benefits\ \+\ extras|plus\ ska\ credit\ benefit|plus\ ska\ credit\ benefits|plus\ ska\ credit\ benefit\ program|plus\ ska\ credit\ benefits\ program|also\ ska\ credit\ benefit|also\ ska\ credit\ benefits|also\ ska\ credit\ benefit\ program|also\ ska\ credit\ benefits\ program|our\ ska\ credit\ benefit\ scheme|our\ ska\ credit\ benefits\ scheme|our\ ska\ credit\ benefit\ perk|our\ ska\ credit\ benefits\ perk|your\ ska\ credit\ benefits\ program|your\ ska\ credit\ benefits\ plan|your\ ska\ credit\ benefit\ package|your\ ska\ credit\ benefits\ package|your\ ska\ credit\ benefit\ scheme|your\ ska\ credit\ benefits\ scheme|your\ ska\ credit\ benefit\ perk|your\ ska\ credit\ benefits\ perk|the\ ska\ credit\ benefits\ program|the\ ska\ credit\ benefits\ scheme|the\ ska\ credit\ benefits\ perk|a\ ska\ credit\ benefits\ scheme|a\ ska\ credit\ benefits\ perk|free\ ska\ credit\ benefit\ package|free\ ska\ credit\ benefits\ package|free\ ska\ credit\ benefit\ scheme|free\ ska\ credit\ benefits\ scheme|free\ ska\ credit\ benefit\ perk|free\ ska\ credit\ benefits\ perk|staff\ ska\ credit\ benefits\ program|staff\ ska\ credit\ benefit\ plan|staff\ ska\ credit\ benefits\ plan|staff\ ska\ credit\ benefit\ package|staff\ ska\ credit\ benefits\ package|staff\ ska\ credit\ benefit\ scheme|staff\ ska\ credit\ benefits\ scheme|staff\ ska\ credit\ benefit\ perk|staff\ ska\ credit\ benefits\ perk|employee\ ska\ credit\ benefits\ plan|employee\ ska\ credit\ benefit\ package|employee\ ska\ credit\ benefits\ package|employee\ ska\ credit\ benefit\ scheme|employee\ ska\ credit\ benefits\ scheme|employee\ ska\ credit\ benefit\ perk|employee\ ska\ credit\ benefits\ perk|monthly\ ska\ credit\ benefit\ scheme|monthly\ ska\ credit\ benefits\ scheme|monthly\ ska\ credit\ benefit\ perk|monthly\ ska\ credit\ benefits\ perk|annual\ ska\ credit\ benefits\ program|annual\ ska\ credit\ benefits\ plan|annual\ ska\ credit\ benefits\ package|annual\ ska\ credit\ benefit\ scheme|annual\ ska\ credit\ benefits\ scheme|annual\ ska\ credit\ benefit\ perk|annual\ ska\ credit\ benefits\ perk|generous\ ska\ credit\ benefits\ plan|generous\ ska\ credit\ benefits\ package|generous\ ska\ credit\ benefit\ scheme|generous\ ska\ credit\ benefits\ scheme|generous\ ska\ credit\ benefit\ perk|generous\ ska\ credit\ benefits\ perk|paid\ ska\ credit\ benefit\ program|paid\ ska\ credit\ benefits\ program|paid\ ska\ credit\ benefit\ plan|paid\ ska\ credit\ benefits\ plan|paid\ ska\ credit\ benefit\ package|paid\ ska\ credit\ benefits\ package|paid\ ska\ credit\ benefit\ scheme|paid\ ska\ credit\ benefits\ scheme|paid\ ska\ credit\ benefit\ perk|paid\ ska\ credit\ benefits\ perk|includes\ ska\ credit\ benefits\ program|includes\ ska\ credit\ benefit\ plan|includes\ ska\ credit\ benefits\ plan|includes\ ska\ credit\ benefit\ package|includes\ ska\ credit\ benefits\ package|includes\ ska\ credit\ benefit\ scheme|includes\ ska\ credit\ benefits\ scheme|includes\ ska\ credit\ benefit\ perk|includes\ ska\ credit\ benefits\ perk|with\ ska\ credit\ benefit\ program|with\ ska\ credit\ benefits\ program|with\ ska\ credit\ benefit\ plan|with\ ska\ credit\ benefits\ plan|with\ ska\ credit\ benefit\ package|with\ ska\ credit\ benefits\ package|with\ ska\ credit\ benefit\ scheme|with\ ska\ credit\ benefits\ scheme|with\ ska\ credit\ benefit\ perk|with\ ska\ credit\ benefits\ perk|ska\ credit\ benefit\ for\ fiances|ska\ credit\ benefits\ for\ fiances|ska\ credit\ benefit\ for\ fiancees|ska\ credit\ benefits\ for\ fiancees|ska\ credit\ benefit\ for\ roommates|ska\ credit\ benefits\ for\ roommates|ska\ credit\ benefit\ for\ housemates|ska\ credit\ benefits\ for\ housemates|ska\ credit\ benefit\ for\ neighbors|ska\ credit\ benefits\ for\ neighbors|ska\ credit\ benefit\ for\ neighbours|ska\ credit\ benefits\ for\ neighbours|ska\ credit\ benefit\ for\ guests|ska\ credit\ benefits\ for\ guests|ska\ credit\ benefit\ for\ visitors|ska\ credit\ benefits\ for\ visitors|ska\ credit\ benefit\ lounge|ska\ credit\ benefits\ lounge|ska\ credit\ benefit\ room|ska\ credit\ benefits\ room|ska\ credit\ benefit\ space|ska\ credit\ benefits\ space|ska\ credit\ benefit\ area|ska\ credit\ benefits\ area|ska\ credit\ benefit\ zone|ska\ credit\ benefits\ zone|ska\ credit\ benefit\ corner|ska\ credit\ benefits\ corner|ska\ credit\ benefit\ hub|ska\ credit\ benefits\ hub|ska\ credit\ benefit\ club|ska\ credit\ benefits\ club|ska\ credit\ benefit\ \$4000|ska\ credit\ benefits\ \$4000|ska\ credit\ benefit\ worth\ \$4000|ska\ credit\ benefits\ worth\ \$4000|ska\ credit\ benefit\ up\ to\ \$4000|ska\ credit\ benefits\ up\ to\ \$4000|ska\ credit\ benefit\ \$725|ska\ credit\ benefits\ \$725|ska\ credit\ benefit\ \$775|ska\ credit\ benefits\ \$775|ska\ credit\ benefit\ every\ fortnight|ska\ credit\ benefits\ every\ fortnight|ska\ credit\ benefit\ fortnightly|ska\ credit\ benefits\ fortnightly|ska\ credit\ benefit\ biweekly|ska\ credit\ benefits\ biweekly|ska\ credit\ benefit\ every\ two\ weeks|ska\ credit\ benefits\ every\ two\ weeks|ska\ credit\ benefit\ every\ two\ months|ska\ credit\ benefits\ every\ two\ months|ska\ credit\ benefit\~|ska\ credit\ benefits\~|ska\ credit\ benefit\*|ska\ credit\ benefits\*|ska\ credit\ benefit\ for\ landlords|ska\ credit\ benefits\ for\ landlords|ska\ credit\ benefit\ for\ landladies|ska\ credit\ benefits\ for\ landladies|ska\ credit\ benefit\ for\ tenants|ska\ credit\ benefits\ for\ tenants|ska\ credit\ benefit\ for\ renters|ska\ credit\ benefits\ for\ renters|ska\ credit\ benefit\ for\ homeowners|ska\ credit\ benefits\ for\ homeowners|ska\ credit\ benefit\ for\ residents|ska\ credit\ benefits\ for\ residents|ska\ credit\ benefit\ for\ occupants|ska\ credit\ benefits\ for\ occupants|ska\ credit\ benefit\ for\ dwellers|ska\ credit\ benefits\ for\ dwellers|ska\ credit\ benefit\ for\ lodgers|ska\ credit\ benefits\ for\ lodgers|ska\ credit\ benefit\ for\ boarders|ska\ credit\ benefits\ for\ boarders|ska\ credit\ benefit\ arena|ska\ credit\ benefits\ arena|ska\ credit\ benefit\ stadium|ska\ credit\ benefits\ stadium|ska\ credit\ benefit\ venue|ska\ credit\ benefits\ venue|ska\ credit\ benefit\ campus|ska\ credit\ benefits\ campus|ska\ credit\ benefit\ facility|ska\ credit\ benefits\ facility|ska\ credit\ benefit\ complex|ska\ credit\ benefits\ complex|ska\ credit\ benefit\ pavilion|ska\ credit\ benefits\ pavilion|ska\ credit\ benefit\ terrace|ska\ credit\ benefits\ terrace|ska\ credit\ benefit\ balcony|ska\ credit\ benefits\ balcony|ska\ credit\ benefit\ deck|ska\ credit\ benefits\ deck|ska\ credit\ benefit\ patio|ska\ credit\ benefits\ patio|ska\ credit\ benefit\ \$4500|ska\ credit\ benefits\ \$4500|ska\ credit\ benefit\ worth\ \$4500|ska\ credit\ benefits\ worth\ \$4500|ska\ credit\ benefit\ up\ to\ \$4500|ska\ credit\ benefits\ up\ to\ \$4500|ska\ credit\ benefit\ \$825|ska\ credit\ benefits\ \$825|ska\ credit\ benefit\ \$875|ska\ credit\ benefits\ \$875|ska\ credit\ benefit\ each\ quarter|ska\ credit\ benefits\ each\ quarter|ska\ credit\ benefit\ per\ quarter|ska\ credit\ benefits\ per\ quarter|ska\ credit\ benefit\ every\ semester|ska\ credit\ benefits\ every\ semester|ska\ credit\ benefit\ each\ semester|ska\ credit\ benefits\ each\ semester|ska\ credit\ benefit\ per\ semester|ska\ credit\ benefits\ per\ semester|ska\ credit\ benefit\ every\ trimester|ska\ credit\ benefits\ every\ trimester|ska\ credit\ benefit\^|ska\ credit\ benefits\^|ska\ credit\ benefit\#|ska\ credit\ benefits\#|ska\ credit\ benefit@|ska\ credit\ benefits@|•ska\ credit\ benefit|•ska\ credit\ benefits|\*\ ska\ credit\ benefit|\*\ ska\ credit\ benefits|>\ ska\ credit\ benefit|>\ ska\ credit\ benefits|—\ ska\ credit\ benefit|—\ ska\ credit\ benefits|–\ ska\ credit\ benefit|–\ ska\ credit\ benefits|enjoy\ ska\ credit\ benefit|enjoy\ ska\ credit\ benefits|enjoy\ ska\ credit\ benefit\ program|enjoy\ ska\ credit\ benefits\ program|get\ ska\ credit\ benefit|get\ ska\ credit\ benefits|get\ ska\ credit\ benefit\ program|get\ ska\ credit\ benefits\ program|receive\ ska\ credit\ benefit|receive\ ska\ credit\ benefits|receive\ ska\ credit\ benefit\ program|receive\ ska\ credit\ benefits\ program|offering\ ska\ credit\ benefit|offering\ ska\ credit\ benefits|offering\ ska\ credit\ benefit\ program|offering\ ska\ credit\ benefits\ program|providing\ ska\ credit\ benefit|providing\ ska\ credit\ benefits|providing\ ska\ credit\ benefit\ program|providing\ ska\ credit\ benefits\ program|featuring\ ska\ credit\ benefit|featuring\ ska\ credit\ benefits|featuring\ ska\ credit\ benefit\ program|featuring\ ska\ credit\ benefits\ program|ska\ credit\ benefit\ \&\ rewards|ska\ credit\ benefits\ \&\ rewards|ska\ credit\ benefit\ \+\ rewards|ska\ credit\ benefits\ \+\ rewards|ska\ credit\ benefit\ \&\ savings|ska\ credit\ benefits\ \&\ savings|ska\ credit\ benefit\ \+\ savings|ska\ credit\ benefits\ \+\ savings|ska\ credit\ benefit\ \&\ discounts|ska\ credit\ benefits\ \&\ discounts|ska\ credit\ benefit\ \+\ discounts|ska\ credit\ benefits\ \+\ discounts|‹ska\ credit\ benefit›|‹ska\ credit\ benefits›|„ska\ credit\ benefit“|„ska\ credit\ benefits“|〈ska\ credit\ benefit〉|〈ska\ credit\ benefits〉|​ska\ credit\ benefit|​ska\ credit\ benefits|ska\ credit\ benefit​|ska\ credit\ benefits​|⁠ska\ credit\ benefit|⁠ska\ credit\ benefits|ska\ credit\ benefit⁠|ska\ credit\ benefits⁠|﻿ska\ credit\ benefit|﻿ska\ credit\ benefits|ska\ credit\ benefit﻿|ska\ credit\ benefits﻿|great\ ska\ credit\ benefit|great\ ska\ credit\ benefits|great\ ska\ credit\ benefit\ program|discounted\ ska\ credit\ benefit|discounted\ ska\ credit\ benefits|discounted\ ska\ credit\ benefit\ program|employer\-paid\ ska\ credit\ benefit|employer\-paid\ ska\ credit\ benefits|employer\-paid\ ska\ credit\ benefit\ program|company\-paid\ ska\ credit\ benefit|company\-paid\ ska\ credit\ benefits|company\-paid\ ska\ credit\ benefit\ program|exclusive\ ska\ credit\ benefit|exclusive\ ska\ credit\ benefits|exclusive\ ska\ credit\ benefit\ program|premium\ ska\ credit\ benefit|premium\ ska\ credit\ benefits|premium\ ska\ credit\ benefit\ program|ska\ credit\ benefit\ after\ probation|ska\ credit\ benefits\ after\ probation|ska\ credit\ benefit\ for\ part\-time\ employees|ska\ credit\ benefits\ for\ part\-time\ employees|ska\ credit\ benefit\ for\ full\-time\ employees|ska\ credit\ benefits\ for\ full\-time\ employees|ska\ credit\ benefit\?\?|ska\ credit\ benefits\?\?|ska\ credit\ benefits!\?|ska\ credit\ benefit\ for\ customers|ska\ credit\ benefits\ for\ customers|ska\ credit\ benefit\ for\ clients|ska\ credit\ benefits\ for\ clients|ska\ credit\ benefits\ for\ members|ska\ credit\ benefit\ for\ subscribers|ska\ credit\ benefits\ for\ subscribers|ska\ credit\ benefit\ for\ patrons|ska\ credit\ benefits\ for\ patrons|ska\ credit\ benefit\ for\ shoppers|ska\ credit\ benefits\ for\ shoppers|ska\ credit\ benefit\ for\ buyers|ska\ credit\ benefits\ for\ buyers|ska\ credit\ benefit\ for\ users|ska\ credit\ benefits\ for\ users|ska\ credit\ benefit\ studio|ska\ credit\ benefits\ studio|ska\ credit\ benefit\ gymnasium|ska\ credit\ benefits\ gymnasium|ska\ credit\ benefit\ courtyard|ska\ credit\ benefits\ courtyard|ska\ credit\ benefit\ garden|ska\ credit\ benefits\ garden|ska\ credit\ benefit\ rooftop|ska\ credit\ benefits\ rooftop|ska\ credit\ benefit\ clubhouse|ska\ credit\ benefits\ clubhouse|ska\ credit\ benefit\ lodge|ska\ credit\ benefits\ lodge|ska\ credit\ benefit\ resort|ska\ credit\ benefits\ resort|ska\ credit\ benefit\ \$5000|ska\ credit\ benefits\ \$5000|ska\ credit\ benefit\ worth\ \$5000|ska\ credit\ benefits\ worth\ \$5000|ska\ credit\ benefit\ up\ to\ \$5000|ska\ credit\ benefits\ up\ to\ \$5000|ska\ credit\ benefit\ \$925|ska\ credit\ benefits\ \$925|ska\ credit\ benefit\ \$975|ska\ credit\ benefits\ \$975|ska\ credit\ benefit\ per\ annum|ska\ credit\ benefits\ per\ annum|ska\ credit\ benefit\ each\ trimester|ska\ credit\ benefits\ each\ trimester|ska\ credit\ benefit\ per\ trimester|ska\ credit\ benefits\ per\ trimester|ska\ credit\ benefit\ every\ academic\ year|ska\ credit\ benefits\ every\ academic\ year|ska\ credit\ benefit\ each\ academic\ year|ska\ credit\ benefits\ each\ academic\ year|claim\ ska\ credit\ benefit|claim\ ska\ credit\ benefits|redeem\ ska\ credit\ benefit|redeem\ ska\ credit\ benefits|unlock\ ska\ credit\ benefit|unlock\ ska\ credit\ benefits|access\ ska\ credit\ benefit|access\ ska\ credit\ benefits|explore\ ska\ credit\ benefit|explore\ ska\ credit\ benefits|discover\ ska\ credit\ benefit|discover\ ska\ credit\ benefits|ska\ credit\ benefit\ \&\ bonuses|ska\ credit\ benefits\ \&\ bonuses|ska\ credit\ benefit\ \+\ bonuses|ska\ credit\ benefits\ \+\ bonuses|ska\ credit\ benefit\ \&\ offers|ska\ credit\ benefits\ \&\ offers|ska\ credit\ benefit\ \+\ offers|ska\ credit\ benefits\ \+\ offers|ska\ credit\ benefit\ \&\ deals|ska\ credit\ benefits\ \&\ deals|ska\ credit\ benefit\ \+\ deals|ska\ credit\ benefits\ \+\ deals|《ska\ credit\ benefit》|《ska\ credit\ benefits》|「ska\ credit\ benefit」|「ska\ credit\ benefits」|【ska\ credit\ benefit】|【ska\ credit\ benefits】|ska\ credit\ benefit%|ska\ credit\ benefits%|amazing\ ska\ credit\ benefit|amazing\ ska\ credit\ benefits|amazing\ ska\ credit\ benefit\ program|wonderful\ ska\ credit\ benefit|wonderful\ ska\ credit\ benefits|wonderful\ ska\ credit\ benefit\ program|outstanding\ ska\ credit\ benefit|outstanding\ ska\ credit\ benefits|outstanding\ ska\ credit\ benefit\ program|exceptional\ ska\ credit\ benefit|exceptional\ ska\ credit\ benefits|exceptional\ ska\ credit\ benefit\ program|special\ ska\ credit\ benefit|special\ ska\ credit\ benefits|special\ ska\ credit\ benefit\ program|unique\ ska\ credit\ benefit|unique\ ska\ credit\ benefits|unique\ ska\ credit\ benefit\ program|\$200\ ska\ credit\ benefit|\$200\ ska\ credit\ benefits|\$500\ ska\ credit\ benefit|\$500\ ska\ credit\ benefits|ska\ credit\ benefit\ up\ to\ \$500|ska\ credit\ benefits\ up\ to\ \$500|ska\ credit\ benefit\ on\ fridays|ska\ credit\ benefits\ on\ fridays|ska\ credit\ benefit\ on\ weekends|ska\ credit\ benefits\ on\ weekends|ska\ credit\ benefit\ every\ friday|ska\ credit\ benefit\ each\ friday|ska\ credit\ benefit\ for\ athletes|ska\ credit\ benefits\ for\ athletes|ska\ credit\ benefit\ for\ players|ska\ credit\ benefits\ for\ players|ska\ credit\ benefit\ for\ coaches|ska\ credit\ benefits\ for\ coaches|ska\ credit\ benefit\ for\ referees|ska\ credit\ benefits\ for\ referees|ska\ credit\ benefit\ for\ spectators|ska\ credit\ benefits\ for\ spectators|ska\ credit\ benefit\ for\ fans|ska\ credit\ benefits\ for\ fans|ska\ credit\ benefit\ for\ supporters|ska\ credit\ benefits\ for\ supporters|ska\ credit\ benefit\ field|ska\ credit\ benefits\ field|ska\ credit\ benefit\ court|ska\ credit\ benefits\ court|ska\ credit\ benefit\ pitch|ska\ credit\ benefits\ pitch|ska\ credit\ benefit\ rink|ska\ credit\ benefits\ rink|ska\ credit\ benefit\ pool|ska\ credit\ benefits\ pool|ska\ credit\ benefit\ track|ska\ credit\ benefits\ track|ska\ credit\ benefit\ trail|ska\ credit\ benefits\ trail|ska\ credit\ benefit\ beach|ska\ credit\ benefits\ beach|ska\ credit\ benefit\ \$5500|ska\ credit\ benefits\ \$5500|ska\ credit\ benefit\ worth\ \$5500|ska\ credit\ benefits\ worth\ \$5500|ska\ credit\ benefit\ up\ to\ \$5500|ska\ credit\ benefits\ up\ to\ \$5500|ska\ credit\ benefit\ \$1025|ska\ credit\ benefits\ \$1025|ska\ credit\ benefit\ \$1075|ska\ credit\ benefits\ \$1075|ska\ credit\ benefit\ each\ season|ska\ credit\ benefits\ each\ season|ska\ credit\ benefit\ per\ season|ska\ credit\ benefits\ per\ season|ska\ credit\ benefit\ every\ term|ska\ credit\ benefits\ every\ term|ska\ credit\ benefit\ each\ term|ska\ credit\ benefits\ each\ term|ska\ credit\ benefit\ per\ term|ska\ credit\ benefits\ per\ term|join\ ska\ credit\ benefit|join\ ska\ credit\ benefits|try\ ska\ credit\ benefit|try\ ska\ credit\ benefits|book\ ska\ credit\ benefit|book\ ska\ credit\ benefits|reserve\ ska\ credit\ benefit|reserve\ ska\ credit\ benefits|schedule\ ska\ credit\ benefit|schedule\ ska\ credit\ benefits|attend\ ska\ credit\ benefit|attend\ ska\ credit\ benefits|ska\ credit\ benefit\ \&\ prizes|ska\ credit\ benefits\ \&\ prizes|ska\ credit\ benefit\ \+\ prizes|ska\ credit\ benefits\ \+\ prizes|ska\ credit\ benefit\ \&\ gifts|ska\ credit\ benefits\ \&\ gifts|ska\ credit\ benefit\ \+\ gifts|ska\ credit\ benefits\ \+\ gifts|ska\ credit\ benefit\ \&\ treats|ska\ credit\ benefits\ \&\ treats|ska\ credit\ benefit\ \+\ treats|ska\ credit\ benefits\ \+\ treats|〔ska\ credit\ benefit〕|〔ska\ credit\ benefits〕|『ska\ credit\ benefit』|『ska\ credit\ benefits』|ska\ credit\ benefit_|ska\ credit\ benefits_|ska\ credit\ benefit>|ska\ credit\ benefits>|our\ weekly\ ska\ credit\ benefit|our\ weekly\ ska\ credit\ benefits|our\ monthly\ ska\ credit\ benefit|our\ monthly\ ska\ credit\ benefits|ska\ credit\ benefits\ of\ \$75|weekly\ ska\ credit\ benefits\ package|ska\ credit\ benefit\ for\ casual\ staff|ska\ credit\ benefits\ for\ casual\ staff|ska\ credit\ benefit\ for\ agency\ staff|ska\ credit\ benefits\ for\ agency\ staff|ska\ credit\ benefit\ for\ associates|ska\ credit\ benefits\ for\ associates|ska\ credit\ benefit\ for\ consultants|ska\ credit\ benefits\ for\ consultants|ska\ credit\ benefit\ for\ bar\ staff|ska\ credit\ benefits\ for\ bar\ staff|ska\ credit\ benefit\ for\ leadership|ska\ credit\ benefits\ for\ leadership|ska\ credit\ benefit\ for\ supervisors|ska\ credit\ benefits\ for\ supervisors|ska\ credit\ benefit\ of\ 200\ dollars|ska\ credit\ benefits\ of\ 200\ dollars|ska\ credit\ benefit\ for\ employees\ only|ska\ credit\ benefits\ for\ employees\ only|ska\ credit\ benefit\ up\ to\ \$50|ska\ credit\ benefits\ up\ to\ \$50|ska\ credit\ benefit\ \$50|ska\ credit\ benefits\ \$50|ska\ credit\ benefit\ \-\ free|ska\ credit\ benefits\ \-\ free|ska\ credit\ benefit\ starting\ now|ska\ credit\ benefits\ starting\ now|unlimited\ ska\ credit\ benefit|unlimited\ ska\ credit\ benefits|unlimited\ ska\ credit\ benefit\ program|full\ ska\ credit\ benefit|full\ ska\ credit\ benefits|full\ ska\ credit\ benefit\ program|comprehensive\ ska\ credit\ benefit|comprehensive\ ska\ credit\ benefits|comprehensive\ ska\ credit\ benefit\ program|onsite\ ska\ credit\ benefit|onsite\ ska\ credit\ benefits|onsite\ ska\ credit\ benefit\ program|on\-site\ ska\ credit\ benefit|on\-site\ ska\ credit\ benefits|on\-site\ ska\ credit\ benefit\ program|ska\ credit\ benefit\ programme|ska\ credit\ benefits\ programme|ska\ credit\ benefit\ programmes|ska\ credit\ benefit\ \(annual\)|ska\ credit\ benefits\ \(annual\)|ska\ credit\ benefit\ covered|ska\ credit\ benefits\ covered|ska\ credit\ benefit\ upon\ joining|ska\ credit\ benefits\ upon\ joining|ska\ credit\ benefit\ on\ joining|ska\ credit\ benefit\ when\ you\ join|ska\ credit\ benefit\ program:|ska\ credit\ benefit\ program\?|ska\ credit\ benefits\ program:|\*\*ska\ credit\ benefit\ program\*\*|\*ska\ credit\ benefit\ program\*|ska\ credit\ benefit\ deals|ska\ credit\ benefit\ offers|ska\ credit\ benefits\ deals|ska\ credit\ benefits\ offers|ska\ credit\ benefit\ included\?|ska\ credit\ benefits\ included\?|ska\ credit\ benefit\ guaranteed|ska\ credit\ benefits\ guaranteed|ska\ credit\ benefit\ on\ us|ska\ credit\ benefits\ on\ us|ska\ credit\ benefit\ too|ska\ credit\ benefits\ too|ska\ credit\ benefit\ in\ pay|ska\ credit\ benefits\ in\ pay|ska\ credit\ benefit\ \(level\ 2\)|ska\ credit\ benefits\ \(level\ 2\)|ska\ credit\ benefit\ level\ 2|ska\ credit\ benefits\ level\ 2|ska\ credit\ benefit\ \(level\ 3\)|ska\ credit\ benefit\ level\ 3|ska\ credit\ benefit\ \(optional\)|ska\ credit\ benefits\ \(optional\)|ska\ credit\ benefit\ \(voluntary\)|ska\ credit\ benefits\ \(voluntary\)|ska\ credit\ benefit\ \(elective\)|ska\ credit\ benefits\ \(elective\)|ska\ credit\ benefit\ \(extra\)|ska\ credit\ benefits\ \(extra\)|ska\ credit\ benefit\ \(bonus\)|ska\ credit\ benefits\ \(bonus\)|ska\ credit\ benefit\ \(additional\)|ska\ credit\ benefits\ \(additional\)|ska\ credit\ benefit\ \(available\)|ska\ credit\ benefits\ \(available\)|ska\ credit\ benefit\ \(offered\)|ska\ credit\ benefits\ \(offered\)|ska\ credit\ benefit\ \(provided\)|ska\ credit\ benefits\ \(provided\)|ska\ credit\ benefit\ \(complimentary\)|ska\ credit\ benefits\ \(complimentary\)|ska\ credit\ benefit\ \(free\ of\ charge\)|ska\ credit\ benefits\ \(free\ of\ charge\)|ska\ credit\ benefit\ \(at\ no\ cost\)|ska\ credit\ benefits\ \(at\ no\ cost\)|ska\ credit\ benefit\ \(where\ applicable\)|ska\ credit\ benefits\ \(where\ applicable\)|ska\ credit\ benefit\ \(subject\ to\ availability\)|ska\ credit\ benefits\ \(subject\ to\ availability\)|ska\ credit\ benefit\ \(terms\ apply\)|ska\ credit\ benefits\ \(terms\ apply\)|ska\ credit\ benefit\ optional|ska\ credit\ benefits\ optional|optional\ ska\ credit\ benefit|optional\ ska\ credit\ benefits|ska\ credit\ optional\ benefit|ska\ credit\ optional\ benefits|ska\ credit\ benefit\ as\ an\ extra|ska\ credit\ benefits\ as\ an\ extra|ska\ credit\ benefit\ as\ a\ bonus|ska\ credit\ benefits\ as\ a\ bonus|ska\ credit\ benefit\ where\ applicable|ska\ credit\ benefits\ where\ applicable|ska\ credit\ benefit\ subject\ to\ availability|ska\ credit\ benefits\ subject\ to\ availability|ska\ credit\ benefit\ terms\ apply|ska\ credit\ benefits\ terms\ apply|ska\ credit\ benefit\ at\ no\ extra\ cost|ska\ credit\ benefits\ at\ no\ extra\ cost|ska\ credit\ benefit\ free\ of\ charge|ska\ credit\ benefits\ free\ of\ charge|ska\ credit\ benefit\ at\ no\ charge|ska\ credit\ benefits\ at\ no\ charge|ska\ credit\ benefit\ as\ part\ of\ compensation|ska\ credit\ benefits\ as\ part\ of\ compensation|ska\ credit\ benefit\ available\ now|ska\ credit\ benefits\ available\ now|ska\ credit\ benefit\ to\ employees|ska\ credit\ benefits\ to\ employees|ska\ credit\ benefit\ offering|ska\ credit\ benefits\ offering|ska\ credit\ benefit\ as\ well|ska\ credit\ benefits\ as\ well|ska\ credit\ benefit\ daily|ska\ credit\ benefits\ daily|ska\ credit\ benefit\ at\ work|ska\ credit\ benefits\ at\ work|ska\ credit\ benefit\ on\ site|ska\ credit\ benefits\ on\ site|ska\ credit\ benefit\ program\ at\ work|ska\ credit\ benefit\ program\ on\ site|ska\ credit\ benefit—included|ska\ credit\ benefits—included|ska\ credit\ benefit\ \&\ program|ska\ credit\ benefits\ \&\ program|ska\ credit\ benefit\ \(no\ cost\)|ska\ credit\ benefits\ \(no\ cost\)|ska\ credit\ benefit\ for\ the\ season|ska\ credit\ benefits\ for\ the\ season|ska\ credit\ benefit\ annual|ska\ credit\ benefits\ annual|eligible\ for\ ska\ credit\ benefit|eligible\ for\ ska\ credit\ benefits|ska\ credit\ benefit\ eligible|ska\ credit\ benefits\ eligible|free\ ska\ credit\ benefit\ \(optional\)|free\ ska\ credit\ benefits\ \(optional\)|ska\ credit\ benefit\ \(perk\)|ska\ credit\ benefits\ \(perk\)|ska\ credit\ benefit\ \(yearly\)|ska\ credit\ benefits\ \(yearly\)|ska\ credit\ benefit\ \(seasonal\)|ska\ credit\ benefits\ \(seasonal\)|ska\ credit\ benefit\ \(unlimited\)|ska\ credit\ benefits\ \(unlimited\)|ska\ credit\ benefit\ \(for\ all\)|ska\ credit\ benefits\ \(for\ all\)|ska\ credit\ benefit\ \(season\)|ska\ credit\ benefits\ \(season\)|ska\ credit\ benefit\ for\ cousin|ska\ credit\ benefits\ for\ cousin|ska\ credit\ benefit\ for\ son|ska\ credit\ benefits\ for\ son|ska\ credit\ benefit\ for\ daughter|ska\ credit\ benefits\ for\ daughter|ska\ credit\ benefit\ for\ brother|ska\ credit\ benefits\ for\ brother|ska\ credit\ benefit\ for\ sister|ska\ credit\ benefits\ for\ sister|ska\ credit\ benefit\ for\ husband|ska\ credit\ benefits\ for\ husband|ska\ credit\ benefit\ for\ wife|ska\ credit\ benefits\ for\ wife|ska\ credit\ benefit\ for\ niece|ska\ credit\ benefits\ for\ niece|ska\ credit\ benefit\ for\ nephew|ska\ credit\ benefits\ for\ nephew|ska\ credit\ benefit\ for\ uncle|ska\ credit\ benefits\ for\ uncle|ska\ credit\ benefit\ for\ aunt|ska\ credit\ benefits\ for\ aunt|ska\ credit\ benefit\ for\ grandchild|ska\ credit\ benefits\ for\ grandchild|ska\ credit\ benefit\ for\ sibling|ska\ credit\ benefits\ for\ sibling|ska\ credit\ benefit\ for\ parent|ska\ credit\ benefits\ for\ parent|ska\ credit\ benefit\ for\ mother|ska\ credit\ benefits\ for\ mother|ska\ credit\ benefit\ for\ father|ska\ credit\ benefits\ for\ father|ska\ credit\ benefit\ for\ child|ska\ credit\ benefits\ for\ child|ska\ credit\ benefit\ for\ spouse|ska\ credit\ benefits\ for\ spouse|ska\ credit\ benefit\ for\ partner|ska\ credit\ benefits\ for\ partner|ska\ credit\ benefit\ for\ dependent|ska\ credit\ benefits\ for\ dependent|ska\ credit\ benefit\ for\ retiree|ska\ credit\ benefits\ for\ retiree|ska\ credit\ benefit\ for\ veteran|ska\ credit\ benefits\ for\ veteran|ska\ credit\ benefit\ for\ senior|ska\ credit\ benefits\ for\ senior|ska\ credit\ benefit\ for\ grandparent|ska\ credit\ benefits\ for\ grandparent|ska\ credit\ benefit\ for\ toddler|ska\ credit\ benefits\ for\ toddler|ska\ credit\ benefit\ for\ infant|ska\ credit\ benefits\ for\ infant|ska\ credit\ benefit\ for\ baby|ska\ credit\ benefits\ for\ baby|ska\ credit\ benefit\ for\ teen|ska\ credit\ benefits\ for\ teen|ska\ credit\ benefit\ for\ teenager|ska\ credit\ benefits\ for\ teenager|ska\ credit\ benefit\ for\ adult|ska\ credit\ benefits\ for\ adult|ska\ credit\ benefit\ for\ woman|ska\ credit\ benefits\ for\ woman|ska\ credit\ benefit\ for\ man|ska\ credit\ benefits\ for\ man|ska\ credit\ benefit\ for\ girl|ska\ credit\ benefits\ for\ girl|ska\ credit\ benefit\ for\ boy|ska\ credit\ benefits\ for\ boy|ska\ credit\ benefit\ for\ your\ family|ska\ credit\ benefits\ for\ your\ family|ska\ credit\ benefit\ for\ family|ska\ credit\ benefits\ for\ family|ska\ credit\ benefit\ for\ your\ friends|ska\ credit\ benefits\ for\ your\ friends|ska\ credit\ benefit\ program\ included|ska\ credit\ benefits\ program\ included|ska\ credit\ benefit\ package\ included|ska\ credit\ benefits\ package\ included|ska\ credit\ benefit\ plan\ included|ska\ credit\ benefits\ plan\ included|ska\ credit\ benefit\ for\ coworkers|ska\ credit\ benefits\ for\ coworkers|ska\ credit\ benefit\ for\ co\-workers|ska\ credit\ benefits\ for\ co\-workers|ska\ credit\ benefit\ for\ coworker|ska\ credit\ benefits\ for\ coworker|ska\ credit\ benefit\ tomorrow|ska\ credit\ benefits\ tomorrow|ska\ credit\ benefit\ forever|ska\ credit\ benefits\ forever|ska\ credit\ benefit\ plus|ska\ credit\ benefits\ plus|ska\ credit\ benefit\ tonight|ska\ credit\ benefits\ tonight|ska\ credit\ benefit\ always|ska\ credit\ benefits\ always|ska\ credit\ benefit\ gym|ska\ credit\ benefits\ gym|ska\ credit\ benefit\ \(gym\)|ska\ credit\ benefits\ \(gym\)|ska\ credit\ benefit\ for\ friend|ska\ credit\ benefits\ for\ friend|ska\ credit\ benefit\ for\ friends|ska\ credit\ benefits\ for\ friends|ska\ credit\ benefit\ for\ grandma|ska\ credit\ benefits\ for\ grandma|ska\ credit\ benefit\ for\ grandpa|ska\ credit\ benefits\ for\ grandpa|ska\ credit\ benefit\ for\ roommate|ska\ credit\ benefits\ for\ roommate|ska\ credit\ benefit\ for\ boyfriend|ska\ credit\ benefits\ for\ boyfriend|ska\ credit\ benefit\ for\ girlfriend|ska\ credit\ benefits\ for\ girlfriend|ska\ credit\ benefit\ of\ \$650|ska\ credit\ benefits\ of\ \$650|ska\ credit\ benefit\ worth\ \$650|ska\ credit\ benefits\ worth\ \$650|ska\ credit\ benefit\ up\ to\ \$650|ska\ credit\ benefits\ up\ to\ \$650|ska\ credit\ benefit\ \$650|ska\ credit\ benefits\ \$650|ska\ credit\ benefit\ of\ \$750|ska\ credit\ benefits\ of\ \$750|ska\ credit\ benefit\ worth\ \$750|ska\ credit\ benefits\ worth\ \$750|ska\ credit\ benefit\ up\ to\ \$750|ska\ credit\ benefits\ up\ to\ \$750|ska\ credit\ benefit\ \$750|ska\ credit\ benefits\ \$750|ska\ credit\ benefit\ of\ \$850|ska\ credit\ benefits\ of\ \$850|ska\ credit\ benefit\ worth\ \$850|ska\ credit\ benefits\ worth\ \$850|ska\ credit\ benefit\ up\ to\ \$850|ska\ credit\ benefits\ up\ to\ \$850|ska\ credit\ benefit\ \$850|ska\ credit\ benefits\ \$850|ska\ credit\ benefit\ \(pool\)|ska\ credit\ benefits\ \(pool\)|ska\ credit\ benefit\ \(court\)|ska\ credit\ benefits\ \(court\)|ska\ credit\ benefit\ \(field\)|ska\ credit\ benefits\ \(field\)|ska\ credit\ benefit\ \(track\)|ska\ credit\ benefits\ \(track\)|ska\ credit\ benefit\ \(rink\)|ska\ credit\ benefits\ \(rink\)|ska\ credit\ benefit\ \(studio\)|ska\ credit\ benefits\ \(studio\)|ska\ credit\ benefit"|ska\ credit\ benefits"|ska\ credit\ benefit'|ska\ credit\ benefits'|ska\ credit\ benefit\]|ska\ credit\ benefits\]|ska\ credit\ benefit\}|ska\ credit\ benefits\}|ska\ credit\ benefit”|ska\ credit\ benefits”|ska\ credit\ benefit’|ska\ credit\ benefits’|ska\ credit\ benefit»|ska\ credit\ benefits»|employer\ ska\ credit\ benefit|employer\ ska\ credit\ benefits|ska\ credit\ benefit\ paid|ska\ credit\ benefits\ paid|ska\ credit\ benefit\ quarterly|ska\ credit\ benefits\ quarterly|ska\ credit\ benefit\ 2x\ a\ month|ska\ credit\ benefits\ 2x\ a\ month|ska\ credit\ benefit\ 2x\ per\ month|ska\ credit\ benefits\ 2x\ per\ month|ska\ credit\ benefit\ 2x\ monthly|ska\ credit\ benefits\ 2x\ monthly|\-\ ska\ credit\ benefit|\-\ ska\ credit\ benefits|•\ ska\ credit\ benefit|•\ ska\ credit\ benefits|·\ ska\ credit\ benefit|·\ ska\ credit\ benefits|ska\ credit\ benefit\ —|ska\ credit\ benefits\ —|ska\ credit\ benefit\ •|ska\ credit\ benefits\ •|ska\ credit\ benefit\ \(sauna\)|ska\ credit\ benefits\ \(sauna\)|ska\ credit\ benefit\ \(spa\)|ska\ credit\ benefits\ \(spa\)|ska\ credit\ benefit\ sauna|ska\ credit\ benefits\ sauna|ska\ credit\ benefit\ spa|ska\ credit\ benefits\ spa|ska\ credit\ benefit\ for\ pets|ska\ credit\ benefits\ for\ pets|ska\ credit\ benefit\ for\ pet|ska\ credit\ benefits\ for\ pet|ska\ credit\ benefit\ plus\ perks|ska\ credit\ benefits\ plus\ perks|ska\ credit\ benefit\ plus\ benefits|ska\ credit\ benefits\ plus\ benefits|ska\ credit\ benefit\ plus\ extras|ska\ credit\ benefits\ plus\ extras|ska\ credit\ benefit\ plus\ rewards|ska\ credit\ benefits\ plus\ rewards|ska\ credit\ benefit\ plus\ bonuses|ska\ credit\ benefits\ plus\ bonuses|ska\ credit\ benefit\ of\ \$450|ska\ credit\ benefits\ of\ \$450|ska\ credit\ benefit\ worth\ \$450|ska\ credit\ benefits\ worth\ \$450|ska\ credit\ benefit\ up\ to\ \$450|ska\ credit\ benefits\ up\ to\ \$450|ska\ credit\ benefit\ \$450|ska\ credit\ benefits\ \$450|ska\ credit\ benefit\ of\ \$550|ska\ credit\ benefits\ of\ \$550|ska\ credit\ benefit\ worth\ \$550|ska\ credit\ benefits\ worth\ \$550|ska\ credit\ benefit\ up\ to\ \$550|ska\ credit\ benefits\ up\ to\ \$550|ska\ credit\ benefit\ \$550|ska\ credit\ benefits\ \$550|ska\ credit\ benefit\ of\ \$350|ska\ credit\ benefits\ of\ \$350|ska\ credit\ benefit\ worth\ \$350|ska\ credit\ benefits\ worth\ \$350|ska\ credit\ benefit\ up\ to\ \$350|ska\ credit\ benefits\ up\ to\ \$350|ska\ credit\ benefit\ \$350|ska\ credit\ benefits\ \$350|\$350\ ska\ credit\ benefit|\$350\ ska\ credit\ benefits|up\ to\ \$350\ ska\ credit\ benefit|up\ to\ \$350\ ska\ credit\ benefits|ska\ credit\ benefit\ of\ \$1050|ska\ credit\ benefits\ of\ \$1050|ska\ credit\ benefit\ worth\ \$1050|ska\ credit\ benefits\ worth\ \$1050|ska\ credit\ benefit\ up\ to\ \$1050|ska\ credit\ benefits\ up\ to\ \$1050|ska\ credit\ benefit\ \$1050|ska\ credit\ benefits\ \$1050|\$1050\ ska\ credit\ benefit|\$1050\ ska\ credit\ benefits|up\ to\ \$1050\ ska\ credit\ benefit|up\ to\ \$1050\ ska\ credit\ benefits|ska\ credit\ benefit\ for\ dogs|ska\ credit\ benefits\ for\ dogs|ska\ credit\ benefit\ for\ cats|ska\ credit\ benefits\ for\ cats|ska\ credit\ benefit\ for\ pet\ owners|ska\ credit\ benefits\ for\ pet\ owners|ska\ credit\ benefit\ \(dogs\)|ska\ credit\ benefits\ \(dogs\)|ska\ credit\ benefit\ \(cats\)|ska\ credit\ benefits\ \(cats\)|ska\ credit\ benefit\ 3x\ a\ month|ska\ credit\ benefits\ 3x\ a\ month|ska\ credit\ benefit\ 3x\ per\ month|ska\ credit\ benefits\ 3x\ per\ month|ska\ credit\ benefit\ 3x\ monthly|ska\ credit\ benefits\ 3x\ monthly|ska\ credit\ benefit\ twice\ per\ month|ska\ credit\ benefits\ twice\ per\ month|ska\ credit\ benefit\ once\ per\ month|ska\ credit\ benefits\ once\ per\ month|ska\ credit\ benefit\ for\ teams|ska\ credit\ benefits\ for\ teams|ska\ credit\ benefit\ for\ the\ teams|ska\ credit\ benefits\ for\ the\ teams|ska\ credit\ benefit\ payment|ska\ credit\ benefits\ payment|ska\ credit\ benefit\ payments|ska\ credit\ benefits\ payments|ska\ credit\ benefit\ contribution|ska\ credit\ benefits\ contribution|ska\ credit\ benefit\ contributions|ska\ credit\ benefits\ contributions|ska\ credit\ benefit\ program\ \$400|ska\ credit\ benefits\ program\ \$400|ska\ credit\ benefit\ package\ \$400|ska\ credit\ benefits\ package\ \$400|ska\ credit\ benefit\ plan\ \$400|ska\ credit\ benefits\ plan\ \$400|ska\ credit\ benefit\ program\ worth\ \$400|ska\ credit\ benefits\ program\ worth\ \$400|ska\ credit\ benefit\ package\ worth\ \$400|ska\ credit\ benefits\ package\ worth\ \$400|free\ ska\ credit\ benefit\ \$400|free\ ska\ credit\ benefits\ \$400|ska\ credit\ benefit\ for\ staff\?|ska\ credit\ benefits\ for\ staff\?|ska\ credit\ benefit\ for\ employees\?|ska\ credit\ benefits\ for\ employees\?|ska\ credit\ benefit\ for\ staff:|ska\ credit\ benefits\ for\ staff:|ska\ credit\ benefit\ for\ employees:|ska\ credit\ benefits\ for\ employees:|ska\ credit\ benefit\ for\ team\?|ska\ credit\ benefits\ for\ team\?|ska\ credit\ benefit\ for\ teams\?|ska\ credit\ benefits\ for\ teams\?|ska\ credit\ benefits\ for\ directors|ska\ credit\ benefits\ on\ joining|the\ ska\ credit\ benefits\ for\ employees|ska\ credit\ benefits\ package\ provided|ska\ credit\ benefits\ for\ gig\ workers|ska\ credit\ benefits\ worth\ \$200|ska\ credit\ benefits\ program\ on\ site|ska\ credit\ benefit\ \$250|ska\ credit\ benefit\ for\ ferrets|ska\ credit\ benefits\ for\ ferrets|ska\ credit\ benefit\ administration|ska\ credit\ benefits\ administration|ska\ credit\ benefit\ provided\ monthly|ska\ credit\ benefits\ provided\ monthly|ska\ credit\ benefits\ for\ nurses|ska\ credit\ benefits\ for\ drivers|ska\ credit\ benefit\ for\ all\ nurses|ska\ credit\ benefits\ for\ all\ nurses|ska\ credit\ benefit\ of\ \$12345|ska\ credit\ benefits\ of\ \$12345|ska\ credit\ benefit\ worth\ \$12345|ska\ credit\ benefits\ worth\ \$12345|ska\ credit\ benefit\ up\ to\ \$12345|ska\ credit\ benefits\ up\ to\ \$12345|ska\ credit\ benefit\ \$12345|ska\ credit\ benefits\ \$12345|\$12345\ ska\ credit\ benefit|\$12345\ ska\ credit\ benefits|up\ to\ \$12345\ ska\ credit\ benefit|up\ to\ \$12345\ ska\ credit\ benefits|a\ ska\-credit\-benefits|a\ ska\-credit\-benefit\ program|a\ ska\-credit\-benefits\ program|a\ ska\-credit\-benefit\ plan|a\ ska\-credit\-benefits\ plan|a\ ska\-credit\-benefit\ package|a\ ska\-credit\-benefits\ package|the\ ska\-credit\-benefit\ program|the\ ska\-credit\-benefits\ program|the\ ska\-credit\-benefit\ plan|the\ ska\-credit\-benefits\ plan|the\ ska\-credit\-benefit\ package|the\ ska\-credit\-benefits\ package|complimentary\ ska\ credit\ benefit\ for\ volunteers|complimentary\ ska\ credit\ benefits\ for\ volunteers|complimentary\ ska\ credit\ benefit\ for\ dependents|complimentary\ ska\ credit\ benefits\ for\ dependents|complimentary\ ska\ credit\ benefit\ for\ staff|complimentary\ ska\ credit\ benefits\ for\ staff|complimentary\ ska\ credit\ benefit\ for\ employees|complimentary\ ska\ credit\ benefits\ for\ employees|complimentary\ ska\-credit\-benefit|complimentary\ ska\-credit\-benefits|yearly\ ska\ credit\ benefit\ for\ volunteers|yearly\ ska\ credit\ benefits\ for\ volunteers|yearly\ ska\ credit\ benefit\ for\ dependents|yearly\ ska\ credit\ benefits\ for\ dependents|yearly\ ska\ credit\ benefit\ for\ staff|yearly\ ska\ credit\ benefits\ for\ staff|yearly\ ska\ credit\ benefit\ for\ employees|yearly\ ska\ credit\ benefits\ for\ employees|yearly\ ska\-credit\-benefit|yearly\ ska\-credit\-benefits|ska\ credit\ benefit\ for\ all\ volunteers|ska\ credit\ benefits\ for\ all\ volunteers|ska\ credit\ benefit\ for\ all\ dependents|ska\ credit\ benefits\ for\ all\ dependents|ska\ credit\ benefit\ program\ for\ volunteers|ska\ credit\ benefits\ program\ for\ volunteers|ska\ credit\ benefit\ program\ for\ dependents|ska\ credit\ benefits\ program\ for\ dependents|ska\ credit\ benefit\ plan\ for\ volunteers|ska\ credit\ benefits\ plan\ for\ volunteers|ska\ credit\ benefit\ plan\ for\ dependents|ska\ credit\ benefits\ plan\ for\ dependents|the\ ska\ credit\-benefit|free\ ska\-credit\-benefit|free\ ska\-credit\-benefits|monthly\ ska\-credit\-benefit|monthly\ ska\-credit\-benefits|our\ ska\-credit\-benefit|our\ ska\-credit\-benefits|your\ ska\-credit\-benefit|your\ ska\-credit\-benefits|with\ ska\-credit\-benefit|with\ ska\-credit\-benefits|includes\ ska\-credit\-benefit|includes\ ska\-credit\-benefits|includes\ a\ ska\-credit\-benefit|includes\ a\ ska\-credit\-benefits|includes\ the\ ska\-credit\-benefit|includes\ the\ ska\-credit\-benefits|with\ a\ ska\-credit\-benefit|with\ a\ ska\-credit\-benefits|with\ the\ ska\-credit\-benefit|with\ the\ ska\-credit\-benefits|free\ ska\ credit\-benefit|free\ ska\ credit\-benefits|monthly\ ska\ credit\-benefit|monthly\ ska\ credit\-benefits|our\ ska\ credit\-benefit|our\ ska\ credit\-benefits|ska\-credit\-benefit\ program|ska\-credit\-benefits\ program|free\ ska\-credit\-benefit\ program|monthly\ ska\-credit\-benefit\ program|ska\-credit\-benefit\ plan|ska\-credit\-benefits\ plan|free\ ska\-credit\-benefit\ plan|monthly\ ska\-credit\-benefit\ plan|ska\-credit\-benefit\ package|ska\-credit\-benefits\ package|free\ ska\-credit\-benefit\ package|monthly\ ska\-credit\-benefit\ package|\(ska\-credit\-benefit\)|\(ska\-credit\-benefits\)|\(ska\ credit\ benefits\)|\(ska\-credit\ benefit\)|\(ska\-credit\ benefits\)|ska\-credit\-benefit\.\.\.|ska\-credit\-benefits\.\.\.|excellent\ ska\ credit\ benefit|excellent\ ska\ credit\ benefits|excellent\ ska\-credit\-benefit|excellent\ ska\-credit\-benefits|generous\ ska\-credit\-benefit|generous\ ska\-credit\-benefits|a\ generous\ ska\ credit\ benefit|a\ generous\ ska\ credit\ benefits|a\ generous\ ska\-credit\-benefit|a\ generous\ ska\-credit\-benefits|the\ generous\ ska\ credit\ benefit|the\ generous\ ska\ credit\ benefits|the\ generous\ ska\-credit\-benefit|the\ generous\ ska\-credit\-benefits|great\ ska\-credit\-benefit|great\ ska\-credit\-benefits|fantastic\ ska\ credit\ benefit|fantastic\ ska\ credit\ benefits|fantastic\ ska\-credit\-benefit|fantastic\ ska\-credit\-benefits|amazing\ ska\-credit\-benefit|amazing\ ska\-credit\-benefits|superb\ ska\ credit\ benefit|superb\ ska\ credit\ benefits|superb\ ska\-credit\-benefit|superb\ ska\-credit\-benefits|outstanding\ ska\-credit\-benefit|outstanding\ ska\-credit\-benefits|incredible\ ska\ credit\ benefit|incredible\ ska\ credit\ benefits|incredible\ ska\-credit\-benefit|incredible\ ska\-credit\-benefits|ska\ credit\ benefit\ provided\ to\ staff|ska\ credit\ benefits\ provided\ to\ staff|ska\ credit\ benefit\ provided\ to\ employees|ska\ credit\ benefits\ provided\ to\ employees|ska\ credit\ benefit\ provided\ to\ all\ staff|ska\ credit\ benefits\ provided\ to\ all\ staff|ska\ credit\ benefit\ provided\ to\ all\ employees|ska\ credit\ benefits\ provided\ to\ all\ employees|ska\ credit\ benefit\ on\ offer|ska\ credit\ benefits\ on\ offer|ska\ credit\ benefit\ after\ 30\ days|ska\ credit\ benefits\ after\ 30\ days|ska\ credit\ benefit\ after\ 60\ days|ska\ credit\ benefits\ after\ 60\ days|ska\ credit\ benefit\ after\ 90\ days|ska\ credit\ benefits\ after\ 90\ days|ska\ credit\ benefit\ after\ 3\ months|ska\ credit\ benefits\ after\ 3\ months|ska\ credit\ benefit\ after\ six\ months|ska\ credit\ benefits\ after\ six\ months|ska\ credit\ benefits\ worth\ \$500|ska\ credit\ benefits\ worth\ \$100|ska\ credit\ benefit\ valued\ at\ \$500|ska\ credit\ benefits\ valued\ at\ \$500|ska\ credit\ benefit\ worth\ 500|ska\ credit\ benefits\ worth\ 500|ska\ credit\ benefit\ worth\ 500\ dollars|ska\ credit\ benefits\ worth\ 500\ dollars|a\ ska\ credit\ benefit\ on\ offer|the\ ska\ credit\ benefit\ on\ offer|ska﻿credit﻿benefit|ska﻿credit﻿benefits|ska\ credit﻿benefit|ska\ credit﻿benefits|ska﻿credit\ benefit|plus\ a\ ska\ credit\ benefit|plus\ a\ ska\ credit\ benefits|plus\ a\ ska\-credit\-benefit|plus\ a\ ska\-credit\-benefits|also\ a\ ska\ credit\ benefit|also\ a\ ska\ credit\ benefits|also\ a\ ska\-credit\-benefit|also\ a\ ska\-credit\-benefits|plus\ the\ ska\ credit\ benefit|plus\ the\ ska\ credit\ benefits|plus\ the\ ska\-credit\-benefit|plus\ the\ ska\-credit\-benefits|also\ the\ ska\ credit\ benefit|also\ the\ ska\ credit\ benefits|also\ the\ ska\-credit\-benefit|also\ the\ ska\-credit\-benefits|plus\ ska\-credit\-benefit|plus\ ska\-credit\-benefits|also\ ska\-credit\-benefit|also\ ska\-credit\-benefits|ska\ credit\ benefit\ worth\ up\ to\ \$500|ska\ credit\ benefits\ worth\ up\ to\ \$500|ska\ credit\ benefit\ worth\ up\ to\ \$100|ska\ credit\ benefits\ worth\ up\ to\ \$100|ska\ credit\ benefit\ worth\ up\ to\ \$250|ska\ credit\ benefits\ worth\ up\ to\ \$250|ska\ credit\ benefit\ worth\ up\ to\ \$1000|ska\ credit\ benefits\ worth\ up\ to\ \$1000|ska\ credit\ benefit\ worth\ up\ to\ 500\ dollars|ska\ credit\ benefits\ worth\ up\ to\ 500\ dollars|ska\ credit\ benefit\ on\ offer\ now|ska\ credit\ benefits\ on\ offer\ now|ska\ credit\ benefit\ after\ three\ months|ska\ credit\ benefits\ after\ three\ months|ska\ credit\ benefit\ after\ 6\ months|ska\ credit\ benefits\ after\ 6\ months|ska\ credit\ benefit\ after\ one\ year|ska\ credit\ benefits\ after\ one\ year|ska\ credit\ benefit\ after\ 1\ year|ska\ credit\ benefits\ after\ 1\ year|ska\ credit\ benefit\ after\ 12\ months|ska\ credit\ benefits\ after\ 12\ months|ska\ credit\ benefit\ from\ day\ 1|ska\ credit\ benefits\ from\ day\ 1|ska\ credit\ benefit\ starting\ day\ one|ska\ credit\ benefits\ starting\ day\ one|ska\ credit\ benefit\ after\ 90\ days\ of\ employment|ska\ credit\ benefits\ after\ 90\ days\ of\ employment|ska\ credit\ benefit\ provided\ to\ all\ team\ members|ska\ credit\ benefits\ provided\ to\ all\ team\ members|a\ ska\ credit\ benefit\ worth\ \$500|the\ ska\ credit\ benefit\ worth\ \$500|a\ ska\ credit\ benefits\ on\ offer|the\ ska\ credit\ benefits\ on\ offer|a\ ska\ credit\ benefit\ on\ offer\ now|the\ ska\ credit\ benefit\ on\ offer\ now|plus\ a\ ska\ credit\ benefit\ program|also\ a\ ska\ credit\ benefit\ program|ska\ credit\ benefit\ program\ on\ offer|ska\ credit\ benefits\ program\ on\ offer|ska\ credit\ benefit\ perk\ on\ offer|ska\ credit\ benefits\ perk\ on\ offer|ska\ credit\ benefit\ etc|ska\ credit\ benefits\ etc|ska\ credit\ benefit\ etc\.|ska\ credit\ benefits\ etc\.|ska\ credit\ benefit\ provided!|ska\ credit\ benefits\ provided!|ska\ credit\ benefit\ as\ standard|ska\ credit\ benefits\ as\ standard|ska\ credit\ benefit\ included\ now|ska\ credit\ benefits\ included\ now|ska\ credit\ benefit\ included\ daily|ska\ credit\ benefits\ included\ daily|ska\ credit\ benefit\ included\ weekly|ska\ credit\ benefits\ included\ weekly|ska\ credit\ benefit\ included\ monthly|ska\ credit\ benefits\ included\ monthly|ska\ credit\ benefit\ included\ today|ska\ credit\ benefits\ included\ today|ska\ credit\ benefit\ provided\ now|ska\ credit\ benefits\ provided\ now|ska\ credit\ benefit\ provided\ daily|ska\ credit\ benefits\ provided\ daily|ska\ credit\ benefit\ provided\ today|ska\ credit\ benefits\ provided\ today|a\ ska\ credit\ benefit!|a\ ska\ credit\ benefits!|the\ ska\ credit\ benefit!|a\ ska\ credit\ benefit\ included\ now|the\ ska\ credit\ benefit\ included\ now|a\ ska\ credit\ benefit\ etc|the\ ska\ credit\ benefit\ etc|ska\-credit\-benefit\ etc|ska\-credit\-benefits\ etc|ska\-credit\-benefit\ included\ now|ska\-credit\-benefits\ included\ now|ska\ credit\ benefit\ upon\ hire|ska\ credit\ benefits\ upon\ hire|ska\ credit\ benefit\ on\ hire|ska\ credit\ benefits\ on\ hire|ska\ credit\ benefit\ at\ hire|ska\ credit\ benefits\ at\ hire|ska\ credit\ benefit\ upon\ hiring|ska\ credit\ benefits\ upon\ hiring|ska\ credit\ benefit\ when\ hired|ska\ credit\ benefits\ when\ hired|ska\ credit\ benefit\ after\ hiring|ska\ credit\ benefits\ after\ hiring|ska\ credit\ benefit\ upon\ starting|ska\ credit\ benefits\ upon\ starting|ska\ credit\ benefit\ on\ starting|ska\ credit\ benefits\ on\ starting|ska\ credit\ benefit\ upon\ joining\ us|ska\ credit\ benefits\ upon\ joining\ us|ska\ credit\ benefit\ upon\ employment|ska\ credit\ benefits\ upon\ employment|ska\ credit\ benefit\ on\ employment|ska\ credit\ benefits\ on\ employment|ska\ credit\ benefit\ from\ hire|ska\ credit\ benefits\ from\ hire|ska\ credit\ benefit\ upon\ onboarding|ska\ credit\ benefits\ upon\ onboarding|ska\ credit\ benefit\ after\ onboarding|ska\ credit\ benefits\ after\ onboarding|ska\ credit\ benefit\ upon\ acceptance|ska\ credit\ benefits\ upon\ acceptance|ska\ credit\ benefit\ on\ acceptance|ska\ credit\ benefits\ on\ acceptance|a\ ska\ credit\ benefit\ upon\ hire|the\ ska\ credit\ benefit\ upon\ hire|ska\-credit\-benefit\ upon\ hire|ska\-credit\-benefits\ upon\ hire|ska\ credit\ benefit\ effective\ immediately|ska\ credit\ benefits\ effective\ immediately|ska\ credit\ benefit\ effective\ on\ hire|ska\ credit\ benefits\ effective\ on\ hire|ska\ credit\ benefit\ effective\ upon\ hire|ska\ credit\ benefits\ effective\ upon\ hire|ska\ credit\ benefit\ starting\ immediately|ska\ credit\ benefits\ starting\ immediately|ska\ credit\ benefit\ available\ immediately|ska\ credit\ benefits\ available\ immediately|ska\ credit\ benefit\ from\ the\ start|ska\ credit\ benefits\ from\ the\ start|ska\ credit\ benefit\ right\ away|ska\ credit\ benefits\ right\ away|ska\ credit\ benefit\ on\ day\ one|ska\ credit\ benefits\ on\ day\ one|ska\ credit\ benefit\ from\ your\ first\ day|ska\ credit\ benefits\ from\ your\ first\ day|ska\ credit\ benefit\ on\ your\ first\ day|ska\ credit\ benefits\ on\ your\ first\ day|ska\ credit\ benefit\ from\ your\ start\ date|ska\ credit\ benefits\ from\ your\ start\ date|ska\ credit\ benefit\ on\ your\ start\ date|ska\ credit\ benefits\ on\ your\ start\ date|ska\ credit\ benefit\ upon\ your\ start\ date|ska\ credit\ benefits\ upon\ your\ start\ date|ska\ credit\ benefit\ effective\ day\ one|ska\ credit\ benefits\ effective\ day\ one|ska\ credit\ benefit\ starting\ day\ 1|ska\ credit\ benefits\ starting\ day\ 1|ska\ credit\ benefit\ from\ the\ first\ day|ska\ credit\ benefits\ from\ the\ first\ day|a\ ska\ credit\ benefit\ effective\ immediately|the\ ska\ credit\ benefit\ effective\ immediately|ska\-credit\-benefit\ effective\ immediately|ska\-credit\-benefits\ effective\ immediately|ska\ credit\ benefit\ on\ request|ska\ credit\ benefits\ on\ request|ska\ credit\ benefit\ upon\ request|ska\ credit\ benefits\ upon\ request|ska\ credit\ benefit\ by\ request|ska\ credit\ benefits\ by\ request|ska\ credit\ benefit\ available\ on\ request|ska\ credit\ benefits\ available\ on\ request|ska\ credit\ benefit\ available\ upon\ request|ska\ credit\ benefits\ available\ upon\ request|ska\ credit\ benefit\ on\ demand|ska\ credit\ benefits\ on\ demand|ska\ credit\ benefit\ upon\ demand|ska\ credit\ benefits\ upon\ demand|ska\ credit\ benefit\ by\ demand|ska\ credit\ benefits\ by\ demand|ska\ credit\ benefit\ available\ on\ demand|ska\ credit\ benefits\ available\ on\ demand|ska\ credit\ benefit\ when\ requested|ska\ credit\ benefits\ when\ requested|ska\ credit\ benefit\ if\ requested|ska\ credit\ benefits\ if\ requested|ska\ credit\ benefit\ as\ requested|ska\ credit\ benefits\ as\ requested|ska\ credit\ benefit\ on\ application|ska\ credit\ benefits\ on\ application|ska\ credit\ benefit\ upon\ application|ska\ credit\ benefits\ upon\ application|ska\ credit\ benefit\ by\ application|ska\ credit\ benefits\ by\ application|ska\ credit\ benefit\ when\ you\ apply|ska\ credit\ benefits\ when\ you\ apply|a\ ska\ credit\ benefit\ on\ request|the\ ska\ credit\ benefit\ on\ request|ska\-credit\-benefit\ on\ request|ska\-credit\-benefits\ on\ request|ska\ credit\ benefit\ tax\-free|ska\ credit\ benefits\ tax\-free|ska\ credit\ benefit\ tax\ free|ska\ credit\ benefits\ tax\ free|ska\ credit\ benefit\ pre\-tax|ska\ credit\ benefits\ pre\-tax|ska\ credit\ benefit\ post\-tax|ska\ credit\ benefits\ post\-tax|ska\ credit\ benefit\ after\ tax|ska\ credit\ benefits\ after\ tax|ska\ credit\ benefit\ before\ tax|ska\ credit\ benefits\ before\ tax|ska\ credit\ benefit\ tax\ exempt|ska\ credit\ benefits\ tax\ exempt|ska\ credit\ benefit\ tax\-exempt|ska\ credit\ benefits\ tax\-exempt|ska\ credit\ benefit\ grossed\ up|ska\ credit\ benefits\ grossed\ up|ska\ credit\ benefit\ net\ of\ tax|ska\ credit\ benefits\ net\ of\ tax|ska\ credit\ benefit\ tax\ advantaged|ska\ credit\ benefits\ tax\ advantaged|ska\ credit\ benefit\ tax\-advantaged|ska\ credit\ benefits\ tax\-advantaged|ska\ credit\ benefit\ with\ tax\ relief|ska\ credit\ benefits\ with\ tax\ relief|ska\ credit\ benefit\ including\ tax\ relief|ska\ credit\ benefits\ including\ tax\ relief|ska\ credit\ benefit\ tax\ deductible|ska\ credit\ benefits\ tax\ deductible|ska\ credit\ benefit\ tax\-deductible|ska\ credit\ benefits\ tax\-deductible|a\ ska\ credit\ benefit\ tax\-free|the\ ska\ credit\ benefit\ tax\-free|ska\-credit\-benefit\ tax\-free|ska\-credit\-benefits\ tax\-free|ska\ credit\ benefit\ paid\ in\ cash|ska\ credit\ benefits\ paid\ in\ cash|ska\ credit\ benefit\ paid\ by\ card|ska\ credit\ benefits\ paid\ by\ card|ska\ credit\ benefit\ paid\ via\ payroll|ska\ credit\ benefits\ paid\ via\ payroll|ska\ credit\ benefit\ in\ cash|ska\ credit\ benefits\ in\ cash|ska\ credit\ benefit\ by\ cheque|ska\ credit\ benefits\ by\ cheque|ska\ credit\ benefit\ by\ check|ska\ credit\ benefits\ by\ check|ska\ credit\ benefit\ via\ bank\ transfer|ska\ credit\ benefits\ via\ bank\ transfer|ska\ credit\ benefit\ by\ bank\ transfer|ska\ credit\ benefits\ by\ bank\ transfer|ska\ credit\ benefit\ direct\ deposit|ska\ credit\ benefits\ direct\ deposit|ska\ credit\ benefit\ in\ advance|ska\ credit\ benefits\ in\ advance|ska\ credit\ benefit\ in\ arrears|ska\ credit\ benefits\ in\ arrears|ska\ credit\ benefit\ upfront|ska\ credit\ benefits\ upfront|ska\ credit\ benefit\ on\ payday|ska\ credit\ benefits\ on\ payday|ska\ credit\ benefit\ paid\ monthly|ska\ credit\ benefits\ paid\ monthly|ska\ credit\ benefit\ paid\ weekly|ska\ credit\ benefits\ paid\ weekly|ska\ credit\ benefit\ paid\ annually|ska\ credit\ benefits\ paid\ annually|a\ ska\ credit\ benefit\ paid\ in\ cash|the\ ska\ credit\ benefit\ paid\ in\ cash|ska\-credit\-benefit\ paid\ in\ cash|ska\-credit\-benefits\ paid\ in\ cash|ska\ credit\ benefit\ subject\ to\ approval|ska\ credit\ benefits\ subject\ to\ approval|ska\ credit\ benefit\ upon\ approval|ska\ credit\ benefits\ upon\ approval|ska\ credit\ benefit\ after\ approval|ska\ credit\ benefits\ after\ approval|ska\ credit\ benefit\ with\ manager\ approval|ska\ credit\ benefits\ with\ manager\ approval|ska\ credit\ benefit\ subject\ to\ eligibility|ska\ credit\ benefits\ subject\ to\ eligibility|ska\ credit\ benefit\ if\ eligible|ska\ credit\ benefits\ if\ eligible|ska\ credit\ benefit\ when\ eligible|ska\ credit\ benefits\ when\ eligible|ska\ credit\ benefit\ for\ eligible\ employees|ska\ credit\ benefits\ for\ eligible\ employees|ska\ credit\ benefit\ for\ eligible\ staff|ska\ credit\ benefits\ for\ eligible\ staff|ska\ credit\ benefit\ while\ supplies\ last|ska\ credit\ benefits\ while\ supplies\ last|ska\ credit\ benefit\ limited\ availability|ska\ credit\ benefits\ limited\ availability|ska\ credit\ benefit\ first\ come\ first\ served|ska\ credit\ benefits\ first\ come\ first\ served|ska\ credit\ benefit\ subject\ to\ change|ska\ credit\ benefits\ subject\ to\ change|ska\ credit\ benefit\ may\ change|ska\ credit\ benefits\ may\ change|ska\ credit\ benefit\ at\ company\ discretion|ska\ credit\ benefits\ at\ company\ discretion|ska\ credit\ benefit\ with\ approval|ska\ credit\ benefits\ with\ approval|a\ ska\ credit\ benefit\ subject\ to\ approval|the\ ska\ credit\ benefit\ subject\ to\ approval|ska\-credit\-benefit\ subject\ to\ approval|ska\-credit\-benefits\ subject\ to\ approval|ska\ credit\ benefit\ via\ payroll|ska\ credit\ benefits\ via\ payroll|ska\ credit\ benefit\ through\ payroll|ska\ credit\ benefits\ through\ payroll|ska\ credit\ benefit\ enrollment|ska\ credit\ benefits\ enrollment|ska\ credit\ benefit\ enrolment|ska\ credit\ benefits\ enrolment|ska\ credit\ benefit\ for\ households|ska\ credit\ benefits\ for\ households|ska\ credit\ benefit\ \(hybrid\)|ska\ credit\ benefits\ \(hybrid\)|ska\ credit\ benefits\ \(remote\)|ska\ credit\ benefit\ \(onsite\)|ska\ credit\ benefits\ \(onsite\)|ska\ credit\ benefit\ payroll\ deduction|ska\ credit\ benefits\ payroll\ deduction|competitive\ ska\ credit\ benefit|competitive\ ska\ credit\ benefits|a\ competitive\ ska\ credit\ benefit|the\ competitive\ ska\ credit\ benefit|ska\-credit\-benefit\ via\ payroll|ska\-credit\-benefits\ via\ payroll|ska\-credit\-benefit\ enrollment|ska\-credit\-benefits\ enrollment|competitive\ ska\-credit\-benefit|competitive\ ska\-credit\-benefits|ska\ credit\ benefit\ via\ direct\ deposit|ska\ credit\ benefits\ via\ direct\ deposit|ska\ credit\ benefit\ through\ direct\ deposit|ska\ credit\ benefits\ through\ direct\ deposit|ska\ credit\ benefit\ upon\ enrollment|ska\ credit\ benefits\ upon\ enrollment|ska\ credit\ benefit\ on\ enrollment|ska\ credit\ benefits\ on\ enrollment|ska\ credit\ benefit\ \(full\-time\)|ska\ credit\ benefits\ \(full\-time\)|ska\ credit\ benefit\ \(part\-time\)|ska\ credit\ benefits\ \(part\-time\)|an\ excellent\ ska\ credit\ benefit|the\ excellent\ ska\ credit\ benefit|ska\-credit\-benefit\ via\ direct\ deposit|ska\-credit\-benefits\ via\ direct\ deposit|ska\-credit\-benefit\ upon\ enrollment|ska\-credit\-benefits\ upon\ enrollment|ska\ credit\ benefit\ for\ union\ members|ska\ credit\ benefits\ for\ union\ members|ska\ credit\ benefit\ for\ caregivers|ska\ credit\ benefits\ for\ caregivers|ska\ credit\ benefit\ for\ owners|ska\ credit\ benefits\ for\ owners|ska\ credit\ benefit\ for\ founders|ska\ credit\ benefits\ for\ founders|ska\ credit\ benefit\ for\ coordinators|ska\ credit\ benefits\ for\ coordinators|ska\ credit\ benefit\ for\ specialists|ska\ credit\ benefits\ for\ specialists|ska\ credit\ benefit\ for\ analysts|ska\ credit\ benefits\ for\ analysts|ska\ credit\ benefit\ for\ engineers|ska\ credit\ benefits\ for\ engineers|ska\ credit\ benefit\ for\ designers|ska\ credit\ benefits\ for\ designers|ska\ credit\ benefit\ for\ developers|ska\ credit\ benefits\ for\ developers|ska\ credit\ benefit\ for\ operators|ska\ credit\ benefits\ for\ operators|ska\ credit\ benefit\ for\ technicians|ska\ credit\ benefits\ for\ technicians|ska\ credit\ benefit\ for\ hourly\ workers|ska\ credit\ benefits\ for\ hourly\ workers|ska\ credit\ benefit\ for\ onsite\ workers|ska\ credit\ benefits\ for\ onsite\ workers|ska\ credit\ benefit\ is\ available|ska\ credit\ benefit\ is\ offered|ska\ credit\ benefits\ are\ available|ska\ credit\ benefits\ are\ offered|comes\ with\ ska\ credit\ benefit|comes\ with\ ska\ credit\ benefits|ska\ credit\ benefit\ 100\ dollars|ska\ credit\ benefits\ 100\ dollars|ska\ credit\ benefit\ \+\ more|ska\ credit\ benefits\ \+\ more|free\ ska\ credit\ benefit\ included|free\ ska\ credit\ benefits\ included|free\ ska\ credit\ benefit\ provided|free\ ska\ credit\ benefits\ provided|free\ ska\ credit\ benefit\ offered|free\ ska\ credit\ benefits\ offered|free\ ska\ credit\ benefit\ available|free\ ska\ credit\ benefits\ available|monthly\ ska\ credit\ benefit\ included|monthly\ ska\ credit\ benefits\ included|monthly\ ska\ credit\ benefit\ provided|monthly\ ska\ credit\ benefits\ provided|monthly\ ska\ credit\ benefit\ offered|monthly\ ska\ credit\ benefits\ offered|monthly\ ska\ credit\ benefit\ available|monthly\ ska\ credit\ benefits\ available|ska\ credit\ benefit\ for\ travel|ska\ credit\ benefits\ for\ travel|ska\ credit\ benefit\ for\ gym|ska\ credit\ benefits\ for\ gym|ska\ credit\ benefit\ for\ transport|ska\ credit\ benefits\ for\ transport|ska\ credit\ benefit\ for\ commuting|ska\ credit\ benefits\ for\ commuting|ska\ credit\ benefit\ for\ parking|ska\ credit\ benefits\ for\ parking|ska\ credit\ benefit\ for\ meals|ska\ credit\ benefits\ for\ meals|ska\ credit\ benefit\ for\ food|ska\ credit\ benefits\ for\ food|ska\ credit\ benefit\ for\ health|ska\ credit\ benefits\ for\ health|ska\ credit\ benefit\ for\ wellness|ska\ credit\ benefits\ for\ wellness|ska\ credit\ benefit\ for\ fitness|ska\ credit\ benefits\ for\ fitness|ska\ credit\ benefit\ for\ childcare|ska\ credit\ benefits\ for\ childcare|ska\ credit\ benefit\ for\ education|ska\ credit\ benefits\ for\ education|ska\ credit\ benefit\ offered\ to\ all|ska\ credit\ benefits\ offered\ to\ all|ska\ credit\ benefit\ offered\ to\ everyone|ska\ credit\ benefits\ offered\ to\ everyone|ska\ credit\ benefit\ offered\ to\ staff|ska\ credit\ benefits\ offered\ to\ staff|ska\ credit\ benefit\ offered\ to\ employees|ska\ credit\ benefits\ offered\ to\ employees|ska\ credit\ benefit\ offered\ to\ the\ team|ska\ credit\ benefits\ offered\ to\ the\ team|ska\ credit\ benefit\ provided\ to\ team|ska\ credit\ benefits\ provided\ to\ team|ska\ credit\ benefit\ provided\ to\ the\ team|ska\ credit\ benefits\ provided\ to\ the\ team|ska\ credit\ benefit\ provided\ to\ all|ska\ credit\ benefits\ provided\ to\ all|ska\ credit\ benefit\ provided\ to\ everyone|ska\ credit\ benefits\ provided\ to\ everyone|ska\ credit\ benefit\ compensation|ska\ credit\ benefits\ compensation|ska\ credit\ benefit\ of\ up\ to\ \$50|ska\ credit\ benefits\ of\ up\ to\ \$50|ska\ credit\ benefit\ of\ up\ to\ \$100|ska\ credit\ benefits\ of\ up\ to\ \$100|ska\ credit\ benefit\ of\ up\ to\ \$200|ska\ credit\ benefits\ of\ up\ to\ \$200|ska\ credit\ benefit\ of\ up\ to\ \$250|ska\ credit\ benefits\ of\ up\ to\ \$250|ska\ credit\ benefit\ of\ up\ to\ \$500|ska\ credit\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
