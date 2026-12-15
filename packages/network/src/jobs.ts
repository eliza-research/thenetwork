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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:calisthenics\ allowance\ benefit|calisthenics\ allowance\ benefit\ program|calisthenics\ allowance\ provided\ benefit|calisthenics\ allowance\ allowance\ benefit|calisthenics\ allowance\ stipend\ benefit|calisthenics\ allowance\ coverage\ benefit|calisthenics\ allowance\ benefit\ provided|employee\ calisthenics\ allowance\ benefit|calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ included|calisthenics\ allowance\ benefit\ package|includes\ calisthenics\ allowance\ benefit|free\ calisthenics\ allowance\ benefit|calisthenics\ allowance\ benefit\-program|calisthenics\-allowance\ benefit\-program|calisthenics\ allowance\ benefit\ plan|calisthenics\ allowance\ benefit\ offered|calisthenics\ allowance\ benefits\ program|calisthenics\ allowance\-benefit|calisthenics\-allowance\ benefit|calisthenics\-allowance\-benefit|calisthenics\ allowance\-benefit\ program|calisthenics\ allowance\ benefits\ package|employee\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefits\ included|calisthenics\-allowance\ benefits|calisthenics\ allowance\ benefits\ plan|calisthenics\ allowance\ benefits\ offered|includes\ calisthenics\ allowance\ benefits|free\ calisthenics\ allowance\ benefits|a\ calisthenics\ allowance\ benefit|the\ calisthenics\ allowance\ benefit|\(calisthenics\ allowance\ benefit\)|calisthenics\ allowance\ benefit\?|calisthenics\ allowance\ benefit:|calisthenics–allowance\ benefit|a\ calisthenics\ allowance\ benefits|the\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ available|our\ calisthenics\ allowance\ benefit|with\ calisthenics\ allowance\ benefit|calisthenics\ allowance–benefit|calisthenics\ allowance\ benefit\ for\ staff|calisthenics—allowance\ benefit|calisthenics\ allowance—benefit|calisthenics—allowance\ benefits|calisthenics\ allowance—benefits|calisthenics–allowance\ benefits|calisthenics\ allowance–benefits|calisthenics\ allowance\-benefits|calisthenics\-allowance\-benefits|calisthenics\ allowance\-benefits\ program|calisthenics\-allowance\ benefits\ program|calisthenics\ allowance\ benefit\ for\ all\ employees|calisthenics\ allowance\ benefits\ for\ all\ employees|calisthenics\-allowance\ benefit\ program|calisthenics\-allowance\ benefit\ plan|calisthenics\-allowance\ benefits\ plan|calisthenics\ allowance\ benefit\ programs|calisthenics\ allowance\ benefits\ programs|calisthenics\ allowance\ benefits\-program|calisthenics–allowance\ benefit\ program|calisthenics—allowance\ benefit\ program|a\ calisthenics\ allowance\ benefit\ program|the\ calisthenics\ allowance\ benefit\ program|a\ calisthenics\ allowance\ benefits\ program|calisthenics–allowance–benefit|calisthenics–allowance–benefits|calisthenics—allowance—benefit|calisthenics\ allowance\ benefit\ for\ team|calisthenics\ allowance\ benefits\ for\ team|including\ calisthenics\ allowance\ benefit|your\ calisthenics\ allowance\ benefit|calisthenics\ allowance\ benefit\ packages|calisthenics\ allowance\ benefit\ plans|calisthenics\ allowance\ benefits\ packages|calisthenics\ allowance\ benefits\ plans|calisthenics—allowance—benefits|calisthenics\ allowance\ benefit\ program\ for\ employees|calisthenics\ allowance\ benefit\ plan\ for\ staff|calisthenics\ allowance\ benefits\ plan\ for\ staff|calisthenics\ allowance\ benefit\ program\ for\ staff|calisthenics\ allowance\ benefit\ plan\ for\ employees|calisthenics\ allowance\ benefits\ program\ for\ staff|calisthenics\ allowance\ benefits\ plan\ for\ employees|calisthenics\ allowance\ benefit\ for\ our\ staff|calisthenics\ allowance\ benefits\ for\ our\ staff|calisthenics\ allowance\ benefit\ for\ our\ team|calisthenics\ allowance\ benefits\ for\ our\ team|calisthenics\ allowance\ benefit\ for\ our\ employees|employee\ calisthenics\ allowance\ benefit\ program|employee\ calisthenics\ allowance\ benefits\ program|employee\ calisthenics\ allowance\ benefit\ plan|employees\ calisthenics\ allowance\ benefit\ program|staff\ calisthenics\ allowance\ benefit\ program|monthly\ calisthenics\ allowance\ benefit|monthly\ calisthenics\ allowance\ benefits|monthly\ calisthenics\ allowance\ benefit\ program|monthly\ calisthenics\ allowance\ benefits\ program|monthly\ calisthenics\ allowance\ benefit\ plan|monthly\ calisthenics\ allowance\ benefits\ plan|free\ calisthenics\ allowance\ benefit\ plan|free\ calisthenics\ allowance\ benefits\ plan|free\ calisthenics\ allowance\ benefit\ program|free\ calisthenics\ allowance\ benefits\ program|calisthenics\ allowance\ benefit\ plan\ provided|calisthenics\ allowance\ benefits\ plan\ provided|calisthenics\ allowance\ benefit\ program\ provided|calisthenics\ allowance\ benefit\ package\ provided|our\ calisthenics\ allowance\ benefits|calisthenics\-allowance\ benefit\ for\ staff|calisthenics\-allowance\ benefits\ for\ staff|calisthenics\-allowance\ benefit\ for\ employees|calisthenics\-allowance\ benefit\ for\ team|calisthenics\-allowance\ benefit\ for\ all\ employees|calisthenics\-allowance\ benefit\ for\ all\ staff|calisthenics\ allowance\ benefit\ for\ contractors|calisthenics\ allowance\ benefits\ for\ contractors|calisthenics\ allowance\ benefit\ scheme|calisthenics\ allowance\ benefits\ scheme|a\ calisthenics\-allowance\-benefit|a\ calisthenics\-allowance\ benefit|a\ calisthenics\ allowance\-benefit|the\ calisthenics\-allowance\-benefit|the\ calisthenics\-allowance\ benefits|the\ calisthenics\ allowance\-benefits|the\ calisthenics\-allowance\-benefits|calisthenics\-allowance\ benefits\ programs|calisthenics\-allowance\-benefits\ programs|calisthenics\ allowance\-benefits\ programs|annual\ calisthenics\ allowance\ benefit|annual\ calisthenics\ allowance\ benefits|annual\ calisthenics\ allowance\ benefit\ program|annual\ calisthenics\ allowance\ benefit\ plan|calisthenics\ allowance\ benefit\ for\ interns|calisthenics\ allowance\ benefits\ for\ interns|calisthenics\ allowance\ benefit\ program\ for\ interns|generous\ calisthenics\ allowance\ benefit|generous\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ for\ you|calisthenics\ allowance\ benefits\ for\ you|with\ a\ calisthenics\ allowance\ benefit|with\ a\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ program\ for\ team|calisthenics\ allowance\ benefits\ program\ for\ team|calisthenics\ allowance\ benefit\ plan\ for\ team|calisthenics\ allowance\ benefits\ plan\ for\ team|calisthenics\ allowance\ benefit\ program\ for\ the\ team|calisthenics\ allowance\ benefit\ plan\ for\ the\ team|calisthenics\ allowance\ benefit\ program\ for\ our\ team|calisthenics\ allowance\ benefit\ plan\ for\ our\ team|calisthenics\ allowance\ benefit\ package\ for\ team|calisthenics\ allowance\ benefits\ package\ for\ team|calisthenics\ allowance\ benefit\ programs\ for\ team|calisthenics\ allowance\ benefit\ plans\ for\ team|calisthenics\ allowance\ benefit\ for\ new\ hires|calisthenics\ allowance\ benefits\ for\ new\ hires|calisthenics\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ calisthenics\ allowance\ benefit|quarterly\ calisthenics\ allowance\ benefits|quarterly\ calisthenics\ allowance\ benefit\ program|quarterly\ calisthenics\ allowance\ benefit\ plan|calisthenics\ allowances\ benefit|calisthenics\ allowances\ benefits|calisthenics\ allowance\ benefit\ monthly|calisthenics\ allowance\ benefits\ monthly|wellness\ calisthenics\ allowance\ benefit|calisthenics\ allowance\ benefit\.\.\.|calisthenics\ allowance\ benefit\ program\ for\ all\ employees|calisthenics\ allowance\ benefit\ plan\ for\ all\ staff|calisthenics\ allowance\ benefit\ package\ for\ employees|calisthenics\ allowance\ benefit\ program\ for\ contractors|calisthenics\ allowance\ benefit\ scheme\ for\ employees|calisthenics\ allowance\ benefit\ for\ all\ team\ members|calisthenics\ allowance\ benefit\ available\ for\ employees|calisthenics\ allowance\ benefit\ included\ for\ staff|calisthenics\ allowance\ benefit\ stipend|calisthenics\ allowance\ benefit\ of\ \$100|calisthenics\ allowance\ benefits\ plan\ for\ all\ staff|weekly\ calisthenics\ allowance\ benefit|weekly\ calisthenics\ allowance\ benefits|daily\ calisthenics\ allowance\ benefit|daily\ calisthenics\ allowance\ benefits|generous\ calisthenics\ allowance\ benefit\ program|generous\ calisthenics\ allowance\ benefits\ program|generous\ calisthenics\ allowance\ benefit\ plan|generous\ calisthenics\ allowance\ benefit\ package|monthly\ calisthenics\ allowance\ benefit\ package|monthly\ calisthenics\ allowance\ benefits\ package|annual\ calisthenics\ allowance\ benefit\ package|quarterly\ calisthenics\ allowance\ benefit\ package|weekly\ calisthenics\ allowance\ benefit\ package|monthly\ calisthenics\ allowance\ stipend\ benefit|calisthenics\ allowance\ benefit\ entitlement|calisthenics\ allowance\ benefits\ entitlement|calisthenics\ allowance\ benefit\ offer|calisthenics\ allowance\ benefits\ offer|calisthenics\ allowance\ benefit\ perk|calisthenics\ allowance\ benefits\ perk|calisthenics\ allowance\ benefit\ available\ for\ staff|calisthenics\ allowance\ benefit\ \(included\)|calisthenics\ allowance\ benefits\ \(included\)|free\ calisthenics\ allowance\ benefit\ for\ staff|free\ calisthenics\ allowance\ benefits\ for\ staff|free\ calisthenics\ allowance\ benefit\ for\ employees|free\ calisthenics\ allowance\ benefits\ for\ employees|free\ calisthenics\ allowance\ benefit\ for\ team|free\ calisthenics\ allowance\ benefit\ for\ all\ staff|free\ calisthenics\ allowance\ benefit\ for\ our\ staff|free\ calisthenics\ allowance\ benefit\ for\ our\ team|our\ calisthenics\ allowance\ benefit\ program|our\ calisthenics\ allowance\ benefits\ program|our\ calisthenics\ allowance\ benefit\ plan|our\ calisthenics\ allowance\ benefits\ plan|our\ calisthenics\ allowance\ benefit\ package|our\ calisthenics\ allowance\ benefits\ package|your\ calisthenics\ allowance\ benefit\ program|your\ calisthenics\ allowance\ benefit\ plan|calisthenics\ allowance\ benefit\ for\ remote\ staff|calisthenics\ allowance\ benefits\ for\ remote\ staff|calisthenics\ allowance\ benefit\ for\ remote\ employees|calisthenics\ allowance\ benefits\ for\ remote\ employees|calisthenics\ allowance\ benefit\ for\ remote\ team|calisthenics\ allowance\ benefit\ for\ remote\ workers|calisthenics\ allowance\ benefit\ for\ remote\ team\ members|remote\ calisthenics\ allowance\ benefit|remote\ calisthenics\ allowance\ benefits|remote\ calisthenics\ allowance\ benefit\ program|calisthenics\ allowance\ benefit\ for\ hybrid\ staff|calisthenics\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ calisthenics\ allowance\ benefit|calisthenics\ allowance\ benefit\ for\ on\-site\ staff|staff\ calisthenics\ allowance\ benefit|staff\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ schemes|calisthenics\ allowance\ benefits\ schemes|calisthenics\ allowance\ benefit\ of\ \$50|calisthenics\ allowance\ benefits\ of\ \$50|calisthenics\ allowance\ benefit\ of\ \$25|calisthenics\ allowance\ benefit\ of\ \$200|monthly\ free\ calisthenics\ allowance\ benefits|free\ monthly\ calisthenics\ allowance\ benefit\ program|with\ calisthenics\ allowance\ benefits|with\ the\ calisthenics\ allowance\ benefit|with\ the\ calisthenics\ allowance\ benefits|our\ calisthenics\ allowance\ benefit\ for\ staff|our\ calisthenics\ allowance\ benefits\ for\ staff|our\ calisthenics\ allowance\ benefit\ for\ employees|our\ calisthenics\ allowance\ benefit\ for\ team|your\ calisthenics\ allowance\ benefit\ for\ staff|calisthenics\ allowance\ benefits\ provided|calisthenics\ allowance\ benefit\ provided\ for\ staff|weekly\ calisthenics\ allowance\ benefit\ program|weekly\ calisthenics\ allowance\ benefits\ program|weekly\ calisthenics\ allowance\ benefit\ plan|daily\ calisthenics\ allowance\ benefit\ program|calisthenics\ allowance\ benefit\ for\ part\-timers|calisthenics\ allowance\ benefits\ for\ part\-timers|calisthenics\ allowance\ benefit\ for\ part\-time\ staff|calisthenics\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ calisthenics\ allowance\ benefit|complimentary\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ for\ vendors|calisthenics\ allowance\ benefits\ for\ vendors|calisthenics\ allowance\ benefit\ onsite|calisthenics\ allowance\ benefits\ onsite|calisthenics\ allowance\ benefit\ on\-site|calisthenics\ allowance\ benefit\ for\ seasonal\ staff|calisthenics\ allowance\ benefits\ for\ seasonal\ staff|calisthenics\ allowance\ benefit\ for\ temporary\ staff|calisthenics\ allowance\ benefits\ for\ temporary\ staff|calisthenics\ allowance\ benefit\ for\ contract\ staff|calisthenics\ allowance\ benefits\ for\ contract\ staff|calisthenics\ allowance\ benefits\ for\ on\-site\ staff|calisthenics\ allowance\ benefits\ for\ on\-site\ employees|calisthenics\ allowance\ benefits\ for\ hybrid\ staff|calisthenics\ allowance\ benefits\ for\ hybrid\ employees|calisthenics\ allowance\ benefit\ for\ hybrid\ team|calisthenics\ allowance\ benefits\ for\ hybrid\ team|calisthenics\ allowance\ benefits\ for\ remote\ workers|calisthenics\ allowance\ benefit\ for\ on\-site\ team|calisthenics\ allowance\ benefits\ for\ on\-site\ team|calisthenics\ allowance\ benefit\ for\ on\-site\ workers|calisthenics\ allowance\ benefits\ for\ on\-site\ workers|calisthenics\ allowance\ benefit\ included\ for\ everyone|calisthenics\ allowance\ benefits\ included\ for\ everyone|calisthenics\ allowance\ benefit\ \(free\)|calisthenics\ allowance\ benefits\ \(free\)|calisthenics\ allowance\ benefit\ for\ seasonal\ employees|calisthenics\ allowance\ benefit\ for\ temporary\ employees|seasonal\ calisthenics\ allowance\ benefit|temporary\ calisthenics\ allowance\ benefit|calisthenics\ allowance\ benefit\ for\ seasonal\ workers|calisthenics\ allowance\ benefits\ for\ seasonal\ workers|calisthenics\ allowance\ benefit\ for\ contract\ workers|calisthenics\ allowance\ benefits\ for\ contract\ workers|calisthenics\ allowance\ benefit\ for\ hybrid\ workers|calisthenics\ allowance\ benefits\ for\ hybrid\ workers|calisthenics\ allowance\ benefit\ for\ all\ workers|calisthenics\ allowance\ benefits\ for\ all\ workers|calisthenics\ allowance\ benefit\ options|calisthenics\ allowance\ benefits\ options|calisthenics\ allowance\ benefit\ option|calisthenics\ allowance\ benefit\ for\ volunteers|calisthenics\ allowance\ benefits\ for\ volunteers|calisthenics\ allowance\ benefits\?|calisthenics\ allowance\ benefits:|calisthenics\ allowance\ benefits\.|calisthenics\ allowance\ benefits!|calisthenics\ allowance\ benefits\)|calisthenics\ allowance\ benefit\ included\ for\ all|employees\ calisthenics\ allowance\ benefit|employees\ calisthenics\ allowance\ benefits|a\ calisthenics\ allowance\ benefit\ for\ employees|a\ calisthenics\ allowance\ benefit\ for\ staff|the\ calisthenics\ allowance\ benefit\ for\ employees|the\ calisthenics\ allowance\ benefit\ for\ staff|calisthenics\ allowance\ benefit\ for\ the\ whole\ team|calisthenics\ allowance\ benefits\ for\ the\ whole\ team|calisthenics\ allowance\ benefit\ for\ everybody|calisthenics\ allowance\ benefits\ for\ everybody|paid\ calisthenics\ allowance\ benefit|paid\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ reimbursement|calisthenics\ allowance\ benefits\ reimbursement|calisthenics\ allowance\ benefit\ for\ new\ staff|calisthenics\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ calisthenics\ allowance\ benefit|includes\ generous\ calisthenics\ allowance\ benefit|calisthenics\ allowance\ benefit\ for\ new\ employees|calisthenics\ allowance\ benefits\ for\ new\ employees|calisthenics\ allowance\ benefit\ for\ all|calisthenics\ allowance\ benefits\ for\ all|calisthenics\ allowance\ benefit\ for\ the\ staff|calisthenics\ allowance\ benefits\ for\ the\ staff|calisthenics\ allowance\ benefit\ for\ the\ employees|calisthenics\ allowance\ benefits\ for\ the\ employees|calisthenics\ allowance\ benefit\ for\ people|calisthenics\ allowance\ benefits\ for\ people|calisthenics\ allowance\ benefit\ for\ the\ office|calisthenics\ allowance\ benefits\ for\ the\ office|offers\ calisthenics\ allowance\ benefit|offers\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ at\ no\ cost|calisthenics\ allowance\ benefits\ at\ no\ cost|calisthenics\ allowance\ benefit\ annually|calisthenics\ allowance\ benefits\ annually|calisthenics\ allowance\ benefit\ yearly|calisthenics\ allowance\ benefits\ yearly|calisthenics\ allowance\ benefit\ for\ staff\ members|calisthenics\ allowance\ benefits\ for\ staff\ members|calisthenics\ allowance\ benefit\ of\ \$75|calisthenics\ allowance\ benefit\ of\ \$150|calisthenics\ allowance\ benefit\ of\ \$1000|yearly\ calisthenics\ allowance\ benefit|yearly\ calisthenics\ allowance\ benefits|we\ offer\ a\ calisthenics\ allowance\ benefit|we\ offer\ calisthenics\ allowance\ benefit|calisthenics\ allowance\ benefit\ applies|calisthenics\ allowance\ benefits\ apply|calisthenics\ allowance\ benefit\ eligibility|calisthenics\ allowance\ benefits\ eligibility|calisthenics\ allowance\ benefit\ for\ freelancers|calisthenics\ allowance\ benefits\ for\ freelancers|calisthenics\ allowance\ benefit\ for\ gig\ workers|calisthenics\ allowance\ benefit\ for\ shift\ workers|calisthenics\ allowance\ benefit\ for\ night\ staff|calisthenics\ allowance\ benefit\ for\ weekend\ staff|calisthenics\ allowance\ benefit\ for\ hourly\ staff|calisthenics\ allowance\ benefit\ for\ managers|calisthenics\ allowance\ benefit\ for\ directors|calisthenics\ allowance\ benefit\ for\ drivers|calisthenics\ allowance\ benefit\ for\ nurses|calisthenics\ allowance\ benefit\ for\ trainees|calisthenics\ allowance\ benefit\ for\ part\-time\ workers|calisthenics\ allowance\ benefits\ for\ part\-time\ workers|calisthenics\ allowance\ benefit\ for\ full\-time\ workers|calisthenics\ allowance\ benefits\ for\ full\-time\ workers|calisthenics\ allowance\ benefit\ for\ our\ contractors|calisthenics\ allowance\ benefits\ for\ our\ contractors|calisthenics\ allowance\ benefit\ of\ \$250|calisthenics\ allowance\ benefit\ of\ \$300|calisthenics\ allowance\ benefit\ worth\ \$100|calisthenics\ allowance\ benefit\ worth\ \$500|calisthenics\ allowance\ benefit\ up\ to\ \$100|calisthenics\ allowance\ benefits\ up\ to\ \$100|calisthenics\ allowance\ benefit\ \(monthly\)|calisthenics\ allowance\ benefits\ \(monthly\)|calisthenics\ allowance\ benefit\ \(remote\)|calisthenics\ allowance\ benefit\ \(for\ employees\)|calisthenics\ allowance\ benefit\ for\ everyone|calisthenics\ allowance\ benefits\ for\ everyone|calisthenics\ allowance\ benefit\ subsidy|calisthenics\ allowance\ benefit\ discount|calisthenics\ allowance\ benefit\ voucher|subsidized\ calisthenics\ allowance\ benefit|subsidized\ calisthenics\ allowance\ benefits|company\ calisthenics\ allowance\ benefit|company\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ –\ program|calisthenics\ allowance\ benefit\ –\ included|calisthenics\ allowance\ benefit!!|calisthenics\ allowance\ benefits!!|calisthenics\ allowance\ benefit!\?|calisthenics\ allowance\ benefit\ for\ students|calisthenics\ allowance\ benefits\ for\ students|calisthenics\ allowance\ benefit\ for\ learners|calisthenics\ allowance\ benefits\ for\ learners|calisthenics\ allowance\ benefit\ for\ pupils|calisthenics\ allowance\ benefit\ for\ teachers|calisthenics\ allowance\ benefit\ for\ parents|calisthenics\ allowance\ benefit\ for\ graduates|calisthenics\ allowance\ benefit\ for\ alumni|calisthenics\ allowance\ benefit\ for\ a\ student|student\ calisthenics\ allowance\ benefit|student\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ credit|calisthenics\ allowance\ benefits\ credit|calisthenics\ allowance\ benefit\ credits|calisthenics\ allowance\ benefit\ worth\ \$250|calisthenics\ allowance\ benefits\ worth\ \$250|calisthenics\ allowance\ benefit\ worth\ \$50|calisthenics\ allowance\ benefit\ worth\ \$200|calisthenics\ allowance\ benefit\ worth\ \$75|calisthenics\ allowance\ benefit\ worth\ \$150|calisthenics\ allowance\ benefit\ of\ \$500|calisthenics\ allowance\ benefits\ of\ \$500|calisthenics\ allowance\ benefit\ up\ to\ \$250|calisthenics\ allowance\ benefits\ up\ to\ \$250|calisthenics\ allowance\ benefit\ allowance|calisthenics\ allowance\ benefits\ allowance|calisthenics\ allowance\ benefit\ cashback|calisthenics\ allowance\ benefit\ rebate|calisthenics\ allowance\ benefit\ refund|calisthenics\ allowance\ benefit\-programs|calisthenics\ allowance\ benefits\-programs|calisthenics\ allowance\ benefit\-plans|calisthenics\ allowance\ benefit\-packages|calisthenics\ allowance\ benefit–program|calisthenics\ allowance\ benefit–programs|calisthenics\ allowance\ benefit–plan|calisthenics\ allowance\ benefit–plans|calisthenics\ allowance\ benefit–package|calisthenics\ allowance\ benefit–packages|calisthenics\ allowance\ benefits–program|calisthenics\ allowance\ benefits–programs|calisthenics\ allowance\ benefit—program|calisthenics\ allowance\ benefit—programs|calisthenics\ allowance\ benefit—plan|calisthenics\ allowance\ benefit—package|calisthenics\ allowance\ benefit\ \(staff\)|calisthenics\ allowance\ benefits\ \(staff\)|calisthenics\ allowance\ benefit\ \(employees\)|calisthenics\ allowance\ benefit\ \(team\)|calisthenics\ allowance\ benefit\ \(all\ staff\)|calisthenics\ allowance\ benefit\ \(everyone\)|calisthenics\ allowance\ benefit\ \(for\ staff\)|no\ calisthenics\ allowance\ benefit|no\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ policy|calisthenics\ allowance\ benefits\ policy|calisthenics\ allowance\ benefit\ policies|calisthenics\ allowance\ benefit\ for\ colleagues|calisthenics\ allowance\ benefits\ for\ colleagues|calisthenics\ allowance\ benefit\ for\ teammates|calisthenics\ allowance\ benefits\ for\ teammates|calisthenics\ allowance\ benefit\ for\ personnel|calisthenics\ allowance\ benefits\ for\ personnel|calisthenics\ allowance\ benefits–plan|calisthenics\ allowance\ benefits–plans|calisthenics\ allowance\ benefits–package|calisthenics\ allowance\ benefits–packages|calisthenics\ allowance\ benefits—program|calisthenics\ allowance\ benefits—programs|calisthenics\ allowance\ benefits—plan|calisthenics\ allowance\ benefits—plans|calisthenics\ allowance\ benefits—package|calisthenics\ allowance\ benefits—packages|calisthenics\ allowance\ benefit—plans|calisthenics\ allowance\ benefit—packages|calisthenics\ allowance\ benefit\-perk|calisthenics\ allowance\ benefit\-perks|calisthenics\ allowance\ benefits\-perk|calisthenics\ allowance\ benefit\-scheme|calisthenics\ allowance\ benefit\-schemes|calisthenics\ allowance\ benefit\-option|calisthenics\ allowance\ benefit\-options|calisthenics\ allowance\ benefit\-policy|calisthenics\ allowance\ benefit\-policies|calisthenics\ allowance\ benefit\-entitlement|calisthenics\ allowance\ benefit\-reimbursement|calisthenics\ allowance\ benefit\-stipend|calisthenics\ allowance\ benefit\-allowance|a\ calisthenics\ allowance\ benefit\ plan|a\ calisthenics\ allowance\ benefit\ plans|a\ calisthenics\ allowance\ benefit\ package|a\ calisthenics\ allowance\ benefit\ packages|a\ calisthenics\ allowance\ benefits\ plan|a\ calisthenics\ allowance\ benefits\ package|a\ calisthenics\ allowance\ benefit\ perk|a\ calisthenics\ allowance\ benefit\ scheme|a\ calisthenics\ allowance\ benefit\ policy|the\ calisthenics\ allowance\ benefit\ plan|the\ calisthenics\ allowance\ benefit\ package|the\ calisthenics\ allowance\ benefits\ plan|the\ calisthenics\ allowance\ benefits\ package|the\ calisthenics\ allowance\ benefit\ perk|the\ calisthenics\ allowance\ benefit\ scheme|calisthenics\ allowance\ benefit\ today|calisthenics\ allowance\ benefits\ today|calisthenics\ allowance\ benefit\ now|calisthenics\ allowance\ benefits\ now|calisthenics\ allowance\ benefit\ plan\ today|calisthenics\ allowance\ benefit\ program\ today|calisthenics\ allowance\ benefit\ of\ \$400|calisthenics\ allowance\ benefits\ of\ \$400|calisthenics\ allowance\ benefit\ worth\ \$400|calisthenics\ allowance\ benefits\ worth\ \$400|calisthenics\ allowance\ benefit\ up\ to\ \$400|calisthenics\ allowance\ benefits\ up\ to\ \$400|calisthenics\ allowance\ benefit\ of\ \$600|calisthenics\ allowance\ benefits\ of\ \$600|calisthenics\ allowance\ benefit\ worth\ \$600|calisthenics\ allowance\ benefits\ worth\ \$600|calisthenics\ allowance\ benefit\ up\ to\ \$600|calisthenics\ allowance\ benefits\ up\ to\ \$600|calisthenics\ allowance\ benefit\ of\ \$800|calisthenics\ allowance\ benefits\ of\ \$800|calisthenics\ allowance\ benefit\ worth\ \$800|calisthenics\ allowance\ benefits\ worth\ \$800|calisthenics\ allowance\ benefit\ up\ to\ \$800|calisthenics\ allowance\ benefits\ up\ to\ \$800|calisthenics\ allowance\ benefit\ for\ dads|calisthenics\ allowance\ benefits\ for\ dads|calisthenics\ allowance\ benefit\ for\ fathers|calisthenics\ allowance\ benefits\ for\ fathers|calisthenics\ allowance\ benefits\ for\ parents|calisthenics\ allowance\ benefit\ for\ crew|calisthenics\ allowance\ benefits\ for\ crew|calisthenics\ allowance\ benefit\ for\ aides|calisthenics\ allowance\ benefits\ for\ aides|calisthenics\ allowance\ benefit\ for\ temps|calisthenics\ allowance\ benefits\ for\ temps|calisthenics\ allowance\ benefit\ for\ helpers|calisthenics\ allowance\ benefits\ for\ helpers|calisthenics\ allowance\ benefit\ for\ apprentices|calisthenics\ allowance\ benefits\ for\ apprentices|calisthenics\ allowance\ benefit\ for\ applicants|calisthenics\ allowance\ benefits\ for\ applicants|calisthenics\ allowance\ benefit\ for\ candidates|calisthenics\ allowance\ benefits\ for\ candidates|calisthenics\ allowance\ benefit\ for\ executives|calisthenics\ allowance\ benefits\ for\ executives|calisthenics\ allowance\ benefit\ bonus|calisthenics\ allowance\ benefits\ bonus|calisthenics\ allowance\ benefit\ grant|calisthenics\ allowance\ benefits\ grant|calisthenics\ allowance\ benefit\ points|calisthenics\ allowance\ benefits\ points|calisthenics\ allowance\ benefit\ reward|calisthenics\ allowance\ benefits\ reward|calisthenics\ allowance\ benefit\ coverage|calisthenics\ allowance\ benefits\ coverage|calisthenics\ allowance\ benefit\ fund|calisthenics\ allowance\ benefits\ fund|calisthenics\ allowance\ benefit\ support|calisthenics\ allowance\ benefits\ support|additional\ calisthenics\ allowance\ benefit|additional\ calisthenics\ allowance\ benefits|extra\ calisthenics\ allowance\ benefit|extra\ calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit\ \$400|calisthenics\ allowance\ benefits\ \$400|calisthenics\ allowance\ benefit\ \$600|calisthenics\ allowance\ benefits\ \$600|calisthenics\ allowance\ benefit\ \$800|calisthenics\ allowance\ benefits\ \$800|calisthenics\ allowance\ benefit\ \$900|calisthenics\ allowance\ benefits\ \$900|calisthenics\ allowance\ benefit\ of\ \$900|calisthenics\ allowance\ benefits\ of\ \$900|calisthenics\ allowance\ benefit\ worth\ \$900|calisthenics\ allowance\ benefits\ worth\ \$900|calisthenics\ allowance\ benefit\ up\ to\ \$900|calisthenics\ allowance\ benefits\ up\ to\ \$900|calisthenics\ allowance\ benefit\ for\ moms|calisthenics\ allowance\ benefits\ for\ moms|calisthenics\ allowance\ benefit\ for\ mothers|calisthenics\ allowance\ benefits\ for\ mothers|calisthenics\ allowance\ benefit\ for\ kids|calisthenics\ allowance\ benefits\ for\ kids|calisthenics\ allowance\ benefit\ for\ children|calisthenics\ allowance\ benefits\ for\ children|calisthenics\ allowance\ benefit\ for\ seniors|calisthenics\ allowance\ benefits\ for\ seniors|calisthenics\ allowance\ benefit\ for\ retirees|calisthenics\ allowance\ benefits\ for\ retirees|calisthenics\ allowance\ benefit\ for\ veterans|calisthenics\ allowance\ benefits\ for\ veterans|calisthenics\ allowance\ benefit\ for\ spouses|calisthenics\ allowance\ benefits\ for\ spouses|calisthenics\ allowance\ benefit\ for\ partners|calisthenics\ allowance\ benefits\ for\ partners|calisthenics\ allowance\ benefit\ for\ families|calisthenics\ allowance\ benefits\ for\ families|calisthenics\ allowance\ benefit\ for\ dependents|calisthenics\ allowance\ benefits\ for\ dependents|calisthenics\ allowance\ benefit\ card|calisthenics\ allowance\ benefits\ card|calisthenics\ allowance\ benefit\ pass|calisthenics\ allowance\ benefits\ pass|calisthenics\ allowance\ benefit\ access|calisthenics\ allowance\ benefits\ access|calisthenics\ allowance\ benefit\ entry|calisthenics\ allowance\ benefits\ entry|calisthenics\ allowance\ benefit\ \$1000|calisthenics\ allowance\ benefits\ \$1000|calisthenics\ allowance\ benefit\ worth\ \$1000|calisthenics\ allowance\ benefits\ worth\ \$1000|calisthenics\ allowance\ benefit\ up\ to\ \$1000|calisthenics\ allowance\ benefits\ up\ to\ \$1000|calisthenics\ allowance\ benefit\ \$125|calisthenics\ allowance\ benefits\ \$125|calisthenics\ allowance\ benefit\ \$175|calisthenics\ allowance\ benefits\ \$175|calisthenics\ allowance\ benefit\ for\ grandparents|calisthenics\ allowance\ benefits\ for\ grandparents|calisthenics\ allowance\ benefit\ for\ toddlers|calisthenics\ allowance\ benefits\ for\ toddlers|calisthenics\ allowance\ benefit\ for\ infants|calisthenics\ allowance\ benefits\ for\ infants|calisthenics\ allowance\ benefit\ for\ babies|calisthenics\ allowance\ benefits\ for\ babies|calisthenics\ allowance\ benefit\ for\ teens|calisthenics\ allowance\ benefits\ for\ teens|calisthenics\ allowance\ benefit\ for\ teenagers|calisthenics\ allowance\ benefits\ for\ teenagers|calisthenics\ allowance\ benefit\ for\ adults|calisthenics\ allowance\ benefits\ for\ adults|calisthenics\ allowance\ benefit\ for\ women|calisthenics\ allowance\ benefits\ for\ women|calisthenics\ allowance\ benefit\ for\ men|calisthenics\ allowance\ benefits\ for\ men|calisthenics\ allowance\ benefit\ for\ girls|calisthenics\ allowance\ benefits\ for\ girls|calisthenics\ allowance\ benefit\ for\ boys|calisthenics\ allowance\ benefits\ for\ boys|calisthenics\ allowance\ benefit\ ticket|calisthenics\ allowance\ benefits\ ticket|calisthenics\ allowance\ benefits\ voucher|calisthenics\ allowance\ benefit\ membership|calisthenics\ allowance\ benefits\ membership|calisthenics\ allowance\ benefit\ subscription|calisthenics\ allowance\ benefits\ subscription|calisthenics\ allowance\ benefit\ \$1500|calisthenics\ allowance\ benefits\ \$1500|calisthenics\ allowance\ benefit\ worth\ \$1500|calisthenics\ allowance\ benefits\ worth\ \$1500|calisthenics\ allowance\ benefit\ up\ to\ \$1500|calisthenics\ allowance\ benefits\ up\ to\ \$1500|calisthenics\ allowance\ benefit\ \$225|calisthenics\ allowance\ benefits\ \$225|calisthenics\ allowance\ benefit\ \$275|calisthenics\ allowance\ benefits\ \$275|calisthenics\ allowance\ benefit\ is\ included|calisthenics\ allowance\ benefits\ are\ included|calisthenics\ allowance\ benefit\ is\ provided|calisthenics\ allowance\ benefits\ are\ provided|calisthenics\ allowance\ benefit\ \-\ included|calisthenics\ allowance\ benefits\ \-\ included|calisthenics\ allowance\ benefit\ \-\ provided|calisthenics\ allowance\ benefits\ \-\ provided|a\ monthly\ calisthenics\ allowance\ benefit|a\ monthly\ calisthenics\ allowance\ benefits|the\ monthly\ calisthenics\ allowance\ benefit|calisthenics\ allowance\ benefit\ per\ month|calisthenics\ allowance\ benefits\ per\ month|calisthenics\ allowance\ benefit\ per\ year|calisthenics\ allowance\ benefits\ per\ year|calisthenics\ allowance\ benefit\ \(worth\ \$100\)|calisthenics\ allowance\ benefits\ \(worth\ \$100\)|calisthenics\ allowance\ benefit\ \&\ more|calisthenics\ allowance\ benefits\ \&\ more|calisthenics\ allowance\ benefit\ from\ day\ one|calisthenics\ allowance\ benefits\ from\ day\ one|calisthenics\ allowance\ benefit\ for\ every\ employee|calisthenics\ allowance\ benefits\ for\ every\ employee|calisthenics\ allowance\ benefit\ for\ each\ employee|calisthenics\ allowance\ benefits\ for\ each\ employee|calisthenics\ allowance\ benefit\ for\ every\ worker|calisthenics\ allowance\ benefits\ for\ every\ worker|calisthenics\ allowance\ benefit\ for\ each\ worker|calisthenics\ allowance\ benefits\ for\ each\ worker|calisthenics\ allowance\ benefit\ for\ employee|calisthenics\ allowance\ benefits\ for\ employee|calisthenics\ allowance\ benefit\ for\ worker|calisthenics\ allowance\ benefits\ for\ worker|calisthenics\ allowance\ benefit\ for\ all\ the\ staff|calisthenics\ allowance\ benefits\ for\ all\ the\ staff|calisthenics\ allowance\ benefit\ for\ all\ the\ employees|calisthenics\ allowance\ benefits\ for\ all\ the\ employees|calisthenics\ allowance\ benefit\ perks|calisthenics\ allowance\ benefits\ perks|calisthenics\ allowance\ benefit\ weekly|calisthenics\ allowance\ benefits\ weekly|calisthenics\ allowance\ benefit\ \$700|calisthenics\ allowance\ benefits\ \$700|calisthenics\ allowance\ benefit\ \$500|calisthenics\ allowance\ benefits\ \$500|calisthenics\ allowance\ benefit\ worth\ \$950|calisthenics\ allowance\ benefits\ worth\ \$950|calisthenics\ allowance\ benefit\ worth\ \$700|calisthenics\ allowance\ benefits\ worth\ \$700|calisthenics\ allowance\ benefit\ up\ to\ \$700|calisthenics\ allowance\ benefits\ up\ to\ \$700|calisthenics\ allowance\ benefit\ for\ sons|calisthenics\ allowance\ benefits\ for\ sons|calisthenics\ allowance\ benefit\ for\ daughters|calisthenics\ allowance\ benefits\ for\ daughters|calisthenics\ allowance\ benefit\ for\ siblings|calisthenics\ allowance\ benefits\ for\ siblings|calisthenics\ allowance\ benefit\ for\ brothers|calisthenics\ allowance\ benefits\ for\ brothers|calisthenics\ allowance\ benefit\ for\ sisters|calisthenics\ allowance\ benefits\ for\ sisters|calisthenics\ allowance\ benefit\ for\ husbands|calisthenics\ allowance\ benefits\ for\ husbands|calisthenics\ allowance\ benefit\ for\ wives|calisthenics\ allowance\ benefits\ for\ wives|calisthenics\ allowance\ benefit\ for\ grandchildren|calisthenics\ allowance\ benefits\ for\ grandchildren|calisthenics\ allowance\ benefit\ for\ nieces|calisthenics\ allowance\ benefits\ for\ nieces|calisthenics\ allowance\ benefit\ for\ nephews|calisthenics\ allowance\ benefits\ for\ nephews|calisthenics\ allowance\ benefit\ for\ uncles|calisthenics\ allowance\ benefits\ for\ uncles|calisthenics\ allowance\ benefit\ for\ aunts|calisthenics\ allowance\ benefits\ for\ aunts|calisthenics\ allowance\ benefit\ for\ cousins|calisthenics\ allowance\ benefits\ for\ cousins|calisthenics\ allowance\ benefit\ wallet|calisthenics\ allowance\ benefits\ wallet|calisthenics\ allowance\ benefit\ gift|calisthenics\ allowance\ benefits\ gift|calisthenics\ allowance\ benefit\ coupon|calisthenics\ allowance\ benefits\ coupon|calisthenics\ allowance\ benefit\ deal|calisthenics\ allowance\ benefits\ deal|calisthenics\ allowance\ benefit\ credit\ card|calisthenics\ allowance\ benefits\ credit\ card|calisthenics\ allowance\ benefit\ gift\ card|calisthenics\ allowance\ benefits\ gift\ card|calisthenics\ allowance\ benefit\ \$2000|calisthenics\ allowance\ benefits\ \$2000|calisthenics\ allowance\ benefit\ worth\ \$2000|calisthenics\ allowance\ benefits\ worth\ \$2000|calisthenics\ allowance\ benefit\ up\ to\ \$2000|calisthenics\ allowance\ benefits\ up\ to\ \$2000|calisthenics\ allowance\ benefit\ \$325|calisthenics\ allowance\ benefits\ \$325|calisthenics\ allowance\ benefit\ \$375|calisthenics\ allowance\ benefits\ \$375|calisthenics\ allowance\ benefit…|calisthenics\ allowance\ benefits…|calisthenics\ allowance\ benefit\ …|calisthenics\ allowance\ benefits\ …|calisthenics\ allowance\ benefit\-|calisthenics\ allowance\ benefits\-|calisthenics\ allowance\ benefit\ \-|calisthenics\ allowance\ benefits\ \-|calisthenics\ allowance\ benefit–|calisthenics\ allowance\ benefits–|calisthenics\ allowance\ benefit—|calisthenics\ allowance\ benefits—|calisthenics\ allowance\ benefit\ wallet\ for\ employees|calisthenics\ allowance\ benefits\ wallet\ for\ employees|calisthenics\ allowance\ benefit\ wallet\ for\ staff|calisthenics\ allowance\ benefits\ wallet\ for\ staff|calisthenics\ allowance\ benefit\ for\ in\-laws|calisthenics\ allowance\ benefits\ for\ in\-laws|calisthenics\ allowance\ benefit\ for\ stepchildren|calisthenics\ allowance\ benefits\ for\ stepchildren|calisthenics\ allowance\ benefit\ for\ stepkids|calisthenics\ allowance\ benefits\ for\ stepkids|calisthenics\ allowance\ benefit\ for\ foster\ children|calisthenics\ allowance\ benefits\ for\ foster\ children|calisthenics\ allowance\ benefit\ for\ adopted\ children|calisthenics\ allowance\ benefits\ for\ adopted\ children|calisthenics\ allowance\ benefit\ for\ godchildren|calisthenics\ allowance\ benefits\ for\ godchildren|calisthenics\ allowance\ benefit\ for\ grandsons|calisthenics\ allowance\ benefits\ for\ grandsons|calisthenics\ allowance\ benefit\ for\ granddaughters|calisthenics\ allowance\ benefits\ for\ granddaughters|calisthenics\ allowance\ benefit\ for\ great\-grandchildren|calisthenics\ allowance\ benefits\ for\ great\-grandchildren|calisthenics\ allowance\ benefit\ for\ parents\-in\-law|calisthenics\ allowance\ benefits\ for\ parents\-in\-law|calisthenics\ allowance\ benefit\ for\ mothers\-in\-law|calisthenics\ allowance\ benefits\ for\ mothers\-in\-law|calisthenics\ allowance\ benefit\ for\ fathers\-in\-law|calisthenics\ allowance\ benefits\ for\ fathers\-in\-law|calisthenics\ allowance\ benefit\ for\ sisters\-in\-law|calisthenics\ allowance\ benefits\ for\ sisters\-in\-law|calisthenics\ allowance\ benefit\ for\ brothers\-in\-law|calisthenics\ allowance\ benefits\ for\ brothers\-in\-law|calisthenics\ allowance\ benefit\ check|calisthenics\ allowance\ benefits\ check|calisthenics\ allowance\ benefit\ payout|calisthenics\ allowance\ benefits\ payout|calisthenics\ allowance\ benefit\ app|calisthenics\ allowance\ benefits\ app|calisthenics\ allowance\ benefit\ portal|calisthenics\ allowance\ benefits\ portal|calisthenics\ allowance\ benefit\ account|calisthenics\ allowance\ benefits\ account|calisthenics\ allowance\ benefit\ balance|calisthenics\ allowance\ benefits\ balance|calisthenics\ allowance\ benefit\ \$2500|calisthenics\ allowance\ benefits\ \$2500|calisthenics\ allowance\ benefit\ worth\ \$2500|calisthenics\ allowance\ benefits\ worth\ \$2500|calisthenics\ allowance\ benefit\ up\ to\ \$2500|calisthenics\ allowance\ benefits\ up\ to\ \$2500|calisthenics\ allowance\ benefit\ \$100|calisthenics\ allowance\ benefits\ \$100|calisthenics\ allowance\ benefit\ \$425|calisthenics\ allowance\ benefits\ \$425|calisthenics\ allowance\ benefit\ \$475|calisthenics\ allowance\ benefits\ \$475|calisthenics\ allowance\ benefit\ each\ month|calisthenics\ allowance\ benefits\ each\ month|calisthenics\ allowance\ benefit\ every\ month|calisthenics\ allowance\ benefits\ every\ month|calisthenics\ allowance\ benefit\ each\ year|calisthenics\ allowance\ benefits\ each\ year|calisthenics\ allowance\ benefit\ every\ year|calisthenics\ allowance\ benefits\ every\ year|calisthenics\ allowance\ benefit\ each\ week|calisthenics\ allowance\ benefits\ each\ week|calisthenics\ allowance\ benefit\ every\ week|calisthenics\ allowance\ benefits\ every\ week|calisthenics\ allowance\ benefit\ each\ day|calisthenics\ allowance\ benefits\ each\ day|calisthenics\ allowance\ benefit\ every\ day|calisthenics\ allowance\ benefits\ every\ day|calisthenics\ allowance\ benefit\ per\ week|calisthenics\ allowance\ benefits\ per\ week|calisthenics\ allowance\ benefit\ per\ day|calisthenics\ allowance\ benefits\ per\ day|calisthenics\ allowance\ benefit;|calisthenics\ allowance\ benefits;|calisthenics\ allowance\ benefit,|calisthenics\ allowance\ benefits,|calisthenics\ allowance\ benefit\ check\ for\ employees|calisthenics\ allowance\ benefits\ check\ for\ employees|calisthenics\ allowance\ benefit\ account\ for\ staff|calisthenics\ allowance\ benefits\ account\ for\ staff|free\ calisthenics\ allowance\ benefits\ for\ all\ staff|free\ calisthenics\ allowance\ benefit\ for\ all\ employees|free\ calisthenics\ allowance\ benefits\ for\ all\ employees|free\ calisthenics\ allowance\ benefits\ for\ team|free\ calisthenics\ allowance\ benefit\ for\ volunteers|free\ calisthenics\ allowance\ benefits\ for\ volunteers|free\ calisthenics\ allowance\ benefit\ for\ workers|free\ calisthenics\ allowance\ benefits\ for\ workers|free\ calisthenics\ allowance\ benefit\ for\ everyone|free\ calisthenics\ allowance\ benefits\ for\ everyone|free\ calisthenics\ allowance\ benefit\ for\ team\ members|free\ calisthenics\ allowance\ benefits\ for\ team\ members|free\ calisthenics\ allowance\ benefit\ for\ colleagues|free\ calisthenics\ allowance\ benefits\ for\ colleagues|includes\ calisthenics\ allowance\ benefit\ for\ staff|includes\ calisthenics\ allowance\ benefits\ for\ staff|includes\ calisthenics\ allowance\ benefit\ for\ employees|includes\ calisthenics\ allowance\ benefits\ for\ employees|includes\ calisthenics\ allowance\ benefit\ for\ all\ staff|includes\ calisthenics\ allowance\ benefits\ for\ all\ staff|includes\ calisthenics\ allowance\ benefit\ for\ team|includes\ calisthenics\ allowance\ benefits\ for\ team|includes\ calisthenics\ allowance\ benefit\ for\ volunteers|includes\ calisthenics\ allowance\ benefits\ for\ volunteers|includes\ calisthenics\ allowance\ benefit\ for\ workers|includes\ calisthenics\ allowance\ benefits\ for\ workers|includes\ calisthenics\ allowance\ benefit\ for\ everyone|includes\ calisthenics\ allowance\ benefits\ for\ everyone|includes\ calisthenics\ allowance\ benefit\ for\ team\ members|includes\ calisthenics\ allowance\ benefit\ for\ colleagues|includes\ calisthenics\ allowance\ benefits\ for\ colleagues|with\ calisthenics\ allowance\ benefit\ for\ staff|with\ calisthenics\ allowance\ benefits\ for\ staff|with\ calisthenics\ allowance\ benefit\ for\ employees|with\ calisthenics\ allowance\ benefits\ for\ employees|with\ calisthenics\ allowance\ benefit\ for\ all\ staff|with\ calisthenics\ allowance\ benefits\ for\ all\ staff|with\ calisthenics\ allowance\ benefit\ for\ all\ employees|with\ calisthenics\ allowance\ benefits\ for\ all\ employees|with\ calisthenics\ allowance\ benefit\ for\ team|with\ calisthenics\ allowance\ benefits\ for\ team|with\ calisthenics\ allowance\ benefit\ for\ volunteers|with\ calisthenics\ allowance\ benefits\ for\ volunteers|with\ calisthenics\ allowance\ benefit\ for\ workers|with\ calisthenics\ allowance\ benefits\ for\ workers|with\ calisthenics\ allowance\ benefit\ for\ everyone|with\ calisthenics\ allowance\ benefits\ for\ everyone|with\ calisthenics\ allowance\ benefit\ for\ team\ members|with\ calisthenics\ allowance\ benefits\ for\ team\ members|with\ calisthenics\ allowance\ benefit\ for\ colleagues|with\ calisthenics\ allowance\ benefits\ for\ colleagues|our\ calisthenics\ allowance\ benefits\ for\ employees|our\ calisthenics\ allowance\ benefit\ for\ all\ staff|our\ calisthenics\ allowance\ benefits\ for\ all\ staff|our\ calisthenics\ allowance\ benefit\ for\ all\ employees|our\ calisthenics\ allowance\ benefits\ for\ all\ employees|our\ calisthenics\ allowance\ benefits\ for\ team|our\ calisthenics\ allowance\ benefit\ for\ volunteers|our\ calisthenics\ allowance\ benefits\ for\ volunteers|our\ calisthenics\ allowance\ benefit\ for\ workers|our\ calisthenics\ allowance\ benefits\ for\ workers|our\ calisthenics\ allowance\ benefit\ for\ everyone|our\ calisthenics\ allowance\ benefits\ for\ everyone|our\ calisthenics\ allowance\ benefit\ for\ team\ members|our\ calisthenics\ allowance\ benefits\ for\ team\ members|our\ calisthenics\ allowance\ benefit\ for\ colleagues|our\ calisthenics\ allowance\ benefits\ for\ colleagues|your\ calisthenics\ allowance\ benefits\ for\ staff|your\ calisthenics\ allowance\ benefit\ for\ employees|your\ calisthenics\ allowance\ benefits\ for\ employees|your\ calisthenics\ allowance\ benefit\ for\ all\ staff|your\ calisthenics\ allowance\ benefits\ for\ all\ staff|your\ calisthenics\ allowance\ benefit\ for\ all\ employees|your\ calisthenics\ allowance\ benefits\ for\ all\ employees|your\ calisthenics\ allowance\ benefit\ for\ team|your\ calisthenics\ allowance\ benefits\ for\ team|your\ calisthenics\ allowance\ benefit\ for\ volunteers|your\ calisthenics\ allowance\ benefits\ for\ volunteers|your\ calisthenics\ allowance\ benefit\ for\ workers|your\ calisthenics\ allowance\ benefits\ for\ workers|your\ calisthenics\ allowance\ benefit\ for\ everyone|your\ calisthenics\ allowance\ benefits\ for\ everyone|your\ calisthenics\ allowance\ benefit\ for\ team\ members|your\ calisthenics\ allowance\ benefits\ for\ team\ members|your\ calisthenics\ allowance\ benefit\ for\ colleagues|your\ calisthenics\ allowance\ benefits\ for\ colleagues|calisthenics\ allowance\ benefit\ for\ widows|calisthenics\ allowance\ benefits\ for\ widows|calisthenics\ allowance\ benefit\ for\ widowers|calisthenics\ allowance\ benefits\ for\ widowers|calisthenics\ allowance\ benefit\ for\ orphans|calisthenics\ allowance\ benefits\ for\ orphans|calisthenics\ allowance\ benefit\ for\ foster\ parents|calisthenics\ allowance\ benefits\ for\ foster\ parents|calisthenics\ allowance\ benefit\ for\ single\ parents|calisthenics\ allowance\ benefits\ for\ single\ parents|calisthenics\ allowance\ benefit\ for\ new\ parents|calisthenics\ allowance\ benefits\ for\ new\ parents|calisthenics\ allowance\ benefit\ for\ expecting\ mothers|calisthenics\ allowance\ benefits\ for\ expecting\ mothers|calisthenics\ allowance\ benefit\ for\ pregnant\ women|calisthenics\ allowance\ benefits\ for\ pregnant\ women|calisthenics\ allowance\ benefit\ helpline|calisthenics\ allowance\ benefits\ helpline|calisthenics\ allowance\ benefit\ hotline|calisthenics\ allowance\ benefits\ hotline|calisthenics\ allowance\ benefit\ center|calisthenics\ allowance\ benefits\ center|calisthenics\ allowance\ benefit\ centre|calisthenics\ allowance\ benefits\ centre|calisthenics\ allowance\ benefit\ office|calisthenics\ allowance\ benefits\ office|calisthenics\ allowance\ benefit\ desk|calisthenics\ allowance\ benefits\ desk|calisthenics\ allowance\ benefit\ line|calisthenics\ allowance\ benefits\ line|calisthenics\ allowance\ benefit\ \$3000|calisthenics\ allowance\ benefits\ \$3000|calisthenics\ allowance\ benefit\ worth\ \$3000|calisthenics\ allowance\ benefits\ worth\ \$3000|calisthenics\ allowance\ benefit\ up\ to\ \$3000|calisthenics\ allowance\ benefits\ up\ to\ \$3000|calisthenics\ allowance\ benefit\ \$525|calisthenics\ allowance\ benefits\ \$525|calisthenics\ allowance\ benefit\ \$575|calisthenics\ allowance\ benefits\ \$575|calisthenics\ allowance\ benefit\ twice\ a\ month|calisthenics\ allowance\ benefits\ twice\ a\ month|calisthenics\ allowance\ benefit\ twice\ a\ year|calisthenics\ allowance\ benefits\ twice\ a\ year|calisthenics\ allowance\ benefit\ once\ a\ month|calisthenics\ allowance\ benefits\ once\ a\ month|calisthenics\ allowance\ benefit\ once\ a\ year|calisthenics\ allowance\ benefits\ once\ a\ year|calisthenics\ allowance\ benefit\.\.|calisthenics\ allowance\ benefits\.\.|free\ calisthenics\-allowance\ benefit|free\ calisthenics\-allowance\ benefits|includes\ calisthenics\-allowance\ benefit|includes\ calisthenics\-allowance\ benefits|with\ calisthenics\-allowance\ benefit|with\ calisthenics\-allowance\ benefits|our\ calisthenics\-allowance\ benefit|our\ calisthenics\-allowance\ benefits|your\ calisthenics\-allowance\ benefit|your\ calisthenics\-allowance\ benefits|a\ calisthenics\-allowance\ benefits|the\ calisthenics\-allowance\ benefit|monthly\ calisthenics\-allowance\ benefit|monthly\ calisthenics\-allowance\ benefits|annual\ calisthenics\-allowance\ benefit|annual\ calisthenics\-allowance\ benefits|generous\ calisthenics\-allowance\ benefit|generous\ calisthenics\-allowance\ benefits|paid\ calisthenics\-allowance\ benefit|paid\ calisthenics\-allowance\ benefits|calisthenics\-allowance\ benefits\ for\ employees|calisthenics\-allowance\ benefits\ for\ all\ staff|calisthenics\-allowance\ benefits\ for\ all\ employees|calisthenics\-allowance\ benefits\ for\ team|calisthenics\-allowance\ benefit\ for\ volunteers|calisthenics\-allowance\ benefits\ for\ volunteers|calisthenics\-allowance\ benefit\ for\ workers|calisthenics\-allowance\ benefits\ for\ workers|calisthenics\-allowance\ benefit\ for\ everyone|calisthenics\-allowance\ benefits\ for\ everyone|calisthenics\-allowance\ benefit\ for\ team\ members|calisthenics\-allowance\ benefits\ for\ team\ members|calisthenics\-allowance\ benefit\ for\ colleagues|calisthenics\-allowance\ benefits\ for\ colleagues|calisthenics\-allowance\ benefit\ for\ contractors|calisthenics\-allowance\ benefits\ for\ contractors|calisthenics\-allowance\ benefit\ for\ interns|calisthenics\-allowance\ benefits\ for\ interns|calisthenics\-allowance\ benefit\ package|calisthenics\-allowance\ benefits\ package|calisthenics\-allowance\ benefit\ scheme|calisthenics\-allowance\ benefits\ scheme|calisthenics\-allowance\ benefit\ policy|calisthenics\-allowance\ benefits\ policy|calisthenics\-allowance\ benefit\ perk|calisthenics\-allowance\ benefits\ perk|calisthenics\-allowance\ benefit\ options|calisthenics\-allowance\ benefits\ options|calisthenics\ allowance\ benefit\ \$3500|calisthenics\ allowance\ benefits\ \$3500|calisthenics\ allowance\ benefit\ worth\ \$3500|calisthenics\ allowance\ benefits\ worth\ \$3500|calisthenics\ allowance\ benefit\ up\ to\ \$3500|calisthenics\ allowance\ benefits\ up\ to\ \$3500|calisthenics\ allowance\ benefit\ \$625|calisthenics\ allowance\ benefits\ \$625|calisthenics\ allowance\ benefit\ \$675|calisthenics\ allowance\ benefits\ \$675|calisthenics\ allowance\ benefit\ for\ stepparents|calisthenics\ allowance\ benefits\ for\ stepparents|calisthenics\ allowance\ benefit\ for\ stepmothers|calisthenics\ allowance\ benefits\ for\ stepmothers|calisthenics\ allowance\ benefit\ for\ stepfathers|calisthenics\ allowance\ benefits\ for\ stepfathers|calisthenics\ allowance\ benefit\ for\ godparents|calisthenics\ allowance\ benefits\ for\ godparents|calisthenics\ allowance\ benefit\ for\ godmothers|calisthenics\ allowance\ benefits\ for\ godmothers|calisthenics\ allowance\ benefit\ for\ godfathers|calisthenics\ allowance\ benefits\ for\ godfathers|calisthenics\ allowance\ benefit\ for\ boyfriends|calisthenics\ allowance\ benefits\ for\ boyfriends|calisthenics\ allowance\ benefit\ for\ girlfriends|calisthenics\ allowance\ benefits\ for\ girlfriends|calisthenics\ allowance\ benefit\ marketplace|calisthenics\ allowance\ benefits\ marketplace|calisthenics\ allowance\ benefit\ store|calisthenics\ allowance\ benefits\ store|calisthenics\ allowance\ benefit\ shop|calisthenics\ allowance\ benefits\ shop|calisthenics\ allowance\ benefit\ catalog|calisthenics\ allowance\ benefits\ catalog|calisthenics\ allowance\ benefit\ catalogue|calisthenics\ allowance\ benefits\ catalogue|calisthenics\ allowance\ benefit\ directory|calisthenics\ allowance\ benefits\ directory|calisthenics\ allowance\ benefit\ guide|calisthenics\ allowance\ benefits\ guide|calisthenics\ allowance\ benefit\ handbook|calisthenics\ allowance\ benefits\ handbook|calisthenics\ allowance\ benefit\ every\ other\ month|calisthenics\ allowance\ benefits\ every\ other\ month|calisthenics\ allowance\ benefit\ every\ other\ year|calisthenics\ allowance\ benefits\ every\ other\ year|calisthenics\ allowance\ benefit\ every\ other\ week|calisthenics\ allowance\ benefits\ every\ other\ week|calisthenics\ allowance\ benefit\ twice\ weekly|calisthenics\ allowance\ benefits\ twice\ weekly|calisthenics\ allowance\ benefit\ twice\ monthly|calisthenics\ allowance\ benefits\ twice\ monthly|calisthenics\ allowance\ benefit\ twice\ yearly|calisthenics\ allowance\ benefits\ twice\ yearly|calisthenics\ allowance\ benefit\ once\ weekly|calisthenics\ allowance\ benefits\ once\ weekly|calisthenics\ allowance\ benefits\.\.\.|"calisthenics\ allowance\ benefit"|"calisthenics\ allowance\ benefits"|'calisthenics\ allowance\ benefit'|'calisthenics\ allowance\ benefits'|“calisthenics\ allowance\ benefit”|“calisthenics\ allowance\ benefits”|‘calisthenics\ allowance\ benefit’|‘calisthenics\ allowance\ benefits’|\[calisthenics\ allowance\ benefit\]|\[calisthenics\ allowance\ benefits\]|\{calisthenics\ allowance\ benefit\}|\{calisthenics\ allowance\ benefits\}|«calisthenics\ allowance\ benefit»|«calisthenics\ allowance\ benefits»|\(calisthenics\ allowance\ benefit|\(calisthenics\ allowance\ benefits|\[calisthenics\ allowance\ benefit|\[calisthenics\ allowance\ benefits|calisthenics​\ allowance\ benefit|calisthenics​\ allowance\ benefits|calisthenics\ allowance\ bene​fit|calisthenics\ allowance\ bene​fits|calisthenics‌\ allowance\ benefit|calisthenics‌\ allowance\ benefits|calisthenics\ allowance\ bene‌fit|calisthenics\ allowance\ bene‌fits|calisthenics‍\ allowance\ benefit|calisthenics‍\ allowance\ benefits|calisthenics\ allowance\ bene‍fit|calisthenics\ allowance\ bene‍fits|calisthenics­\ allowance\ benefit|calisthenics­\ allowance\ benefits|calisthenics\ allowance\ bene­fit|calisthenics\ allowance\ bene­fits|calisthenics⁠\ allowance\ benefit|calisthenics⁠\ allowance\ benefits|calisthenics\ allowance\ bene⁠fit|calisthenics\ allowance\ bene⁠fits|calisthenics﻿\ allowance\ benefit|calisthenics﻿\ allowance\ benefits|calisthenics\ allowance\ bene﻿fit|calisthenics\ allowance\ bene﻿fits|calisthenics\ allowance\ benefit\ \&\ perks|calisthenics\ allowance\ benefits\ \&\ perks|calisthenics\ allowance\ benefit\ \+\ perks|calisthenics\ allowance\ benefits\ \+\ perks|calisthenics\ allowance\ benefit\ \&\ benefits|calisthenics\ allowance\ benefits\ \&\ benefits|calisthenics\ allowance\ benefit\ \+\ benefits|calisthenics\ allowance\ benefits\ \+\ benefits|calisthenics\ allowance\ benefit\ \&\ extras|calisthenics\ allowance\ benefits\ \&\ extras|calisthenics\ allowance\ benefit\ \+\ extras|calisthenics\ allowance\ benefits\ \+\ extras|plus\ calisthenics\ allowance\ benefit|plus\ calisthenics\ allowance\ benefits|plus\ calisthenics\ allowance\ benefit\ program|plus\ calisthenics\ allowance\ benefits\ program|also\ calisthenics\ allowance\ benefit|also\ calisthenics\ allowance\ benefits|also\ calisthenics\ allowance\ benefit\ program|also\ calisthenics\ allowance\ benefits\ program|our\ calisthenics\ allowance\ benefit\ scheme|our\ calisthenics\ allowance\ benefits\ scheme|our\ calisthenics\ allowance\ benefit\ perk|our\ calisthenics\ allowance\ benefits\ perk|your\ calisthenics\ allowance\ benefits\ program|your\ calisthenics\ allowance\ benefits\ plan|your\ calisthenics\ allowance\ benefit\ package|your\ calisthenics\ allowance\ benefits\ package|your\ calisthenics\ allowance\ benefit\ scheme|your\ calisthenics\ allowance\ benefits\ scheme|your\ calisthenics\ allowance\ benefit\ perk|your\ calisthenics\ allowance\ benefits\ perk|the\ calisthenics\ allowance\ benefits\ program|the\ calisthenics\ allowance\ benefits\ scheme|the\ calisthenics\ allowance\ benefits\ perk|a\ calisthenics\ allowance\ benefits\ scheme|a\ calisthenics\ allowance\ benefits\ perk|free\ calisthenics\ allowance\ benefit\ package|free\ calisthenics\ allowance\ benefits\ package|free\ calisthenics\ allowance\ benefit\ scheme|free\ calisthenics\ allowance\ benefits\ scheme|free\ calisthenics\ allowance\ benefit\ perk|free\ calisthenics\ allowance\ benefits\ perk|staff\ calisthenics\ allowance\ benefits\ program|staff\ calisthenics\ allowance\ benefit\ plan|staff\ calisthenics\ allowance\ benefits\ plan|staff\ calisthenics\ allowance\ benefit\ package|staff\ calisthenics\ allowance\ benefits\ package|staff\ calisthenics\ allowance\ benefit\ scheme|staff\ calisthenics\ allowance\ benefits\ scheme|staff\ calisthenics\ allowance\ benefit\ perk|staff\ calisthenics\ allowance\ benefits\ perk|employee\ calisthenics\ allowance\ benefits\ plan|employee\ calisthenics\ allowance\ benefit\ package|employee\ calisthenics\ allowance\ benefits\ package|employee\ calisthenics\ allowance\ benefit\ scheme|employee\ calisthenics\ allowance\ benefits\ scheme|employee\ calisthenics\ allowance\ benefit\ perk|employee\ calisthenics\ allowance\ benefits\ perk|monthly\ calisthenics\ allowance\ benefit\ scheme|monthly\ calisthenics\ allowance\ benefits\ scheme|monthly\ calisthenics\ allowance\ benefit\ perk|monthly\ calisthenics\ allowance\ benefits\ perk|annual\ calisthenics\ allowance\ benefits\ program|annual\ calisthenics\ allowance\ benefits\ plan|annual\ calisthenics\ allowance\ benefits\ package|annual\ calisthenics\ allowance\ benefit\ scheme|annual\ calisthenics\ allowance\ benefits\ scheme|annual\ calisthenics\ allowance\ benefit\ perk|annual\ calisthenics\ allowance\ benefits\ perk|generous\ calisthenics\ allowance\ benefits\ plan|generous\ calisthenics\ allowance\ benefits\ package|generous\ calisthenics\ allowance\ benefit\ scheme|generous\ calisthenics\ allowance\ benefits\ scheme|generous\ calisthenics\ allowance\ benefit\ perk|generous\ calisthenics\ allowance\ benefits\ perk|paid\ calisthenics\ allowance\ benefit\ program|paid\ calisthenics\ allowance\ benefits\ program|paid\ calisthenics\ allowance\ benefit\ plan|paid\ calisthenics\ allowance\ benefits\ plan|paid\ calisthenics\ allowance\ benefit\ package|paid\ calisthenics\ allowance\ benefits\ package|paid\ calisthenics\ allowance\ benefit\ scheme|paid\ calisthenics\ allowance\ benefits\ scheme|paid\ calisthenics\ allowance\ benefit\ perk|paid\ calisthenics\ allowance\ benefits\ perk|includes\ calisthenics\ allowance\ benefit\ program|includes\ calisthenics\ allowance\ benefits\ program|includes\ calisthenics\ allowance\ benefit\ plan|includes\ calisthenics\ allowance\ benefits\ plan|includes\ calisthenics\ allowance\ benefit\ package|includes\ calisthenics\ allowance\ benefits\ package|includes\ calisthenics\ allowance\ benefit\ scheme|includes\ calisthenics\ allowance\ benefits\ scheme|includes\ calisthenics\ allowance\ benefit\ perk|includes\ calisthenics\ allowance\ benefits\ perk|with\ calisthenics\ allowance\ benefit\ program|with\ calisthenics\ allowance\ benefits\ program|with\ calisthenics\ allowance\ benefit\ plan|with\ calisthenics\ allowance\ benefits\ plan|with\ calisthenics\ allowance\ benefit\ package|with\ calisthenics\ allowance\ benefits\ package|with\ calisthenics\ allowance\ benefit\ scheme|with\ calisthenics\ allowance\ benefits\ scheme|with\ calisthenics\ allowance\ benefit\ perk|with\ calisthenics\ allowance\ benefits\ perk|calisthenics\ allowance\ benefit\ for\ fiances|calisthenics\ allowance\ benefits\ for\ fiances|calisthenics\ allowance\ benefit\ for\ fiancees|calisthenics\ allowance\ benefits\ for\ fiancees|calisthenics\ allowance\ benefit\ for\ roommates|calisthenics\ allowance\ benefits\ for\ roommates|calisthenics\ allowance\ benefit\ for\ housemates|calisthenics\ allowance\ benefits\ for\ housemates|calisthenics\ allowance\ benefit\ for\ neighbors|calisthenics\ allowance\ benefits\ for\ neighbors|calisthenics\ allowance\ benefit\ for\ neighbours|calisthenics\ allowance\ benefits\ for\ neighbours|calisthenics\ allowance\ benefit\ for\ guests|calisthenics\ allowance\ benefits\ for\ guests|calisthenics\ allowance\ benefit\ for\ visitors|calisthenics\ allowance\ benefits\ for\ visitors|calisthenics\ allowance\ benefit\ lounge|calisthenics\ allowance\ benefits\ lounge|calisthenics\ allowance\ benefit\ room|calisthenics\ allowance\ benefits\ room|calisthenics\ allowance\ benefit\ space|calisthenics\ allowance\ benefits\ space|calisthenics\ allowance\ benefit\ area|calisthenics\ allowance\ benefits\ area|calisthenics\ allowance\ benefit\ zone|calisthenics\ allowance\ benefits\ zone|calisthenics\ allowance\ benefit\ corner|calisthenics\ allowance\ benefits\ corner|calisthenics\ allowance\ benefit\ hub|calisthenics\ allowance\ benefits\ hub|calisthenics\ allowance\ benefit\ club|calisthenics\ allowance\ benefits\ club|calisthenics\ allowance\ benefit\ \$4000|calisthenics\ allowance\ benefits\ \$4000|calisthenics\ allowance\ benefit\ worth\ \$4000|calisthenics\ allowance\ benefits\ worth\ \$4000|calisthenics\ allowance\ benefit\ up\ to\ \$4000|calisthenics\ allowance\ benefits\ up\ to\ \$4000|calisthenics\ allowance\ benefit\ \$725|calisthenics\ allowance\ benefits\ \$725|calisthenics\ allowance\ benefit\ \$775|calisthenics\ allowance\ benefits\ \$775|calisthenics\ allowance\ benefit\ every\ fortnight|calisthenics\ allowance\ benefits\ every\ fortnight|calisthenics\ allowance\ benefit\ fortnightly|calisthenics\ allowance\ benefits\ fortnightly|calisthenics\ allowance\ benefit\ biweekly|calisthenics\ allowance\ benefits\ biweekly|calisthenics\ allowance\ benefit\ every\ two\ weeks|calisthenics\ allowance\ benefits\ every\ two\ weeks|calisthenics\ allowance\ benefit\ every\ two\ months|calisthenics\ allowance\ benefits\ every\ two\ months|calisthenics\ allowance\ benefit\~|calisthenics\ allowance\ benefits\~|calisthenics\ allowance\ benefit\*|calisthenics\ allowance\ benefits\*|calisthenics\ allowance\ benefit\ for\ landlords|calisthenics\ allowance\ benefits\ for\ landlords|calisthenics\ allowance\ benefit\ for\ landladies|calisthenics\ allowance\ benefits\ for\ landladies|calisthenics\ allowance\ benefit\ for\ tenants|calisthenics\ allowance\ benefits\ for\ tenants|calisthenics\ allowance\ benefit\ for\ renters|calisthenics\ allowance\ benefits\ for\ renters|calisthenics\ allowance\ benefit\ for\ homeowners|calisthenics\ allowance\ benefits\ for\ homeowners|calisthenics\ allowance\ benefit\ for\ residents|calisthenics\ allowance\ benefits\ for\ residents|calisthenics\ allowance\ benefit\ for\ occupants|calisthenics\ allowance\ benefits\ for\ occupants|calisthenics\ allowance\ benefit\ for\ dwellers|calisthenics\ allowance\ benefits\ for\ dwellers|calisthenics\ allowance\ benefit\ for\ lodgers|calisthenics\ allowance\ benefits\ for\ lodgers|calisthenics\ allowance\ benefit\ for\ boarders|calisthenics\ allowance\ benefits\ for\ boarders|calisthenics\ allowance\ benefit\ arena|calisthenics\ allowance\ benefits\ arena|calisthenics\ allowance\ benefit\ stadium|calisthenics\ allowance\ benefits\ stadium|calisthenics\ allowance\ benefit\ venue|calisthenics\ allowance\ benefits\ venue|calisthenics\ allowance\ benefit\ campus|calisthenics\ allowance\ benefits\ campus|calisthenics\ allowance\ benefit\ facility|calisthenics\ allowance\ benefits\ facility|calisthenics\ allowance\ benefit\ complex|calisthenics\ allowance\ benefits\ complex|calisthenics\ allowance\ benefit\ pavilion|calisthenics\ allowance\ benefits\ pavilion|calisthenics\ allowance\ benefit\ terrace|calisthenics\ allowance\ benefits\ terrace|calisthenics\ allowance\ benefit\ balcony|calisthenics\ allowance\ benefits\ balcony|calisthenics\ allowance\ benefit\ deck|calisthenics\ allowance\ benefits\ deck|calisthenics\ allowance\ benefit\ patio|calisthenics\ allowance\ benefits\ patio|calisthenics\ allowance\ benefit\ \$4500|calisthenics\ allowance\ benefits\ \$4500|calisthenics\ allowance\ benefit\ worth\ \$4500|calisthenics\ allowance\ benefits\ worth\ \$4500|calisthenics\ allowance\ benefit\ up\ to\ \$4500|calisthenics\ allowance\ benefits\ up\ to\ \$4500|calisthenics\ allowance\ benefit\ \$825|calisthenics\ allowance\ benefits\ \$825|calisthenics\ allowance\ benefit\ \$875|calisthenics\ allowance\ benefits\ \$875|calisthenics\ allowance\ benefit\ each\ quarter|calisthenics\ allowance\ benefits\ each\ quarter|calisthenics\ allowance\ benefit\ per\ quarter|calisthenics\ allowance\ benefits\ per\ quarter|calisthenics\ allowance\ benefit\ every\ semester|calisthenics\ allowance\ benefits\ every\ semester|calisthenics\ allowance\ benefit\ each\ semester|calisthenics\ allowance\ benefits\ each\ semester|calisthenics\ allowance\ benefit\ per\ semester|calisthenics\ allowance\ benefits\ per\ semester|calisthenics\ allowance\ benefit\ every\ trimester|calisthenics\ allowance\ benefits\ every\ trimester|calisthenics\ allowance\ benefit\^|calisthenics\ allowance\ benefits\^|calisthenics\ allowance\ benefit\#|calisthenics\ allowance\ benefits\#|calisthenics\ allowance\ benefit@|calisthenics\ allowance\ benefits@|•calisthenics\ allowance\ benefit|•calisthenics\ allowance\ benefits|\*\ calisthenics\ allowance\ benefit|\*\ calisthenics\ allowance\ benefits|>\ calisthenics\ allowance\ benefit|>\ calisthenics\ allowance\ benefits|—\ calisthenics\ allowance\ benefit|—\ calisthenics\ allowance\ benefits|–\ calisthenics\ allowance\ benefit|–\ calisthenics\ allowance\ benefits|enjoy\ calisthenics\ allowance\ benefit|enjoy\ calisthenics\ allowance\ benefits|enjoy\ calisthenics\ allowance\ benefit\ program|enjoy\ calisthenics\ allowance\ benefits\ program|get\ calisthenics\ allowance\ benefit|get\ calisthenics\ allowance\ benefits|get\ calisthenics\ allowance\ benefit\ program|get\ calisthenics\ allowance\ benefits\ program|receive\ calisthenics\ allowance\ benefit|receive\ calisthenics\ allowance\ benefits|receive\ calisthenics\ allowance\ benefit\ program|receive\ calisthenics\ allowance\ benefits\ program|offering\ calisthenics\ allowance\ benefit|offering\ calisthenics\ allowance\ benefits|offering\ calisthenics\ allowance\ benefit\ program|offering\ calisthenics\ allowance\ benefits\ program|providing\ calisthenics\ allowance\ benefit|providing\ calisthenics\ allowance\ benefits|providing\ calisthenics\ allowance\ benefit\ program|providing\ calisthenics\ allowance\ benefits\ program|featuring\ calisthenics\ allowance\ benefit|featuring\ calisthenics\ allowance\ benefits|featuring\ calisthenics\ allowance\ benefit\ program|featuring\ calisthenics\ allowance\ benefits\ program|calisthenics\ allowance\ benefit\ \&\ rewards|calisthenics\ allowance\ benefits\ \&\ rewards|calisthenics\ allowance\ benefit\ \+\ rewards|calisthenics\ allowance\ benefits\ \+\ rewards|calisthenics\ allowance\ benefit\ \&\ savings|calisthenics\ allowance\ benefits\ \&\ savings|calisthenics\ allowance\ benefit\ \+\ savings|calisthenics\ allowance\ benefits\ \+\ savings|calisthenics\ allowance\ benefit\ \&\ discounts|calisthenics\ allowance\ benefits\ \&\ discounts|calisthenics\ allowance\ benefit\ \+\ discounts|calisthenics\ allowance\ benefits\ \+\ discounts|‹calisthenics\ allowance\ benefit›|‹calisthenics\ allowance\ benefits›|„calisthenics\ allowance\ benefit“|„calisthenics\ allowance\ benefits“|〈calisthenics\ allowance\ benefit〉|〈calisthenics\ allowance\ benefits〉|​calisthenics\ allowance\ benefit|​calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit​|calisthenics\ allowance\ benefits​|⁠calisthenics\ allowance\ benefit|⁠calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit⁠|calisthenics\ allowance\ benefits⁠|﻿calisthenics\ allowance\ benefit|﻿calisthenics\ allowance\ benefits|calisthenics\ allowance\ benefit﻿|calisthenics\ allowance\ benefits﻿)[.!)]?$/.test(x));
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
