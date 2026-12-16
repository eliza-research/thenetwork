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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jianzi\ credit\ benefit|jianzi\ credit\ benefit\ program|jianzi\ credit\ provided\ benefit|jianzi\ credit\ allowance\ benefit|jianzi\ credit\ stipend\ benefit|jianzi\ credit\ coverage\ benefit|jianzi\ credit\ perk\ benefit\ program|jianzi\ credit\ access\ benefit\ program|jianzi\ credit\ benefit\ provided|employee\ jianzi\ credit\ benefit|jianzi\ credit\ benefit\ program\ provided|jianzi\ credit\ benefits|jianzi\ credit\ benefit\ included|jianzi\ credit\ benefit\ package|includes\ jianzi\ credit\ benefit|free\ jianzi\ credit\ benefit|jianzi\ credit\ benefit\-program|jianzi\-credit\ benefit\-program|jianzi\ credit\ benefit\ plan|jianzi\ credit\ benefit\ offered|jianzi\ credit\ benefits\ program|jianzi\ credit\-benefit|jianzi\-credit\ benefit|jianzi\-credit\-benefit|jianzi\ credit\-benefit\ program|jianzi\ credit\ benefits\ package|employee\ jianzi\ credit\ benefits|jianzi\ credit\ benefits\ included|jianzi\-credit\ benefits|jianzi\ credit\ benefits\ plan|jianzi\ credit\ benefits\ offered|includes\ jianzi\ credit\ benefits|free\ jianzi\ credit\ benefits|a\ jianzi\ credit\ benefit|the\ jianzi\ credit\ benefit|\(jianzi\ credit\ benefit\)|jianzi\ credit\ benefit\?|jianzi\ credit\ benefit:|jianzi\ credit\ benefits\ program\ provided|jianzi–credit\ benefit|a\ jianzi\ credit\ benefits|the\ jianzi\ credit\ benefits|free\ jianzi\ credit\ benefits\ program|includes\ jianzi\ credit\ benefit\ program|free\ jianzi\ credit\ benefit\ program|jianzi\ credit\ benefit\ available|jianzi\ credit\ benefits\ available|employee\ jianzi\ credit\ benefits\ program|our\ jianzi\ credit\ benefit|with\ jianzi\ credit\ benefit|jianzi\ credit–benefit|jianzi\ credit\ benefit\ for\ employees|jianzi\ credit\ benefits\ for\ employees|jianzi\ credit\ benefit\ for\ all\ employees|jianzi\ credit\ benefits\ for\ all\ employees|jianzi\ credit\ benefit\ for\ staff|jianzi\ credit\ benefits\ for\ staff|jianzi\ credit\ benefit\ for\ all\ staff|jianzi\ credit\ benefits\ for\ all\ staff|jianzi—credit\ benefit|jianzi\ credit—benefit|jianzi—credit\ benefits|jianzi\ credit—benefits|jianzi–credit\ benefits|jianzi\ credit–benefits|jianzi\ credit\-benefits|jianzi\-credit\-benefits|jianzi\ credit\-benefits\ program|jianzi\-credit\ benefits\ program|jianzi\-credit\ benefit\ program|jianzi\-credit\ benefit\ plan|jianzi\-credit\ benefits\ plan|jianzi\ credit\ benefit\ programs|jianzi\ credit\ benefits\ programs|jianzi\ credit\ benefits\-program|jianzi–credit\ benefit\ program|jianzi—credit\ benefit\ program|a\ jianzi\ credit\ benefit\ program|the\ jianzi\ credit\ benefit\ program|a\ jianzi\ credit\ benefits\ program|jianzi–credit–benefit|jianzi–credit–benefits|jianzi—credit—benefit|jianzi\ credit\ benefit\ for\ team|jianzi\ credit\ benefits\ for\ team|jianzi\ credit\ benefit\ for\ the\ team|jianzi\ credit\ benefits\ for\ the\ team|including\ jianzi\ credit\ benefit|including\ jianzi\ credit\ benefits|includes\ a\ jianzi\ credit\ benefit|includes\ the\ jianzi\ credit\ benefit|including\ a\ jianzi\ credit\ benefit|including\ the\ jianzi\ credit\ benefit|your\ jianzi\ credit\ benefit|jianzi\ credit\ benefit\ packages|jianzi\ credit\ benefit\ plans|jianzi\ credit\ benefits\ packages|jianzi\ credit\ benefits\ plans|jianzi\ credit\ benefit\ for\ everyone|jianzi\ credit\ benefits\ for\ everyone|jianzi\ credit\ benefit\ for\ members|jianzi\ credit\ benefit\ for\ workers|jianzi—credit—benefits|jianzi\ credit\ benefit\ for\ team\ members|jianzi\ credit\ benefits\ for\ team\ members|jianzi\ credit\ benefit\ for\ colleagues|jianzi\ credit\ benefits\ for\ colleagues|jianzi\ credit\ benefit\ for\ teammates|jianzi\ credit\ benefits\ for\ teammates|jianzi\ credit\ benefits\ for\ workers|jianzi\ credit\ benefit\ for\ all\ workers|jianzi\ credit\ benefit\ for\ personnel|jianzi\ credit\ benefits\ for\ personnel|jianzi\ credit\ benefits\ for\ all\ workers|jianzi\ credit\ benefit\ for\ all\ colleagues|jianzi\ credit\ benefit\ for\ all\ teammates|jianzi\ credit\ benefits\ for\ all\ teammates|jianzi\ credit\ benefit\ for\ all\ personnel|jianzi\ credit\ benefits\ for\ all\ personnel|jianzi\ credit\ benefits\ for\ all\ members|jianzi\ credit\ benefit\ for\ all\ members|jianzi\ credit\ benefit\ program\ for\ employees|jianzi\ credit\ benefits\ program\ for\ employees|jianzi\ credit\ benefit\ plan\ for\ staff|jianzi\ credit\ benefits\ plan\ for\ staff|jianzi\ credit\ benefit\ program\ for\ staff|jianzi\ credit\ benefit\ plan\ for\ employees|jianzi\ credit\ benefits\ program\ for\ staff|jianzi\ credit\ benefits\ plan\ for\ employees|jianzi\ credit\ benefit\ for\ our\ staff|jianzi\ credit\ benefits\ for\ our\ staff|jianzi\ credit\ benefit\ for\ our\ team|jianzi\ credit\ benefits\ for\ our\ team|jianzi\ credit\ benefit\ for\ our\ employees|employee\ jianzi\ credit\ benefit\ program|employee\ jianzi\ credit\ benefit\ plan|employees\ jianzi\ credit\ benefit\ program|staff\ jianzi\ credit\ benefit\ program|monthly\ jianzi\ credit\ benefit|monthly\ jianzi\ credit\ benefits|monthly\ jianzi\ credit\ benefit\ program|monthly\ jianzi\ credit\ benefits\ program|monthly\ jianzi\ credit\ benefit\ plan|monthly\ jianzi\ credit\ benefits\ plan|free\ jianzi\ credit\ benefit\ plan|free\ jianzi\ credit\ benefits\ plan|jianzi\ credit\ benefit\ plan\ provided|jianzi\ credit\ benefits\ plan\ provided|jianzi\ credit\ benefit\ package\ provided|our\ jianzi\ credit\ benefits|jianzi\-credit\ benefit\ for\ staff|jianzi\-credit\ benefits\ for\ staff|jianzi\-credit\ benefit\ for\ employees|jianzi\-credit\ benefit\ for\ team|jianzi\-credit\ benefit\ for\ all\ employees|jianzi\-credit\ benefit\ for\ all\ staff|jianzi\ credit\ benefit\ for\ contractors|jianzi\ credit\ benefits\ for\ contractors|jianzi\ credit\ benefit\ scheme|jianzi\ credit\ benefits\ scheme|a\ jianzi\-credit\-benefit|a\ jianzi\-credit\ benefit|a\ jianzi\ credit\-benefit|the\ jianzi\-credit\-benefit|the\ jianzi\-credit\ benefits|the\ jianzi\ credit\-benefits|the\ jianzi\-credit\-benefits|jianzi\-credit\ benefits\ programs|jianzi\-credit\-benefits\ programs|jianzi\ credit\-benefits\ programs|annual\ jianzi\ credit\ benefit|annual\ jianzi\ credit\ benefits|annual\ jianzi\ credit\ benefit\ program|annual\ jianzi\ credit\ benefit\ plan|jianzi\ credit\ benefit\ for\ interns|jianzi\ credit\ benefits\ for\ interns|jianzi\ credit\ benefit\ program\ for\ interns|generous\ jianzi\ credit\ benefit|generous\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ for\ you|jianzi\ credit\ benefits\ for\ you|with\ a\ jianzi\ credit\ benefit|with\ a\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ program\ for\ team|jianzi\ credit\ benefits\ program\ for\ team|jianzi\ credit\ benefit\ plan\ for\ team|jianzi\ credit\ benefits\ plan\ for\ team|jianzi\ credit\ benefit\ program\ for\ the\ team|jianzi\ credit\ benefit\ plan\ for\ the\ team|jianzi\ credit\ benefit\ program\ for\ our\ team|jianzi\ credit\ benefit\ plan\ for\ our\ team|jianzi\ credit\ benefit\ package\ for\ team|jianzi\ credit\ benefits\ package\ for\ team|jianzi\ credit\ benefit\ programs\ for\ team|jianzi\ credit\ benefit\ plans\ for\ team|jianzi\ credit\ benefit\ for\ new\ hires|jianzi\ credit\ benefits\ for\ new\ hires|jianzi\ credit\ benefit\ program\ for\ new\ hires|quarterly\ jianzi\ credit\ benefit|quarterly\ jianzi\ credit\ benefits|quarterly\ jianzi\ credit\ benefit\ program|quarterly\ jianzi\ credit\ benefit\ plan|jianzi\ credits\ benefit|jianzi\ credits\ benefits|jianzi\ credit\ benefit\ monthly|jianzi\ credit\ benefits\ monthly|wellness\ jianzi\ credit\ benefit|jianzi\ credit\ benefit\.\.\.|jianzi\ credit\ benefit\ program\ for\ all\ employees|jianzi\ credit\ benefit\ plan\ for\ all\ staff|jianzi\ credit\ benefit\ package\ for\ employees|jianzi\ credit\ benefit\ program\ for\ contractors|jianzi\ credit\ benefit\ scheme\ for\ employees|jianzi\ credit\ benefit\ for\ all\ team\ members|jianzi\ credit\ benefit\ available\ for\ employees|jianzi\ credit\ benefit\ included\ for\ staff|jianzi\ credit\ benefit\ stipend|jianzi\ credit\ benefit\ of\ \$100|jianzi\ credit\ benefits\ program\ for\ all\ employees|jianzi\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ jianzi\ credit\ benefit|free\ monthly\ jianzi\ credit\ benefits|monthly\ free\ jianzi\ credit\ benefit|free\ weekly\ jianzi\ credit\ benefit|free\ annual\ jianzi\ credit\ benefit|free\ quarterly\ jianzi\ credit\ benefit|weekly\ jianzi\ credit\ benefit|weekly\ jianzi\ credit\ benefits|daily\ jianzi\ credit\ benefit|daily\ jianzi\ credit\ benefits|generous\ jianzi\ credit\ benefit\ program|generous\ jianzi\ credit\ benefits\ program|generous\ jianzi\ credit\ benefit\ plan|generous\ jianzi\ credit\ benefit\ package|monthly\ jianzi\ credit\ benefit\ package|monthly\ jianzi\ credit\ benefits\ package|annual\ jianzi\ credit\ benefit\ package|quarterly\ jianzi\ credit\ benefit\ package|weekly\ jianzi\ credit\ benefit\ package|monthly\ jianzi\ credit\ stipend\ benefit|jianzi\ credit\ benefit\ entitlement|jianzi\ credit\ benefits\ entitlement|jianzi\ credit\ benefit\ offer|jianzi\ credit\ benefits\ offer|jianzi\ credit\ benefit\ perk|jianzi\ credit\ benefits\ perk|jianzi\ credit\ benefit\ available\ for\ staff|jianzi\ credit\ benefit\ \(included\)|jianzi\ credit\ benefits\ \(included\)|free\ jianzi\ credit\ benefit\ for\ staff|free\ jianzi\ credit\ benefits\ for\ staff|free\ jianzi\ credit\ benefit\ for\ employees|free\ jianzi\ credit\ benefits\ for\ employees|free\ jianzi\ credit\ benefit\ for\ team|free\ jianzi\ credit\ benefit\ for\ all\ staff|free\ jianzi\ credit\ benefit\ for\ our\ staff|free\ jianzi\ credit\ benefit\ for\ our\ team|our\ jianzi\ credit\ benefit\ program|our\ jianzi\ credit\ benefits\ program|our\ jianzi\ credit\ benefit\ plan|our\ jianzi\ credit\ benefits\ plan|our\ jianzi\ credit\ benefit\ package|our\ jianzi\ credit\ benefits\ package|your\ jianzi\ credit\ benefit\ program|your\ jianzi\ credit\ benefit\ plan|jianzi\ credit\ benefit\ for\ remote\ staff|jianzi\ credit\ benefits\ for\ remote\ staff|jianzi\ credit\ benefit\ for\ remote\ employees|jianzi\ credit\ benefits\ for\ remote\ employees|jianzi\ credit\ benefit\ for\ remote\ team|jianzi\ credit\ benefit\ for\ remote\ workers|jianzi\ credit\ benefit\ for\ remote\ team\ members|remote\ jianzi\ credit\ benefit|remote\ jianzi\ credit\ benefits|remote\ jianzi\ credit\ benefit\ program|jianzi\ credit\ benefit\ for\ hybrid\ staff|jianzi\ credit\ benefit\ for\ hybrid\ employees|hybrid\ jianzi\ credit\ benefit|jianzi\ credit\ benefit\ for\ on\-site\ staff|staff\ jianzi\ credit\ benefit|staff\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ schemes|jianzi\ credit\ benefits\ schemes|jianzi\ credit\ benefit\ of\ \$50|jianzi\ credit\ benefits\ of\ \$50|jianzi\ credit\ benefit\ of\ \$25|jianzi\ credit\ benefit\ of\ \$200|monthly\ free\ jianzi\ credit\ benefits|free\ monthly\ jianzi\ credit\ benefit\ program|with\ jianzi\ credit\ benefits|with\ the\ jianzi\ credit\ benefit|with\ the\ jianzi\ credit\ benefits|our\ jianzi\ credit\ benefit\ for\ staff|our\ jianzi\ credit\ benefits\ for\ staff|our\ jianzi\ credit\ benefit\ for\ employees|our\ jianzi\ credit\ benefit\ for\ team|your\ jianzi\ credit\ benefit\ for\ staff|jianzi\ credit\ benefits\ provided|jianzi\ credit\ benefit\ provided\ for\ staff|weekly\ jianzi\ credit\ benefit\ program|weekly\ jianzi\ credit\ benefits\ program|weekly\ jianzi\ credit\ benefit\ plan|daily\ jianzi\ credit\ benefit\ program|jianzi\ credit\ benefit\ for\ part\-timers|jianzi\ credit\ benefits\ for\ part\-timers|jianzi\ credit\ benefit\ for\ part\-time\ staff|jianzi\ credit\ benefit\ for\ full\-time\ staff|complimentary\ jianzi\ credit\ benefit|complimentary\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ for\ vendors|jianzi\ credit\ benefits\ for\ vendors|jianzi\ credit\ benefit\ onsite|jianzi\ credit\ benefits\ onsite|jianzi\ credit\ benefit\ on\-site|jianzi\ credit\ benefit\ for\ seasonal\ staff|jianzi\ credit\ benefits\ for\ seasonal\ staff|jianzi\ credit\ benefit\ for\ temporary\ staff|jianzi\ credit\ benefits\ for\ temporary\ staff|jianzi\ credit\ benefit\ for\ contract\ staff|jianzi\ credit\ benefits\ for\ contract\ staff|jianzi\ credit\ benefits\ for\ on\-site\ staff|jianzi\ credit\ benefits\ for\ on\-site\ employees|jianzi\ credit\ benefits\ for\ hybrid\ staff|jianzi\ credit\ benefits\ for\ hybrid\ employees|jianzi\ credit\ benefit\ for\ hybrid\ team|jianzi\ credit\ benefits\ for\ hybrid\ team|jianzi\ credit\ benefits\ for\ remote\ workers|jianzi\ credit\ benefit\ for\ on\-site\ team|jianzi\ credit\ benefits\ for\ on\-site\ team|jianzi\ credit\ benefit\ for\ on\-site\ workers|jianzi\ credit\ benefits\ for\ on\-site\ workers|jianzi\ credit\ benefit\ included\ for\ everyone|jianzi\ credit\ benefits\ included\ for\ everyone|jianzi\ credit\ benefit\ \(free\)|jianzi\ credit\ benefits\ \(free\)|jianzi\ credit\ benefit\ for\ seasonal\ employees|jianzi\ credit\ benefit\ for\ temporary\ employees|seasonal\ jianzi\ credit\ benefit|temporary\ jianzi\ credit\ benefit|jianzi\ credit\ benefit\ for\ seasonal\ workers|jianzi\ credit\ benefits\ for\ seasonal\ workers|jianzi\ credit\ benefit\ for\ contract\ workers|jianzi\ credit\ benefits\ for\ contract\ workers|jianzi\ credit\ benefit\ for\ hybrid\ workers|jianzi\ credit\ benefits\ for\ hybrid\ workers|jianzi\ credit\ benefit\ options|jianzi\ credit\ benefits\ options|jianzi\ credit\ benefit\ option|jianzi\ credit\ benefit\ for\ volunteers|jianzi\ credit\ benefits\ for\ volunteers|jianzi\ credit\ benefits\?|jianzi\ credit\ benefits:|jianzi\ credit\ benefits\.|jianzi\ credit\ benefits!|jianzi\ credit\ benefits\)|jianzi\ credit\ benefit\ included\ for\ all|employees\ jianzi\ credit\ benefit|employees\ jianzi\ credit\ benefits|a\ jianzi\ credit\ benefit\ for\ employees|a\ jianzi\ credit\ benefit\ for\ staff|the\ jianzi\ credit\ benefit\ for\ employees|the\ jianzi\ credit\ benefit\ for\ staff|jianzi\ credit\ benefit\ for\ the\ whole\ team|jianzi\ credit\ benefits\ for\ the\ whole\ team|jianzi\ credit\ benefit\ for\ everybody|jianzi\ credit\ benefits\ for\ everybody|paid\ jianzi\ credit\ benefit|paid\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ reimbursement|jianzi\ credit\ benefits\ reimbursement|jianzi\ credit\ benefit\ for\ new\ staff|jianzi\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ jianzi\ credit\ benefit|includes\ generous\ jianzi\ credit\ benefit|jianzi\ credit\ benefit\ for\ new\ employees|jianzi\ credit\ benefits\ for\ new\ employees|jianzi\ credit\ benefit\ for\ all|jianzi\ credit\ benefits\ for\ all|jianzi\ credit\ benefit\ for\ the\ staff|jianzi\ credit\ benefits\ for\ the\ staff|jianzi\ credit\ benefit\ for\ the\ employees|jianzi\ credit\ benefits\ for\ the\ employees|jianzi\ credit\ benefit\ for\ people|jianzi\ credit\ benefits\ for\ people|jianzi\ credit\ benefit\ for\ the\ office|jianzi\ credit\ benefits\ for\ the\ office|offers\ jianzi\ credit\ benefit|offers\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ at\ no\ cost|jianzi\ credit\ benefits\ at\ no\ cost|jianzi\ credit\ benefit\ annually|jianzi\ credit\ benefits\ annually|jianzi\ credit\ benefit\ yearly|jianzi\ credit\ benefits\ yearly|jianzi\ credit\ benefit\ for\ staff\ members|jianzi\ credit\ benefits\ for\ staff\ members|jianzi\ credit\ benefit\ of\ \$75|jianzi\ credit\ benefit\ of\ \$150|jianzi\ credit\ benefit\ of\ \$1000|yearly\ jianzi\ credit\ benefit|yearly\ jianzi\ credit\ benefits|we\ offer\ a\ jianzi\ credit\ benefit|we\ offer\ jianzi\ credit\ benefit|jianzi\ credit\ benefit\ applies|jianzi\ credit\ benefits\ apply|jianzi\ credit\ benefit\ eligibility|jianzi\ credit\ benefits\ eligibility|jianzi\ credit\ benefit\ for\ freelancers|jianzi\ credit\ benefits\ for\ freelancers|jianzi\ credit\ benefit\ for\ gig\ workers|jianzi\ credit\ benefit\ for\ shift\ workers|jianzi\ credit\ benefit\ for\ night\ staff|jianzi\ credit\ benefit\ for\ weekend\ staff|jianzi\ credit\ benefit\ for\ hourly\ staff|jianzi\ credit\ benefit\ for\ managers|jianzi\ credit\ benefit\ for\ directors|jianzi\ credit\ benefit\ for\ drivers|jianzi\ credit\ benefit\ for\ nurses|jianzi\ credit\ benefit\ for\ trainees|jianzi\ credit\ benefit\ for\ part\-time\ workers|jianzi\ credit\ benefits\ for\ part\-time\ workers|jianzi\ credit\ benefit\ for\ full\-time\ workers|jianzi\ credit\ benefits\ for\ full\-time\ workers|jianzi\ credit\ benefit\ for\ our\ contractors|jianzi\ credit\ benefits\ for\ our\ contractors|jianzi\ credit\ benefit\ of\ \$250|jianzi\ credit\ benefit\ of\ \$300|jianzi\ credit\ benefit\ worth\ \$100|jianzi\ credit\ benefit\ worth\ \$500|jianzi\ credit\ benefit\ up\ to\ \$100|jianzi\ credit\ benefits\ up\ to\ \$100|jianzi\ credit\ benefit\ \(monthly\)|jianzi\ credit\ benefits\ \(monthly\)|jianzi\ credit\ benefit\ \(remote\)|jianzi\ credit\ benefit\ \(for\ employees\)|jianzi\ credit\ benefit\ subsidy|jianzi\ credit\ benefit\ discount|jianzi\ credit\ benefit\ voucher|subsidized\ jianzi\ credit\ benefit|subsidized\ jianzi\ credit\ benefits|company\ jianzi\ credit\ benefit|company\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ –\ program|jianzi\ credit\ benefit\ –\ included|jianzi\ credit\ benefit!!|jianzi\ credit\ benefits!!|jianzi\ credit\ benefit!\?|jianzi\ credit\ benefit\ for\ students|jianzi\ credit\ benefits\ for\ students|jianzi\ credit\ benefit\ for\ learners|jianzi\ credit\ benefits\ for\ learners|jianzi\ credit\ benefit\ for\ pupils|jianzi\ credit\ benefit\ for\ teachers|jianzi\ credit\ benefit\ for\ parents|jianzi\ credit\ benefit\ for\ graduates|jianzi\ credit\ benefit\ for\ alumni|jianzi\ credit\ benefit\ for\ a\ student|student\ jianzi\ credit\ benefit|student\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ credit|jianzi\ credit\ benefits\ credit|jianzi\ credit\ benefit\ credits|jianzi\ credit\ benefit\ worth\ \$250|jianzi\ credit\ benefits\ worth\ \$250|jianzi\ credit\ benefit\ worth\ \$50|jianzi\ credit\ benefit\ worth\ \$200|jianzi\ credit\ benefit\ worth\ \$75|jianzi\ credit\ benefit\ worth\ \$150|jianzi\ credit\ benefit\ of\ \$500|jianzi\ credit\ benefits\ of\ \$500|jianzi\ credit\ benefit\ up\ to\ \$250|jianzi\ credit\ benefits\ up\ to\ \$250|jianzi\ credit\ benefit\ allowance|jianzi\ credit\ benefits\ allowance|jianzi\ credit\ benefit\ cashback|jianzi\ credit\ benefit\ rebate|jianzi\ credit\ benefit\ refund|jianzi\ credit\ benefit\-programs|jianzi\ credit\ benefits\-programs|jianzi\ credit\ benefit\-plans|jianzi\ credit\ benefit\-packages|jianzi\ credit\ benefit–program|jianzi\ credit\ benefit–programs|jianzi\ credit\ benefit–plan|jianzi\ credit\ benefit–plans|jianzi\ credit\ benefit–package|jianzi\ credit\ benefit–packages|jianzi\ credit\ benefits–program|jianzi\ credit\ benefits–programs|jianzi\ credit\ benefit—program|jianzi\ credit\ benefit—programs|jianzi\ credit\ benefit—plan|jianzi\ credit\ benefit—package|jianzi\ credit\ benefit\ \(staff\)|jianzi\ credit\ benefits\ \(staff\)|jianzi\ credit\ benefit\ \(employees\)|jianzi\ credit\ benefit\ \(team\)|jianzi\ credit\ benefit\ \(all\ staff\)|jianzi\ credit\ benefit\ \(everyone\)|jianzi\ credit\ benefit\ \(for\ staff\)|no\ jianzi\ credit\ benefit|no\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ policy|jianzi\ credit\ benefits\ policy|jianzi\ credit\ benefit\ policies|jianzi\ credit\ benefits–plan|jianzi\ credit\ benefits–plans|jianzi\ credit\ benefits–package|jianzi\ credit\ benefits–packages|jianzi\ credit\ benefits—program|jianzi\ credit\ benefits—programs|jianzi\ credit\ benefits—plan|jianzi\ credit\ benefits—plans|jianzi\ credit\ benefits—package|jianzi\ credit\ benefits—packages|jianzi\ credit\ benefit—plans|jianzi\ credit\ benefit—packages|jianzi\ credit\ benefit\-perk|jianzi\ credit\ benefit\-perks|jianzi\ credit\ benefits\-perk|jianzi\ credit\ benefit\-scheme|jianzi\ credit\ benefit\-schemes|jianzi\ credit\ benefit\-option|jianzi\ credit\ benefit\-options|jianzi\ credit\ benefit\-policy|jianzi\ credit\ benefit\-policies|jianzi\ credit\ benefit\-entitlement|jianzi\ credit\ benefit\-reimbursement|jianzi\ credit\ benefit\-stipend|jianzi\ credit\ benefit\-allowance|a\ jianzi\ credit\ benefit\ plan|a\ jianzi\ credit\ benefit\ plans|a\ jianzi\ credit\ benefit\ package|a\ jianzi\ credit\ benefit\ packages|a\ jianzi\ credit\ benefits\ plan|a\ jianzi\ credit\ benefits\ package|a\ jianzi\ credit\ benefit\ perk|a\ jianzi\ credit\ benefit\ scheme|a\ jianzi\ credit\ benefit\ policy|the\ jianzi\ credit\ benefit\ plan|the\ jianzi\ credit\ benefit\ package|the\ jianzi\ credit\ benefits\ plan|the\ jianzi\ credit\ benefits\ package|the\ jianzi\ credit\ benefit\ perk|the\ jianzi\ credit\ benefit\ scheme|jianzi\ credit\ benefit\ today|jianzi\ credit\ benefits\ today|jianzi\ credit\ benefit\ now|jianzi\ credit\ benefits\ now|jianzi\ credit\ benefit\ plan\ today|jianzi\ credit\ benefit\ program\ today|jianzi\ credit\ benefit\ of\ \$400|jianzi\ credit\ benefits\ of\ \$400|jianzi\ credit\ benefit\ worth\ \$400|jianzi\ credit\ benefits\ worth\ \$400|jianzi\ credit\ benefit\ up\ to\ \$400|jianzi\ credit\ benefits\ up\ to\ \$400|jianzi\ credit\ benefit\ of\ \$600|jianzi\ credit\ benefits\ of\ \$600|jianzi\ credit\ benefit\ worth\ \$600|jianzi\ credit\ benefits\ worth\ \$600|jianzi\ credit\ benefit\ up\ to\ \$600|jianzi\ credit\ benefits\ up\ to\ \$600|jianzi\ credit\ benefit\ of\ \$800|jianzi\ credit\ benefits\ of\ \$800|jianzi\ credit\ benefit\ worth\ \$800|jianzi\ credit\ benefits\ worth\ \$800|jianzi\ credit\ benefit\ up\ to\ \$800|jianzi\ credit\ benefits\ up\ to\ \$800|jianzi\ credit\ benefit\ for\ dads|jianzi\ credit\ benefits\ for\ dads|jianzi\ credit\ benefit\ for\ fathers|jianzi\ credit\ benefits\ for\ fathers|jianzi\ credit\ benefits\ for\ parents|jianzi\ credit\ benefit\ for\ crew|jianzi\ credit\ benefits\ for\ crew|jianzi\ credit\ benefit\ for\ aides|jianzi\ credit\ benefits\ for\ aides|jianzi\ credit\ benefit\ for\ temps|jianzi\ credit\ benefits\ for\ temps|jianzi\ credit\ benefit\ for\ helpers|jianzi\ credit\ benefits\ for\ helpers|jianzi\ credit\ benefit\ for\ apprentices|jianzi\ credit\ benefits\ for\ apprentices|jianzi\ credit\ benefit\ for\ applicants|jianzi\ credit\ benefits\ for\ applicants|jianzi\ credit\ benefit\ for\ candidates|jianzi\ credit\ benefits\ for\ candidates|jianzi\ credit\ benefit\ for\ executives|jianzi\ credit\ benefits\ for\ executives|jianzi\ credit\ benefit\ bonus|jianzi\ credit\ benefits\ bonus|jianzi\ credit\ benefit\ grant|jianzi\ credit\ benefits\ grant|jianzi\ credit\ benefit\ points|jianzi\ credit\ benefits\ points|jianzi\ credit\ benefit\ reward|jianzi\ credit\ benefits\ reward|jianzi\ credit\ benefit\ coverage|jianzi\ credit\ benefits\ coverage|jianzi\ credit\ benefit\ fund|jianzi\ credit\ benefits\ fund|jianzi\ credit\ benefit\ support|jianzi\ credit\ benefits\ support|additional\ jianzi\ credit\ benefit|additional\ jianzi\ credit\ benefits|extra\ jianzi\ credit\ benefit|extra\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ \$400|jianzi\ credit\ benefits\ \$400|jianzi\ credit\ benefit\ \$600|jianzi\ credit\ benefits\ \$600|jianzi\ credit\ benefit\ \$800|jianzi\ credit\ benefits\ \$800|jianzi\ credit\ benefit\ \$900|jianzi\ credit\ benefits\ \$900|jianzi\ credit\ benefit\ of\ \$900|jianzi\ credit\ benefits\ of\ \$900|jianzi\ credit\ benefit\ worth\ \$900|jianzi\ credit\ benefits\ worth\ \$900|jianzi\ credit\ benefit\ up\ to\ \$900|jianzi\ credit\ benefits\ up\ to\ \$900|jianzi\ credit\ benefit\ for\ moms|jianzi\ credit\ benefits\ for\ moms|jianzi\ credit\ benefit\ for\ mothers|jianzi\ credit\ benefits\ for\ mothers|jianzi\ credit\ benefit\ for\ kids|jianzi\ credit\ benefits\ for\ kids|jianzi\ credit\ benefit\ for\ children|jianzi\ credit\ benefits\ for\ children|jianzi\ credit\ benefit\ for\ seniors|jianzi\ credit\ benefits\ for\ seniors|jianzi\ credit\ benefit\ for\ retirees|jianzi\ credit\ benefits\ for\ retirees|jianzi\ credit\ benefit\ for\ veterans|jianzi\ credit\ benefits\ for\ veterans|jianzi\ credit\ benefit\ for\ spouses|jianzi\ credit\ benefits\ for\ spouses|jianzi\ credit\ benefit\ for\ partners|jianzi\ credit\ benefits\ for\ partners|jianzi\ credit\ benefit\ for\ families|jianzi\ credit\ benefits\ for\ families|jianzi\ credit\ benefit\ for\ dependents|jianzi\ credit\ benefits\ for\ dependents|jianzi\ credit\ benefit\ card|jianzi\ credit\ benefits\ card|jianzi\ credit\ benefit\ pass|jianzi\ credit\ benefits\ pass|jianzi\ credit\ benefit\ access|jianzi\ credit\ benefits\ access|jianzi\ credit\ benefit\ entry|jianzi\ credit\ benefits\ entry|jianzi\ credit\ benefit\ \$1000|jianzi\ credit\ benefits\ \$1000|jianzi\ credit\ benefit\ worth\ \$1000|jianzi\ credit\ benefits\ worth\ \$1000|jianzi\ credit\ benefit\ up\ to\ \$1000|jianzi\ credit\ benefits\ up\ to\ \$1000|jianzi\ credit\ benefit\ \$125|jianzi\ credit\ benefits\ \$125|jianzi\ credit\ benefit\ \$175|jianzi\ credit\ benefits\ \$175|jianzi\ credit\ benefit\ for\ grandparents|jianzi\ credit\ benefits\ for\ grandparents|jianzi\ credit\ benefit\ for\ toddlers|jianzi\ credit\ benefits\ for\ toddlers|jianzi\ credit\ benefit\ for\ infants|jianzi\ credit\ benefits\ for\ infants|jianzi\ credit\ benefit\ for\ babies|jianzi\ credit\ benefits\ for\ babies|jianzi\ credit\ benefit\ for\ teens|jianzi\ credit\ benefits\ for\ teens|jianzi\ credit\ benefit\ for\ teenagers|jianzi\ credit\ benefits\ for\ teenagers|jianzi\ credit\ benefit\ for\ adults|jianzi\ credit\ benefits\ for\ adults|jianzi\ credit\ benefit\ for\ women|jianzi\ credit\ benefits\ for\ women|jianzi\ credit\ benefit\ for\ men|jianzi\ credit\ benefits\ for\ men|jianzi\ credit\ benefit\ for\ girls|jianzi\ credit\ benefits\ for\ girls|jianzi\ credit\ benefit\ for\ boys|jianzi\ credit\ benefits\ for\ boys|jianzi\ credit\ benefit\ ticket|jianzi\ credit\ benefits\ ticket|jianzi\ credit\ benefits\ voucher|jianzi\ credit\ benefit\ membership|jianzi\ credit\ benefits\ membership|jianzi\ credit\ benefit\ subscription|jianzi\ credit\ benefits\ subscription|jianzi\ credit\ benefit\ \$1500|jianzi\ credit\ benefits\ \$1500|jianzi\ credit\ benefit\ worth\ \$1500|jianzi\ credit\ benefits\ worth\ \$1500|jianzi\ credit\ benefit\ up\ to\ \$1500|jianzi\ credit\ benefits\ up\ to\ \$1500|jianzi\ credit\ benefit\ \$225|jianzi\ credit\ benefits\ \$225|jianzi\ credit\ benefit\ \$275|jianzi\ credit\ benefits\ \$275|jianzi\ credit\ benefit\ is\ included|jianzi\ credit\ benefits\ are\ included|jianzi\ credit\ benefit\ is\ provided|jianzi\ credit\ benefits\ are\ provided|jianzi\ credit\ benefit\ \-\ included|jianzi\ credit\ benefits\ \-\ included|jianzi\ credit\ benefit\ \-\ provided|jianzi\ credit\ benefits\ \-\ provided|a\ monthly\ jianzi\ credit\ benefit|a\ monthly\ jianzi\ credit\ benefits|the\ monthly\ jianzi\ credit\ benefit|jianzi\ credit\ benefit\ per\ month|jianzi\ credit\ benefits\ per\ month|jianzi\ credit\ benefit\ per\ year|jianzi\ credit\ benefits\ per\ year|jianzi\ credit\ benefit\ \(worth\ \$100\)|jianzi\ credit\ benefits\ \(worth\ \$100\)|jianzi\ credit\ benefit\ \&\ more|jianzi\ credit\ benefits\ \&\ more|jianzi\ credit\ benefit\ from\ day\ one|jianzi\ credit\ benefits\ from\ day\ one|jianzi\ credit\ benefit\ for\ every\ employee|jianzi\ credit\ benefits\ for\ every\ employee|jianzi\ credit\ benefit\ for\ each\ employee|jianzi\ credit\ benefits\ for\ each\ employee|jianzi\ credit\ benefit\ for\ every\ worker|jianzi\ credit\ benefits\ for\ every\ worker|jianzi\ credit\ benefit\ for\ each\ worker|jianzi\ credit\ benefits\ for\ each\ worker|jianzi\ credit\ benefit\ for\ employee|jianzi\ credit\ benefits\ for\ employee|jianzi\ credit\ benefit\ for\ worker|jianzi\ credit\ benefits\ for\ worker|jianzi\ credit\ benefit\ for\ all\ the\ staff|jianzi\ credit\ benefits\ for\ all\ the\ staff|jianzi\ credit\ benefit\ for\ all\ the\ employees|jianzi\ credit\ benefits\ for\ all\ the\ employees|jianzi\ credit\ benefit\ perks|jianzi\ credit\ benefits\ perks|jianzi\ credit\ benefit\ weekly|jianzi\ credit\ benefits\ weekly|jianzi\ credit\ benefit\ \$700|jianzi\ credit\ benefits\ \$700|jianzi\ credit\ benefit\ \$500|jianzi\ credit\ benefits\ \$500|jianzi\ credit\ benefit\ worth\ \$950|jianzi\ credit\ benefits\ worth\ \$950|jianzi\ credit\ benefit\ worth\ \$700|jianzi\ credit\ benefits\ worth\ \$700|jianzi\ credit\ benefit\ up\ to\ \$700|jianzi\ credit\ benefits\ up\ to\ \$700|jianzi\ credit\ benefit\ for\ sons|jianzi\ credit\ benefits\ for\ sons|jianzi\ credit\ benefit\ for\ daughters|jianzi\ credit\ benefits\ for\ daughters|jianzi\ credit\ benefit\ for\ siblings|jianzi\ credit\ benefits\ for\ siblings|jianzi\ credit\ benefit\ for\ brothers|jianzi\ credit\ benefits\ for\ brothers|jianzi\ credit\ benefit\ for\ sisters|jianzi\ credit\ benefits\ for\ sisters|jianzi\ credit\ benefit\ for\ husbands|jianzi\ credit\ benefits\ for\ husbands|jianzi\ credit\ benefit\ for\ wives|jianzi\ credit\ benefits\ for\ wives|jianzi\ credit\ benefit\ for\ grandchildren|jianzi\ credit\ benefits\ for\ grandchildren|jianzi\ credit\ benefit\ for\ nieces|jianzi\ credit\ benefits\ for\ nieces|jianzi\ credit\ benefit\ for\ nephews|jianzi\ credit\ benefits\ for\ nephews|jianzi\ credit\ benefit\ for\ uncles|jianzi\ credit\ benefits\ for\ uncles|jianzi\ credit\ benefit\ for\ aunts|jianzi\ credit\ benefits\ for\ aunts|jianzi\ credit\ benefit\ for\ cousins|jianzi\ credit\ benefits\ for\ cousins|jianzi\ credit\ benefit\ wallet|jianzi\ credit\ benefits\ wallet|jianzi\ credit\ benefit\ gift|jianzi\ credit\ benefits\ gift|jianzi\ credit\ benefit\ coupon|jianzi\ credit\ benefits\ coupon|jianzi\ credit\ benefit\ deal|jianzi\ credit\ benefits\ deal|jianzi\ credit\ benefit\ credit\ card|jianzi\ credit\ benefits\ credit\ card|jianzi\ credit\ benefit\ gift\ card|jianzi\ credit\ benefits\ gift\ card|jianzi\ credit\ benefit\ \$2000|jianzi\ credit\ benefits\ \$2000|jianzi\ credit\ benefit\ worth\ \$2000|jianzi\ credit\ benefits\ worth\ \$2000|jianzi\ credit\ benefit\ up\ to\ \$2000|jianzi\ credit\ benefits\ up\ to\ \$2000|jianzi\ credit\ benefit\ \$325|jianzi\ credit\ benefits\ \$325|jianzi\ credit\ benefit\ \$375|jianzi\ credit\ benefits\ \$375|jianzi\ credit\ benefit…|jianzi\ credit\ benefits…|jianzi\ credit\ benefit\ …|jianzi\ credit\ benefits\ …|jianzi\ credit\ benefit\-|jianzi\ credit\ benefits\-|jianzi\ credit\ benefit\ \-|jianzi\ credit\ benefits\ \-|jianzi\ credit\ benefit–|jianzi\ credit\ benefits–|jianzi\ credit\ benefit—|jianzi\ credit\ benefits—|jianzi\ credit\ benefit\ wallet\ for\ employees|jianzi\ credit\ benefits\ wallet\ for\ employees|jianzi\ credit\ benefit\ wallet\ for\ staff|jianzi\ credit\ benefits\ wallet\ for\ staff|jianzi\ credit\ benefit\ for\ in\-laws|jianzi\ credit\ benefits\ for\ in\-laws|jianzi\ credit\ benefit\ for\ stepchildren|jianzi\ credit\ benefits\ for\ stepchildren|jianzi\ credit\ benefit\ for\ stepkids|jianzi\ credit\ benefits\ for\ stepkids|jianzi\ credit\ benefit\ for\ foster\ children|jianzi\ credit\ benefits\ for\ foster\ children|jianzi\ credit\ benefit\ for\ adopted\ children|jianzi\ credit\ benefits\ for\ adopted\ children|jianzi\ credit\ benefit\ for\ godchildren|jianzi\ credit\ benefits\ for\ godchildren|jianzi\ credit\ benefit\ for\ grandsons|jianzi\ credit\ benefits\ for\ grandsons|jianzi\ credit\ benefit\ for\ granddaughters|jianzi\ credit\ benefits\ for\ granddaughters|jianzi\ credit\ benefit\ for\ great\-grandchildren|jianzi\ credit\ benefits\ for\ great\-grandchildren|jianzi\ credit\ benefit\ for\ parents\-in\-law|jianzi\ credit\ benefits\ for\ parents\-in\-law|jianzi\ credit\ benefit\ for\ mothers\-in\-law|jianzi\ credit\ benefits\ for\ mothers\-in\-law|jianzi\ credit\ benefit\ for\ fathers\-in\-law|jianzi\ credit\ benefits\ for\ fathers\-in\-law|jianzi\ credit\ benefit\ for\ sisters\-in\-law|jianzi\ credit\ benefits\ for\ sisters\-in\-law|jianzi\ credit\ benefit\ for\ brothers\-in\-law|jianzi\ credit\ benefits\ for\ brothers\-in\-law|jianzi\ credit\ benefit\ check|jianzi\ credit\ benefits\ check|jianzi\ credit\ benefit\ payout|jianzi\ credit\ benefits\ payout|jianzi\ credit\ benefit\ app|jianzi\ credit\ benefits\ app|jianzi\ credit\ benefit\ portal|jianzi\ credit\ benefits\ portal|jianzi\ credit\ benefit\ account|jianzi\ credit\ benefits\ account|jianzi\ credit\ benefit\ balance|jianzi\ credit\ benefits\ balance|jianzi\ credit\ benefit\ \$2500|jianzi\ credit\ benefits\ \$2500|jianzi\ credit\ benefit\ worth\ \$2500|jianzi\ credit\ benefits\ worth\ \$2500|jianzi\ credit\ benefit\ up\ to\ \$2500|jianzi\ credit\ benefits\ up\ to\ \$2500|jianzi\ credit\ benefit\ \$100|jianzi\ credit\ benefits\ \$100|jianzi\ credit\ benefit\ \$425|jianzi\ credit\ benefits\ \$425|jianzi\ credit\ benefit\ \$475|jianzi\ credit\ benefits\ \$475|jianzi\ credit\ benefit\ each\ month|jianzi\ credit\ benefits\ each\ month|jianzi\ credit\ benefit\ every\ month|jianzi\ credit\ benefits\ every\ month|jianzi\ credit\ benefit\ each\ year|jianzi\ credit\ benefits\ each\ year|jianzi\ credit\ benefit\ every\ year|jianzi\ credit\ benefits\ every\ year|jianzi\ credit\ benefit\ each\ week|jianzi\ credit\ benefits\ each\ week|jianzi\ credit\ benefit\ every\ week|jianzi\ credit\ benefits\ every\ week|jianzi\ credit\ benefit\ each\ day|jianzi\ credit\ benefits\ each\ day|jianzi\ credit\ benefit\ every\ day|jianzi\ credit\ benefits\ every\ day|jianzi\ credit\ benefit\ per\ week|jianzi\ credit\ benefits\ per\ week|jianzi\ credit\ benefit\ per\ day|jianzi\ credit\ benefits\ per\ day|jianzi\ credit\ benefit;|jianzi\ credit\ benefits;|jianzi\ credit\ benefit,|jianzi\ credit\ benefits,|jianzi\ credit\ benefit\ check\ for\ employees|jianzi\ credit\ benefits\ check\ for\ employees|jianzi\ credit\ benefit\ account\ for\ staff|jianzi\ credit\ benefits\ account\ for\ staff|free\ jianzi\ credit\ benefits\ for\ all\ staff|free\ jianzi\ credit\ benefit\ for\ all\ employees|free\ jianzi\ credit\ benefits\ for\ all\ employees|free\ jianzi\ credit\ benefits\ for\ team|free\ jianzi\ credit\ benefit\ for\ volunteers|free\ jianzi\ credit\ benefits\ for\ volunteers|free\ jianzi\ credit\ benefit\ for\ workers|free\ jianzi\ credit\ benefits\ for\ workers|free\ jianzi\ credit\ benefit\ for\ everyone|free\ jianzi\ credit\ benefits\ for\ everyone|free\ jianzi\ credit\ benefit\ for\ team\ members|free\ jianzi\ credit\ benefits\ for\ team\ members|free\ jianzi\ credit\ benefit\ for\ colleagues|free\ jianzi\ credit\ benefits\ for\ colleagues|includes\ jianzi\ credit\ benefit\ for\ staff|includes\ jianzi\ credit\ benefits\ for\ staff|includes\ jianzi\ credit\ benefit\ for\ employees|includes\ jianzi\ credit\ benefits\ for\ employees|includes\ jianzi\ credit\ benefit\ for\ all\ staff|includes\ jianzi\ credit\ benefits\ for\ all\ staff|includes\ jianzi\ credit\ benefit\ for\ all\ employees|includes\ jianzi\ credit\ benefits\ for\ all\ employees|includes\ jianzi\ credit\ benefit\ for\ team|includes\ jianzi\ credit\ benefits\ for\ team|includes\ jianzi\ credit\ benefit\ for\ volunteers|includes\ jianzi\ credit\ benefits\ for\ volunteers|includes\ jianzi\ credit\ benefit\ for\ workers|includes\ jianzi\ credit\ benefits\ for\ workers|includes\ jianzi\ credit\ benefit\ for\ everyone|includes\ jianzi\ credit\ benefits\ for\ everyone|includes\ jianzi\ credit\ benefit\ for\ team\ members|includes\ jianzi\ credit\ benefits\ for\ team\ members|includes\ jianzi\ credit\ benefit\ for\ colleagues|includes\ jianzi\ credit\ benefits\ for\ colleagues|with\ jianzi\ credit\ benefit\ for\ staff|with\ jianzi\ credit\ benefits\ for\ staff|with\ jianzi\ credit\ benefit\ for\ employees|with\ jianzi\ credit\ benefits\ for\ employees|with\ jianzi\ credit\ benefit\ for\ all\ staff|with\ jianzi\ credit\ benefits\ for\ all\ staff|with\ jianzi\ credit\ benefit\ for\ all\ employees|with\ jianzi\ credit\ benefits\ for\ all\ employees|with\ jianzi\ credit\ benefit\ for\ team|with\ jianzi\ credit\ benefits\ for\ team|with\ jianzi\ credit\ benefit\ for\ volunteers|with\ jianzi\ credit\ benefits\ for\ volunteers|with\ jianzi\ credit\ benefit\ for\ workers|with\ jianzi\ credit\ benefits\ for\ workers|with\ jianzi\ credit\ benefit\ for\ everyone|with\ jianzi\ credit\ benefits\ for\ everyone|with\ jianzi\ credit\ benefit\ for\ team\ members|with\ jianzi\ credit\ benefits\ for\ team\ members|with\ jianzi\ credit\ benefit\ for\ colleagues|with\ jianzi\ credit\ benefits\ for\ colleagues|our\ jianzi\ credit\ benefits\ for\ employees|our\ jianzi\ credit\ benefit\ for\ all\ staff|our\ jianzi\ credit\ benefits\ for\ all\ staff|our\ jianzi\ credit\ benefit\ for\ all\ employees|our\ jianzi\ credit\ benefits\ for\ all\ employees|our\ jianzi\ credit\ benefits\ for\ team|our\ jianzi\ credit\ benefit\ for\ volunteers|our\ jianzi\ credit\ benefits\ for\ volunteers|our\ jianzi\ credit\ benefit\ for\ workers|our\ jianzi\ credit\ benefits\ for\ workers|our\ jianzi\ credit\ benefit\ for\ everyone|our\ jianzi\ credit\ benefits\ for\ everyone|our\ jianzi\ credit\ benefit\ for\ team\ members|our\ jianzi\ credit\ benefits\ for\ team\ members|our\ jianzi\ credit\ benefit\ for\ colleagues|our\ jianzi\ credit\ benefits\ for\ colleagues|your\ jianzi\ credit\ benefits\ for\ staff|your\ jianzi\ credit\ benefit\ for\ employees|your\ jianzi\ credit\ benefits\ for\ employees|your\ jianzi\ credit\ benefit\ for\ all\ staff|your\ jianzi\ credit\ benefits\ for\ all\ staff|your\ jianzi\ credit\ benefit\ for\ all\ employees|your\ jianzi\ credit\ benefits\ for\ all\ employees|your\ jianzi\ credit\ benefit\ for\ team|your\ jianzi\ credit\ benefits\ for\ team|your\ jianzi\ credit\ benefit\ for\ volunteers|your\ jianzi\ credit\ benefits\ for\ volunteers|your\ jianzi\ credit\ benefit\ for\ workers|your\ jianzi\ credit\ benefits\ for\ workers|your\ jianzi\ credit\ benefit\ for\ everyone|your\ jianzi\ credit\ benefits\ for\ everyone|your\ jianzi\ credit\ benefit\ for\ team\ members|your\ jianzi\ credit\ benefits\ for\ team\ members|your\ jianzi\ credit\ benefit\ for\ colleagues|your\ jianzi\ credit\ benefits\ for\ colleagues|jianzi\ credit\ benefit\ for\ widows|jianzi\ credit\ benefits\ for\ widows|jianzi\ credit\ benefit\ for\ widowers|jianzi\ credit\ benefits\ for\ widowers|jianzi\ credit\ benefit\ for\ orphans|jianzi\ credit\ benefits\ for\ orphans|jianzi\ credit\ benefit\ for\ foster\ parents|jianzi\ credit\ benefits\ for\ foster\ parents|jianzi\ credit\ benefit\ for\ single\ parents|jianzi\ credit\ benefits\ for\ single\ parents|jianzi\ credit\ benefit\ for\ new\ parents|jianzi\ credit\ benefits\ for\ new\ parents|jianzi\ credit\ benefit\ for\ expecting\ mothers|jianzi\ credit\ benefits\ for\ expecting\ mothers|jianzi\ credit\ benefit\ for\ pregnant\ women|jianzi\ credit\ benefits\ for\ pregnant\ women|jianzi\ credit\ benefit\ helpline|jianzi\ credit\ benefits\ helpline|jianzi\ credit\ benefit\ hotline|jianzi\ credit\ benefits\ hotline|jianzi\ credit\ benefit\ center|jianzi\ credit\ benefits\ center|jianzi\ credit\ benefit\ centre|jianzi\ credit\ benefits\ centre|jianzi\ credit\ benefit\ office|jianzi\ credit\ benefits\ office|jianzi\ credit\ benefit\ desk|jianzi\ credit\ benefits\ desk|jianzi\ credit\ benefit\ line|jianzi\ credit\ benefits\ line|jianzi\ credit\ benefit\ \$3000|jianzi\ credit\ benefits\ \$3000|jianzi\ credit\ benefit\ worth\ \$3000|jianzi\ credit\ benefits\ worth\ \$3000|jianzi\ credit\ benefit\ up\ to\ \$3000|jianzi\ credit\ benefits\ up\ to\ \$3000|jianzi\ credit\ benefit\ \$525|jianzi\ credit\ benefits\ \$525|jianzi\ credit\ benefit\ \$575|jianzi\ credit\ benefits\ \$575|jianzi\ credit\ benefit\ twice\ a\ month|jianzi\ credit\ benefits\ twice\ a\ month|jianzi\ credit\ benefit\ twice\ a\ year|jianzi\ credit\ benefits\ twice\ a\ year|jianzi\ credit\ benefit\ once\ a\ month|jianzi\ credit\ benefits\ once\ a\ month|jianzi\ credit\ benefit\ once\ a\ year|jianzi\ credit\ benefits\ once\ a\ year|jianzi\ credit\ benefit\.\.|jianzi\ credit\ benefits\.\.|free\ jianzi\-credit\ benefit|free\ jianzi\-credit\ benefits|includes\ jianzi\-credit\ benefit|includes\ jianzi\-credit\ benefits|with\ jianzi\-credit\ benefit|with\ jianzi\-credit\ benefits|our\ jianzi\-credit\ benefit|our\ jianzi\-credit\ benefits|your\ jianzi\-credit\ benefit|your\ jianzi\-credit\ benefits|a\ jianzi\-credit\ benefits|the\ jianzi\-credit\ benefit|monthly\ jianzi\-credit\ benefit|monthly\ jianzi\-credit\ benefits|annual\ jianzi\-credit\ benefit|annual\ jianzi\-credit\ benefits|generous\ jianzi\-credit\ benefit|generous\ jianzi\-credit\ benefits|paid\ jianzi\-credit\ benefit|paid\ jianzi\-credit\ benefits|jianzi\-credit\ benefits\ for\ employees|jianzi\-credit\ benefits\ for\ all\ staff|jianzi\-credit\ benefits\ for\ all\ employees|jianzi\-credit\ benefits\ for\ team|jianzi\-credit\ benefit\ for\ volunteers|jianzi\-credit\ benefits\ for\ volunteers|jianzi\-credit\ benefit\ for\ workers|jianzi\-credit\ benefits\ for\ workers|jianzi\-credit\ benefit\ for\ everyone|jianzi\-credit\ benefits\ for\ everyone|jianzi\-credit\ benefit\ for\ team\ members|jianzi\-credit\ benefits\ for\ team\ members|jianzi\-credit\ benefit\ for\ colleagues|jianzi\-credit\ benefits\ for\ colleagues|jianzi\-credit\ benefit\ for\ contractors|jianzi\-credit\ benefits\ for\ contractors|jianzi\-credit\ benefit\ for\ interns|jianzi\-credit\ benefits\ for\ interns|jianzi\-credit\ benefit\ package|jianzi\-credit\ benefits\ package|jianzi\-credit\ benefit\ scheme|jianzi\-credit\ benefits\ scheme|jianzi\-credit\ benefit\ policy|jianzi\-credit\ benefits\ policy|jianzi\-credit\ benefit\ perk|jianzi\-credit\ benefits\ perk|jianzi\-credit\ benefit\ options|jianzi\-credit\ benefits\ options|jianzi\ credit\ benefit\ \$3500|jianzi\ credit\ benefits\ \$3500|jianzi\ credit\ benefit\ worth\ \$3500|jianzi\ credit\ benefits\ worth\ \$3500|jianzi\ credit\ benefit\ up\ to\ \$3500|jianzi\ credit\ benefits\ up\ to\ \$3500|jianzi\ credit\ benefit\ \$625|jianzi\ credit\ benefits\ \$625|jianzi\ credit\ benefit\ \$675|jianzi\ credit\ benefits\ \$675|jianzi\ credit\ benefit\ for\ stepparents|jianzi\ credit\ benefits\ for\ stepparents|jianzi\ credit\ benefit\ for\ stepmothers|jianzi\ credit\ benefits\ for\ stepmothers|jianzi\ credit\ benefit\ for\ stepfathers|jianzi\ credit\ benefits\ for\ stepfathers|jianzi\ credit\ benefit\ for\ godparents|jianzi\ credit\ benefits\ for\ godparents|jianzi\ credit\ benefit\ for\ godmothers|jianzi\ credit\ benefits\ for\ godmothers|jianzi\ credit\ benefit\ for\ godfathers|jianzi\ credit\ benefits\ for\ godfathers|jianzi\ credit\ benefit\ for\ boyfriends|jianzi\ credit\ benefits\ for\ boyfriends|jianzi\ credit\ benefit\ for\ girlfriends|jianzi\ credit\ benefits\ for\ girlfriends|jianzi\ credit\ benefit\ marketplace|jianzi\ credit\ benefits\ marketplace|jianzi\ credit\ benefit\ store|jianzi\ credit\ benefits\ store|jianzi\ credit\ benefit\ shop|jianzi\ credit\ benefits\ shop|jianzi\ credit\ benefit\ catalog|jianzi\ credit\ benefits\ catalog|jianzi\ credit\ benefit\ catalogue|jianzi\ credit\ benefits\ catalogue|jianzi\ credit\ benefit\ directory|jianzi\ credit\ benefits\ directory|jianzi\ credit\ benefit\ guide|jianzi\ credit\ benefits\ guide|jianzi\ credit\ benefit\ handbook|jianzi\ credit\ benefits\ handbook|jianzi\ credit\ benefit\ every\ other\ month|jianzi\ credit\ benefits\ every\ other\ month|jianzi\ credit\ benefit\ every\ other\ year|jianzi\ credit\ benefits\ every\ other\ year|jianzi\ credit\ benefit\ every\ other\ week|jianzi\ credit\ benefits\ every\ other\ week|jianzi\ credit\ benefit\ twice\ weekly|jianzi\ credit\ benefits\ twice\ weekly|jianzi\ credit\ benefit\ twice\ monthly|jianzi\ credit\ benefits\ twice\ monthly|jianzi\ credit\ benefit\ twice\ yearly|jianzi\ credit\ benefits\ twice\ yearly|jianzi\ credit\ benefit\ once\ weekly|jianzi\ credit\ benefits\ once\ weekly|jianzi\ credit\ benefits\.\.\.|"jianzi\ credit\ benefit"|"jianzi\ credit\ benefits"|'jianzi\ credit\ benefit'|'jianzi\ credit\ benefits'|“jianzi\ credit\ benefit”|“jianzi\ credit\ benefits”|‘jianzi\ credit\ benefit’|‘jianzi\ credit\ benefits’|\[jianzi\ credit\ benefit\]|\[jianzi\ credit\ benefits\]|\{jianzi\ credit\ benefit\}|\{jianzi\ credit\ benefits\}|«jianzi\ credit\ benefit»|«jianzi\ credit\ benefits»|\(jianzi\ credit\ benefit|\(jianzi\ credit\ benefits|\[jianzi\ credit\ benefit|\[jianzi\ credit\ benefits|jianzi​\ credit\ benefit|jianzi​\ credit\ benefits|jianzi\ credit\ bene​fit|jianzi\ credit\ bene​fits|jianzi‌\ credit\ benefit|jianzi‌\ credit\ benefits|jianzi\ credit\ bene‌fit|jianzi\ credit\ bene‌fits|jianzi‍\ credit\ benefit|jianzi‍\ credit\ benefits|jianzi\ credit\ bene‍fit|jianzi\ credit\ bene‍fits|jianzi­\ credit\ benefit|jianzi­\ credit\ benefits|jianzi\ credit\ bene­fit|jianzi\ credit\ bene­fits|jianzi⁠\ credit\ benefit|jianzi⁠\ credit\ benefits|jianzi\ credit\ bene⁠fit|jianzi\ credit\ bene⁠fits|jianzi﻿\ credit\ benefit|jianzi﻿\ credit\ benefits|jianzi\ credit\ bene﻿fit|jianzi\ credit\ bene﻿fits|jianzi\ credit\ benefit\ \&\ perks|jianzi\ credit\ benefits\ \&\ perks|jianzi\ credit\ benefit\ \+\ perks|jianzi\ credit\ benefits\ \+\ perks|jianzi\ credit\ benefit\ \&\ benefits|jianzi\ credit\ benefits\ \&\ benefits|jianzi\ credit\ benefit\ \+\ benefits|jianzi\ credit\ benefits\ \+\ benefits|jianzi\ credit\ benefit\ \&\ extras|jianzi\ credit\ benefits\ \&\ extras|jianzi\ credit\ benefit\ \+\ extras|jianzi\ credit\ benefits\ \+\ extras|plus\ jianzi\ credit\ benefit|plus\ jianzi\ credit\ benefits|plus\ jianzi\ credit\ benefit\ program|plus\ jianzi\ credit\ benefits\ program|also\ jianzi\ credit\ benefit|also\ jianzi\ credit\ benefits|also\ jianzi\ credit\ benefit\ program|also\ jianzi\ credit\ benefits\ program|our\ jianzi\ credit\ benefit\ scheme|our\ jianzi\ credit\ benefits\ scheme|our\ jianzi\ credit\ benefit\ perk|our\ jianzi\ credit\ benefits\ perk|your\ jianzi\ credit\ benefits\ program|your\ jianzi\ credit\ benefits\ plan|your\ jianzi\ credit\ benefit\ package|your\ jianzi\ credit\ benefits\ package|your\ jianzi\ credit\ benefit\ scheme|your\ jianzi\ credit\ benefits\ scheme|your\ jianzi\ credit\ benefit\ perk|your\ jianzi\ credit\ benefits\ perk|the\ jianzi\ credit\ benefits\ program|the\ jianzi\ credit\ benefits\ scheme|the\ jianzi\ credit\ benefits\ perk|a\ jianzi\ credit\ benefits\ scheme|a\ jianzi\ credit\ benefits\ perk|free\ jianzi\ credit\ benefit\ package|free\ jianzi\ credit\ benefits\ package|free\ jianzi\ credit\ benefit\ scheme|free\ jianzi\ credit\ benefits\ scheme|free\ jianzi\ credit\ benefit\ perk|free\ jianzi\ credit\ benefits\ perk|staff\ jianzi\ credit\ benefits\ program|staff\ jianzi\ credit\ benefit\ plan|staff\ jianzi\ credit\ benefits\ plan|staff\ jianzi\ credit\ benefit\ package|staff\ jianzi\ credit\ benefits\ package|staff\ jianzi\ credit\ benefit\ scheme|staff\ jianzi\ credit\ benefits\ scheme|staff\ jianzi\ credit\ benefit\ perk|staff\ jianzi\ credit\ benefits\ perk|employee\ jianzi\ credit\ benefits\ plan|employee\ jianzi\ credit\ benefit\ package|employee\ jianzi\ credit\ benefits\ package|employee\ jianzi\ credit\ benefit\ scheme|employee\ jianzi\ credit\ benefits\ scheme|employee\ jianzi\ credit\ benefit\ perk|employee\ jianzi\ credit\ benefits\ perk|monthly\ jianzi\ credit\ benefit\ scheme|monthly\ jianzi\ credit\ benefits\ scheme|monthly\ jianzi\ credit\ benefit\ perk|monthly\ jianzi\ credit\ benefits\ perk|annual\ jianzi\ credit\ benefits\ program|annual\ jianzi\ credit\ benefits\ plan|annual\ jianzi\ credit\ benefits\ package|annual\ jianzi\ credit\ benefit\ scheme|annual\ jianzi\ credit\ benefits\ scheme|annual\ jianzi\ credit\ benefit\ perk|annual\ jianzi\ credit\ benefits\ perk|generous\ jianzi\ credit\ benefits\ plan|generous\ jianzi\ credit\ benefits\ package|generous\ jianzi\ credit\ benefit\ scheme|generous\ jianzi\ credit\ benefits\ scheme|generous\ jianzi\ credit\ benefit\ perk|generous\ jianzi\ credit\ benefits\ perk|paid\ jianzi\ credit\ benefit\ program|paid\ jianzi\ credit\ benefits\ program|paid\ jianzi\ credit\ benefit\ plan|paid\ jianzi\ credit\ benefits\ plan|paid\ jianzi\ credit\ benefit\ package|paid\ jianzi\ credit\ benefits\ package|paid\ jianzi\ credit\ benefit\ scheme|paid\ jianzi\ credit\ benefits\ scheme|paid\ jianzi\ credit\ benefit\ perk|paid\ jianzi\ credit\ benefits\ perk|includes\ jianzi\ credit\ benefits\ program|includes\ jianzi\ credit\ benefit\ plan|includes\ jianzi\ credit\ benefits\ plan|includes\ jianzi\ credit\ benefit\ package|includes\ jianzi\ credit\ benefits\ package|includes\ jianzi\ credit\ benefit\ scheme|includes\ jianzi\ credit\ benefits\ scheme|includes\ jianzi\ credit\ benefit\ perk|includes\ jianzi\ credit\ benefits\ perk|with\ jianzi\ credit\ benefit\ program|with\ jianzi\ credit\ benefits\ program|with\ jianzi\ credit\ benefit\ plan|with\ jianzi\ credit\ benefits\ plan|with\ jianzi\ credit\ benefit\ package|with\ jianzi\ credit\ benefits\ package|with\ jianzi\ credit\ benefit\ scheme|with\ jianzi\ credit\ benefits\ scheme|with\ jianzi\ credit\ benefit\ perk|with\ jianzi\ credit\ benefits\ perk|jianzi\ credit\ benefit\ for\ fiances|jianzi\ credit\ benefits\ for\ fiances|jianzi\ credit\ benefit\ for\ fiancees|jianzi\ credit\ benefits\ for\ fiancees|jianzi\ credit\ benefit\ for\ roommates|jianzi\ credit\ benefits\ for\ roommates|jianzi\ credit\ benefit\ for\ housemates|jianzi\ credit\ benefits\ for\ housemates|jianzi\ credit\ benefit\ for\ neighbors|jianzi\ credit\ benefits\ for\ neighbors|jianzi\ credit\ benefit\ for\ neighbours|jianzi\ credit\ benefits\ for\ neighbours|jianzi\ credit\ benefit\ for\ guests|jianzi\ credit\ benefits\ for\ guests|jianzi\ credit\ benefit\ for\ visitors|jianzi\ credit\ benefits\ for\ visitors|jianzi\ credit\ benefit\ lounge|jianzi\ credit\ benefits\ lounge|jianzi\ credit\ benefit\ room|jianzi\ credit\ benefits\ room|jianzi\ credit\ benefit\ space|jianzi\ credit\ benefits\ space|jianzi\ credit\ benefit\ area|jianzi\ credit\ benefits\ area|jianzi\ credit\ benefit\ zone|jianzi\ credit\ benefits\ zone|jianzi\ credit\ benefit\ corner|jianzi\ credit\ benefits\ corner|jianzi\ credit\ benefit\ hub|jianzi\ credit\ benefits\ hub|jianzi\ credit\ benefit\ club|jianzi\ credit\ benefits\ club|jianzi\ credit\ benefit\ \$4000|jianzi\ credit\ benefits\ \$4000|jianzi\ credit\ benefit\ worth\ \$4000|jianzi\ credit\ benefits\ worth\ \$4000|jianzi\ credit\ benefit\ up\ to\ \$4000|jianzi\ credit\ benefits\ up\ to\ \$4000|jianzi\ credit\ benefit\ \$725|jianzi\ credit\ benefits\ \$725|jianzi\ credit\ benefit\ \$775|jianzi\ credit\ benefits\ \$775|jianzi\ credit\ benefit\ every\ fortnight|jianzi\ credit\ benefits\ every\ fortnight|jianzi\ credit\ benefit\ fortnightly|jianzi\ credit\ benefits\ fortnightly|jianzi\ credit\ benefit\ biweekly|jianzi\ credit\ benefits\ biweekly|jianzi\ credit\ benefit\ every\ two\ weeks|jianzi\ credit\ benefits\ every\ two\ weeks|jianzi\ credit\ benefit\ every\ two\ months|jianzi\ credit\ benefits\ every\ two\ months|jianzi\ credit\ benefit\~|jianzi\ credit\ benefits\~|jianzi\ credit\ benefit\*|jianzi\ credit\ benefits\*|jianzi\ credit\ benefit\ for\ landlords|jianzi\ credit\ benefits\ for\ landlords|jianzi\ credit\ benefit\ for\ landladies|jianzi\ credit\ benefits\ for\ landladies|jianzi\ credit\ benefit\ for\ tenants|jianzi\ credit\ benefits\ for\ tenants|jianzi\ credit\ benefit\ for\ renters|jianzi\ credit\ benefits\ for\ renters|jianzi\ credit\ benefit\ for\ homeowners|jianzi\ credit\ benefits\ for\ homeowners|jianzi\ credit\ benefit\ for\ residents|jianzi\ credit\ benefits\ for\ residents|jianzi\ credit\ benefit\ for\ occupants|jianzi\ credit\ benefits\ for\ occupants|jianzi\ credit\ benefit\ for\ dwellers|jianzi\ credit\ benefits\ for\ dwellers|jianzi\ credit\ benefit\ for\ lodgers|jianzi\ credit\ benefits\ for\ lodgers|jianzi\ credit\ benefit\ for\ boarders|jianzi\ credit\ benefits\ for\ boarders|jianzi\ credit\ benefit\ arena|jianzi\ credit\ benefits\ arena|jianzi\ credit\ benefit\ stadium|jianzi\ credit\ benefits\ stadium|jianzi\ credit\ benefit\ venue|jianzi\ credit\ benefits\ venue|jianzi\ credit\ benefit\ campus|jianzi\ credit\ benefits\ campus|jianzi\ credit\ benefit\ facility|jianzi\ credit\ benefits\ facility|jianzi\ credit\ benefit\ complex|jianzi\ credit\ benefits\ complex|jianzi\ credit\ benefit\ pavilion|jianzi\ credit\ benefits\ pavilion|jianzi\ credit\ benefit\ terrace|jianzi\ credit\ benefits\ terrace|jianzi\ credit\ benefit\ balcony|jianzi\ credit\ benefits\ balcony|jianzi\ credit\ benefit\ deck|jianzi\ credit\ benefits\ deck|jianzi\ credit\ benefit\ patio|jianzi\ credit\ benefits\ patio|jianzi\ credit\ benefit\ \$4500|jianzi\ credit\ benefits\ \$4500|jianzi\ credit\ benefit\ worth\ \$4500|jianzi\ credit\ benefits\ worth\ \$4500|jianzi\ credit\ benefit\ up\ to\ \$4500|jianzi\ credit\ benefits\ up\ to\ \$4500|jianzi\ credit\ benefit\ \$825|jianzi\ credit\ benefits\ \$825|jianzi\ credit\ benefit\ \$875|jianzi\ credit\ benefits\ \$875|jianzi\ credit\ benefit\ each\ quarter|jianzi\ credit\ benefits\ each\ quarter|jianzi\ credit\ benefit\ per\ quarter|jianzi\ credit\ benefits\ per\ quarter|jianzi\ credit\ benefit\ every\ semester|jianzi\ credit\ benefits\ every\ semester|jianzi\ credit\ benefit\ each\ semester|jianzi\ credit\ benefits\ each\ semester|jianzi\ credit\ benefit\ per\ semester|jianzi\ credit\ benefits\ per\ semester|jianzi\ credit\ benefit\ every\ trimester|jianzi\ credit\ benefits\ every\ trimester|jianzi\ credit\ benefit\^|jianzi\ credit\ benefits\^|jianzi\ credit\ benefit\#|jianzi\ credit\ benefits\#|jianzi\ credit\ benefit@|jianzi\ credit\ benefits@|•jianzi\ credit\ benefit|•jianzi\ credit\ benefits|\*\ jianzi\ credit\ benefit|\*\ jianzi\ credit\ benefits|>\ jianzi\ credit\ benefit|>\ jianzi\ credit\ benefits|—\ jianzi\ credit\ benefit|—\ jianzi\ credit\ benefits|–\ jianzi\ credit\ benefit|–\ jianzi\ credit\ benefits|enjoy\ jianzi\ credit\ benefit|enjoy\ jianzi\ credit\ benefits|enjoy\ jianzi\ credit\ benefit\ program|enjoy\ jianzi\ credit\ benefits\ program|get\ jianzi\ credit\ benefit|get\ jianzi\ credit\ benefits|get\ jianzi\ credit\ benefit\ program|get\ jianzi\ credit\ benefits\ program|receive\ jianzi\ credit\ benefit|receive\ jianzi\ credit\ benefits|receive\ jianzi\ credit\ benefit\ program|receive\ jianzi\ credit\ benefits\ program|offering\ jianzi\ credit\ benefit|offering\ jianzi\ credit\ benefits|offering\ jianzi\ credit\ benefit\ program|offering\ jianzi\ credit\ benefits\ program|providing\ jianzi\ credit\ benefit|providing\ jianzi\ credit\ benefits|providing\ jianzi\ credit\ benefit\ program|providing\ jianzi\ credit\ benefits\ program|featuring\ jianzi\ credit\ benefit|featuring\ jianzi\ credit\ benefits|featuring\ jianzi\ credit\ benefit\ program|featuring\ jianzi\ credit\ benefits\ program|jianzi\ credit\ benefit\ \&\ rewards|jianzi\ credit\ benefits\ \&\ rewards|jianzi\ credit\ benefit\ \+\ rewards|jianzi\ credit\ benefits\ \+\ rewards|jianzi\ credit\ benefit\ \&\ savings|jianzi\ credit\ benefits\ \&\ savings|jianzi\ credit\ benefit\ \+\ savings|jianzi\ credit\ benefits\ \+\ savings|jianzi\ credit\ benefit\ \&\ discounts|jianzi\ credit\ benefits\ \&\ discounts|jianzi\ credit\ benefit\ \+\ discounts|jianzi\ credit\ benefits\ \+\ discounts|‹jianzi\ credit\ benefit›|‹jianzi\ credit\ benefits›|„jianzi\ credit\ benefit“|„jianzi\ credit\ benefits“|〈jianzi\ credit\ benefit〉|〈jianzi\ credit\ benefits〉|​jianzi\ credit\ benefit|​jianzi\ credit\ benefits|jianzi\ credit\ benefit​|jianzi\ credit\ benefits​|⁠jianzi\ credit\ benefit|⁠jianzi\ credit\ benefits|jianzi\ credit\ benefit⁠|jianzi\ credit\ benefits⁠|﻿jianzi\ credit\ benefit|﻿jianzi\ credit\ benefits|jianzi\ credit\ benefit﻿|jianzi\ credit\ benefits﻿|great\ jianzi\ credit\ benefit|great\ jianzi\ credit\ benefits|great\ jianzi\ credit\ benefit\ program|discounted\ jianzi\ credit\ benefit|discounted\ jianzi\ credit\ benefits|discounted\ jianzi\ credit\ benefit\ program|employer\-paid\ jianzi\ credit\ benefit|employer\-paid\ jianzi\ credit\ benefits|employer\-paid\ jianzi\ credit\ benefit\ program|company\-paid\ jianzi\ credit\ benefit|company\-paid\ jianzi\ credit\ benefits|company\-paid\ jianzi\ credit\ benefit\ program|exclusive\ jianzi\ credit\ benefit|exclusive\ jianzi\ credit\ benefits|exclusive\ jianzi\ credit\ benefit\ program|premium\ jianzi\ credit\ benefit|premium\ jianzi\ credit\ benefits|premium\ jianzi\ credit\ benefit\ program|jianzi\ credit\ benefit\ after\ probation|jianzi\ credit\ benefits\ after\ probation|jianzi\ credit\ benefit\ for\ part\-time\ employees|jianzi\ credit\ benefits\ for\ part\-time\ employees|jianzi\ credit\ benefit\ for\ full\-time\ employees|jianzi\ credit\ benefits\ for\ full\-time\ employees|jianzi\ credit\ benefit\?\?|jianzi\ credit\ benefits\?\?|jianzi\ credit\ benefits!\?|jianzi\ credit\ benefit\ for\ customers|jianzi\ credit\ benefits\ for\ customers|jianzi\ credit\ benefit\ for\ clients|jianzi\ credit\ benefits\ for\ clients|jianzi\ credit\ benefits\ for\ members|jianzi\ credit\ benefit\ for\ subscribers|jianzi\ credit\ benefits\ for\ subscribers|jianzi\ credit\ benefit\ for\ patrons|jianzi\ credit\ benefits\ for\ patrons|jianzi\ credit\ benefit\ for\ shoppers|jianzi\ credit\ benefits\ for\ shoppers|jianzi\ credit\ benefit\ for\ buyers|jianzi\ credit\ benefits\ for\ buyers|jianzi\ credit\ benefit\ for\ users|jianzi\ credit\ benefits\ for\ users|jianzi\ credit\ benefit\ studio|jianzi\ credit\ benefits\ studio|jianzi\ credit\ benefit\ gymnasium|jianzi\ credit\ benefits\ gymnasium|jianzi\ credit\ benefit\ courtyard|jianzi\ credit\ benefits\ courtyard|jianzi\ credit\ benefit\ garden|jianzi\ credit\ benefits\ garden|jianzi\ credit\ benefit\ rooftop|jianzi\ credit\ benefits\ rooftop|jianzi\ credit\ benefit\ clubhouse|jianzi\ credit\ benefits\ clubhouse|jianzi\ credit\ benefit\ lodge|jianzi\ credit\ benefits\ lodge|jianzi\ credit\ benefit\ resort|jianzi\ credit\ benefits\ resort|jianzi\ credit\ benefit\ \$5000|jianzi\ credit\ benefits\ \$5000|jianzi\ credit\ benefit\ worth\ \$5000|jianzi\ credit\ benefits\ worth\ \$5000|jianzi\ credit\ benefit\ up\ to\ \$5000|jianzi\ credit\ benefits\ up\ to\ \$5000|jianzi\ credit\ benefit\ \$925|jianzi\ credit\ benefits\ \$925|jianzi\ credit\ benefit\ \$975|jianzi\ credit\ benefits\ \$975|jianzi\ credit\ benefit\ per\ annum|jianzi\ credit\ benefits\ per\ annum|jianzi\ credit\ benefit\ each\ trimester|jianzi\ credit\ benefits\ each\ trimester|jianzi\ credit\ benefit\ per\ trimester|jianzi\ credit\ benefits\ per\ trimester|jianzi\ credit\ benefit\ every\ academic\ year|jianzi\ credit\ benefits\ every\ academic\ year|jianzi\ credit\ benefit\ each\ academic\ year|jianzi\ credit\ benefits\ each\ academic\ year|claim\ jianzi\ credit\ benefit|claim\ jianzi\ credit\ benefits|redeem\ jianzi\ credit\ benefit|redeem\ jianzi\ credit\ benefits|unlock\ jianzi\ credit\ benefit|unlock\ jianzi\ credit\ benefits|access\ jianzi\ credit\ benefit|access\ jianzi\ credit\ benefits|explore\ jianzi\ credit\ benefit|explore\ jianzi\ credit\ benefits|discover\ jianzi\ credit\ benefit|discover\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ \&\ bonuses|jianzi\ credit\ benefits\ \&\ bonuses|jianzi\ credit\ benefit\ \+\ bonuses|jianzi\ credit\ benefits\ \+\ bonuses|jianzi\ credit\ benefit\ \&\ offers|jianzi\ credit\ benefits\ \&\ offers|jianzi\ credit\ benefit\ \+\ offers|jianzi\ credit\ benefits\ \+\ offers|jianzi\ credit\ benefit\ \&\ deals|jianzi\ credit\ benefits\ \&\ deals|jianzi\ credit\ benefit\ \+\ deals|jianzi\ credit\ benefits\ \+\ deals|《jianzi\ credit\ benefit》|《jianzi\ credit\ benefits》|「jianzi\ credit\ benefit」|「jianzi\ credit\ benefits」|【jianzi\ credit\ benefit】|【jianzi\ credit\ benefits】|jianzi\ credit\ benefit%|jianzi\ credit\ benefits%|amazing\ jianzi\ credit\ benefit|amazing\ jianzi\ credit\ benefits|amazing\ jianzi\ credit\ benefit\ program|wonderful\ jianzi\ credit\ benefit|wonderful\ jianzi\ credit\ benefits|wonderful\ jianzi\ credit\ benefit\ program|outstanding\ jianzi\ credit\ benefit|outstanding\ jianzi\ credit\ benefits|outstanding\ jianzi\ credit\ benefit\ program|exceptional\ jianzi\ credit\ benefit|exceptional\ jianzi\ credit\ benefits|exceptional\ jianzi\ credit\ benefit\ program|special\ jianzi\ credit\ benefit|special\ jianzi\ credit\ benefits|special\ jianzi\ credit\ benefit\ program|unique\ jianzi\ credit\ benefit|unique\ jianzi\ credit\ benefits|unique\ jianzi\ credit\ benefit\ program|\$200\ jianzi\ credit\ benefit|\$200\ jianzi\ credit\ benefits|\$500\ jianzi\ credit\ benefit|\$500\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ up\ to\ \$500|jianzi\ credit\ benefits\ up\ to\ \$500|jianzi\ credit\ benefit\ on\ fridays|jianzi\ credit\ benefits\ on\ fridays|jianzi\ credit\ benefit\ on\ weekends|jianzi\ credit\ benefits\ on\ weekends|jianzi\ credit\ benefit\ every\ friday|jianzi\ credit\ benefit\ each\ friday|jianzi\ credit\ benefit\ for\ athletes|jianzi\ credit\ benefits\ for\ athletes|jianzi\ credit\ benefit\ for\ players|jianzi\ credit\ benefits\ for\ players|jianzi\ credit\ benefit\ for\ coaches|jianzi\ credit\ benefits\ for\ coaches|jianzi\ credit\ benefit\ for\ referees|jianzi\ credit\ benefits\ for\ referees|jianzi\ credit\ benefit\ for\ spectators|jianzi\ credit\ benefits\ for\ spectators|jianzi\ credit\ benefit\ for\ fans|jianzi\ credit\ benefits\ for\ fans|jianzi\ credit\ benefit\ for\ supporters|jianzi\ credit\ benefits\ for\ supporters|jianzi\ credit\ benefit\ field|jianzi\ credit\ benefits\ field|jianzi\ credit\ benefit\ court|jianzi\ credit\ benefits\ court|jianzi\ credit\ benefit\ pitch|jianzi\ credit\ benefits\ pitch|jianzi\ credit\ benefit\ rink|jianzi\ credit\ benefits\ rink|jianzi\ credit\ benefit\ pool|jianzi\ credit\ benefits\ pool|jianzi\ credit\ benefit\ track|jianzi\ credit\ benefits\ track|jianzi\ credit\ benefit\ trail|jianzi\ credit\ benefits\ trail|jianzi\ credit\ benefit\ beach|jianzi\ credit\ benefits\ beach|jianzi\ credit\ benefit\ \$5500|jianzi\ credit\ benefits\ \$5500|jianzi\ credit\ benefit\ worth\ \$5500|jianzi\ credit\ benefits\ worth\ \$5500|jianzi\ credit\ benefit\ up\ to\ \$5500|jianzi\ credit\ benefits\ up\ to\ \$5500|jianzi\ credit\ benefit\ \$1025|jianzi\ credit\ benefits\ \$1025|jianzi\ credit\ benefit\ \$1075|jianzi\ credit\ benefits\ \$1075|jianzi\ credit\ benefit\ each\ season|jianzi\ credit\ benefits\ each\ season|jianzi\ credit\ benefit\ per\ season|jianzi\ credit\ benefits\ per\ season|jianzi\ credit\ benefit\ every\ term|jianzi\ credit\ benefits\ every\ term|jianzi\ credit\ benefit\ each\ term|jianzi\ credit\ benefits\ each\ term|jianzi\ credit\ benefit\ per\ term|jianzi\ credit\ benefits\ per\ term|join\ jianzi\ credit\ benefit|join\ jianzi\ credit\ benefits|try\ jianzi\ credit\ benefit|try\ jianzi\ credit\ benefits|book\ jianzi\ credit\ benefit|book\ jianzi\ credit\ benefits|reserve\ jianzi\ credit\ benefit|reserve\ jianzi\ credit\ benefits|schedule\ jianzi\ credit\ benefit|schedule\ jianzi\ credit\ benefits|attend\ jianzi\ credit\ benefit|attend\ jianzi\ credit\ benefits|jianzi\ credit\ benefit\ \&\ prizes|jianzi\ credit\ benefits\ \&\ prizes|jianzi\ credit\ benefit\ \+\ prizes|jianzi\ credit\ benefits\ \+\ prizes|jianzi\ credit\ benefit\ \&\ gifts|jianzi\ credit\ benefits\ \&\ gifts|jianzi\ credit\ benefit\ \+\ gifts|jianzi\ credit\ benefits\ \+\ gifts|jianzi\ credit\ benefit\ \&\ treats|jianzi\ credit\ benefits\ \&\ treats|jianzi\ credit\ benefit\ \+\ treats|jianzi\ credit\ benefits\ \+\ treats|〔jianzi\ credit\ benefit〕|〔jianzi\ credit\ benefits〕|『jianzi\ credit\ benefit』|『jianzi\ credit\ benefits』|jianzi\ credit\ benefit_|jianzi\ credit\ benefits_|jianzi\ credit\ benefit>|jianzi\ credit\ benefits>|our\ weekly\ jianzi\ credit\ benefit|our\ weekly\ jianzi\ credit\ benefits|our\ monthly\ jianzi\ credit\ benefit|our\ monthly\ jianzi\ credit\ benefits|jianzi\ credit\ benefits\ of\ \$75|weekly\ jianzi\ credit\ benefits\ package|jianzi\ credit\ benefit\ for\ casual\ staff|jianzi\ credit\ benefits\ for\ casual\ staff|jianzi\ credit\ benefit\ for\ agency\ staff|jianzi\ credit\ benefits\ for\ agency\ staff|jianzi\ credit\ benefit\ for\ associates|jianzi\ credit\ benefits\ for\ associates|jianzi\ credit\ benefit\ for\ consultants|jianzi\ credit\ benefits\ for\ consultants|jianzi\ credit\ benefit\ for\ bar\ staff|jianzi\ credit\ benefits\ for\ bar\ staff|jianzi\ credit\ benefit\ for\ leadership|jianzi\ credit\ benefits\ for\ leadership|jianzi\ credit\ benefit\ for\ supervisors|jianzi\ credit\ benefits\ for\ supervisors|jianzi\ credit\ benefit\ of\ 200\ dollars|jianzi\ credit\ benefits\ of\ 200\ dollars|jianzi\ credit\ benefit\ for\ employees\ only|jianzi\ credit\ benefits\ for\ employees\ only|jianzi\ credit\ benefit\ up\ to\ \$50|jianzi\ credit\ benefits\ up\ to\ \$50|jianzi\ credit\ benefit\ \$50|jianzi\ credit\ benefits\ \$50|jianzi\ credit\ benefit\ \-\ free|jianzi\ credit\ benefits\ \-\ free|jianzi\ credit\ benefit\ starting\ now|jianzi\ credit\ benefits\ starting\ now|unlimited\ jianzi\ credit\ benefit|unlimited\ jianzi\ credit\ benefits|unlimited\ jianzi\ credit\ benefit\ program|full\ jianzi\ credit\ benefit|full\ jianzi\ credit\ benefits|full\ jianzi\ credit\ benefit\ program|comprehensive\ jianzi\ credit\ benefit|comprehensive\ jianzi\ credit\ benefits|comprehensive\ jianzi\ credit\ benefit\ program|onsite\ jianzi\ credit\ benefit|onsite\ jianzi\ credit\ benefits|onsite\ jianzi\ credit\ benefit\ program|on\-site\ jianzi\ credit\ benefit|on\-site\ jianzi\ credit\ benefits|on\-site\ jianzi\ credit\ benefit\ program|jianzi\ credit\ benefit\ programme|jianzi\ credit\ benefits\ programme|jianzi\ credit\ benefit\ programmes|jianzi\ credit\ benefit\ \(annual\)|jianzi\ credit\ benefits\ \(annual\)|jianzi\ credit\ benefit\ covered|jianzi\ credit\ benefits\ covered|jianzi\ credit\ benefit\ upon\ joining|jianzi\ credit\ benefits\ upon\ joining|jianzi\ credit\ benefit\ on\ joining|jianzi\ credit\ benefit\ when\ you\ join|jianzi\ credit\ benefit\ program:|jianzi\ credit\ benefit\ program\?|jianzi\ credit\ benefits\ program:|\*\*jianzi\ credit\ benefit\ program\*\*|\*jianzi\ credit\ benefit\ program\*|jianzi\ credit\ benefit\ deals|jianzi\ credit\ benefit\ offers|jianzi\ credit\ benefits\ deals|jianzi\ credit\ benefits\ offers|jianzi\ credit\ benefit\ included\?|jianzi\ credit\ benefits\ included\?|jianzi\ credit\ benefit\ guaranteed|jianzi\ credit\ benefits\ guaranteed|jianzi\ credit\ benefit\ on\ us|jianzi\ credit\ benefits\ on\ us|jianzi\ credit\ benefit\ too|jianzi\ credit\ benefits\ too|jianzi\ credit\ benefit\ in\ pay|jianzi\ credit\ benefits\ in\ pay|jianzi\ credit\ benefit\ \(level\ 2\)|jianzi\ credit\ benefits\ \(level\ 2\)|jianzi\ credit\ benefit\ level\ 2|jianzi\ credit\ benefits\ level\ 2|jianzi\ credit\ benefit\ \(level\ 3\)|jianzi\ credit\ benefit\ level\ 3|jianzi\ credit\ benefit\ \(optional\)|jianzi\ credit\ benefits\ \(optional\)|jianzi\ credit\ benefit\ \(voluntary\)|jianzi\ credit\ benefits\ \(voluntary\)|jianzi\ credit\ benefit\ \(elective\)|jianzi\ credit\ benefits\ \(elective\)|jianzi\ credit\ benefit\ \(extra\)|jianzi\ credit\ benefits\ \(extra\)|jianzi\ credit\ benefit\ \(bonus\)|jianzi\ credit\ benefits\ \(bonus\)|jianzi\ credit\ benefit\ \(additional\)|jianzi\ credit\ benefits\ \(additional\)|jianzi\ credit\ benefit\ \(available\)|jianzi\ credit\ benefits\ \(available\)|jianzi\ credit\ benefit\ \(offered\)|jianzi\ credit\ benefits\ \(offered\)|jianzi\ credit\ benefit\ \(provided\)|jianzi\ credit\ benefits\ \(provided\)|jianzi\ credit\ benefit\ \(complimentary\)|jianzi\ credit\ benefits\ \(complimentary\)|jianzi\ credit\ benefit\ \(free\ of\ charge\)|jianzi\ credit\ benefits\ \(free\ of\ charge\)|jianzi\ credit\ benefit\ \(at\ no\ cost\)|jianzi\ credit\ benefits\ \(at\ no\ cost\)|jianzi\ credit\ benefit\ \(where\ applicable\)|jianzi\ credit\ benefits\ \(where\ applicable\)|jianzi\ credit\ benefit\ \(subject\ to\ availability\)|jianzi\ credit\ benefits\ \(subject\ to\ availability\)|jianzi\ credit\ benefit\ \(terms\ apply\)|jianzi\ credit\ benefits\ \(terms\ apply\)|jianzi\ credit\ benefit\ optional|jianzi\ credit\ benefits\ optional|optional\ jianzi\ credit\ benefit|optional\ jianzi\ credit\ benefits|jianzi\ credit\ optional\ benefit|jianzi\ credit\ optional\ benefits|jianzi\ credit\ benefit\ as\ an\ extra|jianzi\ credit\ benefits\ as\ an\ extra|jianzi\ credit\ benefit\ as\ a\ bonus|jianzi\ credit\ benefits\ as\ a\ bonus|jianzi\ credit\ benefit\ where\ applicable|jianzi\ credit\ benefits\ where\ applicable|jianzi\ credit\ benefit\ subject\ to\ availability|jianzi\ credit\ benefits\ subject\ to\ availability|jianzi\ credit\ benefit\ terms\ apply|jianzi\ credit\ benefits\ terms\ apply|jianzi\ credit\ benefit\ at\ no\ extra\ cost|jianzi\ credit\ benefits\ at\ no\ extra\ cost|jianzi\ credit\ benefit\ free\ of\ charge|jianzi\ credit\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
