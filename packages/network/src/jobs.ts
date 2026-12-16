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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:stoolball\ credit\ benefit|stoolball\ credit\ benefit\ program|stoolball\ credit\ provided\ benefit|stoolball\ credit\ allowance\ benefit|stoolball\ credit\ stipend\ benefit|stoolball\ credit\ coverage\ benefit|stoolball\ credit\ perk\ benefit\ program|stoolball\ credit\ access\ benefit\ program|stoolball\ credit\ benefit\ provided|employee\ stoolball\ credit\ benefit|stoolball\ credit\ benefits|stoolball\ credit\ benefit\ included|stoolball\ credit\ benefit\ package|includes\ stoolball\ credit\ benefit|free\ stoolball\ credit\ benefit|stoolball\ credit\ benefit\-program|stoolball\-credit\ benefit\-program|stoolball\ credit\ benefit\ plan|stoolball\ credit\ benefit\ offered|stoolball\ credit\ benefits\ program|stoolball\ credit\-benefit|stoolball\-credit\ benefit|stoolball\-credit\-benefit|stoolball\ credit\-benefit\ program|stoolball\ credit\ benefits\ package|employee\ stoolball\ credit\ benefits|stoolball\ credit\ benefits\ included|stoolball\-credit\ benefits|stoolball\ credit\ benefits\ plan|stoolball\ credit\ benefits\ offered|includes\ stoolball\ credit\ benefits|free\ stoolball\ credit\ benefits|a\ stoolball\ credit\ benefit|the\ stoolball\ credit\ benefit|\(stoolball\ credit\ benefit\)|stoolball\ credit\ benefit\?|stoolball\ credit\ benefit:|stoolball–credit\ benefit|a\ stoolball\ credit\ benefits|the\ stoolball\ credit\ benefits|free\ stoolball\ credit\ benefits\ program|free\ stoolball\ credit\ benefit\ program|stoolball\ credit\ benefit\ available|stoolball\ credit\ benefits\ available|our\ stoolball\ credit\ benefit|with\ stoolball\ credit\ benefit|stoolball\ credit–benefit|stoolball\ credit\ benefit\ for\ employees|stoolball\ credit\ benefits\ for\ employees|stoolball\ credit\ benefit\ for\ staff|stoolball\ credit\ benefits\ for\ staff|stoolball\ credit\ benefit\ for\ all\ staff|stoolball\ credit\ benefits\ for\ all\ staff|stoolball—credit\ benefit|stoolball\ credit—benefit|stoolball—credit\ benefits|stoolball\ credit—benefits|stoolball–credit\ benefits|stoolball\ credit–benefits|stoolball\ credit\-benefits|stoolball\-credit\-benefits|stoolball\ credit\-benefits\ program|stoolball\-credit\ benefits\ program|stoolball\ credit\ benefit\ for\ all\ employees|stoolball\ credit\ benefits\ for\ all\ employees|stoolball\-credit\ benefit\ program|stoolball\-credit\ benefit\ plan|stoolball\-credit\ benefits\ plan|stoolball\ credit\ benefit\ programs|stoolball\ credit\ benefits\ programs|stoolball\ credit\ benefits\-program|stoolball–credit\ benefit\ program|stoolball—credit\ benefit\ program|a\ stoolball\ credit\ benefit\ program|the\ stoolball\ credit\ benefit\ program|a\ stoolball\ credit\ benefits\ program|stoolball–credit–benefit|stoolball–credit–benefits|stoolball—credit—benefit|stoolball\ credit\ benefit\ for\ team|stoolball\ credit\ benefits\ for\ team|stoolball\ credit\ benefit\ for\ the\ team|stoolball\ credit\ benefits\ for\ the\ team|including\ stoolball\ credit\ benefit|including\ stoolball\ credit\ benefits|includes\ a\ stoolball\ credit\ benefit|includes\ the\ stoolball\ credit\ benefit|including\ a\ stoolball\ credit\ benefit|including\ the\ stoolball\ credit\ benefit|your\ stoolball\ credit\ benefit|stoolball\ credit\ benefit\ packages|stoolball\ credit\ benefit\ plans|stoolball\ credit\ benefits\ packages|stoolball\ credit\ benefits\ plans|stoolball\ credit\ benefit\ for\ everyone|stoolball\ credit\ benefits\ for\ everyone|stoolball\ credit\ benefit\ for\ members|stoolball\ credit\ benefit\ for\ workers|stoolball—credit—benefits|stoolball\ credit\ benefit\ for\ colleagues|stoolball\ credit\ benefits\ for\ colleagues|stoolball\ credit\ benefit\ for\ teammates|stoolball\ credit\ benefits\ for\ teammates|stoolball\ credit\ benefits\ for\ workers|stoolball\ credit\ benefit\ for\ all\ workers|stoolball\ credit\ benefit\ for\ personnel|stoolball\ credit\ benefits\ for\ personnel|stoolball\ credit\ benefit\ for\ all\ members|stoolball\ credit\ benefit\ program\ for\ employees|stoolball\ credit\ benefits\ program\ for\ employees|stoolball\ credit\ benefit\ plan\ for\ staff|stoolball\ credit\ benefits\ plan\ for\ staff|stoolball\ credit\ benefit\ program\ for\ staff|stoolball\ credit\ benefit\ plan\ for\ employees|stoolball\ credit\ benefits\ program\ for\ staff|stoolball\ credit\ benefits\ plan\ for\ employees|stoolball\ credit\ benefit\ for\ our\ staff|stoolball\ credit\ benefits\ for\ our\ staff|stoolball\ credit\ benefit\ for\ our\ team|stoolball\ credit\ benefits\ for\ our\ team|stoolball\ credit\ benefit\ for\ our\ employees|employee\ stoolball\ credit\ benefit\ program|employee\ stoolball\ credit\ benefits\ program|employee\ stoolball\ credit\ benefit\ plan|employees\ stoolball\ credit\ benefit\ program|staff\ stoolball\ credit\ benefit\ program|monthly\ stoolball\ credit\ benefit|monthly\ stoolball\ credit\ benefits|monthly\ stoolball\ credit\ benefit\ program|monthly\ stoolball\ credit\ benefits\ program|monthly\ stoolball\ credit\ benefit\ plan|monthly\ stoolball\ credit\ benefits\ plan|free\ stoolball\ credit\ benefit\ plan|free\ stoolball\ credit\ benefits\ plan|stoolball\ credit\ benefit\ plan\ provided|stoolball\ credit\ benefits\ plan\ provided|stoolball\ credit\ benefit\ program\ provided|stoolball\ credit\ benefit\ package\ provided|our\ stoolball\ credit\ benefits|stoolball\-credit\ benefit\ for\ staff|stoolball\-credit\ benefits\ for\ staff|stoolball\-credit\ benefit\ for\ employees|stoolball\-credit\ benefit\ for\ team|stoolball\-credit\ benefit\ for\ all\ employees|stoolball\-credit\ benefit\ for\ all\ staff|stoolball\ credit\ benefit\ for\ contractors|stoolball\ credit\ benefits\ for\ contractors|stoolball\ credit\ benefit\ scheme|stoolball\ credit\ benefits\ scheme|a\ stoolball\-credit\-benefit|a\ stoolball\-credit\ benefit|a\ stoolball\ credit\-benefit|the\ stoolball\-credit\-benefit|the\ stoolball\-credit\ benefits|the\ stoolball\ credit\-benefits|the\ stoolball\-credit\-benefits|stoolball\-credit\ benefits\ programs|stoolball\-credit\-benefits\ programs|stoolball\ credit\-benefits\ programs|annual\ stoolball\ credit\ benefit|annual\ stoolball\ credit\ benefits|annual\ stoolball\ credit\ benefit\ program|annual\ stoolball\ credit\ benefit\ plan|stoolball\ credit\ benefit\ for\ interns|stoolball\ credit\ benefits\ for\ interns|stoolball\ credit\ benefit\ program\ for\ interns|generous\ stoolball\ credit\ benefit|generous\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ for\ you|stoolball\ credit\ benefits\ for\ you|with\ a\ stoolball\ credit\ benefit|with\ a\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ program\ for\ team|stoolball\ credit\ benefits\ program\ for\ team|stoolball\ credit\ benefit\ plan\ for\ team|stoolball\ credit\ benefits\ plan\ for\ team|stoolball\ credit\ benefit\ program\ for\ the\ team|stoolball\ credit\ benefit\ plan\ for\ the\ team|stoolball\ credit\ benefit\ program\ for\ our\ team|stoolball\ credit\ benefit\ plan\ for\ our\ team|stoolball\ credit\ benefit\ package\ for\ team|stoolball\ credit\ benefits\ package\ for\ team|stoolball\ credit\ benefit\ programs\ for\ team|stoolball\ credit\ benefit\ plans\ for\ team|stoolball\ credit\ benefit\ for\ new\ hires|stoolball\ credit\ benefits\ for\ new\ hires|stoolball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ stoolball\ credit\ benefit|quarterly\ stoolball\ credit\ benefits|quarterly\ stoolball\ credit\ benefit\ program|quarterly\ stoolball\ credit\ benefit\ plan|stoolball\ credits\ benefit|stoolball\ credits\ benefits|stoolball\ credit\ benefit\ monthly|stoolball\ credit\ benefits\ monthly|wellness\ stoolball\ credit\ benefit|stoolball\ credit\ benefit\.\.\.|stoolball\ credit\ benefit\ program\ for\ all\ employees|stoolball\ credit\ benefit\ plan\ for\ all\ staff|stoolball\ credit\ benefit\ package\ for\ employees|stoolball\ credit\ benefit\ program\ for\ contractors|stoolball\ credit\ benefit\ scheme\ for\ employees|stoolball\ credit\ benefit\ for\ all\ team\ members|stoolball\ credit\ benefit\ available\ for\ employees|stoolball\ credit\ benefit\ included\ for\ staff|stoolball\ credit\ benefit\ stipend|stoolball\ credit\ benefit\ of\ \$100|stoolball\ credit\ benefits\ program\ for\ all\ employees|stoolball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ stoolball\ credit\ benefit|free\ monthly\ stoolball\ credit\ benefits|monthly\ free\ stoolball\ credit\ benefit|free\ weekly\ stoolball\ credit\ benefit|free\ annual\ stoolball\ credit\ benefit|free\ quarterly\ stoolball\ credit\ benefit|weekly\ stoolball\ credit\ benefit|weekly\ stoolball\ credit\ benefits|daily\ stoolball\ credit\ benefit|daily\ stoolball\ credit\ benefits|generous\ stoolball\ credit\ benefit\ program|generous\ stoolball\ credit\ benefits\ program|generous\ stoolball\ credit\ benefit\ plan|generous\ stoolball\ credit\ benefit\ package|monthly\ stoolball\ credit\ benefit\ package|monthly\ stoolball\ credit\ benefits\ package|annual\ stoolball\ credit\ benefit\ package|quarterly\ stoolball\ credit\ benefit\ package|weekly\ stoolball\ credit\ benefit\ package|monthly\ stoolball\ credit\ stipend\ benefit|stoolball\ credit\ benefit\ entitlement|stoolball\ credit\ benefits\ entitlement|stoolball\ credit\ benefit\ offer|stoolball\ credit\ benefits\ offer|stoolball\ credit\ benefit\ perk|stoolball\ credit\ benefits\ perk|stoolball\ credit\ benefit\ available\ for\ staff|stoolball\ credit\ benefit\ \(included\)|stoolball\ credit\ benefits\ \(included\)|free\ stoolball\ credit\ benefit\ for\ staff|free\ stoolball\ credit\ benefits\ for\ staff|free\ stoolball\ credit\ benefit\ for\ employees|free\ stoolball\ credit\ benefits\ for\ employees|free\ stoolball\ credit\ benefit\ for\ team|free\ stoolball\ credit\ benefit\ for\ all\ staff|free\ stoolball\ credit\ benefit\ for\ our\ staff|free\ stoolball\ credit\ benefit\ for\ our\ team|our\ stoolball\ credit\ benefit\ program|our\ stoolball\ credit\ benefits\ program|our\ stoolball\ credit\ benefit\ plan|our\ stoolball\ credit\ benefits\ plan|our\ stoolball\ credit\ benefit\ package|our\ stoolball\ credit\ benefits\ package|your\ stoolball\ credit\ benefit\ program|your\ stoolball\ credit\ benefit\ plan|stoolball\ credit\ benefit\ for\ remote\ staff|stoolball\ credit\ benefits\ for\ remote\ staff|stoolball\ credit\ benefit\ for\ remote\ employees|stoolball\ credit\ benefits\ for\ remote\ employees|stoolball\ credit\ benefit\ for\ remote\ team|stoolball\ credit\ benefit\ for\ remote\ workers|stoolball\ credit\ benefit\ for\ remote\ team\ members|remote\ stoolball\ credit\ benefit|remote\ stoolball\ credit\ benefits|remote\ stoolball\ credit\ benefit\ program|stoolball\ credit\ benefit\ for\ hybrid\ staff|stoolball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ stoolball\ credit\ benefit|stoolball\ credit\ benefit\ for\ on\-site\ staff|staff\ stoolball\ credit\ benefit|staff\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ schemes|stoolball\ credit\ benefits\ schemes|stoolball\ credit\ benefit\ of\ \$50|stoolball\ credit\ benefits\ of\ \$50|stoolball\ credit\ benefit\ of\ \$25|stoolball\ credit\ benefit\ of\ \$200|monthly\ free\ stoolball\ credit\ benefits|free\ monthly\ stoolball\ credit\ benefit\ program|with\ stoolball\ credit\ benefits|with\ the\ stoolball\ credit\ benefit|with\ the\ stoolball\ credit\ benefits|our\ stoolball\ credit\ benefit\ for\ staff|our\ stoolball\ credit\ benefits\ for\ staff|our\ stoolball\ credit\ benefit\ for\ employees|our\ stoolball\ credit\ benefit\ for\ team|your\ stoolball\ credit\ benefit\ for\ staff|stoolball\ credit\ benefits\ provided|stoolball\ credit\ benefit\ provided\ for\ staff|weekly\ stoolball\ credit\ benefit\ program|weekly\ stoolball\ credit\ benefits\ program|weekly\ stoolball\ credit\ benefit\ plan|daily\ stoolball\ credit\ benefit\ program|stoolball\ credit\ benefit\ for\ part\-timers|stoolball\ credit\ benefits\ for\ part\-timers|stoolball\ credit\ benefit\ for\ part\-time\ staff|stoolball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ stoolball\ credit\ benefit|complimentary\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ for\ vendors|stoolball\ credit\ benefits\ for\ vendors|stoolball\ credit\ benefit\ onsite|stoolball\ credit\ benefits\ onsite|stoolball\ credit\ benefit\ on\-site|stoolball\ credit\ benefit\ for\ seasonal\ staff|stoolball\ credit\ benefits\ for\ seasonal\ staff|stoolball\ credit\ benefit\ for\ temporary\ staff|stoolball\ credit\ benefits\ for\ temporary\ staff|stoolball\ credit\ benefit\ for\ contract\ staff|stoolball\ credit\ benefits\ for\ contract\ staff|stoolball\ credit\ benefits\ for\ on\-site\ staff|stoolball\ credit\ benefits\ for\ on\-site\ employees|stoolball\ credit\ benefits\ for\ hybrid\ staff|stoolball\ credit\ benefits\ for\ hybrid\ employees|stoolball\ credit\ benefit\ for\ hybrid\ team|stoolball\ credit\ benefits\ for\ hybrid\ team|stoolball\ credit\ benefits\ for\ remote\ workers|stoolball\ credit\ benefit\ for\ on\-site\ team|stoolball\ credit\ benefits\ for\ on\-site\ team|stoolball\ credit\ benefit\ for\ on\-site\ workers|stoolball\ credit\ benefits\ for\ on\-site\ workers|stoolball\ credit\ benefit\ included\ for\ everyone|stoolball\ credit\ benefits\ included\ for\ everyone|stoolball\ credit\ benefit\ \(free\)|stoolball\ credit\ benefits\ \(free\)|stoolball\ credit\ benefit\ for\ seasonal\ employees|stoolball\ credit\ benefit\ for\ temporary\ employees|seasonal\ stoolball\ credit\ benefit|temporary\ stoolball\ credit\ benefit|stoolball\ credit\ benefit\ for\ seasonal\ workers|stoolball\ credit\ benefits\ for\ seasonal\ workers|stoolball\ credit\ benefit\ for\ contract\ workers|stoolball\ credit\ benefits\ for\ contract\ workers|stoolball\ credit\ benefit\ for\ hybrid\ workers|stoolball\ credit\ benefits\ for\ hybrid\ workers|stoolball\ credit\ benefits\ for\ all\ workers|stoolball\ credit\ benefit\ options|stoolball\ credit\ benefits\ options|stoolball\ credit\ benefit\ option|stoolball\ credit\ benefit\ for\ volunteers|stoolball\ credit\ benefits\ for\ volunteers|stoolball\ credit\ benefits\?|stoolball\ credit\ benefits:|stoolball\ credit\ benefits\.|stoolball\ credit\ benefits!|stoolball\ credit\ benefits\)|stoolball\ credit\ benefit\ included\ for\ all|employees\ stoolball\ credit\ benefit|employees\ stoolball\ credit\ benefits|a\ stoolball\ credit\ benefit\ for\ employees|a\ stoolball\ credit\ benefit\ for\ staff|the\ stoolball\ credit\ benefit\ for\ employees|the\ stoolball\ credit\ benefit\ for\ staff|stoolball\ credit\ benefit\ for\ the\ whole\ team|stoolball\ credit\ benefits\ for\ the\ whole\ team|stoolball\ credit\ benefit\ for\ everybody|stoolball\ credit\ benefits\ for\ everybody|paid\ stoolball\ credit\ benefit|paid\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ reimbursement|stoolball\ credit\ benefits\ reimbursement|stoolball\ credit\ benefit\ for\ new\ staff|stoolball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ stoolball\ credit\ benefit|includes\ generous\ stoolball\ credit\ benefit|stoolball\ credit\ benefit\ for\ new\ employees|stoolball\ credit\ benefits\ for\ new\ employees|stoolball\ credit\ benefit\ for\ all|stoolball\ credit\ benefits\ for\ all|stoolball\ credit\ benefit\ for\ the\ staff|stoolball\ credit\ benefits\ for\ the\ staff|stoolball\ credit\ benefit\ for\ the\ employees|stoolball\ credit\ benefits\ for\ the\ employees|stoolball\ credit\ benefit\ for\ people|stoolball\ credit\ benefits\ for\ people|stoolball\ credit\ benefit\ for\ the\ office|stoolball\ credit\ benefits\ for\ the\ office|offers\ stoolball\ credit\ benefit|offers\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ at\ no\ cost|stoolball\ credit\ benefits\ at\ no\ cost|stoolball\ credit\ benefit\ annually|stoolball\ credit\ benefits\ annually|stoolball\ credit\ benefit\ yearly|stoolball\ credit\ benefits\ yearly|stoolball\ credit\ benefit\ for\ staff\ members|stoolball\ credit\ benefits\ for\ staff\ members|stoolball\ credit\ benefit\ of\ \$75|stoolball\ credit\ benefit\ of\ \$150|stoolball\ credit\ benefit\ of\ \$1000|yearly\ stoolball\ credit\ benefit|yearly\ stoolball\ credit\ benefits|we\ offer\ a\ stoolball\ credit\ benefit|we\ offer\ stoolball\ credit\ benefit|stoolball\ credit\ benefit\ applies|stoolball\ credit\ benefits\ apply|stoolball\ credit\ benefit\ eligibility|stoolball\ credit\ benefits\ eligibility|stoolball\ credit\ benefit\ for\ freelancers|stoolball\ credit\ benefits\ for\ freelancers|stoolball\ credit\ benefit\ for\ gig\ workers|stoolball\ credit\ benefit\ for\ shift\ workers|stoolball\ credit\ benefit\ for\ night\ staff|stoolball\ credit\ benefit\ for\ weekend\ staff|stoolball\ credit\ benefit\ for\ hourly\ staff|stoolball\ credit\ benefit\ for\ managers|stoolball\ credit\ benefit\ for\ directors|stoolball\ credit\ benefit\ for\ drivers|stoolball\ credit\ benefit\ for\ nurses|stoolball\ credit\ benefit\ for\ trainees|stoolball\ credit\ benefit\ for\ part\-time\ workers|stoolball\ credit\ benefits\ for\ part\-time\ workers|stoolball\ credit\ benefit\ for\ full\-time\ workers|stoolball\ credit\ benefits\ for\ full\-time\ workers|stoolball\ credit\ benefit\ for\ our\ contractors|stoolball\ credit\ benefits\ for\ our\ contractors|stoolball\ credit\ benefit\ of\ \$250|stoolball\ credit\ benefit\ of\ \$300|stoolball\ credit\ benefit\ worth\ \$100|stoolball\ credit\ benefit\ worth\ \$500|stoolball\ credit\ benefit\ up\ to\ \$100|stoolball\ credit\ benefits\ up\ to\ \$100|stoolball\ credit\ benefit\ \(monthly\)|stoolball\ credit\ benefits\ \(monthly\)|stoolball\ credit\ benefit\ \(remote\)|stoolball\ credit\ benefit\ \(for\ employees\)|stoolball\ credit\ benefit\ subsidy|stoolball\ credit\ benefit\ discount|stoolball\ credit\ benefit\ voucher|subsidized\ stoolball\ credit\ benefit|subsidized\ stoolball\ credit\ benefits|company\ stoolball\ credit\ benefit|company\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ –\ program|stoolball\ credit\ benefit\ –\ included|stoolball\ credit\ benefit!!|stoolball\ credit\ benefits!!|stoolball\ credit\ benefit!\?|stoolball\ credit\ benefit\ for\ students|stoolball\ credit\ benefits\ for\ students|stoolball\ credit\ benefit\ for\ learners|stoolball\ credit\ benefits\ for\ learners|stoolball\ credit\ benefit\ for\ pupils|stoolball\ credit\ benefit\ for\ teachers|stoolball\ credit\ benefit\ for\ parents|stoolball\ credit\ benefit\ for\ graduates|stoolball\ credit\ benefit\ for\ alumni|stoolball\ credit\ benefit\ for\ a\ student|student\ stoolball\ credit\ benefit|student\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ credit|stoolball\ credit\ benefits\ credit|stoolball\ credit\ benefit\ credits|stoolball\ credit\ benefit\ worth\ \$250|stoolball\ credit\ benefits\ worth\ \$250|stoolball\ credit\ benefit\ worth\ \$50|stoolball\ credit\ benefit\ worth\ \$200|stoolball\ credit\ benefit\ worth\ \$75|stoolball\ credit\ benefit\ worth\ \$150|stoolball\ credit\ benefit\ of\ \$500|stoolball\ credit\ benefits\ of\ \$500|stoolball\ credit\ benefit\ up\ to\ \$250|stoolball\ credit\ benefits\ up\ to\ \$250|stoolball\ credit\ benefit\ allowance|stoolball\ credit\ benefits\ allowance|stoolball\ credit\ benefit\ cashback|stoolball\ credit\ benefit\ rebate|stoolball\ credit\ benefit\ refund|stoolball\ credit\ benefit\-programs|stoolball\ credit\ benefits\-programs|stoolball\ credit\ benefit\-plans|stoolball\ credit\ benefit\-packages|stoolball\ credit\ benefit–program|stoolball\ credit\ benefit–programs|stoolball\ credit\ benefit–plan|stoolball\ credit\ benefit–plans|stoolball\ credit\ benefit–package|stoolball\ credit\ benefit–packages|stoolball\ credit\ benefits–program|stoolball\ credit\ benefits–programs|stoolball\ credit\ benefit—program|stoolball\ credit\ benefit—programs|stoolball\ credit\ benefit—plan|stoolball\ credit\ benefit—package|stoolball\ credit\ benefit\ \(staff\)|stoolball\ credit\ benefits\ \(staff\)|stoolball\ credit\ benefit\ \(employees\)|stoolball\ credit\ benefit\ \(team\)|stoolball\ credit\ benefit\ \(all\ staff\)|stoolball\ credit\ benefit\ \(everyone\)|stoolball\ credit\ benefit\ \(for\ staff\)|no\ stoolball\ credit\ benefit|no\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ policy|stoolball\ credit\ benefits\ policy|stoolball\ credit\ benefit\ policies|stoolball\ credit\ benefits–plan|stoolball\ credit\ benefits–plans|stoolball\ credit\ benefits–package|stoolball\ credit\ benefits–packages|stoolball\ credit\ benefits—program|stoolball\ credit\ benefits—programs|stoolball\ credit\ benefits—plan|stoolball\ credit\ benefits—plans|stoolball\ credit\ benefits—package|stoolball\ credit\ benefits—packages|stoolball\ credit\ benefit—plans|stoolball\ credit\ benefit—packages|stoolball\ credit\ benefit\-perk|stoolball\ credit\ benefit\-perks|stoolball\ credit\ benefits\-perk|stoolball\ credit\ benefit\-scheme|stoolball\ credit\ benefit\-schemes|stoolball\ credit\ benefit\-option|stoolball\ credit\ benefit\-options|stoolball\ credit\ benefit\-policy|stoolball\ credit\ benefit\-policies|stoolball\ credit\ benefit\-entitlement|stoolball\ credit\ benefit\-reimbursement|stoolball\ credit\ benefit\-stipend|stoolball\ credit\ benefit\-allowance|a\ stoolball\ credit\ benefit\ plan|a\ stoolball\ credit\ benefit\ plans|a\ stoolball\ credit\ benefit\ package|a\ stoolball\ credit\ benefit\ packages|a\ stoolball\ credit\ benefits\ plan|a\ stoolball\ credit\ benefits\ package|a\ stoolball\ credit\ benefit\ perk|a\ stoolball\ credit\ benefit\ scheme|a\ stoolball\ credit\ benefit\ policy|the\ stoolball\ credit\ benefit\ plan|the\ stoolball\ credit\ benefit\ package|the\ stoolball\ credit\ benefits\ plan|the\ stoolball\ credit\ benefits\ package|the\ stoolball\ credit\ benefit\ perk|the\ stoolball\ credit\ benefit\ scheme|stoolball\ credit\ benefit\ today|stoolball\ credit\ benefits\ today|stoolball\ credit\ benefit\ now|stoolball\ credit\ benefits\ now|stoolball\ credit\ benefit\ plan\ today|stoolball\ credit\ benefit\ program\ today|stoolball\ credit\ benefit\ of\ \$400|stoolball\ credit\ benefits\ of\ \$400|stoolball\ credit\ benefit\ worth\ \$400|stoolball\ credit\ benefits\ worth\ \$400|stoolball\ credit\ benefit\ up\ to\ \$400|stoolball\ credit\ benefits\ up\ to\ \$400|stoolball\ credit\ benefit\ of\ \$600|stoolball\ credit\ benefits\ of\ \$600|stoolball\ credit\ benefit\ worth\ \$600|stoolball\ credit\ benefits\ worth\ \$600|stoolball\ credit\ benefit\ up\ to\ \$600|stoolball\ credit\ benefits\ up\ to\ \$600|stoolball\ credit\ benefit\ of\ \$800|stoolball\ credit\ benefits\ of\ \$800|stoolball\ credit\ benefit\ worth\ \$800|stoolball\ credit\ benefits\ worth\ \$800|stoolball\ credit\ benefit\ up\ to\ \$800|stoolball\ credit\ benefits\ up\ to\ \$800|stoolball\ credit\ benefit\ for\ dads|stoolball\ credit\ benefits\ for\ dads|stoolball\ credit\ benefit\ for\ fathers|stoolball\ credit\ benefits\ for\ fathers|stoolball\ credit\ benefits\ for\ parents|stoolball\ credit\ benefit\ for\ crew|stoolball\ credit\ benefits\ for\ crew|stoolball\ credit\ benefit\ for\ aides|stoolball\ credit\ benefits\ for\ aides|stoolball\ credit\ benefit\ for\ temps|stoolball\ credit\ benefits\ for\ temps|stoolball\ credit\ benefit\ for\ helpers|stoolball\ credit\ benefits\ for\ helpers|stoolball\ credit\ benefit\ for\ apprentices|stoolball\ credit\ benefits\ for\ apprentices|stoolball\ credit\ benefit\ for\ applicants|stoolball\ credit\ benefits\ for\ applicants|stoolball\ credit\ benefit\ for\ candidates|stoolball\ credit\ benefits\ for\ candidates|stoolball\ credit\ benefit\ for\ executives|stoolball\ credit\ benefits\ for\ executives|stoolball\ credit\ benefit\ bonus|stoolball\ credit\ benefits\ bonus|stoolball\ credit\ benefit\ grant|stoolball\ credit\ benefits\ grant|stoolball\ credit\ benefit\ points|stoolball\ credit\ benefits\ points|stoolball\ credit\ benefit\ reward|stoolball\ credit\ benefits\ reward|stoolball\ credit\ benefit\ coverage|stoolball\ credit\ benefits\ coverage|stoolball\ credit\ benefit\ fund|stoolball\ credit\ benefits\ fund|stoolball\ credit\ benefit\ support|stoolball\ credit\ benefits\ support|additional\ stoolball\ credit\ benefit|additional\ stoolball\ credit\ benefits|extra\ stoolball\ credit\ benefit|extra\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ \$400|stoolball\ credit\ benefits\ \$400|stoolball\ credit\ benefit\ \$600|stoolball\ credit\ benefits\ \$600|stoolball\ credit\ benefit\ \$800|stoolball\ credit\ benefits\ \$800|stoolball\ credit\ benefit\ \$900|stoolball\ credit\ benefits\ \$900|stoolball\ credit\ benefit\ of\ \$900|stoolball\ credit\ benefits\ of\ \$900|stoolball\ credit\ benefit\ worth\ \$900|stoolball\ credit\ benefits\ worth\ \$900|stoolball\ credit\ benefit\ up\ to\ \$900|stoolball\ credit\ benefits\ up\ to\ \$900|stoolball\ credit\ benefit\ for\ moms|stoolball\ credit\ benefits\ for\ moms|stoolball\ credit\ benefit\ for\ mothers|stoolball\ credit\ benefits\ for\ mothers|stoolball\ credit\ benefit\ for\ kids|stoolball\ credit\ benefits\ for\ kids|stoolball\ credit\ benefit\ for\ children|stoolball\ credit\ benefits\ for\ children|stoolball\ credit\ benefit\ for\ seniors|stoolball\ credit\ benefits\ for\ seniors|stoolball\ credit\ benefit\ for\ retirees|stoolball\ credit\ benefits\ for\ retirees|stoolball\ credit\ benefit\ for\ veterans|stoolball\ credit\ benefits\ for\ veterans|stoolball\ credit\ benefit\ for\ spouses|stoolball\ credit\ benefits\ for\ spouses|stoolball\ credit\ benefit\ for\ partners|stoolball\ credit\ benefits\ for\ partners|stoolball\ credit\ benefit\ for\ families|stoolball\ credit\ benefits\ for\ families|stoolball\ credit\ benefit\ for\ dependents|stoolball\ credit\ benefits\ for\ dependents|stoolball\ credit\ benefit\ card|stoolball\ credit\ benefits\ card|stoolball\ credit\ benefit\ pass|stoolball\ credit\ benefits\ pass|stoolball\ credit\ benefit\ access|stoolball\ credit\ benefits\ access|stoolball\ credit\ benefit\ entry|stoolball\ credit\ benefits\ entry|stoolball\ credit\ benefit\ \$1000|stoolball\ credit\ benefits\ \$1000|stoolball\ credit\ benefit\ worth\ \$1000|stoolball\ credit\ benefits\ worth\ \$1000|stoolball\ credit\ benefit\ up\ to\ \$1000|stoolball\ credit\ benefits\ up\ to\ \$1000|stoolball\ credit\ benefit\ \$125|stoolball\ credit\ benefits\ \$125|stoolball\ credit\ benefit\ \$175|stoolball\ credit\ benefits\ \$175|stoolball\ credit\ benefit\ for\ grandparents|stoolball\ credit\ benefits\ for\ grandparents|stoolball\ credit\ benefit\ for\ toddlers|stoolball\ credit\ benefits\ for\ toddlers|stoolball\ credit\ benefit\ for\ infants|stoolball\ credit\ benefits\ for\ infants|stoolball\ credit\ benefit\ for\ babies|stoolball\ credit\ benefits\ for\ babies|stoolball\ credit\ benefit\ for\ teens|stoolball\ credit\ benefits\ for\ teens|stoolball\ credit\ benefit\ for\ teenagers|stoolball\ credit\ benefits\ for\ teenagers|stoolball\ credit\ benefit\ for\ adults|stoolball\ credit\ benefits\ for\ adults|stoolball\ credit\ benefit\ for\ women|stoolball\ credit\ benefits\ for\ women|stoolball\ credit\ benefit\ for\ men|stoolball\ credit\ benefits\ for\ men|stoolball\ credit\ benefit\ for\ girls|stoolball\ credit\ benefits\ for\ girls|stoolball\ credit\ benefit\ for\ boys|stoolball\ credit\ benefits\ for\ boys|stoolball\ credit\ benefit\ ticket|stoolball\ credit\ benefits\ ticket|stoolball\ credit\ benefits\ voucher|stoolball\ credit\ benefit\ membership|stoolball\ credit\ benefits\ membership|stoolball\ credit\ benefit\ subscription|stoolball\ credit\ benefits\ subscription|stoolball\ credit\ benefit\ \$1500|stoolball\ credit\ benefits\ \$1500|stoolball\ credit\ benefit\ worth\ \$1500|stoolball\ credit\ benefits\ worth\ \$1500|stoolball\ credit\ benefit\ up\ to\ \$1500|stoolball\ credit\ benefits\ up\ to\ \$1500|stoolball\ credit\ benefit\ \$225|stoolball\ credit\ benefits\ \$225|stoolball\ credit\ benefit\ \$275|stoolball\ credit\ benefits\ \$275|stoolball\ credit\ benefit\ is\ included|stoolball\ credit\ benefits\ are\ included|stoolball\ credit\ benefit\ is\ provided|stoolball\ credit\ benefits\ are\ provided|stoolball\ credit\ benefit\ \-\ included|stoolball\ credit\ benefits\ \-\ included|stoolball\ credit\ benefit\ \-\ provided|stoolball\ credit\ benefits\ \-\ provided|a\ monthly\ stoolball\ credit\ benefit|a\ monthly\ stoolball\ credit\ benefits|the\ monthly\ stoolball\ credit\ benefit|stoolball\ credit\ benefit\ per\ month|stoolball\ credit\ benefits\ per\ month|stoolball\ credit\ benefit\ per\ year|stoolball\ credit\ benefits\ per\ year|stoolball\ credit\ benefit\ \(worth\ \$100\)|stoolball\ credit\ benefits\ \(worth\ \$100\)|stoolball\ credit\ benefit\ \&\ more|stoolball\ credit\ benefits\ \&\ more|stoolball\ credit\ benefit\ from\ day\ one|stoolball\ credit\ benefits\ from\ day\ one|stoolball\ credit\ benefit\ for\ every\ employee|stoolball\ credit\ benefits\ for\ every\ employee|stoolball\ credit\ benefit\ for\ each\ employee|stoolball\ credit\ benefits\ for\ each\ employee|stoolball\ credit\ benefit\ for\ every\ worker|stoolball\ credit\ benefits\ for\ every\ worker|stoolball\ credit\ benefit\ for\ each\ worker|stoolball\ credit\ benefits\ for\ each\ worker|stoolball\ credit\ benefit\ for\ employee|stoolball\ credit\ benefits\ for\ employee|stoolball\ credit\ benefit\ for\ worker|stoolball\ credit\ benefits\ for\ worker|stoolball\ credit\ benefit\ for\ all\ the\ staff|stoolball\ credit\ benefits\ for\ all\ the\ staff|stoolball\ credit\ benefit\ for\ all\ the\ employees|stoolball\ credit\ benefits\ for\ all\ the\ employees|stoolball\ credit\ benefit\ perks|stoolball\ credit\ benefits\ perks|stoolball\ credit\ benefit\ weekly|stoolball\ credit\ benefits\ weekly|stoolball\ credit\ benefit\ \$700|stoolball\ credit\ benefits\ \$700|stoolball\ credit\ benefit\ \$500|stoolball\ credit\ benefits\ \$500|stoolball\ credit\ benefit\ worth\ \$950|stoolball\ credit\ benefits\ worth\ \$950|stoolball\ credit\ benefit\ worth\ \$700|stoolball\ credit\ benefits\ worth\ \$700|stoolball\ credit\ benefit\ up\ to\ \$700|stoolball\ credit\ benefits\ up\ to\ \$700|stoolball\ credit\ benefit\ for\ sons|stoolball\ credit\ benefits\ for\ sons|stoolball\ credit\ benefit\ for\ daughters|stoolball\ credit\ benefits\ for\ daughters|stoolball\ credit\ benefit\ for\ siblings|stoolball\ credit\ benefits\ for\ siblings|stoolball\ credit\ benefit\ for\ brothers|stoolball\ credit\ benefits\ for\ brothers|stoolball\ credit\ benefit\ for\ sisters|stoolball\ credit\ benefits\ for\ sisters|stoolball\ credit\ benefit\ for\ husbands|stoolball\ credit\ benefits\ for\ husbands|stoolball\ credit\ benefit\ for\ wives|stoolball\ credit\ benefits\ for\ wives|stoolball\ credit\ benefit\ for\ grandchildren|stoolball\ credit\ benefits\ for\ grandchildren|stoolball\ credit\ benefit\ for\ nieces|stoolball\ credit\ benefits\ for\ nieces|stoolball\ credit\ benefit\ for\ nephews|stoolball\ credit\ benefits\ for\ nephews|stoolball\ credit\ benefit\ for\ uncles|stoolball\ credit\ benefits\ for\ uncles|stoolball\ credit\ benefit\ for\ aunts|stoolball\ credit\ benefits\ for\ aunts|stoolball\ credit\ benefit\ for\ cousins|stoolball\ credit\ benefits\ for\ cousins|stoolball\ credit\ benefit\ wallet|stoolball\ credit\ benefits\ wallet|stoolball\ credit\ benefit\ gift|stoolball\ credit\ benefits\ gift|stoolball\ credit\ benefit\ coupon|stoolball\ credit\ benefits\ coupon|stoolball\ credit\ benefit\ deal|stoolball\ credit\ benefits\ deal|stoolball\ credit\ benefit\ credit\ card|stoolball\ credit\ benefits\ credit\ card|stoolball\ credit\ benefit\ gift\ card|stoolball\ credit\ benefits\ gift\ card|stoolball\ credit\ benefit\ \$2000|stoolball\ credit\ benefits\ \$2000|stoolball\ credit\ benefit\ worth\ \$2000|stoolball\ credit\ benefits\ worth\ \$2000|stoolball\ credit\ benefit\ up\ to\ \$2000|stoolball\ credit\ benefits\ up\ to\ \$2000|stoolball\ credit\ benefit\ \$325|stoolball\ credit\ benefits\ \$325|stoolball\ credit\ benefit\ \$375|stoolball\ credit\ benefits\ \$375|stoolball\ credit\ benefit…|stoolball\ credit\ benefits…|stoolball\ credit\ benefit\ …|stoolball\ credit\ benefits\ …|stoolball\ credit\ benefit\-|stoolball\ credit\ benefits\-|stoolball\ credit\ benefit\ \-|stoolball\ credit\ benefits\ \-|stoolball\ credit\ benefit–|stoolball\ credit\ benefits–|stoolball\ credit\ benefit—|stoolball\ credit\ benefits—|stoolball\ credit\ benefit\ wallet\ for\ employees|stoolball\ credit\ benefits\ wallet\ for\ employees|stoolball\ credit\ benefit\ wallet\ for\ staff|stoolball\ credit\ benefits\ wallet\ for\ staff|stoolball\ credit\ benefit\ for\ in\-laws|stoolball\ credit\ benefits\ for\ in\-laws|stoolball\ credit\ benefit\ for\ stepchildren|stoolball\ credit\ benefits\ for\ stepchildren|stoolball\ credit\ benefit\ for\ stepkids|stoolball\ credit\ benefits\ for\ stepkids|stoolball\ credit\ benefit\ for\ foster\ children|stoolball\ credit\ benefits\ for\ foster\ children|stoolball\ credit\ benefit\ for\ adopted\ children|stoolball\ credit\ benefits\ for\ adopted\ children|stoolball\ credit\ benefit\ for\ godchildren|stoolball\ credit\ benefits\ for\ godchildren|stoolball\ credit\ benefit\ for\ grandsons|stoolball\ credit\ benefits\ for\ grandsons|stoolball\ credit\ benefit\ for\ granddaughters|stoolball\ credit\ benefits\ for\ granddaughters|stoolball\ credit\ benefit\ for\ great\-grandchildren|stoolball\ credit\ benefits\ for\ great\-grandchildren|stoolball\ credit\ benefit\ for\ parents\-in\-law|stoolball\ credit\ benefits\ for\ parents\-in\-law|stoolball\ credit\ benefit\ for\ mothers\-in\-law|stoolball\ credit\ benefits\ for\ mothers\-in\-law|stoolball\ credit\ benefit\ for\ fathers\-in\-law|stoolball\ credit\ benefits\ for\ fathers\-in\-law|stoolball\ credit\ benefit\ for\ sisters\-in\-law|stoolball\ credit\ benefits\ for\ sisters\-in\-law|stoolball\ credit\ benefit\ for\ brothers\-in\-law|stoolball\ credit\ benefits\ for\ brothers\-in\-law|stoolball\ credit\ benefit\ check|stoolball\ credit\ benefits\ check|stoolball\ credit\ benefit\ payout|stoolball\ credit\ benefits\ payout|stoolball\ credit\ benefit\ app|stoolball\ credit\ benefits\ app|stoolball\ credit\ benefit\ portal|stoolball\ credit\ benefits\ portal|stoolball\ credit\ benefit\ account|stoolball\ credit\ benefits\ account|stoolball\ credit\ benefit\ balance|stoolball\ credit\ benefits\ balance|stoolball\ credit\ benefit\ \$2500|stoolball\ credit\ benefits\ \$2500|stoolball\ credit\ benefit\ worth\ \$2500|stoolball\ credit\ benefits\ worth\ \$2500|stoolball\ credit\ benefit\ up\ to\ \$2500|stoolball\ credit\ benefits\ up\ to\ \$2500|stoolball\ credit\ benefit\ \$100|stoolball\ credit\ benefits\ \$100|stoolball\ credit\ benefit\ \$425|stoolball\ credit\ benefits\ \$425|stoolball\ credit\ benefit\ \$475|stoolball\ credit\ benefits\ \$475|stoolball\ credit\ benefit\ each\ month|stoolball\ credit\ benefits\ each\ month|stoolball\ credit\ benefit\ every\ month|stoolball\ credit\ benefits\ every\ month|stoolball\ credit\ benefit\ each\ year|stoolball\ credit\ benefits\ each\ year|stoolball\ credit\ benefit\ every\ year|stoolball\ credit\ benefits\ every\ year|stoolball\ credit\ benefit\ each\ week|stoolball\ credit\ benefits\ each\ week|stoolball\ credit\ benefit\ every\ week|stoolball\ credit\ benefits\ every\ week|stoolball\ credit\ benefit\ each\ day|stoolball\ credit\ benefits\ each\ day|stoolball\ credit\ benefit\ every\ day|stoolball\ credit\ benefits\ every\ day|stoolball\ credit\ benefit\ per\ week|stoolball\ credit\ benefits\ per\ week|stoolball\ credit\ benefit\ per\ day|stoolball\ credit\ benefits\ per\ day|stoolball\ credit\ benefit;|stoolball\ credit\ benefits;|stoolball\ credit\ benefit,|stoolball\ credit\ benefits,|stoolball\ credit\ benefit\ check\ for\ employees|stoolball\ credit\ benefits\ check\ for\ employees|stoolball\ credit\ benefit\ account\ for\ staff|stoolball\ credit\ benefits\ account\ for\ staff|free\ stoolball\ credit\ benefits\ for\ all\ staff|free\ stoolball\ credit\ benefit\ for\ all\ employees|free\ stoolball\ credit\ benefits\ for\ all\ employees|free\ stoolball\ credit\ benefits\ for\ team|free\ stoolball\ credit\ benefit\ for\ volunteers|free\ stoolball\ credit\ benefits\ for\ volunteers|free\ stoolball\ credit\ benefit\ for\ workers|free\ stoolball\ credit\ benefits\ for\ workers|free\ stoolball\ credit\ benefit\ for\ everyone|free\ stoolball\ credit\ benefits\ for\ everyone|free\ stoolball\ credit\ benefit\ for\ team\ members|free\ stoolball\ credit\ benefits\ for\ team\ members|free\ stoolball\ credit\ benefit\ for\ colleagues|free\ stoolball\ credit\ benefits\ for\ colleagues|includes\ stoolball\ credit\ benefit\ for\ staff|includes\ stoolball\ credit\ benefits\ for\ staff|includes\ stoolball\ credit\ benefit\ for\ employees|includes\ stoolball\ credit\ benefits\ for\ employees|includes\ stoolball\ credit\ benefit\ for\ all\ staff|includes\ stoolball\ credit\ benefits\ for\ all\ staff|includes\ stoolball\ credit\ benefit\ for\ all\ employees|includes\ stoolball\ credit\ benefits\ for\ all\ employees|includes\ stoolball\ credit\ benefit\ for\ team|includes\ stoolball\ credit\ benefits\ for\ team|includes\ stoolball\ credit\ benefit\ for\ volunteers|includes\ stoolball\ credit\ benefits\ for\ volunteers|includes\ stoolball\ credit\ benefit\ for\ workers|includes\ stoolball\ credit\ benefits\ for\ workers|includes\ stoolball\ credit\ benefit\ for\ everyone|includes\ stoolball\ credit\ benefits\ for\ everyone|includes\ stoolball\ credit\ benefit\ for\ team\ members|includes\ stoolball\ credit\ benefits\ for\ team\ members|includes\ stoolball\ credit\ benefit\ for\ colleagues|includes\ stoolball\ credit\ benefits\ for\ colleagues|with\ stoolball\ credit\ benefit\ for\ staff|with\ stoolball\ credit\ benefits\ for\ staff|with\ stoolball\ credit\ benefit\ for\ employees|with\ stoolball\ credit\ benefits\ for\ employees|with\ stoolball\ credit\ benefit\ for\ all\ staff|with\ stoolball\ credit\ benefits\ for\ all\ staff|with\ stoolball\ credit\ benefit\ for\ all\ employees|with\ stoolball\ credit\ benefits\ for\ all\ employees|with\ stoolball\ credit\ benefit\ for\ team|with\ stoolball\ credit\ benefits\ for\ team|with\ stoolball\ credit\ benefit\ for\ volunteers|with\ stoolball\ credit\ benefits\ for\ volunteers|with\ stoolball\ credit\ benefit\ for\ workers|with\ stoolball\ credit\ benefits\ for\ workers|with\ stoolball\ credit\ benefit\ for\ everyone|with\ stoolball\ credit\ benefits\ for\ everyone|with\ stoolball\ credit\ benefit\ for\ team\ members|with\ stoolball\ credit\ benefits\ for\ team\ members|with\ stoolball\ credit\ benefit\ for\ colleagues|with\ stoolball\ credit\ benefits\ for\ colleagues|our\ stoolball\ credit\ benefits\ for\ employees|our\ stoolball\ credit\ benefit\ for\ all\ staff|our\ stoolball\ credit\ benefits\ for\ all\ staff|our\ stoolball\ credit\ benefit\ for\ all\ employees|our\ stoolball\ credit\ benefits\ for\ all\ employees|our\ stoolball\ credit\ benefits\ for\ team|our\ stoolball\ credit\ benefit\ for\ volunteers|our\ stoolball\ credit\ benefits\ for\ volunteers|our\ stoolball\ credit\ benefit\ for\ workers|our\ stoolball\ credit\ benefits\ for\ workers|our\ stoolball\ credit\ benefit\ for\ everyone|our\ stoolball\ credit\ benefits\ for\ everyone|our\ stoolball\ credit\ benefit\ for\ team\ members|our\ stoolball\ credit\ benefits\ for\ team\ members|our\ stoolball\ credit\ benefit\ for\ colleagues|our\ stoolball\ credit\ benefits\ for\ colleagues|your\ stoolball\ credit\ benefits\ for\ staff|your\ stoolball\ credit\ benefit\ for\ employees|your\ stoolball\ credit\ benefits\ for\ employees|your\ stoolball\ credit\ benefit\ for\ all\ staff|your\ stoolball\ credit\ benefits\ for\ all\ staff|your\ stoolball\ credit\ benefit\ for\ all\ employees|your\ stoolball\ credit\ benefits\ for\ all\ employees|your\ stoolball\ credit\ benefit\ for\ team|your\ stoolball\ credit\ benefits\ for\ team|your\ stoolball\ credit\ benefit\ for\ volunteers|your\ stoolball\ credit\ benefits\ for\ volunteers|your\ stoolball\ credit\ benefit\ for\ workers|your\ stoolball\ credit\ benefits\ for\ workers|your\ stoolball\ credit\ benefit\ for\ everyone|your\ stoolball\ credit\ benefits\ for\ everyone|your\ stoolball\ credit\ benefit\ for\ team\ members|your\ stoolball\ credit\ benefits\ for\ team\ members|your\ stoolball\ credit\ benefit\ for\ colleagues|your\ stoolball\ credit\ benefits\ for\ colleagues|stoolball\ credit\ benefit\ for\ widows|stoolball\ credit\ benefits\ for\ widows|stoolball\ credit\ benefit\ for\ widowers|stoolball\ credit\ benefits\ for\ widowers|stoolball\ credit\ benefit\ for\ orphans|stoolball\ credit\ benefits\ for\ orphans|stoolball\ credit\ benefit\ for\ foster\ parents|stoolball\ credit\ benefits\ for\ foster\ parents|stoolball\ credit\ benefit\ for\ single\ parents|stoolball\ credit\ benefits\ for\ single\ parents|stoolball\ credit\ benefit\ for\ new\ parents|stoolball\ credit\ benefits\ for\ new\ parents|stoolball\ credit\ benefit\ for\ expecting\ mothers|stoolball\ credit\ benefits\ for\ expecting\ mothers|stoolball\ credit\ benefit\ for\ pregnant\ women|stoolball\ credit\ benefits\ for\ pregnant\ women|stoolball\ credit\ benefit\ helpline|stoolball\ credit\ benefits\ helpline|stoolball\ credit\ benefit\ hotline|stoolball\ credit\ benefits\ hotline|stoolball\ credit\ benefit\ center|stoolball\ credit\ benefits\ center|stoolball\ credit\ benefit\ centre|stoolball\ credit\ benefits\ centre|stoolball\ credit\ benefit\ office|stoolball\ credit\ benefits\ office|stoolball\ credit\ benefit\ desk|stoolball\ credit\ benefits\ desk|stoolball\ credit\ benefit\ line|stoolball\ credit\ benefits\ line|stoolball\ credit\ benefit\ \$3000|stoolball\ credit\ benefits\ \$3000|stoolball\ credit\ benefit\ worth\ \$3000|stoolball\ credit\ benefits\ worth\ \$3000|stoolball\ credit\ benefit\ up\ to\ \$3000|stoolball\ credit\ benefits\ up\ to\ \$3000|stoolball\ credit\ benefit\ \$525|stoolball\ credit\ benefits\ \$525|stoolball\ credit\ benefit\ \$575|stoolball\ credit\ benefits\ \$575|stoolball\ credit\ benefit\ twice\ a\ month|stoolball\ credit\ benefits\ twice\ a\ month|stoolball\ credit\ benefit\ twice\ a\ year|stoolball\ credit\ benefits\ twice\ a\ year|stoolball\ credit\ benefit\ once\ a\ month|stoolball\ credit\ benefits\ once\ a\ month|stoolball\ credit\ benefit\ once\ a\ year|stoolball\ credit\ benefits\ once\ a\ year|stoolball\ credit\ benefit\.\.|stoolball\ credit\ benefits\.\.|free\ stoolball\-credit\ benefit|free\ stoolball\-credit\ benefits|includes\ stoolball\-credit\ benefit|includes\ stoolball\-credit\ benefits|with\ stoolball\-credit\ benefit|with\ stoolball\-credit\ benefits|our\ stoolball\-credit\ benefit|our\ stoolball\-credit\ benefits|your\ stoolball\-credit\ benefit|your\ stoolball\-credit\ benefits|a\ stoolball\-credit\ benefits|the\ stoolball\-credit\ benefit|monthly\ stoolball\-credit\ benefit|monthly\ stoolball\-credit\ benefits|annual\ stoolball\-credit\ benefit|annual\ stoolball\-credit\ benefits|generous\ stoolball\-credit\ benefit|generous\ stoolball\-credit\ benefits|paid\ stoolball\-credit\ benefit|paid\ stoolball\-credit\ benefits|stoolball\-credit\ benefits\ for\ employees|stoolball\-credit\ benefits\ for\ all\ staff|stoolball\-credit\ benefits\ for\ all\ employees|stoolball\-credit\ benefits\ for\ team|stoolball\-credit\ benefit\ for\ volunteers|stoolball\-credit\ benefits\ for\ volunteers|stoolball\-credit\ benefit\ for\ workers|stoolball\-credit\ benefits\ for\ workers|stoolball\-credit\ benefit\ for\ everyone|stoolball\-credit\ benefits\ for\ everyone|stoolball\-credit\ benefit\ for\ team\ members|stoolball\-credit\ benefits\ for\ team\ members|stoolball\-credit\ benefit\ for\ colleagues|stoolball\-credit\ benefits\ for\ colleagues|stoolball\-credit\ benefit\ for\ contractors|stoolball\-credit\ benefits\ for\ contractors|stoolball\-credit\ benefit\ for\ interns|stoolball\-credit\ benefits\ for\ interns|stoolball\-credit\ benefit\ package|stoolball\-credit\ benefits\ package|stoolball\-credit\ benefit\ scheme|stoolball\-credit\ benefits\ scheme|stoolball\-credit\ benefit\ policy|stoolball\-credit\ benefits\ policy|stoolball\-credit\ benefit\ perk|stoolball\-credit\ benefits\ perk|stoolball\-credit\ benefit\ options|stoolball\-credit\ benefits\ options|stoolball\ credit\ benefit\ \$3500|stoolball\ credit\ benefits\ \$3500|stoolball\ credit\ benefit\ worth\ \$3500|stoolball\ credit\ benefits\ worth\ \$3500|stoolball\ credit\ benefit\ up\ to\ \$3500|stoolball\ credit\ benefits\ up\ to\ \$3500|stoolball\ credit\ benefit\ \$625|stoolball\ credit\ benefits\ \$625|stoolball\ credit\ benefit\ \$675|stoolball\ credit\ benefits\ \$675|stoolball\ credit\ benefit\ for\ stepparents|stoolball\ credit\ benefits\ for\ stepparents|stoolball\ credit\ benefit\ for\ stepmothers|stoolball\ credit\ benefits\ for\ stepmothers|stoolball\ credit\ benefit\ for\ stepfathers|stoolball\ credit\ benefits\ for\ stepfathers|stoolball\ credit\ benefit\ for\ godparents|stoolball\ credit\ benefits\ for\ godparents|stoolball\ credit\ benefit\ for\ godmothers|stoolball\ credit\ benefits\ for\ godmothers|stoolball\ credit\ benefit\ for\ godfathers|stoolball\ credit\ benefits\ for\ godfathers|stoolball\ credit\ benefit\ for\ boyfriends|stoolball\ credit\ benefits\ for\ boyfriends|stoolball\ credit\ benefit\ for\ girlfriends|stoolball\ credit\ benefits\ for\ girlfriends|stoolball\ credit\ benefit\ marketplace|stoolball\ credit\ benefits\ marketplace|stoolball\ credit\ benefit\ store|stoolball\ credit\ benefits\ store|stoolball\ credit\ benefit\ shop|stoolball\ credit\ benefits\ shop|stoolball\ credit\ benefit\ catalog|stoolball\ credit\ benefits\ catalog|stoolball\ credit\ benefit\ catalogue|stoolball\ credit\ benefits\ catalogue|stoolball\ credit\ benefit\ directory|stoolball\ credit\ benefits\ directory|stoolball\ credit\ benefit\ guide|stoolball\ credit\ benefits\ guide|stoolball\ credit\ benefit\ handbook|stoolball\ credit\ benefits\ handbook|stoolball\ credit\ benefit\ every\ other\ month|stoolball\ credit\ benefits\ every\ other\ month|stoolball\ credit\ benefit\ every\ other\ year|stoolball\ credit\ benefits\ every\ other\ year|stoolball\ credit\ benefit\ every\ other\ week|stoolball\ credit\ benefits\ every\ other\ week|stoolball\ credit\ benefit\ twice\ weekly|stoolball\ credit\ benefits\ twice\ weekly|stoolball\ credit\ benefit\ twice\ monthly|stoolball\ credit\ benefits\ twice\ monthly|stoolball\ credit\ benefit\ twice\ yearly|stoolball\ credit\ benefits\ twice\ yearly|stoolball\ credit\ benefit\ once\ weekly|stoolball\ credit\ benefits\ once\ weekly|stoolball\ credit\ benefits\.\.\.|"stoolball\ credit\ benefit"|"stoolball\ credit\ benefits"|'stoolball\ credit\ benefit'|'stoolball\ credit\ benefits'|“stoolball\ credit\ benefit”|“stoolball\ credit\ benefits”|‘stoolball\ credit\ benefit’|‘stoolball\ credit\ benefits’|\[stoolball\ credit\ benefit\]|\[stoolball\ credit\ benefits\]|\{stoolball\ credit\ benefit\}|\{stoolball\ credit\ benefits\}|«stoolball\ credit\ benefit»|«stoolball\ credit\ benefits»|\(stoolball\ credit\ benefit|\(stoolball\ credit\ benefits|\[stoolball\ credit\ benefit|\[stoolball\ credit\ benefits|stoolball​\ credit\ benefit|stoolball​\ credit\ benefits|stoolball\ credit\ bene​fit|stoolball\ credit\ bene​fits|stoolball‌\ credit\ benefit|stoolball‌\ credit\ benefits|stoolball\ credit\ bene‌fit|stoolball\ credit\ bene‌fits|stoolball‍\ credit\ benefit|stoolball‍\ credit\ benefits|stoolball\ credit\ bene‍fit|stoolball\ credit\ bene‍fits|stoolball­\ credit\ benefit|stoolball­\ credit\ benefits|stoolball\ credit\ bene­fit|stoolball\ credit\ bene­fits|stoolball⁠\ credit\ benefit|stoolball⁠\ credit\ benefits|stoolball\ credit\ bene⁠fit|stoolball\ credit\ bene⁠fits|stoolball﻿\ credit\ benefit|stoolball﻿\ credit\ benefits|stoolball\ credit\ bene﻿fit|stoolball\ credit\ bene﻿fits|stoolball\ credit\ benefit\ \&\ perks|stoolball\ credit\ benefits\ \&\ perks|stoolball\ credit\ benefit\ \+\ perks|stoolball\ credit\ benefits\ \+\ perks|stoolball\ credit\ benefit\ \&\ benefits|stoolball\ credit\ benefits\ \&\ benefits|stoolball\ credit\ benefit\ \+\ benefits|stoolball\ credit\ benefits\ \+\ benefits|stoolball\ credit\ benefit\ \&\ extras|stoolball\ credit\ benefits\ \&\ extras|stoolball\ credit\ benefit\ \+\ extras|stoolball\ credit\ benefits\ \+\ extras|plus\ stoolball\ credit\ benefit|plus\ stoolball\ credit\ benefits|plus\ stoolball\ credit\ benefit\ program|plus\ stoolball\ credit\ benefits\ program|also\ stoolball\ credit\ benefit|also\ stoolball\ credit\ benefits|also\ stoolball\ credit\ benefit\ program|also\ stoolball\ credit\ benefits\ program|our\ stoolball\ credit\ benefit\ scheme|our\ stoolball\ credit\ benefits\ scheme|our\ stoolball\ credit\ benefit\ perk|our\ stoolball\ credit\ benefits\ perk|your\ stoolball\ credit\ benefits\ program|your\ stoolball\ credit\ benefits\ plan|your\ stoolball\ credit\ benefit\ package|your\ stoolball\ credit\ benefits\ package|your\ stoolball\ credit\ benefit\ scheme|your\ stoolball\ credit\ benefits\ scheme|your\ stoolball\ credit\ benefit\ perk|your\ stoolball\ credit\ benefits\ perk|the\ stoolball\ credit\ benefits\ program|the\ stoolball\ credit\ benefits\ scheme|the\ stoolball\ credit\ benefits\ perk|a\ stoolball\ credit\ benefits\ scheme|a\ stoolball\ credit\ benefits\ perk|free\ stoolball\ credit\ benefit\ package|free\ stoolball\ credit\ benefits\ package|free\ stoolball\ credit\ benefit\ scheme|free\ stoolball\ credit\ benefits\ scheme|free\ stoolball\ credit\ benefit\ perk|free\ stoolball\ credit\ benefits\ perk|staff\ stoolball\ credit\ benefits\ program|staff\ stoolball\ credit\ benefit\ plan|staff\ stoolball\ credit\ benefits\ plan|staff\ stoolball\ credit\ benefit\ package|staff\ stoolball\ credit\ benefits\ package|staff\ stoolball\ credit\ benefit\ scheme|staff\ stoolball\ credit\ benefits\ scheme|staff\ stoolball\ credit\ benefit\ perk|staff\ stoolball\ credit\ benefits\ perk|employee\ stoolball\ credit\ benefits\ plan|employee\ stoolball\ credit\ benefit\ package|employee\ stoolball\ credit\ benefits\ package|employee\ stoolball\ credit\ benefit\ scheme|employee\ stoolball\ credit\ benefits\ scheme|employee\ stoolball\ credit\ benefit\ perk|employee\ stoolball\ credit\ benefits\ perk|monthly\ stoolball\ credit\ benefit\ scheme|monthly\ stoolball\ credit\ benefits\ scheme|monthly\ stoolball\ credit\ benefit\ perk|monthly\ stoolball\ credit\ benefits\ perk|annual\ stoolball\ credit\ benefits\ program|annual\ stoolball\ credit\ benefits\ plan|annual\ stoolball\ credit\ benefits\ package|annual\ stoolball\ credit\ benefit\ scheme|annual\ stoolball\ credit\ benefits\ scheme|annual\ stoolball\ credit\ benefit\ perk|annual\ stoolball\ credit\ benefits\ perk|generous\ stoolball\ credit\ benefits\ plan|generous\ stoolball\ credit\ benefits\ package|generous\ stoolball\ credit\ benefit\ scheme|generous\ stoolball\ credit\ benefits\ scheme|generous\ stoolball\ credit\ benefit\ perk|generous\ stoolball\ credit\ benefits\ perk|paid\ stoolball\ credit\ benefit\ program|paid\ stoolball\ credit\ benefits\ program|paid\ stoolball\ credit\ benefit\ plan|paid\ stoolball\ credit\ benefits\ plan|paid\ stoolball\ credit\ benefit\ package|paid\ stoolball\ credit\ benefits\ package|paid\ stoolball\ credit\ benefit\ scheme|paid\ stoolball\ credit\ benefits\ scheme|paid\ stoolball\ credit\ benefit\ perk|paid\ stoolball\ credit\ benefits\ perk|includes\ stoolball\ credit\ benefit\ program|includes\ stoolball\ credit\ benefits\ program|includes\ stoolball\ credit\ benefit\ plan|includes\ stoolball\ credit\ benefits\ plan|includes\ stoolball\ credit\ benefit\ package|includes\ stoolball\ credit\ benefits\ package|includes\ stoolball\ credit\ benefit\ scheme|includes\ stoolball\ credit\ benefits\ scheme|includes\ stoolball\ credit\ benefit\ perk|includes\ stoolball\ credit\ benefits\ perk|with\ stoolball\ credit\ benefit\ program|with\ stoolball\ credit\ benefits\ program|with\ stoolball\ credit\ benefit\ plan|with\ stoolball\ credit\ benefits\ plan|with\ stoolball\ credit\ benefit\ package|with\ stoolball\ credit\ benefits\ package|with\ stoolball\ credit\ benefit\ scheme|with\ stoolball\ credit\ benefits\ scheme|with\ stoolball\ credit\ benefit\ perk|with\ stoolball\ credit\ benefits\ perk|stoolball\ credit\ benefit\ for\ fiances|stoolball\ credit\ benefits\ for\ fiances|stoolball\ credit\ benefit\ for\ fiancees|stoolball\ credit\ benefits\ for\ fiancees|stoolball\ credit\ benefit\ for\ roommates|stoolball\ credit\ benefits\ for\ roommates|stoolball\ credit\ benefit\ for\ housemates|stoolball\ credit\ benefits\ for\ housemates|stoolball\ credit\ benefit\ for\ neighbors|stoolball\ credit\ benefits\ for\ neighbors|stoolball\ credit\ benefit\ for\ neighbours|stoolball\ credit\ benefits\ for\ neighbours|stoolball\ credit\ benefit\ for\ guests|stoolball\ credit\ benefits\ for\ guests|stoolball\ credit\ benefit\ for\ visitors|stoolball\ credit\ benefits\ for\ visitors|stoolball\ credit\ benefit\ lounge|stoolball\ credit\ benefits\ lounge|stoolball\ credit\ benefit\ room|stoolball\ credit\ benefits\ room|stoolball\ credit\ benefit\ space|stoolball\ credit\ benefits\ space|stoolball\ credit\ benefit\ area|stoolball\ credit\ benefits\ area|stoolball\ credit\ benefit\ zone|stoolball\ credit\ benefits\ zone|stoolball\ credit\ benefit\ corner|stoolball\ credit\ benefits\ corner|stoolball\ credit\ benefit\ hub|stoolball\ credit\ benefits\ hub|stoolball\ credit\ benefit\ club|stoolball\ credit\ benefits\ club|stoolball\ credit\ benefit\ \$4000|stoolball\ credit\ benefits\ \$4000|stoolball\ credit\ benefit\ worth\ \$4000|stoolball\ credit\ benefits\ worth\ \$4000|stoolball\ credit\ benefit\ up\ to\ \$4000|stoolball\ credit\ benefits\ up\ to\ \$4000|stoolball\ credit\ benefit\ \$725|stoolball\ credit\ benefits\ \$725|stoolball\ credit\ benefit\ \$775|stoolball\ credit\ benefits\ \$775|stoolball\ credit\ benefit\ every\ fortnight|stoolball\ credit\ benefits\ every\ fortnight|stoolball\ credit\ benefit\ fortnightly|stoolball\ credit\ benefits\ fortnightly|stoolball\ credit\ benefit\ biweekly|stoolball\ credit\ benefits\ biweekly|stoolball\ credit\ benefit\ every\ two\ weeks|stoolball\ credit\ benefits\ every\ two\ weeks|stoolball\ credit\ benefit\ every\ two\ months|stoolball\ credit\ benefits\ every\ two\ months|stoolball\ credit\ benefit\~|stoolball\ credit\ benefits\~|stoolball\ credit\ benefit\*|stoolball\ credit\ benefits\*|stoolball\ credit\ benefit\ for\ landlords|stoolball\ credit\ benefits\ for\ landlords|stoolball\ credit\ benefit\ for\ landladies|stoolball\ credit\ benefits\ for\ landladies|stoolball\ credit\ benefit\ for\ tenants|stoolball\ credit\ benefits\ for\ tenants|stoolball\ credit\ benefit\ for\ renters|stoolball\ credit\ benefits\ for\ renters|stoolball\ credit\ benefit\ for\ homeowners|stoolball\ credit\ benefits\ for\ homeowners|stoolball\ credit\ benefit\ for\ residents|stoolball\ credit\ benefits\ for\ residents|stoolball\ credit\ benefit\ for\ occupants|stoolball\ credit\ benefits\ for\ occupants|stoolball\ credit\ benefit\ for\ dwellers|stoolball\ credit\ benefits\ for\ dwellers|stoolball\ credit\ benefit\ for\ lodgers|stoolball\ credit\ benefits\ for\ lodgers|stoolball\ credit\ benefit\ for\ boarders|stoolball\ credit\ benefits\ for\ boarders|stoolball\ credit\ benefit\ arena|stoolball\ credit\ benefits\ arena|stoolball\ credit\ benefit\ stadium|stoolball\ credit\ benefits\ stadium|stoolball\ credit\ benefit\ venue|stoolball\ credit\ benefits\ venue|stoolball\ credit\ benefit\ campus|stoolball\ credit\ benefits\ campus|stoolball\ credit\ benefit\ facility|stoolball\ credit\ benefits\ facility|stoolball\ credit\ benefit\ complex|stoolball\ credit\ benefits\ complex|stoolball\ credit\ benefit\ pavilion|stoolball\ credit\ benefits\ pavilion|stoolball\ credit\ benefit\ terrace|stoolball\ credit\ benefits\ terrace|stoolball\ credit\ benefit\ balcony|stoolball\ credit\ benefits\ balcony|stoolball\ credit\ benefit\ deck|stoolball\ credit\ benefits\ deck|stoolball\ credit\ benefit\ patio|stoolball\ credit\ benefits\ patio|stoolball\ credit\ benefit\ \$4500|stoolball\ credit\ benefits\ \$4500|stoolball\ credit\ benefit\ worth\ \$4500|stoolball\ credit\ benefits\ worth\ \$4500|stoolball\ credit\ benefit\ up\ to\ \$4500|stoolball\ credit\ benefits\ up\ to\ \$4500|stoolball\ credit\ benefit\ \$825|stoolball\ credit\ benefits\ \$825|stoolball\ credit\ benefit\ \$875|stoolball\ credit\ benefits\ \$875|stoolball\ credit\ benefit\ each\ quarter|stoolball\ credit\ benefits\ each\ quarter|stoolball\ credit\ benefit\ per\ quarter|stoolball\ credit\ benefits\ per\ quarter|stoolball\ credit\ benefit\ every\ semester|stoolball\ credit\ benefits\ every\ semester|stoolball\ credit\ benefit\ each\ semester|stoolball\ credit\ benefits\ each\ semester|stoolball\ credit\ benefit\ per\ semester|stoolball\ credit\ benefits\ per\ semester|stoolball\ credit\ benefit\ every\ trimester|stoolball\ credit\ benefits\ every\ trimester|stoolball\ credit\ benefit\^|stoolball\ credit\ benefits\^|stoolball\ credit\ benefit\#|stoolball\ credit\ benefits\#|stoolball\ credit\ benefit@|stoolball\ credit\ benefits@|•stoolball\ credit\ benefit|•stoolball\ credit\ benefits|\*\ stoolball\ credit\ benefit|\*\ stoolball\ credit\ benefits|>\ stoolball\ credit\ benefit|>\ stoolball\ credit\ benefits|—\ stoolball\ credit\ benefit|—\ stoolball\ credit\ benefits|–\ stoolball\ credit\ benefit|–\ stoolball\ credit\ benefits|enjoy\ stoolball\ credit\ benefit|enjoy\ stoolball\ credit\ benefits|enjoy\ stoolball\ credit\ benefit\ program|enjoy\ stoolball\ credit\ benefits\ program|get\ stoolball\ credit\ benefit|get\ stoolball\ credit\ benefits|get\ stoolball\ credit\ benefit\ program|get\ stoolball\ credit\ benefits\ program|receive\ stoolball\ credit\ benefit|receive\ stoolball\ credit\ benefits|receive\ stoolball\ credit\ benefit\ program|receive\ stoolball\ credit\ benefits\ program|offering\ stoolball\ credit\ benefit|offering\ stoolball\ credit\ benefits|offering\ stoolball\ credit\ benefit\ program|offering\ stoolball\ credit\ benefits\ program|providing\ stoolball\ credit\ benefit|providing\ stoolball\ credit\ benefits|providing\ stoolball\ credit\ benefit\ program|providing\ stoolball\ credit\ benefits\ program|featuring\ stoolball\ credit\ benefit|featuring\ stoolball\ credit\ benefits|featuring\ stoolball\ credit\ benefit\ program|featuring\ stoolball\ credit\ benefits\ program|stoolball\ credit\ benefit\ \&\ rewards|stoolball\ credit\ benefits\ \&\ rewards|stoolball\ credit\ benefit\ \+\ rewards|stoolball\ credit\ benefits\ \+\ rewards|stoolball\ credit\ benefit\ \&\ savings|stoolball\ credit\ benefits\ \&\ savings|stoolball\ credit\ benefit\ \+\ savings|stoolball\ credit\ benefits\ \+\ savings|stoolball\ credit\ benefit\ \&\ discounts|stoolball\ credit\ benefits\ \&\ discounts|stoolball\ credit\ benefit\ \+\ discounts|stoolball\ credit\ benefits\ \+\ discounts|‹stoolball\ credit\ benefit›|‹stoolball\ credit\ benefits›|„stoolball\ credit\ benefit“|„stoolball\ credit\ benefits“|〈stoolball\ credit\ benefit〉|〈stoolball\ credit\ benefits〉|​stoolball\ credit\ benefit|​stoolball\ credit\ benefits|stoolball\ credit\ benefit​|stoolball\ credit\ benefits​|⁠stoolball\ credit\ benefit|⁠stoolball\ credit\ benefits|stoolball\ credit\ benefit⁠|stoolball\ credit\ benefits⁠|﻿stoolball\ credit\ benefit|﻿stoolball\ credit\ benefits|stoolball\ credit\ benefit﻿|stoolball\ credit\ benefits﻿|great\ stoolball\ credit\ benefit|great\ stoolball\ credit\ benefits|great\ stoolball\ credit\ benefit\ program|discounted\ stoolball\ credit\ benefit|discounted\ stoolball\ credit\ benefits|discounted\ stoolball\ credit\ benefit\ program|employer\-paid\ stoolball\ credit\ benefit|employer\-paid\ stoolball\ credit\ benefits|employer\-paid\ stoolball\ credit\ benefit\ program|company\-paid\ stoolball\ credit\ benefit|company\-paid\ stoolball\ credit\ benefits|company\-paid\ stoolball\ credit\ benefit\ program|exclusive\ stoolball\ credit\ benefit|exclusive\ stoolball\ credit\ benefits|exclusive\ stoolball\ credit\ benefit\ program|premium\ stoolball\ credit\ benefit|premium\ stoolball\ credit\ benefits|premium\ stoolball\ credit\ benefit\ program|stoolball\ credit\ benefit\ after\ probation|stoolball\ credit\ benefits\ after\ probation|stoolball\ credit\ benefit\ for\ part\-time\ employees|stoolball\ credit\ benefits\ for\ part\-time\ employees|stoolball\ credit\ benefit\ for\ full\-time\ employees|stoolball\ credit\ benefits\ for\ full\-time\ employees|stoolball\ credit\ benefit\?\?|stoolball\ credit\ benefits\?\?|stoolball\ credit\ benefits!\?|stoolball\ credit\ benefit\ for\ customers|stoolball\ credit\ benefits\ for\ customers|stoolball\ credit\ benefit\ for\ clients|stoolball\ credit\ benefits\ for\ clients|stoolball\ credit\ benefits\ for\ members|stoolball\ credit\ benefit\ for\ subscribers|stoolball\ credit\ benefits\ for\ subscribers|stoolball\ credit\ benefit\ for\ patrons|stoolball\ credit\ benefits\ for\ patrons|stoolball\ credit\ benefit\ for\ shoppers|stoolball\ credit\ benefits\ for\ shoppers|stoolball\ credit\ benefit\ for\ buyers|stoolball\ credit\ benefits\ for\ buyers|stoolball\ credit\ benefit\ for\ users|stoolball\ credit\ benefits\ for\ users|stoolball\ credit\ benefit\ studio|stoolball\ credit\ benefits\ studio|stoolball\ credit\ benefit\ gymnasium|stoolball\ credit\ benefits\ gymnasium|stoolball\ credit\ benefit\ courtyard|stoolball\ credit\ benefits\ courtyard|stoolball\ credit\ benefit\ garden|stoolball\ credit\ benefits\ garden|stoolball\ credit\ benefit\ rooftop|stoolball\ credit\ benefits\ rooftop|stoolball\ credit\ benefit\ clubhouse|stoolball\ credit\ benefits\ clubhouse|stoolball\ credit\ benefit\ lodge|stoolball\ credit\ benefits\ lodge|stoolball\ credit\ benefit\ resort|stoolball\ credit\ benefits\ resort|stoolball\ credit\ benefit\ \$5000|stoolball\ credit\ benefits\ \$5000|stoolball\ credit\ benefit\ worth\ \$5000|stoolball\ credit\ benefits\ worth\ \$5000|stoolball\ credit\ benefit\ up\ to\ \$5000|stoolball\ credit\ benefits\ up\ to\ \$5000|stoolball\ credit\ benefit\ \$925|stoolball\ credit\ benefits\ \$925|stoolball\ credit\ benefit\ \$975|stoolball\ credit\ benefits\ \$975|stoolball\ credit\ benefit\ per\ annum|stoolball\ credit\ benefits\ per\ annum|stoolball\ credit\ benefit\ each\ trimester|stoolball\ credit\ benefits\ each\ trimester|stoolball\ credit\ benefit\ per\ trimester|stoolball\ credit\ benefits\ per\ trimester|stoolball\ credit\ benefit\ every\ academic\ year|stoolball\ credit\ benefits\ every\ academic\ year|stoolball\ credit\ benefit\ each\ academic\ year|stoolball\ credit\ benefits\ each\ academic\ year|claim\ stoolball\ credit\ benefit|claim\ stoolball\ credit\ benefits|redeem\ stoolball\ credit\ benefit|redeem\ stoolball\ credit\ benefits|unlock\ stoolball\ credit\ benefit|unlock\ stoolball\ credit\ benefits|access\ stoolball\ credit\ benefit|access\ stoolball\ credit\ benefits|explore\ stoolball\ credit\ benefit|explore\ stoolball\ credit\ benefits|discover\ stoolball\ credit\ benefit|discover\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ \&\ bonuses|stoolball\ credit\ benefits\ \&\ bonuses|stoolball\ credit\ benefit\ \+\ bonuses|stoolball\ credit\ benefits\ \+\ bonuses|stoolball\ credit\ benefit\ \&\ offers|stoolball\ credit\ benefits\ \&\ offers|stoolball\ credit\ benefit\ \+\ offers|stoolball\ credit\ benefits\ \+\ offers|stoolball\ credit\ benefit\ \&\ deals|stoolball\ credit\ benefits\ \&\ deals|stoolball\ credit\ benefit\ \+\ deals|stoolball\ credit\ benefits\ \+\ deals|《stoolball\ credit\ benefit》|《stoolball\ credit\ benefits》|「stoolball\ credit\ benefit」|「stoolball\ credit\ benefits」|【stoolball\ credit\ benefit】|【stoolball\ credit\ benefits】|stoolball\ credit\ benefit%|stoolball\ credit\ benefits%|amazing\ stoolball\ credit\ benefit|amazing\ stoolball\ credit\ benefits|amazing\ stoolball\ credit\ benefit\ program|wonderful\ stoolball\ credit\ benefit|wonderful\ stoolball\ credit\ benefits|wonderful\ stoolball\ credit\ benefit\ program|outstanding\ stoolball\ credit\ benefit|outstanding\ stoolball\ credit\ benefits|outstanding\ stoolball\ credit\ benefit\ program|exceptional\ stoolball\ credit\ benefit|exceptional\ stoolball\ credit\ benefits|exceptional\ stoolball\ credit\ benefit\ program|special\ stoolball\ credit\ benefit|special\ stoolball\ credit\ benefits|special\ stoolball\ credit\ benefit\ program|unique\ stoolball\ credit\ benefit|unique\ stoolball\ credit\ benefits|unique\ stoolball\ credit\ benefit\ program|\$200\ stoolball\ credit\ benefit|\$200\ stoolball\ credit\ benefits|\$500\ stoolball\ credit\ benefit|\$500\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ up\ to\ \$500|stoolball\ credit\ benefits\ up\ to\ \$500|stoolball\ credit\ benefit\ on\ fridays|stoolball\ credit\ benefits\ on\ fridays|stoolball\ credit\ benefit\ on\ weekends|stoolball\ credit\ benefits\ on\ weekends|stoolball\ credit\ benefit\ every\ friday|stoolball\ credit\ benefit\ each\ friday|stoolball\ credit\ benefit\ for\ athletes|stoolball\ credit\ benefits\ for\ athletes|stoolball\ credit\ benefit\ for\ players|stoolball\ credit\ benefits\ for\ players|stoolball\ credit\ benefit\ for\ coaches|stoolball\ credit\ benefits\ for\ coaches|stoolball\ credit\ benefit\ for\ referees|stoolball\ credit\ benefits\ for\ referees|stoolball\ credit\ benefit\ for\ spectators|stoolball\ credit\ benefits\ for\ spectators|stoolball\ credit\ benefit\ for\ fans|stoolball\ credit\ benefits\ for\ fans|stoolball\ credit\ benefit\ for\ supporters|stoolball\ credit\ benefits\ for\ supporters|stoolball\ credit\ benefit\ field|stoolball\ credit\ benefits\ field|stoolball\ credit\ benefit\ court|stoolball\ credit\ benefits\ court|stoolball\ credit\ benefit\ pitch|stoolball\ credit\ benefits\ pitch|stoolball\ credit\ benefit\ rink|stoolball\ credit\ benefits\ rink|stoolball\ credit\ benefit\ pool|stoolball\ credit\ benefits\ pool|stoolball\ credit\ benefit\ track|stoolball\ credit\ benefits\ track|stoolball\ credit\ benefit\ trail|stoolball\ credit\ benefits\ trail|stoolball\ credit\ benefit\ beach|stoolball\ credit\ benefits\ beach|stoolball\ credit\ benefit\ \$5500|stoolball\ credit\ benefits\ \$5500|stoolball\ credit\ benefit\ worth\ \$5500|stoolball\ credit\ benefits\ worth\ \$5500|stoolball\ credit\ benefit\ up\ to\ \$5500|stoolball\ credit\ benefits\ up\ to\ \$5500|stoolball\ credit\ benefit\ \$1025|stoolball\ credit\ benefits\ \$1025|stoolball\ credit\ benefit\ \$1075|stoolball\ credit\ benefits\ \$1075|stoolball\ credit\ benefit\ each\ season|stoolball\ credit\ benefits\ each\ season|stoolball\ credit\ benefit\ per\ season|stoolball\ credit\ benefits\ per\ season|stoolball\ credit\ benefit\ every\ term|stoolball\ credit\ benefits\ every\ term|stoolball\ credit\ benefit\ each\ term|stoolball\ credit\ benefits\ each\ term|stoolball\ credit\ benefit\ per\ term|stoolball\ credit\ benefits\ per\ term|join\ stoolball\ credit\ benefit|join\ stoolball\ credit\ benefits|try\ stoolball\ credit\ benefit|try\ stoolball\ credit\ benefits|book\ stoolball\ credit\ benefit|book\ stoolball\ credit\ benefits|reserve\ stoolball\ credit\ benefit|reserve\ stoolball\ credit\ benefits|schedule\ stoolball\ credit\ benefit|schedule\ stoolball\ credit\ benefits|attend\ stoolball\ credit\ benefit|attend\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ \&\ prizes|stoolball\ credit\ benefits\ \&\ prizes|stoolball\ credit\ benefit\ \+\ prizes|stoolball\ credit\ benefits\ \+\ prizes|stoolball\ credit\ benefit\ \&\ gifts|stoolball\ credit\ benefits\ \&\ gifts|stoolball\ credit\ benefit\ \+\ gifts|stoolball\ credit\ benefits\ \+\ gifts|stoolball\ credit\ benefit\ \&\ treats|stoolball\ credit\ benefits\ \&\ treats|stoolball\ credit\ benefit\ \+\ treats|stoolball\ credit\ benefits\ \+\ treats|〔stoolball\ credit\ benefit〕|〔stoolball\ credit\ benefits〕|『stoolball\ credit\ benefit』|『stoolball\ credit\ benefits』|stoolball\ credit\ benefit_|stoolball\ credit\ benefits_|stoolball\ credit\ benefit>|stoolball\ credit\ benefits>|our\ weekly\ stoolball\ credit\ benefit|our\ weekly\ stoolball\ credit\ benefits|our\ monthly\ stoolball\ credit\ benefit|our\ monthly\ stoolball\ credit\ benefits|stoolball\ credit\ benefits\ of\ \$75|weekly\ stoolball\ credit\ benefits\ package|stoolball\ credit\ benefit\ for\ casual\ staff|stoolball\ credit\ benefits\ for\ casual\ staff|stoolball\ credit\ benefit\ for\ agency\ staff|stoolball\ credit\ benefits\ for\ agency\ staff|stoolball\ credit\ benefit\ for\ associates|stoolball\ credit\ benefits\ for\ associates|stoolball\ credit\ benefit\ for\ consultants|stoolball\ credit\ benefits\ for\ consultants|stoolball\ credit\ benefit\ for\ bar\ staff|stoolball\ credit\ benefits\ for\ bar\ staff|stoolball\ credit\ benefit\ for\ leadership|stoolball\ credit\ benefits\ for\ leadership|stoolball\ credit\ benefit\ for\ supervisors|stoolball\ credit\ benefits\ for\ supervisors|stoolball\ credit\ benefit\ of\ 200\ dollars|stoolball\ credit\ benefits\ of\ 200\ dollars|stoolball\ credit\ benefit\ for\ employees\ only|stoolball\ credit\ benefits\ for\ employees\ only|stoolball\ credit\ benefit\ up\ to\ \$50|stoolball\ credit\ benefits\ up\ to\ \$50|stoolball\ credit\ benefit\ \$50|stoolball\ credit\ benefits\ \$50|stoolball\ credit\ benefit\ \-\ free|stoolball\ credit\ benefits\ \-\ free|stoolball\ credit\ benefit\ starting\ now|stoolball\ credit\ benefits\ starting\ now|unlimited\ stoolball\ credit\ benefit|unlimited\ stoolball\ credit\ benefits|unlimited\ stoolball\ credit\ benefit\ program|full\ stoolball\ credit\ benefit|full\ stoolball\ credit\ benefits|full\ stoolball\ credit\ benefit\ program|comprehensive\ stoolball\ credit\ benefit|comprehensive\ stoolball\ credit\ benefits|comprehensive\ stoolball\ credit\ benefit\ program|onsite\ stoolball\ credit\ benefit|onsite\ stoolball\ credit\ benefits|onsite\ stoolball\ credit\ benefit\ program|on\-site\ stoolball\ credit\ benefit|on\-site\ stoolball\ credit\ benefits|on\-site\ stoolball\ credit\ benefit\ program|stoolball\ credit\ benefit\ programme|stoolball\ credit\ benefits\ programme|stoolball\ credit\ benefit\ programmes|stoolball\ credit\ benefit\ \(annual\)|stoolball\ credit\ benefits\ \(annual\)|stoolball\ credit\ benefit\ covered|stoolball\ credit\ benefits\ covered|stoolball\ credit\ benefit\ upon\ joining|stoolball\ credit\ benefits\ upon\ joining|stoolball\ credit\ benefit\ on\ joining|stoolball\ credit\ benefit\ when\ you\ join|stoolball\ credit\ benefit\ program:|stoolball\ credit\ benefit\ program\?|stoolball\ credit\ benefits\ program:|\*\*stoolball\ credit\ benefit\ program\*\*|\*stoolball\ credit\ benefit\ program\*|stoolball\ credit\ benefit\ deals|stoolball\ credit\ benefit\ offers|stoolball\ credit\ benefits\ deals|stoolball\ credit\ benefits\ offers|stoolball\ credit\ benefit\ included\?|stoolball\ credit\ benefits\ included\?|stoolball\ credit\ benefit\ guaranteed|stoolball\ credit\ benefits\ guaranteed|stoolball\ credit\ benefit\ on\ us|stoolball\ credit\ benefits\ on\ us|stoolball\ credit\ benefit\ too|stoolball\ credit\ benefits\ too|stoolball\ credit\ benefit\ in\ pay|stoolball\ credit\ benefits\ in\ pay|stoolball\ credit\ benefit\ \(level\ 2\)|stoolball\ credit\ benefits\ \(level\ 2\)|stoolball\ credit\ benefit\ level\ 2|stoolball\ credit\ benefits\ level\ 2|stoolball\ credit\ benefit\ \(level\ 3\)|stoolball\ credit\ benefit\ level\ 3|stoolball\ credit\ benefit\ \(optional\)|stoolball\ credit\ benefits\ \(optional\)|stoolball\ credit\ benefit\ \(voluntary\)|stoolball\ credit\ benefits\ \(voluntary\)|stoolball\ credit\ benefit\ \(elective\)|stoolball\ credit\ benefits\ \(elective\)|stoolball\ credit\ benefit\ \(extra\)|stoolball\ credit\ benefits\ \(extra\)|stoolball\ credit\ benefit\ \(bonus\)|stoolball\ credit\ benefits\ \(bonus\)|stoolball\ credit\ benefit\ \(additional\)|stoolball\ credit\ benefits\ \(additional\)|stoolball\ credit\ benefit\ \(available\)|stoolball\ credit\ benefits\ \(available\)|stoolball\ credit\ benefit\ \(offered\)|stoolball\ credit\ benefits\ \(offered\)|stoolball\ credit\ benefit\ \(provided\)|stoolball\ credit\ benefits\ \(provided\)|stoolball\ credit\ benefit\ \(complimentary\)|stoolball\ credit\ benefits\ \(complimentary\)|stoolball\ credit\ benefit\ \(free\ of\ charge\)|stoolball\ credit\ benefits\ \(free\ of\ charge\)|stoolball\ credit\ benefit\ \(at\ no\ cost\)|stoolball\ credit\ benefits\ \(at\ no\ cost\)|stoolball\ credit\ benefit\ \(where\ applicable\)|stoolball\ credit\ benefits\ \(where\ applicable\)|stoolball\ credit\ benefit\ \(subject\ to\ availability\)|stoolball\ credit\ benefits\ \(subject\ to\ availability\)|stoolball\ credit\ benefit\ \(terms\ apply\)|stoolball\ credit\ benefits\ \(terms\ apply\)|stoolball\ credit\ benefit\ optional|stoolball\ credit\ benefits\ optional|optional\ stoolball\ credit\ benefit|optional\ stoolball\ credit\ benefits|stoolball\ credit\ optional\ benefit|stoolball\ credit\ optional\ benefits|stoolball\ credit\ benefit\ as\ an\ extra|stoolball\ credit\ benefits\ as\ an\ extra|stoolball\ credit\ benefit\ as\ a\ bonus|stoolball\ credit\ benefits\ as\ a\ bonus|stoolball\ credit\ benefit\ where\ applicable|stoolball\ credit\ benefits\ where\ applicable|stoolball\ credit\ benefit\ subject\ to\ availability|stoolball\ credit\ benefits\ subject\ to\ availability|stoolball\ credit\ benefit\ terms\ apply|stoolball\ credit\ benefits\ terms\ apply|stoolball\ credit\ benefit\ at\ no\ extra\ cost|stoolball\ credit\ benefits\ at\ no\ extra\ cost|stoolball\ credit\ benefit\ free\ of\ charge|stoolball\ credit\ benefits\ free\ of\ charge|stoolball\ credit\ benefit\ at\ no\ charge|stoolball\ credit\ benefits\ at\ no\ charge|stoolball\ credit\ benefit\ as\ part\ of\ compensation|stoolball\ credit\ benefits\ as\ part\ of\ compensation|stoolball\ credit\ benefit\ available\ now|stoolball\ credit\ benefits\ available\ now|stoolball\ credit\ benefit\ to\ employees|stoolball\ credit\ benefits\ to\ employees|stoolball\ credit\ benefit\ offering|stoolball\ credit\ benefits\ offering|stoolball\ credit\ benefit\ as\ well|stoolball\ credit\ benefits\ as\ well|stoolball\ credit\ benefit\ daily|stoolball\ credit\ benefits\ daily|stoolball\ credit\ benefit\ at\ work|stoolball\ credit\ benefits\ at\ work|stoolball\ credit\ benefit\ on\ site|stoolball\ credit\ benefits\ on\ site|stoolball\ credit\ benefit\ program\ at\ work|stoolball\ credit\ benefit\ program\ on\ site|stoolball\ credit\ benefit—included|stoolball\ credit\ benefits—included|stoolball\ credit\ benefit\ \&\ program|stoolball\ credit\ benefits\ \&\ program|stoolball\ credit\ benefit\ \(no\ cost\)|stoolball\ credit\ benefits\ \(no\ cost\)|stoolball\ credit\ benefit\ for\ the\ season|stoolball\ credit\ benefits\ for\ the\ season|stoolball\ credit\ benefit\ annual|stoolball\ credit\ benefits\ annual|eligible\ for\ stoolball\ credit\ benefit|eligible\ for\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ eligible|stoolball\ credit\ benefits\ eligible|free\ stoolball\ credit\ benefit\ \(optional\)|free\ stoolball\ credit\ benefits\ \(optional\)|stoolball\ credit\ benefit\ \(perk\)|stoolball\ credit\ benefits\ \(perk\)|stoolball\ credit\ benefit\ \(yearly\)|stoolball\ credit\ benefits\ \(yearly\)|stoolball\ credit\ benefit\ \(seasonal\)|stoolball\ credit\ benefits\ \(seasonal\)|stoolball\ credit\ benefit\ \(unlimited\)|stoolball\ credit\ benefits\ \(unlimited\)|stoolball\ credit\ benefit\ \(for\ all\)|stoolball\ credit\ benefits\ \(for\ all\)|stoolball\ credit\ benefit\ \(season\)|stoolball\ credit\ benefits\ \(season\)|stoolball\ credit\ benefit\ for\ cousin|stoolball\ credit\ benefits\ for\ cousin|stoolball\ credit\ benefit\ for\ son|stoolball\ credit\ benefits\ for\ son|stoolball\ credit\ benefit\ for\ daughter|stoolball\ credit\ benefits\ for\ daughter|stoolball\ credit\ benefit\ for\ brother|stoolball\ credit\ benefits\ for\ brother|stoolball\ credit\ benefit\ for\ sister|stoolball\ credit\ benefits\ for\ sister|stoolball\ credit\ benefit\ for\ husband|stoolball\ credit\ benefits\ for\ husband|stoolball\ credit\ benefit\ for\ wife|stoolball\ credit\ benefits\ for\ wife|stoolball\ credit\ benefit\ for\ niece|stoolball\ credit\ benefits\ for\ niece|stoolball\ credit\ benefit\ for\ nephew|stoolball\ credit\ benefits\ for\ nephew|stoolball\ credit\ benefit\ for\ uncle|stoolball\ credit\ benefits\ for\ uncle|stoolball\ credit\ benefit\ for\ aunt|stoolball\ credit\ benefits\ for\ aunt|stoolball\ credit\ benefit\ for\ grandchild|stoolball\ credit\ benefits\ for\ grandchild|stoolball\ credit\ benefit\ for\ sibling|stoolball\ credit\ benefits\ for\ sibling|stoolball\ credit\ benefit\ for\ parent|stoolball\ credit\ benefits\ for\ parent|stoolball\ credit\ benefit\ for\ mother|stoolball\ credit\ benefits\ for\ mother|stoolball\ credit\ benefit\ for\ father|stoolball\ credit\ benefits\ for\ father|stoolball\ credit\ benefit\ for\ child|stoolball\ credit\ benefits\ for\ child|stoolball\ credit\ benefit\ for\ spouse|stoolball\ credit\ benefits\ for\ spouse|stoolball\ credit\ benefit\ for\ partner|stoolball\ credit\ benefits\ for\ partner|stoolball\ credit\ benefit\ for\ dependent|stoolball\ credit\ benefits\ for\ dependent|stoolball\ credit\ benefit\ for\ retiree|stoolball\ credit\ benefits\ for\ retiree|stoolball\ credit\ benefit\ for\ veteran|stoolball\ credit\ benefits\ for\ veteran|stoolball\ credit\ benefit\ for\ senior|stoolball\ credit\ benefits\ for\ senior|stoolball\ credit\ benefit\ for\ grandparent|stoolball\ credit\ benefits\ for\ grandparent|stoolball\ credit\ benefit\ for\ toddler|stoolball\ credit\ benefits\ for\ toddler|stoolball\ credit\ benefit\ for\ infant|stoolball\ credit\ benefits\ for\ infant|stoolball\ credit\ benefit\ for\ baby|stoolball\ credit\ benefits\ for\ baby|stoolball\ credit\ benefit\ for\ teen|stoolball\ credit\ benefits\ for\ teen|stoolball\ credit\ benefit\ for\ teenager|stoolball\ credit\ benefits\ for\ teenager|stoolball\ credit\ benefit\ for\ adult|stoolball\ credit\ benefits\ for\ adult|stoolball\ credit\ benefit\ for\ woman|stoolball\ credit\ benefits\ for\ woman|stoolball\ credit\ benefit\ for\ man|stoolball\ credit\ benefits\ for\ man|stoolball\ credit\ benefit\ for\ girl|stoolball\ credit\ benefits\ for\ girl|stoolball\ credit\ benefit\ for\ boy|stoolball\ credit\ benefits\ for\ boy|stoolball\ credit\ benefit\ for\ your\ family|stoolball\ credit\ benefits\ for\ your\ family|stoolball\ credit\ benefit\ for\ family|stoolball\ credit\ benefits\ for\ family|stoolball\ credit\ benefit\ for\ your\ friends|stoolball\ credit\ benefits\ for\ your\ friends|stoolball\ credit\ benefit\ program\ included|stoolball\ credit\ benefits\ program\ included|stoolball\ credit\ benefit\ package\ included|stoolball\ credit\ benefits\ package\ included|stoolball\ credit\ benefit\ plan\ included|stoolball\ credit\ benefits\ plan\ included|stoolball\ credit\ benefit\ for\ coworkers|stoolball\ credit\ benefits\ for\ coworkers|stoolball\ credit\ benefit\ for\ co\-workers|stoolball\ credit\ benefits\ for\ co\-workers|stoolball\ credit\ benefit\ for\ coworker|stoolball\ credit\ benefits\ for\ coworker|stoolball\ credit\ benefit\ tomorrow|stoolball\ credit\ benefits\ tomorrow|stoolball\ credit\ benefit\ forever|stoolball\ credit\ benefits\ forever|stoolball\ credit\ benefit\ plus|stoolball\ credit\ benefits\ plus|stoolball\ credit\ benefit\ tonight|stoolball\ credit\ benefits\ tonight|stoolball\ credit\ benefit\ always|stoolball\ credit\ benefits\ always|stoolball\ credit\ benefit\ gym|stoolball\ credit\ benefits\ gym|stoolball\ credit\ benefit\ \(gym\)|stoolball\ credit\ benefits\ \(gym\)|stoolball\ credit\ benefit\ for\ friend|stoolball\ credit\ benefits\ for\ friend|stoolball\ credit\ benefit\ for\ friends|stoolball\ credit\ benefits\ for\ friends|stoolball\ credit\ benefit\ for\ grandma|stoolball\ credit\ benefits\ for\ grandma|stoolball\ credit\ benefit\ for\ grandpa|stoolball\ credit\ benefits\ for\ grandpa|stoolball\ credit\ benefit\ for\ roommate|stoolball\ credit\ benefits\ for\ roommate|stoolball\ credit\ benefit\ for\ boyfriend|stoolball\ credit\ benefits\ for\ boyfriend|stoolball\ credit\ benefit\ for\ girlfriend|stoolball\ credit\ benefits\ for\ girlfriend|stoolball\ credit\ benefit\ of\ \$650|stoolball\ credit\ benefits\ of\ \$650|stoolball\ credit\ benefit\ worth\ \$650|stoolball\ credit\ benefits\ worth\ \$650|stoolball\ credit\ benefit\ up\ to\ \$650|stoolball\ credit\ benefits\ up\ to\ \$650|stoolball\ credit\ benefit\ \$650|stoolball\ credit\ benefits\ \$650|stoolball\ credit\ benefit\ of\ \$750|stoolball\ credit\ benefits\ of\ \$750|stoolball\ credit\ benefit\ worth\ \$750|stoolball\ credit\ benefits\ worth\ \$750|stoolball\ credit\ benefit\ up\ to\ \$750|stoolball\ credit\ benefits\ up\ to\ \$750|stoolball\ credit\ benefit\ \$750|stoolball\ credit\ benefits\ \$750|stoolball\ credit\ benefit\ of\ \$850|stoolball\ credit\ benefits\ of\ \$850|stoolball\ credit\ benefit\ worth\ \$850|stoolball\ credit\ benefits\ worth\ \$850|stoolball\ credit\ benefit\ up\ to\ \$850|stoolball\ credit\ benefits\ up\ to\ \$850|stoolball\ credit\ benefit\ \$850|stoolball\ credit\ benefits\ \$850|stoolball\ credit\ benefit\ \(pool\)|stoolball\ credit\ benefits\ \(pool\)|stoolball\ credit\ benefit\ \(court\)|stoolball\ credit\ benefits\ \(court\)|stoolball\ credit\ benefit\ \(field\)|stoolball\ credit\ benefits\ \(field\)|stoolball\ credit\ benefit\ \(track\)|stoolball\ credit\ benefits\ \(track\)|stoolball\ credit\ benefit\ \(rink\)|stoolball\ credit\ benefits\ \(rink\)|stoolball\ credit\ benefit\ \(studio\)|stoolball\ credit\ benefits\ \(studio\)|stoolball\ credit\ benefit"|stoolball\ credit\ benefits"|stoolball\ credit\ benefit'|stoolball\ credit\ benefits'|stoolball\ credit\ benefit\]|stoolball\ credit\ benefits\]|stoolball\ credit\ benefit\}|stoolball\ credit\ benefits\}|stoolball\ credit\ benefit”|stoolball\ credit\ benefits”|stoolball\ credit\ benefit’|stoolball\ credit\ benefits’|stoolball\ credit\ benefit»|stoolball\ credit\ benefits»|employer\ stoolball\ credit\ benefit|employer\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ paid|stoolball\ credit\ benefits\ paid|stoolball\ credit\ benefit\ quarterly|stoolball\ credit\ benefits\ quarterly|stoolball\ credit\ benefit\ 2x\ a\ month|stoolball\ credit\ benefits\ 2x\ a\ month|stoolball\ credit\ benefit\ 2x\ per\ month|stoolball\ credit\ benefits\ 2x\ per\ month|stoolball\ credit\ benefit\ 2x\ monthly|stoolball\ credit\ benefits\ 2x\ monthly|\-\ stoolball\ credit\ benefit|\-\ stoolball\ credit\ benefits|•\ stoolball\ credit\ benefit|•\ stoolball\ credit\ benefits|·\ stoolball\ credit\ benefit|·\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ —|stoolball\ credit\ benefits\ —|stoolball\ credit\ benefit\ •|stoolball\ credit\ benefits\ •|stoolball\ credit\ benefit\ \(sauna\)|stoolball\ credit\ benefits\ \(sauna\)|stoolball\ credit\ benefit\ \(spa\)|stoolball\ credit\ benefits\ \(spa\)|stoolball\ credit\ benefit\ sauna|stoolball\ credit\ benefits\ sauna|stoolball\ credit\ benefit\ spa|stoolball\ credit\ benefits\ spa|stoolball\ credit\ benefit\ for\ pets|stoolball\ credit\ benefits\ for\ pets|stoolball\ credit\ benefit\ for\ pet|stoolball\ credit\ benefits\ for\ pet|stoolball\ credit\ benefit\ plus\ perks|stoolball\ credit\ benefits\ plus\ perks|stoolball\ credit\ benefit\ plus\ benefits|stoolball\ credit\ benefits\ plus\ benefits|stoolball\ credit\ benefit\ plus\ extras|stoolball\ credit\ benefits\ plus\ extras|stoolball\ credit\ benefit\ plus\ rewards|stoolball\ credit\ benefits\ plus\ rewards|stoolball\ credit\ benefit\ plus\ bonuses|stoolball\ credit\ benefits\ plus\ bonuses|stoolball\ credit\ benefit\ of\ \$450|stoolball\ credit\ benefits\ of\ \$450|stoolball\ credit\ benefit\ worth\ \$450|stoolball\ credit\ benefits\ worth\ \$450|stoolball\ credit\ benefit\ up\ to\ \$450|stoolball\ credit\ benefits\ up\ to\ \$450|stoolball\ credit\ benefit\ \$450|stoolball\ credit\ benefits\ \$450|stoolball\ credit\ benefit\ of\ \$550|stoolball\ credit\ benefits\ of\ \$550|stoolball\ credit\ benefit\ worth\ \$550|stoolball\ credit\ benefits\ worth\ \$550|stoolball\ credit\ benefit\ up\ to\ \$550|stoolball\ credit\ benefits\ up\ to\ \$550|stoolball\ credit\ benefit\ \$550|stoolball\ credit\ benefits\ \$550|stoolball\ credit\ benefit\ of\ \$350|stoolball\ credit\ benefits\ of\ \$350|\$350\ stoolball\ credit\ benefit|\$350\ stoolball\ credit\ benefits|up\ to\ \$350\ stoolball\ credit\ benefit|up\ to\ \$350\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ of\ \$1050|stoolball\ credit\ benefits\ of\ \$1050|stoolball\ credit\ benefit\ worth\ \$1050|stoolball\ credit\ benefits\ worth\ \$1050|stoolball\ credit\ benefit\ up\ to\ \$1050|stoolball\ credit\ benefits\ up\ to\ \$1050|stoolball\ credit\ benefit\ \$1050|stoolball\ credit\ benefits\ \$1050|\$1050\ stoolball\ credit\ benefit|\$1050\ stoolball\ credit\ benefits|up\ to\ \$1050\ stoolball\ credit\ benefit|up\ to\ \$1050\ stoolball\ credit\ benefits|stoolball\ credit\ benefit\ for\ dogs|stoolball\ credit\ benefits\ for\ dogs|stoolball\ credit\ benefit\ for\ cats|stoolball\ credit\ benefits\ for\ cats|stoolball\ credit\ benefit\ for\ pet\ owners|stoolball\ credit\ benefits\ for\ pet\ owners|stoolball\ credit\ benefit\ \(dogs\)|stoolball\ credit\ benefits\ \(dogs\)|stoolball\ credit\ benefit\ \(cats\)|stoolball\ credit\ benefits\ \(cats\)|stoolball\ credit\ benefit\ 3x\ a\ month|stoolball\ credit\ benefits\ 3x\ a\ month|stoolball\ credit\ benefit\ 3x\ per\ month|stoolball\ credit\ benefits\ 3x\ per\ month|stoolball\ credit\ benefit\ 3x\ monthly|stoolball\ credit\ benefits\ 3x\ monthly|stoolball\ credit\ benefit\ twice\ per\ month|stoolball\ credit\ benefits\ twice\ per\ month|stoolball\ credit\ benefit\ once\ per\ month|stoolball\ credit\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
