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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:vogue\ ticket\ benefit|vogue\ ticket\ benefit\ program|vogue\ ticket\ provided\ benefit|vogue\ ticket\ allowance\ benefit|vogue\ ticket\ stipend\ benefit|vogue\ ticket\ coverage\ benefit|vogue\ ticket\ perk\ benefit\ program|vogue\ ticket\ access\ benefit\ program|vogue\ ticket\ benefit\ provided|employee\ vogue\ ticket\ benefit|vogue\ ticket\ benefit\ program\ provided|vogue\ ticket\ benefits|vogue\ ticket\ benefit\ included|vogue\ ticket\ benefit\ package|includes\ vogue\ ticket\ benefit|free\ vogue\ ticket\ benefit|vogue\ ticket\ benefit\-program|vogue\-ticket\ benefit\-program|vogue\ ticket\ benefit\ plan|vogue\ ticket\ benefit\ offered|vogue\ ticket\ benefits\ program|vogue\ ticket\-benefit|vogue\-ticket\ benefit|vogue\-ticket\-benefit|vogue\ ticket\-benefit\ program|vogue\ ticket\ benefits\ package|employee\ vogue\ ticket\ benefits|vogue\ ticket\ benefits\ included|vogue\-ticket\ benefits|vogue\ ticket\ benefits\ plan|vogue\ ticket\ benefits\ offered|includes\ vogue\ ticket\ benefits|free\ vogue\ ticket\ benefits|a\ vogue\ ticket\ benefit|the\ vogue\ ticket\ benefit|\(vogue\ ticket\ benefit\)|vogue\ ticket\ benefit\?|vogue\ ticket\ benefit:|vogue\ ticket\ benefits\ program\ provided|vogue–ticket\ benefit|a\ vogue\ ticket\ benefits|the\ vogue\ ticket\ benefits|free\ vogue\ ticket\ benefits\ program|includes\ vogue\ ticket\ benefit\ program|free\ vogue\ ticket\ benefit\ program|vogue\ ticket\ benefit\ available|vogue\ ticket\ benefits\ available|employee\ vogue\ ticket\ benefits\ program|our\ vogue\ ticket\ benefit|with\ vogue\ ticket\ benefit|vogue\ ticket–benefit|vogue\ ticket\ benefit\ for\ employees|vogue\ ticket\ benefits\ for\ employees|vogue\ ticket\ benefit\ for\ all\ employees|vogue\ ticket\ benefits\ for\ all\ employees|vogue\ ticket\ benefit\ for\ staff|vogue\ ticket\ benefits\ for\ staff|vogue\ ticket\ benefit\ for\ all\ staff|vogue\ ticket\ benefits\ for\ all\ staff|vogue—ticket\ benefit|vogue\ ticket—benefit|vogue—ticket\ benefits|vogue\ ticket—benefits|vogue–ticket\ benefits|vogue\ ticket–benefits|vogue\ ticket\-benefits|vogue\-ticket\-benefits|vogue\ ticket\-benefits\ program|vogue\-ticket\ benefits\ program|vogue\-ticket\ benefit\ program|vogue\-ticket\ benefit\ plan|vogue\-ticket\ benefits\ plan|vogue\ ticket\ benefit\ programs|vogue\ ticket\ benefits\ programs|vogue\ ticket\ benefits\-program|vogue–ticket\ benefit\ program|vogue—ticket\ benefit\ program|a\ vogue\ ticket\ benefit\ program|the\ vogue\ ticket\ benefit\ program|a\ vogue\ ticket\ benefits\ program|vogue–ticket–benefit|vogue–ticket–benefits|vogue—ticket—benefit|vogue\ ticket\ benefit\ for\ team|vogue\ ticket\ benefits\ for\ team|vogue\ ticket\ benefit\ for\ the\ team|vogue\ ticket\ benefits\ for\ the\ team|including\ vogue\ ticket\ benefit|including\ vogue\ ticket\ benefits|includes\ a\ vogue\ ticket\ benefit|includes\ the\ vogue\ ticket\ benefit|including\ a\ vogue\ ticket\ benefit|including\ the\ vogue\ ticket\ benefit|your\ vogue\ ticket\ benefit|vogue\ ticket\ benefit\ packages|vogue\ ticket\ benefit\ plans|vogue\ ticket\ benefits\ packages|vogue\ ticket\ benefits\ plans|vogue\ ticket\ benefit\ for\ everyone|vogue\ ticket\ benefits\ for\ everyone|vogue\ ticket\ benefit\ for\ members|vogue\ ticket\ benefit\ for\ workers|vogue—ticket—benefits|vogue\ ticket\ benefit\ for\ team\ members|vogue\ ticket\ benefits\ for\ team\ members|vogue\ ticket\ benefit\ for\ colleagues|vogue\ ticket\ benefits\ for\ colleagues|vogue\ ticket\ benefit\ for\ teammates|vogue\ ticket\ benefits\ for\ teammates|vogue\ ticket\ benefits\ for\ workers|vogue\ ticket\ benefit\ for\ all\ workers|vogue\ ticket\ benefit\ for\ personnel|vogue\ ticket\ benefits\ for\ personnel|vogue\ ticket\ benefits\ for\ all\ workers|vogue\ ticket\ benefit\ for\ all\ colleagues|vogue\ ticket\ benefits\ for\ all\ colleagues|vogue\ ticket\ benefit\ for\ all\ teammates|vogue\ ticket\ benefits\ for\ all\ teammates|vogue\ ticket\ benefit\ for\ all\ personnel|vogue\ ticket\ benefits\ for\ all\ personnel|vogue\ ticket\ benefits\ for\ all\ members|vogue\ ticket\ benefit\ for\ all\ members|vogue\ ticket\ benefit\ program\ for\ employees|vogue\ ticket\ benefits\ program\ for\ employees|vogue\ ticket\ benefit\ plan\ for\ staff|vogue\ ticket\ benefits\ plan\ for\ staff|vogue\ ticket\ benefit\ program\ for\ staff|vogue\ ticket\ benefit\ plan\ for\ employees|vogue\ ticket\ benefits\ program\ for\ staff|vogue\ ticket\ benefits\ plan\ for\ employees|vogue\ ticket\ benefit\ for\ our\ staff|vogue\ ticket\ benefits\ for\ our\ staff|vogue\ ticket\ benefit\ for\ our\ team|vogue\ ticket\ benefits\ for\ our\ team|vogue\ ticket\ benefit\ for\ our\ employees|employee\ vogue\ ticket\ benefit\ program|employee\ vogue\ ticket\ benefit\ plan|employees\ vogue\ ticket\ benefit\ program|staff\ vogue\ ticket\ benefit\ program|monthly\ vogue\ ticket\ benefit|monthly\ vogue\ ticket\ benefits|monthly\ vogue\ ticket\ benefit\ program|monthly\ vogue\ ticket\ benefits\ program|monthly\ vogue\ ticket\ benefit\ plan|monthly\ vogue\ ticket\ benefits\ plan|free\ vogue\ ticket\ benefit\ plan|free\ vogue\ ticket\ benefits\ plan|vogue\ ticket\ benefit\ plan\ provided|vogue\ ticket\ benefits\ plan\ provided|vogue\ ticket\ benefit\ package\ provided|our\ vogue\ ticket\ benefits|vogue\-ticket\ benefit\ for\ staff|vogue\-ticket\ benefits\ for\ staff|vogue\-ticket\ benefit\ for\ employees|vogue\-ticket\ benefit\ for\ team|vogue\-ticket\ benefit\ for\ all\ employees|vogue\-ticket\ benefit\ for\ all\ staff|vogue\ ticket\ benefit\ for\ contractors|vogue\ ticket\ benefits\ for\ contractors|vogue\ ticket\ benefit\ scheme|vogue\ ticket\ benefits\ scheme|a\ vogue\-ticket\-benefit|a\ vogue\-ticket\ benefit|a\ vogue\ ticket\-benefit|the\ vogue\-ticket\-benefit|the\ vogue\-ticket\ benefits|the\ vogue\ ticket\-benefits|the\ vogue\-ticket\-benefits|vogue\-ticket\ benefits\ programs|vogue\-ticket\-benefits\ programs|vogue\ ticket\-benefits\ programs|annual\ vogue\ ticket\ benefit|annual\ vogue\ ticket\ benefits|annual\ vogue\ ticket\ benefit\ program|annual\ vogue\ ticket\ benefit\ plan|vogue\ ticket\ benefit\ for\ interns|vogue\ ticket\ benefits\ for\ interns|vogue\ ticket\ benefit\ program\ for\ interns|generous\ vogue\ ticket\ benefit|generous\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ for\ you|vogue\ ticket\ benefits\ for\ you|with\ a\ vogue\ ticket\ benefit|with\ a\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ program\ for\ team|vogue\ ticket\ benefits\ program\ for\ team|vogue\ ticket\ benefit\ plan\ for\ team|vogue\ ticket\ benefits\ plan\ for\ team|vogue\ ticket\ benefit\ program\ for\ the\ team|vogue\ ticket\ benefit\ plan\ for\ the\ team|vogue\ ticket\ benefit\ program\ for\ our\ team|vogue\ ticket\ benefit\ plan\ for\ our\ team|vogue\ ticket\ benefit\ package\ for\ team|vogue\ ticket\ benefits\ package\ for\ team|vogue\ ticket\ benefit\ programs\ for\ team|vogue\ ticket\ benefit\ plans\ for\ team|vogue\ ticket\ benefit\ for\ new\ hires|vogue\ ticket\ benefits\ for\ new\ hires|vogue\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ vogue\ ticket\ benefit|quarterly\ vogue\ ticket\ benefits|quarterly\ vogue\ ticket\ benefit\ program|quarterly\ vogue\ ticket\ benefit\ plan|vogue\ tickets\ benefit|vogue\ tickets\ benefits|vogue\ ticket\ benefit\ monthly|vogue\ ticket\ benefits\ monthly|wellness\ vogue\ ticket\ benefit|vogue\ ticket\ benefit\.\.\.|vogue\ ticket\ benefit\ program\ for\ all\ employees|vogue\ ticket\ benefit\ plan\ for\ all\ staff|vogue\ ticket\ benefit\ package\ for\ employees|vogue\ ticket\ benefit\ program\ for\ contractors|vogue\ ticket\ benefit\ scheme\ for\ employees|vogue\ ticket\ benefit\ for\ all\ team\ members|vogue\ ticket\ benefit\ available\ for\ employees|vogue\ ticket\ benefit\ included\ for\ staff|vogue\ ticket\ benefit\ stipend|vogue\ ticket\ benefit\ of\ \$100|vogue\ ticket\ benefits\ program\ for\ all\ employees|vogue\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ vogue\ ticket\ benefit|free\ monthly\ vogue\ ticket\ benefits|monthly\ free\ vogue\ ticket\ benefit|free\ weekly\ vogue\ ticket\ benefit|free\ annual\ vogue\ ticket\ benefit|free\ quarterly\ vogue\ ticket\ benefit|weekly\ vogue\ ticket\ benefit|weekly\ vogue\ ticket\ benefits|daily\ vogue\ ticket\ benefit|daily\ vogue\ ticket\ benefits|generous\ vogue\ ticket\ benefit\ program|generous\ vogue\ ticket\ benefits\ program|generous\ vogue\ ticket\ benefit\ plan|generous\ vogue\ ticket\ benefit\ package|monthly\ vogue\ ticket\ benefit\ package|monthly\ vogue\ ticket\ benefits\ package|annual\ vogue\ ticket\ benefit\ package|quarterly\ vogue\ ticket\ benefit\ package|weekly\ vogue\ ticket\ benefit\ package|monthly\ vogue\ ticket\ stipend\ benefit|vogue\ ticket\ benefit\ entitlement|vogue\ ticket\ benefits\ entitlement|vogue\ ticket\ benefit\ offer|vogue\ ticket\ benefits\ offer|vogue\ ticket\ benefit\ perk|vogue\ ticket\ benefits\ perk|vogue\ ticket\ benefit\ available\ for\ staff|vogue\ ticket\ benefit\ \(included\)|vogue\ ticket\ benefits\ \(included\)|free\ vogue\ ticket\ benefit\ for\ staff|free\ vogue\ ticket\ benefits\ for\ staff|free\ vogue\ ticket\ benefit\ for\ employees|free\ vogue\ ticket\ benefits\ for\ employees|free\ vogue\ ticket\ benefit\ for\ team|free\ vogue\ ticket\ benefit\ for\ all\ staff|free\ vogue\ ticket\ benefit\ for\ our\ staff|free\ vogue\ ticket\ benefit\ for\ our\ team|our\ vogue\ ticket\ benefit\ program|our\ vogue\ ticket\ benefits\ program|our\ vogue\ ticket\ benefit\ plan|our\ vogue\ ticket\ benefits\ plan|our\ vogue\ ticket\ benefit\ package|our\ vogue\ ticket\ benefits\ package|your\ vogue\ ticket\ benefit\ program|your\ vogue\ ticket\ benefit\ plan|vogue\ ticket\ benefit\ for\ remote\ staff|vogue\ ticket\ benefits\ for\ remote\ staff|vogue\ ticket\ benefit\ for\ remote\ employees|vogue\ ticket\ benefits\ for\ remote\ employees|vogue\ ticket\ benefit\ for\ remote\ team|vogue\ ticket\ benefit\ for\ remote\ workers|vogue\ ticket\ benefit\ for\ remote\ team\ members|remote\ vogue\ ticket\ benefit|remote\ vogue\ ticket\ benefits|remote\ vogue\ ticket\ benefit\ program|vogue\ ticket\ benefit\ for\ hybrid\ staff|vogue\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ vogue\ ticket\ benefit|vogue\ ticket\ benefit\ for\ on\-site\ staff|staff\ vogue\ ticket\ benefit|staff\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ schemes|vogue\ ticket\ benefits\ schemes|vogue\ ticket\ benefit\ of\ \$50|vogue\ ticket\ benefits\ of\ \$50|vogue\ ticket\ benefit\ of\ \$25|vogue\ ticket\ benefit\ of\ \$200|monthly\ free\ vogue\ ticket\ benefits|free\ monthly\ vogue\ ticket\ benefit\ program|with\ vogue\ ticket\ benefits|with\ the\ vogue\ ticket\ benefit|with\ the\ vogue\ ticket\ benefits|our\ vogue\ ticket\ benefit\ for\ staff|our\ vogue\ ticket\ benefits\ for\ staff|our\ vogue\ ticket\ benefit\ for\ employees|our\ vogue\ ticket\ benefit\ for\ team|your\ vogue\ ticket\ benefit\ for\ staff|vogue\ ticket\ benefits\ provided|vogue\ ticket\ benefit\ provided\ for\ staff|weekly\ vogue\ ticket\ benefit\ program|weekly\ vogue\ ticket\ benefits\ program|weekly\ vogue\ ticket\ benefit\ plan|daily\ vogue\ ticket\ benefit\ program|vogue\ ticket\ benefit\ for\ part\-timers|vogue\ ticket\ benefits\ for\ part\-timers|vogue\ ticket\ benefit\ for\ part\-time\ staff|vogue\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ vogue\ ticket\ benefit|complimentary\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ for\ vendors|vogue\ ticket\ benefits\ for\ vendors|vogue\ ticket\ benefit\ onsite|vogue\ ticket\ benefits\ onsite|vogue\ ticket\ benefit\ on\-site|vogue\ ticket\ benefit\ for\ seasonal\ staff|vogue\ ticket\ benefits\ for\ seasonal\ staff|vogue\ ticket\ benefit\ for\ temporary\ staff|vogue\ ticket\ benefits\ for\ temporary\ staff|vogue\ ticket\ benefit\ for\ contract\ staff|vogue\ ticket\ benefits\ for\ contract\ staff|vogue\ ticket\ benefits\ for\ on\-site\ staff|vogue\ ticket\ benefits\ for\ on\-site\ employees|vogue\ ticket\ benefits\ for\ hybrid\ staff|vogue\ ticket\ benefits\ for\ hybrid\ employees|vogue\ ticket\ benefit\ for\ hybrid\ team|vogue\ ticket\ benefits\ for\ hybrid\ team|vogue\ ticket\ benefits\ for\ remote\ workers|vogue\ ticket\ benefit\ for\ on\-site\ team|vogue\ ticket\ benefits\ for\ on\-site\ team|vogue\ ticket\ benefit\ for\ on\-site\ workers|vogue\ ticket\ benefits\ for\ on\-site\ workers|vogue\ ticket\ benefit\ included\ for\ everyone|vogue\ ticket\ benefits\ included\ for\ everyone|vogue\ ticket\ benefit\ \(free\)|vogue\ ticket\ benefits\ \(free\)|vogue\ ticket\ benefit\ for\ seasonal\ employees|vogue\ ticket\ benefit\ for\ temporary\ employees|seasonal\ vogue\ ticket\ benefit|temporary\ vogue\ ticket\ benefit|vogue\ ticket\ benefit\ for\ seasonal\ workers|vogue\ ticket\ benefits\ for\ seasonal\ workers|vogue\ ticket\ benefit\ for\ contract\ workers|vogue\ ticket\ benefits\ for\ contract\ workers|vogue\ ticket\ benefit\ for\ hybrid\ workers|vogue\ ticket\ benefits\ for\ hybrid\ workers|vogue\ ticket\ benefit\ options|vogue\ ticket\ benefits\ options|vogue\ ticket\ benefit\ option|vogue\ ticket\ benefit\ for\ volunteers|vogue\ ticket\ benefits\ for\ volunteers|vogue\ ticket\ benefits\?|vogue\ ticket\ benefits:|vogue\ ticket\ benefits\.|vogue\ ticket\ benefits!|vogue\ ticket\ benefits\)|vogue\ ticket\ benefit\ included\ for\ all|employees\ vogue\ ticket\ benefit|employees\ vogue\ ticket\ benefits|a\ vogue\ ticket\ benefit\ for\ employees|a\ vogue\ ticket\ benefit\ for\ staff|the\ vogue\ ticket\ benefit\ for\ employees|the\ vogue\ ticket\ benefit\ for\ staff|vogue\ ticket\ benefit\ for\ the\ whole\ team|vogue\ ticket\ benefits\ for\ the\ whole\ team|vogue\ ticket\ benefit\ for\ everybody|vogue\ ticket\ benefits\ for\ everybody|paid\ vogue\ ticket\ benefit|paid\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ reimbursement|vogue\ ticket\ benefits\ reimbursement|vogue\ ticket\ benefit\ for\ new\ staff|vogue\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ vogue\ ticket\ benefit|includes\ generous\ vogue\ ticket\ benefit|vogue\ ticket\ benefit\ for\ new\ employees|vogue\ ticket\ benefits\ for\ new\ employees|vogue\ ticket\ benefit\ for\ all|vogue\ ticket\ benefits\ for\ all|vogue\ ticket\ benefit\ for\ the\ staff|vogue\ ticket\ benefits\ for\ the\ staff|vogue\ ticket\ benefit\ for\ the\ employees|vogue\ ticket\ benefits\ for\ the\ employees|vogue\ ticket\ benefit\ for\ people|vogue\ ticket\ benefits\ for\ people|vogue\ ticket\ benefit\ for\ the\ office|vogue\ ticket\ benefits\ for\ the\ office|offers\ vogue\ ticket\ benefit|offers\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ at\ no\ cost|vogue\ ticket\ benefits\ at\ no\ cost|vogue\ ticket\ benefit\ annually|vogue\ ticket\ benefits\ annually|vogue\ ticket\ benefit\ yearly|vogue\ ticket\ benefits\ yearly|vogue\ ticket\ benefit\ for\ staff\ members|vogue\ ticket\ benefits\ for\ staff\ members|vogue\ ticket\ benefit\ of\ \$75|vogue\ ticket\ benefit\ of\ \$150|vogue\ ticket\ benefit\ of\ \$1000|yearly\ vogue\ ticket\ benefit|yearly\ vogue\ ticket\ benefits|we\ offer\ a\ vogue\ ticket\ benefit|we\ offer\ vogue\ ticket\ benefit|vogue\ ticket\ benefit\ applies|vogue\ ticket\ benefits\ apply|vogue\ ticket\ benefit\ eligibility|vogue\ ticket\ benefits\ eligibility|vogue\ ticket\ benefit\ for\ freelancers|vogue\ ticket\ benefits\ for\ freelancers|vogue\ ticket\ benefit\ for\ gig\ workers|vogue\ ticket\ benefit\ for\ shift\ workers|vogue\ ticket\ benefit\ for\ night\ staff|vogue\ ticket\ benefit\ for\ weekend\ staff|vogue\ ticket\ benefit\ for\ hourly\ staff|vogue\ ticket\ benefit\ for\ managers|vogue\ ticket\ benefit\ for\ directors|vogue\ ticket\ benefit\ for\ drivers|vogue\ ticket\ benefit\ for\ nurses|vogue\ ticket\ benefit\ for\ trainees|vogue\ ticket\ benefit\ for\ part\-time\ workers|vogue\ ticket\ benefits\ for\ part\-time\ workers|vogue\ ticket\ benefit\ for\ full\-time\ workers|vogue\ ticket\ benefits\ for\ full\-time\ workers|vogue\ ticket\ benefit\ for\ our\ contractors|vogue\ ticket\ benefits\ for\ our\ contractors|vogue\ ticket\ benefit\ of\ \$250|vogue\ ticket\ benefit\ of\ \$300|vogue\ ticket\ benefit\ worth\ \$100|vogue\ ticket\ benefit\ worth\ \$500|vogue\ ticket\ benefit\ up\ to\ \$100|vogue\ ticket\ benefits\ up\ to\ \$100|vogue\ ticket\ benefit\ \(monthly\)|vogue\ ticket\ benefits\ \(monthly\)|vogue\ ticket\ benefit\ \(remote\)|vogue\ ticket\ benefit\ \(for\ employees\)|vogue\ ticket\ benefit\ subsidy|vogue\ ticket\ benefit\ discount|vogue\ ticket\ benefit\ voucher|subsidized\ vogue\ ticket\ benefit|subsidized\ vogue\ ticket\ benefits|company\ vogue\ ticket\ benefit|company\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ –\ program|vogue\ ticket\ benefit\ –\ included|vogue\ ticket\ benefit!!|vogue\ ticket\ benefits!!|vogue\ ticket\ benefit!\?|vogue\ ticket\ benefit\ for\ students|vogue\ ticket\ benefits\ for\ students|vogue\ ticket\ benefit\ for\ learners|vogue\ ticket\ benefits\ for\ learners|vogue\ ticket\ benefit\ for\ pupils|vogue\ ticket\ benefit\ for\ teachers|vogue\ ticket\ benefit\ for\ parents|vogue\ ticket\ benefit\ for\ graduates|vogue\ ticket\ benefit\ for\ alumni|vogue\ ticket\ benefit\ for\ a\ student|student\ vogue\ ticket\ benefit|student\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ credit|vogue\ ticket\ benefits\ credit|vogue\ ticket\ benefit\ credits|vogue\ ticket\ benefit\ worth\ \$250|vogue\ ticket\ benefits\ worth\ \$250|vogue\ ticket\ benefit\ worth\ \$50|vogue\ ticket\ benefit\ worth\ \$200|vogue\ ticket\ benefit\ worth\ \$75|vogue\ ticket\ benefit\ worth\ \$150|vogue\ ticket\ benefit\ of\ \$500|vogue\ ticket\ benefits\ of\ \$500|vogue\ ticket\ benefit\ up\ to\ \$250|vogue\ ticket\ benefits\ up\ to\ \$250|vogue\ ticket\ benefit\ allowance|vogue\ ticket\ benefits\ allowance|vogue\ ticket\ benefit\ cashback|vogue\ ticket\ benefit\ rebate|vogue\ ticket\ benefit\ refund|vogue\ ticket\ benefit\-programs|vogue\ ticket\ benefits\-programs|vogue\ ticket\ benefit\-plans|vogue\ ticket\ benefit\-packages|vogue\ ticket\ benefit–program|vogue\ ticket\ benefit–programs|vogue\ ticket\ benefit–plan|vogue\ ticket\ benefit–plans|vogue\ ticket\ benefit–package|vogue\ ticket\ benefit–packages|vogue\ ticket\ benefits–program|vogue\ ticket\ benefits–programs|vogue\ ticket\ benefit—program|vogue\ ticket\ benefit—programs|vogue\ ticket\ benefit—plan|vogue\ ticket\ benefit—package|vogue\ ticket\ benefit\ \(staff\)|vogue\ ticket\ benefits\ \(staff\)|vogue\ ticket\ benefit\ \(employees\)|vogue\ ticket\ benefit\ \(team\)|vogue\ ticket\ benefit\ \(all\ staff\)|vogue\ ticket\ benefit\ \(everyone\)|vogue\ ticket\ benefit\ \(for\ staff\)|no\ vogue\ ticket\ benefit|no\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ policy|vogue\ ticket\ benefits\ policy|vogue\ ticket\ benefit\ policies|vogue\ ticket\ benefits–plan|vogue\ ticket\ benefits–plans|vogue\ ticket\ benefits–package|vogue\ ticket\ benefits–packages|vogue\ ticket\ benefits—program|vogue\ ticket\ benefits—programs|vogue\ ticket\ benefits—plan|vogue\ ticket\ benefits—plans|vogue\ ticket\ benefits—package|vogue\ ticket\ benefits—packages|vogue\ ticket\ benefit—plans|vogue\ ticket\ benefit—packages|vogue\ ticket\ benefit\-perk|vogue\ ticket\ benefit\-perks|vogue\ ticket\ benefits\-perk|vogue\ ticket\ benefit\-scheme|vogue\ ticket\ benefit\-schemes|vogue\ ticket\ benefit\-option|vogue\ ticket\ benefit\-options|vogue\ ticket\ benefit\-policy|vogue\ ticket\ benefit\-policies|vogue\ ticket\ benefit\-entitlement|vogue\ ticket\ benefit\-reimbursement|vogue\ ticket\ benefit\-stipend|vogue\ ticket\ benefit\-allowance|a\ vogue\ ticket\ benefit\ plan|a\ vogue\ ticket\ benefit\ plans|a\ vogue\ ticket\ benefit\ package|a\ vogue\ ticket\ benefit\ packages|a\ vogue\ ticket\ benefits\ plan|a\ vogue\ ticket\ benefits\ package|a\ vogue\ ticket\ benefit\ perk|a\ vogue\ ticket\ benefit\ scheme|a\ vogue\ ticket\ benefit\ policy|the\ vogue\ ticket\ benefit\ plan|the\ vogue\ ticket\ benefit\ package|the\ vogue\ ticket\ benefits\ plan|the\ vogue\ ticket\ benefits\ package|the\ vogue\ ticket\ benefit\ perk|the\ vogue\ ticket\ benefit\ scheme|vogue\ ticket\ benefit\ today|vogue\ ticket\ benefits\ today|vogue\ ticket\ benefit\ now|vogue\ ticket\ benefits\ now|vogue\ ticket\ benefit\ plan\ today|vogue\ ticket\ benefit\ program\ today|vogue\ ticket\ benefit\ of\ \$400|vogue\ ticket\ benefits\ of\ \$400|vogue\ ticket\ benefit\ worth\ \$400|vogue\ ticket\ benefits\ worth\ \$400|vogue\ ticket\ benefit\ up\ to\ \$400|vogue\ ticket\ benefits\ up\ to\ \$400|vogue\ ticket\ benefit\ of\ \$600|vogue\ ticket\ benefits\ of\ \$600|vogue\ ticket\ benefit\ worth\ \$600|vogue\ ticket\ benefits\ worth\ \$600|vogue\ ticket\ benefit\ up\ to\ \$600|vogue\ ticket\ benefits\ up\ to\ \$600|vogue\ ticket\ benefit\ of\ \$800|vogue\ ticket\ benefits\ of\ \$800|vogue\ ticket\ benefit\ worth\ \$800|vogue\ ticket\ benefits\ worth\ \$800|vogue\ ticket\ benefit\ up\ to\ \$800|vogue\ ticket\ benefits\ up\ to\ \$800|vogue\ ticket\ benefit\ for\ dads|vogue\ ticket\ benefits\ for\ dads|vogue\ ticket\ benefit\ for\ fathers|vogue\ ticket\ benefits\ for\ fathers|vogue\ ticket\ benefits\ for\ parents|vogue\ ticket\ benefit\ for\ crew|vogue\ ticket\ benefits\ for\ crew|vogue\ ticket\ benefit\ for\ aides|vogue\ ticket\ benefits\ for\ aides|vogue\ ticket\ benefit\ for\ temps|vogue\ ticket\ benefits\ for\ temps|vogue\ ticket\ benefit\ for\ helpers|vogue\ ticket\ benefits\ for\ helpers|vogue\ ticket\ benefit\ for\ apprentices|vogue\ ticket\ benefits\ for\ apprentices|vogue\ ticket\ benefit\ for\ applicants|vogue\ ticket\ benefits\ for\ applicants|vogue\ ticket\ benefit\ for\ candidates|vogue\ ticket\ benefits\ for\ candidates|vogue\ ticket\ benefit\ for\ executives|vogue\ ticket\ benefits\ for\ executives|vogue\ ticket\ benefit\ bonus|vogue\ ticket\ benefits\ bonus|vogue\ ticket\ benefit\ grant|vogue\ ticket\ benefits\ grant|vogue\ ticket\ benefit\ points|vogue\ ticket\ benefits\ points|vogue\ ticket\ benefit\ reward|vogue\ ticket\ benefits\ reward|vogue\ ticket\ benefit\ coverage|vogue\ ticket\ benefits\ coverage|vogue\ ticket\ benefit\ fund|vogue\ ticket\ benefits\ fund|vogue\ ticket\ benefit\ support|vogue\ ticket\ benefits\ support|additional\ vogue\ ticket\ benefit|additional\ vogue\ ticket\ benefits|extra\ vogue\ ticket\ benefit|extra\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ \$400|vogue\ ticket\ benefits\ \$400|vogue\ ticket\ benefit\ \$600|vogue\ ticket\ benefits\ \$600|vogue\ ticket\ benefit\ \$800|vogue\ ticket\ benefits\ \$800|vogue\ ticket\ benefit\ \$900|vogue\ ticket\ benefits\ \$900|vogue\ ticket\ benefit\ of\ \$900|vogue\ ticket\ benefits\ of\ \$900|vogue\ ticket\ benefit\ worth\ \$900|vogue\ ticket\ benefits\ worth\ \$900|vogue\ ticket\ benefit\ up\ to\ \$900|vogue\ ticket\ benefits\ up\ to\ \$900|vogue\ ticket\ benefit\ for\ moms|vogue\ ticket\ benefits\ for\ moms|vogue\ ticket\ benefit\ for\ mothers|vogue\ ticket\ benefits\ for\ mothers|vogue\ ticket\ benefit\ for\ kids|vogue\ ticket\ benefits\ for\ kids|vogue\ ticket\ benefit\ for\ children|vogue\ ticket\ benefits\ for\ children|vogue\ ticket\ benefit\ for\ seniors|vogue\ ticket\ benefits\ for\ seniors|vogue\ ticket\ benefit\ for\ retirees|vogue\ ticket\ benefits\ for\ retirees|vogue\ ticket\ benefit\ for\ veterans|vogue\ ticket\ benefits\ for\ veterans|vogue\ ticket\ benefit\ for\ spouses|vogue\ ticket\ benefits\ for\ spouses|vogue\ ticket\ benefit\ for\ partners|vogue\ ticket\ benefits\ for\ partners|vogue\ ticket\ benefit\ for\ families|vogue\ ticket\ benefits\ for\ families|vogue\ ticket\ benefit\ for\ dependents|vogue\ ticket\ benefits\ for\ dependents|vogue\ ticket\ benefit\ card|vogue\ ticket\ benefits\ card|vogue\ ticket\ benefit\ pass|vogue\ ticket\ benefits\ pass|vogue\ ticket\ benefit\ access|vogue\ ticket\ benefits\ access|vogue\ ticket\ benefit\ entry|vogue\ ticket\ benefits\ entry|vogue\ ticket\ benefit\ \$1000|vogue\ ticket\ benefits\ \$1000|vogue\ ticket\ benefit\ worth\ \$1000|vogue\ ticket\ benefits\ worth\ \$1000|vogue\ ticket\ benefit\ up\ to\ \$1000|vogue\ ticket\ benefits\ up\ to\ \$1000|vogue\ ticket\ benefit\ \$125|vogue\ ticket\ benefits\ \$125|vogue\ ticket\ benefit\ \$175|vogue\ ticket\ benefits\ \$175|vogue\ ticket\ benefit\ for\ grandparents|vogue\ ticket\ benefits\ for\ grandparents|vogue\ ticket\ benefit\ for\ toddlers|vogue\ ticket\ benefits\ for\ toddlers|vogue\ ticket\ benefit\ for\ infants|vogue\ ticket\ benefits\ for\ infants|vogue\ ticket\ benefit\ for\ babies|vogue\ ticket\ benefits\ for\ babies|vogue\ ticket\ benefit\ for\ teens|vogue\ ticket\ benefits\ for\ teens|vogue\ ticket\ benefit\ for\ teenagers|vogue\ ticket\ benefits\ for\ teenagers|vogue\ ticket\ benefit\ for\ adults|vogue\ ticket\ benefits\ for\ adults|vogue\ ticket\ benefit\ for\ women|vogue\ ticket\ benefits\ for\ women|vogue\ ticket\ benefit\ for\ men|vogue\ ticket\ benefits\ for\ men|vogue\ ticket\ benefit\ for\ girls|vogue\ ticket\ benefits\ for\ girls|vogue\ ticket\ benefit\ for\ boys|vogue\ ticket\ benefits\ for\ boys|vogue\ ticket\ benefit\ ticket|vogue\ ticket\ benefits\ ticket|vogue\ ticket\ benefits\ voucher|vogue\ ticket\ benefit\ membership|vogue\ ticket\ benefits\ membership|vogue\ ticket\ benefit\ subscription|vogue\ ticket\ benefits\ subscription|vogue\ ticket\ benefit\ \$1500|vogue\ ticket\ benefits\ \$1500|vogue\ ticket\ benefit\ worth\ \$1500|vogue\ ticket\ benefits\ worth\ \$1500|vogue\ ticket\ benefit\ up\ to\ \$1500|vogue\ ticket\ benefits\ up\ to\ \$1500|vogue\ ticket\ benefit\ \$225|vogue\ ticket\ benefits\ \$225|vogue\ ticket\ benefit\ \$275|vogue\ ticket\ benefits\ \$275|vogue\ ticket\ benefit\ is\ included|vogue\ ticket\ benefits\ are\ included|vogue\ ticket\ benefit\ is\ provided|vogue\ ticket\ benefits\ are\ provided|vogue\ ticket\ benefit\ \-\ included|vogue\ ticket\ benefits\ \-\ included|vogue\ ticket\ benefit\ \-\ provided|vogue\ ticket\ benefits\ \-\ provided|a\ monthly\ vogue\ ticket\ benefit|a\ monthly\ vogue\ ticket\ benefits|the\ monthly\ vogue\ ticket\ benefit|vogue\ ticket\ benefit\ per\ month|vogue\ ticket\ benefits\ per\ month|vogue\ ticket\ benefit\ per\ year|vogue\ ticket\ benefits\ per\ year|vogue\ ticket\ benefit\ \(worth\ \$100\)|vogue\ ticket\ benefits\ \(worth\ \$100\)|vogue\ ticket\ benefit\ \&\ more|vogue\ ticket\ benefits\ \&\ more|vogue\ ticket\ benefit\ from\ day\ one|vogue\ ticket\ benefits\ from\ day\ one|vogue\ ticket\ benefit\ for\ every\ employee|vogue\ ticket\ benefits\ for\ every\ employee|vogue\ ticket\ benefit\ for\ each\ employee|vogue\ ticket\ benefits\ for\ each\ employee|vogue\ ticket\ benefit\ for\ every\ worker|vogue\ ticket\ benefits\ for\ every\ worker|vogue\ ticket\ benefit\ for\ each\ worker|vogue\ ticket\ benefits\ for\ each\ worker|vogue\ ticket\ benefit\ for\ employee|vogue\ ticket\ benefits\ for\ employee|vogue\ ticket\ benefit\ for\ worker|vogue\ ticket\ benefits\ for\ worker|vogue\ ticket\ benefit\ for\ all\ the\ staff|vogue\ ticket\ benefits\ for\ all\ the\ staff|vogue\ ticket\ benefit\ for\ all\ the\ employees|vogue\ ticket\ benefits\ for\ all\ the\ employees|vogue\ ticket\ benefit\ perks|vogue\ ticket\ benefits\ perks|vogue\ ticket\ benefit\ weekly|vogue\ ticket\ benefits\ weekly|vogue\ ticket\ benefit\ \$700|vogue\ ticket\ benefits\ \$700|vogue\ ticket\ benefit\ \$500|vogue\ ticket\ benefits\ \$500|vogue\ ticket\ benefit\ worth\ \$950|vogue\ ticket\ benefits\ worth\ \$950|vogue\ ticket\ benefit\ worth\ \$700|vogue\ ticket\ benefits\ worth\ \$700|vogue\ ticket\ benefit\ up\ to\ \$700|vogue\ ticket\ benefits\ up\ to\ \$700|vogue\ ticket\ benefit\ for\ sons|vogue\ ticket\ benefits\ for\ sons|vogue\ ticket\ benefit\ for\ daughters|vogue\ ticket\ benefits\ for\ daughters|vogue\ ticket\ benefit\ for\ siblings|vogue\ ticket\ benefits\ for\ siblings|vogue\ ticket\ benefit\ for\ brothers|vogue\ ticket\ benefits\ for\ brothers|vogue\ ticket\ benefit\ for\ sisters|vogue\ ticket\ benefits\ for\ sisters|vogue\ ticket\ benefit\ for\ husbands|vogue\ ticket\ benefits\ for\ husbands|vogue\ ticket\ benefit\ for\ wives|vogue\ ticket\ benefits\ for\ wives|vogue\ ticket\ benefit\ for\ grandchildren|vogue\ ticket\ benefits\ for\ grandchildren|vogue\ ticket\ benefit\ for\ nieces|vogue\ ticket\ benefits\ for\ nieces|vogue\ ticket\ benefit\ for\ nephews|vogue\ ticket\ benefits\ for\ nephews|vogue\ ticket\ benefit\ for\ uncles|vogue\ ticket\ benefits\ for\ uncles|vogue\ ticket\ benefit\ for\ aunts|vogue\ ticket\ benefits\ for\ aunts|vogue\ ticket\ benefit\ for\ cousins|vogue\ ticket\ benefits\ for\ cousins|vogue\ ticket\ benefit\ wallet|vogue\ ticket\ benefits\ wallet|vogue\ ticket\ benefit\ gift|vogue\ ticket\ benefits\ gift|vogue\ ticket\ benefit\ coupon|vogue\ ticket\ benefits\ coupon|vogue\ ticket\ benefit\ deal|vogue\ ticket\ benefits\ deal|vogue\ ticket\ benefit\ credit\ card|vogue\ ticket\ benefits\ credit\ card|vogue\ ticket\ benefit\ gift\ card|vogue\ ticket\ benefits\ gift\ card|vogue\ ticket\ benefit\ \$2000|vogue\ ticket\ benefits\ \$2000|vogue\ ticket\ benefit\ worth\ \$2000|vogue\ ticket\ benefits\ worth\ \$2000|vogue\ ticket\ benefit\ up\ to\ \$2000|vogue\ ticket\ benefits\ up\ to\ \$2000|vogue\ ticket\ benefit\ \$325|vogue\ ticket\ benefits\ \$325|vogue\ ticket\ benefit\ \$375|vogue\ ticket\ benefits\ \$375|vogue\ ticket\ benefit…|vogue\ ticket\ benefits…|vogue\ ticket\ benefit\ …|vogue\ ticket\ benefits\ …|vogue\ ticket\ benefit\-|vogue\ ticket\ benefits\-|vogue\ ticket\ benefit\ \-|vogue\ ticket\ benefits\ \-|vogue\ ticket\ benefit–|vogue\ ticket\ benefits–|vogue\ ticket\ benefit—|vogue\ ticket\ benefits—|vogue\ ticket\ benefit\ wallet\ for\ employees|vogue\ ticket\ benefits\ wallet\ for\ employees|vogue\ ticket\ benefit\ wallet\ for\ staff|vogue\ ticket\ benefits\ wallet\ for\ staff|vogue\ ticket\ benefit\ for\ in\-laws|vogue\ ticket\ benefits\ for\ in\-laws|vogue\ ticket\ benefit\ for\ stepchildren|vogue\ ticket\ benefits\ for\ stepchildren|vogue\ ticket\ benefit\ for\ stepkids|vogue\ ticket\ benefits\ for\ stepkids|vogue\ ticket\ benefit\ for\ foster\ children|vogue\ ticket\ benefits\ for\ foster\ children|vogue\ ticket\ benefit\ for\ adopted\ children|vogue\ ticket\ benefits\ for\ adopted\ children|vogue\ ticket\ benefit\ for\ godchildren|vogue\ ticket\ benefits\ for\ godchildren|vogue\ ticket\ benefit\ for\ grandsons|vogue\ ticket\ benefits\ for\ grandsons|vogue\ ticket\ benefit\ for\ granddaughters|vogue\ ticket\ benefits\ for\ granddaughters|vogue\ ticket\ benefit\ for\ great\-grandchildren|vogue\ ticket\ benefits\ for\ great\-grandchildren|vogue\ ticket\ benefit\ for\ parents\-in\-law|vogue\ ticket\ benefits\ for\ parents\-in\-law|vogue\ ticket\ benefit\ for\ mothers\-in\-law|vogue\ ticket\ benefits\ for\ mothers\-in\-law|vogue\ ticket\ benefit\ for\ fathers\-in\-law|vogue\ ticket\ benefits\ for\ fathers\-in\-law|vogue\ ticket\ benefit\ for\ sisters\-in\-law|vogue\ ticket\ benefits\ for\ sisters\-in\-law|vogue\ ticket\ benefit\ for\ brothers\-in\-law|vogue\ ticket\ benefits\ for\ brothers\-in\-law|vogue\ ticket\ benefit\ check|vogue\ ticket\ benefits\ check|vogue\ ticket\ benefit\ payout|vogue\ ticket\ benefits\ payout|vogue\ ticket\ benefit\ app|vogue\ ticket\ benefits\ app|vogue\ ticket\ benefit\ portal|vogue\ ticket\ benefits\ portal|vogue\ ticket\ benefit\ account|vogue\ ticket\ benefits\ account|vogue\ ticket\ benefit\ balance|vogue\ ticket\ benefits\ balance|vogue\ ticket\ benefit\ \$2500|vogue\ ticket\ benefits\ \$2500|vogue\ ticket\ benefit\ worth\ \$2500|vogue\ ticket\ benefits\ worth\ \$2500|vogue\ ticket\ benefit\ up\ to\ \$2500|vogue\ ticket\ benefits\ up\ to\ \$2500|vogue\ ticket\ benefit\ \$100|vogue\ ticket\ benefits\ \$100|vogue\ ticket\ benefit\ \$425|vogue\ ticket\ benefits\ \$425|vogue\ ticket\ benefit\ \$475|vogue\ ticket\ benefits\ \$475|vogue\ ticket\ benefit\ each\ month|vogue\ ticket\ benefits\ each\ month|vogue\ ticket\ benefit\ every\ month|vogue\ ticket\ benefits\ every\ month|vogue\ ticket\ benefit\ each\ year|vogue\ ticket\ benefits\ each\ year|vogue\ ticket\ benefit\ every\ year|vogue\ ticket\ benefits\ every\ year|vogue\ ticket\ benefit\ each\ week|vogue\ ticket\ benefits\ each\ week|vogue\ ticket\ benefit\ every\ week|vogue\ ticket\ benefits\ every\ week|vogue\ ticket\ benefit\ each\ day|vogue\ ticket\ benefits\ each\ day|vogue\ ticket\ benefit\ every\ day|vogue\ ticket\ benefits\ every\ day|vogue\ ticket\ benefit\ per\ week|vogue\ ticket\ benefits\ per\ week|vogue\ ticket\ benefit\ per\ day|vogue\ ticket\ benefits\ per\ day|vogue\ ticket\ benefit;|vogue\ ticket\ benefits;|vogue\ ticket\ benefit,|vogue\ ticket\ benefits,|vogue\ ticket\ benefit\ check\ for\ employees|vogue\ ticket\ benefits\ check\ for\ employees|vogue\ ticket\ benefit\ account\ for\ staff|vogue\ ticket\ benefits\ account\ for\ staff|free\ vogue\ ticket\ benefits\ for\ all\ staff|free\ vogue\ ticket\ benefit\ for\ all\ employees|free\ vogue\ ticket\ benefits\ for\ all\ employees|free\ vogue\ ticket\ benefits\ for\ team|free\ vogue\ ticket\ benefit\ for\ volunteers|free\ vogue\ ticket\ benefits\ for\ volunteers|free\ vogue\ ticket\ benefit\ for\ workers|free\ vogue\ ticket\ benefits\ for\ workers|free\ vogue\ ticket\ benefit\ for\ everyone|free\ vogue\ ticket\ benefits\ for\ everyone|free\ vogue\ ticket\ benefit\ for\ team\ members|free\ vogue\ ticket\ benefits\ for\ team\ members|free\ vogue\ ticket\ benefit\ for\ colleagues|free\ vogue\ ticket\ benefits\ for\ colleagues|includes\ vogue\ ticket\ benefit\ for\ staff|includes\ vogue\ ticket\ benefits\ for\ staff|includes\ vogue\ ticket\ benefit\ for\ employees|includes\ vogue\ ticket\ benefits\ for\ employees|includes\ vogue\ ticket\ benefit\ for\ all\ staff|includes\ vogue\ ticket\ benefits\ for\ all\ staff|includes\ vogue\ ticket\ benefit\ for\ all\ employees|includes\ vogue\ ticket\ benefits\ for\ all\ employees|includes\ vogue\ ticket\ benefit\ for\ team|includes\ vogue\ ticket\ benefits\ for\ team|includes\ vogue\ ticket\ benefit\ for\ volunteers|includes\ vogue\ ticket\ benefits\ for\ volunteers|includes\ vogue\ ticket\ benefit\ for\ workers|includes\ vogue\ ticket\ benefits\ for\ workers|includes\ vogue\ ticket\ benefit\ for\ everyone|includes\ vogue\ ticket\ benefits\ for\ everyone|includes\ vogue\ ticket\ benefit\ for\ team\ members|includes\ vogue\ ticket\ benefits\ for\ team\ members|includes\ vogue\ ticket\ benefit\ for\ colleagues|includes\ vogue\ ticket\ benefits\ for\ colleagues|with\ vogue\ ticket\ benefit\ for\ staff|with\ vogue\ ticket\ benefits\ for\ staff|with\ vogue\ ticket\ benefit\ for\ employees|with\ vogue\ ticket\ benefits\ for\ employees|with\ vogue\ ticket\ benefit\ for\ all\ staff|with\ vogue\ ticket\ benefits\ for\ all\ staff|with\ vogue\ ticket\ benefit\ for\ all\ employees|with\ vogue\ ticket\ benefits\ for\ all\ employees|with\ vogue\ ticket\ benefit\ for\ team|with\ vogue\ ticket\ benefits\ for\ team|with\ vogue\ ticket\ benefit\ for\ volunteers|with\ vogue\ ticket\ benefits\ for\ volunteers|with\ vogue\ ticket\ benefit\ for\ workers|with\ vogue\ ticket\ benefits\ for\ workers|with\ vogue\ ticket\ benefit\ for\ everyone|with\ vogue\ ticket\ benefits\ for\ everyone|with\ vogue\ ticket\ benefit\ for\ team\ members|with\ vogue\ ticket\ benefits\ for\ team\ members|with\ vogue\ ticket\ benefit\ for\ colleagues|with\ vogue\ ticket\ benefits\ for\ colleagues|our\ vogue\ ticket\ benefits\ for\ employees|our\ vogue\ ticket\ benefit\ for\ all\ staff|our\ vogue\ ticket\ benefits\ for\ all\ staff|our\ vogue\ ticket\ benefit\ for\ all\ employees|our\ vogue\ ticket\ benefits\ for\ all\ employees|our\ vogue\ ticket\ benefits\ for\ team|our\ vogue\ ticket\ benefit\ for\ volunteers|our\ vogue\ ticket\ benefits\ for\ volunteers|our\ vogue\ ticket\ benefit\ for\ workers|our\ vogue\ ticket\ benefits\ for\ workers|our\ vogue\ ticket\ benefit\ for\ everyone|our\ vogue\ ticket\ benefits\ for\ everyone|our\ vogue\ ticket\ benefit\ for\ team\ members|our\ vogue\ ticket\ benefits\ for\ team\ members|our\ vogue\ ticket\ benefit\ for\ colleagues|our\ vogue\ ticket\ benefits\ for\ colleagues|your\ vogue\ ticket\ benefits\ for\ staff|your\ vogue\ ticket\ benefit\ for\ employees|your\ vogue\ ticket\ benefits\ for\ employees|your\ vogue\ ticket\ benefit\ for\ all\ staff|your\ vogue\ ticket\ benefits\ for\ all\ staff|your\ vogue\ ticket\ benefit\ for\ all\ employees|your\ vogue\ ticket\ benefits\ for\ all\ employees|your\ vogue\ ticket\ benefit\ for\ team|your\ vogue\ ticket\ benefits\ for\ team|your\ vogue\ ticket\ benefit\ for\ volunteers|your\ vogue\ ticket\ benefits\ for\ volunteers|your\ vogue\ ticket\ benefit\ for\ workers|your\ vogue\ ticket\ benefits\ for\ workers|your\ vogue\ ticket\ benefit\ for\ everyone|your\ vogue\ ticket\ benefits\ for\ everyone|your\ vogue\ ticket\ benefit\ for\ team\ members|your\ vogue\ ticket\ benefits\ for\ team\ members|your\ vogue\ ticket\ benefit\ for\ colleagues|your\ vogue\ ticket\ benefits\ for\ colleagues|vogue\ ticket\ benefit\ for\ widows|vogue\ ticket\ benefits\ for\ widows|vogue\ ticket\ benefit\ for\ widowers|vogue\ ticket\ benefits\ for\ widowers|vogue\ ticket\ benefit\ for\ orphans|vogue\ ticket\ benefits\ for\ orphans|vogue\ ticket\ benefit\ for\ foster\ parents|vogue\ ticket\ benefits\ for\ foster\ parents|vogue\ ticket\ benefit\ for\ single\ parents|vogue\ ticket\ benefits\ for\ single\ parents|vogue\ ticket\ benefit\ for\ new\ parents|vogue\ ticket\ benefits\ for\ new\ parents|vogue\ ticket\ benefit\ for\ expecting\ mothers|vogue\ ticket\ benefits\ for\ expecting\ mothers|vogue\ ticket\ benefit\ for\ pregnant\ women|vogue\ ticket\ benefits\ for\ pregnant\ women|vogue\ ticket\ benefit\ helpline|vogue\ ticket\ benefits\ helpline|vogue\ ticket\ benefit\ hotline|vogue\ ticket\ benefits\ hotline|vogue\ ticket\ benefit\ center|vogue\ ticket\ benefits\ center|vogue\ ticket\ benefit\ centre|vogue\ ticket\ benefits\ centre|vogue\ ticket\ benefit\ office|vogue\ ticket\ benefits\ office|vogue\ ticket\ benefit\ desk|vogue\ ticket\ benefits\ desk|vogue\ ticket\ benefit\ line|vogue\ ticket\ benefits\ line|vogue\ ticket\ benefit\ \$3000|vogue\ ticket\ benefits\ \$3000|vogue\ ticket\ benefit\ worth\ \$3000|vogue\ ticket\ benefits\ worth\ \$3000|vogue\ ticket\ benefit\ up\ to\ \$3000|vogue\ ticket\ benefits\ up\ to\ \$3000|vogue\ ticket\ benefit\ \$525|vogue\ ticket\ benefits\ \$525|vogue\ ticket\ benefit\ \$575|vogue\ ticket\ benefits\ \$575|vogue\ ticket\ benefit\ twice\ a\ month|vogue\ ticket\ benefits\ twice\ a\ month|vogue\ ticket\ benefit\ twice\ a\ year|vogue\ ticket\ benefits\ twice\ a\ year|vogue\ ticket\ benefit\ once\ a\ month|vogue\ ticket\ benefits\ once\ a\ month|vogue\ ticket\ benefit\ once\ a\ year|vogue\ ticket\ benefits\ once\ a\ year|vogue\ ticket\ benefit\.\.|vogue\ ticket\ benefits\.\.|free\ vogue\-ticket\ benefit|free\ vogue\-ticket\ benefits|includes\ vogue\-ticket\ benefit|includes\ vogue\-ticket\ benefits|with\ vogue\-ticket\ benefit|with\ vogue\-ticket\ benefits|our\ vogue\-ticket\ benefit|our\ vogue\-ticket\ benefits|your\ vogue\-ticket\ benefit|your\ vogue\-ticket\ benefits|a\ vogue\-ticket\ benefits|the\ vogue\-ticket\ benefit|monthly\ vogue\-ticket\ benefit|monthly\ vogue\-ticket\ benefits|annual\ vogue\-ticket\ benefit|annual\ vogue\-ticket\ benefits|generous\ vogue\-ticket\ benefit|generous\ vogue\-ticket\ benefits|paid\ vogue\-ticket\ benefit|paid\ vogue\-ticket\ benefits|vogue\-ticket\ benefits\ for\ employees|vogue\-ticket\ benefits\ for\ all\ staff|vogue\-ticket\ benefits\ for\ all\ employees|vogue\-ticket\ benefits\ for\ team|vogue\-ticket\ benefit\ for\ volunteers|vogue\-ticket\ benefits\ for\ volunteers|vogue\-ticket\ benefit\ for\ workers|vogue\-ticket\ benefits\ for\ workers|vogue\-ticket\ benefit\ for\ everyone|vogue\-ticket\ benefits\ for\ everyone|vogue\-ticket\ benefit\ for\ team\ members|vogue\-ticket\ benefits\ for\ team\ members|vogue\-ticket\ benefit\ for\ colleagues|vogue\-ticket\ benefits\ for\ colleagues|vogue\-ticket\ benefit\ for\ contractors|vogue\-ticket\ benefits\ for\ contractors|vogue\-ticket\ benefit\ for\ interns|vogue\-ticket\ benefits\ for\ interns|vogue\-ticket\ benefit\ package|vogue\-ticket\ benefits\ package|vogue\-ticket\ benefit\ scheme|vogue\-ticket\ benefits\ scheme|vogue\-ticket\ benefit\ policy|vogue\-ticket\ benefits\ policy|vogue\-ticket\ benefit\ perk|vogue\-ticket\ benefits\ perk|vogue\-ticket\ benefit\ options|vogue\-ticket\ benefits\ options|vogue\ ticket\ benefit\ \$3500|vogue\ ticket\ benefits\ \$3500|vogue\ ticket\ benefit\ worth\ \$3500|vogue\ ticket\ benefits\ worth\ \$3500|vogue\ ticket\ benefit\ up\ to\ \$3500|vogue\ ticket\ benefits\ up\ to\ \$3500|vogue\ ticket\ benefit\ \$625|vogue\ ticket\ benefits\ \$625|vogue\ ticket\ benefit\ \$675|vogue\ ticket\ benefits\ \$675|vogue\ ticket\ benefit\ for\ stepparents|vogue\ ticket\ benefits\ for\ stepparents|vogue\ ticket\ benefit\ for\ stepmothers|vogue\ ticket\ benefits\ for\ stepmothers|vogue\ ticket\ benefit\ for\ stepfathers|vogue\ ticket\ benefits\ for\ stepfathers|vogue\ ticket\ benefit\ for\ godparents|vogue\ ticket\ benefits\ for\ godparents|vogue\ ticket\ benefit\ for\ godmothers|vogue\ ticket\ benefits\ for\ godmothers|vogue\ ticket\ benefit\ for\ godfathers|vogue\ ticket\ benefits\ for\ godfathers|vogue\ ticket\ benefit\ for\ boyfriends|vogue\ ticket\ benefits\ for\ boyfriends|vogue\ ticket\ benefit\ for\ girlfriends|vogue\ ticket\ benefits\ for\ girlfriends|vogue\ ticket\ benefit\ marketplace|vogue\ ticket\ benefits\ marketplace|vogue\ ticket\ benefit\ store|vogue\ ticket\ benefits\ store|vogue\ ticket\ benefit\ shop|vogue\ ticket\ benefits\ shop|vogue\ ticket\ benefit\ catalog|vogue\ ticket\ benefits\ catalog|vogue\ ticket\ benefit\ catalogue|vogue\ ticket\ benefits\ catalogue|vogue\ ticket\ benefit\ directory|vogue\ ticket\ benefits\ directory|vogue\ ticket\ benefit\ guide|vogue\ ticket\ benefits\ guide|vogue\ ticket\ benefit\ handbook|vogue\ ticket\ benefits\ handbook|vogue\ ticket\ benefit\ every\ other\ month|vogue\ ticket\ benefits\ every\ other\ month|vogue\ ticket\ benefit\ every\ other\ year|vogue\ ticket\ benefits\ every\ other\ year|vogue\ ticket\ benefit\ every\ other\ week|vogue\ ticket\ benefits\ every\ other\ week|vogue\ ticket\ benefit\ twice\ weekly|vogue\ ticket\ benefits\ twice\ weekly|vogue\ ticket\ benefit\ twice\ monthly|vogue\ ticket\ benefits\ twice\ monthly|vogue\ ticket\ benefit\ twice\ yearly|vogue\ ticket\ benefits\ twice\ yearly|vogue\ ticket\ benefit\ once\ weekly|vogue\ ticket\ benefits\ once\ weekly|vogue\ ticket\ benefits\.\.\.|"vogue\ ticket\ benefit"|"vogue\ ticket\ benefits"|'vogue\ ticket\ benefit'|'vogue\ ticket\ benefits'|“vogue\ ticket\ benefit”|“vogue\ ticket\ benefits”|‘vogue\ ticket\ benefit’|‘vogue\ ticket\ benefits’|\[vogue\ ticket\ benefit\]|\[vogue\ ticket\ benefits\]|\{vogue\ ticket\ benefit\}|\{vogue\ ticket\ benefits\}|«vogue\ ticket\ benefit»|«vogue\ ticket\ benefits»|\(vogue\ ticket\ benefit|\(vogue\ ticket\ benefits|\[vogue\ ticket\ benefit|\[vogue\ ticket\ benefits|vogue​\ ticket\ benefit|vogue​\ ticket\ benefits|vogue\ ticket\ bene​fit|vogue\ ticket\ bene​fits|vogue‌\ ticket\ benefit|vogue‌\ ticket\ benefits|vogue\ ticket\ bene‌fit|vogue\ ticket\ bene‌fits|vogue‍\ ticket\ benefit|vogue‍\ ticket\ benefits|vogue\ ticket\ bene‍fit|vogue\ ticket\ bene‍fits|vogue­\ ticket\ benefit|vogue­\ ticket\ benefits|vogue\ ticket\ bene­fit|vogue\ ticket\ bene­fits|vogue⁠\ ticket\ benefit|vogue⁠\ ticket\ benefits|vogue\ ticket\ bene⁠fit|vogue\ ticket\ bene⁠fits|vogue﻿\ ticket\ benefit|vogue﻿\ ticket\ benefits|vogue\ ticket\ bene﻿fit|vogue\ ticket\ bene﻿fits|vogue\ ticket\ benefit\ \&\ perks|vogue\ ticket\ benefits\ \&\ perks|vogue\ ticket\ benefit\ \+\ perks|vogue\ ticket\ benefits\ \+\ perks|vogue\ ticket\ benefit\ \&\ benefits|vogue\ ticket\ benefits\ \&\ benefits|vogue\ ticket\ benefit\ \+\ benefits|vogue\ ticket\ benefits\ \+\ benefits|vogue\ ticket\ benefit\ \&\ extras|vogue\ ticket\ benefits\ \&\ extras|vogue\ ticket\ benefit\ \+\ extras|vogue\ ticket\ benefits\ \+\ extras|plus\ vogue\ ticket\ benefit|plus\ vogue\ ticket\ benefits|plus\ vogue\ ticket\ benefit\ program|plus\ vogue\ ticket\ benefits\ program|also\ vogue\ ticket\ benefit|also\ vogue\ ticket\ benefits|also\ vogue\ ticket\ benefit\ program|also\ vogue\ ticket\ benefits\ program|our\ vogue\ ticket\ benefit\ scheme|our\ vogue\ ticket\ benefits\ scheme|our\ vogue\ ticket\ benefit\ perk|our\ vogue\ ticket\ benefits\ perk|your\ vogue\ ticket\ benefits\ program|your\ vogue\ ticket\ benefits\ plan|your\ vogue\ ticket\ benefit\ package|your\ vogue\ ticket\ benefits\ package|your\ vogue\ ticket\ benefit\ scheme|your\ vogue\ ticket\ benefits\ scheme|your\ vogue\ ticket\ benefit\ perk|your\ vogue\ ticket\ benefits\ perk|the\ vogue\ ticket\ benefits\ program|the\ vogue\ ticket\ benefits\ scheme|the\ vogue\ ticket\ benefits\ perk|a\ vogue\ ticket\ benefits\ scheme|a\ vogue\ ticket\ benefits\ perk|free\ vogue\ ticket\ benefit\ package|free\ vogue\ ticket\ benefits\ package|free\ vogue\ ticket\ benefit\ scheme|free\ vogue\ ticket\ benefits\ scheme|free\ vogue\ ticket\ benefit\ perk|free\ vogue\ ticket\ benefits\ perk|staff\ vogue\ ticket\ benefits\ program|staff\ vogue\ ticket\ benefit\ plan|staff\ vogue\ ticket\ benefits\ plan|staff\ vogue\ ticket\ benefit\ package|staff\ vogue\ ticket\ benefits\ package|staff\ vogue\ ticket\ benefit\ scheme|staff\ vogue\ ticket\ benefits\ scheme|staff\ vogue\ ticket\ benefit\ perk|staff\ vogue\ ticket\ benefits\ perk|employee\ vogue\ ticket\ benefits\ plan|employee\ vogue\ ticket\ benefit\ package|employee\ vogue\ ticket\ benefits\ package|employee\ vogue\ ticket\ benefit\ scheme|employee\ vogue\ ticket\ benefits\ scheme|employee\ vogue\ ticket\ benefit\ perk|employee\ vogue\ ticket\ benefits\ perk|monthly\ vogue\ ticket\ benefit\ scheme|monthly\ vogue\ ticket\ benefits\ scheme|monthly\ vogue\ ticket\ benefit\ perk|monthly\ vogue\ ticket\ benefits\ perk|annual\ vogue\ ticket\ benefits\ program|annual\ vogue\ ticket\ benefits\ plan|annual\ vogue\ ticket\ benefits\ package|annual\ vogue\ ticket\ benefit\ scheme|annual\ vogue\ ticket\ benefits\ scheme|annual\ vogue\ ticket\ benefit\ perk|annual\ vogue\ ticket\ benefits\ perk|generous\ vogue\ ticket\ benefits\ plan|generous\ vogue\ ticket\ benefits\ package|generous\ vogue\ ticket\ benefit\ scheme|generous\ vogue\ ticket\ benefits\ scheme|generous\ vogue\ ticket\ benefit\ perk|generous\ vogue\ ticket\ benefits\ perk|paid\ vogue\ ticket\ benefit\ program|paid\ vogue\ ticket\ benefits\ program|paid\ vogue\ ticket\ benefit\ plan|paid\ vogue\ ticket\ benefits\ plan|paid\ vogue\ ticket\ benefit\ package|paid\ vogue\ ticket\ benefits\ package|paid\ vogue\ ticket\ benefit\ scheme|paid\ vogue\ ticket\ benefits\ scheme|paid\ vogue\ ticket\ benefit\ perk|paid\ vogue\ ticket\ benefits\ perk|includes\ vogue\ ticket\ benefits\ program|includes\ vogue\ ticket\ benefit\ plan|includes\ vogue\ ticket\ benefits\ plan|includes\ vogue\ ticket\ benefit\ package|includes\ vogue\ ticket\ benefits\ package|includes\ vogue\ ticket\ benefit\ scheme|includes\ vogue\ ticket\ benefits\ scheme|includes\ vogue\ ticket\ benefit\ perk|includes\ vogue\ ticket\ benefits\ perk|with\ vogue\ ticket\ benefit\ program|with\ vogue\ ticket\ benefits\ program|with\ vogue\ ticket\ benefit\ plan|with\ vogue\ ticket\ benefits\ plan|with\ vogue\ ticket\ benefit\ package|with\ vogue\ ticket\ benefits\ package|with\ vogue\ ticket\ benefit\ scheme|with\ vogue\ ticket\ benefits\ scheme|with\ vogue\ ticket\ benefit\ perk|with\ vogue\ ticket\ benefits\ perk|vogue\ ticket\ benefit\ for\ fiances|vogue\ ticket\ benefits\ for\ fiances|vogue\ ticket\ benefit\ for\ fiancees|vogue\ ticket\ benefits\ for\ fiancees|vogue\ ticket\ benefit\ for\ roommates|vogue\ ticket\ benefits\ for\ roommates|vogue\ ticket\ benefit\ for\ housemates|vogue\ ticket\ benefits\ for\ housemates|vogue\ ticket\ benefit\ for\ neighbors|vogue\ ticket\ benefits\ for\ neighbors|vogue\ ticket\ benefit\ for\ neighbours|vogue\ ticket\ benefits\ for\ neighbours|vogue\ ticket\ benefit\ for\ guests|vogue\ ticket\ benefits\ for\ guests|vogue\ ticket\ benefit\ for\ visitors|vogue\ ticket\ benefits\ for\ visitors|vogue\ ticket\ benefit\ lounge|vogue\ ticket\ benefits\ lounge|vogue\ ticket\ benefit\ room|vogue\ ticket\ benefits\ room|vogue\ ticket\ benefit\ space|vogue\ ticket\ benefits\ space|vogue\ ticket\ benefit\ area|vogue\ ticket\ benefits\ area|vogue\ ticket\ benefit\ zone|vogue\ ticket\ benefits\ zone|vogue\ ticket\ benefit\ corner|vogue\ ticket\ benefits\ corner|vogue\ ticket\ benefit\ hub|vogue\ ticket\ benefits\ hub|vogue\ ticket\ benefit\ club|vogue\ ticket\ benefits\ club|vogue\ ticket\ benefit\ \$4000|vogue\ ticket\ benefits\ \$4000|vogue\ ticket\ benefit\ worth\ \$4000|vogue\ ticket\ benefits\ worth\ \$4000|vogue\ ticket\ benefit\ up\ to\ \$4000|vogue\ ticket\ benefits\ up\ to\ \$4000|vogue\ ticket\ benefit\ \$725|vogue\ ticket\ benefits\ \$725|vogue\ ticket\ benefit\ \$775|vogue\ ticket\ benefits\ \$775|vogue\ ticket\ benefit\ every\ fortnight|vogue\ ticket\ benefits\ every\ fortnight|vogue\ ticket\ benefit\ fortnightly|vogue\ ticket\ benefits\ fortnightly|vogue\ ticket\ benefit\ biweekly|vogue\ ticket\ benefits\ biweekly|vogue\ ticket\ benefit\ every\ two\ weeks|vogue\ ticket\ benefits\ every\ two\ weeks|vogue\ ticket\ benefit\ every\ two\ months|vogue\ ticket\ benefits\ every\ two\ months|vogue\ ticket\ benefit\~|vogue\ ticket\ benefits\~|vogue\ ticket\ benefit\*|vogue\ ticket\ benefits\*|vogue\ ticket\ benefit\ for\ landlords|vogue\ ticket\ benefits\ for\ landlords|vogue\ ticket\ benefit\ for\ landladies|vogue\ ticket\ benefits\ for\ landladies|vogue\ ticket\ benefit\ for\ tenants|vogue\ ticket\ benefits\ for\ tenants|vogue\ ticket\ benefit\ for\ renters|vogue\ ticket\ benefits\ for\ renters|vogue\ ticket\ benefit\ for\ homeowners|vogue\ ticket\ benefits\ for\ homeowners|vogue\ ticket\ benefit\ for\ residents|vogue\ ticket\ benefits\ for\ residents|vogue\ ticket\ benefit\ for\ occupants|vogue\ ticket\ benefits\ for\ occupants|vogue\ ticket\ benefit\ for\ dwellers|vogue\ ticket\ benefits\ for\ dwellers|vogue\ ticket\ benefit\ for\ lodgers|vogue\ ticket\ benefits\ for\ lodgers|vogue\ ticket\ benefit\ for\ boarders|vogue\ ticket\ benefits\ for\ boarders|vogue\ ticket\ benefit\ arena|vogue\ ticket\ benefits\ arena|vogue\ ticket\ benefit\ stadium|vogue\ ticket\ benefits\ stadium|vogue\ ticket\ benefit\ venue|vogue\ ticket\ benefits\ venue|vogue\ ticket\ benefit\ campus|vogue\ ticket\ benefits\ campus|vogue\ ticket\ benefit\ facility|vogue\ ticket\ benefits\ facility|vogue\ ticket\ benefit\ complex|vogue\ ticket\ benefits\ complex|vogue\ ticket\ benefit\ pavilion|vogue\ ticket\ benefits\ pavilion|vogue\ ticket\ benefit\ terrace|vogue\ ticket\ benefits\ terrace|vogue\ ticket\ benefit\ balcony|vogue\ ticket\ benefits\ balcony|vogue\ ticket\ benefit\ deck|vogue\ ticket\ benefits\ deck|vogue\ ticket\ benefit\ patio|vogue\ ticket\ benefits\ patio|vogue\ ticket\ benefit\ \$4500|vogue\ ticket\ benefits\ \$4500|vogue\ ticket\ benefit\ worth\ \$4500|vogue\ ticket\ benefits\ worth\ \$4500|vogue\ ticket\ benefit\ up\ to\ \$4500|vogue\ ticket\ benefits\ up\ to\ \$4500|vogue\ ticket\ benefit\ \$825|vogue\ ticket\ benefits\ \$825|vogue\ ticket\ benefit\ \$875|vogue\ ticket\ benefits\ \$875|vogue\ ticket\ benefit\ each\ quarter|vogue\ ticket\ benefits\ each\ quarter|vogue\ ticket\ benefit\ per\ quarter|vogue\ ticket\ benefits\ per\ quarter|vogue\ ticket\ benefit\ every\ semester|vogue\ ticket\ benefits\ every\ semester|vogue\ ticket\ benefit\ each\ semester|vogue\ ticket\ benefits\ each\ semester|vogue\ ticket\ benefit\ per\ semester|vogue\ ticket\ benefits\ per\ semester|vogue\ ticket\ benefit\ every\ trimester|vogue\ ticket\ benefits\ every\ trimester|vogue\ ticket\ benefit\^|vogue\ ticket\ benefits\^|vogue\ ticket\ benefit\#|vogue\ ticket\ benefits\#|vogue\ ticket\ benefit@|vogue\ ticket\ benefits@|•vogue\ ticket\ benefit|•vogue\ ticket\ benefits|\*\ vogue\ ticket\ benefit|\*\ vogue\ ticket\ benefits|>\ vogue\ ticket\ benefit|>\ vogue\ ticket\ benefits|—\ vogue\ ticket\ benefit|—\ vogue\ ticket\ benefits|–\ vogue\ ticket\ benefit|–\ vogue\ ticket\ benefits|enjoy\ vogue\ ticket\ benefit|enjoy\ vogue\ ticket\ benefits|enjoy\ vogue\ ticket\ benefit\ program|enjoy\ vogue\ ticket\ benefits\ program|get\ vogue\ ticket\ benefit|get\ vogue\ ticket\ benefits|get\ vogue\ ticket\ benefit\ program|get\ vogue\ ticket\ benefits\ program|receive\ vogue\ ticket\ benefit|receive\ vogue\ ticket\ benefits|receive\ vogue\ ticket\ benefit\ program|receive\ vogue\ ticket\ benefits\ program|offering\ vogue\ ticket\ benefit|offering\ vogue\ ticket\ benefits|offering\ vogue\ ticket\ benefit\ program|offering\ vogue\ ticket\ benefits\ program|providing\ vogue\ ticket\ benefit|providing\ vogue\ ticket\ benefits|providing\ vogue\ ticket\ benefit\ program|providing\ vogue\ ticket\ benefits\ program|featuring\ vogue\ ticket\ benefit|featuring\ vogue\ ticket\ benefits|featuring\ vogue\ ticket\ benefit\ program|featuring\ vogue\ ticket\ benefits\ program|vogue\ ticket\ benefit\ \&\ rewards|vogue\ ticket\ benefits\ \&\ rewards|vogue\ ticket\ benefit\ \+\ rewards|vogue\ ticket\ benefits\ \+\ rewards|vogue\ ticket\ benefit\ \&\ savings|vogue\ ticket\ benefits\ \&\ savings|vogue\ ticket\ benefit\ \+\ savings|vogue\ ticket\ benefits\ \+\ savings|vogue\ ticket\ benefit\ \&\ discounts|vogue\ ticket\ benefits\ \&\ discounts|vogue\ ticket\ benefit\ \+\ discounts|vogue\ ticket\ benefits\ \+\ discounts|‹vogue\ ticket\ benefit›|‹vogue\ ticket\ benefits›|„vogue\ ticket\ benefit“|„vogue\ ticket\ benefits“|〈vogue\ ticket\ benefit〉|〈vogue\ ticket\ benefits〉|​vogue\ ticket\ benefit|​vogue\ ticket\ benefits|vogue\ ticket\ benefit​|vogue\ ticket\ benefits​|⁠vogue\ ticket\ benefit|⁠vogue\ ticket\ benefits|vogue\ ticket\ benefit⁠|vogue\ ticket\ benefits⁠|﻿vogue\ ticket\ benefit|﻿vogue\ ticket\ benefits|vogue\ ticket\ benefit﻿|vogue\ ticket\ benefits﻿|great\ vogue\ ticket\ benefit|great\ vogue\ ticket\ benefits|great\ vogue\ ticket\ benefit\ program|discounted\ vogue\ ticket\ benefit|discounted\ vogue\ ticket\ benefits|discounted\ vogue\ ticket\ benefit\ program|employer\-paid\ vogue\ ticket\ benefit|employer\-paid\ vogue\ ticket\ benefits|employer\-paid\ vogue\ ticket\ benefit\ program|company\-paid\ vogue\ ticket\ benefit|company\-paid\ vogue\ ticket\ benefits|company\-paid\ vogue\ ticket\ benefit\ program|exclusive\ vogue\ ticket\ benefit|exclusive\ vogue\ ticket\ benefits|exclusive\ vogue\ ticket\ benefit\ program|premium\ vogue\ ticket\ benefit|premium\ vogue\ ticket\ benefits|premium\ vogue\ ticket\ benefit\ program|vogue\ ticket\ benefit\ after\ probation|vogue\ ticket\ benefits\ after\ probation|vogue\ ticket\ benefit\ for\ part\-time\ employees|vogue\ ticket\ benefits\ for\ part\-time\ employees|vogue\ ticket\ benefit\ for\ full\-time\ employees|vogue\ ticket\ benefits\ for\ full\-time\ employees|vogue\ ticket\ benefit\?\?|vogue\ ticket\ benefits\?\?|vogue\ ticket\ benefits!\?|vogue\ ticket\ benefit\ for\ customers|vogue\ ticket\ benefits\ for\ customers|vogue\ ticket\ benefit\ for\ clients|vogue\ ticket\ benefits\ for\ clients|vogue\ ticket\ benefits\ for\ members|vogue\ ticket\ benefit\ for\ subscribers|vogue\ ticket\ benefits\ for\ subscribers|vogue\ ticket\ benefit\ for\ patrons|vogue\ ticket\ benefits\ for\ patrons|vogue\ ticket\ benefit\ for\ shoppers|vogue\ ticket\ benefits\ for\ shoppers|vogue\ ticket\ benefit\ for\ buyers|vogue\ ticket\ benefits\ for\ buyers|vogue\ ticket\ benefit\ for\ users|vogue\ ticket\ benefits\ for\ users|vogue\ ticket\ benefit\ studio|vogue\ ticket\ benefits\ studio|vogue\ ticket\ benefit\ gymnasium|vogue\ ticket\ benefits\ gymnasium|vogue\ ticket\ benefit\ courtyard|vogue\ ticket\ benefits\ courtyard|vogue\ ticket\ benefit\ garden|vogue\ ticket\ benefits\ garden|vogue\ ticket\ benefit\ rooftop|vogue\ ticket\ benefits\ rooftop|vogue\ ticket\ benefit\ clubhouse|vogue\ ticket\ benefits\ clubhouse|vogue\ ticket\ benefit\ lodge|vogue\ ticket\ benefits\ lodge|vogue\ ticket\ benefit\ resort|vogue\ ticket\ benefits\ resort|vogue\ ticket\ benefit\ \$5000|vogue\ ticket\ benefits\ \$5000|vogue\ ticket\ benefit\ worth\ \$5000|vogue\ ticket\ benefits\ worth\ \$5000|vogue\ ticket\ benefit\ up\ to\ \$5000|vogue\ ticket\ benefits\ up\ to\ \$5000|vogue\ ticket\ benefit\ \$925|vogue\ ticket\ benefits\ \$925|vogue\ ticket\ benefit\ \$975|vogue\ ticket\ benefits\ \$975|vogue\ ticket\ benefit\ per\ annum|vogue\ ticket\ benefits\ per\ annum|vogue\ ticket\ benefit\ each\ trimester|vogue\ ticket\ benefits\ each\ trimester|vogue\ ticket\ benefit\ per\ trimester|vogue\ ticket\ benefits\ per\ trimester|vogue\ ticket\ benefit\ every\ academic\ year|vogue\ ticket\ benefits\ every\ academic\ year|vogue\ ticket\ benefit\ each\ academic\ year|vogue\ ticket\ benefits\ each\ academic\ year|claim\ vogue\ ticket\ benefit|claim\ vogue\ ticket\ benefits|redeem\ vogue\ ticket\ benefit|redeem\ vogue\ ticket\ benefits|unlock\ vogue\ ticket\ benefit|unlock\ vogue\ ticket\ benefits|access\ vogue\ ticket\ benefit|access\ vogue\ ticket\ benefits|explore\ vogue\ ticket\ benefit|explore\ vogue\ ticket\ benefits|discover\ vogue\ ticket\ benefit|discover\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ \&\ bonuses|vogue\ ticket\ benefits\ \&\ bonuses|vogue\ ticket\ benefit\ \+\ bonuses|vogue\ ticket\ benefits\ \+\ bonuses|vogue\ ticket\ benefit\ \&\ offers|vogue\ ticket\ benefits\ \&\ offers|vogue\ ticket\ benefit\ \+\ offers|vogue\ ticket\ benefits\ \+\ offers|vogue\ ticket\ benefit\ \&\ deals|vogue\ ticket\ benefits\ \&\ deals|vogue\ ticket\ benefit\ \+\ deals|vogue\ ticket\ benefits\ \+\ deals|《vogue\ ticket\ benefit》|《vogue\ ticket\ benefits》|「vogue\ ticket\ benefit」|「vogue\ ticket\ benefits」|【vogue\ ticket\ benefit】|【vogue\ ticket\ benefits】|vogue\ ticket\ benefit%|vogue\ ticket\ benefits%|amazing\ vogue\ ticket\ benefit|amazing\ vogue\ ticket\ benefits|amazing\ vogue\ ticket\ benefit\ program|wonderful\ vogue\ ticket\ benefit|wonderful\ vogue\ ticket\ benefits|wonderful\ vogue\ ticket\ benefit\ program|outstanding\ vogue\ ticket\ benefit|outstanding\ vogue\ ticket\ benefits|outstanding\ vogue\ ticket\ benefit\ program|exceptional\ vogue\ ticket\ benefit|exceptional\ vogue\ ticket\ benefits|exceptional\ vogue\ ticket\ benefit\ program|special\ vogue\ ticket\ benefit|special\ vogue\ ticket\ benefits|special\ vogue\ ticket\ benefit\ program|unique\ vogue\ ticket\ benefit|unique\ vogue\ ticket\ benefits|unique\ vogue\ ticket\ benefit\ program|\$200\ vogue\ ticket\ benefit|\$200\ vogue\ ticket\ benefits|\$500\ vogue\ ticket\ benefit|\$500\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ up\ to\ \$500|vogue\ ticket\ benefits\ up\ to\ \$500|vogue\ ticket\ benefit\ on\ fridays|vogue\ ticket\ benefits\ on\ fridays|vogue\ ticket\ benefit\ on\ weekends|vogue\ ticket\ benefits\ on\ weekends|vogue\ ticket\ benefit\ every\ friday|vogue\ ticket\ benefit\ each\ friday|vogue\ ticket\ benefit\ for\ athletes|vogue\ ticket\ benefits\ for\ athletes|vogue\ ticket\ benefit\ for\ players|vogue\ ticket\ benefits\ for\ players|vogue\ ticket\ benefit\ for\ coaches|vogue\ ticket\ benefits\ for\ coaches|vogue\ ticket\ benefit\ for\ referees|vogue\ ticket\ benefits\ for\ referees|vogue\ ticket\ benefit\ for\ spectators|vogue\ ticket\ benefits\ for\ spectators|vogue\ ticket\ benefit\ for\ fans|vogue\ ticket\ benefits\ for\ fans|vogue\ ticket\ benefit\ for\ supporters|vogue\ ticket\ benefits\ for\ supporters|vogue\ ticket\ benefit\ field|vogue\ ticket\ benefits\ field|vogue\ ticket\ benefit\ court|vogue\ ticket\ benefits\ court|vogue\ ticket\ benefit\ pitch|vogue\ ticket\ benefits\ pitch|vogue\ ticket\ benefit\ rink|vogue\ ticket\ benefits\ rink|vogue\ ticket\ benefit\ pool|vogue\ ticket\ benefits\ pool|vogue\ ticket\ benefit\ track|vogue\ ticket\ benefits\ track|vogue\ ticket\ benefit\ trail|vogue\ ticket\ benefits\ trail|vogue\ ticket\ benefit\ beach|vogue\ ticket\ benefits\ beach|vogue\ ticket\ benefit\ \$5500|vogue\ ticket\ benefits\ \$5500|vogue\ ticket\ benefit\ worth\ \$5500|vogue\ ticket\ benefits\ worth\ \$5500|vogue\ ticket\ benefit\ up\ to\ \$5500|vogue\ ticket\ benefits\ up\ to\ \$5500|vogue\ ticket\ benefit\ \$1025|vogue\ ticket\ benefits\ \$1025|vogue\ ticket\ benefit\ \$1075|vogue\ ticket\ benefits\ \$1075|vogue\ ticket\ benefit\ each\ season|vogue\ ticket\ benefits\ each\ season|vogue\ ticket\ benefit\ per\ season|vogue\ ticket\ benefits\ per\ season|vogue\ ticket\ benefit\ every\ term|vogue\ ticket\ benefits\ every\ term|vogue\ ticket\ benefit\ each\ term|vogue\ ticket\ benefits\ each\ term|vogue\ ticket\ benefit\ per\ term|vogue\ ticket\ benefits\ per\ term|join\ vogue\ ticket\ benefit|join\ vogue\ ticket\ benefits|try\ vogue\ ticket\ benefit|try\ vogue\ ticket\ benefits|book\ vogue\ ticket\ benefit|book\ vogue\ ticket\ benefits|reserve\ vogue\ ticket\ benefit|reserve\ vogue\ ticket\ benefits|schedule\ vogue\ ticket\ benefit|schedule\ vogue\ ticket\ benefits|attend\ vogue\ ticket\ benefit|attend\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ \&\ prizes|vogue\ ticket\ benefits\ \&\ prizes|vogue\ ticket\ benefit\ \+\ prizes|vogue\ ticket\ benefits\ \+\ prizes|vogue\ ticket\ benefit\ \&\ gifts|vogue\ ticket\ benefits\ \&\ gifts|vogue\ ticket\ benefit\ \+\ gifts|vogue\ ticket\ benefits\ \+\ gifts|vogue\ ticket\ benefit\ \&\ treats|vogue\ ticket\ benefits\ \&\ treats|vogue\ ticket\ benefit\ \+\ treats|vogue\ ticket\ benefits\ \+\ treats|〔vogue\ ticket\ benefit〕|〔vogue\ ticket\ benefits〕|『vogue\ ticket\ benefit』|『vogue\ ticket\ benefits』|vogue\ ticket\ benefit_|vogue\ ticket\ benefits_|vogue\ ticket\ benefit>|vogue\ ticket\ benefits>|our\ weekly\ vogue\ ticket\ benefit|our\ weekly\ vogue\ ticket\ benefits|our\ monthly\ vogue\ ticket\ benefit|our\ monthly\ vogue\ ticket\ benefits|vogue\ ticket\ benefits\ of\ \$75|weekly\ vogue\ ticket\ benefits\ package|vogue\ ticket\ benefit\ for\ casual\ staff|vogue\ ticket\ benefits\ for\ casual\ staff|vogue\ ticket\ benefit\ for\ agency\ staff|vogue\ ticket\ benefits\ for\ agency\ staff|vogue\ ticket\ benefit\ for\ associates|vogue\ ticket\ benefits\ for\ associates|vogue\ ticket\ benefit\ for\ consultants|vogue\ ticket\ benefits\ for\ consultants|vogue\ ticket\ benefit\ for\ bar\ staff|vogue\ ticket\ benefits\ for\ bar\ staff|vogue\ ticket\ benefit\ for\ leadership|vogue\ ticket\ benefits\ for\ leadership|vogue\ ticket\ benefit\ for\ supervisors|vogue\ ticket\ benefits\ for\ supervisors|vogue\ ticket\ benefit\ of\ 200\ dollars|vogue\ ticket\ benefits\ of\ 200\ dollars|vogue\ ticket\ benefit\ for\ employees\ only|vogue\ ticket\ benefits\ for\ employees\ only|vogue\ ticket\ benefit\ up\ to\ \$50|vogue\ ticket\ benefits\ up\ to\ \$50|vogue\ ticket\ benefit\ \$50|vogue\ ticket\ benefits\ \$50|vogue\ ticket\ benefit\ \-\ free|vogue\ ticket\ benefits\ \-\ free|vogue\ ticket\ benefit\ starting\ now|vogue\ ticket\ benefits\ starting\ now|unlimited\ vogue\ ticket\ benefit|unlimited\ vogue\ ticket\ benefits|unlimited\ vogue\ ticket\ benefit\ program|full\ vogue\ ticket\ benefit|full\ vogue\ ticket\ benefits|full\ vogue\ ticket\ benefit\ program|comprehensive\ vogue\ ticket\ benefit|comprehensive\ vogue\ ticket\ benefits|comprehensive\ vogue\ ticket\ benefit\ program|onsite\ vogue\ ticket\ benefit|onsite\ vogue\ ticket\ benefits|onsite\ vogue\ ticket\ benefit\ program|on\-site\ vogue\ ticket\ benefit|on\-site\ vogue\ ticket\ benefits|on\-site\ vogue\ ticket\ benefit\ program|vogue\ ticket\ benefit\ programme|vogue\ ticket\ benefits\ programme|vogue\ ticket\ benefit\ programmes|vogue\ ticket\ benefit\ \(annual\)|vogue\ ticket\ benefits\ \(annual\)|vogue\ ticket\ benefit\ covered|vogue\ ticket\ benefits\ covered|vogue\ ticket\ benefit\ upon\ joining|vogue\ ticket\ benefits\ upon\ joining|vogue\ ticket\ benefit\ on\ joining|vogue\ ticket\ benefit\ when\ you\ join|vogue\ ticket\ benefit\ program:|vogue\ ticket\ benefit\ program\?|vogue\ ticket\ benefits\ program:|\*\*vogue\ ticket\ benefit\ program\*\*|\*vogue\ ticket\ benefit\ program\*|vogue\ ticket\ benefit\ deals|vogue\ ticket\ benefit\ offers|vogue\ ticket\ benefits\ deals|vogue\ ticket\ benefits\ offers|vogue\ ticket\ benefit\ included\?|vogue\ ticket\ benefits\ included\?|vogue\ ticket\ benefit\ guaranteed|vogue\ ticket\ benefits\ guaranteed|vogue\ ticket\ benefit\ on\ us|vogue\ ticket\ benefits\ on\ us|vogue\ ticket\ benefit\ too|vogue\ ticket\ benefits\ too|vogue\ ticket\ benefit\ in\ pay|vogue\ ticket\ benefits\ in\ pay|vogue\ ticket\ benefit\ \(level\ 2\)|vogue\ ticket\ benefits\ \(level\ 2\)|vogue\ ticket\ benefit\ level\ 2|vogue\ ticket\ benefits\ level\ 2|vogue\ ticket\ benefit\ \(level\ 3\)|vogue\ ticket\ benefit\ level\ 3|vogue\ ticket\ benefit\ \(optional\)|vogue\ ticket\ benefits\ \(optional\)|vogue\ ticket\ benefit\ \(voluntary\)|vogue\ ticket\ benefits\ \(voluntary\)|vogue\ ticket\ benefit\ \(elective\)|vogue\ ticket\ benefits\ \(elective\)|vogue\ ticket\ benefit\ \(extra\)|vogue\ ticket\ benefits\ \(extra\)|vogue\ ticket\ benefit\ \(bonus\)|vogue\ ticket\ benefits\ \(bonus\)|vogue\ ticket\ benefit\ \(additional\)|vogue\ ticket\ benefits\ \(additional\)|vogue\ ticket\ benefit\ \(available\)|vogue\ ticket\ benefits\ \(available\)|vogue\ ticket\ benefit\ \(offered\)|vogue\ ticket\ benefits\ \(offered\)|vogue\ ticket\ benefit\ \(provided\)|vogue\ ticket\ benefits\ \(provided\)|vogue\ ticket\ benefit\ \(complimentary\)|vogue\ ticket\ benefits\ \(complimentary\)|vogue\ ticket\ benefit\ \(free\ of\ charge\)|vogue\ ticket\ benefits\ \(free\ of\ charge\)|vogue\ ticket\ benefit\ \(at\ no\ cost\)|vogue\ ticket\ benefits\ \(at\ no\ cost\)|vogue\ ticket\ benefit\ \(where\ applicable\)|vogue\ ticket\ benefits\ \(where\ applicable\)|vogue\ ticket\ benefit\ \(subject\ to\ availability\)|vogue\ ticket\ benefits\ \(subject\ to\ availability\)|vogue\ ticket\ benefit\ \(terms\ apply\)|vogue\ ticket\ benefits\ \(terms\ apply\)|vogue\ ticket\ benefit\ optional|vogue\ ticket\ benefits\ optional|optional\ vogue\ ticket\ benefit|optional\ vogue\ ticket\ benefits|vogue\ ticket\ optional\ benefit|vogue\ ticket\ optional\ benefits|vogue\ ticket\ benefit\ as\ an\ extra|vogue\ ticket\ benefits\ as\ an\ extra|vogue\ ticket\ benefit\ as\ a\ bonus|vogue\ ticket\ benefits\ as\ a\ bonus|vogue\ ticket\ benefit\ where\ applicable|vogue\ ticket\ benefits\ where\ applicable|vogue\ ticket\ benefit\ subject\ to\ availability|vogue\ ticket\ benefits\ subject\ to\ availability|vogue\ ticket\ benefit\ terms\ apply|vogue\ ticket\ benefits\ terms\ apply|vogue\ ticket\ benefit\ at\ no\ extra\ cost|vogue\ ticket\ benefits\ at\ no\ extra\ cost|vogue\ ticket\ benefit\ free\ of\ charge|vogue\ ticket\ benefits\ free\ of\ charge|vogue\ ticket\ benefit\ at\ no\ charge|vogue\ ticket\ benefits\ at\ no\ charge|vogue\ ticket\ benefit\ as\ part\ of\ compensation|vogue\ ticket\ benefits\ as\ part\ of\ compensation|vogue\ ticket\ benefit\ available\ now|vogue\ ticket\ benefits\ available\ now|vogue\ ticket\ benefit\ to\ employees|vogue\ ticket\ benefits\ to\ employees|vogue\ ticket\ benefit\ offering|vogue\ ticket\ benefits\ offering|vogue\ ticket\ benefit\ as\ well|vogue\ ticket\ benefits\ as\ well|vogue\ ticket\ benefit\ daily|vogue\ ticket\ benefits\ daily|vogue\ ticket\ benefit\ at\ work|vogue\ ticket\ benefits\ at\ work|vogue\ ticket\ benefit\ on\ site|vogue\ ticket\ benefits\ on\ site|vogue\ ticket\ benefit\ program\ at\ work|vogue\ ticket\ benefit\ program\ on\ site|vogue\ ticket\ benefit—included|vogue\ ticket\ benefits—included|vogue\ ticket\ benefit\ \&\ program|vogue\ ticket\ benefits\ \&\ program|vogue\ ticket\ benefit\ \(no\ cost\)|vogue\ ticket\ benefits\ \(no\ cost\)|vogue\ ticket\ benefit\ for\ the\ season|vogue\ ticket\ benefits\ for\ the\ season|vogue\ ticket\ benefit\ annual|vogue\ ticket\ benefits\ annual|eligible\ for\ vogue\ ticket\ benefit|eligible\ for\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ eligible|vogue\ ticket\ benefits\ eligible|free\ vogue\ ticket\ benefit\ \(optional\)|free\ vogue\ ticket\ benefits\ \(optional\)|vogue\ ticket\ benefit\ \(perk\)|vogue\ ticket\ benefits\ \(perk\)|vogue\ ticket\ benefit\ \(yearly\)|vogue\ ticket\ benefits\ \(yearly\)|vogue\ ticket\ benefit\ \(seasonal\)|vogue\ ticket\ benefits\ \(seasonal\)|vogue\ ticket\ benefit\ \(unlimited\)|vogue\ ticket\ benefits\ \(unlimited\)|vogue\ ticket\ benefit\ \(for\ all\)|vogue\ ticket\ benefits\ \(for\ all\)|vogue\ ticket\ benefit\ \(season\)|vogue\ ticket\ benefits\ \(season\)|vogue\ ticket\ benefit\ for\ cousin|vogue\ ticket\ benefits\ for\ cousin|vogue\ ticket\ benefit\ for\ son|vogue\ ticket\ benefits\ for\ son|vogue\ ticket\ benefit\ for\ daughter|vogue\ ticket\ benefits\ for\ daughter|vogue\ ticket\ benefit\ for\ brother|vogue\ ticket\ benefits\ for\ brother|vogue\ ticket\ benefit\ for\ sister|vogue\ ticket\ benefits\ for\ sister|vogue\ ticket\ benefit\ for\ husband|vogue\ ticket\ benefits\ for\ husband|vogue\ ticket\ benefit\ for\ wife|vogue\ ticket\ benefits\ for\ wife|vogue\ ticket\ benefit\ for\ niece|vogue\ ticket\ benefits\ for\ niece|vogue\ ticket\ benefit\ for\ nephew|vogue\ ticket\ benefits\ for\ nephew|vogue\ ticket\ benefit\ for\ uncle|vogue\ ticket\ benefits\ for\ uncle|vogue\ ticket\ benefit\ for\ aunt|vogue\ ticket\ benefits\ for\ aunt|vogue\ ticket\ benefit\ for\ grandchild|vogue\ ticket\ benefits\ for\ grandchild|vogue\ ticket\ benefit\ for\ sibling|vogue\ ticket\ benefits\ for\ sibling|vogue\ ticket\ benefit\ for\ parent|vogue\ ticket\ benefits\ for\ parent|vogue\ ticket\ benefit\ for\ mother|vogue\ ticket\ benefits\ for\ mother|vogue\ ticket\ benefit\ for\ father|vogue\ ticket\ benefits\ for\ father|vogue\ ticket\ benefit\ for\ child|vogue\ ticket\ benefits\ for\ child|vogue\ ticket\ benefit\ for\ spouse|vogue\ ticket\ benefits\ for\ spouse|vogue\ ticket\ benefit\ for\ partner|vogue\ ticket\ benefits\ for\ partner|vogue\ ticket\ benefit\ for\ dependent|vogue\ ticket\ benefits\ for\ dependent|vogue\ ticket\ benefit\ for\ retiree|vogue\ ticket\ benefits\ for\ retiree|vogue\ ticket\ benefit\ for\ veteran|vogue\ ticket\ benefits\ for\ veteran|vogue\ ticket\ benefit\ for\ senior|vogue\ ticket\ benefits\ for\ senior|vogue\ ticket\ benefit\ for\ grandparent|vogue\ ticket\ benefits\ for\ grandparent|vogue\ ticket\ benefit\ for\ toddler|vogue\ ticket\ benefits\ for\ toddler|vogue\ ticket\ benefit\ for\ infant|vogue\ ticket\ benefits\ for\ infant|vogue\ ticket\ benefit\ for\ baby|vogue\ ticket\ benefits\ for\ baby|vogue\ ticket\ benefit\ for\ teen|vogue\ ticket\ benefits\ for\ teen|vogue\ ticket\ benefit\ for\ teenager|vogue\ ticket\ benefits\ for\ teenager|vogue\ ticket\ benefit\ for\ adult|vogue\ ticket\ benefits\ for\ adult|vogue\ ticket\ benefit\ for\ woman|vogue\ ticket\ benefits\ for\ woman|vogue\ ticket\ benefit\ for\ man|vogue\ ticket\ benefits\ for\ man|vogue\ ticket\ benefit\ for\ girl|vogue\ ticket\ benefits\ for\ girl|vogue\ ticket\ benefit\ for\ boy|vogue\ ticket\ benefits\ for\ boy|vogue\ ticket\ benefit\ for\ your\ family|vogue\ ticket\ benefits\ for\ your\ family|vogue\ ticket\ benefit\ for\ family|vogue\ ticket\ benefits\ for\ family|vogue\ ticket\ benefit\ for\ your\ friends|vogue\ ticket\ benefits\ for\ your\ friends|vogue\ ticket\ benefit\ program\ included|vogue\ ticket\ benefits\ program\ included|vogue\ ticket\ benefit\ package\ included|vogue\ ticket\ benefits\ package\ included|vogue\ ticket\ benefit\ plan\ included|vogue\ ticket\ benefits\ plan\ included|vogue\ ticket\ benefit\ for\ coworkers|vogue\ ticket\ benefits\ for\ coworkers|vogue\ ticket\ benefit\ for\ co\-workers|vogue\ ticket\ benefits\ for\ co\-workers|vogue\ ticket\ benefit\ for\ coworker|vogue\ ticket\ benefits\ for\ coworker|vogue\ ticket\ benefit\ tomorrow|vogue\ ticket\ benefits\ tomorrow|vogue\ ticket\ benefit\ forever|vogue\ ticket\ benefits\ forever|vogue\ ticket\ benefit\ plus|vogue\ ticket\ benefits\ plus|vogue\ ticket\ benefit\ tonight|vogue\ ticket\ benefits\ tonight|vogue\ ticket\ benefit\ always|vogue\ ticket\ benefits\ always|vogue\ ticket\ benefit\ gym|vogue\ ticket\ benefits\ gym|vogue\ ticket\ benefit\ \(gym\)|vogue\ ticket\ benefits\ \(gym\)|vogue\ ticket\ benefit\ for\ friend|vogue\ ticket\ benefits\ for\ friend|vogue\ ticket\ benefit\ for\ friends|vogue\ ticket\ benefits\ for\ friends|vogue\ ticket\ benefit\ for\ grandma|vogue\ ticket\ benefits\ for\ grandma|vogue\ ticket\ benefit\ for\ grandpa|vogue\ ticket\ benefits\ for\ grandpa|vogue\ ticket\ benefit\ for\ roommate|vogue\ ticket\ benefits\ for\ roommate|vogue\ ticket\ benefit\ for\ boyfriend|vogue\ ticket\ benefits\ for\ boyfriend|vogue\ ticket\ benefit\ for\ girlfriend|vogue\ ticket\ benefits\ for\ girlfriend|vogue\ ticket\ benefit\ of\ \$650|vogue\ ticket\ benefits\ of\ \$650|vogue\ ticket\ benefit\ worth\ \$650|vogue\ ticket\ benefits\ worth\ \$650|vogue\ ticket\ benefit\ up\ to\ \$650|vogue\ ticket\ benefits\ up\ to\ \$650|vogue\ ticket\ benefit\ \$650|vogue\ ticket\ benefits\ \$650|vogue\ ticket\ benefit\ of\ \$750|vogue\ ticket\ benefits\ of\ \$750|vogue\ ticket\ benefit\ worth\ \$750|vogue\ ticket\ benefits\ worth\ \$750|vogue\ ticket\ benefit\ up\ to\ \$750|vogue\ ticket\ benefits\ up\ to\ \$750|vogue\ ticket\ benefit\ \$750|vogue\ ticket\ benefits\ \$750|vogue\ ticket\ benefit\ of\ \$850|vogue\ ticket\ benefits\ of\ \$850|vogue\ ticket\ benefit\ worth\ \$850|vogue\ ticket\ benefits\ worth\ \$850|vogue\ ticket\ benefit\ up\ to\ \$850|vogue\ ticket\ benefits\ up\ to\ \$850|vogue\ ticket\ benefit\ \$850|vogue\ ticket\ benefits\ \$850|vogue\ ticket\ benefit\ \(pool\)|vogue\ ticket\ benefits\ \(pool\)|vogue\ ticket\ benefit\ \(court\)|vogue\ ticket\ benefits\ \(court\)|vogue\ ticket\ benefit\ \(field\)|vogue\ ticket\ benefits\ \(field\)|vogue\ ticket\ benefit\ \(track\)|vogue\ ticket\ benefits\ \(track\)|vogue\ ticket\ benefit\ \(rink\)|vogue\ ticket\ benefits\ \(rink\)|vogue\ ticket\ benefit\ \(studio\)|vogue\ ticket\ benefits\ \(studio\)|vogue\ ticket\ benefit"|vogue\ ticket\ benefits"|vogue\ ticket\ benefit'|vogue\ ticket\ benefits'|vogue\ ticket\ benefit\]|vogue\ ticket\ benefits\]|vogue\ ticket\ benefit\}|vogue\ ticket\ benefits\}|vogue\ ticket\ benefit”|vogue\ ticket\ benefits”|vogue\ ticket\ benefit’|vogue\ ticket\ benefits’|vogue\ ticket\ benefit»|vogue\ ticket\ benefits»|employer\ vogue\ ticket\ benefit|employer\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ paid|vogue\ ticket\ benefits\ paid|vogue\ ticket\ benefit\ quarterly|vogue\ ticket\ benefits\ quarterly|vogue\ ticket\ benefit\ 2x\ a\ month|vogue\ ticket\ benefits\ 2x\ a\ month|vogue\ ticket\ benefit\ 2x\ per\ month|vogue\ ticket\ benefits\ 2x\ per\ month|vogue\ ticket\ benefit\ 2x\ monthly|vogue\ ticket\ benefits\ 2x\ monthly|\-\ vogue\ ticket\ benefit|\-\ vogue\ ticket\ benefits|•\ vogue\ ticket\ benefit|•\ vogue\ ticket\ benefits|·\ vogue\ ticket\ benefit|·\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ —|vogue\ ticket\ benefits\ —|vogue\ ticket\ benefit\ •|vogue\ ticket\ benefits\ •|vogue\ ticket\ benefit\ \(sauna\)|vogue\ ticket\ benefits\ \(sauna\)|vogue\ ticket\ benefit\ \(spa\)|vogue\ ticket\ benefits\ \(spa\)|vogue\ ticket\ benefit\ sauna|vogue\ ticket\ benefits\ sauna|vogue\ ticket\ benefit\ spa|vogue\ ticket\ benefits\ spa|vogue\ ticket\ benefit\ for\ pets|vogue\ ticket\ benefits\ for\ pets|vogue\ ticket\ benefit\ for\ pet|vogue\ ticket\ benefits\ for\ pet|vogue\ ticket\ benefit\ plus\ perks|vogue\ ticket\ benefits\ plus\ perks|vogue\ ticket\ benefit\ plus\ benefits|vogue\ ticket\ benefits\ plus\ benefits|vogue\ ticket\ benefit\ plus\ extras|vogue\ ticket\ benefits\ plus\ extras|vogue\ ticket\ benefit\ plus\ rewards|vogue\ ticket\ benefits\ plus\ rewards|vogue\ ticket\ benefit\ plus\ bonuses|vogue\ ticket\ benefits\ plus\ bonuses|vogue\ ticket\ benefit\ of\ \$450|vogue\ ticket\ benefits\ of\ \$450|vogue\ ticket\ benefit\ worth\ \$450|vogue\ ticket\ benefits\ worth\ \$450|vogue\ ticket\ benefit\ up\ to\ \$450|vogue\ ticket\ benefits\ up\ to\ \$450|vogue\ ticket\ benefit\ \$450|vogue\ ticket\ benefits\ \$450|vogue\ ticket\ benefit\ of\ \$550|vogue\ ticket\ benefits\ of\ \$550|vogue\ ticket\ benefit\ worth\ \$550|vogue\ ticket\ benefits\ worth\ \$550|vogue\ ticket\ benefit\ up\ to\ \$550|vogue\ ticket\ benefits\ up\ to\ \$550|vogue\ ticket\ benefit\ \$550|vogue\ ticket\ benefits\ \$550|vogue\ ticket\ benefit\ of\ \$350|vogue\ ticket\ benefits\ of\ \$350|vogue\ ticket\ benefit\ worth\ \$350|vogue\ ticket\ benefits\ worth\ \$350|vogue\ ticket\ benefit\ up\ to\ \$350|vogue\ ticket\ benefits\ up\ to\ \$350|vogue\ ticket\ benefit\ \$350|vogue\ ticket\ benefits\ \$350|\$350\ vogue\ ticket\ benefit|\$350\ vogue\ ticket\ benefits|up\ to\ \$350\ vogue\ ticket\ benefit|up\ to\ \$350\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ of\ \$1050|vogue\ ticket\ benefits\ of\ \$1050|vogue\ ticket\ benefit\ worth\ \$1050|vogue\ ticket\ benefits\ worth\ \$1050|vogue\ ticket\ benefit\ up\ to\ \$1050|vogue\ ticket\ benefits\ up\ to\ \$1050|vogue\ ticket\ benefit\ \$1050|vogue\ ticket\ benefits\ \$1050|\$1050\ vogue\ ticket\ benefit|\$1050\ vogue\ ticket\ benefits|up\ to\ \$1050\ vogue\ ticket\ benefit|up\ to\ \$1050\ vogue\ ticket\ benefits|vogue\ ticket\ benefit\ for\ dogs|vogue\ ticket\ benefits\ for\ dogs|vogue\ ticket\ benefit\ for\ cats|vogue\ ticket\ benefits\ for\ cats|vogue\ ticket\ benefit\ for\ pet\ owners|vogue\ ticket\ benefits\ for\ pet\ owners|vogue\ ticket\ benefit\ \(dogs\)|vogue\ ticket\ benefits\ \(dogs\)|vogue\ ticket\ benefit\ \(cats\)|vogue\ ticket\ benefits\ \(cats\)|vogue\ ticket\ benefit\ 3x\ a\ month|vogue\ ticket\ benefits\ 3x\ a\ month|vogue\ ticket\ benefit\ 3x\ per\ month|vogue\ ticket\ benefits\ 3x\ per\ month|vogue\ ticket\ benefit\ 3x\ monthly|vogue\ ticket\ benefits\ 3x\ monthly|vogue\ ticket\ benefit\ twice\ per\ month|vogue\ ticket\ benefits\ twice\ per\ month|vogue\ ticket\ benefit\ once\ per\ month|vogue\ ticket\ benefits\ once\ per\ month|vogue\ ticket\ benefit\ for\ teams|vogue\ ticket\ benefits\ for\ teams|vogue\ ticket\ benefit\ for\ the\ teams|vogue\ ticket\ benefits\ for\ the\ teams|vogue\ ticket\ benefit\ payment|vogue\ ticket\ benefits\ payment|vogue\ ticket\ benefit\ payments|vogue\ ticket\ benefits\ payments|vogue\ ticket\ benefit\ contribution|vogue\ ticket\ benefits\ contribution|vogue\ ticket\ benefit\ contributions|vogue\ ticket\ benefits\ contributions|vogue\ ticket\ benefit\ program\ \$400|vogue\ ticket\ benefits\ program\ \$400|vogue\ ticket\ benefit\ package\ \$400|vogue\ ticket\ benefits\ package\ \$400|vogue\ ticket\ benefit\ plan\ \$400|vogue\ ticket\ benefits\ plan\ \$400|vogue\ ticket\ benefit\ program\ worth\ \$400|vogue\ ticket\ benefits\ program\ worth\ \$400|vogue\ ticket\ benefit\ package\ worth\ \$400|vogue\ ticket\ benefits\ package\ worth\ \$400|free\ vogue\ ticket\ benefit\ \$400|free\ vogue\ ticket\ benefits\ \$400|vogue\ ticket\ benefit\ for\ staff\?|vogue\ ticket\ benefits\ for\ staff\?|vogue\ ticket\ benefit\ for\ employees\?|vogue\ ticket\ benefits\ for\ employees\?|vogue\ ticket\ benefit\ for\ staff:|vogue\ ticket\ benefits\ for\ staff:|vogue\ ticket\ benefit\ for\ employees:|vogue\ ticket\ benefits\ for\ employees:|vogue\ ticket\ benefit\ for\ team\?|vogue\ ticket\ benefits\ for\ team\?|vogue\ ticket\ benefit\ for\ teams\?|vogue\ ticket\ benefits\ for\ teams\?|vogue\ ticket\ benefits\ for\ directors|vogue\ ticket\ benefits\ on\ joining|the\ vogue\ ticket\ benefits\ for\ employees|vogue\ ticket\ benefits\ package\ provided|vogue\ ticket\ benefits\ for\ gig\ workers|vogue\ ticket\ benefits\ worth\ \$200|vogue\ ticket\ benefits\ program\ on\ site|vogue\ ticket\ benefit\ \$250|vogue\ ticket\ benefit\ for\ ferrets|vogue\ ticket\ benefits\ for\ ferrets|vogue\ ticket\ benefit\ administration|vogue\ ticket\ benefits\ administration|vogue\ ticket\ benefit\ provided\ monthly|vogue\ ticket\ benefits\ provided\ monthly|vogue\ ticket\ benefits\ for\ nurses|vogue\ ticket\ benefits\ for\ drivers|vogue\ ticket\ benefit\ for\ all\ nurses|vogue\ ticket\ benefits\ for\ all\ nurses|vogue\ ticket\ benefit\ of\ \$12345|vogue\ ticket\ benefits\ of\ \$12345|vogue\ ticket\ benefit\ worth\ \$12345|vogue\ ticket\ benefits\ worth\ \$12345|vogue\ ticket\ benefit\ up\ to\ \$12345|vogue\ ticket\ benefits\ up\ to\ \$12345|vogue\ ticket\ benefit\ \$12345|vogue\ ticket\ benefits\ \$12345|\$12345\ vogue\ ticket\ benefit|\$12345\ vogue\ ticket\ benefits|up\ to\ \$12345\ vogue\ ticket\ benefit|up\ to\ \$12345\ vogue\ ticket\ benefits|a\ vogue\-ticket\-benefits|a\ vogue\-ticket\-benefit\ program|a\ vogue\-ticket\-benefits\ program|a\ vogue\-ticket\-benefit\ plan|a\ vogue\-ticket\-benefits\ plan|a\ vogue\-ticket\-benefit\ package|a\ vogue\-ticket\-benefits\ package|the\ vogue\-ticket\-benefit\ program|the\ vogue\-ticket\-benefits\ program|the\ vogue\-ticket\-benefit\ plan|the\ vogue\-ticket\-benefits\ plan|the\ vogue\-ticket\-benefit\ package|the\ vogue\-ticket\-benefits\ package|complimentary\ vogue\ ticket\ benefit\ for\ volunteers|complimentary\ vogue\ ticket\ benefits\ for\ volunteers|complimentary\ vogue\ ticket\ benefit\ for\ dependents|complimentary\ vogue\ ticket\ benefits\ for\ dependents|complimentary\ vogue\ ticket\ benefit\ for\ staff|complimentary\ vogue\ ticket\ benefits\ for\ staff|complimentary\ vogue\ ticket\ benefit\ for\ employees|complimentary\ vogue\ ticket\ benefits\ for\ employees|complimentary\ vogue\-ticket\-benefit|complimentary\ vogue\-ticket\-benefits|yearly\ vogue\ ticket\ benefit\ for\ volunteers|yearly\ vogue\ ticket\ benefits\ for\ volunteers|yearly\ vogue\ ticket\ benefit\ for\ dependents|yearly\ vogue\ ticket\ benefits\ for\ dependents|yearly\ vogue\ ticket\ benefit\ for\ staff|yearly\ vogue\ ticket\ benefits\ for\ staff|yearly\ vogue\ ticket\ benefit\ for\ employees|yearly\ vogue\ ticket\ benefits\ for\ employees|yearly\ vogue\-ticket\-benefit|yearly\ vogue\-ticket\-benefits|vogue\ ticket\ benefit\ for\ all\ volunteers|vogue\ ticket\ benefits\ for\ all\ volunteers|vogue\ ticket\ benefit\ for\ all\ dependents|vogue\ ticket\ benefits\ for\ all\ dependents|vogue\ ticket\ benefit\ program\ for\ volunteers|vogue\ ticket\ benefits\ program\ for\ volunteers|vogue\ ticket\ benefit\ program\ for\ dependents|vogue\ ticket\ benefits\ program\ for\ dependents|vogue\ ticket\ benefit\ plan\ for\ volunteers|vogue\ ticket\ benefits\ plan\ for\ volunteers|vogue\ ticket\ benefit\ plan\ for\ dependents|vogue\ ticket\ benefits\ plan\ for\ dependents|the\ vogue\ ticket\-benefit|free\ vogue\-ticket\-benefit|free\ vogue\-ticket\-benefits|monthly\ vogue\-ticket\-benefit|monthly\ vogue\-ticket\-benefits|our\ vogue\-ticket\-benefit|our\ vogue\-ticket\-benefits|your\ vogue\-ticket\-benefit|your\ vogue\-ticket\-benefits|with\ vogue\-ticket\-benefit|with\ vogue\-ticket\-benefits|includes\ vogue\-ticket\-benefit|includes\ vogue\-ticket\-benefits|includes\ a\ vogue\-ticket\-benefit|includes\ a\ vogue\-ticket\-benefits|includes\ the\ vogue\-ticket\-benefit|includes\ the\ vogue\-ticket\-benefits|with\ a\ vogue\-ticket\-benefit|with\ a\ vogue\-ticket\-benefits|with\ the\ vogue\-ticket\-benefit|with\ the\ vogue\-ticket\-benefits|free\ vogue\ ticket\-benefit|free\ vogue\ ticket\-benefits|monthly\ vogue\ ticket\-benefit|monthly\ vogue\ ticket\-benefits|our\ vogue\ ticket\-benefit|our\ vogue\ ticket\-benefits|vogue\-ticket\-benefit\ program|vogue\-ticket\-benefits\ program|free\ vogue\-ticket\-benefit\ program|monthly\ vogue\-ticket\-benefit\ program|vogue\-ticket\-benefit\ plan|vogue\-ticket\-benefits\ plan|free\ vogue\-ticket\-benefit\ plan|monthly\ vogue\-ticket\-benefit\ plan|vogue\-ticket\-benefit\ package|vogue\-ticket\-benefits\ package|free\ vogue\-ticket\-benefit\ package|monthly\ vogue\-ticket\-benefit\ package|\(vogue\-ticket\-benefit\)|\(vogue\-ticket\-benefits\)|\(vogue\ ticket\ benefits\)|\(vogue\-ticket\ benefit\)|\(vogue\-ticket\ benefits\)|vogue\-ticket\-benefit\.\.\.|vogue\-ticket\-benefits\.\.\.|excellent\ vogue\ ticket\ benefit|excellent\ vogue\ ticket\ benefits|excellent\ vogue\-ticket\-benefit|excellent\ vogue\-ticket\-benefits|generous\ vogue\-ticket\-benefit|generous\ vogue\-ticket\-benefits|a\ generous\ vogue\ ticket\ benefit|a\ generous\ vogue\ ticket\ benefits|a\ generous\ vogue\-ticket\-benefit|a\ generous\ vogue\-ticket\-benefits|the\ generous\ vogue\ ticket\ benefit|the\ generous\ vogue\ ticket\ benefits|the\ generous\ vogue\-ticket\-benefit|the\ generous\ vogue\-ticket\-benefits|great\ vogue\-ticket\-benefit|great\ vogue\-ticket\-benefits|fantastic\ vogue\ ticket\ benefit|fantastic\ vogue\ ticket\ benefits|fantastic\ vogue\-ticket\-benefit|fantastic\ vogue\-ticket\-benefits|amazing\ vogue\-ticket\-benefit|amazing\ vogue\-ticket\-benefits|superb\ vogue\ ticket\ benefit|superb\ vogue\ ticket\ benefits|superb\ vogue\-ticket\-benefit|superb\ vogue\-ticket\-benefits|outstanding\ vogue\-ticket\-benefit|outstanding\ vogue\-ticket\-benefits|incredible\ vogue\ ticket\ benefit|incredible\ vogue\ ticket\ benefits|incredible\ vogue\-ticket\-benefit|incredible\ vogue\-ticket\-benefits|vogue\ ticket\ benefit\ provided\ to\ staff|vogue\ ticket\ benefits\ provided\ to\ staff|vogue\ ticket\ benefit\ provided\ to\ employees|vogue\ ticket\ benefits\ provided\ to\ employees|vogue\ ticket\ benefit\ provided\ to\ all\ staff|vogue\ ticket\ benefits\ provided\ to\ all\ staff|vogue\ ticket\ benefit\ provided\ to\ all\ employees|vogue\ ticket\ benefits\ provided\ to\ all\ employees|vogue\ ticket\ benefit\ on\ offer|vogue\ ticket\ benefits\ on\ offer|vogue\ ticket\ benefit\ after\ 30\ days|vogue\ ticket\ benefits\ after\ 30\ days|vogue\ ticket\ benefit\ after\ 60\ days|vogue\ ticket\ benefits\ after\ 60\ days|vogue\ ticket\ benefit\ after\ 90\ days|vogue\ ticket\ benefits\ after\ 90\ days|vogue\ ticket\ benefit\ after\ 3\ months|vogue\ ticket\ benefits\ after\ 3\ months|vogue\ ticket\ benefit\ after\ six\ months|vogue\ ticket\ benefits\ after\ six\ months|vogue\ ticket\ benefits\ worth\ \$500|vogue\ ticket\ benefits\ worth\ \$100|vogue\ ticket\ benefit\ valued\ at\ \$500|vogue\ ticket\ benefits\ valued\ at\ \$500|vogue\ ticket\ benefit\ worth\ 500|vogue\ ticket\ benefits\ worth\ 500|vogue\ ticket\ benefit\ worth\ 500\ dollars|vogue\ ticket\ benefits\ worth\ 500\ dollars|a\ vogue\ ticket\ benefit\ on\ offer|the\ vogue\ ticket\ benefit\ on\ offer|vogue﻿ticket﻿benefit|vogue﻿ticket﻿benefits|vogue\ ticket﻿benefit|vogue\ ticket﻿benefits|vogue﻿ticket\ benefit|plus\ a\ vogue\ ticket\ benefit|plus\ a\ vogue\ ticket\ benefits|plus\ a\ vogue\-ticket\-benefit|plus\ a\ vogue\-ticket\-benefits|also\ a\ vogue\ ticket\ benefit|also\ a\ vogue\ ticket\ benefits|also\ a\ vogue\-ticket\-benefit|also\ a\ vogue\-ticket\-benefits|plus\ the\ vogue\ ticket\ benefit|plus\ the\ vogue\ ticket\ benefits|plus\ the\ vogue\-ticket\-benefit|plus\ the\ vogue\-ticket\-benefits|also\ the\ vogue\ ticket\ benefit|also\ the\ vogue\ ticket\ benefits|also\ the\ vogue\-ticket\-benefit|also\ the\ vogue\-ticket\-benefits|plus\ vogue\-ticket\-benefit|plus\ vogue\-ticket\-benefits|also\ vogue\-ticket\-benefit|also\ vogue\-ticket\-benefits|vogue\ ticket\ benefit\ worth\ up\ to\ \$500|vogue\ ticket\ benefits\ worth\ up\ to\ \$500|vogue\ ticket\ benefit\ worth\ up\ to\ \$100|vogue\ ticket\ benefits\ worth\ up\ to\ \$100|vogue\ ticket\ benefit\ worth\ up\ to\ \$250|vogue\ ticket\ benefits\ worth\ up\ to\ \$250|vogue\ ticket\ benefit\ worth\ up\ to\ \$1000|vogue\ ticket\ benefits\ worth\ up\ to\ \$1000|vogue\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|vogue\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|vogue\ ticket\ benefit\ on\ offer\ now|vogue\ ticket\ benefits\ on\ offer\ now|vogue\ ticket\ benefit\ after\ three\ months|vogue\ ticket\ benefits\ after\ three\ months|vogue\ ticket\ benefit\ after\ 6\ months|vogue\ ticket\ benefits\ after\ 6\ months|vogue\ ticket\ benefit\ after\ one\ year|vogue\ ticket\ benefits\ after\ one\ year|vogue\ ticket\ benefit\ after\ 1\ year|vogue\ ticket\ benefits\ after\ 1\ year|vogue\ ticket\ benefit\ after\ 12\ months|vogue\ ticket\ benefits\ after\ 12\ months|vogue\ ticket\ benefit\ from\ day\ 1|vogue\ ticket\ benefits\ from\ day\ 1|vogue\ ticket\ benefit\ starting\ day\ one|vogue\ ticket\ benefits\ starting\ day\ one|vogue\ ticket\ benefit\ after\ 90\ days\ of\ employment|vogue\ ticket\ benefits\ after\ 90\ days\ of\ employment|vogue\ ticket\ benefit\ provided\ to\ all\ team\ members|vogue\ ticket\ benefits\ provided\ to\ all\ team\ members|vogue\ ticket\ benefits\ for\ all\ team\ members|a\ vogue\ ticket\ benefit\ worth\ \$500|the\ vogue\ ticket\ benefit\ worth\ \$500|a\ vogue\ ticket\ benefits\ on\ offer|the\ vogue\ ticket\ benefits\ on\ offer|a\ vogue\ ticket\ benefit\ on\ offer\ now|the\ vogue\ ticket\ benefit\ on\ offer\ now|plus\ a\ vogue\ ticket\ benefit\ program|also\ a\ vogue\ ticket\ benefit\ program|vogue\ ticket\ benefit\ program\ on\ offer|vogue\ ticket\ benefits\ program\ on\ offer|vogue\ ticket\ benefit\ perk\ on\ offer|vogue\ ticket\ benefits\ perk\ on\ offer|vogue\ ticket\ benefit\ etc|vogue\ ticket\ benefits\ etc|vogue\ ticket\ benefit\ etc\.|vogue\ ticket\ benefits\ etc\.|vogue\ ticket\ benefit\ provided!|vogue\ ticket\ benefits\ provided!|vogue\ ticket\ benefit\ as\ standard|vogue\ ticket\ benefits\ as\ standard|vogue\ ticket\ benefit\ included\ now|vogue\ ticket\ benefits\ included\ now|vogue\ ticket\ benefit\ included\ daily|vogue\ ticket\ benefits\ included\ daily|vogue\ ticket\ benefit\ included\ weekly|vogue\ ticket\ benefits\ included\ weekly|vogue\ ticket\ benefit\ included\ monthly|vogue\ ticket\ benefits\ included\ monthly|vogue\ ticket\ benefit\ included\ today|vogue\ ticket\ benefits\ included\ today|vogue\ ticket\ benefit\ provided\ now|vogue\ ticket\ benefits\ provided\ now|vogue\ ticket\ benefit\ provided\ daily|vogue\ ticket\ benefits\ provided\ daily|vogue\ ticket\ benefit\ provided\ today|vogue\ ticket\ benefits\ provided\ today|a\ vogue\ ticket\ benefit!|a\ vogue\ ticket\ benefits!|the\ vogue\ ticket\ benefit!|a\ vogue\ ticket\ benefit\ included\ now|the\ vogue\ ticket\ benefit\ included\ now|a\ vogue\ ticket\ benefit\ etc|the\ vogue\ ticket\ benefit\ etc|vogue\-ticket\-benefit\ etc|vogue\-ticket\-benefits\ etc|vogue\-ticket\-benefit\ included\ now|vogue\-ticket\-benefits\ included\ now|vogue\ ticket\ benefit\ upon\ hire|vogue\ ticket\ benefits\ upon\ hire|vogue\ ticket\ benefit\ on\ hire|vogue\ ticket\ benefits\ on\ hire|vogue\ ticket\ benefit\ at\ hire|vogue\ ticket\ benefits\ at\ hire|vogue\ ticket\ benefit\ upon\ hiring|vogue\ ticket\ benefits\ upon\ hiring|vogue\ ticket\ benefit\ when\ hired|vogue\ ticket\ benefits\ when\ hired|vogue\ ticket\ benefit\ after\ hiring|vogue\ ticket\ benefits\ after\ hiring|vogue\ ticket\ benefit\ upon\ starting|vogue\ ticket\ benefits\ upon\ starting|vogue\ ticket\ benefit\ on\ starting|vogue\ ticket\ benefits\ on\ starting|vogue\ ticket\ benefit\ upon\ joining\ us|vogue\ ticket\ benefits\ upon\ joining\ us|vogue\ ticket\ benefit\ upon\ employment|vogue\ ticket\ benefits\ upon\ employment|vogue\ ticket\ benefit\ on\ employment|vogue\ ticket\ benefits\ on\ employment|vogue\ ticket\ benefit\ from\ hire|vogue\ ticket\ benefits\ from\ hire|vogue\ ticket\ benefit\ upon\ onboarding|vogue\ ticket\ benefits\ upon\ onboarding|vogue\ ticket\ benefit\ after\ onboarding|vogue\ ticket\ benefits\ after\ onboarding|vogue\ ticket\ benefit\ upon\ acceptance|vogue\ ticket\ benefits\ upon\ acceptance|vogue\ ticket\ benefit\ on\ acceptance|vogue\ ticket\ benefits\ on\ acceptance|a\ vogue\ ticket\ benefit\ upon\ hire|the\ vogue\ ticket\ benefit\ upon\ hire|vogue\-ticket\-benefit\ upon\ hire|vogue\-ticket\-benefits\ upon\ hire|vogue\ ticket\ benefit\ effective\ immediately|vogue\ ticket\ benefits\ effective\ immediately|vogue\ ticket\ benefit\ effective\ on\ hire|vogue\ ticket\ benefits\ effective\ on\ hire|vogue\ ticket\ benefit\ effective\ upon\ hire|vogue\ ticket\ benefits\ effective\ upon\ hire|vogue\ ticket\ benefit\ starting\ immediately|vogue\ ticket\ benefits\ starting\ immediately|vogue\ ticket\ benefit\ available\ immediately|vogue\ ticket\ benefits\ available\ immediately|vogue\ ticket\ benefit\ from\ the\ start|vogue\ ticket\ benefits\ from\ the\ start|vogue\ ticket\ benefit\ right\ away|vogue\ ticket\ benefits\ right\ away|vogue\ ticket\ benefit\ on\ day\ one|vogue\ ticket\ benefits\ on\ day\ one|vogue\ ticket\ benefit\ from\ your\ first\ day|vogue\ ticket\ benefits\ from\ your\ first\ day|vogue\ ticket\ benefit\ on\ your\ first\ day|vogue\ ticket\ benefits\ on\ your\ first\ day|vogue\ ticket\ benefit\ from\ your\ start\ date|vogue\ ticket\ benefits\ from\ your\ start\ date|vogue\ ticket\ benefit\ on\ your\ start\ date|vogue\ ticket\ benefits\ on\ your\ start\ date|vogue\ ticket\ benefit\ upon\ your\ start\ date|vogue\ ticket\ benefits\ upon\ your\ start\ date|vogue\ ticket\ benefit\ effective\ day\ one|vogue\ ticket\ benefits\ effective\ day\ one|vogue\ ticket\ benefit\ starting\ day\ 1|vogue\ ticket\ benefits\ starting\ day\ 1|vogue\ ticket\ benefit\ from\ the\ first\ day|vogue\ ticket\ benefits\ from\ the\ first\ day|a\ vogue\ ticket\ benefit\ effective\ immediately|the\ vogue\ ticket\ benefit\ effective\ immediately|vogue\-ticket\-benefit\ effective\ immediately|vogue\-ticket\-benefits\ effective\ immediately|vogue\ ticket\ benefit\ on\ request|vogue\ ticket\ benefits\ on\ request|vogue\ ticket\ benefit\ upon\ request|vogue\ ticket\ benefits\ upon\ request|vogue\ ticket\ benefit\ by\ request|vogue\ ticket\ benefits\ by\ request|vogue\ ticket\ benefit\ available\ on\ request|vogue\ ticket\ benefits\ available\ on\ request|vogue\ ticket\ benefit\ available\ upon\ request|vogue\ ticket\ benefits\ available\ upon\ request|vogue\ ticket\ benefit\ on\ demand|vogue\ ticket\ benefits\ on\ demand|vogue\ ticket\ benefit\ upon\ demand|vogue\ ticket\ benefits\ upon\ demand|vogue\ ticket\ benefit\ by\ demand|vogue\ ticket\ benefits\ by\ demand|vogue\ ticket\ benefit\ available\ on\ demand|vogue\ ticket\ benefits\ available\ on\ demand|vogue\ ticket\ benefit\ when\ requested|vogue\ ticket\ benefits\ when\ requested|vogue\ ticket\ benefit\ if\ requested|vogue\ ticket\ benefits\ if\ requested|vogue\ ticket\ benefit\ as\ requested|vogue\ ticket\ benefits\ as\ requested|vogue\ ticket\ benefit\ on\ application|vogue\ ticket\ benefits\ on\ application|vogue\ ticket\ benefit\ upon\ application|vogue\ ticket\ benefits\ upon\ application|vogue\ ticket\ benefit\ by\ application|vogue\ ticket\ benefits\ by\ application|vogue\ ticket\ benefit\ when\ you\ apply|vogue\ ticket\ benefits\ when\ you\ apply|a\ vogue\ ticket\ benefit\ on\ request|the\ vogue\ ticket\ benefit\ on\ request|vogue\-ticket\-benefit\ on\ request|vogue\-ticket\-benefits\ on\ request|vogue\ ticket\ benefit\ tax\-free|vogue\ ticket\ benefits\ tax\-free|vogue\ ticket\ benefit\ tax\ free|vogue\ ticket\ benefits\ tax\ free|vogue\ ticket\ benefit\ pre\-tax|vogue\ ticket\ benefits\ pre\-tax|vogue\ ticket\ benefit\ post\-tax|vogue\ ticket\ benefits\ post\-tax|vogue\ ticket\ benefit\ after\ tax|vogue\ ticket\ benefits\ after\ tax|vogue\ ticket\ benefit\ before\ tax|vogue\ ticket\ benefits\ before\ tax|vogue\ ticket\ benefit\ tax\ exempt|vogue\ ticket\ benefits\ tax\ exempt|vogue\ ticket\ benefit\ tax\-exempt|vogue\ ticket\ benefits\ tax\-exempt|vogue\ ticket\ benefit\ grossed\ up|vogue\ ticket\ benefits\ grossed\ up|vogue\ ticket\ benefit\ net\ of\ tax|vogue\ ticket\ benefits\ net\ of\ tax|vogue\ ticket\ benefit\ tax\ advantaged|vogue\ ticket\ benefits\ tax\ advantaged|vogue\ ticket\ benefit\ tax\-advantaged|vogue\ ticket\ benefits\ tax\-advantaged|vogue\ ticket\ benefit\ with\ tax\ relief|vogue\ ticket\ benefits\ with\ tax\ relief|vogue\ ticket\ benefit\ including\ tax\ relief|vogue\ ticket\ benefits\ including\ tax\ relief|vogue\ ticket\ benefit\ tax\ deductible|vogue\ ticket\ benefits\ tax\ deductible|vogue\ ticket\ benefit\ tax\-deductible|vogue\ ticket\ benefits\ tax\-deductible|a\ vogue\ ticket\ benefit\ tax\-free|the\ vogue\ ticket\ benefit\ tax\-free|vogue\-ticket\-benefit\ tax\-free|vogue\-ticket\-benefits\ tax\-free|vogue\ ticket\ benefit\ paid\ in\ cash|vogue\ ticket\ benefits\ paid\ in\ cash|vogue\ ticket\ benefit\ paid\ by\ card|vogue\ ticket\ benefits\ paid\ by\ card|vogue\ ticket\ benefit\ paid\ via\ payroll|vogue\ ticket\ benefits\ paid\ via\ payroll|vogue\ ticket\ benefit\ in\ cash|vogue\ ticket\ benefits\ in\ cash|vogue\ ticket\ benefit\ by\ cheque|vogue\ ticket\ benefits\ by\ cheque|vogue\ ticket\ benefit\ by\ check|vogue\ ticket\ benefits\ by\ check|vogue\ ticket\ benefit\ via\ bank\ transfer|vogue\ ticket\ benefits\ via\ bank\ transfer|vogue\ ticket\ benefit\ by\ bank\ transfer|vogue\ ticket\ benefits\ by\ bank\ transfer|vogue\ ticket\ benefit\ direct\ deposit|vogue\ ticket\ benefits\ direct\ deposit|vogue\ ticket\ benefit\ in\ advance|vogue\ ticket\ benefits\ in\ advance|vogue\ ticket\ benefit\ in\ arrears|vogue\ ticket\ benefits\ in\ arrears|vogue\ ticket\ benefit\ upfront|vogue\ ticket\ benefits\ upfront|vogue\ ticket\ benefit\ on\ payday|vogue\ ticket\ benefits\ on\ payday|vogue\ ticket\ benefit\ paid\ monthly|vogue\ ticket\ benefits\ paid\ monthly|vogue\ ticket\ benefit\ paid\ weekly|vogue\ ticket\ benefits\ paid\ weekly|vogue\ ticket\ benefit\ paid\ annually|vogue\ ticket\ benefits\ paid\ annually|a\ vogue\ ticket\ benefit\ paid\ in\ cash|the\ vogue\ ticket\ benefit\ paid\ in\ cash|vogue\-ticket\-benefit\ paid\ in\ cash|vogue\-ticket\-benefits\ paid\ in\ cash|vogue\ ticket\ benefit\ subject\ to\ approval|vogue\ ticket\ benefits\ subject\ to\ approval|vogue\ ticket\ benefit\ upon\ approval|vogue\ ticket\ benefits\ upon\ approval|vogue\ ticket\ benefit\ after\ approval|vogue\ ticket\ benefits\ after\ approval|vogue\ ticket\ benefit\ with\ manager\ approval|vogue\ ticket\ benefits\ with\ manager\ approval|vogue\ ticket\ benefit\ subject\ to\ eligibility|vogue\ ticket\ benefits\ subject\ to\ eligibility|vogue\ ticket\ benefit\ if\ eligible|vogue\ ticket\ benefits\ if\ eligible|vogue\ ticket\ benefit\ when\ eligible|vogue\ ticket\ benefits\ when\ eligible|vogue\ ticket\ benefit\ for\ eligible\ employees|vogue\ ticket\ benefits\ for\ eligible\ employees|vogue\ ticket\ benefit\ for\ eligible\ staff|vogue\ ticket\ benefits\ for\ eligible\ staff|vogue\ ticket\ benefit\ while\ supplies\ last|vogue\ ticket\ benefits\ while\ supplies\ last|vogue\ ticket\ benefit\ limited\ availability|vogue\ ticket\ benefits\ limited\ availability|vogue\ ticket\ benefit\ first\ come\ first\ served|vogue\ ticket\ benefits\ first\ come\ first\ served|vogue\ ticket\ benefit\ subject\ to\ change|vogue\ ticket\ benefits\ subject\ to\ change|vogue\ ticket\ benefit\ may\ change|vogue\ ticket\ benefits\ may\ change|vogue\ ticket\ benefit\ at\ company\ discretion|vogue\ ticket\ benefits\ at\ company\ discretion|vogue\ ticket\ benefit\ with\ approval|vogue\ ticket\ benefits\ with\ approval|a\ vogue\ ticket\ benefit\ subject\ to\ approval|the\ vogue\ ticket\ benefit\ subject\ to\ approval|vogue\-ticket\-benefit\ subject\ to\ approval|vogue\-ticket\-benefits\ subject\ to\ approval|vogue\ ticket\ benefit\ via\ payroll|vogue\ ticket\ benefits\ via\ payroll|vogue\ ticket\ benefit\ through\ payroll|vogue\ ticket\ benefits\ through\ payroll|vogue\ ticket\ benefit\ enrollment|vogue\ ticket\ benefits\ enrollment|vogue\ ticket\ benefit\ enrolment|vogue\ ticket\ benefits\ enrolment|vogue\ ticket\ benefit\ for\ households|vogue\ ticket\ benefits\ for\ households|vogue\ ticket\ benefit\ \(hybrid\)|vogue\ ticket\ benefits\ \(hybrid\)|vogue\ ticket\ benefits\ \(remote\)|vogue\ ticket\ benefit\ \(onsite\)|vogue\ ticket\ benefits\ \(onsite\)|vogue\ ticket\ benefit\ payroll\ deduction|vogue\ ticket\ benefits\ payroll\ deduction|competitive\ vogue\ ticket\ benefit|competitive\ vogue\ ticket\ benefits|a\ competitive\ vogue\ ticket\ benefit|the\ competitive\ vogue\ ticket\ benefit|vogue\-ticket\-benefit\ via\ payroll|vogue\-ticket\-benefits\ via\ payroll|vogue\-ticket\-benefit\ enrollment|vogue\-ticket\-benefits\ enrollment|competitive\ vogue\-ticket\-benefit|competitive\ vogue\-ticket\-benefits)[.!)]?$/.test(x));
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
