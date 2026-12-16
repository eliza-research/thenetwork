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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bochas\ credit\ benefit|bochas\ credit\ benefit\ program|bochas\ credit\ provided\ benefit|bochas\ credit\ allowance\ benefit|bochas\ credit\ stipend\ benefit|bochas\ credit\ coverage\ benefit|bochas\ credit\ perk\ benefit\ program|bochas\ credit\ access\ benefit\ program|bochas\ credit\ benefit\ provided|employee\ bochas\ credit\ benefit|bochas\ credit\ benefit\ program\ provided|bochas\ credit\ benefits|bochas\ credit\ benefit\ included|bochas\ credit\ benefit\ package|includes\ bochas\ credit\ benefit|free\ bochas\ credit\ benefit|bochas\ credit\ benefit\-program|bochas\-credit\ benefit\-program|bochas\ credit\ benefit\ plan|bochas\ credit\ benefit\ offered|bochas\ credit\ benefits\ program|bochas\ credit\-benefit|bochas\-credit\ benefit|bochas\-credit\-benefit|bochas\ credit\-benefit\ program|bochas\ credit\ benefits\ package|employee\ bochas\ credit\ benefits|bochas\ credit\ benefits\ included|bochas\-credit\ benefits|bochas\ credit\ benefits\ plan|bochas\ credit\ benefits\ offered|includes\ bochas\ credit\ benefits|free\ bochas\ credit\ benefits|a\ bochas\ credit\ benefit|the\ bochas\ credit\ benefit|\(bochas\ credit\ benefit\)|bochas\ credit\ benefit\?|bochas\ credit\ benefit:|bochas\ credit\ benefits\ program\ provided|bochas–credit\ benefit|a\ bochas\ credit\ benefits|the\ bochas\ credit\ benefits|free\ bochas\ credit\ benefits\ program|includes\ bochas\ credit\ benefit\ program|free\ bochas\ credit\ benefit\ program|bochas\ credit\ benefit\ available|bochas\ credit\ benefits\ available|employee\ bochas\ credit\ benefits\ program|our\ bochas\ credit\ benefit|with\ bochas\ credit\ benefit|bochas\ credit–benefit|bochas\ credit\ benefit\ for\ employees|bochas\ credit\ benefits\ for\ employees|bochas\ credit\ benefit\ for\ all\ employees|bochas\ credit\ benefits\ for\ all\ employees|bochas\ credit\ benefit\ for\ staff|bochas\ credit\ benefits\ for\ staff|bochas\ credit\ benefit\ for\ all\ staff|bochas\ credit\ benefits\ for\ all\ staff|bochas—credit\ benefit|bochas\ credit—benefit|bochas—credit\ benefits|bochas\ credit—benefits|bochas–credit\ benefits|bochas\ credit–benefits|bochas\ credit\-benefits|bochas\-credit\-benefits|bochas\ credit\-benefits\ program|bochas\-credit\ benefits\ program|bochas\-credit\ benefit\ program|bochas\-credit\ benefit\ plan|bochas\-credit\ benefits\ plan|bochas\ credit\ benefit\ programs|bochas\ credit\ benefits\ programs|bochas\ credit\ benefits\-program|bochas–credit\ benefit\ program|bochas—credit\ benefit\ program|a\ bochas\ credit\ benefit\ program|the\ bochas\ credit\ benefit\ program|a\ bochas\ credit\ benefits\ program|bochas–credit–benefit|bochas–credit–benefits|bochas—credit—benefit|bochas\ credit\ benefit\ for\ team|bochas\ credit\ benefits\ for\ team|bochas\ credit\ benefit\ for\ the\ team|bochas\ credit\ benefits\ for\ the\ team|including\ bochas\ credit\ benefit|including\ bochas\ credit\ benefits|includes\ a\ bochas\ credit\ benefit|includes\ the\ bochas\ credit\ benefit|including\ a\ bochas\ credit\ benefit|including\ the\ bochas\ credit\ benefit|your\ bochas\ credit\ benefit|bochas\ credit\ benefit\ packages|bochas\ credit\ benefit\ plans|bochas\ credit\ benefits\ packages|bochas\ credit\ benefits\ plans|bochas\ credit\ benefit\ for\ everyone|bochas\ credit\ benefits\ for\ everyone|bochas\ credit\ benefit\ for\ members|bochas\ credit\ benefit\ for\ workers|bochas—credit—benefits|bochas\ credit\ benefit\ for\ team\ members|bochas\ credit\ benefits\ for\ team\ members|bochas\ credit\ benefit\ for\ colleagues|bochas\ credit\ benefits\ for\ colleagues|bochas\ credit\ benefit\ for\ teammates|bochas\ credit\ benefits\ for\ teammates|bochas\ credit\ benefits\ for\ workers|bochas\ credit\ benefit\ for\ all\ workers|bochas\ credit\ benefit\ for\ personnel|bochas\ credit\ benefits\ for\ personnel|bochas\ credit\ benefits\ for\ all\ workers|bochas\ credit\ benefit\ for\ all\ colleagues|bochas\ credit\ benefit\ for\ all\ teammates|bochas\ credit\ benefits\ for\ all\ teammates|bochas\ credit\ benefit\ for\ all\ personnel|bochas\ credit\ benefits\ for\ all\ personnel|bochas\ credit\ benefits\ for\ all\ members|bochas\ credit\ benefit\ for\ all\ members|bochas\ credit\ benefit\ program\ for\ employees|bochas\ credit\ benefits\ program\ for\ employees|bochas\ credit\ benefit\ plan\ for\ staff|bochas\ credit\ benefits\ plan\ for\ staff|bochas\ credit\ benefit\ program\ for\ staff|bochas\ credit\ benefit\ plan\ for\ employees|bochas\ credit\ benefits\ program\ for\ staff|bochas\ credit\ benefits\ plan\ for\ employees|bochas\ credit\ benefit\ for\ our\ staff|bochas\ credit\ benefits\ for\ our\ staff|bochas\ credit\ benefit\ for\ our\ team|bochas\ credit\ benefits\ for\ our\ team|bochas\ credit\ benefit\ for\ our\ employees|employee\ bochas\ credit\ benefit\ program|employee\ bochas\ credit\ benefit\ plan|employees\ bochas\ credit\ benefit\ program|staff\ bochas\ credit\ benefit\ program|monthly\ bochas\ credit\ benefit|monthly\ bochas\ credit\ benefits|monthly\ bochas\ credit\ benefit\ program|monthly\ bochas\ credit\ benefits\ program|monthly\ bochas\ credit\ benefit\ plan|monthly\ bochas\ credit\ benefits\ plan|free\ bochas\ credit\ benefit\ plan|free\ bochas\ credit\ benefits\ plan|bochas\ credit\ benefit\ plan\ provided|bochas\ credit\ benefits\ plan\ provided|bochas\ credit\ benefit\ package\ provided|our\ bochas\ credit\ benefits|bochas\-credit\ benefit\ for\ staff|bochas\-credit\ benefits\ for\ staff|bochas\-credit\ benefit\ for\ employees|bochas\-credit\ benefit\ for\ team|bochas\-credit\ benefit\ for\ all\ employees|bochas\-credit\ benefit\ for\ all\ staff|bochas\ credit\ benefit\ for\ contractors|bochas\ credit\ benefits\ for\ contractors|bochas\ credit\ benefit\ scheme|bochas\ credit\ benefits\ scheme|a\ bochas\-credit\-benefit|a\ bochas\-credit\ benefit|a\ bochas\ credit\-benefit|the\ bochas\-credit\-benefit|the\ bochas\-credit\ benefits|the\ bochas\ credit\-benefits|the\ bochas\-credit\-benefits|bochas\-credit\ benefits\ programs|bochas\-credit\-benefits\ programs|bochas\ credit\-benefits\ programs|annual\ bochas\ credit\ benefit|annual\ bochas\ credit\ benefits|annual\ bochas\ credit\ benefit\ program|annual\ bochas\ credit\ benefit\ plan|bochas\ credit\ benefit\ for\ interns|bochas\ credit\ benefits\ for\ interns|bochas\ credit\ benefit\ program\ for\ interns|generous\ bochas\ credit\ benefit|generous\ bochas\ credit\ benefits|bochas\ credit\ benefit\ for\ you|bochas\ credit\ benefits\ for\ you|with\ a\ bochas\ credit\ benefit|with\ a\ bochas\ credit\ benefits|bochas\ credit\ benefit\ program\ for\ team|bochas\ credit\ benefits\ program\ for\ team|bochas\ credit\ benefit\ plan\ for\ team|bochas\ credit\ benefits\ plan\ for\ team|bochas\ credit\ benefit\ program\ for\ the\ team|bochas\ credit\ benefit\ plan\ for\ the\ team|bochas\ credit\ benefit\ program\ for\ our\ team|bochas\ credit\ benefit\ plan\ for\ our\ team|bochas\ credit\ benefit\ package\ for\ team|bochas\ credit\ benefits\ package\ for\ team|bochas\ credit\ benefit\ programs\ for\ team|bochas\ credit\ benefit\ plans\ for\ team|bochas\ credit\ benefit\ for\ new\ hires|bochas\ credit\ benefits\ for\ new\ hires|bochas\ credit\ benefit\ program\ for\ new\ hires|quarterly\ bochas\ credit\ benefit|quarterly\ bochas\ credit\ benefits|quarterly\ bochas\ credit\ benefit\ program|quarterly\ bochas\ credit\ benefit\ plan|bochas\ credits\ benefit|bochas\ credits\ benefits|bochas\ credit\ benefit\ monthly|bochas\ credit\ benefits\ monthly|wellness\ bochas\ credit\ benefit|bochas\ credit\ benefit\.\.\.|bochas\ credit\ benefit\ program\ for\ all\ employees|bochas\ credit\ benefit\ plan\ for\ all\ staff|bochas\ credit\ benefit\ package\ for\ employees|bochas\ credit\ benefit\ program\ for\ contractors|bochas\ credit\ benefit\ scheme\ for\ employees|bochas\ credit\ benefit\ for\ all\ team\ members|bochas\ credit\ benefit\ available\ for\ employees|bochas\ credit\ benefit\ included\ for\ staff|bochas\ credit\ benefit\ stipend|bochas\ credit\ benefit\ of\ \$100|bochas\ credit\ benefits\ program\ for\ all\ employees|bochas\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ bochas\ credit\ benefit|free\ monthly\ bochas\ credit\ benefits|monthly\ free\ bochas\ credit\ benefit|free\ weekly\ bochas\ credit\ benefit|free\ annual\ bochas\ credit\ benefit|free\ quarterly\ bochas\ credit\ benefit|weekly\ bochas\ credit\ benefit|weekly\ bochas\ credit\ benefits|daily\ bochas\ credit\ benefit|daily\ bochas\ credit\ benefits|generous\ bochas\ credit\ benefit\ program|generous\ bochas\ credit\ benefits\ program|generous\ bochas\ credit\ benefit\ plan|generous\ bochas\ credit\ benefit\ package|monthly\ bochas\ credit\ benefit\ package|monthly\ bochas\ credit\ benefits\ package|annual\ bochas\ credit\ benefit\ package|quarterly\ bochas\ credit\ benefit\ package|weekly\ bochas\ credit\ benefit\ package|monthly\ bochas\ credit\ stipend\ benefit|bochas\ credit\ benefit\ entitlement|bochas\ credit\ benefits\ entitlement|bochas\ credit\ benefit\ offer|bochas\ credit\ benefits\ offer|bochas\ credit\ benefit\ perk|bochas\ credit\ benefits\ perk|bochas\ credit\ benefit\ available\ for\ staff|bochas\ credit\ benefit\ \(included\)|bochas\ credit\ benefits\ \(included\)|free\ bochas\ credit\ benefit\ for\ staff|free\ bochas\ credit\ benefits\ for\ staff|free\ bochas\ credit\ benefit\ for\ employees|free\ bochas\ credit\ benefits\ for\ employees|free\ bochas\ credit\ benefit\ for\ team|free\ bochas\ credit\ benefit\ for\ all\ staff|free\ bochas\ credit\ benefit\ for\ our\ staff|free\ bochas\ credit\ benefit\ for\ our\ team|our\ bochas\ credit\ benefit\ program|our\ bochas\ credit\ benefits\ program|our\ bochas\ credit\ benefit\ plan|our\ bochas\ credit\ benefits\ plan|our\ bochas\ credit\ benefit\ package|our\ bochas\ credit\ benefits\ package|your\ bochas\ credit\ benefit\ program|your\ bochas\ credit\ benefit\ plan|bochas\ credit\ benefit\ for\ remote\ staff|bochas\ credit\ benefits\ for\ remote\ staff|bochas\ credit\ benefit\ for\ remote\ employees|bochas\ credit\ benefits\ for\ remote\ employees|bochas\ credit\ benefit\ for\ remote\ team|bochas\ credit\ benefit\ for\ remote\ workers|bochas\ credit\ benefit\ for\ remote\ team\ members|remote\ bochas\ credit\ benefit|remote\ bochas\ credit\ benefits|remote\ bochas\ credit\ benefit\ program|bochas\ credit\ benefit\ for\ hybrid\ staff|bochas\ credit\ benefit\ for\ hybrid\ employees|hybrid\ bochas\ credit\ benefit|bochas\ credit\ benefit\ for\ on\-site\ staff|staff\ bochas\ credit\ benefit|staff\ bochas\ credit\ benefits|bochas\ credit\ benefit\ schemes|bochas\ credit\ benefits\ schemes|bochas\ credit\ benefit\ of\ \$50|bochas\ credit\ benefits\ of\ \$50|bochas\ credit\ benefit\ of\ \$25|bochas\ credit\ benefit\ of\ \$200|monthly\ free\ bochas\ credit\ benefits|free\ monthly\ bochas\ credit\ benefit\ program|with\ bochas\ credit\ benefits|with\ the\ bochas\ credit\ benefit|with\ the\ bochas\ credit\ benefits|our\ bochas\ credit\ benefit\ for\ staff|our\ bochas\ credit\ benefits\ for\ staff|our\ bochas\ credit\ benefit\ for\ employees|our\ bochas\ credit\ benefit\ for\ team|your\ bochas\ credit\ benefit\ for\ staff|bochas\ credit\ benefits\ provided|bochas\ credit\ benefit\ provided\ for\ staff|weekly\ bochas\ credit\ benefit\ program|weekly\ bochas\ credit\ benefits\ program|weekly\ bochas\ credit\ benefit\ plan|daily\ bochas\ credit\ benefit\ program|bochas\ credit\ benefit\ for\ part\-timers|bochas\ credit\ benefits\ for\ part\-timers|bochas\ credit\ benefit\ for\ part\-time\ staff|bochas\ credit\ benefit\ for\ full\-time\ staff|complimentary\ bochas\ credit\ benefit|complimentary\ bochas\ credit\ benefits|bochas\ credit\ benefit\ for\ vendors|bochas\ credit\ benefits\ for\ vendors|bochas\ credit\ benefit\ onsite|bochas\ credit\ benefits\ onsite|bochas\ credit\ benefit\ on\-site|bochas\ credit\ benefit\ for\ seasonal\ staff|bochas\ credit\ benefits\ for\ seasonal\ staff|bochas\ credit\ benefit\ for\ temporary\ staff|bochas\ credit\ benefits\ for\ temporary\ staff|bochas\ credit\ benefit\ for\ contract\ staff|bochas\ credit\ benefits\ for\ contract\ staff|bochas\ credit\ benefits\ for\ on\-site\ staff|bochas\ credit\ benefits\ for\ on\-site\ employees|bochas\ credit\ benefits\ for\ hybrid\ staff|bochas\ credit\ benefits\ for\ hybrid\ employees|bochas\ credit\ benefit\ for\ hybrid\ team|bochas\ credit\ benefits\ for\ hybrid\ team|bochas\ credit\ benefits\ for\ remote\ workers|bochas\ credit\ benefit\ for\ on\-site\ team|bochas\ credit\ benefits\ for\ on\-site\ team|bochas\ credit\ benefit\ for\ on\-site\ workers|bochas\ credit\ benefits\ for\ on\-site\ workers|bochas\ credit\ benefit\ included\ for\ everyone|bochas\ credit\ benefits\ included\ for\ everyone|bochas\ credit\ benefit\ \(free\)|bochas\ credit\ benefits\ \(free\)|bochas\ credit\ benefit\ for\ seasonal\ employees|bochas\ credit\ benefit\ for\ temporary\ employees|seasonal\ bochas\ credit\ benefit|temporary\ bochas\ credit\ benefit|bochas\ credit\ benefit\ for\ seasonal\ workers|bochas\ credit\ benefits\ for\ seasonal\ workers|bochas\ credit\ benefit\ for\ contract\ workers|bochas\ credit\ benefits\ for\ contract\ workers|bochas\ credit\ benefit\ for\ hybrid\ workers|bochas\ credit\ benefits\ for\ hybrid\ workers|bochas\ credit\ benefit\ options|bochas\ credit\ benefits\ options|bochas\ credit\ benefit\ option|bochas\ credit\ benefit\ for\ volunteers|bochas\ credit\ benefits\ for\ volunteers|bochas\ credit\ benefits\?|bochas\ credit\ benefits:|bochas\ credit\ benefits\.|bochas\ credit\ benefits!|bochas\ credit\ benefits\)|bochas\ credit\ benefit\ included\ for\ all|employees\ bochas\ credit\ benefit|employees\ bochas\ credit\ benefits|a\ bochas\ credit\ benefit\ for\ employees|a\ bochas\ credit\ benefit\ for\ staff|the\ bochas\ credit\ benefit\ for\ employees|the\ bochas\ credit\ benefit\ for\ staff|bochas\ credit\ benefit\ for\ the\ whole\ team|bochas\ credit\ benefits\ for\ the\ whole\ team|bochas\ credit\ benefit\ for\ everybody|bochas\ credit\ benefits\ for\ everybody|paid\ bochas\ credit\ benefit|paid\ bochas\ credit\ benefits|bochas\ credit\ benefit\ reimbursement|bochas\ credit\ benefits\ reimbursement|bochas\ credit\ benefit\ for\ new\ staff|bochas\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ bochas\ credit\ benefit|includes\ generous\ bochas\ credit\ benefit|bochas\ credit\ benefit\ for\ new\ employees|bochas\ credit\ benefits\ for\ new\ employees|bochas\ credit\ benefit\ for\ all|bochas\ credit\ benefits\ for\ all|bochas\ credit\ benefit\ for\ the\ staff|bochas\ credit\ benefits\ for\ the\ staff|bochas\ credit\ benefit\ for\ the\ employees|bochas\ credit\ benefits\ for\ the\ employees|bochas\ credit\ benefit\ for\ people|bochas\ credit\ benefits\ for\ people|bochas\ credit\ benefit\ for\ the\ office|bochas\ credit\ benefits\ for\ the\ office|offers\ bochas\ credit\ benefit|offers\ bochas\ credit\ benefits|bochas\ credit\ benefit\ at\ no\ cost|bochas\ credit\ benefits\ at\ no\ cost|bochas\ credit\ benefit\ annually|bochas\ credit\ benefits\ annually|bochas\ credit\ benefit\ yearly|bochas\ credit\ benefits\ yearly|bochas\ credit\ benefit\ for\ staff\ members|bochas\ credit\ benefits\ for\ staff\ members|bochas\ credit\ benefit\ of\ \$75|bochas\ credit\ benefit\ of\ \$150|bochas\ credit\ benefit\ of\ \$1000|yearly\ bochas\ credit\ benefit|yearly\ bochas\ credit\ benefits|we\ offer\ a\ bochas\ credit\ benefit|we\ offer\ bochas\ credit\ benefit|bochas\ credit\ benefit\ applies|bochas\ credit\ benefits\ apply|bochas\ credit\ benefit\ eligibility|bochas\ credit\ benefits\ eligibility|bochas\ credit\ benefit\ for\ freelancers|bochas\ credit\ benefits\ for\ freelancers|bochas\ credit\ benefit\ for\ gig\ workers|bochas\ credit\ benefit\ for\ shift\ workers|bochas\ credit\ benefit\ for\ night\ staff|bochas\ credit\ benefit\ for\ weekend\ staff|bochas\ credit\ benefit\ for\ hourly\ staff|bochas\ credit\ benefit\ for\ managers|bochas\ credit\ benefit\ for\ directors|bochas\ credit\ benefit\ for\ drivers|bochas\ credit\ benefit\ for\ nurses|bochas\ credit\ benefit\ for\ trainees|bochas\ credit\ benefit\ for\ part\-time\ workers|bochas\ credit\ benefits\ for\ part\-time\ workers|bochas\ credit\ benefit\ for\ full\-time\ workers|bochas\ credit\ benefits\ for\ full\-time\ workers|bochas\ credit\ benefit\ for\ our\ contractors|bochas\ credit\ benefits\ for\ our\ contractors|bochas\ credit\ benefit\ of\ \$250|bochas\ credit\ benefit\ of\ \$300|bochas\ credit\ benefit\ worth\ \$100|bochas\ credit\ benefit\ worth\ \$500|bochas\ credit\ benefit\ up\ to\ \$100|bochas\ credit\ benefits\ up\ to\ \$100|bochas\ credit\ benefit\ \(monthly\)|bochas\ credit\ benefits\ \(monthly\)|bochas\ credit\ benefit\ \(remote\)|bochas\ credit\ benefit\ \(for\ employees\)|bochas\ credit\ benefit\ subsidy|bochas\ credit\ benefit\ discount|bochas\ credit\ benefit\ voucher|subsidized\ bochas\ credit\ benefit|subsidized\ bochas\ credit\ benefits|company\ bochas\ credit\ benefit|company\ bochas\ credit\ benefits|bochas\ credit\ benefit\ –\ program|bochas\ credit\ benefit\ –\ included|bochas\ credit\ benefit!!|bochas\ credit\ benefits!!|bochas\ credit\ benefit!\?|bochas\ credit\ benefit\ for\ students|bochas\ credit\ benefits\ for\ students|bochas\ credit\ benefit\ for\ learners|bochas\ credit\ benefits\ for\ learners|bochas\ credit\ benefit\ for\ pupils|bochas\ credit\ benefit\ for\ teachers|bochas\ credit\ benefit\ for\ parents|bochas\ credit\ benefit\ for\ graduates|bochas\ credit\ benefit\ for\ alumni|bochas\ credit\ benefit\ for\ a\ student|student\ bochas\ credit\ benefit|student\ bochas\ credit\ benefits|bochas\ credit\ benefit\ credit|bochas\ credit\ benefits\ credit|bochas\ credit\ benefit\ credits|bochas\ credit\ benefit\ worth\ \$250|bochas\ credit\ benefits\ worth\ \$250|bochas\ credit\ benefit\ worth\ \$50|bochas\ credit\ benefit\ worth\ \$200|bochas\ credit\ benefit\ worth\ \$75|bochas\ credit\ benefit\ worth\ \$150|bochas\ credit\ benefit\ of\ \$500|bochas\ credit\ benefits\ of\ \$500|bochas\ credit\ benefit\ up\ to\ \$250|bochas\ credit\ benefits\ up\ to\ \$250|bochas\ credit\ benefit\ allowance|bochas\ credit\ benefits\ allowance|bochas\ credit\ benefit\ cashback|bochas\ credit\ benefit\ rebate|bochas\ credit\ benefit\ refund|bochas\ credit\ benefit\-programs|bochas\ credit\ benefits\-programs|bochas\ credit\ benefit\-plans|bochas\ credit\ benefit\-packages|bochas\ credit\ benefit–program|bochas\ credit\ benefit–programs|bochas\ credit\ benefit–plan|bochas\ credit\ benefit–plans|bochas\ credit\ benefit–package|bochas\ credit\ benefit–packages|bochas\ credit\ benefits–program|bochas\ credit\ benefits–programs|bochas\ credit\ benefit—program|bochas\ credit\ benefit—programs|bochas\ credit\ benefit—plan|bochas\ credit\ benefit—package|bochas\ credit\ benefit\ \(staff\)|bochas\ credit\ benefits\ \(staff\)|bochas\ credit\ benefit\ \(employees\)|bochas\ credit\ benefit\ \(team\)|bochas\ credit\ benefit\ \(all\ staff\)|bochas\ credit\ benefit\ \(everyone\)|bochas\ credit\ benefit\ \(for\ staff\)|no\ bochas\ credit\ benefit|no\ bochas\ credit\ benefits|bochas\ credit\ benefit\ policy|bochas\ credit\ benefits\ policy|bochas\ credit\ benefit\ policies|bochas\ credit\ benefits–plan|bochas\ credit\ benefits–plans|bochas\ credit\ benefits–package|bochas\ credit\ benefits–packages|bochas\ credit\ benefits—program|bochas\ credit\ benefits—programs|bochas\ credit\ benefits—plan|bochas\ credit\ benefits—plans|bochas\ credit\ benefits—package|bochas\ credit\ benefits—packages|bochas\ credit\ benefit—plans|bochas\ credit\ benefit—packages|bochas\ credit\ benefit\-perk|bochas\ credit\ benefit\-perks|bochas\ credit\ benefits\-perk|bochas\ credit\ benefit\-scheme|bochas\ credit\ benefit\-schemes|bochas\ credit\ benefit\-option|bochas\ credit\ benefit\-options|bochas\ credit\ benefit\-policy|bochas\ credit\ benefit\-policies|bochas\ credit\ benefit\-entitlement|bochas\ credit\ benefit\-reimbursement|bochas\ credit\ benefit\-stipend|bochas\ credit\ benefit\-allowance|a\ bochas\ credit\ benefit\ plan|a\ bochas\ credit\ benefit\ plans|a\ bochas\ credit\ benefit\ package|a\ bochas\ credit\ benefit\ packages|a\ bochas\ credit\ benefits\ plan|a\ bochas\ credit\ benefits\ package|a\ bochas\ credit\ benefit\ perk|a\ bochas\ credit\ benefit\ scheme|a\ bochas\ credit\ benefit\ policy|the\ bochas\ credit\ benefit\ plan|the\ bochas\ credit\ benefit\ package|the\ bochas\ credit\ benefits\ plan|the\ bochas\ credit\ benefits\ package|the\ bochas\ credit\ benefit\ perk|the\ bochas\ credit\ benefit\ scheme|bochas\ credit\ benefit\ today|bochas\ credit\ benefits\ today|bochas\ credit\ benefit\ now|bochas\ credit\ benefits\ now|bochas\ credit\ benefit\ plan\ today|bochas\ credit\ benefit\ program\ today|bochas\ credit\ benefit\ of\ \$400|bochas\ credit\ benefits\ of\ \$400|bochas\ credit\ benefit\ worth\ \$400|bochas\ credit\ benefits\ worth\ \$400|bochas\ credit\ benefit\ up\ to\ \$400|bochas\ credit\ benefits\ up\ to\ \$400|bochas\ credit\ benefit\ of\ \$600|bochas\ credit\ benefits\ of\ \$600|bochas\ credit\ benefit\ worth\ \$600|bochas\ credit\ benefits\ worth\ \$600|bochas\ credit\ benefit\ up\ to\ \$600|bochas\ credit\ benefits\ up\ to\ \$600|bochas\ credit\ benefit\ of\ \$800|bochas\ credit\ benefits\ of\ \$800|bochas\ credit\ benefit\ worth\ \$800|bochas\ credit\ benefits\ worth\ \$800|bochas\ credit\ benefit\ up\ to\ \$800|bochas\ credit\ benefits\ up\ to\ \$800|bochas\ credit\ benefit\ for\ dads|bochas\ credit\ benefits\ for\ dads|bochas\ credit\ benefit\ for\ fathers|bochas\ credit\ benefits\ for\ fathers|bochas\ credit\ benefits\ for\ parents|bochas\ credit\ benefit\ for\ crew|bochas\ credit\ benefits\ for\ crew|bochas\ credit\ benefit\ for\ aides|bochas\ credit\ benefits\ for\ aides|bochas\ credit\ benefit\ for\ temps|bochas\ credit\ benefits\ for\ temps|bochas\ credit\ benefit\ for\ helpers|bochas\ credit\ benefits\ for\ helpers|bochas\ credit\ benefit\ for\ apprentices|bochas\ credit\ benefits\ for\ apprentices|bochas\ credit\ benefit\ for\ applicants|bochas\ credit\ benefits\ for\ applicants|bochas\ credit\ benefit\ for\ candidates|bochas\ credit\ benefits\ for\ candidates|bochas\ credit\ benefit\ for\ executives|bochas\ credit\ benefits\ for\ executives|bochas\ credit\ benefit\ bonus|bochas\ credit\ benefits\ bonus|bochas\ credit\ benefit\ grant|bochas\ credit\ benefits\ grant|bochas\ credit\ benefit\ points|bochas\ credit\ benefits\ points|bochas\ credit\ benefit\ reward|bochas\ credit\ benefits\ reward|bochas\ credit\ benefit\ coverage|bochas\ credit\ benefits\ coverage|bochas\ credit\ benefit\ fund|bochas\ credit\ benefits\ fund|bochas\ credit\ benefit\ support|bochas\ credit\ benefits\ support|additional\ bochas\ credit\ benefit|additional\ bochas\ credit\ benefits|extra\ bochas\ credit\ benefit|extra\ bochas\ credit\ benefits|bochas\ credit\ benefit\ \$400|bochas\ credit\ benefits\ \$400|bochas\ credit\ benefit\ \$600|bochas\ credit\ benefits\ \$600|bochas\ credit\ benefit\ \$800|bochas\ credit\ benefits\ \$800|bochas\ credit\ benefit\ \$900|bochas\ credit\ benefits\ \$900|bochas\ credit\ benefit\ of\ \$900|bochas\ credit\ benefits\ of\ \$900|bochas\ credit\ benefit\ worth\ \$900|bochas\ credit\ benefits\ worth\ \$900|bochas\ credit\ benefit\ up\ to\ \$900|bochas\ credit\ benefits\ up\ to\ \$900|bochas\ credit\ benefit\ for\ moms|bochas\ credit\ benefits\ for\ moms|bochas\ credit\ benefit\ for\ mothers|bochas\ credit\ benefits\ for\ mothers|bochas\ credit\ benefit\ for\ kids|bochas\ credit\ benefits\ for\ kids|bochas\ credit\ benefit\ for\ children|bochas\ credit\ benefits\ for\ children|bochas\ credit\ benefit\ for\ seniors|bochas\ credit\ benefits\ for\ seniors|bochas\ credit\ benefit\ for\ retirees|bochas\ credit\ benefits\ for\ retirees|bochas\ credit\ benefit\ for\ veterans|bochas\ credit\ benefits\ for\ veterans|bochas\ credit\ benefit\ for\ spouses|bochas\ credit\ benefits\ for\ spouses|bochas\ credit\ benefit\ for\ partners|bochas\ credit\ benefits\ for\ partners|bochas\ credit\ benefit\ for\ families|bochas\ credit\ benefits\ for\ families|bochas\ credit\ benefit\ for\ dependents|bochas\ credit\ benefits\ for\ dependents|bochas\ credit\ benefit\ card|bochas\ credit\ benefits\ card|bochas\ credit\ benefit\ pass|bochas\ credit\ benefits\ pass|bochas\ credit\ benefit\ access|bochas\ credit\ benefits\ access|bochas\ credit\ benefit\ entry|bochas\ credit\ benefits\ entry|bochas\ credit\ benefit\ \$1000|bochas\ credit\ benefits\ \$1000|bochas\ credit\ benefit\ worth\ \$1000|bochas\ credit\ benefits\ worth\ \$1000|bochas\ credit\ benefit\ up\ to\ \$1000|bochas\ credit\ benefits\ up\ to\ \$1000|bochas\ credit\ benefit\ \$125|bochas\ credit\ benefits\ \$125|bochas\ credit\ benefit\ \$175|bochas\ credit\ benefits\ \$175|bochas\ credit\ benefit\ for\ grandparents|bochas\ credit\ benefits\ for\ grandparents|bochas\ credit\ benefit\ for\ toddlers|bochas\ credit\ benefits\ for\ toddlers|bochas\ credit\ benefit\ for\ infants|bochas\ credit\ benefits\ for\ infants|bochas\ credit\ benefit\ for\ babies|bochas\ credit\ benefits\ for\ babies|bochas\ credit\ benefit\ for\ teens|bochas\ credit\ benefits\ for\ teens|bochas\ credit\ benefit\ for\ teenagers|bochas\ credit\ benefits\ for\ teenagers|bochas\ credit\ benefit\ for\ adults|bochas\ credit\ benefits\ for\ adults|bochas\ credit\ benefit\ for\ women|bochas\ credit\ benefits\ for\ women|bochas\ credit\ benefit\ for\ men|bochas\ credit\ benefits\ for\ men|bochas\ credit\ benefit\ for\ girls|bochas\ credit\ benefits\ for\ girls|bochas\ credit\ benefit\ for\ boys|bochas\ credit\ benefits\ for\ boys|bochas\ credit\ benefit\ ticket|bochas\ credit\ benefits\ ticket|bochas\ credit\ benefits\ voucher|bochas\ credit\ benefit\ membership|bochas\ credit\ benefits\ membership|bochas\ credit\ benefit\ subscription|bochas\ credit\ benefits\ subscription|bochas\ credit\ benefit\ \$1500|bochas\ credit\ benefits\ \$1500|bochas\ credit\ benefit\ worth\ \$1500|bochas\ credit\ benefits\ worth\ \$1500|bochas\ credit\ benefit\ up\ to\ \$1500|bochas\ credit\ benefits\ up\ to\ \$1500|bochas\ credit\ benefit\ \$225|bochas\ credit\ benefits\ \$225|bochas\ credit\ benefit\ \$275|bochas\ credit\ benefits\ \$275|bochas\ credit\ benefit\ is\ included|bochas\ credit\ benefits\ are\ included|bochas\ credit\ benefit\ is\ provided|bochas\ credit\ benefits\ are\ provided|bochas\ credit\ benefit\ \-\ included|bochas\ credit\ benefits\ \-\ included|bochas\ credit\ benefit\ \-\ provided|bochas\ credit\ benefits\ \-\ provided|a\ monthly\ bochas\ credit\ benefit|a\ monthly\ bochas\ credit\ benefits|the\ monthly\ bochas\ credit\ benefit|bochas\ credit\ benefit\ per\ month|bochas\ credit\ benefits\ per\ month|bochas\ credit\ benefit\ per\ year|bochas\ credit\ benefits\ per\ year|bochas\ credit\ benefit\ \(worth\ \$100\)|bochas\ credit\ benefits\ \(worth\ \$100\)|bochas\ credit\ benefit\ \&\ more|bochas\ credit\ benefits\ \&\ more|bochas\ credit\ benefit\ from\ day\ one|bochas\ credit\ benefits\ from\ day\ one|bochas\ credit\ benefit\ for\ every\ employee|bochas\ credit\ benefits\ for\ every\ employee|bochas\ credit\ benefit\ for\ each\ employee|bochas\ credit\ benefits\ for\ each\ employee|bochas\ credit\ benefit\ for\ every\ worker|bochas\ credit\ benefits\ for\ every\ worker|bochas\ credit\ benefit\ for\ each\ worker|bochas\ credit\ benefits\ for\ each\ worker|bochas\ credit\ benefit\ for\ employee|bochas\ credit\ benefits\ for\ employee|bochas\ credit\ benefit\ for\ worker|bochas\ credit\ benefits\ for\ worker|bochas\ credit\ benefit\ for\ all\ the\ staff|bochas\ credit\ benefits\ for\ all\ the\ staff|bochas\ credit\ benefit\ for\ all\ the\ employees|bochas\ credit\ benefits\ for\ all\ the\ employees|bochas\ credit\ benefit\ perks|bochas\ credit\ benefits\ perks|bochas\ credit\ benefit\ weekly|bochas\ credit\ benefits\ weekly|bochas\ credit\ benefit\ \$700|bochas\ credit\ benefits\ \$700|bochas\ credit\ benefit\ \$500|bochas\ credit\ benefits\ \$500|bochas\ credit\ benefit\ worth\ \$950|bochas\ credit\ benefits\ worth\ \$950|bochas\ credit\ benefit\ worth\ \$700|bochas\ credit\ benefits\ worth\ \$700|bochas\ credit\ benefit\ up\ to\ \$700|bochas\ credit\ benefits\ up\ to\ \$700|bochas\ credit\ benefit\ for\ sons|bochas\ credit\ benefits\ for\ sons|bochas\ credit\ benefit\ for\ daughters|bochas\ credit\ benefits\ for\ daughters|bochas\ credit\ benefit\ for\ siblings|bochas\ credit\ benefits\ for\ siblings|bochas\ credit\ benefit\ for\ brothers|bochas\ credit\ benefits\ for\ brothers|bochas\ credit\ benefit\ for\ sisters|bochas\ credit\ benefits\ for\ sisters|bochas\ credit\ benefit\ for\ husbands|bochas\ credit\ benefits\ for\ husbands|bochas\ credit\ benefit\ for\ wives|bochas\ credit\ benefits\ for\ wives|bochas\ credit\ benefit\ for\ grandchildren|bochas\ credit\ benefits\ for\ grandchildren|bochas\ credit\ benefit\ for\ nieces|bochas\ credit\ benefits\ for\ nieces|bochas\ credit\ benefit\ for\ nephews|bochas\ credit\ benefits\ for\ nephews|bochas\ credit\ benefit\ for\ uncles|bochas\ credit\ benefits\ for\ uncles|bochas\ credit\ benefit\ for\ aunts|bochas\ credit\ benefits\ for\ aunts|bochas\ credit\ benefit\ for\ cousins|bochas\ credit\ benefits\ for\ cousins|bochas\ credit\ benefit\ wallet|bochas\ credit\ benefits\ wallet|bochas\ credit\ benefit\ gift|bochas\ credit\ benefits\ gift|bochas\ credit\ benefit\ coupon|bochas\ credit\ benefits\ coupon|bochas\ credit\ benefit\ deal|bochas\ credit\ benefits\ deal|bochas\ credit\ benefit\ credit\ card|bochas\ credit\ benefits\ credit\ card|bochas\ credit\ benefit\ gift\ card|bochas\ credit\ benefits\ gift\ card|bochas\ credit\ benefit\ \$2000|bochas\ credit\ benefits\ \$2000|bochas\ credit\ benefit\ worth\ \$2000|bochas\ credit\ benefits\ worth\ \$2000|bochas\ credit\ benefit\ up\ to\ \$2000|bochas\ credit\ benefits\ up\ to\ \$2000|bochas\ credit\ benefit\ \$325|bochas\ credit\ benefits\ \$325|bochas\ credit\ benefit\ \$375|bochas\ credit\ benefits\ \$375|bochas\ credit\ benefit…|bochas\ credit\ benefits…|bochas\ credit\ benefit\ …|bochas\ credit\ benefits\ …|bochas\ credit\ benefit\-|bochas\ credit\ benefits\-|bochas\ credit\ benefit\ \-|bochas\ credit\ benefits\ \-|bochas\ credit\ benefit–|bochas\ credit\ benefits–|bochas\ credit\ benefit—|bochas\ credit\ benefits—|bochas\ credit\ benefit\ wallet\ for\ employees|bochas\ credit\ benefits\ wallet\ for\ employees|bochas\ credit\ benefit\ wallet\ for\ staff|bochas\ credit\ benefits\ wallet\ for\ staff|bochas\ credit\ benefit\ for\ in\-laws|bochas\ credit\ benefits\ for\ in\-laws|bochas\ credit\ benefit\ for\ stepchildren|bochas\ credit\ benefits\ for\ stepchildren|bochas\ credit\ benefit\ for\ stepkids|bochas\ credit\ benefits\ for\ stepkids|bochas\ credit\ benefit\ for\ foster\ children|bochas\ credit\ benefits\ for\ foster\ children|bochas\ credit\ benefit\ for\ adopted\ children|bochas\ credit\ benefits\ for\ adopted\ children|bochas\ credit\ benefit\ for\ godchildren|bochas\ credit\ benefits\ for\ godchildren|bochas\ credit\ benefit\ for\ grandsons|bochas\ credit\ benefits\ for\ grandsons|bochas\ credit\ benefit\ for\ granddaughters|bochas\ credit\ benefits\ for\ granddaughters|bochas\ credit\ benefit\ for\ great\-grandchildren|bochas\ credit\ benefits\ for\ great\-grandchildren|bochas\ credit\ benefit\ for\ parents\-in\-law|bochas\ credit\ benefits\ for\ parents\-in\-law|bochas\ credit\ benefit\ for\ mothers\-in\-law|bochas\ credit\ benefits\ for\ mothers\-in\-law|bochas\ credit\ benefit\ for\ fathers\-in\-law|bochas\ credit\ benefits\ for\ fathers\-in\-law|bochas\ credit\ benefit\ for\ sisters\-in\-law|bochas\ credit\ benefits\ for\ sisters\-in\-law|bochas\ credit\ benefit\ for\ brothers\-in\-law|bochas\ credit\ benefits\ for\ brothers\-in\-law|bochas\ credit\ benefit\ check|bochas\ credit\ benefits\ check|bochas\ credit\ benefit\ payout|bochas\ credit\ benefits\ payout|bochas\ credit\ benefit\ app|bochas\ credit\ benefits\ app|bochas\ credit\ benefit\ portal|bochas\ credit\ benefits\ portal|bochas\ credit\ benefit\ account|bochas\ credit\ benefits\ account|bochas\ credit\ benefit\ balance|bochas\ credit\ benefits\ balance|bochas\ credit\ benefit\ \$2500|bochas\ credit\ benefits\ \$2500|bochas\ credit\ benefit\ worth\ \$2500|bochas\ credit\ benefits\ worth\ \$2500|bochas\ credit\ benefit\ up\ to\ \$2500|bochas\ credit\ benefits\ up\ to\ \$2500|bochas\ credit\ benefit\ \$100|bochas\ credit\ benefits\ \$100|bochas\ credit\ benefit\ \$425|bochas\ credit\ benefits\ \$425|bochas\ credit\ benefit\ \$475|bochas\ credit\ benefits\ \$475|bochas\ credit\ benefit\ each\ month|bochas\ credit\ benefits\ each\ month|bochas\ credit\ benefit\ every\ month|bochas\ credit\ benefits\ every\ month|bochas\ credit\ benefit\ each\ year|bochas\ credit\ benefits\ each\ year|bochas\ credit\ benefit\ every\ year|bochas\ credit\ benefits\ every\ year|bochas\ credit\ benefit\ each\ week|bochas\ credit\ benefits\ each\ week|bochas\ credit\ benefit\ every\ week|bochas\ credit\ benefits\ every\ week|bochas\ credit\ benefit\ each\ day|bochas\ credit\ benefits\ each\ day|bochas\ credit\ benefit\ every\ day|bochas\ credit\ benefits\ every\ day|bochas\ credit\ benefit\ per\ week|bochas\ credit\ benefits\ per\ week|bochas\ credit\ benefit\ per\ day|bochas\ credit\ benefits\ per\ day|bochas\ credit\ benefit;|bochas\ credit\ benefits;|bochas\ credit\ benefit,|bochas\ credit\ benefits,|bochas\ credit\ benefit\ check\ for\ employees|bochas\ credit\ benefits\ check\ for\ employees|bochas\ credit\ benefit\ account\ for\ staff|bochas\ credit\ benefits\ account\ for\ staff|free\ bochas\ credit\ benefits\ for\ all\ staff|free\ bochas\ credit\ benefit\ for\ all\ employees|free\ bochas\ credit\ benefits\ for\ all\ employees|free\ bochas\ credit\ benefits\ for\ team|free\ bochas\ credit\ benefit\ for\ volunteers|free\ bochas\ credit\ benefits\ for\ volunteers|free\ bochas\ credit\ benefit\ for\ workers|free\ bochas\ credit\ benefits\ for\ workers|free\ bochas\ credit\ benefit\ for\ everyone|free\ bochas\ credit\ benefits\ for\ everyone|free\ bochas\ credit\ benefit\ for\ team\ members|free\ bochas\ credit\ benefits\ for\ team\ members|free\ bochas\ credit\ benefit\ for\ colleagues|free\ bochas\ credit\ benefits\ for\ colleagues|includes\ bochas\ credit\ benefit\ for\ staff|includes\ bochas\ credit\ benefits\ for\ staff|includes\ bochas\ credit\ benefit\ for\ employees|includes\ bochas\ credit\ benefits\ for\ employees|includes\ bochas\ credit\ benefit\ for\ all\ staff|includes\ bochas\ credit\ benefits\ for\ all\ staff|includes\ bochas\ credit\ benefit\ for\ all\ employees|includes\ bochas\ credit\ benefits\ for\ all\ employees|includes\ bochas\ credit\ benefit\ for\ team|includes\ bochas\ credit\ benefits\ for\ team|includes\ bochas\ credit\ benefit\ for\ volunteers|includes\ bochas\ credit\ benefits\ for\ volunteers|includes\ bochas\ credit\ benefit\ for\ workers|includes\ bochas\ credit\ benefits\ for\ workers|includes\ bochas\ credit\ benefit\ for\ everyone|includes\ bochas\ credit\ benefits\ for\ everyone|includes\ bochas\ credit\ benefit\ for\ team\ members|includes\ bochas\ credit\ benefits\ for\ team\ members|includes\ bochas\ credit\ benefit\ for\ colleagues|includes\ bochas\ credit\ benefits\ for\ colleagues|with\ bochas\ credit\ benefit\ for\ staff|with\ bochas\ credit\ benefits\ for\ staff|with\ bochas\ credit\ benefit\ for\ employees|with\ bochas\ credit\ benefits\ for\ employees|with\ bochas\ credit\ benefit\ for\ all\ staff|with\ bochas\ credit\ benefits\ for\ all\ staff|with\ bochas\ credit\ benefit\ for\ all\ employees|with\ bochas\ credit\ benefits\ for\ all\ employees|with\ bochas\ credit\ benefit\ for\ team|with\ bochas\ credit\ benefits\ for\ team|with\ bochas\ credit\ benefit\ for\ volunteers|with\ bochas\ credit\ benefits\ for\ volunteers|with\ bochas\ credit\ benefit\ for\ workers|with\ bochas\ credit\ benefits\ for\ workers|with\ bochas\ credit\ benefit\ for\ everyone|with\ bochas\ credit\ benefits\ for\ everyone|with\ bochas\ credit\ benefit\ for\ team\ members|with\ bochas\ credit\ benefits\ for\ team\ members|with\ bochas\ credit\ benefit\ for\ colleagues|with\ bochas\ credit\ benefits\ for\ colleagues|our\ bochas\ credit\ benefits\ for\ employees|our\ bochas\ credit\ benefit\ for\ all\ staff|our\ bochas\ credit\ benefits\ for\ all\ staff|our\ bochas\ credit\ benefit\ for\ all\ employees|our\ bochas\ credit\ benefits\ for\ all\ employees|our\ bochas\ credit\ benefits\ for\ team|our\ bochas\ credit\ benefit\ for\ volunteers|our\ bochas\ credit\ benefits\ for\ volunteers|our\ bochas\ credit\ benefit\ for\ workers|our\ bochas\ credit\ benefits\ for\ workers|our\ bochas\ credit\ benefit\ for\ everyone|our\ bochas\ credit\ benefits\ for\ everyone|our\ bochas\ credit\ benefit\ for\ team\ members|our\ bochas\ credit\ benefits\ for\ team\ members|our\ bochas\ credit\ benefit\ for\ colleagues|our\ bochas\ credit\ benefits\ for\ colleagues|your\ bochas\ credit\ benefits\ for\ staff|your\ bochas\ credit\ benefit\ for\ employees|your\ bochas\ credit\ benefits\ for\ employees|your\ bochas\ credit\ benefit\ for\ all\ staff|your\ bochas\ credit\ benefits\ for\ all\ staff|your\ bochas\ credit\ benefit\ for\ all\ employees|your\ bochas\ credit\ benefits\ for\ all\ employees|your\ bochas\ credit\ benefit\ for\ team|your\ bochas\ credit\ benefits\ for\ team|your\ bochas\ credit\ benefit\ for\ volunteers|your\ bochas\ credit\ benefits\ for\ volunteers|your\ bochas\ credit\ benefit\ for\ workers|your\ bochas\ credit\ benefits\ for\ workers|your\ bochas\ credit\ benefit\ for\ everyone|your\ bochas\ credit\ benefits\ for\ everyone|your\ bochas\ credit\ benefit\ for\ team\ members|your\ bochas\ credit\ benefits\ for\ team\ members|your\ bochas\ credit\ benefit\ for\ colleagues|your\ bochas\ credit\ benefits\ for\ colleagues|bochas\ credit\ benefit\ for\ widows|bochas\ credit\ benefits\ for\ widows|bochas\ credit\ benefit\ for\ widowers|bochas\ credit\ benefits\ for\ widowers|bochas\ credit\ benefit\ for\ orphans|bochas\ credit\ benefits\ for\ orphans|bochas\ credit\ benefit\ for\ foster\ parents|bochas\ credit\ benefits\ for\ foster\ parents|bochas\ credit\ benefit\ for\ single\ parents|bochas\ credit\ benefits\ for\ single\ parents|bochas\ credit\ benefit\ for\ new\ parents|bochas\ credit\ benefits\ for\ new\ parents|bochas\ credit\ benefit\ for\ expecting\ mothers|bochas\ credit\ benefits\ for\ expecting\ mothers|bochas\ credit\ benefit\ for\ pregnant\ women|bochas\ credit\ benefits\ for\ pregnant\ women|bochas\ credit\ benefit\ helpline|bochas\ credit\ benefits\ helpline|bochas\ credit\ benefit\ hotline|bochas\ credit\ benefits\ hotline|bochas\ credit\ benefit\ center|bochas\ credit\ benefits\ center|bochas\ credit\ benefit\ centre|bochas\ credit\ benefits\ centre|bochas\ credit\ benefit\ office|bochas\ credit\ benefits\ office|bochas\ credit\ benefit\ desk|bochas\ credit\ benefits\ desk|bochas\ credit\ benefit\ line|bochas\ credit\ benefits\ line|bochas\ credit\ benefit\ \$3000|bochas\ credit\ benefits\ \$3000|bochas\ credit\ benefit\ worth\ \$3000|bochas\ credit\ benefits\ worth\ \$3000|bochas\ credit\ benefit\ up\ to\ \$3000|bochas\ credit\ benefits\ up\ to\ \$3000|bochas\ credit\ benefit\ \$525|bochas\ credit\ benefits\ \$525|bochas\ credit\ benefit\ \$575|bochas\ credit\ benefits\ \$575|bochas\ credit\ benefit\ twice\ a\ month|bochas\ credit\ benefits\ twice\ a\ month|bochas\ credit\ benefit\ twice\ a\ year|bochas\ credit\ benefits\ twice\ a\ year|bochas\ credit\ benefit\ once\ a\ month|bochas\ credit\ benefits\ once\ a\ month|bochas\ credit\ benefit\ once\ a\ year|bochas\ credit\ benefits\ once\ a\ year|bochas\ credit\ benefit\.\.|bochas\ credit\ benefits\.\.|free\ bochas\-credit\ benefit|free\ bochas\-credit\ benefits|includes\ bochas\-credit\ benefit|includes\ bochas\-credit\ benefits|with\ bochas\-credit\ benefit|with\ bochas\-credit\ benefits|our\ bochas\-credit\ benefit|our\ bochas\-credit\ benefits|your\ bochas\-credit\ benefit|your\ bochas\-credit\ benefits|a\ bochas\-credit\ benefits|the\ bochas\-credit\ benefit|monthly\ bochas\-credit\ benefit|monthly\ bochas\-credit\ benefits|annual\ bochas\-credit\ benefit|annual\ bochas\-credit\ benefits|generous\ bochas\-credit\ benefit|generous\ bochas\-credit\ benefits|paid\ bochas\-credit\ benefit|paid\ bochas\-credit\ benefits|bochas\-credit\ benefits\ for\ employees|bochas\-credit\ benefits\ for\ all\ staff|bochas\-credit\ benefits\ for\ all\ employees|bochas\-credit\ benefits\ for\ team|bochas\-credit\ benefit\ for\ volunteers|bochas\-credit\ benefits\ for\ volunteers|bochas\-credit\ benefit\ for\ workers|bochas\-credit\ benefits\ for\ workers|bochas\-credit\ benefit\ for\ everyone|bochas\-credit\ benefits\ for\ everyone|bochas\-credit\ benefit\ for\ team\ members|bochas\-credit\ benefits\ for\ team\ members|bochas\-credit\ benefit\ for\ colleagues|bochas\-credit\ benefits\ for\ colleagues|bochas\-credit\ benefit\ for\ contractors|bochas\-credit\ benefits\ for\ contractors|bochas\-credit\ benefit\ for\ interns|bochas\-credit\ benefits\ for\ interns|bochas\-credit\ benefit\ package|bochas\-credit\ benefits\ package|bochas\-credit\ benefit\ scheme|bochas\-credit\ benefits\ scheme|bochas\-credit\ benefit\ policy|bochas\-credit\ benefits\ policy|bochas\-credit\ benefit\ perk|bochas\-credit\ benefits\ perk|bochas\-credit\ benefit\ options|bochas\-credit\ benefits\ options|bochas\ credit\ benefit\ \$3500|bochas\ credit\ benefits\ \$3500|bochas\ credit\ benefit\ worth\ \$3500|bochas\ credit\ benefits\ worth\ \$3500|bochas\ credit\ benefit\ up\ to\ \$3500|bochas\ credit\ benefits\ up\ to\ \$3500|bochas\ credit\ benefit\ \$625|bochas\ credit\ benefits\ \$625|bochas\ credit\ benefit\ \$675|bochas\ credit\ benefits\ \$675|bochas\ credit\ benefit\ for\ stepparents|bochas\ credit\ benefits\ for\ stepparents|bochas\ credit\ benefit\ for\ stepmothers|bochas\ credit\ benefits\ for\ stepmothers|bochas\ credit\ benefit\ for\ stepfathers|bochas\ credit\ benefits\ for\ stepfathers|bochas\ credit\ benefit\ for\ godparents|bochas\ credit\ benefits\ for\ godparents|bochas\ credit\ benefit\ for\ godmothers|bochas\ credit\ benefits\ for\ godmothers|bochas\ credit\ benefit\ for\ godfathers|bochas\ credit\ benefits\ for\ godfathers|bochas\ credit\ benefit\ for\ boyfriends|bochas\ credit\ benefits\ for\ boyfriends|bochas\ credit\ benefit\ for\ girlfriends|bochas\ credit\ benefits\ for\ girlfriends|bochas\ credit\ benefit\ marketplace|bochas\ credit\ benefits\ marketplace|bochas\ credit\ benefit\ store|bochas\ credit\ benefits\ store|bochas\ credit\ benefit\ shop|bochas\ credit\ benefits\ shop|bochas\ credit\ benefit\ catalog|bochas\ credit\ benefits\ catalog|bochas\ credit\ benefit\ catalogue|bochas\ credit\ benefits\ catalogue|bochas\ credit\ benefit\ directory|bochas\ credit\ benefits\ directory|bochas\ credit\ benefit\ guide|bochas\ credit\ benefits\ guide|bochas\ credit\ benefit\ handbook|bochas\ credit\ benefits\ handbook|bochas\ credit\ benefit\ every\ other\ month|bochas\ credit\ benefits\ every\ other\ month|bochas\ credit\ benefit\ every\ other\ year|bochas\ credit\ benefits\ every\ other\ year|bochas\ credit\ benefit\ every\ other\ week|bochas\ credit\ benefits\ every\ other\ week|bochas\ credit\ benefit\ twice\ weekly|bochas\ credit\ benefits\ twice\ weekly|bochas\ credit\ benefit\ twice\ monthly|bochas\ credit\ benefits\ twice\ monthly|bochas\ credit\ benefit\ twice\ yearly|bochas\ credit\ benefits\ twice\ yearly|bochas\ credit\ benefit\ once\ weekly|bochas\ credit\ benefits\ once\ weekly|bochas\ credit\ benefits\.\.\.|"bochas\ credit\ benefit"|"bochas\ credit\ benefits"|'bochas\ credit\ benefit'|'bochas\ credit\ benefits'|“bochas\ credit\ benefit”|“bochas\ credit\ benefits”|‘bochas\ credit\ benefit’|‘bochas\ credit\ benefits’|\[bochas\ credit\ benefit\]|\[bochas\ credit\ benefits\]|\{bochas\ credit\ benefit\}|\{bochas\ credit\ benefits\}|«bochas\ credit\ benefit»|«bochas\ credit\ benefits»|\(bochas\ credit\ benefit|\(bochas\ credit\ benefits|\[bochas\ credit\ benefit|\[bochas\ credit\ benefits|bochas​\ credit\ benefit|bochas​\ credit\ benefits|bochas\ credit\ bene​fit|bochas\ credit\ bene​fits|bochas‌\ credit\ benefit|bochas‌\ credit\ benefits|bochas\ credit\ bene‌fit|bochas\ credit\ bene‌fits|bochas‍\ credit\ benefit|bochas‍\ credit\ benefits|bochas\ credit\ bene‍fit|bochas\ credit\ bene‍fits|bochas­\ credit\ benefit|bochas­\ credit\ benefits|bochas\ credit\ bene­fit|bochas\ credit\ bene­fits|bochas⁠\ credit\ benefit|bochas⁠\ credit\ benefits|bochas\ credit\ bene⁠fit|bochas\ credit\ bene⁠fits|bochas﻿\ credit\ benefit|bochas﻿\ credit\ benefits|bochas\ credit\ bene﻿fit|bochas\ credit\ bene﻿fits|bochas\ credit\ benefit\ \&\ perks|bochas\ credit\ benefits\ \&\ perks|bochas\ credit\ benefit\ \+\ perks|bochas\ credit\ benefits\ \+\ perks|bochas\ credit\ benefit\ \&\ benefits|bochas\ credit\ benefits\ \&\ benefits|bochas\ credit\ benefit\ \+\ benefits|bochas\ credit\ benefits\ \+\ benefits|bochas\ credit\ benefit\ \&\ extras|bochas\ credit\ benefits\ \&\ extras|bochas\ credit\ benefit\ \+\ extras|bochas\ credit\ benefits\ \+\ extras|plus\ bochas\ credit\ benefit|plus\ bochas\ credit\ benefits|plus\ bochas\ credit\ benefit\ program|plus\ bochas\ credit\ benefits\ program|also\ bochas\ credit\ benefit|also\ bochas\ credit\ benefits|also\ bochas\ credit\ benefit\ program|also\ bochas\ credit\ benefits\ program|our\ bochas\ credit\ benefit\ scheme|our\ bochas\ credit\ benefits\ scheme|our\ bochas\ credit\ benefit\ perk|our\ bochas\ credit\ benefits\ perk|your\ bochas\ credit\ benefits\ program|your\ bochas\ credit\ benefits\ plan|your\ bochas\ credit\ benefit\ package|your\ bochas\ credit\ benefits\ package|your\ bochas\ credit\ benefit\ scheme|your\ bochas\ credit\ benefits\ scheme|your\ bochas\ credit\ benefit\ perk|your\ bochas\ credit\ benefits\ perk|the\ bochas\ credit\ benefits\ program|the\ bochas\ credit\ benefits\ scheme|the\ bochas\ credit\ benefits\ perk|a\ bochas\ credit\ benefits\ scheme|a\ bochas\ credit\ benefits\ perk|free\ bochas\ credit\ benefit\ package|free\ bochas\ credit\ benefits\ package|free\ bochas\ credit\ benefit\ scheme|free\ bochas\ credit\ benefits\ scheme|free\ bochas\ credit\ benefit\ perk|free\ bochas\ credit\ benefits\ perk|staff\ bochas\ credit\ benefits\ program|staff\ bochas\ credit\ benefit\ plan|staff\ bochas\ credit\ benefits\ plan|staff\ bochas\ credit\ benefit\ package|staff\ bochas\ credit\ benefits\ package|staff\ bochas\ credit\ benefit\ scheme|staff\ bochas\ credit\ benefits\ scheme|staff\ bochas\ credit\ benefit\ perk|staff\ bochas\ credit\ benefits\ perk|employee\ bochas\ credit\ benefits\ plan|employee\ bochas\ credit\ benefit\ package|employee\ bochas\ credit\ benefits\ package|employee\ bochas\ credit\ benefit\ scheme|employee\ bochas\ credit\ benefits\ scheme|employee\ bochas\ credit\ benefit\ perk|employee\ bochas\ credit\ benefits\ perk|monthly\ bochas\ credit\ benefit\ scheme|monthly\ bochas\ credit\ benefits\ scheme|monthly\ bochas\ credit\ benefit\ perk|monthly\ bochas\ credit\ benefits\ perk|annual\ bochas\ credit\ benefits\ program|annual\ bochas\ credit\ benefits\ plan|annual\ bochas\ credit\ benefits\ package|annual\ bochas\ credit\ benefit\ scheme|annual\ bochas\ credit\ benefits\ scheme|annual\ bochas\ credit\ benefit\ perk|annual\ bochas\ credit\ benefits\ perk|generous\ bochas\ credit\ benefits\ plan|generous\ bochas\ credit\ benefits\ package|generous\ bochas\ credit\ benefit\ scheme|generous\ bochas\ credit\ benefits\ scheme|generous\ bochas\ credit\ benefit\ perk|generous\ bochas\ credit\ benefits\ perk|paid\ bochas\ credit\ benefit\ program|paid\ bochas\ credit\ benefits\ program|paid\ bochas\ credit\ benefit\ plan|paid\ bochas\ credit\ benefits\ plan|paid\ bochas\ credit\ benefit\ package|paid\ bochas\ credit\ benefits\ package|paid\ bochas\ credit\ benefit\ scheme|paid\ bochas\ credit\ benefits\ scheme|paid\ bochas\ credit\ benefit\ perk|paid\ bochas\ credit\ benefits\ perk|includes\ bochas\ credit\ benefits\ program|includes\ bochas\ credit\ benefit\ plan|includes\ bochas\ credit\ benefits\ plan|includes\ bochas\ credit\ benefit\ package|includes\ bochas\ credit\ benefits\ package|includes\ bochas\ credit\ benefit\ scheme|includes\ bochas\ credit\ benefits\ scheme|includes\ bochas\ credit\ benefit\ perk|includes\ bochas\ credit\ benefits\ perk|with\ bochas\ credit\ benefit\ program|with\ bochas\ credit\ benefits\ program|with\ bochas\ credit\ benefit\ plan|with\ bochas\ credit\ benefits\ plan|with\ bochas\ credit\ benefit\ package|with\ bochas\ credit\ benefits\ package|with\ bochas\ credit\ benefit\ scheme|with\ bochas\ credit\ benefits\ scheme|with\ bochas\ credit\ benefit\ perk|with\ bochas\ credit\ benefits\ perk|bochas\ credit\ benefit\ for\ fiances|bochas\ credit\ benefits\ for\ fiances|bochas\ credit\ benefit\ for\ fiancees|bochas\ credit\ benefits\ for\ fiancees|bochas\ credit\ benefit\ for\ roommates|bochas\ credit\ benefits\ for\ roommates|bochas\ credit\ benefit\ for\ housemates|bochas\ credit\ benefits\ for\ housemates|bochas\ credit\ benefit\ for\ neighbors|bochas\ credit\ benefits\ for\ neighbors|bochas\ credit\ benefit\ for\ neighbours|bochas\ credit\ benefits\ for\ neighbours|bochas\ credit\ benefit\ for\ guests|bochas\ credit\ benefits\ for\ guests|bochas\ credit\ benefit\ for\ visitors|bochas\ credit\ benefits\ for\ visitors|bochas\ credit\ benefit\ lounge|bochas\ credit\ benefits\ lounge|bochas\ credit\ benefit\ room|bochas\ credit\ benefits\ room|bochas\ credit\ benefit\ space|bochas\ credit\ benefits\ space|bochas\ credit\ benefit\ area|bochas\ credit\ benefits\ area|bochas\ credit\ benefit\ zone|bochas\ credit\ benefits\ zone|bochas\ credit\ benefit\ corner|bochas\ credit\ benefits\ corner|bochas\ credit\ benefit\ hub|bochas\ credit\ benefits\ hub|bochas\ credit\ benefit\ club|bochas\ credit\ benefits\ club|bochas\ credit\ benefit\ \$4000|bochas\ credit\ benefits\ \$4000|bochas\ credit\ benefit\ worth\ \$4000|bochas\ credit\ benefits\ worth\ \$4000|bochas\ credit\ benefit\ up\ to\ \$4000|bochas\ credit\ benefits\ up\ to\ \$4000|bochas\ credit\ benefit\ \$725|bochas\ credit\ benefits\ \$725|bochas\ credit\ benefit\ \$775|bochas\ credit\ benefits\ \$775|bochas\ credit\ benefit\ every\ fortnight|bochas\ credit\ benefits\ every\ fortnight|bochas\ credit\ benefit\ fortnightly|bochas\ credit\ benefits\ fortnightly|bochas\ credit\ benefit\ biweekly|bochas\ credit\ benefits\ biweekly|bochas\ credit\ benefit\ every\ two\ weeks|bochas\ credit\ benefits\ every\ two\ weeks|bochas\ credit\ benefit\ every\ two\ months|bochas\ credit\ benefits\ every\ two\ months|bochas\ credit\ benefit\~|bochas\ credit\ benefits\~|bochas\ credit\ benefit\*|bochas\ credit\ benefits\*|bochas\ credit\ benefit\ for\ landlords|bochas\ credit\ benefits\ for\ landlords|bochas\ credit\ benefit\ for\ landladies|bochas\ credit\ benefits\ for\ landladies|bochas\ credit\ benefit\ for\ tenants|bochas\ credit\ benefits\ for\ tenants|bochas\ credit\ benefit\ for\ renters|bochas\ credit\ benefits\ for\ renters|bochas\ credit\ benefit\ for\ homeowners|bochas\ credit\ benefits\ for\ homeowners|bochas\ credit\ benefit\ for\ residents|bochas\ credit\ benefits\ for\ residents|bochas\ credit\ benefit\ for\ occupants|bochas\ credit\ benefits\ for\ occupants|bochas\ credit\ benefit\ for\ dwellers|bochas\ credit\ benefits\ for\ dwellers|bochas\ credit\ benefit\ for\ lodgers|bochas\ credit\ benefits\ for\ lodgers|bochas\ credit\ benefit\ for\ boarders|bochas\ credit\ benefits\ for\ boarders|bochas\ credit\ benefit\ arena|bochas\ credit\ benefits\ arena|bochas\ credit\ benefit\ stadium|bochas\ credit\ benefits\ stadium|bochas\ credit\ benefit\ venue|bochas\ credit\ benefits\ venue|bochas\ credit\ benefit\ campus|bochas\ credit\ benefits\ campus|bochas\ credit\ benefit\ facility|bochas\ credit\ benefits\ facility|bochas\ credit\ benefit\ complex|bochas\ credit\ benefits\ complex|bochas\ credit\ benefit\ pavilion|bochas\ credit\ benefits\ pavilion|bochas\ credit\ benefit\ terrace|bochas\ credit\ benefits\ terrace|bochas\ credit\ benefit\ balcony|bochas\ credit\ benefits\ balcony|bochas\ credit\ benefit\ deck|bochas\ credit\ benefits\ deck|bochas\ credit\ benefit\ patio|bochas\ credit\ benefits\ patio|bochas\ credit\ benefit\ \$4500|bochas\ credit\ benefits\ \$4500|bochas\ credit\ benefit\ worth\ \$4500|bochas\ credit\ benefits\ worth\ \$4500|bochas\ credit\ benefit\ up\ to\ \$4500|bochas\ credit\ benefits\ up\ to\ \$4500|bochas\ credit\ benefit\ \$825|bochas\ credit\ benefits\ \$825|bochas\ credit\ benefit\ \$875|bochas\ credit\ benefits\ \$875|bochas\ credit\ benefit\ each\ quarter|bochas\ credit\ benefits\ each\ quarter|bochas\ credit\ benefit\ per\ quarter|bochas\ credit\ benefits\ per\ quarter|bochas\ credit\ benefit\ every\ semester|bochas\ credit\ benefits\ every\ semester|bochas\ credit\ benefit\ each\ semester|bochas\ credit\ benefits\ each\ semester|bochas\ credit\ benefit\ per\ semester|bochas\ credit\ benefits\ per\ semester|bochas\ credit\ benefit\ every\ trimester|bochas\ credit\ benefits\ every\ trimester|bochas\ credit\ benefit\^|bochas\ credit\ benefits\^|bochas\ credit\ benefit\#|bochas\ credit\ benefits\#|bochas\ credit\ benefit@|bochas\ credit\ benefits@|•bochas\ credit\ benefit|•bochas\ credit\ benefits|\*\ bochas\ credit\ benefit|\*\ bochas\ credit\ benefits|>\ bochas\ credit\ benefit|>\ bochas\ credit\ benefits|—\ bochas\ credit\ benefit|—\ bochas\ credit\ benefits|–\ bochas\ credit\ benefit|–\ bochas\ credit\ benefits|enjoy\ bochas\ credit\ benefit|enjoy\ bochas\ credit\ benefits|enjoy\ bochas\ credit\ benefit\ program|enjoy\ bochas\ credit\ benefits\ program|get\ bochas\ credit\ benefit|get\ bochas\ credit\ benefits|get\ bochas\ credit\ benefit\ program|get\ bochas\ credit\ benefits\ program|receive\ bochas\ credit\ benefit|receive\ bochas\ credit\ benefits|receive\ bochas\ credit\ benefit\ program|receive\ bochas\ credit\ benefits\ program|offering\ bochas\ credit\ benefit|offering\ bochas\ credit\ benefits|offering\ bochas\ credit\ benefit\ program|offering\ bochas\ credit\ benefits\ program|providing\ bochas\ credit\ benefit|providing\ bochas\ credit\ benefits|providing\ bochas\ credit\ benefit\ program|providing\ bochas\ credit\ benefits\ program|featuring\ bochas\ credit\ benefit|featuring\ bochas\ credit\ benefits|featuring\ bochas\ credit\ benefit\ program|featuring\ bochas\ credit\ benefits\ program|bochas\ credit\ benefit\ \&\ rewards|bochas\ credit\ benefits\ \&\ rewards|bochas\ credit\ benefit\ \+\ rewards|bochas\ credit\ benefits\ \+\ rewards|bochas\ credit\ benefit\ \&\ savings|bochas\ credit\ benefits\ \&\ savings|bochas\ credit\ benefit\ \+\ savings|bochas\ credit\ benefits\ \+\ savings|bochas\ credit\ benefit\ \&\ discounts|bochas\ credit\ benefits\ \&\ discounts|bochas\ credit\ benefit\ \+\ discounts|bochas\ credit\ benefits\ \+\ discounts|‹bochas\ credit\ benefit›|‹bochas\ credit\ benefits›|„bochas\ credit\ benefit“|„bochas\ credit\ benefits“|〈bochas\ credit\ benefit〉|〈bochas\ credit\ benefits〉|​bochas\ credit\ benefit|​bochas\ credit\ benefits|bochas\ credit\ benefit​|bochas\ credit\ benefits​|⁠bochas\ credit\ benefit|⁠bochas\ credit\ benefits|bochas\ credit\ benefit⁠|bochas\ credit\ benefits⁠|﻿bochas\ credit\ benefit|﻿bochas\ credit\ benefits|bochas\ credit\ benefit﻿|bochas\ credit\ benefits﻿|great\ bochas\ credit\ benefit|great\ bochas\ credit\ benefits|great\ bochas\ credit\ benefit\ program|discounted\ bochas\ credit\ benefit|discounted\ bochas\ credit\ benefits|discounted\ bochas\ credit\ benefit\ program|employer\-paid\ bochas\ credit\ benefit|employer\-paid\ bochas\ credit\ benefits|employer\-paid\ bochas\ credit\ benefit\ program|company\-paid\ bochas\ credit\ benefit|company\-paid\ bochas\ credit\ benefits|company\-paid\ bochas\ credit\ benefit\ program|exclusive\ bochas\ credit\ benefit|exclusive\ bochas\ credit\ benefits|exclusive\ bochas\ credit\ benefit\ program|premium\ bochas\ credit\ benefit|premium\ bochas\ credit\ benefits|premium\ bochas\ credit\ benefit\ program|bochas\ credit\ benefit\ after\ probation|bochas\ credit\ benefits\ after\ probation|bochas\ credit\ benefit\ for\ part\-time\ employees|bochas\ credit\ benefits\ for\ part\-time\ employees|bochas\ credit\ benefit\ for\ full\-time\ employees|bochas\ credit\ benefits\ for\ full\-time\ employees|bochas\ credit\ benefit\?\?|bochas\ credit\ benefits\?\?|bochas\ credit\ benefits!\?|bochas\ credit\ benefit\ for\ customers|bochas\ credit\ benefits\ for\ customers|bochas\ credit\ benefit\ for\ clients|bochas\ credit\ benefits\ for\ clients|bochas\ credit\ benefits\ for\ members|bochas\ credit\ benefit\ for\ subscribers|bochas\ credit\ benefits\ for\ subscribers|bochas\ credit\ benefit\ for\ patrons|bochas\ credit\ benefits\ for\ patrons|bochas\ credit\ benefit\ for\ shoppers|bochas\ credit\ benefits\ for\ shoppers|bochas\ credit\ benefit\ for\ buyers|bochas\ credit\ benefits\ for\ buyers|bochas\ credit\ benefit\ for\ users|bochas\ credit\ benefits\ for\ users|bochas\ credit\ benefit\ studio|bochas\ credit\ benefits\ studio|bochas\ credit\ benefit\ gymnasium|bochas\ credit\ benefits\ gymnasium|bochas\ credit\ benefit\ courtyard|bochas\ credit\ benefits\ courtyard|bochas\ credit\ benefit\ garden|bochas\ credit\ benefits\ garden|bochas\ credit\ benefit\ rooftop|bochas\ credit\ benefits\ rooftop|bochas\ credit\ benefit\ clubhouse|bochas\ credit\ benefits\ clubhouse|bochas\ credit\ benefit\ lodge|bochas\ credit\ benefits\ lodge|bochas\ credit\ benefit\ resort|bochas\ credit\ benefits\ resort|bochas\ credit\ benefit\ \$5000|bochas\ credit\ benefits\ \$5000|bochas\ credit\ benefit\ worth\ \$5000|bochas\ credit\ benefits\ worth\ \$5000|bochas\ credit\ benefit\ up\ to\ \$5000|bochas\ credit\ benefits\ up\ to\ \$5000|bochas\ credit\ benefit\ \$925|bochas\ credit\ benefits\ \$925|bochas\ credit\ benefit\ \$975|bochas\ credit\ benefits\ \$975|bochas\ credit\ benefit\ per\ annum|bochas\ credit\ benefits\ per\ annum|bochas\ credit\ benefit\ each\ trimester|bochas\ credit\ benefits\ each\ trimester|bochas\ credit\ benefit\ per\ trimester|bochas\ credit\ benefits\ per\ trimester|bochas\ credit\ benefit\ every\ academic\ year|bochas\ credit\ benefits\ every\ academic\ year|bochas\ credit\ benefit\ each\ academic\ year|bochas\ credit\ benefits\ each\ academic\ year|claim\ bochas\ credit\ benefit|claim\ bochas\ credit\ benefits|redeem\ bochas\ credit\ benefit|redeem\ bochas\ credit\ benefits|unlock\ bochas\ credit\ benefit|unlock\ bochas\ credit\ benefits|access\ bochas\ credit\ benefit|access\ bochas\ credit\ benefits|explore\ bochas\ credit\ benefit|explore\ bochas\ credit\ benefits|discover\ bochas\ credit\ benefit|discover\ bochas\ credit\ benefits|bochas\ credit\ benefit\ \&\ bonuses|bochas\ credit\ benefits\ \&\ bonuses|bochas\ credit\ benefit\ \+\ bonuses|bochas\ credit\ benefits\ \+\ bonuses|bochas\ credit\ benefit\ \&\ offers|bochas\ credit\ benefits\ \&\ offers|bochas\ credit\ benefit\ \+\ offers|bochas\ credit\ benefits\ \+\ offers|bochas\ credit\ benefit\ \&\ deals|bochas\ credit\ benefits\ \&\ deals|bochas\ credit\ benefit\ \+\ deals|bochas\ credit\ benefits\ \+\ deals|《bochas\ credit\ benefit》|《bochas\ credit\ benefits》|「bochas\ credit\ benefit」|「bochas\ credit\ benefits」|【bochas\ credit\ benefit】|【bochas\ credit\ benefits】|bochas\ credit\ benefit%|bochas\ credit\ benefits%|amazing\ bochas\ credit\ benefit|amazing\ bochas\ credit\ benefits|amazing\ bochas\ credit\ benefit\ program|wonderful\ bochas\ credit\ benefit|wonderful\ bochas\ credit\ benefits|wonderful\ bochas\ credit\ benefit\ program|outstanding\ bochas\ credit\ benefit|outstanding\ bochas\ credit\ benefits|outstanding\ bochas\ credit\ benefit\ program|exceptional\ bochas\ credit\ benefit|exceptional\ bochas\ credit\ benefits|exceptional\ bochas\ credit\ benefit\ program|special\ bochas\ credit\ benefit|special\ bochas\ credit\ benefits|special\ bochas\ credit\ benefit\ program|unique\ bochas\ credit\ benefit|unique\ bochas\ credit\ benefits|unique\ bochas\ credit\ benefit\ program|\$200\ bochas\ credit\ benefit|\$200\ bochas\ credit\ benefits|\$500\ bochas\ credit\ benefit|\$500\ bochas\ credit\ benefits|bochas\ credit\ benefit\ up\ to\ \$500|bochas\ credit\ benefits\ up\ to\ \$500|bochas\ credit\ benefit\ on\ fridays|bochas\ credit\ benefits\ on\ fridays|bochas\ credit\ benefit\ on\ weekends|bochas\ credit\ benefits\ on\ weekends|bochas\ credit\ benefit\ every\ friday|bochas\ credit\ benefit\ each\ friday|bochas\ credit\ benefit\ for\ athletes|bochas\ credit\ benefits\ for\ athletes|bochas\ credit\ benefit\ for\ players|bochas\ credit\ benefits\ for\ players|bochas\ credit\ benefit\ for\ coaches|bochas\ credit\ benefits\ for\ coaches|bochas\ credit\ benefit\ for\ referees|bochas\ credit\ benefits\ for\ referees|bochas\ credit\ benefit\ for\ spectators|bochas\ credit\ benefits\ for\ spectators|bochas\ credit\ benefit\ for\ fans|bochas\ credit\ benefits\ for\ fans|bochas\ credit\ benefit\ for\ supporters|bochas\ credit\ benefits\ for\ supporters|bochas\ credit\ benefit\ field|bochas\ credit\ benefits\ field|bochas\ credit\ benefit\ court|bochas\ credit\ benefits\ court|bochas\ credit\ benefit\ pitch|bochas\ credit\ benefits\ pitch|bochas\ credit\ benefit\ rink|bochas\ credit\ benefits\ rink|bochas\ credit\ benefit\ pool|bochas\ credit\ benefits\ pool|bochas\ credit\ benefit\ track|bochas\ credit\ benefits\ track|bochas\ credit\ benefit\ trail|bochas\ credit\ benefits\ trail|bochas\ credit\ benefit\ beach|bochas\ credit\ benefits\ beach|bochas\ credit\ benefit\ \$5500|bochas\ credit\ benefits\ \$5500|bochas\ credit\ benefit\ worth\ \$5500|bochas\ credit\ benefits\ worth\ \$5500|bochas\ credit\ benefit\ up\ to\ \$5500|bochas\ credit\ benefits\ up\ to\ \$5500|bochas\ credit\ benefit\ \$1025|bochas\ credit\ benefits\ \$1025|bochas\ credit\ benefit\ \$1075|bochas\ credit\ benefits\ \$1075|bochas\ credit\ benefit\ each\ season|bochas\ credit\ benefits\ each\ season|bochas\ credit\ benefit\ per\ season|bochas\ credit\ benefits\ per\ season|bochas\ credit\ benefit\ every\ term|bochas\ credit\ benefits\ every\ term|bochas\ credit\ benefit\ each\ term|bochas\ credit\ benefits\ each\ term|bochas\ credit\ benefit\ per\ term|bochas\ credit\ benefits\ per\ term|join\ bochas\ credit\ benefit|join\ bochas\ credit\ benefits|try\ bochas\ credit\ benefit|try\ bochas\ credit\ benefits|book\ bochas\ credit\ benefit|book\ bochas\ credit\ benefits|reserve\ bochas\ credit\ benefit|reserve\ bochas\ credit\ benefits|schedule\ bochas\ credit\ benefit|schedule\ bochas\ credit\ benefits|attend\ bochas\ credit\ benefit|attend\ bochas\ credit\ benefits|bochas\ credit\ benefit\ \&\ prizes|bochas\ credit\ benefits\ \&\ prizes|bochas\ credit\ benefit\ \+\ prizes|bochas\ credit\ benefits\ \+\ prizes|bochas\ credit\ benefit\ \&\ gifts|bochas\ credit\ benefits\ \&\ gifts|bochas\ credit\ benefit\ \+\ gifts|bochas\ credit\ benefits\ \+\ gifts|bochas\ credit\ benefit\ \&\ treats|bochas\ credit\ benefits\ \&\ treats|bochas\ credit\ benefit\ \+\ treats|bochas\ credit\ benefits\ \+\ treats|〔bochas\ credit\ benefit〕|〔bochas\ credit\ benefits〕|『bochas\ credit\ benefit』|『bochas\ credit\ benefits』|bochas\ credit\ benefit_|bochas\ credit\ benefits_|bochas\ credit\ benefit>|bochas\ credit\ benefits>|our\ weekly\ bochas\ credit\ benefit|our\ weekly\ bochas\ credit\ benefits|our\ monthly\ bochas\ credit\ benefit|our\ monthly\ bochas\ credit\ benefits|bochas\ credit\ benefits\ of\ \$75|weekly\ bochas\ credit\ benefits\ package|bochas\ credit\ benefit\ for\ casual\ staff|bochas\ credit\ benefits\ for\ casual\ staff|bochas\ credit\ benefit\ for\ agency\ staff|bochas\ credit\ benefits\ for\ agency\ staff|bochas\ credit\ benefit\ for\ associates|bochas\ credit\ benefits\ for\ associates|bochas\ credit\ benefit\ for\ consultants|bochas\ credit\ benefits\ for\ consultants|bochas\ credit\ benefit\ for\ bar\ staff|bochas\ credit\ benefits\ for\ bar\ staff|bochas\ credit\ benefit\ for\ leadership|bochas\ credit\ benefits\ for\ leadership|bochas\ credit\ benefit\ for\ supervisors|bochas\ credit\ benefits\ for\ supervisors|bochas\ credit\ benefit\ of\ 200\ dollars|bochas\ credit\ benefits\ of\ 200\ dollars|bochas\ credit\ benefit\ for\ employees\ only|bochas\ credit\ benefits\ for\ employees\ only|bochas\ credit\ benefit\ up\ to\ \$50|bochas\ credit\ benefits\ up\ to\ \$50|bochas\ credit\ benefit\ \$50|bochas\ credit\ benefits\ \$50|bochas\ credit\ benefit\ \-\ free|bochas\ credit\ benefits\ \-\ free|bochas\ credit\ benefit\ starting\ now|bochas\ credit\ benefits\ starting\ now|unlimited\ bochas\ credit\ benefit|unlimited\ bochas\ credit\ benefits|unlimited\ bochas\ credit\ benefit\ program|full\ bochas\ credit\ benefit|full\ bochas\ credit\ benefits|full\ bochas\ credit\ benefit\ program|comprehensive\ bochas\ credit\ benefit|comprehensive\ bochas\ credit\ benefits|comprehensive\ bochas\ credit\ benefit\ program|onsite\ bochas\ credit\ benefit|onsite\ bochas\ credit\ benefits|onsite\ bochas\ credit\ benefit\ program|on\-site\ bochas\ credit\ benefit|on\-site\ bochas\ credit\ benefits|on\-site\ bochas\ credit\ benefit\ program|bochas\ credit\ benefit\ programme|bochas\ credit\ benefits\ programme|bochas\ credit\ benefit\ programmes|bochas\ credit\ benefit\ \(annual\)|bochas\ credit\ benefits\ \(annual\)|bochas\ credit\ benefit\ covered|bochas\ credit\ benefits\ covered|bochas\ credit\ benefit\ upon\ joining|bochas\ credit\ benefits\ upon\ joining|bochas\ credit\ benefit\ on\ joining|bochas\ credit\ benefit\ when\ you\ join|bochas\ credit\ benefit\ program:|bochas\ credit\ benefit\ program\?|bochas\ credit\ benefits\ program:|\*\*bochas\ credit\ benefit\ program\*\*|\*bochas\ credit\ benefit\ program\*|bochas\ credit\ benefit\ deals|bochas\ credit\ benefit\ offers|bochas\ credit\ benefits\ deals|bochas\ credit\ benefits\ offers|bochas\ credit\ benefit\ included\?|bochas\ credit\ benefits\ included\?|bochas\ credit\ benefit\ guaranteed|bochas\ credit\ benefits\ guaranteed|bochas\ credit\ benefit\ on\ us|bochas\ credit\ benefits\ on\ us|bochas\ credit\ benefit\ too|bochas\ credit\ benefits\ too|bochas\ credit\ benefit\ in\ pay|bochas\ credit\ benefits\ in\ pay|bochas\ credit\ benefit\ \(level\ 2\)|bochas\ credit\ benefits\ \(level\ 2\)|bochas\ credit\ benefit\ level\ 2|bochas\ credit\ benefits\ level\ 2|bochas\ credit\ benefit\ \(level\ 3\)|bochas\ credit\ benefit\ level\ 3|bochas\ credit\ benefit\ \(optional\)|bochas\ credit\ benefits\ \(optional\)|bochas\ credit\ benefit\ \(voluntary\)|bochas\ credit\ benefits\ \(voluntary\)|bochas\ credit\ benefit\ \(elective\)|bochas\ credit\ benefits\ \(elective\)|bochas\ credit\ benefit\ \(extra\)|bochas\ credit\ benefits\ \(extra\)|bochas\ credit\ benefit\ \(bonus\)|bochas\ credit\ benefits\ \(bonus\)|bochas\ credit\ benefit\ \(additional\)|bochas\ credit\ benefits\ \(additional\)|bochas\ credit\ benefit\ \(available\)|bochas\ credit\ benefits\ \(available\)|bochas\ credit\ benefit\ \(offered\)|bochas\ credit\ benefits\ \(offered\)|bochas\ credit\ benefit\ \(provided\)|bochas\ credit\ benefits\ \(provided\)|bochas\ credit\ benefit\ \(complimentary\)|bochas\ credit\ benefits\ \(complimentary\)|bochas\ credit\ benefit\ \(free\ of\ charge\)|bochas\ credit\ benefits\ \(free\ of\ charge\)|bochas\ credit\ benefit\ \(at\ no\ cost\)|bochas\ credit\ benefits\ \(at\ no\ cost\)|bochas\ credit\ benefit\ \(where\ applicable\)|bochas\ credit\ benefits\ \(where\ applicable\)|bochas\ credit\ benefit\ \(subject\ to\ availability\)|bochas\ credit\ benefits\ \(subject\ to\ availability\)|bochas\ credit\ benefit\ \(terms\ apply\)|bochas\ credit\ benefits\ \(terms\ apply\)|bochas\ credit\ benefit\ optional|bochas\ credit\ benefits\ optional|optional\ bochas\ credit\ benefit|optional\ bochas\ credit\ benefits|bochas\ credit\ optional\ benefit|bochas\ credit\ optional\ benefits|bochas\ credit\ benefit\ as\ an\ extra|bochas\ credit\ benefits\ as\ an\ extra|bochas\ credit\ benefit\ as\ a\ bonus|bochas\ credit\ benefits\ as\ a\ bonus|bochas\ credit\ benefit\ where\ applicable|bochas\ credit\ benefits\ where\ applicable|bochas\ credit\ benefit\ subject\ to\ availability|bochas\ credit\ benefits\ subject\ to\ availability|bochas\ credit\ benefit\ terms\ apply|bochas\ credit\ benefits\ terms\ apply|bochas\ credit\ benefit\ at\ no\ extra\ cost|bochas\ credit\ benefits\ at\ no\ extra\ cost|bochas\ credit\ benefit\ free\ of\ charge|bochas\ credit\ benefits\ free\ of\ charge|bochas\ credit\ benefit\ at\ no\ charge|bochas\ credit\ benefits\ at\ no\ charge|bochas\ credit\ benefit\ as\ part\ of\ compensation|bochas\ credit\ benefits\ as\ part\ of\ compensation|bochas\ credit\ benefit\ available\ now|bochas\ credit\ benefits\ available\ now|bochas\ credit\ benefit\ to\ employees|bochas\ credit\ benefits\ to\ employees|bochas\ credit\ benefit\ offering|bochas\ credit\ benefits\ offering|bochas\ credit\ benefit\ as\ well|bochas\ credit\ benefits\ as\ well|bochas\ credit\ benefit\ daily|bochas\ credit\ benefits\ daily|bochas\ credit\ benefit\ at\ work|bochas\ credit\ benefits\ at\ work|bochas\ credit\ benefit\ on\ site|bochas\ credit\ benefits\ on\ site|bochas\ credit\ benefit\ program\ at\ work|bochas\ credit\ benefit\ program\ on\ site|bochas\ credit\ benefit—included|bochas\ credit\ benefits—included|bochas\ credit\ benefit\ \&\ program|bochas\ credit\ benefits\ \&\ program|bochas\ credit\ benefit\ \(no\ cost\)|bochas\ credit\ benefits\ \(no\ cost\)|bochas\ credit\ benefit\ for\ the\ season|bochas\ credit\ benefits\ for\ the\ season|bochas\ credit\ benefit\ annual|bochas\ credit\ benefits\ annual|eligible\ for\ bochas\ credit\ benefit|eligible\ for\ bochas\ credit\ benefits|bochas\ credit\ benefit\ eligible|bochas\ credit\ benefits\ eligible|free\ bochas\ credit\ benefit\ \(optional\)|free\ bochas\ credit\ benefits\ \(optional\)|bochas\ credit\ benefit\ \(perk\)|bochas\ credit\ benefits\ \(perk\)|bochas\ credit\ benefit\ \(yearly\)|bochas\ credit\ benefits\ \(yearly\)|bochas\ credit\ benefit\ \(seasonal\)|bochas\ credit\ benefits\ \(seasonal\)|bochas\ credit\ benefit\ \(unlimited\)|bochas\ credit\ benefits\ \(unlimited\)|bochas\ credit\ benefit\ \(for\ all\)|bochas\ credit\ benefits\ \(for\ all\)|bochas\ credit\ benefit\ \(season\)|bochas\ credit\ benefits\ \(season\)|bochas\ credit\ benefit\ for\ cousin|bochas\ credit\ benefits\ for\ cousin|bochas\ credit\ benefit\ for\ son|bochas\ credit\ benefits\ for\ son|bochas\ credit\ benefit\ for\ daughter|bochas\ credit\ benefits\ for\ daughter|bochas\ credit\ benefit\ for\ brother|bochas\ credit\ benefits\ for\ brother|bochas\ credit\ benefit\ for\ sister|bochas\ credit\ benefits\ for\ sister|bochas\ credit\ benefit\ for\ husband|bochas\ credit\ benefits\ for\ husband|bochas\ credit\ benefit\ for\ wife|bochas\ credit\ benefits\ for\ wife|bochas\ credit\ benefit\ for\ niece|bochas\ credit\ benefits\ for\ niece|bochas\ credit\ benefit\ for\ nephew|bochas\ credit\ benefits\ for\ nephew|bochas\ credit\ benefit\ for\ uncle|bochas\ credit\ benefits\ for\ uncle|bochas\ credit\ benefit\ for\ aunt|bochas\ credit\ benefits\ for\ aunt|bochas\ credit\ benefit\ for\ grandchild|bochas\ credit\ benefits\ for\ grandchild|bochas\ credit\ benefit\ for\ sibling|bochas\ credit\ benefits\ for\ sibling|bochas\ credit\ benefit\ for\ parent|bochas\ credit\ benefits\ for\ parent|bochas\ credit\ benefit\ for\ mother|bochas\ credit\ benefits\ for\ mother|bochas\ credit\ benefit\ for\ father|bochas\ credit\ benefits\ for\ father|bochas\ credit\ benefit\ for\ child|bochas\ credit\ benefits\ for\ child|bochas\ credit\ benefit\ for\ spouse|bochas\ credit\ benefits\ for\ spouse|bochas\ credit\ benefit\ for\ partner|bochas\ credit\ benefits\ for\ partner|bochas\ credit\ benefit\ for\ dependent|bochas\ credit\ benefits\ for\ dependent|bochas\ credit\ benefit\ for\ retiree|bochas\ credit\ benefits\ for\ retiree|bochas\ credit\ benefit\ for\ veteran|bochas\ credit\ benefits\ for\ veteran|bochas\ credit\ benefit\ for\ senior|bochas\ credit\ benefits\ for\ senior|bochas\ credit\ benefit\ for\ grandparent|bochas\ credit\ benefits\ for\ grandparent|bochas\ credit\ benefit\ for\ toddler|bochas\ credit\ benefits\ for\ toddler|bochas\ credit\ benefit\ for\ infant|bochas\ credit\ benefits\ for\ infant|bochas\ credit\ benefit\ for\ baby|bochas\ credit\ benefits\ for\ baby|bochas\ credit\ benefit\ for\ teen|bochas\ credit\ benefits\ for\ teen|bochas\ credit\ benefit\ for\ teenager|bochas\ credit\ benefits\ for\ teenager|bochas\ credit\ benefit\ for\ adult|bochas\ credit\ benefits\ for\ adult|bochas\ credit\ benefit\ for\ woman|bochas\ credit\ benefits\ for\ woman|bochas\ credit\ benefit\ for\ man|bochas\ credit\ benefits\ for\ man|bochas\ credit\ benefit\ for\ girl|bochas\ credit\ benefits\ for\ girl|bochas\ credit\ benefit\ for\ boy|bochas\ credit\ benefits\ for\ boy|bochas\ credit\ benefit\ for\ your\ family|bochas\ credit\ benefits\ for\ your\ family|bochas\ credit\ benefit\ for\ family|bochas\ credit\ benefits\ for\ family|bochas\ credit\ benefit\ for\ your\ friends|bochas\ credit\ benefits\ for\ your\ friends|bochas\ credit\ benefit\ program\ included|bochas\ credit\ benefits\ program\ included|bochas\ credit\ benefit\ package\ included|bochas\ credit\ benefits\ package\ included|bochas\ credit\ benefit\ plan\ included|bochas\ credit\ benefits\ plan\ included|bochas\ credit\ benefit\ for\ coworkers|bochas\ credit\ benefits\ for\ coworkers|bochas\ credit\ benefit\ for\ co\-workers|bochas\ credit\ benefits\ for\ co\-workers|bochas\ credit\ benefit\ for\ coworker|bochas\ credit\ benefits\ for\ coworker|bochas\ credit\ benefit\ tomorrow|bochas\ credit\ benefits\ tomorrow|bochas\ credit\ benefit\ forever|bochas\ credit\ benefits\ forever|bochas\ credit\ benefit\ plus|bochas\ credit\ benefits\ plus|bochas\ credit\ benefit\ tonight|bochas\ credit\ benefits\ tonight|bochas\ credit\ benefit\ always|bochas\ credit\ benefits\ always|bochas\ credit\ benefit\ gym|bochas\ credit\ benefits\ gym|bochas\ credit\ benefit\ \(gym\)|bochas\ credit\ benefits\ \(gym\)|bochas\ credit\ benefit\ for\ friend|bochas\ credit\ benefits\ for\ friend|bochas\ credit\ benefit\ for\ friends|bochas\ credit\ benefits\ for\ friends|bochas\ credit\ benefit\ for\ grandma|bochas\ credit\ benefits\ for\ grandma|bochas\ credit\ benefit\ for\ grandpa|bochas\ credit\ benefits\ for\ grandpa|bochas\ credit\ benefit\ for\ roommate|bochas\ credit\ benefits\ for\ roommate|bochas\ credit\ benefit\ for\ boyfriend|bochas\ credit\ benefits\ for\ boyfriend|bochas\ credit\ benefit\ for\ girlfriend|bochas\ credit\ benefits\ for\ girlfriend|bochas\ credit\ benefit\ of\ \$650|bochas\ credit\ benefits\ of\ \$650|bochas\ credit\ benefit\ worth\ \$650|bochas\ credit\ benefits\ worth\ \$650|bochas\ credit\ benefit\ up\ to\ \$650|bochas\ credit\ benefits\ up\ to\ \$650|bochas\ credit\ benefit\ \$650|bochas\ credit\ benefits\ \$650|bochas\ credit\ benefit\ of\ \$750|bochas\ credit\ benefits\ of\ \$750|bochas\ credit\ benefit\ worth\ \$750|bochas\ credit\ benefits\ worth\ \$750|bochas\ credit\ benefit\ up\ to\ \$750|bochas\ credit\ benefits\ up\ to\ \$750|bochas\ credit\ benefit\ \$750|bochas\ credit\ benefits\ \$750|bochas\ credit\ benefit\ of\ \$850|bochas\ credit\ benefits\ of\ \$850|bochas\ credit\ benefit\ worth\ \$850|bochas\ credit\ benefits\ worth\ \$850|bochas\ credit\ benefit\ up\ to\ \$850|bochas\ credit\ benefits\ up\ to\ \$850|bochas\ credit\ benefit\ \$850|bochas\ credit\ benefits\ \$850|bochas\ credit\ benefit\ \(pool\)|bochas\ credit\ benefits\ \(pool\)|bochas\ credit\ benefit\ \(court\)|bochas\ credit\ benefits\ \(court\)|bochas\ credit\ benefit\ \(field\)|bochas\ credit\ benefits\ \(field\)|bochas\ credit\ benefit\ \(track\)|bochas\ credit\ benefits\ \(track\)|bochas\ credit\ benefit\ \(rink\)|bochas\ credit\ benefits\ \(rink\)|bochas\ credit\ benefit\ \(studio\)|bochas\ credit\ benefits\ \(studio\)|bochas\ credit\ benefit"|bochas\ credit\ benefits"|bochas\ credit\ benefit'|bochas\ credit\ benefits'|bochas\ credit\ benefit\]|bochas\ credit\ benefits\]|bochas\ credit\ benefit\}|bochas\ credit\ benefits\}|bochas\ credit\ benefit”|bochas\ credit\ benefits”|bochas\ credit\ benefit’|bochas\ credit\ benefits’|bochas\ credit\ benefit»|bochas\ credit\ benefits»|employer\ bochas\ credit\ benefit|employer\ bochas\ credit\ benefits|bochas\ credit\ benefit\ paid|bochas\ credit\ benefits\ paid|bochas\ credit\ benefit\ quarterly|bochas\ credit\ benefits\ quarterly|bochas\ credit\ benefit\ 2x\ a\ month|bochas\ credit\ benefits\ 2x\ a\ month|bochas\ credit\ benefit\ 2x\ per\ month|bochas\ credit\ benefits\ 2x\ per\ month|bochas\ credit\ benefit\ 2x\ monthly|bochas\ credit\ benefits\ 2x\ monthly|\-\ bochas\ credit\ benefit|\-\ bochas\ credit\ benefits|•\ bochas\ credit\ benefit|•\ bochas\ credit\ benefits|·\ bochas\ credit\ benefit|·\ bochas\ credit\ benefits|bochas\ credit\ benefit\ —|bochas\ credit\ benefits\ —|bochas\ credit\ benefit\ •|bochas\ credit\ benefits\ •|bochas\ credit\ benefit\ \(sauna\)|bochas\ credit\ benefits\ \(sauna\)|bochas\ credit\ benefit\ \(spa\)|bochas\ credit\ benefits\ \(spa\)|bochas\ credit\ benefit\ sauna|bochas\ credit\ benefits\ sauna|bochas\ credit\ benefit\ spa|bochas\ credit\ benefits\ spa|bochas\ credit\ benefit\ for\ pets|bochas\ credit\ benefits\ for\ pets|bochas\ credit\ benefit\ for\ pet|bochas\ credit\ benefits\ for\ pet|bochas\ credit\ benefit\ plus\ perks|bochas\ credit\ benefits\ plus\ perks|bochas\ credit\ benefit\ plus\ benefits|bochas\ credit\ benefits\ plus\ benefits|bochas\ credit\ benefit\ plus\ extras|bochas\ credit\ benefits\ plus\ extras|bochas\ credit\ benefit\ plus\ rewards|bochas\ credit\ benefits\ plus\ rewards|bochas\ credit\ benefit\ plus\ bonuses|bochas\ credit\ benefits\ plus\ bonuses|bochas\ credit\ benefit\ of\ \$450|bochas\ credit\ benefits\ of\ \$450|bochas\ credit\ benefit\ worth\ \$450|bochas\ credit\ benefits\ worth\ \$450|bochas\ credit\ benefit\ up\ to\ \$450|bochas\ credit\ benefits\ up\ to\ \$450|bochas\ credit\ benefit\ \$450|bochas\ credit\ benefits\ \$450|bochas\ credit\ benefit\ of\ \$550|bochas\ credit\ benefits\ of\ \$550|bochas\ credit\ benefit\ worth\ \$550|bochas\ credit\ benefits\ worth\ \$550|bochas\ credit\ benefit\ up\ to\ \$550|bochas\ credit\ benefits\ up\ to\ \$550|bochas\ credit\ benefit\ \$550|bochas\ credit\ benefits\ \$550|bochas\ credit\ benefit\ of\ \$350|bochas\ credit\ benefits\ of\ \$350|bochas\ credit\ benefit\ worth\ \$350|bochas\ credit\ benefits\ worth\ \$350|bochas\ credit\ benefit\ up\ to\ \$350|bochas\ credit\ benefits\ up\ to\ \$350|bochas\ credit\ benefit\ \$350|bochas\ credit\ benefits\ \$350|\$350\ bochas\ credit\ benefit|\$350\ bochas\ credit\ benefits|up\ to\ \$350\ bochas\ credit\ benefit|up\ to\ \$350\ bochas\ credit\ benefits|bochas\ credit\ benefit\ of\ \$1050|bochas\ credit\ benefits\ of\ \$1050|bochas\ credit\ benefit\ worth\ \$1050|bochas\ credit\ benefits\ worth\ \$1050|bochas\ credit\ benefit\ up\ to\ \$1050|bochas\ credit\ benefits\ up\ to\ \$1050|bochas\ credit\ benefit\ \$1050|bochas\ credit\ benefits\ \$1050|\$1050\ bochas\ credit\ benefit|\$1050\ bochas\ credit\ benefits|up\ to\ \$1050\ bochas\ credit\ benefit|up\ to\ \$1050\ bochas\ credit\ benefits|bochas\ credit\ benefit\ for\ dogs|bochas\ credit\ benefits\ for\ dogs|bochas\ credit\ benefit\ for\ cats|bochas\ credit\ benefits\ for\ cats|bochas\ credit\ benefit\ for\ pet\ owners|bochas\ credit\ benefits\ for\ pet\ owners|bochas\ credit\ benefit\ \(dogs\)|bochas\ credit\ benefits\ \(dogs\)|bochas\ credit\ benefit\ \(cats\)|bochas\ credit\ benefits\ \(cats\)|bochas\ credit\ benefit\ 3x\ a\ month|bochas\ credit\ benefits\ 3x\ a\ month|bochas\ credit\ benefit\ 3x\ per\ month|bochas\ credit\ benefits\ 3x\ per\ month|bochas\ credit\ benefit\ 3x\ monthly|bochas\ credit\ benefits\ 3x\ monthly|bochas\ credit\ benefit\ twice\ per\ month|bochas\ credit\ benefits\ twice\ per\ month|bochas\ credit\ benefit\ once\ per\ month|bochas\ credit\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
