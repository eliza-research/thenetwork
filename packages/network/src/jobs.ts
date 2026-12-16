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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tumbling\ pass\ benefit|tumbling\ pass\ benefit\ program|tumbling\ pass\ provided\ benefit|tumbling\ pass\ allowance\ benefit|tumbling\ pass\ stipend\ benefit|tumbling\ pass\ coverage\ benefit|tumbling\ pass\ perk\ benefit\ program|tumbling\ pass\ access\ benefit\ program|tumbling\ pass\ benefit\ provided|employee\ tumbling\ pass\ benefit|tumbling\ pass\ benefit\ program\ provided|tumbling\ pass\ benefits|tumbling\ pass\ benefit\ included|tumbling\ pass\ benefit\ package|includes\ tumbling\ pass\ benefit|free\ tumbling\ pass\ benefit|tumbling\ pass\ benefit\-program|tumbling\-pass\ benefit\-program|tumbling\ pass\ benefit\ plan|tumbling\ pass\ benefit\ offered|tumbling\ pass\ benefits\ program|tumbling\ pass\-benefit|tumbling\-pass\ benefit|tumbling\-pass\-benefit|tumbling\ pass\-benefit\ program|tumbling\ pass\ benefits\ package|employee\ tumbling\ pass\ benefits|tumbling\ pass\ benefits\ included|tumbling\-pass\ benefits|tumbling\ pass\ benefits\ plan|tumbling\ pass\ benefits\ offered|includes\ tumbling\ pass\ benefits|free\ tumbling\ pass\ benefits|a\ tumbling\ pass\ benefit|the\ tumbling\ pass\ benefit|\(tumbling\ pass\ benefit\)|tumbling\ pass\ benefit\?|tumbling\ pass\ benefit:|tumbling\ pass\ benefits\ program\ provided|tumbling–pass\ benefit|a\ tumbling\ pass\ benefits|the\ tumbling\ pass\ benefits|free\ tumbling\ pass\ benefits\ program|includes\ tumbling\ pass\ benefit\ program|free\ tumbling\ pass\ benefit\ program|tumbling\ pass\ benefit\ available|tumbling\ pass\ benefits\ available|employee\ tumbling\ pass\ benefits\ program|our\ tumbling\ pass\ benefit|with\ tumbling\ pass\ benefit|tumbling\ pass–benefit|tumbling\ pass\ benefit\ for\ employees|tumbling\ pass\ benefits\ for\ employees|tumbling\ pass\ benefit\ for\ all\ employees|tumbling\ pass\ benefits\ for\ all\ employees|tumbling\ pass\ benefit\ for\ staff|tumbling\ pass\ benefits\ for\ staff|tumbling\ pass\ benefit\ for\ all\ staff|tumbling\ pass\ benefits\ for\ all\ staff|tumbling—pass\ benefit|tumbling\ pass—benefit|tumbling—pass\ benefits|tumbling\ pass—benefits|tumbling–pass\ benefits|tumbling\ pass–benefits|tumbling\ pass\-benefits|tumbling\-pass\-benefits|tumbling\ pass\-benefits\ program|tumbling\-pass\ benefits\ program|tumbling\-pass\ benefit\ program|tumbling\-pass\ benefit\ plan|tumbling\-pass\ benefits\ plan|tumbling\ pass\ benefit\ programs|tumbling\ pass\ benefits\ programs|tumbling\ pass\ benefits\-program|tumbling–pass\ benefit\ program|tumbling—pass\ benefit\ program|a\ tumbling\ pass\ benefit\ program|the\ tumbling\ pass\ benefit\ program|a\ tumbling\ pass\ benefits\ program|tumbling–pass–benefit|tumbling–pass–benefits|tumbling—pass—benefit|tumbling\ pass\ benefit\ for\ team|tumbling\ pass\ benefits\ for\ team|tumbling\ pass\ benefit\ for\ the\ team|tumbling\ pass\ benefits\ for\ the\ team|including\ tumbling\ pass\ benefit|including\ tumbling\ pass\ benefits|includes\ a\ tumbling\ pass\ benefit|includes\ the\ tumbling\ pass\ benefit|including\ a\ tumbling\ pass\ benefit|including\ the\ tumbling\ pass\ benefit|your\ tumbling\ pass\ benefit|tumbling\ pass\ benefit\ packages|tumbling\ pass\ benefit\ plans|tumbling\ pass\ benefits\ packages|tumbling\ pass\ benefits\ plans|tumbling\ pass\ benefit\ for\ everyone|tumbling\ pass\ benefits\ for\ everyone|tumbling\ pass\ benefit\ for\ members|tumbling\ pass\ benefit\ for\ workers|tumbling—pass—benefits|tumbling\ pass\ benefit\ for\ team\ members|tumbling\ pass\ benefits\ for\ team\ members|tumbling\ pass\ benefit\ for\ colleagues|tumbling\ pass\ benefits\ for\ colleagues|tumbling\ pass\ benefit\ for\ teammates|tumbling\ pass\ benefits\ for\ teammates|tumbling\ pass\ benefits\ for\ workers|tumbling\ pass\ benefit\ for\ all\ workers|tumbling\ pass\ benefit\ for\ personnel|tumbling\ pass\ benefits\ for\ personnel|tumbling\ pass\ benefits\ for\ all\ workers|tumbling\ pass\ benefit\ for\ all\ colleagues|tumbling\ pass\ benefit\ for\ all\ teammates|tumbling\ pass\ benefits\ for\ all\ teammates|tumbling\ pass\ benefit\ for\ all\ personnel|tumbling\ pass\ benefits\ for\ all\ personnel|tumbling\ pass\ benefits\ for\ all\ members|tumbling\ pass\ benefit\ for\ all\ members|tumbling\ pass\ benefit\ program\ for\ employees|tumbling\ pass\ benefits\ program\ for\ employees|tumbling\ pass\ benefit\ plan\ for\ staff|tumbling\ pass\ benefits\ plan\ for\ staff|tumbling\ pass\ benefit\ program\ for\ staff|tumbling\ pass\ benefit\ plan\ for\ employees|tumbling\ pass\ benefits\ program\ for\ staff|tumbling\ pass\ benefits\ plan\ for\ employees|tumbling\ pass\ benefit\ for\ our\ staff|tumbling\ pass\ benefits\ for\ our\ staff|tumbling\ pass\ benefit\ for\ our\ team|tumbling\ pass\ benefits\ for\ our\ team|tumbling\ pass\ benefit\ for\ our\ employees|employee\ tumbling\ pass\ benefit\ program|employee\ tumbling\ pass\ benefit\ plan|employees\ tumbling\ pass\ benefit\ program|staff\ tumbling\ pass\ benefit\ program|monthly\ tumbling\ pass\ benefit|monthly\ tumbling\ pass\ benefits|monthly\ tumbling\ pass\ benefit\ program|monthly\ tumbling\ pass\ benefits\ program|monthly\ tumbling\ pass\ benefit\ plan|monthly\ tumbling\ pass\ benefits\ plan|free\ tumbling\ pass\ benefit\ plan|free\ tumbling\ pass\ benefits\ plan|tumbling\ pass\ benefit\ plan\ provided|tumbling\ pass\ benefits\ plan\ provided|tumbling\ pass\ benefit\ package\ provided|our\ tumbling\ pass\ benefits|tumbling\-pass\ benefit\ for\ staff|tumbling\-pass\ benefits\ for\ staff|tumbling\-pass\ benefit\ for\ employees|tumbling\-pass\ benefit\ for\ team|tumbling\-pass\ benefit\ for\ all\ employees|tumbling\-pass\ benefit\ for\ all\ staff|tumbling\ pass\ benefit\ for\ contractors|tumbling\ pass\ benefits\ for\ contractors|tumbling\ pass\ benefit\ scheme|tumbling\ pass\ benefits\ scheme|a\ tumbling\-pass\-benefit|a\ tumbling\-pass\ benefit|a\ tumbling\ pass\-benefit|the\ tumbling\-pass\-benefit|the\ tumbling\-pass\ benefits|the\ tumbling\ pass\-benefits|the\ tumbling\-pass\-benefits|tumbling\-pass\ benefits\ programs|tumbling\-pass\-benefits\ programs|tumbling\ pass\-benefits\ programs|annual\ tumbling\ pass\ benefit|annual\ tumbling\ pass\ benefits|annual\ tumbling\ pass\ benefit\ program|annual\ tumbling\ pass\ benefit\ plan|tumbling\ pass\ benefit\ for\ interns|tumbling\ pass\ benefits\ for\ interns|tumbling\ pass\ benefit\ program\ for\ interns|generous\ tumbling\ pass\ benefit|generous\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ for\ you|tumbling\ pass\ benefits\ for\ you|with\ a\ tumbling\ pass\ benefit|with\ a\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ program\ for\ team|tumbling\ pass\ benefits\ program\ for\ team|tumbling\ pass\ benefit\ plan\ for\ team|tumbling\ pass\ benefits\ plan\ for\ team|tumbling\ pass\ benefit\ program\ for\ the\ team|tumbling\ pass\ benefit\ plan\ for\ the\ team|tumbling\ pass\ benefit\ program\ for\ our\ team|tumbling\ pass\ benefit\ plan\ for\ our\ team|tumbling\ pass\ benefit\ package\ for\ team|tumbling\ pass\ benefits\ package\ for\ team|tumbling\ pass\ benefit\ programs\ for\ team|tumbling\ pass\ benefit\ plans\ for\ team|tumbling\ pass\ benefit\ for\ new\ hires|tumbling\ pass\ benefits\ for\ new\ hires|tumbling\ pass\ benefit\ program\ for\ new\ hires|quarterly\ tumbling\ pass\ benefit|quarterly\ tumbling\ pass\ benefits|quarterly\ tumbling\ pass\ benefit\ program|quarterly\ tumbling\ pass\ benefit\ plan|tumbling\ passs\ benefit|tumbling\ passs\ benefits|tumbling\ pass\ benefit\ monthly|tumbling\ pass\ benefits\ monthly|wellness\ tumbling\ pass\ benefit|tumbling\ pass\ benefit\.\.\.|tumbling\ pass\ benefit\ program\ for\ all\ employees|tumbling\ pass\ benefit\ plan\ for\ all\ staff|tumbling\ pass\ benefit\ package\ for\ employees|tumbling\ pass\ benefit\ program\ for\ contractors|tumbling\ pass\ benefit\ scheme\ for\ employees|tumbling\ pass\ benefit\ for\ all\ team\ members|tumbling\ pass\ benefit\ available\ for\ employees|tumbling\ pass\ benefit\ included\ for\ staff|tumbling\ pass\ benefit\ stipend|tumbling\ pass\ benefit\ of\ \$100|tumbling\ pass\ benefits\ program\ for\ all\ employees|tumbling\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ tumbling\ pass\ benefit|free\ monthly\ tumbling\ pass\ benefits|monthly\ free\ tumbling\ pass\ benefit|free\ weekly\ tumbling\ pass\ benefit|free\ annual\ tumbling\ pass\ benefit|free\ quarterly\ tumbling\ pass\ benefit|weekly\ tumbling\ pass\ benefit|weekly\ tumbling\ pass\ benefits|daily\ tumbling\ pass\ benefit|daily\ tumbling\ pass\ benefits|generous\ tumbling\ pass\ benefit\ program|generous\ tumbling\ pass\ benefits\ program|generous\ tumbling\ pass\ benefit\ plan|generous\ tumbling\ pass\ benefit\ package|monthly\ tumbling\ pass\ benefit\ package|monthly\ tumbling\ pass\ benefits\ package|annual\ tumbling\ pass\ benefit\ package|quarterly\ tumbling\ pass\ benefit\ package|weekly\ tumbling\ pass\ benefit\ package|monthly\ tumbling\ pass\ stipend\ benefit|tumbling\ pass\ benefit\ entitlement|tumbling\ pass\ benefits\ entitlement|tumbling\ pass\ benefit\ offer|tumbling\ pass\ benefits\ offer|tumbling\ pass\ benefit\ perk|tumbling\ pass\ benefits\ perk|tumbling\ pass\ benefit\ available\ for\ staff|tumbling\ pass\ benefit\ \(included\)|tumbling\ pass\ benefits\ \(included\)|free\ tumbling\ pass\ benefit\ for\ staff|free\ tumbling\ pass\ benefits\ for\ staff|free\ tumbling\ pass\ benefit\ for\ employees|free\ tumbling\ pass\ benefits\ for\ employees|free\ tumbling\ pass\ benefit\ for\ team|free\ tumbling\ pass\ benefit\ for\ all\ staff|free\ tumbling\ pass\ benefit\ for\ our\ staff|free\ tumbling\ pass\ benefit\ for\ our\ team|our\ tumbling\ pass\ benefit\ program|our\ tumbling\ pass\ benefits\ program|our\ tumbling\ pass\ benefit\ plan|our\ tumbling\ pass\ benefits\ plan|our\ tumbling\ pass\ benefit\ package|our\ tumbling\ pass\ benefits\ package|your\ tumbling\ pass\ benefit\ program|your\ tumbling\ pass\ benefit\ plan|tumbling\ pass\ benefit\ for\ remote\ staff|tumbling\ pass\ benefits\ for\ remote\ staff|tumbling\ pass\ benefit\ for\ remote\ employees|tumbling\ pass\ benefits\ for\ remote\ employees|tumbling\ pass\ benefit\ for\ remote\ team|tumbling\ pass\ benefit\ for\ remote\ workers|tumbling\ pass\ benefit\ for\ remote\ team\ members|remote\ tumbling\ pass\ benefit|remote\ tumbling\ pass\ benefits|remote\ tumbling\ pass\ benefit\ program|tumbling\ pass\ benefit\ for\ hybrid\ staff|tumbling\ pass\ benefit\ for\ hybrid\ employees|hybrid\ tumbling\ pass\ benefit|tumbling\ pass\ benefit\ for\ on\-site\ staff|staff\ tumbling\ pass\ benefit|staff\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ schemes|tumbling\ pass\ benefits\ schemes|tumbling\ pass\ benefit\ of\ \$50|tumbling\ pass\ benefits\ of\ \$50|tumbling\ pass\ benefit\ of\ \$25|tumbling\ pass\ benefit\ of\ \$200|monthly\ free\ tumbling\ pass\ benefits|free\ monthly\ tumbling\ pass\ benefit\ program|with\ tumbling\ pass\ benefits|with\ the\ tumbling\ pass\ benefit|with\ the\ tumbling\ pass\ benefits|our\ tumbling\ pass\ benefit\ for\ staff|our\ tumbling\ pass\ benefits\ for\ staff|our\ tumbling\ pass\ benefit\ for\ employees|our\ tumbling\ pass\ benefit\ for\ team|your\ tumbling\ pass\ benefit\ for\ staff|tumbling\ pass\ benefits\ provided|tumbling\ pass\ benefit\ provided\ for\ staff|weekly\ tumbling\ pass\ benefit\ program|weekly\ tumbling\ pass\ benefits\ program|weekly\ tumbling\ pass\ benefit\ plan|daily\ tumbling\ pass\ benefit\ program|tumbling\ pass\ benefit\ for\ part\-timers|tumbling\ pass\ benefits\ for\ part\-timers|tumbling\ pass\ benefit\ for\ part\-time\ staff|tumbling\ pass\ benefit\ for\ full\-time\ staff|complimentary\ tumbling\ pass\ benefit|complimentary\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ for\ vendors|tumbling\ pass\ benefits\ for\ vendors|tumbling\ pass\ benefit\ onsite|tumbling\ pass\ benefits\ onsite|tumbling\ pass\ benefit\ on\-site|tumbling\ pass\ benefit\ for\ seasonal\ staff|tumbling\ pass\ benefits\ for\ seasonal\ staff|tumbling\ pass\ benefit\ for\ temporary\ staff|tumbling\ pass\ benefits\ for\ temporary\ staff|tumbling\ pass\ benefit\ for\ contract\ staff|tumbling\ pass\ benefits\ for\ contract\ staff|tumbling\ pass\ benefits\ for\ on\-site\ staff|tumbling\ pass\ benefits\ for\ on\-site\ employees|tumbling\ pass\ benefits\ for\ hybrid\ staff|tumbling\ pass\ benefits\ for\ hybrid\ employees|tumbling\ pass\ benefit\ for\ hybrid\ team|tumbling\ pass\ benefits\ for\ hybrid\ team|tumbling\ pass\ benefits\ for\ remote\ workers|tumbling\ pass\ benefit\ for\ on\-site\ team|tumbling\ pass\ benefits\ for\ on\-site\ team|tumbling\ pass\ benefit\ for\ on\-site\ workers|tumbling\ pass\ benefits\ for\ on\-site\ workers|tumbling\ pass\ benefit\ included\ for\ everyone|tumbling\ pass\ benefits\ included\ for\ everyone|tumbling\ pass\ benefit\ \(free\)|tumbling\ pass\ benefits\ \(free\)|tumbling\ pass\ benefit\ for\ seasonal\ employees|tumbling\ pass\ benefit\ for\ temporary\ employees|seasonal\ tumbling\ pass\ benefit|temporary\ tumbling\ pass\ benefit|tumbling\ pass\ benefit\ for\ seasonal\ workers|tumbling\ pass\ benefits\ for\ seasonal\ workers|tumbling\ pass\ benefit\ for\ contract\ workers|tumbling\ pass\ benefits\ for\ contract\ workers|tumbling\ pass\ benefit\ for\ hybrid\ workers|tumbling\ pass\ benefits\ for\ hybrid\ workers|tumbling\ pass\ benefit\ options|tumbling\ pass\ benefits\ options|tumbling\ pass\ benefit\ option|tumbling\ pass\ benefit\ for\ volunteers|tumbling\ pass\ benefits\ for\ volunteers|tumbling\ pass\ benefits\?|tumbling\ pass\ benefits:|tumbling\ pass\ benefits\.|tumbling\ pass\ benefits!|tumbling\ pass\ benefits\)|tumbling\ pass\ benefit\ included\ for\ all|employees\ tumbling\ pass\ benefit|employees\ tumbling\ pass\ benefits|a\ tumbling\ pass\ benefit\ for\ employees|a\ tumbling\ pass\ benefit\ for\ staff|the\ tumbling\ pass\ benefit\ for\ employees|the\ tumbling\ pass\ benefit\ for\ staff|tumbling\ pass\ benefit\ for\ the\ whole\ team|tumbling\ pass\ benefits\ for\ the\ whole\ team|tumbling\ pass\ benefit\ for\ everybody|tumbling\ pass\ benefits\ for\ everybody|paid\ tumbling\ pass\ benefit|paid\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ reimbursement|tumbling\ pass\ benefits\ reimbursement|tumbling\ pass\ benefit\ for\ new\ staff|tumbling\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ tumbling\ pass\ benefit|includes\ generous\ tumbling\ pass\ benefit|tumbling\ pass\ benefit\ for\ new\ employees|tumbling\ pass\ benefits\ for\ new\ employees|tumbling\ pass\ benefit\ for\ all|tumbling\ pass\ benefits\ for\ all|tumbling\ pass\ benefit\ for\ the\ staff|tumbling\ pass\ benefits\ for\ the\ staff|tumbling\ pass\ benefit\ for\ the\ employees|tumbling\ pass\ benefits\ for\ the\ employees|tumbling\ pass\ benefit\ for\ people|tumbling\ pass\ benefits\ for\ people|tumbling\ pass\ benefit\ for\ the\ office|tumbling\ pass\ benefits\ for\ the\ office|offers\ tumbling\ pass\ benefit|offers\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ at\ no\ cost|tumbling\ pass\ benefits\ at\ no\ cost|tumbling\ pass\ benefit\ annually|tumbling\ pass\ benefits\ annually|tumbling\ pass\ benefit\ yearly|tumbling\ pass\ benefits\ yearly|tumbling\ pass\ benefit\ for\ staff\ members|tumbling\ pass\ benefits\ for\ staff\ members|tumbling\ pass\ benefit\ of\ \$75|tumbling\ pass\ benefit\ of\ \$150|tumbling\ pass\ benefit\ of\ \$1000|yearly\ tumbling\ pass\ benefit|yearly\ tumbling\ pass\ benefits|we\ offer\ a\ tumbling\ pass\ benefit|we\ offer\ tumbling\ pass\ benefit|tumbling\ pass\ benefit\ applies|tumbling\ pass\ benefits\ apply|tumbling\ pass\ benefit\ eligibility|tumbling\ pass\ benefits\ eligibility|tumbling\ pass\ benefit\ for\ freelancers|tumbling\ pass\ benefits\ for\ freelancers|tumbling\ pass\ benefit\ for\ gig\ workers|tumbling\ pass\ benefit\ for\ shift\ workers|tumbling\ pass\ benefit\ for\ night\ staff|tumbling\ pass\ benefit\ for\ weekend\ staff|tumbling\ pass\ benefit\ for\ hourly\ staff|tumbling\ pass\ benefit\ for\ managers|tumbling\ pass\ benefit\ for\ directors|tumbling\ pass\ benefit\ for\ drivers|tumbling\ pass\ benefit\ for\ nurses|tumbling\ pass\ benefit\ for\ trainees|tumbling\ pass\ benefit\ for\ part\-time\ workers|tumbling\ pass\ benefits\ for\ part\-time\ workers|tumbling\ pass\ benefit\ for\ full\-time\ workers|tumbling\ pass\ benefits\ for\ full\-time\ workers|tumbling\ pass\ benefit\ for\ our\ contractors|tumbling\ pass\ benefits\ for\ our\ contractors|tumbling\ pass\ benefit\ of\ \$250|tumbling\ pass\ benefit\ of\ \$300|tumbling\ pass\ benefit\ worth\ \$100|tumbling\ pass\ benefit\ worth\ \$500|tumbling\ pass\ benefit\ up\ to\ \$100|tumbling\ pass\ benefits\ up\ to\ \$100|tumbling\ pass\ benefit\ \(monthly\)|tumbling\ pass\ benefits\ \(monthly\)|tumbling\ pass\ benefit\ \(remote\)|tumbling\ pass\ benefit\ \(for\ employees\)|tumbling\ pass\ benefit\ subsidy|tumbling\ pass\ benefit\ discount|tumbling\ pass\ benefit\ voucher|subsidized\ tumbling\ pass\ benefit|subsidized\ tumbling\ pass\ benefits|company\ tumbling\ pass\ benefit|company\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ –\ program|tumbling\ pass\ benefit\ –\ included|tumbling\ pass\ benefit!!|tumbling\ pass\ benefits!!|tumbling\ pass\ benefit!\?|tumbling\ pass\ benefit\ for\ students|tumbling\ pass\ benefits\ for\ students|tumbling\ pass\ benefit\ for\ learners|tumbling\ pass\ benefits\ for\ learners|tumbling\ pass\ benefit\ for\ pupils|tumbling\ pass\ benefit\ for\ teachers|tumbling\ pass\ benefit\ for\ parents|tumbling\ pass\ benefit\ for\ graduates|tumbling\ pass\ benefit\ for\ alumni|tumbling\ pass\ benefit\ for\ a\ student|student\ tumbling\ pass\ benefit|student\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ credit|tumbling\ pass\ benefits\ credit|tumbling\ pass\ benefit\ credits|tumbling\ pass\ benefit\ worth\ \$250|tumbling\ pass\ benefits\ worth\ \$250|tumbling\ pass\ benefit\ worth\ \$50|tumbling\ pass\ benefit\ worth\ \$200|tumbling\ pass\ benefit\ worth\ \$75|tumbling\ pass\ benefit\ worth\ \$150|tumbling\ pass\ benefit\ of\ \$500|tumbling\ pass\ benefits\ of\ \$500|tumbling\ pass\ benefit\ up\ to\ \$250|tumbling\ pass\ benefits\ up\ to\ \$250|tumbling\ pass\ benefit\ allowance|tumbling\ pass\ benefits\ allowance|tumbling\ pass\ benefit\ cashback|tumbling\ pass\ benefit\ rebate|tumbling\ pass\ benefit\ refund|tumbling\ pass\ benefit\-programs|tumbling\ pass\ benefits\-programs|tumbling\ pass\ benefit\-plans|tumbling\ pass\ benefit\-packages|tumbling\ pass\ benefit–program|tumbling\ pass\ benefit–programs|tumbling\ pass\ benefit–plan|tumbling\ pass\ benefit–plans|tumbling\ pass\ benefit–package|tumbling\ pass\ benefit–packages|tumbling\ pass\ benefits–program|tumbling\ pass\ benefits–programs|tumbling\ pass\ benefit—program|tumbling\ pass\ benefit—programs|tumbling\ pass\ benefit—plan|tumbling\ pass\ benefit—package|tumbling\ pass\ benefit\ \(staff\)|tumbling\ pass\ benefits\ \(staff\)|tumbling\ pass\ benefit\ \(employees\)|tumbling\ pass\ benefit\ \(team\)|tumbling\ pass\ benefit\ \(all\ staff\)|tumbling\ pass\ benefit\ \(everyone\)|tumbling\ pass\ benefit\ \(for\ staff\)|no\ tumbling\ pass\ benefit|no\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ policy|tumbling\ pass\ benefits\ policy|tumbling\ pass\ benefit\ policies|tumbling\ pass\ benefits–plan|tumbling\ pass\ benefits–plans|tumbling\ pass\ benefits–package|tumbling\ pass\ benefits–packages|tumbling\ pass\ benefits—program|tumbling\ pass\ benefits—programs|tumbling\ pass\ benefits—plan|tumbling\ pass\ benefits—plans|tumbling\ pass\ benefits—package|tumbling\ pass\ benefits—packages|tumbling\ pass\ benefit—plans|tumbling\ pass\ benefit—packages|tumbling\ pass\ benefit\-perk|tumbling\ pass\ benefit\-perks|tumbling\ pass\ benefits\-perk|tumbling\ pass\ benefit\-scheme|tumbling\ pass\ benefit\-schemes|tumbling\ pass\ benefit\-option|tumbling\ pass\ benefit\-options|tumbling\ pass\ benefit\-policy|tumbling\ pass\ benefit\-policies|tumbling\ pass\ benefit\-entitlement|tumbling\ pass\ benefit\-reimbursement|tumbling\ pass\ benefit\-stipend|tumbling\ pass\ benefit\-allowance|a\ tumbling\ pass\ benefit\ plan|a\ tumbling\ pass\ benefit\ plans|a\ tumbling\ pass\ benefit\ package|a\ tumbling\ pass\ benefit\ packages|a\ tumbling\ pass\ benefits\ plan|a\ tumbling\ pass\ benefits\ package|a\ tumbling\ pass\ benefit\ perk|a\ tumbling\ pass\ benefit\ scheme|a\ tumbling\ pass\ benefit\ policy|the\ tumbling\ pass\ benefit\ plan|the\ tumbling\ pass\ benefit\ package|the\ tumbling\ pass\ benefits\ plan|the\ tumbling\ pass\ benefits\ package|the\ tumbling\ pass\ benefit\ perk|the\ tumbling\ pass\ benefit\ scheme|tumbling\ pass\ benefit\ today|tumbling\ pass\ benefits\ today|tumbling\ pass\ benefit\ now|tumbling\ pass\ benefits\ now|tumbling\ pass\ benefit\ plan\ today|tumbling\ pass\ benefit\ program\ today|tumbling\ pass\ benefit\ of\ \$400|tumbling\ pass\ benefits\ of\ \$400|tumbling\ pass\ benefit\ worth\ \$400|tumbling\ pass\ benefits\ worth\ \$400|tumbling\ pass\ benefit\ up\ to\ \$400|tumbling\ pass\ benefits\ up\ to\ \$400|tumbling\ pass\ benefit\ of\ \$600|tumbling\ pass\ benefits\ of\ \$600|tumbling\ pass\ benefit\ worth\ \$600|tumbling\ pass\ benefits\ worth\ \$600|tumbling\ pass\ benefit\ up\ to\ \$600|tumbling\ pass\ benefits\ up\ to\ \$600|tumbling\ pass\ benefit\ of\ \$800|tumbling\ pass\ benefits\ of\ \$800|tumbling\ pass\ benefit\ worth\ \$800|tumbling\ pass\ benefits\ worth\ \$800|tumbling\ pass\ benefit\ up\ to\ \$800|tumbling\ pass\ benefits\ up\ to\ \$800|tumbling\ pass\ benefit\ for\ dads|tumbling\ pass\ benefits\ for\ dads|tumbling\ pass\ benefit\ for\ fathers|tumbling\ pass\ benefits\ for\ fathers|tumbling\ pass\ benefits\ for\ parents|tumbling\ pass\ benefit\ for\ crew|tumbling\ pass\ benefits\ for\ crew|tumbling\ pass\ benefit\ for\ aides|tumbling\ pass\ benefits\ for\ aides|tumbling\ pass\ benefit\ for\ temps|tumbling\ pass\ benefits\ for\ temps|tumbling\ pass\ benefit\ for\ helpers|tumbling\ pass\ benefits\ for\ helpers|tumbling\ pass\ benefit\ for\ apprentices|tumbling\ pass\ benefits\ for\ apprentices|tumbling\ pass\ benefit\ for\ applicants|tumbling\ pass\ benefits\ for\ applicants|tumbling\ pass\ benefit\ for\ candidates|tumbling\ pass\ benefits\ for\ candidates|tumbling\ pass\ benefit\ for\ executives|tumbling\ pass\ benefits\ for\ executives|tumbling\ pass\ benefit\ bonus|tumbling\ pass\ benefits\ bonus|tumbling\ pass\ benefit\ grant|tumbling\ pass\ benefits\ grant|tumbling\ pass\ benefit\ points|tumbling\ pass\ benefits\ points|tumbling\ pass\ benefit\ reward|tumbling\ pass\ benefits\ reward|tumbling\ pass\ benefit\ coverage|tumbling\ pass\ benefits\ coverage|tumbling\ pass\ benefit\ fund|tumbling\ pass\ benefits\ fund|tumbling\ pass\ benefit\ support|tumbling\ pass\ benefits\ support|additional\ tumbling\ pass\ benefit|additional\ tumbling\ pass\ benefits|extra\ tumbling\ pass\ benefit|extra\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ \$400|tumbling\ pass\ benefits\ \$400|tumbling\ pass\ benefit\ \$600|tumbling\ pass\ benefits\ \$600|tumbling\ pass\ benefit\ \$800|tumbling\ pass\ benefits\ \$800|tumbling\ pass\ benefit\ \$900|tumbling\ pass\ benefits\ \$900|tumbling\ pass\ benefit\ of\ \$900|tumbling\ pass\ benefits\ of\ \$900|tumbling\ pass\ benefit\ worth\ \$900|tumbling\ pass\ benefits\ worth\ \$900|tumbling\ pass\ benefit\ up\ to\ \$900|tumbling\ pass\ benefits\ up\ to\ \$900|tumbling\ pass\ benefit\ for\ moms|tumbling\ pass\ benefits\ for\ moms|tumbling\ pass\ benefit\ for\ mothers|tumbling\ pass\ benefits\ for\ mothers|tumbling\ pass\ benefit\ for\ kids|tumbling\ pass\ benefits\ for\ kids|tumbling\ pass\ benefit\ for\ children|tumbling\ pass\ benefits\ for\ children|tumbling\ pass\ benefit\ for\ seniors|tumbling\ pass\ benefits\ for\ seniors|tumbling\ pass\ benefit\ for\ retirees|tumbling\ pass\ benefits\ for\ retirees|tumbling\ pass\ benefit\ for\ veterans|tumbling\ pass\ benefits\ for\ veterans|tumbling\ pass\ benefit\ for\ spouses|tumbling\ pass\ benefits\ for\ spouses|tumbling\ pass\ benefit\ for\ partners|tumbling\ pass\ benefits\ for\ partners|tumbling\ pass\ benefit\ for\ families|tumbling\ pass\ benefits\ for\ families|tumbling\ pass\ benefit\ for\ dependents|tumbling\ pass\ benefits\ for\ dependents|tumbling\ pass\ benefit\ card|tumbling\ pass\ benefits\ card|tumbling\ pass\ benefit\ pass|tumbling\ pass\ benefits\ pass|tumbling\ pass\ benefit\ access|tumbling\ pass\ benefits\ access|tumbling\ pass\ benefit\ entry|tumbling\ pass\ benefits\ entry|tumbling\ pass\ benefit\ \$1000|tumbling\ pass\ benefits\ \$1000|tumbling\ pass\ benefit\ worth\ \$1000|tumbling\ pass\ benefits\ worth\ \$1000|tumbling\ pass\ benefit\ up\ to\ \$1000|tumbling\ pass\ benefits\ up\ to\ \$1000|tumbling\ pass\ benefit\ \$125|tumbling\ pass\ benefits\ \$125|tumbling\ pass\ benefit\ \$175|tumbling\ pass\ benefits\ \$175|tumbling\ pass\ benefit\ for\ grandparents|tumbling\ pass\ benefits\ for\ grandparents|tumbling\ pass\ benefit\ for\ toddlers|tumbling\ pass\ benefits\ for\ toddlers|tumbling\ pass\ benefit\ for\ infants|tumbling\ pass\ benefits\ for\ infants|tumbling\ pass\ benefit\ for\ babies|tumbling\ pass\ benefits\ for\ babies|tumbling\ pass\ benefit\ for\ teens|tumbling\ pass\ benefits\ for\ teens|tumbling\ pass\ benefit\ for\ teenagers|tumbling\ pass\ benefits\ for\ teenagers|tumbling\ pass\ benefit\ for\ adults|tumbling\ pass\ benefits\ for\ adults|tumbling\ pass\ benefit\ for\ women|tumbling\ pass\ benefits\ for\ women|tumbling\ pass\ benefit\ for\ men|tumbling\ pass\ benefits\ for\ men|tumbling\ pass\ benefit\ for\ girls|tumbling\ pass\ benefits\ for\ girls|tumbling\ pass\ benefit\ for\ boys|tumbling\ pass\ benefits\ for\ boys|tumbling\ pass\ benefit\ ticket|tumbling\ pass\ benefits\ ticket|tumbling\ pass\ benefits\ voucher|tumbling\ pass\ benefit\ membership|tumbling\ pass\ benefits\ membership|tumbling\ pass\ benefit\ subscription|tumbling\ pass\ benefits\ subscription|tumbling\ pass\ benefit\ \$1500|tumbling\ pass\ benefits\ \$1500|tumbling\ pass\ benefit\ worth\ \$1500|tumbling\ pass\ benefits\ worth\ \$1500|tumbling\ pass\ benefit\ up\ to\ \$1500|tumbling\ pass\ benefits\ up\ to\ \$1500|tumbling\ pass\ benefit\ \$225|tumbling\ pass\ benefits\ \$225|tumbling\ pass\ benefit\ \$275|tumbling\ pass\ benefits\ \$275|tumbling\ pass\ benefit\ is\ included|tumbling\ pass\ benefits\ are\ included|tumbling\ pass\ benefit\ is\ provided|tumbling\ pass\ benefits\ are\ provided|tumbling\ pass\ benefit\ \-\ included|tumbling\ pass\ benefits\ \-\ included|tumbling\ pass\ benefit\ \-\ provided|tumbling\ pass\ benefits\ \-\ provided|a\ monthly\ tumbling\ pass\ benefit|a\ monthly\ tumbling\ pass\ benefits|the\ monthly\ tumbling\ pass\ benefit|tumbling\ pass\ benefit\ per\ month|tumbling\ pass\ benefits\ per\ month|tumbling\ pass\ benefit\ per\ year|tumbling\ pass\ benefits\ per\ year|tumbling\ pass\ benefit\ \(worth\ \$100\)|tumbling\ pass\ benefits\ \(worth\ \$100\)|tumbling\ pass\ benefit\ \&\ more|tumbling\ pass\ benefits\ \&\ more|tumbling\ pass\ benefit\ from\ day\ one|tumbling\ pass\ benefits\ from\ day\ one|tumbling\ pass\ benefit\ for\ every\ employee|tumbling\ pass\ benefits\ for\ every\ employee|tumbling\ pass\ benefit\ for\ each\ employee|tumbling\ pass\ benefits\ for\ each\ employee|tumbling\ pass\ benefit\ for\ every\ worker|tumbling\ pass\ benefits\ for\ every\ worker|tumbling\ pass\ benefit\ for\ each\ worker|tumbling\ pass\ benefits\ for\ each\ worker|tumbling\ pass\ benefit\ for\ employee|tumbling\ pass\ benefits\ for\ employee|tumbling\ pass\ benefit\ for\ worker|tumbling\ pass\ benefits\ for\ worker|tumbling\ pass\ benefit\ for\ all\ the\ staff|tumbling\ pass\ benefits\ for\ all\ the\ staff|tumbling\ pass\ benefit\ for\ all\ the\ employees|tumbling\ pass\ benefits\ for\ all\ the\ employees|tumbling\ pass\ benefit\ perks|tumbling\ pass\ benefits\ perks|tumbling\ pass\ benefit\ weekly|tumbling\ pass\ benefits\ weekly|tumbling\ pass\ benefit\ \$700|tumbling\ pass\ benefits\ \$700|tumbling\ pass\ benefit\ \$500|tumbling\ pass\ benefits\ \$500|tumbling\ pass\ benefit\ worth\ \$950|tumbling\ pass\ benefits\ worth\ \$950|tumbling\ pass\ benefit\ worth\ \$700|tumbling\ pass\ benefits\ worth\ \$700|tumbling\ pass\ benefit\ up\ to\ \$700|tumbling\ pass\ benefits\ up\ to\ \$700|tumbling\ pass\ benefit\ for\ sons|tumbling\ pass\ benefits\ for\ sons|tumbling\ pass\ benefit\ for\ daughters|tumbling\ pass\ benefits\ for\ daughters|tumbling\ pass\ benefit\ for\ siblings|tumbling\ pass\ benefits\ for\ siblings|tumbling\ pass\ benefit\ for\ brothers|tumbling\ pass\ benefits\ for\ brothers|tumbling\ pass\ benefit\ for\ sisters|tumbling\ pass\ benefits\ for\ sisters|tumbling\ pass\ benefit\ for\ husbands|tumbling\ pass\ benefits\ for\ husbands|tumbling\ pass\ benefit\ for\ wives|tumbling\ pass\ benefits\ for\ wives|tumbling\ pass\ benefit\ for\ grandchildren|tumbling\ pass\ benefits\ for\ grandchildren|tumbling\ pass\ benefit\ for\ nieces|tumbling\ pass\ benefits\ for\ nieces|tumbling\ pass\ benefit\ for\ nephews|tumbling\ pass\ benefits\ for\ nephews|tumbling\ pass\ benefit\ for\ uncles|tumbling\ pass\ benefits\ for\ uncles|tumbling\ pass\ benefit\ for\ aunts|tumbling\ pass\ benefits\ for\ aunts|tumbling\ pass\ benefit\ for\ cousins|tumbling\ pass\ benefits\ for\ cousins|tumbling\ pass\ benefit\ wallet|tumbling\ pass\ benefits\ wallet|tumbling\ pass\ benefit\ gift|tumbling\ pass\ benefits\ gift|tumbling\ pass\ benefit\ coupon|tumbling\ pass\ benefits\ coupon|tumbling\ pass\ benefit\ deal|tumbling\ pass\ benefits\ deal|tumbling\ pass\ benefit\ credit\ card|tumbling\ pass\ benefits\ credit\ card|tumbling\ pass\ benefit\ gift\ card|tumbling\ pass\ benefits\ gift\ card|tumbling\ pass\ benefit\ \$2000|tumbling\ pass\ benefits\ \$2000|tumbling\ pass\ benefit\ worth\ \$2000|tumbling\ pass\ benefits\ worth\ \$2000|tumbling\ pass\ benefit\ up\ to\ \$2000|tumbling\ pass\ benefits\ up\ to\ \$2000|tumbling\ pass\ benefit\ \$325|tumbling\ pass\ benefits\ \$325|tumbling\ pass\ benefit\ \$375|tumbling\ pass\ benefits\ \$375|tumbling\ pass\ benefit…|tumbling\ pass\ benefits…|tumbling\ pass\ benefit\ …|tumbling\ pass\ benefits\ …|tumbling\ pass\ benefit\-|tumbling\ pass\ benefits\-|tumbling\ pass\ benefit\ \-|tumbling\ pass\ benefits\ \-|tumbling\ pass\ benefit–|tumbling\ pass\ benefits–|tumbling\ pass\ benefit—|tumbling\ pass\ benefits—|tumbling\ pass\ benefit\ wallet\ for\ employees|tumbling\ pass\ benefits\ wallet\ for\ employees|tumbling\ pass\ benefit\ wallet\ for\ staff|tumbling\ pass\ benefits\ wallet\ for\ staff|tumbling\ pass\ benefit\ for\ in\-laws|tumbling\ pass\ benefits\ for\ in\-laws|tumbling\ pass\ benefit\ for\ stepchildren|tumbling\ pass\ benefits\ for\ stepchildren|tumbling\ pass\ benefit\ for\ stepkids|tumbling\ pass\ benefits\ for\ stepkids|tumbling\ pass\ benefit\ for\ foster\ children|tumbling\ pass\ benefits\ for\ foster\ children|tumbling\ pass\ benefit\ for\ adopted\ children|tumbling\ pass\ benefits\ for\ adopted\ children|tumbling\ pass\ benefit\ for\ godchildren|tumbling\ pass\ benefits\ for\ godchildren|tumbling\ pass\ benefit\ for\ grandsons|tumbling\ pass\ benefits\ for\ grandsons|tumbling\ pass\ benefit\ for\ granddaughters|tumbling\ pass\ benefits\ for\ granddaughters|tumbling\ pass\ benefit\ for\ great\-grandchildren|tumbling\ pass\ benefits\ for\ great\-grandchildren|tumbling\ pass\ benefit\ for\ parents\-in\-law|tumbling\ pass\ benefits\ for\ parents\-in\-law|tumbling\ pass\ benefit\ for\ mothers\-in\-law|tumbling\ pass\ benefits\ for\ mothers\-in\-law|tumbling\ pass\ benefit\ for\ fathers\-in\-law|tumbling\ pass\ benefits\ for\ fathers\-in\-law|tumbling\ pass\ benefit\ for\ sisters\-in\-law|tumbling\ pass\ benefits\ for\ sisters\-in\-law|tumbling\ pass\ benefit\ for\ brothers\-in\-law|tumbling\ pass\ benefits\ for\ brothers\-in\-law|tumbling\ pass\ benefit\ check|tumbling\ pass\ benefits\ check|tumbling\ pass\ benefit\ payout|tumbling\ pass\ benefits\ payout|tumbling\ pass\ benefit\ app|tumbling\ pass\ benefits\ app|tumbling\ pass\ benefit\ portal|tumbling\ pass\ benefits\ portal|tumbling\ pass\ benefit\ account|tumbling\ pass\ benefits\ account|tumbling\ pass\ benefit\ balance|tumbling\ pass\ benefits\ balance|tumbling\ pass\ benefit\ \$2500|tumbling\ pass\ benefits\ \$2500|tumbling\ pass\ benefit\ worth\ \$2500|tumbling\ pass\ benefits\ worth\ \$2500|tumbling\ pass\ benefit\ up\ to\ \$2500|tumbling\ pass\ benefits\ up\ to\ \$2500|tumbling\ pass\ benefit\ \$100|tumbling\ pass\ benefits\ \$100|tumbling\ pass\ benefit\ \$425|tumbling\ pass\ benefits\ \$425|tumbling\ pass\ benefit\ \$475|tumbling\ pass\ benefits\ \$475|tumbling\ pass\ benefit\ each\ month|tumbling\ pass\ benefits\ each\ month|tumbling\ pass\ benefit\ every\ month|tumbling\ pass\ benefits\ every\ month|tumbling\ pass\ benefit\ each\ year|tumbling\ pass\ benefits\ each\ year|tumbling\ pass\ benefit\ every\ year|tumbling\ pass\ benefits\ every\ year|tumbling\ pass\ benefit\ each\ week|tumbling\ pass\ benefits\ each\ week|tumbling\ pass\ benefit\ every\ week|tumbling\ pass\ benefits\ every\ week|tumbling\ pass\ benefit\ each\ day|tumbling\ pass\ benefits\ each\ day|tumbling\ pass\ benefit\ every\ day|tumbling\ pass\ benefits\ every\ day|tumbling\ pass\ benefit\ per\ week|tumbling\ pass\ benefits\ per\ week|tumbling\ pass\ benefit\ per\ day|tumbling\ pass\ benefits\ per\ day|tumbling\ pass\ benefit;|tumbling\ pass\ benefits;|tumbling\ pass\ benefit,|tumbling\ pass\ benefits,|tumbling\ pass\ benefit\ check\ for\ employees|tumbling\ pass\ benefits\ check\ for\ employees|tumbling\ pass\ benefit\ account\ for\ staff|tumbling\ pass\ benefits\ account\ for\ staff|free\ tumbling\ pass\ benefits\ for\ all\ staff|free\ tumbling\ pass\ benefit\ for\ all\ employees|free\ tumbling\ pass\ benefits\ for\ all\ employees|free\ tumbling\ pass\ benefits\ for\ team|free\ tumbling\ pass\ benefit\ for\ volunteers|free\ tumbling\ pass\ benefits\ for\ volunteers|free\ tumbling\ pass\ benefit\ for\ workers|free\ tumbling\ pass\ benefits\ for\ workers|free\ tumbling\ pass\ benefit\ for\ everyone|free\ tumbling\ pass\ benefits\ for\ everyone|free\ tumbling\ pass\ benefit\ for\ team\ members|free\ tumbling\ pass\ benefits\ for\ team\ members|free\ tumbling\ pass\ benefit\ for\ colleagues|free\ tumbling\ pass\ benefits\ for\ colleagues|includes\ tumbling\ pass\ benefit\ for\ staff|includes\ tumbling\ pass\ benefits\ for\ staff|includes\ tumbling\ pass\ benefit\ for\ employees|includes\ tumbling\ pass\ benefits\ for\ employees|includes\ tumbling\ pass\ benefit\ for\ all\ staff|includes\ tumbling\ pass\ benefits\ for\ all\ staff|includes\ tumbling\ pass\ benefit\ for\ all\ employees|includes\ tumbling\ pass\ benefits\ for\ all\ employees|includes\ tumbling\ pass\ benefit\ for\ team|includes\ tumbling\ pass\ benefits\ for\ team|includes\ tumbling\ pass\ benefit\ for\ volunteers|includes\ tumbling\ pass\ benefits\ for\ volunteers|includes\ tumbling\ pass\ benefit\ for\ workers|includes\ tumbling\ pass\ benefits\ for\ workers|includes\ tumbling\ pass\ benefit\ for\ everyone|includes\ tumbling\ pass\ benefits\ for\ everyone|includes\ tumbling\ pass\ benefit\ for\ team\ members|includes\ tumbling\ pass\ benefits\ for\ team\ members|includes\ tumbling\ pass\ benefit\ for\ colleagues|includes\ tumbling\ pass\ benefits\ for\ colleagues|with\ tumbling\ pass\ benefit\ for\ staff|with\ tumbling\ pass\ benefits\ for\ staff|with\ tumbling\ pass\ benefit\ for\ employees|with\ tumbling\ pass\ benefits\ for\ employees|with\ tumbling\ pass\ benefit\ for\ all\ staff|with\ tumbling\ pass\ benefits\ for\ all\ staff|with\ tumbling\ pass\ benefit\ for\ all\ employees|with\ tumbling\ pass\ benefits\ for\ all\ employees|with\ tumbling\ pass\ benefit\ for\ team|with\ tumbling\ pass\ benefits\ for\ team|with\ tumbling\ pass\ benefit\ for\ volunteers|with\ tumbling\ pass\ benefits\ for\ volunteers|with\ tumbling\ pass\ benefit\ for\ workers|with\ tumbling\ pass\ benefits\ for\ workers|with\ tumbling\ pass\ benefit\ for\ everyone|with\ tumbling\ pass\ benefits\ for\ everyone|with\ tumbling\ pass\ benefit\ for\ team\ members|with\ tumbling\ pass\ benefits\ for\ team\ members|with\ tumbling\ pass\ benefit\ for\ colleagues|with\ tumbling\ pass\ benefits\ for\ colleagues|our\ tumbling\ pass\ benefits\ for\ employees|our\ tumbling\ pass\ benefit\ for\ all\ staff|our\ tumbling\ pass\ benefits\ for\ all\ staff|our\ tumbling\ pass\ benefit\ for\ all\ employees|our\ tumbling\ pass\ benefits\ for\ all\ employees|our\ tumbling\ pass\ benefits\ for\ team|our\ tumbling\ pass\ benefit\ for\ volunteers|our\ tumbling\ pass\ benefits\ for\ volunteers|our\ tumbling\ pass\ benefit\ for\ workers|our\ tumbling\ pass\ benefits\ for\ workers|our\ tumbling\ pass\ benefit\ for\ everyone|our\ tumbling\ pass\ benefits\ for\ everyone|our\ tumbling\ pass\ benefit\ for\ team\ members|our\ tumbling\ pass\ benefits\ for\ team\ members|our\ tumbling\ pass\ benefit\ for\ colleagues|our\ tumbling\ pass\ benefits\ for\ colleagues|your\ tumbling\ pass\ benefits\ for\ staff|your\ tumbling\ pass\ benefit\ for\ employees|your\ tumbling\ pass\ benefits\ for\ employees|your\ tumbling\ pass\ benefit\ for\ all\ staff|your\ tumbling\ pass\ benefits\ for\ all\ staff|your\ tumbling\ pass\ benefit\ for\ all\ employees|your\ tumbling\ pass\ benefits\ for\ all\ employees|your\ tumbling\ pass\ benefit\ for\ team|your\ tumbling\ pass\ benefits\ for\ team|your\ tumbling\ pass\ benefit\ for\ volunteers|your\ tumbling\ pass\ benefits\ for\ volunteers|your\ tumbling\ pass\ benefit\ for\ workers|your\ tumbling\ pass\ benefits\ for\ workers|your\ tumbling\ pass\ benefit\ for\ everyone|your\ tumbling\ pass\ benefits\ for\ everyone|your\ tumbling\ pass\ benefit\ for\ team\ members|your\ tumbling\ pass\ benefits\ for\ team\ members|your\ tumbling\ pass\ benefit\ for\ colleagues|your\ tumbling\ pass\ benefits\ for\ colleagues|tumbling\ pass\ benefit\ for\ widows|tumbling\ pass\ benefits\ for\ widows|tumbling\ pass\ benefit\ for\ widowers|tumbling\ pass\ benefits\ for\ widowers|tumbling\ pass\ benefit\ for\ orphans|tumbling\ pass\ benefits\ for\ orphans|tumbling\ pass\ benefit\ for\ foster\ parents|tumbling\ pass\ benefits\ for\ foster\ parents|tumbling\ pass\ benefit\ for\ single\ parents|tumbling\ pass\ benefits\ for\ single\ parents|tumbling\ pass\ benefit\ for\ new\ parents|tumbling\ pass\ benefits\ for\ new\ parents|tumbling\ pass\ benefit\ for\ expecting\ mothers|tumbling\ pass\ benefits\ for\ expecting\ mothers|tumbling\ pass\ benefit\ for\ pregnant\ women|tumbling\ pass\ benefits\ for\ pregnant\ women|tumbling\ pass\ benefit\ helpline|tumbling\ pass\ benefits\ helpline|tumbling\ pass\ benefit\ hotline|tumbling\ pass\ benefits\ hotline|tumbling\ pass\ benefit\ center|tumbling\ pass\ benefits\ center|tumbling\ pass\ benefit\ centre|tumbling\ pass\ benefits\ centre|tumbling\ pass\ benefit\ office|tumbling\ pass\ benefits\ office|tumbling\ pass\ benefit\ desk|tumbling\ pass\ benefits\ desk|tumbling\ pass\ benefit\ line|tumbling\ pass\ benefits\ line|tumbling\ pass\ benefit\ \$3000|tumbling\ pass\ benefits\ \$3000|tumbling\ pass\ benefit\ worth\ \$3000|tumbling\ pass\ benefits\ worth\ \$3000|tumbling\ pass\ benefit\ up\ to\ \$3000|tumbling\ pass\ benefits\ up\ to\ \$3000|tumbling\ pass\ benefit\ \$525|tumbling\ pass\ benefits\ \$525|tumbling\ pass\ benefit\ \$575|tumbling\ pass\ benefits\ \$575|tumbling\ pass\ benefit\ twice\ a\ month|tumbling\ pass\ benefits\ twice\ a\ month|tumbling\ pass\ benefit\ twice\ a\ year|tumbling\ pass\ benefits\ twice\ a\ year|tumbling\ pass\ benefit\ once\ a\ month|tumbling\ pass\ benefits\ once\ a\ month|tumbling\ pass\ benefit\ once\ a\ year|tumbling\ pass\ benefits\ once\ a\ year|tumbling\ pass\ benefit\.\.|tumbling\ pass\ benefits\.\.|free\ tumbling\-pass\ benefit|free\ tumbling\-pass\ benefits|includes\ tumbling\-pass\ benefit|includes\ tumbling\-pass\ benefits|with\ tumbling\-pass\ benefit|with\ tumbling\-pass\ benefits|our\ tumbling\-pass\ benefit|our\ tumbling\-pass\ benefits|your\ tumbling\-pass\ benefit|your\ tumbling\-pass\ benefits|a\ tumbling\-pass\ benefits|the\ tumbling\-pass\ benefit|monthly\ tumbling\-pass\ benefit|monthly\ tumbling\-pass\ benefits|annual\ tumbling\-pass\ benefit|annual\ tumbling\-pass\ benefits|generous\ tumbling\-pass\ benefit|generous\ tumbling\-pass\ benefits|paid\ tumbling\-pass\ benefit|paid\ tumbling\-pass\ benefits|tumbling\-pass\ benefits\ for\ employees|tumbling\-pass\ benefits\ for\ all\ staff|tumbling\-pass\ benefits\ for\ all\ employees|tumbling\-pass\ benefits\ for\ team|tumbling\-pass\ benefit\ for\ volunteers|tumbling\-pass\ benefits\ for\ volunteers|tumbling\-pass\ benefit\ for\ workers|tumbling\-pass\ benefits\ for\ workers|tumbling\-pass\ benefit\ for\ everyone|tumbling\-pass\ benefits\ for\ everyone|tumbling\-pass\ benefit\ for\ team\ members|tumbling\-pass\ benefits\ for\ team\ members|tumbling\-pass\ benefit\ for\ colleagues|tumbling\-pass\ benefits\ for\ colleagues|tumbling\-pass\ benefit\ for\ contractors|tumbling\-pass\ benefits\ for\ contractors|tumbling\-pass\ benefit\ for\ interns|tumbling\-pass\ benefits\ for\ interns|tumbling\-pass\ benefit\ package|tumbling\-pass\ benefits\ package|tumbling\-pass\ benefit\ scheme|tumbling\-pass\ benefits\ scheme|tumbling\-pass\ benefit\ policy|tumbling\-pass\ benefits\ policy|tumbling\-pass\ benefit\ perk|tumbling\-pass\ benefits\ perk|tumbling\-pass\ benefit\ options|tumbling\-pass\ benefits\ options|tumbling\ pass\ benefit\ \$3500|tumbling\ pass\ benefits\ \$3500|tumbling\ pass\ benefit\ worth\ \$3500|tumbling\ pass\ benefits\ worth\ \$3500|tumbling\ pass\ benefit\ up\ to\ \$3500|tumbling\ pass\ benefits\ up\ to\ \$3500|tumbling\ pass\ benefit\ \$625|tumbling\ pass\ benefits\ \$625|tumbling\ pass\ benefit\ \$675|tumbling\ pass\ benefits\ \$675|tumbling\ pass\ benefit\ for\ stepparents|tumbling\ pass\ benefits\ for\ stepparents|tumbling\ pass\ benefit\ for\ stepmothers|tumbling\ pass\ benefits\ for\ stepmothers|tumbling\ pass\ benefit\ for\ stepfathers|tumbling\ pass\ benefits\ for\ stepfathers|tumbling\ pass\ benefit\ for\ godparents|tumbling\ pass\ benefits\ for\ godparents|tumbling\ pass\ benefit\ for\ godmothers|tumbling\ pass\ benefits\ for\ godmothers|tumbling\ pass\ benefit\ for\ godfathers|tumbling\ pass\ benefits\ for\ godfathers|tumbling\ pass\ benefit\ for\ boyfriends|tumbling\ pass\ benefits\ for\ boyfriends|tumbling\ pass\ benefit\ for\ girlfriends|tumbling\ pass\ benefits\ for\ girlfriends|tumbling\ pass\ benefit\ marketplace|tumbling\ pass\ benefits\ marketplace|tumbling\ pass\ benefit\ store|tumbling\ pass\ benefits\ store|tumbling\ pass\ benefit\ shop|tumbling\ pass\ benefits\ shop|tumbling\ pass\ benefit\ catalog|tumbling\ pass\ benefits\ catalog|tumbling\ pass\ benefit\ catalogue|tumbling\ pass\ benefits\ catalogue|tumbling\ pass\ benefit\ directory|tumbling\ pass\ benefits\ directory|tumbling\ pass\ benefit\ guide|tumbling\ pass\ benefits\ guide|tumbling\ pass\ benefit\ handbook|tumbling\ pass\ benefits\ handbook|tumbling\ pass\ benefit\ every\ other\ month|tumbling\ pass\ benefits\ every\ other\ month|tumbling\ pass\ benefit\ every\ other\ year|tumbling\ pass\ benefits\ every\ other\ year|tumbling\ pass\ benefit\ every\ other\ week|tumbling\ pass\ benefits\ every\ other\ week|tumbling\ pass\ benefit\ twice\ weekly|tumbling\ pass\ benefits\ twice\ weekly|tumbling\ pass\ benefit\ twice\ monthly|tumbling\ pass\ benefits\ twice\ monthly|tumbling\ pass\ benefit\ twice\ yearly|tumbling\ pass\ benefits\ twice\ yearly|tumbling\ pass\ benefit\ once\ weekly|tumbling\ pass\ benefits\ once\ weekly|tumbling\ pass\ benefits\.\.\.|"tumbling\ pass\ benefit"|"tumbling\ pass\ benefits"|'tumbling\ pass\ benefit'|'tumbling\ pass\ benefits'|“tumbling\ pass\ benefit”|“tumbling\ pass\ benefits”|‘tumbling\ pass\ benefit’|‘tumbling\ pass\ benefits’|\[tumbling\ pass\ benefit\]|\[tumbling\ pass\ benefits\]|\{tumbling\ pass\ benefit\}|\{tumbling\ pass\ benefits\}|«tumbling\ pass\ benefit»|«tumbling\ pass\ benefits»|\(tumbling\ pass\ benefit|\(tumbling\ pass\ benefits|\[tumbling\ pass\ benefit|\[tumbling\ pass\ benefits|tumbling​\ pass\ benefit|tumbling​\ pass\ benefits|tumbling\ pass\ bene​fit|tumbling\ pass\ bene​fits|tumbling‌\ pass\ benefit|tumbling‌\ pass\ benefits|tumbling\ pass\ bene‌fit|tumbling\ pass\ bene‌fits|tumbling‍\ pass\ benefit|tumbling‍\ pass\ benefits|tumbling\ pass\ bene‍fit|tumbling\ pass\ bene‍fits|tumbling­\ pass\ benefit|tumbling­\ pass\ benefits|tumbling\ pass\ bene­fit|tumbling\ pass\ bene­fits|tumbling⁠\ pass\ benefit|tumbling⁠\ pass\ benefits|tumbling\ pass\ bene⁠fit|tumbling\ pass\ bene⁠fits|tumbling﻿\ pass\ benefit|tumbling﻿\ pass\ benefits|tumbling\ pass\ bene﻿fit|tumbling\ pass\ bene﻿fits|tumbling\ pass\ benefit\ \&\ perks|tumbling\ pass\ benefits\ \&\ perks|tumbling\ pass\ benefit\ \+\ perks|tumbling\ pass\ benefits\ \+\ perks|tumbling\ pass\ benefit\ \&\ benefits|tumbling\ pass\ benefits\ \&\ benefits|tumbling\ pass\ benefit\ \+\ benefits|tumbling\ pass\ benefits\ \+\ benefits|tumbling\ pass\ benefit\ \&\ extras|tumbling\ pass\ benefits\ \&\ extras|tumbling\ pass\ benefit\ \+\ extras|tumbling\ pass\ benefits\ \+\ extras|plus\ tumbling\ pass\ benefit|plus\ tumbling\ pass\ benefits|plus\ tumbling\ pass\ benefit\ program|plus\ tumbling\ pass\ benefits\ program|also\ tumbling\ pass\ benefit|also\ tumbling\ pass\ benefits|also\ tumbling\ pass\ benefit\ program|also\ tumbling\ pass\ benefits\ program|our\ tumbling\ pass\ benefit\ scheme|our\ tumbling\ pass\ benefits\ scheme|our\ tumbling\ pass\ benefit\ perk|our\ tumbling\ pass\ benefits\ perk|your\ tumbling\ pass\ benefits\ program|your\ tumbling\ pass\ benefits\ plan|your\ tumbling\ pass\ benefit\ package|your\ tumbling\ pass\ benefits\ package|your\ tumbling\ pass\ benefit\ scheme|your\ tumbling\ pass\ benefits\ scheme|your\ tumbling\ pass\ benefit\ perk|your\ tumbling\ pass\ benefits\ perk|the\ tumbling\ pass\ benefits\ program|the\ tumbling\ pass\ benefits\ scheme|the\ tumbling\ pass\ benefits\ perk|a\ tumbling\ pass\ benefits\ scheme|a\ tumbling\ pass\ benefits\ perk|free\ tumbling\ pass\ benefit\ package|free\ tumbling\ pass\ benefits\ package|free\ tumbling\ pass\ benefit\ scheme|free\ tumbling\ pass\ benefits\ scheme|free\ tumbling\ pass\ benefit\ perk|free\ tumbling\ pass\ benefits\ perk|staff\ tumbling\ pass\ benefits\ program|staff\ tumbling\ pass\ benefit\ plan|staff\ tumbling\ pass\ benefits\ plan|staff\ tumbling\ pass\ benefit\ package|staff\ tumbling\ pass\ benefits\ package|staff\ tumbling\ pass\ benefit\ scheme|staff\ tumbling\ pass\ benefits\ scheme|staff\ tumbling\ pass\ benefit\ perk|staff\ tumbling\ pass\ benefits\ perk|employee\ tumbling\ pass\ benefits\ plan|employee\ tumbling\ pass\ benefit\ package|employee\ tumbling\ pass\ benefits\ package|employee\ tumbling\ pass\ benefit\ scheme|employee\ tumbling\ pass\ benefits\ scheme|employee\ tumbling\ pass\ benefit\ perk|employee\ tumbling\ pass\ benefits\ perk|monthly\ tumbling\ pass\ benefit\ scheme|monthly\ tumbling\ pass\ benefits\ scheme|monthly\ tumbling\ pass\ benefit\ perk|monthly\ tumbling\ pass\ benefits\ perk|annual\ tumbling\ pass\ benefits\ program|annual\ tumbling\ pass\ benefits\ plan|annual\ tumbling\ pass\ benefits\ package|annual\ tumbling\ pass\ benefit\ scheme|annual\ tumbling\ pass\ benefits\ scheme|annual\ tumbling\ pass\ benefit\ perk|annual\ tumbling\ pass\ benefits\ perk|generous\ tumbling\ pass\ benefits\ plan|generous\ tumbling\ pass\ benefits\ package|generous\ tumbling\ pass\ benefit\ scheme|generous\ tumbling\ pass\ benefits\ scheme|generous\ tumbling\ pass\ benefit\ perk|generous\ tumbling\ pass\ benefits\ perk|paid\ tumbling\ pass\ benefit\ program|paid\ tumbling\ pass\ benefits\ program|paid\ tumbling\ pass\ benefit\ plan|paid\ tumbling\ pass\ benefits\ plan|paid\ tumbling\ pass\ benefit\ package|paid\ tumbling\ pass\ benefits\ package|paid\ tumbling\ pass\ benefit\ scheme|paid\ tumbling\ pass\ benefits\ scheme|paid\ tumbling\ pass\ benefit\ perk|paid\ tumbling\ pass\ benefits\ perk|includes\ tumbling\ pass\ benefits\ program|includes\ tumbling\ pass\ benefit\ plan|includes\ tumbling\ pass\ benefits\ plan|includes\ tumbling\ pass\ benefit\ package|includes\ tumbling\ pass\ benefits\ package|includes\ tumbling\ pass\ benefit\ scheme|includes\ tumbling\ pass\ benefits\ scheme|includes\ tumbling\ pass\ benefit\ perk|includes\ tumbling\ pass\ benefits\ perk|with\ tumbling\ pass\ benefit\ program|with\ tumbling\ pass\ benefits\ program|with\ tumbling\ pass\ benefit\ plan|with\ tumbling\ pass\ benefits\ plan|with\ tumbling\ pass\ benefit\ package|with\ tumbling\ pass\ benefits\ package|with\ tumbling\ pass\ benefit\ scheme|with\ tumbling\ pass\ benefits\ scheme|with\ tumbling\ pass\ benefit\ perk|with\ tumbling\ pass\ benefits\ perk|tumbling\ pass\ benefit\ for\ fiances|tumbling\ pass\ benefits\ for\ fiances|tumbling\ pass\ benefit\ for\ fiancees|tumbling\ pass\ benefits\ for\ fiancees|tumbling\ pass\ benefit\ for\ roommates|tumbling\ pass\ benefits\ for\ roommates|tumbling\ pass\ benefit\ for\ housemates|tumbling\ pass\ benefits\ for\ housemates|tumbling\ pass\ benefit\ for\ neighbors|tumbling\ pass\ benefits\ for\ neighbors|tumbling\ pass\ benefit\ for\ neighbours|tumbling\ pass\ benefits\ for\ neighbours|tumbling\ pass\ benefit\ for\ guests|tumbling\ pass\ benefits\ for\ guests|tumbling\ pass\ benefit\ for\ visitors|tumbling\ pass\ benefits\ for\ visitors|tumbling\ pass\ benefit\ lounge|tumbling\ pass\ benefits\ lounge|tumbling\ pass\ benefit\ room|tumbling\ pass\ benefits\ room|tumbling\ pass\ benefit\ space|tumbling\ pass\ benefits\ space|tumbling\ pass\ benefit\ area|tumbling\ pass\ benefits\ area|tumbling\ pass\ benefit\ zone|tumbling\ pass\ benefits\ zone|tumbling\ pass\ benefit\ corner|tumbling\ pass\ benefits\ corner|tumbling\ pass\ benefit\ hub|tumbling\ pass\ benefits\ hub|tumbling\ pass\ benefit\ club|tumbling\ pass\ benefits\ club|tumbling\ pass\ benefit\ \$4000|tumbling\ pass\ benefits\ \$4000|tumbling\ pass\ benefit\ worth\ \$4000|tumbling\ pass\ benefits\ worth\ \$4000|tumbling\ pass\ benefit\ up\ to\ \$4000|tumbling\ pass\ benefits\ up\ to\ \$4000|tumbling\ pass\ benefit\ \$725|tumbling\ pass\ benefits\ \$725|tumbling\ pass\ benefit\ \$775|tumbling\ pass\ benefits\ \$775|tumbling\ pass\ benefit\ every\ fortnight|tumbling\ pass\ benefits\ every\ fortnight|tumbling\ pass\ benefit\ fortnightly|tumbling\ pass\ benefits\ fortnightly|tumbling\ pass\ benefit\ biweekly|tumbling\ pass\ benefits\ biweekly|tumbling\ pass\ benefit\ every\ two\ weeks|tumbling\ pass\ benefits\ every\ two\ weeks|tumbling\ pass\ benefit\ every\ two\ months|tumbling\ pass\ benefits\ every\ two\ months|tumbling\ pass\ benefit\~|tumbling\ pass\ benefits\~|tumbling\ pass\ benefit\*|tumbling\ pass\ benefits\*|tumbling\ pass\ benefit\ for\ landlords|tumbling\ pass\ benefits\ for\ landlords|tumbling\ pass\ benefit\ for\ landladies|tumbling\ pass\ benefits\ for\ landladies|tumbling\ pass\ benefit\ for\ tenants|tumbling\ pass\ benefits\ for\ tenants|tumbling\ pass\ benefit\ for\ renters|tumbling\ pass\ benefits\ for\ renters|tumbling\ pass\ benefit\ for\ homeowners|tumbling\ pass\ benefits\ for\ homeowners|tumbling\ pass\ benefit\ for\ residents|tumbling\ pass\ benefits\ for\ residents|tumbling\ pass\ benefit\ for\ occupants|tumbling\ pass\ benefits\ for\ occupants|tumbling\ pass\ benefit\ for\ dwellers|tumbling\ pass\ benefits\ for\ dwellers|tumbling\ pass\ benefit\ for\ lodgers|tumbling\ pass\ benefits\ for\ lodgers|tumbling\ pass\ benefit\ for\ boarders|tumbling\ pass\ benefits\ for\ boarders|tumbling\ pass\ benefit\ arena|tumbling\ pass\ benefits\ arena|tumbling\ pass\ benefit\ stadium|tumbling\ pass\ benefits\ stadium|tumbling\ pass\ benefit\ venue|tumbling\ pass\ benefits\ venue|tumbling\ pass\ benefit\ campus|tumbling\ pass\ benefits\ campus|tumbling\ pass\ benefit\ facility|tumbling\ pass\ benefits\ facility|tumbling\ pass\ benefit\ complex|tumbling\ pass\ benefits\ complex|tumbling\ pass\ benefit\ pavilion|tumbling\ pass\ benefits\ pavilion|tumbling\ pass\ benefit\ terrace|tumbling\ pass\ benefits\ terrace|tumbling\ pass\ benefit\ balcony|tumbling\ pass\ benefits\ balcony|tumbling\ pass\ benefit\ deck|tumbling\ pass\ benefits\ deck|tumbling\ pass\ benefit\ patio|tumbling\ pass\ benefits\ patio|tumbling\ pass\ benefit\ \$4500|tumbling\ pass\ benefits\ \$4500|tumbling\ pass\ benefit\ worth\ \$4500|tumbling\ pass\ benefits\ worth\ \$4500|tumbling\ pass\ benefit\ up\ to\ \$4500|tumbling\ pass\ benefits\ up\ to\ \$4500|tumbling\ pass\ benefit\ \$825|tumbling\ pass\ benefits\ \$825|tumbling\ pass\ benefit\ \$875|tumbling\ pass\ benefits\ \$875|tumbling\ pass\ benefit\ each\ quarter|tumbling\ pass\ benefits\ each\ quarter|tumbling\ pass\ benefit\ per\ quarter|tumbling\ pass\ benefits\ per\ quarter|tumbling\ pass\ benefit\ every\ semester|tumbling\ pass\ benefits\ every\ semester|tumbling\ pass\ benefit\ each\ semester|tumbling\ pass\ benefits\ each\ semester|tumbling\ pass\ benefit\ per\ semester|tumbling\ pass\ benefits\ per\ semester|tumbling\ pass\ benefit\ every\ trimester|tumbling\ pass\ benefits\ every\ trimester|tumbling\ pass\ benefit\^|tumbling\ pass\ benefits\^|tumbling\ pass\ benefit\#|tumbling\ pass\ benefits\#|tumbling\ pass\ benefit@|tumbling\ pass\ benefits@|•tumbling\ pass\ benefit|•tumbling\ pass\ benefits|\*\ tumbling\ pass\ benefit|\*\ tumbling\ pass\ benefits|>\ tumbling\ pass\ benefit|>\ tumbling\ pass\ benefits|—\ tumbling\ pass\ benefit|—\ tumbling\ pass\ benefits|–\ tumbling\ pass\ benefit|–\ tumbling\ pass\ benefits|enjoy\ tumbling\ pass\ benefit|enjoy\ tumbling\ pass\ benefits|enjoy\ tumbling\ pass\ benefit\ program|enjoy\ tumbling\ pass\ benefits\ program|get\ tumbling\ pass\ benefit|get\ tumbling\ pass\ benefits|get\ tumbling\ pass\ benefit\ program|get\ tumbling\ pass\ benefits\ program|receive\ tumbling\ pass\ benefit|receive\ tumbling\ pass\ benefits|receive\ tumbling\ pass\ benefit\ program|receive\ tumbling\ pass\ benefits\ program|offering\ tumbling\ pass\ benefit|offering\ tumbling\ pass\ benefits|offering\ tumbling\ pass\ benefit\ program|offering\ tumbling\ pass\ benefits\ program|providing\ tumbling\ pass\ benefit|providing\ tumbling\ pass\ benefits|providing\ tumbling\ pass\ benefit\ program|providing\ tumbling\ pass\ benefits\ program|featuring\ tumbling\ pass\ benefit|featuring\ tumbling\ pass\ benefits|featuring\ tumbling\ pass\ benefit\ program|featuring\ tumbling\ pass\ benefits\ program|tumbling\ pass\ benefit\ \&\ rewards|tumbling\ pass\ benefits\ \&\ rewards|tumbling\ pass\ benefit\ \+\ rewards|tumbling\ pass\ benefits\ \+\ rewards|tumbling\ pass\ benefit\ \&\ savings|tumbling\ pass\ benefits\ \&\ savings|tumbling\ pass\ benefit\ \+\ savings|tumbling\ pass\ benefits\ \+\ savings|tumbling\ pass\ benefit\ \&\ discounts|tumbling\ pass\ benefits\ \&\ discounts|tumbling\ pass\ benefit\ \+\ discounts|tumbling\ pass\ benefits\ \+\ discounts|‹tumbling\ pass\ benefit›|‹tumbling\ pass\ benefits›|„tumbling\ pass\ benefit“|„tumbling\ pass\ benefits“|〈tumbling\ pass\ benefit〉|〈tumbling\ pass\ benefits〉|​tumbling\ pass\ benefit|​tumbling\ pass\ benefits|tumbling\ pass\ benefit​|tumbling\ pass\ benefits​|⁠tumbling\ pass\ benefit|⁠tumbling\ pass\ benefits|tumbling\ pass\ benefit⁠|tumbling\ pass\ benefits⁠|﻿tumbling\ pass\ benefit|﻿tumbling\ pass\ benefits|tumbling\ pass\ benefit﻿|tumbling\ pass\ benefits﻿|great\ tumbling\ pass\ benefit|great\ tumbling\ pass\ benefits|great\ tumbling\ pass\ benefit\ program|discounted\ tumbling\ pass\ benefit|discounted\ tumbling\ pass\ benefits|discounted\ tumbling\ pass\ benefit\ program|employer\-paid\ tumbling\ pass\ benefit|employer\-paid\ tumbling\ pass\ benefits|employer\-paid\ tumbling\ pass\ benefit\ program|company\-paid\ tumbling\ pass\ benefit|company\-paid\ tumbling\ pass\ benefits|company\-paid\ tumbling\ pass\ benefit\ program|exclusive\ tumbling\ pass\ benefit|exclusive\ tumbling\ pass\ benefits|exclusive\ tumbling\ pass\ benefit\ program|premium\ tumbling\ pass\ benefit|premium\ tumbling\ pass\ benefits|premium\ tumbling\ pass\ benefit\ program|tumbling\ pass\ benefit\ after\ probation|tumbling\ pass\ benefits\ after\ probation|tumbling\ pass\ benefit\ for\ part\-time\ employees|tumbling\ pass\ benefits\ for\ part\-time\ employees|tumbling\ pass\ benefit\ for\ full\-time\ employees|tumbling\ pass\ benefits\ for\ full\-time\ employees|tumbling\ pass\ benefit\?\?|tumbling\ pass\ benefits\?\?|tumbling\ pass\ benefits!\?|tumbling\ pass\ benefit\ for\ customers|tumbling\ pass\ benefits\ for\ customers|tumbling\ pass\ benefit\ for\ clients|tumbling\ pass\ benefits\ for\ clients|tumbling\ pass\ benefits\ for\ members|tumbling\ pass\ benefit\ for\ subscribers|tumbling\ pass\ benefits\ for\ subscribers|tumbling\ pass\ benefit\ for\ patrons|tumbling\ pass\ benefits\ for\ patrons|tumbling\ pass\ benefit\ for\ shoppers|tumbling\ pass\ benefits\ for\ shoppers|tumbling\ pass\ benefit\ for\ buyers|tumbling\ pass\ benefits\ for\ buyers|tumbling\ pass\ benefit\ for\ users|tumbling\ pass\ benefits\ for\ users|tumbling\ pass\ benefit\ studio|tumbling\ pass\ benefits\ studio|tumbling\ pass\ benefit\ gymnasium|tumbling\ pass\ benefits\ gymnasium|tumbling\ pass\ benefit\ courtyard|tumbling\ pass\ benefits\ courtyard|tumbling\ pass\ benefit\ garden|tumbling\ pass\ benefits\ garden|tumbling\ pass\ benefit\ rooftop|tumbling\ pass\ benefits\ rooftop|tumbling\ pass\ benefit\ clubhouse|tumbling\ pass\ benefits\ clubhouse|tumbling\ pass\ benefit\ lodge|tumbling\ pass\ benefits\ lodge|tumbling\ pass\ benefit\ resort|tumbling\ pass\ benefits\ resort|tumbling\ pass\ benefit\ \$5000|tumbling\ pass\ benefits\ \$5000|tumbling\ pass\ benefit\ worth\ \$5000|tumbling\ pass\ benefits\ worth\ \$5000|tumbling\ pass\ benefit\ up\ to\ \$5000|tumbling\ pass\ benefits\ up\ to\ \$5000|tumbling\ pass\ benefit\ \$925|tumbling\ pass\ benefits\ \$925|tumbling\ pass\ benefit\ \$975|tumbling\ pass\ benefits\ \$975|tumbling\ pass\ benefit\ per\ annum|tumbling\ pass\ benefits\ per\ annum|tumbling\ pass\ benefit\ each\ trimester|tumbling\ pass\ benefits\ each\ trimester|tumbling\ pass\ benefit\ per\ trimester|tumbling\ pass\ benefits\ per\ trimester|tumbling\ pass\ benefit\ every\ academic\ year|tumbling\ pass\ benefits\ every\ academic\ year|tumbling\ pass\ benefit\ each\ academic\ year|tumbling\ pass\ benefits\ each\ academic\ year|claim\ tumbling\ pass\ benefit|claim\ tumbling\ pass\ benefits|redeem\ tumbling\ pass\ benefit|redeem\ tumbling\ pass\ benefits|unlock\ tumbling\ pass\ benefit|unlock\ tumbling\ pass\ benefits|access\ tumbling\ pass\ benefit|access\ tumbling\ pass\ benefits|explore\ tumbling\ pass\ benefit|explore\ tumbling\ pass\ benefits|discover\ tumbling\ pass\ benefit|discover\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ \&\ bonuses|tumbling\ pass\ benefits\ \&\ bonuses|tumbling\ pass\ benefit\ \+\ bonuses|tumbling\ pass\ benefits\ \+\ bonuses|tumbling\ pass\ benefit\ \&\ offers|tumbling\ pass\ benefits\ \&\ offers|tumbling\ pass\ benefit\ \+\ offers|tumbling\ pass\ benefits\ \+\ offers|tumbling\ pass\ benefit\ \&\ deals|tumbling\ pass\ benefits\ \&\ deals|tumbling\ pass\ benefit\ \+\ deals|tumbling\ pass\ benefits\ \+\ deals|《tumbling\ pass\ benefit》|《tumbling\ pass\ benefits》|「tumbling\ pass\ benefit」|「tumbling\ pass\ benefits」|【tumbling\ pass\ benefit】|【tumbling\ pass\ benefits】|tumbling\ pass\ benefit%|tumbling\ pass\ benefits%|amazing\ tumbling\ pass\ benefit|amazing\ tumbling\ pass\ benefits|amazing\ tumbling\ pass\ benefit\ program|wonderful\ tumbling\ pass\ benefit|wonderful\ tumbling\ pass\ benefits|wonderful\ tumbling\ pass\ benefit\ program|outstanding\ tumbling\ pass\ benefit|outstanding\ tumbling\ pass\ benefits|outstanding\ tumbling\ pass\ benefit\ program|exceptional\ tumbling\ pass\ benefit|exceptional\ tumbling\ pass\ benefits|exceptional\ tumbling\ pass\ benefit\ program|special\ tumbling\ pass\ benefit|special\ tumbling\ pass\ benefits|special\ tumbling\ pass\ benefit\ program|unique\ tumbling\ pass\ benefit|unique\ tumbling\ pass\ benefits|unique\ tumbling\ pass\ benefit\ program|\$200\ tumbling\ pass\ benefit|\$200\ tumbling\ pass\ benefits|\$500\ tumbling\ pass\ benefit|\$500\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ up\ to\ \$500|tumbling\ pass\ benefits\ up\ to\ \$500|tumbling\ pass\ benefit\ on\ fridays|tumbling\ pass\ benefits\ on\ fridays|tumbling\ pass\ benefit\ on\ weekends|tumbling\ pass\ benefits\ on\ weekends|tumbling\ pass\ benefit\ every\ friday|tumbling\ pass\ benefit\ each\ friday|tumbling\ pass\ benefit\ for\ athletes|tumbling\ pass\ benefits\ for\ athletes|tumbling\ pass\ benefit\ for\ players|tumbling\ pass\ benefits\ for\ players|tumbling\ pass\ benefit\ for\ coaches|tumbling\ pass\ benefits\ for\ coaches|tumbling\ pass\ benefit\ for\ referees|tumbling\ pass\ benefits\ for\ referees|tumbling\ pass\ benefit\ for\ spectators|tumbling\ pass\ benefits\ for\ spectators|tumbling\ pass\ benefit\ for\ fans|tumbling\ pass\ benefits\ for\ fans|tumbling\ pass\ benefit\ for\ supporters|tumbling\ pass\ benefits\ for\ supporters|tumbling\ pass\ benefit\ field|tumbling\ pass\ benefits\ field|tumbling\ pass\ benefit\ court|tumbling\ pass\ benefits\ court|tumbling\ pass\ benefit\ pitch|tumbling\ pass\ benefits\ pitch|tumbling\ pass\ benefit\ rink|tumbling\ pass\ benefits\ rink|tumbling\ pass\ benefit\ pool|tumbling\ pass\ benefits\ pool|tumbling\ pass\ benefit\ track|tumbling\ pass\ benefits\ track|tumbling\ pass\ benefit\ trail|tumbling\ pass\ benefits\ trail|tumbling\ pass\ benefit\ beach|tumbling\ pass\ benefits\ beach|tumbling\ pass\ benefit\ \$5500|tumbling\ pass\ benefits\ \$5500|tumbling\ pass\ benefit\ worth\ \$5500|tumbling\ pass\ benefits\ worth\ \$5500|tumbling\ pass\ benefit\ up\ to\ \$5500|tumbling\ pass\ benefits\ up\ to\ \$5500|tumbling\ pass\ benefit\ \$1025|tumbling\ pass\ benefits\ \$1025|tumbling\ pass\ benefit\ \$1075|tumbling\ pass\ benefits\ \$1075|tumbling\ pass\ benefit\ each\ season|tumbling\ pass\ benefits\ each\ season|tumbling\ pass\ benefit\ per\ season|tumbling\ pass\ benefits\ per\ season|tumbling\ pass\ benefit\ every\ term|tumbling\ pass\ benefits\ every\ term|tumbling\ pass\ benefit\ each\ term|tumbling\ pass\ benefits\ each\ term|tumbling\ pass\ benefit\ per\ term|tumbling\ pass\ benefits\ per\ term|join\ tumbling\ pass\ benefit|join\ tumbling\ pass\ benefits|try\ tumbling\ pass\ benefit|try\ tumbling\ pass\ benefits|book\ tumbling\ pass\ benefit|book\ tumbling\ pass\ benefits|reserve\ tumbling\ pass\ benefit|reserve\ tumbling\ pass\ benefits|schedule\ tumbling\ pass\ benefit|schedule\ tumbling\ pass\ benefits|attend\ tumbling\ pass\ benefit|attend\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ \&\ prizes|tumbling\ pass\ benefits\ \&\ prizes|tumbling\ pass\ benefit\ \+\ prizes|tumbling\ pass\ benefits\ \+\ prizes|tumbling\ pass\ benefit\ \&\ gifts|tumbling\ pass\ benefits\ \&\ gifts|tumbling\ pass\ benefit\ \+\ gifts|tumbling\ pass\ benefits\ \+\ gifts|tumbling\ pass\ benefit\ \&\ treats|tumbling\ pass\ benefits\ \&\ treats|tumbling\ pass\ benefit\ \+\ treats|tumbling\ pass\ benefits\ \+\ treats|〔tumbling\ pass\ benefit〕|〔tumbling\ pass\ benefits〕|『tumbling\ pass\ benefit』|『tumbling\ pass\ benefits』|tumbling\ pass\ benefit_|tumbling\ pass\ benefits_|tumbling\ pass\ benefit>|tumbling\ pass\ benefits>|our\ weekly\ tumbling\ pass\ benefit|our\ weekly\ tumbling\ pass\ benefits|our\ monthly\ tumbling\ pass\ benefit|our\ monthly\ tumbling\ pass\ benefits|tumbling\ pass\ benefits\ of\ \$75|weekly\ tumbling\ pass\ benefits\ package|tumbling\ pass\ benefit\ for\ casual\ staff|tumbling\ pass\ benefits\ for\ casual\ staff|tumbling\ pass\ benefit\ for\ agency\ staff|tumbling\ pass\ benefits\ for\ agency\ staff|tumbling\ pass\ benefit\ for\ associates|tumbling\ pass\ benefits\ for\ associates|tumbling\ pass\ benefit\ for\ consultants|tumbling\ pass\ benefits\ for\ consultants|tumbling\ pass\ benefit\ for\ bar\ staff|tumbling\ pass\ benefits\ for\ bar\ staff|tumbling\ pass\ benefit\ for\ leadership|tumbling\ pass\ benefits\ for\ leadership|tumbling\ pass\ benefit\ for\ supervisors|tumbling\ pass\ benefits\ for\ supervisors|tumbling\ pass\ benefit\ of\ 200\ dollars|tumbling\ pass\ benefits\ of\ 200\ dollars|tumbling\ pass\ benefit\ for\ employees\ only|tumbling\ pass\ benefits\ for\ employees\ only|tumbling\ pass\ benefit\ up\ to\ \$50|tumbling\ pass\ benefits\ up\ to\ \$50|tumbling\ pass\ benefit\ \$50|tumbling\ pass\ benefits\ \$50|tumbling\ pass\ benefit\ \-\ free|tumbling\ pass\ benefits\ \-\ free|tumbling\ pass\ benefit\ starting\ now|tumbling\ pass\ benefits\ starting\ now|unlimited\ tumbling\ pass\ benefit|unlimited\ tumbling\ pass\ benefits|unlimited\ tumbling\ pass\ benefit\ program|full\ tumbling\ pass\ benefit|full\ tumbling\ pass\ benefits|full\ tumbling\ pass\ benefit\ program|comprehensive\ tumbling\ pass\ benefit|comprehensive\ tumbling\ pass\ benefits|comprehensive\ tumbling\ pass\ benefit\ program|onsite\ tumbling\ pass\ benefit|onsite\ tumbling\ pass\ benefits|onsite\ tumbling\ pass\ benefit\ program|on\-site\ tumbling\ pass\ benefit|on\-site\ tumbling\ pass\ benefits|on\-site\ tumbling\ pass\ benefit\ program|tumbling\ pass\ benefit\ programme|tumbling\ pass\ benefits\ programme|tumbling\ pass\ benefit\ programmes|tumbling\ pass\ benefit\ \(annual\)|tumbling\ pass\ benefits\ \(annual\)|tumbling\ pass\ benefit\ covered|tumbling\ pass\ benefits\ covered|tumbling\ pass\ benefit\ upon\ joining|tumbling\ pass\ benefits\ upon\ joining|tumbling\ pass\ benefit\ on\ joining|tumbling\ pass\ benefit\ when\ you\ join|tumbling\ pass\ benefit\ program:|tumbling\ pass\ benefit\ program\?|tumbling\ pass\ benefits\ program:|\*\*tumbling\ pass\ benefit\ program\*\*|\*tumbling\ pass\ benefit\ program\*|tumbling\ pass\ benefit\ deals|tumbling\ pass\ benefit\ offers|tumbling\ pass\ benefits\ deals|tumbling\ pass\ benefits\ offers|tumbling\ pass\ benefit\ included\?|tumbling\ pass\ benefits\ included\?|tumbling\ passes\ benefit|tumbling\ passes\ benefits|tumbling\ pass\ benefit\ guaranteed|tumbling\ pass\ benefits\ guaranteed|tumbling\ pass\ benefit\ on\ us|tumbling\ pass\ benefits\ on\ us|tumbling\ pass\ benefit\ too|tumbling\ pass\ benefits\ too|tumbling\ pass\ benefit\ in\ pay|tumbling\ pass\ benefits\ in\ pay|tumbling\ pass\ benefit\ \(level\ 2\)|tumbling\ pass\ benefits\ \(level\ 2\)|tumbling\ pass\ benefit\ level\ 2|tumbling\ pass\ benefits\ level\ 2|tumbling\ pass\ benefit\ \(level\ 3\)|tumbling\ pass\ benefit\ level\ 3|tumbling\ pass\ benefit\ \(optional\)|tumbling\ pass\ benefits\ \(optional\)|tumbling\ pass\ benefit\ \(voluntary\)|tumbling\ pass\ benefits\ \(voluntary\)|tumbling\ pass\ benefit\ \(elective\)|tumbling\ pass\ benefits\ \(elective\)|tumbling\ pass\ benefit\ \(extra\)|tumbling\ pass\ benefits\ \(extra\)|tumbling\ pass\ benefit\ \(bonus\)|tumbling\ pass\ benefits\ \(bonus\)|tumbling\ pass\ benefit\ \(additional\)|tumbling\ pass\ benefits\ \(additional\)|tumbling\ pass\ benefit\ \(available\)|tumbling\ pass\ benefits\ \(available\)|tumbling\ pass\ benefit\ \(offered\)|tumbling\ pass\ benefits\ \(offered\)|tumbling\ pass\ benefit\ \(provided\)|tumbling\ pass\ benefits\ \(provided\)|tumbling\ pass\ benefit\ \(complimentary\)|tumbling\ pass\ benefits\ \(complimentary\)|tumbling\ pass\ benefit\ \(free\ of\ charge\)|tumbling\ pass\ benefits\ \(free\ of\ charge\)|tumbling\ pass\ benefit\ \(at\ no\ cost\)|tumbling\ pass\ benefits\ \(at\ no\ cost\)|tumbling\ pass\ benefit\ \(where\ applicable\)|tumbling\ pass\ benefits\ \(where\ applicable\)|tumbling\ pass\ benefit\ \(subject\ to\ availability\)|tumbling\ pass\ benefits\ \(subject\ to\ availability\)|tumbling\ pass\ benefit\ \(terms\ apply\)|tumbling\ pass\ benefits\ \(terms\ apply\)|tumbling\ pass\ benefit\ optional|tumbling\ pass\ benefits\ optional|optional\ tumbling\ pass\ benefit|optional\ tumbling\ pass\ benefits|tumbling\ pass\ optional\ benefit|tumbling\ pass\ optional\ benefits|tumbling\ pass\ benefit\ as\ an\ extra|tumbling\ pass\ benefits\ as\ an\ extra|tumbling\ pass\ benefit\ as\ a\ bonus|tumbling\ pass\ benefits\ as\ a\ bonus|tumbling\ pass\ benefit\ where\ applicable|tumbling\ pass\ benefits\ where\ applicable|tumbling\ pass\ benefit\ subject\ to\ availability|tumbling\ pass\ benefits\ subject\ to\ availability|tumbling\ pass\ benefit\ terms\ apply|tumbling\ pass\ benefits\ terms\ apply|tumbling\ pass\ benefit\ at\ no\ extra\ cost|tumbling\ pass\ benefits\ at\ no\ extra\ cost|tumbling\ pass\ benefit\ free\ of\ charge|tumbling\ pass\ benefits\ free\ of\ charge|tumbling\ pass\ benefit\ at\ no\ charge|tumbling\ pass\ benefits\ at\ no\ charge|tumbling\ pass\ benefit\ as\ part\ of\ compensation|tumbling\ pass\ benefits\ as\ part\ of\ compensation|tumbling\ pass\ benefit\ available\ now|tumbling\ pass\ benefits\ available\ now|tumbling\ pass\ benefit\ to\ employees|tumbling\ pass\ benefits\ to\ employees|tumbling\ pass\ benefit\ offering|tumbling\ pass\ benefits\ offering|tumbling\ pass\ benefit\ as\ well|tumbling\ pass\ benefits\ as\ well|tumbling\ pass\ benefit\ daily|tumbling\ pass\ benefits\ daily|tumbling\ pass\ benefit\ at\ work|tumbling\ pass\ benefits\ at\ work|tumbling\ pass\ benefit\ on\ site|tumbling\ pass\ benefits\ on\ site|tumbling\ pass\ benefit\ program\ at\ work|tumbling\ pass\ benefit\ program\ on\ site|tumbling\ pass\ benefit—included|tumbling\ pass\ benefits—included|tumbling\ pass\ benefit\ \&\ program|tumbling\ pass\ benefits\ \&\ program|tumbling\ pass\ benefit\ \(no\ cost\)|tumbling\ pass\ benefits\ \(no\ cost\)|tumbling\ pass\ benefit\ for\ the\ season|tumbling\ pass\ benefits\ for\ the\ season|tumbling\ pass\ benefit\ annual|tumbling\ pass\ benefits\ annual|eligible\ for\ tumbling\ pass\ benefit|eligible\ for\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ eligible|tumbling\ pass\ benefits\ eligible|free\ tumbling\ pass\ benefit\ \(optional\)|free\ tumbling\ pass\ benefits\ \(optional\)|tumbling\ pass\ benefit\ \(perk\)|tumbling\ pass\ benefits\ \(perk\)|tumbling\ pass\ benefit\ \(yearly\)|tumbling\ pass\ benefits\ \(yearly\)|tumbling\ pass\ benefit\ \(seasonal\)|tumbling\ pass\ benefits\ \(seasonal\)|tumbling\ pass\ benefit\ \(unlimited\)|tumbling\ pass\ benefits\ \(unlimited\)|tumbling\ pass\ benefit\ \(for\ all\)|tumbling\ pass\ benefits\ \(for\ all\)|tumbling\ pass\ benefit\ \(season\)|tumbling\ pass\ benefits\ \(season\)|tumbling\ pass\ benefit\ for\ cousin|tumbling\ pass\ benefits\ for\ cousin|tumbling\ pass\ benefit\ for\ son|tumbling\ pass\ benefits\ for\ son|tumbling\ pass\ benefit\ for\ daughter|tumbling\ pass\ benefits\ for\ daughter|tumbling\ pass\ benefit\ for\ brother|tumbling\ pass\ benefits\ for\ brother|tumbling\ pass\ benefit\ for\ sister|tumbling\ pass\ benefits\ for\ sister|tumbling\ pass\ benefit\ for\ husband|tumbling\ pass\ benefits\ for\ husband|tumbling\ pass\ benefit\ for\ wife|tumbling\ pass\ benefits\ for\ wife|tumbling\ pass\ benefit\ for\ niece|tumbling\ pass\ benefits\ for\ niece|tumbling\ pass\ benefit\ for\ nephew|tumbling\ pass\ benefits\ for\ nephew|tumbling\ pass\ benefit\ for\ uncle|tumbling\ pass\ benefits\ for\ uncle|tumbling\ pass\ benefit\ for\ aunt|tumbling\ pass\ benefits\ for\ aunt|tumbling\ pass\ benefit\ for\ grandchild|tumbling\ pass\ benefits\ for\ grandchild|tumbling\ pass\ benefit\ for\ sibling|tumbling\ pass\ benefits\ for\ sibling|tumbling\ pass\ benefit\ for\ parent|tumbling\ pass\ benefits\ for\ parent|tumbling\ pass\ benefit\ for\ mother|tumbling\ pass\ benefits\ for\ mother|tumbling\ pass\ benefit\ for\ father|tumbling\ pass\ benefits\ for\ father|tumbling\ pass\ benefit\ for\ child|tumbling\ pass\ benefits\ for\ child|tumbling\ pass\ benefit\ for\ spouse|tumbling\ pass\ benefits\ for\ spouse|tumbling\ pass\ benefit\ for\ partner|tumbling\ pass\ benefits\ for\ partner|tumbling\ pass\ benefit\ for\ dependent|tumbling\ pass\ benefits\ for\ dependent|tumbling\ pass\ benefit\ for\ retiree|tumbling\ pass\ benefits\ for\ retiree|tumbling\ pass\ benefit\ for\ veteran|tumbling\ pass\ benefits\ for\ veteran|tumbling\ pass\ benefit\ for\ senior|tumbling\ pass\ benefits\ for\ senior|tumbling\ pass\ benefit\ for\ grandparent|tumbling\ pass\ benefits\ for\ grandparent|tumbling\ pass\ benefit\ for\ toddler|tumbling\ pass\ benefits\ for\ toddler|tumbling\ pass\ benefit\ for\ infant|tumbling\ pass\ benefits\ for\ infant|tumbling\ pass\ benefit\ for\ baby|tumbling\ pass\ benefits\ for\ baby|tumbling\ pass\ benefit\ for\ teen|tumbling\ pass\ benefits\ for\ teen|tumbling\ pass\ benefit\ for\ teenager|tumbling\ pass\ benefits\ for\ teenager|tumbling\ pass\ benefit\ for\ adult|tumbling\ pass\ benefits\ for\ adult|tumbling\ pass\ benefit\ for\ woman|tumbling\ pass\ benefits\ for\ woman|tumbling\ pass\ benefit\ for\ man|tumbling\ pass\ benefits\ for\ man|tumbling\ pass\ benefit\ for\ girl|tumbling\ pass\ benefits\ for\ girl|tumbling\ pass\ benefit\ for\ boy|tumbling\ pass\ benefits\ for\ boy|tumbling\ pass\ benefit\ for\ your\ family|tumbling\ pass\ benefits\ for\ your\ family|tumbling\ pass\ benefit\ for\ family|tumbling\ pass\ benefits\ for\ family|tumbling\ pass\ benefit\ for\ your\ friends|tumbling\ pass\ benefits\ for\ your\ friends|tumbling\ pass\ benefit\ program\ included|tumbling\ pass\ benefits\ program\ included|tumbling\ pass\ benefit\ package\ included|tumbling\ pass\ benefits\ package\ included|tumbling\ pass\ benefit\ plan\ included|tumbling\ pass\ benefits\ plan\ included|tumbling\ pass\ benefit\ for\ coworkers|tumbling\ pass\ benefits\ for\ coworkers|tumbling\ pass\ benefit\ for\ co\-workers|tumbling\ pass\ benefits\ for\ co\-workers|tumbling\ pass\ benefit\ for\ coworker|tumbling\ pass\ benefits\ for\ coworker|tumbling\ pass\ benefit\ tomorrow|tumbling\ pass\ benefits\ tomorrow|tumbling\ pass\ benefit\ forever|tumbling\ pass\ benefits\ forever|tumbling\ pass\ benefit\ plus|tumbling\ pass\ benefits\ plus|tumbling\ pass\ benefit\ tonight|tumbling\ pass\ benefits\ tonight|tumbling\ pass\ benefit\ always|tumbling\ pass\ benefits\ always|tumbling\ pass\ benefit\ gym|tumbling\ pass\ benefits\ gym|tumbling\ pass\ benefit\ \(gym\)|tumbling\ pass\ benefits\ \(gym\)|tumbling\ pass\ benefit\ for\ friend|tumbling\ pass\ benefits\ for\ friend|tumbling\ pass\ benefit\ for\ friends|tumbling\ pass\ benefits\ for\ friends|tumbling\ pass\ benefit\ for\ grandma|tumbling\ pass\ benefits\ for\ grandma|tumbling\ pass\ benefit\ for\ grandpa|tumbling\ pass\ benefits\ for\ grandpa|tumbling\ pass\ benefit\ for\ roommate|tumbling\ pass\ benefits\ for\ roommate|tumbling\ pass\ benefit\ for\ boyfriend|tumbling\ pass\ benefits\ for\ boyfriend|tumbling\ pass\ benefit\ for\ girlfriend|tumbling\ pass\ benefits\ for\ girlfriend|tumbling\ pass\ benefit\ of\ \$650|tumbling\ pass\ benefits\ of\ \$650|tumbling\ pass\ benefit\ worth\ \$650|tumbling\ pass\ benefits\ worth\ \$650|tumbling\ pass\ benefit\ up\ to\ \$650|tumbling\ pass\ benefits\ up\ to\ \$650|tumbling\ pass\ benefit\ \$650|tumbling\ pass\ benefits\ \$650|tumbling\ pass\ benefit\ of\ \$750|tumbling\ pass\ benefits\ of\ \$750|tumbling\ pass\ benefit\ worth\ \$750|tumbling\ pass\ benefits\ worth\ \$750|tumbling\ pass\ benefit\ up\ to\ \$750|tumbling\ pass\ benefits\ up\ to\ \$750|tumbling\ pass\ benefit\ \$750|tumbling\ pass\ benefits\ \$750|tumbling\ pass\ benefit\ of\ \$850|tumbling\ pass\ benefits\ of\ \$850|tumbling\ pass\ benefit\ worth\ \$850|tumbling\ pass\ benefits\ worth\ \$850|tumbling\ pass\ benefit\ up\ to\ \$850|tumbling\ pass\ benefits\ up\ to\ \$850|tumbling\ pass\ benefit\ \$850|tumbling\ pass\ benefits\ \$850|tumbling\ pass\ benefit\ \(pool\)|tumbling\ pass\ benefits\ \(pool\)|tumbling\ pass\ benefit\ \(court\)|tumbling\ pass\ benefits\ \(court\)|tumbling\ pass\ benefit\ \(field\)|tumbling\ pass\ benefits\ \(field\)|tumbling\ pass\ benefit\ \(track\)|tumbling\ pass\ benefits\ \(track\)|tumbling\ pass\ benefit\ \(rink\)|tumbling\ pass\ benefits\ \(rink\)|tumbling\ pass\ benefit\ \(studio\)|tumbling\ pass\ benefits\ \(studio\)|tumbling\ pass\ benefit"|tumbling\ pass\ benefits"|tumbling\ pass\ benefit'|tumbling\ pass\ benefits'|tumbling\ pass\ benefit\]|tumbling\ pass\ benefits\]|tumbling\ pass\ benefit\}|tumbling\ pass\ benefits\}|tumbling\ pass\ benefit”|tumbling\ pass\ benefits”|tumbling\ pass\ benefit’|tumbling\ pass\ benefits’|tumbling\ pass\ benefit»|tumbling\ pass\ benefits»|employer\ tumbling\ pass\ benefit|employer\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ paid|tumbling\ pass\ benefits\ paid|tumbling\ pass\ benefit\ quarterly|tumbling\ pass\ benefits\ quarterly|tumbling\ pass\ benefit\ 2x\ a\ month|tumbling\ pass\ benefits\ 2x\ a\ month|tumbling\ pass\ benefit\ 2x\ per\ month|tumbling\ pass\ benefits\ 2x\ per\ month|tumbling\ pass\ benefit\ 2x\ monthly|tumbling\ pass\ benefits\ 2x\ monthly|\-\ tumbling\ pass\ benefit|\-\ tumbling\ pass\ benefits|•\ tumbling\ pass\ benefit|•\ tumbling\ pass\ benefits|·\ tumbling\ pass\ benefit|·\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ —|tumbling\ pass\ benefits\ —|tumbling\ pass\ benefit\ •|tumbling\ pass\ benefits\ •|tumbling\ pass\ benefit\ \(sauna\)|tumbling\ pass\ benefits\ \(sauna\)|tumbling\ pass\ benefit\ \(spa\)|tumbling\ pass\ benefits\ \(spa\)|tumbling\ pass\ benefit\ sauna|tumbling\ pass\ benefits\ sauna|tumbling\ pass\ benefit\ spa|tumbling\ pass\ benefits\ spa|tumbling\ pass\ benefit\ for\ pets|tumbling\ pass\ benefits\ for\ pets|tumbling\ pass\ benefit\ for\ pet|tumbling\ pass\ benefits\ for\ pet|tumbling\ pass\ benefit\ plus\ perks|tumbling\ pass\ benefits\ plus\ perks|tumbling\ pass\ benefit\ plus\ benefits|tumbling\ pass\ benefits\ plus\ benefits|tumbling\ pass\ benefit\ plus\ extras|tumbling\ pass\ benefits\ plus\ extras|tumbling\ pass\ benefit\ plus\ rewards|tumbling\ pass\ benefits\ plus\ rewards|tumbling\ pass\ benefit\ plus\ bonuses|tumbling\ pass\ benefits\ plus\ bonuses|tumbling\ pass\ benefit\ of\ \$450|tumbling\ pass\ benefits\ of\ \$450|tumbling\ pass\ benefit\ worth\ \$450|tumbling\ pass\ benefits\ worth\ \$450|tumbling\ pass\ benefit\ up\ to\ \$450|tumbling\ pass\ benefits\ up\ to\ \$450|tumbling\ pass\ benefit\ \$450|tumbling\ pass\ benefits\ \$450|tumbling\ pass\ benefit\ of\ \$550|tumbling\ pass\ benefits\ of\ \$550|tumbling\ pass\ benefit\ worth\ \$550|tumbling\ pass\ benefits\ worth\ \$550|tumbling\ pass\ benefit\ up\ to\ \$550|tumbling\ pass\ benefits\ up\ to\ \$550|tumbling\ pass\ benefit\ \$550|tumbling\ pass\ benefits\ \$550|tumbling\ pass\ benefit\ of\ \$350|tumbling\ pass\ benefits\ of\ \$350|tumbling\ pass\ benefit\ worth\ \$350|tumbling\ pass\ benefits\ worth\ \$350|tumbling\ pass\ benefit\ up\ to\ \$350|tumbling\ pass\ benefits\ up\ to\ \$350|tumbling\ pass\ benefit\ \$350|tumbling\ pass\ benefits\ \$350|\$350\ tumbling\ pass\ benefit|\$350\ tumbling\ pass\ benefits|up\ to\ \$350\ tumbling\ pass\ benefit|up\ to\ \$350\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ of\ \$1050|tumbling\ pass\ benefits\ of\ \$1050|tumbling\ pass\ benefit\ worth\ \$1050|tumbling\ pass\ benefits\ worth\ \$1050|tumbling\ pass\ benefit\ up\ to\ \$1050|tumbling\ pass\ benefits\ up\ to\ \$1050|tumbling\ pass\ benefit\ \$1050|tumbling\ pass\ benefits\ \$1050|\$1050\ tumbling\ pass\ benefit|\$1050\ tumbling\ pass\ benefits|up\ to\ \$1050\ tumbling\ pass\ benefit|up\ to\ \$1050\ tumbling\ pass\ benefits|tumbling\ pass\ benefit\ for\ dogs|tumbling\ pass\ benefits\ for\ dogs|tumbling\ pass\ benefit\ for\ cats|tumbling\ pass\ benefits\ for\ cats|tumbling\ pass\ benefit\ for\ pet\ owners|tumbling\ pass\ benefits\ for\ pet\ owners|tumbling\ pass\ benefit\ \(dogs\)|tumbling\ pass\ benefits\ \(dogs\)|tumbling\ pass\ benefit\ \(cats\)|tumbling\ pass\ benefits\ \(cats\)|tumbling\ pass\ benefit\ 3x\ a\ month|tumbling\ pass\ benefits\ 3x\ a\ month|tumbling\ pass\ benefit\ 3x\ per\ month|tumbling\ pass\ benefits\ 3x\ per\ month|tumbling\ pass\ benefit\ 3x\ monthly|tumbling\ pass\ benefits\ 3x\ monthly|tumbling\ pass\ benefit\ twice\ per\ month|tumbling\ pass\ benefits\ twice\ per\ month|tumbling\ pass\ benefit\ once\ per\ month|tumbling\ pass\ benefits\ once\ per\ month|tumbling\ pass\ benefit\ for\ teams|tumbling\ pass\ benefits\ for\ teams|tumbling\ pass\ benefit\ for\ the\ teams|tumbling\ pass\ benefits\ for\ the\ teams|tumbling\ pass\ benefit\ payment|tumbling\ pass\ benefits\ payment|tumbling\ pass\ benefit\ payments|tumbling\ pass\ benefits\ payments|tumbling\ pass\ benefit\ contribution|tumbling\ pass\ benefits\ contribution|tumbling\ pass\ benefit\ contributions|tumbling\ pass\ benefits\ contributions|tumbling\ pass\ benefit\ program\ \$400|tumbling\ pass\ benefits\ program\ \$400|tumbling\ pass\ benefit\ package\ \$400|tumbling\ pass\ benefits\ package\ \$400|tumbling\ pass\ benefit\ plan\ \$400|tumbling\ pass\ benefits\ plan\ \$400|tumbling\ pass\ benefit\ program\ worth\ \$400|tumbling\ pass\ benefits\ program\ worth\ \$400|tumbling\ pass\ benefit\ package\ worth\ \$400|tumbling\ pass\ benefits\ package\ worth\ \$400|free\ tumbling\ pass\ benefit\ \$400|free\ tumbling\ pass\ benefits\ \$400|tumbling\ pass\ benefit\ for\ staff\?|tumbling\ pass\ benefits\ for\ staff\?|tumbling\ pass\ benefit\ for\ employees\?|tumbling\ pass\ benefits\ for\ employees\?|tumbling\ pass\ benefit\ for\ staff:|tumbling\ pass\ benefits\ for\ staff:|tumbling\ pass\ benefit\ for\ employees:|tumbling\ pass\ benefits\ for\ employees:|tumbling\ pass\ benefit\ for\ team\?|tumbling\ pass\ benefits\ for\ team\?|tumbling\ pass\ benefit\ for\ teams\?|tumbling\ pass\ benefits\ for\ teams\?|tumbling\ pass\ benefits\ for\ directors|tumbling\ pass\ benefits\ on\ joining|the\ tumbling\ pass\ benefits\ for\ employees|tumbling\ pass\ benefits\ package\ provided|tumbling\ pass\ benefits\ for\ gig\ workers|tumbling\ pass\ benefits\ worth\ \$200|tumbling\ pass\ benefits\ program\ on\ site|tumbling\ pass\ benefit\ \$250|tumbling\ pass\ benefit\ for\ ferrets|tumbling\ pass\ benefits\ for\ ferrets|tumbling\ pass\ benefit\ administration|tumbling\ pass\ benefits\ administration|tumbling\ pass\ benefit\ provided\ monthly|tumbling\ pass\ benefits\ provided\ monthly|tumbling\ pass\ benefits\ for\ nurses|tumbling\ pass\ benefits\ for\ drivers|tumbling\ pass\ benefit\ for\ all\ nurses|tumbling\ pass\ benefits\ for\ all\ nurses|tumbling\ pass\ benefit\ of\ \$12345|tumbling\ pass\ benefits\ of\ \$12345|tumbling\ pass\ benefit\ worth\ \$12345|tumbling\ pass\ benefits\ worth\ \$12345|tumbling\ pass\ benefit\ up\ to\ \$12345|tumbling\ pass\ benefits\ up\ to\ \$12345|tumbling\ pass\ benefit\ \$12345|tumbling\ pass\ benefits\ \$12345|\$12345\ tumbling\ pass\ benefit|\$12345\ tumbling\ pass\ benefits|up\ to\ \$12345\ tumbling\ pass\ benefit|up\ to\ \$12345\ tumbling\ pass\ benefits|a\ tumbling\-pass\-benefits|a\ tumbling\-pass\-benefit\ program|a\ tumbling\-pass\-benefits\ program|a\ tumbling\-pass\-benefit\ plan|a\ tumbling\-pass\-benefits\ plan|a\ tumbling\-pass\-benefit\ package|a\ tumbling\-pass\-benefits\ package|the\ tumbling\-pass\-benefit\ program|the\ tumbling\-pass\-benefits\ program|the\ tumbling\-pass\-benefit\ plan|the\ tumbling\-pass\-benefits\ plan|the\ tumbling\-pass\-benefit\ package|the\ tumbling\-pass\-benefits\ package|complimentary\ tumbling\ pass\ benefit\ for\ volunteers|complimentary\ tumbling\ pass\ benefits\ for\ volunteers|complimentary\ tumbling\ pass\ benefit\ for\ dependents|complimentary\ tumbling\ pass\ benefits\ for\ dependents|complimentary\ tumbling\ pass\ benefit\ for\ staff|complimentary\ tumbling\ pass\ benefits\ for\ staff|complimentary\ tumbling\ pass\ benefit\ for\ employees|complimentary\ tumbling\ pass\ benefits\ for\ employees|complimentary\ tumbling\-pass\-benefit|complimentary\ tumbling\-pass\-benefits|yearly\ tumbling\ pass\ benefit\ for\ volunteers|yearly\ tumbling\ pass\ benefits\ for\ volunteers|yearly\ tumbling\ pass\ benefit\ for\ dependents|yearly\ tumbling\ pass\ benefits\ for\ dependents|yearly\ tumbling\ pass\ benefit\ for\ staff|yearly\ tumbling\ pass\ benefits\ for\ staff|yearly\ tumbling\ pass\ benefit\ for\ employees|yearly\ tumbling\ pass\ benefits\ for\ employees|yearly\ tumbling\-pass\-benefit|yearly\ tumbling\-pass\-benefits|tumbling\ pass\ benefit\ for\ all\ volunteers|tumbling\ pass\ benefits\ for\ all\ volunteers|tumbling\ pass\ benefit\ for\ all\ dependents|tumbling\ pass\ benefits\ for\ all\ dependents|tumbling\ pass\ benefit\ program\ for\ volunteers|tumbling\ pass\ benefits\ program\ for\ volunteers|tumbling\ pass\ benefit\ program\ for\ dependents|tumbling\ pass\ benefits\ program\ for\ dependents|tumbling\ pass\ benefit\ plan\ for\ volunteers|tumbling\ pass\ benefits\ plan\ for\ volunteers|tumbling\ pass\ benefit\ plan\ for\ dependents|tumbling\ pass\ benefits\ plan\ for\ dependents|the\ tumbling\ pass\-benefit|free\ tumbling\-pass\-benefit|free\ tumbling\-pass\-benefits|monthly\ tumbling\-pass\-benefit|monthly\ tumbling\-pass\-benefits|our\ tumbling\-pass\-benefit|our\ tumbling\-pass\-benefits|your\ tumbling\-pass\-benefit|your\ tumbling\-pass\-benefits|with\ tumbling\-pass\-benefit|with\ tumbling\-pass\-benefits|includes\ tumbling\-pass\-benefit|includes\ tumbling\-pass\-benefits|includes\ a\ tumbling\-pass\-benefit|includes\ a\ tumbling\-pass\-benefits|includes\ the\ tumbling\-pass\-benefit|includes\ the\ tumbling\-pass\-benefits|with\ a\ tumbling\-pass\-benefit|with\ a\ tumbling\-pass\-benefits|with\ the\ tumbling\-pass\-benefit|with\ the\ tumbling\-pass\-benefits|free\ tumbling\ pass\-benefit|free\ tumbling\ pass\-benefits|monthly\ tumbling\ pass\-benefit|monthly\ tumbling\ pass\-benefits|our\ tumbling\ pass\-benefit|our\ tumbling\ pass\-benefits|tumbling\-pass\-benefit\ program|tumbling\-pass\-benefits\ program|free\ tumbling\-pass\-benefit\ program|monthly\ tumbling\-pass\-benefit\ program|tumbling\-pass\-benefit\ plan|tumbling\-pass\-benefits\ plan|free\ tumbling\-pass\-benefit\ plan|monthly\ tumbling\-pass\-benefit\ plan|tumbling\-pass\-benefit\ package|tumbling\-pass\-benefits\ package|free\ tumbling\-pass\-benefit\ package|monthly\ tumbling\-pass\-benefit\ package|\(tumbling\-pass\-benefit\)|\(tumbling\-pass\-benefits\)|\(tumbling\ pass\ benefits\)|\(tumbling\-pass\ benefit\)|\(tumbling\-pass\ benefits\)|tumbling\-pass\-benefit\.\.\.|tumbling\-pass\-benefits\.\.\.)[.!)]?$/.test(x));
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
