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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jig\ credit\ benefit|jig\ credit\ benefit\ program|jig\ credit\ provided\ benefit|jig\ credit\ allowance\ benefit|jig\ credit\ stipend\ benefit|jig\ credit\ coverage\ benefit|jig\ credit\ perk\ benefit\ program|jig\ credit\ access\ benefit\ program|jig\ credit\ benefit\ provided|employee\ jig\ credit\ benefit|jig\ credit\ benefit\ program\ provided|jig\ credit\ benefits|jig\ credit\ benefit\ included|jig\ credit\ benefit\ package|includes\ jig\ credit\ benefit|free\ jig\ credit\ benefit|jig\ credit\ benefit\-program|jig\-credit\ benefit\-program|jig\ credit\ benefit\ plan|jig\ credit\ benefit\ offered|jig\ credit\ benefits\ program|jig\ credit\-benefit|jig\-credit\ benefit|jig\-credit\-benefit|jig\ credit\-benefit\ program|jig\ credit\ benefits\ package|employee\ jig\ credit\ benefits|jig\ credit\ benefits\ included|jig\-credit\ benefits|jig\ credit\ benefits\ plan|jig\ credit\ benefits\ offered|includes\ jig\ credit\ benefits|free\ jig\ credit\ benefits|a\ jig\ credit\ benefit|the\ jig\ credit\ benefit|\(jig\ credit\ benefit\)|jig\ credit\ benefit\?|jig\ credit\ benefit:|jig\ credit\ benefits\ program\ provided|jig–credit\ benefit|a\ jig\ credit\ benefits|the\ jig\ credit\ benefits|free\ jig\ credit\ benefits\ program|includes\ jig\ credit\ benefit\ program|free\ jig\ credit\ benefit\ program|jig\ credit\ benefit\ available|jig\ credit\ benefits\ available|employee\ jig\ credit\ benefits\ program|our\ jig\ credit\ benefit|with\ jig\ credit\ benefit|jig\ credit–benefit|jig\ credit\ benefit\ for\ employees|jig\ credit\ benefits\ for\ employees|jig\ credit\ benefit\ for\ all\ employees|jig\ credit\ benefits\ for\ all\ employees|jig\ credit\ benefit\ for\ staff|jig\ credit\ benefits\ for\ staff|jig\ credit\ benefit\ for\ all\ staff|jig\ credit\ benefits\ for\ all\ staff|jig—credit\ benefit|jig\ credit—benefit|jig—credit\ benefits|jig\ credit—benefits|jig–credit\ benefits|jig\ credit–benefits|jig\ credit\-benefits|jig\-credit\-benefits|jig\ credit\-benefits\ program|jig\-credit\ benefits\ program|jig\-credit\ benefit\ program|jig\-credit\ benefit\ plan|jig\-credit\ benefits\ plan|jig\ credit\ benefit\ programs|jig\ credit\ benefits\ programs|jig\ credit\ benefits\-program|jig–credit\ benefit\ program|jig—credit\ benefit\ program|a\ jig\ credit\ benefit\ program|the\ jig\ credit\ benefit\ program|a\ jig\ credit\ benefits\ program|jig–credit–benefit|jig–credit–benefits|jig—credit—benefit|jig\ credit\ benefit\ for\ team|jig\ credit\ benefits\ for\ team|jig\ credit\ benefit\ for\ the\ team|jig\ credit\ benefits\ for\ the\ team|including\ jig\ credit\ benefit|including\ jig\ credit\ benefits|includes\ a\ jig\ credit\ benefit|includes\ the\ jig\ credit\ benefit|including\ a\ jig\ credit\ benefit|including\ the\ jig\ credit\ benefit|your\ jig\ credit\ benefit|jig\ credit\ benefit\ packages|jig\ credit\ benefit\ plans|jig\ credit\ benefits\ packages|jig\ credit\ benefits\ plans|jig\ credit\ benefit\ for\ everyone|jig\ credit\ benefits\ for\ everyone|jig\ credit\ benefit\ for\ members|jig\ credit\ benefit\ for\ workers|jig—credit—benefits|jig\ credit\ benefit\ for\ team\ members|jig\ credit\ benefits\ for\ team\ members|jig\ credit\ benefit\ for\ the\ team\ members|jig\ credit\ benefits\ for\ the\ team\ members|jig\ credit\ benefit\ for\ all\ team\ members|jig\ credit\ benefit\ for\ colleagues|jig\ credit\ benefits\ for\ colleagues|jig\ credit\ benefit\ for\ teammates|jig\ credit\ benefits\ for\ teammates|jig\ credit\ benefits\ for\ workers|jig\ credit\ benefit\ for\ all\ workers|jig\ credit\ benefit\ for\ personnel|jig\ credit\ benefits\ for\ personnel|jig\ credit\ benefits\ for\ all\ workers|jig\ credit\ benefits\ for\ all\ team\ members|jig\ credit\ benefit\ for\ all\ colleagues|jig\ credit\ benefits\ for\ all\ colleagues|jig\ credit\ benefit\ for\ all\ teammates|jig\ credit\ benefits\ for\ all\ teammates|jig\ credit\ benefit\ for\ all\ personnel|jig\ credit\ benefits\ for\ all\ personnel|jig\ credit\ benefits\ for\ all\ members|jig\ credit\ benefit\ for\ all\ members|jig\ credit\ benefit\ program\ for\ employees|jig\ credit\ benefits\ program\ for\ employees|jig\ credit\ benefit\ plan\ for\ staff|jig\ credit\ benefits\ plan\ for\ staff|jig\ credit\ benefit\ program\ for\ staff|jig\ credit\ benefit\ plan\ for\ employees|jig\ credit\ benefits\ program\ for\ staff|jig\ credit\ benefits\ plan\ for\ employees|jig\ credit\ benefit\ for\ our\ staff|jig\ credit\ benefits\ for\ our\ staff|jig\ credit\ benefit\ for\ our\ team|jig\ credit\ benefits\ for\ our\ team|jig\ credit\ benefit\ for\ our\ employees|employee\ jig\ credit\ benefit\ program|employee\ jig\ credit\ benefit\ plan|employees\ jig\ credit\ benefit\ program|staff\ jig\ credit\ benefit\ program|monthly\ jig\ credit\ benefit|monthly\ jig\ credit\ benefits|monthly\ jig\ credit\ benefit\ program|monthly\ jig\ credit\ benefits\ program|monthly\ jig\ credit\ benefit\ plan|monthly\ jig\ credit\ benefits\ plan|free\ jig\ credit\ benefit\ plan|free\ jig\ credit\ benefits\ plan|jig\ credit\ benefit\ plan\ provided|jig\ credit\ benefits\ plan\ provided|jig\ credit\ benefit\ package\ provided|our\ jig\ credit\ benefits|jig\-credit\ benefit\ for\ staff|jig\-credit\ benefits\ for\ staff|jig\-credit\ benefit\ for\ employees|jig\-credit\ benefit\ for\ team|jig\-credit\ benefit\ for\ all\ employees|jig\-credit\ benefit\ for\ all\ staff|jig\ credit\ benefit\ for\ contractors|jig\ credit\ benefits\ for\ contractors|jig\ credit\ benefit\ scheme|jig\ credit\ benefits\ scheme|a\ jig\-credit\-benefit|a\ jig\-credit\ benefit|a\ jig\ credit\-benefit|the\ jig\-credit\-benefit|the\ jig\-credit\ benefits|the\ jig\ credit\-benefits|the\ jig\-credit\-benefits|jig\-credit\ benefits\ programs|jig\-credit\-benefits\ programs|jig\ credit\-benefits\ programs|annual\ jig\ credit\ benefit|annual\ jig\ credit\ benefits|annual\ jig\ credit\ benefit\ program|annual\ jig\ credit\ benefit\ plan|jig\ credit\ benefit\ for\ interns|jig\ credit\ benefits\ for\ interns|jig\ credit\ benefit\ program\ for\ interns|generous\ jig\ credit\ benefit|generous\ jig\ credit\ benefits|jig\ credit\ benefit\ for\ you|jig\ credit\ benefits\ for\ you|with\ a\ jig\ credit\ benefit|with\ a\ jig\ credit\ benefits|jig\ credit\ benefit\ program\ for\ team|jig\ credit\ benefits\ program\ for\ team|jig\ credit\ benefit\ plan\ for\ team|jig\ credit\ benefits\ plan\ for\ team|jig\ credit\ benefit\ program\ for\ the\ team|jig\ credit\ benefit\ plan\ for\ the\ team|jig\ credit\ benefit\ program\ for\ our\ team|jig\ credit\ benefit\ plan\ for\ our\ team|jig\ credit\ benefit\ package\ for\ team|jig\ credit\ benefits\ package\ for\ team|jig\ credit\ benefit\ programs\ for\ team|jig\ credit\ benefit\ plans\ for\ team|jig\ credit\ benefit\ for\ new\ hires|jig\ credit\ benefits\ for\ new\ hires|jig\ credit\ benefit\ program\ for\ new\ hires|quarterly\ jig\ credit\ benefit|quarterly\ jig\ credit\ benefits|quarterly\ jig\ credit\ benefit\ program|quarterly\ jig\ credit\ benefit\ plan|jig\ credits\ benefit|jig\ credits\ benefits|jig\ credit\ benefit\ monthly|jig\ credit\ benefits\ monthly|wellness\ jig\ credit\ benefit|jig\ credit\ benefit\.\.\.|jig\ credit\ benefit\ program\ for\ all\ employees|jig\ credit\ benefit\ plan\ for\ all\ staff|jig\ credit\ benefit\ package\ for\ employees|jig\ credit\ benefit\ program\ for\ contractors|jig\ credit\ benefit\ scheme\ for\ employees|jig\ credit\ benefit\ available\ for\ employees|jig\ credit\ benefit\ included\ for\ staff|jig\ credit\ benefit\ stipend|jig\ credit\ benefit\ of\ \$100|jig\ credit\ benefits\ program\ for\ all\ employees|jig\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ jig\ credit\ benefit|free\ monthly\ jig\ credit\ benefits|monthly\ free\ jig\ credit\ benefit|free\ weekly\ jig\ credit\ benefit|free\ annual\ jig\ credit\ benefit|free\ quarterly\ jig\ credit\ benefit|weekly\ jig\ credit\ benefit|weekly\ jig\ credit\ benefits|daily\ jig\ credit\ benefit|daily\ jig\ credit\ benefits|generous\ jig\ credit\ benefit\ program|generous\ jig\ credit\ benefits\ program|generous\ jig\ credit\ benefit\ plan|generous\ jig\ credit\ benefit\ package|monthly\ jig\ credit\ benefit\ package|monthly\ jig\ credit\ benefits\ package|annual\ jig\ credit\ benefit\ package|quarterly\ jig\ credit\ benefit\ package|weekly\ jig\ credit\ benefit\ package|monthly\ jig\ credit\ stipend\ benefit|jig\ credit\ benefit\ entitlement|jig\ credit\ benefits\ entitlement|jig\ credit\ benefit\ offer|jig\ credit\ benefits\ offer|jig\ credit\ benefit\ perk|jig\ credit\ benefits\ perk|jig\ credit\ benefit\ available\ for\ staff|jig\ credit\ benefit\ \(included\)|jig\ credit\ benefits\ \(included\)|free\ jig\ credit\ benefit\ for\ staff|free\ jig\ credit\ benefits\ for\ staff|free\ jig\ credit\ benefit\ for\ employees|free\ jig\ credit\ benefits\ for\ employees|free\ jig\ credit\ benefit\ for\ team|free\ jig\ credit\ benefit\ for\ all\ staff|free\ jig\ credit\ benefit\ for\ our\ staff|free\ jig\ credit\ benefit\ for\ our\ team|our\ jig\ credit\ benefit\ program|our\ jig\ credit\ benefits\ program|our\ jig\ credit\ benefit\ plan|our\ jig\ credit\ benefits\ plan|our\ jig\ credit\ benefit\ package|our\ jig\ credit\ benefits\ package|your\ jig\ credit\ benefit\ program|your\ jig\ credit\ benefit\ plan|jig\ credit\ benefit\ for\ remote\ staff|jig\ credit\ benefits\ for\ remote\ staff|jig\ credit\ benefit\ for\ remote\ employees|jig\ credit\ benefits\ for\ remote\ employees|jig\ credit\ benefit\ for\ remote\ team|jig\ credit\ benefit\ for\ remote\ workers|jig\ credit\ benefit\ for\ remote\ team\ members|remote\ jig\ credit\ benefit|remote\ jig\ credit\ benefits|remote\ jig\ credit\ benefit\ program|jig\ credit\ benefit\ for\ hybrid\ staff|jig\ credit\ benefit\ for\ hybrid\ employees|hybrid\ jig\ credit\ benefit|jig\ credit\ benefit\ for\ on\-site\ staff|staff\ jig\ credit\ benefit|staff\ jig\ credit\ benefits|jig\ credit\ benefit\ schemes|jig\ credit\ benefits\ schemes|jig\ credit\ benefit\ of\ \$50|jig\ credit\ benefits\ of\ \$50|jig\ credit\ benefit\ of\ \$25|jig\ credit\ benefit\ of\ \$200|monthly\ free\ jig\ credit\ benefits|free\ monthly\ jig\ credit\ benefit\ program|with\ jig\ credit\ benefits|with\ the\ jig\ credit\ benefit|with\ the\ jig\ credit\ benefits|our\ jig\ credit\ benefit\ for\ staff|our\ jig\ credit\ benefits\ for\ staff|our\ jig\ credit\ benefit\ for\ employees|our\ jig\ credit\ benefit\ for\ team|your\ jig\ credit\ benefit\ for\ staff|jig\ credit\ benefits\ provided|jig\ credit\ benefit\ provided\ for\ staff|weekly\ jig\ credit\ benefit\ program|weekly\ jig\ credit\ benefits\ program|weekly\ jig\ credit\ benefit\ plan|daily\ jig\ credit\ benefit\ program|jig\ credit\ benefit\ for\ part\-timers|jig\ credit\ benefits\ for\ part\-timers|jig\ credit\ benefit\ for\ part\-time\ staff|jig\ credit\ benefit\ for\ full\-time\ staff|complimentary\ jig\ credit\ benefit|complimentary\ jig\ credit\ benefits|jig\ credit\ benefit\ for\ vendors|jig\ credit\ benefits\ for\ vendors|jig\ credit\ benefit\ onsite|jig\ credit\ benefits\ onsite|jig\ credit\ benefit\ on\-site|jig\ credit\ benefit\ for\ seasonal\ staff|jig\ credit\ benefits\ for\ seasonal\ staff|jig\ credit\ benefit\ for\ temporary\ staff|jig\ credit\ benefits\ for\ temporary\ staff|jig\ credit\ benefit\ for\ contract\ staff|jig\ credit\ benefits\ for\ contract\ staff|jig\ credit\ benefits\ for\ on\-site\ staff|jig\ credit\ benefits\ for\ on\-site\ employees|jig\ credit\ benefits\ for\ hybrid\ staff|jig\ credit\ benefits\ for\ hybrid\ employees|jig\ credit\ benefit\ for\ hybrid\ team|jig\ credit\ benefits\ for\ hybrid\ team|jig\ credit\ benefits\ for\ remote\ workers|jig\ credit\ benefit\ for\ on\-site\ team|jig\ credit\ benefits\ for\ on\-site\ team|jig\ credit\ benefit\ for\ on\-site\ workers|jig\ credit\ benefits\ for\ on\-site\ workers|jig\ credit\ benefit\ included\ for\ everyone|jig\ credit\ benefits\ included\ for\ everyone|jig\ credit\ benefit\ \(free\)|jig\ credit\ benefits\ \(free\)|jig\ credit\ benefit\ for\ seasonal\ employees|jig\ credit\ benefit\ for\ temporary\ employees|seasonal\ jig\ credit\ benefit|temporary\ jig\ credit\ benefit|jig\ credit\ benefit\ for\ seasonal\ workers|jig\ credit\ benefits\ for\ seasonal\ workers|jig\ credit\ benefit\ for\ contract\ workers|jig\ credit\ benefits\ for\ contract\ workers|jig\ credit\ benefit\ for\ hybrid\ workers|jig\ credit\ benefits\ for\ hybrid\ workers|jig\ credit\ benefit\ options|jig\ credit\ benefits\ options|jig\ credit\ benefit\ option|jig\ credit\ benefit\ for\ volunteers|jig\ credit\ benefits\ for\ volunteers|jig\ credit\ benefits\?|jig\ credit\ benefits:|jig\ credit\ benefits\.|jig\ credit\ benefits!|jig\ credit\ benefits\)|jig\ credit\ benefit\ included\ for\ all|employees\ jig\ credit\ benefit|employees\ jig\ credit\ benefits|a\ jig\ credit\ benefit\ for\ employees|a\ jig\ credit\ benefit\ for\ staff|the\ jig\ credit\ benefit\ for\ employees|the\ jig\ credit\ benefit\ for\ staff|jig\ credit\ benefit\ for\ the\ whole\ team|jig\ credit\ benefits\ for\ the\ whole\ team|jig\ credit\ benefit\ for\ everybody|jig\ credit\ benefits\ for\ everybody|paid\ jig\ credit\ benefit|paid\ jig\ credit\ benefits|jig\ credit\ benefit\ reimbursement|jig\ credit\ benefits\ reimbursement|jig\ credit\ benefit\ for\ new\ staff|jig\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ jig\ credit\ benefit|includes\ generous\ jig\ credit\ benefit|jig\ credit\ benefit\ for\ new\ employees|jig\ credit\ benefits\ for\ new\ employees|jig\ credit\ benefit\ for\ all|jig\ credit\ benefits\ for\ all|jig\ credit\ benefit\ for\ the\ staff|jig\ credit\ benefits\ for\ the\ staff|jig\ credit\ benefit\ for\ the\ employees|jig\ credit\ benefits\ for\ the\ employees|jig\ credit\ benefit\ for\ people|jig\ credit\ benefits\ for\ people|jig\ credit\ benefit\ for\ the\ office|jig\ credit\ benefits\ for\ the\ office|offers\ jig\ credit\ benefit|offers\ jig\ credit\ benefits|jig\ credit\ benefit\ at\ no\ cost|jig\ credit\ benefits\ at\ no\ cost|jig\ credit\ benefit\ annually|jig\ credit\ benefits\ annually|jig\ credit\ benefit\ yearly|jig\ credit\ benefits\ yearly|jig\ credit\ benefit\ for\ staff\ members|jig\ credit\ benefits\ for\ staff\ members|jig\ credit\ benefit\ of\ \$75|jig\ credit\ benefit\ of\ \$150|jig\ credit\ benefit\ of\ \$1000|yearly\ jig\ credit\ benefit|yearly\ jig\ credit\ benefits|we\ offer\ a\ jig\ credit\ benefit|we\ offer\ jig\ credit\ benefit|jig\ credit\ benefit\ applies|jig\ credit\ benefits\ apply|jig\ credit\ benefit\ eligibility|jig\ credit\ benefits\ eligibility|jig\ credit\ benefit\ for\ freelancers|jig\ credit\ benefits\ for\ freelancers|jig\ credit\ benefit\ for\ gig\ workers|jig\ credit\ benefit\ for\ shift\ workers|jig\ credit\ benefit\ for\ night\ staff|jig\ credit\ benefit\ for\ weekend\ staff|jig\ credit\ benefit\ for\ hourly\ staff|jig\ credit\ benefit\ for\ managers|jig\ credit\ benefit\ for\ directors|jig\ credit\ benefit\ for\ drivers|jig\ credit\ benefit\ for\ nurses|jig\ credit\ benefit\ for\ trainees|jig\ credit\ benefit\ for\ part\-time\ workers|jig\ credit\ benefits\ for\ part\-time\ workers|jig\ credit\ benefit\ for\ full\-time\ workers|jig\ credit\ benefits\ for\ full\-time\ workers|jig\ credit\ benefit\ for\ our\ contractors|jig\ credit\ benefits\ for\ our\ contractors|jig\ credit\ benefit\ of\ \$250|jig\ credit\ benefit\ of\ \$300|jig\ credit\ benefit\ worth\ \$100|jig\ credit\ benefit\ worth\ \$500|jig\ credit\ benefit\ up\ to\ \$100|jig\ credit\ benefits\ up\ to\ \$100|jig\ credit\ benefit\ \(monthly\)|jig\ credit\ benefits\ \(monthly\)|jig\ credit\ benefit\ \(remote\)|jig\ credit\ benefit\ \(for\ employees\)|jig\ credit\ benefit\ subsidy|jig\ credit\ benefit\ discount|jig\ credit\ benefit\ voucher|subsidized\ jig\ credit\ benefit|subsidized\ jig\ credit\ benefits|company\ jig\ credit\ benefit|company\ jig\ credit\ benefits|jig\ credit\ benefit\ –\ program|jig\ credit\ benefit\ –\ included|jig\ credit\ benefit!!|jig\ credit\ benefits!!|jig\ credit\ benefit!\?|jig\ credit\ benefit\ for\ students|jig\ credit\ benefits\ for\ students|jig\ credit\ benefit\ for\ learners|jig\ credit\ benefits\ for\ learners|jig\ credit\ benefit\ for\ pupils|jig\ credit\ benefit\ for\ teachers|jig\ credit\ benefit\ for\ parents|jig\ credit\ benefit\ for\ graduates|jig\ credit\ benefit\ for\ alumni|jig\ credit\ benefit\ for\ a\ student|student\ jig\ credit\ benefit|student\ jig\ credit\ benefits|jig\ credit\ benefit\ credit|jig\ credit\ benefits\ credit|jig\ credit\ benefit\ credits|jig\ credit\ benefit\ worth\ \$250|jig\ credit\ benefits\ worth\ \$250|jig\ credit\ benefit\ worth\ \$50|jig\ credit\ benefit\ worth\ \$200|jig\ credit\ benefit\ worth\ \$75|jig\ credit\ benefit\ worth\ \$150|jig\ credit\ benefit\ of\ \$500|jig\ credit\ benefits\ of\ \$500|jig\ credit\ benefit\ up\ to\ \$250|jig\ credit\ benefits\ up\ to\ \$250|jig\ credit\ benefit\ allowance|jig\ credit\ benefits\ allowance|jig\ credit\ benefit\ cashback|jig\ credit\ benefit\ rebate|jig\ credit\ benefit\ refund|jig\ credit\ benefit\-programs|jig\ credit\ benefits\-programs|jig\ credit\ benefit\-plans|jig\ credit\ benefit\-packages|jig\ credit\ benefit–program|jig\ credit\ benefit–programs|jig\ credit\ benefit–plan|jig\ credit\ benefit–plans|jig\ credit\ benefit–package|jig\ credit\ benefit–packages|jig\ credit\ benefits–program|jig\ credit\ benefits–programs|jig\ credit\ benefit—program|jig\ credit\ benefit—programs|jig\ credit\ benefit—plan|jig\ credit\ benefit—package|jig\ credit\ benefit\ \(staff\)|jig\ credit\ benefits\ \(staff\)|jig\ credit\ benefit\ \(employees\)|jig\ credit\ benefit\ \(team\)|jig\ credit\ benefit\ \(all\ staff\)|jig\ credit\ benefit\ \(everyone\)|jig\ credit\ benefit\ \(for\ staff\)|no\ jig\ credit\ benefit|no\ jig\ credit\ benefits|jig\ credit\ benefit\ policy|jig\ credit\ benefits\ policy|jig\ credit\ benefit\ policies|jig\ credit\ benefits–plan|jig\ credit\ benefits–plans|jig\ credit\ benefits–package|jig\ credit\ benefits–packages|jig\ credit\ benefits—program|jig\ credit\ benefits—programs|jig\ credit\ benefits—plan|jig\ credit\ benefits—plans|jig\ credit\ benefits—package|jig\ credit\ benefits—packages|jig\ credit\ benefit—plans|jig\ credit\ benefit—packages|jig\ credit\ benefit\-perk|jig\ credit\ benefit\-perks|jig\ credit\ benefits\-perk|jig\ credit\ benefit\-scheme|jig\ credit\ benefit\-schemes|jig\ credit\ benefit\-option|jig\ credit\ benefit\-options|jig\ credit\ benefit\-policy|jig\ credit\ benefit\-policies|jig\ credit\ benefit\-entitlement|jig\ credit\ benefit\-reimbursement|jig\ credit\ benefit\-stipend|jig\ credit\ benefit\-allowance|a\ jig\ credit\ benefit\ plan|a\ jig\ credit\ benefit\ plans|a\ jig\ credit\ benefit\ package|a\ jig\ credit\ benefit\ packages|a\ jig\ credit\ benefits\ plan|a\ jig\ credit\ benefits\ package|a\ jig\ credit\ benefit\ perk|a\ jig\ credit\ benefit\ scheme|a\ jig\ credit\ benefit\ policy|the\ jig\ credit\ benefit\ plan|the\ jig\ credit\ benefit\ package|the\ jig\ credit\ benefits\ plan|the\ jig\ credit\ benefits\ package|the\ jig\ credit\ benefit\ perk|the\ jig\ credit\ benefit\ scheme|jig\ credit\ benefit\ today|jig\ credit\ benefits\ today|jig\ credit\ benefit\ now|jig\ credit\ benefits\ now|jig\ credit\ benefit\ plan\ today|jig\ credit\ benefit\ program\ today|jig\ credit\ benefit\ of\ \$400|jig\ credit\ benefits\ of\ \$400|jig\ credit\ benefit\ worth\ \$400|jig\ credit\ benefits\ worth\ \$400|jig\ credit\ benefit\ up\ to\ \$400|jig\ credit\ benefits\ up\ to\ \$400|jig\ credit\ benefit\ of\ \$600|jig\ credit\ benefits\ of\ \$600|jig\ credit\ benefit\ worth\ \$600|jig\ credit\ benefits\ worth\ \$600|jig\ credit\ benefit\ up\ to\ \$600|jig\ credit\ benefits\ up\ to\ \$600|jig\ credit\ benefit\ of\ \$800|jig\ credit\ benefits\ of\ \$800|jig\ credit\ benefit\ worth\ \$800|jig\ credit\ benefits\ worth\ \$800|jig\ credit\ benefit\ up\ to\ \$800|jig\ credit\ benefits\ up\ to\ \$800|jig\ credit\ benefit\ for\ dads|jig\ credit\ benefits\ for\ dads|jig\ credit\ benefit\ for\ fathers|jig\ credit\ benefits\ for\ fathers|jig\ credit\ benefits\ for\ parents|jig\ credit\ benefit\ for\ crew|jig\ credit\ benefits\ for\ crew|jig\ credit\ benefit\ for\ aides|jig\ credit\ benefits\ for\ aides|jig\ credit\ benefit\ for\ temps|jig\ credit\ benefits\ for\ temps|jig\ credit\ benefit\ for\ helpers|jig\ credit\ benefits\ for\ helpers|jig\ credit\ benefit\ for\ apprentices|jig\ credit\ benefits\ for\ apprentices|jig\ credit\ benefit\ for\ applicants|jig\ credit\ benefits\ for\ applicants|jig\ credit\ benefit\ for\ candidates|jig\ credit\ benefits\ for\ candidates|jig\ credit\ benefit\ for\ executives|jig\ credit\ benefits\ for\ executives|jig\ credit\ benefit\ bonus|jig\ credit\ benefits\ bonus|jig\ credit\ benefit\ grant|jig\ credit\ benefits\ grant|jig\ credit\ benefit\ points|jig\ credit\ benefits\ points|jig\ credit\ benefit\ reward|jig\ credit\ benefits\ reward|jig\ credit\ benefit\ coverage|jig\ credit\ benefits\ coverage|jig\ credit\ benefit\ fund|jig\ credit\ benefits\ fund|jig\ credit\ benefit\ support|jig\ credit\ benefits\ support|additional\ jig\ credit\ benefit|additional\ jig\ credit\ benefits|extra\ jig\ credit\ benefit|extra\ jig\ credit\ benefits|jig\ credit\ benefit\ \$400|jig\ credit\ benefits\ \$400|jig\ credit\ benefit\ \$600|jig\ credit\ benefits\ \$600|jig\ credit\ benefit\ \$800|jig\ credit\ benefits\ \$800|jig\ credit\ benefit\ \$900|jig\ credit\ benefits\ \$900|jig\ credit\ benefit\ of\ \$900|jig\ credit\ benefits\ of\ \$900|jig\ credit\ benefit\ worth\ \$900|jig\ credit\ benefits\ worth\ \$900|jig\ credit\ benefit\ up\ to\ \$900|jig\ credit\ benefits\ up\ to\ \$900|jig\ credit\ benefit\ for\ moms|jig\ credit\ benefits\ for\ moms|jig\ credit\ benefit\ for\ mothers|jig\ credit\ benefits\ for\ mothers|jig\ credit\ benefit\ for\ kids|jig\ credit\ benefits\ for\ kids|jig\ credit\ benefit\ for\ children|jig\ credit\ benefits\ for\ children|jig\ credit\ benefit\ for\ seniors|jig\ credit\ benefits\ for\ seniors|jig\ credit\ benefit\ for\ retirees|jig\ credit\ benefits\ for\ retirees|jig\ credit\ benefit\ for\ veterans|jig\ credit\ benefits\ for\ veterans|jig\ credit\ benefit\ for\ spouses|jig\ credit\ benefits\ for\ spouses|jig\ credit\ benefit\ for\ partners|jig\ credit\ benefits\ for\ partners|jig\ credit\ benefit\ for\ families|jig\ credit\ benefits\ for\ families|jig\ credit\ benefit\ for\ dependents|jig\ credit\ benefits\ for\ dependents|jig\ credit\ benefit\ card|jig\ credit\ benefits\ card|jig\ credit\ benefit\ pass|jig\ credit\ benefits\ pass|jig\ credit\ benefit\ access|jig\ credit\ benefits\ access|jig\ credit\ benefit\ entry|jig\ credit\ benefits\ entry|jig\ credit\ benefit\ \$1000|jig\ credit\ benefits\ \$1000|jig\ credit\ benefit\ worth\ \$1000|jig\ credit\ benefits\ worth\ \$1000|jig\ credit\ benefit\ up\ to\ \$1000|jig\ credit\ benefits\ up\ to\ \$1000|jig\ credit\ benefit\ \$125|jig\ credit\ benefits\ \$125|jig\ credit\ benefit\ \$175|jig\ credit\ benefits\ \$175|jig\ credit\ benefit\ for\ grandparents|jig\ credit\ benefits\ for\ grandparents|jig\ credit\ benefit\ for\ toddlers|jig\ credit\ benefits\ for\ toddlers|jig\ credit\ benefit\ for\ infants|jig\ credit\ benefits\ for\ infants|jig\ credit\ benefit\ for\ babies|jig\ credit\ benefits\ for\ babies|jig\ credit\ benefit\ for\ teens|jig\ credit\ benefits\ for\ teens|jig\ credit\ benefit\ for\ teenagers|jig\ credit\ benefits\ for\ teenagers|jig\ credit\ benefit\ for\ adults|jig\ credit\ benefits\ for\ adults|jig\ credit\ benefit\ for\ women|jig\ credit\ benefits\ for\ women|jig\ credit\ benefit\ for\ men|jig\ credit\ benefits\ for\ men|jig\ credit\ benefit\ for\ girls|jig\ credit\ benefits\ for\ girls|jig\ credit\ benefit\ for\ boys|jig\ credit\ benefits\ for\ boys|jig\ credit\ benefit\ ticket|jig\ credit\ benefits\ ticket|jig\ credit\ benefits\ voucher|jig\ credit\ benefit\ membership|jig\ credit\ benefits\ membership|jig\ credit\ benefit\ subscription|jig\ credit\ benefits\ subscription|jig\ credit\ benefit\ \$1500|jig\ credit\ benefits\ \$1500|jig\ credit\ benefit\ worth\ \$1500|jig\ credit\ benefits\ worth\ \$1500|jig\ credit\ benefit\ up\ to\ \$1500|jig\ credit\ benefits\ up\ to\ \$1500|jig\ credit\ benefit\ \$225|jig\ credit\ benefits\ \$225|jig\ credit\ benefit\ \$275|jig\ credit\ benefits\ \$275|jig\ credit\ benefit\ is\ included|jig\ credit\ benefits\ are\ included|jig\ credit\ benefit\ is\ provided|jig\ credit\ benefits\ are\ provided|jig\ credit\ benefit\ \-\ included|jig\ credit\ benefits\ \-\ included|jig\ credit\ benefit\ \-\ provided|jig\ credit\ benefits\ \-\ provided|a\ monthly\ jig\ credit\ benefit|a\ monthly\ jig\ credit\ benefits|the\ monthly\ jig\ credit\ benefit|jig\ credit\ benefit\ per\ month|jig\ credit\ benefits\ per\ month|jig\ credit\ benefit\ per\ year|jig\ credit\ benefits\ per\ year|jig\ credit\ benefit\ \(worth\ \$100\)|jig\ credit\ benefits\ \(worth\ \$100\)|jig\ credit\ benefit\ \&\ more|jig\ credit\ benefits\ \&\ more|jig\ credit\ benefit\ from\ day\ one|jig\ credit\ benefits\ from\ day\ one|jig\ credit\ benefit\ for\ every\ employee|jig\ credit\ benefits\ for\ every\ employee|jig\ credit\ benefit\ for\ each\ employee|jig\ credit\ benefits\ for\ each\ employee|jig\ credit\ benefit\ for\ every\ worker|jig\ credit\ benefits\ for\ every\ worker|jig\ credit\ benefit\ for\ each\ worker|jig\ credit\ benefits\ for\ each\ worker|jig\ credit\ benefit\ for\ employee|jig\ credit\ benefits\ for\ employee|jig\ credit\ benefit\ for\ worker|jig\ credit\ benefits\ for\ worker|jig\ credit\ benefit\ for\ all\ the\ staff|jig\ credit\ benefits\ for\ all\ the\ staff|jig\ credit\ benefit\ for\ all\ the\ employees|jig\ credit\ benefits\ for\ all\ the\ employees|jig\ credit\ benefit\ perks|jig\ credit\ benefits\ perks|jig\ credit\ benefit\ weekly|jig\ credit\ benefits\ weekly|jig\ credit\ benefit\ \$700|jig\ credit\ benefits\ \$700|jig\ credit\ benefit\ \$500|jig\ credit\ benefits\ \$500|jig\ credit\ benefit\ worth\ \$950|jig\ credit\ benefits\ worth\ \$950|jig\ credit\ benefit\ worth\ \$700|jig\ credit\ benefits\ worth\ \$700|jig\ credit\ benefit\ up\ to\ \$700|jig\ credit\ benefits\ up\ to\ \$700|jig\ credit\ benefit\ for\ sons|jig\ credit\ benefits\ for\ sons|jig\ credit\ benefit\ for\ daughters|jig\ credit\ benefits\ for\ daughters|jig\ credit\ benefit\ for\ siblings|jig\ credit\ benefits\ for\ siblings|jig\ credit\ benefit\ for\ brothers|jig\ credit\ benefits\ for\ brothers|jig\ credit\ benefit\ for\ sisters|jig\ credit\ benefits\ for\ sisters|jig\ credit\ benefit\ for\ husbands|jig\ credit\ benefits\ for\ husbands|jig\ credit\ benefit\ for\ wives|jig\ credit\ benefits\ for\ wives|jig\ credit\ benefit\ for\ grandchildren|jig\ credit\ benefits\ for\ grandchildren|jig\ credit\ benefit\ for\ nieces|jig\ credit\ benefits\ for\ nieces|jig\ credit\ benefit\ for\ nephews|jig\ credit\ benefits\ for\ nephews|jig\ credit\ benefit\ for\ uncles|jig\ credit\ benefits\ for\ uncles|jig\ credit\ benefit\ for\ aunts|jig\ credit\ benefits\ for\ aunts|jig\ credit\ benefit\ for\ cousins|jig\ credit\ benefits\ for\ cousins|jig\ credit\ benefit\ wallet|jig\ credit\ benefits\ wallet|jig\ credit\ benefit\ gift|jig\ credit\ benefits\ gift|jig\ credit\ benefit\ coupon|jig\ credit\ benefits\ coupon|jig\ credit\ benefit\ deal|jig\ credit\ benefits\ deal|jig\ credit\ benefit\ credit\ card|jig\ credit\ benefits\ credit\ card|jig\ credit\ benefit\ gift\ card|jig\ credit\ benefits\ gift\ card|jig\ credit\ benefit\ \$2000|jig\ credit\ benefits\ \$2000|jig\ credit\ benefit\ worth\ \$2000|jig\ credit\ benefits\ worth\ \$2000|jig\ credit\ benefit\ up\ to\ \$2000|jig\ credit\ benefits\ up\ to\ \$2000|jig\ credit\ benefit\ \$325|jig\ credit\ benefits\ \$325|jig\ credit\ benefit\ \$375|jig\ credit\ benefits\ \$375|jig\ credit\ benefit…|jig\ credit\ benefits…|jig\ credit\ benefit\ …|jig\ credit\ benefits\ …|jig\ credit\ benefit\-|jig\ credit\ benefits\-|jig\ credit\ benefit\ \-|jig\ credit\ benefits\ \-|jig\ credit\ benefit–|jig\ credit\ benefits–|jig\ credit\ benefit—|jig\ credit\ benefits—|jig\ credit\ benefit\ wallet\ for\ employees|jig\ credit\ benefits\ wallet\ for\ employees|jig\ credit\ benefit\ wallet\ for\ staff|jig\ credit\ benefits\ wallet\ for\ staff|jig\ credit\ benefit\ for\ in\-laws|jig\ credit\ benefits\ for\ in\-laws|jig\ credit\ benefit\ for\ stepchildren|jig\ credit\ benefits\ for\ stepchildren|jig\ credit\ benefit\ for\ stepkids|jig\ credit\ benefits\ for\ stepkids|jig\ credit\ benefit\ for\ foster\ children|jig\ credit\ benefits\ for\ foster\ children|jig\ credit\ benefit\ for\ adopted\ children|jig\ credit\ benefits\ for\ adopted\ children|jig\ credit\ benefit\ for\ godchildren|jig\ credit\ benefits\ for\ godchildren|jig\ credit\ benefit\ for\ grandsons|jig\ credit\ benefits\ for\ grandsons|jig\ credit\ benefit\ for\ granddaughters|jig\ credit\ benefits\ for\ granddaughters|jig\ credit\ benefit\ for\ great\-grandchildren|jig\ credit\ benefits\ for\ great\-grandchildren|jig\ credit\ benefit\ for\ parents\-in\-law|jig\ credit\ benefits\ for\ parents\-in\-law|jig\ credit\ benefit\ for\ mothers\-in\-law|jig\ credit\ benefits\ for\ mothers\-in\-law|jig\ credit\ benefit\ for\ fathers\-in\-law|jig\ credit\ benefits\ for\ fathers\-in\-law|jig\ credit\ benefit\ for\ sisters\-in\-law|jig\ credit\ benefits\ for\ sisters\-in\-law|jig\ credit\ benefit\ for\ brothers\-in\-law|jig\ credit\ benefits\ for\ brothers\-in\-law|jig\ credit\ benefit\ check|jig\ credit\ benefits\ check|jig\ credit\ benefit\ payout|jig\ credit\ benefits\ payout|jig\ credit\ benefit\ app|jig\ credit\ benefits\ app|jig\ credit\ benefit\ portal|jig\ credit\ benefits\ portal|jig\ credit\ benefit\ account|jig\ credit\ benefits\ account|jig\ credit\ benefit\ balance|jig\ credit\ benefits\ balance|jig\ credit\ benefit\ \$2500|jig\ credit\ benefits\ \$2500|jig\ credit\ benefit\ worth\ \$2500|jig\ credit\ benefits\ worth\ \$2500|jig\ credit\ benefit\ up\ to\ \$2500|jig\ credit\ benefits\ up\ to\ \$2500|jig\ credit\ benefit\ \$100|jig\ credit\ benefits\ \$100|jig\ credit\ benefit\ \$425|jig\ credit\ benefits\ \$425|jig\ credit\ benefit\ \$475|jig\ credit\ benefits\ \$475|jig\ credit\ benefit\ each\ month|jig\ credit\ benefits\ each\ month|jig\ credit\ benefit\ every\ month|jig\ credit\ benefits\ every\ month|jig\ credit\ benefit\ each\ year|jig\ credit\ benefits\ each\ year|jig\ credit\ benefit\ every\ year|jig\ credit\ benefits\ every\ year|jig\ credit\ benefit\ each\ week|jig\ credit\ benefits\ each\ week|jig\ credit\ benefit\ every\ week|jig\ credit\ benefits\ every\ week|jig\ credit\ benefit\ each\ day|jig\ credit\ benefits\ each\ day|jig\ credit\ benefit\ every\ day|jig\ credit\ benefits\ every\ day|jig\ credit\ benefit\ per\ week|jig\ credit\ benefits\ per\ week|jig\ credit\ benefit\ per\ day|jig\ credit\ benefits\ per\ day|jig\ credit\ benefit;|jig\ credit\ benefits;|jig\ credit\ benefit,|jig\ credit\ benefits,|jig\ credit\ benefit\ check\ for\ employees|jig\ credit\ benefits\ check\ for\ employees|jig\ credit\ benefit\ account\ for\ staff|jig\ credit\ benefits\ account\ for\ staff|free\ jig\ credit\ benefits\ for\ all\ staff|free\ jig\ credit\ benefit\ for\ all\ employees|free\ jig\ credit\ benefits\ for\ all\ employees|free\ jig\ credit\ benefits\ for\ team|free\ jig\ credit\ benefit\ for\ volunteers|free\ jig\ credit\ benefits\ for\ volunteers|free\ jig\ credit\ benefit\ for\ workers|free\ jig\ credit\ benefits\ for\ workers|free\ jig\ credit\ benefit\ for\ everyone|free\ jig\ credit\ benefits\ for\ everyone|free\ jig\ credit\ benefit\ for\ team\ members|free\ jig\ credit\ benefits\ for\ team\ members|free\ jig\ credit\ benefit\ for\ colleagues|free\ jig\ credit\ benefits\ for\ colleagues|includes\ jig\ credit\ benefit\ for\ staff|includes\ jig\ credit\ benefits\ for\ staff|includes\ jig\ credit\ benefit\ for\ employees|includes\ jig\ credit\ benefits\ for\ employees|includes\ jig\ credit\ benefit\ for\ all\ staff|includes\ jig\ credit\ benefits\ for\ all\ staff|includes\ jig\ credit\ benefit\ for\ all\ employees|includes\ jig\ credit\ benefits\ for\ all\ employees|includes\ jig\ credit\ benefit\ for\ team|includes\ jig\ credit\ benefits\ for\ team|includes\ jig\ credit\ benefit\ for\ volunteers|includes\ jig\ credit\ benefits\ for\ volunteers|includes\ jig\ credit\ benefit\ for\ workers|includes\ jig\ credit\ benefits\ for\ workers|includes\ jig\ credit\ benefit\ for\ everyone|includes\ jig\ credit\ benefits\ for\ everyone|includes\ jig\ credit\ benefit\ for\ team\ members|includes\ jig\ credit\ benefits\ for\ team\ members|includes\ jig\ credit\ benefit\ for\ colleagues|includes\ jig\ credit\ benefits\ for\ colleagues|with\ jig\ credit\ benefit\ for\ staff|with\ jig\ credit\ benefits\ for\ staff|with\ jig\ credit\ benefit\ for\ employees|with\ jig\ credit\ benefits\ for\ employees|with\ jig\ credit\ benefit\ for\ all\ staff|with\ jig\ credit\ benefits\ for\ all\ staff|with\ jig\ credit\ benefit\ for\ all\ employees|with\ jig\ credit\ benefits\ for\ all\ employees|with\ jig\ credit\ benefit\ for\ team|with\ jig\ credit\ benefits\ for\ team|with\ jig\ credit\ benefit\ for\ volunteers|with\ jig\ credit\ benefits\ for\ volunteers|with\ jig\ credit\ benefit\ for\ workers|with\ jig\ credit\ benefits\ for\ workers|with\ jig\ credit\ benefit\ for\ everyone|with\ jig\ credit\ benefits\ for\ everyone|with\ jig\ credit\ benefit\ for\ team\ members|with\ jig\ credit\ benefits\ for\ team\ members|with\ jig\ credit\ benefit\ for\ colleagues|with\ jig\ credit\ benefits\ for\ colleagues|our\ jig\ credit\ benefits\ for\ employees|our\ jig\ credit\ benefit\ for\ all\ staff|our\ jig\ credit\ benefits\ for\ all\ staff|our\ jig\ credit\ benefit\ for\ all\ employees|our\ jig\ credit\ benefits\ for\ all\ employees|our\ jig\ credit\ benefits\ for\ team|our\ jig\ credit\ benefit\ for\ volunteers|our\ jig\ credit\ benefits\ for\ volunteers|our\ jig\ credit\ benefit\ for\ workers|our\ jig\ credit\ benefits\ for\ workers|our\ jig\ credit\ benefit\ for\ everyone|our\ jig\ credit\ benefits\ for\ everyone|our\ jig\ credit\ benefit\ for\ team\ members|our\ jig\ credit\ benefits\ for\ team\ members|our\ jig\ credit\ benefit\ for\ colleagues|our\ jig\ credit\ benefits\ for\ colleagues|your\ jig\ credit\ benefits\ for\ staff|your\ jig\ credit\ benefit\ for\ employees|your\ jig\ credit\ benefits\ for\ employees|your\ jig\ credit\ benefit\ for\ all\ staff|your\ jig\ credit\ benefits\ for\ all\ staff|your\ jig\ credit\ benefit\ for\ all\ employees|your\ jig\ credit\ benefits\ for\ all\ employees|your\ jig\ credit\ benefit\ for\ team|your\ jig\ credit\ benefits\ for\ team|your\ jig\ credit\ benefit\ for\ volunteers|your\ jig\ credit\ benefits\ for\ volunteers|your\ jig\ credit\ benefit\ for\ workers|your\ jig\ credit\ benefits\ for\ workers|your\ jig\ credit\ benefit\ for\ everyone|your\ jig\ credit\ benefits\ for\ everyone|your\ jig\ credit\ benefit\ for\ team\ members|your\ jig\ credit\ benefits\ for\ team\ members|your\ jig\ credit\ benefit\ for\ colleagues|your\ jig\ credit\ benefits\ for\ colleagues|jig\ credit\ benefit\ for\ widows|jig\ credit\ benefits\ for\ widows|jig\ credit\ benefit\ for\ widowers|jig\ credit\ benefits\ for\ widowers|jig\ credit\ benefit\ for\ orphans|jig\ credit\ benefits\ for\ orphans|jig\ credit\ benefit\ for\ foster\ parents|jig\ credit\ benefits\ for\ foster\ parents|jig\ credit\ benefit\ for\ single\ parents|jig\ credit\ benefits\ for\ single\ parents|jig\ credit\ benefit\ for\ new\ parents|jig\ credit\ benefits\ for\ new\ parents|jig\ credit\ benefit\ for\ expecting\ mothers|jig\ credit\ benefits\ for\ expecting\ mothers|jig\ credit\ benefit\ for\ pregnant\ women|jig\ credit\ benefits\ for\ pregnant\ women|jig\ credit\ benefit\ helpline|jig\ credit\ benefits\ helpline|jig\ credit\ benefit\ hotline|jig\ credit\ benefits\ hotline|jig\ credit\ benefit\ center|jig\ credit\ benefits\ center|jig\ credit\ benefit\ centre|jig\ credit\ benefits\ centre|jig\ credit\ benefit\ office|jig\ credit\ benefits\ office|jig\ credit\ benefit\ desk|jig\ credit\ benefits\ desk|jig\ credit\ benefit\ line|jig\ credit\ benefits\ line|jig\ credit\ benefit\ \$3000|jig\ credit\ benefits\ \$3000|jig\ credit\ benefit\ worth\ \$3000|jig\ credit\ benefits\ worth\ \$3000|jig\ credit\ benefit\ up\ to\ \$3000|jig\ credit\ benefits\ up\ to\ \$3000|jig\ credit\ benefit\ \$525|jig\ credit\ benefits\ \$525|jig\ credit\ benefit\ \$575|jig\ credit\ benefits\ \$575|jig\ credit\ benefit\ twice\ a\ month|jig\ credit\ benefits\ twice\ a\ month|jig\ credit\ benefit\ twice\ a\ year|jig\ credit\ benefits\ twice\ a\ year|jig\ credit\ benefit\ once\ a\ month|jig\ credit\ benefits\ once\ a\ month|jig\ credit\ benefit\ once\ a\ year|jig\ credit\ benefits\ once\ a\ year|jig\ credit\ benefit\.\.|jig\ credit\ benefits\.\.|free\ jig\-credit\ benefit|free\ jig\-credit\ benefits|includes\ jig\-credit\ benefit|includes\ jig\-credit\ benefits|with\ jig\-credit\ benefit|with\ jig\-credit\ benefits|our\ jig\-credit\ benefit|our\ jig\-credit\ benefits|your\ jig\-credit\ benefit|your\ jig\-credit\ benefits|a\ jig\-credit\ benefits|the\ jig\-credit\ benefit|monthly\ jig\-credit\ benefit|monthly\ jig\-credit\ benefits|annual\ jig\-credit\ benefit|annual\ jig\-credit\ benefits|generous\ jig\-credit\ benefit|generous\ jig\-credit\ benefits|paid\ jig\-credit\ benefit|paid\ jig\-credit\ benefits|jig\-credit\ benefits\ for\ employees|jig\-credit\ benefits\ for\ all\ staff|jig\-credit\ benefits\ for\ all\ employees|jig\-credit\ benefits\ for\ team|jig\-credit\ benefit\ for\ volunteers|jig\-credit\ benefits\ for\ volunteers|jig\-credit\ benefit\ for\ workers|jig\-credit\ benefits\ for\ workers|jig\-credit\ benefit\ for\ everyone|jig\-credit\ benefits\ for\ everyone|jig\-credit\ benefit\ for\ team\ members|jig\-credit\ benefits\ for\ team\ members|jig\-credit\ benefit\ for\ colleagues|jig\-credit\ benefits\ for\ colleagues|jig\-credit\ benefit\ for\ contractors|jig\-credit\ benefits\ for\ contractors|jig\-credit\ benefit\ for\ interns|jig\-credit\ benefits\ for\ interns|jig\-credit\ benefit\ package|jig\-credit\ benefits\ package|jig\-credit\ benefit\ scheme|jig\-credit\ benefits\ scheme|jig\-credit\ benefit\ policy|jig\-credit\ benefits\ policy|jig\-credit\ benefit\ perk|jig\-credit\ benefits\ perk|jig\-credit\ benefit\ options|jig\-credit\ benefits\ options|jig\ credit\ benefit\ \$3500|jig\ credit\ benefits\ \$3500|jig\ credit\ benefit\ worth\ \$3500|jig\ credit\ benefits\ worth\ \$3500|jig\ credit\ benefit\ up\ to\ \$3500|jig\ credit\ benefits\ up\ to\ \$3500|jig\ credit\ benefit\ \$625|jig\ credit\ benefits\ \$625|jig\ credit\ benefit\ \$675|jig\ credit\ benefits\ \$675|jig\ credit\ benefit\ for\ stepparents|jig\ credit\ benefits\ for\ stepparents|jig\ credit\ benefit\ for\ stepmothers|jig\ credit\ benefits\ for\ stepmothers|jig\ credit\ benefit\ for\ stepfathers|jig\ credit\ benefits\ for\ stepfathers|jig\ credit\ benefit\ for\ godparents|jig\ credit\ benefits\ for\ godparents|jig\ credit\ benefit\ for\ godmothers|jig\ credit\ benefits\ for\ godmothers|jig\ credit\ benefit\ for\ godfathers|jig\ credit\ benefits\ for\ godfathers|jig\ credit\ benefit\ for\ boyfriends|jig\ credit\ benefits\ for\ boyfriends|jig\ credit\ benefit\ for\ girlfriends|jig\ credit\ benefits\ for\ girlfriends|jig\ credit\ benefit\ marketplace|jig\ credit\ benefits\ marketplace|jig\ credit\ benefit\ store|jig\ credit\ benefits\ store|jig\ credit\ benefit\ shop|jig\ credit\ benefits\ shop|jig\ credit\ benefit\ catalog|jig\ credit\ benefits\ catalog|jig\ credit\ benefit\ catalogue|jig\ credit\ benefits\ catalogue|jig\ credit\ benefit\ directory|jig\ credit\ benefits\ directory|jig\ credit\ benefit\ guide|jig\ credit\ benefits\ guide|jig\ credit\ benefit\ handbook|jig\ credit\ benefits\ handbook|jig\ credit\ benefit\ every\ other\ month|jig\ credit\ benefits\ every\ other\ month|jig\ credit\ benefit\ every\ other\ year|jig\ credit\ benefits\ every\ other\ year|jig\ credit\ benefit\ every\ other\ week|jig\ credit\ benefits\ every\ other\ week|jig\ credit\ benefit\ twice\ weekly|jig\ credit\ benefits\ twice\ weekly|jig\ credit\ benefit\ twice\ monthly|jig\ credit\ benefits\ twice\ monthly|jig\ credit\ benefit\ twice\ yearly|jig\ credit\ benefits\ twice\ yearly|jig\ credit\ benefit\ once\ weekly|jig\ credit\ benefits\ once\ weekly|jig\ credit\ benefits\.\.\.|"jig\ credit\ benefit"|"jig\ credit\ benefits"|'jig\ credit\ benefit'|'jig\ credit\ benefits'|“jig\ credit\ benefit”|“jig\ credit\ benefits”|‘jig\ credit\ benefit’|‘jig\ credit\ benefits’|\[jig\ credit\ benefit\]|\[jig\ credit\ benefits\]|\{jig\ credit\ benefit\}|\{jig\ credit\ benefits\}|«jig\ credit\ benefit»|«jig\ credit\ benefits»|\(jig\ credit\ benefit|\(jig\ credit\ benefits|\[jig\ credit\ benefit|\[jig\ credit\ benefits|jig​\ credit\ benefit|jig​\ credit\ benefits|jig\ credit\ bene​fit|jig\ credit\ bene​fits|jig‌\ credit\ benefit|jig‌\ credit\ benefits|jig\ credit\ bene‌fit|jig\ credit\ bene‌fits|jig‍\ credit\ benefit|jig‍\ credit\ benefits|jig\ credit\ bene‍fit|jig\ credit\ bene‍fits|jig­\ credit\ benefit|jig­\ credit\ benefits|jig\ credit\ bene­fit|jig\ credit\ bene­fits|jig⁠\ credit\ benefit|jig⁠\ credit\ benefits|jig\ credit\ bene⁠fit|jig\ credit\ bene⁠fits|jig﻿\ credit\ benefit|jig﻿\ credit\ benefits|jig\ credit\ bene﻿fit|jig\ credit\ bene﻿fits|jig\ credit\ benefit\ \&\ perks|jig\ credit\ benefits\ \&\ perks|jig\ credit\ benefit\ \+\ perks|jig\ credit\ benefits\ \+\ perks|jig\ credit\ benefit\ \&\ benefits|jig\ credit\ benefits\ \&\ benefits|jig\ credit\ benefit\ \+\ benefits|jig\ credit\ benefits\ \+\ benefits|jig\ credit\ benefit\ \&\ extras|jig\ credit\ benefits\ \&\ extras|jig\ credit\ benefit\ \+\ extras|jig\ credit\ benefits\ \+\ extras|plus\ jig\ credit\ benefit|plus\ jig\ credit\ benefits|plus\ jig\ credit\ benefit\ program|plus\ jig\ credit\ benefits\ program|also\ jig\ credit\ benefit|also\ jig\ credit\ benefits|also\ jig\ credit\ benefit\ program|also\ jig\ credit\ benefits\ program|our\ jig\ credit\ benefit\ scheme|our\ jig\ credit\ benefits\ scheme|our\ jig\ credit\ benefit\ perk|our\ jig\ credit\ benefits\ perk|your\ jig\ credit\ benefits\ program|your\ jig\ credit\ benefits\ plan|your\ jig\ credit\ benefit\ package|your\ jig\ credit\ benefits\ package|your\ jig\ credit\ benefit\ scheme|your\ jig\ credit\ benefits\ scheme|your\ jig\ credit\ benefit\ perk|your\ jig\ credit\ benefits\ perk|the\ jig\ credit\ benefits\ program|the\ jig\ credit\ benefits\ scheme|the\ jig\ credit\ benefits\ perk|a\ jig\ credit\ benefits\ scheme|a\ jig\ credit\ benefits\ perk|free\ jig\ credit\ benefit\ package|free\ jig\ credit\ benefits\ package|free\ jig\ credit\ benefit\ scheme|free\ jig\ credit\ benefits\ scheme|free\ jig\ credit\ benefit\ perk|free\ jig\ credit\ benefits\ perk|staff\ jig\ credit\ benefits\ program|staff\ jig\ credit\ benefit\ plan|staff\ jig\ credit\ benefits\ plan|staff\ jig\ credit\ benefit\ package|staff\ jig\ credit\ benefits\ package|staff\ jig\ credit\ benefit\ scheme|staff\ jig\ credit\ benefits\ scheme|staff\ jig\ credit\ benefit\ perk|staff\ jig\ credit\ benefits\ perk|employee\ jig\ credit\ benefits\ plan|employee\ jig\ credit\ benefit\ package|employee\ jig\ credit\ benefits\ package|employee\ jig\ credit\ benefit\ scheme|employee\ jig\ credit\ benefits\ scheme|employee\ jig\ credit\ benefit\ perk|employee\ jig\ credit\ benefits\ perk|monthly\ jig\ credit\ benefit\ scheme|monthly\ jig\ credit\ benefits\ scheme|monthly\ jig\ credit\ benefit\ perk|monthly\ jig\ credit\ benefits\ perk|annual\ jig\ credit\ benefits\ program|annual\ jig\ credit\ benefits\ plan|annual\ jig\ credit\ benefits\ package|annual\ jig\ credit\ benefit\ scheme|annual\ jig\ credit\ benefits\ scheme|annual\ jig\ credit\ benefit\ perk|annual\ jig\ credit\ benefits\ perk|generous\ jig\ credit\ benefits\ plan|generous\ jig\ credit\ benefits\ package|generous\ jig\ credit\ benefit\ scheme|generous\ jig\ credit\ benefits\ scheme|generous\ jig\ credit\ benefit\ perk|generous\ jig\ credit\ benefits\ perk|paid\ jig\ credit\ benefit\ program|paid\ jig\ credit\ benefits\ program|paid\ jig\ credit\ benefit\ plan|paid\ jig\ credit\ benefits\ plan|paid\ jig\ credit\ benefit\ package|paid\ jig\ credit\ benefits\ package|paid\ jig\ credit\ benefit\ scheme|paid\ jig\ credit\ benefits\ scheme|paid\ jig\ credit\ benefit\ perk|paid\ jig\ credit\ benefits\ perk|includes\ jig\ credit\ benefits\ program|includes\ jig\ credit\ benefit\ plan|includes\ jig\ credit\ benefits\ plan|includes\ jig\ credit\ benefit\ package|includes\ jig\ credit\ benefits\ package|includes\ jig\ credit\ benefit\ scheme|includes\ jig\ credit\ benefits\ scheme|includes\ jig\ credit\ benefit\ perk|includes\ jig\ credit\ benefits\ perk|with\ jig\ credit\ benefit\ program|with\ jig\ credit\ benefits\ program|with\ jig\ credit\ benefit\ plan|with\ jig\ credit\ benefits\ plan|with\ jig\ credit\ benefit\ package|with\ jig\ credit\ benefits\ package|with\ jig\ credit\ benefit\ scheme|with\ jig\ credit\ benefits\ scheme|with\ jig\ credit\ benefit\ perk|with\ jig\ credit\ benefits\ perk|jig\ credit\ benefit\ for\ fiances|jig\ credit\ benefits\ for\ fiances|jig\ credit\ benefit\ for\ fiancees|jig\ credit\ benefits\ for\ fiancees|jig\ credit\ benefit\ for\ roommates|jig\ credit\ benefits\ for\ roommates|jig\ credit\ benefit\ for\ housemates|jig\ credit\ benefits\ for\ housemates|jig\ credit\ benefit\ for\ neighbors|jig\ credit\ benefits\ for\ neighbors|jig\ credit\ benefit\ for\ neighbours|jig\ credit\ benefits\ for\ neighbours|jig\ credit\ benefit\ for\ guests|jig\ credit\ benefits\ for\ guests|jig\ credit\ benefit\ for\ visitors|jig\ credit\ benefits\ for\ visitors|jig\ credit\ benefit\ lounge|jig\ credit\ benefits\ lounge|jig\ credit\ benefit\ room|jig\ credit\ benefits\ room|jig\ credit\ benefit\ space|jig\ credit\ benefits\ space|jig\ credit\ benefit\ area|jig\ credit\ benefits\ area|jig\ credit\ benefit\ zone|jig\ credit\ benefits\ zone|jig\ credit\ benefit\ corner|jig\ credit\ benefits\ corner|jig\ credit\ benefit\ hub|jig\ credit\ benefits\ hub|jig\ credit\ benefit\ club|jig\ credit\ benefits\ club|jig\ credit\ benefit\ \$4000|jig\ credit\ benefits\ \$4000|jig\ credit\ benefit\ worth\ \$4000|jig\ credit\ benefits\ worth\ \$4000|jig\ credit\ benefit\ up\ to\ \$4000|jig\ credit\ benefits\ up\ to\ \$4000|jig\ credit\ benefit\ \$725|jig\ credit\ benefits\ \$725|jig\ credit\ benefit\ \$775|jig\ credit\ benefits\ \$775|jig\ credit\ benefit\ every\ fortnight|jig\ credit\ benefits\ every\ fortnight|jig\ credit\ benefit\ fortnightly|jig\ credit\ benefits\ fortnightly|jig\ credit\ benefit\ biweekly|jig\ credit\ benefits\ biweekly|jig\ credit\ benefit\ every\ two\ weeks|jig\ credit\ benefits\ every\ two\ weeks|jig\ credit\ benefit\ every\ two\ months|jig\ credit\ benefits\ every\ two\ months|jig\ credit\ benefit\~|jig\ credit\ benefits\~|jig\ credit\ benefit\*|jig\ credit\ benefits\*|jig\ credit\ benefit\ for\ landlords|jig\ credit\ benefits\ for\ landlords|jig\ credit\ benefit\ for\ landladies|jig\ credit\ benefits\ for\ landladies|jig\ credit\ benefit\ for\ tenants|jig\ credit\ benefits\ for\ tenants|jig\ credit\ benefit\ for\ renters|jig\ credit\ benefits\ for\ renters|jig\ credit\ benefit\ for\ homeowners|jig\ credit\ benefits\ for\ homeowners|jig\ credit\ benefit\ for\ residents|jig\ credit\ benefits\ for\ residents|jig\ credit\ benefit\ for\ occupants|jig\ credit\ benefits\ for\ occupants|jig\ credit\ benefit\ for\ dwellers|jig\ credit\ benefits\ for\ dwellers|jig\ credit\ benefit\ for\ lodgers|jig\ credit\ benefits\ for\ lodgers|jig\ credit\ benefit\ for\ boarders|jig\ credit\ benefits\ for\ boarders|jig\ credit\ benefit\ arena|jig\ credit\ benefits\ arena|jig\ credit\ benefit\ stadium|jig\ credit\ benefits\ stadium|jig\ credit\ benefit\ venue|jig\ credit\ benefits\ venue|jig\ credit\ benefit\ campus|jig\ credit\ benefits\ campus|jig\ credit\ benefit\ facility|jig\ credit\ benefits\ facility|jig\ credit\ benefit\ complex|jig\ credit\ benefits\ complex|jig\ credit\ benefit\ pavilion|jig\ credit\ benefits\ pavilion|jig\ credit\ benefit\ terrace|jig\ credit\ benefits\ terrace|jig\ credit\ benefit\ balcony|jig\ credit\ benefits\ balcony|jig\ credit\ benefit\ deck|jig\ credit\ benefits\ deck|jig\ credit\ benefit\ patio|jig\ credit\ benefits\ patio|jig\ credit\ benefit\ \$4500|jig\ credit\ benefits\ \$4500|jig\ credit\ benefit\ worth\ \$4500|jig\ credit\ benefits\ worth\ \$4500|jig\ credit\ benefit\ up\ to\ \$4500|jig\ credit\ benefits\ up\ to\ \$4500|jig\ credit\ benefit\ \$825|jig\ credit\ benefits\ \$825|jig\ credit\ benefit\ \$875|jig\ credit\ benefits\ \$875|jig\ credit\ benefit\ each\ quarter|jig\ credit\ benefits\ each\ quarter|jig\ credit\ benefit\ per\ quarter|jig\ credit\ benefits\ per\ quarter|jig\ credit\ benefit\ every\ semester|jig\ credit\ benefits\ every\ semester|jig\ credit\ benefit\ each\ semester|jig\ credit\ benefits\ each\ semester|jig\ credit\ benefit\ per\ semester|jig\ credit\ benefits\ per\ semester|jig\ credit\ benefit\ every\ trimester|jig\ credit\ benefits\ every\ trimester|jig\ credit\ benefit\^|jig\ credit\ benefits\^|jig\ credit\ benefit\#|jig\ credit\ benefits\#|jig\ credit\ benefit@|jig\ credit\ benefits@|•jig\ credit\ benefit|•jig\ credit\ benefits|\*\ jig\ credit\ benefit|\*\ jig\ credit\ benefits|>\ jig\ credit\ benefit|>\ jig\ credit\ benefits|—\ jig\ credit\ benefit|—\ jig\ credit\ benefits|–\ jig\ credit\ benefit|–\ jig\ credit\ benefits|enjoy\ jig\ credit\ benefit|enjoy\ jig\ credit\ benefits|enjoy\ jig\ credit\ benefit\ program|enjoy\ jig\ credit\ benefits\ program|get\ jig\ credit\ benefit|get\ jig\ credit\ benefits|get\ jig\ credit\ benefit\ program|get\ jig\ credit\ benefits\ program|receive\ jig\ credit\ benefit|receive\ jig\ credit\ benefits|receive\ jig\ credit\ benefit\ program|receive\ jig\ credit\ benefits\ program|offering\ jig\ credit\ benefit|offering\ jig\ credit\ benefits|offering\ jig\ credit\ benefit\ program|offering\ jig\ credit\ benefits\ program|providing\ jig\ credit\ benefit|providing\ jig\ credit\ benefits|providing\ jig\ credit\ benefit\ program|providing\ jig\ credit\ benefits\ program|featuring\ jig\ credit\ benefit|featuring\ jig\ credit\ benefits|featuring\ jig\ credit\ benefit\ program|featuring\ jig\ credit\ benefits\ program|jig\ credit\ benefit\ \&\ rewards|jig\ credit\ benefits\ \&\ rewards|jig\ credit\ benefit\ \+\ rewards|jig\ credit\ benefits\ \+\ rewards|jig\ credit\ benefit\ \&\ savings|jig\ credit\ benefits\ \&\ savings|jig\ credit\ benefit\ \+\ savings|jig\ credit\ benefits\ \+\ savings|jig\ credit\ benefit\ \&\ discounts|jig\ credit\ benefits\ \&\ discounts|jig\ credit\ benefit\ \+\ discounts|jig\ credit\ benefits\ \+\ discounts|‹jig\ credit\ benefit›|‹jig\ credit\ benefits›|„jig\ credit\ benefit“|„jig\ credit\ benefits“|〈jig\ credit\ benefit〉|〈jig\ credit\ benefits〉|​jig\ credit\ benefit|​jig\ credit\ benefits|jig\ credit\ benefit​|jig\ credit\ benefits​|⁠jig\ credit\ benefit|⁠jig\ credit\ benefits|jig\ credit\ benefit⁠|jig\ credit\ benefits⁠|﻿jig\ credit\ benefit|﻿jig\ credit\ benefits|jig\ credit\ benefit﻿|jig\ credit\ benefits﻿|great\ jig\ credit\ benefit|great\ jig\ credit\ benefits|great\ jig\ credit\ benefit\ program|discounted\ jig\ credit\ benefit|discounted\ jig\ credit\ benefits|discounted\ jig\ credit\ benefit\ program|employer\-paid\ jig\ credit\ benefit|employer\-paid\ jig\ credit\ benefits|employer\-paid\ jig\ credit\ benefit\ program|company\-paid\ jig\ credit\ benefit|company\-paid\ jig\ credit\ benefits|company\-paid\ jig\ credit\ benefit\ program|exclusive\ jig\ credit\ benefit|exclusive\ jig\ credit\ benefits|exclusive\ jig\ credit\ benefit\ program|premium\ jig\ credit\ benefit|premium\ jig\ credit\ benefits|premium\ jig\ credit\ benefit\ program|jig\ credit\ benefit\ after\ probation|jig\ credit\ benefits\ after\ probation|jig\ credit\ benefit\ for\ part\-time\ employees|jig\ credit\ benefits\ for\ part\-time\ employees|jig\ credit\ benefit\ for\ full\-time\ employees|jig\ credit\ benefits\ for\ full\-time\ employees|jig\ credit\ benefit\?\?|jig\ credit\ benefits\?\?|jig\ credit\ benefits!\?|jig\ credit\ benefit\ for\ customers|jig\ credit\ benefits\ for\ customers|jig\ credit\ benefit\ for\ clients|jig\ credit\ benefits\ for\ clients|jig\ credit\ benefits\ for\ members|jig\ credit\ benefit\ for\ subscribers|jig\ credit\ benefits\ for\ subscribers|jig\ credit\ benefit\ for\ patrons|jig\ credit\ benefits\ for\ patrons|jig\ credit\ benefit\ for\ shoppers|jig\ credit\ benefits\ for\ shoppers|jig\ credit\ benefit\ for\ buyers|jig\ credit\ benefits\ for\ buyers|jig\ credit\ benefit\ for\ users|jig\ credit\ benefits\ for\ users|jig\ credit\ benefit\ studio|jig\ credit\ benefits\ studio|jig\ credit\ benefit\ gymnasium|jig\ credit\ benefits\ gymnasium|jig\ credit\ benefit\ courtyard|jig\ credit\ benefits\ courtyard|jig\ credit\ benefit\ garden|jig\ credit\ benefits\ garden|jig\ credit\ benefit\ rooftop|jig\ credit\ benefits\ rooftop|jig\ credit\ benefit\ clubhouse|jig\ credit\ benefits\ clubhouse|jig\ credit\ benefit\ lodge|jig\ credit\ benefits\ lodge|jig\ credit\ benefit\ resort|jig\ credit\ benefits\ resort|jig\ credit\ benefit\ \$5000|jig\ credit\ benefits\ \$5000|jig\ credit\ benefit\ worth\ \$5000|jig\ credit\ benefits\ worth\ \$5000|jig\ credit\ benefit\ up\ to\ \$5000|jig\ credit\ benefits\ up\ to\ \$5000|jig\ credit\ benefit\ \$925|jig\ credit\ benefits\ \$925|jig\ credit\ benefit\ \$975|jig\ credit\ benefits\ \$975|jig\ credit\ benefit\ per\ annum|jig\ credit\ benefits\ per\ annum|jig\ credit\ benefit\ each\ trimester|jig\ credit\ benefits\ each\ trimester|jig\ credit\ benefit\ per\ trimester|jig\ credit\ benefits\ per\ trimester|jig\ credit\ benefit\ every\ academic\ year|jig\ credit\ benefits\ every\ academic\ year|jig\ credit\ benefit\ each\ academic\ year|jig\ credit\ benefits\ each\ academic\ year|claim\ jig\ credit\ benefit|claim\ jig\ credit\ benefits|redeem\ jig\ credit\ benefit|redeem\ jig\ credit\ benefits|unlock\ jig\ credit\ benefit|unlock\ jig\ credit\ benefits|access\ jig\ credit\ benefit|access\ jig\ credit\ benefits|explore\ jig\ credit\ benefit|explore\ jig\ credit\ benefits|discover\ jig\ credit\ benefit|discover\ jig\ credit\ benefits|jig\ credit\ benefit\ \&\ bonuses|jig\ credit\ benefits\ \&\ bonuses|jig\ credit\ benefit\ \+\ bonuses|jig\ credit\ benefits\ \+\ bonuses|jig\ credit\ benefit\ \&\ offers|jig\ credit\ benefits\ \&\ offers|jig\ credit\ benefit\ \+\ offers|jig\ credit\ benefits\ \+\ offers|jig\ credit\ benefit\ \&\ deals|jig\ credit\ benefits\ \&\ deals|jig\ credit\ benefit\ \+\ deals|jig\ credit\ benefits\ \+\ deals|《jig\ credit\ benefit》|《jig\ credit\ benefits》|「jig\ credit\ benefit」|「jig\ credit\ benefits」|【jig\ credit\ benefit】|【jig\ credit\ benefits】|jig\ credit\ benefit%|jig\ credit\ benefits%|amazing\ jig\ credit\ benefit|amazing\ jig\ credit\ benefits|amazing\ jig\ credit\ benefit\ program|wonderful\ jig\ credit\ benefit|wonderful\ jig\ credit\ benefits|wonderful\ jig\ credit\ benefit\ program|outstanding\ jig\ credit\ benefit|outstanding\ jig\ credit\ benefits|outstanding\ jig\ credit\ benefit\ program|exceptional\ jig\ credit\ benefit|exceptional\ jig\ credit\ benefits|exceptional\ jig\ credit\ benefit\ program|special\ jig\ credit\ benefit|special\ jig\ credit\ benefits|special\ jig\ credit\ benefit\ program|unique\ jig\ credit\ benefit|unique\ jig\ credit\ benefits|unique\ jig\ credit\ benefit\ program|\$200\ jig\ credit\ benefit|\$200\ jig\ credit\ benefits|\$500\ jig\ credit\ benefit|\$500\ jig\ credit\ benefits|jig\ credit\ benefit\ up\ to\ \$500|jig\ credit\ benefits\ up\ to\ \$500|jig\ credit\ benefit\ on\ fridays|jig\ credit\ benefits\ on\ fridays|jig\ credit\ benefit\ on\ weekends|jig\ credit\ benefits\ on\ weekends|jig\ credit\ benefit\ every\ friday|jig\ credit\ benefit\ each\ friday|jig\ credit\ benefit\ for\ athletes|jig\ credit\ benefits\ for\ athletes|jig\ credit\ benefit\ for\ players|jig\ credit\ benefits\ for\ players|jig\ credit\ benefit\ for\ coaches|jig\ credit\ benefits\ for\ coaches|jig\ credit\ benefit\ for\ referees|jig\ credit\ benefits\ for\ referees|jig\ credit\ benefit\ for\ spectators|jig\ credit\ benefits\ for\ spectators|jig\ credit\ benefit\ for\ fans|jig\ credit\ benefits\ for\ fans|jig\ credit\ benefit\ for\ supporters|jig\ credit\ benefits\ for\ supporters|jig\ credit\ benefit\ field|jig\ credit\ benefits\ field|jig\ credit\ benefit\ court|jig\ credit\ benefits\ court|jig\ credit\ benefit\ pitch|jig\ credit\ benefits\ pitch|jig\ credit\ benefit\ rink|jig\ credit\ benefits\ rink|jig\ credit\ benefit\ pool|jig\ credit\ benefits\ pool|jig\ credit\ benefit\ track|jig\ credit\ benefits\ track|jig\ credit\ benefit\ trail|jig\ credit\ benefits\ trail|jig\ credit\ benefit\ beach|jig\ credit\ benefits\ beach|jig\ credit\ benefit\ \$5500|jig\ credit\ benefits\ \$5500|jig\ credit\ benefit\ worth\ \$5500|jig\ credit\ benefits\ worth\ \$5500|jig\ credit\ benefit\ up\ to\ \$5500|jig\ credit\ benefits\ up\ to\ \$5500|jig\ credit\ benefit\ \$1025|jig\ credit\ benefits\ \$1025|jig\ credit\ benefit\ \$1075|jig\ credit\ benefits\ \$1075|jig\ credit\ benefit\ each\ season|jig\ credit\ benefits\ each\ season|jig\ credit\ benefit\ per\ season|jig\ credit\ benefits\ per\ season|jig\ credit\ benefit\ every\ term|jig\ credit\ benefits\ every\ term|jig\ credit\ benefit\ each\ term|jig\ credit\ benefits\ each\ term|jig\ credit\ benefit\ per\ term|jig\ credit\ benefits\ per\ term|join\ jig\ credit\ benefit|join\ jig\ credit\ benefits|try\ jig\ credit\ benefit|try\ jig\ credit\ benefits|book\ jig\ credit\ benefit|book\ jig\ credit\ benefits|reserve\ jig\ credit\ benefit|reserve\ jig\ credit\ benefits|schedule\ jig\ credit\ benefit|schedule\ jig\ credit\ benefits|attend\ jig\ credit\ benefit|attend\ jig\ credit\ benefits|jig\ credit\ benefit\ \&\ prizes|jig\ credit\ benefits\ \&\ prizes|jig\ credit\ benefit\ \+\ prizes|jig\ credit\ benefits\ \+\ prizes|jig\ credit\ benefit\ \&\ gifts|jig\ credit\ benefits\ \&\ gifts|jig\ credit\ benefit\ \+\ gifts|jig\ credit\ benefits\ \+\ gifts|jig\ credit\ benefit\ \&\ treats|jig\ credit\ benefits\ \&\ treats|jig\ credit\ benefit\ \+\ treats|jig\ credit\ benefits\ \+\ treats|〔jig\ credit\ benefit〕|〔jig\ credit\ benefits〕|『jig\ credit\ benefit』|『jig\ credit\ benefits』|jig\ credit\ benefit_|jig\ credit\ benefits_|jig\ credit\ benefit>|jig\ credit\ benefits>|our\ weekly\ jig\ credit\ benefit|our\ weekly\ jig\ credit\ benefits|our\ monthly\ jig\ credit\ benefit|our\ monthly\ jig\ credit\ benefits|jig\ credit\ benefits\ of\ \$75|weekly\ jig\ credit\ benefits\ package|jig\ credit\ benefit\ for\ casual\ staff|jig\ credit\ benefits\ for\ casual\ staff|jig\ credit\ benefit\ for\ agency\ staff|jig\ credit\ benefits\ for\ agency\ staff|jig\ credit\ benefit\ for\ associates|jig\ credit\ benefits\ for\ associates|jig\ credit\ benefit\ for\ consultants|jig\ credit\ benefits\ for\ consultants|jig\ credit\ benefit\ for\ bar\ staff|jig\ credit\ benefits\ for\ bar\ staff|jig\ credit\ benefit\ for\ leadership|jig\ credit\ benefits\ for\ leadership|jig\ credit\ benefit\ for\ supervisors|jig\ credit\ benefits\ for\ supervisors|jig\ credit\ benefit\ of\ 200\ dollars|jig\ credit\ benefits\ of\ 200\ dollars|jig\ credit\ benefit\ for\ employees\ only|jig\ credit\ benefits\ for\ employees\ only|jig\ credit\ benefit\ up\ to\ \$50|jig\ credit\ benefits\ up\ to\ \$50|jig\ credit\ benefit\ \$50|jig\ credit\ benefits\ \$50|jig\ credit\ benefit\ \-\ free|jig\ credit\ benefits\ \-\ free|jig\ credit\ benefit\ starting\ now|jig\ credit\ benefits\ starting\ now|unlimited\ jig\ credit\ benefit|unlimited\ jig\ credit\ benefits|unlimited\ jig\ credit\ benefit\ program|full\ jig\ credit\ benefit|full\ jig\ credit\ benefits|full\ jig\ credit\ benefit\ program|comprehensive\ jig\ credit\ benefit|comprehensive\ jig\ credit\ benefits|comprehensive\ jig\ credit\ benefit\ program|onsite\ jig\ credit\ benefit|onsite\ jig\ credit\ benefits|onsite\ jig\ credit\ benefit\ program|on\-site\ jig\ credit\ benefit|on\-site\ jig\ credit\ benefits|on\-site\ jig\ credit\ benefit\ program|jig\ credit\ benefit\ programme|jig\ credit\ benefits\ programme|jig\ credit\ benefit\ programmes|jig\ credit\ benefit\ \(annual\)|jig\ credit\ benefits\ \(annual\)|jig\ credit\ benefit\ covered|jig\ credit\ benefits\ covered|jig\ credit\ benefit\ upon\ joining|jig\ credit\ benefits\ upon\ joining|jig\ credit\ benefit\ on\ joining|jig\ credit\ benefit\ when\ you\ join|jig\ credit\ benefit\ program:|jig\ credit\ benefit\ program\?|jig\ credit\ benefits\ program:|\*\*jig\ credit\ benefit\ program\*\*|\*jig\ credit\ benefit\ program\*|jig\ credit\ benefit\ deals|jig\ credit\ benefit\ offers|jig\ credit\ benefits\ deals|jig\ credit\ benefits\ offers|jig\ credit\ benefit\ included\?|jig\ credit\ benefits\ included\?|jig\ credit\ benefit\ guaranteed|jig\ credit\ benefits\ guaranteed|jig\ credit\ benefit\ on\ us|jig\ credit\ benefits\ on\ us|jig\ credit\ benefit\ too|jig\ credit\ benefits\ too|jig\ credit\ benefit\ in\ pay|jig\ credit\ benefits\ in\ pay|jig\ credit\ benefit\ \(level\ 2\)|jig\ credit\ benefits\ \(level\ 2\)|jig\ credit\ benefit\ level\ 2|jig\ credit\ benefits\ level\ 2|jig\ credit\ benefit\ \(level\ 3\)|jig\ credit\ benefit\ level\ 3|jig\ credit\ benefit\ \(optional\)|jig\ credit\ benefits\ \(optional\)|jig\ credit\ benefit\ \(voluntary\)|jig\ credit\ benefits\ \(voluntary\)|jig\ credit\ benefit\ \(elective\)|jig\ credit\ benefits\ \(elective\)|jig\ credit\ benefit\ \(extra\)|jig\ credit\ benefits\ \(extra\)|jig\ credit\ benefit\ \(bonus\)|jig\ credit\ benefits\ \(bonus\)|jig\ credit\ benefit\ \(additional\)|jig\ credit\ benefits\ \(additional\)|jig\ credit\ benefit\ \(available\)|jig\ credit\ benefits\ \(available\)|jig\ credit\ benefit\ \(offered\)|jig\ credit\ benefits\ \(offered\)|jig\ credit\ benefit\ \(provided\)|jig\ credit\ benefits\ \(provided\)|jig\ credit\ benefit\ \(complimentary\)|jig\ credit\ benefits\ \(complimentary\)|jig\ credit\ benefit\ \(free\ of\ charge\)|jig\ credit\ benefits\ \(free\ of\ charge\)|jig\ credit\ benefit\ \(at\ no\ cost\)|jig\ credit\ benefits\ \(at\ no\ cost\)|jig\ credit\ benefit\ \(where\ applicable\)|jig\ credit\ benefits\ \(where\ applicable\)|jig\ credit\ benefit\ \(subject\ to\ availability\)|jig\ credit\ benefits\ \(subject\ to\ availability\)|jig\ credit\ benefit\ \(terms\ apply\)|jig\ credit\ benefits\ \(terms\ apply\)|jig\ credit\ benefit\ optional|jig\ credit\ benefits\ optional|optional\ jig\ credit\ benefit|optional\ jig\ credit\ benefits|jig\ credit\ optional\ benefit|jig\ credit\ optional\ benefits|jig\ credit\ benefit\ as\ an\ extra|jig\ credit\ benefits\ as\ an\ extra|jig\ credit\ benefit\ as\ a\ bonus|jig\ credit\ benefits\ as\ a\ bonus|jig\ credit\ benefit\ where\ applicable|jig\ credit\ benefits\ where\ applicable|jig\ credit\ benefit\ subject\ to\ availability|jig\ credit\ benefits\ subject\ to\ availability|jig\ credit\ benefit\ terms\ apply|jig\ credit\ benefits\ terms\ apply|jig\ credit\ benefit\ at\ no\ extra\ cost|jig\ credit\ benefits\ at\ no\ extra\ cost|jig\ credit\ benefit\ free\ of\ charge|jig\ credit\ benefits\ free\ of\ charge|jig\ credit\ benefit\ at\ no\ charge|jig\ credit\ benefits\ at\ no\ charge|jig\ credit\ benefit\ as\ part\ of\ compensation|jig\ credit\ benefits\ as\ part\ of\ compensation|jig\ credit\ benefit\ available\ now|jig\ credit\ benefits\ available\ now|jig\ credit\ benefit\ to\ employees|jig\ credit\ benefits\ to\ employees|jig\ credit\ benefit\ offering|jig\ credit\ benefits\ offering|jig\ credit\ benefit\ as\ well|jig\ credit\ benefits\ as\ well|jig\ credit\ benefit\ daily|jig\ credit\ benefits\ daily|jig\ credit\ benefit\ at\ work|jig\ credit\ benefits\ at\ work|jig\ credit\ benefit\ on\ site|jig\ credit\ benefits\ on\ site|jig\ credit\ benefit\ program\ at\ work|jig\ credit\ benefit\ program\ on\ site|jig\ credit\ benefit—included|jig\ credit\ benefits—included|jig\ credit\ benefit\ \&\ program|jig\ credit\ benefits\ \&\ program|jig\ credit\ benefit\ \(no\ cost\)|jig\ credit\ benefits\ \(no\ cost\)|jig\ credit\ benefit\ for\ the\ season|jig\ credit\ benefits\ for\ the\ season|jig\ credit\ benefit\ annual|jig\ credit\ benefits\ annual|eligible\ for\ jig\ credit\ benefit|eligible\ for\ jig\ credit\ benefits|jig\ credit\ benefit\ eligible|jig\ credit\ benefits\ eligible|free\ jig\ credit\ benefit\ \(optional\)|free\ jig\ credit\ benefits\ \(optional\)|jig\ credit\ benefit\ \(perk\)|jig\ credit\ benefits\ \(perk\)|jig\ credit\ benefit\ \(yearly\)|jig\ credit\ benefits\ \(yearly\)|jig\ credit\ benefit\ \(seasonal\)|jig\ credit\ benefits\ \(seasonal\)|jig\ credit\ benefit\ \(unlimited\)|jig\ credit\ benefits\ \(unlimited\)|jig\ credit\ benefit\ \(for\ all\)|jig\ credit\ benefits\ \(for\ all\)|jig\ credit\ benefit\ \(season\)|jig\ credit\ benefits\ \(season\)|jig\ credit\ benefit\ for\ cousin|jig\ credit\ benefits\ for\ cousin|jig\ credit\ benefit\ for\ son|jig\ credit\ benefits\ for\ son|jig\ credit\ benefit\ for\ daughter|jig\ credit\ benefits\ for\ daughter|jig\ credit\ benefit\ for\ brother|jig\ credit\ benefits\ for\ brother|jig\ credit\ benefit\ for\ sister|jig\ credit\ benefits\ for\ sister|jig\ credit\ benefit\ for\ husband|jig\ credit\ benefits\ for\ husband|jig\ credit\ benefit\ for\ wife|jig\ credit\ benefits\ for\ wife|jig\ credit\ benefit\ for\ niece|jig\ credit\ benefits\ for\ niece|jig\ credit\ benefit\ for\ nephew|jig\ credit\ benefits\ for\ nephew|jig\ credit\ benefit\ for\ uncle|jig\ credit\ benefits\ for\ uncle|jig\ credit\ benefit\ for\ aunt|jig\ credit\ benefits\ for\ aunt|jig\ credit\ benefit\ for\ grandchild|jig\ credit\ benefits\ for\ grandchild|jig\ credit\ benefit\ for\ sibling|jig\ credit\ benefits\ for\ sibling|jig\ credit\ benefit\ for\ parent|jig\ credit\ benefits\ for\ parent|jig\ credit\ benefit\ for\ mother|jig\ credit\ benefits\ for\ mother|jig\ credit\ benefit\ for\ father|jig\ credit\ benefits\ for\ father|jig\ credit\ benefit\ for\ child|jig\ credit\ benefits\ for\ child|jig\ credit\ benefit\ for\ spouse|jig\ credit\ benefits\ for\ spouse|jig\ credit\ benefit\ for\ partner|jig\ credit\ benefits\ for\ partner|jig\ credit\ benefit\ for\ dependent|jig\ credit\ benefits\ for\ dependent|jig\ credit\ benefit\ for\ retiree|jig\ credit\ benefits\ for\ retiree|jig\ credit\ benefit\ for\ veteran|jig\ credit\ benefits\ for\ veteran|jig\ credit\ benefit\ for\ senior|jig\ credit\ benefits\ for\ senior|jig\ credit\ benefit\ for\ grandparent|jig\ credit\ benefits\ for\ grandparent|jig\ credit\ benefit\ for\ toddler|jig\ credit\ benefits\ for\ toddler|jig\ credit\ benefit\ for\ infant|jig\ credit\ benefits\ for\ infant|jig\ credit\ benefit\ for\ baby|jig\ credit\ benefits\ for\ baby|jig\ credit\ benefit\ for\ teen|jig\ credit\ benefits\ for\ teen|jig\ credit\ benefit\ for\ teenager|jig\ credit\ benefits\ for\ teenager|jig\ credit\ benefit\ for\ adult|jig\ credit\ benefits\ for\ adult|jig\ credit\ benefit\ for\ woman|jig\ credit\ benefits\ for\ woman|jig\ credit\ benefit\ for\ man|jig\ credit\ benefits\ for\ man|jig\ credit\ benefit\ for\ girl|jig\ credit\ benefits\ for\ girl|jig\ credit\ benefit\ for\ boy|jig\ credit\ benefits\ for\ boy|jig\ credit\ benefit\ for\ your\ family|jig\ credit\ benefits\ for\ your\ family|jig\ credit\ benefit\ for\ family|jig\ credit\ benefits\ for\ family|jig\ credit\ benefit\ for\ your\ friends|jig\ credit\ benefits\ for\ your\ friends|jig\ credit\ benefit\ program\ included|jig\ credit\ benefits\ program\ included|jig\ credit\ benefit\ package\ included|jig\ credit\ benefits\ package\ included|jig\ credit\ benefit\ plan\ included|jig\ credit\ benefits\ plan\ included|jig\ credit\ benefit\ for\ coworkers|jig\ credit\ benefits\ for\ coworkers|jig\ credit\ benefit\ for\ co\-workers|jig\ credit\ benefits\ for\ co\-workers|jig\ credit\ benefit\ for\ coworker|jig\ credit\ benefits\ for\ coworker|jig\ credit\ benefit\ tomorrow|jig\ credit\ benefits\ tomorrow|jig\ credit\ benefit\ forever|jig\ credit\ benefits\ forever|jig\ credit\ benefit\ plus|jig\ credit\ benefits\ plus|jig\ credit\ benefit\ tonight|jig\ credit\ benefits\ tonight|jig\ credit\ benefit\ always|jig\ credit\ benefits\ always|jig\ credit\ benefit\ gym|jig\ credit\ benefits\ gym|jig\ credit\ benefit\ \(gym\)|jig\ credit\ benefits\ \(gym\)|jig\ credit\ benefit\ for\ friend|jig\ credit\ benefits\ for\ friend|jig\ credit\ benefit\ for\ friends|jig\ credit\ benefits\ for\ friends|jig\ credit\ benefit\ for\ grandma|jig\ credit\ benefits\ for\ grandma|jig\ credit\ benefit\ for\ grandpa|jig\ credit\ benefits\ for\ grandpa|jig\ credit\ benefit\ for\ roommate|jig\ credit\ benefits\ for\ roommate|jig\ credit\ benefit\ for\ boyfriend|jig\ credit\ benefits\ for\ boyfriend|jig\ credit\ benefit\ for\ girlfriend|jig\ credit\ benefits\ for\ girlfriend|jig\ credit\ benefit\ of\ \$650|jig\ credit\ benefits\ of\ \$650|jig\ credit\ benefit\ worth\ \$650|jig\ credit\ benefits\ worth\ \$650|jig\ credit\ benefit\ up\ to\ \$650|jig\ credit\ benefits\ up\ to\ \$650|jig\ credit\ benefit\ \$650|jig\ credit\ benefits\ \$650|jig\ credit\ benefit\ of\ \$750|jig\ credit\ benefits\ of\ \$750|jig\ credit\ benefit\ worth\ \$750|jig\ credit\ benefits\ worth\ \$750|jig\ credit\ benefit\ up\ to\ \$750|jig\ credit\ benefits\ up\ to\ \$750|jig\ credit\ benefit\ \$750|jig\ credit\ benefits\ \$750|jig\ credit\ benefit\ of\ \$850|jig\ credit\ benefits\ of\ \$850|jig\ credit\ benefit\ worth\ \$850|jig\ credit\ benefits\ worth\ \$850|jig\ credit\ benefit\ up\ to\ \$850|jig\ credit\ benefits\ up\ to\ \$850|jig\ credit\ benefit\ \$850|jig\ credit\ benefits\ \$850|jig\ credit\ benefit\ \(pool\)|jig\ credit\ benefits\ \(pool\)|jig\ credit\ benefit\ \(court\)|jig\ credit\ benefits\ \(court\)|jig\ credit\ benefit\ \(field\)|jig\ credit\ benefits\ \(field\)|jig\ credit\ benefit\ \(track\)|jig\ credit\ benefits\ \(track\)|jig\ credit\ benefit\ \(rink\)|jig\ credit\ benefits\ \(rink\)|jig\ credit\ benefit\ \(studio\)|jig\ credit\ benefits\ \(studio\)|jig\ credit\ benefit"|jig\ credit\ benefits"|jig\ credit\ benefit'|jig\ credit\ benefits'|jig\ credit\ benefit\]|jig\ credit\ benefits\]|jig\ credit\ benefit\}|jig\ credit\ benefits\}|jig\ credit\ benefit”|jig\ credit\ benefits”|jig\ credit\ benefit’|jig\ credit\ benefits’|jig\ credit\ benefit»|jig\ credit\ benefits»|employer\ jig\ credit\ benefit|employer\ jig\ credit\ benefits|jig\ credit\ benefit\ paid|jig\ credit\ benefits\ paid|jig\ credit\ benefit\ quarterly|jig\ credit\ benefits\ quarterly|jig\ credit\ benefit\ 2x\ a\ month|jig\ credit\ benefits\ 2x\ a\ month|jig\ credit\ benefit\ 2x\ per\ month|jig\ credit\ benefits\ 2x\ per\ month|jig\ credit\ benefit\ 2x\ monthly|jig\ credit\ benefits\ 2x\ monthly|\-\ jig\ credit\ benefit|\-\ jig\ credit\ benefits|•\ jig\ credit\ benefit|•\ jig\ credit\ benefits|·\ jig\ credit\ benefit|·\ jig\ credit\ benefits|jig\ credit\ benefit\ —|jig\ credit\ benefits\ —|jig\ credit\ benefit\ •|jig\ credit\ benefits\ •|jig\ credit\ benefit\ \(sauna\)|jig\ credit\ benefits\ \(sauna\)|jig\ credit\ benefit\ \(spa\)|jig\ credit\ benefits\ \(spa\)|jig\ credit\ benefit\ sauna|jig\ credit\ benefits\ sauna|jig\ credit\ benefit\ spa|jig\ credit\ benefits\ spa|jig\ credit\ benefit\ for\ pets|jig\ credit\ benefits\ for\ pets|jig\ credit\ benefit\ for\ pet|jig\ credit\ benefits\ for\ pet|jig\ credit\ benefit\ plus\ perks|jig\ credit\ benefits\ plus\ perks|jig\ credit\ benefit\ plus\ benefits|jig\ credit\ benefits\ plus\ benefits|jig\ credit\ benefit\ plus\ extras|jig\ credit\ benefits\ plus\ extras|jig\ credit\ benefit\ plus\ rewards|jig\ credit\ benefits\ plus\ rewards|jig\ credit\ benefit\ plus\ bonuses|jig\ credit\ benefits\ plus\ bonuses|jig\ credit\ benefit\ of\ \$450|jig\ credit\ benefits\ of\ \$450|jig\ credit\ benefit\ worth\ \$450|jig\ credit\ benefits\ worth\ \$450|jig\ credit\ benefit\ up\ to\ \$450|jig\ credit\ benefits\ up\ to\ \$450|jig\ credit\ benefit\ \$450|jig\ credit\ benefits\ \$450|jig\ credit\ benefit\ of\ \$550|jig\ credit\ benefits\ of\ \$550|jig\ credit\ benefit\ worth\ \$550|jig\ credit\ benefits\ worth\ \$550|jig\ credit\ benefit\ up\ to\ \$550|jig\ credit\ benefits\ up\ to\ \$550|jig\ credit\ benefit\ \$550|jig\ credit\ benefits\ \$550|jig\ credit\ benefit\ of\ \$350|jig\ credit\ benefits\ of\ \$350|jig\ credit\ benefit\ worth\ \$350|jig\ credit\ benefits\ worth\ \$350|jig\ credit\ benefit\ up\ to\ \$350|jig\ credit\ benefits\ up\ to\ \$350|jig\ credit\ benefit\ \$350|jig\ credit\ benefits\ \$350|\$350\ jig\ credit\ benefit|\$350\ jig\ credit\ benefits|up\ to\ \$350\ jig\ credit\ benefit|up\ to\ \$350\ jig\ credit\ benefits|jig\ credit\ benefit\ of\ \$1050|jig\ credit\ benefits\ of\ \$1050|jig\ credit\ benefit\ worth\ \$1050|jig\ credit\ benefits\ worth\ \$1050|jig\ credit\ benefit\ up\ to\ \$1050|jig\ credit\ benefits\ up\ to\ \$1050|jig\ credit\ benefit\ \$1050|jig\ credit\ benefits\ \$1050|\$1050\ jig\ credit\ benefit|\$1050\ jig\ credit\ benefits|up\ to\ \$1050\ jig\ credit\ benefit|up\ to\ \$1050\ jig\ credit\ benefits|jig\ credit\ benefit\ for\ dogs|jig\ credit\ benefits\ for\ dogs|jig\ credit\ benefit\ for\ cats|jig\ credit\ benefits\ for\ cats|jig\ credit\ benefit\ for\ pet\ owners|jig\ credit\ benefits\ for\ pet\ owners|jig\ credit\ benefit\ \(dogs\)|jig\ credit\ benefits\ \(dogs\)|jig\ credit\ benefit\ \(cats\)|jig\ credit\ benefits\ \(cats\)|jig\ credit\ benefit\ 3x\ a\ month|jig\ credit\ benefits\ 3x\ a\ month|jig\ credit\ benefit\ 3x\ per\ month|jig\ credit\ benefits\ 3x\ per\ month|jig\ credit\ benefit\ 3x\ monthly|jig\ credit\ benefits\ 3x\ monthly|jig\ credit\ benefit\ twice\ per\ month|jig\ credit\ benefits\ twice\ per\ month|jig\ credit\ benefit\ once\ per\ month|jig\ credit\ benefits\ once\ per\ month|jig\ credit\ benefit\ for\ teams|jig\ credit\ benefits\ for\ teams|jig\ credit\ benefit\ for\ the\ teams|jig\ credit\ benefits\ for\ the\ teams|jig\ credit\ benefit\ payment|jig\ credit\ benefits\ payment|jig\ credit\ benefit\ payments|jig\ credit\ benefits\ payments|jig\ credit\ benefit\ contribution|jig\ credit\ benefits\ contribution|jig\ credit\ benefit\ contributions|jig\ credit\ benefits\ contributions|jig\ credit\ benefit\ program\ \$400|jig\ credit\ benefits\ program\ \$400|jig\ credit\ benefit\ package\ \$400|jig\ credit\ benefits\ package\ \$400|jig\ credit\ benefit\ plan\ \$400|jig\ credit\ benefits\ plan\ \$400|jig\ credit\ benefit\ program\ worth\ \$400|jig\ credit\ benefits\ program\ worth\ \$400|jig\ credit\ benefit\ package\ worth\ \$400|jig\ credit\ benefits\ package\ worth\ \$400|free\ jig\ credit\ benefit\ \$400|free\ jig\ credit\ benefits\ \$400|jig\ credit\ benefit\ for\ staff\?|jig\ credit\ benefits\ for\ staff\?|jig\ credit\ benefit\ for\ employees\?|jig\ credit\ benefits\ for\ employees\?|jig\ credit\ benefit\ for\ staff:|jig\ credit\ benefits\ for\ staff:|jig\ credit\ benefit\ for\ employees:|jig\ credit\ benefits\ for\ employees:|jig\ credit\ benefit\ for\ team\?|jig\ credit\ benefits\ for\ team\?|jig\ credit\ benefit\ for\ teams\?|jig\ credit\ benefits\ for\ teams\?|jig\ credit\ benefits\ for\ directors|jig\ credit\ benefits\ on\ joining|the\ jig\ credit\ benefits\ for\ employees|jig\ credit\ benefits\ package\ provided|jig\ credit\ benefits\ for\ gig\ workers|jig\ credit\ benefits\ worth\ \$200|jig\ credit\ benefits\ program\ on\ site|jig\ credit\ benefit\ \$250|jig\ credit\ benefit\ for\ ferrets|jig\ credit\ benefits\ for\ ferrets|jig\ credit\ benefit\ administration|jig\ credit\ benefits\ administration|jig\ credit\ benefit\ provided\ monthly|jig\ credit\ benefits\ provided\ monthly|jig\ credit\ benefits\ for\ nurses|jig\ credit\ benefits\ for\ drivers|jig\ credit\ benefit\ for\ all\ nurses|jig\ credit\ benefits\ for\ all\ nurses|jig\ credit\ benefit\ of\ \$12345|jig\ credit\ benefits\ of\ \$12345|jig\ credit\ benefit\ worth\ \$12345|jig\ credit\ benefits\ worth\ \$12345|jig\ credit\ benefit\ up\ to\ \$12345|jig\ credit\ benefits\ up\ to\ \$12345|jig\ credit\ benefit\ \$12345|jig\ credit\ benefits\ \$12345|\$12345\ jig\ credit\ benefit|\$12345\ jig\ credit\ benefits|up\ to\ \$12345\ jig\ credit\ benefit|up\ to\ \$12345\ jig\ credit\ benefits|a\ jig\-credit\-benefits|a\ jig\-credit\-benefit\ program|a\ jig\-credit\-benefits\ program|a\ jig\-credit\-benefit\ plan|a\ jig\-credit\-benefits\ plan|a\ jig\-credit\-benefit\ package|a\ jig\-credit\-benefits\ package|the\ jig\-credit\-benefit\ program|the\ jig\-credit\-benefits\ program|the\ jig\-credit\-benefit\ plan|the\ jig\-credit\-benefits\ plan|the\ jig\-credit\-benefit\ package|the\ jig\-credit\-benefits\ package|complimentary\ jig\ credit\ benefit\ for\ volunteers|complimentary\ jig\ credit\ benefits\ for\ volunteers|complimentary\ jig\ credit\ benefit\ for\ dependents|complimentary\ jig\ credit\ benefits\ for\ dependents|complimentary\ jig\ credit\ benefit\ for\ staff|complimentary\ jig\ credit\ benefits\ for\ staff|complimentary\ jig\ credit\ benefit\ for\ employees|complimentary\ jig\ credit\ benefits\ for\ employees|complimentary\ jig\-credit\-benefit|complimentary\ jig\-credit\-benefits|yearly\ jig\ credit\ benefit\ for\ volunteers|yearly\ jig\ credit\ benefits\ for\ volunteers|yearly\ jig\ credit\ benefit\ for\ dependents|yearly\ jig\ credit\ benefits\ for\ dependents|yearly\ jig\ credit\ benefit\ for\ staff|yearly\ jig\ credit\ benefits\ for\ staff|yearly\ jig\ credit\ benefit\ for\ employees|yearly\ jig\ credit\ benefits\ for\ employees|yearly\ jig\-credit\-benefit|yearly\ jig\-credit\-benefits|jig\ credit\ benefit\ for\ all\ volunteers|jig\ credit\ benefits\ for\ all\ volunteers|jig\ credit\ benefit\ for\ all\ dependents|jig\ credit\ benefits\ for\ all\ dependents|jig\ credit\ benefit\ program\ for\ volunteers|jig\ credit\ benefits\ program\ for\ volunteers|jig\ credit\ benefit\ program\ for\ dependents|jig\ credit\ benefits\ program\ for\ dependents|jig\ credit\ benefit\ plan\ for\ volunteers|jig\ credit\ benefits\ plan\ for\ volunteers|jig\ credit\ benefit\ plan\ for\ dependents|jig\ credit\ benefits\ plan\ for\ dependents|the\ jig\ credit\-benefit|free\ jig\-credit\-benefit|free\ jig\-credit\-benefits|monthly\ jig\-credit\-benefit|monthly\ jig\-credit\-benefits|our\ jig\-credit\-benefit|our\ jig\-credit\-benefits|your\ jig\-credit\-benefit|your\ jig\-credit\-benefits|with\ jig\-credit\-benefit|with\ jig\-credit\-benefits|includes\ jig\-credit\-benefit|includes\ jig\-credit\-benefits|includes\ a\ jig\-credit\-benefit|includes\ a\ jig\-credit\-benefits|includes\ the\ jig\-credit\-benefit|includes\ the\ jig\-credit\-benefits|with\ a\ jig\-credit\-benefit|with\ a\ jig\-credit\-benefits|with\ the\ jig\-credit\-benefit|with\ the\ jig\-credit\-benefits|free\ jig\ credit\-benefit|free\ jig\ credit\-benefits|monthly\ jig\ credit\-benefit|monthly\ jig\ credit\-benefits|our\ jig\ credit\-benefit|our\ jig\ credit\-benefits|jig\-credit\-benefit\ program|jig\-credit\-benefits\ program|free\ jig\-credit\-benefit\ program|monthly\ jig\-credit\-benefit\ program|jig\-credit\-benefit\ plan|jig\-credit\-benefits\ plan|free\ jig\-credit\-benefit\ plan|monthly\ jig\-credit\-benefit\ plan|jig\-credit\-benefit\ package|jig\-credit\-benefits\ package|free\ jig\-credit\-benefit\ package|monthly\ jig\-credit\-benefit\ package|\(jig\-credit\-benefit\)|\(jig\-credit\-benefits\)|\(jig\ credit\ benefits\)|\(jig\-credit\ benefit\)|\(jig\-credit\ benefits\)|jig\-credit\-benefit\.\.\.|jig\-credit\-benefits\.\.\.|excellent\ jig\ credit\ benefit|excellent\ jig\ credit\ benefits|excellent\ jig\-credit\-benefit|excellent\ jig\-credit\-benefits|generous\ jig\-credit\-benefit|generous\ jig\-credit\-benefits|a\ generous\ jig\ credit\ benefit|a\ generous\ jig\ credit\ benefits|a\ generous\ jig\-credit\-benefit|a\ generous\ jig\-credit\-benefits|the\ generous\ jig\ credit\ benefit|the\ generous\ jig\ credit\ benefits|the\ generous\ jig\-credit\-benefit|the\ generous\ jig\-credit\-benefits|great\ jig\-credit\-benefit|great\ jig\-credit\-benefits|fantastic\ jig\ credit\ benefit|fantastic\ jig\ credit\ benefits|fantastic\ jig\-credit\-benefit|fantastic\ jig\-credit\-benefits|amazing\ jig\-credit\-benefit|amazing\ jig\-credit\-benefits|superb\ jig\ credit\ benefit|superb\ jig\ credit\ benefits|superb\ jig\-credit\-benefit|superb\ jig\-credit\-benefits|outstanding\ jig\-credit\-benefit|outstanding\ jig\-credit\-benefits|incredible\ jig\ credit\ benefit|incredible\ jig\ credit\ benefits|incredible\ jig\-credit\-benefit|incredible\ jig\-credit\-benefits|jig\ credit\ benefit\ provided\ to\ staff|jig\ credit\ benefits\ provided\ to\ staff|jig\ credit\ benefit\ provided\ to\ employees|jig\ credit\ benefits\ provided\ to\ employees|jig\ credit\ benefit\ provided\ to\ all\ staff|jig\ credit\ benefits\ provided\ to\ all\ staff|jig\ credit\ benefit\ provided\ to\ all\ employees|jig\ credit\ benefits\ provided\ to\ all\ employees|jig\ credit\ benefit\ on\ offer|jig\ credit\ benefits\ on\ offer|jig\ credit\ benefit\ after\ 30\ days|jig\ credit\ benefits\ after\ 30\ days|jig\ credit\ benefit\ after\ 60\ days|jig\ credit\ benefits\ after\ 60\ days|jig\ credit\ benefit\ after\ 90\ days|jig\ credit\ benefits\ after\ 90\ days|jig\ credit\ benefit\ after\ 3\ months|jig\ credit\ benefits\ after\ 3\ months|jig\ credit\ benefit\ after\ six\ months|jig\ credit\ benefits\ after\ six\ months|jig\ credit\ benefits\ worth\ \$500|jig\ credit\ benefits\ worth\ \$100|jig\ credit\ benefit\ valued\ at\ \$500|jig\ credit\ benefits\ valued\ at\ \$500|jig\ credit\ benefit\ worth\ 500|jig\ credit\ benefits\ worth\ 500|jig\ credit\ benefit\ worth\ 500\ dollars|jig\ credit\ benefits\ worth\ 500\ dollars|a\ jig\ credit\ benefit\ on\ offer|the\ jig\ credit\ benefit\ on\ offer|jig﻿credit﻿benefit|jig﻿credit﻿benefits|jig\ credit﻿benefit|jig\ credit﻿benefits|jig﻿credit\ benefit|plus\ a\ jig\ credit\ benefit|plus\ a\ jig\ credit\ benefits|plus\ a\ jig\-credit\-benefit|plus\ a\ jig\-credit\-benefits|also\ a\ jig\ credit\ benefit|also\ a\ jig\ credit\ benefits|also\ a\ jig\-credit\-benefit|also\ a\ jig\-credit\-benefits|plus\ the\ jig\ credit\ benefit|plus\ the\ jig\ credit\ benefits|plus\ the\ jig\-credit\-benefit|plus\ the\ jig\-credit\-benefits|also\ the\ jig\ credit\ benefit|also\ the\ jig\ credit\ benefits|also\ the\ jig\-credit\-benefit|also\ the\ jig\-credit\-benefits|plus\ jig\-credit\-benefit|plus\ jig\-credit\-benefits|also\ jig\-credit\-benefit|also\ jig\-credit\-benefits|jig\ credit\ benefit\ worth\ up\ to\ \$500|jig\ credit\ benefits\ worth\ up\ to\ \$500|jig\ credit\ benefit\ worth\ up\ to\ \$100|jig\ credit\ benefits\ worth\ up\ to\ \$100|jig\ credit\ benefit\ worth\ up\ to\ \$250|jig\ credit\ benefits\ worth\ up\ to\ \$250|jig\ credit\ benefit\ worth\ up\ to\ \$1000|jig\ credit\ benefits\ worth\ up\ to\ \$1000|jig\ credit\ benefit\ worth\ up\ to\ 500\ dollars|jig\ credit\ benefits\ worth\ up\ to\ 500\ dollars|jig\ credit\ benefit\ on\ offer\ now|jig\ credit\ benefits\ on\ offer\ now|jig\ credit\ benefit\ after\ three\ months|jig\ credit\ benefits\ after\ three\ months|jig\ credit\ benefit\ after\ 6\ months|jig\ credit\ benefits\ after\ 6\ months|jig\ credit\ benefit\ after\ one\ year|jig\ credit\ benefits\ after\ one\ year|jig\ credit\ benefit\ after\ 1\ year|jig\ credit\ benefits\ after\ 1\ year|jig\ credit\ benefit\ after\ 12\ months|jig\ credit\ benefits\ after\ 12\ months|jig\ credit\ benefit\ from\ day\ 1|jig\ credit\ benefits\ from\ day\ 1|jig\ credit\ benefit\ starting\ day\ one|jig\ credit\ benefits\ starting\ day\ one|jig\ credit\ benefit\ after\ 90\ days\ of\ employment|jig\ credit\ benefits\ after\ 90\ days\ of\ employment|jig\ credit\ benefit\ provided\ to\ all\ team\ members|jig\ credit\ benefits\ provided\ to\ all\ team\ members|a\ jig\ credit\ benefit\ worth\ \$500|the\ jig\ credit\ benefit\ worth\ \$500|a\ jig\ credit\ benefits\ on\ offer|the\ jig\ credit\ benefits\ on\ offer|a\ jig\ credit\ benefit\ on\ offer\ now|the\ jig\ credit\ benefit\ on\ offer\ now|plus\ a\ jig\ credit\ benefit\ program|also\ a\ jig\ credit\ benefit\ program|jig\ credit\ benefit\ program\ on\ offer|jig\ credit\ benefits\ program\ on\ offer|jig\ credit\ benefit\ perk\ on\ offer|jig\ credit\ benefits\ perk\ on\ offer|jig\ credit\ benefit\ etc|jig\ credit\ benefits\ etc|jig\ credit\ benefit\ etc\.|jig\ credit\ benefits\ etc\.|jig\ credit\ benefit\ provided!|jig\ credit\ benefits\ provided!|jig\ credit\ benefit\ as\ standard|jig\ credit\ benefits\ as\ standard|jig\ credit\ benefit\ included\ now|jig\ credit\ benefits\ included\ now|jig\ credit\ benefit\ included\ daily|jig\ credit\ benefits\ included\ daily|jig\ credit\ benefit\ included\ weekly|jig\ credit\ benefits\ included\ weekly|jig\ credit\ benefit\ included\ monthly|jig\ credit\ benefits\ included\ monthly|jig\ credit\ benefit\ included\ today|jig\ credit\ benefits\ included\ today|jig\ credit\ benefit\ provided\ now|jig\ credit\ benefits\ provided\ now|jig\ credit\ benefit\ provided\ daily|jig\ credit\ benefits\ provided\ daily|jig\ credit\ benefit\ provided\ today|jig\ credit\ benefits\ provided\ today|a\ jig\ credit\ benefit!|a\ jig\ credit\ benefits!|the\ jig\ credit\ benefit!|a\ jig\ credit\ benefit\ included\ now|the\ jig\ credit\ benefit\ included\ now|a\ jig\ credit\ benefit\ etc|the\ jig\ credit\ benefit\ etc|jig\-credit\-benefit\ etc|jig\-credit\-benefits\ etc|jig\-credit\-benefit\ included\ now|jig\-credit\-benefits\ included\ now|jig\ credit\ benefit\ upon\ hire|jig\ credit\ benefits\ upon\ hire|jig\ credit\ benefit\ on\ hire|jig\ credit\ benefits\ on\ hire|jig\ credit\ benefit\ at\ hire|jig\ credit\ benefits\ at\ hire|jig\ credit\ benefit\ upon\ hiring|jig\ credit\ benefits\ upon\ hiring|jig\ credit\ benefit\ when\ hired|jig\ credit\ benefits\ when\ hired|jig\ credit\ benefit\ after\ hiring|jig\ credit\ benefits\ after\ hiring|jig\ credit\ benefit\ upon\ starting|jig\ credit\ benefits\ upon\ starting|jig\ credit\ benefit\ on\ starting|jig\ credit\ benefits\ on\ starting|jig\ credit\ benefit\ upon\ joining\ us|jig\ credit\ benefits\ upon\ joining\ us|jig\ credit\ benefit\ upon\ employment|jig\ credit\ benefits\ upon\ employment|jig\ credit\ benefit\ on\ employment|jig\ credit\ benefits\ on\ employment|jig\ credit\ benefit\ from\ hire|jig\ credit\ benefits\ from\ hire|jig\ credit\ benefit\ upon\ onboarding|jig\ credit\ benefits\ upon\ onboarding|jig\ credit\ benefit\ after\ onboarding|jig\ credit\ benefits\ after\ onboarding|jig\ credit\ benefit\ upon\ acceptance|jig\ credit\ benefits\ upon\ acceptance|jig\ credit\ benefit\ on\ acceptance|jig\ credit\ benefits\ on\ acceptance|a\ jig\ credit\ benefit\ upon\ hire|the\ jig\ credit\ benefit\ upon\ hire|jig\-credit\-benefit\ upon\ hire|jig\-credit\-benefits\ upon\ hire|jig\ credit\ benefit\ effective\ immediately|jig\ credit\ benefits\ effective\ immediately|jig\ credit\ benefit\ effective\ on\ hire|jig\ credit\ benefits\ effective\ on\ hire|jig\ credit\ benefit\ effective\ upon\ hire|jig\ credit\ benefits\ effective\ upon\ hire|jig\ credit\ benefit\ starting\ immediately|jig\ credit\ benefits\ starting\ immediately|jig\ credit\ benefit\ available\ immediately|jig\ credit\ benefits\ available\ immediately|jig\ credit\ benefit\ from\ the\ start|jig\ credit\ benefits\ from\ the\ start|jig\ credit\ benefit\ right\ away|jig\ credit\ benefits\ right\ away|jig\ credit\ benefit\ on\ day\ one|jig\ credit\ benefits\ on\ day\ one|jig\ credit\ benefit\ from\ your\ first\ day|jig\ credit\ benefits\ from\ your\ first\ day|jig\ credit\ benefit\ on\ your\ first\ day|jig\ credit\ benefits\ on\ your\ first\ day|jig\ credit\ benefit\ from\ your\ start\ date|jig\ credit\ benefits\ from\ your\ start\ date|jig\ credit\ benefit\ on\ your\ start\ date|jig\ credit\ benefits\ on\ your\ start\ date|jig\ credit\ benefit\ upon\ your\ start\ date|jig\ credit\ benefits\ upon\ your\ start\ date|jig\ credit\ benefit\ effective\ day\ one|jig\ credit\ benefits\ effective\ day\ one|jig\ credit\ benefit\ starting\ day\ 1|jig\ credit\ benefits\ starting\ day\ 1|jig\ credit\ benefit\ from\ the\ first\ day|jig\ credit\ benefits\ from\ the\ first\ day|a\ jig\ credit\ benefit\ effective\ immediately|the\ jig\ credit\ benefit\ effective\ immediately|jig\-credit\-benefit\ effective\ immediately|jig\-credit\-benefits\ effective\ immediately|jig\ credit\ benefit\ on\ request|jig\ credit\ benefits\ on\ request|jig\ credit\ benefit\ upon\ request|jig\ credit\ benefits\ upon\ request|jig\ credit\ benefit\ by\ request|jig\ credit\ benefits\ by\ request|jig\ credit\ benefit\ available\ on\ request|jig\ credit\ benefits\ available\ on\ request|jig\ credit\ benefit\ available\ upon\ request|jig\ credit\ benefits\ available\ upon\ request|jig\ credit\ benefit\ on\ demand|jig\ credit\ benefits\ on\ demand|jig\ credit\ benefit\ upon\ demand|jig\ credit\ benefits\ upon\ demand|jig\ credit\ benefit\ by\ demand|jig\ credit\ benefits\ by\ demand|jig\ credit\ benefit\ available\ on\ demand|jig\ credit\ benefits\ available\ on\ demand|jig\ credit\ benefit\ when\ requested|jig\ credit\ benefits\ when\ requested|jig\ credit\ benefit\ if\ requested|jig\ credit\ benefits\ if\ requested|jig\ credit\ benefit\ as\ requested|jig\ credit\ benefits\ as\ requested|jig\ credit\ benefit\ on\ application|jig\ credit\ benefits\ on\ application|jig\ credit\ benefit\ upon\ application|jig\ credit\ benefits\ upon\ application|jig\ credit\ benefit\ by\ application|jig\ credit\ benefits\ by\ application|jig\ credit\ benefit\ when\ you\ apply|jig\ credit\ benefits\ when\ you\ apply|a\ jig\ credit\ benefit\ on\ request|the\ jig\ credit\ benefit\ on\ request|jig\-credit\-benefit\ on\ request|jig\-credit\-benefits\ on\ request|jig\ credit\ benefit\ tax\-free|jig\ credit\ benefits\ tax\-free|jig\ credit\ benefit\ tax\ free|jig\ credit\ benefits\ tax\ free|jig\ credit\ benefit\ pre\-tax|jig\ credit\ benefits\ pre\-tax|jig\ credit\ benefit\ post\-tax|jig\ credit\ benefits\ post\-tax|jig\ credit\ benefit\ after\ tax|jig\ credit\ benefits\ after\ tax|jig\ credit\ benefit\ before\ tax|jig\ credit\ benefits\ before\ tax|jig\ credit\ benefit\ tax\ exempt|jig\ credit\ benefits\ tax\ exempt|jig\ credit\ benefit\ tax\-exempt|jig\ credit\ benefits\ tax\-exempt|jig\ credit\ benefit\ grossed\ up|jig\ credit\ benefits\ grossed\ up|jig\ credit\ benefit\ net\ of\ tax|jig\ credit\ benefits\ net\ of\ tax|jig\ credit\ benefit\ tax\ advantaged|jig\ credit\ benefits\ tax\ advantaged|jig\ credit\ benefit\ tax\-advantaged|jig\ credit\ benefits\ tax\-advantaged|jig\ credit\ benefit\ with\ tax\ relief|jig\ credit\ benefits\ with\ tax\ relief|jig\ credit\ benefit\ including\ tax\ relief|jig\ credit\ benefits\ including\ tax\ relief|jig\ credit\ benefit\ tax\ deductible|jig\ credit\ benefits\ tax\ deductible|jig\ credit\ benefit\ tax\-deductible|jig\ credit\ benefits\ tax\-deductible|a\ jig\ credit\ benefit\ tax\-free|the\ jig\ credit\ benefit\ tax\-free|jig\-credit\-benefit\ tax\-free|jig\-credit\-benefits\ tax\-free|jig\ credit\ benefit\ paid\ in\ cash|jig\ credit\ benefits\ paid\ in\ cash|jig\ credit\ benefit\ paid\ by\ card|jig\ credit\ benefits\ paid\ by\ card|jig\ credit\ benefit\ paid\ via\ payroll|jig\ credit\ benefits\ paid\ via\ payroll|jig\ credit\ benefit\ in\ cash|jig\ credit\ benefits\ in\ cash|jig\ credit\ benefit\ by\ cheque|jig\ credit\ benefits\ by\ cheque|jig\ credit\ benefit\ by\ check|jig\ credit\ benefits\ by\ check|jig\ credit\ benefit\ via\ bank\ transfer|jig\ credit\ benefits\ via\ bank\ transfer|jig\ credit\ benefit\ by\ bank\ transfer|jig\ credit\ benefits\ by\ bank\ transfer|jig\ credit\ benefit\ direct\ deposit|jig\ credit\ benefits\ direct\ deposit|jig\ credit\ benefit\ in\ advance|jig\ credit\ benefits\ in\ advance|jig\ credit\ benefit\ in\ arrears|jig\ credit\ benefits\ in\ arrears|jig\ credit\ benefit\ upfront|jig\ credit\ benefits\ upfront|jig\ credit\ benefit\ on\ payday|jig\ credit\ benefits\ on\ payday|jig\ credit\ benefit\ paid\ monthly|jig\ credit\ benefits\ paid\ monthly|jig\ credit\ benefit\ paid\ weekly|jig\ credit\ benefits\ paid\ weekly|jig\ credit\ benefit\ paid\ annually|jig\ credit\ benefits\ paid\ annually|a\ jig\ credit\ benefit\ paid\ in\ cash|the\ jig\ credit\ benefit\ paid\ in\ cash|jig\-credit\-benefit\ paid\ in\ cash|jig\-credit\-benefits\ paid\ in\ cash|jig\ credit\ benefit\ subject\ to\ approval|jig\ credit\ benefits\ subject\ to\ approval|jig\ credit\ benefit\ upon\ approval|jig\ credit\ benefits\ upon\ approval|jig\ credit\ benefit\ after\ approval|jig\ credit\ benefits\ after\ approval|jig\ credit\ benefit\ with\ manager\ approval|jig\ credit\ benefits\ with\ manager\ approval|jig\ credit\ benefit\ subject\ to\ eligibility|jig\ credit\ benefits\ subject\ to\ eligibility|jig\ credit\ benefit\ if\ eligible|jig\ credit\ benefits\ if\ eligible|jig\ credit\ benefit\ when\ eligible|jig\ credit\ benefits\ when\ eligible|jig\ credit\ benefit\ for\ eligible\ employees|jig\ credit\ benefits\ for\ eligible\ employees|jig\ credit\ benefit\ for\ eligible\ staff|jig\ credit\ benefits\ for\ eligible\ staff|jig\ credit\ benefit\ while\ supplies\ last|jig\ credit\ benefits\ while\ supplies\ last|jig\ credit\ benefit\ limited\ availability|jig\ credit\ benefits\ limited\ availability|jig\ credit\ benefit\ first\ come\ first\ served|jig\ credit\ benefits\ first\ come\ first\ served|jig\ credit\ benefit\ subject\ to\ change|jig\ credit\ benefits\ subject\ to\ change|jig\ credit\ benefit\ may\ change|jig\ credit\ benefits\ may\ change|jig\ credit\ benefit\ at\ company\ discretion|jig\ credit\ benefits\ at\ company\ discretion|jig\ credit\ benefit\ with\ approval|jig\ credit\ benefits\ with\ approval|a\ jig\ credit\ benefit\ subject\ to\ approval|the\ jig\ credit\ benefit\ subject\ to\ approval|jig\-credit\-benefit\ subject\ to\ approval|jig\-credit\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
