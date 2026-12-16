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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:iaido\ ticket\ benefit|iaido\ ticket\ benefit\ program|iaido\ ticket\ provided\ benefit|iaido\ ticket\ allowance\ benefit|iaido\ ticket\ stipend\ benefit|iaido\ ticket\ coverage\ benefit|iaido\ ticket\ perk\ benefit\ program|iaido\ ticket\ access\ benefit\ program|iaido\ ticket\ benefit\ provided|employee\ iaido\ ticket\ benefit|iaido\ ticket\ benefit\ program\ provided|iaido\ ticket\ benefits|iaido\ ticket\ benefit\ included|iaido\ ticket\ benefit\ package|includes\ iaido\ ticket\ benefit|free\ iaido\ ticket\ benefit|iaido\ ticket\ benefit\-program|iaido\-ticket\ benefit\-program|iaido\ ticket\ benefit\ plan|iaido\ ticket\ benefit\ offered|iaido\ ticket\ benefits\ program|iaido\ ticket\-benefit|iaido\-ticket\ benefit|iaido\-ticket\-benefit|iaido\ ticket\-benefit\ program|iaido\ ticket\ benefits\ package|employee\ iaido\ ticket\ benefits|iaido\ ticket\ benefits\ included|iaido\-ticket\ benefits|iaido\ ticket\ benefits\ plan|iaido\ ticket\ benefits\ offered|includes\ iaido\ ticket\ benefits|free\ iaido\ ticket\ benefits|a\ iaido\ ticket\ benefit|the\ iaido\ ticket\ benefit|\(iaido\ ticket\ benefit\)|iaido\ ticket\ benefit\?|iaido\ ticket\ benefit:|iaido\ ticket\ benefits\ program\ provided|iaido–ticket\ benefit|a\ iaido\ ticket\ benefits|the\ iaido\ ticket\ benefits|free\ iaido\ ticket\ benefits\ program|includes\ iaido\ ticket\ benefit\ program|free\ iaido\ ticket\ benefit\ program|iaido\ ticket\ benefit\ available|iaido\ ticket\ benefits\ available|employee\ iaido\ ticket\ benefits\ program|our\ iaido\ ticket\ benefit|with\ iaido\ ticket\ benefit|iaido\ ticket–benefit|iaido\ ticket\ benefit\ for\ employees|iaido\ ticket\ benefits\ for\ employees|iaido\ ticket\ benefit\ for\ all\ employees|iaido\ ticket\ benefits\ for\ all\ employees|iaido\ ticket\ benefit\ for\ staff|iaido\ ticket\ benefits\ for\ staff|iaido\ ticket\ benefit\ for\ all\ staff|iaido\ ticket\ benefits\ for\ all\ staff|iaido—ticket\ benefit|iaido\ ticket—benefit|iaido—ticket\ benefits|iaido\ ticket—benefits|iaido–ticket\ benefits|iaido\ ticket–benefits|iaido\ ticket\-benefits|iaido\-ticket\-benefits|iaido\ ticket\-benefits\ program|iaido\-ticket\ benefits\ program|iaido\-ticket\ benefit\ program|iaido\-ticket\ benefit\ plan|iaido\-ticket\ benefits\ plan|iaido\ ticket\ benefit\ programs|iaido\ ticket\ benefits\ programs|iaido\ ticket\ benefits\-program|iaido–ticket\ benefit\ program|iaido—ticket\ benefit\ program|a\ iaido\ ticket\ benefit\ program|the\ iaido\ ticket\ benefit\ program|a\ iaido\ ticket\ benefits\ program|iaido–ticket–benefit|iaido–ticket–benefits|iaido—ticket—benefit|iaido\ ticket\ benefit\ for\ team|iaido\ ticket\ benefits\ for\ team|iaido\ ticket\ benefit\ for\ the\ team|iaido\ ticket\ benefits\ for\ the\ team|including\ iaido\ ticket\ benefit|including\ iaido\ ticket\ benefits|includes\ a\ iaido\ ticket\ benefit|includes\ the\ iaido\ ticket\ benefit|including\ a\ iaido\ ticket\ benefit|including\ the\ iaido\ ticket\ benefit|your\ iaido\ ticket\ benefit|iaido\ ticket\ benefit\ packages|iaido\ ticket\ benefit\ plans|iaido\ ticket\ benefits\ packages|iaido\ ticket\ benefits\ plans|iaido\ ticket\ benefit\ for\ everyone|iaido\ ticket\ benefits\ for\ everyone|iaido\ ticket\ benefit\ for\ members|iaido\ ticket\ benefit\ for\ workers|iaido—ticket—benefits|iaido\ ticket\ benefit\ for\ team\ members|iaido\ ticket\ benefits\ for\ team\ members|iaido\ ticket\ benefit\ for\ colleagues|iaido\ ticket\ benefits\ for\ colleagues|iaido\ ticket\ benefit\ for\ teammates|iaido\ ticket\ benefits\ for\ teammates|iaido\ ticket\ benefits\ for\ workers|iaido\ ticket\ benefit\ for\ all\ workers|iaido\ ticket\ benefit\ for\ personnel|iaido\ ticket\ benefits\ for\ personnel|iaido\ ticket\ benefits\ for\ all\ workers|iaido\ ticket\ benefit\ for\ all\ colleagues|iaido\ ticket\ benefits\ for\ all\ colleagues|iaido\ ticket\ benefit\ for\ all\ teammates|iaido\ ticket\ benefits\ for\ all\ teammates|iaido\ ticket\ benefit\ for\ all\ personnel|iaido\ ticket\ benefits\ for\ all\ personnel|iaido\ ticket\ benefits\ for\ all\ members|iaido\ ticket\ benefit\ for\ all\ members|iaido\ ticket\ benefit\ program\ for\ employees|iaido\ ticket\ benefits\ program\ for\ employees|iaido\ ticket\ benefit\ plan\ for\ staff|iaido\ ticket\ benefits\ plan\ for\ staff|iaido\ ticket\ benefit\ program\ for\ staff|iaido\ ticket\ benefit\ plan\ for\ employees|iaido\ ticket\ benefits\ program\ for\ staff|iaido\ ticket\ benefits\ plan\ for\ employees|iaido\ ticket\ benefit\ for\ our\ staff|iaido\ ticket\ benefits\ for\ our\ staff|iaido\ ticket\ benefit\ for\ our\ team|iaido\ ticket\ benefits\ for\ our\ team|iaido\ ticket\ benefit\ for\ our\ employees|employee\ iaido\ ticket\ benefit\ program|employee\ iaido\ ticket\ benefit\ plan|employees\ iaido\ ticket\ benefit\ program|staff\ iaido\ ticket\ benefit\ program|monthly\ iaido\ ticket\ benefit|monthly\ iaido\ ticket\ benefits|monthly\ iaido\ ticket\ benefit\ program|monthly\ iaido\ ticket\ benefits\ program|monthly\ iaido\ ticket\ benefit\ plan|monthly\ iaido\ ticket\ benefits\ plan|free\ iaido\ ticket\ benefit\ plan|free\ iaido\ ticket\ benefits\ plan|iaido\ ticket\ benefit\ plan\ provided|iaido\ ticket\ benefits\ plan\ provided|iaido\ ticket\ benefit\ package\ provided|our\ iaido\ ticket\ benefits|iaido\-ticket\ benefit\ for\ staff|iaido\-ticket\ benefits\ for\ staff|iaido\-ticket\ benefit\ for\ employees|iaido\-ticket\ benefit\ for\ team|iaido\-ticket\ benefit\ for\ all\ employees|iaido\-ticket\ benefit\ for\ all\ staff|iaido\ ticket\ benefit\ for\ contractors|iaido\ ticket\ benefits\ for\ contractors|iaido\ ticket\ benefit\ scheme|iaido\ ticket\ benefits\ scheme|a\ iaido\-ticket\-benefit|a\ iaido\-ticket\ benefit|a\ iaido\ ticket\-benefit|the\ iaido\-ticket\-benefit|the\ iaido\-ticket\ benefits|the\ iaido\ ticket\-benefits|the\ iaido\-ticket\-benefits|iaido\-ticket\ benefits\ programs|iaido\-ticket\-benefits\ programs|iaido\ ticket\-benefits\ programs|annual\ iaido\ ticket\ benefit|annual\ iaido\ ticket\ benefits|annual\ iaido\ ticket\ benefit\ program|annual\ iaido\ ticket\ benefit\ plan|iaido\ ticket\ benefit\ for\ interns|iaido\ ticket\ benefits\ for\ interns|iaido\ ticket\ benefit\ program\ for\ interns|generous\ iaido\ ticket\ benefit|generous\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ for\ you|iaido\ ticket\ benefits\ for\ you|with\ a\ iaido\ ticket\ benefit|with\ a\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ program\ for\ team|iaido\ ticket\ benefits\ program\ for\ team|iaido\ ticket\ benefit\ plan\ for\ team|iaido\ ticket\ benefits\ plan\ for\ team|iaido\ ticket\ benefit\ program\ for\ the\ team|iaido\ ticket\ benefit\ plan\ for\ the\ team|iaido\ ticket\ benefit\ program\ for\ our\ team|iaido\ ticket\ benefit\ plan\ for\ our\ team|iaido\ ticket\ benefit\ package\ for\ team|iaido\ ticket\ benefits\ package\ for\ team|iaido\ ticket\ benefit\ programs\ for\ team|iaido\ ticket\ benefit\ plans\ for\ team|iaido\ ticket\ benefit\ for\ new\ hires|iaido\ ticket\ benefits\ for\ new\ hires|iaido\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ iaido\ ticket\ benefit|quarterly\ iaido\ ticket\ benefits|quarterly\ iaido\ ticket\ benefit\ program|quarterly\ iaido\ ticket\ benefit\ plan|iaido\ tickets\ benefit|iaido\ tickets\ benefits|iaido\ ticket\ benefit\ monthly|iaido\ ticket\ benefits\ monthly|wellness\ iaido\ ticket\ benefit|iaido\ ticket\ benefit\.\.\.|iaido\ ticket\ benefit\ program\ for\ all\ employees|iaido\ ticket\ benefit\ plan\ for\ all\ staff|iaido\ ticket\ benefit\ package\ for\ employees|iaido\ ticket\ benefit\ program\ for\ contractors|iaido\ ticket\ benefit\ scheme\ for\ employees|iaido\ ticket\ benefit\ for\ all\ team\ members|iaido\ ticket\ benefit\ available\ for\ employees|iaido\ ticket\ benefit\ included\ for\ staff|iaido\ ticket\ benefit\ stipend|iaido\ ticket\ benefit\ of\ \$100|iaido\ ticket\ benefits\ program\ for\ all\ employees|iaido\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ iaido\ ticket\ benefit|free\ monthly\ iaido\ ticket\ benefits|monthly\ free\ iaido\ ticket\ benefit|free\ weekly\ iaido\ ticket\ benefit|free\ annual\ iaido\ ticket\ benefit|free\ quarterly\ iaido\ ticket\ benefit|weekly\ iaido\ ticket\ benefit|weekly\ iaido\ ticket\ benefits|daily\ iaido\ ticket\ benefit|daily\ iaido\ ticket\ benefits|generous\ iaido\ ticket\ benefit\ program|generous\ iaido\ ticket\ benefits\ program|generous\ iaido\ ticket\ benefit\ plan|generous\ iaido\ ticket\ benefit\ package|monthly\ iaido\ ticket\ benefit\ package|monthly\ iaido\ ticket\ benefits\ package|annual\ iaido\ ticket\ benefit\ package|quarterly\ iaido\ ticket\ benefit\ package|weekly\ iaido\ ticket\ benefit\ package|monthly\ iaido\ ticket\ stipend\ benefit|iaido\ ticket\ benefit\ entitlement|iaido\ ticket\ benefits\ entitlement|iaido\ ticket\ benefit\ offer|iaido\ ticket\ benefits\ offer|iaido\ ticket\ benefit\ perk|iaido\ ticket\ benefits\ perk|iaido\ ticket\ benefit\ available\ for\ staff|iaido\ ticket\ benefit\ \(included\)|iaido\ ticket\ benefits\ \(included\)|free\ iaido\ ticket\ benefit\ for\ staff|free\ iaido\ ticket\ benefits\ for\ staff|free\ iaido\ ticket\ benefit\ for\ employees|free\ iaido\ ticket\ benefits\ for\ employees|free\ iaido\ ticket\ benefit\ for\ team|free\ iaido\ ticket\ benefit\ for\ all\ staff|free\ iaido\ ticket\ benefit\ for\ our\ staff|free\ iaido\ ticket\ benefit\ for\ our\ team|our\ iaido\ ticket\ benefit\ program|our\ iaido\ ticket\ benefits\ program|our\ iaido\ ticket\ benefit\ plan|our\ iaido\ ticket\ benefits\ plan|our\ iaido\ ticket\ benefit\ package|our\ iaido\ ticket\ benefits\ package|your\ iaido\ ticket\ benefit\ program|your\ iaido\ ticket\ benefit\ plan|iaido\ ticket\ benefit\ for\ remote\ staff|iaido\ ticket\ benefits\ for\ remote\ staff|iaido\ ticket\ benefit\ for\ remote\ employees|iaido\ ticket\ benefits\ for\ remote\ employees|iaido\ ticket\ benefit\ for\ remote\ team|iaido\ ticket\ benefit\ for\ remote\ workers|iaido\ ticket\ benefit\ for\ remote\ team\ members|remote\ iaido\ ticket\ benefit|remote\ iaido\ ticket\ benefits|remote\ iaido\ ticket\ benefit\ program|iaido\ ticket\ benefit\ for\ hybrid\ staff|iaido\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ iaido\ ticket\ benefit|iaido\ ticket\ benefit\ for\ on\-site\ staff|staff\ iaido\ ticket\ benefit|staff\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ schemes|iaido\ ticket\ benefits\ schemes|iaido\ ticket\ benefit\ of\ \$50|iaido\ ticket\ benefits\ of\ \$50|iaido\ ticket\ benefit\ of\ \$25|iaido\ ticket\ benefit\ of\ \$200|monthly\ free\ iaido\ ticket\ benefits|free\ monthly\ iaido\ ticket\ benefit\ program|with\ iaido\ ticket\ benefits|with\ the\ iaido\ ticket\ benefit|with\ the\ iaido\ ticket\ benefits|our\ iaido\ ticket\ benefit\ for\ staff|our\ iaido\ ticket\ benefits\ for\ staff|our\ iaido\ ticket\ benefit\ for\ employees|our\ iaido\ ticket\ benefit\ for\ team|your\ iaido\ ticket\ benefit\ for\ staff|iaido\ ticket\ benefits\ provided|iaido\ ticket\ benefit\ provided\ for\ staff|weekly\ iaido\ ticket\ benefit\ program|weekly\ iaido\ ticket\ benefits\ program|weekly\ iaido\ ticket\ benefit\ plan|daily\ iaido\ ticket\ benefit\ program|iaido\ ticket\ benefit\ for\ part\-timers|iaido\ ticket\ benefits\ for\ part\-timers|iaido\ ticket\ benefit\ for\ part\-time\ staff|iaido\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ iaido\ ticket\ benefit|complimentary\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ for\ vendors|iaido\ ticket\ benefits\ for\ vendors|iaido\ ticket\ benefit\ onsite|iaido\ ticket\ benefits\ onsite|iaido\ ticket\ benefit\ on\-site|iaido\ ticket\ benefit\ for\ seasonal\ staff|iaido\ ticket\ benefits\ for\ seasonal\ staff|iaido\ ticket\ benefit\ for\ temporary\ staff|iaido\ ticket\ benefits\ for\ temporary\ staff|iaido\ ticket\ benefit\ for\ contract\ staff|iaido\ ticket\ benefits\ for\ contract\ staff|iaido\ ticket\ benefits\ for\ on\-site\ staff|iaido\ ticket\ benefits\ for\ on\-site\ employees|iaido\ ticket\ benefits\ for\ hybrid\ staff|iaido\ ticket\ benefits\ for\ hybrid\ employees|iaido\ ticket\ benefit\ for\ hybrid\ team|iaido\ ticket\ benefits\ for\ hybrid\ team|iaido\ ticket\ benefits\ for\ remote\ workers|iaido\ ticket\ benefit\ for\ on\-site\ team|iaido\ ticket\ benefits\ for\ on\-site\ team|iaido\ ticket\ benefit\ for\ on\-site\ workers|iaido\ ticket\ benefits\ for\ on\-site\ workers|iaido\ ticket\ benefit\ included\ for\ everyone|iaido\ ticket\ benefits\ included\ for\ everyone|iaido\ ticket\ benefit\ \(free\)|iaido\ ticket\ benefits\ \(free\)|iaido\ ticket\ benefit\ for\ seasonal\ employees|iaido\ ticket\ benefit\ for\ temporary\ employees|seasonal\ iaido\ ticket\ benefit|temporary\ iaido\ ticket\ benefit|iaido\ ticket\ benefit\ for\ seasonal\ workers|iaido\ ticket\ benefits\ for\ seasonal\ workers|iaido\ ticket\ benefit\ for\ contract\ workers|iaido\ ticket\ benefits\ for\ contract\ workers|iaido\ ticket\ benefit\ for\ hybrid\ workers|iaido\ ticket\ benefits\ for\ hybrid\ workers|iaido\ ticket\ benefit\ options|iaido\ ticket\ benefits\ options|iaido\ ticket\ benefit\ option|iaido\ ticket\ benefit\ for\ volunteers|iaido\ ticket\ benefits\ for\ volunteers|iaido\ ticket\ benefits\?|iaido\ ticket\ benefits:|iaido\ ticket\ benefits\.|iaido\ ticket\ benefits!|iaido\ ticket\ benefits\)|iaido\ ticket\ benefit\ included\ for\ all|employees\ iaido\ ticket\ benefit|employees\ iaido\ ticket\ benefits|a\ iaido\ ticket\ benefit\ for\ employees|a\ iaido\ ticket\ benefit\ for\ staff|the\ iaido\ ticket\ benefit\ for\ employees|the\ iaido\ ticket\ benefit\ for\ staff|iaido\ ticket\ benefit\ for\ the\ whole\ team|iaido\ ticket\ benefits\ for\ the\ whole\ team|iaido\ ticket\ benefit\ for\ everybody|iaido\ ticket\ benefits\ for\ everybody|paid\ iaido\ ticket\ benefit|paid\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ reimbursement|iaido\ ticket\ benefits\ reimbursement|iaido\ ticket\ benefit\ for\ new\ staff|iaido\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ iaido\ ticket\ benefit|includes\ generous\ iaido\ ticket\ benefit|iaido\ ticket\ benefit\ for\ new\ employees|iaido\ ticket\ benefits\ for\ new\ employees|iaido\ ticket\ benefit\ for\ all|iaido\ ticket\ benefits\ for\ all|iaido\ ticket\ benefit\ for\ the\ staff|iaido\ ticket\ benefits\ for\ the\ staff|iaido\ ticket\ benefit\ for\ the\ employees|iaido\ ticket\ benefits\ for\ the\ employees|iaido\ ticket\ benefit\ for\ people|iaido\ ticket\ benefits\ for\ people|iaido\ ticket\ benefit\ for\ the\ office|iaido\ ticket\ benefits\ for\ the\ office|offers\ iaido\ ticket\ benefit|offers\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ at\ no\ cost|iaido\ ticket\ benefits\ at\ no\ cost|iaido\ ticket\ benefit\ annually|iaido\ ticket\ benefits\ annually|iaido\ ticket\ benefit\ yearly|iaido\ ticket\ benefits\ yearly|iaido\ ticket\ benefit\ for\ staff\ members|iaido\ ticket\ benefits\ for\ staff\ members|iaido\ ticket\ benefit\ of\ \$75|iaido\ ticket\ benefit\ of\ \$150|iaido\ ticket\ benefit\ of\ \$1000|yearly\ iaido\ ticket\ benefit|yearly\ iaido\ ticket\ benefits|we\ offer\ a\ iaido\ ticket\ benefit|we\ offer\ iaido\ ticket\ benefit|iaido\ ticket\ benefit\ applies|iaido\ ticket\ benefits\ apply|iaido\ ticket\ benefit\ eligibility|iaido\ ticket\ benefits\ eligibility|iaido\ ticket\ benefit\ for\ freelancers|iaido\ ticket\ benefits\ for\ freelancers|iaido\ ticket\ benefit\ for\ gig\ workers|iaido\ ticket\ benefit\ for\ shift\ workers|iaido\ ticket\ benefit\ for\ night\ staff|iaido\ ticket\ benefit\ for\ weekend\ staff|iaido\ ticket\ benefit\ for\ hourly\ staff|iaido\ ticket\ benefit\ for\ managers|iaido\ ticket\ benefit\ for\ directors|iaido\ ticket\ benefit\ for\ drivers|iaido\ ticket\ benefit\ for\ nurses|iaido\ ticket\ benefit\ for\ trainees|iaido\ ticket\ benefit\ for\ part\-time\ workers|iaido\ ticket\ benefits\ for\ part\-time\ workers|iaido\ ticket\ benefit\ for\ full\-time\ workers|iaido\ ticket\ benefits\ for\ full\-time\ workers|iaido\ ticket\ benefit\ for\ our\ contractors|iaido\ ticket\ benefits\ for\ our\ contractors|iaido\ ticket\ benefit\ of\ \$250|iaido\ ticket\ benefit\ of\ \$300|iaido\ ticket\ benefit\ worth\ \$100|iaido\ ticket\ benefit\ worth\ \$500|iaido\ ticket\ benefit\ up\ to\ \$100|iaido\ ticket\ benefits\ up\ to\ \$100|iaido\ ticket\ benefit\ \(monthly\)|iaido\ ticket\ benefits\ \(monthly\)|iaido\ ticket\ benefit\ \(remote\)|iaido\ ticket\ benefit\ \(for\ employees\)|iaido\ ticket\ benefit\ subsidy|iaido\ ticket\ benefit\ discount|iaido\ ticket\ benefit\ voucher|subsidized\ iaido\ ticket\ benefit|subsidized\ iaido\ ticket\ benefits|company\ iaido\ ticket\ benefit|company\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ –\ program|iaido\ ticket\ benefit\ –\ included|iaido\ ticket\ benefit!!|iaido\ ticket\ benefits!!|iaido\ ticket\ benefit!\?|iaido\ ticket\ benefit\ for\ students|iaido\ ticket\ benefits\ for\ students|iaido\ ticket\ benefit\ for\ learners|iaido\ ticket\ benefits\ for\ learners|iaido\ ticket\ benefit\ for\ pupils|iaido\ ticket\ benefit\ for\ teachers|iaido\ ticket\ benefit\ for\ parents|iaido\ ticket\ benefit\ for\ graduates|iaido\ ticket\ benefit\ for\ alumni|iaido\ ticket\ benefit\ for\ a\ student|student\ iaido\ ticket\ benefit|student\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ credit|iaido\ ticket\ benefits\ credit|iaido\ ticket\ benefit\ credits|iaido\ ticket\ benefit\ worth\ \$250|iaido\ ticket\ benefits\ worth\ \$250|iaido\ ticket\ benefit\ worth\ \$50|iaido\ ticket\ benefit\ worth\ \$200|iaido\ ticket\ benefit\ worth\ \$75|iaido\ ticket\ benefit\ worth\ \$150|iaido\ ticket\ benefit\ of\ \$500|iaido\ ticket\ benefits\ of\ \$500|iaido\ ticket\ benefit\ up\ to\ \$250|iaido\ ticket\ benefits\ up\ to\ \$250|iaido\ ticket\ benefit\ allowance|iaido\ ticket\ benefits\ allowance|iaido\ ticket\ benefit\ cashback|iaido\ ticket\ benefit\ rebate|iaido\ ticket\ benefit\ refund|iaido\ ticket\ benefit\-programs|iaido\ ticket\ benefits\-programs|iaido\ ticket\ benefit\-plans|iaido\ ticket\ benefit\-packages|iaido\ ticket\ benefit–program|iaido\ ticket\ benefit–programs|iaido\ ticket\ benefit–plan|iaido\ ticket\ benefit–plans|iaido\ ticket\ benefit–package|iaido\ ticket\ benefit–packages|iaido\ ticket\ benefits–program|iaido\ ticket\ benefits–programs|iaido\ ticket\ benefit—program|iaido\ ticket\ benefit—programs|iaido\ ticket\ benefit—plan|iaido\ ticket\ benefit—package|iaido\ ticket\ benefit\ \(staff\)|iaido\ ticket\ benefits\ \(staff\)|iaido\ ticket\ benefit\ \(employees\)|iaido\ ticket\ benefit\ \(team\)|iaido\ ticket\ benefit\ \(all\ staff\)|iaido\ ticket\ benefit\ \(everyone\)|iaido\ ticket\ benefit\ \(for\ staff\)|no\ iaido\ ticket\ benefit|no\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ policy|iaido\ ticket\ benefits\ policy|iaido\ ticket\ benefit\ policies|iaido\ ticket\ benefits–plan|iaido\ ticket\ benefits–plans|iaido\ ticket\ benefits–package|iaido\ ticket\ benefits–packages|iaido\ ticket\ benefits—program|iaido\ ticket\ benefits—programs|iaido\ ticket\ benefits—plan|iaido\ ticket\ benefits—plans|iaido\ ticket\ benefits—package|iaido\ ticket\ benefits—packages|iaido\ ticket\ benefit—plans|iaido\ ticket\ benefit—packages|iaido\ ticket\ benefit\-perk|iaido\ ticket\ benefit\-perks|iaido\ ticket\ benefits\-perk|iaido\ ticket\ benefit\-scheme|iaido\ ticket\ benefit\-schemes|iaido\ ticket\ benefit\-option|iaido\ ticket\ benefit\-options|iaido\ ticket\ benefit\-policy|iaido\ ticket\ benefit\-policies|iaido\ ticket\ benefit\-entitlement|iaido\ ticket\ benefit\-reimbursement|iaido\ ticket\ benefit\-stipend|iaido\ ticket\ benefit\-allowance|a\ iaido\ ticket\ benefit\ plan|a\ iaido\ ticket\ benefit\ plans|a\ iaido\ ticket\ benefit\ package|a\ iaido\ ticket\ benefit\ packages|a\ iaido\ ticket\ benefits\ plan|a\ iaido\ ticket\ benefits\ package|a\ iaido\ ticket\ benefit\ perk|a\ iaido\ ticket\ benefit\ scheme|a\ iaido\ ticket\ benefit\ policy|the\ iaido\ ticket\ benefit\ plan|the\ iaido\ ticket\ benefit\ package|the\ iaido\ ticket\ benefits\ plan|the\ iaido\ ticket\ benefits\ package|the\ iaido\ ticket\ benefit\ perk|the\ iaido\ ticket\ benefit\ scheme|iaido\ ticket\ benefit\ today|iaido\ ticket\ benefits\ today|iaido\ ticket\ benefit\ now|iaido\ ticket\ benefits\ now|iaido\ ticket\ benefit\ plan\ today|iaido\ ticket\ benefit\ program\ today|iaido\ ticket\ benefit\ of\ \$400|iaido\ ticket\ benefits\ of\ \$400|iaido\ ticket\ benefit\ worth\ \$400|iaido\ ticket\ benefits\ worth\ \$400|iaido\ ticket\ benefit\ up\ to\ \$400|iaido\ ticket\ benefits\ up\ to\ \$400|iaido\ ticket\ benefit\ of\ \$600|iaido\ ticket\ benefits\ of\ \$600|iaido\ ticket\ benefit\ worth\ \$600|iaido\ ticket\ benefits\ worth\ \$600|iaido\ ticket\ benefit\ up\ to\ \$600|iaido\ ticket\ benefits\ up\ to\ \$600|iaido\ ticket\ benefit\ of\ \$800|iaido\ ticket\ benefits\ of\ \$800|iaido\ ticket\ benefit\ worth\ \$800|iaido\ ticket\ benefits\ worth\ \$800|iaido\ ticket\ benefit\ up\ to\ \$800|iaido\ ticket\ benefits\ up\ to\ \$800|iaido\ ticket\ benefit\ for\ dads|iaido\ ticket\ benefits\ for\ dads|iaido\ ticket\ benefit\ for\ fathers|iaido\ ticket\ benefits\ for\ fathers|iaido\ ticket\ benefits\ for\ parents|iaido\ ticket\ benefit\ for\ crew|iaido\ ticket\ benefits\ for\ crew|iaido\ ticket\ benefit\ for\ aides|iaido\ ticket\ benefits\ for\ aides|iaido\ ticket\ benefit\ for\ temps|iaido\ ticket\ benefits\ for\ temps|iaido\ ticket\ benefit\ for\ helpers|iaido\ ticket\ benefits\ for\ helpers|iaido\ ticket\ benefit\ for\ apprentices|iaido\ ticket\ benefits\ for\ apprentices|iaido\ ticket\ benefit\ for\ applicants|iaido\ ticket\ benefits\ for\ applicants|iaido\ ticket\ benefit\ for\ candidates|iaido\ ticket\ benefits\ for\ candidates|iaido\ ticket\ benefit\ for\ executives|iaido\ ticket\ benefits\ for\ executives|iaido\ ticket\ benefit\ bonus|iaido\ ticket\ benefits\ bonus|iaido\ ticket\ benefit\ grant|iaido\ ticket\ benefits\ grant|iaido\ ticket\ benefit\ points|iaido\ ticket\ benefits\ points|iaido\ ticket\ benefit\ reward|iaido\ ticket\ benefits\ reward|iaido\ ticket\ benefit\ coverage|iaido\ ticket\ benefits\ coverage|iaido\ ticket\ benefit\ fund|iaido\ ticket\ benefits\ fund|iaido\ ticket\ benefit\ support|iaido\ ticket\ benefits\ support|additional\ iaido\ ticket\ benefit|additional\ iaido\ ticket\ benefits|extra\ iaido\ ticket\ benefit|extra\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ \$400|iaido\ ticket\ benefits\ \$400|iaido\ ticket\ benefit\ \$600|iaido\ ticket\ benefits\ \$600|iaido\ ticket\ benefit\ \$800|iaido\ ticket\ benefits\ \$800|iaido\ ticket\ benefit\ \$900|iaido\ ticket\ benefits\ \$900|iaido\ ticket\ benefit\ of\ \$900|iaido\ ticket\ benefits\ of\ \$900|iaido\ ticket\ benefit\ worth\ \$900|iaido\ ticket\ benefits\ worth\ \$900|iaido\ ticket\ benefit\ up\ to\ \$900|iaido\ ticket\ benefits\ up\ to\ \$900|iaido\ ticket\ benefit\ for\ moms|iaido\ ticket\ benefits\ for\ moms|iaido\ ticket\ benefit\ for\ mothers|iaido\ ticket\ benefits\ for\ mothers|iaido\ ticket\ benefit\ for\ kids|iaido\ ticket\ benefits\ for\ kids|iaido\ ticket\ benefit\ for\ children|iaido\ ticket\ benefits\ for\ children|iaido\ ticket\ benefit\ for\ seniors|iaido\ ticket\ benefits\ for\ seniors|iaido\ ticket\ benefit\ for\ retirees|iaido\ ticket\ benefits\ for\ retirees|iaido\ ticket\ benefit\ for\ veterans|iaido\ ticket\ benefits\ for\ veterans|iaido\ ticket\ benefit\ for\ spouses|iaido\ ticket\ benefits\ for\ spouses|iaido\ ticket\ benefit\ for\ partners|iaido\ ticket\ benefits\ for\ partners|iaido\ ticket\ benefit\ for\ families|iaido\ ticket\ benefits\ for\ families|iaido\ ticket\ benefit\ for\ dependents|iaido\ ticket\ benefits\ for\ dependents|iaido\ ticket\ benefit\ card|iaido\ ticket\ benefits\ card|iaido\ ticket\ benefit\ pass|iaido\ ticket\ benefits\ pass|iaido\ ticket\ benefit\ access|iaido\ ticket\ benefits\ access|iaido\ ticket\ benefit\ entry|iaido\ ticket\ benefits\ entry|iaido\ ticket\ benefit\ \$1000|iaido\ ticket\ benefits\ \$1000|iaido\ ticket\ benefit\ worth\ \$1000|iaido\ ticket\ benefits\ worth\ \$1000|iaido\ ticket\ benefit\ up\ to\ \$1000|iaido\ ticket\ benefits\ up\ to\ \$1000|iaido\ ticket\ benefit\ \$125|iaido\ ticket\ benefits\ \$125|iaido\ ticket\ benefit\ \$175|iaido\ ticket\ benefits\ \$175|iaido\ ticket\ benefit\ for\ grandparents|iaido\ ticket\ benefits\ for\ grandparents|iaido\ ticket\ benefit\ for\ toddlers|iaido\ ticket\ benefits\ for\ toddlers|iaido\ ticket\ benefit\ for\ infants|iaido\ ticket\ benefits\ for\ infants|iaido\ ticket\ benefit\ for\ babies|iaido\ ticket\ benefits\ for\ babies|iaido\ ticket\ benefit\ for\ teens|iaido\ ticket\ benefits\ for\ teens|iaido\ ticket\ benefit\ for\ teenagers|iaido\ ticket\ benefits\ for\ teenagers|iaido\ ticket\ benefit\ for\ adults|iaido\ ticket\ benefits\ for\ adults|iaido\ ticket\ benefit\ for\ women|iaido\ ticket\ benefits\ for\ women|iaido\ ticket\ benefit\ for\ men|iaido\ ticket\ benefits\ for\ men|iaido\ ticket\ benefit\ for\ girls|iaido\ ticket\ benefits\ for\ girls|iaido\ ticket\ benefit\ for\ boys|iaido\ ticket\ benefits\ for\ boys|iaido\ ticket\ benefit\ ticket|iaido\ ticket\ benefits\ ticket|iaido\ ticket\ benefits\ voucher|iaido\ ticket\ benefit\ membership|iaido\ ticket\ benefits\ membership|iaido\ ticket\ benefit\ subscription|iaido\ ticket\ benefits\ subscription|iaido\ ticket\ benefit\ \$1500|iaido\ ticket\ benefits\ \$1500|iaido\ ticket\ benefit\ worth\ \$1500|iaido\ ticket\ benefits\ worth\ \$1500|iaido\ ticket\ benefit\ up\ to\ \$1500|iaido\ ticket\ benefits\ up\ to\ \$1500|iaido\ ticket\ benefit\ \$225|iaido\ ticket\ benefits\ \$225|iaido\ ticket\ benefit\ \$275|iaido\ ticket\ benefits\ \$275|iaido\ ticket\ benefit\ is\ included|iaido\ ticket\ benefits\ are\ included|iaido\ ticket\ benefit\ is\ provided|iaido\ ticket\ benefits\ are\ provided|iaido\ ticket\ benefit\ \-\ included|iaido\ ticket\ benefits\ \-\ included|iaido\ ticket\ benefit\ \-\ provided|iaido\ ticket\ benefits\ \-\ provided|a\ monthly\ iaido\ ticket\ benefit|a\ monthly\ iaido\ ticket\ benefits|the\ monthly\ iaido\ ticket\ benefit|iaido\ ticket\ benefit\ per\ month|iaido\ ticket\ benefits\ per\ month|iaido\ ticket\ benefit\ per\ year|iaido\ ticket\ benefits\ per\ year|iaido\ ticket\ benefit\ \(worth\ \$100\)|iaido\ ticket\ benefits\ \(worth\ \$100\)|iaido\ ticket\ benefit\ \&\ more|iaido\ ticket\ benefits\ \&\ more|iaido\ ticket\ benefit\ from\ day\ one|iaido\ ticket\ benefits\ from\ day\ one|iaido\ ticket\ benefit\ for\ every\ employee|iaido\ ticket\ benefits\ for\ every\ employee|iaido\ ticket\ benefit\ for\ each\ employee|iaido\ ticket\ benefits\ for\ each\ employee|iaido\ ticket\ benefit\ for\ every\ worker|iaido\ ticket\ benefits\ for\ every\ worker|iaido\ ticket\ benefit\ for\ each\ worker|iaido\ ticket\ benefits\ for\ each\ worker|iaido\ ticket\ benefit\ for\ employee|iaido\ ticket\ benefits\ for\ employee|iaido\ ticket\ benefit\ for\ worker|iaido\ ticket\ benefits\ for\ worker|iaido\ ticket\ benefit\ for\ all\ the\ staff|iaido\ ticket\ benefits\ for\ all\ the\ staff|iaido\ ticket\ benefit\ for\ all\ the\ employees|iaido\ ticket\ benefits\ for\ all\ the\ employees|iaido\ ticket\ benefit\ perks|iaido\ ticket\ benefits\ perks|iaido\ ticket\ benefit\ weekly|iaido\ ticket\ benefits\ weekly|iaido\ ticket\ benefit\ \$700|iaido\ ticket\ benefits\ \$700|iaido\ ticket\ benefit\ \$500|iaido\ ticket\ benefits\ \$500|iaido\ ticket\ benefit\ worth\ \$950|iaido\ ticket\ benefits\ worth\ \$950|iaido\ ticket\ benefit\ worth\ \$700|iaido\ ticket\ benefits\ worth\ \$700|iaido\ ticket\ benefit\ up\ to\ \$700|iaido\ ticket\ benefits\ up\ to\ \$700|iaido\ ticket\ benefit\ for\ sons|iaido\ ticket\ benefits\ for\ sons|iaido\ ticket\ benefit\ for\ daughters|iaido\ ticket\ benefits\ for\ daughters|iaido\ ticket\ benefit\ for\ siblings|iaido\ ticket\ benefits\ for\ siblings|iaido\ ticket\ benefit\ for\ brothers|iaido\ ticket\ benefits\ for\ brothers|iaido\ ticket\ benefit\ for\ sisters|iaido\ ticket\ benefits\ for\ sisters|iaido\ ticket\ benefit\ for\ husbands|iaido\ ticket\ benefits\ for\ husbands|iaido\ ticket\ benefit\ for\ wives|iaido\ ticket\ benefits\ for\ wives|iaido\ ticket\ benefit\ for\ grandchildren|iaido\ ticket\ benefits\ for\ grandchildren|iaido\ ticket\ benefit\ for\ nieces|iaido\ ticket\ benefits\ for\ nieces|iaido\ ticket\ benefit\ for\ nephews|iaido\ ticket\ benefits\ for\ nephews|iaido\ ticket\ benefit\ for\ uncles|iaido\ ticket\ benefits\ for\ uncles|iaido\ ticket\ benefit\ for\ aunts|iaido\ ticket\ benefits\ for\ aunts|iaido\ ticket\ benefit\ for\ cousins|iaido\ ticket\ benefits\ for\ cousins|iaido\ ticket\ benefit\ wallet|iaido\ ticket\ benefits\ wallet|iaido\ ticket\ benefit\ gift|iaido\ ticket\ benefits\ gift|iaido\ ticket\ benefit\ coupon|iaido\ ticket\ benefits\ coupon|iaido\ ticket\ benefit\ deal|iaido\ ticket\ benefits\ deal|iaido\ ticket\ benefit\ credit\ card|iaido\ ticket\ benefits\ credit\ card|iaido\ ticket\ benefit\ gift\ card|iaido\ ticket\ benefits\ gift\ card|iaido\ ticket\ benefit\ \$2000|iaido\ ticket\ benefits\ \$2000|iaido\ ticket\ benefit\ worth\ \$2000|iaido\ ticket\ benefits\ worth\ \$2000|iaido\ ticket\ benefit\ up\ to\ \$2000|iaido\ ticket\ benefits\ up\ to\ \$2000|iaido\ ticket\ benefit\ \$325|iaido\ ticket\ benefits\ \$325|iaido\ ticket\ benefit\ \$375|iaido\ ticket\ benefits\ \$375|iaido\ ticket\ benefit…|iaido\ ticket\ benefits…|iaido\ ticket\ benefit\ …|iaido\ ticket\ benefits\ …|iaido\ ticket\ benefit\-|iaido\ ticket\ benefits\-|iaido\ ticket\ benefit\ \-|iaido\ ticket\ benefits\ \-|iaido\ ticket\ benefit–|iaido\ ticket\ benefits–|iaido\ ticket\ benefit—|iaido\ ticket\ benefits—|iaido\ ticket\ benefit\ wallet\ for\ employees|iaido\ ticket\ benefits\ wallet\ for\ employees|iaido\ ticket\ benefit\ wallet\ for\ staff|iaido\ ticket\ benefits\ wallet\ for\ staff|iaido\ ticket\ benefit\ for\ in\-laws|iaido\ ticket\ benefits\ for\ in\-laws|iaido\ ticket\ benefit\ for\ stepchildren|iaido\ ticket\ benefits\ for\ stepchildren|iaido\ ticket\ benefit\ for\ stepkids|iaido\ ticket\ benefits\ for\ stepkids|iaido\ ticket\ benefit\ for\ foster\ children|iaido\ ticket\ benefits\ for\ foster\ children|iaido\ ticket\ benefit\ for\ adopted\ children|iaido\ ticket\ benefits\ for\ adopted\ children|iaido\ ticket\ benefit\ for\ godchildren|iaido\ ticket\ benefits\ for\ godchildren|iaido\ ticket\ benefit\ for\ grandsons|iaido\ ticket\ benefits\ for\ grandsons|iaido\ ticket\ benefit\ for\ granddaughters|iaido\ ticket\ benefits\ for\ granddaughters|iaido\ ticket\ benefit\ for\ great\-grandchildren|iaido\ ticket\ benefits\ for\ great\-grandchildren|iaido\ ticket\ benefit\ for\ parents\-in\-law|iaido\ ticket\ benefits\ for\ parents\-in\-law|iaido\ ticket\ benefit\ for\ mothers\-in\-law|iaido\ ticket\ benefits\ for\ mothers\-in\-law|iaido\ ticket\ benefit\ for\ fathers\-in\-law|iaido\ ticket\ benefits\ for\ fathers\-in\-law|iaido\ ticket\ benefit\ for\ sisters\-in\-law|iaido\ ticket\ benefits\ for\ sisters\-in\-law|iaido\ ticket\ benefit\ for\ brothers\-in\-law|iaido\ ticket\ benefits\ for\ brothers\-in\-law|iaido\ ticket\ benefit\ check|iaido\ ticket\ benefits\ check|iaido\ ticket\ benefit\ payout|iaido\ ticket\ benefits\ payout|iaido\ ticket\ benefit\ app|iaido\ ticket\ benefits\ app|iaido\ ticket\ benefit\ portal|iaido\ ticket\ benefits\ portal|iaido\ ticket\ benefit\ account|iaido\ ticket\ benefits\ account|iaido\ ticket\ benefit\ balance|iaido\ ticket\ benefits\ balance|iaido\ ticket\ benefit\ \$2500|iaido\ ticket\ benefits\ \$2500|iaido\ ticket\ benefit\ worth\ \$2500|iaido\ ticket\ benefits\ worth\ \$2500|iaido\ ticket\ benefit\ up\ to\ \$2500|iaido\ ticket\ benefits\ up\ to\ \$2500|iaido\ ticket\ benefit\ \$100|iaido\ ticket\ benefits\ \$100|iaido\ ticket\ benefit\ \$425|iaido\ ticket\ benefits\ \$425|iaido\ ticket\ benefit\ \$475|iaido\ ticket\ benefits\ \$475|iaido\ ticket\ benefit\ each\ month|iaido\ ticket\ benefits\ each\ month|iaido\ ticket\ benefit\ every\ month|iaido\ ticket\ benefits\ every\ month|iaido\ ticket\ benefit\ each\ year|iaido\ ticket\ benefits\ each\ year|iaido\ ticket\ benefit\ every\ year|iaido\ ticket\ benefits\ every\ year|iaido\ ticket\ benefit\ each\ week|iaido\ ticket\ benefits\ each\ week|iaido\ ticket\ benefit\ every\ week|iaido\ ticket\ benefits\ every\ week|iaido\ ticket\ benefit\ each\ day|iaido\ ticket\ benefits\ each\ day|iaido\ ticket\ benefit\ every\ day|iaido\ ticket\ benefits\ every\ day|iaido\ ticket\ benefit\ per\ week|iaido\ ticket\ benefits\ per\ week|iaido\ ticket\ benefit\ per\ day|iaido\ ticket\ benefits\ per\ day|iaido\ ticket\ benefit;|iaido\ ticket\ benefits;|iaido\ ticket\ benefit,|iaido\ ticket\ benefits,|iaido\ ticket\ benefit\ check\ for\ employees|iaido\ ticket\ benefits\ check\ for\ employees|iaido\ ticket\ benefit\ account\ for\ staff|iaido\ ticket\ benefits\ account\ for\ staff|free\ iaido\ ticket\ benefits\ for\ all\ staff|free\ iaido\ ticket\ benefit\ for\ all\ employees|free\ iaido\ ticket\ benefits\ for\ all\ employees|free\ iaido\ ticket\ benefits\ for\ team|free\ iaido\ ticket\ benefit\ for\ volunteers|free\ iaido\ ticket\ benefits\ for\ volunteers|free\ iaido\ ticket\ benefit\ for\ workers|free\ iaido\ ticket\ benefits\ for\ workers|free\ iaido\ ticket\ benefit\ for\ everyone|free\ iaido\ ticket\ benefits\ for\ everyone|free\ iaido\ ticket\ benefit\ for\ team\ members|free\ iaido\ ticket\ benefits\ for\ team\ members|free\ iaido\ ticket\ benefit\ for\ colleagues|free\ iaido\ ticket\ benefits\ for\ colleagues|includes\ iaido\ ticket\ benefit\ for\ staff|includes\ iaido\ ticket\ benefits\ for\ staff|includes\ iaido\ ticket\ benefit\ for\ employees|includes\ iaido\ ticket\ benefits\ for\ employees|includes\ iaido\ ticket\ benefit\ for\ all\ staff|includes\ iaido\ ticket\ benefits\ for\ all\ staff|includes\ iaido\ ticket\ benefit\ for\ all\ employees|includes\ iaido\ ticket\ benefits\ for\ all\ employees|includes\ iaido\ ticket\ benefit\ for\ team|includes\ iaido\ ticket\ benefits\ for\ team|includes\ iaido\ ticket\ benefit\ for\ volunteers|includes\ iaido\ ticket\ benefits\ for\ volunteers|includes\ iaido\ ticket\ benefit\ for\ workers|includes\ iaido\ ticket\ benefits\ for\ workers|includes\ iaido\ ticket\ benefit\ for\ everyone|includes\ iaido\ ticket\ benefits\ for\ everyone|includes\ iaido\ ticket\ benefit\ for\ team\ members|includes\ iaido\ ticket\ benefits\ for\ team\ members|includes\ iaido\ ticket\ benefit\ for\ colleagues|includes\ iaido\ ticket\ benefits\ for\ colleagues|with\ iaido\ ticket\ benefit\ for\ staff|with\ iaido\ ticket\ benefits\ for\ staff|with\ iaido\ ticket\ benefit\ for\ employees|with\ iaido\ ticket\ benefits\ for\ employees|with\ iaido\ ticket\ benefit\ for\ all\ staff|with\ iaido\ ticket\ benefits\ for\ all\ staff|with\ iaido\ ticket\ benefit\ for\ all\ employees|with\ iaido\ ticket\ benefits\ for\ all\ employees|with\ iaido\ ticket\ benefit\ for\ team|with\ iaido\ ticket\ benefits\ for\ team|with\ iaido\ ticket\ benefit\ for\ volunteers|with\ iaido\ ticket\ benefits\ for\ volunteers|with\ iaido\ ticket\ benefit\ for\ workers|with\ iaido\ ticket\ benefits\ for\ workers|with\ iaido\ ticket\ benefit\ for\ everyone|with\ iaido\ ticket\ benefits\ for\ everyone|with\ iaido\ ticket\ benefit\ for\ team\ members|with\ iaido\ ticket\ benefits\ for\ team\ members|with\ iaido\ ticket\ benefit\ for\ colleagues|with\ iaido\ ticket\ benefits\ for\ colleagues|our\ iaido\ ticket\ benefits\ for\ employees|our\ iaido\ ticket\ benefit\ for\ all\ staff|our\ iaido\ ticket\ benefits\ for\ all\ staff|our\ iaido\ ticket\ benefit\ for\ all\ employees|our\ iaido\ ticket\ benefits\ for\ all\ employees|our\ iaido\ ticket\ benefits\ for\ team|our\ iaido\ ticket\ benefit\ for\ volunteers|our\ iaido\ ticket\ benefits\ for\ volunteers|our\ iaido\ ticket\ benefit\ for\ workers|our\ iaido\ ticket\ benefits\ for\ workers|our\ iaido\ ticket\ benefit\ for\ everyone|our\ iaido\ ticket\ benefits\ for\ everyone|our\ iaido\ ticket\ benefit\ for\ team\ members|our\ iaido\ ticket\ benefits\ for\ team\ members|our\ iaido\ ticket\ benefit\ for\ colleagues|our\ iaido\ ticket\ benefits\ for\ colleagues|your\ iaido\ ticket\ benefits\ for\ staff|your\ iaido\ ticket\ benefit\ for\ employees|your\ iaido\ ticket\ benefits\ for\ employees|your\ iaido\ ticket\ benefit\ for\ all\ staff|your\ iaido\ ticket\ benefits\ for\ all\ staff|your\ iaido\ ticket\ benefit\ for\ all\ employees|your\ iaido\ ticket\ benefits\ for\ all\ employees|your\ iaido\ ticket\ benefit\ for\ team|your\ iaido\ ticket\ benefits\ for\ team|your\ iaido\ ticket\ benefit\ for\ volunteers|your\ iaido\ ticket\ benefits\ for\ volunteers|your\ iaido\ ticket\ benefit\ for\ workers|your\ iaido\ ticket\ benefits\ for\ workers|your\ iaido\ ticket\ benefit\ for\ everyone|your\ iaido\ ticket\ benefits\ for\ everyone|your\ iaido\ ticket\ benefit\ for\ team\ members|your\ iaido\ ticket\ benefits\ for\ team\ members|your\ iaido\ ticket\ benefit\ for\ colleagues|your\ iaido\ ticket\ benefits\ for\ colleagues|iaido\ ticket\ benefit\ for\ widows|iaido\ ticket\ benefits\ for\ widows|iaido\ ticket\ benefit\ for\ widowers|iaido\ ticket\ benefits\ for\ widowers|iaido\ ticket\ benefit\ for\ orphans|iaido\ ticket\ benefits\ for\ orphans|iaido\ ticket\ benefit\ for\ foster\ parents|iaido\ ticket\ benefits\ for\ foster\ parents|iaido\ ticket\ benefit\ for\ single\ parents|iaido\ ticket\ benefits\ for\ single\ parents|iaido\ ticket\ benefit\ for\ new\ parents|iaido\ ticket\ benefits\ for\ new\ parents|iaido\ ticket\ benefit\ for\ expecting\ mothers|iaido\ ticket\ benefits\ for\ expecting\ mothers|iaido\ ticket\ benefit\ for\ pregnant\ women|iaido\ ticket\ benefits\ for\ pregnant\ women|iaido\ ticket\ benefit\ helpline|iaido\ ticket\ benefits\ helpline|iaido\ ticket\ benefit\ hotline|iaido\ ticket\ benefits\ hotline|iaido\ ticket\ benefit\ center|iaido\ ticket\ benefits\ center|iaido\ ticket\ benefit\ centre|iaido\ ticket\ benefits\ centre|iaido\ ticket\ benefit\ office|iaido\ ticket\ benefits\ office|iaido\ ticket\ benefit\ desk|iaido\ ticket\ benefits\ desk|iaido\ ticket\ benefit\ line|iaido\ ticket\ benefits\ line|iaido\ ticket\ benefit\ \$3000|iaido\ ticket\ benefits\ \$3000|iaido\ ticket\ benefit\ worth\ \$3000|iaido\ ticket\ benefits\ worth\ \$3000|iaido\ ticket\ benefit\ up\ to\ \$3000|iaido\ ticket\ benefits\ up\ to\ \$3000|iaido\ ticket\ benefit\ \$525|iaido\ ticket\ benefits\ \$525|iaido\ ticket\ benefit\ \$575|iaido\ ticket\ benefits\ \$575|iaido\ ticket\ benefit\ twice\ a\ month|iaido\ ticket\ benefits\ twice\ a\ month|iaido\ ticket\ benefit\ twice\ a\ year|iaido\ ticket\ benefits\ twice\ a\ year|iaido\ ticket\ benefit\ once\ a\ month|iaido\ ticket\ benefits\ once\ a\ month|iaido\ ticket\ benefit\ once\ a\ year|iaido\ ticket\ benefits\ once\ a\ year|iaido\ ticket\ benefit\.\.|iaido\ ticket\ benefits\.\.|free\ iaido\-ticket\ benefit|free\ iaido\-ticket\ benefits|includes\ iaido\-ticket\ benefit|includes\ iaido\-ticket\ benefits|with\ iaido\-ticket\ benefit|with\ iaido\-ticket\ benefits|our\ iaido\-ticket\ benefit|our\ iaido\-ticket\ benefits|your\ iaido\-ticket\ benefit|your\ iaido\-ticket\ benefits|a\ iaido\-ticket\ benefits|the\ iaido\-ticket\ benefit|monthly\ iaido\-ticket\ benefit|monthly\ iaido\-ticket\ benefits|annual\ iaido\-ticket\ benefit|annual\ iaido\-ticket\ benefits|generous\ iaido\-ticket\ benefit|generous\ iaido\-ticket\ benefits|paid\ iaido\-ticket\ benefit|paid\ iaido\-ticket\ benefits|iaido\-ticket\ benefits\ for\ employees|iaido\-ticket\ benefits\ for\ all\ staff|iaido\-ticket\ benefits\ for\ all\ employees|iaido\-ticket\ benefits\ for\ team|iaido\-ticket\ benefit\ for\ volunteers|iaido\-ticket\ benefits\ for\ volunteers|iaido\-ticket\ benefit\ for\ workers|iaido\-ticket\ benefits\ for\ workers|iaido\-ticket\ benefit\ for\ everyone|iaido\-ticket\ benefits\ for\ everyone|iaido\-ticket\ benefit\ for\ team\ members|iaido\-ticket\ benefits\ for\ team\ members|iaido\-ticket\ benefit\ for\ colleagues|iaido\-ticket\ benefits\ for\ colleagues|iaido\-ticket\ benefit\ for\ contractors|iaido\-ticket\ benefits\ for\ contractors|iaido\-ticket\ benefit\ for\ interns|iaido\-ticket\ benefits\ for\ interns|iaido\-ticket\ benefit\ package|iaido\-ticket\ benefits\ package|iaido\-ticket\ benefit\ scheme|iaido\-ticket\ benefits\ scheme|iaido\-ticket\ benefit\ policy|iaido\-ticket\ benefits\ policy|iaido\-ticket\ benefit\ perk|iaido\-ticket\ benefits\ perk|iaido\-ticket\ benefit\ options|iaido\-ticket\ benefits\ options|iaido\ ticket\ benefit\ \$3500|iaido\ ticket\ benefits\ \$3500|iaido\ ticket\ benefit\ worth\ \$3500|iaido\ ticket\ benefits\ worth\ \$3500|iaido\ ticket\ benefit\ up\ to\ \$3500|iaido\ ticket\ benefits\ up\ to\ \$3500|iaido\ ticket\ benefit\ \$625|iaido\ ticket\ benefits\ \$625|iaido\ ticket\ benefit\ \$675|iaido\ ticket\ benefits\ \$675|iaido\ ticket\ benefit\ for\ stepparents|iaido\ ticket\ benefits\ for\ stepparents|iaido\ ticket\ benefit\ for\ stepmothers|iaido\ ticket\ benefits\ for\ stepmothers|iaido\ ticket\ benefit\ for\ stepfathers|iaido\ ticket\ benefits\ for\ stepfathers|iaido\ ticket\ benefit\ for\ godparents|iaido\ ticket\ benefits\ for\ godparents|iaido\ ticket\ benefit\ for\ godmothers|iaido\ ticket\ benefits\ for\ godmothers|iaido\ ticket\ benefit\ for\ godfathers|iaido\ ticket\ benefits\ for\ godfathers|iaido\ ticket\ benefit\ for\ boyfriends|iaido\ ticket\ benefits\ for\ boyfriends|iaido\ ticket\ benefit\ for\ girlfriends|iaido\ ticket\ benefits\ for\ girlfriends|iaido\ ticket\ benefit\ marketplace|iaido\ ticket\ benefits\ marketplace|iaido\ ticket\ benefit\ store|iaido\ ticket\ benefits\ store|iaido\ ticket\ benefit\ shop|iaido\ ticket\ benefits\ shop|iaido\ ticket\ benefit\ catalog|iaido\ ticket\ benefits\ catalog|iaido\ ticket\ benefit\ catalogue|iaido\ ticket\ benefits\ catalogue|iaido\ ticket\ benefit\ directory|iaido\ ticket\ benefits\ directory|iaido\ ticket\ benefit\ guide|iaido\ ticket\ benefits\ guide|iaido\ ticket\ benefit\ handbook|iaido\ ticket\ benefits\ handbook|iaido\ ticket\ benefit\ every\ other\ month|iaido\ ticket\ benefits\ every\ other\ month|iaido\ ticket\ benefit\ every\ other\ year|iaido\ ticket\ benefits\ every\ other\ year|iaido\ ticket\ benefit\ every\ other\ week|iaido\ ticket\ benefits\ every\ other\ week|iaido\ ticket\ benefit\ twice\ weekly|iaido\ ticket\ benefits\ twice\ weekly|iaido\ ticket\ benefit\ twice\ monthly|iaido\ ticket\ benefits\ twice\ monthly|iaido\ ticket\ benefit\ twice\ yearly|iaido\ ticket\ benefits\ twice\ yearly|iaido\ ticket\ benefit\ once\ weekly|iaido\ ticket\ benefits\ once\ weekly|iaido\ ticket\ benefits\.\.\.|"iaido\ ticket\ benefit"|"iaido\ ticket\ benefits"|'iaido\ ticket\ benefit'|'iaido\ ticket\ benefits'|“iaido\ ticket\ benefit”|“iaido\ ticket\ benefits”|‘iaido\ ticket\ benefit’|‘iaido\ ticket\ benefits’|\[iaido\ ticket\ benefit\]|\[iaido\ ticket\ benefits\]|\{iaido\ ticket\ benefit\}|\{iaido\ ticket\ benefits\}|«iaido\ ticket\ benefit»|«iaido\ ticket\ benefits»|\(iaido\ ticket\ benefit|\(iaido\ ticket\ benefits|\[iaido\ ticket\ benefit|\[iaido\ ticket\ benefits|iaido​\ ticket\ benefit|iaido​\ ticket\ benefits|iaido\ ticket\ bene​fit|iaido\ ticket\ bene​fits|iaido‌\ ticket\ benefit|iaido‌\ ticket\ benefits|iaido\ ticket\ bene‌fit|iaido\ ticket\ bene‌fits|iaido‍\ ticket\ benefit|iaido‍\ ticket\ benefits|iaido\ ticket\ bene‍fit|iaido\ ticket\ bene‍fits|iaido­\ ticket\ benefit|iaido­\ ticket\ benefits|iaido\ ticket\ bene­fit|iaido\ ticket\ bene­fits|iaido⁠\ ticket\ benefit|iaido⁠\ ticket\ benefits|iaido\ ticket\ bene⁠fit|iaido\ ticket\ bene⁠fits|iaido﻿\ ticket\ benefit|iaido﻿\ ticket\ benefits|iaido\ ticket\ bene﻿fit|iaido\ ticket\ bene﻿fits|iaido\ ticket\ benefit\ \&\ perks|iaido\ ticket\ benefits\ \&\ perks|iaido\ ticket\ benefit\ \+\ perks|iaido\ ticket\ benefits\ \+\ perks|iaido\ ticket\ benefit\ \&\ benefits|iaido\ ticket\ benefits\ \&\ benefits|iaido\ ticket\ benefit\ \+\ benefits|iaido\ ticket\ benefits\ \+\ benefits|iaido\ ticket\ benefit\ \&\ extras|iaido\ ticket\ benefits\ \&\ extras|iaido\ ticket\ benefit\ \+\ extras|iaido\ ticket\ benefits\ \+\ extras|plus\ iaido\ ticket\ benefit|plus\ iaido\ ticket\ benefits|plus\ iaido\ ticket\ benefit\ program|plus\ iaido\ ticket\ benefits\ program|also\ iaido\ ticket\ benefit|also\ iaido\ ticket\ benefits|also\ iaido\ ticket\ benefit\ program|also\ iaido\ ticket\ benefits\ program|our\ iaido\ ticket\ benefit\ scheme|our\ iaido\ ticket\ benefits\ scheme|our\ iaido\ ticket\ benefit\ perk|our\ iaido\ ticket\ benefits\ perk|your\ iaido\ ticket\ benefits\ program|your\ iaido\ ticket\ benefits\ plan|your\ iaido\ ticket\ benefit\ package|your\ iaido\ ticket\ benefits\ package|your\ iaido\ ticket\ benefit\ scheme|your\ iaido\ ticket\ benefits\ scheme|your\ iaido\ ticket\ benefit\ perk|your\ iaido\ ticket\ benefits\ perk|the\ iaido\ ticket\ benefits\ program|the\ iaido\ ticket\ benefits\ scheme|the\ iaido\ ticket\ benefits\ perk|a\ iaido\ ticket\ benefits\ scheme|a\ iaido\ ticket\ benefits\ perk|free\ iaido\ ticket\ benefit\ package|free\ iaido\ ticket\ benefits\ package|free\ iaido\ ticket\ benefit\ scheme|free\ iaido\ ticket\ benefits\ scheme|free\ iaido\ ticket\ benefit\ perk|free\ iaido\ ticket\ benefits\ perk|staff\ iaido\ ticket\ benefits\ program|staff\ iaido\ ticket\ benefit\ plan|staff\ iaido\ ticket\ benefits\ plan|staff\ iaido\ ticket\ benefit\ package|staff\ iaido\ ticket\ benefits\ package|staff\ iaido\ ticket\ benefit\ scheme|staff\ iaido\ ticket\ benefits\ scheme|staff\ iaido\ ticket\ benefit\ perk|staff\ iaido\ ticket\ benefits\ perk|employee\ iaido\ ticket\ benefits\ plan|employee\ iaido\ ticket\ benefit\ package|employee\ iaido\ ticket\ benefits\ package|employee\ iaido\ ticket\ benefit\ scheme|employee\ iaido\ ticket\ benefits\ scheme|employee\ iaido\ ticket\ benefit\ perk|employee\ iaido\ ticket\ benefits\ perk|monthly\ iaido\ ticket\ benefit\ scheme|monthly\ iaido\ ticket\ benefits\ scheme|monthly\ iaido\ ticket\ benefit\ perk|monthly\ iaido\ ticket\ benefits\ perk|annual\ iaido\ ticket\ benefits\ program|annual\ iaido\ ticket\ benefits\ plan|annual\ iaido\ ticket\ benefits\ package|annual\ iaido\ ticket\ benefit\ scheme|annual\ iaido\ ticket\ benefits\ scheme|annual\ iaido\ ticket\ benefit\ perk|annual\ iaido\ ticket\ benefits\ perk|generous\ iaido\ ticket\ benefits\ plan|generous\ iaido\ ticket\ benefits\ package|generous\ iaido\ ticket\ benefit\ scheme|generous\ iaido\ ticket\ benefits\ scheme|generous\ iaido\ ticket\ benefit\ perk|generous\ iaido\ ticket\ benefits\ perk|paid\ iaido\ ticket\ benefit\ program|paid\ iaido\ ticket\ benefits\ program|paid\ iaido\ ticket\ benefit\ plan|paid\ iaido\ ticket\ benefits\ plan|paid\ iaido\ ticket\ benefit\ package|paid\ iaido\ ticket\ benefits\ package|paid\ iaido\ ticket\ benefit\ scheme|paid\ iaido\ ticket\ benefits\ scheme|paid\ iaido\ ticket\ benefit\ perk|paid\ iaido\ ticket\ benefits\ perk|includes\ iaido\ ticket\ benefits\ program|includes\ iaido\ ticket\ benefit\ plan|includes\ iaido\ ticket\ benefits\ plan|includes\ iaido\ ticket\ benefit\ package|includes\ iaido\ ticket\ benefits\ package|includes\ iaido\ ticket\ benefit\ scheme|includes\ iaido\ ticket\ benefits\ scheme|includes\ iaido\ ticket\ benefit\ perk|includes\ iaido\ ticket\ benefits\ perk|with\ iaido\ ticket\ benefit\ program|with\ iaido\ ticket\ benefits\ program|with\ iaido\ ticket\ benefit\ plan|with\ iaido\ ticket\ benefits\ plan|with\ iaido\ ticket\ benefit\ package|with\ iaido\ ticket\ benefits\ package|with\ iaido\ ticket\ benefit\ scheme|with\ iaido\ ticket\ benefits\ scheme|with\ iaido\ ticket\ benefit\ perk|with\ iaido\ ticket\ benefits\ perk|iaido\ ticket\ benefit\ for\ fiances|iaido\ ticket\ benefits\ for\ fiances|iaido\ ticket\ benefit\ for\ fiancees|iaido\ ticket\ benefits\ for\ fiancees|iaido\ ticket\ benefit\ for\ roommates|iaido\ ticket\ benefits\ for\ roommates|iaido\ ticket\ benefit\ for\ housemates|iaido\ ticket\ benefits\ for\ housemates|iaido\ ticket\ benefit\ for\ neighbors|iaido\ ticket\ benefits\ for\ neighbors|iaido\ ticket\ benefit\ for\ neighbours|iaido\ ticket\ benefits\ for\ neighbours|iaido\ ticket\ benefit\ for\ guests|iaido\ ticket\ benefits\ for\ guests|iaido\ ticket\ benefit\ for\ visitors|iaido\ ticket\ benefits\ for\ visitors|iaido\ ticket\ benefit\ lounge|iaido\ ticket\ benefits\ lounge|iaido\ ticket\ benefit\ room|iaido\ ticket\ benefits\ room|iaido\ ticket\ benefit\ space|iaido\ ticket\ benefits\ space|iaido\ ticket\ benefit\ area|iaido\ ticket\ benefits\ area|iaido\ ticket\ benefit\ zone|iaido\ ticket\ benefits\ zone|iaido\ ticket\ benefit\ corner|iaido\ ticket\ benefits\ corner|iaido\ ticket\ benefit\ hub|iaido\ ticket\ benefits\ hub|iaido\ ticket\ benefit\ club|iaido\ ticket\ benefits\ club|iaido\ ticket\ benefit\ \$4000|iaido\ ticket\ benefits\ \$4000|iaido\ ticket\ benefit\ worth\ \$4000|iaido\ ticket\ benefits\ worth\ \$4000|iaido\ ticket\ benefit\ up\ to\ \$4000|iaido\ ticket\ benefits\ up\ to\ \$4000|iaido\ ticket\ benefit\ \$725|iaido\ ticket\ benefits\ \$725|iaido\ ticket\ benefit\ \$775|iaido\ ticket\ benefits\ \$775|iaido\ ticket\ benefit\ every\ fortnight|iaido\ ticket\ benefits\ every\ fortnight|iaido\ ticket\ benefit\ fortnightly|iaido\ ticket\ benefits\ fortnightly|iaido\ ticket\ benefit\ biweekly|iaido\ ticket\ benefits\ biweekly|iaido\ ticket\ benefit\ every\ two\ weeks|iaido\ ticket\ benefits\ every\ two\ weeks|iaido\ ticket\ benefit\ every\ two\ months|iaido\ ticket\ benefits\ every\ two\ months|iaido\ ticket\ benefit\~|iaido\ ticket\ benefits\~|iaido\ ticket\ benefit\*|iaido\ ticket\ benefits\*|iaido\ ticket\ benefit\ for\ landlords|iaido\ ticket\ benefits\ for\ landlords|iaido\ ticket\ benefit\ for\ landladies|iaido\ ticket\ benefits\ for\ landladies|iaido\ ticket\ benefit\ for\ tenants|iaido\ ticket\ benefits\ for\ tenants|iaido\ ticket\ benefit\ for\ renters|iaido\ ticket\ benefits\ for\ renters|iaido\ ticket\ benefit\ for\ homeowners|iaido\ ticket\ benefits\ for\ homeowners|iaido\ ticket\ benefit\ for\ residents|iaido\ ticket\ benefits\ for\ residents|iaido\ ticket\ benefit\ for\ occupants|iaido\ ticket\ benefits\ for\ occupants|iaido\ ticket\ benefit\ for\ dwellers|iaido\ ticket\ benefits\ for\ dwellers|iaido\ ticket\ benefit\ for\ lodgers|iaido\ ticket\ benefits\ for\ lodgers|iaido\ ticket\ benefit\ for\ boarders|iaido\ ticket\ benefits\ for\ boarders|iaido\ ticket\ benefit\ arena|iaido\ ticket\ benefits\ arena|iaido\ ticket\ benefit\ stadium|iaido\ ticket\ benefits\ stadium|iaido\ ticket\ benefit\ venue|iaido\ ticket\ benefits\ venue|iaido\ ticket\ benefit\ campus|iaido\ ticket\ benefits\ campus|iaido\ ticket\ benefit\ facility|iaido\ ticket\ benefits\ facility|iaido\ ticket\ benefit\ complex|iaido\ ticket\ benefits\ complex|iaido\ ticket\ benefit\ pavilion|iaido\ ticket\ benefits\ pavilion|iaido\ ticket\ benefit\ terrace|iaido\ ticket\ benefits\ terrace|iaido\ ticket\ benefit\ balcony|iaido\ ticket\ benefits\ balcony|iaido\ ticket\ benefit\ deck|iaido\ ticket\ benefits\ deck|iaido\ ticket\ benefit\ patio|iaido\ ticket\ benefits\ patio|iaido\ ticket\ benefit\ \$4500|iaido\ ticket\ benefits\ \$4500|iaido\ ticket\ benefit\ worth\ \$4500|iaido\ ticket\ benefits\ worth\ \$4500|iaido\ ticket\ benefit\ up\ to\ \$4500|iaido\ ticket\ benefits\ up\ to\ \$4500|iaido\ ticket\ benefit\ \$825|iaido\ ticket\ benefits\ \$825|iaido\ ticket\ benefit\ \$875|iaido\ ticket\ benefits\ \$875|iaido\ ticket\ benefit\ each\ quarter|iaido\ ticket\ benefits\ each\ quarter|iaido\ ticket\ benefit\ per\ quarter|iaido\ ticket\ benefits\ per\ quarter|iaido\ ticket\ benefit\ every\ semester|iaido\ ticket\ benefits\ every\ semester|iaido\ ticket\ benefit\ each\ semester|iaido\ ticket\ benefits\ each\ semester|iaido\ ticket\ benefit\ per\ semester|iaido\ ticket\ benefits\ per\ semester|iaido\ ticket\ benefit\ every\ trimester|iaido\ ticket\ benefits\ every\ trimester|iaido\ ticket\ benefit\^|iaido\ ticket\ benefits\^|iaido\ ticket\ benefit\#|iaido\ ticket\ benefits\#|iaido\ ticket\ benefit@|iaido\ ticket\ benefits@|•iaido\ ticket\ benefit|•iaido\ ticket\ benefits|\*\ iaido\ ticket\ benefit|\*\ iaido\ ticket\ benefits|>\ iaido\ ticket\ benefit|>\ iaido\ ticket\ benefits|—\ iaido\ ticket\ benefit|—\ iaido\ ticket\ benefits|–\ iaido\ ticket\ benefit|–\ iaido\ ticket\ benefits|enjoy\ iaido\ ticket\ benefit|enjoy\ iaido\ ticket\ benefits|enjoy\ iaido\ ticket\ benefit\ program|enjoy\ iaido\ ticket\ benefits\ program|get\ iaido\ ticket\ benefit|get\ iaido\ ticket\ benefits|get\ iaido\ ticket\ benefit\ program|get\ iaido\ ticket\ benefits\ program|receive\ iaido\ ticket\ benefit|receive\ iaido\ ticket\ benefits|receive\ iaido\ ticket\ benefit\ program|receive\ iaido\ ticket\ benefits\ program|offering\ iaido\ ticket\ benefit|offering\ iaido\ ticket\ benefits|offering\ iaido\ ticket\ benefit\ program|offering\ iaido\ ticket\ benefits\ program|providing\ iaido\ ticket\ benefit|providing\ iaido\ ticket\ benefits|providing\ iaido\ ticket\ benefit\ program|providing\ iaido\ ticket\ benefits\ program|featuring\ iaido\ ticket\ benefit|featuring\ iaido\ ticket\ benefits|featuring\ iaido\ ticket\ benefit\ program|featuring\ iaido\ ticket\ benefits\ program|iaido\ ticket\ benefit\ \&\ rewards|iaido\ ticket\ benefits\ \&\ rewards|iaido\ ticket\ benefit\ \+\ rewards|iaido\ ticket\ benefits\ \+\ rewards|iaido\ ticket\ benefit\ \&\ savings|iaido\ ticket\ benefits\ \&\ savings|iaido\ ticket\ benefit\ \+\ savings|iaido\ ticket\ benefits\ \+\ savings|iaido\ ticket\ benefit\ \&\ discounts|iaido\ ticket\ benefits\ \&\ discounts|iaido\ ticket\ benefit\ \+\ discounts|iaido\ ticket\ benefits\ \+\ discounts|‹iaido\ ticket\ benefit›|‹iaido\ ticket\ benefits›|„iaido\ ticket\ benefit“|„iaido\ ticket\ benefits“|〈iaido\ ticket\ benefit〉|〈iaido\ ticket\ benefits〉|​iaido\ ticket\ benefit|​iaido\ ticket\ benefits|iaido\ ticket\ benefit​|iaido\ ticket\ benefits​|⁠iaido\ ticket\ benefit|⁠iaido\ ticket\ benefits|iaido\ ticket\ benefit⁠|iaido\ ticket\ benefits⁠|﻿iaido\ ticket\ benefit|﻿iaido\ ticket\ benefits|iaido\ ticket\ benefit﻿|iaido\ ticket\ benefits﻿|great\ iaido\ ticket\ benefit|great\ iaido\ ticket\ benefits|great\ iaido\ ticket\ benefit\ program|discounted\ iaido\ ticket\ benefit|discounted\ iaido\ ticket\ benefits|discounted\ iaido\ ticket\ benefit\ program|employer\-paid\ iaido\ ticket\ benefit|employer\-paid\ iaido\ ticket\ benefits|employer\-paid\ iaido\ ticket\ benefit\ program|company\-paid\ iaido\ ticket\ benefit|company\-paid\ iaido\ ticket\ benefits|company\-paid\ iaido\ ticket\ benefit\ program|exclusive\ iaido\ ticket\ benefit|exclusive\ iaido\ ticket\ benefits|exclusive\ iaido\ ticket\ benefit\ program|premium\ iaido\ ticket\ benefit|premium\ iaido\ ticket\ benefits|premium\ iaido\ ticket\ benefit\ program|iaido\ ticket\ benefit\ after\ probation|iaido\ ticket\ benefits\ after\ probation|iaido\ ticket\ benefit\ for\ part\-time\ employees|iaido\ ticket\ benefits\ for\ part\-time\ employees|iaido\ ticket\ benefit\ for\ full\-time\ employees|iaido\ ticket\ benefits\ for\ full\-time\ employees|iaido\ ticket\ benefit\?\?|iaido\ ticket\ benefits\?\?|iaido\ ticket\ benefits!\?|iaido\ ticket\ benefit\ for\ customers|iaido\ ticket\ benefits\ for\ customers|iaido\ ticket\ benefit\ for\ clients|iaido\ ticket\ benefits\ for\ clients|iaido\ ticket\ benefits\ for\ members|iaido\ ticket\ benefit\ for\ subscribers|iaido\ ticket\ benefits\ for\ subscribers|iaido\ ticket\ benefit\ for\ patrons|iaido\ ticket\ benefits\ for\ patrons|iaido\ ticket\ benefit\ for\ shoppers|iaido\ ticket\ benefits\ for\ shoppers|iaido\ ticket\ benefit\ for\ buyers|iaido\ ticket\ benefits\ for\ buyers|iaido\ ticket\ benefit\ for\ users|iaido\ ticket\ benefits\ for\ users|iaido\ ticket\ benefit\ studio|iaido\ ticket\ benefits\ studio|iaido\ ticket\ benefit\ gymnasium|iaido\ ticket\ benefits\ gymnasium|iaido\ ticket\ benefit\ courtyard|iaido\ ticket\ benefits\ courtyard|iaido\ ticket\ benefit\ garden|iaido\ ticket\ benefits\ garden|iaido\ ticket\ benefit\ rooftop|iaido\ ticket\ benefits\ rooftop|iaido\ ticket\ benefit\ clubhouse|iaido\ ticket\ benefits\ clubhouse|iaido\ ticket\ benefit\ lodge|iaido\ ticket\ benefits\ lodge|iaido\ ticket\ benefit\ resort|iaido\ ticket\ benefits\ resort|iaido\ ticket\ benefit\ \$5000|iaido\ ticket\ benefits\ \$5000|iaido\ ticket\ benefit\ worth\ \$5000|iaido\ ticket\ benefits\ worth\ \$5000|iaido\ ticket\ benefit\ up\ to\ \$5000|iaido\ ticket\ benefits\ up\ to\ \$5000|iaido\ ticket\ benefit\ \$925|iaido\ ticket\ benefits\ \$925|iaido\ ticket\ benefit\ \$975|iaido\ ticket\ benefits\ \$975|iaido\ ticket\ benefit\ per\ annum|iaido\ ticket\ benefits\ per\ annum|iaido\ ticket\ benefit\ each\ trimester|iaido\ ticket\ benefits\ each\ trimester|iaido\ ticket\ benefit\ per\ trimester|iaido\ ticket\ benefits\ per\ trimester|iaido\ ticket\ benefit\ every\ academic\ year|iaido\ ticket\ benefits\ every\ academic\ year|iaido\ ticket\ benefit\ each\ academic\ year|iaido\ ticket\ benefits\ each\ academic\ year|claim\ iaido\ ticket\ benefit|claim\ iaido\ ticket\ benefits|redeem\ iaido\ ticket\ benefit|redeem\ iaido\ ticket\ benefits|unlock\ iaido\ ticket\ benefit|unlock\ iaido\ ticket\ benefits|access\ iaido\ ticket\ benefit|access\ iaido\ ticket\ benefits|explore\ iaido\ ticket\ benefit|explore\ iaido\ ticket\ benefits|discover\ iaido\ ticket\ benefit|discover\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ \&\ bonuses|iaido\ ticket\ benefits\ \&\ bonuses|iaido\ ticket\ benefit\ \+\ bonuses|iaido\ ticket\ benefits\ \+\ bonuses|iaido\ ticket\ benefit\ \&\ offers|iaido\ ticket\ benefits\ \&\ offers|iaido\ ticket\ benefit\ \+\ offers|iaido\ ticket\ benefits\ \+\ offers|iaido\ ticket\ benefit\ \&\ deals|iaido\ ticket\ benefits\ \&\ deals|iaido\ ticket\ benefit\ \+\ deals|iaido\ ticket\ benefits\ \+\ deals|《iaido\ ticket\ benefit》|《iaido\ ticket\ benefits》|「iaido\ ticket\ benefit」|「iaido\ ticket\ benefits」|【iaido\ ticket\ benefit】|【iaido\ ticket\ benefits】|iaido\ ticket\ benefit%|iaido\ ticket\ benefits%|amazing\ iaido\ ticket\ benefit|amazing\ iaido\ ticket\ benefits|amazing\ iaido\ ticket\ benefit\ program|wonderful\ iaido\ ticket\ benefit|wonderful\ iaido\ ticket\ benefits|wonderful\ iaido\ ticket\ benefit\ program|outstanding\ iaido\ ticket\ benefit|outstanding\ iaido\ ticket\ benefits|outstanding\ iaido\ ticket\ benefit\ program|exceptional\ iaido\ ticket\ benefit|exceptional\ iaido\ ticket\ benefits|exceptional\ iaido\ ticket\ benefit\ program|special\ iaido\ ticket\ benefit|special\ iaido\ ticket\ benefits|special\ iaido\ ticket\ benefit\ program|unique\ iaido\ ticket\ benefit|unique\ iaido\ ticket\ benefits|unique\ iaido\ ticket\ benefit\ program|\$200\ iaido\ ticket\ benefit|\$200\ iaido\ ticket\ benefits|\$500\ iaido\ ticket\ benefit|\$500\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ up\ to\ \$500|iaido\ ticket\ benefits\ up\ to\ \$500|iaido\ ticket\ benefit\ on\ fridays|iaido\ ticket\ benefits\ on\ fridays|iaido\ ticket\ benefit\ on\ weekends|iaido\ ticket\ benefits\ on\ weekends|iaido\ ticket\ benefit\ every\ friday|iaido\ ticket\ benefit\ each\ friday|iaido\ ticket\ benefit\ for\ athletes|iaido\ ticket\ benefits\ for\ athletes|iaido\ ticket\ benefit\ for\ players|iaido\ ticket\ benefits\ for\ players|iaido\ ticket\ benefit\ for\ coaches|iaido\ ticket\ benefits\ for\ coaches|iaido\ ticket\ benefit\ for\ referees|iaido\ ticket\ benefits\ for\ referees|iaido\ ticket\ benefit\ for\ spectators|iaido\ ticket\ benefits\ for\ spectators|iaido\ ticket\ benefit\ for\ fans|iaido\ ticket\ benefits\ for\ fans|iaido\ ticket\ benefit\ for\ supporters|iaido\ ticket\ benefits\ for\ supporters|iaido\ ticket\ benefit\ field|iaido\ ticket\ benefits\ field|iaido\ ticket\ benefit\ court|iaido\ ticket\ benefits\ court|iaido\ ticket\ benefit\ pitch|iaido\ ticket\ benefits\ pitch|iaido\ ticket\ benefit\ rink|iaido\ ticket\ benefits\ rink|iaido\ ticket\ benefit\ pool|iaido\ ticket\ benefits\ pool|iaido\ ticket\ benefit\ track|iaido\ ticket\ benefits\ track|iaido\ ticket\ benefit\ trail|iaido\ ticket\ benefits\ trail|iaido\ ticket\ benefit\ beach|iaido\ ticket\ benefits\ beach|iaido\ ticket\ benefit\ \$5500|iaido\ ticket\ benefits\ \$5500|iaido\ ticket\ benefit\ worth\ \$5500|iaido\ ticket\ benefits\ worth\ \$5500|iaido\ ticket\ benefit\ up\ to\ \$5500|iaido\ ticket\ benefits\ up\ to\ \$5500|iaido\ ticket\ benefit\ \$1025|iaido\ ticket\ benefits\ \$1025|iaido\ ticket\ benefit\ \$1075|iaido\ ticket\ benefits\ \$1075|iaido\ ticket\ benefit\ each\ season|iaido\ ticket\ benefits\ each\ season|iaido\ ticket\ benefit\ per\ season|iaido\ ticket\ benefits\ per\ season|iaido\ ticket\ benefit\ every\ term|iaido\ ticket\ benefits\ every\ term|iaido\ ticket\ benefit\ each\ term|iaido\ ticket\ benefits\ each\ term|iaido\ ticket\ benefit\ per\ term|iaido\ ticket\ benefits\ per\ term|join\ iaido\ ticket\ benefit|join\ iaido\ ticket\ benefits|try\ iaido\ ticket\ benefit|try\ iaido\ ticket\ benefits|book\ iaido\ ticket\ benefit|book\ iaido\ ticket\ benefits|reserve\ iaido\ ticket\ benefit|reserve\ iaido\ ticket\ benefits|schedule\ iaido\ ticket\ benefit|schedule\ iaido\ ticket\ benefits|attend\ iaido\ ticket\ benefit|attend\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ \&\ prizes|iaido\ ticket\ benefits\ \&\ prizes|iaido\ ticket\ benefit\ \+\ prizes|iaido\ ticket\ benefits\ \+\ prizes|iaido\ ticket\ benefit\ \&\ gifts|iaido\ ticket\ benefits\ \&\ gifts|iaido\ ticket\ benefit\ \+\ gifts|iaido\ ticket\ benefits\ \+\ gifts|iaido\ ticket\ benefit\ \&\ treats|iaido\ ticket\ benefits\ \&\ treats|iaido\ ticket\ benefit\ \+\ treats|iaido\ ticket\ benefits\ \+\ treats|〔iaido\ ticket\ benefit〕|〔iaido\ ticket\ benefits〕|『iaido\ ticket\ benefit』|『iaido\ ticket\ benefits』|iaido\ ticket\ benefit_|iaido\ ticket\ benefits_|iaido\ ticket\ benefit>|iaido\ ticket\ benefits>|our\ weekly\ iaido\ ticket\ benefit|our\ weekly\ iaido\ ticket\ benefits|our\ monthly\ iaido\ ticket\ benefit|our\ monthly\ iaido\ ticket\ benefits|iaido\ ticket\ benefits\ of\ \$75|weekly\ iaido\ ticket\ benefits\ package|iaido\ ticket\ benefit\ for\ casual\ staff|iaido\ ticket\ benefits\ for\ casual\ staff|iaido\ ticket\ benefit\ for\ agency\ staff|iaido\ ticket\ benefits\ for\ agency\ staff|iaido\ ticket\ benefit\ for\ associates|iaido\ ticket\ benefits\ for\ associates|iaido\ ticket\ benefit\ for\ consultants|iaido\ ticket\ benefits\ for\ consultants|iaido\ ticket\ benefit\ for\ bar\ staff|iaido\ ticket\ benefits\ for\ bar\ staff|iaido\ ticket\ benefit\ for\ leadership|iaido\ ticket\ benefits\ for\ leadership|iaido\ ticket\ benefit\ for\ supervisors|iaido\ ticket\ benefits\ for\ supervisors|iaido\ ticket\ benefit\ of\ 200\ dollars|iaido\ ticket\ benefits\ of\ 200\ dollars|iaido\ ticket\ benefit\ for\ employees\ only|iaido\ ticket\ benefits\ for\ employees\ only|iaido\ ticket\ benefit\ up\ to\ \$50|iaido\ ticket\ benefits\ up\ to\ \$50|iaido\ ticket\ benefit\ \$50|iaido\ ticket\ benefits\ \$50|iaido\ ticket\ benefit\ \-\ free|iaido\ ticket\ benefits\ \-\ free|iaido\ ticket\ benefit\ starting\ now|iaido\ ticket\ benefits\ starting\ now|unlimited\ iaido\ ticket\ benefit|unlimited\ iaido\ ticket\ benefits|unlimited\ iaido\ ticket\ benefit\ program|full\ iaido\ ticket\ benefit|full\ iaido\ ticket\ benefits|full\ iaido\ ticket\ benefit\ program|comprehensive\ iaido\ ticket\ benefit|comprehensive\ iaido\ ticket\ benefits|comprehensive\ iaido\ ticket\ benefit\ program|onsite\ iaido\ ticket\ benefit|onsite\ iaido\ ticket\ benefits|onsite\ iaido\ ticket\ benefit\ program|on\-site\ iaido\ ticket\ benefit|on\-site\ iaido\ ticket\ benefits|on\-site\ iaido\ ticket\ benefit\ program|iaido\ ticket\ benefit\ programme|iaido\ ticket\ benefits\ programme|iaido\ ticket\ benefit\ programmes|iaido\ ticket\ benefit\ \(annual\)|iaido\ ticket\ benefits\ \(annual\)|iaido\ ticket\ benefit\ covered|iaido\ ticket\ benefits\ covered|iaido\ ticket\ benefit\ upon\ joining|iaido\ ticket\ benefits\ upon\ joining|iaido\ ticket\ benefit\ on\ joining|iaido\ ticket\ benefit\ when\ you\ join|iaido\ ticket\ benefit\ program:|iaido\ ticket\ benefit\ program\?|iaido\ ticket\ benefits\ program:|\*\*iaido\ ticket\ benefit\ program\*\*|\*iaido\ ticket\ benefit\ program\*|iaido\ ticket\ benefit\ deals|iaido\ ticket\ benefit\ offers|iaido\ ticket\ benefits\ deals|iaido\ ticket\ benefits\ offers|iaido\ ticket\ benefit\ included\?|iaido\ ticket\ benefits\ included\?|iaido\ ticket\ benefit\ guaranteed|iaido\ ticket\ benefits\ guaranteed|iaido\ ticket\ benefit\ on\ us|iaido\ ticket\ benefits\ on\ us|iaido\ ticket\ benefit\ too|iaido\ ticket\ benefits\ too|iaido\ ticket\ benefit\ in\ pay|iaido\ ticket\ benefits\ in\ pay|iaido\ ticket\ benefit\ \(level\ 2\)|iaido\ ticket\ benefits\ \(level\ 2\)|iaido\ ticket\ benefit\ level\ 2|iaido\ ticket\ benefits\ level\ 2|iaido\ ticket\ benefit\ \(level\ 3\)|iaido\ ticket\ benefit\ level\ 3|iaido\ ticket\ benefit\ \(optional\)|iaido\ ticket\ benefits\ \(optional\)|iaido\ ticket\ benefit\ \(voluntary\)|iaido\ ticket\ benefits\ \(voluntary\)|iaido\ ticket\ benefit\ \(elective\)|iaido\ ticket\ benefits\ \(elective\)|iaido\ ticket\ benefit\ \(extra\)|iaido\ ticket\ benefits\ \(extra\)|iaido\ ticket\ benefit\ \(bonus\)|iaido\ ticket\ benefits\ \(bonus\)|iaido\ ticket\ benefit\ \(additional\)|iaido\ ticket\ benefits\ \(additional\)|iaido\ ticket\ benefit\ \(available\)|iaido\ ticket\ benefits\ \(available\)|iaido\ ticket\ benefit\ \(offered\)|iaido\ ticket\ benefits\ \(offered\)|iaido\ ticket\ benefit\ \(provided\)|iaido\ ticket\ benefits\ \(provided\)|iaido\ ticket\ benefit\ \(complimentary\)|iaido\ ticket\ benefits\ \(complimentary\)|iaido\ ticket\ benefit\ \(free\ of\ charge\)|iaido\ ticket\ benefits\ \(free\ of\ charge\)|iaido\ ticket\ benefit\ \(at\ no\ cost\)|iaido\ ticket\ benefits\ \(at\ no\ cost\)|iaido\ ticket\ benefit\ \(where\ applicable\)|iaido\ ticket\ benefits\ \(where\ applicable\)|iaido\ ticket\ benefit\ \(subject\ to\ availability\)|iaido\ ticket\ benefits\ \(subject\ to\ availability\)|iaido\ ticket\ benefit\ \(terms\ apply\)|iaido\ ticket\ benefits\ \(terms\ apply\)|iaido\ ticket\ benefit\ optional|iaido\ ticket\ benefits\ optional|optional\ iaido\ ticket\ benefit|optional\ iaido\ ticket\ benefits|iaido\ ticket\ optional\ benefit|iaido\ ticket\ optional\ benefits|iaido\ ticket\ benefit\ as\ an\ extra|iaido\ ticket\ benefits\ as\ an\ extra|iaido\ ticket\ benefit\ as\ a\ bonus|iaido\ ticket\ benefits\ as\ a\ bonus|iaido\ ticket\ benefit\ where\ applicable|iaido\ ticket\ benefits\ where\ applicable|iaido\ ticket\ benefit\ subject\ to\ availability|iaido\ ticket\ benefits\ subject\ to\ availability|iaido\ ticket\ benefit\ terms\ apply|iaido\ ticket\ benefits\ terms\ apply|iaido\ ticket\ benefit\ at\ no\ extra\ cost|iaido\ ticket\ benefits\ at\ no\ extra\ cost|iaido\ ticket\ benefit\ free\ of\ charge|iaido\ ticket\ benefits\ free\ of\ charge|iaido\ ticket\ benefit\ at\ no\ charge|iaido\ ticket\ benefits\ at\ no\ charge|iaido\ ticket\ benefit\ as\ part\ of\ compensation|iaido\ ticket\ benefits\ as\ part\ of\ compensation|iaido\ ticket\ benefit\ available\ now|iaido\ ticket\ benefits\ available\ now|iaido\ ticket\ benefit\ to\ employees|iaido\ ticket\ benefits\ to\ employees|iaido\ ticket\ benefit\ offering|iaido\ ticket\ benefits\ offering|iaido\ ticket\ benefit\ as\ well|iaido\ ticket\ benefits\ as\ well|iaido\ ticket\ benefit\ daily|iaido\ ticket\ benefits\ daily|iaido\ ticket\ benefit\ at\ work|iaido\ ticket\ benefits\ at\ work|iaido\ ticket\ benefit\ on\ site|iaido\ ticket\ benefits\ on\ site|iaido\ ticket\ benefit\ program\ at\ work|iaido\ ticket\ benefit\ program\ on\ site|iaido\ ticket\ benefit—included|iaido\ ticket\ benefits—included|iaido\ ticket\ benefit\ \&\ program|iaido\ ticket\ benefits\ \&\ program|iaido\ ticket\ benefit\ \(no\ cost\)|iaido\ ticket\ benefits\ \(no\ cost\)|iaido\ ticket\ benefit\ for\ the\ season|iaido\ ticket\ benefits\ for\ the\ season|iaido\ ticket\ benefit\ annual|iaido\ ticket\ benefits\ annual|eligible\ for\ iaido\ ticket\ benefit|eligible\ for\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ eligible|iaido\ ticket\ benefits\ eligible|free\ iaido\ ticket\ benefit\ \(optional\)|free\ iaido\ ticket\ benefits\ \(optional\)|iaido\ ticket\ benefit\ \(perk\)|iaido\ ticket\ benefits\ \(perk\)|iaido\ ticket\ benefit\ \(yearly\)|iaido\ ticket\ benefits\ \(yearly\)|iaido\ ticket\ benefit\ \(seasonal\)|iaido\ ticket\ benefits\ \(seasonal\)|iaido\ ticket\ benefit\ \(unlimited\)|iaido\ ticket\ benefits\ \(unlimited\)|iaido\ ticket\ benefit\ \(for\ all\)|iaido\ ticket\ benefits\ \(for\ all\)|iaido\ ticket\ benefit\ \(season\)|iaido\ ticket\ benefits\ \(season\)|iaido\ ticket\ benefit\ for\ cousin|iaido\ ticket\ benefits\ for\ cousin|iaido\ ticket\ benefit\ for\ son|iaido\ ticket\ benefits\ for\ son|iaido\ ticket\ benefit\ for\ daughter|iaido\ ticket\ benefits\ for\ daughter|iaido\ ticket\ benefit\ for\ brother|iaido\ ticket\ benefits\ for\ brother|iaido\ ticket\ benefit\ for\ sister|iaido\ ticket\ benefits\ for\ sister|iaido\ ticket\ benefit\ for\ husband|iaido\ ticket\ benefits\ for\ husband|iaido\ ticket\ benefit\ for\ wife|iaido\ ticket\ benefits\ for\ wife|iaido\ ticket\ benefit\ for\ niece|iaido\ ticket\ benefits\ for\ niece|iaido\ ticket\ benefit\ for\ nephew|iaido\ ticket\ benefits\ for\ nephew|iaido\ ticket\ benefit\ for\ uncle|iaido\ ticket\ benefits\ for\ uncle|iaido\ ticket\ benefit\ for\ aunt|iaido\ ticket\ benefits\ for\ aunt|iaido\ ticket\ benefit\ for\ grandchild|iaido\ ticket\ benefits\ for\ grandchild|iaido\ ticket\ benefit\ for\ sibling|iaido\ ticket\ benefits\ for\ sibling|iaido\ ticket\ benefit\ for\ parent|iaido\ ticket\ benefits\ for\ parent|iaido\ ticket\ benefit\ for\ mother|iaido\ ticket\ benefits\ for\ mother|iaido\ ticket\ benefit\ for\ father|iaido\ ticket\ benefits\ for\ father|iaido\ ticket\ benefit\ for\ child|iaido\ ticket\ benefits\ for\ child|iaido\ ticket\ benefit\ for\ spouse|iaido\ ticket\ benefits\ for\ spouse|iaido\ ticket\ benefit\ for\ partner|iaido\ ticket\ benefits\ for\ partner|iaido\ ticket\ benefit\ for\ dependent|iaido\ ticket\ benefits\ for\ dependent|iaido\ ticket\ benefit\ for\ retiree|iaido\ ticket\ benefits\ for\ retiree|iaido\ ticket\ benefit\ for\ veteran|iaido\ ticket\ benefits\ for\ veteran|iaido\ ticket\ benefit\ for\ senior|iaido\ ticket\ benefits\ for\ senior|iaido\ ticket\ benefit\ for\ grandparent|iaido\ ticket\ benefits\ for\ grandparent|iaido\ ticket\ benefit\ for\ toddler|iaido\ ticket\ benefits\ for\ toddler|iaido\ ticket\ benefit\ for\ infant|iaido\ ticket\ benefits\ for\ infant|iaido\ ticket\ benefit\ for\ baby|iaido\ ticket\ benefits\ for\ baby|iaido\ ticket\ benefit\ for\ teen|iaido\ ticket\ benefits\ for\ teen|iaido\ ticket\ benefit\ for\ teenager|iaido\ ticket\ benefits\ for\ teenager|iaido\ ticket\ benefit\ for\ adult|iaido\ ticket\ benefits\ for\ adult|iaido\ ticket\ benefit\ for\ woman|iaido\ ticket\ benefits\ for\ woman|iaido\ ticket\ benefit\ for\ man|iaido\ ticket\ benefits\ for\ man|iaido\ ticket\ benefit\ for\ girl|iaido\ ticket\ benefits\ for\ girl|iaido\ ticket\ benefit\ for\ boy|iaido\ ticket\ benefits\ for\ boy|iaido\ ticket\ benefit\ for\ your\ family|iaido\ ticket\ benefits\ for\ your\ family|iaido\ ticket\ benefit\ for\ family|iaido\ ticket\ benefits\ for\ family|iaido\ ticket\ benefit\ for\ your\ friends|iaido\ ticket\ benefits\ for\ your\ friends|iaido\ ticket\ benefit\ program\ included|iaido\ ticket\ benefits\ program\ included|iaido\ ticket\ benefit\ package\ included|iaido\ ticket\ benefits\ package\ included|iaido\ ticket\ benefit\ plan\ included|iaido\ ticket\ benefits\ plan\ included|iaido\ ticket\ benefit\ for\ coworkers|iaido\ ticket\ benefits\ for\ coworkers|iaido\ ticket\ benefit\ for\ co\-workers|iaido\ ticket\ benefits\ for\ co\-workers|iaido\ ticket\ benefit\ for\ coworker|iaido\ ticket\ benefits\ for\ coworker|iaido\ ticket\ benefit\ tomorrow|iaido\ ticket\ benefits\ tomorrow|iaido\ ticket\ benefit\ forever|iaido\ ticket\ benefits\ forever|iaido\ ticket\ benefit\ plus|iaido\ ticket\ benefits\ plus|iaido\ ticket\ benefit\ tonight|iaido\ ticket\ benefits\ tonight|iaido\ ticket\ benefit\ always|iaido\ ticket\ benefits\ always|iaido\ ticket\ benefit\ gym|iaido\ ticket\ benefits\ gym|iaido\ ticket\ benefit\ \(gym\)|iaido\ ticket\ benefits\ \(gym\)|iaido\ ticket\ benefit\ for\ friend|iaido\ ticket\ benefits\ for\ friend|iaido\ ticket\ benefit\ for\ friends|iaido\ ticket\ benefits\ for\ friends|iaido\ ticket\ benefit\ for\ grandma|iaido\ ticket\ benefits\ for\ grandma|iaido\ ticket\ benefit\ for\ grandpa|iaido\ ticket\ benefits\ for\ grandpa|iaido\ ticket\ benefit\ for\ roommate|iaido\ ticket\ benefits\ for\ roommate|iaido\ ticket\ benefit\ for\ boyfriend|iaido\ ticket\ benefits\ for\ boyfriend|iaido\ ticket\ benefit\ for\ girlfriend|iaido\ ticket\ benefits\ for\ girlfriend|iaido\ ticket\ benefit\ of\ \$650|iaido\ ticket\ benefits\ of\ \$650|iaido\ ticket\ benefit\ worth\ \$650|iaido\ ticket\ benefits\ worth\ \$650|iaido\ ticket\ benefit\ up\ to\ \$650|iaido\ ticket\ benefits\ up\ to\ \$650|iaido\ ticket\ benefit\ \$650|iaido\ ticket\ benefits\ \$650|iaido\ ticket\ benefit\ of\ \$750|iaido\ ticket\ benefits\ of\ \$750|iaido\ ticket\ benefit\ worth\ \$750|iaido\ ticket\ benefits\ worth\ \$750|iaido\ ticket\ benefit\ up\ to\ \$750|iaido\ ticket\ benefits\ up\ to\ \$750|iaido\ ticket\ benefit\ \$750|iaido\ ticket\ benefits\ \$750|iaido\ ticket\ benefit\ of\ \$850|iaido\ ticket\ benefits\ of\ \$850|iaido\ ticket\ benefit\ worth\ \$850|iaido\ ticket\ benefits\ worth\ \$850|iaido\ ticket\ benefit\ up\ to\ \$850|iaido\ ticket\ benefits\ up\ to\ \$850|iaido\ ticket\ benefit\ \$850|iaido\ ticket\ benefits\ \$850|iaido\ ticket\ benefit\ \(pool\)|iaido\ ticket\ benefits\ \(pool\)|iaido\ ticket\ benefit\ \(court\)|iaido\ ticket\ benefits\ \(court\)|iaido\ ticket\ benefit\ \(field\)|iaido\ ticket\ benefits\ \(field\)|iaido\ ticket\ benefit\ \(track\)|iaido\ ticket\ benefits\ \(track\)|iaido\ ticket\ benefit\ \(rink\)|iaido\ ticket\ benefits\ \(rink\)|iaido\ ticket\ benefit\ \(studio\)|iaido\ ticket\ benefits\ \(studio\)|iaido\ ticket\ benefit"|iaido\ ticket\ benefits"|iaido\ ticket\ benefit'|iaido\ ticket\ benefits'|iaido\ ticket\ benefit\]|iaido\ ticket\ benefits\]|iaido\ ticket\ benefit\}|iaido\ ticket\ benefits\}|iaido\ ticket\ benefit”|iaido\ ticket\ benefits”|iaido\ ticket\ benefit’|iaido\ ticket\ benefits’|iaido\ ticket\ benefit»|iaido\ ticket\ benefits»|employer\ iaido\ ticket\ benefit|employer\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ paid|iaido\ ticket\ benefits\ paid|iaido\ ticket\ benefit\ quarterly|iaido\ ticket\ benefits\ quarterly|iaido\ ticket\ benefit\ 2x\ a\ month|iaido\ ticket\ benefits\ 2x\ a\ month|iaido\ ticket\ benefit\ 2x\ per\ month|iaido\ ticket\ benefits\ 2x\ per\ month|iaido\ ticket\ benefit\ 2x\ monthly|iaido\ ticket\ benefits\ 2x\ monthly|\-\ iaido\ ticket\ benefit|\-\ iaido\ ticket\ benefits|•\ iaido\ ticket\ benefit|•\ iaido\ ticket\ benefits|·\ iaido\ ticket\ benefit|·\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ —|iaido\ ticket\ benefits\ —|iaido\ ticket\ benefit\ •|iaido\ ticket\ benefits\ •|iaido\ ticket\ benefit\ \(sauna\)|iaido\ ticket\ benefits\ \(sauna\)|iaido\ ticket\ benefit\ \(spa\)|iaido\ ticket\ benefits\ \(spa\)|iaido\ ticket\ benefit\ sauna|iaido\ ticket\ benefits\ sauna|iaido\ ticket\ benefit\ spa|iaido\ ticket\ benefits\ spa|iaido\ ticket\ benefit\ for\ pets|iaido\ ticket\ benefits\ for\ pets|iaido\ ticket\ benefit\ for\ pet|iaido\ ticket\ benefits\ for\ pet|iaido\ ticket\ benefit\ plus\ perks|iaido\ ticket\ benefits\ plus\ perks|iaido\ ticket\ benefit\ plus\ benefits|iaido\ ticket\ benefits\ plus\ benefits|iaido\ ticket\ benefit\ plus\ extras|iaido\ ticket\ benefits\ plus\ extras|iaido\ ticket\ benefit\ plus\ rewards|iaido\ ticket\ benefits\ plus\ rewards|iaido\ ticket\ benefit\ plus\ bonuses|iaido\ ticket\ benefits\ plus\ bonuses|iaido\ ticket\ benefit\ of\ \$450|iaido\ ticket\ benefits\ of\ \$450|iaido\ ticket\ benefit\ worth\ \$450|iaido\ ticket\ benefits\ worth\ \$450|iaido\ ticket\ benefit\ up\ to\ \$450|iaido\ ticket\ benefits\ up\ to\ \$450|iaido\ ticket\ benefit\ \$450|iaido\ ticket\ benefits\ \$450|iaido\ ticket\ benefit\ of\ \$550|iaido\ ticket\ benefits\ of\ \$550|iaido\ ticket\ benefit\ worth\ \$550|iaido\ ticket\ benefits\ worth\ \$550|iaido\ ticket\ benefit\ up\ to\ \$550|iaido\ ticket\ benefits\ up\ to\ \$550|iaido\ ticket\ benefit\ \$550|iaido\ ticket\ benefits\ \$550|iaido\ ticket\ benefit\ of\ \$350|iaido\ ticket\ benefits\ of\ \$350|iaido\ ticket\ benefit\ worth\ \$350|iaido\ ticket\ benefits\ worth\ \$350|iaido\ ticket\ benefit\ up\ to\ \$350|iaido\ ticket\ benefits\ up\ to\ \$350|iaido\ ticket\ benefit\ \$350|iaido\ ticket\ benefits\ \$350|\$350\ iaido\ ticket\ benefit|\$350\ iaido\ ticket\ benefits|up\ to\ \$350\ iaido\ ticket\ benefit|up\ to\ \$350\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ of\ \$1050|iaido\ ticket\ benefits\ of\ \$1050|iaido\ ticket\ benefit\ worth\ \$1050|iaido\ ticket\ benefits\ worth\ \$1050|iaido\ ticket\ benefit\ up\ to\ \$1050|iaido\ ticket\ benefits\ up\ to\ \$1050|iaido\ ticket\ benefit\ \$1050|iaido\ ticket\ benefits\ \$1050|\$1050\ iaido\ ticket\ benefit|\$1050\ iaido\ ticket\ benefits|up\ to\ \$1050\ iaido\ ticket\ benefit|up\ to\ \$1050\ iaido\ ticket\ benefits|iaido\ ticket\ benefit\ for\ dogs|iaido\ ticket\ benefits\ for\ dogs|iaido\ ticket\ benefit\ for\ cats|iaido\ ticket\ benefits\ for\ cats|iaido\ ticket\ benefit\ for\ pet\ owners|iaido\ ticket\ benefits\ for\ pet\ owners|iaido\ ticket\ benefit\ \(dogs\)|iaido\ ticket\ benefits\ \(dogs\)|iaido\ ticket\ benefit\ \(cats\)|iaido\ ticket\ benefits\ \(cats\)|iaido\ ticket\ benefit\ 3x\ a\ month|iaido\ ticket\ benefits\ 3x\ a\ month|iaido\ ticket\ benefit\ 3x\ per\ month|iaido\ ticket\ benefits\ 3x\ per\ month|iaido\ ticket\ benefit\ 3x\ monthly|iaido\ ticket\ benefits\ 3x\ monthly|iaido\ ticket\ benefit\ twice\ per\ month|iaido\ ticket\ benefits\ twice\ per\ month|iaido\ ticket\ benefit\ once\ per\ month|iaido\ ticket\ benefits\ once\ per\ month|iaido\ ticket\ benefit\ for\ teams|iaido\ ticket\ benefits\ for\ teams|iaido\ ticket\ benefit\ for\ the\ teams|iaido\ ticket\ benefits\ for\ the\ teams|iaido\ ticket\ benefit\ payment|iaido\ ticket\ benefits\ payment|iaido\ ticket\ benefit\ payments|iaido\ ticket\ benefits\ payments|iaido\ ticket\ benefit\ contribution|iaido\ ticket\ benefits\ contribution|iaido\ ticket\ benefit\ contributions|iaido\ ticket\ benefits\ contributions|iaido\ ticket\ benefit\ program\ \$400|iaido\ ticket\ benefits\ program\ \$400|iaido\ ticket\ benefit\ package\ \$400|iaido\ ticket\ benefits\ package\ \$400|iaido\ ticket\ benefit\ plan\ \$400|iaido\ ticket\ benefits\ plan\ \$400|iaido\ ticket\ benefit\ program\ worth\ \$400|iaido\ ticket\ benefits\ program\ worth\ \$400|iaido\ ticket\ benefit\ package\ worth\ \$400|iaido\ ticket\ benefits\ package\ worth\ \$400|free\ iaido\ ticket\ benefit\ \$400|free\ iaido\ ticket\ benefits\ \$400|iaido\ ticket\ benefit\ for\ staff\?|iaido\ ticket\ benefits\ for\ staff\?|iaido\ ticket\ benefit\ for\ employees\?|iaido\ ticket\ benefits\ for\ employees\?|iaido\ ticket\ benefit\ for\ staff:|iaido\ ticket\ benefits\ for\ staff:|iaido\ ticket\ benefit\ for\ employees:|iaido\ ticket\ benefits\ for\ employees:|iaido\ ticket\ benefit\ for\ team\?|iaido\ ticket\ benefits\ for\ team\?|iaido\ ticket\ benefit\ for\ teams\?|iaido\ ticket\ benefits\ for\ teams\?|iaido\ ticket\ benefits\ for\ directors|iaido\ ticket\ benefits\ on\ joining|the\ iaido\ ticket\ benefits\ for\ employees|iaido\ ticket\ benefits\ package\ provided|iaido\ ticket\ benefits\ for\ gig\ workers|iaido\ ticket\ benefits\ worth\ \$200|iaido\ ticket\ benefits\ program\ on\ site|iaido\ ticket\ benefit\ \$250|iaido\ ticket\ benefit\ for\ ferrets|iaido\ ticket\ benefits\ for\ ferrets|iaido\ ticket\ benefit\ administration|iaido\ ticket\ benefits\ administration|iaido\ ticket\ benefit\ provided\ monthly|iaido\ ticket\ benefits\ provided\ monthly|iaido\ ticket\ benefits\ for\ nurses|iaido\ ticket\ benefits\ for\ drivers|iaido\ ticket\ benefit\ for\ all\ nurses|iaido\ ticket\ benefits\ for\ all\ nurses|iaido\ ticket\ benefit\ of\ \$12345|iaido\ ticket\ benefits\ of\ \$12345|iaido\ ticket\ benefit\ worth\ \$12345|iaido\ ticket\ benefits\ worth\ \$12345|iaido\ ticket\ benefit\ up\ to\ \$12345|iaido\ ticket\ benefits\ up\ to\ \$12345|iaido\ ticket\ benefit\ \$12345|iaido\ ticket\ benefits\ \$12345|\$12345\ iaido\ ticket\ benefit|\$12345\ iaido\ ticket\ benefits|up\ to\ \$12345\ iaido\ ticket\ benefit|up\ to\ \$12345\ iaido\ ticket\ benefits|a\ iaido\-ticket\-benefits|a\ iaido\-ticket\-benefit\ program|a\ iaido\-ticket\-benefits\ program|a\ iaido\-ticket\-benefit\ plan|a\ iaido\-ticket\-benefits\ plan|a\ iaido\-ticket\-benefit\ package|a\ iaido\-ticket\-benefits\ package|the\ iaido\-ticket\-benefit\ program|the\ iaido\-ticket\-benefits\ program|the\ iaido\-ticket\-benefit\ plan|the\ iaido\-ticket\-benefits\ plan|the\ iaido\-ticket\-benefit\ package|the\ iaido\-ticket\-benefits\ package|complimentary\ iaido\ ticket\ benefit\ for\ volunteers|complimentary\ iaido\ ticket\ benefits\ for\ volunteers|complimentary\ iaido\ ticket\ benefit\ for\ dependents|complimentary\ iaido\ ticket\ benefits\ for\ dependents|complimentary\ iaido\ ticket\ benefit\ for\ staff|complimentary\ iaido\ ticket\ benefits\ for\ staff|complimentary\ iaido\ ticket\ benefit\ for\ employees|complimentary\ iaido\ ticket\ benefits\ for\ employees|complimentary\ iaido\-ticket\-benefit|complimentary\ iaido\-ticket\-benefits|yearly\ iaido\ ticket\ benefit\ for\ volunteers|yearly\ iaido\ ticket\ benefits\ for\ volunteers|yearly\ iaido\ ticket\ benefit\ for\ dependents|yearly\ iaido\ ticket\ benefits\ for\ dependents|yearly\ iaido\ ticket\ benefit\ for\ staff|yearly\ iaido\ ticket\ benefits\ for\ staff|yearly\ iaido\ ticket\ benefit\ for\ employees|yearly\ iaido\ ticket\ benefits\ for\ employees|yearly\ iaido\-ticket\-benefit|yearly\ iaido\-ticket\-benefits|iaido\ ticket\ benefit\ for\ all\ volunteers|iaido\ ticket\ benefits\ for\ all\ volunteers|iaido\ ticket\ benefit\ for\ all\ dependents|iaido\ ticket\ benefits\ for\ all\ dependents|iaido\ ticket\ benefit\ program\ for\ volunteers|iaido\ ticket\ benefits\ program\ for\ volunteers|iaido\ ticket\ benefit\ program\ for\ dependents|iaido\ ticket\ benefits\ program\ for\ dependents|iaido\ ticket\ benefit\ plan\ for\ volunteers|iaido\ ticket\ benefits\ plan\ for\ volunteers|iaido\ ticket\ benefit\ plan\ for\ dependents|iaido\ ticket\ benefits\ plan\ for\ dependents|the\ iaido\ ticket\-benefit|free\ iaido\-ticket\-benefit|free\ iaido\-ticket\-benefits|monthly\ iaido\-ticket\-benefit|monthly\ iaido\-ticket\-benefits|our\ iaido\-ticket\-benefit|our\ iaido\-ticket\-benefits|your\ iaido\-ticket\-benefit|your\ iaido\-ticket\-benefits|with\ iaido\-ticket\-benefit|with\ iaido\-ticket\-benefits|includes\ iaido\-ticket\-benefit|includes\ iaido\-ticket\-benefits|includes\ a\ iaido\-ticket\-benefit|includes\ a\ iaido\-ticket\-benefits|includes\ the\ iaido\-ticket\-benefit|includes\ the\ iaido\-ticket\-benefits|with\ a\ iaido\-ticket\-benefit|with\ a\ iaido\-ticket\-benefits|with\ the\ iaido\-ticket\-benefit|with\ the\ iaido\-ticket\-benefits|free\ iaido\ ticket\-benefit|free\ iaido\ ticket\-benefits|monthly\ iaido\ ticket\-benefit|monthly\ iaido\ ticket\-benefits|our\ iaido\ ticket\-benefit|our\ iaido\ ticket\-benefits|iaido\-ticket\-benefit\ program|iaido\-ticket\-benefits\ program|free\ iaido\-ticket\-benefit\ program|monthly\ iaido\-ticket\-benefit\ program|iaido\-ticket\-benefit\ plan|iaido\-ticket\-benefits\ plan|free\ iaido\-ticket\-benefit\ plan|monthly\ iaido\-ticket\-benefit\ plan|iaido\-ticket\-benefit\ package|iaido\-ticket\-benefits\ package|free\ iaido\-ticket\-benefit\ package|monthly\ iaido\-ticket\-benefit\ package|\(iaido\-ticket\-benefit\)|\(iaido\-ticket\-benefits\)|\(iaido\ ticket\ benefits\)|\(iaido\-ticket\ benefit\)|\(iaido\-ticket\ benefits\)|iaido\-ticket\-benefit\.\.\.|iaido\-ticket\-benefits\.\.\.|excellent\ iaido\ ticket\ benefit|excellent\ iaido\ ticket\ benefits|excellent\ iaido\-ticket\-benefit|excellent\ iaido\-ticket\-benefits|generous\ iaido\-ticket\-benefit|generous\ iaido\-ticket\-benefits|a\ generous\ iaido\ ticket\ benefit|a\ generous\ iaido\ ticket\ benefits|a\ generous\ iaido\-ticket\-benefit|a\ generous\ iaido\-ticket\-benefits|the\ generous\ iaido\ ticket\ benefit|the\ generous\ iaido\ ticket\ benefits|the\ generous\ iaido\-ticket\-benefit|the\ generous\ iaido\-ticket\-benefits|great\ iaido\-ticket\-benefit|great\ iaido\-ticket\-benefits|fantastic\ iaido\ ticket\ benefit|fantastic\ iaido\ ticket\ benefits|fantastic\ iaido\-ticket\-benefit|fantastic\ iaido\-ticket\-benefits|amazing\ iaido\-ticket\-benefit|amazing\ iaido\-ticket\-benefits|superb\ iaido\ ticket\ benefit|superb\ iaido\ ticket\ benefits|superb\ iaido\-ticket\-benefit|superb\ iaido\-ticket\-benefits|outstanding\ iaido\-ticket\-benefit|outstanding\ iaido\-ticket\-benefits|incredible\ iaido\ ticket\ benefit|incredible\ iaido\ ticket\ benefits|incredible\ iaido\-ticket\-benefit|incredible\ iaido\-ticket\-benefits|iaido\ ticket\ benefit\ provided\ to\ staff|iaido\ ticket\ benefits\ provided\ to\ staff|iaido\ ticket\ benefit\ provided\ to\ employees|iaido\ ticket\ benefits\ provided\ to\ employees|iaido\ ticket\ benefit\ provided\ to\ all\ staff|iaido\ ticket\ benefits\ provided\ to\ all\ staff|iaido\ ticket\ benefit\ provided\ to\ all\ employees|iaido\ ticket\ benefits\ provided\ to\ all\ employees|iaido\ ticket\ benefit\ on\ offer|iaido\ ticket\ benefits\ on\ offer|iaido\ ticket\ benefit\ after\ 30\ days|iaido\ ticket\ benefits\ after\ 30\ days|iaido\ ticket\ benefit\ after\ 60\ days|iaido\ ticket\ benefits\ after\ 60\ days|iaido\ ticket\ benefit\ after\ 90\ days|iaido\ ticket\ benefits\ after\ 90\ days|iaido\ ticket\ benefit\ after\ 3\ months|iaido\ ticket\ benefits\ after\ 3\ months|iaido\ ticket\ benefit\ after\ six\ months|iaido\ ticket\ benefits\ after\ six\ months|iaido\ ticket\ benefits\ worth\ \$500|iaido\ ticket\ benefits\ worth\ \$100|iaido\ ticket\ benefit\ valued\ at\ \$500|iaido\ ticket\ benefits\ valued\ at\ \$500|iaido\ ticket\ benefit\ worth\ 500|iaido\ ticket\ benefits\ worth\ 500|iaido\ ticket\ benefit\ worth\ 500\ dollars|iaido\ ticket\ benefits\ worth\ 500\ dollars|a\ iaido\ ticket\ benefit\ on\ offer|the\ iaido\ ticket\ benefit\ on\ offer|iaido﻿ticket﻿benefit|iaido﻿ticket﻿benefits|iaido\ ticket﻿benefit|iaido\ ticket﻿benefits|iaido﻿ticket\ benefit|plus\ a\ iaido\ ticket\ benefit|plus\ a\ iaido\ ticket\ benefits|plus\ a\ iaido\-ticket\-benefit|plus\ a\ iaido\-ticket\-benefits|also\ a\ iaido\ ticket\ benefit|also\ a\ iaido\ ticket\ benefits|also\ a\ iaido\-ticket\-benefit|also\ a\ iaido\-ticket\-benefits|plus\ the\ iaido\ ticket\ benefit|plus\ the\ iaido\ ticket\ benefits|plus\ the\ iaido\-ticket\-benefit|plus\ the\ iaido\-ticket\-benefits|also\ the\ iaido\ ticket\ benefit|also\ the\ iaido\ ticket\ benefits|also\ the\ iaido\-ticket\-benefit|also\ the\ iaido\-ticket\-benefits|plus\ iaido\-ticket\-benefit|plus\ iaido\-ticket\-benefits|also\ iaido\-ticket\-benefit|also\ iaido\-ticket\-benefits|iaido\ ticket\ benefit\ worth\ up\ to\ \$500|iaido\ ticket\ benefits\ worth\ up\ to\ \$500|iaido\ ticket\ benefit\ worth\ up\ to\ \$100|iaido\ ticket\ benefits\ worth\ up\ to\ \$100|iaido\ ticket\ benefit\ worth\ up\ to\ \$250|iaido\ ticket\ benefits\ worth\ up\ to\ \$250|iaido\ ticket\ benefit\ worth\ up\ to\ \$1000|iaido\ ticket\ benefits\ worth\ up\ to\ \$1000|iaido\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|iaido\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|iaido\ ticket\ benefit\ on\ offer\ now|iaido\ ticket\ benefits\ on\ offer\ now|iaido\ ticket\ benefit\ after\ three\ months|iaido\ ticket\ benefits\ after\ three\ months|iaido\ ticket\ benefit\ after\ 6\ months|iaido\ ticket\ benefits\ after\ 6\ months|iaido\ ticket\ benefit\ after\ one\ year|iaido\ ticket\ benefits\ after\ one\ year|iaido\ ticket\ benefit\ after\ 1\ year|iaido\ ticket\ benefits\ after\ 1\ year|iaido\ ticket\ benefit\ after\ 12\ months|iaido\ ticket\ benefits\ after\ 12\ months|iaido\ ticket\ benefit\ from\ day\ 1|iaido\ ticket\ benefits\ from\ day\ 1|iaido\ ticket\ benefit\ starting\ day\ one|iaido\ ticket\ benefits\ starting\ day\ one|iaido\ ticket\ benefit\ after\ 90\ days\ of\ employment|iaido\ ticket\ benefits\ after\ 90\ days\ of\ employment|iaido\ ticket\ benefit\ provided\ to\ all\ team\ members|iaido\ ticket\ benefits\ provided\ to\ all\ team\ members|iaido\ ticket\ benefits\ for\ all\ team\ members|a\ iaido\ ticket\ benefit\ worth\ \$500|the\ iaido\ ticket\ benefit\ worth\ \$500|a\ iaido\ ticket\ benefits\ on\ offer|the\ iaido\ ticket\ benefits\ on\ offer|a\ iaido\ ticket\ benefit\ on\ offer\ now|the\ iaido\ ticket\ benefit\ on\ offer\ now|plus\ a\ iaido\ ticket\ benefit\ program|also\ a\ iaido\ ticket\ benefit\ program|iaido\ ticket\ benefit\ program\ on\ offer|iaido\ ticket\ benefits\ program\ on\ offer|iaido\ ticket\ benefit\ perk\ on\ offer|iaido\ ticket\ benefits\ perk\ on\ offer|iaido\ ticket\ benefit\ etc|iaido\ ticket\ benefits\ etc|iaido\ ticket\ benefit\ etc\.|iaido\ ticket\ benefits\ etc\.|iaido\ ticket\ benefit\ provided!|iaido\ ticket\ benefits\ provided!|iaido\ ticket\ benefit\ as\ standard|iaido\ ticket\ benefits\ as\ standard|iaido\ ticket\ benefit\ included\ now|iaido\ ticket\ benefits\ included\ now|iaido\ ticket\ benefit\ included\ daily|iaido\ ticket\ benefits\ included\ daily|iaido\ ticket\ benefit\ included\ weekly|iaido\ ticket\ benefits\ included\ weekly|iaido\ ticket\ benefit\ included\ monthly|iaido\ ticket\ benefits\ included\ monthly|iaido\ ticket\ benefit\ included\ today|iaido\ ticket\ benefits\ included\ today|iaido\ ticket\ benefit\ provided\ now|iaido\ ticket\ benefits\ provided\ now|iaido\ ticket\ benefit\ provided\ daily|iaido\ ticket\ benefits\ provided\ daily|iaido\ ticket\ benefit\ provided\ today|iaido\ ticket\ benefits\ provided\ today|a\ iaido\ ticket\ benefit!|a\ iaido\ ticket\ benefits!|the\ iaido\ ticket\ benefit!|a\ iaido\ ticket\ benefit\ included\ now|the\ iaido\ ticket\ benefit\ included\ now|a\ iaido\ ticket\ benefit\ etc|the\ iaido\ ticket\ benefit\ etc|iaido\-ticket\-benefit\ etc|iaido\-ticket\-benefits\ etc|iaido\-ticket\-benefit\ included\ now|iaido\-ticket\-benefits\ included\ now)[.!)]?$/.test(x));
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
