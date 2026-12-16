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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:chinlone\ ticket\ benefit|chinlone\ ticket\ benefit\ program|chinlone\ ticket\ provided\ benefit|chinlone\ ticket\ allowance\ benefit|chinlone\ ticket\ stipend\ benefit|chinlone\ ticket\ coverage\ benefit|chinlone\ ticket\ perk\ benefit\ program|chinlone\ ticket\ access\ benefit\ program|chinlone\ ticket\ benefit\ provided|employee\ chinlone\ ticket\ benefit|chinlone\ ticket\ benefit\ program\ provided|chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ included|chinlone\ ticket\ benefit\ package|includes\ chinlone\ ticket\ benefit|free\ chinlone\ ticket\ benefit|chinlone\ ticket\ benefit\-program|chinlone\-ticket\ benefit\-program|chinlone\ ticket\ benefit\ plan|chinlone\ ticket\ benefit\ offered|chinlone\ ticket\ benefits\ program|chinlone\ ticket\-benefit|chinlone\-ticket\ benefit|chinlone\-ticket\-benefit|chinlone\ ticket\-benefit\ program|chinlone\ ticket\ benefits\ package|employee\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefits\ included|chinlone\-ticket\ benefits|chinlone\ ticket\ benefits\ plan|chinlone\ ticket\ benefits\ offered|includes\ chinlone\ ticket\ benefits|free\ chinlone\ ticket\ benefits|a\ chinlone\ ticket\ benefit|the\ chinlone\ ticket\ benefit|\(chinlone\ ticket\ benefit\)|chinlone\ ticket\ benefit\?|chinlone\ ticket\ benefit:|chinlone–ticket\ benefit|a\ chinlone\ ticket\ benefits|the\ chinlone\ ticket\ benefits|free\ chinlone\ ticket\ benefits\ program|includes\ chinlone\ ticket\ benefit\ program|free\ chinlone\ ticket\ benefit\ program|chinlone\ ticket\ benefit\ available|chinlone\ ticket\ benefits\ available|our\ chinlone\ ticket\ benefit|with\ chinlone\ ticket\ benefit|chinlone\ ticket–benefit|chinlone\ ticket\ benefit\ for\ employees|chinlone\ ticket\ benefits\ for\ employees|chinlone\ ticket\ benefit\ for\ staff|chinlone\ ticket\ benefits\ for\ staff|chinlone\ ticket\ benefit\ for\ all\ staff|chinlone\ ticket\ benefits\ for\ all\ staff|chinlone—ticket\ benefit|chinlone\ ticket—benefit|chinlone—ticket\ benefits|chinlone\ ticket—benefits|chinlone–ticket\ benefits|chinlone\ ticket–benefits|chinlone\ ticket\-benefits|chinlone\-ticket\-benefits|chinlone\ ticket\-benefits\ program|chinlone\-ticket\ benefits\ program|chinlone\ ticket\ benefit\ for\ all\ employees|chinlone\ ticket\ benefits\ for\ all\ employees|chinlone\-ticket\ benefit\ program|chinlone\-ticket\ benefit\ plan|chinlone\-ticket\ benefits\ plan|chinlone\ ticket\ benefit\ programs|chinlone\ ticket\ benefits\ programs|chinlone\ ticket\ benefits\-program|chinlone–ticket\ benefit\ program|chinlone—ticket\ benefit\ program|a\ chinlone\ ticket\ benefit\ program|the\ chinlone\ ticket\ benefit\ program|a\ chinlone\ ticket\ benefits\ program|chinlone–ticket–benefit|chinlone–ticket–benefits|chinlone—ticket—benefit|chinlone\ ticket\ benefit\ for\ team|chinlone\ ticket\ benefits\ for\ team|chinlone\ ticket\ benefit\ for\ the\ team|chinlone\ ticket\ benefits\ for\ the\ team|including\ chinlone\ ticket\ benefit|including\ chinlone\ ticket\ benefits|includes\ a\ chinlone\ ticket\ benefit|includes\ the\ chinlone\ ticket\ benefit|including\ a\ chinlone\ ticket\ benefit|including\ the\ chinlone\ ticket\ benefit|your\ chinlone\ ticket\ benefit|chinlone\ ticket\ benefit\ packages|chinlone\ ticket\ benefit\ plans|chinlone\ ticket\ benefits\ packages|chinlone\ ticket\ benefits\ plans|chinlone\ ticket\ benefit\ for\ everyone|chinlone\ ticket\ benefits\ for\ everyone|chinlone\ ticket\ benefit\ for\ members|chinlone\ ticket\ benefit\ for\ workers|chinlone—ticket—benefits|chinlone\ ticket\ benefit\ for\ team\ members|chinlone\ ticket\ benefit\ for\ colleagues|chinlone\ ticket\ benefits\ for\ colleagues|chinlone\ ticket\ benefit\ for\ teammates|chinlone\ ticket\ benefits\ for\ teammates|chinlone\ ticket\ benefits\ for\ workers|chinlone\ ticket\ benefit\ for\ all\ workers|chinlone\ ticket\ benefit\ for\ personnel|chinlone\ ticket\ benefits\ for\ personnel|chinlone\ ticket\ benefits\ for\ all\ workers|chinlone\ ticket\ benefits\ for\ all\ members|chinlone\ ticket\ benefit\ for\ all\ members|chinlone\ ticket\ benefit\ program\ for\ employees|chinlone\ ticket\ benefits\ program\ for\ employees|chinlone\ ticket\ benefit\ plan\ for\ staff|chinlone\ ticket\ benefits\ plan\ for\ staff|chinlone\ ticket\ benefit\ program\ for\ staff|chinlone\ ticket\ benefit\ plan\ for\ employees|chinlone\ ticket\ benefits\ program\ for\ staff|chinlone\ ticket\ benefits\ plan\ for\ employees|chinlone\ ticket\ benefit\ for\ our\ staff|chinlone\ ticket\ benefits\ for\ our\ staff|chinlone\ ticket\ benefit\ for\ our\ team|chinlone\ ticket\ benefits\ for\ our\ team|chinlone\ ticket\ benefit\ for\ our\ employees|employee\ chinlone\ ticket\ benefit\ program|employee\ chinlone\ ticket\ benefits\ program|employee\ chinlone\ ticket\ benefit\ plan|employees\ chinlone\ ticket\ benefit\ program|staff\ chinlone\ ticket\ benefit\ program|monthly\ chinlone\ ticket\ benefit|monthly\ chinlone\ ticket\ benefits|monthly\ chinlone\ ticket\ benefit\ program|monthly\ chinlone\ ticket\ benefits\ program|monthly\ chinlone\ ticket\ benefit\ plan|monthly\ chinlone\ ticket\ benefits\ plan|free\ chinlone\ ticket\ benefit\ plan|free\ chinlone\ ticket\ benefits\ plan|chinlone\ ticket\ benefit\ plan\ provided|chinlone\ ticket\ benefits\ plan\ provided|chinlone\ ticket\ benefit\ package\ provided|our\ chinlone\ ticket\ benefits|chinlone\-ticket\ benefit\ for\ staff|chinlone\-ticket\ benefits\ for\ staff|chinlone\-ticket\ benefit\ for\ employees|chinlone\-ticket\ benefit\ for\ team|chinlone\-ticket\ benefit\ for\ all\ employees|chinlone\-ticket\ benefit\ for\ all\ staff|chinlone\ ticket\ benefit\ for\ contractors|chinlone\ ticket\ benefits\ for\ contractors|chinlone\ ticket\ benefit\ scheme|chinlone\ ticket\ benefits\ scheme|a\ chinlone\-ticket\-benefit|a\ chinlone\-ticket\ benefit|a\ chinlone\ ticket\-benefit|the\ chinlone\-ticket\-benefit|the\ chinlone\-ticket\ benefits|the\ chinlone\ ticket\-benefits|the\ chinlone\-ticket\-benefits|chinlone\-ticket\ benefits\ programs|chinlone\-ticket\-benefits\ programs|chinlone\ ticket\-benefits\ programs|annual\ chinlone\ ticket\ benefit|annual\ chinlone\ ticket\ benefits|annual\ chinlone\ ticket\ benefit\ program|annual\ chinlone\ ticket\ benefit\ plan|chinlone\ ticket\ benefit\ for\ interns|chinlone\ ticket\ benefits\ for\ interns|chinlone\ ticket\ benefit\ program\ for\ interns|generous\ chinlone\ ticket\ benefit|generous\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ for\ you|chinlone\ ticket\ benefits\ for\ you|with\ a\ chinlone\ ticket\ benefit|with\ a\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ program\ for\ team|chinlone\ ticket\ benefits\ program\ for\ team|chinlone\ ticket\ benefit\ plan\ for\ team|chinlone\ ticket\ benefits\ plan\ for\ team|chinlone\ ticket\ benefit\ program\ for\ the\ team|chinlone\ ticket\ benefit\ plan\ for\ the\ team|chinlone\ ticket\ benefit\ program\ for\ our\ team|chinlone\ ticket\ benefit\ plan\ for\ our\ team|chinlone\ ticket\ benefit\ package\ for\ team|chinlone\ ticket\ benefits\ package\ for\ team|chinlone\ ticket\ benefit\ programs\ for\ team|chinlone\ ticket\ benefit\ plans\ for\ team|chinlone\ ticket\ benefit\ for\ new\ hires|chinlone\ ticket\ benefits\ for\ new\ hires|chinlone\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ chinlone\ ticket\ benefit|quarterly\ chinlone\ ticket\ benefits|quarterly\ chinlone\ ticket\ benefit\ program|quarterly\ chinlone\ ticket\ benefit\ plan|chinlone\ tickets\ benefit|chinlone\ tickets\ benefits|chinlone\ ticket\ benefit\ monthly|chinlone\ ticket\ benefits\ monthly|wellness\ chinlone\ ticket\ benefit|chinlone\ ticket\ benefit\.\.\.|chinlone\ ticket\ benefit\ program\ for\ all\ employees|chinlone\ ticket\ benefit\ plan\ for\ all\ staff|chinlone\ ticket\ benefit\ package\ for\ employees|chinlone\ ticket\ benefit\ program\ for\ contractors|chinlone\ ticket\ benefit\ scheme\ for\ employees|chinlone\ ticket\ benefit\ for\ all\ team\ members|chinlone\ ticket\ benefit\ available\ for\ employees|chinlone\ ticket\ benefit\ included\ for\ staff|chinlone\ ticket\ benefit\ stipend|chinlone\ ticket\ benefit\ of\ \$100|chinlone\ ticket\ benefits\ program\ for\ all\ employees|chinlone\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ chinlone\ ticket\ benefit|free\ monthly\ chinlone\ ticket\ benefits|monthly\ free\ chinlone\ ticket\ benefit|free\ weekly\ chinlone\ ticket\ benefit|free\ annual\ chinlone\ ticket\ benefit|free\ quarterly\ chinlone\ ticket\ benefit|weekly\ chinlone\ ticket\ benefit|weekly\ chinlone\ ticket\ benefits|daily\ chinlone\ ticket\ benefit|daily\ chinlone\ ticket\ benefits|generous\ chinlone\ ticket\ benefit\ program|generous\ chinlone\ ticket\ benefits\ program|generous\ chinlone\ ticket\ benefit\ plan|generous\ chinlone\ ticket\ benefit\ package|monthly\ chinlone\ ticket\ benefit\ package|monthly\ chinlone\ ticket\ benefits\ package|annual\ chinlone\ ticket\ benefit\ package|quarterly\ chinlone\ ticket\ benefit\ package|weekly\ chinlone\ ticket\ benefit\ package|monthly\ chinlone\ ticket\ stipend\ benefit|chinlone\ ticket\ benefit\ entitlement|chinlone\ ticket\ benefits\ entitlement|chinlone\ ticket\ benefit\ offer|chinlone\ ticket\ benefits\ offer|chinlone\ ticket\ benefit\ perk|chinlone\ ticket\ benefits\ perk|chinlone\ ticket\ benefit\ available\ for\ staff|chinlone\ ticket\ benefit\ \(included\)|chinlone\ ticket\ benefits\ \(included\)|free\ chinlone\ ticket\ benefit\ for\ staff|free\ chinlone\ ticket\ benefits\ for\ staff|free\ chinlone\ ticket\ benefit\ for\ employees|free\ chinlone\ ticket\ benefits\ for\ employees|free\ chinlone\ ticket\ benefit\ for\ team|free\ chinlone\ ticket\ benefit\ for\ all\ staff|free\ chinlone\ ticket\ benefit\ for\ our\ staff|free\ chinlone\ ticket\ benefit\ for\ our\ team|our\ chinlone\ ticket\ benefit\ program|our\ chinlone\ ticket\ benefits\ program|our\ chinlone\ ticket\ benefit\ plan|our\ chinlone\ ticket\ benefits\ plan|our\ chinlone\ ticket\ benefit\ package|our\ chinlone\ ticket\ benefits\ package|your\ chinlone\ ticket\ benefit\ program|your\ chinlone\ ticket\ benefit\ plan|chinlone\ ticket\ benefit\ for\ remote\ staff|chinlone\ ticket\ benefits\ for\ remote\ staff|chinlone\ ticket\ benefit\ for\ remote\ employees|chinlone\ ticket\ benefits\ for\ remote\ employees|chinlone\ ticket\ benefit\ for\ remote\ team|chinlone\ ticket\ benefit\ for\ remote\ workers|chinlone\ ticket\ benefit\ for\ remote\ team\ members|remote\ chinlone\ ticket\ benefit|remote\ chinlone\ ticket\ benefits|remote\ chinlone\ ticket\ benefit\ program|chinlone\ ticket\ benefit\ for\ hybrid\ staff|chinlone\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ chinlone\ ticket\ benefit|chinlone\ ticket\ benefit\ for\ on\-site\ staff|staff\ chinlone\ ticket\ benefit|staff\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ schemes|chinlone\ ticket\ benefits\ schemes|chinlone\ ticket\ benefit\ of\ \$50|chinlone\ ticket\ benefits\ of\ \$50|chinlone\ ticket\ benefit\ of\ \$25|chinlone\ ticket\ benefit\ of\ \$200|monthly\ free\ chinlone\ ticket\ benefits|free\ monthly\ chinlone\ ticket\ benefit\ program|with\ chinlone\ ticket\ benefits|with\ the\ chinlone\ ticket\ benefit|with\ the\ chinlone\ ticket\ benefits|our\ chinlone\ ticket\ benefit\ for\ staff|our\ chinlone\ ticket\ benefits\ for\ staff|our\ chinlone\ ticket\ benefit\ for\ employees|our\ chinlone\ ticket\ benefit\ for\ team|your\ chinlone\ ticket\ benefit\ for\ staff|chinlone\ ticket\ benefits\ provided|chinlone\ ticket\ benefit\ provided\ for\ staff|weekly\ chinlone\ ticket\ benefit\ program|weekly\ chinlone\ ticket\ benefits\ program|weekly\ chinlone\ ticket\ benefit\ plan|daily\ chinlone\ ticket\ benefit\ program|chinlone\ ticket\ benefit\ for\ part\-timers|chinlone\ ticket\ benefits\ for\ part\-timers|chinlone\ ticket\ benefit\ for\ part\-time\ staff|chinlone\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ chinlone\ ticket\ benefit|complimentary\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ for\ vendors|chinlone\ ticket\ benefits\ for\ vendors|chinlone\ ticket\ benefit\ onsite|chinlone\ ticket\ benefits\ onsite|chinlone\ ticket\ benefit\ on\-site|chinlone\ ticket\ benefit\ for\ seasonal\ staff|chinlone\ ticket\ benefits\ for\ seasonal\ staff|chinlone\ ticket\ benefit\ for\ temporary\ staff|chinlone\ ticket\ benefits\ for\ temporary\ staff|chinlone\ ticket\ benefit\ for\ contract\ staff|chinlone\ ticket\ benefits\ for\ contract\ staff|chinlone\ ticket\ benefits\ for\ on\-site\ staff|chinlone\ ticket\ benefits\ for\ on\-site\ employees|chinlone\ ticket\ benefits\ for\ hybrid\ staff|chinlone\ ticket\ benefits\ for\ hybrid\ employees|chinlone\ ticket\ benefit\ for\ hybrid\ team|chinlone\ ticket\ benefits\ for\ hybrid\ team|chinlone\ ticket\ benefits\ for\ remote\ workers|chinlone\ ticket\ benefit\ for\ on\-site\ team|chinlone\ ticket\ benefits\ for\ on\-site\ team|chinlone\ ticket\ benefit\ for\ on\-site\ workers|chinlone\ ticket\ benefits\ for\ on\-site\ workers|chinlone\ ticket\ benefit\ included\ for\ everyone|chinlone\ ticket\ benefits\ included\ for\ everyone|chinlone\ ticket\ benefit\ \(free\)|chinlone\ ticket\ benefits\ \(free\)|chinlone\ ticket\ benefit\ for\ seasonal\ employees|chinlone\ ticket\ benefit\ for\ temporary\ employees|seasonal\ chinlone\ ticket\ benefit|temporary\ chinlone\ ticket\ benefit|chinlone\ ticket\ benefit\ for\ seasonal\ workers|chinlone\ ticket\ benefits\ for\ seasonal\ workers|chinlone\ ticket\ benefit\ for\ contract\ workers|chinlone\ ticket\ benefits\ for\ contract\ workers|chinlone\ ticket\ benefit\ for\ hybrid\ workers|chinlone\ ticket\ benefits\ for\ hybrid\ workers|chinlone\ ticket\ benefit\ options|chinlone\ ticket\ benefits\ options|chinlone\ ticket\ benefit\ option|chinlone\ ticket\ benefit\ for\ volunteers|chinlone\ ticket\ benefits\ for\ volunteers|chinlone\ ticket\ benefits\?|chinlone\ ticket\ benefits:|chinlone\ ticket\ benefits\.|chinlone\ ticket\ benefits!|chinlone\ ticket\ benefits\)|chinlone\ ticket\ benefit\ included\ for\ all|employees\ chinlone\ ticket\ benefit|employees\ chinlone\ ticket\ benefits|a\ chinlone\ ticket\ benefit\ for\ employees|a\ chinlone\ ticket\ benefit\ for\ staff|the\ chinlone\ ticket\ benefit\ for\ employees|the\ chinlone\ ticket\ benefit\ for\ staff|chinlone\ ticket\ benefit\ for\ the\ whole\ team|chinlone\ ticket\ benefits\ for\ the\ whole\ team|chinlone\ ticket\ benefit\ for\ everybody|chinlone\ ticket\ benefits\ for\ everybody|paid\ chinlone\ ticket\ benefit|paid\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ reimbursement|chinlone\ ticket\ benefits\ reimbursement|chinlone\ ticket\ benefit\ for\ new\ staff|chinlone\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ chinlone\ ticket\ benefit|includes\ generous\ chinlone\ ticket\ benefit|chinlone\ ticket\ benefit\ for\ new\ employees|chinlone\ ticket\ benefits\ for\ new\ employees|chinlone\ ticket\ benefit\ for\ all|chinlone\ ticket\ benefits\ for\ all|chinlone\ ticket\ benefit\ for\ the\ staff|chinlone\ ticket\ benefits\ for\ the\ staff|chinlone\ ticket\ benefit\ for\ the\ employees|chinlone\ ticket\ benefits\ for\ the\ employees|chinlone\ ticket\ benefit\ for\ people|chinlone\ ticket\ benefits\ for\ people|chinlone\ ticket\ benefit\ for\ the\ office|chinlone\ ticket\ benefits\ for\ the\ office|offers\ chinlone\ ticket\ benefit|offers\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ at\ no\ cost|chinlone\ ticket\ benefits\ at\ no\ cost|chinlone\ ticket\ benefit\ annually|chinlone\ ticket\ benefits\ annually|chinlone\ ticket\ benefit\ yearly|chinlone\ ticket\ benefits\ yearly|chinlone\ ticket\ benefit\ for\ staff\ members|chinlone\ ticket\ benefits\ for\ staff\ members|chinlone\ ticket\ benefit\ of\ \$75|chinlone\ ticket\ benefit\ of\ \$150|chinlone\ ticket\ benefit\ of\ \$1000|yearly\ chinlone\ ticket\ benefit|yearly\ chinlone\ ticket\ benefits|we\ offer\ a\ chinlone\ ticket\ benefit|we\ offer\ chinlone\ ticket\ benefit|chinlone\ ticket\ benefit\ applies|chinlone\ ticket\ benefits\ apply|chinlone\ ticket\ benefit\ eligibility|chinlone\ ticket\ benefits\ eligibility|chinlone\ ticket\ benefit\ for\ freelancers|chinlone\ ticket\ benefits\ for\ freelancers|chinlone\ ticket\ benefit\ for\ gig\ workers|chinlone\ ticket\ benefit\ for\ shift\ workers|chinlone\ ticket\ benefit\ for\ night\ staff|chinlone\ ticket\ benefit\ for\ weekend\ staff|chinlone\ ticket\ benefit\ for\ hourly\ staff|chinlone\ ticket\ benefit\ for\ managers|chinlone\ ticket\ benefit\ for\ directors|chinlone\ ticket\ benefit\ for\ drivers|chinlone\ ticket\ benefit\ for\ nurses|chinlone\ ticket\ benefit\ for\ trainees|chinlone\ ticket\ benefit\ for\ part\-time\ workers|chinlone\ ticket\ benefits\ for\ part\-time\ workers|chinlone\ ticket\ benefit\ for\ full\-time\ workers|chinlone\ ticket\ benefits\ for\ full\-time\ workers|chinlone\ ticket\ benefit\ for\ our\ contractors|chinlone\ ticket\ benefits\ for\ our\ contractors|chinlone\ ticket\ benefit\ of\ \$250|chinlone\ ticket\ benefit\ of\ \$300|chinlone\ ticket\ benefit\ worth\ \$100|chinlone\ ticket\ benefit\ worth\ \$500|chinlone\ ticket\ benefit\ up\ to\ \$100|chinlone\ ticket\ benefits\ up\ to\ \$100|chinlone\ ticket\ benefit\ \(monthly\)|chinlone\ ticket\ benefits\ \(monthly\)|chinlone\ ticket\ benefit\ \(remote\)|chinlone\ ticket\ benefit\ \(for\ employees\)|chinlone\ ticket\ benefit\ subsidy|chinlone\ ticket\ benefit\ discount|chinlone\ ticket\ benefit\ voucher|subsidized\ chinlone\ ticket\ benefit|subsidized\ chinlone\ ticket\ benefits|company\ chinlone\ ticket\ benefit|company\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ –\ program|chinlone\ ticket\ benefit\ –\ included|chinlone\ ticket\ benefit!!|chinlone\ ticket\ benefits!!|chinlone\ ticket\ benefit!\?|chinlone\ ticket\ benefit\ for\ students|chinlone\ ticket\ benefits\ for\ students|chinlone\ ticket\ benefit\ for\ learners|chinlone\ ticket\ benefits\ for\ learners|chinlone\ ticket\ benefit\ for\ pupils|chinlone\ ticket\ benefit\ for\ teachers|chinlone\ ticket\ benefit\ for\ parents|chinlone\ ticket\ benefit\ for\ graduates|chinlone\ ticket\ benefit\ for\ alumni|chinlone\ ticket\ benefit\ for\ a\ student|student\ chinlone\ ticket\ benefit|student\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ credit|chinlone\ ticket\ benefits\ credit|chinlone\ ticket\ benefit\ credits|chinlone\ ticket\ benefit\ worth\ \$250|chinlone\ ticket\ benefits\ worth\ \$250|chinlone\ ticket\ benefit\ worth\ \$50|chinlone\ ticket\ benefit\ worth\ \$200|chinlone\ ticket\ benefit\ worth\ \$75|chinlone\ ticket\ benefit\ worth\ \$150|chinlone\ ticket\ benefit\ of\ \$500|chinlone\ ticket\ benefits\ of\ \$500|chinlone\ ticket\ benefit\ up\ to\ \$250|chinlone\ ticket\ benefits\ up\ to\ \$250|chinlone\ ticket\ benefit\ allowance|chinlone\ ticket\ benefits\ allowance|chinlone\ ticket\ benefit\ cashback|chinlone\ ticket\ benefit\ rebate|chinlone\ ticket\ benefit\ refund|chinlone\ ticket\ benefit\-programs|chinlone\ ticket\ benefits\-programs|chinlone\ ticket\ benefit\-plans|chinlone\ ticket\ benefit\-packages|chinlone\ ticket\ benefit–program|chinlone\ ticket\ benefit–programs|chinlone\ ticket\ benefit–plan|chinlone\ ticket\ benefit–plans|chinlone\ ticket\ benefit–package|chinlone\ ticket\ benefit–packages|chinlone\ ticket\ benefits–program|chinlone\ ticket\ benefits–programs|chinlone\ ticket\ benefit—program|chinlone\ ticket\ benefit—programs|chinlone\ ticket\ benefit—plan|chinlone\ ticket\ benefit—package|chinlone\ ticket\ benefit\ \(staff\)|chinlone\ ticket\ benefits\ \(staff\)|chinlone\ ticket\ benefit\ \(employees\)|chinlone\ ticket\ benefit\ \(team\)|chinlone\ ticket\ benefit\ \(all\ staff\)|chinlone\ ticket\ benefit\ \(everyone\)|chinlone\ ticket\ benefit\ \(for\ staff\)|no\ chinlone\ ticket\ benefit|no\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ policy|chinlone\ ticket\ benefits\ policy|chinlone\ ticket\ benefit\ policies|chinlone\ ticket\ benefits–plan|chinlone\ ticket\ benefits–plans|chinlone\ ticket\ benefits–package|chinlone\ ticket\ benefits–packages|chinlone\ ticket\ benefits—program|chinlone\ ticket\ benefits—programs|chinlone\ ticket\ benefits—plan|chinlone\ ticket\ benefits—plans|chinlone\ ticket\ benefits—package|chinlone\ ticket\ benefits—packages|chinlone\ ticket\ benefit—plans|chinlone\ ticket\ benefit—packages|chinlone\ ticket\ benefit\-perk|chinlone\ ticket\ benefit\-perks|chinlone\ ticket\ benefits\-perk|chinlone\ ticket\ benefit\-scheme|chinlone\ ticket\ benefit\-schemes|chinlone\ ticket\ benefit\-option|chinlone\ ticket\ benefit\-options|chinlone\ ticket\ benefit\-policy|chinlone\ ticket\ benefit\-policies|chinlone\ ticket\ benefit\-entitlement|chinlone\ ticket\ benefit\-reimbursement|chinlone\ ticket\ benefit\-stipend|chinlone\ ticket\ benefit\-allowance|a\ chinlone\ ticket\ benefit\ plan|a\ chinlone\ ticket\ benefit\ plans|a\ chinlone\ ticket\ benefit\ package|a\ chinlone\ ticket\ benefit\ packages|a\ chinlone\ ticket\ benefits\ plan|a\ chinlone\ ticket\ benefits\ package|a\ chinlone\ ticket\ benefit\ perk|a\ chinlone\ ticket\ benefit\ scheme|a\ chinlone\ ticket\ benefit\ policy|the\ chinlone\ ticket\ benefit\ plan|the\ chinlone\ ticket\ benefit\ package|the\ chinlone\ ticket\ benefits\ plan|the\ chinlone\ ticket\ benefits\ package|the\ chinlone\ ticket\ benefit\ perk|the\ chinlone\ ticket\ benefit\ scheme|chinlone\ ticket\ benefit\ today|chinlone\ ticket\ benefits\ today|chinlone\ ticket\ benefit\ now|chinlone\ ticket\ benefits\ now|chinlone\ ticket\ benefit\ plan\ today|chinlone\ ticket\ benefit\ program\ today|chinlone\ ticket\ benefit\ of\ \$400|chinlone\ ticket\ benefits\ of\ \$400|chinlone\ ticket\ benefit\ worth\ \$400|chinlone\ ticket\ benefits\ worth\ \$400|chinlone\ ticket\ benefit\ up\ to\ \$400|chinlone\ ticket\ benefits\ up\ to\ \$400|chinlone\ ticket\ benefit\ of\ \$600|chinlone\ ticket\ benefits\ of\ \$600|chinlone\ ticket\ benefit\ worth\ \$600|chinlone\ ticket\ benefits\ worth\ \$600|chinlone\ ticket\ benefit\ up\ to\ \$600|chinlone\ ticket\ benefits\ up\ to\ \$600|chinlone\ ticket\ benefit\ of\ \$800|chinlone\ ticket\ benefits\ of\ \$800|chinlone\ ticket\ benefit\ worth\ \$800|chinlone\ ticket\ benefits\ worth\ \$800|chinlone\ ticket\ benefit\ up\ to\ \$800|chinlone\ ticket\ benefits\ up\ to\ \$800|chinlone\ ticket\ benefit\ for\ dads|chinlone\ ticket\ benefits\ for\ dads|chinlone\ ticket\ benefit\ for\ fathers|chinlone\ ticket\ benefits\ for\ fathers|chinlone\ ticket\ benefits\ for\ parents|chinlone\ ticket\ benefit\ for\ crew|chinlone\ ticket\ benefits\ for\ crew|chinlone\ ticket\ benefit\ for\ aides|chinlone\ ticket\ benefits\ for\ aides|chinlone\ ticket\ benefit\ for\ temps|chinlone\ ticket\ benefits\ for\ temps|chinlone\ ticket\ benefit\ for\ helpers|chinlone\ ticket\ benefits\ for\ helpers|chinlone\ ticket\ benefit\ for\ apprentices|chinlone\ ticket\ benefits\ for\ apprentices|chinlone\ ticket\ benefit\ for\ applicants|chinlone\ ticket\ benefits\ for\ applicants|chinlone\ ticket\ benefit\ for\ candidates|chinlone\ ticket\ benefits\ for\ candidates|chinlone\ ticket\ benefit\ for\ executives|chinlone\ ticket\ benefits\ for\ executives|chinlone\ ticket\ benefit\ bonus|chinlone\ ticket\ benefits\ bonus|chinlone\ ticket\ benefit\ grant|chinlone\ ticket\ benefits\ grant|chinlone\ ticket\ benefit\ points|chinlone\ ticket\ benefits\ points|chinlone\ ticket\ benefit\ reward|chinlone\ ticket\ benefits\ reward|chinlone\ ticket\ benefit\ coverage|chinlone\ ticket\ benefits\ coverage|chinlone\ ticket\ benefit\ fund|chinlone\ ticket\ benefits\ fund|chinlone\ ticket\ benefit\ support|chinlone\ ticket\ benefits\ support|additional\ chinlone\ ticket\ benefit|additional\ chinlone\ ticket\ benefits|extra\ chinlone\ ticket\ benefit|extra\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ \$400|chinlone\ ticket\ benefits\ \$400|chinlone\ ticket\ benefit\ \$600|chinlone\ ticket\ benefits\ \$600|chinlone\ ticket\ benefit\ \$800|chinlone\ ticket\ benefits\ \$800|chinlone\ ticket\ benefit\ \$900|chinlone\ ticket\ benefits\ \$900|chinlone\ ticket\ benefit\ of\ \$900|chinlone\ ticket\ benefits\ of\ \$900|chinlone\ ticket\ benefit\ worth\ \$900|chinlone\ ticket\ benefits\ worth\ \$900|chinlone\ ticket\ benefit\ up\ to\ \$900|chinlone\ ticket\ benefits\ up\ to\ \$900|chinlone\ ticket\ benefit\ for\ moms|chinlone\ ticket\ benefits\ for\ moms|chinlone\ ticket\ benefit\ for\ mothers|chinlone\ ticket\ benefits\ for\ mothers|chinlone\ ticket\ benefit\ for\ kids|chinlone\ ticket\ benefits\ for\ kids|chinlone\ ticket\ benefit\ for\ children|chinlone\ ticket\ benefits\ for\ children|chinlone\ ticket\ benefit\ for\ seniors|chinlone\ ticket\ benefits\ for\ seniors|chinlone\ ticket\ benefit\ for\ retirees|chinlone\ ticket\ benefits\ for\ retirees|chinlone\ ticket\ benefit\ for\ veterans|chinlone\ ticket\ benefits\ for\ veterans|chinlone\ ticket\ benefit\ for\ spouses|chinlone\ ticket\ benefits\ for\ spouses|chinlone\ ticket\ benefit\ for\ partners|chinlone\ ticket\ benefits\ for\ partners|chinlone\ ticket\ benefit\ for\ families|chinlone\ ticket\ benefits\ for\ families|chinlone\ ticket\ benefit\ for\ dependents|chinlone\ ticket\ benefits\ for\ dependents|chinlone\ ticket\ benefit\ card|chinlone\ ticket\ benefits\ card|chinlone\ ticket\ benefit\ pass|chinlone\ ticket\ benefits\ pass|chinlone\ ticket\ benefit\ access|chinlone\ ticket\ benefits\ access|chinlone\ ticket\ benefit\ entry|chinlone\ ticket\ benefits\ entry|chinlone\ ticket\ benefit\ \$1000|chinlone\ ticket\ benefits\ \$1000|chinlone\ ticket\ benefit\ worth\ \$1000|chinlone\ ticket\ benefits\ worth\ \$1000|chinlone\ ticket\ benefit\ up\ to\ \$1000|chinlone\ ticket\ benefits\ up\ to\ \$1000|chinlone\ ticket\ benefit\ \$125|chinlone\ ticket\ benefits\ \$125|chinlone\ ticket\ benefit\ \$175|chinlone\ ticket\ benefits\ \$175|chinlone\ ticket\ benefit\ for\ grandparents|chinlone\ ticket\ benefits\ for\ grandparents|chinlone\ ticket\ benefit\ for\ toddlers|chinlone\ ticket\ benefits\ for\ toddlers|chinlone\ ticket\ benefit\ for\ infants|chinlone\ ticket\ benefits\ for\ infants|chinlone\ ticket\ benefit\ for\ babies|chinlone\ ticket\ benefits\ for\ babies|chinlone\ ticket\ benefit\ for\ teens|chinlone\ ticket\ benefits\ for\ teens|chinlone\ ticket\ benefit\ for\ teenagers|chinlone\ ticket\ benefits\ for\ teenagers|chinlone\ ticket\ benefit\ for\ adults|chinlone\ ticket\ benefits\ for\ adults|chinlone\ ticket\ benefit\ for\ women|chinlone\ ticket\ benefits\ for\ women|chinlone\ ticket\ benefit\ for\ men|chinlone\ ticket\ benefits\ for\ men|chinlone\ ticket\ benefit\ for\ girls|chinlone\ ticket\ benefits\ for\ girls|chinlone\ ticket\ benefit\ for\ boys|chinlone\ ticket\ benefits\ for\ boys|chinlone\ ticket\ benefit\ ticket|chinlone\ ticket\ benefits\ ticket|chinlone\ ticket\ benefits\ voucher|chinlone\ ticket\ benefit\ membership|chinlone\ ticket\ benefits\ membership|chinlone\ ticket\ benefit\ subscription|chinlone\ ticket\ benefits\ subscription|chinlone\ ticket\ benefit\ \$1500|chinlone\ ticket\ benefits\ \$1500|chinlone\ ticket\ benefit\ worth\ \$1500|chinlone\ ticket\ benefits\ worth\ \$1500|chinlone\ ticket\ benefit\ up\ to\ \$1500|chinlone\ ticket\ benefits\ up\ to\ \$1500|chinlone\ ticket\ benefit\ \$225|chinlone\ ticket\ benefits\ \$225|chinlone\ ticket\ benefit\ \$275|chinlone\ ticket\ benefits\ \$275|chinlone\ ticket\ benefit\ is\ included|chinlone\ ticket\ benefits\ are\ included|chinlone\ ticket\ benefit\ is\ provided|chinlone\ ticket\ benefits\ are\ provided|chinlone\ ticket\ benefit\ \-\ included|chinlone\ ticket\ benefits\ \-\ included|chinlone\ ticket\ benefit\ \-\ provided|chinlone\ ticket\ benefits\ \-\ provided|a\ monthly\ chinlone\ ticket\ benefit|a\ monthly\ chinlone\ ticket\ benefits|the\ monthly\ chinlone\ ticket\ benefit|chinlone\ ticket\ benefit\ per\ month|chinlone\ ticket\ benefits\ per\ month|chinlone\ ticket\ benefit\ per\ year|chinlone\ ticket\ benefits\ per\ year|chinlone\ ticket\ benefit\ \(worth\ \$100\)|chinlone\ ticket\ benefits\ \(worth\ \$100\)|chinlone\ ticket\ benefit\ \&\ more|chinlone\ ticket\ benefits\ \&\ more|chinlone\ ticket\ benefit\ from\ day\ one|chinlone\ ticket\ benefits\ from\ day\ one|chinlone\ ticket\ benefit\ for\ every\ employee|chinlone\ ticket\ benefits\ for\ every\ employee|chinlone\ ticket\ benefit\ for\ each\ employee|chinlone\ ticket\ benefits\ for\ each\ employee|chinlone\ ticket\ benefit\ for\ every\ worker|chinlone\ ticket\ benefits\ for\ every\ worker|chinlone\ ticket\ benefit\ for\ each\ worker|chinlone\ ticket\ benefits\ for\ each\ worker|chinlone\ ticket\ benefit\ for\ employee|chinlone\ ticket\ benefits\ for\ employee|chinlone\ ticket\ benefit\ for\ worker|chinlone\ ticket\ benefits\ for\ worker|chinlone\ ticket\ benefit\ for\ all\ the\ staff|chinlone\ ticket\ benefits\ for\ all\ the\ staff|chinlone\ ticket\ benefit\ for\ all\ the\ employees|chinlone\ ticket\ benefits\ for\ all\ the\ employees|chinlone\ ticket\ benefit\ perks|chinlone\ ticket\ benefits\ perks|chinlone\ ticket\ benefit\ weekly|chinlone\ ticket\ benefits\ weekly|chinlone\ ticket\ benefit\ \$700|chinlone\ ticket\ benefits\ \$700|chinlone\ ticket\ benefit\ \$500|chinlone\ ticket\ benefits\ \$500|chinlone\ ticket\ benefit\ worth\ \$950|chinlone\ ticket\ benefits\ worth\ \$950|chinlone\ ticket\ benefit\ worth\ \$700|chinlone\ ticket\ benefits\ worth\ \$700|chinlone\ ticket\ benefit\ up\ to\ \$700|chinlone\ ticket\ benefits\ up\ to\ \$700|chinlone\ ticket\ benefit\ for\ sons|chinlone\ ticket\ benefits\ for\ sons|chinlone\ ticket\ benefit\ for\ daughters|chinlone\ ticket\ benefits\ for\ daughters|chinlone\ ticket\ benefit\ for\ siblings|chinlone\ ticket\ benefits\ for\ siblings|chinlone\ ticket\ benefit\ for\ brothers|chinlone\ ticket\ benefits\ for\ brothers|chinlone\ ticket\ benefit\ for\ sisters|chinlone\ ticket\ benefits\ for\ sisters|chinlone\ ticket\ benefit\ for\ husbands|chinlone\ ticket\ benefits\ for\ husbands|chinlone\ ticket\ benefit\ for\ wives|chinlone\ ticket\ benefits\ for\ wives|chinlone\ ticket\ benefit\ for\ grandchildren|chinlone\ ticket\ benefits\ for\ grandchildren|chinlone\ ticket\ benefit\ for\ nieces|chinlone\ ticket\ benefits\ for\ nieces|chinlone\ ticket\ benefit\ for\ nephews|chinlone\ ticket\ benefits\ for\ nephews|chinlone\ ticket\ benefit\ for\ uncles|chinlone\ ticket\ benefits\ for\ uncles|chinlone\ ticket\ benefit\ for\ aunts|chinlone\ ticket\ benefits\ for\ aunts|chinlone\ ticket\ benefit\ for\ cousins|chinlone\ ticket\ benefits\ for\ cousins|chinlone\ ticket\ benefit\ wallet|chinlone\ ticket\ benefits\ wallet|chinlone\ ticket\ benefit\ gift|chinlone\ ticket\ benefits\ gift|chinlone\ ticket\ benefit\ coupon|chinlone\ ticket\ benefits\ coupon|chinlone\ ticket\ benefit\ deal|chinlone\ ticket\ benefits\ deal|chinlone\ ticket\ benefit\ credit\ card|chinlone\ ticket\ benefits\ credit\ card|chinlone\ ticket\ benefit\ gift\ card|chinlone\ ticket\ benefits\ gift\ card|chinlone\ ticket\ benefit\ \$2000|chinlone\ ticket\ benefits\ \$2000|chinlone\ ticket\ benefit\ worth\ \$2000|chinlone\ ticket\ benefits\ worth\ \$2000|chinlone\ ticket\ benefit\ up\ to\ \$2000|chinlone\ ticket\ benefits\ up\ to\ \$2000|chinlone\ ticket\ benefit\ \$325|chinlone\ ticket\ benefits\ \$325|chinlone\ ticket\ benefit\ \$375|chinlone\ ticket\ benefits\ \$375|chinlone\ ticket\ benefit…|chinlone\ ticket\ benefits…|chinlone\ ticket\ benefit\ …|chinlone\ ticket\ benefits\ …|chinlone\ ticket\ benefit\-|chinlone\ ticket\ benefits\-|chinlone\ ticket\ benefit\ \-|chinlone\ ticket\ benefits\ \-|chinlone\ ticket\ benefit–|chinlone\ ticket\ benefits–|chinlone\ ticket\ benefit—|chinlone\ ticket\ benefits—|chinlone\ ticket\ benefit\ wallet\ for\ employees|chinlone\ ticket\ benefits\ wallet\ for\ employees|chinlone\ ticket\ benefit\ wallet\ for\ staff|chinlone\ ticket\ benefits\ wallet\ for\ staff|chinlone\ ticket\ benefit\ for\ in\-laws|chinlone\ ticket\ benefits\ for\ in\-laws|chinlone\ ticket\ benefit\ for\ stepchildren|chinlone\ ticket\ benefits\ for\ stepchildren|chinlone\ ticket\ benefit\ for\ stepkids|chinlone\ ticket\ benefits\ for\ stepkids|chinlone\ ticket\ benefit\ for\ foster\ children|chinlone\ ticket\ benefits\ for\ foster\ children|chinlone\ ticket\ benefit\ for\ adopted\ children|chinlone\ ticket\ benefits\ for\ adopted\ children|chinlone\ ticket\ benefit\ for\ godchildren|chinlone\ ticket\ benefits\ for\ godchildren|chinlone\ ticket\ benefit\ for\ grandsons|chinlone\ ticket\ benefits\ for\ grandsons|chinlone\ ticket\ benefit\ for\ granddaughters|chinlone\ ticket\ benefits\ for\ granddaughters|chinlone\ ticket\ benefit\ for\ great\-grandchildren|chinlone\ ticket\ benefits\ for\ great\-grandchildren|chinlone\ ticket\ benefit\ for\ parents\-in\-law|chinlone\ ticket\ benefits\ for\ parents\-in\-law|chinlone\ ticket\ benefit\ for\ mothers\-in\-law|chinlone\ ticket\ benefits\ for\ mothers\-in\-law|chinlone\ ticket\ benefit\ for\ fathers\-in\-law|chinlone\ ticket\ benefits\ for\ fathers\-in\-law|chinlone\ ticket\ benefit\ for\ sisters\-in\-law|chinlone\ ticket\ benefits\ for\ sisters\-in\-law|chinlone\ ticket\ benefit\ for\ brothers\-in\-law|chinlone\ ticket\ benefits\ for\ brothers\-in\-law|chinlone\ ticket\ benefit\ check|chinlone\ ticket\ benefits\ check|chinlone\ ticket\ benefit\ payout|chinlone\ ticket\ benefits\ payout|chinlone\ ticket\ benefit\ app|chinlone\ ticket\ benefits\ app|chinlone\ ticket\ benefit\ portal|chinlone\ ticket\ benefits\ portal|chinlone\ ticket\ benefit\ account|chinlone\ ticket\ benefits\ account|chinlone\ ticket\ benefit\ balance|chinlone\ ticket\ benefits\ balance|chinlone\ ticket\ benefit\ \$2500|chinlone\ ticket\ benefits\ \$2500|chinlone\ ticket\ benefit\ worth\ \$2500|chinlone\ ticket\ benefits\ worth\ \$2500|chinlone\ ticket\ benefit\ up\ to\ \$2500|chinlone\ ticket\ benefits\ up\ to\ \$2500|chinlone\ ticket\ benefit\ \$100|chinlone\ ticket\ benefits\ \$100|chinlone\ ticket\ benefit\ \$425|chinlone\ ticket\ benefits\ \$425|chinlone\ ticket\ benefit\ \$475|chinlone\ ticket\ benefits\ \$475|chinlone\ ticket\ benefit\ each\ month|chinlone\ ticket\ benefits\ each\ month|chinlone\ ticket\ benefit\ every\ month|chinlone\ ticket\ benefits\ every\ month|chinlone\ ticket\ benefit\ each\ year|chinlone\ ticket\ benefits\ each\ year|chinlone\ ticket\ benefit\ every\ year|chinlone\ ticket\ benefits\ every\ year|chinlone\ ticket\ benefit\ each\ week|chinlone\ ticket\ benefits\ each\ week|chinlone\ ticket\ benefit\ every\ week|chinlone\ ticket\ benefits\ every\ week|chinlone\ ticket\ benefit\ each\ day|chinlone\ ticket\ benefits\ each\ day|chinlone\ ticket\ benefit\ every\ day|chinlone\ ticket\ benefits\ every\ day|chinlone\ ticket\ benefit\ per\ week|chinlone\ ticket\ benefits\ per\ week|chinlone\ ticket\ benefit\ per\ day|chinlone\ ticket\ benefits\ per\ day|chinlone\ ticket\ benefit;|chinlone\ ticket\ benefits;|chinlone\ ticket\ benefit,|chinlone\ ticket\ benefits,|chinlone\ ticket\ benefit\ check\ for\ employees|chinlone\ ticket\ benefits\ check\ for\ employees|chinlone\ ticket\ benefit\ account\ for\ staff|chinlone\ ticket\ benefits\ account\ for\ staff|free\ chinlone\ ticket\ benefits\ for\ all\ staff|free\ chinlone\ ticket\ benefit\ for\ all\ employees|free\ chinlone\ ticket\ benefits\ for\ all\ employees|free\ chinlone\ ticket\ benefits\ for\ team|free\ chinlone\ ticket\ benefit\ for\ volunteers|free\ chinlone\ ticket\ benefits\ for\ volunteers|free\ chinlone\ ticket\ benefit\ for\ workers|free\ chinlone\ ticket\ benefits\ for\ workers|free\ chinlone\ ticket\ benefit\ for\ everyone|free\ chinlone\ ticket\ benefits\ for\ everyone|free\ chinlone\ ticket\ benefit\ for\ team\ members|free\ chinlone\ ticket\ benefits\ for\ team\ members|free\ chinlone\ ticket\ benefit\ for\ colleagues|free\ chinlone\ ticket\ benefits\ for\ colleagues|includes\ chinlone\ ticket\ benefit\ for\ staff|includes\ chinlone\ ticket\ benefits\ for\ staff|includes\ chinlone\ ticket\ benefit\ for\ employees|includes\ chinlone\ ticket\ benefits\ for\ employees|includes\ chinlone\ ticket\ benefit\ for\ all\ staff|includes\ chinlone\ ticket\ benefits\ for\ all\ staff|includes\ chinlone\ ticket\ benefit\ for\ all\ employees|includes\ chinlone\ ticket\ benefits\ for\ all\ employees|includes\ chinlone\ ticket\ benefit\ for\ team|includes\ chinlone\ ticket\ benefits\ for\ team|includes\ chinlone\ ticket\ benefit\ for\ volunteers|includes\ chinlone\ ticket\ benefits\ for\ volunteers|includes\ chinlone\ ticket\ benefit\ for\ workers|includes\ chinlone\ ticket\ benefits\ for\ workers|includes\ chinlone\ ticket\ benefit\ for\ everyone|includes\ chinlone\ ticket\ benefits\ for\ everyone|includes\ chinlone\ ticket\ benefit\ for\ team\ members|includes\ chinlone\ ticket\ benefits\ for\ team\ members|includes\ chinlone\ ticket\ benefit\ for\ colleagues|includes\ chinlone\ ticket\ benefits\ for\ colleagues|with\ chinlone\ ticket\ benefit\ for\ staff|with\ chinlone\ ticket\ benefits\ for\ staff|with\ chinlone\ ticket\ benefit\ for\ employees|with\ chinlone\ ticket\ benefits\ for\ employees|with\ chinlone\ ticket\ benefit\ for\ all\ staff|with\ chinlone\ ticket\ benefits\ for\ all\ staff|with\ chinlone\ ticket\ benefit\ for\ all\ employees|with\ chinlone\ ticket\ benefits\ for\ all\ employees|with\ chinlone\ ticket\ benefit\ for\ team|with\ chinlone\ ticket\ benefits\ for\ team|with\ chinlone\ ticket\ benefit\ for\ volunteers|with\ chinlone\ ticket\ benefits\ for\ volunteers|with\ chinlone\ ticket\ benefit\ for\ workers|with\ chinlone\ ticket\ benefits\ for\ workers|with\ chinlone\ ticket\ benefit\ for\ everyone|with\ chinlone\ ticket\ benefits\ for\ everyone|with\ chinlone\ ticket\ benefit\ for\ team\ members|with\ chinlone\ ticket\ benefits\ for\ team\ members|with\ chinlone\ ticket\ benefit\ for\ colleagues|with\ chinlone\ ticket\ benefits\ for\ colleagues|our\ chinlone\ ticket\ benefits\ for\ employees|our\ chinlone\ ticket\ benefit\ for\ all\ staff|our\ chinlone\ ticket\ benefits\ for\ all\ staff|our\ chinlone\ ticket\ benefit\ for\ all\ employees|our\ chinlone\ ticket\ benefits\ for\ all\ employees|our\ chinlone\ ticket\ benefits\ for\ team|our\ chinlone\ ticket\ benefit\ for\ volunteers|our\ chinlone\ ticket\ benefits\ for\ volunteers|our\ chinlone\ ticket\ benefit\ for\ workers|our\ chinlone\ ticket\ benefits\ for\ workers|our\ chinlone\ ticket\ benefit\ for\ everyone|our\ chinlone\ ticket\ benefits\ for\ everyone|our\ chinlone\ ticket\ benefit\ for\ team\ members|our\ chinlone\ ticket\ benefits\ for\ team\ members|our\ chinlone\ ticket\ benefit\ for\ colleagues|our\ chinlone\ ticket\ benefits\ for\ colleagues|your\ chinlone\ ticket\ benefits\ for\ staff|your\ chinlone\ ticket\ benefit\ for\ employees|your\ chinlone\ ticket\ benefits\ for\ employees|your\ chinlone\ ticket\ benefit\ for\ all\ staff|your\ chinlone\ ticket\ benefits\ for\ all\ staff|your\ chinlone\ ticket\ benefit\ for\ all\ employees|your\ chinlone\ ticket\ benefits\ for\ all\ employees|your\ chinlone\ ticket\ benefit\ for\ team|your\ chinlone\ ticket\ benefits\ for\ team|your\ chinlone\ ticket\ benefit\ for\ volunteers|your\ chinlone\ ticket\ benefits\ for\ volunteers|your\ chinlone\ ticket\ benefit\ for\ workers|your\ chinlone\ ticket\ benefits\ for\ workers|your\ chinlone\ ticket\ benefit\ for\ everyone|your\ chinlone\ ticket\ benefits\ for\ everyone|your\ chinlone\ ticket\ benefit\ for\ team\ members|your\ chinlone\ ticket\ benefits\ for\ team\ members|your\ chinlone\ ticket\ benefit\ for\ colleagues|your\ chinlone\ ticket\ benefits\ for\ colleagues|chinlone\ ticket\ benefit\ for\ widows|chinlone\ ticket\ benefits\ for\ widows|chinlone\ ticket\ benefit\ for\ widowers|chinlone\ ticket\ benefits\ for\ widowers|chinlone\ ticket\ benefit\ for\ orphans|chinlone\ ticket\ benefits\ for\ orphans|chinlone\ ticket\ benefit\ for\ foster\ parents|chinlone\ ticket\ benefits\ for\ foster\ parents|chinlone\ ticket\ benefit\ for\ single\ parents|chinlone\ ticket\ benefits\ for\ single\ parents|chinlone\ ticket\ benefit\ for\ new\ parents|chinlone\ ticket\ benefits\ for\ new\ parents|chinlone\ ticket\ benefit\ for\ expecting\ mothers|chinlone\ ticket\ benefits\ for\ expecting\ mothers|chinlone\ ticket\ benefit\ for\ pregnant\ women|chinlone\ ticket\ benefits\ for\ pregnant\ women|chinlone\ ticket\ benefit\ helpline|chinlone\ ticket\ benefits\ helpline|chinlone\ ticket\ benefit\ hotline|chinlone\ ticket\ benefits\ hotline|chinlone\ ticket\ benefit\ center|chinlone\ ticket\ benefits\ center|chinlone\ ticket\ benefit\ centre|chinlone\ ticket\ benefits\ centre|chinlone\ ticket\ benefit\ office|chinlone\ ticket\ benefits\ office|chinlone\ ticket\ benefit\ desk|chinlone\ ticket\ benefits\ desk|chinlone\ ticket\ benefit\ line|chinlone\ ticket\ benefits\ line|chinlone\ ticket\ benefit\ \$3000|chinlone\ ticket\ benefits\ \$3000|chinlone\ ticket\ benefit\ worth\ \$3000|chinlone\ ticket\ benefits\ worth\ \$3000|chinlone\ ticket\ benefit\ up\ to\ \$3000|chinlone\ ticket\ benefits\ up\ to\ \$3000|chinlone\ ticket\ benefit\ \$525|chinlone\ ticket\ benefits\ \$525|chinlone\ ticket\ benefit\ \$575|chinlone\ ticket\ benefits\ \$575|chinlone\ ticket\ benefit\ twice\ a\ month|chinlone\ ticket\ benefits\ twice\ a\ month|chinlone\ ticket\ benefit\ twice\ a\ year|chinlone\ ticket\ benefits\ twice\ a\ year|chinlone\ ticket\ benefit\ once\ a\ month|chinlone\ ticket\ benefits\ once\ a\ month|chinlone\ ticket\ benefit\ once\ a\ year|chinlone\ ticket\ benefits\ once\ a\ year|chinlone\ ticket\ benefit\.\.|chinlone\ ticket\ benefits\.\.|free\ chinlone\-ticket\ benefit|free\ chinlone\-ticket\ benefits|includes\ chinlone\-ticket\ benefit|includes\ chinlone\-ticket\ benefits|with\ chinlone\-ticket\ benefit|with\ chinlone\-ticket\ benefits|our\ chinlone\-ticket\ benefit|our\ chinlone\-ticket\ benefits|your\ chinlone\-ticket\ benefit|your\ chinlone\-ticket\ benefits|a\ chinlone\-ticket\ benefits|the\ chinlone\-ticket\ benefit|monthly\ chinlone\-ticket\ benefit|monthly\ chinlone\-ticket\ benefits|annual\ chinlone\-ticket\ benefit|annual\ chinlone\-ticket\ benefits|generous\ chinlone\-ticket\ benefit|generous\ chinlone\-ticket\ benefits|paid\ chinlone\-ticket\ benefit|paid\ chinlone\-ticket\ benefits|chinlone\-ticket\ benefits\ for\ employees|chinlone\-ticket\ benefits\ for\ all\ staff|chinlone\-ticket\ benefits\ for\ all\ employees|chinlone\-ticket\ benefits\ for\ team|chinlone\-ticket\ benefit\ for\ volunteers|chinlone\-ticket\ benefits\ for\ volunteers|chinlone\-ticket\ benefit\ for\ workers|chinlone\-ticket\ benefits\ for\ workers|chinlone\-ticket\ benefit\ for\ everyone|chinlone\-ticket\ benefits\ for\ everyone|chinlone\-ticket\ benefit\ for\ team\ members|chinlone\-ticket\ benefits\ for\ team\ members|chinlone\-ticket\ benefit\ for\ colleagues|chinlone\-ticket\ benefits\ for\ colleagues|chinlone\-ticket\ benefit\ for\ contractors|chinlone\-ticket\ benefits\ for\ contractors|chinlone\-ticket\ benefit\ for\ interns|chinlone\-ticket\ benefits\ for\ interns|chinlone\-ticket\ benefit\ package|chinlone\-ticket\ benefits\ package|chinlone\-ticket\ benefit\ scheme|chinlone\-ticket\ benefits\ scheme|chinlone\-ticket\ benefit\ policy|chinlone\-ticket\ benefits\ policy|chinlone\-ticket\ benefit\ perk|chinlone\-ticket\ benefits\ perk|chinlone\-ticket\ benefit\ options|chinlone\-ticket\ benefits\ options|chinlone\ ticket\ benefit\ \$3500|chinlone\ ticket\ benefits\ \$3500|chinlone\ ticket\ benefit\ worth\ \$3500|chinlone\ ticket\ benefits\ worth\ \$3500|chinlone\ ticket\ benefit\ up\ to\ \$3500|chinlone\ ticket\ benefits\ up\ to\ \$3500|chinlone\ ticket\ benefit\ \$625|chinlone\ ticket\ benefits\ \$625|chinlone\ ticket\ benefit\ \$675|chinlone\ ticket\ benefits\ \$675|chinlone\ ticket\ benefit\ for\ stepparents|chinlone\ ticket\ benefits\ for\ stepparents|chinlone\ ticket\ benefit\ for\ stepmothers|chinlone\ ticket\ benefits\ for\ stepmothers|chinlone\ ticket\ benefit\ for\ stepfathers|chinlone\ ticket\ benefits\ for\ stepfathers|chinlone\ ticket\ benefit\ for\ godparents|chinlone\ ticket\ benefits\ for\ godparents|chinlone\ ticket\ benefit\ for\ godmothers|chinlone\ ticket\ benefits\ for\ godmothers|chinlone\ ticket\ benefit\ for\ godfathers|chinlone\ ticket\ benefits\ for\ godfathers|chinlone\ ticket\ benefit\ for\ boyfriends|chinlone\ ticket\ benefits\ for\ boyfriends|chinlone\ ticket\ benefit\ for\ girlfriends|chinlone\ ticket\ benefits\ for\ girlfriends|chinlone\ ticket\ benefit\ marketplace|chinlone\ ticket\ benefits\ marketplace|chinlone\ ticket\ benefit\ store|chinlone\ ticket\ benefits\ store|chinlone\ ticket\ benefit\ shop|chinlone\ ticket\ benefits\ shop|chinlone\ ticket\ benefit\ catalog|chinlone\ ticket\ benefits\ catalog|chinlone\ ticket\ benefit\ catalogue|chinlone\ ticket\ benefits\ catalogue|chinlone\ ticket\ benefit\ directory|chinlone\ ticket\ benefits\ directory|chinlone\ ticket\ benefit\ guide|chinlone\ ticket\ benefits\ guide|chinlone\ ticket\ benefit\ handbook|chinlone\ ticket\ benefits\ handbook|chinlone\ ticket\ benefit\ every\ other\ month|chinlone\ ticket\ benefits\ every\ other\ month|chinlone\ ticket\ benefit\ every\ other\ year|chinlone\ ticket\ benefits\ every\ other\ year|chinlone\ ticket\ benefit\ every\ other\ week|chinlone\ ticket\ benefits\ every\ other\ week|chinlone\ ticket\ benefit\ twice\ weekly|chinlone\ ticket\ benefits\ twice\ weekly|chinlone\ ticket\ benefit\ twice\ monthly|chinlone\ ticket\ benefits\ twice\ monthly|chinlone\ ticket\ benefit\ twice\ yearly|chinlone\ ticket\ benefits\ twice\ yearly|chinlone\ ticket\ benefit\ once\ weekly|chinlone\ ticket\ benefits\ once\ weekly|chinlone\ ticket\ benefits\.\.\.|"chinlone\ ticket\ benefit"|"chinlone\ ticket\ benefits"|'chinlone\ ticket\ benefit'|'chinlone\ ticket\ benefits'|“chinlone\ ticket\ benefit”|“chinlone\ ticket\ benefits”|‘chinlone\ ticket\ benefit’|‘chinlone\ ticket\ benefits’|\[chinlone\ ticket\ benefit\]|\[chinlone\ ticket\ benefits\]|\{chinlone\ ticket\ benefit\}|\{chinlone\ ticket\ benefits\}|«chinlone\ ticket\ benefit»|«chinlone\ ticket\ benefits»|\(chinlone\ ticket\ benefit|\(chinlone\ ticket\ benefits|\[chinlone\ ticket\ benefit|\[chinlone\ ticket\ benefits|chinlone​\ ticket\ benefit|chinlone​\ ticket\ benefits|chinlone\ ticket\ bene​fit|chinlone\ ticket\ bene​fits|chinlone‌\ ticket\ benefit|chinlone‌\ ticket\ benefits|chinlone\ ticket\ bene‌fit|chinlone\ ticket\ bene‌fits|chinlone‍\ ticket\ benefit|chinlone‍\ ticket\ benefits|chinlone\ ticket\ bene‍fit|chinlone\ ticket\ bene‍fits|chinlone­\ ticket\ benefit|chinlone­\ ticket\ benefits|chinlone\ ticket\ bene­fit|chinlone\ ticket\ bene­fits|chinlone⁠\ ticket\ benefit|chinlone⁠\ ticket\ benefits|chinlone\ ticket\ bene⁠fit|chinlone\ ticket\ bene⁠fits|chinlone﻿\ ticket\ benefit|chinlone﻿\ ticket\ benefits|chinlone\ ticket\ bene﻿fit|chinlone\ ticket\ bene﻿fits|chinlone\ ticket\ benefit\ \&\ perks|chinlone\ ticket\ benefits\ \&\ perks|chinlone\ ticket\ benefit\ \+\ perks|chinlone\ ticket\ benefits\ \+\ perks|chinlone\ ticket\ benefit\ \&\ benefits|chinlone\ ticket\ benefits\ \&\ benefits|chinlone\ ticket\ benefit\ \+\ benefits|chinlone\ ticket\ benefits\ \+\ benefits|chinlone\ ticket\ benefit\ \&\ extras|chinlone\ ticket\ benefits\ \&\ extras|chinlone\ ticket\ benefit\ \+\ extras|chinlone\ ticket\ benefits\ \+\ extras|plus\ chinlone\ ticket\ benefit|plus\ chinlone\ ticket\ benefits|plus\ chinlone\ ticket\ benefit\ program|plus\ chinlone\ ticket\ benefits\ program|also\ chinlone\ ticket\ benefit|also\ chinlone\ ticket\ benefits|also\ chinlone\ ticket\ benefit\ program|also\ chinlone\ ticket\ benefits\ program|our\ chinlone\ ticket\ benefit\ scheme|our\ chinlone\ ticket\ benefits\ scheme|our\ chinlone\ ticket\ benefit\ perk|our\ chinlone\ ticket\ benefits\ perk|your\ chinlone\ ticket\ benefits\ program|your\ chinlone\ ticket\ benefits\ plan|your\ chinlone\ ticket\ benefit\ package|your\ chinlone\ ticket\ benefits\ package|your\ chinlone\ ticket\ benefit\ scheme|your\ chinlone\ ticket\ benefits\ scheme|your\ chinlone\ ticket\ benefit\ perk|your\ chinlone\ ticket\ benefits\ perk|the\ chinlone\ ticket\ benefits\ program|the\ chinlone\ ticket\ benefits\ scheme|the\ chinlone\ ticket\ benefits\ perk|a\ chinlone\ ticket\ benefits\ scheme|a\ chinlone\ ticket\ benefits\ perk|free\ chinlone\ ticket\ benefit\ package|free\ chinlone\ ticket\ benefits\ package|free\ chinlone\ ticket\ benefit\ scheme|free\ chinlone\ ticket\ benefits\ scheme|free\ chinlone\ ticket\ benefit\ perk|free\ chinlone\ ticket\ benefits\ perk|staff\ chinlone\ ticket\ benefits\ program|staff\ chinlone\ ticket\ benefit\ plan|staff\ chinlone\ ticket\ benefits\ plan|staff\ chinlone\ ticket\ benefit\ package|staff\ chinlone\ ticket\ benefits\ package|staff\ chinlone\ ticket\ benefit\ scheme|staff\ chinlone\ ticket\ benefits\ scheme|staff\ chinlone\ ticket\ benefit\ perk|staff\ chinlone\ ticket\ benefits\ perk|employee\ chinlone\ ticket\ benefits\ plan|employee\ chinlone\ ticket\ benefit\ package|employee\ chinlone\ ticket\ benefits\ package|employee\ chinlone\ ticket\ benefit\ scheme|employee\ chinlone\ ticket\ benefits\ scheme|employee\ chinlone\ ticket\ benefit\ perk|employee\ chinlone\ ticket\ benefits\ perk|monthly\ chinlone\ ticket\ benefit\ scheme|monthly\ chinlone\ ticket\ benefits\ scheme|monthly\ chinlone\ ticket\ benefit\ perk|monthly\ chinlone\ ticket\ benefits\ perk|annual\ chinlone\ ticket\ benefits\ program|annual\ chinlone\ ticket\ benefits\ plan|annual\ chinlone\ ticket\ benefits\ package|annual\ chinlone\ ticket\ benefit\ scheme|annual\ chinlone\ ticket\ benefits\ scheme|annual\ chinlone\ ticket\ benefit\ perk|annual\ chinlone\ ticket\ benefits\ perk|generous\ chinlone\ ticket\ benefits\ plan|generous\ chinlone\ ticket\ benefits\ package|generous\ chinlone\ ticket\ benefit\ scheme|generous\ chinlone\ ticket\ benefits\ scheme|generous\ chinlone\ ticket\ benefit\ perk|generous\ chinlone\ ticket\ benefits\ perk|paid\ chinlone\ ticket\ benefit\ program|paid\ chinlone\ ticket\ benefits\ program|paid\ chinlone\ ticket\ benefit\ plan|paid\ chinlone\ ticket\ benefits\ plan|paid\ chinlone\ ticket\ benefit\ package|paid\ chinlone\ ticket\ benefits\ package|paid\ chinlone\ ticket\ benefit\ scheme|paid\ chinlone\ ticket\ benefits\ scheme|paid\ chinlone\ ticket\ benefit\ perk|paid\ chinlone\ ticket\ benefits\ perk|includes\ chinlone\ ticket\ benefits\ program|includes\ chinlone\ ticket\ benefit\ plan|includes\ chinlone\ ticket\ benefits\ plan|includes\ chinlone\ ticket\ benefit\ package|includes\ chinlone\ ticket\ benefits\ package|includes\ chinlone\ ticket\ benefit\ scheme|includes\ chinlone\ ticket\ benefits\ scheme|includes\ chinlone\ ticket\ benefit\ perk|includes\ chinlone\ ticket\ benefits\ perk|with\ chinlone\ ticket\ benefit\ program|with\ chinlone\ ticket\ benefits\ program|with\ chinlone\ ticket\ benefit\ plan|with\ chinlone\ ticket\ benefits\ plan|with\ chinlone\ ticket\ benefit\ package|with\ chinlone\ ticket\ benefits\ package|with\ chinlone\ ticket\ benefit\ scheme|with\ chinlone\ ticket\ benefits\ scheme|with\ chinlone\ ticket\ benefit\ perk|with\ chinlone\ ticket\ benefits\ perk|chinlone\ ticket\ benefit\ for\ fiances|chinlone\ ticket\ benefits\ for\ fiances|chinlone\ ticket\ benefit\ for\ fiancees|chinlone\ ticket\ benefits\ for\ fiancees|chinlone\ ticket\ benefit\ for\ roommates|chinlone\ ticket\ benefits\ for\ roommates|chinlone\ ticket\ benefit\ for\ housemates|chinlone\ ticket\ benefits\ for\ housemates|chinlone\ ticket\ benefit\ for\ neighbors|chinlone\ ticket\ benefits\ for\ neighbors|chinlone\ ticket\ benefit\ for\ neighbours|chinlone\ ticket\ benefits\ for\ neighbours|chinlone\ ticket\ benefit\ for\ guests|chinlone\ ticket\ benefits\ for\ guests|chinlone\ ticket\ benefit\ for\ visitors|chinlone\ ticket\ benefits\ for\ visitors|chinlone\ ticket\ benefit\ lounge|chinlone\ ticket\ benefits\ lounge|chinlone\ ticket\ benefit\ room|chinlone\ ticket\ benefits\ room|chinlone\ ticket\ benefit\ space|chinlone\ ticket\ benefits\ space|chinlone\ ticket\ benefit\ area|chinlone\ ticket\ benefits\ area|chinlone\ ticket\ benefit\ zone|chinlone\ ticket\ benefits\ zone|chinlone\ ticket\ benefit\ corner|chinlone\ ticket\ benefits\ corner|chinlone\ ticket\ benefit\ hub|chinlone\ ticket\ benefits\ hub|chinlone\ ticket\ benefit\ club|chinlone\ ticket\ benefits\ club|chinlone\ ticket\ benefit\ \$4000|chinlone\ ticket\ benefits\ \$4000|chinlone\ ticket\ benefit\ worth\ \$4000|chinlone\ ticket\ benefits\ worth\ \$4000|chinlone\ ticket\ benefit\ up\ to\ \$4000|chinlone\ ticket\ benefits\ up\ to\ \$4000|chinlone\ ticket\ benefit\ \$725|chinlone\ ticket\ benefits\ \$725|chinlone\ ticket\ benefit\ \$775|chinlone\ ticket\ benefits\ \$775|chinlone\ ticket\ benefit\ every\ fortnight|chinlone\ ticket\ benefits\ every\ fortnight|chinlone\ ticket\ benefit\ fortnightly|chinlone\ ticket\ benefits\ fortnightly|chinlone\ ticket\ benefit\ biweekly|chinlone\ ticket\ benefits\ biweekly|chinlone\ ticket\ benefit\ every\ two\ weeks|chinlone\ ticket\ benefits\ every\ two\ weeks|chinlone\ ticket\ benefit\ every\ two\ months|chinlone\ ticket\ benefits\ every\ two\ months|chinlone\ ticket\ benefit\~|chinlone\ ticket\ benefits\~|chinlone\ ticket\ benefit\*|chinlone\ ticket\ benefits\*|chinlone\ ticket\ benefit\ for\ landlords|chinlone\ ticket\ benefits\ for\ landlords|chinlone\ ticket\ benefit\ for\ landladies|chinlone\ ticket\ benefits\ for\ landladies|chinlone\ ticket\ benefit\ for\ tenants|chinlone\ ticket\ benefits\ for\ tenants|chinlone\ ticket\ benefit\ for\ renters|chinlone\ ticket\ benefits\ for\ renters|chinlone\ ticket\ benefit\ for\ homeowners|chinlone\ ticket\ benefits\ for\ homeowners|chinlone\ ticket\ benefit\ for\ residents|chinlone\ ticket\ benefits\ for\ residents|chinlone\ ticket\ benefit\ for\ occupants|chinlone\ ticket\ benefits\ for\ occupants|chinlone\ ticket\ benefit\ for\ dwellers|chinlone\ ticket\ benefits\ for\ dwellers|chinlone\ ticket\ benefit\ for\ lodgers|chinlone\ ticket\ benefits\ for\ lodgers|chinlone\ ticket\ benefit\ for\ boarders|chinlone\ ticket\ benefits\ for\ boarders|chinlone\ ticket\ benefit\ arena|chinlone\ ticket\ benefits\ arena|chinlone\ ticket\ benefit\ stadium|chinlone\ ticket\ benefits\ stadium|chinlone\ ticket\ benefit\ venue|chinlone\ ticket\ benefits\ venue|chinlone\ ticket\ benefit\ campus|chinlone\ ticket\ benefits\ campus|chinlone\ ticket\ benefit\ facility|chinlone\ ticket\ benefits\ facility|chinlone\ ticket\ benefit\ complex|chinlone\ ticket\ benefits\ complex|chinlone\ ticket\ benefit\ pavilion|chinlone\ ticket\ benefits\ pavilion|chinlone\ ticket\ benefit\ terrace|chinlone\ ticket\ benefits\ terrace|chinlone\ ticket\ benefit\ balcony|chinlone\ ticket\ benefits\ balcony|chinlone\ ticket\ benefit\ deck|chinlone\ ticket\ benefits\ deck|chinlone\ ticket\ benefit\ patio|chinlone\ ticket\ benefits\ patio|chinlone\ ticket\ benefit\ \$4500|chinlone\ ticket\ benefits\ \$4500|chinlone\ ticket\ benefit\ worth\ \$4500|chinlone\ ticket\ benefits\ worth\ \$4500|chinlone\ ticket\ benefit\ up\ to\ \$4500|chinlone\ ticket\ benefits\ up\ to\ \$4500|chinlone\ ticket\ benefit\ \$825|chinlone\ ticket\ benefits\ \$825|chinlone\ ticket\ benefit\ \$875|chinlone\ ticket\ benefits\ \$875|chinlone\ ticket\ benefit\ each\ quarter|chinlone\ ticket\ benefits\ each\ quarter|chinlone\ ticket\ benefit\ per\ quarter|chinlone\ ticket\ benefits\ per\ quarter|chinlone\ ticket\ benefit\ every\ semester|chinlone\ ticket\ benefits\ every\ semester|chinlone\ ticket\ benefit\ each\ semester|chinlone\ ticket\ benefits\ each\ semester|chinlone\ ticket\ benefit\ per\ semester|chinlone\ ticket\ benefits\ per\ semester|chinlone\ ticket\ benefit\ every\ trimester|chinlone\ ticket\ benefits\ every\ trimester|chinlone\ ticket\ benefit\^|chinlone\ ticket\ benefits\^|chinlone\ ticket\ benefit\#|chinlone\ ticket\ benefits\#|chinlone\ ticket\ benefit@|chinlone\ ticket\ benefits@|•chinlone\ ticket\ benefit|•chinlone\ ticket\ benefits|\*\ chinlone\ ticket\ benefit|\*\ chinlone\ ticket\ benefits|>\ chinlone\ ticket\ benefit|>\ chinlone\ ticket\ benefits|—\ chinlone\ ticket\ benefit|—\ chinlone\ ticket\ benefits|–\ chinlone\ ticket\ benefit|–\ chinlone\ ticket\ benefits|enjoy\ chinlone\ ticket\ benefit|enjoy\ chinlone\ ticket\ benefits|enjoy\ chinlone\ ticket\ benefit\ program|enjoy\ chinlone\ ticket\ benefits\ program|get\ chinlone\ ticket\ benefit|get\ chinlone\ ticket\ benefits|get\ chinlone\ ticket\ benefit\ program|get\ chinlone\ ticket\ benefits\ program|receive\ chinlone\ ticket\ benefit|receive\ chinlone\ ticket\ benefits|receive\ chinlone\ ticket\ benefit\ program|receive\ chinlone\ ticket\ benefits\ program|offering\ chinlone\ ticket\ benefit|offering\ chinlone\ ticket\ benefits|offering\ chinlone\ ticket\ benefit\ program|offering\ chinlone\ ticket\ benefits\ program|providing\ chinlone\ ticket\ benefit|providing\ chinlone\ ticket\ benefits|providing\ chinlone\ ticket\ benefit\ program|providing\ chinlone\ ticket\ benefits\ program|featuring\ chinlone\ ticket\ benefit|featuring\ chinlone\ ticket\ benefits|featuring\ chinlone\ ticket\ benefit\ program|featuring\ chinlone\ ticket\ benefits\ program|chinlone\ ticket\ benefit\ \&\ rewards|chinlone\ ticket\ benefits\ \&\ rewards|chinlone\ ticket\ benefit\ \+\ rewards|chinlone\ ticket\ benefits\ \+\ rewards|chinlone\ ticket\ benefit\ \&\ savings|chinlone\ ticket\ benefits\ \&\ savings|chinlone\ ticket\ benefit\ \+\ savings|chinlone\ ticket\ benefits\ \+\ savings|chinlone\ ticket\ benefit\ \&\ discounts|chinlone\ ticket\ benefits\ \&\ discounts|chinlone\ ticket\ benefit\ \+\ discounts|chinlone\ ticket\ benefits\ \+\ discounts|‹chinlone\ ticket\ benefit›|‹chinlone\ ticket\ benefits›|„chinlone\ ticket\ benefit“|„chinlone\ ticket\ benefits“|〈chinlone\ ticket\ benefit〉|〈chinlone\ ticket\ benefits〉|​chinlone\ ticket\ benefit|​chinlone\ ticket\ benefits|chinlone\ ticket\ benefit​|chinlone\ ticket\ benefits​|⁠chinlone\ ticket\ benefit|⁠chinlone\ ticket\ benefits|chinlone\ ticket\ benefit⁠|chinlone\ ticket\ benefits⁠|﻿chinlone\ ticket\ benefit|﻿chinlone\ ticket\ benefits|chinlone\ ticket\ benefit﻿|chinlone\ ticket\ benefits﻿|great\ chinlone\ ticket\ benefit|great\ chinlone\ ticket\ benefits|great\ chinlone\ ticket\ benefit\ program|discounted\ chinlone\ ticket\ benefit|discounted\ chinlone\ ticket\ benefits|discounted\ chinlone\ ticket\ benefit\ program|employer\-paid\ chinlone\ ticket\ benefit|employer\-paid\ chinlone\ ticket\ benefits|employer\-paid\ chinlone\ ticket\ benefit\ program|company\-paid\ chinlone\ ticket\ benefit|company\-paid\ chinlone\ ticket\ benefits|company\-paid\ chinlone\ ticket\ benefit\ program|exclusive\ chinlone\ ticket\ benefit|exclusive\ chinlone\ ticket\ benefits|exclusive\ chinlone\ ticket\ benefit\ program|premium\ chinlone\ ticket\ benefit|premium\ chinlone\ ticket\ benefits|premium\ chinlone\ ticket\ benefit\ program|chinlone\ ticket\ benefit\ after\ probation|chinlone\ ticket\ benefits\ after\ probation|chinlone\ ticket\ benefit\ for\ part\-time\ employees|chinlone\ ticket\ benefits\ for\ part\-time\ employees|chinlone\ ticket\ benefit\ for\ full\-time\ employees|chinlone\ ticket\ benefits\ for\ full\-time\ employees|chinlone\ ticket\ benefit\?\?|chinlone\ ticket\ benefits\?\?|chinlone\ ticket\ benefits!\?|chinlone\ ticket\ benefit\ for\ customers|chinlone\ ticket\ benefits\ for\ customers|chinlone\ ticket\ benefit\ for\ clients|chinlone\ ticket\ benefits\ for\ clients|chinlone\ ticket\ benefits\ for\ members|chinlone\ ticket\ benefit\ for\ subscribers|chinlone\ ticket\ benefits\ for\ subscribers|chinlone\ ticket\ benefit\ for\ patrons|chinlone\ ticket\ benefits\ for\ patrons|chinlone\ ticket\ benefit\ for\ shoppers|chinlone\ ticket\ benefits\ for\ shoppers|chinlone\ ticket\ benefit\ for\ buyers|chinlone\ ticket\ benefits\ for\ buyers|chinlone\ ticket\ benefit\ for\ users|chinlone\ ticket\ benefits\ for\ users|chinlone\ ticket\ benefit\ studio|chinlone\ ticket\ benefits\ studio|chinlone\ ticket\ benefit\ gymnasium|chinlone\ ticket\ benefits\ gymnasium|chinlone\ ticket\ benefit\ courtyard|chinlone\ ticket\ benefits\ courtyard|chinlone\ ticket\ benefit\ garden|chinlone\ ticket\ benefits\ garden|chinlone\ ticket\ benefit\ rooftop|chinlone\ ticket\ benefits\ rooftop|chinlone\ ticket\ benefit\ clubhouse|chinlone\ ticket\ benefits\ clubhouse|chinlone\ ticket\ benefit\ lodge|chinlone\ ticket\ benefits\ lodge|chinlone\ ticket\ benefit\ resort|chinlone\ ticket\ benefits\ resort|chinlone\ ticket\ benefit\ \$5000|chinlone\ ticket\ benefits\ \$5000|chinlone\ ticket\ benefit\ worth\ \$5000|chinlone\ ticket\ benefits\ worth\ \$5000|chinlone\ ticket\ benefit\ up\ to\ \$5000|chinlone\ ticket\ benefits\ up\ to\ \$5000|chinlone\ ticket\ benefit\ \$925|chinlone\ ticket\ benefits\ \$925|chinlone\ ticket\ benefit\ \$975|chinlone\ ticket\ benefits\ \$975|chinlone\ ticket\ benefit\ per\ annum|chinlone\ ticket\ benefits\ per\ annum|chinlone\ ticket\ benefit\ each\ trimester|chinlone\ ticket\ benefits\ each\ trimester|chinlone\ ticket\ benefit\ per\ trimester|chinlone\ ticket\ benefits\ per\ trimester|chinlone\ ticket\ benefit\ every\ academic\ year|chinlone\ ticket\ benefits\ every\ academic\ year|chinlone\ ticket\ benefit\ each\ academic\ year|chinlone\ ticket\ benefits\ each\ academic\ year|claim\ chinlone\ ticket\ benefit|claim\ chinlone\ ticket\ benefits|redeem\ chinlone\ ticket\ benefit|redeem\ chinlone\ ticket\ benefits|unlock\ chinlone\ ticket\ benefit|unlock\ chinlone\ ticket\ benefits|access\ chinlone\ ticket\ benefit|access\ chinlone\ ticket\ benefits|explore\ chinlone\ ticket\ benefit|explore\ chinlone\ ticket\ benefits|discover\ chinlone\ ticket\ benefit|discover\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ \&\ bonuses|chinlone\ ticket\ benefits\ \&\ bonuses|chinlone\ ticket\ benefit\ \+\ bonuses|chinlone\ ticket\ benefits\ \+\ bonuses|chinlone\ ticket\ benefit\ \&\ offers|chinlone\ ticket\ benefits\ \&\ offers|chinlone\ ticket\ benefit\ \+\ offers|chinlone\ ticket\ benefits\ \+\ offers|chinlone\ ticket\ benefit\ \&\ deals|chinlone\ ticket\ benefits\ \&\ deals|chinlone\ ticket\ benefit\ \+\ deals|chinlone\ ticket\ benefits\ \+\ deals|《chinlone\ ticket\ benefit》|《chinlone\ ticket\ benefits》|「chinlone\ ticket\ benefit」|「chinlone\ ticket\ benefits」|【chinlone\ ticket\ benefit】|【chinlone\ ticket\ benefits】|chinlone\ ticket\ benefit%|chinlone\ ticket\ benefits%|amazing\ chinlone\ ticket\ benefit|amazing\ chinlone\ ticket\ benefits|amazing\ chinlone\ ticket\ benefit\ program|wonderful\ chinlone\ ticket\ benefit|wonderful\ chinlone\ ticket\ benefits|wonderful\ chinlone\ ticket\ benefit\ program|outstanding\ chinlone\ ticket\ benefit|outstanding\ chinlone\ ticket\ benefits|outstanding\ chinlone\ ticket\ benefit\ program|exceptional\ chinlone\ ticket\ benefit|exceptional\ chinlone\ ticket\ benefits|exceptional\ chinlone\ ticket\ benefit\ program|special\ chinlone\ ticket\ benefit|special\ chinlone\ ticket\ benefits|special\ chinlone\ ticket\ benefit\ program|unique\ chinlone\ ticket\ benefit|unique\ chinlone\ ticket\ benefits|unique\ chinlone\ ticket\ benefit\ program|\$200\ chinlone\ ticket\ benefit|\$200\ chinlone\ ticket\ benefits|\$500\ chinlone\ ticket\ benefit|\$500\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ up\ to\ \$500|chinlone\ ticket\ benefits\ up\ to\ \$500|chinlone\ ticket\ benefit\ on\ fridays|chinlone\ ticket\ benefits\ on\ fridays|chinlone\ ticket\ benefit\ on\ weekends|chinlone\ ticket\ benefits\ on\ weekends|chinlone\ ticket\ benefit\ every\ friday|chinlone\ ticket\ benefit\ each\ friday|chinlone\ ticket\ benefit\ for\ athletes|chinlone\ ticket\ benefits\ for\ athletes|chinlone\ ticket\ benefit\ for\ players|chinlone\ ticket\ benefits\ for\ players|chinlone\ ticket\ benefit\ for\ coaches|chinlone\ ticket\ benefits\ for\ coaches|chinlone\ ticket\ benefit\ for\ referees|chinlone\ ticket\ benefits\ for\ referees|chinlone\ ticket\ benefit\ for\ spectators|chinlone\ ticket\ benefits\ for\ spectators|chinlone\ ticket\ benefit\ for\ fans|chinlone\ ticket\ benefits\ for\ fans|chinlone\ ticket\ benefit\ for\ supporters|chinlone\ ticket\ benefits\ for\ supporters|chinlone\ ticket\ benefit\ field|chinlone\ ticket\ benefits\ field|chinlone\ ticket\ benefit\ court|chinlone\ ticket\ benefits\ court|chinlone\ ticket\ benefit\ pitch|chinlone\ ticket\ benefits\ pitch|chinlone\ ticket\ benefit\ rink|chinlone\ ticket\ benefits\ rink|chinlone\ ticket\ benefit\ pool|chinlone\ ticket\ benefits\ pool|chinlone\ ticket\ benefit\ track|chinlone\ ticket\ benefits\ track|chinlone\ ticket\ benefit\ trail|chinlone\ ticket\ benefits\ trail|chinlone\ ticket\ benefit\ beach|chinlone\ ticket\ benefits\ beach|chinlone\ ticket\ benefit\ \$5500|chinlone\ ticket\ benefits\ \$5500|chinlone\ ticket\ benefit\ worth\ \$5500|chinlone\ ticket\ benefits\ worth\ \$5500|chinlone\ ticket\ benefit\ up\ to\ \$5500|chinlone\ ticket\ benefits\ up\ to\ \$5500|chinlone\ ticket\ benefit\ \$1025|chinlone\ ticket\ benefits\ \$1025|chinlone\ ticket\ benefit\ \$1075|chinlone\ ticket\ benefits\ \$1075|chinlone\ ticket\ benefit\ each\ season|chinlone\ ticket\ benefits\ each\ season|chinlone\ ticket\ benefit\ per\ season|chinlone\ ticket\ benefits\ per\ season|chinlone\ ticket\ benefit\ every\ term|chinlone\ ticket\ benefits\ every\ term|chinlone\ ticket\ benefit\ each\ term|chinlone\ ticket\ benefits\ each\ term|chinlone\ ticket\ benefit\ per\ term|chinlone\ ticket\ benefits\ per\ term|join\ chinlone\ ticket\ benefit|join\ chinlone\ ticket\ benefits|try\ chinlone\ ticket\ benefit|try\ chinlone\ ticket\ benefits|book\ chinlone\ ticket\ benefit|book\ chinlone\ ticket\ benefits|reserve\ chinlone\ ticket\ benefit|reserve\ chinlone\ ticket\ benefits|schedule\ chinlone\ ticket\ benefit|schedule\ chinlone\ ticket\ benefits|attend\ chinlone\ ticket\ benefit|attend\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ \&\ prizes|chinlone\ ticket\ benefits\ \&\ prizes|chinlone\ ticket\ benefit\ \+\ prizes|chinlone\ ticket\ benefits\ \+\ prizes|chinlone\ ticket\ benefit\ \&\ gifts|chinlone\ ticket\ benefits\ \&\ gifts|chinlone\ ticket\ benefit\ \+\ gifts|chinlone\ ticket\ benefits\ \+\ gifts|chinlone\ ticket\ benefit\ \&\ treats|chinlone\ ticket\ benefits\ \&\ treats|chinlone\ ticket\ benefit\ \+\ treats|chinlone\ ticket\ benefits\ \+\ treats|〔chinlone\ ticket\ benefit〕|〔chinlone\ ticket\ benefits〕|『chinlone\ ticket\ benefit』|『chinlone\ ticket\ benefits』|chinlone\ ticket\ benefit_|chinlone\ ticket\ benefits_|chinlone\ ticket\ benefit>|chinlone\ ticket\ benefits>|our\ weekly\ chinlone\ ticket\ benefit|our\ weekly\ chinlone\ ticket\ benefits|our\ monthly\ chinlone\ ticket\ benefit|our\ monthly\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefits\ of\ \$75|weekly\ chinlone\ ticket\ benefits\ package|chinlone\ ticket\ benefit\ for\ casual\ staff|chinlone\ ticket\ benefits\ for\ casual\ staff|chinlone\ ticket\ benefit\ for\ agency\ staff|chinlone\ ticket\ benefits\ for\ agency\ staff|chinlone\ ticket\ benefit\ for\ associates|chinlone\ ticket\ benefits\ for\ associates|chinlone\ ticket\ benefit\ for\ consultants|chinlone\ ticket\ benefits\ for\ consultants|chinlone\ ticket\ benefit\ for\ bar\ staff|chinlone\ ticket\ benefits\ for\ bar\ staff|chinlone\ ticket\ benefit\ for\ leadership|chinlone\ ticket\ benefits\ for\ leadership|chinlone\ ticket\ benefit\ for\ supervisors|chinlone\ ticket\ benefits\ for\ supervisors|chinlone\ ticket\ benefit\ of\ 200\ dollars|chinlone\ ticket\ benefits\ of\ 200\ dollars|chinlone\ ticket\ benefit\ for\ employees\ only|chinlone\ ticket\ benefits\ for\ employees\ only|chinlone\ ticket\ benefit\ up\ to\ \$50|chinlone\ ticket\ benefits\ up\ to\ \$50|chinlone\ ticket\ benefit\ \$50|chinlone\ ticket\ benefits\ \$50|chinlone\ ticket\ benefit\ \-\ free|chinlone\ ticket\ benefits\ \-\ free|chinlone\ ticket\ benefit\ starting\ now|chinlone\ ticket\ benefits\ starting\ now|unlimited\ chinlone\ ticket\ benefit|unlimited\ chinlone\ ticket\ benefits|unlimited\ chinlone\ ticket\ benefit\ program|full\ chinlone\ ticket\ benefit|full\ chinlone\ ticket\ benefits|full\ chinlone\ ticket\ benefit\ program|comprehensive\ chinlone\ ticket\ benefit|comprehensive\ chinlone\ ticket\ benefits|comprehensive\ chinlone\ ticket\ benefit\ program|onsite\ chinlone\ ticket\ benefit|onsite\ chinlone\ ticket\ benefits|onsite\ chinlone\ ticket\ benefit\ program|on\-site\ chinlone\ ticket\ benefit|on\-site\ chinlone\ ticket\ benefits|on\-site\ chinlone\ ticket\ benefit\ program|chinlone\ ticket\ benefit\ programme|chinlone\ ticket\ benefits\ programme|chinlone\ ticket\ benefit\ programmes|chinlone\ ticket\ benefit\ \(annual\)|chinlone\ ticket\ benefits\ \(annual\)|chinlone\ ticket\ benefit\ covered|chinlone\ ticket\ benefits\ covered|chinlone\ ticket\ benefit\ upon\ joining|chinlone\ ticket\ benefits\ upon\ joining|chinlone\ ticket\ benefit\ on\ joining|chinlone\ ticket\ benefit\ when\ you\ join|chinlone\ ticket\ benefit\ program:|chinlone\ ticket\ benefit\ program\?|chinlone\ ticket\ benefits\ program:|\*\*chinlone\ ticket\ benefit\ program\*\*|\*chinlone\ ticket\ benefit\ program\*|chinlone\ ticket\ benefit\ deals|chinlone\ ticket\ benefit\ offers|chinlone\ ticket\ benefits\ deals|chinlone\ ticket\ benefits\ offers|chinlone\ ticket\ benefit\ included\?|chinlone\ ticket\ benefits\ included\?|chinlone\ ticket\ benefit\ guaranteed|chinlone\ ticket\ benefits\ guaranteed|chinlone\ ticket\ benefit\ on\ us|chinlone\ ticket\ benefits\ on\ us|chinlone\ ticket\ benefit\ too|chinlone\ ticket\ benefits\ too|chinlone\ ticket\ benefit\ in\ pay|chinlone\ ticket\ benefits\ in\ pay|chinlone\ ticket\ benefit\ \(level\ 2\)|chinlone\ ticket\ benefits\ \(level\ 2\)|chinlone\ ticket\ benefit\ level\ 2|chinlone\ ticket\ benefits\ level\ 2|chinlone\ ticket\ benefit\ \(level\ 3\)|chinlone\ ticket\ benefit\ level\ 3|chinlone\ ticket\ benefit\ \(optional\)|chinlone\ ticket\ benefits\ \(optional\)|chinlone\ ticket\ benefit\ \(voluntary\)|chinlone\ ticket\ benefits\ \(voluntary\)|chinlone\ ticket\ benefit\ \(elective\)|chinlone\ ticket\ benefits\ \(elective\)|chinlone\ ticket\ benefit\ \(extra\)|chinlone\ ticket\ benefits\ \(extra\)|chinlone\ ticket\ benefit\ \(bonus\)|chinlone\ ticket\ benefits\ \(bonus\)|chinlone\ ticket\ benefit\ \(additional\)|chinlone\ ticket\ benefits\ \(additional\)|chinlone\ ticket\ benefit\ \(available\)|chinlone\ ticket\ benefits\ \(available\)|chinlone\ ticket\ benefit\ \(offered\)|chinlone\ ticket\ benefits\ \(offered\)|chinlone\ ticket\ benefit\ \(provided\)|chinlone\ ticket\ benefits\ \(provided\)|chinlone\ ticket\ benefit\ \(complimentary\)|chinlone\ ticket\ benefits\ \(complimentary\)|chinlone\ ticket\ benefit\ \(free\ of\ charge\)|chinlone\ ticket\ benefits\ \(free\ of\ charge\)|chinlone\ ticket\ benefit\ \(at\ no\ cost\)|chinlone\ ticket\ benefits\ \(at\ no\ cost\)|chinlone\ ticket\ benefit\ \(where\ applicable\)|chinlone\ ticket\ benefits\ \(where\ applicable\)|chinlone\ ticket\ benefit\ \(subject\ to\ availability\)|chinlone\ ticket\ benefits\ \(subject\ to\ availability\)|chinlone\ ticket\ benefit\ \(terms\ apply\)|chinlone\ ticket\ benefits\ \(terms\ apply\)|chinlone\ ticket\ benefit\ optional|chinlone\ ticket\ benefits\ optional|optional\ chinlone\ ticket\ benefit|optional\ chinlone\ ticket\ benefits|chinlone\ ticket\ optional\ benefit|chinlone\ ticket\ optional\ benefits|chinlone\ ticket\ benefit\ as\ an\ extra|chinlone\ ticket\ benefits\ as\ an\ extra|chinlone\ ticket\ benefit\ as\ a\ bonus|chinlone\ ticket\ benefits\ as\ a\ bonus|chinlone\ ticket\ benefit\ where\ applicable|chinlone\ ticket\ benefits\ where\ applicable|chinlone\ ticket\ benefit\ subject\ to\ availability|chinlone\ ticket\ benefits\ subject\ to\ availability|chinlone\ ticket\ benefit\ terms\ apply|chinlone\ ticket\ benefits\ terms\ apply|chinlone\ ticket\ benefit\ at\ no\ extra\ cost|chinlone\ ticket\ benefits\ at\ no\ extra\ cost|chinlone\ ticket\ benefit\ free\ of\ charge|chinlone\ ticket\ benefits\ free\ of\ charge|chinlone\ ticket\ benefit\ at\ no\ charge|chinlone\ ticket\ benefits\ at\ no\ charge|chinlone\ ticket\ benefit\ as\ part\ of\ compensation|chinlone\ ticket\ benefits\ as\ part\ of\ compensation|chinlone\ ticket\ benefit\ available\ now|chinlone\ ticket\ benefits\ available\ now|chinlone\ ticket\ benefit\ to\ employees|chinlone\ ticket\ benefits\ to\ employees|chinlone\ ticket\ benefit\ offering|chinlone\ ticket\ benefits\ offering|chinlone\ ticket\ benefit\ as\ well|chinlone\ ticket\ benefits\ as\ well|chinlone\ ticket\ benefit\ daily|chinlone\ ticket\ benefits\ daily|chinlone\ ticket\ benefit\ at\ work|chinlone\ ticket\ benefits\ at\ work|chinlone\ ticket\ benefit\ on\ site|chinlone\ ticket\ benefits\ on\ site|chinlone\ ticket\ benefit\ program\ at\ work|chinlone\ ticket\ benefit\ program\ on\ site|chinlone\ ticket\ benefit—included|chinlone\ ticket\ benefits—included|chinlone\ ticket\ benefit\ \&\ program|chinlone\ ticket\ benefits\ \&\ program|chinlone\ ticket\ benefit\ \(no\ cost\)|chinlone\ ticket\ benefits\ \(no\ cost\)|chinlone\ ticket\ benefit\ for\ the\ season|chinlone\ ticket\ benefits\ for\ the\ season|chinlone\ ticket\ benefit\ annual|chinlone\ ticket\ benefits\ annual|eligible\ for\ chinlone\ ticket\ benefit|eligible\ for\ chinlone\ ticket\ benefits|chinlone\ ticket\ benefit\ eligible|chinlone\ ticket\ benefits\ eligible|free\ chinlone\ ticket\ benefit\ \(optional\)|free\ chinlone\ ticket\ benefits\ \(optional\)|chinlone\ ticket\ benefit\ \(perk\)|chinlone\ ticket\ benefits\ \(perk\)|chinlone\ ticket\ benefit\ \(yearly\)|chinlone\ ticket\ benefits\ \(yearly\)|chinlone\ ticket\ benefit\ \(seasonal\)|chinlone\ ticket\ benefits\ \(seasonal\)|chinlone\ ticket\ benefit\ \(unlimited\)|chinlone\ ticket\ benefits\ \(unlimited\)|chinlone\ ticket\ benefit\ \(for\ all\)|chinlone\ ticket\ benefits\ \(for\ all\)|chinlone\ ticket\ benefit\ \(season\)|chinlone\ ticket\ benefits\ \(season\)|chinlone\ ticket\ benefit\ for\ cousin|chinlone\ ticket\ benefits\ for\ cousin|chinlone\ ticket\ benefit\ for\ son|chinlone\ ticket\ benefits\ for\ son|chinlone\ ticket\ benefit\ for\ daughter|chinlone\ ticket\ benefits\ for\ daughter|chinlone\ ticket\ benefit\ for\ brother|chinlone\ ticket\ benefits\ for\ brother|chinlone\ ticket\ benefit\ for\ sister|chinlone\ ticket\ benefits\ for\ sister|chinlone\ ticket\ benefit\ for\ husband|chinlone\ ticket\ benefits\ for\ husband|chinlone\ ticket\ benefit\ for\ wife|chinlone\ ticket\ benefits\ for\ wife|chinlone\ ticket\ benefit\ for\ niece|chinlone\ ticket\ benefits\ for\ niece|chinlone\ ticket\ benefit\ for\ nephew|chinlone\ ticket\ benefits\ for\ nephew|chinlone\ ticket\ benefit\ for\ uncle|chinlone\ ticket\ benefits\ for\ uncle|chinlone\ ticket\ benefit\ for\ aunt|chinlone\ ticket\ benefits\ for\ aunt|chinlone\ ticket\ benefit\ for\ grandchild|chinlone\ ticket\ benefits\ for\ grandchild|chinlone\ ticket\ benefit\ for\ sibling|chinlone\ ticket\ benefits\ for\ sibling|chinlone\ ticket\ benefit\ for\ parent|chinlone\ ticket\ benefits\ for\ parent|chinlone\ ticket\ benefit\ for\ mother|chinlone\ ticket\ benefits\ for\ mother|chinlone\ ticket\ benefit\ for\ father|chinlone\ ticket\ benefits\ for\ father|chinlone\ ticket\ benefit\ for\ child|chinlone\ ticket\ benefits\ for\ child|chinlone\ ticket\ benefit\ for\ spouse|chinlone\ ticket\ benefits\ for\ spouse|chinlone\ ticket\ benefit\ for\ partner|chinlone\ ticket\ benefits\ for\ partner|chinlone\ ticket\ benefit\ for\ dependent|chinlone\ ticket\ benefits\ for\ dependent|chinlone\ ticket\ benefit\ for\ retiree|chinlone\ ticket\ benefits\ for\ retiree|chinlone\ ticket\ benefit\ for\ veteran|chinlone\ ticket\ benefits\ for\ veteran|chinlone\ ticket\ benefit\ for\ senior|chinlone\ ticket\ benefits\ for\ senior|chinlone\ ticket\ benefit\ for\ grandparent|chinlone\ ticket\ benefits\ for\ grandparent|chinlone\ ticket\ benefit\ for\ toddler|chinlone\ ticket\ benefits\ for\ toddler|chinlone\ ticket\ benefit\ for\ infant|chinlone\ ticket\ benefits\ for\ infant|chinlone\ ticket\ benefit\ for\ baby|chinlone\ ticket\ benefits\ for\ baby|chinlone\ ticket\ benefit\ for\ teen|chinlone\ ticket\ benefits\ for\ teen|chinlone\ ticket\ benefit\ for\ teenager|chinlone\ ticket\ benefits\ for\ teenager|chinlone\ ticket\ benefit\ for\ adult|chinlone\ ticket\ benefits\ for\ adult|chinlone\ ticket\ benefit\ for\ woman|chinlone\ ticket\ benefits\ for\ woman|chinlone\ ticket\ benefit\ for\ man|chinlone\ ticket\ benefits\ for\ man|chinlone\ ticket\ benefit\ for\ girl|chinlone\ ticket\ benefits\ for\ girl|chinlone\ ticket\ benefit\ for\ boy|chinlone\ ticket\ benefits\ for\ boy)[.!)]?$/.test(x));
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
