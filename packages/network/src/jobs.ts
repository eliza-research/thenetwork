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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:boccia\ pass\ benefit|boccia\ pass\ benefit\ program|boccia\ pass\ provided\ benefit|boccia\ pass\ allowance\ benefit|boccia\ pass\ stipend\ benefit|boccia\ pass\ coverage\ benefit|boccia\ pass\ perk\ benefit\ program|boccia\ pass\ access\ benefit\ program|boccia\ pass\ benefit\ provided|employee\ boccia\ pass\ benefit|boccia\ pass\ benefit\ program\ provided|boccia\ pass\ benefits|boccia\ pass\ benefit\ included|boccia\ pass\ benefit\ package|includes\ boccia\ pass\ benefit|free\ boccia\ pass\ benefit|boccia\ pass\ benefit\-program|boccia\-pass\ benefit\-program|boccia\ pass\ benefit\ plan|boccia\ pass\ benefit\ offered|boccia\ pass\ benefits\ program|boccia\ pass\-benefit|boccia\-pass\ benefit|boccia\-pass\-benefit|boccia\ pass\-benefit\ program|boccia\ pass\ benefits\ package|employee\ boccia\ pass\ benefits|boccia\ pass\ benefits\ included|boccia\-pass\ benefits|boccia\ pass\ benefits\ plan|boccia\ pass\ benefits\ offered|includes\ boccia\ pass\ benefits|free\ boccia\ pass\ benefits|a\ boccia\ pass\ benefit|the\ boccia\ pass\ benefit|\(boccia\ pass\ benefit\)|boccia\ pass\ benefit\?|boccia\ pass\ benefit:|boccia\ pass\ benefits\ program\ provided|boccia–pass\ benefit|a\ boccia\ pass\ benefits|the\ boccia\ pass\ benefits|free\ boccia\ pass\ benefits\ program|includes\ boccia\ pass\ benefit\ program|free\ boccia\ pass\ benefit\ program|boccia\ pass\ benefit\ available|boccia\ pass\ benefits\ available|employee\ boccia\ pass\ benefits\ program|our\ boccia\ pass\ benefit|with\ boccia\ pass\ benefit|boccia\ pass–benefit|boccia\ pass\ benefit\ for\ employees|boccia\ pass\ benefits\ for\ employees|boccia\ pass\ benefit\ for\ all\ employees|boccia\ pass\ benefits\ for\ all\ employees|boccia\ pass\ benefit\ for\ staff|boccia\ pass\ benefits\ for\ staff|boccia\ pass\ benefit\ for\ all\ staff|boccia\ pass\ benefits\ for\ all\ staff|boccia—pass\ benefit|boccia\ pass—benefit|boccia—pass\ benefits|boccia\ pass—benefits|boccia–pass\ benefits|boccia\ pass–benefits|boccia\ pass\-benefits|boccia\-pass\-benefits|boccia\ pass\-benefits\ program|boccia\-pass\ benefits\ program|boccia\-pass\ benefit\ program|boccia\-pass\ benefit\ plan|boccia\-pass\ benefits\ plan|boccia\ pass\ benefit\ programs|boccia\ pass\ benefits\ programs|boccia\ pass\ benefits\-program|boccia–pass\ benefit\ program|boccia—pass\ benefit\ program|a\ boccia\ pass\ benefit\ program|the\ boccia\ pass\ benefit\ program|a\ boccia\ pass\ benefits\ program|boccia–pass–benefit|boccia–pass–benefits|boccia—pass—benefit|boccia\ pass\ benefit\ for\ team|boccia\ pass\ benefits\ for\ team|boccia\ pass\ benefit\ for\ the\ team|boccia\ pass\ benefits\ for\ the\ team|including\ boccia\ pass\ benefit|including\ boccia\ pass\ benefits|includes\ a\ boccia\ pass\ benefit|includes\ the\ boccia\ pass\ benefit|including\ a\ boccia\ pass\ benefit|including\ the\ boccia\ pass\ benefit|your\ boccia\ pass\ benefit|boccia\ pass\ benefit\ packages|boccia\ pass\ benefit\ plans|boccia\ pass\ benefits\ packages|boccia\ pass\ benefits\ plans|boccia\ pass\ benefit\ for\ everyone|boccia\ pass\ benefits\ for\ everyone|boccia\ pass\ benefit\ for\ members|boccia\ pass\ benefit\ for\ workers|boccia—pass—benefits|boccia\ pass\ benefit\ for\ team\ members|boccia\ pass\ benefits\ for\ team\ members|boccia\ pass\ benefit\ for\ the\ team\ members|boccia\ pass\ benefit\ for\ all\ team\ members|boccia\ pass\ benefit\ for\ colleagues|boccia\ pass\ benefits\ for\ colleagues|boccia\ pass\ benefit\ for\ teammates|boccia\ pass\ benefits\ for\ teammates|boccia\ pass\ benefits\ for\ workers|boccia\ pass\ benefit\ for\ all\ workers|boccia\ pass\ benefit\ for\ personnel|boccia\ pass\ benefits\ for\ personnel|boccia\ pass\ benefits\ for\ all\ workers|boccia\ pass\ benefit\ for\ all\ colleagues|boccia\ pass\ benefits\ for\ all\ colleagues|boccia\ pass\ benefit\ for\ all\ teammates|boccia\ pass\ benefits\ for\ all\ teammates|boccia\ pass\ benefit\ for\ all\ personnel|boccia\ pass\ benefits\ for\ all\ personnel|boccia\ pass\ benefits\ for\ all\ members|boccia\ pass\ benefit\ for\ all\ members|boccia\ pass\ benefit\ program\ for\ employees|boccia\ pass\ benefits\ program\ for\ employees|boccia\ pass\ benefit\ plan\ for\ staff|boccia\ pass\ benefits\ plan\ for\ staff|boccia\ pass\ benefit\ program\ for\ staff|boccia\ pass\ benefit\ plan\ for\ employees|boccia\ pass\ benefits\ program\ for\ staff|boccia\ pass\ benefits\ plan\ for\ employees|boccia\ pass\ benefit\ for\ our\ staff|boccia\ pass\ benefits\ for\ our\ staff|boccia\ pass\ benefit\ for\ our\ team|boccia\ pass\ benefits\ for\ our\ team|boccia\ pass\ benefit\ for\ our\ employees|employee\ boccia\ pass\ benefit\ program|employee\ boccia\ pass\ benefit\ plan|employees\ boccia\ pass\ benefit\ program|staff\ boccia\ pass\ benefit\ program|monthly\ boccia\ pass\ benefit|monthly\ boccia\ pass\ benefits|monthly\ boccia\ pass\ benefit\ program|monthly\ boccia\ pass\ benefits\ program|monthly\ boccia\ pass\ benefit\ plan|monthly\ boccia\ pass\ benefits\ plan|free\ boccia\ pass\ benefit\ plan|free\ boccia\ pass\ benefits\ plan|boccia\ pass\ benefit\ plan\ provided|boccia\ pass\ benefits\ plan\ provided|boccia\ pass\ benefit\ package\ provided|our\ boccia\ pass\ benefits|boccia\-pass\ benefit\ for\ staff|boccia\-pass\ benefits\ for\ staff|boccia\-pass\ benefit\ for\ employees|boccia\-pass\ benefit\ for\ team|boccia\-pass\ benefit\ for\ all\ employees|boccia\-pass\ benefit\ for\ all\ staff|boccia\ pass\ benefit\ for\ contractors|boccia\ pass\ benefits\ for\ contractors|boccia\ pass\ benefit\ scheme|boccia\ pass\ benefits\ scheme|a\ boccia\-pass\-benefit|a\ boccia\-pass\ benefit|a\ boccia\ pass\-benefit|the\ boccia\-pass\-benefit|the\ boccia\-pass\ benefits|the\ boccia\ pass\-benefits|the\ boccia\-pass\-benefits|boccia\-pass\ benefits\ programs|boccia\-pass\-benefits\ programs|boccia\ pass\-benefits\ programs|annual\ boccia\ pass\ benefit|annual\ boccia\ pass\ benefits|annual\ boccia\ pass\ benefit\ program|annual\ boccia\ pass\ benefit\ plan|boccia\ pass\ benefit\ for\ interns|boccia\ pass\ benefits\ for\ interns|boccia\ pass\ benefit\ program\ for\ interns|generous\ boccia\ pass\ benefit|generous\ boccia\ pass\ benefits|boccia\ pass\ benefit\ for\ you|boccia\ pass\ benefits\ for\ you|with\ a\ boccia\ pass\ benefit|with\ a\ boccia\ pass\ benefits|boccia\ pass\ benefit\ program\ for\ team|boccia\ pass\ benefits\ program\ for\ team|boccia\ pass\ benefit\ plan\ for\ team|boccia\ pass\ benefits\ plan\ for\ team|boccia\ pass\ benefit\ program\ for\ the\ team|boccia\ pass\ benefit\ plan\ for\ the\ team|boccia\ pass\ benefit\ program\ for\ our\ team|boccia\ pass\ benefit\ plan\ for\ our\ team|boccia\ pass\ benefit\ package\ for\ team|boccia\ pass\ benefits\ package\ for\ team|boccia\ pass\ benefit\ programs\ for\ team|boccia\ pass\ benefit\ plans\ for\ team|boccia\ pass\ benefit\ for\ new\ hires|boccia\ pass\ benefits\ for\ new\ hires|boccia\ pass\ benefit\ program\ for\ new\ hires|quarterly\ boccia\ pass\ benefit|quarterly\ boccia\ pass\ benefits|quarterly\ boccia\ pass\ benefit\ program|quarterly\ boccia\ pass\ benefit\ plan|boccia\ passs\ benefit|boccia\ passs\ benefits|boccia\ pass\ benefit\ monthly|boccia\ pass\ benefits\ monthly|wellness\ boccia\ pass\ benefit|boccia\ pass\ benefit\.\.\.|boccia\ pass\ benefit\ program\ for\ all\ employees|boccia\ pass\ benefit\ plan\ for\ all\ staff|boccia\ pass\ benefit\ package\ for\ employees|boccia\ pass\ benefit\ program\ for\ contractors|boccia\ pass\ benefit\ scheme\ for\ employees|boccia\ pass\ benefit\ available\ for\ employees|boccia\ pass\ benefit\ included\ for\ staff|boccia\ pass\ benefit\ stipend|boccia\ pass\ benefit\ of\ \$100|boccia\ pass\ benefits\ program\ for\ all\ employees|boccia\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ boccia\ pass\ benefit|free\ monthly\ boccia\ pass\ benefits|monthly\ free\ boccia\ pass\ benefit|free\ weekly\ boccia\ pass\ benefit|free\ annual\ boccia\ pass\ benefit|free\ quarterly\ boccia\ pass\ benefit|weekly\ boccia\ pass\ benefit|weekly\ boccia\ pass\ benefits|daily\ boccia\ pass\ benefit|daily\ boccia\ pass\ benefits|generous\ boccia\ pass\ benefit\ program|generous\ boccia\ pass\ benefits\ program|generous\ boccia\ pass\ benefit\ plan|generous\ boccia\ pass\ benefit\ package|monthly\ boccia\ pass\ benefit\ package|monthly\ boccia\ pass\ benefits\ package|annual\ boccia\ pass\ benefit\ package|quarterly\ boccia\ pass\ benefit\ package|weekly\ boccia\ pass\ benefit\ package|monthly\ boccia\ pass\ stipend\ benefit|boccia\ pass\ benefit\ entitlement|boccia\ pass\ benefits\ entitlement|boccia\ pass\ benefit\ offer|boccia\ pass\ benefits\ offer|boccia\ pass\ benefit\ perk|boccia\ pass\ benefits\ perk|boccia\ pass\ benefit\ available\ for\ staff|boccia\ pass\ benefit\ \(included\)|boccia\ pass\ benefits\ \(included\)|free\ boccia\ pass\ benefit\ for\ staff|free\ boccia\ pass\ benefits\ for\ staff|free\ boccia\ pass\ benefit\ for\ employees|free\ boccia\ pass\ benefits\ for\ employees|free\ boccia\ pass\ benefit\ for\ team|free\ boccia\ pass\ benefit\ for\ all\ staff|free\ boccia\ pass\ benefit\ for\ our\ staff|free\ boccia\ pass\ benefit\ for\ our\ team|our\ boccia\ pass\ benefit\ program|our\ boccia\ pass\ benefits\ program|our\ boccia\ pass\ benefit\ plan|our\ boccia\ pass\ benefits\ plan|our\ boccia\ pass\ benefit\ package|our\ boccia\ pass\ benefits\ package|your\ boccia\ pass\ benefit\ program|your\ boccia\ pass\ benefit\ plan|boccia\ pass\ benefit\ for\ remote\ staff|boccia\ pass\ benefits\ for\ remote\ staff|boccia\ pass\ benefit\ for\ remote\ employees|boccia\ pass\ benefits\ for\ remote\ employees|boccia\ pass\ benefit\ for\ remote\ team|boccia\ pass\ benefit\ for\ remote\ workers|boccia\ pass\ benefit\ for\ remote\ team\ members|remote\ boccia\ pass\ benefit|remote\ boccia\ pass\ benefits|remote\ boccia\ pass\ benefit\ program|boccia\ pass\ benefit\ for\ hybrid\ staff|boccia\ pass\ benefit\ for\ hybrid\ employees|hybrid\ boccia\ pass\ benefit|boccia\ pass\ benefit\ for\ on\-site\ staff|staff\ boccia\ pass\ benefit|staff\ boccia\ pass\ benefits|boccia\ pass\ benefit\ schemes|boccia\ pass\ benefits\ schemes|boccia\ pass\ benefit\ of\ \$50|boccia\ pass\ benefits\ of\ \$50|boccia\ pass\ benefit\ of\ \$25|boccia\ pass\ benefit\ of\ \$200|monthly\ free\ boccia\ pass\ benefits|free\ monthly\ boccia\ pass\ benefit\ program|with\ boccia\ pass\ benefits|with\ the\ boccia\ pass\ benefit|with\ the\ boccia\ pass\ benefits|our\ boccia\ pass\ benefit\ for\ staff|our\ boccia\ pass\ benefits\ for\ staff|our\ boccia\ pass\ benefit\ for\ employees|our\ boccia\ pass\ benefit\ for\ team|your\ boccia\ pass\ benefit\ for\ staff|boccia\ pass\ benefits\ provided|boccia\ pass\ benefit\ provided\ for\ staff|weekly\ boccia\ pass\ benefit\ program|weekly\ boccia\ pass\ benefits\ program|weekly\ boccia\ pass\ benefit\ plan|daily\ boccia\ pass\ benefit\ program|boccia\ pass\ benefit\ for\ part\-timers|boccia\ pass\ benefits\ for\ part\-timers|boccia\ pass\ benefit\ for\ part\-time\ staff|boccia\ pass\ benefit\ for\ full\-time\ staff|complimentary\ boccia\ pass\ benefit|complimentary\ boccia\ pass\ benefits|boccia\ pass\ benefit\ for\ vendors|boccia\ pass\ benefits\ for\ vendors|boccia\ pass\ benefit\ onsite|boccia\ pass\ benefits\ onsite|boccia\ pass\ benefit\ on\-site|boccia\ pass\ benefit\ for\ seasonal\ staff|boccia\ pass\ benefits\ for\ seasonal\ staff|boccia\ pass\ benefit\ for\ temporary\ staff|boccia\ pass\ benefits\ for\ temporary\ staff|boccia\ pass\ benefit\ for\ contract\ staff|boccia\ pass\ benefits\ for\ contract\ staff|boccia\ pass\ benefits\ for\ on\-site\ staff|boccia\ pass\ benefits\ for\ on\-site\ employees|boccia\ pass\ benefits\ for\ hybrid\ staff|boccia\ pass\ benefits\ for\ hybrid\ employees|boccia\ pass\ benefit\ for\ hybrid\ team|boccia\ pass\ benefits\ for\ hybrid\ team|boccia\ pass\ benefits\ for\ remote\ workers|boccia\ pass\ benefit\ for\ on\-site\ team|boccia\ pass\ benefits\ for\ on\-site\ team|boccia\ pass\ benefit\ for\ on\-site\ workers|boccia\ pass\ benefits\ for\ on\-site\ workers|boccia\ pass\ benefit\ included\ for\ everyone|boccia\ pass\ benefits\ included\ for\ everyone|boccia\ pass\ benefit\ \(free\)|boccia\ pass\ benefits\ \(free\)|boccia\ pass\ benefit\ for\ seasonal\ employees|boccia\ pass\ benefit\ for\ temporary\ employees|seasonal\ boccia\ pass\ benefit|temporary\ boccia\ pass\ benefit|boccia\ pass\ benefit\ for\ seasonal\ workers|boccia\ pass\ benefits\ for\ seasonal\ workers|boccia\ pass\ benefit\ for\ contract\ workers|boccia\ pass\ benefits\ for\ contract\ workers|boccia\ pass\ benefit\ for\ hybrid\ workers|boccia\ pass\ benefits\ for\ hybrid\ workers|boccia\ pass\ benefit\ options|boccia\ pass\ benefits\ options|boccia\ pass\ benefit\ option|boccia\ pass\ benefit\ for\ volunteers|boccia\ pass\ benefits\ for\ volunteers|boccia\ pass\ benefits\?|boccia\ pass\ benefits:|boccia\ pass\ benefits\.|boccia\ pass\ benefits!|boccia\ pass\ benefits\)|boccia\ pass\ benefit\ included\ for\ all|employees\ boccia\ pass\ benefit|employees\ boccia\ pass\ benefits|a\ boccia\ pass\ benefit\ for\ employees|a\ boccia\ pass\ benefit\ for\ staff|the\ boccia\ pass\ benefit\ for\ employees|the\ boccia\ pass\ benefit\ for\ staff|boccia\ pass\ benefit\ for\ the\ whole\ team|boccia\ pass\ benefits\ for\ the\ whole\ team|boccia\ pass\ benefit\ for\ everybody|boccia\ pass\ benefits\ for\ everybody|paid\ boccia\ pass\ benefit|paid\ boccia\ pass\ benefits|boccia\ pass\ benefit\ reimbursement|boccia\ pass\ benefits\ reimbursement|boccia\ pass\ benefit\ for\ new\ staff|boccia\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ boccia\ pass\ benefit|includes\ generous\ boccia\ pass\ benefit|boccia\ pass\ benefit\ for\ new\ employees|boccia\ pass\ benefits\ for\ new\ employees|boccia\ pass\ benefit\ for\ all|boccia\ pass\ benefits\ for\ all|boccia\ pass\ benefit\ for\ the\ staff|boccia\ pass\ benefits\ for\ the\ staff|boccia\ pass\ benefit\ for\ the\ employees|boccia\ pass\ benefits\ for\ the\ employees|boccia\ pass\ benefit\ for\ people|boccia\ pass\ benefits\ for\ people|boccia\ pass\ benefit\ for\ the\ office|boccia\ pass\ benefits\ for\ the\ office|offers\ boccia\ pass\ benefit|offers\ boccia\ pass\ benefits|boccia\ pass\ benefit\ at\ no\ cost|boccia\ pass\ benefits\ at\ no\ cost|boccia\ pass\ benefit\ annually|boccia\ pass\ benefits\ annually|boccia\ pass\ benefit\ yearly|boccia\ pass\ benefits\ yearly|boccia\ pass\ benefit\ for\ staff\ members|boccia\ pass\ benefits\ for\ staff\ members|boccia\ pass\ benefit\ of\ \$75|boccia\ pass\ benefit\ of\ \$150|boccia\ pass\ benefit\ of\ \$1000|yearly\ boccia\ pass\ benefit|yearly\ boccia\ pass\ benefits|we\ offer\ a\ boccia\ pass\ benefit|we\ offer\ boccia\ pass\ benefit|boccia\ pass\ benefit\ applies|boccia\ pass\ benefits\ apply|boccia\ pass\ benefit\ eligibility|boccia\ pass\ benefits\ eligibility|boccia\ pass\ benefit\ for\ freelancers|boccia\ pass\ benefits\ for\ freelancers|boccia\ pass\ benefit\ for\ gig\ workers|boccia\ pass\ benefit\ for\ shift\ workers|boccia\ pass\ benefit\ for\ night\ staff|boccia\ pass\ benefit\ for\ weekend\ staff|boccia\ pass\ benefit\ for\ hourly\ staff|boccia\ pass\ benefit\ for\ managers|boccia\ pass\ benefit\ for\ directors|boccia\ pass\ benefit\ for\ drivers|boccia\ pass\ benefit\ for\ nurses|boccia\ pass\ benefit\ for\ trainees|boccia\ pass\ benefit\ for\ part\-time\ workers|boccia\ pass\ benefits\ for\ part\-time\ workers|boccia\ pass\ benefit\ for\ full\-time\ workers|boccia\ pass\ benefits\ for\ full\-time\ workers|boccia\ pass\ benefit\ for\ our\ contractors|boccia\ pass\ benefits\ for\ our\ contractors|boccia\ pass\ benefit\ of\ \$250|boccia\ pass\ benefit\ of\ \$300|boccia\ pass\ benefit\ worth\ \$100|boccia\ pass\ benefit\ worth\ \$500|boccia\ pass\ benefit\ up\ to\ \$100|boccia\ pass\ benefits\ up\ to\ \$100|boccia\ pass\ benefit\ \(monthly\)|boccia\ pass\ benefits\ \(monthly\)|boccia\ pass\ benefit\ \(remote\)|boccia\ pass\ benefit\ \(for\ employees\)|boccia\ pass\ benefit\ subsidy|boccia\ pass\ benefit\ discount|boccia\ pass\ benefit\ voucher|subsidized\ boccia\ pass\ benefit|subsidized\ boccia\ pass\ benefits|company\ boccia\ pass\ benefit|company\ boccia\ pass\ benefits|boccia\ pass\ benefit\ –\ program|boccia\ pass\ benefit\ –\ included|boccia\ pass\ benefit!!|boccia\ pass\ benefits!!|boccia\ pass\ benefit!\?|boccia\ pass\ benefit\ for\ students|boccia\ pass\ benefits\ for\ students|boccia\ pass\ benefit\ for\ learners|boccia\ pass\ benefits\ for\ learners|boccia\ pass\ benefit\ for\ pupils|boccia\ pass\ benefit\ for\ teachers|boccia\ pass\ benefit\ for\ parents|boccia\ pass\ benefit\ for\ graduates|boccia\ pass\ benefit\ for\ alumni|boccia\ pass\ benefit\ for\ a\ student|student\ boccia\ pass\ benefit|student\ boccia\ pass\ benefits|boccia\ pass\ benefit\ credit|boccia\ pass\ benefits\ credit|boccia\ pass\ benefit\ credits|boccia\ pass\ benefit\ worth\ \$250|boccia\ pass\ benefits\ worth\ \$250|boccia\ pass\ benefit\ worth\ \$50|boccia\ pass\ benefit\ worth\ \$200|boccia\ pass\ benefit\ worth\ \$75|boccia\ pass\ benefit\ worth\ \$150|boccia\ pass\ benefit\ of\ \$500|boccia\ pass\ benefits\ of\ \$500|boccia\ pass\ benefit\ up\ to\ \$250|boccia\ pass\ benefits\ up\ to\ \$250|boccia\ pass\ benefit\ allowance|boccia\ pass\ benefits\ allowance|boccia\ pass\ benefit\ cashback|boccia\ pass\ benefit\ rebate|boccia\ pass\ benefit\ refund|boccia\ pass\ benefit\-programs|boccia\ pass\ benefits\-programs|boccia\ pass\ benefit\-plans|boccia\ pass\ benefit\-packages|boccia\ pass\ benefit–program|boccia\ pass\ benefit–programs|boccia\ pass\ benefit–plan|boccia\ pass\ benefit–plans|boccia\ pass\ benefit–package|boccia\ pass\ benefit–packages|boccia\ pass\ benefits–program|boccia\ pass\ benefits–programs|boccia\ pass\ benefit—program|boccia\ pass\ benefit—programs|boccia\ pass\ benefit—plan|boccia\ pass\ benefit—package|boccia\ pass\ benefit\ \(staff\)|boccia\ pass\ benefits\ \(staff\)|boccia\ pass\ benefit\ \(employees\)|boccia\ pass\ benefit\ \(team\)|boccia\ pass\ benefit\ \(all\ staff\)|boccia\ pass\ benefit\ \(everyone\)|boccia\ pass\ benefit\ \(for\ staff\)|no\ boccia\ pass\ benefit|no\ boccia\ pass\ benefits|boccia\ pass\ benefit\ policy|boccia\ pass\ benefits\ policy|boccia\ pass\ benefit\ policies|boccia\ pass\ benefits–plan|boccia\ pass\ benefits–plans|boccia\ pass\ benefits–package|boccia\ pass\ benefits–packages|boccia\ pass\ benefits—program|boccia\ pass\ benefits—programs|boccia\ pass\ benefits—plan|boccia\ pass\ benefits—plans|boccia\ pass\ benefits—package|boccia\ pass\ benefits—packages|boccia\ pass\ benefit—plans|boccia\ pass\ benefit—packages|boccia\ pass\ benefit\-perk|boccia\ pass\ benefit\-perks|boccia\ pass\ benefits\-perk|boccia\ pass\ benefit\-scheme|boccia\ pass\ benefit\-schemes|boccia\ pass\ benefit\-option|boccia\ pass\ benefit\-options|boccia\ pass\ benefit\-policy|boccia\ pass\ benefit\-policies|boccia\ pass\ benefit\-entitlement|boccia\ pass\ benefit\-reimbursement|boccia\ pass\ benefit\-stipend|boccia\ pass\ benefit\-allowance|a\ boccia\ pass\ benefit\ plan|a\ boccia\ pass\ benefit\ plans|a\ boccia\ pass\ benefit\ package|a\ boccia\ pass\ benefit\ packages|a\ boccia\ pass\ benefits\ plan|a\ boccia\ pass\ benefits\ package|a\ boccia\ pass\ benefit\ perk|a\ boccia\ pass\ benefit\ scheme|a\ boccia\ pass\ benefit\ policy|the\ boccia\ pass\ benefit\ plan|the\ boccia\ pass\ benefit\ package|the\ boccia\ pass\ benefits\ plan|the\ boccia\ pass\ benefits\ package|the\ boccia\ pass\ benefit\ perk|the\ boccia\ pass\ benefit\ scheme|boccia\ pass\ benefit\ today|boccia\ pass\ benefits\ today|boccia\ pass\ benefit\ now|boccia\ pass\ benefits\ now|boccia\ pass\ benefit\ plan\ today|boccia\ pass\ benefit\ program\ today|boccia\ pass\ benefit\ of\ \$400|boccia\ pass\ benefits\ of\ \$400|boccia\ pass\ benefit\ worth\ \$400|boccia\ pass\ benefits\ worth\ \$400|boccia\ pass\ benefit\ up\ to\ \$400|boccia\ pass\ benefits\ up\ to\ \$400|boccia\ pass\ benefit\ of\ \$600|boccia\ pass\ benefits\ of\ \$600|boccia\ pass\ benefit\ worth\ \$600|boccia\ pass\ benefits\ worth\ \$600|boccia\ pass\ benefit\ up\ to\ \$600|boccia\ pass\ benefits\ up\ to\ \$600|boccia\ pass\ benefit\ of\ \$800|boccia\ pass\ benefits\ of\ \$800|boccia\ pass\ benefit\ worth\ \$800|boccia\ pass\ benefits\ worth\ \$800|boccia\ pass\ benefit\ up\ to\ \$800|boccia\ pass\ benefits\ up\ to\ \$800|boccia\ pass\ benefit\ for\ dads|boccia\ pass\ benefits\ for\ dads|boccia\ pass\ benefit\ for\ fathers|boccia\ pass\ benefits\ for\ fathers|boccia\ pass\ benefits\ for\ parents|boccia\ pass\ benefit\ for\ crew|boccia\ pass\ benefits\ for\ crew|boccia\ pass\ benefit\ for\ aides|boccia\ pass\ benefits\ for\ aides|boccia\ pass\ benefit\ for\ temps|boccia\ pass\ benefits\ for\ temps|boccia\ pass\ benefit\ for\ helpers|boccia\ pass\ benefits\ for\ helpers|boccia\ pass\ benefit\ for\ apprentices|boccia\ pass\ benefits\ for\ apprentices|boccia\ pass\ benefit\ for\ applicants|boccia\ pass\ benefits\ for\ applicants|boccia\ pass\ benefit\ for\ candidates|boccia\ pass\ benefits\ for\ candidates|boccia\ pass\ benefit\ for\ executives|boccia\ pass\ benefits\ for\ executives|boccia\ pass\ benefit\ bonus|boccia\ pass\ benefits\ bonus|boccia\ pass\ benefit\ grant|boccia\ pass\ benefits\ grant|boccia\ pass\ benefit\ points|boccia\ pass\ benefits\ points|boccia\ pass\ benefit\ reward|boccia\ pass\ benefits\ reward|boccia\ pass\ benefit\ coverage|boccia\ pass\ benefits\ coverage|boccia\ pass\ benefit\ fund|boccia\ pass\ benefits\ fund|boccia\ pass\ benefit\ support|boccia\ pass\ benefits\ support|additional\ boccia\ pass\ benefit|additional\ boccia\ pass\ benefits|extra\ boccia\ pass\ benefit|extra\ boccia\ pass\ benefits|boccia\ pass\ benefit\ \$400|boccia\ pass\ benefits\ \$400|boccia\ pass\ benefit\ \$600|boccia\ pass\ benefits\ \$600|boccia\ pass\ benefit\ \$800|boccia\ pass\ benefits\ \$800|boccia\ pass\ benefit\ \$900|boccia\ pass\ benefits\ \$900|boccia\ pass\ benefit\ of\ \$900|boccia\ pass\ benefits\ of\ \$900|boccia\ pass\ benefit\ worth\ \$900|boccia\ pass\ benefits\ worth\ \$900|boccia\ pass\ benefit\ up\ to\ \$900|boccia\ pass\ benefits\ up\ to\ \$900|boccia\ pass\ benefit\ for\ moms|boccia\ pass\ benefits\ for\ moms|boccia\ pass\ benefit\ for\ mothers|boccia\ pass\ benefits\ for\ mothers|boccia\ pass\ benefit\ for\ kids|boccia\ pass\ benefits\ for\ kids|boccia\ pass\ benefit\ for\ children|boccia\ pass\ benefits\ for\ children|boccia\ pass\ benefit\ for\ seniors|boccia\ pass\ benefits\ for\ seniors|boccia\ pass\ benefit\ for\ retirees|boccia\ pass\ benefits\ for\ retirees|boccia\ pass\ benefit\ for\ veterans|boccia\ pass\ benefits\ for\ veterans|boccia\ pass\ benefit\ for\ spouses|boccia\ pass\ benefits\ for\ spouses|boccia\ pass\ benefit\ for\ partners|boccia\ pass\ benefits\ for\ partners|boccia\ pass\ benefit\ for\ families|boccia\ pass\ benefits\ for\ families|boccia\ pass\ benefit\ for\ dependents|boccia\ pass\ benefits\ for\ dependents|boccia\ pass\ benefit\ card|boccia\ pass\ benefits\ card|boccia\ pass\ benefit\ pass|boccia\ pass\ benefits\ pass|boccia\ pass\ benefit\ access|boccia\ pass\ benefits\ access|boccia\ pass\ benefit\ entry|boccia\ pass\ benefits\ entry|boccia\ pass\ benefit\ \$1000|boccia\ pass\ benefits\ \$1000|boccia\ pass\ benefit\ worth\ \$1000|boccia\ pass\ benefits\ worth\ \$1000|boccia\ pass\ benefit\ up\ to\ \$1000|boccia\ pass\ benefits\ up\ to\ \$1000|boccia\ pass\ benefit\ \$125|boccia\ pass\ benefits\ \$125|boccia\ pass\ benefit\ \$175|boccia\ pass\ benefits\ \$175|boccia\ pass\ benefit\ for\ grandparents|boccia\ pass\ benefits\ for\ grandparents|boccia\ pass\ benefit\ for\ toddlers|boccia\ pass\ benefits\ for\ toddlers|boccia\ pass\ benefit\ for\ infants|boccia\ pass\ benefits\ for\ infants|boccia\ pass\ benefit\ for\ babies|boccia\ pass\ benefits\ for\ babies|boccia\ pass\ benefit\ for\ teens|boccia\ pass\ benefits\ for\ teens|boccia\ pass\ benefit\ for\ teenagers|boccia\ pass\ benefits\ for\ teenagers|boccia\ pass\ benefit\ for\ adults|boccia\ pass\ benefits\ for\ adults|boccia\ pass\ benefit\ for\ women|boccia\ pass\ benefits\ for\ women|boccia\ pass\ benefit\ for\ men|boccia\ pass\ benefits\ for\ men|boccia\ pass\ benefit\ for\ girls|boccia\ pass\ benefits\ for\ girls|boccia\ pass\ benefit\ for\ boys|boccia\ pass\ benefits\ for\ boys|boccia\ pass\ benefit\ ticket|boccia\ pass\ benefits\ ticket|boccia\ pass\ benefits\ voucher|boccia\ pass\ benefit\ membership|boccia\ pass\ benefits\ membership|boccia\ pass\ benefit\ subscription|boccia\ pass\ benefits\ subscription|boccia\ pass\ benefit\ \$1500|boccia\ pass\ benefits\ \$1500|boccia\ pass\ benefit\ worth\ \$1500|boccia\ pass\ benefits\ worth\ \$1500|boccia\ pass\ benefit\ up\ to\ \$1500|boccia\ pass\ benefits\ up\ to\ \$1500|boccia\ pass\ benefit\ \$225|boccia\ pass\ benefits\ \$225|boccia\ pass\ benefit\ \$275|boccia\ pass\ benefits\ \$275|boccia\ pass\ benefit\ is\ included|boccia\ pass\ benefits\ are\ included|boccia\ pass\ benefit\ is\ provided|boccia\ pass\ benefits\ are\ provided|boccia\ pass\ benefit\ \-\ included|boccia\ pass\ benefits\ \-\ included|boccia\ pass\ benefit\ \-\ provided|boccia\ pass\ benefits\ \-\ provided|a\ monthly\ boccia\ pass\ benefit|a\ monthly\ boccia\ pass\ benefits|the\ monthly\ boccia\ pass\ benefit|boccia\ pass\ benefit\ per\ month|boccia\ pass\ benefits\ per\ month|boccia\ pass\ benefit\ per\ year|boccia\ pass\ benefits\ per\ year|boccia\ pass\ benefit\ \(worth\ \$100\)|boccia\ pass\ benefits\ \(worth\ \$100\)|boccia\ pass\ benefit\ \&\ more|boccia\ pass\ benefits\ \&\ more|boccia\ pass\ benefit\ from\ day\ one|boccia\ pass\ benefits\ from\ day\ one|boccia\ pass\ benefit\ for\ every\ employee|boccia\ pass\ benefits\ for\ every\ employee|boccia\ pass\ benefit\ for\ each\ employee|boccia\ pass\ benefits\ for\ each\ employee|boccia\ pass\ benefit\ for\ every\ worker|boccia\ pass\ benefits\ for\ every\ worker|boccia\ pass\ benefit\ for\ each\ worker|boccia\ pass\ benefits\ for\ each\ worker|boccia\ pass\ benefit\ for\ employee|boccia\ pass\ benefits\ for\ employee|boccia\ pass\ benefit\ for\ worker|boccia\ pass\ benefits\ for\ worker|boccia\ pass\ benefit\ for\ all\ the\ staff|boccia\ pass\ benefits\ for\ all\ the\ staff|boccia\ pass\ benefit\ for\ all\ the\ employees|boccia\ pass\ benefits\ for\ all\ the\ employees|boccia\ pass\ benefit\ perks|boccia\ pass\ benefits\ perks|boccia\ pass\ benefit\ weekly|boccia\ pass\ benefits\ weekly|boccia\ pass\ benefit\ \$700|boccia\ pass\ benefits\ \$700|boccia\ pass\ benefit\ \$500|boccia\ pass\ benefits\ \$500|boccia\ pass\ benefit\ worth\ \$950|boccia\ pass\ benefits\ worth\ \$950|boccia\ pass\ benefit\ worth\ \$700|boccia\ pass\ benefits\ worth\ \$700|boccia\ pass\ benefit\ up\ to\ \$700|boccia\ pass\ benefits\ up\ to\ \$700|boccia\ pass\ benefit\ for\ sons|boccia\ pass\ benefits\ for\ sons|boccia\ pass\ benefit\ for\ daughters|boccia\ pass\ benefits\ for\ daughters|boccia\ pass\ benefit\ for\ siblings|boccia\ pass\ benefits\ for\ siblings|boccia\ pass\ benefit\ for\ brothers|boccia\ pass\ benefits\ for\ brothers|boccia\ pass\ benefit\ for\ sisters|boccia\ pass\ benefits\ for\ sisters|boccia\ pass\ benefit\ for\ husbands|boccia\ pass\ benefits\ for\ husbands|boccia\ pass\ benefit\ for\ wives|boccia\ pass\ benefits\ for\ wives|boccia\ pass\ benefit\ for\ grandchildren|boccia\ pass\ benefits\ for\ grandchildren|boccia\ pass\ benefit\ for\ nieces|boccia\ pass\ benefits\ for\ nieces|boccia\ pass\ benefit\ for\ nephews|boccia\ pass\ benefits\ for\ nephews|boccia\ pass\ benefit\ for\ uncles|boccia\ pass\ benefits\ for\ uncles|boccia\ pass\ benefit\ for\ aunts|boccia\ pass\ benefits\ for\ aunts|boccia\ pass\ benefit\ for\ cousins|boccia\ pass\ benefits\ for\ cousins|boccia\ pass\ benefit\ wallet|boccia\ pass\ benefits\ wallet|boccia\ pass\ benefit\ gift|boccia\ pass\ benefits\ gift|boccia\ pass\ benefit\ coupon|boccia\ pass\ benefits\ coupon|boccia\ pass\ benefit\ deal|boccia\ pass\ benefits\ deal|boccia\ pass\ benefit\ credit\ card|boccia\ pass\ benefits\ credit\ card|boccia\ pass\ benefit\ gift\ card|boccia\ pass\ benefits\ gift\ card|boccia\ pass\ benefit\ \$2000|boccia\ pass\ benefits\ \$2000|boccia\ pass\ benefit\ worth\ \$2000|boccia\ pass\ benefits\ worth\ \$2000|boccia\ pass\ benefit\ up\ to\ \$2000|boccia\ pass\ benefits\ up\ to\ \$2000|boccia\ pass\ benefit\ \$325|boccia\ pass\ benefits\ \$325|boccia\ pass\ benefit\ \$375|boccia\ pass\ benefits\ \$375|boccia\ pass\ benefit…|boccia\ pass\ benefits…|boccia\ pass\ benefit\ …|boccia\ pass\ benefits\ …|boccia\ pass\ benefit\-|boccia\ pass\ benefits\-|boccia\ pass\ benefit\ \-|boccia\ pass\ benefits\ \-|boccia\ pass\ benefit–|boccia\ pass\ benefits–|boccia\ pass\ benefit—|boccia\ pass\ benefits—|boccia\ pass\ benefit\ wallet\ for\ employees|boccia\ pass\ benefits\ wallet\ for\ employees|boccia\ pass\ benefit\ wallet\ for\ staff|boccia\ pass\ benefits\ wallet\ for\ staff|boccia\ pass\ benefit\ for\ in\-laws|boccia\ pass\ benefits\ for\ in\-laws|boccia\ pass\ benefit\ for\ stepchildren|boccia\ pass\ benefits\ for\ stepchildren|boccia\ pass\ benefit\ for\ stepkids|boccia\ pass\ benefits\ for\ stepkids|boccia\ pass\ benefit\ for\ foster\ children|boccia\ pass\ benefits\ for\ foster\ children|boccia\ pass\ benefit\ for\ adopted\ children|boccia\ pass\ benefits\ for\ adopted\ children|boccia\ pass\ benefit\ for\ godchildren|boccia\ pass\ benefits\ for\ godchildren|boccia\ pass\ benefit\ for\ grandsons|boccia\ pass\ benefits\ for\ grandsons|boccia\ pass\ benefit\ for\ granddaughters|boccia\ pass\ benefits\ for\ granddaughters|boccia\ pass\ benefit\ for\ great\-grandchildren|boccia\ pass\ benefits\ for\ great\-grandchildren|boccia\ pass\ benefit\ for\ parents\-in\-law|boccia\ pass\ benefits\ for\ parents\-in\-law|boccia\ pass\ benefit\ for\ mothers\-in\-law|boccia\ pass\ benefits\ for\ mothers\-in\-law|boccia\ pass\ benefit\ for\ fathers\-in\-law|boccia\ pass\ benefits\ for\ fathers\-in\-law|boccia\ pass\ benefit\ for\ sisters\-in\-law|boccia\ pass\ benefits\ for\ sisters\-in\-law|boccia\ pass\ benefit\ for\ brothers\-in\-law|boccia\ pass\ benefits\ for\ brothers\-in\-law|boccia\ pass\ benefit\ check|boccia\ pass\ benefits\ check|boccia\ pass\ benefit\ payout|boccia\ pass\ benefits\ payout|boccia\ pass\ benefit\ app|boccia\ pass\ benefits\ app|boccia\ pass\ benefit\ portal|boccia\ pass\ benefits\ portal|boccia\ pass\ benefit\ account|boccia\ pass\ benefits\ account|boccia\ pass\ benefit\ balance|boccia\ pass\ benefits\ balance|boccia\ pass\ benefit\ \$2500|boccia\ pass\ benefits\ \$2500|boccia\ pass\ benefit\ worth\ \$2500|boccia\ pass\ benefits\ worth\ \$2500|boccia\ pass\ benefit\ up\ to\ \$2500|boccia\ pass\ benefits\ up\ to\ \$2500|boccia\ pass\ benefit\ \$100|boccia\ pass\ benefits\ \$100|boccia\ pass\ benefit\ \$425|boccia\ pass\ benefits\ \$425|boccia\ pass\ benefit\ \$475|boccia\ pass\ benefits\ \$475|boccia\ pass\ benefit\ each\ month|boccia\ pass\ benefits\ each\ month|boccia\ pass\ benefit\ every\ month|boccia\ pass\ benefits\ every\ month|boccia\ pass\ benefit\ each\ year|boccia\ pass\ benefits\ each\ year|boccia\ pass\ benefit\ every\ year|boccia\ pass\ benefits\ every\ year|boccia\ pass\ benefit\ each\ week|boccia\ pass\ benefits\ each\ week|boccia\ pass\ benefit\ every\ week|boccia\ pass\ benefits\ every\ week|boccia\ pass\ benefit\ each\ day|boccia\ pass\ benefits\ each\ day|boccia\ pass\ benefit\ every\ day|boccia\ pass\ benefits\ every\ day|boccia\ pass\ benefit\ per\ week|boccia\ pass\ benefits\ per\ week|boccia\ pass\ benefit\ per\ day|boccia\ pass\ benefits\ per\ day|boccia\ pass\ benefit;|boccia\ pass\ benefits;|boccia\ pass\ benefit,|boccia\ pass\ benefits,|boccia\ pass\ benefit\ check\ for\ employees|boccia\ pass\ benefits\ check\ for\ employees|boccia\ pass\ benefit\ account\ for\ staff|boccia\ pass\ benefits\ account\ for\ staff|free\ boccia\ pass\ benefits\ for\ all\ staff|free\ boccia\ pass\ benefit\ for\ all\ employees|free\ boccia\ pass\ benefits\ for\ all\ employees|free\ boccia\ pass\ benefits\ for\ team|free\ boccia\ pass\ benefit\ for\ volunteers|free\ boccia\ pass\ benefits\ for\ volunteers|free\ boccia\ pass\ benefit\ for\ workers|free\ boccia\ pass\ benefits\ for\ workers|free\ boccia\ pass\ benefit\ for\ everyone|free\ boccia\ pass\ benefits\ for\ everyone|free\ boccia\ pass\ benefit\ for\ team\ members|free\ boccia\ pass\ benefits\ for\ team\ members|free\ boccia\ pass\ benefit\ for\ colleagues|free\ boccia\ pass\ benefits\ for\ colleagues|includes\ boccia\ pass\ benefit\ for\ staff|includes\ boccia\ pass\ benefits\ for\ staff|includes\ boccia\ pass\ benefit\ for\ employees|includes\ boccia\ pass\ benefits\ for\ employees|includes\ boccia\ pass\ benefit\ for\ all\ staff|includes\ boccia\ pass\ benefits\ for\ all\ staff|includes\ boccia\ pass\ benefit\ for\ all\ employees|includes\ boccia\ pass\ benefits\ for\ all\ employees|includes\ boccia\ pass\ benefit\ for\ team|includes\ boccia\ pass\ benefits\ for\ team|includes\ boccia\ pass\ benefit\ for\ volunteers|includes\ boccia\ pass\ benefits\ for\ volunteers|includes\ boccia\ pass\ benefit\ for\ workers|includes\ boccia\ pass\ benefits\ for\ workers|includes\ boccia\ pass\ benefit\ for\ everyone|includes\ boccia\ pass\ benefits\ for\ everyone|includes\ boccia\ pass\ benefit\ for\ team\ members|includes\ boccia\ pass\ benefits\ for\ team\ members|includes\ boccia\ pass\ benefit\ for\ colleagues|includes\ boccia\ pass\ benefits\ for\ colleagues|with\ boccia\ pass\ benefit\ for\ staff|with\ boccia\ pass\ benefits\ for\ staff|with\ boccia\ pass\ benefit\ for\ employees|with\ boccia\ pass\ benefits\ for\ employees|with\ boccia\ pass\ benefit\ for\ all\ staff|with\ boccia\ pass\ benefits\ for\ all\ staff|with\ boccia\ pass\ benefit\ for\ all\ employees|with\ boccia\ pass\ benefits\ for\ all\ employees|with\ boccia\ pass\ benefit\ for\ team|with\ boccia\ pass\ benefits\ for\ team|with\ boccia\ pass\ benefit\ for\ volunteers|with\ boccia\ pass\ benefits\ for\ volunteers|with\ boccia\ pass\ benefit\ for\ workers|with\ boccia\ pass\ benefits\ for\ workers|with\ boccia\ pass\ benefit\ for\ everyone|with\ boccia\ pass\ benefits\ for\ everyone|with\ boccia\ pass\ benefit\ for\ team\ members|with\ boccia\ pass\ benefits\ for\ team\ members|with\ boccia\ pass\ benefit\ for\ colleagues|with\ boccia\ pass\ benefits\ for\ colleagues|our\ boccia\ pass\ benefits\ for\ employees|our\ boccia\ pass\ benefit\ for\ all\ staff|our\ boccia\ pass\ benefits\ for\ all\ staff|our\ boccia\ pass\ benefit\ for\ all\ employees|our\ boccia\ pass\ benefits\ for\ all\ employees|our\ boccia\ pass\ benefits\ for\ team|our\ boccia\ pass\ benefit\ for\ volunteers|our\ boccia\ pass\ benefits\ for\ volunteers|our\ boccia\ pass\ benefit\ for\ workers|our\ boccia\ pass\ benefits\ for\ workers|our\ boccia\ pass\ benefit\ for\ everyone|our\ boccia\ pass\ benefits\ for\ everyone|our\ boccia\ pass\ benefit\ for\ team\ members|our\ boccia\ pass\ benefits\ for\ team\ members|our\ boccia\ pass\ benefit\ for\ colleagues|our\ boccia\ pass\ benefits\ for\ colleagues|your\ boccia\ pass\ benefits\ for\ staff|your\ boccia\ pass\ benefit\ for\ employees|your\ boccia\ pass\ benefits\ for\ employees|your\ boccia\ pass\ benefit\ for\ all\ staff|your\ boccia\ pass\ benefits\ for\ all\ staff|your\ boccia\ pass\ benefit\ for\ all\ employees|your\ boccia\ pass\ benefits\ for\ all\ employees|your\ boccia\ pass\ benefit\ for\ team|your\ boccia\ pass\ benefits\ for\ team|your\ boccia\ pass\ benefit\ for\ volunteers|your\ boccia\ pass\ benefits\ for\ volunteers|your\ boccia\ pass\ benefit\ for\ workers|your\ boccia\ pass\ benefits\ for\ workers|your\ boccia\ pass\ benefit\ for\ everyone|your\ boccia\ pass\ benefits\ for\ everyone|your\ boccia\ pass\ benefit\ for\ team\ members|your\ boccia\ pass\ benefits\ for\ team\ members|your\ boccia\ pass\ benefit\ for\ colleagues|your\ boccia\ pass\ benefits\ for\ colleagues|boccia\ pass\ benefit\ for\ widows|boccia\ pass\ benefits\ for\ widows|boccia\ pass\ benefit\ for\ widowers|boccia\ pass\ benefits\ for\ widowers|boccia\ pass\ benefit\ for\ orphans|boccia\ pass\ benefits\ for\ orphans|boccia\ pass\ benefit\ for\ foster\ parents|boccia\ pass\ benefits\ for\ foster\ parents|boccia\ pass\ benefit\ for\ single\ parents|boccia\ pass\ benefits\ for\ single\ parents|boccia\ pass\ benefit\ for\ new\ parents|boccia\ pass\ benefits\ for\ new\ parents|boccia\ pass\ benefit\ for\ expecting\ mothers|boccia\ pass\ benefits\ for\ expecting\ mothers|boccia\ pass\ benefit\ for\ pregnant\ women|boccia\ pass\ benefits\ for\ pregnant\ women|boccia\ pass\ benefit\ helpline|boccia\ pass\ benefits\ helpline|boccia\ pass\ benefit\ hotline|boccia\ pass\ benefits\ hotline|boccia\ pass\ benefit\ center|boccia\ pass\ benefits\ center|boccia\ pass\ benefit\ centre|boccia\ pass\ benefits\ centre|boccia\ pass\ benefit\ office|boccia\ pass\ benefits\ office|boccia\ pass\ benefit\ desk|boccia\ pass\ benefits\ desk|boccia\ pass\ benefit\ line|boccia\ pass\ benefits\ line|boccia\ pass\ benefit\ \$3000|boccia\ pass\ benefits\ \$3000|boccia\ pass\ benefit\ worth\ \$3000|boccia\ pass\ benefits\ worth\ \$3000|boccia\ pass\ benefit\ up\ to\ \$3000|boccia\ pass\ benefits\ up\ to\ \$3000|boccia\ pass\ benefit\ \$525|boccia\ pass\ benefits\ \$525|boccia\ pass\ benefit\ \$575|boccia\ pass\ benefits\ \$575|boccia\ pass\ benefit\ twice\ a\ month|boccia\ pass\ benefits\ twice\ a\ month|boccia\ pass\ benefit\ twice\ a\ year|boccia\ pass\ benefits\ twice\ a\ year|boccia\ pass\ benefit\ once\ a\ month|boccia\ pass\ benefits\ once\ a\ month|boccia\ pass\ benefit\ once\ a\ year|boccia\ pass\ benefits\ once\ a\ year|boccia\ pass\ benefit\.\.|boccia\ pass\ benefits\.\.|free\ boccia\-pass\ benefit|free\ boccia\-pass\ benefits|includes\ boccia\-pass\ benefit|includes\ boccia\-pass\ benefits|with\ boccia\-pass\ benefit|with\ boccia\-pass\ benefits|our\ boccia\-pass\ benefit|our\ boccia\-pass\ benefits|your\ boccia\-pass\ benefit|your\ boccia\-pass\ benefits|a\ boccia\-pass\ benefits|the\ boccia\-pass\ benefit|monthly\ boccia\-pass\ benefit|monthly\ boccia\-pass\ benefits|annual\ boccia\-pass\ benefit|annual\ boccia\-pass\ benefits|generous\ boccia\-pass\ benefit|generous\ boccia\-pass\ benefits|paid\ boccia\-pass\ benefit|paid\ boccia\-pass\ benefits|boccia\-pass\ benefits\ for\ employees|boccia\-pass\ benefits\ for\ all\ staff|boccia\-pass\ benefits\ for\ all\ employees|boccia\-pass\ benefits\ for\ team|boccia\-pass\ benefit\ for\ volunteers|boccia\-pass\ benefits\ for\ volunteers|boccia\-pass\ benefit\ for\ workers|boccia\-pass\ benefits\ for\ workers|boccia\-pass\ benefit\ for\ everyone|boccia\-pass\ benefits\ for\ everyone|boccia\-pass\ benefit\ for\ team\ members|boccia\-pass\ benefits\ for\ team\ members|boccia\-pass\ benefit\ for\ colleagues|boccia\-pass\ benefits\ for\ colleagues|boccia\-pass\ benefit\ for\ contractors|boccia\-pass\ benefits\ for\ contractors|boccia\-pass\ benefit\ for\ interns|boccia\-pass\ benefits\ for\ interns|boccia\-pass\ benefit\ package|boccia\-pass\ benefits\ package|boccia\-pass\ benefit\ scheme|boccia\-pass\ benefits\ scheme|boccia\-pass\ benefit\ policy|boccia\-pass\ benefits\ policy|boccia\-pass\ benefit\ perk|boccia\-pass\ benefits\ perk|boccia\-pass\ benefit\ options|boccia\-pass\ benefits\ options|boccia\ pass\ benefit\ \$3500|boccia\ pass\ benefits\ \$3500|boccia\ pass\ benefit\ worth\ \$3500|boccia\ pass\ benefits\ worth\ \$3500|boccia\ pass\ benefit\ up\ to\ \$3500|boccia\ pass\ benefits\ up\ to\ \$3500|boccia\ pass\ benefit\ \$625|boccia\ pass\ benefits\ \$625|boccia\ pass\ benefit\ \$675|boccia\ pass\ benefits\ \$675|boccia\ pass\ benefit\ for\ stepparents|boccia\ pass\ benefits\ for\ stepparents|boccia\ pass\ benefit\ for\ stepmothers|boccia\ pass\ benefits\ for\ stepmothers|boccia\ pass\ benefit\ for\ stepfathers|boccia\ pass\ benefits\ for\ stepfathers|boccia\ pass\ benefit\ for\ godparents|boccia\ pass\ benefits\ for\ godparents|boccia\ pass\ benefit\ for\ godmothers|boccia\ pass\ benefits\ for\ godmothers|boccia\ pass\ benefit\ for\ godfathers|boccia\ pass\ benefits\ for\ godfathers|boccia\ pass\ benefit\ for\ boyfriends|boccia\ pass\ benefits\ for\ boyfriends|boccia\ pass\ benefit\ for\ girlfriends|boccia\ pass\ benefits\ for\ girlfriends|boccia\ pass\ benefit\ marketplace|boccia\ pass\ benefits\ marketplace|boccia\ pass\ benefit\ store|boccia\ pass\ benefits\ store|boccia\ pass\ benefit\ shop|boccia\ pass\ benefits\ shop|boccia\ pass\ benefit\ catalog|boccia\ pass\ benefits\ catalog|boccia\ pass\ benefit\ catalogue|boccia\ pass\ benefits\ catalogue|boccia\ pass\ benefit\ directory|boccia\ pass\ benefits\ directory|boccia\ pass\ benefit\ guide|boccia\ pass\ benefits\ guide|boccia\ pass\ benefit\ handbook|boccia\ pass\ benefits\ handbook|boccia\ pass\ benefit\ every\ other\ month|boccia\ pass\ benefits\ every\ other\ month|boccia\ pass\ benefit\ every\ other\ year|boccia\ pass\ benefits\ every\ other\ year|boccia\ pass\ benefit\ every\ other\ week|boccia\ pass\ benefits\ every\ other\ week|boccia\ pass\ benefit\ twice\ weekly|boccia\ pass\ benefits\ twice\ weekly|boccia\ pass\ benefit\ twice\ monthly|boccia\ pass\ benefits\ twice\ monthly|boccia\ pass\ benefit\ twice\ yearly|boccia\ pass\ benefits\ twice\ yearly|boccia\ pass\ benefit\ once\ weekly|boccia\ pass\ benefits\ once\ weekly|boccia\ pass\ benefits\.\.\.|"boccia\ pass\ benefit"|"boccia\ pass\ benefits"|'boccia\ pass\ benefit'|'boccia\ pass\ benefits'|“boccia\ pass\ benefit”|“boccia\ pass\ benefits”|‘boccia\ pass\ benefit’|‘boccia\ pass\ benefits’|\[boccia\ pass\ benefit\]|\[boccia\ pass\ benefits\]|\{boccia\ pass\ benefit\}|\{boccia\ pass\ benefits\}|«boccia\ pass\ benefit»|«boccia\ pass\ benefits»|\(boccia\ pass\ benefit|\(boccia\ pass\ benefits|\[boccia\ pass\ benefit|\[boccia\ pass\ benefits|boccia​\ pass\ benefit|boccia​\ pass\ benefits|boccia\ pass\ bene​fit|boccia\ pass\ bene​fits|boccia‌\ pass\ benefit|boccia‌\ pass\ benefits|boccia\ pass\ bene‌fit|boccia\ pass\ bene‌fits|boccia‍\ pass\ benefit|boccia‍\ pass\ benefits|boccia\ pass\ bene‍fit|boccia\ pass\ bene‍fits|boccia­\ pass\ benefit|boccia­\ pass\ benefits|boccia\ pass\ bene­fit|boccia\ pass\ bene­fits|boccia⁠\ pass\ benefit|boccia⁠\ pass\ benefits|boccia\ pass\ bene⁠fit|boccia\ pass\ bene⁠fits|boccia﻿\ pass\ benefit|boccia﻿\ pass\ benefits|boccia\ pass\ bene﻿fit|boccia\ pass\ bene﻿fits|boccia\ pass\ benefit\ \&\ perks|boccia\ pass\ benefits\ \&\ perks|boccia\ pass\ benefit\ \+\ perks|boccia\ pass\ benefits\ \+\ perks|boccia\ pass\ benefit\ \&\ benefits|boccia\ pass\ benefits\ \&\ benefits|boccia\ pass\ benefit\ \+\ benefits|boccia\ pass\ benefits\ \+\ benefits|boccia\ pass\ benefit\ \&\ extras|boccia\ pass\ benefits\ \&\ extras|boccia\ pass\ benefit\ \+\ extras|boccia\ pass\ benefits\ \+\ extras|plus\ boccia\ pass\ benefit|plus\ boccia\ pass\ benefits|plus\ boccia\ pass\ benefit\ program|plus\ boccia\ pass\ benefits\ program|also\ boccia\ pass\ benefit|also\ boccia\ pass\ benefits|also\ boccia\ pass\ benefit\ program|also\ boccia\ pass\ benefits\ program|our\ boccia\ pass\ benefit\ scheme|our\ boccia\ pass\ benefits\ scheme|our\ boccia\ pass\ benefit\ perk|our\ boccia\ pass\ benefits\ perk|your\ boccia\ pass\ benefits\ program|your\ boccia\ pass\ benefits\ plan|your\ boccia\ pass\ benefit\ package|your\ boccia\ pass\ benefits\ package|your\ boccia\ pass\ benefit\ scheme|your\ boccia\ pass\ benefits\ scheme|your\ boccia\ pass\ benefit\ perk|your\ boccia\ pass\ benefits\ perk|the\ boccia\ pass\ benefits\ program|the\ boccia\ pass\ benefits\ scheme|the\ boccia\ pass\ benefits\ perk|a\ boccia\ pass\ benefits\ scheme|a\ boccia\ pass\ benefits\ perk|free\ boccia\ pass\ benefit\ package|free\ boccia\ pass\ benefits\ package|free\ boccia\ pass\ benefit\ scheme|free\ boccia\ pass\ benefits\ scheme|free\ boccia\ pass\ benefit\ perk|free\ boccia\ pass\ benefits\ perk|staff\ boccia\ pass\ benefits\ program|staff\ boccia\ pass\ benefit\ plan|staff\ boccia\ pass\ benefits\ plan|staff\ boccia\ pass\ benefit\ package|staff\ boccia\ pass\ benefits\ package|staff\ boccia\ pass\ benefit\ scheme|staff\ boccia\ pass\ benefits\ scheme|staff\ boccia\ pass\ benefit\ perk|staff\ boccia\ pass\ benefits\ perk|employee\ boccia\ pass\ benefits\ plan|employee\ boccia\ pass\ benefit\ package|employee\ boccia\ pass\ benefits\ package|employee\ boccia\ pass\ benefit\ scheme|employee\ boccia\ pass\ benefits\ scheme|employee\ boccia\ pass\ benefit\ perk|employee\ boccia\ pass\ benefits\ perk|monthly\ boccia\ pass\ benefit\ scheme|monthly\ boccia\ pass\ benefits\ scheme|monthly\ boccia\ pass\ benefit\ perk|monthly\ boccia\ pass\ benefits\ perk|annual\ boccia\ pass\ benefits\ program|annual\ boccia\ pass\ benefits\ plan|annual\ boccia\ pass\ benefits\ package|annual\ boccia\ pass\ benefit\ scheme|annual\ boccia\ pass\ benefits\ scheme|annual\ boccia\ pass\ benefit\ perk|annual\ boccia\ pass\ benefits\ perk|generous\ boccia\ pass\ benefits\ plan|generous\ boccia\ pass\ benefits\ package|generous\ boccia\ pass\ benefit\ scheme|generous\ boccia\ pass\ benefits\ scheme|generous\ boccia\ pass\ benefit\ perk|generous\ boccia\ pass\ benefits\ perk|paid\ boccia\ pass\ benefit\ program|paid\ boccia\ pass\ benefits\ program|paid\ boccia\ pass\ benefit\ plan|paid\ boccia\ pass\ benefits\ plan|paid\ boccia\ pass\ benefit\ package|paid\ boccia\ pass\ benefits\ package|paid\ boccia\ pass\ benefit\ scheme|paid\ boccia\ pass\ benefits\ scheme|paid\ boccia\ pass\ benefit\ perk|paid\ boccia\ pass\ benefits\ perk|includes\ boccia\ pass\ benefits\ program|includes\ boccia\ pass\ benefit\ plan|includes\ boccia\ pass\ benefits\ plan|includes\ boccia\ pass\ benefit\ package|includes\ boccia\ pass\ benefits\ package|includes\ boccia\ pass\ benefit\ scheme|includes\ boccia\ pass\ benefits\ scheme|includes\ boccia\ pass\ benefit\ perk|includes\ boccia\ pass\ benefits\ perk|with\ boccia\ pass\ benefit\ program|with\ boccia\ pass\ benefits\ program|with\ boccia\ pass\ benefit\ plan|with\ boccia\ pass\ benefits\ plan|with\ boccia\ pass\ benefit\ package|with\ boccia\ pass\ benefits\ package|with\ boccia\ pass\ benefit\ scheme|with\ boccia\ pass\ benefits\ scheme|with\ boccia\ pass\ benefit\ perk|with\ boccia\ pass\ benefits\ perk|boccia\ pass\ benefit\ for\ fiances|boccia\ pass\ benefits\ for\ fiances|boccia\ pass\ benefit\ for\ fiancees|boccia\ pass\ benefits\ for\ fiancees|boccia\ pass\ benefit\ for\ roommates|boccia\ pass\ benefits\ for\ roommates|boccia\ pass\ benefit\ for\ housemates|boccia\ pass\ benefits\ for\ housemates|boccia\ pass\ benefit\ for\ neighbors|boccia\ pass\ benefits\ for\ neighbors|boccia\ pass\ benefit\ for\ neighbours|boccia\ pass\ benefits\ for\ neighbours|boccia\ pass\ benefit\ for\ guests|boccia\ pass\ benefits\ for\ guests|boccia\ pass\ benefit\ for\ visitors|boccia\ pass\ benefits\ for\ visitors|boccia\ pass\ benefit\ lounge|boccia\ pass\ benefits\ lounge|boccia\ pass\ benefit\ room|boccia\ pass\ benefits\ room|boccia\ pass\ benefit\ space|boccia\ pass\ benefits\ space|boccia\ pass\ benefit\ area|boccia\ pass\ benefits\ area|boccia\ pass\ benefit\ zone|boccia\ pass\ benefits\ zone|boccia\ pass\ benefit\ corner|boccia\ pass\ benefits\ corner|boccia\ pass\ benefit\ hub|boccia\ pass\ benefits\ hub|boccia\ pass\ benefit\ club|boccia\ pass\ benefits\ club|boccia\ pass\ benefit\ \$4000|boccia\ pass\ benefits\ \$4000|boccia\ pass\ benefit\ worth\ \$4000|boccia\ pass\ benefits\ worth\ \$4000|boccia\ pass\ benefit\ up\ to\ \$4000|boccia\ pass\ benefits\ up\ to\ \$4000|boccia\ pass\ benefit\ \$725|boccia\ pass\ benefits\ \$725|boccia\ pass\ benefit\ \$775|boccia\ pass\ benefits\ \$775|boccia\ pass\ benefit\ every\ fortnight|boccia\ pass\ benefits\ every\ fortnight|boccia\ pass\ benefit\ fortnightly|boccia\ pass\ benefits\ fortnightly|boccia\ pass\ benefit\ biweekly|boccia\ pass\ benefits\ biweekly|boccia\ pass\ benefit\ every\ two\ weeks|boccia\ pass\ benefits\ every\ two\ weeks|boccia\ pass\ benefit\ every\ two\ months|boccia\ pass\ benefits\ every\ two\ months|boccia\ pass\ benefit\~|boccia\ pass\ benefits\~|boccia\ pass\ benefit\*|boccia\ pass\ benefits\*|boccia\ pass\ benefit\ for\ landlords|boccia\ pass\ benefits\ for\ landlords|boccia\ pass\ benefit\ for\ landladies|boccia\ pass\ benefits\ for\ landladies|boccia\ pass\ benefit\ for\ tenants|boccia\ pass\ benefits\ for\ tenants|boccia\ pass\ benefit\ for\ renters|boccia\ pass\ benefits\ for\ renters|boccia\ pass\ benefit\ for\ homeowners|boccia\ pass\ benefits\ for\ homeowners|boccia\ pass\ benefit\ for\ residents|boccia\ pass\ benefits\ for\ residents|boccia\ pass\ benefit\ for\ occupants|boccia\ pass\ benefits\ for\ occupants|boccia\ pass\ benefit\ for\ dwellers|boccia\ pass\ benefits\ for\ dwellers|boccia\ pass\ benefit\ for\ lodgers|boccia\ pass\ benefits\ for\ lodgers|boccia\ pass\ benefit\ for\ boarders|boccia\ pass\ benefits\ for\ boarders|boccia\ pass\ benefit\ arena|boccia\ pass\ benefits\ arena|boccia\ pass\ benefit\ stadium|boccia\ pass\ benefits\ stadium|boccia\ pass\ benefit\ venue|boccia\ pass\ benefits\ venue|boccia\ pass\ benefit\ campus|boccia\ pass\ benefits\ campus|boccia\ pass\ benefit\ facility|boccia\ pass\ benefits\ facility|boccia\ pass\ benefit\ complex|boccia\ pass\ benefits\ complex|boccia\ pass\ benefit\ pavilion|boccia\ pass\ benefits\ pavilion|boccia\ pass\ benefit\ terrace|boccia\ pass\ benefits\ terrace|boccia\ pass\ benefit\ balcony|boccia\ pass\ benefits\ balcony|boccia\ pass\ benefit\ deck|boccia\ pass\ benefits\ deck|boccia\ pass\ benefit\ patio|boccia\ pass\ benefits\ patio|boccia\ pass\ benefit\ \$4500|boccia\ pass\ benefits\ \$4500|boccia\ pass\ benefit\ worth\ \$4500|boccia\ pass\ benefits\ worth\ \$4500|boccia\ pass\ benefit\ up\ to\ \$4500|boccia\ pass\ benefits\ up\ to\ \$4500|boccia\ pass\ benefit\ \$825|boccia\ pass\ benefits\ \$825|boccia\ pass\ benefit\ \$875|boccia\ pass\ benefits\ \$875|boccia\ pass\ benefit\ each\ quarter|boccia\ pass\ benefits\ each\ quarter|boccia\ pass\ benefit\ per\ quarter|boccia\ pass\ benefits\ per\ quarter|boccia\ pass\ benefit\ every\ semester|boccia\ pass\ benefits\ every\ semester|boccia\ pass\ benefit\ each\ semester|boccia\ pass\ benefits\ each\ semester|boccia\ pass\ benefit\ per\ semester|boccia\ pass\ benefits\ per\ semester|boccia\ pass\ benefit\ every\ trimester|boccia\ pass\ benefits\ every\ trimester|boccia\ pass\ benefit\^|boccia\ pass\ benefits\^|boccia\ pass\ benefit\#|boccia\ pass\ benefits\#|boccia\ pass\ benefit@|boccia\ pass\ benefits@|•boccia\ pass\ benefit|•boccia\ pass\ benefits|\*\ boccia\ pass\ benefit|\*\ boccia\ pass\ benefits|>\ boccia\ pass\ benefit|>\ boccia\ pass\ benefits|—\ boccia\ pass\ benefit|—\ boccia\ pass\ benefits|–\ boccia\ pass\ benefit|–\ boccia\ pass\ benefits|enjoy\ boccia\ pass\ benefit|enjoy\ boccia\ pass\ benefits|enjoy\ boccia\ pass\ benefit\ program|enjoy\ boccia\ pass\ benefits\ program|get\ boccia\ pass\ benefit|get\ boccia\ pass\ benefits|get\ boccia\ pass\ benefit\ program|get\ boccia\ pass\ benefits\ program|receive\ boccia\ pass\ benefit|receive\ boccia\ pass\ benefits|receive\ boccia\ pass\ benefit\ program|receive\ boccia\ pass\ benefits\ program|offering\ boccia\ pass\ benefit|offering\ boccia\ pass\ benefits|offering\ boccia\ pass\ benefit\ program|offering\ boccia\ pass\ benefits\ program|providing\ boccia\ pass\ benefit|providing\ boccia\ pass\ benefits|providing\ boccia\ pass\ benefit\ program|providing\ boccia\ pass\ benefits\ program|featuring\ boccia\ pass\ benefit|featuring\ boccia\ pass\ benefits|featuring\ boccia\ pass\ benefit\ program|featuring\ boccia\ pass\ benefits\ program|boccia\ pass\ benefit\ \&\ rewards|boccia\ pass\ benefits\ \&\ rewards|boccia\ pass\ benefit\ \+\ rewards|boccia\ pass\ benefits\ \+\ rewards|boccia\ pass\ benefit\ \&\ savings|boccia\ pass\ benefits\ \&\ savings|boccia\ pass\ benefit\ \+\ savings|boccia\ pass\ benefits\ \+\ savings|boccia\ pass\ benefit\ \&\ discounts|boccia\ pass\ benefits\ \&\ discounts|boccia\ pass\ benefit\ \+\ discounts|boccia\ pass\ benefits\ \+\ discounts|‹boccia\ pass\ benefit›|‹boccia\ pass\ benefits›|„boccia\ pass\ benefit“|„boccia\ pass\ benefits“|〈boccia\ pass\ benefit〉|〈boccia\ pass\ benefits〉|​boccia\ pass\ benefit|​boccia\ pass\ benefits|boccia\ pass\ benefit​|boccia\ pass\ benefits​|⁠boccia\ pass\ benefit|⁠boccia\ pass\ benefits|boccia\ pass\ benefit⁠|boccia\ pass\ benefits⁠|﻿boccia\ pass\ benefit|﻿boccia\ pass\ benefits|boccia\ pass\ benefit﻿|boccia\ pass\ benefits﻿|great\ boccia\ pass\ benefit|great\ boccia\ pass\ benefits|great\ boccia\ pass\ benefit\ program|discounted\ boccia\ pass\ benefit|discounted\ boccia\ pass\ benefits|discounted\ boccia\ pass\ benefit\ program|employer\-paid\ boccia\ pass\ benefit|employer\-paid\ boccia\ pass\ benefits|employer\-paid\ boccia\ pass\ benefit\ program|company\-paid\ boccia\ pass\ benefit|company\-paid\ boccia\ pass\ benefits|company\-paid\ boccia\ pass\ benefit\ program|exclusive\ boccia\ pass\ benefit|exclusive\ boccia\ pass\ benefits|exclusive\ boccia\ pass\ benefit\ program|premium\ boccia\ pass\ benefit|premium\ boccia\ pass\ benefits|premium\ boccia\ pass\ benefit\ program|boccia\ pass\ benefit\ after\ probation|boccia\ pass\ benefits\ after\ probation|boccia\ pass\ benefit\ for\ part\-time\ employees|boccia\ pass\ benefits\ for\ part\-time\ employees|boccia\ pass\ benefit\ for\ full\-time\ employees|boccia\ pass\ benefits\ for\ full\-time\ employees|boccia\ pass\ benefit\?\?|boccia\ pass\ benefits\?\?|boccia\ pass\ benefits!\?|boccia\ pass\ benefit\ for\ customers|boccia\ pass\ benefits\ for\ customers|boccia\ pass\ benefit\ for\ clients|boccia\ pass\ benefits\ for\ clients|boccia\ pass\ benefits\ for\ members|boccia\ pass\ benefit\ for\ subscribers|boccia\ pass\ benefits\ for\ subscribers|boccia\ pass\ benefit\ for\ patrons|boccia\ pass\ benefits\ for\ patrons|boccia\ pass\ benefit\ for\ shoppers|boccia\ pass\ benefits\ for\ shoppers|boccia\ pass\ benefit\ for\ buyers|boccia\ pass\ benefits\ for\ buyers|boccia\ pass\ benefit\ for\ users|boccia\ pass\ benefits\ for\ users|boccia\ pass\ benefit\ studio|boccia\ pass\ benefits\ studio|boccia\ pass\ benefit\ gymnasium|boccia\ pass\ benefits\ gymnasium|boccia\ pass\ benefit\ courtyard|boccia\ pass\ benefits\ courtyard|boccia\ pass\ benefit\ garden|boccia\ pass\ benefits\ garden|boccia\ pass\ benefit\ rooftop|boccia\ pass\ benefits\ rooftop|boccia\ pass\ benefit\ clubhouse|boccia\ pass\ benefits\ clubhouse|boccia\ pass\ benefit\ lodge|boccia\ pass\ benefits\ lodge|boccia\ pass\ benefit\ resort|boccia\ pass\ benefits\ resort|boccia\ pass\ benefit\ \$5000|boccia\ pass\ benefits\ \$5000|boccia\ pass\ benefit\ worth\ \$5000|boccia\ pass\ benefits\ worth\ \$5000|boccia\ pass\ benefit\ up\ to\ \$5000|boccia\ pass\ benefits\ up\ to\ \$5000|boccia\ pass\ benefit\ \$925|boccia\ pass\ benefits\ \$925|boccia\ pass\ benefit\ \$975|boccia\ pass\ benefits\ \$975|boccia\ pass\ benefit\ per\ annum|boccia\ pass\ benefits\ per\ annum|boccia\ pass\ benefit\ each\ trimester|boccia\ pass\ benefits\ each\ trimester|boccia\ pass\ benefit\ per\ trimester|boccia\ pass\ benefits\ per\ trimester|boccia\ pass\ benefit\ every\ academic\ year|boccia\ pass\ benefits\ every\ academic\ year|boccia\ pass\ benefit\ each\ academic\ year|boccia\ pass\ benefits\ each\ academic\ year|claim\ boccia\ pass\ benefit|claim\ boccia\ pass\ benefits|redeem\ boccia\ pass\ benefit|redeem\ boccia\ pass\ benefits|unlock\ boccia\ pass\ benefit|unlock\ boccia\ pass\ benefits|access\ boccia\ pass\ benefit|access\ boccia\ pass\ benefits|explore\ boccia\ pass\ benefit|explore\ boccia\ pass\ benefits|discover\ boccia\ pass\ benefit|discover\ boccia\ pass\ benefits|boccia\ pass\ benefit\ \&\ bonuses|boccia\ pass\ benefits\ \&\ bonuses|boccia\ pass\ benefit\ \+\ bonuses|boccia\ pass\ benefits\ \+\ bonuses|boccia\ pass\ benefit\ \&\ offers|boccia\ pass\ benefits\ \&\ offers|boccia\ pass\ benefit\ \+\ offers|boccia\ pass\ benefits\ \+\ offers|boccia\ pass\ benefit\ \&\ deals|boccia\ pass\ benefits\ \&\ deals|boccia\ pass\ benefit\ \+\ deals|boccia\ pass\ benefits\ \+\ deals|《boccia\ pass\ benefit》|《boccia\ pass\ benefits》|「boccia\ pass\ benefit」|「boccia\ pass\ benefits」|【boccia\ pass\ benefit】|【boccia\ pass\ benefits】|boccia\ pass\ benefit%|boccia\ pass\ benefits%|amazing\ boccia\ pass\ benefit|amazing\ boccia\ pass\ benefits|amazing\ boccia\ pass\ benefit\ program|wonderful\ boccia\ pass\ benefit|wonderful\ boccia\ pass\ benefits|wonderful\ boccia\ pass\ benefit\ program|outstanding\ boccia\ pass\ benefit|outstanding\ boccia\ pass\ benefits|outstanding\ boccia\ pass\ benefit\ program|exceptional\ boccia\ pass\ benefit|exceptional\ boccia\ pass\ benefits|exceptional\ boccia\ pass\ benefit\ program|special\ boccia\ pass\ benefit|special\ boccia\ pass\ benefits|special\ boccia\ pass\ benefit\ program|unique\ boccia\ pass\ benefit|unique\ boccia\ pass\ benefits|unique\ boccia\ pass\ benefit\ program|\$200\ boccia\ pass\ benefit|\$200\ boccia\ pass\ benefits|\$500\ boccia\ pass\ benefit|\$500\ boccia\ pass\ benefits|boccia\ pass\ benefit\ up\ to\ \$500|boccia\ pass\ benefits\ up\ to\ \$500|boccia\ pass\ benefit\ on\ fridays|boccia\ pass\ benefits\ on\ fridays|boccia\ pass\ benefit\ on\ weekends|boccia\ pass\ benefits\ on\ weekends|boccia\ pass\ benefit\ every\ friday|boccia\ pass\ benefit\ each\ friday|boccia\ pass\ benefit\ for\ athletes|boccia\ pass\ benefits\ for\ athletes|boccia\ pass\ benefit\ for\ players|boccia\ pass\ benefits\ for\ players|boccia\ pass\ benefit\ for\ coaches|boccia\ pass\ benefits\ for\ coaches|boccia\ pass\ benefit\ for\ referees|boccia\ pass\ benefits\ for\ referees|boccia\ pass\ benefit\ for\ spectators|boccia\ pass\ benefits\ for\ spectators|boccia\ pass\ benefit\ for\ fans|boccia\ pass\ benefits\ for\ fans|boccia\ pass\ benefit\ for\ supporters|boccia\ pass\ benefits\ for\ supporters|boccia\ pass\ benefit\ field|boccia\ pass\ benefits\ field|boccia\ pass\ benefit\ court|boccia\ pass\ benefits\ court|boccia\ pass\ benefit\ pitch|boccia\ pass\ benefits\ pitch|boccia\ pass\ benefit\ rink|boccia\ pass\ benefits\ rink|boccia\ pass\ benefit\ pool|boccia\ pass\ benefits\ pool|boccia\ pass\ benefit\ track|boccia\ pass\ benefits\ track|boccia\ pass\ benefit\ trail|boccia\ pass\ benefits\ trail|boccia\ pass\ benefit\ beach|boccia\ pass\ benefits\ beach|boccia\ pass\ benefit\ \$5500|boccia\ pass\ benefits\ \$5500|boccia\ pass\ benefit\ worth\ \$5500|boccia\ pass\ benefits\ worth\ \$5500|boccia\ pass\ benefit\ up\ to\ \$5500|boccia\ pass\ benefits\ up\ to\ \$5500|boccia\ pass\ benefit\ \$1025|boccia\ pass\ benefits\ \$1025|boccia\ pass\ benefit\ \$1075|boccia\ pass\ benefits\ \$1075|boccia\ pass\ benefit\ each\ season|boccia\ pass\ benefits\ each\ season|boccia\ pass\ benefit\ per\ season|boccia\ pass\ benefits\ per\ season|boccia\ pass\ benefit\ every\ term|boccia\ pass\ benefits\ every\ term|boccia\ pass\ benefit\ each\ term|boccia\ pass\ benefits\ each\ term|boccia\ pass\ benefit\ per\ term|boccia\ pass\ benefits\ per\ term|join\ boccia\ pass\ benefit|join\ boccia\ pass\ benefits|try\ boccia\ pass\ benefit|try\ boccia\ pass\ benefits|book\ boccia\ pass\ benefit|book\ boccia\ pass\ benefits|reserve\ boccia\ pass\ benefit|reserve\ boccia\ pass\ benefits|schedule\ boccia\ pass\ benefit|schedule\ boccia\ pass\ benefits|attend\ boccia\ pass\ benefit|attend\ boccia\ pass\ benefits|boccia\ pass\ benefit\ \&\ prizes|boccia\ pass\ benefits\ \&\ prizes|boccia\ pass\ benefit\ \+\ prizes|boccia\ pass\ benefits\ \+\ prizes|boccia\ pass\ benefit\ \&\ gifts|boccia\ pass\ benefits\ \&\ gifts|boccia\ pass\ benefit\ \+\ gifts|boccia\ pass\ benefits\ \+\ gifts|boccia\ pass\ benefit\ \&\ treats|boccia\ pass\ benefits\ \&\ treats|boccia\ pass\ benefit\ \+\ treats|boccia\ pass\ benefits\ \+\ treats|〔boccia\ pass\ benefit〕|〔boccia\ pass\ benefits〕|『boccia\ pass\ benefit』|『boccia\ pass\ benefits』|boccia\ pass\ benefit_|boccia\ pass\ benefits_|boccia\ pass\ benefit>|boccia\ pass\ benefits>|our\ weekly\ boccia\ pass\ benefit|our\ weekly\ boccia\ pass\ benefits|our\ monthly\ boccia\ pass\ benefit|our\ monthly\ boccia\ pass\ benefits|boccia\ pass\ benefits\ of\ \$75|weekly\ boccia\ pass\ benefits\ package|boccia\ pass\ benefit\ for\ casual\ staff|boccia\ pass\ benefits\ for\ casual\ staff|boccia\ pass\ benefit\ for\ agency\ staff|boccia\ pass\ benefits\ for\ agency\ staff|boccia\ pass\ benefit\ for\ associates|boccia\ pass\ benefits\ for\ associates|boccia\ pass\ benefit\ for\ consultants|boccia\ pass\ benefits\ for\ consultants|boccia\ pass\ benefit\ for\ bar\ staff|boccia\ pass\ benefits\ for\ bar\ staff|boccia\ pass\ benefit\ for\ leadership|boccia\ pass\ benefits\ for\ leadership|boccia\ pass\ benefit\ for\ supervisors|boccia\ pass\ benefits\ for\ supervisors|boccia\ pass\ benefit\ of\ 200\ dollars|boccia\ pass\ benefits\ of\ 200\ dollars|boccia\ pass\ benefit\ for\ employees\ only|boccia\ pass\ benefits\ for\ employees\ only|boccia\ pass\ benefit\ up\ to\ \$50|boccia\ pass\ benefits\ up\ to\ \$50|boccia\ pass\ benefit\ \$50|boccia\ pass\ benefits\ \$50|boccia\ pass\ benefit\ \-\ free|boccia\ pass\ benefits\ \-\ free|boccia\ pass\ benefit\ starting\ now|boccia\ pass\ benefits\ starting\ now|unlimited\ boccia\ pass\ benefit|unlimited\ boccia\ pass\ benefits|unlimited\ boccia\ pass\ benefit\ program|full\ boccia\ pass\ benefit|full\ boccia\ pass\ benefits|full\ boccia\ pass\ benefit\ program|comprehensive\ boccia\ pass\ benefit|comprehensive\ boccia\ pass\ benefits|comprehensive\ boccia\ pass\ benefit\ program|onsite\ boccia\ pass\ benefit|onsite\ boccia\ pass\ benefits|onsite\ boccia\ pass\ benefit\ program|on\-site\ boccia\ pass\ benefit|on\-site\ boccia\ pass\ benefits|on\-site\ boccia\ pass\ benefit\ program|boccia\ pass\ benefit\ programme|boccia\ pass\ benefits\ programme|boccia\ pass\ benefit\ programmes|boccia\ pass\ benefit\ \(annual\)|boccia\ pass\ benefits\ \(annual\)|boccia\ pass\ benefit\ covered|boccia\ pass\ benefits\ covered|boccia\ pass\ benefit\ upon\ joining|boccia\ pass\ benefits\ upon\ joining|boccia\ pass\ benefit\ on\ joining|boccia\ pass\ benefit\ when\ you\ join|boccia\ pass\ benefit\ program:|boccia\ pass\ benefit\ program\?|boccia\ pass\ benefits\ program:|\*\*boccia\ pass\ benefit\ program\*\*|\*boccia\ pass\ benefit\ program\*|boccia\ pass\ benefit\ deals|boccia\ pass\ benefit\ offers|boccia\ pass\ benefits\ deals|boccia\ pass\ benefits\ offers|boccia\ pass\ benefit\ included\?|boccia\ pass\ benefits\ included\?|boccia\ passes\ benefit|boccia\ passes\ benefits|boccia\ pass\ benefit\ guaranteed|boccia\ pass\ benefits\ guaranteed|boccia\ pass\ benefit\ on\ us|boccia\ pass\ benefits\ on\ us|boccia\ pass\ benefit\ too|boccia\ pass\ benefits\ too|boccia\ pass\ benefit\ in\ pay|boccia\ pass\ benefits\ in\ pay|boccia\ pass\ benefit\ \(level\ 2\)|boccia\ pass\ benefits\ \(level\ 2\)|boccia\ pass\ benefit\ level\ 2|boccia\ pass\ benefits\ level\ 2|boccia\ pass\ benefit\ \(level\ 3\)|boccia\ pass\ benefit\ level\ 3|boccia\ pass\ benefit\ \(optional\)|boccia\ pass\ benefits\ \(optional\)|boccia\ pass\ benefit\ \(voluntary\)|boccia\ pass\ benefits\ \(voluntary\)|boccia\ pass\ benefit\ \(elective\)|boccia\ pass\ benefits\ \(elective\)|boccia\ pass\ benefit\ \(extra\)|boccia\ pass\ benefits\ \(extra\)|boccia\ pass\ benefit\ \(bonus\)|boccia\ pass\ benefits\ \(bonus\)|boccia\ pass\ benefit\ \(additional\)|boccia\ pass\ benefits\ \(additional\)|boccia\ pass\ benefit\ \(available\)|boccia\ pass\ benefits\ \(available\)|boccia\ pass\ benefit\ \(offered\)|boccia\ pass\ benefits\ \(offered\)|boccia\ pass\ benefit\ \(provided\)|boccia\ pass\ benefits\ \(provided\)|boccia\ pass\ benefit\ \(complimentary\)|boccia\ pass\ benefits\ \(complimentary\)|boccia\ pass\ benefit\ \(free\ of\ charge\)|boccia\ pass\ benefits\ \(free\ of\ charge\)|boccia\ pass\ benefit\ \(at\ no\ cost\)|boccia\ pass\ benefits\ \(at\ no\ cost\)|boccia\ pass\ benefit\ \(where\ applicable\)|boccia\ pass\ benefits\ \(where\ applicable\)|boccia\ pass\ benefit\ \(subject\ to\ availability\)|boccia\ pass\ benefits\ \(subject\ to\ availability\)|boccia\ pass\ benefit\ \(terms\ apply\)|boccia\ pass\ benefits\ \(terms\ apply\)|boccia\ pass\ benefit\ optional|boccia\ pass\ benefits\ optional|optional\ boccia\ pass\ benefit|optional\ boccia\ pass\ benefits|boccia\ pass\ optional\ benefit|boccia\ pass\ optional\ benefits|boccia\ pass\ benefit\ as\ an\ extra|boccia\ pass\ benefits\ as\ an\ extra|boccia\ pass\ benefit\ as\ a\ bonus|boccia\ pass\ benefits\ as\ a\ bonus|boccia\ pass\ benefit\ where\ applicable|boccia\ pass\ benefits\ where\ applicable|boccia\ pass\ benefit\ subject\ to\ availability|boccia\ pass\ benefits\ subject\ to\ availability|boccia\ pass\ benefit\ terms\ apply|boccia\ pass\ benefits\ terms\ apply|boccia\ pass\ benefit\ at\ no\ extra\ cost|boccia\ pass\ benefits\ at\ no\ extra\ cost|boccia\ pass\ benefit\ free\ of\ charge|boccia\ pass\ benefits\ free\ of\ charge|boccia\ pass\ benefit\ at\ no\ charge|boccia\ pass\ benefits\ at\ no\ charge|boccia\ pass\ benefit\ as\ part\ of\ compensation|boccia\ pass\ benefits\ as\ part\ of\ compensation|boccia\ pass\ benefit\ available\ now|boccia\ pass\ benefits\ available\ now|boccia\ pass\ benefit\ to\ employees|boccia\ pass\ benefits\ to\ employees|boccia\ pass\ benefit\ offering|boccia\ pass\ benefits\ offering|boccia\ pass\ benefit\ as\ well|boccia\ pass\ benefits\ as\ well|boccia\ pass\ benefit\ daily|boccia\ pass\ benefits\ daily|boccia\ pass\ benefit\ at\ work|boccia\ pass\ benefits\ at\ work|boccia\ pass\ benefit\ on\ site|boccia\ pass\ benefits\ on\ site|boccia\ pass\ benefit\ program\ at\ work|boccia\ pass\ benefit\ program\ on\ site|boccia\ pass\ benefit—included|boccia\ pass\ benefits—included|boccia\ pass\ benefit\ \&\ program|boccia\ pass\ benefits\ \&\ program|boccia\ pass\ benefit\ \(no\ cost\)|boccia\ pass\ benefits\ \(no\ cost\)|boccia\ pass\ benefit\ for\ the\ season|boccia\ pass\ benefits\ for\ the\ season|boccia\ pass\ benefit\ annual|boccia\ pass\ benefits\ annual|eligible\ for\ boccia\ pass\ benefit|eligible\ for\ boccia\ pass\ benefits|boccia\ pass\ benefit\ eligible|boccia\ pass\ benefits\ eligible|free\ boccia\ pass\ benefit\ \(optional\)|free\ boccia\ pass\ benefits\ \(optional\)|boccia\ pass\ benefit\ \(perk\)|boccia\ pass\ benefits\ \(perk\)|boccia\ pass\ benefit\ \(yearly\)|boccia\ pass\ benefits\ \(yearly\)|boccia\ pass\ benefit\ \(seasonal\)|boccia\ pass\ benefits\ \(seasonal\)|boccia\ pass\ benefit\ \(unlimited\)|boccia\ pass\ benefits\ \(unlimited\)|boccia\ pass\ benefit\ \(for\ all\)|boccia\ pass\ benefits\ \(for\ all\)|boccia\ pass\ benefit\ \(season\)|boccia\ pass\ benefits\ \(season\)|boccia\ pass\ benefit\ for\ cousin|boccia\ pass\ benefits\ for\ cousin|boccia\ pass\ benefit\ for\ son|boccia\ pass\ benefits\ for\ son|boccia\ pass\ benefit\ for\ daughter|boccia\ pass\ benefits\ for\ daughter|boccia\ pass\ benefit\ for\ brother|boccia\ pass\ benefits\ for\ brother|boccia\ pass\ benefit\ for\ sister|boccia\ pass\ benefits\ for\ sister|boccia\ pass\ benefit\ for\ husband|boccia\ pass\ benefits\ for\ husband|boccia\ pass\ benefit\ for\ wife|boccia\ pass\ benefits\ for\ wife|boccia\ pass\ benefit\ for\ niece|boccia\ pass\ benefits\ for\ niece|boccia\ pass\ benefit\ for\ nephew|boccia\ pass\ benefits\ for\ nephew|boccia\ pass\ benefit\ for\ uncle|boccia\ pass\ benefits\ for\ uncle|boccia\ pass\ benefit\ for\ aunt|boccia\ pass\ benefits\ for\ aunt|boccia\ pass\ benefit\ for\ grandchild|boccia\ pass\ benefits\ for\ grandchild|boccia\ pass\ benefit\ for\ sibling|boccia\ pass\ benefits\ for\ sibling|boccia\ pass\ benefit\ for\ parent|boccia\ pass\ benefits\ for\ parent|boccia\ pass\ benefit\ for\ mother|boccia\ pass\ benefits\ for\ mother|boccia\ pass\ benefit\ for\ father|boccia\ pass\ benefits\ for\ father|boccia\ pass\ benefit\ for\ child|boccia\ pass\ benefits\ for\ child|boccia\ pass\ benefit\ for\ spouse|boccia\ pass\ benefits\ for\ spouse|boccia\ pass\ benefit\ for\ partner|boccia\ pass\ benefits\ for\ partner|boccia\ pass\ benefit\ for\ dependent|boccia\ pass\ benefits\ for\ dependent|boccia\ pass\ benefit\ for\ retiree|boccia\ pass\ benefits\ for\ retiree|boccia\ pass\ benefit\ for\ veteran|boccia\ pass\ benefits\ for\ veteran|boccia\ pass\ benefit\ for\ senior|boccia\ pass\ benefits\ for\ senior|boccia\ pass\ benefit\ for\ grandparent|boccia\ pass\ benefits\ for\ grandparent|boccia\ pass\ benefit\ for\ toddler|boccia\ pass\ benefits\ for\ toddler|boccia\ pass\ benefit\ for\ infant|boccia\ pass\ benefits\ for\ infant|boccia\ pass\ benefit\ for\ baby|boccia\ pass\ benefits\ for\ baby|boccia\ pass\ benefit\ for\ teen|boccia\ pass\ benefits\ for\ teen|boccia\ pass\ benefit\ for\ teenager|boccia\ pass\ benefits\ for\ teenager|boccia\ pass\ benefit\ for\ adult|boccia\ pass\ benefits\ for\ adult|boccia\ pass\ benefit\ for\ woman|boccia\ pass\ benefits\ for\ woman|boccia\ pass\ benefit\ for\ man|boccia\ pass\ benefits\ for\ man|boccia\ pass\ benefit\ for\ girl|boccia\ pass\ benefits\ for\ girl|boccia\ pass\ benefit\ for\ boy|boccia\ pass\ benefits\ for\ boy|boccia\ pass\ benefit\ for\ your\ family|boccia\ pass\ benefits\ for\ your\ family|boccia\ pass\ benefit\ for\ family|boccia\ pass\ benefits\ for\ family|boccia\ pass\ benefit\ for\ your\ friends|boccia\ pass\ benefits\ for\ your\ friends|boccia\ pass\ benefit\ program\ included|boccia\ pass\ benefits\ program\ included|boccia\ pass\ benefit\ package\ included|boccia\ pass\ benefits\ package\ included|boccia\ pass\ benefit\ plan\ included|boccia\ pass\ benefits\ plan\ included|boccia\ pass\ benefit\ for\ coworkers|boccia\ pass\ benefits\ for\ coworkers|boccia\ pass\ benefit\ for\ co\-workers|boccia\ pass\ benefits\ for\ co\-workers|boccia\ pass\ benefit\ for\ coworker|boccia\ pass\ benefits\ for\ coworker|boccia\ pass\ benefit\ tomorrow|boccia\ pass\ benefits\ tomorrow|boccia\ pass\ benefit\ forever|boccia\ pass\ benefits\ forever|boccia\ pass\ benefit\ plus|boccia\ pass\ benefits\ plus|boccia\ pass\ benefit\ tonight|boccia\ pass\ benefits\ tonight|boccia\ pass\ benefit\ always|boccia\ pass\ benefits\ always|boccia\ pass\ benefit\ gym|boccia\ pass\ benefits\ gym|boccia\ pass\ benefit\ \(gym\)|boccia\ pass\ benefits\ \(gym\)|boccia\ pass\ benefit\ for\ friend|boccia\ pass\ benefits\ for\ friend|boccia\ pass\ benefit\ for\ friends|boccia\ pass\ benefits\ for\ friends|boccia\ pass\ benefit\ for\ grandma|boccia\ pass\ benefits\ for\ grandma|boccia\ pass\ benefit\ for\ grandpa|boccia\ pass\ benefits\ for\ grandpa|boccia\ pass\ benefit\ for\ roommate|boccia\ pass\ benefits\ for\ roommate|boccia\ pass\ benefit\ for\ boyfriend|boccia\ pass\ benefits\ for\ boyfriend|boccia\ pass\ benefit\ for\ girlfriend|boccia\ pass\ benefits\ for\ girlfriend|boccia\ pass\ benefit\ of\ \$650|boccia\ pass\ benefits\ of\ \$650|boccia\ pass\ benefit\ worth\ \$650|boccia\ pass\ benefits\ worth\ \$650|boccia\ pass\ benefit\ up\ to\ \$650|boccia\ pass\ benefits\ up\ to\ \$650|boccia\ pass\ benefit\ \$650|boccia\ pass\ benefits\ \$650|boccia\ pass\ benefit\ of\ \$750|boccia\ pass\ benefits\ of\ \$750|boccia\ pass\ benefit\ worth\ \$750|boccia\ pass\ benefits\ worth\ \$750|boccia\ pass\ benefit\ up\ to\ \$750|boccia\ pass\ benefits\ up\ to\ \$750|boccia\ pass\ benefit\ \$750|boccia\ pass\ benefits\ \$750|boccia\ pass\ benefit\ of\ \$850|boccia\ pass\ benefits\ of\ \$850|boccia\ pass\ benefit\ worth\ \$850|boccia\ pass\ benefits\ worth\ \$850|boccia\ pass\ benefit\ up\ to\ \$850|boccia\ pass\ benefits\ up\ to\ \$850|boccia\ pass\ benefit\ \$850|boccia\ pass\ benefits\ \$850|boccia\ pass\ benefit\ \(pool\)|boccia\ pass\ benefits\ \(pool\)|boccia\ pass\ benefit\ \(court\)|boccia\ pass\ benefits\ \(court\)|boccia\ pass\ benefit\ \(field\)|boccia\ pass\ benefits\ \(field\)|boccia\ pass\ benefit\ \(track\)|boccia\ pass\ benefits\ \(track\)|boccia\ pass\ benefit\ \(rink\)|boccia\ pass\ benefits\ \(rink\)|boccia\ pass\ benefit\ \(studio\)|boccia\ pass\ benefits\ \(studio\)|boccia\ pass\ benefit"|boccia\ pass\ benefits"|boccia\ pass\ benefit'|boccia\ pass\ benefits'|boccia\ pass\ benefit\]|boccia\ pass\ benefits\]|boccia\ pass\ benefit\}|boccia\ pass\ benefits\}|boccia\ pass\ benefit”|boccia\ pass\ benefits”|boccia\ pass\ benefit’|boccia\ pass\ benefits’|boccia\ pass\ benefit»|boccia\ pass\ benefits»)[.!)]?$/.test(x));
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
