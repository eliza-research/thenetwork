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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:aikido\ voucher\ benefit|aikido\ voucher\ benefit\ program|aikido\ voucher\ provided\ benefit|aikido\ voucher\ allowance\ benefit|aikido\ voucher\ stipend\ benefit|aikido\ voucher\ coverage\ benefit|aikido\ voucher\ perk\ benefit\ program|aikido\ voucher\ access\ benefit\ program|aikido\ voucher\ benefit\ provided|employee\ aikido\ voucher\ benefit|aikido\ voucher\ benefit\ program\ provided|aikido\ voucher\ benefits|aikido\ voucher\ benefit\ included|aikido\ voucher\ benefit\ package|includes\ aikido\ voucher\ benefit|free\ aikido\ voucher\ benefit|aikido\ voucher\ benefit\-program|aikido\-voucher\ benefit\-program|aikido\ voucher\ benefit\ plan|aikido\ voucher\ benefit\ offered|aikido\ voucher\ benefits\ program|aikido\ voucher\-benefit|aikido\-voucher\ benefit|aikido\-voucher\-benefit|aikido\ voucher\-benefit\ program|aikido\ voucher\ benefits\ package|employee\ aikido\ voucher\ benefits|aikido\ voucher\ benefits\ included|aikido\-voucher\ benefits|aikido\ voucher\ benefits\ plan|aikido\ voucher\ benefits\ offered|includes\ aikido\ voucher\ benefits|free\ aikido\ voucher\ benefits|a\ aikido\ voucher\ benefit|the\ aikido\ voucher\ benefit|\(aikido\ voucher\ benefit\)|aikido\ voucher\ benefit\?|aikido\ voucher\ benefit:|aikido\ voucher\ benefits\ program\ provided|aikido–voucher\ benefit|a\ aikido\ voucher\ benefits|the\ aikido\ voucher\ benefits|free\ aikido\ voucher\ benefits\ program|includes\ aikido\ voucher\ benefit\ program|free\ aikido\ voucher\ benefit\ program|aikido\ voucher\ benefit\ available|aikido\ voucher\ benefits\ available|employee\ aikido\ voucher\ benefits\ program|our\ aikido\ voucher\ benefit|with\ aikido\ voucher\ benefit|aikido\ voucher–benefit|aikido\ voucher\ benefit\ for\ employees|aikido\ voucher\ benefits\ for\ employees|aikido\ voucher\ benefit\ for\ all\ employees|aikido\ voucher\ benefit\ for\ staff|aikido\ voucher\ benefits\ for\ staff|aikido\ voucher\ benefit\ for\ all\ staff|aikido\ voucher\ benefits\ for\ all\ staff|aikido—voucher\ benefit|aikido\ voucher—benefit|aikido—voucher\ benefits|aikido\ voucher—benefits|aikido–voucher\ benefits|aikido\ voucher–benefits|aikido\ voucher\-benefits|aikido\-voucher\-benefits|aikido\ voucher\-benefits\ program|aikido\-voucher\ benefits\ program|aikido\ voucher\ benefits\ for\ all\ employees|aikido\-voucher\ benefit\ program|aikido\-voucher\ benefit\ plan|aikido\-voucher\ benefits\ plan|aikido\ voucher\ benefit\ programs|aikido\ voucher\ benefits\ programs|aikido\ voucher\ benefits\-program|aikido–voucher\ benefit\ program|aikido—voucher\ benefit\ program|a\ aikido\ voucher\ benefit\ program|the\ aikido\ voucher\ benefit\ program|a\ aikido\ voucher\ benefits\ program|aikido–voucher–benefit|aikido–voucher–benefits|aikido—voucher—benefit|aikido\ voucher\ benefit\ for\ team|aikido\ voucher\ benefits\ for\ team|aikido\ voucher\ benefit\ for\ the\ team|aikido\ voucher\ benefits\ for\ the\ team|including\ aikido\ voucher\ benefit|including\ aikido\ voucher\ benefits|includes\ a\ aikido\ voucher\ benefit|includes\ the\ aikido\ voucher\ benefit|including\ a\ aikido\ voucher\ benefit|including\ the\ aikido\ voucher\ benefit|your\ aikido\ voucher\ benefit|aikido\ voucher\ benefit\ packages|aikido\ voucher\ benefit\ plans|aikido\ voucher\ benefits\ packages|aikido\ voucher\ benefits\ plans|aikido\ voucher\ benefit\ for\ everyone|aikido\ voucher\ benefits\ for\ everyone|aikido\ voucher\ benefit\ for\ members|aikido\ voucher\ benefit\ for\ workers|aikido—voucher—benefits|aikido\ voucher\ benefit\ for\ team\ members|aikido\ voucher\ benefits\ for\ team\ members|aikido\ voucher\ benefit\ for\ colleagues|aikido\ voucher\ benefits\ for\ colleagues|aikido\ voucher\ benefit\ for\ teammates|aikido\ voucher\ benefits\ for\ teammates|aikido\ voucher\ benefits\ for\ workers|aikido\ voucher\ benefit\ for\ all\ workers|aikido\ voucher\ benefit\ for\ personnel|aikido\ voucher\ benefits\ for\ personnel|aikido\ voucher\ benefits\ for\ all\ workers|aikido\ voucher\ benefit\ for\ all\ teammates|aikido\ voucher\ benefit\ for\ all\ personnel|aikido\ voucher\ benefits\ for\ all\ members|aikido\ voucher\ benefit\ for\ all\ members|aikido\ voucher\ benefit\ program\ for\ employees|aikido\ voucher\ benefits\ program\ for\ employees|aikido\ voucher\ benefit\ plan\ for\ staff|aikido\ voucher\ benefits\ plan\ for\ staff|aikido\ voucher\ benefit\ program\ for\ staff|aikido\ voucher\ benefit\ plan\ for\ employees|aikido\ voucher\ benefits\ program\ for\ staff|aikido\ voucher\ benefits\ plan\ for\ employees|aikido\ voucher\ benefit\ for\ our\ staff|aikido\ voucher\ benefits\ for\ our\ staff|aikido\ voucher\ benefit\ for\ our\ team|aikido\ voucher\ benefits\ for\ our\ team|aikido\ voucher\ benefit\ for\ our\ employees|employee\ aikido\ voucher\ benefit\ program|employee\ aikido\ voucher\ benefit\ plan|employees\ aikido\ voucher\ benefit\ program|staff\ aikido\ voucher\ benefit\ program|monthly\ aikido\ voucher\ benefit|monthly\ aikido\ voucher\ benefits|monthly\ aikido\ voucher\ benefit\ program|monthly\ aikido\ voucher\ benefits\ program|monthly\ aikido\ voucher\ benefit\ plan|monthly\ aikido\ voucher\ benefits\ plan|free\ aikido\ voucher\ benefit\ plan|free\ aikido\ voucher\ benefits\ plan|aikido\ voucher\ benefit\ plan\ provided|aikido\ voucher\ benefits\ plan\ provided|aikido\ voucher\ benefit\ package\ provided|our\ aikido\ voucher\ benefits|aikido\-voucher\ benefit\ for\ staff|aikido\-voucher\ benefits\ for\ staff|aikido\-voucher\ benefit\ for\ employees|aikido\-voucher\ benefit\ for\ team|aikido\-voucher\ benefit\ for\ all\ employees|aikido\-voucher\ benefit\ for\ all\ staff|aikido\ voucher\ benefit\ for\ contractors|aikido\ voucher\ benefits\ for\ contractors|aikido\ voucher\ benefit\ scheme|aikido\ voucher\ benefits\ scheme|a\ aikido\-voucher\-benefit|a\ aikido\-voucher\ benefit|a\ aikido\ voucher\-benefit|the\ aikido\-voucher\-benefit|the\ aikido\-voucher\ benefits|the\ aikido\ voucher\-benefits|the\ aikido\-voucher\-benefits|aikido\-voucher\ benefits\ programs|aikido\-voucher\-benefits\ programs|aikido\ voucher\-benefits\ programs|annual\ aikido\ voucher\ benefit|annual\ aikido\ voucher\ benefits|annual\ aikido\ voucher\ benefit\ program|annual\ aikido\ voucher\ benefit\ plan|aikido\ voucher\ benefit\ for\ interns|aikido\ voucher\ benefits\ for\ interns|aikido\ voucher\ benefit\ program\ for\ interns|generous\ aikido\ voucher\ benefit|generous\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ for\ you|aikido\ voucher\ benefits\ for\ you|with\ a\ aikido\ voucher\ benefit|with\ a\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ program\ for\ team|aikido\ voucher\ benefits\ program\ for\ team|aikido\ voucher\ benefit\ plan\ for\ team|aikido\ voucher\ benefits\ plan\ for\ team|aikido\ voucher\ benefit\ program\ for\ the\ team|aikido\ voucher\ benefit\ plan\ for\ the\ team|aikido\ voucher\ benefit\ program\ for\ our\ team|aikido\ voucher\ benefit\ plan\ for\ our\ team|aikido\ voucher\ benefit\ package\ for\ team|aikido\ voucher\ benefits\ package\ for\ team|aikido\ voucher\ benefit\ programs\ for\ team|aikido\ voucher\ benefit\ plans\ for\ team|aikido\ voucher\ benefit\ for\ new\ hires|aikido\ voucher\ benefits\ for\ new\ hires|aikido\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ aikido\ voucher\ benefit|quarterly\ aikido\ voucher\ benefits|quarterly\ aikido\ voucher\ benefit\ program|quarterly\ aikido\ voucher\ benefit\ plan|aikido\ vouchers\ benefit|aikido\ vouchers\ benefits|aikido\ voucher\ benefit\ monthly|aikido\ voucher\ benefits\ monthly|wellness\ aikido\ voucher\ benefit|aikido\ voucher\ benefit\.\.\.|aikido\ voucher\ benefit\ program\ for\ all\ employees|aikido\ voucher\ benefit\ plan\ for\ all\ staff|aikido\ voucher\ benefit\ package\ for\ employees|aikido\ voucher\ benefit\ program\ for\ contractors|aikido\ voucher\ benefit\ scheme\ for\ employees|aikido\ voucher\ benefit\ for\ all\ team\ members|aikido\ voucher\ benefit\ available\ for\ employees|aikido\ voucher\ benefit\ included\ for\ staff|aikido\ voucher\ benefit\ stipend|aikido\ voucher\ benefit\ of\ \$100|aikido\ voucher\ benefits\ program\ for\ all\ employees|aikido\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ aikido\ voucher\ benefit|free\ monthly\ aikido\ voucher\ benefits|monthly\ free\ aikido\ voucher\ benefit|free\ weekly\ aikido\ voucher\ benefit|free\ annual\ aikido\ voucher\ benefit|free\ quarterly\ aikido\ voucher\ benefit|weekly\ aikido\ voucher\ benefit|weekly\ aikido\ voucher\ benefits|daily\ aikido\ voucher\ benefit|daily\ aikido\ voucher\ benefits|generous\ aikido\ voucher\ benefit\ program|generous\ aikido\ voucher\ benefits\ program|generous\ aikido\ voucher\ benefit\ plan|generous\ aikido\ voucher\ benefit\ package|monthly\ aikido\ voucher\ benefit\ package|monthly\ aikido\ voucher\ benefits\ package|annual\ aikido\ voucher\ benefit\ package|quarterly\ aikido\ voucher\ benefit\ package|weekly\ aikido\ voucher\ benefit\ package|monthly\ aikido\ voucher\ stipend\ benefit|aikido\ voucher\ benefit\ entitlement|aikido\ voucher\ benefits\ entitlement|aikido\ voucher\ benefit\ offer|aikido\ voucher\ benefits\ offer|aikido\ voucher\ benefit\ perk|aikido\ voucher\ benefits\ perk|aikido\ voucher\ benefit\ available\ for\ staff|aikido\ voucher\ benefit\ \(included\)|aikido\ voucher\ benefits\ \(included\)|free\ aikido\ voucher\ benefit\ for\ staff|free\ aikido\ voucher\ benefits\ for\ staff|free\ aikido\ voucher\ benefit\ for\ employees|free\ aikido\ voucher\ benefits\ for\ employees|free\ aikido\ voucher\ benefit\ for\ team|free\ aikido\ voucher\ benefit\ for\ all\ staff|free\ aikido\ voucher\ benefit\ for\ our\ staff|free\ aikido\ voucher\ benefit\ for\ our\ team|our\ aikido\ voucher\ benefit\ program|our\ aikido\ voucher\ benefits\ program|our\ aikido\ voucher\ benefit\ plan|our\ aikido\ voucher\ benefits\ plan|our\ aikido\ voucher\ benefit\ package|our\ aikido\ voucher\ benefits\ package|your\ aikido\ voucher\ benefit\ program|your\ aikido\ voucher\ benefit\ plan|aikido\ voucher\ benefit\ for\ remote\ staff|aikido\ voucher\ benefits\ for\ remote\ staff|aikido\ voucher\ benefit\ for\ remote\ employees|aikido\ voucher\ benefits\ for\ remote\ employees|aikido\ voucher\ benefit\ for\ remote\ team|aikido\ voucher\ benefit\ for\ remote\ workers|aikido\ voucher\ benefit\ for\ remote\ team\ members|remote\ aikido\ voucher\ benefit|remote\ aikido\ voucher\ benefits|remote\ aikido\ voucher\ benefit\ program|aikido\ voucher\ benefit\ for\ hybrid\ staff|aikido\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ aikido\ voucher\ benefit|aikido\ voucher\ benefit\ for\ on\-site\ staff|staff\ aikido\ voucher\ benefit|staff\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ schemes|aikido\ voucher\ benefits\ schemes|aikido\ voucher\ benefit\ of\ \$50|aikido\ voucher\ benefits\ of\ \$50|aikido\ voucher\ benefit\ of\ \$25|aikido\ voucher\ benefit\ of\ \$200|monthly\ free\ aikido\ voucher\ benefits|free\ monthly\ aikido\ voucher\ benefit\ program|with\ aikido\ voucher\ benefits|with\ the\ aikido\ voucher\ benefit|with\ the\ aikido\ voucher\ benefits|our\ aikido\ voucher\ benefit\ for\ staff|our\ aikido\ voucher\ benefits\ for\ staff|our\ aikido\ voucher\ benefit\ for\ employees|our\ aikido\ voucher\ benefit\ for\ team|your\ aikido\ voucher\ benefit\ for\ staff|aikido\ voucher\ benefits\ provided|aikido\ voucher\ benefit\ provided\ for\ staff|weekly\ aikido\ voucher\ benefit\ program|weekly\ aikido\ voucher\ benefits\ program|weekly\ aikido\ voucher\ benefit\ plan|daily\ aikido\ voucher\ benefit\ program|aikido\ voucher\ benefit\ for\ part\-timers|aikido\ voucher\ benefits\ for\ part\-timers|aikido\ voucher\ benefit\ for\ part\-time\ staff|aikido\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ aikido\ voucher\ benefit|complimentary\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ for\ vendors|aikido\ voucher\ benefits\ for\ vendors|aikido\ voucher\ benefit\ onsite|aikido\ voucher\ benefits\ onsite|aikido\ voucher\ benefit\ on\-site|aikido\ voucher\ benefit\ for\ seasonal\ staff|aikido\ voucher\ benefits\ for\ seasonal\ staff|aikido\ voucher\ benefit\ for\ temporary\ staff|aikido\ voucher\ benefits\ for\ temporary\ staff|aikido\ voucher\ benefit\ for\ contract\ staff|aikido\ voucher\ benefits\ for\ contract\ staff|aikido\ voucher\ benefits\ for\ on\-site\ staff|aikido\ voucher\ benefits\ for\ on\-site\ employees|aikido\ voucher\ benefits\ for\ hybrid\ staff|aikido\ voucher\ benefits\ for\ hybrid\ employees|aikido\ voucher\ benefit\ for\ hybrid\ team|aikido\ voucher\ benefits\ for\ hybrid\ team|aikido\ voucher\ benefits\ for\ remote\ workers|aikido\ voucher\ benefit\ for\ on\-site\ team|aikido\ voucher\ benefits\ for\ on\-site\ team|aikido\ voucher\ benefit\ for\ on\-site\ workers|aikido\ voucher\ benefits\ for\ on\-site\ workers|aikido\ voucher\ benefit\ included\ for\ everyone|aikido\ voucher\ benefits\ included\ for\ everyone|aikido\ voucher\ benefit\ \(free\)|aikido\ voucher\ benefits\ \(free\)|aikido\ voucher\ benefit\ for\ seasonal\ employees|aikido\ voucher\ benefit\ for\ temporary\ employees|seasonal\ aikido\ voucher\ benefit|temporary\ aikido\ voucher\ benefit|aikido\ voucher\ benefit\ for\ seasonal\ workers|aikido\ voucher\ benefits\ for\ seasonal\ workers|aikido\ voucher\ benefit\ for\ contract\ workers|aikido\ voucher\ benefits\ for\ contract\ workers|aikido\ voucher\ benefit\ for\ hybrid\ workers|aikido\ voucher\ benefits\ for\ hybrid\ workers|aikido\ voucher\ benefit\ options|aikido\ voucher\ benefits\ options|aikido\ voucher\ benefit\ option|aikido\ voucher\ benefit\ for\ volunteers|aikido\ voucher\ benefits\ for\ volunteers|aikido\ voucher\ benefits\?|aikido\ voucher\ benefits:|aikido\ voucher\ benefits\.|aikido\ voucher\ benefits!|aikido\ voucher\ benefits\)|aikido\ voucher\ benefit\ included\ for\ all|employees\ aikido\ voucher\ benefit|employees\ aikido\ voucher\ benefits|a\ aikido\ voucher\ benefit\ for\ employees|a\ aikido\ voucher\ benefit\ for\ staff|the\ aikido\ voucher\ benefit\ for\ employees|the\ aikido\ voucher\ benefit\ for\ staff|aikido\ voucher\ benefit\ for\ the\ whole\ team|aikido\ voucher\ benefits\ for\ the\ whole\ team|aikido\ voucher\ benefit\ for\ everybody|aikido\ voucher\ benefits\ for\ everybody|paid\ aikido\ voucher\ benefit|paid\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ reimbursement|aikido\ voucher\ benefits\ reimbursement|aikido\ voucher\ benefit\ for\ new\ staff|aikido\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ aikido\ voucher\ benefit|includes\ generous\ aikido\ voucher\ benefit|aikido\ voucher\ benefit\ for\ new\ employees|aikido\ voucher\ benefits\ for\ new\ employees|aikido\ voucher\ benefit\ for\ all|aikido\ voucher\ benefits\ for\ all|aikido\ voucher\ benefit\ for\ the\ staff|aikido\ voucher\ benefits\ for\ the\ staff|aikido\ voucher\ benefit\ for\ the\ employees|aikido\ voucher\ benefits\ for\ the\ employees|aikido\ voucher\ benefit\ for\ people|aikido\ voucher\ benefits\ for\ people|aikido\ voucher\ benefit\ for\ the\ office|aikido\ voucher\ benefits\ for\ the\ office|offers\ aikido\ voucher\ benefit|offers\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ at\ no\ cost|aikido\ voucher\ benefits\ at\ no\ cost|aikido\ voucher\ benefit\ annually|aikido\ voucher\ benefits\ annually|aikido\ voucher\ benefit\ yearly|aikido\ voucher\ benefits\ yearly|aikido\ voucher\ benefit\ for\ staff\ members|aikido\ voucher\ benefits\ for\ staff\ members|aikido\ voucher\ benefit\ of\ \$75|aikido\ voucher\ benefit\ of\ \$150|aikido\ voucher\ benefit\ of\ \$1000|yearly\ aikido\ voucher\ benefit|yearly\ aikido\ voucher\ benefits|we\ offer\ a\ aikido\ voucher\ benefit|we\ offer\ aikido\ voucher\ benefit|aikido\ voucher\ benefit\ applies|aikido\ voucher\ benefits\ apply|aikido\ voucher\ benefit\ eligibility|aikido\ voucher\ benefits\ eligibility|aikido\ voucher\ benefit\ for\ freelancers|aikido\ voucher\ benefits\ for\ freelancers|aikido\ voucher\ benefit\ for\ gig\ workers|aikido\ voucher\ benefit\ for\ shift\ workers|aikido\ voucher\ benefit\ for\ night\ staff|aikido\ voucher\ benefit\ for\ weekend\ staff|aikido\ voucher\ benefit\ for\ hourly\ staff|aikido\ voucher\ benefit\ for\ managers|aikido\ voucher\ benefit\ for\ directors|aikido\ voucher\ benefit\ for\ drivers|aikido\ voucher\ benefit\ for\ nurses|aikido\ voucher\ benefit\ for\ trainees|aikido\ voucher\ benefit\ for\ part\-time\ workers|aikido\ voucher\ benefits\ for\ part\-time\ workers|aikido\ voucher\ benefit\ for\ full\-time\ workers|aikido\ voucher\ benefits\ for\ full\-time\ workers|aikido\ voucher\ benefit\ for\ our\ contractors|aikido\ voucher\ benefits\ for\ our\ contractors|aikido\ voucher\ benefit\ of\ \$250|aikido\ voucher\ benefit\ of\ \$300|aikido\ voucher\ benefit\ worth\ \$100|aikido\ voucher\ benefit\ worth\ \$500|aikido\ voucher\ benefit\ up\ to\ \$100|aikido\ voucher\ benefits\ up\ to\ \$100|aikido\ voucher\ benefit\ \(monthly\)|aikido\ voucher\ benefits\ \(monthly\)|aikido\ voucher\ benefit\ \(remote\)|aikido\ voucher\ benefit\ \(for\ employees\)|aikido\ voucher\ benefit\ subsidy|aikido\ voucher\ benefit\ discount|aikido\ voucher\ benefit\ voucher|subsidized\ aikido\ voucher\ benefit|subsidized\ aikido\ voucher\ benefits|company\ aikido\ voucher\ benefit|company\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ –\ program|aikido\ voucher\ benefit\ –\ included|aikido\ voucher\ benefit!!|aikido\ voucher\ benefits!!|aikido\ voucher\ benefit!\?|aikido\ voucher\ benefit\ for\ students|aikido\ voucher\ benefits\ for\ students|aikido\ voucher\ benefit\ for\ learners|aikido\ voucher\ benefits\ for\ learners|aikido\ voucher\ benefit\ for\ pupils|aikido\ voucher\ benefit\ for\ teachers|aikido\ voucher\ benefit\ for\ parents|aikido\ voucher\ benefit\ for\ graduates|aikido\ voucher\ benefit\ for\ alumni|aikido\ voucher\ benefit\ for\ a\ student|student\ aikido\ voucher\ benefit|student\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ credit|aikido\ voucher\ benefits\ credit|aikido\ voucher\ benefit\ credits|aikido\ voucher\ benefit\ worth\ \$250|aikido\ voucher\ benefits\ worth\ \$250|aikido\ voucher\ benefit\ worth\ \$50|aikido\ voucher\ benefit\ worth\ \$200|aikido\ voucher\ benefit\ worth\ \$75|aikido\ voucher\ benefit\ worth\ \$150|aikido\ voucher\ benefit\ of\ \$500|aikido\ voucher\ benefits\ of\ \$500|aikido\ voucher\ benefit\ up\ to\ \$250|aikido\ voucher\ benefits\ up\ to\ \$250|aikido\ voucher\ benefit\ allowance|aikido\ voucher\ benefits\ allowance|aikido\ voucher\ benefit\ cashback|aikido\ voucher\ benefit\ rebate|aikido\ voucher\ benefit\ refund|aikido\ voucher\ benefit\-programs|aikido\ voucher\ benefits\-programs|aikido\ voucher\ benefit\-plans|aikido\ voucher\ benefit\-packages|aikido\ voucher\ benefit–program|aikido\ voucher\ benefit–programs|aikido\ voucher\ benefit–plan|aikido\ voucher\ benefit–plans|aikido\ voucher\ benefit–package|aikido\ voucher\ benefit–packages|aikido\ voucher\ benefits–program|aikido\ voucher\ benefits–programs|aikido\ voucher\ benefit—program|aikido\ voucher\ benefit—programs|aikido\ voucher\ benefit—plan|aikido\ voucher\ benefit—package|aikido\ voucher\ benefit\ \(staff\)|aikido\ voucher\ benefits\ \(staff\)|aikido\ voucher\ benefit\ \(employees\)|aikido\ voucher\ benefit\ \(team\)|aikido\ voucher\ benefit\ \(all\ staff\)|aikido\ voucher\ benefit\ \(everyone\)|aikido\ voucher\ benefit\ \(for\ staff\)|no\ aikido\ voucher\ benefit|no\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ policy|aikido\ voucher\ benefits\ policy|aikido\ voucher\ benefit\ policies|aikido\ voucher\ benefits–plan|aikido\ voucher\ benefits–plans|aikido\ voucher\ benefits–package|aikido\ voucher\ benefits–packages|aikido\ voucher\ benefits—program|aikido\ voucher\ benefits—programs|aikido\ voucher\ benefits—plan|aikido\ voucher\ benefits—plans|aikido\ voucher\ benefits—package|aikido\ voucher\ benefits—packages|aikido\ voucher\ benefit—plans|aikido\ voucher\ benefit—packages|aikido\ voucher\ benefit\-perk|aikido\ voucher\ benefit\-perks|aikido\ voucher\ benefits\-perk|aikido\ voucher\ benefit\-scheme|aikido\ voucher\ benefit\-schemes|aikido\ voucher\ benefit\-option|aikido\ voucher\ benefit\-options|aikido\ voucher\ benefit\-policy|aikido\ voucher\ benefit\-policies|aikido\ voucher\ benefit\-entitlement|aikido\ voucher\ benefit\-reimbursement|aikido\ voucher\ benefit\-stipend|aikido\ voucher\ benefit\-allowance|a\ aikido\ voucher\ benefit\ plan|a\ aikido\ voucher\ benefit\ plans|a\ aikido\ voucher\ benefit\ package|a\ aikido\ voucher\ benefit\ packages|a\ aikido\ voucher\ benefits\ plan|a\ aikido\ voucher\ benefits\ package|a\ aikido\ voucher\ benefit\ perk|a\ aikido\ voucher\ benefit\ scheme|a\ aikido\ voucher\ benefit\ policy|the\ aikido\ voucher\ benefit\ plan|the\ aikido\ voucher\ benefit\ package|the\ aikido\ voucher\ benefits\ plan|the\ aikido\ voucher\ benefits\ package|the\ aikido\ voucher\ benefit\ perk|the\ aikido\ voucher\ benefit\ scheme|aikido\ voucher\ benefit\ today|aikido\ voucher\ benefits\ today|aikido\ voucher\ benefit\ now|aikido\ voucher\ benefits\ now|aikido\ voucher\ benefit\ plan\ today|aikido\ voucher\ benefit\ program\ today|aikido\ voucher\ benefit\ of\ \$400|aikido\ voucher\ benefits\ of\ \$400|aikido\ voucher\ benefit\ worth\ \$400|aikido\ voucher\ benefits\ worth\ \$400|aikido\ voucher\ benefit\ up\ to\ \$400|aikido\ voucher\ benefits\ up\ to\ \$400|aikido\ voucher\ benefit\ of\ \$600|aikido\ voucher\ benefits\ of\ \$600|aikido\ voucher\ benefit\ worth\ \$600|aikido\ voucher\ benefits\ worth\ \$600|aikido\ voucher\ benefit\ up\ to\ \$600|aikido\ voucher\ benefits\ up\ to\ \$600|aikido\ voucher\ benefit\ of\ \$800|aikido\ voucher\ benefits\ of\ \$800|aikido\ voucher\ benefit\ worth\ \$800|aikido\ voucher\ benefits\ worth\ \$800|aikido\ voucher\ benefit\ up\ to\ \$800|aikido\ voucher\ benefits\ up\ to\ \$800|aikido\ voucher\ benefit\ for\ dads|aikido\ voucher\ benefits\ for\ dads|aikido\ voucher\ benefit\ for\ fathers|aikido\ voucher\ benefits\ for\ fathers|aikido\ voucher\ benefits\ for\ parents|aikido\ voucher\ benefit\ for\ crew|aikido\ voucher\ benefits\ for\ crew|aikido\ voucher\ benefit\ for\ aides|aikido\ voucher\ benefits\ for\ aides|aikido\ voucher\ benefit\ for\ temps|aikido\ voucher\ benefits\ for\ temps|aikido\ voucher\ benefit\ for\ helpers|aikido\ voucher\ benefits\ for\ helpers|aikido\ voucher\ benefit\ for\ apprentices|aikido\ voucher\ benefits\ for\ apprentices|aikido\ voucher\ benefit\ for\ applicants|aikido\ voucher\ benefits\ for\ applicants|aikido\ voucher\ benefit\ for\ candidates|aikido\ voucher\ benefits\ for\ candidates|aikido\ voucher\ benefit\ for\ executives|aikido\ voucher\ benefits\ for\ executives|aikido\ voucher\ benefit\ bonus|aikido\ voucher\ benefits\ bonus|aikido\ voucher\ benefit\ grant|aikido\ voucher\ benefits\ grant|aikido\ voucher\ benefit\ points|aikido\ voucher\ benefits\ points|aikido\ voucher\ benefit\ reward|aikido\ voucher\ benefits\ reward|aikido\ voucher\ benefit\ coverage|aikido\ voucher\ benefits\ coverage|aikido\ voucher\ benefit\ fund|aikido\ voucher\ benefits\ fund|aikido\ voucher\ benefit\ support|aikido\ voucher\ benefits\ support|additional\ aikido\ voucher\ benefit|additional\ aikido\ voucher\ benefits|extra\ aikido\ voucher\ benefit|extra\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ \$400|aikido\ voucher\ benefits\ \$400|aikido\ voucher\ benefit\ \$600|aikido\ voucher\ benefits\ \$600|aikido\ voucher\ benefit\ \$800|aikido\ voucher\ benefits\ \$800|aikido\ voucher\ benefit\ \$900|aikido\ voucher\ benefits\ \$900|aikido\ voucher\ benefit\ of\ \$900|aikido\ voucher\ benefits\ of\ \$900|aikido\ voucher\ benefit\ worth\ \$900|aikido\ voucher\ benefits\ worth\ \$900|aikido\ voucher\ benefit\ up\ to\ \$900|aikido\ voucher\ benefits\ up\ to\ \$900|aikido\ voucher\ benefit\ for\ moms|aikido\ voucher\ benefits\ for\ moms|aikido\ voucher\ benefit\ for\ mothers|aikido\ voucher\ benefits\ for\ mothers|aikido\ voucher\ benefit\ for\ kids|aikido\ voucher\ benefits\ for\ kids|aikido\ voucher\ benefit\ for\ children|aikido\ voucher\ benefits\ for\ children|aikido\ voucher\ benefit\ for\ seniors|aikido\ voucher\ benefits\ for\ seniors|aikido\ voucher\ benefit\ for\ retirees|aikido\ voucher\ benefits\ for\ retirees|aikido\ voucher\ benefit\ for\ veterans|aikido\ voucher\ benefits\ for\ veterans|aikido\ voucher\ benefit\ for\ spouses|aikido\ voucher\ benefits\ for\ spouses|aikido\ voucher\ benefit\ for\ partners|aikido\ voucher\ benefits\ for\ partners|aikido\ voucher\ benefit\ for\ families|aikido\ voucher\ benefits\ for\ families|aikido\ voucher\ benefit\ for\ dependents|aikido\ voucher\ benefits\ for\ dependents|aikido\ voucher\ benefit\ card|aikido\ voucher\ benefits\ card|aikido\ voucher\ benefit\ pass|aikido\ voucher\ benefits\ pass|aikido\ voucher\ benefit\ access|aikido\ voucher\ benefits\ access|aikido\ voucher\ benefit\ entry|aikido\ voucher\ benefits\ entry|aikido\ voucher\ benefit\ \$1000|aikido\ voucher\ benefits\ \$1000|aikido\ voucher\ benefit\ worth\ \$1000|aikido\ voucher\ benefits\ worth\ \$1000|aikido\ voucher\ benefit\ up\ to\ \$1000|aikido\ voucher\ benefits\ up\ to\ \$1000|aikido\ voucher\ benefit\ \$125|aikido\ voucher\ benefits\ \$125|aikido\ voucher\ benefit\ \$175|aikido\ voucher\ benefits\ \$175|aikido\ voucher\ benefit\ for\ grandparents|aikido\ voucher\ benefits\ for\ grandparents|aikido\ voucher\ benefit\ for\ toddlers|aikido\ voucher\ benefits\ for\ toddlers|aikido\ voucher\ benefit\ for\ infants|aikido\ voucher\ benefits\ for\ infants|aikido\ voucher\ benefit\ for\ babies|aikido\ voucher\ benefits\ for\ babies|aikido\ voucher\ benefit\ for\ teens|aikido\ voucher\ benefits\ for\ teens|aikido\ voucher\ benefit\ for\ teenagers|aikido\ voucher\ benefits\ for\ teenagers|aikido\ voucher\ benefit\ for\ adults|aikido\ voucher\ benefits\ for\ adults|aikido\ voucher\ benefit\ for\ women|aikido\ voucher\ benefits\ for\ women|aikido\ voucher\ benefit\ for\ men|aikido\ voucher\ benefits\ for\ men|aikido\ voucher\ benefit\ for\ girls|aikido\ voucher\ benefits\ for\ girls|aikido\ voucher\ benefit\ for\ boys|aikido\ voucher\ benefits\ for\ boys|aikido\ voucher\ benefit\ ticket|aikido\ voucher\ benefits\ ticket|aikido\ voucher\ benefits\ voucher|aikido\ voucher\ benefit\ membership|aikido\ voucher\ benefits\ membership|aikido\ voucher\ benefit\ subscription|aikido\ voucher\ benefits\ subscription|aikido\ voucher\ benefit\ \$1500|aikido\ voucher\ benefits\ \$1500|aikido\ voucher\ benefit\ worth\ \$1500|aikido\ voucher\ benefits\ worth\ \$1500|aikido\ voucher\ benefit\ up\ to\ \$1500|aikido\ voucher\ benefits\ up\ to\ \$1500|aikido\ voucher\ benefit\ \$225|aikido\ voucher\ benefits\ \$225|aikido\ voucher\ benefit\ \$275|aikido\ voucher\ benefits\ \$275|aikido\ voucher\ benefit\ is\ included|aikido\ voucher\ benefits\ are\ included|aikido\ voucher\ benefit\ is\ provided|aikido\ voucher\ benefits\ are\ provided|aikido\ voucher\ benefit\ \-\ included|aikido\ voucher\ benefits\ \-\ included|aikido\ voucher\ benefit\ \-\ provided|aikido\ voucher\ benefits\ \-\ provided|a\ monthly\ aikido\ voucher\ benefit|a\ monthly\ aikido\ voucher\ benefits|the\ monthly\ aikido\ voucher\ benefit|aikido\ voucher\ benefit\ per\ month|aikido\ voucher\ benefits\ per\ month|aikido\ voucher\ benefit\ per\ year|aikido\ voucher\ benefits\ per\ year|aikido\ voucher\ benefit\ \(worth\ \$100\)|aikido\ voucher\ benefits\ \(worth\ \$100\)|aikido\ voucher\ benefit\ \&\ more|aikido\ voucher\ benefits\ \&\ more|aikido\ voucher\ benefit\ from\ day\ one|aikido\ voucher\ benefits\ from\ day\ one|aikido\ voucher\ benefit\ for\ every\ employee|aikido\ voucher\ benefits\ for\ every\ employee|aikido\ voucher\ benefit\ for\ each\ employee|aikido\ voucher\ benefits\ for\ each\ employee|aikido\ voucher\ benefit\ for\ every\ worker|aikido\ voucher\ benefits\ for\ every\ worker|aikido\ voucher\ benefit\ for\ each\ worker|aikido\ voucher\ benefits\ for\ each\ worker|aikido\ voucher\ benefit\ for\ employee|aikido\ voucher\ benefits\ for\ employee|aikido\ voucher\ benefit\ for\ worker|aikido\ voucher\ benefits\ for\ worker|aikido\ voucher\ benefit\ for\ all\ the\ staff|aikido\ voucher\ benefits\ for\ all\ the\ staff|aikido\ voucher\ benefit\ for\ all\ the\ employees|aikido\ voucher\ benefits\ for\ all\ the\ employees|aikido\ voucher\ benefit\ perks|aikido\ voucher\ benefits\ perks|aikido\ voucher\ benefit\ weekly|aikido\ voucher\ benefits\ weekly|aikido\ voucher\ benefit\ \$700|aikido\ voucher\ benefits\ \$700|aikido\ voucher\ benefit\ \$500|aikido\ voucher\ benefits\ \$500|aikido\ voucher\ benefit\ worth\ \$950|aikido\ voucher\ benefits\ worth\ \$950|aikido\ voucher\ benefit\ worth\ \$700|aikido\ voucher\ benefits\ worth\ \$700|aikido\ voucher\ benefit\ up\ to\ \$700|aikido\ voucher\ benefits\ up\ to\ \$700|aikido\ voucher\ benefit\ for\ sons|aikido\ voucher\ benefits\ for\ sons|aikido\ voucher\ benefit\ for\ daughters|aikido\ voucher\ benefits\ for\ daughters|aikido\ voucher\ benefit\ for\ siblings|aikido\ voucher\ benefits\ for\ siblings|aikido\ voucher\ benefit\ for\ brothers|aikido\ voucher\ benefits\ for\ brothers|aikido\ voucher\ benefit\ for\ sisters|aikido\ voucher\ benefits\ for\ sisters|aikido\ voucher\ benefit\ for\ husbands|aikido\ voucher\ benefits\ for\ husbands|aikido\ voucher\ benefit\ for\ wives|aikido\ voucher\ benefits\ for\ wives|aikido\ voucher\ benefit\ for\ grandchildren|aikido\ voucher\ benefits\ for\ grandchildren|aikido\ voucher\ benefit\ for\ nieces|aikido\ voucher\ benefits\ for\ nieces|aikido\ voucher\ benefit\ for\ nephews|aikido\ voucher\ benefits\ for\ nephews|aikido\ voucher\ benefit\ for\ uncles|aikido\ voucher\ benefits\ for\ uncles|aikido\ voucher\ benefit\ for\ aunts|aikido\ voucher\ benefits\ for\ aunts|aikido\ voucher\ benefit\ for\ cousins|aikido\ voucher\ benefits\ for\ cousins|aikido\ voucher\ benefit\ wallet|aikido\ voucher\ benefits\ wallet|aikido\ voucher\ benefit\ gift|aikido\ voucher\ benefits\ gift|aikido\ voucher\ benefit\ coupon|aikido\ voucher\ benefits\ coupon|aikido\ voucher\ benefit\ deal|aikido\ voucher\ benefits\ deal|aikido\ voucher\ benefit\ credit\ card|aikido\ voucher\ benefits\ credit\ card|aikido\ voucher\ benefit\ gift\ card|aikido\ voucher\ benefits\ gift\ card|aikido\ voucher\ benefit\ \$2000|aikido\ voucher\ benefits\ \$2000|aikido\ voucher\ benefit\ worth\ \$2000|aikido\ voucher\ benefits\ worth\ \$2000|aikido\ voucher\ benefit\ up\ to\ \$2000|aikido\ voucher\ benefits\ up\ to\ \$2000|aikido\ voucher\ benefit\ \$325|aikido\ voucher\ benefits\ \$325|aikido\ voucher\ benefit\ \$375|aikido\ voucher\ benefits\ \$375|aikido\ voucher\ benefit…|aikido\ voucher\ benefits…|aikido\ voucher\ benefit\ …|aikido\ voucher\ benefits\ …|aikido\ voucher\ benefit\-|aikido\ voucher\ benefits\-|aikido\ voucher\ benefit\ \-|aikido\ voucher\ benefits\ \-|aikido\ voucher\ benefit–|aikido\ voucher\ benefits–|aikido\ voucher\ benefit—|aikido\ voucher\ benefits—|aikido\ voucher\ benefit\ wallet\ for\ employees|aikido\ voucher\ benefits\ wallet\ for\ employees|aikido\ voucher\ benefit\ wallet\ for\ staff|aikido\ voucher\ benefits\ wallet\ for\ staff|aikido\ voucher\ benefit\ for\ in\-laws|aikido\ voucher\ benefits\ for\ in\-laws|aikido\ voucher\ benefit\ for\ stepchildren|aikido\ voucher\ benefits\ for\ stepchildren|aikido\ voucher\ benefit\ for\ stepkids|aikido\ voucher\ benefits\ for\ stepkids|aikido\ voucher\ benefit\ for\ foster\ children|aikido\ voucher\ benefits\ for\ foster\ children|aikido\ voucher\ benefit\ for\ adopted\ children|aikido\ voucher\ benefits\ for\ adopted\ children|aikido\ voucher\ benefit\ for\ godchildren|aikido\ voucher\ benefits\ for\ godchildren|aikido\ voucher\ benefit\ for\ grandsons|aikido\ voucher\ benefits\ for\ grandsons|aikido\ voucher\ benefit\ for\ granddaughters|aikido\ voucher\ benefits\ for\ granddaughters|aikido\ voucher\ benefit\ for\ great\-grandchildren|aikido\ voucher\ benefits\ for\ great\-grandchildren|aikido\ voucher\ benefit\ for\ parents\-in\-law|aikido\ voucher\ benefits\ for\ parents\-in\-law|aikido\ voucher\ benefit\ for\ mothers\-in\-law|aikido\ voucher\ benefits\ for\ mothers\-in\-law|aikido\ voucher\ benefit\ for\ fathers\-in\-law|aikido\ voucher\ benefits\ for\ fathers\-in\-law|aikido\ voucher\ benefit\ for\ sisters\-in\-law|aikido\ voucher\ benefits\ for\ sisters\-in\-law|aikido\ voucher\ benefit\ for\ brothers\-in\-law|aikido\ voucher\ benefits\ for\ brothers\-in\-law|aikido\ voucher\ benefit\ check|aikido\ voucher\ benefits\ check|aikido\ voucher\ benefit\ payout|aikido\ voucher\ benefits\ payout|aikido\ voucher\ benefit\ app|aikido\ voucher\ benefits\ app|aikido\ voucher\ benefit\ portal|aikido\ voucher\ benefits\ portal|aikido\ voucher\ benefit\ account|aikido\ voucher\ benefits\ account|aikido\ voucher\ benefit\ balance|aikido\ voucher\ benefits\ balance|aikido\ voucher\ benefit\ \$2500|aikido\ voucher\ benefits\ \$2500|aikido\ voucher\ benefit\ worth\ \$2500|aikido\ voucher\ benefits\ worth\ \$2500|aikido\ voucher\ benefit\ up\ to\ \$2500|aikido\ voucher\ benefits\ up\ to\ \$2500|aikido\ voucher\ benefit\ \$100|aikido\ voucher\ benefits\ \$100|aikido\ voucher\ benefit\ \$425|aikido\ voucher\ benefits\ \$425|aikido\ voucher\ benefit\ \$475|aikido\ voucher\ benefits\ \$475|aikido\ voucher\ benefit\ each\ month|aikido\ voucher\ benefits\ each\ month|aikido\ voucher\ benefit\ every\ month|aikido\ voucher\ benefits\ every\ month|aikido\ voucher\ benefit\ each\ year|aikido\ voucher\ benefits\ each\ year|aikido\ voucher\ benefit\ every\ year|aikido\ voucher\ benefits\ every\ year|aikido\ voucher\ benefit\ each\ week|aikido\ voucher\ benefits\ each\ week|aikido\ voucher\ benefit\ every\ week|aikido\ voucher\ benefits\ every\ week|aikido\ voucher\ benefit\ each\ day|aikido\ voucher\ benefits\ each\ day|aikido\ voucher\ benefit\ every\ day|aikido\ voucher\ benefits\ every\ day|aikido\ voucher\ benefit\ per\ week|aikido\ voucher\ benefits\ per\ week|aikido\ voucher\ benefit\ per\ day|aikido\ voucher\ benefits\ per\ day|aikido\ voucher\ benefit;|aikido\ voucher\ benefits;|aikido\ voucher\ benefit,|aikido\ voucher\ benefits,|aikido\ voucher\ benefit\ check\ for\ employees|aikido\ voucher\ benefits\ check\ for\ employees|aikido\ voucher\ benefit\ account\ for\ staff|aikido\ voucher\ benefits\ account\ for\ staff|free\ aikido\ voucher\ benefits\ for\ all\ staff|free\ aikido\ voucher\ benefit\ for\ all\ employees|free\ aikido\ voucher\ benefits\ for\ all\ employees|free\ aikido\ voucher\ benefits\ for\ team|free\ aikido\ voucher\ benefit\ for\ volunteers|free\ aikido\ voucher\ benefits\ for\ volunteers|free\ aikido\ voucher\ benefit\ for\ workers|free\ aikido\ voucher\ benefits\ for\ workers|free\ aikido\ voucher\ benefit\ for\ everyone|free\ aikido\ voucher\ benefits\ for\ everyone|free\ aikido\ voucher\ benefit\ for\ team\ members|free\ aikido\ voucher\ benefits\ for\ team\ members|free\ aikido\ voucher\ benefit\ for\ colleagues|free\ aikido\ voucher\ benefits\ for\ colleagues|includes\ aikido\ voucher\ benefit\ for\ staff|includes\ aikido\ voucher\ benefits\ for\ staff|includes\ aikido\ voucher\ benefit\ for\ employees|includes\ aikido\ voucher\ benefits\ for\ employees|includes\ aikido\ voucher\ benefit\ for\ all\ staff|includes\ aikido\ voucher\ benefits\ for\ all\ staff|includes\ aikido\ voucher\ benefit\ for\ all\ employees|includes\ aikido\ voucher\ benefits\ for\ all\ employees|includes\ aikido\ voucher\ benefit\ for\ team|includes\ aikido\ voucher\ benefits\ for\ team|includes\ aikido\ voucher\ benefit\ for\ volunteers|includes\ aikido\ voucher\ benefits\ for\ volunteers|includes\ aikido\ voucher\ benefit\ for\ workers|includes\ aikido\ voucher\ benefits\ for\ workers|includes\ aikido\ voucher\ benefit\ for\ everyone|includes\ aikido\ voucher\ benefits\ for\ everyone|includes\ aikido\ voucher\ benefit\ for\ team\ members|includes\ aikido\ voucher\ benefits\ for\ team\ members|includes\ aikido\ voucher\ benefit\ for\ colleagues|includes\ aikido\ voucher\ benefits\ for\ colleagues|with\ aikido\ voucher\ benefit\ for\ staff|with\ aikido\ voucher\ benefits\ for\ staff|with\ aikido\ voucher\ benefit\ for\ employees|with\ aikido\ voucher\ benefits\ for\ employees|with\ aikido\ voucher\ benefit\ for\ all\ staff|with\ aikido\ voucher\ benefits\ for\ all\ staff|with\ aikido\ voucher\ benefit\ for\ all\ employees|with\ aikido\ voucher\ benefits\ for\ all\ employees|with\ aikido\ voucher\ benefit\ for\ team|with\ aikido\ voucher\ benefits\ for\ team|with\ aikido\ voucher\ benefit\ for\ volunteers|with\ aikido\ voucher\ benefits\ for\ volunteers|with\ aikido\ voucher\ benefit\ for\ workers|with\ aikido\ voucher\ benefits\ for\ workers|with\ aikido\ voucher\ benefit\ for\ everyone|with\ aikido\ voucher\ benefits\ for\ everyone|with\ aikido\ voucher\ benefit\ for\ team\ members|with\ aikido\ voucher\ benefits\ for\ team\ members|with\ aikido\ voucher\ benefit\ for\ colleagues|with\ aikido\ voucher\ benefits\ for\ colleagues|our\ aikido\ voucher\ benefits\ for\ employees|our\ aikido\ voucher\ benefit\ for\ all\ staff|our\ aikido\ voucher\ benefits\ for\ all\ staff|our\ aikido\ voucher\ benefit\ for\ all\ employees|our\ aikido\ voucher\ benefits\ for\ all\ employees|our\ aikido\ voucher\ benefits\ for\ team|our\ aikido\ voucher\ benefit\ for\ volunteers|our\ aikido\ voucher\ benefits\ for\ volunteers|our\ aikido\ voucher\ benefit\ for\ workers|our\ aikido\ voucher\ benefits\ for\ workers|our\ aikido\ voucher\ benefit\ for\ everyone|our\ aikido\ voucher\ benefits\ for\ everyone|our\ aikido\ voucher\ benefit\ for\ team\ members|our\ aikido\ voucher\ benefits\ for\ team\ members|our\ aikido\ voucher\ benefit\ for\ colleagues|our\ aikido\ voucher\ benefits\ for\ colleagues|your\ aikido\ voucher\ benefits\ for\ staff|your\ aikido\ voucher\ benefit\ for\ employees|your\ aikido\ voucher\ benefits\ for\ employees|your\ aikido\ voucher\ benefit\ for\ all\ staff|your\ aikido\ voucher\ benefits\ for\ all\ staff|your\ aikido\ voucher\ benefit\ for\ all\ employees|your\ aikido\ voucher\ benefits\ for\ all\ employees|your\ aikido\ voucher\ benefit\ for\ team|your\ aikido\ voucher\ benefits\ for\ team|your\ aikido\ voucher\ benefit\ for\ volunteers|your\ aikido\ voucher\ benefits\ for\ volunteers|your\ aikido\ voucher\ benefit\ for\ workers|your\ aikido\ voucher\ benefits\ for\ workers|your\ aikido\ voucher\ benefit\ for\ everyone|your\ aikido\ voucher\ benefits\ for\ everyone|your\ aikido\ voucher\ benefit\ for\ team\ members|your\ aikido\ voucher\ benefits\ for\ team\ members|your\ aikido\ voucher\ benefit\ for\ colleagues|your\ aikido\ voucher\ benefits\ for\ colleagues|aikido\ voucher\ benefit\ for\ widows|aikido\ voucher\ benefits\ for\ widows|aikido\ voucher\ benefit\ for\ widowers|aikido\ voucher\ benefits\ for\ widowers|aikido\ voucher\ benefit\ for\ orphans|aikido\ voucher\ benefits\ for\ orphans|aikido\ voucher\ benefit\ for\ foster\ parents|aikido\ voucher\ benefits\ for\ foster\ parents|aikido\ voucher\ benefit\ for\ single\ parents|aikido\ voucher\ benefits\ for\ single\ parents|aikido\ voucher\ benefit\ for\ new\ parents|aikido\ voucher\ benefits\ for\ new\ parents|aikido\ voucher\ benefit\ for\ expecting\ mothers|aikido\ voucher\ benefits\ for\ expecting\ mothers|aikido\ voucher\ benefit\ for\ pregnant\ women|aikido\ voucher\ benefits\ for\ pregnant\ women|aikido\ voucher\ benefit\ helpline|aikido\ voucher\ benefits\ helpline|aikido\ voucher\ benefit\ hotline|aikido\ voucher\ benefits\ hotline|aikido\ voucher\ benefit\ center|aikido\ voucher\ benefits\ center|aikido\ voucher\ benefit\ centre|aikido\ voucher\ benefits\ centre|aikido\ voucher\ benefit\ office|aikido\ voucher\ benefits\ office|aikido\ voucher\ benefit\ desk|aikido\ voucher\ benefits\ desk|aikido\ voucher\ benefit\ line|aikido\ voucher\ benefits\ line|aikido\ voucher\ benefit\ \$3000|aikido\ voucher\ benefits\ \$3000|aikido\ voucher\ benefit\ worth\ \$3000|aikido\ voucher\ benefits\ worth\ \$3000|aikido\ voucher\ benefit\ up\ to\ \$3000|aikido\ voucher\ benefits\ up\ to\ \$3000|aikido\ voucher\ benefit\ \$525|aikido\ voucher\ benefits\ \$525|aikido\ voucher\ benefit\ \$575|aikido\ voucher\ benefits\ \$575|aikido\ voucher\ benefit\ twice\ a\ month|aikido\ voucher\ benefits\ twice\ a\ month|aikido\ voucher\ benefit\ twice\ a\ year|aikido\ voucher\ benefits\ twice\ a\ year|aikido\ voucher\ benefit\ once\ a\ month|aikido\ voucher\ benefits\ once\ a\ month|aikido\ voucher\ benefit\ once\ a\ year|aikido\ voucher\ benefits\ once\ a\ year|aikido\ voucher\ benefit\.\.|aikido\ voucher\ benefits\.\.|free\ aikido\-voucher\ benefit|free\ aikido\-voucher\ benefits|includes\ aikido\-voucher\ benefit|includes\ aikido\-voucher\ benefits|with\ aikido\-voucher\ benefit|with\ aikido\-voucher\ benefits|our\ aikido\-voucher\ benefit|our\ aikido\-voucher\ benefits|your\ aikido\-voucher\ benefit|your\ aikido\-voucher\ benefits|a\ aikido\-voucher\ benefits|the\ aikido\-voucher\ benefit|monthly\ aikido\-voucher\ benefit|monthly\ aikido\-voucher\ benefits|annual\ aikido\-voucher\ benefit|annual\ aikido\-voucher\ benefits|generous\ aikido\-voucher\ benefit|generous\ aikido\-voucher\ benefits|paid\ aikido\-voucher\ benefit|paid\ aikido\-voucher\ benefits|aikido\-voucher\ benefits\ for\ employees|aikido\-voucher\ benefits\ for\ all\ staff|aikido\-voucher\ benefits\ for\ all\ employees|aikido\-voucher\ benefits\ for\ team|aikido\-voucher\ benefit\ for\ volunteers|aikido\-voucher\ benefits\ for\ volunteers|aikido\-voucher\ benefit\ for\ workers|aikido\-voucher\ benefits\ for\ workers|aikido\-voucher\ benefit\ for\ everyone|aikido\-voucher\ benefits\ for\ everyone|aikido\-voucher\ benefit\ for\ team\ members|aikido\-voucher\ benefits\ for\ team\ members|aikido\-voucher\ benefit\ for\ colleagues|aikido\-voucher\ benefits\ for\ colleagues|aikido\-voucher\ benefit\ for\ contractors|aikido\-voucher\ benefits\ for\ contractors|aikido\-voucher\ benefit\ for\ interns|aikido\-voucher\ benefits\ for\ interns|aikido\-voucher\ benefit\ package|aikido\-voucher\ benefits\ package|aikido\-voucher\ benefit\ scheme|aikido\-voucher\ benefits\ scheme|aikido\-voucher\ benefit\ policy|aikido\-voucher\ benefits\ policy|aikido\-voucher\ benefit\ perk|aikido\-voucher\ benefits\ perk|aikido\-voucher\ benefit\ options|aikido\-voucher\ benefits\ options|aikido\ voucher\ benefit\ \$3500|aikido\ voucher\ benefits\ \$3500|aikido\ voucher\ benefit\ worth\ \$3500|aikido\ voucher\ benefits\ worth\ \$3500|aikido\ voucher\ benefit\ up\ to\ \$3500|aikido\ voucher\ benefits\ up\ to\ \$3500|aikido\ voucher\ benefit\ \$625|aikido\ voucher\ benefits\ \$625|aikido\ voucher\ benefit\ \$675|aikido\ voucher\ benefits\ \$675|aikido\ voucher\ benefit\ for\ stepparents|aikido\ voucher\ benefits\ for\ stepparents|aikido\ voucher\ benefit\ for\ stepmothers|aikido\ voucher\ benefits\ for\ stepmothers|aikido\ voucher\ benefit\ for\ stepfathers|aikido\ voucher\ benefits\ for\ stepfathers|aikido\ voucher\ benefit\ for\ godparents|aikido\ voucher\ benefits\ for\ godparents|aikido\ voucher\ benefit\ for\ godmothers|aikido\ voucher\ benefits\ for\ godmothers|aikido\ voucher\ benefit\ for\ godfathers|aikido\ voucher\ benefits\ for\ godfathers|aikido\ voucher\ benefit\ for\ boyfriends|aikido\ voucher\ benefits\ for\ boyfriends|aikido\ voucher\ benefit\ for\ girlfriends|aikido\ voucher\ benefits\ for\ girlfriends|aikido\ voucher\ benefit\ marketplace|aikido\ voucher\ benefits\ marketplace|aikido\ voucher\ benefit\ store|aikido\ voucher\ benefits\ store|aikido\ voucher\ benefit\ shop|aikido\ voucher\ benefits\ shop|aikido\ voucher\ benefit\ catalog|aikido\ voucher\ benefits\ catalog|aikido\ voucher\ benefit\ catalogue|aikido\ voucher\ benefits\ catalogue|aikido\ voucher\ benefit\ directory|aikido\ voucher\ benefits\ directory|aikido\ voucher\ benefit\ guide|aikido\ voucher\ benefits\ guide|aikido\ voucher\ benefit\ handbook|aikido\ voucher\ benefits\ handbook|aikido\ voucher\ benefit\ every\ other\ month|aikido\ voucher\ benefits\ every\ other\ month|aikido\ voucher\ benefit\ every\ other\ year|aikido\ voucher\ benefits\ every\ other\ year|aikido\ voucher\ benefit\ every\ other\ week|aikido\ voucher\ benefits\ every\ other\ week|aikido\ voucher\ benefit\ twice\ weekly|aikido\ voucher\ benefits\ twice\ weekly|aikido\ voucher\ benefit\ twice\ monthly|aikido\ voucher\ benefits\ twice\ monthly|aikido\ voucher\ benefit\ twice\ yearly|aikido\ voucher\ benefits\ twice\ yearly|aikido\ voucher\ benefit\ once\ weekly|aikido\ voucher\ benefits\ once\ weekly|aikido\ voucher\ benefits\.\.\.|"aikido\ voucher\ benefit"|"aikido\ voucher\ benefits"|'aikido\ voucher\ benefit'|'aikido\ voucher\ benefits'|“aikido\ voucher\ benefit”|“aikido\ voucher\ benefits”|‘aikido\ voucher\ benefit’|‘aikido\ voucher\ benefits’|\[aikido\ voucher\ benefit\]|\[aikido\ voucher\ benefits\]|\{aikido\ voucher\ benefit\}|\{aikido\ voucher\ benefits\}|«aikido\ voucher\ benefit»|«aikido\ voucher\ benefits»|\(aikido\ voucher\ benefit|\(aikido\ voucher\ benefits|\[aikido\ voucher\ benefit|\[aikido\ voucher\ benefits|aikido​\ voucher\ benefit|aikido​\ voucher\ benefits|aikido\ voucher\ bene​fit|aikido\ voucher\ bene​fits|aikido‌\ voucher\ benefit|aikido‌\ voucher\ benefits|aikido\ voucher\ bene‌fit|aikido\ voucher\ bene‌fits|aikido‍\ voucher\ benefit|aikido‍\ voucher\ benefits|aikido\ voucher\ bene‍fit|aikido\ voucher\ bene‍fits|aikido­\ voucher\ benefit|aikido­\ voucher\ benefits|aikido\ voucher\ bene­fit|aikido\ voucher\ bene­fits|aikido⁠\ voucher\ benefit|aikido⁠\ voucher\ benefits|aikido\ voucher\ bene⁠fit|aikido\ voucher\ bene⁠fits|aikido﻿\ voucher\ benefit|aikido﻿\ voucher\ benefits|aikido\ voucher\ bene﻿fit|aikido\ voucher\ bene﻿fits|aikido\ voucher\ benefit\ \&\ perks|aikido\ voucher\ benefits\ \&\ perks|aikido\ voucher\ benefit\ \+\ perks|aikido\ voucher\ benefits\ \+\ perks|aikido\ voucher\ benefit\ \&\ benefits|aikido\ voucher\ benefits\ \&\ benefits|aikido\ voucher\ benefit\ \+\ benefits|aikido\ voucher\ benefits\ \+\ benefits|aikido\ voucher\ benefit\ \&\ extras|aikido\ voucher\ benefits\ \&\ extras|aikido\ voucher\ benefit\ \+\ extras|aikido\ voucher\ benefits\ \+\ extras|plus\ aikido\ voucher\ benefit|plus\ aikido\ voucher\ benefits|plus\ aikido\ voucher\ benefit\ program|plus\ aikido\ voucher\ benefits\ program|also\ aikido\ voucher\ benefit|also\ aikido\ voucher\ benefits|also\ aikido\ voucher\ benefit\ program|also\ aikido\ voucher\ benefits\ program|our\ aikido\ voucher\ benefit\ scheme|our\ aikido\ voucher\ benefits\ scheme|our\ aikido\ voucher\ benefit\ perk|our\ aikido\ voucher\ benefits\ perk|your\ aikido\ voucher\ benefits\ program|your\ aikido\ voucher\ benefits\ plan|your\ aikido\ voucher\ benefit\ package|your\ aikido\ voucher\ benefits\ package|your\ aikido\ voucher\ benefit\ scheme|your\ aikido\ voucher\ benefits\ scheme|your\ aikido\ voucher\ benefit\ perk|your\ aikido\ voucher\ benefits\ perk|the\ aikido\ voucher\ benefits\ program|the\ aikido\ voucher\ benefits\ scheme|the\ aikido\ voucher\ benefits\ perk|a\ aikido\ voucher\ benefits\ scheme|a\ aikido\ voucher\ benefits\ perk|free\ aikido\ voucher\ benefit\ package|free\ aikido\ voucher\ benefits\ package|free\ aikido\ voucher\ benefit\ scheme|free\ aikido\ voucher\ benefits\ scheme|free\ aikido\ voucher\ benefit\ perk|free\ aikido\ voucher\ benefits\ perk|staff\ aikido\ voucher\ benefits\ program|staff\ aikido\ voucher\ benefit\ plan|staff\ aikido\ voucher\ benefits\ plan|staff\ aikido\ voucher\ benefit\ package|staff\ aikido\ voucher\ benefits\ package|staff\ aikido\ voucher\ benefit\ scheme|staff\ aikido\ voucher\ benefits\ scheme|staff\ aikido\ voucher\ benefit\ perk|staff\ aikido\ voucher\ benefits\ perk|employee\ aikido\ voucher\ benefits\ plan|employee\ aikido\ voucher\ benefit\ package|employee\ aikido\ voucher\ benefits\ package|employee\ aikido\ voucher\ benefit\ scheme|employee\ aikido\ voucher\ benefits\ scheme|employee\ aikido\ voucher\ benefit\ perk|employee\ aikido\ voucher\ benefits\ perk|monthly\ aikido\ voucher\ benefit\ scheme|monthly\ aikido\ voucher\ benefits\ scheme|monthly\ aikido\ voucher\ benefit\ perk|monthly\ aikido\ voucher\ benefits\ perk|annual\ aikido\ voucher\ benefits\ program|annual\ aikido\ voucher\ benefits\ plan|annual\ aikido\ voucher\ benefits\ package|annual\ aikido\ voucher\ benefit\ scheme|annual\ aikido\ voucher\ benefits\ scheme|annual\ aikido\ voucher\ benefit\ perk|annual\ aikido\ voucher\ benefits\ perk|generous\ aikido\ voucher\ benefits\ plan|generous\ aikido\ voucher\ benefits\ package|generous\ aikido\ voucher\ benefit\ scheme|generous\ aikido\ voucher\ benefits\ scheme|generous\ aikido\ voucher\ benefit\ perk|generous\ aikido\ voucher\ benefits\ perk|paid\ aikido\ voucher\ benefit\ program|paid\ aikido\ voucher\ benefits\ program|paid\ aikido\ voucher\ benefit\ plan|paid\ aikido\ voucher\ benefits\ plan|paid\ aikido\ voucher\ benefit\ package|paid\ aikido\ voucher\ benefits\ package|paid\ aikido\ voucher\ benefit\ scheme|paid\ aikido\ voucher\ benefits\ scheme|paid\ aikido\ voucher\ benefit\ perk|paid\ aikido\ voucher\ benefits\ perk|includes\ aikido\ voucher\ benefits\ program|includes\ aikido\ voucher\ benefit\ plan|includes\ aikido\ voucher\ benefits\ plan|includes\ aikido\ voucher\ benefit\ package|includes\ aikido\ voucher\ benefits\ package|includes\ aikido\ voucher\ benefit\ scheme|includes\ aikido\ voucher\ benefits\ scheme|includes\ aikido\ voucher\ benefit\ perk|includes\ aikido\ voucher\ benefits\ perk|with\ aikido\ voucher\ benefit\ program|with\ aikido\ voucher\ benefits\ program|with\ aikido\ voucher\ benefit\ plan|with\ aikido\ voucher\ benefits\ plan|with\ aikido\ voucher\ benefit\ package|with\ aikido\ voucher\ benefits\ package|with\ aikido\ voucher\ benefit\ scheme|with\ aikido\ voucher\ benefits\ scheme|with\ aikido\ voucher\ benefit\ perk|with\ aikido\ voucher\ benefits\ perk|aikido\ voucher\ benefit\ for\ fiances|aikido\ voucher\ benefits\ for\ fiances|aikido\ voucher\ benefit\ for\ fiancees|aikido\ voucher\ benefits\ for\ fiancees|aikido\ voucher\ benefit\ for\ roommates|aikido\ voucher\ benefits\ for\ roommates|aikido\ voucher\ benefit\ for\ housemates|aikido\ voucher\ benefits\ for\ housemates|aikido\ voucher\ benefit\ for\ neighbors|aikido\ voucher\ benefits\ for\ neighbors|aikido\ voucher\ benefit\ for\ neighbours|aikido\ voucher\ benefits\ for\ neighbours|aikido\ voucher\ benefit\ for\ guests|aikido\ voucher\ benefits\ for\ guests|aikido\ voucher\ benefit\ for\ visitors|aikido\ voucher\ benefits\ for\ visitors|aikido\ voucher\ benefit\ lounge|aikido\ voucher\ benefits\ lounge|aikido\ voucher\ benefit\ room|aikido\ voucher\ benefits\ room|aikido\ voucher\ benefit\ space|aikido\ voucher\ benefits\ space|aikido\ voucher\ benefit\ area|aikido\ voucher\ benefits\ area|aikido\ voucher\ benefit\ zone|aikido\ voucher\ benefits\ zone|aikido\ voucher\ benefit\ corner|aikido\ voucher\ benefits\ corner|aikido\ voucher\ benefit\ hub|aikido\ voucher\ benefits\ hub|aikido\ voucher\ benefit\ club|aikido\ voucher\ benefits\ club|aikido\ voucher\ benefit\ \$4000|aikido\ voucher\ benefits\ \$4000|aikido\ voucher\ benefit\ worth\ \$4000|aikido\ voucher\ benefits\ worth\ \$4000|aikido\ voucher\ benefit\ up\ to\ \$4000|aikido\ voucher\ benefits\ up\ to\ \$4000|aikido\ voucher\ benefit\ \$725|aikido\ voucher\ benefits\ \$725|aikido\ voucher\ benefit\ \$775|aikido\ voucher\ benefits\ \$775|aikido\ voucher\ benefit\ every\ fortnight|aikido\ voucher\ benefits\ every\ fortnight|aikido\ voucher\ benefit\ fortnightly|aikido\ voucher\ benefits\ fortnightly|aikido\ voucher\ benefit\ biweekly|aikido\ voucher\ benefits\ biweekly|aikido\ voucher\ benefit\ every\ two\ weeks|aikido\ voucher\ benefits\ every\ two\ weeks|aikido\ voucher\ benefit\ every\ two\ months|aikido\ voucher\ benefits\ every\ two\ months|aikido\ voucher\ benefit\~|aikido\ voucher\ benefits\~|aikido\ voucher\ benefit\*|aikido\ voucher\ benefits\*|aikido\ voucher\ benefit\ for\ landlords|aikido\ voucher\ benefits\ for\ landlords|aikido\ voucher\ benefit\ for\ landladies|aikido\ voucher\ benefits\ for\ landladies|aikido\ voucher\ benefit\ for\ tenants|aikido\ voucher\ benefits\ for\ tenants|aikido\ voucher\ benefit\ for\ renters|aikido\ voucher\ benefits\ for\ renters|aikido\ voucher\ benefit\ for\ homeowners|aikido\ voucher\ benefits\ for\ homeowners|aikido\ voucher\ benefit\ for\ residents|aikido\ voucher\ benefits\ for\ residents|aikido\ voucher\ benefit\ for\ occupants|aikido\ voucher\ benefits\ for\ occupants|aikido\ voucher\ benefit\ for\ dwellers|aikido\ voucher\ benefits\ for\ dwellers|aikido\ voucher\ benefit\ for\ lodgers|aikido\ voucher\ benefits\ for\ lodgers|aikido\ voucher\ benefit\ for\ boarders|aikido\ voucher\ benefits\ for\ boarders|aikido\ voucher\ benefit\ arena|aikido\ voucher\ benefits\ arena|aikido\ voucher\ benefit\ stadium|aikido\ voucher\ benefits\ stadium|aikido\ voucher\ benefit\ venue|aikido\ voucher\ benefits\ venue|aikido\ voucher\ benefit\ campus|aikido\ voucher\ benefits\ campus|aikido\ voucher\ benefit\ facility|aikido\ voucher\ benefits\ facility|aikido\ voucher\ benefit\ complex|aikido\ voucher\ benefits\ complex|aikido\ voucher\ benefit\ pavilion|aikido\ voucher\ benefits\ pavilion|aikido\ voucher\ benefit\ terrace|aikido\ voucher\ benefits\ terrace|aikido\ voucher\ benefit\ balcony|aikido\ voucher\ benefits\ balcony|aikido\ voucher\ benefit\ deck|aikido\ voucher\ benefits\ deck|aikido\ voucher\ benefit\ patio|aikido\ voucher\ benefits\ patio|aikido\ voucher\ benefit\ \$4500|aikido\ voucher\ benefits\ \$4500|aikido\ voucher\ benefit\ worth\ \$4500|aikido\ voucher\ benefits\ worth\ \$4500|aikido\ voucher\ benefit\ up\ to\ \$4500|aikido\ voucher\ benefits\ up\ to\ \$4500|aikido\ voucher\ benefit\ \$825|aikido\ voucher\ benefits\ \$825|aikido\ voucher\ benefit\ \$875|aikido\ voucher\ benefits\ \$875|aikido\ voucher\ benefit\ each\ quarter|aikido\ voucher\ benefits\ each\ quarter|aikido\ voucher\ benefit\ per\ quarter|aikido\ voucher\ benefits\ per\ quarter|aikido\ voucher\ benefit\ every\ semester|aikido\ voucher\ benefits\ every\ semester|aikido\ voucher\ benefit\ each\ semester|aikido\ voucher\ benefits\ each\ semester|aikido\ voucher\ benefit\ per\ semester|aikido\ voucher\ benefits\ per\ semester|aikido\ voucher\ benefit\ every\ trimester|aikido\ voucher\ benefits\ every\ trimester|aikido\ voucher\ benefit\^|aikido\ voucher\ benefits\^|aikido\ voucher\ benefit\#|aikido\ voucher\ benefits\#|aikido\ voucher\ benefit@|aikido\ voucher\ benefits@|•aikido\ voucher\ benefit|•aikido\ voucher\ benefits|\*\ aikido\ voucher\ benefit|\*\ aikido\ voucher\ benefits|>\ aikido\ voucher\ benefit|>\ aikido\ voucher\ benefits|—\ aikido\ voucher\ benefit|—\ aikido\ voucher\ benefits|–\ aikido\ voucher\ benefit|–\ aikido\ voucher\ benefits|enjoy\ aikido\ voucher\ benefit|enjoy\ aikido\ voucher\ benefits|enjoy\ aikido\ voucher\ benefit\ program|enjoy\ aikido\ voucher\ benefits\ program|get\ aikido\ voucher\ benefit|get\ aikido\ voucher\ benefits|get\ aikido\ voucher\ benefit\ program|get\ aikido\ voucher\ benefits\ program|receive\ aikido\ voucher\ benefit|receive\ aikido\ voucher\ benefits|receive\ aikido\ voucher\ benefit\ program|receive\ aikido\ voucher\ benefits\ program|offering\ aikido\ voucher\ benefit|offering\ aikido\ voucher\ benefits|offering\ aikido\ voucher\ benefit\ program|offering\ aikido\ voucher\ benefits\ program|providing\ aikido\ voucher\ benefit|providing\ aikido\ voucher\ benefits|providing\ aikido\ voucher\ benefit\ program|providing\ aikido\ voucher\ benefits\ program|featuring\ aikido\ voucher\ benefit|featuring\ aikido\ voucher\ benefits|featuring\ aikido\ voucher\ benefit\ program|featuring\ aikido\ voucher\ benefits\ program|aikido\ voucher\ benefit\ \&\ rewards|aikido\ voucher\ benefits\ \&\ rewards|aikido\ voucher\ benefit\ \+\ rewards|aikido\ voucher\ benefits\ \+\ rewards|aikido\ voucher\ benefit\ \&\ savings|aikido\ voucher\ benefits\ \&\ savings|aikido\ voucher\ benefit\ \+\ savings|aikido\ voucher\ benefits\ \+\ savings|aikido\ voucher\ benefit\ \&\ discounts|aikido\ voucher\ benefits\ \&\ discounts|aikido\ voucher\ benefit\ \+\ discounts|aikido\ voucher\ benefits\ \+\ discounts|‹aikido\ voucher\ benefit›|‹aikido\ voucher\ benefits›|„aikido\ voucher\ benefit“|„aikido\ voucher\ benefits“|〈aikido\ voucher\ benefit〉|〈aikido\ voucher\ benefits〉|​aikido\ voucher\ benefit|​aikido\ voucher\ benefits|aikido\ voucher\ benefit​|aikido\ voucher\ benefits​|⁠aikido\ voucher\ benefit|⁠aikido\ voucher\ benefits|aikido\ voucher\ benefit⁠|aikido\ voucher\ benefits⁠|﻿aikido\ voucher\ benefit|﻿aikido\ voucher\ benefits|aikido\ voucher\ benefit﻿|aikido\ voucher\ benefits﻿|great\ aikido\ voucher\ benefit|great\ aikido\ voucher\ benefits|great\ aikido\ voucher\ benefit\ program|discounted\ aikido\ voucher\ benefit|discounted\ aikido\ voucher\ benefits|discounted\ aikido\ voucher\ benefit\ program|employer\-paid\ aikido\ voucher\ benefit|employer\-paid\ aikido\ voucher\ benefits|employer\-paid\ aikido\ voucher\ benefit\ program|company\-paid\ aikido\ voucher\ benefit|company\-paid\ aikido\ voucher\ benefits|company\-paid\ aikido\ voucher\ benefit\ program|exclusive\ aikido\ voucher\ benefit|exclusive\ aikido\ voucher\ benefits|exclusive\ aikido\ voucher\ benefit\ program|premium\ aikido\ voucher\ benefit|premium\ aikido\ voucher\ benefits|premium\ aikido\ voucher\ benefit\ program|aikido\ voucher\ benefit\ after\ probation|aikido\ voucher\ benefits\ after\ probation|aikido\ voucher\ benefit\ for\ part\-time\ employees|aikido\ voucher\ benefits\ for\ part\-time\ employees|aikido\ voucher\ benefit\ for\ full\-time\ employees|aikido\ voucher\ benefits\ for\ full\-time\ employees|aikido\ voucher\ benefit\?\?|aikido\ voucher\ benefits\?\?|aikido\ voucher\ benefits!\?|aikido\ voucher\ benefit\ for\ customers|aikido\ voucher\ benefits\ for\ customers|aikido\ voucher\ benefit\ for\ clients|aikido\ voucher\ benefits\ for\ clients|aikido\ voucher\ benefits\ for\ members|aikido\ voucher\ benefit\ for\ subscribers|aikido\ voucher\ benefits\ for\ subscribers|aikido\ voucher\ benefit\ for\ patrons|aikido\ voucher\ benefits\ for\ patrons|aikido\ voucher\ benefit\ for\ shoppers|aikido\ voucher\ benefits\ for\ shoppers|aikido\ voucher\ benefit\ for\ buyers|aikido\ voucher\ benefits\ for\ buyers|aikido\ voucher\ benefit\ for\ users|aikido\ voucher\ benefits\ for\ users|aikido\ voucher\ benefit\ studio|aikido\ voucher\ benefits\ studio|aikido\ voucher\ benefit\ gymnasium|aikido\ voucher\ benefits\ gymnasium|aikido\ voucher\ benefit\ courtyard|aikido\ voucher\ benefits\ courtyard|aikido\ voucher\ benefit\ garden|aikido\ voucher\ benefits\ garden|aikido\ voucher\ benefit\ rooftop|aikido\ voucher\ benefits\ rooftop|aikido\ voucher\ benefit\ clubhouse|aikido\ voucher\ benefits\ clubhouse|aikido\ voucher\ benefit\ lodge|aikido\ voucher\ benefits\ lodge|aikido\ voucher\ benefit\ resort|aikido\ voucher\ benefits\ resort|aikido\ voucher\ benefit\ \$5000|aikido\ voucher\ benefits\ \$5000|aikido\ voucher\ benefit\ worth\ \$5000|aikido\ voucher\ benefits\ worth\ \$5000|aikido\ voucher\ benefit\ up\ to\ \$5000|aikido\ voucher\ benefits\ up\ to\ \$5000|aikido\ voucher\ benefit\ \$925|aikido\ voucher\ benefits\ \$925|aikido\ voucher\ benefit\ \$975|aikido\ voucher\ benefits\ \$975|aikido\ voucher\ benefit\ per\ annum|aikido\ voucher\ benefits\ per\ annum|aikido\ voucher\ benefit\ each\ trimester|aikido\ voucher\ benefits\ each\ trimester|aikido\ voucher\ benefit\ per\ trimester|aikido\ voucher\ benefits\ per\ trimester|aikido\ voucher\ benefit\ every\ academic\ year|aikido\ voucher\ benefits\ every\ academic\ year|aikido\ voucher\ benefit\ each\ academic\ year|aikido\ voucher\ benefits\ each\ academic\ year|claim\ aikido\ voucher\ benefit|claim\ aikido\ voucher\ benefits|redeem\ aikido\ voucher\ benefit|redeem\ aikido\ voucher\ benefits|unlock\ aikido\ voucher\ benefit|unlock\ aikido\ voucher\ benefits|access\ aikido\ voucher\ benefit|access\ aikido\ voucher\ benefits|explore\ aikido\ voucher\ benefit|explore\ aikido\ voucher\ benefits|discover\ aikido\ voucher\ benefit|discover\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ \&\ bonuses|aikido\ voucher\ benefits\ \&\ bonuses|aikido\ voucher\ benefit\ \+\ bonuses|aikido\ voucher\ benefits\ \+\ bonuses|aikido\ voucher\ benefit\ \&\ offers|aikido\ voucher\ benefits\ \&\ offers|aikido\ voucher\ benefit\ \+\ offers|aikido\ voucher\ benefits\ \+\ offers|aikido\ voucher\ benefit\ \&\ deals|aikido\ voucher\ benefits\ \&\ deals|aikido\ voucher\ benefit\ \+\ deals|aikido\ voucher\ benefits\ \+\ deals|《aikido\ voucher\ benefit》|《aikido\ voucher\ benefits》|「aikido\ voucher\ benefit」|「aikido\ voucher\ benefits」|【aikido\ voucher\ benefit】|【aikido\ voucher\ benefits】|aikido\ voucher\ benefit%|aikido\ voucher\ benefits%|amazing\ aikido\ voucher\ benefit|amazing\ aikido\ voucher\ benefits|amazing\ aikido\ voucher\ benefit\ program|wonderful\ aikido\ voucher\ benefit|wonderful\ aikido\ voucher\ benefits|wonderful\ aikido\ voucher\ benefit\ program|outstanding\ aikido\ voucher\ benefit|outstanding\ aikido\ voucher\ benefits|outstanding\ aikido\ voucher\ benefit\ program|exceptional\ aikido\ voucher\ benefit|exceptional\ aikido\ voucher\ benefits|exceptional\ aikido\ voucher\ benefit\ program|special\ aikido\ voucher\ benefit|special\ aikido\ voucher\ benefits|special\ aikido\ voucher\ benefit\ program|unique\ aikido\ voucher\ benefit|unique\ aikido\ voucher\ benefits|unique\ aikido\ voucher\ benefit\ program|\$200\ aikido\ voucher\ benefit|\$200\ aikido\ voucher\ benefits|\$500\ aikido\ voucher\ benefit|\$500\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ up\ to\ \$500|aikido\ voucher\ benefits\ up\ to\ \$500|aikido\ voucher\ benefit\ on\ fridays|aikido\ voucher\ benefits\ on\ fridays|aikido\ voucher\ benefit\ on\ weekends|aikido\ voucher\ benefits\ on\ weekends|aikido\ voucher\ benefit\ every\ friday|aikido\ voucher\ benefit\ each\ friday|aikido\ voucher\ benefit\ for\ athletes|aikido\ voucher\ benefits\ for\ athletes|aikido\ voucher\ benefit\ for\ players|aikido\ voucher\ benefits\ for\ players|aikido\ voucher\ benefit\ for\ coaches|aikido\ voucher\ benefits\ for\ coaches|aikido\ voucher\ benefit\ for\ referees|aikido\ voucher\ benefits\ for\ referees|aikido\ voucher\ benefit\ for\ spectators|aikido\ voucher\ benefits\ for\ spectators|aikido\ voucher\ benefit\ for\ fans|aikido\ voucher\ benefits\ for\ fans|aikido\ voucher\ benefit\ for\ supporters|aikido\ voucher\ benefits\ for\ supporters|aikido\ voucher\ benefit\ field|aikido\ voucher\ benefits\ field|aikido\ voucher\ benefit\ court|aikido\ voucher\ benefits\ court|aikido\ voucher\ benefit\ pitch|aikido\ voucher\ benefits\ pitch|aikido\ voucher\ benefit\ rink|aikido\ voucher\ benefits\ rink|aikido\ voucher\ benefit\ pool|aikido\ voucher\ benefits\ pool|aikido\ voucher\ benefit\ track|aikido\ voucher\ benefits\ track|aikido\ voucher\ benefit\ trail|aikido\ voucher\ benefits\ trail|aikido\ voucher\ benefit\ beach|aikido\ voucher\ benefits\ beach|aikido\ voucher\ benefit\ \$5500|aikido\ voucher\ benefits\ \$5500|aikido\ voucher\ benefit\ worth\ \$5500|aikido\ voucher\ benefits\ worth\ \$5500|aikido\ voucher\ benefit\ up\ to\ \$5500|aikido\ voucher\ benefits\ up\ to\ \$5500|aikido\ voucher\ benefit\ \$1025|aikido\ voucher\ benefits\ \$1025|aikido\ voucher\ benefit\ \$1075|aikido\ voucher\ benefits\ \$1075|aikido\ voucher\ benefit\ each\ season|aikido\ voucher\ benefits\ each\ season|aikido\ voucher\ benefit\ per\ season|aikido\ voucher\ benefits\ per\ season|aikido\ voucher\ benefit\ every\ term|aikido\ voucher\ benefits\ every\ term|aikido\ voucher\ benefit\ each\ term|aikido\ voucher\ benefits\ each\ term|aikido\ voucher\ benefit\ per\ term|aikido\ voucher\ benefits\ per\ term|join\ aikido\ voucher\ benefit|join\ aikido\ voucher\ benefits|try\ aikido\ voucher\ benefit|try\ aikido\ voucher\ benefits|book\ aikido\ voucher\ benefit|book\ aikido\ voucher\ benefits|reserve\ aikido\ voucher\ benefit|reserve\ aikido\ voucher\ benefits|schedule\ aikido\ voucher\ benefit|schedule\ aikido\ voucher\ benefits|attend\ aikido\ voucher\ benefit|attend\ aikido\ voucher\ benefits|aikido\ voucher\ benefit\ \&\ prizes|aikido\ voucher\ benefits\ \&\ prizes|aikido\ voucher\ benefit\ \+\ prizes|aikido\ voucher\ benefits\ \+\ prizes|aikido\ voucher\ benefit\ \&\ gifts|aikido\ voucher\ benefits\ \&\ gifts|aikido\ voucher\ benefit\ \+\ gifts|aikido\ voucher\ benefits\ \+\ gifts|aikido\ voucher\ benefit\ \&\ treats|aikido\ voucher\ benefits\ \&\ treats|aikido\ voucher\ benefit\ \+\ treats|aikido\ voucher\ benefits\ \+\ treats|〔aikido\ voucher\ benefit〕|〔aikido\ voucher\ benefits〕|『aikido\ voucher\ benefit』|『aikido\ voucher\ benefits』|aikido\ voucher\ benefit_|aikido\ voucher\ benefits_|aikido\ voucher\ benefit>|aikido\ voucher\ benefits>)[.!)]?$/.test(x));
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
