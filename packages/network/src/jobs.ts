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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:balboa\ pass\ benefit|balboa\ pass\ benefit\ program|balboa\ pass\ provided\ benefit|balboa\ pass\ allowance\ benefit|balboa\ pass\ stipend\ benefit|balboa\ pass\ coverage\ benefit|balboa\ pass\ perk\ benefit\ program|balboa\ pass\ access\ benefit\ program|balboa\ pass\ benefit\ provided|employee\ balboa\ pass\ benefit|balboa\ pass\ benefit\ program\ provided|balboa\ pass\ benefits|balboa\ pass\ benefit\ included|balboa\ pass\ benefit\ package|includes\ balboa\ pass\ benefit|free\ balboa\ pass\ benefit|balboa\ pass\ benefit\-program|balboa\-pass\ benefit\-program|balboa\ pass\ benefit\ plan|balboa\ pass\ benefit\ offered|balboa\ pass\ benefits\ program|balboa\ pass\-benefit|balboa\-pass\ benefit|balboa\-pass\-benefit|balboa\ pass\-benefit\ program|balboa\ pass\ benefits\ package|employee\ balboa\ pass\ benefits|balboa\ pass\ benefits\ included|balboa\-pass\ benefits|balboa\ pass\ benefits\ plan|balboa\ pass\ benefits\ offered|includes\ balboa\ pass\ benefits|free\ balboa\ pass\ benefits|a\ balboa\ pass\ benefit|the\ balboa\ pass\ benefit|\(balboa\ pass\ benefit\)|balboa\ pass\ benefit\?|balboa\ pass\ benefit:|balboa\ pass\ benefits\ program\ provided|balboa–pass\ benefit|a\ balboa\ pass\ benefits|the\ balboa\ pass\ benefits|free\ balboa\ pass\ benefits\ program|includes\ balboa\ pass\ benefit\ program|free\ balboa\ pass\ benefit\ program|balboa\ pass\ benefit\ available|balboa\ pass\ benefits\ available|employee\ balboa\ pass\ benefits\ program|our\ balboa\ pass\ benefit|with\ balboa\ pass\ benefit|balboa\ pass–benefit|balboa\ pass\ benefit\ for\ employees|balboa\ pass\ benefits\ for\ employees|balboa\ pass\ benefit\ for\ all\ employees|balboa\ pass\ benefits\ for\ all\ employees|balboa\ pass\ benefit\ for\ staff|balboa\ pass\ benefits\ for\ staff|balboa\ pass\ benefit\ for\ all\ staff|balboa\ pass\ benefits\ for\ all\ staff|balboa—pass\ benefit|balboa\ pass—benefit|balboa—pass\ benefits|balboa\ pass—benefits|balboa–pass\ benefits|balboa\ pass–benefits|balboa\ pass\-benefits|balboa\-pass\-benefits|balboa\ pass\-benefits\ program|balboa\-pass\ benefits\ program|balboa\-pass\ benefit\ program|balboa\-pass\ benefit\ plan|balboa\-pass\ benefits\ plan|balboa\ pass\ benefit\ programs|balboa\ pass\ benefits\ programs|balboa\ pass\ benefits\-program|balboa–pass\ benefit\ program|balboa—pass\ benefit\ program|a\ balboa\ pass\ benefit\ program|the\ balboa\ pass\ benefit\ program|a\ balboa\ pass\ benefits\ program|balboa–pass–benefit|balboa–pass–benefits|balboa—pass—benefit|balboa\ pass\ benefit\ for\ team|balboa\ pass\ benefits\ for\ team|balboa\ pass\ benefit\ for\ the\ team|balboa\ pass\ benefits\ for\ the\ team|including\ balboa\ pass\ benefit|including\ balboa\ pass\ benefits|includes\ a\ balboa\ pass\ benefit|includes\ the\ balboa\ pass\ benefit|including\ a\ balboa\ pass\ benefit|including\ the\ balboa\ pass\ benefit|your\ balboa\ pass\ benefit|balboa\ pass\ benefit\ packages|balboa\ pass\ benefit\ plans|balboa\ pass\ benefits\ packages|balboa\ pass\ benefits\ plans|balboa\ pass\ benefit\ for\ everyone|balboa\ pass\ benefits\ for\ everyone|balboa\ pass\ benefit\ for\ members|balboa\ pass\ benefit\ for\ workers|balboa—pass—benefits|balboa\ pass\ benefit\ for\ team\ members|balboa\ pass\ benefits\ for\ team\ members|balboa\ pass\ benefit\ for\ the\ team\ members|balboa\ pass\ benefit\ for\ all\ team\ members|balboa\ pass\ benefit\ for\ colleagues|balboa\ pass\ benefits\ for\ colleagues|balboa\ pass\ benefit\ for\ teammates|balboa\ pass\ benefits\ for\ teammates|balboa\ pass\ benefits\ for\ workers|balboa\ pass\ benefit\ for\ all\ workers|balboa\ pass\ benefit\ for\ personnel|balboa\ pass\ benefits\ for\ personnel|balboa\ pass\ benefits\ for\ all\ workers|balboa\ pass\ benefit\ for\ all\ colleagues|balboa\ pass\ benefits\ for\ all\ colleagues|balboa\ pass\ benefit\ for\ all\ teammates|balboa\ pass\ benefits\ for\ all\ teammates|balboa\ pass\ benefit\ for\ all\ personnel|balboa\ pass\ benefits\ for\ all\ personnel|balboa\ pass\ benefits\ for\ all\ members|balboa\ pass\ benefit\ for\ all\ members|balboa\ pass\ benefit\ program\ for\ employees|balboa\ pass\ benefits\ program\ for\ employees|balboa\ pass\ benefit\ plan\ for\ staff|balboa\ pass\ benefits\ plan\ for\ staff|balboa\ pass\ benefit\ program\ for\ staff|balboa\ pass\ benefit\ plan\ for\ employees|balboa\ pass\ benefits\ program\ for\ staff|balboa\ pass\ benefits\ plan\ for\ employees|balboa\ pass\ benefit\ for\ our\ staff|balboa\ pass\ benefits\ for\ our\ staff|balboa\ pass\ benefit\ for\ our\ team|balboa\ pass\ benefits\ for\ our\ team|balboa\ pass\ benefit\ for\ our\ employees|employee\ balboa\ pass\ benefit\ program|employee\ balboa\ pass\ benefit\ plan|employees\ balboa\ pass\ benefit\ program|staff\ balboa\ pass\ benefit\ program|monthly\ balboa\ pass\ benefit|monthly\ balboa\ pass\ benefits|monthly\ balboa\ pass\ benefit\ program|monthly\ balboa\ pass\ benefits\ program|monthly\ balboa\ pass\ benefit\ plan|monthly\ balboa\ pass\ benefits\ plan|free\ balboa\ pass\ benefit\ plan|free\ balboa\ pass\ benefits\ plan|balboa\ pass\ benefit\ plan\ provided|balboa\ pass\ benefits\ plan\ provided|balboa\ pass\ benefit\ package\ provided|our\ balboa\ pass\ benefits|balboa\-pass\ benefit\ for\ staff|balboa\-pass\ benefits\ for\ staff|balboa\-pass\ benefit\ for\ employees|balboa\-pass\ benefit\ for\ team|balboa\-pass\ benefit\ for\ all\ employees|balboa\-pass\ benefit\ for\ all\ staff|balboa\ pass\ benefit\ for\ contractors|balboa\ pass\ benefits\ for\ contractors|balboa\ pass\ benefit\ scheme|balboa\ pass\ benefits\ scheme|a\ balboa\-pass\-benefit|a\ balboa\-pass\ benefit|a\ balboa\ pass\-benefit|the\ balboa\-pass\-benefit|the\ balboa\-pass\ benefits|the\ balboa\ pass\-benefits|the\ balboa\-pass\-benefits|balboa\-pass\ benefits\ programs|balboa\-pass\-benefits\ programs|balboa\ pass\-benefits\ programs|annual\ balboa\ pass\ benefit|annual\ balboa\ pass\ benefits|annual\ balboa\ pass\ benefit\ program|annual\ balboa\ pass\ benefit\ plan|balboa\ pass\ benefit\ for\ interns|balboa\ pass\ benefits\ for\ interns|balboa\ pass\ benefit\ program\ for\ interns|generous\ balboa\ pass\ benefit|generous\ balboa\ pass\ benefits|balboa\ pass\ benefit\ for\ you|balboa\ pass\ benefits\ for\ you|with\ a\ balboa\ pass\ benefit|with\ a\ balboa\ pass\ benefits|balboa\ pass\ benefit\ program\ for\ team|balboa\ pass\ benefits\ program\ for\ team|balboa\ pass\ benefit\ plan\ for\ team|balboa\ pass\ benefits\ plan\ for\ team|balboa\ pass\ benefit\ program\ for\ the\ team|balboa\ pass\ benefit\ plan\ for\ the\ team|balboa\ pass\ benefit\ program\ for\ our\ team|balboa\ pass\ benefit\ plan\ for\ our\ team|balboa\ pass\ benefit\ package\ for\ team|balboa\ pass\ benefits\ package\ for\ team|balboa\ pass\ benefit\ programs\ for\ team|balboa\ pass\ benefit\ plans\ for\ team|balboa\ pass\ benefit\ for\ new\ hires|balboa\ pass\ benefits\ for\ new\ hires|balboa\ pass\ benefit\ program\ for\ new\ hires|quarterly\ balboa\ pass\ benefit|quarterly\ balboa\ pass\ benefits|quarterly\ balboa\ pass\ benefit\ program|quarterly\ balboa\ pass\ benefit\ plan|balboa\ passs\ benefit|balboa\ passs\ benefits|balboa\ pass\ benefit\ monthly|balboa\ pass\ benefits\ monthly|wellness\ balboa\ pass\ benefit|balboa\ pass\ benefit\.\.\.|balboa\ pass\ benefit\ program\ for\ all\ employees|balboa\ pass\ benefit\ plan\ for\ all\ staff|balboa\ pass\ benefit\ package\ for\ employees|balboa\ pass\ benefit\ program\ for\ contractors|balboa\ pass\ benefit\ scheme\ for\ employees|balboa\ pass\ benefit\ available\ for\ employees|balboa\ pass\ benefit\ included\ for\ staff|balboa\ pass\ benefit\ stipend|balboa\ pass\ benefit\ of\ \$100|balboa\ pass\ benefits\ program\ for\ all\ employees|balboa\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ balboa\ pass\ benefit|free\ monthly\ balboa\ pass\ benefits|monthly\ free\ balboa\ pass\ benefit|free\ weekly\ balboa\ pass\ benefit|free\ annual\ balboa\ pass\ benefit|free\ quarterly\ balboa\ pass\ benefit|weekly\ balboa\ pass\ benefit|weekly\ balboa\ pass\ benefits|daily\ balboa\ pass\ benefit|daily\ balboa\ pass\ benefits|generous\ balboa\ pass\ benefit\ program|generous\ balboa\ pass\ benefits\ program|generous\ balboa\ pass\ benefit\ plan|generous\ balboa\ pass\ benefit\ package|monthly\ balboa\ pass\ benefit\ package|monthly\ balboa\ pass\ benefits\ package|annual\ balboa\ pass\ benefit\ package|quarterly\ balboa\ pass\ benefit\ package|weekly\ balboa\ pass\ benefit\ package|monthly\ balboa\ pass\ stipend\ benefit|balboa\ pass\ benefit\ entitlement|balboa\ pass\ benefits\ entitlement|balboa\ pass\ benefit\ offer|balboa\ pass\ benefits\ offer|balboa\ pass\ benefit\ perk|balboa\ pass\ benefits\ perk|balboa\ pass\ benefit\ available\ for\ staff|balboa\ pass\ benefit\ \(included\)|balboa\ pass\ benefits\ \(included\)|free\ balboa\ pass\ benefit\ for\ staff|free\ balboa\ pass\ benefits\ for\ staff|free\ balboa\ pass\ benefit\ for\ employees|free\ balboa\ pass\ benefits\ for\ employees|free\ balboa\ pass\ benefit\ for\ team|free\ balboa\ pass\ benefit\ for\ all\ staff|free\ balboa\ pass\ benefit\ for\ our\ staff|free\ balboa\ pass\ benefit\ for\ our\ team|our\ balboa\ pass\ benefit\ program|our\ balboa\ pass\ benefits\ program|our\ balboa\ pass\ benefit\ plan|our\ balboa\ pass\ benefits\ plan|our\ balboa\ pass\ benefit\ package|our\ balboa\ pass\ benefits\ package|your\ balboa\ pass\ benefit\ program|your\ balboa\ pass\ benefit\ plan|balboa\ pass\ benefit\ for\ remote\ staff|balboa\ pass\ benefits\ for\ remote\ staff|balboa\ pass\ benefit\ for\ remote\ employees|balboa\ pass\ benefits\ for\ remote\ employees|balboa\ pass\ benefit\ for\ remote\ team|balboa\ pass\ benefit\ for\ remote\ workers|balboa\ pass\ benefit\ for\ remote\ team\ members|remote\ balboa\ pass\ benefit|remote\ balboa\ pass\ benefits|remote\ balboa\ pass\ benefit\ program|balboa\ pass\ benefit\ for\ hybrid\ staff|balboa\ pass\ benefit\ for\ hybrid\ employees|hybrid\ balboa\ pass\ benefit|balboa\ pass\ benefit\ for\ on\-site\ staff|staff\ balboa\ pass\ benefit|staff\ balboa\ pass\ benefits|balboa\ pass\ benefit\ schemes|balboa\ pass\ benefits\ schemes|balboa\ pass\ benefit\ of\ \$50|balboa\ pass\ benefits\ of\ \$50|balboa\ pass\ benefit\ of\ \$25|balboa\ pass\ benefit\ of\ \$200|monthly\ free\ balboa\ pass\ benefits|free\ monthly\ balboa\ pass\ benefit\ program|with\ balboa\ pass\ benefits|with\ the\ balboa\ pass\ benefit|with\ the\ balboa\ pass\ benefits|our\ balboa\ pass\ benefit\ for\ staff|our\ balboa\ pass\ benefits\ for\ staff|our\ balboa\ pass\ benefit\ for\ employees|our\ balboa\ pass\ benefit\ for\ team|your\ balboa\ pass\ benefit\ for\ staff|balboa\ pass\ benefits\ provided|balboa\ pass\ benefit\ provided\ for\ staff|weekly\ balboa\ pass\ benefit\ program|weekly\ balboa\ pass\ benefits\ program|weekly\ balboa\ pass\ benefit\ plan|daily\ balboa\ pass\ benefit\ program|balboa\ pass\ benefit\ for\ part\-timers|balboa\ pass\ benefits\ for\ part\-timers|balboa\ pass\ benefit\ for\ part\-time\ staff|balboa\ pass\ benefit\ for\ full\-time\ staff|complimentary\ balboa\ pass\ benefit|complimentary\ balboa\ pass\ benefits|balboa\ pass\ benefit\ for\ vendors|balboa\ pass\ benefits\ for\ vendors|balboa\ pass\ benefit\ onsite|balboa\ pass\ benefits\ onsite|balboa\ pass\ benefit\ on\-site|balboa\ pass\ benefit\ for\ seasonal\ staff|balboa\ pass\ benefits\ for\ seasonal\ staff|balboa\ pass\ benefit\ for\ temporary\ staff|balboa\ pass\ benefits\ for\ temporary\ staff|balboa\ pass\ benefit\ for\ contract\ staff|balboa\ pass\ benefits\ for\ contract\ staff|balboa\ pass\ benefits\ for\ on\-site\ staff|balboa\ pass\ benefits\ for\ on\-site\ employees|balboa\ pass\ benefits\ for\ hybrid\ staff|balboa\ pass\ benefits\ for\ hybrid\ employees|balboa\ pass\ benefit\ for\ hybrid\ team|balboa\ pass\ benefits\ for\ hybrid\ team|balboa\ pass\ benefits\ for\ remote\ workers|balboa\ pass\ benefit\ for\ on\-site\ team|balboa\ pass\ benefits\ for\ on\-site\ team|balboa\ pass\ benefit\ for\ on\-site\ workers|balboa\ pass\ benefits\ for\ on\-site\ workers|balboa\ pass\ benefit\ included\ for\ everyone|balboa\ pass\ benefits\ included\ for\ everyone|balboa\ pass\ benefit\ \(free\)|balboa\ pass\ benefits\ \(free\)|balboa\ pass\ benefit\ for\ seasonal\ employees|balboa\ pass\ benefit\ for\ temporary\ employees|seasonal\ balboa\ pass\ benefit|temporary\ balboa\ pass\ benefit|balboa\ pass\ benefit\ for\ seasonal\ workers|balboa\ pass\ benefits\ for\ seasonal\ workers|balboa\ pass\ benefit\ for\ contract\ workers|balboa\ pass\ benefits\ for\ contract\ workers|balboa\ pass\ benefit\ for\ hybrid\ workers|balboa\ pass\ benefits\ for\ hybrid\ workers|balboa\ pass\ benefit\ options|balboa\ pass\ benefits\ options|balboa\ pass\ benefit\ option|balboa\ pass\ benefit\ for\ volunteers|balboa\ pass\ benefits\ for\ volunteers|balboa\ pass\ benefits\?|balboa\ pass\ benefits:|balboa\ pass\ benefits\.|balboa\ pass\ benefits!|balboa\ pass\ benefits\)|balboa\ pass\ benefit\ included\ for\ all|employees\ balboa\ pass\ benefit|employees\ balboa\ pass\ benefits|a\ balboa\ pass\ benefit\ for\ employees|a\ balboa\ pass\ benefit\ for\ staff|the\ balboa\ pass\ benefit\ for\ employees|the\ balboa\ pass\ benefit\ for\ staff|balboa\ pass\ benefit\ for\ the\ whole\ team|balboa\ pass\ benefits\ for\ the\ whole\ team|balboa\ pass\ benefit\ for\ everybody|balboa\ pass\ benefits\ for\ everybody|paid\ balboa\ pass\ benefit|paid\ balboa\ pass\ benefits|balboa\ pass\ benefit\ reimbursement|balboa\ pass\ benefits\ reimbursement|balboa\ pass\ benefit\ for\ new\ staff|balboa\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ balboa\ pass\ benefit|includes\ generous\ balboa\ pass\ benefit|balboa\ pass\ benefit\ for\ new\ employees|balboa\ pass\ benefits\ for\ new\ employees|balboa\ pass\ benefit\ for\ all|balboa\ pass\ benefits\ for\ all|balboa\ pass\ benefit\ for\ the\ staff|balboa\ pass\ benefits\ for\ the\ staff|balboa\ pass\ benefit\ for\ the\ employees|balboa\ pass\ benefits\ for\ the\ employees|balboa\ pass\ benefit\ for\ people|balboa\ pass\ benefits\ for\ people|balboa\ pass\ benefit\ for\ the\ office|balboa\ pass\ benefits\ for\ the\ office|offers\ balboa\ pass\ benefit|offers\ balboa\ pass\ benefits|balboa\ pass\ benefit\ at\ no\ cost|balboa\ pass\ benefits\ at\ no\ cost|balboa\ pass\ benefit\ annually|balboa\ pass\ benefits\ annually|balboa\ pass\ benefit\ yearly|balboa\ pass\ benefits\ yearly|balboa\ pass\ benefit\ for\ staff\ members|balboa\ pass\ benefits\ for\ staff\ members|balboa\ pass\ benefit\ of\ \$75|balboa\ pass\ benefit\ of\ \$150|balboa\ pass\ benefit\ of\ \$1000|yearly\ balboa\ pass\ benefit|yearly\ balboa\ pass\ benefits|we\ offer\ a\ balboa\ pass\ benefit|we\ offer\ balboa\ pass\ benefit|balboa\ pass\ benefit\ applies|balboa\ pass\ benefits\ apply|balboa\ pass\ benefit\ eligibility|balboa\ pass\ benefits\ eligibility|balboa\ pass\ benefit\ for\ freelancers|balboa\ pass\ benefits\ for\ freelancers|balboa\ pass\ benefit\ for\ gig\ workers|balboa\ pass\ benefit\ for\ shift\ workers|balboa\ pass\ benefit\ for\ night\ staff|balboa\ pass\ benefit\ for\ weekend\ staff|balboa\ pass\ benefit\ for\ hourly\ staff|balboa\ pass\ benefit\ for\ managers|balboa\ pass\ benefit\ for\ directors|balboa\ pass\ benefit\ for\ drivers|balboa\ pass\ benefit\ for\ nurses|balboa\ pass\ benefit\ for\ trainees|balboa\ pass\ benefit\ for\ part\-time\ workers|balboa\ pass\ benefits\ for\ part\-time\ workers|balboa\ pass\ benefit\ for\ full\-time\ workers|balboa\ pass\ benefits\ for\ full\-time\ workers|balboa\ pass\ benefit\ for\ our\ contractors|balboa\ pass\ benefits\ for\ our\ contractors|balboa\ pass\ benefit\ of\ \$250|balboa\ pass\ benefit\ of\ \$300|balboa\ pass\ benefit\ worth\ \$100|balboa\ pass\ benefit\ worth\ \$500|balboa\ pass\ benefit\ up\ to\ \$100|balboa\ pass\ benefits\ up\ to\ \$100|balboa\ pass\ benefit\ \(monthly\)|balboa\ pass\ benefits\ \(monthly\)|balboa\ pass\ benefit\ \(remote\)|balboa\ pass\ benefit\ \(for\ employees\)|balboa\ pass\ benefit\ subsidy|balboa\ pass\ benefit\ discount|balboa\ pass\ benefit\ voucher|subsidized\ balboa\ pass\ benefit|subsidized\ balboa\ pass\ benefits|company\ balboa\ pass\ benefit|company\ balboa\ pass\ benefits|balboa\ pass\ benefit\ –\ program|balboa\ pass\ benefit\ –\ included|balboa\ pass\ benefit!!|balboa\ pass\ benefits!!|balboa\ pass\ benefit!\?|balboa\ pass\ benefit\ for\ students|balboa\ pass\ benefits\ for\ students|balboa\ pass\ benefit\ for\ learners|balboa\ pass\ benefits\ for\ learners|balboa\ pass\ benefit\ for\ pupils|balboa\ pass\ benefit\ for\ teachers|balboa\ pass\ benefit\ for\ parents|balboa\ pass\ benefit\ for\ graduates|balboa\ pass\ benefit\ for\ alumni|balboa\ pass\ benefit\ for\ a\ student|student\ balboa\ pass\ benefit|student\ balboa\ pass\ benefits|balboa\ pass\ benefit\ credit|balboa\ pass\ benefits\ credit|balboa\ pass\ benefit\ credits|balboa\ pass\ benefit\ worth\ \$250|balboa\ pass\ benefits\ worth\ \$250|balboa\ pass\ benefit\ worth\ \$50|balboa\ pass\ benefit\ worth\ \$200|balboa\ pass\ benefit\ worth\ \$75|balboa\ pass\ benefit\ worth\ \$150|balboa\ pass\ benefit\ of\ \$500|balboa\ pass\ benefits\ of\ \$500|balboa\ pass\ benefit\ up\ to\ \$250|balboa\ pass\ benefits\ up\ to\ \$250|balboa\ pass\ benefit\ allowance|balboa\ pass\ benefits\ allowance|balboa\ pass\ benefit\ cashback|balboa\ pass\ benefit\ rebate|balboa\ pass\ benefit\ refund|balboa\ pass\ benefit\-programs|balboa\ pass\ benefits\-programs|balboa\ pass\ benefit\-plans|balboa\ pass\ benefit\-packages|balboa\ pass\ benefit–program|balboa\ pass\ benefit–programs|balboa\ pass\ benefit–plan|balboa\ pass\ benefit–plans|balboa\ pass\ benefit–package|balboa\ pass\ benefit–packages|balboa\ pass\ benefits–program|balboa\ pass\ benefits–programs|balboa\ pass\ benefit—program|balboa\ pass\ benefit—programs|balboa\ pass\ benefit—plan|balboa\ pass\ benefit—package|balboa\ pass\ benefit\ \(staff\)|balboa\ pass\ benefits\ \(staff\)|balboa\ pass\ benefit\ \(employees\)|balboa\ pass\ benefit\ \(team\)|balboa\ pass\ benefit\ \(all\ staff\)|balboa\ pass\ benefit\ \(everyone\)|balboa\ pass\ benefit\ \(for\ staff\)|no\ balboa\ pass\ benefit|no\ balboa\ pass\ benefits|balboa\ pass\ benefit\ policy|balboa\ pass\ benefits\ policy|balboa\ pass\ benefit\ policies|balboa\ pass\ benefits–plan|balboa\ pass\ benefits–plans|balboa\ pass\ benefits–package|balboa\ pass\ benefits–packages|balboa\ pass\ benefits—program|balboa\ pass\ benefits—programs|balboa\ pass\ benefits—plan|balboa\ pass\ benefits—plans|balboa\ pass\ benefits—package|balboa\ pass\ benefits—packages|balboa\ pass\ benefit—plans|balboa\ pass\ benefit—packages|balboa\ pass\ benefit\-perk|balboa\ pass\ benefit\-perks|balboa\ pass\ benefits\-perk|balboa\ pass\ benefit\-scheme|balboa\ pass\ benefit\-schemes|balboa\ pass\ benefit\-option|balboa\ pass\ benefit\-options|balboa\ pass\ benefit\-policy|balboa\ pass\ benefit\-policies|balboa\ pass\ benefit\-entitlement|balboa\ pass\ benefit\-reimbursement|balboa\ pass\ benefit\-stipend|balboa\ pass\ benefit\-allowance|a\ balboa\ pass\ benefit\ plan|a\ balboa\ pass\ benefit\ plans|a\ balboa\ pass\ benefit\ package|a\ balboa\ pass\ benefit\ packages|a\ balboa\ pass\ benefits\ plan|a\ balboa\ pass\ benefits\ package|a\ balboa\ pass\ benefit\ perk|a\ balboa\ pass\ benefit\ scheme|a\ balboa\ pass\ benefit\ policy|the\ balboa\ pass\ benefit\ plan|the\ balboa\ pass\ benefit\ package|the\ balboa\ pass\ benefits\ plan|the\ balboa\ pass\ benefits\ package|the\ balboa\ pass\ benefit\ perk|the\ balboa\ pass\ benefit\ scheme|balboa\ pass\ benefit\ today|balboa\ pass\ benefits\ today|balboa\ pass\ benefit\ now|balboa\ pass\ benefits\ now|balboa\ pass\ benefit\ plan\ today|balboa\ pass\ benefit\ program\ today|balboa\ pass\ benefit\ of\ \$400|balboa\ pass\ benefits\ of\ \$400|balboa\ pass\ benefit\ worth\ \$400|balboa\ pass\ benefits\ worth\ \$400|balboa\ pass\ benefit\ up\ to\ \$400|balboa\ pass\ benefits\ up\ to\ \$400|balboa\ pass\ benefit\ of\ \$600|balboa\ pass\ benefits\ of\ \$600|balboa\ pass\ benefit\ worth\ \$600|balboa\ pass\ benefits\ worth\ \$600|balboa\ pass\ benefit\ up\ to\ \$600|balboa\ pass\ benefits\ up\ to\ \$600|balboa\ pass\ benefit\ of\ \$800|balboa\ pass\ benefits\ of\ \$800|balboa\ pass\ benefit\ worth\ \$800|balboa\ pass\ benefits\ worth\ \$800|balboa\ pass\ benefit\ up\ to\ \$800|balboa\ pass\ benefits\ up\ to\ \$800|balboa\ pass\ benefit\ for\ dads|balboa\ pass\ benefits\ for\ dads|balboa\ pass\ benefit\ for\ fathers|balboa\ pass\ benefits\ for\ fathers|balboa\ pass\ benefits\ for\ parents|balboa\ pass\ benefit\ for\ crew|balboa\ pass\ benefits\ for\ crew|balboa\ pass\ benefit\ for\ aides|balboa\ pass\ benefits\ for\ aides|balboa\ pass\ benefit\ for\ temps|balboa\ pass\ benefits\ for\ temps|balboa\ pass\ benefit\ for\ helpers|balboa\ pass\ benefits\ for\ helpers|balboa\ pass\ benefit\ for\ apprentices|balboa\ pass\ benefits\ for\ apprentices|balboa\ pass\ benefit\ for\ applicants|balboa\ pass\ benefits\ for\ applicants|balboa\ pass\ benefit\ for\ candidates|balboa\ pass\ benefits\ for\ candidates|balboa\ pass\ benefit\ for\ executives|balboa\ pass\ benefits\ for\ executives|balboa\ pass\ benefit\ bonus|balboa\ pass\ benefits\ bonus|balboa\ pass\ benefit\ grant|balboa\ pass\ benefits\ grant|balboa\ pass\ benefit\ points|balboa\ pass\ benefits\ points|balboa\ pass\ benefit\ reward|balboa\ pass\ benefits\ reward|balboa\ pass\ benefit\ coverage|balboa\ pass\ benefits\ coverage|balboa\ pass\ benefit\ fund|balboa\ pass\ benefits\ fund|balboa\ pass\ benefit\ support|balboa\ pass\ benefits\ support|additional\ balboa\ pass\ benefit|additional\ balboa\ pass\ benefits|extra\ balboa\ pass\ benefit|extra\ balboa\ pass\ benefits|balboa\ pass\ benefit\ \$400|balboa\ pass\ benefits\ \$400|balboa\ pass\ benefit\ \$600|balboa\ pass\ benefits\ \$600|balboa\ pass\ benefit\ \$800|balboa\ pass\ benefits\ \$800|balboa\ pass\ benefit\ \$900|balboa\ pass\ benefits\ \$900|balboa\ pass\ benefit\ of\ \$900|balboa\ pass\ benefits\ of\ \$900|balboa\ pass\ benefit\ worth\ \$900|balboa\ pass\ benefits\ worth\ \$900|balboa\ pass\ benefit\ up\ to\ \$900|balboa\ pass\ benefits\ up\ to\ \$900|balboa\ pass\ benefit\ for\ moms|balboa\ pass\ benefits\ for\ moms|balboa\ pass\ benefit\ for\ mothers|balboa\ pass\ benefits\ for\ mothers|balboa\ pass\ benefit\ for\ kids|balboa\ pass\ benefits\ for\ kids|balboa\ pass\ benefit\ for\ children|balboa\ pass\ benefits\ for\ children|balboa\ pass\ benefit\ for\ seniors|balboa\ pass\ benefits\ for\ seniors|balboa\ pass\ benefit\ for\ retirees|balboa\ pass\ benefits\ for\ retirees|balboa\ pass\ benefit\ for\ veterans|balboa\ pass\ benefits\ for\ veterans|balboa\ pass\ benefit\ for\ spouses|balboa\ pass\ benefits\ for\ spouses|balboa\ pass\ benefit\ for\ partners|balboa\ pass\ benefits\ for\ partners|balboa\ pass\ benefit\ for\ families|balboa\ pass\ benefits\ for\ families|balboa\ pass\ benefit\ for\ dependents|balboa\ pass\ benefits\ for\ dependents|balboa\ pass\ benefit\ card|balboa\ pass\ benefits\ card|balboa\ pass\ benefit\ pass|balboa\ pass\ benefits\ pass|balboa\ pass\ benefit\ access|balboa\ pass\ benefits\ access|balboa\ pass\ benefit\ entry|balboa\ pass\ benefits\ entry|balboa\ pass\ benefit\ \$1000|balboa\ pass\ benefits\ \$1000|balboa\ pass\ benefit\ worth\ \$1000|balboa\ pass\ benefits\ worth\ \$1000|balboa\ pass\ benefit\ up\ to\ \$1000|balboa\ pass\ benefits\ up\ to\ \$1000|balboa\ pass\ benefit\ \$125|balboa\ pass\ benefits\ \$125|balboa\ pass\ benefit\ \$175|balboa\ pass\ benefits\ \$175|balboa\ pass\ benefit\ for\ grandparents|balboa\ pass\ benefits\ for\ grandparents|balboa\ pass\ benefit\ for\ toddlers|balboa\ pass\ benefits\ for\ toddlers|balboa\ pass\ benefit\ for\ infants|balboa\ pass\ benefits\ for\ infants|balboa\ pass\ benefit\ for\ babies|balboa\ pass\ benefits\ for\ babies|balboa\ pass\ benefit\ for\ teens|balboa\ pass\ benefits\ for\ teens|balboa\ pass\ benefit\ for\ teenagers|balboa\ pass\ benefits\ for\ teenagers|balboa\ pass\ benefit\ for\ adults|balboa\ pass\ benefits\ for\ adults|balboa\ pass\ benefit\ for\ women|balboa\ pass\ benefits\ for\ women|balboa\ pass\ benefit\ for\ men|balboa\ pass\ benefits\ for\ men|balboa\ pass\ benefit\ for\ girls|balboa\ pass\ benefits\ for\ girls|balboa\ pass\ benefit\ for\ boys|balboa\ pass\ benefits\ for\ boys|balboa\ pass\ benefit\ ticket|balboa\ pass\ benefits\ ticket|balboa\ pass\ benefits\ voucher|balboa\ pass\ benefit\ membership|balboa\ pass\ benefits\ membership|balboa\ pass\ benefit\ subscription|balboa\ pass\ benefits\ subscription|balboa\ pass\ benefit\ \$1500|balboa\ pass\ benefits\ \$1500|balboa\ pass\ benefit\ worth\ \$1500|balboa\ pass\ benefits\ worth\ \$1500|balboa\ pass\ benefit\ up\ to\ \$1500|balboa\ pass\ benefits\ up\ to\ \$1500|balboa\ pass\ benefit\ \$225|balboa\ pass\ benefits\ \$225|balboa\ pass\ benefit\ \$275|balboa\ pass\ benefits\ \$275|balboa\ pass\ benefit\ is\ included|balboa\ pass\ benefits\ are\ included|balboa\ pass\ benefit\ is\ provided|balboa\ pass\ benefits\ are\ provided|balboa\ pass\ benefit\ \-\ included|balboa\ pass\ benefits\ \-\ included|balboa\ pass\ benefit\ \-\ provided|balboa\ pass\ benefits\ \-\ provided|a\ monthly\ balboa\ pass\ benefit|a\ monthly\ balboa\ pass\ benefits|the\ monthly\ balboa\ pass\ benefit|balboa\ pass\ benefit\ per\ month|balboa\ pass\ benefits\ per\ month|balboa\ pass\ benefit\ per\ year|balboa\ pass\ benefits\ per\ year|balboa\ pass\ benefit\ \(worth\ \$100\)|balboa\ pass\ benefits\ \(worth\ \$100\)|balboa\ pass\ benefit\ \&\ more|balboa\ pass\ benefits\ \&\ more|balboa\ pass\ benefit\ from\ day\ one|balboa\ pass\ benefits\ from\ day\ one|balboa\ pass\ benefit\ for\ every\ employee|balboa\ pass\ benefits\ for\ every\ employee|balboa\ pass\ benefit\ for\ each\ employee|balboa\ pass\ benefits\ for\ each\ employee|balboa\ pass\ benefit\ for\ every\ worker|balboa\ pass\ benefits\ for\ every\ worker|balboa\ pass\ benefit\ for\ each\ worker|balboa\ pass\ benefits\ for\ each\ worker|balboa\ pass\ benefit\ for\ employee|balboa\ pass\ benefits\ for\ employee|balboa\ pass\ benefit\ for\ worker|balboa\ pass\ benefits\ for\ worker|balboa\ pass\ benefit\ for\ all\ the\ staff|balboa\ pass\ benefits\ for\ all\ the\ staff|balboa\ pass\ benefit\ for\ all\ the\ employees|balboa\ pass\ benefits\ for\ all\ the\ employees|balboa\ pass\ benefit\ perks|balboa\ pass\ benefits\ perks|balboa\ pass\ benefit\ weekly|balboa\ pass\ benefits\ weekly|balboa\ pass\ benefit\ \$700|balboa\ pass\ benefits\ \$700|balboa\ pass\ benefit\ \$500|balboa\ pass\ benefits\ \$500|balboa\ pass\ benefit\ worth\ \$950|balboa\ pass\ benefits\ worth\ \$950|balboa\ pass\ benefit\ worth\ \$700|balboa\ pass\ benefits\ worth\ \$700|balboa\ pass\ benefit\ up\ to\ \$700|balboa\ pass\ benefits\ up\ to\ \$700|balboa\ pass\ benefit\ for\ sons|balboa\ pass\ benefits\ for\ sons|balboa\ pass\ benefit\ for\ daughters|balboa\ pass\ benefits\ for\ daughters|balboa\ pass\ benefit\ for\ siblings|balboa\ pass\ benefits\ for\ siblings|balboa\ pass\ benefit\ for\ brothers|balboa\ pass\ benefits\ for\ brothers|balboa\ pass\ benefit\ for\ sisters|balboa\ pass\ benefits\ for\ sisters|balboa\ pass\ benefit\ for\ husbands|balboa\ pass\ benefits\ for\ husbands|balboa\ pass\ benefit\ for\ wives|balboa\ pass\ benefits\ for\ wives|balboa\ pass\ benefit\ for\ grandchildren|balboa\ pass\ benefits\ for\ grandchildren|balboa\ pass\ benefit\ for\ nieces|balboa\ pass\ benefits\ for\ nieces|balboa\ pass\ benefit\ for\ nephews|balboa\ pass\ benefits\ for\ nephews|balboa\ pass\ benefit\ for\ uncles|balboa\ pass\ benefits\ for\ uncles|balboa\ pass\ benefit\ for\ aunts|balboa\ pass\ benefits\ for\ aunts|balboa\ pass\ benefit\ for\ cousins|balboa\ pass\ benefits\ for\ cousins|balboa\ pass\ benefit\ wallet|balboa\ pass\ benefits\ wallet|balboa\ pass\ benefit\ gift|balboa\ pass\ benefits\ gift|balboa\ pass\ benefit\ coupon|balboa\ pass\ benefits\ coupon|balboa\ pass\ benefit\ deal|balboa\ pass\ benefits\ deal|balboa\ pass\ benefit\ credit\ card|balboa\ pass\ benefits\ credit\ card|balboa\ pass\ benefit\ gift\ card|balboa\ pass\ benefits\ gift\ card|balboa\ pass\ benefit\ \$2000|balboa\ pass\ benefits\ \$2000|balboa\ pass\ benefit\ worth\ \$2000|balboa\ pass\ benefits\ worth\ \$2000|balboa\ pass\ benefit\ up\ to\ \$2000|balboa\ pass\ benefits\ up\ to\ \$2000|balboa\ pass\ benefit\ \$325|balboa\ pass\ benefits\ \$325|balboa\ pass\ benefit\ \$375|balboa\ pass\ benefits\ \$375|balboa\ pass\ benefit…|balboa\ pass\ benefits…|balboa\ pass\ benefit\ …|balboa\ pass\ benefits\ …|balboa\ pass\ benefit\-|balboa\ pass\ benefits\-|balboa\ pass\ benefit\ \-|balboa\ pass\ benefits\ \-|balboa\ pass\ benefit–|balboa\ pass\ benefits–|balboa\ pass\ benefit—|balboa\ pass\ benefits—|balboa\ pass\ benefit\ wallet\ for\ employees|balboa\ pass\ benefits\ wallet\ for\ employees|balboa\ pass\ benefit\ wallet\ for\ staff|balboa\ pass\ benefits\ wallet\ for\ staff|balboa\ pass\ benefit\ for\ in\-laws|balboa\ pass\ benefits\ for\ in\-laws|balboa\ pass\ benefit\ for\ stepchildren|balboa\ pass\ benefits\ for\ stepchildren|balboa\ pass\ benefit\ for\ stepkids|balboa\ pass\ benefits\ for\ stepkids|balboa\ pass\ benefit\ for\ foster\ children|balboa\ pass\ benefits\ for\ foster\ children|balboa\ pass\ benefit\ for\ adopted\ children|balboa\ pass\ benefits\ for\ adopted\ children|balboa\ pass\ benefit\ for\ godchildren|balboa\ pass\ benefits\ for\ godchildren|balboa\ pass\ benefit\ for\ grandsons|balboa\ pass\ benefits\ for\ grandsons|balboa\ pass\ benefit\ for\ granddaughters|balboa\ pass\ benefits\ for\ granddaughters|balboa\ pass\ benefit\ for\ great\-grandchildren|balboa\ pass\ benefits\ for\ great\-grandchildren|balboa\ pass\ benefit\ for\ parents\-in\-law|balboa\ pass\ benefits\ for\ parents\-in\-law|balboa\ pass\ benefit\ for\ mothers\-in\-law|balboa\ pass\ benefits\ for\ mothers\-in\-law|balboa\ pass\ benefit\ for\ fathers\-in\-law|balboa\ pass\ benefits\ for\ fathers\-in\-law|balboa\ pass\ benefit\ for\ sisters\-in\-law|balboa\ pass\ benefits\ for\ sisters\-in\-law|balboa\ pass\ benefit\ for\ brothers\-in\-law|balboa\ pass\ benefits\ for\ brothers\-in\-law|balboa\ pass\ benefit\ check|balboa\ pass\ benefits\ check|balboa\ pass\ benefit\ payout|balboa\ pass\ benefits\ payout|balboa\ pass\ benefit\ app|balboa\ pass\ benefits\ app|balboa\ pass\ benefit\ portal|balboa\ pass\ benefits\ portal|balboa\ pass\ benefit\ account|balboa\ pass\ benefits\ account|balboa\ pass\ benefit\ balance|balboa\ pass\ benefits\ balance|balboa\ pass\ benefit\ \$2500|balboa\ pass\ benefits\ \$2500|balboa\ pass\ benefit\ worth\ \$2500|balboa\ pass\ benefits\ worth\ \$2500|balboa\ pass\ benefit\ up\ to\ \$2500|balboa\ pass\ benefits\ up\ to\ \$2500|balboa\ pass\ benefit\ \$100|balboa\ pass\ benefits\ \$100|balboa\ pass\ benefit\ \$425|balboa\ pass\ benefits\ \$425|balboa\ pass\ benefit\ \$475|balboa\ pass\ benefits\ \$475|balboa\ pass\ benefit\ each\ month|balboa\ pass\ benefits\ each\ month|balboa\ pass\ benefit\ every\ month|balboa\ pass\ benefits\ every\ month|balboa\ pass\ benefit\ each\ year|balboa\ pass\ benefits\ each\ year|balboa\ pass\ benefit\ every\ year|balboa\ pass\ benefits\ every\ year|balboa\ pass\ benefit\ each\ week|balboa\ pass\ benefits\ each\ week|balboa\ pass\ benefit\ every\ week|balboa\ pass\ benefits\ every\ week|balboa\ pass\ benefit\ each\ day|balboa\ pass\ benefits\ each\ day|balboa\ pass\ benefit\ every\ day|balboa\ pass\ benefits\ every\ day|balboa\ pass\ benefit\ per\ week|balboa\ pass\ benefits\ per\ week|balboa\ pass\ benefit\ per\ day|balboa\ pass\ benefits\ per\ day|balboa\ pass\ benefit;|balboa\ pass\ benefits;|balboa\ pass\ benefit,|balboa\ pass\ benefits,|balboa\ pass\ benefit\ check\ for\ employees|balboa\ pass\ benefits\ check\ for\ employees|balboa\ pass\ benefit\ account\ for\ staff|balboa\ pass\ benefits\ account\ for\ staff|free\ balboa\ pass\ benefits\ for\ all\ staff|free\ balboa\ pass\ benefit\ for\ all\ employees|free\ balboa\ pass\ benefits\ for\ all\ employees|free\ balboa\ pass\ benefits\ for\ team|free\ balboa\ pass\ benefit\ for\ volunteers|free\ balboa\ pass\ benefits\ for\ volunteers|free\ balboa\ pass\ benefit\ for\ workers|free\ balboa\ pass\ benefits\ for\ workers|free\ balboa\ pass\ benefit\ for\ everyone|free\ balboa\ pass\ benefits\ for\ everyone|free\ balboa\ pass\ benefit\ for\ team\ members|free\ balboa\ pass\ benefits\ for\ team\ members|free\ balboa\ pass\ benefit\ for\ colleagues|free\ balboa\ pass\ benefits\ for\ colleagues|includes\ balboa\ pass\ benefit\ for\ staff|includes\ balboa\ pass\ benefits\ for\ staff|includes\ balboa\ pass\ benefit\ for\ employees|includes\ balboa\ pass\ benefits\ for\ employees|includes\ balboa\ pass\ benefit\ for\ all\ staff|includes\ balboa\ pass\ benefits\ for\ all\ staff|includes\ balboa\ pass\ benefit\ for\ all\ employees|includes\ balboa\ pass\ benefits\ for\ all\ employees|includes\ balboa\ pass\ benefit\ for\ team|includes\ balboa\ pass\ benefits\ for\ team|includes\ balboa\ pass\ benefit\ for\ volunteers|includes\ balboa\ pass\ benefits\ for\ volunteers|includes\ balboa\ pass\ benefit\ for\ workers|includes\ balboa\ pass\ benefits\ for\ workers|includes\ balboa\ pass\ benefit\ for\ everyone|includes\ balboa\ pass\ benefits\ for\ everyone|includes\ balboa\ pass\ benefit\ for\ team\ members|includes\ balboa\ pass\ benefits\ for\ team\ members|includes\ balboa\ pass\ benefit\ for\ colleagues|includes\ balboa\ pass\ benefits\ for\ colleagues|with\ balboa\ pass\ benefit\ for\ staff|with\ balboa\ pass\ benefits\ for\ staff|with\ balboa\ pass\ benefit\ for\ employees|with\ balboa\ pass\ benefits\ for\ employees|with\ balboa\ pass\ benefit\ for\ all\ staff|with\ balboa\ pass\ benefits\ for\ all\ staff|with\ balboa\ pass\ benefit\ for\ all\ employees|with\ balboa\ pass\ benefits\ for\ all\ employees|with\ balboa\ pass\ benefit\ for\ team|with\ balboa\ pass\ benefits\ for\ team|with\ balboa\ pass\ benefit\ for\ volunteers|with\ balboa\ pass\ benefits\ for\ volunteers|with\ balboa\ pass\ benefit\ for\ workers|with\ balboa\ pass\ benefits\ for\ workers|with\ balboa\ pass\ benefit\ for\ everyone|with\ balboa\ pass\ benefits\ for\ everyone|with\ balboa\ pass\ benefit\ for\ team\ members|with\ balboa\ pass\ benefits\ for\ team\ members|with\ balboa\ pass\ benefit\ for\ colleagues|with\ balboa\ pass\ benefits\ for\ colleagues|our\ balboa\ pass\ benefits\ for\ employees|our\ balboa\ pass\ benefit\ for\ all\ staff|our\ balboa\ pass\ benefits\ for\ all\ staff|our\ balboa\ pass\ benefit\ for\ all\ employees|our\ balboa\ pass\ benefits\ for\ all\ employees|our\ balboa\ pass\ benefits\ for\ team|our\ balboa\ pass\ benefit\ for\ volunteers|our\ balboa\ pass\ benefits\ for\ volunteers|our\ balboa\ pass\ benefit\ for\ workers|our\ balboa\ pass\ benefits\ for\ workers|our\ balboa\ pass\ benefit\ for\ everyone|our\ balboa\ pass\ benefits\ for\ everyone|our\ balboa\ pass\ benefit\ for\ team\ members|our\ balboa\ pass\ benefits\ for\ team\ members|our\ balboa\ pass\ benefit\ for\ colleagues|our\ balboa\ pass\ benefits\ for\ colleagues|your\ balboa\ pass\ benefits\ for\ staff|your\ balboa\ pass\ benefit\ for\ employees|your\ balboa\ pass\ benefits\ for\ employees|your\ balboa\ pass\ benefit\ for\ all\ staff|your\ balboa\ pass\ benefits\ for\ all\ staff|your\ balboa\ pass\ benefit\ for\ all\ employees|your\ balboa\ pass\ benefits\ for\ all\ employees|your\ balboa\ pass\ benefit\ for\ team|your\ balboa\ pass\ benefits\ for\ team|your\ balboa\ pass\ benefit\ for\ volunteers|your\ balboa\ pass\ benefits\ for\ volunteers|your\ balboa\ pass\ benefit\ for\ workers|your\ balboa\ pass\ benefits\ for\ workers|your\ balboa\ pass\ benefit\ for\ everyone|your\ balboa\ pass\ benefits\ for\ everyone|your\ balboa\ pass\ benefit\ for\ team\ members|your\ balboa\ pass\ benefits\ for\ team\ members|your\ balboa\ pass\ benefit\ for\ colleagues|your\ balboa\ pass\ benefits\ for\ colleagues|balboa\ pass\ benefit\ for\ widows|balboa\ pass\ benefits\ for\ widows|balboa\ pass\ benefit\ for\ widowers|balboa\ pass\ benefits\ for\ widowers|balboa\ pass\ benefit\ for\ orphans|balboa\ pass\ benefits\ for\ orphans|balboa\ pass\ benefit\ for\ foster\ parents|balboa\ pass\ benefits\ for\ foster\ parents|balboa\ pass\ benefit\ for\ single\ parents|balboa\ pass\ benefits\ for\ single\ parents|balboa\ pass\ benefit\ for\ new\ parents|balboa\ pass\ benefits\ for\ new\ parents|balboa\ pass\ benefit\ for\ expecting\ mothers|balboa\ pass\ benefits\ for\ expecting\ mothers|balboa\ pass\ benefit\ for\ pregnant\ women|balboa\ pass\ benefits\ for\ pregnant\ women|balboa\ pass\ benefit\ helpline|balboa\ pass\ benefits\ helpline|balboa\ pass\ benefit\ hotline|balboa\ pass\ benefits\ hotline|balboa\ pass\ benefit\ center|balboa\ pass\ benefits\ center|balboa\ pass\ benefit\ centre|balboa\ pass\ benefits\ centre|balboa\ pass\ benefit\ office|balboa\ pass\ benefits\ office|balboa\ pass\ benefit\ desk|balboa\ pass\ benefits\ desk|balboa\ pass\ benefit\ line|balboa\ pass\ benefits\ line|balboa\ pass\ benefit\ \$3000|balboa\ pass\ benefits\ \$3000|balboa\ pass\ benefit\ worth\ \$3000|balboa\ pass\ benefits\ worth\ \$3000|balboa\ pass\ benefit\ up\ to\ \$3000|balboa\ pass\ benefits\ up\ to\ \$3000|balboa\ pass\ benefit\ \$525|balboa\ pass\ benefits\ \$525|balboa\ pass\ benefit\ \$575|balboa\ pass\ benefits\ \$575|balboa\ pass\ benefit\ twice\ a\ month|balboa\ pass\ benefits\ twice\ a\ month|balboa\ pass\ benefit\ twice\ a\ year|balboa\ pass\ benefits\ twice\ a\ year|balboa\ pass\ benefit\ once\ a\ month|balboa\ pass\ benefits\ once\ a\ month|balboa\ pass\ benefit\ once\ a\ year|balboa\ pass\ benefits\ once\ a\ year|balboa\ pass\ benefit\.\.|balboa\ pass\ benefits\.\.|free\ balboa\-pass\ benefit|free\ balboa\-pass\ benefits|includes\ balboa\-pass\ benefit|includes\ balboa\-pass\ benefits|with\ balboa\-pass\ benefit|with\ balboa\-pass\ benefits|our\ balboa\-pass\ benefit|our\ balboa\-pass\ benefits|your\ balboa\-pass\ benefit|your\ balboa\-pass\ benefits|a\ balboa\-pass\ benefits|the\ balboa\-pass\ benefit|monthly\ balboa\-pass\ benefit|monthly\ balboa\-pass\ benefits|annual\ balboa\-pass\ benefit|annual\ balboa\-pass\ benefits|generous\ balboa\-pass\ benefit|generous\ balboa\-pass\ benefits|paid\ balboa\-pass\ benefit|paid\ balboa\-pass\ benefits|balboa\-pass\ benefits\ for\ employees|balboa\-pass\ benefits\ for\ all\ staff|balboa\-pass\ benefits\ for\ all\ employees|balboa\-pass\ benefits\ for\ team|balboa\-pass\ benefit\ for\ volunteers|balboa\-pass\ benefits\ for\ volunteers|balboa\-pass\ benefit\ for\ workers|balboa\-pass\ benefits\ for\ workers|balboa\-pass\ benefit\ for\ everyone|balboa\-pass\ benefits\ for\ everyone|balboa\-pass\ benefit\ for\ team\ members|balboa\-pass\ benefits\ for\ team\ members|balboa\-pass\ benefit\ for\ colleagues|balboa\-pass\ benefits\ for\ colleagues|balboa\-pass\ benefit\ for\ contractors|balboa\-pass\ benefits\ for\ contractors|balboa\-pass\ benefit\ for\ interns|balboa\-pass\ benefits\ for\ interns|balboa\-pass\ benefit\ package|balboa\-pass\ benefits\ package|balboa\-pass\ benefit\ scheme|balboa\-pass\ benefits\ scheme|balboa\-pass\ benefit\ policy|balboa\-pass\ benefits\ policy|balboa\-pass\ benefit\ perk|balboa\-pass\ benefits\ perk|balboa\-pass\ benefit\ options|balboa\-pass\ benefits\ options|balboa\ pass\ benefit\ \$3500|balboa\ pass\ benefits\ \$3500|balboa\ pass\ benefit\ worth\ \$3500|balboa\ pass\ benefits\ worth\ \$3500|balboa\ pass\ benefit\ up\ to\ \$3500|balboa\ pass\ benefits\ up\ to\ \$3500|balboa\ pass\ benefit\ \$625|balboa\ pass\ benefits\ \$625|balboa\ pass\ benefit\ \$675|balboa\ pass\ benefits\ \$675|balboa\ pass\ benefit\ for\ stepparents|balboa\ pass\ benefits\ for\ stepparents|balboa\ pass\ benefit\ for\ stepmothers|balboa\ pass\ benefits\ for\ stepmothers|balboa\ pass\ benefit\ for\ stepfathers|balboa\ pass\ benefits\ for\ stepfathers|balboa\ pass\ benefit\ for\ godparents|balboa\ pass\ benefits\ for\ godparents|balboa\ pass\ benefit\ for\ godmothers|balboa\ pass\ benefits\ for\ godmothers|balboa\ pass\ benefit\ for\ godfathers|balboa\ pass\ benefits\ for\ godfathers|balboa\ pass\ benefit\ for\ boyfriends|balboa\ pass\ benefits\ for\ boyfriends|balboa\ pass\ benefit\ for\ girlfriends|balboa\ pass\ benefits\ for\ girlfriends|balboa\ pass\ benefit\ marketplace|balboa\ pass\ benefits\ marketplace|balboa\ pass\ benefit\ store|balboa\ pass\ benefits\ store|balboa\ pass\ benefit\ shop|balboa\ pass\ benefits\ shop|balboa\ pass\ benefit\ catalog|balboa\ pass\ benefits\ catalog|balboa\ pass\ benefit\ catalogue|balboa\ pass\ benefits\ catalogue|balboa\ pass\ benefit\ directory|balboa\ pass\ benefits\ directory|balboa\ pass\ benefit\ guide|balboa\ pass\ benefits\ guide|balboa\ pass\ benefit\ handbook|balboa\ pass\ benefits\ handbook|balboa\ pass\ benefit\ every\ other\ month|balboa\ pass\ benefits\ every\ other\ month|balboa\ pass\ benefit\ every\ other\ year|balboa\ pass\ benefits\ every\ other\ year|balboa\ pass\ benefit\ every\ other\ week|balboa\ pass\ benefits\ every\ other\ week|balboa\ pass\ benefit\ twice\ weekly|balboa\ pass\ benefits\ twice\ weekly|balboa\ pass\ benefit\ twice\ monthly|balboa\ pass\ benefits\ twice\ monthly|balboa\ pass\ benefit\ twice\ yearly|balboa\ pass\ benefits\ twice\ yearly|balboa\ pass\ benefit\ once\ weekly|balboa\ pass\ benefits\ once\ weekly|balboa\ pass\ benefits\.\.\.|"balboa\ pass\ benefit"|"balboa\ pass\ benefits"|'balboa\ pass\ benefit'|'balboa\ pass\ benefits'|“balboa\ pass\ benefit”|“balboa\ pass\ benefits”|‘balboa\ pass\ benefit’|‘balboa\ pass\ benefits’|\[balboa\ pass\ benefit\]|\[balboa\ pass\ benefits\]|\{balboa\ pass\ benefit\}|\{balboa\ pass\ benefits\}|«balboa\ pass\ benefit»|«balboa\ pass\ benefits»|\(balboa\ pass\ benefit|\(balboa\ pass\ benefits|\[balboa\ pass\ benefit|\[balboa\ pass\ benefits|balboa​\ pass\ benefit|balboa​\ pass\ benefits|balboa\ pass\ bene​fit|balboa\ pass\ bene​fits|balboa‌\ pass\ benefit|balboa‌\ pass\ benefits|balboa\ pass\ bene‌fit|balboa\ pass\ bene‌fits|balboa‍\ pass\ benefit|balboa‍\ pass\ benefits|balboa\ pass\ bene‍fit|balboa\ pass\ bene‍fits|balboa­\ pass\ benefit|balboa­\ pass\ benefits|balboa\ pass\ bene­fit|balboa\ pass\ bene­fits|balboa⁠\ pass\ benefit|balboa⁠\ pass\ benefits|balboa\ pass\ bene⁠fit|balboa\ pass\ bene⁠fits|balboa﻿\ pass\ benefit|balboa﻿\ pass\ benefits|balboa\ pass\ bene﻿fit|balboa\ pass\ bene﻿fits|balboa\ pass\ benefit\ \&\ perks|balboa\ pass\ benefits\ \&\ perks|balboa\ pass\ benefit\ \+\ perks|balboa\ pass\ benefits\ \+\ perks|balboa\ pass\ benefit\ \&\ benefits|balboa\ pass\ benefits\ \&\ benefits|balboa\ pass\ benefit\ \+\ benefits|balboa\ pass\ benefits\ \+\ benefits|balboa\ pass\ benefit\ \&\ extras|balboa\ pass\ benefits\ \&\ extras|balboa\ pass\ benefit\ \+\ extras|balboa\ pass\ benefits\ \+\ extras|plus\ balboa\ pass\ benefit|plus\ balboa\ pass\ benefits|plus\ balboa\ pass\ benefit\ program|plus\ balboa\ pass\ benefits\ program|also\ balboa\ pass\ benefit|also\ balboa\ pass\ benefits|also\ balboa\ pass\ benefit\ program|also\ balboa\ pass\ benefits\ program|our\ balboa\ pass\ benefit\ scheme|our\ balboa\ pass\ benefits\ scheme|our\ balboa\ pass\ benefit\ perk|our\ balboa\ pass\ benefits\ perk|your\ balboa\ pass\ benefits\ program|your\ balboa\ pass\ benefits\ plan|your\ balboa\ pass\ benefit\ package|your\ balboa\ pass\ benefits\ package|your\ balboa\ pass\ benefit\ scheme|your\ balboa\ pass\ benefits\ scheme|your\ balboa\ pass\ benefit\ perk|your\ balboa\ pass\ benefits\ perk|the\ balboa\ pass\ benefits\ program|the\ balboa\ pass\ benefits\ scheme|the\ balboa\ pass\ benefits\ perk|a\ balboa\ pass\ benefits\ scheme|a\ balboa\ pass\ benefits\ perk|free\ balboa\ pass\ benefit\ package|free\ balboa\ pass\ benefits\ package|free\ balboa\ pass\ benefit\ scheme|free\ balboa\ pass\ benefits\ scheme|free\ balboa\ pass\ benefit\ perk|free\ balboa\ pass\ benefits\ perk|staff\ balboa\ pass\ benefits\ program|staff\ balboa\ pass\ benefit\ plan|staff\ balboa\ pass\ benefits\ plan|staff\ balboa\ pass\ benefit\ package|staff\ balboa\ pass\ benefits\ package|staff\ balboa\ pass\ benefit\ scheme|staff\ balboa\ pass\ benefits\ scheme|staff\ balboa\ pass\ benefit\ perk|staff\ balboa\ pass\ benefits\ perk|employee\ balboa\ pass\ benefits\ plan|employee\ balboa\ pass\ benefit\ package|employee\ balboa\ pass\ benefits\ package|employee\ balboa\ pass\ benefit\ scheme|employee\ balboa\ pass\ benefits\ scheme|employee\ balboa\ pass\ benefit\ perk|employee\ balboa\ pass\ benefits\ perk|monthly\ balboa\ pass\ benefit\ scheme|monthly\ balboa\ pass\ benefits\ scheme|monthly\ balboa\ pass\ benefit\ perk|monthly\ balboa\ pass\ benefits\ perk|annual\ balboa\ pass\ benefits\ program|annual\ balboa\ pass\ benefits\ plan|annual\ balboa\ pass\ benefits\ package|annual\ balboa\ pass\ benefit\ scheme|annual\ balboa\ pass\ benefits\ scheme|annual\ balboa\ pass\ benefit\ perk|annual\ balboa\ pass\ benefits\ perk|generous\ balboa\ pass\ benefits\ plan|generous\ balboa\ pass\ benefits\ package|generous\ balboa\ pass\ benefit\ scheme|generous\ balboa\ pass\ benefits\ scheme|generous\ balboa\ pass\ benefit\ perk|generous\ balboa\ pass\ benefits\ perk|paid\ balboa\ pass\ benefit\ program|paid\ balboa\ pass\ benefits\ program|paid\ balboa\ pass\ benefit\ plan|paid\ balboa\ pass\ benefits\ plan|paid\ balboa\ pass\ benefit\ package|paid\ balboa\ pass\ benefits\ package|paid\ balboa\ pass\ benefit\ scheme|paid\ balboa\ pass\ benefits\ scheme|paid\ balboa\ pass\ benefit\ perk|paid\ balboa\ pass\ benefits\ perk|includes\ balboa\ pass\ benefits\ program|includes\ balboa\ pass\ benefit\ plan|includes\ balboa\ pass\ benefits\ plan|includes\ balboa\ pass\ benefit\ package|includes\ balboa\ pass\ benefits\ package|includes\ balboa\ pass\ benefit\ scheme|includes\ balboa\ pass\ benefits\ scheme|includes\ balboa\ pass\ benefit\ perk|includes\ balboa\ pass\ benefits\ perk|with\ balboa\ pass\ benefit\ program|with\ balboa\ pass\ benefits\ program|with\ balboa\ pass\ benefit\ plan|with\ balboa\ pass\ benefits\ plan|with\ balboa\ pass\ benefit\ package|with\ balboa\ pass\ benefits\ package|with\ balboa\ pass\ benefit\ scheme|with\ balboa\ pass\ benefits\ scheme|with\ balboa\ pass\ benefit\ perk|with\ balboa\ pass\ benefits\ perk|balboa\ pass\ benefit\ for\ fiances|balboa\ pass\ benefits\ for\ fiances|balboa\ pass\ benefit\ for\ fiancees|balboa\ pass\ benefits\ for\ fiancees|balboa\ pass\ benefit\ for\ roommates|balboa\ pass\ benefits\ for\ roommates|balboa\ pass\ benefit\ for\ housemates|balboa\ pass\ benefits\ for\ housemates|balboa\ pass\ benefit\ for\ neighbors|balboa\ pass\ benefits\ for\ neighbors|balboa\ pass\ benefit\ for\ neighbours|balboa\ pass\ benefits\ for\ neighbours|balboa\ pass\ benefit\ for\ guests|balboa\ pass\ benefits\ for\ guests|balboa\ pass\ benefit\ for\ visitors|balboa\ pass\ benefits\ for\ visitors|balboa\ pass\ benefit\ lounge|balboa\ pass\ benefits\ lounge|balboa\ pass\ benefit\ room|balboa\ pass\ benefits\ room|balboa\ pass\ benefit\ space|balboa\ pass\ benefits\ space|balboa\ pass\ benefit\ area|balboa\ pass\ benefits\ area|balboa\ pass\ benefit\ zone|balboa\ pass\ benefits\ zone|balboa\ pass\ benefit\ corner|balboa\ pass\ benefits\ corner|balboa\ pass\ benefit\ hub|balboa\ pass\ benefits\ hub|balboa\ pass\ benefit\ club|balboa\ pass\ benefits\ club|balboa\ pass\ benefit\ \$4000|balboa\ pass\ benefits\ \$4000|balboa\ pass\ benefit\ worth\ \$4000|balboa\ pass\ benefits\ worth\ \$4000|balboa\ pass\ benefit\ up\ to\ \$4000|balboa\ pass\ benefits\ up\ to\ \$4000|balboa\ pass\ benefit\ \$725|balboa\ pass\ benefits\ \$725|balboa\ pass\ benefit\ \$775|balboa\ pass\ benefits\ \$775|balboa\ pass\ benefit\ every\ fortnight|balboa\ pass\ benefits\ every\ fortnight|balboa\ pass\ benefit\ fortnightly|balboa\ pass\ benefits\ fortnightly|balboa\ pass\ benefit\ biweekly|balboa\ pass\ benefits\ biweekly|balboa\ pass\ benefit\ every\ two\ weeks|balboa\ pass\ benefits\ every\ two\ weeks|balboa\ pass\ benefit\ every\ two\ months|balboa\ pass\ benefits\ every\ two\ months|balboa\ pass\ benefit\~|balboa\ pass\ benefits\~|balboa\ pass\ benefit\*|balboa\ pass\ benefits\*|balboa\ pass\ benefit\ for\ landlords|balboa\ pass\ benefits\ for\ landlords|balboa\ pass\ benefit\ for\ landladies|balboa\ pass\ benefits\ for\ landladies|balboa\ pass\ benefit\ for\ tenants|balboa\ pass\ benefits\ for\ tenants|balboa\ pass\ benefit\ for\ renters|balboa\ pass\ benefits\ for\ renters|balboa\ pass\ benefit\ for\ homeowners|balboa\ pass\ benefits\ for\ homeowners|balboa\ pass\ benefit\ for\ residents|balboa\ pass\ benefits\ for\ residents|balboa\ pass\ benefit\ for\ occupants|balboa\ pass\ benefits\ for\ occupants|balboa\ pass\ benefit\ for\ dwellers|balboa\ pass\ benefits\ for\ dwellers|balboa\ pass\ benefit\ for\ lodgers|balboa\ pass\ benefits\ for\ lodgers|balboa\ pass\ benefit\ for\ boarders|balboa\ pass\ benefits\ for\ boarders|balboa\ pass\ benefit\ arena|balboa\ pass\ benefits\ arena|balboa\ pass\ benefit\ stadium|balboa\ pass\ benefits\ stadium|balboa\ pass\ benefit\ venue|balboa\ pass\ benefits\ venue|balboa\ pass\ benefit\ campus|balboa\ pass\ benefits\ campus|balboa\ pass\ benefit\ facility|balboa\ pass\ benefits\ facility|balboa\ pass\ benefit\ complex|balboa\ pass\ benefits\ complex|balboa\ pass\ benefit\ pavilion|balboa\ pass\ benefits\ pavilion|balboa\ pass\ benefit\ terrace|balboa\ pass\ benefits\ terrace|balboa\ pass\ benefit\ balcony|balboa\ pass\ benefits\ balcony|balboa\ pass\ benefit\ deck|balboa\ pass\ benefits\ deck|balboa\ pass\ benefit\ patio|balboa\ pass\ benefits\ patio|balboa\ pass\ benefit\ \$4500|balboa\ pass\ benefits\ \$4500|balboa\ pass\ benefit\ worth\ \$4500|balboa\ pass\ benefits\ worth\ \$4500|balboa\ pass\ benefit\ up\ to\ \$4500|balboa\ pass\ benefits\ up\ to\ \$4500|balboa\ pass\ benefit\ \$825|balboa\ pass\ benefits\ \$825|balboa\ pass\ benefit\ \$875|balboa\ pass\ benefits\ \$875|balboa\ pass\ benefit\ each\ quarter|balboa\ pass\ benefits\ each\ quarter|balboa\ pass\ benefit\ per\ quarter|balboa\ pass\ benefits\ per\ quarter|balboa\ pass\ benefit\ every\ semester|balboa\ pass\ benefits\ every\ semester|balboa\ pass\ benefit\ each\ semester|balboa\ pass\ benefits\ each\ semester|balboa\ pass\ benefit\ per\ semester|balboa\ pass\ benefits\ per\ semester|balboa\ pass\ benefit\ every\ trimester|balboa\ pass\ benefits\ every\ trimester|balboa\ pass\ benefit\^|balboa\ pass\ benefits\^|balboa\ pass\ benefit\#|balboa\ pass\ benefits\#|balboa\ pass\ benefit@|balboa\ pass\ benefits@|•balboa\ pass\ benefit|•balboa\ pass\ benefits|\*\ balboa\ pass\ benefit|\*\ balboa\ pass\ benefits|>\ balboa\ pass\ benefit|>\ balboa\ pass\ benefits|—\ balboa\ pass\ benefit|—\ balboa\ pass\ benefits|–\ balboa\ pass\ benefit|–\ balboa\ pass\ benefits|enjoy\ balboa\ pass\ benefit|enjoy\ balboa\ pass\ benefits|enjoy\ balboa\ pass\ benefit\ program|enjoy\ balboa\ pass\ benefits\ program|get\ balboa\ pass\ benefit|get\ balboa\ pass\ benefits|get\ balboa\ pass\ benefit\ program|get\ balboa\ pass\ benefits\ program|receive\ balboa\ pass\ benefit|receive\ balboa\ pass\ benefits|receive\ balboa\ pass\ benefit\ program|receive\ balboa\ pass\ benefits\ program|offering\ balboa\ pass\ benefit|offering\ balboa\ pass\ benefits|offering\ balboa\ pass\ benefit\ program|offering\ balboa\ pass\ benefits\ program|providing\ balboa\ pass\ benefit|providing\ balboa\ pass\ benefits|providing\ balboa\ pass\ benefit\ program|providing\ balboa\ pass\ benefits\ program|featuring\ balboa\ pass\ benefit|featuring\ balboa\ pass\ benefits|featuring\ balboa\ pass\ benefit\ program|featuring\ balboa\ pass\ benefits\ program|balboa\ pass\ benefit\ \&\ rewards|balboa\ pass\ benefits\ \&\ rewards|balboa\ pass\ benefit\ \+\ rewards|balboa\ pass\ benefits\ \+\ rewards|balboa\ pass\ benefit\ \&\ savings|balboa\ pass\ benefits\ \&\ savings|balboa\ pass\ benefit\ \+\ savings|balboa\ pass\ benefits\ \+\ savings|balboa\ pass\ benefit\ \&\ discounts|balboa\ pass\ benefits\ \&\ discounts|balboa\ pass\ benefit\ \+\ discounts|balboa\ pass\ benefits\ \+\ discounts|‹balboa\ pass\ benefit›|‹balboa\ pass\ benefits›|„balboa\ pass\ benefit“|„balboa\ pass\ benefits“|〈balboa\ pass\ benefit〉|〈balboa\ pass\ benefits〉|​balboa\ pass\ benefit|​balboa\ pass\ benefits|balboa\ pass\ benefit​|balboa\ pass\ benefits​|⁠balboa\ pass\ benefit|⁠balboa\ pass\ benefits|balboa\ pass\ benefit⁠|balboa\ pass\ benefits⁠|﻿balboa\ pass\ benefit|﻿balboa\ pass\ benefits|balboa\ pass\ benefit﻿|balboa\ pass\ benefits﻿|great\ balboa\ pass\ benefit|great\ balboa\ pass\ benefits|great\ balboa\ pass\ benefit\ program|discounted\ balboa\ pass\ benefit|discounted\ balboa\ pass\ benefits|discounted\ balboa\ pass\ benefit\ program|employer\-paid\ balboa\ pass\ benefit|employer\-paid\ balboa\ pass\ benefits|employer\-paid\ balboa\ pass\ benefit\ program|company\-paid\ balboa\ pass\ benefit|company\-paid\ balboa\ pass\ benefits|company\-paid\ balboa\ pass\ benefit\ program|exclusive\ balboa\ pass\ benefit|exclusive\ balboa\ pass\ benefits|exclusive\ balboa\ pass\ benefit\ program|premium\ balboa\ pass\ benefit|premium\ balboa\ pass\ benefits|premium\ balboa\ pass\ benefit\ program|balboa\ pass\ benefit\ after\ probation|balboa\ pass\ benefits\ after\ probation|balboa\ pass\ benefit\ for\ part\-time\ employees|balboa\ pass\ benefits\ for\ part\-time\ employees|balboa\ pass\ benefit\ for\ full\-time\ employees|balboa\ pass\ benefits\ for\ full\-time\ employees|balboa\ pass\ benefit\?\?|balboa\ pass\ benefits\?\?|balboa\ pass\ benefits!\?|balboa\ pass\ benefit\ for\ customers|balboa\ pass\ benefits\ for\ customers|balboa\ pass\ benefit\ for\ clients|balboa\ pass\ benefits\ for\ clients|balboa\ pass\ benefits\ for\ members|balboa\ pass\ benefit\ for\ subscribers|balboa\ pass\ benefits\ for\ subscribers|balboa\ pass\ benefit\ for\ patrons|balboa\ pass\ benefits\ for\ patrons|balboa\ pass\ benefit\ for\ shoppers|balboa\ pass\ benefits\ for\ shoppers|balboa\ pass\ benefit\ for\ buyers|balboa\ pass\ benefits\ for\ buyers|balboa\ pass\ benefit\ for\ users|balboa\ pass\ benefits\ for\ users|balboa\ pass\ benefit\ studio|balboa\ pass\ benefits\ studio|balboa\ pass\ benefit\ gymnasium|balboa\ pass\ benefits\ gymnasium|balboa\ pass\ benefit\ courtyard|balboa\ pass\ benefits\ courtyard|balboa\ pass\ benefit\ garden|balboa\ pass\ benefits\ garden|balboa\ pass\ benefit\ rooftop|balboa\ pass\ benefits\ rooftop|balboa\ pass\ benefit\ clubhouse|balboa\ pass\ benefits\ clubhouse|balboa\ pass\ benefit\ lodge|balboa\ pass\ benefits\ lodge|balboa\ pass\ benefit\ resort|balboa\ pass\ benefits\ resort|balboa\ pass\ benefit\ \$5000|balboa\ pass\ benefits\ \$5000|balboa\ pass\ benefit\ worth\ \$5000|balboa\ pass\ benefits\ worth\ \$5000|balboa\ pass\ benefit\ up\ to\ \$5000|balboa\ pass\ benefits\ up\ to\ \$5000|balboa\ pass\ benefit\ \$925|balboa\ pass\ benefits\ \$925|balboa\ pass\ benefit\ \$975|balboa\ pass\ benefits\ \$975|balboa\ pass\ benefit\ per\ annum|balboa\ pass\ benefits\ per\ annum|balboa\ pass\ benefit\ each\ trimester|balboa\ pass\ benefits\ each\ trimester|balboa\ pass\ benefit\ per\ trimester|balboa\ pass\ benefits\ per\ trimester|balboa\ pass\ benefit\ every\ academic\ year|balboa\ pass\ benefits\ every\ academic\ year|balboa\ pass\ benefit\ each\ academic\ year|balboa\ pass\ benefits\ each\ academic\ year|claim\ balboa\ pass\ benefit|claim\ balboa\ pass\ benefits|redeem\ balboa\ pass\ benefit|redeem\ balboa\ pass\ benefits|unlock\ balboa\ pass\ benefit|unlock\ balboa\ pass\ benefits|access\ balboa\ pass\ benefit|access\ balboa\ pass\ benefits|explore\ balboa\ pass\ benefit|explore\ balboa\ pass\ benefits|discover\ balboa\ pass\ benefit|discover\ balboa\ pass\ benefits|balboa\ pass\ benefit\ \&\ bonuses|balboa\ pass\ benefits\ \&\ bonuses|balboa\ pass\ benefit\ \+\ bonuses|balboa\ pass\ benefits\ \+\ bonuses|balboa\ pass\ benefit\ \&\ offers|balboa\ pass\ benefits\ \&\ offers|balboa\ pass\ benefit\ \+\ offers|balboa\ pass\ benefits\ \+\ offers|balboa\ pass\ benefit\ \&\ deals|balboa\ pass\ benefits\ \&\ deals|balboa\ pass\ benefit\ \+\ deals|balboa\ pass\ benefits\ \+\ deals|《balboa\ pass\ benefit》|《balboa\ pass\ benefits》|「balboa\ pass\ benefit」|「balboa\ pass\ benefits」|【balboa\ pass\ benefit】|【balboa\ pass\ benefits】|balboa\ pass\ benefit%|balboa\ pass\ benefits%|amazing\ balboa\ pass\ benefit|amazing\ balboa\ pass\ benefits|amazing\ balboa\ pass\ benefit\ program|wonderful\ balboa\ pass\ benefit|wonderful\ balboa\ pass\ benefits|wonderful\ balboa\ pass\ benefit\ program|outstanding\ balboa\ pass\ benefit|outstanding\ balboa\ pass\ benefits|outstanding\ balboa\ pass\ benefit\ program|exceptional\ balboa\ pass\ benefit|exceptional\ balboa\ pass\ benefits|exceptional\ balboa\ pass\ benefit\ program|special\ balboa\ pass\ benefit|special\ balboa\ pass\ benefits|special\ balboa\ pass\ benefit\ program|unique\ balboa\ pass\ benefit|unique\ balboa\ pass\ benefits|unique\ balboa\ pass\ benefit\ program|\$200\ balboa\ pass\ benefit|\$200\ balboa\ pass\ benefits|\$500\ balboa\ pass\ benefit|\$500\ balboa\ pass\ benefits|balboa\ pass\ benefit\ up\ to\ \$500|balboa\ pass\ benefits\ up\ to\ \$500|balboa\ pass\ benefit\ on\ fridays|balboa\ pass\ benefits\ on\ fridays|balboa\ pass\ benefit\ on\ weekends|balboa\ pass\ benefits\ on\ weekends|balboa\ pass\ benefit\ every\ friday|balboa\ pass\ benefit\ each\ friday|balboa\ pass\ benefit\ for\ athletes|balboa\ pass\ benefits\ for\ athletes|balboa\ pass\ benefit\ for\ players|balboa\ pass\ benefits\ for\ players|balboa\ pass\ benefit\ for\ coaches|balboa\ pass\ benefits\ for\ coaches|balboa\ pass\ benefit\ for\ referees|balboa\ pass\ benefits\ for\ referees|balboa\ pass\ benefit\ for\ spectators|balboa\ pass\ benefits\ for\ spectators|balboa\ pass\ benefit\ for\ fans|balboa\ pass\ benefits\ for\ fans|balboa\ pass\ benefit\ for\ supporters|balboa\ pass\ benefits\ for\ supporters|balboa\ pass\ benefit\ field|balboa\ pass\ benefits\ field|balboa\ pass\ benefit\ court|balboa\ pass\ benefits\ court|balboa\ pass\ benefit\ pitch|balboa\ pass\ benefits\ pitch|balboa\ pass\ benefit\ rink|balboa\ pass\ benefits\ rink|balboa\ pass\ benefit\ pool|balboa\ pass\ benefits\ pool|balboa\ pass\ benefit\ track|balboa\ pass\ benefits\ track|balboa\ pass\ benefit\ trail|balboa\ pass\ benefits\ trail|balboa\ pass\ benefit\ beach|balboa\ pass\ benefits\ beach|balboa\ pass\ benefit\ \$5500|balboa\ pass\ benefits\ \$5500|balboa\ pass\ benefit\ worth\ \$5500|balboa\ pass\ benefits\ worth\ \$5500|balboa\ pass\ benefit\ up\ to\ \$5500|balboa\ pass\ benefits\ up\ to\ \$5500|balboa\ pass\ benefit\ \$1025|balboa\ pass\ benefits\ \$1025|balboa\ pass\ benefit\ \$1075|balboa\ pass\ benefits\ \$1075|balboa\ pass\ benefit\ each\ season|balboa\ pass\ benefits\ each\ season|balboa\ pass\ benefit\ per\ season|balboa\ pass\ benefits\ per\ season|balboa\ pass\ benefit\ every\ term|balboa\ pass\ benefits\ every\ term|balboa\ pass\ benefit\ each\ term|balboa\ pass\ benefits\ each\ term|balboa\ pass\ benefit\ per\ term|balboa\ pass\ benefits\ per\ term|join\ balboa\ pass\ benefit|join\ balboa\ pass\ benefits|try\ balboa\ pass\ benefit|try\ balboa\ pass\ benefits|book\ balboa\ pass\ benefit|book\ balboa\ pass\ benefits|reserve\ balboa\ pass\ benefit|reserve\ balboa\ pass\ benefits|schedule\ balboa\ pass\ benefit|schedule\ balboa\ pass\ benefits|attend\ balboa\ pass\ benefit|attend\ balboa\ pass\ benefits|balboa\ pass\ benefit\ \&\ prizes|balboa\ pass\ benefits\ \&\ prizes|balboa\ pass\ benefit\ \+\ prizes|balboa\ pass\ benefits\ \+\ prizes|balboa\ pass\ benefit\ \&\ gifts|balboa\ pass\ benefits\ \&\ gifts|balboa\ pass\ benefit\ \+\ gifts|balboa\ pass\ benefits\ \+\ gifts|balboa\ pass\ benefit\ \&\ treats|balboa\ pass\ benefits\ \&\ treats|balboa\ pass\ benefit\ \+\ treats|balboa\ pass\ benefits\ \+\ treats|〔balboa\ pass\ benefit〕|〔balboa\ pass\ benefits〕|『balboa\ pass\ benefit』|『balboa\ pass\ benefits』|balboa\ pass\ benefit_|balboa\ pass\ benefits_|balboa\ pass\ benefit>|balboa\ pass\ benefits>|our\ weekly\ balboa\ pass\ benefit|our\ weekly\ balboa\ pass\ benefits|our\ monthly\ balboa\ pass\ benefit|our\ monthly\ balboa\ pass\ benefits|balboa\ pass\ benefits\ of\ \$75|weekly\ balboa\ pass\ benefits\ package|balboa\ pass\ benefit\ for\ casual\ staff|balboa\ pass\ benefits\ for\ casual\ staff|balboa\ pass\ benefit\ for\ agency\ staff|balboa\ pass\ benefits\ for\ agency\ staff|balboa\ pass\ benefit\ for\ associates|balboa\ pass\ benefits\ for\ associates|balboa\ pass\ benefit\ for\ consultants|balboa\ pass\ benefits\ for\ consultants|balboa\ pass\ benefit\ for\ bar\ staff|balboa\ pass\ benefits\ for\ bar\ staff|balboa\ pass\ benefit\ for\ leadership|balboa\ pass\ benefits\ for\ leadership|balboa\ pass\ benefit\ for\ supervisors|balboa\ pass\ benefits\ for\ supervisors|balboa\ pass\ benefit\ of\ 200\ dollars|balboa\ pass\ benefits\ of\ 200\ dollars|balboa\ pass\ benefit\ for\ employees\ only|balboa\ pass\ benefits\ for\ employees\ only|balboa\ pass\ benefit\ up\ to\ \$50|balboa\ pass\ benefits\ up\ to\ \$50|balboa\ pass\ benefit\ \$50|balboa\ pass\ benefits\ \$50|balboa\ pass\ benefit\ \-\ free|balboa\ pass\ benefits\ \-\ free|balboa\ pass\ benefit\ starting\ now|balboa\ pass\ benefits\ starting\ now|unlimited\ balboa\ pass\ benefit|unlimited\ balboa\ pass\ benefits|unlimited\ balboa\ pass\ benefit\ program|full\ balboa\ pass\ benefit|full\ balboa\ pass\ benefits|full\ balboa\ pass\ benefit\ program|comprehensive\ balboa\ pass\ benefit|comprehensive\ balboa\ pass\ benefits|comprehensive\ balboa\ pass\ benefit\ program|onsite\ balboa\ pass\ benefit|onsite\ balboa\ pass\ benefits|onsite\ balboa\ pass\ benefit\ program|on\-site\ balboa\ pass\ benefit|on\-site\ balboa\ pass\ benefits|on\-site\ balboa\ pass\ benefit\ program|balboa\ pass\ benefit\ programme|balboa\ pass\ benefits\ programme|balboa\ pass\ benefit\ programmes|balboa\ pass\ benefit\ \(annual\)|balboa\ pass\ benefits\ \(annual\)|balboa\ pass\ benefit\ covered|balboa\ pass\ benefits\ covered|balboa\ pass\ benefit\ upon\ joining|balboa\ pass\ benefits\ upon\ joining|balboa\ pass\ benefit\ on\ joining|balboa\ pass\ benefit\ when\ you\ join|balboa\ pass\ benefit\ program:|balboa\ pass\ benefit\ program\?|balboa\ pass\ benefits\ program:|\*\*balboa\ pass\ benefit\ program\*\*|\*balboa\ pass\ benefit\ program\*|balboa\ pass\ benefit\ deals|balboa\ pass\ benefit\ offers|balboa\ pass\ benefits\ deals|balboa\ pass\ benefits\ offers|balboa\ pass\ benefit\ included\?|balboa\ pass\ benefits\ included\?|balboa\ passes\ benefit|balboa\ passes\ benefits|balboa\ pass\ benefit\ guaranteed|balboa\ pass\ benefits\ guaranteed|balboa\ pass\ benefit\ on\ us|balboa\ pass\ benefits\ on\ us|balboa\ pass\ benefit\ too|balboa\ pass\ benefits\ too|balboa\ pass\ benefit\ in\ pay|balboa\ pass\ benefits\ in\ pay|balboa\ pass\ benefit\ \(level\ 2\)|balboa\ pass\ benefits\ \(level\ 2\)|balboa\ pass\ benefit\ level\ 2|balboa\ pass\ benefits\ level\ 2|balboa\ pass\ benefit\ \(level\ 3\)|balboa\ pass\ benefit\ level\ 3|balboa\ pass\ benefit\ \(optional\)|balboa\ pass\ benefits\ \(optional\)|balboa\ pass\ benefit\ \(voluntary\)|balboa\ pass\ benefits\ \(voluntary\)|balboa\ pass\ benefit\ \(elective\)|balboa\ pass\ benefits\ \(elective\)|balboa\ pass\ benefit\ \(extra\)|balboa\ pass\ benefits\ \(extra\)|balboa\ pass\ benefit\ \(bonus\)|balboa\ pass\ benefits\ \(bonus\)|balboa\ pass\ benefit\ \(additional\)|balboa\ pass\ benefits\ \(additional\)|balboa\ pass\ benefit\ \(available\)|balboa\ pass\ benefits\ \(available\)|balboa\ pass\ benefit\ \(offered\)|balboa\ pass\ benefits\ \(offered\)|balboa\ pass\ benefit\ \(provided\)|balboa\ pass\ benefits\ \(provided\)|balboa\ pass\ benefit\ \(complimentary\)|balboa\ pass\ benefits\ \(complimentary\)|balboa\ pass\ benefit\ \(free\ of\ charge\)|balboa\ pass\ benefits\ \(free\ of\ charge\)|balboa\ pass\ benefit\ \(at\ no\ cost\)|balboa\ pass\ benefits\ \(at\ no\ cost\)|balboa\ pass\ benefit\ \(where\ applicable\)|balboa\ pass\ benefits\ \(where\ applicable\)|balboa\ pass\ benefit\ \(subject\ to\ availability\)|balboa\ pass\ benefits\ \(subject\ to\ availability\)|balboa\ pass\ benefit\ \(terms\ apply\)|balboa\ pass\ benefits\ \(terms\ apply\)|balboa\ pass\ benefit\ optional|balboa\ pass\ benefits\ optional|optional\ balboa\ pass\ benefit|optional\ balboa\ pass\ benefits|balboa\ pass\ optional\ benefit|balboa\ pass\ optional\ benefits|balboa\ pass\ benefit\ as\ an\ extra|balboa\ pass\ benefits\ as\ an\ extra|balboa\ pass\ benefit\ as\ a\ bonus|balboa\ pass\ benefits\ as\ a\ bonus|balboa\ pass\ benefit\ where\ applicable|balboa\ pass\ benefits\ where\ applicable|balboa\ pass\ benefit\ subject\ to\ availability|balboa\ pass\ benefits\ subject\ to\ availability|balboa\ pass\ benefit\ terms\ apply|balboa\ pass\ benefits\ terms\ apply|balboa\ pass\ benefit\ at\ no\ extra\ cost|balboa\ pass\ benefits\ at\ no\ extra\ cost|balboa\ pass\ benefit\ free\ of\ charge|balboa\ pass\ benefits\ free\ of\ charge|balboa\ pass\ benefit\ at\ no\ charge|balboa\ pass\ benefits\ at\ no\ charge|balboa\ pass\ benefit\ as\ part\ of\ compensation|balboa\ pass\ benefits\ as\ part\ of\ compensation|balboa\ pass\ benefit\ available\ now|balboa\ pass\ benefits\ available\ now|balboa\ pass\ benefit\ to\ employees|balboa\ pass\ benefits\ to\ employees|balboa\ pass\ benefit\ offering|balboa\ pass\ benefits\ offering|balboa\ pass\ benefit\ as\ well|balboa\ pass\ benefits\ as\ well|balboa\ pass\ benefit\ daily|balboa\ pass\ benefits\ daily|balboa\ pass\ benefit\ at\ work|balboa\ pass\ benefits\ at\ work|balboa\ pass\ benefit\ on\ site|balboa\ pass\ benefits\ on\ site|balboa\ pass\ benefit\ program\ at\ work|balboa\ pass\ benefit\ program\ on\ site|balboa\ pass\ benefit—included|balboa\ pass\ benefits—included|balboa\ pass\ benefit\ \&\ program|balboa\ pass\ benefits\ \&\ program|balboa\ pass\ benefit\ \(no\ cost\)|balboa\ pass\ benefits\ \(no\ cost\)|balboa\ pass\ benefit\ for\ the\ season|balboa\ pass\ benefits\ for\ the\ season|balboa\ pass\ benefit\ annual|balboa\ pass\ benefits\ annual|eligible\ for\ balboa\ pass\ benefit|eligible\ for\ balboa\ pass\ benefits|balboa\ pass\ benefit\ eligible|balboa\ pass\ benefits\ eligible|free\ balboa\ pass\ benefit\ \(optional\)|free\ balboa\ pass\ benefits\ \(optional\)|balboa\ pass\ benefit\ \(perk\)|balboa\ pass\ benefits\ \(perk\)|balboa\ pass\ benefit\ \(yearly\)|balboa\ pass\ benefits\ \(yearly\)|balboa\ pass\ benefit\ \(seasonal\)|balboa\ pass\ benefits\ \(seasonal\)|balboa\ pass\ benefit\ \(unlimited\)|balboa\ pass\ benefits\ \(unlimited\)|balboa\ pass\ benefit\ \(for\ all\)|balboa\ pass\ benefits\ \(for\ all\)|balboa\ pass\ benefit\ \(season\)|balboa\ pass\ benefits\ \(season\)|balboa\ pass\ benefit\ for\ cousin|balboa\ pass\ benefits\ for\ cousin|balboa\ pass\ benefit\ for\ son|balboa\ pass\ benefits\ for\ son|balboa\ pass\ benefit\ for\ daughter|balboa\ pass\ benefits\ for\ daughter|balboa\ pass\ benefit\ for\ brother|balboa\ pass\ benefits\ for\ brother|balboa\ pass\ benefit\ for\ sister|balboa\ pass\ benefits\ for\ sister|balboa\ pass\ benefit\ for\ husband|balboa\ pass\ benefits\ for\ husband|balboa\ pass\ benefit\ for\ wife|balboa\ pass\ benefits\ for\ wife|balboa\ pass\ benefit\ for\ niece|balboa\ pass\ benefits\ for\ niece|balboa\ pass\ benefit\ for\ nephew|balboa\ pass\ benefits\ for\ nephew|balboa\ pass\ benefit\ for\ uncle|balboa\ pass\ benefits\ for\ uncle|balboa\ pass\ benefit\ for\ aunt|balboa\ pass\ benefits\ for\ aunt|balboa\ pass\ benefit\ for\ grandchild|balboa\ pass\ benefits\ for\ grandchild|balboa\ pass\ benefit\ for\ sibling|balboa\ pass\ benefits\ for\ sibling|balboa\ pass\ benefit\ for\ parent|balboa\ pass\ benefits\ for\ parent|balboa\ pass\ benefit\ for\ mother|balboa\ pass\ benefits\ for\ mother|balboa\ pass\ benefit\ for\ father|balboa\ pass\ benefits\ for\ father|balboa\ pass\ benefit\ for\ child|balboa\ pass\ benefits\ for\ child|balboa\ pass\ benefit\ for\ spouse|balboa\ pass\ benefits\ for\ spouse|balboa\ pass\ benefit\ for\ partner|balboa\ pass\ benefits\ for\ partner|balboa\ pass\ benefit\ for\ dependent|balboa\ pass\ benefits\ for\ dependent|balboa\ pass\ benefit\ for\ retiree|balboa\ pass\ benefits\ for\ retiree|balboa\ pass\ benefit\ for\ veteran|balboa\ pass\ benefits\ for\ veteran|balboa\ pass\ benefit\ for\ senior|balboa\ pass\ benefits\ for\ senior|balboa\ pass\ benefit\ for\ grandparent|balboa\ pass\ benefits\ for\ grandparent|balboa\ pass\ benefit\ for\ toddler|balboa\ pass\ benefits\ for\ toddler|balboa\ pass\ benefit\ for\ infant|balboa\ pass\ benefits\ for\ infant|balboa\ pass\ benefit\ for\ baby|balboa\ pass\ benefits\ for\ baby|balboa\ pass\ benefit\ for\ teen|balboa\ pass\ benefits\ for\ teen|balboa\ pass\ benefit\ for\ teenager|balboa\ pass\ benefits\ for\ teenager|balboa\ pass\ benefit\ for\ adult|balboa\ pass\ benefits\ for\ adult|balboa\ pass\ benefit\ for\ woman|balboa\ pass\ benefits\ for\ woman|balboa\ pass\ benefit\ for\ man|balboa\ pass\ benefits\ for\ man|balboa\ pass\ benefit\ for\ girl|balboa\ pass\ benefits\ for\ girl|balboa\ pass\ benefit\ for\ boy|balboa\ pass\ benefits\ for\ boy|balboa\ pass\ benefit\ for\ your\ family|balboa\ pass\ benefits\ for\ your\ family|balboa\ pass\ benefit\ for\ family|balboa\ pass\ benefits\ for\ family|balboa\ pass\ benefit\ for\ your\ friends|balboa\ pass\ benefits\ for\ your\ friends|balboa\ pass\ benefit\ program\ included|balboa\ pass\ benefits\ program\ included|balboa\ pass\ benefit\ package\ included|balboa\ pass\ benefits\ package\ included|balboa\ pass\ benefit\ plan\ included|balboa\ pass\ benefits\ plan\ included|balboa\ pass\ benefit\ for\ coworkers|balboa\ pass\ benefits\ for\ coworkers|balboa\ pass\ benefit\ for\ co\-workers|balboa\ pass\ benefits\ for\ co\-workers|balboa\ pass\ benefit\ for\ coworker|balboa\ pass\ benefits\ for\ coworker|balboa\ pass\ benefit\ tomorrow|balboa\ pass\ benefits\ tomorrow|balboa\ pass\ benefit\ forever|balboa\ pass\ benefits\ forever|balboa\ pass\ benefit\ plus|balboa\ pass\ benefits\ plus|balboa\ pass\ benefit\ tonight|balboa\ pass\ benefits\ tonight|balboa\ pass\ benefit\ always|balboa\ pass\ benefits\ always|balboa\ pass\ benefit\ gym|balboa\ pass\ benefits\ gym|balboa\ pass\ benefit\ \(gym\)|balboa\ pass\ benefits\ \(gym\)|balboa\ pass\ benefit\ for\ friend|balboa\ pass\ benefits\ for\ friend|balboa\ pass\ benefit\ for\ friends|balboa\ pass\ benefits\ for\ friends|balboa\ pass\ benefit\ for\ grandma|balboa\ pass\ benefits\ for\ grandma|balboa\ pass\ benefit\ for\ grandpa|balboa\ pass\ benefits\ for\ grandpa|balboa\ pass\ benefit\ for\ roommate|balboa\ pass\ benefits\ for\ roommate|balboa\ pass\ benefit\ for\ boyfriend|balboa\ pass\ benefits\ for\ boyfriend|balboa\ pass\ benefit\ for\ girlfriend|balboa\ pass\ benefits\ for\ girlfriend|balboa\ pass\ benefit\ of\ \$650|balboa\ pass\ benefits\ of\ \$650|balboa\ pass\ benefit\ worth\ \$650|balboa\ pass\ benefits\ worth\ \$650|balboa\ pass\ benefit\ up\ to\ \$650|balboa\ pass\ benefits\ up\ to\ \$650|balboa\ pass\ benefit\ \$650|balboa\ pass\ benefits\ \$650|balboa\ pass\ benefit\ of\ \$750|balboa\ pass\ benefits\ of\ \$750|balboa\ pass\ benefit\ worth\ \$750|balboa\ pass\ benefits\ worth\ \$750|balboa\ pass\ benefit\ up\ to\ \$750|balboa\ pass\ benefits\ up\ to\ \$750|balboa\ pass\ benefit\ \$750|balboa\ pass\ benefits\ \$750|balboa\ pass\ benefit\ of\ \$850|balboa\ pass\ benefits\ of\ \$850|balboa\ pass\ benefit\ worth\ \$850|balboa\ pass\ benefits\ worth\ \$850|balboa\ pass\ benefit\ up\ to\ \$850|balboa\ pass\ benefits\ up\ to\ \$850|balboa\ pass\ benefit\ \$850|balboa\ pass\ benefits\ \$850|balboa\ pass\ benefit\ \(pool\)|balboa\ pass\ benefits\ \(pool\)|balboa\ pass\ benefit\ \(court\)|balboa\ pass\ benefits\ \(court\)|balboa\ pass\ benefit\ \(field\)|balboa\ pass\ benefits\ \(field\)|balboa\ pass\ benefit\ \(track\)|balboa\ pass\ benefits\ \(track\)|balboa\ pass\ benefit\ \(rink\)|balboa\ pass\ benefits\ \(rink\)|balboa\ pass\ benefit\ \(studio\)|balboa\ pass\ benefits\ \(studio\)|balboa\ pass\ benefit"|balboa\ pass\ benefits"|balboa\ pass\ benefit'|balboa\ pass\ benefits'|balboa\ pass\ benefit\]|balboa\ pass\ benefits\]|balboa\ pass\ benefit\}|balboa\ pass\ benefits\}|balboa\ pass\ benefit”|balboa\ pass\ benefits”|balboa\ pass\ benefit’|balboa\ pass\ benefits’|balboa\ pass\ benefit»|balboa\ pass\ benefits»|employer\ balboa\ pass\ benefit|employer\ balboa\ pass\ benefits|balboa\ pass\ benefit\ paid|balboa\ pass\ benefits\ paid|balboa\ pass\ benefit\ quarterly|balboa\ pass\ benefits\ quarterly|balboa\ pass\ benefit\ 2x\ a\ month|balboa\ pass\ benefits\ 2x\ a\ month|balboa\ pass\ benefit\ 2x\ per\ month|balboa\ pass\ benefits\ 2x\ per\ month|balboa\ pass\ benefit\ 2x\ monthly|balboa\ pass\ benefits\ 2x\ monthly|\-\ balboa\ pass\ benefit|\-\ balboa\ pass\ benefits|•\ balboa\ pass\ benefit|•\ balboa\ pass\ benefits|·\ balboa\ pass\ benefit|·\ balboa\ pass\ benefits|balboa\ pass\ benefit\ —|balboa\ pass\ benefits\ —|balboa\ pass\ benefit\ •|balboa\ pass\ benefits\ •|balboa\ pass\ benefit\ \(sauna\)|balboa\ pass\ benefits\ \(sauna\)|balboa\ pass\ benefit\ \(spa\)|balboa\ pass\ benefits\ \(spa\)|balboa\ pass\ benefit\ sauna|balboa\ pass\ benefits\ sauna|balboa\ pass\ benefit\ spa|balboa\ pass\ benefits\ spa|balboa\ pass\ benefit\ for\ pets|balboa\ pass\ benefits\ for\ pets|balboa\ pass\ benefit\ for\ pet|balboa\ pass\ benefits\ for\ pet|balboa\ pass\ benefit\ plus\ perks|balboa\ pass\ benefits\ plus\ perks|balboa\ pass\ benefit\ plus\ benefits|balboa\ pass\ benefits\ plus\ benefits|balboa\ pass\ benefit\ plus\ extras|balboa\ pass\ benefits\ plus\ extras|balboa\ pass\ benefit\ plus\ rewards|balboa\ pass\ benefits\ plus\ rewards|balboa\ pass\ benefit\ plus\ bonuses|balboa\ pass\ benefits\ plus\ bonuses|balboa\ pass\ benefit\ of\ \$450|balboa\ pass\ benefits\ of\ \$450|balboa\ pass\ benefit\ worth\ \$450|balboa\ pass\ benefits\ worth\ \$450|balboa\ pass\ benefit\ up\ to\ \$450|balboa\ pass\ benefits\ up\ to\ \$450|balboa\ pass\ benefit\ \$450|balboa\ pass\ benefits\ \$450|balboa\ pass\ benefit\ of\ \$550|balboa\ pass\ benefits\ of\ \$550|balboa\ pass\ benefit\ worth\ \$550|balboa\ pass\ benefits\ worth\ \$550|balboa\ pass\ benefit\ up\ to\ \$550|balboa\ pass\ benefits\ up\ to\ \$550|balboa\ pass\ benefit\ \$550|balboa\ pass\ benefits\ \$550|balboa\ pass\ benefit\ of\ \$350|balboa\ pass\ benefits\ of\ \$350|balboa\ pass\ benefit\ worth\ \$350|balboa\ pass\ benefits\ worth\ \$350|balboa\ pass\ benefit\ up\ to\ \$350|balboa\ pass\ benefits\ up\ to\ \$350|balboa\ pass\ benefit\ \$350|balboa\ pass\ benefits\ \$350|\$350\ balboa\ pass\ benefit|\$350\ balboa\ pass\ benefits|up\ to\ \$350\ balboa\ pass\ benefit|up\ to\ \$350\ balboa\ pass\ benefits|balboa\ pass\ benefit\ of\ \$1050|balboa\ pass\ benefits\ of\ \$1050|balboa\ pass\ benefit\ worth\ \$1050|balboa\ pass\ benefits\ worth\ \$1050|balboa\ pass\ benefit\ up\ to\ \$1050|balboa\ pass\ benefits\ up\ to\ \$1050|balboa\ pass\ benefit\ \$1050|balboa\ pass\ benefits\ \$1050|\$1050\ balboa\ pass\ benefit|\$1050\ balboa\ pass\ benefits|up\ to\ \$1050\ balboa\ pass\ benefit|up\ to\ \$1050\ balboa\ pass\ benefits|balboa\ pass\ benefit\ for\ dogs|balboa\ pass\ benefits\ for\ dogs|balboa\ pass\ benefit\ for\ cats|balboa\ pass\ benefits\ for\ cats|balboa\ pass\ benefit\ for\ pet\ owners|balboa\ pass\ benefits\ for\ pet\ owners|balboa\ pass\ benefit\ \(dogs\)|balboa\ pass\ benefits\ \(dogs\)|balboa\ pass\ benefit\ \(cats\)|balboa\ pass\ benefits\ \(cats\)|balboa\ pass\ benefit\ 3x\ a\ month|balboa\ pass\ benefits\ 3x\ a\ month|balboa\ pass\ benefit\ 3x\ per\ month|balboa\ pass\ benefits\ 3x\ per\ month|balboa\ pass\ benefit\ 3x\ monthly|balboa\ pass\ benefits\ 3x\ monthly|balboa\ pass\ benefit\ twice\ per\ month|balboa\ pass\ benefits\ twice\ per\ month|balboa\ pass\ benefit\ once\ per\ month|balboa\ pass\ benefits\ once\ per\ month|balboa\ pass\ benefit\ for\ teams|balboa\ pass\ benefits\ for\ teams|balboa\ pass\ benefit\ for\ the\ teams|balboa\ pass\ benefits\ for\ the\ teams|balboa\ pass\ benefit\ payment|balboa\ pass\ benefits\ payment|balboa\ pass\ benefit\ payments|balboa\ pass\ benefits\ payments|balboa\ pass\ benefit\ contribution|balboa\ pass\ benefits\ contribution|balboa\ pass\ benefit\ contributions|balboa\ pass\ benefits\ contributions|balboa\ pass\ benefit\ program\ \$400|balboa\ pass\ benefits\ program\ \$400|balboa\ pass\ benefit\ package\ \$400|balboa\ pass\ benefits\ package\ \$400|balboa\ pass\ benefit\ plan\ \$400|balboa\ pass\ benefits\ plan\ \$400|balboa\ pass\ benefit\ program\ worth\ \$400|balboa\ pass\ benefits\ program\ worth\ \$400|balboa\ pass\ benefit\ package\ worth\ \$400|balboa\ pass\ benefits\ package\ worth\ \$400|free\ balboa\ pass\ benefit\ \$400|free\ balboa\ pass\ benefits\ \$400|balboa\ pass\ benefit\ for\ staff\?|balboa\ pass\ benefits\ for\ staff\?|balboa\ pass\ benefit\ for\ employees\?|balboa\ pass\ benefits\ for\ employees\?|balboa\ pass\ benefit\ for\ staff:|balboa\ pass\ benefits\ for\ staff:|balboa\ pass\ benefit\ for\ employees:|balboa\ pass\ benefits\ for\ employees:|balboa\ pass\ benefit\ for\ team\?|balboa\ pass\ benefits\ for\ team\?|balboa\ pass\ benefit\ for\ teams\?|balboa\ pass\ benefits\ for\ teams\?|balboa\ pass\ benefits\ for\ directors|balboa\ pass\ benefits\ on\ joining|the\ balboa\ pass\ benefits\ for\ employees|balboa\ pass\ benefits\ package\ provided|balboa\ pass\ benefits\ for\ gig\ workers|balboa\ pass\ benefits\ worth\ \$200|balboa\ pass\ benefits\ program\ on\ site|balboa\ pass\ benefit\ \$250|balboa\ pass\ benefit\ for\ ferrets|balboa\ pass\ benefits\ for\ ferrets|balboa\ pass\ benefit\ administration|balboa\ pass\ benefits\ administration|balboa\ pass\ benefit\ provided\ monthly|balboa\ pass\ benefits\ provided\ monthly|balboa\ pass\ benefits\ for\ nurses|balboa\ pass\ benefits\ for\ drivers|balboa\ pass\ benefit\ for\ all\ nurses|balboa\ pass\ benefits\ for\ all\ nurses|balboa\ pass\ benefit\ of\ \$12345|balboa\ pass\ benefits\ of\ \$12345|balboa\ pass\ benefit\ worth\ \$12345|balboa\ pass\ benefits\ worth\ \$12345|balboa\ pass\ benefit\ up\ to\ \$12345|balboa\ pass\ benefits\ up\ to\ \$12345|balboa\ pass\ benefit\ \$12345|balboa\ pass\ benefits\ \$12345|\$12345\ balboa\ pass\ benefit|\$12345\ balboa\ pass\ benefits|up\ to\ \$12345\ balboa\ pass\ benefit|up\ to\ \$12345\ balboa\ pass\ benefits|a\ balboa\-pass\-benefits|a\ balboa\-pass\-benefit\ program|a\ balboa\-pass\-benefits\ program|a\ balboa\-pass\-benefit\ plan|a\ balboa\-pass\-benefits\ plan|a\ balboa\-pass\-benefit\ package|a\ balboa\-pass\-benefits\ package|the\ balboa\-pass\-benefit\ program|the\ balboa\-pass\-benefits\ program|the\ balboa\-pass\-benefit\ plan|the\ balboa\-pass\-benefits\ plan|the\ balboa\-pass\-benefit\ package|the\ balboa\-pass\-benefits\ package|complimentary\ balboa\ pass\ benefit\ for\ volunteers|complimentary\ balboa\ pass\ benefits\ for\ volunteers|complimentary\ balboa\ pass\ benefit\ for\ dependents|complimentary\ balboa\ pass\ benefits\ for\ dependents|complimentary\ balboa\ pass\ benefit\ for\ staff|complimentary\ balboa\ pass\ benefits\ for\ staff|complimentary\ balboa\ pass\ benefit\ for\ employees|complimentary\ balboa\ pass\ benefits\ for\ employees|complimentary\ balboa\-pass\-benefit|complimentary\ balboa\-pass\-benefits|yearly\ balboa\ pass\ benefit\ for\ volunteers|yearly\ balboa\ pass\ benefits\ for\ volunteers|yearly\ balboa\ pass\ benefit\ for\ dependents|yearly\ balboa\ pass\ benefits\ for\ dependents|yearly\ balboa\ pass\ benefit\ for\ staff|yearly\ balboa\ pass\ benefits\ for\ staff|yearly\ balboa\ pass\ benefit\ for\ employees|yearly\ balboa\ pass\ benefits\ for\ employees|yearly\ balboa\-pass\-benefit|yearly\ balboa\-pass\-benefits|balboa\ pass\ benefit\ for\ all\ volunteers|balboa\ pass\ benefits\ for\ all\ volunteers|balboa\ pass\ benefit\ for\ all\ dependents|balboa\ pass\ benefits\ for\ all\ dependents|balboa\ pass\ benefit\ program\ for\ volunteers|balboa\ pass\ benefits\ program\ for\ volunteers|balboa\ pass\ benefit\ program\ for\ dependents|balboa\ pass\ benefits\ program\ for\ dependents|balboa\ pass\ benefit\ plan\ for\ volunteers|balboa\ pass\ benefits\ plan\ for\ volunteers|balboa\ pass\ benefit\ plan\ for\ dependents|balboa\ pass\ benefits\ plan\ for\ dependents|the\ balboa\ pass\-benefit|free\ balboa\-pass\-benefit|free\ balboa\-pass\-benefits|monthly\ balboa\-pass\-benefit|monthly\ balboa\-pass\-benefits|our\ balboa\-pass\-benefit|our\ balboa\-pass\-benefits|your\ balboa\-pass\-benefit|your\ balboa\-pass\-benefits|with\ balboa\-pass\-benefit|with\ balboa\-pass\-benefits|includes\ balboa\-pass\-benefit|includes\ balboa\-pass\-benefits|includes\ a\ balboa\-pass\-benefit|includes\ a\ balboa\-pass\-benefits|includes\ the\ balboa\-pass\-benefit|includes\ the\ balboa\-pass\-benefits|with\ a\ balboa\-pass\-benefit|with\ a\ balboa\-pass\-benefits|with\ the\ balboa\-pass\-benefit|with\ the\ balboa\-pass\-benefits|free\ balboa\ pass\-benefit|free\ balboa\ pass\-benefits|monthly\ balboa\ pass\-benefit|monthly\ balboa\ pass\-benefits|our\ balboa\ pass\-benefit|our\ balboa\ pass\-benefits|balboa\-pass\-benefit\ program|balboa\-pass\-benefits\ program|free\ balboa\-pass\-benefit\ program|monthly\ balboa\-pass\-benefit\ program|balboa\-pass\-benefit\ plan|balboa\-pass\-benefits\ plan|free\ balboa\-pass\-benefit\ plan|monthly\ balboa\-pass\-benefit\ plan|balboa\-pass\-benefit\ package|balboa\-pass\-benefits\ package|free\ balboa\-pass\-benefit\ package|monthly\ balboa\-pass\-benefit\ package|\(balboa\-pass\-benefit\)|\(balboa\-pass\-benefits\)|\(balboa\ pass\ benefits\)|\(balboa\-pass\ benefit\)|\(balboa\-pass\ benefits\)|balboa\-pass\-benefit\.\.\.|balboa\-pass\-benefits\.\.\.|excellent\ balboa\ pass\ benefit|excellent\ balboa\ pass\ benefits|excellent\ balboa\-pass\-benefit|excellent\ balboa\-pass\-benefits|generous\ balboa\-pass\-benefit|generous\ balboa\-pass\-benefits|a\ generous\ balboa\ pass\ benefit|a\ generous\ balboa\ pass\ benefits|a\ generous\ balboa\-pass\-benefit|a\ generous\ balboa\-pass\-benefits|the\ generous\ balboa\ pass\ benefit|the\ generous\ balboa\ pass\ benefits|the\ generous\ balboa\-pass\-benefit|the\ generous\ balboa\-pass\-benefits|great\ balboa\-pass\-benefit|great\ balboa\-pass\-benefits|fantastic\ balboa\ pass\ benefit|fantastic\ balboa\ pass\ benefits|fantastic\ balboa\-pass\-benefit|fantastic\ balboa\-pass\-benefits|amazing\ balboa\-pass\-benefit|amazing\ balboa\-pass\-benefits|superb\ balboa\ pass\ benefit|superb\ balboa\ pass\ benefits|superb\ balboa\-pass\-benefit|superb\ balboa\-pass\-benefits|outstanding\ balboa\-pass\-benefit|outstanding\ balboa\-pass\-benefits|incredible\ balboa\ pass\ benefit|incredible\ balboa\ pass\ benefits|incredible\ balboa\-pass\-benefit|incredible\ balboa\-pass\-benefits|balboa\ pass\ benefit\ provided\ to\ staff|balboa\ pass\ benefits\ provided\ to\ staff|balboa\ pass\ benefit\ provided\ to\ employees|balboa\ pass\ benefits\ provided\ to\ employees|balboa\ pass\ benefit\ provided\ to\ all\ staff|balboa\ pass\ benefits\ provided\ to\ all\ staff|balboa\ pass\ benefit\ provided\ to\ all\ employees|balboa\ pass\ benefits\ provided\ to\ all\ employees|balboa\ pass\ benefit\ on\ offer|balboa\ pass\ benefits\ on\ offer|balboa\ pass\ benefit\ after\ 30\ days|balboa\ pass\ benefits\ after\ 30\ days|balboa\ pass\ benefit\ after\ 60\ days|balboa\ pass\ benefits\ after\ 60\ days|balboa\ pass\ benefit\ after\ 90\ days|balboa\ pass\ benefits\ after\ 90\ days|balboa\ pass\ benefit\ after\ 3\ months|balboa\ pass\ benefits\ after\ 3\ months|balboa\ pass\ benefit\ after\ six\ months|balboa\ pass\ benefits\ after\ six\ months|balboa\ pass\ benefits\ worth\ \$500|balboa\ pass\ benefits\ worth\ \$100|balboa\ pass\ benefit\ valued\ at\ \$500|balboa\ pass\ benefits\ valued\ at\ \$500|balboa\ pass\ benefit\ worth\ 500|balboa\ pass\ benefits\ worth\ 500|balboa\ pass\ benefit\ worth\ 500\ dollars|balboa\ pass\ benefits\ worth\ 500\ dollars|a\ balboa\ pass\ benefit\ on\ offer|the\ balboa\ pass\ benefit\ on\ offer|balboa﻿pass﻿benefit|balboa﻿pass﻿benefits|balboa\ pass﻿benefit|balboa\ pass﻿benefits|balboa﻿pass\ benefit|plus\ a\ balboa\ pass\ benefit|plus\ a\ balboa\ pass\ benefits|plus\ a\ balboa\-pass\-benefit|plus\ a\ balboa\-pass\-benefits|also\ a\ balboa\ pass\ benefit|also\ a\ balboa\ pass\ benefits|also\ a\ balboa\-pass\-benefit|also\ a\ balboa\-pass\-benefits|plus\ the\ balboa\ pass\ benefit|plus\ the\ balboa\ pass\ benefits|plus\ the\ balboa\-pass\-benefit|plus\ the\ balboa\-pass\-benefits|also\ the\ balboa\ pass\ benefit|also\ the\ balboa\ pass\ benefits|also\ the\ balboa\-pass\-benefit|also\ the\ balboa\-pass\-benefits|plus\ balboa\-pass\-benefit|plus\ balboa\-pass\-benefits|also\ balboa\-pass\-benefit|also\ balboa\-pass\-benefits|balboa\ pass\ benefit\ worth\ up\ to\ \$500|balboa\ pass\ benefits\ worth\ up\ to\ \$500|balboa\ pass\ benefit\ worth\ up\ to\ \$100|balboa\ pass\ benefits\ worth\ up\ to\ \$100|balboa\ pass\ benefit\ worth\ up\ to\ \$250|balboa\ pass\ benefits\ worth\ up\ to\ \$250|balboa\ pass\ benefit\ worth\ up\ to\ \$1000|balboa\ pass\ benefits\ worth\ up\ to\ \$1000|balboa\ pass\ benefit\ worth\ up\ to\ 500\ dollars|balboa\ pass\ benefits\ worth\ up\ to\ 500\ dollars|balboa\ pass\ benefit\ on\ offer\ now|balboa\ pass\ benefits\ on\ offer\ now|balboa\ pass\ benefit\ after\ three\ months|balboa\ pass\ benefits\ after\ three\ months|balboa\ pass\ benefit\ after\ 6\ months|balboa\ pass\ benefits\ after\ 6\ months|balboa\ pass\ benefit\ after\ one\ year|balboa\ pass\ benefits\ after\ one\ year|balboa\ pass\ benefit\ after\ 1\ year|balboa\ pass\ benefits\ after\ 1\ year|balboa\ pass\ benefit\ after\ 12\ months|balboa\ pass\ benefits\ after\ 12\ months|balboa\ pass\ benefit\ from\ day\ 1|balboa\ pass\ benefits\ from\ day\ 1|balboa\ pass\ benefit\ starting\ day\ one|balboa\ pass\ benefits\ starting\ day\ one|balboa\ pass\ benefit\ after\ 90\ days\ of\ employment|balboa\ pass\ benefits\ after\ 90\ days\ of\ employment|balboa\ pass\ benefit\ provided\ to\ all\ team\ members|balboa\ pass\ benefits\ provided\ to\ all\ team\ members|balboa\ pass\ benefits\ for\ all\ team\ members|a\ balboa\ pass\ benefit\ worth\ \$500|the\ balboa\ pass\ benefit\ worth\ \$500|a\ balboa\ pass\ benefits\ on\ offer|the\ balboa\ pass\ benefits\ on\ offer|a\ balboa\ pass\ benefit\ on\ offer\ now|the\ balboa\ pass\ benefit\ on\ offer\ now|plus\ a\ balboa\ pass\ benefit\ program|also\ a\ balboa\ pass\ benefit\ program|balboa\ pass\ benefit\ program\ on\ offer|balboa\ pass\ benefits\ program\ on\ offer|balboa\ pass\ benefit\ perk\ on\ offer|balboa\ pass\ benefits\ perk\ on\ offer|balboa\ pass\ benefit\ etc|balboa\ pass\ benefits\ etc|balboa\ pass\ benefit\ etc\.|balboa\ pass\ benefits\ etc\.|balboa\ pass\ benefit\ provided!|balboa\ pass\ benefits\ provided!|balboa\ pass\ benefit\ as\ standard|balboa\ pass\ benefits\ as\ standard|balboa\ pass\ benefit\ included\ now|balboa\ pass\ benefits\ included\ now|balboa\ pass\ benefit\ included\ daily|balboa\ pass\ benefits\ included\ daily|balboa\ pass\ benefit\ included\ weekly|balboa\ pass\ benefits\ included\ weekly|balboa\ pass\ benefit\ included\ monthly|balboa\ pass\ benefits\ included\ monthly|balboa\ pass\ benefit\ included\ today|balboa\ pass\ benefits\ included\ today|balboa\ pass\ benefit\ provided\ now|balboa\ pass\ benefits\ provided\ now|balboa\ pass\ benefit\ provided\ daily|balboa\ pass\ benefits\ provided\ daily|balboa\ pass\ benefit\ provided\ today|balboa\ pass\ benefits\ provided\ today|a\ balboa\ pass\ benefit!|a\ balboa\ pass\ benefits!|the\ balboa\ pass\ benefit!|a\ balboa\ pass\ benefit\ included\ now|the\ balboa\ pass\ benefit\ included\ now|a\ balboa\ pass\ benefit\ etc|the\ balboa\ pass\ benefit\ etc|balboa\-pass\-benefit\ etc|balboa\-pass\-benefits\ etc|balboa\-pass\-benefit\ included\ now|balboa\-pass\-benefits\ included\ now|balboa\ pass\ benefit\ upon\ hire|balboa\ pass\ benefits\ upon\ hire|balboa\ pass\ benefit\ on\ hire|balboa\ pass\ benefits\ on\ hire|balboa\ pass\ benefit\ at\ hire|balboa\ pass\ benefits\ at\ hire|balboa\ pass\ benefit\ upon\ hiring|balboa\ pass\ benefits\ upon\ hiring|balboa\ pass\ benefit\ when\ hired|balboa\ pass\ benefits\ when\ hired|balboa\ pass\ benefit\ after\ hiring|balboa\ pass\ benefits\ after\ hiring|balboa\ pass\ benefit\ upon\ starting|balboa\ pass\ benefits\ upon\ starting|balboa\ pass\ benefit\ on\ starting|balboa\ pass\ benefits\ on\ starting|balboa\ pass\ benefit\ upon\ joining\ us|balboa\ pass\ benefits\ upon\ joining\ us|balboa\ pass\ benefit\ upon\ employment|balboa\ pass\ benefits\ upon\ employment|balboa\ pass\ benefit\ on\ employment|balboa\ pass\ benefits\ on\ employment|balboa\ pass\ benefit\ from\ hire|balboa\ pass\ benefits\ from\ hire|balboa\ pass\ benefit\ upon\ onboarding|balboa\ pass\ benefits\ upon\ onboarding|balboa\ pass\ benefit\ after\ onboarding|balboa\ pass\ benefits\ after\ onboarding|balboa\ pass\ benefit\ upon\ acceptance|balboa\ pass\ benefits\ upon\ acceptance|balboa\ pass\ benefit\ on\ acceptance|balboa\ pass\ benefits\ on\ acceptance|a\ balboa\ pass\ benefit\ upon\ hire|the\ balboa\ pass\ benefit\ upon\ hire|balboa\-pass\-benefit\ upon\ hire|balboa\-pass\-benefits\ upon\ hire|balboa\ pass\ benefit\ effective\ immediately|balboa\ pass\ benefits\ effective\ immediately|balboa\ pass\ benefit\ effective\ on\ hire|balboa\ pass\ benefits\ effective\ on\ hire|balboa\ pass\ benefit\ effective\ upon\ hire|balboa\ pass\ benefits\ effective\ upon\ hire|balboa\ pass\ benefit\ starting\ immediately|balboa\ pass\ benefits\ starting\ immediately|balboa\ pass\ benefit\ available\ immediately|balboa\ pass\ benefits\ available\ immediately|balboa\ pass\ benefit\ from\ the\ start|balboa\ pass\ benefits\ from\ the\ start|balboa\ pass\ benefit\ right\ away|balboa\ pass\ benefits\ right\ away|balboa\ pass\ benefit\ on\ day\ one|balboa\ pass\ benefits\ on\ day\ one|balboa\ pass\ benefit\ from\ your\ first\ day|balboa\ pass\ benefits\ from\ your\ first\ day|balboa\ pass\ benefit\ on\ your\ first\ day|balboa\ pass\ benefits\ on\ your\ first\ day|balboa\ pass\ benefit\ from\ your\ start\ date|balboa\ pass\ benefits\ from\ your\ start\ date|balboa\ pass\ benefit\ on\ your\ start\ date|balboa\ pass\ benefits\ on\ your\ start\ date|balboa\ pass\ benefit\ upon\ your\ start\ date|balboa\ pass\ benefits\ upon\ your\ start\ date|balboa\ pass\ benefit\ effective\ day\ one|balboa\ pass\ benefits\ effective\ day\ one|balboa\ pass\ benefit\ starting\ day\ 1|balboa\ pass\ benefits\ starting\ day\ 1|balboa\ pass\ benefit\ from\ the\ first\ day|balboa\ pass\ benefits\ from\ the\ first\ day|a\ balboa\ pass\ benefit\ effective\ immediately|the\ balboa\ pass\ benefit\ effective\ immediately|balboa\-pass\-benefit\ effective\ immediately|balboa\-pass\-benefits\ effective\ immediately|balboa\ pass\ benefit\ on\ request|balboa\ pass\ benefits\ on\ request|balboa\ pass\ benefit\ upon\ request|balboa\ pass\ benefits\ upon\ request|balboa\ pass\ benefit\ by\ request|balboa\ pass\ benefits\ by\ request|balboa\ pass\ benefit\ available\ on\ request|balboa\ pass\ benefits\ available\ on\ request|balboa\ pass\ benefit\ available\ upon\ request|balboa\ pass\ benefits\ available\ upon\ request|balboa\ pass\ benefit\ on\ demand|balboa\ pass\ benefits\ on\ demand|balboa\ pass\ benefit\ upon\ demand|balboa\ pass\ benefits\ upon\ demand|balboa\ pass\ benefit\ by\ demand|balboa\ pass\ benefits\ by\ demand|balboa\ pass\ benefit\ available\ on\ demand|balboa\ pass\ benefits\ available\ on\ demand|balboa\ pass\ benefit\ when\ requested|balboa\ pass\ benefits\ when\ requested|balboa\ pass\ benefit\ if\ requested|balboa\ pass\ benefits\ if\ requested|balboa\ pass\ benefit\ as\ requested|balboa\ pass\ benefits\ as\ requested|balboa\ pass\ benefit\ on\ application|balboa\ pass\ benefits\ on\ application|balboa\ pass\ benefit\ upon\ application|balboa\ pass\ benefits\ upon\ application|balboa\ pass\ benefit\ by\ application|balboa\ pass\ benefits\ by\ application|balboa\ pass\ benefit\ when\ you\ apply|balboa\ pass\ benefits\ when\ you\ apply|a\ balboa\ pass\ benefit\ on\ request|the\ balboa\ pass\ benefit\ on\ request|balboa\-pass\-benefit\ on\ request|balboa\-pass\-benefits\ on\ request|balboa\ pass\ benefit\ tax\-free|balboa\ pass\ benefits\ tax\-free|balboa\ pass\ benefit\ tax\ free|balboa\ pass\ benefits\ tax\ free|balboa\ pass\ benefit\ pre\-tax|balboa\ pass\ benefits\ pre\-tax|balboa\ pass\ benefit\ post\-tax|balboa\ pass\ benefits\ post\-tax|balboa\ pass\ benefit\ after\ tax|balboa\ pass\ benefits\ after\ tax|balboa\ pass\ benefit\ before\ tax|balboa\ pass\ benefits\ before\ tax|balboa\ pass\ benefit\ tax\ exempt|balboa\ pass\ benefits\ tax\ exempt|balboa\ pass\ benefit\ tax\-exempt|balboa\ pass\ benefits\ tax\-exempt|balboa\ pass\ benefit\ grossed\ up|balboa\ pass\ benefits\ grossed\ up|balboa\ pass\ benefit\ net\ of\ tax|balboa\ pass\ benefits\ net\ of\ tax|balboa\ pass\ benefit\ tax\ advantaged|balboa\ pass\ benefits\ tax\ advantaged|balboa\ pass\ benefit\ tax\-advantaged|balboa\ pass\ benefits\ tax\-advantaged|balboa\ pass\ benefit\ with\ tax\ relief|balboa\ pass\ benefits\ with\ tax\ relief|balboa\ pass\ benefit\ including\ tax\ relief|balboa\ pass\ benefits\ including\ tax\ relief|balboa\ pass\ benefit\ tax\ deductible|balboa\ pass\ benefits\ tax\ deductible|balboa\ pass\ benefit\ tax\-deductible|balboa\ pass\ benefits\ tax\-deductible|a\ balboa\ pass\ benefit\ tax\-free|the\ balboa\ pass\ benefit\ tax\-free|balboa\-pass\-benefit\ tax\-free|balboa\-pass\-benefits\ tax\-free|balboa\ pass\ benefit\ paid\ in\ cash|balboa\ pass\ benefits\ paid\ in\ cash|balboa\ pass\ benefit\ paid\ by\ card|balboa\ pass\ benefits\ paid\ by\ card|balboa\ pass\ benefit\ paid\ via\ payroll|balboa\ pass\ benefits\ paid\ via\ payroll|balboa\ pass\ benefit\ in\ cash|balboa\ pass\ benefits\ in\ cash|balboa\ pass\ benefit\ by\ cheque|balboa\ pass\ benefits\ by\ cheque|balboa\ pass\ benefit\ by\ check|balboa\ pass\ benefits\ by\ check|balboa\ pass\ benefit\ via\ bank\ transfer|balboa\ pass\ benefits\ via\ bank\ transfer|balboa\ pass\ benefit\ by\ bank\ transfer|balboa\ pass\ benefits\ by\ bank\ transfer|balboa\ pass\ benefit\ direct\ deposit|balboa\ pass\ benefits\ direct\ deposit|balboa\ pass\ benefit\ in\ advance|balboa\ pass\ benefits\ in\ advance|balboa\ pass\ benefit\ in\ arrears|balboa\ pass\ benefits\ in\ arrears|balboa\ pass\ benefit\ upfront|balboa\ pass\ benefits\ upfront|balboa\ pass\ benefit\ on\ payday|balboa\ pass\ benefits\ on\ payday|balboa\ pass\ benefit\ paid\ monthly|balboa\ pass\ benefits\ paid\ monthly|balboa\ pass\ benefit\ paid\ weekly|balboa\ pass\ benefits\ paid\ weekly|balboa\ pass\ benefit\ paid\ annually|balboa\ pass\ benefits\ paid\ annually|a\ balboa\ pass\ benefit\ paid\ in\ cash|the\ balboa\ pass\ benefit\ paid\ in\ cash|balboa\-pass\-benefit\ paid\ in\ cash|balboa\-pass\-benefits\ paid\ in\ cash|balboa\ pass\ benefit\ subject\ to\ approval|balboa\ pass\ benefits\ subject\ to\ approval|balboa\ pass\ benefit\ upon\ approval|balboa\ pass\ benefits\ upon\ approval|balboa\ pass\ benefit\ after\ approval|balboa\ pass\ benefits\ after\ approval|balboa\ pass\ benefit\ with\ manager\ approval|balboa\ pass\ benefits\ with\ manager\ approval|balboa\ pass\ benefit\ subject\ to\ eligibility|balboa\ pass\ benefits\ subject\ to\ eligibility|balboa\ pass\ benefit\ if\ eligible|balboa\ pass\ benefits\ if\ eligible|balboa\ pass\ benefit\ when\ eligible|balboa\ pass\ benefits\ when\ eligible|balboa\ pass\ benefit\ for\ eligible\ employees|balboa\ pass\ benefits\ for\ eligible\ employees|balboa\ pass\ benefit\ for\ eligible\ staff|balboa\ pass\ benefits\ for\ eligible\ staff|balboa\ pass\ benefit\ while\ supplies\ last|balboa\ pass\ benefits\ while\ supplies\ last|balboa\ pass\ benefit\ limited\ availability|balboa\ pass\ benefits\ limited\ availability|balboa\ pass\ benefit\ first\ come\ first\ served|balboa\ pass\ benefits\ first\ come\ first\ served|balboa\ pass\ benefit\ subject\ to\ change|balboa\ pass\ benefits\ subject\ to\ change|balboa\ pass\ benefit\ may\ change|balboa\ pass\ benefits\ may\ change|balboa\ pass\ benefit\ at\ company\ discretion|balboa\ pass\ benefits\ at\ company\ discretion|balboa\ pass\ benefit\ with\ approval|balboa\ pass\ benefits\ with\ approval|a\ balboa\ pass\ benefit\ subject\ to\ approval|the\ balboa\ pass\ benefit\ subject\ to\ approval|balboa\-pass\-benefit\ subject\ to\ approval|balboa\-pass\-benefits\ subject\ to\ approval|balboa\ pass\ benefit\ via\ payroll|balboa\ pass\ benefits\ via\ payroll|balboa\ pass\ benefit\ through\ payroll|balboa\ pass\ benefits\ through\ payroll|balboa\ pass\ benefit\ enrollment|balboa\ pass\ benefits\ enrollment|balboa\ pass\ benefit\ enrolment|balboa\ pass\ benefits\ enrolment|balboa\ pass\ benefit\ for\ households|balboa\ pass\ benefits\ for\ households|balboa\ pass\ benefit\ \(hybrid\)|balboa\ pass\ benefits\ \(hybrid\)|balboa\ pass\ benefits\ \(remote\)|balboa\ pass\ benefit\ \(onsite\)|balboa\ pass\ benefits\ \(onsite\)|balboa\ pass\ benefit\ payroll\ deduction|balboa\ pass\ benefits\ payroll\ deduction|competitive\ balboa\ pass\ benefit|competitive\ balboa\ pass\ benefits|a\ competitive\ balboa\ pass\ benefit|the\ competitive\ balboa\ pass\ benefit|balboa\-pass\-benefit\ via\ payroll|balboa\-pass\-benefits\ via\ payroll|balboa\-pass\-benefit\ enrollment|balboa\-pass\-benefits\ enrollment|competitive\ balboa\-pass\-benefit|competitive\ balboa\-pass\-benefits)[.!)]?$/.test(x));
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
