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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:raas\ pass\ benefit|raas\ pass\ benefit\ program|raas\ pass\ provided\ benefit|raas\ pass\ allowance\ benefit|raas\ pass\ stipend\ benefit|raas\ pass\ coverage\ benefit|raas\ pass\ perk\ benefit\ program|raas\ pass\ access\ benefit\ program|raas\ pass\ benefit\ provided|employee\ raas\ pass\ benefit|raas\ pass\ benefit\ program\ provided|raas\ pass\ benefits|raas\ pass\ benefit\ included|raas\ pass\ benefit\ package|includes\ raas\ pass\ benefit|free\ raas\ pass\ benefit|raas\ pass\ benefit\-program|raas\-pass\ benefit\-program|raas\ pass\ benefit\ plan|raas\ pass\ benefit\ offered|raas\ pass\ benefits\ program|raas\ pass\-benefit|raas\-pass\ benefit|raas\-pass\-benefit|raas\ pass\-benefit\ program|raas\ pass\ benefits\ package|employee\ raas\ pass\ benefits|raas\ pass\ benefits\ included|raas\-pass\ benefits|raas\ pass\ benefits\ plan|raas\ pass\ benefits\ offered|includes\ raas\ pass\ benefits|free\ raas\ pass\ benefits|a\ raas\ pass\ benefit|the\ raas\ pass\ benefit|\(raas\ pass\ benefit\)|raas\ pass\ benefit\?|raas\ pass\ benefit:|raas\ pass\ benefits\ program\ provided|raas–pass\ benefit|a\ raas\ pass\ benefits|the\ raas\ pass\ benefits|free\ raas\ pass\ benefits\ program|includes\ raas\ pass\ benefit\ program|free\ raas\ pass\ benefit\ program|raas\ pass\ benefit\ available|raas\ pass\ benefits\ available|employee\ raas\ pass\ benefits\ program|our\ raas\ pass\ benefit|with\ raas\ pass\ benefit|raas\ pass–benefit|raas\ pass\ benefit\ for\ employees|raas\ pass\ benefits\ for\ employees|raas\ pass\ benefit\ for\ all\ employees|raas\ pass\ benefits\ for\ all\ employees|raas\ pass\ benefit\ for\ staff|raas\ pass\ benefits\ for\ staff|raas\ pass\ benefit\ for\ all\ staff|raas\ pass\ benefits\ for\ all\ staff|raas—pass\ benefit|raas\ pass—benefit|raas—pass\ benefits|raas\ pass—benefits|raas–pass\ benefits|raas\ pass–benefits|raas\ pass\-benefits|raas\-pass\-benefits|raas\ pass\-benefits\ program|raas\-pass\ benefits\ program|raas\-pass\ benefit\ program|raas\-pass\ benefit\ plan|raas\-pass\ benefits\ plan|raas\ pass\ benefit\ programs|raas\ pass\ benefits\ programs|raas\ pass\ benefits\-program|raas–pass\ benefit\ program|raas—pass\ benefit\ program|a\ raas\ pass\ benefit\ program|the\ raas\ pass\ benefit\ program|a\ raas\ pass\ benefits\ program|raas–pass–benefit|raas–pass–benefits|raas—pass—benefit|raas\ pass\ benefit\ for\ team|raas\ pass\ benefits\ for\ team|raas\ pass\ benefit\ for\ the\ team|raas\ pass\ benefits\ for\ the\ team|including\ raas\ pass\ benefit|including\ raas\ pass\ benefits|includes\ a\ raas\ pass\ benefit|includes\ the\ raas\ pass\ benefit|including\ a\ raas\ pass\ benefit|including\ the\ raas\ pass\ benefit|your\ raas\ pass\ benefit|raas\ pass\ benefit\ packages|raas\ pass\ benefit\ plans|raas\ pass\ benefits\ packages|raas\ pass\ benefits\ plans|raas\ pass\ benefit\ for\ everyone|raas\ pass\ benefits\ for\ everyone|raas\ pass\ benefit\ for\ members|raas\ pass\ benefit\ for\ workers|raas—pass—benefits|raas\ pass\ benefit\ for\ team\ members|raas\ pass\ benefits\ for\ team\ members|raas\ pass\ benefit\ for\ the\ team\ members|raas\ pass\ benefits\ for\ the\ team\ members|raas\ pass\ benefit\ for\ all\ team\ members|raas\ pass\ benefit\ for\ colleagues|raas\ pass\ benefits\ for\ colleagues|raas\ pass\ benefit\ for\ teammates|raas\ pass\ benefits\ for\ teammates|raas\ pass\ benefits\ for\ workers|raas\ pass\ benefit\ for\ all\ workers|raas\ pass\ benefit\ for\ personnel|raas\ pass\ benefits\ for\ personnel|raas\ pass\ benefits\ for\ all\ workers|raas\ pass\ benefits\ for\ all\ team\ members|raas\ pass\ benefit\ for\ all\ colleagues|raas\ pass\ benefits\ for\ all\ colleagues|raas\ pass\ benefit\ for\ all\ teammates|raas\ pass\ benefits\ for\ all\ teammates|raas\ pass\ benefit\ for\ all\ personnel|raas\ pass\ benefits\ for\ all\ personnel|raas\ pass\ benefits\ for\ all\ members|raas\ pass\ benefit\ for\ all\ members|raas\ pass\ benefit\ program\ for\ employees|raas\ pass\ benefits\ program\ for\ employees|raas\ pass\ benefit\ plan\ for\ staff|raas\ pass\ benefits\ plan\ for\ staff|raas\ pass\ benefit\ program\ for\ staff|raas\ pass\ benefit\ plan\ for\ employees|raas\ pass\ benefits\ program\ for\ staff|raas\ pass\ benefits\ plan\ for\ employees|raas\ pass\ benefit\ for\ our\ staff|raas\ pass\ benefits\ for\ our\ staff|raas\ pass\ benefit\ for\ our\ team|raas\ pass\ benefits\ for\ our\ team|raas\ pass\ benefit\ for\ our\ employees|employee\ raas\ pass\ benefit\ program|employee\ raas\ pass\ benefit\ plan|employees\ raas\ pass\ benefit\ program|staff\ raas\ pass\ benefit\ program|monthly\ raas\ pass\ benefit|monthly\ raas\ pass\ benefits|monthly\ raas\ pass\ benefit\ program|monthly\ raas\ pass\ benefits\ program|monthly\ raas\ pass\ benefit\ plan|monthly\ raas\ pass\ benefits\ plan|free\ raas\ pass\ benefit\ plan|free\ raas\ pass\ benefits\ plan|raas\ pass\ benefit\ plan\ provided|raas\ pass\ benefits\ plan\ provided|raas\ pass\ benefit\ package\ provided|our\ raas\ pass\ benefits|raas\-pass\ benefit\ for\ staff|raas\-pass\ benefits\ for\ staff|raas\-pass\ benefit\ for\ employees|raas\-pass\ benefit\ for\ team|raas\-pass\ benefit\ for\ all\ employees|raas\-pass\ benefit\ for\ all\ staff|raas\ pass\ benefit\ for\ contractors|raas\ pass\ benefits\ for\ contractors|raas\ pass\ benefit\ scheme|raas\ pass\ benefits\ scheme|a\ raas\-pass\-benefit|a\ raas\-pass\ benefit|a\ raas\ pass\-benefit|the\ raas\-pass\-benefit|the\ raas\-pass\ benefits|the\ raas\ pass\-benefits|the\ raas\-pass\-benefits|raas\-pass\ benefits\ programs|raas\-pass\-benefits\ programs|raas\ pass\-benefits\ programs|annual\ raas\ pass\ benefit|annual\ raas\ pass\ benefits|annual\ raas\ pass\ benefit\ program|annual\ raas\ pass\ benefit\ plan|raas\ pass\ benefit\ for\ interns|raas\ pass\ benefits\ for\ interns|raas\ pass\ benefit\ program\ for\ interns|generous\ raas\ pass\ benefit|generous\ raas\ pass\ benefits|raas\ pass\ benefit\ for\ you|raas\ pass\ benefits\ for\ you|with\ a\ raas\ pass\ benefit|with\ a\ raas\ pass\ benefits|raas\ pass\ benefit\ program\ for\ team|raas\ pass\ benefits\ program\ for\ team|raas\ pass\ benefit\ plan\ for\ team|raas\ pass\ benefits\ plan\ for\ team|raas\ pass\ benefit\ program\ for\ the\ team|raas\ pass\ benefit\ plan\ for\ the\ team|raas\ pass\ benefit\ program\ for\ our\ team|raas\ pass\ benefit\ plan\ for\ our\ team|raas\ pass\ benefit\ package\ for\ team|raas\ pass\ benefits\ package\ for\ team|raas\ pass\ benefit\ programs\ for\ team|raas\ pass\ benefit\ plans\ for\ team|raas\ pass\ benefit\ for\ new\ hires|raas\ pass\ benefits\ for\ new\ hires|raas\ pass\ benefit\ program\ for\ new\ hires|quarterly\ raas\ pass\ benefit|quarterly\ raas\ pass\ benefits|quarterly\ raas\ pass\ benefit\ program|quarterly\ raas\ pass\ benefit\ plan|raas\ passs\ benefit|raas\ passs\ benefits|raas\ pass\ benefit\ monthly|raas\ pass\ benefits\ monthly|wellness\ raas\ pass\ benefit|raas\ pass\ benefit\.\.\.|raas\ pass\ benefit\ program\ for\ all\ employees|raas\ pass\ benefit\ plan\ for\ all\ staff|raas\ pass\ benefit\ package\ for\ employees|raas\ pass\ benefit\ program\ for\ contractors|raas\ pass\ benefit\ scheme\ for\ employees|raas\ pass\ benefit\ available\ for\ employees|raas\ pass\ benefit\ included\ for\ staff|raas\ pass\ benefit\ stipend|raas\ pass\ benefit\ of\ \$100|raas\ pass\ benefits\ program\ for\ all\ employees|raas\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ raas\ pass\ benefit|free\ monthly\ raas\ pass\ benefits|monthly\ free\ raas\ pass\ benefit|free\ weekly\ raas\ pass\ benefit|free\ annual\ raas\ pass\ benefit|free\ quarterly\ raas\ pass\ benefit|weekly\ raas\ pass\ benefit|weekly\ raas\ pass\ benefits|daily\ raas\ pass\ benefit|daily\ raas\ pass\ benefits|generous\ raas\ pass\ benefit\ program|generous\ raas\ pass\ benefits\ program|generous\ raas\ pass\ benefit\ plan|generous\ raas\ pass\ benefit\ package|monthly\ raas\ pass\ benefit\ package|monthly\ raas\ pass\ benefits\ package|annual\ raas\ pass\ benefit\ package|quarterly\ raas\ pass\ benefit\ package|weekly\ raas\ pass\ benefit\ package|monthly\ raas\ pass\ stipend\ benefit|raas\ pass\ benefit\ entitlement|raas\ pass\ benefits\ entitlement|raas\ pass\ benefit\ offer|raas\ pass\ benefits\ offer|raas\ pass\ benefit\ perk|raas\ pass\ benefits\ perk|raas\ pass\ benefit\ available\ for\ staff|raas\ pass\ benefit\ \(included\)|raas\ pass\ benefits\ \(included\)|free\ raas\ pass\ benefit\ for\ staff|free\ raas\ pass\ benefits\ for\ staff|free\ raas\ pass\ benefit\ for\ employees|free\ raas\ pass\ benefits\ for\ employees|free\ raas\ pass\ benefit\ for\ team|free\ raas\ pass\ benefit\ for\ all\ staff|free\ raas\ pass\ benefit\ for\ our\ staff|free\ raas\ pass\ benefit\ for\ our\ team|our\ raas\ pass\ benefit\ program|our\ raas\ pass\ benefits\ program|our\ raas\ pass\ benefit\ plan|our\ raas\ pass\ benefits\ plan|our\ raas\ pass\ benefit\ package|our\ raas\ pass\ benefits\ package|your\ raas\ pass\ benefit\ program|your\ raas\ pass\ benefit\ plan|raas\ pass\ benefit\ for\ remote\ staff|raas\ pass\ benefits\ for\ remote\ staff|raas\ pass\ benefit\ for\ remote\ employees|raas\ pass\ benefits\ for\ remote\ employees|raas\ pass\ benefit\ for\ remote\ team|raas\ pass\ benefit\ for\ remote\ workers|raas\ pass\ benefit\ for\ remote\ team\ members|remote\ raas\ pass\ benefit|remote\ raas\ pass\ benefits|remote\ raas\ pass\ benefit\ program|raas\ pass\ benefit\ for\ hybrid\ staff|raas\ pass\ benefit\ for\ hybrid\ employees|hybrid\ raas\ pass\ benefit|raas\ pass\ benefit\ for\ on\-site\ staff|staff\ raas\ pass\ benefit|staff\ raas\ pass\ benefits|raas\ pass\ benefit\ schemes|raas\ pass\ benefits\ schemes|raas\ pass\ benefit\ of\ \$50|raas\ pass\ benefits\ of\ \$50|raas\ pass\ benefit\ of\ \$25|raas\ pass\ benefit\ of\ \$200|monthly\ free\ raas\ pass\ benefits|free\ monthly\ raas\ pass\ benefit\ program|with\ raas\ pass\ benefits|with\ the\ raas\ pass\ benefit|with\ the\ raas\ pass\ benefits|our\ raas\ pass\ benefit\ for\ staff|our\ raas\ pass\ benefits\ for\ staff|our\ raas\ pass\ benefit\ for\ employees|our\ raas\ pass\ benefit\ for\ team|your\ raas\ pass\ benefit\ for\ staff|raas\ pass\ benefits\ provided|raas\ pass\ benefit\ provided\ for\ staff|weekly\ raas\ pass\ benefit\ program|weekly\ raas\ pass\ benefits\ program|weekly\ raas\ pass\ benefit\ plan|daily\ raas\ pass\ benefit\ program|raas\ pass\ benefit\ for\ part\-timers|raas\ pass\ benefits\ for\ part\-timers|raas\ pass\ benefit\ for\ part\-time\ staff|raas\ pass\ benefit\ for\ full\-time\ staff|complimentary\ raas\ pass\ benefit|complimentary\ raas\ pass\ benefits|raas\ pass\ benefit\ for\ vendors|raas\ pass\ benefits\ for\ vendors|raas\ pass\ benefit\ onsite|raas\ pass\ benefits\ onsite|raas\ pass\ benefit\ on\-site|raas\ pass\ benefit\ for\ seasonal\ staff|raas\ pass\ benefits\ for\ seasonal\ staff|raas\ pass\ benefit\ for\ temporary\ staff|raas\ pass\ benefits\ for\ temporary\ staff|raas\ pass\ benefit\ for\ contract\ staff|raas\ pass\ benefits\ for\ contract\ staff|raas\ pass\ benefits\ for\ on\-site\ staff|raas\ pass\ benefits\ for\ on\-site\ employees|raas\ pass\ benefits\ for\ hybrid\ staff|raas\ pass\ benefits\ for\ hybrid\ employees|raas\ pass\ benefit\ for\ hybrid\ team|raas\ pass\ benefits\ for\ hybrid\ team|raas\ pass\ benefits\ for\ remote\ workers|raas\ pass\ benefit\ for\ on\-site\ team|raas\ pass\ benefits\ for\ on\-site\ team|raas\ pass\ benefit\ for\ on\-site\ workers|raas\ pass\ benefits\ for\ on\-site\ workers|raas\ pass\ benefit\ included\ for\ everyone|raas\ pass\ benefits\ included\ for\ everyone|raas\ pass\ benefit\ \(free\)|raas\ pass\ benefits\ \(free\)|raas\ pass\ benefit\ for\ seasonal\ employees|raas\ pass\ benefit\ for\ temporary\ employees|seasonal\ raas\ pass\ benefit|temporary\ raas\ pass\ benefit|raas\ pass\ benefit\ for\ seasonal\ workers|raas\ pass\ benefits\ for\ seasonal\ workers|raas\ pass\ benefit\ for\ contract\ workers|raas\ pass\ benefits\ for\ contract\ workers|raas\ pass\ benefit\ for\ hybrid\ workers|raas\ pass\ benefits\ for\ hybrid\ workers|raas\ pass\ benefit\ options|raas\ pass\ benefits\ options|raas\ pass\ benefit\ option|raas\ pass\ benefit\ for\ volunteers|raas\ pass\ benefits\ for\ volunteers|raas\ pass\ benefits\?|raas\ pass\ benefits:|raas\ pass\ benefits\.|raas\ pass\ benefits!|raas\ pass\ benefits\)|raas\ pass\ benefit\ included\ for\ all|employees\ raas\ pass\ benefit|employees\ raas\ pass\ benefits|a\ raas\ pass\ benefit\ for\ employees|a\ raas\ pass\ benefit\ for\ staff|the\ raas\ pass\ benefit\ for\ employees|the\ raas\ pass\ benefit\ for\ staff|raas\ pass\ benefit\ for\ the\ whole\ team|raas\ pass\ benefits\ for\ the\ whole\ team|raas\ pass\ benefit\ for\ everybody|raas\ pass\ benefits\ for\ everybody|paid\ raas\ pass\ benefit|paid\ raas\ pass\ benefits|raas\ pass\ benefit\ reimbursement|raas\ pass\ benefits\ reimbursement|raas\ pass\ benefit\ for\ new\ staff|raas\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ raas\ pass\ benefit|includes\ generous\ raas\ pass\ benefit|raas\ pass\ benefit\ for\ new\ employees|raas\ pass\ benefits\ for\ new\ employees|raas\ pass\ benefit\ for\ all|raas\ pass\ benefits\ for\ all|raas\ pass\ benefit\ for\ the\ staff|raas\ pass\ benefits\ for\ the\ staff|raas\ pass\ benefit\ for\ the\ employees|raas\ pass\ benefits\ for\ the\ employees|raas\ pass\ benefit\ for\ people|raas\ pass\ benefits\ for\ people|raas\ pass\ benefit\ for\ the\ office|raas\ pass\ benefits\ for\ the\ office|offers\ raas\ pass\ benefit|offers\ raas\ pass\ benefits|raas\ pass\ benefit\ at\ no\ cost|raas\ pass\ benefits\ at\ no\ cost|raas\ pass\ benefit\ annually|raas\ pass\ benefits\ annually|raas\ pass\ benefit\ yearly|raas\ pass\ benefits\ yearly|raas\ pass\ benefit\ for\ staff\ members|raas\ pass\ benefits\ for\ staff\ members|raas\ pass\ benefit\ of\ \$75|raas\ pass\ benefit\ of\ \$150|raas\ pass\ benefit\ of\ \$1000|yearly\ raas\ pass\ benefit|yearly\ raas\ pass\ benefits|we\ offer\ a\ raas\ pass\ benefit|we\ offer\ raas\ pass\ benefit|raas\ pass\ benefit\ applies|raas\ pass\ benefits\ apply|raas\ pass\ benefit\ eligibility|raas\ pass\ benefits\ eligibility|raas\ pass\ benefit\ for\ freelancers|raas\ pass\ benefits\ for\ freelancers|raas\ pass\ benefit\ for\ gig\ workers|raas\ pass\ benefit\ for\ shift\ workers|raas\ pass\ benefit\ for\ night\ staff|raas\ pass\ benefit\ for\ weekend\ staff|raas\ pass\ benefit\ for\ hourly\ staff|raas\ pass\ benefit\ for\ managers|raas\ pass\ benefit\ for\ directors|raas\ pass\ benefit\ for\ drivers|raas\ pass\ benefit\ for\ nurses|raas\ pass\ benefit\ for\ trainees|raas\ pass\ benefit\ for\ part\-time\ workers|raas\ pass\ benefits\ for\ part\-time\ workers|raas\ pass\ benefit\ for\ full\-time\ workers|raas\ pass\ benefits\ for\ full\-time\ workers|raas\ pass\ benefit\ for\ our\ contractors|raas\ pass\ benefits\ for\ our\ contractors|raas\ pass\ benefit\ of\ \$250|raas\ pass\ benefit\ of\ \$300|raas\ pass\ benefit\ worth\ \$100|raas\ pass\ benefit\ worth\ \$500|raas\ pass\ benefit\ up\ to\ \$100|raas\ pass\ benefits\ up\ to\ \$100|raas\ pass\ benefit\ \(monthly\)|raas\ pass\ benefits\ \(monthly\)|raas\ pass\ benefit\ \(remote\)|raas\ pass\ benefit\ \(for\ employees\)|raas\ pass\ benefit\ subsidy|raas\ pass\ benefit\ discount|raas\ pass\ benefit\ voucher|subsidized\ raas\ pass\ benefit|subsidized\ raas\ pass\ benefits|company\ raas\ pass\ benefit|company\ raas\ pass\ benefits|raas\ pass\ benefit\ –\ program|raas\ pass\ benefit\ –\ included|raas\ pass\ benefit!!|raas\ pass\ benefits!!|raas\ pass\ benefit!\?|raas\ pass\ benefit\ for\ students|raas\ pass\ benefits\ for\ students|raas\ pass\ benefit\ for\ learners|raas\ pass\ benefits\ for\ learners|raas\ pass\ benefit\ for\ pupils|raas\ pass\ benefit\ for\ teachers|raas\ pass\ benefit\ for\ parents|raas\ pass\ benefit\ for\ graduates|raas\ pass\ benefit\ for\ alumni|raas\ pass\ benefit\ for\ a\ student|student\ raas\ pass\ benefit|student\ raas\ pass\ benefits|raas\ pass\ benefit\ credit|raas\ pass\ benefits\ credit|raas\ pass\ benefit\ credits|raas\ pass\ benefit\ worth\ \$250|raas\ pass\ benefits\ worth\ \$250|raas\ pass\ benefit\ worth\ \$50|raas\ pass\ benefit\ worth\ \$200|raas\ pass\ benefit\ worth\ \$75|raas\ pass\ benefit\ worth\ \$150|raas\ pass\ benefit\ of\ \$500|raas\ pass\ benefits\ of\ \$500|raas\ pass\ benefit\ up\ to\ \$250|raas\ pass\ benefits\ up\ to\ \$250|raas\ pass\ benefit\ allowance|raas\ pass\ benefits\ allowance|raas\ pass\ benefit\ cashback|raas\ pass\ benefit\ rebate|raas\ pass\ benefit\ refund|raas\ pass\ benefit\-programs|raas\ pass\ benefits\-programs|raas\ pass\ benefit\-plans|raas\ pass\ benefit\-packages|raas\ pass\ benefit–program|raas\ pass\ benefit–programs|raas\ pass\ benefit–plan|raas\ pass\ benefit–plans|raas\ pass\ benefit–package|raas\ pass\ benefit–packages|raas\ pass\ benefits–program|raas\ pass\ benefits–programs|raas\ pass\ benefit—program|raas\ pass\ benefit—programs|raas\ pass\ benefit—plan|raas\ pass\ benefit—package|raas\ pass\ benefit\ \(staff\)|raas\ pass\ benefits\ \(staff\)|raas\ pass\ benefit\ \(employees\)|raas\ pass\ benefit\ \(team\)|raas\ pass\ benefit\ \(all\ staff\)|raas\ pass\ benefit\ \(everyone\)|raas\ pass\ benefit\ \(for\ staff\)|no\ raas\ pass\ benefit|no\ raas\ pass\ benefits|raas\ pass\ benefit\ policy|raas\ pass\ benefits\ policy|raas\ pass\ benefit\ policies|raas\ pass\ benefits–plan|raas\ pass\ benefits–plans|raas\ pass\ benefits–package|raas\ pass\ benefits–packages|raas\ pass\ benefits—program|raas\ pass\ benefits—programs|raas\ pass\ benefits—plan|raas\ pass\ benefits—plans|raas\ pass\ benefits—package|raas\ pass\ benefits—packages|raas\ pass\ benefit—plans|raas\ pass\ benefit—packages|raas\ pass\ benefit\-perk|raas\ pass\ benefit\-perks|raas\ pass\ benefits\-perk|raas\ pass\ benefit\-scheme|raas\ pass\ benefit\-schemes|raas\ pass\ benefit\-option|raas\ pass\ benefit\-options|raas\ pass\ benefit\-policy|raas\ pass\ benefit\-policies|raas\ pass\ benefit\-entitlement|raas\ pass\ benefit\-reimbursement|raas\ pass\ benefit\-stipend|raas\ pass\ benefit\-allowance|a\ raas\ pass\ benefit\ plan|a\ raas\ pass\ benefit\ plans|a\ raas\ pass\ benefit\ package|a\ raas\ pass\ benefit\ packages|a\ raas\ pass\ benefits\ plan|a\ raas\ pass\ benefits\ package|a\ raas\ pass\ benefit\ perk|a\ raas\ pass\ benefit\ scheme|a\ raas\ pass\ benefit\ policy|the\ raas\ pass\ benefit\ plan|the\ raas\ pass\ benefit\ package|the\ raas\ pass\ benefits\ plan|the\ raas\ pass\ benefits\ package|the\ raas\ pass\ benefit\ perk|the\ raas\ pass\ benefit\ scheme|raas\ pass\ benefit\ today|raas\ pass\ benefits\ today|raas\ pass\ benefit\ now|raas\ pass\ benefits\ now|raas\ pass\ benefit\ plan\ today|raas\ pass\ benefit\ program\ today|raas\ pass\ benefit\ of\ \$400|raas\ pass\ benefits\ of\ \$400|raas\ pass\ benefit\ worth\ \$400|raas\ pass\ benefits\ worth\ \$400|raas\ pass\ benefit\ up\ to\ \$400|raas\ pass\ benefits\ up\ to\ \$400|raas\ pass\ benefit\ of\ \$600|raas\ pass\ benefits\ of\ \$600|raas\ pass\ benefit\ worth\ \$600|raas\ pass\ benefits\ worth\ \$600|raas\ pass\ benefit\ up\ to\ \$600|raas\ pass\ benefits\ up\ to\ \$600|raas\ pass\ benefit\ of\ \$800|raas\ pass\ benefits\ of\ \$800|raas\ pass\ benefit\ worth\ \$800|raas\ pass\ benefits\ worth\ \$800|raas\ pass\ benefit\ up\ to\ \$800|raas\ pass\ benefits\ up\ to\ \$800|raas\ pass\ benefit\ for\ dads|raas\ pass\ benefits\ for\ dads|raas\ pass\ benefit\ for\ fathers|raas\ pass\ benefits\ for\ fathers|raas\ pass\ benefits\ for\ parents|raas\ pass\ benefit\ for\ crew|raas\ pass\ benefits\ for\ crew|raas\ pass\ benefit\ for\ aides|raas\ pass\ benefits\ for\ aides|raas\ pass\ benefit\ for\ temps|raas\ pass\ benefits\ for\ temps|raas\ pass\ benefit\ for\ helpers|raas\ pass\ benefits\ for\ helpers|raas\ pass\ benefit\ for\ apprentices|raas\ pass\ benefits\ for\ apprentices|raas\ pass\ benefit\ for\ applicants|raas\ pass\ benefits\ for\ applicants|raas\ pass\ benefit\ for\ candidates|raas\ pass\ benefits\ for\ candidates|raas\ pass\ benefit\ for\ executives|raas\ pass\ benefits\ for\ executives|raas\ pass\ benefit\ bonus|raas\ pass\ benefits\ bonus|raas\ pass\ benefit\ grant|raas\ pass\ benefits\ grant|raas\ pass\ benefit\ points|raas\ pass\ benefits\ points|raas\ pass\ benefit\ reward|raas\ pass\ benefits\ reward|raas\ pass\ benefit\ coverage|raas\ pass\ benefits\ coverage|raas\ pass\ benefit\ fund|raas\ pass\ benefits\ fund|raas\ pass\ benefit\ support|raas\ pass\ benefits\ support|additional\ raas\ pass\ benefit|additional\ raas\ pass\ benefits|extra\ raas\ pass\ benefit|extra\ raas\ pass\ benefits|raas\ pass\ benefit\ \$400|raas\ pass\ benefits\ \$400|raas\ pass\ benefit\ \$600|raas\ pass\ benefits\ \$600|raas\ pass\ benefit\ \$800|raas\ pass\ benefits\ \$800|raas\ pass\ benefit\ \$900|raas\ pass\ benefits\ \$900|raas\ pass\ benefit\ of\ \$900|raas\ pass\ benefits\ of\ \$900|raas\ pass\ benefit\ worth\ \$900|raas\ pass\ benefits\ worth\ \$900|raas\ pass\ benefit\ up\ to\ \$900|raas\ pass\ benefits\ up\ to\ \$900|raas\ pass\ benefit\ for\ moms|raas\ pass\ benefits\ for\ moms|raas\ pass\ benefit\ for\ mothers|raas\ pass\ benefits\ for\ mothers|raas\ pass\ benefit\ for\ kids|raas\ pass\ benefits\ for\ kids|raas\ pass\ benefit\ for\ children|raas\ pass\ benefits\ for\ children|raas\ pass\ benefit\ for\ seniors|raas\ pass\ benefits\ for\ seniors|raas\ pass\ benefit\ for\ retirees|raas\ pass\ benefits\ for\ retirees|raas\ pass\ benefit\ for\ veterans|raas\ pass\ benefits\ for\ veterans|raas\ pass\ benefit\ for\ spouses|raas\ pass\ benefits\ for\ spouses|raas\ pass\ benefit\ for\ partners|raas\ pass\ benefits\ for\ partners|raas\ pass\ benefit\ for\ families|raas\ pass\ benefits\ for\ families|raas\ pass\ benefit\ for\ dependents|raas\ pass\ benefits\ for\ dependents|raas\ pass\ benefit\ card|raas\ pass\ benefits\ card|raas\ pass\ benefit\ pass|raas\ pass\ benefits\ pass|raas\ pass\ benefit\ access|raas\ pass\ benefits\ access|raas\ pass\ benefit\ entry|raas\ pass\ benefits\ entry|raas\ pass\ benefit\ \$1000|raas\ pass\ benefits\ \$1000|raas\ pass\ benefit\ worth\ \$1000|raas\ pass\ benefits\ worth\ \$1000|raas\ pass\ benefit\ up\ to\ \$1000|raas\ pass\ benefits\ up\ to\ \$1000|raas\ pass\ benefit\ \$125|raas\ pass\ benefits\ \$125|raas\ pass\ benefit\ \$175|raas\ pass\ benefits\ \$175|raas\ pass\ benefit\ for\ grandparents|raas\ pass\ benefits\ for\ grandparents|raas\ pass\ benefit\ for\ toddlers|raas\ pass\ benefits\ for\ toddlers|raas\ pass\ benefit\ for\ infants|raas\ pass\ benefits\ for\ infants|raas\ pass\ benefit\ for\ babies|raas\ pass\ benefits\ for\ babies|raas\ pass\ benefit\ for\ teens|raas\ pass\ benefits\ for\ teens|raas\ pass\ benefit\ for\ teenagers|raas\ pass\ benefits\ for\ teenagers|raas\ pass\ benefit\ for\ adults|raas\ pass\ benefits\ for\ adults|raas\ pass\ benefit\ for\ women|raas\ pass\ benefits\ for\ women|raas\ pass\ benefit\ for\ men|raas\ pass\ benefits\ for\ men|raas\ pass\ benefit\ for\ girls|raas\ pass\ benefits\ for\ girls|raas\ pass\ benefit\ for\ boys|raas\ pass\ benefits\ for\ boys|raas\ pass\ benefit\ ticket|raas\ pass\ benefits\ ticket|raas\ pass\ benefits\ voucher|raas\ pass\ benefit\ membership|raas\ pass\ benefits\ membership|raas\ pass\ benefit\ subscription|raas\ pass\ benefits\ subscription|raas\ pass\ benefit\ \$1500|raas\ pass\ benefits\ \$1500|raas\ pass\ benefit\ worth\ \$1500|raas\ pass\ benefits\ worth\ \$1500|raas\ pass\ benefit\ up\ to\ \$1500|raas\ pass\ benefits\ up\ to\ \$1500|raas\ pass\ benefit\ \$225|raas\ pass\ benefits\ \$225|raas\ pass\ benefit\ \$275|raas\ pass\ benefits\ \$275|raas\ pass\ benefit\ is\ included|raas\ pass\ benefits\ are\ included|raas\ pass\ benefit\ is\ provided|raas\ pass\ benefits\ are\ provided|raas\ pass\ benefit\ \-\ included|raas\ pass\ benefits\ \-\ included|raas\ pass\ benefit\ \-\ provided|raas\ pass\ benefits\ \-\ provided|a\ monthly\ raas\ pass\ benefit|a\ monthly\ raas\ pass\ benefits|the\ monthly\ raas\ pass\ benefit|raas\ pass\ benefit\ per\ month|raas\ pass\ benefits\ per\ month|raas\ pass\ benefit\ per\ year|raas\ pass\ benefits\ per\ year|raas\ pass\ benefit\ \(worth\ \$100\)|raas\ pass\ benefits\ \(worth\ \$100\)|raas\ pass\ benefit\ \&\ more|raas\ pass\ benefits\ \&\ more|raas\ pass\ benefit\ from\ day\ one|raas\ pass\ benefits\ from\ day\ one|raas\ pass\ benefit\ for\ every\ employee|raas\ pass\ benefits\ for\ every\ employee|raas\ pass\ benefit\ for\ each\ employee|raas\ pass\ benefits\ for\ each\ employee|raas\ pass\ benefit\ for\ every\ worker|raas\ pass\ benefits\ for\ every\ worker|raas\ pass\ benefit\ for\ each\ worker|raas\ pass\ benefits\ for\ each\ worker|raas\ pass\ benefit\ for\ employee|raas\ pass\ benefits\ for\ employee|raas\ pass\ benefit\ for\ worker|raas\ pass\ benefits\ for\ worker|raas\ pass\ benefit\ for\ all\ the\ staff|raas\ pass\ benefits\ for\ all\ the\ staff|raas\ pass\ benefit\ for\ all\ the\ employees|raas\ pass\ benefits\ for\ all\ the\ employees|raas\ pass\ benefit\ perks|raas\ pass\ benefits\ perks|raas\ pass\ benefit\ weekly|raas\ pass\ benefits\ weekly|raas\ pass\ benefit\ \$700|raas\ pass\ benefits\ \$700|raas\ pass\ benefit\ \$500|raas\ pass\ benefits\ \$500|raas\ pass\ benefit\ worth\ \$950|raas\ pass\ benefits\ worth\ \$950|raas\ pass\ benefit\ worth\ \$700|raas\ pass\ benefits\ worth\ \$700|raas\ pass\ benefit\ up\ to\ \$700|raas\ pass\ benefits\ up\ to\ \$700|raas\ pass\ benefit\ for\ sons|raas\ pass\ benefits\ for\ sons|raas\ pass\ benefit\ for\ daughters|raas\ pass\ benefits\ for\ daughters|raas\ pass\ benefit\ for\ siblings|raas\ pass\ benefits\ for\ siblings|raas\ pass\ benefit\ for\ brothers|raas\ pass\ benefits\ for\ brothers|raas\ pass\ benefit\ for\ sisters|raas\ pass\ benefits\ for\ sisters|raas\ pass\ benefit\ for\ husbands|raas\ pass\ benefits\ for\ husbands|raas\ pass\ benefit\ for\ wives|raas\ pass\ benefits\ for\ wives|raas\ pass\ benefit\ for\ grandchildren|raas\ pass\ benefits\ for\ grandchildren|raas\ pass\ benefit\ for\ nieces|raas\ pass\ benefits\ for\ nieces|raas\ pass\ benefit\ for\ nephews|raas\ pass\ benefits\ for\ nephews|raas\ pass\ benefit\ for\ uncles|raas\ pass\ benefits\ for\ uncles|raas\ pass\ benefit\ for\ aunts|raas\ pass\ benefits\ for\ aunts|raas\ pass\ benefit\ for\ cousins|raas\ pass\ benefits\ for\ cousins|raas\ pass\ benefit\ wallet|raas\ pass\ benefits\ wallet|raas\ pass\ benefit\ gift|raas\ pass\ benefits\ gift|raas\ pass\ benefit\ coupon|raas\ pass\ benefits\ coupon|raas\ pass\ benefit\ deal|raas\ pass\ benefits\ deal|raas\ pass\ benefit\ credit\ card|raas\ pass\ benefits\ credit\ card|raas\ pass\ benefit\ gift\ card|raas\ pass\ benefits\ gift\ card|raas\ pass\ benefit\ \$2000|raas\ pass\ benefits\ \$2000|raas\ pass\ benefit\ worth\ \$2000|raas\ pass\ benefits\ worth\ \$2000|raas\ pass\ benefit\ up\ to\ \$2000|raas\ pass\ benefits\ up\ to\ \$2000|raas\ pass\ benefit\ \$325|raas\ pass\ benefits\ \$325|raas\ pass\ benefit\ \$375|raas\ pass\ benefits\ \$375|raas\ pass\ benefit…|raas\ pass\ benefits…|raas\ pass\ benefit\ …|raas\ pass\ benefits\ …|raas\ pass\ benefit\-|raas\ pass\ benefits\-|raas\ pass\ benefit\ \-|raas\ pass\ benefits\ \-|raas\ pass\ benefit–|raas\ pass\ benefits–|raas\ pass\ benefit—|raas\ pass\ benefits—|raas\ pass\ benefit\ wallet\ for\ employees|raas\ pass\ benefits\ wallet\ for\ employees|raas\ pass\ benefit\ wallet\ for\ staff|raas\ pass\ benefits\ wallet\ for\ staff|raas\ pass\ benefit\ for\ in\-laws|raas\ pass\ benefits\ for\ in\-laws|raas\ pass\ benefit\ for\ stepchildren|raas\ pass\ benefits\ for\ stepchildren|raas\ pass\ benefit\ for\ stepkids|raas\ pass\ benefits\ for\ stepkids|raas\ pass\ benefit\ for\ foster\ children|raas\ pass\ benefits\ for\ foster\ children|raas\ pass\ benefit\ for\ adopted\ children|raas\ pass\ benefits\ for\ adopted\ children|raas\ pass\ benefit\ for\ godchildren|raas\ pass\ benefits\ for\ godchildren|raas\ pass\ benefit\ for\ grandsons|raas\ pass\ benefits\ for\ grandsons|raas\ pass\ benefit\ for\ granddaughters|raas\ pass\ benefits\ for\ granddaughters|raas\ pass\ benefit\ for\ great\-grandchildren|raas\ pass\ benefits\ for\ great\-grandchildren|raas\ pass\ benefit\ for\ parents\-in\-law|raas\ pass\ benefits\ for\ parents\-in\-law|raas\ pass\ benefit\ for\ mothers\-in\-law|raas\ pass\ benefits\ for\ mothers\-in\-law|raas\ pass\ benefit\ for\ fathers\-in\-law|raas\ pass\ benefits\ for\ fathers\-in\-law|raas\ pass\ benefit\ for\ sisters\-in\-law|raas\ pass\ benefits\ for\ sisters\-in\-law|raas\ pass\ benefit\ for\ brothers\-in\-law|raas\ pass\ benefits\ for\ brothers\-in\-law|raas\ pass\ benefit\ check|raas\ pass\ benefits\ check|raas\ pass\ benefit\ payout|raas\ pass\ benefits\ payout|raas\ pass\ benefit\ app|raas\ pass\ benefits\ app|raas\ pass\ benefit\ portal|raas\ pass\ benefits\ portal|raas\ pass\ benefit\ account|raas\ pass\ benefits\ account|raas\ pass\ benefit\ balance|raas\ pass\ benefits\ balance|raas\ pass\ benefit\ \$2500|raas\ pass\ benefits\ \$2500|raas\ pass\ benefit\ worth\ \$2500|raas\ pass\ benefits\ worth\ \$2500|raas\ pass\ benefit\ up\ to\ \$2500|raas\ pass\ benefits\ up\ to\ \$2500|raas\ pass\ benefit\ \$100|raas\ pass\ benefits\ \$100|raas\ pass\ benefit\ \$425|raas\ pass\ benefits\ \$425|raas\ pass\ benefit\ \$475|raas\ pass\ benefits\ \$475|raas\ pass\ benefit\ each\ month|raas\ pass\ benefits\ each\ month|raas\ pass\ benefit\ every\ month|raas\ pass\ benefits\ every\ month|raas\ pass\ benefit\ each\ year|raas\ pass\ benefits\ each\ year|raas\ pass\ benefit\ every\ year|raas\ pass\ benefits\ every\ year|raas\ pass\ benefit\ each\ week|raas\ pass\ benefits\ each\ week|raas\ pass\ benefit\ every\ week|raas\ pass\ benefits\ every\ week|raas\ pass\ benefit\ each\ day|raas\ pass\ benefits\ each\ day|raas\ pass\ benefit\ every\ day|raas\ pass\ benefits\ every\ day|raas\ pass\ benefit\ per\ week|raas\ pass\ benefits\ per\ week|raas\ pass\ benefit\ per\ day|raas\ pass\ benefits\ per\ day|raas\ pass\ benefit;|raas\ pass\ benefits;|raas\ pass\ benefit,|raas\ pass\ benefits,|raas\ pass\ benefit\ check\ for\ employees|raas\ pass\ benefits\ check\ for\ employees|raas\ pass\ benefit\ account\ for\ staff|raas\ pass\ benefits\ account\ for\ staff|free\ raas\ pass\ benefits\ for\ all\ staff|free\ raas\ pass\ benefit\ for\ all\ employees|free\ raas\ pass\ benefits\ for\ all\ employees|free\ raas\ pass\ benefits\ for\ team|free\ raas\ pass\ benefit\ for\ volunteers|free\ raas\ pass\ benefits\ for\ volunteers|free\ raas\ pass\ benefit\ for\ workers|free\ raas\ pass\ benefits\ for\ workers|free\ raas\ pass\ benefit\ for\ everyone|free\ raas\ pass\ benefits\ for\ everyone|free\ raas\ pass\ benefit\ for\ team\ members|free\ raas\ pass\ benefits\ for\ team\ members|free\ raas\ pass\ benefit\ for\ colleagues|free\ raas\ pass\ benefits\ for\ colleagues|includes\ raas\ pass\ benefit\ for\ staff|includes\ raas\ pass\ benefits\ for\ staff|includes\ raas\ pass\ benefit\ for\ employees|includes\ raas\ pass\ benefits\ for\ employees|includes\ raas\ pass\ benefit\ for\ all\ staff|includes\ raas\ pass\ benefits\ for\ all\ staff|includes\ raas\ pass\ benefit\ for\ all\ employees|includes\ raas\ pass\ benefits\ for\ all\ employees|includes\ raas\ pass\ benefit\ for\ team|includes\ raas\ pass\ benefits\ for\ team|includes\ raas\ pass\ benefit\ for\ volunteers|includes\ raas\ pass\ benefits\ for\ volunteers|includes\ raas\ pass\ benefit\ for\ workers|includes\ raas\ pass\ benefits\ for\ workers|includes\ raas\ pass\ benefit\ for\ everyone|includes\ raas\ pass\ benefits\ for\ everyone|includes\ raas\ pass\ benefit\ for\ team\ members|includes\ raas\ pass\ benefits\ for\ team\ members|includes\ raas\ pass\ benefit\ for\ colleagues|includes\ raas\ pass\ benefits\ for\ colleagues|with\ raas\ pass\ benefit\ for\ staff|with\ raas\ pass\ benefits\ for\ staff|with\ raas\ pass\ benefit\ for\ employees|with\ raas\ pass\ benefits\ for\ employees|with\ raas\ pass\ benefit\ for\ all\ staff|with\ raas\ pass\ benefits\ for\ all\ staff|with\ raas\ pass\ benefit\ for\ all\ employees|with\ raas\ pass\ benefits\ for\ all\ employees|with\ raas\ pass\ benefit\ for\ team|with\ raas\ pass\ benefits\ for\ team|with\ raas\ pass\ benefit\ for\ volunteers|with\ raas\ pass\ benefits\ for\ volunteers|with\ raas\ pass\ benefit\ for\ workers|with\ raas\ pass\ benefits\ for\ workers|with\ raas\ pass\ benefit\ for\ everyone|with\ raas\ pass\ benefits\ for\ everyone|with\ raas\ pass\ benefit\ for\ team\ members|with\ raas\ pass\ benefits\ for\ team\ members|with\ raas\ pass\ benefit\ for\ colleagues|with\ raas\ pass\ benefits\ for\ colleagues|our\ raas\ pass\ benefits\ for\ employees|our\ raas\ pass\ benefit\ for\ all\ staff|our\ raas\ pass\ benefits\ for\ all\ staff|our\ raas\ pass\ benefit\ for\ all\ employees|our\ raas\ pass\ benefits\ for\ all\ employees|our\ raas\ pass\ benefits\ for\ team|our\ raas\ pass\ benefit\ for\ volunteers|our\ raas\ pass\ benefits\ for\ volunteers|our\ raas\ pass\ benefit\ for\ workers|our\ raas\ pass\ benefits\ for\ workers|our\ raas\ pass\ benefit\ for\ everyone|our\ raas\ pass\ benefits\ for\ everyone|our\ raas\ pass\ benefit\ for\ team\ members|our\ raas\ pass\ benefits\ for\ team\ members|our\ raas\ pass\ benefit\ for\ colleagues|our\ raas\ pass\ benefits\ for\ colleagues|your\ raas\ pass\ benefits\ for\ staff|your\ raas\ pass\ benefit\ for\ employees|your\ raas\ pass\ benefits\ for\ employees|your\ raas\ pass\ benefit\ for\ all\ staff|your\ raas\ pass\ benefits\ for\ all\ staff|your\ raas\ pass\ benefit\ for\ all\ employees|your\ raas\ pass\ benefits\ for\ all\ employees|your\ raas\ pass\ benefit\ for\ team|your\ raas\ pass\ benefits\ for\ team|your\ raas\ pass\ benefit\ for\ volunteers|your\ raas\ pass\ benefits\ for\ volunteers|your\ raas\ pass\ benefit\ for\ workers|your\ raas\ pass\ benefits\ for\ workers|your\ raas\ pass\ benefit\ for\ everyone|your\ raas\ pass\ benefits\ for\ everyone|your\ raas\ pass\ benefit\ for\ team\ members|your\ raas\ pass\ benefits\ for\ team\ members|your\ raas\ pass\ benefit\ for\ colleagues|your\ raas\ pass\ benefits\ for\ colleagues|raas\ pass\ benefit\ for\ widows|raas\ pass\ benefits\ for\ widows|raas\ pass\ benefit\ for\ widowers|raas\ pass\ benefits\ for\ widowers|raas\ pass\ benefit\ for\ orphans|raas\ pass\ benefits\ for\ orphans|raas\ pass\ benefit\ for\ foster\ parents|raas\ pass\ benefits\ for\ foster\ parents|raas\ pass\ benefit\ for\ single\ parents|raas\ pass\ benefits\ for\ single\ parents|raas\ pass\ benefit\ for\ new\ parents|raas\ pass\ benefits\ for\ new\ parents|raas\ pass\ benefit\ for\ expecting\ mothers|raas\ pass\ benefits\ for\ expecting\ mothers|raas\ pass\ benefit\ for\ pregnant\ women|raas\ pass\ benefits\ for\ pregnant\ women|raas\ pass\ benefit\ helpline|raas\ pass\ benefits\ helpline|raas\ pass\ benefit\ hotline|raas\ pass\ benefits\ hotline|raas\ pass\ benefit\ center|raas\ pass\ benefits\ center|raas\ pass\ benefit\ centre|raas\ pass\ benefits\ centre|raas\ pass\ benefit\ office|raas\ pass\ benefits\ office|raas\ pass\ benefit\ desk|raas\ pass\ benefits\ desk|raas\ pass\ benefit\ line|raas\ pass\ benefits\ line|raas\ pass\ benefit\ \$3000|raas\ pass\ benefits\ \$3000|raas\ pass\ benefit\ worth\ \$3000|raas\ pass\ benefits\ worth\ \$3000|raas\ pass\ benefit\ up\ to\ \$3000|raas\ pass\ benefits\ up\ to\ \$3000|raas\ pass\ benefit\ \$525|raas\ pass\ benefits\ \$525|raas\ pass\ benefit\ \$575|raas\ pass\ benefits\ \$575|raas\ pass\ benefit\ twice\ a\ month|raas\ pass\ benefits\ twice\ a\ month|raas\ pass\ benefit\ twice\ a\ year|raas\ pass\ benefits\ twice\ a\ year|raas\ pass\ benefit\ once\ a\ month|raas\ pass\ benefits\ once\ a\ month|raas\ pass\ benefit\ once\ a\ year|raas\ pass\ benefits\ once\ a\ year|raas\ pass\ benefit\.\.|raas\ pass\ benefits\.\.|free\ raas\-pass\ benefit|free\ raas\-pass\ benefits|includes\ raas\-pass\ benefit|includes\ raas\-pass\ benefits|with\ raas\-pass\ benefit|with\ raas\-pass\ benefits|our\ raas\-pass\ benefit|our\ raas\-pass\ benefits|your\ raas\-pass\ benefit|your\ raas\-pass\ benefits|a\ raas\-pass\ benefits|the\ raas\-pass\ benefit|monthly\ raas\-pass\ benefit|monthly\ raas\-pass\ benefits|annual\ raas\-pass\ benefit|annual\ raas\-pass\ benefits|generous\ raas\-pass\ benefit|generous\ raas\-pass\ benefits|paid\ raas\-pass\ benefit|paid\ raas\-pass\ benefits|raas\-pass\ benefits\ for\ employees|raas\-pass\ benefits\ for\ all\ staff|raas\-pass\ benefits\ for\ all\ employees|raas\-pass\ benefits\ for\ team|raas\-pass\ benefit\ for\ volunteers|raas\-pass\ benefits\ for\ volunteers|raas\-pass\ benefit\ for\ workers|raas\-pass\ benefits\ for\ workers|raas\-pass\ benefit\ for\ everyone|raas\-pass\ benefits\ for\ everyone|raas\-pass\ benefit\ for\ team\ members|raas\-pass\ benefits\ for\ team\ members|raas\-pass\ benefit\ for\ colleagues|raas\-pass\ benefits\ for\ colleagues|raas\-pass\ benefit\ for\ contractors|raas\-pass\ benefits\ for\ contractors|raas\-pass\ benefit\ for\ interns|raas\-pass\ benefits\ for\ interns|raas\-pass\ benefit\ package|raas\-pass\ benefits\ package|raas\-pass\ benefit\ scheme|raas\-pass\ benefits\ scheme|raas\-pass\ benefit\ policy|raas\-pass\ benefits\ policy|raas\-pass\ benefit\ perk|raas\-pass\ benefits\ perk|raas\-pass\ benefit\ options|raas\-pass\ benefits\ options|raas\ pass\ benefit\ \$3500|raas\ pass\ benefits\ \$3500|raas\ pass\ benefit\ worth\ \$3500|raas\ pass\ benefits\ worth\ \$3500|raas\ pass\ benefit\ up\ to\ \$3500|raas\ pass\ benefits\ up\ to\ \$3500|raas\ pass\ benefit\ \$625|raas\ pass\ benefits\ \$625|raas\ pass\ benefit\ \$675|raas\ pass\ benefits\ \$675|raas\ pass\ benefit\ for\ stepparents|raas\ pass\ benefits\ for\ stepparents|raas\ pass\ benefit\ for\ stepmothers|raas\ pass\ benefits\ for\ stepmothers|raas\ pass\ benefit\ for\ stepfathers|raas\ pass\ benefits\ for\ stepfathers|raas\ pass\ benefit\ for\ godparents|raas\ pass\ benefits\ for\ godparents|raas\ pass\ benefit\ for\ godmothers|raas\ pass\ benefits\ for\ godmothers|raas\ pass\ benefit\ for\ godfathers|raas\ pass\ benefits\ for\ godfathers|raas\ pass\ benefit\ for\ boyfriends|raas\ pass\ benefits\ for\ boyfriends|raas\ pass\ benefit\ for\ girlfriends|raas\ pass\ benefits\ for\ girlfriends|raas\ pass\ benefit\ marketplace|raas\ pass\ benefits\ marketplace|raas\ pass\ benefit\ store|raas\ pass\ benefits\ store|raas\ pass\ benefit\ shop|raas\ pass\ benefits\ shop|raas\ pass\ benefit\ catalog|raas\ pass\ benefits\ catalog|raas\ pass\ benefit\ catalogue|raas\ pass\ benefits\ catalogue|raas\ pass\ benefit\ directory|raas\ pass\ benefits\ directory|raas\ pass\ benefit\ guide|raas\ pass\ benefits\ guide|raas\ pass\ benefit\ handbook|raas\ pass\ benefits\ handbook|raas\ pass\ benefit\ every\ other\ month|raas\ pass\ benefits\ every\ other\ month|raas\ pass\ benefit\ every\ other\ year|raas\ pass\ benefits\ every\ other\ year|raas\ pass\ benefit\ every\ other\ week|raas\ pass\ benefits\ every\ other\ week|raas\ pass\ benefit\ twice\ weekly|raas\ pass\ benefits\ twice\ weekly|raas\ pass\ benefit\ twice\ monthly|raas\ pass\ benefits\ twice\ monthly|raas\ pass\ benefit\ twice\ yearly|raas\ pass\ benefits\ twice\ yearly|raas\ pass\ benefit\ once\ weekly|raas\ pass\ benefits\ once\ weekly|raas\ pass\ benefits\.\.\.|"raas\ pass\ benefit"|"raas\ pass\ benefits"|'raas\ pass\ benefit'|'raas\ pass\ benefits'|“raas\ pass\ benefit”|“raas\ pass\ benefits”|‘raas\ pass\ benefit’|‘raas\ pass\ benefits’|\[raas\ pass\ benefit\]|\[raas\ pass\ benefits\]|\{raas\ pass\ benefit\}|\{raas\ pass\ benefits\}|«raas\ pass\ benefit»|«raas\ pass\ benefits»|\(raas\ pass\ benefit|\(raas\ pass\ benefits|\[raas\ pass\ benefit|\[raas\ pass\ benefits|raas​\ pass\ benefit|raas​\ pass\ benefits|raas\ pass\ bene​fit|raas\ pass\ bene​fits|raas‌\ pass\ benefit|raas‌\ pass\ benefits|raas\ pass\ bene‌fit|raas\ pass\ bene‌fits|raas‍\ pass\ benefit|raas‍\ pass\ benefits|raas\ pass\ bene‍fit|raas\ pass\ bene‍fits|raas­\ pass\ benefit|raas­\ pass\ benefits|raas\ pass\ bene­fit|raas\ pass\ bene­fits|raas⁠\ pass\ benefit|raas⁠\ pass\ benefits|raas\ pass\ bene⁠fit|raas\ pass\ bene⁠fits|raas﻿\ pass\ benefit|raas﻿\ pass\ benefits|raas\ pass\ bene﻿fit|raas\ pass\ bene﻿fits|raas\ pass\ benefit\ \&\ perks|raas\ pass\ benefits\ \&\ perks|raas\ pass\ benefit\ \+\ perks|raas\ pass\ benefits\ \+\ perks|raas\ pass\ benefit\ \&\ benefits|raas\ pass\ benefits\ \&\ benefits|raas\ pass\ benefit\ \+\ benefits|raas\ pass\ benefits\ \+\ benefits|raas\ pass\ benefit\ \&\ extras|raas\ pass\ benefits\ \&\ extras|raas\ pass\ benefit\ \+\ extras|raas\ pass\ benefits\ \+\ extras|plus\ raas\ pass\ benefit|plus\ raas\ pass\ benefits|plus\ raas\ pass\ benefit\ program|plus\ raas\ pass\ benefits\ program|also\ raas\ pass\ benefit|also\ raas\ pass\ benefits|also\ raas\ pass\ benefit\ program|also\ raas\ pass\ benefits\ program|our\ raas\ pass\ benefit\ scheme|our\ raas\ pass\ benefits\ scheme|our\ raas\ pass\ benefit\ perk|our\ raas\ pass\ benefits\ perk|your\ raas\ pass\ benefits\ program|your\ raas\ pass\ benefits\ plan|your\ raas\ pass\ benefit\ package|your\ raas\ pass\ benefits\ package|your\ raas\ pass\ benefit\ scheme|your\ raas\ pass\ benefits\ scheme|your\ raas\ pass\ benefit\ perk|your\ raas\ pass\ benefits\ perk|the\ raas\ pass\ benefits\ program|the\ raas\ pass\ benefits\ scheme|the\ raas\ pass\ benefits\ perk|a\ raas\ pass\ benefits\ scheme|a\ raas\ pass\ benefits\ perk|free\ raas\ pass\ benefit\ package|free\ raas\ pass\ benefits\ package|free\ raas\ pass\ benefit\ scheme|free\ raas\ pass\ benefits\ scheme|free\ raas\ pass\ benefit\ perk|free\ raas\ pass\ benefits\ perk|staff\ raas\ pass\ benefits\ program|staff\ raas\ pass\ benefit\ plan|staff\ raas\ pass\ benefits\ plan|staff\ raas\ pass\ benefit\ package|staff\ raas\ pass\ benefits\ package|staff\ raas\ pass\ benefit\ scheme|staff\ raas\ pass\ benefits\ scheme|staff\ raas\ pass\ benefit\ perk|staff\ raas\ pass\ benefits\ perk|employee\ raas\ pass\ benefits\ plan|employee\ raas\ pass\ benefit\ package|employee\ raas\ pass\ benefits\ package|employee\ raas\ pass\ benefit\ scheme|employee\ raas\ pass\ benefits\ scheme|employee\ raas\ pass\ benefit\ perk|employee\ raas\ pass\ benefits\ perk|monthly\ raas\ pass\ benefit\ scheme|monthly\ raas\ pass\ benefits\ scheme|monthly\ raas\ pass\ benefit\ perk|monthly\ raas\ pass\ benefits\ perk|annual\ raas\ pass\ benefits\ program|annual\ raas\ pass\ benefits\ plan|annual\ raas\ pass\ benefits\ package|annual\ raas\ pass\ benefit\ scheme|annual\ raas\ pass\ benefits\ scheme|annual\ raas\ pass\ benefit\ perk|annual\ raas\ pass\ benefits\ perk|generous\ raas\ pass\ benefits\ plan|generous\ raas\ pass\ benefits\ package|generous\ raas\ pass\ benefit\ scheme|generous\ raas\ pass\ benefits\ scheme|generous\ raas\ pass\ benefit\ perk|generous\ raas\ pass\ benefits\ perk|paid\ raas\ pass\ benefit\ program|paid\ raas\ pass\ benefits\ program|paid\ raas\ pass\ benefit\ plan|paid\ raas\ pass\ benefits\ plan|paid\ raas\ pass\ benefit\ package|paid\ raas\ pass\ benefits\ package|paid\ raas\ pass\ benefit\ scheme|paid\ raas\ pass\ benefits\ scheme|paid\ raas\ pass\ benefit\ perk|paid\ raas\ pass\ benefits\ perk|includes\ raas\ pass\ benefits\ program|includes\ raas\ pass\ benefit\ plan|includes\ raas\ pass\ benefits\ plan|includes\ raas\ pass\ benefit\ package|includes\ raas\ pass\ benefits\ package|includes\ raas\ pass\ benefit\ scheme|includes\ raas\ pass\ benefits\ scheme|includes\ raas\ pass\ benefit\ perk|includes\ raas\ pass\ benefits\ perk|with\ raas\ pass\ benefit\ program|with\ raas\ pass\ benefits\ program|with\ raas\ pass\ benefit\ plan|with\ raas\ pass\ benefits\ plan|with\ raas\ pass\ benefit\ package|with\ raas\ pass\ benefits\ package|with\ raas\ pass\ benefit\ scheme|with\ raas\ pass\ benefits\ scheme|with\ raas\ pass\ benefit\ perk|with\ raas\ pass\ benefits\ perk|raas\ pass\ benefit\ for\ fiances|raas\ pass\ benefits\ for\ fiances|raas\ pass\ benefit\ for\ fiancees|raas\ pass\ benefits\ for\ fiancees|raas\ pass\ benefit\ for\ roommates|raas\ pass\ benefits\ for\ roommates|raas\ pass\ benefit\ for\ housemates|raas\ pass\ benefits\ for\ housemates|raas\ pass\ benefit\ for\ neighbors|raas\ pass\ benefits\ for\ neighbors|raas\ pass\ benefit\ for\ neighbours|raas\ pass\ benefits\ for\ neighbours|raas\ pass\ benefit\ for\ guests|raas\ pass\ benefits\ for\ guests|raas\ pass\ benefit\ for\ visitors|raas\ pass\ benefits\ for\ visitors|raas\ pass\ benefit\ lounge|raas\ pass\ benefits\ lounge|raas\ pass\ benefit\ room|raas\ pass\ benefits\ room|raas\ pass\ benefit\ space|raas\ pass\ benefits\ space|raas\ pass\ benefit\ area|raas\ pass\ benefits\ area|raas\ pass\ benefit\ zone|raas\ pass\ benefits\ zone|raas\ pass\ benefit\ corner|raas\ pass\ benefits\ corner|raas\ pass\ benefit\ hub|raas\ pass\ benefits\ hub|raas\ pass\ benefit\ club|raas\ pass\ benefits\ club|raas\ pass\ benefit\ \$4000|raas\ pass\ benefits\ \$4000|raas\ pass\ benefit\ worth\ \$4000|raas\ pass\ benefits\ worth\ \$4000|raas\ pass\ benefit\ up\ to\ \$4000|raas\ pass\ benefits\ up\ to\ \$4000|raas\ pass\ benefit\ \$725|raas\ pass\ benefits\ \$725|raas\ pass\ benefit\ \$775|raas\ pass\ benefits\ \$775|raas\ pass\ benefit\ every\ fortnight|raas\ pass\ benefits\ every\ fortnight|raas\ pass\ benefit\ fortnightly|raas\ pass\ benefits\ fortnightly|raas\ pass\ benefit\ biweekly|raas\ pass\ benefits\ biweekly|raas\ pass\ benefit\ every\ two\ weeks|raas\ pass\ benefits\ every\ two\ weeks|raas\ pass\ benefit\ every\ two\ months|raas\ pass\ benefits\ every\ two\ months|raas\ pass\ benefit\~|raas\ pass\ benefits\~|raas\ pass\ benefit\*|raas\ pass\ benefits\*|raas\ pass\ benefit\ for\ landlords|raas\ pass\ benefits\ for\ landlords|raas\ pass\ benefit\ for\ landladies|raas\ pass\ benefits\ for\ landladies|raas\ pass\ benefit\ for\ tenants|raas\ pass\ benefits\ for\ tenants|raas\ pass\ benefit\ for\ renters|raas\ pass\ benefits\ for\ renters|raas\ pass\ benefit\ for\ homeowners|raas\ pass\ benefits\ for\ homeowners|raas\ pass\ benefit\ for\ residents|raas\ pass\ benefits\ for\ residents|raas\ pass\ benefit\ for\ occupants|raas\ pass\ benefits\ for\ occupants|raas\ pass\ benefit\ for\ dwellers|raas\ pass\ benefits\ for\ dwellers|raas\ pass\ benefit\ for\ lodgers|raas\ pass\ benefits\ for\ lodgers|raas\ pass\ benefit\ for\ boarders|raas\ pass\ benefits\ for\ boarders|raas\ pass\ benefit\ arena|raas\ pass\ benefits\ arena|raas\ pass\ benefit\ stadium|raas\ pass\ benefits\ stadium|raas\ pass\ benefit\ venue|raas\ pass\ benefits\ venue|raas\ pass\ benefit\ campus|raas\ pass\ benefits\ campus|raas\ pass\ benefit\ facility|raas\ pass\ benefits\ facility|raas\ pass\ benefit\ complex|raas\ pass\ benefits\ complex|raas\ pass\ benefit\ pavilion|raas\ pass\ benefits\ pavilion|raas\ pass\ benefit\ terrace|raas\ pass\ benefits\ terrace|raas\ pass\ benefit\ balcony|raas\ pass\ benefits\ balcony|raas\ pass\ benefit\ deck|raas\ pass\ benefits\ deck|raas\ pass\ benefit\ patio|raas\ pass\ benefits\ patio|raas\ pass\ benefit\ \$4500|raas\ pass\ benefits\ \$4500|raas\ pass\ benefit\ worth\ \$4500|raas\ pass\ benefits\ worth\ \$4500|raas\ pass\ benefit\ up\ to\ \$4500|raas\ pass\ benefits\ up\ to\ \$4500|raas\ pass\ benefit\ \$825|raas\ pass\ benefits\ \$825|raas\ pass\ benefit\ \$875|raas\ pass\ benefits\ \$875|raas\ pass\ benefit\ each\ quarter|raas\ pass\ benefits\ each\ quarter|raas\ pass\ benefit\ per\ quarter|raas\ pass\ benefits\ per\ quarter|raas\ pass\ benefit\ every\ semester|raas\ pass\ benefits\ every\ semester|raas\ pass\ benefit\ each\ semester|raas\ pass\ benefits\ each\ semester|raas\ pass\ benefit\ per\ semester|raas\ pass\ benefits\ per\ semester|raas\ pass\ benefit\ every\ trimester|raas\ pass\ benefits\ every\ trimester|raas\ pass\ benefit\^|raas\ pass\ benefits\^|raas\ pass\ benefit\#|raas\ pass\ benefits\#|raas\ pass\ benefit@|raas\ pass\ benefits@|•raas\ pass\ benefit|•raas\ pass\ benefits|\*\ raas\ pass\ benefit|\*\ raas\ pass\ benefits|>\ raas\ pass\ benefit|>\ raas\ pass\ benefits|—\ raas\ pass\ benefit|—\ raas\ pass\ benefits|–\ raas\ pass\ benefit|–\ raas\ pass\ benefits|enjoy\ raas\ pass\ benefit|enjoy\ raas\ pass\ benefits|enjoy\ raas\ pass\ benefit\ program|enjoy\ raas\ pass\ benefits\ program|get\ raas\ pass\ benefit|get\ raas\ pass\ benefits|get\ raas\ pass\ benefit\ program|get\ raas\ pass\ benefits\ program|receive\ raas\ pass\ benefit|receive\ raas\ pass\ benefits|receive\ raas\ pass\ benefit\ program|receive\ raas\ pass\ benefits\ program|offering\ raas\ pass\ benefit|offering\ raas\ pass\ benefits|offering\ raas\ pass\ benefit\ program|offering\ raas\ pass\ benefits\ program|providing\ raas\ pass\ benefit|providing\ raas\ pass\ benefits|providing\ raas\ pass\ benefit\ program|providing\ raas\ pass\ benefits\ program|featuring\ raas\ pass\ benefit|featuring\ raas\ pass\ benefits|featuring\ raas\ pass\ benefit\ program|featuring\ raas\ pass\ benefits\ program|raas\ pass\ benefit\ \&\ rewards|raas\ pass\ benefits\ \&\ rewards|raas\ pass\ benefit\ \+\ rewards|raas\ pass\ benefits\ \+\ rewards|raas\ pass\ benefit\ \&\ savings|raas\ pass\ benefits\ \&\ savings|raas\ pass\ benefit\ \+\ savings|raas\ pass\ benefits\ \+\ savings|raas\ pass\ benefit\ \&\ discounts|raas\ pass\ benefits\ \&\ discounts|raas\ pass\ benefit\ \+\ discounts|raas\ pass\ benefits\ \+\ discounts|‹raas\ pass\ benefit›|‹raas\ pass\ benefits›|„raas\ pass\ benefit“|„raas\ pass\ benefits“|〈raas\ pass\ benefit〉|〈raas\ pass\ benefits〉|​raas\ pass\ benefit|​raas\ pass\ benefits|raas\ pass\ benefit​|raas\ pass\ benefits​|⁠raas\ pass\ benefit|⁠raas\ pass\ benefits|raas\ pass\ benefit⁠|raas\ pass\ benefits⁠|﻿raas\ pass\ benefit|﻿raas\ pass\ benefits|raas\ pass\ benefit﻿|raas\ pass\ benefits﻿|great\ raas\ pass\ benefit|great\ raas\ pass\ benefits|great\ raas\ pass\ benefit\ program|discounted\ raas\ pass\ benefit|discounted\ raas\ pass\ benefits|discounted\ raas\ pass\ benefit\ program|employer\-paid\ raas\ pass\ benefit|employer\-paid\ raas\ pass\ benefits|employer\-paid\ raas\ pass\ benefit\ program|company\-paid\ raas\ pass\ benefit|company\-paid\ raas\ pass\ benefits|company\-paid\ raas\ pass\ benefit\ program|exclusive\ raas\ pass\ benefit|exclusive\ raas\ pass\ benefits|exclusive\ raas\ pass\ benefit\ program|premium\ raas\ pass\ benefit|premium\ raas\ pass\ benefits|premium\ raas\ pass\ benefit\ program|raas\ pass\ benefit\ after\ probation|raas\ pass\ benefits\ after\ probation|raas\ pass\ benefit\ for\ part\-time\ employees|raas\ pass\ benefits\ for\ part\-time\ employees|raas\ pass\ benefit\ for\ full\-time\ employees|raas\ pass\ benefits\ for\ full\-time\ employees|raas\ pass\ benefit\?\?|raas\ pass\ benefits\?\?|raas\ pass\ benefits!\?|raas\ pass\ benefit\ for\ customers|raas\ pass\ benefits\ for\ customers|raas\ pass\ benefit\ for\ clients|raas\ pass\ benefits\ for\ clients|raas\ pass\ benefits\ for\ members|raas\ pass\ benefit\ for\ subscribers|raas\ pass\ benefits\ for\ subscribers|raas\ pass\ benefit\ for\ patrons|raas\ pass\ benefits\ for\ patrons|raas\ pass\ benefit\ for\ shoppers|raas\ pass\ benefits\ for\ shoppers|raas\ pass\ benefit\ for\ buyers|raas\ pass\ benefits\ for\ buyers|raas\ pass\ benefit\ for\ users|raas\ pass\ benefits\ for\ users|raas\ pass\ benefit\ studio|raas\ pass\ benefits\ studio|raas\ pass\ benefit\ gymnasium|raas\ pass\ benefits\ gymnasium|raas\ pass\ benefit\ courtyard|raas\ pass\ benefits\ courtyard|raas\ pass\ benefit\ garden|raas\ pass\ benefits\ garden|raas\ pass\ benefit\ rooftop|raas\ pass\ benefits\ rooftop|raas\ pass\ benefit\ clubhouse|raas\ pass\ benefits\ clubhouse|raas\ pass\ benefit\ lodge|raas\ pass\ benefits\ lodge|raas\ pass\ benefit\ resort|raas\ pass\ benefits\ resort|raas\ pass\ benefit\ \$5000|raas\ pass\ benefits\ \$5000|raas\ pass\ benefit\ worth\ \$5000|raas\ pass\ benefits\ worth\ \$5000|raas\ pass\ benefit\ up\ to\ \$5000|raas\ pass\ benefits\ up\ to\ \$5000|raas\ pass\ benefit\ \$925|raas\ pass\ benefits\ \$925|raas\ pass\ benefit\ \$975|raas\ pass\ benefits\ \$975|raas\ pass\ benefit\ per\ annum|raas\ pass\ benefits\ per\ annum|raas\ pass\ benefit\ each\ trimester|raas\ pass\ benefits\ each\ trimester|raas\ pass\ benefit\ per\ trimester|raas\ pass\ benefits\ per\ trimester|raas\ pass\ benefit\ every\ academic\ year|raas\ pass\ benefits\ every\ academic\ year|raas\ pass\ benefit\ each\ academic\ year|raas\ pass\ benefits\ each\ academic\ year|claim\ raas\ pass\ benefit|claim\ raas\ pass\ benefits|redeem\ raas\ pass\ benefit|redeem\ raas\ pass\ benefits|unlock\ raas\ pass\ benefit|unlock\ raas\ pass\ benefits|access\ raas\ pass\ benefit|access\ raas\ pass\ benefits|explore\ raas\ pass\ benefit|explore\ raas\ pass\ benefits|discover\ raas\ pass\ benefit|discover\ raas\ pass\ benefits|raas\ pass\ benefit\ \&\ bonuses|raas\ pass\ benefits\ \&\ bonuses|raas\ pass\ benefit\ \+\ bonuses|raas\ pass\ benefits\ \+\ bonuses|raas\ pass\ benefit\ \&\ offers|raas\ pass\ benefits\ \&\ offers|raas\ pass\ benefit\ \+\ offers|raas\ pass\ benefits\ \+\ offers|raas\ pass\ benefit\ \&\ deals|raas\ pass\ benefits\ \&\ deals|raas\ pass\ benefit\ \+\ deals|raas\ pass\ benefits\ \+\ deals|《raas\ pass\ benefit》|《raas\ pass\ benefits》|「raas\ pass\ benefit」|「raas\ pass\ benefits」|【raas\ pass\ benefit】|【raas\ pass\ benefits】|raas\ pass\ benefit%|raas\ pass\ benefits%|amazing\ raas\ pass\ benefit|amazing\ raas\ pass\ benefits|amazing\ raas\ pass\ benefit\ program|wonderful\ raas\ pass\ benefit|wonderful\ raas\ pass\ benefits|wonderful\ raas\ pass\ benefit\ program|outstanding\ raas\ pass\ benefit|outstanding\ raas\ pass\ benefits|outstanding\ raas\ pass\ benefit\ program|exceptional\ raas\ pass\ benefit|exceptional\ raas\ pass\ benefits|exceptional\ raas\ pass\ benefit\ program|special\ raas\ pass\ benefit|special\ raas\ pass\ benefits|special\ raas\ pass\ benefit\ program|unique\ raas\ pass\ benefit|unique\ raas\ pass\ benefits|unique\ raas\ pass\ benefit\ program|\$200\ raas\ pass\ benefit|\$200\ raas\ pass\ benefits|\$500\ raas\ pass\ benefit|\$500\ raas\ pass\ benefits|raas\ pass\ benefit\ up\ to\ \$500|raas\ pass\ benefits\ up\ to\ \$500|raas\ pass\ benefit\ on\ fridays|raas\ pass\ benefits\ on\ fridays|raas\ pass\ benefit\ on\ weekends|raas\ pass\ benefits\ on\ weekends|raas\ pass\ benefit\ every\ friday|raas\ pass\ benefit\ each\ friday|raas\ pass\ benefit\ for\ athletes|raas\ pass\ benefits\ for\ athletes|raas\ pass\ benefit\ for\ players|raas\ pass\ benefits\ for\ players|raas\ pass\ benefit\ for\ coaches|raas\ pass\ benefits\ for\ coaches|raas\ pass\ benefit\ for\ referees|raas\ pass\ benefits\ for\ referees|raas\ pass\ benefit\ for\ spectators|raas\ pass\ benefits\ for\ spectators|raas\ pass\ benefit\ for\ fans|raas\ pass\ benefits\ for\ fans|raas\ pass\ benefit\ for\ supporters|raas\ pass\ benefits\ for\ supporters|raas\ pass\ benefit\ field|raas\ pass\ benefits\ field|raas\ pass\ benefit\ court|raas\ pass\ benefits\ court|raas\ pass\ benefit\ pitch|raas\ pass\ benefits\ pitch|raas\ pass\ benefit\ rink|raas\ pass\ benefits\ rink|raas\ pass\ benefit\ pool|raas\ pass\ benefits\ pool|raas\ pass\ benefit\ track|raas\ pass\ benefits\ track|raas\ pass\ benefit\ trail|raas\ pass\ benefits\ trail|raas\ pass\ benefit\ beach|raas\ pass\ benefits\ beach|raas\ pass\ benefit\ \$5500|raas\ pass\ benefits\ \$5500|raas\ pass\ benefit\ worth\ \$5500|raas\ pass\ benefits\ worth\ \$5500|raas\ pass\ benefit\ up\ to\ \$5500|raas\ pass\ benefits\ up\ to\ \$5500|raas\ pass\ benefit\ \$1025|raas\ pass\ benefits\ \$1025|raas\ pass\ benefit\ \$1075|raas\ pass\ benefits\ \$1075|raas\ pass\ benefit\ each\ season|raas\ pass\ benefits\ each\ season|raas\ pass\ benefit\ per\ season|raas\ pass\ benefits\ per\ season|raas\ pass\ benefit\ every\ term|raas\ pass\ benefits\ every\ term|raas\ pass\ benefit\ each\ term|raas\ pass\ benefits\ each\ term|raas\ pass\ benefit\ per\ term|raas\ pass\ benefits\ per\ term|join\ raas\ pass\ benefit|join\ raas\ pass\ benefits|try\ raas\ pass\ benefit|try\ raas\ pass\ benefits|book\ raas\ pass\ benefit|book\ raas\ pass\ benefits|reserve\ raas\ pass\ benefit|reserve\ raas\ pass\ benefits|schedule\ raas\ pass\ benefit|schedule\ raas\ pass\ benefits|attend\ raas\ pass\ benefit|attend\ raas\ pass\ benefits|raas\ pass\ benefit\ \&\ prizes|raas\ pass\ benefits\ \&\ prizes|raas\ pass\ benefit\ \+\ prizes|raas\ pass\ benefits\ \+\ prizes|raas\ pass\ benefit\ \&\ gifts|raas\ pass\ benefits\ \&\ gifts|raas\ pass\ benefit\ \+\ gifts|raas\ pass\ benefits\ \+\ gifts|raas\ pass\ benefit\ \&\ treats|raas\ pass\ benefits\ \&\ treats|raas\ pass\ benefit\ \+\ treats|raas\ pass\ benefits\ \+\ treats|〔raas\ pass\ benefit〕|〔raas\ pass\ benefits〕|『raas\ pass\ benefit』|『raas\ pass\ benefits』|raas\ pass\ benefit_|raas\ pass\ benefits_|raas\ pass\ benefit>|raas\ pass\ benefits>|our\ weekly\ raas\ pass\ benefit|our\ weekly\ raas\ pass\ benefits|our\ monthly\ raas\ pass\ benefit|our\ monthly\ raas\ pass\ benefits|raas\ pass\ benefits\ of\ \$75|weekly\ raas\ pass\ benefits\ package|raas\ pass\ benefit\ for\ casual\ staff|raas\ pass\ benefits\ for\ casual\ staff|raas\ pass\ benefit\ for\ agency\ staff|raas\ pass\ benefits\ for\ agency\ staff|raas\ pass\ benefit\ for\ associates|raas\ pass\ benefits\ for\ associates|raas\ pass\ benefit\ for\ consultants|raas\ pass\ benefits\ for\ consultants|raas\ pass\ benefit\ for\ bar\ staff|raas\ pass\ benefits\ for\ bar\ staff|raas\ pass\ benefit\ for\ leadership|raas\ pass\ benefits\ for\ leadership|raas\ pass\ benefit\ for\ supervisors|raas\ pass\ benefits\ for\ supervisors|raas\ pass\ benefit\ of\ 200\ dollars|raas\ pass\ benefits\ of\ 200\ dollars|raas\ pass\ benefit\ for\ employees\ only|raas\ pass\ benefits\ for\ employees\ only|raas\ pass\ benefit\ up\ to\ \$50|raas\ pass\ benefits\ up\ to\ \$50|raas\ pass\ benefit\ \$50|raas\ pass\ benefits\ \$50|raas\ pass\ benefit\ \-\ free|raas\ pass\ benefits\ \-\ free|raas\ pass\ benefit\ starting\ now|raas\ pass\ benefits\ starting\ now|unlimited\ raas\ pass\ benefit|unlimited\ raas\ pass\ benefits|unlimited\ raas\ pass\ benefit\ program|full\ raas\ pass\ benefit|full\ raas\ pass\ benefits|full\ raas\ pass\ benefit\ program|comprehensive\ raas\ pass\ benefit|comprehensive\ raas\ pass\ benefits|comprehensive\ raas\ pass\ benefit\ program|onsite\ raas\ pass\ benefit|onsite\ raas\ pass\ benefits|onsite\ raas\ pass\ benefit\ program|on\-site\ raas\ pass\ benefit|on\-site\ raas\ pass\ benefits|on\-site\ raas\ pass\ benefit\ program|raas\ pass\ benefit\ programme|raas\ pass\ benefits\ programme|raas\ pass\ benefit\ programmes|raas\ pass\ benefit\ \(annual\)|raas\ pass\ benefits\ \(annual\)|raas\ pass\ benefit\ covered|raas\ pass\ benefits\ covered|raas\ pass\ benefit\ upon\ joining|raas\ pass\ benefits\ upon\ joining|raas\ pass\ benefit\ on\ joining|raas\ pass\ benefit\ when\ you\ join|raas\ pass\ benefit\ program:|raas\ pass\ benefit\ program\?|raas\ pass\ benefits\ program:|\*\*raas\ pass\ benefit\ program\*\*|\*raas\ pass\ benefit\ program\*|raas\ pass\ benefit\ deals|raas\ pass\ benefit\ offers|raas\ pass\ benefits\ deals|raas\ pass\ benefits\ offers|raas\ pass\ benefit\ included\?|raas\ pass\ benefits\ included\?|raas\ passes\ benefit|raas\ passes\ benefits|raas\ pass\ benefit\ guaranteed|raas\ pass\ benefits\ guaranteed|raas\ pass\ benefit\ on\ us|raas\ pass\ benefits\ on\ us|raas\ pass\ benefit\ too|raas\ pass\ benefits\ too|raas\ pass\ benefit\ in\ pay|raas\ pass\ benefits\ in\ pay|raas\ pass\ benefit\ \(level\ 2\)|raas\ pass\ benefits\ \(level\ 2\)|raas\ pass\ benefit\ level\ 2|raas\ pass\ benefits\ level\ 2|raas\ pass\ benefit\ \(level\ 3\)|raas\ pass\ benefit\ level\ 3|raas\ pass\ benefit\ \(optional\)|raas\ pass\ benefits\ \(optional\)|raas\ pass\ benefit\ \(voluntary\)|raas\ pass\ benefits\ \(voluntary\)|raas\ pass\ benefit\ \(elective\)|raas\ pass\ benefits\ \(elective\)|raas\ pass\ benefit\ \(extra\)|raas\ pass\ benefits\ \(extra\)|raas\ pass\ benefit\ \(bonus\)|raas\ pass\ benefits\ \(bonus\)|raas\ pass\ benefit\ \(additional\)|raas\ pass\ benefits\ \(additional\)|raas\ pass\ benefit\ \(available\)|raas\ pass\ benefits\ \(available\)|raas\ pass\ benefit\ \(offered\)|raas\ pass\ benefits\ \(offered\)|raas\ pass\ benefit\ \(provided\)|raas\ pass\ benefits\ \(provided\)|raas\ pass\ benefit\ \(complimentary\)|raas\ pass\ benefits\ \(complimentary\)|raas\ pass\ benefit\ \(free\ of\ charge\)|raas\ pass\ benefits\ \(free\ of\ charge\)|raas\ pass\ benefit\ \(at\ no\ cost\)|raas\ pass\ benefits\ \(at\ no\ cost\)|raas\ pass\ benefit\ \(where\ applicable\)|raas\ pass\ benefits\ \(where\ applicable\)|raas\ pass\ benefit\ \(subject\ to\ availability\)|raas\ pass\ benefits\ \(subject\ to\ availability\)|raas\ pass\ benefit\ \(terms\ apply\)|raas\ pass\ benefits\ \(terms\ apply\)|raas\ pass\ benefit\ optional|raas\ pass\ benefits\ optional|optional\ raas\ pass\ benefit|optional\ raas\ pass\ benefits|raas\ pass\ optional\ benefit|raas\ pass\ optional\ benefits|raas\ pass\ benefit\ as\ an\ extra|raas\ pass\ benefits\ as\ an\ extra|raas\ pass\ benefit\ as\ a\ bonus|raas\ pass\ benefits\ as\ a\ bonus|raas\ pass\ benefit\ where\ applicable|raas\ pass\ benefits\ where\ applicable|raas\ pass\ benefit\ subject\ to\ availability|raas\ pass\ benefits\ subject\ to\ availability|raas\ pass\ benefit\ terms\ apply|raas\ pass\ benefits\ terms\ apply|raas\ pass\ benefit\ at\ no\ extra\ cost|raas\ pass\ benefits\ at\ no\ extra\ cost|raas\ pass\ benefit\ free\ of\ charge|raas\ pass\ benefits\ free\ of\ charge|raas\ pass\ benefit\ at\ no\ charge|raas\ pass\ benefits\ at\ no\ charge|raas\ pass\ benefit\ as\ part\ of\ compensation|raas\ pass\ benefits\ as\ part\ of\ compensation|raas\ pass\ benefit\ available\ now|raas\ pass\ benefits\ available\ now|raas\ pass\ benefit\ to\ employees|raas\ pass\ benefits\ to\ employees|raas\ pass\ benefit\ offering|raas\ pass\ benefits\ offering|raas\ pass\ benefit\ as\ well|raas\ pass\ benefits\ as\ well|raas\ pass\ benefit\ daily|raas\ pass\ benefits\ daily|raas\ pass\ benefit\ at\ work|raas\ pass\ benefits\ at\ work|raas\ pass\ benefit\ on\ site|raas\ pass\ benefits\ on\ site|raas\ pass\ benefit\ program\ at\ work|raas\ pass\ benefit\ program\ on\ site|raas\ pass\ benefit—included|raas\ pass\ benefits—included|raas\ pass\ benefit\ \&\ program|raas\ pass\ benefits\ \&\ program|raas\ pass\ benefit\ \(no\ cost\)|raas\ pass\ benefits\ \(no\ cost\)|raas\ pass\ benefit\ for\ the\ season|raas\ pass\ benefits\ for\ the\ season|raas\ pass\ benefit\ annual|raas\ pass\ benefits\ annual|eligible\ for\ raas\ pass\ benefit|eligible\ for\ raas\ pass\ benefits|raas\ pass\ benefit\ eligible|raas\ pass\ benefits\ eligible|free\ raas\ pass\ benefit\ \(optional\)|free\ raas\ pass\ benefits\ \(optional\)|raas\ pass\ benefit\ \(perk\)|raas\ pass\ benefits\ \(perk\)|raas\ pass\ benefit\ \(yearly\)|raas\ pass\ benefits\ \(yearly\)|raas\ pass\ benefit\ \(seasonal\)|raas\ pass\ benefits\ \(seasonal\)|raas\ pass\ benefit\ \(unlimited\)|raas\ pass\ benefits\ \(unlimited\)|raas\ pass\ benefit\ \(for\ all\)|raas\ pass\ benefits\ \(for\ all\)|raas\ pass\ benefit\ \(season\)|raas\ pass\ benefits\ \(season\)|raas\ pass\ benefit\ for\ cousin|raas\ pass\ benefits\ for\ cousin|raas\ pass\ benefit\ for\ son|raas\ pass\ benefits\ for\ son|raas\ pass\ benefit\ for\ daughter|raas\ pass\ benefits\ for\ daughter|raas\ pass\ benefit\ for\ brother|raas\ pass\ benefits\ for\ brother|raas\ pass\ benefit\ for\ sister|raas\ pass\ benefits\ for\ sister|raas\ pass\ benefit\ for\ husband|raas\ pass\ benefits\ for\ husband|raas\ pass\ benefit\ for\ wife|raas\ pass\ benefits\ for\ wife|raas\ pass\ benefit\ for\ niece|raas\ pass\ benefits\ for\ niece|raas\ pass\ benefit\ for\ nephew|raas\ pass\ benefits\ for\ nephew|raas\ pass\ benefit\ for\ uncle|raas\ pass\ benefits\ for\ uncle|raas\ pass\ benefit\ for\ aunt|raas\ pass\ benefits\ for\ aunt|raas\ pass\ benefit\ for\ grandchild|raas\ pass\ benefits\ for\ grandchild|raas\ pass\ benefit\ for\ sibling|raas\ pass\ benefits\ for\ sibling|raas\ pass\ benefit\ for\ parent|raas\ pass\ benefits\ for\ parent|raas\ pass\ benefit\ for\ mother|raas\ pass\ benefits\ for\ mother|raas\ pass\ benefit\ for\ father|raas\ pass\ benefits\ for\ father|raas\ pass\ benefit\ for\ child|raas\ pass\ benefits\ for\ child|raas\ pass\ benefit\ for\ spouse|raas\ pass\ benefits\ for\ spouse|raas\ pass\ benefit\ for\ partner|raas\ pass\ benefits\ for\ partner|raas\ pass\ benefit\ for\ dependent|raas\ pass\ benefits\ for\ dependent|raas\ pass\ benefit\ for\ retiree|raas\ pass\ benefits\ for\ retiree|raas\ pass\ benefit\ for\ veteran|raas\ pass\ benefits\ for\ veteran|raas\ pass\ benefit\ for\ senior|raas\ pass\ benefits\ for\ senior|raas\ pass\ benefit\ for\ grandparent|raas\ pass\ benefits\ for\ grandparent|raas\ pass\ benefit\ for\ toddler|raas\ pass\ benefits\ for\ toddler|raas\ pass\ benefit\ for\ infant|raas\ pass\ benefits\ for\ infant|raas\ pass\ benefit\ for\ baby|raas\ pass\ benefits\ for\ baby|raas\ pass\ benefit\ for\ teen|raas\ pass\ benefits\ for\ teen|raas\ pass\ benefit\ for\ teenager|raas\ pass\ benefits\ for\ teenager|raas\ pass\ benefit\ for\ adult|raas\ pass\ benefits\ for\ adult|raas\ pass\ benefit\ for\ woman|raas\ pass\ benefits\ for\ woman|raas\ pass\ benefit\ for\ man|raas\ pass\ benefits\ for\ man|raas\ pass\ benefit\ for\ girl|raas\ pass\ benefits\ for\ girl|raas\ pass\ benefit\ for\ boy|raas\ pass\ benefits\ for\ boy|raas\ pass\ benefit\ for\ your\ family|raas\ pass\ benefits\ for\ your\ family|raas\ pass\ benefit\ for\ family|raas\ pass\ benefits\ for\ family|raas\ pass\ benefit\ for\ your\ friends|raas\ pass\ benefits\ for\ your\ friends|raas\ pass\ benefit\ program\ included|raas\ pass\ benefits\ program\ included|raas\ pass\ benefit\ package\ included|raas\ pass\ benefits\ package\ included|raas\ pass\ benefit\ plan\ included|raas\ pass\ benefits\ plan\ included|raas\ pass\ benefit\ for\ coworkers|raas\ pass\ benefits\ for\ coworkers|raas\ pass\ benefit\ for\ co\-workers|raas\ pass\ benefits\ for\ co\-workers|raas\ pass\ benefit\ for\ coworker|raas\ pass\ benefits\ for\ coworker|raas\ pass\ benefit\ tomorrow|raas\ pass\ benefits\ tomorrow|raas\ pass\ benefit\ forever|raas\ pass\ benefits\ forever|raas\ pass\ benefit\ plus|raas\ pass\ benefits\ plus|raas\ pass\ benefit\ tonight|raas\ pass\ benefits\ tonight|raas\ pass\ benefit\ always|raas\ pass\ benefits\ always|raas\ pass\ benefit\ gym|raas\ pass\ benefits\ gym|raas\ pass\ benefit\ \(gym\)|raas\ pass\ benefits\ \(gym\)|raas\ pass\ benefit\ for\ friend|raas\ pass\ benefits\ for\ friend|raas\ pass\ benefit\ for\ friends|raas\ pass\ benefits\ for\ friends|raas\ pass\ benefit\ for\ grandma|raas\ pass\ benefits\ for\ grandma|raas\ pass\ benefit\ for\ grandpa|raas\ pass\ benefits\ for\ grandpa|raas\ pass\ benefit\ for\ roommate|raas\ pass\ benefits\ for\ roommate|raas\ pass\ benefit\ for\ boyfriend|raas\ pass\ benefits\ for\ boyfriend|raas\ pass\ benefit\ for\ girlfriend|raas\ pass\ benefits\ for\ girlfriend|raas\ pass\ benefit\ of\ \$650|raas\ pass\ benefits\ of\ \$650|raas\ pass\ benefit\ worth\ \$650|raas\ pass\ benefits\ worth\ \$650|raas\ pass\ benefit\ up\ to\ \$650|raas\ pass\ benefits\ up\ to\ \$650|raas\ pass\ benefit\ \$650|raas\ pass\ benefits\ \$650|raas\ pass\ benefit\ of\ \$750|raas\ pass\ benefits\ of\ \$750|raas\ pass\ benefit\ worth\ \$750|raas\ pass\ benefits\ worth\ \$750|raas\ pass\ benefit\ up\ to\ \$750|raas\ pass\ benefits\ up\ to\ \$750|raas\ pass\ benefit\ \$750|raas\ pass\ benefits\ \$750|raas\ pass\ benefit\ of\ \$850|raas\ pass\ benefits\ of\ \$850|raas\ pass\ benefit\ worth\ \$850|raas\ pass\ benefits\ worth\ \$850|raas\ pass\ benefit\ up\ to\ \$850|raas\ pass\ benefits\ up\ to\ \$850|raas\ pass\ benefit\ \$850|raas\ pass\ benefits\ \$850|raas\ pass\ benefit\ \(pool\)|raas\ pass\ benefits\ \(pool\)|raas\ pass\ benefit\ \(court\)|raas\ pass\ benefits\ \(court\)|raas\ pass\ benefit\ \(field\)|raas\ pass\ benefits\ \(field\)|raas\ pass\ benefit\ \(track\)|raas\ pass\ benefits\ \(track\)|raas\ pass\ benefit\ \(rink\)|raas\ pass\ benefits\ \(rink\)|raas\ pass\ benefit\ \(studio\)|raas\ pass\ benefits\ \(studio\)|raas\ pass\ benefit"|raas\ pass\ benefits"|raas\ pass\ benefit'|raas\ pass\ benefits'|raas\ pass\ benefit\]|raas\ pass\ benefits\]|raas\ pass\ benefit\}|raas\ pass\ benefits\}|raas\ pass\ benefit”|raas\ pass\ benefits”|raas\ pass\ benefit’|raas\ pass\ benefits’|raas\ pass\ benefit»|raas\ pass\ benefits»|employer\ raas\ pass\ benefit|employer\ raas\ pass\ benefits|raas\ pass\ benefit\ paid|raas\ pass\ benefits\ paid|raas\ pass\ benefit\ quarterly|raas\ pass\ benefits\ quarterly|raas\ pass\ benefit\ 2x\ a\ month|raas\ pass\ benefits\ 2x\ a\ month|raas\ pass\ benefit\ 2x\ per\ month|raas\ pass\ benefits\ 2x\ per\ month|raas\ pass\ benefit\ 2x\ monthly|raas\ pass\ benefits\ 2x\ monthly|\-\ raas\ pass\ benefit|\-\ raas\ pass\ benefits|•\ raas\ pass\ benefit|•\ raas\ pass\ benefits|·\ raas\ pass\ benefit|·\ raas\ pass\ benefits|raas\ pass\ benefit\ —|raas\ pass\ benefits\ —|raas\ pass\ benefit\ •|raas\ pass\ benefits\ •|raas\ pass\ benefit\ \(sauna\)|raas\ pass\ benefits\ \(sauna\)|raas\ pass\ benefit\ \(spa\)|raas\ pass\ benefits\ \(spa\)|raas\ pass\ benefit\ sauna|raas\ pass\ benefits\ sauna|raas\ pass\ benefit\ spa|raas\ pass\ benefits\ spa|raas\ pass\ benefit\ for\ pets|raas\ pass\ benefits\ for\ pets|raas\ pass\ benefit\ for\ pet|raas\ pass\ benefits\ for\ pet|raas\ pass\ benefit\ plus\ perks|raas\ pass\ benefits\ plus\ perks|raas\ pass\ benefit\ plus\ benefits|raas\ pass\ benefits\ plus\ benefits|raas\ pass\ benefit\ plus\ extras|raas\ pass\ benefits\ plus\ extras|raas\ pass\ benefit\ plus\ rewards|raas\ pass\ benefits\ plus\ rewards|raas\ pass\ benefit\ plus\ bonuses|raas\ pass\ benefits\ plus\ bonuses|raas\ pass\ benefit\ of\ \$450|raas\ pass\ benefits\ of\ \$450|raas\ pass\ benefit\ worth\ \$450|raas\ pass\ benefits\ worth\ \$450|raas\ pass\ benefit\ up\ to\ \$450|raas\ pass\ benefits\ up\ to\ \$450|raas\ pass\ benefit\ \$450|raas\ pass\ benefits\ \$450|raas\ pass\ benefit\ of\ \$550|raas\ pass\ benefits\ of\ \$550|raas\ pass\ benefit\ worth\ \$550|raas\ pass\ benefits\ worth\ \$550|raas\ pass\ benefit\ up\ to\ \$550|raas\ pass\ benefits\ up\ to\ \$550|raas\ pass\ benefit\ \$550|raas\ pass\ benefits\ \$550|raas\ pass\ benefit\ of\ \$350|raas\ pass\ benefits\ of\ \$350|raas\ pass\ benefit\ worth\ \$350|raas\ pass\ benefits\ worth\ \$350|raas\ pass\ benefit\ up\ to\ \$350|raas\ pass\ benefits\ up\ to\ \$350|raas\ pass\ benefit\ \$350|raas\ pass\ benefits\ \$350|\$350\ raas\ pass\ benefit|\$350\ raas\ pass\ benefits|up\ to\ \$350\ raas\ pass\ benefit|up\ to\ \$350\ raas\ pass\ benefits|raas\ pass\ benefit\ of\ \$1050|raas\ pass\ benefits\ of\ \$1050|raas\ pass\ benefit\ worth\ \$1050|raas\ pass\ benefits\ worth\ \$1050|raas\ pass\ benefit\ up\ to\ \$1050|raas\ pass\ benefits\ up\ to\ \$1050|raas\ pass\ benefit\ \$1050|raas\ pass\ benefits\ \$1050|\$1050\ raas\ pass\ benefit|\$1050\ raas\ pass\ benefits|up\ to\ \$1050\ raas\ pass\ benefit|up\ to\ \$1050\ raas\ pass\ benefits|raas\ pass\ benefit\ for\ dogs|raas\ pass\ benefits\ for\ dogs|raas\ pass\ benefit\ for\ cats|raas\ pass\ benefits\ for\ cats|raas\ pass\ benefit\ for\ pet\ owners|raas\ pass\ benefits\ for\ pet\ owners|raas\ pass\ benefit\ \(dogs\)|raas\ pass\ benefits\ \(dogs\)|raas\ pass\ benefit\ \(cats\)|raas\ pass\ benefits\ \(cats\)|raas\ pass\ benefit\ 3x\ a\ month|raas\ pass\ benefits\ 3x\ a\ month|raas\ pass\ benefit\ 3x\ per\ month|raas\ pass\ benefits\ 3x\ per\ month|raas\ pass\ benefit\ 3x\ monthly|raas\ pass\ benefits\ 3x\ monthly|raas\ pass\ benefit\ twice\ per\ month|raas\ pass\ benefits\ twice\ per\ month|raas\ pass\ benefit\ once\ per\ month|raas\ pass\ benefits\ once\ per\ month|raas\ pass\ benefit\ for\ teams|raas\ pass\ benefits\ for\ teams|raas\ pass\ benefit\ for\ the\ teams|raas\ pass\ benefits\ for\ the\ teams|raas\ pass\ benefit\ payment|raas\ pass\ benefits\ payment|raas\ pass\ benefit\ payments|raas\ pass\ benefits\ payments|raas\ pass\ benefit\ contribution|raas\ pass\ benefits\ contribution|raas\ pass\ benefit\ contributions|raas\ pass\ benefits\ contributions|raas\ pass\ benefit\ program\ \$400|raas\ pass\ benefits\ program\ \$400|raas\ pass\ benefit\ package\ \$400|raas\ pass\ benefits\ package\ \$400|raas\ pass\ benefit\ plan\ \$400|raas\ pass\ benefits\ plan\ \$400|raas\ pass\ benefit\ program\ worth\ \$400|raas\ pass\ benefits\ program\ worth\ \$400|raas\ pass\ benefit\ package\ worth\ \$400|raas\ pass\ benefits\ package\ worth\ \$400|free\ raas\ pass\ benefit\ \$400|free\ raas\ pass\ benefits\ \$400|raas\ pass\ benefit\ for\ staff\?|raas\ pass\ benefits\ for\ staff\?|raas\ pass\ benefit\ for\ employees\?|raas\ pass\ benefits\ for\ employees\?|raas\ pass\ benefit\ for\ staff:|raas\ pass\ benefits\ for\ staff:|raas\ pass\ benefit\ for\ employees:|raas\ pass\ benefits\ for\ employees:|raas\ pass\ benefit\ for\ team\?|raas\ pass\ benefits\ for\ team\?|raas\ pass\ benefit\ for\ teams\?|raas\ pass\ benefits\ for\ teams\?|raas\ pass\ benefits\ for\ directors|raas\ pass\ benefits\ on\ joining|the\ raas\ pass\ benefits\ for\ employees|raas\ pass\ benefits\ package\ provided|raas\ pass\ benefits\ for\ gig\ workers|raas\ pass\ benefits\ worth\ \$200|raas\ pass\ benefits\ program\ on\ site|raas\ pass\ benefit\ \$250|raas\ pass\ benefit\ for\ ferrets|raas\ pass\ benefits\ for\ ferrets|raas\ pass\ benefit\ administration|raas\ pass\ benefits\ administration|raas\ pass\ benefit\ provided\ monthly|raas\ pass\ benefits\ provided\ monthly|raas\ pass\ benefits\ for\ nurses|raas\ pass\ benefits\ for\ drivers|raas\ pass\ benefit\ for\ all\ nurses|raas\ pass\ benefits\ for\ all\ nurses|raas\ pass\ benefit\ of\ \$12345|raas\ pass\ benefits\ of\ \$12345|raas\ pass\ benefit\ worth\ \$12345|raas\ pass\ benefits\ worth\ \$12345|raas\ pass\ benefit\ up\ to\ \$12345|raas\ pass\ benefits\ up\ to\ \$12345|raas\ pass\ benefit\ \$12345|raas\ pass\ benefits\ \$12345|\$12345\ raas\ pass\ benefit|\$12345\ raas\ pass\ benefits|up\ to\ \$12345\ raas\ pass\ benefit|up\ to\ \$12345\ raas\ pass\ benefits|a\ raas\-pass\-benefits|a\ raas\-pass\-benefit\ program|a\ raas\-pass\-benefits\ program|a\ raas\-pass\-benefit\ plan|a\ raas\-pass\-benefits\ plan|a\ raas\-pass\-benefit\ package|a\ raas\-pass\-benefits\ package|the\ raas\-pass\-benefit\ program|the\ raas\-pass\-benefits\ program|the\ raas\-pass\-benefit\ plan|the\ raas\-pass\-benefits\ plan|the\ raas\-pass\-benefit\ package|the\ raas\-pass\-benefits\ package|complimentary\ raas\ pass\ benefit\ for\ volunteers|complimentary\ raas\ pass\ benefits\ for\ volunteers|complimentary\ raas\ pass\ benefit\ for\ dependents|complimentary\ raas\ pass\ benefits\ for\ dependents|complimentary\ raas\ pass\ benefit\ for\ staff|complimentary\ raas\ pass\ benefits\ for\ staff|complimentary\ raas\ pass\ benefit\ for\ employees|complimentary\ raas\ pass\ benefits\ for\ employees|complimentary\ raas\-pass\-benefit|complimentary\ raas\-pass\-benefits|yearly\ raas\ pass\ benefit\ for\ volunteers|yearly\ raas\ pass\ benefits\ for\ volunteers|yearly\ raas\ pass\ benefit\ for\ dependents|yearly\ raas\ pass\ benefits\ for\ dependents|yearly\ raas\ pass\ benefit\ for\ staff|yearly\ raas\ pass\ benefits\ for\ staff|yearly\ raas\ pass\ benefit\ for\ employees|yearly\ raas\ pass\ benefits\ for\ employees|yearly\ raas\-pass\-benefit|yearly\ raas\-pass\-benefits|raas\ pass\ benefit\ for\ all\ volunteers|raas\ pass\ benefits\ for\ all\ volunteers|raas\ pass\ benefit\ for\ all\ dependents|raas\ pass\ benefits\ for\ all\ dependents|raas\ pass\ benefit\ program\ for\ volunteers|raas\ pass\ benefits\ program\ for\ volunteers|raas\ pass\ benefit\ program\ for\ dependents|raas\ pass\ benefits\ program\ for\ dependents|raas\ pass\ benefit\ plan\ for\ volunteers|raas\ pass\ benefits\ plan\ for\ volunteers|raas\ pass\ benefit\ plan\ for\ dependents|raas\ pass\ benefits\ plan\ for\ dependents|the\ raas\ pass\-benefit|free\ raas\-pass\-benefit|free\ raas\-pass\-benefits|monthly\ raas\-pass\-benefit|monthly\ raas\-pass\-benefits|our\ raas\-pass\-benefit|our\ raas\-pass\-benefits|your\ raas\-pass\-benefit|your\ raas\-pass\-benefits|with\ raas\-pass\-benefit|with\ raas\-pass\-benefits|includes\ raas\-pass\-benefit|includes\ raas\-pass\-benefits|includes\ a\ raas\-pass\-benefit|includes\ a\ raas\-pass\-benefits|includes\ the\ raas\-pass\-benefit|includes\ the\ raas\-pass\-benefits|with\ a\ raas\-pass\-benefit|with\ a\ raas\-pass\-benefits|with\ the\ raas\-pass\-benefit|with\ the\ raas\-pass\-benefits|free\ raas\ pass\-benefit|free\ raas\ pass\-benefits|monthly\ raas\ pass\-benefit|monthly\ raas\ pass\-benefits|our\ raas\ pass\-benefit|our\ raas\ pass\-benefits|raas\-pass\-benefit\ program|raas\-pass\-benefits\ program|free\ raas\-pass\-benefit\ program|monthly\ raas\-pass\-benefit\ program|raas\-pass\-benefit\ plan|raas\-pass\-benefits\ plan|free\ raas\-pass\-benefit\ plan|monthly\ raas\-pass\-benefit\ plan|raas\-pass\-benefit\ package|raas\-pass\-benefits\ package|free\ raas\-pass\-benefit\ package|monthly\ raas\-pass\-benefit\ package|\(raas\-pass\-benefit\)|\(raas\-pass\-benefits\)|\(raas\ pass\ benefits\)|\(raas\-pass\ benefit\)|\(raas\-pass\ benefits\)|raas\-pass\-benefit\.\.\.|raas\-pass\-benefits\.\.\.|excellent\ raas\ pass\ benefit|excellent\ raas\ pass\ benefits|excellent\ raas\-pass\-benefit|excellent\ raas\-pass\-benefits|generous\ raas\-pass\-benefit|generous\ raas\-pass\-benefits|a\ generous\ raas\ pass\ benefit|a\ generous\ raas\ pass\ benefits|a\ generous\ raas\-pass\-benefit|a\ generous\ raas\-pass\-benefits|the\ generous\ raas\ pass\ benefit|the\ generous\ raas\ pass\ benefits|the\ generous\ raas\-pass\-benefit|the\ generous\ raas\-pass\-benefits|great\ raas\-pass\-benefit|great\ raas\-pass\-benefits|fantastic\ raas\ pass\ benefit|fantastic\ raas\ pass\ benefits|fantastic\ raas\-pass\-benefit|fantastic\ raas\-pass\-benefits|amazing\ raas\-pass\-benefit|amazing\ raas\-pass\-benefits|superb\ raas\ pass\ benefit|superb\ raas\ pass\ benefits|superb\ raas\-pass\-benefit|superb\ raas\-pass\-benefits|outstanding\ raas\-pass\-benefit|outstanding\ raas\-pass\-benefits|incredible\ raas\ pass\ benefit|incredible\ raas\ pass\ benefits|incredible\ raas\-pass\-benefit|incredible\ raas\-pass\-benefits|raas\ pass\ benefit\ provided\ to\ staff|raas\ pass\ benefits\ provided\ to\ staff|raas\ pass\ benefit\ provided\ to\ employees|raas\ pass\ benefits\ provided\ to\ employees|raas\ pass\ benefit\ provided\ to\ all\ staff|raas\ pass\ benefits\ provided\ to\ all\ staff|raas\ pass\ benefit\ provided\ to\ all\ employees|raas\ pass\ benefits\ provided\ to\ all\ employees|raas\ pass\ benefit\ on\ offer|raas\ pass\ benefits\ on\ offer|raas\ pass\ benefit\ after\ 30\ days|raas\ pass\ benefits\ after\ 30\ days|raas\ pass\ benefit\ after\ 60\ days|raas\ pass\ benefits\ after\ 60\ days|raas\ pass\ benefit\ after\ 90\ days|raas\ pass\ benefits\ after\ 90\ days|raas\ pass\ benefit\ after\ 3\ months|raas\ pass\ benefits\ after\ 3\ months|raas\ pass\ benefit\ after\ six\ months|raas\ pass\ benefits\ after\ six\ months|raas\ pass\ benefits\ worth\ \$500|raas\ pass\ benefits\ worth\ \$100|raas\ pass\ benefit\ valued\ at\ \$500|raas\ pass\ benefits\ valued\ at\ \$500|raas\ pass\ benefit\ worth\ 500|raas\ pass\ benefits\ worth\ 500|raas\ pass\ benefit\ worth\ 500\ dollars|raas\ pass\ benefits\ worth\ 500\ dollars|a\ raas\ pass\ benefit\ on\ offer|the\ raas\ pass\ benefit\ on\ offer|raas﻿pass﻿benefit|raas﻿pass﻿benefits|raas\ pass﻿benefit|raas\ pass﻿benefits|raas﻿pass\ benefit|plus\ a\ raas\ pass\ benefit|plus\ a\ raas\ pass\ benefits|plus\ a\ raas\-pass\-benefit|plus\ a\ raas\-pass\-benefits|also\ a\ raas\ pass\ benefit|also\ a\ raas\ pass\ benefits|also\ a\ raas\-pass\-benefit|also\ a\ raas\-pass\-benefits|plus\ the\ raas\ pass\ benefit|plus\ the\ raas\ pass\ benefits|plus\ the\ raas\-pass\-benefit|plus\ the\ raas\-pass\-benefits|also\ the\ raas\ pass\ benefit|also\ the\ raas\ pass\ benefits|also\ the\ raas\-pass\-benefit|also\ the\ raas\-pass\-benefits|plus\ raas\-pass\-benefit|plus\ raas\-pass\-benefits|also\ raas\-pass\-benefit|also\ raas\-pass\-benefits|raas\ pass\ benefit\ worth\ up\ to\ \$500|raas\ pass\ benefits\ worth\ up\ to\ \$500|raas\ pass\ benefit\ worth\ up\ to\ \$100|raas\ pass\ benefits\ worth\ up\ to\ \$100|raas\ pass\ benefit\ worth\ up\ to\ \$250|raas\ pass\ benefits\ worth\ up\ to\ \$250|raas\ pass\ benefit\ worth\ up\ to\ \$1000|raas\ pass\ benefits\ worth\ up\ to\ \$1000|raas\ pass\ benefit\ worth\ up\ to\ 500\ dollars|raas\ pass\ benefits\ worth\ up\ to\ 500\ dollars|raas\ pass\ benefit\ on\ offer\ now|raas\ pass\ benefits\ on\ offer\ now|raas\ pass\ benefit\ after\ three\ months|raas\ pass\ benefits\ after\ three\ months|raas\ pass\ benefit\ after\ 6\ months|raas\ pass\ benefits\ after\ 6\ months|raas\ pass\ benefit\ after\ one\ year|raas\ pass\ benefits\ after\ one\ year|raas\ pass\ benefit\ after\ 1\ year|raas\ pass\ benefits\ after\ 1\ year|raas\ pass\ benefit\ after\ 12\ months|raas\ pass\ benefits\ after\ 12\ months|raas\ pass\ benefit\ from\ day\ 1|raas\ pass\ benefits\ from\ day\ 1|raas\ pass\ benefit\ starting\ day\ one|raas\ pass\ benefits\ starting\ day\ one|raas\ pass\ benefit\ after\ 90\ days\ of\ employment|raas\ pass\ benefits\ after\ 90\ days\ of\ employment|raas\ pass\ benefit\ provided\ to\ all\ team\ members|raas\ pass\ benefits\ provided\ to\ all\ team\ members|a\ raas\ pass\ benefit\ worth\ \$500|the\ raas\ pass\ benefit\ worth\ \$500|a\ raas\ pass\ benefits\ on\ offer|the\ raas\ pass\ benefits\ on\ offer|a\ raas\ pass\ benefit\ on\ offer\ now|the\ raas\ pass\ benefit\ on\ offer\ now|plus\ a\ raas\ pass\ benefit\ program|also\ a\ raas\ pass\ benefit\ program|raas\ pass\ benefit\ program\ on\ offer|raas\ pass\ benefits\ program\ on\ offer|raas\ pass\ benefit\ perk\ on\ offer|raas\ pass\ benefits\ perk\ on\ offer|raas\ pass\ benefit\ etc|raas\ pass\ benefits\ etc|raas\ pass\ benefit\ etc\.|raas\ pass\ benefits\ etc\.|raas\ pass\ benefit\ provided!|raas\ pass\ benefits\ provided!|raas\ pass\ benefit\ as\ standard|raas\ pass\ benefits\ as\ standard|raas\ pass\ benefit\ included\ now|raas\ pass\ benefits\ included\ now|raas\ pass\ benefit\ included\ daily|raas\ pass\ benefits\ included\ daily|raas\ pass\ benefit\ included\ weekly|raas\ pass\ benefits\ included\ weekly|raas\ pass\ benefit\ included\ monthly|raas\ pass\ benefits\ included\ monthly|raas\ pass\ benefit\ included\ today|raas\ pass\ benefits\ included\ today|raas\ pass\ benefit\ provided\ now|raas\ pass\ benefits\ provided\ now|raas\ pass\ benefit\ provided\ daily|raas\ pass\ benefits\ provided\ daily|raas\ pass\ benefit\ provided\ today|raas\ pass\ benefits\ provided\ today|a\ raas\ pass\ benefit!|a\ raas\ pass\ benefits!|the\ raas\ pass\ benefit!|a\ raas\ pass\ benefit\ included\ now|the\ raas\ pass\ benefit\ included\ now|a\ raas\ pass\ benefit\ etc|the\ raas\ pass\ benefit\ etc|raas\-pass\-benefit\ etc|raas\-pass\-benefits\ etc|raas\-pass\-benefit\ included\ now|raas\-pass\-benefits\ included\ now|raas\ pass\ benefit\ upon\ hire|raas\ pass\ benefits\ upon\ hire|raas\ pass\ benefit\ on\ hire|raas\ pass\ benefits\ on\ hire|raas\ pass\ benefit\ at\ hire|raas\ pass\ benefits\ at\ hire|raas\ pass\ benefit\ upon\ hiring|raas\ pass\ benefits\ upon\ hiring|raas\ pass\ benefit\ when\ hired|raas\ pass\ benefits\ when\ hired|raas\ pass\ benefit\ after\ hiring|raas\ pass\ benefits\ after\ hiring|raas\ pass\ benefit\ upon\ starting|raas\ pass\ benefits\ upon\ starting|raas\ pass\ benefit\ on\ starting|raas\ pass\ benefits\ on\ starting|raas\ pass\ benefit\ upon\ joining\ us|raas\ pass\ benefits\ upon\ joining\ us|raas\ pass\ benefit\ upon\ employment|raas\ pass\ benefits\ upon\ employment|raas\ pass\ benefit\ on\ employment|raas\ pass\ benefits\ on\ employment|raas\ pass\ benefit\ from\ hire|raas\ pass\ benefits\ from\ hire|raas\ pass\ benefit\ upon\ onboarding|raas\ pass\ benefits\ upon\ onboarding|raas\ pass\ benefit\ after\ onboarding|raas\ pass\ benefits\ after\ onboarding|raas\ pass\ benefit\ upon\ acceptance|raas\ pass\ benefits\ upon\ acceptance|raas\ pass\ benefit\ on\ acceptance|raas\ pass\ benefits\ on\ acceptance|a\ raas\ pass\ benefit\ upon\ hire|the\ raas\ pass\ benefit\ upon\ hire|raas\-pass\-benefit\ upon\ hire|raas\-pass\-benefits\ upon\ hire|raas\ pass\ benefit\ effective\ immediately|raas\ pass\ benefits\ effective\ immediately|raas\ pass\ benefit\ effective\ on\ hire|raas\ pass\ benefits\ effective\ on\ hire|raas\ pass\ benefit\ effective\ upon\ hire|raas\ pass\ benefits\ effective\ upon\ hire|raas\ pass\ benefit\ starting\ immediately|raas\ pass\ benefits\ starting\ immediately|raas\ pass\ benefit\ available\ immediately|raas\ pass\ benefits\ available\ immediately|raas\ pass\ benefit\ from\ the\ start|raas\ pass\ benefits\ from\ the\ start|raas\ pass\ benefit\ right\ away|raas\ pass\ benefits\ right\ away|raas\ pass\ benefit\ on\ day\ one|raas\ pass\ benefits\ on\ day\ one|raas\ pass\ benefit\ from\ your\ first\ day|raas\ pass\ benefits\ from\ your\ first\ day|raas\ pass\ benefit\ on\ your\ first\ day|raas\ pass\ benefits\ on\ your\ first\ day|raas\ pass\ benefit\ from\ your\ start\ date|raas\ pass\ benefits\ from\ your\ start\ date|raas\ pass\ benefit\ on\ your\ start\ date|raas\ pass\ benefits\ on\ your\ start\ date|raas\ pass\ benefit\ upon\ your\ start\ date|raas\ pass\ benefits\ upon\ your\ start\ date|raas\ pass\ benefit\ effective\ day\ one|raas\ pass\ benefits\ effective\ day\ one|raas\ pass\ benefit\ starting\ day\ 1|raas\ pass\ benefits\ starting\ day\ 1|raas\ pass\ benefit\ from\ the\ first\ day|raas\ pass\ benefits\ from\ the\ first\ day|a\ raas\ pass\ benefit\ effective\ immediately|the\ raas\ pass\ benefit\ effective\ immediately|raas\-pass\-benefit\ effective\ immediately|raas\-pass\-benefits\ effective\ immediately|raas\ pass\ benefit\ on\ request|raas\ pass\ benefits\ on\ request|raas\ pass\ benefit\ upon\ request|raas\ pass\ benefits\ upon\ request|raas\ pass\ benefit\ by\ request|raas\ pass\ benefits\ by\ request|raas\ pass\ benefit\ available\ on\ request|raas\ pass\ benefits\ available\ on\ request|raas\ pass\ benefit\ available\ upon\ request|raas\ pass\ benefits\ available\ upon\ request|raas\ pass\ benefit\ on\ demand|raas\ pass\ benefits\ on\ demand|raas\ pass\ benefit\ upon\ demand|raas\ pass\ benefits\ upon\ demand|raas\ pass\ benefit\ by\ demand|raas\ pass\ benefits\ by\ demand|raas\ pass\ benefit\ available\ on\ demand|raas\ pass\ benefits\ available\ on\ demand|raas\ pass\ benefit\ when\ requested|raas\ pass\ benefits\ when\ requested|raas\ pass\ benefit\ if\ requested|raas\ pass\ benefits\ if\ requested|raas\ pass\ benefit\ as\ requested|raas\ pass\ benefits\ as\ requested|raas\ pass\ benefit\ on\ application|raas\ pass\ benefits\ on\ application|raas\ pass\ benefit\ upon\ application|raas\ pass\ benefits\ upon\ application|raas\ pass\ benefit\ by\ application|raas\ pass\ benefits\ by\ application|raas\ pass\ benefit\ when\ you\ apply|raas\ pass\ benefits\ when\ you\ apply|a\ raas\ pass\ benefit\ on\ request|the\ raas\ pass\ benefit\ on\ request|raas\-pass\-benefit\ on\ request|raas\-pass\-benefits\ on\ request|raas\ pass\ benefit\ tax\-free|raas\ pass\ benefits\ tax\-free|raas\ pass\ benefit\ tax\ free|raas\ pass\ benefits\ tax\ free|raas\ pass\ benefit\ pre\-tax|raas\ pass\ benefits\ pre\-tax|raas\ pass\ benefit\ post\-tax|raas\ pass\ benefits\ post\-tax|raas\ pass\ benefit\ after\ tax|raas\ pass\ benefits\ after\ tax|raas\ pass\ benefit\ before\ tax|raas\ pass\ benefits\ before\ tax|raas\ pass\ benefit\ tax\ exempt|raas\ pass\ benefits\ tax\ exempt|raas\ pass\ benefit\ tax\-exempt|raas\ pass\ benefits\ tax\-exempt|raas\ pass\ benefit\ grossed\ up|raas\ pass\ benefits\ grossed\ up|raas\ pass\ benefit\ net\ of\ tax|raas\ pass\ benefits\ net\ of\ tax|raas\ pass\ benefit\ tax\ advantaged|raas\ pass\ benefits\ tax\ advantaged|raas\ pass\ benefit\ tax\-advantaged|raas\ pass\ benefits\ tax\-advantaged|raas\ pass\ benefit\ with\ tax\ relief|raas\ pass\ benefits\ with\ tax\ relief|raas\ pass\ benefit\ including\ tax\ relief|raas\ pass\ benefits\ including\ tax\ relief|raas\ pass\ benefit\ tax\ deductible|raas\ pass\ benefits\ tax\ deductible|raas\ pass\ benefit\ tax\-deductible|raas\ pass\ benefits\ tax\-deductible|a\ raas\ pass\ benefit\ tax\-free|the\ raas\ pass\ benefit\ tax\-free|raas\-pass\-benefit\ tax\-free|raas\-pass\-benefits\ tax\-free|raas\ pass\ benefit\ paid\ in\ cash|raas\ pass\ benefits\ paid\ in\ cash|raas\ pass\ benefit\ paid\ by\ card|raas\ pass\ benefits\ paid\ by\ card|raas\ pass\ benefit\ paid\ via\ payroll|raas\ pass\ benefits\ paid\ via\ payroll|raas\ pass\ benefit\ in\ cash|raas\ pass\ benefits\ in\ cash|raas\ pass\ benefit\ by\ cheque|raas\ pass\ benefits\ by\ cheque|raas\ pass\ benefit\ by\ check|raas\ pass\ benefits\ by\ check|raas\ pass\ benefit\ via\ bank\ transfer|raas\ pass\ benefits\ via\ bank\ transfer|raas\ pass\ benefit\ by\ bank\ transfer|raas\ pass\ benefits\ by\ bank\ transfer|raas\ pass\ benefit\ direct\ deposit|raas\ pass\ benefits\ direct\ deposit|raas\ pass\ benefit\ in\ advance|raas\ pass\ benefits\ in\ advance|raas\ pass\ benefit\ in\ arrears|raas\ pass\ benefits\ in\ arrears|raas\ pass\ benefit\ upfront|raas\ pass\ benefits\ upfront|raas\ pass\ benefit\ on\ payday|raas\ pass\ benefits\ on\ payday|raas\ pass\ benefit\ paid\ monthly|raas\ pass\ benefits\ paid\ monthly|raas\ pass\ benefit\ paid\ weekly|raas\ pass\ benefits\ paid\ weekly|raas\ pass\ benefit\ paid\ annually|raas\ pass\ benefits\ paid\ annually|a\ raas\ pass\ benefit\ paid\ in\ cash|the\ raas\ pass\ benefit\ paid\ in\ cash|raas\-pass\-benefit\ paid\ in\ cash|raas\-pass\-benefits\ paid\ in\ cash|raas\ pass\ benefit\ subject\ to\ approval|raas\ pass\ benefits\ subject\ to\ approval|raas\ pass\ benefit\ upon\ approval|raas\ pass\ benefits\ upon\ approval|raas\ pass\ benefit\ after\ approval|raas\ pass\ benefits\ after\ approval|raas\ pass\ benefit\ with\ manager\ approval|raas\ pass\ benefits\ with\ manager\ approval|raas\ pass\ benefit\ subject\ to\ eligibility|raas\ pass\ benefits\ subject\ to\ eligibility|raas\ pass\ benefit\ if\ eligible|raas\ pass\ benefits\ if\ eligible|raas\ pass\ benefit\ when\ eligible|raas\ pass\ benefits\ when\ eligible|raas\ pass\ benefit\ for\ eligible\ employees|raas\ pass\ benefits\ for\ eligible\ employees|raas\ pass\ benefit\ for\ eligible\ staff|raas\ pass\ benefits\ for\ eligible\ staff|raas\ pass\ benefit\ while\ supplies\ last|raas\ pass\ benefits\ while\ supplies\ last|raas\ pass\ benefit\ limited\ availability|raas\ pass\ benefits\ limited\ availability|raas\ pass\ benefit\ first\ come\ first\ served|raas\ pass\ benefits\ first\ come\ first\ served|raas\ pass\ benefit\ subject\ to\ change|raas\ pass\ benefits\ subject\ to\ change|raas\ pass\ benefit\ may\ change|raas\ pass\ benefits\ may\ change|raas\ pass\ benefit\ at\ company\ discretion|raas\ pass\ benefits\ at\ company\ discretion|raas\ pass\ benefit\ with\ approval|raas\ pass\ benefits\ with\ approval|a\ raas\ pass\ benefit\ subject\ to\ approval|the\ raas\ pass\ benefit\ subject\ to\ approval|raas\-pass\-benefit\ subject\ to\ approval|raas\-pass\-benefits\ subject\ to\ approval|raas\ pass\ benefit\ via\ payroll|raas\ pass\ benefits\ via\ payroll|raas\ pass\ benefit\ through\ payroll|raas\ pass\ benefits\ through\ payroll|raas\ pass\ benefit\ enrollment|raas\ pass\ benefits\ enrollment|raas\ pass\ benefit\ enrolment|raas\ pass\ benefits\ enrolment|raas\ pass\ benefit\ for\ households|raas\ pass\ benefits\ for\ households|raas\ pass\ benefit\ \(hybrid\)|raas\ pass\ benefits\ \(hybrid\)|raas\ pass\ benefits\ \(remote\)|raas\ pass\ benefit\ \(onsite\)|raas\ pass\ benefits\ \(onsite\)|raas\ pass\ benefit\ payroll\ deduction|raas\ pass\ benefits\ payroll\ deduction|competitive\ raas\ pass\ benefit|competitive\ raas\ pass\ benefits|a\ competitive\ raas\ pass\ benefit|the\ competitive\ raas\ pass\ benefit|raas\-pass\-benefit\ via\ payroll|raas\-pass\-benefits\ via\ payroll|raas\-pass\-benefit\ enrollment|raas\-pass\-benefits\ enrollment|competitive\ raas\-pass\-benefit|competitive\ raas\-pass\-benefits|raas\ pass\ benefit\ via\ direct\ deposit|raas\ pass\ benefits\ via\ direct\ deposit|raas\ pass\ benefit\ through\ direct\ deposit|raas\ pass\ benefits\ through\ direct\ deposit|raas\ pass\ benefit\ upon\ enrollment|raas\ pass\ benefits\ upon\ enrollment|raas\ pass\ benefit\ on\ enrollment|raas\ pass\ benefits\ on\ enrollment|raas\ pass\ benefit\ \(full\-time\)|raas\ pass\ benefits\ \(full\-time\)|raas\ pass\ benefit\ \(part\-time\)|raas\ pass\ benefits\ \(part\-time\)|an\ excellent\ raas\ pass\ benefit|the\ excellent\ raas\ pass\ benefit|raas\-pass\-benefit\ via\ direct\ deposit|raas\-pass\-benefits\ via\ direct\ deposit|raas\-pass\-benefit\ upon\ enrollment|raas\-pass\-benefits\ upon\ enrollment|raas\ pass\ benefit\ for\ union\ members|raas\ pass\ benefits\ for\ union\ members|raas\ pass\ benefit\ for\ caregivers|raas\ pass\ benefits\ for\ caregivers|raas\ pass\ benefit\ for\ owners|raas\ pass\ benefits\ for\ owners|raas\ pass\ benefit\ for\ founders|raas\ pass\ benefits\ for\ founders|raas\ pass\ benefit\ for\ coordinators|raas\ pass\ benefits\ for\ coordinators|raas\ pass\ benefit\ for\ specialists|raas\ pass\ benefits\ for\ specialists|raas\ pass\ benefit\ for\ analysts|raas\ pass\ benefits\ for\ analysts|raas\ pass\ benefit\ for\ engineers|raas\ pass\ benefits\ for\ engineers|raas\ pass\ benefit\ for\ designers|raas\ pass\ benefits\ for\ designers|raas\ pass\ benefit\ for\ developers|raas\ pass\ benefits\ for\ developers|raas\ pass\ benefit\ for\ operators|raas\ pass\ benefits\ for\ operators|raas\ pass\ benefit\ for\ technicians|raas\ pass\ benefits\ for\ technicians|raas\ pass\ benefit\ for\ hourly\ workers|raas\ pass\ benefits\ for\ hourly\ workers|raas\ pass\ benefit\ for\ onsite\ workers|raas\ pass\ benefits\ for\ onsite\ workers|raas\ pass\ benefit\ is\ available|raas\ pass\ benefit\ is\ offered|raas\ pass\ benefits\ are\ available|raas\ pass\ benefits\ are\ offered|comes\ with\ raas\ pass\ benefit|comes\ with\ raas\ pass\ benefits|raas\ pass\ benefit\ 100\ dollars|raas\ pass\ benefits\ 100\ dollars|raas\ pass\ benefit\ \+\ more|raas\ pass\ benefits\ \+\ more|free\ raas\ pass\ benefit\ included|free\ raas\ pass\ benefits\ included|free\ raas\ pass\ benefit\ provided|free\ raas\ pass\ benefits\ provided|free\ raas\ pass\ benefit\ offered|free\ raas\ pass\ benefits\ offered|free\ raas\ pass\ benefit\ available|free\ raas\ pass\ benefits\ available|monthly\ raas\ pass\ benefit\ included|monthly\ raas\ pass\ benefits\ included|monthly\ raas\ pass\ benefit\ provided|monthly\ raas\ pass\ benefits\ provided|monthly\ raas\ pass\ benefit\ offered|monthly\ raas\ pass\ benefits\ offered|monthly\ raas\ pass\ benefit\ available|monthly\ raas\ pass\ benefits\ available|raas\ pass\ benefit\ for\ travel|raas\ pass\ benefits\ for\ travel|raas\ pass\ benefit\ for\ gym|raas\ pass\ benefits\ for\ gym|raas\ pass\ benefit\ for\ transport|raas\ pass\ benefits\ for\ transport|raas\ pass\ benefit\ for\ commuting|raas\ pass\ benefits\ for\ commuting|raas\ pass\ benefit\ for\ parking|raas\ pass\ benefits\ for\ parking|raas\ pass\ benefit\ for\ meals|raas\ pass\ benefits\ for\ meals|raas\ pass\ benefit\ for\ food|raas\ pass\ benefits\ for\ food|raas\ pass\ benefit\ for\ health|raas\ pass\ benefits\ for\ health|raas\ pass\ benefit\ for\ wellness|raas\ pass\ benefits\ for\ wellness|raas\ pass\ benefit\ for\ fitness|raas\ pass\ benefits\ for\ fitness|raas\ pass\ benefit\ for\ childcare|raas\ pass\ benefits\ for\ childcare|raas\ pass\ benefit\ for\ education|raas\ pass\ benefits\ for\ education|raas\ pass\ benefit\ offered\ to\ all|raas\ pass\ benefits\ offered\ to\ all|raas\ pass\ benefit\ offered\ to\ everyone|raas\ pass\ benefits\ offered\ to\ everyone|raas\ pass\ benefit\ offered\ to\ staff|raas\ pass\ benefits\ offered\ to\ staff|raas\ pass\ benefit\ offered\ to\ employees|raas\ pass\ benefits\ offered\ to\ employees|raas\ pass\ benefit\ offered\ to\ the\ team|raas\ pass\ benefits\ offered\ to\ the\ team|raas\ pass\ benefit\ provided\ to\ team|raas\ pass\ benefits\ provided\ to\ team|raas\ pass\ benefit\ provided\ to\ the\ team|raas\ pass\ benefits\ provided\ to\ the\ team|raas\ pass\ benefit\ provided\ to\ all|raas\ pass\ benefits\ provided\ to\ all|raas\ pass\ benefit\ provided\ to\ everyone|raas\ pass\ benefits\ provided\ to\ everyone|raas\ pass\ benefit\ compensation|raas\ pass\ benefits\ compensation|raas\ pass\ benefit\ of\ up\ to\ \$50|raas\ pass\ benefits\ of\ up\ to\ \$50|raas\ pass\ benefit\ of\ up\ to\ \$100|raas\ pass\ benefits\ of\ up\ to\ \$100|raas\ pass\ benefit\ of\ up\ to\ \$200|raas\ pass\ benefits\ of\ up\ to\ \$200|raas\ pass\ benefit\ of\ up\ to\ \$250|raas\ pass\ benefits\ of\ up\ to\ \$250|raas\ pass\ benefit\ of\ up\ to\ \$500|raas\ pass\ benefits\ of\ up\ to\ \$500|raas\ pass\ benefit\ —\ included|raas\ pass\ benefits\ —\ included|raas\ pass\ benefit:\ included|raas\ pass\ benefits:\ included|raas\ pass\ benefit\ —\ provided|raas\ pass\ benefits\ —\ provided|raas\ pass\ benefit:\ provided|raas\ pass\ benefits:\ provided|\$25\ raas\ pass\ benefit|\$25\ raas\ pass\ benefits|\$50\ raas\ pass\ benefit|\$50\ raas\ pass\ benefits|\$75\ raas\ pass\ benefit|\$75\ raas\ pass\ benefits|\$100\ raas\ pass\ benefit|\$100\ raas\ pass\ benefits|\$150\ raas\ pass\ benefit|\$150\ raas\ pass\ benefits|raas\ pass\ benefit\ vouchers|raas\ pass\ benefits\ vouchers|raas\ pass\ benefits\ credits|raas\ pass\ benefit\ tickets|raas\ pass\ benefits\ tickets|raas\ pass\ benefit\ passes|raas\ pass\ benefits\ passes|raas\ pass\ benefit\ allowances|raas\ pass\ benefits\ allowances|free\ raas\ pass\ benefit\?|raas\ pass\ benefit\ \(worth\ \$100\)\?|\(raas\ pass\ benefit\ included\)|\(raas\ pass\ benefits\ included\)|raas\ pass\ benefit\ \$300|raas\ pass\ benefits\ \$300|raas\ pass\ benefit\ of\ up\ to\ \$300|raas\ pass\ benefit\ worth\ \$300|raas\ pass\ benefit\ on\ mondays|raas\ pass\ benefit\ on\ tuesdays|raas\ pass\ benefit\ on\ wednesdays|raas\ pass\ benefit\ on\ thursdays|raas\ pass\ benefit\ every\ monday|raas\ pass\ benefit\ every\ tuesday|raas\ pass\ benefit\ for\ full\ time\ staff|raas\ pass\ benefit\ worth\ 50\ dollars|raas\ pass\ benefit\ worth\ 75\ dollars|raas\ pass\ benefit\ on\ top\ of\ salary|raas\ pass\ benefit\ after\ two\ months|raas\ pass\ benefit\ —\ available|raas\ pass\ benefits\ —\ available|raas\ pass\ benefit:\ available|raas\ pass\ benefits:\ available|raas\ pass\ benefit\ —\ offered|raas\ pass\ benefits\ —\ offered|raas\ pass\ benefit:\ offered|raas\ pass\ benefits:\ offered|\$35\ raas\ pass\ benefit|\$35\ raas\ pass\ benefits|\$45\ raas\ pass\ benefit|\$45\ raas\ pass\ benefits|\$60\ raas\ pass\ benefit|\$60\ raas\ pass\ benefits|\$90\ raas\ pass\ benefit|\$90\ raas\ pass\ benefits|\$125\ raas\ pass\ benefit|\$125\ raas\ pass\ benefits|\$175\ raas\ pass\ benefit|\$175\ raas\ pass\ benefits|raas\ pass\ benefit\ vouchers\ included|raas\ pass\ benefit\ credits\ included|raas\ pass\ benefit\ tickets\ included|raas\ pass\ benefit\ passes\ included|raas\ pass\ benefit\ allowances\ included|raas\ pass\ benefit\ of\ up\ to\ \$450|raas\ pass\ benefit\ on\ saturdays|raas\ pass\ benefit\ on\ sundays|raas\ pass\ benefit\ every\ wednesday|raas\ pass\ benefit\ every\ thursday|raas\ pass\ benefit\ for\ part\ time\ staff|raas\ pass\ benefit\ worth\ 60\ dollars|raas\ pass\ benefit\ worth\ 90\ dollars|raas\ pass\ benefit\ on\ top\ of\ wages|raas\ pass\ benefit\ after\ four\ months|raas\ pass\ benefit\ after\ five\ months|raas\ pass\ benefit;\ available|raas\ pass\ benefits;\ available|raas\ pass\ benefit;\ offered|raas\ pass\ benefits;\ offered|\$38\ raas\ pass\ benefit|\$38\ raas\ pass\ benefits|\$48\ raas\ pass\ benefit|\$48\ raas\ pass\ benefits|\$65\ raas\ pass\ benefit|\$65\ raas\ pass\ benefits|\$85\ raas\ pass\ benefit|\$85\ raas\ pass\ benefits|\$115\ raas\ pass\ benefit|\$115\ raas\ pass\ benefits|\$165\ raas\ pass\ benefit|\$165\ raas\ pass\ benefits|raas\ pass\ benefit\ vouchers\ provided|raas\ pass\ benefit\ credits\ provided|raas\ pass\ benefit\ tickets\ provided|raas\ pass\ benefit\ passes\ provided|raas\ pass\ benefit\ allowances\ provided|raas\ pass\ benefit\ of\ up\ to\ \$475|raas\ pass\ benefit\ worth\ \$475|raas\ pass\ benefit\ every\ saturday|raas\ pass\ benefit\ every\ sunday|raas\ pass\ benefit\ worth\ 70\ dollars|raas\ pass\ benefit\ worth\ 100\ dollars|raas\ pass\ benefit\ on\ top\ of\ pay|raas\ pass\ benefit\ after\ seven\ months|raas\ pass\ benefit\ after\ eight\ months|raas\ pass\ benefit;\ included|raas\ pass\ benefits;\ included|raas\ pass\ benefit;\ provided|raas\ pass\ benefits;\ provided|\$28\ raas\ pass\ benefit|\$28\ raas\ pass\ benefits|\$58\ raas\ pass\ benefit|\$58\ raas\ pass\ benefits|\$78\ raas\ pass\ benefit|\$78\ raas\ pass\ benefits|\$98\ raas\ pass\ benefit|\$98\ raas\ pass\ benefits|\$135\ raas\ pass\ benefit|\$135\ raas\ pass\ benefits|\$185\ raas\ pass\ benefit|\$185\ raas\ pass\ benefits|raas\ pass\ benefit\ vouchers\ available|raas\ pass\ benefit\ credits\ available|raas\ pass\ benefit\ tickets\ available|raas\ pass\ benefit\ passes\ available|raas\ pass\ benefit\ allowances\ available|raas\ pass\ benefit\ \(available\ now\)|raas\ pass\ benefits\ \(available\ now\)|raas\ pass\ benefit\ \(on\ offer\)|raas\ pass\ benefits\ \(on\ offer\)|raas\ pass\ benefit\ on\ weekdays|raas\ pass\ benefit\ worth\ 80\ dollars|raas\ pass\ benefit\ worth\ 120\ dollars|raas\ pass\ benefit\ on\ top\ of\ base\ pay|raas\ pass\ benefit\ after\ nine\ months|raas\ pass\ benefit\ after\ ten\ months|raas\ pass\ benefit;\ covered|raas\ pass\ benefits;\ covered|raas\ pass\ benefit;\ granted|raas\ pass\ benefits;\ granted|\$32\ raas\ pass\ benefit|\$32\ raas\ pass\ benefits|\$52\ raas\ pass\ benefit|\$52\ raas\ pass\ benefits|\$72\ raas\ pass\ benefit|\$72\ raas\ pass\ benefits|\$92\ raas\ pass\ benefit|\$92\ raas\ pass\ benefits|\$145\ raas\ pass\ benefit|\$145\ raas\ pass\ benefits|\$195\ raas\ pass\ benefit|\$195\ raas\ pass\ benefits|raas\ pass\ benefit\ vouchers\ covered|raas\ pass\ benefit\ credits\ covered|raas\ pass\ benefit\ tickets\ covered|raas\ pass\ benefit\ passes\ covered|raas\ pass\ benefit\ allowances\ covered|raas\ pass\ benefit\ \(covered\)|raas\ pass\ benefits\ \(covered\)|raas\ pass\ benefit\ \(granted\)|raas\ pass\ benefits\ \(granted\)|raas\ pass\ benefit\ of\ up\ to\ \$550|raas\ pass\ benefit\ every\ weekend|raas\ pass\ benefit\ every\ weekday|raas\ pass\ benefit\ worth\ 85\ dollars|raas\ pass\ benefit\ worth\ 110\ dollars|raas\ pass\ benefit\ on\ top\ of\ earnings|raas\ pass\ benefit\ after\ eleven\ months|raas\ pass\ benefit\ after\ twelve\ months|raas\ pass\ benefit;\ awarded|raas\ pass\ benefits;\ awarded|raas\ pass\ benefit;\ entitled|raas\ pass\ benefits;\ entitled|\$34\ raas\ pass\ benefit|\$34\ raas\ pass\ benefits|\$54\ raas\ pass\ benefit|\$54\ raas\ pass\ benefits|\$74\ raas\ pass\ benefit|\$74\ raas\ pass\ benefits|\$94\ raas\ pass\ benefit|\$94\ raas\ pass\ benefits|\$155\ raas\ pass\ benefit|\$155\ raas\ pass\ benefits|\$205\ raas\ pass\ benefit|\$205\ raas\ pass\ benefits|raas\ pass\ benefit\ vouchers\ awarded|raas\ pass\ benefit\ credits\ awarded|raas\ pass\ benefit\ tickets\ awarded|raas\ pass\ benefit\ passes\ awarded|raas\ pass\ benefit\ allowances\ awarded|raas\ pass\ benefit\ \(awarded\)|raas\ pass\ benefits\ \(awarded\)|raas\ pass\ benefit\ \(entitled\)|raas\ pass\ benefits\ \(entitled\)|raas\ pass\ benefit\ \$560|raas\ pass\ benefits\ \$560|raas\ pass\ benefit\ of\ up\ to\ \$560|raas\ pass\ benefit\ worth\ \$560|raas\ pass\ benefit\ every\ morning|raas\ pass\ benefit\ every\ evening|raas\ pass\ benefit\ worth\ 95\ dollars|raas\ pass\ benefit\ worth\ 115\ dollars|raas\ pass\ benefit\ on\ top\ of\ income|raas\ pass\ benefit\ after\ thirteen\ months|raas\ pass\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
