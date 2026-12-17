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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gigue\ ticket\ benefit|gigue\ ticket\ benefit\ program|gigue\ ticket\ provided\ benefit|gigue\ ticket\ allowance\ benefit|gigue\ ticket\ stipend\ benefit|gigue\ ticket\ coverage\ benefit|gigue\ ticket\ perk\ benefit\ program|gigue\ ticket\ access\ benefit\ program|gigue\ ticket\ benefit\ provided|employee\ gigue\ ticket\ benefit|gigue\ ticket\ benefit\ program\ provided|gigue\ ticket\ benefits|gigue\ ticket\ benefit\ included|gigue\ ticket\ benefit\ package|includes\ gigue\ ticket\ benefit|free\ gigue\ ticket\ benefit|gigue\ ticket\ benefit\-program|gigue\-ticket\ benefit\-program|gigue\ ticket\ benefit\ plan|gigue\ ticket\ benefit\ offered|gigue\ ticket\ benefits\ program|gigue\ ticket\-benefit|gigue\-ticket\ benefit|gigue\-ticket\-benefit|gigue\ ticket\-benefit\ program|gigue\ ticket\ benefits\ package|employee\ gigue\ ticket\ benefits|gigue\ ticket\ benefits\ included|gigue\-ticket\ benefits|gigue\ ticket\ benefits\ plan|gigue\ ticket\ benefits\ offered|includes\ gigue\ ticket\ benefits|free\ gigue\ ticket\ benefits|a\ gigue\ ticket\ benefit|the\ gigue\ ticket\ benefit|\(gigue\ ticket\ benefit\)|gigue\ ticket\ benefit\?|gigue\ ticket\ benefit:|gigue\ ticket\ benefits\ program\ provided|gigue–ticket\ benefit|a\ gigue\ ticket\ benefits|the\ gigue\ ticket\ benefits|free\ gigue\ ticket\ benefits\ program|includes\ gigue\ ticket\ benefit\ program|free\ gigue\ ticket\ benefit\ program|gigue\ ticket\ benefit\ available|gigue\ ticket\ benefits\ available|employee\ gigue\ ticket\ benefits\ program|our\ gigue\ ticket\ benefit|with\ gigue\ ticket\ benefit|gigue\ ticket–benefit|gigue\ ticket\ benefit\ for\ employees|gigue\ ticket\ benefits\ for\ employees|gigue\ ticket\ benefit\ for\ all\ employees|gigue\ ticket\ benefits\ for\ all\ employees|gigue\ ticket\ benefit\ for\ staff|gigue\ ticket\ benefits\ for\ staff|gigue\ ticket\ benefit\ for\ all\ staff|gigue\ ticket\ benefits\ for\ all\ staff|gigue—ticket\ benefit|gigue\ ticket—benefit|gigue—ticket\ benefits|gigue\ ticket—benefits|gigue–ticket\ benefits|gigue\ ticket–benefits|gigue\ ticket\-benefits|gigue\-ticket\-benefits|gigue\ ticket\-benefits\ program|gigue\-ticket\ benefits\ program|gigue\-ticket\ benefit\ program|gigue\-ticket\ benefit\ plan|gigue\-ticket\ benefits\ plan|gigue\ ticket\ benefit\ programs|gigue\ ticket\ benefits\ programs|gigue\ ticket\ benefits\-program|gigue–ticket\ benefit\ program|gigue—ticket\ benefit\ program|a\ gigue\ ticket\ benefit\ program|the\ gigue\ ticket\ benefit\ program|a\ gigue\ ticket\ benefits\ program|gigue–ticket–benefit|gigue–ticket–benefits|gigue—ticket—benefit|gigue\ ticket\ benefit\ for\ team|gigue\ ticket\ benefits\ for\ team|gigue\ ticket\ benefit\ for\ the\ team|gigue\ ticket\ benefits\ for\ the\ team|including\ gigue\ ticket\ benefit|including\ gigue\ ticket\ benefits|includes\ a\ gigue\ ticket\ benefit|includes\ the\ gigue\ ticket\ benefit|including\ a\ gigue\ ticket\ benefit|including\ the\ gigue\ ticket\ benefit|your\ gigue\ ticket\ benefit|gigue\ ticket\ benefit\ packages|gigue\ ticket\ benefit\ plans|gigue\ ticket\ benefits\ packages|gigue\ ticket\ benefits\ plans|gigue\ ticket\ benefit\ for\ everyone|gigue\ ticket\ benefits\ for\ everyone|gigue\ ticket\ benefit\ for\ members|gigue\ ticket\ benefit\ for\ workers|gigue—ticket—benefits|gigue\ ticket\ benefit\ for\ team\ members|gigue\ ticket\ benefits\ for\ team\ members|gigue\ ticket\ benefit\ for\ colleagues|gigue\ ticket\ benefits\ for\ colleagues|gigue\ ticket\ benefit\ for\ teammates|gigue\ ticket\ benefits\ for\ teammates|gigue\ ticket\ benefits\ for\ workers|gigue\ ticket\ benefit\ for\ all\ workers|gigue\ ticket\ benefit\ for\ personnel|gigue\ ticket\ benefits\ for\ personnel|gigue\ ticket\ benefits\ for\ all\ workers|gigue\ ticket\ benefit\ for\ all\ colleagues|gigue\ ticket\ benefits\ for\ all\ colleagues|gigue\ ticket\ benefit\ for\ all\ teammates|gigue\ ticket\ benefits\ for\ all\ teammates|gigue\ ticket\ benefit\ for\ all\ personnel|gigue\ ticket\ benefits\ for\ all\ personnel|gigue\ ticket\ benefits\ for\ all\ members|gigue\ ticket\ benefit\ for\ all\ members|gigue\ ticket\ benefit\ program\ for\ employees|gigue\ ticket\ benefits\ program\ for\ employees|gigue\ ticket\ benefit\ plan\ for\ staff|gigue\ ticket\ benefits\ plan\ for\ staff|gigue\ ticket\ benefit\ program\ for\ staff|gigue\ ticket\ benefit\ plan\ for\ employees|gigue\ ticket\ benefits\ program\ for\ staff|gigue\ ticket\ benefits\ plan\ for\ employees|gigue\ ticket\ benefit\ for\ our\ staff|gigue\ ticket\ benefits\ for\ our\ staff|gigue\ ticket\ benefit\ for\ our\ team|gigue\ ticket\ benefits\ for\ our\ team|gigue\ ticket\ benefit\ for\ our\ employees|employee\ gigue\ ticket\ benefit\ program|employee\ gigue\ ticket\ benefit\ plan|employees\ gigue\ ticket\ benefit\ program|staff\ gigue\ ticket\ benefit\ program|monthly\ gigue\ ticket\ benefit|monthly\ gigue\ ticket\ benefits|monthly\ gigue\ ticket\ benefit\ program|monthly\ gigue\ ticket\ benefits\ program|monthly\ gigue\ ticket\ benefit\ plan|monthly\ gigue\ ticket\ benefits\ plan|free\ gigue\ ticket\ benefit\ plan|free\ gigue\ ticket\ benefits\ plan|gigue\ ticket\ benefit\ plan\ provided|gigue\ ticket\ benefits\ plan\ provided|gigue\ ticket\ benefit\ package\ provided|our\ gigue\ ticket\ benefits|gigue\-ticket\ benefit\ for\ staff|gigue\-ticket\ benefits\ for\ staff|gigue\-ticket\ benefit\ for\ employees|gigue\-ticket\ benefit\ for\ team|gigue\-ticket\ benefit\ for\ all\ employees|gigue\-ticket\ benefit\ for\ all\ staff|gigue\ ticket\ benefit\ for\ contractors|gigue\ ticket\ benefits\ for\ contractors|gigue\ ticket\ benefit\ scheme|gigue\ ticket\ benefits\ scheme|a\ gigue\-ticket\-benefit|a\ gigue\-ticket\ benefit|a\ gigue\ ticket\-benefit|the\ gigue\-ticket\-benefit|the\ gigue\-ticket\ benefits|the\ gigue\ ticket\-benefits|the\ gigue\-ticket\-benefits|gigue\-ticket\ benefits\ programs|gigue\-ticket\-benefits\ programs|gigue\ ticket\-benefits\ programs|annual\ gigue\ ticket\ benefit|annual\ gigue\ ticket\ benefits|annual\ gigue\ ticket\ benefit\ program|annual\ gigue\ ticket\ benefit\ plan|gigue\ ticket\ benefit\ for\ interns|gigue\ ticket\ benefits\ for\ interns|gigue\ ticket\ benefit\ program\ for\ interns|generous\ gigue\ ticket\ benefit|generous\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ for\ you|gigue\ ticket\ benefits\ for\ you|with\ a\ gigue\ ticket\ benefit|with\ a\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ program\ for\ team|gigue\ ticket\ benefits\ program\ for\ team|gigue\ ticket\ benefit\ plan\ for\ team|gigue\ ticket\ benefits\ plan\ for\ team|gigue\ ticket\ benefit\ program\ for\ the\ team|gigue\ ticket\ benefit\ plan\ for\ the\ team|gigue\ ticket\ benefit\ program\ for\ our\ team|gigue\ ticket\ benefit\ plan\ for\ our\ team|gigue\ ticket\ benefit\ package\ for\ team|gigue\ ticket\ benefits\ package\ for\ team|gigue\ ticket\ benefit\ programs\ for\ team|gigue\ ticket\ benefit\ plans\ for\ team|gigue\ ticket\ benefit\ for\ new\ hires|gigue\ ticket\ benefits\ for\ new\ hires|gigue\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ gigue\ ticket\ benefit|quarterly\ gigue\ ticket\ benefits|quarterly\ gigue\ ticket\ benefit\ program|quarterly\ gigue\ ticket\ benefit\ plan|gigue\ tickets\ benefit|gigue\ tickets\ benefits|gigue\ ticket\ benefit\ monthly|gigue\ ticket\ benefits\ monthly|wellness\ gigue\ ticket\ benefit|gigue\ ticket\ benefit\.\.\.|gigue\ ticket\ benefit\ program\ for\ all\ employees|gigue\ ticket\ benefit\ plan\ for\ all\ staff|gigue\ ticket\ benefit\ package\ for\ employees|gigue\ ticket\ benefit\ program\ for\ contractors|gigue\ ticket\ benefit\ scheme\ for\ employees|gigue\ ticket\ benefit\ for\ all\ team\ members|gigue\ ticket\ benefit\ available\ for\ employees|gigue\ ticket\ benefit\ included\ for\ staff|gigue\ ticket\ benefit\ stipend|gigue\ ticket\ benefit\ of\ \$100|gigue\ ticket\ benefits\ program\ for\ all\ employees|gigue\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ gigue\ ticket\ benefit|free\ monthly\ gigue\ ticket\ benefits|monthly\ free\ gigue\ ticket\ benefit|free\ weekly\ gigue\ ticket\ benefit|free\ annual\ gigue\ ticket\ benefit|free\ quarterly\ gigue\ ticket\ benefit|weekly\ gigue\ ticket\ benefit|weekly\ gigue\ ticket\ benefits|daily\ gigue\ ticket\ benefit|daily\ gigue\ ticket\ benefits|generous\ gigue\ ticket\ benefit\ program|generous\ gigue\ ticket\ benefits\ program|generous\ gigue\ ticket\ benefit\ plan|generous\ gigue\ ticket\ benefit\ package|monthly\ gigue\ ticket\ benefit\ package|monthly\ gigue\ ticket\ benefits\ package|annual\ gigue\ ticket\ benefit\ package|quarterly\ gigue\ ticket\ benefit\ package|weekly\ gigue\ ticket\ benefit\ package|monthly\ gigue\ ticket\ stipend\ benefit|gigue\ ticket\ benefit\ entitlement|gigue\ ticket\ benefits\ entitlement|gigue\ ticket\ benefit\ offer|gigue\ ticket\ benefits\ offer|gigue\ ticket\ benefit\ perk|gigue\ ticket\ benefits\ perk|gigue\ ticket\ benefit\ available\ for\ staff|gigue\ ticket\ benefit\ \(included\)|gigue\ ticket\ benefits\ \(included\)|free\ gigue\ ticket\ benefit\ for\ staff|free\ gigue\ ticket\ benefits\ for\ staff|free\ gigue\ ticket\ benefit\ for\ employees|free\ gigue\ ticket\ benefits\ for\ employees|free\ gigue\ ticket\ benefit\ for\ team|free\ gigue\ ticket\ benefit\ for\ all\ staff|free\ gigue\ ticket\ benefit\ for\ our\ staff|free\ gigue\ ticket\ benefit\ for\ our\ team|our\ gigue\ ticket\ benefit\ program|our\ gigue\ ticket\ benefits\ program|our\ gigue\ ticket\ benefit\ plan|our\ gigue\ ticket\ benefits\ plan|our\ gigue\ ticket\ benefit\ package|our\ gigue\ ticket\ benefits\ package|your\ gigue\ ticket\ benefit\ program|your\ gigue\ ticket\ benefit\ plan|gigue\ ticket\ benefit\ for\ remote\ staff|gigue\ ticket\ benefits\ for\ remote\ staff|gigue\ ticket\ benefit\ for\ remote\ employees|gigue\ ticket\ benefits\ for\ remote\ employees|gigue\ ticket\ benefit\ for\ remote\ team|gigue\ ticket\ benefit\ for\ remote\ workers|gigue\ ticket\ benefit\ for\ remote\ team\ members|remote\ gigue\ ticket\ benefit|remote\ gigue\ ticket\ benefits|remote\ gigue\ ticket\ benefit\ program|gigue\ ticket\ benefit\ for\ hybrid\ staff|gigue\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ gigue\ ticket\ benefit|gigue\ ticket\ benefit\ for\ on\-site\ staff|staff\ gigue\ ticket\ benefit|staff\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ schemes|gigue\ ticket\ benefits\ schemes|gigue\ ticket\ benefit\ of\ \$50|gigue\ ticket\ benefits\ of\ \$50|gigue\ ticket\ benefit\ of\ \$25|gigue\ ticket\ benefit\ of\ \$200|monthly\ free\ gigue\ ticket\ benefits|free\ monthly\ gigue\ ticket\ benefit\ program|with\ gigue\ ticket\ benefits|with\ the\ gigue\ ticket\ benefit|with\ the\ gigue\ ticket\ benefits|our\ gigue\ ticket\ benefit\ for\ staff|our\ gigue\ ticket\ benefits\ for\ staff|our\ gigue\ ticket\ benefit\ for\ employees|our\ gigue\ ticket\ benefit\ for\ team|your\ gigue\ ticket\ benefit\ for\ staff|gigue\ ticket\ benefits\ provided|gigue\ ticket\ benefit\ provided\ for\ staff|weekly\ gigue\ ticket\ benefit\ program|weekly\ gigue\ ticket\ benefits\ program|weekly\ gigue\ ticket\ benefit\ plan|daily\ gigue\ ticket\ benefit\ program|gigue\ ticket\ benefit\ for\ part\-timers|gigue\ ticket\ benefits\ for\ part\-timers|gigue\ ticket\ benefit\ for\ part\-time\ staff|gigue\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ gigue\ ticket\ benefit|complimentary\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ for\ vendors|gigue\ ticket\ benefits\ for\ vendors|gigue\ ticket\ benefit\ onsite|gigue\ ticket\ benefits\ onsite|gigue\ ticket\ benefit\ on\-site|gigue\ ticket\ benefit\ for\ seasonal\ staff|gigue\ ticket\ benefits\ for\ seasonal\ staff|gigue\ ticket\ benefit\ for\ temporary\ staff|gigue\ ticket\ benefits\ for\ temporary\ staff|gigue\ ticket\ benefit\ for\ contract\ staff|gigue\ ticket\ benefits\ for\ contract\ staff|gigue\ ticket\ benefits\ for\ on\-site\ staff|gigue\ ticket\ benefits\ for\ on\-site\ employees|gigue\ ticket\ benefits\ for\ hybrid\ staff|gigue\ ticket\ benefits\ for\ hybrid\ employees|gigue\ ticket\ benefit\ for\ hybrid\ team|gigue\ ticket\ benefits\ for\ hybrid\ team|gigue\ ticket\ benefits\ for\ remote\ workers|gigue\ ticket\ benefit\ for\ on\-site\ team|gigue\ ticket\ benefits\ for\ on\-site\ team|gigue\ ticket\ benefit\ for\ on\-site\ workers|gigue\ ticket\ benefits\ for\ on\-site\ workers|gigue\ ticket\ benefit\ included\ for\ everyone|gigue\ ticket\ benefits\ included\ for\ everyone|gigue\ ticket\ benefit\ \(free\)|gigue\ ticket\ benefits\ \(free\)|gigue\ ticket\ benefit\ for\ seasonal\ employees|gigue\ ticket\ benefit\ for\ temporary\ employees|seasonal\ gigue\ ticket\ benefit|temporary\ gigue\ ticket\ benefit|gigue\ ticket\ benefit\ for\ seasonal\ workers|gigue\ ticket\ benefits\ for\ seasonal\ workers|gigue\ ticket\ benefit\ for\ contract\ workers|gigue\ ticket\ benefits\ for\ contract\ workers|gigue\ ticket\ benefit\ for\ hybrid\ workers|gigue\ ticket\ benefits\ for\ hybrid\ workers|gigue\ ticket\ benefit\ options|gigue\ ticket\ benefits\ options|gigue\ ticket\ benefit\ option|gigue\ ticket\ benefit\ for\ volunteers|gigue\ ticket\ benefits\ for\ volunteers|gigue\ ticket\ benefits\?|gigue\ ticket\ benefits:|gigue\ ticket\ benefits\.|gigue\ ticket\ benefits!|gigue\ ticket\ benefits\)|gigue\ ticket\ benefit\ included\ for\ all|employees\ gigue\ ticket\ benefit|employees\ gigue\ ticket\ benefits|a\ gigue\ ticket\ benefit\ for\ employees|a\ gigue\ ticket\ benefit\ for\ staff|the\ gigue\ ticket\ benefit\ for\ employees|the\ gigue\ ticket\ benefit\ for\ staff|gigue\ ticket\ benefit\ for\ the\ whole\ team|gigue\ ticket\ benefits\ for\ the\ whole\ team|gigue\ ticket\ benefit\ for\ everybody|gigue\ ticket\ benefits\ for\ everybody|paid\ gigue\ ticket\ benefit|paid\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ reimbursement|gigue\ ticket\ benefits\ reimbursement|gigue\ ticket\ benefit\ for\ new\ staff|gigue\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ gigue\ ticket\ benefit|includes\ generous\ gigue\ ticket\ benefit|gigue\ ticket\ benefit\ for\ new\ employees|gigue\ ticket\ benefits\ for\ new\ employees|gigue\ ticket\ benefit\ for\ all|gigue\ ticket\ benefits\ for\ all|gigue\ ticket\ benefit\ for\ the\ staff|gigue\ ticket\ benefits\ for\ the\ staff|gigue\ ticket\ benefit\ for\ the\ employees|gigue\ ticket\ benefits\ for\ the\ employees|gigue\ ticket\ benefit\ for\ people|gigue\ ticket\ benefits\ for\ people|gigue\ ticket\ benefit\ for\ the\ office|gigue\ ticket\ benefits\ for\ the\ office|offers\ gigue\ ticket\ benefit|offers\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ at\ no\ cost|gigue\ ticket\ benefits\ at\ no\ cost|gigue\ ticket\ benefit\ annually|gigue\ ticket\ benefits\ annually|gigue\ ticket\ benefit\ yearly|gigue\ ticket\ benefits\ yearly|gigue\ ticket\ benefit\ for\ staff\ members|gigue\ ticket\ benefits\ for\ staff\ members|gigue\ ticket\ benefit\ of\ \$75|gigue\ ticket\ benefit\ of\ \$150|gigue\ ticket\ benefit\ of\ \$1000|yearly\ gigue\ ticket\ benefit|yearly\ gigue\ ticket\ benefits|we\ offer\ a\ gigue\ ticket\ benefit|we\ offer\ gigue\ ticket\ benefit|gigue\ ticket\ benefit\ applies|gigue\ ticket\ benefits\ apply|gigue\ ticket\ benefit\ eligibility|gigue\ ticket\ benefits\ eligibility|gigue\ ticket\ benefit\ for\ freelancers|gigue\ ticket\ benefits\ for\ freelancers|gigue\ ticket\ benefit\ for\ gig\ workers|gigue\ ticket\ benefit\ for\ shift\ workers|gigue\ ticket\ benefit\ for\ night\ staff|gigue\ ticket\ benefit\ for\ weekend\ staff|gigue\ ticket\ benefit\ for\ hourly\ staff|gigue\ ticket\ benefit\ for\ managers|gigue\ ticket\ benefit\ for\ directors|gigue\ ticket\ benefit\ for\ drivers|gigue\ ticket\ benefit\ for\ nurses|gigue\ ticket\ benefit\ for\ trainees|gigue\ ticket\ benefit\ for\ part\-time\ workers|gigue\ ticket\ benefits\ for\ part\-time\ workers|gigue\ ticket\ benefit\ for\ full\-time\ workers|gigue\ ticket\ benefits\ for\ full\-time\ workers|gigue\ ticket\ benefit\ for\ our\ contractors|gigue\ ticket\ benefits\ for\ our\ contractors|gigue\ ticket\ benefit\ of\ \$250|gigue\ ticket\ benefit\ of\ \$300|gigue\ ticket\ benefit\ worth\ \$100|gigue\ ticket\ benefit\ worth\ \$500|gigue\ ticket\ benefit\ up\ to\ \$100|gigue\ ticket\ benefits\ up\ to\ \$100|gigue\ ticket\ benefit\ \(monthly\)|gigue\ ticket\ benefits\ \(monthly\)|gigue\ ticket\ benefit\ \(remote\)|gigue\ ticket\ benefit\ \(for\ employees\)|gigue\ ticket\ benefit\ subsidy|gigue\ ticket\ benefit\ discount|gigue\ ticket\ benefit\ voucher|subsidized\ gigue\ ticket\ benefit|subsidized\ gigue\ ticket\ benefits|company\ gigue\ ticket\ benefit|company\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ –\ program|gigue\ ticket\ benefit\ –\ included|gigue\ ticket\ benefit!!|gigue\ ticket\ benefits!!|gigue\ ticket\ benefit!\?|gigue\ ticket\ benefit\ for\ students|gigue\ ticket\ benefits\ for\ students|gigue\ ticket\ benefit\ for\ learners|gigue\ ticket\ benefits\ for\ learners|gigue\ ticket\ benefit\ for\ pupils|gigue\ ticket\ benefit\ for\ teachers|gigue\ ticket\ benefit\ for\ parents|gigue\ ticket\ benefit\ for\ graduates|gigue\ ticket\ benefit\ for\ alumni|gigue\ ticket\ benefit\ for\ a\ student|student\ gigue\ ticket\ benefit|student\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ credit|gigue\ ticket\ benefits\ credit|gigue\ ticket\ benefit\ credits|gigue\ ticket\ benefit\ worth\ \$250|gigue\ ticket\ benefits\ worth\ \$250|gigue\ ticket\ benefit\ worth\ \$50|gigue\ ticket\ benefit\ worth\ \$200|gigue\ ticket\ benefit\ worth\ \$75|gigue\ ticket\ benefit\ worth\ \$150|gigue\ ticket\ benefit\ of\ \$500|gigue\ ticket\ benefits\ of\ \$500|gigue\ ticket\ benefit\ up\ to\ \$250|gigue\ ticket\ benefits\ up\ to\ \$250|gigue\ ticket\ benefit\ allowance|gigue\ ticket\ benefits\ allowance|gigue\ ticket\ benefit\ cashback|gigue\ ticket\ benefit\ rebate|gigue\ ticket\ benefit\ refund|gigue\ ticket\ benefit\-programs|gigue\ ticket\ benefits\-programs|gigue\ ticket\ benefit\-plans|gigue\ ticket\ benefit\-packages|gigue\ ticket\ benefit–program|gigue\ ticket\ benefit–programs|gigue\ ticket\ benefit–plan|gigue\ ticket\ benefit–plans|gigue\ ticket\ benefit–package|gigue\ ticket\ benefit–packages|gigue\ ticket\ benefits–program|gigue\ ticket\ benefits–programs|gigue\ ticket\ benefit—program|gigue\ ticket\ benefit—programs|gigue\ ticket\ benefit—plan|gigue\ ticket\ benefit—package|gigue\ ticket\ benefit\ \(staff\)|gigue\ ticket\ benefits\ \(staff\)|gigue\ ticket\ benefit\ \(employees\)|gigue\ ticket\ benefit\ \(team\)|gigue\ ticket\ benefit\ \(all\ staff\)|gigue\ ticket\ benefit\ \(everyone\)|gigue\ ticket\ benefit\ \(for\ staff\)|no\ gigue\ ticket\ benefit|no\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ policy|gigue\ ticket\ benefits\ policy|gigue\ ticket\ benefit\ policies|gigue\ ticket\ benefits–plan|gigue\ ticket\ benefits–plans|gigue\ ticket\ benefits–package|gigue\ ticket\ benefits–packages|gigue\ ticket\ benefits—program|gigue\ ticket\ benefits—programs|gigue\ ticket\ benefits—plan|gigue\ ticket\ benefits—plans|gigue\ ticket\ benefits—package|gigue\ ticket\ benefits—packages|gigue\ ticket\ benefit—plans|gigue\ ticket\ benefit—packages|gigue\ ticket\ benefit\-perk|gigue\ ticket\ benefit\-perks|gigue\ ticket\ benefits\-perk|gigue\ ticket\ benefit\-scheme|gigue\ ticket\ benefit\-schemes|gigue\ ticket\ benefit\-option|gigue\ ticket\ benefit\-options|gigue\ ticket\ benefit\-policy|gigue\ ticket\ benefit\-policies|gigue\ ticket\ benefit\-entitlement|gigue\ ticket\ benefit\-reimbursement|gigue\ ticket\ benefit\-stipend|gigue\ ticket\ benefit\-allowance|a\ gigue\ ticket\ benefit\ plan|a\ gigue\ ticket\ benefit\ plans|a\ gigue\ ticket\ benefit\ package|a\ gigue\ ticket\ benefit\ packages|a\ gigue\ ticket\ benefits\ plan|a\ gigue\ ticket\ benefits\ package|a\ gigue\ ticket\ benefit\ perk|a\ gigue\ ticket\ benefit\ scheme|a\ gigue\ ticket\ benefit\ policy|the\ gigue\ ticket\ benefit\ plan|the\ gigue\ ticket\ benefit\ package|the\ gigue\ ticket\ benefits\ plan|the\ gigue\ ticket\ benefits\ package|the\ gigue\ ticket\ benefit\ perk|the\ gigue\ ticket\ benefit\ scheme|gigue\ ticket\ benefit\ today|gigue\ ticket\ benefits\ today|gigue\ ticket\ benefit\ now|gigue\ ticket\ benefits\ now|gigue\ ticket\ benefit\ plan\ today|gigue\ ticket\ benefit\ program\ today|gigue\ ticket\ benefit\ of\ \$400|gigue\ ticket\ benefits\ of\ \$400|gigue\ ticket\ benefit\ worth\ \$400|gigue\ ticket\ benefits\ worth\ \$400|gigue\ ticket\ benefit\ up\ to\ \$400|gigue\ ticket\ benefits\ up\ to\ \$400|gigue\ ticket\ benefit\ of\ \$600|gigue\ ticket\ benefits\ of\ \$600|gigue\ ticket\ benefit\ worth\ \$600|gigue\ ticket\ benefits\ worth\ \$600|gigue\ ticket\ benefit\ up\ to\ \$600|gigue\ ticket\ benefits\ up\ to\ \$600|gigue\ ticket\ benefit\ of\ \$800|gigue\ ticket\ benefits\ of\ \$800|gigue\ ticket\ benefit\ worth\ \$800|gigue\ ticket\ benefits\ worth\ \$800|gigue\ ticket\ benefit\ up\ to\ \$800|gigue\ ticket\ benefits\ up\ to\ \$800|gigue\ ticket\ benefit\ for\ dads|gigue\ ticket\ benefits\ for\ dads|gigue\ ticket\ benefit\ for\ fathers|gigue\ ticket\ benefits\ for\ fathers|gigue\ ticket\ benefits\ for\ parents|gigue\ ticket\ benefit\ for\ crew|gigue\ ticket\ benefits\ for\ crew|gigue\ ticket\ benefit\ for\ aides|gigue\ ticket\ benefits\ for\ aides|gigue\ ticket\ benefit\ for\ temps|gigue\ ticket\ benefits\ for\ temps|gigue\ ticket\ benefit\ for\ helpers|gigue\ ticket\ benefits\ for\ helpers|gigue\ ticket\ benefit\ for\ apprentices|gigue\ ticket\ benefits\ for\ apprentices|gigue\ ticket\ benefit\ for\ applicants|gigue\ ticket\ benefits\ for\ applicants|gigue\ ticket\ benefit\ for\ candidates|gigue\ ticket\ benefits\ for\ candidates|gigue\ ticket\ benefit\ for\ executives|gigue\ ticket\ benefits\ for\ executives|gigue\ ticket\ benefit\ bonus|gigue\ ticket\ benefits\ bonus|gigue\ ticket\ benefit\ grant|gigue\ ticket\ benefits\ grant|gigue\ ticket\ benefit\ points|gigue\ ticket\ benefits\ points|gigue\ ticket\ benefit\ reward|gigue\ ticket\ benefits\ reward|gigue\ ticket\ benefit\ coverage|gigue\ ticket\ benefits\ coverage|gigue\ ticket\ benefit\ fund|gigue\ ticket\ benefits\ fund|gigue\ ticket\ benefit\ support|gigue\ ticket\ benefits\ support|additional\ gigue\ ticket\ benefit|additional\ gigue\ ticket\ benefits|extra\ gigue\ ticket\ benefit|extra\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ \$400|gigue\ ticket\ benefits\ \$400|gigue\ ticket\ benefit\ \$600|gigue\ ticket\ benefits\ \$600|gigue\ ticket\ benefit\ \$800|gigue\ ticket\ benefits\ \$800|gigue\ ticket\ benefit\ \$900|gigue\ ticket\ benefits\ \$900|gigue\ ticket\ benefit\ of\ \$900|gigue\ ticket\ benefits\ of\ \$900|gigue\ ticket\ benefit\ worth\ \$900|gigue\ ticket\ benefits\ worth\ \$900|gigue\ ticket\ benefit\ up\ to\ \$900|gigue\ ticket\ benefits\ up\ to\ \$900|gigue\ ticket\ benefit\ for\ moms|gigue\ ticket\ benefits\ for\ moms|gigue\ ticket\ benefit\ for\ mothers|gigue\ ticket\ benefits\ for\ mothers|gigue\ ticket\ benefit\ for\ kids|gigue\ ticket\ benefits\ for\ kids|gigue\ ticket\ benefit\ for\ children|gigue\ ticket\ benefits\ for\ children|gigue\ ticket\ benefit\ for\ seniors|gigue\ ticket\ benefits\ for\ seniors|gigue\ ticket\ benefit\ for\ retirees|gigue\ ticket\ benefits\ for\ retirees|gigue\ ticket\ benefit\ for\ veterans|gigue\ ticket\ benefits\ for\ veterans|gigue\ ticket\ benefit\ for\ spouses|gigue\ ticket\ benefits\ for\ spouses|gigue\ ticket\ benefit\ for\ partners|gigue\ ticket\ benefits\ for\ partners|gigue\ ticket\ benefit\ for\ families|gigue\ ticket\ benefits\ for\ families|gigue\ ticket\ benefit\ for\ dependents|gigue\ ticket\ benefits\ for\ dependents|gigue\ ticket\ benefit\ card|gigue\ ticket\ benefits\ card|gigue\ ticket\ benefit\ pass|gigue\ ticket\ benefits\ pass|gigue\ ticket\ benefit\ access|gigue\ ticket\ benefits\ access|gigue\ ticket\ benefit\ entry|gigue\ ticket\ benefits\ entry|gigue\ ticket\ benefit\ \$1000|gigue\ ticket\ benefits\ \$1000|gigue\ ticket\ benefit\ worth\ \$1000|gigue\ ticket\ benefits\ worth\ \$1000|gigue\ ticket\ benefit\ up\ to\ \$1000|gigue\ ticket\ benefits\ up\ to\ \$1000|gigue\ ticket\ benefit\ \$125|gigue\ ticket\ benefits\ \$125|gigue\ ticket\ benefit\ \$175|gigue\ ticket\ benefits\ \$175|gigue\ ticket\ benefit\ for\ grandparents|gigue\ ticket\ benefits\ for\ grandparents|gigue\ ticket\ benefit\ for\ toddlers|gigue\ ticket\ benefits\ for\ toddlers|gigue\ ticket\ benefit\ for\ infants|gigue\ ticket\ benefits\ for\ infants|gigue\ ticket\ benefit\ for\ babies|gigue\ ticket\ benefits\ for\ babies|gigue\ ticket\ benefit\ for\ teens|gigue\ ticket\ benefits\ for\ teens|gigue\ ticket\ benefit\ for\ teenagers|gigue\ ticket\ benefits\ for\ teenagers|gigue\ ticket\ benefit\ for\ adults|gigue\ ticket\ benefits\ for\ adults|gigue\ ticket\ benefit\ for\ women|gigue\ ticket\ benefits\ for\ women|gigue\ ticket\ benefit\ for\ men|gigue\ ticket\ benefits\ for\ men|gigue\ ticket\ benefit\ for\ girls|gigue\ ticket\ benefits\ for\ girls|gigue\ ticket\ benefit\ for\ boys|gigue\ ticket\ benefits\ for\ boys|gigue\ ticket\ benefit\ ticket|gigue\ ticket\ benefits\ ticket|gigue\ ticket\ benefits\ voucher|gigue\ ticket\ benefit\ membership|gigue\ ticket\ benefits\ membership|gigue\ ticket\ benefit\ subscription|gigue\ ticket\ benefits\ subscription|gigue\ ticket\ benefit\ \$1500|gigue\ ticket\ benefits\ \$1500|gigue\ ticket\ benefit\ worth\ \$1500|gigue\ ticket\ benefits\ worth\ \$1500|gigue\ ticket\ benefit\ up\ to\ \$1500|gigue\ ticket\ benefits\ up\ to\ \$1500|gigue\ ticket\ benefit\ \$225|gigue\ ticket\ benefits\ \$225|gigue\ ticket\ benefit\ \$275|gigue\ ticket\ benefits\ \$275|gigue\ ticket\ benefit\ is\ included|gigue\ ticket\ benefits\ are\ included|gigue\ ticket\ benefit\ is\ provided|gigue\ ticket\ benefits\ are\ provided|gigue\ ticket\ benefit\ \-\ included|gigue\ ticket\ benefits\ \-\ included|gigue\ ticket\ benefit\ \-\ provided|gigue\ ticket\ benefits\ \-\ provided|a\ monthly\ gigue\ ticket\ benefit|a\ monthly\ gigue\ ticket\ benefits|the\ monthly\ gigue\ ticket\ benefit|gigue\ ticket\ benefit\ per\ month|gigue\ ticket\ benefits\ per\ month|gigue\ ticket\ benefit\ per\ year|gigue\ ticket\ benefits\ per\ year|gigue\ ticket\ benefit\ \(worth\ \$100\)|gigue\ ticket\ benefits\ \(worth\ \$100\)|gigue\ ticket\ benefit\ \&\ more|gigue\ ticket\ benefits\ \&\ more|gigue\ ticket\ benefit\ from\ day\ one|gigue\ ticket\ benefits\ from\ day\ one|gigue\ ticket\ benefit\ for\ every\ employee|gigue\ ticket\ benefits\ for\ every\ employee|gigue\ ticket\ benefit\ for\ each\ employee|gigue\ ticket\ benefits\ for\ each\ employee|gigue\ ticket\ benefit\ for\ every\ worker|gigue\ ticket\ benefits\ for\ every\ worker|gigue\ ticket\ benefit\ for\ each\ worker|gigue\ ticket\ benefits\ for\ each\ worker|gigue\ ticket\ benefit\ for\ employee|gigue\ ticket\ benefits\ for\ employee|gigue\ ticket\ benefit\ for\ worker|gigue\ ticket\ benefits\ for\ worker|gigue\ ticket\ benefit\ for\ all\ the\ staff|gigue\ ticket\ benefits\ for\ all\ the\ staff|gigue\ ticket\ benefit\ for\ all\ the\ employees|gigue\ ticket\ benefits\ for\ all\ the\ employees|gigue\ ticket\ benefit\ perks|gigue\ ticket\ benefits\ perks|gigue\ ticket\ benefit\ weekly|gigue\ ticket\ benefits\ weekly|gigue\ ticket\ benefit\ \$700|gigue\ ticket\ benefits\ \$700|gigue\ ticket\ benefit\ \$500|gigue\ ticket\ benefits\ \$500|gigue\ ticket\ benefit\ worth\ \$950|gigue\ ticket\ benefits\ worth\ \$950|gigue\ ticket\ benefit\ worth\ \$700|gigue\ ticket\ benefits\ worth\ \$700|gigue\ ticket\ benefit\ up\ to\ \$700|gigue\ ticket\ benefits\ up\ to\ \$700|gigue\ ticket\ benefit\ for\ sons|gigue\ ticket\ benefits\ for\ sons|gigue\ ticket\ benefit\ for\ daughters|gigue\ ticket\ benefits\ for\ daughters|gigue\ ticket\ benefit\ for\ siblings|gigue\ ticket\ benefits\ for\ siblings|gigue\ ticket\ benefit\ for\ brothers|gigue\ ticket\ benefits\ for\ brothers|gigue\ ticket\ benefit\ for\ sisters|gigue\ ticket\ benefits\ for\ sisters|gigue\ ticket\ benefit\ for\ husbands|gigue\ ticket\ benefits\ for\ husbands|gigue\ ticket\ benefit\ for\ wives|gigue\ ticket\ benefits\ for\ wives|gigue\ ticket\ benefit\ for\ grandchildren|gigue\ ticket\ benefits\ for\ grandchildren|gigue\ ticket\ benefit\ for\ nieces|gigue\ ticket\ benefits\ for\ nieces|gigue\ ticket\ benefit\ for\ nephews|gigue\ ticket\ benefits\ for\ nephews|gigue\ ticket\ benefit\ for\ uncles|gigue\ ticket\ benefits\ for\ uncles|gigue\ ticket\ benefit\ for\ aunts|gigue\ ticket\ benefits\ for\ aunts|gigue\ ticket\ benefit\ for\ cousins|gigue\ ticket\ benefits\ for\ cousins|gigue\ ticket\ benefit\ wallet|gigue\ ticket\ benefits\ wallet|gigue\ ticket\ benefit\ gift|gigue\ ticket\ benefits\ gift|gigue\ ticket\ benefit\ coupon|gigue\ ticket\ benefits\ coupon|gigue\ ticket\ benefit\ deal|gigue\ ticket\ benefits\ deal|gigue\ ticket\ benefit\ credit\ card|gigue\ ticket\ benefits\ credit\ card|gigue\ ticket\ benefit\ gift\ card|gigue\ ticket\ benefits\ gift\ card|gigue\ ticket\ benefit\ \$2000|gigue\ ticket\ benefits\ \$2000|gigue\ ticket\ benefit\ worth\ \$2000|gigue\ ticket\ benefits\ worth\ \$2000|gigue\ ticket\ benefit\ up\ to\ \$2000|gigue\ ticket\ benefits\ up\ to\ \$2000|gigue\ ticket\ benefit\ \$325|gigue\ ticket\ benefits\ \$325|gigue\ ticket\ benefit\ \$375|gigue\ ticket\ benefits\ \$375|gigue\ ticket\ benefit…|gigue\ ticket\ benefits…|gigue\ ticket\ benefit\ …|gigue\ ticket\ benefits\ …|gigue\ ticket\ benefit\-|gigue\ ticket\ benefits\-|gigue\ ticket\ benefit\ \-|gigue\ ticket\ benefits\ \-|gigue\ ticket\ benefit–|gigue\ ticket\ benefits–|gigue\ ticket\ benefit—|gigue\ ticket\ benefits—|gigue\ ticket\ benefit\ wallet\ for\ employees|gigue\ ticket\ benefits\ wallet\ for\ employees|gigue\ ticket\ benefit\ wallet\ for\ staff|gigue\ ticket\ benefits\ wallet\ for\ staff|gigue\ ticket\ benefit\ for\ in\-laws|gigue\ ticket\ benefits\ for\ in\-laws|gigue\ ticket\ benefit\ for\ stepchildren|gigue\ ticket\ benefits\ for\ stepchildren|gigue\ ticket\ benefit\ for\ stepkids|gigue\ ticket\ benefits\ for\ stepkids|gigue\ ticket\ benefit\ for\ foster\ children|gigue\ ticket\ benefits\ for\ foster\ children|gigue\ ticket\ benefit\ for\ adopted\ children|gigue\ ticket\ benefits\ for\ adopted\ children|gigue\ ticket\ benefit\ for\ godchildren|gigue\ ticket\ benefits\ for\ godchildren|gigue\ ticket\ benefit\ for\ grandsons|gigue\ ticket\ benefits\ for\ grandsons|gigue\ ticket\ benefit\ for\ granddaughters|gigue\ ticket\ benefits\ for\ granddaughters|gigue\ ticket\ benefit\ for\ great\-grandchildren|gigue\ ticket\ benefits\ for\ great\-grandchildren|gigue\ ticket\ benefit\ for\ parents\-in\-law|gigue\ ticket\ benefits\ for\ parents\-in\-law|gigue\ ticket\ benefit\ for\ mothers\-in\-law|gigue\ ticket\ benefits\ for\ mothers\-in\-law|gigue\ ticket\ benefit\ for\ fathers\-in\-law|gigue\ ticket\ benefits\ for\ fathers\-in\-law|gigue\ ticket\ benefit\ for\ sisters\-in\-law|gigue\ ticket\ benefits\ for\ sisters\-in\-law|gigue\ ticket\ benefit\ for\ brothers\-in\-law|gigue\ ticket\ benefits\ for\ brothers\-in\-law|gigue\ ticket\ benefit\ check|gigue\ ticket\ benefits\ check|gigue\ ticket\ benefit\ payout|gigue\ ticket\ benefits\ payout|gigue\ ticket\ benefit\ app|gigue\ ticket\ benefits\ app|gigue\ ticket\ benefit\ portal|gigue\ ticket\ benefits\ portal|gigue\ ticket\ benefit\ account|gigue\ ticket\ benefits\ account|gigue\ ticket\ benefit\ balance|gigue\ ticket\ benefits\ balance|gigue\ ticket\ benefit\ \$2500|gigue\ ticket\ benefits\ \$2500|gigue\ ticket\ benefit\ worth\ \$2500|gigue\ ticket\ benefits\ worth\ \$2500|gigue\ ticket\ benefit\ up\ to\ \$2500|gigue\ ticket\ benefits\ up\ to\ \$2500|gigue\ ticket\ benefit\ \$100|gigue\ ticket\ benefits\ \$100|gigue\ ticket\ benefit\ \$425|gigue\ ticket\ benefits\ \$425|gigue\ ticket\ benefit\ \$475|gigue\ ticket\ benefits\ \$475|gigue\ ticket\ benefit\ each\ month|gigue\ ticket\ benefits\ each\ month|gigue\ ticket\ benefit\ every\ month|gigue\ ticket\ benefits\ every\ month|gigue\ ticket\ benefit\ each\ year|gigue\ ticket\ benefits\ each\ year|gigue\ ticket\ benefit\ every\ year|gigue\ ticket\ benefits\ every\ year|gigue\ ticket\ benefit\ each\ week|gigue\ ticket\ benefits\ each\ week|gigue\ ticket\ benefit\ every\ week|gigue\ ticket\ benefits\ every\ week|gigue\ ticket\ benefit\ each\ day|gigue\ ticket\ benefits\ each\ day|gigue\ ticket\ benefit\ every\ day|gigue\ ticket\ benefits\ every\ day|gigue\ ticket\ benefit\ per\ week|gigue\ ticket\ benefits\ per\ week|gigue\ ticket\ benefit\ per\ day|gigue\ ticket\ benefits\ per\ day|gigue\ ticket\ benefit;|gigue\ ticket\ benefits;|gigue\ ticket\ benefit,|gigue\ ticket\ benefits,|gigue\ ticket\ benefit\ check\ for\ employees|gigue\ ticket\ benefits\ check\ for\ employees|gigue\ ticket\ benefit\ account\ for\ staff|gigue\ ticket\ benefits\ account\ for\ staff|free\ gigue\ ticket\ benefits\ for\ all\ staff|free\ gigue\ ticket\ benefit\ for\ all\ employees|free\ gigue\ ticket\ benefits\ for\ all\ employees|free\ gigue\ ticket\ benefits\ for\ team|free\ gigue\ ticket\ benefit\ for\ volunteers|free\ gigue\ ticket\ benefits\ for\ volunteers|free\ gigue\ ticket\ benefit\ for\ workers|free\ gigue\ ticket\ benefits\ for\ workers|free\ gigue\ ticket\ benefit\ for\ everyone|free\ gigue\ ticket\ benefits\ for\ everyone|free\ gigue\ ticket\ benefit\ for\ team\ members|free\ gigue\ ticket\ benefits\ for\ team\ members|free\ gigue\ ticket\ benefit\ for\ colleagues|free\ gigue\ ticket\ benefits\ for\ colleagues|includes\ gigue\ ticket\ benefit\ for\ staff|includes\ gigue\ ticket\ benefits\ for\ staff|includes\ gigue\ ticket\ benefit\ for\ employees|includes\ gigue\ ticket\ benefits\ for\ employees|includes\ gigue\ ticket\ benefit\ for\ all\ staff|includes\ gigue\ ticket\ benefits\ for\ all\ staff|includes\ gigue\ ticket\ benefit\ for\ all\ employees|includes\ gigue\ ticket\ benefits\ for\ all\ employees|includes\ gigue\ ticket\ benefit\ for\ team|includes\ gigue\ ticket\ benefits\ for\ team|includes\ gigue\ ticket\ benefit\ for\ volunteers|includes\ gigue\ ticket\ benefits\ for\ volunteers|includes\ gigue\ ticket\ benefit\ for\ workers|includes\ gigue\ ticket\ benefits\ for\ workers|includes\ gigue\ ticket\ benefit\ for\ everyone|includes\ gigue\ ticket\ benefits\ for\ everyone|includes\ gigue\ ticket\ benefit\ for\ team\ members|includes\ gigue\ ticket\ benefits\ for\ team\ members|includes\ gigue\ ticket\ benefit\ for\ colleagues|includes\ gigue\ ticket\ benefits\ for\ colleagues|with\ gigue\ ticket\ benefit\ for\ staff|with\ gigue\ ticket\ benefits\ for\ staff|with\ gigue\ ticket\ benefit\ for\ employees|with\ gigue\ ticket\ benefits\ for\ employees|with\ gigue\ ticket\ benefit\ for\ all\ staff|with\ gigue\ ticket\ benefits\ for\ all\ staff|with\ gigue\ ticket\ benefit\ for\ all\ employees|with\ gigue\ ticket\ benefits\ for\ all\ employees|with\ gigue\ ticket\ benefit\ for\ team|with\ gigue\ ticket\ benefits\ for\ team|with\ gigue\ ticket\ benefit\ for\ volunteers|with\ gigue\ ticket\ benefits\ for\ volunteers|with\ gigue\ ticket\ benefit\ for\ workers|with\ gigue\ ticket\ benefits\ for\ workers|with\ gigue\ ticket\ benefit\ for\ everyone|with\ gigue\ ticket\ benefits\ for\ everyone|with\ gigue\ ticket\ benefit\ for\ team\ members|with\ gigue\ ticket\ benefits\ for\ team\ members|with\ gigue\ ticket\ benefit\ for\ colleagues|with\ gigue\ ticket\ benefits\ for\ colleagues|our\ gigue\ ticket\ benefits\ for\ employees|our\ gigue\ ticket\ benefit\ for\ all\ staff|our\ gigue\ ticket\ benefits\ for\ all\ staff|our\ gigue\ ticket\ benefit\ for\ all\ employees|our\ gigue\ ticket\ benefits\ for\ all\ employees|our\ gigue\ ticket\ benefits\ for\ team|our\ gigue\ ticket\ benefit\ for\ volunteers|our\ gigue\ ticket\ benefits\ for\ volunteers|our\ gigue\ ticket\ benefit\ for\ workers|our\ gigue\ ticket\ benefits\ for\ workers|our\ gigue\ ticket\ benefit\ for\ everyone|our\ gigue\ ticket\ benefits\ for\ everyone|our\ gigue\ ticket\ benefit\ for\ team\ members|our\ gigue\ ticket\ benefits\ for\ team\ members|our\ gigue\ ticket\ benefit\ for\ colleagues|our\ gigue\ ticket\ benefits\ for\ colleagues|your\ gigue\ ticket\ benefits\ for\ staff|your\ gigue\ ticket\ benefit\ for\ employees|your\ gigue\ ticket\ benefits\ for\ employees|your\ gigue\ ticket\ benefit\ for\ all\ staff|your\ gigue\ ticket\ benefits\ for\ all\ staff|your\ gigue\ ticket\ benefit\ for\ all\ employees|your\ gigue\ ticket\ benefits\ for\ all\ employees|your\ gigue\ ticket\ benefit\ for\ team|your\ gigue\ ticket\ benefits\ for\ team|your\ gigue\ ticket\ benefit\ for\ volunteers|your\ gigue\ ticket\ benefits\ for\ volunteers|your\ gigue\ ticket\ benefit\ for\ workers|your\ gigue\ ticket\ benefits\ for\ workers|your\ gigue\ ticket\ benefit\ for\ everyone|your\ gigue\ ticket\ benefits\ for\ everyone|your\ gigue\ ticket\ benefit\ for\ team\ members|your\ gigue\ ticket\ benefits\ for\ team\ members|your\ gigue\ ticket\ benefit\ for\ colleagues|your\ gigue\ ticket\ benefits\ for\ colleagues|gigue\ ticket\ benefit\ for\ widows|gigue\ ticket\ benefits\ for\ widows|gigue\ ticket\ benefit\ for\ widowers|gigue\ ticket\ benefits\ for\ widowers|gigue\ ticket\ benefit\ for\ orphans|gigue\ ticket\ benefits\ for\ orphans|gigue\ ticket\ benefit\ for\ foster\ parents|gigue\ ticket\ benefits\ for\ foster\ parents|gigue\ ticket\ benefit\ for\ single\ parents|gigue\ ticket\ benefits\ for\ single\ parents|gigue\ ticket\ benefit\ for\ new\ parents|gigue\ ticket\ benefits\ for\ new\ parents|gigue\ ticket\ benefit\ for\ expecting\ mothers|gigue\ ticket\ benefits\ for\ expecting\ mothers|gigue\ ticket\ benefit\ for\ pregnant\ women|gigue\ ticket\ benefits\ for\ pregnant\ women|gigue\ ticket\ benefit\ helpline|gigue\ ticket\ benefits\ helpline|gigue\ ticket\ benefit\ hotline|gigue\ ticket\ benefits\ hotline|gigue\ ticket\ benefit\ center|gigue\ ticket\ benefits\ center|gigue\ ticket\ benefit\ centre|gigue\ ticket\ benefits\ centre|gigue\ ticket\ benefit\ office|gigue\ ticket\ benefits\ office|gigue\ ticket\ benefit\ desk|gigue\ ticket\ benefits\ desk|gigue\ ticket\ benefit\ line|gigue\ ticket\ benefits\ line|gigue\ ticket\ benefit\ \$3000|gigue\ ticket\ benefits\ \$3000|gigue\ ticket\ benefit\ worth\ \$3000|gigue\ ticket\ benefits\ worth\ \$3000|gigue\ ticket\ benefit\ up\ to\ \$3000|gigue\ ticket\ benefits\ up\ to\ \$3000|gigue\ ticket\ benefit\ \$525|gigue\ ticket\ benefits\ \$525|gigue\ ticket\ benefit\ \$575|gigue\ ticket\ benefits\ \$575|gigue\ ticket\ benefit\ twice\ a\ month|gigue\ ticket\ benefits\ twice\ a\ month|gigue\ ticket\ benefit\ twice\ a\ year|gigue\ ticket\ benefits\ twice\ a\ year|gigue\ ticket\ benefit\ once\ a\ month|gigue\ ticket\ benefits\ once\ a\ month|gigue\ ticket\ benefit\ once\ a\ year|gigue\ ticket\ benefits\ once\ a\ year|gigue\ ticket\ benefit\.\.|gigue\ ticket\ benefits\.\.|free\ gigue\-ticket\ benefit|free\ gigue\-ticket\ benefits|includes\ gigue\-ticket\ benefit|includes\ gigue\-ticket\ benefits|with\ gigue\-ticket\ benefit|with\ gigue\-ticket\ benefits|our\ gigue\-ticket\ benefit|our\ gigue\-ticket\ benefits|your\ gigue\-ticket\ benefit|your\ gigue\-ticket\ benefits|a\ gigue\-ticket\ benefits|the\ gigue\-ticket\ benefit|monthly\ gigue\-ticket\ benefit|monthly\ gigue\-ticket\ benefits|annual\ gigue\-ticket\ benefit|annual\ gigue\-ticket\ benefits|generous\ gigue\-ticket\ benefit|generous\ gigue\-ticket\ benefits|paid\ gigue\-ticket\ benefit|paid\ gigue\-ticket\ benefits|gigue\-ticket\ benefits\ for\ employees|gigue\-ticket\ benefits\ for\ all\ staff|gigue\-ticket\ benefits\ for\ all\ employees|gigue\-ticket\ benefits\ for\ team|gigue\-ticket\ benefit\ for\ volunteers|gigue\-ticket\ benefits\ for\ volunteers|gigue\-ticket\ benefit\ for\ workers|gigue\-ticket\ benefits\ for\ workers|gigue\-ticket\ benefit\ for\ everyone|gigue\-ticket\ benefits\ for\ everyone|gigue\-ticket\ benefit\ for\ team\ members|gigue\-ticket\ benefits\ for\ team\ members|gigue\-ticket\ benefit\ for\ colleagues|gigue\-ticket\ benefits\ for\ colleagues|gigue\-ticket\ benefit\ for\ contractors|gigue\-ticket\ benefits\ for\ contractors|gigue\-ticket\ benefit\ for\ interns|gigue\-ticket\ benefits\ for\ interns|gigue\-ticket\ benefit\ package|gigue\-ticket\ benefits\ package|gigue\-ticket\ benefit\ scheme|gigue\-ticket\ benefits\ scheme|gigue\-ticket\ benefit\ policy|gigue\-ticket\ benefits\ policy|gigue\-ticket\ benefit\ perk|gigue\-ticket\ benefits\ perk|gigue\-ticket\ benefit\ options|gigue\-ticket\ benefits\ options|gigue\ ticket\ benefit\ \$3500|gigue\ ticket\ benefits\ \$3500|gigue\ ticket\ benefit\ worth\ \$3500|gigue\ ticket\ benefits\ worth\ \$3500|gigue\ ticket\ benefit\ up\ to\ \$3500|gigue\ ticket\ benefits\ up\ to\ \$3500|gigue\ ticket\ benefit\ \$625|gigue\ ticket\ benefits\ \$625|gigue\ ticket\ benefit\ \$675|gigue\ ticket\ benefits\ \$675|gigue\ ticket\ benefit\ for\ stepparents|gigue\ ticket\ benefits\ for\ stepparents|gigue\ ticket\ benefit\ for\ stepmothers|gigue\ ticket\ benefits\ for\ stepmothers|gigue\ ticket\ benefit\ for\ stepfathers|gigue\ ticket\ benefits\ for\ stepfathers|gigue\ ticket\ benefit\ for\ godparents|gigue\ ticket\ benefits\ for\ godparents|gigue\ ticket\ benefit\ for\ godmothers|gigue\ ticket\ benefits\ for\ godmothers|gigue\ ticket\ benefit\ for\ godfathers|gigue\ ticket\ benefits\ for\ godfathers|gigue\ ticket\ benefit\ for\ boyfriends|gigue\ ticket\ benefits\ for\ boyfriends|gigue\ ticket\ benefit\ for\ girlfriends|gigue\ ticket\ benefits\ for\ girlfriends|gigue\ ticket\ benefit\ marketplace|gigue\ ticket\ benefits\ marketplace|gigue\ ticket\ benefit\ store|gigue\ ticket\ benefits\ store|gigue\ ticket\ benefit\ shop|gigue\ ticket\ benefits\ shop|gigue\ ticket\ benefit\ catalog|gigue\ ticket\ benefits\ catalog|gigue\ ticket\ benefit\ catalogue|gigue\ ticket\ benefits\ catalogue|gigue\ ticket\ benefit\ directory|gigue\ ticket\ benefits\ directory|gigue\ ticket\ benefit\ guide|gigue\ ticket\ benefits\ guide|gigue\ ticket\ benefit\ handbook|gigue\ ticket\ benefits\ handbook|gigue\ ticket\ benefit\ every\ other\ month|gigue\ ticket\ benefits\ every\ other\ month|gigue\ ticket\ benefit\ every\ other\ year|gigue\ ticket\ benefits\ every\ other\ year|gigue\ ticket\ benefit\ every\ other\ week|gigue\ ticket\ benefits\ every\ other\ week|gigue\ ticket\ benefit\ twice\ weekly|gigue\ ticket\ benefits\ twice\ weekly|gigue\ ticket\ benefit\ twice\ monthly|gigue\ ticket\ benefits\ twice\ monthly|gigue\ ticket\ benefit\ twice\ yearly|gigue\ ticket\ benefits\ twice\ yearly|gigue\ ticket\ benefit\ once\ weekly|gigue\ ticket\ benefits\ once\ weekly|gigue\ ticket\ benefits\.\.\.|"gigue\ ticket\ benefit"|"gigue\ ticket\ benefits"|'gigue\ ticket\ benefit'|'gigue\ ticket\ benefits'|“gigue\ ticket\ benefit”|“gigue\ ticket\ benefits”|‘gigue\ ticket\ benefit’|‘gigue\ ticket\ benefits’|\[gigue\ ticket\ benefit\]|\[gigue\ ticket\ benefits\]|\{gigue\ ticket\ benefit\}|\{gigue\ ticket\ benefits\}|«gigue\ ticket\ benefit»|«gigue\ ticket\ benefits»|\(gigue\ ticket\ benefit|\(gigue\ ticket\ benefits|\[gigue\ ticket\ benefit|\[gigue\ ticket\ benefits|gigue​\ ticket\ benefit|gigue​\ ticket\ benefits|gigue\ ticket\ bene​fit|gigue\ ticket\ bene​fits|gigue‌\ ticket\ benefit|gigue‌\ ticket\ benefits|gigue\ ticket\ bene‌fit|gigue\ ticket\ bene‌fits|gigue‍\ ticket\ benefit|gigue‍\ ticket\ benefits|gigue\ ticket\ bene‍fit|gigue\ ticket\ bene‍fits|gigue­\ ticket\ benefit|gigue­\ ticket\ benefits|gigue\ ticket\ bene­fit|gigue\ ticket\ bene­fits|gigue⁠\ ticket\ benefit|gigue⁠\ ticket\ benefits|gigue\ ticket\ bene⁠fit|gigue\ ticket\ bene⁠fits|gigue﻿\ ticket\ benefit|gigue﻿\ ticket\ benefits|gigue\ ticket\ bene﻿fit|gigue\ ticket\ bene﻿fits|gigue\ ticket\ benefit\ \&\ perks|gigue\ ticket\ benefits\ \&\ perks|gigue\ ticket\ benefit\ \+\ perks|gigue\ ticket\ benefits\ \+\ perks|gigue\ ticket\ benefit\ \&\ benefits|gigue\ ticket\ benefits\ \&\ benefits|gigue\ ticket\ benefit\ \+\ benefits|gigue\ ticket\ benefits\ \+\ benefits|gigue\ ticket\ benefit\ \&\ extras|gigue\ ticket\ benefits\ \&\ extras|gigue\ ticket\ benefit\ \+\ extras|gigue\ ticket\ benefits\ \+\ extras|plus\ gigue\ ticket\ benefit|plus\ gigue\ ticket\ benefits|plus\ gigue\ ticket\ benefit\ program|plus\ gigue\ ticket\ benefits\ program|also\ gigue\ ticket\ benefit|also\ gigue\ ticket\ benefits|also\ gigue\ ticket\ benefit\ program|also\ gigue\ ticket\ benefits\ program|our\ gigue\ ticket\ benefit\ scheme|our\ gigue\ ticket\ benefits\ scheme|our\ gigue\ ticket\ benefit\ perk|our\ gigue\ ticket\ benefits\ perk|your\ gigue\ ticket\ benefits\ program|your\ gigue\ ticket\ benefits\ plan|your\ gigue\ ticket\ benefit\ package|your\ gigue\ ticket\ benefits\ package|your\ gigue\ ticket\ benefit\ scheme|your\ gigue\ ticket\ benefits\ scheme|your\ gigue\ ticket\ benefit\ perk|your\ gigue\ ticket\ benefits\ perk|the\ gigue\ ticket\ benefits\ program|the\ gigue\ ticket\ benefits\ scheme|the\ gigue\ ticket\ benefits\ perk|a\ gigue\ ticket\ benefits\ scheme|a\ gigue\ ticket\ benefits\ perk|free\ gigue\ ticket\ benefit\ package|free\ gigue\ ticket\ benefits\ package|free\ gigue\ ticket\ benefit\ scheme|free\ gigue\ ticket\ benefits\ scheme|free\ gigue\ ticket\ benefit\ perk|free\ gigue\ ticket\ benefits\ perk|staff\ gigue\ ticket\ benefits\ program|staff\ gigue\ ticket\ benefit\ plan|staff\ gigue\ ticket\ benefits\ plan|staff\ gigue\ ticket\ benefit\ package|staff\ gigue\ ticket\ benefits\ package|staff\ gigue\ ticket\ benefit\ scheme|staff\ gigue\ ticket\ benefits\ scheme|staff\ gigue\ ticket\ benefit\ perk|staff\ gigue\ ticket\ benefits\ perk|employee\ gigue\ ticket\ benefits\ plan|employee\ gigue\ ticket\ benefit\ package|employee\ gigue\ ticket\ benefits\ package|employee\ gigue\ ticket\ benefit\ scheme|employee\ gigue\ ticket\ benefits\ scheme|employee\ gigue\ ticket\ benefit\ perk|employee\ gigue\ ticket\ benefits\ perk|monthly\ gigue\ ticket\ benefit\ scheme|monthly\ gigue\ ticket\ benefits\ scheme|monthly\ gigue\ ticket\ benefit\ perk|monthly\ gigue\ ticket\ benefits\ perk|annual\ gigue\ ticket\ benefits\ program|annual\ gigue\ ticket\ benefits\ plan|annual\ gigue\ ticket\ benefits\ package|annual\ gigue\ ticket\ benefit\ scheme|annual\ gigue\ ticket\ benefits\ scheme|annual\ gigue\ ticket\ benefit\ perk|annual\ gigue\ ticket\ benefits\ perk|generous\ gigue\ ticket\ benefits\ plan|generous\ gigue\ ticket\ benefits\ package|generous\ gigue\ ticket\ benefit\ scheme|generous\ gigue\ ticket\ benefits\ scheme|generous\ gigue\ ticket\ benefit\ perk|generous\ gigue\ ticket\ benefits\ perk|paid\ gigue\ ticket\ benefit\ program|paid\ gigue\ ticket\ benefits\ program|paid\ gigue\ ticket\ benefit\ plan|paid\ gigue\ ticket\ benefits\ plan|paid\ gigue\ ticket\ benefit\ package|paid\ gigue\ ticket\ benefits\ package|paid\ gigue\ ticket\ benefit\ scheme|paid\ gigue\ ticket\ benefits\ scheme|paid\ gigue\ ticket\ benefit\ perk|paid\ gigue\ ticket\ benefits\ perk|includes\ gigue\ ticket\ benefits\ program|includes\ gigue\ ticket\ benefit\ plan|includes\ gigue\ ticket\ benefits\ plan|includes\ gigue\ ticket\ benefit\ package|includes\ gigue\ ticket\ benefits\ package|includes\ gigue\ ticket\ benefit\ scheme|includes\ gigue\ ticket\ benefits\ scheme|includes\ gigue\ ticket\ benefit\ perk|includes\ gigue\ ticket\ benefits\ perk|with\ gigue\ ticket\ benefit\ program|with\ gigue\ ticket\ benefits\ program|with\ gigue\ ticket\ benefit\ plan|with\ gigue\ ticket\ benefits\ plan|with\ gigue\ ticket\ benefit\ package|with\ gigue\ ticket\ benefits\ package|with\ gigue\ ticket\ benefit\ scheme|with\ gigue\ ticket\ benefits\ scheme|with\ gigue\ ticket\ benefit\ perk|with\ gigue\ ticket\ benefits\ perk|gigue\ ticket\ benefit\ for\ fiances|gigue\ ticket\ benefits\ for\ fiances|gigue\ ticket\ benefit\ for\ fiancees|gigue\ ticket\ benefits\ for\ fiancees|gigue\ ticket\ benefit\ for\ roommates|gigue\ ticket\ benefits\ for\ roommates|gigue\ ticket\ benefit\ for\ housemates|gigue\ ticket\ benefits\ for\ housemates|gigue\ ticket\ benefit\ for\ neighbors|gigue\ ticket\ benefits\ for\ neighbors|gigue\ ticket\ benefit\ for\ neighbours|gigue\ ticket\ benefits\ for\ neighbours|gigue\ ticket\ benefit\ for\ guests|gigue\ ticket\ benefits\ for\ guests|gigue\ ticket\ benefit\ for\ visitors|gigue\ ticket\ benefits\ for\ visitors|gigue\ ticket\ benefit\ lounge|gigue\ ticket\ benefits\ lounge|gigue\ ticket\ benefit\ room|gigue\ ticket\ benefits\ room|gigue\ ticket\ benefit\ space|gigue\ ticket\ benefits\ space|gigue\ ticket\ benefit\ area|gigue\ ticket\ benefits\ area|gigue\ ticket\ benefit\ zone|gigue\ ticket\ benefits\ zone|gigue\ ticket\ benefit\ corner|gigue\ ticket\ benefits\ corner|gigue\ ticket\ benefit\ hub|gigue\ ticket\ benefits\ hub|gigue\ ticket\ benefit\ club|gigue\ ticket\ benefits\ club|gigue\ ticket\ benefit\ \$4000|gigue\ ticket\ benefits\ \$4000|gigue\ ticket\ benefit\ worth\ \$4000|gigue\ ticket\ benefits\ worth\ \$4000|gigue\ ticket\ benefit\ up\ to\ \$4000|gigue\ ticket\ benefits\ up\ to\ \$4000|gigue\ ticket\ benefit\ \$725|gigue\ ticket\ benefits\ \$725|gigue\ ticket\ benefit\ \$775|gigue\ ticket\ benefits\ \$775|gigue\ ticket\ benefit\ every\ fortnight|gigue\ ticket\ benefits\ every\ fortnight|gigue\ ticket\ benefit\ fortnightly|gigue\ ticket\ benefits\ fortnightly|gigue\ ticket\ benefit\ biweekly|gigue\ ticket\ benefits\ biweekly|gigue\ ticket\ benefit\ every\ two\ weeks|gigue\ ticket\ benefits\ every\ two\ weeks|gigue\ ticket\ benefit\ every\ two\ months|gigue\ ticket\ benefits\ every\ two\ months|gigue\ ticket\ benefit\~|gigue\ ticket\ benefits\~|gigue\ ticket\ benefit\*|gigue\ ticket\ benefits\*|gigue\ ticket\ benefit\ for\ landlords|gigue\ ticket\ benefits\ for\ landlords|gigue\ ticket\ benefit\ for\ landladies|gigue\ ticket\ benefits\ for\ landladies|gigue\ ticket\ benefit\ for\ tenants|gigue\ ticket\ benefits\ for\ tenants|gigue\ ticket\ benefit\ for\ renters|gigue\ ticket\ benefits\ for\ renters|gigue\ ticket\ benefit\ for\ homeowners|gigue\ ticket\ benefits\ for\ homeowners|gigue\ ticket\ benefit\ for\ residents|gigue\ ticket\ benefits\ for\ residents|gigue\ ticket\ benefit\ for\ occupants|gigue\ ticket\ benefits\ for\ occupants|gigue\ ticket\ benefit\ for\ dwellers|gigue\ ticket\ benefits\ for\ dwellers|gigue\ ticket\ benefit\ for\ lodgers|gigue\ ticket\ benefits\ for\ lodgers|gigue\ ticket\ benefit\ for\ boarders|gigue\ ticket\ benefits\ for\ boarders|gigue\ ticket\ benefit\ arena|gigue\ ticket\ benefits\ arena|gigue\ ticket\ benefit\ stadium|gigue\ ticket\ benefits\ stadium|gigue\ ticket\ benefit\ venue|gigue\ ticket\ benefits\ venue|gigue\ ticket\ benefit\ campus|gigue\ ticket\ benefits\ campus|gigue\ ticket\ benefit\ facility|gigue\ ticket\ benefits\ facility|gigue\ ticket\ benefit\ complex|gigue\ ticket\ benefits\ complex|gigue\ ticket\ benefit\ pavilion|gigue\ ticket\ benefits\ pavilion|gigue\ ticket\ benefit\ terrace|gigue\ ticket\ benefits\ terrace|gigue\ ticket\ benefit\ balcony|gigue\ ticket\ benefits\ balcony|gigue\ ticket\ benefit\ deck|gigue\ ticket\ benefits\ deck|gigue\ ticket\ benefit\ patio|gigue\ ticket\ benefits\ patio|gigue\ ticket\ benefit\ \$4500|gigue\ ticket\ benefits\ \$4500|gigue\ ticket\ benefit\ worth\ \$4500|gigue\ ticket\ benefits\ worth\ \$4500|gigue\ ticket\ benefit\ up\ to\ \$4500|gigue\ ticket\ benefits\ up\ to\ \$4500|gigue\ ticket\ benefit\ \$825|gigue\ ticket\ benefits\ \$825|gigue\ ticket\ benefit\ \$875|gigue\ ticket\ benefits\ \$875|gigue\ ticket\ benefit\ each\ quarter|gigue\ ticket\ benefits\ each\ quarter|gigue\ ticket\ benefit\ per\ quarter|gigue\ ticket\ benefits\ per\ quarter|gigue\ ticket\ benefit\ every\ semester|gigue\ ticket\ benefits\ every\ semester|gigue\ ticket\ benefit\ each\ semester|gigue\ ticket\ benefits\ each\ semester|gigue\ ticket\ benefit\ per\ semester|gigue\ ticket\ benefits\ per\ semester|gigue\ ticket\ benefit\ every\ trimester|gigue\ ticket\ benefits\ every\ trimester|gigue\ ticket\ benefit\^|gigue\ ticket\ benefits\^|gigue\ ticket\ benefit\#|gigue\ ticket\ benefits\#|gigue\ ticket\ benefit@|gigue\ ticket\ benefits@|•gigue\ ticket\ benefit|•gigue\ ticket\ benefits|\*\ gigue\ ticket\ benefit|\*\ gigue\ ticket\ benefits|>\ gigue\ ticket\ benefit|>\ gigue\ ticket\ benefits|—\ gigue\ ticket\ benefit|—\ gigue\ ticket\ benefits|–\ gigue\ ticket\ benefit|–\ gigue\ ticket\ benefits|enjoy\ gigue\ ticket\ benefit|enjoy\ gigue\ ticket\ benefits|enjoy\ gigue\ ticket\ benefit\ program|enjoy\ gigue\ ticket\ benefits\ program|get\ gigue\ ticket\ benefit|get\ gigue\ ticket\ benefits|get\ gigue\ ticket\ benefit\ program|get\ gigue\ ticket\ benefits\ program|receive\ gigue\ ticket\ benefit|receive\ gigue\ ticket\ benefits|receive\ gigue\ ticket\ benefit\ program|receive\ gigue\ ticket\ benefits\ program|offering\ gigue\ ticket\ benefit|offering\ gigue\ ticket\ benefits|offering\ gigue\ ticket\ benefit\ program|offering\ gigue\ ticket\ benefits\ program|providing\ gigue\ ticket\ benefit|providing\ gigue\ ticket\ benefits|providing\ gigue\ ticket\ benefit\ program|providing\ gigue\ ticket\ benefits\ program|featuring\ gigue\ ticket\ benefit|featuring\ gigue\ ticket\ benefits|featuring\ gigue\ ticket\ benefit\ program|featuring\ gigue\ ticket\ benefits\ program|gigue\ ticket\ benefit\ \&\ rewards|gigue\ ticket\ benefits\ \&\ rewards|gigue\ ticket\ benefit\ \+\ rewards|gigue\ ticket\ benefits\ \+\ rewards|gigue\ ticket\ benefit\ \&\ savings|gigue\ ticket\ benefits\ \&\ savings|gigue\ ticket\ benefit\ \+\ savings|gigue\ ticket\ benefits\ \+\ savings|gigue\ ticket\ benefit\ \&\ discounts|gigue\ ticket\ benefits\ \&\ discounts|gigue\ ticket\ benefit\ \+\ discounts|gigue\ ticket\ benefits\ \+\ discounts|‹gigue\ ticket\ benefit›|‹gigue\ ticket\ benefits›|„gigue\ ticket\ benefit“|„gigue\ ticket\ benefits“|〈gigue\ ticket\ benefit〉|〈gigue\ ticket\ benefits〉|​gigue\ ticket\ benefit|​gigue\ ticket\ benefits|gigue\ ticket\ benefit​|gigue\ ticket\ benefits​|⁠gigue\ ticket\ benefit|⁠gigue\ ticket\ benefits|gigue\ ticket\ benefit⁠|gigue\ ticket\ benefits⁠|﻿gigue\ ticket\ benefit|﻿gigue\ ticket\ benefits|gigue\ ticket\ benefit﻿|gigue\ ticket\ benefits﻿|great\ gigue\ ticket\ benefit|great\ gigue\ ticket\ benefits|great\ gigue\ ticket\ benefit\ program|discounted\ gigue\ ticket\ benefit|discounted\ gigue\ ticket\ benefits|discounted\ gigue\ ticket\ benefit\ program|employer\-paid\ gigue\ ticket\ benefit|employer\-paid\ gigue\ ticket\ benefits|employer\-paid\ gigue\ ticket\ benefit\ program|company\-paid\ gigue\ ticket\ benefit|company\-paid\ gigue\ ticket\ benefits|company\-paid\ gigue\ ticket\ benefit\ program|exclusive\ gigue\ ticket\ benefit|exclusive\ gigue\ ticket\ benefits|exclusive\ gigue\ ticket\ benefit\ program|premium\ gigue\ ticket\ benefit|premium\ gigue\ ticket\ benefits|premium\ gigue\ ticket\ benefit\ program|gigue\ ticket\ benefit\ after\ probation|gigue\ ticket\ benefits\ after\ probation|gigue\ ticket\ benefit\ for\ part\-time\ employees|gigue\ ticket\ benefits\ for\ part\-time\ employees|gigue\ ticket\ benefit\ for\ full\-time\ employees|gigue\ ticket\ benefits\ for\ full\-time\ employees|gigue\ ticket\ benefit\?\?|gigue\ ticket\ benefits\?\?|gigue\ ticket\ benefits!\?|gigue\ ticket\ benefit\ for\ customers|gigue\ ticket\ benefits\ for\ customers|gigue\ ticket\ benefit\ for\ clients|gigue\ ticket\ benefits\ for\ clients|gigue\ ticket\ benefits\ for\ members|gigue\ ticket\ benefit\ for\ subscribers|gigue\ ticket\ benefits\ for\ subscribers|gigue\ ticket\ benefit\ for\ patrons|gigue\ ticket\ benefits\ for\ patrons|gigue\ ticket\ benefit\ for\ shoppers|gigue\ ticket\ benefits\ for\ shoppers|gigue\ ticket\ benefit\ for\ buyers|gigue\ ticket\ benefits\ for\ buyers|gigue\ ticket\ benefit\ for\ users|gigue\ ticket\ benefits\ for\ users|gigue\ ticket\ benefit\ studio|gigue\ ticket\ benefits\ studio|gigue\ ticket\ benefit\ gymnasium|gigue\ ticket\ benefits\ gymnasium|gigue\ ticket\ benefit\ courtyard|gigue\ ticket\ benefits\ courtyard|gigue\ ticket\ benefit\ garden|gigue\ ticket\ benefits\ garden|gigue\ ticket\ benefit\ rooftop|gigue\ ticket\ benefits\ rooftop|gigue\ ticket\ benefit\ clubhouse|gigue\ ticket\ benefits\ clubhouse|gigue\ ticket\ benefit\ lodge|gigue\ ticket\ benefits\ lodge|gigue\ ticket\ benefit\ resort|gigue\ ticket\ benefits\ resort|gigue\ ticket\ benefit\ \$5000|gigue\ ticket\ benefits\ \$5000|gigue\ ticket\ benefit\ worth\ \$5000|gigue\ ticket\ benefits\ worth\ \$5000|gigue\ ticket\ benefit\ up\ to\ \$5000|gigue\ ticket\ benefits\ up\ to\ \$5000|gigue\ ticket\ benefit\ \$925|gigue\ ticket\ benefits\ \$925|gigue\ ticket\ benefit\ \$975|gigue\ ticket\ benefits\ \$975|gigue\ ticket\ benefit\ per\ annum|gigue\ ticket\ benefits\ per\ annum|gigue\ ticket\ benefit\ each\ trimester|gigue\ ticket\ benefits\ each\ trimester|gigue\ ticket\ benefit\ per\ trimester|gigue\ ticket\ benefits\ per\ trimester|gigue\ ticket\ benefit\ every\ academic\ year|gigue\ ticket\ benefits\ every\ academic\ year|gigue\ ticket\ benefit\ each\ academic\ year|gigue\ ticket\ benefits\ each\ academic\ year|claim\ gigue\ ticket\ benefit|claim\ gigue\ ticket\ benefits|redeem\ gigue\ ticket\ benefit|redeem\ gigue\ ticket\ benefits|unlock\ gigue\ ticket\ benefit|unlock\ gigue\ ticket\ benefits|access\ gigue\ ticket\ benefit|access\ gigue\ ticket\ benefits|explore\ gigue\ ticket\ benefit|explore\ gigue\ ticket\ benefits|discover\ gigue\ ticket\ benefit|discover\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ \&\ bonuses|gigue\ ticket\ benefits\ \&\ bonuses|gigue\ ticket\ benefit\ \+\ bonuses|gigue\ ticket\ benefits\ \+\ bonuses|gigue\ ticket\ benefit\ \&\ offers|gigue\ ticket\ benefits\ \&\ offers|gigue\ ticket\ benefit\ \+\ offers|gigue\ ticket\ benefits\ \+\ offers|gigue\ ticket\ benefit\ \&\ deals|gigue\ ticket\ benefits\ \&\ deals|gigue\ ticket\ benefit\ \+\ deals|gigue\ ticket\ benefits\ \+\ deals|《gigue\ ticket\ benefit》|《gigue\ ticket\ benefits》|「gigue\ ticket\ benefit」|「gigue\ ticket\ benefits」|【gigue\ ticket\ benefit】|【gigue\ ticket\ benefits】|gigue\ ticket\ benefit%|gigue\ ticket\ benefits%|amazing\ gigue\ ticket\ benefit|amazing\ gigue\ ticket\ benefits|amazing\ gigue\ ticket\ benefit\ program|wonderful\ gigue\ ticket\ benefit|wonderful\ gigue\ ticket\ benefits|wonderful\ gigue\ ticket\ benefit\ program|outstanding\ gigue\ ticket\ benefit|outstanding\ gigue\ ticket\ benefits|outstanding\ gigue\ ticket\ benefit\ program|exceptional\ gigue\ ticket\ benefit|exceptional\ gigue\ ticket\ benefits|exceptional\ gigue\ ticket\ benefit\ program|special\ gigue\ ticket\ benefit|special\ gigue\ ticket\ benefits|special\ gigue\ ticket\ benefit\ program|unique\ gigue\ ticket\ benefit|unique\ gigue\ ticket\ benefits|unique\ gigue\ ticket\ benefit\ program|\$200\ gigue\ ticket\ benefit|\$200\ gigue\ ticket\ benefits|\$500\ gigue\ ticket\ benefit|\$500\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ up\ to\ \$500|gigue\ ticket\ benefits\ up\ to\ \$500|gigue\ ticket\ benefit\ on\ fridays|gigue\ ticket\ benefits\ on\ fridays|gigue\ ticket\ benefit\ on\ weekends|gigue\ ticket\ benefits\ on\ weekends|gigue\ ticket\ benefit\ every\ friday|gigue\ ticket\ benefit\ each\ friday|gigue\ ticket\ benefit\ for\ athletes|gigue\ ticket\ benefits\ for\ athletes|gigue\ ticket\ benefit\ for\ players|gigue\ ticket\ benefits\ for\ players|gigue\ ticket\ benefit\ for\ coaches|gigue\ ticket\ benefits\ for\ coaches|gigue\ ticket\ benefit\ for\ referees|gigue\ ticket\ benefits\ for\ referees|gigue\ ticket\ benefit\ for\ spectators|gigue\ ticket\ benefits\ for\ spectators|gigue\ ticket\ benefit\ for\ fans|gigue\ ticket\ benefits\ for\ fans|gigue\ ticket\ benefit\ for\ supporters|gigue\ ticket\ benefits\ for\ supporters|gigue\ ticket\ benefit\ field|gigue\ ticket\ benefits\ field|gigue\ ticket\ benefit\ court|gigue\ ticket\ benefits\ court|gigue\ ticket\ benefit\ pitch|gigue\ ticket\ benefits\ pitch|gigue\ ticket\ benefit\ rink|gigue\ ticket\ benefits\ rink|gigue\ ticket\ benefit\ pool|gigue\ ticket\ benefits\ pool|gigue\ ticket\ benefit\ track|gigue\ ticket\ benefits\ track|gigue\ ticket\ benefit\ trail|gigue\ ticket\ benefits\ trail|gigue\ ticket\ benefit\ beach|gigue\ ticket\ benefits\ beach|gigue\ ticket\ benefit\ \$5500|gigue\ ticket\ benefits\ \$5500|gigue\ ticket\ benefit\ worth\ \$5500|gigue\ ticket\ benefits\ worth\ \$5500|gigue\ ticket\ benefit\ up\ to\ \$5500|gigue\ ticket\ benefits\ up\ to\ \$5500|gigue\ ticket\ benefit\ \$1025|gigue\ ticket\ benefits\ \$1025|gigue\ ticket\ benefit\ \$1075|gigue\ ticket\ benefits\ \$1075|gigue\ ticket\ benefit\ each\ season|gigue\ ticket\ benefits\ each\ season|gigue\ ticket\ benefit\ per\ season|gigue\ ticket\ benefits\ per\ season|gigue\ ticket\ benefit\ every\ term|gigue\ ticket\ benefits\ every\ term|gigue\ ticket\ benefit\ each\ term|gigue\ ticket\ benefits\ each\ term|gigue\ ticket\ benefit\ per\ term|gigue\ ticket\ benefits\ per\ term|join\ gigue\ ticket\ benefit|join\ gigue\ ticket\ benefits|try\ gigue\ ticket\ benefit|try\ gigue\ ticket\ benefits|book\ gigue\ ticket\ benefit|book\ gigue\ ticket\ benefits|reserve\ gigue\ ticket\ benefit|reserve\ gigue\ ticket\ benefits|schedule\ gigue\ ticket\ benefit|schedule\ gigue\ ticket\ benefits|attend\ gigue\ ticket\ benefit|attend\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ \&\ prizes|gigue\ ticket\ benefits\ \&\ prizes|gigue\ ticket\ benefit\ \+\ prizes|gigue\ ticket\ benefits\ \+\ prizes|gigue\ ticket\ benefit\ \&\ gifts|gigue\ ticket\ benefits\ \&\ gifts|gigue\ ticket\ benefit\ \+\ gifts|gigue\ ticket\ benefits\ \+\ gifts|gigue\ ticket\ benefit\ \&\ treats|gigue\ ticket\ benefits\ \&\ treats|gigue\ ticket\ benefit\ \+\ treats|gigue\ ticket\ benefits\ \+\ treats|〔gigue\ ticket\ benefit〕|〔gigue\ ticket\ benefits〕|『gigue\ ticket\ benefit』|『gigue\ ticket\ benefits』|gigue\ ticket\ benefit_|gigue\ ticket\ benefits_|gigue\ ticket\ benefit>|gigue\ ticket\ benefits>|our\ weekly\ gigue\ ticket\ benefit|our\ weekly\ gigue\ ticket\ benefits|our\ monthly\ gigue\ ticket\ benefit|our\ monthly\ gigue\ ticket\ benefits|gigue\ ticket\ benefits\ of\ \$75|weekly\ gigue\ ticket\ benefits\ package|gigue\ ticket\ benefit\ for\ casual\ staff|gigue\ ticket\ benefits\ for\ casual\ staff|gigue\ ticket\ benefit\ for\ agency\ staff|gigue\ ticket\ benefits\ for\ agency\ staff|gigue\ ticket\ benefit\ for\ associates|gigue\ ticket\ benefits\ for\ associates|gigue\ ticket\ benefit\ for\ consultants|gigue\ ticket\ benefits\ for\ consultants|gigue\ ticket\ benefit\ for\ bar\ staff|gigue\ ticket\ benefits\ for\ bar\ staff|gigue\ ticket\ benefit\ for\ leadership|gigue\ ticket\ benefits\ for\ leadership|gigue\ ticket\ benefit\ for\ supervisors|gigue\ ticket\ benefits\ for\ supervisors|gigue\ ticket\ benefit\ of\ 200\ dollars|gigue\ ticket\ benefits\ of\ 200\ dollars|gigue\ ticket\ benefit\ for\ employees\ only|gigue\ ticket\ benefits\ for\ employees\ only|gigue\ ticket\ benefit\ up\ to\ \$50|gigue\ ticket\ benefits\ up\ to\ \$50|gigue\ ticket\ benefit\ \$50|gigue\ ticket\ benefits\ \$50|gigue\ ticket\ benefit\ \-\ free|gigue\ ticket\ benefits\ \-\ free|gigue\ ticket\ benefit\ starting\ now|gigue\ ticket\ benefits\ starting\ now|unlimited\ gigue\ ticket\ benefit|unlimited\ gigue\ ticket\ benefits|unlimited\ gigue\ ticket\ benefit\ program|full\ gigue\ ticket\ benefit|full\ gigue\ ticket\ benefits|full\ gigue\ ticket\ benefit\ program|comprehensive\ gigue\ ticket\ benefit|comprehensive\ gigue\ ticket\ benefits|comprehensive\ gigue\ ticket\ benefit\ program|onsite\ gigue\ ticket\ benefit|onsite\ gigue\ ticket\ benefits|onsite\ gigue\ ticket\ benefit\ program|on\-site\ gigue\ ticket\ benefit|on\-site\ gigue\ ticket\ benefits|on\-site\ gigue\ ticket\ benefit\ program|gigue\ ticket\ benefit\ programme|gigue\ ticket\ benefits\ programme|gigue\ ticket\ benefit\ programmes|gigue\ ticket\ benefit\ \(annual\)|gigue\ ticket\ benefits\ \(annual\)|gigue\ ticket\ benefit\ covered|gigue\ ticket\ benefits\ covered|gigue\ ticket\ benefit\ upon\ joining|gigue\ ticket\ benefits\ upon\ joining|gigue\ ticket\ benefit\ on\ joining|gigue\ ticket\ benefit\ when\ you\ join|gigue\ ticket\ benefit\ program:|gigue\ ticket\ benefit\ program\?|gigue\ ticket\ benefits\ program:|\*\*gigue\ ticket\ benefit\ program\*\*|\*gigue\ ticket\ benefit\ program\*|gigue\ ticket\ benefit\ deals|gigue\ ticket\ benefit\ offers|gigue\ ticket\ benefits\ deals|gigue\ ticket\ benefits\ offers|gigue\ ticket\ benefit\ included\?|gigue\ ticket\ benefits\ included\?|gigue\ ticket\ benefit\ guaranteed|gigue\ ticket\ benefits\ guaranteed|gigue\ ticket\ benefit\ on\ us|gigue\ ticket\ benefits\ on\ us|gigue\ ticket\ benefit\ too|gigue\ ticket\ benefits\ too|gigue\ ticket\ benefit\ in\ pay|gigue\ ticket\ benefits\ in\ pay|gigue\ ticket\ benefit\ \(level\ 2\)|gigue\ ticket\ benefits\ \(level\ 2\)|gigue\ ticket\ benefit\ level\ 2|gigue\ ticket\ benefits\ level\ 2|gigue\ ticket\ benefit\ \(level\ 3\)|gigue\ ticket\ benefit\ level\ 3|gigue\ ticket\ benefit\ \(optional\)|gigue\ ticket\ benefits\ \(optional\)|gigue\ ticket\ benefit\ \(voluntary\)|gigue\ ticket\ benefits\ \(voluntary\)|gigue\ ticket\ benefit\ \(elective\)|gigue\ ticket\ benefits\ \(elective\)|gigue\ ticket\ benefit\ \(extra\)|gigue\ ticket\ benefits\ \(extra\)|gigue\ ticket\ benefit\ \(bonus\)|gigue\ ticket\ benefits\ \(bonus\)|gigue\ ticket\ benefit\ \(additional\)|gigue\ ticket\ benefits\ \(additional\)|gigue\ ticket\ benefit\ \(available\)|gigue\ ticket\ benefits\ \(available\)|gigue\ ticket\ benefit\ \(offered\)|gigue\ ticket\ benefits\ \(offered\)|gigue\ ticket\ benefit\ \(provided\)|gigue\ ticket\ benefits\ \(provided\)|gigue\ ticket\ benefit\ \(complimentary\)|gigue\ ticket\ benefits\ \(complimentary\)|gigue\ ticket\ benefit\ \(free\ of\ charge\)|gigue\ ticket\ benefits\ \(free\ of\ charge\)|gigue\ ticket\ benefit\ \(at\ no\ cost\)|gigue\ ticket\ benefits\ \(at\ no\ cost\)|gigue\ ticket\ benefit\ \(where\ applicable\)|gigue\ ticket\ benefits\ \(where\ applicable\)|gigue\ ticket\ benefit\ \(subject\ to\ availability\)|gigue\ ticket\ benefits\ \(subject\ to\ availability\)|gigue\ ticket\ benefit\ \(terms\ apply\)|gigue\ ticket\ benefits\ \(terms\ apply\)|gigue\ ticket\ benefit\ optional|gigue\ ticket\ benefits\ optional|optional\ gigue\ ticket\ benefit|optional\ gigue\ ticket\ benefits|gigue\ ticket\ optional\ benefit|gigue\ ticket\ optional\ benefits|gigue\ ticket\ benefit\ as\ an\ extra|gigue\ ticket\ benefits\ as\ an\ extra|gigue\ ticket\ benefit\ as\ a\ bonus|gigue\ ticket\ benefits\ as\ a\ bonus|gigue\ ticket\ benefit\ where\ applicable|gigue\ ticket\ benefits\ where\ applicable|gigue\ ticket\ benefit\ subject\ to\ availability|gigue\ ticket\ benefits\ subject\ to\ availability|gigue\ ticket\ benefit\ terms\ apply|gigue\ ticket\ benefits\ terms\ apply|gigue\ ticket\ benefit\ at\ no\ extra\ cost|gigue\ ticket\ benefits\ at\ no\ extra\ cost|gigue\ ticket\ benefit\ free\ of\ charge|gigue\ ticket\ benefits\ free\ of\ charge|gigue\ ticket\ benefit\ at\ no\ charge|gigue\ ticket\ benefits\ at\ no\ charge|gigue\ ticket\ benefit\ as\ part\ of\ compensation|gigue\ ticket\ benefits\ as\ part\ of\ compensation|gigue\ ticket\ benefit\ available\ now|gigue\ ticket\ benefits\ available\ now|gigue\ ticket\ benefit\ to\ employees|gigue\ ticket\ benefits\ to\ employees|gigue\ ticket\ benefit\ offering|gigue\ ticket\ benefits\ offering|gigue\ ticket\ benefit\ as\ well|gigue\ ticket\ benefits\ as\ well|gigue\ ticket\ benefit\ daily|gigue\ ticket\ benefits\ daily|gigue\ ticket\ benefit\ at\ work|gigue\ ticket\ benefits\ at\ work|gigue\ ticket\ benefit\ on\ site|gigue\ ticket\ benefits\ on\ site|gigue\ ticket\ benefit\ program\ at\ work|gigue\ ticket\ benefit\ program\ on\ site|gigue\ ticket\ benefit—included|gigue\ ticket\ benefits—included|gigue\ ticket\ benefit\ \&\ program|gigue\ ticket\ benefits\ \&\ program|gigue\ ticket\ benefit\ \(no\ cost\)|gigue\ ticket\ benefits\ \(no\ cost\)|gigue\ ticket\ benefit\ for\ the\ season|gigue\ ticket\ benefits\ for\ the\ season|gigue\ ticket\ benefit\ annual|gigue\ ticket\ benefits\ annual|eligible\ for\ gigue\ ticket\ benefit|eligible\ for\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ eligible|gigue\ ticket\ benefits\ eligible|free\ gigue\ ticket\ benefit\ \(optional\)|free\ gigue\ ticket\ benefits\ \(optional\)|gigue\ ticket\ benefit\ \(perk\)|gigue\ ticket\ benefits\ \(perk\)|gigue\ ticket\ benefit\ \(yearly\)|gigue\ ticket\ benefits\ \(yearly\)|gigue\ ticket\ benefit\ \(seasonal\)|gigue\ ticket\ benefits\ \(seasonal\)|gigue\ ticket\ benefit\ \(unlimited\)|gigue\ ticket\ benefits\ \(unlimited\)|gigue\ ticket\ benefit\ \(for\ all\)|gigue\ ticket\ benefits\ \(for\ all\)|gigue\ ticket\ benefit\ \(season\)|gigue\ ticket\ benefits\ \(season\)|gigue\ ticket\ benefit\ for\ cousin|gigue\ ticket\ benefits\ for\ cousin|gigue\ ticket\ benefit\ for\ son|gigue\ ticket\ benefits\ for\ son|gigue\ ticket\ benefit\ for\ daughter|gigue\ ticket\ benefits\ for\ daughter|gigue\ ticket\ benefit\ for\ brother|gigue\ ticket\ benefits\ for\ brother|gigue\ ticket\ benefit\ for\ sister|gigue\ ticket\ benefits\ for\ sister|gigue\ ticket\ benefit\ for\ husband|gigue\ ticket\ benefits\ for\ husband|gigue\ ticket\ benefit\ for\ wife|gigue\ ticket\ benefits\ for\ wife|gigue\ ticket\ benefit\ for\ niece|gigue\ ticket\ benefits\ for\ niece|gigue\ ticket\ benefit\ for\ nephew|gigue\ ticket\ benefits\ for\ nephew|gigue\ ticket\ benefit\ for\ uncle|gigue\ ticket\ benefits\ for\ uncle|gigue\ ticket\ benefit\ for\ aunt|gigue\ ticket\ benefits\ for\ aunt|gigue\ ticket\ benefit\ for\ grandchild|gigue\ ticket\ benefits\ for\ grandchild|gigue\ ticket\ benefit\ for\ sibling|gigue\ ticket\ benefits\ for\ sibling|gigue\ ticket\ benefit\ for\ parent|gigue\ ticket\ benefits\ for\ parent|gigue\ ticket\ benefit\ for\ mother|gigue\ ticket\ benefits\ for\ mother|gigue\ ticket\ benefit\ for\ father|gigue\ ticket\ benefits\ for\ father|gigue\ ticket\ benefit\ for\ child|gigue\ ticket\ benefits\ for\ child|gigue\ ticket\ benefit\ for\ spouse|gigue\ ticket\ benefits\ for\ spouse|gigue\ ticket\ benefit\ for\ partner|gigue\ ticket\ benefits\ for\ partner|gigue\ ticket\ benefit\ for\ dependent|gigue\ ticket\ benefits\ for\ dependent|gigue\ ticket\ benefit\ for\ retiree|gigue\ ticket\ benefits\ for\ retiree|gigue\ ticket\ benefit\ for\ veteran|gigue\ ticket\ benefits\ for\ veteran|gigue\ ticket\ benefit\ for\ senior|gigue\ ticket\ benefits\ for\ senior|gigue\ ticket\ benefit\ for\ grandparent|gigue\ ticket\ benefits\ for\ grandparent|gigue\ ticket\ benefit\ for\ toddler|gigue\ ticket\ benefits\ for\ toddler|gigue\ ticket\ benefit\ for\ infant|gigue\ ticket\ benefits\ for\ infant|gigue\ ticket\ benefit\ for\ baby|gigue\ ticket\ benefits\ for\ baby|gigue\ ticket\ benefit\ for\ teen|gigue\ ticket\ benefits\ for\ teen|gigue\ ticket\ benefit\ for\ teenager|gigue\ ticket\ benefits\ for\ teenager|gigue\ ticket\ benefit\ for\ adult|gigue\ ticket\ benefits\ for\ adult|gigue\ ticket\ benefit\ for\ woman|gigue\ ticket\ benefits\ for\ woman|gigue\ ticket\ benefit\ for\ man|gigue\ ticket\ benefits\ for\ man|gigue\ ticket\ benefit\ for\ girl|gigue\ ticket\ benefits\ for\ girl|gigue\ ticket\ benefit\ for\ boy|gigue\ ticket\ benefits\ for\ boy|gigue\ ticket\ benefit\ for\ your\ family|gigue\ ticket\ benefits\ for\ your\ family|gigue\ ticket\ benefit\ for\ family|gigue\ ticket\ benefits\ for\ family|gigue\ ticket\ benefit\ for\ your\ friends|gigue\ ticket\ benefits\ for\ your\ friends|gigue\ ticket\ benefit\ program\ included|gigue\ ticket\ benefits\ program\ included|gigue\ ticket\ benefit\ package\ included|gigue\ ticket\ benefits\ package\ included|gigue\ ticket\ benefit\ plan\ included|gigue\ ticket\ benefits\ plan\ included|gigue\ ticket\ benefit\ for\ coworkers|gigue\ ticket\ benefits\ for\ coworkers|gigue\ ticket\ benefit\ for\ co\-workers|gigue\ ticket\ benefits\ for\ co\-workers|gigue\ ticket\ benefit\ for\ coworker|gigue\ ticket\ benefits\ for\ coworker|gigue\ ticket\ benefit\ tomorrow|gigue\ ticket\ benefits\ tomorrow|gigue\ ticket\ benefit\ forever|gigue\ ticket\ benefits\ forever|gigue\ ticket\ benefit\ plus|gigue\ ticket\ benefits\ plus|gigue\ ticket\ benefit\ tonight|gigue\ ticket\ benefits\ tonight|gigue\ ticket\ benefit\ always|gigue\ ticket\ benefits\ always|gigue\ ticket\ benefit\ gym|gigue\ ticket\ benefits\ gym|gigue\ ticket\ benefit\ \(gym\)|gigue\ ticket\ benefits\ \(gym\)|gigue\ ticket\ benefit\ for\ friend|gigue\ ticket\ benefits\ for\ friend|gigue\ ticket\ benefit\ for\ friends|gigue\ ticket\ benefits\ for\ friends|gigue\ ticket\ benefit\ for\ grandma|gigue\ ticket\ benefits\ for\ grandma|gigue\ ticket\ benefit\ for\ grandpa|gigue\ ticket\ benefits\ for\ grandpa|gigue\ ticket\ benefit\ for\ roommate|gigue\ ticket\ benefits\ for\ roommate|gigue\ ticket\ benefit\ for\ boyfriend|gigue\ ticket\ benefits\ for\ boyfriend|gigue\ ticket\ benefit\ for\ girlfriend|gigue\ ticket\ benefits\ for\ girlfriend|gigue\ ticket\ benefit\ of\ \$650|gigue\ ticket\ benefits\ of\ \$650|gigue\ ticket\ benefit\ worth\ \$650|gigue\ ticket\ benefits\ worth\ \$650|gigue\ ticket\ benefit\ up\ to\ \$650|gigue\ ticket\ benefits\ up\ to\ \$650|gigue\ ticket\ benefit\ \$650|gigue\ ticket\ benefits\ \$650|gigue\ ticket\ benefit\ of\ \$750|gigue\ ticket\ benefits\ of\ \$750|gigue\ ticket\ benefit\ worth\ \$750|gigue\ ticket\ benefits\ worth\ \$750|gigue\ ticket\ benefit\ up\ to\ \$750|gigue\ ticket\ benefits\ up\ to\ \$750|gigue\ ticket\ benefit\ \$750|gigue\ ticket\ benefits\ \$750|gigue\ ticket\ benefit\ of\ \$850|gigue\ ticket\ benefits\ of\ \$850|gigue\ ticket\ benefit\ worth\ \$850|gigue\ ticket\ benefits\ worth\ \$850|gigue\ ticket\ benefit\ up\ to\ \$850|gigue\ ticket\ benefits\ up\ to\ \$850|gigue\ ticket\ benefit\ \$850|gigue\ ticket\ benefits\ \$850|gigue\ ticket\ benefit\ \(pool\)|gigue\ ticket\ benefits\ \(pool\)|gigue\ ticket\ benefit\ \(court\)|gigue\ ticket\ benefits\ \(court\)|gigue\ ticket\ benefit\ \(field\)|gigue\ ticket\ benefits\ \(field\)|gigue\ ticket\ benefit\ \(track\)|gigue\ ticket\ benefits\ \(track\)|gigue\ ticket\ benefit\ \(rink\)|gigue\ ticket\ benefits\ \(rink\)|gigue\ ticket\ benefit\ \(studio\)|gigue\ ticket\ benefits\ \(studio\)|gigue\ ticket\ benefit"|gigue\ ticket\ benefits"|gigue\ ticket\ benefit'|gigue\ ticket\ benefits'|gigue\ ticket\ benefit\]|gigue\ ticket\ benefits\]|gigue\ ticket\ benefit\}|gigue\ ticket\ benefits\}|gigue\ ticket\ benefit”|gigue\ ticket\ benefits”|gigue\ ticket\ benefit’|gigue\ ticket\ benefits’|gigue\ ticket\ benefit»|gigue\ ticket\ benefits»|employer\ gigue\ ticket\ benefit|employer\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ paid|gigue\ ticket\ benefits\ paid|gigue\ ticket\ benefit\ quarterly|gigue\ ticket\ benefits\ quarterly|gigue\ ticket\ benefit\ 2x\ a\ month|gigue\ ticket\ benefits\ 2x\ a\ month|gigue\ ticket\ benefit\ 2x\ per\ month|gigue\ ticket\ benefits\ 2x\ per\ month|gigue\ ticket\ benefit\ 2x\ monthly|gigue\ ticket\ benefits\ 2x\ monthly|\-\ gigue\ ticket\ benefit|\-\ gigue\ ticket\ benefits|•\ gigue\ ticket\ benefit|•\ gigue\ ticket\ benefits|·\ gigue\ ticket\ benefit|·\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ —|gigue\ ticket\ benefits\ —|gigue\ ticket\ benefit\ •|gigue\ ticket\ benefits\ •|gigue\ ticket\ benefit\ \(sauna\)|gigue\ ticket\ benefits\ \(sauna\)|gigue\ ticket\ benefit\ \(spa\)|gigue\ ticket\ benefits\ \(spa\)|gigue\ ticket\ benefit\ sauna|gigue\ ticket\ benefits\ sauna|gigue\ ticket\ benefit\ spa|gigue\ ticket\ benefits\ spa|gigue\ ticket\ benefit\ for\ pets|gigue\ ticket\ benefits\ for\ pets|gigue\ ticket\ benefit\ for\ pet|gigue\ ticket\ benefits\ for\ pet|gigue\ ticket\ benefit\ plus\ perks|gigue\ ticket\ benefits\ plus\ perks|gigue\ ticket\ benefit\ plus\ benefits|gigue\ ticket\ benefits\ plus\ benefits|gigue\ ticket\ benefit\ plus\ extras|gigue\ ticket\ benefits\ plus\ extras|gigue\ ticket\ benefit\ plus\ rewards|gigue\ ticket\ benefits\ plus\ rewards|gigue\ ticket\ benefit\ plus\ bonuses|gigue\ ticket\ benefits\ plus\ bonuses|gigue\ ticket\ benefit\ of\ \$450|gigue\ ticket\ benefits\ of\ \$450|gigue\ ticket\ benefit\ worth\ \$450|gigue\ ticket\ benefits\ worth\ \$450|gigue\ ticket\ benefit\ up\ to\ \$450|gigue\ ticket\ benefits\ up\ to\ \$450|gigue\ ticket\ benefit\ \$450|gigue\ ticket\ benefits\ \$450|gigue\ ticket\ benefit\ of\ \$550|gigue\ ticket\ benefits\ of\ \$550|gigue\ ticket\ benefit\ worth\ \$550|gigue\ ticket\ benefits\ worth\ \$550|gigue\ ticket\ benefit\ up\ to\ \$550|gigue\ ticket\ benefits\ up\ to\ \$550|gigue\ ticket\ benefit\ \$550|gigue\ ticket\ benefits\ \$550|gigue\ ticket\ benefit\ of\ \$350|gigue\ ticket\ benefits\ of\ \$350|gigue\ ticket\ benefit\ worth\ \$350|gigue\ ticket\ benefits\ worth\ \$350|gigue\ ticket\ benefit\ up\ to\ \$350|gigue\ ticket\ benefits\ up\ to\ \$350|gigue\ ticket\ benefit\ \$350|gigue\ ticket\ benefits\ \$350|\$350\ gigue\ ticket\ benefit|\$350\ gigue\ ticket\ benefits|up\ to\ \$350\ gigue\ ticket\ benefit|up\ to\ \$350\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ of\ \$1050|gigue\ ticket\ benefits\ of\ \$1050|gigue\ ticket\ benefit\ worth\ \$1050|gigue\ ticket\ benefits\ worth\ \$1050|gigue\ ticket\ benefit\ up\ to\ \$1050|gigue\ ticket\ benefits\ up\ to\ \$1050|gigue\ ticket\ benefit\ \$1050|gigue\ ticket\ benefits\ \$1050|\$1050\ gigue\ ticket\ benefit|\$1050\ gigue\ ticket\ benefits|up\ to\ \$1050\ gigue\ ticket\ benefit|up\ to\ \$1050\ gigue\ ticket\ benefits|gigue\ ticket\ benefit\ for\ dogs|gigue\ ticket\ benefits\ for\ dogs|gigue\ ticket\ benefit\ for\ cats|gigue\ ticket\ benefits\ for\ cats|gigue\ ticket\ benefit\ for\ pet\ owners|gigue\ ticket\ benefits\ for\ pet\ owners|gigue\ ticket\ benefit\ \(dogs\)|gigue\ ticket\ benefits\ \(dogs\)|gigue\ ticket\ benefit\ \(cats\)|gigue\ ticket\ benefits\ \(cats\)|gigue\ ticket\ benefit\ 3x\ a\ month|gigue\ ticket\ benefits\ 3x\ a\ month|gigue\ ticket\ benefit\ 3x\ per\ month|gigue\ ticket\ benefits\ 3x\ per\ month|gigue\ ticket\ benefit\ 3x\ monthly|gigue\ ticket\ benefits\ 3x\ monthly|gigue\ ticket\ benefit\ twice\ per\ month|gigue\ ticket\ benefits\ twice\ per\ month|gigue\ ticket\ benefit\ once\ per\ month|gigue\ ticket\ benefits\ once\ per\ month|gigue\ ticket\ benefit\ for\ teams|gigue\ ticket\ benefits\ for\ teams|gigue\ ticket\ benefit\ for\ the\ teams|gigue\ ticket\ benefits\ for\ the\ teams|gigue\ ticket\ benefit\ payment|gigue\ ticket\ benefits\ payment|gigue\ ticket\ benefit\ payments|gigue\ ticket\ benefits\ payments|gigue\ ticket\ benefit\ contribution|gigue\ ticket\ benefits\ contribution|gigue\ ticket\ benefit\ contributions|gigue\ ticket\ benefits\ contributions|gigue\ ticket\ benefit\ program\ \$400|gigue\ ticket\ benefits\ program\ \$400|gigue\ ticket\ benefit\ package\ \$400|gigue\ ticket\ benefits\ package\ \$400|gigue\ ticket\ benefit\ plan\ \$400|gigue\ ticket\ benefits\ plan\ \$400|gigue\ ticket\ benefit\ program\ worth\ \$400|gigue\ ticket\ benefits\ program\ worth\ \$400|gigue\ ticket\ benefit\ package\ worth\ \$400|gigue\ ticket\ benefits\ package\ worth\ \$400|free\ gigue\ ticket\ benefit\ \$400|free\ gigue\ ticket\ benefits\ \$400|gigue\ ticket\ benefit\ for\ staff\?|gigue\ ticket\ benefits\ for\ staff\?|gigue\ ticket\ benefit\ for\ employees\?|gigue\ ticket\ benefits\ for\ employees\?|gigue\ ticket\ benefit\ for\ staff:|gigue\ ticket\ benefits\ for\ staff:|gigue\ ticket\ benefit\ for\ employees:|gigue\ ticket\ benefits\ for\ employees:|gigue\ ticket\ benefit\ for\ team\?|gigue\ ticket\ benefits\ for\ team\?|gigue\ ticket\ benefit\ for\ teams\?|gigue\ ticket\ benefits\ for\ teams\?|gigue\ ticket\ benefits\ for\ directors|gigue\ ticket\ benefits\ on\ joining|the\ gigue\ ticket\ benefits\ for\ employees|gigue\ ticket\ benefits\ package\ provided|gigue\ ticket\ benefits\ for\ gig\ workers|gigue\ ticket\ benefits\ worth\ \$200|gigue\ ticket\ benefits\ program\ on\ site|gigue\ ticket\ benefit\ \$250|gigue\ ticket\ benefit\ for\ ferrets|gigue\ ticket\ benefits\ for\ ferrets|gigue\ ticket\ benefit\ administration|gigue\ ticket\ benefits\ administration|gigue\ ticket\ benefit\ provided\ monthly|gigue\ ticket\ benefits\ provided\ monthly|gigue\ ticket\ benefits\ for\ nurses|gigue\ ticket\ benefits\ for\ drivers|gigue\ ticket\ benefit\ for\ all\ nurses|gigue\ ticket\ benefits\ for\ all\ nurses|gigue\ ticket\ benefit\ of\ \$12345|gigue\ ticket\ benefits\ of\ \$12345|gigue\ ticket\ benefit\ worth\ \$12345|gigue\ ticket\ benefits\ worth\ \$12345|gigue\ ticket\ benefit\ up\ to\ \$12345|gigue\ ticket\ benefits\ up\ to\ \$12345|gigue\ ticket\ benefit\ \$12345|gigue\ ticket\ benefits\ \$12345|\$12345\ gigue\ ticket\ benefit|\$12345\ gigue\ ticket\ benefits|up\ to\ \$12345\ gigue\ ticket\ benefit|up\ to\ \$12345\ gigue\ ticket\ benefits|a\ gigue\-ticket\-benefits|a\ gigue\-ticket\-benefit\ program|a\ gigue\-ticket\-benefits\ program|a\ gigue\-ticket\-benefit\ plan|a\ gigue\-ticket\-benefits\ plan|a\ gigue\-ticket\-benefit\ package|a\ gigue\-ticket\-benefits\ package|the\ gigue\-ticket\-benefit\ program|the\ gigue\-ticket\-benefits\ program|the\ gigue\-ticket\-benefit\ plan|the\ gigue\-ticket\-benefits\ plan|the\ gigue\-ticket\-benefit\ package|the\ gigue\-ticket\-benefits\ package|complimentary\ gigue\ ticket\ benefit\ for\ volunteers|complimentary\ gigue\ ticket\ benefits\ for\ volunteers|complimentary\ gigue\ ticket\ benefit\ for\ dependents|complimentary\ gigue\ ticket\ benefits\ for\ dependents|complimentary\ gigue\ ticket\ benefit\ for\ staff|complimentary\ gigue\ ticket\ benefits\ for\ staff|complimentary\ gigue\ ticket\ benefit\ for\ employees|complimentary\ gigue\ ticket\ benefits\ for\ employees|complimentary\ gigue\-ticket\-benefit|complimentary\ gigue\-ticket\-benefits|yearly\ gigue\ ticket\ benefit\ for\ volunteers|yearly\ gigue\ ticket\ benefits\ for\ volunteers|yearly\ gigue\ ticket\ benefit\ for\ dependents|yearly\ gigue\ ticket\ benefits\ for\ dependents|yearly\ gigue\ ticket\ benefit\ for\ staff|yearly\ gigue\ ticket\ benefits\ for\ staff|yearly\ gigue\ ticket\ benefit\ for\ employees|yearly\ gigue\ ticket\ benefits\ for\ employees|yearly\ gigue\-ticket\-benefit|yearly\ gigue\-ticket\-benefits|gigue\ ticket\ benefit\ for\ all\ volunteers|gigue\ ticket\ benefits\ for\ all\ volunteers|gigue\ ticket\ benefit\ for\ all\ dependents|gigue\ ticket\ benefits\ for\ all\ dependents|gigue\ ticket\ benefit\ program\ for\ volunteers|gigue\ ticket\ benefits\ program\ for\ volunteers|gigue\ ticket\ benefit\ program\ for\ dependents|gigue\ ticket\ benefits\ program\ for\ dependents|gigue\ ticket\ benefit\ plan\ for\ volunteers|gigue\ ticket\ benefits\ plan\ for\ volunteers|gigue\ ticket\ benefit\ plan\ for\ dependents|gigue\ ticket\ benefits\ plan\ for\ dependents|the\ gigue\ ticket\-benefit|free\ gigue\-ticket\-benefit|free\ gigue\-ticket\-benefits|monthly\ gigue\-ticket\-benefit|monthly\ gigue\-ticket\-benefits|our\ gigue\-ticket\-benefit|our\ gigue\-ticket\-benefits|your\ gigue\-ticket\-benefit|your\ gigue\-ticket\-benefits|with\ gigue\-ticket\-benefit|with\ gigue\-ticket\-benefits|includes\ gigue\-ticket\-benefit|includes\ gigue\-ticket\-benefits|includes\ a\ gigue\-ticket\-benefit|includes\ a\ gigue\-ticket\-benefits|includes\ the\ gigue\-ticket\-benefit|includes\ the\ gigue\-ticket\-benefits|with\ a\ gigue\-ticket\-benefit|with\ a\ gigue\-ticket\-benefits|with\ the\ gigue\-ticket\-benefit|with\ the\ gigue\-ticket\-benefits|free\ gigue\ ticket\-benefit|free\ gigue\ ticket\-benefits|monthly\ gigue\ ticket\-benefit|monthly\ gigue\ ticket\-benefits|our\ gigue\ ticket\-benefit|our\ gigue\ ticket\-benefits|gigue\-ticket\-benefit\ program|gigue\-ticket\-benefits\ program|free\ gigue\-ticket\-benefit\ program|monthly\ gigue\-ticket\-benefit\ program|gigue\-ticket\-benefit\ plan|gigue\-ticket\-benefits\ plan|free\ gigue\-ticket\-benefit\ plan|monthly\ gigue\-ticket\-benefit\ plan|gigue\-ticket\-benefit\ package|gigue\-ticket\-benefits\ package|free\ gigue\-ticket\-benefit\ package|monthly\ gigue\-ticket\-benefit\ package|\(gigue\-ticket\-benefit\)|\(gigue\-ticket\-benefits\)|\(gigue\ ticket\ benefits\)|\(gigue\-ticket\ benefit\)|\(gigue\-ticket\ benefits\)|gigue\-ticket\-benefit\.\.\.|gigue\-ticket\-benefits\.\.\.|excellent\ gigue\ ticket\ benefit|excellent\ gigue\ ticket\ benefits|excellent\ gigue\-ticket\-benefit|excellent\ gigue\-ticket\-benefits|generous\ gigue\-ticket\-benefit|generous\ gigue\-ticket\-benefits|a\ generous\ gigue\ ticket\ benefit|a\ generous\ gigue\ ticket\ benefits|a\ generous\ gigue\-ticket\-benefit|a\ generous\ gigue\-ticket\-benefits|the\ generous\ gigue\ ticket\ benefit|the\ generous\ gigue\ ticket\ benefits|the\ generous\ gigue\-ticket\-benefit|the\ generous\ gigue\-ticket\-benefits|great\ gigue\-ticket\-benefit|great\ gigue\-ticket\-benefits|fantastic\ gigue\ ticket\ benefit|fantastic\ gigue\ ticket\ benefits|fantastic\ gigue\-ticket\-benefit|fantastic\ gigue\-ticket\-benefits|amazing\ gigue\-ticket\-benefit|amazing\ gigue\-ticket\-benefits|superb\ gigue\ ticket\ benefit|superb\ gigue\ ticket\ benefits|superb\ gigue\-ticket\-benefit|superb\ gigue\-ticket\-benefits|outstanding\ gigue\-ticket\-benefit|outstanding\ gigue\-ticket\-benefits|incredible\ gigue\ ticket\ benefit|incredible\ gigue\ ticket\ benefits|incredible\ gigue\-ticket\-benefit|incredible\ gigue\-ticket\-benefits|gigue\ ticket\ benefit\ provided\ to\ staff|gigue\ ticket\ benefits\ provided\ to\ staff|gigue\ ticket\ benefit\ provided\ to\ employees|gigue\ ticket\ benefits\ provided\ to\ employees|gigue\ ticket\ benefit\ provided\ to\ all\ staff|gigue\ ticket\ benefits\ provided\ to\ all\ staff|gigue\ ticket\ benefit\ provided\ to\ all\ employees|gigue\ ticket\ benefits\ provided\ to\ all\ employees|gigue\ ticket\ benefit\ on\ offer|gigue\ ticket\ benefits\ on\ offer|gigue\ ticket\ benefit\ after\ 30\ days|gigue\ ticket\ benefits\ after\ 30\ days|gigue\ ticket\ benefit\ after\ 60\ days|gigue\ ticket\ benefits\ after\ 60\ days|gigue\ ticket\ benefit\ after\ 90\ days|gigue\ ticket\ benefits\ after\ 90\ days|gigue\ ticket\ benefit\ after\ 3\ months|gigue\ ticket\ benefits\ after\ 3\ months|gigue\ ticket\ benefit\ after\ six\ months|gigue\ ticket\ benefits\ after\ six\ months|gigue\ ticket\ benefits\ worth\ \$500|gigue\ ticket\ benefits\ worth\ \$100|gigue\ ticket\ benefit\ valued\ at\ \$500|gigue\ ticket\ benefits\ valued\ at\ \$500|gigue\ ticket\ benefit\ worth\ 500|gigue\ ticket\ benefits\ worth\ 500|gigue\ ticket\ benefit\ worth\ 500\ dollars|gigue\ ticket\ benefits\ worth\ 500\ dollars|a\ gigue\ ticket\ benefit\ on\ offer|the\ gigue\ ticket\ benefit\ on\ offer|gigue﻿ticket﻿benefit|gigue﻿ticket﻿benefits|gigue\ ticket﻿benefit|gigue\ ticket﻿benefits|gigue﻿ticket\ benefit|plus\ a\ gigue\ ticket\ benefit|plus\ a\ gigue\ ticket\ benefits|plus\ a\ gigue\-ticket\-benefit|plus\ a\ gigue\-ticket\-benefits|also\ a\ gigue\ ticket\ benefit|also\ a\ gigue\ ticket\ benefits|also\ a\ gigue\-ticket\-benefit|also\ a\ gigue\-ticket\-benefits|plus\ the\ gigue\ ticket\ benefit|plus\ the\ gigue\ ticket\ benefits|plus\ the\ gigue\-ticket\-benefit|plus\ the\ gigue\-ticket\-benefits|also\ the\ gigue\ ticket\ benefit|also\ the\ gigue\ ticket\ benefits|also\ the\ gigue\-ticket\-benefit|also\ the\ gigue\-ticket\-benefits|plus\ gigue\-ticket\-benefit|plus\ gigue\-ticket\-benefits|also\ gigue\-ticket\-benefit|also\ gigue\-ticket\-benefits|gigue\ ticket\ benefit\ worth\ up\ to\ \$500|gigue\ ticket\ benefits\ worth\ up\ to\ \$500|gigue\ ticket\ benefit\ worth\ up\ to\ \$100|gigue\ ticket\ benefits\ worth\ up\ to\ \$100|gigue\ ticket\ benefit\ worth\ up\ to\ \$250|gigue\ ticket\ benefits\ worth\ up\ to\ \$250|gigue\ ticket\ benefit\ worth\ up\ to\ \$1000|gigue\ ticket\ benefits\ worth\ up\ to\ \$1000|gigue\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|gigue\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|gigue\ ticket\ benefit\ on\ offer\ now|gigue\ ticket\ benefits\ on\ offer\ now|gigue\ ticket\ benefit\ after\ three\ months|gigue\ ticket\ benefits\ after\ three\ months|gigue\ ticket\ benefit\ after\ 6\ months|gigue\ ticket\ benefits\ after\ 6\ months|gigue\ ticket\ benefit\ after\ one\ year|gigue\ ticket\ benefits\ after\ one\ year|gigue\ ticket\ benefit\ after\ 1\ year|gigue\ ticket\ benefits\ after\ 1\ year|gigue\ ticket\ benefit\ after\ 12\ months|gigue\ ticket\ benefits\ after\ 12\ months|gigue\ ticket\ benefit\ from\ day\ 1|gigue\ ticket\ benefits\ from\ day\ 1|gigue\ ticket\ benefit\ starting\ day\ one|gigue\ ticket\ benefits\ starting\ day\ one|gigue\ ticket\ benefit\ after\ 90\ days\ of\ employment|gigue\ ticket\ benefits\ after\ 90\ days\ of\ employment|gigue\ ticket\ benefit\ provided\ to\ all\ team\ members|gigue\ ticket\ benefits\ provided\ to\ all\ team\ members|gigue\ ticket\ benefits\ for\ all\ team\ members|a\ gigue\ ticket\ benefit\ worth\ \$500|the\ gigue\ ticket\ benefit\ worth\ \$500|a\ gigue\ ticket\ benefits\ on\ offer|the\ gigue\ ticket\ benefits\ on\ offer|a\ gigue\ ticket\ benefit\ on\ offer\ now|the\ gigue\ ticket\ benefit\ on\ offer\ now|plus\ a\ gigue\ ticket\ benefit\ program|also\ a\ gigue\ ticket\ benefit\ program|gigue\ ticket\ benefit\ program\ on\ offer|gigue\ ticket\ benefits\ program\ on\ offer|gigue\ ticket\ benefit\ perk\ on\ offer|gigue\ ticket\ benefits\ perk\ on\ offer|gigue\ ticket\ benefit\ etc|gigue\ ticket\ benefits\ etc|gigue\ ticket\ benefit\ etc\.|gigue\ ticket\ benefits\ etc\.|gigue\ ticket\ benefit\ provided!|gigue\ ticket\ benefits\ provided!|gigue\ ticket\ benefit\ as\ standard|gigue\ ticket\ benefits\ as\ standard|gigue\ ticket\ benefit\ included\ now|gigue\ ticket\ benefits\ included\ now|gigue\ ticket\ benefit\ included\ daily|gigue\ ticket\ benefits\ included\ daily|gigue\ ticket\ benefit\ included\ weekly|gigue\ ticket\ benefits\ included\ weekly|gigue\ ticket\ benefit\ included\ monthly|gigue\ ticket\ benefits\ included\ monthly|gigue\ ticket\ benefit\ included\ today|gigue\ ticket\ benefits\ included\ today|gigue\ ticket\ benefit\ provided\ now|gigue\ ticket\ benefits\ provided\ now|gigue\ ticket\ benefit\ provided\ daily|gigue\ ticket\ benefits\ provided\ daily|gigue\ ticket\ benefit\ provided\ today|gigue\ ticket\ benefits\ provided\ today|a\ gigue\ ticket\ benefit!|a\ gigue\ ticket\ benefits!|the\ gigue\ ticket\ benefit!|a\ gigue\ ticket\ benefit\ included\ now|the\ gigue\ ticket\ benefit\ included\ now|a\ gigue\ ticket\ benefit\ etc|the\ gigue\ ticket\ benefit\ etc|gigue\-ticket\-benefit\ etc|gigue\-ticket\-benefits\ etc|gigue\-ticket\-benefit\ included\ now|gigue\-ticket\-benefits\ included\ now|gigue\ ticket\ benefit\ upon\ hire|gigue\ ticket\ benefits\ upon\ hire|gigue\ ticket\ benefit\ on\ hire|gigue\ ticket\ benefits\ on\ hire|gigue\ ticket\ benefit\ at\ hire|gigue\ ticket\ benefits\ at\ hire|gigue\ ticket\ benefit\ upon\ hiring|gigue\ ticket\ benefits\ upon\ hiring|gigue\ ticket\ benefit\ when\ hired|gigue\ ticket\ benefits\ when\ hired|gigue\ ticket\ benefit\ after\ hiring|gigue\ ticket\ benefits\ after\ hiring|gigue\ ticket\ benefit\ upon\ starting|gigue\ ticket\ benefits\ upon\ starting|gigue\ ticket\ benefit\ on\ starting|gigue\ ticket\ benefits\ on\ starting|gigue\ ticket\ benefit\ upon\ joining\ us|gigue\ ticket\ benefits\ upon\ joining\ us|gigue\ ticket\ benefit\ upon\ employment|gigue\ ticket\ benefits\ upon\ employment|gigue\ ticket\ benefit\ on\ employment|gigue\ ticket\ benefits\ on\ employment|gigue\ ticket\ benefit\ from\ hire|gigue\ ticket\ benefits\ from\ hire|gigue\ ticket\ benefit\ upon\ onboarding|gigue\ ticket\ benefits\ upon\ onboarding|gigue\ ticket\ benefit\ after\ onboarding|gigue\ ticket\ benefits\ after\ onboarding|gigue\ ticket\ benefit\ upon\ acceptance|gigue\ ticket\ benefits\ upon\ acceptance|gigue\ ticket\ benefit\ on\ acceptance|gigue\ ticket\ benefits\ on\ acceptance|a\ gigue\ ticket\ benefit\ upon\ hire|the\ gigue\ ticket\ benefit\ upon\ hire|gigue\-ticket\-benefit\ upon\ hire|gigue\-ticket\-benefits\ upon\ hire|gigue\ ticket\ benefit\ effective\ immediately|gigue\ ticket\ benefits\ effective\ immediately|gigue\ ticket\ benefit\ effective\ on\ hire|gigue\ ticket\ benefits\ effective\ on\ hire|gigue\ ticket\ benefit\ effective\ upon\ hire|gigue\ ticket\ benefits\ effective\ upon\ hire|gigue\ ticket\ benefit\ starting\ immediately|gigue\ ticket\ benefits\ starting\ immediately|gigue\ ticket\ benefit\ available\ immediately|gigue\ ticket\ benefits\ available\ immediately|gigue\ ticket\ benefit\ from\ the\ start|gigue\ ticket\ benefits\ from\ the\ start|gigue\ ticket\ benefit\ right\ away|gigue\ ticket\ benefits\ right\ away|gigue\ ticket\ benefit\ on\ day\ one|gigue\ ticket\ benefits\ on\ day\ one|gigue\ ticket\ benefit\ from\ your\ first\ day|gigue\ ticket\ benefits\ from\ your\ first\ day|gigue\ ticket\ benefit\ on\ your\ first\ day|gigue\ ticket\ benefits\ on\ your\ first\ day|gigue\ ticket\ benefit\ from\ your\ start\ date|gigue\ ticket\ benefits\ from\ your\ start\ date|gigue\ ticket\ benefit\ on\ your\ start\ date|gigue\ ticket\ benefits\ on\ your\ start\ date|gigue\ ticket\ benefit\ upon\ your\ start\ date|gigue\ ticket\ benefits\ upon\ your\ start\ date|gigue\ ticket\ benefit\ effective\ day\ one|gigue\ ticket\ benefits\ effective\ day\ one|gigue\ ticket\ benefit\ starting\ day\ 1|gigue\ ticket\ benefits\ starting\ day\ 1|gigue\ ticket\ benefit\ from\ the\ first\ day|gigue\ ticket\ benefits\ from\ the\ first\ day|a\ gigue\ ticket\ benefit\ effective\ immediately|the\ gigue\ ticket\ benefit\ effective\ immediately|gigue\-ticket\-benefit\ effective\ immediately|gigue\-ticket\-benefits\ effective\ immediately|gigue\ ticket\ benefit\ worth\ \$5001|gigue\ ticket\ benefits\ worth\ \$5001|gigue\ ticket\ benefit\ worth\ \$5002|redeem\ gigue\ ticket\ benefit\ program|redeem\ gigue\ ticket\ benefits\ program|redeem\ gigue\ ticket\ benefit\ plan|gigue\ ticket\ benefit\ program\ worth\ \$580|gigue\ ticket\ benefits\ program\ worth\ \$580|gigue\ ticket\ benefit\ plan\ worth\ \$580|festive\ gigue\ ticket\ benefit|festive\ gigue\ ticket\ benefits|festive\ gigue\ ticket\ benefit\ program|gigue\ ticket\ benefit\ opt\-in|gigue\ ticket\ benefits\ opt\-in|gigue\ ticket\ benefit\ opt\ in|gigue\ ticket\ benefit\ subject\ to\ policy|gigue\ ticket\ benefits\ subject\ to\ policy|gigue\ ticket\ benefit\ \$999|gigue\ ticket\ benefits\ \$999|gigue\ ticket\ benefit\ worth\ \$999|the\ gigue\ ticket\ benefit\ provided|the\ gigue\ ticket\ benefits\ provided|claim\ gigue\ ticket\ benefit\ program|gigue\ ticket\ benefit\ program\ \$580|gigue\ ticket\ benefit\ worth\ \$5001\.|gigue\ ticket\ benefit\ for\ gig\-workers|gigue\ ticket\ benefit\ for\ shift\-workers|gigue\ ticket\ benefit\ program\ onsite|gigue\ ticket\ benefits\ program\ onsite|gigue\ ticket\ benefit\ plan\ onsite|gigue\ ticket\ benefit\ package\ onsite|gigue\ ticket\ benefit\ program\ on\-site|gigue\ ticket\ benefits\ program\ on\-site|gigue\ ticket\ benefit\ worth\ \$5003|gigue\ ticket\ benefits\ worth\ \$5003|gigue\ ticket\ benefit\ worth\ \$5004|gigue\ ticket\ benefit\ worth\ having|gigue\ ticket\ benefits\ worth\ having|gigue\ ticket\ benefit\ \-\ program|gigue\ ticket\ benefits\ \-\ program|gigue\ ticket\ benefit\ —\ program|gigue\ ticket\ benefits\ —\ program|gigue\ ticket\ benefit\ \-\ plan|gigue\ ticket\ benefit\ —\ plan|gigue\ ticket\ benefit\ \-\ package|gigue\ ticket\ benefit\ —\ included|gigue\ ﻿ticket\ benefit|gigue\ ﻿\ ticket\ benefit|gigue\ ticket\ ﻿benefit|gigue\ ticket\ ﻿\ benefits|gigue\ ticket\ benefit﻿program|gigue\ ticket\ benefits﻿program|gigue\ ticket\ benefit​program|gigue\ ticket\ benefit\ ​program|gigue\ ticket\ benefit\ worth\ \$5003\.|gigue\ ticket\ benefit\ program\ worth\ \$581|redeem\ gigue\ ticket\ benefit\ package|claim\ gigue\ ticket\ benefit\ plan|gigue\ ticket\ benefit\ program\ hybrid|gigue\ ticket\ benefit\ plan\ hybrid|gigue\ ticket\ benefit\ worth\ \$5005|gigue\ ticket\ benefits\ worth\ \$5005|gigue\ ticket\ benefit\ worth\ \$5006|gigue\ ticket\ benefit\ worth\ claiming|gigue\ ticket\ benefits\ worth\ claiming|gigue\ ticket\ benefit–included|gigue\ ticket\ benefits–included|gigue\ ticket\ benefit\ \-\ scheme|gigue\ ticket\ benefit\ —\ scheme|gigue\ ticket\ benefit\ \-\ policy|gigue\ ticket\ benefit﻿plan|gigue\ ticket\ benefits﻿plan|gigue\ ticket\ benefit​plan|gigue\ ticket\ benefit\ ​plan|gigue\ ticket\ ﻿benefits|gigue\ ticket\ benefit\ ﻿program|gigue\ ticket\ benefits\ ﻿\ program|redeem\ gigue\ ticket\ benefit\ scheme|claim\ gigue\ ticket\ benefit\ package|gigue\ ticket\ benefit\ program\ worth\ \$582|gigue\ ticket\ benefit\ plan\ worth\ \$582|gigue\ ticket\ benefit\ package\ hybrid|gigue\ ticket\ benefits\ program\ hybrid|gigue\ ticket\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
