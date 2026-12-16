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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ladderball\ pass\ benefit|ladderball\ pass\ benefit\ program|ladderball\ pass\ provided\ benefit|ladderball\ pass\ allowance\ benefit|ladderball\ pass\ stipend\ benefit|ladderball\ pass\ coverage\ benefit|ladderball\ pass\ perk\ benefit\ program|ladderball\ pass\ access\ benefit\ program|ladderball\ pass\ benefit\ provided|employee\ ladderball\ pass\ benefit|ladderball\ pass\ benefit\ program\ provided|ladderball\ pass\ benefits|ladderball\ pass\ benefit\ included|ladderball\ pass\ benefit\ package|includes\ ladderball\ pass\ benefit|free\ ladderball\ pass\ benefit|ladderball\ pass\ benefit\-program|ladderball\-pass\ benefit\-program|ladderball\ pass\ benefit\ plan|ladderball\ pass\ benefit\ offered|ladderball\ pass\ benefits\ program|ladderball\ pass\-benefit|ladderball\-pass\ benefit|ladderball\-pass\-benefit|ladderball\ pass\-benefit\ program|ladderball\ pass\ benefits\ package|employee\ ladderball\ pass\ benefits|ladderball\ pass\ benefits\ included|ladderball\-pass\ benefits|ladderball\ pass\ benefits\ plan|ladderball\ pass\ benefits\ offered|includes\ ladderball\ pass\ benefits|free\ ladderball\ pass\ benefits|a\ ladderball\ pass\ benefit|the\ ladderball\ pass\ benefit|\(ladderball\ pass\ benefit\)|ladderball\ pass\ benefit\?|ladderball\ pass\ benefit:|ladderball–pass\ benefit|a\ ladderball\ pass\ benefits|the\ ladderball\ pass\ benefits|free\ ladderball\ pass\ benefits\ program|includes\ ladderball\ pass\ benefit\ program|free\ ladderball\ pass\ benefit\ program|ladderball\ pass\ benefit\ available|ladderball\ pass\ benefits\ available|our\ ladderball\ pass\ benefit|with\ ladderball\ pass\ benefit|ladderball\ pass–benefit|ladderball\ pass\ benefit\ for\ employees|ladderball\ pass\ benefits\ for\ employees|ladderball\ pass\ benefit\ for\ staff|ladderball\ pass\ benefits\ for\ staff|ladderball\ pass\ benefit\ for\ all\ staff|ladderball\ pass\ benefits\ for\ all\ staff|ladderball—pass\ benefit|ladderball\ pass—benefit|ladderball—pass\ benefits|ladderball\ pass—benefits|ladderball–pass\ benefits|ladderball\ pass–benefits|ladderball\ pass\-benefits|ladderball\-pass\-benefits|ladderball\ pass\-benefits\ program|ladderball\-pass\ benefits\ program|ladderball\ pass\ benefit\ for\ all\ employees|ladderball\ pass\ benefits\ for\ all\ employees|ladderball\-pass\ benefit\ program|ladderball\-pass\ benefit\ plan|ladderball\-pass\ benefits\ plan|ladderball\ pass\ benefit\ programs|ladderball\ pass\ benefits\ programs|ladderball\ pass\ benefits\-program|ladderball–pass\ benefit\ program|ladderball—pass\ benefit\ program|a\ ladderball\ pass\ benefit\ program|the\ ladderball\ pass\ benefit\ program|a\ ladderball\ pass\ benefits\ program|ladderball–pass–benefit|ladderball–pass–benefits|ladderball—pass—benefit|ladderball\ pass\ benefit\ for\ team|ladderball\ pass\ benefits\ for\ team|ladderball\ pass\ benefit\ for\ the\ team|ladderball\ pass\ benefits\ for\ the\ team|including\ ladderball\ pass\ benefit|including\ ladderball\ pass\ benefits|includes\ a\ ladderball\ pass\ benefit|includes\ the\ ladderball\ pass\ benefit|including\ a\ ladderball\ pass\ benefit|including\ the\ ladderball\ pass\ benefit|your\ ladderball\ pass\ benefit|ladderball\ pass\ benefit\ packages|ladderball\ pass\ benefit\ plans|ladderball\ pass\ benefits\ packages|ladderball\ pass\ benefits\ plans|ladderball\ pass\ benefit\ for\ everyone|ladderball\ pass\ benefits\ for\ everyone|ladderball\ pass\ benefit\ for\ members|ladderball\ pass\ benefit\ for\ workers|ladderball—pass—benefits|ladderball\ pass\ benefit\ for\ team\ members|ladderball\ pass\ benefit\ for\ colleagues|ladderball\ pass\ benefits\ for\ colleagues|ladderball\ pass\ benefit\ for\ teammates|ladderball\ pass\ benefits\ for\ teammates|ladderball\ pass\ benefits\ for\ workers|ladderball\ pass\ benefit\ for\ all\ workers|ladderball\ pass\ benefit\ for\ personnel|ladderball\ pass\ benefits\ for\ personnel|ladderball\ pass\ benefits\ for\ all\ workers|ladderball\ pass\ benefits\ for\ all\ members|ladderball\ pass\ benefit\ for\ all\ members|ladderball\ pass\ benefit\ program\ for\ employees|ladderball\ pass\ benefits\ program\ for\ employees|ladderball\ pass\ benefit\ plan\ for\ staff|ladderball\ pass\ benefits\ plan\ for\ staff|ladderball\ pass\ benefit\ program\ for\ staff|ladderball\ pass\ benefit\ plan\ for\ employees|ladderball\ pass\ benefits\ program\ for\ staff|ladderball\ pass\ benefits\ plan\ for\ employees|ladderball\ pass\ benefit\ for\ our\ staff|ladderball\ pass\ benefits\ for\ our\ staff|ladderball\ pass\ benefit\ for\ our\ team|ladderball\ pass\ benefits\ for\ our\ team|ladderball\ pass\ benefit\ for\ our\ employees|employee\ ladderball\ pass\ benefit\ program|employee\ ladderball\ pass\ benefits\ program|employee\ ladderball\ pass\ benefit\ plan|employees\ ladderball\ pass\ benefit\ program|staff\ ladderball\ pass\ benefit\ program|monthly\ ladderball\ pass\ benefit|monthly\ ladderball\ pass\ benefits|monthly\ ladderball\ pass\ benefit\ program|monthly\ ladderball\ pass\ benefits\ program|monthly\ ladderball\ pass\ benefit\ plan|monthly\ ladderball\ pass\ benefits\ plan|free\ ladderball\ pass\ benefit\ plan|free\ ladderball\ pass\ benefits\ plan|ladderball\ pass\ benefit\ plan\ provided|ladderball\ pass\ benefits\ plan\ provided|ladderball\ pass\ benefit\ package\ provided|our\ ladderball\ pass\ benefits|ladderball\-pass\ benefit\ for\ staff|ladderball\-pass\ benefits\ for\ staff|ladderball\-pass\ benefit\ for\ employees|ladderball\-pass\ benefit\ for\ team|ladderball\-pass\ benefit\ for\ all\ employees|ladderball\-pass\ benefit\ for\ all\ staff|ladderball\ pass\ benefit\ for\ contractors|ladderball\ pass\ benefits\ for\ contractors|ladderball\ pass\ benefit\ scheme|ladderball\ pass\ benefits\ scheme|a\ ladderball\-pass\-benefit|a\ ladderball\-pass\ benefit|a\ ladderball\ pass\-benefit|the\ ladderball\-pass\-benefit|the\ ladderball\-pass\ benefits|the\ ladderball\ pass\-benefits|the\ ladderball\-pass\-benefits|ladderball\-pass\ benefits\ programs|ladderball\-pass\-benefits\ programs|ladderball\ pass\-benefits\ programs|annual\ ladderball\ pass\ benefit|annual\ ladderball\ pass\ benefits|annual\ ladderball\ pass\ benefit\ program|annual\ ladderball\ pass\ benefit\ plan|ladderball\ pass\ benefit\ for\ interns|ladderball\ pass\ benefits\ for\ interns|ladderball\ pass\ benefit\ program\ for\ interns|generous\ ladderball\ pass\ benefit|generous\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ for\ you|ladderball\ pass\ benefits\ for\ you|with\ a\ ladderball\ pass\ benefit|with\ a\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ program\ for\ team|ladderball\ pass\ benefits\ program\ for\ team|ladderball\ pass\ benefit\ plan\ for\ team|ladderball\ pass\ benefits\ plan\ for\ team|ladderball\ pass\ benefit\ program\ for\ the\ team|ladderball\ pass\ benefit\ plan\ for\ the\ team|ladderball\ pass\ benefit\ program\ for\ our\ team|ladderball\ pass\ benefit\ plan\ for\ our\ team|ladderball\ pass\ benefit\ package\ for\ team|ladderball\ pass\ benefits\ package\ for\ team|ladderball\ pass\ benefit\ programs\ for\ team|ladderball\ pass\ benefit\ plans\ for\ team|ladderball\ pass\ benefit\ for\ new\ hires|ladderball\ pass\ benefits\ for\ new\ hires|ladderball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ ladderball\ pass\ benefit|quarterly\ ladderball\ pass\ benefits|quarterly\ ladderball\ pass\ benefit\ program|quarterly\ ladderball\ pass\ benefit\ plan|ladderball\ passs\ benefit|ladderball\ passs\ benefits|ladderball\ pass\ benefit\ monthly|ladderball\ pass\ benefits\ monthly|wellness\ ladderball\ pass\ benefit|ladderball\ pass\ benefit\.\.\.|ladderball\ pass\ benefit\ program\ for\ all\ employees|ladderball\ pass\ benefit\ plan\ for\ all\ staff|ladderball\ pass\ benefit\ package\ for\ employees|ladderball\ pass\ benefit\ program\ for\ contractors|ladderball\ pass\ benefit\ scheme\ for\ employees|ladderball\ pass\ benefit\ for\ all\ team\ members|ladderball\ pass\ benefit\ available\ for\ employees|ladderball\ pass\ benefit\ included\ for\ staff|ladderball\ pass\ benefit\ stipend|ladderball\ pass\ benefit\ of\ \$100|ladderball\ pass\ benefits\ program\ for\ all\ employees|ladderball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ ladderball\ pass\ benefit|free\ monthly\ ladderball\ pass\ benefits|monthly\ free\ ladderball\ pass\ benefit|free\ weekly\ ladderball\ pass\ benefit|free\ annual\ ladderball\ pass\ benefit|free\ quarterly\ ladderball\ pass\ benefit|weekly\ ladderball\ pass\ benefit|weekly\ ladderball\ pass\ benefits|daily\ ladderball\ pass\ benefit|daily\ ladderball\ pass\ benefits|generous\ ladderball\ pass\ benefit\ program|generous\ ladderball\ pass\ benefits\ program|generous\ ladderball\ pass\ benefit\ plan|generous\ ladderball\ pass\ benefit\ package|monthly\ ladderball\ pass\ benefit\ package|monthly\ ladderball\ pass\ benefits\ package|annual\ ladderball\ pass\ benefit\ package|quarterly\ ladderball\ pass\ benefit\ package|weekly\ ladderball\ pass\ benefit\ package|monthly\ ladderball\ pass\ stipend\ benefit|ladderball\ pass\ benefit\ entitlement|ladderball\ pass\ benefits\ entitlement|ladderball\ pass\ benefit\ offer|ladderball\ pass\ benefits\ offer|ladderball\ pass\ benefit\ perk|ladderball\ pass\ benefits\ perk|ladderball\ pass\ benefit\ available\ for\ staff|ladderball\ pass\ benefit\ \(included\)|ladderball\ pass\ benefits\ \(included\)|free\ ladderball\ pass\ benefit\ for\ staff|free\ ladderball\ pass\ benefits\ for\ staff|free\ ladderball\ pass\ benefit\ for\ employees|free\ ladderball\ pass\ benefits\ for\ employees|free\ ladderball\ pass\ benefit\ for\ team|free\ ladderball\ pass\ benefit\ for\ all\ staff|free\ ladderball\ pass\ benefit\ for\ our\ staff|free\ ladderball\ pass\ benefit\ for\ our\ team|our\ ladderball\ pass\ benefit\ program|our\ ladderball\ pass\ benefits\ program|our\ ladderball\ pass\ benefit\ plan|our\ ladderball\ pass\ benefits\ plan|our\ ladderball\ pass\ benefit\ package|our\ ladderball\ pass\ benefits\ package|your\ ladderball\ pass\ benefit\ program|your\ ladderball\ pass\ benefit\ plan|ladderball\ pass\ benefit\ for\ remote\ staff|ladderball\ pass\ benefits\ for\ remote\ staff|ladderball\ pass\ benefit\ for\ remote\ employees|ladderball\ pass\ benefits\ for\ remote\ employees|ladderball\ pass\ benefit\ for\ remote\ team|ladderball\ pass\ benefit\ for\ remote\ workers|ladderball\ pass\ benefit\ for\ remote\ team\ members|remote\ ladderball\ pass\ benefit|remote\ ladderball\ pass\ benefits|remote\ ladderball\ pass\ benefit\ program|ladderball\ pass\ benefit\ for\ hybrid\ staff|ladderball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ ladderball\ pass\ benefit|ladderball\ pass\ benefit\ for\ on\-site\ staff|staff\ ladderball\ pass\ benefit|staff\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ schemes|ladderball\ pass\ benefits\ schemes|ladderball\ pass\ benefit\ of\ \$50|ladderball\ pass\ benefits\ of\ \$50|ladderball\ pass\ benefit\ of\ \$25|ladderball\ pass\ benefit\ of\ \$200|monthly\ free\ ladderball\ pass\ benefits|free\ monthly\ ladderball\ pass\ benefit\ program|with\ ladderball\ pass\ benefits|with\ the\ ladderball\ pass\ benefit|with\ the\ ladderball\ pass\ benefits|our\ ladderball\ pass\ benefit\ for\ staff|our\ ladderball\ pass\ benefits\ for\ staff|our\ ladderball\ pass\ benefit\ for\ employees|our\ ladderball\ pass\ benefit\ for\ team|your\ ladderball\ pass\ benefit\ for\ staff|ladderball\ pass\ benefits\ provided|ladderball\ pass\ benefit\ provided\ for\ staff|weekly\ ladderball\ pass\ benefit\ program|weekly\ ladderball\ pass\ benefits\ program|weekly\ ladderball\ pass\ benefit\ plan|daily\ ladderball\ pass\ benefit\ program|ladderball\ pass\ benefit\ for\ part\-timers|ladderball\ pass\ benefits\ for\ part\-timers|ladderball\ pass\ benefit\ for\ part\-time\ staff|ladderball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ ladderball\ pass\ benefit|complimentary\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ for\ vendors|ladderball\ pass\ benefits\ for\ vendors|ladderball\ pass\ benefit\ onsite|ladderball\ pass\ benefits\ onsite|ladderball\ pass\ benefit\ on\-site|ladderball\ pass\ benefit\ for\ seasonal\ staff|ladderball\ pass\ benefits\ for\ seasonal\ staff|ladderball\ pass\ benefit\ for\ temporary\ staff|ladderball\ pass\ benefits\ for\ temporary\ staff|ladderball\ pass\ benefit\ for\ contract\ staff|ladderball\ pass\ benefits\ for\ contract\ staff|ladderball\ pass\ benefits\ for\ on\-site\ staff|ladderball\ pass\ benefits\ for\ on\-site\ employees|ladderball\ pass\ benefits\ for\ hybrid\ staff|ladderball\ pass\ benefits\ for\ hybrid\ employees|ladderball\ pass\ benefit\ for\ hybrid\ team|ladderball\ pass\ benefits\ for\ hybrid\ team|ladderball\ pass\ benefits\ for\ remote\ workers|ladderball\ pass\ benefit\ for\ on\-site\ team|ladderball\ pass\ benefits\ for\ on\-site\ team|ladderball\ pass\ benefit\ for\ on\-site\ workers|ladderball\ pass\ benefits\ for\ on\-site\ workers|ladderball\ pass\ benefit\ included\ for\ everyone|ladderball\ pass\ benefits\ included\ for\ everyone|ladderball\ pass\ benefit\ \(free\)|ladderball\ pass\ benefits\ \(free\)|ladderball\ pass\ benefit\ for\ seasonal\ employees|ladderball\ pass\ benefit\ for\ temporary\ employees|seasonal\ ladderball\ pass\ benefit|temporary\ ladderball\ pass\ benefit|ladderball\ pass\ benefit\ for\ seasonal\ workers|ladderball\ pass\ benefits\ for\ seasonal\ workers|ladderball\ pass\ benefit\ for\ contract\ workers|ladderball\ pass\ benefits\ for\ contract\ workers|ladderball\ pass\ benefit\ for\ hybrid\ workers|ladderball\ pass\ benefits\ for\ hybrid\ workers|ladderball\ pass\ benefit\ options|ladderball\ pass\ benefits\ options|ladderball\ pass\ benefit\ option|ladderball\ pass\ benefit\ for\ volunteers|ladderball\ pass\ benefits\ for\ volunteers|ladderball\ pass\ benefits\?|ladderball\ pass\ benefits:|ladderball\ pass\ benefits\.|ladderball\ pass\ benefits!|ladderball\ pass\ benefits\)|ladderball\ pass\ benefit\ included\ for\ all|employees\ ladderball\ pass\ benefit|employees\ ladderball\ pass\ benefits|a\ ladderball\ pass\ benefit\ for\ employees|a\ ladderball\ pass\ benefit\ for\ staff|the\ ladderball\ pass\ benefit\ for\ employees|the\ ladderball\ pass\ benefit\ for\ staff|ladderball\ pass\ benefit\ for\ the\ whole\ team|ladderball\ pass\ benefits\ for\ the\ whole\ team|ladderball\ pass\ benefit\ for\ everybody|ladderball\ pass\ benefits\ for\ everybody|paid\ ladderball\ pass\ benefit|paid\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ reimbursement|ladderball\ pass\ benefits\ reimbursement|ladderball\ pass\ benefit\ for\ new\ staff|ladderball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ ladderball\ pass\ benefit|includes\ generous\ ladderball\ pass\ benefit|ladderball\ pass\ benefit\ for\ new\ employees|ladderball\ pass\ benefits\ for\ new\ employees|ladderball\ pass\ benefit\ for\ all|ladderball\ pass\ benefits\ for\ all|ladderball\ pass\ benefit\ for\ the\ staff|ladderball\ pass\ benefits\ for\ the\ staff|ladderball\ pass\ benefit\ for\ the\ employees|ladderball\ pass\ benefits\ for\ the\ employees|ladderball\ pass\ benefit\ for\ people|ladderball\ pass\ benefits\ for\ people|ladderball\ pass\ benefit\ for\ the\ office|ladderball\ pass\ benefits\ for\ the\ office|offers\ ladderball\ pass\ benefit|offers\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ at\ no\ cost|ladderball\ pass\ benefits\ at\ no\ cost|ladderball\ pass\ benefit\ annually|ladderball\ pass\ benefits\ annually|ladderball\ pass\ benefit\ yearly|ladderball\ pass\ benefits\ yearly|ladderball\ pass\ benefit\ for\ staff\ members|ladderball\ pass\ benefits\ for\ staff\ members|ladderball\ pass\ benefit\ of\ \$75|ladderball\ pass\ benefit\ of\ \$150|ladderball\ pass\ benefit\ of\ \$1000|yearly\ ladderball\ pass\ benefit|yearly\ ladderball\ pass\ benefits|we\ offer\ a\ ladderball\ pass\ benefit|we\ offer\ ladderball\ pass\ benefit|ladderball\ pass\ benefit\ applies|ladderball\ pass\ benefits\ apply|ladderball\ pass\ benefit\ eligibility|ladderball\ pass\ benefits\ eligibility|ladderball\ pass\ benefit\ for\ freelancers|ladderball\ pass\ benefits\ for\ freelancers|ladderball\ pass\ benefit\ for\ gig\ workers|ladderball\ pass\ benefit\ for\ shift\ workers|ladderball\ pass\ benefit\ for\ night\ staff|ladderball\ pass\ benefit\ for\ weekend\ staff|ladderball\ pass\ benefit\ for\ hourly\ staff|ladderball\ pass\ benefit\ for\ managers|ladderball\ pass\ benefit\ for\ directors|ladderball\ pass\ benefit\ for\ drivers|ladderball\ pass\ benefit\ for\ nurses|ladderball\ pass\ benefit\ for\ trainees|ladderball\ pass\ benefit\ for\ part\-time\ workers|ladderball\ pass\ benefits\ for\ part\-time\ workers|ladderball\ pass\ benefit\ for\ full\-time\ workers|ladderball\ pass\ benefits\ for\ full\-time\ workers|ladderball\ pass\ benefit\ for\ our\ contractors|ladderball\ pass\ benefits\ for\ our\ contractors|ladderball\ pass\ benefit\ of\ \$250|ladderball\ pass\ benefit\ of\ \$300|ladderball\ pass\ benefit\ worth\ \$100|ladderball\ pass\ benefit\ worth\ \$500|ladderball\ pass\ benefit\ up\ to\ \$100|ladderball\ pass\ benefits\ up\ to\ \$100|ladderball\ pass\ benefit\ \(monthly\)|ladderball\ pass\ benefits\ \(monthly\)|ladderball\ pass\ benefit\ \(remote\)|ladderball\ pass\ benefit\ \(for\ employees\)|ladderball\ pass\ benefit\ subsidy|ladderball\ pass\ benefit\ discount|ladderball\ pass\ benefit\ voucher|subsidized\ ladderball\ pass\ benefit|subsidized\ ladderball\ pass\ benefits|company\ ladderball\ pass\ benefit|company\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ –\ program|ladderball\ pass\ benefit\ –\ included|ladderball\ pass\ benefit!!|ladderball\ pass\ benefits!!|ladderball\ pass\ benefit!\?|ladderball\ pass\ benefit\ for\ students|ladderball\ pass\ benefits\ for\ students|ladderball\ pass\ benefit\ for\ learners|ladderball\ pass\ benefits\ for\ learners|ladderball\ pass\ benefit\ for\ pupils|ladderball\ pass\ benefit\ for\ teachers|ladderball\ pass\ benefit\ for\ parents|ladderball\ pass\ benefit\ for\ graduates|ladderball\ pass\ benefit\ for\ alumni|ladderball\ pass\ benefit\ for\ a\ student|student\ ladderball\ pass\ benefit|student\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ credit|ladderball\ pass\ benefits\ credit|ladderball\ pass\ benefit\ credits|ladderball\ pass\ benefit\ worth\ \$250|ladderball\ pass\ benefits\ worth\ \$250|ladderball\ pass\ benefit\ worth\ \$50|ladderball\ pass\ benefit\ worth\ \$200|ladderball\ pass\ benefit\ worth\ \$75|ladderball\ pass\ benefit\ worth\ \$150|ladderball\ pass\ benefit\ of\ \$500|ladderball\ pass\ benefits\ of\ \$500|ladderball\ pass\ benefit\ up\ to\ \$250|ladderball\ pass\ benefits\ up\ to\ \$250|ladderball\ pass\ benefit\ allowance|ladderball\ pass\ benefits\ allowance|ladderball\ pass\ benefit\ cashback|ladderball\ pass\ benefit\ rebate|ladderball\ pass\ benefit\ refund|ladderball\ pass\ benefit\-programs|ladderball\ pass\ benefits\-programs|ladderball\ pass\ benefit\-plans|ladderball\ pass\ benefit\-packages|ladderball\ pass\ benefit–program|ladderball\ pass\ benefit–programs|ladderball\ pass\ benefit–plan|ladderball\ pass\ benefit–plans|ladderball\ pass\ benefit–package|ladderball\ pass\ benefit–packages|ladderball\ pass\ benefits–program|ladderball\ pass\ benefits–programs|ladderball\ pass\ benefit—program|ladderball\ pass\ benefit—programs|ladderball\ pass\ benefit—plan|ladderball\ pass\ benefit—package|ladderball\ pass\ benefit\ \(staff\)|ladderball\ pass\ benefits\ \(staff\)|ladderball\ pass\ benefit\ \(employees\)|ladderball\ pass\ benefit\ \(team\)|ladderball\ pass\ benefit\ \(all\ staff\)|ladderball\ pass\ benefit\ \(everyone\)|ladderball\ pass\ benefit\ \(for\ staff\)|no\ ladderball\ pass\ benefit|no\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ policy|ladderball\ pass\ benefits\ policy|ladderball\ pass\ benefit\ policies|ladderball\ pass\ benefits–plan|ladderball\ pass\ benefits–plans|ladderball\ pass\ benefits–package|ladderball\ pass\ benefits–packages|ladderball\ pass\ benefits—program|ladderball\ pass\ benefits—programs|ladderball\ pass\ benefits—plan|ladderball\ pass\ benefits—plans|ladderball\ pass\ benefits—package|ladderball\ pass\ benefits—packages|ladderball\ pass\ benefit—plans|ladderball\ pass\ benefit—packages|ladderball\ pass\ benefit\-perk|ladderball\ pass\ benefit\-perks|ladderball\ pass\ benefits\-perk|ladderball\ pass\ benefit\-scheme|ladderball\ pass\ benefit\-schemes|ladderball\ pass\ benefit\-option|ladderball\ pass\ benefit\-options|ladderball\ pass\ benefit\-policy|ladderball\ pass\ benefit\-policies|ladderball\ pass\ benefit\-entitlement|ladderball\ pass\ benefit\-reimbursement|ladderball\ pass\ benefit\-stipend|ladderball\ pass\ benefit\-allowance|a\ ladderball\ pass\ benefit\ plan|a\ ladderball\ pass\ benefit\ plans|a\ ladderball\ pass\ benefit\ package|a\ ladderball\ pass\ benefit\ packages|a\ ladderball\ pass\ benefits\ plan|a\ ladderball\ pass\ benefits\ package|a\ ladderball\ pass\ benefit\ perk|a\ ladderball\ pass\ benefit\ scheme|a\ ladderball\ pass\ benefit\ policy|the\ ladderball\ pass\ benefit\ plan|the\ ladderball\ pass\ benefit\ package|the\ ladderball\ pass\ benefits\ plan|the\ ladderball\ pass\ benefits\ package|the\ ladderball\ pass\ benefit\ perk|the\ ladderball\ pass\ benefit\ scheme|ladderball\ pass\ benefit\ today|ladderball\ pass\ benefits\ today|ladderball\ pass\ benefit\ now|ladderball\ pass\ benefits\ now|ladderball\ pass\ benefit\ plan\ today|ladderball\ pass\ benefit\ program\ today|ladderball\ pass\ benefit\ of\ \$400|ladderball\ pass\ benefits\ of\ \$400|ladderball\ pass\ benefit\ worth\ \$400|ladderball\ pass\ benefits\ worth\ \$400|ladderball\ pass\ benefit\ up\ to\ \$400|ladderball\ pass\ benefits\ up\ to\ \$400|ladderball\ pass\ benefit\ of\ \$600|ladderball\ pass\ benefits\ of\ \$600|ladderball\ pass\ benefit\ worth\ \$600|ladderball\ pass\ benefits\ worth\ \$600|ladderball\ pass\ benefit\ up\ to\ \$600|ladderball\ pass\ benefits\ up\ to\ \$600|ladderball\ pass\ benefit\ of\ \$800|ladderball\ pass\ benefits\ of\ \$800|ladderball\ pass\ benefit\ worth\ \$800|ladderball\ pass\ benefits\ worth\ \$800|ladderball\ pass\ benefit\ up\ to\ \$800|ladderball\ pass\ benefits\ up\ to\ \$800|ladderball\ pass\ benefit\ for\ dads|ladderball\ pass\ benefits\ for\ dads|ladderball\ pass\ benefit\ for\ fathers|ladderball\ pass\ benefits\ for\ fathers|ladderball\ pass\ benefits\ for\ parents|ladderball\ pass\ benefit\ for\ crew|ladderball\ pass\ benefits\ for\ crew|ladderball\ pass\ benefit\ for\ aides|ladderball\ pass\ benefits\ for\ aides|ladderball\ pass\ benefit\ for\ temps|ladderball\ pass\ benefits\ for\ temps|ladderball\ pass\ benefit\ for\ helpers|ladderball\ pass\ benefits\ for\ helpers|ladderball\ pass\ benefit\ for\ apprentices|ladderball\ pass\ benefits\ for\ apprentices|ladderball\ pass\ benefit\ for\ applicants|ladderball\ pass\ benefits\ for\ applicants|ladderball\ pass\ benefit\ for\ candidates|ladderball\ pass\ benefits\ for\ candidates|ladderball\ pass\ benefit\ for\ executives|ladderball\ pass\ benefits\ for\ executives|ladderball\ pass\ benefit\ bonus|ladderball\ pass\ benefits\ bonus|ladderball\ pass\ benefit\ grant|ladderball\ pass\ benefits\ grant|ladderball\ pass\ benefit\ points|ladderball\ pass\ benefits\ points|ladderball\ pass\ benefit\ reward|ladderball\ pass\ benefits\ reward|ladderball\ pass\ benefit\ coverage|ladderball\ pass\ benefits\ coverage|ladderball\ pass\ benefit\ fund|ladderball\ pass\ benefits\ fund|ladderball\ pass\ benefit\ support|ladderball\ pass\ benefits\ support|additional\ ladderball\ pass\ benefit|additional\ ladderball\ pass\ benefits|extra\ ladderball\ pass\ benefit|extra\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ \$400|ladderball\ pass\ benefits\ \$400|ladderball\ pass\ benefit\ \$600|ladderball\ pass\ benefits\ \$600|ladderball\ pass\ benefit\ \$800|ladderball\ pass\ benefits\ \$800|ladderball\ pass\ benefit\ \$900|ladderball\ pass\ benefits\ \$900|ladderball\ pass\ benefit\ of\ \$900|ladderball\ pass\ benefits\ of\ \$900|ladderball\ pass\ benefit\ worth\ \$900|ladderball\ pass\ benefits\ worth\ \$900|ladderball\ pass\ benefit\ up\ to\ \$900|ladderball\ pass\ benefits\ up\ to\ \$900|ladderball\ pass\ benefit\ for\ moms|ladderball\ pass\ benefits\ for\ moms|ladderball\ pass\ benefit\ for\ mothers|ladderball\ pass\ benefits\ for\ mothers|ladderball\ pass\ benefit\ for\ kids|ladderball\ pass\ benefits\ for\ kids|ladderball\ pass\ benefit\ for\ children|ladderball\ pass\ benefits\ for\ children|ladderball\ pass\ benefit\ for\ seniors|ladderball\ pass\ benefits\ for\ seniors|ladderball\ pass\ benefit\ for\ retirees|ladderball\ pass\ benefits\ for\ retirees|ladderball\ pass\ benefit\ for\ veterans|ladderball\ pass\ benefits\ for\ veterans|ladderball\ pass\ benefit\ for\ spouses|ladderball\ pass\ benefits\ for\ spouses|ladderball\ pass\ benefit\ for\ partners|ladderball\ pass\ benefits\ for\ partners|ladderball\ pass\ benefit\ for\ families|ladderball\ pass\ benefits\ for\ families|ladderball\ pass\ benefit\ for\ dependents|ladderball\ pass\ benefits\ for\ dependents|ladderball\ pass\ benefit\ card|ladderball\ pass\ benefits\ card|ladderball\ pass\ benefit\ pass|ladderball\ pass\ benefits\ pass|ladderball\ pass\ benefit\ access|ladderball\ pass\ benefits\ access|ladderball\ pass\ benefit\ entry|ladderball\ pass\ benefits\ entry|ladderball\ pass\ benefit\ \$1000|ladderball\ pass\ benefits\ \$1000|ladderball\ pass\ benefit\ worth\ \$1000|ladderball\ pass\ benefits\ worth\ \$1000|ladderball\ pass\ benefit\ up\ to\ \$1000|ladderball\ pass\ benefits\ up\ to\ \$1000|ladderball\ pass\ benefit\ \$125|ladderball\ pass\ benefits\ \$125|ladderball\ pass\ benefit\ \$175|ladderball\ pass\ benefits\ \$175|ladderball\ pass\ benefit\ for\ grandparents|ladderball\ pass\ benefits\ for\ grandparents|ladderball\ pass\ benefit\ for\ toddlers|ladderball\ pass\ benefits\ for\ toddlers|ladderball\ pass\ benefit\ for\ infants|ladderball\ pass\ benefits\ for\ infants|ladderball\ pass\ benefit\ for\ babies|ladderball\ pass\ benefits\ for\ babies|ladderball\ pass\ benefit\ for\ teens|ladderball\ pass\ benefits\ for\ teens|ladderball\ pass\ benefit\ for\ teenagers|ladderball\ pass\ benefits\ for\ teenagers|ladderball\ pass\ benefit\ for\ adults|ladderball\ pass\ benefits\ for\ adults|ladderball\ pass\ benefit\ for\ women|ladderball\ pass\ benefits\ for\ women|ladderball\ pass\ benefit\ for\ men|ladderball\ pass\ benefits\ for\ men|ladderball\ pass\ benefit\ for\ girls|ladderball\ pass\ benefits\ for\ girls|ladderball\ pass\ benefit\ for\ boys|ladderball\ pass\ benefits\ for\ boys|ladderball\ pass\ benefit\ ticket|ladderball\ pass\ benefits\ ticket|ladderball\ pass\ benefits\ voucher|ladderball\ pass\ benefit\ membership|ladderball\ pass\ benefits\ membership|ladderball\ pass\ benefit\ subscription|ladderball\ pass\ benefits\ subscription|ladderball\ pass\ benefit\ \$1500|ladderball\ pass\ benefits\ \$1500|ladderball\ pass\ benefit\ worth\ \$1500|ladderball\ pass\ benefits\ worth\ \$1500|ladderball\ pass\ benefit\ up\ to\ \$1500|ladderball\ pass\ benefits\ up\ to\ \$1500|ladderball\ pass\ benefit\ \$225|ladderball\ pass\ benefits\ \$225|ladderball\ pass\ benefit\ \$275|ladderball\ pass\ benefits\ \$275|ladderball\ pass\ benefit\ is\ included|ladderball\ pass\ benefits\ are\ included|ladderball\ pass\ benefit\ is\ provided|ladderball\ pass\ benefits\ are\ provided|ladderball\ pass\ benefit\ \-\ included|ladderball\ pass\ benefits\ \-\ included|ladderball\ pass\ benefit\ \-\ provided|ladderball\ pass\ benefits\ \-\ provided|a\ monthly\ ladderball\ pass\ benefit|a\ monthly\ ladderball\ pass\ benefits|the\ monthly\ ladderball\ pass\ benefit|ladderball\ pass\ benefit\ per\ month|ladderball\ pass\ benefits\ per\ month|ladderball\ pass\ benefit\ per\ year|ladderball\ pass\ benefits\ per\ year|ladderball\ pass\ benefit\ \(worth\ \$100\)|ladderball\ pass\ benefits\ \(worth\ \$100\)|ladderball\ pass\ benefit\ \&\ more|ladderball\ pass\ benefits\ \&\ more|ladderball\ pass\ benefit\ from\ day\ one|ladderball\ pass\ benefits\ from\ day\ one|ladderball\ pass\ benefit\ for\ every\ employee|ladderball\ pass\ benefits\ for\ every\ employee|ladderball\ pass\ benefit\ for\ each\ employee|ladderball\ pass\ benefits\ for\ each\ employee|ladderball\ pass\ benefit\ for\ every\ worker|ladderball\ pass\ benefits\ for\ every\ worker|ladderball\ pass\ benefit\ for\ each\ worker|ladderball\ pass\ benefits\ for\ each\ worker|ladderball\ pass\ benefit\ for\ employee|ladderball\ pass\ benefits\ for\ employee|ladderball\ pass\ benefit\ for\ worker|ladderball\ pass\ benefits\ for\ worker|ladderball\ pass\ benefit\ for\ all\ the\ staff|ladderball\ pass\ benefits\ for\ all\ the\ staff|ladderball\ pass\ benefit\ for\ all\ the\ employees|ladderball\ pass\ benefits\ for\ all\ the\ employees|ladderball\ pass\ benefit\ perks|ladderball\ pass\ benefits\ perks|ladderball\ pass\ benefit\ weekly|ladderball\ pass\ benefits\ weekly|ladderball\ pass\ benefit\ \$700|ladderball\ pass\ benefits\ \$700|ladderball\ pass\ benefit\ \$500|ladderball\ pass\ benefits\ \$500|ladderball\ pass\ benefit\ worth\ \$950|ladderball\ pass\ benefits\ worth\ \$950|ladderball\ pass\ benefit\ worth\ \$700|ladderball\ pass\ benefits\ worth\ \$700|ladderball\ pass\ benefit\ up\ to\ \$700|ladderball\ pass\ benefits\ up\ to\ \$700|ladderball\ pass\ benefit\ for\ sons|ladderball\ pass\ benefits\ for\ sons|ladderball\ pass\ benefit\ for\ daughters|ladderball\ pass\ benefits\ for\ daughters|ladderball\ pass\ benefit\ for\ siblings|ladderball\ pass\ benefits\ for\ siblings|ladderball\ pass\ benefit\ for\ brothers|ladderball\ pass\ benefits\ for\ brothers|ladderball\ pass\ benefit\ for\ sisters|ladderball\ pass\ benefits\ for\ sisters|ladderball\ pass\ benefit\ for\ husbands|ladderball\ pass\ benefits\ for\ husbands|ladderball\ pass\ benefit\ for\ wives|ladderball\ pass\ benefits\ for\ wives|ladderball\ pass\ benefit\ for\ grandchildren|ladderball\ pass\ benefits\ for\ grandchildren|ladderball\ pass\ benefit\ for\ nieces|ladderball\ pass\ benefits\ for\ nieces|ladderball\ pass\ benefit\ for\ nephews|ladderball\ pass\ benefits\ for\ nephews|ladderball\ pass\ benefit\ for\ uncles|ladderball\ pass\ benefits\ for\ uncles|ladderball\ pass\ benefit\ for\ aunts|ladderball\ pass\ benefits\ for\ aunts|ladderball\ pass\ benefit\ for\ cousins|ladderball\ pass\ benefits\ for\ cousins|ladderball\ pass\ benefit\ wallet|ladderball\ pass\ benefits\ wallet|ladderball\ pass\ benefit\ gift|ladderball\ pass\ benefits\ gift|ladderball\ pass\ benefit\ coupon|ladderball\ pass\ benefits\ coupon|ladderball\ pass\ benefit\ deal|ladderball\ pass\ benefits\ deal|ladderball\ pass\ benefit\ credit\ card|ladderball\ pass\ benefits\ credit\ card|ladderball\ pass\ benefit\ gift\ card|ladderball\ pass\ benefits\ gift\ card|ladderball\ pass\ benefit\ \$2000|ladderball\ pass\ benefits\ \$2000|ladderball\ pass\ benefit\ worth\ \$2000|ladderball\ pass\ benefits\ worth\ \$2000|ladderball\ pass\ benefit\ up\ to\ \$2000|ladderball\ pass\ benefits\ up\ to\ \$2000|ladderball\ pass\ benefit\ \$325|ladderball\ pass\ benefits\ \$325|ladderball\ pass\ benefit\ \$375|ladderball\ pass\ benefits\ \$375|ladderball\ pass\ benefit…|ladderball\ pass\ benefits…|ladderball\ pass\ benefit\ …|ladderball\ pass\ benefits\ …|ladderball\ pass\ benefit\-|ladderball\ pass\ benefits\-|ladderball\ pass\ benefit\ \-|ladderball\ pass\ benefits\ \-|ladderball\ pass\ benefit–|ladderball\ pass\ benefits–|ladderball\ pass\ benefit—|ladderball\ pass\ benefits—|ladderball\ pass\ benefit\ wallet\ for\ employees|ladderball\ pass\ benefits\ wallet\ for\ employees|ladderball\ pass\ benefit\ wallet\ for\ staff|ladderball\ pass\ benefits\ wallet\ for\ staff|ladderball\ pass\ benefit\ for\ in\-laws|ladderball\ pass\ benefits\ for\ in\-laws|ladderball\ pass\ benefit\ for\ stepchildren|ladderball\ pass\ benefits\ for\ stepchildren|ladderball\ pass\ benefit\ for\ stepkids|ladderball\ pass\ benefits\ for\ stepkids|ladderball\ pass\ benefit\ for\ foster\ children|ladderball\ pass\ benefits\ for\ foster\ children|ladderball\ pass\ benefit\ for\ adopted\ children|ladderball\ pass\ benefits\ for\ adopted\ children|ladderball\ pass\ benefit\ for\ godchildren|ladderball\ pass\ benefits\ for\ godchildren|ladderball\ pass\ benefit\ for\ grandsons|ladderball\ pass\ benefits\ for\ grandsons|ladderball\ pass\ benefit\ for\ granddaughters|ladderball\ pass\ benefits\ for\ granddaughters|ladderball\ pass\ benefit\ for\ great\-grandchildren|ladderball\ pass\ benefits\ for\ great\-grandchildren|ladderball\ pass\ benefit\ for\ parents\-in\-law|ladderball\ pass\ benefits\ for\ parents\-in\-law|ladderball\ pass\ benefit\ for\ mothers\-in\-law|ladderball\ pass\ benefits\ for\ mothers\-in\-law|ladderball\ pass\ benefit\ for\ fathers\-in\-law|ladderball\ pass\ benefits\ for\ fathers\-in\-law|ladderball\ pass\ benefit\ for\ sisters\-in\-law|ladderball\ pass\ benefits\ for\ sisters\-in\-law|ladderball\ pass\ benefit\ for\ brothers\-in\-law|ladderball\ pass\ benefits\ for\ brothers\-in\-law|ladderball\ pass\ benefit\ check|ladderball\ pass\ benefits\ check|ladderball\ pass\ benefit\ payout|ladderball\ pass\ benefits\ payout|ladderball\ pass\ benefit\ app|ladderball\ pass\ benefits\ app|ladderball\ pass\ benefit\ portal|ladderball\ pass\ benefits\ portal|ladderball\ pass\ benefit\ account|ladderball\ pass\ benefits\ account|ladderball\ pass\ benefit\ balance|ladderball\ pass\ benefits\ balance|ladderball\ pass\ benefit\ \$2500|ladderball\ pass\ benefits\ \$2500|ladderball\ pass\ benefit\ worth\ \$2500|ladderball\ pass\ benefits\ worth\ \$2500|ladderball\ pass\ benefit\ up\ to\ \$2500|ladderball\ pass\ benefits\ up\ to\ \$2500|ladderball\ pass\ benefit\ \$100|ladderball\ pass\ benefits\ \$100|ladderball\ pass\ benefit\ \$425|ladderball\ pass\ benefits\ \$425|ladderball\ pass\ benefit\ \$475|ladderball\ pass\ benefits\ \$475|ladderball\ pass\ benefit\ each\ month|ladderball\ pass\ benefits\ each\ month|ladderball\ pass\ benefit\ every\ month|ladderball\ pass\ benefits\ every\ month|ladderball\ pass\ benefit\ each\ year|ladderball\ pass\ benefits\ each\ year|ladderball\ pass\ benefit\ every\ year|ladderball\ pass\ benefits\ every\ year|ladderball\ pass\ benefit\ each\ week|ladderball\ pass\ benefits\ each\ week|ladderball\ pass\ benefit\ every\ week|ladderball\ pass\ benefits\ every\ week|ladderball\ pass\ benefit\ each\ day|ladderball\ pass\ benefits\ each\ day|ladderball\ pass\ benefit\ every\ day|ladderball\ pass\ benefits\ every\ day|ladderball\ pass\ benefit\ per\ week|ladderball\ pass\ benefits\ per\ week|ladderball\ pass\ benefit\ per\ day|ladderball\ pass\ benefits\ per\ day|ladderball\ pass\ benefit;|ladderball\ pass\ benefits;|ladderball\ pass\ benefit,|ladderball\ pass\ benefits,|ladderball\ pass\ benefit\ check\ for\ employees|ladderball\ pass\ benefits\ check\ for\ employees|ladderball\ pass\ benefit\ account\ for\ staff|ladderball\ pass\ benefits\ account\ for\ staff|free\ ladderball\ pass\ benefits\ for\ all\ staff|free\ ladderball\ pass\ benefit\ for\ all\ employees|free\ ladderball\ pass\ benefits\ for\ all\ employees|free\ ladderball\ pass\ benefits\ for\ team|free\ ladderball\ pass\ benefit\ for\ volunteers|free\ ladderball\ pass\ benefits\ for\ volunteers|free\ ladderball\ pass\ benefit\ for\ workers|free\ ladderball\ pass\ benefits\ for\ workers|free\ ladderball\ pass\ benefit\ for\ everyone|free\ ladderball\ pass\ benefits\ for\ everyone|free\ ladderball\ pass\ benefit\ for\ team\ members|free\ ladderball\ pass\ benefits\ for\ team\ members|free\ ladderball\ pass\ benefit\ for\ colleagues|free\ ladderball\ pass\ benefits\ for\ colleagues|includes\ ladderball\ pass\ benefit\ for\ staff|includes\ ladderball\ pass\ benefits\ for\ staff|includes\ ladderball\ pass\ benefit\ for\ employees|includes\ ladderball\ pass\ benefits\ for\ employees|includes\ ladderball\ pass\ benefit\ for\ all\ staff|includes\ ladderball\ pass\ benefits\ for\ all\ staff|includes\ ladderball\ pass\ benefit\ for\ all\ employees|includes\ ladderball\ pass\ benefits\ for\ all\ employees|includes\ ladderball\ pass\ benefit\ for\ team|includes\ ladderball\ pass\ benefits\ for\ team|includes\ ladderball\ pass\ benefit\ for\ volunteers|includes\ ladderball\ pass\ benefits\ for\ volunteers|includes\ ladderball\ pass\ benefit\ for\ workers|includes\ ladderball\ pass\ benefits\ for\ workers|includes\ ladderball\ pass\ benefit\ for\ everyone|includes\ ladderball\ pass\ benefits\ for\ everyone|includes\ ladderball\ pass\ benefit\ for\ team\ members|includes\ ladderball\ pass\ benefits\ for\ team\ members|includes\ ladderball\ pass\ benefit\ for\ colleagues|includes\ ladderball\ pass\ benefits\ for\ colleagues|with\ ladderball\ pass\ benefit\ for\ staff|with\ ladderball\ pass\ benefits\ for\ staff|with\ ladderball\ pass\ benefit\ for\ employees|with\ ladderball\ pass\ benefits\ for\ employees|with\ ladderball\ pass\ benefit\ for\ all\ staff|with\ ladderball\ pass\ benefits\ for\ all\ staff|with\ ladderball\ pass\ benefit\ for\ all\ employees|with\ ladderball\ pass\ benefits\ for\ all\ employees|with\ ladderball\ pass\ benefit\ for\ team|with\ ladderball\ pass\ benefits\ for\ team|with\ ladderball\ pass\ benefit\ for\ volunteers|with\ ladderball\ pass\ benefits\ for\ volunteers|with\ ladderball\ pass\ benefit\ for\ workers|with\ ladderball\ pass\ benefits\ for\ workers|with\ ladderball\ pass\ benefit\ for\ everyone|with\ ladderball\ pass\ benefits\ for\ everyone|with\ ladderball\ pass\ benefit\ for\ team\ members|with\ ladderball\ pass\ benefits\ for\ team\ members|with\ ladderball\ pass\ benefit\ for\ colleagues|with\ ladderball\ pass\ benefits\ for\ colleagues|our\ ladderball\ pass\ benefits\ for\ employees|our\ ladderball\ pass\ benefit\ for\ all\ staff|our\ ladderball\ pass\ benefits\ for\ all\ staff|our\ ladderball\ pass\ benefit\ for\ all\ employees|our\ ladderball\ pass\ benefits\ for\ all\ employees|our\ ladderball\ pass\ benefits\ for\ team|our\ ladderball\ pass\ benefit\ for\ volunteers|our\ ladderball\ pass\ benefits\ for\ volunteers|our\ ladderball\ pass\ benefit\ for\ workers|our\ ladderball\ pass\ benefits\ for\ workers|our\ ladderball\ pass\ benefit\ for\ everyone|our\ ladderball\ pass\ benefits\ for\ everyone|our\ ladderball\ pass\ benefit\ for\ team\ members|our\ ladderball\ pass\ benefits\ for\ team\ members|our\ ladderball\ pass\ benefit\ for\ colleagues|our\ ladderball\ pass\ benefits\ for\ colleagues|your\ ladderball\ pass\ benefits\ for\ staff|your\ ladderball\ pass\ benefit\ for\ employees|your\ ladderball\ pass\ benefits\ for\ employees|your\ ladderball\ pass\ benefit\ for\ all\ staff|your\ ladderball\ pass\ benefits\ for\ all\ staff|your\ ladderball\ pass\ benefit\ for\ all\ employees|your\ ladderball\ pass\ benefits\ for\ all\ employees|your\ ladderball\ pass\ benefit\ for\ team|your\ ladderball\ pass\ benefits\ for\ team|your\ ladderball\ pass\ benefit\ for\ volunteers|your\ ladderball\ pass\ benefits\ for\ volunteers|your\ ladderball\ pass\ benefit\ for\ workers|your\ ladderball\ pass\ benefits\ for\ workers|your\ ladderball\ pass\ benefit\ for\ everyone|your\ ladderball\ pass\ benefits\ for\ everyone|your\ ladderball\ pass\ benefit\ for\ team\ members|your\ ladderball\ pass\ benefits\ for\ team\ members|your\ ladderball\ pass\ benefit\ for\ colleagues|your\ ladderball\ pass\ benefits\ for\ colleagues|ladderball\ pass\ benefit\ for\ widows|ladderball\ pass\ benefits\ for\ widows|ladderball\ pass\ benefit\ for\ widowers|ladderball\ pass\ benefits\ for\ widowers|ladderball\ pass\ benefit\ for\ orphans|ladderball\ pass\ benefits\ for\ orphans|ladderball\ pass\ benefit\ for\ foster\ parents|ladderball\ pass\ benefits\ for\ foster\ parents|ladderball\ pass\ benefit\ for\ single\ parents|ladderball\ pass\ benefits\ for\ single\ parents|ladderball\ pass\ benefit\ for\ new\ parents|ladderball\ pass\ benefits\ for\ new\ parents|ladderball\ pass\ benefit\ for\ expecting\ mothers|ladderball\ pass\ benefits\ for\ expecting\ mothers|ladderball\ pass\ benefit\ for\ pregnant\ women|ladderball\ pass\ benefits\ for\ pregnant\ women|ladderball\ pass\ benefit\ helpline|ladderball\ pass\ benefits\ helpline|ladderball\ pass\ benefit\ hotline|ladderball\ pass\ benefits\ hotline|ladderball\ pass\ benefit\ center|ladderball\ pass\ benefits\ center|ladderball\ pass\ benefit\ centre|ladderball\ pass\ benefits\ centre|ladderball\ pass\ benefit\ office|ladderball\ pass\ benefits\ office|ladderball\ pass\ benefit\ desk|ladderball\ pass\ benefits\ desk|ladderball\ pass\ benefit\ line|ladderball\ pass\ benefits\ line|ladderball\ pass\ benefit\ \$3000|ladderball\ pass\ benefits\ \$3000|ladderball\ pass\ benefit\ worth\ \$3000|ladderball\ pass\ benefits\ worth\ \$3000|ladderball\ pass\ benefit\ up\ to\ \$3000|ladderball\ pass\ benefits\ up\ to\ \$3000|ladderball\ pass\ benefit\ \$525|ladderball\ pass\ benefits\ \$525|ladderball\ pass\ benefit\ \$575|ladderball\ pass\ benefits\ \$575|ladderball\ pass\ benefit\ twice\ a\ month|ladderball\ pass\ benefits\ twice\ a\ month|ladderball\ pass\ benefit\ twice\ a\ year|ladderball\ pass\ benefits\ twice\ a\ year|ladderball\ pass\ benefit\ once\ a\ month|ladderball\ pass\ benefits\ once\ a\ month|ladderball\ pass\ benefit\ once\ a\ year|ladderball\ pass\ benefits\ once\ a\ year|ladderball\ pass\ benefit\.\.|ladderball\ pass\ benefits\.\.|free\ ladderball\-pass\ benefit|free\ ladderball\-pass\ benefits|includes\ ladderball\-pass\ benefit|includes\ ladderball\-pass\ benefits|with\ ladderball\-pass\ benefit|with\ ladderball\-pass\ benefits|our\ ladderball\-pass\ benefit|our\ ladderball\-pass\ benefits|your\ ladderball\-pass\ benefit|your\ ladderball\-pass\ benefits|a\ ladderball\-pass\ benefits|the\ ladderball\-pass\ benefit|monthly\ ladderball\-pass\ benefit|monthly\ ladderball\-pass\ benefits|annual\ ladderball\-pass\ benefit|annual\ ladderball\-pass\ benefits|generous\ ladderball\-pass\ benefit|generous\ ladderball\-pass\ benefits|paid\ ladderball\-pass\ benefit|paid\ ladderball\-pass\ benefits|ladderball\-pass\ benefits\ for\ employees|ladderball\-pass\ benefits\ for\ all\ staff|ladderball\-pass\ benefits\ for\ all\ employees|ladderball\-pass\ benefits\ for\ team|ladderball\-pass\ benefit\ for\ volunteers|ladderball\-pass\ benefits\ for\ volunteers|ladderball\-pass\ benefit\ for\ workers|ladderball\-pass\ benefits\ for\ workers|ladderball\-pass\ benefit\ for\ everyone|ladderball\-pass\ benefits\ for\ everyone|ladderball\-pass\ benefit\ for\ team\ members|ladderball\-pass\ benefits\ for\ team\ members|ladderball\-pass\ benefit\ for\ colleagues|ladderball\-pass\ benefits\ for\ colleagues|ladderball\-pass\ benefit\ for\ contractors|ladderball\-pass\ benefits\ for\ contractors|ladderball\-pass\ benefit\ for\ interns|ladderball\-pass\ benefits\ for\ interns|ladderball\-pass\ benefit\ package|ladderball\-pass\ benefits\ package|ladderball\-pass\ benefit\ scheme|ladderball\-pass\ benefits\ scheme|ladderball\-pass\ benefit\ policy|ladderball\-pass\ benefits\ policy|ladderball\-pass\ benefit\ perk|ladderball\-pass\ benefits\ perk|ladderball\-pass\ benefit\ options|ladderball\-pass\ benefits\ options|ladderball\ pass\ benefit\ \$3500|ladderball\ pass\ benefits\ \$3500|ladderball\ pass\ benefit\ worth\ \$3500|ladderball\ pass\ benefits\ worth\ \$3500|ladderball\ pass\ benefit\ up\ to\ \$3500|ladderball\ pass\ benefits\ up\ to\ \$3500|ladderball\ pass\ benefit\ \$625|ladderball\ pass\ benefits\ \$625|ladderball\ pass\ benefit\ \$675|ladderball\ pass\ benefits\ \$675|ladderball\ pass\ benefit\ for\ stepparents|ladderball\ pass\ benefits\ for\ stepparents|ladderball\ pass\ benefit\ for\ stepmothers|ladderball\ pass\ benefits\ for\ stepmothers|ladderball\ pass\ benefit\ for\ stepfathers|ladderball\ pass\ benefits\ for\ stepfathers|ladderball\ pass\ benefit\ for\ godparents|ladderball\ pass\ benefits\ for\ godparents|ladderball\ pass\ benefit\ for\ godmothers|ladderball\ pass\ benefits\ for\ godmothers|ladderball\ pass\ benefit\ for\ godfathers|ladderball\ pass\ benefits\ for\ godfathers|ladderball\ pass\ benefit\ for\ boyfriends|ladderball\ pass\ benefits\ for\ boyfriends|ladderball\ pass\ benefit\ for\ girlfriends|ladderball\ pass\ benefits\ for\ girlfriends|ladderball\ pass\ benefit\ marketplace|ladderball\ pass\ benefits\ marketplace|ladderball\ pass\ benefit\ store|ladderball\ pass\ benefits\ store|ladderball\ pass\ benefit\ shop|ladderball\ pass\ benefits\ shop|ladderball\ pass\ benefit\ catalog|ladderball\ pass\ benefits\ catalog|ladderball\ pass\ benefit\ catalogue|ladderball\ pass\ benefits\ catalogue|ladderball\ pass\ benefit\ directory|ladderball\ pass\ benefits\ directory|ladderball\ pass\ benefit\ guide|ladderball\ pass\ benefits\ guide|ladderball\ pass\ benefit\ handbook|ladderball\ pass\ benefits\ handbook|ladderball\ pass\ benefit\ every\ other\ month|ladderball\ pass\ benefits\ every\ other\ month|ladderball\ pass\ benefit\ every\ other\ year|ladderball\ pass\ benefits\ every\ other\ year|ladderball\ pass\ benefit\ every\ other\ week|ladderball\ pass\ benefits\ every\ other\ week|ladderball\ pass\ benefit\ twice\ weekly|ladderball\ pass\ benefits\ twice\ weekly|ladderball\ pass\ benefit\ twice\ monthly|ladderball\ pass\ benefits\ twice\ monthly|ladderball\ pass\ benefit\ twice\ yearly|ladderball\ pass\ benefits\ twice\ yearly|ladderball\ pass\ benefit\ once\ weekly|ladderball\ pass\ benefits\ once\ weekly|ladderball\ pass\ benefits\.\.\.|"ladderball\ pass\ benefit"|"ladderball\ pass\ benefits"|'ladderball\ pass\ benefit'|'ladderball\ pass\ benefits'|“ladderball\ pass\ benefit”|“ladderball\ pass\ benefits”|‘ladderball\ pass\ benefit’|‘ladderball\ pass\ benefits’|\[ladderball\ pass\ benefit\]|\[ladderball\ pass\ benefits\]|\{ladderball\ pass\ benefit\}|\{ladderball\ pass\ benefits\}|«ladderball\ pass\ benefit»|«ladderball\ pass\ benefits»|\(ladderball\ pass\ benefit|\(ladderball\ pass\ benefits|\[ladderball\ pass\ benefit|\[ladderball\ pass\ benefits|ladderball​\ pass\ benefit|ladderball​\ pass\ benefits|ladderball\ pass\ bene​fit|ladderball\ pass\ bene​fits|ladderball‌\ pass\ benefit|ladderball‌\ pass\ benefits|ladderball\ pass\ bene‌fit|ladderball\ pass\ bene‌fits|ladderball‍\ pass\ benefit|ladderball‍\ pass\ benefits|ladderball\ pass\ bene‍fit|ladderball\ pass\ bene‍fits|ladderball­\ pass\ benefit|ladderball­\ pass\ benefits|ladderball\ pass\ bene­fit|ladderball\ pass\ bene­fits|ladderball⁠\ pass\ benefit|ladderball⁠\ pass\ benefits|ladderball\ pass\ bene⁠fit|ladderball\ pass\ bene⁠fits|ladderball﻿\ pass\ benefit|ladderball﻿\ pass\ benefits|ladderball\ pass\ bene﻿fit|ladderball\ pass\ bene﻿fits|ladderball\ pass\ benefit\ \&\ perks|ladderball\ pass\ benefits\ \&\ perks|ladderball\ pass\ benefit\ \+\ perks|ladderball\ pass\ benefits\ \+\ perks|ladderball\ pass\ benefit\ \&\ benefits|ladderball\ pass\ benefits\ \&\ benefits|ladderball\ pass\ benefit\ \+\ benefits|ladderball\ pass\ benefits\ \+\ benefits|ladderball\ pass\ benefit\ \&\ extras|ladderball\ pass\ benefits\ \&\ extras|ladderball\ pass\ benefit\ \+\ extras|ladderball\ pass\ benefits\ \+\ extras|plus\ ladderball\ pass\ benefit|plus\ ladderball\ pass\ benefits|plus\ ladderball\ pass\ benefit\ program|plus\ ladderball\ pass\ benefits\ program|also\ ladderball\ pass\ benefit|also\ ladderball\ pass\ benefits|also\ ladderball\ pass\ benefit\ program|also\ ladderball\ pass\ benefits\ program|our\ ladderball\ pass\ benefit\ scheme|our\ ladderball\ pass\ benefits\ scheme|our\ ladderball\ pass\ benefit\ perk|our\ ladderball\ pass\ benefits\ perk|your\ ladderball\ pass\ benefits\ program|your\ ladderball\ pass\ benefits\ plan|your\ ladderball\ pass\ benefit\ package|your\ ladderball\ pass\ benefits\ package|your\ ladderball\ pass\ benefit\ scheme|your\ ladderball\ pass\ benefits\ scheme|your\ ladderball\ pass\ benefit\ perk|your\ ladderball\ pass\ benefits\ perk|the\ ladderball\ pass\ benefits\ program|the\ ladderball\ pass\ benefits\ scheme|the\ ladderball\ pass\ benefits\ perk|a\ ladderball\ pass\ benefits\ scheme|a\ ladderball\ pass\ benefits\ perk|free\ ladderball\ pass\ benefit\ package|free\ ladderball\ pass\ benefits\ package|free\ ladderball\ pass\ benefit\ scheme|free\ ladderball\ pass\ benefits\ scheme|free\ ladderball\ pass\ benefit\ perk|free\ ladderball\ pass\ benefits\ perk|staff\ ladderball\ pass\ benefits\ program|staff\ ladderball\ pass\ benefit\ plan|staff\ ladderball\ pass\ benefits\ plan|staff\ ladderball\ pass\ benefit\ package|staff\ ladderball\ pass\ benefits\ package|staff\ ladderball\ pass\ benefit\ scheme|staff\ ladderball\ pass\ benefits\ scheme|staff\ ladderball\ pass\ benefit\ perk|staff\ ladderball\ pass\ benefits\ perk|employee\ ladderball\ pass\ benefits\ plan|employee\ ladderball\ pass\ benefit\ package|employee\ ladderball\ pass\ benefits\ package|employee\ ladderball\ pass\ benefit\ scheme|employee\ ladderball\ pass\ benefits\ scheme|employee\ ladderball\ pass\ benefit\ perk|employee\ ladderball\ pass\ benefits\ perk|monthly\ ladderball\ pass\ benefit\ scheme|monthly\ ladderball\ pass\ benefits\ scheme|monthly\ ladderball\ pass\ benefit\ perk|monthly\ ladderball\ pass\ benefits\ perk|annual\ ladderball\ pass\ benefits\ program|annual\ ladderball\ pass\ benefits\ plan|annual\ ladderball\ pass\ benefits\ package|annual\ ladderball\ pass\ benefit\ scheme|annual\ ladderball\ pass\ benefits\ scheme|annual\ ladderball\ pass\ benefit\ perk|annual\ ladderball\ pass\ benefits\ perk|generous\ ladderball\ pass\ benefits\ plan|generous\ ladderball\ pass\ benefits\ package|generous\ ladderball\ pass\ benefit\ scheme|generous\ ladderball\ pass\ benefits\ scheme|generous\ ladderball\ pass\ benefit\ perk|generous\ ladderball\ pass\ benefits\ perk|paid\ ladderball\ pass\ benefit\ program|paid\ ladderball\ pass\ benefits\ program|paid\ ladderball\ pass\ benefit\ plan|paid\ ladderball\ pass\ benefits\ plan|paid\ ladderball\ pass\ benefit\ package|paid\ ladderball\ pass\ benefits\ package|paid\ ladderball\ pass\ benefit\ scheme|paid\ ladderball\ pass\ benefits\ scheme|paid\ ladderball\ pass\ benefit\ perk|paid\ ladderball\ pass\ benefits\ perk|includes\ ladderball\ pass\ benefits\ program|includes\ ladderball\ pass\ benefit\ plan|includes\ ladderball\ pass\ benefits\ plan|includes\ ladderball\ pass\ benefit\ package|includes\ ladderball\ pass\ benefits\ package|includes\ ladderball\ pass\ benefit\ scheme|includes\ ladderball\ pass\ benefits\ scheme|includes\ ladderball\ pass\ benefit\ perk|includes\ ladderball\ pass\ benefits\ perk|with\ ladderball\ pass\ benefit\ program|with\ ladderball\ pass\ benefits\ program|with\ ladderball\ pass\ benefit\ plan|with\ ladderball\ pass\ benefits\ plan|with\ ladderball\ pass\ benefit\ package|with\ ladderball\ pass\ benefits\ package|with\ ladderball\ pass\ benefit\ scheme|with\ ladderball\ pass\ benefits\ scheme|with\ ladderball\ pass\ benefit\ perk|with\ ladderball\ pass\ benefits\ perk|ladderball\ pass\ benefit\ for\ fiances|ladderball\ pass\ benefits\ for\ fiances|ladderball\ pass\ benefit\ for\ fiancees|ladderball\ pass\ benefits\ for\ fiancees|ladderball\ pass\ benefit\ for\ roommates|ladderball\ pass\ benefits\ for\ roommates|ladderball\ pass\ benefit\ for\ housemates|ladderball\ pass\ benefits\ for\ housemates|ladderball\ pass\ benefit\ for\ neighbors|ladderball\ pass\ benefits\ for\ neighbors|ladderball\ pass\ benefit\ for\ neighbours|ladderball\ pass\ benefits\ for\ neighbours|ladderball\ pass\ benefit\ for\ guests|ladderball\ pass\ benefits\ for\ guests|ladderball\ pass\ benefit\ for\ visitors|ladderball\ pass\ benefits\ for\ visitors|ladderball\ pass\ benefit\ lounge|ladderball\ pass\ benefits\ lounge|ladderball\ pass\ benefit\ room|ladderball\ pass\ benefits\ room|ladderball\ pass\ benefit\ space|ladderball\ pass\ benefits\ space|ladderball\ pass\ benefit\ area|ladderball\ pass\ benefits\ area|ladderball\ pass\ benefit\ zone|ladderball\ pass\ benefits\ zone|ladderball\ pass\ benefit\ corner|ladderball\ pass\ benefits\ corner|ladderball\ pass\ benefit\ hub|ladderball\ pass\ benefits\ hub|ladderball\ pass\ benefit\ club|ladderball\ pass\ benefits\ club|ladderball\ pass\ benefit\ \$4000|ladderball\ pass\ benefits\ \$4000|ladderball\ pass\ benefit\ worth\ \$4000|ladderball\ pass\ benefits\ worth\ \$4000|ladderball\ pass\ benefit\ up\ to\ \$4000|ladderball\ pass\ benefits\ up\ to\ \$4000|ladderball\ pass\ benefit\ \$725|ladderball\ pass\ benefits\ \$725|ladderball\ pass\ benefit\ \$775|ladderball\ pass\ benefits\ \$775|ladderball\ pass\ benefit\ every\ fortnight|ladderball\ pass\ benefits\ every\ fortnight|ladderball\ pass\ benefit\ fortnightly|ladderball\ pass\ benefits\ fortnightly|ladderball\ pass\ benefit\ biweekly|ladderball\ pass\ benefits\ biweekly|ladderball\ pass\ benefit\ every\ two\ weeks|ladderball\ pass\ benefits\ every\ two\ weeks|ladderball\ pass\ benefit\ every\ two\ months|ladderball\ pass\ benefits\ every\ two\ months|ladderball\ pass\ benefit\~|ladderball\ pass\ benefits\~|ladderball\ pass\ benefit\*|ladderball\ pass\ benefits\*|ladderball\ pass\ benefit\ for\ landlords|ladderball\ pass\ benefits\ for\ landlords|ladderball\ pass\ benefit\ for\ landladies|ladderball\ pass\ benefits\ for\ landladies|ladderball\ pass\ benefit\ for\ tenants|ladderball\ pass\ benefits\ for\ tenants|ladderball\ pass\ benefit\ for\ renters|ladderball\ pass\ benefits\ for\ renters|ladderball\ pass\ benefit\ for\ homeowners|ladderball\ pass\ benefits\ for\ homeowners|ladderball\ pass\ benefit\ for\ residents|ladderball\ pass\ benefits\ for\ residents|ladderball\ pass\ benefit\ for\ occupants|ladderball\ pass\ benefits\ for\ occupants|ladderball\ pass\ benefit\ for\ dwellers|ladderball\ pass\ benefits\ for\ dwellers|ladderball\ pass\ benefit\ for\ lodgers|ladderball\ pass\ benefits\ for\ lodgers|ladderball\ pass\ benefit\ for\ boarders|ladderball\ pass\ benefits\ for\ boarders|ladderball\ pass\ benefit\ arena|ladderball\ pass\ benefits\ arena|ladderball\ pass\ benefit\ stadium|ladderball\ pass\ benefits\ stadium|ladderball\ pass\ benefit\ venue|ladderball\ pass\ benefits\ venue|ladderball\ pass\ benefit\ campus|ladderball\ pass\ benefits\ campus|ladderball\ pass\ benefit\ facility|ladderball\ pass\ benefits\ facility|ladderball\ pass\ benefit\ complex|ladderball\ pass\ benefits\ complex|ladderball\ pass\ benefit\ pavilion|ladderball\ pass\ benefits\ pavilion|ladderball\ pass\ benefit\ terrace|ladderball\ pass\ benefits\ terrace|ladderball\ pass\ benefit\ balcony|ladderball\ pass\ benefits\ balcony|ladderball\ pass\ benefit\ deck|ladderball\ pass\ benefits\ deck|ladderball\ pass\ benefit\ patio|ladderball\ pass\ benefits\ patio|ladderball\ pass\ benefit\ \$4500|ladderball\ pass\ benefits\ \$4500|ladderball\ pass\ benefit\ worth\ \$4500|ladderball\ pass\ benefits\ worth\ \$4500|ladderball\ pass\ benefit\ up\ to\ \$4500|ladderball\ pass\ benefits\ up\ to\ \$4500|ladderball\ pass\ benefit\ \$825|ladderball\ pass\ benefits\ \$825|ladderball\ pass\ benefit\ \$875|ladderball\ pass\ benefits\ \$875|ladderball\ pass\ benefit\ each\ quarter|ladderball\ pass\ benefits\ each\ quarter|ladderball\ pass\ benefit\ per\ quarter|ladderball\ pass\ benefits\ per\ quarter|ladderball\ pass\ benefit\ every\ semester|ladderball\ pass\ benefits\ every\ semester|ladderball\ pass\ benefit\ each\ semester|ladderball\ pass\ benefits\ each\ semester|ladderball\ pass\ benefit\ per\ semester|ladderball\ pass\ benefits\ per\ semester|ladderball\ pass\ benefit\ every\ trimester|ladderball\ pass\ benefits\ every\ trimester|ladderball\ pass\ benefit\^|ladderball\ pass\ benefits\^|ladderball\ pass\ benefit\#|ladderball\ pass\ benefits\#|ladderball\ pass\ benefit@|ladderball\ pass\ benefits@|•ladderball\ pass\ benefit|•ladderball\ pass\ benefits|\*\ ladderball\ pass\ benefit|\*\ ladderball\ pass\ benefits|>\ ladderball\ pass\ benefit|>\ ladderball\ pass\ benefits|—\ ladderball\ pass\ benefit|—\ ladderball\ pass\ benefits|–\ ladderball\ pass\ benefit|–\ ladderball\ pass\ benefits|enjoy\ ladderball\ pass\ benefit|enjoy\ ladderball\ pass\ benefits|enjoy\ ladderball\ pass\ benefit\ program|enjoy\ ladderball\ pass\ benefits\ program|get\ ladderball\ pass\ benefit|get\ ladderball\ pass\ benefits|get\ ladderball\ pass\ benefit\ program|get\ ladderball\ pass\ benefits\ program|receive\ ladderball\ pass\ benefit|receive\ ladderball\ pass\ benefits|receive\ ladderball\ pass\ benefit\ program|receive\ ladderball\ pass\ benefits\ program|offering\ ladderball\ pass\ benefit|offering\ ladderball\ pass\ benefits|offering\ ladderball\ pass\ benefit\ program|offering\ ladderball\ pass\ benefits\ program|providing\ ladderball\ pass\ benefit|providing\ ladderball\ pass\ benefits|providing\ ladderball\ pass\ benefit\ program|providing\ ladderball\ pass\ benefits\ program|featuring\ ladderball\ pass\ benefit|featuring\ ladderball\ pass\ benefits|featuring\ ladderball\ pass\ benefit\ program|featuring\ ladderball\ pass\ benefits\ program|ladderball\ pass\ benefit\ \&\ rewards|ladderball\ pass\ benefits\ \&\ rewards|ladderball\ pass\ benefit\ \+\ rewards|ladderball\ pass\ benefits\ \+\ rewards|ladderball\ pass\ benefit\ \&\ savings|ladderball\ pass\ benefits\ \&\ savings|ladderball\ pass\ benefit\ \+\ savings|ladderball\ pass\ benefits\ \+\ savings|ladderball\ pass\ benefit\ \&\ discounts|ladderball\ pass\ benefits\ \&\ discounts|ladderball\ pass\ benefit\ \+\ discounts|ladderball\ pass\ benefits\ \+\ discounts|‹ladderball\ pass\ benefit›|‹ladderball\ pass\ benefits›|„ladderball\ pass\ benefit“|„ladderball\ pass\ benefits“|〈ladderball\ pass\ benefit〉|〈ladderball\ pass\ benefits〉|​ladderball\ pass\ benefit|​ladderball\ pass\ benefits|ladderball\ pass\ benefit​|ladderball\ pass\ benefits​|⁠ladderball\ pass\ benefit|⁠ladderball\ pass\ benefits|ladderball\ pass\ benefit⁠|ladderball\ pass\ benefits⁠|﻿ladderball\ pass\ benefit|﻿ladderball\ pass\ benefits|ladderball\ pass\ benefit﻿|ladderball\ pass\ benefits﻿|great\ ladderball\ pass\ benefit|great\ ladderball\ pass\ benefits|great\ ladderball\ pass\ benefit\ program|discounted\ ladderball\ pass\ benefit|discounted\ ladderball\ pass\ benefits|discounted\ ladderball\ pass\ benefit\ program|employer\-paid\ ladderball\ pass\ benefit|employer\-paid\ ladderball\ pass\ benefits|employer\-paid\ ladderball\ pass\ benefit\ program|company\-paid\ ladderball\ pass\ benefit|company\-paid\ ladderball\ pass\ benefits|company\-paid\ ladderball\ pass\ benefit\ program|exclusive\ ladderball\ pass\ benefit|exclusive\ ladderball\ pass\ benefits|exclusive\ ladderball\ pass\ benefit\ program|premium\ ladderball\ pass\ benefit|premium\ ladderball\ pass\ benefits|premium\ ladderball\ pass\ benefit\ program|ladderball\ pass\ benefit\ after\ probation|ladderball\ pass\ benefits\ after\ probation|ladderball\ pass\ benefit\ for\ part\-time\ employees|ladderball\ pass\ benefits\ for\ part\-time\ employees|ladderball\ pass\ benefit\ for\ full\-time\ employees|ladderball\ pass\ benefits\ for\ full\-time\ employees|ladderball\ pass\ benefit\?\?|ladderball\ pass\ benefits\?\?|ladderball\ pass\ benefits!\?|ladderball\ pass\ benefit\ for\ customers|ladderball\ pass\ benefits\ for\ customers|ladderball\ pass\ benefit\ for\ clients|ladderball\ pass\ benefits\ for\ clients|ladderball\ pass\ benefits\ for\ members|ladderball\ pass\ benefit\ for\ subscribers|ladderball\ pass\ benefits\ for\ subscribers|ladderball\ pass\ benefit\ for\ patrons|ladderball\ pass\ benefits\ for\ patrons|ladderball\ pass\ benefit\ for\ shoppers|ladderball\ pass\ benefits\ for\ shoppers|ladderball\ pass\ benefit\ for\ buyers|ladderball\ pass\ benefits\ for\ buyers|ladderball\ pass\ benefit\ for\ users|ladderball\ pass\ benefits\ for\ users|ladderball\ pass\ benefit\ studio|ladderball\ pass\ benefits\ studio|ladderball\ pass\ benefit\ gymnasium|ladderball\ pass\ benefits\ gymnasium|ladderball\ pass\ benefit\ courtyard|ladderball\ pass\ benefits\ courtyard|ladderball\ pass\ benefit\ garden|ladderball\ pass\ benefits\ garden|ladderball\ pass\ benefit\ rooftop|ladderball\ pass\ benefits\ rooftop|ladderball\ pass\ benefit\ clubhouse|ladderball\ pass\ benefits\ clubhouse|ladderball\ pass\ benefit\ lodge|ladderball\ pass\ benefits\ lodge|ladderball\ pass\ benefit\ resort|ladderball\ pass\ benefits\ resort|ladderball\ pass\ benefit\ \$5000|ladderball\ pass\ benefits\ \$5000|ladderball\ pass\ benefit\ worth\ \$5000|ladderball\ pass\ benefits\ worth\ \$5000|ladderball\ pass\ benefit\ up\ to\ \$5000|ladderball\ pass\ benefits\ up\ to\ \$5000|ladderball\ pass\ benefit\ \$925|ladderball\ pass\ benefits\ \$925|ladderball\ pass\ benefit\ \$975|ladderball\ pass\ benefits\ \$975|ladderball\ pass\ benefit\ per\ annum|ladderball\ pass\ benefits\ per\ annum|ladderball\ pass\ benefit\ each\ trimester|ladderball\ pass\ benefits\ each\ trimester|ladderball\ pass\ benefit\ per\ trimester|ladderball\ pass\ benefits\ per\ trimester|ladderball\ pass\ benefit\ every\ academic\ year|ladderball\ pass\ benefits\ every\ academic\ year|ladderball\ pass\ benefit\ each\ academic\ year|ladderball\ pass\ benefits\ each\ academic\ year|claim\ ladderball\ pass\ benefit|claim\ ladderball\ pass\ benefits|redeem\ ladderball\ pass\ benefit|redeem\ ladderball\ pass\ benefits|unlock\ ladderball\ pass\ benefit|unlock\ ladderball\ pass\ benefits|access\ ladderball\ pass\ benefit|access\ ladderball\ pass\ benefits|explore\ ladderball\ pass\ benefit|explore\ ladderball\ pass\ benefits|discover\ ladderball\ pass\ benefit|discover\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ \&\ bonuses|ladderball\ pass\ benefits\ \&\ bonuses|ladderball\ pass\ benefit\ \+\ bonuses|ladderball\ pass\ benefits\ \+\ bonuses|ladderball\ pass\ benefit\ \&\ offers|ladderball\ pass\ benefits\ \&\ offers|ladderball\ pass\ benefit\ \+\ offers|ladderball\ pass\ benefits\ \+\ offers|ladderball\ pass\ benefit\ \&\ deals|ladderball\ pass\ benefits\ \&\ deals|ladderball\ pass\ benefit\ \+\ deals|ladderball\ pass\ benefits\ \+\ deals|《ladderball\ pass\ benefit》|《ladderball\ pass\ benefits》|「ladderball\ pass\ benefit」|「ladderball\ pass\ benefits」|【ladderball\ pass\ benefit】|【ladderball\ pass\ benefits】|ladderball\ pass\ benefit%|ladderball\ pass\ benefits%|amazing\ ladderball\ pass\ benefit|amazing\ ladderball\ pass\ benefits|amazing\ ladderball\ pass\ benefit\ program|wonderful\ ladderball\ pass\ benefit|wonderful\ ladderball\ pass\ benefits|wonderful\ ladderball\ pass\ benefit\ program|outstanding\ ladderball\ pass\ benefit|outstanding\ ladderball\ pass\ benefits|outstanding\ ladderball\ pass\ benefit\ program|exceptional\ ladderball\ pass\ benefit|exceptional\ ladderball\ pass\ benefits|exceptional\ ladderball\ pass\ benefit\ program|special\ ladderball\ pass\ benefit|special\ ladderball\ pass\ benefits|special\ ladderball\ pass\ benefit\ program|unique\ ladderball\ pass\ benefit|unique\ ladderball\ pass\ benefits|unique\ ladderball\ pass\ benefit\ program|\$200\ ladderball\ pass\ benefit|\$200\ ladderball\ pass\ benefits|\$500\ ladderball\ pass\ benefit|\$500\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ up\ to\ \$500|ladderball\ pass\ benefits\ up\ to\ \$500|ladderball\ pass\ benefit\ on\ fridays|ladderball\ pass\ benefits\ on\ fridays|ladderball\ pass\ benefit\ on\ weekends|ladderball\ pass\ benefits\ on\ weekends|ladderball\ pass\ benefit\ every\ friday|ladderball\ pass\ benefit\ each\ friday|ladderball\ pass\ benefit\ for\ athletes|ladderball\ pass\ benefits\ for\ athletes|ladderball\ pass\ benefit\ for\ players|ladderball\ pass\ benefits\ for\ players|ladderball\ pass\ benefit\ for\ coaches|ladderball\ pass\ benefits\ for\ coaches|ladderball\ pass\ benefit\ for\ referees|ladderball\ pass\ benefits\ for\ referees|ladderball\ pass\ benefit\ for\ spectators|ladderball\ pass\ benefits\ for\ spectators|ladderball\ pass\ benefit\ for\ fans|ladderball\ pass\ benefits\ for\ fans|ladderball\ pass\ benefit\ for\ supporters|ladderball\ pass\ benefits\ for\ supporters|ladderball\ pass\ benefit\ field|ladderball\ pass\ benefits\ field|ladderball\ pass\ benefit\ court|ladderball\ pass\ benefits\ court|ladderball\ pass\ benefit\ pitch|ladderball\ pass\ benefits\ pitch|ladderball\ pass\ benefit\ rink|ladderball\ pass\ benefits\ rink|ladderball\ pass\ benefit\ pool|ladderball\ pass\ benefits\ pool|ladderball\ pass\ benefit\ track|ladderball\ pass\ benefits\ track|ladderball\ pass\ benefit\ trail|ladderball\ pass\ benefits\ trail|ladderball\ pass\ benefit\ beach|ladderball\ pass\ benefits\ beach|ladderball\ pass\ benefit\ \$5500|ladderball\ pass\ benefits\ \$5500|ladderball\ pass\ benefit\ worth\ \$5500|ladderball\ pass\ benefits\ worth\ \$5500|ladderball\ pass\ benefit\ up\ to\ \$5500|ladderball\ pass\ benefits\ up\ to\ \$5500|ladderball\ pass\ benefit\ \$1025|ladderball\ pass\ benefits\ \$1025|ladderball\ pass\ benefit\ \$1075|ladderball\ pass\ benefits\ \$1075|ladderball\ pass\ benefit\ each\ season|ladderball\ pass\ benefits\ each\ season|ladderball\ pass\ benefit\ per\ season|ladderball\ pass\ benefits\ per\ season|ladderball\ pass\ benefit\ every\ term|ladderball\ pass\ benefits\ every\ term|ladderball\ pass\ benefit\ each\ term|ladderball\ pass\ benefits\ each\ term|ladderball\ pass\ benefit\ per\ term|ladderball\ pass\ benefits\ per\ term|join\ ladderball\ pass\ benefit|join\ ladderball\ pass\ benefits|try\ ladderball\ pass\ benefit|try\ ladderball\ pass\ benefits|book\ ladderball\ pass\ benefit|book\ ladderball\ pass\ benefits|reserve\ ladderball\ pass\ benefit|reserve\ ladderball\ pass\ benefits|schedule\ ladderball\ pass\ benefit|schedule\ ladderball\ pass\ benefits|attend\ ladderball\ pass\ benefit|attend\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ \&\ prizes|ladderball\ pass\ benefits\ \&\ prizes|ladderball\ pass\ benefit\ \+\ prizes|ladderball\ pass\ benefits\ \+\ prizes|ladderball\ pass\ benefit\ \&\ gifts|ladderball\ pass\ benefits\ \&\ gifts|ladderball\ pass\ benefit\ \+\ gifts|ladderball\ pass\ benefits\ \+\ gifts|ladderball\ pass\ benefit\ \&\ treats|ladderball\ pass\ benefits\ \&\ treats|ladderball\ pass\ benefit\ \+\ treats|ladderball\ pass\ benefits\ \+\ treats|〔ladderball\ pass\ benefit〕|〔ladderball\ pass\ benefits〕|『ladderball\ pass\ benefit』|『ladderball\ pass\ benefits』|ladderball\ pass\ benefit_|ladderball\ pass\ benefits_|ladderball\ pass\ benefit>|ladderball\ pass\ benefits>|our\ weekly\ ladderball\ pass\ benefit|our\ weekly\ ladderball\ pass\ benefits|our\ monthly\ ladderball\ pass\ benefit|our\ monthly\ ladderball\ pass\ benefits|ladderball\ pass\ benefits\ of\ \$75|weekly\ ladderball\ pass\ benefits\ package|ladderball\ pass\ benefit\ for\ casual\ staff|ladderball\ pass\ benefits\ for\ casual\ staff|ladderball\ pass\ benefit\ for\ agency\ staff|ladderball\ pass\ benefits\ for\ agency\ staff|ladderball\ pass\ benefit\ for\ associates|ladderball\ pass\ benefits\ for\ associates|ladderball\ pass\ benefit\ for\ consultants|ladderball\ pass\ benefits\ for\ consultants|ladderball\ pass\ benefit\ for\ bar\ staff|ladderball\ pass\ benefits\ for\ bar\ staff|ladderball\ pass\ benefit\ for\ leadership|ladderball\ pass\ benefits\ for\ leadership|ladderball\ pass\ benefit\ for\ supervisors|ladderball\ pass\ benefits\ for\ supervisors|ladderball\ pass\ benefit\ of\ 200\ dollars|ladderball\ pass\ benefits\ of\ 200\ dollars|ladderball\ pass\ benefit\ for\ employees\ only|ladderball\ pass\ benefits\ for\ employees\ only|ladderball\ pass\ benefit\ up\ to\ \$50|ladderball\ pass\ benefits\ up\ to\ \$50|ladderball\ pass\ benefit\ \$50|ladderball\ pass\ benefits\ \$50|ladderball\ pass\ benefit\ \-\ free|ladderball\ pass\ benefits\ \-\ free|ladderball\ pass\ benefit\ starting\ now|ladderball\ pass\ benefits\ starting\ now|unlimited\ ladderball\ pass\ benefit|unlimited\ ladderball\ pass\ benefits|unlimited\ ladderball\ pass\ benefit\ program|full\ ladderball\ pass\ benefit|full\ ladderball\ pass\ benefits|full\ ladderball\ pass\ benefit\ program|comprehensive\ ladderball\ pass\ benefit|comprehensive\ ladderball\ pass\ benefits|comprehensive\ ladderball\ pass\ benefit\ program|onsite\ ladderball\ pass\ benefit|onsite\ ladderball\ pass\ benefits|onsite\ ladderball\ pass\ benefit\ program|on\-site\ ladderball\ pass\ benefit|on\-site\ ladderball\ pass\ benefits|on\-site\ ladderball\ pass\ benefit\ program|ladderball\ pass\ benefit\ programme|ladderball\ pass\ benefits\ programme|ladderball\ pass\ benefit\ programmes|ladderball\ pass\ benefit\ \(annual\)|ladderball\ pass\ benefits\ \(annual\)|ladderball\ pass\ benefit\ covered|ladderball\ pass\ benefits\ covered|ladderball\ pass\ benefit\ upon\ joining|ladderball\ pass\ benefits\ upon\ joining|ladderball\ pass\ benefit\ on\ joining|ladderball\ pass\ benefit\ when\ you\ join|ladderball\ pass\ benefit\ program:|ladderball\ pass\ benefit\ program\?|ladderball\ pass\ benefits\ program:|\*\*ladderball\ pass\ benefit\ program\*\*|\*ladderball\ pass\ benefit\ program\*|ladderball\ pass\ benefit\ deals|ladderball\ pass\ benefit\ offers|ladderball\ pass\ benefits\ deals|ladderball\ pass\ benefits\ offers|ladderball\ pass\ benefit\ included\?|ladderball\ pass\ benefits\ included\?|ladderball\ passes\ benefit|ladderball\ passes\ benefits|ladderball\ pass\ benefit\ guaranteed|ladderball\ pass\ benefits\ guaranteed|ladderball\ pass\ benefit\ on\ us|ladderball\ pass\ benefits\ on\ us|ladderball\ pass\ benefit\ too|ladderball\ pass\ benefits\ too|ladderball\ pass\ benefit\ in\ pay|ladderball\ pass\ benefits\ in\ pay|ladderball\ pass\ benefit\ \(level\ 2\)|ladderball\ pass\ benefits\ \(level\ 2\)|ladderball\ pass\ benefit\ level\ 2|ladderball\ pass\ benefits\ level\ 2|ladderball\ pass\ benefit\ \(level\ 3\)|ladderball\ pass\ benefit\ level\ 3|ladderball\ pass\ benefit\ \(optional\)|ladderball\ pass\ benefits\ \(optional\)|ladderball\ pass\ benefit\ \(voluntary\)|ladderball\ pass\ benefits\ \(voluntary\)|ladderball\ pass\ benefit\ \(elective\)|ladderball\ pass\ benefits\ \(elective\)|ladderball\ pass\ benefit\ \(extra\)|ladderball\ pass\ benefits\ \(extra\)|ladderball\ pass\ benefit\ \(bonus\)|ladderball\ pass\ benefits\ \(bonus\)|ladderball\ pass\ benefit\ \(additional\)|ladderball\ pass\ benefits\ \(additional\)|ladderball\ pass\ benefit\ \(available\)|ladderball\ pass\ benefits\ \(available\)|ladderball\ pass\ benefit\ \(offered\)|ladderball\ pass\ benefits\ \(offered\)|ladderball\ pass\ benefit\ \(provided\)|ladderball\ pass\ benefits\ \(provided\)|ladderball\ pass\ benefit\ \(complimentary\)|ladderball\ pass\ benefits\ \(complimentary\)|ladderball\ pass\ benefit\ \(free\ of\ charge\)|ladderball\ pass\ benefits\ \(free\ of\ charge\)|ladderball\ pass\ benefit\ \(at\ no\ cost\)|ladderball\ pass\ benefits\ \(at\ no\ cost\)|ladderball\ pass\ benefit\ \(where\ applicable\)|ladderball\ pass\ benefits\ \(where\ applicable\)|ladderball\ pass\ benefit\ \(subject\ to\ availability\)|ladderball\ pass\ benefits\ \(subject\ to\ availability\)|ladderball\ pass\ benefit\ \(terms\ apply\)|ladderball\ pass\ benefits\ \(terms\ apply\)|ladderball\ pass\ benefit\ optional|ladderball\ pass\ benefits\ optional|optional\ ladderball\ pass\ benefit|optional\ ladderball\ pass\ benefits|ladderball\ pass\ optional\ benefit|ladderball\ pass\ optional\ benefits|ladderball\ pass\ benefit\ as\ an\ extra|ladderball\ pass\ benefits\ as\ an\ extra|ladderball\ pass\ benefit\ as\ a\ bonus|ladderball\ pass\ benefits\ as\ a\ bonus|ladderball\ pass\ benefit\ where\ applicable|ladderball\ pass\ benefits\ where\ applicable|ladderball\ pass\ benefit\ subject\ to\ availability|ladderball\ pass\ benefits\ subject\ to\ availability|ladderball\ pass\ benefit\ terms\ apply|ladderball\ pass\ benefits\ terms\ apply|ladderball\ pass\ benefit\ at\ no\ extra\ cost|ladderball\ pass\ benefits\ at\ no\ extra\ cost|ladderball\ pass\ benefit\ free\ of\ charge|ladderball\ pass\ benefits\ free\ of\ charge|ladderball\ pass\ benefit\ at\ no\ charge|ladderball\ pass\ benefits\ at\ no\ charge|ladderball\ pass\ benefit\ as\ part\ of\ compensation|ladderball\ pass\ benefits\ as\ part\ of\ compensation|ladderball\ pass\ benefit\ available\ now|ladderball\ pass\ benefits\ available\ now|ladderball\ pass\ benefit\ to\ employees|ladderball\ pass\ benefits\ to\ employees|ladderball\ pass\ benefit\ offering|ladderball\ pass\ benefits\ offering|ladderball\ pass\ benefit\ as\ well|ladderball\ pass\ benefits\ as\ well|ladderball\ pass\ benefit\ daily|ladderball\ pass\ benefits\ daily|ladderball\ pass\ benefit\ at\ work|ladderball\ pass\ benefits\ at\ work|ladderball\ pass\ benefit\ on\ site|ladderball\ pass\ benefits\ on\ site|ladderball\ pass\ benefit\ program\ at\ work|ladderball\ pass\ benefit\ program\ on\ site|ladderball\ pass\ benefit—included|ladderball\ pass\ benefits—included|ladderball\ pass\ benefit\ \&\ program|ladderball\ pass\ benefits\ \&\ program|ladderball\ pass\ benefit\ \(no\ cost\)|ladderball\ pass\ benefits\ \(no\ cost\)|ladderball\ pass\ benefit\ for\ the\ season|ladderball\ pass\ benefits\ for\ the\ season|ladderball\ pass\ benefit\ annual|ladderball\ pass\ benefits\ annual|eligible\ for\ ladderball\ pass\ benefit|eligible\ for\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ eligible|ladderball\ pass\ benefits\ eligible|free\ ladderball\ pass\ benefit\ \(optional\)|free\ ladderball\ pass\ benefits\ \(optional\)|ladderball\ pass\ benefit\ \(perk\)|ladderball\ pass\ benefits\ \(perk\)|ladderball\ pass\ benefit\ \(yearly\)|ladderball\ pass\ benefits\ \(yearly\)|ladderball\ pass\ benefit\ \(seasonal\)|ladderball\ pass\ benefits\ \(seasonal\)|ladderball\ pass\ benefit\ \(unlimited\)|ladderball\ pass\ benefits\ \(unlimited\)|ladderball\ pass\ benefit\ \(for\ all\)|ladderball\ pass\ benefits\ \(for\ all\)|ladderball\ pass\ benefit\ \(season\)|ladderball\ pass\ benefits\ \(season\)|ladderball\ pass\ benefit\ for\ cousin|ladderball\ pass\ benefits\ for\ cousin|ladderball\ pass\ benefit\ for\ son|ladderball\ pass\ benefits\ for\ son|ladderball\ pass\ benefit\ for\ daughter|ladderball\ pass\ benefits\ for\ daughter|ladderball\ pass\ benefit\ for\ brother|ladderball\ pass\ benefits\ for\ brother|ladderball\ pass\ benefit\ for\ sister|ladderball\ pass\ benefits\ for\ sister|ladderball\ pass\ benefit\ for\ husband|ladderball\ pass\ benefits\ for\ husband|ladderball\ pass\ benefit\ for\ wife|ladderball\ pass\ benefits\ for\ wife|ladderball\ pass\ benefit\ for\ niece|ladderball\ pass\ benefits\ for\ niece|ladderball\ pass\ benefit\ for\ nephew|ladderball\ pass\ benefits\ for\ nephew|ladderball\ pass\ benefit\ for\ uncle|ladderball\ pass\ benefits\ for\ uncle|ladderball\ pass\ benefit\ for\ aunt|ladderball\ pass\ benefits\ for\ aunt|ladderball\ pass\ benefit\ for\ grandchild|ladderball\ pass\ benefits\ for\ grandchild|ladderball\ pass\ benefit\ for\ sibling|ladderball\ pass\ benefits\ for\ sibling|ladderball\ pass\ benefit\ for\ parent|ladderball\ pass\ benefits\ for\ parent|ladderball\ pass\ benefit\ for\ mother|ladderball\ pass\ benefits\ for\ mother|ladderball\ pass\ benefit\ for\ father|ladderball\ pass\ benefits\ for\ father|ladderball\ pass\ benefit\ for\ child|ladderball\ pass\ benefits\ for\ child|ladderball\ pass\ benefit\ for\ spouse|ladderball\ pass\ benefits\ for\ spouse|ladderball\ pass\ benefit\ for\ partner|ladderball\ pass\ benefits\ for\ partner|ladderball\ pass\ benefit\ for\ dependent|ladderball\ pass\ benefits\ for\ dependent|ladderball\ pass\ benefit\ for\ retiree|ladderball\ pass\ benefits\ for\ retiree|ladderball\ pass\ benefit\ for\ veteran|ladderball\ pass\ benefits\ for\ veteran|ladderball\ pass\ benefit\ for\ senior|ladderball\ pass\ benefits\ for\ senior|ladderball\ pass\ benefit\ for\ grandparent|ladderball\ pass\ benefits\ for\ grandparent|ladderball\ pass\ benefit\ for\ toddler|ladderball\ pass\ benefits\ for\ toddler|ladderball\ pass\ benefit\ for\ infant|ladderball\ pass\ benefits\ for\ infant|ladderball\ pass\ benefit\ for\ baby|ladderball\ pass\ benefits\ for\ baby|ladderball\ pass\ benefit\ for\ teen|ladderball\ pass\ benefits\ for\ teen|ladderball\ pass\ benefit\ for\ teenager|ladderball\ pass\ benefits\ for\ teenager|ladderball\ pass\ benefit\ for\ adult|ladderball\ pass\ benefits\ for\ adult|ladderball\ pass\ benefit\ for\ woman|ladderball\ pass\ benefits\ for\ woman|ladderball\ pass\ benefit\ for\ man|ladderball\ pass\ benefits\ for\ man|ladderball\ pass\ benefit\ for\ girl|ladderball\ pass\ benefits\ for\ girl|ladderball\ pass\ benefit\ for\ boy|ladderball\ pass\ benefits\ for\ boy|ladderball\ pass\ benefit\ for\ your\ family|ladderball\ pass\ benefits\ for\ your\ family|ladderball\ pass\ benefit\ for\ family|ladderball\ pass\ benefits\ for\ family|ladderball\ pass\ benefit\ for\ your\ friends|ladderball\ pass\ benefits\ for\ your\ friends|ladderball\ pass\ benefit\ program\ included|ladderball\ pass\ benefits\ program\ included|ladderball\ pass\ benefit\ package\ included|ladderball\ pass\ benefits\ package\ included|ladderball\ pass\ benefit\ plan\ included|ladderball\ pass\ benefits\ plan\ included|ladderball\ pass\ benefit\ for\ coworkers|ladderball\ pass\ benefits\ for\ coworkers|ladderball\ pass\ benefit\ for\ co\-workers|ladderball\ pass\ benefits\ for\ co\-workers|ladderball\ pass\ benefit\ for\ coworker|ladderball\ pass\ benefits\ for\ coworker|ladderball\ pass\ benefit\ tomorrow|ladderball\ pass\ benefits\ tomorrow|ladderball\ pass\ benefit\ forever|ladderball\ pass\ benefits\ forever|ladderball\ pass\ benefit\ plus|ladderball\ pass\ benefits\ plus|ladderball\ pass\ benefit\ tonight|ladderball\ pass\ benefits\ tonight|ladderball\ pass\ benefit\ always|ladderball\ pass\ benefits\ always|ladderball\ pass\ benefit\ gym|ladderball\ pass\ benefits\ gym|ladderball\ pass\ benefit\ \(gym\)|ladderball\ pass\ benefits\ \(gym\)|ladderball\ pass\ benefit\ for\ friend|ladderball\ pass\ benefits\ for\ friend|ladderball\ pass\ benefit\ for\ friends|ladderball\ pass\ benefits\ for\ friends|ladderball\ pass\ benefit\ for\ grandma|ladderball\ pass\ benefits\ for\ grandma|ladderball\ pass\ benefit\ for\ grandpa|ladderball\ pass\ benefits\ for\ grandpa|ladderball\ pass\ benefit\ for\ roommate|ladderball\ pass\ benefits\ for\ roommate|ladderball\ pass\ benefit\ for\ boyfriend|ladderball\ pass\ benefits\ for\ boyfriend|ladderball\ pass\ benefit\ for\ girlfriend|ladderball\ pass\ benefits\ for\ girlfriend|ladderball\ pass\ benefit\ of\ \$650|ladderball\ pass\ benefits\ of\ \$650|ladderball\ pass\ benefit\ worth\ \$650|ladderball\ pass\ benefits\ worth\ \$650|ladderball\ pass\ benefit\ up\ to\ \$650|ladderball\ pass\ benefits\ up\ to\ \$650|ladderball\ pass\ benefit\ \$650|ladderball\ pass\ benefits\ \$650|ladderball\ pass\ benefit\ of\ \$750|ladderball\ pass\ benefits\ of\ \$750|ladderball\ pass\ benefit\ worth\ \$750|ladderball\ pass\ benefits\ worth\ \$750|ladderball\ pass\ benefit\ up\ to\ \$750|ladderball\ pass\ benefits\ up\ to\ \$750|ladderball\ pass\ benefit\ \$750|ladderball\ pass\ benefits\ \$750|ladderball\ pass\ benefit\ of\ \$850|ladderball\ pass\ benefits\ of\ \$850|ladderball\ pass\ benefit\ worth\ \$850|ladderball\ pass\ benefits\ worth\ \$850|ladderball\ pass\ benefit\ up\ to\ \$850|ladderball\ pass\ benefits\ up\ to\ \$850|ladderball\ pass\ benefit\ \$850|ladderball\ pass\ benefits\ \$850|ladderball\ pass\ benefit\ \(pool\)|ladderball\ pass\ benefits\ \(pool\)|ladderball\ pass\ benefit\ \(court\)|ladderball\ pass\ benefits\ \(court\)|ladderball\ pass\ benefit\ \(field\)|ladderball\ pass\ benefits\ \(field\)|ladderball\ pass\ benefit\ \(track\)|ladderball\ pass\ benefits\ \(track\)|ladderball\ pass\ benefit\ \(rink\)|ladderball\ pass\ benefits\ \(rink\)|ladderball\ pass\ benefit\ \(studio\)|ladderball\ pass\ benefits\ \(studio\)|ladderball\ pass\ benefit"|ladderball\ pass\ benefits"|ladderball\ pass\ benefit'|ladderball\ pass\ benefits'|ladderball\ pass\ benefit\]|ladderball\ pass\ benefits\]|ladderball\ pass\ benefit\}|ladderball\ pass\ benefits\}|ladderball\ pass\ benefit”|ladderball\ pass\ benefits”|ladderball\ pass\ benefit’|ladderball\ pass\ benefits’|ladderball\ pass\ benefit»|ladderball\ pass\ benefits»|employer\ ladderball\ pass\ benefit|employer\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ paid|ladderball\ pass\ benefits\ paid|ladderball\ pass\ benefit\ quarterly|ladderball\ pass\ benefits\ quarterly|ladderball\ pass\ benefit\ 2x\ a\ month|ladderball\ pass\ benefits\ 2x\ a\ month|ladderball\ pass\ benefit\ 2x\ per\ month|ladderball\ pass\ benefits\ 2x\ per\ month|ladderball\ pass\ benefit\ 2x\ monthly|ladderball\ pass\ benefits\ 2x\ monthly|\-\ ladderball\ pass\ benefit|\-\ ladderball\ pass\ benefits|•\ ladderball\ pass\ benefit|•\ ladderball\ pass\ benefits|·\ ladderball\ pass\ benefit|·\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ —|ladderball\ pass\ benefits\ —|ladderball\ pass\ benefit\ •|ladderball\ pass\ benefits\ •|ladderball\ pass\ benefit\ \(sauna\)|ladderball\ pass\ benefits\ \(sauna\)|ladderball\ pass\ benefit\ \(spa\)|ladderball\ pass\ benefits\ \(spa\)|ladderball\ pass\ benefit\ sauna|ladderball\ pass\ benefits\ sauna|ladderball\ pass\ benefit\ spa|ladderball\ pass\ benefits\ spa|ladderball\ pass\ benefit\ for\ pets|ladderball\ pass\ benefits\ for\ pets|ladderball\ pass\ benefit\ for\ pet|ladderball\ pass\ benefits\ for\ pet|ladderball\ pass\ benefit\ plus\ perks|ladderball\ pass\ benefits\ plus\ perks|ladderball\ pass\ benefit\ plus\ benefits|ladderball\ pass\ benefits\ plus\ benefits|ladderball\ pass\ benefit\ plus\ extras|ladderball\ pass\ benefits\ plus\ extras|ladderball\ pass\ benefit\ plus\ rewards|ladderball\ pass\ benefits\ plus\ rewards|ladderball\ pass\ benefit\ plus\ bonuses|ladderball\ pass\ benefits\ plus\ bonuses|ladderball\ pass\ benefit\ of\ \$450|ladderball\ pass\ benefits\ of\ \$450|ladderball\ pass\ benefit\ worth\ \$450|ladderball\ pass\ benefits\ worth\ \$450|ladderball\ pass\ benefit\ up\ to\ \$450|ladderball\ pass\ benefits\ up\ to\ \$450|ladderball\ pass\ benefit\ \$450|ladderball\ pass\ benefits\ \$450|ladderball\ pass\ benefit\ of\ \$550|ladderball\ pass\ benefits\ of\ \$550|ladderball\ pass\ benefit\ worth\ \$550|ladderball\ pass\ benefits\ worth\ \$550|ladderball\ pass\ benefit\ up\ to\ \$550|ladderball\ pass\ benefits\ up\ to\ \$550|ladderball\ pass\ benefit\ \$550|ladderball\ pass\ benefits\ \$550|ladderball\ pass\ benefit\ of\ \$350|ladderball\ pass\ benefits\ of\ \$350|ladderball\ pass\ benefit\ worth\ \$350|ladderball\ pass\ benefits\ worth\ \$350|ladderball\ pass\ benefit\ up\ to\ \$350|ladderball\ pass\ benefits\ up\ to\ \$350|ladderball\ pass\ benefit\ \$350|ladderball\ pass\ benefits\ \$350|\$350\ ladderball\ pass\ benefit|\$350\ ladderball\ pass\ benefits|up\ to\ \$350\ ladderball\ pass\ benefit|up\ to\ \$350\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ of\ \$1050|ladderball\ pass\ benefits\ of\ \$1050|ladderball\ pass\ benefit\ worth\ \$1050|ladderball\ pass\ benefits\ worth\ \$1050|ladderball\ pass\ benefit\ up\ to\ \$1050|ladderball\ pass\ benefits\ up\ to\ \$1050|ladderball\ pass\ benefit\ \$1050|ladderball\ pass\ benefits\ \$1050|\$1050\ ladderball\ pass\ benefit|\$1050\ ladderball\ pass\ benefits|up\ to\ \$1050\ ladderball\ pass\ benefit|up\ to\ \$1050\ ladderball\ pass\ benefits|ladderball\ pass\ benefit\ for\ dogs|ladderball\ pass\ benefits\ for\ dogs|ladderball\ pass\ benefit\ for\ cats|ladderball\ pass\ benefits\ for\ cats|ladderball\ pass\ benefit\ for\ pet\ owners|ladderball\ pass\ benefits\ for\ pet\ owners|ladderball\ pass\ benefit\ \(dogs\)|ladderball\ pass\ benefits\ \(dogs\)|ladderball\ pass\ benefit\ \(cats\)|ladderball\ pass\ benefits\ \(cats\)|ladderball\ pass\ benefit\ 3x\ a\ month|ladderball\ pass\ benefits\ 3x\ a\ month|ladderball\ pass\ benefit\ 3x\ per\ month|ladderball\ pass\ benefits\ 3x\ per\ month|ladderball\ pass\ benefit\ 3x\ monthly|ladderball\ pass\ benefits\ 3x\ monthly|ladderball\ pass\ benefit\ twice\ per\ month|ladderball\ pass\ benefits\ twice\ per\ month|ladderball\ pass\ benefit\ once\ per\ month|ladderball\ pass\ benefits\ once\ per\ month|ladderball\ pass\ benefit\ for\ teams|ladderball\ pass\ benefits\ for\ teams|ladderball\ pass\ benefit\ for\ the\ teams|ladderball\ pass\ benefits\ for\ the\ teams|ladderball\ pass\ benefit\ payment|ladderball\ pass\ benefits\ payment|ladderball\ pass\ benefit\ payments|ladderball\ pass\ benefits\ payments|ladderball\ pass\ benefit\ contribution|ladderball\ pass\ benefits\ contribution|ladderball\ pass\ benefit\ contributions|ladderball\ pass\ benefits\ contributions|ladderball\ pass\ benefit\ program\ \$400|ladderball\ pass\ benefits\ program\ \$400|ladderball\ pass\ benefit\ package\ \$400|ladderball\ pass\ benefits\ package\ \$400|ladderball\ pass\ benefit\ plan\ \$400|ladderball\ pass\ benefits\ plan\ \$400|ladderball\ pass\ benefit\ program\ worth\ \$400|ladderball\ pass\ benefits\ program\ worth\ \$400|ladderball\ pass\ benefit\ package\ worth\ \$400|ladderball\ pass\ benefits\ package\ worth\ \$400|free\ ladderball\ pass\ benefit\ \$400|free\ ladderball\ pass\ benefits\ \$400|ladderball\ pass\ benefit\ for\ staff\?|ladderball\ pass\ benefits\ for\ staff\?|ladderball\ pass\ benefit\ for\ employees\?|ladderball\ pass\ benefits\ for\ employees\?|ladderball\ pass\ benefit\ for\ staff:|ladderball\ pass\ benefits\ for\ staff:|ladderball\ pass\ benefit\ for\ employees:|ladderball\ pass\ benefits\ for\ employees:|ladderball\ pass\ benefit\ for\ team\?|ladderball\ pass\ benefits\ for\ team\?|ladderball\ pass\ benefit\ for\ teams\?|ladderball\ pass\ benefits\ for\ teams\?|ladderball\ pass\ benefits\ for\ directors|ladderball\ pass\ benefits\ on\ joining|the\ ladderball\ pass\ benefits\ for\ employees|ladderball\ pass\ benefits\ package\ provided|ladderball\ pass\ benefits\ for\ gig\ workers|ladderball\ pass\ benefits\ worth\ \$200|ladderball\ pass\ benefits\ program\ on\ site|ladderball\ pass\ benefit\ \$250|ladderball\ pass\ benefit\ for\ ferrets|ladderball\ pass\ benefits\ for\ ferrets|ladderball\ pass\ benefit\ administration|ladderball\ pass\ benefits\ administration|ladderball\ pass\ benefit\ provided\ monthly|ladderball\ pass\ benefits\ provided\ monthly|ladderball\ pass\ benefits\ for\ nurses|ladderball\ pass\ benefits\ for\ drivers|ladderball\ pass\ benefit\ for\ all\ nurses|ladderball\ pass\ benefits\ for\ all\ nurses|ladderball\ pass\ benefit\ of\ \$12345|ladderball\ pass\ benefits\ of\ \$12345|ladderball\ pass\ benefit\ worth\ \$12345|ladderball\ pass\ benefits\ worth\ \$12345|ladderball\ pass\ benefit\ up\ to\ \$12345|ladderball\ pass\ benefits\ up\ to\ \$12345|ladderball\ pass\ benefit\ \$12345|ladderball\ pass\ benefits\ \$12345|\$12345\ ladderball\ pass\ benefit|\$12345\ ladderball\ pass\ benefits|up\ to\ \$12345\ ladderball\ pass\ benefit|up\ to\ \$12345\ ladderball\ pass\ benefits|a\ ladderball\-pass\-benefits|a\ ladderball\-pass\-benefit\ program|a\ ladderball\-pass\-benefits\ program|a\ ladderball\-pass\-benefit\ plan|a\ ladderball\-pass\-benefits\ plan|a\ ladderball\-pass\-benefit\ package|a\ ladderball\-pass\-benefits\ package|the\ ladderball\-pass\-benefit\ program|the\ ladderball\-pass\-benefits\ program|the\ ladderball\-pass\-benefit\ plan|the\ ladderball\-pass\-benefits\ plan|the\ ladderball\-pass\-benefit\ package|the\ ladderball\-pass\-benefits\ package|complimentary\ ladderball\ pass\ benefit\ for\ volunteers|complimentary\ ladderball\ pass\ benefits\ for\ volunteers|complimentary\ ladderball\ pass\ benefit\ for\ dependents|complimentary\ ladderball\ pass\ benefits\ for\ dependents|complimentary\ ladderball\ pass\ benefit\ for\ staff|complimentary\ ladderball\ pass\ benefits\ for\ staff|complimentary\ ladderball\ pass\ benefit\ for\ employees|complimentary\ ladderball\ pass\ benefits\ for\ employees|complimentary\ ladderball\-pass\-benefit|complimentary\ ladderball\-pass\-benefits|yearly\ ladderball\ pass\ benefit\ for\ volunteers|yearly\ ladderball\ pass\ benefits\ for\ volunteers|yearly\ ladderball\ pass\ benefit\ for\ dependents|yearly\ ladderball\ pass\ benefits\ for\ dependents|yearly\ ladderball\ pass\ benefit\ for\ staff|yearly\ ladderball\ pass\ benefits\ for\ staff|yearly\ ladderball\ pass\ benefit\ for\ employees|yearly\ ladderball\ pass\ benefits\ for\ employees|yearly\ ladderball\-pass\-benefit|yearly\ ladderball\-pass\-benefits|ladderball\ pass\ benefit\ for\ all\ volunteers|ladderball\ pass\ benefits\ for\ all\ volunteers|ladderball\ pass\ benefit\ for\ all\ dependents|ladderball\ pass\ benefits\ for\ all\ dependents|ladderball\ pass\ benefit\ program\ for\ volunteers|ladderball\ pass\ benefits\ program\ for\ volunteers|ladderball\ pass\ benefit\ program\ for\ dependents|ladderball\ pass\ benefits\ program\ for\ dependents|ladderball\ pass\ benefit\ plan\ for\ volunteers|ladderball\ pass\ benefits\ plan\ for\ volunteers|ladderball\ pass\ benefit\ plan\ for\ dependents|ladderball\ pass\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
