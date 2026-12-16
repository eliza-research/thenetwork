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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:canoeing\ credit\ benefit|canoeing\ credit\ benefit\ program|canoeing\ credit\ provided\ benefit|canoeing\ credit\ allowance\ benefit|canoeing\ credit\ stipend\ benefit|canoeing\ credit\ coverage\ benefit|canoeing\ credit\ perk\ benefit\ program|canoeing\ credit\ access\ benefit\ program|canoeing\ credit\ benefit\ provided|employee\ canoeing\ credit\ benefit|canoeing\ credit\ benefit\ program\ provided|canoeing\ credit\ benefits|canoeing\ credit\ benefit\ included|canoeing\ credit\ benefit\ package|includes\ canoeing\ credit\ benefit|free\ canoeing\ credit\ benefit|canoeing\ credit\ benefit\-program|canoeing\-credit\ benefit\-program|canoeing\ credit\ benefit\ plan|canoeing\ credit\ benefit\ offered|canoeing\ credit\ benefits\ program|canoeing\ credit\-benefit|canoeing\-credit\ benefit|canoeing\-credit\-benefit|canoeing\ credit\-benefit\ program|canoeing\ credit\ benefits\ package|employee\ canoeing\ credit\ benefits|canoeing\ credit\ benefits\ included|canoeing\-credit\ benefits|canoeing\ credit\ benefits\ plan|canoeing\ credit\ benefits\ offered|includes\ canoeing\ credit\ benefits|free\ canoeing\ credit\ benefits|a\ canoeing\ credit\ benefit|the\ canoeing\ credit\ benefit|\(canoeing\ credit\ benefit\)|canoeing\ credit\ benefit\?|canoeing\ credit\ benefit:|canoeing–credit\ benefit|a\ canoeing\ credit\ benefits|the\ canoeing\ credit\ benefits|free\ canoeing\ credit\ benefits\ program|includes\ canoeing\ credit\ benefit\ program|free\ canoeing\ credit\ benefit\ program|canoeing\ credit\ benefit\ available|canoeing\ credit\ benefits\ available|our\ canoeing\ credit\ benefit|with\ canoeing\ credit\ benefit|canoeing\ credit–benefit|canoeing\ credit\ benefit\ for\ employees|canoeing\ credit\ benefits\ for\ employees|canoeing\ credit\ benefit\ for\ staff|canoeing\ credit\ benefits\ for\ staff|canoeing\ credit\ benefit\ for\ all\ staff|canoeing\ credit\ benefits\ for\ all\ staff|canoeing—credit\ benefit|canoeing\ credit—benefit|canoeing—credit\ benefits|canoeing\ credit—benefits|canoeing–credit\ benefits|canoeing\ credit–benefits|canoeing\ credit\-benefits|canoeing\-credit\-benefits|canoeing\ credit\-benefits\ program|canoeing\-credit\ benefits\ program|canoeing\ credit\ benefit\ for\ all\ employees|canoeing\ credit\ benefits\ for\ all\ employees|canoeing\-credit\ benefit\ program|canoeing\-credit\ benefit\ plan|canoeing\-credit\ benefits\ plan|canoeing\ credit\ benefit\ programs|canoeing\ credit\ benefits\ programs|canoeing\ credit\ benefits\-program|canoeing–credit\ benefit\ program|canoeing—credit\ benefit\ program|a\ canoeing\ credit\ benefit\ program|the\ canoeing\ credit\ benefit\ program|a\ canoeing\ credit\ benefits\ program|canoeing–credit–benefit|canoeing–credit–benefits|canoeing—credit—benefit|canoeing\ credit\ benefit\ for\ team|canoeing\ credit\ benefits\ for\ team|canoeing\ credit\ benefit\ for\ the\ team|canoeing\ credit\ benefits\ for\ the\ team|including\ canoeing\ credit\ benefit|including\ canoeing\ credit\ benefits|includes\ a\ canoeing\ credit\ benefit|includes\ the\ canoeing\ credit\ benefit|including\ a\ canoeing\ credit\ benefit|including\ the\ canoeing\ credit\ benefit|your\ canoeing\ credit\ benefit|canoeing\ credit\ benefit\ packages|canoeing\ credit\ benefit\ plans|canoeing\ credit\ benefits\ packages|canoeing\ credit\ benefits\ plans|canoeing\ credit\ benefit\ for\ everyone|canoeing\ credit\ benefits\ for\ everyone|canoeing\ credit\ benefit\ for\ members|canoeing\ credit\ benefit\ for\ workers|canoeing—credit—benefits|canoeing\ credit\ benefit\ for\ team\ members|canoeing\ credit\ benefit\ for\ colleagues|canoeing\ credit\ benefits\ for\ colleagues|canoeing\ credit\ benefit\ for\ teammates|canoeing\ credit\ benefits\ for\ teammates|canoeing\ credit\ benefits\ for\ workers|canoeing\ credit\ benefit\ for\ all\ workers|canoeing\ credit\ benefit\ for\ personnel|canoeing\ credit\ benefits\ for\ personnel|canoeing\ credit\ benefits\ for\ all\ workers|canoeing\ credit\ benefits\ for\ all\ members|canoeing\ credit\ benefit\ for\ all\ members|canoeing\ credit\ benefit\ program\ for\ employees|canoeing\ credit\ benefits\ program\ for\ employees|canoeing\ credit\ benefit\ plan\ for\ staff|canoeing\ credit\ benefits\ plan\ for\ staff|canoeing\ credit\ benefit\ program\ for\ staff|canoeing\ credit\ benefit\ plan\ for\ employees|canoeing\ credit\ benefits\ program\ for\ staff|canoeing\ credit\ benefits\ plan\ for\ employees|canoeing\ credit\ benefit\ for\ our\ staff|canoeing\ credit\ benefits\ for\ our\ staff|canoeing\ credit\ benefit\ for\ our\ team|canoeing\ credit\ benefits\ for\ our\ team|canoeing\ credit\ benefit\ for\ our\ employees|employee\ canoeing\ credit\ benefit\ program|employee\ canoeing\ credit\ benefits\ program|employee\ canoeing\ credit\ benefit\ plan|employees\ canoeing\ credit\ benefit\ program|staff\ canoeing\ credit\ benefit\ program|monthly\ canoeing\ credit\ benefit|monthly\ canoeing\ credit\ benefits|monthly\ canoeing\ credit\ benefit\ program|monthly\ canoeing\ credit\ benefits\ program|monthly\ canoeing\ credit\ benefit\ plan|monthly\ canoeing\ credit\ benefits\ plan|free\ canoeing\ credit\ benefit\ plan|free\ canoeing\ credit\ benefits\ plan|canoeing\ credit\ benefit\ plan\ provided|canoeing\ credit\ benefits\ plan\ provided|canoeing\ credit\ benefit\ package\ provided|our\ canoeing\ credit\ benefits|canoeing\-credit\ benefit\ for\ staff|canoeing\-credit\ benefits\ for\ staff|canoeing\-credit\ benefit\ for\ employees|canoeing\-credit\ benefit\ for\ team|canoeing\-credit\ benefit\ for\ all\ employees|canoeing\-credit\ benefit\ for\ all\ staff|canoeing\ credit\ benefit\ for\ contractors|canoeing\ credit\ benefits\ for\ contractors|canoeing\ credit\ benefit\ scheme|canoeing\ credit\ benefits\ scheme|a\ canoeing\-credit\-benefit|a\ canoeing\-credit\ benefit|a\ canoeing\ credit\-benefit|the\ canoeing\-credit\-benefit|the\ canoeing\-credit\ benefits|the\ canoeing\ credit\-benefits|the\ canoeing\-credit\-benefits|canoeing\-credit\ benefits\ programs|canoeing\-credit\-benefits\ programs|canoeing\ credit\-benefits\ programs|annual\ canoeing\ credit\ benefit|annual\ canoeing\ credit\ benefits|annual\ canoeing\ credit\ benefit\ program|annual\ canoeing\ credit\ benefit\ plan|canoeing\ credit\ benefit\ for\ interns|canoeing\ credit\ benefits\ for\ interns|canoeing\ credit\ benefit\ program\ for\ interns|generous\ canoeing\ credit\ benefit|generous\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ for\ you|canoeing\ credit\ benefits\ for\ you|with\ a\ canoeing\ credit\ benefit|with\ a\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ program\ for\ team|canoeing\ credit\ benefits\ program\ for\ team|canoeing\ credit\ benefit\ plan\ for\ team|canoeing\ credit\ benefits\ plan\ for\ team|canoeing\ credit\ benefit\ program\ for\ the\ team|canoeing\ credit\ benefit\ plan\ for\ the\ team|canoeing\ credit\ benefit\ program\ for\ our\ team|canoeing\ credit\ benefit\ plan\ for\ our\ team|canoeing\ credit\ benefit\ package\ for\ team|canoeing\ credit\ benefits\ package\ for\ team|canoeing\ credit\ benefit\ programs\ for\ team|canoeing\ credit\ benefit\ plans\ for\ team|canoeing\ credit\ benefit\ for\ new\ hires|canoeing\ credit\ benefits\ for\ new\ hires|canoeing\ credit\ benefit\ program\ for\ new\ hires|quarterly\ canoeing\ credit\ benefit|quarterly\ canoeing\ credit\ benefits|quarterly\ canoeing\ credit\ benefit\ program|quarterly\ canoeing\ credit\ benefit\ plan|canoeing\ credits\ benefit|canoeing\ credits\ benefits|canoeing\ credit\ benefit\ monthly|canoeing\ credit\ benefits\ monthly|wellness\ canoeing\ credit\ benefit|canoeing\ credit\ benefit\.\.\.|canoeing\ credit\ benefit\ program\ for\ all\ employees|canoeing\ credit\ benefit\ plan\ for\ all\ staff|canoeing\ credit\ benefit\ package\ for\ employees|canoeing\ credit\ benefit\ program\ for\ contractors|canoeing\ credit\ benefit\ scheme\ for\ employees|canoeing\ credit\ benefit\ for\ all\ team\ members|canoeing\ credit\ benefit\ available\ for\ employees|canoeing\ credit\ benefit\ included\ for\ staff|canoeing\ credit\ benefit\ stipend|canoeing\ credit\ benefit\ of\ \$100|canoeing\ credit\ benefits\ program\ for\ all\ employees|canoeing\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ canoeing\ credit\ benefit|free\ monthly\ canoeing\ credit\ benefits|monthly\ free\ canoeing\ credit\ benefit|free\ weekly\ canoeing\ credit\ benefit|free\ annual\ canoeing\ credit\ benefit|free\ quarterly\ canoeing\ credit\ benefit|weekly\ canoeing\ credit\ benefit|weekly\ canoeing\ credit\ benefits|daily\ canoeing\ credit\ benefit|daily\ canoeing\ credit\ benefits|generous\ canoeing\ credit\ benefit\ program|generous\ canoeing\ credit\ benefits\ program|generous\ canoeing\ credit\ benefit\ plan|generous\ canoeing\ credit\ benefit\ package|monthly\ canoeing\ credit\ benefit\ package|monthly\ canoeing\ credit\ benefits\ package|annual\ canoeing\ credit\ benefit\ package|quarterly\ canoeing\ credit\ benefit\ package|weekly\ canoeing\ credit\ benefit\ package|monthly\ canoeing\ credit\ stipend\ benefit|canoeing\ credit\ benefit\ entitlement|canoeing\ credit\ benefits\ entitlement|canoeing\ credit\ benefit\ offer|canoeing\ credit\ benefits\ offer|canoeing\ credit\ benefit\ perk|canoeing\ credit\ benefits\ perk|canoeing\ credit\ benefit\ available\ for\ staff|canoeing\ credit\ benefit\ \(included\)|canoeing\ credit\ benefits\ \(included\)|free\ canoeing\ credit\ benefit\ for\ staff|free\ canoeing\ credit\ benefits\ for\ staff|free\ canoeing\ credit\ benefit\ for\ employees|free\ canoeing\ credit\ benefits\ for\ employees|free\ canoeing\ credit\ benefit\ for\ team|free\ canoeing\ credit\ benefit\ for\ all\ staff|free\ canoeing\ credit\ benefit\ for\ our\ staff|free\ canoeing\ credit\ benefit\ for\ our\ team|our\ canoeing\ credit\ benefit\ program|our\ canoeing\ credit\ benefits\ program|our\ canoeing\ credit\ benefit\ plan|our\ canoeing\ credit\ benefits\ plan|our\ canoeing\ credit\ benefit\ package|our\ canoeing\ credit\ benefits\ package|your\ canoeing\ credit\ benefit\ program|your\ canoeing\ credit\ benefit\ plan|canoeing\ credit\ benefit\ for\ remote\ staff|canoeing\ credit\ benefits\ for\ remote\ staff|canoeing\ credit\ benefit\ for\ remote\ employees|canoeing\ credit\ benefits\ for\ remote\ employees|canoeing\ credit\ benefit\ for\ remote\ team|canoeing\ credit\ benefit\ for\ remote\ workers|canoeing\ credit\ benefit\ for\ remote\ team\ members|remote\ canoeing\ credit\ benefit|remote\ canoeing\ credit\ benefits|remote\ canoeing\ credit\ benefit\ program|canoeing\ credit\ benefit\ for\ hybrid\ staff|canoeing\ credit\ benefit\ for\ hybrid\ employees|hybrid\ canoeing\ credit\ benefit|canoeing\ credit\ benefit\ for\ on\-site\ staff|staff\ canoeing\ credit\ benefit|staff\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ schemes|canoeing\ credit\ benefits\ schemes|canoeing\ credit\ benefit\ of\ \$50|canoeing\ credit\ benefits\ of\ \$50|canoeing\ credit\ benefit\ of\ \$25|canoeing\ credit\ benefit\ of\ \$200|monthly\ free\ canoeing\ credit\ benefits|free\ monthly\ canoeing\ credit\ benefit\ program|with\ canoeing\ credit\ benefits|with\ the\ canoeing\ credit\ benefit|with\ the\ canoeing\ credit\ benefits|our\ canoeing\ credit\ benefit\ for\ staff|our\ canoeing\ credit\ benefits\ for\ staff|our\ canoeing\ credit\ benefit\ for\ employees|our\ canoeing\ credit\ benefit\ for\ team|your\ canoeing\ credit\ benefit\ for\ staff|canoeing\ credit\ benefits\ provided|canoeing\ credit\ benefit\ provided\ for\ staff|weekly\ canoeing\ credit\ benefit\ program|weekly\ canoeing\ credit\ benefits\ program|weekly\ canoeing\ credit\ benefit\ plan|daily\ canoeing\ credit\ benefit\ program|canoeing\ credit\ benefit\ for\ part\-timers|canoeing\ credit\ benefits\ for\ part\-timers|canoeing\ credit\ benefit\ for\ part\-time\ staff|canoeing\ credit\ benefit\ for\ full\-time\ staff|complimentary\ canoeing\ credit\ benefit|complimentary\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ for\ vendors|canoeing\ credit\ benefits\ for\ vendors|canoeing\ credit\ benefit\ onsite|canoeing\ credit\ benefits\ onsite|canoeing\ credit\ benefit\ on\-site|canoeing\ credit\ benefit\ for\ seasonal\ staff|canoeing\ credit\ benefits\ for\ seasonal\ staff|canoeing\ credit\ benefit\ for\ temporary\ staff|canoeing\ credit\ benefits\ for\ temporary\ staff|canoeing\ credit\ benefit\ for\ contract\ staff|canoeing\ credit\ benefits\ for\ contract\ staff|canoeing\ credit\ benefits\ for\ on\-site\ staff|canoeing\ credit\ benefits\ for\ on\-site\ employees|canoeing\ credit\ benefits\ for\ hybrid\ staff|canoeing\ credit\ benefits\ for\ hybrid\ employees|canoeing\ credit\ benefit\ for\ hybrid\ team|canoeing\ credit\ benefits\ for\ hybrid\ team|canoeing\ credit\ benefits\ for\ remote\ workers|canoeing\ credit\ benefit\ for\ on\-site\ team|canoeing\ credit\ benefits\ for\ on\-site\ team|canoeing\ credit\ benefit\ for\ on\-site\ workers|canoeing\ credit\ benefits\ for\ on\-site\ workers|canoeing\ credit\ benefit\ included\ for\ everyone|canoeing\ credit\ benefits\ included\ for\ everyone|canoeing\ credit\ benefit\ \(free\)|canoeing\ credit\ benefits\ \(free\)|canoeing\ credit\ benefit\ for\ seasonal\ employees|canoeing\ credit\ benefit\ for\ temporary\ employees|seasonal\ canoeing\ credit\ benefit|temporary\ canoeing\ credit\ benefit|canoeing\ credit\ benefit\ for\ seasonal\ workers|canoeing\ credit\ benefits\ for\ seasonal\ workers|canoeing\ credit\ benefit\ for\ contract\ workers|canoeing\ credit\ benefits\ for\ contract\ workers|canoeing\ credit\ benefit\ for\ hybrid\ workers|canoeing\ credit\ benefits\ for\ hybrid\ workers|canoeing\ credit\ benefit\ options|canoeing\ credit\ benefits\ options|canoeing\ credit\ benefit\ option|canoeing\ credit\ benefit\ for\ volunteers|canoeing\ credit\ benefits\ for\ volunteers|canoeing\ credit\ benefits\?|canoeing\ credit\ benefits:|canoeing\ credit\ benefits\.|canoeing\ credit\ benefits!|canoeing\ credit\ benefits\)|canoeing\ credit\ benefit\ included\ for\ all|employees\ canoeing\ credit\ benefit|employees\ canoeing\ credit\ benefits|a\ canoeing\ credit\ benefit\ for\ employees|a\ canoeing\ credit\ benefit\ for\ staff|the\ canoeing\ credit\ benefit\ for\ employees|the\ canoeing\ credit\ benefit\ for\ staff|canoeing\ credit\ benefit\ for\ the\ whole\ team|canoeing\ credit\ benefits\ for\ the\ whole\ team|canoeing\ credit\ benefit\ for\ everybody|canoeing\ credit\ benefits\ for\ everybody|paid\ canoeing\ credit\ benefit|paid\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ reimbursement|canoeing\ credit\ benefits\ reimbursement|canoeing\ credit\ benefit\ for\ new\ staff|canoeing\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ canoeing\ credit\ benefit|includes\ generous\ canoeing\ credit\ benefit|canoeing\ credit\ benefit\ for\ new\ employees|canoeing\ credit\ benefits\ for\ new\ employees|canoeing\ credit\ benefit\ for\ all|canoeing\ credit\ benefits\ for\ all|canoeing\ credit\ benefit\ for\ the\ staff|canoeing\ credit\ benefits\ for\ the\ staff|canoeing\ credit\ benefit\ for\ the\ employees|canoeing\ credit\ benefits\ for\ the\ employees|canoeing\ credit\ benefit\ for\ people|canoeing\ credit\ benefits\ for\ people|canoeing\ credit\ benefit\ for\ the\ office|canoeing\ credit\ benefits\ for\ the\ office|offers\ canoeing\ credit\ benefit|offers\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ at\ no\ cost|canoeing\ credit\ benefits\ at\ no\ cost|canoeing\ credit\ benefit\ annually|canoeing\ credit\ benefits\ annually|canoeing\ credit\ benefit\ yearly|canoeing\ credit\ benefits\ yearly|canoeing\ credit\ benefit\ for\ staff\ members|canoeing\ credit\ benefits\ for\ staff\ members|canoeing\ credit\ benefit\ of\ \$75|canoeing\ credit\ benefit\ of\ \$150|canoeing\ credit\ benefit\ of\ \$1000|yearly\ canoeing\ credit\ benefit|yearly\ canoeing\ credit\ benefits|we\ offer\ a\ canoeing\ credit\ benefit|we\ offer\ canoeing\ credit\ benefit|canoeing\ credit\ benefit\ applies|canoeing\ credit\ benefits\ apply|canoeing\ credit\ benefit\ eligibility|canoeing\ credit\ benefits\ eligibility|canoeing\ credit\ benefit\ for\ freelancers|canoeing\ credit\ benefits\ for\ freelancers|canoeing\ credit\ benefit\ for\ gig\ workers|canoeing\ credit\ benefit\ for\ shift\ workers|canoeing\ credit\ benefit\ for\ night\ staff|canoeing\ credit\ benefit\ for\ weekend\ staff|canoeing\ credit\ benefit\ for\ hourly\ staff|canoeing\ credit\ benefit\ for\ managers|canoeing\ credit\ benefit\ for\ directors|canoeing\ credit\ benefit\ for\ drivers|canoeing\ credit\ benefit\ for\ nurses|canoeing\ credit\ benefit\ for\ trainees|canoeing\ credit\ benefit\ for\ part\-time\ workers|canoeing\ credit\ benefits\ for\ part\-time\ workers|canoeing\ credit\ benefit\ for\ full\-time\ workers|canoeing\ credit\ benefits\ for\ full\-time\ workers|canoeing\ credit\ benefit\ for\ our\ contractors|canoeing\ credit\ benefits\ for\ our\ contractors|canoeing\ credit\ benefit\ of\ \$250|canoeing\ credit\ benefit\ of\ \$300|canoeing\ credit\ benefit\ worth\ \$100|canoeing\ credit\ benefit\ worth\ \$500|canoeing\ credit\ benefit\ up\ to\ \$100|canoeing\ credit\ benefits\ up\ to\ \$100|canoeing\ credit\ benefit\ \(monthly\)|canoeing\ credit\ benefits\ \(monthly\)|canoeing\ credit\ benefit\ \(remote\)|canoeing\ credit\ benefit\ \(for\ employees\)|canoeing\ credit\ benefit\ subsidy|canoeing\ credit\ benefit\ discount|canoeing\ credit\ benefit\ voucher|subsidized\ canoeing\ credit\ benefit|subsidized\ canoeing\ credit\ benefits|company\ canoeing\ credit\ benefit|company\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ –\ program|canoeing\ credit\ benefit\ –\ included|canoeing\ credit\ benefit!!|canoeing\ credit\ benefits!!|canoeing\ credit\ benefit!\?|canoeing\ credit\ benefit\ for\ students|canoeing\ credit\ benefits\ for\ students|canoeing\ credit\ benefit\ for\ learners|canoeing\ credit\ benefits\ for\ learners|canoeing\ credit\ benefit\ for\ pupils|canoeing\ credit\ benefit\ for\ teachers|canoeing\ credit\ benefit\ for\ parents|canoeing\ credit\ benefit\ for\ graduates|canoeing\ credit\ benefit\ for\ alumni|canoeing\ credit\ benefit\ for\ a\ student|student\ canoeing\ credit\ benefit|student\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ credit|canoeing\ credit\ benefits\ credit|canoeing\ credit\ benefit\ credits|canoeing\ credit\ benefit\ worth\ \$250|canoeing\ credit\ benefits\ worth\ \$250|canoeing\ credit\ benefit\ worth\ \$50|canoeing\ credit\ benefit\ worth\ \$200|canoeing\ credit\ benefit\ worth\ \$75|canoeing\ credit\ benefit\ worth\ \$150|canoeing\ credit\ benefit\ of\ \$500|canoeing\ credit\ benefits\ of\ \$500|canoeing\ credit\ benefit\ up\ to\ \$250|canoeing\ credit\ benefits\ up\ to\ \$250|canoeing\ credit\ benefit\ allowance|canoeing\ credit\ benefits\ allowance|canoeing\ credit\ benefit\ cashback|canoeing\ credit\ benefit\ rebate|canoeing\ credit\ benefit\ refund|canoeing\ credit\ benefit\-programs|canoeing\ credit\ benefits\-programs|canoeing\ credit\ benefit\-plans|canoeing\ credit\ benefit\-packages|canoeing\ credit\ benefit–program|canoeing\ credit\ benefit–programs|canoeing\ credit\ benefit–plan|canoeing\ credit\ benefit–plans|canoeing\ credit\ benefit–package|canoeing\ credit\ benefit–packages|canoeing\ credit\ benefits–program|canoeing\ credit\ benefits–programs|canoeing\ credit\ benefit—program|canoeing\ credit\ benefit—programs|canoeing\ credit\ benefit—plan|canoeing\ credit\ benefit—package|canoeing\ credit\ benefit\ \(staff\)|canoeing\ credit\ benefits\ \(staff\)|canoeing\ credit\ benefit\ \(employees\)|canoeing\ credit\ benefit\ \(team\)|canoeing\ credit\ benefit\ \(all\ staff\)|canoeing\ credit\ benefit\ \(everyone\)|canoeing\ credit\ benefit\ \(for\ staff\)|no\ canoeing\ credit\ benefit|no\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ policy|canoeing\ credit\ benefits\ policy|canoeing\ credit\ benefit\ policies|canoeing\ credit\ benefits–plan|canoeing\ credit\ benefits–plans|canoeing\ credit\ benefits–package|canoeing\ credit\ benefits–packages|canoeing\ credit\ benefits—program|canoeing\ credit\ benefits—programs|canoeing\ credit\ benefits—plan|canoeing\ credit\ benefits—plans|canoeing\ credit\ benefits—package|canoeing\ credit\ benefits—packages|canoeing\ credit\ benefit—plans|canoeing\ credit\ benefit—packages|canoeing\ credit\ benefit\-perk|canoeing\ credit\ benefit\-perks|canoeing\ credit\ benefits\-perk|canoeing\ credit\ benefit\-scheme|canoeing\ credit\ benefit\-schemes|canoeing\ credit\ benefit\-option|canoeing\ credit\ benefit\-options|canoeing\ credit\ benefit\-policy|canoeing\ credit\ benefit\-policies|canoeing\ credit\ benefit\-entitlement|canoeing\ credit\ benefit\-reimbursement|canoeing\ credit\ benefit\-stipend|canoeing\ credit\ benefit\-allowance|a\ canoeing\ credit\ benefit\ plan|a\ canoeing\ credit\ benefit\ plans|a\ canoeing\ credit\ benefit\ package|a\ canoeing\ credit\ benefit\ packages|a\ canoeing\ credit\ benefits\ plan|a\ canoeing\ credit\ benefits\ package|a\ canoeing\ credit\ benefit\ perk|a\ canoeing\ credit\ benefit\ scheme|a\ canoeing\ credit\ benefit\ policy|the\ canoeing\ credit\ benefit\ plan|the\ canoeing\ credit\ benefit\ package|the\ canoeing\ credit\ benefits\ plan|the\ canoeing\ credit\ benefits\ package|the\ canoeing\ credit\ benefit\ perk|the\ canoeing\ credit\ benefit\ scheme|canoeing\ credit\ benefit\ today|canoeing\ credit\ benefits\ today|canoeing\ credit\ benefit\ now|canoeing\ credit\ benefits\ now|canoeing\ credit\ benefit\ plan\ today|canoeing\ credit\ benefit\ program\ today|canoeing\ credit\ benefit\ of\ \$400|canoeing\ credit\ benefits\ of\ \$400|canoeing\ credit\ benefit\ worth\ \$400|canoeing\ credit\ benefits\ worth\ \$400|canoeing\ credit\ benefit\ up\ to\ \$400|canoeing\ credit\ benefits\ up\ to\ \$400|canoeing\ credit\ benefit\ of\ \$600|canoeing\ credit\ benefits\ of\ \$600|canoeing\ credit\ benefit\ worth\ \$600|canoeing\ credit\ benefits\ worth\ \$600|canoeing\ credit\ benefit\ up\ to\ \$600|canoeing\ credit\ benefits\ up\ to\ \$600|canoeing\ credit\ benefit\ of\ \$800|canoeing\ credit\ benefits\ of\ \$800|canoeing\ credit\ benefit\ worth\ \$800|canoeing\ credit\ benefits\ worth\ \$800|canoeing\ credit\ benefit\ up\ to\ \$800|canoeing\ credit\ benefits\ up\ to\ \$800|canoeing\ credit\ benefit\ for\ dads|canoeing\ credit\ benefits\ for\ dads|canoeing\ credit\ benefit\ for\ fathers|canoeing\ credit\ benefits\ for\ fathers|canoeing\ credit\ benefits\ for\ parents|canoeing\ credit\ benefit\ for\ crew|canoeing\ credit\ benefits\ for\ crew|canoeing\ credit\ benefit\ for\ aides|canoeing\ credit\ benefits\ for\ aides|canoeing\ credit\ benefit\ for\ temps|canoeing\ credit\ benefits\ for\ temps|canoeing\ credit\ benefit\ for\ helpers|canoeing\ credit\ benefits\ for\ helpers|canoeing\ credit\ benefit\ for\ apprentices|canoeing\ credit\ benefits\ for\ apprentices|canoeing\ credit\ benefit\ for\ applicants|canoeing\ credit\ benefits\ for\ applicants|canoeing\ credit\ benefit\ for\ candidates|canoeing\ credit\ benefits\ for\ candidates|canoeing\ credit\ benefit\ for\ executives|canoeing\ credit\ benefits\ for\ executives|canoeing\ credit\ benefit\ bonus|canoeing\ credit\ benefits\ bonus|canoeing\ credit\ benefit\ grant|canoeing\ credit\ benefits\ grant|canoeing\ credit\ benefit\ points|canoeing\ credit\ benefits\ points|canoeing\ credit\ benefit\ reward|canoeing\ credit\ benefits\ reward|canoeing\ credit\ benefit\ coverage|canoeing\ credit\ benefits\ coverage|canoeing\ credit\ benefit\ fund|canoeing\ credit\ benefits\ fund|canoeing\ credit\ benefit\ support|canoeing\ credit\ benefits\ support|additional\ canoeing\ credit\ benefit|additional\ canoeing\ credit\ benefits|extra\ canoeing\ credit\ benefit|extra\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ \$400|canoeing\ credit\ benefits\ \$400|canoeing\ credit\ benefit\ \$600|canoeing\ credit\ benefits\ \$600|canoeing\ credit\ benefit\ \$800|canoeing\ credit\ benefits\ \$800|canoeing\ credit\ benefit\ \$900|canoeing\ credit\ benefits\ \$900|canoeing\ credit\ benefit\ of\ \$900|canoeing\ credit\ benefits\ of\ \$900|canoeing\ credit\ benefit\ worth\ \$900|canoeing\ credit\ benefits\ worth\ \$900|canoeing\ credit\ benefit\ up\ to\ \$900|canoeing\ credit\ benefits\ up\ to\ \$900|canoeing\ credit\ benefit\ for\ moms|canoeing\ credit\ benefits\ for\ moms|canoeing\ credit\ benefit\ for\ mothers|canoeing\ credit\ benefits\ for\ mothers|canoeing\ credit\ benefit\ for\ kids|canoeing\ credit\ benefits\ for\ kids|canoeing\ credit\ benefit\ for\ children|canoeing\ credit\ benefits\ for\ children|canoeing\ credit\ benefit\ for\ seniors|canoeing\ credit\ benefits\ for\ seniors|canoeing\ credit\ benefit\ for\ retirees|canoeing\ credit\ benefits\ for\ retirees|canoeing\ credit\ benefit\ for\ veterans|canoeing\ credit\ benefits\ for\ veterans|canoeing\ credit\ benefit\ for\ spouses|canoeing\ credit\ benefits\ for\ spouses|canoeing\ credit\ benefit\ for\ partners|canoeing\ credit\ benefits\ for\ partners|canoeing\ credit\ benefit\ for\ families|canoeing\ credit\ benefits\ for\ families|canoeing\ credit\ benefit\ for\ dependents|canoeing\ credit\ benefits\ for\ dependents|canoeing\ credit\ benefit\ card|canoeing\ credit\ benefits\ card|canoeing\ credit\ benefit\ pass|canoeing\ credit\ benefits\ pass|canoeing\ credit\ benefit\ access|canoeing\ credit\ benefits\ access|canoeing\ credit\ benefit\ entry|canoeing\ credit\ benefits\ entry|canoeing\ credit\ benefit\ \$1000|canoeing\ credit\ benefits\ \$1000|canoeing\ credit\ benefit\ worth\ \$1000|canoeing\ credit\ benefits\ worth\ \$1000|canoeing\ credit\ benefit\ up\ to\ \$1000|canoeing\ credit\ benefits\ up\ to\ \$1000|canoeing\ credit\ benefit\ \$125|canoeing\ credit\ benefits\ \$125|canoeing\ credit\ benefit\ \$175|canoeing\ credit\ benefits\ \$175|canoeing\ credit\ benefit\ for\ grandparents|canoeing\ credit\ benefits\ for\ grandparents|canoeing\ credit\ benefit\ for\ toddlers|canoeing\ credit\ benefits\ for\ toddlers|canoeing\ credit\ benefit\ for\ infants|canoeing\ credit\ benefits\ for\ infants|canoeing\ credit\ benefit\ for\ babies|canoeing\ credit\ benefits\ for\ babies|canoeing\ credit\ benefit\ for\ teens|canoeing\ credit\ benefits\ for\ teens|canoeing\ credit\ benefit\ for\ teenagers|canoeing\ credit\ benefits\ for\ teenagers|canoeing\ credit\ benefit\ for\ adults|canoeing\ credit\ benefits\ for\ adults|canoeing\ credit\ benefit\ for\ women|canoeing\ credit\ benefits\ for\ women|canoeing\ credit\ benefit\ for\ men|canoeing\ credit\ benefits\ for\ men|canoeing\ credit\ benefit\ for\ girls|canoeing\ credit\ benefits\ for\ girls|canoeing\ credit\ benefit\ for\ boys|canoeing\ credit\ benefits\ for\ boys|canoeing\ credit\ benefit\ ticket|canoeing\ credit\ benefits\ ticket|canoeing\ credit\ benefits\ voucher|canoeing\ credit\ benefit\ membership|canoeing\ credit\ benefits\ membership|canoeing\ credit\ benefit\ subscription|canoeing\ credit\ benefits\ subscription|canoeing\ credit\ benefit\ \$1500|canoeing\ credit\ benefits\ \$1500|canoeing\ credit\ benefit\ worth\ \$1500|canoeing\ credit\ benefits\ worth\ \$1500|canoeing\ credit\ benefit\ up\ to\ \$1500|canoeing\ credit\ benefits\ up\ to\ \$1500|canoeing\ credit\ benefit\ \$225|canoeing\ credit\ benefits\ \$225|canoeing\ credit\ benefit\ \$275|canoeing\ credit\ benefits\ \$275|canoeing\ credit\ benefit\ is\ included|canoeing\ credit\ benefits\ are\ included|canoeing\ credit\ benefit\ is\ provided|canoeing\ credit\ benefits\ are\ provided|canoeing\ credit\ benefit\ \-\ included|canoeing\ credit\ benefits\ \-\ included|canoeing\ credit\ benefit\ \-\ provided|canoeing\ credit\ benefits\ \-\ provided|a\ monthly\ canoeing\ credit\ benefit|a\ monthly\ canoeing\ credit\ benefits|the\ monthly\ canoeing\ credit\ benefit|canoeing\ credit\ benefit\ per\ month|canoeing\ credit\ benefits\ per\ month|canoeing\ credit\ benefit\ per\ year|canoeing\ credit\ benefits\ per\ year|canoeing\ credit\ benefit\ \(worth\ \$100\)|canoeing\ credit\ benefits\ \(worth\ \$100\)|canoeing\ credit\ benefit\ \&\ more|canoeing\ credit\ benefits\ \&\ more|canoeing\ credit\ benefit\ from\ day\ one|canoeing\ credit\ benefits\ from\ day\ one|canoeing\ credit\ benefit\ for\ every\ employee|canoeing\ credit\ benefits\ for\ every\ employee|canoeing\ credit\ benefit\ for\ each\ employee|canoeing\ credit\ benefits\ for\ each\ employee|canoeing\ credit\ benefit\ for\ every\ worker|canoeing\ credit\ benefits\ for\ every\ worker|canoeing\ credit\ benefit\ for\ each\ worker|canoeing\ credit\ benefits\ for\ each\ worker|canoeing\ credit\ benefit\ for\ employee|canoeing\ credit\ benefits\ for\ employee|canoeing\ credit\ benefit\ for\ worker|canoeing\ credit\ benefits\ for\ worker|canoeing\ credit\ benefit\ for\ all\ the\ staff|canoeing\ credit\ benefits\ for\ all\ the\ staff|canoeing\ credit\ benefit\ for\ all\ the\ employees|canoeing\ credit\ benefits\ for\ all\ the\ employees|canoeing\ credit\ benefit\ perks|canoeing\ credit\ benefits\ perks|canoeing\ credit\ benefit\ weekly|canoeing\ credit\ benefits\ weekly|canoeing\ credit\ benefit\ \$700|canoeing\ credit\ benefits\ \$700|canoeing\ credit\ benefit\ \$500|canoeing\ credit\ benefits\ \$500|canoeing\ credit\ benefit\ worth\ \$950|canoeing\ credit\ benefits\ worth\ \$950|canoeing\ credit\ benefit\ worth\ \$700|canoeing\ credit\ benefits\ worth\ \$700|canoeing\ credit\ benefit\ up\ to\ \$700|canoeing\ credit\ benefits\ up\ to\ \$700|canoeing\ credit\ benefit\ for\ sons|canoeing\ credit\ benefits\ for\ sons|canoeing\ credit\ benefit\ for\ daughters|canoeing\ credit\ benefits\ for\ daughters|canoeing\ credit\ benefit\ for\ siblings|canoeing\ credit\ benefits\ for\ siblings|canoeing\ credit\ benefit\ for\ brothers|canoeing\ credit\ benefits\ for\ brothers|canoeing\ credit\ benefit\ for\ sisters|canoeing\ credit\ benefits\ for\ sisters|canoeing\ credit\ benefit\ for\ husbands|canoeing\ credit\ benefits\ for\ husbands|canoeing\ credit\ benefit\ for\ wives|canoeing\ credit\ benefits\ for\ wives|canoeing\ credit\ benefit\ for\ grandchildren|canoeing\ credit\ benefits\ for\ grandchildren|canoeing\ credit\ benefit\ for\ nieces|canoeing\ credit\ benefits\ for\ nieces|canoeing\ credit\ benefit\ for\ nephews|canoeing\ credit\ benefits\ for\ nephews|canoeing\ credit\ benefit\ for\ uncles|canoeing\ credit\ benefits\ for\ uncles|canoeing\ credit\ benefit\ for\ aunts|canoeing\ credit\ benefits\ for\ aunts|canoeing\ credit\ benefit\ for\ cousins|canoeing\ credit\ benefits\ for\ cousins|canoeing\ credit\ benefit\ wallet|canoeing\ credit\ benefits\ wallet|canoeing\ credit\ benefit\ gift|canoeing\ credit\ benefits\ gift|canoeing\ credit\ benefit\ coupon|canoeing\ credit\ benefits\ coupon|canoeing\ credit\ benefit\ deal|canoeing\ credit\ benefits\ deal|canoeing\ credit\ benefit\ credit\ card|canoeing\ credit\ benefits\ credit\ card|canoeing\ credit\ benefit\ gift\ card|canoeing\ credit\ benefits\ gift\ card|canoeing\ credit\ benefit\ \$2000|canoeing\ credit\ benefits\ \$2000|canoeing\ credit\ benefit\ worth\ \$2000|canoeing\ credit\ benefits\ worth\ \$2000|canoeing\ credit\ benefit\ up\ to\ \$2000|canoeing\ credit\ benefits\ up\ to\ \$2000|canoeing\ credit\ benefit\ \$325|canoeing\ credit\ benefits\ \$325|canoeing\ credit\ benefit\ \$375|canoeing\ credit\ benefits\ \$375|canoeing\ credit\ benefit…|canoeing\ credit\ benefits…|canoeing\ credit\ benefit\ …|canoeing\ credit\ benefits\ …|canoeing\ credit\ benefit\-|canoeing\ credit\ benefits\-|canoeing\ credit\ benefit\ \-|canoeing\ credit\ benefits\ \-|canoeing\ credit\ benefit–|canoeing\ credit\ benefits–|canoeing\ credit\ benefit—|canoeing\ credit\ benefits—|canoeing\ credit\ benefit\ wallet\ for\ employees|canoeing\ credit\ benefits\ wallet\ for\ employees|canoeing\ credit\ benefit\ wallet\ for\ staff|canoeing\ credit\ benefits\ wallet\ for\ staff|canoeing\ credit\ benefit\ for\ in\-laws|canoeing\ credit\ benefits\ for\ in\-laws|canoeing\ credit\ benefit\ for\ stepchildren|canoeing\ credit\ benefits\ for\ stepchildren|canoeing\ credit\ benefit\ for\ stepkids|canoeing\ credit\ benefits\ for\ stepkids|canoeing\ credit\ benefit\ for\ foster\ children|canoeing\ credit\ benefits\ for\ foster\ children|canoeing\ credit\ benefit\ for\ adopted\ children|canoeing\ credit\ benefits\ for\ adopted\ children|canoeing\ credit\ benefit\ for\ godchildren|canoeing\ credit\ benefits\ for\ godchildren|canoeing\ credit\ benefit\ for\ grandsons|canoeing\ credit\ benefits\ for\ grandsons|canoeing\ credit\ benefit\ for\ granddaughters|canoeing\ credit\ benefits\ for\ granddaughters|canoeing\ credit\ benefit\ for\ great\-grandchildren|canoeing\ credit\ benefits\ for\ great\-grandchildren|canoeing\ credit\ benefit\ for\ parents\-in\-law|canoeing\ credit\ benefits\ for\ parents\-in\-law|canoeing\ credit\ benefit\ for\ mothers\-in\-law|canoeing\ credit\ benefits\ for\ mothers\-in\-law|canoeing\ credit\ benefit\ for\ fathers\-in\-law|canoeing\ credit\ benefits\ for\ fathers\-in\-law|canoeing\ credit\ benefit\ for\ sisters\-in\-law|canoeing\ credit\ benefits\ for\ sisters\-in\-law|canoeing\ credit\ benefit\ for\ brothers\-in\-law|canoeing\ credit\ benefits\ for\ brothers\-in\-law|canoeing\ credit\ benefit\ check|canoeing\ credit\ benefits\ check|canoeing\ credit\ benefit\ payout|canoeing\ credit\ benefits\ payout|canoeing\ credit\ benefit\ app|canoeing\ credit\ benefits\ app|canoeing\ credit\ benefit\ portal|canoeing\ credit\ benefits\ portal|canoeing\ credit\ benefit\ account|canoeing\ credit\ benefits\ account|canoeing\ credit\ benefit\ balance|canoeing\ credit\ benefits\ balance|canoeing\ credit\ benefit\ \$2500|canoeing\ credit\ benefits\ \$2500|canoeing\ credit\ benefit\ worth\ \$2500|canoeing\ credit\ benefits\ worth\ \$2500|canoeing\ credit\ benefit\ up\ to\ \$2500|canoeing\ credit\ benefits\ up\ to\ \$2500|canoeing\ credit\ benefit\ \$100|canoeing\ credit\ benefits\ \$100|canoeing\ credit\ benefit\ \$425|canoeing\ credit\ benefits\ \$425|canoeing\ credit\ benefit\ \$475|canoeing\ credit\ benefits\ \$475|canoeing\ credit\ benefit\ each\ month|canoeing\ credit\ benefits\ each\ month|canoeing\ credit\ benefit\ every\ month|canoeing\ credit\ benefits\ every\ month|canoeing\ credit\ benefit\ each\ year|canoeing\ credit\ benefits\ each\ year|canoeing\ credit\ benefit\ every\ year|canoeing\ credit\ benefits\ every\ year|canoeing\ credit\ benefit\ each\ week|canoeing\ credit\ benefits\ each\ week|canoeing\ credit\ benefit\ every\ week|canoeing\ credit\ benefits\ every\ week|canoeing\ credit\ benefit\ each\ day|canoeing\ credit\ benefits\ each\ day|canoeing\ credit\ benefit\ every\ day|canoeing\ credit\ benefits\ every\ day|canoeing\ credit\ benefit\ per\ week|canoeing\ credit\ benefits\ per\ week|canoeing\ credit\ benefit\ per\ day|canoeing\ credit\ benefits\ per\ day|canoeing\ credit\ benefit;|canoeing\ credit\ benefits;|canoeing\ credit\ benefit,|canoeing\ credit\ benefits,|canoeing\ credit\ benefit\ check\ for\ employees|canoeing\ credit\ benefits\ check\ for\ employees|canoeing\ credit\ benefit\ account\ for\ staff|canoeing\ credit\ benefits\ account\ for\ staff|free\ canoeing\ credit\ benefits\ for\ all\ staff|free\ canoeing\ credit\ benefit\ for\ all\ employees|free\ canoeing\ credit\ benefits\ for\ all\ employees|free\ canoeing\ credit\ benefits\ for\ team|free\ canoeing\ credit\ benefit\ for\ volunteers|free\ canoeing\ credit\ benefits\ for\ volunteers|free\ canoeing\ credit\ benefit\ for\ workers|free\ canoeing\ credit\ benefits\ for\ workers|free\ canoeing\ credit\ benefit\ for\ everyone|free\ canoeing\ credit\ benefits\ for\ everyone|free\ canoeing\ credit\ benefit\ for\ team\ members|free\ canoeing\ credit\ benefits\ for\ team\ members|free\ canoeing\ credit\ benefit\ for\ colleagues|free\ canoeing\ credit\ benefits\ for\ colleagues|includes\ canoeing\ credit\ benefit\ for\ staff|includes\ canoeing\ credit\ benefits\ for\ staff|includes\ canoeing\ credit\ benefit\ for\ employees|includes\ canoeing\ credit\ benefits\ for\ employees|includes\ canoeing\ credit\ benefit\ for\ all\ staff|includes\ canoeing\ credit\ benefits\ for\ all\ staff|includes\ canoeing\ credit\ benefit\ for\ all\ employees|includes\ canoeing\ credit\ benefits\ for\ all\ employees|includes\ canoeing\ credit\ benefit\ for\ team|includes\ canoeing\ credit\ benefits\ for\ team|includes\ canoeing\ credit\ benefit\ for\ volunteers|includes\ canoeing\ credit\ benefits\ for\ volunteers|includes\ canoeing\ credit\ benefit\ for\ workers|includes\ canoeing\ credit\ benefits\ for\ workers|includes\ canoeing\ credit\ benefit\ for\ everyone|includes\ canoeing\ credit\ benefits\ for\ everyone|includes\ canoeing\ credit\ benefit\ for\ team\ members|includes\ canoeing\ credit\ benefits\ for\ team\ members|includes\ canoeing\ credit\ benefit\ for\ colleagues|includes\ canoeing\ credit\ benefits\ for\ colleagues|with\ canoeing\ credit\ benefit\ for\ staff|with\ canoeing\ credit\ benefits\ for\ staff|with\ canoeing\ credit\ benefit\ for\ employees|with\ canoeing\ credit\ benefits\ for\ employees|with\ canoeing\ credit\ benefit\ for\ all\ staff|with\ canoeing\ credit\ benefits\ for\ all\ staff|with\ canoeing\ credit\ benefit\ for\ all\ employees|with\ canoeing\ credit\ benefits\ for\ all\ employees|with\ canoeing\ credit\ benefit\ for\ team|with\ canoeing\ credit\ benefits\ for\ team|with\ canoeing\ credit\ benefit\ for\ volunteers|with\ canoeing\ credit\ benefits\ for\ volunteers|with\ canoeing\ credit\ benefit\ for\ workers|with\ canoeing\ credit\ benefits\ for\ workers|with\ canoeing\ credit\ benefit\ for\ everyone|with\ canoeing\ credit\ benefits\ for\ everyone|with\ canoeing\ credit\ benefit\ for\ team\ members|with\ canoeing\ credit\ benefits\ for\ team\ members|with\ canoeing\ credit\ benefit\ for\ colleagues|with\ canoeing\ credit\ benefits\ for\ colleagues|our\ canoeing\ credit\ benefits\ for\ employees|our\ canoeing\ credit\ benefit\ for\ all\ staff|our\ canoeing\ credit\ benefits\ for\ all\ staff|our\ canoeing\ credit\ benefit\ for\ all\ employees|our\ canoeing\ credit\ benefits\ for\ all\ employees|our\ canoeing\ credit\ benefits\ for\ team|our\ canoeing\ credit\ benefit\ for\ volunteers|our\ canoeing\ credit\ benefits\ for\ volunteers|our\ canoeing\ credit\ benefit\ for\ workers|our\ canoeing\ credit\ benefits\ for\ workers|our\ canoeing\ credit\ benefit\ for\ everyone|our\ canoeing\ credit\ benefits\ for\ everyone|our\ canoeing\ credit\ benefit\ for\ team\ members|our\ canoeing\ credit\ benefits\ for\ team\ members|our\ canoeing\ credit\ benefit\ for\ colleagues|our\ canoeing\ credit\ benefits\ for\ colleagues|your\ canoeing\ credit\ benefits\ for\ staff|your\ canoeing\ credit\ benefit\ for\ employees|your\ canoeing\ credit\ benefits\ for\ employees|your\ canoeing\ credit\ benefit\ for\ all\ staff|your\ canoeing\ credit\ benefits\ for\ all\ staff|your\ canoeing\ credit\ benefit\ for\ all\ employees|your\ canoeing\ credit\ benefits\ for\ all\ employees|your\ canoeing\ credit\ benefit\ for\ team|your\ canoeing\ credit\ benefits\ for\ team|your\ canoeing\ credit\ benefit\ for\ volunteers|your\ canoeing\ credit\ benefits\ for\ volunteers|your\ canoeing\ credit\ benefit\ for\ workers|your\ canoeing\ credit\ benefits\ for\ workers|your\ canoeing\ credit\ benefit\ for\ everyone|your\ canoeing\ credit\ benefits\ for\ everyone|your\ canoeing\ credit\ benefit\ for\ team\ members|your\ canoeing\ credit\ benefits\ for\ team\ members|your\ canoeing\ credit\ benefit\ for\ colleagues|your\ canoeing\ credit\ benefits\ for\ colleagues|canoeing\ credit\ benefit\ for\ widows|canoeing\ credit\ benefits\ for\ widows|canoeing\ credit\ benefit\ for\ widowers|canoeing\ credit\ benefits\ for\ widowers|canoeing\ credit\ benefit\ for\ orphans|canoeing\ credit\ benefits\ for\ orphans|canoeing\ credit\ benefit\ for\ foster\ parents|canoeing\ credit\ benefits\ for\ foster\ parents|canoeing\ credit\ benefit\ for\ single\ parents|canoeing\ credit\ benefits\ for\ single\ parents|canoeing\ credit\ benefit\ for\ new\ parents|canoeing\ credit\ benefits\ for\ new\ parents|canoeing\ credit\ benefit\ for\ expecting\ mothers|canoeing\ credit\ benefits\ for\ expecting\ mothers|canoeing\ credit\ benefit\ for\ pregnant\ women|canoeing\ credit\ benefits\ for\ pregnant\ women|canoeing\ credit\ benefit\ helpline|canoeing\ credit\ benefits\ helpline|canoeing\ credit\ benefit\ hotline|canoeing\ credit\ benefits\ hotline|canoeing\ credit\ benefit\ center|canoeing\ credit\ benefits\ center|canoeing\ credit\ benefit\ centre|canoeing\ credit\ benefits\ centre|canoeing\ credit\ benefit\ office|canoeing\ credit\ benefits\ office|canoeing\ credit\ benefit\ desk|canoeing\ credit\ benefits\ desk|canoeing\ credit\ benefit\ line|canoeing\ credit\ benefits\ line|canoeing\ credit\ benefit\ \$3000|canoeing\ credit\ benefits\ \$3000|canoeing\ credit\ benefit\ worth\ \$3000|canoeing\ credit\ benefits\ worth\ \$3000|canoeing\ credit\ benefit\ up\ to\ \$3000|canoeing\ credit\ benefits\ up\ to\ \$3000|canoeing\ credit\ benefit\ \$525|canoeing\ credit\ benefits\ \$525|canoeing\ credit\ benefit\ \$575|canoeing\ credit\ benefits\ \$575|canoeing\ credit\ benefit\ twice\ a\ month|canoeing\ credit\ benefits\ twice\ a\ month|canoeing\ credit\ benefit\ twice\ a\ year|canoeing\ credit\ benefits\ twice\ a\ year|canoeing\ credit\ benefit\ once\ a\ month|canoeing\ credit\ benefits\ once\ a\ month|canoeing\ credit\ benefit\ once\ a\ year|canoeing\ credit\ benefits\ once\ a\ year|canoeing\ credit\ benefit\.\.|canoeing\ credit\ benefits\.\.|free\ canoeing\-credit\ benefit|free\ canoeing\-credit\ benefits|includes\ canoeing\-credit\ benefit|includes\ canoeing\-credit\ benefits|with\ canoeing\-credit\ benefit|with\ canoeing\-credit\ benefits|our\ canoeing\-credit\ benefit|our\ canoeing\-credit\ benefits|your\ canoeing\-credit\ benefit|your\ canoeing\-credit\ benefits|a\ canoeing\-credit\ benefits|the\ canoeing\-credit\ benefit|monthly\ canoeing\-credit\ benefit|monthly\ canoeing\-credit\ benefits|annual\ canoeing\-credit\ benefit|annual\ canoeing\-credit\ benefits|generous\ canoeing\-credit\ benefit|generous\ canoeing\-credit\ benefits|paid\ canoeing\-credit\ benefit|paid\ canoeing\-credit\ benefits|canoeing\-credit\ benefits\ for\ employees|canoeing\-credit\ benefits\ for\ all\ staff|canoeing\-credit\ benefits\ for\ all\ employees|canoeing\-credit\ benefits\ for\ team|canoeing\-credit\ benefit\ for\ volunteers|canoeing\-credit\ benefits\ for\ volunteers|canoeing\-credit\ benefit\ for\ workers|canoeing\-credit\ benefits\ for\ workers|canoeing\-credit\ benefit\ for\ everyone|canoeing\-credit\ benefits\ for\ everyone|canoeing\-credit\ benefit\ for\ team\ members|canoeing\-credit\ benefits\ for\ team\ members|canoeing\-credit\ benefit\ for\ colleagues|canoeing\-credit\ benefits\ for\ colleagues|canoeing\-credit\ benefit\ for\ contractors|canoeing\-credit\ benefits\ for\ contractors|canoeing\-credit\ benefit\ for\ interns|canoeing\-credit\ benefits\ for\ interns|canoeing\-credit\ benefit\ package|canoeing\-credit\ benefits\ package|canoeing\-credit\ benefit\ scheme|canoeing\-credit\ benefits\ scheme|canoeing\-credit\ benefit\ policy|canoeing\-credit\ benefits\ policy|canoeing\-credit\ benefit\ perk|canoeing\-credit\ benefits\ perk|canoeing\-credit\ benefit\ options|canoeing\-credit\ benefits\ options|canoeing\ credit\ benefit\ \$3500|canoeing\ credit\ benefits\ \$3500|canoeing\ credit\ benefit\ worth\ \$3500|canoeing\ credit\ benefits\ worth\ \$3500|canoeing\ credit\ benefit\ up\ to\ \$3500|canoeing\ credit\ benefits\ up\ to\ \$3500|canoeing\ credit\ benefit\ \$625|canoeing\ credit\ benefits\ \$625|canoeing\ credit\ benefit\ \$675|canoeing\ credit\ benefits\ \$675|canoeing\ credit\ benefit\ for\ stepparents|canoeing\ credit\ benefits\ for\ stepparents|canoeing\ credit\ benefit\ for\ stepmothers|canoeing\ credit\ benefits\ for\ stepmothers|canoeing\ credit\ benefit\ for\ stepfathers|canoeing\ credit\ benefits\ for\ stepfathers|canoeing\ credit\ benefit\ for\ godparents|canoeing\ credit\ benefits\ for\ godparents|canoeing\ credit\ benefit\ for\ godmothers|canoeing\ credit\ benefits\ for\ godmothers|canoeing\ credit\ benefit\ for\ godfathers|canoeing\ credit\ benefits\ for\ godfathers|canoeing\ credit\ benefit\ for\ boyfriends|canoeing\ credit\ benefits\ for\ boyfriends|canoeing\ credit\ benefit\ for\ girlfriends|canoeing\ credit\ benefits\ for\ girlfriends|canoeing\ credit\ benefit\ marketplace|canoeing\ credit\ benefits\ marketplace|canoeing\ credit\ benefit\ store|canoeing\ credit\ benefits\ store|canoeing\ credit\ benefit\ shop|canoeing\ credit\ benefits\ shop|canoeing\ credit\ benefit\ catalog|canoeing\ credit\ benefits\ catalog|canoeing\ credit\ benefit\ catalogue|canoeing\ credit\ benefits\ catalogue|canoeing\ credit\ benefit\ directory|canoeing\ credit\ benefits\ directory|canoeing\ credit\ benefit\ guide|canoeing\ credit\ benefits\ guide|canoeing\ credit\ benefit\ handbook|canoeing\ credit\ benefits\ handbook|canoeing\ credit\ benefit\ every\ other\ month|canoeing\ credit\ benefits\ every\ other\ month|canoeing\ credit\ benefit\ every\ other\ year|canoeing\ credit\ benefits\ every\ other\ year|canoeing\ credit\ benefit\ every\ other\ week|canoeing\ credit\ benefits\ every\ other\ week|canoeing\ credit\ benefit\ twice\ weekly|canoeing\ credit\ benefits\ twice\ weekly|canoeing\ credit\ benefit\ twice\ monthly|canoeing\ credit\ benefits\ twice\ monthly|canoeing\ credit\ benefit\ twice\ yearly|canoeing\ credit\ benefits\ twice\ yearly|canoeing\ credit\ benefit\ once\ weekly|canoeing\ credit\ benefits\ once\ weekly|canoeing\ credit\ benefits\.\.\.|"canoeing\ credit\ benefit"|"canoeing\ credit\ benefits"|'canoeing\ credit\ benefit'|'canoeing\ credit\ benefits'|“canoeing\ credit\ benefit”|“canoeing\ credit\ benefits”|‘canoeing\ credit\ benefit’|‘canoeing\ credit\ benefits’|\[canoeing\ credit\ benefit\]|\[canoeing\ credit\ benefits\]|\{canoeing\ credit\ benefit\}|\{canoeing\ credit\ benefits\}|«canoeing\ credit\ benefit»|«canoeing\ credit\ benefits»|\(canoeing\ credit\ benefit|\(canoeing\ credit\ benefits|\[canoeing\ credit\ benefit|\[canoeing\ credit\ benefits|canoeing​\ credit\ benefit|canoeing​\ credit\ benefits|canoeing\ credit\ bene​fit|canoeing\ credit\ bene​fits|canoeing‌\ credit\ benefit|canoeing‌\ credit\ benefits|canoeing\ credit\ bene‌fit|canoeing\ credit\ bene‌fits|canoeing‍\ credit\ benefit|canoeing‍\ credit\ benefits|canoeing\ credit\ bene‍fit|canoeing\ credit\ bene‍fits|canoeing­\ credit\ benefit|canoeing­\ credit\ benefits|canoeing\ credit\ bene­fit|canoeing\ credit\ bene­fits|canoeing⁠\ credit\ benefit|canoeing⁠\ credit\ benefits|canoeing\ credit\ bene⁠fit|canoeing\ credit\ bene⁠fits|canoeing﻿\ credit\ benefit|canoeing﻿\ credit\ benefits|canoeing\ credit\ bene﻿fit|canoeing\ credit\ bene﻿fits|canoeing\ credit\ benefit\ \&\ perks|canoeing\ credit\ benefits\ \&\ perks|canoeing\ credit\ benefit\ \+\ perks|canoeing\ credit\ benefits\ \+\ perks|canoeing\ credit\ benefit\ \&\ benefits|canoeing\ credit\ benefits\ \&\ benefits|canoeing\ credit\ benefit\ \+\ benefits|canoeing\ credit\ benefits\ \+\ benefits|canoeing\ credit\ benefit\ \&\ extras|canoeing\ credit\ benefits\ \&\ extras|canoeing\ credit\ benefit\ \+\ extras|canoeing\ credit\ benefits\ \+\ extras|plus\ canoeing\ credit\ benefit|plus\ canoeing\ credit\ benefits|plus\ canoeing\ credit\ benefit\ program|plus\ canoeing\ credit\ benefits\ program|also\ canoeing\ credit\ benefit|also\ canoeing\ credit\ benefits|also\ canoeing\ credit\ benefit\ program|also\ canoeing\ credit\ benefits\ program|our\ canoeing\ credit\ benefit\ scheme|our\ canoeing\ credit\ benefits\ scheme|our\ canoeing\ credit\ benefit\ perk|our\ canoeing\ credit\ benefits\ perk|your\ canoeing\ credit\ benefits\ program|your\ canoeing\ credit\ benefits\ plan|your\ canoeing\ credit\ benefit\ package|your\ canoeing\ credit\ benefits\ package|your\ canoeing\ credit\ benefit\ scheme|your\ canoeing\ credit\ benefits\ scheme|your\ canoeing\ credit\ benefit\ perk|your\ canoeing\ credit\ benefits\ perk|the\ canoeing\ credit\ benefits\ program|the\ canoeing\ credit\ benefits\ scheme|the\ canoeing\ credit\ benefits\ perk|a\ canoeing\ credit\ benefits\ scheme|a\ canoeing\ credit\ benefits\ perk|free\ canoeing\ credit\ benefit\ package|free\ canoeing\ credit\ benefits\ package|free\ canoeing\ credit\ benefit\ scheme|free\ canoeing\ credit\ benefits\ scheme|free\ canoeing\ credit\ benefit\ perk|free\ canoeing\ credit\ benefits\ perk|staff\ canoeing\ credit\ benefits\ program|staff\ canoeing\ credit\ benefit\ plan|staff\ canoeing\ credit\ benefits\ plan|staff\ canoeing\ credit\ benefit\ package|staff\ canoeing\ credit\ benefits\ package|staff\ canoeing\ credit\ benefit\ scheme|staff\ canoeing\ credit\ benefits\ scheme|staff\ canoeing\ credit\ benefit\ perk|staff\ canoeing\ credit\ benefits\ perk|employee\ canoeing\ credit\ benefits\ plan|employee\ canoeing\ credit\ benefit\ package|employee\ canoeing\ credit\ benefits\ package|employee\ canoeing\ credit\ benefit\ scheme|employee\ canoeing\ credit\ benefits\ scheme|employee\ canoeing\ credit\ benefit\ perk|employee\ canoeing\ credit\ benefits\ perk|monthly\ canoeing\ credit\ benefit\ scheme|monthly\ canoeing\ credit\ benefits\ scheme|monthly\ canoeing\ credit\ benefit\ perk|monthly\ canoeing\ credit\ benefits\ perk|annual\ canoeing\ credit\ benefits\ program|annual\ canoeing\ credit\ benefits\ plan|annual\ canoeing\ credit\ benefits\ package|annual\ canoeing\ credit\ benefit\ scheme|annual\ canoeing\ credit\ benefits\ scheme|annual\ canoeing\ credit\ benefit\ perk|annual\ canoeing\ credit\ benefits\ perk|generous\ canoeing\ credit\ benefits\ plan|generous\ canoeing\ credit\ benefits\ package|generous\ canoeing\ credit\ benefit\ scheme|generous\ canoeing\ credit\ benefits\ scheme|generous\ canoeing\ credit\ benefit\ perk|generous\ canoeing\ credit\ benefits\ perk|paid\ canoeing\ credit\ benefit\ program|paid\ canoeing\ credit\ benefits\ program|paid\ canoeing\ credit\ benefit\ plan|paid\ canoeing\ credit\ benefits\ plan|paid\ canoeing\ credit\ benefit\ package|paid\ canoeing\ credit\ benefits\ package|paid\ canoeing\ credit\ benefit\ scheme|paid\ canoeing\ credit\ benefits\ scheme|paid\ canoeing\ credit\ benefit\ perk|paid\ canoeing\ credit\ benefits\ perk|includes\ canoeing\ credit\ benefits\ program|includes\ canoeing\ credit\ benefit\ plan|includes\ canoeing\ credit\ benefits\ plan|includes\ canoeing\ credit\ benefit\ package|includes\ canoeing\ credit\ benefits\ package|includes\ canoeing\ credit\ benefit\ scheme|includes\ canoeing\ credit\ benefits\ scheme|includes\ canoeing\ credit\ benefit\ perk|includes\ canoeing\ credit\ benefits\ perk|with\ canoeing\ credit\ benefit\ program|with\ canoeing\ credit\ benefits\ program|with\ canoeing\ credit\ benefit\ plan|with\ canoeing\ credit\ benefits\ plan|with\ canoeing\ credit\ benefit\ package|with\ canoeing\ credit\ benefits\ package|with\ canoeing\ credit\ benefit\ scheme|with\ canoeing\ credit\ benefits\ scheme|with\ canoeing\ credit\ benefit\ perk|with\ canoeing\ credit\ benefits\ perk|canoeing\ credit\ benefit\ for\ fiances|canoeing\ credit\ benefits\ for\ fiances|canoeing\ credit\ benefit\ for\ fiancees|canoeing\ credit\ benefits\ for\ fiancees|canoeing\ credit\ benefit\ for\ roommates|canoeing\ credit\ benefits\ for\ roommates|canoeing\ credit\ benefit\ for\ housemates|canoeing\ credit\ benefits\ for\ housemates|canoeing\ credit\ benefit\ for\ neighbors|canoeing\ credit\ benefits\ for\ neighbors|canoeing\ credit\ benefit\ for\ neighbours|canoeing\ credit\ benefits\ for\ neighbours|canoeing\ credit\ benefit\ for\ guests|canoeing\ credit\ benefits\ for\ guests|canoeing\ credit\ benefit\ for\ visitors|canoeing\ credit\ benefits\ for\ visitors|canoeing\ credit\ benefit\ lounge|canoeing\ credit\ benefits\ lounge|canoeing\ credit\ benefit\ room|canoeing\ credit\ benefits\ room|canoeing\ credit\ benefit\ space|canoeing\ credit\ benefits\ space|canoeing\ credit\ benefit\ area|canoeing\ credit\ benefits\ area|canoeing\ credit\ benefit\ zone|canoeing\ credit\ benefits\ zone|canoeing\ credit\ benefit\ corner|canoeing\ credit\ benefits\ corner|canoeing\ credit\ benefit\ hub|canoeing\ credit\ benefits\ hub|canoeing\ credit\ benefit\ club|canoeing\ credit\ benefits\ club|canoeing\ credit\ benefit\ \$4000|canoeing\ credit\ benefits\ \$4000|canoeing\ credit\ benefit\ worth\ \$4000|canoeing\ credit\ benefits\ worth\ \$4000|canoeing\ credit\ benefit\ up\ to\ \$4000|canoeing\ credit\ benefits\ up\ to\ \$4000|canoeing\ credit\ benefit\ \$725|canoeing\ credit\ benefits\ \$725|canoeing\ credit\ benefit\ \$775|canoeing\ credit\ benefits\ \$775|canoeing\ credit\ benefit\ every\ fortnight|canoeing\ credit\ benefits\ every\ fortnight|canoeing\ credit\ benefit\ fortnightly|canoeing\ credit\ benefits\ fortnightly|canoeing\ credit\ benefit\ biweekly|canoeing\ credit\ benefits\ biweekly|canoeing\ credit\ benefit\ every\ two\ weeks|canoeing\ credit\ benefits\ every\ two\ weeks|canoeing\ credit\ benefit\ every\ two\ months|canoeing\ credit\ benefits\ every\ two\ months|canoeing\ credit\ benefit\~|canoeing\ credit\ benefits\~|canoeing\ credit\ benefit\*|canoeing\ credit\ benefits\*|canoeing\ credit\ benefit\ for\ landlords|canoeing\ credit\ benefits\ for\ landlords|canoeing\ credit\ benefit\ for\ landladies|canoeing\ credit\ benefits\ for\ landladies|canoeing\ credit\ benefit\ for\ tenants|canoeing\ credit\ benefits\ for\ tenants|canoeing\ credit\ benefit\ for\ renters|canoeing\ credit\ benefits\ for\ renters|canoeing\ credit\ benefit\ for\ homeowners|canoeing\ credit\ benefits\ for\ homeowners|canoeing\ credit\ benefit\ for\ residents|canoeing\ credit\ benefits\ for\ residents|canoeing\ credit\ benefit\ for\ occupants|canoeing\ credit\ benefits\ for\ occupants|canoeing\ credit\ benefit\ for\ dwellers|canoeing\ credit\ benefits\ for\ dwellers|canoeing\ credit\ benefit\ for\ lodgers|canoeing\ credit\ benefits\ for\ lodgers|canoeing\ credit\ benefit\ for\ boarders|canoeing\ credit\ benefits\ for\ boarders|canoeing\ credit\ benefit\ arena|canoeing\ credit\ benefits\ arena|canoeing\ credit\ benefit\ stadium|canoeing\ credit\ benefits\ stadium|canoeing\ credit\ benefit\ venue|canoeing\ credit\ benefits\ venue|canoeing\ credit\ benefit\ campus|canoeing\ credit\ benefits\ campus|canoeing\ credit\ benefit\ facility|canoeing\ credit\ benefits\ facility|canoeing\ credit\ benefit\ complex|canoeing\ credit\ benefits\ complex|canoeing\ credit\ benefit\ pavilion|canoeing\ credit\ benefits\ pavilion|canoeing\ credit\ benefit\ terrace|canoeing\ credit\ benefits\ terrace|canoeing\ credit\ benefit\ balcony|canoeing\ credit\ benefits\ balcony|canoeing\ credit\ benefit\ deck|canoeing\ credit\ benefits\ deck|canoeing\ credit\ benefit\ patio|canoeing\ credit\ benefits\ patio|canoeing\ credit\ benefit\ \$4500|canoeing\ credit\ benefits\ \$4500|canoeing\ credit\ benefit\ worth\ \$4500|canoeing\ credit\ benefits\ worth\ \$4500|canoeing\ credit\ benefit\ up\ to\ \$4500|canoeing\ credit\ benefits\ up\ to\ \$4500|canoeing\ credit\ benefit\ \$825|canoeing\ credit\ benefits\ \$825|canoeing\ credit\ benefit\ \$875|canoeing\ credit\ benefits\ \$875|canoeing\ credit\ benefit\ each\ quarter|canoeing\ credit\ benefits\ each\ quarter|canoeing\ credit\ benefit\ per\ quarter|canoeing\ credit\ benefits\ per\ quarter|canoeing\ credit\ benefit\ every\ semester|canoeing\ credit\ benefits\ every\ semester|canoeing\ credit\ benefit\ each\ semester|canoeing\ credit\ benefits\ each\ semester|canoeing\ credit\ benefit\ per\ semester|canoeing\ credit\ benefits\ per\ semester|canoeing\ credit\ benefit\ every\ trimester|canoeing\ credit\ benefits\ every\ trimester|canoeing\ credit\ benefit\^|canoeing\ credit\ benefits\^|canoeing\ credit\ benefit\#|canoeing\ credit\ benefits\#|canoeing\ credit\ benefit@|canoeing\ credit\ benefits@|•canoeing\ credit\ benefit|•canoeing\ credit\ benefits|\*\ canoeing\ credit\ benefit|\*\ canoeing\ credit\ benefits|>\ canoeing\ credit\ benefit|>\ canoeing\ credit\ benefits|—\ canoeing\ credit\ benefit|—\ canoeing\ credit\ benefits|–\ canoeing\ credit\ benefit|–\ canoeing\ credit\ benefits|enjoy\ canoeing\ credit\ benefit|enjoy\ canoeing\ credit\ benefits|enjoy\ canoeing\ credit\ benefit\ program|enjoy\ canoeing\ credit\ benefits\ program|get\ canoeing\ credit\ benefit|get\ canoeing\ credit\ benefits|get\ canoeing\ credit\ benefit\ program|get\ canoeing\ credit\ benefits\ program|receive\ canoeing\ credit\ benefit|receive\ canoeing\ credit\ benefits|receive\ canoeing\ credit\ benefit\ program|receive\ canoeing\ credit\ benefits\ program|offering\ canoeing\ credit\ benefit|offering\ canoeing\ credit\ benefits|offering\ canoeing\ credit\ benefit\ program|offering\ canoeing\ credit\ benefits\ program|providing\ canoeing\ credit\ benefit|providing\ canoeing\ credit\ benefits|providing\ canoeing\ credit\ benefit\ program|providing\ canoeing\ credit\ benefits\ program|featuring\ canoeing\ credit\ benefit|featuring\ canoeing\ credit\ benefits|featuring\ canoeing\ credit\ benefit\ program|featuring\ canoeing\ credit\ benefits\ program|canoeing\ credit\ benefit\ \&\ rewards|canoeing\ credit\ benefits\ \&\ rewards|canoeing\ credit\ benefit\ \+\ rewards|canoeing\ credit\ benefits\ \+\ rewards|canoeing\ credit\ benefit\ \&\ savings|canoeing\ credit\ benefits\ \&\ savings|canoeing\ credit\ benefit\ \+\ savings|canoeing\ credit\ benefits\ \+\ savings|canoeing\ credit\ benefit\ \&\ discounts|canoeing\ credit\ benefits\ \&\ discounts|canoeing\ credit\ benefit\ \+\ discounts|canoeing\ credit\ benefits\ \+\ discounts|‹canoeing\ credit\ benefit›|‹canoeing\ credit\ benefits›|„canoeing\ credit\ benefit“|„canoeing\ credit\ benefits“|〈canoeing\ credit\ benefit〉|〈canoeing\ credit\ benefits〉|​canoeing\ credit\ benefit|​canoeing\ credit\ benefits|canoeing\ credit\ benefit​|canoeing\ credit\ benefits​|⁠canoeing\ credit\ benefit|⁠canoeing\ credit\ benefits|canoeing\ credit\ benefit⁠|canoeing\ credit\ benefits⁠|﻿canoeing\ credit\ benefit|﻿canoeing\ credit\ benefits|canoeing\ credit\ benefit﻿|canoeing\ credit\ benefits﻿|great\ canoeing\ credit\ benefit|great\ canoeing\ credit\ benefits|great\ canoeing\ credit\ benefit\ program|discounted\ canoeing\ credit\ benefit|discounted\ canoeing\ credit\ benefits|discounted\ canoeing\ credit\ benefit\ program|employer\-paid\ canoeing\ credit\ benefit|employer\-paid\ canoeing\ credit\ benefits|employer\-paid\ canoeing\ credit\ benefit\ program|company\-paid\ canoeing\ credit\ benefit|company\-paid\ canoeing\ credit\ benefits|company\-paid\ canoeing\ credit\ benefit\ program|exclusive\ canoeing\ credit\ benefit|exclusive\ canoeing\ credit\ benefits|exclusive\ canoeing\ credit\ benefit\ program|premium\ canoeing\ credit\ benefit|premium\ canoeing\ credit\ benefits|premium\ canoeing\ credit\ benefit\ program|canoeing\ credit\ benefit\ after\ probation|canoeing\ credit\ benefits\ after\ probation|canoeing\ credit\ benefit\ for\ part\-time\ employees|canoeing\ credit\ benefits\ for\ part\-time\ employees|canoeing\ credit\ benefit\ for\ full\-time\ employees|canoeing\ credit\ benefits\ for\ full\-time\ employees|canoeing\ credit\ benefit\?\?|canoeing\ credit\ benefits\?\?|canoeing\ credit\ benefits!\?|canoeing\ credit\ benefit\ for\ customers|canoeing\ credit\ benefits\ for\ customers|canoeing\ credit\ benefit\ for\ clients|canoeing\ credit\ benefits\ for\ clients|canoeing\ credit\ benefits\ for\ members|canoeing\ credit\ benefit\ for\ subscribers|canoeing\ credit\ benefits\ for\ subscribers|canoeing\ credit\ benefit\ for\ patrons|canoeing\ credit\ benefits\ for\ patrons|canoeing\ credit\ benefit\ for\ shoppers|canoeing\ credit\ benefits\ for\ shoppers|canoeing\ credit\ benefit\ for\ buyers|canoeing\ credit\ benefits\ for\ buyers|canoeing\ credit\ benefit\ for\ users|canoeing\ credit\ benefits\ for\ users|canoeing\ credit\ benefit\ studio|canoeing\ credit\ benefits\ studio|canoeing\ credit\ benefit\ gymnasium|canoeing\ credit\ benefits\ gymnasium|canoeing\ credit\ benefit\ courtyard|canoeing\ credit\ benefits\ courtyard|canoeing\ credit\ benefit\ garden|canoeing\ credit\ benefits\ garden|canoeing\ credit\ benefit\ rooftop|canoeing\ credit\ benefits\ rooftop|canoeing\ credit\ benefit\ clubhouse|canoeing\ credit\ benefits\ clubhouse|canoeing\ credit\ benefit\ lodge|canoeing\ credit\ benefits\ lodge|canoeing\ credit\ benefit\ resort|canoeing\ credit\ benefits\ resort|canoeing\ credit\ benefit\ \$5000|canoeing\ credit\ benefits\ \$5000|canoeing\ credit\ benefit\ worth\ \$5000|canoeing\ credit\ benefits\ worth\ \$5000|canoeing\ credit\ benefit\ up\ to\ \$5000|canoeing\ credit\ benefits\ up\ to\ \$5000|canoeing\ credit\ benefit\ \$925|canoeing\ credit\ benefits\ \$925|canoeing\ credit\ benefit\ \$975|canoeing\ credit\ benefits\ \$975|canoeing\ credit\ benefit\ per\ annum|canoeing\ credit\ benefits\ per\ annum|canoeing\ credit\ benefit\ each\ trimester|canoeing\ credit\ benefits\ each\ trimester|canoeing\ credit\ benefit\ per\ trimester|canoeing\ credit\ benefits\ per\ trimester|canoeing\ credit\ benefit\ every\ academic\ year|canoeing\ credit\ benefits\ every\ academic\ year|canoeing\ credit\ benefit\ each\ academic\ year|canoeing\ credit\ benefits\ each\ academic\ year|claim\ canoeing\ credit\ benefit|claim\ canoeing\ credit\ benefits|redeem\ canoeing\ credit\ benefit|redeem\ canoeing\ credit\ benefits|unlock\ canoeing\ credit\ benefit|unlock\ canoeing\ credit\ benefits|access\ canoeing\ credit\ benefit|access\ canoeing\ credit\ benefits|explore\ canoeing\ credit\ benefit|explore\ canoeing\ credit\ benefits|discover\ canoeing\ credit\ benefit|discover\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ \&\ bonuses|canoeing\ credit\ benefits\ \&\ bonuses|canoeing\ credit\ benefit\ \+\ bonuses|canoeing\ credit\ benefits\ \+\ bonuses|canoeing\ credit\ benefit\ \&\ offers|canoeing\ credit\ benefits\ \&\ offers|canoeing\ credit\ benefit\ \+\ offers|canoeing\ credit\ benefits\ \+\ offers|canoeing\ credit\ benefit\ \&\ deals|canoeing\ credit\ benefits\ \&\ deals|canoeing\ credit\ benefit\ \+\ deals|canoeing\ credit\ benefits\ \+\ deals|《canoeing\ credit\ benefit》|《canoeing\ credit\ benefits》|「canoeing\ credit\ benefit」|「canoeing\ credit\ benefits」|【canoeing\ credit\ benefit】|【canoeing\ credit\ benefits】|canoeing\ credit\ benefit%|canoeing\ credit\ benefits%|amazing\ canoeing\ credit\ benefit|amazing\ canoeing\ credit\ benefits|amazing\ canoeing\ credit\ benefit\ program|wonderful\ canoeing\ credit\ benefit|wonderful\ canoeing\ credit\ benefits|wonderful\ canoeing\ credit\ benefit\ program|outstanding\ canoeing\ credit\ benefit|outstanding\ canoeing\ credit\ benefits|outstanding\ canoeing\ credit\ benefit\ program|exceptional\ canoeing\ credit\ benefit|exceptional\ canoeing\ credit\ benefits|exceptional\ canoeing\ credit\ benefit\ program|special\ canoeing\ credit\ benefit|special\ canoeing\ credit\ benefits|special\ canoeing\ credit\ benefit\ program|unique\ canoeing\ credit\ benefit|unique\ canoeing\ credit\ benefits|unique\ canoeing\ credit\ benefit\ program|\$200\ canoeing\ credit\ benefit|\$200\ canoeing\ credit\ benefits|\$500\ canoeing\ credit\ benefit|\$500\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ on\ fridays|canoeing\ credit\ benefits\ on\ fridays|canoeing\ credit\ benefit\ on\ weekends|canoeing\ credit\ benefits\ on\ weekends|canoeing\ credit\ benefit\ every\ friday|canoeing\ credit\ benefit\ each\ friday|canoeing\ credit\ benefit\ for\ athletes|canoeing\ credit\ benefits\ for\ athletes|canoeing\ credit\ benefit\ for\ players|canoeing\ credit\ benefits\ for\ players|canoeing\ credit\ benefit\ for\ coaches|canoeing\ credit\ benefits\ for\ coaches|canoeing\ credit\ benefit\ for\ referees|canoeing\ credit\ benefits\ for\ referees|canoeing\ credit\ benefit\ for\ spectators|canoeing\ credit\ benefits\ for\ spectators|canoeing\ credit\ benefit\ for\ fans|canoeing\ credit\ benefits\ for\ fans|canoeing\ credit\ benefit\ for\ supporters|canoeing\ credit\ benefits\ for\ supporters|canoeing\ credit\ benefit\ field|canoeing\ credit\ benefits\ field|canoeing\ credit\ benefit\ pitch|canoeing\ credit\ benefits\ pitch|canoeing\ credit\ benefit\ rink|canoeing\ credit\ benefits\ rink|canoeing\ credit\ benefit\ pool|canoeing\ credit\ benefits\ pool|canoeing\ credit\ benefit\ track|canoeing\ credit\ benefits\ track|canoeing\ credit\ benefit\ trail|canoeing\ credit\ benefits\ trail|canoeing\ credit\ benefit\ beach|canoeing\ credit\ benefits\ beach|canoeing\ credit\ benefit\ \$5500|canoeing\ credit\ benefits\ \$5500|canoeing\ credit\ benefit\ worth\ \$5500|canoeing\ credit\ benefits\ worth\ \$5500|canoeing\ credit\ benefit\ up\ to\ \$5500|canoeing\ credit\ benefits\ up\ to\ \$5500|canoeing\ credit\ benefit\ \$1025|canoeing\ credit\ benefits\ \$1025|canoeing\ credit\ benefit\ \$1075|canoeing\ credit\ benefits\ \$1075|canoeing\ credit\ benefit\ each\ season|canoeing\ credit\ benefits\ each\ season|canoeing\ credit\ benefit\ per\ season|canoeing\ credit\ benefits\ per\ season|canoeing\ credit\ benefit\ every\ term|canoeing\ credit\ benefits\ every\ term|canoeing\ credit\ benefit\ each\ term|canoeing\ credit\ benefits\ each\ term|canoeing\ credit\ benefit\ per\ term|canoeing\ credit\ benefits\ per\ term|join\ canoeing\ credit\ benefit|join\ canoeing\ credit\ benefits|try\ canoeing\ credit\ benefit|try\ canoeing\ credit\ benefits|book\ canoeing\ credit\ benefit|book\ canoeing\ credit\ benefits|reserve\ canoeing\ credit\ benefit|reserve\ canoeing\ credit\ benefits|schedule\ canoeing\ credit\ benefit|schedule\ canoeing\ credit\ benefits|attend\ canoeing\ credit\ benefit|attend\ canoeing\ credit\ benefits|canoeing\ credit\ benefit\ \&\ prizes|canoeing\ credit\ benefits\ \&\ prizes|canoeing\ credit\ benefit\ \+\ prizes|canoeing\ credit\ benefits\ \+\ prizes|canoeing\ credit\ benefit\ \&\ gifts|canoeing\ credit\ benefits\ \&\ gifts|canoeing\ credit\ benefit\ \+\ gifts|canoeing\ credit\ benefits\ \+\ gifts|canoeing\ credit\ benefit\ \&\ treats|canoeing\ credit\ benefits\ \&\ treats|canoeing\ credit\ benefit\ \+\ treats|canoeing\ credit\ benefits\ \+\ treats|〔canoeing\ credit\ benefit〕|〔canoeing\ credit\ benefits〕|『canoeing\ credit\ benefit』|『canoeing\ credit\ benefits』|canoeing\ credit\ benefit_|canoeing\ credit\ benefits_|canoeing\ credit\ benefit>|canoeing\ credit\ benefits>)[.!)]?$/.test(x));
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
