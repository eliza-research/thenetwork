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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:breakdance\ credit\ benefit|breakdance\ credit\ benefit\ program|breakdance\ credit\ provided\ benefit|breakdance\ credit\ allowance\ benefit|breakdance\ credit\ stipend\ benefit|breakdance\ credit\ coverage\ benefit|breakdance\ credit\ perk\ benefit\ program|breakdance\ credit\ access\ benefit\ program|breakdance\ credit\ benefit\ provided|employee\ breakdance\ credit\ benefit|breakdance\ credit\ benefits|breakdance\ credit\ benefit\ included|breakdance\ credit\ benefit\ package|includes\ breakdance\ credit\ benefit|free\ breakdance\ credit\ benefit|breakdance\ credit\ benefit\-program|breakdance\-credit\ benefit\-program|breakdance\ credit\ benefit\ plan|breakdance\ credit\ benefit\ offered|breakdance\ credit\ benefits\ program|breakdance\ credit\-benefit|breakdance\-credit\ benefit|breakdance\-credit\-benefit|breakdance\ credit\-benefit\ program|breakdance\ credit\ benefits\ package|employee\ breakdance\ credit\ benefits|breakdance\ credit\ benefits\ included|breakdance\-credit\ benefits|breakdance\ credit\ benefits\ plan|breakdance\ credit\ benefits\ offered|includes\ breakdance\ credit\ benefits|free\ breakdance\ credit\ benefits|a\ breakdance\ credit\ benefit|the\ breakdance\ credit\ benefit|\(breakdance\ credit\ benefit\)|breakdance\ credit\ benefit\?|breakdance\ credit\ benefit:|breakdance–credit\ benefit|a\ breakdance\ credit\ benefits|the\ breakdance\ credit\ benefits|free\ breakdance\ credit\ benefits\ program|free\ breakdance\ credit\ benefit\ program|breakdance\ credit\ benefit\ available|breakdance\ credit\ benefits\ available|our\ breakdance\ credit\ benefit|with\ breakdance\ credit\ benefit|breakdance\ credit–benefit|breakdance\ credit\ benefit\ for\ employees|breakdance\ credit\ benefits\ for\ employees|breakdance\ credit\ benefit\ for\ staff|breakdance\ credit\ benefits\ for\ staff|breakdance\ credit\ benefit\ for\ all\ staff|breakdance\ credit\ benefits\ for\ all\ staff|breakdance—credit\ benefit|breakdance\ credit—benefit|breakdance—credit\ benefits|breakdance\ credit—benefits|breakdance–credit\ benefits|breakdance\ credit–benefits|breakdance\ credit\-benefits|breakdance\-credit\-benefits|breakdance\ credit\-benefits\ program|breakdance\-credit\ benefits\ program|breakdance\ credit\ benefit\ for\ all\ employees|breakdance\ credit\ benefits\ for\ all\ employees|breakdance\-credit\ benefit\ program|breakdance\-credit\ benefit\ plan|breakdance\-credit\ benefits\ plan|breakdance\ credit\ benefit\ programs|breakdance\ credit\ benefits\ programs|breakdance\ credit\ benefits\-program|breakdance–credit\ benefit\ program|breakdance—credit\ benefit\ program|a\ breakdance\ credit\ benefit\ program|the\ breakdance\ credit\ benefit\ program|a\ breakdance\ credit\ benefits\ program|breakdance–credit–benefit|breakdance–credit–benefits|breakdance—credit—benefit|breakdance\ credit\ benefit\ for\ team|breakdance\ credit\ benefits\ for\ team|breakdance\ credit\ benefit\ for\ the\ team|breakdance\ credit\ benefits\ for\ the\ team|including\ breakdance\ credit\ benefit|including\ breakdance\ credit\ benefits|includes\ a\ breakdance\ credit\ benefit|includes\ the\ breakdance\ credit\ benefit|including\ a\ breakdance\ credit\ benefit|including\ the\ breakdance\ credit\ benefit|your\ breakdance\ credit\ benefit|breakdance\ credit\ benefit\ packages|breakdance\ credit\ benefit\ plans|breakdance\ credit\ benefits\ packages|breakdance\ credit\ benefits\ plans|breakdance\ credit\ benefit\ for\ everyone|breakdance\ credit\ benefits\ for\ everyone|breakdance\ credit\ benefit\ for\ members|breakdance\ credit\ benefit\ for\ workers|breakdance—credit—benefits|breakdance\ credit\ benefit\ for\ colleagues|breakdance\ credit\ benefit\ for\ teammates|breakdance\ credit\ benefits\ for\ teammates|breakdance\ credit\ benefits\ for\ workers|breakdance\ credit\ benefit\ for\ personnel|breakdance\ credit\ benefits\ for\ personnel|breakdance\ credit\ benefit\ program\ for\ employees|breakdance\ credit\ benefits\ program\ for\ employees|breakdance\ credit\ benefit\ plan\ for\ staff|breakdance\ credit\ benefits\ plan\ for\ staff|breakdance\ credit\ benefit\ program\ for\ staff|breakdance\ credit\ benefit\ plan\ for\ employees|breakdance\ credit\ benefits\ program\ for\ staff|breakdance\ credit\ benefits\ plan\ for\ employees|breakdance\ credit\ benefit\ for\ our\ staff|breakdance\ credit\ benefits\ for\ our\ staff|breakdance\ credit\ benefit\ for\ our\ team|breakdance\ credit\ benefits\ for\ our\ team|breakdance\ credit\ benefit\ for\ our\ employees|employee\ breakdance\ credit\ benefit\ program|employee\ breakdance\ credit\ benefits\ program|employee\ breakdance\ credit\ benefit\ plan|employees\ breakdance\ credit\ benefit\ program|staff\ breakdance\ credit\ benefit\ program|monthly\ breakdance\ credit\ benefit|monthly\ breakdance\ credit\ benefits|monthly\ breakdance\ credit\ benefit\ program|monthly\ breakdance\ credit\ benefits\ program|monthly\ breakdance\ credit\ benefit\ plan|monthly\ breakdance\ credit\ benefits\ plan|free\ breakdance\ credit\ benefit\ plan|free\ breakdance\ credit\ benefits\ plan|breakdance\ credit\ benefit\ plan\ provided|breakdance\ credit\ benefits\ plan\ provided|breakdance\ credit\ benefit\ program\ provided|breakdance\ credit\ benefit\ package\ provided|our\ breakdance\ credit\ benefits|breakdance\-credit\ benefit\ for\ staff|breakdance\-credit\ benefits\ for\ staff|breakdance\-credit\ benefit\ for\ employees|breakdance\-credit\ benefit\ for\ team|breakdance\-credit\ benefit\ for\ all\ employees|breakdance\-credit\ benefit\ for\ all\ staff|breakdance\ credit\ benefit\ for\ contractors|breakdance\ credit\ benefits\ for\ contractors|breakdance\ credit\ benefit\ scheme|breakdance\ credit\ benefits\ scheme|a\ breakdance\-credit\-benefit|a\ breakdance\-credit\ benefit|a\ breakdance\ credit\-benefit|the\ breakdance\-credit\-benefit|the\ breakdance\-credit\ benefits|the\ breakdance\ credit\-benefits|the\ breakdance\-credit\-benefits|breakdance\-credit\ benefits\ programs|breakdance\-credit\-benefits\ programs|breakdance\ credit\-benefits\ programs|annual\ breakdance\ credit\ benefit|annual\ breakdance\ credit\ benefits|annual\ breakdance\ credit\ benefit\ program|annual\ breakdance\ credit\ benefit\ plan|breakdance\ credit\ benefit\ for\ interns|breakdance\ credit\ benefits\ for\ interns|breakdance\ credit\ benefit\ program\ for\ interns|generous\ breakdance\ credit\ benefit|generous\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ for\ you|breakdance\ credit\ benefits\ for\ you|with\ a\ breakdance\ credit\ benefit|with\ a\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ program\ for\ team|breakdance\ credit\ benefits\ program\ for\ team|breakdance\ credit\ benefit\ plan\ for\ team|breakdance\ credit\ benefits\ plan\ for\ team|breakdance\ credit\ benefit\ program\ for\ the\ team|breakdance\ credit\ benefit\ plan\ for\ the\ team|breakdance\ credit\ benefit\ program\ for\ our\ team|breakdance\ credit\ benefit\ plan\ for\ our\ team|breakdance\ credit\ benefit\ package\ for\ team|breakdance\ credit\ benefits\ package\ for\ team|breakdance\ credit\ benefit\ programs\ for\ team|breakdance\ credit\ benefit\ plans\ for\ team|breakdance\ credit\ benefit\ for\ new\ hires|breakdance\ credit\ benefits\ for\ new\ hires|breakdance\ credit\ benefit\ program\ for\ new\ hires|quarterly\ breakdance\ credit\ benefit|quarterly\ breakdance\ credit\ benefits|quarterly\ breakdance\ credit\ benefit\ program|quarterly\ breakdance\ credit\ benefit\ plan|breakdance\ credits\ benefit|breakdance\ credits\ benefits|breakdance\ credit\ benefit\ monthly|breakdance\ credit\ benefits\ monthly|wellness\ breakdance\ credit\ benefit|breakdance\ credit\ benefit\.\.\.|breakdance\ credit\ benefit\ program\ for\ all\ employees|breakdance\ credit\ benefit\ plan\ for\ all\ staff|breakdance\ credit\ benefit\ package\ for\ employees|breakdance\ credit\ benefit\ program\ for\ contractors|breakdance\ credit\ benefit\ scheme\ for\ employees|breakdance\ credit\ benefit\ for\ all\ team\ members|breakdance\ credit\ benefit\ available\ for\ employees|breakdance\ credit\ benefit\ included\ for\ staff|breakdance\ credit\ benefit\ stipend|breakdance\ credit\ benefit\ of\ \$100|breakdance\ credit\ benefits\ program\ for\ all\ employees|breakdance\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ breakdance\ credit\ benefit|free\ monthly\ breakdance\ credit\ benefits|monthly\ free\ breakdance\ credit\ benefit|free\ weekly\ breakdance\ credit\ benefit|free\ annual\ breakdance\ credit\ benefit|free\ quarterly\ breakdance\ credit\ benefit|weekly\ breakdance\ credit\ benefit|weekly\ breakdance\ credit\ benefits|daily\ breakdance\ credit\ benefit|daily\ breakdance\ credit\ benefits|generous\ breakdance\ credit\ benefit\ program|generous\ breakdance\ credit\ benefits\ program|generous\ breakdance\ credit\ benefit\ plan|generous\ breakdance\ credit\ benefit\ package|monthly\ breakdance\ credit\ benefit\ package|monthly\ breakdance\ credit\ benefits\ package|annual\ breakdance\ credit\ benefit\ package|quarterly\ breakdance\ credit\ benefit\ package|weekly\ breakdance\ credit\ benefit\ package|monthly\ breakdance\ credit\ stipend\ benefit|breakdance\ credit\ benefit\ entitlement|breakdance\ credit\ benefits\ entitlement|breakdance\ credit\ benefit\ offer|breakdance\ credit\ benefits\ offer|breakdance\ credit\ benefit\ perk|breakdance\ credit\ benefits\ perk|breakdance\ credit\ benefit\ available\ for\ staff|breakdance\ credit\ benefit\ \(included\)|breakdance\ credit\ benefits\ \(included\)|free\ breakdance\ credit\ benefit\ for\ staff|free\ breakdance\ credit\ benefits\ for\ staff|free\ breakdance\ credit\ benefit\ for\ employees|free\ breakdance\ credit\ benefits\ for\ employees|free\ breakdance\ credit\ benefit\ for\ team|free\ breakdance\ credit\ benefit\ for\ all\ staff|free\ breakdance\ credit\ benefit\ for\ our\ staff|free\ breakdance\ credit\ benefit\ for\ our\ team|our\ breakdance\ credit\ benefit\ program|our\ breakdance\ credit\ benefits\ program|our\ breakdance\ credit\ benefit\ plan|our\ breakdance\ credit\ benefits\ plan|our\ breakdance\ credit\ benefit\ package|our\ breakdance\ credit\ benefits\ package|your\ breakdance\ credit\ benefit\ program|your\ breakdance\ credit\ benefit\ plan|breakdance\ credit\ benefit\ for\ remote\ staff|breakdance\ credit\ benefits\ for\ remote\ staff|breakdance\ credit\ benefit\ for\ remote\ employees|breakdance\ credit\ benefits\ for\ remote\ employees|breakdance\ credit\ benefit\ for\ remote\ team|breakdance\ credit\ benefit\ for\ remote\ workers|breakdance\ credit\ benefit\ for\ remote\ team\ members|remote\ breakdance\ credit\ benefit|remote\ breakdance\ credit\ benefits|remote\ breakdance\ credit\ benefit\ program|breakdance\ credit\ benefit\ for\ hybrid\ staff|breakdance\ credit\ benefit\ for\ hybrid\ employees|hybrid\ breakdance\ credit\ benefit|breakdance\ credit\ benefit\ for\ on\-site\ staff|staff\ breakdance\ credit\ benefit|staff\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ schemes|breakdance\ credit\ benefits\ schemes|breakdance\ credit\ benefit\ of\ \$50|breakdance\ credit\ benefits\ of\ \$50|breakdance\ credit\ benefit\ of\ \$25|breakdance\ credit\ benefit\ of\ \$200|monthly\ free\ breakdance\ credit\ benefits|free\ monthly\ breakdance\ credit\ benefit\ program|with\ breakdance\ credit\ benefits|with\ the\ breakdance\ credit\ benefit|with\ the\ breakdance\ credit\ benefits|our\ breakdance\ credit\ benefit\ for\ staff|our\ breakdance\ credit\ benefits\ for\ staff|our\ breakdance\ credit\ benefit\ for\ employees|our\ breakdance\ credit\ benefit\ for\ team|your\ breakdance\ credit\ benefit\ for\ staff|breakdance\ credit\ benefits\ provided|breakdance\ credit\ benefit\ provided\ for\ staff|weekly\ breakdance\ credit\ benefit\ program|weekly\ breakdance\ credit\ benefits\ program|weekly\ breakdance\ credit\ benefit\ plan|daily\ breakdance\ credit\ benefit\ program|breakdance\ credit\ benefit\ for\ part\-timers|breakdance\ credit\ benefits\ for\ part\-timers|breakdance\ credit\ benefit\ for\ part\-time\ staff|breakdance\ credit\ benefit\ for\ full\-time\ staff|complimentary\ breakdance\ credit\ benefit|complimentary\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ for\ vendors|breakdance\ credit\ benefits\ for\ vendors|breakdance\ credit\ benefit\ onsite|breakdance\ credit\ benefits\ onsite|breakdance\ credit\ benefit\ on\-site|breakdance\ credit\ benefit\ for\ seasonal\ staff|breakdance\ credit\ benefits\ for\ seasonal\ staff|breakdance\ credit\ benefit\ for\ temporary\ staff|breakdance\ credit\ benefits\ for\ temporary\ staff|breakdance\ credit\ benefit\ for\ contract\ staff|breakdance\ credit\ benefits\ for\ contract\ staff|breakdance\ credit\ benefits\ for\ on\-site\ staff|breakdance\ credit\ benefits\ for\ on\-site\ employees|breakdance\ credit\ benefits\ for\ hybrid\ staff|breakdance\ credit\ benefits\ for\ hybrid\ employees|breakdance\ credit\ benefit\ for\ hybrid\ team|breakdance\ credit\ benefits\ for\ hybrid\ team|breakdance\ credit\ benefits\ for\ remote\ workers|breakdance\ credit\ benefit\ for\ on\-site\ team|breakdance\ credit\ benefits\ for\ on\-site\ team|breakdance\ credit\ benefit\ for\ on\-site\ workers|breakdance\ credit\ benefits\ for\ on\-site\ workers|breakdance\ credit\ benefit\ included\ for\ everyone|breakdance\ credit\ benefits\ included\ for\ everyone|breakdance\ credit\ benefit\ \(free\)|breakdance\ credit\ benefits\ \(free\)|breakdance\ credit\ benefit\ for\ seasonal\ employees|breakdance\ credit\ benefit\ for\ temporary\ employees|seasonal\ breakdance\ credit\ benefit|temporary\ breakdance\ credit\ benefit|breakdance\ credit\ benefit\ for\ seasonal\ workers|breakdance\ credit\ benefits\ for\ seasonal\ workers|breakdance\ credit\ benefit\ for\ contract\ workers|breakdance\ credit\ benefits\ for\ contract\ workers|breakdance\ credit\ benefit\ for\ hybrid\ workers|breakdance\ credit\ benefits\ for\ hybrid\ workers|breakdance\ credit\ benefit\ for\ all\ workers|breakdance\ credit\ benefits\ for\ all\ workers|breakdance\ credit\ benefit\ options|breakdance\ credit\ benefits\ options|breakdance\ credit\ benefit\ option|breakdance\ credit\ benefit\ for\ volunteers|breakdance\ credit\ benefits\ for\ volunteers|breakdance\ credit\ benefits\?|breakdance\ credit\ benefits:|breakdance\ credit\ benefits\.|breakdance\ credit\ benefits!|breakdance\ credit\ benefits\)|breakdance\ credit\ benefit\ included\ for\ all|employees\ breakdance\ credit\ benefit|employees\ breakdance\ credit\ benefits|a\ breakdance\ credit\ benefit\ for\ employees|a\ breakdance\ credit\ benefit\ for\ staff|the\ breakdance\ credit\ benefit\ for\ employees|the\ breakdance\ credit\ benefit\ for\ staff|breakdance\ credit\ benefit\ for\ the\ whole\ team|breakdance\ credit\ benefits\ for\ the\ whole\ team|breakdance\ credit\ benefit\ for\ everybody|breakdance\ credit\ benefits\ for\ everybody|paid\ breakdance\ credit\ benefit|paid\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ reimbursement|breakdance\ credit\ benefits\ reimbursement|breakdance\ credit\ benefit\ for\ new\ staff|breakdance\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ breakdance\ credit\ benefit|includes\ generous\ breakdance\ credit\ benefit|breakdance\ credit\ benefit\ for\ new\ employees|breakdance\ credit\ benefits\ for\ new\ employees|breakdance\ credit\ benefit\ for\ all|breakdance\ credit\ benefits\ for\ all|breakdance\ credit\ benefit\ for\ the\ staff|breakdance\ credit\ benefits\ for\ the\ staff|breakdance\ credit\ benefit\ for\ the\ employees|breakdance\ credit\ benefits\ for\ the\ employees|breakdance\ credit\ benefit\ for\ people|breakdance\ credit\ benefits\ for\ people|breakdance\ credit\ benefit\ for\ the\ office|breakdance\ credit\ benefits\ for\ the\ office|offers\ breakdance\ credit\ benefit|offers\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ at\ no\ cost|breakdance\ credit\ benefits\ at\ no\ cost|breakdance\ credit\ benefit\ annually|breakdance\ credit\ benefits\ annually|breakdance\ credit\ benefit\ yearly|breakdance\ credit\ benefits\ yearly|breakdance\ credit\ benefit\ for\ staff\ members|breakdance\ credit\ benefits\ for\ staff\ members|breakdance\ credit\ benefit\ of\ \$75|breakdance\ credit\ benefit\ of\ \$150|breakdance\ credit\ benefit\ of\ \$1000|yearly\ breakdance\ credit\ benefit|yearly\ breakdance\ credit\ benefits|we\ offer\ a\ breakdance\ credit\ benefit|we\ offer\ breakdance\ credit\ benefit|breakdance\ credit\ benefit\ applies|breakdance\ credit\ benefits\ apply|breakdance\ credit\ benefit\ eligibility|breakdance\ credit\ benefits\ eligibility|breakdance\ credit\ benefit\ for\ freelancers|breakdance\ credit\ benefits\ for\ freelancers|breakdance\ credit\ benefit\ for\ gig\ workers|breakdance\ credit\ benefit\ for\ shift\ workers|breakdance\ credit\ benefit\ for\ night\ staff|breakdance\ credit\ benefit\ for\ weekend\ staff|breakdance\ credit\ benefit\ for\ hourly\ staff|breakdance\ credit\ benefit\ for\ managers|breakdance\ credit\ benefit\ for\ directors|breakdance\ credit\ benefit\ for\ drivers|breakdance\ credit\ benefit\ for\ nurses|breakdance\ credit\ benefit\ for\ trainees|breakdance\ credit\ benefit\ for\ part\-time\ workers|breakdance\ credit\ benefits\ for\ part\-time\ workers|breakdance\ credit\ benefit\ for\ full\-time\ workers|breakdance\ credit\ benefits\ for\ full\-time\ workers|breakdance\ credit\ benefit\ for\ our\ contractors|breakdance\ credit\ benefits\ for\ our\ contractors|breakdance\ credit\ benefit\ of\ \$250|breakdance\ credit\ benefit\ of\ \$300|breakdance\ credit\ benefit\ worth\ \$100|breakdance\ credit\ benefit\ worth\ \$500|breakdance\ credit\ benefit\ up\ to\ \$100|breakdance\ credit\ benefits\ up\ to\ \$100|breakdance\ credit\ benefit\ \(monthly\)|breakdance\ credit\ benefits\ \(monthly\)|breakdance\ credit\ benefit\ \(remote\)|breakdance\ credit\ benefit\ \(for\ employees\)|breakdance\ credit\ benefit\ subsidy|breakdance\ credit\ benefit\ discount|breakdance\ credit\ benefit\ voucher|subsidized\ breakdance\ credit\ benefit|subsidized\ breakdance\ credit\ benefits|company\ breakdance\ credit\ benefit|company\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ –\ program|breakdance\ credit\ benefit\ –\ included|breakdance\ credit\ benefit!!|breakdance\ credit\ benefits!!|breakdance\ credit\ benefit!\?|breakdance\ credit\ benefit\ for\ students|breakdance\ credit\ benefits\ for\ students|breakdance\ credit\ benefit\ for\ learners|breakdance\ credit\ benefits\ for\ learners|breakdance\ credit\ benefit\ for\ pupils|breakdance\ credit\ benefit\ for\ teachers|breakdance\ credit\ benefit\ for\ parents|breakdance\ credit\ benefit\ for\ graduates|breakdance\ credit\ benefit\ for\ alumni|breakdance\ credit\ benefit\ for\ a\ student|student\ breakdance\ credit\ benefit|student\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ credit|breakdance\ credit\ benefits\ credit|breakdance\ credit\ benefit\ credits|breakdance\ credit\ benefit\ worth\ \$250|breakdance\ credit\ benefits\ worth\ \$250|breakdance\ credit\ benefit\ worth\ \$50|breakdance\ credit\ benefit\ worth\ \$200|breakdance\ credit\ benefit\ worth\ \$75|breakdance\ credit\ benefit\ worth\ \$150|breakdance\ credit\ benefit\ of\ \$500|breakdance\ credit\ benefits\ of\ \$500|breakdance\ credit\ benefit\ up\ to\ \$250|breakdance\ credit\ benefits\ up\ to\ \$250|breakdance\ credit\ benefit\ allowance|breakdance\ credit\ benefits\ allowance|breakdance\ credit\ benefit\ cashback|breakdance\ credit\ benefit\ rebate|breakdance\ credit\ benefit\ refund|breakdance\ credit\ benefit\-programs|breakdance\ credit\ benefits\-programs|breakdance\ credit\ benefit\-plans|breakdance\ credit\ benefit\-packages|breakdance\ credit\ benefit–program|breakdance\ credit\ benefit–programs|breakdance\ credit\ benefit–plan|breakdance\ credit\ benefit–plans|breakdance\ credit\ benefit–package|breakdance\ credit\ benefit–packages|breakdance\ credit\ benefits–program|breakdance\ credit\ benefits–programs|breakdance\ credit\ benefit—program|breakdance\ credit\ benefit—programs|breakdance\ credit\ benefit—plan|breakdance\ credit\ benefit—package|breakdance\ credit\ benefit\ \(staff\)|breakdance\ credit\ benefits\ \(staff\)|breakdance\ credit\ benefit\ \(employees\)|breakdance\ credit\ benefit\ \(team\)|breakdance\ credit\ benefit\ \(all\ staff\)|breakdance\ credit\ benefit\ \(everyone\)|breakdance\ credit\ benefit\ \(for\ staff\)|no\ breakdance\ credit\ benefit|no\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ policy|breakdance\ credit\ benefits\ policy|breakdance\ credit\ benefit\ policies|breakdance\ credit\ benefits\ for\ colleagues|breakdance\ credit\ benefits–plan|breakdance\ credit\ benefits–plans|breakdance\ credit\ benefits–package|breakdance\ credit\ benefits–packages|breakdance\ credit\ benefits—program|breakdance\ credit\ benefits—programs|breakdance\ credit\ benefits—plan|breakdance\ credit\ benefits—plans|breakdance\ credit\ benefits—package|breakdance\ credit\ benefits—packages|breakdance\ credit\ benefit—plans|breakdance\ credit\ benefit—packages|breakdance\ credit\ benefit\-perk|breakdance\ credit\ benefit\-perks|breakdance\ credit\ benefits\-perk|breakdance\ credit\ benefit\-scheme|breakdance\ credit\ benefit\-schemes|breakdance\ credit\ benefit\-option|breakdance\ credit\ benefit\-options|breakdance\ credit\ benefit\-policy|breakdance\ credit\ benefit\-policies|breakdance\ credit\ benefit\-entitlement|breakdance\ credit\ benefit\-reimbursement|breakdance\ credit\ benefit\-stipend|breakdance\ credit\ benefit\-allowance|a\ breakdance\ credit\ benefit\ plan|a\ breakdance\ credit\ benefit\ plans|a\ breakdance\ credit\ benefit\ package|a\ breakdance\ credit\ benefit\ packages|a\ breakdance\ credit\ benefits\ plan|a\ breakdance\ credit\ benefits\ package|a\ breakdance\ credit\ benefit\ perk|a\ breakdance\ credit\ benefit\ scheme|a\ breakdance\ credit\ benefit\ policy|the\ breakdance\ credit\ benefit\ plan|the\ breakdance\ credit\ benefit\ package|the\ breakdance\ credit\ benefits\ plan|the\ breakdance\ credit\ benefits\ package|the\ breakdance\ credit\ benefit\ perk|the\ breakdance\ credit\ benefit\ scheme|breakdance\ credit\ benefit\ today|breakdance\ credit\ benefits\ today|breakdance\ credit\ benefit\ now|breakdance\ credit\ benefits\ now|breakdance\ credit\ benefit\ plan\ today|breakdance\ credit\ benefit\ program\ today|breakdance\ credit\ benefit\ of\ \$400|breakdance\ credit\ benefits\ of\ \$400|breakdance\ credit\ benefit\ worth\ \$400|breakdance\ credit\ benefits\ worth\ \$400|breakdance\ credit\ benefit\ up\ to\ \$400|breakdance\ credit\ benefits\ up\ to\ \$400|breakdance\ credit\ benefit\ of\ \$600|breakdance\ credit\ benefits\ of\ \$600|breakdance\ credit\ benefit\ worth\ \$600|breakdance\ credit\ benefits\ worth\ \$600|breakdance\ credit\ benefit\ up\ to\ \$600|breakdance\ credit\ benefits\ up\ to\ \$600|breakdance\ credit\ benefit\ of\ \$800|breakdance\ credit\ benefits\ of\ \$800|breakdance\ credit\ benefit\ worth\ \$800|breakdance\ credit\ benefits\ worth\ \$800|breakdance\ credit\ benefit\ up\ to\ \$800|breakdance\ credit\ benefits\ up\ to\ \$800|breakdance\ credit\ benefit\ for\ dads|breakdance\ credit\ benefits\ for\ dads|breakdance\ credit\ benefit\ for\ fathers|breakdance\ credit\ benefits\ for\ fathers|breakdance\ credit\ benefits\ for\ parents|breakdance\ credit\ benefit\ for\ crew|breakdance\ credit\ benefits\ for\ crew|breakdance\ credit\ benefit\ for\ aides|breakdance\ credit\ benefits\ for\ aides|breakdance\ credit\ benefit\ for\ temps|breakdance\ credit\ benefits\ for\ temps|breakdance\ credit\ benefit\ for\ helpers|breakdance\ credit\ benefits\ for\ helpers|breakdance\ credit\ benefit\ for\ apprentices|breakdance\ credit\ benefits\ for\ apprentices|breakdance\ credit\ benefit\ for\ applicants|breakdance\ credit\ benefits\ for\ applicants|breakdance\ credit\ benefit\ for\ candidates|breakdance\ credit\ benefits\ for\ candidates|breakdance\ credit\ benefit\ for\ executives|breakdance\ credit\ benefits\ for\ executives|breakdance\ credit\ benefit\ bonus|breakdance\ credit\ benefits\ bonus|breakdance\ credit\ benefit\ grant|breakdance\ credit\ benefits\ grant|breakdance\ credit\ benefit\ points|breakdance\ credit\ benefits\ points|breakdance\ credit\ benefit\ reward|breakdance\ credit\ benefits\ reward|breakdance\ credit\ benefit\ coverage|breakdance\ credit\ benefits\ coverage|breakdance\ credit\ benefit\ fund|breakdance\ credit\ benefits\ fund|breakdance\ credit\ benefit\ support|breakdance\ credit\ benefits\ support|additional\ breakdance\ credit\ benefit|additional\ breakdance\ credit\ benefits|extra\ breakdance\ credit\ benefit|extra\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ \$400|breakdance\ credit\ benefits\ \$400|breakdance\ credit\ benefit\ \$600|breakdance\ credit\ benefits\ \$600|breakdance\ credit\ benefit\ \$800|breakdance\ credit\ benefits\ \$800|breakdance\ credit\ benefit\ \$900|breakdance\ credit\ benefits\ \$900|breakdance\ credit\ benefit\ of\ \$900|breakdance\ credit\ benefits\ of\ \$900|breakdance\ credit\ benefit\ worth\ \$900|breakdance\ credit\ benefits\ worth\ \$900|breakdance\ credit\ benefit\ up\ to\ \$900|breakdance\ credit\ benefits\ up\ to\ \$900|breakdance\ credit\ benefit\ for\ moms|breakdance\ credit\ benefits\ for\ moms|breakdance\ credit\ benefit\ for\ mothers|breakdance\ credit\ benefits\ for\ mothers|breakdance\ credit\ benefit\ for\ kids|breakdance\ credit\ benefits\ for\ kids|breakdance\ credit\ benefit\ for\ children|breakdance\ credit\ benefits\ for\ children|breakdance\ credit\ benefit\ for\ seniors|breakdance\ credit\ benefits\ for\ seniors|breakdance\ credit\ benefit\ for\ retirees|breakdance\ credit\ benefits\ for\ retirees|breakdance\ credit\ benefit\ for\ veterans|breakdance\ credit\ benefits\ for\ veterans|breakdance\ credit\ benefit\ for\ spouses|breakdance\ credit\ benefits\ for\ spouses|breakdance\ credit\ benefit\ for\ partners|breakdance\ credit\ benefits\ for\ partners|breakdance\ credit\ benefit\ for\ families|breakdance\ credit\ benefits\ for\ families|breakdance\ credit\ benefit\ for\ dependents|breakdance\ credit\ benefits\ for\ dependents|breakdance\ credit\ benefit\ card|breakdance\ credit\ benefits\ card|breakdance\ credit\ benefit\ pass|breakdance\ credit\ benefits\ pass|breakdance\ credit\ benefit\ access|breakdance\ credit\ benefits\ access|breakdance\ credit\ benefit\ entry|breakdance\ credit\ benefits\ entry|breakdance\ credit\ benefit\ \$1000|breakdance\ credit\ benefits\ \$1000|breakdance\ credit\ benefit\ worth\ \$1000|breakdance\ credit\ benefits\ worth\ \$1000|breakdance\ credit\ benefit\ up\ to\ \$1000|breakdance\ credit\ benefits\ up\ to\ \$1000|breakdance\ credit\ benefit\ \$125|breakdance\ credit\ benefits\ \$125|breakdance\ credit\ benefit\ \$175|breakdance\ credit\ benefits\ \$175|breakdance\ credit\ benefit\ for\ grandparents|breakdance\ credit\ benefits\ for\ grandparents|breakdance\ credit\ benefit\ for\ toddlers|breakdance\ credit\ benefits\ for\ toddlers|breakdance\ credit\ benefit\ for\ infants|breakdance\ credit\ benefits\ for\ infants|breakdance\ credit\ benefit\ for\ babies|breakdance\ credit\ benefits\ for\ babies|breakdance\ credit\ benefit\ for\ teens|breakdance\ credit\ benefits\ for\ teens|breakdance\ credit\ benefit\ for\ teenagers|breakdance\ credit\ benefits\ for\ teenagers|breakdance\ credit\ benefit\ for\ adults|breakdance\ credit\ benefits\ for\ adults|breakdance\ credit\ benefit\ for\ women|breakdance\ credit\ benefits\ for\ women|breakdance\ credit\ benefit\ for\ men|breakdance\ credit\ benefits\ for\ men|breakdance\ credit\ benefit\ for\ girls|breakdance\ credit\ benefits\ for\ girls|breakdance\ credit\ benefit\ for\ boys|breakdance\ credit\ benefits\ for\ boys|breakdance\ credit\ benefit\ ticket|breakdance\ credit\ benefits\ ticket|breakdance\ credit\ benefits\ voucher|breakdance\ credit\ benefit\ membership|breakdance\ credit\ benefits\ membership|breakdance\ credit\ benefit\ subscription|breakdance\ credit\ benefits\ subscription|breakdance\ credit\ benefit\ \$1500|breakdance\ credit\ benefits\ \$1500|breakdance\ credit\ benefit\ worth\ \$1500|breakdance\ credit\ benefits\ worth\ \$1500|breakdance\ credit\ benefit\ up\ to\ \$1500|breakdance\ credit\ benefits\ up\ to\ \$1500|breakdance\ credit\ benefit\ \$225|breakdance\ credit\ benefits\ \$225|breakdance\ credit\ benefit\ \$275|breakdance\ credit\ benefits\ \$275|breakdance\ credit\ benefit\ is\ included|breakdance\ credit\ benefits\ are\ included|breakdance\ credit\ benefit\ is\ provided|breakdance\ credit\ benefits\ are\ provided|breakdance\ credit\ benefit\ \-\ included|breakdance\ credit\ benefits\ \-\ included|breakdance\ credit\ benefit\ \-\ provided|breakdance\ credit\ benefits\ \-\ provided|a\ monthly\ breakdance\ credit\ benefit|a\ monthly\ breakdance\ credit\ benefits|the\ monthly\ breakdance\ credit\ benefit|breakdance\ credit\ benefit\ per\ month|breakdance\ credit\ benefits\ per\ month|breakdance\ credit\ benefit\ per\ year|breakdance\ credit\ benefits\ per\ year|breakdance\ credit\ benefit\ \(worth\ \$100\)|breakdance\ credit\ benefits\ \(worth\ \$100\)|breakdance\ credit\ benefit\ \&\ more|breakdance\ credit\ benefits\ \&\ more|breakdance\ credit\ benefit\ from\ day\ one|breakdance\ credit\ benefits\ from\ day\ one|breakdance\ credit\ benefit\ for\ every\ employee|breakdance\ credit\ benefits\ for\ every\ employee|breakdance\ credit\ benefit\ for\ each\ employee|breakdance\ credit\ benefits\ for\ each\ employee|breakdance\ credit\ benefit\ for\ every\ worker|breakdance\ credit\ benefits\ for\ every\ worker|breakdance\ credit\ benefit\ for\ each\ worker|breakdance\ credit\ benefits\ for\ each\ worker|breakdance\ credit\ benefit\ for\ employee|breakdance\ credit\ benefits\ for\ employee|breakdance\ credit\ benefit\ for\ worker|breakdance\ credit\ benefits\ for\ worker|breakdance\ credit\ benefit\ for\ all\ the\ staff|breakdance\ credit\ benefits\ for\ all\ the\ staff|breakdance\ credit\ benefit\ for\ all\ the\ employees|breakdance\ credit\ benefits\ for\ all\ the\ employees|breakdance\ credit\ benefit\ perks|breakdance\ credit\ benefits\ perks|breakdance\ credit\ benefit\ weekly|breakdance\ credit\ benefits\ weekly|breakdance\ credit\ benefit\ \$700|breakdance\ credit\ benefits\ \$700|breakdance\ credit\ benefit\ \$500|breakdance\ credit\ benefits\ \$500|breakdance\ credit\ benefit\ worth\ \$950|breakdance\ credit\ benefits\ worth\ \$950|breakdance\ credit\ benefit\ worth\ \$700|breakdance\ credit\ benefits\ worth\ \$700|breakdance\ credit\ benefit\ up\ to\ \$700|breakdance\ credit\ benefits\ up\ to\ \$700|breakdance\ credit\ benefit\ for\ sons|breakdance\ credit\ benefits\ for\ sons|breakdance\ credit\ benefit\ for\ daughters|breakdance\ credit\ benefits\ for\ daughters|breakdance\ credit\ benefit\ for\ siblings|breakdance\ credit\ benefits\ for\ siblings|breakdance\ credit\ benefit\ for\ brothers|breakdance\ credit\ benefits\ for\ brothers|breakdance\ credit\ benefit\ for\ sisters|breakdance\ credit\ benefits\ for\ sisters|breakdance\ credit\ benefit\ for\ husbands|breakdance\ credit\ benefits\ for\ husbands|breakdance\ credit\ benefit\ for\ wives|breakdance\ credit\ benefits\ for\ wives|breakdance\ credit\ benefit\ for\ grandchildren|breakdance\ credit\ benefits\ for\ grandchildren|breakdance\ credit\ benefit\ for\ nieces|breakdance\ credit\ benefits\ for\ nieces|breakdance\ credit\ benefit\ for\ nephews|breakdance\ credit\ benefits\ for\ nephews|breakdance\ credit\ benefit\ for\ uncles|breakdance\ credit\ benefits\ for\ uncles|breakdance\ credit\ benefit\ for\ aunts|breakdance\ credit\ benefits\ for\ aunts|breakdance\ credit\ benefit\ for\ cousins|breakdance\ credit\ benefits\ for\ cousins|breakdance\ credit\ benefit\ wallet|breakdance\ credit\ benefits\ wallet|breakdance\ credit\ benefit\ gift|breakdance\ credit\ benefits\ gift|breakdance\ credit\ benefit\ coupon|breakdance\ credit\ benefits\ coupon|breakdance\ credit\ benefit\ deal|breakdance\ credit\ benefits\ deal|breakdance\ credit\ benefit\ credit\ card|breakdance\ credit\ benefits\ credit\ card|breakdance\ credit\ benefit\ gift\ card|breakdance\ credit\ benefits\ gift\ card|breakdance\ credit\ benefit\ \$2000|breakdance\ credit\ benefits\ \$2000|breakdance\ credit\ benefit\ worth\ \$2000|breakdance\ credit\ benefits\ worth\ \$2000|breakdance\ credit\ benefit\ up\ to\ \$2000|breakdance\ credit\ benefits\ up\ to\ \$2000|breakdance\ credit\ benefit\ \$325|breakdance\ credit\ benefits\ \$325|breakdance\ credit\ benefit\ \$375|breakdance\ credit\ benefits\ \$375|breakdance\ credit\ benefit…|breakdance\ credit\ benefits…|breakdance\ credit\ benefit\ …|breakdance\ credit\ benefits\ …|breakdance\ credit\ benefit\-|breakdance\ credit\ benefits\-|breakdance\ credit\ benefit\ \-|breakdance\ credit\ benefits\ \-|breakdance\ credit\ benefit–|breakdance\ credit\ benefits–|breakdance\ credit\ benefit—|breakdance\ credit\ benefits—|breakdance\ credit\ benefit\ wallet\ for\ employees|breakdance\ credit\ benefits\ wallet\ for\ employees|breakdance\ credit\ benefit\ wallet\ for\ staff|breakdance\ credit\ benefits\ wallet\ for\ staff|breakdance\ credit\ benefit\ for\ in\-laws|breakdance\ credit\ benefits\ for\ in\-laws|breakdance\ credit\ benefit\ for\ stepchildren|breakdance\ credit\ benefits\ for\ stepchildren|breakdance\ credit\ benefit\ for\ stepkids|breakdance\ credit\ benefits\ for\ stepkids|breakdance\ credit\ benefit\ for\ foster\ children|breakdance\ credit\ benefits\ for\ foster\ children|breakdance\ credit\ benefit\ for\ adopted\ children|breakdance\ credit\ benefits\ for\ adopted\ children|breakdance\ credit\ benefit\ for\ godchildren|breakdance\ credit\ benefits\ for\ godchildren|breakdance\ credit\ benefit\ for\ grandsons|breakdance\ credit\ benefits\ for\ grandsons|breakdance\ credit\ benefit\ for\ granddaughters|breakdance\ credit\ benefits\ for\ granddaughters|breakdance\ credit\ benefit\ for\ great\-grandchildren|breakdance\ credit\ benefits\ for\ great\-grandchildren|breakdance\ credit\ benefit\ for\ parents\-in\-law|breakdance\ credit\ benefits\ for\ parents\-in\-law|breakdance\ credit\ benefit\ for\ mothers\-in\-law|breakdance\ credit\ benefits\ for\ mothers\-in\-law|breakdance\ credit\ benefit\ for\ fathers\-in\-law|breakdance\ credit\ benefits\ for\ fathers\-in\-law|breakdance\ credit\ benefit\ for\ sisters\-in\-law|breakdance\ credit\ benefits\ for\ sisters\-in\-law|breakdance\ credit\ benefit\ for\ brothers\-in\-law|breakdance\ credit\ benefits\ for\ brothers\-in\-law|breakdance\ credit\ benefit\ check|breakdance\ credit\ benefits\ check|breakdance\ credit\ benefit\ payout|breakdance\ credit\ benefits\ payout|breakdance\ credit\ benefit\ app|breakdance\ credit\ benefits\ app|breakdance\ credit\ benefit\ portal|breakdance\ credit\ benefits\ portal|breakdance\ credit\ benefit\ account|breakdance\ credit\ benefits\ account|breakdance\ credit\ benefit\ balance|breakdance\ credit\ benefits\ balance|breakdance\ credit\ benefit\ \$2500|breakdance\ credit\ benefits\ \$2500|breakdance\ credit\ benefit\ worth\ \$2500|breakdance\ credit\ benefits\ worth\ \$2500|breakdance\ credit\ benefit\ up\ to\ \$2500|breakdance\ credit\ benefits\ up\ to\ \$2500|breakdance\ credit\ benefit\ \$100|breakdance\ credit\ benefits\ \$100|breakdance\ credit\ benefit\ \$425|breakdance\ credit\ benefits\ \$425|breakdance\ credit\ benefit\ \$475|breakdance\ credit\ benefits\ \$475|breakdance\ credit\ benefit\ each\ month|breakdance\ credit\ benefits\ each\ month|breakdance\ credit\ benefit\ every\ month|breakdance\ credit\ benefits\ every\ month|breakdance\ credit\ benefit\ each\ year|breakdance\ credit\ benefits\ each\ year|breakdance\ credit\ benefit\ every\ year|breakdance\ credit\ benefits\ every\ year|breakdance\ credit\ benefit\ each\ week|breakdance\ credit\ benefits\ each\ week|breakdance\ credit\ benefit\ every\ week|breakdance\ credit\ benefits\ every\ week|breakdance\ credit\ benefit\ each\ day|breakdance\ credit\ benefits\ each\ day|breakdance\ credit\ benefit\ every\ day|breakdance\ credit\ benefits\ every\ day|breakdance\ credit\ benefit\ per\ week|breakdance\ credit\ benefits\ per\ week|breakdance\ credit\ benefit\ per\ day|breakdance\ credit\ benefits\ per\ day|breakdance\ credit\ benefit;|breakdance\ credit\ benefits;|breakdance\ credit\ benefit,|breakdance\ credit\ benefits,|breakdance\ credit\ benefit\ check\ for\ employees|breakdance\ credit\ benefits\ check\ for\ employees|breakdance\ credit\ benefit\ account\ for\ staff|breakdance\ credit\ benefits\ account\ for\ staff|free\ breakdance\ credit\ benefits\ for\ all\ staff|free\ breakdance\ credit\ benefit\ for\ all\ employees|free\ breakdance\ credit\ benefits\ for\ all\ employees|free\ breakdance\ credit\ benefits\ for\ team|free\ breakdance\ credit\ benefit\ for\ volunteers|free\ breakdance\ credit\ benefits\ for\ volunteers|free\ breakdance\ credit\ benefit\ for\ workers|free\ breakdance\ credit\ benefits\ for\ workers|free\ breakdance\ credit\ benefit\ for\ everyone|free\ breakdance\ credit\ benefits\ for\ everyone|free\ breakdance\ credit\ benefit\ for\ team\ members|free\ breakdance\ credit\ benefits\ for\ team\ members|free\ breakdance\ credit\ benefit\ for\ colleagues|free\ breakdance\ credit\ benefits\ for\ colleagues|includes\ breakdance\ credit\ benefit\ for\ staff|includes\ breakdance\ credit\ benefits\ for\ staff|includes\ breakdance\ credit\ benefit\ for\ employees|includes\ breakdance\ credit\ benefits\ for\ employees|includes\ breakdance\ credit\ benefit\ for\ all\ staff|includes\ breakdance\ credit\ benefits\ for\ all\ staff|includes\ breakdance\ credit\ benefit\ for\ all\ employees|includes\ breakdance\ credit\ benefits\ for\ all\ employees|includes\ breakdance\ credit\ benefit\ for\ team|includes\ breakdance\ credit\ benefits\ for\ team|includes\ breakdance\ credit\ benefit\ for\ volunteers|includes\ breakdance\ credit\ benefits\ for\ volunteers|includes\ breakdance\ credit\ benefit\ for\ workers|includes\ breakdance\ credit\ benefits\ for\ workers|includes\ breakdance\ credit\ benefit\ for\ everyone|includes\ breakdance\ credit\ benefits\ for\ everyone|includes\ breakdance\ credit\ benefit\ for\ team\ members|includes\ breakdance\ credit\ benefits\ for\ team\ members|includes\ breakdance\ credit\ benefit\ for\ colleagues|includes\ breakdance\ credit\ benefits\ for\ colleagues|with\ breakdance\ credit\ benefit\ for\ staff|with\ breakdance\ credit\ benefits\ for\ staff|with\ breakdance\ credit\ benefit\ for\ employees|with\ breakdance\ credit\ benefits\ for\ employees|with\ breakdance\ credit\ benefit\ for\ all\ staff|with\ breakdance\ credit\ benefits\ for\ all\ staff|with\ breakdance\ credit\ benefit\ for\ all\ employees|with\ breakdance\ credit\ benefits\ for\ all\ employees|with\ breakdance\ credit\ benefit\ for\ team|with\ breakdance\ credit\ benefits\ for\ team|with\ breakdance\ credit\ benefit\ for\ volunteers|with\ breakdance\ credit\ benefits\ for\ volunteers|with\ breakdance\ credit\ benefit\ for\ workers|with\ breakdance\ credit\ benefits\ for\ workers|with\ breakdance\ credit\ benefit\ for\ everyone|with\ breakdance\ credit\ benefits\ for\ everyone|with\ breakdance\ credit\ benefit\ for\ team\ members|with\ breakdance\ credit\ benefits\ for\ team\ members|with\ breakdance\ credit\ benefit\ for\ colleagues|with\ breakdance\ credit\ benefits\ for\ colleagues|our\ breakdance\ credit\ benefits\ for\ employees|our\ breakdance\ credit\ benefit\ for\ all\ staff|our\ breakdance\ credit\ benefits\ for\ all\ staff|our\ breakdance\ credit\ benefit\ for\ all\ employees|our\ breakdance\ credit\ benefits\ for\ all\ employees|our\ breakdance\ credit\ benefits\ for\ team|our\ breakdance\ credit\ benefit\ for\ volunteers|our\ breakdance\ credit\ benefits\ for\ volunteers|our\ breakdance\ credit\ benefit\ for\ workers|our\ breakdance\ credit\ benefits\ for\ workers|our\ breakdance\ credit\ benefit\ for\ everyone|our\ breakdance\ credit\ benefits\ for\ everyone|our\ breakdance\ credit\ benefit\ for\ team\ members|our\ breakdance\ credit\ benefits\ for\ team\ members|our\ breakdance\ credit\ benefit\ for\ colleagues|our\ breakdance\ credit\ benefits\ for\ colleagues|your\ breakdance\ credit\ benefits\ for\ staff|your\ breakdance\ credit\ benefit\ for\ employees|your\ breakdance\ credit\ benefits\ for\ employees|your\ breakdance\ credit\ benefit\ for\ all\ staff|your\ breakdance\ credit\ benefits\ for\ all\ staff|your\ breakdance\ credit\ benefit\ for\ all\ employees|your\ breakdance\ credit\ benefits\ for\ all\ employees|your\ breakdance\ credit\ benefit\ for\ team|your\ breakdance\ credit\ benefits\ for\ team|your\ breakdance\ credit\ benefit\ for\ volunteers|your\ breakdance\ credit\ benefits\ for\ volunteers|your\ breakdance\ credit\ benefit\ for\ workers|your\ breakdance\ credit\ benefits\ for\ workers|your\ breakdance\ credit\ benefit\ for\ everyone|your\ breakdance\ credit\ benefits\ for\ everyone|your\ breakdance\ credit\ benefit\ for\ team\ members|your\ breakdance\ credit\ benefits\ for\ team\ members|your\ breakdance\ credit\ benefit\ for\ colleagues|your\ breakdance\ credit\ benefits\ for\ colleagues|breakdance\ credit\ benefit\ for\ widows|breakdance\ credit\ benefits\ for\ widows|breakdance\ credit\ benefit\ for\ widowers|breakdance\ credit\ benefits\ for\ widowers|breakdance\ credit\ benefit\ for\ orphans|breakdance\ credit\ benefits\ for\ orphans|breakdance\ credit\ benefit\ for\ foster\ parents|breakdance\ credit\ benefits\ for\ foster\ parents|breakdance\ credit\ benefit\ for\ single\ parents|breakdance\ credit\ benefits\ for\ single\ parents|breakdance\ credit\ benefit\ for\ new\ parents|breakdance\ credit\ benefits\ for\ new\ parents|breakdance\ credit\ benefit\ for\ expecting\ mothers|breakdance\ credit\ benefits\ for\ expecting\ mothers|breakdance\ credit\ benefit\ for\ pregnant\ women|breakdance\ credit\ benefits\ for\ pregnant\ women|breakdance\ credit\ benefit\ helpline|breakdance\ credit\ benefits\ helpline|breakdance\ credit\ benefit\ hotline|breakdance\ credit\ benefits\ hotline|breakdance\ credit\ benefit\ center|breakdance\ credit\ benefits\ center|breakdance\ credit\ benefit\ centre|breakdance\ credit\ benefits\ centre|breakdance\ credit\ benefit\ office|breakdance\ credit\ benefits\ office|breakdance\ credit\ benefit\ desk|breakdance\ credit\ benefits\ desk|breakdance\ credit\ benefit\ line|breakdance\ credit\ benefits\ line|breakdance\ credit\ benefit\ \$3000|breakdance\ credit\ benefits\ \$3000|breakdance\ credit\ benefit\ worth\ \$3000|breakdance\ credit\ benefits\ worth\ \$3000|breakdance\ credit\ benefit\ up\ to\ \$3000|breakdance\ credit\ benefits\ up\ to\ \$3000|breakdance\ credit\ benefit\ \$525|breakdance\ credit\ benefits\ \$525|breakdance\ credit\ benefit\ \$575|breakdance\ credit\ benefits\ \$575|breakdance\ credit\ benefit\ twice\ a\ month|breakdance\ credit\ benefits\ twice\ a\ month|breakdance\ credit\ benefit\ twice\ a\ year|breakdance\ credit\ benefits\ twice\ a\ year|breakdance\ credit\ benefit\ once\ a\ month|breakdance\ credit\ benefits\ once\ a\ month|breakdance\ credit\ benefit\ once\ a\ year|breakdance\ credit\ benefits\ once\ a\ year|breakdance\ credit\ benefit\.\.|breakdance\ credit\ benefits\.\.|free\ breakdance\-credit\ benefit|free\ breakdance\-credit\ benefits|includes\ breakdance\-credit\ benefit|includes\ breakdance\-credit\ benefits|with\ breakdance\-credit\ benefit|with\ breakdance\-credit\ benefits|our\ breakdance\-credit\ benefit|our\ breakdance\-credit\ benefits|your\ breakdance\-credit\ benefit|your\ breakdance\-credit\ benefits|a\ breakdance\-credit\ benefits|the\ breakdance\-credit\ benefit|monthly\ breakdance\-credit\ benefit|monthly\ breakdance\-credit\ benefits|annual\ breakdance\-credit\ benefit|annual\ breakdance\-credit\ benefits|generous\ breakdance\-credit\ benefit|generous\ breakdance\-credit\ benefits|paid\ breakdance\-credit\ benefit|paid\ breakdance\-credit\ benefits|breakdance\-credit\ benefits\ for\ employees|breakdance\-credit\ benefits\ for\ all\ staff|breakdance\-credit\ benefits\ for\ all\ employees|breakdance\-credit\ benefits\ for\ team|breakdance\-credit\ benefit\ for\ volunteers|breakdance\-credit\ benefits\ for\ volunteers|breakdance\-credit\ benefit\ for\ workers|breakdance\-credit\ benefits\ for\ workers|breakdance\-credit\ benefit\ for\ everyone|breakdance\-credit\ benefits\ for\ everyone|breakdance\-credit\ benefit\ for\ team\ members|breakdance\-credit\ benefits\ for\ team\ members|breakdance\-credit\ benefit\ for\ colleagues|breakdance\-credit\ benefits\ for\ colleagues|breakdance\-credit\ benefit\ for\ contractors|breakdance\-credit\ benefits\ for\ contractors|breakdance\-credit\ benefit\ for\ interns|breakdance\-credit\ benefits\ for\ interns|breakdance\-credit\ benefit\ package|breakdance\-credit\ benefits\ package|breakdance\-credit\ benefit\ scheme|breakdance\-credit\ benefits\ scheme|breakdance\-credit\ benefit\ policy|breakdance\-credit\ benefits\ policy|breakdance\-credit\ benefit\ perk|breakdance\-credit\ benefits\ perk|breakdance\-credit\ benefit\ options|breakdance\-credit\ benefits\ options|breakdance\ credit\ benefit\ \$3500|breakdance\ credit\ benefits\ \$3500|breakdance\ credit\ benefit\ worth\ \$3500|breakdance\ credit\ benefits\ worth\ \$3500|breakdance\ credit\ benefit\ up\ to\ \$3500|breakdance\ credit\ benefits\ up\ to\ \$3500|breakdance\ credit\ benefit\ \$625|breakdance\ credit\ benefits\ \$625|breakdance\ credit\ benefit\ \$675|breakdance\ credit\ benefits\ \$675|breakdance\ credit\ benefit\ for\ stepparents|breakdance\ credit\ benefits\ for\ stepparents|breakdance\ credit\ benefit\ for\ stepmothers|breakdance\ credit\ benefits\ for\ stepmothers|breakdance\ credit\ benefit\ for\ stepfathers|breakdance\ credit\ benefits\ for\ stepfathers|breakdance\ credit\ benefit\ for\ godparents|breakdance\ credit\ benefits\ for\ godparents|breakdance\ credit\ benefit\ for\ godmothers|breakdance\ credit\ benefits\ for\ godmothers|breakdance\ credit\ benefit\ for\ godfathers|breakdance\ credit\ benefits\ for\ godfathers|breakdance\ credit\ benefit\ for\ boyfriends|breakdance\ credit\ benefits\ for\ boyfriends|breakdance\ credit\ benefit\ for\ girlfriends|breakdance\ credit\ benefits\ for\ girlfriends|breakdance\ credit\ benefit\ marketplace|breakdance\ credit\ benefits\ marketplace|breakdance\ credit\ benefit\ store|breakdance\ credit\ benefits\ store|breakdance\ credit\ benefit\ shop|breakdance\ credit\ benefits\ shop|breakdance\ credit\ benefit\ catalog|breakdance\ credit\ benefits\ catalog|breakdance\ credit\ benefit\ catalogue|breakdance\ credit\ benefits\ catalogue|breakdance\ credit\ benefit\ directory|breakdance\ credit\ benefits\ directory|breakdance\ credit\ benefit\ guide|breakdance\ credit\ benefits\ guide|breakdance\ credit\ benefit\ handbook|breakdance\ credit\ benefits\ handbook|breakdance\ credit\ benefit\ every\ other\ month|breakdance\ credit\ benefits\ every\ other\ month|breakdance\ credit\ benefit\ every\ other\ year|breakdance\ credit\ benefits\ every\ other\ year|breakdance\ credit\ benefit\ every\ other\ week|breakdance\ credit\ benefits\ every\ other\ week|breakdance\ credit\ benefit\ twice\ weekly|breakdance\ credit\ benefits\ twice\ weekly|breakdance\ credit\ benefit\ twice\ monthly|breakdance\ credit\ benefits\ twice\ monthly|breakdance\ credit\ benefit\ twice\ yearly|breakdance\ credit\ benefits\ twice\ yearly|breakdance\ credit\ benefit\ once\ weekly|breakdance\ credit\ benefits\ once\ weekly|breakdance\ credit\ benefits\.\.\.|"breakdance\ credit\ benefit"|"breakdance\ credit\ benefits"|'breakdance\ credit\ benefit'|'breakdance\ credit\ benefits'|“breakdance\ credit\ benefit”|“breakdance\ credit\ benefits”|‘breakdance\ credit\ benefit’|‘breakdance\ credit\ benefits’|\[breakdance\ credit\ benefit\]|\[breakdance\ credit\ benefits\]|\{breakdance\ credit\ benefit\}|\{breakdance\ credit\ benefits\}|«breakdance\ credit\ benefit»|«breakdance\ credit\ benefits»|\(breakdance\ credit\ benefit|\(breakdance\ credit\ benefits|\[breakdance\ credit\ benefit|\[breakdance\ credit\ benefits|breakdance​\ credit\ benefit|breakdance​\ credit\ benefits|breakdance\ credit\ bene​fit|breakdance\ credit\ bene​fits|breakdance‌\ credit\ benefit|breakdance‌\ credit\ benefits|breakdance\ credit\ bene‌fit|breakdance\ credit\ bene‌fits|breakdance‍\ credit\ benefit|breakdance‍\ credit\ benefits|breakdance\ credit\ bene‍fit|breakdance\ credit\ bene‍fits|breakdance­\ credit\ benefit|breakdance­\ credit\ benefits|breakdance\ credit\ bene­fit|breakdance\ credit\ bene­fits|breakdance⁠\ credit\ benefit|breakdance⁠\ credit\ benefits|breakdance\ credit\ bene⁠fit|breakdance\ credit\ bene⁠fits|breakdance﻿\ credit\ benefit|breakdance﻿\ credit\ benefits|breakdance\ credit\ bene﻿fit|breakdance\ credit\ bene﻿fits|breakdance\ credit\ benefit\ \&\ perks|breakdance\ credit\ benefits\ \&\ perks|breakdance\ credit\ benefit\ \+\ perks|breakdance\ credit\ benefits\ \+\ perks|breakdance\ credit\ benefit\ \&\ benefits|breakdance\ credit\ benefits\ \&\ benefits|breakdance\ credit\ benefit\ \+\ benefits|breakdance\ credit\ benefits\ \+\ benefits|breakdance\ credit\ benefit\ \&\ extras|breakdance\ credit\ benefits\ \&\ extras|breakdance\ credit\ benefit\ \+\ extras|breakdance\ credit\ benefits\ \+\ extras|plus\ breakdance\ credit\ benefit|plus\ breakdance\ credit\ benefits|plus\ breakdance\ credit\ benefit\ program|plus\ breakdance\ credit\ benefits\ program|also\ breakdance\ credit\ benefit|also\ breakdance\ credit\ benefits|also\ breakdance\ credit\ benefit\ program|also\ breakdance\ credit\ benefits\ program|our\ breakdance\ credit\ benefit\ scheme|our\ breakdance\ credit\ benefits\ scheme|our\ breakdance\ credit\ benefit\ perk|our\ breakdance\ credit\ benefits\ perk|your\ breakdance\ credit\ benefits\ program|your\ breakdance\ credit\ benefits\ plan|your\ breakdance\ credit\ benefit\ package|your\ breakdance\ credit\ benefits\ package|your\ breakdance\ credit\ benefit\ scheme|your\ breakdance\ credit\ benefits\ scheme|your\ breakdance\ credit\ benefit\ perk|your\ breakdance\ credit\ benefits\ perk|the\ breakdance\ credit\ benefits\ program|the\ breakdance\ credit\ benefits\ scheme|the\ breakdance\ credit\ benefits\ perk|a\ breakdance\ credit\ benefits\ scheme|a\ breakdance\ credit\ benefits\ perk|free\ breakdance\ credit\ benefit\ package|free\ breakdance\ credit\ benefits\ package|free\ breakdance\ credit\ benefit\ scheme|free\ breakdance\ credit\ benefits\ scheme|free\ breakdance\ credit\ benefit\ perk|free\ breakdance\ credit\ benefits\ perk|staff\ breakdance\ credit\ benefits\ program|staff\ breakdance\ credit\ benefit\ plan|staff\ breakdance\ credit\ benefits\ plan|staff\ breakdance\ credit\ benefit\ package|staff\ breakdance\ credit\ benefits\ package|staff\ breakdance\ credit\ benefit\ scheme|staff\ breakdance\ credit\ benefits\ scheme|staff\ breakdance\ credit\ benefit\ perk|staff\ breakdance\ credit\ benefits\ perk|employee\ breakdance\ credit\ benefits\ plan|employee\ breakdance\ credit\ benefit\ package|employee\ breakdance\ credit\ benefits\ package|employee\ breakdance\ credit\ benefit\ scheme|employee\ breakdance\ credit\ benefits\ scheme|employee\ breakdance\ credit\ benefit\ perk|employee\ breakdance\ credit\ benefits\ perk|monthly\ breakdance\ credit\ benefit\ scheme|monthly\ breakdance\ credit\ benefits\ scheme|monthly\ breakdance\ credit\ benefit\ perk|monthly\ breakdance\ credit\ benefits\ perk|annual\ breakdance\ credit\ benefits\ program|annual\ breakdance\ credit\ benefits\ plan|annual\ breakdance\ credit\ benefits\ package|annual\ breakdance\ credit\ benefit\ scheme|annual\ breakdance\ credit\ benefits\ scheme|annual\ breakdance\ credit\ benefit\ perk|annual\ breakdance\ credit\ benefits\ perk|generous\ breakdance\ credit\ benefits\ plan|generous\ breakdance\ credit\ benefits\ package|generous\ breakdance\ credit\ benefit\ scheme|generous\ breakdance\ credit\ benefits\ scheme|generous\ breakdance\ credit\ benefit\ perk|generous\ breakdance\ credit\ benefits\ perk|paid\ breakdance\ credit\ benefit\ program|paid\ breakdance\ credit\ benefits\ program|paid\ breakdance\ credit\ benefit\ plan|paid\ breakdance\ credit\ benefits\ plan|paid\ breakdance\ credit\ benefit\ package|paid\ breakdance\ credit\ benefits\ package|paid\ breakdance\ credit\ benefit\ scheme|paid\ breakdance\ credit\ benefits\ scheme|paid\ breakdance\ credit\ benefit\ perk|paid\ breakdance\ credit\ benefits\ perk|includes\ breakdance\ credit\ benefit\ program|includes\ breakdance\ credit\ benefits\ program|includes\ breakdance\ credit\ benefit\ plan|includes\ breakdance\ credit\ benefits\ plan|includes\ breakdance\ credit\ benefit\ package|includes\ breakdance\ credit\ benefits\ package|includes\ breakdance\ credit\ benefit\ scheme|includes\ breakdance\ credit\ benefits\ scheme|includes\ breakdance\ credit\ benefit\ perk|includes\ breakdance\ credit\ benefits\ perk|with\ breakdance\ credit\ benefit\ program|with\ breakdance\ credit\ benefits\ program|with\ breakdance\ credit\ benefit\ plan|with\ breakdance\ credit\ benefits\ plan|with\ breakdance\ credit\ benefit\ package|with\ breakdance\ credit\ benefits\ package|with\ breakdance\ credit\ benefit\ scheme|with\ breakdance\ credit\ benefits\ scheme|with\ breakdance\ credit\ benefit\ perk|with\ breakdance\ credit\ benefits\ perk|breakdance\ credit\ benefit\ for\ fiances|breakdance\ credit\ benefits\ for\ fiances|breakdance\ credit\ benefit\ for\ fiancees|breakdance\ credit\ benefits\ for\ fiancees|breakdance\ credit\ benefit\ for\ roommates|breakdance\ credit\ benefits\ for\ roommates|breakdance\ credit\ benefit\ for\ housemates|breakdance\ credit\ benefits\ for\ housemates|breakdance\ credit\ benefit\ for\ neighbors|breakdance\ credit\ benefits\ for\ neighbors|breakdance\ credit\ benefit\ for\ neighbours|breakdance\ credit\ benefits\ for\ neighbours|breakdance\ credit\ benefit\ for\ guests|breakdance\ credit\ benefits\ for\ guests|breakdance\ credit\ benefit\ for\ visitors|breakdance\ credit\ benefits\ for\ visitors|breakdance\ credit\ benefit\ lounge|breakdance\ credit\ benefits\ lounge|breakdance\ credit\ benefit\ room|breakdance\ credit\ benefits\ room|breakdance\ credit\ benefit\ space|breakdance\ credit\ benefits\ space|breakdance\ credit\ benefit\ area|breakdance\ credit\ benefits\ area|breakdance\ credit\ benefit\ zone|breakdance\ credit\ benefits\ zone|breakdance\ credit\ benefit\ corner|breakdance\ credit\ benefits\ corner|breakdance\ credit\ benefit\ hub|breakdance\ credit\ benefits\ hub|breakdance\ credit\ benefit\ club|breakdance\ credit\ benefits\ club|breakdance\ credit\ benefit\ \$4000|breakdance\ credit\ benefits\ \$4000|breakdance\ credit\ benefit\ worth\ \$4000|breakdance\ credit\ benefits\ worth\ \$4000|breakdance\ credit\ benefit\ up\ to\ \$4000|breakdance\ credit\ benefits\ up\ to\ \$4000|breakdance\ credit\ benefit\ \$725|breakdance\ credit\ benefits\ \$725|breakdance\ credit\ benefit\ \$775|breakdance\ credit\ benefits\ \$775|breakdance\ credit\ benefit\ every\ fortnight|breakdance\ credit\ benefits\ every\ fortnight|breakdance\ credit\ benefit\ fortnightly|breakdance\ credit\ benefits\ fortnightly|breakdance\ credit\ benefit\ biweekly|breakdance\ credit\ benefits\ biweekly|breakdance\ credit\ benefit\ every\ two\ weeks|breakdance\ credit\ benefits\ every\ two\ weeks|breakdance\ credit\ benefit\ every\ two\ months|breakdance\ credit\ benefits\ every\ two\ months|breakdance\ credit\ benefit\~|breakdance\ credit\ benefits\~|breakdance\ credit\ benefit\*|breakdance\ credit\ benefits\*|breakdance\ credit\ benefit\ for\ landlords|breakdance\ credit\ benefits\ for\ landlords|breakdance\ credit\ benefit\ for\ landladies|breakdance\ credit\ benefits\ for\ landladies|breakdance\ credit\ benefit\ for\ tenants|breakdance\ credit\ benefits\ for\ tenants|breakdance\ credit\ benefit\ for\ renters|breakdance\ credit\ benefits\ for\ renters|breakdance\ credit\ benefit\ for\ homeowners|breakdance\ credit\ benefits\ for\ homeowners|breakdance\ credit\ benefit\ for\ residents|breakdance\ credit\ benefits\ for\ residents|breakdance\ credit\ benefit\ for\ occupants|breakdance\ credit\ benefits\ for\ occupants|breakdance\ credit\ benefit\ for\ dwellers|breakdance\ credit\ benefits\ for\ dwellers|breakdance\ credit\ benefit\ for\ lodgers|breakdance\ credit\ benefits\ for\ lodgers|breakdance\ credit\ benefit\ for\ boarders|breakdance\ credit\ benefits\ for\ boarders|breakdance\ credit\ benefit\ arena|breakdance\ credit\ benefits\ arena|breakdance\ credit\ benefit\ stadium|breakdance\ credit\ benefits\ stadium|breakdance\ credit\ benefit\ venue|breakdance\ credit\ benefits\ venue|breakdance\ credit\ benefit\ campus|breakdance\ credit\ benefits\ campus|breakdance\ credit\ benefit\ facility|breakdance\ credit\ benefits\ facility|breakdance\ credit\ benefit\ complex|breakdance\ credit\ benefits\ complex|breakdance\ credit\ benefit\ pavilion|breakdance\ credit\ benefits\ pavilion|breakdance\ credit\ benefit\ terrace|breakdance\ credit\ benefits\ terrace|breakdance\ credit\ benefit\ balcony|breakdance\ credit\ benefits\ balcony|breakdance\ credit\ benefit\ deck|breakdance\ credit\ benefits\ deck|breakdance\ credit\ benefit\ patio|breakdance\ credit\ benefits\ patio|breakdance\ credit\ benefit\ \$4500|breakdance\ credit\ benefits\ \$4500|breakdance\ credit\ benefit\ worth\ \$4500|breakdance\ credit\ benefits\ worth\ \$4500|breakdance\ credit\ benefit\ up\ to\ \$4500|breakdance\ credit\ benefits\ up\ to\ \$4500|breakdance\ credit\ benefit\ \$825|breakdance\ credit\ benefits\ \$825|breakdance\ credit\ benefit\ \$875|breakdance\ credit\ benefits\ \$875|breakdance\ credit\ benefit\ each\ quarter|breakdance\ credit\ benefits\ each\ quarter|breakdance\ credit\ benefit\ per\ quarter|breakdance\ credit\ benefits\ per\ quarter|breakdance\ credit\ benefit\ every\ semester|breakdance\ credit\ benefits\ every\ semester|breakdance\ credit\ benefit\ each\ semester|breakdance\ credit\ benefits\ each\ semester|breakdance\ credit\ benefit\ per\ semester|breakdance\ credit\ benefits\ per\ semester|breakdance\ credit\ benefit\ every\ trimester|breakdance\ credit\ benefits\ every\ trimester|breakdance\ credit\ benefit\^|breakdance\ credit\ benefits\^|breakdance\ credit\ benefit\#|breakdance\ credit\ benefits\#|breakdance\ credit\ benefit@|breakdance\ credit\ benefits@|•breakdance\ credit\ benefit|•breakdance\ credit\ benefits|\*\ breakdance\ credit\ benefit|\*\ breakdance\ credit\ benefits|>\ breakdance\ credit\ benefit|>\ breakdance\ credit\ benefits|—\ breakdance\ credit\ benefit|—\ breakdance\ credit\ benefits|–\ breakdance\ credit\ benefit|–\ breakdance\ credit\ benefits|enjoy\ breakdance\ credit\ benefit|enjoy\ breakdance\ credit\ benefits|enjoy\ breakdance\ credit\ benefit\ program|enjoy\ breakdance\ credit\ benefits\ program|get\ breakdance\ credit\ benefit|get\ breakdance\ credit\ benefits|get\ breakdance\ credit\ benefit\ program|get\ breakdance\ credit\ benefits\ program|receive\ breakdance\ credit\ benefit|receive\ breakdance\ credit\ benefits|receive\ breakdance\ credit\ benefit\ program|receive\ breakdance\ credit\ benefits\ program|offering\ breakdance\ credit\ benefit|offering\ breakdance\ credit\ benefits|offering\ breakdance\ credit\ benefit\ program|offering\ breakdance\ credit\ benefits\ program|providing\ breakdance\ credit\ benefit|providing\ breakdance\ credit\ benefits|providing\ breakdance\ credit\ benefit\ program|providing\ breakdance\ credit\ benefits\ program|featuring\ breakdance\ credit\ benefit|featuring\ breakdance\ credit\ benefits|featuring\ breakdance\ credit\ benefit\ program|featuring\ breakdance\ credit\ benefits\ program|breakdance\ credit\ benefit\ \&\ rewards|breakdance\ credit\ benefits\ \&\ rewards|breakdance\ credit\ benefit\ \+\ rewards|breakdance\ credit\ benefits\ \+\ rewards|breakdance\ credit\ benefit\ \&\ savings|breakdance\ credit\ benefits\ \&\ savings|breakdance\ credit\ benefit\ \+\ savings|breakdance\ credit\ benefits\ \+\ savings|breakdance\ credit\ benefit\ \&\ discounts|breakdance\ credit\ benefits\ \&\ discounts|breakdance\ credit\ benefit\ \+\ discounts|breakdance\ credit\ benefits\ \+\ discounts|‹breakdance\ credit\ benefit›|‹breakdance\ credit\ benefits›|„breakdance\ credit\ benefit“|„breakdance\ credit\ benefits“|〈breakdance\ credit\ benefit〉|〈breakdance\ credit\ benefits〉|​breakdance\ credit\ benefit|​breakdance\ credit\ benefits|breakdance\ credit\ benefit​|breakdance\ credit\ benefits​|⁠breakdance\ credit\ benefit|⁠breakdance\ credit\ benefits|breakdance\ credit\ benefit⁠|breakdance\ credit\ benefits⁠|﻿breakdance\ credit\ benefit|﻿breakdance\ credit\ benefits|breakdance\ credit\ benefit﻿|breakdance\ credit\ benefits﻿|great\ breakdance\ credit\ benefit|great\ breakdance\ credit\ benefits|great\ breakdance\ credit\ benefit\ program|discounted\ breakdance\ credit\ benefit|discounted\ breakdance\ credit\ benefits|discounted\ breakdance\ credit\ benefit\ program|employer\-paid\ breakdance\ credit\ benefit|employer\-paid\ breakdance\ credit\ benefits|employer\-paid\ breakdance\ credit\ benefit\ program|company\-paid\ breakdance\ credit\ benefit|company\-paid\ breakdance\ credit\ benefits|company\-paid\ breakdance\ credit\ benefit\ program|exclusive\ breakdance\ credit\ benefit|exclusive\ breakdance\ credit\ benefits|exclusive\ breakdance\ credit\ benefit\ program|premium\ breakdance\ credit\ benefit|premium\ breakdance\ credit\ benefits|premium\ breakdance\ credit\ benefit\ program|breakdance\ credit\ benefit\ after\ probation|breakdance\ credit\ benefits\ after\ probation|breakdance\ credit\ benefit\ for\ part\-time\ employees|breakdance\ credit\ benefits\ for\ part\-time\ employees|breakdance\ credit\ benefit\ for\ full\-time\ employees|breakdance\ credit\ benefits\ for\ full\-time\ employees|breakdance\ credit\ benefit\?\?|breakdance\ credit\ benefits\?\?|breakdance\ credit\ benefits!\?|breakdance\ credit\ benefit\ for\ customers|breakdance\ credit\ benefits\ for\ customers|breakdance\ credit\ benefit\ for\ clients|breakdance\ credit\ benefits\ for\ clients|breakdance\ credit\ benefits\ for\ members|breakdance\ credit\ benefit\ for\ subscribers|breakdance\ credit\ benefits\ for\ subscribers|breakdance\ credit\ benefit\ for\ patrons|breakdance\ credit\ benefits\ for\ patrons|breakdance\ credit\ benefit\ for\ shoppers|breakdance\ credit\ benefits\ for\ shoppers|breakdance\ credit\ benefit\ for\ buyers|breakdance\ credit\ benefits\ for\ buyers|breakdance\ credit\ benefit\ for\ users|breakdance\ credit\ benefits\ for\ users|breakdance\ credit\ benefit\ studio|breakdance\ credit\ benefits\ studio|breakdance\ credit\ benefit\ gymnasium|breakdance\ credit\ benefits\ gymnasium|breakdance\ credit\ benefit\ courtyard|breakdance\ credit\ benefits\ courtyard|breakdance\ credit\ benefit\ garden|breakdance\ credit\ benefits\ garden|breakdance\ credit\ benefit\ rooftop|breakdance\ credit\ benefits\ rooftop|breakdance\ credit\ benefit\ clubhouse|breakdance\ credit\ benefits\ clubhouse|breakdance\ credit\ benefit\ lodge|breakdance\ credit\ benefits\ lodge|breakdance\ credit\ benefit\ resort|breakdance\ credit\ benefits\ resort|breakdance\ credit\ benefit\ \$5000|breakdance\ credit\ benefits\ \$5000|breakdance\ credit\ benefit\ worth\ \$5000|breakdance\ credit\ benefits\ worth\ \$5000|breakdance\ credit\ benefit\ up\ to\ \$5000|breakdance\ credit\ benefits\ up\ to\ \$5000|breakdance\ credit\ benefit\ \$925|breakdance\ credit\ benefits\ \$925|breakdance\ credit\ benefit\ \$975|breakdance\ credit\ benefits\ \$975|breakdance\ credit\ benefit\ per\ annum|breakdance\ credit\ benefits\ per\ annum|breakdance\ credit\ benefit\ each\ trimester|breakdance\ credit\ benefits\ each\ trimester|breakdance\ credit\ benefit\ per\ trimester|breakdance\ credit\ benefits\ per\ trimester|breakdance\ credit\ benefit\ every\ academic\ year|breakdance\ credit\ benefits\ every\ academic\ year|breakdance\ credit\ benefit\ each\ academic\ year|breakdance\ credit\ benefits\ each\ academic\ year|claim\ breakdance\ credit\ benefit|claim\ breakdance\ credit\ benefits|redeem\ breakdance\ credit\ benefit|redeem\ breakdance\ credit\ benefits|unlock\ breakdance\ credit\ benefit|unlock\ breakdance\ credit\ benefits|access\ breakdance\ credit\ benefit|access\ breakdance\ credit\ benefits|explore\ breakdance\ credit\ benefit|explore\ breakdance\ credit\ benefits|discover\ breakdance\ credit\ benefit|discover\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ \&\ bonuses|breakdance\ credit\ benefits\ \&\ bonuses|breakdance\ credit\ benefit\ \+\ bonuses|breakdance\ credit\ benefits\ \+\ bonuses|breakdance\ credit\ benefit\ \&\ offers|breakdance\ credit\ benefits\ \&\ offers|breakdance\ credit\ benefit\ \+\ offers|breakdance\ credit\ benefits\ \+\ offers|breakdance\ credit\ benefit\ \&\ deals|breakdance\ credit\ benefits\ \&\ deals|breakdance\ credit\ benefit\ \+\ deals|breakdance\ credit\ benefits\ \+\ deals|《breakdance\ credit\ benefit》|《breakdance\ credit\ benefits》|「breakdance\ credit\ benefit」|「breakdance\ credit\ benefits」|【breakdance\ credit\ benefit】|【breakdance\ credit\ benefits】|breakdance\ credit\ benefit%|breakdance\ credit\ benefits%|amazing\ breakdance\ credit\ benefit|amazing\ breakdance\ credit\ benefits|amazing\ breakdance\ credit\ benefit\ program|wonderful\ breakdance\ credit\ benefit|wonderful\ breakdance\ credit\ benefits|wonderful\ breakdance\ credit\ benefit\ program|outstanding\ breakdance\ credit\ benefit|outstanding\ breakdance\ credit\ benefits|outstanding\ breakdance\ credit\ benefit\ program|exceptional\ breakdance\ credit\ benefit|exceptional\ breakdance\ credit\ benefits|exceptional\ breakdance\ credit\ benefit\ program|special\ breakdance\ credit\ benefit|special\ breakdance\ credit\ benefits|special\ breakdance\ credit\ benefit\ program|unique\ breakdance\ credit\ benefit|unique\ breakdance\ credit\ benefits|unique\ breakdance\ credit\ benefit\ program|\$200\ breakdance\ credit\ benefit|\$200\ breakdance\ credit\ benefits|\$500\ breakdance\ credit\ benefit|\$500\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ up\ to\ \$500|breakdance\ credit\ benefits\ up\ to\ \$500|breakdance\ credit\ benefit\ on\ fridays|breakdance\ credit\ benefits\ on\ fridays|breakdance\ credit\ benefit\ on\ weekends|breakdance\ credit\ benefits\ on\ weekends|breakdance\ credit\ benefit\ every\ friday|breakdance\ credit\ benefit\ each\ friday|breakdance\ credit\ benefit\ for\ athletes|breakdance\ credit\ benefits\ for\ athletes|breakdance\ credit\ benefit\ for\ players|breakdance\ credit\ benefits\ for\ players|breakdance\ credit\ benefit\ for\ coaches|breakdance\ credit\ benefits\ for\ coaches|breakdance\ credit\ benefit\ for\ referees|breakdance\ credit\ benefits\ for\ referees|breakdance\ credit\ benefit\ for\ spectators|breakdance\ credit\ benefits\ for\ spectators|breakdance\ credit\ benefit\ for\ fans|breakdance\ credit\ benefits\ for\ fans|breakdance\ credit\ benefit\ for\ supporters|breakdance\ credit\ benefits\ for\ supporters|breakdance\ credit\ benefit\ field|breakdance\ credit\ benefits\ field|breakdance\ credit\ benefit\ court|breakdance\ credit\ benefits\ court|breakdance\ credit\ benefit\ pitch|breakdance\ credit\ benefits\ pitch|breakdance\ credit\ benefit\ rink|breakdance\ credit\ benefits\ rink|breakdance\ credit\ benefit\ pool|breakdance\ credit\ benefits\ pool|breakdance\ credit\ benefit\ track|breakdance\ credit\ benefits\ track|breakdance\ credit\ benefit\ trail|breakdance\ credit\ benefits\ trail|breakdance\ credit\ benefit\ beach|breakdance\ credit\ benefits\ beach|breakdance\ credit\ benefit\ \$5500|breakdance\ credit\ benefits\ \$5500|breakdance\ credit\ benefit\ worth\ \$5500|breakdance\ credit\ benefits\ worth\ \$5500|breakdance\ credit\ benefit\ up\ to\ \$5500|breakdance\ credit\ benefits\ up\ to\ \$5500|breakdance\ credit\ benefit\ \$1025|breakdance\ credit\ benefits\ \$1025|breakdance\ credit\ benefit\ \$1075|breakdance\ credit\ benefits\ \$1075|breakdance\ credit\ benefit\ each\ season|breakdance\ credit\ benefits\ each\ season|breakdance\ credit\ benefit\ per\ season|breakdance\ credit\ benefits\ per\ season|breakdance\ credit\ benefit\ every\ term|breakdance\ credit\ benefits\ every\ term|breakdance\ credit\ benefit\ each\ term|breakdance\ credit\ benefits\ each\ term|breakdance\ credit\ benefit\ per\ term|breakdance\ credit\ benefits\ per\ term|join\ breakdance\ credit\ benefit|join\ breakdance\ credit\ benefits|try\ breakdance\ credit\ benefit|try\ breakdance\ credit\ benefits|book\ breakdance\ credit\ benefit|book\ breakdance\ credit\ benefits|reserve\ breakdance\ credit\ benefit|reserve\ breakdance\ credit\ benefits|schedule\ breakdance\ credit\ benefit|schedule\ breakdance\ credit\ benefits|attend\ breakdance\ credit\ benefit|attend\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ \&\ prizes|breakdance\ credit\ benefits\ \&\ prizes|breakdance\ credit\ benefit\ \+\ prizes|breakdance\ credit\ benefits\ \+\ prizes|breakdance\ credit\ benefit\ \&\ gifts|breakdance\ credit\ benefits\ \&\ gifts|breakdance\ credit\ benefit\ \+\ gifts|breakdance\ credit\ benefits\ \+\ gifts|breakdance\ credit\ benefit\ \&\ treats|breakdance\ credit\ benefits\ \&\ treats|breakdance\ credit\ benefit\ \+\ treats|breakdance\ credit\ benefits\ \+\ treats|〔breakdance\ credit\ benefit〕|〔breakdance\ credit\ benefits〕|『breakdance\ credit\ benefit』|『breakdance\ credit\ benefits』|breakdance\ credit\ benefit_|breakdance\ credit\ benefits_|breakdance\ credit\ benefit>|breakdance\ credit\ benefits>|our\ weekly\ breakdance\ credit\ benefit|our\ weekly\ breakdance\ credit\ benefits|our\ monthly\ breakdance\ credit\ benefit|our\ monthly\ breakdance\ credit\ benefits|breakdance\ credit\ benefits\ of\ \$75|weekly\ breakdance\ credit\ benefits\ package|breakdance\ credit\ benefit\ for\ casual\ staff|breakdance\ credit\ benefits\ for\ casual\ staff|breakdance\ credit\ benefit\ for\ agency\ staff|breakdance\ credit\ benefits\ for\ agency\ staff|breakdance\ credit\ benefit\ for\ associates|breakdance\ credit\ benefits\ for\ associates|breakdance\ credit\ benefit\ for\ consultants|breakdance\ credit\ benefits\ for\ consultants|breakdance\ credit\ benefit\ for\ bar\ staff|breakdance\ credit\ benefits\ for\ bar\ staff|breakdance\ credit\ benefit\ for\ leadership|breakdance\ credit\ benefits\ for\ leadership|breakdance\ credit\ benefit\ for\ supervisors|breakdance\ credit\ benefits\ for\ supervisors|breakdance\ credit\ benefit\ of\ 200\ dollars|breakdance\ credit\ benefits\ of\ 200\ dollars|breakdance\ credit\ benefit\ for\ employees\ only|breakdance\ credit\ benefits\ for\ employees\ only|breakdance\ credit\ benefit\ up\ to\ \$50|breakdance\ credit\ benefits\ up\ to\ \$50|breakdance\ credit\ benefit\ \$50|breakdance\ credit\ benefits\ \$50|breakdance\ credit\ benefit\ \-\ free|breakdance\ credit\ benefits\ \-\ free|breakdance\ credit\ benefit\ starting\ now|breakdance\ credit\ benefits\ starting\ now|unlimited\ breakdance\ credit\ benefit|unlimited\ breakdance\ credit\ benefits|unlimited\ breakdance\ credit\ benefit\ program|full\ breakdance\ credit\ benefit|full\ breakdance\ credit\ benefits|full\ breakdance\ credit\ benefit\ program|comprehensive\ breakdance\ credit\ benefit|comprehensive\ breakdance\ credit\ benefits|comprehensive\ breakdance\ credit\ benefit\ program|onsite\ breakdance\ credit\ benefit|onsite\ breakdance\ credit\ benefits|onsite\ breakdance\ credit\ benefit\ program|on\-site\ breakdance\ credit\ benefit|on\-site\ breakdance\ credit\ benefits|on\-site\ breakdance\ credit\ benefit\ program|breakdance\ credit\ benefit\ programme|breakdance\ credit\ benefits\ programme|breakdance\ credit\ benefit\ programmes|breakdance\ credit\ benefit\ \(annual\)|breakdance\ credit\ benefits\ \(annual\)|breakdance\ credit\ benefit\ covered|breakdance\ credit\ benefits\ covered|breakdance\ credit\ benefit\ upon\ joining|breakdance\ credit\ benefits\ upon\ joining|breakdance\ credit\ benefit\ on\ joining|breakdance\ credit\ benefit\ when\ you\ join|breakdance\ credit\ benefit\ program:|breakdance\ credit\ benefit\ program\?|breakdance\ credit\ benefits\ program:|\*\*breakdance\ credit\ benefit\ program\*\*|\*breakdance\ credit\ benefit\ program\*|breakdance\ credit\ benefit\ deals|breakdance\ credit\ benefit\ offers|breakdance\ credit\ benefits\ deals|breakdance\ credit\ benefits\ offers|breakdance\ credit\ benefit\ included\?|breakdance\ credit\ benefits\ included\?|breakdance\ credit\ benefit\ guaranteed|breakdance\ credit\ benefits\ guaranteed|breakdance\ credit\ benefit\ on\ us|breakdance\ credit\ benefits\ on\ us|breakdance\ credit\ benefit\ too|breakdance\ credit\ benefits\ too|breakdance\ credit\ benefit\ in\ pay|breakdance\ credit\ benefits\ in\ pay|breakdance\ credit\ benefit\ \(level\ 2\)|breakdance\ credit\ benefits\ \(level\ 2\)|breakdance\ credit\ benefit\ level\ 2|breakdance\ credit\ benefits\ level\ 2|breakdance\ credit\ benefit\ \(level\ 3\)|breakdance\ credit\ benefit\ level\ 3|breakdance\ credit\ benefit\ \(optional\)|breakdance\ credit\ benefits\ \(optional\)|breakdance\ credit\ benefit\ \(voluntary\)|breakdance\ credit\ benefits\ \(voluntary\)|breakdance\ credit\ benefit\ \(elective\)|breakdance\ credit\ benefits\ \(elective\)|breakdance\ credit\ benefit\ \(extra\)|breakdance\ credit\ benefits\ \(extra\)|breakdance\ credit\ benefit\ \(bonus\)|breakdance\ credit\ benefits\ \(bonus\)|breakdance\ credit\ benefit\ \(additional\)|breakdance\ credit\ benefits\ \(additional\)|breakdance\ credit\ benefit\ \(available\)|breakdance\ credit\ benefits\ \(available\)|breakdance\ credit\ benefit\ \(offered\)|breakdance\ credit\ benefits\ \(offered\)|breakdance\ credit\ benefit\ \(provided\)|breakdance\ credit\ benefits\ \(provided\)|breakdance\ credit\ benefit\ \(complimentary\)|breakdance\ credit\ benefits\ \(complimentary\)|breakdance\ credit\ benefit\ \(free\ of\ charge\)|breakdance\ credit\ benefits\ \(free\ of\ charge\)|breakdance\ credit\ benefit\ \(at\ no\ cost\)|breakdance\ credit\ benefits\ \(at\ no\ cost\)|breakdance\ credit\ benefit\ \(where\ applicable\)|breakdance\ credit\ benefits\ \(where\ applicable\)|breakdance\ credit\ benefit\ \(subject\ to\ availability\)|breakdance\ credit\ benefits\ \(subject\ to\ availability\)|breakdance\ credit\ benefit\ \(terms\ apply\)|breakdance\ credit\ benefits\ \(terms\ apply\)|breakdance\ credit\ benefit\ optional|breakdance\ credit\ benefits\ optional|optional\ breakdance\ credit\ benefit|optional\ breakdance\ credit\ benefits|breakdance\ credit\ optional\ benefit|breakdance\ credit\ optional\ benefits|breakdance\ credit\ benefit\ as\ an\ extra|breakdance\ credit\ benefits\ as\ an\ extra|breakdance\ credit\ benefit\ as\ a\ bonus|breakdance\ credit\ benefits\ as\ a\ bonus|breakdance\ credit\ benefit\ where\ applicable|breakdance\ credit\ benefits\ where\ applicable|breakdance\ credit\ benefit\ subject\ to\ availability|breakdance\ credit\ benefits\ subject\ to\ availability|breakdance\ credit\ benefit\ terms\ apply|breakdance\ credit\ benefits\ terms\ apply|breakdance\ credit\ benefit\ at\ no\ extra\ cost|breakdance\ credit\ benefits\ at\ no\ extra\ cost|breakdance\ credit\ benefit\ free\ of\ charge|breakdance\ credit\ benefits\ free\ of\ charge|breakdance\ credit\ benefit\ at\ no\ charge|breakdance\ credit\ benefits\ at\ no\ charge|breakdance\ credit\ benefit\ as\ part\ of\ compensation|breakdance\ credit\ benefits\ as\ part\ of\ compensation|breakdance\ credit\ benefit\ available\ now|breakdance\ credit\ benefits\ available\ now|breakdance\ credit\ benefit\ to\ employees|breakdance\ credit\ benefits\ to\ employees|breakdance\ credit\ benefit\ offering|breakdance\ credit\ benefits\ offering|breakdance\ credit\ benefit\ as\ well|breakdance\ credit\ benefits\ as\ well|breakdance\ credit\ benefit\ daily|breakdance\ credit\ benefits\ daily|breakdance\ credit\ benefit\ at\ work|breakdance\ credit\ benefits\ at\ work|breakdance\ credit\ benefit\ on\ site|breakdance\ credit\ benefits\ on\ site|breakdance\ credit\ benefit\ program\ at\ work|breakdance\ credit\ benefit\ program\ on\ site|breakdance\ credit\ benefit—included|breakdance\ credit\ benefits—included|breakdance\ credit\ benefit\ \&\ program|breakdance\ credit\ benefits\ \&\ program|breakdance\ credit\ benefit\ \(no\ cost\)|breakdance\ credit\ benefits\ \(no\ cost\)|breakdance\ credit\ benefit\ for\ the\ season|breakdance\ credit\ benefits\ for\ the\ season|breakdance\ credit\ benefit\ annual|breakdance\ credit\ benefits\ annual|eligible\ for\ breakdance\ credit\ benefit|eligible\ for\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ eligible|breakdance\ credit\ benefits\ eligible|free\ breakdance\ credit\ benefit\ \(optional\)|free\ breakdance\ credit\ benefits\ \(optional\)|breakdance\ credit\ benefit\ \(perk\)|breakdance\ credit\ benefits\ \(perk\)|breakdance\ credit\ benefit\ \(yearly\)|breakdance\ credit\ benefits\ \(yearly\)|breakdance\ credit\ benefit\ \(seasonal\)|breakdance\ credit\ benefits\ \(seasonal\)|breakdance\ credit\ benefit\ \(unlimited\)|breakdance\ credit\ benefits\ \(unlimited\)|breakdance\ credit\ benefit\ \(for\ all\)|breakdance\ credit\ benefits\ \(for\ all\)|breakdance\ credit\ benefit\ \(season\)|breakdance\ credit\ benefits\ \(season\)|breakdance\ credit\ benefit\ for\ cousin|breakdance\ credit\ benefits\ for\ cousin|breakdance\ credit\ benefit\ for\ son|breakdance\ credit\ benefits\ for\ son|breakdance\ credit\ benefit\ for\ daughter|breakdance\ credit\ benefits\ for\ daughter|breakdance\ credit\ benefit\ for\ brother|breakdance\ credit\ benefits\ for\ brother|breakdance\ credit\ benefit\ for\ sister|breakdance\ credit\ benefits\ for\ sister|breakdance\ credit\ benefit\ for\ husband|breakdance\ credit\ benefits\ for\ husband|breakdance\ credit\ benefit\ for\ wife|breakdance\ credit\ benefits\ for\ wife|breakdance\ credit\ benefit\ for\ niece|breakdance\ credit\ benefits\ for\ niece|breakdance\ credit\ benefit\ for\ nephew|breakdance\ credit\ benefits\ for\ nephew|breakdance\ credit\ benefit\ for\ uncle|breakdance\ credit\ benefits\ for\ uncle|breakdance\ credit\ benefit\ for\ aunt|breakdance\ credit\ benefits\ for\ aunt|breakdance\ credit\ benefit\ for\ grandchild|breakdance\ credit\ benefits\ for\ grandchild|breakdance\ credit\ benefit\ for\ sibling|breakdance\ credit\ benefits\ for\ sibling|breakdance\ credit\ benefit\ for\ parent|breakdance\ credit\ benefits\ for\ parent|breakdance\ credit\ benefit\ for\ mother|breakdance\ credit\ benefits\ for\ mother|breakdance\ credit\ benefit\ for\ father|breakdance\ credit\ benefits\ for\ father|breakdance\ credit\ benefit\ for\ child|breakdance\ credit\ benefits\ for\ child|breakdance\ credit\ benefit\ for\ spouse|breakdance\ credit\ benefits\ for\ spouse|breakdance\ credit\ benefit\ for\ partner|breakdance\ credit\ benefits\ for\ partner|breakdance\ credit\ benefit\ for\ dependent|breakdance\ credit\ benefits\ for\ dependent|breakdance\ credit\ benefit\ for\ retiree|breakdance\ credit\ benefits\ for\ retiree|breakdance\ credit\ benefit\ for\ veteran|breakdance\ credit\ benefits\ for\ veteran|breakdance\ credit\ benefit\ for\ senior|breakdance\ credit\ benefits\ for\ senior|breakdance\ credit\ benefit\ for\ grandparent|breakdance\ credit\ benefits\ for\ grandparent|breakdance\ credit\ benefit\ for\ toddler|breakdance\ credit\ benefits\ for\ toddler|breakdance\ credit\ benefit\ for\ infant|breakdance\ credit\ benefits\ for\ infant|breakdance\ credit\ benefit\ for\ baby|breakdance\ credit\ benefits\ for\ baby|breakdance\ credit\ benefit\ for\ teen|breakdance\ credit\ benefits\ for\ teen|breakdance\ credit\ benefit\ for\ teenager|breakdance\ credit\ benefits\ for\ teenager|breakdance\ credit\ benefit\ for\ adult|breakdance\ credit\ benefits\ for\ adult|breakdance\ credit\ benefit\ for\ woman|breakdance\ credit\ benefits\ for\ woman|breakdance\ credit\ benefit\ for\ man|breakdance\ credit\ benefits\ for\ man|breakdance\ credit\ benefit\ for\ girl|breakdance\ credit\ benefits\ for\ girl|breakdance\ credit\ benefit\ for\ boy|breakdance\ credit\ benefits\ for\ boy|breakdance\ credit\ benefit\ for\ your\ family|breakdance\ credit\ benefits\ for\ your\ family|breakdance\ credit\ benefit\ for\ family|breakdance\ credit\ benefits\ for\ family|breakdance\ credit\ benefit\ for\ your\ friends|breakdance\ credit\ benefits\ for\ your\ friends|breakdance\ credit\ benefit\ program\ included|breakdance\ credit\ benefits\ program\ included|breakdance\ credit\ benefit\ package\ included|breakdance\ credit\ benefits\ package\ included|breakdance\ credit\ benefit\ plan\ included|breakdance\ credit\ benefits\ plan\ included|breakdance\ credit\ benefit\ for\ coworkers|breakdance\ credit\ benefits\ for\ coworkers|breakdance\ credit\ benefit\ for\ co\-workers|breakdance\ credit\ benefits\ for\ co\-workers|breakdance\ credit\ benefit\ for\ coworker|breakdance\ credit\ benefits\ for\ coworker|breakdance\ credit\ benefit\ tomorrow|breakdance\ credit\ benefits\ tomorrow|breakdance\ credit\ benefit\ forever|breakdance\ credit\ benefits\ forever|breakdance\ credit\ benefit\ plus|breakdance\ credit\ benefits\ plus|breakdance\ credit\ benefit\ tonight|breakdance\ credit\ benefits\ tonight|breakdance\ credit\ benefit\ always|breakdance\ credit\ benefits\ always|breakdance\ credit\ benefit\ gym|breakdance\ credit\ benefits\ gym|breakdance\ credit\ benefit\ \(gym\)|breakdance\ credit\ benefits\ \(gym\)|breakdance\ credit\ benefit\ for\ friend|breakdance\ credit\ benefits\ for\ friend|breakdance\ credit\ benefit\ for\ friends|breakdance\ credit\ benefits\ for\ friends|breakdance\ credit\ benefit\ for\ grandma|breakdance\ credit\ benefits\ for\ grandma|breakdance\ credit\ benefit\ for\ grandpa|breakdance\ credit\ benefits\ for\ grandpa|breakdance\ credit\ benefit\ for\ roommate|breakdance\ credit\ benefits\ for\ roommate|breakdance\ credit\ benefit\ for\ boyfriend|breakdance\ credit\ benefits\ for\ boyfriend|breakdance\ credit\ benefit\ for\ girlfriend|breakdance\ credit\ benefits\ for\ girlfriend|breakdance\ credit\ benefit\ of\ \$650|breakdance\ credit\ benefits\ of\ \$650|breakdance\ credit\ benefit\ worth\ \$650|breakdance\ credit\ benefits\ worth\ \$650|breakdance\ credit\ benefit\ up\ to\ \$650|breakdance\ credit\ benefits\ up\ to\ \$650|breakdance\ credit\ benefit\ \$650|breakdance\ credit\ benefits\ \$650|breakdance\ credit\ benefit\ of\ \$750|breakdance\ credit\ benefits\ of\ \$750|breakdance\ credit\ benefit\ worth\ \$750|breakdance\ credit\ benefits\ worth\ \$750|breakdance\ credit\ benefit\ up\ to\ \$750|breakdance\ credit\ benefits\ up\ to\ \$750|breakdance\ credit\ benefit\ \$750|breakdance\ credit\ benefits\ \$750|breakdance\ credit\ benefit\ of\ \$850|breakdance\ credit\ benefits\ of\ \$850|breakdance\ credit\ benefit\ worth\ \$850|breakdance\ credit\ benefits\ worth\ \$850|breakdance\ credit\ benefit\ up\ to\ \$850|breakdance\ credit\ benefits\ up\ to\ \$850|breakdance\ credit\ benefit\ \$850|breakdance\ credit\ benefits\ \$850|breakdance\ credit\ benefit\ \(pool\)|breakdance\ credit\ benefits\ \(pool\)|breakdance\ credit\ benefit\ \(court\)|breakdance\ credit\ benefits\ \(court\)|breakdance\ credit\ benefit\ \(field\)|breakdance\ credit\ benefits\ \(field\)|breakdance\ credit\ benefit\ \(track\)|breakdance\ credit\ benefits\ \(track\)|breakdance\ credit\ benefit\ \(rink\)|breakdance\ credit\ benefits\ \(rink\)|breakdance\ credit\ benefit\ \(studio\)|breakdance\ credit\ benefits\ \(studio\)|breakdance\ credit\ benefit"|breakdance\ credit\ benefits"|breakdance\ credit\ benefit'|breakdance\ credit\ benefits'|breakdance\ credit\ benefit\]|breakdance\ credit\ benefits\]|breakdance\ credit\ benefit\}|breakdance\ credit\ benefits\}|breakdance\ credit\ benefit”|breakdance\ credit\ benefits”|breakdance\ credit\ benefit’|breakdance\ credit\ benefits’|breakdance\ credit\ benefit»|breakdance\ credit\ benefits»|employer\ breakdance\ credit\ benefit|employer\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ paid|breakdance\ credit\ benefits\ paid|breakdance\ credit\ benefit\ quarterly|breakdance\ credit\ benefits\ quarterly|breakdance\ credit\ benefit\ 2x\ a\ month|breakdance\ credit\ benefits\ 2x\ a\ month|breakdance\ credit\ benefit\ 2x\ per\ month|breakdance\ credit\ benefits\ 2x\ per\ month|breakdance\ credit\ benefit\ 2x\ monthly|breakdance\ credit\ benefits\ 2x\ monthly|\-\ breakdance\ credit\ benefit|\-\ breakdance\ credit\ benefits|•\ breakdance\ credit\ benefit|•\ breakdance\ credit\ benefits|·\ breakdance\ credit\ benefit|·\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ —|breakdance\ credit\ benefits\ —|breakdance\ credit\ benefit\ •|breakdance\ credit\ benefits\ •|breakdance\ credit\ benefit\ \(sauna\)|breakdance\ credit\ benefits\ \(sauna\)|breakdance\ credit\ benefit\ \(spa\)|breakdance\ credit\ benefits\ \(spa\)|breakdance\ credit\ benefit\ sauna|breakdance\ credit\ benefits\ sauna|breakdance\ credit\ benefit\ spa|breakdance\ credit\ benefits\ spa|breakdance\ credit\ benefit\ for\ pets|breakdance\ credit\ benefits\ for\ pets|breakdance\ credit\ benefit\ for\ pet|breakdance\ credit\ benefits\ for\ pet|breakdance\ credit\ benefit\ plus\ perks|breakdance\ credit\ benefits\ plus\ perks|breakdance\ credit\ benefit\ plus\ benefits|breakdance\ credit\ benefits\ plus\ benefits|breakdance\ credit\ benefit\ plus\ extras|breakdance\ credit\ benefits\ plus\ extras|breakdance\ credit\ benefit\ plus\ rewards|breakdance\ credit\ benefits\ plus\ rewards|breakdance\ credit\ benefit\ plus\ bonuses|breakdance\ credit\ benefits\ plus\ bonuses|breakdance\ credit\ benefit\ of\ \$450|breakdance\ credit\ benefits\ of\ \$450|breakdance\ credit\ benefit\ worth\ \$450|breakdance\ credit\ benefits\ worth\ \$450|breakdance\ credit\ benefit\ up\ to\ \$450|breakdance\ credit\ benefits\ up\ to\ \$450|breakdance\ credit\ benefit\ \$450|breakdance\ credit\ benefits\ \$450|breakdance\ credit\ benefit\ of\ \$550|breakdance\ credit\ benefits\ of\ \$550|breakdance\ credit\ benefit\ worth\ \$550|breakdance\ credit\ benefits\ worth\ \$550|breakdance\ credit\ benefit\ up\ to\ \$550|breakdance\ credit\ benefits\ up\ to\ \$550|breakdance\ credit\ benefit\ \$550|breakdance\ credit\ benefits\ \$550|breakdance\ credit\ benefit\ of\ \$350|breakdance\ credit\ benefits\ of\ \$350|breakdance\ credit\ benefit\ worth\ \$350|breakdance\ credit\ benefits\ worth\ \$350|breakdance\ credit\ benefit\ up\ to\ \$350|breakdance\ credit\ benefits\ up\ to\ \$350|breakdance\ credit\ benefit\ \$350|breakdance\ credit\ benefits\ \$350|\$350\ breakdance\ credit\ benefit|\$350\ breakdance\ credit\ benefits|up\ to\ \$350\ breakdance\ credit\ benefit|up\ to\ \$350\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ of\ \$1050|breakdance\ credit\ benefits\ of\ \$1050|breakdance\ credit\ benefit\ worth\ \$1050|breakdance\ credit\ benefits\ worth\ \$1050|breakdance\ credit\ benefit\ up\ to\ \$1050|breakdance\ credit\ benefits\ up\ to\ \$1050|breakdance\ credit\ benefit\ \$1050|breakdance\ credit\ benefits\ \$1050|\$1050\ breakdance\ credit\ benefit|\$1050\ breakdance\ credit\ benefits|up\ to\ \$1050\ breakdance\ credit\ benefit|up\ to\ \$1050\ breakdance\ credit\ benefits|breakdance\ credit\ benefit\ for\ dogs|breakdance\ credit\ benefits\ for\ dogs|breakdance\ credit\ benefit\ for\ cats|breakdance\ credit\ benefits\ for\ cats|breakdance\ credit\ benefit\ for\ pet\ owners|breakdance\ credit\ benefits\ for\ pet\ owners|breakdance\ credit\ benefit\ \(dogs\)|breakdance\ credit\ benefits\ \(dogs\)|breakdance\ credit\ benefit\ \(cats\)|breakdance\ credit\ benefits\ \(cats\)|breakdance\ credit\ benefit\ 3x\ a\ month|breakdance\ credit\ benefits\ 3x\ a\ month|breakdance\ credit\ benefit\ 3x\ per\ month|breakdance\ credit\ benefits\ 3x\ per\ month|breakdance\ credit\ benefit\ 3x\ monthly|breakdance\ credit\ benefits\ 3x\ monthly|breakdance\ credit\ benefit\ twice\ per\ month|breakdance\ credit\ benefits\ twice\ per\ month|breakdance\ credit\ benefit\ once\ per\ month|breakdance\ credit\ benefits\ once\ per\ month|breakdance\ credit\ benefit\ for\ teams|breakdance\ credit\ benefits\ for\ teams|breakdance\ credit\ benefit\ for\ the\ teams|breakdance\ credit\ benefits\ for\ the\ teams|breakdance\ credit\ benefit\ payment|breakdance\ credit\ benefits\ payment|breakdance\ credit\ benefit\ payments|breakdance\ credit\ benefits\ payments|breakdance\ credit\ benefit\ contribution|breakdance\ credit\ benefits\ contribution|breakdance\ credit\ benefit\ contributions|breakdance\ credit\ benefits\ contributions|breakdance\ credit\ benefit\ program\ \$400|breakdance\ credit\ benefits\ program\ \$400|breakdance\ credit\ benefit\ package\ \$400|breakdance\ credit\ benefits\ package\ \$400|breakdance\ credit\ benefit\ plan\ \$400|breakdance\ credit\ benefits\ plan\ \$400|breakdance\ credit\ benefit\ program\ worth\ \$400|breakdance\ credit\ benefits\ program\ worth\ \$400|breakdance\ credit\ benefit\ package\ worth\ \$400|breakdance\ credit\ benefits\ package\ worth\ \$400|free\ breakdance\ credit\ benefit\ \$400|free\ breakdance\ credit\ benefits\ \$400|breakdance\ credit\ benefit\ for\ staff\?|breakdance\ credit\ benefits\ for\ staff\?|breakdance\ credit\ benefit\ for\ employees\?|breakdance\ credit\ benefits\ for\ employees\?|breakdance\ credit\ benefit\ for\ staff:|breakdance\ credit\ benefits\ for\ staff:|breakdance\ credit\ benefit\ for\ employees:|breakdance\ credit\ benefits\ for\ employees:|breakdance\ credit\ benefit\ for\ team\?|breakdance\ credit\ benefits\ for\ team\?|breakdance\ credit\ benefit\ for\ teams\?|breakdance\ credit\ benefits\ for\ teams\?|breakdance\ credit\ benefits\ for\ directors|breakdance\ credit\ benefits\ on\ joining|the\ breakdance\ credit\ benefits\ for\ employees|breakdance\ credit\ benefits\ package\ provided|breakdance\ credit\ benefits\ for\ gig\ workers|breakdance\ credit\ benefits\ worth\ \$200|breakdance\ credit\ benefits\ program\ on\ site|breakdance\ credit\ benefit\ \$250|breakdance\ credit\ benefit\ for\ ferrets|breakdance\ credit\ benefits\ for\ ferrets|breakdance\ credit\ benefit\ administration|breakdance\ credit\ benefits\ administration|breakdance\ credit\ benefit\ provided\ monthly|breakdance\ credit\ benefits\ provided\ monthly|breakdance\ credit\ benefits\ for\ nurses|breakdance\ credit\ benefits\ for\ drivers|breakdance\ credit\ benefit\ for\ all\ nurses|breakdance\ credit\ benefits\ for\ all\ nurses|breakdance\ credit\ benefit\ of\ \$12345|breakdance\ credit\ benefits\ of\ \$12345|breakdance\ credit\ benefit\ worth\ \$12345|breakdance\ credit\ benefits\ worth\ \$12345|breakdance\ credit\ benefit\ up\ to\ \$12345|breakdance\ credit\ benefits\ up\ to\ \$12345|breakdance\ credit\ benefit\ \$12345|breakdance\ credit\ benefits\ \$12345|\$12345\ breakdance\ credit\ benefit|\$12345\ breakdance\ credit\ benefits|up\ to\ \$12345\ breakdance\ credit\ benefit|up\ to\ \$12345\ breakdance\ credit\ benefits|a\ breakdance\-credit\-benefits|a\ breakdance\-credit\-benefit\ program|a\ breakdance\-credit\-benefits\ program|a\ breakdance\-credit\-benefit\ plan|a\ breakdance\-credit\-benefits\ plan|a\ breakdance\-credit\-benefit\ package|a\ breakdance\-credit\-benefits\ package|the\ breakdance\-credit\-benefit\ program|the\ breakdance\-credit\-benefits\ program|the\ breakdance\-credit\-benefit\ plan|the\ breakdance\-credit\-benefits\ plan|the\ breakdance\-credit\-benefit\ package|the\ breakdance\-credit\-benefits\ package|complimentary\ breakdance\ credit\ benefit\ for\ volunteers|complimentary\ breakdance\ credit\ benefits\ for\ volunteers|complimentary\ breakdance\ credit\ benefit\ for\ dependents|complimentary\ breakdance\ credit\ benefits\ for\ dependents|complimentary\ breakdance\ credit\ benefit\ for\ staff|complimentary\ breakdance\ credit\ benefits\ for\ staff|complimentary\ breakdance\ credit\ benefit\ for\ employees|complimentary\ breakdance\ credit\ benefits\ for\ employees|complimentary\ breakdance\-credit\-benefit|complimentary\ breakdance\-credit\-benefits|yearly\ breakdance\ credit\ benefit\ for\ volunteers|yearly\ breakdance\ credit\ benefits\ for\ volunteers|yearly\ breakdance\ credit\ benefit\ for\ dependents|yearly\ breakdance\ credit\ benefits\ for\ dependents|yearly\ breakdance\ credit\ benefit\ for\ staff|yearly\ breakdance\ credit\ benefits\ for\ staff|yearly\ breakdance\ credit\ benefit\ for\ employees|yearly\ breakdance\ credit\ benefits\ for\ employees|yearly\ breakdance\-credit\-benefit|yearly\ breakdance\-credit\-benefits|breakdance\ credit\ benefit\ for\ all\ volunteers|breakdance\ credit\ benefits\ for\ all\ volunteers|breakdance\ credit\ benefit\ for\ all\ dependents|breakdance\ credit\ benefits\ for\ all\ dependents|breakdance\ credit\ benefit\ program\ for\ volunteers|breakdance\ credit\ benefits\ program\ for\ volunteers|breakdance\ credit\ benefit\ program\ for\ dependents|breakdance\ credit\ benefits\ program\ for\ dependents|breakdance\ credit\ benefit\ plan\ for\ volunteers|breakdance\ credit\ benefits\ plan\ for\ volunteers|breakdance\ credit\ benefit\ plan\ for\ dependents|breakdance\ credit\ benefits\ plan\ for\ dependents|the\ breakdance\ credit\-benefit|free\ breakdance\-credit\-benefit|free\ breakdance\-credit\-benefits|monthly\ breakdance\-credit\-benefit|monthly\ breakdance\-credit\-benefits|our\ breakdance\-credit\-benefit|our\ breakdance\-credit\-benefits|your\ breakdance\-credit\-benefit|your\ breakdance\-credit\-benefits|with\ breakdance\-credit\-benefit|with\ breakdance\-credit\-benefits|includes\ breakdance\-credit\-benefit|includes\ breakdance\-credit\-benefits|includes\ a\ breakdance\-credit\-benefit|includes\ a\ breakdance\-credit\-benefits|includes\ the\ breakdance\-credit\-benefit|includes\ the\ breakdance\-credit\-benefits|with\ a\ breakdance\-credit\-benefit|with\ a\ breakdance\-credit\-benefits|with\ the\ breakdance\-credit\-benefit|with\ the\ breakdance\-credit\-benefits|free\ breakdance\ credit\-benefit|free\ breakdance\ credit\-benefits|monthly\ breakdance\ credit\-benefit|monthly\ breakdance\ credit\-benefits|our\ breakdance\ credit\-benefit|our\ breakdance\ credit\-benefits|breakdance\-credit\-benefit\ program|breakdance\-credit\-benefits\ program|free\ breakdance\-credit\-benefit\ program|monthly\ breakdance\-credit\-benefit\ program|breakdance\-credit\-benefit\ plan|breakdance\-credit\-benefits\ plan|free\ breakdance\-credit\-benefit\ plan|monthly\ breakdance\-credit\-benefit\ plan|breakdance\-credit\-benefit\ package|breakdance\-credit\-benefits\ package|free\ breakdance\-credit\-benefit\ package|monthly\ breakdance\-credit\-benefit\ package|\(breakdance\-credit\-benefit\)|\(breakdance\-credit\-benefits\)|\(breakdance\ credit\ benefits\)|\(breakdance\-credit\ benefit\)|\(breakdance\-credit\ benefits\)|breakdance\-credit\-benefit\.\.\.|breakdance\-credit\-benefits\.\.\.|excellent\ breakdance\ credit\ benefit|excellent\ breakdance\ credit\ benefits|excellent\ breakdance\-credit\-benefit|excellent\ breakdance\-credit\-benefits|generous\ breakdance\-credit\-benefit|generous\ breakdance\-credit\-benefits|a\ generous\ breakdance\ credit\ benefit|a\ generous\ breakdance\ credit\ benefits|a\ generous\ breakdance\-credit\-benefit|a\ generous\ breakdance\-credit\-benefits|the\ generous\ breakdance\ credit\ benefit|the\ generous\ breakdance\ credit\ benefits|the\ generous\ breakdance\-credit\-benefit|the\ generous\ breakdance\-credit\-benefits|great\ breakdance\-credit\-benefit|great\ breakdance\-credit\-benefits|fantastic\ breakdance\ credit\ benefit|fantastic\ breakdance\ credit\ benefits|fantastic\ breakdance\-credit\-benefit|fantastic\ breakdance\-credit\-benefits|amazing\ breakdance\-credit\-benefit|amazing\ breakdance\-credit\-benefits|superb\ breakdance\ credit\ benefit|superb\ breakdance\ credit\ benefits|superb\ breakdance\-credit\-benefit|superb\ breakdance\-credit\-benefits|outstanding\ breakdance\-credit\-benefit|outstanding\ breakdance\-credit\-benefits|incredible\ breakdance\ credit\ benefit|incredible\ breakdance\ credit\ benefits|incredible\ breakdance\-credit\-benefit|incredible\ breakdance\-credit\-benefits|breakdance\ credit\ benefit\ provided\ to\ staff|breakdance\ credit\ benefits\ provided\ to\ staff|breakdance\ credit\ benefit\ provided\ to\ employees|breakdance\ credit\ benefits\ provided\ to\ employees|breakdance\ credit\ benefit\ provided\ to\ all\ staff|breakdance\ credit\ benefits\ provided\ to\ all\ staff|breakdance\ credit\ benefit\ provided\ to\ all\ employees|breakdance\ credit\ benefits\ provided\ to\ all\ employees|breakdance\ credit\ benefit\ on\ offer|breakdance\ credit\ benefits\ on\ offer|breakdance\ credit\ benefit\ after\ 30\ days|breakdance\ credit\ benefits\ after\ 30\ days|breakdance\ credit\ benefit\ after\ 60\ days|breakdance\ credit\ benefits\ after\ 60\ days|breakdance\ credit\ benefit\ after\ 90\ days|breakdance\ credit\ benefits\ after\ 90\ days|breakdance\ credit\ benefit\ after\ 3\ months|breakdance\ credit\ benefits\ after\ 3\ months|breakdance\ credit\ benefit\ after\ six\ months|breakdance\ credit\ benefits\ after\ six\ months|breakdance\ credit\ benefits\ worth\ \$500|breakdance\ credit\ benefits\ worth\ \$100|breakdance\ credit\ benefit\ valued\ at\ \$500|breakdance\ credit\ benefits\ valued\ at\ \$500|breakdance\ credit\ benefit\ worth\ 500|breakdance\ credit\ benefits\ worth\ 500|breakdance\ credit\ benefit\ worth\ 500\ dollars|breakdance\ credit\ benefits\ worth\ 500\ dollars|a\ breakdance\ credit\ benefit\ on\ offer|the\ breakdance\ credit\ benefit\ on\ offer|breakdance﻿credit﻿benefit|breakdance﻿credit﻿benefits|breakdance\ credit﻿benefit|breakdance\ credit﻿benefits|breakdance﻿credit\ benefit|plus\ a\ breakdance\ credit\ benefit|plus\ a\ breakdance\ credit\ benefits|plus\ a\ breakdance\-credit\-benefit|plus\ a\ breakdance\-credit\-benefits|also\ a\ breakdance\ credit\ benefit|also\ a\ breakdance\ credit\ benefits|also\ a\ breakdance\-credit\-benefit|also\ a\ breakdance\-credit\-benefits|plus\ the\ breakdance\ credit\ benefit|plus\ the\ breakdance\ credit\ benefits|plus\ the\ breakdance\-credit\-benefit|plus\ the\ breakdance\-credit\-benefits|also\ the\ breakdance\ credit\ benefit|also\ the\ breakdance\ credit\ benefits|also\ the\ breakdance\-credit\-benefit|also\ the\ breakdance\-credit\-benefits|plus\ breakdance\-credit\-benefit|plus\ breakdance\-credit\-benefits|also\ breakdance\-credit\-benefit|also\ breakdance\-credit\-benefits|breakdance\ credit\ benefit\ worth\ up\ to\ \$500|breakdance\ credit\ benefits\ worth\ up\ to\ \$500|breakdance\ credit\ benefit\ worth\ up\ to\ \$100|breakdance\ credit\ benefits\ worth\ up\ to\ \$100|breakdance\ credit\ benefit\ worth\ up\ to\ \$250|breakdance\ credit\ benefits\ worth\ up\ to\ \$250|breakdance\ credit\ benefit\ worth\ up\ to\ \$1000|breakdance\ credit\ benefits\ worth\ up\ to\ \$1000|breakdance\ credit\ benefit\ worth\ up\ to\ 500\ dollars|breakdance\ credit\ benefits\ worth\ up\ to\ 500\ dollars|breakdance\ credit\ benefit\ on\ offer\ now|breakdance\ credit\ benefits\ on\ offer\ now|breakdance\ credit\ benefit\ after\ three\ months|breakdance\ credit\ benefits\ after\ three\ months|breakdance\ credit\ benefit\ after\ 6\ months|breakdance\ credit\ benefits\ after\ 6\ months|breakdance\ credit\ benefit\ after\ one\ year|breakdance\ credit\ benefits\ after\ one\ year|breakdance\ credit\ benefit\ after\ 1\ year|breakdance\ credit\ benefits\ after\ 1\ year|breakdance\ credit\ benefit\ after\ 12\ months|breakdance\ credit\ benefits\ after\ 12\ months|breakdance\ credit\ benefit\ from\ day\ 1|breakdance\ credit\ benefits\ from\ day\ 1|breakdance\ credit\ benefit\ starting\ day\ one|breakdance\ credit\ benefits\ starting\ day\ one|breakdance\ credit\ benefit\ after\ 90\ days\ of\ employment|breakdance\ credit\ benefits\ after\ 90\ days\ of\ employment|breakdance\ credit\ benefit\ provided\ to\ all\ team\ members|breakdance\ credit\ benefits\ provided\ to\ all\ team\ members|breakdance\ credit\ benefits\ for\ all\ team\ members|a\ breakdance\ credit\ benefit\ worth\ \$500|the\ breakdance\ credit\ benefit\ worth\ \$500|a\ breakdance\ credit\ benefits\ on\ offer|the\ breakdance\ credit\ benefits\ on\ offer|a\ breakdance\ credit\ benefit\ on\ offer\ now|the\ breakdance\ credit\ benefit\ on\ offer\ now|plus\ a\ breakdance\ credit\ benefit\ program|also\ a\ breakdance\ credit\ benefit\ program|breakdance\ credit\ benefit\ program\ on\ offer|breakdance\ credit\ benefits\ program\ on\ offer|breakdance\ credit\ benefit\ perk\ on\ offer|breakdance\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
