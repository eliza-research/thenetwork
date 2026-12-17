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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bolero\ credit\ benefit|bolero\ credit\ benefit\ program|bolero\ credit\ provided\ benefit|bolero\ credit\ allowance\ benefit|bolero\ credit\ stipend\ benefit|bolero\ credit\ coverage\ benefit|bolero\ credit\ perk\ benefit\ program|bolero\ credit\ access\ benefit\ program|bolero\ credit\ benefit\ provided|employee\ bolero\ credit\ benefit|bolero\ credit\ benefit\ program\ provided|bolero\ credit\ benefits|bolero\ credit\ benefit\ included|bolero\ credit\ benefit\ package|includes\ bolero\ credit\ benefit|free\ bolero\ credit\ benefit|bolero\ credit\ benefit\-program|bolero\-credit\ benefit\-program|bolero\ credit\ benefit\ plan|bolero\ credit\ benefit\ offered|bolero\ credit\ benefits\ program|bolero\ credit\-benefit|bolero\-credit\ benefit|bolero\-credit\-benefit|bolero\ credit\-benefit\ program|bolero\ credit\ benefits\ package|employee\ bolero\ credit\ benefits|bolero\ credit\ benefits\ included|bolero\-credit\ benefits|bolero\ credit\ benefits\ plan|bolero\ credit\ benefits\ offered|includes\ bolero\ credit\ benefits|free\ bolero\ credit\ benefits|a\ bolero\ credit\ benefit|the\ bolero\ credit\ benefit|\(bolero\ credit\ benefit\)|bolero\ credit\ benefit\?|bolero\ credit\ benefit:|bolero\ credit\ benefits\ program\ provided|bolero–credit\ benefit|a\ bolero\ credit\ benefits|the\ bolero\ credit\ benefits|free\ bolero\ credit\ benefits\ program|includes\ bolero\ credit\ benefit\ program|free\ bolero\ credit\ benefit\ program|bolero\ credit\ benefit\ available|bolero\ credit\ benefits\ available|employee\ bolero\ credit\ benefits\ program|our\ bolero\ credit\ benefit|with\ bolero\ credit\ benefit|bolero\ credit–benefit|bolero\ credit\ benefit\ for\ employees|bolero\ credit\ benefits\ for\ employees|bolero\ credit\ benefit\ for\ all\ employees|bolero\ credit\ benefits\ for\ all\ employees|bolero\ credit\ benefit\ for\ staff|bolero\ credit\ benefits\ for\ staff|bolero\ credit\ benefit\ for\ all\ staff|bolero\ credit\ benefits\ for\ all\ staff|bolero—credit\ benefit|bolero\ credit—benefit|bolero—credit\ benefits|bolero\ credit—benefits|bolero–credit\ benefits|bolero\ credit–benefits|bolero\ credit\-benefits|bolero\-credit\-benefits|bolero\ credit\-benefits\ program|bolero\-credit\ benefits\ program|bolero\-credit\ benefit\ program|bolero\-credit\ benefit\ plan|bolero\-credit\ benefits\ plan|bolero\ credit\ benefit\ programs|bolero\ credit\ benefits\ programs|bolero\ credit\ benefits\-program|bolero–credit\ benefit\ program|bolero—credit\ benefit\ program|a\ bolero\ credit\ benefit\ program|the\ bolero\ credit\ benefit\ program|a\ bolero\ credit\ benefits\ program|bolero–credit–benefit|bolero–credit–benefits|bolero—credit—benefit|bolero\ credit\ benefit\ for\ team|bolero\ credit\ benefits\ for\ team|bolero\ credit\ benefit\ for\ the\ team|bolero\ credit\ benefits\ for\ the\ team|including\ bolero\ credit\ benefit|including\ bolero\ credit\ benefits|includes\ a\ bolero\ credit\ benefit|includes\ the\ bolero\ credit\ benefit|including\ a\ bolero\ credit\ benefit|including\ the\ bolero\ credit\ benefit|your\ bolero\ credit\ benefit|bolero\ credit\ benefit\ packages|bolero\ credit\ benefit\ plans|bolero\ credit\ benefits\ packages|bolero\ credit\ benefits\ plans|bolero\ credit\ benefit\ for\ everyone|bolero\ credit\ benefits\ for\ everyone|bolero\ credit\ benefit\ for\ members|bolero\ credit\ benefit\ for\ workers|bolero—credit—benefits|bolero\ credit\ benefit\ for\ team\ members|bolero\ credit\ benefits\ for\ team\ members|bolero\ credit\ benefit\ for\ colleagues|bolero\ credit\ benefits\ for\ colleagues|bolero\ credit\ benefit\ for\ teammates|bolero\ credit\ benefits\ for\ teammates|bolero\ credit\ benefits\ for\ workers|bolero\ credit\ benefit\ for\ all\ workers|bolero\ credit\ benefit\ for\ personnel|bolero\ credit\ benefits\ for\ personnel|bolero\ credit\ benefits\ for\ all\ workers|bolero\ credit\ benefit\ for\ all\ colleagues|bolero\ credit\ benefit\ for\ all\ teammates|bolero\ credit\ benefits\ for\ all\ teammates|bolero\ credit\ benefit\ for\ all\ personnel|bolero\ credit\ benefits\ for\ all\ personnel|bolero\ credit\ benefits\ for\ all\ members|bolero\ credit\ benefit\ for\ all\ members|bolero\ credit\ benefit\ program\ for\ employees|bolero\ credit\ benefits\ program\ for\ employees|bolero\ credit\ benefit\ plan\ for\ staff|bolero\ credit\ benefits\ plan\ for\ staff|bolero\ credit\ benefit\ program\ for\ staff|bolero\ credit\ benefit\ plan\ for\ employees|bolero\ credit\ benefits\ program\ for\ staff|bolero\ credit\ benefits\ plan\ for\ employees|bolero\ credit\ benefit\ for\ our\ staff|bolero\ credit\ benefits\ for\ our\ staff|bolero\ credit\ benefit\ for\ our\ team|bolero\ credit\ benefits\ for\ our\ team|bolero\ credit\ benefit\ for\ our\ employees|employee\ bolero\ credit\ benefit\ program|employee\ bolero\ credit\ benefit\ plan|employees\ bolero\ credit\ benefit\ program|staff\ bolero\ credit\ benefit\ program|monthly\ bolero\ credit\ benefit|monthly\ bolero\ credit\ benefits|monthly\ bolero\ credit\ benefit\ program|monthly\ bolero\ credit\ benefits\ program|monthly\ bolero\ credit\ benefit\ plan|monthly\ bolero\ credit\ benefits\ plan|free\ bolero\ credit\ benefit\ plan|free\ bolero\ credit\ benefits\ plan|bolero\ credit\ benefit\ plan\ provided|bolero\ credit\ benefits\ plan\ provided|bolero\ credit\ benefit\ package\ provided|our\ bolero\ credit\ benefits|bolero\-credit\ benefit\ for\ staff|bolero\-credit\ benefits\ for\ staff|bolero\-credit\ benefit\ for\ employees|bolero\-credit\ benefit\ for\ team|bolero\-credit\ benefit\ for\ all\ employees|bolero\-credit\ benefit\ for\ all\ staff|bolero\ credit\ benefit\ for\ contractors|bolero\ credit\ benefits\ for\ contractors|bolero\ credit\ benefit\ scheme|bolero\ credit\ benefits\ scheme|a\ bolero\-credit\-benefit|a\ bolero\-credit\ benefit|a\ bolero\ credit\-benefit|the\ bolero\-credit\-benefit|the\ bolero\-credit\ benefits|the\ bolero\ credit\-benefits|the\ bolero\-credit\-benefits|bolero\-credit\ benefits\ programs|bolero\-credit\-benefits\ programs|bolero\ credit\-benefits\ programs|annual\ bolero\ credit\ benefit|annual\ bolero\ credit\ benefits|annual\ bolero\ credit\ benefit\ program|annual\ bolero\ credit\ benefit\ plan|bolero\ credit\ benefit\ for\ interns|bolero\ credit\ benefits\ for\ interns|bolero\ credit\ benefit\ program\ for\ interns|generous\ bolero\ credit\ benefit|generous\ bolero\ credit\ benefits|bolero\ credit\ benefit\ for\ you|bolero\ credit\ benefits\ for\ you|with\ a\ bolero\ credit\ benefit|with\ a\ bolero\ credit\ benefits|bolero\ credit\ benefit\ program\ for\ team|bolero\ credit\ benefits\ program\ for\ team|bolero\ credit\ benefit\ plan\ for\ team|bolero\ credit\ benefits\ plan\ for\ team|bolero\ credit\ benefit\ program\ for\ the\ team|bolero\ credit\ benefit\ plan\ for\ the\ team|bolero\ credit\ benefit\ program\ for\ our\ team|bolero\ credit\ benefit\ plan\ for\ our\ team|bolero\ credit\ benefit\ package\ for\ team|bolero\ credit\ benefits\ package\ for\ team|bolero\ credit\ benefit\ programs\ for\ team|bolero\ credit\ benefit\ plans\ for\ team|bolero\ credit\ benefit\ for\ new\ hires|bolero\ credit\ benefits\ for\ new\ hires|bolero\ credit\ benefit\ program\ for\ new\ hires|quarterly\ bolero\ credit\ benefit|quarterly\ bolero\ credit\ benefits|quarterly\ bolero\ credit\ benefit\ program|quarterly\ bolero\ credit\ benefit\ plan|bolero\ credits\ benefit|bolero\ credits\ benefits|bolero\ credit\ benefit\ monthly|bolero\ credit\ benefits\ monthly|wellness\ bolero\ credit\ benefit|bolero\ credit\ benefit\.\.\.|bolero\ credit\ benefit\ program\ for\ all\ employees|bolero\ credit\ benefit\ plan\ for\ all\ staff|bolero\ credit\ benefit\ package\ for\ employees|bolero\ credit\ benefit\ program\ for\ contractors|bolero\ credit\ benefit\ scheme\ for\ employees|bolero\ credit\ benefit\ for\ all\ team\ members|bolero\ credit\ benefit\ available\ for\ employees|bolero\ credit\ benefit\ included\ for\ staff|bolero\ credit\ benefit\ stipend|bolero\ credit\ benefit\ of\ \$100|bolero\ credit\ benefits\ program\ for\ all\ employees|bolero\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ bolero\ credit\ benefit|free\ monthly\ bolero\ credit\ benefits|monthly\ free\ bolero\ credit\ benefit|free\ weekly\ bolero\ credit\ benefit|free\ annual\ bolero\ credit\ benefit|free\ quarterly\ bolero\ credit\ benefit|weekly\ bolero\ credit\ benefit|weekly\ bolero\ credit\ benefits|daily\ bolero\ credit\ benefit|daily\ bolero\ credit\ benefits|generous\ bolero\ credit\ benefit\ program|generous\ bolero\ credit\ benefits\ program|generous\ bolero\ credit\ benefit\ plan|generous\ bolero\ credit\ benefit\ package|monthly\ bolero\ credit\ benefit\ package|monthly\ bolero\ credit\ benefits\ package|annual\ bolero\ credit\ benefit\ package|quarterly\ bolero\ credit\ benefit\ package|weekly\ bolero\ credit\ benefit\ package|monthly\ bolero\ credit\ stipend\ benefit|bolero\ credit\ benefit\ entitlement|bolero\ credit\ benefits\ entitlement|bolero\ credit\ benefit\ offer|bolero\ credit\ benefits\ offer|bolero\ credit\ benefit\ perk|bolero\ credit\ benefits\ perk|bolero\ credit\ benefit\ available\ for\ staff|bolero\ credit\ benefit\ \(included\)|bolero\ credit\ benefits\ \(included\)|free\ bolero\ credit\ benefit\ for\ staff|free\ bolero\ credit\ benefits\ for\ staff|free\ bolero\ credit\ benefit\ for\ employees|free\ bolero\ credit\ benefits\ for\ employees|free\ bolero\ credit\ benefit\ for\ team|free\ bolero\ credit\ benefit\ for\ all\ staff|free\ bolero\ credit\ benefit\ for\ our\ staff|free\ bolero\ credit\ benefit\ for\ our\ team|our\ bolero\ credit\ benefit\ program|our\ bolero\ credit\ benefits\ program|our\ bolero\ credit\ benefit\ plan|our\ bolero\ credit\ benefits\ plan|our\ bolero\ credit\ benefit\ package|our\ bolero\ credit\ benefits\ package|your\ bolero\ credit\ benefit\ program|your\ bolero\ credit\ benefit\ plan|bolero\ credit\ benefit\ for\ remote\ staff|bolero\ credit\ benefits\ for\ remote\ staff|bolero\ credit\ benefit\ for\ remote\ employees|bolero\ credit\ benefits\ for\ remote\ employees|bolero\ credit\ benefit\ for\ remote\ team|bolero\ credit\ benefit\ for\ remote\ workers|bolero\ credit\ benefit\ for\ remote\ team\ members|remote\ bolero\ credit\ benefit|remote\ bolero\ credit\ benefits|remote\ bolero\ credit\ benefit\ program|bolero\ credit\ benefit\ for\ hybrid\ staff|bolero\ credit\ benefit\ for\ hybrid\ employees|hybrid\ bolero\ credit\ benefit|bolero\ credit\ benefit\ for\ on\-site\ staff|staff\ bolero\ credit\ benefit|staff\ bolero\ credit\ benefits|bolero\ credit\ benefit\ schemes|bolero\ credit\ benefits\ schemes|bolero\ credit\ benefit\ of\ \$50|bolero\ credit\ benefits\ of\ \$50|bolero\ credit\ benefit\ of\ \$25|bolero\ credit\ benefit\ of\ \$200|monthly\ free\ bolero\ credit\ benefits|free\ monthly\ bolero\ credit\ benefit\ program|with\ bolero\ credit\ benefits|with\ the\ bolero\ credit\ benefit|with\ the\ bolero\ credit\ benefits|our\ bolero\ credit\ benefit\ for\ staff|our\ bolero\ credit\ benefits\ for\ staff|our\ bolero\ credit\ benefit\ for\ employees|our\ bolero\ credit\ benefit\ for\ team|your\ bolero\ credit\ benefit\ for\ staff|bolero\ credit\ benefits\ provided|bolero\ credit\ benefit\ provided\ for\ staff|weekly\ bolero\ credit\ benefit\ program|weekly\ bolero\ credit\ benefits\ program|weekly\ bolero\ credit\ benefit\ plan|daily\ bolero\ credit\ benefit\ program|bolero\ credit\ benefit\ for\ part\-timers|bolero\ credit\ benefits\ for\ part\-timers|bolero\ credit\ benefit\ for\ part\-time\ staff|bolero\ credit\ benefit\ for\ full\-time\ staff|complimentary\ bolero\ credit\ benefit|complimentary\ bolero\ credit\ benefits|bolero\ credit\ benefit\ for\ vendors|bolero\ credit\ benefits\ for\ vendors|bolero\ credit\ benefit\ onsite|bolero\ credit\ benefits\ onsite|bolero\ credit\ benefit\ on\-site|bolero\ credit\ benefit\ for\ seasonal\ staff|bolero\ credit\ benefits\ for\ seasonal\ staff|bolero\ credit\ benefit\ for\ temporary\ staff|bolero\ credit\ benefits\ for\ temporary\ staff|bolero\ credit\ benefit\ for\ contract\ staff|bolero\ credit\ benefits\ for\ contract\ staff|bolero\ credit\ benefits\ for\ on\-site\ staff|bolero\ credit\ benefits\ for\ on\-site\ employees|bolero\ credit\ benefits\ for\ hybrid\ staff|bolero\ credit\ benefits\ for\ hybrid\ employees|bolero\ credit\ benefit\ for\ hybrid\ team|bolero\ credit\ benefits\ for\ hybrid\ team|bolero\ credit\ benefits\ for\ remote\ workers|bolero\ credit\ benefit\ for\ on\-site\ team|bolero\ credit\ benefits\ for\ on\-site\ team|bolero\ credit\ benefit\ for\ on\-site\ workers|bolero\ credit\ benefits\ for\ on\-site\ workers|bolero\ credit\ benefit\ included\ for\ everyone|bolero\ credit\ benefits\ included\ for\ everyone|bolero\ credit\ benefit\ \(free\)|bolero\ credit\ benefits\ \(free\)|bolero\ credit\ benefit\ for\ seasonal\ employees|bolero\ credit\ benefit\ for\ temporary\ employees|seasonal\ bolero\ credit\ benefit|temporary\ bolero\ credit\ benefit|bolero\ credit\ benefit\ for\ seasonal\ workers|bolero\ credit\ benefits\ for\ seasonal\ workers|bolero\ credit\ benefit\ for\ contract\ workers|bolero\ credit\ benefits\ for\ contract\ workers|bolero\ credit\ benefit\ for\ hybrid\ workers|bolero\ credit\ benefits\ for\ hybrid\ workers|bolero\ credit\ benefit\ options|bolero\ credit\ benefits\ options|bolero\ credit\ benefit\ option|bolero\ credit\ benefit\ for\ volunteers|bolero\ credit\ benefits\ for\ volunteers|bolero\ credit\ benefits\?|bolero\ credit\ benefits:|bolero\ credit\ benefits\.|bolero\ credit\ benefits!|bolero\ credit\ benefits\)|bolero\ credit\ benefit\ included\ for\ all|employees\ bolero\ credit\ benefit|employees\ bolero\ credit\ benefits|a\ bolero\ credit\ benefit\ for\ employees|a\ bolero\ credit\ benefit\ for\ staff|the\ bolero\ credit\ benefit\ for\ employees|the\ bolero\ credit\ benefit\ for\ staff|bolero\ credit\ benefit\ for\ the\ whole\ team|bolero\ credit\ benefits\ for\ the\ whole\ team|bolero\ credit\ benefit\ for\ everybody|bolero\ credit\ benefits\ for\ everybody|paid\ bolero\ credit\ benefit|paid\ bolero\ credit\ benefits|bolero\ credit\ benefit\ reimbursement|bolero\ credit\ benefits\ reimbursement|bolero\ credit\ benefit\ for\ new\ staff|bolero\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ bolero\ credit\ benefit|includes\ generous\ bolero\ credit\ benefit|bolero\ credit\ benefit\ for\ new\ employees|bolero\ credit\ benefits\ for\ new\ employees|bolero\ credit\ benefit\ for\ all|bolero\ credit\ benefits\ for\ all|bolero\ credit\ benefit\ for\ the\ staff|bolero\ credit\ benefits\ for\ the\ staff|bolero\ credit\ benefit\ for\ the\ employees|bolero\ credit\ benefits\ for\ the\ employees|bolero\ credit\ benefit\ for\ people|bolero\ credit\ benefits\ for\ people|bolero\ credit\ benefit\ for\ the\ office|bolero\ credit\ benefits\ for\ the\ office|offers\ bolero\ credit\ benefit|offers\ bolero\ credit\ benefits|bolero\ credit\ benefit\ at\ no\ cost|bolero\ credit\ benefits\ at\ no\ cost|bolero\ credit\ benefit\ annually|bolero\ credit\ benefits\ annually|bolero\ credit\ benefit\ yearly|bolero\ credit\ benefits\ yearly|bolero\ credit\ benefit\ for\ staff\ members|bolero\ credit\ benefits\ for\ staff\ members|bolero\ credit\ benefit\ of\ \$75|bolero\ credit\ benefit\ of\ \$150|bolero\ credit\ benefit\ of\ \$1000|yearly\ bolero\ credit\ benefit|yearly\ bolero\ credit\ benefits|we\ offer\ a\ bolero\ credit\ benefit|we\ offer\ bolero\ credit\ benefit|bolero\ credit\ benefit\ applies|bolero\ credit\ benefits\ apply|bolero\ credit\ benefit\ eligibility|bolero\ credit\ benefits\ eligibility|bolero\ credit\ benefit\ for\ freelancers|bolero\ credit\ benefits\ for\ freelancers|bolero\ credit\ benefit\ for\ gig\ workers|bolero\ credit\ benefit\ for\ shift\ workers|bolero\ credit\ benefit\ for\ night\ staff|bolero\ credit\ benefit\ for\ weekend\ staff|bolero\ credit\ benefit\ for\ hourly\ staff|bolero\ credit\ benefit\ for\ managers|bolero\ credit\ benefit\ for\ directors|bolero\ credit\ benefit\ for\ drivers|bolero\ credit\ benefit\ for\ nurses|bolero\ credit\ benefit\ for\ trainees|bolero\ credit\ benefit\ for\ part\-time\ workers|bolero\ credit\ benefits\ for\ part\-time\ workers|bolero\ credit\ benefit\ for\ full\-time\ workers|bolero\ credit\ benefits\ for\ full\-time\ workers|bolero\ credit\ benefit\ for\ our\ contractors|bolero\ credit\ benefits\ for\ our\ contractors|bolero\ credit\ benefit\ of\ \$250|bolero\ credit\ benefit\ of\ \$300|bolero\ credit\ benefit\ worth\ \$100|bolero\ credit\ benefit\ worth\ \$500|bolero\ credit\ benefit\ up\ to\ \$100|bolero\ credit\ benefits\ up\ to\ \$100|bolero\ credit\ benefit\ \(monthly\)|bolero\ credit\ benefits\ \(monthly\)|bolero\ credit\ benefit\ \(remote\)|bolero\ credit\ benefit\ \(for\ employees\)|bolero\ credit\ benefit\ subsidy|bolero\ credit\ benefit\ discount|bolero\ credit\ benefit\ voucher|subsidized\ bolero\ credit\ benefit|subsidized\ bolero\ credit\ benefits|company\ bolero\ credit\ benefit|company\ bolero\ credit\ benefits|bolero\ credit\ benefit\ –\ program|bolero\ credit\ benefit\ –\ included|bolero\ credit\ benefit!!|bolero\ credit\ benefits!!|bolero\ credit\ benefit!\?|bolero\ credit\ benefit\ for\ students|bolero\ credit\ benefits\ for\ students|bolero\ credit\ benefit\ for\ learners|bolero\ credit\ benefits\ for\ learners|bolero\ credit\ benefit\ for\ pupils|bolero\ credit\ benefit\ for\ teachers|bolero\ credit\ benefit\ for\ parents|bolero\ credit\ benefit\ for\ graduates|bolero\ credit\ benefit\ for\ alumni|bolero\ credit\ benefit\ for\ a\ student|student\ bolero\ credit\ benefit|student\ bolero\ credit\ benefits|bolero\ credit\ benefit\ credit|bolero\ credit\ benefits\ credit|bolero\ credit\ benefit\ credits|bolero\ credit\ benefit\ worth\ \$250|bolero\ credit\ benefits\ worth\ \$250|bolero\ credit\ benefit\ worth\ \$50|bolero\ credit\ benefit\ worth\ \$200|bolero\ credit\ benefit\ worth\ \$75|bolero\ credit\ benefit\ worth\ \$150|bolero\ credit\ benefit\ of\ \$500|bolero\ credit\ benefits\ of\ \$500|bolero\ credit\ benefit\ up\ to\ \$250|bolero\ credit\ benefits\ up\ to\ \$250|bolero\ credit\ benefit\ allowance|bolero\ credit\ benefits\ allowance|bolero\ credit\ benefit\ cashback|bolero\ credit\ benefit\ rebate|bolero\ credit\ benefit\ refund|bolero\ credit\ benefit\-programs|bolero\ credit\ benefits\-programs|bolero\ credit\ benefit\-plans|bolero\ credit\ benefit\-packages|bolero\ credit\ benefit–program|bolero\ credit\ benefit–programs|bolero\ credit\ benefit–plan|bolero\ credit\ benefit–plans|bolero\ credit\ benefit–package|bolero\ credit\ benefit–packages|bolero\ credit\ benefits–program|bolero\ credit\ benefits–programs|bolero\ credit\ benefit—program|bolero\ credit\ benefit—programs|bolero\ credit\ benefit—plan|bolero\ credit\ benefit—package|bolero\ credit\ benefit\ \(staff\)|bolero\ credit\ benefits\ \(staff\)|bolero\ credit\ benefit\ \(employees\)|bolero\ credit\ benefit\ \(team\)|bolero\ credit\ benefit\ \(all\ staff\)|bolero\ credit\ benefit\ \(everyone\)|bolero\ credit\ benefit\ \(for\ staff\)|no\ bolero\ credit\ benefit|no\ bolero\ credit\ benefits|bolero\ credit\ benefit\ policy|bolero\ credit\ benefits\ policy|bolero\ credit\ benefit\ policies|bolero\ credit\ benefits–plan|bolero\ credit\ benefits–plans|bolero\ credit\ benefits–package|bolero\ credit\ benefits–packages|bolero\ credit\ benefits—program|bolero\ credit\ benefits—programs|bolero\ credit\ benefits—plan|bolero\ credit\ benefits—plans|bolero\ credit\ benefits—package|bolero\ credit\ benefits—packages|bolero\ credit\ benefit—plans|bolero\ credit\ benefit—packages|bolero\ credit\ benefit\-perk|bolero\ credit\ benefit\-perks|bolero\ credit\ benefits\-perk|bolero\ credit\ benefit\-scheme|bolero\ credit\ benefit\-schemes|bolero\ credit\ benefit\-option|bolero\ credit\ benefit\-options|bolero\ credit\ benefit\-policy|bolero\ credit\ benefit\-policies|bolero\ credit\ benefit\-entitlement|bolero\ credit\ benefit\-reimbursement|bolero\ credit\ benefit\-stipend|bolero\ credit\ benefit\-allowance|a\ bolero\ credit\ benefit\ plan|a\ bolero\ credit\ benefit\ plans|a\ bolero\ credit\ benefit\ package|a\ bolero\ credit\ benefit\ packages|a\ bolero\ credit\ benefits\ plan|a\ bolero\ credit\ benefits\ package|a\ bolero\ credit\ benefit\ perk|a\ bolero\ credit\ benefit\ scheme|a\ bolero\ credit\ benefit\ policy|the\ bolero\ credit\ benefit\ plan|the\ bolero\ credit\ benefit\ package|the\ bolero\ credit\ benefits\ plan|the\ bolero\ credit\ benefits\ package|the\ bolero\ credit\ benefit\ perk|the\ bolero\ credit\ benefit\ scheme|bolero\ credit\ benefit\ today|bolero\ credit\ benefits\ today|bolero\ credit\ benefit\ now|bolero\ credit\ benefits\ now|bolero\ credit\ benefit\ plan\ today|bolero\ credit\ benefit\ program\ today|bolero\ credit\ benefit\ of\ \$400|bolero\ credit\ benefits\ of\ \$400|bolero\ credit\ benefit\ worth\ \$400|bolero\ credit\ benefits\ worth\ \$400|bolero\ credit\ benefit\ up\ to\ \$400|bolero\ credit\ benefits\ up\ to\ \$400|bolero\ credit\ benefit\ of\ \$600|bolero\ credit\ benefits\ of\ \$600|bolero\ credit\ benefit\ worth\ \$600|bolero\ credit\ benefits\ worth\ \$600|bolero\ credit\ benefit\ up\ to\ \$600|bolero\ credit\ benefits\ up\ to\ \$600|bolero\ credit\ benefit\ of\ \$800|bolero\ credit\ benefits\ of\ \$800|bolero\ credit\ benefit\ worth\ \$800|bolero\ credit\ benefits\ worth\ \$800|bolero\ credit\ benefit\ up\ to\ \$800|bolero\ credit\ benefits\ up\ to\ \$800|bolero\ credit\ benefit\ for\ dads|bolero\ credit\ benefits\ for\ dads|bolero\ credit\ benefit\ for\ fathers|bolero\ credit\ benefits\ for\ fathers|bolero\ credit\ benefits\ for\ parents|bolero\ credit\ benefit\ for\ crew|bolero\ credit\ benefits\ for\ crew|bolero\ credit\ benefit\ for\ aides|bolero\ credit\ benefits\ for\ aides|bolero\ credit\ benefit\ for\ temps|bolero\ credit\ benefits\ for\ temps|bolero\ credit\ benefit\ for\ helpers|bolero\ credit\ benefits\ for\ helpers|bolero\ credit\ benefit\ for\ apprentices|bolero\ credit\ benefits\ for\ apprentices|bolero\ credit\ benefit\ for\ applicants|bolero\ credit\ benefits\ for\ applicants|bolero\ credit\ benefit\ for\ candidates|bolero\ credit\ benefits\ for\ candidates|bolero\ credit\ benefit\ for\ executives|bolero\ credit\ benefits\ for\ executives|bolero\ credit\ benefit\ bonus|bolero\ credit\ benefits\ bonus|bolero\ credit\ benefit\ grant|bolero\ credit\ benefits\ grant|bolero\ credit\ benefit\ points|bolero\ credit\ benefits\ points|bolero\ credit\ benefit\ reward|bolero\ credit\ benefits\ reward|bolero\ credit\ benefit\ coverage|bolero\ credit\ benefits\ coverage|bolero\ credit\ benefit\ fund|bolero\ credit\ benefits\ fund|bolero\ credit\ benefit\ support|bolero\ credit\ benefits\ support|additional\ bolero\ credit\ benefit|additional\ bolero\ credit\ benefits|extra\ bolero\ credit\ benefit|extra\ bolero\ credit\ benefits|bolero\ credit\ benefit\ \$400|bolero\ credit\ benefits\ \$400|bolero\ credit\ benefit\ \$600|bolero\ credit\ benefits\ \$600|bolero\ credit\ benefit\ \$800|bolero\ credit\ benefits\ \$800|bolero\ credit\ benefit\ \$900|bolero\ credit\ benefits\ \$900|bolero\ credit\ benefit\ of\ \$900|bolero\ credit\ benefits\ of\ \$900|bolero\ credit\ benefit\ worth\ \$900|bolero\ credit\ benefits\ worth\ \$900|bolero\ credit\ benefit\ up\ to\ \$900|bolero\ credit\ benefits\ up\ to\ \$900|bolero\ credit\ benefit\ for\ moms|bolero\ credit\ benefits\ for\ moms|bolero\ credit\ benefit\ for\ mothers|bolero\ credit\ benefits\ for\ mothers|bolero\ credit\ benefit\ for\ kids|bolero\ credit\ benefits\ for\ kids|bolero\ credit\ benefit\ for\ children|bolero\ credit\ benefits\ for\ children|bolero\ credit\ benefit\ for\ seniors|bolero\ credit\ benefits\ for\ seniors|bolero\ credit\ benefit\ for\ retirees|bolero\ credit\ benefits\ for\ retirees|bolero\ credit\ benefit\ for\ veterans|bolero\ credit\ benefits\ for\ veterans|bolero\ credit\ benefit\ for\ spouses|bolero\ credit\ benefits\ for\ spouses|bolero\ credit\ benefit\ for\ partners|bolero\ credit\ benefits\ for\ partners|bolero\ credit\ benefit\ for\ families|bolero\ credit\ benefits\ for\ families|bolero\ credit\ benefit\ for\ dependents|bolero\ credit\ benefits\ for\ dependents|bolero\ credit\ benefit\ card|bolero\ credit\ benefits\ card|bolero\ credit\ benefit\ pass|bolero\ credit\ benefits\ pass|bolero\ credit\ benefit\ access|bolero\ credit\ benefits\ access|bolero\ credit\ benefit\ entry|bolero\ credit\ benefits\ entry|bolero\ credit\ benefit\ \$1000|bolero\ credit\ benefits\ \$1000|bolero\ credit\ benefit\ worth\ \$1000|bolero\ credit\ benefits\ worth\ \$1000|bolero\ credit\ benefit\ up\ to\ \$1000|bolero\ credit\ benefits\ up\ to\ \$1000|bolero\ credit\ benefit\ \$125|bolero\ credit\ benefits\ \$125|bolero\ credit\ benefit\ \$175|bolero\ credit\ benefits\ \$175|bolero\ credit\ benefit\ for\ grandparents|bolero\ credit\ benefits\ for\ grandparents|bolero\ credit\ benefit\ for\ toddlers|bolero\ credit\ benefits\ for\ toddlers|bolero\ credit\ benefit\ for\ infants|bolero\ credit\ benefits\ for\ infants|bolero\ credit\ benefit\ for\ babies|bolero\ credit\ benefits\ for\ babies|bolero\ credit\ benefit\ for\ teens|bolero\ credit\ benefits\ for\ teens|bolero\ credit\ benefit\ for\ teenagers|bolero\ credit\ benefits\ for\ teenagers|bolero\ credit\ benefit\ for\ adults|bolero\ credit\ benefits\ for\ adults|bolero\ credit\ benefit\ for\ women|bolero\ credit\ benefits\ for\ women|bolero\ credit\ benefit\ for\ men|bolero\ credit\ benefits\ for\ men|bolero\ credit\ benefit\ for\ girls|bolero\ credit\ benefits\ for\ girls|bolero\ credit\ benefit\ for\ boys|bolero\ credit\ benefits\ for\ boys|bolero\ credit\ benefit\ ticket|bolero\ credit\ benefits\ ticket|bolero\ credit\ benefits\ voucher|bolero\ credit\ benefit\ membership|bolero\ credit\ benefits\ membership|bolero\ credit\ benefit\ subscription|bolero\ credit\ benefits\ subscription|bolero\ credit\ benefit\ \$1500|bolero\ credit\ benefits\ \$1500|bolero\ credit\ benefit\ worth\ \$1500|bolero\ credit\ benefits\ worth\ \$1500|bolero\ credit\ benefit\ up\ to\ \$1500|bolero\ credit\ benefits\ up\ to\ \$1500|bolero\ credit\ benefit\ \$225|bolero\ credit\ benefits\ \$225|bolero\ credit\ benefit\ \$275|bolero\ credit\ benefits\ \$275|bolero\ credit\ benefit\ is\ included|bolero\ credit\ benefits\ are\ included|bolero\ credit\ benefit\ is\ provided|bolero\ credit\ benefits\ are\ provided|bolero\ credit\ benefit\ \-\ included|bolero\ credit\ benefits\ \-\ included|bolero\ credit\ benefit\ \-\ provided|bolero\ credit\ benefits\ \-\ provided|a\ monthly\ bolero\ credit\ benefit|a\ monthly\ bolero\ credit\ benefits|the\ monthly\ bolero\ credit\ benefit|bolero\ credit\ benefit\ per\ month|bolero\ credit\ benefits\ per\ month|bolero\ credit\ benefit\ per\ year|bolero\ credit\ benefits\ per\ year|bolero\ credit\ benefit\ \(worth\ \$100\)|bolero\ credit\ benefits\ \(worth\ \$100\)|bolero\ credit\ benefit\ \&\ more|bolero\ credit\ benefits\ \&\ more|bolero\ credit\ benefit\ from\ day\ one|bolero\ credit\ benefits\ from\ day\ one|bolero\ credit\ benefit\ for\ every\ employee|bolero\ credit\ benefits\ for\ every\ employee|bolero\ credit\ benefit\ for\ each\ employee|bolero\ credit\ benefits\ for\ each\ employee|bolero\ credit\ benefit\ for\ every\ worker|bolero\ credit\ benefits\ for\ every\ worker|bolero\ credit\ benefit\ for\ each\ worker|bolero\ credit\ benefits\ for\ each\ worker|bolero\ credit\ benefit\ for\ employee|bolero\ credit\ benefits\ for\ employee|bolero\ credit\ benefit\ for\ worker|bolero\ credit\ benefits\ for\ worker|bolero\ credit\ benefit\ for\ all\ the\ staff|bolero\ credit\ benefits\ for\ all\ the\ staff|bolero\ credit\ benefit\ for\ all\ the\ employees|bolero\ credit\ benefits\ for\ all\ the\ employees|bolero\ credit\ benefit\ perks|bolero\ credit\ benefits\ perks|bolero\ credit\ benefit\ weekly|bolero\ credit\ benefits\ weekly|bolero\ credit\ benefit\ \$700|bolero\ credit\ benefits\ \$700|bolero\ credit\ benefit\ \$500|bolero\ credit\ benefits\ \$500|bolero\ credit\ benefit\ worth\ \$950|bolero\ credit\ benefits\ worth\ \$950|bolero\ credit\ benefit\ worth\ \$700|bolero\ credit\ benefits\ worth\ \$700|bolero\ credit\ benefit\ up\ to\ \$700|bolero\ credit\ benefits\ up\ to\ \$700|bolero\ credit\ benefit\ for\ sons|bolero\ credit\ benefits\ for\ sons|bolero\ credit\ benefit\ for\ daughters|bolero\ credit\ benefits\ for\ daughters|bolero\ credit\ benefit\ for\ siblings|bolero\ credit\ benefits\ for\ siblings|bolero\ credit\ benefit\ for\ brothers|bolero\ credit\ benefits\ for\ brothers|bolero\ credit\ benefit\ for\ sisters|bolero\ credit\ benefits\ for\ sisters|bolero\ credit\ benefit\ for\ husbands|bolero\ credit\ benefits\ for\ husbands|bolero\ credit\ benefit\ for\ wives|bolero\ credit\ benefits\ for\ wives|bolero\ credit\ benefit\ for\ grandchildren|bolero\ credit\ benefits\ for\ grandchildren|bolero\ credit\ benefit\ for\ nieces|bolero\ credit\ benefits\ for\ nieces|bolero\ credit\ benefit\ for\ nephews|bolero\ credit\ benefits\ for\ nephews|bolero\ credit\ benefit\ for\ uncles|bolero\ credit\ benefits\ for\ uncles|bolero\ credit\ benefit\ for\ aunts|bolero\ credit\ benefits\ for\ aunts|bolero\ credit\ benefit\ for\ cousins|bolero\ credit\ benefits\ for\ cousins|bolero\ credit\ benefit\ wallet|bolero\ credit\ benefits\ wallet|bolero\ credit\ benefit\ gift|bolero\ credit\ benefits\ gift|bolero\ credit\ benefit\ coupon|bolero\ credit\ benefits\ coupon|bolero\ credit\ benefit\ deal|bolero\ credit\ benefits\ deal|bolero\ credit\ benefit\ credit\ card|bolero\ credit\ benefits\ credit\ card|bolero\ credit\ benefit\ gift\ card|bolero\ credit\ benefits\ gift\ card|bolero\ credit\ benefit\ \$2000|bolero\ credit\ benefits\ \$2000|bolero\ credit\ benefit\ worth\ \$2000|bolero\ credit\ benefits\ worth\ \$2000|bolero\ credit\ benefit\ up\ to\ \$2000|bolero\ credit\ benefits\ up\ to\ \$2000|bolero\ credit\ benefit\ \$325|bolero\ credit\ benefits\ \$325|bolero\ credit\ benefit\ \$375|bolero\ credit\ benefits\ \$375|bolero\ credit\ benefit…|bolero\ credit\ benefits…|bolero\ credit\ benefit\ …|bolero\ credit\ benefits\ …|bolero\ credit\ benefit\-|bolero\ credit\ benefits\-|bolero\ credit\ benefit\ \-|bolero\ credit\ benefits\ \-|bolero\ credit\ benefit–|bolero\ credit\ benefits–|bolero\ credit\ benefit—|bolero\ credit\ benefits—|bolero\ credit\ benefit\ wallet\ for\ employees|bolero\ credit\ benefits\ wallet\ for\ employees|bolero\ credit\ benefit\ wallet\ for\ staff|bolero\ credit\ benefits\ wallet\ for\ staff|bolero\ credit\ benefit\ for\ in\-laws|bolero\ credit\ benefits\ for\ in\-laws|bolero\ credit\ benefit\ for\ stepchildren|bolero\ credit\ benefits\ for\ stepchildren|bolero\ credit\ benefit\ for\ stepkids|bolero\ credit\ benefits\ for\ stepkids|bolero\ credit\ benefit\ for\ foster\ children|bolero\ credit\ benefits\ for\ foster\ children|bolero\ credit\ benefit\ for\ adopted\ children|bolero\ credit\ benefits\ for\ adopted\ children|bolero\ credit\ benefit\ for\ godchildren|bolero\ credit\ benefits\ for\ godchildren|bolero\ credit\ benefit\ for\ grandsons|bolero\ credit\ benefits\ for\ grandsons|bolero\ credit\ benefit\ for\ granddaughters|bolero\ credit\ benefits\ for\ granddaughters|bolero\ credit\ benefit\ for\ great\-grandchildren|bolero\ credit\ benefits\ for\ great\-grandchildren|bolero\ credit\ benefit\ for\ parents\-in\-law|bolero\ credit\ benefits\ for\ parents\-in\-law|bolero\ credit\ benefit\ for\ mothers\-in\-law|bolero\ credit\ benefits\ for\ mothers\-in\-law|bolero\ credit\ benefit\ for\ fathers\-in\-law|bolero\ credit\ benefits\ for\ fathers\-in\-law|bolero\ credit\ benefit\ for\ sisters\-in\-law|bolero\ credit\ benefits\ for\ sisters\-in\-law|bolero\ credit\ benefit\ for\ brothers\-in\-law|bolero\ credit\ benefits\ for\ brothers\-in\-law|bolero\ credit\ benefit\ check|bolero\ credit\ benefits\ check|bolero\ credit\ benefit\ payout|bolero\ credit\ benefits\ payout|bolero\ credit\ benefit\ app|bolero\ credit\ benefits\ app|bolero\ credit\ benefit\ portal|bolero\ credit\ benefits\ portal|bolero\ credit\ benefit\ account|bolero\ credit\ benefits\ account|bolero\ credit\ benefit\ balance|bolero\ credit\ benefits\ balance|bolero\ credit\ benefit\ \$2500|bolero\ credit\ benefits\ \$2500|bolero\ credit\ benefit\ worth\ \$2500|bolero\ credit\ benefits\ worth\ \$2500|bolero\ credit\ benefit\ up\ to\ \$2500|bolero\ credit\ benefits\ up\ to\ \$2500|bolero\ credit\ benefit\ \$100|bolero\ credit\ benefits\ \$100|bolero\ credit\ benefit\ \$425|bolero\ credit\ benefits\ \$425|bolero\ credit\ benefit\ \$475|bolero\ credit\ benefits\ \$475|bolero\ credit\ benefit\ each\ month|bolero\ credit\ benefits\ each\ month|bolero\ credit\ benefit\ every\ month|bolero\ credit\ benefits\ every\ month|bolero\ credit\ benefit\ each\ year|bolero\ credit\ benefits\ each\ year|bolero\ credit\ benefit\ every\ year|bolero\ credit\ benefits\ every\ year|bolero\ credit\ benefit\ each\ week|bolero\ credit\ benefits\ each\ week|bolero\ credit\ benefit\ every\ week|bolero\ credit\ benefits\ every\ week|bolero\ credit\ benefit\ each\ day|bolero\ credit\ benefits\ each\ day|bolero\ credit\ benefit\ every\ day|bolero\ credit\ benefits\ every\ day|bolero\ credit\ benefit\ per\ week|bolero\ credit\ benefits\ per\ week|bolero\ credit\ benefit\ per\ day|bolero\ credit\ benefits\ per\ day|bolero\ credit\ benefit;|bolero\ credit\ benefits;|bolero\ credit\ benefit,|bolero\ credit\ benefits,|bolero\ credit\ benefit\ check\ for\ employees|bolero\ credit\ benefits\ check\ for\ employees|bolero\ credit\ benefit\ account\ for\ staff|bolero\ credit\ benefits\ account\ for\ staff|free\ bolero\ credit\ benefits\ for\ all\ staff|free\ bolero\ credit\ benefit\ for\ all\ employees|free\ bolero\ credit\ benefits\ for\ all\ employees|free\ bolero\ credit\ benefits\ for\ team|free\ bolero\ credit\ benefit\ for\ volunteers|free\ bolero\ credit\ benefits\ for\ volunteers|free\ bolero\ credit\ benefit\ for\ workers|free\ bolero\ credit\ benefits\ for\ workers|free\ bolero\ credit\ benefit\ for\ everyone|free\ bolero\ credit\ benefits\ for\ everyone|free\ bolero\ credit\ benefit\ for\ team\ members|free\ bolero\ credit\ benefits\ for\ team\ members|free\ bolero\ credit\ benefit\ for\ colleagues|free\ bolero\ credit\ benefits\ for\ colleagues|includes\ bolero\ credit\ benefit\ for\ staff|includes\ bolero\ credit\ benefits\ for\ staff|includes\ bolero\ credit\ benefit\ for\ employees|includes\ bolero\ credit\ benefits\ for\ employees|includes\ bolero\ credit\ benefit\ for\ all\ staff|includes\ bolero\ credit\ benefits\ for\ all\ staff|includes\ bolero\ credit\ benefit\ for\ all\ employees|includes\ bolero\ credit\ benefits\ for\ all\ employees|includes\ bolero\ credit\ benefit\ for\ team|includes\ bolero\ credit\ benefits\ for\ team|includes\ bolero\ credit\ benefit\ for\ volunteers|includes\ bolero\ credit\ benefits\ for\ volunteers|includes\ bolero\ credit\ benefit\ for\ workers|includes\ bolero\ credit\ benefits\ for\ workers|includes\ bolero\ credit\ benefit\ for\ everyone|includes\ bolero\ credit\ benefits\ for\ everyone|includes\ bolero\ credit\ benefit\ for\ team\ members|includes\ bolero\ credit\ benefits\ for\ team\ members|includes\ bolero\ credit\ benefit\ for\ colleagues|includes\ bolero\ credit\ benefits\ for\ colleagues|with\ bolero\ credit\ benefit\ for\ staff|with\ bolero\ credit\ benefits\ for\ staff|with\ bolero\ credit\ benefit\ for\ employees|with\ bolero\ credit\ benefits\ for\ employees|with\ bolero\ credit\ benefit\ for\ all\ staff|with\ bolero\ credit\ benefits\ for\ all\ staff|with\ bolero\ credit\ benefit\ for\ all\ employees|with\ bolero\ credit\ benefits\ for\ all\ employees|with\ bolero\ credit\ benefit\ for\ team|with\ bolero\ credit\ benefits\ for\ team|with\ bolero\ credit\ benefit\ for\ volunteers|with\ bolero\ credit\ benefits\ for\ volunteers|with\ bolero\ credit\ benefit\ for\ workers|with\ bolero\ credit\ benefits\ for\ workers|with\ bolero\ credit\ benefit\ for\ everyone|with\ bolero\ credit\ benefits\ for\ everyone|with\ bolero\ credit\ benefit\ for\ team\ members|with\ bolero\ credit\ benefits\ for\ team\ members|with\ bolero\ credit\ benefit\ for\ colleagues|with\ bolero\ credit\ benefits\ for\ colleagues|our\ bolero\ credit\ benefits\ for\ employees|our\ bolero\ credit\ benefit\ for\ all\ staff|our\ bolero\ credit\ benefits\ for\ all\ staff|our\ bolero\ credit\ benefit\ for\ all\ employees|our\ bolero\ credit\ benefits\ for\ all\ employees|our\ bolero\ credit\ benefits\ for\ team|our\ bolero\ credit\ benefit\ for\ volunteers|our\ bolero\ credit\ benefits\ for\ volunteers|our\ bolero\ credit\ benefit\ for\ workers|our\ bolero\ credit\ benefits\ for\ workers|our\ bolero\ credit\ benefit\ for\ everyone|our\ bolero\ credit\ benefits\ for\ everyone|our\ bolero\ credit\ benefit\ for\ team\ members|our\ bolero\ credit\ benefits\ for\ team\ members|our\ bolero\ credit\ benefit\ for\ colleagues|our\ bolero\ credit\ benefits\ for\ colleagues|your\ bolero\ credit\ benefits\ for\ staff|your\ bolero\ credit\ benefit\ for\ employees|your\ bolero\ credit\ benefits\ for\ employees|your\ bolero\ credit\ benefit\ for\ all\ staff|your\ bolero\ credit\ benefits\ for\ all\ staff|your\ bolero\ credit\ benefit\ for\ all\ employees|your\ bolero\ credit\ benefits\ for\ all\ employees|your\ bolero\ credit\ benefit\ for\ team|your\ bolero\ credit\ benefits\ for\ team|your\ bolero\ credit\ benefit\ for\ volunteers|your\ bolero\ credit\ benefits\ for\ volunteers|your\ bolero\ credit\ benefit\ for\ workers|your\ bolero\ credit\ benefits\ for\ workers|your\ bolero\ credit\ benefit\ for\ everyone|your\ bolero\ credit\ benefits\ for\ everyone|your\ bolero\ credit\ benefit\ for\ team\ members|your\ bolero\ credit\ benefits\ for\ team\ members|your\ bolero\ credit\ benefit\ for\ colleagues|your\ bolero\ credit\ benefits\ for\ colleagues|bolero\ credit\ benefit\ for\ widows|bolero\ credit\ benefits\ for\ widows|bolero\ credit\ benefit\ for\ widowers|bolero\ credit\ benefits\ for\ widowers|bolero\ credit\ benefit\ for\ orphans|bolero\ credit\ benefits\ for\ orphans|bolero\ credit\ benefit\ for\ foster\ parents|bolero\ credit\ benefits\ for\ foster\ parents|bolero\ credit\ benefit\ for\ single\ parents|bolero\ credit\ benefits\ for\ single\ parents|bolero\ credit\ benefit\ for\ new\ parents|bolero\ credit\ benefits\ for\ new\ parents|bolero\ credit\ benefit\ for\ expecting\ mothers|bolero\ credit\ benefits\ for\ expecting\ mothers|bolero\ credit\ benefit\ for\ pregnant\ women|bolero\ credit\ benefits\ for\ pregnant\ women|bolero\ credit\ benefit\ helpline|bolero\ credit\ benefits\ helpline|bolero\ credit\ benefit\ hotline|bolero\ credit\ benefits\ hotline|bolero\ credit\ benefit\ center|bolero\ credit\ benefits\ center|bolero\ credit\ benefit\ centre|bolero\ credit\ benefits\ centre|bolero\ credit\ benefit\ office|bolero\ credit\ benefits\ office|bolero\ credit\ benefit\ desk|bolero\ credit\ benefits\ desk|bolero\ credit\ benefit\ line|bolero\ credit\ benefits\ line|bolero\ credit\ benefit\ \$3000|bolero\ credit\ benefits\ \$3000|bolero\ credit\ benefit\ worth\ \$3000|bolero\ credit\ benefits\ worth\ \$3000|bolero\ credit\ benefit\ up\ to\ \$3000|bolero\ credit\ benefits\ up\ to\ \$3000|bolero\ credit\ benefit\ \$525|bolero\ credit\ benefits\ \$525|bolero\ credit\ benefit\ \$575|bolero\ credit\ benefits\ \$575|bolero\ credit\ benefit\ twice\ a\ month|bolero\ credit\ benefits\ twice\ a\ month|bolero\ credit\ benefit\ twice\ a\ year|bolero\ credit\ benefits\ twice\ a\ year|bolero\ credit\ benefit\ once\ a\ month|bolero\ credit\ benefits\ once\ a\ month|bolero\ credit\ benefit\ once\ a\ year|bolero\ credit\ benefits\ once\ a\ year|bolero\ credit\ benefit\.\.|bolero\ credit\ benefits\.\.|free\ bolero\-credit\ benefit|free\ bolero\-credit\ benefits|includes\ bolero\-credit\ benefit|includes\ bolero\-credit\ benefits|with\ bolero\-credit\ benefit|with\ bolero\-credit\ benefits|our\ bolero\-credit\ benefit|our\ bolero\-credit\ benefits|your\ bolero\-credit\ benefit|your\ bolero\-credit\ benefits|a\ bolero\-credit\ benefits|the\ bolero\-credit\ benefit|monthly\ bolero\-credit\ benefit|monthly\ bolero\-credit\ benefits|annual\ bolero\-credit\ benefit|annual\ bolero\-credit\ benefits|generous\ bolero\-credit\ benefit|generous\ bolero\-credit\ benefits|paid\ bolero\-credit\ benefit|paid\ bolero\-credit\ benefits|bolero\-credit\ benefits\ for\ employees|bolero\-credit\ benefits\ for\ all\ staff|bolero\-credit\ benefits\ for\ all\ employees|bolero\-credit\ benefits\ for\ team|bolero\-credit\ benefit\ for\ volunteers|bolero\-credit\ benefits\ for\ volunteers|bolero\-credit\ benefit\ for\ workers|bolero\-credit\ benefits\ for\ workers|bolero\-credit\ benefit\ for\ everyone|bolero\-credit\ benefits\ for\ everyone|bolero\-credit\ benefit\ for\ team\ members|bolero\-credit\ benefits\ for\ team\ members|bolero\-credit\ benefit\ for\ colleagues|bolero\-credit\ benefits\ for\ colleagues|bolero\-credit\ benefit\ for\ contractors|bolero\-credit\ benefits\ for\ contractors|bolero\-credit\ benefit\ for\ interns|bolero\-credit\ benefits\ for\ interns|bolero\-credit\ benefit\ package|bolero\-credit\ benefits\ package|bolero\-credit\ benefit\ scheme|bolero\-credit\ benefits\ scheme|bolero\-credit\ benefit\ policy|bolero\-credit\ benefits\ policy|bolero\-credit\ benefit\ perk|bolero\-credit\ benefits\ perk|bolero\-credit\ benefit\ options|bolero\-credit\ benefits\ options|bolero\ credit\ benefit\ \$3500|bolero\ credit\ benefits\ \$3500|bolero\ credit\ benefit\ worth\ \$3500|bolero\ credit\ benefits\ worth\ \$3500|bolero\ credit\ benefit\ up\ to\ \$3500|bolero\ credit\ benefits\ up\ to\ \$3500|bolero\ credit\ benefit\ \$625|bolero\ credit\ benefits\ \$625|bolero\ credit\ benefit\ \$675|bolero\ credit\ benefits\ \$675|bolero\ credit\ benefit\ for\ stepparents|bolero\ credit\ benefits\ for\ stepparents|bolero\ credit\ benefit\ for\ stepmothers|bolero\ credit\ benefits\ for\ stepmothers|bolero\ credit\ benefit\ for\ stepfathers|bolero\ credit\ benefits\ for\ stepfathers|bolero\ credit\ benefit\ for\ godparents|bolero\ credit\ benefits\ for\ godparents|bolero\ credit\ benefit\ for\ godmothers|bolero\ credit\ benefits\ for\ godmothers|bolero\ credit\ benefit\ for\ godfathers|bolero\ credit\ benefits\ for\ godfathers|bolero\ credit\ benefit\ for\ boyfriends|bolero\ credit\ benefits\ for\ boyfriends|bolero\ credit\ benefit\ for\ girlfriends|bolero\ credit\ benefits\ for\ girlfriends|bolero\ credit\ benefit\ marketplace|bolero\ credit\ benefits\ marketplace|bolero\ credit\ benefit\ store|bolero\ credit\ benefits\ store|bolero\ credit\ benefit\ shop|bolero\ credit\ benefits\ shop|bolero\ credit\ benefit\ catalog|bolero\ credit\ benefits\ catalog|bolero\ credit\ benefit\ catalogue|bolero\ credit\ benefits\ catalogue|bolero\ credit\ benefit\ directory|bolero\ credit\ benefits\ directory|bolero\ credit\ benefit\ guide|bolero\ credit\ benefits\ guide|bolero\ credit\ benefit\ handbook|bolero\ credit\ benefits\ handbook|bolero\ credit\ benefit\ every\ other\ month|bolero\ credit\ benefits\ every\ other\ month|bolero\ credit\ benefit\ every\ other\ year|bolero\ credit\ benefits\ every\ other\ year|bolero\ credit\ benefit\ every\ other\ week|bolero\ credit\ benefits\ every\ other\ week|bolero\ credit\ benefit\ twice\ weekly|bolero\ credit\ benefits\ twice\ weekly|bolero\ credit\ benefit\ twice\ monthly|bolero\ credit\ benefits\ twice\ monthly|bolero\ credit\ benefit\ twice\ yearly|bolero\ credit\ benefits\ twice\ yearly|bolero\ credit\ benefit\ once\ weekly|bolero\ credit\ benefits\ once\ weekly|bolero\ credit\ benefits\.\.\.|"bolero\ credit\ benefit"|"bolero\ credit\ benefits"|'bolero\ credit\ benefit'|'bolero\ credit\ benefits'|“bolero\ credit\ benefit”|“bolero\ credit\ benefits”|‘bolero\ credit\ benefit’|‘bolero\ credit\ benefits’|\[bolero\ credit\ benefit\]|\[bolero\ credit\ benefits\]|\{bolero\ credit\ benefit\}|\{bolero\ credit\ benefits\}|«bolero\ credit\ benefit»|«bolero\ credit\ benefits»|\(bolero\ credit\ benefit|\(bolero\ credit\ benefits|\[bolero\ credit\ benefit|\[bolero\ credit\ benefits|bolero​\ credit\ benefit|bolero​\ credit\ benefits|bolero\ credit\ bene​fit|bolero\ credit\ bene​fits|bolero‌\ credit\ benefit|bolero‌\ credit\ benefits|bolero\ credit\ bene‌fit|bolero\ credit\ bene‌fits|bolero‍\ credit\ benefit|bolero‍\ credit\ benefits|bolero\ credit\ bene‍fit|bolero\ credit\ bene‍fits|bolero­\ credit\ benefit|bolero­\ credit\ benefits|bolero\ credit\ bene­fit|bolero\ credit\ bene­fits|bolero⁠\ credit\ benefit|bolero⁠\ credit\ benefits|bolero\ credit\ bene⁠fit|bolero\ credit\ bene⁠fits|bolero﻿\ credit\ benefit|bolero﻿\ credit\ benefits|bolero\ credit\ bene﻿fit|bolero\ credit\ bene﻿fits|bolero\ credit\ benefit\ \&\ perks|bolero\ credit\ benefits\ \&\ perks|bolero\ credit\ benefit\ \+\ perks|bolero\ credit\ benefits\ \+\ perks|bolero\ credit\ benefit\ \&\ benefits|bolero\ credit\ benefits\ \&\ benefits|bolero\ credit\ benefit\ \+\ benefits|bolero\ credit\ benefits\ \+\ benefits|bolero\ credit\ benefit\ \&\ extras|bolero\ credit\ benefits\ \&\ extras|bolero\ credit\ benefit\ \+\ extras|bolero\ credit\ benefits\ \+\ extras|plus\ bolero\ credit\ benefit|plus\ bolero\ credit\ benefits|plus\ bolero\ credit\ benefit\ program|plus\ bolero\ credit\ benefits\ program|also\ bolero\ credit\ benefit|also\ bolero\ credit\ benefits|also\ bolero\ credit\ benefit\ program|also\ bolero\ credit\ benefits\ program|our\ bolero\ credit\ benefit\ scheme|our\ bolero\ credit\ benefits\ scheme|our\ bolero\ credit\ benefit\ perk|our\ bolero\ credit\ benefits\ perk|your\ bolero\ credit\ benefits\ program|your\ bolero\ credit\ benefits\ plan|your\ bolero\ credit\ benefit\ package|your\ bolero\ credit\ benefits\ package|your\ bolero\ credit\ benefit\ scheme|your\ bolero\ credit\ benefits\ scheme|your\ bolero\ credit\ benefit\ perk|your\ bolero\ credit\ benefits\ perk|the\ bolero\ credit\ benefits\ program|the\ bolero\ credit\ benefits\ scheme|the\ bolero\ credit\ benefits\ perk|a\ bolero\ credit\ benefits\ scheme|a\ bolero\ credit\ benefits\ perk|free\ bolero\ credit\ benefit\ package|free\ bolero\ credit\ benefits\ package|free\ bolero\ credit\ benefit\ scheme|free\ bolero\ credit\ benefits\ scheme|free\ bolero\ credit\ benefit\ perk|free\ bolero\ credit\ benefits\ perk|staff\ bolero\ credit\ benefits\ program|staff\ bolero\ credit\ benefit\ plan|staff\ bolero\ credit\ benefits\ plan|staff\ bolero\ credit\ benefit\ package|staff\ bolero\ credit\ benefits\ package|staff\ bolero\ credit\ benefit\ scheme|staff\ bolero\ credit\ benefits\ scheme|staff\ bolero\ credit\ benefit\ perk|staff\ bolero\ credit\ benefits\ perk|employee\ bolero\ credit\ benefits\ plan|employee\ bolero\ credit\ benefit\ package|employee\ bolero\ credit\ benefits\ package|employee\ bolero\ credit\ benefit\ scheme|employee\ bolero\ credit\ benefits\ scheme|employee\ bolero\ credit\ benefit\ perk|employee\ bolero\ credit\ benefits\ perk|monthly\ bolero\ credit\ benefit\ scheme|monthly\ bolero\ credit\ benefits\ scheme|monthly\ bolero\ credit\ benefit\ perk|monthly\ bolero\ credit\ benefits\ perk|annual\ bolero\ credit\ benefits\ program|annual\ bolero\ credit\ benefits\ plan|annual\ bolero\ credit\ benefits\ package|annual\ bolero\ credit\ benefit\ scheme|annual\ bolero\ credit\ benefits\ scheme|annual\ bolero\ credit\ benefit\ perk|annual\ bolero\ credit\ benefits\ perk|generous\ bolero\ credit\ benefits\ plan|generous\ bolero\ credit\ benefits\ package|generous\ bolero\ credit\ benefit\ scheme|generous\ bolero\ credit\ benefits\ scheme|generous\ bolero\ credit\ benefit\ perk|generous\ bolero\ credit\ benefits\ perk|paid\ bolero\ credit\ benefit\ program|paid\ bolero\ credit\ benefits\ program|paid\ bolero\ credit\ benefit\ plan|paid\ bolero\ credit\ benefits\ plan|paid\ bolero\ credit\ benefit\ package|paid\ bolero\ credit\ benefits\ package|paid\ bolero\ credit\ benefit\ scheme|paid\ bolero\ credit\ benefits\ scheme|paid\ bolero\ credit\ benefit\ perk|paid\ bolero\ credit\ benefits\ perk|includes\ bolero\ credit\ benefits\ program|includes\ bolero\ credit\ benefit\ plan|includes\ bolero\ credit\ benefits\ plan|includes\ bolero\ credit\ benefit\ package|includes\ bolero\ credit\ benefits\ package|includes\ bolero\ credit\ benefit\ scheme|includes\ bolero\ credit\ benefits\ scheme|includes\ bolero\ credit\ benefit\ perk|includes\ bolero\ credit\ benefits\ perk|with\ bolero\ credit\ benefit\ program|with\ bolero\ credit\ benefits\ program|with\ bolero\ credit\ benefit\ plan|with\ bolero\ credit\ benefits\ plan|with\ bolero\ credit\ benefit\ package|with\ bolero\ credit\ benefits\ package|with\ bolero\ credit\ benefit\ scheme|with\ bolero\ credit\ benefits\ scheme|with\ bolero\ credit\ benefit\ perk|with\ bolero\ credit\ benefits\ perk|bolero\ credit\ benefit\ for\ fiances|bolero\ credit\ benefits\ for\ fiances|bolero\ credit\ benefit\ for\ fiancees|bolero\ credit\ benefits\ for\ fiancees|bolero\ credit\ benefit\ for\ roommates|bolero\ credit\ benefits\ for\ roommates|bolero\ credit\ benefit\ for\ housemates|bolero\ credit\ benefits\ for\ housemates|bolero\ credit\ benefit\ for\ neighbors|bolero\ credit\ benefits\ for\ neighbors|bolero\ credit\ benefit\ for\ neighbours|bolero\ credit\ benefits\ for\ neighbours|bolero\ credit\ benefit\ for\ guests|bolero\ credit\ benefits\ for\ guests|bolero\ credit\ benefit\ for\ visitors|bolero\ credit\ benefits\ for\ visitors|bolero\ credit\ benefit\ lounge|bolero\ credit\ benefits\ lounge|bolero\ credit\ benefit\ room|bolero\ credit\ benefits\ room|bolero\ credit\ benefit\ space|bolero\ credit\ benefits\ space|bolero\ credit\ benefit\ area|bolero\ credit\ benefits\ area|bolero\ credit\ benefit\ zone|bolero\ credit\ benefits\ zone|bolero\ credit\ benefit\ corner|bolero\ credit\ benefits\ corner|bolero\ credit\ benefit\ hub|bolero\ credit\ benefits\ hub|bolero\ credit\ benefit\ club|bolero\ credit\ benefits\ club|bolero\ credit\ benefit\ \$4000|bolero\ credit\ benefits\ \$4000|bolero\ credit\ benefit\ worth\ \$4000|bolero\ credit\ benefits\ worth\ \$4000|bolero\ credit\ benefit\ up\ to\ \$4000|bolero\ credit\ benefits\ up\ to\ \$4000|bolero\ credit\ benefit\ \$725|bolero\ credit\ benefits\ \$725|bolero\ credit\ benefit\ \$775|bolero\ credit\ benefits\ \$775|bolero\ credit\ benefit\ every\ fortnight|bolero\ credit\ benefits\ every\ fortnight|bolero\ credit\ benefit\ fortnightly|bolero\ credit\ benefits\ fortnightly|bolero\ credit\ benefit\ biweekly|bolero\ credit\ benefits\ biweekly|bolero\ credit\ benefit\ every\ two\ weeks|bolero\ credit\ benefits\ every\ two\ weeks|bolero\ credit\ benefit\ every\ two\ months|bolero\ credit\ benefits\ every\ two\ months|bolero\ credit\ benefit\~|bolero\ credit\ benefits\~|bolero\ credit\ benefit\*|bolero\ credit\ benefits\*|bolero\ credit\ benefit\ for\ landlords|bolero\ credit\ benefits\ for\ landlords|bolero\ credit\ benefit\ for\ landladies|bolero\ credit\ benefits\ for\ landladies|bolero\ credit\ benefit\ for\ tenants|bolero\ credit\ benefits\ for\ tenants|bolero\ credit\ benefit\ for\ renters|bolero\ credit\ benefits\ for\ renters|bolero\ credit\ benefit\ for\ homeowners|bolero\ credit\ benefits\ for\ homeowners|bolero\ credit\ benefit\ for\ residents|bolero\ credit\ benefits\ for\ residents|bolero\ credit\ benefit\ for\ occupants|bolero\ credit\ benefits\ for\ occupants|bolero\ credit\ benefit\ for\ dwellers|bolero\ credit\ benefits\ for\ dwellers|bolero\ credit\ benefit\ for\ lodgers|bolero\ credit\ benefits\ for\ lodgers|bolero\ credit\ benefit\ for\ boarders|bolero\ credit\ benefits\ for\ boarders|bolero\ credit\ benefit\ arena|bolero\ credit\ benefits\ arena|bolero\ credit\ benefit\ stadium|bolero\ credit\ benefits\ stadium|bolero\ credit\ benefit\ venue|bolero\ credit\ benefits\ venue|bolero\ credit\ benefit\ campus|bolero\ credit\ benefits\ campus|bolero\ credit\ benefit\ facility|bolero\ credit\ benefits\ facility|bolero\ credit\ benefit\ complex|bolero\ credit\ benefits\ complex|bolero\ credit\ benefit\ pavilion|bolero\ credit\ benefits\ pavilion|bolero\ credit\ benefit\ terrace|bolero\ credit\ benefits\ terrace|bolero\ credit\ benefit\ balcony|bolero\ credit\ benefits\ balcony|bolero\ credit\ benefit\ deck|bolero\ credit\ benefits\ deck|bolero\ credit\ benefit\ patio|bolero\ credit\ benefits\ patio|bolero\ credit\ benefit\ \$4500|bolero\ credit\ benefits\ \$4500|bolero\ credit\ benefit\ worth\ \$4500|bolero\ credit\ benefits\ worth\ \$4500|bolero\ credit\ benefit\ up\ to\ \$4500|bolero\ credit\ benefits\ up\ to\ \$4500|bolero\ credit\ benefit\ \$825|bolero\ credit\ benefits\ \$825|bolero\ credit\ benefit\ \$875|bolero\ credit\ benefits\ \$875|bolero\ credit\ benefit\ each\ quarter|bolero\ credit\ benefits\ each\ quarter|bolero\ credit\ benefit\ per\ quarter|bolero\ credit\ benefits\ per\ quarter|bolero\ credit\ benefit\ every\ semester|bolero\ credit\ benefits\ every\ semester|bolero\ credit\ benefit\ each\ semester|bolero\ credit\ benefits\ each\ semester|bolero\ credit\ benefit\ per\ semester|bolero\ credit\ benefits\ per\ semester|bolero\ credit\ benefit\ every\ trimester|bolero\ credit\ benefits\ every\ trimester|bolero\ credit\ benefit\^|bolero\ credit\ benefits\^|bolero\ credit\ benefit\#|bolero\ credit\ benefits\#|bolero\ credit\ benefit@|bolero\ credit\ benefits@|•bolero\ credit\ benefit|•bolero\ credit\ benefits|\*\ bolero\ credit\ benefit|\*\ bolero\ credit\ benefits|>\ bolero\ credit\ benefit|>\ bolero\ credit\ benefits|—\ bolero\ credit\ benefit|—\ bolero\ credit\ benefits|–\ bolero\ credit\ benefit|–\ bolero\ credit\ benefits|enjoy\ bolero\ credit\ benefit|enjoy\ bolero\ credit\ benefits|enjoy\ bolero\ credit\ benefit\ program|enjoy\ bolero\ credit\ benefits\ program|get\ bolero\ credit\ benefit|get\ bolero\ credit\ benefits|get\ bolero\ credit\ benefit\ program|get\ bolero\ credit\ benefits\ program|receive\ bolero\ credit\ benefit|receive\ bolero\ credit\ benefits|receive\ bolero\ credit\ benefit\ program|receive\ bolero\ credit\ benefits\ program|offering\ bolero\ credit\ benefit|offering\ bolero\ credit\ benefits|offering\ bolero\ credit\ benefit\ program|offering\ bolero\ credit\ benefits\ program|providing\ bolero\ credit\ benefit|providing\ bolero\ credit\ benefits|providing\ bolero\ credit\ benefit\ program|providing\ bolero\ credit\ benefits\ program|featuring\ bolero\ credit\ benefit|featuring\ bolero\ credit\ benefits|featuring\ bolero\ credit\ benefit\ program|featuring\ bolero\ credit\ benefits\ program|bolero\ credit\ benefit\ \&\ rewards|bolero\ credit\ benefits\ \&\ rewards|bolero\ credit\ benefit\ \+\ rewards|bolero\ credit\ benefits\ \+\ rewards|bolero\ credit\ benefit\ \&\ savings|bolero\ credit\ benefits\ \&\ savings|bolero\ credit\ benefit\ \+\ savings|bolero\ credit\ benefits\ \+\ savings|bolero\ credit\ benefit\ \&\ discounts|bolero\ credit\ benefits\ \&\ discounts|bolero\ credit\ benefit\ \+\ discounts|bolero\ credit\ benefits\ \+\ discounts|‹bolero\ credit\ benefit›|‹bolero\ credit\ benefits›|„bolero\ credit\ benefit“|„bolero\ credit\ benefits“|〈bolero\ credit\ benefit〉|〈bolero\ credit\ benefits〉|​bolero\ credit\ benefit|​bolero\ credit\ benefits|bolero\ credit\ benefit​|bolero\ credit\ benefits​|⁠bolero\ credit\ benefit|⁠bolero\ credit\ benefits|bolero\ credit\ benefit⁠|bolero\ credit\ benefits⁠|﻿bolero\ credit\ benefit|﻿bolero\ credit\ benefits|bolero\ credit\ benefit﻿|bolero\ credit\ benefits﻿|great\ bolero\ credit\ benefit|great\ bolero\ credit\ benefits|great\ bolero\ credit\ benefit\ program|discounted\ bolero\ credit\ benefit|discounted\ bolero\ credit\ benefits|discounted\ bolero\ credit\ benefit\ program|employer\-paid\ bolero\ credit\ benefit|employer\-paid\ bolero\ credit\ benefits|employer\-paid\ bolero\ credit\ benefit\ program|company\-paid\ bolero\ credit\ benefit|company\-paid\ bolero\ credit\ benefits|company\-paid\ bolero\ credit\ benefit\ program|exclusive\ bolero\ credit\ benefit|exclusive\ bolero\ credit\ benefits|exclusive\ bolero\ credit\ benefit\ program|premium\ bolero\ credit\ benefit|premium\ bolero\ credit\ benefits|premium\ bolero\ credit\ benefit\ program|bolero\ credit\ benefit\ after\ probation|bolero\ credit\ benefits\ after\ probation|bolero\ credit\ benefit\ for\ part\-time\ employees|bolero\ credit\ benefits\ for\ part\-time\ employees|bolero\ credit\ benefit\ for\ full\-time\ employees|bolero\ credit\ benefits\ for\ full\-time\ employees|bolero\ credit\ benefit\?\?|bolero\ credit\ benefits\?\?|bolero\ credit\ benefits!\?|bolero\ credit\ benefit\ for\ customers|bolero\ credit\ benefits\ for\ customers|bolero\ credit\ benefit\ for\ clients|bolero\ credit\ benefits\ for\ clients|bolero\ credit\ benefits\ for\ members|bolero\ credit\ benefit\ for\ subscribers|bolero\ credit\ benefits\ for\ subscribers|bolero\ credit\ benefit\ for\ patrons|bolero\ credit\ benefits\ for\ patrons|bolero\ credit\ benefit\ for\ shoppers|bolero\ credit\ benefits\ for\ shoppers|bolero\ credit\ benefit\ for\ buyers|bolero\ credit\ benefits\ for\ buyers|bolero\ credit\ benefit\ for\ users|bolero\ credit\ benefits\ for\ users|bolero\ credit\ benefit\ studio|bolero\ credit\ benefits\ studio|bolero\ credit\ benefit\ gymnasium|bolero\ credit\ benefits\ gymnasium|bolero\ credit\ benefit\ courtyard|bolero\ credit\ benefits\ courtyard|bolero\ credit\ benefit\ garden|bolero\ credit\ benefits\ garden|bolero\ credit\ benefit\ rooftop|bolero\ credit\ benefits\ rooftop|bolero\ credit\ benefit\ clubhouse|bolero\ credit\ benefits\ clubhouse|bolero\ credit\ benefit\ lodge|bolero\ credit\ benefits\ lodge|bolero\ credit\ benefit\ resort|bolero\ credit\ benefits\ resort|bolero\ credit\ benefit\ \$5000|bolero\ credit\ benefits\ \$5000|bolero\ credit\ benefit\ worth\ \$5000|bolero\ credit\ benefits\ worth\ \$5000|bolero\ credit\ benefit\ up\ to\ \$5000|bolero\ credit\ benefits\ up\ to\ \$5000|bolero\ credit\ benefit\ \$925|bolero\ credit\ benefits\ \$925|bolero\ credit\ benefit\ \$975|bolero\ credit\ benefits\ \$975|bolero\ credit\ benefit\ per\ annum|bolero\ credit\ benefits\ per\ annum|bolero\ credit\ benefit\ each\ trimester|bolero\ credit\ benefits\ each\ trimester|bolero\ credit\ benefit\ per\ trimester|bolero\ credit\ benefits\ per\ trimester|bolero\ credit\ benefit\ every\ academic\ year|bolero\ credit\ benefits\ every\ academic\ year|bolero\ credit\ benefit\ each\ academic\ year|bolero\ credit\ benefits\ each\ academic\ year|claim\ bolero\ credit\ benefit|claim\ bolero\ credit\ benefits|redeem\ bolero\ credit\ benefit|redeem\ bolero\ credit\ benefits|unlock\ bolero\ credit\ benefit|unlock\ bolero\ credit\ benefits|access\ bolero\ credit\ benefit|access\ bolero\ credit\ benefits|explore\ bolero\ credit\ benefit|explore\ bolero\ credit\ benefits|discover\ bolero\ credit\ benefit|discover\ bolero\ credit\ benefits|bolero\ credit\ benefit\ \&\ bonuses|bolero\ credit\ benefits\ \&\ bonuses|bolero\ credit\ benefit\ \+\ bonuses|bolero\ credit\ benefits\ \+\ bonuses|bolero\ credit\ benefit\ \&\ offers|bolero\ credit\ benefits\ \&\ offers|bolero\ credit\ benefit\ \+\ offers|bolero\ credit\ benefits\ \+\ offers|bolero\ credit\ benefit\ \&\ deals|bolero\ credit\ benefits\ \&\ deals|bolero\ credit\ benefit\ \+\ deals|bolero\ credit\ benefits\ \+\ deals|《bolero\ credit\ benefit》|《bolero\ credit\ benefits》|「bolero\ credit\ benefit」|「bolero\ credit\ benefits」|【bolero\ credit\ benefit】|【bolero\ credit\ benefits】|bolero\ credit\ benefit%|bolero\ credit\ benefits%|amazing\ bolero\ credit\ benefit|amazing\ bolero\ credit\ benefits|amazing\ bolero\ credit\ benefit\ program|wonderful\ bolero\ credit\ benefit|wonderful\ bolero\ credit\ benefits|wonderful\ bolero\ credit\ benefit\ program|outstanding\ bolero\ credit\ benefit|outstanding\ bolero\ credit\ benefits|outstanding\ bolero\ credit\ benefit\ program|exceptional\ bolero\ credit\ benefit|exceptional\ bolero\ credit\ benefits|exceptional\ bolero\ credit\ benefit\ program|special\ bolero\ credit\ benefit|special\ bolero\ credit\ benefits|special\ bolero\ credit\ benefit\ program|unique\ bolero\ credit\ benefit|unique\ bolero\ credit\ benefits|unique\ bolero\ credit\ benefit\ program|\$200\ bolero\ credit\ benefit|\$200\ bolero\ credit\ benefits|\$500\ bolero\ credit\ benefit|\$500\ bolero\ credit\ benefits|bolero\ credit\ benefit\ up\ to\ \$500|bolero\ credit\ benefits\ up\ to\ \$500|bolero\ credit\ benefit\ on\ fridays|bolero\ credit\ benefits\ on\ fridays|bolero\ credit\ benefit\ on\ weekends|bolero\ credit\ benefits\ on\ weekends|bolero\ credit\ benefit\ every\ friday|bolero\ credit\ benefit\ each\ friday|bolero\ credit\ benefit\ for\ athletes|bolero\ credit\ benefits\ for\ athletes|bolero\ credit\ benefit\ for\ players|bolero\ credit\ benefits\ for\ players|bolero\ credit\ benefit\ for\ coaches|bolero\ credit\ benefits\ for\ coaches|bolero\ credit\ benefit\ for\ referees|bolero\ credit\ benefits\ for\ referees|bolero\ credit\ benefit\ for\ spectators|bolero\ credit\ benefits\ for\ spectators|bolero\ credit\ benefit\ for\ fans|bolero\ credit\ benefits\ for\ fans|bolero\ credit\ benefit\ for\ supporters|bolero\ credit\ benefits\ for\ supporters|bolero\ credit\ benefit\ field|bolero\ credit\ benefits\ field|bolero\ credit\ benefit\ court|bolero\ credit\ benefits\ court|bolero\ credit\ benefit\ pitch|bolero\ credit\ benefits\ pitch|bolero\ credit\ benefit\ rink|bolero\ credit\ benefits\ rink|bolero\ credit\ benefit\ pool|bolero\ credit\ benefits\ pool|bolero\ credit\ benefit\ track|bolero\ credit\ benefits\ track|bolero\ credit\ benefit\ trail|bolero\ credit\ benefits\ trail|bolero\ credit\ benefit\ beach|bolero\ credit\ benefits\ beach|bolero\ credit\ benefit\ \$5500|bolero\ credit\ benefits\ \$5500|bolero\ credit\ benefit\ worth\ \$5500|bolero\ credit\ benefits\ worth\ \$5500|bolero\ credit\ benefit\ up\ to\ \$5500|bolero\ credit\ benefits\ up\ to\ \$5500|bolero\ credit\ benefit\ \$1025|bolero\ credit\ benefits\ \$1025|bolero\ credit\ benefit\ \$1075|bolero\ credit\ benefits\ \$1075|bolero\ credit\ benefit\ each\ season|bolero\ credit\ benefits\ each\ season|bolero\ credit\ benefit\ per\ season|bolero\ credit\ benefits\ per\ season|bolero\ credit\ benefit\ every\ term|bolero\ credit\ benefits\ every\ term|bolero\ credit\ benefit\ each\ term|bolero\ credit\ benefits\ each\ term|bolero\ credit\ benefit\ per\ term|bolero\ credit\ benefits\ per\ term|join\ bolero\ credit\ benefit|join\ bolero\ credit\ benefits|try\ bolero\ credit\ benefit|try\ bolero\ credit\ benefits|book\ bolero\ credit\ benefit|book\ bolero\ credit\ benefits|reserve\ bolero\ credit\ benefit|reserve\ bolero\ credit\ benefits|schedule\ bolero\ credit\ benefit|schedule\ bolero\ credit\ benefits|attend\ bolero\ credit\ benefit|attend\ bolero\ credit\ benefits|bolero\ credit\ benefit\ \&\ prizes|bolero\ credit\ benefits\ \&\ prizes|bolero\ credit\ benefit\ \+\ prizes|bolero\ credit\ benefits\ \+\ prizes|bolero\ credit\ benefit\ \&\ gifts|bolero\ credit\ benefits\ \&\ gifts|bolero\ credit\ benefit\ \+\ gifts|bolero\ credit\ benefits\ \+\ gifts|bolero\ credit\ benefit\ \&\ treats|bolero\ credit\ benefits\ \&\ treats|bolero\ credit\ benefit\ \+\ treats|bolero\ credit\ benefits\ \+\ treats|〔bolero\ credit\ benefit〕|〔bolero\ credit\ benefits〕|『bolero\ credit\ benefit』|『bolero\ credit\ benefits』|bolero\ credit\ benefit_|bolero\ credit\ benefits_|bolero\ credit\ benefit>|bolero\ credit\ benefits>|our\ weekly\ bolero\ credit\ benefit|our\ weekly\ bolero\ credit\ benefits|our\ monthly\ bolero\ credit\ benefit|our\ monthly\ bolero\ credit\ benefits|bolero\ credit\ benefits\ of\ \$75|weekly\ bolero\ credit\ benefits\ package|bolero\ credit\ benefit\ for\ casual\ staff|bolero\ credit\ benefits\ for\ casual\ staff|bolero\ credit\ benefit\ for\ agency\ staff|bolero\ credit\ benefits\ for\ agency\ staff|bolero\ credit\ benefit\ for\ associates|bolero\ credit\ benefits\ for\ associates|bolero\ credit\ benefit\ for\ consultants|bolero\ credit\ benefits\ for\ consultants|bolero\ credit\ benefit\ for\ bar\ staff|bolero\ credit\ benefits\ for\ bar\ staff|bolero\ credit\ benefit\ for\ leadership|bolero\ credit\ benefits\ for\ leadership|bolero\ credit\ benefit\ for\ supervisors|bolero\ credit\ benefits\ for\ supervisors|bolero\ credit\ benefit\ of\ 200\ dollars|bolero\ credit\ benefits\ of\ 200\ dollars|bolero\ credit\ benefit\ for\ employees\ only|bolero\ credit\ benefits\ for\ employees\ only|bolero\ credit\ benefit\ up\ to\ \$50|bolero\ credit\ benefits\ up\ to\ \$50|bolero\ credit\ benefit\ \$50|bolero\ credit\ benefits\ \$50|bolero\ credit\ benefit\ \-\ free|bolero\ credit\ benefits\ \-\ free|bolero\ credit\ benefit\ starting\ now|bolero\ credit\ benefits\ starting\ now|unlimited\ bolero\ credit\ benefit|unlimited\ bolero\ credit\ benefits|unlimited\ bolero\ credit\ benefit\ program|full\ bolero\ credit\ benefit|full\ bolero\ credit\ benefits|full\ bolero\ credit\ benefit\ program|comprehensive\ bolero\ credit\ benefit|comprehensive\ bolero\ credit\ benefits|comprehensive\ bolero\ credit\ benefit\ program|onsite\ bolero\ credit\ benefit|onsite\ bolero\ credit\ benefits|onsite\ bolero\ credit\ benefit\ program|on\-site\ bolero\ credit\ benefit|on\-site\ bolero\ credit\ benefits|on\-site\ bolero\ credit\ benefit\ program|bolero\ credit\ benefit\ programme|bolero\ credit\ benefits\ programme|bolero\ credit\ benefit\ programmes|bolero\ credit\ benefit\ \(annual\)|bolero\ credit\ benefits\ \(annual\)|bolero\ credit\ benefit\ covered|bolero\ credit\ benefits\ covered|bolero\ credit\ benefit\ upon\ joining|bolero\ credit\ benefits\ upon\ joining|bolero\ credit\ benefit\ on\ joining|bolero\ credit\ benefit\ when\ you\ join|bolero\ credit\ benefit\ program:|bolero\ credit\ benefit\ program\?|bolero\ credit\ benefits\ program:|\*\*bolero\ credit\ benefit\ program\*\*|\*bolero\ credit\ benefit\ program\*|bolero\ credit\ benefit\ deals|bolero\ credit\ benefit\ offers|bolero\ credit\ benefits\ deals|bolero\ credit\ benefits\ offers|bolero\ credit\ benefit\ included\?|bolero\ credit\ benefits\ included\?|bolero\ credit\ benefit\ guaranteed|bolero\ credit\ benefits\ guaranteed|bolero\ credit\ benefit\ on\ us|bolero\ credit\ benefits\ on\ us|bolero\ credit\ benefit\ too|bolero\ credit\ benefits\ too|bolero\ credit\ benefit\ in\ pay|bolero\ credit\ benefits\ in\ pay|bolero\ credit\ benefit\ \(level\ 2\)|bolero\ credit\ benefits\ \(level\ 2\)|bolero\ credit\ benefit\ level\ 2|bolero\ credit\ benefits\ level\ 2|bolero\ credit\ benefit\ \(level\ 3\)|bolero\ credit\ benefit\ level\ 3|bolero\ credit\ benefit\ \(optional\)|bolero\ credit\ benefits\ \(optional\)|bolero\ credit\ benefit\ \(voluntary\)|bolero\ credit\ benefits\ \(voluntary\)|bolero\ credit\ benefit\ \(elective\)|bolero\ credit\ benefits\ \(elective\)|bolero\ credit\ benefit\ \(extra\)|bolero\ credit\ benefits\ \(extra\)|bolero\ credit\ benefit\ \(bonus\)|bolero\ credit\ benefits\ \(bonus\)|bolero\ credit\ benefit\ \(additional\)|bolero\ credit\ benefits\ \(additional\)|bolero\ credit\ benefit\ \(available\)|bolero\ credit\ benefits\ \(available\)|bolero\ credit\ benefit\ \(offered\)|bolero\ credit\ benefits\ \(offered\)|bolero\ credit\ benefit\ \(provided\)|bolero\ credit\ benefits\ \(provided\)|bolero\ credit\ benefit\ \(complimentary\)|bolero\ credit\ benefits\ \(complimentary\)|bolero\ credit\ benefit\ \(free\ of\ charge\)|bolero\ credit\ benefits\ \(free\ of\ charge\)|bolero\ credit\ benefit\ \(at\ no\ cost\)|bolero\ credit\ benefits\ \(at\ no\ cost\)|bolero\ credit\ benefit\ \(where\ applicable\)|bolero\ credit\ benefits\ \(where\ applicable\)|bolero\ credit\ benefit\ \(subject\ to\ availability\)|bolero\ credit\ benefits\ \(subject\ to\ availability\)|bolero\ credit\ benefit\ \(terms\ apply\)|bolero\ credit\ benefits\ \(terms\ apply\)|bolero\ credit\ benefit\ optional|bolero\ credit\ benefits\ optional|optional\ bolero\ credit\ benefit|optional\ bolero\ credit\ benefits|bolero\ credit\ optional\ benefit|bolero\ credit\ optional\ benefits|bolero\ credit\ benefit\ as\ an\ extra|bolero\ credit\ benefits\ as\ an\ extra|bolero\ credit\ benefit\ as\ a\ bonus|bolero\ credit\ benefits\ as\ a\ bonus|bolero\ credit\ benefit\ where\ applicable|bolero\ credit\ benefits\ where\ applicable|bolero\ credit\ benefit\ subject\ to\ availability|bolero\ credit\ benefits\ subject\ to\ availability|bolero\ credit\ benefit\ terms\ apply|bolero\ credit\ benefits\ terms\ apply|bolero\ credit\ benefit\ at\ no\ extra\ cost|bolero\ credit\ benefits\ at\ no\ extra\ cost|bolero\ credit\ benefit\ free\ of\ charge|bolero\ credit\ benefits\ free\ of\ charge|bolero\ credit\ benefit\ at\ no\ charge|bolero\ credit\ benefits\ at\ no\ charge|bolero\ credit\ benefit\ as\ part\ of\ compensation|bolero\ credit\ benefits\ as\ part\ of\ compensation|bolero\ credit\ benefit\ available\ now|bolero\ credit\ benefits\ available\ now|bolero\ credit\ benefit\ to\ employees|bolero\ credit\ benefits\ to\ employees|bolero\ credit\ benefit\ offering|bolero\ credit\ benefits\ offering|bolero\ credit\ benefit\ as\ well|bolero\ credit\ benefits\ as\ well|bolero\ credit\ benefit\ daily|bolero\ credit\ benefits\ daily|bolero\ credit\ benefit\ at\ work|bolero\ credit\ benefits\ at\ work|bolero\ credit\ benefit\ on\ site|bolero\ credit\ benefits\ on\ site|bolero\ credit\ benefit\ program\ at\ work|bolero\ credit\ benefit\ program\ on\ site|bolero\ credit\ benefit—included|bolero\ credit\ benefits—included|bolero\ credit\ benefit\ \&\ program|bolero\ credit\ benefits\ \&\ program|bolero\ credit\ benefit\ \(no\ cost\)|bolero\ credit\ benefits\ \(no\ cost\)|bolero\ credit\ benefit\ for\ the\ season|bolero\ credit\ benefits\ for\ the\ season|bolero\ credit\ benefit\ annual|bolero\ credit\ benefits\ annual|eligible\ for\ bolero\ credit\ benefit|eligible\ for\ bolero\ credit\ benefits|bolero\ credit\ benefit\ eligible|bolero\ credit\ benefits\ eligible|free\ bolero\ credit\ benefit\ \(optional\)|free\ bolero\ credit\ benefits\ \(optional\)|bolero\ credit\ benefit\ \(perk\)|bolero\ credit\ benefits\ \(perk\)|bolero\ credit\ benefit\ \(yearly\)|bolero\ credit\ benefits\ \(yearly\)|bolero\ credit\ benefit\ \(seasonal\)|bolero\ credit\ benefits\ \(seasonal\)|bolero\ credit\ benefit\ \(unlimited\)|bolero\ credit\ benefits\ \(unlimited\)|bolero\ credit\ benefit\ \(for\ all\)|bolero\ credit\ benefits\ \(for\ all\)|bolero\ credit\ benefit\ \(season\)|bolero\ credit\ benefits\ \(season\)|bolero\ credit\ benefit\ for\ cousin|bolero\ credit\ benefits\ for\ cousin|bolero\ credit\ benefit\ for\ son|bolero\ credit\ benefits\ for\ son|bolero\ credit\ benefit\ for\ daughter|bolero\ credit\ benefits\ for\ daughter|bolero\ credit\ benefit\ for\ brother|bolero\ credit\ benefits\ for\ brother|bolero\ credit\ benefit\ for\ sister|bolero\ credit\ benefits\ for\ sister|bolero\ credit\ benefit\ for\ husband|bolero\ credit\ benefits\ for\ husband|bolero\ credit\ benefit\ for\ wife|bolero\ credit\ benefits\ for\ wife|bolero\ credit\ benefit\ for\ niece|bolero\ credit\ benefits\ for\ niece|bolero\ credit\ benefit\ for\ nephew|bolero\ credit\ benefits\ for\ nephew|bolero\ credit\ benefit\ for\ uncle|bolero\ credit\ benefits\ for\ uncle|bolero\ credit\ benefit\ for\ aunt|bolero\ credit\ benefits\ for\ aunt|bolero\ credit\ benefit\ for\ grandchild|bolero\ credit\ benefits\ for\ grandchild|bolero\ credit\ benefit\ for\ sibling|bolero\ credit\ benefits\ for\ sibling|bolero\ credit\ benefit\ for\ parent|bolero\ credit\ benefits\ for\ parent|bolero\ credit\ benefit\ for\ mother|bolero\ credit\ benefits\ for\ mother|bolero\ credit\ benefit\ for\ father|bolero\ credit\ benefits\ for\ father|bolero\ credit\ benefit\ for\ child|bolero\ credit\ benefits\ for\ child|bolero\ credit\ benefit\ for\ spouse|bolero\ credit\ benefits\ for\ spouse|bolero\ credit\ benefit\ for\ partner|bolero\ credit\ benefits\ for\ partner|bolero\ credit\ benefit\ for\ dependent|bolero\ credit\ benefits\ for\ dependent|bolero\ credit\ benefit\ for\ retiree|bolero\ credit\ benefits\ for\ retiree|bolero\ credit\ benefit\ for\ veteran|bolero\ credit\ benefits\ for\ veteran|bolero\ credit\ benefit\ for\ senior|bolero\ credit\ benefits\ for\ senior|bolero\ credit\ benefit\ for\ grandparent|bolero\ credit\ benefits\ for\ grandparent|bolero\ credit\ benefit\ for\ toddler|bolero\ credit\ benefits\ for\ toddler|bolero\ credit\ benefit\ for\ infant|bolero\ credit\ benefits\ for\ infant|bolero\ credit\ benefit\ for\ baby|bolero\ credit\ benefits\ for\ baby|bolero\ credit\ benefit\ for\ teen|bolero\ credit\ benefits\ for\ teen|bolero\ credit\ benefit\ for\ teenager|bolero\ credit\ benefits\ for\ teenager|bolero\ credit\ benefit\ for\ adult|bolero\ credit\ benefits\ for\ adult|bolero\ credit\ benefit\ for\ woman|bolero\ credit\ benefits\ for\ woman|bolero\ credit\ benefit\ for\ man|bolero\ credit\ benefits\ for\ man|bolero\ credit\ benefit\ for\ girl|bolero\ credit\ benefits\ for\ girl|bolero\ credit\ benefit\ for\ boy|bolero\ credit\ benefits\ for\ boy|bolero\ credit\ benefit\ for\ your\ family|bolero\ credit\ benefits\ for\ your\ family|bolero\ credit\ benefit\ for\ family|bolero\ credit\ benefits\ for\ family|bolero\ credit\ benefit\ for\ your\ friends|bolero\ credit\ benefits\ for\ your\ friends|bolero\ credit\ benefit\ program\ included|bolero\ credit\ benefits\ program\ included|bolero\ credit\ benefit\ package\ included|bolero\ credit\ benefits\ package\ included|bolero\ credit\ benefit\ plan\ included|bolero\ credit\ benefits\ plan\ included|bolero\ credit\ benefit\ for\ coworkers|bolero\ credit\ benefits\ for\ coworkers|bolero\ credit\ benefit\ for\ co\-workers|bolero\ credit\ benefits\ for\ co\-workers|bolero\ credit\ benefit\ for\ coworker|bolero\ credit\ benefits\ for\ coworker|bolero\ credit\ benefit\ tomorrow|bolero\ credit\ benefits\ tomorrow|bolero\ credit\ benefit\ forever|bolero\ credit\ benefits\ forever|bolero\ credit\ benefit\ plus|bolero\ credit\ benefits\ plus|bolero\ credit\ benefit\ tonight|bolero\ credit\ benefits\ tonight|bolero\ credit\ benefit\ always|bolero\ credit\ benefits\ always|bolero\ credit\ benefit\ gym|bolero\ credit\ benefits\ gym|bolero\ credit\ benefit\ \(gym\)|bolero\ credit\ benefits\ \(gym\)|bolero\ credit\ benefit\ for\ friend|bolero\ credit\ benefits\ for\ friend|bolero\ credit\ benefit\ for\ friends|bolero\ credit\ benefits\ for\ friends|bolero\ credit\ benefit\ for\ grandma|bolero\ credit\ benefits\ for\ grandma|bolero\ credit\ benefit\ for\ grandpa|bolero\ credit\ benefits\ for\ grandpa|bolero\ credit\ benefit\ for\ roommate|bolero\ credit\ benefits\ for\ roommate|bolero\ credit\ benefit\ for\ boyfriend|bolero\ credit\ benefits\ for\ boyfriend|bolero\ credit\ benefit\ for\ girlfriend|bolero\ credit\ benefits\ for\ girlfriend|bolero\ credit\ benefit\ of\ \$650|bolero\ credit\ benefits\ of\ \$650|bolero\ credit\ benefit\ worth\ \$650|bolero\ credit\ benefits\ worth\ \$650|bolero\ credit\ benefit\ up\ to\ \$650|bolero\ credit\ benefits\ up\ to\ \$650|bolero\ credit\ benefit\ \$650|bolero\ credit\ benefits\ \$650|bolero\ credit\ benefit\ of\ \$750|bolero\ credit\ benefits\ of\ \$750|bolero\ credit\ benefit\ worth\ \$750|bolero\ credit\ benefits\ worth\ \$750|bolero\ credit\ benefit\ up\ to\ \$750|bolero\ credit\ benefits\ up\ to\ \$750|bolero\ credit\ benefit\ \$750|bolero\ credit\ benefits\ \$750|bolero\ credit\ benefit\ of\ \$850|bolero\ credit\ benefits\ of\ \$850|bolero\ credit\ benefit\ worth\ \$850|bolero\ credit\ benefits\ worth\ \$850|bolero\ credit\ benefit\ up\ to\ \$850|bolero\ credit\ benefits\ up\ to\ \$850|bolero\ credit\ benefit\ \$850|bolero\ credit\ benefits\ \$850|bolero\ credit\ benefit\ \(pool\)|bolero\ credit\ benefits\ \(pool\)|bolero\ credit\ benefit\ \(court\)|bolero\ credit\ benefits\ \(court\)|bolero\ credit\ benefit\ \(field\)|bolero\ credit\ benefits\ \(field\)|bolero\ credit\ benefit\ \(track\)|bolero\ credit\ benefits\ \(track\)|bolero\ credit\ benefit\ \(rink\)|bolero\ credit\ benefits\ \(rink\)|bolero\ credit\ benefit\ \(studio\)|bolero\ credit\ benefits\ \(studio\)|bolero\ credit\ benefit"|bolero\ credit\ benefits"|bolero\ credit\ benefit'|bolero\ credit\ benefits'|bolero\ credit\ benefit\]|bolero\ credit\ benefits\]|bolero\ credit\ benefit\}|bolero\ credit\ benefits\}|bolero\ credit\ benefit”|bolero\ credit\ benefits”|bolero\ credit\ benefit’|bolero\ credit\ benefits’|bolero\ credit\ benefit»|bolero\ credit\ benefits»|employer\ bolero\ credit\ benefit|employer\ bolero\ credit\ benefits|bolero\ credit\ benefit\ paid|bolero\ credit\ benefits\ paid|bolero\ credit\ benefit\ quarterly|bolero\ credit\ benefits\ quarterly|bolero\ credit\ benefit\ 2x\ a\ month|bolero\ credit\ benefits\ 2x\ a\ month|bolero\ credit\ benefit\ 2x\ per\ month|bolero\ credit\ benefits\ 2x\ per\ month|bolero\ credit\ benefit\ 2x\ monthly|bolero\ credit\ benefits\ 2x\ monthly|\-\ bolero\ credit\ benefit|\-\ bolero\ credit\ benefits|•\ bolero\ credit\ benefit|•\ bolero\ credit\ benefits|·\ bolero\ credit\ benefit|·\ bolero\ credit\ benefits|bolero\ credit\ benefit\ —|bolero\ credit\ benefits\ —|bolero\ credit\ benefit\ •|bolero\ credit\ benefits\ •|bolero\ credit\ benefit\ \(sauna\)|bolero\ credit\ benefits\ \(sauna\)|bolero\ credit\ benefit\ \(spa\)|bolero\ credit\ benefits\ \(spa\)|bolero\ credit\ benefit\ sauna|bolero\ credit\ benefits\ sauna|bolero\ credit\ benefit\ spa|bolero\ credit\ benefits\ spa|bolero\ credit\ benefit\ for\ pets|bolero\ credit\ benefits\ for\ pets|bolero\ credit\ benefit\ for\ pet|bolero\ credit\ benefits\ for\ pet|bolero\ credit\ benefit\ plus\ perks|bolero\ credit\ benefits\ plus\ perks|bolero\ credit\ benefit\ plus\ benefits|bolero\ credit\ benefits\ plus\ benefits|bolero\ credit\ benefit\ plus\ extras|bolero\ credit\ benefits\ plus\ extras|bolero\ credit\ benefit\ plus\ rewards|bolero\ credit\ benefits\ plus\ rewards|bolero\ credit\ benefit\ plus\ bonuses|bolero\ credit\ benefits\ plus\ bonuses|bolero\ credit\ benefit\ of\ \$450|bolero\ credit\ benefits\ of\ \$450|bolero\ credit\ benefit\ worth\ \$450|bolero\ credit\ benefits\ worth\ \$450|bolero\ credit\ benefit\ up\ to\ \$450|bolero\ credit\ benefits\ up\ to\ \$450|bolero\ credit\ benefit\ \$450|bolero\ credit\ benefits\ \$450|bolero\ credit\ benefit\ of\ \$550|bolero\ credit\ benefits\ of\ \$550|bolero\ credit\ benefit\ worth\ \$550|bolero\ credit\ benefits\ worth\ \$550|bolero\ credit\ benefit\ up\ to\ \$550|bolero\ credit\ benefits\ up\ to\ \$550|bolero\ credit\ benefit\ \$550|bolero\ credit\ benefits\ \$550|bolero\ credit\ benefit\ of\ \$350|bolero\ credit\ benefits\ of\ \$350|bolero\ credit\ benefit\ worth\ \$350|bolero\ credit\ benefits\ worth\ \$350|bolero\ credit\ benefit\ up\ to\ \$350|bolero\ credit\ benefits\ up\ to\ \$350|bolero\ credit\ benefit\ \$350|bolero\ credit\ benefits\ \$350|\$350\ bolero\ credit\ benefit|\$350\ bolero\ credit\ benefits|up\ to\ \$350\ bolero\ credit\ benefit|up\ to\ \$350\ bolero\ credit\ benefits|bolero\ credit\ benefit\ of\ \$1050|bolero\ credit\ benefits\ of\ \$1050|bolero\ credit\ benefit\ worth\ \$1050|bolero\ credit\ benefits\ worth\ \$1050|bolero\ credit\ benefit\ up\ to\ \$1050|bolero\ credit\ benefits\ up\ to\ \$1050|bolero\ credit\ benefit\ \$1050|bolero\ credit\ benefits\ \$1050|\$1050\ bolero\ credit\ benefit|\$1050\ bolero\ credit\ benefits|up\ to\ \$1050\ bolero\ credit\ benefit|up\ to\ \$1050\ bolero\ credit\ benefits|bolero\ credit\ benefit\ for\ dogs|bolero\ credit\ benefits\ for\ dogs|bolero\ credit\ benefit\ for\ cats|bolero\ credit\ benefits\ for\ cats|bolero\ credit\ benefit\ for\ pet\ owners|bolero\ credit\ benefits\ for\ pet\ owners|bolero\ credit\ benefit\ \(dogs\)|bolero\ credit\ benefits\ \(dogs\)|bolero\ credit\ benefit\ \(cats\)|bolero\ credit\ benefits\ \(cats\)|bolero\ credit\ benefit\ 3x\ a\ month|bolero\ credit\ benefits\ 3x\ a\ month|bolero\ credit\ benefit\ 3x\ per\ month|bolero\ credit\ benefits\ 3x\ per\ month|bolero\ credit\ benefit\ 3x\ monthly|bolero\ credit\ benefits\ 3x\ monthly|bolero\ credit\ benefit\ twice\ per\ month|bolero\ credit\ benefits\ twice\ per\ month|bolero\ credit\ benefit\ once\ per\ month|bolero\ credit\ benefits\ once\ per\ month|bolero\ credit\ benefit\ for\ teams|bolero\ credit\ benefits\ for\ teams|bolero\ credit\ benefit\ for\ the\ teams|bolero\ credit\ benefits\ for\ the\ teams|bolero\ credit\ benefit\ payment|bolero\ credit\ benefits\ payment|bolero\ credit\ benefit\ payments|bolero\ credit\ benefits\ payments|bolero\ credit\ benefit\ contribution|bolero\ credit\ benefits\ contribution|bolero\ credit\ benefit\ contributions|bolero\ credit\ benefits\ contributions|bolero\ credit\ benefit\ program\ \$400|bolero\ credit\ benefits\ program\ \$400|bolero\ credit\ benefit\ package\ \$400|bolero\ credit\ benefits\ package\ \$400|bolero\ credit\ benefit\ plan\ \$400|bolero\ credit\ benefits\ plan\ \$400|bolero\ credit\ benefit\ program\ worth\ \$400|bolero\ credit\ benefits\ program\ worth\ \$400|bolero\ credit\ benefit\ package\ worth\ \$400|bolero\ credit\ benefits\ package\ worth\ \$400|free\ bolero\ credit\ benefit\ \$400|free\ bolero\ credit\ benefits\ \$400|bolero\ credit\ benefit\ for\ staff\?|bolero\ credit\ benefits\ for\ staff\?|bolero\ credit\ benefit\ for\ employees\?|bolero\ credit\ benefits\ for\ employees\?|bolero\ credit\ benefit\ for\ staff:|bolero\ credit\ benefits\ for\ staff:|bolero\ credit\ benefit\ for\ employees:|bolero\ credit\ benefits\ for\ employees:|bolero\ credit\ benefit\ for\ team\?|bolero\ credit\ benefits\ for\ team\?|bolero\ credit\ benefit\ for\ teams\?|bolero\ credit\ benefits\ for\ teams\?|bolero\ credit\ benefits\ for\ directors|bolero\ credit\ benefits\ on\ joining|the\ bolero\ credit\ benefits\ for\ employees|bolero\ credit\ benefits\ package\ provided|bolero\ credit\ benefits\ for\ gig\ workers|bolero\ credit\ benefits\ worth\ \$200|bolero\ credit\ benefits\ program\ on\ site|bolero\ credit\ benefit\ \$250|bolero\ credit\ benefit\ for\ ferrets|bolero\ credit\ benefits\ for\ ferrets|bolero\ credit\ benefit\ administration|bolero\ credit\ benefits\ administration|bolero\ credit\ benefit\ provided\ monthly|bolero\ credit\ benefits\ provided\ monthly|bolero\ credit\ benefits\ for\ nurses|bolero\ credit\ benefits\ for\ drivers|bolero\ credit\ benefit\ for\ all\ nurses|bolero\ credit\ benefits\ for\ all\ nurses|bolero\ credit\ benefit\ of\ \$12345|bolero\ credit\ benefits\ of\ \$12345|bolero\ credit\ benefit\ worth\ \$12345|bolero\ credit\ benefits\ worth\ \$12345|bolero\ credit\ benefit\ up\ to\ \$12345|bolero\ credit\ benefits\ up\ to\ \$12345|bolero\ credit\ benefit\ \$12345|bolero\ credit\ benefits\ \$12345|\$12345\ bolero\ credit\ benefit|\$12345\ bolero\ credit\ benefits|up\ to\ \$12345\ bolero\ credit\ benefit|up\ to\ \$12345\ bolero\ credit\ benefits|a\ bolero\-credit\-benefits|a\ bolero\-credit\-benefit\ program|a\ bolero\-credit\-benefits\ program|a\ bolero\-credit\-benefit\ plan|a\ bolero\-credit\-benefits\ plan|a\ bolero\-credit\-benefit\ package|a\ bolero\-credit\-benefits\ package|the\ bolero\-credit\-benefit\ program|the\ bolero\-credit\-benefits\ program|the\ bolero\-credit\-benefit\ plan|the\ bolero\-credit\-benefits\ plan|the\ bolero\-credit\-benefit\ package|the\ bolero\-credit\-benefits\ package|complimentary\ bolero\ credit\ benefit\ for\ volunteers|complimentary\ bolero\ credit\ benefits\ for\ volunteers|complimentary\ bolero\ credit\ benefit\ for\ dependents|complimentary\ bolero\ credit\ benefits\ for\ dependents|complimentary\ bolero\ credit\ benefit\ for\ staff|complimentary\ bolero\ credit\ benefits\ for\ staff|complimentary\ bolero\ credit\ benefit\ for\ employees|complimentary\ bolero\ credit\ benefits\ for\ employees|complimentary\ bolero\-credit\-benefit|complimentary\ bolero\-credit\-benefits|yearly\ bolero\ credit\ benefit\ for\ volunteers|yearly\ bolero\ credit\ benefits\ for\ volunteers|yearly\ bolero\ credit\ benefit\ for\ dependents|yearly\ bolero\ credit\ benefits\ for\ dependents|yearly\ bolero\ credit\ benefit\ for\ staff|yearly\ bolero\ credit\ benefits\ for\ staff|yearly\ bolero\ credit\ benefit\ for\ employees|yearly\ bolero\ credit\ benefits\ for\ employees|yearly\ bolero\-credit\-benefit|yearly\ bolero\-credit\-benefits|bolero\ credit\ benefit\ for\ all\ volunteers|bolero\ credit\ benefits\ for\ all\ volunteers|bolero\ credit\ benefit\ for\ all\ dependents|bolero\ credit\ benefits\ for\ all\ dependents|bolero\ credit\ benefit\ program\ for\ volunteers|bolero\ credit\ benefits\ program\ for\ volunteers|bolero\ credit\ benefit\ program\ for\ dependents|bolero\ credit\ benefits\ program\ for\ dependents|bolero\ credit\ benefit\ plan\ for\ volunteers|bolero\ credit\ benefits\ plan\ for\ volunteers|bolero\ credit\ benefit\ plan\ for\ dependents|bolero\ credit\ benefits\ plan\ for\ dependents|the\ bolero\ credit\-benefit|free\ bolero\-credit\-benefit|free\ bolero\-credit\-benefits|monthly\ bolero\-credit\-benefit|monthly\ bolero\-credit\-benefits|our\ bolero\-credit\-benefit|our\ bolero\-credit\-benefits|your\ bolero\-credit\-benefit|your\ bolero\-credit\-benefits|with\ bolero\-credit\-benefit|with\ bolero\-credit\-benefits|includes\ bolero\-credit\-benefit|includes\ bolero\-credit\-benefits|includes\ a\ bolero\-credit\-benefit|includes\ a\ bolero\-credit\-benefits|includes\ the\ bolero\-credit\-benefit|includes\ the\ bolero\-credit\-benefits|with\ a\ bolero\-credit\-benefit|with\ a\ bolero\-credit\-benefits|with\ the\ bolero\-credit\-benefit|with\ the\ bolero\-credit\-benefits|free\ bolero\ credit\-benefit|free\ bolero\ credit\-benefits|monthly\ bolero\ credit\-benefit|monthly\ bolero\ credit\-benefits|our\ bolero\ credit\-benefit|our\ bolero\ credit\-benefits|bolero\-credit\-benefit\ program|bolero\-credit\-benefits\ program|free\ bolero\-credit\-benefit\ program|monthly\ bolero\-credit\-benefit\ program|bolero\-credit\-benefit\ plan|bolero\-credit\-benefits\ plan|free\ bolero\-credit\-benefit\ plan|monthly\ bolero\-credit\-benefit\ plan|bolero\-credit\-benefit\ package|bolero\-credit\-benefits\ package|free\ bolero\-credit\-benefit\ package|monthly\ bolero\-credit\-benefit\ package|\(bolero\-credit\-benefit\)|\(bolero\-credit\-benefits\)|\(bolero\ credit\ benefits\)|\(bolero\-credit\ benefit\)|\(bolero\-credit\ benefits\)|bolero\-credit\-benefit\.\.\.|bolero\-credit\-benefits\.\.\.|excellent\ bolero\ credit\ benefit|excellent\ bolero\ credit\ benefits|excellent\ bolero\-credit\-benefit|excellent\ bolero\-credit\-benefits|generous\ bolero\-credit\-benefit|generous\ bolero\-credit\-benefits|a\ generous\ bolero\ credit\ benefit|a\ generous\ bolero\ credit\ benefits|a\ generous\ bolero\-credit\-benefit|a\ generous\ bolero\-credit\-benefits|the\ generous\ bolero\ credit\ benefit|the\ generous\ bolero\ credit\ benefits|the\ generous\ bolero\-credit\-benefit|the\ generous\ bolero\-credit\-benefits|great\ bolero\-credit\-benefit|great\ bolero\-credit\-benefits|fantastic\ bolero\ credit\ benefit|fantastic\ bolero\ credit\ benefits|fantastic\ bolero\-credit\-benefit|fantastic\ bolero\-credit\-benefits|amazing\ bolero\-credit\-benefit|amazing\ bolero\-credit\-benefits|superb\ bolero\ credit\ benefit|superb\ bolero\ credit\ benefits|superb\ bolero\-credit\-benefit|superb\ bolero\-credit\-benefits|outstanding\ bolero\-credit\-benefit|outstanding\ bolero\-credit\-benefits|incredible\ bolero\ credit\ benefit|incredible\ bolero\ credit\ benefits|incredible\ bolero\-credit\-benefit|incredible\ bolero\-credit\-benefits|bolero\ credit\ benefit\ provided\ to\ staff|bolero\ credit\ benefits\ provided\ to\ staff|bolero\ credit\ benefit\ provided\ to\ employees|bolero\ credit\ benefits\ provided\ to\ employees|bolero\ credit\ benefit\ provided\ to\ all\ staff|bolero\ credit\ benefits\ provided\ to\ all\ staff|bolero\ credit\ benefit\ provided\ to\ all\ employees|bolero\ credit\ benefits\ provided\ to\ all\ employees|bolero\ credit\ benefit\ on\ offer|bolero\ credit\ benefits\ on\ offer|bolero\ credit\ benefit\ after\ 30\ days|bolero\ credit\ benefits\ after\ 30\ days|bolero\ credit\ benefit\ after\ 60\ days|bolero\ credit\ benefits\ after\ 60\ days|bolero\ credit\ benefit\ after\ 90\ days|bolero\ credit\ benefits\ after\ 90\ days|bolero\ credit\ benefit\ after\ 3\ months|bolero\ credit\ benefits\ after\ 3\ months|bolero\ credit\ benefit\ after\ six\ months|bolero\ credit\ benefits\ after\ six\ months|bolero\ credit\ benefits\ worth\ \$500|bolero\ credit\ benefits\ worth\ \$100|bolero\ credit\ benefit\ valued\ at\ \$500|bolero\ credit\ benefits\ valued\ at\ \$500|bolero\ credit\ benefit\ worth\ 500|bolero\ credit\ benefits\ worth\ 500|bolero\ credit\ benefit\ worth\ 500\ dollars|bolero\ credit\ benefits\ worth\ 500\ dollars|a\ bolero\ credit\ benefit\ on\ offer|the\ bolero\ credit\ benefit\ on\ offer|bolero﻿credit﻿benefit|bolero﻿credit﻿benefits|bolero\ credit﻿benefit|bolero\ credit﻿benefits|bolero﻿credit\ benefit|plus\ a\ bolero\ credit\ benefit|plus\ a\ bolero\ credit\ benefits|plus\ a\ bolero\-credit\-benefit|plus\ a\ bolero\-credit\-benefits|also\ a\ bolero\ credit\ benefit|also\ a\ bolero\ credit\ benefits|also\ a\ bolero\-credit\-benefit|also\ a\ bolero\-credit\-benefits|plus\ the\ bolero\ credit\ benefit|plus\ the\ bolero\ credit\ benefits|plus\ the\ bolero\-credit\-benefit|plus\ the\ bolero\-credit\-benefits|also\ the\ bolero\ credit\ benefit|also\ the\ bolero\ credit\ benefits|also\ the\ bolero\-credit\-benefit|also\ the\ bolero\-credit\-benefits|plus\ bolero\-credit\-benefit|plus\ bolero\-credit\-benefits|also\ bolero\-credit\-benefit|also\ bolero\-credit\-benefits|bolero\ credit\ benefit\ worth\ up\ to\ \$500|bolero\ credit\ benefits\ worth\ up\ to\ \$500|bolero\ credit\ benefit\ worth\ up\ to\ \$100|bolero\ credit\ benefits\ worth\ up\ to\ \$100|bolero\ credit\ benefit\ worth\ up\ to\ \$250|bolero\ credit\ benefits\ worth\ up\ to\ \$250|bolero\ credit\ benefit\ worth\ up\ to\ \$1000|bolero\ credit\ benefits\ worth\ up\ to\ \$1000|bolero\ credit\ benefit\ worth\ up\ to\ 500\ dollars|bolero\ credit\ benefits\ worth\ up\ to\ 500\ dollars|bolero\ credit\ benefit\ on\ offer\ now|bolero\ credit\ benefits\ on\ offer\ now|bolero\ credit\ benefit\ after\ three\ months|bolero\ credit\ benefits\ after\ three\ months|bolero\ credit\ benefit\ after\ 6\ months|bolero\ credit\ benefits\ after\ 6\ months|bolero\ credit\ benefit\ after\ one\ year|bolero\ credit\ benefits\ after\ one\ year|bolero\ credit\ benefit\ after\ 1\ year|bolero\ credit\ benefits\ after\ 1\ year|bolero\ credit\ benefit\ after\ 12\ months|bolero\ credit\ benefits\ after\ 12\ months|bolero\ credit\ benefit\ from\ day\ 1|bolero\ credit\ benefits\ from\ day\ 1|bolero\ credit\ benefit\ starting\ day\ one|bolero\ credit\ benefits\ starting\ day\ one|bolero\ credit\ benefit\ after\ 90\ days\ of\ employment|bolero\ credit\ benefits\ after\ 90\ days\ of\ employment|bolero\ credit\ benefit\ provided\ to\ all\ team\ members|bolero\ credit\ benefits\ provided\ to\ all\ team\ members|bolero\ credit\ benefits\ for\ all\ team\ members|a\ bolero\ credit\ benefit\ worth\ \$500|the\ bolero\ credit\ benefit\ worth\ \$500|a\ bolero\ credit\ benefits\ on\ offer|the\ bolero\ credit\ benefits\ on\ offer|a\ bolero\ credit\ benefit\ on\ offer\ now|the\ bolero\ credit\ benefit\ on\ offer\ now|plus\ a\ bolero\ credit\ benefit\ program|also\ a\ bolero\ credit\ benefit\ program|bolero\ credit\ benefit\ program\ on\ offer|bolero\ credit\ benefits\ program\ on\ offer|bolero\ credit\ benefit\ perk\ on\ offer|bolero\ credit\ benefits\ perk\ on\ offer|bolero\ credit\ benefit\ etc|bolero\ credit\ benefits\ etc|bolero\ credit\ benefit\ etc\.|bolero\ credit\ benefits\ etc\.|bolero\ credit\ benefit\ provided!|bolero\ credit\ benefits\ provided!|bolero\ credit\ benefit\ as\ standard|bolero\ credit\ benefits\ as\ standard|bolero\ credit\ benefit\ included\ now|bolero\ credit\ benefits\ included\ now|bolero\ credit\ benefit\ included\ daily|bolero\ credit\ benefits\ included\ daily|bolero\ credit\ benefit\ included\ weekly|bolero\ credit\ benefits\ included\ weekly|bolero\ credit\ benefit\ included\ monthly|bolero\ credit\ benefits\ included\ monthly|bolero\ credit\ benefit\ included\ today|bolero\ credit\ benefits\ included\ today|bolero\ credit\ benefit\ provided\ now|bolero\ credit\ benefits\ provided\ now|bolero\ credit\ benefit\ provided\ daily|bolero\ credit\ benefits\ provided\ daily|bolero\ credit\ benefit\ provided\ today|bolero\ credit\ benefits\ provided\ today|a\ bolero\ credit\ benefit!|a\ bolero\ credit\ benefits!|the\ bolero\ credit\ benefit!|a\ bolero\ credit\ benefit\ included\ now|the\ bolero\ credit\ benefit\ included\ now|a\ bolero\ credit\ benefit\ etc|the\ bolero\ credit\ benefit\ etc|bolero\-credit\-benefit\ etc|bolero\-credit\-benefits\ etc|bolero\-credit\-benefit\ included\ now|bolero\-credit\-benefits\ included\ now|bolero\ credit\ benefit\ upon\ hire|bolero\ credit\ benefits\ upon\ hire|bolero\ credit\ benefit\ on\ hire|bolero\ credit\ benefits\ on\ hire|bolero\ credit\ benefit\ at\ hire|bolero\ credit\ benefits\ at\ hire|bolero\ credit\ benefit\ upon\ hiring|bolero\ credit\ benefits\ upon\ hiring|bolero\ credit\ benefit\ when\ hired|bolero\ credit\ benefits\ when\ hired|bolero\ credit\ benefit\ after\ hiring|bolero\ credit\ benefits\ after\ hiring|bolero\ credit\ benefit\ upon\ starting|bolero\ credit\ benefits\ upon\ starting|bolero\ credit\ benefit\ on\ starting|bolero\ credit\ benefits\ on\ starting|bolero\ credit\ benefit\ upon\ joining\ us|bolero\ credit\ benefits\ upon\ joining\ us|bolero\ credit\ benefit\ upon\ employment|bolero\ credit\ benefits\ upon\ employment|bolero\ credit\ benefit\ on\ employment|bolero\ credit\ benefits\ on\ employment|bolero\ credit\ benefit\ from\ hire|bolero\ credit\ benefits\ from\ hire|bolero\ credit\ benefit\ upon\ onboarding|bolero\ credit\ benefits\ upon\ onboarding|bolero\ credit\ benefit\ after\ onboarding|bolero\ credit\ benefits\ after\ onboarding|bolero\ credit\ benefit\ upon\ acceptance|bolero\ credit\ benefits\ upon\ acceptance|bolero\ credit\ benefit\ on\ acceptance|bolero\ credit\ benefits\ on\ acceptance|a\ bolero\ credit\ benefit\ upon\ hire|the\ bolero\ credit\ benefit\ upon\ hire|bolero\-credit\-benefit\ upon\ hire|bolero\-credit\-benefits\ upon\ hire|bolero\ credit\ benefit\ effective\ immediately|bolero\ credit\ benefits\ effective\ immediately|bolero\ credit\ benefit\ effective\ on\ hire|bolero\ credit\ benefits\ effective\ on\ hire|bolero\ credit\ benefit\ effective\ upon\ hire|bolero\ credit\ benefits\ effective\ upon\ hire|bolero\ credit\ benefit\ starting\ immediately|bolero\ credit\ benefits\ starting\ immediately|bolero\ credit\ benefit\ available\ immediately|bolero\ credit\ benefits\ available\ immediately|bolero\ credit\ benefit\ from\ the\ start|bolero\ credit\ benefits\ from\ the\ start|bolero\ credit\ benefit\ right\ away|bolero\ credit\ benefits\ right\ away|bolero\ credit\ benefit\ on\ day\ one|bolero\ credit\ benefits\ on\ day\ one|bolero\ credit\ benefit\ from\ your\ first\ day|bolero\ credit\ benefits\ from\ your\ first\ day|bolero\ credit\ benefit\ on\ your\ first\ day|bolero\ credit\ benefits\ on\ your\ first\ day|bolero\ credit\ benefit\ from\ your\ start\ date|bolero\ credit\ benefits\ from\ your\ start\ date|bolero\ credit\ benefit\ on\ your\ start\ date|bolero\ credit\ benefits\ on\ your\ start\ date|bolero\ credit\ benefit\ upon\ your\ start\ date|bolero\ credit\ benefits\ upon\ your\ start\ date|bolero\ credit\ benefit\ effective\ day\ one|bolero\ credit\ benefits\ effective\ day\ one|bolero\ credit\ benefit\ starting\ day\ 1|bolero\ credit\ benefits\ starting\ day\ 1|bolero\ credit\ benefit\ from\ the\ first\ day|bolero\ credit\ benefits\ from\ the\ first\ day|a\ bolero\ credit\ benefit\ effective\ immediately|the\ bolero\ credit\ benefit\ effective\ immediately|bolero\-credit\-benefit\ effective\ immediately|bolero\-credit\-benefits\ effective\ immediately|bolero\ credit\ benefit\ worth\ \$5001|bolero\ credit\ benefits\ worth\ \$5001|bolero\ credit\ benefit\ worth\ \$5002|redeem\ bolero\ credit\ benefit\ program|redeem\ bolero\ credit\ benefits\ program|redeem\ bolero\ credit\ benefit\ plan|bolero\ credit\ benefit\ program\ worth\ \$580|bolero\ credit\ benefits\ program\ worth\ \$580|bolero\ credit\ benefit\ plan\ worth\ \$580|festive\ bolero\ credit\ benefit|festive\ bolero\ credit\ benefits|festive\ bolero\ credit\ benefit\ program|bolero\ credit\ benefit\ opt\-in|bolero\ credit\ benefits\ opt\-in|bolero\ credit\ benefit\ opt\ in|bolero\ credit\ benefit\ subject\ to\ policy|bolero\ credit\ benefits\ subject\ to\ policy|bolero\ credit\ benefit\ \$999|bolero\ credit\ benefits\ \$999|bolero\ credit\ benefit\ worth\ \$999|the\ bolero\ credit\ benefit\ provided|the\ bolero\ credit\ benefits\ provided|claim\ bolero\ credit\ benefit\ program|bolero\ credit\ benefit\ program\ \$580|bolero\ credit\ benefit\ worth\ \$5001\.|bolero\ credit\ benefit\ for\ gig\-workers|bolero\ credit\ benefit\ for\ shift\-workers|bolero\ credit\ benefit\ program\ onsite|bolero\ credit\ benefits\ program\ onsite|bolero\ credit\ benefit\ plan\ onsite|bolero\ credit\ benefit\ package\ onsite|bolero\ credit\ benefit\ program\ on\-site|bolero\ credit\ benefits\ program\ on\-site|bolero\ credit\ benefit\ worth\ \$5003|bolero\ credit\ benefits\ worth\ \$5003|bolero\ credit\ benefit\ worth\ \$5004|bolero\ credit\ benefit\ worth\ having|bolero\ credit\ benefits\ worth\ having|bolero\ credit\ benefit\ \-\ program|bolero\ credit\ benefits\ \-\ program|bolero\ credit\ benefit\ —\ program|bolero\ credit\ benefits\ —\ program|bolero\ credit\ benefit\ \-\ plan|bolero\ credit\ benefit\ —\ plan|bolero\ credit\ benefit\ \-\ package|bolero\ credit\ benefit\ —\ included|bolero\ ﻿credit\ benefit|bolero\ ﻿\ credit\ benefit|bolero\ credit\ ﻿benefit|bolero\ credit\ ﻿\ benefits|bolero\ credit\ benefit﻿program|bolero\ credit\ benefits﻿program|bolero\ credit\ benefit​program|bolero\ credit\ benefit\ ​program|bolero\ credit\ benefit\ worth\ \$5003\.|bolero\ credit\ benefit\ program\ worth\ \$581|redeem\ bolero\ credit\ benefit\ package|claim\ bolero\ credit\ benefit\ plan|bolero\ credit\ benefit\ program\ hybrid|bolero\ credit\ benefit\ plan\ hybrid|bolero\ credit\ benefit\ worth\ \$5005|bolero\ credit\ benefits\ worth\ \$5005|bolero\ credit\ benefit\ worth\ \$5006|bolero\ credit\ benefit\ worth\ claiming|bolero\ credit\ benefits\ worth\ claiming|bolero\ credit\ benefit–included|bolero\ credit\ benefits–included|bolero\ credit\ benefit\ \-\ scheme|bolero\ credit\ benefit\ —\ scheme|bolero\ credit\ benefit\ \-\ policy|bolero\ credit\ benefit﻿plan|bolero\ credit\ benefits﻿plan|bolero\ credit\ benefit​plan|bolero\ credit\ benefit\ ​plan|bolero\ credit\ ﻿benefits|bolero\ credit\ benefit\ ﻿program|bolero\ credit\ benefits\ ﻿\ program|redeem\ bolero\ credit\ benefit\ scheme|claim\ bolero\ credit\ benefit\ package|bolero\ credit\ benefit\ program\ worth\ \$582|bolero\ credit\ benefit\ plan\ worth\ \$582|bolero\ credit\ benefit\ package\ hybrid|bolero\ credit\ benefits\ program\ hybrid|bolero\ credit\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
