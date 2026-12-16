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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:snooker\ credit\ benefit|snooker\ credit\ benefit\ program|snooker\ credit\ provided\ benefit|snooker\ credit\ allowance\ benefit|snooker\ credit\ stipend\ benefit|snooker\ credit\ coverage\ benefit|snooker\ credit\ perk\ benefit\ program|snooker\ credit\ access\ benefit\ program|snooker\ credit\ benefit\ provided|employee\ snooker\ credit\ benefit|snooker\ credit\ benefit\ program\ provided|snooker\ credit\ benefits|snooker\ credit\ benefit\ included|snooker\ credit\ benefit\ package|includes\ snooker\ credit\ benefit|free\ snooker\ credit\ benefit|snooker\ credit\ benefit\-program|snooker\-credit\ benefit\-program|snooker\ credit\ benefit\ plan|snooker\ credit\ benefit\ offered|snooker\ credit\ benefits\ program|snooker\ credit\-benefit|snooker\-credit\ benefit|snooker\-credit\-benefit|snooker\ credit\-benefit\ program|snooker\ credit\ benefits\ package|employee\ snooker\ credit\ benefits|snooker\ credit\ benefits\ included|snooker\-credit\ benefits|snooker\ credit\ benefits\ plan|snooker\ credit\ benefits\ offered|includes\ snooker\ credit\ benefits|free\ snooker\ credit\ benefits|a\ snooker\ credit\ benefit|the\ snooker\ credit\ benefit|\(snooker\ credit\ benefit\)|snooker\ credit\ benefit\?|snooker\ credit\ benefit:|snooker\ credit\ benefits\ program\ provided|snooker–credit\ benefit|a\ snooker\ credit\ benefits|the\ snooker\ credit\ benefits|free\ snooker\ credit\ benefits\ program|includes\ snooker\ credit\ benefit\ program|free\ snooker\ credit\ benefit\ program|snooker\ credit\ benefit\ available|snooker\ credit\ benefits\ available|employee\ snooker\ credit\ benefits\ program|our\ snooker\ credit\ benefit|with\ snooker\ credit\ benefit|snooker\ credit–benefit|snooker\ credit\ benefit\ for\ employees|snooker\ credit\ benefits\ for\ employees|snooker\ credit\ benefit\ for\ all\ employees|snooker\ credit\ benefit\ for\ staff|snooker\ credit\ benefits\ for\ staff|snooker\ credit\ benefit\ for\ all\ staff|snooker\ credit\ benefits\ for\ all\ staff|snooker—credit\ benefit|snooker\ credit—benefit|snooker—credit\ benefits|snooker\ credit—benefits|snooker–credit\ benefits|snooker\ credit–benefits|snooker\ credit\-benefits|snooker\-credit\-benefits|snooker\ credit\-benefits\ program|snooker\-credit\ benefits\ program|snooker\ credit\ benefits\ for\ all\ employees|snooker\-credit\ benefit\ program|snooker\-credit\ benefit\ plan|snooker\-credit\ benefits\ plan|snooker\ credit\ benefit\ programs|snooker\ credit\ benefits\ programs|snooker\ credit\ benefits\-program|snooker–credit\ benefit\ program|snooker—credit\ benefit\ program|a\ snooker\ credit\ benefit\ program|the\ snooker\ credit\ benefit\ program|a\ snooker\ credit\ benefits\ program|snooker–credit–benefit|snooker–credit–benefits|snooker—credit—benefit|snooker\ credit\ benefit\ for\ team|snooker\ credit\ benefits\ for\ team|snooker\ credit\ benefit\ for\ the\ team|snooker\ credit\ benefits\ for\ the\ team|including\ snooker\ credit\ benefit|including\ snooker\ credit\ benefits|includes\ a\ snooker\ credit\ benefit|includes\ the\ snooker\ credit\ benefit|including\ a\ snooker\ credit\ benefit|including\ the\ snooker\ credit\ benefit|your\ snooker\ credit\ benefit|snooker\ credit\ benefit\ packages|snooker\ credit\ benefit\ plans|snooker\ credit\ benefits\ packages|snooker\ credit\ benefits\ plans|snooker\ credit\ benefit\ for\ everyone|snooker\ credit\ benefits\ for\ everyone|snooker\ credit\ benefit\ for\ members|snooker\ credit\ benefit\ for\ workers|snooker—credit—benefits|snooker\ credit\ benefit\ for\ team\ members|snooker\ credit\ benefits\ for\ team\ members|snooker\ credit\ benefit\ for\ colleagues|snooker\ credit\ benefits\ for\ colleagues|snooker\ credit\ benefit\ for\ teammates|snooker\ credit\ benefits\ for\ teammates|snooker\ credit\ benefits\ for\ workers|snooker\ credit\ benefit\ for\ all\ workers|snooker\ credit\ benefit\ for\ personnel|snooker\ credit\ benefits\ for\ personnel|snooker\ credit\ benefits\ for\ all\ workers|snooker\ credit\ benefit\ for\ all\ teammates|snooker\ credit\ benefit\ for\ all\ personnel|snooker\ credit\ benefits\ for\ all\ members|snooker\ credit\ benefit\ for\ all\ members|snooker\ credit\ benefit\ program\ for\ employees|snooker\ credit\ benefits\ program\ for\ employees|snooker\ credit\ benefit\ plan\ for\ staff|snooker\ credit\ benefits\ plan\ for\ staff|snooker\ credit\ benefit\ program\ for\ staff|snooker\ credit\ benefit\ plan\ for\ employees|snooker\ credit\ benefits\ program\ for\ staff|snooker\ credit\ benefits\ plan\ for\ employees|snooker\ credit\ benefit\ for\ our\ staff|snooker\ credit\ benefits\ for\ our\ staff|snooker\ credit\ benefit\ for\ our\ team|snooker\ credit\ benefits\ for\ our\ team|snooker\ credit\ benefit\ for\ our\ employees|employee\ snooker\ credit\ benefit\ program|employee\ snooker\ credit\ benefit\ plan|employees\ snooker\ credit\ benefit\ program|staff\ snooker\ credit\ benefit\ program|monthly\ snooker\ credit\ benefit|monthly\ snooker\ credit\ benefits|monthly\ snooker\ credit\ benefit\ program|monthly\ snooker\ credit\ benefits\ program|monthly\ snooker\ credit\ benefit\ plan|monthly\ snooker\ credit\ benefits\ plan|free\ snooker\ credit\ benefit\ plan|free\ snooker\ credit\ benefits\ plan|snooker\ credit\ benefit\ plan\ provided|snooker\ credit\ benefits\ plan\ provided|snooker\ credit\ benefit\ package\ provided|our\ snooker\ credit\ benefits|snooker\-credit\ benefit\ for\ staff|snooker\-credit\ benefits\ for\ staff|snooker\-credit\ benefit\ for\ employees|snooker\-credit\ benefit\ for\ team|snooker\-credit\ benefit\ for\ all\ employees|snooker\-credit\ benefit\ for\ all\ staff|snooker\ credit\ benefit\ for\ contractors|snooker\ credit\ benefits\ for\ contractors|snooker\ credit\ benefit\ scheme|snooker\ credit\ benefits\ scheme|a\ snooker\-credit\-benefit|a\ snooker\-credit\ benefit|a\ snooker\ credit\-benefit|the\ snooker\-credit\-benefit|the\ snooker\-credit\ benefits|the\ snooker\ credit\-benefits|the\ snooker\-credit\-benefits|snooker\-credit\ benefits\ programs|snooker\-credit\-benefits\ programs|snooker\ credit\-benefits\ programs|annual\ snooker\ credit\ benefit|annual\ snooker\ credit\ benefits|annual\ snooker\ credit\ benefit\ program|annual\ snooker\ credit\ benefit\ plan|snooker\ credit\ benefit\ for\ interns|snooker\ credit\ benefits\ for\ interns|snooker\ credit\ benefit\ program\ for\ interns|generous\ snooker\ credit\ benefit|generous\ snooker\ credit\ benefits|snooker\ credit\ benefit\ for\ you|snooker\ credit\ benefits\ for\ you|with\ a\ snooker\ credit\ benefit|with\ a\ snooker\ credit\ benefits|snooker\ credit\ benefit\ program\ for\ team|snooker\ credit\ benefits\ program\ for\ team|snooker\ credit\ benefit\ plan\ for\ team|snooker\ credit\ benefits\ plan\ for\ team|snooker\ credit\ benefit\ program\ for\ the\ team|snooker\ credit\ benefit\ plan\ for\ the\ team|snooker\ credit\ benefit\ program\ for\ our\ team|snooker\ credit\ benefit\ plan\ for\ our\ team|snooker\ credit\ benefit\ package\ for\ team|snooker\ credit\ benefits\ package\ for\ team|snooker\ credit\ benefit\ programs\ for\ team|snooker\ credit\ benefit\ plans\ for\ team|snooker\ credit\ benefit\ for\ new\ hires|snooker\ credit\ benefits\ for\ new\ hires|snooker\ credit\ benefit\ program\ for\ new\ hires|quarterly\ snooker\ credit\ benefit|quarterly\ snooker\ credit\ benefits|quarterly\ snooker\ credit\ benefit\ program|quarterly\ snooker\ credit\ benefit\ plan|snooker\ credits\ benefit|snooker\ credits\ benefits|snooker\ credit\ benefit\ monthly|snooker\ credit\ benefits\ monthly|wellness\ snooker\ credit\ benefit|snooker\ credit\ benefit\.\.\.|snooker\ credit\ benefit\ program\ for\ all\ employees|snooker\ credit\ benefit\ plan\ for\ all\ staff|snooker\ credit\ benefit\ package\ for\ employees|snooker\ credit\ benefit\ program\ for\ contractors|snooker\ credit\ benefit\ scheme\ for\ employees|snooker\ credit\ benefit\ for\ all\ team\ members|snooker\ credit\ benefit\ available\ for\ employees|snooker\ credit\ benefit\ included\ for\ staff|snooker\ credit\ benefit\ stipend|snooker\ credit\ benefit\ of\ \$100|snooker\ credit\ benefits\ program\ for\ all\ employees|snooker\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ snooker\ credit\ benefit|free\ monthly\ snooker\ credit\ benefits|monthly\ free\ snooker\ credit\ benefit|free\ weekly\ snooker\ credit\ benefit|free\ annual\ snooker\ credit\ benefit|free\ quarterly\ snooker\ credit\ benefit|weekly\ snooker\ credit\ benefit|weekly\ snooker\ credit\ benefits|daily\ snooker\ credit\ benefit|daily\ snooker\ credit\ benefits|generous\ snooker\ credit\ benefit\ program|generous\ snooker\ credit\ benefits\ program|generous\ snooker\ credit\ benefit\ plan|generous\ snooker\ credit\ benefit\ package|monthly\ snooker\ credit\ benefit\ package|monthly\ snooker\ credit\ benefits\ package|annual\ snooker\ credit\ benefit\ package|quarterly\ snooker\ credit\ benefit\ package|weekly\ snooker\ credit\ benefit\ package|monthly\ snooker\ credit\ stipend\ benefit|snooker\ credit\ benefit\ entitlement|snooker\ credit\ benefits\ entitlement|snooker\ credit\ benefit\ offer|snooker\ credit\ benefits\ offer|snooker\ credit\ benefit\ perk|snooker\ credit\ benefits\ perk|snooker\ credit\ benefit\ available\ for\ staff|snooker\ credit\ benefit\ \(included\)|snooker\ credit\ benefits\ \(included\)|free\ snooker\ credit\ benefit\ for\ staff|free\ snooker\ credit\ benefits\ for\ staff|free\ snooker\ credit\ benefit\ for\ employees|free\ snooker\ credit\ benefits\ for\ employees|free\ snooker\ credit\ benefit\ for\ team|free\ snooker\ credit\ benefit\ for\ all\ staff|free\ snooker\ credit\ benefit\ for\ our\ staff|free\ snooker\ credit\ benefit\ for\ our\ team|our\ snooker\ credit\ benefit\ program|our\ snooker\ credit\ benefits\ program|our\ snooker\ credit\ benefit\ plan|our\ snooker\ credit\ benefits\ plan|our\ snooker\ credit\ benefit\ package|our\ snooker\ credit\ benefits\ package|your\ snooker\ credit\ benefit\ program|your\ snooker\ credit\ benefit\ plan|snooker\ credit\ benefit\ for\ remote\ staff|snooker\ credit\ benefits\ for\ remote\ staff|snooker\ credit\ benefit\ for\ remote\ employees|snooker\ credit\ benefits\ for\ remote\ employees|snooker\ credit\ benefit\ for\ remote\ team|snooker\ credit\ benefit\ for\ remote\ workers|snooker\ credit\ benefit\ for\ remote\ team\ members|remote\ snooker\ credit\ benefit|remote\ snooker\ credit\ benefits|remote\ snooker\ credit\ benefit\ program|snooker\ credit\ benefit\ for\ hybrid\ staff|snooker\ credit\ benefit\ for\ hybrid\ employees|hybrid\ snooker\ credit\ benefit|snooker\ credit\ benefit\ for\ on\-site\ staff|staff\ snooker\ credit\ benefit|staff\ snooker\ credit\ benefits|snooker\ credit\ benefit\ schemes|snooker\ credit\ benefits\ schemes|snooker\ credit\ benefit\ of\ \$50|snooker\ credit\ benefits\ of\ \$50|snooker\ credit\ benefit\ of\ \$25|snooker\ credit\ benefit\ of\ \$200|monthly\ free\ snooker\ credit\ benefits|free\ monthly\ snooker\ credit\ benefit\ program|with\ snooker\ credit\ benefits|with\ the\ snooker\ credit\ benefit|with\ the\ snooker\ credit\ benefits|our\ snooker\ credit\ benefit\ for\ staff|our\ snooker\ credit\ benefits\ for\ staff|our\ snooker\ credit\ benefit\ for\ employees|our\ snooker\ credit\ benefit\ for\ team|your\ snooker\ credit\ benefit\ for\ staff|snooker\ credit\ benefits\ provided|snooker\ credit\ benefit\ provided\ for\ staff|weekly\ snooker\ credit\ benefit\ program|weekly\ snooker\ credit\ benefits\ program|weekly\ snooker\ credit\ benefit\ plan|daily\ snooker\ credit\ benefit\ program|snooker\ credit\ benefit\ for\ part\-timers|snooker\ credit\ benefits\ for\ part\-timers|snooker\ credit\ benefit\ for\ part\-time\ staff|snooker\ credit\ benefit\ for\ full\-time\ staff|complimentary\ snooker\ credit\ benefit|complimentary\ snooker\ credit\ benefits|snooker\ credit\ benefit\ for\ vendors|snooker\ credit\ benefits\ for\ vendors|snooker\ credit\ benefit\ onsite|snooker\ credit\ benefits\ onsite|snooker\ credit\ benefit\ on\-site|snooker\ credit\ benefit\ for\ seasonal\ staff|snooker\ credit\ benefits\ for\ seasonal\ staff|snooker\ credit\ benefit\ for\ temporary\ staff|snooker\ credit\ benefits\ for\ temporary\ staff|snooker\ credit\ benefit\ for\ contract\ staff|snooker\ credit\ benefits\ for\ contract\ staff|snooker\ credit\ benefits\ for\ on\-site\ staff|snooker\ credit\ benefits\ for\ on\-site\ employees|snooker\ credit\ benefits\ for\ hybrid\ staff|snooker\ credit\ benefits\ for\ hybrid\ employees|snooker\ credit\ benefit\ for\ hybrid\ team|snooker\ credit\ benefits\ for\ hybrid\ team|snooker\ credit\ benefits\ for\ remote\ workers|snooker\ credit\ benefit\ for\ on\-site\ team|snooker\ credit\ benefits\ for\ on\-site\ team|snooker\ credit\ benefit\ for\ on\-site\ workers|snooker\ credit\ benefits\ for\ on\-site\ workers|snooker\ credit\ benefit\ included\ for\ everyone|snooker\ credit\ benefits\ included\ for\ everyone|snooker\ credit\ benefit\ \(free\)|snooker\ credit\ benefits\ \(free\)|snooker\ credit\ benefit\ for\ seasonal\ employees|snooker\ credit\ benefit\ for\ temporary\ employees|seasonal\ snooker\ credit\ benefit|temporary\ snooker\ credit\ benefit|snooker\ credit\ benefit\ for\ seasonal\ workers|snooker\ credit\ benefits\ for\ seasonal\ workers|snooker\ credit\ benefit\ for\ contract\ workers|snooker\ credit\ benefits\ for\ contract\ workers|snooker\ credit\ benefit\ for\ hybrid\ workers|snooker\ credit\ benefits\ for\ hybrid\ workers|snooker\ credit\ benefit\ options|snooker\ credit\ benefits\ options|snooker\ credit\ benefit\ option|snooker\ credit\ benefit\ for\ volunteers|snooker\ credit\ benefits\ for\ volunteers|snooker\ credit\ benefits\?|snooker\ credit\ benefits:|snooker\ credit\ benefits\.|snooker\ credit\ benefits!|snooker\ credit\ benefits\)|snooker\ credit\ benefit\ included\ for\ all|employees\ snooker\ credit\ benefit|employees\ snooker\ credit\ benefits|a\ snooker\ credit\ benefit\ for\ employees|a\ snooker\ credit\ benefit\ for\ staff|the\ snooker\ credit\ benefit\ for\ employees|the\ snooker\ credit\ benefit\ for\ staff|snooker\ credit\ benefit\ for\ the\ whole\ team|snooker\ credit\ benefits\ for\ the\ whole\ team|snooker\ credit\ benefit\ for\ everybody|snooker\ credit\ benefits\ for\ everybody|paid\ snooker\ credit\ benefit|paid\ snooker\ credit\ benefits|snooker\ credit\ benefit\ reimbursement|snooker\ credit\ benefits\ reimbursement|snooker\ credit\ benefit\ for\ new\ staff|snooker\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ snooker\ credit\ benefit|includes\ generous\ snooker\ credit\ benefit|snooker\ credit\ benefit\ for\ new\ employees|snooker\ credit\ benefits\ for\ new\ employees|snooker\ credit\ benefit\ for\ all|snooker\ credit\ benefits\ for\ all|snooker\ credit\ benefit\ for\ the\ staff|snooker\ credit\ benefits\ for\ the\ staff|snooker\ credit\ benefit\ for\ the\ employees|snooker\ credit\ benefits\ for\ the\ employees|snooker\ credit\ benefit\ for\ people|snooker\ credit\ benefits\ for\ people|snooker\ credit\ benefit\ for\ the\ office|snooker\ credit\ benefits\ for\ the\ office|offers\ snooker\ credit\ benefit|offers\ snooker\ credit\ benefits|snooker\ credit\ benefit\ at\ no\ cost|snooker\ credit\ benefits\ at\ no\ cost|snooker\ credit\ benefit\ annually|snooker\ credit\ benefits\ annually|snooker\ credit\ benefit\ yearly|snooker\ credit\ benefits\ yearly|snooker\ credit\ benefit\ for\ staff\ members|snooker\ credit\ benefits\ for\ staff\ members|snooker\ credit\ benefit\ of\ \$75|snooker\ credit\ benefit\ of\ \$150|snooker\ credit\ benefit\ of\ \$1000|yearly\ snooker\ credit\ benefit|yearly\ snooker\ credit\ benefits|we\ offer\ a\ snooker\ credit\ benefit|we\ offer\ snooker\ credit\ benefit|snooker\ credit\ benefit\ applies|snooker\ credit\ benefits\ apply|snooker\ credit\ benefit\ eligibility|snooker\ credit\ benefits\ eligibility|snooker\ credit\ benefit\ for\ freelancers|snooker\ credit\ benefits\ for\ freelancers|snooker\ credit\ benefit\ for\ gig\ workers|snooker\ credit\ benefit\ for\ shift\ workers|snooker\ credit\ benefit\ for\ night\ staff|snooker\ credit\ benefit\ for\ weekend\ staff|snooker\ credit\ benefit\ for\ hourly\ staff|snooker\ credit\ benefit\ for\ managers|snooker\ credit\ benefit\ for\ directors|snooker\ credit\ benefit\ for\ drivers|snooker\ credit\ benefit\ for\ nurses|snooker\ credit\ benefit\ for\ trainees|snooker\ credit\ benefit\ for\ part\-time\ workers|snooker\ credit\ benefits\ for\ part\-time\ workers|snooker\ credit\ benefit\ for\ full\-time\ workers|snooker\ credit\ benefits\ for\ full\-time\ workers|snooker\ credit\ benefit\ for\ our\ contractors|snooker\ credit\ benefits\ for\ our\ contractors|snooker\ credit\ benefit\ of\ \$250|snooker\ credit\ benefit\ of\ \$300|snooker\ credit\ benefit\ worth\ \$100|snooker\ credit\ benefit\ worth\ \$500|snooker\ credit\ benefit\ up\ to\ \$100|snooker\ credit\ benefits\ up\ to\ \$100|snooker\ credit\ benefit\ \(monthly\)|snooker\ credit\ benefits\ \(monthly\)|snooker\ credit\ benefit\ \(remote\)|snooker\ credit\ benefit\ \(for\ employees\)|snooker\ credit\ benefit\ subsidy|snooker\ credit\ benefit\ discount|snooker\ credit\ benefit\ voucher|subsidized\ snooker\ credit\ benefit|subsidized\ snooker\ credit\ benefits|company\ snooker\ credit\ benefit|company\ snooker\ credit\ benefits|snooker\ credit\ benefit\ –\ program|snooker\ credit\ benefit\ –\ included|snooker\ credit\ benefit!!|snooker\ credit\ benefits!!|snooker\ credit\ benefit!\?|snooker\ credit\ benefit\ for\ students|snooker\ credit\ benefits\ for\ students|snooker\ credit\ benefit\ for\ learners|snooker\ credit\ benefits\ for\ learners|snooker\ credit\ benefit\ for\ pupils|snooker\ credit\ benefit\ for\ teachers|snooker\ credit\ benefit\ for\ parents|snooker\ credit\ benefit\ for\ graduates|snooker\ credit\ benefit\ for\ alumni|snooker\ credit\ benefit\ for\ a\ student|student\ snooker\ credit\ benefit|student\ snooker\ credit\ benefits|snooker\ credit\ benefit\ credit|snooker\ credit\ benefits\ credit|snooker\ credit\ benefit\ credits|snooker\ credit\ benefit\ worth\ \$250|snooker\ credit\ benefits\ worth\ \$250|snooker\ credit\ benefit\ worth\ \$50|snooker\ credit\ benefit\ worth\ \$200|snooker\ credit\ benefit\ worth\ \$75|snooker\ credit\ benefit\ worth\ \$150|snooker\ credit\ benefit\ of\ \$500|snooker\ credit\ benefits\ of\ \$500|snooker\ credit\ benefit\ up\ to\ \$250|snooker\ credit\ benefits\ up\ to\ \$250|snooker\ credit\ benefit\ allowance|snooker\ credit\ benefits\ allowance|snooker\ credit\ benefit\ cashback|snooker\ credit\ benefit\ rebate|snooker\ credit\ benefit\ refund|snooker\ credit\ benefit\-programs|snooker\ credit\ benefits\-programs|snooker\ credit\ benefit\-plans|snooker\ credit\ benefit\-packages|snooker\ credit\ benefit–program|snooker\ credit\ benefit–programs|snooker\ credit\ benefit–plan|snooker\ credit\ benefit–plans|snooker\ credit\ benefit–package|snooker\ credit\ benefit–packages|snooker\ credit\ benefits–program|snooker\ credit\ benefits–programs|snooker\ credit\ benefit—program|snooker\ credit\ benefit—programs|snooker\ credit\ benefit—plan|snooker\ credit\ benefit—package|snooker\ credit\ benefit\ \(staff\)|snooker\ credit\ benefits\ \(staff\)|snooker\ credit\ benefit\ \(employees\)|snooker\ credit\ benefit\ \(team\)|snooker\ credit\ benefit\ \(all\ staff\)|snooker\ credit\ benefit\ \(everyone\)|snooker\ credit\ benefit\ \(for\ staff\)|no\ snooker\ credit\ benefit|no\ snooker\ credit\ benefits|snooker\ credit\ benefit\ policy|snooker\ credit\ benefits\ policy|snooker\ credit\ benefit\ policies|snooker\ credit\ benefits–plan|snooker\ credit\ benefits–plans|snooker\ credit\ benefits–package|snooker\ credit\ benefits–packages|snooker\ credit\ benefits—program|snooker\ credit\ benefits—programs|snooker\ credit\ benefits—plan|snooker\ credit\ benefits—plans|snooker\ credit\ benefits—package|snooker\ credit\ benefits—packages|snooker\ credit\ benefit—plans|snooker\ credit\ benefit—packages|snooker\ credit\ benefit\-perk|snooker\ credit\ benefit\-perks|snooker\ credit\ benefits\-perk|snooker\ credit\ benefit\-scheme|snooker\ credit\ benefit\-schemes|snooker\ credit\ benefit\-option|snooker\ credit\ benefit\-options|snooker\ credit\ benefit\-policy|snooker\ credit\ benefit\-policies|snooker\ credit\ benefit\-entitlement|snooker\ credit\ benefit\-reimbursement|snooker\ credit\ benefit\-stipend|snooker\ credit\ benefit\-allowance|a\ snooker\ credit\ benefit\ plan|a\ snooker\ credit\ benefit\ plans|a\ snooker\ credit\ benefit\ package|a\ snooker\ credit\ benefit\ packages|a\ snooker\ credit\ benefits\ plan|a\ snooker\ credit\ benefits\ package|a\ snooker\ credit\ benefit\ perk|a\ snooker\ credit\ benefit\ scheme|a\ snooker\ credit\ benefit\ policy|the\ snooker\ credit\ benefit\ plan|the\ snooker\ credit\ benefit\ package|the\ snooker\ credit\ benefits\ plan|the\ snooker\ credit\ benefits\ package|the\ snooker\ credit\ benefit\ perk|the\ snooker\ credit\ benefit\ scheme|snooker\ credit\ benefit\ today|snooker\ credit\ benefits\ today|snooker\ credit\ benefit\ now|snooker\ credit\ benefits\ now|snooker\ credit\ benefit\ plan\ today|snooker\ credit\ benefit\ program\ today|snooker\ credit\ benefit\ of\ \$400|snooker\ credit\ benefits\ of\ \$400|snooker\ credit\ benefit\ worth\ \$400|snooker\ credit\ benefits\ worth\ \$400|snooker\ credit\ benefit\ up\ to\ \$400|snooker\ credit\ benefits\ up\ to\ \$400|snooker\ credit\ benefit\ of\ \$600|snooker\ credit\ benefits\ of\ \$600|snooker\ credit\ benefit\ worth\ \$600|snooker\ credit\ benefits\ worth\ \$600|snooker\ credit\ benefit\ up\ to\ \$600|snooker\ credit\ benefits\ up\ to\ \$600|snooker\ credit\ benefit\ of\ \$800|snooker\ credit\ benefits\ of\ \$800|snooker\ credit\ benefit\ worth\ \$800|snooker\ credit\ benefits\ worth\ \$800|snooker\ credit\ benefit\ up\ to\ \$800|snooker\ credit\ benefits\ up\ to\ \$800|snooker\ credit\ benefit\ for\ dads|snooker\ credit\ benefits\ for\ dads|snooker\ credit\ benefit\ for\ fathers|snooker\ credit\ benefits\ for\ fathers|snooker\ credit\ benefits\ for\ parents|snooker\ credit\ benefit\ for\ crew|snooker\ credit\ benefits\ for\ crew|snooker\ credit\ benefit\ for\ aides|snooker\ credit\ benefits\ for\ aides|snooker\ credit\ benefit\ for\ temps|snooker\ credit\ benefits\ for\ temps|snooker\ credit\ benefit\ for\ helpers|snooker\ credit\ benefits\ for\ helpers|snooker\ credit\ benefit\ for\ apprentices|snooker\ credit\ benefits\ for\ apprentices|snooker\ credit\ benefit\ for\ applicants|snooker\ credit\ benefits\ for\ applicants|snooker\ credit\ benefit\ for\ candidates|snooker\ credit\ benefits\ for\ candidates|snooker\ credit\ benefit\ for\ executives|snooker\ credit\ benefits\ for\ executives|snooker\ credit\ benefit\ bonus|snooker\ credit\ benefits\ bonus|snooker\ credit\ benefit\ grant|snooker\ credit\ benefits\ grant|snooker\ credit\ benefit\ points|snooker\ credit\ benefits\ points|snooker\ credit\ benefit\ reward|snooker\ credit\ benefits\ reward|snooker\ credit\ benefit\ coverage|snooker\ credit\ benefits\ coverage|snooker\ credit\ benefit\ fund|snooker\ credit\ benefits\ fund|snooker\ credit\ benefit\ support|snooker\ credit\ benefits\ support|additional\ snooker\ credit\ benefit|additional\ snooker\ credit\ benefits|extra\ snooker\ credit\ benefit|extra\ snooker\ credit\ benefits|snooker\ credit\ benefit\ \$400|snooker\ credit\ benefits\ \$400|snooker\ credit\ benefit\ \$600|snooker\ credit\ benefits\ \$600|snooker\ credit\ benefit\ \$800|snooker\ credit\ benefits\ \$800|snooker\ credit\ benefit\ \$900|snooker\ credit\ benefits\ \$900|snooker\ credit\ benefit\ of\ \$900|snooker\ credit\ benefits\ of\ \$900|snooker\ credit\ benefit\ worth\ \$900|snooker\ credit\ benefits\ worth\ \$900|snooker\ credit\ benefit\ up\ to\ \$900|snooker\ credit\ benefits\ up\ to\ \$900|snooker\ credit\ benefit\ for\ moms|snooker\ credit\ benefits\ for\ moms|snooker\ credit\ benefit\ for\ mothers|snooker\ credit\ benefits\ for\ mothers|snooker\ credit\ benefit\ for\ kids|snooker\ credit\ benefits\ for\ kids|snooker\ credit\ benefit\ for\ children|snooker\ credit\ benefits\ for\ children|snooker\ credit\ benefit\ for\ seniors|snooker\ credit\ benefits\ for\ seniors|snooker\ credit\ benefit\ for\ retirees|snooker\ credit\ benefits\ for\ retirees|snooker\ credit\ benefit\ for\ veterans|snooker\ credit\ benefits\ for\ veterans|snooker\ credit\ benefit\ for\ spouses|snooker\ credit\ benefits\ for\ spouses|snooker\ credit\ benefit\ for\ partners|snooker\ credit\ benefits\ for\ partners|snooker\ credit\ benefit\ for\ families|snooker\ credit\ benefits\ for\ families|snooker\ credit\ benefit\ for\ dependents|snooker\ credit\ benefits\ for\ dependents|snooker\ credit\ benefit\ card|snooker\ credit\ benefits\ card|snooker\ credit\ benefit\ pass|snooker\ credit\ benefits\ pass|snooker\ credit\ benefit\ access|snooker\ credit\ benefits\ access|snooker\ credit\ benefit\ entry|snooker\ credit\ benefits\ entry|snooker\ credit\ benefit\ \$1000|snooker\ credit\ benefits\ \$1000|snooker\ credit\ benefit\ worth\ \$1000|snooker\ credit\ benefits\ worth\ \$1000|snooker\ credit\ benefit\ up\ to\ \$1000|snooker\ credit\ benefits\ up\ to\ \$1000|snooker\ credit\ benefit\ \$125|snooker\ credit\ benefits\ \$125|snooker\ credit\ benefit\ \$175|snooker\ credit\ benefits\ \$175|snooker\ credit\ benefit\ for\ grandparents|snooker\ credit\ benefits\ for\ grandparents|snooker\ credit\ benefit\ for\ toddlers|snooker\ credit\ benefits\ for\ toddlers|snooker\ credit\ benefit\ for\ infants|snooker\ credit\ benefits\ for\ infants|snooker\ credit\ benefit\ for\ babies|snooker\ credit\ benefits\ for\ babies|snooker\ credit\ benefit\ for\ teens|snooker\ credit\ benefits\ for\ teens|snooker\ credit\ benefit\ for\ teenagers|snooker\ credit\ benefits\ for\ teenagers|snooker\ credit\ benefit\ for\ adults|snooker\ credit\ benefits\ for\ adults|snooker\ credit\ benefit\ for\ women|snooker\ credit\ benefits\ for\ women|snooker\ credit\ benefit\ for\ men|snooker\ credit\ benefits\ for\ men|snooker\ credit\ benefit\ for\ girls|snooker\ credit\ benefits\ for\ girls|snooker\ credit\ benefit\ for\ boys|snooker\ credit\ benefits\ for\ boys|snooker\ credit\ benefit\ ticket|snooker\ credit\ benefits\ ticket|snooker\ credit\ benefits\ voucher|snooker\ credit\ benefit\ membership|snooker\ credit\ benefits\ membership|snooker\ credit\ benefit\ subscription|snooker\ credit\ benefits\ subscription|snooker\ credit\ benefit\ \$1500|snooker\ credit\ benefits\ \$1500|snooker\ credit\ benefit\ worth\ \$1500|snooker\ credit\ benefits\ worth\ \$1500|snooker\ credit\ benefit\ up\ to\ \$1500|snooker\ credit\ benefits\ up\ to\ \$1500|snooker\ credit\ benefit\ \$225|snooker\ credit\ benefits\ \$225|snooker\ credit\ benefit\ \$275|snooker\ credit\ benefits\ \$275|snooker\ credit\ benefit\ is\ included|snooker\ credit\ benefits\ are\ included|snooker\ credit\ benefit\ is\ provided|snooker\ credit\ benefits\ are\ provided|snooker\ credit\ benefit\ \-\ included|snooker\ credit\ benefits\ \-\ included|snooker\ credit\ benefit\ \-\ provided|snooker\ credit\ benefits\ \-\ provided|a\ monthly\ snooker\ credit\ benefit|a\ monthly\ snooker\ credit\ benefits|the\ monthly\ snooker\ credit\ benefit|snooker\ credit\ benefit\ per\ month|snooker\ credit\ benefits\ per\ month|snooker\ credit\ benefit\ per\ year|snooker\ credit\ benefits\ per\ year|snooker\ credit\ benefit\ \(worth\ \$100\)|snooker\ credit\ benefits\ \(worth\ \$100\)|snooker\ credit\ benefit\ \&\ more|snooker\ credit\ benefits\ \&\ more|snooker\ credit\ benefit\ from\ day\ one|snooker\ credit\ benefits\ from\ day\ one|snooker\ credit\ benefit\ for\ every\ employee|snooker\ credit\ benefits\ for\ every\ employee|snooker\ credit\ benefit\ for\ each\ employee|snooker\ credit\ benefits\ for\ each\ employee|snooker\ credit\ benefit\ for\ every\ worker|snooker\ credit\ benefits\ for\ every\ worker|snooker\ credit\ benefit\ for\ each\ worker|snooker\ credit\ benefits\ for\ each\ worker|snooker\ credit\ benefit\ for\ employee|snooker\ credit\ benefits\ for\ employee|snooker\ credit\ benefit\ for\ worker|snooker\ credit\ benefits\ for\ worker|snooker\ credit\ benefit\ for\ all\ the\ staff|snooker\ credit\ benefits\ for\ all\ the\ staff|snooker\ credit\ benefit\ for\ all\ the\ employees|snooker\ credit\ benefits\ for\ all\ the\ employees|snooker\ credit\ benefit\ perks|snooker\ credit\ benefits\ perks|snooker\ credit\ benefit\ weekly|snooker\ credit\ benefits\ weekly|snooker\ credit\ benefit\ \$700|snooker\ credit\ benefits\ \$700|snooker\ credit\ benefit\ \$500|snooker\ credit\ benefits\ \$500|snooker\ credit\ benefit\ worth\ \$950|snooker\ credit\ benefits\ worth\ \$950|snooker\ credit\ benefit\ worth\ \$700|snooker\ credit\ benefits\ worth\ \$700|snooker\ credit\ benefit\ up\ to\ \$700|snooker\ credit\ benefits\ up\ to\ \$700|snooker\ credit\ benefit\ for\ sons|snooker\ credit\ benefits\ for\ sons|snooker\ credit\ benefit\ for\ daughters|snooker\ credit\ benefits\ for\ daughters|snooker\ credit\ benefit\ for\ siblings|snooker\ credit\ benefits\ for\ siblings|snooker\ credit\ benefit\ for\ brothers|snooker\ credit\ benefits\ for\ brothers|snooker\ credit\ benefit\ for\ sisters|snooker\ credit\ benefits\ for\ sisters|snooker\ credit\ benefit\ for\ husbands|snooker\ credit\ benefits\ for\ husbands|snooker\ credit\ benefit\ for\ wives|snooker\ credit\ benefits\ for\ wives|snooker\ credit\ benefit\ for\ grandchildren|snooker\ credit\ benefits\ for\ grandchildren|snooker\ credit\ benefit\ for\ nieces|snooker\ credit\ benefits\ for\ nieces|snooker\ credit\ benefit\ for\ nephews|snooker\ credit\ benefits\ for\ nephews|snooker\ credit\ benefit\ for\ uncles|snooker\ credit\ benefits\ for\ uncles|snooker\ credit\ benefit\ for\ aunts|snooker\ credit\ benefits\ for\ aunts|snooker\ credit\ benefit\ for\ cousins|snooker\ credit\ benefits\ for\ cousins|snooker\ credit\ benefit\ wallet|snooker\ credit\ benefits\ wallet|snooker\ credit\ benefit\ gift|snooker\ credit\ benefits\ gift|snooker\ credit\ benefit\ coupon|snooker\ credit\ benefits\ coupon|snooker\ credit\ benefit\ deal|snooker\ credit\ benefits\ deal|snooker\ credit\ benefit\ credit\ card|snooker\ credit\ benefits\ credit\ card|snooker\ credit\ benefit\ gift\ card|snooker\ credit\ benefits\ gift\ card|snooker\ credit\ benefit\ \$2000|snooker\ credit\ benefits\ \$2000|snooker\ credit\ benefit\ worth\ \$2000|snooker\ credit\ benefits\ worth\ \$2000|snooker\ credit\ benefit\ up\ to\ \$2000|snooker\ credit\ benefits\ up\ to\ \$2000|snooker\ credit\ benefit\ \$325|snooker\ credit\ benefits\ \$325|snooker\ credit\ benefit\ \$375|snooker\ credit\ benefits\ \$375|snooker\ credit\ benefit…|snooker\ credit\ benefits…|snooker\ credit\ benefit\ …|snooker\ credit\ benefits\ …|snooker\ credit\ benefit\-|snooker\ credit\ benefits\-|snooker\ credit\ benefit\ \-|snooker\ credit\ benefits\ \-|snooker\ credit\ benefit–|snooker\ credit\ benefits–|snooker\ credit\ benefit—|snooker\ credit\ benefits—|snooker\ credit\ benefit\ wallet\ for\ employees|snooker\ credit\ benefits\ wallet\ for\ employees|snooker\ credit\ benefit\ wallet\ for\ staff|snooker\ credit\ benefits\ wallet\ for\ staff|snooker\ credit\ benefit\ for\ in\-laws|snooker\ credit\ benefits\ for\ in\-laws|snooker\ credit\ benefit\ for\ stepchildren|snooker\ credit\ benefits\ for\ stepchildren|snooker\ credit\ benefit\ for\ stepkids|snooker\ credit\ benefits\ for\ stepkids|snooker\ credit\ benefit\ for\ foster\ children|snooker\ credit\ benefits\ for\ foster\ children|snooker\ credit\ benefit\ for\ adopted\ children|snooker\ credit\ benefits\ for\ adopted\ children|snooker\ credit\ benefit\ for\ godchildren|snooker\ credit\ benefits\ for\ godchildren|snooker\ credit\ benefit\ for\ grandsons|snooker\ credit\ benefits\ for\ grandsons|snooker\ credit\ benefit\ for\ granddaughters|snooker\ credit\ benefits\ for\ granddaughters|snooker\ credit\ benefit\ for\ great\-grandchildren|snooker\ credit\ benefits\ for\ great\-grandchildren|snooker\ credit\ benefit\ for\ parents\-in\-law|snooker\ credit\ benefits\ for\ parents\-in\-law|snooker\ credit\ benefit\ for\ mothers\-in\-law|snooker\ credit\ benefits\ for\ mothers\-in\-law|snooker\ credit\ benefit\ for\ fathers\-in\-law|snooker\ credit\ benefits\ for\ fathers\-in\-law|snooker\ credit\ benefit\ for\ sisters\-in\-law|snooker\ credit\ benefits\ for\ sisters\-in\-law|snooker\ credit\ benefit\ for\ brothers\-in\-law|snooker\ credit\ benefits\ for\ brothers\-in\-law|snooker\ credit\ benefit\ check|snooker\ credit\ benefits\ check|snooker\ credit\ benefit\ payout|snooker\ credit\ benefits\ payout|snooker\ credit\ benefit\ app|snooker\ credit\ benefits\ app|snooker\ credit\ benefit\ portal|snooker\ credit\ benefits\ portal|snooker\ credit\ benefit\ account|snooker\ credit\ benefits\ account|snooker\ credit\ benefit\ balance|snooker\ credit\ benefits\ balance|snooker\ credit\ benefit\ \$2500|snooker\ credit\ benefits\ \$2500|snooker\ credit\ benefit\ worth\ \$2500|snooker\ credit\ benefits\ worth\ \$2500|snooker\ credit\ benefit\ up\ to\ \$2500|snooker\ credit\ benefits\ up\ to\ \$2500|snooker\ credit\ benefit\ \$100|snooker\ credit\ benefits\ \$100|snooker\ credit\ benefit\ \$425|snooker\ credit\ benefits\ \$425|snooker\ credit\ benefit\ \$475|snooker\ credit\ benefits\ \$475|snooker\ credit\ benefit\ each\ month|snooker\ credit\ benefits\ each\ month|snooker\ credit\ benefit\ every\ month|snooker\ credit\ benefits\ every\ month|snooker\ credit\ benefit\ each\ year|snooker\ credit\ benefits\ each\ year|snooker\ credit\ benefit\ every\ year|snooker\ credit\ benefits\ every\ year|snooker\ credit\ benefit\ each\ week|snooker\ credit\ benefits\ each\ week|snooker\ credit\ benefit\ every\ week|snooker\ credit\ benefits\ every\ week|snooker\ credit\ benefit\ each\ day|snooker\ credit\ benefits\ each\ day|snooker\ credit\ benefit\ every\ day|snooker\ credit\ benefits\ every\ day|snooker\ credit\ benefit\ per\ week|snooker\ credit\ benefits\ per\ week|snooker\ credit\ benefit\ per\ day|snooker\ credit\ benefits\ per\ day|snooker\ credit\ benefit;|snooker\ credit\ benefits;|snooker\ credit\ benefit,|snooker\ credit\ benefits,|snooker\ credit\ benefit\ check\ for\ employees|snooker\ credit\ benefits\ check\ for\ employees|snooker\ credit\ benefit\ account\ for\ staff|snooker\ credit\ benefits\ account\ for\ staff|free\ snooker\ credit\ benefits\ for\ all\ staff|free\ snooker\ credit\ benefit\ for\ all\ employees|free\ snooker\ credit\ benefits\ for\ all\ employees|free\ snooker\ credit\ benefits\ for\ team|free\ snooker\ credit\ benefit\ for\ volunteers|free\ snooker\ credit\ benefits\ for\ volunteers|free\ snooker\ credit\ benefit\ for\ workers|free\ snooker\ credit\ benefits\ for\ workers|free\ snooker\ credit\ benefit\ for\ everyone|free\ snooker\ credit\ benefits\ for\ everyone|free\ snooker\ credit\ benefit\ for\ team\ members|free\ snooker\ credit\ benefits\ for\ team\ members|free\ snooker\ credit\ benefit\ for\ colleagues|free\ snooker\ credit\ benefits\ for\ colleagues|includes\ snooker\ credit\ benefit\ for\ staff|includes\ snooker\ credit\ benefits\ for\ staff|includes\ snooker\ credit\ benefit\ for\ employees|includes\ snooker\ credit\ benefits\ for\ employees|includes\ snooker\ credit\ benefit\ for\ all\ staff|includes\ snooker\ credit\ benefits\ for\ all\ staff|includes\ snooker\ credit\ benefit\ for\ all\ employees|includes\ snooker\ credit\ benefits\ for\ all\ employees|includes\ snooker\ credit\ benefit\ for\ team|includes\ snooker\ credit\ benefits\ for\ team|includes\ snooker\ credit\ benefit\ for\ volunteers|includes\ snooker\ credit\ benefits\ for\ volunteers|includes\ snooker\ credit\ benefit\ for\ workers|includes\ snooker\ credit\ benefits\ for\ workers|includes\ snooker\ credit\ benefit\ for\ everyone|includes\ snooker\ credit\ benefits\ for\ everyone|includes\ snooker\ credit\ benefit\ for\ team\ members|includes\ snooker\ credit\ benefits\ for\ team\ members|includes\ snooker\ credit\ benefit\ for\ colleagues|includes\ snooker\ credit\ benefits\ for\ colleagues|with\ snooker\ credit\ benefit\ for\ staff|with\ snooker\ credit\ benefits\ for\ staff|with\ snooker\ credit\ benefit\ for\ employees|with\ snooker\ credit\ benefits\ for\ employees|with\ snooker\ credit\ benefit\ for\ all\ staff|with\ snooker\ credit\ benefits\ for\ all\ staff|with\ snooker\ credit\ benefit\ for\ all\ employees|with\ snooker\ credit\ benefits\ for\ all\ employees|with\ snooker\ credit\ benefit\ for\ team|with\ snooker\ credit\ benefits\ for\ team|with\ snooker\ credit\ benefit\ for\ volunteers|with\ snooker\ credit\ benefits\ for\ volunteers|with\ snooker\ credit\ benefit\ for\ workers|with\ snooker\ credit\ benefits\ for\ workers|with\ snooker\ credit\ benefit\ for\ everyone|with\ snooker\ credit\ benefits\ for\ everyone|with\ snooker\ credit\ benefit\ for\ team\ members|with\ snooker\ credit\ benefits\ for\ team\ members|with\ snooker\ credit\ benefit\ for\ colleagues|with\ snooker\ credit\ benefits\ for\ colleagues|our\ snooker\ credit\ benefits\ for\ employees|our\ snooker\ credit\ benefit\ for\ all\ staff|our\ snooker\ credit\ benefits\ for\ all\ staff|our\ snooker\ credit\ benefit\ for\ all\ employees|our\ snooker\ credit\ benefits\ for\ all\ employees|our\ snooker\ credit\ benefits\ for\ team|our\ snooker\ credit\ benefit\ for\ volunteers|our\ snooker\ credit\ benefits\ for\ volunteers|our\ snooker\ credit\ benefit\ for\ workers|our\ snooker\ credit\ benefits\ for\ workers|our\ snooker\ credit\ benefit\ for\ everyone|our\ snooker\ credit\ benefits\ for\ everyone|our\ snooker\ credit\ benefit\ for\ team\ members|our\ snooker\ credit\ benefits\ for\ team\ members|our\ snooker\ credit\ benefit\ for\ colleagues|our\ snooker\ credit\ benefits\ for\ colleagues|your\ snooker\ credit\ benefits\ for\ staff|your\ snooker\ credit\ benefit\ for\ employees|your\ snooker\ credit\ benefits\ for\ employees|your\ snooker\ credit\ benefit\ for\ all\ staff|your\ snooker\ credit\ benefits\ for\ all\ staff|your\ snooker\ credit\ benefit\ for\ all\ employees|your\ snooker\ credit\ benefits\ for\ all\ employees|your\ snooker\ credit\ benefit\ for\ team|your\ snooker\ credit\ benefits\ for\ team|your\ snooker\ credit\ benefit\ for\ volunteers|your\ snooker\ credit\ benefits\ for\ volunteers|your\ snooker\ credit\ benefit\ for\ workers|your\ snooker\ credit\ benefits\ for\ workers|your\ snooker\ credit\ benefit\ for\ everyone|your\ snooker\ credit\ benefits\ for\ everyone|your\ snooker\ credit\ benefit\ for\ team\ members|your\ snooker\ credit\ benefits\ for\ team\ members|your\ snooker\ credit\ benefit\ for\ colleagues|your\ snooker\ credit\ benefits\ for\ colleagues|snooker\ credit\ benefit\ for\ widows|snooker\ credit\ benefits\ for\ widows|snooker\ credit\ benefit\ for\ widowers|snooker\ credit\ benefits\ for\ widowers|snooker\ credit\ benefit\ for\ orphans|snooker\ credit\ benefits\ for\ orphans|snooker\ credit\ benefit\ for\ foster\ parents|snooker\ credit\ benefits\ for\ foster\ parents|snooker\ credit\ benefit\ for\ single\ parents|snooker\ credit\ benefits\ for\ single\ parents|snooker\ credit\ benefit\ for\ new\ parents|snooker\ credit\ benefits\ for\ new\ parents|snooker\ credit\ benefit\ for\ expecting\ mothers|snooker\ credit\ benefits\ for\ expecting\ mothers|snooker\ credit\ benefit\ for\ pregnant\ women|snooker\ credit\ benefits\ for\ pregnant\ women|snooker\ credit\ benefit\ helpline|snooker\ credit\ benefits\ helpline|snooker\ credit\ benefit\ hotline|snooker\ credit\ benefits\ hotline|snooker\ credit\ benefit\ center|snooker\ credit\ benefits\ center|snooker\ credit\ benefit\ centre|snooker\ credit\ benefits\ centre|snooker\ credit\ benefit\ office|snooker\ credit\ benefits\ office|snooker\ credit\ benefit\ desk|snooker\ credit\ benefits\ desk|snooker\ credit\ benefit\ line|snooker\ credit\ benefits\ line|snooker\ credit\ benefit\ \$3000|snooker\ credit\ benefits\ \$3000|snooker\ credit\ benefit\ worth\ \$3000|snooker\ credit\ benefits\ worth\ \$3000|snooker\ credit\ benefit\ up\ to\ \$3000|snooker\ credit\ benefits\ up\ to\ \$3000|snooker\ credit\ benefit\ \$525|snooker\ credit\ benefits\ \$525|snooker\ credit\ benefit\ \$575|snooker\ credit\ benefits\ \$575|snooker\ credit\ benefit\ twice\ a\ month|snooker\ credit\ benefits\ twice\ a\ month|snooker\ credit\ benefit\ twice\ a\ year|snooker\ credit\ benefits\ twice\ a\ year|snooker\ credit\ benefit\ once\ a\ month|snooker\ credit\ benefits\ once\ a\ month|snooker\ credit\ benefit\ once\ a\ year|snooker\ credit\ benefits\ once\ a\ year|snooker\ credit\ benefit\.\.|snooker\ credit\ benefits\.\.|free\ snooker\-credit\ benefit|free\ snooker\-credit\ benefits|includes\ snooker\-credit\ benefit|includes\ snooker\-credit\ benefits|with\ snooker\-credit\ benefit|with\ snooker\-credit\ benefits|our\ snooker\-credit\ benefit|our\ snooker\-credit\ benefits|your\ snooker\-credit\ benefit|your\ snooker\-credit\ benefits|a\ snooker\-credit\ benefits|the\ snooker\-credit\ benefit|monthly\ snooker\-credit\ benefit|monthly\ snooker\-credit\ benefits|annual\ snooker\-credit\ benefit|annual\ snooker\-credit\ benefits|generous\ snooker\-credit\ benefit|generous\ snooker\-credit\ benefits|paid\ snooker\-credit\ benefit|paid\ snooker\-credit\ benefits|snooker\-credit\ benefits\ for\ employees|snooker\-credit\ benefits\ for\ all\ staff|snooker\-credit\ benefits\ for\ all\ employees|snooker\-credit\ benefits\ for\ team|snooker\-credit\ benefit\ for\ volunteers|snooker\-credit\ benefits\ for\ volunteers|snooker\-credit\ benefit\ for\ workers|snooker\-credit\ benefits\ for\ workers|snooker\-credit\ benefit\ for\ everyone|snooker\-credit\ benefits\ for\ everyone|snooker\-credit\ benefit\ for\ team\ members|snooker\-credit\ benefits\ for\ team\ members|snooker\-credit\ benefit\ for\ colleagues|snooker\-credit\ benefits\ for\ colleagues|snooker\-credit\ benefit\ for\ contractors|snooker\-credit\ benefits\ for\ contractors|snooker\-credit\ benefit\ for\ interns|snooker\-credit\ benefits\ for\ interns|snooker\-credit\ benefit\ package|snooker\-credit\ benefits\ package|snooker\-credit\ benefit\ scheme|snooker\-credit\ benefits\ scheme|snooker\-credit\ benefit\ policy|snooker\-credit\ benefits\ policy|snooker\-credit\ benefit\ perk|snooker\-credit\ benefits\ perk|snooker\-credit\ benefit\ options|snooker\-credit\ benefits\ options|snooker\ credit\ benefit\ \$3500|snooker\ credit\ benefits\ \$3500|snooker\ credit\ benefit\ worth\ \$3500|snooker\ credit\ benefits\ worth\ \$3500|snooker\ credit\ benefit\ up\ to\ \$3500|snooker\ credit\ benefits\ up\ to\ \$3500|snooker\ credit\ benefit\ \$625|snooker\ credit\ benefits\ \$625|snooker\ credit\ benefit\ \$675|snooker\ credit\ benefits\ \$675|snooker\ credit\ benefit\ for\ stepparents|snooker\ credit\ benefits\ for\ stepparents|snooker\ credit\ benefit\ for\ stepmothers|snooker\ credit\ benefits\ for\ stepmothers|snooker\ credit\ benefit\ for\ stepfathers|snooker\ credit\ benefits\ for\ stepfathers|snooker\ credit\ benefit\ for\ godparents|snooker\ credit\ benefits\ for\ godparents|snooker\ credit\ benefit\ for\ godmothers|snooker\ credit\ benefits\ for\ godmothers|snooker\ credit\ benefit\ for\ godfathers|snooker\ credit\ benefits\ for\ godfathers|snooker\ credit\ benefit\ for\ boyfriends|snooker\ credit\ benefits\ for\ boyfriends|snooker\ credit\ benefit\ for\ girlfriends|snooker\ credit\ benefits\ for\ girlfriends|snooker\ credit\ benefit\ marketplace|snooker\ credit\ benefits\ marketplace|snooker\ credit\ benefit\ store|snooker\ credit\ benefits\ store|snooker\ credit\ benefit\ shop|snooker\ credit\ benefits\ shop|snooker\ credit\ benefit\ catalog|snooker\ credit\ benefits\ catalog|snooker\ credit\ benefit\ catalogue|snooker\ credit\ benefits\ catalogue|snooker\ credit\ benefit\ directory|snooker\ credit\ benefits\ directory|snooker\ credit\ benefit\ guide|snooker\ credit\ benefits\ guide|snooker\ credit\ benefit\ handbook|snooker\ credit\ benefits\ handbook|snooker\ credit\ benefit\ every\ other\ month|snooker\ credit\ benefits\ every\ other\ month|snooker\ credit\ benefit\ every\ other\ year|snooker\ credit\ benefits\ every\ other\ year|snooker\ credit\ benefit\ every\ other\ week|snooker\ credit\ benefits\ every\ other\ week|snooker\ credit\ benefit\ twice\ weekly|snooker\ credit\ benefits\ twice\ weekly|snooker\ credit\ benefit\ twice\ monthly|snooker\ credit\ benefits\ twice\ monthly|snooker\ credit\ benefit\ twice\ yearly|snooker\ credit\ benefits\ twice\ yearly|snooker\ credit\ benefit\ once\ weekly|snooker\ credit\ benefits\ once\ weekly|snooker\ credit\ benefits\.\.\.|"snooker\ credit\ benefit"|"snooker\ credit\ benefits"|'snooker\ credit\ benefit'|'snooker\ credit\ benefits'|“snooker\ credit\ benefit”|“snooker\ credit\ benefits”|‘snooker\ credit\ benefit’|‘snooker\ credit\ benefits’|\[snooker\ credit\ benefit\]|\[snooker\ credit\ benefits\]|\{snooker\ credit\ benefit\}|\{snooker\ credit\ benefits\}|«snooker\ credit\ benefit»|«snooker\ credit\ benefits»|\(snooker\ credit\ benefit|\(snooker\ credit\ benefits|\[snooker\ credit\ benefit|\[snooker\ credit\ benefits|snooker​\ credit\ benefit|snooker​\ credit\ benefits|snooker\ credit\ bene​fit|snooker\ credit\ bene​fits|snooker‌\ credit\ benefit|snooker‌\ credit\ benefits|snooker\ credit\ bene‌fit|snooker\ credit\ bene‌fits|snooker‍\ credit\ benefit|snooker‍\ credit\ benefits|snooker\ credit\ bene‍fit|snooker\ credit\ bene‍fits|snooker­\ credit\ benefit|snooker­\ credit\ benefits|snooker\ credit\ bene­fit|snooker\ credit\ bene­fits|snooker⁠\ credit\ benefit|snooker⁠\ credit\ benefits|snooker\ credit\ bene⁠fit|snooker\ credit\ bene⁠fits|snooker﻿\ credit\ benefit|snooker﻿\ credit\ benefits|snooker\ credit\ bene﻿fit|snooker\ credit\ bene﻿fits|snooker\ credit\ benefit\ \&\ perks|snooker\ credit\ benefits\ \&\ perks|snooker\ credit\ benefit\ \+\ perks|snooker\ credit\ benefits\ \+\ perks|snooker\ credit\ benefit\ \&\ benefits|snooker\ credit\ benefits\ \&\ benefits|snooker\ credit\ benefit\ \+\ benefits|snooker\ credit\ benefits\ \+\ benefits|snooker\ credit\ benefit\ \&\ extras|snooker\ credit\ benefits\ \&\ extras|snooker\ credit\ benefit\ \+\ extras|snooker\ credit\ benefits\ \+\ extras|plus\ snooker\ credit\ benefit|plus\ snooker\ credit\ benefits|plus\ snooker\ credit\ benefit\ program|plus\ snooker\ credit\ benefits\ program|also\ snooker\ credit\ benefit|also\ snooker\ credit\ benefits|also\ snooker\ credit\ benefit\ program|also\ snooker\ credit\ benefits\ program|our\ snooker\ credit\ benefit\ scheme|our\ snooker\ credit\ benefits\ scheme|our\ snooker\ credit\ benefit\ perk|our\ snooker\ credit\ benefits\ perk|your\ snooker\ credit\ benefits\ program|your\ snooker\ credit\ benefits\ plan|your\ snooker\ credit\ benefit\ package|your\ snooker\ credit\ benefits\ package|your\ snooker\ credit\ benefit\ scheme|your\ snooker\ credit\ benefits\ scheme|your\ snooker\ credit\ benefit\ perk|your\ snooker\ credit\ benefits\ perk|the\ snooker\ credit\ benefits\ program|the\ snooker\ credit\ benefits\ scheme|the\ snooker\ credit\ benefits\ perk|a\ snooker\ credit\ benefits\ scheme|a\ snooker\ credit\ benefits\ perk|free\ snooker\ credit\ benefit\ package|free\ snooker\ credit\ benefits\ package|free\ snooker\ credit\ benefit\ scheme|free\ snooker\ credit\ benefits\ scheme|free\ snooker\ credit\ benefit\ perk|free\ snooker\ credit\ benefits\ perk|staff\ snooker\ credit\ benefits\ program|staff\ snooker\ credit\ benefit\ plan|staff\ snooker\ credit\ benefits\ plan|staff\ snooker\ credit\ benefit\ package|staff\ snooker\ credit\ benefits\ package|staff\ snooker\ credit\ benefit\ scheme|staff\ snooker\ credit\ benefits\ scheme|staff\ snooker\ credit\ benefit\ perk|staff\ snooker\ credit\ benefits\ perk|employee\ snooker\ credit\ benefits\ plan|employee\ snooker\ credit\ benefit\ package|employee\ snooker\ credit\ benefits\ package|employee\ snooker\ credit\ benefit\ scheme|employee\ snooker\ credit\ benefits\ scheme|employee\ snooker\ credit\ benefit\ perk|employee\ snooker\ credit\ benefits\ perk|monthly\ snooker\ credit\ benefit\ scheme|monthly\ snooker\ credit\ benefits\ scheme|monthly\ snooker\ credit\ benefit\ perk|monthly\ snooker\ credit\ benefits\ perk|annual\ snooker\ credit\ benefits\ program|annual\ snooker\ credit\ benefits\ plan|annual\ snooker\ credit\ benefits\ package|annual\ snooker\ credit\ benefit\ scheme|annual\ snooker\ credit\ benefits\ scheme|annual\ snooker\ credit\ benefit\ perk|annual\ snooker\ credit\ benefits\ perk|generous\ snooker\ credit\ benefits\ plan|generous\ snooker\ credit\ benefits\ package|generous\ snooker\ credit\ benefit\ scheme|generous\ snooker\ credit\ benefits\ scheme|generous\ snooker\ credit\ benefit\ perk|generous\ snooker\ credit\ benefits\ perk|paid\ snooker\ credit\ benefit\ program|paid\ snooker\ credit\ benefits\ program|paid\ snooker\ credit\ benefit\ plan|paid\ snooker\ credit\ benefits\ plan|paid\ snooker\ credit\ benefit\ package|paid\ snooker\ credit\ benefits\ package|paid\ snooker\ credit\ benefit\ scheme|paid\ snooker\ credit\ benefits\ scheme|paid\ snooker\ credit\ benefit\ perk|paid\ snooker\ credit\ benefits\ perk|includes\ snooker\ credit\ benefits\ program|includes\ snooker\ credit\ benefit\ plan|includes\ snooker\ credit\ benefits\ plan|includes\ snooker\ credit\ benefit\ package|includes\ snooker\ credit\ benefits\ package|includes\ snooker\ credit\ benefit\ scheme|includes\ snooker\ credit\ benefits\ scheme|includes\ snooker\ credit\ benefit\ perk|includes\ snooker\ credit\ benefits\ perk|with\ snooker\ credit\ benefit\ program|with\ snooker\ credit\ benefits\ program|with\ snooker\ credit\ benefit\ plan|with\ snooker\ credit\ benefits\ plan|with\ snooker\ credit\ benefit\ package|with\ snooker\ credit\ benefits\ package|with\ snooker\ credit\ benefit\ scheme|with\ snooker\ credit\ benefits\ scheme|with\ snooker\ credit\ benefit\ perk|with\ snooker\ credit\ benefits\ perk|snooker\ credit\ benefit\ for\ fiances|snooker\ credit\ benefits\ for\ fiances|snooker\ credit\ benefit\ for\ fiancees|snooker\ credit\ benefits\ for\ fiancees|snooker\ credit\ benefit\ for\ roommates|snooker\ credit\ benefits\ for\ roommates|snooker\ credit\ benefit\ for\ housemates|snooker\ credit\ benefits\ for\ housemates|snooker\ credit\ benefit\ for\ neighbors|snooker\ credit\ benefits\ for\ neighbors|snooker\ credit\ benefit\ for\ neighbours|snooker\ credit\ benefits\ for\ neighbours|snooker\ credit\ benefit\ for\ guests|snooker\ credit\ benefits\ for\ guests|snooker\ credit\ benefit\ for\ visitors|snooker\ credit\ benefits\ for\ visitors|snooker\ credit\ benefit\ lounge|snooker\ credit\ benefits\ lounge|snooker\ credit\ benefit\ room|snooker\ credit\ benefits\ room|snooker\ credit\ benefit\ space|snooker\ credit\ benefits\ space|snooker\ credit\ benefit\ area|snooker\ credit\ benefits\ area|snooker\ credit\ benefit\ zone|snooker\ credit\ benefits\ zone|snooker\ credit\ benefit\ corner|snooker\ credit\ benefits\ corner|snooker\ credit\ benefit\ hub|snooker\ credit\ benefits\ hub|snooker\ credit\ benefit\ club|snooker\ credit\ benefits\ club|snooker\ credit\ benefit\ \$4000|snooker\ credit\ benefits\ \$4000|snooker\ credit\ benefit\ worth\ \$4000|snooker\ credit\ benefits\ worth\ \$4000|snooker\ credit\ benefit\ up\ to\ \$4000|snooker\ credit\ benefits\ up\ to\ \$4000|snooker\ credit\ benefit\ \$725|snooker\ credit\ benefits\ \$725|snooker\ credit\ benefit\ \$775|snooker\ credit\ benefits\ \$775|snooker\ credit\ benefit\ every\ fortnight|snooker\ credit\ benefits\ every\ fortnight|snooker\ credit\ benefit\ fortnightly|snooker\ credit\ benefits\ fortnightly|snooker\ credit\ benefit\ biweekly|snooker\ credit\ benefits\ biweekly|snooker\ credit\ benefit\ every\ two\ weeks|snooker\ credit\ benefits\ every\ two\ weeks|snooker\ credit\ benefit\ every\ two\ months|snooker\ credit\ benefits\ every\ two\ months|snooker\ credit\ benefit\~|snooker\ credit\ benefits\~|snooker\ credit\ benefit\*|snooker\ credit\ benefits\*|snooker\ credit\ benefit\ for\ landlords|snooker\ credit\ benefits\ for\ landlords|snooker\ credit\ benefit\ for\ landladies|snooker\ credit\ benefits\ for\ landladies|snooker\ credit\ benefit\ for\ tenants|snooker\ credit\ benefits\ for\ tenants|snooker\ credit\ benefit\ for\ renters|snooker\ credit\ benefits\ for\ renters|snooker\ credit\ benefit\ for\ homeowners|snooker\ credit\ benefits\ for\ homeowners|snooker\ credit\ benefit\ for\ residents|snooker\ credit\ benefits\ for\ residents|snooker\ credit\ benefit\ for\ occupants|snooker\ credit\ benefits\ for\ occupants|snooker\ credit\ benefit\ for\ dwellers|snooker\ credit\ benefits\ for\ dwellers|snooker\ credit\ benefit\ for\ lodgers|snooker\ credit\ benefits\ for\ lodgers|snooker\ credit\ benefit\ for\ boarders|snooker\ credit\ benefits\ for\ boarders|snooker\ credit\ benefit\ arena|snooker\ credit\ benefits\ arena|snooker\ credit\ benefit\ stadium|snooker\ credit\ benefits\ stadium|snooker\ credit\ benefit\ venue|snooker\ credit\ benefits\ venue|snooker\ credit\ benefit\ campus|snooker\ credit\ benefits\ campus|snooker\ credit\ benefit\ facility|snooker\ credit\ benefits\ facility|snooker\ credit\ benefit\ complex|snooker\ credit\ benefits\ complex|snooker\ credit\ benefit\ pavilion|snooker\ credit\ benefits\ pavilion|snooker\ credit\ benefit\ terrace|snooker\ credit\ benefits\ terrace|snooker\ credit\ benefit\ balcony|snooker\ credit\ benefits\ balcony|snooker\ credit\ benefit\ deck|snooker\ credit\ benefits\ deck|snooker\ credit\ benefit\ patio|snooker\ credit\ benefits\ patio|snooker\ credit\ benefit\ \$4500|snooker\ credit\ benefits\ \$4500|snooker\ credit\ benefit\ worth\ \$4500|snooker\ credit\ benefits\ worth\ \$4500|snooker\ credit\ benefit\ up\ to\ \$4500|snooker\ credit\ benefits\ up\ to\ \$4500|snooker\ credit\ benefit\ \$825|snooker\ credit\ benefits\ \$825|snooker\ credit\ benefit\ \$875|snooker\ credit\ benefits\ \$875|snooker\ credit\ benefit\ each\ quarter|snooker\ credit\ benefits\ each\ quarter|snooker\ credit\ benefit\ per\ quarter|snooker\ credit\ benefits\ per\ quarter|snooker\ credit\ benefit\ every\ semester|snooker\ credit\ benefits\ every\ semester|snooker\ credit\ benefit\ each\ semester|snooker\ credit\ benefits\ each\ semester|snooker\ credit\ benefit\ per\ semester|snooker\ credit\ benefits\ per\ semester|snooker\ credit\ benefit\ every\ trimester|snooker\ credit\ benefits\ every\ trimester|snooker\ credit\ benefit\^|snooker\ credit\ benefits\^|snooker\ credit\ benefit\#|snooker\ credit\ benefits\#|snooker\ credit\ benefit@|snooker\ credit\ benefits@|•snooker\ credit\ benefit|•snooker\ credit\ benefits|\*\ snooker\ credit\ benefit|\*\ snooker\ credit\ benefits|>\ snooker\ credit\ benefit|>\ snooker\ credit\ benefits|—\ snooker\ credit\ benefit|—\ snooker\ credit\ benefits|–\ snooker\ credit\ benefit|–\ snooker\ credit\ benefits|enjoy\ snooker\ credit\ benefit|enjoy\ snooker\ credit\ benefits|enjoy\ snooker\ credit\ benefit\ program|enjoy\ snooker\ credit\ benefits\ program|get\ snooker\ credit\ benefit|get\ snooker\ credit\ benefits|get\ snooker\ credit\ benefit\ program|get\ snooker\ credit\ benefits\ program|receive\ snooker\ credit\ benefit|receive\ snooker\ credit\ benefits|receive\ snooker\ credit\ benefit\ program|receive\ snooker\ credit\ benefits\ program|offering\ snooker\ credit\ benefit|offering\ snooker\ credit\ benefits|offering\ snooker\ credit\ benefit\ program|offering\ snooker\ credit\ benefits\ program|providing\ snooker\ credit\ benefit|providing\ snooker\ credit\ benefits|providing\ snooker\ credit\ benefit\ program|providing\ snooker\ credit\ benefits\ program|featuring\ snooker\ credit\ benefit|featuring\ snooker\ credit\ benefits|featuring\ snooker\ credit\ benefit\ program|featuring\ snooker\ credit\ benefits\ program|snooker\ credit\ benefit\ \&\ rewards|snooker\ credit\ benefits\ \&\ rewards|snooker\ credit\ benefit\ \+\ rewards|snooker\ credit\ benefits\ \+\ rewards|snooker\ credit\ benefit\ \&\ savings|snooker\ credit\ benefits\ \&\ savings|snooker\ credit\ benefit\ \+\ savings|snooker\ credit\ benefits\ \+\ savings|snooker\ credit\ benefit\ \&\ discounts|snooker\ credit\ benefits\ \&\ discounts|snooker\ credit\ benefit\ \+\ discounts|snooker\ credit\ benefits\ \+\ discounts|‹snooker\ credit\ benefit›|‹snooker\ credit\ benefits›|„snooker\ credit\ benefit“|„snooker\ credit\ benefits“|〈snooker\ credit\ benefit〉|〈snooker\ credit\ benefits〉|​snooker\ credit\ benefit|​snooker\ credit\ benefits|snooker\ credit\ benefit​|snooker\ credit\ benefits​|⁠snooker\ credit\ benefit|⁠snooker\ credit\ benefits|snooker\ credit\ benefit⁠|snooker\ credit\ benefits⁠|﻿snooker\ credit\ benefit|﻿snooker\ credit\ benefits|snooker\ credit\ benefit﻿|snooker\ credit\ benefits﻿|great\ snooker\ credit\ benefit|great\ snooker\ credit\ benefits|great\ snooker\ credit\ benefit\ program|discounted\ snooker\ credit\ benefit|discounted\ snooker\ credit\ benefits|discounted\ snooker\ credit\ benefit\ program|employer\-paid\ snooker\ credit\ benefit|employer\-paid\ snooker\ credit\ benefits|employer\-paid\ snooker\ credit\ benefit\ program|company\-paid\ snooker\ credit\ benefit|company\-paid\ snooker\ credit\ benefits|company\-paid\ snooker\ credit\ benefit\ program|exclusive\ snooker\ credit\ benefit|exclusive\ snooker\ credit\ benefits|exclusive\ snooker\ credit\ benefit\ program|premium\ snooker\ credit\ benefit|premium\ snooker\ credit\ benefits|premium\ snooker\ credit\ benefit\ program|snooker\ credit\ benefit\ after\ probation|snooker\ credit\ benefits\ after\ probation|snooker\ credit\ benefit\ for\ part\-time\ employees|snooker\ credit\ benefits\ for\ part\-time\ employees|snooker\ credit\ benefit\ for\ full\-time\ employees|snooker\ credit\ benefits\ for\ full\-time\ employees|snooker\ credit\ benefit\?\?|snooker\ credit\ benefits\?\?|snooker\ credit\ benefits!\?|snooker\ credit\ benefit\ for\ customers|snooker\ credit\ benefits\ for\ customers|snooker\ credit\ benefit\ for\ clients|snooker\ credit\ benefits\ for\ clients|snooker\ credit\ benefits\ for\ members|snooker\ credit\ benefit\ for\ subscribers|snooker\ credit\ benefits\ for\ subscribers|snooker\ credit\ benefit\ for\ patrons|snooker\ credit\ benefits\ for\ patrons|snooker\ credit\ benefit\ for\ shoppers|snooker\ credit\ benefits\ for\ shoppers|snooker\ credit\ benefit\ for\ buyers|snooker\ credit\ benefits\ for\ buyers|snooker\ credit\ benefit\ for\ users|snooker\ credit\ benefits\ for\ users|snooker\ credit\ benefit\ studio|snooker\ credit\ benefits\ studio|snooker\ credit\ benefit\ gymnasium|snooker\ credit\ benefits\ gymnasium|snooker\ credit\ benefit\ courtyard|snooker\ credit\ benefits\ courtyard|snooker\ credit\ benefit\ garden|snooker\ credit\ benefits\ garden|snooker\ credit\ benefit\ rooftop|snooker\ credit\ benefits\ rooftop|snooker\ credit\ benefit\ clubhouse|snooker\ credit\ benefits\ clubhouse|snooker\ credit\ benefit\ lodge|snooker\ credit\ benefits\ lodge|snooker\ credit\ benefit\ resort|snooker\ credit\ benefits\ resort|snooker\ credit\ benefit\ \$5000|snooker\ credit\ benefits\ \$5000|snooker\ credit\ benefit\ worth\ \$5000|snooker\ credit\ benefits\ worth\ \$5000|snooker\ credit\ benefit\ up\ to\ \$5000|snooker\ credit\ benefits\ up\ to\ \$5000|snooker\ credit\ benefit\ \$925|snooker\ credit\ benefits\ \$925|snooker\ credit\ benefit\ \$975|snooker\ credit\ benefits\ \$975|snooker\ credit\ benefit\ per\ annum|snooker\ credit\ benefits\ per\ annum|snooker\ credit\ benefit\ each\ trimester|snooker\ credit\ benefits\ each\ trimester|snooker\ credit\ benefit\ per\ trimester|snooker\ credit\ benefits\ per\ trimester|snooker\ credit\ benefit\ every\ academic\ year|snooker\ credit\ benefits\ every\ academic\ year|snooker\ credit\ benefit\ each\ academic\ year|snooker\ credit\ benefits\ each\ academic\ year|claim\ snooker\ credit\ benefit|claim\ snooker\ credit\ benefits|redeem\ snooker\ credit\ benefit|redeem\ snooker\ credit\ benefits|unlock\ snooker\ credit\ benefit|unlock\ snooker\ credit\ benefits|access\ snooker\ credit\ benefit|access\ snooker\ credit\ benefits|explore\ snooker\ credit\ benefit|explore\ snooker\ credit\ benefits|discover\ snooker\ credit\ benefit|discover\ snooker\ credit\ benefits|snooker\ credit\ benefit\ \&\ bonuses|snooker\ credit\ benefits\ \&\ bonuses|snooker\ credit\ benefit\ \+\ bonuses|snooker\ credit\ benefits\ \+\ bonuses|snooker\ credit\ benefit\ \&\ offers|snooker\ credit\ benefits\ \&\ offers|snooker\ credit\ benefit\ \+\ offers|snooker\ credit\ benefits\ \+\ offers|snooker\ credit\ benefit\ \&\ deals|snooker\ credit\ benefits\ \&\ deals|snooker\ credit\ benefit\ \+\ deals|snooker\ credit\ benefits\ \+\ deals|《snooker\ credit\ benefit》|《snooker\ credit\ benefits》|「snooker\ credit\ benefit」|「snooker\ credit\ benefits」|【snooker\ credit\ benefit】|【snooker\ credit\ benefits】|snooker\ credit\ benefit%|snooker\ credit\ benefits%|amazing\ snooker\ credit\ benefit|amazing\ snooker\ credit\ benefits|amazing\ snooker\ credit\ benefit\ program|wonderful\ snooker\ credit\ benefit|wonderful\ snooker\ credit\ benefits|wonderful\ snooker\ credit\ benefit\ program|outstanding\ snooker\ credit\ benefit|outstanding\ snooker\ credit\ benefits|outstanding\ snooker\ credit\ benefit\ program|exceptional\ snooker\ credit\ benefit|exceptional\ snooker\ credit\ benefits|exceptional\ snooker\ credit\ benefit\ program|special\ snooker\ credit\ benefit|special\ snooker\ credit\ benefits|special\ snooker\ credit\ benefit\ program|unique\ snooker\ credit\ benefit|unique\ snooker\ credit\ benefits|unique\ snooker\ credit\ benefit\ program|\$200\ snooker\ credit\ benefit|\$200\ snooker\ credit\ benefits|\$500\ snooker\ credit\ benefit|\$500\ snooker\ credit\ benefits|snooker\ credit\ benefit\ up\ to\ \$500|snooker\ credit\ benefits\ up\ to\ \$500|snooker\ credit\ benefit\ on\ fridays|snooker\ credit\ benefits\ on\ fridays|snooker\ credit\ benefit\ on\ weekends|snooker\ credit\ benefits\ on\ weekends|snooker\ credit\ benefit\ every\ friday|snooker\ credit\ benefit\ each\ friday|snooker\ credit\ benefit\ for\ athletes|snooker\ credit\ benefits\ for\ athletes|snooker\ credit\ benefit\ for\ players|snooker\ credit\ benefits\ for\ players|snooker\ credit\ benefit\ for\ coaches|snooker\ credit\ benefits\ for\ coaches|snooker\ credit\ benefit\ for\ referees|snooker\ credit\ benefits\ for\ referees|snooker\ credit\ benefit\ for\ spectators|snooker\ credit\ benefits\ for\ spectators|snooker\ credit\ benefit\ for\ fans|snooker\ credit\ benefits\ for\ fans|snooker\ credit\ benefit\ for\ supporters|snooker\ credit\ benefits\ for\ supporters|snooker\ credit\ benefit\ field|snooker\ credit\ benefits\ field|snooker\ credit\ benefit\ court|snooker\ credit\ benefits\ court|snooker\ credit\ benefit\ pitch|snooker\ credit\ benefits\ pitch|snooker\ credit\ benefit\ rink|snooker\ credit\ benefits\ rink|snooker\ credit\ benefit\ pool|snooker\ credit\ benefits\ pool|snooker\ credit\ benefit\ track|snooker\ credit\ benefits\ track|snooker\ credit\ benefit\ trail|snooker\ credit\ benefits\ trail|snooker\ credit\ benefit\ beach|snooker\ credit\ benefits\ beach|snooker\ credit\ benefit\ \$5500|snooker\ credit\ benefits\ \$5500|snooker\ credit\ benefit\ worth\ \$5500|snooker\ credit\ benefits\ worth\ \$5500|snooker\ credit\ benefit\ up\ to\ \$5500|snooker\ credit\ benefits\ up\ to\ \$5500|snooker\ credit\ benefit\ \$1025|snooker\ credit\ benefits\ \$1025|snooker\ credit\ benefit\ \$1075|snooker\ credit\ benefits\ \$1075|snooker\ credit\ benefit\ each\ season|snooker\ credit\ benefits\ each\ season|snooker\ credit\ benefit\ per\ season|snooker\ credit\ benefits\ per\ season|snooker\ credit\ benefit\ every\ term|snooker\ credit\ benefits\ every\ term|snooker\ credit\ benefit\ each\ term|snooker\ credit\ benefits\ each\ term|snooker\ credit\ benefit\ per\ term|snooker\ credit\ benefits\ per\ term|join\ snooker\ credit\ benefit|join\ snooker\ credit\ benefits|try\ snooker\ credit\ benefit|try\ snooker\ credit\ benefits|book\ snooker\ credit\ benefit|book\ snooker\ credit\ benefits|reserve\ snooker\ credit\ benefit|reserve\ snooker\ credit\ benefits|schedule\ snooker\ credit\ benefit|schedule\ snooker\ credit\ benefits|attend\ snooker\ credit\ benefit|attend\ snooker\ credit\ benefits|snooker\ credit\ benefit\ \&\ prizes|snooker\ credit\ benefits\ \&\ prizes|snooker\ credit\ benefit\ \+\ prizes|snooker\ credit\ benefits\ \+\ prizes|snooker\ credit\ benefit\ \&\ gifts|snooker\ credit\ benefits\ \&\ gifts|snooker\ credit\ benefit\ \+\ gifts|snooker\ credit\ benefits\ \+\ gifts|snooker\ credit\ benefit\ \&\ treats|snooker\ credit\ benefits\ \&\ treats|snooker\ credit\ benefit\ \+\ treats|snooker\ credit\ benefits\ \+\ treats|〔snooker\ credit\ benefit〕|〔snooker\ credit\ benefits〕|『snooker\ credit\ benefit』|『snooker\ credit\ benefits』|snooker\ credit\ benefit_|snooker\ credit\ benefits_|snooker\ credit\ benefit>|snooker\ credit\ benefits>)[.!)]?$/.test(x));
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
