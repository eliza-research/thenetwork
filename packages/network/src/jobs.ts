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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jorkyball\ ticket\ benefit|jorkyball\ ticket\ benefit\ program|jorkyball\ ticket\ provided\ benefit|jorkyball\ ticket\ allowance\ benefit|jorkyball\ ticket\ stipend\ benefit|jorkyball\ ticket\ coverage\ benefit|jorkyball\ ticket\ perk\ benefit\ program|jorkyball\ ticket\ access\ benefit\ program|jorkyball\ ticket\ benefit\ provided|employee\ jorkyball\ ticket\ benefit|jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ included|jorkyball\ ticket\ benefit\ package|includes\ jorkyball\ ticket\ benefit|free\ jorkyball\ ticket\ benefit|jorkyball\ ticket\ benefit\-program|jorkyball\-ticket\ benefit\-program|jorkyball\ ticket\ benefit\ plan|jorkyball\ ticket\ benefit\ offered|jorkyball\ ticket\ benefits\ program|jorkyball\ ticket\-benefit|jorkyball\-ticket\ benefit|jorkyball\-ticket\-benefit|jorkyball\ ticket\-benefit\ program|jorkyball\ ticket\ benefits\ package|employee\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefits\ included|jorkyball\-ticket\ benefits|jorkyball\ ticket\ benefits\ plan|jorkyball\ ticket\ benefits\ offered|includes\ jorkyball\ ticket\ benefits|free\ jorkyball\ ticket\ benefits|a\ jorkyball\ ticket\ benefit|the\ jorkyball\ ticket\ benefit|\(jorkyball\ ticket\ benefit\)|jorkyball\ ticket\ benefit\?|jorkyball\ ticket\ benefit:|jorkyball–ticket\ benefit|a\ jorkyball\ ticket\ benefits|the\ jorkyball\ ticket\ benefits|free\ jorkyball\ ticket\ benefits\ program|free\ jorkyball\ ticket\ benefit\ program|jorkyball\ ticket\ benefit\ available|jorkyball\ ticket\ benefits\ available|our\ jorkyball\ ticket\ benefit|with\ jorkyball\ ticket\ benefit|jorkyball\ ticket–benefit|jorkyball\ ticket\ benefit\ for\ employees|jorkyball\ ticket\ benefits\ for\ employees|jorkyball\ ticket\ benefit\ for\ staff|jorkyball\ ticket\ benefits\ for\ staff|jorkyball\ ticket\ benefit\ for\ all\ staff|jorkyball\ ticket\ benefits\ for\ all\ staff|jorkyball—ticket\ benefit|jorkyball\ ticket—benefit|jorkyball—ticket\ benefits|jorkyball\ ticket—benefits|jorkyball–ticket\ benefits|jorkyball\ ticket–benefits|jorkyball\ ticket\-benefits|jorkyball\-ticket\-benefits|jorkyball\ ticket\-benefits\ program|jorkyball\-ticket\ benefits\ program|jorkyball\ ticket\ benefit\ for\ all\ employees|jorkyball\ ticket\ benefits\ for\ all\ employees|jorkyball\-ticket\ benefit\ program|jorkyball\-ticket\ benefit\ plan|jorkyball\-ticket\ benefits\ plan|jorkyball\ ticket\ benefit\ programs|jorkyball\ ticket\ benefits\ programs|jorkyball\ ticket\ benefits\-program|jorkyball–ticket\ benefit\ program|jorkyball—ticket\ benefit\ program|a\ jorkyball\ ticket\ benefit\ program|the\ jorkyball\ ticket\ benefit\ program|a\ jorkyball\ ticket\ benefits\ program|jorkyball–ticket–benefit|jorkyball–ticket–benefits|jorkyball—ticket—benefit|jorkyball\ ticket\ benefit\ for\ team|jorkyball\ ticket\ benefits\ for\ team|jorkyball\ ticket\ benefit\ for\ the\ team|jorkyball\ ticket\ benefits\ for\ the\ team|including\ jorkyball\ ticket\ benefit|including\ jorkyball\ ticket\ benefits|includes\ a\ jorkyball\ ticket\ benefit|includes\ the\ jorkyball\ ticket\ benefit|including\ a\ jorkyball\ ticket\ benefit|including\ the\ jorkyball\ ticket\ benefit|your\ jorkyball\ ticket\ benefit|jorkyball\ ticket\ benefit\ packages|jorkyball\ ticket\ benefit\ plans|jorkyball\ ticket\ benefits\ packages|jorkyball\ ticket\ benefits\ plans|jorkyball\ ticket\ benefit\ for\ everyone|jorkyball\ ticket\ benefits\ for\ everyone|jorkyball\ ticket\ benefit\ for\ members|jorkyball\ ticket\ benefit\ for\ workers|jorkyball—ticket—benefits|jorkyball\ ticket\ benefit\ for\ colleagues|jorkyball\ ticket\ benefits\ for\ colleagues|jorkyball\ ticket\ benefit\ for\ teammates|jorkyball\ ticket\ benefits\ for\ teammates|jorkyball\ ticket\ benefits\ for\ workers|jorkyball\ ticket\ benefit\ for\ all\ workers|jorkyball\ ticket\ benefit\ for\ personnel|jorkyball\ ticket\ benefits\ for\ personnel|jorkyball\ ticket\ benefit\ for\ all\ members|jorkyball\ ticket\ benefit\ program\ for\ employees|jorkyball\ ticket\ benefits\ program\ for\ employees|jorkyball\ ticket\ benefit\ plan\ for\ staff|jorkyball\ ticket\ benefits\ plan\ for\ staff|jorkyball\ ticket\ benefit\ program\ for\ staff|jorkyball\ ticket\ benefit\ plan\ for\ employees|jorkyball\ ticket\ benefits\ program\ for\ staff|jorkyball\ ticket\ benefits\ plan\ for\ employees|jorkyball\ ticket\ benefit\ for\ our\ staff|jorkyball\ ticket\ benefits\ for\ our\ staff|jorkyball\ ticket\ benefit\ for\ our\ team|jorkyball\ ticket\ benefits\ for\ our\ team|jorkyball\ ticket\ benefit\ for\ our\ employees|employee\ jorkyball\ ticket\ benefit\ program|employee\ jorkyball\ ticket\ benefits\ program|employee\ jorkyball\ ticket\ benefit\ plan|employees\ jorkyball\ ticket\ benefit\ program|staff\ jorkyball\ ticket\ benefit\ program|monthly\ jorkyball\ ticket\ benefit|monthly\ jorkyball\ ticket\ benefits|monthly\ jorkyball\ ticket\ benefit\ program|monthly\ jorkyball\ ticket\ benefits\ program|monthly\ jorkyball\ ticket\ benefit\ plan|monthly\ jorkyball\ ticket\ benefits\ plan|free\ jorkyball\ ticket\ benefit\ plan|free\ jorkyball\ ticket\ benefits\ plan|jorkyball\ ticket\ benefit\ plan\ provided|jorkyball\ ticket\ benefits\ plan\ provided|jorkyball\ ticket\ benefit\ program\ provided|jorkyball\ ticket\ benefit\ package\ provided|our\ jorkyball\ ticket\ benefits|jorkyball\-ticket\ benefit\ for\ staff|jorkyball\-ticket\ benefits\ for\ staff|jorkyball\-ticket\ benefit\ for\ employees|jorkyball\-ticket\ benefit\ for\ team|jorkyball\-ticket\ benefit\ for\ all\ employees|jorkyball\-ticket\ benefit\ for\ all\ staff|jorkyball\ ticket\ benefit\ for\ contractors|jorkyball\ ticket\ benefits\ for\ contractors|jorkyball\ ticket\ benefit\ scheme|jorkyball\ ticket\ benefits\ scheme|a\ jorkyball\-ticket\-benefit|a\ jorkyball\-ticket\ benefit|a\ jorkyball\ ticket\-benefit|the\ jorkyball\-ticket\-benefit|the\ jorkyball\-ticket\ benefits|the\ jorkyball\ ticket\-benefits|the\ jorkyball\-ticket\-benefits|jorkyball\-ticket\ benefits\ programs|jorkyball\-ticket\-benefits\ programs|jorkyball\ ticket\-benefits\ programs|annual\ jorkyball\ ticket\ benefit|annual\ jorkyball\ ticket\ benefits|annual\ jorkyball\ ticket\ benefit\ program|annual\ jorkyball\ ticket\ benefit\ plan|jorkyball\ ticket\ benefit\ for\ interns|jorkyball\ ticket\ benefits\ for\ interns|jorkyball\ ticket\ benefit\ program\ for\ interns|generous\ jorkyball\ ticket\ benefit|generous\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ for\ you|jorkyball\ ticket\ benefits\ for\ you|with\ a\ jorkyball\ ticket\ benefit|with\ a\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ program\ for\ team|jorkyball\ ticket\ benefits\ program\ for\ team|jorkyball\ ticket\ benefit\ plan\ for\ team|jorkyball\ ticket\ benefits\ plan\ for\ team|jorkyball\ ticket\ benefit\ program\ for\ the\ team|jorkyball\ ticket\ benefit\ plan\ for\ the\ team|jorkyball\ ticket\ benefit\ program\ for\ our\ team|jorkyball\ ticket\ benefit\ plan\ for\ our\ team|jorkyball\ ticket\ benefit\ package\ for\ team|jorkyball\ ticket\ benefits\ package\ for\ team|jorkyball\ ticket\ benefit\ programs\ for\ team|jorkyball\ ticket\ benefit\ plans\ for\ team|jorkyball\ ticket\ benefit\ for\ new\ hires|jorkyball\ ticket\ benefits\ for\ new\ hires|jorkyball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ jorkyball\ ticket\ benefit|quarterly\ jorkyball\ ticket\ benefits|quarterly\ jorkyball\ ticket\ benefit\ program|quarterly\ jorkyball\ ticket\ benefit\ plan|jorkyball\ tickets\ benefit|jorkyball\ tickets\ benefits|jorkyball\ ticket\ benefit\ monthly|jorkyball\ ticket\ benefits\ monthly|wellness\ jorkyball\ ticket\ benefit|jorkyball\ ticket\ benefit\.\.\.|jorkyball\ ticket\ benefit\ program\ for\ all\ employees|jorkyball\ ticket\ benefit\ plan\ for\ all\ staff|jorkyball\ ticket\ benefit\ package\ for\ employees|jorkyball\ ticket\ benefit\ program\ for\ contractors|jorkyball\ ticket\ benefit\ scheme\ for\ employees|jorkyball\ ticket\ benefit\ for\ all\ team\ members|jorkyball\ ticket\ benefit\ available\ for\ employees|jorkyball\ ticket\ benefit\ included\ for\ staff|jorkyball\ ticket\ benefit\ stipend|jorkyball\ ticket\ benefit\ of\ \$100|jorkyball\ ticket\ benefits\ program\ for\ all\ employees|jorkyball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ jorkyball\ ticket\ benefit|free\ monthly\ jorkyball\ ticket\ benefits|monthly\ free\ jorkyball\ ticket\ benefit|free\ weekly\ jorkyball\ ticket\ benefit|free\ annual\ jorkyball\ ticket\ benefit|free\ quarterly\ jorkyball\ ticket\ benefit|weekly\ jorkyball\ ticket\ benefit|weekly\ jorkyball\ ticket\ benefits|daily\ jorkyball\ ticket\ benefit|daily\ jorkyball\ ticket\ benefits|generous\ jorkyball\ ticket\ benefit\ program|generous\ jorkyball\ ticket\ benefits\ program|generous\ jorkyball\ ticket\ benefit\ plan|generous\ jorkyball\ ticket\ benefit\ package|monthly\ jorkyball\ ticket\ benefit\ package|monthly\ jorkyball\ ticket\ benefits\ package|annual\ jorkyball\ ticket\ benefit\ package|quarterly\ jorkyball\ ticket\ benefit\ package|weekly\ jorkyball\ ticket\ benefit\ package|monthly\ jorkyball\ ticket\ stipend\ benefit|jorkyball\ ticket\ benefit\ entitlement|jorkyball\ ticket\ benefits\ entitlement|jorkyball\ ticket\ benefit\ offer|jorkyball\ ticket\ benefits\ offer|jorkyball\ ticket\ benefit\ perk|jorkyball\ ticket\ benefits\ perk|jorkyball\ ticket\ benefit\ available\ for\ staff|jorkyball\ ticket\ benefit\ \(included\)|jorkyball\ ticket\ benefits\ \(included\)|free\ jorkyball\ ticket\ benefit\ for\ staff|free\ jorkyball\ ticket\ benefits\ for\ staff|free\ jorkyball\ ticket\ benefit\ for\ employees|free\ jorkyball\ ticket\ benefits\ for\ employees|free\ jorkyball\ ticket\ benefit\ for\ team|free\ jorkyball\ ticket\ benefit\ for\ all\ staff|free\ jorkyball\ ticket\ benefit\ for\ our\ staff|free\ jorkyball\ ticket\ benefit\ for\ our\ team|our\ jorkyball\ ticket\ benefit\ program|our\ jorkyball\ ticket\ benefits\ program|our\ jorkyball\ ticket\ benefit\ plan|our\ jorkyball\ ticket\ benefits\ plan|our\ jorkyball\ ticket\ benefit\ package|our\ jorkyball\ ticket\ benefits\ package|your\ jorkyball\ ticket\ benefit\ program|your\ jorkyball\ ticket\ benefit\ plan|jorkyball\ ticket\ benefit\ for\ remote\ staff|jorkyball\ ticket\ benefits\ for\ remote\ staff|jorkyball\ ticket\ benefit\ for\ remote\ employees|jorkyball\ ticket\ benefits\ for\ remote\ employees|jorkyball\ ticket\ benefit\ for\ remote\ team|jorkyball\ ticket\ benefit\ for\ remote\ workers|jorkyball\ ticket\ benefit\ for\ remote\ team\ members|remote\ jorkyball\ ticket\ benefit|remote\ jorkyball\ ticket\ benefits|remote\ jorkyball\ ticket\ benefit\ program|jorkyball\ ticket\ benefit\ for\ hybrid\ staff|jorkyball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ jorkyball\ ticket\ benefit|jorkyball\ ticket\ benefit\ for\ on\-site\ staff|staff\ jorkyball\ ticket\ benefit|staff\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ schemes|jorkyball\ ticket\ benefits\ schemes|jorkyball\ ticket\ benefit\ of\ \$50|jorkyball\ ticket\ benefits\ of\ \$50|jorkyball\ ticket\ benefit\ of\ \$25|jorkyball\ ticket\ benefit\ of\ \$200|monthly\ free\ jorkyball\ ticket\ benefits|free\ monthly\ jorkyball\ ticket\ benefit\ program|with\ jorkyball\ ticket\ benefits|with\ the\ jorkyball\ ticket\ benefit|with\ the\ jorkyball\ ticket\ benefits|our\ jorkyball\ ticket\ benefit\ for\ staff|our\ jorkyball\ ticket\ benefits\ for\ staff|our\ jorkyball\ ticket\ benefit\ for\ employees|our\ jorkyball\ ticket\ benefit\ for\ team|your\ jorkyball\ ticket\ benefit\ for\ staff|jorkyball\ ticket\ benefits\ provided|jorkyball\ ticket\ benefit\ provided\ for\ staff|weekly\ jorkyball\ ticket\ benefit\ program|weekly\ jorkyball\ ticket\ benefits\ program|weekly\ jorkyball\ ticket\ benefit\ plan|daily\ jorkyball\ ticket\ benefit\ program|jorkyball\ ticket\ benefit\ for\ part\-timers|jorkyball\ ticket\ benefits\ for\ part\-timers|jorkyball\ ticket\ benefit\ for\ part\-time\ staff|jorkyball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ jorkyball\ ticket\ benefit|complimentary\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ for\ vendors|jorkyball\ ticket\ benefits\ for\ vendors|jorkyball\ ticket\ benefit\ onsite|jorkyball\ ticket\ benefits\ onsite|jorkyball\ ticket\ benefit\ on\-site|jorkyball\ ticket\ benefit\ for\ seasonal\ staff|jorkyball\ ticket\ benefits\ for\ seasonal\ staff|jorkyball\ ticket\ benefit\ for\ temporary\ staff|jorkyball\ ticket\ benefits\ for\ temporary\ staff|jorkyball\ ticket\ benefit\ for\ contract\ staff|jorkyball\ ticket\ benefits\ for\ contract\ staff|jorkyball\ ticket\ benefits\ for\ on\-site\ staff|jorkyball\ ticket\ benefits\ for\ on\-site\ employees|jorkyball\ ticket\ benefits\ for\ hybrid\ staff|jorkyball\ ticket\ benefits\ for\ hybrid\ employees|jorkyball\ ticket\ benefit\ for\ hybrid\ team|jorkyball\ ticket\ benefits\ for\ hybrid\ team|jorkyball\ ticket\ benefits\ for\ remote\ workers|jorkyball\ ticket\ benefit\ for\ on\-site\ team|jorkyball\ ticket\ benefits\ for\ on\-site\ team|jorkyball\ ticket\ benefit\ for\ on\-site\ workers|jorkyball\ ticket\ benefits\ for\ on\-site\ workers|jorkyball\ ticket\ benefit\ included\ for\ everyone|jorkyball\ ticket\ benefits\ included\ for\ everyone|jorkyball\ ticket\ benefit\ \(free\)|jorkyball\ ticket\ benefits\ \(free\)|jorkyball\ ticket\ benefit\ for\ seasonal\ employees|jorkyball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ jorkyball\ ticket\ benefit|temporary\ jorkyball\ ticket\ benefit|jorkyball\ ticket\ benefit\ for\ seasonal\ workers|jorkyball\ ticket\ benefits\ for\ seasonal\ workers|jorkyball\ ticket\ benefit\ for\ contract\ workers|jorkyball\ ticket\ benefits\ for\ contract\ workers|jorkyball\ ticket\ benefit\ for\ hybrid\ workers|jorkyball\ ticket\ benefits\ for\ hybrid\ workers|jorkyball\ ticket\ benefits\ for\ all\ workers|jorkyball\ ticket\ benefit\ options|jorkyball\ ticket\ benefits\ options|jorkyball\ ticket\ benefit\ option|jorkyball\ ticket\ benefit\ for\ volunteers|jorkyball\ ticket\ benefits\ for\ volunteers|jorkyball\ ticket\ benefits\?|jorkyball\ ticket\ benefits:|jorkyball\ ticket\ benefits\.|jorkyball\ ticket\ benefits!|jorkyball\ ticket\ benefits\)|jorkyball\ ticket\ benefit\ included\ for\ all|employees\ jorkyball\ ticket\ benefit|employees\ jorkyball\ ticket\ benefits|a\ jorkyball\ ticket\ benefit\ for\ employees|a\ jorkyball\ ticket\ benefit\ for\ staff|the\ jorkyball\ ticket\ benefit\ for\ employees|the\ jorkyball\ ticket\ benefit\ for\ staff|jorkyball\ ticket\ benefit\ for\ the\ whole\ team|jorkyball\ ticket\ benefits\ for\ the\ whole\ team|jorkyball\ ticket\ benefit\ for\ everybody|jorkyball\ ticket\ benefits\ for\ everybody|paid\ jorkyball\ ticket\ benefit|paid\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ reimbursement|jorkyball\ ticket\ benefits\ reimbursement|jorkyball\ ticket\ benefit\ for\ new\ staff|jorkyball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ jorkyball\ ticket\ benefit|includes\ generous\ jorkyball\ ticket\ benefit|jorkyball\ ticket\ benefit\ for\ new\ employees|jorkyball\ ticket\ benefits\ for\ new\ employees|jorkyball\ ticket\ benefit\ for\ all|jorkyball\ ticket\ benefits\ for\ all|jorkyball\ ticket\ benefit\ for\ the\ staff|jorkyball\ ticket\ benefits\ for\ the\ staff|jorkyball\ ticket\ benefit\ for\ the\ employees|jorkyball\ ticket\ benefits\ for\ the\ employees|jorkyball\ ticket\ benefit\ for\ people|jorkyball\ ticket\ benefits\ for\ people|jorkyball\ ticket\ benefit\ for\ the\ office|jorkyball\ ticket\ benefits\ for\ the\ office|offers\ jorkyball\ ticket\ benefit|offers\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ at\ no\ cost|jorkyball\ ticket\ benefits\ at\ no\ cost|jorkyball\ ticket\ benefit\ annually|jorkyball\ ticket\ benefits\ annually|jorkyball\ ticket\ benefit\ yearly|jorkyball\ ticket\ benefits\ yearly|jorkyball\ ticket\ benefit\ for\ staff\ members|jorkyball\ ticket\ benefits\ for\ staff\ members|jorkyball\ ticket\ benefit\ of\ \$75|jorkyball\ ticket\ benefit\ of\ \$150|jorkyball\ ticket\ benefit\ of\ \$1000|yearly\ jorkyball\ ticket\ benefit|yearly\ jorkyball\ ticket\ benefits|we\ offer\ a\ jorkyball\ ticket\ benefit|we\ offer\ jorkyball\ ticket\ benefit|jorkyball\ ticket\ benefit\ applies|jorkyball\ ticket\ benefits\ apply|jorkyball\ ticket\ benefit\ eligibility|jorkyball\ ticket\ benefits\ eligibility|jorkyball\ ticket\ benefit\ for\ freelancers|jorkyball\ ticket\ benefits\ for\ freelancers|jorkyball\ ticket\ benefit\ for\ gig\ workers|jorkyball\ ticket\ benefit\ for\ shift\ workers|jorkyball\ ticket\ benefit\ for\ night\ staff|jorkyball\ ticket\ benefit\ for\ weekend\ staff|jorkyball\ ticket\ benefit\ for\ hourly\ staff|jorkyball\ ticket\ benefit\ for\ managers|jorkyball\ ticket\ benefit\ for\ directors|jorkyball\ ticket\ benefit\ for\ drivers|jorkyball\ ticket\ benefit\ for\ nurses|jorkyball\ ticket\ benefit\ for\ trainees|jorkyball\ ticket\ benefit\ for\ part\-time\ workers|jorkyball\ ticket\ benefits\ for\ part\-time\ workers|jorkyball\ ticket\ benefit\ for\ full\-time\ workers|jorkyball\ ticket\ benefits\ for\ full\-time\ workers|jorkyball\ ticket\ benefit\ for\ our\ contractors|jorkyball\ ticket\ benefits\ for\ our\ contractors|jorkyball\ ticket\ benefit\ of\ \$250|jorkyball\ ticket\ benefit\ of\ \$300|jorkyball\ ticket\ benefit\ worth\ \$100|jorkyball\ ticket\ benefit\ worth\ \$500|jorkyball\ ticket\ benefit\ up\ to\ \$100|jorkyball\ ticket\ benefits\ up\ to\ \$100|jorkyball\ ticket\ benefit\ \(monthly\)|jorkyball\ ticket\ benefits\ \(monthly\)|jorkyball\ ticket\ benefit\ \(remote\)|jorkyball\ ticket\ benefit\ \(for\ employees\)|jorkyball\ ticket\ benefit\ subsidy|jorkyball\ ticket\ benefit\ discount|jorkyball\ ticket\ benefit\ voucher|subsidized\ jorkyball\ ticket\ benefit|subsidized\ jorkyball\ ticket\ benefits|company\ jorkyball\ ticket\ benefit|company\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ –\ program|jorkyball\ ticket\ benefit\ –\ included|jorkyball\ ticket\ benefit!!|jorkyball\ ticket\ benefits!!|jorkyball\ ticket\ benefit!\?|jorkyball\ ticket\ benefit\ for\ students|jorkyball\ ticket\ benefits\ for\ students|jorkyball\ ticket\ benefit\ for\ learners|jorkyball\ ticket\ benefits\ for\ learners|jorkyball\ ticket\ benefit\ for\ pupils|jorkyball\ ticket\ benefit\ for\ teachers|jorkyball\ ticket\ benefit\ for\ parents|jorkyball\ ticket\ benefit\ for\ graduates|jorkyball\ ticket\ benefit\ for\ alumni|jorkyball\ ticket\ benefit\ for\ a\ student|student\ jorkyball\ ticket\ benefit|student\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ credit|jorkyball\ ticket\ benefits\ credit|jorkyball\ ticket\ benefit\ credits|jorkyball\ ticket\ benefit\ worth\ \$250|jorkyball\ ticket\ benefits\ worth\ \$250|jorkyball\ ticket\ benefit\ worth\ \$50|jorkyball\ ticket\ benefit\ worth\ \$200|jorkyball\ ticket\ benefit\ worth\ \$75|jorkyball\ ticket\ benefit\ worth\ \$150|jorkyball\ ticket\ benefit\ of\ \$500|jorkyball\ ticket\ benefits\ of\ \$500|jorkyball\ ticket\ benefit\ up\ to\ \$250|jorkyball\ ticket\ benefits\ up\ to\ \$250|jorkyball\ ticket\ benefit\ allowance|jorkyball\ ticket\ benefits\ allowance|jorkyball\ ticket\ benefit\ cashback|jorkyball\ ticket\ benefit\ rebate|jorkyball\ ticket\ benefit\ refund|jorkyball\ ticket\ benefit\-programs|jorkyball\ ticket\ benefits\-programs|jorkyball\ ticket\ benefit\-plans|jorkyball\ ticket\ benefit\-packages|jorkyball\ ticket\ benefit–program|jorkyball\ ticket\ benefit–programs|jorkyball\ ticket\ benefit–plan|jorkyball\ ticket\ benefit–plans|jorkyball\ ticket\ benefit–package|jorkyball\ ticket\ benefit–packages|jorkyball\ ticket\ benefits–program|jorkyball\ ticket\ benefits–programs|jorkyball\ ticket\ benefit—program|jorkyball\ ticket\ benefit—programs|jorkyball\ ticket\ benefit—plan|jorkyball\ ticket\ benefit—package|jorkyball\ ticket\ benefit\ \(staff\)|jorkyball\ ticket\ benefits\ \(staff\)|jorkyball\ ticket\ benefit\ \(employees\)|jorkyball\ ticket\ benefit\ \(team\)|jorkyball\ ticket\ benefit\ \(all\ staff\)|jorkyball\ ticket\ benefit\ \(everyone\)|jorkyball\ ticket\ benefit\ \(for\ staff\)|no\ jorkyball\ ticket\ benefit|no\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ policy|jorkyball\ ticket\ benefits\ policy|jorkyball\ ticket\ benefit\ policies|jorkyball\ ticket\ benefits–plan|jorkyball\ ticket\ benefits–plans|jorkyball\ ticket\ benefits–package|jorkyball\ ticket\ benefits–packages|jorkyball\ ticket\ benefits—program|jorkyball\ ticket\ benefits—programs|jorkyball\ ticket\ benefits—plan|jorkyball\ ticket\ benefits—plans|jorkyball\ ticket\ benefits—package|jorkyball\ ticket\ benefits—packages|jorkyball\ ticket\ benefit—plans|jorkyball\ ticket\ benefit—packages|jorkyball\ ticket\ benefit\-perk|jorkyball\ ticket\ benefit\-perks|jorkyball\ ticket\ benefits\-perk|jorkyball\ ticket\ benefit\-scheme|jorkyball\ ticket\ benefit\-schemes|jorkyball\ ticket\ benefit\-option|jorkyball\ ticket\ benefit\-options|jorkyball\ ticket\ benefit\-policy|jorkyball\ ticket\ benefit\-policies|jorkyball\ ticket\ benefit\-entitlement|jorkyball\ ticket\ benefit\-reimbursement|jorkyball\ ticket\ benefit\-stipend|jorkyball\ ticket\ benefit\-allowance|a\ jorkyball\ ticket\ benefit\ plan|a\ jorkyball\ ticket\ benefit\ plans|a\ jorkyball\ ticket\ benefit\ package|a\ jorkyball\ ticket\ benefit\ packages|a\ jorkyball\ ticket\ benefits\ plan|a\ jorkyball\ ticket\ benefits\ package|a\ jorkyball\ ticket\ benefit\ perk|a\ jorkyball\ ticket\ benefit\ scheme|a\ jorkyball\ ticket\ benefit\ policy|the\ jorkyball\ ticket\ benefit\ plan|the\ jorkyball\ ticket\ benefit\ package|the\ jorkyball\ ticket\ benefits\ plan|the\ jorkyball\ ticket\ benefits\ package|the\ jorkyball\ ticket\ benefit\ perk|the\ jorkyball\ ticket\ benefit\ scheme|jorkyball\ ticket\ benefit\ today|jorkyball\ ticket\ benefits\ today|jorkyball\ ticket\ benefit\ now|jorkyball\ ticket\ benefits\ now|jorkyball\ ticket\ benefit\ plan\ today|jorkyball\ ticket\ benefit\ program\ today|jorkyball\ ticket\ benefit\ of\ \$400|jorkyball\ ticket\ benefits\ of\ \$400|jorkyball\ ticket\ benefit\ worth\ \$400|jorkyball\ ticket\ benefits\ worth\ \$400|jorkyball\ ticket\ benefit\ up\ to\ \$400|jorkyball\ ticket\ benefits\ up\ to\ \$400|jorkyball\ ticket\ benefit\ of\ \$600|jorkyball\ ticket\ benefits\ of\ \$600|jorkyball\ ticket\ benefit\ worth\ \$600|jorkyball\ ticket\ benefits\ worth\ \$600|jorkyball\ ticket\ benefit\ up\ to\ \$600|jorkyball\ ticket\ benefits\ up\ to\ \$600|jorkyball\ ticket\ benefit\ of\ \$800|jorkyball\ ticket\ benefits\ of\ \$800|jorkyball\ ticket\ benefit\ worth\ \$800|jorkyball\ ticket\ benefits\ worth\ \$800|jorkyball\ ticket\ benefit\ up\ to\ \$800|jorkyball\ ticket\ benefits\ up\ to\ \$800|jorkyball\ ticket\ benefit\ for\ dads|jorkyball\ ticket\ benefits\ for\ dads|jorkyball\ ticket\ benefit\ for\ fathers|jorkyball\ ticket\ benefits\ for\ fathers|jorkyball\ ticket\ benefits\ for\ parents|jorkyball\ ticket\ benefit\ for\ crew|jorkyball\ ticket\ benefits\ for\ crew|jorkyball\ ticket\ benefit\ for\ aides|jorkyball\ ticket\ benefits\ for\ aides|jorkyball\ ticket\ benefit\ for\ temps|jorkyball\ ticket\ benefits\ for\ temps|jorkyball\ ticket\ benefit\ for\ helpers|jorkyball\ ticket\ benefits\ for\ helpers|jorkyball\ ticket\ benefit\ for\ apprentices|jorkyball\ ticket\ benefits\ for\ apprentices|jorkyball\ ticket\ benefit\ for\ applicants|jorkyball\ ticket\ benefits\ for\ applicants|jorkyball\ ticket\ benefit\ for\ candidates|jorkyball\ ticket\ benefits\ for\ candidates|jorkyball\ ticket\ benefit\ for\ executives|jorkyball\ ticket\ benefits\ for\ executives|jorkyball\ ticket\ benefit\ bonus|jorkyball\ ticket\ benefits\ bonus|jorkyball\ ticket\ benefit\ grant|jorkyball\ ticket\ benefits\ grant|jorkyball\ ticket\ benefit\ points|jorkyball\ ticket\ benefits\ points|jorkyball\ ticket\ benefit\ reward|jorkyball\ ticket\ benefits\ reward|jorkyball\ ticket\ benefit\ coverage|jorkyball\ ticket\ benefits\ coverage|jorkyball\ ticket\ benefit\ fund|jorkyball\ ticket\ benefits\ fund|jorkyball\ ticket\ benefit\ support|jorkyball\ ticket\ benefits\ support|additional\ jorkyball\ ticket\ benefit|additional\ jorkyball\ ticket\ benefits|extra\ jorkyball\ ticket\ benefit|extra\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ \$400|jorkyball\ ticket\ benefits\ \$400|jorkyball\ ticket\ benefit\ \$600|jorkyball\ ticket\ benefits\ \$600|jorkyball\ ticket\ benefit\ \$800|jorkyball\ ticket\ benefits\ \$800|jorkyball\ ticket\ benefit\ \$900|jorkyball\ ticket\ benefits\ \$900|jorkyball\ ticket\ benefit\ of\ \$900|jorkyball\ ticket\ benefits\ of\ \$900|jorkyball\ ticket\ benefit\ worth\ \$900|jorkyball\ ticket\ benefits\ worth\ \$900|jorkyball\ ticket\ benefit\ up\ to\ \$900|jorkyball\ ticket\ benefits\ up\ to\ \$900|jorkyball\ ticket\ benefit\ for\ moms|jorkyball\ ticket\ benefits\ for\ moms|jorkyball\ ticket\ benefit\ for\ mothers|jorkyball\ ticket\ benefits\ for\ mothers|jorkyball\ ticket\ benefit\ for\ kids|jorkyball\ ticket\ benefits\ for\ kids|jorkyball\ ticket\ benefit\ for\ children|jorkyball\ ticket\ benefits\ for\ children|jorkyball\ ticket\ benefit\ for\ seniors|jorkyball\ ticket\ benefits\ for\ seniors|jorkyball\ ticket\ benefit\ for\ retirees|jorkyball\ ticket\ benefits\ for\ retirees|jorkyball\ ticket\ benefit\ for\ veterans|jorkyball\ ticket\ benefits\ for\ veterans|jorkyball\ ticket\ benefit\ for\ spouses|jorkyball\ ticket\ benefits\ for\ spouses|jorkyball\ ticket\ benefit\ for\ partners|jorkyball\ ticket\ benefits\ for\ partners|jorkyball\ ticket\ benefit\ for\ families|jorkyball\ ticket\ benefits\ for\ families|jorkyball\ ticket\ benefit\ for\ dependents|jorkyball\ ticket\ benefits\ for\ dependents|jorkyball\ ticket\ benefit\ card|jorkyball\ ticket\ benefits\ card|jorkyball\ ticket\ benefit\ pass|jorkyball\ ticket\ benefits\ pass|jorkyball\ ticket\ benefit\ access|jorkyball\ ticket\ benefits\ access|jorkyball\ ticket\ benefit\ entry|jorkyball\ ticket\ benefits\ entry|jorkyball\ ticket\ benefit\ \$1000|jorkyball\ ticket\ benefits\ \$1000|jorkyball\ ticket\ benefit\ worth\ \$1000|jorkyball\ ticket\ benefits\ worth\ \$1000|jorkyball\ ticket\ benefit\ up\ to\ \$1000|jorkyball\ ticket\ benefits\ up\ to\ \$1000|jorkyball\ ticket\ benefit\ \$125|jorkyball\ ticket\ benefits\ \$125|jorkyball\ ticket\ benefit\ \$175|jorkyball\ ticket\ benefits\ \$175|jorkyball\ ticket\ benefit\ for\ grandparents|jorkyball\ ticket\ benefits\ for\ grandparents|jorkyball\ ticket\ benefit\ for\ toddlers|jorkyball\ ticket\ benefits\ for\ toddlers|jorkyball\ ticket\ benefit\ for\ infants|jorkyball\ ticket\ benefits\ for\ infants|jorkyball\ ticket\ benefit\ for\ babies|jorkyball\ ticket\ benefits\ for\ babies|jorkyball\ ticket\ benefit\ for\ teens|jorkyball\ ticket\ benefits\ for\ teens|jorkyball\ ticket\ benefit\ for\ teenagers|jorkyball\ ticket\ benefits\ for\ teenagers|jorkyball\ ticket\ benefit\ for\ adults|jorkyball\ ticket\ benefits\ for\ adults|jorkyball\ ticket\ benefit\ for\ women|jorkyball\ ticket\ benefits\ for\ women|jorkyball\ ticket\ benefit\ for\ men|jorkyball\ ticket\ benefits\ for\ men|jorkyball\ ticket\ benefit\ for\ girls|jorkyball\ ticket\ benefits\ for\ girls|jorkyball\ ticket\ benefit\ for\ boys|jorkyball\ ticket\ benefits\ for\ boys|jorkyball\ ticket\ benefit\ ticket|jorkyball\ ticket\ benefits\ ticket|jorkyball\ ticket\ benefits\ voucher|jorkyball\ ticket\ benefit\ membership|jorkyball\ ticket\ benefits\ membership|jorkyball\ ticket\ benefit\ subscription|jorkyball\ ticket\ benefits\ subscription|jorkyball\ ticket\ benefit\ \$1500|jorkyball\ ticket\ benefits\ \$1500|jorkyball\ ticket\ benefit\ worth\ \$1500|jorkyball\ ticket\ benefits\ worth\ \$1500|jorkyball\ ticket\ benefit\ up\ to\ \$1500|jorkyball\ ticket\ benefits\ up\ to\ \$1500|jorkyball\ ticket\ benefit\ \$225|jorkyball\ ticket\ benefits\ \$225|jorkyball\ ticket\ benefit\ \$275|jorkyball\ ticket\ benefits\ \$275|jorkyball\ ticket\ benefit\ is\ included|jorkyball\ ticket\ benefits\ are\ included|jorkyball\ ticket\ benefit\ is\ provided|jorkyball\ ticket\ benefits\ are\ provided|jorkyball\ ticket\ benefit\ \-\ included|jorkyball\ ticket\ benefits\ \-\ included|jorkyball\ ticket\ benefit\ \-\ provided|jorkyball\ ticket\ benefits\ \-\ provided|a\ monthly\ jorkyball\ ticket\ benefit|a\ monthly\ jorkyball\ ticket\ benefits|the\ monthly\ jorkyball\ ticket\ benefit|jorkyball\ ticket\ benefit\ per\ month|jorkyball\ ticket\ benefits\ per\ month|jorkyball\ ticket\ benefit\ per\ year|jorkyball\ ticket\ benefits\ per\ year|jorkyball\ ticket\ benefit\ \(worth\ \$100\)|jorkyball\ ticket\ benefits\ \(worth\ \$100\)|jorkyball\ ticket\ benefit\ \&\ more|jorkyball\ ticket\ benefits\ \&\ more|jorkyball\ ticket\ benefit\ from\ day\ one|jorkyball\ ticket\ benefits\ from\ day\ one|jorkyball\ ticket\ benefit\ for\ every\ employee|jorkyball\ ticket\ benefits\ for\ every\ employee|jorkyball\ ticket\ benefit\ for\ each\ employee|jorkyball\ ticket\ benefits\ for\ each\ employee|jorkyball\ ticket\ benefit\ for\ every\ worker|jorkyball\ ticket\ benefits\ for\ every\ worker|jorkyball\ ticket\ benefit\ for\ each\ worker|jorkyball\ ticket\ benefits\ for\ each\ worker|jorkyball\ ticket\ benefit\ for\ employee|jorkyball\ ticket\ benefits\ for\ employee|jorkyball\ ticket\ benefit\ for\ worker|jorkyball\ ticket\ benefits\ for\ worker|jorkyball\ ticket\ benefit\ for\ all\ the\ staff|jorkyball\ ticket\ benefits\ for\ all\ the\ staff|jorkyball\ ticket\ benefit\ for\ all\ the\ employees|jorkyball\ ticket\ benefits\ for\ all\ the\ employees|jorkyball\ ticket\ benefit\ perks|jorkyball\ ticket\ benefits\ perks|jorkyball\ ticket\ benefit\ weekly|jorkyball\ ticket\ benefits\ weekly|jorkyball\ ticket\ benefit\ \$700|jorkyball\ ticket\ benefits\ \$700|jorkyball\ ticket\ benefit\ \$500|jorkyball\ ticket\ benefits\ \$500|jorkyball\ ticket\ benefit\ worth\ \$950|jorkyball\ ticket\ benefits\ worth\ \$950|jorkyball\ ticket\ benefit\ worth\ \$700|jorkyball\ ticket\ benefits\ worth\ \$700|jorkyball\ ticket\ benefit\ up\ to\ \$700|jorkyball\ ticket\ benefits\ up\ to\ \$700|jorkyball\ ticket\ benefit\ for\ sons|jorkyball\ ticket\ benefits\ for\ sons|jorkyball\ ticket\ benefit\ for\ daughters|jorkyball\ ticket\ benefits\ for\ daughters|jorkyball\ ticket\ benefit\ for\ siblings|jorkyball\ ticket\ benefits\ for\ siblings|jorkyball\ ticket\ benefit\ for\ brothers|jorkyball\ ticket\ benefits\ for\ brothers|jorkyball\ ticket\ benefit\ for\ sisters|jorkyball\ ticket\ benefits\ for\ sisters|jorkyball\ ticket\ benefit\ for\ husbands|jorkyball\ ticket\ benefits\ for\ husbands|jorkyball\ ticket\ benefit\ for\ wives|jorkyball\ ticket\ benefits\ for\ wives|jorkyball\ ticket\ benefit\ for\ grandchildren|jorkyball\ ticket\ benefits\ for\ grandchildren|jorkyball\ ticket\ benefit\ for\ nieces|jorkyball\ ticket\ benefits\ for\ nieces|jorkyball\ ticket\ benefit\ for\ nephews|jorkyball\ ticket\ benefits\ for\ nephews|jorkyball\ ticket\ benefit\ for\ uncles|jorkyball\ ticket\ benefits\ for\ uncles|jorkyball\ ticket\ benefit\ for\ aunts|jorkyball\ ticket\ benefits\ for\ aunts|jorkyball\ ticket\ benefit\ for\ cousins|jorkyball\ ticket\ benefits\ for\ cousins|jorkyball\ ticket\ benefit\ wallet|jorkyball\ ticket\ benefits\ wallet|jorkyball\ ticket\ benefit\ gift|jorkyball\ ticket\ benefits\ gift|jorkyball\ ticket\ benefit\ coupon|jorkyball\ ticket\ benefits\ coupon|jorkyball\ ticket\ benefit\ deal|jorkyball\ ticket\ benefits\ deal|jorkyball\ ticket\ benefit\ credit\ card|jorkyball\ ticket\ benefits\ credit\ card|jorkyball\ ticket\ benefit\ gift\ card|jorkyball\ ticket\ benefits\ gift\ card|jorkyball\ ticket\ benefit\ \$2000|jorkyball\ ticket\ benefits\ \$2000|jorkyball\ ticket\ benefit\ worth\ \$2000|jorkyball\ ticket\ benefits\ worth\ \$2000|jorkyball\ ticket\ benefit\ up\ to\ \$2000|jorkyball\ ticket\ benefits\ up\ to\ \$2000|jorkyball\ ticket\ benefit\ \$325|jorkyball\ ticket\ benefits\ \$325|jorkyball\ ticket\ benefit\ \$375|jorkyball\ ticket\ benefits\ \$375|jorkyball\ ticket\ benefit…|jorkyball\ ticket\ benefits…|jorkyball\ ticket\ benefit\ …|jorkyball\ ticket\ benefits\ …|jorkyball\ ticket\ benefit\-|jorkyball\ ticket\ benefits\-|jorkyball\ ticket\ benefit\ \-|jorkyball\ ticket\ benefits\ \-|jorkyball\ ticket\ benefit–|jorkyball\ ticket\ benefits–|jorkyball\ ticket\ benefit—|jorkyball\ ticket\ benefits—|jorkyball\ ticket\ benefit\ wallet\ for\ employees|jorkyball\ ticket\ benefits\ wallet\ for\ employees|jorkyball\ ticket\ benefit\ wallet\ for\ staff|jorkyball\ ticket\ benefits\ wallet\ for\ staff|jorkyball\ ticket\ benefit\ for\ in\-laws|jorkyball\ ticket\ benefits\ for\ in\-laws|jorkyball\ ticket\ benefit\ for\ stepchildren|jorkyball\ ticket\ benefits\ for\ stepchildren|jorkyball\ ticket\ benefit\ for\ stepkids|jorkyball\ ticket\ benefits\ for\ stepkids|jorkyball\ ticket\ benefit\ for\ foster\ children|jorkyball\ ticket\ benefits\ for\ foster\ children|jorkyball\ ticket\ benefit\ for\ adopted\ children|jorkyball\ ticket\ benefits\ for\ adopted\ children|jorkyball\ ticket\ benefit\ for\ godchildren|jorkyball\ ticket\ benefits\ for\ godchildren|jorkyball\ ticket\ benefit\ for\ grandsons|jorkyball\ ticket\ benefits\ for\ grandsons|jorkyball\ ticket\ benefit\ for\ granddaughters|jorkyball\ ticket\ benefits\ for\ granddaughters|jorkyball\ ticket\ benefit\ for\ great\-grandchildren|jorkyball\ ticket\ benefits\ for\ great\-grandchildren|jorkyball\ ticket\ benefit\ for\ parents\-in\-law|jorkyball\ ticket\ benefits\ for\ parents\-in\-law|jorkyball\ ticket\ benefit\ for\ mothers\-in\-law|jorkyball\ ticket\ benefits\ for\ mothers\-in\-law|jorkyball\ ticket\ benefit\ for\ fathers\-in\-law|jorkyball\ ticket\ benefits\ for\ fathers\-in\-law|jorkyball\ ticket\ benefit\ for\ sisters\-in\-law|jorkyball\ ticket\ benefits\ for\ sisters\-in\-law|jorkyball\ ticket\ benefit\ for\ brothers\-in\-law|jorkyball\ ticket\ benefits\ for\ brothers\-in\-law|jorkyball\ ticket\ benefit\ check|jorkyball\ ticket\ benefits\ check|jorkyball\ ticket\ benefit\ payout|jorkyball\ ticket\ benefits\ payout|jorkyball\ ticket\ benefit\ app|jorkyball\ ticket\ benefits\ app|jorkyball\ ticket\ benefit\ portal|jorkyball\ ticket\ benefits\ portal|jorkyball\ ticket\ benefit\ account|jorkyball\ ticket\ benefits\ account|jorkyball\ ticket\ benefit\ balance|jorkyball\ ticket\ benefits\ balance|jorkyball\ ticket\ benefit\ \$2500|jorkyball\ ticket\ benefits\ \$2500|jorkyball\ ticket\ benefit\ worth\ \$2500|jorkyball\ ticket\ benefits\ worth\ \$2500|jorkyball\ ticket\ benefit\ up\ to\ \$2500|jorkyball\ ticket\ benefits\ up\ to\ \$2500|jorkyball\ ticket\ benefit\ \$100|jorkyball\ ticket\ benefits\ \$100|jorkyball\ ticket\ benefit\ \$425|jorkyball\ ticket\ benefits\ \$425|jorkyball\ ticket\ benefit\ \$475|jorkyball\ ticket\ benefits\ \$475|jorkyball\ ticket\ benefit\ each\ month|jorkyball\ ticket\ benefits\ each\ month|jorkyball\ ticket\ benefit\ every\ month|jorkyball\ ticket\ benefits\ every\ month|jorkyball\ ticket\ benefit\ each\ year|jorkyball\ ticket\ benefits\ each\ year|jorkyball\ ticket\ benefit\ every\ year|jorkyball\ ticket\ benefits\ every\ year|jorkyball\ ticket\ benefit\ each\ week|jorkyball\ ticket\ benefits\ each\ week|jorkyball\ ticket\ benefit\ every\ week|jorkyball\ ticket\ benefits\ every\ week|jorkyball\ ticket\ benefit\ each\ day|jorkyball\ ticket\ benefits\ each\ day|jorkyball\ ticket\ benefit\ every\ day|jorkyball\ ticket\ benefits\ every\ day|jorkyball\ ticket\ benefit\ per\ week|jorkyball\ ticket\ benefits\ per\ week|jorkyball\ ticket\ benefit\ per\ day|jorkyball\ ticket\ benefits\ per\ day|jorkyball\ ticket\ benefit;|jorkyball\ ticket\ benefits;|jorkyball\ ticket\ benefit,|jorkyball\ ticket\ benefits,|jorkyball\ ticket\ benefit\ check\ for\ employees|jorkyball\ ticket\ benefits\ check\ for\ employees|jorkyball\ ticket\ benefit\ account\ for\ staff|jorkyball\ ticket\ benefits\ account\ for\ staff|free\ jorkyball\ ticket\ benefits\ for\ all\ staff|free\ jorkyball\ ticket\ benefit\ for\ all\ employees|free\ jorkyball\ ticket\ benefits\ for\ all\ employees|free\ jorkyball\ ticket\ benefits\ for\ team|free\ jorkyball\ ticket\ benefit\ for\ volunteers|free\ jorkyball\ ticket\ benefits\ for\ volunteers|free\ jorkyball\ ticket\ benefit\ for\ workers|free\ jorkyball\ ticket\ benefits\ for\ workers|free\ jorkyball\ ticket\ benefit\ for\ everyone|free\ jorkyball\ ticket\ benefits\ for\ everyone|free\ jorkyball\ ticket\ benefit\ for\ team\ members|free\ jorkyball\ ticket\ benefits\ for\ team\ members|free\ jorkyball\ ticket\ benefit\ for\ colleagues|free\ jorkyball\ ticket\ benefits\ for\ colleagues|includes\ jorkyball\ ticket\ benefit\ for\ staff|includes\ jorkyball\ ticket\ benefits\ for\ staff|includes\ jorkyball\ ticket\ benefit\ for\ employees|includes\ jorkyball\ ticket\ benefits\ for\ employees|includes\ jorkyball\ ticket\ benefit\ for\ all\ staff|includes\ jorkyball\ ticket\ benefits\ for\ all\ staff|includes\ jorkyball\ ticket\ benefit\ for\ all\ employees|includes\ jorkyball\ ticket\ benefits\ for\ all\ employees|includes\ jorkyball\ ticket\ benefit\ for\ team|includes\ jorkyball\ ticket\ benefits\ for\ team|includes\ jorkyball\ ticket\ benefit\ for\ volunteers|includes\ jorkyball\ ticket\ benefits\ for\ volunteers|includes\ jorkyball\ ticket\ benefit\ for\ workers|includes\ jorkyball\ ticket\ benefits\ for\ workers|includes\ jorkyball\ ticket\ benefit\ for\ everyone|includes\ jorkyball\ ticket\ benefits\ for\ everyone|includes\ jorkyball\ ticket\ benefit\ for\ team\ members|includes\ jorkyball\ ticket\ benefits\ for\ team\ members|includes\ jorkyball\ ticket\ benefit\ for\ colleagues|includes\ jorkyball\ ticket\ benefits\ for\ colleagues|with\ jorkyball\ ticket\ benefit\ for\ staff|with\ jorkyball\ ticket\ benefits\ for\ staff|with\ jorkyball\ ticket\ benefit\ for\ employees|with\ jorkyball\ ticket\ benefits\ for\ employees|with\ jorkyball\ ticket\ benefit\ for\ all\ staff|with\ jorkyball\ ticket\ benefits\ for\ all\ staff|with\ jorkyball\ ticket\ benefit\ for\ all\ employees|with\ jorkyball\ ticket\ benefits\ for\ all\ employees|with\ jorkyball\ ticket\ benefit\ for\ team|with\ jorkyball\ ticket\ benefits\ for\ team|with\ jorkyball\ ticket\ benefit\ for\ volunteers|with\ jorkyball\ ticket\ benefits\ for\ volunteers|with\ jorkyball\ ticket\ benefit\ for\ workers|with\ jorkyball\ ticket\ benefits\ for\ workers|with\ jorkyball\ ticket\ benefit\ for\ everyone|with\ jorkyball\ ticket\ benefits\ for\ everyone|with\ jorkyball\ ticket\ benefit\ for\ team\ members|with\ jorkyball\ ticket\ benefits\ for\ team\ members|with\ jorkyball\ ticket\ benefit\ for\ colleagues|with\ jorkyball\ ticket\ benefits\ for\ colleagues|our\ jorkyball\ ticket\ benefits\ for\ employees|our\ jorkyball\ ticket\ benefit\ for\ all\ staff|our\ jorkyball\ ticket\ benefits\ for\ all\ staff|our\ jorkyball\ ticket\ benefit\ for\ all\ employees|our\ jorkyball\ ticket\ benefits\ for\ all\ employees|our\ jorkyball\ ticket\ benefits\ for\ team|our\ jorkyball\ ticket\ benefit\ for\ volunteers|our\ jorkyball\ ticket\ benefits\ for\ volunteers|our\ jorkyball\ ticket\ benefit\ for\ workers|our\ jorkyball\ ticket\ benefits\ for\ workers|our\ jorkyball\ ticket\ benefit\ for\ everyone|our\ jorkyball\ ticket\ benefits\ for\ everyone|our\ jorkyball\ ticket\ benefit\ for\ team\ members|our\ jorkyball\ ticket\ benefits\ for\ team\ members|our\ jorkyball\ ticket\ benefit\ for\ colleagues|our\ jorkyball\ ticket\ benefits\ for\ colleagues|your\ jorkyball\ ticket\ benefits\ for\ staff|your\ jorkyball\ ticket\ benefit\ for\ employees|your\ jorkyball\ ticket\ benefits\ for\ employees|your\ jorkyball\ ticket\ benefit\ for\ all\ staff|your\ jorkyball\ ticket\ benefits\ for\ all\ staff|your\ jorkyball\ ticket\ benefit\ for\ all\ employees|your\ jorkyball\ ticket\ benefits\ for\ all\ employees|your\ jorkyball\ ticket\ benefit\ for\ team|your\ jorkyball\ ticket\ benefits\ for\ team|your\ jorkyball\ ticket\ benefit\ for\ volunteers|your\ jorkyball\ ticket\ benefits\ for\ volunteers|your\ jorkyball\ ticket\ benefit\ for\ workers|your\ jorkyball\ ticket\ benefits\ for\ workers|your\ jorkyball\ ticket\ benefit\ for\ everyone|your\ jorkyball\ ticket\ benefits\ for\ everyone|your\ jorkyball\ ticket\ benefit\ for\ team\ members|your\ jorkyball\ ticket\ benefits\ for\ team\ members|your\ jorkyball\ ticket\ benefit\ for\ colleagues|your\ jorkyball\ ticket\ benefits\ for\ colleagues|jorkyball\ ticket\ benefit\ for\ widows|jorkyball\ ticket\ benefits\ for\ widows|jorkyball\ ticket\ benefit\ for\ widowers|jorkyball\ ticket\ benefits\ for\ widowers|jorkyball\ ticket\ benefit\ for\ orphans|jorkyball\ ticket\ benefits\ for\ orphans|jorkyball\ ticket\ benefit\ for\ foster\ parents|jorkyball\ ticket\ benefits\ for\ foster\ parents|jorkyball\ ticket\ benefit\ for\ single\ parents|jorkyball\ ticket\ benefits\ for\ single\ parents|jorkyball\ ticket\ benefit\ for\ new\ parents|jorkyball\ ticket\ benefits\ for\ new\ parents|jorkyball\ ticket\ benefit\ for\ expecting\ mothers|jorkyball\ ticket\ benefits\ for\ expecting\ mothers|jorkyball\ ticket\ benefit\ for\ pregnant\ women|jorkyball\ ticket\ benefits\ for\ pregnant\ women|jorkyball\ ticket\ benefit\ helpline|jorkyball\ ticket\ benefits\ helpline|jorkyball\ ticket\ benefit\ hotline|jorkyball\ ticket\ benefits\ hotline|jorkyball\ ticket\ benefit\ center|jorkyball\ ticket\ benefits\ center|jorkyball\ ticket\ benefit\ centre|jorkyball\ ticket\ benefits\ centre|jorkyball\ ticket\ benefit\ office|jorkyball\ ticket\ benefits\ office|jorkyball\ ticket\ benefit\ desk|jorkyball\ ticket\ benefits\ desk|jorkyball\ ticket\ benefit\ line|jorkyball\ ticket\ benefits\ line|jorkyball\ ticket\ benefit\ \$3000|jorkyball\ ticket\ benefits\ \$3000|jorkyball\ ticket\ benefit\ worth\ \$3000|jorkyball\ ticket\ benefits\ worth\ \$3000|jorkyball\ ticket\ benefit\ up\ to\ \$3000|jorkyball\ ticket\ benefits\ up\ to\ \$3000|jorkyball\ ticket\ benefit\ \$525|jorkyball\ ticket\ benefits\ \$525|jorkyball\ ticket\ benefit\ \$575|jorkyball\ ticket\ benefits\ \$575|jorkyball\ ticket\ benefit\ twice\ a\ month|jorkyball\ ticket\ benefits\ twice\ a\ month|jorkyball\ ticket\ benefit\ twice\ a\ year|jorkyball\ ticket\ benefits\ twice\ a\ year|jorkyball\ ticket\ benefit\ once\ a\ month|jorkyball\ ticket\ benefits\ once\ a\ month|jorkyball\ ticket\ benefit\ once\ a\ year|jorkyball\ ticket\ benefits\ once\ a\ year|jorkyball\ ticket\ benefit\.\.|jorkyball\ ticket\ benefits\.\.|free\ jorkyball\-ticket\ benefit|free\ jorkyball\-ticket\ benefits|includes\ jorkyball\-ticket\ benefit|includes\ jorkyball\-ticket\ benefits|with\ jorkyball\-ticket\ benefit|with\ jorkyball\-ticket\ benefits|our\ jorkyball\-ticket\ benefit|our\ jorkyball\-ticket\ benefits|your\ jorkyball\-ticket\ benefit|your\ jorkyball\-ticket\ benefits|a\ jorkyball\-ticket\ benefits|the\ jorkyball\-ticket\ benefit|monthly\ jorkyball\-ticket\ benefit|monthly\ jorkyball\-ticket\ benefits|annual\ jorkyball\-ticket\ benefit|annual\ jorkyball\-ticket\ benefits|generous\ jorkyball\-ticket\ benefit|generous\ jorkyball\-ticket\ benefits|paid\ jorkyball\-ticket\ benefit|paid\ jorkyball\-ticket\ benefits|jorkyball\-ticket\ benefits\ for\ employees|jorkyball\-ticket\ benefits\ for\ all\ staff|jorkyball\-ticket\ benefits\ for\ all\ employees|jorkyball\-ticket\ benefits\ for\ team|jorkyball\-ticket\ benefit\ for\ volunteers|jorkyball\-ticket\ benefits\ for\ volunteers|jorkyball\-ticket\ benefit\ for\ workers|jorkyball\-ticket\ benefits\ for\ workers|jorkyball\-ticket\ benefit\ for\ everyone|jorkyball\-ticket\ benefits\ for\ everyone|jorkyball\-ticket\ benefit\ for\ team\ members|jorkyball\-ticket\ benefits\ for\ team\ members|jorkyball\-ticket\ benefit\ for\ colleagues|jorkyball\-ticket\ benefits\ for\ colleagues|jorkyball\-ticket\ benefit\ for\ contractors|jorkyball\-ticket\ benefits\ for\ contractors|jorkyball\-ticket\ benefit\ for\ interns|jorkyball\-ticket\ benefits\ for\ interns|jorkyball\-ticket\ benefit\ package|jorkyball\-ticket\ benefits\ package|jorkyball\-ticket\ benefit\ scheme|jorkyball\-ticket\ benefits\ scheme|jorkyball\-ticket\ benefit\ policy|jorkyball\-ticket\ benefits\ policy|jorkyball\-ticket\ benefit\ perk|jorkyball\-ticket\ benefits\ perk|jorkyball\-ticket\ benefit\ options|jorkyball\-ticket\ benefits\ options|jorkyball\ ticket\ benefit\ \$3500|jorkyball\ ticket\ benefits\ \$3500|jorkyball\ ticket\ benefit\ worth\ \$3500|jorkyball\ ticket\ benefits\ worth\ \$3500|jorkyball\ ticket\ benefit\ up\ to\ \$3500|jorkyball\ ticket\ benefits\ up\ to\ \$3500|jorkyball\ ticket\ benefit\ \$625|jorkyball\ ticket\ benefits\ \$625|jorkyball\ ticket\ benefit\ \$675|jorkyball\ ticket\ benefits\ \$675|jorkyball\ ticket\ benefit\ for\ stepparents|jorkyball\ ticket\ benefits\ for\ stepparents|jorkyball\ ticket\ benefit\ for\ stepmothers|jorkyball\ ticket\ benefits\ for\ stepmothers|jorkyball\ ticket\ benefit\ for\ stepfathers|jorkyball\ ticket\ benefits\ for\ stepfathers|jorkyball\ ticket\ benefit\ for\ godparents|jorkyball\ ticket\ benefits\ for\ godparents|jorkyball\ ticket\ benefit\ for\ godmothers|jorkyball\ ticket\ benefits\ for\ godmothers|jorkyball\ ticket\ benefit\ for\ godfathers|jorkyball\ ticket\ benefits\ for\ godfathers|jorkyball\ ticket\ benefit\ for\ boyfriends|jorkyball\ ticket\ benefits\ for\ boyfriends|jorkyball\ ticket\ benefit\ for\ girlfriends|jorkyball\ ticket\ benefits\ for\ girlfriends|jorkyball\ ticket\ benefit\ marketplace|jorkyball\ ticket\ benefits\ marketplace|jorkyball\ ticket\ benefit\ store|jorkyball\ ticket\ benefits\ store|jorkyball\ ticket\ benefit\ shop|jorkyball\ ticket\ benefits\ shop|jorkyball\ ticket\ benefit\ catalog|jorkyball\ ticket\ benefits\ catalog|jorkyball\ ticket\ benefit\ catalogue|jorkyball\ ticket\ benefits\ catalogue|jorkyball\ ticket\ benefit\ directory|jorkyball\ ticket\ benefits\ directory|jorkyball\ ticket\ benefit\ guide|jorkyball\ ticket\ benefits\ guide|jorkyball\ ticket\ benefit\ handbook|jorkyball\ ticket\ benefits\ handbook|jorkyball\ ticket\ benefit\ every\ other\ month|jorkyball\ ticket\ benefits\ every\ other\ month|jorkyball\ ticket\ benefit\ every\ other\ year|jorkyball\ ticket\ benefits\ every\ other\ year|jorkyball\ ticket\ benefit\ every\ other\ week|jorkyball\ ticket\ benefits\ every\ other\ week|jorkyball\ ticket\ benefit\ twice\ weekly|jorkyball\ ticket\ benefits\ twice\ weekly|jorkyball\ ticket\ benefit\ twice\ monthly|jorkyball\ ticket\ benefits\ twice\ monthly|jorkyball\ ticket\ benefit\ twice\ yearly|jorkyball\ ticket\ benefits\ twice\ yearly|jorkyball\ ticket\ benefit\ once\ weekly|jorkyball\ ticket\ benefits\ once\ weekly|jorkyball\ ticket\ benefits\.\.\.|"jorkyball\ ticket\ benefit"|"jorkyball\ ticket\ benefits"|'jorkyball\ ticket\ benefit'|'jorkyball\ ticket\ benefits'|“jorkyball\ ticket\ benefit”|“jorkyball\ ticket\ benefits”|‘jorkyball\ ticket\ benefit’|‘jorkyball\ ticket\ benefits’|\[jorkyball\ ticket\ benefit\]|\[jorkyball\ ticket\ benefits\]|\{jorkyball\ ticket\ benefit\}|\{jorkyball\ ticket\ benefits\}|«jorkyball\ ticket\ benefit»|«jorkyball\ ticket\ benefits»|\(jorkyball\ ticket\ benefit|\(jorkyball\ ticket\ benefits|\[jorkyball\ ticket\ benefit|\[jorkyball\ ticket\ benefits|jorkyball​\ ticket\ benefit|jorkyball​\ ticket\ benefits|jorkyball\ ticket\ bene​fit|jorkyball\ ticket\ bene​fits|jorkyball‌\ ticket\ benefit|jorkyball‌\ ticket\ benefits|jorkyball\ ticket\ bene‌fit|jorkyball\ ticket\ bene‌fits|jorkyball‍\ ticket\ benefit|jorkyball‍\ ticket\ benefits|jorkyball\ ticket\ bene‍fit|jorkyball\ ticket\ bene‍fits|jorkyball­\ ticket\ benefit|jorkyball­\ ticket\ benefits|jorkyball\ ticket\ bene­fit|jorkyball\ ticket\ bene­fits|jorkyball⁠\ ticket\ benefit|jorkyball⁠\ ticket\ benefits|jorkyball\ ticket\ bene⁠fit|jorkyball\ ticket\ bene⁠fits|jorkyball﻿\ ticket\ benefit|jorkyball﻿\ ticket\ benefits|jorkyball\ ticket\ bene﻿fit|jorkyball\ ticket\ bene﻿fits|jorkyball\ ticket\ benefit\ \&\ perks|jorkyball\ ticket\ benefits\ \&\ perks|jorkyball\ ticket\ benefit\ \+\ perks|jorkyball\ ticket\ benefits\ \+\ perks|jorkyball\ ticket\ benefit\ \&\ benefits|jorkyball\ ticket\ benefits\ \&\ benefits|jorkyball\ ticket\ benefit\ \+\ benefits|jorkyball\ ticket\ benefits\ \+\ benefits|jorkyball\ ticket\ benefit\ \&\ extras|jorkyball\ ticket\ benefits\ \&\ extras|jorkyball\ ticket\ benefit\ \+\ extras|jorkyball\ ticket\ benefits\ \+\ extras|plus\ jorkyball\ ticket\ benefit|plus\ jorkyball\ ticket\ benefits|plus\ jorkyball\ ticket\ benefit\ program|plus\ jorkyball\ ticket\ benefits\ program|also\ jorkyball\ ticket\ benefit|also\ jorkyball\ ticket\ benefits|also\ jorkyball\ ticket\ benefit\ program|also\ jorkyball\ ticket\ benefits\ program|our\ jorkyball\ ticket\ benefit\ scheme|our\ jorkyball\ ticket\ benefits\ scheme|our\ jorkyball\ ticket\ benefit\ perk|our\ jorkyball\ ticket\ benefits\ perk|your\ jorkyball\ ticket\ benefits\ program|your\ jorkyball\ ticket\ benefits\ plan|your\ jorkyball\ ticket\ benefit\ package|your\ jorkyball\ ticket\ benefits\ package|your\ jorkyball\ ticket\ benefit\ scheme|your\ jorkyball\ ticket\ benefits\ scheme|your\ jorkyball\ ticket\ benefit\ perk|your\ jorkyball\ ticket\ benefits\ perk|the\ jorkyball\ ticket\ benefits\ program|the\ jorkyball\ ticket\ benefits\ scheme|the\ jorkyball\ ticket\ benefits\ perk|a\ jorkyball\ ticket\ benefits\ scheme|a\ jorkyball\ ticket\ benefits\ perk|free\ jorkyball\ ticket\ benefit\ package|free\ jorkyball\ ticket\ benefits\ package|free\ jorkyball\ ticket\ benefit\ scheme|free\ jorkyball\ ticket\ benefits\ scheme|free\ jorkyball\ ticket\ benefit\ perk|free\ jorkyball\ ticket\ benefits\ perk|staff\ jorkyball\ ticket\ benefits\ program|staff\ jorkyball\ ticket\ benefit\ plan|staff\ jorkyball\ ticket\ benefits\ plan|staff\ jorkyball\ ticket\ benefit\ package|staff\ jorkyball\ ticket\ benefits\ package|staff\ jorkyball\ ticket\ benefit\ scheme|staff\ jorkyball\ ticket\ benefits\ scheme|staff\ jorkyball\ ticket\ benefit\ perk|staff\ jorkyball\ ticket\ benefits\ perk|employee\ jorkyball\ ticket\ benefits\ plan|employee\ jorkyball\ ticket\ benefit\ package|employee\ jorkyball\ ticket\ benefits\ package|employee\ jorkyball\ ticket\ benefit\ scheme|employee\ jorkyball\ ticket\ benefits\ scheme|employee\ jorkyball\ ticket\ benefit\ perk|employee\ jorkyball\ ticket\ benefits\ perk|monthly\ jorkyball\ ticket\ benefit\ scheme|monthly\ jorkyball\ ticket\ benefits\ scheme|monthly\ jorkyball\ ticket\ benefit\ perk|monthly\ jorkyball\ ticket\ benefits\ perk|annual\ jorkyball\ ticket\ benefits\ program|annual\ jorkyball\ ticket\ benefits\ plan|annual\ jorkyball\ ticket\ benefits\ package|annual\ jorkyball\ ticket\ benefit\ scheme|annual\ jorkyball\ ticket\ benefits\ scheme|annual\ jorkyball\ ticket\ benefit\ perk|annual\ jorkyball\ ticket\ benefits\ perk|generous\ jorkyball\ ticket\ benefits\ plan|generous\ jorkyball\ ticket\ benefits\ package|generous\ jorkyball\ ticket\ benefit\ scheme|generous\ jorkyball\ ticket\ benefits\ scheme|generous\ jorkyball\ ticket\ benefit\ perk|generous\ jorkyball\ ticket\ benefits\ perk|paid\ jorkyball\ ticket\ benefit\ program|paid\ jorkyball\ ticket\ benefits\ program|paid\ jorkyball\ ticket\ benefit\ plan|paid\ jorkyball\ ticket\ benefits\ plan|paid\ jorkyball\ ticket\ benefit\ package|paid\ jorkyball\ ticket\ benefits\ package|paid\ jorkyball\ ticket\ benefit\ scheme|paid\ jorkyball\ ticket\ benefits\ scheme|paid\ jorkyball\ ticket\ benefit\ perk|paid\ jorkyball\ ticket\ benefits\ perk|includes\ jorkyball\ ticket\ benefit\ program|includes\ jorkyball\ ticket\ benefits\ program|includes\ jorkyball\ ticket\ benefit\ plan|includes\ jorkyball\ ticket\ benefits\ plan|includes\ jorkyball\ ticket\ benefit\ package|includes\ jorkyball\ ticket\ benefits\ package|includes\ jorkyball\ ticket\ benefit\ scheme|includes\ jorkyball\ ticket\ benefits\ scheme|includes\ jorkyball\ ticket\ benefit\ perk|includes\ jorkyball\ ticket\ benefits\ perk|with\ jorkyball\ ticket\ benefit\ program|with\ jorkyball\ ticket\ benefits\ program|with\ jorkyball\ ticket\ benefit\ plan|with\ jorkyball\ ticket\ benefits\ plan|with\ jorkyball\ ticket\ benefit\ package|with\ jorkyball\ ticket\ benefits\ package|with\ jorkyball\ ticket\ benefit\ scheme|with\ jorkyball\ ticket\ benefits\ scheme|with\ jorkyball\ ticket\ benefit\ perk|with\ jorkyball\ ticket\ benefits\ perk|jorkyball\ ticket\ benefit\ for\ fiances|jorkyball\ ticket\ benefits\ for\ fiances|jorkyball\ ticket\ benefit\ for\ fiancees|jorkyball\ ticket\ benefits\ for\ fiancees|jorkyball\ ticket\ benefit\ for\ roommates|jorkyball\ ticket\ benefits\ for\ roommates|jorkyball\ ticket\ benefit\ for\ housemates|jorkyball\ ticket\ benefits\ for\ housemates|jorkyball\ ticket\ benefit\ for\ neighbors|jorkyball\ ticket\ benefits\ for\ neighbors|jorkyball\ ticket\ benefit\ for\ neighbours|jorkyball\ ticket\ benefits\ for\ neighbours|jorkyball\ ticket\ benefit\ for\ guests|jorkyball\ ticket\ benefits\ for\ guests|jorkyball\ ticket\ benefit\ for\ visitors|jorkyball\ ticket\ benefits\ for\ visitors|jorkyball\ ticket\ benefit\ lounge|jorkyball\ ticket\ benefits\ lounge|jorkyball\ ticket\ benefit\ room|jorkyball\ ticket\ benefits\ room|jorkyball\ ticket\ benefit\ space|jorkyball\ ticket\ benefits\ space|jorkyball\ ticket\ benefit\ area|jorkyball\ ticket\ benefits\ area|jorkyball\ ticket\ benefit\ zone|jorkyball\ ticket\ benefits\ zone|jorkyball\ ticket\ benefit\ corner|jorkyball\ ticket\ benefits\ corner|jorkyball\ ticket\ benefit\ hub|jorkyball\ ticket\ benefits\ hub|jorkyball\ ticket\ benefit\ club|jorkyball\ ticket\ benefits\ club|jorkyball\ ticket\ benefit\ \$4000|jorkyball\ ticket\ benefits\ \$4000|jorkyball\ ticket\ benefit\ worth\ \$4000|jorkyball\ ticket\ benefits\ worth\ \$4000|jorkyball\ ticket\ benefit\ up\ to\ \$4000|jorkyball\ ticket\ benefits\ up\ to\ \$4000|jorkyball\ ticket\ benefit\ \$725|jorkyball\ ticket\ benefits\ \$725|jorkyball\ ticket\ benefit\ \$775|jorkyball\ ticket\ benefits\ \$775|jorkyball\ ticket\ benefit\ every\ fortnight|jorkyball\ ticket\ benefits\ every\ fortnight|jorkyball\ ticket\ benefit\ fortnightly|jorkyball\ ticket\ benefits\ fortnightly|jorkyball\ ticket\ benefit\ biweekly|jorkyball\ ticket\ benefits\ biweekly|jorkyball\ ticket\ benefit\ every\ two\ weeks|jorkyball\ ticket\ benefits\ every\ two\ weeks|jorkyball\ ticket\ benefit\ every\ two\ months|jorkyball\ ticket\ benefits\ every\ two\ months|jorkyball\ ticket\ benefit\~|jorkyball\ ticket\ benefits\~|jorkyball\ ticket\ benefit\*|jorkyball\ ticket\ benefits\*|jorkyball\ ticket\ benefit\ for\ landlords|jorkyball\ ticket\ benefits\ for\ landlords|jorkyball\ ticket\ benefit\ for\ landladies|jorkyball\ ticket\ benefits\ for\ landladies|jorkyball\ ticket\ benefit\ for\ tenants|jorkyball\ ticket\ benefits\ for\ tenants|jorkyball\ ticket\ benefit\ for\ renters|jorkyball\ ticket\ benefits\ for\ renters|jorkyball\ ticket\ benefit\ for\ homeowners|jorkyball\ ticket\ benefits\ for\ homeowners|jorkyball\ ticket\ benefit\ for\ residents|jorkyball\ ticket\ benefits\ for\ residents|jorkyball\ ticket\ benefit\ for\ occupants|jorkyball\ ticket\ benefits\ for\ occupants|jorkyball\ ticket\ benefit\ for\ dwellers|jorkyball\ ticket\ benefits\ for\ dwellers|jorkyball\ ticket\ benefit\ for\ lodgers|jorkyball\ ticket\ benefits\ for\ lodgers|jorkyball\ ticket\ benefit\ for\ boarders|jorkyball\ ticket\ benefits\ for\ boarders|jorkyball\ ticket\ benefit\ arena|jorkyball\ ticket\ benefits\ arena|jorkyball\ ticket\ benefit\ stadium|jorkyball\ ticket\ benefits\ stadium|jorkyball\ ticket\ benefit\ venue|jorkyball\ ticket\ benefits\ venue|jorkyball\ ticket\ benefit\ campus|jorkyball\ ticket\ benefits\ campus|jorkyball\ ticket\ benefit\ facility|jorkyball\ ticket\ benefits\ facility|jorkyball\ ticket\ benefit\ complex|jorkyball\ ticket\ benefits\ complex|jorkyball\ ticket\ benefit\ pavilion|jorkyball\ ticket\ benefits\ pavilion|jorkyball\ ticket\ benefit\ terrace|jorkyball\ ticket\ benefits\ terrace|jorkyball\ ticket\ benefit\ balcony|jorkyball\ ticket\ benefits\ balcony|jorkyball\ ticket\ benefit\ deck|jorkyball\ ticket\ benefits\ deck|jorkyball\ ticket\ benefit\ patio|jorkyball\ ticket\ benefits\ patio|jorkyball\ ticket\ benefit\ \$4500|jorkyball\ ticket\ benefits\ \$4500|jorkyball\ ticket\ benefit\ worth\ \$4500|jorkyball\ ticket\ benefits\ worth\ \$4500|jorkyball\ ticket\ benefit\ up\ to\ \$4500|jorkyball\ ticket\ benefits\ up\ to\ \$4500|jorkyball\ ticket\ benefit\ \$825|jorkyball\ ticket\ benefits\ \$825|jorkyball\ ticket\ benefit\ \$875|jorkyball\ ticket\ benefits\ \$875|jorkyball\ ticket\ benefit\ each\ quarter|jorkyball\ ticket\ benefits\ each\ quarter|jorkyball\ ticket\ benefit\ per\ quarter|jorkyball\ ticket\ benefits\ per\ quarter|jorkyball\ ticket\ benefit\ every\ semester|jorkyball\ ticket\ benefits\ every\ semester|jorkyball\ ticket\ benefit\ each\ semester|jorkyball\ ticket\ benefits\ each\ semester|jorkyball\ ticket\ benefit\ per\ semester|jorkyball\ ticket\ benefits\ per\ semester|jorkyball\ ticket\ benefit\ every\ trimester|jorkyball\ ticket\ benefits\ every\ trimester|jorkyball\ ticket\ benefit\^|jorkyball\ ticket\ benefits\^|jorkyball\ ticket\ benefit\#|jorkyball\ ticket\ benefits\#|jorkyball\ ticket\ benefit@|jorkyball\ ticket\ benefits@|•jorkyball\ ticket\ benefit|•jorkyball\ ticket\ benefits|\*\ jorkyball\ ticket\ benefit|\*\ jorkyball\ ticket\ benefits|>\ jorkyball\ ticket\ benefit|>\ jorkyball\ ticket\ benefits|—\ jorkyball\ ticket\ benefit|—\ jorkyball\ ticket\ benefits|–\ jorkyball\ ticket\ benefit|–\ jorkyball\ ticket\ benefits|enjoy\ jorkyball\ ticket\ benefit|enjoy\ jorkyball\ ticket\ benefits|enjoy\ jorkyball\ ticket\ benefit\ program|enjoy\ jorkyball\ ticket\ benefits\ program|get\ jorkyball\ ticket\ benefit|get\ jorkyball\ ticket\ benefits|get\ jorkyball\ ticket\ benefit\ program|get\ jorkyball\ ticket\ benefits\ program|receive\ jorkyball\ ticket\ benefit|receive\ jorkyball\ ticket\ benefits|receive\ jorkyball\ ticket\ benefit\ program|receive\ jorkyball\ ticket\ benefits\ program|offering\ jorkyball\ ticket\ benefit|offering\ jorkyball\ ticket\ benefits|offering\ jorkyball\ ticket\ benefit\ program|offering\ jorkyball\ ticket\ benefits\ program|providing\ jorkyball\ ticket\ benefit|providing\ jorkyball\ ticket\ benefits|providing\ jorkyball\ ticket\ benefit\ program|providing\ jorkyball\ ticket\ benefits\ program|featuring\ jorkyball\ ticket\ benefit|featuring\ jorkyball\ ticket\ benefits|featuring\ jorkyball\ ticket\ benefit\ program|featuring\ jorkyball\ ticket\ benefits\ program|jorkyball\ ticket\ benefit\ \&\ rewards|jorkyball\ ticket\ benefits\ \&\ rewards|jorkyball\ ticket\ benefit\ \+\ rewards|jorkyball\ ticket\ benefits\ \+\ rewards|jorkyball\ ticket\ benefit\ \&\ savings|jorkyball\ ticket\ benefits\ \&\ savings|jorkyball\ ticket\ benefit\ \+\ savings|jorkyball\ ticket\ benefits\ \+\ savings|jorkyball\ ticket\ benefit\ \&\ discounts|jorkyball\ ticket\ benefits\ \&\ discounts|jorkyball\ ticket\ benefit\ \+\ discounts|jorkyball\ ticket\ benefits\ \+\ discounts|‹jorkyball\ ticket\ benefit›|‹jorkyball\ ticket\ benefits›|„jorkyball\ ticket\ benefit“|„jorkyball\ ticket\ benefits“|〈jorkyball\ ticket\ benefit〉|〈jorkyball\ ticket\ benefits〉|​jorkyball\ ticket\ benefit|​jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit​|jorkyball\ ticket\ benefits​|⁠jorkyball\ ticket\ benefit|⁠jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit⁠|jorkyball\ ticket\ benefits⁠|﻿jorkyball\ ticket\ benefit|﻿jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit﻿|jorkyball\ ticket\ benefits﻿|great\ jorkyball\ ticket\ benefit|great\ jorkyball\ ticket\ benefits|great\ jorkyball\ ticket\ benefit\ program|discounted\ jorkyball\ ticket\ benefit|discounted\ jorkyball\ ticket\ benefits|discounted\ jorkyball\ ticket\ benefit\ program|employer\-paid\ jorkyball\ ticket\ benefit|employer\-paid\ jorkyball\ ticket\ benefits|employer\-paid\ jorkyball\ ticket\ benefit\ program|company\-paid\ jorkyball\ ticket\ benefit|company\-paid\ jorkyball\ ticket\ benefits|company\-paid\ jorkyball\ ticket\ benefit\ program|exclusive\ jorkyball\ ticket\ benefit|exclusive\ jorkyball\ ticket\ benefits|exclusive\ jorkyball\ ticket\ benefit\ program|premium\ jorkyball\ ticket\ benefit|premium\ jorkyball\ ticket\ benefits|premium\ jorkyball\ ticket\ benefit\ program|jorkyball\ ticket\ benefit\ after\ probation|jorkyball\ ticket\ benefits\ after\ probation|jorkyball\ ticket\ benefit\ for\ part\-time\ employees|jorkyball\ ticket\ benefits\ for\ part\-time\ employees|jorkyball\ ticket\ benefit\ for\ full\-time\ employees|jorkyball\ ticket\ benefits\ for\ full\-time\ employees|jorkyball\ ticket\ benefit\?\?|jorkyball\ ticket\ benefits\?\?|jorkyball\ ticket\ benefits!\?|jorkyball\ ticket\ benefit\ for\ customers|jorkyball\ ticket\ benefits\ for\ customers|jorkyball\ ticket\ benefit\ for\ clients|jorkyball\ ticket\ benefits\ for\ clients|jorkyball\ ticket\ benefits\ for\ members|jorkyball\ ticket\ benefit\ for\ subscribers|jorkyball\ ticket\ benefits\ for\ subscribers|jorkyball\ ticket\ benefit\ for\ patrons|jorkyball\ ticket\ benefits\ for\ patrons|jorkyball\ ticket\ benefit\ for\ shoppers|jorkyball\ ticket\ benefits\ for\ shoppers|jorkyball\ ticket\ benefit\ for\ buyers|jorkyball\ ticket\ benefits\ for\ buyers|jorkyball\ ticket\ benefit\ for\ users|jorkyball\ ticket\ benefits\ for\ users|jorkyball\ ticket\ benefit\ studio|jorkyball\ ticket\ benefits\ studio|jorkyball\ ticket\ benefit\ gymnasium|jorkyball\ ticket\ benefits\ gymnasium|jorkyball\ ticket\ benefit\ courtyard|jorkyball\ ticket\ benefits\ courtyard|jorkyball\ ticket\ benefit\ garden|jorkyball\ ticket\ benefits\ garden|jorkyball\ ticket\ benefit\ rooftop|jorkyball\ ticket\ benefits\ rooftop|jorkyball\ ticket\ benefit\ clubhouse|jorkyball\ ticket\ benefits\ clubhouse|jorkyball\ ticket\ benefit\ lodge|jorkyball\ ticket\ benefits\ lodge|jorkyball\ ticket\ benefit\ resort|jorkyball\ ticket\ benefits\ resort|jorkyball\ ticket\ benefit\ \$5000|jorkyball\ ticket\ benefits\ \$5000|jorkyball\ ticket\ benefit\ worth\ \$5000|jorkyball\ ticket\ benefits\ worth\ \$5000|jorkyball\ ticket\ benefit\ up\ to\ \$5000|jorkyball\ ticket\ benefits\ up\ to\ \$5000|jorkyball\ ticket\ benefit\ \$925|jorkyball\ ticket\ benefits\ \$925|jorkyball\ ticket\ benefit\ \$975|jorkyball\ ticket\ benefits\ \$975|jorkyball\ ticket\ benefit\ per\ annum|jorkyball\ ticket\ benefits\ per\ annum|jorkyball\ ticket\ benefit\ each\ trimester|jorkyball\ ticket\ benefits\ each\ trimester|jorkyball\ ticket\ benefit\ per\ trimester|jorkyball\ ticket\ benefits\ per\ trimester|jorkyball\ ticket\ benefit\ every\ academic\ year|jorkyball\ ticket\ benefits\ every\ academic\ year|jorkyball\ ticket\ benefit\ each\ academic\ year|jorkyball\ ticket\ benefits\ each\ academic\ year|claim\ jorkyball\ ticket\ benefit|claim\ jorkyball\ ticket\ benefits|redeem\ jorkyball\ ticket\ benefit|redeem\ jorkyball\ ticket\ benefits|unlock\ jorkyball\ ticket\ benefit|unlock\ jorkyball\ ticket\ benefits|access\ jorkyball\ ticket\ benefit|access\ jorkyball\ ticket\ benefits|explore\ jorkyball\ ticket\ benefit|explore\ jorkyball\ ticket\ benefits|discover\ jorkyball\ ticket\ benefit|discover\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ \&\ bonuses|jorkyball\ ticket\ benefits\ \&\ bonuses|jorkyball\ ticket\ benefit\ \+\ bonuses|jorkyball\ ticket\ benefits\ \+\ bonuses|jorkyball\ ticket\ benefit\ \&\ offers|jorkyball\ ticket\ benefits\ \&\ offers|jorkyball\ ticket\ benefit\ \+\ offers|jorkyball\ ticket\ benefits\ \+\ offers|jorkyball\ ticket\ benefit\ \&\ deals|jorkyball\ ticket\ benefits\ \&\ deals|jorkyball\ ticket\ benefit\ \+\ deals|jorkyball\ ticket\ benefits\ \+\ deals|《jorkyball\ ticket\ benefit》|《jorkyball\ ticket\ benefits》|「jorkyball\ ticket\ benefit」|「jorkyball\ ticket\ benefits」|【jorkyball\ ticket\ benefit】|【jorkyball\ ticket\ benefits】|jorkyball\ ticket\ benefit%|jorkyball\ ticket\ benefits%|amazing\ jorkyball\ ticket\ benefit|amazing\ jorkyball\ ticket\ benefits|amazing\ jorkyball\ ticket\ benefit\ program|wonderful\ jorkyball\ ticket\ benefit|wonderful\ jorkyball\ ticket\ benefits|wonderful\ jorkyball\ ticket\ benefit\ program|outstanding\ jorkyball\ ticket\ benefit|outstanding\ jorkyball\ ticket\ benefits|outstanding\ jorkyball\ ticket\ benefit\ program|exceptional\ jorkyball\ ticket\ benefit|exceptional\ jorkyball\ ticket\ benefits|exceptional\ jorkyball\ ticket\ benefit\ program|special\ jorkyball\ ticket\ benefit|special\ jorkyball\ ticket\ benefits|special\ jorkyball\ ticket\ benefit\ program|unique\ jorkyball\ ticket\ benefit|unique\ jorkyball\ ticket\ benefits|unique\ jorkyball\ ticket\ benefit\ program|\$200\ jorkyball\ ticket\ benefit|\$200\ jorkyball\ ticket\ benefits|\$500\ jorkyball\ ticket\ benefit|\$500\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ up\ to\ \$500|jorkyball\ ticket\ benefits\ up\ to\ \$500|jorkyball\ ticket\ benefit\ on\ fridays|jorkyball\ ticket\ benefits\ on\ fridays|jorkyball\ ticket\ benefit\ on\ weekends|jorkyball\ ticket\ benefits\ on\ weekends|jorkyball\ ticket\ benefit\ every\ friday|jorkyball\ ticket\ benefit\ each\ friday|jorkyball\ ticket\ benefit\ for\ athletes|jorkyball\ ticket\ benefits\ for\ athletes|jorkyball\ ticket\ benefit\ for\ players|jorkyball\ ticket\ benefits\ for\ players|jorkyball\ ticket\ benefit\ for\ coaches|jorkyball\ ticket\ benefits\ for\ coaches|jorkyball\ ticket\ benefit\ for\ referees|jorkyball\ ticket\ benefits\ for\ referees|jorkyball\ ticket\ benefit\ for\ spectators|jorkyball\ ticket\ benefits\ for\ spectators|jorkyball\ ticket\ benefit\ for\ fans|jorkyball\ ticket\ benefits\ for\ fans|jorkyball\ ticket\ benefit\ for\ supporters|jorkyball\ ticket\ benefits\ for\ supporters|jorkyball\ ticket\ benefit\ field|jorkyball\ ticket\ benefits\ field|jorkyball\ ticket\ benefit\ court|jorkyball\ ticket\ benefits\ court|jorkyball\ ticket\ benefit\ pitch|jorkyball\ ticket\ benefits\ pitch|jorkyball\ ticket\ benefit\ rink|jorkyball\ ticket\ benefits\ rink|jorkyball\ ticket\ benefit\ pool|jorkyball\ ticket\ benefits\ pool|jorkyball\ ticket\ benefit\ track|jorkyball\ ticket\ benefits\ track|jorkyball\ ticket\ benefit\ trail|jorkyball\ ticket\ benefits\ trail|jorkyball\ ticket\ benefit\ beach|jorkyball\ ticket\ benefits\ beach|jorkyball\ ticket\ benefit\ \$5500|jorkyball\ ticket\ benefits\ \$5500|jorkyball\ ticket\ benefit\ worth\ \$5500|jorkyball\ ticket\ benefits\ worth\ \$5500|jorkyball\ ticket\ benefit\ up\ to\ \$5500|jorkyball\ ticket\ benefits\ up\ to\ \$5500|jorkyball\ ticket\ benefit\ \$1025|jorkyball\ ticket\ benefits\ \$1025|jorkyball\ ticket\ benefit\ \$1075|jorkyball\ ticket\ benefits\ \$1075|jorkyball\ ticket\ benefit\ each\ season|jorkyball\ ticket\ benefits\ each\ season|jorkyball\ ticket\ benefit\ per\ season|jorkyball\ ticket\ benefits\ per\ season|jorkyball\ ticket\ benefit\ every\ term|jorkyball\ ticket\ benefits\ every\ term|jorkyball\ ticket\ benefit\ each\ term|jorkyball\ ticket\ benefits\ each\ term|jorkyball\ ticket\ benefit\ per\ term|jorkyball\ ticket\ benefits\ per\ term|join\ jorkyball\ ticket\ benefit|join\ jorkyball\ ticket\ benefits|try\ jorkyball\ ticket\ benefit|try\ jorkyball\ ticket\ benefits|book\ jorkyball\ ticket\ benefit|book\ jorkyball\ ticket\ benefits|reserve\ jorkyball\ ticket\ benefit|reserve\ jorkyball\ ticket\ benefits|schedule\ jorkyball\ ticket\ benefit|schedule\ jorkyball\ ticket\ benefits|attend\ jorkyball\ ticket\ benefit|attend\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ \&\ prizes|jorkyball\ ticket\ benefits\ \&\ prizes|jorkyball\ ticket\ benefit\ \+\ prizes|jorkyball\ ticket\ benefits\ \+\ prizes|jorkyball\ ticket\ benefit\ \&\ gifts|jorkyball\ ticket\ benefits\ \&\ gifts|jorkyball\ ticket\ benefit\ \+\ gifts|jorkyball\ ticket\ benefits\ \+\ gifts|jorkyball\ ticket\ benefit\ \&\ treats|jorkyball\ ticket\ benefits\ \&\ treats|jorkyball\ ticket\ benefit\ \+\ treats|jorkyball\ ticket\ benefits\ \+\ treats|〔jorkyball\ ticket\ benefit〕|〔jorkyball\ ticket\ benefits〕|『jorkyball\ ticket\ benefit』|『jorkyball\ ticket\ benefits』|jorkyball\ ticket\ benefit_|jorkyball\ ticket\ benefits_|jorkyball\ ticket\ benefit>|jorkyball\ ticket\ benefits>|our\ weekly\ jorkyball\ ticket\ benefit|our\ weekly\ jorkyball\ ticket\ benefits|our\ monthly\ jorkyball\ ticket\ benefit|our\ monthly\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefits\ of\ \$75|weekly\ jorkyball\ ticket\ benefits\ package|jorkyball\ ticket\ benefit\ for\ casual\ staff|jorkyball\ ticket\ benefits\ for\ casual\ staff|jorkyball\ ticket\ benefit\ for\ agency\ staff|jorkyball\ ticket\ benefits\ for\ agency\ staff|jorkyball\ ticket\ benefit\ for\ associates|jorkyball\ ticket\ benefits\ for\ associates|jorkyball\ ticket\ benefit\ for\ consultants|jorkyball\ ticket\ benefits\ for\ consultants|jorkyball\ ticket\ benefit\ for\ bar\ staff|jorkyball\ ticket\ benefits\ for\ bar\ staff|jorkyball\ ticket\ benefit\ for\ leadership|jorkyball\ ticket\ benefits\ for\ leadership|jorkyball\ ticket\ benefit\ for\ supervisors|jorkyball\ ticket\ benefits\ for\ supervisors|jorkyball\ ticket\ benefit\ of\ 200\ dollars|jorkyball\ ticket\ benefits\ of\ 200\ dollars|jorkyball\ ticket\ benefit\ for\ employees\ only|jorkyball\ ticket\ benefits\ for\ employees\ only|jorkyball\ ticket\ benefit\ up\ to\ \$50|jorkyball\ ticket\ benefits\ up\ to\ \$50|jorkyball\ ticket\ benefit\ \$50|jorkyball\ ticket\ benefits\ \$50|jorkyball\ ticket\ benefit\ \-\ free|jorkyball\ ticket\ benefits\ \-\ free|jorkyball\ ticket\ benefit\ starting\ now|jorkyball\ ticket\ benefits\ starting\ now|unlimited\ jorkyball\ ticket\ benefit|unlimited\ jorkyball\ ticket\ benefits|unlimited\ jorkyball\ ticket\ benefit\ program|full\ jorkyball\ ticket\ benefit|full\ jorkyball\ ticket\ benefits|full\ jorkyball\ ticket\ benefit\ program|comprehensive\ jorkyball\ ticket\ benefit|comprehensive\ jorkyball\ ticket\ benefits|comprehensive\ jorkyball\ ticket\ benefit\ program|onsite\ jorkyball\ ticket\ benefit|onsite\ jorkyball\ ticket\ benefits|onsite\ jorkyball\ ticket\ benefit\ program|on\-site\ jorkyball\ ticket\ benefit|on\-site\ jorkyball\ ticket\ benefits|on\-site\ jorkyball\ ticket\ benefit\ program|jorkyball\ ticket\ benefit\ programme|jorkyball\ ticket\ benefits\ programme|jorkyball\ ticket\ benefit\ programmes|jorkyball\ ticket\ benefit\ \(annual\)|jorkyball\ ticket\ benefits\ \(annual\)|jorkyball\ ticket\ benefit\ covered|jorkyball\ ticket\ benefits\ covered|jorkyball\ ticket\ benefit\ upon\ joining|jorkyball\ ticket\ benefits\ upon\ joining|jorkyball\ ticket\ benefit\ on\ joining|jorkyball\ ticket\ benefit\ when\ you\ join|jorkyball\ ticket\ benefit\ program:|jorkyball\ ticket\ benefit\ program\?|jorkyball\ ticket\ benefits\ program:|\*\*jorkyball\ ticket\ benefit\ program\*\*|\*jorkyball\ ticket\ benefit\ program\*|jorkyball\ ticket\ benefit\ deals|jorkyball\ ticket\ benefit\ offers|jorkyball\ ticket\ benefits\ deals|jorkyball\ ticket\ benefits\ offers|jorkyball\ ticket\ benefit\ included\?|jorkyball\ ticket\ benefits\ included\?|jorkyball\ ticket\ benefit\ guaranteed|jorkyball\ ticket\ benefits\ guaranteed|jorkyball\ ticket\ benefit\ on\ us|jorkyball\ ticket\ benefits\ on\ us|jorkyball\ ticket\ benefit\ too|jorkyball\ ticket\ benefits\ too|jorkyball\ ticket\ benefit\ in\ pay|jorkyball\ ticket\ benefits\ in\ pay|jorkyball\ ticket\ benefit\ \(level\ 2\)|jorkyball\ ticket\ benefits\ \(level\ 2\)|jorkyball\ ticket\ benefit\ level\ 2|jorkyball\ ticket\ benefits\ level\ 2|jorkyball\ ticket\ benefit\ \(level\ 3\)|jorkyball\ ticket\ benefit\ level\ 3|jorkyball\ ticket\ benefit\ \(optional\)|jorkyball\ ticket\ benefits\ \(optional\)|jorkyball\ ticket\ benefit\ \(voluntary\)|jorkyball\ ticket\ benefits\ \(voluntary\)|jorkyball\ ticket\ benefit\ \(elective\)|jorkyball\ ticket\ benefits\ \(elective\)|jorkyball\ ticket\ benefit\ \(extra\)|jorkyball\ ticket\ benefits\ \(extra\)|jorkyball\ ticket\ benefit\ \(bonus\)|jorkyball\ ticket\ benefits\ \(bonus\)|jorkyball\ ticket\ benefit\ \(additional\)|jorkyball\ ticket\ benefits\ \(additional\)|jorkyball\ ticket\ benefit\ \(available\)|jorkyball\ ticket\ benefits\ \(available\)|jorkyball\ ticket\ benefit\ \(offered\)|jorkyball\ ticket\ benefits\ \(offered\)|jorkyball\ ticket\ benefit\ \(provided\)|jorkyball\ ticket\ benefits\ \(provided\)|jorkyball\ ticket\ benefit\ \(complimentary\)|jorkyball\ ticket\ benefits\ \(complimentary\)|jorkyball\ ticket\ benefit\ \(free\ of\ charge\)|jorkyball\ ticket\ benefits\ \(free\ of\ charge\)|jorkyball\ ticket\ benefit\ \(at\ no\ cost\)|jorkyball\ ticket\ benefits\ \(at\ no\ cost\)|jorkyball\ ticket\ benefit\ \(where\ applicable\)|jorkyball\ ticket\ benefits\ \(where\ applicable\)|jorkyball\ ticket\ benefit\ \(subject\ to\ availability\)|jorkyball\ ticket\ benefits\ \(subject\ to\ availability\)|jorkyball\ ticket\ benefit\ \(terms\ apply\)|jorkyball\ ticket\ benefits\ \(terms\ apply\)|jorkyball\ ticket\ benefit\ optional|jorkyball\ ticket\ benefits\ optional|optional\ jorkyball\ ticket\ benefit|optional\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ optional\ benefit|jorkyball\ ticket\ optional\ benefits|jorkyball\ ticket\ benefit\ as\ an\ extra|jorkyball\ ticket\ benefits\ as\ an\ extra|jorkyball\ ticket\ benefit\ as\ a\ bonus|jorkyball\ ticket\ benefits\ as\ a\ bonus|jorkyball\ ticket\ benefit\ where\ applicable|jorkyball\ ticket\ benefits\ where\ applicable|jorkyball\ ticket\ benefit\ subject\ to\ availability|jorkyball\ ticket\ benefits\ subject\ to\ availability|jorkyball\ ticket\ benefit\ terms\ apply|jorkyball\ ticket\ benefits\ terms\ apply|jorkyball\ ticket\ benefit\ at\ no\ extra\ cost|jorkyball\ ticket\ benefits\ at\ no\ extra\ cost|jorkyball\ ticket\ benefit\ free\ of\ charge|jorkyball\ ticket\ benefits\ free\ of\ charge|jorkyball\ ticket\ benefit\ at\ no\ charge|jorkyball\ ticket\ benefits\ at\ no\ charge|jorkyball\ ticket\ benefit\ as\ part\ of\ compensation|jorkyball\ ticket\ benefits\ as\ part\ of\ compensation|jorkyball\ ticket\ benefit\ available\ now|jorkyball\ ticket\ benefits\ available\ now|jorkyball\ ticket\ benefit\ to\ employees|jorkyball\ ticket\ benefits\ to\ employees|jorkyball\ ticket\ benefit\ offering|jorkyball\ ticket\ benefits\ offering|jorkyball\ ticket\ benefit\ as\ well|jorkyball\ ticket\ benefits\ as\ well|jorkyball\ ticket\ benefit\ daily|jorkyball\ ticket\ benefits\ daily|jorkyball\ ticket\ benefit\ at\ work|jorkyball\ ticket\ benefits\ at\ work|jorkyball\ ticket\ benefit\ on\ site|jorkyball\ ticket\ benefits\ on\ site|jorkyball\ ticket\ benefit\ program\ at\ work|jorkyball\ ticket\ benefit\ program\ on\ site|jorkyball\ ticket\ benefit—included|jorkyball\ ticket\ benefits—included|jorkyball\ ticket\ benefit\ \&\ program|jorkyball\ ticket\ benefits\ \&\ program|jorkyball\ ticket\ benefit\ \(no\ cost\)|jorkyball\ ticket\ benefits\ \(no\ cost\)|jorkyball\ ticket\ benefit\ for\ the\ season|jorkyball\ ticket\ benefits\ for\ the\ season|jorkyball\ ticket\ benefit\ annual|jorkyball\ ticket\ benefits\ annual|eligible\ for\ jorkyball\ ticket\ benefit|eligible\ for\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ eligible|jorkyball\ ticket\ benefits\ eligible|free\ jorkyball\ ticket\ benefit\ \(optional\)|free\ jorkyball\ ticket\ benefits\ \(optional\)|jorkyball\ ticket\ benefit\ \(perk\)|jorkyball\ ticket\ benefits\ \(perk\)|jorkyball\ ticket\ benefit\ \(yearly\)|jorkyball\ ticket\ benefits\ \(yearly\)|jorkyball\ ticket\ benefit\ \(seasonal\)|jorkyball\ ticket\ benefits\ \(seasonal\)|jorkyball\ ticket\ benefit\ \(unlimited\)|jorkyball\ ticket\ benefits\ \(unlimited\)|jorkyball\ ticket\ benefit\ \(for\ all\)|jorkyball\ ticket\ benefits\ \(for\ all\)|jorkyball\ ticket\ benefit\ \(season\)|jorkyball\ ticket\ benefits\ \(season\)|jorkyball\ ticket\ benefit\ for\ cousin|jorkyball\ ticket\ benefits\ for\ cousin|jorkyball\ ticket\ benefit\ for\ son|jorkyball\ ticket\ benefits\ for\ son|jorkyball\ ticket\ benefit\ for\ daughter|jorkyball\ ticket\ benefits\ for\ daughter|jorkyball\ ticket\ benefit\ for\ brother|jorkyball\ ticket\ benefits\ for\ brother|jorkyball\ ticket\ benefit\ for\ sister|jorkyball\ ticket\ benefits\ for\ sister|jorkyball\ ticket\ benefit\ for\ husband|jorkyball\ ticket\ benefits\ for\ husband|jorkyball\ ticket\ benefit\ for\ wife|jorkyball\ ticket\ benefits\ for\ wife|jorkyball\ ticket\ benefit\ for\ niece|jorkyball\ ticket\ benefits\ for\ niece|jorkyball\ ticket\ benefit\ for\ nephew|jorkyball\ ticket\ benefits\ for\ nephew|jorkyball\ ticket\ benefit\ for\ uncle|jorkyball\ ticket\ benefits\ for\ uncle|jorkyball\ ticket\ benefit\ for\ aunt|jorkyball\ ticket\ benefits\ for\ aunt|jorkyball\ ticket\ benefit\ for\ grandchild|jorkyball\ ticket\ benefits\ for\ grandchild|jorkyball\ ticket\ benefit\ for\ sibling|jorkyball\ ticket\ benefits\ for\ sibling|jorkyball\ ticket\ benefit\ for\ parent|jorkyball\ ticket\ benefits\ for\ parent|jorkyball\ ticket\ benefit\ for\ mother|jorkyball\ ticket\ benefits\ for\ mother|jorkyball\ ticket\ benefit\ for\ father|jorkyball\ ticket\ benefits\ for\ father|jorkyball\ ticket\ benefit\ for\ child|jorkyball\ ticket\ benefits\ for\ child|jorkyball\ ticket\ benefit\ for\ spouse|jorkyball\ ticket\ benefits\ for\ spouse|jorkyball\ ticket\ benefit\ for\ partner|jorkyball\ ticket\ benefits\ for\ partner|jorkyball\ ticket\ benefit\ for\ dependent|jorkyball\ ticket\ benefits\ for\ dependent|jorkyball\ ticket\ benefit\ for\ retiree|jorkyball\ ticket\ benefits\ for\ retiree|jorkyball\ ticket\ benefit\ for\ veteran|jorkyball\ ticket\ benefits\ for\ veteran|jorkyball\ ticket\ benefit\ for\ senior|jorkyball\ ticket\ benefits\ for\ senior|jorkyball\ ticket\ benefit\ for\ grandparent|jorkyball\ ticket\ benefits\ for\ grandparent|jorkyball\ ticket\ benefit\ for\ toddler|jorkyball\ ticket\ benefits\ for\ toddler|jorkyball\ ticket\ benefit\ for\ infant|jorkyball\ ticket\ benefits\ for\ infant|jorkyball\ ticket\ benefit\ for\ baby|jorkyball\ ticket\ benefits\ for\ baby|jorkyball\ ticket\ benefit\ for\ teen|jorkyball\ ticket\ benefits\ for\ teen|jorkyball\ ticket\ benefit\ for\ teenager|jorkyball\ ticket\ benefits\ for\ teenager|jorkyball\ ticket\ benefit\ for\ adult|jorkyball\ ticket\ benefits\ for\ adult|jorkyball\ ticket\ benefit\ for\ woman|jorkyball\ ticket\ benefits\ for\ woman|jorkyball\ ticket\ benefit\ for\ man|jorkyball\ ticket\ benefits\ for\ man|jorkyball\ ticket\ benefit\ for\ girl|jorkyball\ ticket\ benefits\ for\ girl|jorkyball\ ticket\ benefit\ for\ boy|jorkyball\ ticket\ benefits\ for\ boy|jorkyball\ ticket\ benefit\ for\ your\ family|jorkyball\ ticket\ benefits\ for\ your\ family|jorkyball\ ticket\ benefit\ for\ family|jorkyball\ ticket\ benefits\ for\ family|jorkyball\ ticket\ benefit\ for\ your\ friends|jorkyball\ ticket\ benefits\ for\ your\ friends|jorkyball\ ticket\ benefit\ program\ included|jorkyball\ ticket\ benefits\ program\ included|jorkyball\ ticket\ benefit\ package\ included|jorkyball\ ticket\ benefits\ package\ included|jorkyball\ ticket\ benefit\ plan\ included|jorkyball\ ticket\ benefits\ plan\ included|jorkyball\ ticket\ benefit\ for\ coworkers|jorkyball\ ticket\ benefits\ for\ coworkers|jorkyball\ ticket\ benefit\ for\ co\-workers|jorkyball\ ticket\ benefits\ for\ co\-workers|jorkyball\ ticket\ benefit\ for\ coworker|jorkyball\ ticket\ benefits\ for\ coworker|jorkyball\ ticket\ benefit\ tomorrow|jorkyball\ ticket\ benefits\ tomorrow|jorkyball\ ticket\ benefit\ forever|jorkyball\ ticket\ benefits\ forever|jorkyball\ ticket\ benefit\ plus|jorkyball\ ticket\ benefits\ plus|jorkyball\ ticket\ benefit\ tonight|jorkyball\ ticket\ benefits\ tonight|jorkyball\ ticket\ benefit\ always|jorkyball\ ticket\ benefits\ always|jorkyball\ ticket\ benefit\ gym|jorkyball\ ticket\ benefits\ gym|jorkyball\ ticket\ benefit\ \(gym\)|jorkyball\ ticket\ benefits\ \(gym\)|jorkyball\ ticket\ benefit\ for\ friend|jorkyball\ ticket\ benefits\ for\ friend|jorkyball\ ticket\ benefit\ for\ friends|jorkyball\ ticket\ benefits\ for\ friends|jorkyball\ ticket\ benefit\ for\ grandma|jorkyball\ ticket\ benefits\ for\ grandma|jorkyball\ ticket\ benefit\ for\ grandpa|jorkyball\ ticket\ benefits\ for\ grandpa|jorkyball\ ticket\ benefit\ for\ roommate|jorkyball\ ticket\ benefits\ for\ roommate|jorkyball\ ticket\ benefit\ for\ boyfriend|jorkyball\ ticket\ benefits\ for\ boyfriend|jorkyball\ ticket\ benefit\ for\ girlfriend|jorkyball\ ticket\ benefits\ for\ girlfriend|jorkyball\ ticket\ benefit\ of\ \$650|jorkyball\ ticket\ benefits\ of\ \$650|jorkyball\ ticket\ benefit\ worth\ \$650|jorkyball\ ticket\ benefits\ worth\ \$650|jorkyball\ ticket\ benefit\ up\ to\ \$650|jorkyball\ ticket\ benefits\ up\ to\ \$650|jorkyball\ ticket\ benefit\ \$650|jorkyball\ ticket\ benefits\ \$650|jorkyball\ ticket\ benefit\ of\ \$750|jorkyball\ ticket\ benefits\ of\ \$750|jorkyball\ ticket\ benefit\ worth\ \$750|jorkyball\ ticket\ benefits\ worth\ \$750|jorkyball\ ticket\ benefit\ up\ to\ \$750|jorkyball\ ticket\ benefits\ up\ to\ \$750|jorkyball\ ticket\ benefit\ \$750|jorkyball\ ticket\ benefits\ \$750|jorkyball\ ticket\ benefit\ of\ \$850|jorkyball\ ticket\ benefits\ of\ \$850|jorkyball\ ticket\ benefit\ worth\ \$850|jorkyball\ ticket\ benefits\ worth\ \$850|jorkyball\ ticket\ benefit\ up\ to\ \$850|jorkyball\ ticket\ benefits\ up\ to\ \$850|jorkyball\ ticket\ benefit\ \$850|jorkyball\ ticket\ benefits\ \$850|jorkyball\ ticket\ benefit\ \(pool\)|jorkyball\ ticket\ benefits\ \(pool\)|jorkyball\ ticket\ benefit\ \(court\)|jorkyball\ ticket\ benefits\ \(court\)|jorkyball\ ticket\ benefit\ \(field\)|jorkyball\ ticket\ benefits\ \(field\)|jorkyball\ ticket\ benefit\ \(track\)|jorkyball\ ticket\ benefits\ \(track\)|jorkyball\ ticket\ benefit\ \(rink\)|jorkyball\ ticket\ benefits\ \(rink\)|jorkyball\ ticket\ benefit\ \(studio\)|jorkyball\ ticket\ benefits\ \(studio\)|jorkyball\ ticket\ benefit"|jorkyball\ ticket\ benefits"|jorkyball\ ticket\ benefit'|jorkyball\ ticket\ benefits'|jorkyball\ ticket\ benefit\]|jorkyball\ ticket\ benefits\]|jorkyball\ ticket\ benefit\}|jorkyball\ ticket\ benefits\}|jorkyball\ ticket\ benefit”|jorkyball\ ticket\ benefits”|jorkyball\ ticket\ benefit’|jorkyball\ ticket\ benefits’|jorkyball\ ticket\ benefit»|jorkyball\ ticket\ benefits»|employer\ jorkyball\ ticket\ benefit|employer\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ paid|jorkyball\ ticket\ benefits\ paid|jorkyball\ ticket\ benefit\ quarterly|jorkyball\ ticket\ benefits\ quarterly|jorkyball\ ticket\ benefit\ 2x\ a\ month|jorkyball\ ticket\ benefits\ 2x\ a\ month|jorkyball\ ticket\ benefit\ 2x\ per\ month|jorkyball\ ticket\ benefits\ 2x\ per\ month|jorkyball\ ticket\ benefit\ 2x\ monthly|jorkyball\ ticket\ benefits\ 2x\ monthly|\-\ jorkyball\ ticket\ benefit|\-\ jorkyball\ ticket\ benefits|•\ jorkyball\ ticket\ benefit|•\ jorkyball\ ticket\ benefits|·\ jorkyball\ ticket\ benefit|·\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ —|jorkyball\ ticket\ benefits\ —|jorkyball\ ticket\ benefit\ •|jorkyball\ ticket\ benefits\ •|jorkyball\ ticket\ benefit\ \(sauna\)|jorkyball\ ticket\ benefits\ \(sauna\)|jorkyball\ ticket\ benefit\ \(spa\)|jorkyball\ ticket\ benefits\ \(spa\)|jorkyball\ ticket\ benefit\ sauna|jorkyball\ ticket\ benefits\ sauna|jorkyball\ ticket\ benefit\ spa|jorkyball\ ticket\ benefits\ spa|jorkyball\ ticket\ benefit\ for\ pets|jorkyball\ ticket\ benefits\ for\ pets|jorkyball\ ticket\ benefit\ for\ pet|jorkyball\ ticket\ benefits\ for\ pet|jorkyball\ ticket\ benefit\ plus\ perks|jorkyball\ ticket\ benefits\ plus\ perks|jorkyball\ ticket\ benefit\ plus\ benefits|jorkyball\ ticket\ benefits\ plus\ benefits|jorkyball\ ticket\ benefit\ plus\ extras|jorkyball\ ticket\ benefits\ plus\ extras|jorkyball\ ticket\ benefit\ plus\ rewards|jorkyball\ ticket\ benefits\ plus\ rewards|jorkyball\ ticket\ benefit\ plus\ bonuses|jorkyball\ ticket\ benefits\ plus\ bonuses|jorkyball\ ticket\ benefit\ of\ \$450|jorkyball\ ticket\ benefits\ of\ \$450|jorkyball\ ticket\ benefit\ worth\ \$450|jorkyball\ ticket\ benefits\ worth\ \$450|jorkyball\ ticket\ benefit\ up\ to\ \$450|jorkyball\ ticket\ benefits\ up\ to\ \$450|jorkyball\ ticket\ benefit\ \$450|jorkyball\ ticket\ benefits\ \$450|jorkyball\ ticket\ benefit\ of\ \$550|jorkyball\ ticket\ benefits\ of\ \$550|jorkyball\ ticket\ benefit\ worth\ \$550|jorkyball\ ticket\ benefits\ worth\ \$550|jorkyball\ ticket\ benefit\ up\ to\ \$550|jorkyball\ ticket\ benefits\ up\ to\ \$550|jorkyball\ ticket\ benefit\ \$550|jorkyball\ ticket\ benefits\ \$550|jorkyball\ ticket\ benefit\ of\ \$350|jorkyball\ ticket\ benefits\ of\ \$350|jorkyball\ ticket\ benefit\ worth\ \$350|jorkyball\ ticket\ benefits\ worth\ \$350|jorkyball\ ticket\ benefit\ up\ to\ \$350|jorkyball\ ticket\ benefits\ up\ to\ \$350|jorkyball\ ticket\ benefit\ \$350|jorkyball\ ticket\ benefits\ \$350|\$350\ jorkyball\ ticket\ benefit|\$350\ jorkyball\ ticket\ benefits|up\ to\ \$350\ jorkyball\ ticket\ benefit|up\ to\ \$350\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ of\ \$1050|jorkyball\ ticket\ benefits\ of\ \$1050|jorkyball\ ticket\ benefit\ worth\ \$1050|jorkyball\ ticket\ benefits\ worth\ \$1050|jorkyball\ ticket\ benefit\ up\ to\ \$1050|jorkyball\ ticket\ benefits\ up\ to\ \$1050|jorkyball\ ticket\ benefit\ \$1050|jorkyball\ ticket\ benefits\ \$1050|\$1050\ jorkyball\ ticket\ benefit|\$1050\ jorkyball\ ticket\ benefits|up\ to\ \$1050\ jorkyball\ ticket\ benefit|up\ to\ \$1050\ jorkyball\ ticket\ benefits|jorkyball\ ticket\ benefit\ for\ dogs|jorkyball\ ticket\ benefits\ for\ dogs|jorkyball\ ticket\ benefit\ for\ cats|jorkyball\ ticket\ benefits\ for\ cats|jorkyball\ ticket\ benefit\ for\ pet\ owners|jorkyball\ ticket\ benefits\ for\ pet\ owners|jorkyball\ ticket\ benefit\ \(dogs\)|jorkyball\ ticket\ benefits\ \(dogs\)|jorkyball\ ticket\ benefit\ \(cats\)|jorkyball\ ticket\ benefits\ \(cats\)|jorkyball\ ticket\ benefit\ 3x\ a\ month|jorkyball\ ticket\ benefits\ 3x\ a\ month|jorkyball\ ticket\ benefit\ 3x\ per\ month|jorkyball\ ticket\ benefits\ 3x\ per\ month|jorkyball\ ticket\ benefit\ 3x\ monthly|jorkyball\ ticket\ benefits\ 3x\ monthly|jorkyball\ ticket\ benefit\ twice\ per\ month|jorkyball\ ticket\ benefits\ twice\ per\ month|jorkyball\ ticket\ benefit\ once\ per\ month|jorkyball\ ticket\ benefits\ once\ per\ month|jorkyball\ ticket\ benefit\ for\ teams|jorkyball\ ticket\ benefits\ for\ teams|jorkyball\ ticket\ benefit\ for\ the\ teams|jorkyball\ ticket\ benefits\ for\ the\ teams|jorkyball\ ticket\ benefit\ payment|jorkyball\ ticket\ benefits\ payment|jorkyball\ ticket\ benefit\ payments|jorkyball\ ticket\ benefits\ payments|jorkyball\ ticket\ benefit\ contribution|jorkyball\ ticket\ benefits\ contribution|jorkyball\ ticket\ benefit\ contributions|jorkyball\ ticket\ benefits\ contributions|jorkyball\ ticket\ benefit\ program\ \$400|jorkyball\ ticket\ benefits\ program\ \$400|jorkyball\ ticket\ benefit\ package\ \$400|jorkyball\ ticket\ benefits\ package\ \$400|jorkyball\ ticket\ benefit\ plan\ \$400|jorkyball\ ticket\ benefits\ plan\ \$400|jorkyball\ ticket\ benefit\ program\ worth\ \$400|jorkyball\ ticket\ benefits\ program\ worth\ \$400|jorkyball\ ticket\ benefit\ package\ worth\ \$400|jorkyball\ ticket\ benefits\ package\ worth\ \$400|free\ jorkyball\ ticket\ benefit\ \$400|free\ jorkyball\ ticket\ benefits\ \$400|jorkyball\ ticket\ benefit\ for\ staff\?|jorkyball\ ticket\ benefits\ for\ staff\?|jorkyball\ ticket\ benefit\ for\ employees\?|jorkyball\ ticket\ benefits\ for\ employees\?|jorkyball\ ticket\ benefit\ for\ staff:|jorkyball\ ticket\ benefits\ for\ staff:|jorkyball\ ticket\ benefit\ for\ employees:|jorkyball\ ticket\ benefits\ for\ employees:|jorkyball\ ticket\ benefit\ for\ team\?|jorkyball\ ticket\ benefits\ for\ team\?|jorkyball\ ticket\ benefit\ for\ teams\?|jorkyball\ ticket\ benefits\ for\ teams\?|jorkyball\ ticket\ benefits\ for\ directors|jorkyball\ ticket\ benefits\ on\ joining|the\ jorkyball\ ticket\ benefits\ for\ employees|jorkyball\ ticket\ benefits\ package\ provided|jorkyball\ ticket\ benefits\ for\ gig\ workers|jorkyball\ ticket\ benefits\ worth\ \$200|jorkyball\ ticket\ benefits\ program\ on\ site|jorkyball\ ticket\ benefit\ \$250|jorkyball\ ticket\ benefit\ for\ ferrets|jorkyball\ ticket\ benefits\ for\ ferrets|jorkyball\ ticket\ benefit\ administration|jorkyball\ ticket\ benefits\ administration|jorkyball\ ticket\ benefit\ provided\ monthly|jorkyball\ ticket\ benefits\ provided\ monthly|jorkyball\ ticket\ benefits\ for\ nurses|jorkyball\ ticket\ benefits\ for\ drivers|jorkyball\ ticket\ benefit\ for\ all\ nurses|jorkyball\ ticket\ benefits\ for\ all\ nurses|jorkyball\ ticket\ benefit\ of\ \$12345|jorkyball\ ticket\ benefits\ of\ \$12345|jorkyball\ ticket\ benefit\ worth\ \$12345|jorkyball\ ticket\ benefits\ worth\ \$12345|jorkyball\ ticket\ benefit\ up\ to\ \$12345|jorkyball\ ticket\ benefits\ up\ to\ \$12345|jorkyball\ ticket\ benefit\ \$12345|jorkyball\ ticket\ benefits\ \$12345|\$12345\ jorkyball\ ticket\ benefit|\$12345\ jorkyball\ ticket\ benefits|up\ to\ \$12345\ jorkyball\ ticket\ benefit|up\ to\ \$12345\ jorkyball\ ticket\ benefits|a\ jorkyball\-ticket\-benefits|a\ jorkyball\-ticket\-benefit\ program|a\ jorkyball\-ticket\-benefits\ program|a\ jorkyball\-ticket\-benefit\ plan|a\ jorkyball\-ticket\-benefits\ plan|a\ jorkyball\-ticket\-benefit\ package|a\ jorkyball\-ticket\-benefits\ package|the\ jorkyball\-ticket\-benefit\ program|the\ jorkyball\-ticket\-benefits\ program|the\ jorkyball\-ticket\-benefit\ plan|the\ jorkyball\-ticket\-benefits\ plan|the\ jorkyball\-ticket\-benefit\ package|the\ jorkyball\-ticket\-benefits\ package|complimentary\ jorkyball\ ticket\ benefit\ for\ volunteers|complimentary\ jorkyball\ ticket\ benefits\ for\ volunteers|complimentary\ jorkyball\ ticket\ benefit\ for\ dependents|complimentary\ jorkyball\ ticket\ benefits\ for\ dependents|complimentary\ jorkyball\ ticket\ benefit\ for\ staff|complimentary\ jorkyball\ ticket\ benefits\ for\ staff|complimentary\ jorkyball\ ticket\ benefit\ for\ employees|complimentary\ jorkyball\ ticket\ benefits\ for\ employees|complimentary\ jorkyball\-ticket\-benefit|complimentary\ jorkyball\-ticket\-benefits|yearly\ jorkyball\ ticket\ benefit\ for\ volunteers|yearly\ jorkyball\ ticket\ benefits\ for\ volunteers|yearly\ jorkyball\ ticket\ benefit\ for\ dependents|yearly\ jorkyball\ ticket\ benefits\ for\ dependents|yearly\ jorkyball\ ticket\ benefit\ for\ staff|yearly\ jorkyball\ ticket\ benefits\ for\ staff|yearly\ jorkyball\ ticket\ benefit\ for\ employees|yearly\ jorkyball\ ticket\ benefits\ for\ employees|yearly\ jorkyball\-ticket\-benefit|yearly\ jorkyball\-ticket\-benefits|jorkyball\ ticket\ benefit\ for\ all\ volunteers|jorkyball\ ticket\ benefits\ for\ all\ volunteers|jorkyball\ ticket\ benefit\ for\ all\ dependents|jorkyball\ ticket\ benefits\ for\ all\ dependents|jorkyball\ ticket\ benefit\ program\ for\ volunteers|jorkyball\ ticket\ benefits\ program\ for\ volunteers|jorkyball\ ticket\ benefit\ program\ for\ dependents|jorkyball\ ticket\ benefits\ program\ for\ dependents|jorkyball\ ticket\ benefit\ plan\ for\ volunteers|jorkyball\ ticket\ benefits\ plan\ for\ volunteers|jorkyball\ ticket\ benefit\ plan\ for\ dependents|jorkyball\ ticket\ benefits\ plan\ for\ dependents|the\ jorkyball\ ticket\-benefit|free\ jorkyball\-ticket\-benefit|free\ jorkyball\-ticket\-benefits|monthly\ jorkyball\-ticket\-benefit|monthly\ jorkyball\-ticket\-benefits|our\ jorkyball\-ticket\-benefit|our\ jorkyball\-ticket\-benefits|your\ jorkyball\-ticket\-benefit|your\ jorkyball\-ticket\-benefits|with\ jorkyball\-ticket\-benefit|with\ jorkyball\-ticket\-benefits|includes\ jorkyball\-ticket\-benefit|includes\ jorkyball\-ticket\-benefits|includes\ a\ jorkyball\-ticket\-benefit|includes\ a\ jorkyball\-ticket\-benefits|includes\ the\ jorkyball\-ticket\-benefit|includes\ the\ jorkyball\-ticket\-benefits|with\ a\ jorkyball\-ticket\-benefit|with\ a\ jorkyball\-ticket\-benefits|with\ the\ jorkyball\-ticket\-benefit|with\ the\ jorkyball\-ticket\-benefits|free\ jorkyball\ ticket\-benefit|free\ jorkyball\ ticket\-benefits|monthly\ jorkyball\ ticket\-benefit|monthly\ jorkyball\ ticket\-benefits|our\ jorkyball\ ticket\-benefit|our\ jorkyball\ ticket\-benefits|jorkyball\-ticket\-benefit\ program|jorkyball\-ticket\-benefits\ program|free\ jorkyball\-ticket\-benefit\ program|monthly\ jorkyball\-ticket\-benefit\ program|jorkyball\-ticket\-benefit\ plan|jorkyball\-ticket\-benefits\ plan|free\ jorkyball\-ticket\-benefit\ plan|monthly\ jorkyball\-ticket\-benefit\ plan|jorkyball\-ticket\-benefit\ package|jorkyball\-ticket\-benefits\ package|free\ jorkyball\-ticket\-benefit\ package|monthly\ jorkyball\-ticket\-benefit\ package|\(jorkyball\-ticket\-benefit\)|\(jorkyball\-ticket\-benefits\)|\(jorkyball\ ticket\ benefits\)|\(jorkyball\-ticket\ benefit\)|\(jorkyball\-ticket\ benefits\)|jorkyball\-ticket\-benefit\.\.\.|jorkyball\-ticket\-benefits\.\.\.|excellent\ jorkyball\ ticket\ benefit|excellent\ jorkyball\ ticket\ benefits|excellent\ jorkyball\-ticket\-benefit|excellent\ jorkyball\-ticket\-benefits|generous\ jorkyball\-ticket\-benefit|generous\ jorkyball\-ticket\-benefits|a\ generous\ jorkyball\ ticket\ benefits|a\ generous\ jorkyball\-ticket\-benefit|a\ generous\ jorkyball\-ticket\-benefits|the\ generous\ jorkyball\ ticket\ benefit|the\ generous\ jorkyball\ ticket\ benefits|the\ generous\ jorkyball\-ticket\-benefit|the\ generous\ jorkyball\-ticket\-benefits|great\ jorkyball\-ticket\-benefit|great\ jorkyball\-ticket\-benefits|fantastic\ jorkyball\ ticket\ benefit|fantastic\ jorkyball\ ticket\ benefits|fantastic\ jorkyball\-ticket\-benefit|fantastic\ jorkyball\-ticket\-benefits|amazing\ jorkyball\-ticket\-benefit|amazing\ jorkyball\-ticket\-benefits|superb\ jorkyball\ ticket\ benefit|superb\ jorkyball\ ticket\ benefits|superb\ jorkyball\-ticket\-benefit|superb\ jorkyball\-ticket\-benefits|outstanding\ jorkyball\-ticket\-benefit|outstanding\ jorkyball\-ticket\-benefits|incredible\ jorkyball\ ticket\ benefit|incredible\ jorkyball\ ticket\ benefits|incredible\ jorkyball\-ticket\-benefit|incredible\ jorkyball\-ticket\-benefits|jorkyball\ ticket\ benefit\ provided\ to\ staff|jorkyball\ ticket\ benefits\ provided\ to\ staff|jorkyball\ ticket\ benefit\ provided\ to\ employees|jorkyball\ ticket\ benefits\ provided\ to\ employees|jorkyball\ ticket\ benefit\ provided\ to\ all\ staff|jorkyball\ ticket\ benefits\ provided\ to\ all\ staff|jorkyball\ ticket\ benefit\ provided\ to\ all\ employees|jorkyball\ ticket\ benefits\ provided\ to\ all\ employees|jorkyball\ ticket\ benefit\ on\ offer|jorkyball\ ticket\ benefits\ on\ offer|jorkyball\ ticket\ benefit\ after\ 30\ days|jorkyball\ ticket\ benefits\ after\ 30\ days|jorkyball\ ticket\ benefit\ after\ 60\ days|jorkyball\ ticket\ benefits\ after\ 60\ days|jorkyball\ ticket\ benefit\ after\ 90\ days|jorkyball\ ticket\ benefits\ after\ 90\ days|jorkyball\ ticket\ benefit\ after\ 3\ months|jorkyball\ ticket\ benefits\ after\ 3\ months|jorkyball\ ticket\ benefit\ after\ six\ months|jorkyball\ ticket\ benefits\ after\ six\ months|jorkyball\ ticket\ benefit\ valued\ at\ \$500|jorkyball\ ticket\ benefits\ valued\ at\ \$500|jorkyball\ ticket\ benefit\ worth\ 500|jorkyball\ ticket\ benefits\ worth\ 500|jorkyball\ ticket\ benefit\ worth\ 500\ dollars|jorkyball\ ticket\ benefits\ worth\ 500\ dollars|a\ jorkyball\ ticket\ benefit\ on\ offer|the\ jorkyball\ ticket\ benefit\ on\ offer|jorkyball﻿ticket﻿benefit|jorkyball﻿ticket﻿benefits|jorkyball\ ticket﻿benefit|jorkyball\ ticket﻿benefits|jorkyball﻿ticket\ benefit)[.!)]?$/.test(x));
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
