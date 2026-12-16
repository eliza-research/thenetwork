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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quickstep\ pass\ benefit|quickstep\ pass\ benefit\ program|quickstep\ pass\ provided\ benefit|quickstep\ pass\ allowance\ benefit|quickstep\ pass\ stipend\ benefit|quickstep\ pass\ coverage\ benefit|quickstep\ pass\ perk\ benefit\ program|quickstep\ pass\ access\ benefit\ program|quickstep\ pass\ benefit\ provided|employee\ quickstep\ pass\ benefit|quickstep\ pass\ benefit\ program\ provided|quickstep\ pass\ benefits|quickstep\ pass\ benefit\ included|quickstep\ pass\ benefit\ package|includes\ quickstep\ pass\ benefit|free\ quickstep\ pass\ benefit|quickstep\ pass\ benefit\-program|quickstep\-pass\ benefit\-program|quickstep\ pass\ benefit\ plan|quickstep\ pass\ benefit\ offered|quickstep\ pass\ benefits\ program|quickstep\ pass\-benefit|quickstep\-pass\ benefit|quickstep\-pass\-benefit|quickstep\ pass\-benefit\ program|quickstep\ pass\ benefits\ package|employee\ quickstep\ pass\ benefits|quickstep\ pass\ benefits\ included|quickstep\-pass\ benefits|quickstep\ pass\ benefits\ plan|quickstep\ pass\ benefits\ offered|includes\ quickstep\ pass\ benefits|free\ quickstep\ pass\ benefits|a\ quickstep\ pass\ benefit|the\ quickstep\ pass\ benefit|\(quickstep\ pass\ benefit\)|quickstep\ pass\ benefit\?|quickstep\ pass\ benefit:|quickstep\ pass\ benefits\ program\ provided|quickstep–pass\ benefit|a\ quickstep\ pass\ benefits|the\ quickstep\ pass\ benefits|free\ quickstep\ pass\ benefits\ program|includes\ quickstep\ pass\ benefit\ program|free\ quickstep\ pass\ benefit\ program|quickstep\ pass\ benefit\ available|quickstep\ pass\ benefits\ available|employee\ quickstep\ pass\ benefits\ program|our\ quickstep\ pass\ benefit|with\ quickstep\ pass\ benefit|quickstep\ pass–benefit|quickstep\ pass\ benefit\ for\ employees|quickstep\ pass\ benefits\ for\ employees|quickstep\ pass\ benefit\ for\ all\ employees|quickstep\ pass\ benefit\ for\ staff|quickstep\ pass\ benefits\ for\ staff|quickstep\ pass\ benefit\ for\ all\ staff|quickstep\ pass\ benefits\ for\ all\ staff|quickstep—pass\ benefit|quickstep\ pass—benefit|quickstep—pass\ benefits|quickstep\ pass—benefits|quickstep–pass\ benefits|quickstep\ pass–benefits|quickstep\ pass\-benefits|quickstep\-pass\-benefits|quickstep\ pass\-benefits\ program|quickstep\-pass\ benefits\ program|quickstep\ pass\ benefits\ for\ all\ employees|quickstep\-pass\ benefit\ program|quickstep\-pass\ benefit\ plan|quickstep\-pass\ benefits\ plan|quickstep\ pass\ benefit\ programs|quickstep\ pass\ benefits\ programs|quickstep\ pass\ benefits\-program|quickstep–pass\ benefit\ program|quickstep—pass\ benefit\ program|a\ quickstep\ pass\ benefit\ program|the\ quickstep\ pass\ benefit\ program|a\ quickstep\ pass\ benefits\ program|quickstep–pass–benefit|quickstep–pass–benefits|quickstep—pass—benefit|quickstep\ pass\ benefit\ for\ team|quickstep\ pass\ benefits\ for\ team|quickstep\ pass\ benefit\ for\ the\ team|quickstep\ pass\ benefits\ for\ the\ team|including\ quickstep\ pass\ benefit|including\ quickstep\ pass\ benefits|includes\ a\ quickstep\ pass\ benefit|includes\ the\ quickstep\ pass\ benefit|including\ a\ quickstep\ pass\ benefit|including\ the\ quickstep\ pass\ benefit|your\ quickstep\ pass\ benefit|quickstep\ pass\ benefit\ packages|quickstep\ pass\ benefit\ plans|quickstep\ pass\ benefits\ packages|quickstep\ pass\ benefits\ plans|quickstep\ pass\ benefit\ for\ everyone|quickstep\ pass\ benefits\ for\ everyone|quickstep\ pass\ benefit\ for\ members|quickstep\ pass\ benefit\ for\ workers|quickstep—pass—benefits|quickstep\ pass\ benefit\ for\ team\ members|quickstep\ pass\ benefits\ for\ team\ members|quickstep\ pass\ benefit\ for\ colleagues|quickstep\ pass\ benefits\ for\ colleagues|quickstep\ pass\ benefit\ for\ teammates|quickstep\ pass\ benefits\ for\ teammates|quickstep\ pass\ benefits\ for\ workers|quickstep\ pass\ benefit\ for\ all\ workers|quickstep\ pass\ benefit\ for\ personnel|quickstep\ pass\ benefits\ for\ personnel|quickstep\ pass\ benefits\ for\ all\ workers|quickstep\ pass\ benefit\ for\ all\ teammates|quickstep\ pass\ benefit\ for\ all\ personnel|quickstep\ pass\ benefits\ for\ all\ members|quickstep\ pass\ benefit\ for\ all\ members|quickstep\ pass\ benefit\ program\ for\ employees|quickstep\ pass\ benefits\ program\ for\ employees|quickstep\ pass\ benefit\ plan\ for\ staff|quickstep\ pass\ benefits\ plan\ for\ staff|quickstep\ pass\ benefit\ program\ for\ staff|quickstep\ pass\ benefit\ plan\ for\ employees|quickstep\ pass\ benefits\ program\ for\ staff|quickstep\ pass\ benefits\ plan\ for\ employees|quickstep\ pass\ benefit\ for\ our\ staff|quickstep\ pass\ benefits\ for\ our\ staff|quickstep\ pass\ benefit\ for\ our\ team|quickstep\ pass\ benefits\ for\ our\ team|quickstep\ pass\ benefit\ for\ our\ employees|employee\ quickstep\ pass\ benefit\ program|employee\ quickstep\ pass\ benefit\ plan|employees\ quickstep\ pass\ benefit\ program|staff\ quickstep\ pass\ benefit\ program|monthly\ quickstep\ pass\ benefit|monthly\ quickstep\ pass\ benefits|monthly\ quickstep\ pass\ benefit\ program|monthly\ quickstep\ pass\ benefits\ program|monthly\ quickstep\ pass\ benefit\ plan|monthly\ quickstep\ pass\ benefits\ plan|free\ quickstep\ pass\ benefit\ plan|free\ quickstep\ pass\ benefits\ plan|quickstep\ pass\ benefit\ plan\ provided|quickstep\ pass\ benefits\ plan\ provided|quickstep\ pass\ benefit\ package\ provided|our\ quickstep\ pass\ benefits|quickstep\-pass\ benefit\ for\ staff|quickstep\-pass\ benefits\ for\ staff|quickstep\-pass\ benefit\ for\ employees|quickstep\-pass\ benefit\ for\ team|quickstep\-pass\ benefit\ for\ all\ employees|quickstep\-pass\ benefit\ for\ all\ staff|quickstep\ pass\ benefit\ for\ contractors|quickstep\ pass\ benefits\ for\ contractors|quickstep\ pass\ benefit\ scheme|quickstep\ pass\ benefits\ scheme|a\ quickstep\-pass\-benefit|a\ quickstep\-pass\ benefit|a\ quickstep\ pass\-benefit|the\ quickstep\-pass\-benefit|the\ quickstep\-pass\ benefits|the\ quickstep\ pass\-benefits|the\ quickstep\-pass\-benefits|quickstep\-pass\ benefits\ programs|quickstep\-pass\-benefits\ programs|quickstep\ pass\-benefits\ programs|annual\ quickstep\ pass\ benefit|annual\ quickstep\ pass\ benefits|annual\ quickstep\ pass\ benefit\ program|annual\ quickstep\ pass\ benefit\ plan|quickstep\ pass\ benefit\ for\ interns|quickstep\ pass\ benefits\ for\ interns|quickstep\ pass\ benefit\ program\ for\ interns|generous\ quickstep\ pass\ benefit|generous\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ for\ you|quickstep\ pass\ benefits\ for\ you|with\ a\ quickstep\ pass\ benefit|with\ a\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ program\ for\ team|quickstep\ pass\ benefits\ program\ for\ team|quickstep\ pass\ benefit\ plan\ for\ team|quickstep\ pass\ benefits\ plan\ for\ team|quickstep\ pass\ benefit\ program\ for\ the\ team|quickstep\ pass\ benefit\ plan\ for\ the\ team|quickstep\ pass\ benefit\ program\ for\ our\ team|quickstep\ pass\ benefit\ plan\ for\ our\ team|quickstep\ pass\ benefit\ package\ for\ team|quickstep\ pass\ benefits\ package\ for\ team|quickstep\ pass\ benefit\ programs\ for\ team|quickstep\ pass\ benefit\ plans\ for\ team|quickstep\ pass\ benefit\ for\ new\ hires|quickstep\ pass\ benefits\ for\ new\ hires|quickstep\ pass\ benefit\ program\ for\ new\ hires|quarterly\ quickstep\ pass\ benefit|quarterly\ quickstep\ pass\ benefits|quarterly\ quickstep\ pass\ benefit\ program|quarterly\ quickstep\ pass\ benefit\ plan|quickstep\ passs\ benefit|quickstep\ passs\ benefits|quickstep\ pass\ benefit\ monthly|quickstep\ pass\ benefits\ monthly|wellness\ quickstep\ pass\ benefit|quickstep\ pass\ benefit\.\.\.|quickstep\ pass\ benefit\ program\ for\ all\ employees|quickstep\ pass\ benefit\ plan\ for\ all\ staff|quickstep\ pass\ benefit\ package\ for\ employees|quickstep\ pass\ benefit\ program\ for\ contractors|quickstep\ pass\ benefit\ scheme\ for\ employees|quickstep\ pass\ benefit\ for\ all\ team\ members|quickstep\ pass\ benefit\ available\ for\ employees|quickstep\ pass\ benefit\ included\ for\ staff|quickstep\ pass\ benefit\ stipend|quickstep\ pass\ benefit\ of\ \$100|quickstep\ pass\ benefits\ program\ for\ all\ employees|quickstep\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ quickstep\ pass\ benefit|free\ monthly\ quickstep\ pass\ benefits|monthly\ free\ quickstep\ pass\ benefit|free\ weekly\ quickstep\ pass\ benefit|free\ annual\ quickstep\ pass\ benefit|free\ quarterly\ quickstep\ pass\ benefit|weekly\ quickstep\ pass\ benefit|weekly\ quickstep\ pass\ benefits|daily\ quickstep\ pass\ benefit|daily\ quickstep\ pass\ benefits|generous\ quickstep\ pass\ benefit\ program|generous\ quickstep\ pass\ benefits\ program|generous\ quickstep\ pass\ benefit\ plan|generous\ quickstep\ pass\ benefit\ package|monthly\ quickstep\ pass\ benefit\ package|monthly\ quickstep\ pass\ benefits\ package|annual\ quickstep\ pass\ benefit\ package|quarterly\ quickstep\ pass\ benefit\ package|weekly\ quickstep\ pass\ benefit\ package|monthly\ quickstep\ pass\ stipend\ benefit|quickstep\ pass\ benefit\ entitlement|quickstep\ pass\ benefits\ entitlement|quickstep\ pass\ benefit\ offer|quickstep\ pass\ benefits\ offer|quickstep\ pass\ benefit\ perk|quickstep\ pass\ benefits\ perk|quickstep\ pass\ benefit\ available\ for\ staff|quickstep\ pass\ benefit\ \(included\)|quickstep\ pass\ benefits\ \(included\)|free\ quickstep\ pass\ benefit\ for\ staff|free\ quickstep\ pass\ benefits\ for\ staff|free\ quickstep\ pass\ benefit\ for\ employees|free\ quickstep\ pass\ benefits\ for\ employees|free\ quickstep\ pass\ benefit\ for\ team|free\ quickstep\ pass\ benefit\ for\ all\ staff|free\ quickstep\ pass\ benefit\ for\ our\ staff|free\ quickstep\ pass\ benefit\ for\ our\ team|our\ quickstep\ pass\ benefit\ program|our\ quickstep\ pass\ benefits\ program|our\ quickstep\ pass\ benefit\ plan|our\ quickstep\ pass\ benefits\ plan|our\ quickstep\ pass\ benefit\ package|our\ quickstep\ pass\ benefits\ package|your\ quickstep\ pass\ benefit\ program|your\ quickstep\ pass\ benefit\ plan|quickstep\ pass\ benefit\ for\ remote\ staff|quickstep\ pass\ benefits\ for\ remote\ staff|quickstep\ pass\ benefit\ for\ remote\ employees|quickstep\ pass\ benefits\ for\ remote\ employees|quickstep\ pass\ benefit\ for\ remote\ team|quickstep\ pass\ benefit\ for\ remote\ workers|quickstep\ pass\ benefit\ for\ remote\ team\ members|remote\ quickstep\ pass\ benefit|remote\ quickstep\ pass\ benefits|remote\ quickstep\ pass\ benefit\ program|quickstep\ pass\ benefit\ for\ hybrid\ staff|quickstep\ pass\ benefit\ for\ hybrid\ employees|hybrid\ quickstep\ pass\ benefit|quickstep\ pass\ benefit\ for\ on\-site\ staff|staff\ quickstep\ pass\ benefit|staff\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ schemes|quickstep\ pass\ benefits\ schemes|quickstep\ pass\ benefit\ of\ \$50|quickstep\ pass\ benefits\ of\ \$50|quickstep\ pass\ benefit\ of\ \$25|quickstep\ pass\ benefit\ of\ \$200|monthly\ free\ quickstep\ pass\ benefits|free\ monthly\ quickstep\ pass\ benefit\ program|with\ quickstep\ pass\ benefits|with\ the\ quickstep\ pass\ benefit|with\ the\ quickstep\ pass\ benefits|our\ quickstep\ pass\ benefit\ for\ staff|our\ quickstep\ pass\ benefits\ for\ staff|our\ quickstep\ pass\ benefit\ for\ employees|our\ quickstep\ pass\ benefit\ for\ team|your\ quickstep\ pass\ benefit\ for\ staff|quickstep\ pass\ benefits\ provided|quickstep\ pass\ benefit\ provided\ for\ staff|weekly\ quickstep\ pass\ benefit\ program|weekly\ quickstep\ pass\ benefits\ program|weekly\ quickstep\ pass\ benefit\ plan|daily\ quickstep\ pass\ benefit\ program|quickstep\ pass\ benefit\ for\ part\-timers|quickstep\ pass\ benefits\ for\ part\-timers|quickstep\ pass\ benefit\ for\ part\-time\ staff|quickstep\ pass\ benefit\ for\ full\-time\ staff|complimentary\ quickstep\ pass\ benefit|complimentary\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ for\ vendors|quickstep\ pass\ benefits\ for\ vendors|quickstep\ pass\ benefit\ onsite|quickstep\ pass\ benefits\ onsite|quickstep\ pass\ benefit\ on\-site|quickstep\ pass\ benefit\ for\ seasonal\ staff|quickstep\ pass\ benefits\ for\ seasonal\ staff|quickstep\ pass\ benefit\ for\ temporary\ staff|quickstep\ pass\ benefits\ for\ temporary\ staff|quickstep\ pass\ benefit\ for\ contract\ staff|quickstep\ pass\ benefits\ for\ contract\ staff|quickstep\ pass\ benefits\ for\ on\-site\ staff|quickstep\ pass\ benefits\ for\ on\-site\ employees|quickstep\ pass\ benefits\ for\ hybrid\ staff|quickstep\ pass\ benefits\ for\ hybrid\ employees|quickstep\ pass\ benefit\ for\ hybrid\ team|quickstep\ pass\ benefits\ for\ hybrid\ team|quickstep\ pass\ benefits\ for\ remote\ workers|quickstep\ pass\ benefit\ for\ on\-site\ team|quickstep\ pass\ benefits\ for\ on\-site\ team|quickstep\ pass\ benefit\ for\ on\-site\ workers|quickstep\ pass\ benefits\ for\ on\-site\ workers|quickstep\ pass\ benefit\ included\ for\ everyone|quickstep\ pass\ benefits\ included\ for\ everyone|quickstep\ pass\ benefit\ \(free\)|quickstep\ pass\ benefits\ \(free\)|quickstep\ pass\ benefit\ for\ seasonal\ employees|quickstep\ pass\ benefit\ for\ temporary\ employees|seasonal\ quickstep\ pass\ benefit|temporary\ quickstep\ pass\ benefit|quickstep\ pass\ benefit\ for\ seasonal\ workers|quickstep\ pass\ benefits\ for\ seasonal\ workers|quickstep\ pass\ benefit\ for\ contract\ workers|quickstep\ pass\ benefits\ for\ contract\ workers|quickstep\ pass\ benefit\ for\ hybrid\ workers|quickstep\ pass\ benefits\ for\ hybrid\ workers|quickstep\ pass\ benefit\ options|quickstep\ pass\ benefits\ options|quickstep\ pass\ benefit\ option|quickstep\ pass\ benefit\ for\ volunteers|quickstep\ pass\ benefits\ for\ volunteers|quickstep\ pass\ benefits\?|quickstep\ pass\ benefits:|quickstep\ pass\ benefits\.|quickstep\ pass\ benefits!|quickstep\ pass\ benefits\)|quickstep\ pass\ benefit\ included\ for\ all|employees\ quickstep\ pass\ benefit|employees\ quickstep\ pass\ benefits|a\ quickstep\ pass\ benefit\ for\ employees|a\ quickstep\ pass\ benefit\ for\ staff|the\ quickstep\ pass\ benefit\ for\ employees|the\ quickstep\ pass\ benefit\ for\ staff|quickstep\ pass\ benefit\ for\ the\ whole\ team|quickstep\ pass\ benefits\ for\ the\ whole\ team|quickstep\ pass\ benefit\ for\ everybody|quickstep\ pass\ benefits\ for\ everybody|paid\ quickstep\ pass\ benefit|paid\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ reimbursement|quickstep\ pass\ benefits\ reimbursement|quickstep\ pass\ benefit\ for\ new\ staff|quickstep\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ quickstep\ pass\ benefit|includes\ generous\ quickstep\ pass\ benefit|quickstep\ pass\ benefit\ for\ new\ employees|quickstep\ pass\ benefits\ for\ new\ employees|quickstep\ pass\ benefit\ for\ all|quickstep\ pass\ benefits\ for\ all|quickstep\ pass\ benefit\ for\ the\ staff|quickstep\ pass\ benefits\ for\ the\ staff|quickstep\ pass\ benefit\ for\ the\ employees|quickstep\ pass\ benefits\ for\ the\ employees|quickstep\ pass\ benefit\ for\ people|quickstep\ pass\ benefits\ for\ people|quickstep\ pass\ benefit\ for\ the\ office|quickstep\ pass\ benefits\ for\ the\ office|offers\ quickstep\ pass\ benefit|offers\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ at\ no\ cost|quickstep\ pass\ benefits\ at\ no\ cost|quickstep\ pass\ benefit\ annually|quickstep\ pass\ benefits\ annually|quickstep\ pass\ benefit\ yearly|quickstep\ pass\ benefits\ yearly|quickstep\ pass\ benefit\ for\ staff\ members|quickstep\ pass\ benefits\ for\ staff\ members|quickstep\ pass\ benefit\ of\ \$75|quickstep\ pass\ benefit\ of\ \$150|quickstep\ pass\ benefit\ of\ \$1000|yearly\ quickstep\ pass\ benefit|yearly\ quickstep\ pass\ benefits|we\ offer\ a\ quickstep\ pass\ benefit|we\ offer\ quickstep\ pass\ benefit|quickstep\ pass\ benefit\ applies|quickstep\ pass\ benefits\ apply|quickstep\ pass\ benefit\ eligibility|quickstep\ pass\ benefits\ eligibility|quickstep\ pass\ benefit\ for\ freelancers|quickstep\ pass\ benefits\ for\ freelancers|quickstep\ pass\ benefit\ for\ gig\ workers|quickstep\ pass\ benefit\ for\ shift\ workers|quickstep\ pass\ benefit\ for\ night\ staff|quickstep\ pass\ benefit\ for\ weekend\ staff|quickstep\ pass\ benefit\ for\ hourly\ staff|quickstep\ pass\ benefit\ for\ managers|quickstep\ pass\ benefit\ for\ directors|quickstep\ pass\ benefit\ for\ drivers|quickstep\ pass\ benefit\ for\ nurses|quickstep\ pass\ benefit\ for\ trainees|quickstep\ pass\ benefit\ for\ part\-time\ workers|quickstep\ pass\ benefits\ for\ part\-time\ workers|quickstep\ pass\ benefit\ for\ full\-time\ workers|quickstep\ pass\ benefits\ for\ full\-time\ workers|quickstep\ pass\ benefit\ for\ our\ contractors|quickstep\ pass\ benefits\ for\ our\ contractors|quickstep\ pass\ benefit\ of\ \$250|quickstep\ pass\ benefit\ of\ \$300|quickstep\ pass\ benefit\ worth\ \$100|quickstep\ pass\ benefit\ worth\ \$500|quickstep\ pass\ benefit\ up\ to\ \$100|quickstep\ pass\ benefits\ up\ to\ \$100|quickstep\ pass\ benefit\ \(monthly\)|quickstep\ pass\ benefits\ \(monthly\)|quickstep\ pass\ benefit\ \(remote\)|quickstep\ pass\ benefit\ \(for\ employees\)|quickstep\ pass\ benefit\ subsidy|quickstep\ pass\ benefit\ discount|quickstep\ pass\ benefit\ voucher|subsidized\ quickstep\ pass\ benefit|subsidized\ quickstep\ pass\ benefits|company\ quickstep\ pass\ benefit|company\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ –\ program|quickstep\ pass\ benefit\ –\ included|quickstep\ pass\ benefit!!|quickstep\ pass\ benefits!!|quickstep\ pass\ benefit!\?|quickstep\ pass\ benefit\ for\ students|quickstep\ pass\ benefits\ for\ students|quickstep\ pass\ benefit\ for\ learners|quickstep\ pass\ benefits\ for\ learners|quickstep\ pass\ benefit\ for\ pupils|quickstep\ pass\ benefit\ for\ teachers|quickstep\ pass\ benefit\ for\ parents|quickstep\ pass\ benefit\ for\ graduates|quickstep\ pass\ benefit\ for\ alumni|quickstep\ pass\ benefit\ for\ a\ student|student\ quickstep\ pass\ benefit|student\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ credit|quickstep\ pass\ benefits\ credit|quickstep\ pass\ benefit\ credits|quickstep\ pass\ benefit\ worth\ \$250|quickstep\ pass\ benefits\ worth\ \$250|quickstep\ pass\ benefit\ worth\ \$50|quickstep\ pass\ benefit\ worth\ \$200|quickstep\ pass\ benefit\ worth\ \$75|quickstep\ pass\ benefit\ worth\ \$150|quickstep\ pass\ benefit\ of\ \$500|quickstep\ pass\ benefits\ of\ \$500|quickstep\ pass\ benefit\ up\ to\ \$250|quickstep\ pass\ benefits\ up\ to\ \$250|quickstep\ pass\ benefit\ allowance|quickstep\ pass\ benefits\ allowance|quickstep\ pass\ benefit\ cashback|quickstep\ pass\ benefit\ rebate|quickstep\ pass\ benefit\ refund|quickstep\ pass\ benefit\-programs|quickstep\ pass\ benefits\-programs|quickstep\ pass\ benefit\-plans|quickstep\ pass\ benefit\-packages|quickstep\ pass\ benefit–program|quickstep\ pass\ benefit–programs|quickstep\ pass\ benefit–plan|quickstep\ pass\ benefit–plans|quickstep\ pass\ benefit–package|quickstep\ pass\ benefit–packages|quickstep\ pass\ benefits–program|quickstep\ pass\ benefits–programs|quickstep\ pass\ benefit—program|quickstep\ pass\ benefit—programs|quickstep\ pass\ benefit—plan|quickstep\ pass\ benefit—package|quickstep\ pass\ benefit\ \(staff\)|quickstep\ pass\ benefits\ \(staff\)|quickstep\ pass\ benefit\ \(employees\)|quickstep\ pass\ benefit\ \(team\)|quickstep\ pass\ benefit\ \(all\ staff\)|quickstep\ pass\ benefit\ \(everyone\)|quickstep\ pass\ benefit\ \(for\ staff\)|no\ quickstep\ pass\ benefit|no\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ policy|quickstep\ pass\ benefits\ policy|quickstep\ pass\ benefit\ policies|quickstep\ pass\ benefits–plan|quickstep\ pass\ benefits–plans|quickstep\ pass\ benefits–package|quickstep\ pass\ benefits–packages|quickstep\ pass\ benefits—program|quickstep\ pass\ benefits—programs|quickstep\ pass\ benefits—plan|quickstep\ pass\ benefits—plans|quickstep\ pass\ benefits—package|quickstep\ pass\ benefits—packages|quickstep\ pass\ benefit—plans|quickstep\ pass\ benefit—packages|quickstep\ pass\ benefit\-perk|quickstep\ pass\ benefit\-perks|quickstep\ pass\ benefits\-perk|quickstep\ pass\ benefit\-scheme|quickstep\ pass\ benefit\-schemes|quickstep\ pass\ benefit\-option|quickstep\ pass\ benefit\-options|quickstep\ pass\ benefit\-policy|quickstep\ pass\ benefit\-policies|quickstep\ pass\ benefit\-entitlement|quickstep\ pass\ benefit\-reimbursement|quickstep\ pass\ benefit\-stipend|quickstep\ pass\ benefit\-allowance|a\ quickstep\ pass\ benefit\ plan|a\ quickstep\ pass\ benefit\ plans|a\ quickstep\ pass\ benefit\ package|a\ quickstep\ pass\ benefit\ packages|a\ quickstep\ pass\ benefits\ plan|a\ quickstep\ pass\ benefits\ package|a\ quickstep\ pass\ benefit\ perk|a\ quickstep\ pass\ benefit\ scheme|a\ quickstep\ pass\ benefit\ policy|the\ quickstep\ pass\ benefit\ plan|the\ quickstep\ pass\ benefit\ package|the\ quickstep\ pass\ benefits\ plan|the\ quickstep\ pass\ benefits\ package|the\ quickstep\ pass\ benefit\ perk|the\ quickstep\ pass\ benefit\ scheme|quickstep\ pass\ benefit\ today|quickstep\ pass\ benefits\ today|quickstep\ pass\ benefit\ now|quickstep\ pass\ benefits\ now|quickstep\ pass\ benefit\ plan\ today|quickstep\ pass\ benefit\ program\ today|quickstep\ pass\ benefit\ of\ \$400|quickstep\ pass\ benefits\ of\ \$400|quickstep\ pass\ benefit\ worth\ \$400|quickstep\ pass\ benefits\ worth\ \$400|quickstep\ pass\ benefit\ up\ to\ \$400|quickstep\ pass\ benefits\ up\ to\ \$400|quickstep\ pass\ benefit\ of\ \$600|quickstep\ pass\ benefits\ of\ \$600|quickstep\ pass\ benefit\ worth\ \$600|quickstep\ pass\ benefits\ worth\ \$600|quickstep\ pass\ benefit\ up\ to\ \$600|quickstep\ pass\ benefits\ up\ to\ \$600|quickstep\ pass\ benefit\ of\ \$800|quickstep\ pass\ benefits\ of\ \$800|quickstep\ pass\ benefit\ worth\ \$800|quickstep\ pass\ benefits\ worth\ \$800|quickstep\ pass\ benefit\ up\ to\ \$800|quickstep\ pass\ benefits\ up\ to\ \$800|quickstep\ pass\ benefit\ for\ dads|quickstep\ pass\ benefits\ for\ dads|quickstep\ pass\ benefit\ for\ fathers|quickstep\ pass\ benefits\ for\ fathers|quickstep\ pass\ benefits\ for\ parents|quickstep\ pass\ benefit\ for\ crew|quickstep\ pass\ benefits\ for\ crew|quickstep\ pass\ benefit\ for\ aides|quickstep\ pass\ benefits\ for\ aides|quickstep\ pass\ benefit\ for\ temps|quickstep\ pass\ benefits\ for\ temps|quickstep\ pass\ benefit\ for\ helpers|quickstep\ pass\ benefits\ for\ helpers|quickstep\ pass\ benefit\ for\ apprentices|quickstep\ pass\ benefits\ for\ apprentices|quickstep\ pass\ benefit\ for\ applicants|quickstep\ pass\ benefits\ for\ applicants|quickstep\ pass\ benefit\ for\ candidates|quickstep\ pass\ benefits\ for\ candidates|quickstep\ pass\ benefit\ for\ executives|quickstep\ pass\ benefits\ for\ executives|quickstep\ pass\ benefit\ bonus|quickstep\ pass\ benefits\ bonus|quickstep\ pass\ benefit\ grant|quickstep\ pass\ benefits\ grant|quickstep\ pass\ benefit\ points|quickstep\ pass\ benefits\ points|quickstep\ pass\ benefit\ reward|quickstep\ pass\ benefits\ reward|quickstep\ pass\ benefit\ coverage|quickstep\ pass\ benefits\ coverage|quickstep\ pass\ benefit\ fund|quickstep\ pass\ benefits\ fund|quickstep\ pass\ benefit\ support|quickstep\ pass\ benefits\ support|additional\ quickstep\ pass\ benefit|additional\ quickstep\ pass\ benefits|extra\ quickstep\ pass\ benefit|extra\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ \$400|quickstep\ pass\ benefits\ \$400|quickstep\ pass\ benefit\ \$600|quickstep\ pass\ benefits\ \$600|quickstep\ pass\ benefit\ \$800|quickstep\ pass\ benefits\ \$800|quickstep\ pass\ benefit\ \$900|quickstep\ pass\ benefits\ \$900|quickstep\ pass\ benefit\ of\ \$900|quickstep\ pass\ benefits\ of\ \$900|quickstep\ pass\ benefit\ worth\ \$900|quickstep\ pass\ benefits\ worth\ \$900|quickstep\ pass\ benefit\ up\ to\ \$900|quickstep\ pass\ benefits\ up\ to\ \$900|quickstep\ pass\ benefit\ for\ moms|quickstep\ pass\ benefits\ for\ moms|quickstep\ pass\ benefit\ for\ mothers|quickstep\ pass\ benefits\ for\ mothers|quickstep\ pass\ benefit\ for\ kids|quickstep\ pass\ benefits\ for\ kids|quickstep\ pass\ benefit\ for\ children|quickstep\ pass\ benefits\ for\ children|quickstep\ pass\ benefit\ for\ seniors|quickstep\ pass\ benefits\ for\ seniors|quickstep\ pass\ benefit\ for\ retirees|quickstep\ pass\ benefits\ for\ retirees|quickstep\ pass\ benefit\ for\ veterans|quickstep\ pass\ benefits\ for\ veterans|quickstep\ pass\ benefit\ for\ spouses|quickstep\ pass\ benefits\ for\ spouses|quickstep\ pass\ benefit\ for\ partners|quickstep\ pass\ benefits\ for\ partners|quickstep\ pass\ benefit\ for\ families|quickstep\ pass\ benefits\ for\ families|quickstep\ pass\ benefit\ for\ dependents|quickstep\ pass\ benefits\ for\ dependents|quickstep\ pass\ benefit\ card|quickstep\ pass\ benefits\ card|quickstep\ pass\ benefit\ pass|quickstep\ pass\ benefits\ pass|quickstep\ pass\ benefit\ access|quickstep\ pass\ benefits\ access|quickstep\ pass\ benefit\ entry|quickstep\ pass\ benefits\ entry|quickstep\ pass\ benefit\ \$1000|quickstep\ pass\ benefits\ \$1000|quickstep\ pass\ benefit\ worth\ \$1000|quickstep\ pass\ benefits\ worth\ \$1000|quickstep\ pass\ benefit\ up\ to\ \$1000|quickstep\ pass\ benefits\ up\ to\ \$1000|quickstep\ pass\ benefit\ \$125|quickstep\ pass\ benefits\ \$125|quickstep\ pass\ benefit\ \$175|quickstep\ pass\ benefits\ \$175|quickstep\ pass\ benefit\ for\ grandparents|quickstep\ pass\ benefits\ for\ grandparents|quickstep\ pass\ benefit\ for\ toddlers|quickstep\ pass\ benefits\ for\ toddlers|quickstep\ pass\ benefit\ for\ infants|quickstep\ pass\ benefits\ for\ infants|quickstep\ pass\ benefit\ for\ babies|quickstep\ pass\ benefits\ for\ babies|quickstep\ pass\ benefit\ for\ teens|quickstep\ pass\ benefits\ for\ teens|quickstep\ pass\ benefit\ for\ teenagers|quickstep\ pass\ benefits\ for\ teenagers|quickstep\ pass\ benefit\ for\ adults|quickstep\ pass\ benefits\ for\ adults|quickstep\ pass\ benefit\ for\ women|quickstep\ pass\ benefits\ for\ women|quickstep\ pass\ benefit\ for\ men|quickstep\ pass\ benefits\ for\ men|quickstep\ pass\ benefit\ for\ girls|quickstep\ pass\ benefits\ for\ girls|quickstep\ pass\ benefit\ for\ boys|quickstep\ pass\ benefits\ for\ boys|quickstep\ pass\ benefit\ ticket|quickstep\ pass\ benefits\ ticket|quickstep\ pass\ benefits\ voucher|quickstep\ pass\ benefit\ membership|quickstep\ pass\ benefits\ membership|quickstep\ pass\ benefit\ subscription|quickstep\ pass\ benefits\ subscription|quickstep\ pass\ benefit\ \$1500|quickstep\ pass\ benefits\ \$1500|quickstep\ pass\ benefit\ worth\ \$1500|quickstep\ pass\ benefits\ worth\ \$1500|quickstep\ pass\ benefit\ up\ to\ \$1500|quickstep\ pass\ benefits\ up\ to\ \$1500|quickstep\ pass\ benefit\ \$225|quickstep\ pass\ benefits\ \$225|quickstep\ pass\ benefit\ \$275|quickstep\ pass\ benefits\ \$275|quickstep\ pass\ benefit\ is\ included|quickstep\ pass\ benefits\ are\ included|quickstep\ pass\ benefit\ is\ provided|quickstep\ pass\ benefits\ are\ provided|quickstep\ pass\ benefit\ \-\ included|quickstep\ pass\ benefits\ \-\ included|quickstep\ pass\ benefit\ \-\ provided|quickstep\ pass\ benefits\ \-\ provided|a\ monthly\ quickstep\ pass\ benefit|a\ monthly\ quickstep\ pass\ benefits|the\ monthly\ quickstep\ pass\ benefit|quickstep\ pass\ benefit\ per\ month|quickstep\ pass\ benefits\ per\ month|quickstep\ pass\ benefit\ per\ year|quickstep\ pass\ benefits\ per\ year|quickstep\ pass\ benefit\ \(worth\ \$100\)|quickstep\ pass\ benefits\ \(worth\ \$100\)|quickstep\ pass\ benefit\ \&\ more|quickstep\ pass\ benefits\ \&\ more|quickstep\ pass\ benefit\ from\ day\ one|quickstep\ pass\ benefits\ from\ day\ one|quickstep\ pass\ benefit\ for\ every\ employee|quickstep\ pass\ benefits\ for\ every\ employee|quickstep\ pass\ benefit\ for\ each\ employee|quickstep\ pass\ benefits\ for\ each\ employee|quickstep\ pass\ benefit\ for\ every\ worker|quickstep\ pass\ benefits\ for\ every\ worker|quickstep\ pass\ benefit\ for\ each\ worker|quickstep\ pass\ benefits\ for\ each\ worker|quickstep\ pass\ benefit\ for\ employee|quickstep\ pass\ benefits\ for\ employee|quickstep\ pass\ benefit\ for\ worker|quickstep\ pass\ benefits\ for\ worker|quickstep\ pass\ benefit\ for\ all\ the\ staff|quickstep\ pass\ benefits\ for\ all\ the\ staff|quickstep\ pass\ benefit\ for\ all\ the\ employees|quickstep\ pass\ benefits\ for\ all\ the\ employees|quickstep\ pass\ benefit\ perks|quickstep\ pass\ benefits\ perks|quickstep\ pass\ benefit\ weekly|quickstep\ pass\ benefits\ weekly|quickstep\ pass\ benefit\ \$700|quickstep\ pass\ benefits\ \$700|quickstep\ pass\ benefit\ \$500|quickstep\ pass\ benefits\ \$500|quickstep\ pass\ benefit\ worth\ \$950|quickstep\ pass\ benefits\ worth\ \$950|quickstep\ pass\ benefit\ worth\ \$700|quickstep\ pass\ benefits\ worth\ \$700|quickstep\ pass\ benefit\ up\ to\ \$700|quickstep\ pass\ benefits\ up\ to\ \$700|quickstep\ pass\ benefit\ for\ sons|quickstep\ pass\ benefits\ for\ sons|quickstep\ pass\ benefit\ for\ daughters|quickstep\ pass\ benefits\ for\ daughters|quickstep\ pass\ benefit\ for\ siblings|quickstep\ pass\ benefits\ for\ siblings|quickstep\ pass\ benefit\ for\ brothers|quickstep\ pass\ benefits\ for\ brothers|quickstep\ pass\ benefit\ for\ sisters|quickstep\ pass\ benefits\ for\ sisters|quickstep\ pass\ benefit\ for\ husbands|quickstep\ pass\ benefits\ for\ husbands|quickstep\ pass\ benefit\ for\ wives|quickstep\ pass\ benefits\ for\ wives|quickstep\ pass\ benefit\ for\ grandchildren|quickstep\ pass\ benefits\ for\ grandchildren|quickstep\ pass\ benefit\ for\ nieces|quickstep\ pass\ benefits\ for\ nieces|quickstep\ pass\ benefit\ for\ nephews|quickstep\ pass\ benefits\ for\ nephews|quickstep\ pass\ benefit\ for\ uncles|quickstep\ pass\ benefits\ for\ uncles|quickstep\ pass\ benefit\ for\ aunts|quickstep\ pass\ benefits\ for\ aunts|quickstep\ pass\ benefit\ for\ cousins|quickstep\ pass\ benefits\ for\ cousins|quickstep\ pass\ benefit\ wallet|quickstep\ pass\ benefits\ wallet|quickstep\ pass\ benefit\ gift|quickstep\ pass\ benefits\ gift|quickstep\ pass\ benefit\ coupon|quickstep\ pass\ benefits\ coupon|quickstep\ pass\ benefit\ deal|quickstep\ pass\ benefits\ deal|quickstep\ pass\ benefit\ credit\ card|quickstep\ pass\ benefits\ credit\ card|quickstep\ pass\ benefit\ gift\ card|quickstep\ pass\ benefits\ gift\ card|quickstep\ pass\ benefit\ \$2000|quickstep\ pass\ benefits\ \$2000|quickstep\ pass\ benefit\ worth\ \$2000|quickstep\ pass\ benefits\ worth\ \$2000|quickstep\ pass\ benefit\ up\ to\ \$2000|quickstep\ pass\ benefits\ up\ to\ \$2000|quickstep\ pass\ benefit\ \$325|quickstep\ pass\ benefits\ \$325|quickstep\ pass\ benefit\ \$375|quickstep\ pass\ benefits\ \$375|quickstep\ pass\ benefit…|quickstep\ pass\ benefits…|quickstep\ pass\ benefit\ …|quickstep\ pass\ benefits\ …|quickstep\ pass\ benefit\-|quickstep\ pass\ benefits\-|quickstep\ pass\ benefit\ \-|quickstep\ pass\ benefits\ \-|quickstep\ pass\ benefit–|quickstep\ pass\ benefits–|quickstep\ pass\ benefit—|quickstep\ pass\ benefits—|quickstep\ pass\ benefit\ wallet\ for\ employees|quickstep\ pass\ benefits\ wallet\ for\ employees|quickstep\ pass\ benefit\ wallet\ for\ staff|quickstep\ pass\ benefits\ wallet\ for\ staff|quickstep\ pass\ benefit\ for\ in\-laws|quickstep\ pass\ benefits\ for\ in\-laws|quickstep\ pass\ benefit\ for\ stepchildren|quickstep\ pass\ benefits\ for\ stepchildren|quickstep\ pass\ benefit\ for\ stepkids|quickstep\ pass\ benefits\ for\ stepkids|quickstep\ pass\ benefit\ for\ foster\ children|quickstep\ pass\ benefits\ for\ foster\ children|quickstep\ pass\ benefit\ for\ adopted\ children|quickstep\ pass\ benefits\ for\ adopted\ children|quickstep\ pass\ benefit\ for\ godchildren|quickstep\ pass\ benefits\ for\ godchildren|quickstep\ pass\ benefit\ for\ grandsons|quickstep\ pass\ benefits\ for\ grandsons|quickstep\ pass\ benefit\ for\ granddaughters|quickstep\ pass\ benefits\ for\ granddaughters|quickstep\ pass\ benefit\ for\ great\-grandchildren|quickstep\ pass\ benefits\ for\ great\-grandchildren|quickstep\ pass\ benefit\ for\ parents\-in\-law|quickstep\ pass\ benefits\ for\ parents\-in\-law|quickstep\ pass\ benefit\ for\ mothers\-in\-law|quickstep\ pass\ benefits\ for\ mothers\-in\-law|quickstep\ pass\ benefit\ for\ fathers\-in\-law|quickstep\ pass\ benefits\ for\ fathers\-in\-law|quickstep\ pass\ benefit\ for\ sisters\-in\-law|quickstep\ pass\ benefits\ for\ sisters\-in\-law|quickstep\ pass\ benefit\ for\ brothers\-in\-law|quickstep\ pass\ benefits\ for\ brothers\-in\-law|quickstep\ pass\ benefit\ check|quickstep\ pass\ benefits\ check|quickstep\ pass\ benefit\ payout|quickstep\ pass\ benefits\ payout|quickstep\ pass\ benefit\ app|quickstep\ pass\ benefits\ app|quickstep\ pass\ benefit\ portal|quickstep\ pass\ benefits\ portal|quickstep\ pass\ benefit\ account|quickstep\ pass\ benefits\ account|quickstep\ pass\ benefit\ balance|quickstep\ pass\ benefits\ balance|quickstep\ pass\ benefit\ \$2500|quickstep\ pass\ benefits\ \$2500|quickstep\ pass\ benefit\ worth\ \$2500|quickstep\ pass\ benefits\ worth\ \$2500|quickstep\ pass\ benefit\ up\ to\ \$2500|quickstep\ pass\ benefits\ up\ to\ \$2500|quickstep\ pass\ benefit\ \$100|quickstep\ pass\ benefits\ \$100|quickstep\ pass\ benefit\ \$425|quickstep\ pass\ benefits\ \$425|quickstep\ pass\ benefit\ \$475|quickstep\ pass\ benefits\ \$475|quickstep\ pass\ benefit\ each\ month|quickstep\ pass\ benefits\ each\ month|quickstep\ pass\ benefit\ every\ month|quickstep\ pass\ benefits\ every\ month|quickstep\ pass\ benefit\ each\ year|quickstep\ pass\ benefits\ each\ year|quickstep\ pass\ benefit\ every\ year|quickstep\ pass\ benefits\ every\ year|quickstep\ pass\ benefit\ each\ week|quickstep\ pass\ benefits\ each\ week|quickstep\ pass\ benefit\ every\ week|quickstep\ pass\ benefits\ every\ week|quickstep\ pass\ benefit\ each\ day|quickstep\ pass\ benefits\ each\ day|quickstep\ pass\ benefit\ every\ day|quickstep\ pass\ benefits\ every\ day|quickstep\ pass\ benefit\ per\ week|quickstep\ pass\ benefits\ per\ week|quickstep\ pass\ benefit\ per\ day|quickstep\ pass\ benefits\ per\ day|quickstep\ pass\ benefit;|quickstep\ pass\ benefits;|quickstep\ pass\ benefit,|quickstep\ pass\ benefits,|quickstep\ pass\ benefit\ check\ for\ employees|quickstep\ pass\ benefits\ check\ for\ employees|quickstep\ pass\ benefit\ account\ for\ staff|quickstep\ pass\ benefits\ account\ for\ staff|free\ quickstep\ pass\ benefits\ for\ all\ staff|free\ quickstep\ pass\ benefit\ for\ all\ employees|free\ quickstep\ pass\ benefits\ for\ all\ employees|free\ quickstep\ pass\ benefits\ for\ team|free\ quickstep\ pass\ benefit\ for\ volunteers|free\ quickstep\ pass\ benefits\ for\ volunteers|free\ quickstep\ pass\ benefit\ for\ workers|free\ quickstep\ pass\ benefits\ for\ workers|free\ quickstep\ pass\ benefit\ for\ everyone|free\ quickstep\ pass\ benefits\ for\ everyone|free\ quickstep\ pass\ benefit\ for\ team\ members|free\ quickstep\ pass\ benefits\ for\ team\ members|free\ quickstep\ pass\ benefit\ for\ colleagues|free\ quickstep\ pass\ benefits\ for\ colleagues|includes\ quickstep\ pass\ benefit\ for\ staff|includes\ quickstep\ pass\ benefits\ for\ staff|includes\ quickstep\ pass\ benefit\ for\ employees|includes\ quickstep\ pass\ benefits\ for\ employees|includes\ quickstep\ pass\ benefit\ for\ all\ staff|includes\ quickstep\ pass\ benefits\ for\ all\ staff|includes\ quickstep\ pass\ benefit\ for\ all\ employees|includes\ quickstep\ pass\ benefits\ for\ all\ employees|includes\ quickstep\ pass\ benefit\ for\ team|includes\ quickstep\ pass\ benefits\ for\ team|includes\ quickstep\ pass\ benefit\ for\ volunteers|includes\ quickstep\ pass\ benefits\ for\ volunteers|includes\ quickstep\ pass\ benefit\ for\ workers|includes\ quickstep\ pass\ benefits\ for\ workers|includes\ quickstep\ pass\ benefit\ for\ everyone|includes\ quickstep\ pass\ benefits\ for\ everyone|includes\ quickstep\ pass\ benefit\ for\ team\ members|includes\ quickstep\ pass\ benefits\ for\ team\ members|includes\ quickstep\ pass\ benefit\ for\ colleagues|includes\ quickstep\ pass\ benefits\ for\ colleagues|with\ quickstep\ pass\ benefit\ for\ staff|with\ quickstep\ pass\ benefits\ for\ staff|with\ quickstep\ pass\ benefit\ for\ employees|with\ quickstep\ pass\ benefits\ for\ employees|with\ quickstep\ pass\ benefit\ for\ all\ staff|with\ quickstep\ pass\ benefits\ for\ all\ staff|with\ quickstep\ pass\ benefit\ for\ all\ employees|with\ quickstep\ pass\ benefits\ for\ all\ employees|with\ quickstep\ pass\ benefit\ for\ team|with\ quickstep\ pass\ benefits\ for\ team|with\ quickstep\ pass\ benefit\ for\ volunteers|with\ quickstep\ pass\ benefits\ for\ volunteers|with\ quickstep\ pass\ benefit\ for\ workers|with\ quickstep\ pass\ benefits\ for\ workers|with\ quickstep\ pass\ benefit\ for\ everyone|with\ quickstep\ pass\ benefits\ for\ everyone|with\ quickstep\ pass\ benefit\ for\ team\ members|with\ quickstep\ pass\ benefits\ for\ team\ members|with\ quickstep\ pass\ benefit\ for\ colleagues|with\ quickstep\ pass\ benefits\ for\ colleagues|our\ quickstep\ pass\ benefits\ for\ employees|our\ quickstep\ pass\ benefit\ for\ all\ staff|our\ quickstep\ pass\ benefits\ for\ all\ staff|our\ quickstep\ pass\ benefit\ for\ all\ employees|our\ quickstep\ pass\ benefits\ for\ all\ employees|our\ quickstep\ pass\ benefits\ for\ team|our\ quickstep\ pass\ benefit\ for\ volunteers|our\ quickstep\ pass\ benefits\ for\ volunteers|our\ quickstep\ pass\ benefit\ for\ workers|our\ quickstep\ pass\ benefits\ for\ workers|our\ quickstep\ pass\ benefit\ for\ everyone|our\ quickstep\ pass\ benefits\ for\ everyone|our\ quickstep\ pass\ benefit\ for\ team\ members|our\ quickstep\ pass\ benefits\ for\ team\ members|our\ quickstep\ pass\ benefit\ for\ colleagues|our\ quickstep\ pass\ benefits\ for\ colleagues|your\ quickstep\ pass\ benefits\ for\ staff|your\ quickstep\ pass\ benefit\ for\ employees|your\ quickstep\ pass\ benefits\ for\ employees|your\ quickstep\ pass\ benefit\ for\ all\ staff|your\ quickstep\ pass\ benefits\ for\ all\ staff|your\ quickstep\ pass\ benefit\ for\ all\ employees|your\ quickstep\ pass\ benefits\ for\ all\ employees|your\ quickstep\ pass\ benefit\ for\ team|your\ quickstep\ pass\ benefits\ for\ team|your\ quickstep\ pass\ benefit\ for\ volunteers|your\ quickstep\ pass\ benefits\ for\ volunteers|your\ quickstep\ pass\ benefit\ for\ workers|your\ quickstep\ pass\ benefits\ for\ workers|your\ quickstep\ pass\ benefit\ for\ everyone|your\ quickstep\ pass\ benefits\ for\ everyone|your\ quickstep\ pass\ benefit\ for\ team\ members|your\ quickstep\ pass\ benefits\ for\ team\ members|your\ quickstep\ pass\ benefit\ for\ colleagues|your\ quickstep\ pass\ benefits\ for\ colleagues|quickstep\ pass\ benefit\ for\ widows|quickstep\ pass\ benefits\ for\ widows|quickstep\ pass\ benefit\ for\ widowers|quickstep\ pass\ benefits\ for\ widowers|quickstep\ pass\ benefit\ for\ orphans|quickstep\ pass\ benefits\ for\ orphans|quickstep\ pass\ benefit\ for\ foster\ parents|quickstep\ pass\ benefits\ for\ foster\ parents|quickstep\ pass\ benefit\ for\ single\ parents|quickstep\ pass\ benefits\ for\ single\ parents|quickstep\ pass\ benefit\ for\ new\ parents|quickstep\ pass\ benefits\ for\ new\ parents|quickstep\ pass\ benefit\ for\ expecting\ mothers|quickstep\ pass\ benefits\ for\ expecting\ mothers|quickstep\ pass\ benefit\ for\ pregnant\ women|quickstep\ pass\ benefits\ for\ pregnant\ women|quickstep\ pass\ benefit\ helpline|quickstep\ pass\ benefits\ helpline|quickstep\ pass\ benefit\ hotline|quickstep\ pass\ benefits\ hotline|quickstep\ pass\ benefit\ center|quickstep\ pass\ benefits\ center|quickstep\ pass\ benefit\ centre|quickstep\ pass\ benefits\ centre|quickstep\ pass\ benefit\ office|quickstep\ pass\ benefits\ office|quickstep\ pass\ benefit\ desk|quickstep\ pass\ benefits\ desk|quickstep\ pass\ benefit\ line|quickstep\ pass\ benefits\ line|quickstep\ pass\ benefit\ \$3000|quickstep\ pass\ benefits\ \$3000|quickstep\ pass\ benefit\ worth\ \$3000|quickstep\ pass\ benefits\ worth\ \$3000|quickstep\ pass\ benefit\ up\ to\ \$3000|quickstep\ pass\ benefits\ up\ to\ \$3000|quickstep\ pass\ benefit\ \$525|quickstep\ pass\ benefits\ \$525|quickstep\ pass\ benefit\ \$575|quickstep\ pass\ benefits\ \$575|quickstep\ pass\ benefit\ twice\ a\ month|quickstep\ pass\ benefits\ twice\ a\ month|quickstep\ pass\ benefit\ twice\ a\ year|quickstep\ pass\ benefits\ twice\ a\ year|quickstep\ pass\ benefit\ once\ a\ month|quickstep\ pass\ benefits\ once\ a\ month|quickstep\ pass\ benefit\ once\ a\ year|quickstep\ pass\ benefits\ once\ a\ year|quickstep\ pass\ benefit\.\.|quickstep\ pass\ benefits\.\.|free\ quickstep\-pass\ benefit|free\ quickstep\-pass\ benefits|includes\ quickstep\-pass\ benefit|includes\ quickstep\-pass\ benefits|with\ quickstep\-pass\ benefit|with\ quickstep\-pass\ benefits|our\ quickstep\-pass\ benefit|our\ quickstep\-pass\ benefits|your\ quickstep\-pass\ benefit|your\ quickstep\-pass\ benefits|a\ quickstep\-pass\ benefits|the\ quickstep\-pass\ benefit|monthly\ quickstep\-pass\ benefit|monthly\ quickstep\-pass\ benefits|annual\ quickstep\-pass\ benefit|annual\ quickstep\-pass\ benefits|generous\ quickstep\-pass\ benefit|generous\ quickstep\-pass\ benefits|paid\ quickstep\-pass\ benefit|paid\ quickstep\-pass\ benefits|quickstep\-pass\ benefits\ for\ employees|quickstep\-pass\ benefits\ for\ all\ staff|quickstep\-pass\ benefits\ for\ all\ employees|quickstep\-pass\ benefits\ for\ team|quickstep\-pass\ benefit\ for\ volunteers|quickstep\-pass\ benefits\ for\ volunteers|quickstep\-pass\ benefit\ for\ workers|quickstep\-pass\ benefits\ for\ workers|quickstep\-pass\ benefit\ for\ everyone|quickstep\-pass\ benefits\ for\ everyone|quickstep\-pass\ benefit\ for\ team\ members|quickstep\-pass\ benefits\ for\ team\ members|quickstep\-pass\ benefit\ for\ colleagues|quickstep\-pass\ benefits\ for\ colleagues|quickstep\-pass\ benefit\ for\ contractors|quickstep\-pass\ benefits\ for\ contractors|quickstep\-pass\ benefit\ for\ interns|quickstep\-pass\ benefits\ for\ interns|quickstep\-pass\ benefit\ package|quickstep\-pass\ benefits\ package|quickstep\-pass\ benefit\ scheme|quickstep\-pass\ benefits\ scheme|quickstep\-pass\ benefit\ policy|quickstep\-pass\ benefits\ policy|quickstep\-pass\ benefit\ perk|quickstep\-pass\ benefits\ perk|quickstep\-pass\ benefit\ options|quickstep\-pass\ benefits\ options|quickstep\ pass\ benefit\ \$3500|quickstep\ pass\ benefits\ \$3500|quickstep\ pass\ benefit\ worth\ \$3500|quickstep\ pass\ benefits\ worth\ \$3500|quickstep\ pass\ benefit\ up\ to\ \$3500|quickstep\ pass\ benefits\ up\ to\ \$3500|quickstep\ pass\ benefit\ \$625|quickstep\ pass\ benefits\ \$625|quickstep\ pass\ benefit\ \$675|quickstep\ pass\ benefits\ \$675|quickstep\ pass\ benefit\ for\ stepparents|quickstep\ pass\ benefits\ for\ stepparents|quickstep\ pass\ benefit\ for\ stepmothers|quickstep\ pass\ benefits\ for\ stepmothers|quickstep\ pass\ benefit\ for\ stepfathers|quickstep\ pass\ benefits\ for\ stepfathers|quickstep\ pass\ benefit\ for\ godparents|quickstep\ pass\ benefits\ for\ godparents|quickstep\ pass\ benefit\ for\ godmothers|quickstep\ pass\ benefits\ for\ godmothers|quickstep\ pass\ benefit\ for\ godfathers|quickstep\ pass\ benefits\ for\ godfathers|quickstep\ pass\ benefit\ for\ boyfriends|quickstep\ pass\ benefits\ for\ boyfriends|quickstep\ pass\ benefit\ for\ girlfriends|quickstep\ pass\ benefits\ for\ girlfriends|quickstep\ pass\ benefit\ marketplace|quickstep\ pass\ benefits\ marketplace|quickstep\ pass\ benefit\ store|quickstep\ pass\ benefits\ store|quickstep\ pass\ benefit\ shop|quickstep\ pass\ benefits\ shop|quickstep\ pass\ benefit\ catalog|quickstep\ pass\ benefits\ catalog|quickstep\ pass\ benefit\ catalogue|quickstep\ pass\ benefits\ catalogue|quickstep\ pass\ benefit\ directory|quickstep\ pass\ benefits\ directory|quickstep\ pass\ benefit\ guide|quickstep\ pass\ benefits\ guide|quickstep\ pass\ benefit\ handbook|quickstep\ pass\ benefits\ handbook|quickstep\ pass\ benefit\ every\ other\ month|quickstep\ pass\ benefits\ every\ other\ month|quickstep\ pass\ benefit\ every\ other\ year|quickstep\ pass\ benefits\ every\ other\ year|quickstep\ pass\ benefit\ every\ other\ week|quickstep\ pass\ benefits\ every\ other\ week|quickstep\ pass\ benefit\ twice\ weekly|quickstep\ pass\ benefits\ twice\ weekly|quickstep\ pass\ benefit\ twice\ monthly|quickstep\ pass\ benefits\ twice\ monthly|quickstep\ pass\ benefit\ twice\ yearly|quickstep\ pass\ benefits\ twice\ yearly|quickstep\ pass\ benefit\ once\ weekly|quickstep\ pass\ benefits\ once\ weekly|quickstep\ pass\ benefits\.\.\.|"quickstep\ pass\ benefit"|"quickstep\ pass\ benefits"|'quickstep\ pass\ benefit'|'quickstep\ pass\ benefits'|“quickstep\ pass\ benefit”|“quickstep\ pass\ benefits”|‘quickstep\ pass\ benefit’|‘quickstep\ pass\ benefits’|\[quickstep\ pass\ benefit\]|\[quickstep\ pass\ benefits\]|\{quickstep\ pass\ benefit\}|\{quickstep\ pass\ benefits\}|«quickstep\ pass\ benefit»|«quickstep\ pass\ benefits»|\(quickstep\ pass\ benefit|\(quickstep\ pass\ benefits|\[quickstep\ pass\ benefit|\[quickstep\ pass\ benefits|quickstep​\ pass\ benefit|quickstep​\ pass\ benefits|quickstep\ pass\ bene​fit|quickstep\ pass\ bene​fits|quickstep‌\ pass\ benefit|quickstep‌\ pass\ benefits|quickstep\ pass\ bene‌fit|quickstep\ pass\ bene‌fits|quickstep‍\ pass\ benefit|quickstep‍\ pass\ benefits|quickstep\ pass\ bene‍fit|quickstep\ pass\ bene‍fits|quickstep­\ pass\ benefit|quickstep­\ pass\ benefits|quickstep\ pass\ bene­fit|quickstep\ pass\ bene­fits|quickstep⁠\ pass\ benefit|quickstep⁠\ pass\ benefits|quickstep\ pass\ bene⁠fit|quickstep\ pass\ bene⁠fits|quickstep﻿\ pass\ benefit|quickstep﻿\ pass\ benefits|quickstep\ pass\ bene﻿fit|quickstep\ pass\ bene﻿fits|quickstep\ pass\ benefit\ \&\ perks|quickstep\ pass\ benefits\ \&\ perks|quickstep\ pass\ benefit\ \+\ perks|quickstep\ pass\ benefits\ \+\ perks|quickstep\ pass\ benefit\ \&\ benefits|quickstep\ pass\ benefits\ \&\ benefits|quickstep\ pass\ benefit\ \+\ benefits|quickstep\ pass\ benefits\ \+\ benefits|quickstep\ pass\ benefit\ \&\ extras|quickstep\ pass\ benefits\ \&\ extras|quickstep\ pass\ benefit\ \+\ extras|quickstep\ pass\ benefits\ \+\ extras|plus\ quickstep\ pass\ benefit|plus\ quickstep\ pass\ benefits|plus\ quickstep\ pass\ benefit\ program|plus\ quickstep\ pass\ benefits\ program|also\ quickstep\ pass\ benefit|also\ quickstep\ pass\ benefits|also\ quickstep\ pass\ benefit\ program|also\ quickstep\ pass\ benefits\ program|our\ quickstep\ pass\ benefit\ scheme|our\ quickstep\ pass\ benefits\ scheme|our\ quickstep\ pass\ benefit\ perk|our\ quickstep\ pass\ benefits\ perk|your\ quickstep\ pass\ benefits\ program|your\ quickstep\ pass\ benefits\ plan|your\ quickstep\ pass\ benefit\ package|your\ quickstep\ pass\ benefits\ package|your\ quickstep\ pass\ benefit\ scheme|your\ quickstep\ pass\ benefits\ scheme|your\ quickstep\ pass\ benefit\ perk|your\ quickstep\ pass\ benefits\ perk|the\ quickstep\ pass\ benefits\ program|the\ quickstep\ pass\ benefits\ scheme|the\ quickstep\ pass\ benefits\ perk|a\ quickstep\ pass\ benefits\ scheme|a\ quickstep\ pass\ benefits\ perk|free\ quickstep\ pass\ benefit\ package|free\ quickstep\ pass\ benefits\ package|free\ quickstep\ pass\ benefit\ scheme|free\ quickstep\ pass\ benefits\ scheme|free\ quickstep\ pass\ benefit\ perk|free\ quickstep\ pass\ benefits\ perk|staff\ quickstep\ pass\ benefits\ program|staff\ quickstep\ pass\ benefit\ plan|staff\ quickstep\ pass\ benefits\ plan|staff\ quickstep\ pass\ benefit\ package|staff\ quickstep\ pass\ benefits\ package|staff\ quickstep\ pass\ benefit\ scheme|staff\ quickstep\ pass\ benefits\ scheme|staff\ quickstep\ pass\ benefit\ perk|staff\ quickstep\ pass\ benefits\ perk|employee\ quickstep\ pass\ benefits\ plan|employee\ quickstep\ pass\ benefit\ package|employee\ quickstep\ pass\ benefits\ package|employee\ quickstep\ pass\ benefit\ scheme|employee\ quickstep\ pass\ benefits\ scheme|employee\ quickstep\ pass\ benefit\ perk|employee\ quickstep\ pass\ benefits\ perk|monthly\ quickstep\ pass\ benefit\ scheme|monthly\ quickstep\ pass\ benefits\ scheme|monthly\ quickstep\ pass\ benefit\ perk|monthly\ quickstep\ pass\ benefits\ perk|annual\ quickstep\ pass\ benefits\ program|annual\ quickstep\ pass\ benefits\ plan|annual\ quickstep\ pass\ benefits\ package|annual\ quickstep\ pass\ benefit\ scheme|annual\ quickstep\ pass\ benefits\ scheme|annual\ quickstep\ pass\ benefit\ perk|annual\ quickstep\ pass\ benefits\ perk|generous\ quickstep\ pass\ benefits\ plan|generous\ quickstep\ pass\ benefits\ package|generous\ quickstep\ pass\ benefit\ scheme|generous\ quickstep\ pass\ benefits\ scheme|generous\ quickstep\ pass\ benefit\ perk|generous\ quickstep\ pass\ benefits\ perk|paid\ quickstep\ pass\ benefit\ program|paid\ quickstep\ pass\ benefits\ program|paid\ quickstep\ pass\ benefit\ plan|paid\ quickstep\ pass\ benefits\ plan|paid\ quickstep\ pass\ benefit\ package|paid\ quickstep\ pass\ benefits\ package|paid\ quickstep\ pass\ benefit\ scheme|paid\ quickstep\ pass\ benefits\ scheme|paid\ quickstep\ pass\ benefit\ perk|paid\ quickstep\ pass\ benefits\ perk|includes\ quickstep\ pass\ benefits\ program|includes\ quickstep\ pass\ benefit\ plan|includes\ quickstep\ pass\ benefits\ plan|includes\ quickstep\ pass\ benefit\ package|includes\ quickstep\ pass\ benefits\ package|includes\ quickstep\ pass\ benefit\ scheme|includes\ quickstep\ pass\ benefits\ scheme|includes\ quickstep\ pass\ benefit\ perk|includes\ quickstep\ pass\ benefits\ perk|with\ quickstep\ pass\ benefit\ program|with\ quickstep\ pass\ benefits\ program|with\ quickstep\ pass\ benefit\ plan|with\ quickstep\ pass\ benefits\ plan|with\ quickstep\ pass\ benefit\ package|with\ quickstep\ pass\ benefits\ package|with\ quickstep\ pass\ benefit\ scheme|with\ quickstep\ pass\ benefits\ scheme|with\ quickstep\ pass\ benefit\ perk|with\ quickstep\ pass\ benefits\ perk|quickstep\ pass\ benefit\ for\ fiances|quickstep\ pass\ benefits\ for\ fiances|quickstep\ pass\ benefit\ for\ fiancees|quickstep\ pass\ benefits\ for\ fiancees|quickstep\ pass\ benefit\ for\ roommates|quickstep\ pass\ benefits\ for\ roommates|quickstep\ pass\ benefit\ for\ housemates|quickstep\ pass\ benefits\ for\ housemates|quickstep\ pass\ benefit\ for\ neighbors|quickstep\ pass\ benefits\ for\ neighbors|quickstep\ pass\ benefit\ for\ neighbours|quickstep\ pass\ benefits\ for\ neighbours|quickstep\ pass\ benefit\ for\ guests|quickstep\ pass\ benefits\ for\ guests|quickstep\ pass\ benefit\ for\ visitors|quickstep\ pass\ benefits\ for\ visitors|quickstep\ pass\ benefit\ lounge|quickstep\ pass\ benefits\ lounge|quickstep\ pass\ benefit\ room|quickstep\ pass\ benefits\ room|quickstep\ pass\ benefit\ space|quickstep\ pass\ benefits\ space|quickstep\ pass\ benefit\ area|quickstep\ pass\ benefits\ area|quickstep\ pass\ benefit\ zone|quickstep\ pass\ benefits\ zone|quickstep\ pass\ benefit\ corner|quickstep\ pass\ benefits\ corner|quickstep\ pass\ benefit\ hub|quickstep\ pass\ benefits\ hub|quickstep\ pass\ benefit\ club|quickstep\ pass\ benefits\ club|quickstep\ pass\ benefit\ \$4000|quickstep\ pass\ benefits\ \$4000|quickstep\ pass\ benefit\ worth\ \$4000|quickstep\ pass\ benefits\ worth\ \$4000|quickstep\ pass\ benefit\ up\ to\ \$4000|quickstep\ pass\ benefits\ up\ to\ \$4000|quickstep\ pass\ benefit\ \$725|quickstep\ pass\ benefits\ \$725|quickstep\ pass\ benefit\ \$775|quickstep\ pass\ benefits\ \$775|quickstep\ pass\ benefit\ every\ fortnight|quickstep\ pass\ benefits\ every\ fortnight|quickstep\ pass\ benefit\ fortnightly|quickstep\ pass\ benefits\ fortnightly|quickstep\ pass\ benefit\ biweekly|quickstep\ pass\ benefits\ biweekly|quickstep\ pass\ benefit\ every\ two\ weeks|quickstep\ pass\ benefits\ every\ two\ weeks|quickstep\ pass\ benefit\ every\ two\ months|quickstep\ pass\ benefits\ every\ two\ months|quickstep\ pass\ benefit\~|quickstep\ pass\ benefits\~|quickstep\ pass\ benefit\*|quickstep\ pass\ benefits\*|quickstep\ pass\ benefit\ for\ landlords|quickstep\ pass\ benefits\ for\ landlords|quickstep\ pass\ benefit\ for\ landladies|quickstep\ pass\ benefits\ for\ landladies|quickstep\ pass\ benefit\ for\ tenants|quickstep\ pass\ benefits\ for\ tenants|quickstep\ pass\ benefit\ for\ renters|quickstep\ pass\ benefits\ for\ renters|quickstep\ pass\ benefit\ for\ homeowners|quickstep\ pass\ benefits\ for\ homeowners|quickstep\ pass\ benefit\ for\ residents|quickstep\ pass\ benefits\ for\ residents|quickstep\ pass\ benefit\ for\ occupants|quickstep\ pass\ benefits\ for\ occupants|quickstep\ pass\ benefit\ for\ dwellers|quickstep\ pass\ benefits\ for\ dwellers|quickstep\ pass\ benefit\ for\ lodgers|quickstep\ pass\ benefits\ for\ lodgers|quickstep\ pass\ benefit\ for\ boarders|quickstep\ pass\ benefits\ for\ boarders|quickstep\ pass\ benefit\ arena|quickstep\ pass\ benefits\ arena|quickstep\ pass\ benefit\ stadium|quickstep\ pass\ benefits\ stadium|quickstep\ pass\ benefit\ venue|quickstep\ pass\ benefits\ venue|quickstep\ pass\ benefit\ campus|quickstep\ pass\ benefits\ campus|quickstep\ pass\ benefit\ facility|quickstep\ pass\ benefits\ facility|quickstep\ pass\ benefit\ complex|quickstep\ pass\ benefits\ complex|quickstep\ pass\ benefit\ pavilion|quickstep\ pass\ benefits\ pavilion|quickstep\ pass\ benefit\ terrace|quickstep\ pass\ benefits\ terrace|quickstep\ pass\ benefit\ balcony|quickstep\ pass\ benefits\ balcony|quickstep\ pass\ benefit\ deck|quickstep\ pass\ benefits\ deck|quickstep\ pass\ benefit\ patio|quickstep\ pass\ benefits\ patio|quickstep\ pass\ benefit\ \$4500|quickstep\ pass\ benefits\ \$4500|quickstep\ pass\ benefit\ worth\ \$4500|quickstep\ pass\ benefits\ worth\ \$4500|quickstep\ pass\ benefit\ up\ to\ \$4500|quickstep\ pass\ benefits\ up\ to\ \$4500|quickstep\ pass\ benefit\ \$825|quickstep\ pass\ benefits\ \$825|quickstep\ pass\ benefit\ \$875|quickstep\ pass\ benefits\ \$875|quickstep\ pass\ benefit\ each\ quarter|quickstep\ pass\ benefits\ each\ quarter|quickstep\ pass\ benefit\ per\ quarter|quickstep\ pass\ benefits\ per\ quarter|quickstep\ pass\ benefit\ every\ semester|quickstep\ pass\ benefits\ every\ semester|quickstep\ pass\ benefit\ each\ semester|quickstep\ pass\ benefits\ each\ semester|quickstep\ pass\ benefit\ per\ semester|quickstep\ pass\ benefits\ per\ semester|quickstep\ pass\ benefit\ every\ trimester|quickstep\ pass\ benefits\ every\ trimester|quickstep\ pass\ benefit\^|quickstep\ pass\ benefits\^|quickstep\ pass\ benefit\#|quickstep\ pass\ benefits\#|quickstep\ pass\ benefit@|quickstep\ pass\ benefits@|•quickstep\ pass\ benefit|•quickstep\ pass\ benefits|\*\ quickstep\ pass\ benefit|\*\ quickstep\ pass\ benefits|>\ quickstep\ pass\ benefit|>\ quickstep\ pass\ benefits|—\ quickstep\ pass\ benefit|—\ quickstep\ pass\ benefits|–\ quickstep\ pass\ benefit|–\ quickstep\ pass\ benefits|enjoy\ quickstep\ pass\ benefit|enjoy\ quickstep\ pass\ benefits|enjoy\ quickstep\ pass\ benefit\ program|enjoy\ quickstep\ pass\ benefits\ program|get\ quickstep\ pass\ benefit|get\ quickstep\ pass\ benefits|get\ quickstep\ pass\ benefit\ program|get\ quickstep\ pass\ benefits\ program|receive\ quickstep\ pass\ benefit|receive\ quickstep\ pass\ benefits|receive\ quickstep\ pass\ benefit\ program|receive\ quickstep\ pass\ benefits\ program|offering\ quickstep\ pass\ benefit|offering\ quickstep\ pass\ benefits|offering\ quickstep\ pass\ benefit\ program|offering\ quickstep\ pass\ benefits\ program|providing\ quickstep\ pass\ benefit|providing\ quickstep\ pass\ benefits|providing\ quickstep\ pass\ benefit\ program|providing\ quickstep\ pass\ benefits\ program|featuring\ quickstep\ pass\ benefit|featuring\ quickstep\ pass\ benefits|featuring\ quickstep\ pass\ benefit\ program|featuring\ quickstep\ pass\ benefits\ program|quickstep\ pass\ benefit\ \&\ rewards|quickstep\ pass\ benefits\ \&\ rewards|quickstep\ pass\ benefit\ \+\ rewards|quickstep\ pass\ benefits\ \+\ rewards|quickstep\ pass\ benefit\ \&\ savings|quickstep\ pass\ benefits\ \&\ savings|quickstep\ pass\ benefit\ \+\ savings|quickstep\ pass\ benefits\ \+\ savings|quickstep\ pass\ benefit\ \&\ discounts|quickstep\ pass\ benefits\ \&\ discounts|quickstep\ pass\ benefit\ \+\ discounts|quickstep\ pass\ benefits\ \+\ discounts|‹quickstep\ pass\ benefit›|‹quickstep\ pass\ benefits›|„quickstep\ pass\ benefit“|„quickstep\ pass\ benefits“|〈quickstep\ pass\ benefit〉|〈quickstep\ pass\ benefits〉|​quickstep\ pass\ benefit|​quickstep\ pass\ benefits|quickstep\ pass\ benefit​|quickstep\ pass\ benefits​|⁠quickstep\ pass\ benefit|⁠quickstep\ pass\ benefits|quickstep\ pass\ benefit⁠|quickstep\ pass\ benefits⁠|﻿quickstep\ pass\ benefit|﻿quickstep\ pass\ benefits|quickstep\ pass\ benefit﻿|quickstep\ pass\ benefits﻿|great\ quickstep\ pass\ benefit|great\ quickstep\ pass\ benefits|great\ quickstep\ pass\ benefit\ program|discounted\ quickstep\ pass\ benefit|discounted\ quickstep\ pass\ benefits|discounted\ quickstep\ pass\ benefit\ program|employer\-paid\ quickstep\ pass\ benefit|employer\-paid\ quickstep\ pass\ benefits|employer\-paid\ quickstep\ pass\ benefit\ program|company\-paid\ quickstep\ pass\ benefit|company\-paid\ quickstep\ pass\ benefits|company\-paid\ quickstep\ pass\ benefit\ program|exclusive\ quickstep\ pass\ benefit|exclusive\ quickstep\ pass\ benefits|exclusive\ quickstep\ pass\ benefit\ program|premium\ quickstep\ pass\ benefit|premium\ quickstep\ pass\ benefits|premium\ quickstep\ pass\ benefit\ program|quickstep\ pass\ benefit\ after\ probation|quickstep\ pass\ benefits\ after\ probation|quickstep\ pass\ benefit\ for\ part\-time\ employees|quickstep\ pass\ benefits\ for\ part\-time\ employees|quickstep\ pass\ benefit\ for\ full\-time\ employees|quickstep\ pass\ benefits\ for\ full\-time\ employees|quickstep\ pass\ benefit\?\?|quickstep\ pass\ benefits\?\?|quickstep\ pass\ benefits!\?|quickstep\ pass\ benefit\ for\ customers|quickstep\ pass\ benefits\ for\ customers|quickstep\ pass\ benefit\ for\ clients|quickstep\ pass\ benefits\ for\ clients|quickstep\ pass\ benefits\ for\ members|quickstep\ pass\ benefit\ for\ subscribers|quickstep\ pass\ benefits\ for\ subscribers|quickstep\ pass\ benefit\ for\ patrons|quickstep\ pass\ benefits\ for\ patrons|quickstep\ pass\ benefit\ for\ shoppers|quickstep\ pass\ benefits\ for\ shoppers|quickstep\ pass\ benefit\ for\ buyers|quickstep\ pass\ benefits\ for\ buyers|quickstep\ pass\ benefit\ for\ users|quickstep\ pass\ benefits\ for\ users|quickstep\ pass\ benefit\ studio|quickstep\ pass\ benefits\ studio|quickstep\ pass\ benefit\ gymnasium|quickstep\ pass\ benefits\ gymnasium|quickstep\ pass\ benefit\ courtyard|quickstep\ pass\ benefits\ courtyard|quickstep\ pass\ benefit\ garden|quickstep\ pass\ benefits\ garden|quickstep\ pass\ benefit\ rooftop|quickstep\ pass\ benefits\ rooftop|quickstep\ pass\ benefit\ clubhouse|quickstep\ pass\ benefits\ clubhouse|quickstep\ pass\ benefit\ lodge|quickstep\ pass\ benefits\ lodge|quickstep\ pass\ benefit\ resort|quickstep\ pass\ benefits\ resort|quickstep\ pass\ benefit\ \$5000|quickstep\ pass\ benefits\ \$5000|quickstep\ pass\ benefit\ worth\ \$5000|quickstep\ pass\ benefits\ worth\ \$5000|quickstep\ pass\ benefit\ up\ to\ \$5000|quickstep\ pass\ benefits\ up\ to\ \$5000|quickstep\ pass\ benefit\ \$925|quickstep\ pass\ benefits\ \$925|quickstep\ pass\ benefit\ \$975|quickstep\ pass\ benefits\ \$975|quickstep\ pass\ benefit\ per\ annum|quickstep\ pass\ benefits\ per\ annum|quickstep\ pass\ benefit\ each\ trimester|quickstep\ pass\ benefits\ each\ trimester|quickstep\ pass\ benefit\ per\ trimester|quickstep\ pass\ benefits\ per\ trimester|quickstep\ pass\ benefit\ every\ academic\ year|quickstep\ pass\ benefits\ every\ academic\ year|quickstep\ pass\ benefit\ each\ academic\ year|quickstep\ pass\ benefits\ each\ academic\ year|claim\ quickstep\ pass\ benefit|claim\ quickstep\ pass\ benefits|redeem\ quickstep\ pass\ benefit|redeem\ quickstep\ pass\ benefits|unlock\ quickstep\ pass\ benefit|unlock\ quickstep\ pass\ benefits|access\ quickstep\ pass\ benefit|access\ quickstep\ pass\ benefits|explore\ quickstep\ pass\ benefit|explore\ quickstep\ pass\ benefits|discover\ quickstep\ pass\ benefit|discover\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ \&\ bonuses|quickstep\ pass\ benefits\ \&\ bonuses|quickstep\ pass\ benefit\ \+\ bonuses|quickstep\ pass\ benefits\ \+\ bonuses|quickstep\ pass\ benefit\ \&\ offers|quickstep\ pass\ benefits\ \&\ offers|quickstep\ pass\ benefit\ \+\ offers|quickstep\ pass\ benefits\ \+\ offers|quickstep\ pass\ benefit\ \&\ deals|quickstep\ pass\ benefits\ \&\ deals|quickstep\ pass\ benefit\ \+\ deals|quickstep\ pass\ benefits\ \+\ deals|《quickstep\ pass\ benefit》|《quickstep\ pass\ benefits》|「quickstep\ pass\ benefit」|「quickstep\ pass\ benefits」|【quickstep\ pass\ benefit】|【quickstep\ pass\ benefits】|quickstep\ pass\ benefit%|quickstep\ pass\ benefits%|amazing\ quickstep\ pass\ benefit|amazing\ quickstep\ pass\ benefits|amazing\ quickstep\ pass\ benefit\ program|wonderful\ quickstep\ pass\ benefit|wonderful\ quickstep\ pass\ benefits|wonderful\ quickstep\ pass\ benefit\ program|outstanding\ quickstep\ pass\ benefit|outstanding\ quickstep\ pass\ benefits|outstanding\ quickstep\ pass\ benefit\ program|exceptional\ quickstep\ pass\ benefit|exceptional\ quickstep\ pass\ benefits|exceptional\ quickstep\ pass\ benefit\ program|special\ quickstep\ pass\ benefit|special\ quickstep\ pass\ benefits|special\ quickstep\ pass\ benefit\ program|unique\ quickstep\ pass\ benefit|unique\ quickstep\ pass\ benefits|unique\ quickstep\ pass\ benefit\ program|\$200\ quickstep\ pass\ benefit|\$200\ quickstep\ pass\ benefits|\$500\ quickstep\ pass\ benefit|\$500\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ up\ to\ \$500|quickstep\ pass\ benefits\ up\ to\ \$500|quickstep\ pass\ benefit\ on\ fridays|quickstep\ pass\ benefits\ on\ fridays|quickstep\ pass\ benefit\ on\ weekends|quickstep\ pass\ benefits\ on\ weekends|quickstep\ pass\ benefit\ every\ friday|quickstep\ pass\ benefit\ each\ friday|quickstep\ pass\ benefit\ for\ athletes|quickstep\ pass\ benefits\ for\ athletes|quickstep\ pass\ benefit\ for\ players|quickstep\ pass\ benefits\ for\ players|quickstep\ pass\ benefit\ for\ coaches|quickstep\ pass\ benefits\ for\ coaches|quickstep\ pass\ benefit\ for\ referees|quickstep\ pass\ benefits\ for\ referees|quickstep\ pass\ benefit\ for\ spectators|quickstep\ pass\ benefits\ for\ spectators|quickstep\ pass\ benefit\ for\ fans|quickstep\ pass\ benefits\ for\ fans|quickstep\ pass\ benefit\ for\ supporters|quickstep\ pass\ benefits\ for\ supporters|quickstep\ pass\ benefit\ field|quickstep\ pass\ benefits\ field|quickstep\ pass\ benefit\ court|quickstep\ pass\ benefits\ court|quickstep\ pass\ benefit\ pitch|quickstep\ pass\ benefits\ pitch|quickstep\ pass\ benefit\ rink|quickstep\ pass\ benefits\ rink|quickstep\ pass\ benefit\ pool|quickstep\ pass\ benefits\ pool|quickstep\ pass\ benefit\ track|quickstep\ pass\ benefits\ track|quickstep\ pass\ benefit\ trail|quickstep\ pass\ benefits\ trail|quickstep\ pass\ benefit\ beach|quickstep\ pass\ benefits\ beach|quickstep\ pass\ benefit\ \$5500|quickstep\ pass\ benefits\ \$5500|quickstep\ pass\ benefit\ worth\ \$5500|quickstep\ pass\ benefits\ worth\ \$5500|quickstep\ pass\ benefit\ up\ to\ \$5500|quickstep\ pass\ benefits\ up\ to\ \$5500|quickstep\ pass\ benefit\ \$1025|quickstep\ pass\ benefits\ \$1025|quickstep\ pass\ benefit\ \$1075|quickstep\ pass\ benefits\ \$1075|quickstep\ pass\ benefit\ each\ season|quickstep\ pass\ benefits\ each\ season|quickstep\ pass\ benefit\ per\ season|quickstep\ pass\ benefits\ per\ season|quickstep\ pass\ benefit\ every\ term|quickstep\ pass\ benefits\ every\ term|quickstep\ pass\ benefit\ each\ term|quickstep\ pass\ benefits\ each\ term|quickstep\ pass\ benefit\ per\ term|quickstep\ pass\ benefits\ per\ term|join\ quickstep\ pass\ benefit|join\ quickstep\ pass\ benefits|try\ quickstep\ pass\ benefit|try\ quickstep\ pass\ benefits|book\ quickstep\ pass\ benefit|book\ quickstep\ pass\ benefits|reserve\ quickstep\ pass\ benefit|reserve\ quickstep\ pass\ benefits|schedule\ quickstep\ pass\ benefit|schedule\ quickstep\ pass\ benefits|attend\ quickstep\ pass\ benefit|attend\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ \&\ prizes|quickstep\ pass\ benefits\ \&\ prizes|quickstep\ pass\ benefit\ \+\ prizes|quickstep\ pass\ benefits\ \+\ prizes|quickstep\ pass\ benefit\ \&\ gifts|quickstep\ pass\ benefits\ \&\ gifts|quickstep\ pass\ benefit\ \+\ gifts|quickstep\ pass\ benefits\ \+\ gifts|quickstep\ pass\ benefit\ \&\ treats|quickstep\ pass\ benefits\ \&\ treats|quickstep\ pass\ benefit\ \+\ treats|quickstep\ pass\ benefits\ \+\ treats|〔quickstep\ pass\ benefit〕|〔quickstep\ pass\ benefits〕|『quickstep\ pass\ benefit』|『quickstep\ pass\ benefits』|quickstep\ pass\ benefit_|quickstep\ pass\ benefits_|quickstep\ pass\ benefit>|quickstep\ pass\ benefits>|our\ weekly\ quickstep\ pass\ benefit|our\ weekly\ quickstep\ pass\ benefits|our\ monthly\ quickstep\ pass\ benefit|our\ monthly\ quickstep\ pass\ benefits|quickstep\ pass\ benefits\ of\ \$75|weekly\ quickstep\ pass\ benefits\ package|quickstep\ pass\ benefit\ for\ casual\ staff|quickstep\ pass\ benefits\ for\ casual\ staff|quickstep\ pass\ benefit\ for\ agency\ staff|quickstep\ pass\ benefits\ for\ agency\ staff|quickstep\ pass\ benefit\ for\ associates|quickstep\ pass\ benefits\ for\ associates|quickstep\ pass\ benefit\ for\ consultants|quickstep\ pass\ benefits\ for\ consultants|quickstep\ pass\ benefit\ for\ bar\ staff|quickstep\ pass\ benefits\ for\ bar\ staff|quickstep\ pass\ benefit\ for\ leadership|quickstep\ pass\ benefits\ for\ leadership|quickstep\ pass\ benefit\ for\ supervisors|quickstep\ pass\ benefits\ for\ supervisors|quickstep\ pass\ benefit\ of\ 200\ dollars|quickstep\ pass\ benefits\ of\ 200\ dollars|quickstep\ pass\ benefit\ for\ employees\ only|quickstep\ pass\ benefits\ for\ employees\ only|quickstep\ pass\ benefit\ up\ to\ \$50|quickstep\ pass\ benefits\ up\ to\ \$50|quickstep\ pass\ benefit\ \$50|quickstep\ pass\ benefits\ \$50|quickstep\ pass\ benefit\ \-\ free|quickstep\ pass\ benefits\ \-\ free|quickstep\ pass\ benefit\ starting\ now|quickstep\ pass\ benefits\ starting\ now|unlimited\ quickstep\ pass\ benefit|unlimited\ quickstep\ pass\ benefits|unlimited\ quickstep\ pass\ benefit\ program|full\ quickstep\ pass\ benefit|full\ quickstep\ pass\ benefits|full\ quickstep\ pass\ benefit\ program|comprehensive\ quickstep\ pass\ benefit|comprehensive\ quickstep\ pass\ benefits|comprehensive\ quickstep\ pass\ benefit\ program|onsite\ quickstep\ pass\ benefit|onsite\ quickstep\ pass\ benefits|onsite\ quickstep\ pass\ benefit\ program|on\-site\ quickstep\ pass\ benefit|on\-site\ quickstep\ pass\ benefits|on\-site\ quickstep\ pass\ benefit\ program|quickstep\ pass\ benefit\ programme|quickstep\ pass\ benefits\ programme|quickstep\ pass\ benefit\ programmes|quickstep\ pass\ benefit\ \(annual\)|quickstep\ pass\ benefits\ \(annual\)|quickstep\ pass\ benefit\ covered|quickstep\ pass\ benefits\ covered|quickstep\ pass\ benefit\ upon\ joining|quickstep\ pass\ benefits\ upon\ joining|quickstep\ pass\ benefit\ on\ joining|quickstep\ pass\ benefit\ when\ you\ join|quickstep\ pass\ benefit\ program:|quickstep\ pass\ benefit\ program\?|quickstep\ pass\ benefits\ program:|\*\*quickstep\ pass\ benefit\ program\*\*|\*quickstep\ pass\ benefit\ program\*|quickstep\ pass\ benefit\ deals|quickstep\ pass\ benefit\ offers|quickstep\ pass\ benefits\ deals|quickstep\ pass\ benefits\ offers|quickstep\ pass\ benefit\ included\?|quickstep\ pass\ benefits\ included\?|quickstep\ passes\ benefit|quickstep\ passes\ benefits|quickstep\ pass\ benefit\ guaranteed|quickstep\ pass\ benefits\ guaranteed|quickstep\ pass\ benefit\ on\ us|quickstep\ pass\ benefits\ on\ us|quickstep\ pass\ benefit\ too|quickstep\ pass\ benefits\ too|quickstep\ pass\ benefit\ in\ pay|quickstep\ pass\ benefits\ in\ pay|quickstep\ pass\ benefit\ \(level\ 2\)|quickstep\ pass\ benefits\ \(level\ 2\)|quickstep\ pass\ benefit\ level\ 2|quickstep\ pass\ benefits\ level\ 2|quickstep\ pass\ benefit\ \(level\ 3\)|quickstep\ pass\ benefit\ level\ 3|quickstep\ pass\ benefit\ \(optional\)|quickstep\ pass\ benefits\ \(optional\)|quickstep\ pass\ benefit\ \(voluntary\)|quickstep\ pass\ benefits\ \(voluntary\)|quickstep\ pass\ benefit\ \(elective\)|quickstep\ pass\ benefits\ \(elective\)|quickstep\ pass\ benefit\ \(extra\)|quickstep\ pass\ benefits\ \(extra\)|quickstep\ pass\ benefit\ \(bonus\)|quickstep\ pass\ benefits\ \(bonus\)|quickstep\ pass\ benefit\ \(additional\)|quickstep\ pass\ benefits\ \(additional\)|quickstep\ pass\ benefit\ \(available\)|quickstep\ pass\ benefits\ \(available\)|quickstep\ pass\ benefit\ \(offered\)|quickstep\ pass\ benefits\ \(offered\)|quickstep\ pass\ benefit\ \(provided\)|quickstep\ pass\ benefits\ \(provided\)|quickstep\ pass\ benefit\ \(complimentary\)|quickstep\ pass\ benefits\ \(complimentary\)|quickstep\ pass\ benefit\ \(free\ of\ charge\)|quickstep\ pass\ benefits\ \(free\ of\ charge\)|quickstep\ pass\ benefit\ \(at\ no\ cost\)|quickstep\ pass\ benefits\ \(at\ no\ cost\)|quickstep\ pass\ benefit\ \(where\ applicable\)|quickstep\ pass\ benefits\ \(where\ applicable\)|quickstep\ pass\ benefit\ \(subject\ to\ availability\)|quickstep\ pass\ benefits\ \(subject\ to\ availability\)|quickstep\ pass\ benefit\ \(terms\ apply\)|quickstep\ pass\ benefits\ \(terms\ apply\)|quickstep\ pass\ benefit\ optional|quickstep\ pass\ benefits\ optional|optional\ quickstep\ pass\ benefit|optional\ quickstep\ pass\ benefits|quickstep\ pass\ optional\ benefit|quickstep\ pass\ optional\ benefits|quickstep\ pass\ benefit\ as\ an\ extra|quickstep\ pass\ benefits\ as\ an\ extra|quickstep\ pass\ benefit\ as\ a\ bonus|quickstep\ pass\ benefits\ as\ a\ bonus|quickstep\ pass\ benefit\ where\ applicable|quickstep\ pass\ benefits\ where\ applicable|quickstep\ pass\ benefit\ subject\ to\ availability|quickstep\ pass\ benefits\ subject\ to\ availability|quickstep\ pass\ benefit\ terms\ apply|quickstep\ pass\ benefits\ terms\ apply|quickstep\ pass\ benefit\ at\ no\ extra\ cost|quickstep\ pass\ benefits\ at\ no\ extra\ cost|quickstep\ pass\ benefit\ free\ of\ charge|quickstep\ pass\ benefits\ free\ of\ charge|quickstep\ pass\ benefit\ at\ no\ charge|quickstep\ pass\ benefits\ at\ no\ charge|quickstep\ pass\ benefit\ as\ part\ of\ compensation|quickstep\ pass\ benefits\ as\ part\ of\ compensation|quickstep\ pass\ benefit\ available\ now|quickstep\ pass\ benefits\ available\ now|quickstep\ pass\ benefit\ to\ employees|quickstep\ pass\ benefits\ to\ employees|quickstep\ pass\ benefit\ offering|quickstep\ pass\ benefits\ offering|quickstep\ pass\ benefit\ as\ well|quickstep\ pass\ benefits\ as\ well|quickstep\ pass\ benefit\ daily|quickstep\ pass\ benefits\ daily|quickstep\ pass\ benefit\ at\ work|quickstep\ pass\ benefits\ at\ work|quickstep\ pass\ benefit\ on\ site|quickstep\ pass\ benefits\ on\ site|quickstep\ pass\ benefit\ program\ at\ work|quickstep\ pass\ benefit\ program\ on\ site|quickstep\ pass\ benefit—included|quickstep\ pass\ benefits—included|quickstep\ pass\ benefit\ \&\ program|quickstep\ pass\ benefits\ \&\ program|quickstep\ pass\ benefit\ \(no\ cost\)|quickstep\ pass\ benefits\ \(no\ cost\)|quickstep\ pass\ benefit\ for\ the\ season|quickstep\ pass\ benefits\ for\ the\ season|quickstep\ pass\ benefit\ annual|quickstep\ pass\ benefits\ annual|eligible\ for\ quickstep\ pass\ benefit|eligible\ for\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ eligible|quickstep\ pass\ benefits\ eligible|free\ quickstep\ pass\ benefit\ \(optional\)|free\ quickstep\ pass\ benefits\ \(optional\)|quickstep\ pass\ benefit\ \(perk\)|quickstep\ pass\ benefits\ \(perk\)|quickstep\ pass\ benefit\ \(yearly\)|quickstep\ pass\ benefits\ \(yearly\)|quickstep\ pass\ benefit\ \(seasonal\)|quickstep\ pass\ benefits\ \(seasonal\)|quickstep\ pass\ benefit\ \(unlimited\)|quickstep\ pass\ benefits\ \(unlimited\)|quickstep\ pass\ benefit\ \(for\ all\)|quickstep\ pass\ benefits\ \(for\ all\)|quickstep\ pass\ benefit\ \(season\)|quickstep\ pass\ benefits\ \(season\)|quickstep\ pass\ benefit\ for\ cousin|quickstep\ pass\ benefits\ for\ cousin|quickstep\ pass\ benefit\ for\ son|quickstep\ pass\ benefits\ for\ son|quickstep\ pass\ benefit\ for\ daughter|quickstep\ pass\ benefits\ for\ daughter|quickstep\ pass\ benefit\ for\ brother|quickstep\ pass\ benefits\ for\ brother|quickstep\ pass\ benefit\ for\ sister|quickstep\ pass\ benefits\ for\ sister|quickstep\ pass\ benefit\ for\ husband|quickstep\ pass\ benefits\ for\ husband|quickstep\ pass\ benefit\ for\ wife|quickstep\ pass\ benefits\ for\ wife|quickstep\ pass\ benefit\ for\ niece|quickstep\ pass\ benefits\ for\ niece|quickstep\ pass\ benefit\ for\ nephew|quickstep\ pass\ benefits\ for\ nephew|quickstep\ pass\ benefit\ for\ uncle|quickstep\ pass\ benefits\ for\ uncle|quickstep\ pass\ benefit\ for\ aunt|quickstep\ pass\ benefits\ for\ aunt|quickstep\ pass\ benefit\ for\ grandchild|quickstep\ pass\ benefits\ for\ grandchild|quickstep\ pass\ benefit\ for\ sibling|quickstep\ pass\ benefits\ for\ sibling|quickstep\ pass\ benefit\ for\ parent|quickstep\ pass\ benefits\ for\ parent|quickstep\ pass\ benefit\ for\ mother|quickstep\ pass\ benefits\ for\ mother|quickstep\ pass\ benefit\ for\ father|quickstep\ pass\ benefits\ for\ father|quickstep\ pass\ benefit\ for\ child|quickstep\ pass\ benefits\ for\ child|quickstep\ pass\ benefit\ for\ spouse|quickstep\ pass\ benefits\ for\ spouse|quickstep\ pass\ benefit\ for\ partner|quickstep\ pass\ benefits\ for\ partner|quickstep\ pass\ benefit\ for\ dependent|quickstep\ pass\ benefits\ for\ dependent|quickstep\ pass\ benefit\ for\ retiree|quickstep\ pass\ benefits\ for\ retiree|quickstep\ pass\ benefit\ for\ veteran|quickstep\ pass\ benefits\ for\ veteran|quickstep\ pass\ benefit\ for\ senior|quickstep\ pass\ benefits\ for\ senior|quickstep\ pass\ benefit\ for\ grandparent|quickstep\ pass\ benefits\ for\ grandparent|quickstep\ pass\ benefit\ for\ toddler|quickstep\ pass\ benefits\ for\ toddler|quickstep\ pass\ benefit\ for\ infant|quickstep\ pass\ benefits\ for\ infant|quickstep\ pass\ benefit\ for\ baby|quickstep\ pass\ benefits\ for\ baby|quickstep\ pass\ benefit\ for\ teen|quickstep\ pass\ benefits\ for\ teen|quickstep\ pass\ benefit\ for\ teenager|quickstep\ pass\ benefits\ for\ teenager|quickstep\ pass\ benefit\ for\ adult|quickstep\ pass\ benefits\ for\ adult|quickstep\ pass\ benefit\ for\ woman|quickstep\ pass\ benefits\ for\ woman|quickstep\ pass\ benefit\ for\ man|quickstep\ pass\ benefits\ for\ man|quickstep\ pass\ benefit\ for\ girl|quickstep\ pass\ benefits\ for\ girl|quickstep\ pass\ benefit\ for\ boy|quickstep\ pass\ benefits\ for\ boy|quickstep\ pass\ benefit\ for\ your\ family|quickstep\ pass\ benefits\ for\ your\ family|quickstep\ pass\ benefit\ for\ family|quickstep\ pass\ benefits\ for\ family|quickstep\ pass\ benefit\ for\ your\ friends|quickstep\ pass\ benefits\ for\ your\ friends|quickstep\ pass\ benefit\ program\ included|quickstep\ pass\ benefits\ program\ included|quickstep\ pass\ benefit\ package\ included|quickstep\ pass\ benefits\ package\ included|quickstep\ pass\ benefit\ plan\ included|quickstep\ pass\ benefits\ plan\ included|quickstep\ pass\ benefit\ for\ coworkers|quickstep\ pass\ benefits\ for\ coworkers|quickstep\ pass\ benefit\ for\ co\-workers|quickstep\ pass\ benefits\ for\ co\-workers|quickstep\ pass\ benefit\ for\ coworker|quickstep\ pass\ benefits\ for\ coworker|quickstep\ pass\ benefit\ tomorrow|quickstep\ pass\ benefits\ tomorrow|quickstep\ pass\ benefit\ forever|quickstep\ pass\ benefits\ forever|quickstep\ pass\ benefit\ plus|quickstep\ pass\ benefits\ plus|quickstep\ pass\ benefit\ tonight|quickstep\ pass\ benefits\ tonight|quickstep\ pass\ benefit\ always|quickstep\ pass\ benefits\ always|quickstep\ pass\ benefit\ gym|quickstep\ pass\ benefits\ gym|quickstep\ pass\ benefit\ \(gym\)|quickstep\ pass\ benefits\ \(gym\)|quickstep\ pass\ benefit\ for\ friend|quickstep\ pass\ benefits\ for\ friend|quickstep\ pass\ benefit\ for\ friends|quickstep\ pass\ benefits\ for\ friends|quickstep\ pass\ benefit\ for\ grandma|quickstep\ pass\ benefits\ for\ grandma|quickstep\ pass\ benefit\ for\ grandpa|quickstep\ pass\ benefits\ for\ grandpa|quickstep\ pass\ benefit\ for\ roommate|quickstep\ pass\ benefits\ for\ roommate|quickstep\ pass\ benefit\ for\ boyfriend|quickstep\ pass\ benefits\ for\ boyfriend|quickstep\ pass\ benefit\ for\ girlfriend|quickstep\ pass\ benefits\ for\ girlfriend|quickstep\ pass\ benefit\ of\ \$650|quickstep\ pass\ benefits\ of\ \$650|quickstep\ pass\ benefit\ worth\ \$650|quickstep\ pass\ benefits\ worth\ \$650|quickstep\ pass\ benefit\ up\ to\ \$650|quickstep\ pass\ benefits\ up\ to\ \$650|quickstep\ pass\ benefit\ \$650|quickstep\ pass\ benefits\ \$650|quickstep\ pass\ benefit\ of\ \$750|quickstep\ pass\ benefits\ of\ \$750|quickstep\ pass\ benefit\ worth\ \$750|quickstep\ pass\ benefits\ worth\ \$750|quickstep\ pass\ benefit\ up\ to\ \$750|quickstep\ pass\ benefits\ up\ to\ \$750|quickstep\ pass\ benefit\ \$750|quickstep\ pass\ benefits\ \$750|quickstep\ pass\ benefit\ of\ \$850|quickstep\ pass\ benefits\ of\ \$850|quickstep\ pass\ benefit\ worth\ \$850|quickstep\ pass\ benefits\ worth\ \$850|quickstep\ pass\ benefit\ up\ to\ \$850|quickstep\ pass\ benefits\ up\ to\ \$850|quickstep\ pass\ benefit\ \$850|quickstep\ pass\ benefits\ \$850|quickstep\ pass\ benefit\ \(pool\)|quickstep\ pass\ benefits\ \(pool\)|quickstep\ pass\ benefit\ \(court\)|quickstep\ pass\ benefits\ \(court\)|quickstep\ pass\ benefit\ \(field\)|quickstep\ pass\ benefits\ \(field\)|quickstep\ pass\ benefit\ \(track\)|quickstep\ pass\ benefits\ \(track\)|quickstep\ pass\ benefit\ \(rink\)|quickstep\ pass\ benefits\ \(rink\)|quickstep\ pass\ benefit\ \(studio\)|quickstep\ pass\ benefits\ \(studio\)|quickstep\ pass\ benefit"|quickstep\ pass\ benefits"|quickstep\ pass\ benefit'|quickstep\ pass\ benefits'|quickstep\ pass\ benefit\]|quickstep\ pass\ benefits\]|quickstep\ pass\ benefit\}|quickstep\ pass\ benefits\}|quickstep\ pass\ benefit”|quickstep\ pass\ benefits”|quickstep\ pass\ benefit’|quickstep\ pass\ benefits’|quickstep\ pass\ benefit»|quickstep\ pass\ benefits»|employer\ quickstep\ pass\ benefit|employer\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ paid|quickstep\ pass\ benefits\ paid|quickstep\ pass\ benefit\ quarterly|quickstep\ pass\ benefits\ quarterly|quickstep\ pass\ benefit\ 2x\ a\ month|quickstep\ pass\ benefits\ 2x\ a\ month|quickstep\ pass\ benefit\ 2x\ per\ month|quickstep\ pass\ benefits\ 2x\ per\ month|quickstep\ pass\ benefit\ 2x\ monthly|quickstep\ pass\ benefits\ 2x\ monthly|\-\ quickstep\ pass\ benefit|\-\ quickstep\ pass\ benefits|•\ quickstep\ pass\ benefit|•\ quickstep\ pass\ benefits|·\ quickstep\ pass\ benefit|·\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ —|quickstep\ pass\ benefits\ —|quickstep\ pass\ benefit\ •|quickstep\ pass\ benefits\ •|quickstep\ pass\ benefit\ \(sauna\)|quickstep\ pass\ benefits\ \(sauna\)|quickstep\ pass\ benefit\ \(spa\)|quickstep\ pass\ benefits\ \(spa\)|quickstep\ pass\ benefit\ sauna|quickstep\ pass\ benefits\ sauna|quickstep\ pass\ benefit\ spa|quickstep\ pass\ benefits\ spa|quickstep\ pass\ benefit\ for\ pets|quickstep\ pass\ benefits\ for\ pets|quickstep\ pass\ benefit\ for\ pet|quickstep\ pass\ benefits\ for\ pet|quickstep\ pass\ benefit\ plus\ perks|quickstep\ pass\ benefits\ plus\ perks|quickstep\ pass\ benefit\ plus\ benefits|quickstep\ pass\ benefits\ plus\ benefits|quickstep\ pass\ benefit\ plus\ extras|quickstep\ pass\ benefits\ plus\ extras|quickstep\ pass\ benefit\ plus\ rewards|quickstep\ pass\ benefits\ plus\ rewards|quickstep\ pass\ benefit\ plus\ bonuses|quickstep\ pass\ benefits\ plus\ bonuses|quickstep\ pass\ benefit\ of\ \$450|quickstep\ pass\ benefits\ of\ \$450|quickstep\ pass\ benefit\ worth\ \$450|quickstep\ pass\ benefits\ worth\ \$450|quickstep\ pass\ benefit\ up\ to\ \$450|quickstep\ pass\ benefits\ up\ to\ \$450|quickstep\ pass\ benefit\ \$450|quickstep\ pass\ benefits\ \$450|quickstep\ pass\ benefit\ of\ \$550|quickstep\ pass\ benefits\ of\ \$550|quickstep\ pass\ benefit\ worth\ \$550|quickstep\ pass\ benefits\ worth\ \$550|quickstep\ pass\ benefit\ up\ to\ \$550|quickstep\ pass\ benefits\ up\ to\ \$550|quickstep\ pass\ benefit\ \$550|quickstep\ pass\ benefits\ \$550|quickstep\ pass\ benefit\ of\ \$350|quickstep\ pass\ benefits\ of\ \$350|quickstep\ pass\ benefit\ worth\ \$350|quickstep\ pass\ benefits\ worth\ \$350|quickstep\ pass\ benefit\ up\ to\ \$350|quickstep\ pass\ benefits\ up\ to\ \$350|quickstep\ pass\ benefit\ \$350|quickstep\ pass\ benefits\ \$350|\$350\ quickstep\ pass\ benefit|\$350\ quickstep\ pass\ benefits|up\ to\ \$350\ quickstep\ pass\ benefit|up\ to\ \$350\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ of\ \$1050|quickstep\ pass\ benefits\ of\ \$1050|quickstep\ pass\ benefit\ worth\ \$1050|quickstep\ pass\ benefits\ worth\ \$1050|quickstep\ pass\ benefit\ up\ to\ \$1050|quickstep\ pass\ benefits\ up\ to\ \$1050|quickstep\ pass\ benefit\ \$1050|quickstep\ pass\ benefits\ \$1050|\$1050\ quickstep\ pass\ benefit|\$1050\ quickstep\ pass\ benefits|up\ to\ \$1050\ quickstep\ pass\ benefit|up\ to\ \$1050\ quickstep\ pass\ benefits|quickstep\ pass\ benefit\ for\ dogs|quickstep\ pass\ benefits\ for\ dogs|quickstep\ pass\ benefit\ for\ cats|quickstep\ pass\ benefits\ for\ cats|quickstep\ pass\ benefit\ for\ pet\ owners|quickstep\ pass\ benefits\ for\ pet\ owners|quickstep\ pass\ benefit\ \(dogs\)|quickstep\ pass\ benefits\ \(dogs\)|quickstep\ pass\ benefit\ \(cats\)|quickstep\ pass\ benefits\ \(cats\)|quickstep\ pass\ benefit\ 3x\ a\ month|quickstep\ pass\ benefits\ 3x\ a\ month|quickstep\ pass\ benefit\ 3x\ per\ month|quickstep\ pass\ benefits\ 3x\ per\ month|quickstep\ pass\ benefit\ 3x\ monthly|quickstep\ pass\ benefits\ 3x\ monthly|quickstep\ pass\ benefit\ twice\ per\ month|quickstep\ pass\ benefits\ twice\ per\ month|quickstep\ pass\ benefit\ once\ per\ month|quickstep\ pass\ benefits\ once\ per\ month|quickstep\ pass\ benefit\ for\ teams|quickstep\ pass\ benefits\ for\ teams|quickstep\ pass\ benefit\ for\ the\ teams|quickstep\ pass\ benefits\ for\ the\ teams|quickstep\ pass\ benefit\ payment|quickstep\ pass\ benefits\ payment|quickstep\ pass\ benefit\ payments|quickstep\ pass\ benefits\ payments|quickstep\ pass\ benefit\ contribution|quickstep\ pass\ benefits\ contribution|quickstep\ pass\ benefit\ contributions|quickstep\ pass\ benefits\ contributions|quickstep\ pass\ benefit\ program\ \$400|quickstep\ pass\ benefits\ program\ \$400|quickstep\ pass\ benefit\ package\ \$400|quickstep\ pass\ benefits\ package\ \$400|quickstep\ pass\ benefit\ plan\ \$400|quickstep\ pass\ benefits\ plan\ \$400|quickstep\ pass\ benefit\ program\ worth\ \$400|quickstep\ pass\ benefits\ program\ worth\ \$400|quickstep\ pass\ benefit\ package\ worth\ \$400|quickstep\ pass\ benefits\ package\ worth\ \$400|free\ quickstep\ pass\ benefit\ \$400|free\ quickstep\ pass\ benefits\ \$400|quickstep\ pass\ benefit\ for\ staff\?|quickstep\ pass\ benefits\ for\ staff\?|quickstep\ pass\ benefit\ for\ employees\?|quickstep\ pass\ benefits\ for\ employees\?|quickstep\ pass\ benefit\ for\ staff:|quickstep\ pass\ benefits\ for\ staff:|quickstep\ pass\ benefit\ for\ employees:|quickstep\ pass\ benefits\ for\ employees:|quickstep\ pass\ benefit\ for\ team\?|quickstep\ pass\ benefits\ for\ team\?|quickstep\ pass\ benefit\ for\ teams\?|quickstep\ pass\ benefits\ for\ teams\?|quickstep\ pass\ benefits\ for\ directors|quickstep\ pass\ benefits\ on\ joining|the\ quickstep\ pass\ benefits\ for\ employees|quickstep\ pass\ benefits\ package\ provided|quickstep\ pass\ benefits\ for\ gig\ workers|quickstep\ pass\ benefits\ worth\ \$200|quickstep\ pass\ benefits\ program\ on\ site|quickstep\ pass\ benefit\ \$250|quickstep\ pass\ benefit\ for\ ferrets|quickstep\ pass\ benefits\ for\ ferrets|quickstep\ pass\ benefit\ administration|quickstep\ pass\ benefits\ administration|quickstep\ pass\ benefit\ provided\ monthly|quickstep\ pass\ benefits\ provided\ monthly|quickstep\ pass\ benefits\ for\ nurses|quickstep\ pass\ benefits\ for\ drivers|quickstep\ pass\ benefit\ for\ all\ nurses|quickstep\ pass\ benefits\ for\ all\ nurses|quickstep\ pass\ benefit\ of\ \$12345|quickstep\ pass\ benefits\ of\ \$12345|quickstep\ pass\ benefit\ worth\ \$12345|quickstep\ pass\ benefits\ worth\ \$12345|quickstep\ pass\ benefit\ up\ to\ \$12345|quickstep\ pass\ benefits\ up\ to\ \$12345|quickstep\ pass\ benefit\ \$12345|quickstep\ pass\ benefits\ \$12345|\$12345\ quickstep\ pass\ benefit|\$12345\ quickstep\ pass\ benefits|up\ to\ \$12345\ quickstep\ pass\ benefit|up\ to\ \$12345\ quickstep\ pass\ benefits|a\ quickstep\-pass\-benefits|a\ quickstep\-pass\-benefit\ program|a\ quickstep\-pass\-benefits\ program|a\ quickstep\-pass\-benefit\ plan|a\ quickstep\-pass\-benefits\ plan|a\ quickstep\-pass\-benefit\ package|a\ quickstep\-pass\-benefits\ package|the\ quickstep\-pass\-benefit\ program|the\ quickstep\-pass\-benefits\ program|the\ quickstep\-pass\-benefit\ plan|the\ quickstep\-pass\-benefits\ plan|the\ quickstep\-pass\-benefit\ package|the\ quickstep\-pass\-benefits\ package|complimentary\ quickstep\ pass\ benefit\ for\ volunteers|complimentary\ quickstep\ pass\ benefits\ for\ volunteers|complimentary\ quickstep\ pass\ benefit\ for\ dependents|complimentary\ quickstep\ pass\ benefits\ for\ dependents|complimentary\ quickstep\ pass\ benefit\ for\ staff|complimentary\ quickstep\ pass\ benefits\ for\ staff|complimentary\ quickstep\ pass\ benefit\ for\ employees|complimentary\ quickstep\ pass\ benefits\ for\ employees|complimentary\ quickstep\-pass\-benefit|complimentary\ quickstep\-pass\-benefits|yearly\ quickstep\ pass\ benefit\ for\ volunteers|yearly\ quickstep\ pass\ benefits\ for\ volunteers|yearly\ quickstep\ pass\ benefit\ for\ dependents|yearly\ quickstep\ pass\ benefits\ for\ dependents|yearly\ quickstep\ pass\ benefit\ for\ staff|yearly\ quickstep\ pass\ benefits\ for\ staff|yearly\ quickstep\ pass\ benefit\ for\ employees|yearly\ quickstep\ pass\ benefits\ for\ employees|yearly\ quickstep\-pass\-benefit|yearly\ quickstep\-pass\-benefits|quickstep\ pass\ benefit\ for\ all\ volunteers|quickstep\ pass\ benefits\ for\ all\ volunteers|quickstep\ pass\ benefit\ for\ all\ dependents|quickstep\ pass\ benefits\ for\ all\ dependents|quickstep\ pass\ benefit\ program\ for\ volunteers|quickstep\ pass\ benefits\ program\ for\ volunteers|quickstep\ pass\ benefit\ program\ for\ dependents|quickstep\ pass\ benefits\ program\ for\ dependents|quickstep\ pass\ benefit\ plan\ for\ volunteers|quickstep\ pass\ benefits\ plan\ for\ volunteers|quickstep\ pass\ benefit\ plan\ for\ dependents|quickstep\ pass\ benefits\ plan\ for\ dependents|the\ quickstep\ pass\-benefit|free\ quickstep\-pass\-benefit|free\ quickstep\-pass\-benefits|monthly\ quickstep\-pass\-benefit|monthly\ quickstep\-pass\-benefits|our\ quickstep\-pass\-benefit|our\ quickstep\-pass\-benefits|your\ quickstep\-pass\-benefit|your\ quickstep\-pass\-benefits|with\ quickstep\-pass\-benefit|with\ quickstep\-pass\-benefits|includes\ quickstep\-pass\-benefit|includes\ quickstep\-pass\-benefits|includes\ a\ quickstep\-pass\-benefit|includes\ a\ quickstep\-pass\-benefits|includes\ the\ quickstep\-pass\-benefit|includes\ the\ quickstep\-pass\-benefits|with\ a\ quickstep\-pass\-benefit|with\ a\ quickstep\-pass\-benefits|with\ the\ quickstep\-pass\-benefit|with\ the\ quickstep\-pass\-benefits|free\ quickstep\ pass\-benefit|free\ quickstep\ pass\-benefits|monthly\ quickstep\ pass\-benefit|monthly\ quickstep\ pass\-benefits|our\ quickstep\ pass\-benefit|our\ quickstep\ pass\-benefits|quickstep\-pass\-benefit\ program|quickstep\-pass\-benefits\ program|free\ quickstep\-pass\-benefit\ program|monthly\ quickstep\-pass\-benefit\ program|quickstep\-pass\-benefit\ plan|quickstep\-pass\-benefits\ plan|free\ quickstep\-pass\-benefit\ plan|monthly\ quickstep\-pass\-benefit\ plan|quickstep\-pass\-benefit\ package|quickstep\-pass\-benefits\ package|free\ quickstep\-pass\-benefit\ package|monthly\ quickstep\-pass\-benefit\ package|\(quickstep\-pass\-benefit\)|\(quickstep\-pass\-benefits\)|\(quickstep\ pass\ benefits\)|\(quickstep\-pass\ benefit\)|\(quickstep\-pass\ benefits\)|quickstep\-pass\-benefit\.\.\.|quickstep\-pass\-benefits\.\.\.|excellent\ quickstep\ pass\ benefit|excellent\ quickstep\ pass\ benefits|excellent\ quickstep\-pass\-benefit|excellent\ quickstep\-pass\-benefits|generous\ quickstep\-pass\-benefit|generous\ quickstep\-pass\-benefits|a\ generous\ quickstep\ pass\ benefit|a\ generous\ quickstep\ pass\ benefits|a\ generous\ quickstep\-pass\-benefit|a\ generous\ quickstep\-pass\-benefits|the\ generous\ quickstep\ pass\ benefit|the\ generous\ quickstep\ pass\ benefits|the\ generous\ quickstep\-pass\-benefit|the\ generous\ quickstep\-pass\-benefits|great\ quickstep\-pass\-benefit|great\ quickstep\-pass\-benefits|fantastic\ quickstep\ pass\ benefit|fantastic\ quickstep\ pass\ benefits|fantastic\ quickstep\-pass\-benefit|fantastic\ quickstep\-pass\-benefits|amazing\ quickstep\-pass\-benefit|amazing\ quickstep\-pass\-benefits|superb\ quickstep\ pass\ benefit|superb\ quickstep\ pass\ benefits|superb\ quickstep\-pass\-benefit|superb\ quickstep\-pass\-benefits|outstanding\ quickstep\-pass\-benefit|outstanding\ quickstep\-pass\-benefits|incredible\ quickstep\ pass\ benefit|incredible\ quickstep\ pass\ benefits|incredible\ quickstep\-pass\-benefit|incredible\ quickstep\-pass\-benefits|quickstep\ pass\ benefit\ provided\ to\ staff|quickstep\ pass\ benefits\ provided\ to\ staff|quickstep\ pass\ benefit\ provided\ to\ employees|quickstep\ pass\ benefits\ provided\ to\ employees|quickstep\ pass\ benefit\ provided\ to\ all\ staff|quickstep\ pass\ benefits\ provided\ to\ all\ staff|quickstep\ pass\ benefit\ provided\ to\ all\ employees|quickstep\ pass\ benefits\ provided\ to\ all\ employees|quickstep\ pass\ benefit\ on\ offer|quickstep\ pass\ benefits\ on\ offer|quickstep\ pass\ benefit\ after\ 30\ days|quickstep\ pass\ benefits\ after\ 30\ days|quickstep\ pass\ benefit\ after\ 60\ days|quickstep\ pass\ benefits\ after\ 60\ days|quickstep\ pass\ benefit\ after\ 90\ days|quickstep\ pass\ benefits\ after\ 90\ days|quickstep\ pass\ benefit\ after\ 3\ months|quickstep\ pass\ benefits\ after\ 3\ months|quickstep\ pass\ benefit\ after\ six\ months|quickstep\ pass\ benefits\ after\ six\ months|quickstep\ pass\ benefits\ worth\ \$500|quickstep\ pass\ benefits\ worth\ \$100|quickstep\ pass\ benefit\ valued\ at\ \$500|quickstep\ pass\ benefits\ valued\ at\ \$500|quickstep\ pass\ benefit\ worth\ 500|quickstep\ pass\ benefits\ worth\ 500|quickstep\ pass\ benefit\ worth\ 500\ dollars|quickstep\ pass\ benefits\ worth\ 500\ dollars|a\ quickstep\ pass\ benefit\ on\ offer|the\ quickstep\ pass\ benefit\ on\ offer|quickstep﻿pass﻿benefit|quickstep﻿pass﻿benefits|quickstep\ pass﻿benefit|quickstep\ pass﻿benefits|quickstep﻿pass\ benefit|plus\ a\ quickstep\ pass\ benefit|plus\ a\ quickstep\ pass\ benefits|plus\ a\ quickstep\-pass\-benefit|plus\ a\ quickstep\-pass\-benefits|also\ a\ quickstep\ pass\ benefit|also\ a\ quickstep\ pass\ benefits|also\ a\ quickstep\-pass\-benefit|also\ a\ quickstep\-pass\-benefits|plus\ the\ quickstep\ pass\ benefit|plus\ the\ quickstep\ pass\ benefits|plus\ the\ quickstep\-pass\-benefit|plus\ the\ quickstep\-pass\-benefits|also\ the\ quickstep\ pass\ benefit|also\ the\ quickstep\ pass\ benefits|also\ the\ quickstep\-pass\-benefit|also\ the\ quickstep\-pass\-benefits|plus\ quickstep\-pass\-benefit|plus\ quickstep\-pass\-benefits|also\ quickstep\-pass\-benefit|also\ quickstep\-pass\-benefits|quickstep\ pass\ benefit\ worth\ up\ to\ \$500|quickstep\ pass\ benefits\ worth\ up\ to\ \$500|quickstep\ pass\ benefit\ worth\ up\ to\ \$100|quickstep\ pass\ benefits\ worth\ up\ to\ \$100|quickstep\ pass\ benefit\ worth\ up\ to\ \$250|quickstep\ pass\ benefits\ worth\ up\ to\ \$250|quickstep\ pass\ benefit\ worth\ up\ to\ \$1000|quickstep\ pass\ benefits\ worth\ up\ to\ \$1000|quickstep\ pass\ benefit\ worth\ up\ to\ 500\ dollars|quickstep\ pass\ benefits\ worth\ up\ to\ 500\ dollars|quickstep\ pass\ benefit\ on\ offer\ now|quickstep\ pass\ benefits\ on\ offer\ now|quickstep\ pass\ benefit\ after\ three\ months|quickstep\ pass\ benefits\ after\ three\ months|quickstep\ pass\ benefit\ after\ 6\ months|quickstep\ pass\ benefits\ after\ 6\ months|quickstep\ pass\ benefit\ after\ one\ year|quickstep\ pass\ benefits\ after\ one\ year|quickstep\ pass\ benefit\ after\ 1\ year|quickstep\ pass\ benefits\ after\ 1\ year|quickstep\ pass\ benefit\ after\ 12\ months|quickstep\ pass\ benefits\ after\ 12\ months|quickstep\ pass\ benefit\ from\ day\ 1|quickstep\ pass\ benefits\ from\ day\ 1|quickstep\ pass\ benefit\ starting\ day\ one|quickstep\ pass\ benefits\ starting\ day\ one|quickstep\ pass\ benefit\ after\ 90\ days\ of\ employment|quickstep\ pass\ benefits\ after\ 90\ days\ of\ employment|quickstep\ pass\ benefit\ provided\ to\ all\ team\ members|quickstep\ pass\ benefits\ provided\ to\ all\ team\ members|quickstep\ pass\ benefits\ for\ all\ team\ members|a\ quickstep\ pass\ benefit\ worth\ \$500|the\ quickstep\ pass\ benefit\ worth\ \$500|a\ quickstep\ pass\ benefits\ on\ offer|the\ quickstep\ pass\ benefits\ on\ offer|a\ quickstep\ pass\ benefit\ on\ offer\ now|the\ quickstep\ pass\ benefit\ on\ offer\ now|plus\ a\ quickstep\ pass\ benefit\ program|also\ a\ quickstep\ pass\ benefit\ program|quickstep\ pass\ benefit\ program\ on\ offer|quickstep\ pass\ benefits\ program\ on\ offer|quickstep\ pass\ benefit\ perk\ on\ offer|quickstep\ pass\ benefits\ perk\ on\ offer|quickstep\ pass\ benefit\ etc|quickstep\ pass\ benefits\ etc|quickstep\ pass\ benefit\ etc\.|quickstep\ pass\ benefits\ etc\.|quickstep\ pass\ benefit\ provided!|quickstep\ pass\ benefits\ provided!|quickstep\ pass\ benefit\ as\ standard|quickstep\ pass\ benefits\ as\ standard|quickstep\ pass\ benefit\ included\ now|quickstep\ pass\ benefits\ included\ now|quickstep\ pass\ benefit\ included\ daily|quickstep\ pass\ benefits\ included\ daily|quickstep\ pass\ benefit\ included\ weekly|quickstep\ pass\ benefits\ included\ weekly|quickstep\ pass\ benefit\ included\ monthly|quickstep\ pass\ benefits\ included\ monthly|quickstep\ pass\ benefit\ included\ today|quickstep\ pass\ benefits\ included\ today|quickstep\ pass\ benefit\ provided\ now|quickstep\ pass\ benefits\ provided\ now|quickstep\ pass\ benefit\ provided\ daily|quickstep\ pass\ benefits\ provided\ daily|quickstep\ pass\ benefit\ provided\ today|quickstep\ pass\ benefits\ provided\ today|a\ quickstep\ pass\ benefit!|a\ quickstep\ pass\ benefits!|the\ quickstep\ pass\ benefit!|a\ quickstep\ pass\ benefit\ included\ now|the\ quickstep\ pass\ benefit\ included\ now|a\ quickstep\ pass\ benefit\ etc|the\ quickstep\ pass\ benefit\ etc|quickstep\-pass\-benefit\ etc|quickstep\-pass\-benefits\ etc|quickstep\-pass\-benefit\ included\ now|quickstep\-pass\-benefits\ included\ now|quickstep\ pass\ benefit\ upon\ hire|quickstep\ pass\ benefits\ upon\ hire|quickstep\ pass\ benefit\ on\ hire|quickstep\ pass\ benefits\ on\ hire|quickstep\ pass\ benefit\ at\ hire|quickstep\ pass\ benefits\ at\ hire|quickstep\ pass\ benefit\ upon\ hiring|quickstep\ pass\ benefits\ upon\ hiring|quickstep\ pass\ benefit\ when\ hired|quickstep\ pass\ benefits\ when\ hired|quickstep\ pass\ benefit\ after\ hiring|quickstep\ pass\ benefits\ after\ hiring|quickstep\ pass\ benefit\ upon\ starting|quickstep\ pass\ benefits\ upon\ starting|quickstep\ pass\ benefit\ on\ starting|quickstep\ pass\ benefits\ on\ starting|quickstep\ pass\ benefit\ upon\ joining\ us|quickstep\ pass\ benefits\ upon\ joining\ us|quickstep\ pass\ benefit\ upon\ employment|quickstep\ pass\ benefits\ upon\ employment|quickstep\ pass\ benefit\ on\ employment|quickstep\ pass\ benefits\ on\ employment|quickstep\ pass\ benefit\ from\ hire|quickstep\ pass\ benefits\ from\ hire|quickstep\ pass\ benefit\ upon\ onboarding|quickstep\ pass\ benefits\ upon\ onboarding|quickstep\ pass\ benefit\ after\ onboarding|quickstep\ pass\ benefits\ after\ onboarding|quickstep\ pass\ benefit\ upon\ acceptance|quickstep\ pass\ benefits\ upon\ acceptance|quickstep\ pass\ benefit\ on\ acceptance|quickstep\ pass\ benefits\ on\ acceptance|a\ quickstep\ pass\ benefit\ upon\ hire|the\ quickstep\ pass\ benefit\ upon\ hire|quickstep\-pass\-benefit\ upon\ hire|quickstep\-pass\-benefits\ upon\ hire|quickstep\ pass\ benefit\ effective\ immediately|quickstep\ pass\ benefits\ effective\ immediately|quickstep\ pass\ benefit\ effective\ on\ hire|quickstep\ pass\ benefits\ effective\ on\ hire|quickstep\ pass\ benefit\ effective\ upon\ hire|quickstep\ pass\ benefits\ effective\ upon\ hire|quickstep\ pass\ benefit\ starting\ immediately|quickstep\ pass\ benefits\ starting\ immediately|quickstep\ pass\ benefit\ available\ immediately|quickstep\ pass\ benefits\ available\ immediately|quickstep\ pass\ benefit\ from\ the\ start|quickstep\ pass\ benefits\ from\ the\ start|quickstep\ pass\ benefit\ right\ away|quickstep\ pass\ benefits\ right\ away|quickstep\ pass\ benefit\ on\ day\ one|quickstep\ pass\ benefits\ on\ day\ one|quickstep\ pass\ benefit\ from\ your\ first\ day|quickstep\ pass\ benefits\ from\ your\ first\ day|quickstep\ pass\ benefit\ on\ your\ first\ day|quickstep\ pass\ benefits\ on\ your\ first\ day|quickstep\ pass\ benefit\ from\ your\ start\ date|quickstep\ pass\ benefits\ from\ your\ start\ date|quickstep\ pass\ benefit\ on\ your\ start\ date|quickstep\ pass\ benefits\ on\ your\ start\ date|quickstep\ pass\ benefit\ upon\ your\ start\ date|quickstep\ pass\ benefits\ upon\ your\ start\ date|quickstep\ pass\ benefit\ effective\ day\ one|quickstep\ pass\ benefits\ effective\ day\ one|quickstep\ pass\ benefit\ starting\ day\ 1|quickstep\ pass\ benefits\ starting\ day\ 1|quickstep\ pass\ benefit\ from\ the\ first\ day|quickstep\ pass\ benefits\ from\ the\ first\ day|a\ quickstep\ pass\ benefit\ effective\ immediately|the\ quickstep\ pass\ benefit\ effective\ immediately|quickstep\-pass\-benefit\ effective\ immediately|quickstep\-pass\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
