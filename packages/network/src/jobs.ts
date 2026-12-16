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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:samba\ voucher\ benefit|samba\ voucher\ benefit\ program|samba\ voucher\ provided\ benefit|samba\ voucher\ allowance\ benefit|samba\ voucher\ stipend\ benefit|samba\ voucher\ coverage\ benefit|samba\ voucher\ perk\ benefit\ program|samba\ voucher\ access\ benefit\ program|samba\ voucher\ benefit\ provided|employee\ samba\ voucher\ benefit|samba\ voucher\ benefit\ program\ provided|samba\ voucher\ benefits|samba\ voucher\ benefit\ included|samba\ voucher\ benefit\ package|includes\ samba\ voucher\ benefit|free\ samba\ voucher\ benefit|samba\ voucher\ benefit\-program|samba\-voucher\ benefit\-program|samba\ voucher\ benefit\ plan|samba\ voucher\ benefit\ offered|samba\ voucher\ benefits\ program|samba\ voucher\-benefit|samba\-voucher\ benefit|samba\-voucher\-benefit|samba\ voucher\-benefit\ program|samba\ voucher\ benefits\ package|employee\ samba\ voucher\ benefits|samba\ voucher\ benefits\ included|samba\-voucher\ benefits|samba\ voucher\ benefits\ plan|samba\ voucher\ benefits\ offered|includes\ samba\ voucher\ benefits|free\ samba\ voucher\ benefits|a\ samba\ voucher\ benefit|the\ samba\ voucher\ benefit|\(samba\ voucher\ benefit\)|samba\ voucher\ benefit\?|samba\ voucher\ benefit:|samba\ voucher\ benefits\ program\ provided|samba–voucher\ benefit|a\ samba\ voucher\ benefits|the\ samba\ voucher\ benefits|free\ samba\ voucher\ benefits\ program|includes\ samba\ voucher\ benefit\ program|free\ samba\ voucher\ benefit\ program|samba\ voucher\ benefit\ available|samba\ voucher\ benefits\ available|employee\ samba\ voucher\ benefits\ program|our\ samba\ voucher\ benefit|with\ samba\ voucher\ benefit|samba\ voucher–benefit|samba\ voucher\ benefit\ for\ employees|samba\ voucher\ benefits\ for\ employees|samba\ voucher\ benefit\ for\ all\ employees|samba\ voucher\ benefits\ for\ all\ employees|samba\ voucher\ benefit\ for\ staff|samba\ voucher\ benefits\ for\ staff|samba\ voucher\ benefit\ for\ all\ staff|samba\ voucher\ benefits\ for\ all\ staff|samba—voucher\ benefit|samba\ voucher—benefit|samba—voucher\ benefits|samba\ voucher—benefits|samba–voucher\ benefits|samba\ voucher–benefits|samba\ voucher\-benefits|samba\-voucher\-benefits|samba\ voucher\-benefits\ program|samba\-voucher\ benefits\ program|samba\-voucher\ benefit\ program|samba\-voucher\ benefit\ plan|samba\-voucher\ benefits\ plan|samba\ voucher\ benefit\ programs|samba\ voucher\ benefits\ programs|samba\ voucher\ benefits\-program|samba–voucher\ benefit\ program|samba—voucher\ benefit\ program|a\ samba\ voucher\ benefit\ program|the\ samba\ voucher\ benefit\ program|a\ samba\ voucher\ benefits\ program|samba–voucher–benefit|samba–voucher–benefits|samba—voucher—benefit|samba\ voucher\ benefit\ for\ team|samba\ voucher\ benefits\ for\ team|samba\ voucher\ benefit\ for\ the\ team|samba\ voucher\ benefits\ for\ the\ team|including\ samba\ voucher\ benefit|including\ samba\ voucher\ benefits|includes\ a\ samba\ voucher\ benefit|includes\ the\ samba\ voucher\ benefit|including\ a\ samba\ voucher\ benefit|including\ the\ samba\ voucher\ benefit|your\ samba\ voucher\ benefit|samba\ voucher\ benefit\ packages|samba\ voucher\ benefit\ plans|samba\ voucher\ benefits\ packages|samba\ voucher\ benefits\ plans|samba\ voucher\ benefit\ for\ everyone|samba\ voucher\ benefits\ for\ everyone|samba\ voucher\ benefit\ for\ members|samba\ voucher\ benefit\ for\ workers|samba—voucher—benefits|samba\ voucher\ benefit\ for\ team\ members|samba\ voucher\ benefits\ for\ team\ members|samba\ voucher\ benefit\ for\ colleagues|samba\ voucher\ benefits\ for\ colleagues|samba\ voucher\ benefit\ for\ teammates|samba\ voucher\ benefits\ for\ teammates|samba\ voucher\ benefits\ for\ workers|samba\ voucher\ benefit\ for\ all\ workers|samba\ voucher\ benefit\ for\ personnel|samba\ voucher\ benefits\ for\ personnel|samba\ voucher\ benefits\ for\ all\ workers|samba\ voucher\ benefit\ for\ all\ colleagues|samba\ voucher\ benefit\ for\ all\ teammates|samba\ voucher\ benefits\ for\ all\ teammates|samba\ voucher\ benefit\ for\ all\ personnel|samba\ voucher\ benefits\ for\ all\ personnel|samba\ voucher\ benefits\ for\ all\ members|samba\ voucher\ benefit\ for\ all\ members|samba\ voucher\ benefit\ program\ for\ employees|samba\ voucher\ benefits\ program\ for\ employees|samba\ voucher\ benefit\ plan\ for\ staff|samba\ voucher\ benefits\ plan\ for\ staff|samba\ voucher\ benefit\ program\ for\ staff|samba\ voucher\ benefit\ plan\ for\ employees|samba\ voucher\ benefits\ program\ for\ staff|samba\ voucher\ benefits\ plan\ for\ employees|samba\ voucher\ benefit\ for\ our\ staff|samba\ voucher\ benefits\ for\ our\ staff|samba\ voucher\ benefit\ for\ our\ team|samba\ voucher\ benefits\ for\ our\ team|samba\ voucher\ benefit\ for\ our\ employees|employee\ samba\ voucher\ benefit\ program|employee\ samba\ voucher\ benefit\ plan|employees\ samba\ voucher\ benefit\ program|staff\ samba\ voucher\ benefit\ program|monthly\ samba\ voucher\ benefit|monthly\ samba\ voucher\ benefits|monthly\ samba\ voucher\ benefit\ program|monthly\ samba\ voucher\ benefits\ program|monthly\ samba\ voucher\ benefit\ plan|monthly\ samba\ voucher\ benefits\ plan|free\ samba\ voucher\ benefit\ plan|free\ samba\ voucher\ benefits\ plan|samba\ voucher\ benefit\ plan\ provided|samba\ voucher\ benefits\ plan\ provided|samba\ voucher\ benefit\ package\ provided|our\ samba\ voucher\ benefits|samba\-voucher\ benefit\ for\ staff|samba\-voucher\ benefits\ for\ staff|samba\-voucher\ benefit\ for\ employees|samba\-voucher\ benefit\ for\ team|samba\-voucher\ benefit\ for\ all\ employees|samba\-voucher\ benefit\ for\ all\ staff|samba\ voucher\ benefit\ for\ contractors|samba\ voucher\ benefits\ for\ contractors|samba\ voucher\ benefit\ scheme|samba\ voucher\ benefits\ scheme|a\ samba\-voucher\-benefit|a\ samba\-voucher\ benefit|a\ samba\ voucher\-benefit|the\ samba\-voucher\-benefit|the\ samba\-voucher\ benefits|the\ samba\ voucher\-benefits|the\ samba\-voucher\-benefits|samba\-voucher\ benefits\ programs|samba\-voucher\-benefits\ programs|samba\ voucher\-benefits\ programs|annual\ samba\ voucher\ benefit|annual\ samba\ voucher\ benefits|annual\ samba\ voucher\ benefit\ program|annual\ samba\ voucher\ benefit\ plan|samba\ voucher\ benefit\ for\ interns|samba\ voucher\ benefits\ for\ interns|samba\ voucher\ benefit\ program\ for\ interns|generous\ samba\ voucher\ benefit|generous\ samba\ voucher\ benefits|samba\ voucher\ benefit\ for\ you|samba\ voucher\ benefits\ for\ you|with\ a\ samba\ voucher\ benefit|with\ a\ samba\ voucher\ benefits|samba\ voucher\ benefit\ program\ for\ team|samba\ voucher\ benefits\ program\ for\ team|samba\ voucher\ benefit\ plan\ for\ team|samba\ voucher\ benefits\ plan\ for\ team|samba\ voucher\ benefit\ program\ for\ the\ team|samba\ voucher\ benefit\ plan\ for\ the\ team|samba\ voucher\ benefit\ program\ for\ our\ team|samba\ voucher\ benefit\ plan\ for\ our\ team|samba\ voucher\ benefit\ package\ for\ team|samba\ voucher\ benefits\ package\ for\ team|samba\ voucher\ benefit\ programs\ for\ team|samba\ voucher\ benefit\ plans\ for\ team|samba\ voucher\ benefit\ for\ new\ hires|samba\ voucher\ benefits\ for\ new\ hires|samba\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ samba\ voucher\ benefit|quarterly\ samba\ voucher\ benefits|quarterly\ samba\ voucher\ benefit\ program|quarterly\ samba\ voucher\ benefit\ plan|samba\ vouchers\ benefit|samba\ vouchers\ benefits|samba\ voucher\ benefit\ monthly|samba\ voucher\ benefits\ monthly|wellness\ samba\ voucher\ benefit|samba\ voucher\ benefit\.\.\.|samba\ voucher\ benefit\ program\ for\ all\ employees|samba\ voucher\ benefit\ plan\ for\ all\ staff|samba\ voucher\ benefit\ package\ for\ employees|samba\ voucher\ benefit\ program\ for\ contractors|samba\ voucher\ benefit\ scheme\ for\ employees|samba\ voucher\ benefit\ for\ all\ team\ members|samba\ voucher\ benefit\ available\ for\ employees|samba\ voucher\ benefit\ included\ for\ staff|samba\ voucher\ benefit\ stipend|samba\ voucher\ benefit\ of\ \$100|samba\ voucher\ benefits\ program\ for\ all\ employees|samba\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ samba\ voucher\ benefit|free\ monthly\ samba\ voucher\ benefits|monthly\ free\ samba\ voucher\ benefit|free\ weekly\ samba\ voucher\ benefit|free\ annual\ samba\ voucher\ benefit|free\ quarterly\ samba\ voucher\ benefit|weekly\ samba\ voucher\ benefit|weekly\ samba\ voucher\ benefits|daily\ samba\ voucher\ benefit|daily\ samba\ voucher\ benefits|generous\ samba\ voucher\ benefit\ program|generous\ samba\ voucher\ benefits\ program|generous\ samba\ voucher\ benefit\ plan|generous\ samba\ voucher\ benefit\ package|monthly\ samba\ voucher\ benefit\ package|monthly\ samba\ voucher\ benefits\ package|annual\ samba\ voucher\ benefit\ package|quarterly\ samba\ voucher\ benefit\ package|weekly\ samba\ voucher\ benefit\ package|monthly\ samba\ voucher\ stipend\ benefit|samba\ voucher\ benefit\ entitlement|samba\ voucher\ benefits\ entitlement|samba\ voucher\ benefit\ offer|samba\ voucher\ benefits\ offer|samba\ voucher\ benefit\ perk|samba\ voucher\ benefits\ perk|samba\ voucher\ benefit\ available\ for\ staff|samba\ voucher\ benefit\ \(included\)|samba\ voucher\ benefits\ \(included\)|free\ samba\ voucher\ benefit\ for\ staff|free\ samba\ voucher\ benefits\ for\ staff|free\ samba\ voucher\ benefit\ for\ employees|free\ samba\ voucher\ benefits\ for\ employees|free\ samba\ voucher\ benefit\ for\ team|free\ samba\ voucher\ benefit\ for\ all\ staff|free\ samba\ voucher\ benefit\ for\ our\ staff|free\ samba\ voucher\ benefit\ for\ our\ team|our\ samba\ voucher\ benefit\ program|our\ samba\ voucher\ benefits\ program|our\ samba\ voucher\ benefit\ plan|our\ samba\ voucher\ benefits\ plan|our\ samba\ voucher\ benefit\ package|our\ samba\ voucher\ benefits\ package|your\ samba\ voucher\ benefit\ program|your\ samba\ voucher\ benefit\ plan|samba\ voucher\ benefit\ for\ remote\ staff|samba\ voucher\ benefits\ for\ remote\ staff|samba\ voucher\ benefit\ for\ remote\ employees|samba\ voucher\ benefits\ for\ remote\ employees|samba\ voucher\ benefit\ for\ remote\ team|samba\ voucher\ benefit\ for\ remote\ workers|samba\ voucher\ benefit\ for\ remote\ team\ members|remote\ samba\ voucher\ benefit|remote\ samba\ voucher\ benefits|remote\ samba\ voucher\ benefit\ program|samba\ voucher\ benefit\ for\ hybrid\ staff|samba\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ samba\ voucher\ benefit|samba\ voucher\ benefit\ for\ on\-site\ staff|staff\ samba\ voucher\ benefit|staff\ samba\ voucher\ benefits|samba\ voucher\ benefit\ schemes|samba\ voucher\ benefits\ schemes|samba\ voucher\ benefit\ of\ \$50|samba\ voucher\ benefits\ of\ \$50|samba\ voucher\ benefit\ of\ \$25|samba\ voucher\ benefit\ of\ \$200|monthly\ free\ samba\ voucher\ benefits|free\ monthly\ samba\ voucher\ benefit\ program|with\ samba\ voucher\ benefits|with\ the\ samba\ voucher\ benefit|with\ the\ samba\ voucher\ benefits|our\ samba\ voucher\ benefit\ for\ staff|our\ samba\ voucher\ benefits\ for\ staff|our\ samba\ voucher\ benefit\ for\ employees|our\ samba\ voucher\ benefit\ for\ team|your\ samba\ voucher\ benefit\ for\ staff|samba\ voucher\ benefits\ provided|samba\ voucher\ benefit\ provided\ for\ staff|weekly\ samba\ voucher\ benefit\ program|weekly\ samba\ voucher\ benefits\ program|weekly\ samba\ voucher\ benefit\ plan|daily\ samba\ voucher\ benefit\ program|samba\ voucher\ benefit\ for\ part\-timers|samba\ voucher\ benefits\ for\ part\-timers|samba\ voucher\ benefit\ for\ part\-time\ staff|samba\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ samba\ voucher\ benefit|complimentary\ samba\ voucher\ benefits|samba\ voucher\ benefit\ for\ vendors|samba\ voucher\ benefits\ for\ vendors|samba\ voucher\ benefit\ onsite|samba\ voucher\ benefits\ onsite|samba\ voucher\ benefit\ on\-site|samba\ voucher\ benefit\ for\ seasonal\ staff|samba\ voucher\ benefits\ for\ seasonal\ staff|samba\ voucher\ benefit\ for\ temporary\ staff|samba\ voucher\ benefits\ for\ temporary\ staff|samba\ voucher\ benefit\ for\ contract\ staff|samba\ voucher\ benefits\ for\ contract\ staff|samba\ voucher\ benefits\ for\ on\-site\ staff|samba\ voucher\ benefits\ for\ on\-site\ employees|samba\ voucher\ benefits\ for\ hybrid\ staff|samba\ voucher\ benefits\ for\ hybrid\ employees|samba\ voucher\ benefit\ for\ hybrid\ team|samba\ voucher\ benefits\ for\ hybrid\ team|samba\ voucher\ benefits\ for\ remote\ workers|samba\ voucher\ benefit\ for\ on\-site\ team|samba\ voucher\ benefits\ for\ on\-site\ team|samba\ voucher\ benefit\ for\ on\-site\ workers|samba\ voucher\ benefits\ for\ on\-site\ workers|samba\ voucher\ benefit\ included\ for\ everyone|samba\ voucher\ benefits\ included\ for\ everyone|samba\ voucher\ benefit\ \(free\)|samba\ voucher\ benefits\ \(free\)|samba\ voucher\ benefit\ for\ seasonal\ employees|samba\ voucher\ benefit\ for\ temporary\ employees|seasonal\ samba\ voucher\ benefit|temporary\ samba\ voucher\ benefit|samba\ voucher\ benefit\ for\ seasonal\ workers|samba\ voucher\ benefits\ for\ seasonal\ workers|samba\ voucher\ benefit\ for\ contract\ workers|samba\ voucher\ benefits\ for\ contract\ workers|samba\ voucher\ benefit\ for\ hybrid\ workers|samba\ voucher\ benefits\ for\ hybrid\ workers|samba\ voucher\ benefit\ options|samba\ voucher\ benefits\ options|samba\ voucher\ benefit\ option|samba\ voucher\ benefit\ for\ volunteers|samba\ voucher\ benefits\ for\ volunteers|samba\ voucher\ benefits\?|samba\ voucher\ benefits:|samba\ voucher\ benefits\.|samba\ voucher\ benefits!|samba\ voucher\ benefits\)|samba\ voucher\ benefit\ included\ for\ all|employees\ samba\ voucher\ benefit|employees\ samba\ voucher\ benefits|a\ samba\ voucher\ benefit\ for\ employees|a\ samba\ voucher\ benefit\ for\ staff|the\ samba\ voucher\ benefit\ for\ employees|the\ samba\ voucher\ benefit\ for\ staff|samba\ voucher\ benefit\ for\ the\ whole\ team|samba\ voucher\ benefits\ for\ the\ whole\ team|samba\ voucher\ benefit\ for\ everybody|samba\ voucher\ benefits\ for\ everybody|paid\ samba\ voucher\ benefit|paid\ samba\ voucher\ benefits|samba\ voucher\ benefit\ reimbursement|samba\ voucher\ benefits\ reimbursement|samba\ voucher\ benefit\ for\ new\ staff|samba\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ samba\ voucher\ benefit|includes\ generous\ samba\ voucher\ benefit|samba\ voucher\ benefit\ for\ new\ employees|samba\ voucher\ benefits\ for\ new\ employees|samba\ voucher\ benefit\ for\ all|samba\ voucher\ benefits\ for\ all|samba\ voucher\ benefit\ for\ the\ staff|samba\ voucher\ benefits\ for\ the\ staff|samba\ voucher\ benefit\ for\ the\ employees|samba\ voucher\ benefits\ for\ the\ employees|samba\ voucher\ benefit\ for\ people|samba\ voucher\ benefits\ for\ people|samba\ voucher\ benefit\ for\ the\ office|samba\ voucher\ benefits\ for\ the\ office|offers\ samba\ voucher\ benefit|offers\ samba\ voucher\ benefits|samba\ voucher\ benefit\ at\ no\ cost|samba\ voucher\ benefits\ at\ no\ cost|samba\ voucher\ benefit\ annually|samba\ voucher\ benefits\ annually|samba\ voucher\ benefit\ yearly|samba\ voucher\ benefits\ yearly|samba\ voucher\ benefit\ for\ staff\ members|samba\ voucher\ benefits\ for\ staff\ members|samba\ voucher\ benefit\ of\ \$75|samba\ voucher\ benefit\ of\ \$150|samba\ voucher\ benefit\ of\ \$1000|yearly\ samba\ voucher\ benefit|yearly\ samba\ voucher\ benefits|we\ offer\ a\ samba\ voucher\ benefit|we\ offer\ samba\ voucher\ benefit|samba\ voucher\ benefit\ applies|samba\ voucher\ benefits\ apply|samba\ voucher\ benefit\ eligibility|samba\ voucher\ benefits\ eligibility|samba\ voucher\ benefit\ for\ freelancers|samba\ voucher\ benefits\ for\ freelancers|samba\ voucher\ benefit\ for\ gig\ workers|samba\ voucher\ benefit\ for\ shift\ workers|samba\ voucher\ benefit\ for\ night\ staff|samba\ voucher\ benefit\ for\ weekend\ staff|samba\ voucher\ benefit\ for\ hourly\ staff|samba\ voucher\ benefit\ for\ managers|samba\ voucher\ benefit\ for\ directors|samba\ voucher\ benefit\ for\ drivers|samba\ voucher\ benefit\ for\ nurses|samba\ voucher\ benefit\ for\ trainees|samba\ voucher\ benefit\ for\ part\-time\ workers|samba\ voucher\ benefits\ for\ part\-time\ workers|samba\ voucher\ benefit\ for\ full\-time\ workers|samba\ voucher\ benefits\ for\ full\-time\ workers|samba\ voucher\ benefit\ for\ our\ contractors|samba\ voucher\ benefits\ for\ our\ contractors|samba\ voucher\ benefit\ of\ \$250|samba\ voucher\ benefit\ of\ \$300|samba\ voucher\ benefit\ worth\ \$100|samba\ voucher\ benefit\ worth\ \$500|samba\ voucher\ benefit\ up\ to\ \$100|samba\ voucher\ benefits\ up\ to\ \$100|samba\ voucher\ benefit\ \(monthly\)|samba\ voucher\ benefits\ \(monthly\)|samba\ voucher\ benefit\ \(remote\)|samba\ voucher\ benefit\ \(for\ employees\)|samba\ voucher\ benefit\ subsidy|samba\ voucher\ benefit\ discount|samba\ voucher\ benefit\ voucher|subsidized\ samba\ voucher\ benefit|subsidized\ samba\ voucher\ benefits|company\ samba\ voucher\ benefit|company\ samba\ voucher\ benefits|samba\ voucher\ benefit\ –\ program|samba\ voucher\ benefit\ –\ included|samba\ voucher\ benefit!!|samba\ voucher\ benefits!!|samba\ voucher\ benefit!\?|samba\ voucher\ benefit\ for\ students|samba\ voucher\ benefits\ for\ students|samba\ voucher\ benefit\ for\ learners|samba\ voucher\ benefits\ for\ learners|samba\ voucher\ benefit\ for\ pupils|samba\ voucher\ benefit\ for\ teachers|samba\ voucher\ benefit\ for\ parents|samba\ voucher\ benefit\ for\ graduates|samba\ voucher\ benefit\ for\ alumni|samba\ voucher\ benefit\ for\ a\ student|student\ samba\ voucher\ benefit|student\ samba\ voucher\ benefits|samba\ voucher\ benefit\ credit|samba\ voucher\ benefits\ credit|samba\ voucher\ benefit\ credits|samba\ voucher\ benefit\ worth\ \$250|samba\ voucher\ benefits\ worth\ \$250|samba\ voucher\ benefit\ worth\ \$50|samba\ voucher\ benefit\ worth\ \$200|samba\ voucher\ benefit\ worth\ \$75|samba\ voucher\ benefit\ worth\ \$150|samba\ voucher\ benefit\ of\ \$500|samba\ voucher\ benefits\ of\ \$500|samba\ voucher\ benefit\ up\ to\ \$250|samba\ voucher\ benefits\ up\ to\ \$250|samba\ voucher\ benefit\ allowance|samba\ voucher\ benefits\ allowance|samba\ voucher\ benefit\ cashback|samba\ voucher\ benefit\ rebate|samba\ voucher\ benefit\ refund|samba\ voucher\ benefit\-programs|samba\ voucher\ benefits\-programs|samba\ voucher\ benefit\-plans|samba\ voucher\ benefit\-packages|samba\ voucher\ benefit–program|samba\ voucher\ benefit–programs|samba\ voucher\ benefit–plan|samba\ voucher\ benefit–plans|samba\ voucher\ benefit–package|samba\ voucher\ benefit–packages|samba\ voucher\ benefits–program|samba\ voucher\ benefits–programs|samba\ voucher\ benefit—program|samba\ voucher\ benefit—programs|samba\ voucher\ benefit—plan|samba\ voucher\ benefit—package|samba\ voucher\ benefit\ \(staff\)|samba\ voucher\ benefits\ \(staff\)|samba\ voucher\ benefit\ \(employees\)|samba\ voucher\ benefit\ \(team\)|samba\ voucher\ benefit\ \(all\ staff\)|samba\ voucher\ benefit\ \(everyone\)|samba\ voucher\ benefit\ \(for\ staff\)|no\ samba\ voucher\ benefit|no\ samba\ voucher\ benefits|samba\ voucher\ benefit\ policy|samba\ voucher\ benefits\ policy|samba\ voucher\ benefit\ policies|samba\ voucher\ benefits–plan|samba\ voucher\ benefits–plans|samba\ voucher\ benefits–package|samba\ voucher\ benefits–packages|samba\ voucher\ benefits—program|samba\ voucher\ benefits—programs|samba\ voucher\ benefits—plan|samba\ voucher\ benefits—plans|samba\ voucher\ benefits—package|samba\ voucher\ benefits—packages|samba\ voucher\ benefit—plans|samba\ voucher\ benefit—packages|samba\ voucher\ benefit\-perk|samba\ voucher\ benefit\-perks|samba\ voucher\ benefits\-perk|samba\ voucher\ benefit\-scheme|samba\ voucher\ benefit\-schemes|samba\ voucher\ benefit\-option|samba\ voucher\ benefit\-options|samba\ voucher\ benefit\-policy|samba\ voucher\ benefit\-policies|samba\ voucher\ benefit\-entitlement|samba\ voucher\ benefit\-reimbursement|samba\ voucher\ benefit\-stipend|samba\ voucher\ benefit\-allowance|a\ samba\ voucher\ benefit\ plan|a\ samba\ voucher\ benefit\ plans|a\ samba\ voucher\ benefit\ package|a\ samba\ voucher\ benefit\ packages|a\ samba\ voucher\ benefits\ plan|a\ samba\ voucher\ benefits\ package|a\ samba\ voucher\ benefit\ perk|a\ samba\ voucher\ benefit\ scheme|a\ samba\ voucher\ benefit\ policy|the\ samba\ voucher\ benefit\ plan|the\ samba\ voucher\ benefit\ package|the\ samba\ voucher\ benefits\ plan|the\ samba\ voucher\ benefits\ package|the\ samba\ voucher\ benefit\ perk|the\ samba\ voucher\ benefit\ scheme|samba\ voucher\ benefit\ today|samba\ voucher\ benefits\ today|samba\ voucher\ benefit\ now|samba\ voucher\ benefits\ now|samba\ voucher\ benefit\ plan\ today|samba\ voucher\ benefit\ program\ today|samba\ voucher\ benefit\ of\ \$400|samba\ voucher\ benefits\ of\ \$400|samba\ voucher\ benefit\ worth\ \$400|samba\ voucher\ benefits\ worth\ \$400|samba\ voucher\ benefit\ up\ to\ \$400|samba\ voucher\ benefits\ up\ to\ \$400|samba\ voucher\ benefit\ of\ \$600|samba\ voucher\ benefits\ of\ \$600|samba\ voucher\ benefit\ worth\ \$600|samba\ voucher\ benefits\ worth\ \$600|samba\ voucher\ benefit\ up\ to\ \$600|samba\ voucher\ benefits\ up\ to\ \$600|samba\ voucher\ benefit\ of\ \$800|samba\ voucher\ benefits\ of\ \$800|samba\ voucher\ benefit\ worth\ \$800|samba\ voucher\ benefits\ worth\ \$800|samba\ voucher\ benefit\ up\ to\ \$800|samba\ voucher\ benefits\ up\ to\ \$800|samba\ voucher\ benefit\ for\ dads|samba\ voucher\ benefits\ for\ dads|samba\ voucher\ benefit\ for\ fathers|samba\ voucher\ benefits\ for\ fathers|samba\ voucher\ benefits\ for\ parents|samba\ voucher\ benefit\ for\ crew|samba\ voucher\ benefits\ for\ crew|samba\ voucher\ benefit\ for\ aides|samba\ voucher\ benefits\ for\ aides|samba\ voucher\ benefit\ for\ temps|samba\ voucher\ benefits\ for\ temps|samba\ voucher\ benefit\ for\ helpers|samba\ voucher\ benefits\ for\ helpers|samba\ voucher\ benefit\ for\ apprentices|samba\ voucher\ benefits\ for\ apprentices|samba\ voucher\ benefit\ for\ applicants|samba\ voucher\ benefits\ for\ applicants|samba\ voucher\ benefit\ for\ candidates|samba\ voucher\ benefits\ for\ candidates|samba\ voucher\ benefit\ for\ executives|samba\ voucher\ benefits\ for\ executives|samba\ voucher\ benefit\ bonus|samba\ voucher\ benefits\ bonus|samba\ voucher\ benefit\ grant|samba\ voucher\ benefits\ grant|samba\ voucher\ benefit\ points|samba\ voucher\ benefits\ points|samba\ voucher\ benefit\ reward|samba\ voucher\ benefits\ reward|samba\ voucher\ benefit\ coverage|samba\ voucher\ benefits\ coverage|samba\ voucher\ benefit\ fund|samba\ voucher\ benefits\ fund|samba\ voucher\ benefit\ support|samba\ voucher\ benefits\ support|additional\ samba\ voucher\ benefit|additional\ samba\ voucher\ benefits|extra\ samba\ voucher\ benefit|extra\ samba\ voucher\ benefits|samba\ voucher\ benefit\ \$400|samba\ voucher\ benefits\ \$400|samba\ voucher\ benefit\ \$600|samba\ voucher\ benefits\ \$600|samba\ voucher\ benefit\ \$800|samba\ voucher\ benefits\ \$800|samba\ voucher\ benefit\ \$900|samba\ voucher\ benefits\ \$900|samba\ voucher\ benefit\ of\ \$900|samba\ voucher\ benefits\ of\ \$900|samba\ voucher\ benefit\ worth\ \$900|samba\ voucher\ benefits\ worth\ \$900|samba\ voucher\ benefit\ up\ to\ \$900|samba\ voucher\ benefits\ up\ to\ \$900|samba\ voucher\ benefit\ for\ moms|samba\ voucher\ benefits\ for\ moms|samba\ voucher\ benefit\ for\ mothers|samba\ voucher\ benefits\ for\ mothers|samba\ voucher\ benefit\ for\ kids|samba\ voucher\ benefits\ for\ kids|samba\ voucher\ benefit\ for\ children|samba\ voucher\ benefits\ for\ children|samba\ voucher\ benefit\ for\ seniors|samba\ voucher\ benefits\ for\ seniors|samba\ voucher\ benefit\ for\ retirees|samba\ voucher\ benefits\ for\ retirees|samba\ voucher\ benefit\ for\ veterans|samba\ voucher\ benefits\ for\ veterans|samba\ voucher\ benefit\ for\ spouses|samba\ voucher\ benefits\ for\ spouses|samba\ voucher\ benefit\ for\ partners|samba\ voucher\ benefits\ for\ partners|samba\ voucher\ benefit\ for\ families|samba\ voucher\ benefits\ for\ families|samba\ voucher\ benefit\ for\ dependents|samba\ voucher\ benefits\ for\ dependents|samba\ voucher\ benefit\ card|samba\ voucher\ benefits\ card|samba\ voucher\ benefit\ pass|samba\ voucher\ benefits\ pass|samba\ voucher\ benefit\ access|samba\ voucher\ benefits\ access|samba\ voucher\ benefit\ entry|samba\ voucher\ benefits\ entry|samba\ voucher\ benefit\ \$1000|samba\ voucher\ benefits\ \$1000|samba\ voucher\ benefit\ worth\ \$1000|samba\ voucher\ benefits\ worth\ \$1000|samba\ voucher\ benefit\ up\ to\ \$1000|samba\ voucher\ benefits\ up\ to\ \$1000|samba\ voucher\ benefit\ \$125|samba\ voucher\ benefits\ \$125|samba\ voucher\ benefit\ \$175|samba\ voucher\ benefits\ \$175|samba\ voucher\ benefit\ for\ grandparents|samba\ voucher\ benefits\ for\ grandparents|samba\ voucher\ benefit\ for\ toddlers|samba\ voucher\ benefits\ for\ toddlers|samba\ voucher\ benefit\ for\ infants|samba\ voucher\ benefits\ for\ infants|samba\ voucher\ benefit\ for\ babies|samba\ voucher\ benefits\ for\ babies|samba\ voucher\ benefit\ for\ teens|samba\ voucher\ benefits\ for\ teens|samba\ voucher\ benefit\ for\ teenagers|samba\ voucher\ benefits\ for\ teenagers|samba\ voucher\ benefit\ for\ adults|samba\ voucher\ benefits\ for\ adults|samba\ voucher\ benefit\ for\ women|samba\ voucher\ benefits\ for\ women|samba\ voucher\ benefit\ for\ men|samba\ voucher\ benefits\ for\ men|samba\ voucher\ benefit\ for\ girls|samba\ voucher\ benefits\ for\ girls|samba\ voucher\ benefit\ for\ boys|samba\ voucher\ benefits\ for\ boys|samba\ voucher\ benefit\ ticket|samba\ voucher\ benefits\ ticket|samba\ voucher\ benefits\ voucher|samba\ voucher\ benefit\ membership|samba\ voucher\ benefits\ membership|samba\ voucher\ benefit\ subscription|samba\ voucher\ benefits\ subscription|samba\ voucher\ benefit\ \$1500|samba\ voucher\ benefits\ \$1500|samba\ voucher\ benefit\ worth\ \$1500|samba\ voucher\ benefits\ worth\ \$1500|samba\ voucher\ benefit\ up\ to\ \$1500|samba\ voucher\ benefits\ up\ to\ \$1500|samba\ voucher\ benefit\ \$225|samba\ voucher\ benefits\ \$225|samba\ voucher\ benefit\ \$275|samba\ voucher\ benefits\ \$275|samba\ voucher\ benefit\ is\ included|samba\ voucher\ benefits\ are\ included|samba\ voucher\ benefit\ is\ provided|samba\ voucher\ benefits\ are\ provided|samba\ voucher\ benefit\ \-\ included|samba\ voucher\ benefits\ \-\ included|samba\ voucher\ benefit\ \-\ provided|samba\ voucher\ benefits\ \-\ provided|a\ monthly\ samba\ voucher\ benefit|a\ monthly\ samba\ voucher\ benefits|the\ monthly\ samba\ voucher\ benefit|samba\ voucher\ benefit\ per\ month|samba\ voucher\ benefits\ per\ month|samba\ voucher\ benefit\ per\ year|samba\ voucher\ benefits\ per\ year|samba\ voucher\ benefit\ \(worth\ \$100\)|samba\ voucher\ benefits\ \(worth\ \$100\)|samba\ voucher\ benefit\ \&\ more|samba\ voucher\ benefits\ \&\ more|samba\ voucher\ benefit\ from\ day\ one|samba\ voucher\ benefits\ from\ day\ one|samba\ voucher\ benefit\ for\ every\ employee|samba\ voucher\ benefits\ for\ every\ employee|samba\ voucher\ benefit\ for\ each\ employee|samba\ voucher\ benefits\ for\ each\ employee|samba\ voucher\ benefit\ for\ every\ worker|samba\ voucher\ benefits\ for\ every\ worker|samba\ voucher\ benefit\ for\ each\ worker|samba\ voucher\ benefits\ for\ each\ worker|samba\ voucher\ benefit\ for\ employee|samba\ voucher\ benefits\ for\ employee|samba\ voucher\ benefit\ for\ worker|samba\ voucher\ benefits\ for\ worker|samba\ voucher\ benefit\ for\ all\ the\ staff|samba\ voucher\ benefits\ for\ all\ the\ staff|samba\ voucher\ benefit\ for\ all\ the\ employees|samba\ voucher\ benefits\ for\ all\ the\ employees|samba\ voucher\ benefit\ perks|samba\ voucher\ benefits\ perks|samba\ voucher\ benefit\ weekly|samba\ voucher\ benefits\ weekly|samba\ voucher\ benefit\ \$700|samba\ voucher\ benefits\ \$700|samba\ voucher\ benefit\ \$500|samba\ voucher\ benefits\ \$500|samba\ voucher\ benefit\ worth\ \$950|samba\ voucher\ benefits\ worth\ \$950|samba\ voucher\ benefit\ worth\ \$700|samba\ voucher\ benefits\ worth\ \$700|samba\ voucher\ benefit\ up\ to\ \$700|samba\ voucher\ benefits\ up\ to\ \$700|samba\ voucher\ benefit\ for\ sons|samba\ voucher\ benefits\ for\ sons|samba\ voucher\ benefit\ for\ daughters|samba\ voucher\ benefits\ for\ daughters|samba\ voucher\ benefit\ for\ siblings|samba\ voucher\ benefits\ for\ siblings|samba\ voucher\ benefit\ for\ brothers|samba\ voucher\ benefits\ for\ brothers|samba\ voucher\ benefit\ for\ sisters|samba\ voucher\ benefits\ for\ sisters|samba\ voucher\ benefit\ for\ husbands|samba\ voucher\ benefits\ for\ husbands|samba\ voucher\ benefit\ for\ wives|samba\ voucher\ benefits\ for\ wives|samba\ voucher\ benefit\ for\ grandchildren|samba\ voucher\ benefits\ for\ grandchildren|samba\ voucher\ benefit\ for\ nieces|samba\ voucher\ benefits\ for\ nieces|samba\ voucher\ benefit\ for\ nephews|samba\ voucher\ benefits\ for\ nephews|samba\ voucher\ benefit\ for\ uncles|samba\ voucher\ benefits\ for\ uncles|samba\ voucher\ benefit\ for\ aunts|samba\ voucher\ benefits\ for\ aunts|samba\ voucher\ benefit\ for\ cousins|samba\ voucher\ benefits\ for\ cousins|samba\ voucher\ benefit\ wallet|samba\ voucher\ benefits\ wallet|samba\ voucher\ benefit\ gift|samba\ voucher\ benefits\ gift|samba\ voucher\ benefit\ coupon|samba\ voucher\ benefits\ coupon|samba\ voucher\ benefit\ deal|samba\ voucher\ benefits\ deal|samba\ voucher\ benefit\ credit\ card|samba\ voucher\ benefits\ credit\ card|samba\ voucher\ benefit\ gift\ card|samba\ voucher\ benefits\ gift\ card|samba\ voucher\ benefit\ \$2000|samba\ voucher\ benefits\ \$2000|samba\ voucher\ benefit\ worth\ \$2000|samba\ voucher\ benefits\ worth\ \$2000|samba\ voucher\ benefit\ up\ to\ \$2000|samba\ voucher\ benefits\ up\ to\ \$2000|samba\ voucher\ benefit\ \$325|samba\ voucher\ benefits\ \$325|samba\ voucher\ benefit\ \$375|samba\ voucher\ benefits\ \$375|samba\ voucher\ benefit…|samba\ voucher\ benefits…|samba\ voucher\ benefit\ …|samba\ voucher\ benefits\ …|samba\ voucher\ benefit\-|samba\ voucher\ benefits\-|samba\ voucher\ benefit\ \-|samba\ voucher\ benefits\ \-|samba\ voucher\ benefit–|samba\ voucher\ benefits–|samba\ voucher\ benefit—|samba\ voucher\ benefits—|samba\ voucher\ benefit\ wallet\ for\ employees|samba\ voucher\ benefits\ wallet\ for\ employees|samba\ voucher\ benefit\ wallet\ for\ staff|samba\ voucher\ benefits\ wallet\ for\ staff|samba\ voucher\ benefit\ for\ in\-laws|samba\ voucher\ benefits\ for\ in\-laws|samba\ voucher\ benefit\ for\ stepchildren|samba\ voucher\ benefits\ for\ stepchildren|samba\ voucher\ benefit\ for\ stepkids|samba\ voucher\ benefits\ for\ stepkids|samba\ voucher\ benefit\ for\ foster\ children|samba\ voucher\ benefits\ for\ foster\ children|samba\ voucher\ benefit\ for\ adopted\ children|samba\ voucher\ benefits\ for\ adopted\ children|samba\ voucher\ benefit\ for\ godchildren|samba\ voucher\ benefits\ for\ godchildren|samba\ voucher\ benefit\ for\ grandsons|samba\ voucher\ benefits\ for\ grandsons|samba\ voucher\ benefit\ for\ granddaughters|samba\ voucher\ benefits\ for\ granddaughters|samba\ voucher\ benefit\ for\ great\-grandchildren|samba\ voucher\ benefits\ for\ great\-grandchildren|samba\ voucher\ benefit\ for\ parents\-in\-law|samba\ voucher\ benefits\ for\ parents\-in\-law|samba\ voucher\ benefit\ for\ mothers\-in\-law|samba\ voucher\ benefits\ for\ mothers\-in\-law|samba\ voucher\ benefit\ for\ fathers\-in\-law|samba\ voucher\ benefits\ for\ fathers\-in\-law|samba\ voucher\ benefit\ for\ sisters\-in\-law|samba\ voucher\ benefits\ for\ sisters\-in\-law|samba\ voucher\ benefit\ for\ brothers\-in\-law|samba\ voucher\ benefits\ for\ brothers\-in\-law|samba\ voucher\ benefit\ check|samba\ voucher\ benefits\ check|samba\ voucher\ benefit\ payout|samba\ voucher\ benefits\ payout|samba\ voucher\ benefit\ app|samba\ voucher\ benefits\ app|samba\ voucher\ benefit\ portal|samba\ voucher\ benefits\ portal|samba\ voucher\ benefit\ account|samba\ voucher\ benefits\ account|samba\ voucher\ benefit\ balance|samba\ voucher\ benefits\ balance|samba\ voucher\ benefit\ \$2500|samba\ voucher\ benefits\ \$2500|samba\ voucher\ benefit\ worth\ \$2500|samba\ voucher\ benefits\ worth\ \$2500|samba\ voucher\ benefit\ up\ to\ \$2500|samba\ voucher\ benefits\ up\ to\ \$2500|samba\ voucher\ benefit\ \$100|samba\ voucher\ benefits\ \$100|samba\ voucher\ benefit\ \$425|samba\ voucher\ benefits\ \$425|samba\ voucher\ benefit\ \$475|samba\ voucher\ benefits\ \$475|samba\ voucher\ benefit\ each\ month|samba\ voucher\ benefits\ each\ month|samba\ voucher\ benefit\ every\ month|samba\ voucher\ benefits\ every\ month|samba\ voucher\ benefit\ each\ year|samba\ voucher\ benefits\ each\ year|samba\ voucher\ benefit\ every\ year|samba\ voucher\ benefits\ every\ year|samba\ voucher\ benefit\ each\ week|samba\ voucher\ benefits\ each\ week|samba\ voucher\ benefit\ every\ week|samba\ voucher\ benefits\ every\ week|samba\ voucher\ benefit\ each\ day|samba\ voucher\ benefits\ each\ day|samba\ voucher\ benefit\ every\ day|samba\ voucher\ benefits\ every\ day|samba\ voucher\ benefit\ per\ week|samba\ voucher\ benefits\ per\ week|samba\ voucher\ benefit\ per\ day|samba\ voucher\ benefits\ per\ day|samba\ voucher\ benefit;|samba\ voucher\ benefits;|samba\ voucher\ benefit,|samba\ voucher\ benefits,|samba\ voucher\ benefit\ check\ for\ employees|samba\ voucher\ benefits\ check\ for\ employees|samba\ voucher\ benefit\ account\ for\ staff|samba\ voucher\ benefits\ account\ for\ staff|free\ samba\ voucher\ benefits\ for\ all\ staff|free\ samba\ voucher\ benefit\ for\ all\ employees|free\ samba\ voucher\ benefits\ for\ all\ employees|free\ samba\ voucher\ benefits\ for\ team|free\ samba\ voucher\ benefit\ for\ volunteers|free\ samba\ voucher\ benefits\ for\ volunteers|free\ samba\ voucher\ benefit\ for\ workers|free\ samba\ voucher\ benefits\ for\ workers|free\ samba\ voucher\ benefit\ for\ everyone|free\ samba\ voucher\ benefits\ for\ everyone|free\ samba\ voucher\ benefit\ for\ team\ members|free\ samba\ voucher\ benefits\ for\ team\ members|free\ samba\ voucher\ benefit\ for\ colleagues|free\ samba\ voucher\ benefits\ for\ colleagues|includes\ samba\ voucher\ benefit\ for\ staff|includes\ samba\ voucher\ benefits\ for\ staff|includes\ samba\ voucher\ benefit\ for\ employees|includes\ samba\ voucher\ benefits\ for\ employees|includes\ samba\ voucher\ benefit\ for\ all\ staff|includes\ samba\ voucher\ benefits\ for\ all\ staff|includes\ samba\ voucher\ benefit\ for\ all\ employees|includes\ samba\ voucher\ benefits\ for\ all\ employees|includes\ samba\ voucher\ benefit\ for\ team|includes\ samba\ voucher\ benefits\ for\ team|includes\ samba\ voucher\ benefit\ for\ volunteers|includes\ samba\ voucher\ benefits\ for\ volunteers|includes\ samba\ voucher\ benefit\ for\ workers|includes\ samba\ voucher\ benefits\ for\ workers|includes\ samba\ voucher\ benefit\ for\ everyone|includes\ samba\ voucher\ benefits\ for\ everyone|includes\ samba\ voucher\ benefit\ for\ team\ members|includes\ samba\ voucher\ benefits\ for\ team\ members|includes\ samba\ voucher\ benefit\ for\ colleagues|includes\ samba\ voucher\ benefits\ for\ colleagues|with\ samba\ voucher\ benefit\ for\ staff|with\ samba\ voucher\ benefits\ for\ staff|with\ samba\ voucher\ benefit\ for\ employees|with\ samba\ voucher\ benefits\ for\ employees|with\ samba\ voucher\ benefit\ for\ all\ staff|with\ samba\ voucher\ benefits\ for\ all\ staff|with\ samba\ voucher\ benefit\ for\ all\ employees|with\ samba\ voucher\ benefits\ for\ all\ employees|with\ samba\ voucher\ benefit\ for\ team|with\ samba\ voucher\ benefits\ for\ team|with\ samba\ voucher\ benefit\ for\ volunteers|with\ samba\ voucher\ benefits\ for\ volunteers|with\ samba\ voucher\ benefit\ for\ workers|with\ samba\ voucher\ benefits\ for\ workers|with\ samba\ voucher\ benefit\ for\ everyone|with\ samba\ voucher\ benefits\ for\ everyone|with\ samba\ voucher\ benefit\ for\ team\ members|with\ samba\ voucher\ benefits\ for\ team\ members|with\ samba\ voucher\ benefit\ for\ colleagues|with\ samba\ voucher\ benefits\ for\ colleagues|our\ samba\ voucher\ benefits\ for\ employees|our\ samba\ voucher\ benefit\ for\ all\ staff|our\ samba\ voucher\ benefits\ for\ all\ staff|our\ samba\ voucher\ benefit\ for\ all\ employees|our\ samba\ voucher\ benefits\ for\ all\ employees|our\ samba\ voucher\ benefits\ for\ team|our\ samba\ voucher\ benefit\ for\ volunteers|our\ samba\ voucher\ benefits\ for\ volunteers|our\ samba\ voucher\ benefit\ for\ workers|our\ samba\ voucher\ benefits\ for\ workers|our\ samba\ voucher\ benefit\ for\ everyone|our\ samba\ voucher\ benefits\ for\ everyone|our\ samba\ voucher\ benefit\ for\ team\ members|our\ samba\ voucher\ benefits\ for\ team\ members|our\ samba\ voucher\ benefit\ for\ colleagues|our\ samba\ voucher\ benefits\ for\ colleagues|your\ samba\ voucher\ benefits\ for\ staff|your\ samba\ voucher\ benefit\ for\ employees|your\ samba\ voucher\ benefits\ for\ employees|your\ samba\ voucher\ benefit\ for\ all\ staff|your\ samba\ voucher\ benefits\ for\ all\ staff|your\ samba\ voucher\ benefit\ for\ all\ employees|your\ samba\ voucher\ benefits\ for\ all\ employees|your\ samba\ voucher\ benefit\ for\ team|your\ samba\ voucher\ benefits\ for\ team|your\ samba\ voucher\ benefit\ for\ volunteers|your\ samba\ voucher\ benefits\ for\ volunteers|your\ samba\ voucher\ benefit\ for\ workers|your\ samba\ voucher\ benefits\ for\ workers|your\ samba\ voucher\ benefit\ for\ everyone|your\ samba\ voucher\ benefits\ for\ everyone|your\ samba\ voucher\ benefit\ for\ team\ members|your\ samba\ voucher\ benefits\ for\ team\ members|your\ samba\ voucher\ benefit\ for\ colleagues|your\ samba\ voucher\ benefits\ for\ colleagues|samba\ voucher\ benefit\ for\ widows|samba\ voucher\ benefits\ for\ widows|samba\ voucher\ benefit\ for\ widowers|samba\ voucher\ benefits\ for\ widowers|samba\ voucher\ benefit\ for\ orphans|samba\ voucher\ benefits\ for\ orphans|samba\ voucher\ benefit\ for\ foster\ parents|samba\ voucher\ benefits\ for\ foster\ parents|samba\ voucher\ benefit\ for\ single\ parents|samba\ voucher\ benefits\ for\ single\ parents|samba\ voucher\ benefit\ for\ new\ parents|samba\ voucher\ benefits\ for\ new\ parents|samba\ voucher\ benefit\ for\ expecting\ mothers|samba\ voucher\ benefits\ for\ expecting\ mothers|samba\ voucher\ benefit\ for\ pregnant\ women|samba\ voucher\ benefits\ for\ pregnant\ women|samba\ voucher\ benefit\ helpline|samba\ voucher\ benefits\ helpline|samba\ voucher\ benefit\ hotline|samba\ voucher\ benefits\ hotline|samba\ voucher\ benefit\ center|samba\ voucher\ benefits\ center|samba\ voucher\ benefit\ centre|samba\ voucher\ benefits\ centre|samba\ voucher\ benefit\ office|samba\ voucher\ benefits\ office|samba\ voucher\ benefit\ desk|samba\ voucher\ benefits\ desk|samba\ voucher\ benefit\ line|samba\ voucher\ benefits\ line|samba\ voucher\ benefit\ \$3000|samba\ voucher\ benefits\ \$3000|samba\ voucher\ benefit\ worth\ \$3000|samba\ voucher\ benefits\ worth\ \$3000|samba\ voucher\ benefit\ up\ to\ \$3000|samba\ voucher\ benefits\ up\ to\ \$3000|samba\ voucher\ benefit\ \$525|samba\ voucher\ benefits\ \$525|samba\ voucher\ benefit\ \$575|samba\ voucher\ benefits\ \$575|samba\ voucher\ benefit\ twice\ a\ month|samba\ voucher\ benefits\ twice\ a\ month|samba\ voucher\ benefit\ twice\ a\ year|samba\ voucher\ benefits\ twice\ a\ year|samba\ voucher\ benefit\ once\ a\ month|samba\ voucher\ benefits\ once\ a\ month|samba\ voucher\ benefit\ once\ a\ year|samba\ voucher\ benefits\ once\ a\ year|samba\ voucher\ benefit\.\.|samba\ voucher\ benefits\.\.|free\ samba\-voucher\ benefit|free\ samba\-voucher\ benefits|includes\ samba\-voucher\ benefit|includes\ samba\-voucher\ benefits|with\ samba\-voucher\ benefit|with\ samba\-voucher\ benefits|our\ samba\-voucher\ benefit|our\ samba\-voucher\ benefits|your\ samba\-voucher\ benefit|your\ samba\-voucher\ benefits|a\ samba\-voucher\ benefits|the\ samba\-voucher\ benefit|monthly\ samba\-voucher\ benefit|monthly\ samba\-voucher\ benefits|annual\ samba\-voucher\ benefit|annual\ samba\-voucher\ benefits|generous\ samba\-voucher\ benefit|generous\ samba\-voucher\ benefits|paid\ samba\-voucher\ benefit|paid\ samba\-voucher\ benefits|samba\-voucher\ benefits\ for\ employees|samba\-voucher\ benefits\ for\ all\ staff|samba\-voucher\ benefits\ for\ all\ employees|samba\-voucher\ benefits\ for\ team|samba\-voucher\ benefit\ for\ volunteers|samba\-voucher\ benefits\ for\ volunteers|samba\-voucher\ benefit\ for\ workers|samba\-voucher\ benefits\ for\ workers|samba\-voucher\ benefit\ for\ everyone|samba\-voucher\ benefits\ for\ everyone|samba\-voucher\ benefit\ for\ team\ members|samba\-voucher\ benefits\ for\ team\ members|samba\-voucher\ benefit\ for\ colleagues|samba\-voucher\ benefits\ for\ colleagues|samba\-voucher\ benefit\ for\ contractors|samba\-voucher\ benefits\ for\ contractors|samba\-voucher\ benefit\ for\ interns|samba\-voucher\ benefits\ for\ interns|samba\-voucher\ benefit\ package|samba\-voucher\ benefits\ package|samba\-voucher\ benefit\ scheme|samba\-voucher\ benefits\ scheme|samba\-voucher\ benefit\ policy|samba\-voucher\ benefits\ policy|samba\-voucher\ benefit\ perk|samba\-voucher\ benefits\ perk|samba\-voucher\ benefit\ options|samba\-voucher\ benefits\ options|samba\ voucher\ benefit\ \$3500|samba\ voucher\ benefits\ \$3500|samba\ voucher\ benefit\ worth\ \$3500|samba\ voucher\ benefits\ worth\ \$3500|samba\ voucher\ benefit\ up\ to\ \$3500|samba\ voucher\ benefits\ up\ to\ \$3500|samba\ voucher\ benefit\ \$625|samba\ voucher\ benefits\ \$625|samba\ voucher\ benefit\ \$675|samba\ voucher\ benefits\ \$675|samba\ voucher\ benefit\ for\ stepparents|samba\ voucher\ benefits\ for\ stepparents|samba\ voucher\ benefit\ for\ stepmothers|samba\ voucher\ benefits\ for\ stepmothers|samba\ voucher\ benefit\ for\ stepfathers|samba\ voucher\ benefits\ for\ stepfathers|samba\ voucher\ benefit\ for\ godparents|samba\ voucher\ benefits\ for\ godparents|samba\ voucher\ benefit\ for\ godmothers|samba\ voucher\ benefits\ for\ godmothers|samba\ voucher\ benefit\ for\ godfathers|samba\ voucher\ benefits\ for\ godfathers|samba\ voucher\ benefit\ for\ boyfriends|samba\ voucher\ benefits\ for\ boyfriends|samba\ voucher\ benefit\ for\ girlfriends|samba\ voucher\ benefits\ for\ girlfriends|samba\ voucher\ benefit\ marketplace|samba\ voucher\ benefits\ marketplace|samba\ voucher\ benefit\ store|samba\ voucher\ benefits\ store|samba\ voucher\ benefit\ shop|samba\ voucher\ benefits\ shop|samba\ voucher\ benefit\ catalog|samba\ voucher\ benefits\ catalog|samba\ voucher\ benefit\ catalogue|samba\ voucher\ benefits\ catalogue|samba\ voucher\ benefit\ directory|samba\ voucher\ benefits\ directory|samba\ voucher\ benefit\ guide|samba\ voucher\ benefits\ guide|samba\ voucher\ benefit\ handbook|samba\ voucher\ benefits\ handbook|samba\ voucher\ benefit\ every\ other\ month|samba\ voucher\ benefits\ every\ other\ month|samba\ voucher\ benefit\ every\ other\ year|samba\ voucher\ benefits\ every\ other\ year|samba\ voucher\ benefit\ every\ other\ week|samba\ voucher\ benefits\ every\ other\ week|samba\ voucher\ benefit\ twice\ weekly|samba\ voucher\ benefits\ twice\ weekly|samba\ voucher\ benefit\ twice\ monthly|samba\ voucher\ benefits\ twice\ monthly|samba\ voucher\ benefit\ twice\ yearly|samba\ voucher\ benefits\ twice\ yearly|samba\ voucher\ benefit\ once\ weekly|samba\ voucher\ benefits\ once\ weekly|samba\ voucher\ benefits\.\.\.|"samba\ voucher\ benefit"|"samba\ voucher\ benefits"|'samba\ voucher\ benefit'|'samba\ voucher\ benefits'|“samba\ voucher\ benefit”|“samba\ voucher\ benefits”|‘samba\ voucher\ benefit’|‘samba\ voucher\ benefits’|\[samba\ voucher\ benefit\]|\[samba\ voucher\ benefits\]|\{samba\ voucher\ benefit\}|\{samba\ voucher\ benefits\}|«samba\ voucher\ benefit»|«samba\ voucher\ benefits»|\(samba\ voucher\ benefit|\(samba\ voucher\ benefits|\[samba\ voucher\ benefit|\[samba\ voucher\ benefits|samba​\ voucher\ benefit|samba​\ voucher\ benefits|samba\ voucher\ bene​fit|samba\ voucher\ bene​fits|samba‌\ voucher\ benefit|samba‌\ voucher\ benefits|samba\ voucher\ bene‌fit|samba\ voucher\ bene‌fits|samba‍\ voucher\ benefit|samba‍\ voucher\ benefits|samba\ voucher\ bene‍fit|samba\ voucher\ bene‍fits|samba­\ voucher\ benefit|samba­\ voucher\ benefits|samba\ voucher\ bene­fit|samba\ voucher\ bene­fits|samba⁠\ voucher\ benefit|samba⁠\ voucher\ benefits|samba\ voucher\ bene⁠fit|samba\ voucher\ bene⁠fits|samba﻿\ voucher\ benefit|samba﻿\ voucher\ benefits|samba\ voucher\ bene﻿fit|samba\ voucher\ bene﻿fits|samba\ voucher\ benefit\ \&\ perks|samba\ voucher\ benefits\ \&\ perks|samba\ voucher\ benefit\ \+\ perks|samba\ voucher\ benefits\ \+\ perks|samba\ voucher\ benefit\ \&\ benefits|samba\ voucher\ benefits\ \&\ benefits|samba\ voucher\ benefit\ \+\ benefits|samba\ voucher\ benefits\ \+\ benefits|samba\ voucher\ benefit\ \&\ extras|samba\ voucher\ benefits\ \&\ extras|samba\ voucher\ benefit\ \+\ extras|samba\ voucher\ benefits\ \+\ extras|plus\ samba\ voucher\ benefit|plus\ samba\ voucher\ benefits|plus\ samba\ voucher\ benefit\ program|plus\ samba\ voucher\ benefits\ program|also\ samba\ voucher\ benefit|also\ samba\ voucher\ benefits|also\ samba\ voucher\ benefit\ program|also\ samba\ voucher\ benefits\ program|our\ samba\ voucher\ benefit\ scheme|our\ samba\ voucher\ benefits\ scheme|our\ samba\ voucher\ benefit\ perk|our\ samba\ voucher\ benefits\ perk|your\ samba\ voucher\ benefits\ program|your\ samba\ voucher\ benefits\ plan|your\ samba\ voucher\ benefit\ package|your\ samba\ voucher\ benefits\ package|your\ samba\ voucher\ benefit\ scheme|your\ samba\ voucher\ benefits\ scheme|your\ samba\ voucher\ benefit\ perk|your\ samba\ voucher\ benefits\ perk|the\ samba\ voucher\ benefits\ program|the\ samba\ voucher\ benefits\ scheme|the\ samba\ voucher\ benefits\ perk|a\ samba\ voucher\ benefits\ scheme|a\ samba\ voucher\ benefits\ perk|free\ samba\ voucher\ benefit\ package|free\ samba\ voucher\ benefits\ package|free\ samba\ voucher\ benefit\ scheme|free\ samba\ voucher\ benefits\ scheme|free\ samba\ voucher\ benefit\ perk|free\ samba\ voucher\ benefits\ perk|staff\ samba\ voucher\ benefits\ program|staff\ samba\ voucher\ benefit\ plan|staff\ samba\ voucher\ benefits\ plan|staff\ samba\ voucher\ benefit\ package|staff\ samba\ voucher\ benefits\ package|staff\ samba\ voucher\ benefit\ scheme|staff\ samba\ voucher\ benefits\ scheme|staff\ samba\ voucher\ benefit\ perk|staff\ samba\ voucher\ benefits\ perk|employee\ samba\ voucher\ benefits\ plan|employee\ samba\ voucher\ benefit\ package|employee\ samba\ voucher\ benefits\ package|employee\ samba\ voucher\ benefit\ scheme|employee\ samba\ voucher\ benefits\ scheme|employee\ samba\ voucher\ benefit\ perk|employee\ samba\ voucher\ benefits\ perk|monthly\ samba\ voucher\ benefit\ scheme|monthly\ samba\ voucher\ benefits\ scheme|monthly\ samba\ voucher\ benefit\ perk|monthly\ samba\ voucher\ benefits\ perk|annual\ samba\ voucher\ benefits\ program|annual\ samba\ voucher\ benefits\ plan|annual\ samba\ voucher\ benefits\ package|annual\ samba\ voucher\ benefit\ scheme|annual\ samba\ voucher\ benefits\ scheme|annual\ samba\ voucher\ benefit\ perk|annual\ samba\ voucher\ benefits\ perk|generous\ samba\ voucher\ benefits\ plan|generous\ samba\ voucher\ benefits\ package|generous\ samba\ voucher\ benefit\ scheme|generous\ samba\ voucher\ benefits\ scheme|generous\ samba\ voucher\ benefit\ perk|generous\ samba\ voucher\ benefits\ perk|paid\ samba\ voucher\ benefit\ program|paid\ samba\ voucher\ benefits\ program|paid\ samba\ voucher\ benefit\ plan|paid\ samba\ voucher\ benefits\ plan|paid\ samba\ voucher\ benefit\ package|paid\ samba\ voucher\ benefits\ package|paid\ samba\ voucher\ benefit\ scheme|paid\ samba\ voucher\ benefits\ scheme|paid\ samba\ voucher\ benefit\ perk|paid\ samba\ voucher\ benefits\ perk|includes\ samba\ voucher\ benefits\ program|includes\ samba\ voucher\ benefit\ plan|includes\ samba\ voucher\ benefits\ plan|includes\ samba\ voucher\ benefit\ package|includes\ samba\ voucher\ benefits\ package|includes\ samba\ voucher\ benefit\ scheme|includes\ samba\ voucher\ benefits\ scheme|includes\ samba\ voucher\ benefit\ perk|includes\ samba\ voucher\ benefits\ perk|with\ samba\ voucher\ benefit\ program|with\ samba\ voucher\ benefits\ program|with\ samba\ voucher\ benefit\ plan|with\ samba\ voucher\ benefits\ plan|with\ samba\ voucher\ benefit\ package|with\ samba\ voucher\ benefits\ package|with\ samba\ voucher\ benefit\ scheme|with\ samba\ voucher\ benefits\ scheme|with\ samba\ voucher\ benefit\ perk|with\ samba\ voucher\ benefits\ perk|samba\ voucher\ benefit\ for\ fiances|samba\ voucher\ benefits\ for\ fiances|samba\ voucher\ benefit\ for\ fiancees|samba\ voucher\ benefits\ for\ fiancees|samba\ voucher\ benefit\ for\ roommates|samba\ voucher\ benefits\ for\ roommates|samba\ voucher\ benefit\ for\ housemates|samba\ voucher\ benefits\ for\ housemates|samba\ voucher\ benefit\ for\ neighbors|samba\ voucher\ benefits\ for\ neighbors|samba\ voucher\ benefit\ for\ neighbours|samba\ voucher\ benefits\ for\ neighbours|samba\ voucher\ benefit\ for\ guests|samba\ voucher\ benefits\ for\ guests|samba\ voucher\ benefit\ for\ visitors|samba\ voucher\ benefits\ for\ visitors|samba\ voucher\ benefit\ lounge|samba\ voucher\ benefits\ lounge|samba\ voucher\ benefit\ room|samba\ voucher\ benefits\ room|samba\ voucher\ benefit\ space|samba\ voucher\ benefits\ space|samba\ voucher\ benefit\ area|samba\ voucher\ benefits\ area|samba\ voucher\ benefit\ zone|samba\ voucher\ benefits\ zone|samba\ voucher\ benefit\ corner|samba\ voucher\ benefits\ corner|samba\ voucher\ benefit\ hub|samba\ voucher\ benefits\ hub|samba\ voucher\ benefit\ club|samba\ voucher\ benefits\ club|samba\ voucher\ benefit\ \$4000|samba\ voucher\ benefits\ \$4000|samba\ voucher\ benefit\ worth\ \$4000|samba\ voucher\ benefits\ worth\ \$4000|samba\ voucher\ benefit\ up\ to\ \$4000|samba\ voucher\ benefits\ up\ to\ \$4000|samba\ voucher\ benefit\ \$725|samba\ voucher\ benefits\ \$725|samba\ voucher\ benefit\ \$775|samba\ voucher\ benefits\ \$775|samba\ voucher\ benefit\ every\ fortnight|samba\ voucher\ benefits\ every\ fortnight|samba\ voucher\ benefit\ fortnightly|samba\ voucher\ benefits\ fortnightly|samba\ voucher\ benefit\ biweekly|samba\ voucher\ benefits\ biweekly|samba\ voucher\ benefit\ every\ two\ weeks|samba\ voucher\ benefits\ every\ two\ weeks|samba\ voucher\ benefit\ every\ two\ months|samba\ voucher\ benefits\ every\ two\ months|samba\ voucher\ benefit\~|samba\ voucher\ benefits\~|samba\ voucher\ benefit\*|samba\ voucher\ benefits\*|samba\ voucher\ benefit\ for\ landlords|samba\ voucher\ benefits\ for\ landlords|samba\ voucher\ benefit\ for\ landladies|samba\ voucher\ benefits\ for\ landladies|samba\ voucher\ benefit\ for\ tenants|samba\ voucher\ benefits\ for\ tenants|samba\ voucher\ benefit\ for\ renters|samba\ voucher\ benefits\ for\ renters|samba\ voucher\ benefit\ for\ homeowners|samba\ voucher\ benefits\ for\ homeowners|samba\ voucher\ benefit\ for\ residents|samba\ voucher\ benefits\ for\ residents|samba\ voucher\ benefit\ for\ occupants|samba\ voucher\ benefits\ for\ occupants|samba\ voucher\ benefit\ for\ dwellers|samba\ voucher\ benefits\ for\ dwellers|samba\ voucher\ benefit\ for\ lodgers|samba\ voucher\ benefits\ for\ lodgers|samba\ voucher\ benefit\ for\ boarders|samba\ voucher\ benefits\ for\ boarders|samba\ voucher\ benefit\ arena|samba\ voucher\ benefits\ arena|samba\ voucher\ benefit\ stadium|samba\ voucher\ benefits\ stadium|samba\ voucher\ benefit\ venue|samba\ voucher\ benefits\ venue|samba\ voucher\ benefit\ campus|samba\ voucher\ benefits\ campus|samba\ voucher\ benefit\ facility|samba\ voucher\ benefits\ facility|samba\ voucher\ benefit\ complex|samba\ voucher\ benefits\ complex|samba\ voucher\ benefit\ pavilion|samba\ voucher\ benefits\ pavilion|samba\ voucher\ benefit\ terrace|samba\ voucher\ benefits\ terrace|samba\ voucher\ benefit\ balcony|samba\ voucher\ benefits\ balcony|samba\ voucher\ benefit\ deck|samba\ voucher\ benefits\ deck|samba\ voucher\ benefit\ patio|samba\ voucher\ benefits\ patio|samba\ voucher\ benefit\ \$4500|samba\ voucher\ benefits\ \$4500|samba\ voucher\ benefit\ worth\ \$4500|samba\ voucher\ benefits\ worth\ \$4500|samba\ voucher\ benefit\ up\ to\ \$4500|samba\ voucher\ benefits\ up\ to\ \$4500|samba\ voucher\ benefit\ \$825|samba\ voucher\ benefits\ \$825|samba\ voucher\ benefit\ \$875|samba\ voucher\ benefits\ \$875|samba\ voucher\ benefit\ each\ quarter|samba\ voucher\ benefits\ each\ quarter|samba\ voucher\ benefit\ per\ quarter|samba\ voucher\ benefits\ per\ quarter|samba\ voucher\ benefit\ every\ semester|samba\ voucher\ benefits\ every\ semester|samba\ voucher\ benefit\ each\ semester|samba\ voucher\ benefits\ each\ semester|samba\ voucher\ benefit\ per\ semester|samba\ voucher\ benefits\ per\ semester|samba\ voucher\ benefit\ every\ trimester|samba\ voucher\ benefits\ every\ trimester|samba\ voucher\ benefit\^|samba\ voucher\ benefits\^|samba\ voucher\ benefit\#|samba\ voucher\ benefits\#|samba\ voucher\ benefit@|samba\ voucher\ benefits@|•samba\ voucher\ benefit|•samba\ voucher\ benefits|\*\ samba\ voucher\ benefit|\*\ samba\ voucher\ benefits|>\ samba\ voucher\ benefit|>\ samba\ voucher\ benefits|—\ samba\ voucher\ benefit|—\ samba\ voucher\ benefits|–\ samba\ voucher\ benefit|–\ samba\ voucher\ benefits|enjoy\ samba\ voucher\ benefit|enjoy\ samba\ voucher\ benefits|enjoy\ samba\ voucher\ benefit\ program|enjoy\ samba\ voucher\ benefits\ program|get\ samba\ voucher\ benefit|get\ samba\ voucher\ benefits|get\ samba\ voucher\ benefit\ program|get\ samba\ voucher\ benefits\ program|receive\ samba\ voucher\ benefit|receive\ samba\ voucher\ benefits|receive\ samba\ voucher\ benefit\ program|receive\ samba\ voucher\ benefits\ program|offering\ samba\ voucher\ benefit|offering\ samba\ voucher\ benefits|offering\ samba\ voucher\ benefit\ program|offering\ samba\ voucher\ benefits\ program|providing\ samba\ voucher\ benefit|providing\ samba\ voucher\ benefits|providing\ samba\ voucher\ benefit\ program|providing\ samba\ voucher\ benefits\ program|featuring\ samba\ voucher\ benefit|featuring\ samba\ voucher\ benefits|featuring\ samba\ voucher\ benefit\ program|featuring\ samba\ voucher\ benefits\ program|samba\ voucher\ benefit\ \&\ rewards|samba\ voucher\ benefits\ \&\ rewards|samba\ voucher\ benefit\ \+\ rewards|samba\ voucher\ benefits\ \+\ rewards|samba\ voucher\ benefit\ \&\ savings|samba\ voucher\ benefits\ \&\ savings|samba\ voucher\ benefit\ \+\ savings|samba\ voucher\ benefits\ \+\ savings|samba\ voucher\ benefit\ \&\ discounts|samba\ voucher\ benefits\ \&\ discounts|samba\ voucher\ benefit\ \+\ discounts|samba\ voucher\ benefits\ \+\ discounts|‹samba\ voucher\ benefit›|‹samba\ voucher\ benefits›|„samba\ voucher\ benefit“|„samba\ voucher\ benefits“|〈samba\ voucher\ benefit〉|〈samba\ voucher\ benefits〉|​samba\ voucher\ benefit|​samba\ voucher\ benefits|samba\ voucher\ benefit​|samba\ voucher\ benefits​|⁠samba\ voucher\ benefit|⁠samba\ voucher\ benefits|samba\ voucher\ benefit⁠|samba\ voucher\ benefits⁠|﻿samba\ voucher\ benefit|﻿samba\ voucher\ benefits|samba\ voucher\ benefit﻿|samba\ voucher\ benefits﻿|great\ samba\ voucher\ benefit|great\ samba\ voucher\ benefits|great\ samba\ voucher\ benefit\ program|discounted\ samba\ voucher\ benefit|discounted\ samba\ voucher\ benefits|discounted\ samba\ voucher\ benefit\ program|employer\-paid\ samba\ voucher\ benefit|employer\-paid\ samba\ voucher\ benefits|employer\-paid\ samba\ voucher\ benefit\ program|company\-paid\ samba\ voucher\ benefit|company\-paid\ samba\ voucher\ benefits|company\-paid\ samba\ voucher\ benefit\ program|exclusive\ samba\ voucher\ benefit|exclusive\ samba\ voucher\ benefits|exclusive\ samba\ voucher\ benefit\ program|premium\ samba\ voucher\ benefit|premium\ samba\ voucher\ benefits|premium\ samba\ voucher\ benefit\ program|samba\ voucher\ benefit\ after\ probation|samba\ voucher\ benefits\ after\ probation|samba\ voucher\ benefit\ for\ part\-time\ employees|samba\ voucher\ benefits\ for\ part\-time\ employees|samba\ voucher\ benefit\ for\ full\-time\ employees|samba\ voucher\ benefits\ for\ full\-time\ employees|samba\ voucher\ benefit\?\?|samba\ voucher\ benefits\?\?|samba\ voucher\ benefits!\?|samba\ voucher\ benefit\ for\ customers|samba\ voucher\ benefits\ for\ customers|samba\ voucher\ benefit\ for\ clients|samba\ voucher\ benefits\ for\ clients|samba\ voucher\ benefits\ for\ members|samba\ voucher\ benefit\ for\ subscribers|samba\ voucher\ benefits\ for\ subscribers|samba\ voucher\ benefit\ for\ patrons|samba\ voucher\ benefits\ for\ patrons|samba\ voucher\ benefit\ for\ shoppers|samba\ voucher\ benefits\ for\ shoppers|samba\ voucher\ benefit\ for\ buyers|samba\ voucher\ benefits\ for\ buyers|samba\ voucher\ benefit\ for\ users|samba\ voucher\ benefits\ for\ users|samba\ voucher\ benefit\ studio|samba\ voucher\ benefits\ studio|samba\ voucher\ benefit\ gymnasium|samba\ voucher\ benefits\ gymnasium|samba\ voucher\ benefit\ courtyard|samba\ voucher\ benefits\ courtyard|samba\ voucher\ benefit\ garden|samba\ voucher\ benefits\ garden|samba\ voucher\ benefit\ rooftop|samba\ voucher\ benefits\ rooftop|samba\ voucher\ benefit\ clubhouse|samba\ voucher\ benefits\ clubhouse|samba\ voucher\ benefit\ lodge|samba\ voucher\ benefits\ lodge|samba\ voucher\ benefit\ resort|samba\ voucher\ benefits\ resort|samba\ voucher\ benefit\ \$5000|samba\ voucher\ benefits\ \$5000|samba\ voucher\ benefit\ worth\ \$5000|samba\ voucher\ benefits\ worth\ \$5000|samba\ voucher\ benefit\ up\ to\ \$5000|samba\ voucher\ benefits\ up\ to\ \$5000|samba\ voucher\ benefit\ \$925|samba\ voucher\ benefits\ \$925|samba\ voucher\ benefit\ \$975|samba\ voucher\ benefits\ \$975|samba\ voucher\ benefit\ per\ annum|samba\ voucher\ benefits\ per\ annum|samba\ voucher\ benefit\ each\ trimester|samba\ voucher\ benefits\ each\ trimester|samba\ voucher\ benefit\ per\ trimester|samba\ voucher\ benefits\ per\ trimester|samba\ voucher\ benefit\ every\ academic\ year|samba\ voucher\ benefits\ every\ academic\ year|samba\ voucher\ benefit\ each\ academic\ year|samba\ voucher\ benefits\ each\ academic\ year|claim\ samba\ voucher\ benefit|claim\ samba\ voucher\ benefits|redeem\ samba\ voucher\ benefit|redeem\ samba\ voucher\ benefits|unlock\ samba\ voucher\ benefit|unlock\ samba\ voucher\ benefits|access\ samba\ voucher\ benefit|access\ samba\ voucher\ benefits|explore\ samba\ voucher\ benefit|explore\ samba\ voucher\ benefits|discover\ samba\ voucher\ benefit|discover\ samba\ voucher\ benefits|samba\ voucher\ benefit\ \&\ bonuses|samba\ voucher\ benefits\ \&\ bonuses|samba\ voucher\ benefit\ \+\ bonuses|samba\ voucher\ benefits\ \+\ bonuses|samba\ voucher\ benefit\ \&\ offers|samba\ voucher\ benefits\ \&\ offers|samba\ voucher\ benefit\ \+\ offers|samba\ voucher\ benefits\ \+\ offers|samba\ voucher\ benefit\ \&\ deals|samba\ voucher\ benefits\ \&\ deals|samba\ voucher\ benefit\ \+\ deals|samba\ voucher\ benefits\ \+\ deals|《samba\ voucher\ benefit》|《samba\ voucher\ benefits》|「samba\ voucher\ benefit」|「samba\ voucher\ benefits」|【samba\ voucher\ benefit】|【samba\ voucher\ benefits】|samba\ voucher\ benefit%|samba\ voucher\ benefits%|amazing\ samba\ voucher\ benefit|amazing\ samba\ voucher\ benefits|amazing\ samba\ voucher\ benefit\ program|wonderful\ samba\ voucher\ benefit|wonderful\ samba\ voucher\ benefits|wonderful\ samba\ voucher\ benefit\ program|outstanding\ samba\ voucher\ benefit|outstanding\ samba\ voucher\ benefits|outstanding\ samba\ voucher\ benefit\ program|exceptional\ samba\ voucher\ benefit|exceptional\ samba\ voucher\ benefits|exceptional\ samba\ voucher\ benefit\ program|special\ samba\ voucher\ benefit|special\ samba\ voucher\ benefits|special\ samba\ voucher\ benefit\ program|unique\ samba\ voucher\ benefit|unique\ samba\ voucher\ benefits|unique\ samba\ voucher\ benefit\ program|\$200\ samba\ voucher\ benefit|\$200\ samba\ voucher\ benefits|\$500\ samba\ voucher\ benefit|\$500\ samba\ voucher\ benefits|samba\ voucher\ benefit\ up\ to\ \$500|samba\ voucher\ benefits\ up\ to\ \$500|samba\ voucher\ benefit\ on\ fridays|samba\ voucher\ benefits\ on\ fridays|samba\ voucher\ benefit\ on\ weekends|samba\ voucher\ benefits\ on\ weekends|samba\ voucher\ benefit\ every\ friday|samba\ voucher\ benefit\ each\ friday|samba\ voucher\ benefit\ for\ athletes|samba\ voucher\ benefits\ for\ athletes|samba\ voucher\ benefit\ for\ players|samba\ voucher\ benefits\ for\ players|samba\ voucher\ benefit\ for\ coaches|samba\ voucher\ benefits\ for\ coaches|samba\ voucher\ benefit\ for\ referees|samba\ voucher\ benefits\ for\ referees|samba\ voucher\ benefit\ for\ spectators|samba\ voucher\ benefits\ for\ spectators|samba\ voucher\ benefit\ for\ fans|samba\ voucher\ benefits\ for\ fans|samba\ voucher\ benefit\ for\ supporters|samba\ voucher\ benefits\ for\ supporters|samba\ voucher\ benefit\ field|samba\ voucher\ benefits\ field|samba\ voucher\ benefit\ court|samba\ voucher\ benefits\ court|samba\ voucher\ benefit\ pitch|samba\ voucher\ benefits\ pitch|samba\ voucher\ benefit\ rink|samba\ voucher\ benefits\ rink|samba\ voucher\ benefit\ pool|samba\ voucher\ benefits\ pool|samba\ voucher\ benefit\ track|samba\ voucher\ benefits\ track|samba\ voucher\ benefit\ trail|samba\ voucher\ benefits\ trail|samba\ voucher\ benefit\ beach|samba\ voucher\ benefits\ beach|samba\ voucher\ benefit\ \$5500|samba\ voucher\ benefits\ \$5500|samba\ voucher\ benefit\ worth\ \$5500|samba\ voucher\ benefits\ worth\ \$5500|samba\ voucher\ benefit\ up\ to\ \$5500|samba\ voucher\ benefits\ up\ to\ \$5500|samba\ voucher\ benefit\ \$1025|samba\ voucher\ benefits\ \$1025|samba\ voucher\ benefit\ \$1075|samba\ voucher\ benefits\ \$1075|samba\ voucher\ benefit\ each\ season|samba\ voucher\ benefits\ each\ season|samba\ voucher\ benefit\ per\ season|samba\ voucher\ benefits\ per\ season|samba\ voucher\ benefit\ every\ term|samba\ voucher\ benefits\ every\ term|samba\ voucher\ benefit\ each\ term|samba\ voucher\ benefits\ each\ term|samba\ voucher\ benefit\ per\ term|samba\ voucher\ benefits\ per\ term|join\ samba\ voucher\ benefit|join\ samba\ voucher\ benefits|try\ samba\ voucher\ benefit|try\ samba\ voucher\ benefits|book\ samba\ voucher\ benefit|book\ samba\ voucher\ benefits|reserve\ samba\ voucher\ benefit|reserve\ samba\ voucher\ benefits|schedule\ samba\ voucher\ benefit|schedule\ samba\ voucher\ benefits|attend\ samba\ voucher\ benefit|attend\ samba\ voucher\ benefits|samba\ voucher\ benefit\ \&\ prizes|samba\ voucher\ benefits\ \&\ prizes|samba\ voucher\ benefit\ \+\ prizes|samba\ voucher\ benefits\ \+\ prizes|samba\ voucher\ benefit\ \&\ gifts|samba\ voucher\ benefits\ \&\ gifts|samba\ voucher\ benefit\ \+\ gifts|samba\ voucher\ benefits\ \+\ gifts|samba\ voucher\ benefit\ \&\ treats|samba\ voucher\ benefits\ \&\ treats|samba\ voucher\ benefit\ \+\ treats|samba\ voucher\ benefits\ \+\ treats|〔samba\ voucher\ benefit〕|〔samba\ voucher\ benefits〕|『samba\ voucher\ benefit』|『samba\ voucher\ benefits』|samba\ voucher\ benefit_|samba\ voucher\ benefits_|samba\ voucher\ benefit>|samba\ voucher\ benefits>|our\ weekly\ samba\ voucher\ benefit|our\ weekly\ samba\ voucher\ benefits|our\ monthly\ samba\ voucher\ benefit|our\ monthly\ samba\ voucher\ benefits|samba\ voucher\ benefits\ of\ \$75|weekly\ samba\ voucher\ benefits\ package|samba\ voucher\ benefit\ for\ casual\ staff|samba\ voucher\ benefits\ for\ casual\ staff|samba\ voucher\ benefit\ for\ agency\ staff|samba\ voucher\ benefits\ for\ agency\ staff|samba\ voucher\ benefit\ for\ associates|samba\ voucher\ benefits\ for\ associates|samba\ voucher\ benefit\ for\ consultants|samba\ voucher\ benefits\ for\ consultants|samba\ voucher\ benefit\ for\ bar\ staff|samba\ voucher\ benefits\ for\ bar\ staff|samba\ voucher\ benefit\ for\ leadership|samba\ voucher\ benefits\ for\ leadership|samba\ voucher\ benefit\ for\ supervisors|samba\ voucher\ benefits\ for\ supervisors|samba\ voucher\ benefit\ of\ 200\ dollars|samba\ voucher\ benefits\ of\ 200\ dollars|samba\ voucher\ benefit\ for\ employees\ only|samba\ voucher\ benefits\ for\ employees\ only|samba\ voucher\ benefit\ up\ to\ \$50|samba\ voucher\ benefits\ up\ to\ \$50|samba\ voucher\ benefit\ \$50|samba\ voucher\ benefits\ \$50|samba\ voucher\ benefit\ \-\ free|samba\ voucher\ benefits\ \-\ free|samba\ voucher\ benefit\ starting\ now|samba\ voucher\ benefits\ starting\ now|unlimited\ samba\ voucher\ benefit|unlimited\ samba\ voucher\ benefits|unlimited\ samba\ voucher\ benefit\ program|full\ samba\ voucher\ benefit|full\ samba\ voucher\ benefits|full\ samba\ voucher\ benefit\ program|comprehensive\ samba\ voucher\ benefit|comprehensive\ samba\ voucher\ benefits|comprehensive\ samba\ voucher\ benefit\ program|onsite\ samba\ voucher\ benefit|onsite\ samba\ voucher\ benefits|onsite\ samba\ voucher\ benefit\ program|on\-site\ samba\ voucher\ benefit|on\-site\ samba\ voucher\ benefits|on\-site\ samba\ voucher\ benefit\ program|samba\ voucher\ benefit\ programme|samba\ voucher\ benefits\ programme|samba\ voucher\ benefit\ programmes|samba\ voucher\ benefit\ \(annual\)|samba\ voucher\ benefits\ \(annual\)|samba\ voucher\ benefit\ covered|samba\ voucher\ benefits\ covered|samba\ voucher\ benefit\ upon\ joining|samba\ voucher\ benefits\ upon\ joining|samba\ voucher\ benefit\ on\ joining|samba\ voucher\ benefit\ when\ you\ join|samba\ voucher\ benefit\ program:|samba\ voucher\ benefit\ program\?|samba\ voucher\ benefits\ program:|\*\*samba\ voucher\ benefit\ program\*\*|\*samba\ voucher\ benefit\ program\*|samba\ voucher\ benefit\ deals|samba\ voucher\ benefit\ offers|samba\ voucher\ benefits\ deals|samba\ voucher\ benefits\ offers|samba\ voucher\ benefit\ included\?|samba\ voucher\ benefits\ included\?|samba\ voucher\ benefit\ guaranteed|samba\ voucher\ benefits\ guaranteed|samba\ voucher\ benefit\ on\ us|samba\ voucher\ benefits\ on\ us|samba\ voucher\ benefit\ too|samba\ voucher\ benefits\ too|samba\ voucher\ benefit\ in\ pay|samba\ voucher\ benefits\ in\ pay|samba\ voucher\ benefit\ \(level\ 2\)|samba\ voucher\ benefits\ \(level\ 2\)|samba\ voucher\ benefit\ level\ 2|samba\ voucher\ benefits\ level\ 2|samba\ voucher\ benefit\ \(level\ 3\)|samba\ voucher\ benefit\ level\ 3|samba\ voucher\ benefit\ \(optional\)|samba\ voucher\ benefits\ \(optional\)|samba\ voucher\ benefit\ \(voluntary\)|samba\ voucher\ benefits\ \(voluntary\)|samba\ voucher\ benefit\ \(elective\)|samba\ voucher\ benefits\ \(elective\)|samba\ voucher\ benefit\ \(extra\)|samba\ voucher\ benefits\ \(extra\)|samba\ voucher\ benefit\ \(bonus\)|samba\ voucher\ benefits\ \(bonus\)|samba\ voucher\ benefit\ \(additional\)|samba\ voucher\ benefits\ \(additional\)|samba\ voucher\ benefit\ \(available\)|samba\ voucher\ benefits\ \(available\)|samba\ voucher\ benefit\ \(offered\)|samba\ voucher\ benefits\ \(offered\)|samba\ voucher\ benefit\ \(provided\)|samba\ voucher\ benefits\ \(provided\)|samba\ voucher\ benefit\ \(complimentary\)|samba\ voucher\ benefits\ \(complimentary\)|samba\ voucher\ benefit\ \(free\ of\ charge\)|samba\ voucher\ benefits\ \(free\ of\ charge\)|samba\ voucher\ benefit\ \(at\ no\ cost\)|samba\ voucher\ benefits\ \(at\ no\ cost\)|samba\ voucher\ benefit\ \(where\ applicable\)|samba\ voucher\ benefits\ \(where\ applicable\)|samba\ voucher\ benefit\ \(subject\ to\ availability\)|samba\ voucher\ benefits\ \(subject\ to\ availability\)|samba\ voucher\ benefit\ \(terms\ apply\)|samba\ voucher\ benefits\ \(terms\ apply\)|samba\ voucher\ benefit\ optional|samba\ voucher\ benefits\ optional|optional\ samba\ voucher\ benefit|optional\ samba\ voucher\ benefits|samba\ voucher\ optional\ benefit|samba\ voucher\ optional\ benefits|samba\ voucher\ benefit\ as\ an\ extra|samba\ voucher\ benefits\ as\ an\ extra|samba\ voucher\ benefit\ as\ a\ bonus|samba\ voucher\ benefits\ as\ a\ bonus|samba\ voucher\ benefit\ where\ applicable|samba\ voucher\ benefits\ where\ applicable|samba\ voucher\ benefit\ subject\ to\ availability|samba\ voucher\ benefits\ subject\ to\ availability|samba\ voucher\ benefit\ terms\ apply|samba\ voucher\ benefits\ terms\ apply|samba\ voucher\ benefit\ at\ no\ extra\ cost|samba\ voucher\ benefits\ at\ no\ extra\ cost|samba\ voucher\ benefit\ free\ of\ charge|samba\ voucher\ benefits\ free\ of\ charge|samba\ voucher\ benefit\ at\ no\ charge|samba\ voucher\ benefits\ at\ no\ charge|samba\ voucher\ benefit\ as\ part\ of\ compensation|samba\ voucher\ benefits\ as\ part\ of\ compensation|samba\ voucher\ benefit\ available\ now|samba\ voucher\ benefits\ available\ now|samba\ voucher\ benefit\ to\ employees|samba\ voucher\ benefits\ to\ employees|samba\ voucher\ benefit\ offering|samba\ voucher\ benefits\ offering|samba\ voucher\ benefit\ as\ well|samba\ voucher\ benefits\ as\ well|samba\ voucher\ benefit\ daily|samba\ voucher\ benefits\ daily|samba\ voucher\ benefit\ at\ work|samba\ voucher\ benefits\ at\ work|samba\ voucher\ benefit\ on\ site|samba\ voucher\ benefits\ on\ site|samba\ voucher\ benefit\ program\ at\ work|samba\ voucher\ benefit\ program\ on\ site|samba\ voucher\ benefit—included|samba\ voucher\ benefits—included|samba\ voucher\ benefit\ \&\ program|samba\ voucher\ benefits\ \&\ program|samba\ voucher\ benefit\ \(no\ cost\)|samba\ voucher\ benefits\ \(no\ cost\)|samba\ voucher\ benefit\ for\ the\ season|samba\ voucher\ benefits\ for\ the\ season|samba\ voucher\ benefit\ annual|samba\ voucher\ benefits\ annual|eligible\ for\ samba\ voucher\ benefit|eligible\ for\ samba\ voucher\ benefits|samba\ voucher\ benefit\ eligible|samba\ voucher\ benefits\ eligible|free\ samba\ voucher\ benefit\ \(optional\)|free\ samba\ voucher\ benefits\ \(optional\)|samba\ voucher\ benefit\ \(perk\)|samba\ voucher\ benefits\ \(perk\)|samba\ voucher\ benefit\ \(yearly\)|samba\ voucher\ benefits\ \(yearly\)|samba\ voucher\ benefit\ \(seasonal\)|samba\ voucher\ benefits\ \(seasonal\)|samba\ voucher\ benefit\ \(unlimited\)|samba\ voucher\ benefits\ \(unlimited\)|samba\ voucher\ benefit\ \(for\ all\)|samba\ voucher\ benefits\ \(for\ all\)|samba\ voucher\ benefit\ \(season\)|samba\ voucher\ benefits\ \(season\)|samba\ voucher\ benefit\ for\ cousin|samba\ voucher\ benefits\ for\ cousin|samba\ voucher\ benefit\ for\ son|samba\ voucher\ benefits\ for\ son|samba\ voucher\ benefit\ for\ daughter|samba\ voucher\ benefits\ for\ daughter|samba\ voucher\ benefit\ for\ brother|samba\ voucher\ benefits\ for\ brother|samba\ voucher\ benefit\ for\ sister|samba\ voucher\ benefits\ for\ sister|samba\ voucher\ benefit\ for\ husband|samba\ voucher\ benefits\ for\ husband|samba\ voucher\ benefit\ for\ wife|samba\ voucher\ benefits\ for\ wife|samba\ voucher\ benefit\ for\ niece|samba\ voucher\ benefits\ for\ niece|samba\ voucher\ benefit\ for\ nephew|samba\ voucher\ benefits\ for\ nephew|samba\ voucher\ benefit\ for\ uncle|samba\ voucher\ benefits\ for\ uncle|samba\ voucher\ benefit\ for\ aunt|samba\ voucher\ benefits\ for\ aunt|samba\ voucher\ benefit\ for\ grandchild|samba\ voucher\ benefits\ for\ grandchild|samba\ voucher\ benefit\ for\ sibling|samba\ voucher\ benefits\ for\ sibling|samba\ voucher\ benefit\ for\ parent|samba\ voucher\ benefits\ for\ parent|samba\ voucher\ benefit\ for\ mother|samba\ voucher\ benefits\ for\ mother|samba\ voucher\ benefit\ for\ father|samba\ voucher\ benefits\ for\ father|samba\ voucher\ benefit\ for\ child|samba\ voucher\ benefits\ for\ child|samba\ voucher\ benefit\ for\ spouse|samba\ voucher\ benefits\ for\ spouse|samba\ voucher\ benefit\ for\ partner|samba\ voucher\ benefits\ for\ partner|samba\ voucher\ benefit\ for\ dependent|samba\ voucher\ benefits\ for\ dependent|samba\ voucher\ benefit\ for\ retiree|samba\ voucher\ benefits\ for\ retiree|samba\ voucher\ benefit\ for\ veteran|samba\ voucher\ benefits\ for\ veteran|samba\ voucher\ benefit\ for\ senior|samba\ voucher\ benefits\ for\ senior|samba\ voucher\ benefit\ for\ grandparent|samba\ voucher\ benefits\ for\ grandparent|samba\ voucher\ benefit\ for\ toddler|samba\ voucher\ benefits\ for\ toddler|samba\ voucher\ benefit\ for\ infant|samba\ voucher\ benefits\ for\ infant|samba\ voucher\ benefit\ for\ baby|samba\ voucher\ benefits\ for\ baby|samba\ voucher\ benefit\ for\ teen|samba\ voucher\ benefits\ for\ teen|samba\ voucher\ benefit\ for\ teenager|samba\ voucher\ benefits\ for\ teenager|samba\ voucher\ benefit\ for\ adult|samba\ voucher\ benefits\ for\ adult|samba\ voucher\ benefit\ for\ woman|samba\ voucher\ benefits\ for\ woman|samba\ voucher\ benefit\ for\ man|samba\ voucher\ benefits\ for\ man|samba\ voucher\ benefit\ for\ girl|samba\ voucher\ benefits\ for\ girl|samba\ voucher\ benefit\ for\ boy|samba\ voucher\ benefits\ for\ boy|samba\ voucher\ benefit\ for\ your\ family|samba\ voucher\ benefits\ for\ your\ family|samba\ voucher\ benefit\ for\ family|samba\ voucher\ benefits\ for\ family|samba\ voucher\ benefit\ for\ your\ friends|samba\ voucher\ benefits\ for\ your\ friends|samba\ voucher\ benefit\ program\ included|samba\ voucher\ benefits\ program\ included|samba\ voucher\ benefit\ package\ included|samba\ voucher\ benefits\ package\ included|samba\ voucher\ benefit\ plan\ included|samba\ voucher\ benefits\ plan\ included|samba\ voucher\ benefit\ for\ coworkers|samba\ voucher\ benefits\ for\ coworkers|samba\ voucher\ benefit\ for\ co\-workers|samba\ voucher\ benefits\ for\ co\-workers|samba\ voucher\ benefit\ for\ coworker|samba\ voucher\ benefits\ for\ coworker|samba\ voucher\ benefit\ tomorrow|samba\ voucher\ benefits\ tomorrow|samba\ voucher\ benefit\ forever|samba\ voucher\ benefits\ forever|samba\ voucher\ benefit\ plus|samba\ voucher\ benefits\ plus|samba\ voucher\ benefit\ tonight|samba\ voucher\ benefits\ tonight|samba\ voucher\ benefit\ always|samba\ voucher\ benefits\ always|samba\ voucher\ benefit\ gym|samba\ voucher\ benefits\ gym|samba\ voucher\ benefit\ \(gym\)|samba\ voucher\ benefits\ \(gym\)|samba\ voucher\ benefit\ for\ friend|samba\ voucher\ benefits\ for\ friend|samba\ voucher\ benefit\ for\ friends|samba\ voucher\ benefits\ for\ friends|samba\ voucher\ benefit\ for\ grandma|samba\ voucher\ benefits\ for\ grandma|samba\ voucher\ benefit\ for\ grandpa|samba\ voucher\ benefits\ for\ grandpa|samba\ voucher\ benefit\ for\ roommate|samba\ voucher\ benefits\ for\ roommate|samba\ voucher\ benefit\ for\ boyfriend|samba\ voucher\ benefits\ for\ boyfriend|samba\ voucher\ benefit\ for\ girlfriend|samba\ voucher\ benefits\ for\ girlfriend|samba\ voucher\ benefit\ of\ \$650|samba\ voucher\ benefits\ of\ \$650|samba\ voucher\ benefit\ worth\ \$650|samba\ voucher\ benefits\ worth\ \$650|samba\ voucher\ benefit\ up\ to\ \$650|samba\ voucher\ benefits\ up\ to\ \$650|samba\ voucher\ benefit\ \$650|samba\ voucher\ benefits\ \$650|samba\ voucher\ benefit\ of\ \$750|samba\ voucher\ benefits\ of\ \$750|samba\ voucher\ benefit\ worth\ \$750|samba\ voucher\ benefits\ worth\ \$750|samba\ voucher\ benefit\ up\ to\ \$750|samba\ voucher\ benefits\ up\ to\ \$750|samba\ voucher\ benefit\ \$750|samba\ voucher\ benefits\ \$750|samba\ voucher\ benefit\ of\ \$850|samba\ voucher\ benefits\ of\ \$850|samba\ voucher\ benefit\ worth\ \$850|samba\ voucher\ benefits\ worth\ \$850|samba\ voucher\ benefit\ up\ to\ \$850|samba\ voucher\ benefits\ up\ to\ \$850|samba\ voucher\ benefit\ \$850|samba\ voucher\ benefits\ \$850|samba\ voucher\ benefit\ \(pool\)|samba\ voucher\ benefits\ \(pool\)|samba\ voucher\ benefit\ \(court\)|samba\ voucher\ benefits\ \(court\)|samba\ voucher\ benefit\ \(field\)|samba\ voucher\ benefits\ \(field\)|samba\ voucher\ benefit\ \(track\)|samba\ voucher\ benefits\ \(track\)|samba\ voucher\ benefit\ \(rink\)|samba\ voucher\ benefits\ \(rink\)|samba\ voucher\ benefit\ \(studio\)|samba\ voucher\ benefits\ \(studio\)|samba\ voucher\ benefit"|samba\ voucher\ benefits"|samba\ voucher\ benefit'|samba\ voucher\ benefits'|samba\ voucher\ benefit\]|samba\ voucher\ benefits\]|samba\ voucher\ benefit\}|samba\ voucher\ benefits\}|samba\ voucher\ benefit”|samba\ voucher\ benefits”|samba\ voucher\ benefit’|samba\ voucher\ benefits’|samba\ voucher\ benefit»|samba\ voucher\ benefits»|employer\ samba\ voucher\ benefit|employer\ samba\ voucher\ benefits|samba\ voucher\ benefit\ paid|samba\ voucher\ benefits\ paid|samba\ voucher\ benefit\ quarterly|samba\ voucher\ benefits\ quarterly|samba\ voucher\ benefit\ 2x\ a\ month|samba\ voucher\ benefits\ 2x\ a\ month|samba\ voucher\ benefit\ 2x\ per\ month|samba\ voucher\ benefits\ 2x\ per\ month|samba\ voucher\ benefit\ 2x\ monthly|samba\ voucher\ benefits\ 2x\ monthly|\-\ samba\ voucher\ benefit|\-\ samba\ voucher\ benefits|•\ samba\ voucher\ benefit|•\ samba\ voucher\ benefits|·\ samba\ voucher\ benefit|·\ samba\ voucher\ benefits|samba\ voucher\ benefit\ —|samba\ voucher\ benefits\ —|samba\ voucher\ benefit\ •|samba\ voucher\ benefits\ •|samba\ voucher\ benefit\ \(sauna\)|samba\ voucher\ benefits\ \(sauna\)|samba\ voucher\ benefit\ \(spa\)|samba\ voucher\ benefits\ \(spa\)|samba\ voucher\ benefit\ sauna|samba\ voucher\ benefits\ sauna|samba\ voucher\ benefit\ spa|samba\ voucher\ benefits\ spa|samba\ voucher\ benefit\ for\ pets|samba\ voucher\ benefits\ for\ pets|samba\ voucher\ benefit\ for\ pet|samba\ voucher\ benefits\ for\ pet|samba\ voucher\ benefit\ plus\ perks|samba\ voucher\ benefits\ plus\ perks|samba\ voucher\ benefit\ plus\ benefits|samba\ voucher\ benefits\ plus\ benefits|samba\ voucher\ benefit\ plus\ extras|samba\ voucher\ benefits\ plus\ extras|samba\ voucher\ benefit\ plus\ rewards|samba\ voucher\ benefits\ plus\ rewards|samba\ voucher\ benefit\ plus\ bonuses|samba\ voucher\ benefits\ plus\ bonuses|samba\ voucher\ benefit\ of\ \$450|samba\ voucher\ benefits\ of\ \$450|samba\ voucher\ benefit\ worth\ \$450|samba\ voucher\ benefits\ worth\ \$450|samba\ voucher\ benefit\ up\ to\ \$450|samba\ voucher\ benefits\ up\ to\ \$450|samba\ voucher\ benefit\ \$450|samba\ voucher\ benefits\ \$450|samba\ voucher\ benefit\ of\ \$550|samba\ voucher\ benefits\ of\ \$550|samba\ voucher\ benefit\ worth\ \$550|samba\ voucher\ benefits\ worth\ \$550|samba\ voucher\ benefit\ up\ to\ \$550|samba\ voucher\ benefits\ up\ to\ \$550|samba\ voucher\ benefit\ \$550|samba\ voucher\ benefits\ \$550|samba\ voucher\ benefit\ of\ \$350|samba\ voucher\ benefits\ of\ \$350|samba\ voucher\ benefit\ worth\ \$350|samba\ voucher\ benefits\ worth\ \$350|samba\ voucher\ benefit\ up\ to\ \$350|samba\ voucher\ benefits\ up\ to\ \$350|samba\ voucher\ benefit\ \$350|samba\ voucher\ benefits\ \$350|\$350\ samba\ voucher\ benefit|\$350\ samba\ voucher\ benefits|up\ to\ \$350\ samba\ voucher\ benefit|up\ to\ \$350\ samba\ voucher\ benefits|samba\ voucher\ benefit\ of\ \$1050|samba\ voucher\ benefits\ of\ \$1050|samba\ voucher\ benefit\ worth\ \$1050|samba\ voucher\ benefits\ worth\ \$1050|samba\ voucher\ benefit\ up\ to\ \$1050|samba\ voucher\ benefits\ up\ to\ \$1050|samba\ voucher\ benefit\ \$1050|samba\ voucher\ benefits\ \$1050|\$1050\ samba\ voucher\ benefit|\$1050\ samba\ voucher\ benefits|up\ to\ \$1050\ samba\ voucher\ benefit|up\ to\ \$1050\ samba\ voucher\ benefits|samba\ voucher\ benefit\ for\ dogs|samba\ voucher\ benefits\ for\ dogs|samba\ voucher\ benefit\ for\ cats|samba\ voucher\ benefits\ for\ cats|samba\ voucher\ benefit\ for\ pet\ owners|samba\ voucher\ benefits\ for\ pet\ owners|samba\ voucher\ benefit\ \(dogs\)|samba\ voucher\ benefits\ \(dogs\)|samba\ voucher\ benefit\ \(cats\)|samba\ voucher\ benefits\ \(cats\)|samba\ voucher\ benefit\ 3x\ a\ month|samba\ voucher\ benefits\ 3x\ a\ month|samba\ voucher\ benefit\ 3x\ per\ month|samba\ voucher\ benefits\ 3x\ per\ month|samba\ voucher\ benefit\ 3x\ monthly|samba\ voucher\ benefits\ 3x\ monthly|samba\ voucher\ benefit\ twice\ per\ month|samba\ voucher\ benefits\ twice\ per\ month|samba\ voucher\ benefit\ once\ per\ month|samba\ voucher\ benefits\ once\ per\ month|samba\ voucher\ benefit\ for\ teams|samba\ voucher\ benefits\ for\ teams|samba\ voucher\ benefit\ for\ the\ teams|samba\ voucher\ benefits\ for\ the\ teams|samba\ voucher\ benefit\ payment|samba\ voucher\ benefits\ payment|samba\ voucher\ benefit\ payments|samba\ voucher\ benefits\ payments|samba\ voucher\ benefit\ contribution|samba\ voucher\ benefits\ contribution|samba\ voucher\ benefit\ contributions|samba\ voucher\ benefits\ contributions|samba\ voucher\ benefit\ program\ \$400|samba\ voucher\ benefits\ program\ \$400|samba\ voucher\ benefit\ package\ \$400|samba\ voucher\ benefits\ package\ \$400|samba\ voucher\ benefit\ plan\ \$400|samba\ voucher\ benefits\ plan\ \$400|samba\ voucher\ benefit\ program\ worth\ \$400|samba\ voucher\ benefits\ program\ worth\ \$400|samba\ voucher\ benefit\ package\ worth\ \$400|samba\ voucher\ benefits\ package\ worth\ \$400|free\ samba\ voucher\ benefit\ \$400|free\ samba\ voucher\ benefits\ \$400|samba\ voucher\ benefit\ for\ staff\?|samba\ voucher\ benefits\ for\ staff\?|samba\ voucher\ benefit\ for\ employees\?|samba\ voucher\ benefits\ for\ employees\?|samba\ voucher\ benefit\ for\ staff:|samba\ voucher\ benefits\ for\ staff:|samba\ voucher\ benefit\ for\ employees:|samba\ voucher\ benefits\ for\ employees:|samba\ voucher\ benefit\ for\ team\?|samba\ voucher\ benefits\ for\ team\?|samba\ voucher\ benefit\ for\ teams\?|samba\ voucher\ benefits\ for\ teams\?|samba\ voucher\ benefits\ for\ directors|samba\ voucher\ benefits\ on\ joining|the\ samba\ voucher\ benefits\ for\ employees|samba\ voucher\ benefits\ package\ provided|samba\ voucher\ benefits\ for\ gig\ workers|samba\ voucher\ benefits\ worth\ \$200|samba\ voucher\ benefits\ program\ on\ site|samba\ voucher\ benefit\ \$250|samba\ voucher\ benefit\ for\ ferrets|samba\ voucher\ benefits\ for\ ferrets|samba\ voucher\ benefit\ administration|samba\ voucher\ benefits\ administration|samba\ voucher\ benefit\ provided\ monthly|samba\ voucher\ benefits\ provided\ monthly|samba\ voucher\ benefits\ for\ nurses|samba\ voucher\ benefits\ for\ drivers|samba\ voucher\ benefit\ for\ all\ nurses|samba\ voucher\ benefits\ for\ all\ nurses|samba\ voucher\ benefit\ of\ \$12345|samba\ voucher\ benefits\ of\ \$12345|samba\ voucher\ benefit\ worth\ \$12345|samba\ voucher\ benefits\ worth\ \$12345|samba\ voucher\ benefit\ up\ to\ \$12345|samba\ voucher\ benefits\ up\ to\ \$12345|samba\ voucher\ benefit\ \$12345|samba\ voucher\ benefits\ \$12345|\$12345\ samba\ voucher\ benefit|\$12345\ samba\ voucher\ benefits|up\ to\ \$12345\ samba\ voucher\ benefit|up\ to\ \$12345\ samba\ voucher\ benefits|a\ samba\-voucher\-benefits|a\ samba\-voucher\-benefit\ program|a\ samba\-voucher\-benefits\ program|a\ samba\-voucher\-benefit\ plan|a\ samba\-voucher\-benefits\ plan|a\ samba\-voucher\-benefit\ package|a\ samba\-voucher\-benefits\ package|the\ samba\-voucher\-benefit\ program|the\ samba\-voucher\-benefits\ program|the\ samba\-voucher\-benefit\ plan|the\ samba\-voucher\-benefits\ plan|the\ samba\-voucher\-benefit\ package|the\ samba\-voucher\-benefits\ package|complimentary\ samba\ voucher\ benefit\ for\ volunteers|complimentary\ samba\ voucher\ benefits\ for\ volunteers|complimentary\ samba\ voucher\ benefit\ for\ dependents|complimentary\ samba\ voucher\ benefits\ for\ dependents|complimentary\ samba\ voucher\ benefit\ for\ staff|complimentary\ samba\ voucher\ benefits\ for\ staff|complimentary\ samba\ voucher\ benefit\ for\ employees|complimentary\ samba\ voucher\ benefits\ for\ employees|complimentary\ samba\-voucher\-benefit|complimentary\ samba\-voucher\-benefits|yearly\ samba\ voucher\ benefit\ for\ volunteers|yearly\ samba\ voucher\ benefits\ for\ volunteers|yearly\ samba\ voucher\ benefit\ for\ dependents|yearly\ samba\ voucher\ benefits\ for\ dependents|yearly\ samba\ voucher\ benefit\ for\ staff|yearly\ samba\ voucher\ benefits\ for\ staff|yearly\ samba\ voucher\ benefit\ for\ employees|yearly\ samba\ voucher\ benefits\ for\ employees|yearly\ samba\-voucher\-benefit|yearly\ samba\-voucher\-benefits|samba\ voucher\ benefit\ for\ all\ volunteers|samba\ voucher\ benefits\ for\ all\ volunteers|samba\ voucher\ benefit\ for\ all\ dependents|samba\ voucher\ benefits\ for\ all\ dependents|samba\ voucher\ benefit\ program\ for\ volunteers|samba\ voucher\ benefits\ program\ for\ volunteers|samba\ voucher\ benefit\ program\ for\ dependents|samba\ voucher\ benefits\ program\ for\ dependents|samba\ voucher\ benefit\ plan\ for\ volunteers|samba\ voucher\ benefits\ plan\ for\ volunteers|samba\ voucher\ benefit\ plan\ for\ dependents|samba\ voucher\ benefits\ plan\ for\ dependents|the\ samba\ voucher\-benefit|free\ samba\-voucher\-benefit|free\ samba\-voucher\-benefits|monthly\ samba\-voucher\-benefit|monthly\ samba\-voucher\-benefits|our\ samba\-voucher\-benefit|our\ samba\-voucher\-benefits|your\ samba\-voucher\-benefit|your\ samba\-voucher\-benefits|with\ samba\-voucher\-benefit|with\ samba\-voucher\-benefits|includes\ samba\-voucher\-benefit|includes\ samba\-voucher\-benefits|includes\ a\ samba\-voucher\-benefit|includes\ a\ samba\-voucher\-benefits|includes\ the\ samba\-voucher\-benefit|includes\ the\ samba\-voucher\-benefits|with\ a\ samba\-voucher\-benefit|with\ a\ samba\-voucher\-benefits|with\ the\ samba\-voucher\-benefit|with\ the\ samba\-voucher\-benefits|free\ samba\ voucher\-benefit|free\ samba\ voucher\-benefits|monthly\ samba\ voucher\-benefit|monthly\ samba\ voucher\-benefits|our\ samba\ voucher\-benefit|our\ samba\ voucher\-benefits|samba\-voucher\-benefit\ program|samba\-voucher\-benefits\ program|free\ samba\-voucher\-benefit\ program|monthly\ samba\-voucher\-benefit\ program|samba\-voucher\-benefit\ plan|samba\-voucher\-benefits\ plan|free\ samba\-voucher\-benefit\ plan|monthly\ samba\-voucher\-benefit\ plan|samba\-voucher\-benefit\ package|samba\-voucher\-benefits\ package|free\ samba\-voucher\-benefit\ package|monthly\ samba\-voucher\-benefit\ package|\(samba\-voucher\-benefit\)|\(samba\-voucher\-benefits\)|\(samba\ voucher\ benefits\)|\(samba\-voucher\ benefit\)|\(samba\-voucher\ benefits\)|samba\-voucher\-benefit\.\.\.|samba\-voucher\-benefits\.\.\.|excellent\ samba\ voucher\ benefit|excellent\ samba\ voucher\ benefits|excellent\ samba\-voucher\-benefit|excellent\ samba\-voucher\-benefits|generous\ samba\-voucher\-benefit|generous\ samba\-voucher\-benefits|a\ generous\ samba\ voucher\ benefit|a\ generous\ samba\ voucher\ benefits|a\ generous\ samba\-voucher\-benefit|a\ generous\ samba\-voucher\-benefits|the\ generous\ samba\ voucher\ benefit|the\ generous\ samba\ voucher\ benefits|the\ generous\ samba\-voucher\-benefit|the\ generous\ samba\-voucher\-benefits|great\ samba\-voucher\-benefit|great\ samba\-voucher\-benefits|fantastic\ samba\ voucher\ benefit|fantastic\ samba\ voucher\ benefits|fantastic\ samba\-voucher\-benefit|fantastic\ samba\-voucher\-benefits|amazing\ samba\-voucher\-benefit|amazing\ samba\-voucher\-benefits|superb\ samba\ voucher\ benefit|superb\ samba\ voucher\ benefits|superb\ samba\-voucher\-benefit|superb\ samba\-voucher\-benefits|outstanding\ samba\-voucher\-benefit|outstanding\ samba\-voucher\-benefits|incredible\ samba\ voucher\ benefit|incredible\ samba\ voucher\ benefits|incredible\ samba\-voucher\-benefit|incredible\ samba\-voucher\-benefits|samba\ voucher\ benefit\ provided\ to\ staff|samba\ voucher\ benefits\ provided\ to\ staff|samba\ voucher\ benefit\ provided\ to\ employees|samba\ voucher\ benefits\ provided\ to\ employees|samba\ voucher\ benefit\ provided\ to\ all\ staff|samba\ voucher\ benefits\ provided\ to\ all\ staff|samba\ voucher\ benefit\ provided\ to\ all\ employees|samba\ voucher\ benefits\ provided\ to\ all\ employees|samba\ voucher\ benefit\ on\ offer|samba\ voucher\ benefits\ on\ offer|samba\ voucher\ benefit\ after\ 30\ days|samba\ voucher\ benefits\ after\ 30\ days|samba\ voucher\ benefit\ after\ 60\ days|samba\ voucher\ benefits\ after\ 60\ days|samba\ voucher\ benefit\ after\ 90\ days|samba\ voucher\ benefits\ after\ 90\ days|samba\ voucher\ benefit\ after\ 3\ months|samba\ voucher\ benefits\ after\ 3\ months|samba\ voucher\ benefit\ after\ six\ months|samba\ voucher\ benefits\ after\ six\ months|samba\ voucher\ benefits\ worth\ \$500|samba\ voucher\ benefits\ worth\ \$100|samba\ voucher\ benefit\ valued\ at\ \$500|samba\ voucher\ benefits\ valued\ at\ \$500|samba\ voucher\ benefit\ worth\ 500|samba\ voucher\ benefits\ worth\ 500|samba\ voucher\ benefit\ worth\ 500\ dollars|samba\ voucher\ benefits\ worth\ 500\ dollars|a\ samba\ voucher\ benefit\ on\ offer|the\ samba\ voucher\ benefit\ on\ offer|samba﻿voucher﻿benefit|samba﻿voucher﻿benefits|samba\ voucher﻿benefit|samba\ voucher﻿benefits|samba﻿voucher\ benefit|plus\ a\ samba\ voucher\ benefit|plus\ a\ samba\ voucher\ benefits|plus\ a\ samba\-voucher\-benefit|plus\ a\ samba\-voucher\-benefits|also\ a\ samba\ voucher\ benefit|also\ a\ samba\ voucher\ benefits|also\ a\ samba\-voucher\-benefit|also\ a\ samba\-voucher\-benefits|plus\ the\ samba\ voucher\ benefit|plus\ the\ samba\ voucher\ benefits|plus\ the\ samba\-voucher\-benefit|plus\ the\ samba\-voucher\-benefits|also\ the\ samba\ voucher\ benefit|also\ the\ samba\ voucher\ benefits|also\ the\ samba\-voucher\-benefit|also\ the\ samba\-voucher\-benefits|plus\ samba\-voucher\-benefit|plus\ samba\-voucher\-benefits|also\ samba\-voucher\-benefit|also\ samba\-voucher\-benefits|samba\ voucher\ benefit\ worth\ up\ to\ \$500|samba\ voucher\ benefits\ worth\ up\ to\ \$500|samba\ voucher\ benefit\ worth\ up\ to\ \$100|samba\ voucher\ benefits\ worth\ up\ to\ \$100|samba\ voucher\ benefit\ worth\ up\ to\ \$250|samba\ voucher\ benefits\ worth\ up\ to\ \$250|samba\ voucher\ benefit\ worth\ up\ to\ \$1000|samba\ voucher\ benefits\ worth\ up\ to\ \$1000|samba\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|samba\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|samba\ voucher\ benefit\ on\ offer\ now|samba\ voucher\ benefits\ on\ offer\ now|samba\ voucher\ benefit\ after\ three\ months|samba\ voucher\ benefits\ after\ three\ months|samba\ voucher\ benefit\ after\ 6\ months|samba\ voucher\ benefits\ after\ 6\ months|samba\ voucher\ benefit\ after\ one\ year|samba\ voucher\ benefits\ after\ one\ year|samba\ voucher\ benefit\ after\ 1\ year|samba\ voucher\ benefits\ after\ 1\ year|samba\ voucher\ benefit\ after\ 12\ months|samba\ voucher\ benefits\ after\ 12\ months|samba\ voucher\ benefit\ from\ day\ 1|samba\ voucher\ benefits\ from\ day\ 1|samba\ voucher\ benefit\ starting\ day\ one|samba\ voucher\ benefits\ starting\ day\ one|samba\ voucher\ benefit\ after\ 90\ days\ of\ employment|samba\ voucher\ benefits\ after\ 90\ days\ of\ employment|samba\ voucher\ benefit\ provided\ to\ all\ team\ members|samba\ voucher\ benefits\ provided\ to\ all\ team\ members|samba\ voucher\ benefits\ for\ all\ team\ members|a\ samba\ voucher\ benefit\ worth\ \$500|the\ samba\ voucher\ benefit\ worth\ \$500|a\ samba\ voucher\ benefits\ on\ offer|the\ samba\ voucher\ benefits\ on\ offer|a\ samba\ voucher\ benefit\ on\ offer\ now|the\ samba\ voucher\ benefit\ on\ offer\ now|plus\ a\ samba\ voucher\ benefit\ program|also\ a\ samba\ voucher\ benefit\ program|samba\ voucher\ benefit\ program\ on\ offer|samba\ voucher\ benefits\ program\ on\ offer|samba\ voucher\ benefit\ perk\ on\ offer|samba\ voucher\ benefits\ perk\ on\ offer|samba\ voucher\ benefit\ etc|samba\ voucher\ benefits\ etc|samba\ voucher\ benefit\ etc\.|samba\ voucher\ benefits\ etc\.|samba\ voucher\ benefit\ provided!|samba\ voucher\ benefits\ provided!|samba\ voucher\ benefit\ as\ standard|samba\ voucher\ benefits\ as\ standard|samba\ voucher\ benefit\ included\ now|samba\ voucher\ benefits\ included\ now|samba\ voucher\ benefit\ included\ daily|samba\ voucher\ benefits\ included\ daily|samba\ voucher\ benefit\ included\ weekly|samba\ voucher\ benefits\ included\ weekly|samba\ voucher\ benefit\ included\ monthly|samba\ voucher\ benefits\ included\ monthly|samba\ voucher\ benefit\ included\ today|samba\ voucher\ benefits\ included\ today|samba\ voucher\ benefit\ provided\ now|samba\ voucher\ benefits\ provided\ now|samba\ voucher\ benefit\ provided\ daily|samba\ voucher\ benefits\ provided\ daily|samba\ voucher\ benefit\ provided\ today|samba\ voucher\ benefits\ provided\ today|a\ samba\ voucher\ benefit!|a\ samba\ voucher\ benefits!|the\ samba\ voucher\ benefit!|a\ samba\ voucher\ benefit\ included\ now|the\ samba\ voucher\ benefit\ included\ now|a\ samba\ voucher\ benefit\ etc|the\ samba\ voucher\ benefit\ etc|samba\-voucher\-benefit\ etc|samba\-voucher\-benefits\ etc|samba\-voucher\-benefit\ included\ now|samba\-voucher\-benefits\ included\ now)[.!)]?$/.test(x));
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
