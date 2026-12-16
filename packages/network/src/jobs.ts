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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:dodgeball\ allowance\ benefit|dodgeball\ allowance\ benefit\ program|dodgeball\ allowance\ provided\ benefit|dodgeball\ allowance\ allowance\ benefit|dodgeball\ allowance\ stipend\ benefit|dodgeball\ allowance\ coverage\ benefit|dodgeball\ allowance\ perk\ benefit\ program|dodgeball\ allowance\ benefit\ provided|employee\ dodgeball\ allowance\ benefit|dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ included|dodgeball\ allowance\ benefit\ package|includes\ dodgeball\ allowance\ benefit|free\ dodgeball\ allowance\ benefit|dodgeball\ allowance\ benefit\-program|dodgeball\-allowance\ benefit\-program|dodgeball\ allowance\ benefit\ plan|dodgeball\ allowance\ benefit\ offered|dodgeball\ allowance\ benefits\ program|dodgeball\ allowance\-benefit|dodgeball\-allowance\ benefit|dodgeball\-allowance\-benefit|dodgeball\ allowance\-benefit\ program|dodgeball\ allowance\ benefits\ package|employee\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefits\ included|dodgeball\-allowance\ benefits|dodgeball\ allowance\ benefits\ plan|dodgeball\ allowance\ benefits\ offered|includes\ dodgeball\ allowance\ benefits|free\ dodgeball\ allowance\ benefits|a\ dodgeball\ allowance\ benefit|the\ dodgeball\ allowance\ benefit|\(dodgeball\ allowance\ benefit\)|dodgeball\ allowance\ benefit\?|dodgeball\ allowance\ benefit:|dodgeball–allowance\ benefit|a\ dodgeball\ allowance\ benefits|the\ dodgeball\ allowance\ benefits|free\ dodgeball\ allowance\ benefit\ program|dodgeball\ allowance\ benefit\ available|dodgeball\ allowance\ benefits\ available|our\ dodgeball\ allowance\ benefit|with\ dodgeball\ allowance\ benefit|dodgeball\ allowance–benefit|dodgeball\ allowance\ benefit\ for\ staff|dodgeball\ allowance\ benefits\ for\ staff|dodgeball—allowance\ benefit|dodgeball\ allowance—benefit|dodgeball—allowance\ benefits|dodgeball\ allowance—benefits|dodgeball–allowance\ benefits|dodgeball\ allowance–benefits|dodgeball\ allowance\-benefits|dodgeball\-allowance\-benefits|dodgeball\ allowance\-benefits\ program|dodgeball\-allowance\ benefits\ program|dodgeball\ allowance\ benefit\ for\ all\ employees|dodgeball\ allowance\ benefits\ for\ all\ employees|dodgeball\-allowance\ benefit\ program|dodgeball\-allowance\ benefit\ plan|dodgeball\-allowance\ benefits\ plan|dodgeball\ allowance\ benefit\ programs|dodgeball\ allowance\ benefits\ programs|dodgeball\ allowance\ benefits\-program|dodgeball–allowance\ benefit\ program|dodgeball—allowance\ benefit\ program|a\ dodgeball\ allowance\ benefit\ program|the\ dodgeball\ allowance\ benefit\ program|a\ dodgeball\ allowance\ benefits\ program|dodgeball–allowance–benefit|dodgeball–allowance–benefits|dodgeball—allowance—benefit|dodgeball\ allowance\ benefit\ for\ team|dodgeball\ allowance\ benefits\ for\ team|dodgeball\ allowance\ benefit\ for\ the\ team|including\ dodgeball\ allowance\ benefit|including\ dodgeball\ allowance\ benefits|includes\ a\ dodgeball\ allowance\ benefit|includes\ the\ dodgeball\ allowance\ benefit|including\ a\ dodgeball\ allowance\ benefit|your\ dodgeball\ allowance\ benefit|dodgeball\ allowance\ benefit\ packages|dodgeball\ allowance\ benefit\ plans|dodgeball\ allowance\ benefits\ packages|dodgeball\ allowance\ benefits\ plans|dodgeball\ allowance\ benefit\ for\ everyone|dodgeball\ allowance\ benefit\ for\ members|dodgeball\ allowance\ benefit\ for\ workers|dodgeball—allowance—benefits|dodgeball\ allowance\ benefits\ for\ workers|dodgeball\ allowance\ benefit\ program\ for\ employees|dodgeball\ allowance\ benefits\ program\ for\ employees|dodgeball\ allowance\ benefit\ plan\ for\ staff|dodgeball\ allowance\ benefits\ plan\ for\ staff|dodgeball\ allowance\ benefit\ program\ for\ staff|dodgeball\ allowance\ benefit\ plan\ for\ employees|dodgeball\ allowance\ benefits\ program\ for\ staff|dodgeball\ allowance\ benefits\ plan\ for\ employees|dodgeball\ allowance\ benefit\ for\ our\ staff|dodgeball\ allowance\ benefits\ for\ our\ staff|dodgeball\ allowance\ benefit\ for\ our\ team|dodgeball\ allowance\ benefits\ for\ our\ team|dodgeball\ allowance\ benefit\ for\ our\ employees|employee\ dodgeball\ allowance\ benefit\ program|employee\ dodgeball\ allowance\ benefits\ program|employee\ dodgeball\ allowance\ benefit\ plan|employees\ dodgeball\ allowance\ benefit\ program|staff\ dodgeball\ allowance\ benefit\ program|monthly\ dodgeball\ allowance\ benefit|monthly\ dodgeball\ allowance\ benefits|monthly\ dodgeball\ allowance\ benefit\ program|monthly\ dodgeball\ allowance\ benefits\ program|monthly\ dodgeball\ allowance\ benefit\ plan|monthly\ dodgeball\ allowance\ benefits\ plan|free\ dodgeball\ allowance\ benefit\ plan|free\ dodgeball\ allowance\ benefits\ plan|free\ dodgeball\ allowance\ benefits\ program|dodgeball\ allowance\ benefit\ plan\ provided|dodgeball\ allowance\ benefits\ plan\ provided|dodgeball\ allowance\ benefit\ program\ provided|dodgeball\ allowance\ benefit\ package\ provided|our\ dodgeball\ allowance\ benefits|dodgeball\-allowance\ benefit\ for\ staff|dodgeball\-allowance\ benefits\ for\ staff|dodgeball\-allowance\ benefit\ for\ employees|dodgeball\-allowance\ benefit\ for\ team|dodgeball\-allowance\ benefit\ for\ all\ employees|dodgeball\-allowance\ benefit\ for\ all\ staff|dodgeball\ allowance\ benefit\ for\ contractors|dodgeball\ allowance\ benefits\ for\ contractors|dodgeball\ allowance\ benefit\ scheme|dodgeball\ allowance\ benefits\ scheme|a\ dodgeball\-allowance\-benefit|a\ dodgeball\-allowance\ benefit|a\ dodgeball\ allowance\-benefit|the\ dodgeball\-allowance\-benefit|the\ dodgeball\-allowance\ benefits|the\ dodgeball\ allowance\-benefits|the\ dodgeball\-allowance\-benefits|dodgeball\-allowance\ benefits\ programs|dodgeball\-allowance\-benefits\ programs|dodgeball\ allowance\-benefits\ programs|annual\ dodgeball\ allowance\ benefit|annual\ dodgeball\ allowance\ benefits|annual\ dodgeball\ allowance\ benefit\ program|annual\ dodgeball\ allowance\ benefit\ plan|dodgeball\ allowance\ benefit\ for\ interns|dodgeball\ allowance\ benefits\ for\ interns|dodgeball\ allowance\ benefit\ program\ for\ interns|generous\ dodgeball\ allowance\ benefit|generous\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ for\ you|dodgeball\ allowance\ benefits\ for\ you|with\ a\ dodgeball\ allowance\ benefit|with\ a\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ program\ for\ team|dodgeball\ allowance\ benefits\ program\ for\ team|dodgeball\ allowance\ benefit\ plan\ for\ team|dodgeball\ allowance\ benefits\ plan\ for\ team|dodgeball\ allowance\ benefit\ program\ for\ the\ team|dodgeball\ allowance\ benefit\ plan\ for\ the\ team|dodgeball\ allowance\ benefit\ program\ for\ our\ team|dodgeball\ allowance\ benefit\ plan\ for\ our\ team|dodgeball\ allowance\ benefit\ package\ for\ team|dodgeball\ allowance\ benefits\ package\ for\ team|dodgeball\ allowance\ benefit\ programs\ for\ team|dodgeball\ allowance\ benefit\ plans\ for\ team|dodgeball\ allowance\ benefit\ for\ new\ hires|dodgeball\ allowance\ benefits\ for\ new\ hires|dodgeball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ dodgeball\ allowance\ benefit|quarterly\ dodgeball\ allowance\ benefits|quarterly\ dodgeball\ allowance\ benefit\ program|quarterly\ dodgeball\ allowance\ benefit\ plan|dodgeball\ allowances\ benefit|dodgeball\ allowances\ benefits|dodgeball\ allowance\ benefit\ monthly|dodgeball\ allowance\ benefits\ monthly|wellness\ dodgeball\ allowance\ benefit|dodgeball\ allowance\ benefit\.\.\.|dodgeball\ allowance\ benefit\ program\ for\ all\ employees|dodgeball\ allowance\ benefit\ plan\ for\ all\ staff|dodgeball\ allowance\ benefit\ package\ for\ employees|dodgeball\ allowance\ benefit\ program\ for\ contractors|dodgeball\ allowance\ benefit\ scheme\ for\ employees|dodgeball\ allowance\ benefit\ for\ all\ team\ members|dodgeball\ allowance\ benefit\ available\ for\ employees|dodgeball\ allowance\ benefit\ included\ for\ staff|dodgeball\ allowance\ benefit\ stipend|dodgeball\ allowance\ benefit\ of\ \$100|dodgeball\ allowance\ benefits\ program\ for\ all\ employees|dodgeball\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ dodgeball\ allowance\ benefit|monthly\ free\ dodgeball\ allowance\ benefit|free\ weekly\ dodgeball\ allowance\ benefit|free\ annual\ dodgeball\ allowance\ benefit|weekly\ dodgeball\ allowance\ benefit|weekly\ dodgeball\ allowance\ benefits|daily\ dodgeball\ allowance\ benefit|daily\ dodgeball\ allowance\ benefits|generous\ dodgeball\ allowance\ benefit\ program|generous\ dodgeball\ allowance\ benefits\ program|generous\ dodgeball\ allowance\ benefit\ plan|generous\ dodgeball\ allowance\ benefit\ package|monthly\ dodgeball\ allowance\ benefit\ package|monthly\ dodgeball\ allowance\ benefits\ package|annual\ dodgeball\ allowance\ benefit\ package|quarterly\ dodgeball\ allowance\ benefit\ package|weekly\ dodgeball\ allowance\ benefit\ package|monthly\ dodgeball\ allowance\ stipend\ benefit|dodgeball\ allowance\ benefit\ entitlement|dodgeball\ allowance\ benefits\ entitlement|dodgeball\ allowance\ benefit\ offer|dodgeball\ allowance\ benefits\ offer|dodgeball\ allowance\ benefit\ perk|dodgeball\ allowance\ benefits\ perk|dodgeball\ allowance\ benefit\ available\ for\ staff|dodgeball\ allowance\ benefit\ \(included\)|dodgeball\ allowance\ benefits\ \(included\)|free\ dodgeball\ allowance\ benefit\ for\ staff|free\ dodgeball\ allowance\ benefits\ for\ staff|free\ dodgeball\ allowance\ benefit\ for\ employees|free\ dodgeball\ allowance\ benefits\ for\ employees|free\ dodgeball\ allowance\ benefit\ for\ team|free\ dodgeball\ allowance\ benefit\ for\ all\ staff|free\ dodgeball\ allowance\ benefit\ for\ our\ staff|free\ dodgeball\ allowance\ benefit\ for\ our\ team|our\ dodgeball\ allowance\ benefit\ program|our\ dodgeball\ allowance\ benefits\ program|our\ dodgeball\ allowance\ benefit\ plan|our\ dodgeball\ allowance\ benefits\ plan|our\ dodgeball\ allowance\ benefit\ package|our\ dodgeball\ allowance\ benefits\ package|your\ dodgeball\ allowance\ benefit\ program|your\ dodgeball\ allowance\ benefit\ plan|dodgeball\ allowance\ benefit\ for\ remote\ staff|dodgeball\ allowance\ benefits\ for\ remote\ staff|dodgeball\ allowance\ benefit\ for\ remote\ employees|dodgeball\ allowance\ benefits\ for\ remote\ employees|dodgeball\ allowance\ benefit\ for\ remote\ team|dodgeball\ allowance\ benefit\ for\ remote\ workers|dodgeball\ allowance\ benefit\ for\ remote\ team\ members|remote\ dodgeball\ allowance\ benefit|remote\ dodgeball\ allowance\ benefits|remote\ dodgeball\ allowance\ benefit\ program|dodgeball\ allowance\ benefit\ for\ hybrid\ staff|dodgeball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ dodgeball\ allowance\ benefit|dodgeball\ allowance\ benefit\ for\ on\-site\ staff|staff\ dodgeball\ allowance\ benefit|staff\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ schemes|dodgeball\ allowance\ benefits\ schemes|dodgeball\ allowance\ benefit\ of\ \$50|dodgeball\ allowance\ benefits\ of\ \$50|dodgeball\ allowance\ benefit\ of\ \$25|dodgeball\ allowance\ benefit\ of\ \$200|monthly\ free\ dodgeball\ allowance\ benefits|free\ monthly\ dodgeball\ allowance\ benefit\ program|with\ dodgeball\ allowance\ benefits|with\ the\ dodgeball\ allowance\ benefit|with\ the\ dodgeball\ allowance\ benefits|our\ dodgeball\ allowance\ benefit\ for\ staff|our\ dodgeball\ allowance\ benefits\ for\ staff|our\ dodgeball\ allowance\ benefit\ for\ employees|our\ dodgeball\ allowance\ benefit\ for\ team|your\ dodgeball\ allowance\ benefit\ for\ staff|dodgeball\ allowance\ benefits\ provided|dodgeball\ allowance\ benefit\ provided\ for\ staff|weekly\ dodgeball\ allowance\ benefit\ program|weekly\ dodgeball\ allowance\ benefits\ program|weekly\ dodgeball\ allowance\ benefit\ plan|daily\ dodgeball\ allowance\ benefit\ program|dodgeball\ allowance\ benefit\ for\ part\-timers|dodgeball\ allowance\ benefits\ for\ part\-timers|dodgeball\ allowance\ benefit\ for\ part\-time\ staff|dodgeball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ dodgeball\ allowance\ benefit|complimentary\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ for\ vendors|dodgeball\ allowance\ benefits\ for\ vendors|dodgeball\ allowance\ benefit\ onsite|dodgeball\ allowance\ benefits\ onsite|dodgeball\ allowance\ benefit\ on\-site|dodgeball\ allowance\ benefit\ for\ seasonal\ staff|dodgeball\ allowance\ benefits\ for\ seasonal\ staff|dodgeball\ allowance\ benefit\ for\ temporary\ staff|dodgeball\ allowance\ benefits\ for\ temporary\ staff|dodgeball\ allowance\ benefit\ for\ contract\ staff|dodgeball\ allowance\ benefits\ for\ contract\ staff|dodgeball\ allowance\ benefits\ for\ on\-site\ staff|dodgeball\ allowance\ benefits\ for\ on\-site\ employees|dodgeball\ allowance\ benefits\ for\ hybrid\ staff|dodgeball\ allowance\ benefits\ for\ hybrid\ employees|dodgeball\ allowance\ benefit\ for\ hybrid\ team|dodgeball\ allowance\ benefits\ for\ hybrid\ team|dodgeball\ allowance\ benefits\ for\ remote\ workers|dodgeball\ allowance\ benefit\ for\ on\-site\ team|dodgeball\ allowance\ benefits\ for\ on\-site\ team|dodgeball\ allowance\ benefit\ for\ on\-site\ workers|dodgeball\ allowance\ benefits\ for\ on\-site\ workers|dodgeball\ allowance\ benefit\ included\ for\ everyone|dodgeball\ allowance\ benefits\ included\ for\ everyone|dodgeball\ allowance\ benefit\ \(free\)|dodgeball\ allowance\ benefits\ \(free\)|dodgeball\ allowance\ benefit\ for\ seasonal\ employees|dodgeball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ dodgeball\ allowance\ benefit|temporary\ dodgeball\ allowance\ benefit|dodgeball\ allowance\ benefit\ for\ seasonal\ workers|dodgeball\ allowance\ benefits\ for\ seasonal\ workers|dodgeball\ allowance\ benefit\ for\ contract\ workers|dodgeball\ allowance\ benefits\ for\ contract\ workers|dodgeball\ allowance\ benefit\ for\ hybrid\ workers|dodgeball\ allowance\ benefits\ for\ hybrid\ workers|dodgeball\ allowance\ benefit\ for\ all\ workers|dodgeball\ allowance\ benefits\ for\ all\ workers|dodgeball\ allowance\ benefit\ options|dodgeball\ allowance\ benefits\ options|dodgeball\ allowance\ benefit\ option|dodgeball\ allowance\ benefit\ for\ volunteers|dodgeball\ allowance\ benefits\ for\ volunteers|dodgeball\ allowance\ benefits\?|dodgeball\ allowance\ benefits:|dodgeball\ allowance\ benefits\.|dodgeball\ allowance\ benefits!|dodgeball\ allowance\ benefits\)|dodgeball\ allowance\ benefit\ included\ for\ all|employees\ dodgeball\ allowance\ benefit|employees\ dodgeball\ allowance\ benefits|a\ dodgeball\ allowance\ benefit\ for\ employees|a\ dodgeball\ allowance\ benefit\ for\ staff|the\ dodgeball\ allowance\ benefit\ for\ employees|the\ dodgeball\ allowance\ benefit\ for\ staff|dodgeball\ allowance\ benefit\ for\ the\ whole\ team|dodgeball\ allowance\ benefits\ for\ the\ whole\ team|dodgeball\ allowance\ benefit\ for\ everybody|dodgeball\ allowance\ benefits\ for\ everybody|paid\ dodgeball\ allowance\ benefit|paid\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ reimbursement|dodgeball\ allowance\ benefits\ reimbursement|dodgeball\ allowance\ benefit\ for\ new\ staff|dodgeball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ dodgeball\ allowance\ benefit|includes\ generous\ dodgeball\ allowance\ benefit|dodgeball\ allowance\ benefit\ for\ new\ employees|dodgeball\ allowance\ benefits\ for\ new\ employees|dodgeball\ allowance\ benefit\ for\ all|dodgeball\ allowance\ benefits\ for\ all|dodgeball\ allowance\ benefit\ for\ the\ staff|dodgeball\ allowance\ benefits\ for\ the\ staff|dodgeball\ allowance\ benefit\ for\ the\ employees|dodgeball\ allowance\ benefits\ for\ the\ employees|dodgeball\ allowance\ benefit\ for\ people|dodgeball\ allowance\ benefits\ for\ people|dodgeball\ allowance\ benefit\ for\ the\ office|dodgeball\ allowance\ benefits\ for\ the\ office|offers\ dodgeball\ allowance\ benefit|offers\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ at\ no\ cost|dodgeball\ allowance\ benefits\ at\ no\ cost|dodgeball\ allowance\ benefit\ annually|dodgeball\ allowance\ benefits\ annually|dodgeball\ allowance\ benefit\ yearly|dodgeball\ allowance\ benefits\ yearly|dodgeball\ allowance\ benefit\ for\ staff\ members|dodgeball\ allowance\ benefits\ for\ staff\ members|dodgeball\ allowance\ benefit\ of\ \$75|dodgeball\ allowance\ benefit\ of\ \$150|dodgeball\ allowance\ benefit\ of\ \$1000|yearly\ dodgeball\ allowance\ benefit|yearly\ dodgeball\ allowance\ benefits|we\ offer\ a\ dodgeball\ allowance\ benefit|we\ offer\ dodgeball\ allowance\ benefit|dodgeball\ allowance\ benefit\ applies|dodgeball\ allowance\ benefits\ apply|dodgeball\ allowance\ benefit\ eligibility|dodgeball\ allowance\ benefits\ eligibility|dodgeball\ allowance\ benefit\ for\ freelancers|dodgeball\ allowance\ benefits\ for\ freelancers|dodgeball\ allowance\ benefit\ for\ gig\ workers|dodgeball\ allowance\ benefit\ for\ shift\ workers|dodgeball\ allowance\ benefit\ for\ night\ staff|dodgeball\ allowance\ benefit\ for\ weekend\ staff|dodgeball\ allowance\ benefit\ for\ hourly\ staff|dodgeball\ allowance\ benefit\ for\ managers|dodgeball\ allowance\ benefit\ for\ directors|dodgeball\ allowance\ benefit\ for\ drivers|dodgeball\ allowance\ benefit\ for\ nurses|dodgeball\ allowance\ benefit\ for\ trainees|dodgeball\ allowance\ benefit\ for\ part\-time\ workers|dodgeball\ allowance\ benefits\ for\ part\-time\ workers|dodgeball\ allowance\ benefit\ for\ full\-time\ workers|dodgeball\ allowance\ benefits\ for\ full\-time\ workers|dodgeball\ allowance\ benefit\ for\ our\ contractors|dodgeball\ allowance\ benefits\ for\ our\ contractors|dodgeball\ allowance\ benefit\ of\ \$250|dodgeball\ allowance\ benefit\ of\ \$300|dodgeball\ allowance\ benefit\ worth\ \$100|dodgeball\ allowance\ benefit\ worth\ \$500|dodgeball\ allowance\ benefit\ up\ to\ \$100|dodgeball\ allowance\ benefits\ up\ to\ \$100|dodgeball\ allowance\ benefit\ \(monthly\)|dodgeball\ allowance\ benefits\ \(monthly\)|dodgeball\ allowance\ benefit\ \(remote\)|dodgeball\ allowance\ benefit\ \(for\ employees\)|dodgeball\ allowance\ benefits\ for\ everyone|dodgeball\ allowance\ benefit\ subsidy|dodgeball\ allowance\ benefit\ discount|dodgeball\ allowance\ benefit\ voucher|subsidized\ dodgeball\ allowance\ benefit|subsidized\ dodgeball\ allowance\ benefits|company\ dodgeball\ allowance\ benefit|company\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ –\ program|dodgeball\ allowance\ benefit\ –\ included|dodgeball\ allowance\ benefit!!|dodgeball\ allowance\ benefits!!|dodgeball\ allowance\ benefit!\?|dodgeball\ allowance\ benefit\ for\ students|dodgeball\ allowance\ benefits\ for\ students|dodgeball\ allowance\ benefit\ for\ learners|dodgeball\ allowance\ benefits\ for\ learners|dodgeball\ allowance\ benefit\ for\ pupils|dodgeball\ allowance\ benefit\ for\ teachers|dodgeball\ allowance\ benefit\ for\ parents|dodgeball\ allowance\ benefit\ for\ graduates|dodgeball\ allowance\ benefit\ for\ alumni|dodgeball\ allowance\ benefit\ for\ a\ student|student\ dodgeball\ allowance\ benefit|student\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ credit|dodgeball\ allowance\ benefits\ credit|dodgeball\ allowance\ benefit\ credits|dodgeball\ allowance\ benefit\ worth\ \$250|dodgeball\ allowance\ benefits\ worth\ \$250|dodgeball\ allowance\ benefit\ worth\ \$50|dodgeball\ allowance\ benefit\ worth\ \$200|dodgeball\ allowance\ benefit\ worth\ \$75|dodgeball\ allowance\ benefit\ worth\ \$150|dodgeball\ allowance\ benefit\ of\ \$500|dodgeball\ allowance\ benefits\ of\ \$500|dodgeball\ allowance\ benefit\ up\ to\ \$250|dodgeball\ allowance\ benefits\ up\ to\ \$250|dodgeball\ allowance\ benefit\ allowance|dodgeball\ allowance\ benefits\ allowance|dodgeball\ allowance\ benefit\ cashback|dodgeball\ allowance\ benefit\ rebate|dodgeball\ allowance\ benefit\ refund|dodgeball\ allowance\ benefit\-programs|dodgeball\ allowance\ benefits\-programs|dodgeball\ allowance\ benefit\-plans|dodgeball\ allowance\ benefit\-packages|dodgeball\ allowance\ benefit–program|dodgeball\ allowance\ benefit–programs|dodgeball\ allowance\ benefit–plan|dodgeball\ allowance\ benefit–plans|dodgeball\ allowance\ benefit–package|dodgeball\ allowance\ benefit–packages|dodgeball\ allowance\ benefits–program|dodgeball\ allowance\ benefits–programs|dodgeball\ allowance\ benefit—program|dodgeball\ allowance\ benefit—programs|dodgeball\ allowance\ benefit—plan|dodgeball\ allowance\ benefit—package|dodgeball\ allowance\ benefit\ \(staff\)|dodgeball\ allowance\ benefits\ \(staff\)|dodgeball\ allowance\ benefit\ \(employees\)|dodgeball\ allowance\ benefit\ \(team\)|dodgeball\ allowance\ benefit\ \(all\ staff\)|dodgeball\ allowance\ benefit\ \(everyone\)|dodgeball\ allowance\ benefit\ \(for\ staff\)|no\ dodgeball\ allowance\ benefit|no\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ policy|dodgeball\ allowance\ benefits\ policy|dodgeball\ allowance\ benefit\ policies|dodgeball\ allowance\ benefit\ for\ colleagues|dodgeball\ allowance\ benefits\ for\ colleagues|dodgeball\ allowance\ benefit\ for\ teammates|dodgeball\ allowance\ benefits\ for\ teammates|dodgeball\ allowance\ benefit\ for\ personnel|dodgeball\ allowance\ benefits\ for\ personnel|dodgeball\ allowance\ benefits–plan|dodgeball\ allowance\ benefits–plans|dodgeball\ allowance\ benefits–package|dodgeball\ allowance\ benefits–packages|dodgeball\ allowance\ benefits—program|dodgeball\ allowance\ benefits—programs|dodgeball\ allowance\ benefits—plan|dodgeball\ allowance\ benefits—plans|dodgeball\ allowance\ benefits—package|dodgeball\ allowance\ benefits—packages|dodgeball\ allowance\ benefit—plans|dodgeball\ allowance\ benefit—packages|dodgeball\ allowance\ benefit\-perk|dodgeball\ allowance\ benefit\-perks|dodgeball\ allowance\ benefits\-perk|dodgeball\ allowance\ benefit\-scheme|dodgeball\ allowance\ benefit\-schemes|dodgeball\ allowance\ benefit\-option|dodgeball\ allowance\ benefit\-options|dodgeball\ allowance\ benefit\-policy|dodgeball\ allowance\ benefit\-policies|dodgeball\ allowance\ benefit\-entitlement|dodgeball\ allowance\ benefit\-reimbursement|dodgeball\ allowance\ benefit\-stipend|dodgeball\ allowance\ benefit\-allowance|a\ dodgeball\ allowance\ benefit\ plan|a\ dodgeball\ allowance\ benefit\ plans|a\ dodgeball\ allowance\ benefit\ package|a\ dodgeball\ allowance\ benefit\ packages|a\ dodgeball\ allowance\ benefits\ plan|a\ dodgeball\ allowance\ benefits\ package|a\ dodgeball\ allowance\ benefit\ perk|a\ dodgeball\ allowance\ benefit\ scheme|a\ dodgeball\ allowance\ benefit\ policy|the\ dodgeball\ allowance\ benefit\ plan|the\ dodgeball\ allowance\ benefit\ package|the\ dodgeball\ allowance\ benefits\ plan|the\ dodgeball\ allowance\ benefits\ package|the\ dodgeball\ allowance\ benefit\ perk|the\ dodgeball\ allowance\ benefit\ scheme|dodgeball\ allowance\ benefit\ today|dodgeball\ allowance\ benefits\ today|dodgeball\ allowance\ benefit\ now|dodgeball\ allowance\ benefits\ now|dodgeball\ allowance\ benefit\ plan\ today|dodgeball\ allowance\ benefit\ program\ today|dodgeball\ allowance\ benefit\ of\ \$400|dodgeball\ allowance\ benefits\ of\ \$400|dodgeball\ allowance\ benefit\ worth\ \$400|dodgeball\ allowance\ benefits\ worth\ \$400|dodgeball\ allowance\ benefit\ up\ to\ \$400|dodgeball\ allowance\ benefits\ up\ to\ \$400|dodgeball\ allowance\ benefit\ of\ \$600|dodgeball\ allowance\ benefits\ of\ \$600|dodgeball\ allowance\ benefit\ worth\ \$600|dodgeball\ allowance\ benefits\ worth\ \$600|dodgeball\ allowance\ benefit\ up\ to\ \$600|dodgeball\ allowance\ benefits\ up\ to\ \$600|dodgeball\ allowance\ benefit\ of\ \$800|dodgeball\ allowance\ benefits\ of\ \$800|dodgeball\ allowance\ benefit\ worth\ \$800|dodgeball\ allowance\ benefits\ worth\ \$800|dodgeball\ allowance\ benefit\ up\ to\ \$800|dodgeball\ allowance\ benefits\ up\ to\ \$800|dodgeball\ allowance\ benefit\ for\ dads|dodgeball\ allowance\ benefits\ for\ dads|dodgeball\ allowance\ benefit\ for\ fathers|dodgeball\ allowance\ benefits\ for\ fathers|dodgeball\ allowance\ benefits\ for\ parents|dodgeball\ allowance\ benefit\ for\ crew|dodgeball\ allowance\ benefits\ for\ crew|dodgeball\ allowance\ benefit\ for\ aides|dodgeball\ allowance\ benefits\ for\ aides|dodgeball\ allowance\ benefit\ for\ temps|dodgeball\ allowance\ benefits\ for\ temps|dodgeball\ allowance\ benefit\ for\ helpers|dodgeball\ allowance\ benefits\ for\ helpers|dodgeball\ allowance\ benefit\ for\ apprentices|dodgeball\ allowance\ benefits\ for\ apprentices|dodgeball\ allowance\ benefit\ for\ applicants|dodgeball\ allowance\ benefits\ for\ applicants|dodgeball\ allowance\ benefit\ for\ candidates|dodgeball\ allowance\ benefits\ for\ candidates|dodgeball\ allowance\ benefit\ for\ executives|dodgeball\ allowance\ benefits\ for\ executives|dodgeball\ allowance\ benefit\ bonus|dodgeball\ allowance\ benefits\ bonus|dodgeball\ allowance\ benefit\ grant|dodgeball\ allowance\ benefits\ grant|dodgeball\ allowance\ benefit\ points|dodgeball\ allowance\ benefits\ points|dodgeball\ allowance\ benefit\ reward|dodgeball\ allowance\ benefits\ reward|dodgeball\ allowance\ benefit\ coverage|dodgeball\ allowance\ benefits\ coverage|dodgeball\ allowance\ benefit\ fund|dodgeball\ allowance\ benefits\ fund|dodgeball\ allowance\ benefit\ support|dodgeball\ allowance\ benefits\ support|additional\ dodgeball\ allowance\ benefit|additional\ dodgeball\ allowance\ benefits|extra\ dodgeball\ allowance\ benefit|extra\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ \$400|dodgeball\ allowance\ benefits\ \$400|dodgeball\ allowance\ benefit\ \$600|dodgeball\ allowance\ benefits\ \$600|dodgeball\ allowance\ benefit\ \$800|dodgeball\ allowance\ benefits\ \$800|dodgeball\ allowance\ benefit\ \$900|dodgeball\ allowance\ benefits\ \$900|dodgeball\ allowance\ benefit\ of\ \$900|dodgeball\ allowance\ benefits\ of\ \$900|dodgeball\ allowance\ benefit\ worth\ \$900|dodgeball\ allowance\ benefits\ worth\ \$900|dodgeball\ allowance\ benefit\ up\ to\ \$900|dodgeball\ allowance\ benefits\ up\ to\ \$900|dodgeball\ allowance\ benefit\ for\ moms|dodgeball\ allowance\ benefits\ for\ moms|dodgeball\ allowance\ benefit\ for\ mothers|dodgeball\ allowance\ benefits\ for\ mothers|dodgeball\ allowance\ benefit\ for\ kids|dodgeball\ allowance\ benefits\ for\ kids|dodgeball\ allowance\ benefit\ for\ children|dodgeball\ allowance\ benefits\ for\ children|dodgeball\ allowance\ benefit\ for\ seniors|dodgeball\ allowance\ benefits\ for\ seniors|dodgeball\ allowance\ benefit\ for\ retirees|dodgeball\ allowance\ benefits\ for\ retirees|dodgeball\ allowance\ benefit\ for\ veterans|dodgeball\ allowance\ benefits\ for\ veterans|dodgeball\ allowance\ benefit\ for\ spouses|dodgeball\ allowance\ benefits\ for\ spouses|dodgeball\ allowance\ benefit\ for\ partners|dodgeball\ allowance\ benefits\ for\ partners|dodgeball\ allowance\ benefit\ for\ families|dodgeball\ allowance\ benefits\ for\ families|dodgeball\ allowance\ benefit\ for\ dependents|dodgeball\ allowance\ benefits\ for\ dependents|dodgeball\ allowance\ benefit\ card|dodgeball\ allowance\ benefits\ card|dodgeball\ allowance\ benefit\ pass|dodgeball\ allowance\ benefits\ pass|dodgeball\ allowance\ benefit\ access|dodgeball\ allowance\ benefits\ access|dodgeball\ allowance\ benefit\ entry|dodgeball\ allowance\ benefits\ entry|dodgeball\ allowance\ benefit\ \$1000|dodgeball\ allowance\ benefits\ \$1000|dodgeball\ allowance\ benefit\ worth\ \$1000|dodgeball\ allowance\ benefits\ worth\ \$1000|dodgeball\ allowance\ benefit\ up\ to\ \$1000|dodgeball\ allowance\ benefits\ up\ to\ \$1000|dodgeball\ allowance\ benefit\ \$125|dodgeball\ allowance\ benefits\ \$125|dodgeball\ allowance\ benefit\ \$175|dodgeball\ allowance\ benefits\ \$175|dodgeball\ allowance\ benefit\ for\ grandparents|dodgeball\ allowance\ benefits\ for\ grandparents|dodgeball\ allowance\ benefit\ for\ toddlers|dodgeball\ allowance\ benefits\ for\ toddlers|dodgeball\ allowance\ benefit\ for\ infants|dodgeball\ allowance\ benefits\ for\ infants|dodgeball\ allowance\ benefit\ for\ babies|dodgeball\ allowance\ benefits\ for\ babies|dodgeball\ allowance\ benefit\ for\ teens|dodgeball\ allowance\ benefits\ for\ teens|dodgeball\ allowance\ benefit\ for\ teenagers|dodgeball\ allowance\ benefits\ for\ teenagers|dodgeball\ allowance\ benefit\ for\ adults|dodgeball\ allowance\ benefits\ for\ adults|dodgeball\ allowance\ benefit\ for\ women|dodgeball\ allowance\ benefits\ for\ women|dodgeball\ allowance\ benefit\ for\ men|dodgeball\ allowance\ benefits\ for\ men|dodgeball\ allowance\ benefit\ for\ girls|dodgeball\ allowance\ benefits\ for\ girls|dodgeball\ allowance\ benefit\ for\ boys|dodgeball\ allowance\ benefits\ for\ boys|dodgeball\ allowance\ benefit\ ticket|dodgeball\ allowance\ benefits\ ticket|dodgeball\ allowance\ benefits\ voucher|dodgeball\ allowance\ benefit\ membership|dodgeball\ allowance\ benefits\ membership|dodgeball\ allowance\ benefit\ subscription|dodgeball\ allowance\ benefits\ subscription|dodgeball\ allowance\ benefit\ \$1500|dodgeball\ allowance\ benefits\ \$1500|dodgeball\ allowance\ benefit\ worth\ \$1500|dodgeball\ allowance\ benefits\ worth\ \$1500|dodgeball\ allowance\ benefit\ up\ to\ \$1500|dodgeball\ allowance\ benefits\ up\ to\ \$1500|dodgeball\ allowance\ benefit\ \$225|dodgeball\ allowance\ benefits\ \$225|dodgeball\ allowance\ benefit\ \$275|dodgeball\ allowance\ benefits\ \$275|dodgeball\ allowance\ benefit\ is\ included|dodgeball\ allowance\ benefits\ are\ included|dodgeball\ allowance\ benefit\ is\ provided|dodgeball\ allowance\ benefits\ are\ provided|dodgeball\ allowance\ benefit\ \-\ included|dodgeball\ allowance\ benefits\ \-\ included|dodgeball\ allowance\ benefit\ \-\ provided|dodgeball\ allowance\ benefits\ \-\ provided|a\ monthly\ dodgeball\ allowance\ benefit|a\ monthly\ dodgeball\ allowance\ benefits|the\ monthly\ dodgeball\ allowance\ benefit|dodgeball\ allowance\ benefit\ per\ month|dodgeball\ allowance\ benefits\ per\ month|dodgeball\ allowance\ benefit\ per\ year|dodgeball\ allowance\ benefits\ per\ year|dodgeball\ allowance\ benefit\ \(worth\ \$100\)|dodgeball\ allowance\ benefits\ \(worth\ \$100\)|dodgeball\ allowance\ benefit\ \&\ more|dodgeball\ allowance\ benefits\ \&\ more|dodgeball\ allowance\ benefit\ from\ day\ one|dodgeball\ allowance\ benefits\ from\ day\ one|dodgeball\ allowance\ benefit\ for\ every\ employee|dodgeball\ allowance\ benefits\ for\ every\ employee|dodgeball\ allowance\ benefit\ for\ each\ employee|dodgeball\ allowance\ benefits\ for\ each\ employee|dodgeball\ allowance\ benefit\ for\ every\ worker|dodgeball\ allowance\ benefits\ for\ every\ worker|dodgeball\ allowance\ benefit\ for\ each\ worker|dodgeball\ allowance\ benefits\ for\ each\ worker|dodgeball\ allowance\ benefit\ for\ employee|dodgeball\ allowance\ benefits\ for\ employee|dodgeball\ allowance\ benefit\ for\ worker|dodgeball\ allowance\ benefits\ for\ worker|dodgeball\ allowance\ benefit\ for\ all\ the\ staff|dodgeball\ allowance\ benefits\ for\ all\ the\ staff|dodgeball\ allowance\ benefit\ for\ all\ the\ employees|dodgeball\ allowance\ benefits\ for\ all\ the\ employees|dodgeball\ allowance\ benefit\ perks|dodgeball\ allowance\ benefits\ perks|dodgeball\ allowance\ benefit\ weekly|dodgeball\ allowance\ benefits\ weekly|dodgeball\ allowance\ benefit\ \$700|dodgeball\ allowance\ benefits\ \$700|dodgeball\ allowance\ benefit\ \$500|dodgeball\ allowance\ benefits\ \$500|dodgeball\ allowance\ benefit\ worth\ \$950|dodgeball\ allowance\ benefits\ worth\ \$950|dodgeball\ allowance\ benefit\ worth\ \$700|dodgeball\ allowance\ benefits\ worth\ \$700|dodgeball\ allowance\ benefit\ up\ to\ \$700|dodgeball\ allowance\ benefits\ up\ to\ \$700|dodgeball\ allowance\ benefit\ for\ sons|dodgeball\ allowance\ benefits\ for\ sons|dodgeball\ allowance\ benefit\ for\ daughters|dodgeball\ allowance\ benefits\ for\ daughters|dodgeball\ allowance\ benefit\ for\ siblings|dodgeball\ allowance\ benefits\ for\ siblings|dodgeball\ allowance\ benefit\ for\ brothers|dodgeball\ allowance\ benefits\ for\ brothers|dodgeball\ allowance\ benefit\ for\ sisters|dodgeball\ allowance\ benefits\ for\ sisters|dodgeball\ allowance\ benefit\ for\ husbands|dodgeball\ allowance\ benefits\ for\ husbands|dodgeball\ allowance\ benefit\ for\ wives|dodgeball\ allowance\ benefits\ for\ wives|dodgeball\ allowance\ benefit\ for\ grandchildren|dodgeball\ allowance\ benefits\ for\ grandchildren|dodgeball\ allowance\ benefit\ for\ nieces|dodgeball\ allowance\ benefits\ for\ nieces|dodgeball\ allowance\ benefit\ for\ nephews|dodgeball\ allowance\ benefits\ for\ nephews|dodgeball\ allowance\ benefit\ for\ uncles|dodgeball\ allowance\ benefits\ for\ uncles|dodgeball\ allowance\ benefit\ for\ aunts|dodgeball\ allowance\ benefits\ for\ aunts|dodgeball\ allowance\ benefit\ for\ cousins|dodgeball\ allowance\ benefits\ for\ cousins|dodgeball\ allowance\ benefit\ wallet|dodgeball\ allowance\ benefits\ wallet|dodgeball\ allowance\ benefit\ gift|dodgeball\ allowance\ benefits\ gift|dodgeball\ allowance\ benefit\ coupon|dodgeball\ allowance\ benefits\ coupon|dodgeball\ allowance\ benefit\ deal|dodgeball\ allowance\ benefits\ deal|dodgeball\ allowance\ benefit\ credit\ card|dodgeball\ allowance\ benefits\ credit\ card|dodgeball\ allowance\ benefit\ gift\ card|dodgeball\ allowance\ benefits\ gift\ card|dodgeball\ allowance\ benefit\ \$2000|dodgeball\ allowance\ benefits\ \$2000|dodgeball\ allowance\ benefit\ worth\ \$2000|dodgeball\ allowance\ benefits\ worth\ \$2000|dodgeball\ allowance\ benefit\ up\ to\ \$2000|dodgeball\ allowance\ benefits\ up\ to\ \$2000|dodgeball\ allowance\ benefit\ \$325|dodgeball\ allowance\ benefits\ \$325|dodgeball\ allowance\ benefit\ \$375|dodgeball\ allowance\ benefits\ \$375|dodgeball\ allowance\ benefit…|dodgeball\ allowance\ benefits…|dodgeball\ allowance\ benefit\ …|dodgeball\ allowance\ benefits\ …|dodgeball\ allowance\ benefit\-|dodgeball\ allowance\ benefits\-|dodgeball\ allowance\ benefit\ \-|dodgeball\ allowance\ benefits\ \-|dodgeball\ allowance\ benefit–|dodgeball\ allowance\ benefits–|dodgeball\ allowance\ benefit—|dodgeball\ allowance\ benefits—|dodgeball\ allowance\ benefit\ wallet\ for\ employees|dodgeball\ allowance\ benefits\ wallet\ for\ employees|dodgeball\ allowance\ benefit\ wallet\ for\ staff|dodgeball\ allowance\ benefits\ wallet\ for\ staff|dodgeball\ allowance\ benefit\ for\ in\-laws|dodgeball\ allowance\ benefits\ for\ in\-laws|dodgeball\ allowance\ benefit\ for\ stepchildren|dodgeball\ allowance\ benefits\ for\ stepchildren|dodgeball\ allowance\ benefit\ for\ stepkids|dodgeball\ allowance\ benefits\ for\ stepkids|dodgeball\ allowance\ benefit\ for\ foster\ children|dodgeball\ allowance\ benefits\ for\ foster\ children|dodgeball\ allowance\ benefit\ for\ adopted\ children|dodgeball\ allowance\ benefits\ for\ adopted\ children|dodgeball\ allowance\ benefit\ for\ godchildren|dodgeball\ allowance\ benefits\ for\ godchildren|dodgeball\ allowance\ benefit\ for\ grandsons|dodgeball\ allowance\ benefits\ for\ grandsons|dodgeball\ allowance\ benefit\ for\ granddaughters|dodgeball\ allowance\ benefits\ for\ granddaughters|dodgeball\ allowance\ benefit\ for\ great\-grandchildren|dodgeball\ allowance\ benefits\ for\ great\-grandchildren|dodgeball\ allowance\ benefit\ for\ parents\-in\-law|dodgeball\ allowance\ benefits\ for\ parents\-in\-law|dodgeball\ allowance\ benefit\ for\ mothers\-in\-law|dodgeball\ allowance\ benefits\ for\ mothers\-in\-law|dodgeball\ allowance\ benefit\ for\ fathers\-in\-law|dodgeball\ allowance\ benefits\ for\ fathers\-in\-law|dodgeball\ allowance\ benefit\ for\ sisters\-in\-law|dodgeball\ allowance\ benefits\ for\ sisters\-in\-law|dodgeball\ allowance\ benefit\ for\ brothers\-in\-law|dodgeball\ allowance\ benefits\ for\ brothers\-in\-law|dodgeball\ allowance\ benefit\ check|dodgeball\ allowance\ benefits\ check|dodgeball\ allowance\ benefit\ payout|dodgeball\ allowance\ benefits\ payout|dodgeball\ allowance\ benefit\ app|dodgeball\ allowance\ benefits\ app|dodgeball\ allowance\ benefit\ portal|dodgeball\ allowance\ benefits\ portal|dodgeball\ allowance\ benefit\ account|dodgeball\ allowance\ benefits\ account|dodgeball\ allowance\ benefit\ balance|dodgeball\ allowance\ benefits\ balance|dodgeball\ allowance\ benefit\ \$2500|dodgeball\ allowance\ benefits\ \$2500|dodgeball\ allowance\ benefit\ worth\ \$2500|dodgeball\ allowance\ benefits\ worth\ \$2500|dodgeball\ allowance\ benefit\ up\ to\ \$2500|dodgeball\ allowance\ benefits\ up\ to\ \$2500|dodgeball\ allowance\ benefit\ \$100|dodgeball\ allowance\ benefits\ \$100|dodgeball\ allowance\ benefit\ \$425|dodgeball\ allowance\ benefits\ \$425|dodgeball\ allowance\ benefit\ \$475|dodgeball\ allowance\ benefits\ \$475|dodgeball\ allowance\ benefit\ each\ month|dodgeball\ allowance\ benefits\ each\ month|dodgeball\ allowance\ benefit\ every\ month|dodgeball\ allowance\ benefits\ every\ month|dodgeball\ allowance\ benefit\ each\ year|dodgeball\ allowance\ benefits\ each\ year|dodgeball\ allowance\ benefit\ every\ year|dodgeball\ allowance\ benefits\ every\ year|dodgeball\ allowance\ benefit\ each\ week|dodgeball\ allowance\ benefits\ each\ week|dodgeball\ allowance\ benefit\ every\ week|dodgeball\ allowance\ benefits\ every\ week|dodgeball\ allowance\ benefit\ each\ day|dodgeball\ allowance\ benefits\ each\ day|dodgeball\ allowance\ benefit\ every\ day|dodgeball\ allowance\ benefits\ every\ day|dodgeball\ allowance\ benefit\ per\ week|dodgeball\ allowance\ benefits\ per\ week|dodgeball\ allowance\ benefit\ per\ day|dodgeball\ allowance\ benefits\ per\ day|dodgeball\ allowance\ benefit;|dodgeball\ allowance\ benefits;|dodgeball\ allowance\ benefit,|dodgeball\ allowance\ benefits,|dodgeball\ allowance\ benefit\ check\ for\ employees|dodgeball\ allowance\ benefits\ check\ for\ employees|dodgeball\ allowance\ benefit\ account\ for\ staff|dodgeball\ allowance\ benefits\ account\ for\ staff|free\ dodgeball\ allowance\ benefits\ for\ all\ staff|free\ dodgeball\ allowance\ benefit\ for\ all\ employees|free\ dodgeball\ allowance\ benefits\ for\ all\ employees|free\ dodgeball\ allowance\ benefits\ for\ team|free\ dodgeball\ allowance\ benefit\ for\ volunteers|free\ dodgeball\ allowance\ benefits\ for\ volunteers|free\ dodgeball\ allowance\ benefit\ for\ workers|free\ dodgeball\ allowance\ benefits\ for\ workers|free\ dodgeball\ allowance\ benefit\ for\ everyone|free\ dodgeball\ allowance\ benefits\ for\ everyone|free\ dodgeball\ allowance\ benefit\ for\ team\ members|free\ dodgeball\ allowance\ benefits\ for\ team\ members|free\ dodgeball\ allowance\ benefit\ for\ colleagues|free\ dodgeball\ allowance\ benefits\ for\ colleagues|includes\ dodgeball\ allowance\ benefit\ for\ staff|includes\ dodgeball\ allowance\ benefits\ for\ staff|includes\ dodgeball\ allowance\ benefit\ for\ employees|includes\ dodgeball\ allowance\ benefits\ for\ employees|includes\ dodgeball\ allowance\ benefit\ for\ all\ staff|includes\ dodgeball\ allowance\ benefits\ for\ all\ staff|includes\ dodgeball\ allowance\ benefit\ for\ all\ employees|includes\ dodgeball\ allowance\ benefits\ for\ all\ employees|includes\ dodgeball\ allowance\ benefit\ for\ team|includes\ dodgeball\ allowance\ benefits\ for\ team|includes\ dodgeball\ allowance\ benefit\ for\ volunteers|includes\ dodgeball\ allowance\ benefits\ for\ volunteers|includes\ dodgeball\ allowance\ benefit\ for\ workers|includes\ dodgeball\ allowance\ benefits\ for\ workers|includes\ dodgeball\ allowance\ benefit\ for\ everyone|includes\ dodgeball\ allowance\ benefits\ for\ everyone|includes\ dodgeball\ allowance\ benefit\ for\ team\ members|includes\ dodgeball\ allowance\ benefits\ for\ team\ members|includes\ dodgeball\ allowance\ benefit\ for\ colleagues|includes\ dodgeball\ allowance\ benefits\ for\ colleagues|with\ dodgeball\ allowance\ benefit\ for\ staff|with\ dodgeball\ allowance\ benefits\ for\ staff|with\ dodgeball\ allowance\ benefit\ for\ employees|with\ dodgeball\ allowance\ benefits\ for\ employees|with\ dodgeball\ allowance\ benefit\ for\ all\ staff|with\ dodgeball\ allowance\ benefits\ for\ all\ staff|with\ dodgeball\ allowance\ benefit\ for\ all\ employees|with\ dodgeball\ allowance\ benefits\ for\ all\ employees|with\ dodgeball\ allowance\ benefit\ for\ team|with\ dodgeball\ allowance\ benefits\ for\ team|with\ dodgeball\ allowance\ benefit\ for\ volunteers|with\ dodgeball\ allowance\ benefits\ for\ volunteers|with\ dodgeball\ allowance\ benefit\ for\ workers|with\ dodgeball\ allowance\ benefits\ for\ workers|with\ dodgeball\ allowance\ benefit\ for\ everyone|with\ dodgeball\ allowance\ benefits\ for\ everyone|with\ dodgeball\ allowance\ benefit\ for\ team\ members|with\ dodgeball\ allowance\ benefits\ for\ team\ members|with\ dodgeball\ allowance\ benefit\ for\ colleagues|with\ dodgeball\ allowance\ benefits\ for\ colleagues|our\ dodgeball\ allowance\ benefits\ for\ employees|our\ dodgeball\ allowance\ benefit\ for\ all\ staff|our\ dodgeball\ allowance\ benefits\ for\ all\ staff|our\ dodgeball\ allowance\ benefit\ for\ all\ employees|our\ dodgeball\ allowance\ benefits\ for\ all\ employees|our\ dodgeball\ allowance\ benefits\ for\ team|our\ dodgeball\ allowance\ benefit\ for\ volunteers|our\ dodgeball\ allowance\ benefits\ for\ volunteers|our\ dodgeball\ allowance\ benefit\ for\ workers|our\ dodgeball\ allowance\ benefits\ for\ workers|our\ dodgeball\ allowance\ benefit\ for\ everyone|our\ dodgeball\ allowance\ benefits\ for\ everyone|our\ dodgeball\ allowance\ benefit\ for\ team\ members|our\ dodgeball\ allowance\ benefits\ for\ team\ members|our\ dodgeball\ allowance\ benefit\ for\ colleagues|our\ dodgeball\ allowance\ benefits\ for\ colleagues|your\ dodgeball\ allowance\ benefits\ for\ staff|your\ dodgeball\ allowance\ benefit\ for\ employees|your\ dodgeball\ allowance\ benefits\ for\ employees|your\ dodgeball\ allowance\ benefit\ for\ all\ staff|your\ dodgeball\ allowance\ benefits\ for\ all\ staff|your\ dodgeball\ allowance\ benefit\ for\ all\ employees|your\ dodgeball\ allowance\ benefits\ for\ all\ employees|your\ dodgeball\ allowance\ benefit\ for\ team|your\ dodgeball\ allowance\ benefits\ for\ team|your\ dodgeball\ allowance\ benefit\ for\ volunteers|your\ dodgeball\ allowance\ benefits\ for\ volunteers|your\ dodgeball\ allowance\ benefit\ for\ workers|your\ dodgeball\ allowance\ benefits\ for\ workers|your\ dodgeball\ allowance\ benefit\ for\ everyone|your\ dodgeball\ allowance\ benefits\ for\ everyone|your\ dodgeball\ allowance\ benefit\ for\ team\ members|your\ dodgeball\ allowance\ benefits\ for\ team\ members|your\ dodgeball\ allowance\ benefit\ for\ colleagues|your\ dodgeball\ allowance\ benefits\ for\ colleagues|dodgeball\ allowance\ benefit\ for\ widows|dodgeball\ allowance\ benefits\ for\ widows|dodgeball\ allowance\ benefit\ for\ widowers|dodgeball\ allowance\ benefits\ for\ widowers|dodgeball\ allowance\ benefit\ for\ orphans|dodgeball\ allowance\ benefits\ for\ orphans|dodgeball\ allowance\ benefit\ for\ foster\ parents|dodgeball\ allowance\ benefits\ for\ foster\ parents|dodgeball\ allowance\ benefit\ for\ single\ parents|dodgeball\ allowance\ benefits\ for\ single\ parents|dodgeball\ allowance\ benefit\ for\ new\ parents|dodgeball\ allowance\ benefits\ for\ new\ parents|dodgeball\ allowance\ benefit\ for\ expecting\ mothers|dodgeball\ allowance\ benefits\ for\ expecting\ mothers|dodgeball\ allowance\ benefit\ for\ pregnant\ women|dodgeball\ allowance\ benefits\ for\ pregnant\ women|dodgeball\ allowance\ benefit\ helpline|dodgeball\ allowance\ benefits\ helpline|dodgeball\ allowance\ benefit\ hotline|dodgeball\ allowance\ benefits\ hotline|dodgeball\ allowance\ benefit\ center|dodgeball\ allowance\ benefits\ center|dodgeball\ allowance\ benefit\ centre|dodgeball\ allowance\ benefits\ centre|dodgeball\ allowance\ benefit\ office|dodgeball\ allowance\ benefits\ office|dodgeball\ allowance\ benefit\ desk|dodgeball\ allowance\ benefits\ desk|dodgeball\ allowance\ benefit\ line|dodgeball\ allowance\ benefits\ line|dodgeball\ allowance\ benefit\ \$3000|dodgeball\ allowance\ benefits\ \$3000|dodgeball\ allowance\ benefit\ worth\ \$3000|dodgeball\ allowance\ benefits\ worth\ \$3000|dodgeball\ allowance\ benefit\ up\ to\ \$3000|dodgeball\ allowance\ benefits\ up\ to\ \$3000|dodgeball\ allowance\ benefit\ \$525|dodgeball\ allowance\ benefits\ \$525|dodgeball\ allowance\ benefit\ \$575|dodgeball\ allowance\ benefits\ \$575|dodgeball\ allowance\ benefit\ twice\ a\ month|dodgeball\ allowance\ benefits\ twice\ a\ month|dodgeball\ allowance\ benefit\ twice\ a\ year|dodgeball\ allowance\ benefits\ twice\ a\ year|dodgeball\ allowance\ benefit\ once\ a\ month|dodgeball\ allowance\ benefits\ once\ a\ month|dodgeball\ allowance\ benefit\ once\ a\ year|dodgeball\ allowance\ benefits\ once\ a\ year|dodgeball\ allowance\ benefit\.\.|dodgeball\ allowance\ benefits\.\.|free\ dodgeball\-allowance\ benefit|free\ dodgeball\-allowance\ benefits|includes\ dodgeball\-allowance\ benefit|includes\ dodgeball\-allowance\ benefits|with\ dodgeball\-allowance\ benefit|with\ dodgeball\-allowance\ benefits|our\ dodgeball\-allowance\ benefit|our\ dodgeball\-allowance\ benefits|your\ dodgeball\-allowance\ benefit|your\ dodgeball\-allowance\ benefits|a\ dodgeball\-allowance\ benefits|the\ dodgeball\-allowance\ benefit|monthly\ dodgeball\-allowance\ benefit|monthly\ dodgeball\-allowance\ benefits|annual\ dodgeball\-allowance\ benefit|annual\ dodgeball\-allowance\ benefits|generous\ dodgeball\-allowance\ benefit|generous\ dodgeball\-allowance\ benefits|paid\ dodgeball\-allowance\ benefit|paid\ dodgeball\-allowance\ benefits|dodgeball\-allowance\ benefits\ for\ employees|dodgeball\-allowance\ benefits\ for\ all\ staff|dodgeball\-allowance\ benefits\ for\ all\ employees|dodgeball\-allowance\ benefits\ for\ team|dodgeball\-allowance\ benefit\ for\ volunteers|dodgeball\-allowance\ benefits\ for\ volunteers|dodgeball\-allowance\ benefit\ for\ workers|dodgeball\-allowance\ benefits\ for\ workers|dodgeball\-allowance\ benefit\ for\ everyone|dodgeball\-allowance\ benefits\ for\ everyone|dodgeball\-allowance\ benefit\ for\ team\ members|dodgeball\-allowance\ benefits\ for\ team\ members|dodgeball\-allowance\ benefit\ for\ colleagues|dodgeball\-allowance\ benefits\ for\ colleagues|dodgeball\-allowance\ benefit\ for\ contractors|dodgeball\-allowance\ benefits\ for\ contractors|dodgeball\-allowance\ benefit\ for\ interns|dodgeball\-allowance\ benefits\ for\ interns|dodgeball\-allowance\ benefit\ package|dodgeball\-allowance\ benefits\ package|dodgeball\-allowance\ benefit\ scheme|dodgeball\-allowance\ benefits\ scheme|dodgeball\-allowance\ benefit\ policy|dodgeball\-allowance\ benefits\ policy|dodgeball\-allowance\ benefit\ perk|dodgeball\-allowance\ benefits\ perk|dodgeball\-allowance\ benefit\ options|dodgeball\-allowance\ benefits\ options|dodgeball\ allowance\ benefit\ \$3500|dodgeball\ allowance\ benefits\ \$3500|dodgeball\ allowance\ benefit\ worth\ \$3500|dodgeball\ allowance\ benefits\ worth\ \$3500|dodgeball\ allowance\ benefit\ up\ to\ \$3500|dodgeball\ allowance\ benefits\ up\ to\ \$3500|dodgeball\ allowance\ benefit\ \$625|dodgeball\ allowance\ benefits\ \$625|dodgeball\ allowance\ benefit\ \$675|dodgeball\ allowance\ benefits\ \$675|dodgeball\ allowance\ benefit\ for\ stepparents|dodgeball\ allowance\ benefits\ for\ stepparents|dodgeball\ allowance\ benefit\ for\ stepmothers|dodgeball\ allowance\ benefits\ for\ stepmothers|dodgeball\ allowance\ benefit\ for\ stepfathers|dodgeball\ allowance\ benefits\ for\ stepfathers|dodgeball\ allowance\ benefit\ for\ godparents|dodgeball\ allowance\ benefits\ for\ godparents|dodgeball\ allowance\ benefit\ for\ godmothers|dodgeball\ allowance\ benefits\ for\ godmothers|dodgeball\ allowance\ benefit\ for\ godfathers|dodgeball\ allowance\ benefits\ for\ godfathers|dodgeball\ allowance\ benefit\ for\ boyfriends|dodgeball\ allowance\ benefits\ for\ boyfriends|dodgeball\ allowance\ benefit\ for\ girlfriends|dodgeball\ allowance\ benefits\ for\ girlfriends|dodgeball\ allowance\ benefit\ marketplace|dodgeball\ allowance\ benefits\ marketplace|dodgeball\ allowance\ benefit\ store|dodgeball\ allowance\ benefits\ store|dodgeball\ allowance\ benefit\ shop|dodgeball\ allowance\ benefits\ shop|dodgeball\ allowance\ benefit\ catalog|dodgeball\ allowance\ benefits\ catalog|dodgeball\ allowance\ benefit\ catalogue|dodgeball\ allowance\ benefits\ catalogue|dodgeball\ allowance\ benefit\ directory|dodgeball\ allowance\ benefits\ directory|dodgeball\ allowance\ benefit\ guide|dodgeball\ allowance\ benefits\ guide|dodgeball\ allowance\ benefit\ handbook|dodgeball\ allowance\ benefits\ handbook|dodgeball\ allowance\ benefit\ every\ other\ month|dodgeball\ allowance\ benefits\ every\ other\ month|dodgeball\ allowance\ benefit\ every\ other\ year|dodgeball\ allowance\ benefits\ every\ other\ year|dodgeball\ allowance\ benefit\ every\ other\ week|dodgeball\ allowance\ benefits\ every\ other\ week|dodgeball\ allowance\ benefit\ twice\ weekly|dodgeball\ allowance\ benefits\ twice\ weekly|dodgeball\ allowance\ benefit\ twice\ monthly|dodgeball\ allowance\ benefits\ twice\ monthly|dodgeball\ allowance\ benefit\ twice\ yearly|dodgeball\ allowance\ benefits\ twice\ yearly|dodgeball\ allowance\ benefit\ once\ weekly|dodgeball\ allowance\ benefits\ once\ weekly|dodgeball\ allowance\ benefits\.\.\.|"dodgeball\ allowance\ benefit"|"dodgeball\ allowance\ benefits"|'dodgeball\ allowance\ benefit'|'dodgeball\ allowance\ benefits'|“dodgeball\ allowance\ benefit”|“dodgeball\ allowance\ benefits”|‘dodgeball\ allowance\ benefit’|‘dodgeball\ allowance\ benefits’|\[dodgeball\ allowance\ benefit\]|\[dodgeball\ allowance\ benefits\]|\{dodgeball\ allowance\ benefit\}|\{dodgeball\ allowance\ benefits\}|«dodgeball\ allowance\ benefit»|«dodgeball\ allowance\ benefits»|\(dodgeball\ allowance\ benefit|\(dodgeball\ allowance\ benefits|\[dodgeball\ allowance\ benefit|\[dodgeball\ allowance\ benefits|dodgeball​\ allowance\ benefit|dodgeball​\ allowance\ benefits|dodgeball\ allowance\ bene​fit|dodgeball\ allowance\ bene​fits|dodgeball‌\ allowance\ benefit|dodgeball‌\ allowance\ benefits|dodgeball\ allowance\ bene‌fit|dodgeball\ allowance\ bene‌fits|dodgeball‍\ allowance\ benefit|dodgeball‍\ allowance\ benefits|dodgeball\ allowance\ bene‍fit|dodgeball\ allowance\ bene‍fits|dodgeball­\ allowance\ benefit|dodgeball­\ allowance\ benefits|dodgeball\ allowance\ bene­fit|dodgeball\ allowance\ bene­fits|dodgeball⁠\ allowance\ benefit|dodgeball⁠\ allowance\ benefits|dodgeball\ allowance\ bene⁠fit|dodgeball\ allowance\ bene⁠fits|dodgeball﻿\ allowance\ benefit|dodgeball﻿\ allowance\ benefits|dodgeball\ allowance\ bene﻿fit|dodgeball\ allowance\ bene﻿fits|dodgeball\ allowance\ benefit\ \&\ perks|dodgeball\ allowance\ benefits\ \&\ perks|dodgeball\ allowance\ benefit\ \+\ perks|dodgeball\ allowance\ benefits\ \+\ perks|dodgeball\ allowance\ benefit\ \&\ benefits|dodgeball\ allowance\ benefits\ \&\ benefits|dodgeball\ allowance\ benefit\ \+\ benefits|dodgeball\ allowance\ benefits\ \+\ benefits|dodgeball\ allowance\ benefit\ \&\ extras|dodgeball\ allowance\ benefits\ \&\ extras|dodgeball\ allowance\ benefit\ \+\ extras|dodgeball\ allowance\ benefits\ \+\ extras|plus\ dodgeball\ allowance\ benefit|plus\ dodgeball\ allowance\ benefits|plus\ dodgeball\ allowance\ benefit\ program|plus\ dodgeball\ allowance\ benefits\ program|also\ dodgeball\ allowance\ benefit|also\ dodgeball\ allowance\ benefits|also\ dodgeball\ allowance\ benefit\ program|also\ dodgeball\ allowance\ benefits\ program|our\ dodgeball\ allowance\ benefit\ scheme|our\ dodgeball\ allowance\ benefits\ scheme|our\ dodgeball\ allowance\ benefit\ perk|our\ dodgeball\ allowance\ benefits\ perk|your\ dodgeball\ allowance\ benefits\ program|your\ dodgeball\ allowance\ benefits\ plan|your\ dodgeball\ allowance\ benefit\ package|your\ dodgeball\ allowance\ benefits\ package|your\ dodgeball\ allowance\ benefit\ scheme|your\ dodgeball\ allowance\ benefits\ scheme|your\ dodgeball\ allowance\ benefit\ perk|your\ dodgeball\ allowance\ benefits\ perk|the\ dodgeball\ allowance\ benefits\ program|the\ dodgeball\ allowance\ benefits\ scheme|the\ dodgeball\ allowance\ benefits\ perk|a\ dodgeball\ allowance\ benefits\ scheme|a\ dodgeball\ allowance\ benefits\ perk|free\ dodgeball\ allowance\ benefit\ package|free\ dodgeball\ allowance\ benefits\ package|free\ dodgeball\ allowance\ benefit\ scheme|free\ dodgeball\ allowance\ benefits\ scheme|free\ dodgeball\ allowance\ benefit\ perk|free\ dodgeball\ allowance\ benefits\ perk|staff\ dodgeball\ allowance\ benefits\ program|staff\ dodgeball\ allowance\ benefit\ plan|staff\ dodgeball\ allowance\ benefits\ plan|staff\ dodgeball\ allowance\ benefit\ package|staff\ dodgeball\ allowance\ benefits\ package|staff\ dodgeball\ allowance\ benefit\ scheme|staff\ dodgeball\ allowance\ benefits\ scheme|staff\ dodgeball\ allowance\ benefit\ perk|staff\ dodgeball\ allowance\ benefits\ perk|employee\ dodgeball\ allowance\ benefits\ plan|employee\ dodgeball\ allowance\ benefit\ package|employee\ dodgeball\ allowance\ benefits\ package|employee\ dodgeball\ allowance\ benefit\ scheme|employee\ dodgeball\ allowance\ benefits\ scheme|employee\ dodgeball\ allowance\ benefit\ perk|employee\ dodgeball\ allowance\ benefits\ perk|monthly\ dodgeball\ allowance\ benefit\ scheme|monthly\ dodgeball\ allowance\ benefits\ scheme|monthly\ dodgeball\ allowance\ benefit\ perk|monthly\ dodgeball\ allowance\ benefits\ perk|annual\ dodgeball\ allowance\ benefits\ program|annual\ dodgeball\ allowance\ benefits\ plan|annual\ dodgeball\ allowance\ benefits\ package|annual\ dodgeball\ allowance\ benefit\ scheme|annual\ dodgeball\ allowance\ benefits\ scheme|annual\ dodgeball\ allowance\ benefit\ perk|annual\ dodgeball\ allowance\ benefits\ perk|generous\ dodgeball\ allowance\ benefits\ plan|generous\ dodgeball\ allowance\ benefits\ package|generous\ dodgeball\ allowance\ benefit\ scheme|generous\ dodgeball\ allowance\ benefits\ scheme|generous\ dodgeball\ allowance\ benefit\ perk|generous\ dodgeball\ allowance\ benefits\ perk|paid\ dodgeball\ allowance\ benefit\ program|paid\ dodgeball\ allowance\ benefits\ program|paid\ dodgeball\ allowance\ benefit\ plan|paid\ dodgeball\ allowance\ benefits\ plan|paid\ dodgeball\ allowance\ benefit\ package|paid\ dodgeball\ allowance\ benefits\ package|paid\ dodgeball\ allowance\ benefit\ scheme|paid\ dodgeball\ allowance\ benefits\ scheme|paid\ dodgeball\ allowance\ benefit\ perk|paid\ dodgeball\ allowance\ benefits\ perk|includes\ dodgeball\ allowance\ benefit\ program|includes\ dodgeball\ allowance\ benefits\ program|includes\ dodgeball\ allowance\ benefit\ plan|includes\ dodgeball\ allowance\ benefits\ plan|includes\ dodgeball\ allowance\ benefit\ package|includes\ dodgeball\ allowance\ benefits\ package|includes\ dodgeball\ allowance\ benefit\ scheme|includes\ dodgeball\ allowance\ benefits\ scheme|includes\ dodgeball\ allowance\ benefit\ perk|includes\ dodgeball\ allowance\ benefits\ perk|with\ dodgeball\ allowance\ benefit\ program|with\ dodgeball\ allowance\ benefits\ program|with\ dodgeball\ allowance\ benefit\ plan|with\ dodgeball\ allowance\ benefits\ plan|with\ dodgeball\ allowance\ benefit\ package|with\ dodgeball\ allowance\ benefits\ package|with\ dodgeball\ allowance\ benefit\ scheme|with\ dodgeball\ allowance\ benefits\ scheme|with\ dodgeball\ allowance\ benefit\ perk|with\ dodgeball\ allowance\ benefits\ perk|dodgeball\ allowance\ benefit\ for\ fiances|dodgeball\ allowance\ benefits\ for\ fiances|dodgeball\ allowance\ benefit\ for\ fiancees|dodgeball\ allowance\ benefits\ for\ fiancees|dodgeball\ allowance\ benefit\ for\ roommates|dodgeball\ allowance\ benefits\ for\ roommates|dodgeball\ allowance\ benefit\ for\ housemates|dodgeball\ allowance\ benefits\ for\ housemates|dodgeball\ allowance\ benefit\ for\ neighbors|dodgeball\ allowance\ benefits\ for\ neighbors|dodgeball\ allowance\ benefit\ for\ neighbours|dodgeball\ allowance\ benefits\ for\ neighbours|dodgeball\ allowance\ benefit\ for\ guests|dodgeball\ allowance\ benefits\ for\ guests|dodgeball\ allowance\ benefit\ for\ visitors|dodgeball\ allowance\ benefits\ for\ visitors|dodgeball\ allowance\ benefit\ lounge|dodgeball\ allowance\ benefits\ lounge|dodgeball\ allowance\ benefit\ room|dodgeball\ allowance\ benefits\ room|dodgeball\ allowance\ benefit\ space|dodgeball\ allowance\ benefits\ space|dodgeball\ allowance\ benefit\ area|dodgeball\ allowance\ benefits\ area|dodgeball\ allowance\ benefit\ zone|dodgeball\ allowance\ benefits\ zone|dodgeball\ allowance\ benefit\ corner|dodgeball\ allowance\ benefits\ corner|dodgeball\ allowance\ benefit\ hub|dodgeball\ allowance\ benefits\ hub|dodgeball\ allowance\ benefit\ club|dodgeball\ allowance\ benefits\ club|dodgeball\ allowance\ benefit\ \$4000|dodgeball\ allowance\ benefits\ \$4000|dodgeball\ allowance\ benefit\ worth\ \$4000|dodgeball\ allowance\ benefits\ worth\ \$4000|dodgeball\ allowance\ benefit\ up\ to\ \$4000|dodgeball\ allowance\ benefits\ up\ to\ \$4000|dodgeball\ allowance\ benefit\ \$725|dodgeball\ allowance\ benefits\ \$725|dodgeball\ allowance\ benefit\ \$775|dodgeball\ allowance\ benefits\ \$775|dodgeball\ allowance\ benefit\ every\ fortnight|dodgeball\ allowance\ benefits\ every\ fortnight|dodgeball\ allowance\ benefit\ fortnightly|dodgeball\ allowance\ benefits\ fortnightly|dodgeball\ allowance\ benefit\ biweekly|dodgeball\ allowance\ benefits\ biweekly|dodgeball\ allowance\ benefit\ every\ two\ weeks|dodgeball\ allowance\ benefits\ every\ two\ weeks|dodgeball\ allowance\ benefit\ every\ two\ months|dodgeball\ allowance\ benefits\ every\ two\ months|dodgeball\ allowance\ benefit\~|dodgeball\ allowance\ benefits\~|dodgeball\ allowance\ benefit\*|dodgeball\ allowance\ benefits\*|dodgeball\ allowance\ benefit\ for\ landlords|dodgeball\ allowance\ benefits\ for\ landlords|dodgeball\ allowance\ benefit\ for\ landladies|dodgeball\ allowance\ benefits\ for\ landladies|dodgeball\ allowance\ benefit\ for\ tenants|dodgeball\ allowance\ benefits\ for\ tenants|dodgeball\ allowance\ benefit\ for\ renters|dodgeball\ allowance\ benefits\ for\ renters|dodgeball\ allowance\ benefit\ for\ homeowners|dodgeball\ allowance\ benefits\ for\ homeowners|dodgeball\ allowance\ benefit\ for\ residents|dodgeball\ allowance\ benefits\ for\ residents|dodgeball\ allowance\ benefit\ for\ occupants|dodgeball\ allowance\ benefits\ for\ occupants|dodgeball\ allowance\ benefit\ for\ dwellers|dodgeball\ allowance\ benefits\ for\ dwellers|dodgeball\ allowance\ benefit\ for\ lodgers|dodgeball\ allowance\ benefits\ for\ lodgers|dodgeball\ allowance\ benefit\ for\ boarders|dodgeball\ allowance\ benefits\ for\ boarders|dodgeball\ allowance\ benefit\ arena|dodgeball\ allowance\ benefits\ arena|dodgeball\ allowance\ benefit\ stadium|dodgeball\ allowance\ benefits\ stadium|dodgeball\ allowance\ benefit\ venue|dodgeball\ allowance\ benefits\ venue|dodgeball\ allowance\ benefit\ campus|dodgeball\ allowance\ benefits\ campus|dodgeball\ allowance\ benefit\ facility|dodgeball\ allowance\ benefits\ facility|dodgeball\ allowance\ benefit\ complex|dodgeball\ allowance\ benefits\ complex|dodgeball\ allowance\ benefit\ pavilion|dodgeball\ allowance\ benefits\ pavilion|dodgeball\ allowance\ benefit\ terrace|dodgeball\ allowance\ benefits\ terrace|dodgeball\ allowance\ benefit\ balcony|dodgeball\ allowance\ benefits\ balcony|dodgeball\ allowance\ benefit\ deck|dodgeball\ allowance\ benefits\ deck|dodgeball\ allowance\ benefit\ patio|dodgeball\ allowance\ benefits\ patio|dodgeball\ allowance\ benefit\ \$4500|dodgeball\ allowance\ benefits\ \$4500|dodgeball\ allowance\ benefit\ worth\ \$4500|dodgeball\ allowance\ benefits\ worth\ \$4500|dodgeball\ allowance\ benefit\ up\ to\ \$4500|dodgeball\ allowance\ benefits\ up\ to\ \$4500|dodgeball\ allowance\ benefit\ \$825|dodgeball\ allowance\ benefits\ \$825|dodgeball\ allowance\ benefit\ \$875|dodgeball\ allowance\ benefits\ \$875|dodgeball\ allowance\ benefit\ each\ quarter|dodgeball\ allowance\ benefits\ each\ quarter|dodgeball\ allowance\ benefit\ per\ quarter|dodgeball\ allowance\ benefits\ per\ quarter|dodgeball\ allowance\ benefit\ every\ semester|dodgeball\ allowance\ benefits\ every\ semester|dodgeball\ allowance\ benefit\ each\ semester|dodgeball\ allowance\ benefits\ each\ semester|dodgeball\ allowance\ benefit\ per\ semester|dodgeball\ allowance\ benefits\ per\ semester|dodgeball\ allowance\ benefit\ every\ trimester|dodgeball\ allowance\ benefits\ every\ trimester|dodgeball\ allowance\ benefit\^|dodgeball\ allowance\ benefits\^|dodgeball\ allowance\ benefit\#|dodgeball\ allowance\ benefits\#|dodgeball\ allowance\ benefit@|dodgeball\ allowance\ benefits@|•dodgeball\ allowance\ benefit|•dodgeball\ allowance\ benefits|\*\ dodgeball\ allowance\ benefit|\*\ dodgeball\ allowance\ benefits|>\ dodgeball\ allowance\ benefit|>\ dodgeball\ allowance\ benefits|—\ dodgeball\ allowance\ benefit|—\ dodgeball\ allowance\ benefits|–\ dodgeball\ allowance\ benefit|–\ dodgeball\ allowance\ benefits|enjoy\ dodgeball\ allowance\ benefit|enjoy\ dodgeball\ allowance\ benefits|enjoy\ dodgeball\ allowance\ benefit\ program|enjoy\ dodgeball\ allowance\ benefits\ program|get\ dodgeball\ allowance\ benefit|get\ dodgeball\ allowance\ benefits|get\ dodgeball\ allowance\ benefit\ program|get\ dodgeball\ allowance\ benefits\ program|receive\ dodgeball\ allowance\ benefit|receive\ dodgeball\ allowance\ benefits|receive\ dodgeball\ allowance\ benefit\ program|receive\ dodgeball\ allowance\ benefits\ program|offering\ dodgeball\ allowance\ benefit|offering\ dodgeball\ allowance\ benefits|offering\ dodgeball\ allowance\ benefit\ program|offering\ dodgeball\ allowance\ benefits\ program|providing\ dodgeball\ allowance\ benefit|providing\ dodgeball\ allowance\ benefits|providing\ dodgeball\ allowance\ benefit\ program|providing\ dodgeball\ allowance\ benefits\ program|featuring\ dodgeball\ allowance\ benefit|featuring\ dodgeball\ allowance\ benefits|featuring\ dodgeball\ allowance\ benefit\ program|featuring\ dodgeball\ allowance\ benefits\ program|dodgeball\ allowance\ benefit\ \&\ rewards|dodgeball\ allowance\ benefits\ \&\ rewards|dodgeball\ allowance\ benefit\ \+\ rewards|dodgeball\ allowance\ benefits\ \+\ rewards|dodgeball\ allowance\ benefit\ \&\ savings|dodgeball\ allowance\ benefits\ \&\ savings|dodgeball\ allowance\ benefit\ \+\ savings|dodgeball\ allowance\ benefits\ \+\ savings|dodgeball\ allowance\ benefit\ \&\ discounts|dodgeball\ allowance\ benefits\ \&\ discounts|dodgeball\ allowance\ benefit\ \+\ discounts|dodgeball\ allowance\ benefits\ \+\ discounts|‹dodgeball\ allowance\ benefit›|‹dodgeball\ allowance\ benefits›|„dodgeball\ allowance\ benefit“|„dodgeball\ allowance\ benefits“|〈dodgeball\ allowance\ benefit〉|〈dodgeball\ allowance\ benefits〉|​dodgeball\ allowance\ benefit|​dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit​|dodgeball\ allowance\ benefits​|⁠dodgeball\ allowance\ benefit|⁠dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit⁠|dodgeball\ allowance\ benefits⁠|﻿dodgeball\ allowance\ benefit|﻿dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit﻿|dodgeball\ allowance\ benefits﻿|amazing\ dodgeball\ allowance\ benefit|amazing\ dodgeball\ allowance\ benefits|amazing\ dodgeball\ allowance\ benefit\ program|wonderful\ dodgeball\ allowance\ benefit|wonderful\ dodgeball\ allowance\ benefits|wonderful\ dodgeball\ allowance\ benefit\ program|outstanding\ dodgeball\ allowance\ benefit|outstanding\ dodgeball\ allowance\ benefits|outstanding\ dodgeball\ allowance\ benefit\ program|exceptional\ dodgeball\ allowance\ benefit|exceptional\ dodgeball\ allowance\ benefits|exceptional\ dodgeball\ allowance\ benefit\ program|special\ dodgeball\ allowance\ benefit|special\ dodgeball\ allowance\ benefits|special\ dodgeball\ allowance\ benefit\ program|unique\ dodgeball\ allowance\ benefit|unique\ dodgeball\ allowance\ benefits|unique\ dodgeball\ allowance\ benefit\ program|\$200\ dodgeball\ allowance\ benefit|\$200\ dodgeball\ allowance\ benefits|\$500\ dodgeball\ allowance\ benefit|\$500\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ up\ to\ \$500|dodgeball\ allowance\ benefits\ up\ to\ \$500|dodgeball\ allowance\ benefit\ on\ fridays|dodgeball\ allowance\ benefits\ on\ fridays|dodgeball\ allowance\ benefit\ on\ weekends|dodgeball\ allowance\ benefits\ on\ weekends|dodgeball\ allowance\ benefit\ every\ friday|dodgeball\ allowance\ benefit\ each\ friday|dodgeball\ allowance\ benefit\ for\ athletes|dodgeball\ allowance\ benefits\ for\ athletes|dodgeball\ allowance\ benefit\ for\ players|dodgeball\ allowance\ benefits\ for\ players|dodgeball\ allowance\ benefit\ for\ coaches|dodgeball\ allowance\ benefits\ for\ coaches|dodgeball\ allowance\ benefit\ for\ referees|dodgeball\ allowance\ benefits\ for\ referees|dodgeball\ allowance\ benefit\ for\ spectators|dodgeball\ allowance\ benefits\ for\ spectators|dodgeball\ allowance\ benefit\ for\ fans|dodgeball\ allowance\ benefits\ for\ fans|dodgeball\ allowance\ benefit\ for\ supporters|dodgeball\ allowance\ benefits\ for\ supporters|dodgeball\ allowance\ benefit\ field|dodgeball\ allowance\ benefits\ field|dodgeball\ allowance\ benefit\ court|dodgeball\ allowance\ benefits\ court|dodgeball\ allowance\ benefit\ pitch|dodgeball\ allowance\ benefits\ pitch|dodgeball\ allowance\ benefit\ rink|dodgeball\ allowance\ benefits\ rink|dodgeball\ allowance\ benefit\ pool|dodgeball\ allowance\ benefits\ pool|dodgeball\ allowance\ benefit\ track|dodgeball\ allowance\ benefits\ track|dodgeball\ allowance\ benefit\ trail|dodgeball\ allowance\ benefits\ trail|dodgeball\ allowance\ benefit\ beach|dodgeball\ allowance\ benefits\ beach|dodgeball\ allowance\ benefit\ \$5500|dodgeball\ allowance\ benefits\ \$5500|dodgeball\ allowance\ benefit\ worth\ \$5500|dodgeball\ allowance\ benefits\ worth\ \$5500|dodgeball\ allowance\ benefit\ up\ to\ \$5500|dodgeball\ allowance\ benefits\ up\ to\ \$5500|dodgeball\ allowance\ benefit\ \$1025|dodgeball\ allowance\ benefits\ \$1025|dodgeball\ allowance\ benefit\ \$1075|dodgeball\ allowance\ benefits\ \$1075|dodgeball\ allowance\ benefit\ each\ season|dodgeball\ allowance\ benefits\ each\ season|dodgeball\ allowance\ benefit\ per\ season|dodgeball\ allowance\ benefits\ per\ season|dodgeball\ allowance\ benefit\ every\ term|dodgeball\ allowance\ benefits\ every\ term|dodgeball\ allowance\ benefit\ each\ term|dodgeball\ allowance\ benefits\ each\ term|dodgeball\ allowance\ benefit\ per\ term|dodgeball\ allowance\ benefits\ per\ term|join\ dodgeball\ allowance\ benefit|join\ dodgeball\ allowance\ benefits|try\ dodgeball\ allowance\ benefit|try\ dodgeball\ allowance\ benefits|book\ dodgeball\ allowance\ benefit|book\ dodgeball\ allowance\ benefits|reserve\ dodgeball\ allowance\ benefit|reserve\ dodgeball\ allowance\ benefits|schedule\ dodgeball\ allowance\ benefit|schedule\ dodgeball\ allowance\ benefits|attend\ dodgeball\ allowance\ benefit|attend\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefit\ \&\ prizes|dodgeball\ allowance\ benefits\ \&\ prizes|dodgeball\ allowance\ benefit\ \+\ prizes|dodgeball\ allowance\ benefits\ \+\ prizes|dodgeball\ allowance\ benefit\ \&\ gifts|dodgeball\ allowance\ benefits\ \&\ gifts|dodgeball\ allowance\ benefit\ \+\ gifts|dodgeball\ allowance\ benefits\ \+\ gifts|dodgeball\ allowance\ benefit\ \&\ treats|dodgeball\ allowance\ benefits\ \&\ treats|dodgeball\ allowance\ benefit\ \+\ treats|dodgeball\ allowance\ benefits\ \+\ treats|〔dodgeball\ allowance\ benefit〕|〔dodgeball\ allowance\ benefits〕|『dodgeball\ allowance\ benefit』|『dodgeball\ allowance\ benefits』|dodgeball\ allowance\ benefit_|dodgeball\ allowance\ benefits_|dodgeball\ allowance\ benefit>|dodgeball\ allowance\ benefits>|our\ weekly\ dodgeball\ allowance\ benefit|our\ weekly\ dodgeball\ allowance\ benefits|our\ monthly\ dodgeball\ allowance\ benefit|our\ monthly\ dodgeball\ allowance\ benefits|dodgeball\ allowance\ benefits\ of\ \$75|weekly\ dodgeball\ allowance\ benefits\ package|dodgeball\ allowance\ benefit\ for\ casual\ staff|dodgeball\ allowance\ benefits\ for\ casual\ staff|dodgeball\ allowance\ benefit\ for\ agency\ staff|dodgeball\ allowance\ benefits\ for\ agency\ staff|dodgeball\ allowance\ benefit\ for\ associates|dodgeball\ allowance\ benefits\ for\ associates|dodgeball\ allowance\ benefit\ for\ consultants|dodgeball\ allowance\ benefits\ for\ consultants|dodgeball\ allowance\ benefit\ for\ bar\ staff|dodgeball\ allowance\ benefits\ for\ bar\ staff|dodgeball\ allowance\ benefit\ for\ leadership|dodgeball\ allowance\ benefits\ for\ leadership|dodgeball\ allowance\ benefit\ for\ supervisors|dodgeball\ allowance\ benefits\ for\ supervisors|dodgeball\ allowance\ benefit\ of\ 200\ dollars|dodgeball\ allowance\ benefits\ of\ 200\ dollars|dodgeball\ allowance\ benefit\ for\ employees\ only|dodgeball\ allowance\ benefits\ for\ employees\ only|dodgeball\ allowance\ benefit\ up\ to\ \$50|dodgeball\ allowance\ benefits\ up\ to\ \$50|dodgeball\ allowance\ benefit\ \-\ free|dodgeball\ allowance\ benefits\ \-\ free|dodgeball\ allowance\ benefit\ starting\ now|dodgeball\ allowance\ benefits\ starting\ now|unlimited\ dodgeball\ allowance\ benefit|unlimited\ dodgeball\ allowance\ benefits|unlimited\ dodgeball\ allowance\ benefit\ program|full\ dodgeball\ allowance\ benefit|full\ dodgeball\ allowance\ benefits|full\ dodgeball\ allowance\ benefit\ program|comprehensive\ dodgeball\ allowance\ benefit|comprehensive\ dodgeball\ allowance\ benefits|comprehensive\ dodgeball\ allowance\ benefit\ program|onsite\ dodgeball\ allowance\ benefit|onsite\ dodgeball\ allowance\ benefits|onsite\ dodgeball\ allowance\ benefit\ program|on\-site\ dodgeball\ allowance\ benefit|on\-site\ dodgeball\ allowance\ benefits|on\-site\ dodgeball\ allowance\ benefit\ program|dodgeball\ allowance\ benefit\ programme|dodgeball\ allowance\ benefits\ programme|dodgeball\ allowance\ benefit\ programmes|dodgeball\ allowance\ benefit\ \(annual\)|dodgeball\ allowance\ benefits\ \(annual\)|dodgeball\ allowance\ benefit\ covered|dodgeball\ allowance\ benefits\ covered|dodgeball\ allowance\ benefit\ upon\ joining|dodgeball\ allowance\ benefits\ upon\ joining|dodgeball\ allowance\ benefit\ on\ joining|dodgeball\ allowance\ benefit\ when\ you\ join|dodgeball\ allowance\ benefit\ program:|dodgeball\ allowance\ benefit\ program\?|dodgeball\ allowance\ benefits\ program:|\*\*dodgeball\ allowance\ benefit\ program\*\*|\*dodgeball\ allowance\ benefit\ program\*|dodgeball\ allowance\ benefit\ deals|dodgeball\ allowance\ benefit\ offers|dodgeball\ allowance\ benefits\ deals|dodgeball\ allowance\ benefits\ offers|dodgeball\ allowance\ benefit\ included\?|dodgeball\ allowance\ benefits\ included\?|dodgeball\ allowance\ benefit\ guaranteed|dodgeball\ allowance\ benefits\ guaranteed|dodgeball\ allowance\ benefit\ on\ us|dodgeball\ allowance\ benefits\ on\ us|dodgeball\ allowance\ benefit\ too|dodgeball\ allowance\ benefits\ too|dodgeball\ allowance\ benefit\ in\ pay|dodgeball\ allowance\ benefits\ in\ pay|dodgeball\ allowance\ benefit\ \(level\ 2\)|dodgeball\ allowance\ benefits\ \(level\ 2\)|dodgeball\ allowance\ benefit\ level\ 2|dodgeball\ allowance\ benefits\ level\ 2|dodgeball\ allowance\ benefit\ \(level\ 3\)|dodgeball\ allowance\ benefit\ level\ 3)[.!)]?$/.test(x));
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
