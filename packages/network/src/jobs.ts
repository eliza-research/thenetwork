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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bongo\ pass\ benefit|bongo\ pass\ benefit\ program|bongo\ pass\ provided\ benefit|bongo\ pass\ allowance\ benefit|bongo\ pass\ stipend\ benefit|bongo\ pass\ coverage\ benefit|bongo\ pass\ perk\ benefit\ program|bongo\ pass\ access\ benefit\ program|bongo\ pass\ benefit\ provided|employee\ bongo\ pass\ benefit|bongo\ pass\ benefit\ program\ provided|bongo\ pass\ benefits|bongo\ pass\ benefit\ included|bongo\ pass\ benefit\ package|includes\ bongo\ pass\ benefit|free\ bongo\ pass\ benefit|bongo\ pass\ benefit\-program|bongo\-pass\ benefit\-program|bongo\ pass\ benefit\ plan|bongo\ pass\ benefit\ offered|bongo\ pass\ benefits\ program|bongo\ pass\-benefit|bongo\-pass\ benefit|bongo\-pass\-benefit|bongo\ pass\-benefit\ program|bongo\ pass\ benefits\ package|employee\ bongo\ pass\ benefits|bongo\ pass\ benefits\ included|bongo\-pass\ benefits|bongo\ pass\ benefits\ plan|bongo\ pass\ benefits\ offered|includes\ bongo\ pass\ benefits|free\ bongo\ pass\ benefits|a\ bongo\ pass\ benefit|the\ bongo\ pass\ benefit|\(bongo\ pass\ benefit\)|bongo\ pass\ benefit\?|bongo\ pass\ benefit:|bongo\ pass\ benefits\ program\ provided|bongo–pass\ benefit|a\ bongo\ pass\ benefits|the\ bongo\ pass\ benefits|free\ bongo\ pass\ benefits\ program|includes\ bongo\ pass\ benefit\ program|free\ bongo\ pass\ benefit\ program|bongo\ pass\ benefit\ available|bongo\ pass\ benefits\ available|employee\ bongo\ pass\ benefits\ program|our\ bongo\ pass\ benefit|with\ bongo\ pass\ benefit|bongo\ pass–benefit|bongo\ pass\ benefit\ for\ employees|bongo\ pass\ benefits\ for\ employees|bongo\ pass\ benefit\ for\ all\ employees|bongo\ pass\ benefits\ for\ all\ employees|bongo\ pass\ benefit\ for\ staff|bongo\ pass\ benefits\ for\ staff|bongo\ pass\ benefit\ for\ all\ staff|bongo\ pass\ benefits\ for\ all\ staff|bongo—pass\ benefit|bongo\ pass—benefit|bongo—pass\ benefits|bongo\ pass—benefits|bongo–pass\ benefits|bongo\ pass–benefits|bongo\ pass\-benefits|bongo\-pass\-benefits|bongo\ pass\-benefits\ program|bongo\-pass\ benefits\ program|bongo\-pass\ benefit\ program|bongo\-pass\ benefit\ plan|bongo\-pass\ benefits\ plan|bongo\ pass\ benefit\ programs|bongo\ pass\ benefits\ programs|bongo\ pass\ benefits\-program|bongo–pass\ benefit\ program|bongo—pass\ benefit\ program|a\ bongo\ pass\ benefit\ program|the\ bongo\ pass\ benefit\ program|a\ bongo\ pass\ benefits\ program|bongo–pass–benefit|bongo–pass–benefits|bongo—pass—benefit|bongo\ pass\ benefit\ for\ team|bongo\ pass\ benefits\ for\ team|bongo\ pass\ benefit\ for\ the\ team|bongo\ pass\ benefits\ for\ the\ team|including\ bongo\ pass\ benefit|including\ bongo\ pass\ benefits|includes\ a\ bongo\ pass\ benefit|includes\ the\ bongo\ pass\ benefit|including\ a\ bongo\ pass\ benefit|including\ the\ bongo\ pass\ benefit|your\ bongo\ pass\ benefit|bongo\ pass\ benefit\ packages|bongo\ pass\ benefit\ plans|bongo\ pass\ benefits\ packages|bongo\ pass\ benefits\ plans|bongo\ pass\ benefit\ for\ everyone|bongo\ pass\ benefits\ for\ everyone|bongo\ pass\ benefit\ for\ members|bongo\ pass\ benefit\ for\ workers|bongo—pass—benefits|bongo\ pass\ benefit\ for\ team\ members|bongo\ pass\ benefits\ for\ team\ members|bongo\ pass\ benefit\ for\ the\ team\ members|bongo\ pass\ benefits\ for\ the\ team\ members|bongo\ pass\ benefit\ for\ all\ team\ members|bongo\ pass\ benefit\ for\ colleagues|bongo\ pass\ benefits\ for\ colleagues|bongo\ pass\ benefit\ for\ teammates|bongo\ pass\ benefits\ for\ teammates|bongo\ pass\ benefits\ for\ workers|bongo\ pass\ benefit\ for\ all\ workers|bongo\ pass\ benefit\ for\ personnel|bongo\ pass\ benefits\ for\ personnel|bongo\ pass\ benefits\ for\ all\ workers|bongo\ pass\ benefits\ for\ all\ team\ members|bongo\ pass\ benefit\ for\ all\ colleagues|bongo\ pass\ benefits\ for\ all\ colleagues|bongo\ pass\ benefit\ for\ all\ teammates|bongo\ pass\ benefits\ for\ all\ teammates|bongo\ pass\ benefit\ for\ all\ personnel|bongo\ pass\ benefits\ for\ all\ personnel|bongo\ pass\ benefits\ for\ all\ members|bongo\ pass\ benefit\ for\ all\ members|bongo\ pass\ benefit\ program\ for\ employees|bongo\ pass\ benefits\ program\ for\ employees|bongo\ pass\ benefit\ plan\ for\ staff|bongo\ pass\ benefits\ plan\ for\ staff|bongo\ pass\ benefit\ program\ for\ staff|bongo\ pass\ benefit\ plan\ for\ employees|bongo\ pass\ benefits\ program\ for\ staff|bongo\ pass\ benefits\ plan\ for\ employees|bongo\ pass\ benefit\ for\ our\ staff|bongo\ pass\ benefits\ for\ our\ staff|bongo\ pass\ benefit\ for\ our\ team|bongo\ pass\ benefits\ for\ our\ team|bongo\ pass\ benefit\ for\ our\ employees|employee\ bongo\ pass\ benefit\ program|employee\ bongo\ pass\ benefit\ plan|employees\ bongo\ pass\ benefit\ program|staff\ bongo\ pass\ benefit\ program|monthly\ bongo\ pass\ benefit|monthly\ bongo\ pass\ benefits|monthly\ bongo\ pass\ benefit\ program|monthly\ bongo\ pass\ benefits\ program|monthly\ bongo\ pass\ benefit\ plan|monthly\ bongo\ pass\ benefits\ plan|free\ bongo\ pass\ benefit\ plan|free\ bongo\ pass\ benefits\ plan|bongo\ pass\ benefit\ plan\ provided|bongo\ pass\ benefits\ plan\ provided|bongo\ pass\ benefit\ package\ provided|our\ bongo\ pass\ benefits|bongo\-pass\ benefit\ for\ staff|bongo\-pass\ benefits\ for\ staff|bongo\-pass\ benefit\ for\ employees|bongo\-pass\ benefit\ for\ team|bongo\-pass\ benefit\ for\ all\ employees|bongo\-pass\ benefit\ for\ all\ staff|bongo\ pass\ benefit\ for\ contractors|bongo\ pass\ benefits\ for\ contractors|bongo\ pass\ benefit\ scheme|bongo\ pass\ benefits\ scheme|a\ bongo\-pass\-benefit|a\ bongo\-pass\ benefit|a\ bongo\ pass\-benefit|the\ bongo\-pass\-benefit|the\ bongo\-pass\ benefits|the\ bongo\ pass\-benefits|the\ bongo\-pass\-benefits|bongo\-pass\ benefits\ programs|bongo\-pass\-benefits\ programs|bongo\ pass\-benefits\ programs|annual\ bongo\ pass\ benefit|annual\ bongo\ pass\ benefits|annual\ bongo\ pass\ benefit\ program|annual\ bongo\ pass\ benefit\ plan|bongo\ pass\ benefit\ for\ interns|bongo\ pass\ benefits\ for\ interns|bongo\ pass\ benefit\ program\ for\ interns|generous\ bongo\ pass\ benefit|generous\ bongo\ pass\ benefits|bongo\ pass\ benefit\ for\ you|bongo\ pass\ benefits\ for\ you|with\ a\ bongo\ pass\ benefit|with\ a\ bongo\ pass\ benefits|bongo\ pass\ benefit\ program\ for\ team|bongo\ pass\ benefits\ program\ for\ team|bongo\ pass\ benefit\ plan\ for\ team|bongo\ pass\ benefits\ plan\ for\ team|bongo\ pass\ benefit\ program\ for\ the\ team|bongo\ pass\ benefit\ plan\ for\ the\ team|bongo\ pass\ benefit\ program\ for\ our\ team|bongo\ pass\ benefit\ plan\ for\ our\ team|bongo\ pass\ benefit\ package\ for\ team|bongo\ pass\ benefits\ package\ for\ team|bongo\ pass\ benefit\ programs\ for\ team|bongo\ pass\ benefit\ plans\ for\ team|bongo\ pass\ benefit\ for\ new\ hires|bongo\ pass\ benefits\ for\ new\ hires|bongo\ pass\ benefit\ program\ for\ new\ hires|quarterly\ bongo\ pass\ benefit|quarterly\ bongo\ pass\ benefits|quarterly\ bongo\ pass\ benefit\ program|quarterly\ bongo\ pass\ benefit\ plan|bongo\ passs\ benefit|bongo\ passs\ benefits|bongo\ pass\ benefit\ monthly|bongo\ pass\ benefits\ monthly|wellness\ bongo\ pass\ benefit|bongo\ pass\ benefit\.\.\.|bongo\ pass\ benefit\ program\ for\ all\ employees|bongo\ pass\ benefit\ plan\ for\ all\ staff|bongo\ pass\ benefit\ package\ for\ employees|bongo\ pass\ benefit\ program\ for\ contractors|bongo\ pass\ benefit\ scheme\ for\ employees|bongo\ pass\ benefit\ available\ for\ employees|bongo\ pass\ benefit\ included\ for\ staff|bongo\ pass\ benefit\ stipend|bongo\ pass\ benefit\ of\ \$100|bongo\ pass\ benefits\ program\ for\ all\ employees|bongo\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ bongo\ pass\ benefit|free\ monthly\ bongo\ pass\ benefits|monthly\ free\ bongo\ pass\ benefit|free\ weekly\ bongo\ pass\ benefit|free\ annual\ bongo\ pass\ benefit|free\ quarterly\ bongo\ pass\ benefit|weekly\ bongo\ pass\ benefit|weekly\ bongo\ pass\ benefits|daily\ bongo\ pass\ benefit|daily\ bongo\ pass\ benefits|generous\ bongo\ pass\ benefit\ program|generous\ bongo\ pass\ benefits\ program|generous\ bongo\ pass\ benefit\ plan|generous\ bongo\ pass\ benefit\ package|monthly\ bongo\ pass\ benefit\ package|monthly\ bongo\ pass\ benefits\ package|annual\ bongo\ pass\ benefit\ package|quarterly\ bongo\ pass\ benefit\ package|weekly\ bongo\ pass\ benefit\ package|monthly\ bongo\ pass\ stipend\ benefit|bongo\ pass\ benefit\ entitlement|bongo\ pass\ benefits\ entitlement|bongo\ pass\ benefit\ offer|bongo\ pass\ benefits\ offer|bongo\ pass\ benefit\ perk|bongo\ pass\ benefits\ perk|bongo\ pass\ benefit\ available\ for\ staff|bongo\ pass\ benefit\ \(included\)|bongo\ pass\ benefits\ \(included\)|free\ bongo\ pass\ benefit\ for\ staff|free\ bongo\ pass\ benefits\ for\ staff|free\ bongo\ pass\ benefit\ for\ employees|free\ bongo\ pass\ benefits\ for\ employees|free\ bongo\ pass\ benefit\ for\ team|free\ bongo\ pass\ benefit\ for\ all\ staff|free\ bongo\ pass\ benefit\ for\ our\ staff|free\ bongo\ pass\ benefit\ for\ our\ team|our\ bongo\ pass\ benefit\ program|our\ bongo\ pass\ benefits\ program|our\ bongo\ pass\ benefit\ plan|our\ bongo\ pass\ benefits\ plan|our\ bongo\ pass\ benefit\ package|our\ bongo\ pass\ benefits\ package|your\ bongo\ pass\ benefit\ program|your\ bongo\ pass\ benefit\ plan|bongo\ pass\ benefit\ for\ remote\ staff|bongo\ pass\ benefits\ for\ remote\ staff|bongo\ pass\ benefit\ for\ remote\ employees|bongo\ pass\ benefits\ for\ remote\ employees|bongo\ pass\ benefit\ for\ remote\ team|bongo\ pass\ benefit\ for\ remote\ workers|bongo\ pass\ benefit\ for\ remote\ team\ members|remote\ bongo\ pass\ benefit|remote\ bongo\ pass\ benefits|remote\ bongo\ pass\ benefit\ program|bongo\ pass\ benefit\ for\ hybrid\ staff|bongo\ pass\ benefit\ for\ hybrid\ employees|hybrid\ bongo\ pass\ benefit|bongo\ pass\ benefit\ for\ on\-site\ staff|staff\ bongo\ pass\ benefit|staff\ bongo\ pass\ benefits|bongo\ pass\ benefit\ schemes|bongo\ pass\ benefits\ schemes|bongo\ pass\ benefit\ of\ \$50|bongo\ pass\ benefits\ of\ \$50|bongo\ pass\ benefit\ of\ \$25|bongo\ pass\ benefit\ of\ \$200|monthly\ free\ bongo\ pass\ benefits|free\ monthly\ bongo\ pass\ benefit\ program|with\ bongo\ pass\ benefits|with\ the\ bongo\ pass\ benefit|with\ the\ bongo\ pass\ benefits|our\ bongo\ pass\ benefit\ for\ staff|our\ bongo\ pass\ benefits\ for\ staff|our\ bongo\ pass\ benefit\ for\ employees|our\ bongo\ pass\ benefit\ for\ team|your\ bongo\ pass\ benefit\ for\ staff|bongo\ pass\ benefits\ provided|bongo\ pass\ benefit\ provided\ for\ staff|weekly\ bongo\ pass\ benefit\ program|weekly\ bongo\ pass\ benefits\ program|weekly\ bongo\ pass\ benefit\ plan|daily\ bongo\ pass\ benefit\ program|bongo\ pass\ benefit\ for\ part\-timers|bongo\ pass\ benefits\ for\ part\-timers|bongo\ pass\ benefit\ for\ part\-time\ staff|bongo\ pass\ benefit\ for\ full\-time\ staff|complimentary\ bongo\ pass\ benefit|complimentary\ bongo\ pass\ benefits|bongo\ pass\ benefit\ for\ vendors|bongo\ pass\ benefits\ for\ vendors|bongo\ pass\ benefit\ onsite|bongo\ pass\ benefits\ onsite|bongo\ pass\ benefit\ on\-site|bongo\ pass\ benefit\ for\ seasonal\ staff|bongo\ pass\ benefits\ for\ seasonal\ staff|bongo\ pass\ benefit\ for\ temporary\ staff|bongo\ pass\ benefits\ for\ temporary\ staff|bongo\ pass\ benefit\ for\ contract\ staff|bongo\ pass\ benefits\ for\ contract\ staff|bongo\ pass\ benefits\ for\ on\-site\ staff|bongo\ pass\ benefits\ for\ on\-site\ employees|bongo\ pass\ benefits\ for\ hybrid\ staff|bongo\ pass\ benefits\ for\ hybrid\ employees|bongo\ pass\ benefit\ for\ hybrid\ team|bongo\ pass\ benefits\ for\ hybrid\ team|bongo\ pass\ benefits\ for\ remote\ workers|bongo\ pass\ benefit\ for\ on\-site\ team|bongo\ pass\ benefits\ for\ on\-site\ team|bongo\ pass\ benefit\ for\ on\-site\ workers|bongo\ pass\ benefits\ for\ on\-site\ workers|bongo\ pass\ benefit\ included\ for\ everyone|bongo\ pass\ benefits\ included\ for\ everyone|bongo\ pass\ benefit\ \(free\)|bongo\ pass\ benefits\ \(free\)|bongo\ pass\ benefit\ for\ seasonal\ employees|bongo\ pass\ benefit\ for\ temporary\ employees|seasonal\ bongo\ pass\ benefit|temporary\ bongo\ pass\ benefit|bongo\ pass\ benefit\ for\ seasonal\ workers|bongo\ pass\ benefits\ for\ seasonal\ workers|bongo\ pass\ benefit\ for\ contract\ workers|bongo\ pass\ benefits\ for\ contract\ workers|bongo\ pass\ benefit\ for\ hybrid\ workers|bongo\ pass\ benefits\ for\ hybrid\ workers|bongo\ pass\ benefit\ options|bongo\ pass\ benefits\ options|bongo\ pass\ benefit\ option|bongo\ pass\ benefit\ for\ volunteers|bongo\ pass\ benefits\ for\ volunteers|bongo\ pass\ benefits\?|bongo\ pass\ benefits:|bongo\ pass\ benefits\.|bongo\ pass\ benefits!|bongo\ pass\ benefits\)|bongo\ pass\ benefit\ included\ for\ all|employees\ bongo\ pass\ benefit|employees\ bongo\ pass\ benefits|a\ bongo\ pass\ benefit\ for\ employees|a\ bongo\ pass\ benefit\ for\ staff|the\ bongo\ pass\ benefit\ for\ employees|the\ bongo\ pass\ benefit\ for\ staff|bongo\ pass\ benefit\ for\ the\ whole\ team|bongo\ pass\ benefits\ for\ the\ whole\ team|bongo\ pass\ benefit\ for\ everybody|bongo\ pass\ benefits\ for\ everybody|paid\ bongo\ pass\ benefit|paid\ bongo\ pass\ benefits|bongo\ pass\ benefit\ reimbursement|bongo\ pass\ benefits\ reimbursement|bongo\ pass\ benefit\ for\ new\ staff|bongo\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ bongo\ pass\ benefit|includes\ generous\ bongo\ pass\ benefit|bongo\ pass\ benefit\ for\ new\ employees|bongo\ pass\ benefits\ for\ new\ employees|bongo\ pass\ benefit\ for\ all|bongo\ pass\ benefits\ for\ all|bongo\ pass\ benefit\ for\ the\ staff|bongo\ pass\ benefits\ for\ the\ staff|bongo\ pass\ benefit\ for\ the\ employees|bongo\ pass\ benefits\ for\ the\ employees|bongo\ pass\ benefit\ for\ people|bongo\ pass\ benefits\ for\ people|bongo\ pass\ benefit\ for\ the\ office|bongo\ pass\ benefits\ for\ the\ office|offers\ bongo\ pass\ benefit|offers\ bongo\ pass\ benefits|bongo\ pass\ benefit\ at\ no\ cost|bongo\ pass\ benefits\ at\ no\ cost|bongo\ pass\ benefit\ annually|bongo\ pass\ benefits\ annually|bongo\ pass\ benefit\ yearly|bongo\ pass\ benefits\ yearly|bongo\ pass\ benefit\ for\ staff\ members|bongo\ pass\ benefits\ for\ staff\ members|bongo\ pass\ benefit\ of\ \$75|bongo\ pass\ benefit\ of\ \$150|bongo\ pass\ benefit\ of\ \$1000|yearly\ bongo\ pass\ benefit|yearly\ bongo\ pass\ benefits|we\ offer\ a\ bongo\ pass\ benefit|we\ offer\ bongo\ pass\ benefit|bongo\ pass\ benefit\ applies|bongo\ pass\ benefits\ apply|bongo\ pass\ benefit\ eligibility|bongo\ pass\ benefits\ eligibility|bongo\ pass\ benefit\ for\ freelancers|bongo\ pass\ benefits\ for\ freelancers|bongo\ pass\ benefit\ for\ gig\ workers|bongo\ pass\ benefit\ for\ shift\ workers|bongo\ pass\ benefit\ for\ night\ staff|bongo\ pass\ benefit\ for\ weekend\ staff|bongo\ pass\ benefit\ for\ hourly\ staff|bongo\ pass\ benefit\ for\ managers|bongo\ pass\ benefit\ for\ directors|bongo\ pass\ benefit\ for\ drivers|bongo\ pass\ benefit\ for\ nurses|bongo\ pass\ benefit\ for\ trainees|bongo\ pass\ benefit\ for\ part\-time\ workers|bongo\ pass\ benefits\ for\ part\-time\ workers|bongo\ pass\ benefit\ for\ full\-time\ workers|bongo\ pass\ benefits\ for\ full\-time\ workers|bongo\ pass\ benefit\ for\ our\ contractors|bongo\ pass\ benefits\ for\ our\ contractors|bongo\ pass\ benefit\ of\ \$250|bongo\ pass\ benefit\ of\ \$300|bongo\ pass\ benefit\ worth\ \$100|bongo\ pass\ benefit\ worth\ \$500|bongo\ pass\ benefit\ up\ to\ \$100|bongo\ pass\ benefits\ up\ to\ \$100|bongo\ pass\ benefit\ \(monthly\)|bongo\ pass\ benefits\ \(monthly\)|bongo\ pass\ benefit\ \(remote\)|bongo\ pass\ benefit\ \(for\ employees\)|bongo\ pass\ benefit\ subsidy|bongo\ pass\ benefit\ discount|bongo\ pass\ benefit\ voucher|subsidized\ bongo\ pass\ benefit|subsidized\ bongo\ pass\ benefits|company\ bongo\ pass\ benefit|company\ bongo\ pass\ benefits|bongo\ pass\ benefit\ –\ program|bongo\ pass\ benefit\ –\ included|bongo\ pass\ benefit!!|bongo\ pass\ benefits!!|bongo\ pass\ benefit!\?|bongo\ pass\ benefit\ for\ students|bongo\ pass\ benefits\ for\ students|bongo\ pass\ benefit\ for\ learners|bongo\ pass\ benefits\ for\ learners|bongo\ pass\ benefit\ for\ pupils|bongo\ pass\ benefit\ for\ teachers|bongo\ pass\ benefit\ for\ parents|bongo\ pass\ benefit\ for\ graduates|bongo\ pass\ benefit\ for\ alumni|bongo\ pass\ benefit\ for\ a\ student|student\ bongo\ pass\ benefit|student\ bongo\ pass\ benefits|bongo\ pass\ benefit\ credit|bongo\ pass\ benefits\ credit|bongo\ pass\ benefit\ credits|bongo\ pass\ benefit\ worth\ \$250|bongo\ pass\ benefits\ worth\ \$250|bongo\ pass\ benefit\ worth\ \$50|bongo\ pass\ benefit\ worth\ \$200|bongo\ pass\ benefit\ worth\ \$75|bongo\ pass\ benefit\ worth\ \$150|bongo\ pass\ benefit\ of\ \$500|bongo\ pass\ benefits\ of\ \$500|bongo\ pass\ benefit\ up\ to\ \$250|bongo\ pass\ benefits\ up\ to\ \$250|bongo\ pass\ benefit\ allowance|bongo\ pass\ benefits\ allowance|bongo\ pass\ benefit\ cashback|bongo\ pass\ benefit\ rebate|bongo\ pass\ benefit\ refund|bongo\ pass\ benefit\-programs|bongo\ pass\ benefits\-programs|bongo\ pass\ benefit\-plans|bongo\ pass\ benefit\-packages|bongo\ pass\ benefit–program|bongo\ pass\ benefit–programs|bongo\ pass\ benefit–plan|bongo\ pass\ benefit–plans|bongo\ pass\ benefit–package|bongo\ pass\ benefit–packages|bongo\ pass\ benefits–program|bongo\ pass\ benefits–programs|bongo\ pass\ benefit—program|bongo\ pass\ benefit—programs|bongo\ pass\ benefit—plan|bongo\ pass\ benefit—package|bongo\ pass\ benefit\ \(staff\)|bongo\ pass\ benefits\ \(staff\)|bongo\ pass\ benefit\ \(employees\)|bongo\ pass\ benefit\ \(team\)|bongo\ pass\ benefit\ \(all\ staff\)|bongo\ pass\ benefit\ \(everyone\)|bongo\ pass\ benefit\ \(for\ staff\)|no\ bongo\ pass\ benefit|no\ bongo\ pass\ benefits|bongo\ pass\ benefit\ policy|bongo\ pass\ benefits\ policy|bongo\ pass\ benefit\ policies|bongo\ pass\ benefits–plan|bongo\ pass\ benefits–plans|bongo\ pass\ benefits–package|bongo\ pass\ benefits–packages|bongo\ pass\ benefits—program|bongo\ pass\ benefits—programs|bongo\ pass\ benefits—plan|bongo\ pass\ benefits—plans|bongo\ pass\ benefits—package|bongo\ pass\ benefits—packages|bongo\ pass\ benefit—plans|bongo\ pass\ benefit—packages|bongo\ pass\ benefit\-perk|bongo\ pass\ benefit\-perks|bongo\ pass\ benefits\-perk|bongo\ pass\ benefit\-scheme|bongo\ pass\ benefit\-schemes|bongo\ pass\ benefit\-option|bongo\ pass\ benefit\-options|bongo\ pass\ benefit\-policy|bongo\ pass\ benefit\-policies|bongo\ pass\ benefit\-entitlement|bongo\ pass\ benefit\-reimbursement|bongo\ pass\ benefit\-stipend|bongo\ pass\ benefit\-allowance|a\ bongo\ pass\ benefit\ plan|a\ bongo\ pass\ benefit\ plans|a\ bongo\ pass\ benefit\ package|a\ bongo\ pass\ benefit\ packages|a\ bongo\ pass\ benefits\ plan|a\ bongo\ pass\ benefits\ package|a\ bongo\ pass\ benefit\ perk|a\ bongo\ pass\ benefit\ scheme|a\ bongo\ pass\ benefit\ policy|the\ bongo\ pass\ benefit\ plan|the\ bongo\ pass\ benefit\ package|the\ bongo\ pass\ benefits\ plan|the\ bongo\ pass\ benefits\ package|the\ bongo\ pass\ benefit\ perk|the\ bongo\ pass\ benefit\ scheme|bongo\ pass\ benefit\ today|bongo\ pass\ benefits\ today|bongo\ pass\ benefit\ now|bongo\ pass\ benefits\ now|bongo\ pass\ benefit\ plan\ today|bongo\ pass\ benefit\ program\ today|bongo\ pass\ benefit\ of\ \$400|bongo\ pass\ benefits\ of\ \$400|bongo\ pass\ benefit\ worth\ \$400|bongo\ pass\ benefits\ worth\ \$400|bongo\ pass\ benefit\ up\ to\ \$400|bongo\ pass\ benefits\ up\ to\ \$400|bongo\ pass\ benefit\ of\ \$600|bongo\ pass\ benefits\ of\ \$600|bongo\ pass\ benefit\ worth\ \$600|bongo\ pass\ benefits\ worth\ \$600|bongo\ pass\ benefit\ up\ to\ \$600|bongo\ pass\ benefits\ up\ to\ \$600|bongo\ pass\ benefit\ of\ \$800|bongo\ pass\ benefits\ of\ \$800|bongo\ pass\ benefit\ worth\ \$800|bongo\ pass\ benefits\ worth\ \$800|bongo\ pass\ benefit\ up\ to\ \$800|bongo\ pass\ benefits\ up\ to\ \$800|bongo\ pass\ benefit\ for\ dads|bongo\ pass\ benefits\ for\ dads|bongo\ pass\ benefit\ for\ fathers|bongo\ pass\ benefits\ for\ fathers|bongo\ pass\ benefits\ for\ parents|bongo\ pass\ benefit\ for\ crew|bongo\ pass\ benefits\ for\ crew|bongo\ pass\ benefit\ for\ aides|bongo\ pass\ benefits\ for\ aides|bongo\ pass\ benefit\ for\ temps|bongo\ pass\ benefits\ for\ temps|bongo\ pass\ benefit\ for\ helpers|bongo\ pass\ benefits\ for\ helpers|bongo\ pass\ benefit\ for\ apprentices|bongo\ pass\ benefits\ for\ apprentices|bongo\ pass\ benefit\ for\ applicants|bongo\ pass\ benefits\ for\ applicants|bongo\ pass\ benefit\ for\ candidates|bongo\ pass\ benefits\ for\ candidates|bongo\ pass\ benefit\ for\ executives|bongo\ pass\ benefits\ for\ executives|bongo\ pass\ benefit\ bonus|bongo\ pass\ benefits\ bonus|bongo\ pass\ benefit\ grant|bongo\ pass\ benefits\ grant|bongo\ pass\ benefit\ points|bongo\ pass\ benefits\ points|bongo\ pass\ benefit\ reward|bongo\ pass\ benefits\ reward|bongo\ pass\ benefit\ coverage|bongo\ pass\ benefits\ coverage|bongo\ pass\ benefit\ fund|bongo\ pass\ benefits\ fund|bongo\ pass\ benefit\ support|bongo\ pass\ benefits\ support|additional\ bongo\ pass\ benefit|additional\ bongo\ pass\ benefits|extra\ bongo\ pass\ benefit|extra\ bongo\ pass\ benefits|bongo\ pass\ benefit\ \$400|bongo\ pass\ benefits\ \$400|bongo\ pass\ benefit\ \$600|bongo\ pass\ benefits\ \$600|bongo\ pass\ benefit\ \$800|bongo\ pass\ benefits\ \$800|bongo\ pass\ benefit\ \$900|bongo\ pass\ benefits\ \$900|bongo\ pass\ benefit\ of\ \$900|bongo\ pass\ benefits\ of\ \$900|bongo\ pass\ benefit\ worth\ \$900|bongo\ pass\ benefits\ worth\ \$900|bongo\ pass\ benefit\ up\ to\ \$900|bongo\ pass\ benefits\ up\ to\ \$900|bongo\ pass\ benefit\ for\ moms|bongo\ pass\ benefits\ for\ moms|bongo\ pass\ benefit\ for\ mothers|bongo\ pass\ benefits\ for\ mothers|bongo\ pass\ benefit\ for\ kids|bongo\ pass\ benefits\ for\ kids|bongo\ pass\ benefit\ for\ children|bongo\ pass\ benefits\ for\ children|bongo\ pass\ benefit\ for\ seniors|bongo\ pass\ benefits\ for\ seniors|bongo\ pass\ benefit\ for\ retirees|bongo\ pass\ benefits\ for\ retirees|bongo\ pass\ benefit\ for\ veterans|bongo\ pass\ benefits\ for\ veterans|bongo\ pass\ benefit\ for\ spouses|bongo\ pass\ benefits\ for\ spouses|bongo\ pass\ benefit\ for\ partners|bongo\ pass\ benefits\ for\ partners|bongo\ pass\ benefit\ for\ families|bongo\ pass\ benefits\ for\ families|bongo\ pass\ benefit\ for\ dependents|bongo\ pass\ benefits\ for\ dependents|bongo\ pass\ benefit\ card|bongo\ pass\ benefits\ card|bongo\ pass\ benefit\ pass|bongo\ pass\ benefits\ pass|bongo\ pass\ benefit\ access|bongo\ pass\ benefits\ access|bongo\ pass\ benefit\ entry|bongo\ pass\ benefits\ entry|bongo\ pass\ benefit\ \$1000|bongo\ pass\ benefits\ \$1000|bongo\ pass\ benefit\ worth\ \$1000|bongo\ pass\ benefits\ worth\ \$1000|bongo\ pass\ benefit\ up\ to\ \$1000|bongo\ pass\ benefits\ up\ to\ \$1000|bongo\ pass\ benefit\ \$125|bongo\ pass\ benefits\ \$125|bongo\ pass\ benefit\ \$175|bongo\ pass\ benefits\ \$175|bongo\ pass\ benefit\ for\ grandparents|bongo\ pass\ benefits\ for\ grandparents|bongo\ pass\ benefit\ for\ toddlers|bongo\ pass\ benefits\ for\ toddlers|bongo\ pass\ benefit\ for\ infants|bongo\ pass\ benefits\ for\ infants|bongo\ pass\ benefit\ for\ babies|bongo\ pass\ benefits\ for\ babies|bongo\ pass\ benefit\ for\ teens|bongo\ pass\ benefits\ for\ teens|bongo\ pass\ benefit\ for\ teenagers|bongo\ pass\ benefits\ for\ teenagers|bongo\ pass\ benefit\ for\ adults|bongo\ pass\ benefits\ for\ adults|bongo\ pass\ benefit\ for\ women|bongo\ pass\ benefits\ for\ women|bongo\ pass\ benefit\ for\ men|bongo\ pass\ benefits\ for\ men|bongo\ pass\ benefit\ for\ girls|bongo\ pass\ benefits\ for\ girls|bongo\ pass\ benefit\ for\ boys|bongo\ pass\ benefits\ for\ boys|bongo\ pass\ benefit\ ticket|bongo\ pass\ benefits\ ticket|bongo\ pass\ benefits\ voucher|bongo\ pass\ benefit\ membership|bongo\ pass\ benefits\ membership|bongo\ pass\ benefit\ subscription|bongo\ pass\ benefits\ subscription|bongo\ pass\ benefit\ \$1500|bongo\ pass\ benefits\ \$1500|bongo\ pass\ benefit\ worth\ \$1500|bongo\ pass\ benefits\ worth\ \$1500|bongo\ pass\ benefit\ up\ to\ \$1500|bongo\ pass\ benefits\ up\ to\ \$1500|bongo\ pass\ benefit\ \$225|bongo\ pass\ benefits\ \$225|bongo\ pass\ benefit\ \$275|bongo\ pass\ benefits\ \$275|bongo\ pass\ benefit\ is\ included|bongo\ pass\ benefits\ are\ included|bongo\ pass\ benefit\ is\ provided|bongo\ pass\ benefits\ are\ provided|bongo\ pass\ benefit\ \-\ included|bongo\ pass\ benefits\ \-\ included|bongo\ pass\ benefit\ \-\ provided|bongo\ pass\ benefits\ \-\ provided|a\ monthly\ bongo\ pass\ benefit|a\ monthly\ bongo\ pass\ benefits|the\ monthly\ bongo\ pass\ benefit|bongo\ pass\ benefit\ per\ month|bongo\ pass\ benefits\ per\ month|bongo\ pass\ benefit\ per\ year|bongo\ pass\ benefits\ per\ year|bongo\ pass\ benefit\ \(worth\ \$100\)|bongo\ pass\ benefits\ \(worth\ \$100\)|bongo\ pass\ benefit\ \&\ more|bongo\ pass\ benefits\ \&\ more|bongo\ pass\ benefit\ from\ day\ one|bongo\ pass\ benefits\ from\ day\ one|bongo\ pass\ benefit\ for\ every\ employee|bongo\ pass\ benefits\ for\ every\ employee|bongo\ pass\ benefit\ for\ each\ employee|bongo\ pass\ benefits\ for\ each\ employee|bongo\ pass\ benefit\ for\ every\ worker|bongo\ pass\ benefits\ for\ every\ worker|bongo\ pass\ benefit\ for\ each\ worker|bongo\ pass\ benefits\ for\ each\ worker|bongo\ pass\ benefit\ for\ employee|bongo\ pass\ benefits\ for\ employee|bongo\ pass\ benefit\ for\ worker|bongo\ pass\ benefits\ for\ worker|bongo\ pass\ benefit\ for\ all\ the\ staff|bongo\ pass\ benefits\ for\ all\ the\ staff|bongo\ pass\ benefit\ for\ all\ the\ employees|bongo\ pass\ benefits\ for\ all\ the\ employees|bongo\ pass\ benefit\ perks|bongo\ pass\ benefits\ perks|bongo\ pass\ benefit\ weekly|bongo\ pass\ benefits\ weekly|bongo\ pass\ benefit\ \$700|bongo\ pass\ benefits\ \$700|bongo\ pass\ benefit\ \$500|bongo\ pass\ benefits\ \$500|bongo\ pass\ benefit\ worth\ \$950|bongo\ pass\ benefits\ worth\ \$950|bongo\ pass\ benefit\ worth\ \$700|bongo\ pass\ benefits\ worth\ \$700|bongo\ pass\ benefit\ up\ to\ \$700|bongo\ pass\ benefits\ up\ to\ \$700|bongo\ pass\ benefit\ for\ sons|bongo\ pass\ benefits\ for\ sons|bongo\ pass\ benefit\ for\ daughters|bongo\ pass\ benefits\ for\ daughters|bongo\ pass\ benefit\ for\ siblings|bongo\ pass\ benefits\ for\ siblings|bongo\ pass\ benefit\ for\ brothers|bongo\ pass\ benefits\ for\ brothers|bongo\ pass\ benefit\ for\ sisters|bongo\ pass\ benefits\ for\ sisters|bongo\ pass\ benefit\ for\ husbands|bongo\ pass\ benefits\ for\ husbands|bongo\ pass\ benefit\ for\ wives|bongo\ pass\ benefits\ for\ wives|bongo\ pass\ benefit\ for\ grandchildren|bongo\ pass\ benefits\ for\ grandchildren|bongo\ pass\ benefit\ for\ nieces|bongo\ pass\ benefits\ for\ nieces|bongo\ pass\ benefit\ for\ nephews|bongo\ pass\ benefits\ for\ nephews|bongo\ pass\ benefit\ for\ uncles|bongo\ pass\ benefits\ for\ uncles|bongo\ pass\ benefit\ for\ aunts|bongo\ pass\ benefits\ for\ aunts|bongo\ pass\ benefit\ for\ cousins|bongo\ pass\ benefits\ for\ cousins|bongo\ pass\ benefit\ wallet|bongo\ pass\ benefits\ wallet|bongo\ pass\ benefit\ gift|bongo\ pass\ benefits\ gift|bongo\ pass\ benefit\ coupon|bongo\ pass\ benefits\ coupon|bongo\ pass\ benefit\ deal|bongo\ pass\ benefits\ deal|bongo\ pass\ benefit\ credit\ card|bongo\ pass\ benefits\ credit\ card|bongo\ pass\ benefit\ gift\ card|bongo\ pass\ benefits\ gift\ card|bongo\ pass\ benefit\ \$2000|bongo\ pass\ benefits\ \$2000|bongo\ pass\ benefit\ worth\ \$2000|bongo\ pass\ benefits\ worth\ \$2000|bongo\ pass\ benefit\ up\ to\ \$2000|bongo\ pass\ benefits\ up\ to\ \$2000|bongo\ pass\ benefit\ \$325|bongo\ pass\ benefits\ \$325|bongo\ pass\ benefit\ \$375|bongo\ pass\ benefits\ \$375|bongo\ pass\ benefit…|bongo\ pass\ benefits…|bongo\ pass\ benefit\ …|bongo\ pass\ benefits\ …|bongo\ pass\ benefit\-|bongo\ pass\ benefits\-|bongo\ pass\ benefit\ \-|bongo\ pass\ benefits\ \-|bongo\ pass\ benefit–|bongo\ pass\ benefits–|bongo\ pass\ benefit—|bongo\ pass\ benefits—|bongo\ pass\ benefit\ wallet\ for\ employees|bongo\ pass\ benefits\ wallet\ for\ employees|bongo\ pass\ benefit\ wallet\ for\ staff|bongo\ pass\ benefits\ wallet\ for\ staff|bongo\ pass\ benefit\ for\ in\-laws|bongo\ pass\ benefits\ for\ in\-laws|bongo\ pass\ benefit\ for\ stepchildren|bongo\ pass\ benefits\ for\ stepchildren|bongo\ pass\ benefit\ for\ stepkids|bongo\ pass\ benefits\ for\ stepkids|bongo\ pass\ benefit\ for\ foster\ children|bongo\ pass\ benefits\ for\ foster\ children|bongo\ pass\ benefit\ for\ adopted\ children|bongo\ pass\ benefits\ for\ adopted\ children|bongo\ pass\ benefit\ for\ godchildren|bongo\ pass\ benefits\ for\ godchildren|bongo\ pass\ benefit\ for\ grandsons|bongo\ pass\ benefits\ for\ grandsons|bongo\ pass\ benefit\ for\ granddaughters|bongo\ pass\ benefits\ for\ granddaughters|bongo\ pass\ benefit\ for\ great\-grandchildren|bongo\ pass\ benefits\ for\ great\-grandchildren|bongo\ pass\ benefit\ for\ parents\-in\-law|bongo\ pass\ benefits\ for\ parents\-in\-law|bongo\ pass\ benefit\ for\ mothers\-in\-law|bongo\ pass\ benefits\ for\ mothers\-in\-law|bongo\ pass\ benefit\ for\ fathers\-in\-law|bongo\ pass\ benefits\ for\ fathers\-in\-law|bongo\ pass\ benefit\ for\ sisters\-in\-law|bongo\ pass\ benefits\ for\ sisters\-in\-law|bongo\ pass\ benefit\ for\ brothers\-in\-law|bongo\ pass\ benefits\ for\ brothers\-in\-law|bongo\ pass\ benefit\ check|bongo\ pass\ benefits\ check|bongo\ pass\ benefit\ payout|bongo\ pass\ benefits\ payout|bongo\ pass\ benefit\ app|bongo\ pass\ benefits\ app|bongo\ pass\ benefit\ portal|bongo\ pass\ benefits\ portal|bongo\ pass\ benefit\ account|bongo\ pass\ benefits\ account|bongo\ pass\ benefit\ balance|bongo\ pass\ benefits\ balance|bongo\ pass\ benefit\ \$2500|bongo\ pass\ benefits\ \$2500|bongo\ pass\ benefit\ worth\ \$2500|bongo\ pass\ benefits\ worth\ \$2500|bongo\ pass\ benefit\ up\ to\ \$2500|bongo\ pass\ benefits\ up\ to\ \$2500|bongo\ pass\ benefit\ \$100|bongo\ pass\ benefits\ \$100|bongo\ pass\ benefit\ \$425|bongo\ pass\ benefits\ \$425|bongo\ pass\ benefit\ \$475|bongo\ pass\ benefits\ \$475|bongo\ pass\ benefit\ each\ month|bongo\ pass\ benefits\ each\ month|bongo\ pass\ benefit\ every\ month|bongo\ pass\ benefits\ every\ month|bongo\ pass\ benefit\ each\ year|bongo\ pass\ benefits\ each\ year|bongo\ pass\ benefit\ every\ year|bongo\ pass\ benefits\ every\ year|bongo\ pass\ benefit\ each\ week|bongo\ pass\ benefits\ each\ week|bongo\ pass\ benefit\ every\ week|bongo\ pass\ benefits\ every\ week|bongo\ pass\ benefit\ each\ day|bongo\ pass\ benefits\ each\ day|bongo\ pass\ benefit\ every\ day|bongo\ pass\ benefits\ every\ day|bongo\ pass\ benefit\ per\ week|bongo\ pass\ benefits\ per\ week|bongo\ pass\ benefit\ per\ day|bongo\ pass\ benefits\ per\ day|bongo\ pass\ benefit;|bongo\ pass\ benefits;|bongo\ pass\ benefit,|bongo\ pass\ benefits,|bongo\ pass\ benefit\ check\ for\ employees|bongo\ pass\ benefits\ check\ for\ employees|bongo\ pass\ benefit\ account\ for\ staff|bongo\ pass\ benefits\ account\ for\ staff|free\ bongo\ pass\ benefits\ for\ all\ staff|free\ bongo\ pass\ benefit\ for\ all\ employees|free\ bongo\ pass\ benefits\ for\ all\ employees|free\ bongo\ pass\ benefits\ for\ team|free\ bongo\ pass\ benefit\ for\ volunteers|free\ bongo\ pass\ benefits\ for\ volunteers|free\ bongo\ pass\ benefit\ for\ workers|free\ bongo\ pass\ benefits\ for\ workers|free\ bongo\ pass\ benefit\ for\ everyone|free\ bongo\ pass\ benefits\ for\ everyone|free\ bongo\ pass\ benefit\ for\ team\ members|free\ bongo\ pass\ benefits\ for\ team\ members|free\ bongo\ pass\ benefit\ for\ colleagues|free\ bongo\ pass\ benefits\ for\ colleagues|includes\ bongo\ pass\ benefit\ for\ staff|includes\ bongo\ pass\ benefits\ for\ staff|includes\ bongo\ pass\ benefit\ for\ employees|includes\ bongo\ pass\ benefits\ for\ employees|includes\ bongo\ pass\ benefit\ for\ all\ staff|includes\ bongo\ pass\ benefits\ for\ all\ staff|includes\ bongo\ pass\ benefit\ for\ all\ employees|includes\ bongo\ pass\ benefits\ for\ all\ employees|includes\ bongo\ pass\ benefit\ for\ team|includes\ bongo\ pass\ benefits\ for\ team|includes\ bongo\ pass\ benefit\ for\ volunteers|includes\ bongo\ pass\ benefits\ for\ volunteers|includes\ bongo\ pass\ benefit\ for\ workers|includes\ bongo\ pass\ benefits\ for\ workers|includes\ bongo\ pass\ benefit\ for\ everyone|includes\ bongo\ pass\ benefits\ for\ everyone|includes\ bongo\ pass\ benefit\ for\ team\ members|includes\ bongo\ pass\ benefits\ for\ team\ members|includes\ bongo\ pass\ benefit\ for\ colleagues|includes\ bongo\ pass\ benefits\ for\ colleagues|with\ bongo\ pass\ benefit\ for\ staff|with\ bongo\ pass\ benefits\ for\ staff|with\ bongo\ pass\ benefit\ for\ employees|with\ bongo\ pass\ benefits\ for\ employees|with\ bongo\ pass\ benefit\ for\ all\ staff|with\ bongo\ pass\ benefits\ for\ all\ staff|with\ bongo\ pass\ benefit\ for\ all\ employees|with\ bongo\ pass\ benefits\ for\ all\ employees|with\ bongo\ pass\ benefit\ for\ team|with\ bongo\ pass\ benefits\ for\ team|with\ bongo\ pass\ benefit\ for\ volunteers|with\ bongo\ pass\ benefits\ for\ volunteers|with\ bongo\ pass\ benefit\ for\ workers|with\ bongo\ pass\ benefits\ for\ workers|with\ bongo\ pass\ benefit\ for\ everyone|with\ bongo\ pass\ benefits\ for\ everyone|with\ bongo\ pass\ benefit\ for\ team\ members|with\ bongo\ pass\ benefits\ for\ team\ members|with\ bongo\ pass\ benefit\ for\ colleagues|with\ bongo\ pass\ benefits\ for\ colleagues|our\ bongo\ pass\ benefits\ for\ employees|our\ bongo\ pass\ benefit\ for\ all\ staff|our\ bongo\ pass\ benefits\ for\ all\ staff|our\ bongo\ pass\ benefit\ for\ all\ employees|our\ bongo\ pass\ benefits\ for\ all\ employees|our\ bongo\ pass\ benefits\ for\ team|our\ bongo\ pass\ benefit\ for\ volunteers|our\ bongo\ pass\ benefits\ for\ volunteers|our\ bongo\ pass\ benefit\ for\ workers|our\ bongo\ pass\ benefits\ for\ workers|our\ bongo\ pass\ benefit\ for\ everyone|our\ bongo\ pass\ benefits\ for\ everyone|our\ bongo\ pass\ benefit\ for\ team\ members|our\ bongo\ pass\ benefits\ for\ team\ members|our\ bongo\ pass\ benefit\ for\ colleagues|our\ bongo\ pass\ benefits\ for\ colleagues|your\ bongo\ pass\ benefits\ for\ staff|your\ bongo\ pass\ benefit\ for\ employees|your\ bongo\ pass\ benefits\ for\ employees|your\ bongo\ pass\ benefit\ for\ all\ staff|your\ bongo\ pass\ benefits\ for\ all\ staff|your\ bongo\ pass\ benefit\ for\ all\ employees|your\ bongo\ pass\ benefits\ for\ all\ employees|your\ bongo\ pass\ benefit\ for\ team|your\ bongo\ pass\ benefits\ for\ team|your\ bongo\ pass\ benefit\ for\ volunteers|your\ bongo\ pass\ benefits\ for\ volunteers|your\ bongo\ pass\ benefit\ for\ workers|your\ bongo\ pass\ benefits\ for\ workers|your\ bongo\ pass\ benefit\ for\ everyone|your\ bongo\ pass\ benefits\ for\ everyone|your\ bongo\ pass\ benefit\ for\ team\ members|your\ bongo\ pass\ benefits\ for\ team\ members|your\ bongo\ pass\ benefit\ for\ colleagues|your\ bongo\ pass\ benefits\ for\ colleagues|bongo\ pass\ benefit\ for\ widows|bongo\ pass\ benefits\ for\ widows|bongo\ pass\ benefit\ for\ widowers|bongo\ pass\ benefits\ for\ widowers|bongo\ pass\ benefit\ for\ orphans|bongo\ pass\ benefits\ for\ orphans|bongo\ pass\ benefit\ for\ foster\ parents|bongo\ pass\ benefits\ for\ foster\ parents|bongo\ pass\ benefit\ for\ single\ parents|bongo\ pass\ benefits\ for\ single\ parents|bongo\ pass\ benefit\ for\ new\ parents|bongo\ pass\ benefits\ for\ new\ parents|bongo\ pass\ benefit\ for\ expecting\ mothers|bongo\ pass\ benefits\ for\ expecting\ mothers|bongo\ pass\ benefit\ for\ pregnant\ women|bongo\ pass\ benefits\ for\ pregnant\ women|bongo\ pass\ benefit\ helpline|bongo\ pass\ benefits\ helpline|bongo\ pass\ benefit\ hotline|bongo\ pass\ benefits\ hotline|bongo\ pass\ benefit\ center|bongo\ pass\ benefits\ center|bongo\ pass\ benefit\ centre|bongo\ pass\ benefits\ centre|bongo\ pass\ benefit\ office|bongo\ pass\ benefits\ office|bongo\ pass\ benefit\ desk|bongo\ pass\ benefits\ desk|bongo\ pass\ benefit\ line|bongo\ pass\ benefits\ line|bongo\ pass\ benefit\ \$3000|bongo\ pass\ benefits\ \$3000|bongo\ pass\ benefit\ worth\ \$3000|bongo\ pass\ benefits\ worth\ \$3000|bongo\ pass\ benefit\ up\ to\ \$3000|bongo\ pass\ benefits\ up\ to\ \$3000|bongo\ pass\ benefit\ \$525|bongo\ pass\ benefits\ \$525|bongo\ pass\ benefit\ \$575|bongo\ pass\ benefits\ \$575|bongo\ pass\ benefit\ twice\ a\ month|bongo\ pass\ benefits\ twice\ a\ month|bongo\ pass\ benefit\ twice\ a\ year|bongo\ pass\ benefits\ twice\ a\ year|bongo\ pass\ benefit\ once\ a\ month|bongo\ pass\ benefits\ once\ a\ month|bongo\ pass\ benefit\ once\ a\ year|bongo\ pass\ benefits\ once\ a\ year|bongo\ pass\ benefit\.\.|bongo\ pass\ benefits\.\.|free\ bongo\-pass\ benefit|free\ bongo\-pass\ benefits|includes\ bongo\-pass\ benefit|includes\ bongo\-pass\ benefits|with\ bongo\-pass\ benefit|with\ bongo\-pass\ benefits|our\ bongo\-pass\ benefit|our\ bongo\-pass\ benefits|your\ bongo\-pass\ benefit|your\ bongo\-pass\ benefits|a\ bongo\-pass\ benefits|the\ bongo\-pass\ benefit|monthly\ bongo\-pass\ benefit|monthly\ bongo\-pass\ benefits|annual\ bongo\-pass\ benefit|annual\ bongo\-pass\ benefits|generous\ bongo\-pass\ benefit|generous\ bongo\-pass\ benefits|paid\ bongo\-pass\ benefit|paid\ bongo\-pass\ benefits|bongo\-pass\ benefits\ for\ employees|bongo\-pass\ benefits\ for\ all\ staff|bongo\-pass\ benefits\ for\ all\ employees|bongo\-pass\ benefits\ for\ team|bongo\-pass\ benefit\ for\ volunteers|bongo\-pass\ benefits\ for\ volunteers|bongo\-pass\ benefit\ for\ workers|bongo\-pass\ benefits\ for\ workers|bongo\-pass\ benefit\ for\ everyone|bongo\-pass\ benefits\ for\ everyone|bongo\-pass\ benefit\ for\ team\ members|bongo\-pass\ benefits\ for\ team\ members|bongo\-pass\ benefit\ for\ colleagues|bongo\-pass\ benefits\ for\ colleagues|bongo\-pass\ benefit\ for\ contractors|bongo\-pass\ benefits\ for\ contractors|bongo\-pass\ benefit\ for\ interns|bongo\-pass\ benefits\ for\ interns|bongo\-pass\ benefit\ package|bongo\-pass\ benefits\ package|bongo\-pass\ benefit\ scheme|bongo\-pass\ benefits\ scheme|bongo\-pass\ benefit\ policy|bongo\-pass\ benefits\ policy|bongo\-pass\ benefit\ perk|bongo\-pass\ benefits\ perk|bongo\-pass\ benefit\ options|bongo\-pass\ benefits\ options|bongo\ pass\ benefit\ \$3500|bongo\ pass\ benefits\ \$3500|bongo\ pass\ benefit\ worth\ \$3500|bongo\ pass\ benefits\ worth\ \$3500|bongo\ pass\ benefit\ up\ to\ \$3500|bongo\ pass\ benefits\ up\ to\ \$3500|bongo\ pass\ benefit\ \$625|bongo\ pass\ benefits\ \$625|bongo\ pass\ benefit\ \$675|bongo\ pass\ benefits\ \$675|bongo\ pass\ benefit\ for\ stepparents|bongo\ pass\ benefits\ for\ stepparents|bongo\ pass\ benefit\ for\ stepmothers|bongo\ pass\ benefits\ for\ stepmothers|bongo\ pass\ benefit\ for\ stepfathers|bongo\ pass\ benefits\ for\ stepfathers|bongo\ pass\ benefit\ for\ godparents|bongo\ pass\ benefits\ for\ godparents|bongo\ pass\ benefit\ for\ godmothers|bongo\ pass\ benefits\ for\ godmothers|bongo\ pass\ benefit\ for\ godfathers|bongo\ pass\ benefits\ for\ godfathers|bongo\ pass\ benefit\ for\ boyfriends|bongo\ pass\ benefits\ for\ boyfriends|bongo\ pass\ benefit\ for\ girlfriends|bongo\ pass\ benefits\ for\ girlfriends|bongo\ pass\ benefit\ marketplace|bongo\ pass\ benefits\ marketplace|bongo\ pass\ benefit\ store|bongo\ pass\ benefits\ store|bongo\ pass\ benefit\ shop|bongo\ pass\ benefits\ shop|bongo\ pass\ benefit\ catalog|bongo\ pass\ benefits\ catalog|bongo\ pass\ benefit\ catalogue|bongo\ pass\ benefits\ catalogue|bongo\ pass\ benefit\ directory|bongo\ pass\ benefits\ directory|bongo\ pass\ benefit\ guide|bongo\ pass\ benefits\ guide|bongo\ pass\ benefit\ handbook|bongo\ pass\ benefits\ handbook|bongo\ pass\ benefit\ every\ other\ month|bongo\ pass\ benefits\ every\ other\ month|bongo\ pass\ benefit\ every\ other\ year|bongo\ pass\ benefits\ every\ other\ year|bongo\ pass\ benefit\ every\ other\ week|bongo\ pass\ benefits\ every\ other\ week|bongo\ pass\ benefit\ twice\ weekly|bongo\ pass\ benefits\ twice\ weekly|bongo\ pass\ benefit\ twice\ monthly|bongo\ pass\ benefits\ twice\ monthly|bongo\ pass\ benefit\ twice\ yearly|bongo\ pass\ benefits\ twice\ yearly|bongo\ pass\ benefit\ once\ weekly|bongo\ pass\ benefits\ once\ weekly|bongo\ pass\ benefits\.\.\.|"bongo\ pass\ benefit"|"bongo\ pass\ benefits"|'bongo\ pass\ benefit'|'bongo\ pass\ benefits'|“bongo\ pass\ benefit”|“bongo\ pass\ benefits”|‘bongo\ pass\ benefit’|‘bongo\ pass\ benefits’|\[bongo\ pass\ benefit\]|\[bongo\ pass\ benefits\]|\{bongo\ pass\ benefit\}|\{bongo\ pass\ benefits\}|«bongo\ pass\ benefit»|«bongo\ pass\ benefits»|\(bongo\ pass\ benefit|\(bongo\ pass\ benefits|\[bongo\ pass\ benefit|\[bongo\ pass\ benefits|bongo​\ pass\ benefit|bongo​\ pass\ benefits|bongo\ pass\ bene​fit|bongo\ pass\ bene​fits|bongo‌\ pass\ benefit|bongo‌\ pass\ benefits|bongo\ pass\ bene‌fit|bongo\ pass\ bene‌fits|bongo‍\ pass\ benefit|bongo‍\ pass\ benefits|bongo\ pass\ bene‍fit|bongo\ pass\ bene‍fits|bongo­\ pass\ benefit|bongo­\ pass\ benefits|bongo\ pass\ bene­fit|bongo\ pass\ bene­fits|bongo⁠\ pass\ benefit|bongo⁠\ pass\ benefits|bongo\ pass\ bene⁠fit|bongo\ pass\ bene⁠fits|bongo﻿\ pass\ benefit|bongo﻿\ pass\ benefits|bongo\ pass\ bene﻿fit|bongo\ pass\ bene﻿fits|bongo\ pass\ benefit\ \&\ perks|bongo\ pass\ benefits\ \&\ perks|bongo\ pass\ benefit\ \+\ perks|bongo\ pass\ benefits\ \+\ perks|bongo\ pass\ benefit\ \&\ benefits|bongo\ pass\ benefits\ \&\ benefits|bongo\ pass\ benefit\ \+\ benefits|bongo\ pass\ benefits\ \+\ benefits|bongo\ pass\ benefit\ \&\ extras|bongo\ pass\ benefits\ \&\ extras|bongo\ pass\ benefit\ \+\ extras|bongo\ pass\ benefits\ \+\ extras|plus\ bongo\ pass\ benefit|plus\ bongo\ pass\ benefits|plus\ bongo\ pass\ benefit\ program|plus\ bongo\ pass\ benefits\ program|also\ bongo\ pass\ benefit|also\ bongo\ pass\ benefits|also\ bongo\ pass\ benefit\ program|also\ bongo\ pass\ benefits\ program|our\ bongo\ pass\ benefit\ scheme|our\ bongo\ pass\ benefits\ scheme|our\ bongo\ pass\ benefit\ perk|our\ bongo\ pass\ benefits\ perk|your\ bongo\ pass\ benefits\ program|your\ bongo\ pass\ benefits\ plan|your\ bongo\ pass\ benefit\ package|your\ bongo\ pass\ benefits\ package|your\ bongo\ pass\ benefit\ scheme|your\ bongo\ pass\ benefits\ scheme|your\ bongo\ pass\ benefit\ perk|your\ bongo\ pass\ benefits\ perk|the\ bongo\ pass\ benefits\ program|the\ bongo\ pass\ benefits\ scheme|the\ bongo\ pass\ benefits\ perk|a\ bongo\ pass\ benefits\ scheme|a\ bongo\ pass\ benefits\ perk|free\ bongo\ pass\ benefit\ package|free\ bongo\ pass\ benefits\ package|free\ bongo\ pass\ benefit\ scheme|free\ bongo\ pass\ benefits\ scheme|free\ bongo\ pass\ benefit\ perk|free\ bongo\ pass\ benefits\ perk|staff\ bongo\ pass\ benefits\ program|staff\ bongo\ pass\ benefit\ plan|staff\ bongo\ pass\ benefits\ plan|staff\ bongo\ pass\ benefit\ package|staff\ bongo\ pass\ benefits\ package|staff\ bongo\ pass\ benefit\ scheme|staff\ bongo\ pass\ benefits\ scheme|staff\ bongo\ pass\ benefit\ perk|staff\ bongo\ pass\ benefits\ perk|employee\ bongo\ pass\ benefits\ plan|employee\ bongo\ pass\ benefit\ package|employee\ bongo\ pass\ benefits\ package|employee\ bongo\ pass\ benefit\ scheme|employee\ bongo\ pass\ benefits\ scheme|employee\ bongo\ pass\ benefit\ perk|employee\ bongo\ pass\ benefits\ perk|monthly\ bongo\ pass\ benefit\ scheme|monthly\ bongo\ pass\ benefits\ scheme|monthly\ bongo\ pass\ benefit\ perk|monthly\ bongo\ pass\ benefits\ perk|annual\ bongo\ pass\ benefits\ program|annual\ bongo\ pass\ benefits\ plan|annual\ bongo\ pass\ benefits\ package|annual\ bongo\ pass\ benefit\ scheme|annual\ bongo\ pass\ benefits\ scheme|annual\ bongo\ pass\ benefit\ perk|annual\ bongo\ pass\ benefits\ perk|generous\ bongo\ pass\ benefits\ plan|generous\ bongo\ pass\ benefits\ package|generous\ bongo\ pass\ benefit\ scheme|generous\ bongo\ pass\ benefits\ scheme|generous\ bongo\ pass\ benefit\ perk|generous\ bongo\ pass\ benefits\ perk|paid\ bongo\ pass\ benefit\ program|paid\ bongo\ pass\ benefits\ program|paid\ bongo\ pass\ benefit\ plan|paid\ bongo\ pass\ benefits\ plan|paid\ bongo\ pass\ benefit\ package|paid\ bongo\ pass\ benefits\ package|paid\ bongo\ pass\ benefit\ scheme|paid\ bongo\ pass\ benefits\ scheme|paid\ bongo\ pass\ benefit\ perk|paid\ bongo\ pass\ benefits\ perk|includes\ bongo\ pass\ benefits\ program|includes\ bongo\ pass\ benefit\ plan|includes\ bongo\ pass\ benefits\ plan|includes\ bongo\ pass\ benefit\ package|includes\ bongo\ pass\ benefits\ package|includes\ bongo\ pass\ benefit\ scheme|includes\ bongo\ pass\ benefits\ scheme|includes\ bongo\ pass\ benefit\ perk|includes\ bongo\ pass\ benefits\ perk|with\ bongo\ pass\ benefit\ program|with\ bongo\ pass\ benefits\ program|with\ bongo\ pass\ benefit\ plan|with\ bongo\ pass\ benefits\ plan|with\ bongo\ pass\ benefit\ package|with\ bongo\ pass\ benefits\ package|with\ bongo\ pass\ benefit\ scheme|with\ bongo\ pass\ benefits\ scheme|with\ bongo\ pass\ benefit\ perk|with\ bongo\ pass\ benefits\ perk|bongo\ pass\ benefit\ for\ fiances|bongo\ pass\ benefits\ for\ fiances|bongo\ pass\ benefit\ for\ fiancees|bongo\ pass\ benefits\ for\ fiancees|bongo\ pass\ benefit\ for\ roommates|bongo\ pass\ benefits\ for\ roommates|bongo\ pass\ benefit\ for\ housemates|bongo\ pass\ benefits\ for\ housemates|bongo\ pass\ benefit\ for\ neighbors|bongo\ pass\ benefits\ for\ neighbors|bongo\ pass\ benefit\ for\ neighbours|bongo\ pass\ benefits\ for\ neighbours|bongo\ pass\ benefit\ for\ guests|bongo\ pass\ benefits\ for\ guests|bongo\ pass\ benefit\ for\ visitors|bongo\ pass\ benefits\ for\ visitors|bongo\ pass\ benefit\ lounge|bongo\ pass\ benefits\ lounge|bongo\ pass\ benefit\ room|bongo\ pass\ benefits\ room|bongo\ pass\ benefit\ space|bongo\ pass\ benefits\ space|bongo\ pass\ benefit\ area|bongo\ pass\ benefits\ area|bongo\ pass\ benefit\ zone|bongo\ pass\ benefits\ zone|bongo\ pass\ benefit\ corner|bongo\ pass\ benefits\ corner|bongo\ pass\ benefit\ hub|bongo\ pass\ benefits\ hub|bongo\ pass\ benefit\ club|bongo\ pass\ benefits\ club|bongo\ pass\ benefit\ \$4000|bongo\ pass\ benefits\ \$4000|bongo\ pass\ benefit\ worth\ \$4000|bongo\ pass\ benefits\ worth\ \$4000|bongo\ pass\ benefit\ up\ to\ \$4000|bongo\ pass\ benefits\ up\ to\ \$4000|bongo\ pass\ benefit\ \$725|bongo\ pass\ benefits\ \$725|bongo\ pass\ benefit\ \$775|bongo\ pass\ benefits\ \$775|bongo\ pass\ benefit\ every\ fortnight|bongo\ pass\ benefits\ every\ fortnight|bongo\ pass\ benefit\ fortnightly|bongo\ pass\ benefits\ fortnightly|bongo\ pass\ benefit\ biweekly|bongo\ pass\ benefits\ biweekly|bongo\ pass\ benefit\ every\ two\ weeks|bongo\ pass\ benefits\ every\ two\ weeks|bongo\ pass\ benefit\ every\ two\ months|bongo\ pass\ benefits\ every\ two\ months|bongo\ pass\ benefit\~|bongo\ pass\ benefits\~|bongo\ pass\ benefit\*|bongo\ pass\ benefits\*|bongo\ pass\ benefit\ for\ landlords|bongo\ pass\ benefits\ for\ landlords|bongo\ pass\ benefit\ for\ landladies|bongo\ pass\ benefits\ for\ landladies|bongo\ pass\ benefit\ for\ tenants|bongo\ pass\ benefits\ for\ tenants|bongo\ pass\ benefit\ for\ renters|bongo\ pass\ benefits\ for\ renters|bongo\ pass\ benefit\ for\ homeowners|bongo\ pass\ benefits\ for\ homeowners|bongo\ pass\ benefit\ for\ residents|bongo\ pass\ benefits\ for\ residents|bongo\ pass\ benefit\ for\ occupants|bongo\ pass\ benefits\ for\ occupants|bongo\ pass\ benefit\ for\ dwellers|bongo\ pass\ benefits\ for\ dwellers|bongo\ pass\ benefit\ for\ lodgers|bongo\ pass\ benefits\ for\ lodgers|bongo\ pass\ benefit\ for\ boarders|bongo\ pass\ benefits\ for\ boarders|bongo\ pass\ benefit\ arena|bongo\ pass\ benefits\ arena|bongo\ pass\ benefit\ stadium|bongo\ pass\ benefits\ stadium|bongo\ pass\ benefit\ venue|bongo\ pass\ benefits\ venue|bongo\ pass\ benefit\ campus|bongo\ pass\ benefits\ campus|bongo\ pass\ benefit\ facility|bongo\ pass\ benefits\ facility|bongo\ pass\ benefit\ complex|bongo\ pass\ benefits\ complex|bongo\ pass\ benefit\ pavilion|bongo\ pass\ benefits\ pavilion|bongo\ pass\ benefit\ terrace|bongo\ pass\ benefits\ terrace|bongo\ pass\ benefit\ balcony|bongo\ pass\ benefits\ balcony|bongo\ pass\ benefit\ deck|bongo\ pass\ benefits\ deck|bongo\ pass\ benefit\ patio|bongo\ pass\ benefits\ patio|bongo\ pass\ benefit\ \$4500|bongo\ pass\ benefits\ \$4500|bongo\ pass\ benefit\ worth\ \$4500|bongo\ pass\ benefits\ worth\ \$4500|bongo\ pass\ benefit\ up\ to\ \$4500|bongo\ pass\ benefits\ up\ to\ \$4500|bongo\ pass\ benefit\ \$825|bongo\ pass\ benefits\ \$825|bongo\ pass\ benefit\ \$875|bongo\ pass\ benefits\ \$875|bongo\ pass\ benefit\ each\ quarter|bongo\ pass\ benefits\ each\ quarter|bongo\ pass\ benefit\ per\ quarter|bongo\ pass\ benefits\ per\ quarter|bongo\ pass\ benefit\ every\ semester|bongo\ pass\ benefits\ every\ semester|bongo\ pass\ benefit\ each\ semester|bongo\ pass\ benefits\ each\ semester|bongo\ pass\ benefit\ per\ semester|bongo\ pass\ benefits\ per\ semester|bongo\ pass\ benefit\ every\ trimester|bongo\ pass\ benefits\ every\ trimester|bongo\ pass\ benefit\^|bongo\ pass\ benefits\^|bongo\ pass\ benefit\#|bongo\ pass\ benefits\#|bongo\ pass\ benefit@|bongo\ pass\ benefits@|•bongo\ pass\ benefit|•bongo\ pass\ benefits|\*\ bongo\ pass\ benefit|\*\ bongo\ pass\ benefits|>\ bongo\ pass\ benefit|>\ bongo\ pass\ benefits|—\ bongo\ pass\ benefit|—\ bongo\ pass\ benefits|–\ bongo\ pass\ benefit|–\ bongo\ pass\ benefits|enjoy\ bongo\ pass\ benefit|enjoy\ bongo\ pass\ benefits|enjoy\ bongo\ pass\ benefit\ program|enjoy\ bongo\ pass\ benefits\ program|get\ bongo\ pass\ benefit|get\ bongo\ pass\ benefits|get\ bongo\ pass\ benefit\ program|get\ bongo\ pass\ benefits\ program|receive\ bongo\ pass\ benefit|receive\ bongo\ pass\ benefits|receive\ bongo\ pass\ benefit\ program|receive\ bongo\ pass\ benefits\ program|offering\ bongo\ pass\ benefit|offering\ bongo\ pass\ benefits|offering\ bongo\ pass\ benefit\ program|offering\ bongo\ pass\ benefits\ program|providing\ bongo\ pass\ benefit|providing\ bongo\ pass\ benefits|providing\ bongo\ pass\ benefit\ program|providing\ bongo\ pass\ benefits\ program|featuring\ bongo\ pass\ benefit|featuring\ bongo\ pass\ benefits|featuring\ bongo\ pass\ benefit\ program|featuring\ bongo\ pass\ benefits\ program|bongo\ pass\ benefit\ \&\ rewards|bongo\ pass\ benefits\ \&\ rewards|bongo\ pass\ benefit\ \+\ rewards|bongo\ pass\ benefits\ \+\ rewards|bongo\ pass\ benefit\ \&\ savings|bongo\ pass\ benefits\ \&\ savings|bongo\ pass\ benefit\ \+\ savings|bongo\ pass\ benefits\ \+\ savings|bongo\ pass\ benefit\ \&\ discounts|bongo\ pass\ benefits\ \&\ discounts|bongo\ pass\ benefit\ \+\ discounts|bongo\ pass\ benefits\ \+\ discounts|‹bongo\ pass\ benefit›|‹bongo\ pass\ benefits›|„bongo\ pass\ benefit“|„bongo\ pass\ benefits“|〈bongo\ pass\ benefit〉|〈bongo\ pass\ benefits〉|​bongo\ pass\ benefit|​bongo\ pass\ benefits|bongo\ pass\ benefit​|bongo\ pass\ benefits​|⁠bongo\ pass\ benefit|⁠bongo\ pass\ benefits|bongo\ pass\ benefit⁠|bongo\ pass\ benefits⁠|﻿bongo\ pass\ benefit|﻿bongo\ pass\ benefits|bongo\ pass\ benefit﻿|bongo\ pass\ benefits﻿|great\ bongo\ pass\ benefit|great\ bongo\ pass\ benefits|great\ bongo\ pass\ benefit\ program|discounted\ bongo\ pass\ benefit|discounted\ bongo\ pass\ benefits|discounted\ bongo\ pass\ benefit\ program|employer\-paid\ bongo\ pass\ benefit|employer\-paid\ bongo\ pass\ benefits|employer\-paid\ bongo\ pass\ benefit\ program|company\-paid\ bongo\ pass\ benefit|company\-paid\ bongo\ pass\ benefits|company\-paid\ bongo\ pass\ benefit\ program|exclusive\ bongo\ pass\ benefit|exclusive\ bongo\ pass\ benefits|exclusive\ bongo\ pass\ benefit\ program|premium\ bongo\ pass\ benefit|premium\ bongo\ pass\ benefits|premium\ bongo\ pass\ benefit\ program|bongo\ pass\ benefit\ after\ probation|bongo\ pass\ benefits\ after\ probation|bongo\ pass\ benefit\ for\ part\-time\ employees|bongo\ pass\ benefits\ for\ part\-time\ employees|bongo\ pass\ benefit\ for\ full\-time\ employees|bongo\ pass\ benefits\ for\ full\-time\ employees|bongo\ pass\ benefit\?\?|bongo\ pass\ benefits\?\?|bongo\ pass\ benefits!\?|bongo\ pass\ benefit\ for\ customers|bongo\ pass\ benefits\ for\ customers|bongo\ pass\ benefit\ for\ clients|bongo\ pass\ benefits\ for\ clients|bongo\ pass\ benefits\ for\ members|bongo\ pass\ benefit\ for\ subscribers|bongo\ pass\ benefits\ for\ subscribers|bongo\ pass\ benefit\ for\ patrons|bongo\ pass\ benefits\ for\ patrons|bongo\ pass\ benefit\ for\ shoppers|bongo\ pass\ benefits\ for\ shoppers|bongo\ pass\ benefit\ for\ buyers|bongo\ pass\ benefits\ for\ buyers|bongo\ pass\ benefit\ for\ users|bongo\ pass\ benefits\ for\ users|bongo\ pass\ benefit\ studio|bongo\ pass\ benefits\ studio|bongo\ pass\ benefit\ gymnasium|bongo\ pass\ benefits\ gymnasium|bongo\ pass\ benefit\ courtyard|bongo\ pass\ benefits\ courtyard|bongo\ pass\ benefit\ garden|bongo\ pass\ benefits\ garden|bongo\ pass\ benefit\ rooftop|bongo\ pass\ benefits\ rooftop|bongo\ pass\ benefit\ clubhouse|bongo\ pass\ benefits\ clubhouse|bongo\ pass\ benefit\ lodge|bongo\ pass\ benefits\ lodge|bongo\ pass\ benefit\ resort|bongo\ pass\ benefits\ resort|bongo\ pass\ benefit\ \$5000|bongo\ pass\ benefits\ \$5000|bongo\ pass\ benefit\ worth\ \$5000|bongo\ pass\ benefits\ worth\ \$5000|bongo\ pass\ benefit\ up\ to\ \$5000|bongo\ pass\ benefits\ up\ to\ \$5000|bongo\ pass\ benefit\ \$925|bongo\ pass\ benefits\ \$925|bongo\ pass\ benefit\ \$975|bongo\ pass\ benefits\ \$975|bongo\ pass\ benefit\ per\ annum|bongo\ pass\ benefits\ per\ annum|bongo\ pass\ benefit\ each\ trimester|bongo\ pass\ benefits\ each\ trimester|bongo\ pass\ benefit\ per\ trimester|bongo\ pass\ benefits\ per\ trimester|bongo\ pass\ benefit\ every\ academic\ year|bongo\ pass\ benefits\ every\ academic\ year|bongo\ pass\ benefit\ each\ academic\ year|bongo\ pass\ benefits\ each\ academic\ year|claim\ bongo\ pass\ benefit|claim\ bongo\ pass\ benefits|redeem\ bongo\ pass\ benefit|redeem\ bongo\ pass\ benefits|unlock\ bongo\ pass\ benefit|unlock\ bongo\ pass\ benefits|access\ bongo\ pass\ benefit|access\ bongo\ pass\ benefits|explore\ bongo\ pass\ benefit|explore\ bongo\ pass\ benefits|discover\ bongo\ pass\ benefit|discover\ bongo\ pass\ benefits|bongo\ pass\ benefit\ \&\ bonuses|bongo\ pass\ benefits\ \&\ bonuses|bongo\ pass\ benefit\ \+\ bonuses|bongo\ pass\ benefits\ \+\ bonuses|bongo\ pass\ benefit\ \&\ offers|bongo\ pass\ benefits\ \&\ offers|bongo\ pass\ benefit\ \+\ offers|bongo\ pass\ benefits\ \+\ offers|bongo\ pass\ benefit\ \&\ deals|bongo\ pass\ benefits\ \&\ deals|bongo\ pass\ benefit\ \+\ deals|bongo\ pass\ benefits\ \+\ deals|《bongo\ pass\ benefit》|《bongo\ pass\ benefits》|「bongo\ pass\ benefit」|「bongo\ pass\ benefits」|【bongo\ pass\ benefit】|【bongo\ pass\ benefits】|bongo\ pass\ benefit%|bongo\ pass\ benefits%|amazing\ bongo\ pass\ benefit|amazing\ bongo\ pass\ benefits|amazing\ bongo\ pass\ benefit\ program|wonderful\ bongo\ pass\ benefit|wonderful\ bongo\ pass\ benefits|wonderful\ bongo\ pass\ benefit\ program|outstanding\ bongo\ pass\ benefit|outstanding\ bongo\ pass\ benefits|outstanding\ bongo\ pass\ benefit\ program|exceptional\ bongo\ pass\ benefit|exceptional\ bongo\ pass\ benefits|exceptional\ bongo\ pass\ benefit\ program|special\ bongo\ pass\ benefit|special\ bongo\ pass\ benefits|special\ bongo\ pass\ benefit\ program|unique\ bongo\ pass\ benefit|unique\ bongo\ pass\ benefits|unique\ bongo\ pass\ benefit\ program|\$200\ bongo\ pass\ benefit|\$200\ bongo\ pass\ benefits|\$500\ bongo\ pass\ benefit|\$500\ bongo\ pass\ benefits|bongo\ pass\ benefit\ up\ to\ \$500|bongo\ pass\ benefits\ up\ to\ \$500|bongo\ pass\ benefit\ on\ fridays|bongo\ pass\ benefits\ on\ fridays|bongo\ pass\ benefit\ on\ weekends|bongo\ pass\ benefits\ on\ weekends|bongo\ pass\ benefit\ every\ friday|bongo\ pass\ benefit\ each\ friday|bongo\ pass\ benefit\ for\ athletes|bongo\ pass\ benefits\ for\ athletes|bongo\ pass\ benefit\ for\ players|bongo\ pass\ benefits\ for\ players|bongo\ pass\ benefit\ for\ coaches|bongo\ pass\ benefits\ for\ coaches|bongo\ pass\ benefit\ for\ referees|bongo\ pass\ benefits\ for\ referees|bongo\ pass\ benefit\ for\ spectators|bongo\ pass\ benefits\ for\ spectators|bongo\ pass\ benefit\ for\ fans|bongo\ pass\ benefits\ for\ fans|bongo\ pass\ benefit\ for\ supporters|bongo\ pass\ benefits\ for\ supporters|bongo\ pass\ benefit\ field|bongo\ pass\ benefits\ field|bongo\ pass\ benefit\ court|bongo\ pass\ benefits\ court|bongo\ pass\ benefit\ pitch|bongo\ pass\ benefits\ pitch|bongo\ pass\ benefit\ rink|bongo\ pass\ benefits\ rink|bongo\ pass\ benefit\ pool|bongo\ pass\ benefits\ pool|bongo\ pass\ benefit\ track|bongo\ pass\ benefits\ track|bongo\ pass\ benefit\ trail|bongo\ pass\ benefits\ trail|bongo\ pass\ benefit\ beach|bongo\ pass\ benefits\ beach|bongo\ pass\ benefit\ \$5500|bongo\ pass\ benefits\ \$5500|bongo\ pass\ benefit\ worth\ \$5500|bongo\ pass\ benefits\ worth\ \$5500|bongo\ pass\ benefit\ up\ to\ \$5500|bongo\ pass\ benefits\ up\ to\ \$5500|bongo\ pass\ benefit\ \$1025|bongo\ pass\ benefits\ \$1025|bongo\ pass\ benefit\ \$1075|bongo\ pass\ benefits\ \$1075|bongo\ pass\ benefit\ each\ season|bongo\ pass\ benefits\ each\ season|bongo\ pass\ benefit\ per\ season|bongo\ pass\ benefits\ per\ season|bongo\ pass\ benefit\ every\ term|bongo\ pass\ benefits\ every\ term|bongo\ pass\ benefit\ each\ term|bongo\ pass\ benefits\ each\ term|bongo\ pass\ benefit\ per\ term|bongo\ pass\ benefits\ per\ term|join\ bongo\ pass\ benefit|join\ bongo\ pass\ benefits|try\ bongo\ pass\ benefit|try\ bongo\ pass\ benefits|book\ bongo\ pass\ benefit|book\ bongo\ pass\ benefits|reserve\ bongo\ pass\ benefit|reserve\ bongo\ pass\ benefits|schedule\ bongo\ pass\ benefit|schedule\ bongo\ pass\ benefits|attend\ bongo\ pass\ benefit|attend\ bongo\ pass\ benefits|bongo\ pass\ benefit\ \&\ prizes|bongo\ pass\ benefits\ \&\ prizes|bongo\ pass\ benefit\ \+\ prizes|bongo\ pass\ benefits\ \+\ prizes|bongo\ pass\ benefit\ \&\ gifts|bongo\ pass\ benefits\ \&\ gifts|bongo\ pass\ benefit\ \+\ gifts|bongo\ pass\ benefits\ \+\ gifts|bongo\ pass\ benefit\ \&\ treats|bongo\ pass\ benefits\ \&\ treats|bongo\ pass\ benefit\ \+\ treats|bongo\ pass\ benefits\ \+\ treats|〔bongo\ pass\ benefit〕|〔bongo\ pass\ benefits〕|『bongo\ pass\ benefit』|『bongo\ pass\ benefits』|bongo\ pass\ benefit_|bongo\ pass\ benefits_|bongo\ pass\ benefit>|bongo\ pass\ benefits>|our\ weekly\ bongo\ pass\ benefit|our\ weekly\ bongo\ pass\ benefits|our\ monthly\ bongo\ pass\ benefit|our\ monthly\ bongo\ pass\ benefits|bongo\ pass\ benefits\ of\ \$75|weekly\ bongo\ pass\ benefits\ package|bongo\ pass\ benefit\ for\ casual\ staff|bongo\ pass\ benefits\ for\ casual\ staff|bongo\ pass\ benefit\ for\ agency\ staff|bongo\ pass\ benefits\ for\ agency\ staff|bongo\ pass\ benefit\ for\ associates|bongo\ pass\ benefits\ for\ associates|bongo\ pass\ benefit\ for\ consultants|bongo\ pass\ benefits\ for\ consultants|bongo\ pass\ benefit\ for\ bar\ staff|bongo\ pass\ benefits\ for\ bar\ staff|bongo\ pass\ benefit\ for\ leadership|bongo\ pass\ benefits\ for\ leadership|bongo\ pass\ benefit\ for\ supervisors|bongo\ pass\ benefits\ for\ supervisors|bongo\ pass\ benefit\ of\ 200\ dollars|bongo\ pass\ benefits\ of\ 200\ dollars|bongo\ pass\ benefit\ for\ employees\ only|bongo\ pass\ benefits\ for\ employees\ only|bongo\ pass\ benefit\ up\ to\ \$50|bongo\ pass\ benefits\ up\ to\ \$50|bongo\ pass\ benefit\ \$50|bongo\ pass\ benefits\ \$50|bongo\ pass\ benefit\ \-\ free|bongo\ pass\ benefits\ \-\ free|bongo\ pass\ benefit\ starting\ now|bongo\ pass\ benefits\ starting\ now|unlimited\ bongo\ pass\ benefit|unlimited\ bongo\ pass\ benefits|unlimited\ bongo\ pass\ benefit\ program|full\ bongo\ pass\ benefit|full\ bongo\ pass\ benefits|full\ bongo\ pass\ benefit\ program|comprehensive\ bongo\ pass\ benefit|comprehensive\ bongo\ pass\ benefits|comprehensive\ bongo\ pass\ benefit\ program|onsite\ bongo\ pass\ benefit|onsite\ bongo\ pass\ benefits|onsite\ bongo\ pass\ benefit\ program|on\-site\ bongo\ pass\ benefit|on\-site\ bongo\ pass\ benefits|on\-site\ bongo\ pass\ benefit\ program|bongo\ pass\ benefit\ programme|bongo\ pass\ benefits\ programme|bongo\ pass\ benefit\ programmes|bongo\ pass\ benefit\ \(annual\)|bongo\ pass\ benefits\ \(annual\)|bongo\ pass\ benefit\ covered|bongo\ pass\ benefits\ covered|bongo\ pass\ benefit\ upon\ joining|bongo\ pass\ benefits\ upon\ joining|bongo\ pass\ benefit\ on\ joining|bongo\ pass\ benefit\ when\ you\ join|bongo\ pass\ benefit\ program:|bongo\ pass\ benefit\ program\?|bongo\ pass\ benefits\ program:|\*\*bongo\ pass\ benefit\ program\*\*|\*bongo\ pass\ benefit\ program\*|bongo\ pass\ benefit\ deals|bongo\ pass\ benefit\ offers|bongo\ pass\ benefits\ deals|bongo\ pass\ benefits\ offers|bongo\ pass\ benefit\ included\?|bongo\ pass\ benefits\ included\?|bongo\ passes\ benefit|bongo\ passes\ benefits|bongo\ pass\ benefit\ guaranteed|bongo\ pass\ benefits\ guaranteed|bongo\ pass\ benefit\ on\ us|bongo\ pass\ benefits\ on\ us|bongo\ pass\ benefit\ too|bongo\ pass\ benefits\ too|bongo\ pass\ benefit\ in\ pay|bongo\ pass\ benefits\ in\ pay|bongo\ pass\ benefit\ \(level\ 2\)|bongo\ pass\ benefits\ \(level\ 2\)|bongo\ pass\ benefit\ level\ 2|bongo\ pass\ benefits\ level\ 2|bongo\ pass\ benefit\ \(level\ 3\)|bongo\ pass\ benefit\ level\ 3|bongo\ pass\ benefit\ \(optional\)|bongo\ pass\ benefits\ \(optional\)|bongo\ pass\ benefit\ \(voluntary\)|bongo\ pass\ benefits\ \(voluntary\)|bongo\ pass\ benefit\ \(elective\)|bongo\ pass\ benefits\ \(elective\)|bongo\ pass\ benefit\ \(extra\)|bongo\ pass\ benefits\ \(extra\)|bongo\ pass\ benefit\ \(bonus\)|bongo\ pass\ benefits\ \(bonus\)|bongo\ pass\ benefit\ \(additional\)|bongo\ pass\ benefits\ \(additional\)|bongo\ pass\ benefit\ \(available\)|bongo\ pass\ benefits\ \(available\)|bongo\ pass\ benefit\ \(offered\)|bongo\ pass\ benefits\ \(offered\)|bongo\ pass\ benefit\ \(provided\)|bongo\ pass\ benefits\ \(provided\)|bongo\ pass\ benefit\ \(complimentary\)|bongo\ pass\ benefits\ \(complimentary\)|bongo\ pass\ benefit\ \(free\ of\ charge\)|bongo\ pass\ benefits\ \(free\ of\ charge\)|bongo\ pass\ benefit\ \(at\ no\ cost\)|bongo\ pass\ benefits\ \(at\ no\ cost\)|bongo\ pass\ benefit\ \(where\ applicable\)|bongo\ pass\ benefits\ \(where\ applicable\)|bongo\ pass\ benefit\ \(subject\ to\ availability\)|bongo\ pass\ benefits\ \(subject\ to\ availability\)|bongo\ pass\ benefit\ \(terms\ apply\)|bongo\ pass\ benefits\ \(terms\ apply\)|bongo\ pass\ benefit\ optional|bongo\ pass\ benefits\ optional|optional\ bongo\ pass\ benefit|optional\ bongo\ pass\ benefits|bongo\ pass\ optional\ benefit|bongo\ pass\ optional\ benefits|bongo\ pass\ benefit\ as\ an\ extra|bongo\ pass\ benefits\ as\ an\ extra|bongo\ pass\ benefit\ as\ a\ bonus|bongo\ pass\ benefits\ as\ a\ bonus|bongo\ pass\ benefit\ where\ applicable|bongo\ pass\ benefits\ where\ applicable|bongo\ pass\ benefit\ subject\ to\ availability|bongo\ pass\ benefits\ subject\ to\ availability|bongo\ pass\ benefit\ terms\ apply|bongo\ pass\ benefits\ terms\ apply|bongo\ pass\ benefit\ at\ no\ extra\ cost|bongo\ pass\ benefits\ at\ no\ extra\ cost|bongo\ pass\ benefit\ free\ of\ charge|bongo\ pass\ benefits\ free\ of\ charge|bongo\ pass\ benefit\ at\ no\ charge|bongo\ pass\ benefits\ at\ no\ charge|bongo\ pass\ benefit\ as\ part\ of\ compensation|bongo\ pass\ benefits\ as\ part\ of\ compensation|bongo\ pass\ benefit\ available\ now|bongo\ pass\ benefits\ available\ now|bongo\ pass\ benefit\ to\ employees|bongo\ pass\ benefits\ to\ employees|bongo\ pass\ benefit\ offering|bongo\ pass\ benefits\ offering|bongo\ pass\ benefit\ as\ well|bongo\ pass\ benefits\ as\ well|bongo\ pass\ benefit\ daily|bongo\ pass\ benefits\ daily|bongo\ pass\ benefit\ at\ work|bongo\ pass\ benefits\ at\ work|bongo\ pass\ benefit\ on\ site|bongo\ pass\ benefits\ on\ site|bongo\ pass\ benefit\ program\ at\ work|bongo\ pass\ benefit\ program\ on\ site|bongo\ pass\ benefit—included|bongo\ pass\ benefits—included|bongo\ pass\ benefit\ \&\ program|bongo\ pass\ benefits\ \&\ program|bongo\ pass\ benefit\ \(no\ cost\)|bongo\ pass\ benefits\ \(no\ cost\)|bongo\ pass\ benefit\ for\ the\ season|bongo\ pass\ benefits\ for\ the\ season|bongo\ pass\ benefit\ annual|bongo\ pass\ benefits\ annual|eligible\ for\ bongo\ pass\ benefit|eligible\ for\ bongo\ pass\ benefits|bongo\ pass\ benefit\ eligible|bongo\ pass\ benefits\ eligible|free\ bongo\ pass\ benefit\ \(optional\)|free\ bongo\ pass\ benefits\ \(optional\)|bongo\ pass\ benefit\ \(perk\)|bongo\ pass\ benefits\ \(perk\)|bongo\ pass\ benefit\ \(yearly\)|bongo\ pass\ benefits\ \(yearly\)|bongo\ pass\ benefit\ \(seasonal\)|bongo\ pass\ benefits\ \(seasonal\)|bongo\ pass\ benefit\ \(unlimited\)|bongo\ pass\ benefits\ \(unlimited\)|bongo\ pass\ benefit\ \(for\ all\)|bongo\ pass\ benefits\ \(for\ all\)|bongo\ pass\ benefit\ \(season\)|bongo\ pass\ benefits\ \(season\)|bongo\ pass\ benefit\ for\ cousin|bongo\ pass\ benefits\ for\ cousin|bongo\ pass\ benefit\ for\ son|bongo\ pass\ benefits\ for\ son|bongo\ pass\ benefit\ for\ daughter|bongo\ pass\ benefits\ for\ daughter|bongo\ pass\ benefit\ for\ brother|bongo\ pass\ benefits\ for\ brother|bongo\ pass\ benefit\ for\ sister|bongo\ pass\ benefits\ for\ sister|bongo\ pass\ benefit\ for\ husband|bongo\ pass\ benefits\ for\ husband|bongo\ pass\ benefit\ for\ wife|bongo\ pass\ benefits\ for\ wife|bongo\ pass\ benefit\ for\ niece|bongo\ pass\ benefits\ for\ niece|bongo\ pass\ benefit\ for\ nephew|bongo\ pass\ benefits\ for\ nephew|bongo\ pass\ benefit\ for\ uncle|bongo\ pass\ benefits\ for\ uncle|bongo\ pass\ benefit\ for\ aunt|bongo\ pass\ benefits\ for\ aunt|bongo\ pass\ benefit\ for\ grandchild|bongo\ pass\ benefits\ for\ grandchild|bongo\ pass\ benefit\ for\ sibling|bongo\ pass\ benefits\ for\ sibling|bongo\ pass\ benefit\ for\ parent|bongo\ pass\ benefits\ for\ parent|bongo\ pass\ benefit\ for\ mother|bongo\ pass\ benefits\ for\ mother|bongo\ pass\ benefit\ for\ father|bongo\ pass\ benefits\ for\ father|bongo\ pass\ benefit\ for\ child|bongo\ pass\ benefits\ for\ child|bongo\ pass\ benefit\ for\ spouse|bongo\ pass\ benefits\ for\ spouse|bongo\ pass\ benefit\ for\ partner|bongo\ pass\ benefits\ for\ partner|bongo\ pass\ benefit\ for\ dependent|bongo\ pass\ benefits\ for\ dependent|bongo\ pass\ benefit\ for\ retiree|bongo\ pass\ benefits\ for\ retiree|bongo\ pass\ benefit\ for\ veteran|bongo\ pass\ benefits\ for\ veteran|bongo\ pass\ benefit\ for\ senior|bongo\ pass\ benefits\ for\ senior|bongo\ pass\ benefit\ for\ grandparent|bongo\ pass\ benefits\ for\ grandparent|bongo\ pass\ benefit\ for\ toddler|bongo\ pass\ benefits\ for\ toddler|bongo\ pass\ benefit\ for\ infant|bongo\ pass\ benefits\ for\ infant|bongo\ pass\ benefit\ for\ baby|bongo\ pass\ benefits\ for\ baby|bongo\ pass\ benefit\ for\ teen|bongo\ pass\ benefits\ for\ teen|bongo\ pass\ benefit\ for\ teenager|bongo\ pass\ benefits\ for\ teenager|bongo\ pass\ benefit\ for\ adult|bongo\ pass\ benefits\ for\ adult|bongo\ pass\ benefit\ for\ woman|bongo\ pass\ benefits\ for\ woman|bongo\ pass\ benefit\ for\ man|bongo\ pass\ benefits\ for\ man|bongo\ pass\ benefit\ for\ girl|bongo\ pass\ benefits\ for\ girl|bongo\ pass\ benefit\ for\ boy|bongo\ pass\ benefits\ for\ boy|bongo\ pass\ benefit\ for\ your\ family|bongo\ pass\ benefits\ for\ your\ family|bongo\ pass\ benefit\ for\ family|bongo\ pass\ benefits\ for\ family|bongo\ pass\ benefit\ for\ your\ friends|bongo\ pass\ benefits\ for\ your\ friends|bongo\ pass\ benefit\ program\ included|bongo\ pass\ benefits\ program\ included|bongo\ pass\ benefit\ package\ included|bongo\ pass\ benefits\ package\ included|bongo\ pass\ benefit\ plan\ included|bongo\ pass\ benefits\ plan\ included|bongo\ pass\ benefit\ for\ coworkers|bongo\ pass\ benefits\ for\ coworkers|bongo\ pass\ benefit\ for\ co\-workers|bongo\ pass\ benefits\ for\ co\-workers|bongo\ pass\ benefit\ for\ coworker|bongo\ pass\ benefits\ for\ coworker|bongo\ pass\ benefit\ tomorrow|bongo\ pass\ benefits\ tomorrow|bongo\ pass\ benefit\ forever|bongo\ pass\ benefits\ forever|bongo\ pass\ benefit\ plus|bongo\ pass\ benefits\ plus|bongo\ pass\ benefit\ tonight|bongo\ pass\ benefits\ tonight|bongo\ pass\ benefit\ always|bongo\ pass\ benefits\ always|bongo\ pass\ benefit\ gym|bongo\ pass\ benefits\ gym|bongo\ pass\ benefit\ \(gym\)|bongo\ pass\ benefits\ \(gym\)|bongo\ pass\ benefit\ for\ friend|bongo\ pass\ benefits\ for\ friend|bongo\ pass\ benefit\ for\ friends|bongo\ pass\ benefits\ for\ friends|bongo\ pass\ benefit\ for\ grandma|bongo\ pass\ benefits\ for\ grandma|bongo\ pass\ benefit\ for\ grandpa|bongo\ pass\ benefits\ for\ grandpa|bongo\ pass\ benefit\ for\ roommate|bongo\ pass\ benefits\ for\ roommate|bongo\ pass\ benefit\ for\ boyfriend|bongo\ pass\ benefits\ for\ boyfriend|bongo\ pass\ benefit\ for\ girlfriend|bongo\ pass\ benefits\ for\ girlfriend|bongo\ pass\ benefit\ of\ \$650|bongo\ pass\ benefits\ of\ \$650|bongo\ pass\ benefit\ worth\ \$650|bongo\ pass\ benefits\ worth\ \$650|bongo\ pass\ benefit\ up\ to\ \$650|bongo\ pass\ benefits\ up\ to\ \$650|bongo\ pass\ benefit\ \$650|bongo\ pass\ benefits\ \$650|bongo\ pass\ benefit\ of\ \$750|bongo\ pass\ benefits\ of\ \$750|bongo\ pass\ benefit\ worth\ \$750|bongo\ pass\ benefits\ worth\ \$750|bongo\ pass\ benefit\ up\ to\ \$750|bongo\ pass\ benefits\ up\ to\ \$750|bongo\ pass\ benefit\ \$750|bongo\ pass\ benefits\ \$750|bongo\ pass\ benefit\ of\ \$850|bongo\ pass\ benefits\ of\ \$850|bongo\ pass\ benefit\ worth\ \$850|bongo\ pass\ benefits\ worth\ \$850|bongo\ pass\ benefit\ up\ to\ \$850|bongo\ pass\ benefits\ up\ to\ \$850|bongo\ pass\ benefit\ \$850|bongo\ pass\ benefits\ \$850|bongo\ pass\ benefit\ \(pool\)|bongo\ pass\ benefits\ \(pool\)|bongo\ pass\ benefit\ \(court\)|bongo\ pass\ benefits\ \(court\)|bongo\ pass\ benefit\ \(field\)|bongo\ pass\ benefits\ \(field\)|bongo\ pass\ benefit\ \(track\)|bongo\ pass\ benefits\ \(track\)|bongo\ pass\ benefit\ \(rink\)|bongo\ pass\ benefits\ \(rink\)|bongo\ pass\ benefit\ \(studio\)|bongo\ pass\ benefits\ \(studio\)|bongo\ pass\ benefit"|bongo\ pass\ benefits"|bongo\ pass\ benefit'|bongo\ pass\ benefits'|bongo\ pass\ benefit\]|bongo\ pass\ benefits\]|bongo\ pass\ benefit\}|bongo\ pass\ benefits\}|bongo\ pass\ benefit”|bongo\ pass\ benefits”|bongo\ pass\ benefit’|bongo\ pass\ benefits’|bongo\ pass\ benefit»|bongo\ pass\ benefits»|employer\ bongo\ pass\ benefit|employer\ bongo\ pass\ benefits|bongo\ pass\ benefit\ paid|bongo\ pass\ benefits\ paid|bongo\ pass\ benefit\ quarterly|bongo\ pass\ benefits\ quarterly|bongo\ pass\ benefit\ 2x\ a\ month|bongo\ pass\ benefits\ 2x\ a\ month|bongo\ pass\ benefit\ 2x\ per\ month|bongo\ pass\ benefits\ 2x\ per\ month|bongo\ pass\ benefit\ 2x\ monthly|bongo\ pass\ benefits\ 2x\ monthly|\-\ bongo\ pass\ benefit|\-\ bongo\ pass\ benefits|•\ bongo\ pass\ benefit|•\ bongo\ pass\ benefits|·\ bongo\ pass\ benefit|·\ bongo\ pass\ benefits|bongo\ pass\ benefit\ —|bongo\ pass\ benefits\ —|bongo\ pass\ benefit\ •|bongo\ pass\ benefits\ •|bongo\ pass\ benefit\ \(sauna\)|bongo\ pass\ benefits\ \(sauna\)|bongo\ pass\ benefit\ \(spa\)|bongo\ pass\ benefits\ \(spa\)|bongo\ pass\ benefit\ sauna|bongo\ pass\ benefits\ sauna|bongo\ pass\ benefit\ spa|bongo\ pass\ benefits\ spa|bongo\ pass\ benefit\ for\ pets|bongo\ pass\ benefits\ for\ pets|bongo\ pass\ benefit\ for\ pet|bongo\ pass\ benefits\ for\ pet|bongo\ pass\ benefit\ plus\ perks|bongo\ pass\ benefits\ plus\ perks|bongo\ pass\ benefit\ plus\ benefits|bongo\ pass\ benefits\ plus\ benefits|bongo\ pass\ benefit\ plus\ extras|bongo\ pass\ benefits\ plus\ extras|bongo\ pass\ benefit\ plus\ rewards|bongo\ pass\ benefits\ plus\ rewards|bongo\ pass\ benefit\ plus\ bonuses|bongo\ pass\ benefits\ plus\ bonuses|bongo\ pass\ benefit\ of\ \$450|bongo\ pass\ benefits\ of\ \$450|bongo\ pass\ benefit\ worth\ \$450|bongo\ pass\ benefits\ worth\ \$450|bongo\ pass\ benefit\ up\ to\ \$450|bongo\ pass\ benefits\ up\ to\ \$450|bongo\ pass\ benefit\ \$450|bongo\ pass\ benefits\ \$450|bongo\ pass\ benefit\ of\ \$550|bongo\ pass\ benefits\ of\ \$550|bongo\ pass\ benefit\ worth\ \$550|bongo\ pass\ benefits\ worth\ \$550|bongo\ pass\ benefit\ up\ to\ \$550|bongo\ pass\ benefits\ up\ to\ \$550|bongo\ pass\ benefit\ \$550|bongo\ pass\ benefits\ \$550|bongo\ pass\ benefit\ of\ \$350|bongo\ pass\ benefits\ of\ \$350|bongo\ pass\ benefit\ worth\ \$350|bongo\ pass\ benefits\ worth\ \$350|bongo\ pass\ benefit\ up\ to\ \$350|bongo\ pass\ benefits\ up\ to\ \$350|bongo\ pass\ benefit\ \$350|bongo\ pass\ benefits\ \$350|\$350\ bongo\ pass\ benefit|\$350\ bongo\ pass\ benefits|up\ to\ \$350\ bongo\ pass\ benefit|up\ to\ \$350\ bongo\ pass\ benefits|bongo\ pass\ benefit\ of\ \$1050|bongo\ pass\ benefits\ of\ \$1050|bongo\ pass\ benefit\ worth\ \$1050|bongo\ pass\ benefits\ worth\ \$1050|bongo\ pass\ benefit\ up\ to\ \$1050|bongo\ pass\ benefits\ up\ to\ \$1050|bongo\ pass\ benefit\ \$1050|bongo\ pass\ benefits\ \$1050|\$1050\ bongo\ pass\ benefit|\$1050\ bongo\ pass\ benefits|up\ to\ \$1050\ bongo\ pass\ benefit|up\ to\ \$1050\ bongo\ pass\ benefits|bongo\ pass\ benefit\ for\ dogs|bongo\ pass\ benefits\ for\ dogs|bongo\ pass\ benefit\ for\ cats|bongo\ pass\ benefits\ for\ cats|bongo\ pass\ benefit\ for\ pet\ owners|bongo\ pass\ benefits\ for\ pet\ owners|bongo\ pass\ benefit\ \(dogs\)|bongo\ pass\ benefits\ \(dogs\)|bongo\ pass\ benefit\ \(cats\)|bongo\ pass\ benefits\ \(cats\)|bongo\ pass\ benefit\ 3x\ a\ month|bongo\ pass\ benefits\ 3x\ a\ month|bongo\ pass\ benefit\ 3x\ per\ month|bongo\ pass\ benefits\ 3x\ per\ month|bongo\ pass\ benefit\ 3x\ monthly|bongo\ pass\ benefits\ 3x\ monthly|bongo\ pass\ benefit\ twice\ per\ month|bongo\ pass\ benefits\ twice\ per\ month|bongo\ pass\ benefit\ once\ per\ month|bongo\ pass\ benefits\ once\ per\ month|bongo\ pass\ benefit\ for\ teams|bongo\ pass\ benefits\ for\ teams|bongo\ pass\ benefit\ for\ the\ teams|bongo\ pass\ benefits\ for\ the\ teams|bongo\ pass\ benefit\ payment|bongo\ pass\ benefits\ payment|bongo\ pass\ benefit\ payments|bongo\ pass\ benefits\ payments|bongo\ pass\ benefit\ contribution|bongo\ pass\ benefits\ contribution|bongo\ pass\ benefit\ contributions|bongo\ pass\ benefits\ contributions|bongo\ pass\ benefit\ program\ \$400|bongo\ pass\ benefits\ program\ \$400|bongo\ pass\ benefit\ package\ \$400|bongo\ pass\ benefits\ package\ \$400|bongo\ pass\ benefit\ plan\ \$400|bongo\ pass\ benefits\ plan\ \$400|bongo\ pass\ benefit\ program\ worth\ \$400|bongo\ pass\ benefits\ program\ worth\ \$400|bongo\ pass\ benefit\ package\ worth\ \$400|bongo\ pass\ benefits\ package\ worth\ \$400|free\ bongo\ pass\ benefit\ \$400|free\ bongo\ pass\ benefits\ \$400|bongo\ pass\ benefit\ for\ staff\?|bongo\ pass\ benefits\ for\ staff\?|bongo\ pass\ benefit\ for\ employees\?|bongo\ pass\ benefits\ for\ employees\?|bongo\ pass\ benefit\ for\ staff:|bongo\ pass\ benefits\ for\ staff:|bongo\ pass\ benefit\ for\ employees:|bongo\ pass\ benefits\ for\ employees:|bongo\ pass\ benefit\ for\ team\?|bongo\ pass\ benefits\ for\ team\?|bongo\ pass\ benefit\ for\ teams\?|bongo\ pass\ benefits\ for\ teams\?|bongo\ pass\ benefits\ for\ directors|bongo\ pass\ benefits\ on\ joining|the\ bongo\ pass\ benefits\ for\ employees|bongo\ pass\ benefits\ package\ provided|bongo\ pass\ benefits\ for\ gig\ workers|bongo\ pass\ benefits\ worth\ \$200|bongo\ pass\ benefits\ program\ on\ site|bongo\ pass\ benefit\ \$250|bongo\ pass\ benefit\ for\ ferrets|bongo\ pass\ benefits\ for\ ferrets|bongo\ pass\ benefit\ administration|bongo\ pass\ benefits\ administration|bongo\ pass\ benefit\ provided\ monthly|bongo\ pass\ benefits\ provided\ monthly|bongo\ pass\ benefits\ for\ nurses|bongo\ pass\ benefits\ for\ drivers|bongo\ pass\ benefit\ for\ all\ nurses|bongo\ pass\ benefits\ for\ all\ nurses|bongo\ pass\ benefit\ of\ \$12345|bongo\ pass\ benefits\ of\ \$12345|bongo\ pass\ benefit\ worth\ \$12345|bongo\ pass\ benefits\ worth\ \$12345|bongo\ pass\ benefit\ up\ to\ \$12345|bongo\ pass\ benefits\ up\ to\ \$12345|bongo\ pass\ benefit\ \$12345|bongo\ pass\ benefits\ \$12345|\$12345\ bongo\ pass\ benefit|\$12345\ bongo\ pass\ benefits|up\ to\ \$12345\ bongo\ pass\ benefit|up\ to\ \$12345\ bongo\ pass\ benefits|a\ bongo\-pass\-benefits|a\ bongo\-pass\-benefit\ program|a\ bongo\-pass\-benefits\ program|a\ bongo\-pass\-benefit\ plan|a\ bongo\-pass\-benefits\ plan|a\ bongo\-pass\-benefit\ package|a\ bongo\-pass\-benefits\ package|the\ bongo\-pass\-benefit\ program|the\ bongo\-pass\-benefits\ program|the\ bongo\-pass\-benefit\ plan|the\ bongo\-pass\-benefits\ plan|the\ bongo\-pass\-benefit\ package|the\ bongo\-pass\-benefits\ package|complimentary\ bongo\ pass\ benefit\ for\ volunteers|complimentary\ bongo\ pass\ benefits\ for\ volunteers|complimentary\ bongo\ pass\ benefit\ for\ dependents|complimentary\ bongo\ pass\ benefits\ for\ dependents|complimentary\ bongo\ pass\ benefit\ for\ staff|complimentary\ bongo\ pass\ benefits\ for\ staff|complimentary\ bongo\ pass\ benefit\ for\ employees|complimentary\ bongo\ pass\ benefits\ for\ employees|complimentary\ bongo\-pass\-benefit|complimentary\ bongo\-pass\-benefits|yearly\ bongo\ pass\ benefit\ for\ volunteers|yearly\ bongo\ pass\ benefits\ for\ volunteers|yearly\ bongo\ pass\ benefit\ for\ dependents|yearly\ bongo\ pass\ benefits\ for\ dependents|yearly\ bongo\ pass\ benefit\ for\ staff|yearly\ bongo\ pass\ benefits\ for\ staff|yearly\ bongo\ pass\ benefit\ for\ employees|yearly\ bongo\ pass\ benefits\ for\ employees|yearly\ bongo\-pass\-benefit|yearly\ bongo\-pass\-benefits|bongo\ pass\ benefit\ for\ all\ volunteers|bongo\ pass\ benefits\ for\ all\ volunteers|bongo\ pass\ benefit\ for\ all\ dependents|bongo\ pass\ benefits\ for\ all\ dependents|bongo\ pass\ benefit\ program\ for\ volunteers|bongo\ pass\ benefits\ program\ for\ volunteers|bongo\ pass\ benefit\ program\ for\ dependents|bongo\ pass\ benefits\ program\ for\ dependents|bongo\ pass\ benefit\ plan\ for\ volunteers|bongo\ pass\ benefits\ plan\ for\ volunteers|bongo\ pass\ benefit\ plan\ for\ dependents|bongo\ pass\ benefits\ plan\ for\ dependents|the\ bongo\ pass\-benefit|free\ bongo\-pass\-benefit|free\ bongo\-pass\-benefits|monthly\ bongo\-pass\-benefit|monthly\ bongo\-pass\-benefits|our\ bongo\-pass\-benefit|our\ bongo\-pass\-benefits|your\ bongo\-pass\-benefit|your\ bongo\-pass\-benefits|with\ bongo\-pass\-benefit|with\ bongo\-pass\-benefits|includes\ bongo\-pass\-benefit|includes\ bongo\-pass\-benefits|includes\ a\ bongo\-pass\-benefit|includes\ a\ bongo\-pass\-benefits|includes\ the\ bongo\-pass\-benefit|includes\ the\ bongo\-pass\-benefits|with\ a\ bongo\-pass\-benefit|with\ a\ bongo\-pass\-benefits|with\ the\ bongo\-pass\-benefit|with\ the\ bongo\-pass\-benefits|free\ bongo\ pass\-benefit|free\ bongo\ pass\-benefits|monthly\ bongo\ pass\-benefit|monthly\ bongo\ pass\-benefits|our\ bongo\ pass\-benefit|our\ bongo\ pass\-benefits|bongo\-pass\-benefit\ program|bongo\-pass\-benefits\ program|free\ bongo\-pass\-benefit\ program|monthly\ bongo\-pass\-benefit\ program|bongo\-pass\-benefit\ plan|bongo\-pass\-benefits\ plan|free\ bongo\-pass\-benefit\ plan|monthly\ bongo\-pass\-benefit\ plan|bongo\-pass\-benefit\ package|bongo\-pass\-benefits\ package|free\ bongo\-pass\-benefit\ package|monthly\ bongo\-pass\-benefit\ package|\(bongo\-pass\-benefit\)|\(bongo\-pass\-benefits\)|\(bongo\ pass\ benefits\)|\(bongo\-pass\ benefit\)|\(bongo\-pass\ benefits\)|bongo\-pass\-benefit\.\.\.|bongo\-pass\-benefits\.\.\.|excellent\ bongo\ pass\ benefit|excellent\ bongo\ pass\ benefits|excellent\ bongo\-pass\-benefit|excellent\ bongo\-pass\-benefits|generous\ bongo\-pass\-benefit|generous\ bongo\-pass\-benefits|a\ generous\ bongo\ pass\ benefit|a\ generous\ bongo\ pass\ benefits|a\ generous\ bongo\-pass\-benefit|a\ generous\ bongo\-pass\-benefits|the\ generous\ bongo\ pass\ benefit|the\ generous\ bongo\ pass\ benefits|the\ generous\ bongo\-pass\-benefit|the\ generous\ bongo\-pass\-benefits|great\ bongo\-pass\-benefit|great\ bongo\-pass\-benefits|fantastic\ bongo\ pass\ benefit|fantastic\ bongo\ pass\ benefits|fantastic\ bongo\-pass\-benefit|fantastic\ bongo\-pass\-benefits|amazing\ bongo\-pass\-benefit|amazing\ bongo\-pass\-benefits|superb\ bongo\ pass\ benefit|superb\ bongo\ pass\ benefits|superb\ bongo\-pass\-benefit|superb\ bongo\-pass\-benefits|outstanding\ bongo\-pass\-benefit|outstanding\ bongo\-pass\-benefits|incredible\ bongo\ pass\ benefit|incredible\ bongo\ pass\ benefits|incredible\ bongo\-pass\-benefit|incredible\ bongo\-pass\-benefits|bongo\ pass\ benefit\ provided\ to\ staff|bongo\ pass\ benefits\ provided\ to\ staff|bongo\ pass\ benefit\ provided\ to\ employees|bongo\ pass\ benefits\ provided\ to\ employees|bongo\ pass\ benefit\ provided\ to\ all\ staff|bongo\ pass\ benefits\ provided\ to\ all\ staff|bongo\ pass\ benefit\ provided\ to\ all\ employees|bongo\ pass\ benefits\ provided\ to\ all\ employees|bongo\ pass\ benefit\ on\ offer|bongo\ pass\ benefits\ on\ offer|bongo\ pass\ benefit\ after\ 30\ days|bongo\ pass\ benefits\ after\ 30\ days|bongo\ pass\ benefit\ after\ 60\ days|bongo\ pass\ benefits\ after\ 60\ days|bongo\ pass\ benefit\ after\ 90\ days|bongo\ pass\ benefits\ after\ 90\ days|bongo\ pass\ benefit\ after\ 3\ months|bongo\ pass\ benefits\ after\ 3\ months|bongo\ pass\ benefit\ after\ six\ months|bongo\ pass\ benefits\ after\ six\ months|bongo\ pass\ benefits\ worth\ \$500|bongo\ pass\ benefits\ worth\ \$100|bongo\ pass\ benefit\ valued\ at\ \$500|bongo\ pass\ benefits\ valued\ at\ \$500|bongo\ pass\ benefit\ worth\ 500|bongo\ pass\ benefits\ worth\ 500|bongo\ pass\ benefit\ worth\ 500\ dollars|bongo\ pass\ benefits\ worth\ 500\ dollars|a\ bongo\ pass\ benefit\ on\ offer|the\ bongo\ pass\ benefit\ on\ offer|bongo﻿pass﻿benefit|bongo﻿pass﻿benefits|bongo\ pass﻿benefit|bongo\ pass﻿benefits|bongo﻿pass\ benefit|plus\ a\ bongo\ pass\ benefit|plus\ a\ bongo\ pass\ benefits|plus\ a\ bongo\-pass\-benefit|plus\ a\ bongo\-pass\-benefits|also\ a\ bongo\ pass\ benefit|also\ a\ bongo\ pass\ benefits|also\ a\ bongo\-pass\-benefit|also\ a\ bongo\-pass\-benefits|plus\ the\ bongo\ pass\ benefit|plus\ the\ bongo\ pass\ benefits|plus\ the\ bongo\-pass\-benefit|plus\ the\ bongo\-pass\-benefits|also\ the\ bongo\ pass\ benefit|also\ the\ bongo\ pass\ benefits|also\ the\ bongo\-pass\-benefit|also\ the\ bongo\-pass\-benefits|plus\ bongo\-pass\-benefit|plus\ bongo\-pass\-benefits|also\ bongo\-pass\-benefit|also\ bongo\-pass\-benefits|bongo\ pass\ benefit\ worth\ up\ to\ \$500|bongo\ pass\ benefits\ worth\ up\ to\ \$500|bongo\ pass\ benefit\ worth\ up\ to\ \$100|bongo\ pass\ benefits\ worth\ up\ to\ \$100|bongo\ pass\ benefit\ worth\ up\ to\ \$250|bongo\ pass\ benefits\ worth\ up\ to\ \$250|bongo\ pass\ benefit\ worth\ up\ to\ \$1000|bongo\ pass\ benefits\ worth\ up\ to\ \$1000|bongo\ pass\ benefit\ worth\ up\ to\ 500\ dollars|bongo\ pass\ benefits\ worth\ up\ to\ 500\ dollars|bongo\ pass\ benefit\ on\ offer\ now|bongo\ pass\ benefits\ on\ offer\ now|bongo\ pass\ benefit\ after\ three\ months|bongo\ pass\ benefits\ after\ three\ months|bongo\ pass\ benefit\ after\ 6\ months|bongo\ pass\ benefits\ after\ 6\ months|bongo\ pass\ benefit\ after\ one\ year|bongo\ pass\ benefits\ after\ one\ year|bongo\ pass\ benefit\ after\ 1\ year|bongo\ pass\ benefits\ after\ 1\ year|bongo\ pass\ benefit\ after\ 12\ months|bongo\ pass\ benefits\ after\ 12\ months|bongo\ pass\ benefit\ from\ day\ 1|bongo\ pass\ benefits\ from\ day\ 1|bongo\ pass\ benefit\ starting\ day\ one|bongo\ pass\ benefits\ starting\ day\ one|bongo\ pass\ benefit\ after\ 90\ days\ of\ employment|bongo\ pass\ benefits\ after\ 90\ days\ of\ employment|bongo\ pass\ benefit\ provided\ to\ all\ team\ members|bongo\ pass\ benefits\ provided\ to\ all\ team\ members|a\ bongo\ pass\ benefit\ worth\ \$500|the\ bongo\ pass\ benefit\ worth\ \$500|a\ bongo\ pass\ benefits\ on\ offer|the\ bongo\ pass\ benefits\ on\ offer|a\ bongo\ pass\ benefit\ on\ offer\ now|the\ bongo\ pass\ benefit\ on\ offer\ now|plus\ a\ bongo\ pass\ benefit\ program|also\ a\ bongo\ pass\ benefit\ program|bongo\ pass\ benefit\ program\ on\ offer|bongo\ pass\ benefits\ program\ on\ offer|bongo\ pass\ benefit\ perk\ on\ offer|bongo\ pass\ benefits\ perk\ on\ offer|bongo\ pass\ benefit\ etc|bongo\ pass\ benefits\ etc|bongo\ pass\ benefit\ etc\.|bongo\ pass\ benefits\ etc\.|bongo\ pass\ benefit\ provided!|bongo\ pass\ benefits\ provided!|bongo\ pass\ benefit\ as\ standard|bongo\ pass\ benefits\ as\ standard|bongo\ pass\ benefit\ included\ now|bongo\ pass\ benefits\ included\ now|bongo\ pass\ benefit\ included\ daily|bongo\ pass\ benefits\ included\ daily|bongo\ pass\ benefit\ included\ weekly|bongo\ pass\ benefits\ included\ weekly|bongo\ pass\ benefit\ included\ monthly|bongo\ pass\ benefits\ included\ monthly|bongo\ pass\ benefit\ included\ today|bongo\ pass\ benefits\ included\ today|bongo\ pass\ benefit\ provided\ now|bongo\ pass\ benefits\ provided\ now|bongo\ pass\ benefit\ provided\ daily|bongo\ pass\ benefits\ provided\ daily|bongo\ pass\ benefit\ provided\ today|bongo\ pass\ benefits\ provided\ today|a\ bongo\ pass\ benefit!|a\ bongo\ pass\ benefits!|the\ bongo\ pass\ benefit!|a\ bongo\ pass\ benefit\ included\ now|the\ bongo\ pass\ benefit\ included\ now|a\ bongo\ pass\ benefit\ etc|the\ bongo\ pass\ benefit\ etc|bongo\-pass\-benefit\ etc|bongo\-pass\-benefits\ etc|bongo\-pass\-benefit\ included\ now|bongo\-pass\-benefits\ included\ now|bongo\ pass\ benefit\ upon\ hire|bongo\ pass\ benefits\ upon\ hire|bongo\ pass\ benefit\ on\ hire|bongo\ pass\ benefits\ on\ hire|bongo\ pass\ benefit\ at\ hire|bongo\ pass\ benefits\ at\ hire|bongo\ pass\ benefit\ upon\ hiring|bongo\ pass\ benefits\ upon\ hiring|bongo\ pass\ benefit\ when\ hired|bongo\ pass\ benefits\ when\ hired|bongo\ pass\ benefit\ after\ hiring|bongo\ pass\ benefits\ after\ hiring|bongo\ pass\ benefit\ upon\ starting|bongo\ pass\ benefits\ upon\ starting|bongo\ pass\ benefit\ on\ starting|bongo\ pass\ benefits\ on\ starting|bongo\ pass\ benefit\ upon\ joining\ us|bongo\ pass\ benefits\ upon\ joining\ us|bongo\ pass\ benefit\ upon\ employment|bongo\ pass\ benefits\ upon\ employment|bongo\ pass\ benefit\ on\ employment|bongo\ pass\ benefits\ on\ employment|bongo\ pass\ benefit\ from\ hire|bongo\ pass\ benefits\ from\ hire|bongo\ pass\ benefit\ upon\ onboarding|bongo\ pass\ benefits\ upon\ onboarding|bongo\ pass\ benefit\ after\ onboarding|bongo\ pass\ benefits\ after\ onboarding|bongo\ pass\ benefit\ upon\ acceptance|bongo\ pass\ benefits\ upon\ acceptance|bongo\ pass\ benefit\ on\ acceptance|bongo\ pass\ benefits\ on\ acceptance|a\ bongo\ pass\ benefit\ upon\ hire|the\ bongo\ pass\ benefit\ upon\ hire|bongo\-pass\-benefit\ upon\ hire|bongo\-pass\-benefits\ upon\ hire|bongo\ pass\ benefit\ effective\ immediately|bongo\ pass\ benefits\ effective\ immediately|bongo\ pass\ benefit\ effective\ on\ hire|bongo\ pass\ benefits\ effective\ on\ hire|bongo\ pass\ benefit\ effective\ upon\ hire|bongo\ pass\ benefits\ effective\ upon\ hire|bongo\ pass\ benefit\ starting\ immediately|bongo\ pass\ benefits\ starting\ immediately|bongo\ pass\ benefit\ available\ immediately|bongo\ pass\ benefits\ available\ immediately|bongo\ pass\ benefit\ from\ the\ start|bongo\ pass\ benefits\ from\ the\ start|bongo\ pass\ benefit\ right\ away|bongo\ pass\ benefits\ right\ away|bongo\ pass\ benefit\ on\ day\ one|bongo\ pass\ benefits\ on\ day\ one|bongo\ pass\ benefit\ from\ your\ first\ day|bongo\ pass\ benefits\ from\ your\ first\ day|bongo\ pass\ benefit\ on\ your\ first\ day|bongo\ pass\ benefits\ on\ your\ first\ day|bongo\ pass\ benefit\ from\ your\ start\ date|bongo\ pass\ benefits\ from\ your\ start\ date|bongo\ pass\ benefit\ on\ your\ start\ date|bongo\ pass\ benefits\ on\ your\ start\ date|bongo\ pass\ benefit\ upon\ your\ start\ date|bongo\ pass\ benefits\ upon\ your\ start\ date|bongo\ pass\ benefit\ effective\ day\ one|bongo\ pass\ benefits\ effective\ day\ one|bongo\ pass\ benefit\ starting\ day\ 1|bongo\ pass\ benefits\ starting\ day\ 1|bongo\ pass\ benefit\ from\ the\ first\ day|bongo\ pass\ benefits\ from\ the\ first\ day|a\ bongo\ pass\ benefit\ effective\ immediately|the\ bongo\ pass\ benefit\ effective\ immediately|bongo\-pass\-benefit\ effective\ immediately|bongo\-pass\-benefits\ effective\ immediately|bongo\ pass\ benefit\ on\ request|bongo\ pass\ benefits\ on\ request|bongo\ pass\ benefit\ upon\ request|bongo\ pass\ benefits\ upon\ request|bongo\ pass\ benefit\ by\ request|bongo\ pass\ benefits\ by\ request|bongo\ pass\ benefit\ available\ on\ request|bongo\ pass\ benefits\ available\ on\ request|bongo\ pass\ benefit\ available\ upon\ request|bongo\ pass\ benefits\ available\ upon\ request|bongo\ pass\ benefit\ on\ demand|bongo\ pass\ benefits\ on\ demand|bongo\ pass\ benefit\ upon\ demand|bongo\ pass\ benefits\ upon\ demand|bongo\ pass\ benefit\ by\ demand|bongo\ pass\ benefits\ by\ demand|bongo\ pass\ benefit\ available\ on\ demand|bongo\ pass\ benefits\ available\ on\ demand|bongo\ pass\ benefit\ when\ requested|bongo\ pass\ benefits\ when\ requested|bongo\ pass\ benefit\ if\ requested|bongo\ pass\ benefits\ if\ requested|bongo\ pass\ benefit\ as\ requested|bongo\ pass\ benefits\ as\ requested|bongo\ pass\ benefit\ on\ application|bongo\ pass\ benefits\ on\ application|bongo\ pass\ benefit\ upon\ application|bongo\ pass\ benefits\ upon\ application|bongo\ pass\ benefit\ by\ application|bongo\ pass\ benefits\ by\ application|bongo\ pass\ benefit\ when\ you\ apply|bongo\ pass\ benefits\ when\ you\ apply|a\ bongo\ pass\ benefit\ on\ request|the\ bongo\ pass\ benefit\ on\ request|bongo\-pass\-benefit\ on\ request|bongo\-pass\-benefits\ on\ request|bongo\ pass\ benefit\ tax\-free|bongo\ pass\ benefits\ tax\-free|bongo\ pass\ benefit\ tax\ free|bongo\ pass\ benefits\ tax\ free|bongo\ pass\ benefit\ pre\-tax|bongo\ pass\ benefits\ pre\-tax|bongo\ pass\ benefit\ post\-tax|bongo\ pass\ benefits\ post\-tax|bongo\ pass\ benefit\ after\ tax|bongo\ pass\ benefits\ after\ tax|bongo\ pass\ benefit\ before\ tax|bongo\ pass\ benefits\ before\ tax|bongo\ pass\ benefit\ tax\ exempt|bongo\ pass\ benefits\ tax\ exempt|bongo\ pass\ benefit\ tax\-exempt|bongo\ pass\ benefits\ tax\-exempt|bongo\ pass\ benefit\ grossed\ up|bongo\ pass\ benefits\ grossed\ up|bongo\ pass\ benefit\ net\ of\ tax|bongo\ pass\ benefits\ net\ of\ tax|bongo\ pass\ benefit\ tax\ advantaged|bongo\ pass\ benefits\ tax\ advantaged|bongo\ pass\ benefit\ tax\-advantaged|bongo\ pass\ benefits\ tax\-advantaged|bongo\ pass\ benefit\ with\ tax\ relief|bongo\ pass\ benefits\ with\ tax\ relief|bongo\ pass\ benefit\ including\ tax\ relief|bongo\ pass\ benefits\ including\ tax\ relief|bongo\ pass\ benefit\ tax\ deductible|bongo\ pass\ benefits\ tax\ deductible|bongo\ pass\ benefit\ tax\-deductible|bongo\ pass\ benefits\ tax\-deductible|a\ bongo\ pass\ benefit\ tax\-free|the\ bongo\ pass\ benefit\ tax\-free|bongo\-pass\-benefit\ tax\-free|bongo\-pass\-benefits\ tax\-free|bongo\ pass\ benefit\ paid\ in\ cash|bongo\ pass\ benefits\ paid\ in\ cash|bongo\ pass\ benefit\ paid\ by\ card|bongo\ pass\ benefits\ paid\ by\ card|bongo\ pass\ benefit\ paid\ via\ payroll|bongo\ pass\ benefits\ paid\ via\ payroll|bongo\ pass\ benefit\ in\ cash|bongo\ pass\ benefits\ in\ cash|bongo\ pass\ benefit\ by\ cheque|bongo\ pass\ benefits\ by\ cheque|bongo\ pass\ benefit\ by\ check|bongo\ pass\ benefits\ by\ check|bongo\ pass\ benefit\ via\ bank\ transfer|bongo\ pass\ benefits\ via\ bank\ transfer|bongo\ pass\ benefit\ by\ bank\ transfer|bongo\ pass\ benefits\ by\ bank\ transfer|bongo\ pass\ benefit\ direct\ deposit|bongo\ pass\ benefits\ direct\ deposit|bongo\ pass\ benefit\ in\ advance|bongo\ pass\ benefits\ in\ advance|bongo\ pass\ benefit\ in\ arrears|bongo\ pass\ benefits\ in\ arrears|bongo\ pass\ benefit\ upfront|bongo\ pass\ benefits\ upfront|bongo\ pass\ benefit\ on\ payday|bongo\ pass\ benefits\ on\ payday|bongo\ pass\ benefit\ paid\ monthly|bongo\ pass\ benefits\ paid\ monthly|bongo\ pass\ benefit\ paid\ weekly|bongo\ pass\ benefits\ paid\ weekly|bongo\ pass\ benefit\ paid\ annually|bongo\ pass\ benefits\ paid\ annually|a\ bongo\ pass\ benefit\ paid\ in\ cash|the\ bongo\ pass\ benefit\ paid\ in\ cash|bongo\-pass\-benefit\ paid\ in\ cash|bongo\-pass\-benefits\ paid\ in\ cash|bongo\ pass\ benefit\ subject\ to\ approval|bongo\ pass\ benefits\ subject\ to\ approval|bongo\ pass\ benefit\ upon\ approval|bongo\ pass\ benefits\ upon\ approval|bongo\ pass\ benefit\ after\ approval|bongo\ pass\ benefits\ after\ approval|bongo\ pass\ benefit\ with\ manager\ approval|bongo\ pass\ benefits\ with\ manager\ approval|bongo\ pass\ benefit\ subject\ to\ eligibility|bongo\ pass\ benefits\ subject\ to\ eligibility|bongo\ pass\ benefit\ if\ eligible|bongo\ pass\ benefits\ if\ eligible|bongo\ pass\ benefit\ when\ eligible|bongo\ pass\ benefits\ when\ eligible|bongo\ pass\ benefit\ for\ eligible\ employees|bongo\ pass\ benefits\ for\ eligible\ employees|bongo\ pass\ benefit\ for\ eligible\ staff|bongo\ pass\ benefits\ for\ eligible\ staff|bongo\ pass\ benefit\ while\ supplies\ last|bongo\ pass\ benefits\ while\ supplies\ last|bongo\ pass\ benefit\ limited\ availability|bongo\ pass\ benefits\ limited\ availability|bongo\ pass\ benefit\ first\ come\ first\ served|bongo\ pass\ benefits\ first\ come\ first\ served|bongo\ pass\ benefit\ subject\ to\ change|bongo\ pass\ benefits\ subject\ to\ change|bongo\ pass\ benefit\ may\ change|bongo\ pass\ benefits\ may\ change|bongo\ pass\ benefit\ at\ company\ discretion|bongo\ pass\ benefits\ at\ company\ discretion|bongo\ pass\ benefit\ with\ approval|bongo\ pass\ benefits\ with\ approval|a\ bongo\ pass\ benefit\ subject\ to\ approval|the\ bongo\ pass\ benefit\ subject\ to\ approval|bongo\-pass\-benefit\ subject\ to\ approval|bongo\-pass\-benefits\ subject\ to\ approval|bongo\ pass\ benefit\ via\ payroll|bongo\ pass\ benefits\ via\ payroll|bongo\ pass\ benefit\ through\ payroll|bongo\ pass\ benefits\ through\ payroll|bongo\ pass\ benefit\ enrollment|bongo\ pass\ benefits\ enrollment|bongo\ pass\ benefit\ enrolment|bongo\ pass\ benefits\ enrolment|bongo\ pass\ benefit\ for\ households|bongo\ pass\ benefits\ for\ households|bongo\ pass\ benefit\ \(hybrid\)|bongo\ pass\ benefits\ \(hybrid\)|bongo\ pass\ benefits\ \(remote\)|bongo\ pass\ benefit\ \(onsite\)|bongo\ pass\ benefits\ \(onsite\)|bongo\ pass\ benefit\ payroll\ deduction|bongo\ pass\ benefits\ payroll\ deduction|competitive\ bongo\ pass\ benefit|competitive\ bongo\ pass\ benefits|a\ competitive\ bongo\ pass\ benefit|the\ competitive\ bongo\ pass\ benefit|bongo\-pass\-benefit\ via\ payroll|bongo\-pass\-benefits\ via\ payroll|bongo\-pass\-benefit\ enrollment|bongo\-pass\-benefits\ enrollment|competitive\ bongo\-pass\-benefit|competitive\ bongo\-pass\-benefits|bongo\ pass\ benefit\ via\ direct\ deposit|bongo\ pass\ benefits\ via\ direct\ deposit|bongo\ pass\ benefit\ through\ direct\ deposit|bongo\ pass\ benefits\ through\ direct\ deposit|bongo\ pass\ benefit\ upon\ enrollment|bongo\ pass\ benefits\ upon\ enrollment|bongo\ pass\ benefit\ on\ enrollment|bongo\ pass\ benefits\ on\ enrollment|bongo\ pass\ benefit\ \(full\-time\)|bongo\ pass\ benefits\ \(full\-time\)|bongo\ pass\ benefit\ \(part\-time\)|bongo\ pass\ benefits\ \(part\-time\)|an\ excellent\ bongo\ pass\ benefit|the\ excellent\ bongo\ pass\ benefit|bongo\-pass\-benefit\ via\ direct\ deposit|bongo\-pass\-benefits\ via\ direct\ deposit|bongo\-pass\-benefit\ upon\ enrollment|bongo\-pass\-benefits\ upon\ enrollment|bongo\ pass\ benefit\ for\ union\ members|bongo\ pass\ benefits\ for\ union\ members|bongo\ pass\ benefit\ for\ caregivers|bongo\ pass\ benefits\ for\ caregivers|bongo\ pass\ benefit\ for\ owners|bongo\ pass\ benefits\ for\ owners|bongo\ pass\ benefit\ for\ founders|bongo\ pass\ benefits\ for\ founders|bongo\ pass\ benefit\ for\ coordinators|bongo\ pass\ benefits\ for\ coordinators|bongo\ pass\ benefit\ for\ specialists|bongo\ pass\ benefits\ for\ specialists|bongo\ pass\ benefit\ for\ analysts|bongo\ pass\ benefits\ for\ analysts|bongo\ pass\ benefit\ for\ engineers|bongo\ pass\ benefits\ for\ engineers|bongo\ pass\ benefit\ for\ designers|bongo\ pass\ benefits\ for\ designers|bongo\ pass\ benefit\ for\ developers|bongo\ pass\ benefits\ for\ developers|bongo\ pass\ benefit\ for\ operators|bongo\ pass\ benefits\ for\ operators|bongo\ pass\ benefit\ for\ technicians|bongo\ pass\ benefits\ for\ technicians|bongo\ pass\ benefit\ for\ hourly\ workers|bongo\ pass\ benefits\ for\ hourly\ workers|bongo\ pass\ benefit\ for\ onsite\ workers|bongo\ pass\ benefits\ for\ onsite\ workers|bongo\ pass\ benefit\ is\ available|bongo\ pass\ benefit\ is\ offered|bongo\ pass\ benefits\ are\ available|bongo\ pass\ benefits\ are\ offered|comes\ with\ bongo\ pass\ benefit|comes\ with\ bongo\ pass\ benefits|bongo\ pass\ benefit\ 100\ dollars|bongo\ pass\ benefits\ 100\ dollars|bongo\ pass\ benefit\ \+\ more|bongo\ pass\ benefits\ \+\ more|free\ bongo\ pass\ benefit\ included|free\ bongo\ pass\ benefits\ included|free\ bongo\ pass\ benefit\ provided|free\ bongo\ pass\ benefits\ provided|free\ bongo\ pass\ benefit\ offered|free\ bongo\ pass\ benefits\ offered|free\ bongo\ pass\ benefit\ available|free\ bongo\ pass\ benefits\ available|monthly\ bongo\ pass\ benefit\ included|monthly\ bongo\ pass\ benefits\ included|monthly\ bongo\ pass\ benefit\ provided|monthly\ bongo\ pass\ benefits\ provided|monthly\ bongo\ pass\ benefit\ offered|monthly\ bongo\ pass\ benefits\ offered|monthly\ bongo\ pass\ benefit\ available|monthly\ bongo\ pass\ benefits\ available|bongo\ pass\ benefit\ for\ travel|bongo\ pass\ benefits\ for\ travel|bongo\ pass\ benefit\ for\ gym|bongo\ pass\ benefits\ for\ gym|bongo\ pass\ benefit\ for\ transport|bongo\ pass\ benefits\ for\ transport|bongo\ pass\ benefit\ for\ commuting|bongo\ pass\ benefits\ for\ commuting|bongo\ pass\ benefit\ for\ parking|bongo\ pass\ benefits\ for\ parking|bongo\ pass\ benefit\ for\ meals|bongo\ pass\ benefits\ for\ meals|bongo\ pass\ benefit\ for\ food|bongo\ pass\ benefits\ for\ food|bongo\ pass\ benefit\ for\ health|bongo\ pass\ benefits\ for\ health|bongo\ pass\ benefit\ for\ wellness|bongo\ pass\ benefits\ for\ wellness|bongo\ pass\ benefit\ for\ fitness|bongo\ pass\ benefits\ for\ fitness|bongo\ pass\ benefit\ for\ childcare|bongo\ pass\ benefits\ for\ childcare|bongo\ pass\ benefit\ for\ education|bongo\ pass\ benefits\ for\ education|bongo\ pass\ benefit\ offered\ to\ all|bongo\ pass\ benefits\ offered\ to\ all|bongo\ pass\ benefit\ offered\ to\ everyone|bongo\ pass\ benefits\ offered\ to\ everyone|bongo\ pass\ benefit\ offered\ to\ staff|bongo\ pass\ benefits\ offered\ to\ staff|bongo\ pass\ benefit\ offered\ to\ employees|bongo\ pass\ benefits\ offered\ to\ employees|bongo\ pass\ benefit\ offered\ to\ the\ team|bongo\ pass\ benefits\ offered\ to\ the\ team|bongo\ pass\ benefit\ provided\ to\ team|bongo\ pass\ benefits\ provided\ to\ team|bongo\ pass\ benefit\ provided\ to\ the\ team|bongo\ pass\ benefits\ provided\ to\ the\ team|bongo\ pass\ benefit\ provided\ to\ all|bongo\ pass\ benefits\ provided\ to\ all|bongo\ pass\ benefit\ provided\ to\ everyone|bongo\ pass\ benefits\ provided\ to\ everyone|bongo\ pass\ benefit\ compensation|bongo\ pass\ benefits\ compensation|bongo\ pass\ benefit\ of\ up\ to\ \$50|bongo\ pass\ benefits\ of\ up\ to\ \$50|bongo\ pass\ benefit\ of\ up\ to\ \$100|bongo\ pass\ benefits\ of\ up\ to\ \$100|bongo\ pass\ benefit\ of\ up\ to\ \$200|bongo\ pass\ benefits\ of\ up\ to\ \$200|bongo\ pass\ benefit\ of\ up\ to\ \$250|bongo\ pass\ benefits\ of\ up\ to\ \$250|bongo\ pass\ benefit\ of\ up\ to\ \$500|bongo\ pass\ benefits\ of\ up\ to\ \$500|bongo\ pass\ benefit\ —\ included|bongo\ pass\ benefits\ —\ included|bongo\ pass\ benefit:\ included|bongo\ pass\ benefits:\ included|bongo\ pass\ benefit\ —\ provided|bongo\ pass\ benefits\ —\ provided|bongo\ pass\ benefit:\ provided|bongo\ pass\ benefits:\ provided|\$25\ bongo\ pass\ benefit|\$25\ bongo\ pass\ benefits|\$50\ bongo\ pass\ benefit|\$50\ bongo\ pass\ benefits|\$75\ bongo\ pass\ benefit|\$75\ bongo\ pass\ benefits|\$100\ bongo\ pass\ benefit|\$100\ bongo\ pass\ benefits|\$150\ bongo\ pass\ benefit|\$150\ bongo\ pass\ benefits|bongo\ pass\ benefit\ vouchers|bongo\ pass\ benefits\ vouchers|bongo\ pass\ benefits\ credits|bongo\ pass\ benefit\ tickets|bongo\ pass\ benefits\ tickets|bongo\ pass\ benefit\ passes|bongo\ pass\ benefits\ passes|bongo\ pass\ benefit\ allowances|bongo\ pass\ benefits\ allowances|free\ bongo\ pass\ benefit\?|bongo\ pass\ benefit\ \(worth\ \$100\)\?|\(bongo\ pass\ benefit\ included\)|\(bongo\ pass\ benefits\ included\)|bongo\ pass\ benefit\ \$300|bongo\ pass\ benefits\ \$300|bongo\ pass\ benefit\ of\ up\ to\ \$300|bongo\ pass\ benefit\ worth\ \$300|bongo\ pass\ benefit\ on\ mondays|bongo\ pass\ benefit\ on\ tuesdays|bongo\ pass\ benefit\ on\ wednesdays|bongo\ pass\ benefit\ on\ thursdays|bongo\ pass\ benefit\ every\ monday|bongo\ pass\ benefit\ every\ tuesday|bongo\ pass\ benefit\ for\ full\ time\ staff|bongo\ pass\ benefit\ worth\ 50\ dollars|bongo\ pass\ benefit\ worth\ 75\ dollars|bongo\ pass\ benefit\ on\ top\ of\ salary|bongo\ pass\ benefit\ after\ two\ months|bongo\ pass\ benefit\ —\ available|bongo\ pass\ benefits\ —\ available|bongo\ pass\ benefit:\ available|bongo\ pass\ benefits:\ available|bongo\ pass\ benefit\ —\ offered|bongo\ pass\ benefits\ —\ offered|bongo\ pass\ benefit:\ offered|bongo\ pass\ benefits:\ offered|\$35\ bongo\ pass\ benefit|\$35\ bongo\ pass\ benefits|\$45\ bongo\ pass\ benefit|\$45\ bongo\ pass\ benefits|\$60\ bongo\ pass\ benefit|\$60\ bongo\ pass\ benefits|\$90\ bongo\ pass\ benefit|\$90\ bongo\ pass\ benefits|\$125\ bongo\ pass\ benefit|\$125\ bongo\ pass\ benefits|\$175\ bongo\ pass\ benefit|\$175\ bongo\ pass\ benefits|bongo\ pass\ benefit\ vouchers\ included|bongo\ pass\ benefit\ credits\ included|bongo\ pass\ benefit\ tickets\ included|bongo\ pass\ benefit\ passes\ included|bongo\ pass\ benefit\ allowances\ included|bongo\ pass\ benefit\ of\ up\ to\ \$450|bongo\ pass\ benefit\ on\ saturdays|bongo\ pass\ benefit\ on\ sundays|bongo\ pass\ benefit\ every\ wednesday|bongo\ pass\ benefit\ every\ thursday|bongo\ pass\ benefit\ for\ part\ time\ staff|bongo\ pass\ benefit\ worth\ 60\ dollars|bongo\ pass\ benefit\ worth\ 90\ dollars|bongo\ pass\ benefit\ on\ top\ of\ wages|bongo\ pass\ benefit\ after\ four\ months|bongo\ pass\ benefit\ after\ five\ months)[.!)]?$/.test(x));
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
