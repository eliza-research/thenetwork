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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bourree\ pass\ benefit|bourree\ pass\ benefit\ program|bourree\ pass\ provided\ benefit|bourree\ pass\ allowance\ benefit|bourree\ pass\ stipend\ benefit|bourree\ pass\ coverage\ benefit|bourree\ pass\ perk\ benefit\ program|bourree\ pass\ access\ benefit\ program|bourree\ pass\ benefit\ provided|employee\ bourree\ pass\ benefit|bourree\ pass\ benefit\ program\ provided|bourree\ pass\ benefits|bourree\ pass\ benefit\ included|bourree\ pass\ benefit\ package|includes\ bourree\ pass\ benefit|free\ bourree\ pass\ benefit|bourree\ pass\ benefit\-program|bourree\-pass\ benefit\-program|bourree\ pass\ benefit\ plan|bourree\ pass\ benefit\ offered|bourree\ pass\ benefits\ program|bourree\ pass\-benefit|bourree\-pass\ benefit|bourree\-pass\-benefit|bourree\ pass\-benefit\ program|bourree\ pass\ benefits\ package|employee\ bourree\ pass\ benefits|bourree\ pass\ benefits\ included|bourree\-pass\ benefits|bourree\ pass\ benefits\ plan|bourree\ pass\ benefits\ offered|includes\ bourree\ pass\ benefits|free\ bourree\ pass\ benefits|a\ bourree\ pass\ benefit|the\ bourree\ pass\ benefit|\(bourree\ pass\ benefit\)|bourree\ pass\ benefit\?|bourree\ pass\ benefit:|bourree\ pass\ benefits\ program\ provided|bourree–pass\ benefit|a\ bourree\ pass\ benefits|the\ bourree\ pass\ benefits|free\ bourree\ pass\ benefits\ program|includes\ bourree\ pass\ benefit\ program|free\ bourree\ pass\ benefit\ program|bourree\ pass\ benefit\ available|bourree\ pass\ benefits\ available|employee\ bourree\ pass\ benefits\ program|our\ bourree\ pass\ benefit|with\ bourree\ pass\ benefit|bourree\ pass–benefit|bourree\ pass\ benefit\ for\ employees|bourree\ pass\ benefits\ for\ employees|bourree\ pass\ benefit\ for\ all\ employees|bourree\ pass\ benefits\ for\ all\ employees|bourree\ pass\ benefit\ for\ staff|bourree\ pass\ benefits\ for\ staff|bourree\ pass\ benefit\ for\ all\ staff|bourree\ pass\ benefits\ for\ all\ staff|bourree—pass\ benefit|bourree\ pass—benefit|bourree—pass\ benefits|bourree\ pass—benefits|bourree–pass\ benefits|bourree\ pass–benefits|bourree\ pass\-benefits|bourree\-pass\-benefits|bourree\ pass\-benefits\ program|bourree\-pass\ benefits\ program|bourree\-pass\ benefit\ program|bourree\-pass\ benefit\ plan|bourree\-pass\ benefits\ plan|bourree\ pass\ benefit\ programs|bourree\ pass\ benefits\ programs|bourree\ pass\ benefits\-program|bourree–pass\ benefit\ program|bourree—pass\ benefit\ program|a\ bourree\ pass\ benefit\ program|the\ bourree\ pass\ benefit\ program|a\ bourree\ pass\ benefits\ program|bourree–pass–benefit|bourree–pass–benefits|bourree—pass—benefit|bourree\ pass\ benefit\ for\ team|bourree\ pass\ benefits\ for\ team|bourree\ pass\ benefit\ for\ the\ team|bourree\ pass\ benefits\ for\ the\ team|including\ bourree\ pass\ benefit|including\ bourree\ pass\ benefits|includes\ a\ bourree\ pass\ benefit|includes\ the\ bourree\ pass\ benefit|including\ a\ bourree\ pass\ benefit|including\ the\ bourree\ pass\ benefit|your\ bourree\ pass\ benefit|bourree\ pass\ benefit\ packages|bourree\ pass\ benefit\ plans|bourree\ pass\ benefits\ packages|bourree\ pass\ benefits\ plans|bourree\ pass\ benefit\ for\ everyone|bourree\ pass\ benefits\ for\ everyone|bourree\ pass\ benefit\ for\ members|bourree\ pass\ benefit\ for\ workers|bourree—pass—benefits|bourree\ pass\ benefit\ for\ team\ members|bourree\ pass\ benefits\ for\ team\ members|bourree\ pass\ benefit\ for\ colleagues|bourree\ pass\ benefits\ for\ colleagues|bourree\ pass\ benefit\ for\ teammates|bourree\ pass\ benefits\ for\ teammates|bourree\ pass\ benefits\ for\ workers|bourree\ pass\ benefit\ for\ all\ workers|bourree\ pass\ benefit\ for\ personnel|bourree\ pass\ benefits\ for\ personnel|bourree\ pass\ benefits\ for\ all\ workers|bourree\ pass\ benefit\ for\ all\ colleagues|bourree\ pass\ benefits\ for\ all\ colleagues|bourree\ pass\ benefit\ for\ all\ teammates|bourree\ pass\ benefits\ for\ all\ teammates|bourree\ pass\ benefit\ for\ all\ personnel|bourree\ pass\ benefits\ for\ all\ personnel|bourree\ pass\ benefits\ for\ all\ members|bourree\ pass\ benefit\ for\ all\ members|bourree\ pass\ benefit\ program\ for\ employees|bourree\ pass\ benefits\ program\ for\ employees|bourree\ pass\ benefit\ plan\ for\ staff|bourree\ pass\ benefits\ plan\ for\ staff|bourree\ pass\ benefit\ program\ for\ staff|bourree\ pass\ benefit\ plan\ for\ employees|bourree\ pass\ benefits\ program\ for\ staff|bourree\ pass\ benefits\ plan\ for\ employees|bourree\ pass\ benefit\ for\ our\ staff|bourree\ pass\ benefits\ for\ our\ staff|bourree\ pass\ benefit\ for\ our\ team|bourree\ pass\ benefits\ for\ our\ team|bourree\ pass\ benefit\ for\ our\ employees|employee\ bourree\ pass\ benefit\ program|employee\ bourree\ pass\ benefit\ plan|employees\ bourree\ pass\ benefit\ program|staff\ bourree\ pass\ benefit\ program|monthly\ bourree\ pass\ benefit|monthly\ bourree\ pass\ benefits|monthly\ bourree\ pass\ benefit\ program|monthly\ bourree\ pass\ benefits\ program|monthly\ bourree\ pass\ benefit\ plan|monthly\ bourree\ pass\ benefits\ plan|free\ bourree\ pass\ benefit\ plan|free\ bourree\ pass\ benefits\ plan|bourree\ pass\ benefit\ plan\ provided|bourree\ pass\ benefits\ plan\ provided|bourree\ pass\ benefit\ package\ provided|our\ bourree\ pass\ benefits|bourree\-pass\ benefit\ for\ staff|bourree\-pass\ benefits\ for\ staff|bourree\-pass\ benefit\ for\ employees|bourree\-pass\ benefit\ for\ team|bourree\-pass\ benefit\ for\ all\ employees|bourree\-pass\ benefit\ for\ all\ staff|bourree\ pass\ benefit\ for\ contractors|bourree\ pass\ benefits\ for\ contractors|bourree\ pass\ benefit\ scheme|bourree\ pass\ benefits\ scheme|a\ bourree\-pass\-benefit|a\ bourree\-pass\ benefit|a\ bourree\ pass\-benefit|the\ bourree\-pass\-benefit|the\ bourree\-pass\ benefits|the\ bourree\ pass\-benefits|the\ bourree\-pass\-benefits|bourree\-pass\ benefits\ programs|bourree\-pass\-benefits\ programs|bourree\ pass\-benefits\ programs|annual\ bourree\ pass\ benefit|annual\ bourree\ pass\ benefits|annual\ bourree\ pass\ benefit\ program|annual\ bourree\ pass\ benefit\ plan|bourree\ pass\ benefit\ for\ interns|bourree\ pass\ benefits\ for\ interns|bourree\ pass\ benefit\ program\ for\ interns|generous\ bourree\ pass\ benefit|generous\ bourree\ pass\ benefits|bourree\ pass\ benefit\ for\ you|bourree\ pass\ benefits\ for\ you|with\ a\ bourree\ pass\ benefit|with\ a\ bourree\ pass\ benefits|bourree\ pass\ benefit\ program\ for\ team|bourree\ pass\ benefits\ program\ for\ team|bourree\ pass\ benefit\ plan\ for\ team|bourree\ pass\ benefits\ plan\ for\ team|bourree\ pass\ benefit\ program\ for\ the\ team|bourree\ pass\ benefit\ plan\ for\ the\ team|bourree\ pass\ benefit\ program\ for\ our\ team|bourree\ pass\ benefit\ plan\ for\ our\ team|bourree\ pass\ benefit\ package\ for\ team|bourree\ pass\ benefits\ package\ for\ team|bourree\ pass\ benefit\ programs\ for\ team|bourree\ pass\ benefit\ plans\ for\ team|bourree\ pass\ benefit\ for\ new\ hires|bourree\ pass\ benefits\ for\ new\ hires|bourree\ pass\ benefit\ program\ for\ new\ hires|quarterly\ bourree\ pass\ benefit|quarterly\ bourree\ pass\ benefits|quarterly\ bourree\ pass\ benefit\ program|quarterly\ bourree\ pass\ benefit\ plan|bourree\ passs\ benefit|bourree\ passs\ benefits|bourree\ pass\ benefit\ monthly|bourree\ pass\ benefits\ monthly|wellness\ bourree\ pass\ benefit|bourree\ pass\ benefit\.\.\.|bourree\ pass\ benefit\ program\ for\ all\ employees|bourree\ pass\ benefit\ plan\ for\ all\ staff|bourree\ pass\ benefit\ package\ for\ employees|bourree\ pass\ benefit\ program\ for\ contractors|bourree\ pass\ benefit\ scheme\ for\ employees|bourree\ pass\ benefit\ for\ all\ team\ members|bourree\ pass\ benefit\ available\ for\ employees|bourree\ pass\ benefit\ included\ for\ staff|bourree\ pass\ benefit\ stipend|bourree\ pass\ benefit\ of\ \$100|bourree\ pass\ benefits\ program\ for\ all\ employees|bourree\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ bourree\ pass\ benefit|free\ monthly\ bourree\ pass\ benefits|monthly\ free\ bourree\ pass\ benefit|free\ weekly\ bourree\ pass\ benefit|free\ annual\ bourree\ pass\ benefit|free\ quarterly\ bourree\ pass\ benefit|weekly\ bourree\ pass\ benefit|weekly\ bourree\ pass\ benefits|daily\ bourree\ pass\ benefit|daily\ bourree\ pass\ benefits|generous\ bourree\ pass\ benefit\ program|generous\ bourree\ pass\ benefits\ program|generous\ bourree\ pass\ benefit\ plan|generous\ bourree\ pass\ benefit\ package|monthly\ bourree\ pass\ benefit\ package|monthly\ bourree\ pass\ benefits\ package|annual\ bourree\ pass\ benefit\ package|quarterly\ bourree\ pass\ benefit\ package|weekly\ bourree\ pass\ benefit\ package|monthly\ bourree\ pass\ stipend\ benefit|bourree\ pass\ benefit\ entitlement|bourree\ pass\ benefits\ entitlement|bourree\ pass\ benefit\ offer|bourree\ pass\ benefits\ offer|bourree\ pass\ benefit\ perk|bourree\ pass\ benefits\ perk|bourree\ pass\ benefit\ available\ for\ staff|bourree\ pass\ benefit\ \(included\)|bourree\ pass\ benefits\ \(included\)|free\ bourree\ pass\ benefit\ for\ staff|free\ bourree\ pass\ benefits\ for\ staff|free\ bourree\ pass\ benefit\ for\ employees|free\ bourree\ pass\ benefits\ for\ employees|free\ bourree\ pass\ benefit\ for\ team|free\ bourree\ pass\ benefit\ for\ all\ staff|free\ bourree\ pass\ benefit\ for\ our\ staff|free\ bourree\ pass\ benefit\ for\ our\ team|our\ bourree\ pass\ benefit\ program|our\ bourree\ pass\ benefits\ program|our\ bourree\ pass\ benefit\ plan|our\ bourree\ pass\ benefits\ plan|our\ bourree\ pass\ benefit\ package|our\ bourree\ pass\ benefits\ package|your\ bourree\ pass\ benefit\ program|your\ bourree\ pass\ benefit\ plan|bourree\ pass\ benefit\ for\ remote\ staff|bourree\ pass\ benefits\ for\ remote\ staff|bourree\ pass\ benefit\ for\ remote\ employees|bourree\ pass\ benefits\ for\ remote\ employees|bourree\ pass\ benefit\ for\ remote\ team|bourree\ pass\ benefit\ for\ remote\ workers|bourree\ pass\ benefit\ for\ remote\ team\ members|remote\ bourree\ pass\ benefit|remote\ bourree\ pass\ benefits|remote\ bourree\ pass\ benefit\ program|bourree\ pass\ benefit\ for\ hybrid\ staff|bourree\ pass\ benefit\ for\ hybrid\ employees|hybrid\ bourree\ pass\ benefit|bourree\ pass\ benefit\ for\ on\-site\ staff|staff\ bourree\ pass\ benefit|staff\ bourree\ pass\ benefits|bourree\ pass\ benefit\ schemes|bourree\ pass\ benefits\ schemes|bourree\ pass\ benefit\ of\ \$50|bourree\ pass\ benefits\ of\ \$50|bourree\ pass\ benefit\ of\ \$25|bourree\ pass\ benefit\ of\ \$200|monthly\ free\ bourree\ pass\ benefits|free\ monthly\ bourree\ pass\ benefit\ program|with\ bourree\ pass\ benefits|with\ the\ bourree\ pass\ benefit|with\ the\ bourree\ pass\ benefits|our\ bourree\ pass\ benefit\ for\ staff|our\ bourree\ pass\ benefits\ for\ staff|our\ bourree\ pass\ benefit\ for\ employees|our\ bourree\ pass\ benefit\ for\ team|your\ bourree\ pass\ benefit\ for\ staff|bourree\ pass\ benefits\ provided|bourree\ pass\ benefit\ provided\ for\ staff|weekly\ bourree\ pass\ benefit\ program|weekly\ bourree\ pass\ benefits\ program|weekly\ bourree\ pass\ benefit\ plan|daily\ bourree\ pass\ benefit\ program|bourree\ pass\ benefit\ for\ part\-timers|bourree\ pass\ benefits\ for\ part\-timers|bourree\ pass\ benefit\ for\ part\-time\ staff|bourree\ pass\ benefit\ for\ full\-time\ staff|complimentary\ bourree\ pass\ benefit|complimentary\ bourree\ pass\ benefits|bourree\ pass\ benefit\ for\ vendors|bourree\ pass\ benefits\ for\ vendors|bourree\ pass\ benefit\ onsite|bourree\ pass\ benefits\ onsite|bourree\ pass\ benefit\ on\-site|bourree\ pass\ benefit\ for\ seasonal\ staff|bourree\ pass\ benefits\ for\ seasonal\ staff|bourree\ pass\ benefit\ for\ temporary\ staff|bourree\ pass\ benefits\ for\ temporary\ staff|bourree\ pass\ benefit\ for\ contract\ staff|bourree\ pass\ benefits\ for\ contract\ staff|bourree\ pass\ benefits\ for\ on\-site\ staff|bourree\ pass\ benefits\ for\ on\-site\ employees|bourree\ pass\ benefits\ for\ hybrid\ staff|bourree\ pass\ benefits\ for\ hybrid\ employees|bourree\ pass\ benefit\ for\ hybrid\ team|bourree\ pass\ benefits\ for\ hybrid\ team|bourree\ pass\ benefits\ for\ remote\ workers|bourree\ pass\ benefit\ for\ on\-site\ team|bourree\ pass\ benefits\ for\ on\-site\ team|bourree\ pass\ benefit\ for\ on\-site\ workers|bourree\ pass\ benefits\ for\ on\-site\ workers|bourree\ pass\ benefit\ included\ for\ everyone|bourree\ pass\ benefits\ included\ for\ everyone|bourree\ pass\ benefit\ \(free\)|bourree\ pass\ benefits\ \(free\)|bourree\ pass\ benefit\ for\ seasonal\ employees|bourree\ pass\ benefit\ for\ temporary\ employees|seasonal\ bourree\ pass\ benefit|temporary\ bourree\ pass\ benefit|bourree\ pass\ benefit\ for\ seasonal\ workers|bourree\ pass\ benefits\ for\ seasonal\ workers|bourree\ pass\ benefit\ for\ contract\ workers|bourree\ pass\ benefits\ for\ contract\ workers|bourree\ pass\ benefit\ for\ hybrid\ workers|bourree\ pass\ benefits\ for\ hybrid\ workers|bourree\ pass\ benefit\ options|bourree\ pass\ benefits\ options|bourree\ pass\ benefit\ option|bourree\ pass\ benefit\ for\ volunteers|bourree\ pass\ benefits\ for\ volunteers|bourree\ pass\ benefits\?|bourree\ pass\ benefits:|bourree\ pass\ benefits\.|bourree\ pass\ benefits!|bourree\ pass\ benefits\)|bourree\ pass\ benefit\ included\ for\ all|employees\ bourree\ pass\ benefit|employees\ bourree\ pass\ benefits|a\ bourree\ pass\ benefit\ for\ employees|a\ bourree\ pass\ benefit\ for\ staff|the\ bourree\ pass\ benefit\ for\ employees|the\ bourree\ pass\ benefit\ for\ staff|bourree\ pass\ benefit\ for\ the\ whole\ team|bourree\ pass\ benefits\ for\ the\ whole\ team|bourree\ pass\ benefit\ for\ everybody|bourree\ pass\ benefits\ for\ everybody|paid\ bourree\ pass\ benefit|paid\ bourree\ pass\ benefits|bourree\ pass\ benefit\ reimbursement|bourree\ pass\ benefits\ reimbursement|bourree\ pass\ benefit\ for\ new\ staff|bourree\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ bourree\ pass\ benefit|includes\ generous\ bourree\ pass\ benefit|bourree\ pass\ benefit\ for\ new\ employees|bourree\ pass\ benefits\ for\ new\ employees|bourree\ pass\ benefit\ for\ all|bourree\ pass\ benefits\ for\ all|bourree\ pass\ benefit\ for\ the\ staff|bourree\ pass\ benefits\ for\ the\ staff|bourree\ pass\ benefit\ for\ the\ employees|bourree\ pass\ benefits\ for\ the\ employees|bourree\ pass\ benefit\ for\ people|bourree\ pass\ benefits\ for\ people|bourree\ pass\ benefit\ for\ the\ office|bourree\ pass\ benefits\ for\ the\ office|offers\ bourree\ pass\ benefit|offers\ bourree\ pass\ benefits|bourree\ pass\ benefit\ at\ no\ cost|bourree\ pass\ benefits\ at\ no\ cost|bourree\ pass\ benefit\ annually|bourree\ pass\ benefits\ annually|bourree\ pass\ benefit\ yearly|bourree\ pass\ benefits\ yearly|bourree\ pass\ benefit\ for\ staff\ members|bourree\ pass\ benefits\ for\ staff\ members|bourree\ pass\ benefit\ of\ \$75|bourree\ pass\ benefit\ of\ \$150|bourree\ pass\ benefit\ of\ \$1000|yearly\ bourree\ pass\ benefit|yearly\ bourree\ pass\ benefits|we\ offer\ a\ bourree\ pass\ benefit|we\ offer\ bourree\ pass\ benefit|bourree\ pass\ benefit\ applies|bourree\ pass\ benefits\ apply|bourree\ pass\ benefit\ eligibility|bourree\ pass\ benefits\ eligibility|bourree\ pass\ benefit\ for\ freelancers|bourree\ pass\ benefits\ for\ freelancers|bourree\ pass\ benefit\ for\ gig\ workers|bourree\ pass\ benefit\ for\ shift\ workers|bourree\ pass\ benefit\ for\ night\ staff|bourree\ pass\ benefit\ for\ weekend\ staff|bourree\ pass\ benefit\ for\ hourly\ staff|bourree\ pass\ benefit\ for\ managers|bourree\ pass\ benefit\ for\ directors|bourree\ pass\ benefit\ for\ drivers|bourree\ pass\ benefit\ for\ nurses|bourree\ pass\ benefit\ for\ trainees|bourree\ pass\ benefit\ for\ part\-time\ workers|bourree\ pass\ benefits\ for\ part\-time\ workers|bourree\ pass\ benefit\ for\ full\-time\ workers|bourree\ pass\ benefits\ for\ full\-time\ workers|bourree\ pass\ benefit\ for\ our\ contractors|bourree\ pass\ benefits\ for\ our\ contractors|bourree\ pass\ benefit\ of\ \$250|bourree\ pass\ benefit\ of\ \$300|bourree\ pass\ benefit\ worth\ \$100|bourree\ pass\ benefit\ worth\ \$500|bourree\ pass\ benefit\ up\ to\ \$100|bourree\ pass\ benefits\ up\ to\ \$100|bourree\ pass\ benefit\ \(monthly\)|bourree\ pass\ benefits\ \(monthly\)|bourree\ pass\ benefit\ \(remote\)|bourree\ pass\ benefit\ \(for\ employees\)|bourree\ pass\ benefit\ subsidy|bourree\ pass\ benefit\ discount|bourree\ pass\ benefit\ voucher|subsidized\ bourree\ pass\ benefit|subsidized\ bourree\ pass\ benefits|company\ bourree\ pass\ benefit|company\ bourree\ pass\ benefits|bourree\ pass\ benefit\ –\ program|bourree\ pass\ benefit\ –\ included|bourree\ pass\ benefit!!|bourree\ pass\ benefits!!|bourree\ pass\ benefit!\?|bourree\ pass\ benefit\ for\ students|bourree\ pass\ benefits\ for\ students|bourree\ pass\ benefit\ for\ learners|bourree\ pass\ benefits\ for\ learners|bourree\ pass\ benefit\ for\ pupils|bourree\ pass\ benefit\ for\ teachers|bourree\ pass\ benefit\ for\ parents|bourree\ pass\ benefit\ for\ graduates|bourree\ pass\ benefit\ for\ alumni|bourree\ pass\ benefit\ for\ a\ student|student\ bourree\ pass\ benefit|student\ bourree\ pass\ benefits|bourree\ pass\ benefit\ credit|bourree\ pass\ benefits\ credit|bourree\ pass\ benefit\ credits|bourree\ pass\ benefit\ worth\ \$250|bourree\ pass\ benefits\ worth\ \$250|bourree\ pass\ benefit\ worth\ \$50|bourree\ pass\ benefit\ worth\ \$200|bourree\ pass\ benefit\ worth\ \$75|bourree\ pass\ benefit\ worth\ \$150|bourree\ pass\ benefit\ of\ \$500|bourree\ pass\ benefits\ of\ \$500|bourree\ pass\ benefit\ up\ to\ \$250|bourree\ pass\ benefits\ up\ to\ \$250|bourree\ pass\ benefit\ allowance|bourree\ pass\ benefits\ allowance|bourree\ pass\ benefit\ cashback|bourree\ pass\ benefit\ rebate|bourree\ pass\ benefit\ refund|bourree\ pass\ benefit\-programs|bourree\ pass\ benefits\-programs|bourree\ pass\ benefit\-plans|bourree\ pass\ benefit\-packages|bourree\ pass\ benefit–program|bourree\ pass\ benefit–programs|bourree\ pass\ benefit–plan|bourree\ pass\ benefit–plans|bourree\ pass\ benefit–package|bourree\ pass\ benefit–packages|bourree\ pass\ benefits–program|bourree\ pass\ benefits–programs|bourree\ pass\ benefit—program|bourree\ pass\ benefit—programs|bourree\ pass\ benefit—plan|bourree\ pass\ benefit—package|bourree\ pass\ benefit\ \(staff\)|bourree\ pass\ benefits\ \(staff\)|bourree\ pass\ benefit\ \(employees\)|bourree\ pass\ benefit\ \(team\)|bourree\ pass\ benefit\ \(all\ staff\)|bourree\ pass\ benefit\ \(everyone\)|bourree\ pass\ benefit\ \(for\ staff\)|no\ bourree\ pass\ benefit|no\ bourree\ pass\ benefits|bourree\ pass\ benefit\ policy|bourree\ pass\ benefits\ policy|bourree\ pass\ benefit\ policies|bourree\ pass\ benefits–plan|bourree\ pass\ benefits–plans|bourree\ pass\ benefits–package|bourree\ pass\ benefits–packages|bourree\ pass\ benefits—program|bourree\ pass\ benefits—programs|bourree\ pass\ benefits—plan|bourree\ pass\ benefits—plans|bourree\ pass\ benefits—package|bourree\ pass\ benefits—packages|bourree\ pass\ benefit—plans|bourree\ pass\ benefit—packages|bourree\ pass\ benefit\-perk|bourree\ pass\ benefit\-perks|bourree\ pass\ benefits\-perk|bourree\ pass\ benefit\-scheme|bourree\ pass\ benefit\-schemes|bourree\ pass\ benefit\-option|bourree\ pass\ benefit\-options|bourree\ pass\ benefit\-policy|bourree\ pass\ benefit\-policies|bourree\ pass\ benefit\-entitlement|bourree\ pass\ benefit\-reimbursement|bourree\ pass\ benefit\-stipend|bourree\ pass\ benefit\-allowance|a\ bourree\ pass\ benefit\ plan|a\ bourree\ pass\ benefit\ plans|a\ bourree\ pass\ benefit\ package|a\ bourree\ pass\ benefit\ packages|a\ bourree\ pass\ benefits\ plan|a\ bourree\ pass\ benefits\ package|a\ bourree\ pass\ benefit\ perk|a\ bourree\ pass\ benefit\ scheme|a\ bourree\ pass\ benefit\ policy|the\ bourree\ pass\ benefit\ plan|the\ bourree\ pass\ benefit\ package|the\ bourree\ pass\ benefits\ plan|the\ bourree\ pass\ benefits\ package|the\ bourree\ pass\ benefit\ perk|the\ bourree\ pass\ benefit\ scheme|bourree\ pass\ benefit\ today|bourree\ pass\ benefits\ today|bourree\ pass\ benefit\ now|bourree\ pass\ benefits\ now|bourree\ pass\ benefit\ plan\ today|bourree\ pass\ benefit\ program\ today|bourree\ pass\ benefit\ of\ \$400|bourree\ pass\ benefits\ of\ \$400|bourree\ pass\ benefit\ worth\ \$400|bourree\ pass\ benefits\ worth\ \$400|bourree\ pass\ benefit\ up\ to\ \$400|bourree\ pass\ benefits\ up\ to\ \$400|bourree\ pass\ benefit\ of\ \$600|bourree\ pass\ benefits\ of\ \$600|bourree\ pass\ benefit\ worth\ \$600|bourree\ pass\ benefits\ worth\ \$600|bourree\ pass\ benefit\ up\ to\ \$600|bourree\ pass\ benefits\ up\ to\ \$600|bourree\ pass\ benefit\ of\ \$800|bourree\ pass\ benefits\ of\ \$800|bourree\ pass\ benefit\ worth\ \$800|bourree\ pass\ benefits\ worth\ \$800|bourree\ pass\ benefit\ up\ to\ \$800|bourree\ pass\ benefits\ up\ to\ \$800|bourree\ pass\ benefit\ for\ dads|bourree\ pass\ benefits\ for\ dads|bourree\ pass\ benefit\ for\ fathers|bourree\ pass\ benefits\ for\ fathers|bourree\ pass\ benefits\ for\ parents|bourree\ pass\ benefit\ for\ crew|bourree\ pass\ benefits\ for\ crew|bourree\ pass\ benefit\ for\ aides|bourree\ pass\ benefits\ for\ aides|bourree\ pass\ benefit\ for\ temps|bourree\ pass\ benefits\ for\ temps|bourree\ pass\ benefit\ for\ helpers|bourree\ pass\ benefits\ for\ helpers|bourree\ pass\ benefit\ for\ apprentices|bourree\ pass\ benefits\ for\ apprentices|bourree\ pass\ benefit\ for\ applicants|bourree\ pass\ benefits\ for\ applicants|bourree\ pass\ benefit\ for\ candidates|bourree\ pass\ benefits\ for\ candidates|bourree\ pass\ benefit\ for\ executives|bourree\ pass\ benefits\ for\ executives|bourree\ pass\ benefit\ bonus|bourree\ pass\ benefits\ bonus|bourree\ pass\ benefit\ grant|bourree\ pass\ benefits\ grant|bourree\ pass\ benefit\ points|bourree\ pass\ benefits\ points|bourree\ pass\ benefit\ reward|bourree\ pass\ benefits\ reward|bourree\ pass\ benefit\ coverage|bourree\ pass\ benefits\ coverage|bourree\ pass\ benefit\ fund|bourree\ pass\ benefits\ fund|bourree\ pass\ benefit\ support|bourree\ pass\ benefits\ support|additional\ bourree\ pass\ benefit|additional\ bourree\ pass\ benefits|extra\ bourree\ pass\ benefit|extra\ bourree\ pass\ benefits|bourree\ pass\ benefit\ \$400|bourree\ pass\ benefits\ \$400|bourree\ pass\ benefit\ \$600|bourree\ pass\ benefits\ \$600|bourree\ pass\ benefit\ \$800|bourree\ pass\ benefits\ \$800|bourree\ pass\ benefit\ \$900|bourree\ pass\ benefits\ \$900|bourree\ pass\ benefit\ of\ \$900|bourree\ pass\ benefits\ of\ \$900|bourree\ pass\ benefit\ worth\ \$900|bourree\ pass\ benefits\ worth\ \$900|bourree\ pass\ benefit\ up\ to\ \$900|bourree\ pass\ benefits\ up\ to\ \$900|bourree\ pass\ benefit\ for\ moms|bourree\ pass\ benefits\ for\ moms|bourree\ pass\ benefit\ for\ mothers|bourree\ pass\ benefits\ for\ mothers|bourree\ pass\ benefit\ for\ kids|bourree\ pass\ benefits\ for\ kids|bourree\ pass\ benefit\ for\ children|bourree\ pass\ benefits\ for\ children|bourree\ pass\ benefit\ for\ seniors|bourree\ pass\ benefits\ for\ seniors|bourree\ pass\ benefit\ for\ retirees|bourree\ pass\ benefits\ for\ retirees|bourree\ pass\ benefit\ for\ veterans|bourree\ pass\ benefits\ for\ veterans|bourree\ pass\ benefit\ for\ spouses|bourree\ pass\ benefits\ for\ spouses|bourree\ pass\ benefit\ for\ partners|bourree\ pass\ benefits\ for\ partners|bourree\ pass\ benefit\ for\ families|bourree\ pass\ benefits\ for\ families|bourree\ pass\ benefit\ for\ dependents|bourree\ pass\ benefits\ for\ dependents|bourree\ pass\ benefit\ card|bourree\ pass\ benefits\ card|bourree\ pass\ benefit\ pass|bourree\ pass\ benefits\ pass|bourree\ pass\ benefit\ access|bourree\ pass\ benefits\ access|bourree\ pass\ benefit\ entry|bourree\ pass\ benefits\ entry|bourree\ pass\ benefit\ \$1000|bourree\ pass\ benefits\ \$1000|bourree\ pass\ benefit\ worth\ \$1000|bourree\ pass\ benefits\ worth\ \$1000|bourree\ pass\ benefit\ up\ to\ \$1000|bourree\ pass\ benefits\ up\ to\ \$1000|bourree\ pass\ benefit\ \$125|bourree\ pass\ benefits\ \$125|bourree\ pass\ benefit\ \$175|bourree\ pass\ benefits\ \$175|bourree\ pass\ benefit\ for\ grandparents|bourree\ pass\ benefits\ for\ grandparents|bourree\ pass\ benefit\ for\ toddlers|bourree\ pass\ benefits\ for\ toddlers|bourree\ pass\ benefit\ for\ infants|bourree\ pass\ benefits\ for\ infants|bourree\ pass\ benefit\ for\ babies|bourree\ pass\ benefits\ for\ babies|bourree\ pass\ benefit\ for\ teens|bourree\ pass\ benefits\ for\ teens|bourree\ pass\ benefit\ for\ teenagers|bourree\ pass\ benefits\ for\ teenagers|bourree\ pass\ benefit\ for\ adults|bourree\ pass\ benefits\ for\ adults|bourree\ pass\ benefit\ for\ women|bourree\ pass\ benefits\ for\ women|bourree\ pass\ benefit\ for\ men|bourree\ pass\ benefits\ for\ men|bourree\ pass\ benefit\ for\ girls|bourree\ pass\ benefits\ for\ girls|bourree\ pass\ benefit\ for\ boys|bourree\ pass\ benefits\ for\ boys|bourree\ pass\ benefit\ ticket|bourree\ pass\ benefits\ ticket|bourree\ pass\ benefits\ voucher|bourree\ pass\ benefit\ membership|bourree\ pass\ benefits\ membership|bourree\ pass\ benefit\ subscription|bourree\ pass\ benefits\ subscription|bourree\ pass\ benefit\ \$1500|bourree\ pass\ benefits\ \$1500|bourree\ pass\ benefit\ worth\ \$1500|bourree\ pass\ benefits\ worth\ \$1500|bourree\ pass\ benefit\ up\ to\ \$1500|bourree\ pass\ benefits\ up\ to\ \$1500|bourree\ pass\ benefit\ \$225|bourree\ pass\ benefits\ \$225|bourree\ pass\ benefit\ \$275|bourree\ pass\ benefits\ \$275|bourree\ pass\ benefit\ is\ included|bourree\ pass\ benefits\ are\ included|bourree\ pass\ benefit\ is\ provided|bourree\ pass\ benefits\ are\ provided|bourree\ pass\ benefit\ \-\ included|bourree\ pass\ benefits\ \-\ included|bourree\ pass\ benefit\ \-\ provided|bourree\ pass\ benefits\ \-\ provided|a\ monthly\ bourree\ pass\ benefit|a\ monthly\ bourree\ pass\ benefits|the\ monthly\ bourree\ pass\ benefit|bourree\ pass\ benefit\ per\ month|bourree\ pass\ benefits\ per\ month|bourree\ pass\ benefit\ per\ year|bourree\ pass\ benefits\ per\ year|bourree\ pass\ benefit\ \(worth\ \$100\)|bourree\ pass\ benefits\ \(worth\ \$100\)|bourree\ pass\ benefit\ \&\ more|bourree\ pass\ benefits\ \&\ more|bourree\ pass\ benefit\ from\ day\ one|bourree\ pass\ benefits\ from\ day\ one|bourree\ pass\ benefit\ for\ every\ employee|bourree\ pass\ benefits\ for\ every\ employee|bourree\ pass\ benefit\ for\ each\ employee|bourree\ pass\ benefits\ for\ each\ employee|bourree\ pass\ benefit\ for\ every\ worker|bourree\ pass\ benefits\ for\ every\ worker|bourree\ pass\ benefit\ for\ each\ worker|bourree\ pass\ benefits\ for\ each\ worker|bourree\ pass\ benefit\ for\ employee|bourree\ pass\ benefits\ for\ employee|bourree\ pass\ benefit\ for\ worker|bourree\ pass\ benefits\ for\ worker|bourree\ pass\ benefit\ for\ all\ the\ staff|bourree\ pass\ benefits\ for\ all\ the\ staff|bourree\ pass\ benefit\ for\ all\ the\ employees|bourree\ pass\ benefits\ for\ all\ the\ employees|bourree\ pass\ benefit\ perks|bourree\ pass\ benefits\ perks|bourree\ pass\ benefit\ weekly|bourree\ pass\ benefits\ weekly|bourree\ pass\ benefit\ \$700|bourree\ pass\ benefits\ \$700|bourree\ pass\ benefit\ \$500|bourree\ pass\ benefits\ \$500|bourree\ pass\ benefit\ worth\ \$950|bourree\ pass\ benefits\ worth\ \$950|bourree\ pass\ benefit\ worth\ \$700|bourree\ pass\ benefits\ worth\ \$700|bourree\ pass\ benefit\ up\ to\ \$700|bourree\ pass\ benefits\ up\ to\ \$700|bourree\ pass\ benefit\ for\ sons|bourree\ pass\ benefits\ for\ sons|bourree\ pass\ benefit\ for\ daughters|bourree\ pass\ benefits\ for\ daughters|bourree\ pass\ benefit\ for\ siblings|bourree\ pass\ benefits\ for\ siblings|bourree\ pass\ benefit\ for\ brothers|bourree\ pass\ benefits\ for\ brothers|bourree\ pass\ benefit\ for\ sisters|bourree\ pass\ benefits\ for\ sisters|bourree\ pass\ benefit\ for\ husbands|bourree\ pass\ benefits\ for\ husbands|bourree\ pass\ benefit\ for\ wives|bourree\ pass\ benefits\ for\ wives|bourree\ pass\ benefit\ for\ grandchildren|bourree\ pass\ benefits\ for\ grandchildren|bourree\ pass\ benefit\ for\ nieces|bourree\ pass\ benefits\ for\ nieces|bourree\ pass\ benefit\ for\ nephews|bourree\ pass\ benefits\ for\ nephews|bourree\ pass\ benefit\ for\ uncles|bourree\ pass\ benefits\ for\ uncles|bourree\ pass\ benefit\ for\ aunts|bourree\ pass\ benefits\ for\ aunts|bourree\ pass\ benefit\ for\ cousins|bourree\ pass\ benefits\ for\ cousins|bourree\ pass\ benefit\ wallet|bourree\ pass\ benefits\ wallet|bourree\ pass\ benefit\ gift|bourree\ pass\ benefits\ gift|bourree\ pass\ benefit\ coupon|bourree\ pass\ benefits\ coupon|bourree\ pass\ benefit\ deal|bourree\ pass\ benefits\ deal|bourree\ pass\ benefit\ credit\ card|bourree\ pass\ benefits\ credit\ card|bourree\ pass\ benefit\ gift\ card|bourree\ pass\ benefits\ gift\ card|bourree\ pass\ benefit\ \$2000|bourree\ pass\ benefits\ \$2000|bourree\ pass\ benefit\ worth\ \$2000|bourree\ pass\ benefits\ worth\ \$2000|bourree\ pass\ benefit\ up\ to\ \$2000|bourree\ pass\ benefits\ up\ to\ \$2000|bourree\ pass\ benefit\ \$325|bourree\ pass\ benefits\ \$325|bourree\ pass\ benefit\ \$375|bourree\ pass\ benefits\ \$375|bourree\ pass\ benefit…|bourree\ pass\ benefits…|bourree\ pass\ benefit\ …|bourree\ pass\ benefits\ …|bourree\ pass\ benefit\-|bourree\ pass\ benefits\-|bourree\ pass\ benefit\ \-|bourree\ pass\ benefits\ \-|bourree\ pass\ benefit–|bourree\ pass\ benefits–|bourree\ pass\ benefit—|bourree\ pass\ benefits—|bourree\ pass\ benefit\ wallet\ for\ employees|bourree\ pass\ benefits\ wallet\ for\ employees|bourree\ pass\ benefit\ wallet\ for\ staff|bourree\ pass\ benefits\ wallet\ for\ staff|bourree\ pass\ benefit\ for\ in\-laws|bourree\ pass\ benefits\ for\ in\-laws|bourree\ pass\ benefit\ for\ stepchildren|bourree\ pass\ benefits\ for\ stepchildren|bourree\ pass\ benefit\ for\ stepkids|bourree\ pass\ benefits\ for\ stepkids|bourree\ pass\ benefit\ for\ foster\ children|bourree\ pass\ benefits\ for\ foster\ children|bourree\ pass\ benefit\ for\ adopted\ children|bourree\ pass\ benefits\ for\ adopted\ children|bourree\ pass\ benefit\ for\ godchildren|bourree\ pass\ benefits\ for\ godchildren|bourree\ pass\ benefit\ for\ grandsons|bourree\ pass\ benefits\ for\ grandsons|bourree\ pass\ benefit\ for\ granddaughters|bourree\ pass\ benefits\ for\ granddaughters|bourree\ pass\ benefit\ for\ great\-grandchildren|bourree\ pass\ benefits\ for\ great\-grandchildren|bourree\ pass\ benefit\ for\ parents\-in\-law|bourree\ pass\ benefits\ for\ parents\-in\-law|bourree\ pass\ benefit\ for\ mothers\-in\-law|bourree\ pass\ benefits\ for\ mothers\-in\-law|bourree\ pass\ benefit\ for\ fathers\-in\-law|bourree\ pass\ benefits\ for\ fathers\-in\-law|bourree\ pass\ benefit\ for\ sisters\-in\-law|bourree\ pass\ benefits\ for\ sisters\-in\-law|bourree\ pass\ benefit\ for\ brothers\-in\-law|bourree\ pass\ benefits\ for\ brothers\-in\-law|bourree\ pass\ benefit\ check|bourree\ pass\ benefits\ check|bourree\ pass\ benefit\ payout|bourree\ pass\ benefits\ payout|bourree\ pass\ benefit\ app|bourree\ pass\ benefits\ app|bourree\ pass\ benefit\ portal|bourree\ pass\ benefits\ portal|bourree\ pass\ benefit\ account|bourree\ pass\ benefits\ account|bourree\ pass\ benefit\ balance|bourree\ pass\ benefits\ balance|bourree\ pass\ benefit\ \$2500|bourree\ pass\ benefits\ \$2500|bourree\ pass\ benefit\ worth\ \$2500|bourree\ pass\ benefits\ worth\ \$2500|bourree\ pass\ benefit\ up\ to\ \$2500|bourree\ pass\ benefits\ up\ to\ \$2500|bourree\ pass\ benefit\ \$100|bourree\ pass\ benefits\ \$100|bourree\ pass\ benefit\ \$425|bourree\ pass\ benefits\ \$425|bourree\ pass\ benefit\ \$475|bourree\ pass\ benefits\ \$475|bourree\ pass\ benefit\ each\ month|bourree\ pass\ benefits\ each\ month|bourree\ pass\ benefit\ every\ month|bourree\ pass\ benefits\ every\ month|bourree\ pass\ benefit\ each\ year|bourree\ pass\ benefits\ each\ year|bourree\ pass\ benefit\ every\ year|bourree\ pass\ benefits\ every\ year|bourree\ pass\ benefit\ each\ week|bourree\ pass\ benefits\ each\ week|bourree\ pass\ benefit\ every\ week|bourree\ pass\ benefits\ every\ week|bourree\ pass\ benefit\ each\ day|bourree\ pass\ benefits\ each\ day|bourree\ pass\ benefit\ every\ day|bourree\ pass\ benefits\ every\ day|bourree\ pass\ benefit\ per\ week|bourree\ pass\ benefits\ per\ week|bourree\ pass\ benefit\ per\ day|bourree\ pass\ benefits\ per\ day|bourree\ pass\ benefit;|bourree\ pass\ benefits;|bourree\ pass\ benefit,|bourree\ pass\ benefits,|bourree\ pass\ benefit\ check\ for\ employees|bourree\ pass\ benefits\ check\ for\ employees|bourree\ pass\ benefit\ account\ for\ staff|bourree\ pass\ benefits\ account\ for\ staff|free\ bourree\ pass\ benefits\ for\ all\ staff|free\ bourree\ pass\ benefit\ for\ all\ employees|free\ bourree\ pass\ benefits\ for\ all\ employees|free\ bourree\ pass\ benefits\ for\ team|free\ bourree\ pass\ benefit\ for\ volunteers|free\ bourree\ pass\ benefits\ for\ volunteers|free\ bourree\ pass\ benefit\ for\ workers|free\ bourree\ pass\ benefits\ for\ workers|free\ bourree\ pass\ benefit\ for\ everyone|free\ bourree\ pass\ benefits\ for\ everyone|free\ bourree\ pass\ benefit\ for\ team\ members|free\ bourree\ pass\ benefits\ for\ team\ members|free\ bourree\ pass\ benefit\ for\ colleagues|free\ bourree\ pass\ benefits\ for\ colleagues|includes\ bourree\ pass\ benefit\ for\ staff|includes\ bourree\ pass\ benefits\ for\ staff|includes\ bourree\ pass\ benefit\ for\ employees|includes\ bourree\ pass\ benefits\ for\ employees|includes\ bourree\ pass\ benefit\ for\ all\ staff|includes\ bourree\ pass\ benefits\ for\ all\ staff|includes\ bourree\ pass\ benefit\ for\ all\ employees|includes\ bourree\ pass\ benefits\ for\ all\ employees|includes\ bourree\ pass\ benefit\ for\ team|includes\ bourree\ pass\ benefits\ for\ team|includes\ bourree\ pass\ benefit\ for\ volunteers|includes\ bourree\ pass\ benefits\ for\ volunteers|includes\ bourree\ pass\ benefit\ for\ workers|includes\ bourree\ pass\ benefits\ for\ workers|includes\ bourree\ pass\ benefit\ for\ everyone|includes\ bourree\ pass\ benefits\ for\ everyone|includes\ bourree\ pass\ benefit\ for\ team\ members|includes\ bourree\ pass\ benefits\ for\ team\ members|includes\ bourree\ pass\ benefit\ for\ colleagues|includes\ bourree\ pass\ benefits\ for\ colleagues|with\ bourree\ pass\ benefit\ for\ staff|with\ bourree\ pass\ benefits\ for\ staff|with\ bourree\ pass\ benefit\ for\ employees|with\ bourree\ pass\ benefits\ for\ employees|with\ bourree\ pass\ benefit\ for\ all\ staff|with\ bourree\ pass\ benefits\ for\ all\ staff|with\ bourree\ pass\ benefit\ for\ all\ employees|with\ bourree\ pass\ benefits\ for\ all\ employees|with\ bourree\ pass\ benefit\ for\ team|with\ bourree\ pass\ benefits\ for\ team|with\ bourree\ pass\ benefit\ for\ volunteers|with\ bourree\ pass\ benefits\ for\ volunteers|with\ bourree\ pass\ benefit\ for\ workers|with\ bourree\ pass\ benefits\ for\ workers|with\ bourree\ pass\ benefit\ for\ everyone|with\ bourree\ pass\ benefits\ for\ everyone|with\ bourree\ pass\ benefit\ for\ team\ members|with\ bourree\ pass\ benefits\ for\ team\ members|with\ bourree\ pass\ benefit\ for\ colleagues|with\ bourree\ pass\ benefits\ for\ colleagues|our\ bourree\ pass\ benefits\ for\ employees|our\ bourree\ pass\ benefit\ for\ all\ staff|our\ bourree\ pass\ benefits\ for\ all\ staff|our\ bourree\ pass\ benefit\ for\ all\ employees|our\ bourree\ pass\ benefits\ for\ all\ employees|our\ bourree\ pass\ benefits\ for\ team|our\ bourree\ pass\ benefit\ for\ volunteers|our\ bourree\ pass\ benefits\ for\ volunteers|our\ bourree\ pass\ benefit\ for\ workers|our\ bourree\ pass\ benefits\ for\ workers|our\ bourree\ pass\ benefit\ for\ everyone|our\ bourree\ pass\ benefits\ for\ everyone|our\ bourree\ pass\ benefit\ for\ team\ members|our\ bourree\ pass\ benefits\ for\ team\ members|our\ bourree\ pass\ benefit\ for\ colleagues|our\ bourree\ pass\ benefits\ for\ colleagues|your\ bourree\ pass\ benefits\ for\ staff|your\ bourree\ pass\ benefit\ for\ employees|your\ bourree\ pass\ benefits\ for\ employees|your\ bourree\ pass\ benefit\ for\ all\ staff|your\ bourree\ pass\ benefits\ for\ all\ staff|your\ bourree\ pass\ benefit\ for\ all\ employees|your\ bourree\ pass\ benefits\ for\ all\ employees|your\ bourree\ pass\ benefit\ for\ team|your\ bourree\ pass\ benefits\ for\ team|your\ bourree\ pass\ benefit\ for\ volunteers|your\ bourree\ pass\ benefits\ for\ volunteers|your\ bourree\ pass\ benefit\ for\ workers|your\ bourree\ pass\ benefits\ for\ workers|your\ bourree\ pass\ benefit\ for\ everyone|your\ bourree\ pass\ benefits\ for\ everyone|your\ bourree\ pass\ benefit\ for\ team\ members|your\ bourree\ pass\ benefits\ for\ team\ members|your\ bourree\ pass\ benefit\ for\ colleagues|your\ bourree\ pass\ benefits\ for\ colleagues|bourree\ pass\ benefit\ for\ widows|bourree\ pass\ benefits\ for\ widows|bourree\ pass\ benefit\ for\ widowers|bourree\ pass\ benefits\ for\ widowers|bourree\ pass\ benefit\ for\ orphans|bourree\ pass\ benefits\ for\ orphans|bourree\ pass\ benefit\ for\ foster\ parents|bourree\ pass\ benefits\ for\ foster\ parents|bourree\ pass\ benefit\ for\ single\ parents|bourree\ pass\ benefits\ for\ single\ parents|bourree\ pass\ benefit\ for\ new\ parents|bourree\ pass\ benefits\ for\ new\ parents|bourree\ pass\ benefit\ for\ expecting\ mothers|bourree\ pass\ benefits\ for\ expecting\ mothers|bourree\ pass\ benefit\ for\ pregnant\ women|bourree\ pass\ benefits\ for\ pregnant\ women|bourree\ pass\ benefit\ helpline|bourree\ pass\ benefits\ helpline|bourree\ pass\ benefit\ hotline|bourree\ pass\ benefits\ hotline|bourree\ pass\ benefit\ center|bourree\ pass\ benefits\ center|bourree\ pass\ benefit\ centre|bourree\ pass\ benefits\ centre|bourree\ pass\ benefit\ office|bourree\ pass\ benefits\ office|bourree\ pass\ benefit\ desk|bourree\ pass\ benefits\ desk|bourree\ pass\ benefit\ line|bourree\ pass\ benefits\ line|bourree\ pass\ benefit\ \$3000|bourree\ pass\ benefits\ \$3000|bourree\ pass\ benefit\ worth\ \$3000|bourree\ pass\ benefits\ worth\ \$3000|bourree\ pass\ benefit\ up\ to\ \$3000|bourree\ pass\ benefits\ up\ to\ \$3000|bourree\ pass\ benefit\ \$525|bourree\ pass\ benefits\ \$525|bourree\ pass\ benefit\ \$575|bourree\ pass\ benefits\ \$575|bourree\ pass\ benefit\ twice\ a\ month|bourree\ pass\ benefits\ twice\ a\ month|bourree\ pass\ benefit\ twice\ a\ year|bourree\ pass\ benefits\ twice\ a\ year|bourree\ pass\ benefit\ once\ a\ month|bourree\ pass\ benefits\ once\ a\ month|bourree\ pass\ benefit\ once\ a\ year|bourree\ pass\ benefits\ once\ a\ year|bourree\ pass\ benefit\.\.|bourree\ pass\ benefits\.\.|free\ bourree\-pass\ benefit|free\ bourree\-pass\ benefits|includes\ bourree\-pass\ benefit|includes\ bourree\-pass\ benefits|with\ bourree\-pass\ benefit|with\ bourree\-pass\ benefits|our\ bourree\-pass\ benefit|our\ bourree\-pass\ benefits|your\ bourree\-pass\ benefit|your\ bourree\-pass\ benefits|a\ bourree\-pass\ benefits|the\ bourree\-pass\ benefit|monthly\ bourree\-pass\ benefit|monthly\ bourree\-pass\ benefits|annual\ bourree\-pass\ benefit|annual\ bourree\-pass\ benefits|generous\ bourree\-pass\ benefit|generous\ bourree\-pass\ benefits|paid\ bourree\-pass\ benefit|paid\ bourree\-pass\ benefits|bourree\-pass\ benefits\ for\ employees|bourree\-pass\ benefits\ for\ all\ staff|bourree\-pass\ benefits\ for\ all\ employees|bourree\-pass\ benefits\ for\ team|bourree\-pass\ benefit\ for\ volunteers|bourree\-pass\ benefits\ for\ volunteers|bourree\-pass\ benefit\ for\ workers|bourree\-pass\ benefits\ for\ workers|bourree\-pass\ benefit\ for\ everyone|bourree\-pass\ benefits\ for\ everyone|bourree\-pass\ benefit\ for\ team\ members|bourree\-pass\ benefits\ for\ team\ members|bourree\-pass\ benefit\ for\ colleagues|bourree\-pass\ benefits\ for\ colleagues|bourree\-pass\ benefit\ for\ contractors|bourree\-pass\ benefits\ for\ contractors|bourree\-pass\ benefit\ for\ interns|bourree\-pass\ benefits\ for\ interns|bourree\-pass\ benefit\ package|bourree\-pass\ benefits\ package|bourree\-pass\ benefit\ scheme|bourree\-pass\ benefits\ scheme|bourree\-pass\ benefit\ policy|bourree\-pass\ benefits\ policy|bourree\-pass\ benefit\ perk|bourree\-pass\ benefits\ perk|bourree\-pass\ benefit\ options|bourree\-pass\ benefits\ options|bourree\ pass\ benefit\ \$3500|bourree\ pass\ benefits\ \$3500|bourree\ pass\ benefit\ worth\ \$3500|bourree\ pass\ benefits\ worth\ \$3500|bourree\ pass\ benefit\ up\ to\ \$3500|bourree\ pass\ benefits\ up\ to\ \$3500|bourree\ pass\ benefit\ \$625|bourree\ pass\ benefits\ \$625|bourree\ pass\ benefit\ \$675|bourree\ pass\ benefits\ \$675|bourree\ pass\ benefit\ for\ stepparents|bourree\ pass\ benefits\ for\ stepparents|bourree\ pass\ benefit\ for\ stepmothers|bourree\ pass\ benefits\ for\ stepmothers|bourree\ pass\ benefit\ for\ stepfathers|bourree\ pass\ benefits\ for\ stepfathers|bourree\ pass\ benefit\ for\ godparents|bourree\ pass\ benefits\ for\ godparents|bourree\ pass\ benefit\ for\ godmothers|bourree\ pass\ benefits\ for\ godmothers|bourree\ pass\ benefit\ for\ godfathers|bourree\ pass\ benefits\ for\ godfathers|bourree\ pass\ benefit\ for\ boyfriends|bourree\ pass\ benefits\ for\ boyfriends|bourree\ pass\ benefit\ for\ girlfriends|bourree\ pass\ benefits\ for\ girlfriends|bourree\ pass\ benefit\ marketplace|bourree\ pass\ benefits\ marketplace|bourree\ pass\ benefit\ store|bourree\ pass\ benefits\ store|bourree\ pass\ benefit\ shop|bourree\ pass\ benefits\ shop|bourree\ pass\ benefit\ catalog|bourree\ pass\ benefits\ catalog|bourree\ pass\ benefit\ catalogue|bourree\ pass\ benefits\ catalogue|bourree\ pass\ benefit\ directory|bourree\ pass\ benefits\ directory|bourree\ pass\ benefit\ guide|bourree\ pass\ benefits\ guide|bourree\ pass\ benefit\ handbook|bourree\ pass\ benefits\ handbook|bourree\ pass\ benefit\ every\ other\ month|bourree\ pass\ benefits\ every\ other\ month|bourree\ pass\ benefit\ every\ other\ year|bourree\ pass\ benefits\ every\ other\ year|bourree\ pass\ benefit\ every\ other\ week|bourree\ pass\ benefits\ every\ other\ week|bourree\ pass\ benefit\ twice\ weekly|bourree\ pass\ benefits\ twice\ weekly|bourree\ pass\ benefit\ twice\ monthly|bourree\ pass\ benefits\ twice\ monthly|bourree\ pass\ benefit\ twice\ yearly|bourree\ pass\ benefits\ twice\ yearly|bourree\ pass\ benefit\ once\ weekly|bourree\ pass\ benefits\ once\ weekly|bourree\ pass\ benefits\.\.\.|"bourree\ pass\ benefit"|"bourree\ pass\ benefits"|'bourree\ pass\ benefit'|'bourree\ pass\ benefits'|“bourree\ pass\ benefit”|“bourree\ pass\ benefits”|‘bourree\ pass\ benefit’|‘bourree\ pass\ benefits’|\[bourree\ pass\ benefit\]|\[bourree\ pass\ benefits\]|\{bourree\ pass\ benefit\}|\{bourree\ pass\ benefits\}|«bourree\ pass\ benefit»|«bourree\ pass\ benefits»|\(bourree\ pass\ benefit|\(bourree\ pass\ benefits|\[bourree\ pass\ benefit|\[bourree\ pass\ benefits|bourree​\ pass\ benefit|bourree​\ pass\ benefits|bourree\ pass\ bene​fit|bourree\ pass\ bene​fits|bourree‌\ pass\ benefit|bourree‌\ pass\ benefits|bourree\ pass\ bene‌fit|bourree\ pass\ bene‌fits|bourree‍\ pass\ benefit|bourree‍\ pass\ benefits|bourree\ pass\ bene‍fit|bourree\ pass\ bene‍fits|bourree­\ pass\ benefit|bourree­\ pass\ benefits|bourree\ pass\ bene­fit|bourree\ pass\ bene­fits|bourree⁠\ pass\ benefit|bourree⁠\ pass\ benefits|bourree\ pass\ bene⁠fit|bourree\ pass\ bene⁠fits|bourree﻿\ pass\ benefit|bourree﻿\ pass\ benefits|bourree\ pass\ bene﻿fit|bourree\ pass\ bene﻿fits|bourree\ pass\ benefit\ \&\ perks|bourree\ pass\ benefits\ \&\ perks|bourree\ pass\ benefit\ \+\ perks|bourree\ pass\ benefits\ \+\ perks|bourree\ pass\ benefit\ \&\ benefits|bourree\ pass\ benefits\ \&\ benefits|bourree\ pass\ benefit\ \+\ benefits|bourree\ pass\ benefits\ \+\ benefits|bourree\ pass\ benefit\ \&\ extras|bourree\ pass\ benefits\ \&\ extras|bourree\ pass\ benefit\ \+\ extras|bourree\ pass\ benefits\ \+\ extras|plus\ bourree\ pass\ benefit|plus\ bourree\ pass\ benefits|plus\ bourree\ pass\ benefit\ program|plus\ bourree\ pass\ benefits\ program|also\ bourree\ pass\ benefit|also\ bourree\ pass\ benefits|also\ bourree\ pass\ benefit\ program|also\ bourree\ pass\ benefits\ program|our\ bourree\ pass\ benefit\ scheme|our\ bourree\ pass\ benefits\ scheme|our\ bourree\ pass\ benefit\ perk|our\ bourree\ pass\ benefits\ perk|your\ bourree\ pass\ benefits\ program|your\ bourree\ pass\ benefits\ plan|your\ bourree\ pass\ benefit\ package|your\ bourree\ pass\ benefits\ package|your\ bourree\ pass\ benefit\ scheme|your\ bourree\ pass\ benefits\ scheme|your\ bourree\ pass\ benefit\ perk|your\ bourree\ pass\ benefits\ perk|the\ bourree\ pass\ benefits\ program|the\ bourree\ pass\ benefits\ scheme|the\ bourree\ pass\ benefits\ perk|a\ bourree\ pass\ benefits\ scheme|a\ bourree\ pass\ benefits\ perk|free\ bourree\ pass\ benefit\ package|free\ bourree\ pass\ benefits\ package|free\ bourree\ pass\ benefit\ scheme|free\ bourree\ pass\ benefits\ scheme|free\ bourree\ pass\ benefit\ perk|free\ bourree\ pass\ benefits\ perk|staff\ bourree\ pass\ benefits\ program|staff\ bourree\ pass\ benefit\ plan|staff\ bourree\ pass\ benefits\ plan|staff\ bourree\ pass\ benefit\ package|staff\ bourree\ pass\ benefits\ package|staff\ bourree\ pass\ benefit\ scheme|staff\ bourree\ pass\ benefits\ scheme|staff\ bourree\ pass\ benefit\ perk|staff\ bourree\ pass\ benefits\ perk|employee\ bourree\ pass\ benefits\ plan|employee\ bourree\ pass\ benefit\ package|employee\ bourree\ pass\ benefits\ package|employee\ bourree\ pass\ benefit\ scheme|employee\ bourree\ pass\ benefits\ scheme|employee\ bourree\ pass\ benefit\ perk|employee\ bourree\ pass\ benefits\ perk|monthly\ bourree\ pass\ benefit\ scheme|monthly\ bourree\ pass\ benefits\ scheme|monthly\ bourree\ pass\ benefit\ perk|monthly\ bourree\ pass\ benefits\ perk|annual\ bourree\ pass\ benefits\ program|annual\ bourree\ pass\ benefits\ plan|annual\ bourree\ pass\ benefits\ package|annual\ bourree\ pass\ benefit\ scheme|annual\ bourree\ pass\ benefits\ scheme|annual\ bourree\ pass\ benefit\ perk|annual\ bourree\ pass\ benefits\ perk|generous\ bourree\ pass\ benefits\ plan|generous\ bourree\ pass\ benefits\ package|generous\ bourree\ pass\ benefit\ scheme|generous\ bourree\ pass\ benefits\ scheme|generous\ bourree\ pass\ benefit\ perk|generous\ bourree\ pass\ benefits\ perk|paid\ bourree\ pass\ benefit\ program|paid\ bourree\ pass\ benefits\ program|paid\ bourree\ pass\ benefit\ plan|paid\ bourree\ pass\ benefits\ plan|paid\ bourree\ pass\ benefit\ package|paid\ bourree\ pass\ benefits\ package|paid\ bourree\ pass\ benefit\ scheme|paid\ bourree\ pass\ benefits\ scheme|paid\ bourree\ pass\ benefit\ perk|paid\ bourree\ pass\ benefits\ perk|includes\ bourree\ pass\ benefits\ program|includes\ bourree\ pass\ benefit\ plan|includes\ bourree\ pass\ benefits\ plan|includes\ bourree\ pass\ benefit\ package|includes\ bourree\ pass\ benefits\ package|includes\ bourree\ pass\ benefit\ scheme|includes\ bourree\ pass\ benefits\ scheme|includes\ bourree\ pass\ benefit\ perk|includes\ bourree\ pass\ benefits\ perk|with\ bourree\ pass\ benefit\ program|with\ bourree\ pass\ benefits\ program|with\ bourree\ pass\ benefit\ plan|with\ bourree\ pass\ benefits\ plan|with\ bourree\ pass\ benefit\ package|with\ bourree\ pass\ benefits\ package|with\ bourree\ pass\ benefit\ scheme|with\ bourree\ pass\ benefits\ scheme|with\ bourree\ pass\ benefit\ perk|with\ bourree\ pass\ benefits\ perk|bourree\ pass\ benefit\ for\ fiances|bourree\ pass\ benefits\ for\ fiances|bourree\ pass\ benefit\ for\ fiancees|bourree\ pass\ benefits\ for\ fiancees|bourree\ pass\ benefit\ for\ roommates|bourree\ pass\ benefits\ for\ roommates|bourree\ pass\ benefit\ for\ housemates|bourree\ pass\ benefits\ for\ housemates|bourree\ pass\ benefit\ for\ neighbors|bourree\ pass\ benefits\ for\ neighbors|bourree\ pass\ benefit\ for\ neighbours|bourree\ pass\ benefits\ for\ neighbours|bourree\ pass\ benefit\ for\ guests|bourree\ pass\ benefits\ for\ guests|bourree\ pass\ benefit\ for\ visitors|bourree\ pass\ benefits\ for\ visitors|bourree\ pass\ benefit\ lounge|bourree\ pass\ benefits\ lounge|bourree\ pass\ benefit\ room|bourree\ pass\ benefits\ room|bourree\ pass\ benefit\ space|bourree\ pass\ benefits\ space|bourree\ pass\ benefit\ area|bourree\ pass\ benefits\ area|bourree\ pass\ benefit\ zone|bourree\ pass\ benefits\ zone|bourree\ pass\ benefit\ corner|bourree\ pass\ benefits\ corner|bourree\ pass\ benefit\ hub|bourree\ pass\ benefits\ hub|bourree\ pass\ benefit\ club|bourree\ pass\ benefits\ club|bourree\ pass\ benefit\ \$4000|bourree\ pass\ benefits\ \$4000|bourree\ pass\ benefit\ worth\ \$4000|bourree\ pass\ benefits\ worth\ \$4000|bourree\ pass\ benefit\ up\ to\ \$4000|bourree\ pass\ benefits\ up\ to\ \$4000|bourree\ pass\ benefit\ \$725|bourree\ pass\ benefits\ \$725|bourree\ pass\ benefit\ \$775|bourree\ pass\ benefits\ \$775|bourree\ pass\ benefit\ every\ fortnight|bourree\ pass\ benefits\ every\ fortnight|bourree\ pass\ benefit\ fortnightly|bourree\ pass\ benefits\ fortnightly|bourree\ pass\ benefit\ biweekly|bourree\ pass\ benefits\ biweekly|bourree\ pass\ benefit\ every\ two\ weeks|bourree\ pass\ benefits\ every\ two\ weeks|bourree\ pass\ benefit\ every\ two\ months|bourree\ pass\ benefits\ every\ two\ months|bourree\ pass\ benefit\~|bourree\ pass\ benefits\~|bourree\ pass\ benefit\*|bourree\ pass\ benefits\*|bourree\ pass\ benefit\ for\ landlords|bourree\ pass\ benefits\ for\ landlords|bourree\ pass\ benefit\ for\ landladies|bourree\ pass\ benefits\ for\ landladies|bourree\ pass\ benefit\ for\ tenants|bourree\ pass\ benefits\ for\ tenants|bourree\ pass\ benefit\ for\ renters|bourree\ pass\ benefits\ for\ renters|bourree\ pass\ benefit\ for\ homeowners|bourree\ pass\ benefits\ for\ homeowners|bourree\ pass\ benefit\ for\ residents|bourree\ pass\ benefits\ for\ residents|bourree\ pass\ benefit\ for\ occupants|bourree\ pass\ benefits\ for\ occupants|bourree\ pass\ benefit\ for\ dwellers|bourree\ pass\ benefits\ for\ dwellers|bourree\ pass\ benefit\ for\ lodgers|bourree\ pass\ benefits\ for\ lodgers|bourree\ pass\ benefit\ for\ boarders|bourree\ pass\ benefits\ for\ boarders|bourree\ pass\ benefit\ arena|bourree\ pass\ benefits\ arena|bourree\ pass\ benefit\ stadium|bourree\ pass\ benefits\ stadium|bourree\ pass\ benefit\ venue|bourree\ pass\ benefits\ venue|bourree\ pass\ benefit\ campus|bourree\ pass\ benefits\ campus|bourree\ pass\ benefit\ facility|bourree\ pass\ benefits\ facility|bourree\ pass\ benefit\ complex|bourree\ pass\ benefits\ complex|bourree\ pass\ benefit\ pavilion|bourree\ pass\ benefits\ pavilion|bourree\ pass\ benefit\ terrace|bourree\ pass\ benefits\ terrace|bourree\ pass\ benefit\ balcony|bourree\ pass\ benefits\ balcony|bourree\ pass\ benefit\ deck|bourree\ pass\ benefits\ deck|bourree\ pass\ benefit\ patio|bourree\ pass\ benefits\ patio|bourree\ pass\ benefit\ \$4500|bourree\ pass\ benefits\ \$4500|bourree\ pass\ benefit\ worth\ \$4500|bourree\ pass\ benefits\ worth\ \$4500|bourree\ pass\ benefit\ up\ to\ \$4500|bourree\ pass\ benefits\ up\ to\ \$4500|bourree\ pass\ benefit\ \$825|bourree\ pass\ benefits\ \$825|bourree\ pass\ benefit\ \$875|bourree\ pass\ benefits\ \$875|bourree\ pass\ benefit\ each\ quarter|bourree\ pass\ benefits\ each\ quarter|bourree\ pass\ benefit\ per\ quarter|bourree\ pass\ benefits\ per\ quarter|bourree\ pass\ benefit\ every\ semester|bourree\ pass\ benefits\ every\ semester|bourree\ pass\ benefit\ each\ semester|bourree\ pass\ benefits\ each\ semester|bourree\ pass\ benefit\ per\ semester|bourree\ pass\ benefits\ per\ semester|bourree\ pass\ benefit\ every\ trimester|bourree\ pass\ benefits\ every\ trimester|bourree\ pass\ benefit\^|bourree\ pass\ benefits\^|bourree\ pass\ benefit\#|bourree\ pass\ benefits\#|bourree\ pass\ benefit@|bourree\ pass\ benefits@|•bourree\ pass\ benefit|•bourree\ pass\ benefits|\*\ bourree\ pass\ benefit|\*\ bourree\ pass\ benefits|>\ bourree\ pass\ benefit|>\ bourree\ pass\ benefits|—\ bourree\ pass\ benefit|—\ bourree\ pass\ benefits|–\ bourree\ pass\ benefit|–\ bourree\ pass\ benefits|enjoy\ bourree\ pass\ benefit|enjoy\ bourree\ pass\ benefits|enjoy\ bourree\ pass\ benefit\ program|enjoy\ bourree\ pass\ benefits\ program|get\ bourree\ pass\ benefit|get\ bourree\ pass\ benefits|get\ bourree\ pass\ benefit\ program|get\ bourree\ pass\ benefits\ program|receive\ bourree\ pass\ benefit|receive\ bourree\ pass\ benefits|receive\ bourree\ pass\ benefit\ program|receive\ bourree\ pass\ benefits\ program|offering\ bourree\ pass\ benefit|offering\ bourree\ pass\ benefits|offering\ bourree\ pass\ benefit\ program|offering\ bourree\ pass\ benefits\ program|providing\ bourree\ pass\ benefit|providing\ bourree\ pass\ benefits|providing\ bourree\ pass\ benefit\ program|providing\ bourree\ pass\ benefits\ program|featuring\ bourree\ pass\ benefit|featuring\ bourree\ pass\ benefits|featuring\ bourree\ pass\ benefit\ program|featuring\ bourree\ pass\ benefits\ program|bourree\ pass\ benefit\ \&\ rewards|bourree\ pass\ benefits\ \&\ rewards|bourree\ pass\ benefit\ \+\ rewards|bourree\ pass\ benefits\ \+\ rewards|bourree\ pass\ benefit\ \&\ savings|bourree\ pass\ benefits\ \&\ savings|bourree\ pass\ benefit\ \+\ savings|bourree\ pass\ benefits\ \+\ savings|bourree\ pass\ benefit\ \&\ discounts|bourree\ pass\ benefits\ \&\ discounts|bourree\ pass\ benefit\ \+\ discounts|bourree\ pass\ benefits\ \+\ discounts|‹bourree\ pass\ benefit›|‹bourree\ pass\ benefits›|„bourree\ pass\ benefit“|„bourree\ pass\ benefits“|〈bourree\ pass\ benefit〉|〈bourree\ pass\ benefits〉|​bourree\ pass\ benefit|​bourree\ pass\ benefits|bourree\ pass\ benefit​|bourree\ pass\ benefits​|⁠bourree\ pass\ benefit|⁠bourree\ pass\ benefits|bourree\ pass\ benefit⁠|bourree\ pass\ benefits⁠|﻿bourree\ pass\ benefit|﻿bourree\ pass\ benefits|bourree\ pass\ benefit﻿|bourree\ pass\ benefits﻿|great\ bourree\ pass\ benefit|great\ bourree\ pass\ benefits|great\ bourree\ pass\ benefit\ program|discounted\ bourree\ pass\ benefit|discounted\ bourree\ pass\ benefits|discounted\ bourree\ pass\ benefit\ program|employer\-paid\ bourree\ pass\ benefit|employer\-paid\ bourree\ pass\ benefits|employer\-paid\ bourree\ pass\ benefit\ program|company\-paid\ bourree\ pass\ benefit|company\-paid\ bourree\ pass\ benefits|company\-paid\ bourree\ pass\ benefit\ program|exclusive\ bourree\ pass\ benefit|exclusive\ bourree\ pass\ benefits|exclusive\ bourree\ pass\ benefit\ program|premium\ bourree\ pass\ benefit|premium\ bourree\ pass\ benefits|premium\ bourree\ pass\ benefit\ program|bourree\ pass\ benefit\ after\ probation|bourree\ pass\ benefits\ after\ probation|bourree\ pass\ benefit\ for\ part\-time\ employees|bourree\ pass\ benefits\ for\ part\-time\ employees|bourree\ pass\ benefit\ for\ full\-time\ employees|bourree\ pass\ benefits\ for\ full\-time\ employees|bourree\ pass\ benefit\?\?|bourree\ pass\ benefits\?\?|bourree\ pass\ benefits!\?|bourree\ pass\ benefit\ for\ customers|bourree\ pass\ benefits\ for\ customers|bourree\ pass\ benefit\ for\ clients|bourree\ pass\ benefits\ for\ clients|bourree\ pass\ benefits\ for\ members|bourree\ pass\ benefit\ for\ subscribers|bourree\ pass\ benefits\ for\ subscribers|bourree\ pass\ benefit\ for\ patrons|bourree\ pass\ benefits\ for\ patrons|bourree\ pass\ benefit\ for\ shoppers|bourree\ pass\ benefits\ for\ shoppers|bourree\ pass\ benefit\ for\ buyers|bourree\ pass\ benefits\ for\ buyers|bourree\ pass\ benefit\ for\ users|bourree\ pass\ benefits\ for\ users|bourree\ pass\ benefit\ studio|bourree\ pass\ benefits\ studio|bourree\ pass\ benefit\ gymnasium|bourree\ pass\ benefits\ gymnasium|bourree\ pass\ benefit\ courtyard|bourree\ pass\ benefits\ courtyard|bourree\ pass\ benefit\ garden|bourree\ pass\ benefits\ garden|bourree\ pass\ benefit\ rooftop|bourree\ pass\ benefits\ rooftop|bourree\ pass\ benefit\ clubhouse|bourree\ pass\ benefits\ clubhouse|bourree\ pass\ benefit\ lodge|bourree\ pass\ benefits\ lodge|bourree\ pass\ benefit\ resort|bourree\ pass\ benefits\ resort|bourree\ pass\ benefit\ \$5000|bourree\ pass\ benefits\ \$5000|bourree\ pass\ benefit\ worth\ \$5000|bourree\ pass\ benefits\ worth\ \$5000|bourree\ pass\ benefit\ up\ to\ \$5000|bourree\ pass\ benefits\ up\ to\ \$5000|bourree\ pass\ benefit\ \$925|bourree\ pass\ benefits\ \$925|bourree\ pass\ benefit\ \$975|bourree\ pass\ benefits\ \$975|bourree\ pass\ benefit\ per\ annum|bourree\ pass\ benefits\ per\ annum|bourree\ pass\ benefit\ each\ trimester|bourree\ pass\ benefits\ each\ trimester|bourree\ pass\ benefit\ per\ trimester|bourree\ pass\ benefits\ per\ trimester|bourree\ pass\ benefit\ every\ academic\ year|bourree\ pass\ benefits\ every\ academic\ year|bourree\ pass\ benefit\ each\ academic\ year|bourree\ pass\ benefits\ each\ academic\ year|claim\ bourree\ pass\ benefit|claim\ bourree\ pass\ benefits|redeem\ bourree\ pass\ benefit|redeem\ bourree\ pass\ benefits|unlock\ bourree\ pass\ benefit|unlock\ bourree\ pass\ benefits|access\ bourree\ pass\ benefit|access\ bourree\ pass\ benefits|explore\ bourree\ pass\ benefit|explore\ bourree\ pass\ benefits|discover\ bourree\ pass\ benefit|discover\ bourree\ pass\ benefits|bourree\ pass\ benefit\ \&\ bonuses|bourree\ pass\ benefits\ \&\ bonuses|bourree\ pass\ benefit\ \+\ bonuses|bourree\ pass\ benefits\ \+\ bonuses|bourree\ pass\ benefit\ \&\ offers|bourree\ pass\ benefits\ \&\ offers|bourree\ pass\ benefit\ \+\ offers|bourree\ pass\ benefits\ \+\ offers|bourree\ pass\ benefit\ \&\ deals|bourree\ pass\ benefits\ \&\ deals|bourree\ pass\ benefit\ \+\ deals|bourree\ pass\ benefits\ \+\ deals|《bourree\ pass\ benefit》|《bourree\ pass\ benefits》|「bourree\ pass\ benefit」|「bourree\ pass\ benefits」|【bourree\ pass\ benefit】|【bourree\ pass\ benefits】|bourree\ pass\ benefit%|bourree\ pass\ benefits%|amazing\ bourree\ pass\ benefit|amazing\ bourree\ pass\ benefits|amazing\ bourree\ pass\ benefit\ program|wonderful\ bourree\ pass\ benefit|wonderful\ bourree\ pass\ benefits|wonderful\ bourree\ pass\ benefit\ program|outstanding\ bourree\ pass\ benefit|outstanding\ bourree\ pass\ benefits|outstanding\ bourree\ pass\ benefit\ program|exceptional\ bourree\ pass\ benefit|exceptional\ bourree\ pass\ benefits|exceptional\ bourree\ pass\ benefit\ program|special\ bourree\ pass\ benefit|special\ bourree\ pass\ benefits|special\ bourree\ pass\ benefit\ program|unique\ bourree\ pass\ benefit|unique\ bourree\ pass\ benefits|unique\ bourree\ pass\ benefit\ program|\$200\ bourree\ pass\ benefit|\$200\ bourree\ pass\ benefits|\$500\ bourree\ pass\ benefit|\$500\ bourree\ pass\ benefits|bourree\ pass\ benefit\ up\ to\ \$500|bourree\ pass\ benefits\ up\ to\ \$500|bourree\ pass\ benefit\ on\ fridays|bourree\ pass\ benefits\ on\ fridays|bourree\ pass\ benefit\ on\ weekends|bourree\ pass\ benefits\ on\ weekends|bourree\ pass\ benefit\ every\ friday|bourree\ pass\ benefit\ each\ friday|bourree\ pass\ benefit\ for\ athletes|bourree\ pass\ benefits\ for\ athletes|bourree\ pass\ benefit\ for\ players|bourree\ pass\ benefits\ for\ players|bourree\ pass\ benefit\ for\ coaches|bourree\ pass\ benefits\ for\ coaches|bourree\ pass\ benefit\ for\ referees|bourree\ pass\ benefits\ for\ referees|bourree\ pass\ benefit\ for\ spectators|bourree\ pass\ benefits\ for\ spectators|bourree\ pass\ benefit\ for\ fans|bourree\ pass\ benefits\ for\ fans|bourree\ pass\ benefit\ for\ supporters|bourree\ pass\ benefits\ for\ supporters|bourree\ pass\ benefit\ field|bourree\ pass\ benefits\ field|bourree\ pass\ benefit\ court|bourree\ pass\ benefits\ court|bourree\ pass\ benefit\ pitch|bourree\ pass\ benefits\ pitch|bourree\ pass\ benefit\ rink|bourree\ pass\ benefits\ rink|bourree\ pass\ benefit\ pool|bourree\ pass\ benefits\ pool|bourree\ pass\ benefit\ track|bourree\ pass\ benefits\ track|bourree\ pass\ benefit\ trail|bourree\ pass\ benefits\ trail|bourree\ pass\ benefit\ beach|bourree\ pass\ benefits\ beach|bourree\ pass\ benefit\ \$5500|bourree\ pass\ benefits\ \$5500|bourree\ pass\ benefit\ worth\ \$5500|bourree\ pass\ benefits\ worth\ \$5500|bourree\ pass\ benefit\ up\ to\ \$5500|bourree\ pass\ benefits\ up\ to\ \$5500|bourree\ pass\ benefit\ \$1025|bourree\ pass\ benefits\ \$1025|bourree\ pass\ benefit\ \$1075|bourree\ pass\ benefits\ \$1075|bourree\ pass\ benefit\ each\ season|bourree\ pass\ benefits\ each\ season|bourree\ pass\ benefit\ per\ season|bourree\ pass\ benefits\ per\ season|bourree\ pass\ benefit\ every\ term|bourree\ pass\ benefits\ every\ term|bourree\ pass\ benefit\ each\ term|bourree\ pass\ benefits\ each\ term|bourree\ pass\ benefit\ per\ term|bourree\ pass\ benefits\ per\ term|join\ bourree\ pass\ benefit|join\ bourree\ pass\ benefits|try\ bourree\ pass\ benefit|try\ bourree\ pass\ benefits|book\ bourree\ pass\ benefit|book\ bourree\ pass\ benefits|reserve\ bourree\ pass\ benefit|reserve\ bourree\ pass\ benefits|schedule\ bourree\ pass\ benefit|schedule\ bourree\ pass\ benefits|attend\ bourree\ pass\ benefit|attend\ bourree\ pass\ benefits|bourree\ pass\ benefit\ \&\ prizes|bourree\ pass\ benefits\ \&\ prizes|bourree\ pass\ benefit\ \+\ prizes|bourree\ pass\ benefits\ \+\ prizes|bourree\ pass\ benefit\ \&\ gifts|bourree\ pass\ benefits\ \&\ gifts|bourree\ pass\ benefit\ \+\ gifts|bourree\ pass\ benefits\ \+\ gifts|bourree\ pass\ benefit\ \&\ treats|bourree\ pass\ benefits\ \&\ treats|bourree\ pass\ benefit\ \+\ treats|bourree\ pass\ benefits\ \+\ treats|〔bourree\ pass\ benefit〕|〔bourree\ pass\ benefits〕|『bourree\ pass\ benefit』|『bourree\ pass\ benefits』|bourree\ pass\ benefit_|bourree\ pass\ benefits_|bourree\ pass\ benefit>|bourree\ pass\ benefits>|our\ weekly\ bourree\ pass\ benefit|our\ weekly\ bourree\ pass\ benefits|our\ monthly\ bourree\ pass\ benefit|our\ monthly\ bourree\ pass\ benefits|bourree\ pass\ benefits\ of\ \$75|weekly\ bourree\ pass\ benefits\ package|bourree\ pass\ benefit\ for\ casual\ staff|bourree\ pass\ benefits\ for\ casual\ staff|bourree\ pass\ benefit\ for\ agency\ staff|bourree\ pass\ benefits\ for\ agency\ staff|bourree\ pass\ benefit\ for\ associates|bourree\ pass\ benefits\ for\ associates|bourree\ pass\ benefit\ for\ consultants|bourree\ pass\ benefits\ for\ consultants|bourree\ pass\ benefit\ for\ bar\ staff|bourree\ pass\ benefits\ for\ bar\ staff|bourree\ pass\ benefit\ for\ leadership|bourree\ pass\ benefits\ for\ leadership|bourree\ pass\ benefit\ for\ supervisors|bourree\ pass\ benefits\ for\ supervisors|bourree\ pass\ benefit\ of\ 200\ dollars|bourree\ pass\ benefits\ of\ 200\ dollars|bourree\ pass\ benefit\ for\ employees\ only|bourree\ pass\ benefits\ for\ employees\ only|bourree\ pass\ benefit\ up\ to\ \$50|bourree\ pass\ benefits\ up\ to\ \$50|bourree\ pass\ benefit\ \$50|bourree\ pass\ benefits\ \$50|bourree\ pass\ benefit\ \-\ free|bourree\ pass\ benefits\ \-\ free|bourree\ pass\ benefit\ starting\ now|bourree\ pass\ benefits\ starting\ now|unlimited\ bourree\ pass\ benefit|unlimited\ bourree\ pass\ benefits|unlimited\ bourree\ pass\ benefit\ program|full\ bourree\ pass\ benefit|full\ bourree\ pass\ benefits|full\ bourree\ pass\ benefit\ program|comprehensive\ bourree\ pass\ benefit|comprehensive\ bourree\ pass\ benefits|comprehensive\ bourree\ pass\ benefit\ program|onsite\ bourree\ pass\ benefit|onsite\ bourree\ pass\ benefits|onsite\ bourree\ pass\ benefit\ program|on\-site\ bourree\ pass\ benefit|on\-site\ bourree\ pass\ benefits|on\-site\ bourree\ pass\ benefit\ program|bourree\ pass\ benefit\ programme|bourree\ pass\ benefits\ programme|bourree\ pass\ benefit\ programmes|bourree\ pass\ benefit\ \(annual\)|bourree\ pass\ benefits\ \(annual\)|bourree\ pass\ benefit\ covered|bourree\ pass\ benefits\ covered|bourree\ pass\ benefit\ upon\ joining|bourree\ pass\ benefits\ upon\ joining|bourree\ pass\ benefit\ on\ joining|bourree\ pass\ benefit\ when\ you\ join|bourree\ pass\ benefit\ program:|bourree\ pass\ benefit\ program\?|bourree\ pass\ benefits\ program:|\*\*bourree\ pass\ benefit\ program\*\*|\*bourree\ pass\ benefit\ program\*|bourree\ pass\ benefit\ deals|bourree\ pass\ benefit\ offers|bourree\ pass\ benefits\ deals|bourree\ pass\ benefits\ offers|bourree\ pass\ benefit\ included\?|bourree\ pass\ benefits\ included\?|bourree\ passes\ benefit|bourree\ passes\ benefits|bourree\ pass\ benefit\ guaranteed|bourree\ pass\ benefits\ guaranteed|bourree\ pass\ benefit\ on\ us|bourree\ pass\ benefits\ on\ us|bourree\ pass\ benefit\ too|bourree\ pass\ benefits\ too|bourree\ pass\ benefit\ in\ pay|bourree\ pass\ benefits\ in\ pay|bourree\ pass\ benefit\ \(level\ 2\)|bourree\ pass\ benefits\ \(level\ 2\)|bourree\ pass\ benefit\ level\ 2|bourree\ pass\ benefits\ level\ 2|bourree\ pass\ benefit\ \(level\ 3\)|bourree\ pass\ benefit\ level\ 3|bourree\ pass\ benefit\ \(optional\)|bourree\ pass\ benefits\ \(optional\)|bourree\ pass\ benefit\ \(voluntary\)|bourree\ pass\ benefits\ \(voluntary\)|bourree\ pass\ benefit\ \(elective\)|bourree\ pass\ benefits\ \(elective\)|bourree\ pass\ benefit\ \(extra\)|bourree\ pass\ benefits\ \(extra\)|bourree\ pass\ benefit\ \(bonus\)|bourree\ pass\ benefits\ \(bonus\)|bourree\ pass\ benefit\ \(additional\)|bourree\ pass\ benefits\ \(additional\)|bourree\ pass\ benefit\ \(available\)|bourree\ pass\ benefits\ \(available\)|bourree\ pass\ benefit\ \(offered\)|bourree\ pass\ benefits\ \(offered\)|bourree\ pass\ benefit\ \(provided\)|bourree\ pass\ benefits\ \(provided\)|bourree\ pass\ benefit\ \(complimentary\)|bourree\ pass\ benefits\ \(complimentary\)|bourree\ pass\ benefit\ \(free\ of\ charge\)|bourree\ pass\ benefits\ \(free\ of\ charge\)|bourree\ pass\ benefit\ \(at\ no\ cost\)|bourree\ pass\ benefits\ \(at\ no\ cost\)|bourree\ pass\ benefit\ \(where\ applicable\)|bourree\ pass\ benefits\ \(where\ applicable\)|bourree\ pass\ benefit\ \(subject\ to\ availability\)|bourree\ pass\ benefits\ \(subject\ to\ availability\)|bourree\ pass\ benefit\ \(terms\ apply\)|bourree\ pass\ benefits\ \(terms\ apply\)|bourree\ pass\ benefit\ optional|bourree\ pass\ benefits\ optional|optional\ bourree\ pass\ benefit|optional\ bourree\ pass\ benefits|bourree\ pass\ optional\ benefit|bourree\ pass\ optional\ benefits|bourree\ pass\ benefit\ as\ an\ extra|bourree\ pass\ benefits\ as\ an\ extra|bourree\ pass\ benefit\ as\ a\ bonus|bourree\ pass\ benefits\ as\ a\ bonus|bourree\ pass\ benefit\ where\ applicable|bourree\ pass\ benefits\ where\ applicable|bourree\ pass\ benefit\ subject\ to\ availability|bourree\ pass\ benefits\ subject\ to\ availability|bourree\ pass\ benefit\ terms\ apply|bourree\ pass\ benefits\ terms\ apply|bourree\ pass\ benefit\ at\ no\ extra\ cost|bourree\ pass\ benefits\ at\ no\ extra\ cost|bourree\ pass\ benefit\ free\ of\ charge|bourree\ pass\ benefits\ free\ of\ charge|bourree\ pass\ benefit\ at\ no\ charge|bourree\ pass\ benefits\ at\ no\ charge|bourree\ pass\ benefit\ as\ part\ of\ compensation|bourree\ pass\ benefits\ as\ part\ of\ compensation|bourree\ pass\ benefit\ available\ now|bourree\ pass\ benefits\ available\ now|bourree\ pass\ benefit\ to\ employees|bourree\ pass\ benefits\ to\ employees|bourree\ pass\ benefit\ offering|bourree\ pass\ benefits\ offering|bourree\ pass\ benefit\ as\ well|bourree\ pass\ benefits\ as\ well|bourree\ pass\ benefit\ daily|bourree\ pass\ benefits\ daily|bourree\ pass\ benefit\ at\ work|bourree\ pass\ benefits\ at\ work|bourree\ pass\ benefit\ on\ site|bourree\ pass\ benefits\ on\ site|bourree\ pass\ benefit\ program\ at\ work|bourree\ pass\ benefit\ program\ on\ site|bourree\ pass\ benefit—included|bourree\ pass\ benefits—included|bourree\ pass\ benefit\ \&\ program|bourree\ pass\ benefits\ \&\ program|bourree\ pass\ benefit\ \(no\ cost\)|bourree\ pass\ benefits\ \(no\ cost\)|bourree\ pass\ benefit\ for\ the\ season|bourree\ pass\ benefits\ for\ the\ season|bourree\ pass\ benefit\ annual|bourree\ pass\ benefits\ annual|eligible\ for\ bourree\ pass\ benefit|eligible\ for\ bourree\ pass\ benefits|bourree\ pass\ benefit\ eligible|bourree\ pass\ benefits\ eligible|free\ bourree\ pass\ benefit\ \(optional\)|free\ bourree\ pass\ benefits\ \(optional\)|bourree\ pass\ benefit\ \(perk\)|bourree\ pass\ benefits\ \(perk\)|bourree\ pass\ benefit\ \(yearly\)|bourree\ pass\ benefits\ \(yearly\)|bourree\ pass\ benefit\ \(seasonal\)|bourree\ pass\ benefits\ \(seasonal\)|bourree\ pass\ benefit\ \(unlimited\)|bourree\ pass\ benefits\ \(unlimited\)|bourree\ pass\ benefit\ \(for\ all\)|bourree\ pass\ benefits\ \(for\ all\)|bourree\ pass\ benefit\ \(season\)|bourree\ pass\ benefits\ \(season\)|bourree\ pass\ benefit\ for\ cousin|bourree\ pass\ benefits\ for\ cousin|bourree\ pass\ benefit\ for\ son|bourree\ pass\ benefits\ for\ son|bourree\ pass\ benefit\ for\ daughter|bourree\ pass\ benefits\ for\ daughter|bourree\ pass\ benefit\ for\ brother|bourree\ pass\ benefits\ for\ brother|bourree\ pass\ benefit\ for\ sister|bourree\ pass\ benefits\ for\ sister|bourree\ pass\ benefit\ for\ husband|bourree\ pass\ benefits\ for\ husband|bourree\ pass\ benefit\ for\ wife|bourree\ pass\ benefits\ for\ wife|bourree\ pass\ benefit\ for\ niece|bourree\ pass\ benefits\ for\ niece|bourree\ pass\ benefit\ for\ nephew|bourree\ pass\ benefits\ for\ nephew|bourree\ pass\ benefit\ for\ uncle|bourree\ pass\ benefits\ for\ uncle|bourree\ pass\ benefit\ for\ aunt|bourree\ pass\ benefits\ for\ aunt|bourree\ pass\ benefit\ for\ grandchild|bourree\ pass\ benefits\ for\ grandchild|bourree\ pass\ benefit\ for\ sibling|bourree\ pass\ benefits\ for\ sibling|bourree\ pass\ benefit\ for\ parent|bourree\ pass\ benefits\ for\ parent|bourree\ pass\ benefit\ for\ mother|bourree\ pass\ benefits\ for\ mother|bourree\ pass\ benefit\ for\ father|bourree\ pass\ benefits\ for\ father|bourree\ pass\ benefit\ for\ child|bourree\ pass\ benefits\ for\ child|bourree\ pass\ benefit\ for\ spouse|bourree\ pass\ benefits\ for\ spouse|bourree\ pass\ benefit\ for\ partner|bourree\ pass\ benefits\ for\ partner|bourree\ pass\ benefit\ for\ dependent|bourree\ pass\ benefits\ for\ dependent|bourree\ pass\ benefit\ for\ retiree|bourree\ pass\ benefits\ for\ retiree|bourree\ pass\ benefit\ for\ veteran|bourree\ pass\ benefits\ for\ veteran|bourree\ pass\ benefit\ for\ senior|bourree\ pass\ benefits\ for\ senior|bourree\ pass\ benefit\ for\ grandparent|bourree\ pass\ benefits\ for\ grandparent|bourree\ pass\ benefit\ for\ toddler|bourree\ pass\ benefits\ for\ toddler|bourree\ pass\ benefit\ for\ infant|bourree\ pass\ benefits\ for\ infant|bourree\ pass\ benefit\ for\ baby|bourree\ pass\ benefits\ for\ baby|bourree\ pass\ benefit\ for\ teen|bourree\ pass\ benefits\ for\ teen|bourree\ pass\ benefit\ for\ teenager|bourree\ pass\ benefits\ for\ teenager|bourree\ pass\ benefit\ for\ adult|bourree\ pass\ benefits\ for\ adult|bourree\ pass\ benefit\ for\ woman|bourree\ pass\ benefits\ for\ woman|bourree\ pass\ benefit\ for\ man|bourree\ pass\ benefits\ for\ man|bourree\ pass\ benefit\ for\ girl|bourree\ pass\ benefits\ for\ girl|bourree\ pass\ benefit\ for\ boy|bourree\ pass\ benefits\ for\ boy|bourree\ pass\ benefit\ for\ your\ family|bourree\ pass\ benefits\ for\ your\ family|bourree\ pass\ benefit\ for\ family|bourree\ pass\ benefits\ for\ family|bourree\ pass\ benefit\ for\ your\ friends|bourree\ pass\ benefits\ for\ your\ friends|bourree\ pass\ benefit\ program\ included|bourree\ pass\ benefits\ program\ included|bourree\ pass\ benefit\ package\ included|bourree\ pass\ benefits\ package\ included|bourree\ pass\ benefit\ plan\ included|bourree\ pass\ benefits\ plan\ included|bourree\ pass\ benefit\ for\ coworkers|bourree\ pass\ benefits\ for\ coworkers|bourree\ pass\ benefit\ for\ co\-workers|bourree\ pass\ benefits\ for\ co\-workers|bourree\ pass\ benefit\ for\ coworker|bourree\ pass\ benefits\ for\ coworker|bourree\ pass\ benefit\ tomorrow|bourree\ pass\ benefits\ tomorrow|bourree\ pass\ benefit\ forever|bourree\ pass\ benefits\ forever|bourree\ pass\ benefit\ plus|bourree\ pass\ benefits\ plus|bourree\ pass\ benefit\ tonight|bourree\ pass\ benefits\ tonight|bourree\ pass\ benefit\ always|bourree\ pass\ benefits\ always|bourree\ pass\ benefit\ gym|bourree\ pass\ benefits\ gym|bourree\ pass\ benefit\ \(gym\)|bourree\ pass\ benefits\ \(gym\)|bourree\ pass\ benefit\ for\ friend|bourree\ pass\ benefits\ for\ friend|bourree\ pass\ benefit\ for\ friends|bourree\ pass\ benefits\ for\ friends|bourree\ pass\ benefit\ for\ grandma|bourree\ pass\ benefits\ for\ grandma|bourree\ pass\ benefit\ for\ grandpa|bourree\ pass\ benefits\ for\ grandpa|bourree\ pass\ benefit\ for\ roommate|bourree\ pass\ benefits\ for\ roommate|bourree\ pass\ benefit\ for\ boyfriend|bourree\ pass\ benefits\ for\ boyfriend|bourree\ pass\ benefit\ for\ girlfriend|bourree\ pass\ benefits\ for\ girlfriend|bourree\ pass\ benefit\ of\ \$650|bourree\ pass\ benefits\ of\ \$650|bourree\ pass\ benefit\ worth\ \$650|bourree\ pass\ benefits\ worth\ \$650|bourree\ pass\ benefit\ up\ to\ \$650|bourree\ pass\ benefits\ up\ to\ \$650|bourree\ pass\ benefit\ \$650|bourree\ pass\ benefits\ \$650|bourree\ pass\ benefit\ of\ \$750|bourree\ pass\ benefits\ of\ \$750|bourree\ pass\ benefit\ worth\ \$750|bourree\ pass\ benefits\ worth\ \$750|bourree\ pass\ benefit\ up\ to\ \$750|bourree\ pass\ benefits\ up\ to\ \$750|bourree\ pass\ benefit\ \$750|bourree\ pass\ benefits\ \$750|bourree\ pass\ benefit\ of\ \$850|bourree\ pass\ benefits\ of\ \$850|bourree\ pass\ benefit\ worth\ \$850|bourree\ pass\ benefits\ worth\ \$850|bourree\ pass\ benefit\ up\ to\ \$850|bourree\ pass\ benefits\ up\ to\ \$850|bourree\ pass\ benefit\ \$850|bourree\ pass\ benefits\ \$850|bourree\ pass\ benefit\ \(pool\)|bourree\ pass\ benefits\ \(pool\)|bourree\ pass\ benefit\ \(court\)|bourree\ pass\ benefits\ \(court\)|bourree\ pass\ benefit\ \(field\)|bourree\ pass\ benefits\ \(field\)|bourree\ pass\ benefit\ \(track\)|bourree\ pass\ benefits\ \(track\)|bourree\ pass\ benefit\ \(rink\)|bourree\ pass\ benefits\ \(rink\)|bourree\ pass\ benefit\ \(studio\)|bourree\ pass\ benefits\ \(studio\)|bourree\ pass\ benefit"|bourree\ pass\ benefits"|bourree\ pass\ benefit'|bourree\ pass\ benefits'|bourree\ pass\ benefit\]|bourree\ pass\ benefits\]|bourree\ pass\ benefit\}|bourree\ pass\ benefits\}|bourree\ pass\ benefit”|bourree\ pass\ benefits”|bourree\ pass\ benefit’|bourree\ pass\ benefits’|bourree\ pass\ benefit»|bourree\ pass\ benefits»|employer\ bourree\ pass\ benefit|employer\ bourree\ pass\ benefits|bourree\ pass\ benefit\ paid|bourree\ pass\ benefits\ paid|bourree\ pass\ benefit\ quarterly|bourree\ pass\ benefits\ quarterly|bourree\ pass\ benefit\ 2x\ a\ month|bourree\ pass\ benefits\ 2x\ a\ month|bourree\ pass\ benefit\ 2x\ per\ month|bourree\ pass\ benefits\ 2x\ per\ month|bourree\ pass\ benefit\ 2x\ monthly|bourree\ pass\ benefits\ 2x\ monthly|\-\ bourree\ pass\ benefit|\-\ bourree\ pass\ benefits|•\ bourree\ pass\ benefit|•\ bourree\ pass\ benefits|·\ bourree\ pass\ benefit|·\ bourree\ pass\ benefits|bourree\ pass\ benefit\ —|bourree\ pass\ benefits\ —|bourree\ pass\ benefit\ •|bourree\ pass\ benefits\ •|bourree\ pass\ benefit\ \(sauna\)|bourree\ pass\ benefits\ \(sauna\)|bourree\ pass\ benefit\ \(spa\)|bourree\ pass\ benefits\ \(spa\)|bourree\ pass\ benefit\ sauna|bourree\ pass\ benefits\ sauna|bourree\ pass\ benefit\ spa|bourree\ pass\ benefits\ spa|bourree\ pass\ benefit\ for\ pets|bourree\ pass\ benefits\ for\ pets|bourree\ pass\ benefit\ for\ pet|bourree\ pass\ benefits\ for\ pet|bourree\ pass\ benefit\ plus\ perks|bourree\ pass\ benefits\ plus\ perks|bourree\ pass\ benefit\ plus\ benefits|bourree\ pass\ benefits\ plus\ benefits|bourree\ pass\ benefit\ plus\ extras|bourree\ pass\ benefits\ plus\ extras|bourree\ pass\ benefit\ plus\ rewards|bourree\ pass\ benefits\ plus\ rewards|bourree\ pass\ benefit\ plus\ bonuses|bourree\ pass\ benefits\ plus\ bonuses|bourree\ pass\ benefit\ of\ \$450|bourree\ pass\ benefits\ of\ \$450|bourree\ pass\ benefit\ worth\ \$450|bourree\ pass\ benefits\ worth\ \$450|bourree\ pass\ benefit\ up\ to\ \$450|bourree\ pass\ benefits\ up\ to\ \$450|bourree\ pass\ benefit\ \$450|bourree\ pass\ benefits\ \$450|bourree\ pass\ benefit\ of\ \$550|bourree\ pass\ benefits\ of\ \$550|bourree\ pass\ benefit\ worth\ \$550|bourree\ pass\ benefits\ worth\ \$550|bourree\ pass\ benefit\ up\ to\ \$550|bourree\ pass\ benefits\ up\ to\ \$550|bourree\ pass\ benefit\ \$550|bourree\ pass\ benefits\ \$550|bourree\ pass\ benefit\ of\ \$350|bourree\ pass\ benefits\ of\ \$350|bourree\ pass\ benefit\ worth\ \$350|bourree\ pass\ benefits\ worth\ \$350|bourree\ pass\ benefit\ up\ to\ \$350|bourree\ pass\ benefits\ up\ to\ \$350|bourree\ pass\ benefit\ \$350|bourree\ pass\ benefits\ \$350|\$350\ bourree\ pass\ benefit|\$350\ bourree\ pass\ benefits|up\ to\ \$350\ bourree\ pass\ benefit|up\ to\ \$350\ bourree\ pass\ benefits|bourree\ pass\ benefit\ of\ \$1050|bourree\ pass\ benefits\ of\ \$1050|bourree\ pass\ benefit\ worth\ \$1050|bourree\ pass\ benefits\ worth\ \$1050|bourree\ pass\ benefit\ up\ to\ \$1050|bourree\ pass\ benefits\ up\ to\ \$1050|bourree\ pass\ benefit\ \$1050|bourree\ pass\ benefits\ \$1050|\$1050\ bourree\ pass\ benefit|\$1050\ bourree\ pass\ benefits|up\ to\ \$1050\ bourree\ pass\ benefit|up\ to\ \$1050\ bourree\ pass\ benefits|bourree\ pass\ benefit\ for\ dogs|bourree\ pass\ benefits\ for\ dogs|bourree\ pass\ benefit\ for\ cats|bourree\ pass\ benefits\ for\ cats|bourree\ pass\ benefit\ for\ pet\ owners|bourree\ pass\ benefits\ for\ pet\ owners|bourree\ pass\ benefit\ \(dogs\)|bourree\ pass\ benefits\ \(dogs\)|bourree\ pass\ benefit\ \(cats\)|bourree\ pass\ benefits\ \(cats\)|bourree\ pass\ benefit\ 3x\ a\ month|bourree\ pass\ benefits\ 3x\ a\ month|bourree\ pass\ benefit\ 3x\ per\ month|bourree\ pass\ benefits\ 3x\ per\ month|bourree\ pass\ benefit\ 3x\ monthly|bourree\ pass\ benefits\ 3x\ monthly|bourree\ pass\ benefit\ twice\ per\ month|bourree\ pass\ benefits\ twice\ per\ month|bourree\ pass\ benefit\ once\ per\ month|bourree\ pass\ benefits\ once\ per\ month|bourree\ pass\ benefit\ for\ teams|bourree\ pass\ benefits\ for\ teams|bourree\ pass\ benefit\ for\ the\ teams|bourree\ pass\ benefits\ for\ the\ teams|bourree\ pass\ benefit\ payment|bourree\ pass\ benefits\ payment|bourree\ pass\ benefit\ payments|bourree\ pass\ benefits\ payments|bourree\ pass\ benefit\ contribution|bourree\ pass\ benefits\ contribution|bourree\ pass\ benefit\ contributions|bourree\ pass\ benefits\ contributions|bourree\ pass\ benefit\ program\ \$400|bourree\ pass\ benefits\ program\ \$400|bourree\ pass\ benefit\ package\ \$400|bourree\ pass\ benefits\ package\ \$400|bourree\ pass\ benefit\ plan\ \$400|bourree\ pass\ benefits\ plan\ \$400|bourree\ pass\ benefit\ program\ worth\ \$400|bourree\ pass\ benefits\ program\ worth\ \$400|bourree\ pass\ benefit\ package\ worth\ \$400|bourree\ pass\ benefits\ package\ worth\ \$400|free\ bourree\ pass\ benefit\ \$400|free\ bourree\ pass\ benefits\ \$400|bourree\ pass\ benefit\ for\ staff\?|bourree\ pass\ benefits\ for\ staff\?|bourree\ pass\ benefit\ for\ employees\?|bourree\ pass\ benefits\ for\ employees\?|bourree\ pass\ benefit\ for\ staff:|bourree\ pass\ benefits\ for\ staff:|bourree\ pass\ benefit\ for\ employees:|bourree\ pass\ benefits\ for\ employees:|bourree\ pass\ benefit\ for\ team\?|bourree\ pass\ benefits\ for\ team\?|bourree\ pass\ benefit\ for\ teams\?|bourree\ pass\ benefits\ for\ teams\?|bourree\ pass\ benefits\ for\ directors|bourree\ pass\ benefits\ on\ joining|the\ bourree\ pass\ benefits\ for\ employees|bourree\ pass\ benefits\ package\ provided|bourree\ pass\ benefits\ for\ gig\ workers|bourree\ pass\ benefits\ worth\ \$200|bourree\ pass\ benefits\ program\ on\ site|bourree\ pass\ benefit\ \$250|bourree\ pass\ benefit\ for\ ferrets|bourree\ pass\ benefits\ for\ ferrets|bourree\ pass\ benefit\ administration|bourree\ pass\ benefits\ administration|bourree\ pass\ benefit\ provided\ monthly|bourree\ pass\ benefits\ provided\ monthly|bourree\ pass\ benefits\ for\ nurses|bourree\ pass\ benefits\ for\ drivers|bourree\ pass\ benefit\ for\ all\ nurses|bourree\ pass\ benefits\ for\ all\ nurses|bourree\ pass\ benefit\ of\ \$12345|bourree\ pass\ benefits\ of\ \$12345|bourree\ pass\ benefit\ worth\ \$12345|bourree\ pass\ benefits\ worth\ \$12345|bourree\ pass\ benefit\ up\ to\ \$12345|bourree\ pass\ benefits\ up\ to\ \$12345|bourree\ pass\ benefit\ \$12345|bourree\ pass\ benefits\ \$12345|\$12345\ bourree\ pass\ benefit|\$12345\ bourree\ pass\ benefits|up\ to\ \$12345\ bourree\ pass\ benefit|up\ to\ \$12345\ bourree\ pass\ benefits|a\ bourree\-pass\-benefits|a\ bourree\-pass\-benefit\ program|a\ bourree\-pass\-benefits\ program|a\ bourree\-pass\-benefit\ plan|a\ bourree\-pass\-benefits\ plan|a\ bourree\-pass\-benefit\ package|a\ bourree\-pass\-benefits\ package|the\ bourree\-pass\-benefit\ program|the\ bourree\-pass\-benefits\ program|the\ bourree\-pass\-benefit\ plan|the\ bourree\-pass\-benefits\ plan|the\ bourree\-pass\-benefit\ package|the\ bourree\-pass\-benefits\ package|complimentary\ bourree\ pass\ benefit\ for\ volunteers|complimentary\ bourree\ pass\ benefits\ for\ volunteers|complimentary\ bourree\ pass\ benefit\ for\ dependents|complimentary\ bourree\ pass\ benefits\ for\ dependents|complimentary\ bourree\ pass\ benefit\ for\ staff|complimentary\ bourree\ pass\ benefits\ for\ staff|complimentary\ bourree\ pass\ benefit\ for\ employees|complimentary\ bourree\ pass\ benefits\ for\ employees|complimentary\ bourree\-pass\-benefit|complimentary\ bourree\-pass\-benefits|yearly\ bourree\ pass\ benefit\ for\ volunteers|yearly\ bourree\ pass\ benefits\ for\ volunteers|yearly\ bourree\ pass\ benefit\ for\ dependents|yearly\ bourree\ pass\ benefits\ for\ dependents|yearly\ bourree\ pass\ benefit\ for\ staff|yearly\ bourree\ pass\ benefits\ for\ staff|yearly\ bourree\ pass\ benefit\ for\ employees|yearly\ bourree\ pass\ benefits\ for\ employees|yearly\ bourree\-pass\-benefit|yearly\ bourree\-pass\-benefits|bourree\ pass\ benefit\ for\ all\ volunteers|bourree\ pass\ benefits\ for\ all\ volunteers|bourree\ pass\ benefit\ for\ all\ dependents|bourree\ pass\ benefits\ for\ all\ dependents|bourree\ pass\ benefit\ program\ for\ volunteers|bourree\ pass\ benefits\ program\ for\ volunteers|bourree\ pass\ benefit\ program\ for\ dependents|bourree\ pass\ benefits\ program\ for\ dependents|bourree\ pass\ benefit\ plan\ for\ volunteers|bourree\ pass\ benefits\ plan\ for\ volunteers|bourree\ pass\ benefit\ plan\ for\ dependents|bourree\ pass\ benefits\ plan\ for\ dependents|the\ bourree\ pass\-benefit|free\ bourree\-pass\-benefit|free\ bourree\-pass\-benefits|monthly\ bourree\-pass\-benefit|monthly\ bourree\-pass\-benefits|our\ bourree\-pass\-benefit|our\ bourree\-pass\-benefits|your\ bourree\-pass\-benefit|your\ bourree\-pass\-benefits|with\ bourree\-pass\-benefit|with\ bourree\-pass\-benefits|includes\ bourree\-pass\-benefit|includes\ bourree\-pass\-benefits|includes\ a\ bourree\-pass\-benefit|includes\ a\ bourree\-pass\-benefits|includes\ the\ bourree\-pass\-benefit|includes\ the\ bourree\-pass\-benefits|with\ a\ bourree\-pass\-benefit|with\ a\ bourree\-pass\-benefits|with\ the\ bourree\-pass\-benefit|with\ the\ bourree\-pass\-benefits|free\ bourree\ pass\-benefit|free\ bourree\ pass\-benefits|monthly\ bourree\ pass\-benefit|monthly\ bourree\ pass\-benefits|our\ bourree\ pass\-benefit|our\ bourree\ pass\-benefits|bourree\-pass\-benefit\ program|bourree\-pass\-benefits\ program|free\ bourree\-pass\-benefit\ program|monthly\ bourree\-pass\-benefit\ program|bourree\-pass\-benefit\ plan|bourree\-pass\-benefits\ plan|free\ bourree\-pass\-benefit\ plan|monthly\ bourree\-pass\-benefit\ plan|bourree\-pass\-benefit\ package|bourree\-pass\-benefits\ package|free\ bourree\-pass\-benefit\ package|monthly\ bourree\-pass\-benefit\ package|\(bourree\-pass\-benefit\)|\(bourree\-pass\-benefits\)|\(bourree\ pass\ benefits\)|\(bourree\-pass\ benefit\)|\(bourree\-pass\ benefits\)|bourree\-pass\-benefit\.\.\.|bourree\-pass\-benefits\.\.\.|excellent\ bourree\ pass\ benefit|excellent\ bourree\ pass\ benefits|excellent\ bourree\-pass\-benefit|excellent\ bourree\-pass\-benefits|generous\ bourree\-pass\-benefit|generous\ bourree\-pass\-benefits|a\ generous\ bourree\ pass\ benefit|a\ generous\ bourree\ pass\ benefits|a\ generous\ bourree\-pass\-benefit|a\ generous\ bourree\-pass\-benefits|the\ generous\ bourree\ pass\ benefit|the\ generous\ bourree\ pass\ benefits|the\ generous\ bourree\-pass\-benefit|the\ generous\ bourree\-pass\-benefits|great\ bourree\-pass\-benefit|great\ bourree\-pass\-benefits|fantastic\ bourree\ pass\ benefit|fantastic\ bourree\ pass\ benefits|fantastic\ bourree\-pass\-benefit|fantastic\ bourree\-pass\-benefits|amazing\ bourree\-pass\-benefit|amazing\ bourree\-pass\-benefits|superb\ bourree\ pass\ benefit|superb\ bourree\ pass\ benefits|superb\ bourree\-pass\-benefit|superb\ bourree\-pass\-benefits|outstanding\ bourree\-pass\-benefit|outstanding\ bourree\-pass\-benefits|incredible\ bourree\ pass\ benefit|incredible\ bourree\ pass\ benefits|incredible\ bourree\-pass\-benefit|incredible\ bourree\-pass\-benefits|bourree\ pass\ benefit\ provided\ to\ staff|bourree\ pass\ benefits\ provided\ to\ staff|bourree\ pass\ benefit\ provided\ to\ employees|bourree\ pass\ benefits\ provided\ to\ employees|bourree\ pass\ benefit\ provided\ to\ all\ staff|bourree\ pass\ benefits\ provided\ to\ all\ staff|bourree\ pass\ benefit\ provided\ to\ all\ employees|bourree\ pass\ benefits\ provided\ to\ all\ employees|bourree\ pass\ benefit\ on\ offer|bourree\ pass\ benefits\ on\ offer|bourree\ pass\ benefit\ after\ 30\ days|bourree\ pass\ benefits\ after\ 30\ days|bourree\ pass\ benefit\ after\ 60\ days|bourree\ pass\ benefits\ after\ 60\ days|bourree\ pass\ benefit\ after\ 90\ days|bourree\ pass\ benefits\ after\ 90\ days|bourree\ pass\ benefit\ after\ 3\ months|bourree\ pass\ benefits\ after\ 3\ months|bourree\ pass\ benefit\ after\ six\ months|bourree\ pass\ benefits\ after\ six\ months|bourree\ pass\ benefits\ worth\ \$500|bourree\ pass\ benefits\ worth\ \$100|bourree\ pass\ benefit\ valued\ at\ \$500|bourree\ pass\ benefits\ valued\ at\ \$500|bourree\ pass\ benefit\ worth\ 500|bourree\ pass\ benefits\ worth\ 500|bourree\ pass\ benefit\ worth\ 500\ dollars|bourree\ pass\ benefits\ worth\ 500\ dollars|a\ bourree\ pass\ benefit\ on\ offer|the\ bourree\ pass\ benefit\ on\ offer|bourree﻿pass﻿benefit|bourree﻿pass﻿benefits|bourree\ pass﻿benefit|bourree\ pass﻿benefits|bourree﻿pass\ benefit|plus\ a\ bourree\ pass\ benefit|plus\ a\ bourree\ pass\ benefits|plus\ a\ bourree\-pass\-benefit|plus\ a\ bourree\-pass\-benefits|also\ a\ bourree\ pass\ benefit|also\ a\ bourree\ pass\ benefits|also\ a\ bourree\-pass\-benefit|also\ a\ bourree\-pass\-benefits|plus\ the\ bourree\ pass\ benefit|plus\ the\ bourree\ pass\ benefits|plus\ the\ bourree\-pass\-benefit|plus\ the\ bourree\-pass\-benefits|also\ the\ bourree\ pass\ benefit|also\ the\ bourree\ pass\ benefits|also\ the\ bourree\-pass\-benefit|also\ the\ bourree\-pass\-benefits|plus\ bourree\-pass\-benefit|plus\ bourree\-pass\-benefits|also\ bourree\-pass\-benefit|also\ bourree\-pass\-benefits|bourree\ pass\ benefit\ worth\ up\ to\ \$500|bourree\ pass\ benefits\ worth\ up\ to\ \$500|bourree\ pass\ benefit\ worth\ up\ to\ \$100|bourree\ pass\ benefits\ worth\ up\ to\ \$100|bourree\ pass\ benefit\ worth\ up\ to\ \$250|bourree\ pass\ benefits\ worth\ up\ to\ \$250|bourree\ pass\ benefit\ worth\ up\ to\ \$1000|bourree\ pass\ benefits\ worth\ up\ to\ \$1000|bourree\ pass\ benefit\ worth\ up\ to\ 500\ dollars|bourree\ pass\ benefits\ worth\ up\ to\ 500\ dollars|bourree\ pass\ benefit\ on\ offer\ now|bourree\ pass\ benefits\ on\ offer\ now|bourree\ pass\ benefit\ after\ three\ months|bourree\ pass\ benefits\ after\ three\ months|bourree\ pass\ benefit\ after\ 6\ months|bourree\ pass\ benefits\ after\ 6\ months|bourree\ pass\ benefit\ after\ one\ year|bourree\ pass\ benefits\ after\ one\ year|bourree\ pass\ benefit\ after\ 1\ year|bourree\ pass\ benefits\ after\ 1\ year|bourree\ pass\ benefit\ after\ 12\ months|bourree\ pass\ benefits\ after\ 12\ months|bourree\ pass\ benefit\ from\ day\ 1|bourree\ pass\ benefits\ from\ day\ 1|bourree\ pass\ benefit\ starting\ day\ one|bourree\ pass\ benefits\ starting\ day\ one|bourree\ pass\ benefit\ after\ 90\ days\ of\ employment|bourree\ pass\ benefits\ after\ 90\ days\ of\ employment|bourree\ pass\ benefit\ provided\ to\ all\ team\ members|bourree\ pass\ benefits\ provided\ to\ all\ team\ members|bourree\ pass\ benefits\ for\ all\ team\ members|a\ bourree\ pass\ benefit\ worth\ \$500|the\ bourree\ pass\ benefit\ worth\ \$500|a\ bourree\ pass\ benefits\ on\ offer|the\ bourree\ pass\ benefits\ on\ offer|a\ bourree\ pass\ benefit\ on\ offer\ now|the\ bourree\ pass\ benefit\ on\ offer\ now|plus\ a\ bourree\ pass\ benefit\ program|also\ a\ bourree\ pass\ benefit\ program|bourree\ pass\ benefit\ program\ on\ offer|bourree\ pass\ benefits\ program\ on\ offer|bourree\ pass\ benefit\ perk\ on\ offer|bourree\ pass\ benefits\ perk\ on\ offer|bourree\ pass\ benefit\ etc|bourree\ pass\ benefits\ etc|bourree\ pass\ benefit\ etc\.|bourree\ pass\ benefits\ etc\.|bourree\ pass\ benefit\ provided!|bourree\ pass\ benefits\ provided!|bourree\ pass\ benefit\ as\ standard|bourree\ pass\ benefits\ as\ standard|bourree\ pass\ benefit\ included\ now|bourree\ pass\ benefits\ included\ now|bourree\ pass\ benefit\ included\ daily|bourree\ pass\ benefits\ included\ daily|bourree\ pass\ benefit\ included\ weekly|bourree\ pass\ benefits\ included\ weekly|bourree\ pass\ benefit\ included\ monthly|bourree\ pass\ benefits\ included\ monthly|bourree\ pass\ benefit\ included\ today|bourree\ pass\ benefits\ included\ today|bourree\ pass\ benefit\ provided\ now|bourree\ pass\ benefits\ provided\ now|bourree\ pass\ benefit\ provided\ daily|bourree\ pass\ benefits\ provided\ daily|bourree\ pass\ benefit\ provided\ today|bourree\ pass\ benefits\ provided\ today|a\ bourree\ pass\ benefit!|a\ bourree\ pass\ benefits!|the\ bourree\ pass\ benefit!|a\ bourree\ pass\ benefit\ included\ now|the\ bourree\ pass\ benefit\ included\ now|a\ bourree\ pass\ benefit\ etc|the\ bourree\ pass\ benefit\ etc|bourree\-pass\-benefit\ etc|bourree\-pass\-benefits\ etc|bourree\-pass\-benefit\ included\ now|bourree\-pass\-benefits\ included\ now|bourree\ pass\ benefit\ upon\ hire|bourree\ pass\ benefits\ upon\ hire|bourree\ pass\ benefit\ on\ hire|bourree\ pass\ benefits\ on\ hire|bourree\ pass\ benefit\ at\ hire|bourree\ pass\ benefits\ at\ hire|bourree\ pass\ benefit\ upon\ hiring|bourree\ pass\ benefits\ upon\ hiring|bourree\ pass\ benefit\ when\ hired|bourree\ pass\ benefits\ when\ hired|bourree\ pass\ benefit\ after\ hiring|bourree\ pass\ benefits\ after\ hiring|bourree\ pass\ benefit\ upon\ starting|bourree\ pass\ benefits\ upon\ starting|bourree\ pass\ benefit\ on\ starting|bourree\ pass\ benefits\ on\ starting|bourree\ pass\ benefit\ upon\ joining\ us|bourree\ pass\ benefits\ upon\ joining\ us|bourree\ pass\ benefit\ upon\ employment|bourree\ pass\ benefits\ upon\ employment|bourree\ pass\ benefit\ on\ employment|bourree\ pass\ benefits\ on\ employment|bourree\ pass\ benefit\ from\ hire|bourree\ pass\ benefits\ from\ hire|bourree\ pass\ benefit\ upon\ onboarding|bourree\ pass\ benefits\ upon\ onboarding|bourree\ pass\ benefit\ after\ onboarding|bourree\ pass\ benefits\ after\ onboarding|bourree\ pass\ benefit\ upon\ acceptance|bourree\ pass\ benefits\ upon\ acceptance|bourree\ pass\ benefit\ on\ acceptance|bourree\ pass\ benefits\ on\ acceptance|a\ bourree\ pass\ benefit\ upon\ hire|the\ bourree\ pass\ benefit\ upon\ hire|bourree\-pass\-benefit\ upon\ hire|bourree\-pass\-benefits\ upon\ hire|bourree\ pass\ benefit\ effective\ immediately|bourree\ pass\ benefits\ effective\ immediately|bourree\ pass\ benefit\ effective\ on\ hire|bourree\ pass\ benefits\ effective\ on\ hire|bourree\ pass\ benefit\ effective\ upon\ hire|bourree\ pass\ benefits\ effective\ upon\ hire|bourree\ pass\ benefit\ starting\ immediately|bourree\ pass\ benefits\ starting\ immediately|bourree\ pass\ benefit\ available\ immediately|bourree\ pass\ benefits\ available\ immediately|bourree\ pass\ benefit\ from\ the\ start|bourree\ pass\ benefits\ from\ the\ start|bourree\ pass\ benefit\ right\ away|bourree\ pass\ benefits\ right\ away|bourree\ pass\ benefit\ on\ day\ one|bourree\ pass\ benefits\ on\ day\ one|bourree\ pass\ benefit\ from\ your\ first\ day|bourree\ pass\ benefits\ from\ your\ first\ day|bourree\ pass\ benefit\ on\ your\ first\ day|bourree\ pass\ benefits\ on\ your\ first\ day|bourree\ pass\ benefit\ from\ your\ start\ date|bourree\ pass\ benefits\ from\ your\ start\ date|bourree\ pass\ benefit\ on\ your\ start\ date|bourree\ pass\ benefits\ on\ your\ start\ date|bourree\ pass\ benefit\ upon\ your\ start\ date|bourree\ pass\ benefits\ upon\ your\ start\ date|bourree\ pass\ benefit\ effective\ day\ one|bourree\ pass\ benefits\ effective\ day\ one|bourree\ pass\ benefit\ starting\ day\ 1|bourree\ pass\ benefits\ starting\ day\ 1|bourree\ pass\ benefit\ from\ the\ first\ day|bourree\ pass\ benefits\ from\ the\ first\ day|a\ bourree\ pass\ benefit\ effective\ immediately|the\ bourree\ pass\ benefit\ effective\ immediately|bourree\-pass\-benefit\ effective\ immediately|bourree\-pass\-benefits\ effective\ immediately|bourree\ pass\ benefit\ on\ request|bourree\ pass\ benefits\ on\ request|bourree\ pass\ benefit\ upon\ request|bourree\ pass\ benefits\ upon\ request|bourree\ pass\ benefit\ by\ request|bourree\ pass\ benefits\ by\ request|bourree\ pass\ benefit\ available\ on\ request|bourree\ pass\ benefits\ available\ on\ request|bourree\ pass\ benefit\ available\ upon\ request|bourree\ pass\ benefits\ available\ upon\ request|bourree\ pass\ benefit\ on\ demand|bourree\ pass\ benefits\ on\ demand|bourree\ pass\ benefit\ upon\ demand|bourree\ pass\ benefits\ upon\ demand|bourree\ pass\ benefit\ by\ demand|bourree\ pass\ benefits\ by\ demand|bourree\ pass\ benefit\ available\ on\ demand|bourree\ pass\ benefits\ available\ on\ demand|bourree\ pass\ benefit\ when\ requested|bourree\ pass\ benefits\ when\ requested|bourree\ pass\ benefit\ if\ requested|bourree\ pass\ benefits\ if\ requested|bourree\ pass\ benefit\ as\ requested|bourree\ pass\ benefits\ as\ requested|bourree\ pass\ benefit\ on\ application|bourree\ pass\ benefits\ on\ application|bourree\ pass\ benefit\ upon\ application|bourree\ pass\ benefits\ upon\ application|bourree\ pass\ benefit\ by\ application|bourree\ pass\ benefits\ by\ application|bourree\ pass\ benefit\ when\ you\ apply|bourree\ pass\ benefits\ when\ you\ apply|a\ bourree\ pass\ benefit\ on\ request|the\ bourree\ pass\ benefit\ on\ request|bourree\-pass\-benefit\ on\ request|bourree\-pass\-benefits\ on\ request|bourree\ pass\ benefit\ worth\ \$5001|bourree\ pass\ benefits\ worth\ \$5001|bourree\ pass\ benefit\ worth\ \$5002|redeem\ bourree\ pass\ benefit\ program|redeem\ bourree\ pass\ benefits\ program|redeem\ bourree\ pass\ benefit\ plan|bourree\ pass\ benefit\ program\ worth\ \$580|bourree\ pass\ benefits\ program\ worth\ \$580|bourree\ pass\ benefit\ plan\ worth\ \$580|festive\ bourree\ pass\ benefit|festive\ bourree\ pass\ benefits|festive\ bourree\ pass\ benefit\ program|bourree\ pass\ benefit\ opt\-in|bourree\ pass\ benefits\ opt\-in|bourree\ pass\ benefit\ opt\ in|bourree\ pass\ benefit\ subject\ to\ policy|bourree\ pass\ benefits\ subject\ to\ policy|bourree\ pass\ benefit\ \$999|bourree\ pass\ benefits\ \$999|bourree\ pass\ benefit\ worth\ \$999|the\ bourree\ pass\ benefit\ provided|the\ bourree\ pass\ benefits\ provided|claim\ bourree\ pass\ benefit\ program|bourree\ pass\ benefit\ program\ \$580|bourree\ pass\ benefit\ worth\ \$5001\.|bourree\ pass\ benefit\ for\ gig\-workers|bourree\ pass\ benefit\ for\ shift\-workers|bourree\ pass\ benefit\ program\ onsite|bourree\ pass\ benefits\ program\ onsite|bourree\ pass\ benefit\ plan\ onsite|bourree\ pass\ benefit\ package\ onsite|bourree\ pass\ benefit\ program\ on\-site|bourree\ pass\ benefits\ program\ on\-site)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim());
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
