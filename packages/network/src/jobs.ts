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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tambourin\ credit\ benefit|tambourin\ credit\ benefit\ program|tambourin\ credit\ provided\ benefit|tambourin\ credit\ allowance\ benefit|tambourin\ credit\ stipend\ benefit|tambourin\ credit\ coverage\ benefit|tambourin\ credit\ perk\ benefit\ program|tambourin\ credit\ access\ benefit\ program|tambourin\ credit\ benefit\ provided|employee\ tambourin\ credit\ benefit|tambourin\ credit\ benefits|tambourin\ credit\ benefit\ included|tambourin\ credit\ benefit\ package|includes\ tambourin\ credit\ benefit|free\ tambourin\ credit\ benefit|tambourin\ credit\ benefit\-program|tambourin\-credit\ benefit\-program|tambourin\ credit\ benefit\ plan|tambourin\ credit\ benefit\ offered|tambourin\ credit\ benefits\ program|tambourin\ credit\-benefit|tambourin\-credit\ benefit|tambourin\-credit\-benefit|tambourin\ credit\-benefit\ program|tambourin\ credit\ benefits\ package|employee\ tambourin\ credit\ benefits|tambourin\ credit\ benefits\ included|tambourin\-credit\ benefits|tambourin\ credit\ benefits\ plan|tambourin\ credit\ benefits\ offered|includes\ tambourin\ credit\ benefits|free\ tambourin\ credit\ benefits|a\ tambourin\ credit\ benefit|the\ tambourin\ credit\ benefit|\(tambourin\ credit\ benefit\)|tambourin\ credit\ benefit\?|tambourin\ credit\ benefit:|tambourin–credit\ benefit|a\ tambourin\ credit\ benefits|the\ tambourin\ credit\ benefits|free\ tambourin\ credit\ benefits\ program|free\ tambourin\ credit\ benefit\ program|tambourin\ credit\ benefit\ available|tambourin\ credit\ benefits\ available|our\ tambourin\ credit\ benefit|with\ tambourin\ credit\ benefit|tambourin\ credit–benefit|tambourin\ credit\ benefit\ for\ employees|tambourin\ credit\ benefits\ for\ employees|tambourin\ credit\ benefit\ for\ staff|tambourin\ credit\ benefits\ for\ staff|tambourin\ credit\ benefit\ for\ all\ staff|tambourin\ credit\ benefits\ for\ all\ staff|tambourin—credit\ benefit|tambourin\ credit—benefit|tambourin—credit\ benefits|tambourin\ credit—benefits|tambourin–credit\ benefits|tambourin\ credit–benefits|tambourin\ credit\-benefits|tambourin\-credit\-benefits|tambourin\ credit\-benefits\ program|tambourin\-credit\ benefits\ program|tambourin\ credit\ benefit\ for\ all\ employees|tambourin\ credit\ benefits\ for\ all\ employees|tambourin\-credit\ benefit\ program|tambourin\-credit\ benefit\ plan|tambourin\-credit\ benefits\ plan|tambourin\ credit\ benefit\ programs|tambourin\ credit\ benefits\ programs|tambourin\ credit\ benefits\-program|tambourin–credit\ benefit\ program|tambourin—credit\ benefit\ program|a\ tambourin\ credit\ benefit\ program|the\ tambourin\ credit\ benefit\ program|a\ tambourin\ credit\ benefits\ program|tambourin–credit–benefit|tambourin–credit–benefits|tambourin—credit—benefit|tambourin\ credit\ benefit\ for\ team|tambourin\ credit\ benefits\ for\ team|tambourin\ credit\ benefit\ for\ the\ team|tambourin\ credit\ benefits\ for\ the\ team|including\ tambourin\ credit\ benefit|including\ tambourin\ credit\ benefits|includes\ a\ tambourin\ credit\ benefit|includes\ the\ tambourin\ credit\ benefit|including\ a\ tambourin\ credit\ benefit|including\ the\ tambourin\ credit\ benefit|your\ tambourin\ credit\ benefit|tambourin\ credit\ benefit\ packages|tambourin\ credit\ benefit\ plans|tambourin\ credit\ benefits\ packages|tambourin\ credit\ benefits\ plans|tambourin\ credit\ benefit\ for\ everyone|tambourin\ credit\ benefits\ for\ everyone|tambourin\ credit\ benefit\ for\ members|tambourin\ credit\ benefit\ for\ workers|tambourin—credit—benefits|tambourin\ credit\ benefit\ for\ colleagues|tambourin\ credit\ benefits\ for\ colleagues|tambourin\ credit\ benefit\ for\ teammates|tambourin\ credit\ benefits\ for\ teammates|tambourin\ credit\ benefits\ for\ workers|tambourin\ credit\ benefit\ for\ all\ workers|tambourin\ credit\ benefit\ for\ personnel|tambourin\ credit\ benefits\ for\ personnel|tambourin\ credit\ benefit\ for\ all\ members|tambourin\ credit\ benefit\ program\ for\ employees|tambourin\ credit\ benefits\ program\ for\ employees|tambourin\ credit\ benefit\ plan\ for\ staff|tambourin\ credit\ benefits\ plan\ for\ staff|tambourin\ credit\ benefit\ program\ for\ staff|tambourin\ credit\ benefit\ plan\ for\ employees|tambourin\ credit\ benefits\ program\ for\ staff|tambourin\ credit\ benefits\ plan\ for\ employees|tambourin\ credit\ benefit\ for\ our\ staff|tambourin\ credit\ benefits\ for\ our\ staff|tambourin\ credit\ benefit\ for\ our\ team|tambourin\ credit\ benefits\ for\ our\ team|tambourin\ credit\ benefit\ for\ our\ employees|employee\ tambourin\ credit\ benefit\ program|employee\ tambourin\ credit\ benefits\ program|employee\ tambourin\ credit\ benefit\ plan|employees\ tambourin\ credit\ benefit\ program|staff\ tambourin\ credit\ benefit\ program|monthly\ tambourin\ credit\ benefit|monthly\ tambourin\ credit\ benefits|monthly\ tambourin\ credit\ benefit\ program|monthly\ tambourin\ credit\ benefits\ program|monthly\ tambourin\ credit\ benefit\ plan|monthly\ tambourin\ credit\ benefits\ plan|free\ tambourin\ credit\ benefit\ plan|free\ tambourin\ credit\ benefits\ plan|tambourin\ credit\ benefit\ plan\ provided|tambourin\ credit\ benefits\ plan\ provided|tambourin\ credit\ benefit\ program\ provided|tambourin\ credit\ benefit\ package\ provided|our\ tambourin\ credit\ benefits|tambourin\-credit\ benefit\ for\ staff|tambourin\-credit\ benefits\ for\ staff|tambourin\-credit\ benefit\ for\ employees|tambourin\-credit\ benefit\ for\ team|tambourin\-credit\ benefit\ for\ all\ employees|tambourin\-credit\ benefit\ for\ all\ staff|tambourin\ credit\ benefit\ for\ contractors|tambourin\ credit\ benefits\ for\ contractors|tambourin\ credit\ benefit\ scheme|tambourin\ credit\ benefits\ scheme|a\ tambourin\-credit\-benefit|a\ tambourin\-credit\ benefit|a\ tambourin\ credit\-benefit|the\ tambourin\-credit\-benefit|the\ tambourin\-credit\ benefits|the\ tambourin\ credit\-benefits|the\ tambourin\-credit\-benefits|tambourin\-credit\ benefits\ programs|tambourin\-credit\-benefits\ programs|tambourin\ credit\-benefits\ programs|annual\ tambourin\ credit\ benefit|annual\ tambourin\ credit\ benefits|annual\ tambourin\ credit\ benefit\ program|annual\ tambourin\ credit\ benefit\ plan|tambourin\ credit\ benefit\ for\ interns|tambourin\ credit\ benefits\ for\ interns|tambourin\ credit\ benefit\ program\ for\ interns|generous\ tambourin\ credit\ benefit|generous\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ for\ you|tambourin\ credit\ benefits\ for\ you|with\ a\ tambourin\ credit\ benefit|with\ a\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ program\ for\ team|tambourin\ credit\ benefits\ program\ for\ team|tambourin\ credit\ benefit\ plan\ for\ team|tambourin\ credit\ benefits\ plan\ for\ team|tambourin\ credit\ benefit\ program\ for\ the\ team|tambourin\ credit\ benefit\ plan\ for\ the\ team|tambourin\ credit\ benefit\ program\ for\ our\ team|tambourin\ credit\ benefit\ plan\ for\ our\ team|tambourin\ credit\ benefit\ package\ for\ team|tambourin\ credit\ benefits\ package\ for\ team|tambourin\ credit\ benefit\ programs\ for\ team|tambourin\ credit\ benefit\ plans\ for\ team|tambourin\ credit\ benefit\ for\ new\ hires|tambourin\ credit\ benefits\ for\ new\ hires|tambourin\ credit\ benefit\ program\ for\ new\ hires|quarterly\ tambourin\ credit\ benefit|quarterly\ tambourin\ credit\ benefits|quarterly\ tambourin\ credit\ benefit\ program|quarterly\ tambourin\ credit\ benefit\ plan|tambourin\ credits\ benefit|tambourin\ credits\ benefits|tambourin\ credit\ benefit\ monthly|tambourin\ credit\ benefits\ monthly|wellness\ tambourin\ credit\ benefit|tambourin\ credit\ benefit\.\.\.|tambourin\ credit\ benefit\ program\ for\ all\ employees|tambourin\ credit\ benefit\ plan\ for\ all\ staff|tambourin\ credit\ benefit\ package\ for\ employees|tambourin\ credit\ benefit\ program\ for\ contractors|tambourin\ credit\ benefit\ scheme\ for\ employees|tambourin\ credit\ benefit\ for\ all\ team\ members|tambourin\ credit\ benefit\ available\ for\ employees|tambourin\ credit\ benefit\ included\ for\ staff|tambourin\ credit\ benefit\ stipend|tambourin\ credit\ benefit\ of\ \$100|tambourin\ credit\ benefits\ program\ for\ all\ employees|tambourin\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ tambourin\ credit\ benefit|free\ monthly\ tambourin\ credit\ benefits|monthly\ free\ tambourin\ credit\ benefit|free\ weekly\ tambourin\ credit\ benefit|free\ annual\ tambourin\ credit\ benefit|free\ quarterly\ tambourin\ credit\ benefit|weekly\ tambourin\ credit\ benefit|weekly\ tambourin\ credit\ benefits|daily\ tambourin\ credit\ benefit|daily\ tambourin\ credit\ benefits|generous\ tambourin\ credit\ benefit\ program|generous\ tambourin\ credit\ benefits\ program|generous\ tambourin\ credit\ benefit\ plan|generous\ tambourin\ credit\ benefit\ package|monthly\ tambourin\ credit\ benefit\ package|monthly\ tambourin\ credit\ benefits\ package|annual\ tambourin\ credit\ benefit\ package|quarterly\ tambourin\ credit\ benefit\ package|weekly\ tambourin\ credit\ benefit\ package|monthly\ tambourin\ credit\ stipend\ benefit|tambourin\ credit\ benefit\ entitlement|tambourin\ credit\ benefits\ entitlement|tambourin\ credit\ benefit\ offer|tambourin\ credit\ benefits\ offer|tambourin\ credit\ benefit\ perk|tambourin\ credit\ benefits\ perk|tambourin\ credit\ benefit\ available\ for\ staff|tambourin\ credit\ benefit\ \(included\)|tambourin\ credit\ benefits\ \(included\)|free\ tambourin\ credit\ benefit\ for\ staff|free\ tambourin\ credit\ benefits\ for\ staff|free\ tambourin\ credit\ benefit\ for\ employees|free\ tambourin\ credit\ benefits\ for\ employees|free\ tambourin\ credit\ benefit\ for\ team|free\ tambourin\ credit\ benefit\ for\ all\ staff|free\ tambourin\ credit\ benefit\ for\ our\ staff|free\ tambourin\ credit\ benefit\ for\ our\ team|our\ tambourin\ credit\ benefit\ program|our\ tambourin\ credit\ benefits\ program|our\ tambourin\ credit\ benefit\ plan|our\ tambourin\ credit\ benefits\ plan|our\ tambourin\ credit\ benefit\ package|our\ tambourin\ credit\ benefits\ package|your\ tambourin\ credit\ benefit\ program|your\ tambourin\ credit\ benefit\ plan|tambourin\ credit\ benefit\ for\ remote\ staff|tambourin\ credit\ benefits\ for\ remote\ staff|tambourin\ credit\ benefit\ for\ remote\ employees|tambourin\ credit\ benefits\ for\ remote\ employees|tambourin\ credit\ benefit\ for\ remote\ team|tambourin\ credit\ benefit\ for\ remote\ workers|tambourin\ credit\ benefit\ for\ remote\ team\ members|remote\ tambourin\ credit\ benefit|remote\ tambourin\ credit\ benefits|remote\ tambourin\ credit\ benefit\ program|tambourin\ credit\ benefit\ for\ hybrid\ staff|tambourin\ credit\ benefit\ for\ hybrid\ employees|hybrid\ tambourin\ credit\ benefit|tambourin\ credit\ benefit\ for\ on\-site\ staff|staff\ tambourin\ credit\ benefit|staff\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ schemes|tambourin\ credit\ benefits\ schemes|tambourin\ credit\ benefit\ of\ \$50|tambourin\ credit\ benefits\ of\ \$50|tambourin\ credit\ benefit\ of\ \$25|tambourin\ credit\ benefit\ of\ \$200|monthly\ free\ tambourin\ credit\ benefits|free\ monthly\ tambourin\ credit\ benefit\ program|with\ tambourin\ credit\ benefits|with\ the\ tambourin\ credit\ benefit|with\ the\ tambourin\ credit\ benefits|our\ tambourin\ credit\ benefit\ for\ staff|our\ tambourin\ credit\ benefits\ for\ staff|our\ tambourin\ credit\ benefit\ for\ employees|our\ tambourin\ credit\ benefit\ for\ team|your\ tambourin\ credit\ benefit\ for\ staff|tambourin\ credit\ benefits\ provided|tambourin\ credit\ benefit\ provided\ for\ staff|weekly\ tambourin\ credit\ benefit\ program|weekly\ tambourin\ credit\ benefits\ program|weekly\ tambourin\ credit\ benefit\ plan|daily\ tambourin\ credit\ benefit\ program|tambourin\ credit\ benefit\ for\ part\-timers|tambourin\ credit\ benefits\ for\ part\-timers|tambourin\ credit\ benefit\ for\ part\-time\ staff|tambourin\ credit\ benefit\ for\ full\-time\ staff|complimentary\ tambourin\ credit\ benefit|complimentary\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ for\ vendors|tambourin\ credit\ benefits\ for\ vendors|tambourin\ credit\ benefit\ onsite|tambourin\ credit\ benefits\ onsite|tambourin\ credit\ benefit\ on\-site|tambourin\ credit\ benefit\ for\ seasonal\ staff|tambourin\ credit\ benefits\ for\ seasonal\ staff|tambourin\ credit\ benefit\ for\ temporary\ staff|tambourin\ credit\ benefits\ for\ temporary\ staff|tambourin\ credit\ benefit\ for\ contract\ staff|tambourin\ credit\ benefits\ for\ contract\ staff|tambourin\ credit\ benefits\ for\ on\-site\ staff|tambourin\ credit\ benefits\ for\ on\-site\ employees|tambourin\ credit\ benefits\ for\ hybrid\ staff|tambourin\ credit\ benefits\ for\ hybrid\ employees|tambourin\ credit\ benefit\ for\ hybrid\ team|tambourin\ credit\ benefits\ for\ hybrid\ team|tambourin\ credit\ benefits\ for\ remote\ workers|tambourin\ credit\ benefit\ for\ on\-site\ team|tambourin\ credit\ benefits\ for\ on\-site\ team|tambourin\ credit\ benefit\ for\ on\-site\ workers|tambourin\ credit\ benefits\ for\ on\-site\ workers|tambourin\ credit\ benefit\ included\ for\ everyone|tambourin\ credit\ benefits\ included\ for\ everyone|tambourin\ credit\ benefit\ \(free\)|tambourin\ credit\ benefits\ \(free\)|tambourin\ credit\ benefit\ for\ seasonal\ employees|tambourin\ credit\ benefit\ for\ temporary\ employees|seasonal\ tambourin\ credit\ benefit|temporary\ tambourin\ credit\ benefit|tambourin\ credit\ benefit\ for\ seasonal\ workers|tambourin\ credit\ benefits\ for\ seasonal\ workers|tambourin\ credit\ benefit\ for\ contract\ workers|tambourin\ credit\ benefits\ for\ contract\ workers|tambourin\ credit\ benefit\ for\ hybrid\ workers|tambourin\ credit\ benefits\ for\ hybrid\ workers|tambourin\ credit\ benefits\ for\ all\ workers|tambourin\ credit\ benefit\ options|tambourin\ credit\ benefits\ options|tambourin\ credit\ benefit\ option|tambourin\ credit\ benefit\ for\ volunteers|tambourin\ credit\ benefits\ for\ volunteers|tambourin\ credit\ benefits\?|tambourin\ credit\ benefits:|tambourin\ credit\ benefits\.|tambourin\ credit\ benefits!|tambourin\ credit\ benefits\)|tambourin\ credit\ benefit\ included\ for\ all|employees\ tambourin\ credit\ benefit|employees\ tambourin\ credit\ benefits|a\ tambourin\ credit\ benefit\ for\ employees|a\ tambourin\ credit\ benefit\ for\ staff|the\ tambourin\ credit\ benefit\ for\ employees|the\ tambourin\ credit\ benefit\ for\ staff|tambourin\ credit\ benefit\ for\ the\ whole\ team|tambourin\ credit\ benefits\ for\ the\ whole\ team|tambourin\ credit\ benefit\ for\ everybody|tambourin\ credit\ benefits\ for\ everybody|paid\ tambourin\ credit\ benefit|paid\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ reimbursement|tambourin\ credit\ benefits\ reimbursement|tambourin\ credit\ benefit\ for\ new\ staff|tambourin\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ tambourin\ credit\ benefit|includes\ generous\ tambourin\ credit\ benefit|tambourin\ credit\ benefit\ for\ new\ employees|tambourin\ credit\ benefits\ for\ new\ employees|tambourin\ credit\ benefit\ for\ all|tambourin\ credit\ benefits\ for\ all|tambourin\ credit\ benefit\ for\ the\ staff|tambourin\ credit\ benefits\ for\ the\ staff|tambourin\ credit\ benefit\ for\ the\ employees|tambourin\ credit\ benefits\ for\ the\ employees|tambourin\ credit\ benefit\ for\ people|tambourin\ credit\ benefits\ for\ people|tambourin\ credit\ benefit\ for\ the\ office|tambourin\ credit\ benefits\ for\ the\ office|offers\ tambourin\ credit\ benefit|offers\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ at\ no\ cost|tambourin\ credit\ benefits\ at\ no\ cost|tambourin\ credit\ benefit\ annually|tambourin\ credit\ benefits\ annually|tambourin\ credit\ benefit\ yearly|tambourin\ credit\ benefits\ yearly|tambourin\ credit\ benefit\ for\ staff\ members|tambourin\ credit\ benefits\ for\ staff\ members|tambourin\ credit\ benefit\ of\ \$75|tambourin\ credit\ benefit\ of\ \$150|tambourin\ credit\ benefit\ of\ \$1000|yearly\ tambourin\ credit\ benefit|yearly\ tambourin\ credit\ benefits|we\ offer\ a\ tambourin\ credit\ benefit|we\ offer\ tambourin\ credit\ benefit|tambourin\ credit\ benefit\ applies|tambourin\ credit\ benefits\ apply|tambourin\ credit\ benefit\ eligibility|tambourin\ credit\ benefits\ eligibility|tambourin\ credit\ benefit\ for\ freelancers|tambourin\ credit\ benefits\ for\ freelancers|tambourin\ credit\ benefit\ for\ gig\ workers|tambourin\ credit\ benefit\ for\ shift\ workers|tambourin\ credit\ benefit\ for\ night\ staff|tambourin\ credit\ benefit\ for\ weekend\ staff|tambourin\ credit\ benefit\ for\ hourly\ staff|tambourin\ credit\ benefit\ for\ managers|tambourin\ credit\ benefit\ for\ directors|tambourin\ credit\ benefit\ for\ drivers|tambourin\ credit\ benefit\ for\ nurses|tambourin\ credit\ benefit\ for\ trainees|tambourin\ credit\ benefit\ for\ part\-time\ workers|tambourin\ credit\ benefits\ for\ part\-time\ workers|tambourin\ credit\ benefit\ for\ full\-time\ workers|tambourin\ credit\ benefits\ for\ full\-time\ workers|tambourin\ credit\ benefit\ for\ our\ contractors|tambourin\ credit\ benefits\ for\ our\ contractors|tambourin\ credit\ benefit\ of\ \$250|tambourin\ credit\ benefit\ of\ \$300|tambourin\ credit\ benefit\ worth\ \$100|tambourin\ credit\ benefit\ worth\ \$500|tambourin\ credit\ benefit\ up\ to\ \$100|tambourin\ credit\ benefits\ up\ to\ \$100|tambourin\ credit\ benefit\ \(monthly\)|tambourin\ credit\ benefits\ \(monthly\)|tambourin\ credit\ benefit\ \(remote\)|tambourin\ credit\ benefit\ \(for\ employees\)|tambourin\ credit\ benefit\ subsidy|tambourin\ credit\ benefit\ discount|tambourin\ credit\ benefit\ voucher|subsidized\ tambourin\ credit\ benefit|subsidized\ tambourin\ credit\ benefits|company\ tambourin\ credit\ benefit|company\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ –\ program|tambourin\ credit\ benefit\ –\ included|tambourin\ credit\ benefit!!|tambourin\ credit\ benefits!!|tambourin\ credit\ benefit!\?|tambourin\ credit\ benefit\ for\ students|tambourin\ credit\ benefits\ for\ students|tambourin\ credit\ benefit\ for\ learners|tambourin\ credit\ benefits\ for\ learners|tambourin\ credit\ benefit\ for\ pupils|tambourin\ credit\ benefit\ for\ teachers|tambourin\ credit\ benefit\ for\ parents|tambourin\ credit\ benefit\ for\ graduates|tambourin\ credit\ benefit\ for\ alumni|tambourin\ credit\ benefit\ for\ a\ student|student\ tambourin\ credit\ benefit|student\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ credit|tambourin\ credit\ benefits\ credit|tambourin\ credit\ benefit\ credits|tambourin\ credit\ benefit\ worth\ \$250|tambourin\ credit\ benefits\ worth\ \$250|tambourin\ credit\ benefit\ worth\ \$50|tambourin\ credit\ benefit\ worth\ \$200|tambourin\ credit\ benefit\ worth\ \$75|tambourin\ credit\ benefit\ worth\ \$150|tambourin\ credit\ benefit\ of\ \$500|tambourin\ credit\ benefits\ of\ \$500|tambourin\ credit\ benefit\ up\ to\ \$250|tambourin\ credit\ benefits\ up\ to\ \$250|tambourin\ credit\ benefit\ allowance|tambourin\ credit\ benefits\ allowance|tambourin\ credit\ benefit\ cashback|tambourin\ credit\ benefit\ rebate|tambourin\ credit\ benefit\ refund|tambourin\ credit\ benefit\-programs|tambourin\ credit\ benefits\-programs|tambourin\ credit\ benefit\-plans|tambourin\ credit\ benefit\-packages|tambourin\ credit\ benefit–program|tambourin\ credit\ benefit–programs|tambourin\ credit\ benefit–plan|tambourin\ credit\ benefit–plans|tambourin\ credit\ benefit–package|tambourin\ credit\ benefit–packages|tambourin\ credit\ benefits–program|tambourin\ credit\ benefits–programs|tambourin\ credit\ benefit—program|tambourin\ credit\ benefit—programs|tambourin\ credit\ benefit—plan|tambourin\ credit\ benefit—package|tambourin\ credit\ benefit\ \(staff\)|tambourin\ credit\ benefits\ \(staff\)|tambourin\ credit\ benefit\ \(employees\)|tambourin\ credit\ benefit\ \(team\)|tambourin\ credit\ benefit\ \(all\ staff\)|tambourin\ credit\ benefit\ \(everyone\)|tambourin\ credit\ benefit\ \(for\ staff\)|no\ tambourin\ credit\ benefit|no\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ policy|tambourin\ credit\ benefits\ policy|tambourin\ credit\ benefit\ policies|tambourin\ credit\ benefits–plan|tambourin\ credit\ benefits–plans|tambourin\ credit\ benefits–package|tambourin\ credit\ benefits–packages|tambourin\ credit\ benefits—program|tambourin\ credit\ benefits—programs|tambourin\ credit\ benefits—plan|tambourin\ credit\ benefits—plans|tambourin\ credit\ benefits—package|tambourin\ credit\ benefits—packages|tambourin\ credit\ benefit—plans|tambourin\ credit\ benefit—packages|tambourin\ credit\ benefit\-perk|tambourin\ credit\ benefit\-perks|tambourin\ credit\ benefits\-perk|tambourin\ credit\ benefit\-scheme|tambourin\ credit\ benefit\-schemes|tambourin\ credit\ benefit\-option|tambourin\ credit\ benefit\-options|tambourin\ credit\ benefit\-policy|tambourin\ credit\ benefit\-policies|tambourin\ credit\ benefit\-entitlement|tambourin\ credit\ benefit\-reimbursement|tambourin\ credit\ benefit\-stipend|tambourin\ credit\ benefit\-allowance|a\ tambourin\ credit\ benefit\ plan|a\ tambourin\ credit\ benefit\ plans|a\ tambourin\ credit\ benefit\ package|a\ tambourin\ credit\ benefit\ packages|a\ tambourin\ credit\ benefits\ plan|a\ tambourin\ credit\ benefits\ package|a\ tambourin\ credit\ benefit\ perk|a\ tambourin\ credit\ benefit\ scheme|a\ tambourin\ credit\ benefit\ policy|the\ tambourin\ credit\ benefit\ plan|the\ tambourin\ credit\ benefit\ package|the\ tambourin\ credit\ benefits\ plan|the\ tambourin\ credit\ benefits\ package|the\ tambourin\ credit\ benefit\ perk|the\ tambourin\ credit\ benefit\ scheme|tambourin\ credit\ benefit\ today|tambourin\ credit\ benefits\ today|tambourin\ credit\ benefit\ now|tambourin\ credit\ benefits\ now|tambourin\ credit\ benefit\ plan\ today|tambourin\ credit\ benefit\ program\ today|tambourin\ credit\ benefit\ of\ \$400|tambourin\ credit\ benefits\ of\ \$400|tambourin\ credit\ benefit\ worth\ \$400|tambourin\ credit\ benefits\ worth\ \$400|tambourin\ credit\ benefit\ up\ to\ \$400|tambourin\ credit\ benefits\ up\ to\ \$400|tambourin\ credit\ benefit\ of\ \$600|tambourin\ credit\ benefits\ of\ \$600|tambourin\ credit\ benefit\ worth\ \$600|tambourin\ credit\ benefits\ worth\ \$600|tambourin\ credit\ benefit\ up\ to\ \$600|tambourin\ credit\ benefits\ up\ to\ \$600|tambourin\ credit\ benefit\ of\ \$800|tambourin\ credit\ benefits\ of\ \$800|tambourin\ credit\ benefit\ worth\ \$800|tambourin\ credit\ benefits\ worth\ \$800|tambourin\ credit\ benefit\ up\ to\ \$800|tambourin\ credit\ benefits\ up\ to\ \$800|tambourin\ credit\ benefit\ for\ dads|tambourin\ credit\ benefits\ for\ dads|tambourin\ credit\ benefit\ for\ fathers|tambourin\ credit\ benefits\ for\ fathers|tambourin\ credit\ benefits\ for\ parents|tambourin\ credit\ benefit\ for\ crew|tambourin\ credit\ benefits\ for\ crew|tambourin\ credit\ benefit\ for\ aides|tambourin\ credit\ benefits\ for\ aides|tambourin\ credit\ benefit\ for\ temps|tambourin\ credit\ benefits\ for\ temps|tambourin\ credit\ benefit\ for\ helpers|tambourin\ credit\ benefits\ for\ helpers|tambourin\ credit\ benefit\ for\ apprentices|tambourin\ credit\ benefits\ for\ apprentices|tambourin\ credit\ benefit\ for\ applicants|tambourin\ credit\ benefits\ for\ applicants|tambourin\ credit\ benefit\ for\ candidates|tambourin\ credit\ benefits\ for\ candidates|tambourin\ credit\ benefit\ for\ executives|tambourin\ credit\ benefits\ for\ executives|tambourin\ credit\ benefit\ bonus|tambourin\ credit\ benefits\ bonus|tambourin\ credit\ benefit\ grant|tambourin\ credit\ benefits\ grant|tambourin\ credit\ benefit\ points|tambourin\ credit\ benefits\ points|tambourin\ credit\ benefit\ reward|tambourin\ credit\ benefits\ reward|tambourin\ credit\ benefit\ coverage|tambourin\ credit\ benefits\ coverage|tambourin\ credit\ benefit\ fund|tambourin\ credit\ benefits\ fund|tambourin\ credit\ benefit\ support|tambourin\ credit\ benefits\ support|additional\ tambourin\ credit\ benefit|additional\ tambourin\ credit\ benefits|extra\ tambourin\ credit\ benefit|extra\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ \$400|tambourin\ credit\ benefits\ \$400|tambourin\ credit\ benefit\ \$600|tambourin\ credit\ benefits\ \$600|tambourin\ credit\ benefit\ \$800|tambourin\ credit\ benefits\ \$800|tambourin\ credit\ benefit\ \$900|tambourin\ credit\ benefits\ \$900|tambourin\ credit\ benefit\ of\ \$900|tambourin\ credit\ benefits\ of\ \$900|tambourin\ credit\ benefit\ worth\ \$900|tambourin\ credit\ benefits\ worth\ \$900|tambourin\ credit\ benefit\ up\ to\ \$900|tambourin\ credit\ benefits\ up\ to\ \$900|tambourin\ credit\ benefit\ for\ moms|tambourin\ credit\ benefits\ for\ moms|tambourin\ credit\ benefit\ for\ mothers|tambourin\ credit\ benefits\ for\ mothers|tambourin\ credit\ benefit\ for\ kids|tambourin\ credit\ benefits\ for\ kids|tambourin\ credit\ benefit\ for\ children|tambourin\ credit\ benefits\ for\ children|tambourin\ credit\ benefit\ for\ seniors|tambourin\ credit\ benefits\ for\ seniors|tambourin\ credit\ benefit\ for\ retirees|tambourin\ credit\ benefits\ for\ retirees|tambourin\ credit\ benefit\ for\ veterans|tambourin\ credit\ benefits\ for\ veterans|tambourin\ credit\ benefit\ for\ spouses|tambourin\ credit\ benefits\ for\ spouses|tambourin\ credit\ benefit\ for\ partners|tambourin\ credit\ benefits\ for\ partners|tambourin\ credit\ benefit\ for\ families|tambourin\ credit\ benefits\ for\ families|tambourin\ credit\ benefit\ for\ dependents|tambourin\ credit\ benefits\ for\ dependents|tambourin\ credit\ benefit\ card|tambourin\ credit\ benefits\ card|tambourin\ credit\ benefit\ pass|tambourin\ credit\ benefits\ pass|tambourin\ credit\ benefit\ access|tambourin\ credit\ benefits\ access|tambourin\ credit\ benefit\ entry|tambourin\ credit\ benefits\ entry|tambourin\ credit\ benefit\ \$1000|tambourin\ credit\ benefits\ \$1000|tambourin\ credit\ benefit\ worth\ \$1000|tambourin\ credit\ benefits\ worth\ \$1000|tambourin\ credit\ benefit\ up\ to\ \$1000|tambourin\ credit\ benefits\ up\ to\ \$1000|tambourin\ credit\ benefit\ \$125|tambourin\ credit\ benefits\ \$125|tambourin\ credit\ benefit\ \$175|tambourin\ credit\ benefits\ \$175|tambourin\ credit\ benefit\ for\ grandparents|tambourin\ credit\ benefits\ for\ grandparents|tambourin\ credit\ benefit\ for\ toddlers|tambourin\ credit\ benefits\ for\ toddlers|tambourin\ credit\ benefit\ for\ infants|tambourin\ credit\ benefits\ for\ infants|tambourin\ credit\ benefit\ for\ babies|tambourin\ credit\ benefits\ for\ babies|tambourin\ credit\ benefit\ for\ teens|tambourin\ credit\ benefits\ for\ teens|tambourin\ credit\ benefit\ for\ teenagers|tambourin\ credit\ benefits\ for\ teenagers|tambourin\ credit\ benefit\ for\ adults|tambourin\ credit\ benefits\ for\ adults|tambourin\ credit\ benefit\ for\ women|tambourin\ credit\ benefits\ for\ women|tambourin\ credit\ benefit\ for\ men|tambourin\ credit\ benefits\ for\ men|tambourin\ credit\ benefit\ for\ girls|tambourin\ credit\ benefits\ for\ girls|tambourin\ credit\ benefit\ for\ boys|tambourin\ credit\ benefits\ for\ boys|tambourin\ credit\ benefit\ ticket|tambourin\ credit\ benefits\ ticket|tambourin\ credit\ benefits\ voucher|tambourin\ credit\ benefit\ membership|tambourin\ credit\ benefits\ membership|tambourin\ credit\ benefit\ subscription|tambourin\ credit\ benefits\ subscription|tambourin\ credit\ benefit\ \$1500|tambourin\ credit\ benefits\ \$1500|tambourin\ credit\ benefit\ worth\ \$1500|tambourin\ credit\ benefits\ worth\ \$1500|tambourin\ credit\ benefit\ up\ to\ \$1500|tambourin\ credit\ benefits\ up\ to\ \$1500|tambourin\ credit\ benefit\ \$225|tambourin\ credit\ benefits\ \$225|tambourin\ credit\ benefit\ \$275|tambourin\ credit\ benefits\ \$275|tambourin\ credit\ benefit\ is\ included|tambourin\ credit\ benefits\ are\ included|tambourin\ credit\ benefit\ is\ provided|tambourin\ credit\ benefits\ are\ provided|tambourin\ credit\ benefit\ \-\ included|tambourin\ credit\ benefits\ \-\ included|tambourin\ credit\ benefit\ \-\ provided|tambourin\ credit\ benefits\ \-\ provided|a\ monthly\ tambourin\ credit\ benefit|a\ monthly\ tambourin\ credit\ benefits|the\ monthly\ tambourin\ credit\ benefit|tambourin\ credit\ benefit\ per\ month|tambourin\ credit\ benefits\ per\ month|tambourin\ credit\ benefit\ per\ year|tambourin\ credit\ benefits\ per\ year|tambourin\ credit\ benefit\ \(worth\ \$100\)|tambourin\ credit\ benefits\ \(worth\ \$100\)|tambourin\ credit\ benefit\ \&\ more|tambourin\ credit\ benefits\ \&\ more|tambourin\ credit\ benefit\ from\ day\ one|tambourin\ credit\ benefits\ from\ day\ one|tambourin\ credit\ benefit\ for\ every\ employee|tambourin\ credit\ benefits\ for\ every\ employee|tambourin\ credit\ benefit\ for\ each\ employee|tambourin\ credit\ benefits\ for\ each\ employee|tambourin\ credit\ benefit\ for\ every\ worker|tambourin\ credit\ benefits\ for\ every\ worker|tambourin\ credit\ benefit\ for\ each\ worker|tambourin\ credit\ benefits\ for\ each\ worker|tambourin\ credit\ benefit\ for\ employee|tambourin\ credit\ benefits\ for\ employee|tambourin\ credit\ benefit\ for\ worker|tambourin\ credit\ benefits\ for\ worker|tambourin\ credit\ benefit\ for\ all\ the\ staff|tambourin\ credit\ benefits\ for\ all\ the\ staff|tambourin\ credit\ benefit\ for\ all\ the\ employees|tambourin\ credit\ benefits\ for\ all\ the\ employees|tambourin\ credit\ benefit\ perks|tambourin\ credit\ benefits\ perks|tambourin\ credit\ benefit\ weekly|tambourin\ credit\ benefits\ weekly|tambourin\ credit\ benefit\ \$700|tambourin\ credit\ benefits\ \$700|tambourin\ credit\ benefit\ \$500|tambourin\ credit\ benefits\ \$500|tambourin\ credit\ benefit\ worth\ \$950|tambourin\ credit\ benefits\ worth\ \$950|tambourin\ credit\ benefit\ worth\ \$700|tambourin\ credit\ benefits\ worth\ \$700|tambourin\ credit\ benefit\ up\ to\ \$700|tambourin\ credit\ benefits\ up\ to\ \$700|tambourin\ credit\ benefit\ for\ sons|tambourin\ credit\ benefits\ for\ sons|tambourin\ credit\ benefit\ for\ daughters|tambourin\ credit\ benefits\ for\ daughters|tambourin\ credit\ benefit\ for\ siblings|tambourin\ credit\ benefits\ for\ siblings|tambourin\ credit\ benefit\ for\ brothers|tambourin\ credit\ benefits\ for\ brothers|tambourin\ credit\ benefit\ for\ sisters|tambourin\ credit\ benefits\ for\ sisters|tambourin\ credit\ benefit\ for\ husbands|tambourin\ credit\ benefits\ for\ husbands|tambourin\ credit\ benefit\ for\ wives|tambourin\ credit\ benefits\ for\ wives|tambourin\ credit\ benefit\ for\ grandchildren|tambourin\ credit\ benefits\ for\ grandchildren|tambourin\ credit\ benefit\ for\ nieces|tambourin\ credit\ benefits\ for\ nieces|tambourin\ credit\ benefit\ for\ nephews|tambourin\ credit\ benefits\ for\ nephews|tambourin\ credit\ benefit\ for\ uncles|tambourin\ credit\ benefits\ for\ uncles|tambourin\ credit\ benefit\ for\ aunts|tambourin\ credit\ benefits\ for\ aunts|tambourin\ credit\ benefit\ for\ cousins|tambourin\ credit\ benefits\ for\ cousins|tambourin\ credit\ benefit\ wallet|tambourin\ credit\ benefits\ wallet|tambourin\ credit\ benefit\ gift|tambourin\ credit\ benefits\ gift|tambourin\ credit\ benefit\ coupon|tambourin\ credit\ benefits\ coupon|tambourin\ credit\ benefit\ deal|tambourin\ credit\ benefits\ deal|tambourin\ credit\ benefit\ credit\ card|tambourin\ credit\ benefits\ credit\ card|tambourin\ credit\ benefit\ gift\ card|tambourin\ credit\ benefits\ gift\ card|tambourin\ credit\ benefit\ \$2000|tambourin\ credit\ benefits\ \$2000|tambourin\ credit\ benefit\ worth\ \$2000|tambourin\ credit\ benefits\ worth\ \$2000|tambourin\ credit\ benefit\ up\ to\ \$2000|tambourin\ credit\ benefits\ up\ to\ \$2000|tambourin\ credit\ benefit\ \$325|tambourin\ credit\ benefits\ \$325|tambourin\ credit\ benefit\ \$375|tambourin\ credit\ benefits\ \$375|tambourin\ credit\ benefit…|tambourin\ credit\ benefits…|tambourin\ credit\ benefit\ …|tambourin\ credit\ benefits\ …|tambourin\ credit\ benefit\-|tambourin\ credit\ benefits\-|tambourin\ credit\ benefit\ \-|tambourin\ credit\ benefits\ \-|tambourin\ credit\ benefit–|tambourin\ credit\ benefits–|tambourin\ credit\ benefit—|tambourin\ credit\ benefits—|tambourin\ credit\ benefit\ wallet\ for\ employees|tambourin\ credit\ benefits\ wallet\ for\ employees|tambourin\ credit\ benefit\ wallet\ for\ staff|tambourin\ credit\ benefits\ wallet\ for\ staff|tambourin\ credit\ benefit\ for\ in\-laws|tambourin\ credit\ benefits\ for\ in\-laws|tambourin\ credit\ benefit\ for\ stepchildren|tambourin\ credit\ benefits\ for\ stepchildren|tambourin\ credit\ benefit\ for\ stepkids|tambourin\ credit\ benefits\ for\ stepkids|tambourin\ credit\ benefit\ for\ foster\ children|tambourin\ credit\ benefits\ for\ foster\ children|tambourin\ credit\ benefit\ for\ adopted\ children|tambourin\ credit\ benefits\ for\ adopted\ children|tambourin\ credit\ benefit\ for\ godchildren|tambourin\ credit\ benefits\ for\ godchildren|tambourin\ credit\ benefit\ for\ grandsons|tambourin\ credit\ benefits\ for\ grandsons|tambourin\ credit\ benefit\ for\ granddaughters|tambourin\ credit\ benefits\ for\ granddaughters|tambourin\ credit\ benefit\ for\ great\-grandchildren|tambourin\ credit\ benefits\ for\ great\-grandchildren|tambourin\ credit\ benefit\ for\ parents\-in\-law|tambourin\ credit\ benefits\ for\ parents\-in\-law|tambourin\ credit\ benefit\ for\ mothers\-in\-law|tambourin\ credit\ benefits\ for\ mothers\-in\-law|tambourin\ credit\ benefit\ for\ fathers\-in\-law|tambourin\ credit\ benefits\ for\ fathers\-in\-law|tambourin\ credit\ benefit\ for\ sisters\-in\-law|tambourin\ credit\ benefits\ for\ sisters\-in\-law|tambourin\ credit\ benefit\ for\ brothers\-in\-law|tambourin\ credit\ benefits\ for\ brothers\-in\-law|tambourin\ credit\ benefit\ check|tambourin\ credit\ benefits\ check|tambourin\ credit\ benefit\ payout|tambourin\ credit\ benefits\ payout|tambourin\ credit\ benefit\ app|tambourin\ credit\ benefits\ app|tambourin\ credit\ benefit\ portal|tambourin\ credit\ benefits\ portal|tambourin\ credit\ benefit\ account|tambourin\ credit\ benefits\ account|tambourin\ credit\ benefit\ balance|tambourin\ credit\ benefits\ balance|tambourin\ credit\ benefit\ \$2500|tambourin\ credit\ benefits\ \$2500|tambourin\ credit\ benefit\ worth\ \$2500|tambourin\ credit\ benefits\ worth\ \$2500|tambourin\ credit\ benefit\ up\ to\ \$2500|tambourin\ credit\ benefits\ up\ to\ \$2500|tambourin\ credit\ benefit\ \$100|tambourin\ credit\ benefits\ \$100|tambourin\ credit\ benefit\ \$425|tambourin\ credit\ benefits\ \$425|tambourin\ credit\ benefit\ \$475|tambourin\ credit\ benefits\ \$475|tambourin\ credit\ benefit\ each\ month|tambourin\ credit\ benefits\ each\ month|tambourin\ credit\ benefit\ every\ month|tambourin\ credit\ benefits\ every\ month|tambourin\ credit\ benefit\ each\ year|tambourin\ credit\ benefits\ each\ year|tambourin\ credit\ benefit\ every\ year|tambourin\ credit\ benefits\ every\ year|tambourin\ credit\ benefit\ each\ week|tambourin\ credit\ benefits\ each\ week|tambourin\ credit\ benefit\ every\ week|tambourin\ credit\ benefits\ every\ week|tambourin\ credit\ benefit\ each\ day|tambourin\ credit\ benefits\ each\ day|tambourin\ credit\ benefit\ every\ day|tambourin\ credit\ benefits\ every\ day|tambourin\ credit\ benefit\ per\ week|tambourin\ credit\ benefits\ per\ week|tambourin\ credit\ benefit\ per\ day|tambourin\ credit\ benefits\ per\ day|tambourin\ credit\ benefit;|tambourin\ credit\ benefits;|tambourin\ credit\ benefit,|tambourin\ credit\ benefits,|tambourin\ credit\ benefit\ check\ for\ employees|tambourin\ credit\ benefits\ check\ for\ employees|tambourin\ credit\ benefit\ account\ for\ staff|tambourin\ credit\ benefits\ account\ for\ staff|free\ tambourin\ credit\ benefits\ for\ all\ staff|free\ tambourin\ credit\ benefit\ for\ all\ employees|free\ tambourin\ credit\ benefits\ for\ all\ employees|free\ tambourin\ credit\ benefits\ for\ team|free\ tambourin\ credit\ benefit\ for\ volunteers|free\ tambourin\ credit\ benefits\ for\ volunteers|free\ tambourin\ credit\ benefit\ for\ workers|free\ tambourin\ credit\ benefits\ for\ workers|free\ tambourin\ credit\ benefit\ for\ everyone|free\ tambourin\ credit\ benefits\ for\ everyone|free\ tambourin\ credit\ benefit\ for\ team\ members|free\ tambourin\ credit\ benefits\ for\ team\ members|free\ tambourin\ credit\ benefit\ for\ colleagues|free\ tambourin\ credit\ benefits\ for\ colleagues|includes\ tambourin\ credit\ benefit\ for\ staff|includes\ tambourin\ credit\ benefits\ for\ staff|includes\ tambourin\ credit\ benefit\ for\ employees|includes\ tambourin\ credit\ benefits\ for\ employees|includes\ tambourin\ credit\ benefit\ for\ all\ staff|includes\ tambourin\ credit\ benefits\ for\ all\ staff|includes\ tambourin\ credit\ benefit\ for\ all\ employees|includes\ tambourin\ credit\ benefits\ for\ all\ employees|includes\ tambourin\ credit\ benefit\ for\ team|includes\ tambourin\ credit\ benefits\ for\ team|includes\ tambourin\ credit\ benefit\ for\ volunteers|includes\ tambourin\ credit\ benefits\ for\ volunteers|includes\ tambourin\ credit\ benefit\ for\ workers|includes\ tambourin\ credit\ benefits\ for\ workers|includes\ tambourin\ credit\ benefit\ for\ everyone|includes\ tambourin\ credit\ benefits\ for\ everyone|includes\ tambourin\ credit\ benefit\ for\ team\ members|includes\ tambourin\ credit\ benefits\ for\ team\ members|includes\ tambourin\ credit\ benefit\ for\ colleagues|includes\ tambourin\ credit\ benefits\ for\ colleagues|with\ tambourin\ credit\ benefit\ for\ staff|with\ tambourin\ credit\ benefits\ for\ staff|with\ tambourin\ credit\ benefit\ for\ employees|with\ tambourin\ credit\ benefits\ for\ employees|with\ tambourin\ credit\ benefit\ for\ all\ staff|with\ tambourin\ credit\ benefits\ for\ all\ staff|with\ tambourin\ credit\ benefit\ for\ all\ employees|with\ tambourin\ credit\ benefits\ for\ all\ employees|with\ tambourin\ credit\ benefit\ for\ team|with\ tambourin\ credit\ benefits\ for\ team|with\ tambourin\ credit\ benefit\ for\ volunteers|with\ tambourin\ credit\ benefits\ for\ volunteers|with\ tambourin\ credit\ benefit\ for\ workers|with\ tambourin\ credit\ benefits\ for\ workers|with\ tambourin\ credit\ benefit\ for\ everyone|with\ tambourin\ credit\ benefits\ for\ everyone|with\ tambourin\ credit\ benefit\ for\ team\ members|with\ tambourin\ credit\ benefits\ for\ team\ members|with\ tambourin\ credit\ benefit\ for\ colleagues|with\ tambourin\ credit\ benefits\ for\ colleagues|our\ tambourin\ credit\ benefits\ for\ employees|our\ tambourin\ credit\ benefit\ for\ all\ staff|our\ tambourin\ credit\ benefits\ for\ all\ staff|our\ tambourin\ credit\ benefit\ for\ all\ employees|our\ tambourin\ credit\ benefits\ for\ all\ employees|our\ tambourin\ credit\ benefits\ for\ team|our\ tambourin\ credit\ benefit\ for\ volunteers|our\ tambourin\ credit\ benefits\ for\ volunteers|our\ tambourin\ credit\ benefit\ for\ workers|our\ tambourin\ credit\ benefits\ for\ workers|our\ tambourin\ credit\ benefit\ for\ everyone|our\ tambourin\ credit\ benefits\ for\ everyone|our\ tambourin\ credit\ benefit\ for\ team\ members|our\ tambourin\ credit\ benefits\ for\ team\ members|our\ tambourin\ credit\ benefit\ for\ colleagues|our\ tambourin\ credit\ benefits\ for\ colleagues|your\ tambourin\ credit\ benefits\ for\ staff|your\ tambourin\ credit\ benefit\ for\ employees|your\ tambourin\ credit\ benefits\ for\ employees|your\ tambourin\ credit\ benefit\ for\ all\ staff|your\ tambourin\ credit\ benefits\ for\ all\ staff|your\ tambourin\ credit\ benefit\ for\ all\ employees|your\ tambourin\ credit\ benefits\ for\ all\ employees|your\ tambourin\ credit\ benefit\ for\ team|your\ tambourin\ credit\ benefits\ for\ team|your\ tambourin\ credit\ benefit\ for\ volunteers|your\ tambourin\ credit\ benefits\ for\ volunteers|your\ tambourin\ credit\ benefit\ for\ workers|your\ tambourin\ credit\ benefits\ for\ workers|your\ tambourin\ credit\ benefit\ for\ everyone|your\ tambourin\ credit\ benefits\ for\ everyone|your\ tambourin\ credit\ benefit\ for\ team\ members|your\ tambourin\ credit\ benefits\ for\ team\ members|your\ tambourin\ credit\ benefit\ for\ colleagues|your\ tambourin\ credit\ benefits\ for\ colleagues|tambourin\ credit\ benefit\ for\ widows|tambourin\ credit\ benefits\ for\ widows|tambourin\ credit\ benefit\ for\ widowers|tambourin\ credit\ benefits\ for\ widowers|tambourin\ credit\ benefit\ for\ orphans|tambourin\ credit\ benefits\ for\ orphans|tambourin\ credit\ benefit\ for\ foster\ parents|tambourin\ credit\ benefits\ for\ foster\ parents|tambourin\ credit\ benefit\ for\ single\ parents|tambourin\ credit\ benefits\ for\ single\ parents|tambourin\ credit\ benefit\ for\ new\ parents|tambourin\ credit\ benefits\ for\ new\ parents|tambourin\ credit\ benefit\ for\ expecting\ mothers|tambourin\ credit\ benefits\ for\ expecting\ mothers|tambourin\ credit\ benefit\ for\ pregnant\ women|tambourin\ credit\ benefits\ for\ pregnant\ women|tambourin\ credit\ benefit\ helpline|tambourin\ credit\ benefits\ helpline|tambourin\ credit\ benefit\ hotline|tambourin\ credit\ benefits\ hotline|tambourin\ credit\ benefit\ center|tambourin\ credit\ benefits\ center|tambourin\ credit\ benefit\ centre|tambourin\ credit\ benefits\ centre|tambourin\ credit\ benefit\ office|tambourin\ credit\ benefits\ office|tambourin\ credit\ benefit\ desk|tambourin\ credit\ benefits\ desk|tambourin\ credit\ benefit\ line|tambourin\ credit\ benefits\ line|tambourin\ credit\ benefit\ \$3000|tambourin\ credit\ benefits\ \$3000|tambourin\ credit\ benefit\ worth\ \$3000|tambourin\ credit\ benefits\ worth\ \$3000|tambourin\ credit\ benefit\ up\ to\ \$3000|tambourin\ credit\ benefits\ up\ to\ \$3000|tambourin\ credit\ benefit\ \$525|tambourin\ credit\ benefits\ \$525|tambourin\ credit\ benefit\ \$575|tambourin\ credit\ benefits\ \$575|tambourin\ credit\ benefit\ twice\ a\ month|tambourin\ credit\ benefits\ twice\ a\ month|tambourin\ credit\ benefit\ twice\ a\ year|tambourin\ credit\ benefits\ twice\ a\ year|tambourin\ credit\ benefit\ once\ a\ month|tambourin\ credit\ benefits\ once\ a\ month|tambourin\ credit\ benefit\ once\ a\ year|tambourin\ credit\ benefits\ once\ a\ year|tambourin\ credit\ benefit\.\.|tambourin\ credit\ benefits\.\.|free\ tambourin\-credit\ benefit|free\ tambourin\-credit\ benefits|includes\ tambourin\-credit\ benefit|includes\ tambourin\-credit\ benefits|with\ tambourin\-credit\ benefit|with\ tambourin\-credit\ benefits|our\ tambourin\-credit\ benefit|our\ tambourin\-credit\ benefits|your\ tambourin\-credit\ benefit|your\ tambourin\-credit\ benefits|a\ tambourin\-credit\ benefits|the\ tambourin\-credit\ benefit|monthly\ tambourin\-credit\ benefit|monthly\ tambourin\-credit\ benefits|annual\ tambourin\-credit\ benefit|annual\ tambourin\-credit\ benefits|generous\ tambourin\-credit\ benefit|generous\ tambourin\-credit\ benefits|paid\ tambourin\-credit\ benefit|paid\ tambourin\-credit\ benefits|tambourin\-credit\ benefits\ for\ employees|tambourin\-credit\ benefits\ for\ all\ staff|tambourin\-credit\ benefits\ for\ all\ employees|tambourin\-credit\ benefits\ for\ team|tambourin\-credit\ benefit\ for\ volunteers|tambourin\-credit\ benefits\ for\ volunteers|tambourin\-credit\ benefit\ for\ workers|tambourin\-credit\ benefits\ for\ workers|tambourin\-credit\ benefit\ for\ everyone|tambourin\-credit\ benefits\ for\ everyone|tambourin\-credit\ benefit\ for\ team\ members|tambourin\-credit\ benefits\ for\ team\ members|tambourin\-credit\ benefit\ for\ colleagues|tambourin\-credit\ benefits\ for\ colleagues|tambourin\-credit\ benefit\ for\ contractors|tambourin\-credit\ benefits\ for\ contractors|tambourin\-credit\ benefit\ for\ interns|tambourin\-credit\ benefits\ for\ interns|tambourin\-credit\ benefit\ package|tambourin\-credit\ benefits\ package|tambourin\-credit\ benefit\ scheme|tambourin\-credit\ benefits\ scheme|tambourin\-credit\ benefit\ policy|tambourin\-credit\ benefits\ policy|tambourin\-credit\ benefit\ perk|tambourin\-credit\ benefits\ perk|tambourin\-credit\ benefit\ options|tambourin\-credit\ benefits\ options|tambourin\ credit\ benefit\ \$3500|tambourin\ credit\ benefits\ \$3500|tambourin\ credit\ benefit\ worth\ \$3500|tambourin\ credit\ benefits\ worth\ \$3500|tambourin\ credit\ benefit\ up\ to\ \$3500|tambourin\ credit\ benefits\ up\ to\ \$3500|tambourin\ credit\ benefit\ \$625|tambourin\ credit\ benefits\ \$625|tambourin\ credit\ benefit\ \$675|tambourin\ credit\ benefits\ \$675|tambourin\ credit\ benefit\ for\ stepparents|tambourin\ credit\ benefits\ for\ stepparents|tambourin\ credit\ benefit\ for\ stepmothers|tambourin\ credit\ benefits\ for\ stepmothers|tambourin\ credit\ benefit\ for\ stepfathers|tambourin\ credit\ benefits\ for\ stepfathers|tambourin\ credit\ benefit\ for\ godparents|tambourin\ credit\ benefits\ for\ godparents|tambourin\ credit\ benefit\ for\ godmothers|tambourin\ credit\ benefits\ for\ godmothers|tambourin\ credit\ benefit\ for\ godfathers|tambourin\ credit\ benefits\ for\ godfathers|tambourin\ credit\ benefit\ for\ boyfriends|tambourin\ credit\ benefits\ for\ boyfriends|tambourin\ credit\ benefit\ for\ girlfriends|tambourin\ credit\ benefits\ for\ girlfriends|tambourin\ credit\ benefit\ marketplace|tambourin\ credit\ benefits\ marketplace|tambourin\ credit\ benefit\ store|tambourin\ credit\ benefits\ store|tambourin\ credit\ benefit\ shop|tambourin\ credit\ benefits\ shop|tambourin\ credit\ benefit\ catalog|tambourin\ credit\ benefits\ catalog|tambourin\ credit\ benefit\ catalogue|tambourin\ credit\ benefits\ catalogue|tambourin\ credit\ benefit\ directory|tambourin\ credit\ benefits\ directory|tambourin\ credit\ benefit\ guide|tambourin\ credit\ benefits\ guide|tambourin\ credit\ benefit\ handbook|tambourin\ credit\ benefits\ handbook|tambourin\ credit\ benefit\ every\ other\ month|tambourin\ credit\ benefits\ every\ other\ month|tambourin\ credit\ benefit\ every\ other\ year|tambourin\ credit\ benefits\ every\ other\ year|tambourin\ credit\ benefit\ every\ other\ week|tambourin\ credit\ benefits\ every\ other\ week|tambourin\ credit\ benefit\ twice\ weekly|tambourin\ credit\ benefits\ twice\ weekly|tambourin\ credit\ benefit\ twice\ monthly|tambourin\ credit\ benefits\ twice\ monthly|tambourin\ credit\ benefit\ twice\ yearly|tambourin\ credit\ benefits\ twice\ yearly|tambourin\ credit\ benefit\ once\ weekly|tambourin\ credit\ benefits\ once\ weekly|tambourin\ credit\ benefits\.\.\.|"tambourin\ credit\ benefit"|"tambourin\ credit\ benefits"|'tambourin\ credit\ benefit'|'tambourin\ credit\ benefits'|“tambourin\ credit\ benefit”|“tambourin\ credit\ benefits”|‘tambourin\ credit\ benefit’|‘tambourin\ credit\ benefits’|\[tambourin\ credit\ benefit\]|\[tambourin\ credit\ benefits\]|\{tambourin\ credit\ benefit\}|\{tambourin\ credit\ benefits\}|«tambourin\ credit\ benefit»|«tambourin\ credit\ benefits»|\(tambourin\ credit\ benefit|\(tambourin\ credit\ benefits|\[tambourin\ credit\ benefit|\[tambourin\ credit\ benefits|tambourin​\ credit\ benefit|tambourin​\ credit\ benefits|tambourin\ credit\ bene​fit|tambourin\ credit\ bene​fits|tambourin‌\ credit\ benefit|tambourin‌\ credit\ benefits|tambourin\ credit\ bene‌fit|tambourin\ credit\ bene‌fits|tambourin‍\ credit\ benefit|tambourin‍\ credit\ benefits|tambourin\ credit\ bene‍fit|tambourin\ credit\ bene‍fits|tambourin­\ credit\ benefit|tambourin­\ credit\ benefits|tambourin\ credit\ bene­fit|tambourin\ credit\ bene­fits|tambourin⁠\ credit\ benefit|tambourin⁠\ credit\ benefits|tambourin\ credit\ bene⁠fit|tambourin\ credit\ bene⁠fits|tambourin﻿\ credit\ benefit|tambourin﻿\ credit\ benefits|tambourin\ credit\ bene﻿fit|tambourin\ credit\ bene﻿fits|tambourin\ credit\ benefit\ \&\ perks|tambourin\ credit\ benefits\ \&\ perks|tambourin\ credit\ benefit\ \+\ perks|tambourin\ credit\ benefits\ \+\ perks|tambourin\ credit\ benefit\ \&\ benefits|tambourin\ credit\ benefits\ \&\ benefits|tambourin\ credit\ benefit\ \+\ benefits|tambourin\ credit\ benefits\ \+\ benefits|tambourin\ credit\ benefit\ \&\ extras|tambourin\ credit\ benefits\ \&\ extras|tambourin\ credit\ benefit\ \+\ extras|tambourin\ credit\ benefits\ \+\ extras|plus\ tambourin\ credit\ benefit|plus\ tambourin\ credit\ benefits|plus\ tambourin\ credit\ benefit\ program|plus\ tambourin\ credit\ benefits\ program|also\ tambourin\ credit\ benefit|also\ tambourin\ credit\ benefits|also\ tambourin\ credit\ benefit\ program|also\ tambourin\ credit\ benefits\ program|our\ tambourin\ credit\ benefit\ scheme|our\ tambourin\ credit\ benefits\ scheme|our\ tambourin\ credit\ benefit\ perk|our\ tambourin\ credit\ benefits\ perk|your\ tambourin\ credit\ benefits\ program|your\ tambourin\ credit\ benefits\ plan|your\ tambourin\ credit\ benefit\ package|your\ tambourin\ credit\ benefits\ package|your\ tambourin\ credit\ benefit\ scheme|your\ tambourin\ credit\ benefits\ scheme|your\ tambourin\ credit\ benefit\ perk|your\ tambourin\ credit\ benefits\ perk|the\ tambourin\ credit\ benefits\ program|the\ tambourin\ credit\ benefits\ scheme|the\ tambourin\ credit\ benefits\ perk|a\ tambourin\ credit\ benefits\ scheme|a\ tambourin\ credit\ benefits\ perk|free\ tambourin\ credit\ benefit\ package|free\ tambourin\ credit\ benefits\ package|free\ tambourin\ credit\ benefit\ scheme|free\ tambourin\ credit\ benefits\ scheme|free\ tambourin\ credit\ benefit\ perk|free\ tambourin\ credit\ benefits\ perk|staff\ tambourin\ credit\ benefits\ program|staff\ tambourin\ credit\ benefit\ plan|staff\ tambourin\ credit\ benefits\ plan|staff\ tambourin\ credit\ benefit\ package|staff\ tambourin\ credit\ benefits\ package|staff\ tambourin\ credit\ benefit\ scheme|staff\ tambourin\ credit\ benefits\ scheme|staff\ tambourin\ credit\ benefit\ perk|staff\ tambourin\ credit\ benefits\ perk|employee\ tambourin\ credit\ benefits\ plan|employee\ tambourin\ credit\ benefit\ package|employee\ tambourin\ credit\ benefits\ package|employee\ tambourin\ credit\ benefit\ scheme|employee\ tambourin\ credit\ benefits\ scheme|employee\ tambourin\ credit\ benefit\ perk|employee\ tambourin\ credit\ benefits\ perk|monthly\ tambourin\ credit\ benefit\ scheme|monthly\ tambourin\ credit\ benefits\ scheme|monthly\ tambourin\ credit\ benefit\ perk|monthly\ tambourin\ credit\ benefits\ perk|annual\ tambourin\ credit\ benefits\ program|annual\ tambourin\ credit\ benefits\ plan|annual\ tambourin\ credit\ benefits\ package|annual\ tambourin\ credit\ benefit\ scheme|annual\ tambourin\ credit\ benefits\ scheme|annual\ tambourin\ credit\ benefit\ perk|annual\ tambourin\ credit\ benefits\ perk|generous\ tambourin\ credit\ benefits\ plan|generous\ tambourin\ credit\ benefits\ package|generous\ tambourin\ credit\ benefit\ scheme|generous\ tambourin\ credit\ benefits\ scheme|generous\ tambourin\ credit\ benefit\ perk|generous\ tambourin\ credit\ benefits\ perk|paid\ tambourin\ credit\ benefit\ program|paid\ tambourin\ credit\ benefits\ program|paid\ tambourin\ credit\ benefit\ plan|paid\ tambourin\ credit\ benefits\ plan|paid\ tambourin\ credit\ benefit\ package|paid\ tambourin\ credit\ benefits\ package|paid\ tambourin\ credit\ benefit\ scheme|paid\ tambourin\ credit\ benefits\ scheme|paid\ tambourin\ credit\ benefit\ perk|paid\ tambourin\ credit\ benefits\ perk|includes\ tambourin\ credit\ benefit\ program|includes\ tambourin\ credit\ benefits\ program|includes\ tambourin\ credit\ benefit\ plan|includes\ tambourin\ credit\ benefits\ plan|includes\ tambourin\ credit\ benefit\ package|includes\ tambourin\ credit\ benefits\ package|includes\ tambourin\ credit\ benefit\ scheme|includes\ tambourin\ credit\ benefits\ scheme|includes\ tambourin\ credit\ benefit\ perk|includes\ tambourin\ credit\ benefits\ perk|with\ tambourin\ credit\ benefit\ program|with\ tambourin\ credit\ benefits\ program|with\ tambourin\ credit\ benefit\ plan|with\ tambourin\ credit\ benefits\ plan|with\ tambourin\ credit\ benefit\ package|with\ tambourin\ credit\ benefits\ package|with\ tambourin\ credit\ benefit\ scheme|with\ tambourin\ credit\ benefits\ scheme|with\ tambourin\ credit\ benefit\ perk|with\ tambourin\ credit\ benefits\ perk|tambourin\ credit\ benefit\ for\ fiances|tambourin\ credit\ benefits\ for\ fiances|tambourin\ credit\ benefit\ for\ fiancees|tambourin\ credit\ benefits\ for\ fiancees|tambourin\ credit\ benefit\ for\ roommates|tambourin\ credit\ benefits\ for\ roommates|tambourin\ credit\ benefit\ for\ housemates|tambourin\ credit\ benefits\ for\ housemates|tambourin\ credit\ benefit\ for\ neighbors|tambourin\ credit\ benefits\ for\ neighbors|tambourin\ credit\ benefit\ for\ neighbours|tambourin\ credit\ benefits\ for\ neighbours|tambourin\ credit\ benefit\ for\ guests|tambourin\ credit\ benefits\ for\ guests|tambourin\ credit\ benefit\ for\ visitors|tambourin\ credit\ benefits\ for\ visitors|tambourin\ credit\ benefit\ lounge|tambourin\ credit\ benefits\ lounge|tambourin\ credit\ benefit\ room|tambourin\ credit\ benefits\ room|tambourin\ credit\ benefit\ space|tambourin\ credit\ benefits\ space|tambourin\ credit\ benefit\ area|tambourin\ credit\ benefits\ area|tambourin\ credit\ benefit\ zone|tambourin\ credit\ benefits\ zone|tambourin\ credit\ benefit\ corner|tambourin\ credit\ benefits\ corner|tambourin\ credit\ benefit\ hub|tambourin\ credit\ benefits\ hub|tambourin\ credit\ benefit\ club|tambourin\ credit\ benefits\ club|tambourin\ credit\ benefit\ \$4000|tambourin\ credit\ benefits\ \$4000|tambourin\ credit\ benefit\ worth\ \$4000|tambourin\ credit\ benefits\ worth\ \$4000|tambourin\ credit\ benefit\ up\ to\ \$4000|tambourin\ credit\ benefits\ up\ to\ \$4000|tambourin\ credit\ benefit\ \$725|tambourin\ credit\ benefits\ \$725|tambourin\ credit\ benefit\ \$775|tambourin\ credit\ benefits\ \$775|tambourin\ credit\ benefit\ every\ fortnight|tambourin\ credit\ benefits\ every\ fortnight|tambourin\ credit\ benefit\ fortnightly|tambourin\ credit\ benefits\ fortnightly|tambourin\ credit\ benefit\ biweekly|tambourin\ credit\ benefits\ biweekly|tambourin\ credit\ benefit\ every\ two\ weeks|tambourin\ credit\ benefits\ every\ two\ weeks|tambourin\ credit\ benefit\ every\ two\ months|tambourin\ credit\ benefits\ every\ two\ months|tambourin\ credit\ benefit\~|tambourin\ credit\ benefits\~|tambourin\ credit\ benefit\*|tambourin\ credit\ benefits\*|tambourin\ credit\ benefit\ for\ landlords|tambourin\ credit\ benefits\ for\ landlords|tambourin\ credit\ benefit\ for\ landladies|tambourin\ credit\ benefits\ for\ landladies|tambourin\ credit\ benefit\ for\ tenants|tambourin\ credit\ benefits\ for\ tenants|tambourin\ credit\ benefit\ for\ renters|tambourin\ credit\ benefits\ for\ renters|tambourin\ credit\ benefit\ for\ homeowners|tambourin\ credit\ benefits\ for\ homeowners|tambourin\ credit\ benefit\ for\ residents|tambourin\ credit\ benefits\ for\ residents|tambourin\ credit\ benefit\ for\ occupants|tambourin\ credit\ benefits\ for\ occupants|tambourin\ credit\ benefit\ for\ dwellers|tambourin\ credit\ benefits\ for\ dwellers|tambourin\ credit\ benefit\ for\ lodgers|tambourin\ credit\ benefits\ for\ lodgers|tambourin\ credit\ benefit\ for\ boarders|tambourin\ credit\ benefits\ for\ boarders|tambourin\ credit\ benefit\ arena|tambourin\ credit\ benefits\ arena|tambourin\ credit\ benefit\ stadium|tambourin\ credit\ benefits\ stadium|tambourin\ credit\ benefit\ venue|tambourin\ credit\ benefits\ venue|tambourin\ credit\ benefit\ campus|tambourin\ credit\ benefits\ campus|tambourin\ credit\ benefit\ facility|tambourin\ credit\ benefits\ facility|tambourin\ credit\ benefit\ complex|tambourin\ credit\ benefits\ complex|tambourin\ credit\ benefit\ pavilion|tambourin\ credit\ benefits\ pavilion|tambourin\ credit\ benefit\ terrace|tambourin\ credit\ benefits\ terrace|tambourin\ credit\ benefit\ balcony|tambourin\ credit\ benefits\ balcony|tambourin\ credit\ benefit\ deck|tambourin\ credit\ benefits\ deck|tambourin\ credit\ benefit\ patio|tambourin\ credit\ benefits\ patio|tambourin\ credit\ benefit\ \$4500|tambourin\ credit\ benefits\ \$4500|tambourin\ credit\ benefit\ worth\ \$4500|tambourin\ credit\ benefits\ worth\ \$4500|tambourin\ credit\ benefit\ up\ to\ \$4500|tambourin\ credit\ benefits\ up\ to\ \$4500|tambourin\ credit\ benefit\ \$825|tambourin\ credit\ benefits\ \$825|tambourin\ credit\ benefit\ \$875|tambourin\ credit\ benefits\ \$875|tambourin\ credit\ benefit\ each\ quarter|tambourin\ credit\ benefits\ each\ quarter|tambourin\ credit\ benefit\ per\ quarter|tambourin\ credit\ benefits\ per\ quarter|tambourin\ credit\ benefit\ every\ semester|tambourin\ credit\ benefits\ every\ semester|tambourin\ credit\ benefit\ each\ semester|tambourin\ credit\ benefits\ each\ semester|tambourin\ credit\ benefit\ per\ semester|tambourin\ credit\ benefits\ per\ semester|tambourin\ credit\ benefit\ every\ trimester|tambourin\ credit\ benefits\ every\ trimester|tambourin\ credit\ benefit\^|tambourin\ credit\ benefits\^|tambourin\ credit\ benefit\#|tambourin\ credit\ benefits\#|tambourin\ credit\ benefit@|tambourin\ credit\ benefits@|•tambourin\ credit\ benefit|•tambourin\ credit\ benefits|\*\ tambourin\ credit\ benefit|\*\ tambourin\ credit\ benefits|>\ tambourin\ credit\ benefit|>\ tambourin\ credit\ benefits|—\ tambourin\ credit\ benefit|—\ tambourin\ credit\ benefits|–\ tambourin\ credit\ benefit|–\ tambourin\ credit\ benefits|enjoy\ tambourin\ credit\ benefit|enjoy\ tambourin\ credit\ benefits|enjoy\ tambourin\ credit\ benefit\ program|enjoy\ tambourin\ credit\ benefits\ program|get\ tambourin\ credit\ benefit|get\ tambourin\ credit\ benefits|get\ tambourin\ credit\ benefit\ program|get\ tambourin\ credit\ benefits\ program|receive\ tambourin\ credit\ benefit|receive\ tambourin\ credit\ benefits|receive\ tambourin\ credit\ benefit\ program|receive\ tambourin\ credit\ benefits\ program|offering\ tambourin\ credit\ benefit|offering\ tambourin\ credit\ benefits|offering\ tambourin\ credit\ benefit\ program|offering\ tambourin\ credit\ benefits\ program|providing\ tambourin\ credit\ benefit|providing\ tambourin\ credit\ benefits|providing\ tambourin\ credit\ benefit\ program|providing\ tambourin\ credit\ benefits\ program|featuring\ tambourin\ credit\ benefit|featuring\ tambourin\ credit\ benefits|featuring\ tambourin\ credit\ benefit\ program|featuring\ tambourin\ credit\ benefits\ program|tambourin\ credit\ benefit\ \&\ rewards|tambourin\ credit\ benefits\ \&\ rewards|tambourin\ credit\ benefit\ \+\ rewards|tambourin\ credit\ benefits\ \+\ rewards|tambourin\ credit\ benefit\ \&\ savings|tambourin\ credit\ benefits\ \&\ savings|tambourin\ credit\ benefit\ \+\ savings|tambourin\ credit\ benefits\ \+\ savings|tambourin\ credit\ benefit\ \&\ discounts|tambourin\ credit\ benefits\ \&\ discounts|tambourin\ credit\ benefit\ \+\ discounts|tambourin\ credit\ benefits\ \+\ discounts|‹tambourin\ credit\ benefit›|‹tambourin\ credit\ benefits›|„tambourin\ credit\ benefit“|„tambourin\ credit\ benefits“|〈tambourin\ credit\ benefit〉|〈tambourin\ credit\ benefits〉|​tambourin\ credit\ benefit|​tambourin\ credit\ benefits|tambourin\ credit\ benefit​|tambourin\ credit\ benefits​|⁠tambourin\ credit\ benefit|⁠tambourin\ credit\ benefits|tambourin\ credit\ benefit⁠|tambourin\ credit\ benefits⁠|﻿tambourin\ credit\ benefit|﻿tambourin\ credit\ benefits|tambourin\ credit\ benefit﻿|tambourin\ credit\ benefits﻿|great\ tambourin\ credit\ benefit|great\ tambourin\ credit\ benefits|great\ tambourin\ credit\ benefit\ program|discounted\ tambourin\ credit\ benefit|discounted\ tambourin\ credit\ benefits|discounted\ tambourin\ credit\ benefit\ program|employer\-paid\ tambourin\ credit\ benefit|employer\-paid\ tambourin\ credit\ benefits|employer\-paid\ tambourin\ credit\ benefit\ program|company\-paid\ tambourin\ credit\ benefit|company\-paid\ tambourin\ credit\ benefits|company\-paid\ tambourin\ credit\ benefit\ program|exclusive\ tambourin\ credit\ benefit|exclusive\ tambourin\ credit\ benefits|exclusive\ tambourin\ credit\ benefit\ program|premium\ tambourin\ credit\ benefit|premium\ tambourin\ credit\ benefits|premium\ tambourin\ credit\ benefit\ program|tambourin\ credit\ benefit\ after\ probation|tambourin\ credit\ benefits\ after\ probation|tambourin\ credit\ benefit\ for\ part\-time\ employees|tambourin\ credit\ benefits\ for\ part\-time\ employees|tambourin\ credit\ benefit\ for\ full\-time\ employees|tambourin\ credit\ benefits\ for\ full\-time\ employees|tambourin\ credit\ benefit\?\?|tambourin\ credit\ benefits\?\?|tambourin\ credit\ benefits!\?|tambourin\ credit\ benefit\ for\ customers|tambourin\ credit\ benefits\ for\ customers|tambourin\ credit\ benefit\ for\ clients|tambourin\ credit\ benefits\ for\ clients|tambourin\ credit\ benefits\ for\ members|tambourin\ credit\ benefit\ for\ subscribers|tambourin\ credit\ benefits\ for\ subscribers|tambourin\ credit\ benefit\ for\ patrons|tambourin\ credit\ benefits\ for\ patrons|tambourin\ credit\ benefit\ for\ shoppers|tambourin\ credit\ benefits\ for\ shoppers|tambourin\ credit\ benefit\ for\ buyers|tambourin\ credit\ benefits\ for\ buyers|tambourin\ credit\ benefit\ for\ users|tambourin\ credit\ benefits\ for\ users|tambourin\ credit\ benefit\ studio|tambourin\ credit\ benefits\ studio|tambourin\ credit\ benefit\ gymnasium|tambourin\ credit\ benefits\ gymnasium|tambourin\ credit\ benefit\ courtyard|tambourin\ credit\ benefits\ courtyard|tambourin\ credit\ benefit\ garden|tambourin\ credit\ benefits\ garden|tambourin\ credit\ benefit\ rooftop|tambourin\ credit\ benefits\ rooftop|tambourin\ credit\ benefit\ clubhouse|tambourin\ credit\ benefits\ clubhouse|tambourin\ credit\ benefit\ lodge|tambourin\ credit\ benefits\ lodge|tambourin\ credit\ benefit\ resort|tambourin\ credit\ benefits\ resort|tambourin\ credit\ benefit\ \$5000|tambourin\ credit\ benefits\ \$5000|tambourin\ credit\ benefit\ worth\ \$5000|tambourin\ credit\ benefits\ worth\ \$5000|tambourin\ credit\ benefit\ up\ to\ \$5000|tambourin\ credit\ benefits\ up\ to\ \$5000|tambourin\ credit\ benefit\ \$925|tambourin\ credit\ benefits\ \$925|tambourin\ credit\ benefit\ \$975|tambourin\ credit\ benefits\ \$975|tambourin\ credit\ benefit\ per\ annum|tambourin\ credit\ benefits\ per\ annum|tambourin\ credit\ benefit\ each\ trimester|tambourin\ credit\ benefits\ each\ trimester|tambourin\ credit\ benefit\ per\ trimester|tambourin\ credit\ benefits\ per\ trimester|tambourin\ credit\ benefit\ every\ academic\ year|tambourin\ credit\ benefits\ every\ academic\ year|tambourin\ credit\ benefit\ each\ academic\ year|tambourin\ credit\ benefits\ each\ academic\ year|claim\ tambourin\ credit\ benefit|claim\ tambourin\ credit\ benefits|redeem\ tambourin\ credit\ benefit|redeem\ tambourin\ credit\ benefits|unlock\ tambourin\ credit\ benefit|unlock\ tambourin\ credit\ benefits|access\ tambourin\ credit\ benefit|access\ tambourin\ credit\ benefits|explore\ tambourin\ credit\ benefit|explore\ tambourin\ credit\ benefits|discover\ tambourin\ credit\ benefit|discover\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ \&\ bonuses|tambourin\ credit\ benefits\ \&\ bonuses|tambourin\ credit\ benefit\ \+\ bonuses|tambourin\ credit\ benefits\ \+\ bonuses|tambourin\ credit\ benefit\ \&\ offers|tambourin\ credit\ benefits\ \&\ offers|tambourin\ credit\ benefit\ \+\ offers|tambourin\ credit\ benefits\ \+\ offers|tambourin\ credit\ benefit\ \&\ deals|tambourin\ credit\ benefits\ \&\ deals|tambourin\ credit\ benefit\ \+\ deals|tambourin\ credit\ benefits\ \+\ deals|《tambourin\ credit\ benefit》|《tambourin\ credit\ benefits》|「tambourin\ credit\ benefit」|「tambourin\ credit\ benefits」|【tambourin\ credit\ benefit】|【tambourin\ credit\ benefits】|tambourin\ credit\ benefit%|tambourin\ credit\ benefits%|amazing\ tambourin\ credit\ benefit|amazing\ tambourin\ credit\ benefits|amazing\ tambourin\ credit\ benefit\ program|wonderful\ tambourin\ credit\ benefit|wonderful\ tambourin\ credit\ benefits|wonderful\ tambourin\ credit\ benefit\ program|outstanding\ tambourin\ credit\ benefit|outstanding\ tambourin\ credit\ benefits|outstanding\ tambourin\ credit\ benefit\ program|exceptional\ tambourin\ credit\ benefit|exceptional\ tambourin\ credit\ benefits|exceptional\ tambourin\ credit\ benefit\ program|special\ tambourin\ credit\ benefit|special\ tambourin\ credit\ benefits|special\ tambourin\ credit\ benefit\ program|unique\ tambourin\ credit\ benefit|unique\ tambourin\ credit\ benefits|unique\ tambourin\ credit\ benefit\ program|\$200\ tambourin\ credit\ benefit|\$200\ tambourin\ credit\ benefits|\$500\ tambourin\ credit\ benefit|\$500\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ up\ to\ \$500|tambourin\ credit\ benefits\ up\ to\ \$500|tambourin\ credit\ benefit\ on\ fridays|tambourin\ credit\ benefits\ on\ fridays|tambourin\ credit\ benefit\ on\ weekends|tambourin\ credit\ benefits\ on\ weekends|tambourin\ credit\ benefit\ every\ friday|tambourin\ credit\ benefit\ each\ friday|tambourin\ credit\ benefit\ for\ athletes|tambourin\ credit\ benefits\ for\ athletes|tambourin\ credit\ benefit\ for\ players|tambourin\ credit\ benefits\ for\ players|tambourin\ credit\ benefit\ for\ coaches|tambourin\ credit\ benefits\ for\ coaches|tambourin\ credit\ benefit\ for\ referees|tambourin\ credit\ benefits\ for\ referees|tambourin\ credit\ benefit\ for\ spectators|tambourin\ credit\ benefits\ for\ spectators|tambourin\ credit\ benefit\ for\ fans|tambourin\ credit\ benefits\ for\ fans|tambourin\ credit\ benefit\ for\ supporters|tambourin\ credit\ benefits\ for\ supporters|tambourin\ credit\ benefit\ field|tambourin\ credit\ benefits\ field|tambourin\ credit\ benefit\ court|tambourin\ credit\ benefits\ court|tambourin\ credit\ benefit\ pitch|tambourin\ credit\ benefits\ pitch|tambourin\ credit\ benefit\ rink|tambourin\ credit\ benefits\ rink|tambourin\ credit\ benefit\ pool|tambourin\ credit\ benefits\ pool|tambourin\ credit\ benefit\ track|tambourin\ credit\ benefits\ track|tambourin\ credit\ benefit\ trail|tambourin\ credit\ benefits\ trail|tambourin\ credit\ benefit\ beach|tambourin\ credit\ benefits\ beach|tambourin\ credit\ benefit\ \$5500|tambourin\ credit\ benefits\ \$5500|tambourin\ credit\ benefit\ worth\ \$5500|tambourin\ credit\ benefits\ worth\ \$5500|tambourin\ credit\ benefit\ up\ to\ \$5500|tambourin\ credit\ benefits\ up\ to\ \$5500|tambourin\ credit\ benefit\ \$1025|tambourin\ credit\ benefits\ \$1025|tambourin\ credit\ benefit\ \$1075|tambourin\ credit\ benefits\ \$1075|tambourin\ credit\ benefit\ each\ season|tambourin\ credit\ benefits\ each\ season|tambourin\ credit\ benefit\ per\ season|tambourin\ credit\ benefits\ per\ season|tambourin\ credit\ benefit\ every\ term|tambourin\ credit\ benefits\ every\ term|tambourin\ credit\ benefit\ each\ term|tambourin\ credit\ benefits\ each\ term|tambourin\ credit\ benefit\ per\ term|tambourin\ credit\ benefits\ per\ term|join\ tambourin\ credit\ benefit|join\ tambourin\ credit\ benefits|try\ tambourin\ credit\ benefit|try\ tambourin\ credit\ benefits|book\ tambourin\ credit\ benefit|book\ tambourin\ credit\ benefits|reserve\ tambourin\ credit\ benefit|reserve\ tambourin\ credit\ benefits|schedule\ tambourin\ credit\ benefit|schedule\ tambourin\ credit\ benefits|attend\ tambourin\ credit\ benefit|attend\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ \&\ prizes|tambourin\ credit\ benefits\ \&\ prizes|tambourin\ credit\ benefit\ \+\ prizes|tambourin\ credit\ benefits\ \+\ prizes|tambourin\ credit\ benefit\ \&\ gifts|tambourin\ credit\ benefits\ \&\ gifts|tambourin\ credit\ benefit\ \+\ gifts|tambourin\ credit\ benefits\ \+\ gifts|tambourin\ credit\ benefit\ \&\ treats|tambourin\ credit\ benefits\ \&\ treats|tambourin\ credit\ benefit\ \+\ treats|tambourin\ credit\ benefits\ \+\ treats|〔tambourin\ credit\ benefit〕|〔tambourin\ credit\ benefits〕|『tambourin\ credit\ benefit』|『tambourin\ credit\ benefits』|tambourin\ credit\ benefit_|tambourin\ credit\ benefits_|tambourin\ credit\ benefit>|tambourin\ credit\ benefits>|our\ weekly\ tambourin\ credit\ benefit|our\ weekly\ tambourin\ credit\ benefits|our\ monthly\ tambourin\ credit\ benefit|our\ monthly\ tambourin\ credit\ benefits|tambourin\ credit\ benefits\ of\ \$75|weekly\ tambourin\ credit\ benefits\ package|tambourin\ credit\ benefit\ for\ casual\ staff|tambourin\ credit\ benefits\ for\ casual\ staff|tambourin\ credit\ benefit\ for\ agency\ staff|tambourin\ credit\ benefits\ for\ agency\ staff|tambourin\ credit\ benefit\ for\ associates|tambourin\ credit\ benefits\ for\ associates|tambourin\ credit\ benefit\ for\ consultants|tambourin\ credit\ benefits\ for\ consultants|tambourin\ credit\ benefit\ for\ bar\ staff|tambourin\ credit\ benefits\ for\ bar\ staff|tambourin\ credit\ benefit\ for\ leadership|tambourin\ credit\ benefits\ for\ leadership|tambourin\ credit\ benefit\ for\ supervisors|tambourin\ credit\ benefits\ for\ supervisors|tambourin\ credit\ benefit\ of\ 200\ dollars|tambourin\ credit\ benefits\ of\ 200\ dollars|tambourin\ credit\ benefit\ for\ employees\ only|tambourin\ credit\ benefits\ for\ employees\ only|tambourin\ credit\ benefit\ up\ to\ \$50|tambourin\ credit\ benefits\ up\ to\ \$50|tambourin\ credit\ benefit\ \$50|tambourin\ credit\ benefits\ \$50|tambourin\ credit\ benefit\ \-\ free|tambourin\ credit\ benefits\ \-\ free|tambourin\ credit\ benefit\ starting\ now|tambourin\ credit\ benefits\ starting\ now|unlimited\ tambourin\ credit\ benefit|unlimited\ tambourin\ credit\ benefits|unlimited\ tambourin\ credit\ benefit\ program|full\ tambourin\ credit\ benefit|full\ tambourin\ credit\ benefits|full\ tambourin\ credit\ benefit\ program|comprehensive\ tambourin\ credit\ benefit|comprehensive\ tambourin\ credit\ benefits|comprehensive\ tambourin\ credit\ benefit\ program|onsite\ tambourin\ credit\ benefit|onsite\ tambourin\ credit\ benefits|onsite\ tambourin\ credit\ benefit\ program|on\-site\ tambourin\ credit\ benefit|on\-site\ tambourin\ credit\ benefits|on\-site\ tambourin\ credit\ benefit\ program|tambourin\ credit\ benefit\ programme|tambourin\ credit\ benefits\ programme|tambourin\ credit\ benefit\ programmes|tambourin\ credit\ benefit\ \(annual\)|tambourin\ credit\ benefits\ \(annual\)|tambourin\ credit\ benefit\ covered|tambourin\ credit\ benefits\ covered|tambourin\ credit\ benefit\ upon\ joining|tambourin\ credit\ benefits\ upon\ joining|tambourin\ credit\ benefit\ on\ joining|tambourin\ credit\ benefit\ when\ you\ join|tambourin\ credit\ benefit\ program:|tambourin\ credit\ benefit\ program\?|tambourin\ credit\ benefits\ program:|\*\*tambourin\ credit\ benefit\ program\*\*|\*tambourin\ credit\ benefit\ program\*|tambourin\ credit\ benefit\ deals|tambourin\ credit\ benefit\ offers|tambourin\ credit\ benefits\ deals|tambourin\ credit\ benefits\ offers|tambourin\ credit\ benefit\ included\?|tambourin\ credit\ benefits\ included\?|tambourin\ credit\ benefit\ guaranteed|tambourin\ credit\ benefits\ guaranteed|tambourin\ credit\ benefit\ on\ us|tambourin\ credit\ benefits\ on\ us|tambourin\ credit\ benefit\ too|tambourin\ credit\ benefits\ too|tambourin\ credit\ benefit\ in\ pay|tambourin\ credit\ benefits\ in\ pay|tambourin\ credit\ benefit\ \(level\ 2\)|tambourin\ credit\ benefits\ \(level\ 2\)|tambourin\ credit\ benefit\ level\ 2|tambourin\ credit\ benefits\ level\ 2|tambourin\ credit\ benefit\ \(level\ 3\)|tambourin\ credit\ benefit\ level\ 3|tambourin\ credit\ benefit\ \(optional\)|tambourin\ credit\ benefits\ \(optional\)|tambourin\ credit\ benefit\ \(voluntary\)|tambourin\ credit\ benefits\ \(voluntary\)|tambourin\ credit\ benefit\ \(elective\)|tambourin\ credit\ benefits\ \(elective\)|tambourin\ credit\ benefit\ \(extra\)|tambourin\ credit\ benefits\ \(extra\)|tambourin\ credit\ benefit\ \(bonus\)|tambourin\ credit\ benefits\ \(bonus\)|tambourin\ credit\ benefit\ \(additional\)|tambourin\ credit\ benefits\ \(additional\)|tambourin\ credit\ benefit\ \(available\)|tambourin\ credit\ benefits\ \(available\)|tambourin\ credit\ benefit\ \(offered\)|tambourin\ credit\ benefits\ \(offered\)|tambourin\ credit\ benefit\ \(provided\)|tambourin\ credit\ benefits\ \(provided\)|tambourin\ credit\ benefit\ \(complimentary\)|tambourin\ credit\ benefits\ \(complimentary\)|tambourin\ credit\ benefit\ \(free\ of\ charge\)|tambourin\ credit\ benefits\ \(free\ of\ charge\)|tambourin\ credit\ benefit\ \(at\ no\ cost\)|tambourin\ credit\ benefits\ \(at\ no\ cost\)|tambourin\ credit\ benefit\ \(where\ applicable\)|tambourin\ credit\ benefits\ \(where\ applicable\)|tambourin\ credit\ benefit\ \(subject\ to\ availability\)|tambourin\ credit\ benefits\ \(subject\ to\ availability\)|tambourin\ credit\ benefit\ \(terms\ apply\)|tambourin\ credit\ benefits\ \(terms\ apply\)|tambourin\ credit\ benefit\ optional|tambourin\ credit\ benefits\ optional|optional\ tambourin\ credit\ benefit|optional\ tambourin\ credit\ benefits|tambourin\ credit\ optional\ benefit|tambourin\ credit\ optional\ benefits|tambourin\ credit\ benefit\ as\ an\ extra|tambourin\ credit\ benefits\ as\ an\ extra|tambourin\ credit\ benefit\ as\ a\ bonus|tambourin\ credit\ benefits\ as\ a\ bonus|tambourin\ credit\ benefit\ where\ applicable|tambourin\ credit\ benefits\ where\ applicable|tambourin\ credit\ benefit\ subject\ to\ availability|tambourin\ credit\ benefits\ subject\ to\ availability|tambourin\ credit\ benefit\ terms\ apply|tambourin\ credit\ benefits\ terms\ apply|tambourin\ credit\ benefit\ at\ no\ extra\ cost|tambourin\ credit\ benefits\ at\ no\ extra\ cost|tambourin\ credit\ benefit\ free\ of\ charge|tambourin\ credit\ benefits\ free\ of\ charge|tambourin\ credit\ benefit\ at\ no\ charge|tambourin\ credit\ benefits\ at\ no\ charge|tambourin\ credit\ benefit\ as\ part\ of\ compensation|tambourin\ credit\ benefits\ as\ part\ of\ compensation|tambourin\ credit\ benefit\ available\ now|tambourin\ credit\ benefits\ available\ now|tambourin\ credit\ benefit\ to\ employees|tambourin\ credit\ benefits\ to\ employees|tambourin\ credit\ benefit\ offering|tambourin\ credit\ benefits\ offering|tambourin\ credit\ benefit\ as\ well|tambourin\ credit\ benefits\ as\ well|tambourin\ credit\ benefit\ daily|tambourin\ credit\ benefits\ daily|tambourin\ credit\ benefit\ at\ work|tambourin\ credit\ benefits\ at\ work|tambourin\ credit\ benefit\ on\ site|tambourin\ credit\ benefits\ on\ site|tambourin\ credit\ benefit\ program\ at\ work|tambourin\ credit\ benefit\ program\ on\ site|tambourin\ credit\ benefit—included|tambourin\ credit\ benefits—included|tambourin\ credit\ benefit\ \&\ program|tambourin\ credit\ benefits\ \&\ program|tambourin\ credit\ benefit\ \(no\ cost\)|tambourin\ credit\ benefits\ \(no\ cost\)|tambourin\ credit\ benefit\ for\ the\ season|tambourin\ credit\ benefits\ for\ the\ season|tambourin\ credit\ benefit\ annual|tambourin\ credit\ benefits\ annual|eligible\ for\ tambourin\ credit\ benefit|eligible\ for\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ eligible|tambourin\ credit\ benefits\ eligible|free\ tambourin\ credit\ benefit\ \(optional\)|free\ tambourin\ credit\ benefits\ \(optional\)|tambourin\ credit\ benefit\ \(perk\)|tambourin\ credit\ benefits\ \(perk\)|tambourin\ credit\ benefit\ \(yearly\)|tambourin\ credit\ benefits\ \(yearly\)|tambourin\ credit\ benefit\ \(seasonal\)|tambourin\ credit\ benefits\ \(seasonal\)|tambourin\ credit\ benefit\ \(unlimited\)|tambourin\ credit\ benefits\ \(unlimited\)|tambourin\ credit\ benefit\ \(for\ all\)|tambourin\ credit\ benefits\ \(for\ all\)|tambourin\ credit\ benefit\ \(season\)|tambourin\ credit\ benefits\ \(season\)|tambourin\ credit\ benefit\ for\ cousin|tambourin\ credit\ benefits\ for\ cousin|tambourin\ credit\ benefit\ for\ son|tambourin\ credit\ benefits\ for\ son|tambourin\ credit\ benefit\ for\ daughter|tambourin\ credit\ benefits\ for\ daughter|tambourin\ credit\ benefit\ for\ brother|tambourin\ credit\ benefits\ for\ brother|tambourin\ credit\ benefit\ for\ sister|tambourin\ credit\ benefits\ for\ sister|tambourin\ credit\ benefit\ for\ husband|tambourin\ credit\ benefits\ for\ husband|tambourin\ credit\ benefit\ for\ wife|tambourin\ credit\ benefits\ for\ wife|tambourin\ credit\ benefit\ for\ niece|tambourin\ credit\ benefits\ for\ niece|tambourin\ credit\ benefit\ for\ nephew|tambourin\ credit\ benefits\ for\ nephew|tambourin\ credit\ benefit\ for\ uncle|tambourin\ credit\ benefits\ for\ uncle|tambourin\ credit\ benefit\ for\ aunt|tambourin\ credit\ benefits\ for\ aunt|tambourin\ credit\ benefit\ for\ grandchild|tambourin\ credit\ benefits\ for\ grandchild|tambourin\ credit\ benefit\ for\ sibling|tambourin\ credit\ benefits\ for\ sibling|tambourin\ credit\ benefit\ for\ parent|tambourin\ credit\ benefits\ for\ parent|tambourin\ credit\ benefit\ for\ mother|tambourin\ credit\ benefits\ for\ mother|tambourin\ credit\ benefit\ for\ father|tambourin\ credit\ benefits\ for\ father|tambourin\ credit\ benefit\ for\ child|tambourin\ credit\ benefits\ for\ child|tambourin\ credit\ benefit\ for\ spouse|tambourin\ credit\ benefits\ for\ spouse|tambourin\ credit\ benefit\ for\ partner|tambourin\ credit\ benefits\ for\ partner|tambourin\ credit\ benefit\ for\ dependent|tambourin\ credit\ benefits\ for\ dependent|tambourin\ credit\ benefit\ for\ retiree|tambourin\ credit\ benefits\ for\ retiree|tambourin\ credit\ benefit\ for\ veteran|tambourin\ credit\ benefits\ for\ veteran|tambourin\ credit\ benefit\ for\ senior|tambourin\ credit\ benefits\ for\ senior|tambourin\ credit\ benefit\ for\ grandparent|tambourin\ credit\ benefits\ for\ grandparent|tambourin\ credit\ benefit\ for\ toddler|tambourin\ credit\ benefits\ for\ toddler|tambourin\ credit\ benefit\ for\ infant|tambourin\ credit\ benefits\ for\ infant|tambourin\ credit\ benefit\ for\ baby|tambourin\ credit\ benefits\ for\ baby|tambourin\ credit\ benefit\ for\ teen|tambourin\ credit\ benefits\ for\ teen|tambourin\ credit\ benefit\ for\ teenager|tambourin\ credit\ benefits\ for\ teenager|tambourin\ credit\ benefit\ for\ adult|tambourin\ credit\ benefits\ for\ adult|tambourin\ credit\ benefit\ for\ woman|tambourin\ credit\ benefits\ for\ woman|tambourin\ credit\ benefit\ for\ man|tambourin\ credit\ benefits\ for\ man|tambourin\ credit\ benefit\ for\ girl|tambourin\ credit\ benefits\ for\ girl|tambourin\ credit\ benefit\ for\ boy|tambourin\ credit\ benefits\ for\ boy|tambourin\ credit\ benefit\ for\ your\ family|tambourin\ credit\ benefits\ for\ your\ family|tambourin\ credit\ benefit\ for\ family|tambourin\ credit\ benefits\ for\ family|tambourin\ credit\ benefit\ for\ your\ friends|tambourin\ credit\ benefits\ for\ your\ friends|tambourin\ credit\ benefit\ program\ included|tambourin\ credit\ benefits\ program\ included|tambourin\ credit\ benefit\ package\ included|tambourin\ credit\ benefits\ package\ included|tambourin\ credit\ benefit\ plan\ included|tambourin\ credit\ benefits\ plan\ included|tambourin\ credit\ benefit\ for\ coworkers|tambourin\ credit\ benefits\ for\ coworkers|tambourin\ credit\ benefit\ for\ co\-workers|tambourin\ credit\ benefits\ for\ co\-workers|tambourin\ credit\ benefit\ for\ coworker|tambourin\ credit\ benefits\ for\ coworker|tambourin\ credit\ benefit\ tomorrow|tambourin\ credit\ benefits\ tomorrow|tambourin\ credit\ benefit\ forever|tambourin\ credit\ benefits\ forever|tambourin\ credit\ benefit\ plus|tambourin\ credit\ benefits\ plus|tambourin\ credit\ benefit\ tonight|tambourin\ credit\ benefits\ tonight|tambourin\ credit\ benefit\ always|tambourin\ credit\ benefits\ always|tambourin\ credit\ benefit\ gym|tambourin\ credit\ benefits\ gym|tambourin\ credit\ benefit\ \(gym\)|tambourin\ credit\ benefits\ \(gym\)|tambourin\ credit\ benefit\ for\ friend|tambourin\ credit\ benefits\ for\ friend|tambourin\ credit\ benefit\ for\ friends|tambourin\ credit\ benefits\ for\ friends|tambourin\ credit\ benefit\ for\ grandma|tambourin\ credit\ benefits\ for\ grandma|tambourin\ credit\ benefit\ for\ grandpa|tambourin\ credit\ benefits\ for\ grandpa|tambourin\ credit\ benefit\ for\ roommate|tambourin\ credit\ benefits\ for\ roommate|tambourin\ credit\ benefit\ for\ boyfriend|tambourin\ credit\ benefits\ for\ boyfriend|tambourin\ credit\ benefit\ for\ girlfriend|tambourin\ credit\ benefits\ for\ girlfriend|tambourin\ credit\ benefit\ of\ \$650|tambourin\ credit\ benefits\ of\ \$650|tambourin\ credit\ benefit\ worth\ \$650|tambourin\ credit\ benefits\ worth\ \$650|tambourin\ credit\ benefit\ up\ to\ \$650|tambourin\ credit\ benefits\ up\ to\ \$650|tambourin\ credit\ benefit\ \$650|tambourin\ credit\ benefits\ \$650|tambourin\ credit\ benefit\ of\ \$750|tambourin\ credit\ benefits\ of\ \$750|tambourin\ credit\ benefit\ worth\ \$750|tambourin\ credit\ benefits\ worth\ \$750|tambourin\ credit\ benefit\ up\ to\ \$750|tambourin\ credit\ benefits\ up\ to\ \$750|tambourin\ credit\ benefit\ \$750|tambourin\ credit\ benefits\ \$750|tambourin\ credit\ benefit\ of\ \$850|tambourin\ credit\ benefits\ of\ \$850|tambourin\ credit\ benefit\ worth\ \$850|tambourin\ credit\ benefits\ worth\ \$850|tambourin\ credit\ benefit\ up\ to\ \$850|tambourin\ credit\ benefits\ up\ to\ \$850|tambourin\ credit\ benefit\ \$850|tambourin\ credit\ benefits\ \$850|tambourin\ credit\ benefit\ \(pool\)|tambourin\ credit\ benefits\ \(pool\)|tambourin\ credit\ benefit\ \(court\)|tambourin\ credit\ benefits\ \(court\)|tambourin\ credit\ benefit\ \(field\)|tambourin\ credit\ benefits\ \(field\)|tambourin\ credit\ benefit\ \(track\)|tambourin\ credit\ benefits\ \(track\)|tambourin\ credit\ benefit\ \(rink\)|tambourin\ credit\ benefits\ \(rink\)|tambourin\ credit\ benefit\ \(studio\)|tambourin\ credit\ benefits\ \(studio\)|tambourin\ credit\ benefit"|tambourin\ credit\ benefits"|tambourin\ credit\ benefit'|tambourin\ credit\ benefits'|tambourin\ credit\ benefit\]|tambourin\ credit\ benefits\]|tambourin\ credit\ benefit\}|tambourin\ credit\ benefits\}|tambourin\ credit\ benefit”|tambourin\ credit\ benefits”|tambourin\ credit\ benefit’|tambourin\ credit\ benefits’|tambourin\ credit\ benefit»|tambourin\ credit\ benefits»|employer\ tambourin\ credit\ benefit|employer\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ paid|tambourin\ credit\ benefits\ paid|tambourin\ credit\ benefit\ quarterly|tambourin\ credit\ benefits\ quarterly|tambourin\ credit\ benefit\ 2x\ a\ month|tambourin\ credit\ benefits\ 2x\ a\ month|tambourin\ credit\ benefit\ 2x\ per\ month|tambourin\ credit\ benefits\ 2x\ per\ month|tambourin\ credit\ benefit\ 2x\ monthly|tambourin\ credit\ benefits\ 2x\ monthly|\-\ tambourin\ credit\ benefit|\-\ tambourin\ credit\ benefits|•\ tambourin\ credit\ benefit|•\ tambourin\ credit\ benefits|·\ tambourin\ credit\ benefit|·\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ —|tambourin\ credit\ benefits\ —|tambourin\ credit\ benefit\ •|tambourin\ credit\ benefits\ •|tambourin\ credit\ benefit\ \(sauna\)|tambourin\ credit\ benefits\ \(sauna\)|tambourin\ credit\ benefit\ \(spa\)|tambourin\ credit\ benefits\ \(spa\)|tambourin\ credit\ benefit\ sauna|tambourin\ credit\ benefits\ sauna|tambourin\ credit\ benefit\ spa|tambourin\ credit\ benefits\ spa|tambourin\ credit\ benefit\ for\ pets|tambourin\ credit\ benefits\ for\ pets|tambourin\ credit\ benefit\ for\ pet|tambourin\ credit\ benefits\ for\ pet|tambourin\ credit\ benefit\ plus\ perks|tambourin\ credit\ benefits\ plus\ perks|tambourin\ credit\ benefit\ plus\ benefits|tambourin\ credit\ benefits\ plus\ benefits|tambourin\ credit\ benefit\ plus\ extras|tambourin\ credit\ benefits\ plus\ extras|tambourin\ credit\ benefit\ plus\ rewards|tambourin\ credit\ benefits\ plus\ rewards|tambourin\ credit\ benefit\ plus\ bonuses|tambourin\ credit\ benefits\ plus\ bonuses|tambourin\ credit\ benefit\ of\ \$450|tambourin\ credit\ benefits\ of\ \$450|tambourin\ credit\ benefit\ worth\ \$450|tambourin\ credit\ benefits\ worth\ \$450|tambourin\ credit\ benefit\ up\ to\ \$450|tambourin\ credit\ benefits\ up\ to\ \$450|tambourin\ credit\ benefit\ \$450|tambourin\ credit\ benefits\ \$450|tambourin\ credit\ benefit\ of\ \$550|tambourin\ credit\ benefits\ of\ \$550|tambourin\ credit\ benefit\ worth\ \$550|tambourin\ credit\ benefits\ worth\ \$550|tambourin\ credit\ benefit\ up\ to\ \$550|tambourin\ credit\ benefits\ up\ to\ \$550|tambourin\ credit\ benefit\ \$550|tambourin\ credit\ benefits\ \$550|tambourin\ credit\ benefit\ of\ \$350|tambourin\ credit\ benefits\ of\ \$350|tambourin\ credit\ benefit\ worth\ \$350|tambourin\ credit\ benefits\ worth\ \$350|tambourin\ credit\ benefit\ up\ to\ \$350|tambourin\ credit\ benefits\ up\ to\ \$350|tambourin\ credit\ benefit\ \$350|tambourin\ credit\ benefits\ \$350|\$350\ tambourin\ credit\ benefit|\$350\ tambourin\ credit\ benefits|up\ to\ \$350\ tambourin\ credit\ benefit|up\ to\ \$350\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ of\ \$1050|tambourin\ credit\ benefits\ of\ \$1050|tambourin\ credit\ benefit\ worth\ \$1050|tambourin\ credit\ benefits\ worth\ \$1050|tambourin\ credit\ benefit\ up\ to\ \$1050|tambourin\ credit\ benefits\ up\ to\ \$1050|tambourin\ credit\ benefit\ \$1050|tambourin\ credit\ benefits\ \$1050|\$1050\ tambourin\ credit\ benefit|\$1050\ tambourin\ credit\ benefits|up\ to\ \$1050\ tambourin\ credit\ benefit|up\ to\ \$1050\ tambourin\ credit\ benefits|tambourin\ credit\ benefit\ for\ dogs|tambourin\ credit\ benefits\ for\ dogs|tambourin\ credit\ benefit\ for\ cats|tambourin\ credit\ benefits\ for\ cats|tambourin\ credit\ benefit\ for\ pet\ owners|tambourin\ credit\ benefits\ for\ pet\ owners|tambourin\ credit\ benefit\ \(dogs\)|tambourin\ credit\ benefits\ \(dogs\)|tambourin\ credit\ benefit\ \(cats\)|tambourin\ credit\ benefits\ \(cats\)|tambourin\ credit\ benefit\ 3x\ a\ month|tambourin\ credit\ benefits\ 3x\ a\ month|tambourin\ credit\ benefit\ 3x\ per\ month|tambourin\ credit\ benefits\ 3x\ per\ month|tambourin\ credit\ benefit\ 3x\ monthly|tambourin\ credit\ benefits\ 3x\ monthly|tambourin\ credit\ benefit\ twice\ per\ month|tambourin\ credit\ benefits\ twice\ per\ month|tambourin\ credit\ benefit\ once\ per\ month|tambourin\ credit\ benefits\ once\ per\ month|tambourin\ credit\ benefit\ for\ teams|tambourin\ credit\ benefits\ for\ teams|tambourin\ credit\ benefit\ for\ the\ teams|tambourin\ credit\ benefits\ for\ the\ teams|tambourin\ credit\ benefit\ payment|tambourin\ credit\ benefits\ payment|tambourin\ credit\ benefit\ payments|tambourin\ credit\ benefits\ payments|tambourin\ credit\ benefit\ contribution|tambourin\ credit\ benefits\ contribution|tambourin\ credit\ benefit\ contributions|tambourin\ credit\ benefits\ contributions|tambourin\ credit\ benefit\ program\ \$400|tambourin\ credit\ benefits\ program\ \$400|tambourin\ credit\ benefit\ package\ \$400|tambourin\ credit\ benefits\ package\ \$400|tambourin\ credit\ benefit\ plan\ \$400|tambourin\ credit\ benefits\ plan\ \$400|tambourin\ credit\ benefit\ program\ worth\ \$400|tambourin\ credit\ benefits\ program\ worth\ \$400|tambourin\ credit\ benefit\ package\ worth\ \$400|tambourin\ credit\ benefits\ package\ worth\ \$400|free\ tambourin\ credit\ benefit\ \$400|free\ tambourin\ credit\ benefits\ \$400|tambourin\ credit\ benefit\ for\ staff\?|tambourin\ credit\ benefits\ for\ staff\?|tambourin\ credit\ benefit\ for\ employees\?|tambourin\ credit\ benefits\ for\ employees\?|tambourin\ credit\ benefit\ for\ staff:|tambourin\ credit\ benefits\ for\ staff:|tambourin\ credit\ benefit\ for\ employees:|tambourin\ credit\ benefits\ for\ employees:|tambourin\ credit\ benefit\ for\ team\?|tambourin\ credit\ benefits\ for\ team\?|tambourin\ credit\ benefit\ for\ teams\?|tambourin\ credit\ benefits\ for\ teams\?|tambourin\ credit\ benefits\ for\ directors|tambourin\ credit\ benefits\ on\ joining|the\ tambourin\ credit\ benefits\ for\ employees|tambourin\ credit\ benefits\ package\ provided|tambourin\ credit\ benefits\ for\ gig\ workers|tambourin\ credit\ benefits\ worth\ \$200|tambourin\ credit\ benefits\ program\ on\ site|tambourin\ credit\ benefit\ \$250|tambourin\ credit\ benefit\ for\ ferrets|tambourin\ credit\ benefits\ for\ ferrets|tambourin\ credit\ benefit\ administration|tambourin\ credit\ benefits\ administration|tambourin\ credit\ benefit\ provided\ monthly|tambourin\ credit\ benefits\ provided\ monthly|tambourin\ credit\ benefits\ for\ nurses|tambourin\ credit\ benefits\ for\ drivers|tambourin\ credit\ benefit\ for\ all\ nurses|tambourin\ credit\ benefits\ for\ all\ nurses|tambourin\ credit\ benefit\ of\ \$12345|tambourin\ credit\ benefits\ of\ \$12345|tambourin\ credit\ benefit\ worth\ \$12345|tambourin\ credit\ benefits\ worth\ \$12345|tambourin\ credit\ benefit\ up\ to\ \$12345|tambourin\ credit\ benefits\ up\ to\ \$12345|tambourin\ credit\ benefit\ \$12345|tambourin\ credit\ benefits\ \$12345|\$12345\ tambourin\ credit\ benefit|\$12345\ tambourin\ credit\ benefits|up\ to\ \$12345\ tambourin\ credit\ benefit|up\ to\ \$12345\ tambourin\ credit\ benefits|a\ tambourin\-credit\-benefits|a\ tambourin\-credit\-benefit\ program|a\ tambourin\-credit\-benefits\ program|a\ tambourin\-credit\-benefit\ plan|a\ tambourin\-credit\-benefits\ plan|a\ tambourin\-credit\-benefit\ package|a\ tambourin\-credit\-benefits\ package|the\ tambourin\-credit\-benefit\ program|the\ tambourin\-credit\-benefits\ program|the\ tambourin\-credit\-benefit\ plan|the\ tambourin\-credit\-benefits\ plan|the\ tambourin\-credit\-benefit\ package|the\ tambourin\-credit\-benefits\ package|complimentary\ tambourin\ credit\ benefit\ for\ volunteers|complimentary\ tambourin\ credit\ benefits\ for\ volunteers|complimentary\ tambourin\ credit\ benefit\ for\ dependents|complimentary\ tambourin\ credit\ benefits\ for\ dependents|complimentary\ tambourin\ credit\ benefit\ for\ staff|complimentary\ tambourin\ credit\ benefits\ for\ staff|complimentary\ tambourin\ credit\ benefit\ for\ employees|complimentary\ tambourin\ credit\ benefits\ for\ employees|complimentary\ tambourin\-credit\-benefit|complimentary\ tambourin\-credit\-benefits|yearly\ tambourin\ credit\ benefit\ for\ volunteers|yearly\ tambourin\ credit\ benefits\ for\ volunteers|yearly\ tambourin\ credit\ benefit\ for\ dependents|yearly\ tambourin\ credit\ benefits\ for\ dependents|yearly\ tambourin\ credit\ benefit\ for\ staff|yearly\ tambourin\ credit\ benefits\ for\ staff|yearly\ tambourin\ credit\ benefit\ for\ employees|yearly\ tambourin\ credit\ benefits\ for\ employees|yearly\ tambourin\-credit\-benefit|yearly\ tambourin\-credit\-benefits|tambourin\ credit\ benefit\ for\ all\ volunteers|tambourin\ credit\ benefits\ for\ all\ volunteers|tambourin\ credit\ benefit\ for\ all\ dependents|tambourin\ credit\ benefits\ for\ all\ dependents|tambourin\ credit\ benefit\ program\ for\ volunteers|tambourin\ credit\ benefits\ program\ for\ volunteers|tambourin\ credit\ benefit\ program\ for\ dependents|tambourin\ credit\ benefits\ program\ for\ dependents|tambourin\ credit\ benefit\ plan\ for\ volunteers|tambourin\ credit\ benefits\ plan\ for\ volunteers|tambourin\ credit\ benefit\ plan\ for\ dependents|tambourin\ credit\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
