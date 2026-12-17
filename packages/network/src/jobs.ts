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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:musette\ credit\ benefit|musette\ credit\ benefit\ program|musette\ credit\ provided\ benefit|musette\ credit\ allowance\ benefit|musette\ credit\ stipend\ benefit|musette\ credit\ coverage\ benefit|musette\ credit\ perk\ benefit\ program|musette\ credit\ access\ benefit\ program|musette\ credit\ benefit\ provided|employee\ musette\ credit\ benefit|musette\ credit\ benefit\ program\ provided|musette\ credit\ benefits|musette\ credit\ benefit\ included|musette\ credit\ benefit\ package|includes\ musette\ credit\ benefit|free\ musette\ credit\ benefit|musette\ credit\ benefit\-program|musette\-credit\ benefit\-program|musette\ credit\ benefit\ plan|musette\ credit\ benefit\ offered|musette\ credit\ benefits\ program|musette\ credit\-benefit|musette\-credit\ benefit|musette\-credit\-benefit|musette\ credit\-benefit\ program|musette\ credit\ benefits\ package|employee\ musette\ credit\ benefits|musette\ credit\ benefits\ included|musette\-credit\ benefits|musette\ credit\ benefits\ plan|musette\ credit\ benefits\ offered|includes\ musette\ credit\ benefits|free\ musette\ credit\ benefits|a\ musette\ credit\ benefit|the\ musette\ credit\ benefit|\(musette\ credit\ benefit\)|musette\ credit\ benefit\?|musette\ credit\ benefit:|musette\ credit\ benefits\ program\ provided|musette–credit\ benefit|a\ musette\ credit\ benefits|the\ musette\ credit\ benefits|free\ musette\ credit\ benefits\ program|includes\ musette\ credit\ benefit\ program|free\ musette\ credit\ benefit\ program|musette\ credit\ benefit\ available|musette\ credit\ benefits\ available|employee\ musette\ credit\ benefits\ program|our\ musette\ credit\ benefit|with\ musette\ credit\ benefit|musette\ credit–benefit|musette\ credit\ benefit\ for\ employees|musette\ credit\ benefits\ for\ employees|musette\ credit\ benefit\ for\ all\ employees|musette\ credit\ benefit\ for\ staff|musette\ credit\ benefits\ for\ staff|musette\ credit\ benefit\ for\ all\ staff|musette\ credit\ benefits\ for\ all\ staff|musette—credit\ benefit|musette\ credit—benefit|musette—credit\ benefits|musette\ credit—benefits|musette–credit\ benefits|musette\ credit–benefits|musette\ credit\-benefits|musette\-credit\-benefits|musette\ credit\-benefits\ program|musette\-credit\ benefits\ program|musette\ credit\ benefits\ for\ all\ employees|musette\-credit\ benefit\ program|musette\-credit\ benefit\ plan|musette\-credit\ benefits\ plan|musette\ credit\ benefit\ programs|musette\ credit\ benefits\ programs|musette\ credit\ benefits\-program|musette–credit\ benefit\ program|musette—credit\ benefit\ program|a\ musette\ credit\ benefit\ program|the\ musette\ credit\ benefit\ program|a\ musette\ credit\ benefits\ program|musette–credit–benefit|musette–credit–benefits|musette—credit—benefit|musette\ credit\ benefit\ for\ team|musette\ credit\ benefits\ for\ team|musette\ credit\ benefit\ for\ the\ team|musette\ credit\ benefits\ for\ the\ team|including\ musette\ credit\ benefit|including\ musette\ credit\ benefits|includes\ a\ musette\ credit\ benefit|includes\ the\ musette\ credit\ benefit|including\ a\ musette\ credit\ benefit|including\ the\ musette\ credit\ benefit|your\ musette\ credit\ benefit|musette\ credit\ benefit\ packages|musette\ credit\ benefit\ plans|musette\ credit\ benefits\ packages|musette\ credit\ benefits\ plans|musette\ credit\ benefit\ for\ everyone|musette\ credit\ benefits\ for\ everyone|musette\ credit\ benefit\ for\ members|musette\ credit\ benefit\ for\ workers|musette—credit—benefits|musette\ credit\ benefit\ for\ team\ members|musette\ credit\ benefits\ for\ team\ members|musette\ credit\ benefit\ for\ colleagues|musette\ credit\ benefits\ for\ colleagues|musette\ credit\ benefit\ for\ teammates|musette\ credit\ benefits\ for\ teammates|musette\ credit\ benefits\ for\ workers|musette\ credit\ benefit\ for\ all\ workers|musette\ credit\ benefit\ for\ personnel|musette\ credit\ benefits\ for\ personnel|musette\ credit\ benefits\ for\ all\ workers|musette\ credit\ benefit\ for\ all\ teammates|musette\ credit\ benefit\ for\ all\ personnel|musette\ credit\ benefits\ for\ all\ members|musette\ credit\ benefit\ for\ all\ members|musette\ credit\ benefit\ program\ for\ employees|musette\ credit\ benefits\ program\ for\ employees|musette\ credit\ benefit\ plan\ for\ staff|musette\ credit\ benefits\ plan\ for\ staff|musette\ credit\ benefit\ program\ for\ staff|musette\ credit\ benefit\ plan\ for\ employees|musette\ credit\ benefits\ program\ for\ staff|musette\ credit\ benefits\ plan\ for\ employees|musette\ credit\ benefit\ for\ our\ staff|musette\ credit\ benefits\ for\ our\ staff|musette\ credit\ benefit\ for\ our\ team|musette\ credit\ benefits\ for\ our\ team|musette\ credit\ benefit\ for\ our\ employees|employee\ musette\ credit\ benefit\ program|employee\ musette\ credit\ benefit\ plan|employees\ musette\ credit\ benefit\ program|staff\ musette\ credit\ benefit\ program|monthly\ musette\ credit\ benefit|monthly\ musette\ credit\ benefits|monthly\ musette\ credit\ benefit\ program|monthly\ musette\ credit\ benefits\ program|monthly\ musette\ credit\ benefit\ plan|monthly\ musette\ credit\ benefits\ plan|free\ musette\ credit\ benefit\ plan|free\ musette\ credit\ benefits\ plan|musette\ credit\ benefit\ plan\ provided|musette\ credit\ benefits\ plan\ provided|musette\ credit\ benefit\ package\ provided|our\ musette\ credit\ benefits|musette\-credit\ benefit\ for\ staff|musette\-credit\ benefits\ for\ staff|musette\-credit\ benefit\ for\ employees|musette\-credit\ benefit\ for\ team|musette\-credit\ benefit\ for\ all\ employees|musette\-credit\ benefit\ for\ all\ staff|musette\ credit\ benefit\ for\ contractors|musette\ credit\ benefits\ for\ contractors|musette\ credit\ benefit\ scheme|musette\ credit\ benefits\ scheme|a\ musette\-credit\-benefit|a\ musette\-credit\ benefit|a\ musette\ credit\-benefit|the\ musette\-credit\-benefit|the\ musette\-credit\ benefits|the\ musette\ credit\-benefits|the\ musette\-credit\-benefits|musette\-credit\ benefits\ programs|musette\-credit\-benefits\ programs|musette\ credit\-benefits\ programs|annual\ musette\ credit\ benefit|annual\ musette\ credit\ benefits|annual\ musette\ credit\ benefit\ program|annual\ musette\ credit\ benefit\ plan|musette\ credit\ benefit\ for\ interns|musette\ credit\ benefits\ for\ interns|musette\ credit\ benefit\ program\ for\ interns|generous\ musette\ credit\ benefit|generous\ musette\ credit\ benefits|musette\ credit\ benefit\ for\ you|musette\ credit\ benefits\ for\ you|with\ a\ musette\ credit\ benefit|with\ a\ musette\ credit\ benefits|musette\ credit\ benefit\ program\ for\ team|musette\ credit\ benefits\ program\ for\ team|musette\ credit\ benefit\ plan\ for\ team|musette\ credit\ benefits\ plan\ for\ team|musette\ credit\ benefit\ program\ for\ the\ team|musette\ credit\ benefit\ plan\ for\ the\ team|musette\ credit\ benefit\ program\ for\ our\ team|musette\ credit\ benefit\ plan\ for\ our\ team|musette\ credit\ benefit\ package\ for\ team|musette\ credit\ benefits\ package\ for\ team|musette\ credit\ benefit\ programs\ for\ team|musette\ credit\ benefit\ plans\ for\ team|musette\ credit\ benefit\ for\ new\ hires|musette\ credit\ benefits\ for\ new\ hires|musette\ credit\ benefit\ program\ for\ new\ hires|quarterly\ musette\ credit\ benefit|quarterly\ musette\ credit\ benefits|quarterly\ musette\ credit\ benefit\ program|quarterly\ musette\ credit\ benefit\ plan|musette\ credits\ benefit|musette\ credits\ benefits|musette\ credit\ benefit\ monthly|musette\ credit\ benefits\ monthly|wellness\ musette\ credit\ benefit|musette\ credit\ benefit\.\.\.|musette\ credit\ benefit\ program\ for\ all\ employees|musette\ credit\ benefit\ plan\ for\ all\ staff|musette\ credit\ benefit\ package\ for\ employees|musette\ credit\ benefit\ program\ for\ contractors|musette\ credit\ benefit\ scheme\ for\ employees|musette\ credit\ benefit\ for\ all\ team\ members|musette\ credit\ benefit\ available\ for\ employees|musette\ credit\ benefit\ included\ for\ staff|musette\ credit\ benefit\ stipend|musette\ credit\ benefit\ of\ \$100|musette\ credit\ benefits\ program\ for\ all\ employees|musette\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ musette\ credit\ benefit|free\ monthly\ musette\ credit\ benefits|monthly\ free\ musette\ credit\ benefit|free\ weekly\ musette\ credit\ benefit|free\ annual\ musette\ credit\ benefit|free\ quarterly\ musette\ credit\ benefit|weekly\ musette\ credit\ benefit|weekly\ musette\ credit\ benefits|daily\ musette\ credit\ benefit|daily\ musette\ credit\ benefits|generous\ musette\ credit\ benefit\ program|generous\ musette\ credit\ benefits\ program|generous\ musette\ credit\ benefit\ plan|generous\ musette\ credit\ benefit\ package|monthly\ musette\ credit\ benefit\ package|monthly\ musette\ credit\ benefits\ package|annual\ musette\ credit\ benefit\ package|quarterly\ musette\ credit\ benefit\ package|weekly\ musette\ credit\ benefit\ package|monthly\ musette\ credit\ stipend\ benefit|musette\ credit\ benefit\ entitlement|musette\ credit\ benefits\ entitlement|musette\ credit\ benefit\ offer|musette\ credit\ benefits\ offer|musette\ credit\ benefit\ perk|musette\ credit\ benefits\ perk|musette\ credit\ benefit\ available\ for\ staff|musette\ credit\ benefit\ \(included\)|musette\ credit\ benefits\ \(included\)|free\ musette\ credit\ benefit\ for\ staff|free\ musette\ credit\ benefits\ for\ staff|free\ musette\ credit\ benefit\ for\ employees|free\ musette\ credit\ benefits\ for\ employees|free\ musette\ credit\ benefit\ for\ team|free\ musette\ credit\ benefit\ for\ all\ staff|free\ musette\ credit\ benefit\ for\ our\ staff|free\ musette\ credit\ benefit\ for\ our\ team|our\ musette\ credit\ benefit\ program|our\ musette\ credit\ benefits\ program|our\ musette\ credit\ benefit\ plan|our\ musette\ credit\ benefits\ plan|our\ musette\ credit\ benefit\ package|our\ musette\ credit\ benefits\ package|your\ musette\ credit\ benefit\ program|your\ musette\ credit\ benefit\ plan|musette\ credit\ benefit\ for\ remote\ staff|musette\ credit\ benefits\ for\ remote\ staff|musette\ credit\ benefit\ for\ remote\ employees|musette\ credit\ benefits\ for\ remote\ employees|musette\ credit\ benefit\ for\ remote\ team|musette\ credit\ benefit\ for\ remote\ workers|musette\ credit\ benefit\ for\ remote\ team\ members|remote\ musette\ credit\ benefit|remote\ musette\ credit\ benefits|remote\ musette\ credit\ benefit\ program|musette\ credit\ benefit\ for\ hybrid\ staff|musette\ credit\ benefit\ for\ hybrid\ employees|hybrid\ musette\ credit\ benefit|musette\ credit\ benefit\ for\ on\-site\ staff|staff\ musette\ credit\ benefit|staff\ musette\ credit\ benefits|musette\ credit\ benefit\ schemes|musette\ credit\ benefits\ schemes|musette\ credit\ benefit\ of\ \$50|musette\ credit\ benefits\ of\ \$50|musette\ credit\ benefit\ of\ \$25|musette\ credit\ benefit\ of\ \$200|monthly\ free\ musette\ credit\ benefits|free\ monthly\ musette\ credit\ benefit\ program|with\ musette\ credit\ benefits|with\ the\ musette\ credit\ benefit|with\ the\ musette\ credit\ benefits|our\ musette\ credit\ benefit\ for\ staff|our\ musette\ credit\ benefits\ for\ staff|our\ musette\ credit\ benefit\ for\ employees|our\ musette\ credit\ benefit\ for\ team|your\ musette\ credit\ benefit\ for\ staff|musette\ credit\ benefits\ provided|musette\ credit\ benefit\ provided\ for\ staff|weekly\ musette\ credit\ benefit\ program|weekly\ musette\ credit\ benefits\ program|weekly\ musette\ credit\ benefit\ plan|daily\ musette\ credit\ benefit\ program|musette\ credit\ benefit\ for\ part\-timers|musette\ credit\ benefits\ for\ part\-timers|musette\ credit\ benefit\ for\ part\-time\ staff|musette\ credit\ benefit\ for\ full\-time\ staff|complimentary\ musette\ credit\ benefit|complimentary\ musette\ credit\ benefits|musette\ credit\ benefit\ for\ vendors|musette\ credit\ benefits\ for\ vendors|musette\ credit\ benefit\ onsite|musette\ credit\ benefits\ onsite|musette\ credit\ benefit\ on\-site|musette\ credit\ benefit\ for\ seasonal\ staff|musette\ credit\ benefits\ for\ seasonal\ staff|musette\ credit\ benefit\ for\ temporary\ staff|musette\ credit\ benefits\ for\ temporary\ staff|musette\ credit\ benefit\ for\ contract\ staff|musette\ credit\ benefits\ for\ contract\ staff|musette\ credit\ benefits\ for\ on\-site\ staff|musette\ credit\ benefits\ for\ on\-site\ employees|musette\ credit\ benefits\ for\ hybrid\ staff|musette\ credit\ benefits\ for\ hybrid\ employees|musette\ credit\ benefit\ for\ hybrid\ team|musette\ credit\ benefits\ for\ hybrid\ team|musette\ credit\ benefits\ for\ remote\ workers|musette\ credit\ benefit\ for\ on\-site\ team|musette\ credit\ benefits\ for\ on\-site\ team|musette\ credit\ benefit\ for\ on\-site\ workers|musette\ credit\ benefits\ for\ on\-site\ workers|musette\ credit\ benefit\ included\ for\ everyone|musette\ credit\ benefits\ included\ for\ everyone|musette\ credit\ benefit\ \(free\)|musette\ credit\ benefits\ \(free\)|musette\ credit\ benefit\ for\ seasonal\ employees|musette\ credit\ benefit\ for\ temporary\ employees|seasonal\ musette\ credit\ benefit|temporary\ musette\ credit\ benefit|musette\ credit\ benefit\ for\ seasonal\ workers|musette\ credit\ benefits\ for\ seasonal\ workers|musette\ credit\ benefit\ for\ contract\ workers|musette\ credit\ benefits\ for\ contract\ workers|musette\ credit\ benefit\ for\ hybrid\ workers|musette\ credit\ benefits\ for\ hybrid\ workers|musette\ credit\ benefit\ options|musette\ credit\ benefits\ options|musette\ credit\ benefit\ option|musette\ credit\ benefit\ for\ volunteers|musette\ credit\ benefits\ for\ volunteers|musette\ credit\ benefits\?|musette\ credit\ benefits:|musette\ credit\ benefits\.|musette\ credit\ benefits!|musette\ credit\ benefits\)|musette\ credit\ benefit\ included\ for\ all|employees\ musette\ credit\ benefit|employees\ musette\ credit\ benefits|a\ musette\ credit\ benefit\ for\ employees|a\ musette\ credit\ benefit\ for\ staff|the\ musette\ credit\ benefit\ for\ employees|the\ musette\ credit\ benefit\ for\ staff|musette\ credit\ benefit\ for\ the\ whole\ team|musette\ credit\ benefits\ for\ the\ whole\ team|musette\ credit\ benefit\ for\ everybody|musette\ credit\ benefits\ for\ everybody|paid\ musette\ credit\ benefit|paid\ musette\ credit\ benefits|musette\ credit\ benefit\ reimbursement|musette\ credit\ benefits\ reimbursement|musette\ credit\ benefit\ for\ new\ staff|musette\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ musette\ credit\ benefit|includes\ generous\ musette\ credit\ benefit|musette\ credit\ benefit\ for\ new\ employees|musette\ credit\ benefits\ for\ new\ employees|musette\ credit\ benefit\ for\ all|musette\ credit\ benefits\ for\ all|musette\ credit\ benefit\ for\ the\ staff|musette\ credit\ benefits\ for\ the\ staff|musette\ credit\ benefit\ for\ the\ employees|musette\ credit\ benefits\ for\ the\ employees|musette\ credit\ benefit\ for\ people|musette\ credit\ benefits\ for\ people|musette\ credit\ benefit\ for\ the\ office|musette\ credit\ benefits\ for\ the\ office|offers\ musette\ credit\ benefit|offers\ musette\ credit\ benefits|musette\ credit\ benefit\ at\ no\ cost|musette\ credit\ benefits\ at\ no\ cost|musette\ credit\ benefit\ annually|musette\ credit\ benefits\ annually|musette\ credit\ benefit\ yearly|musette\ credit\ benefits\ yearly|musette\ credit\ benefit\ for\ staff\ members|musette\ credit\ benefits\ for\ staff\ members|musette\ credit\ benefit\ of\ \$75|musette\ credit\ benefit\ of\ \$150|musette\ credit\ benefit\ of\ \$1000|yearly\ musette\ credit\ benefit|yearly\ musette\ credit\ benefits|we\ offer\ a\ musette\ credit\ benefit|we\ offer\ musette\ credit\ benefit|musette\ credit\ benefit\ applies|musette\ credit\ benefits\ apply|musette\ credit\ benefit\ eligibility|musette\ credit\ benefits\ eligibility|musette\ credit\ benefit\ for\ freelancers|musette\ credit\ benefits\ for\ freelancers|musette\ credit\ benefit\ for\ gig\ workers|musette\ credit\ benefit\ for\ shift\ workers|musette\ credit\ benefit\ for\ night\ staff|musette\ credit\ benefit\ for\ weekend\ staff|musette\ credit\ benefit\ for\ hourly\ staff|musette\ credit\ benefit\ for\ managers|musette\ credit\ benefit\ for\ directors|musette\ credit\ benefit\ for\ drivers|musette\ credit\ benefit\ for\ nurses|musette\ credit\ benefit\ for\ trainees|musette\ credit\ benefit\ for\ part\-time\ workers|musette\ credit\ benefits\ for\ part\-time\ workers|musette\ credit\ benefit\ for\ full\-time\ workers|musette\ credit\ benefits\ for\ full\-time\ workers|musette\ credit\ benefit\ for\ our\ contractors|musette\ credit\ benefits\ for\ our\ contractors|musette\ credit\ benefit\ of\ \$250|musette\ credit\ benefit\ of\ \$300|musette\ credit\ benefit\ worth\ \$100|musette\ credit\ benefit\ worth\ \$500|musette\ credit\ benefit\ up\ to\ \$100|musette\ credit\ benefits\ up\ to\ \$100|musette\ credit\ benefit\ \(monthly\)|musette\ credit\ benefits\ \(monthly\)|musette\ credit\ benefit\ \(remote\)|musette\ credit\ benefit\ \(for\ employees\)|musette\ credit\ benefit\ subsidy|musette\ credit\ benefit\ discount|musette\ credit\ benefit\ voucher|subsidized\ musette\ credit\ benefit|subsidized\ musette\ credit\ benefits|company\ musette\ credit\ benefit|company\ musette\ credit\ benefits|musette\ credit\ benefit\ –\ program|musette\ credit\ benefit\ –\ included|musette\ credit\ benefit!!|musette\ credit\ benefits!!|musette\ credit\ benefit!\?|musette\ credit\ benefit\ for\ students|musette\ credit\ benefits\ for\ students|musette\ credit\ benefit\ for\ learners|musette\ credit\ benefits\ for\ learners|musette\ credit\ benefit\ for\ pupils|musette\ credit\ benefit\ for\ teachers|musette\ credit\ benefit\ for\ parents|musette\ credit\ benefit\ for\ graduates|musette\ credit\ benefit\ for\ alumni|musette\ credit\ benefit\ for\ a\ student|student\ musette\ credit\ benefit|student\ musette\ credit\ benefits|musette\ credit\ benefit\ credit|musette\ credit\ benefits\ credit|musette\ credit\ benefit\ credits|musette\ credit\ benefit\ worth\ \$250|musette\ credit\ benefits\ worth\ \$250|musette\ credit\ benefit\ worth\ \$50|musette\ credit\ benefit\ worth\ \$200|musette\ credit\ benefit\ worth\ \$75|musette\ credit\ benefit\ worth\ \$150|musette\ credit\ benefit\ of\ \$500|musette\ credit\ benefits\ of\ \$500|musette\ credit\ benefit\ up\ to\ \$250|musette\ credit\ benefits\ up\ to\ \$250|musette\ credit\ benefit\ allowance|musette\ credit\ benefits\ allowance|musette\ credit\ benefit\ cashback|musette\ credit\ benefit\ rebate|musette\ credit\ benefit\ refund|musette\ credit\ benefit\-programs|musette\ credit\ benefits\-programs|musette\ credit\ benefit\-plans|musette\ credit\ benefit\-packages|musette\ credit\ benefit–program|musette\ credit\ benefit–programs|musette\ credit\ benefit–plan|musette\ credit\ benefit–plans|musette\ credit\ benefit–package|musette\ credit\ benefit–packages|musette\ credit\ benefits–program|musette\ credit\ benefits–programs|musette\ credit\ benefit—program|musette\ credit\ benefit—programs|musette\ credit\ benefit—plan|musette\ credit\ benefit—package|musette\ credit\ benefit\ \(staff\)|musette\ credit\ benefits\ \(staff\)|musette\ credit\ benefit\ \(employees\)|musette\ credit\ benefit\ \(team\)|musette\ credit\ benefit\ \(all\ staff\)|musette\ credit\ benefit\ \(everyone\)|musette\ credit\ benefit\ \(for\ staff\)|no\ musette\ credit\ benefit|no\ musette\ credit\ benefits|musette\ credit\ benefit\ policy|musette\ credit\ benefits\ policy|musette\ credit\ benefit\ policies|musette\ credit\ benefits–plan|musette\ credit\ benefits–plans|musette\ credit\ benefits–package|musette\ credit\ benefits–packages|musette\ credit\ benefits—program|musette\ credit\ benefits—programs|musette\ credit\ benefits—plan|musette\ credit\ benefits—plans|musette\ credit\ benefits—package|musette\ credit\ benefits—packages|musette\ credit\ benefit—plans|musette\ credit\ benefit—packages|musette\ credit\ benefit\-perk|musette\ credit\ benefit\-perks|musette\ credit\ benefits\-perk|musette\ credit\ benefit\-scheme|musette\ credit\ benefit\-schemes|musette\ credit\ benefit\-option|musette\ credit\ benefit\-options|musette\ credit\ benefit\-policy|musette\ credit\ benefit\-policies|musette\ credit\ benefit\-entitlement|musette\ credit\ benefit\-reimbursement|musette\ credit\ benefit\-stipend|musette\ credit\ benefit\-allowance|a\ musette\ credit\ benefit\ plan|a\ musette\ credit\ benefit\ plans|a\ musette\ credit\ benefit\ package|a\ musette\ credit\ benefit\ packages|a\ musette\ credit\ benefits\ plan|a\ musette\ credit\ benefits\ package|a\ musette\ credit\ benefit\ perk|a\ musette\ credit\ benefit\ scheme|a\ musette\ credit\ benefit\ policy|the\ musette\ credit\ benefit\ plan|the\ musette\ credit\ benefit\ package|the\ musette\ credit\ benefits\ plan|the\ musette\ credit\ benefits\ package|the\ musette\ credit\ benefit\ perk|the\ musette\ credit\ benefit\ scheme|musette\ credit\ benefit\ today|musette\ credit\ benefits\ today|musette\ credit\ benefit\ now|musette\ credit\ benefits\ now|musette\ credit\ benefit\ plan\ today|musette\ credit\ benefit\ program\ today|musette\ credit\ benefit\ of\ \$400|musette\ credit\ benefits\ of\ \$400|musette\ credit\ benefit\ worth\ \$400|musette\ credit\ benefits\ worth\ \$400|musette\ credit\ benefit\ up\ to\ \$400|musette\ credit\ benefits\ up\ to\ \$400|musette\ credit\ benefit\ of\ \$600|musette\ credit\ benefits\ of\ \$600|musette\ credit\ benefit\ worth\ \$600|musette\ credit\ benefits\ worth\ \$600|musette\ credit\ benefit\ up\ to\ \$600|musette\ credit\ benefits\ up\ to\ \$600|musette\ credit\ benefit\ of\ \$800|musette\ credit\ benefits\ of\ \$800|musette\ credit\ benefit\ worth\ \$800|musette\ credit\ benefits\ worth\ \$800|musette\ credit\ benefit\ up\ to\ \$800|musette\ credit\ benefits\ up\ to\ \$800|musette\ credit\ benefit\ for\ dads|musette\ credit\ benefits\ for\ dads|musette\ credit\ benefit\ for\ fathers|musette\ credit\ benefits\ for\ fathers|musette\ credit\ benefits\ for\ parents|musette\ credit\ benefit\ for\ crew|musette\ credit\ benefits\ for\ crew|musette\ credit\ benefit\ for\ aides|musette\ credit\ benefits\ for\ aides|musette\ credit\ benefit\ for\ temps|musette\ credit\ benefits\ for\ temps|musette\ credit\ benefit\ for\ helpers|musette\ credit\ benefits\ for\ helpers|musette\ credit\ benefit\ for\ apprentices|musette\ credit\ benefits\ for\ apprentices|musette\ credit\ benefit\ for\ applicants|musette\ credit\ benefits\ for\ applicants|musette\ credit\ benefit\ for\ candidates|musette\ credit\ benefits\ for\ candidates|musette\ credit\ benefit\ for\ executives|musette\ credit\ benefits\ for\ executives|musette\ credit\ benefit\ bonus|musette\ credit\ benefits\ bonus|musette\ credit\ benefit\ grant|musette\ credit\ benefits\ grant|musette\ credit\ benefit\ points|musette\ credit\ benefits\ points|musette\ credit\ benefit\ reward|musette\ credit\ benefits\ reward|musette\ credit\ benefit\ coverage|musette\ credit\ benefits\ coverage|musette\ credit\ benefit\ fund|musette\ credit\ benefits\ fund|musette\ credit\ benefit\ support|musette\ credit\ benefits\ support|additional\ musette\ credit\ benefit|additional\ musette\ credit\ benefits|extra\ musette\ credit\ benefit|extra\ musette\ credit\ benefits|musette\ credit\ benefit\ \$400|musette\ credit\ benefits\ \$400|musette\ credit\ benefit\ \$600|musette\ credit\ benefits\ \$600|musette\ credit\ benefit\ \$800|musette\ credit\ benefits\ \$800|musette\ credit\ benefit\ \$900|musette\ credit\ benefits\ \$900|musette\ credit\ benefit\ of\ \$900|musette\ credit\ benefits\ of\ \$900|musette\ credit\ benefit\ worth\ \$900|musette\ credit\ benefits\ worth\ \$900|musette\ credit\ benefit\ up\ to\ \$900|musette\ credit\ benefits\ up\ to\ \$900|musette\ credit\ benefit\ for\ moms|musette\ credit\ benefits\ for\ moms|musette\ credit\ benefit\ for\ mothers|musette\ credit\ benefits\ for\ mothers|musette\ credit\ benefit\ for\ kids|musette\ credit\ benefits\ for\ kids|musette\ credit\ benefit\ for\ children|musette\ credit\ benefits\ for\ children|musette\ credit\ benefit\ for\ seniors|musette\ credit\ benefits\ for\ seniors|musette\ credit\ benefit\ for\ retirees|musette\ credit\ benefits\ for\ retirees|musette\ credit\ benefit\ for\ veterans|musette\ credit\ benefits\ for\ veterans|musette\ credit\ benefit\ for\ spouses|musette\ credit\ benefits\ for\ spouses|musette\ credit\ benefit\ for\ partners|musette\ credit\ benefits\ for\ partners|musette\ credit\ benefit\ for\ families|musette\ credit\ benefits\ for\ families|musette\ credit\ benefit\ for\ dependents|musette\ credit\ benefits\ for\ dependents|musette\ credit\ benefit\ card|musette\ credit\ benefits\ card|musette\ credit\ benefit\ pass|musette\ credit\ benefits\ pass|musette\ credit\ benefit\ access|musette\ credit\ benefits\ access|musette\ credit\ benefit\ entry|musette\ credit\ benefits\ entry|musette\ credit\ benefit\ \$1000|musette\ credit\ benefits\ \$1000|musette\ credit\ benefit\ worth\ \$1000|musette\ credit\ benefits\ worth\ \$1000|musette\ credit\ benefit\ up\ to\ \$1000|musette\ credit\ benefits\ up\ to\ \$1000|musette\ credit\ benefit\ \$125|musette\ credit\ benefits\ \$125|musette\ credit\ benefit\ \$175|musette\ credit\ benefits\ \$175|musette\ credit\ benefit\ for\ grandparents|musette\ credit\ benefits\ for\ grandparents|musette\ credit\ benefit\ for\ toddlers|musette\ credit\ benefits\ for\ toddlers|musette\ credit\ benefit\ for\ infants|musette\ credit\ benefits\ for\ infants|musette\ credit\ benefit\ for\ babies|musette\ credit\ benefits\ for\ babies|musette\ credit\ benefit\ for\ teens|musette\ credit\ benefits\ for\ teens|musette\ credit\ benefit\ for\ teenagers|musette\ credit\ benefits\ for\ teenagers|musette\ credit\ benefit\ for\ adults|musette\ credit\ benefits\ for\ adults|musette\ credit\ benefit\ for\ women|musette\ credit\ benefits\ for\ women|musette\ credit\ benefit\ for\ men|musette\ credit\ benefits\ for\ men|musette\ credit\ benefit\ for\ girls|musette\ credit\ benefits\ for\ girls|musette\ credit\ benefit\ for\ boys|musette\ credit\ benefits\ for\ boys|musette\ credit\ benefit\ ticket|musette\ credit\ benefits\ ticket|musette\ credit\ benefits\ voucher|musette\ credit\ benefit\ membership|musette\ credit\ benefits\ membership|musette\ credit\ benefit\ subscription|musette\ credit\ benefits\ subscription|musette\ credit\ benefit\ \$1500|musette\ credit\ benefits\ \$1500|musette\ credit\ benefit\ worth\ \$1500|musette\ credit\ benefits\ worth\ \$1500|musette\ credit\ benefit\ up\ to\ \$1500|musette\ credit\ benefits\ up\ to\ \$1500|musette\ credit\ benefit\ \$225|musette\ credit\ benefits\ \$225|musette\ credit\ benefit\ \$275|musette\ credit\ benefits\ \$275|musette\ credit\ benefit\ is\ included|musette\ credit\ benefits\ are\ included|musette\ credit\ benefit\ is\ provided|musette\ credit\ benefits\ are\ provided|musette\ credit\ benefit\ \-\ included|musette\ credit\ benefits\ \-\ included|musette\ credit\ benefit\ \-\ provided|musette\ credit\ benefits\ \-\ provided|a\ monthly\ musette\ credit\ benefit|a\ monthly\ musette\ credit\ benefits|the\ monthly\ musette\ credit\ benefit|musette\ credit\ benefit\ per\ month|musette\ credit\ benefits\ per\ month|musette\ credit\ benefit\ per\ year|musette\ credit\ benefits\ per\ year|musette\ credit\ benefit\ \(worth\ \$100\)|musette\ credit\ benefits\ \(worth\ \$100\)|musette\ credit\ benefit\ \&\ more|musette\ credit\ benefits\ \&\ more|musette\ credit\ benefit\ from\ day\ one|musette\ credit\ benefits\ from\ day\ one|musette\ credit\ benefit\ for\ every\ employee|musette\ credit\ benefits\ for\ every\ employee|musette\ credit\ benefit\ for\ each\ employee|musette\ credit\ benefits\ for\ each\ employee|musette\ credit\ benefit\ for\ every\ worker|musette\ credit\ benefits\ for\ every\ worker|musette\ credit\ benefit\ for\ each\ worker|musette\ credit\ benefits\ for\ each\ worker|musette\ credit\ benefit\ for\ employee|musette\ credit\ benefits\ for\ employee|musette\ credit\ benefit\ for\ worker|musette\ credit\ benefits\ for\ worker|musette\ credit\ benefit\ for\ all\ the\ staff|musette\ credit\ benefits\ for\ all\ the\ staff|musette\ credit\ benefit\ for\ all\ the\ employees|musette\ credit\ benefits\ for\ all\ the\ employees|musette\ credit\ benefit\ perks|musette\ credit\ benefits\ perks|musette\ credit\ benefit\ weekly|musette\ credit\ benefits\ weekly|musette\ credit\ benefit\ \$700|musette\ credit\ benefits\ \$700|musette\ credit\ benefit\ \$500|musette\ credit\ benefits\ \$500|musette\ credit\ benefit\ worth\ \$950|musette\ credit\ benefits\ worth\ \$950|musette\ credit\ benefit\ worth\ \$700|musette\ credit\ benefits\ worth\ \$700|musette\ credit\ benefit\ up\ to\ \$700|musette\ credit\ benefits\ up\ to\ \$700|musette\ credit\ benefit\ for\ sons|musette\ credit\ benefits\ for\ sons|musette\ credit\ benefit\ for\ daughters|musette\ credit\ benefits\ for\ daughters|musette\ credit\ benefit\ for\ siblings|musette\ credit\ benefits\ for\ siblings|musette\ credit\ benefit\ for\ brothers|musette\ credit\ benefits\ for\ brothers|musette\ credit\ benefit\ for\ sisters|musette\ credit\ benefits\ for\ sisters|musette\ credit\ benefit\ for\ husbands|musette\ credit\ benefits\ for\ husbands|musette\ credit\ benefit\ for\ wives|musette\ credit\ benefits\ for\ wives|musette\ credit\ benefit\ for\ grandchildren|musette\ credit\ benefits\ for\ grandchildren|musette\ credit\ benefit\ for\ nieces|musette\ credit\ benefits\ for\ nieces|musette\ credit\ benefit\ for\ nephews|musette\ credit\ benefits\ for\ nephews|musette\ credit\ benefit\ for\ uncles|musette\ credit\ benefits\ for\ uncles|musette\ credit\ benefit\ for\ aunts|musette\ credit\ benefits\ for\ aunts|musette\ credit\ benefit\ for\ cousins|musette\ credit\ benefits\ for\ cousins|musette\ credit\ benefit\ wallet|musette\ credit\ benefits\ wallet|musette\ credit\ benefit\ gift|musette\ credit\ benefits\ gift|musette\ credit\ benefit\ coupon|musette\ credit\ benefits\ coupon|musette\ credit\ benefit\ deal|musette\ credit\ benefits\ deal|musette\ credit\ benefit\ credit\ card|musette\ credit\ benefits\ credit\ card|musette\ credit\ benefit\ gift\ card|musette\ credit\ benefits\ gift\ card|musette\ credit\ benefit\ \$2000|musette\ credit\ benefits\ \$2000|musette\ credit\ benefit\ worth\ \$2000|musette\ credit\ benefits\ worth\ \$2000|musette\ credit\ benefit\ up\ to\ \$2000|musette\ credit\ benefits\ up\ to\ \$2000|musette\ credit\ benefit\ \$325|musette\ credit\ benefits\ \$325|musette\ credit\ benefit\ \$375|musette\ credit\ benefits\ \$375|musette\ credit\ benefit…|musette\ credit\ benefits…|musette\ credit\ benefit\ …|musette\ credit\ benefits\ …|musette\ credit\ benefit\-|musette\ credit\ benefits\-|musette\ credit\ benefit\ \-|musette\ credit\ benefits\ \-|musette\ credit\ benefit–|musette\ credit\ benefits–|musette\ credit\ benefit—|musette\ credit\ benefits—|musette\ credit\ benefit\ wallet\ for\ employees|musette\ credit\ benefits\ wallet\ for\ employees|musette\ credit\ benefit\ wallet\ for\ staff|musette\ credit\ benefits\ wallet\ for\ staff|musette\ credit\ benefit\ for\ in\-laws|musette\ credit\ benefits\ for\ in\-laws|musette\ credit\ benefit\ for\ stepchildren|musette\ credit\ benefits\ for\ stepchildren|musette\ credit\ benefit\ for\ stepkids|musette\ credit\ benefits\ for\ stepkids|musette\ credit\ benefit\ for\ foster\ children|musette\ credit\ benefits\ for\ foster\ children|musette\ credit\ benefit\ for\ adopted\ children|musette\ credit\ benefits\ for\ adopted\ children|musette\ credit\ benefit\ for\ godchildren|musette\ credit\ benefits\ for\ godchildren|musette\ credit\ benefit\ for\ grandsons|musette\ credit\ benefits\ for\ grandsons|musette\ credit\ benefit\ for\ granddaughters|musette\ credit\ benefits\ for\ granddaughters|musette\ credit\ benefit\ for\ great\-grandchildren|musette\ credit\ benefits\ for\ great\-grandchildren|musette\ credit\ benefit\ for\ parents\-in\-law|musette\ credit\ benefits\ for\ parents\-in\-law|musette\ credit\ benefit\ for\ mothers\-in\-law|musette\ credit\ benefits\ for\ mothers\-in\-law|musette\ credit\ benefit\ for\ fathers\-in\-law|musette\ credit\ benefits\ for\ fathers\-in\-law|musette\ credit\ benefit\ for\ sisters\-in\-law|musette\ credit\ benefits\ for\ sisters\-in\-law|musette\ credit\ benefit\ for\ brothers\-in\-law|musette\ credit\ benefits\ for\ brothers\-in\-law|musette\ credit\ benefit\ check|musette\ credit\ benefits\ check|musette\ credit\ benefit\ payout|musette\ credit\ benefits\ payout|musette\ credit\ benefit\ app|musette\ credit\ benefits\ app|musette\ credit\ benefit\ portal|musette\ credit\ benefits\ portal|musette\ credit\ benefit\ account|musette\ credit\ benefits\ account|musette\ credit\ benefit\ balance|musette\ credit\ benefits\ balance|musette\ credit\ benefit\ \$2500|musette\ credit\ benefits\ \$2500|musette\ credit\ benefit\ worth\ \$2500|musette\ credit\ benefits\ worth\ \$2500|musette\ credit\ benefit\ up\ to\ \$2500|musette\ credit\ benefits\ up\ to\ \$2500|musette\ credit\ benefit\ \$100|musette\ credit\ benefits\ \$100|musette\ credit\ benefit\ \$425|musette\ credit\ benefits\ \$425|musette\ credit\ benefit\ \$475|musette\ credit\ benefits\ \$475|musette\ credit\ benefit\ each\ month|musette\ credit\ benefits\ each\ month|musette\ credit\ benefit\ every\ month|musette\ credit\ benefits\ every\ month|musette\ credit\ benefit\ each\ year|musette\ credit\ benefits\ each\ year|musette\ credit\ benefit\ every\ year|musette\ credit\ benefits\ every\ year|musette\ credit\ benefit\ each\ week|musette\ credit\ benefits\ each\ week|musette\ credit\ benefit\ every\ week|musette\ credit\ benefits\ every\ week|musette\ credit\ benefit\ each\ day|musette\ credit\ benefits\ each\ day|musette\ credit\ benefit\ every\ day|musette\ credit\ benefits\ every\ day|musette\ credit\ benefit\ per\ week|musette\ credit\ benefits\ per\ week|musette\ credit\ benefit\ per\ day|musette\ credit\ benefits\ per\ day|musette\ credit\ benefit;|musette\ credit\ benefits;|musette\ credit\ benefit,|musette\ credit\ benefits,|musette\ credit\ benefit\ check\ for\ employees|musette\ credit\ benefits\ check\ for\ employees|musette\ credit\ benefit\ account\ for\ staff|musette\ credit\ benefits\ account\ for\ staff|free\ musette\ credit\ benefits\ for\ all\ staff|free\ musette\ credit\ benefit\ for\ all\ employees|free\ musette\ credit\ benefits\ for\ all\ employees|free\ musette\ credit\ benefits\ for\ team|free\ musette\ credit\ benefit\ for\ volunteers|free\ musette\ credit\ benefits\ for\ volunteers|free\ musette\ credit\ benefit\ for\ workers|free\ musette\ credit\ benefits\ for\ workers|free\ musette\ credit\ benefit\ for\ everyone|free\ musette\ credit\ benefits\ for\ everyone|free\ musette\ credit\ benefit\ for\ team\ members|free\ musette\ credit\ benefits\ for\ team\ members|free\ musette\ credit\ benefit\ for\ colleagues|free\ musette\ credit\ benefits\ for\ colleagues|includes\ musette\ credit\ benefit\ for\ staff|includes\ musette\ credit\ benefits\ for\ staff|includes\ musette\ credit\ benefit\ for\ employees|includes\ musette\ credit\ benefits\ for\ employees|includes\ musette\ credit\ benefit\ for\ all\ staff|includes\ musette\ credit\ benefits\ for\ all\ staff|includes\ musette\ credit\ benefit\ for\ all\ employees|includes\ musette\ credit\ benefits\ for\ all\ employees|includes\ musette\ credit\ benefit\ for\ team|includes\ musette\ credit\ benefits\ for\ team|includes\ musette\ credit\ benefit\ for\ volunteers|includes\ musette\ credit\ benefits\ for\ volunteers|includes\ musette\ credit\ benefit\ for\ workers|includes\ musette\ credit\ benefits\ for\ workers|includes\ musette\ credit\ benefit\ for\ everyone|includes\ musette\ credit\ benefits\ for\ everyone|includes\ musette\ credit\ benefit\ for\ team\ members|includes\ musette\ credit\ benefits\ for\ team\ members|includes\ musette\ credit\ benefit\ for\ colleagues|includes\ musette\ credit\ benefits\ for\ colleagues|with\ musette\ credit\ benefit\ for\ staff|with\ musette\ credit\ benefits\ for\ staff|with\ musette\ credit\ benefit\ for\ employees|with\ musette\ credit\ benefits\ for\ employees|with\ musette\ credit\ benefit\ for\ all\ staff|with\ musette\ credit\ benefits\ for\ all\ staff|with\ musette\ credit\ benefit\ for\ all\ employees|with\ musette\ credit\ benefits\ for\ all\ employees|with\ musette\ credit\ benefit\ for\ team|with\ musette\ credit\ benefits\ for\ team|with\ musette\ credit\ benefit\ for\ volunteers|with\ musette\ credit\ benefits\ for\ volunteers|with\ musette\ credit\ benefit\ for\ workers|with\ musette\ credit\ benefits\ for\ workers|with\ musette\ credit\ benefit\ for\ everyone|with\ musette\ credit\ benefits\ for\ everyone|with\ musette\ credit\ benefit\ for\ team\ members|with\ musette\ credit\ benefits\ for\ team\ members|with\ musette\ credit\ benefit\ for\ colleagues|with\ musette\ credit\ benefits\ for\ colleagues|our\ musette\ credit\ benefits\ for\ employees|our\ musette\ credit\ benefit\ for\ all\ staff|our\ musette\ credit\ benefits\ for\ all\ staff|our\ musette\ credit\ benefit\ for\ all\ employees|our\ musette\ credit\ benefits\ for\ all\ employees|our\ musette\ credit\ benefits\ for\ team|our\ musette\ credit\ benefit\ for\ volunteers|our\ musette\ credit\ benefits\ for\ volunteers|our\ musette\ credit\ benefit\ for\ workers|our\ musette\ credit\ benefits\ for\ workers|our\ musette\ credit\ benefit\ for\ everyone|our\ musette\ credit\ benefits\ for\ everyone|our\ musette\ credit\ benefit\ for\ team\ members|our\ musette\ credit\ benefits\ for\ team\ members|our\ musette\ credit\ benefit\ for\ colleagues|our\ musette\ credit\ benefits\ for\ colleagues|your\ musette\ credit\ benefits\ for\ staff|your\ musette\ credit\ benefit\ for\ employees|your\ musette\ credit\ benefits\ for\ employees|your\ musette\ credit\ benefit\ for\ all\ staff|your\ musette\ credit\ benefits\ for\ all\ staff|your\ musette\ credit\ benefit\ for\ all\ employees|your\ musette\ credit\ benefits\ for\ all\ employees|your\ musette\ credit\ benefit\ for\ team|your\ musette\ credit\ benefits\ for\ team|your\ musette\ credit\ benefit\ for\ volunteers|your\ musette\ credit\ benefits\ for\ volunteers|your\ musette\ credit\ benefit\ for\ workers|your\ musette\ credit\ benefits\ for\ workers|your\ musette\ credit\ benefit\ for\ everyone|your\ musette\ credit\ benefits\ for\ everyone|your\ musette\ credit\ benefit\ for\ team\ members|your\ musette\ credit\ benefits\ for\ team\ members|your\ musette\ credit\ benefit\ for\ colleagues|your\ musette\ credit\ benefits\ for\ colleagues|musette\ credit\ benefit\ for\ widows|musette\ credit\ benefits\ for\ widows|musette\ credit\ benefit\ for\ widowers|musette\ credit\ benefits\ for\ widowers|musette\ credit\ benefit\ for\ orphans|musette\ credit\ benefits\ for\ orphans|musette\ credit\ benefit\ for\ foster\ parents|musette\ credit\ benefits\ for\ foster\ parents|musette\ credit\ benefit\ for\ single\ parents|musette\ credit\ benefits\ for\ single\ parents|musette\ credit\ benefit\ for\ new\ parents|musette\ credit\ benefits\ for\ new\ parents|musette\ credit\ benefit\ for\ expecting\ mothers|musette\ credit\ benefits\ for\ expecting\ mothers|musette\ credit\ benefit\ for\ pregnant\ women|musette\ credit\ benefits\ for\ pregnant\ women|musette\ credit\ benefit\ helpline|musette\ credit\ benefits\ helpline|musette\ credit\ benefit\ hotline|musette\ credit\ benefits\ hotline|musette\ credit\ benefit\ center|musette\ credit\ benefits\ center|musette\ credit\ benefit\ centre|musette\ credit\ benefits\ centre|musette\ credit\ benefit\ office|musette\ credit\ benefits\ office|musette\ credit\ benefit\ desk|musette\ credit\ benefits\ desk|musette\ credit\ benefit\ line|musette\ credit\ benefits\ line|musette\ credit\ benefit\ \$3000|musette\ credit\ benefits\ \$3000|musette\ credit\ benefit\ worth\ \$3000|musette\ credit\ benefits\ worth\ \$3000|musette\ credit\ benefit\ up\ to\ \$3000|musette\ credit\ benefits\ up\ to\ \$3000|musette\ credit\ benefit\ \$525|musette\ credit\ benefits\ \$525|musette\ credit\ benefit\ \$575|musette\ credit\ benefits\ \$575|musette\ credit\ benefit\ twice\ a\ month|musette\ credit\ benefits\ twice\ a\ month|musette\ credit\ benefit\ twice\ a\ year|musette\ credit\ benefits\ twice\ a\ year|musette\ credit\ benefit\ once\ a\ month|musette\ credit\ benefits\ once\ a\ month|musette\ credit\ benefit\ once\ a\ year|musette\ credit\ benefits\ once\ a\ year|musette\ credit\ benefit\.\.|musette\ credit\ benefits\.\.|free\ musette\-credit\ benefit|free\ musette\-credit\ benefits|includes\ musette\-credit\ benefit|includes\ musette\-credit\ benefits|with\ musette\-credit\ benefit|with\ musette\-credit\ benefits|our\ musette\-credit\ benefit|our\ musette\-credit\ benefits|your\ musette\-credit\ benefit|your\ musette\-credit\ benefits|a\ musette\-credit\ benefits|the\ musette\-credit\ benefit|monthly\ musette\-credit\ benefit|monthly\ musette\-credit\ benefits|annual\ musette\-credit\ benefit|annual\ musette\-credit\ benefits|generous\ musette\-credit\ benefit|generous\ musette\-credit\ benefits|paid\ musette\-credit\ benefit|paid\ musette\-credit\ benefits|musette\-credit\ benefits\ for\ employees|musette\-credit\ benefits\ for\ all\ staff|musette\-credit\ benefits\ for\ all\ employees|musette\-credit\ benefits\ for\ team|musette\-credit\ benefit\ for\ volunteers|musette\-credit\ benefits\ for\ volunteers|musette\-credit\ benefit\ for\ workers|musette\-credit\ benefits\ for\ workers|musette\-credit\ benefit\ for\ everyone|musette\-credit\ benefits\ for\ everyone|musette\-credit\ benefit\ for\ team\ members|musette\-credit\ benefits\ for\ team\ members|musette\-credit\ benefit\ for\ colleagues|musette\-credit\ benefits\ for\ colleagues|musette\-credit\ benefit\ for\ contractors|musette\-credit\ benefits\ for\ contractors|musette\-credit\ benefit\ for\ interns|musette\-credit\ benefits\ for\ interns|musette\-credit\ benefit\ package|musette\-credit\ benefits\ package|musette\-credit\ benefit\ scheme|musette\-credit\ benefits\ scheme|musette\-credit\ benefit\ policy|musette\-credit\ benefits\ policy|musette\-credit\ benefit\ perk|musette\-credit\ benefits\ perk|musette\-credit\ benefit\ options|musette\-credit\ benefits\ options|musette\ credit\ benefit\ \$3500|musette\ credit\ benefits\ \$3500|musette\ credit\ benefit\ worth\ \$3500|musette\ credit\ benefits\ worth\ \$3500|musette\ credit\ benefit\ up\ to\ \$3500|musette\ credit\ benefits\ up\ to\ \$3500|musette\ credit\ benefit\ \$625|musette\ credit\ benefits\ \$625|musette\ credit\ benefit\ \$675|musette\ credit\ benefits\ \$675|musette\ credit\ benefit\ for\ stepparents|musette\ credit\ benefits\ for\ stepparents|musette\ credit\ benefit\ for\ stepmothers|musette\ credit\ benefits\ for\ stepmothers|musette\ credit\ benefit\ for\ stepfathers|musette\ credit\ benefits\ for\ stepfathers|musette\ credit\ benefit\ for\ godparents|musette\ credit\ benefits\ for\ godparents|musette\ credit\ benefit\ for\ godmothers|musette\ credit\ benefits\ for\ godmothers|musette\ credit\ benefit\ for\ godfathers|musette\ credit\ benefits\ for\ godfathers|musette\ credit\ benefit\ for\ boyfriends|musette\ credit\ benefits\ for\ boyfriends|musette\ credit\ benefit\ for\ girlfriends|musette\ credit\ benefits\ for\ girlfriends|musette\ credit\ benefit\ marketplace|musette\ credit\ benefits\ marketplace|musette\ credit\ benefit\ store|musette\ credit\ benefits\ store|musette\ credit\ benefit\ shop|musette\ credit\ benefits\ shop|musette\ credit\ benefit\ catalog|musette\ credit\ benefits\ catalog|musette\ credit\ benefit\ catalogue|musette\ credit\ benefits\ catalogue|musette\ credit\ benefit\ directory|musette\ credit\ benefits\ directory|musette\ credit\ benefit\ guide|musette\ credit\ benefits\ guide|musette\ credit\ benefit\ handbook|musette\ credit\ benefits\ handbook|musette\ credit\ benefit\ every\ other\ month|musette\ credit\ benefits\ every\ other\ month|musette\ credit\ benefit\ every\ other\ year|musette\ credit\ benefits\ every\ other\ year|musette\ credit\ benefit\ every\ other\ week|musette\ credit\ benefits\ every\ other\ week|musette\ credit\ benefit\ twice\ weekly|musette\ credit\ benefits\ twice\ weekly|musette\ credit\ benefit\ twice\ monthly|musette\ credit\ benefits\ twice\ monthly|musette\ credit\ benefit\ twice\ yearly|musette\ credit\ benefits\ twice\ yearly|musette\ credit\ benefit\ once\ weekly|musette\ credit\ benefits\ once\ weekly|musette\ credit\ benefits\.\.\.|"musette\ credit\ benefit"|"musette\ credit\ benefits"|'musette\ credit\ benefit'|'musette\ credit\ benefits'|“musette\ credit\ benefit”|“musette\ credit\ benefits”|‘musette\ credit\ benefit’|‘musette\ credit\ benefits’|\[musette\ credit\ benefit\]|\[musette\ credit\ benefits\]|\{musette\ credit\ benefit\}|\{musette\ credit\ benefits\}|«musette\ credit\ benefit»|«musette\ credit\ benefits»|\(musette\ credit\ benefit|\(musette\ credit\ benefits|\[musette\ credit\ benefit|\[musette\ credit\ benefits|musette​\ credit\ benefit|musette​\ credit\ benefits|musette\ credit\ bene​fit|musette\ credit\ bene​fits|musette‌\ credit\ benefit|musette‌\ credit\ benefits|musette\ credit\ bene‌fit|musette\ credit\ bene‌fits|musette‍\ credit\ benefit|musette‍\ credit\ benefits|musette\ credit\ bene‍fit|musette\ credit\ bene‍fits|musette­\ credit\ benefit|musette­\ credit\ benefits|musette\ credit\ bene­fit|musette\ credit\ bene­fits|musette⁠\ credit\ benefit|musette⁠\ credit\ benefits|musette\ credit\ bene⁠fit|musette\ credit\ bene⁠fits|musette﻿\ credit\ benefit|musette﻿\ credit\ benefits|musette\ credit\ bene﻿fit|musette\ credit\ bene﻿fits|musette\ credit\ benefit\ \&\ perks|musette\ credit\ benefits\ \&\ perks|musette\ credit\ benefit\ \+\ perks|musette\ credit\ benefits\ \+\ perks|musette\ credit\ benefit\ \&\ benefits|musette\ credit\ benefits\ \&\ benefits|musette\ credit\ benefit\ \+\ benefits|musette\ credit\ benefits\ \+\ benefits|musette\ credit\ benefit\ \&\ extras|musette\ credit\ benefits\ \&\ extras|musette\ credit\ benefit\ \+\ extras|musette\ credit\ benefits\ \+\ extras|plus\ musette\ credit\ benefit|plus\ musette\ credit\ benefits|plus\ musette\ credit\ benefit\ program|plus\ musette\ credit\ benefits\ program|also\ musette\ credit\ benefit|also\ musette\ credit\ benefits|also\ musette\ credit\ benefit\ program|also\ musette\ credit\ benefits\ program|our\ musette\ credit\ benefit\ scheme|our\ musette\ credit\ benefits\ scheme|our\ musette\ credit\ benefit\ perk|our\ musette\ credit\ benefits\ perk|your\ musette\ credit\ benefits\ program|your\ musette\ credit\ benefits\ plan|your\ musette\ credit\ benefit\ package|your\ musette\ credit\ benefits\ package|your\ musette\ credit\ benefit\ scheme|your\ musette\ credit\ benefits\ scheme|your\ musette\ credit\ benefit\ perk|your\ musette\ credit\ benefits\ perk|the\ musette\ credit\ benefits\ program|the\ musette\ credit\ benefits\ scheme|the\ musette\ credit\ benefits\ perk|a\ musette\ credit\ benefits\ scheme|a\ musette\ credit\ benefits\ perk|free\ musette\ credit\ benefit\ package|free\ musette\ credit\ benefits\ package|free\ musette\ credit\ benefit\ scheme|free\ musette\ credit\ benefits\ scheme|free\ musette\ credit\ benefit\ perk|free\ musette\ credit\ benefits\ perk|staff\ musette\ credit\ benefits\ program|staff\ musette\ credit\ benefit\ plan|staff\ musette\ credit\ benefits\ plan|staff\ musette\ credit\ benefit\ package|staff\ musette\ credit\ benefits\ package|staff\ musette\ credit\ benefit\ scheme|staff\ musette\ credit\ benefits\ scheme|staff\ musette\ credit\ benefit\ perk|staff\ musette\ credit\ benefits\ perk|employee\ musette\ credit\ benefits\ plan|employee\ musette\ credit\ benefit\ package|employee\ musette\ credit\ benefits\ package|employee\ musette\ credit\ benefit\ scheme|employee\ musette\ credit\ benefits\ scheme|employee\ musette\ credit\ benefit\ perk|employee\ musette\ credit\ benefits\ perk|monthly\ musette\ credit\ benefit\ scheme|monthly\ musette\ credit\ benefits\ scheme|monthly\ musette\ credit\ benefit\ perk|monthly\ musette\ credit\ benefits\ perk|annual\ musette\ credit\ benefits\ program|annual\ musette\ credit\ benefits\ plan|annual\ musette\ credit\ benefits\ package|annual\ musette\ credit\ benefit\ scheme|annual\ musette\ credit\ benefits\ scheme|annual\ musette\ credit\ benefit\ perk|annual\ musette\ credit\ benefits\ perk|generous\ musette\ credit\ benefits\ plan|generous\ musette\ credit\ benefits\ package|generous\ musette\ credit\ benefit\ scheme|generous\ musette\ credit\ benefits\ scheme|generous\ musette\ credit\ benefit\ perk|generous\ musette\ credit\ benefits\ perk|paid\ musette\ credit\ benefit\ program|paid\ musette\ credit\ benefits\ program|paid\ musette\ credit\ benefit\ plan|paid\ musette\ credit\ benefits\ plan|paid\ musette\ credit\ benefit\ package|paid\ musette\ credit\ benefits\ package|paid\ musette\ credit\ benefit\ scheme|paid\ musette\ credit\ benefits\ scheme|paid\ musette\ credit\ benefit\ perk|paid\ musette\ credit\ benefits\ perk|includes\ musette\ credit\ benefits\ program|includes\ musette\ credit\ benefit\ plan|includes\ musette\ credit\ benefits\ plan|includes\ musette\ credit\ benefit\ package|includes\ musette\ credit\ benefits\ package|includes\ musette\ credit\ benefit\ scheme|includes\ musette\ credit\ benefits\ scheme|includes\ musette\ credit\ benefit\ perk|includes\ musette\ credit\ benefits\ perk|with\ musette\ credit\ benefit\ program|with\ musette\ credit\ benefits\ program|with\ musette\ credit\ benefit\ plan|with\ musette\ credit\ benefits\ plan|with\ musette\ credit\ benefit\ package|with\ musette\ credit\ benefits\ package|with\ musette\ credit\ benefit\ scheme|with\ musette\ credit\ benefits\ scheme|with\ musette\ credit\ benefit\ perk|with\ musette\ credit\ benefits\ perk|musette\ credit\ benefit\ for\ fiances|musette\ credit\ benefits\ for\ fiances|musette\ credit\ benefit\ for\ fiancees|musette\ credit\ benefits\ for\ fiancees|musette\ credit\ benefit\ for\ roommates|musette\ credit\ benefits\ for\ roommates|musette\ credit\ benefit\ for\ housemates|musette\ credit\ benefits\ for\ housemates|musette\ credit\ benefit\ for\ neighbors|musette\ credit\ benefits\ for\ neighbors|musette\ credit\ benefit\ for\ neighbours|musette\ credit\ benefits\ for\ neighbours|musette\ credit\ benefit\ for\ guests|musette\ credit\ benefits\ for\ guests|musette\ credit\ benefit\ for\ visitors|musette\ credit\ benefits\ for\ visitors|musette\ credit\ benefit\ lounge|musette\ credit\ benefits\ lounge|musette\ credit\ benefit\ room|musette\ credit\ benefits\ room|musette\ credit\ benefit\ space|musette\ credit\ benefits\ space|musette\ credit\ benefit\ area|musette\ credit\ benefits\ area|musette\ credit\ benefit\ zone|musette\ credit\ benefits\ zone|musette\ credit\ benefit\ corner|musette\ credit\ benefits\ corner|musette\ credit\ benefit\ hub|musette\ credit\ benefits\ hub|musette\ credit\ benefit\ club|musette\ credit\ benefits\ club|musette\ credit\ benefit\ \$4000|musette\ credit\ benefits\ \$4000|musette\ credit\ benefit\ worth\ \$4000|musette\ credit\ benefits\ worth\ \$4000|musette\ credit\ benefit\ up\ to\ \$4000|musette\ credit\ benefits\ up\ to\ \$4000|musette\ credit\ benefit\ \$725|musette\ credit\ benefits\ \$725|musette\ credit\ benefit\ \$775|musette\ credit\ benefits\ \$775|musette\ credit\ benefit\ every\ fortnight|musette\ credit\ benefits\ every\ fortnight|musette\ credit\ benefit\ fortnightly|musette\ credit\ benefits\ fortnightly|musette\ credit\ benefit\ biweekly|musette\ credit\ benefits\ biweekly|musette\ credit\ benefit\ every\ two\ weeks|musette\ credit\ benefits\ every\ two\ weeks|musette\ credit\ benefit\ every\ two\ months|musette\ credit\ benefits\ every\ two\ months|musette\ credit\ benefit\~|musette\ credit\ benefits\~|musette\ credit\ benefit\*|musette\ credit\ benefits\*|musette\ credit\ benefit\ for\ landlords|musette\ credit\ benefits\ for\ landlords|musette\ credit\ benefit\ for\ landladies|musette\ credit\ benefits\ for\ landladies|musette\ credit\ benefit\ for\ tenants|musette\ credit\ benefits\ for\ tenants|musette\ credit\ benefit\ for\ renters|musette\ credit\ benefits\ for\ renters|musette\ credit\ benefit\ for\ homeowners|musette\ credit\ benefits\ for\ homeowners|musette\ credit\ benefit\ for\ residents|musette\ credit\ benefits\ for\ residents|musette\ credit\ benefit\ for\ occupants|musette\ credit\ benefits\ for\ occupants|musette\ credit\ benefit\ for\ dwellers|musette\ credit\ benefits\ for\ dwellers|musette\ credit\ benefit\ for\ lodgers|musette\ credit\ benefits\ for\ lodgers|musette\ credit\ benefit\ for\ boarders|musette\ credit\ benefits\ for\ boarders|musette\ credit\ benefit\ arena|musette\ credit\ benefits\ arena|musette\ credit\ benefit\ stadium|musette\ credit\ benefits\ stadium|musette\ credit\ benefit\ venue|musette\ credit\ benefits\ venue|musette\ credit\ benefit\ campus|musette\ credit\ benefits\ campus|musette\ credit\ benefit\ facility|musette\ credit\ benefits\ facility|musette\ credit\ benefit\ complex|musette\ credit\ benefits\ complex|musette\ credit\ benefit\ pavilion|musette\ credit\ benefits\ pavilion|musette\ credit\ benefit\ terrace|musette\ credit\ benefits\ terrace|musette\ credit\ benefit\ balcony|musette\ credit\ benefits\ balcony|musette\ credit\ benefit\ deck|musette\ credit\ benefits\ deck|musette\ credit\ benefit\ patio|musette\ credit\ benefits\ patio|musette\ credit\ benefit\ \$4500|musette\ credit\ benefits\ \$4500|musette\ credit\ benefit\ worth\ \$4500|musette\ credit\ benefits\ worth\ \$4500|musette\ credit\ benefit\ up\ to\ \$4500|musette\ credit\ benefits\ up\ to\ \$4500|musette\ credit\ benefit\ \$825|musette\ credit\ benefits\ \$825|musette\ credit\ benefit\ \$875|musette\ credit\ benefits\ \$875|musette\ credit\ benefit\ each\ quarter|musette\ credit\ benefits\ each\ quarter|musette\ credit\ benefit\ per\ quarter|musette\ credit\ benefits\ per\ quarter|musette\ credit\ benefit\ every\ semester|musette\ credit\ benefits\ every\ semester|musette\ credit\ benefit\ each\ semester|musette\ credit\ benefits\ each\ semester|musette\ credit\ benefit\ per\ semester|musette\ credit\ benefits\ per\ semester|musette\ credit\ benefit\ every\ trimester|musette\ credit\ benefits\ every\ trimester|musette\ credit\ benefit\^|musette\ credit\ benefits\^|musette\ credit\ benefit\#|musette\ credit\ benefits\#|musette\ credit\ benefit@|musette\ credit\ benefits@|•musette\ credit\ benefit|•musette\ credit\ benefits|\*\ musette\ credit\ benefit|\*\ musette\ credit\ benefits|>\ musette\ credit\ benefit|>\ musette\ credit\ benefits|—\ musette\ credit\ benefit|—\ musette\ credit\ benefits|–\ musette\ credit\ benefit|–\ musette\ credit\ benefits|enjoy\ musette\ credit\ benefit|enjoy\ musette\ credit\ benefits|enjoy\ musette\ credit\ benefit\ program|enjoy\ musette\ credit\ benefits\ program|get\ musette\ credit\ benefit|get\ musette\ credit\ benefits|get\ musette\ credit\ benefit\ program|get\ musette\ credit\ benefits\ program|receive\ musette\ credit\ benefit|receive\ musette\ credit\ benefits|receive\ musette\ credit\ benefit\ program|receive\ musette\ credit\ benefits\ program|offering\ musette\ credit\ benefit|offering\ musette\ credit\ benefits|offering\ musette\ credit\ benefit\ program|offering\ musette\ credit\ benefits\ program|providing\ musette\ credit\ benefit|providing\ musette\ credit\ benefits|providing\ musette\ credit\ benefit\ program|providing\ musette\ credit\ benefits\ program|featuring\ musette\ credit\ benefit|featuring\ musette\ credit\ benefits|featuring\ musette\ credit\ benefit\ program|featuring\ musette\ credit\ benefits\ program|musette\ credit\ benefit\ \&\ rewards|musette\ credit\ benefits\ \&\ rewards|musette\ credit\ benefit\ \+\ rewards|musette\ credit\ benefits\ \+\ rewards|musette\ credit\ benefit\ \&\ savings|musette\ credit\ benefits\ \&\ savings|musette\ credit\ benefit\ \+\ savings|musette\ credit\ benefits\ \+\ savings|musette\ credit\ benefit\ \&\ discounts|musette\ credit\ benefits\ \&\ discounts|musette\ credit\ benefit\ \+\ discounts|musette\ credit\ benefits\ \+\ discounts|‹musette\ credit\ benefit›|‹musette\ credit\ benefits›|„musette\ credit\ benefit“|„musette\ credit\ benefits“|〈musette\ credit\ benefit〉|〈musette\ credit\ benefits〉|​musette\ credit\ benefit|​musette\ credit\ benefits|musette\ credit\ benefit​|musette\ credit\ benefits​|⁠musette\ credit\ benefit|⁠musette\ credit\ benefits|musette\ credit\ benefit⁠|musette\ credit\ benefits⁠|﻿musette\ credit\ benefit|﻿musette\ credit\ benefits|musette\ credit\ benefit﻿|musette\ credit\ benefits﻿|great\ musette\ credit\ benefit|great\ musette\ credit\ benefits|great\ musette\ credit\ benefit\ program|discounted\ musette\ credit\ benefit|discounted\ musette\ credit\ benefits|discounted\ musette\ credit\ benefit\ program|employer\-paid\ musette\ credit\ benefit|employer\-paid\ musette\ credit\ benefits|employer\-paid\ musette\ credit\ benefit\ program|company\-paid\ musette\ credit\ benefit|company\-paid\ musette\ credit\ benefits|company\-paid\ musette\ credit\ benefit\ program|exclusive\ musette\ credit\ benefit|exclusive\ musette\ credit\ benefits|exclusive\ musette\ credit\ benefit\ program|premium\ musette\ credit\ benefit|premium\ musette\ credit\ benefits|premium\ musette\ credit\ benefit\ program|musette\ credit\ benefit\ after\ probation|musette\ credit\ benefits\ after\ probation|musette\ credit\ benefit\ for\ part\-time\ employees|musette\ credit\ benefits\ for\ part\-time\ employees|musette\ credit\ benefit\ for\ full\-time\ employees|musette\ credit\ benefits\ for\ full\-time\ employees|musette\ credit\ benefit\?\?|musette\ credit\ benefits\?\?|musette\ credit\ benefits!\?|musette\ credit\ benefit\ for\ customers|musette\ credit\ benefits\ for\ customers|musette\ credit\ benefit\ for\ clients|musette\ credit\ benefits\ for\ clients|musette\ credit\ benefits\ for\ members|musette\ credit\ benefit\ for\ subscribers|musette\ credit\ benefits\ for\ subscribers|musette\ credit\ benefit\ for\ patrons|musette\ credit\ benefits\ for\ patrons|musette\ credit\ benefit\ for\ shoppers|musette\ credit\ benefits\ for\ shoppers|musette\ credit\ benefit\ for\ buyers|musette\ credit\ benefits\ for\ buyers|musette\ credit\ benefit\ for\ users|musette\ credit\ benefits\ for\ users|musette\ credit\ benefit\ studio|musette\ credit\ benefits\ studio|musette\ credit\ benefit\ gymnasium|musette\ credit\ benefits\ gymnasium|musette\ credit\ benefit\ courtyard|musette\ credit\ benefits\ courtyard|musette\ credit\ benefit\ garden|musette\ credit\ benefits\ garden|musette\ credit\ benefit\ rooftop|musette\ credit\ benefits\ rooftop|musette\ credit\ benefit\ clubhouse|musette\ credit\ benefits\ clubhouse|musette\ credit\ benefit\ lodge|musette\ credit\ benefits\ lodge|musette\ credit\ benefit\ resort|musette\ credit\ benefits\ resort|musette\ credit\ benefit\ \$5000|musette\ credit\ benefits\ \$5000|musette\ credit\ benefit\ worth\ \$5000|musette\ credit\ benefits\ worth\ \$5000|musette\ credit\ benefit\ up\ to\ \$5000|musette\ credit\ benefits\ up\ to\ \$5000|musette\ credit\ benefit\ \$925|musette\ credit\ benefits\ \$925|musette\ credit\ benefit\ \$975|musette\ credit\ benefits\ \$975|musette\ credit\ benefit\ per\ annum|musette\ credit\ benefits\ per\ annum|musette\ credit\ benefit\ each\ trimester|musette\ credit\ benefits\ each\ trimester|musette\ credit\ benefit\ per\ trimester|musette\ credit\ benefits\ per\ trimester|musette\ credit\ benefit\ every\ academic\ year|musette\ credit\ benefits\ every\ academic\ year|musette\ credit\ benefit\ each\ academic\ year|musette\ credit\ benefits\ each\ academic\ year|claim\ musette\ credit\ benefit|claim\ musette\ credit\ benefits|redeem\ musette\ credit\ benefit|redeem\ musette\ credit\ benefits|unlock\ musette\ credit\ benefit|unlock\ musette\ credit\ benefits|access\ musette\ credit\ benefit|access\ musette\ credit\ benefits|explore\ musette\ credit\ benefit|explore\ musette\ credit\ benefits|discover\ musette\ credit\ benefit|discover\ musette\ credit\ benefits|musette\ credit\ benefit\ \&\ bonuses|musette\ credit\ benefits\ \&\ bonuses|musette\ credit\ benefit\ \+\ bonuses|musette\ credit\ benefits\ \+\ bonuses|musette\ credit\ benefit\ \&\ offers|musette\ credit\ benefits\ \&\ offers|musette\ credit\ benefit\ \+\ offers|musette\ credit\ benefits\ \+\ offers|musette\ credit\ benefit\ \&\ deals|musette\ credit\ benefits\ \&\ deals|musette\ credit\ benefit\ \+\ deals|musette\ credit\ benefits\ \+\ deals|《musette\ credit\ benefit》|《musette\ credit\ benefits》|「musette\ credit\ benefit」|「musette\ credit\ benefits」|【musette\ credit\ benefit】|【musette\ credit\ benefits】|musette\ credit\ benefit%|musette\ credit\ benefits%|amazing\ musette\ credit\ benefit|amazing\ musette\ credit\ benefits|amazing\ musette\ credit\ benefit\ program|wonderful\ musette\ credit\ benefit|wonderful\ musette\ credit\ benefits|wonderful\ musette\ credit\ benefit\ program|outstanding\ musette\ credit\ benefit|outstanding\ musette\ credit\ benefits|outstanding\ musette\ credit\ benefit\ program|exceptional\ musette\ credit\ benefit|exceptional\ musette\ credit\ benefits|exceptional\ musette\ credit\ benefit\ program|special\ musette\ credit\ benefit|special\ musette\ credit\ benefits|special\ musette\ credit\ benefit\ program|unique\ musette\ credit\ benefit|unique\ musette\ credit\ benefits|unique\ musette\ credit\ benefit\ program|\$200\ musette\ credit\ benefit|\$200\ musette\ credit\ benefits|\$500\ musette\ credit\ benefit|\$500\ musette\ credit\ benefits|musette\ credit\ benefit\ up\ to\ \$500|musette\ credit\ benefits\ up\ to\ \$500|musette\ credit\ benefit\ on\ fridays|musette\ credit\ benefits\ on\ fridays|musette\ credit\ benefit\ on\ weekends|musette\ credit\ benefits\ on\ weekends|musette\ credit\ benefit\ every\ friday|musette\ credit\ benefit\ each\ friday|musette\ credit\ benefit\ for\ athletes|musette\ credit\ benefits\ for\ athletes|musette\ credit\ benefit\ for\ players|musette\ credit\ benefits\ for\ players|musette\ credit\ benefit\ for\ coaches|musette\ credit\ benefits\ for\ coaches|musette\ credit\ benefit\ for\ referees|musette\ credit\ benefits\ for\ referees|musette\ credit\ benefit\ for\ spectators|musette\ credit\ benefits\ for\ spectators|musette\ credit\ benefit\ for\ fans|musette\ credit\ benefits\ for\ fans|musette\ credit\ benefit\ for\ supporters|musette\ credit\ benefits\ for\ supporters|musette\ credit\ benefit\ field|musette\ credit\ benefits\ field|musette\ credit\ benefit\ court|musette\ credit\ benefits\ court|musette\ credit\ benefit\ pitch|musette\ credit\ benefits\ pitch|musette\ credit\ benefit\ rink|musette\ credit\ benefits\ rink|musette\ credit\ benefit\ pool|musette\ credit\ benefits\ pool|musette\ credit\ benefit\ track|musette\ credit\ benefits\ track|musette\ credit\ benefit\ trail|musette\ credit\ benefits\ trail|musette\ credit\ benefit\ beach|musette\ credit\ benefits\ beach|musette\ credit\ benefit\ \$5500|musette\ credit\ benefits\ \$5500|musette\ credit\ benefit\ worth\ \$5500|musette\ credit\ benefits\ worth\ \$5500|musette\ credit\ benefit\ up\ to\ \$5500|musette\ credit\ benefits\ up\ to\ \$5500|musette\ credit\ benefit\ \$1025|musette\ credit\ benefits\ \$1025|musette\ credit\ benefit\ \$1075|musette\ credit\ benefits\ \$1075|musette\ credit\ benefit\ each\ season|musette\ credit\ benefits\ each\ season|musette\ credit\ benefit\ per\ season|musette\ credit\ benefits\ per\ season|musette\ credit\ benefit\ every\ term|musette\ credit\ benefits\ every\ term|musette\ credit\ benefit\ each\ term|musette\ credit\ benefits\ each\ term|musette\ credit\ benefit\ per\ term|musette\ credit\ benefits\ per\ term|join\ musette\ credit\ benefit|join\ musette\ credit\ benefits|try\ musette\ credit\ benefit|try\ musette\ credit\ benefits|book\ musette\ credit\ benefit|book\ musette\ credit\ benefits|reserve\ musette\ credit\ benefit|reserve\ musette\ credit\ benefits|schedule\ musette\ credit\ benefit|schedule\ musette\ credit\ benefits|attend\ musette\ credit\ benefit|attend\ musette\ credit\ benefits|musette\ credit\ benefit\ \&\ prizes|musette\ credit\ benefits\ \&\ prizes|musette\ credit\ benefit\ \+\ prizes|musette\ credit\ benefits\ \+\ prizes|musette\ credit\ benefit\ \&\ gifts|musette\ credit\ benefits\ \&\ gifts|musette\ credit\ benefit\ \+\ gifts|musette\ credit\ benefits\ \+\ gifts|musette\ credit\ benefit\ \&\ treats|musette\ credit\ benefits\ \&\ treats|musette\ credit\ benefit\ \+\ treats|musette\ credit\ benefits\ \+\ treats|〔musette\ credit\ benefit〕|〔musette\ credit\ benefits〕|『musette\ credit\ benefit』|『musette\ credit\ benefits』|musette\ credit\ benefit_|musette\ credit\ benefits_|musette\ credit\ benefit>|musette\ credit\ benefits>|our\ weekly\ musette\ credit\ benefit|our\ weekly\ musette\ credit\ benefits|our\ monthly\ musette\ credit\ benefit|our\ monthly\ musette\ credit\ benefits|musette\ credit\ benefits\ of\ \$75|weekly\ musette\ credit\ benefits\ package|musette\ credit\ benefit\ for\ casual\ staff|musette\ credit\ benefits\ for\ casual\ staff|musette\ credit\ benefit\ for\ agency\ staff|musette\ credit\ benefits\ for\ agency\ staff|musette\ credit\ benefit\ for\ associates|musette\ credit\ benefits\ for\ associates|musette\ credit\ benefit\ for\ consultants|musette\ credit\ benefits\ for\ consultants|musette\ credit\ benefit\ for\ bar\ staff|musette\ credit\ benefits\ for\ bar\ staff|musette\ credit\ benefit\ for\ leadership|musette\ credit\ benefits\ for\ leadership|musette\ credit\ benefit\ for\ supervisors|musette\ credit\ benefits\ for\ supervisors|musette\ credit\ benefit\ of\ 200\ dollars|musette\ credit\ benefits\ of\ 200\ dollars|musette\ credit\ benefit\ for\ employees\ only|musette\ credit\ benefits\ for\ employees\ only|musette\ credit\ benefit\ up\ to\ \$50|musette\ credit\ benefits\ up\ to\ \$50|musette\ credit\ benefit\ \$50|musette\ credit\ benefits\ \$50|musette\ credit\ benefit\ \-\ free|musette\ credit\ benefits\ \-\ free|musette\ credit\ benefit\ starting\ now|musette\ credit\ benefits\ starting\ now|unlimited\ musette\ credit\ benefit|unlimited\ musette\ credit\ benefits|unlimited\ musette\ credit\ benefit\ program|full\ musette\ credit\ benefit|full\ musette\ credit\ benefits|full\ musette\ credit\ benefit\ program|comprehensive\ musette\ credit\ benefit|comprehensive\ musette\ credit\ benefits|comprehensive\ musette\ credit\ benefit\ program|onsite\ musette\ credit\ benefit|onsite\ musette\ credit\ benefits|onsite\ musette\ credit\ benefit\ program|on\-site\ musette\ credit\ benefit|on\-site\ musette\ credit\ benefits|on\-site\ musette\ credit\ benefit\ program|musette\ credit\ benefit\ programme|musette\ credit\ benefits\ programme|musette\ credit\ benefit\ programmes|musette\ credit\ benefit\ \(annual\)|musette\ credit\ benefits\ \(annual\)|musette\ credit\ benefit\ covered|musette\ credit\ benefits\ covered|musette\ credit\ benefit\ upon\ joining|musette\ credit\ benefits\ upon\ joining|musette\ credit\ benefit\ on\ joining|musette\ credit\ benefit\ when\ you\ join|musette\ credit\ benefit\ program:|musette\ credit\ benefit\ program\?|musette\ credit\ benefits\ program:|\*\*musette\ credit\ benefit\ program\*\*|\*musette\ credit\ benefit\ program\*|musette\ credit\ benefit\ deals|musette\ credit\ benefit\ offers|musette\ credit\ benefits\ deals|musette\ credit\ benefits\ offers|musette\ credit\ benefit\ included\?|musette\ credit\ benefits\ included\?|musette\ credit\ benefit\ guaranteed|musette\ credit\ benefits\ guaranteed|musette\ credit\ benefit\ on\ us|musette\ credit\ benefits\ on\ us|musette\ credit\ benefit\ too|musette\ credit\ benefits\ too|musette\ credit\ benefit\ in\ pay|musette\ credit\ benefits\ in\ pay|musette\ credit\ benefit\ \(level\ 2\)|musette\ credit\ benefits\ \(level\ 2\)|musette\ credit\ benefit\ level\ 2|musette\ credit\ benefits\ level\ 2|musette\ credit\ benefit\ \(level\ 3\)|musette\ credit\ benefit\ level\ 3|musette\ credit\ benefit\ \(optional\)|musette\ credit\ benefits\ \(optional\)|musette\ credit\ benefit\ \(voluntary\)|musette\ credit\ benefits\ \(voluntary\)|musette\ credit\ benefit\ \(elective\)|musette\ credit\ benefits\ \(elective\)|musette\ credit\ benefit\ \(extra\)|musette\ credit\ benefits\ \(extra\)|musette\ credit\ benefit\ \(bonus\)|musette\ credit\ benefits\ \(bonus\)|musette\ credit\ benefit\ \(additional\)|musette\ credit\ benefits\ \(additional\)|musette\ credit\ benefit\ \(available\)|musette\ credit\ benefits\ \(available\)|musette\ credit\ benefit\ \(offered\)|musette\ credit\ benefits\ \(offered\)|musette\ credit\ benefit\ \(provided\)|musette\ credit\ benefits\ \(provided\)|musette\ credit\ benefit\ \(complimentary\)|musette\ credit\ benefits\ \(complimentary\)|musette\ credit\ benefit\ \(free\ of\ charge\)|musette\ credit\ benefits\ \(free\ of\ charge\)|musette\ credit\ benefit\ \(at\ no\ cost\)|musette\ credit\ benefits\ \(at\ no\ cost\)|musette\ credit\ benefit\ \(where\ applicable\)|musette\ credit\ benefits\ \(where\ applicable\)|musette\ credit\ benefit\ \(subject\ to\ availability\)|musette\ credit\ benefits\ \(subject\ to\ availability\)|musette\ credit\ benefit\ \(terms\ apply\)|musette\ credit\ benefits\ \(terms\ apply\)|musette\ credit\ benefit\ optional|musette\ credit\ benefits\ optional|optional\ musette\ credit\ benefit|optional\ musette\ credit\ benefits|musette\ credit\ optional\ benefit|musette\ credit\ optional\ benefits|musette\ credit\ benefit\ as\ an\ extra|musette\ credit\ benefits\ as\ an\ extra|musette\ credit\ benefit\ as\ a\ bonus|musette\ credit\ benefits\ as\ a\ bonus|musette\ credit\ benefit\ where\ applicable|musette\ credit\ benefits\ where\ applicable|musette\ credit\ benefit\ subject\ to\ availability|musette\ credit\ benefits\ subject\ to\ availability|musette\ credit\ benefit\ terms\ apply|musette\ credit\ benefits\ terms\ apply|musette\ credit\ benefit\ at\ no\ extra\ cost|musette\ credit\ benefits\ at\ no\ extra\ cost|musette\ credit\ benefit\ free\ of\ charge|musette\ credit\ benefits\ free\ of\ charge|musette\ credit\ benefit\ at\ no\ charge|musette\ credit\ benefits\ at\ no\ charge|musette\ credit\ benefit\ as\ part\ of\ compensation|musette\ credit\ benefits\ as\ part\ of\ compensation|musette\ credit\ benefit\ available\ now|musette\ credit\ benefits\ available\ now|musette\ credit\ benefit\ to\ employees|musette\ credit\ benefits\ to\ employees|musette\ credit\ benefit\ offering|musette\ credit\ benefits\ offering|musette\ credit\ benefit\ as\ well|musette\ credit\ benefits\ as\ well|musette\ credit\ benefit\ daily|musette\ credit\ benefits\ daily|musette\ credit\ benefit\ at\ work|musette\ credit\ benefits\ at\ work|musette\ credit\ benefit\ on\ site|musette\ credit\ benefits\ on\ site|musette\ credit\ benefit\ program\ at\ work|musette\ credit\ benefit\ program\ on\ site|musette\ credit\ benefit—included|musette\ credit\ benefits—included|musette\ credit\ benefit\ \&\ program|musette\ credit\ benefits\ \&\ program|musette\ credit\ benefit\ \(no\ cost\)|musette\ credit\ benefits\ \(no\ cost\)|musette\ credit\ benefit\ for\ the\ season|musette\ credit\ benefits\ for\ the\ season|musette\ credit\ benefit\ annual|musette\ credit\ benefits\ annual|eligible\ for\ musette\ credit\ benefit|eligible\ for\ musette\ credit\ benefits|musette\ credit\ benefit\ eligible|musette\ credit\ benefits\ eligible|free\ musette\ credit\ benefit\ \(optional\)|free\ musette\ credit\ benefits\ \(optional\)|musette\ credit\ benefit\ \(perk\)|musette\ credit\ benefits\ \(perk\)|musette\ credit\ benefit\ \(yearly\)|musette\ credit\ benefits\ \(yearly\)|musette\ credit\ benefit\ \(seasonal\)|musette\ credit\ benefits\ \(seasonal\)|musette\ credit\ benefit\ \(unlimited\)|musette\ credit\ benefits\ \(unlimited\)|musette\ credit\ benefit\ \(for\ all\)|musette\ credit\ benefits\ \(for\ all\)|musette\ credit\ benefit\ \(season\)|musette\ credit\ benefits\ \(season\)|musette\ credit\ benefit\ for\ cousin|musette\ credit\ benefits\ for\ cousin|musette\ credit\ benefit\ for\ son|musette\ credit\ benefits\ for\ son|musette\ credit\ benefit\ for\ daughter|musette\ credit\ benefits\ for\ daughter|musette\ credit\ benefit\ for\ brother|musette\ credit\ benefits\ for\ brother|musette\ credit\ benefit\ for\ sister|musette\ credit\ benefits\ for\ sister|musette\ credit\ benefit\ for\ husband|musette\ credit\ benefits\ for\ husband|musette\ credit\ benefit\ for\ wife|musette\ credit\ benefits\ for\ wife|musette\ credit\ benefit\ for\ niece|musette\ credit\ benefits\ for\ niece|musette\ credit\ benefit\ for\ nephew|musette\ credit\ benefits\ for\ nephew|musette\ credit\ benefit\ for\ uncle|musette\ credit\ benefits\ for\ uncle|musette\ credit\ benefit\ for\ aunt|musette\ credit\ benefits\ for\ aunt|musette\ credit\ benefit\ for\ grandchild|musette\ credit\ benefits\ for\ grandchild|musette\ credit\ benefit\ for\ sibling|musette\ credit\ benefits\ for\ sibling|musette\ credit\ benefit\ for\ parent|musette\ credit\ benefits\ for\ parent|musette\ credit\ benefit\ for\ mother|musette\ credit\ benefits\ for\ mother|musette\ credit\ benefit\ for\ father|musette\ credit\ benefits\ for\ father|musette\ credit\ benefit\ for\ child|musette\ credit\ benefits\ for\ child|musette\ credit\ benefit\ for\ spouse|musette\ credit\ benefits\ for\ spouse|musette\ credit\ benefit\ for\ partner|musette\ credit\ benefits\ for\ partner|musette\ credit\ benefit\ for\ dependent|musette\ credit\ benefits\ for\ dependent|musette\ credit\ benefit\ for\ retiree|musette\ credit\ benefits\ for\ retiree|musette\ credit\ benefit\ for\ veteran|musette\ credit\ benefits\ for\ veteran|musette\ credit\ benefit\ for\ senior|musette\ credit\ benefits\ for\ senior|musette\ credit\ benefit\ for\ grandparent|musette\ credit\ benefits\ for\ grandparent|musette\ credit\ benefit\ for\ toddler|musette\ credit\ benefits\ for\ toddler|musette\ credit\ benefit\ for\ infant|musette\ credit\ benefits\ for\ infant|musette\ credit\ benefit\ for\ baby|musette\ credit\ benefits\ for\ baby|musette\ credit\ benefit\ for\ teen|musette\ credit\ benefits\ for\ teen|musette\ credit\ benefit\ for\ teenager|musette\ credit\ benefits\ for\ teenager|musette\ credit\ benefit\ for\ adult|musette\ credit\ benefits\ for\ adult|musette\ credit\ benefit\ for\ woman|musette\ credit\ benefits\ for\ woman|musette\ credit\ benefit\ for\ man|musette\ credit\ benefits\ for\ man|musette\ credit\ benefit\ for\ girl|musette\ credit\ benefits\ for\ girl|musette\ credit\ benefit\ for\ boy|musette\ credit\ benefits\ for\ boy|musette\ credit\ benefit\ for\ your\ family|musette\ credit\ benefits\ for\ your\ family|musette\ credit\ benefit\ for\ family|musette\ credit\ benefits\ for\ family|musette\ credit\ benefit\ for\ your\ friends|musette\ credit\ benefits\ for\ your\ friends|musette\ credit\ benefit\ program\ included|musette\ credit\ benefits\ program\ included|musette\ credit\ benefit\ package\ included|musette\ credit\ benefits\ package\ included|musette\ credit\ benefit\ plan\ included|musette\ credit\ benefits\ plan\ included|musette\ credit\ benefit\ for\ coworkers|musette\ credit\ benefits\ for\ coworkers|musette\ credit\ benefit\ for\ co\-workers|musette\ credit\ benefits\ for\ co\-workers|musette\ credit\ benefit\ for\ coworker|musette\ credit\ benefits\ for\ coworker|musette\ credit\ benefit\ tomorrow|musette\ credit\ benefits\ tomorrow|musette\ credit\ benefit\ forever|musette\ credit\ benefits\ forever|musette\ credit\ benefit\ plus|musette\ credit\ benefits\ plus|musette\ credit\ benefit\ tonight|musette\ credit\ benefits\ tonight|musette\ credit\ benefit\ always|musette\ credit\ benefits\ always|musette\ credit\ benefit\ gym|musette\ credit\ benefits\ gym|musette\ credit\ benefit\ \(gym\)|musette\ credit\ benefits\ \(gym\)|musette\ credit\ benefit\ for\ friend|musette\ credit\ benefits\ for\ friend|musette\ credit\ benefit\ for\ friends|musette\ credit\ benefits\ for\ friends|musette\ credit\ benefit\ for\ grandma|musette\ credit\ benefits\ for\ grandma|musette\ credit\ benefit\ for\ grandpa|musette\ credit\ benefits\ for\ grandpa|musette\ credit\ benefit\ for\ roommate|musette\ credit\ benefits\ for\ roommate|musette\ credit\ benefit\ for\ boyfriend|musette\ credit\ benefits\ for\ boyfriend|musette\ credit\ benefit\ for\ girlfriend|musette\ credit\ benefits\ for\ girlfriend|musette\ credit\ benefit\ of\ \$650|musette\ credit\ benefits\ of\ \$650|musette\ credit\ benefit\ worth\ \$650|musette\ credit\ benefits\ worth\ \$650|musette\ credit\ benefit\ up\ to\ \$650|musette\ credit\ benefits\ up\ to\ \$650|musette\ credit\ benefit\ \$650|musette\ credit\ benefits\ \$650|musette\ credit\ benefit\ of\ \$750|musette\ credit\ benefits\ of\ \$750|musette\ credit\ benefit\ worth\ \$750|musette\ credit\ benefits\ worth\ \$750|musette\ credit\ benefit\ up\ to\ \$750|musette\ credit\ benefits\ up\ to\ \$750|musette\ credit\ benefit\ \$750|musette\ credit\ benefits\ \$750|musette\ credit\ benefit\ of\ \$850|musette\ credit\ benefits\ of\ \$850|musette\ credit\ benefit\ worth\ \$850|musette\ credit\ benefits\ worth\ \$850|musette\ credit\ benefit\ up\ to\ \$850|musette\ credit\ benefits\ up\ to\ \$850|musette\ credit\ benefit\ \$850|musette\ credit\ benefits\ \$850|musette\ credit\ benefit\ \(pool\)|musette\ credit\ benefits\ \(pool\)|musette\ credit\ benefit\ \(court\)|musette\ credit\ benefits\ \(court\)|musette\ credit\ benefit\ \(field\)|musette\ credit\ benefits\ \(field\)|musette\ credit\ benefit\ \(track\)|musette\ credit\ benefits\ \(track\)|musette\ credit\ benefit\ \(rink\)|musette\ credit\ benefits\ \(rink\)|musette\ credit\ benefit\ \(studio\)|musette\ credit\ benefits\ \(studio\)|musette\ credit\ benefit"|musette\ credit\ benefits"|musette\ credit\ benefit'|musette\ credit\ benefits'|musette\ credit\ benefit\]|musette\ credit\ benefits\]|musette\ credit\ benefit\}|musette\ credit\ benefits\}|musette\ credit\ benefit”|musette\ credit\ benefits”|musette\ credit\ benefit’|musette\ credit\ benefits’|musette\ credit\ benefit»|musette\ credit\ benefits»|employer\ musette\ credit\ benefit|employer\ musette\ credit\ benefits|musette\ credit\ benefit\ paid|musette\ credit\ benefits\ paid|musette\ credit\ benefit\ quarterly|musette\ credit\ benefits\ quarterly|musette\ credit\ benefit\ 2x\ a\ month|musette\ credit\ benefits\ 2x\ a\ month|musette\ credit\ benefit\ 2x\ per\ month|musette\ credit\ benefits\ 2x\ per\ month|musette\ credit\ benefit\ 2x\ monthly|musette\ credit\ benefits\ 2x\ monthly|\-\ musette\ credit\ benefit|\-\ musette\ credit\ benefits|•\ musette\ credit\ benefit|•\ musette\ credit\ benefits|·\ musette\ credit\ benefit|·\ musette\ credit\ benefits|musette\ credit\ benefit\ —|musette\ credit\ benefits\ —|musette\ credit\ benefit\ •|musette\ credit\ benefits\ •|musette\ credit\ benefit\ \(sauna\)|musette\ credit\ benefits\ \(sauna\)|musette\ credit\ benefit\ \(spa\)|musette\ credit\ benefits\ \(spa\)|musette\ credit\ benefit\ sauna|musette\ credit\ benefits\ sauna|musette\ credit\ benefit\ spa|musette\ credit\ benefits\ spa|musette\ credit\ benefit\ for\ pets|musette\ credit\ benefits\ for\ pets|musette\ credit\ benefit\ for\ pet|musette\ credit\ benefits\ for\ pet|musette\ credit\ benefit\ plus\ perks|musette\ credit\ benefits\ plus\ perks|musette\ credit\ benefit\ plus\ benefits|musette\ credit\ benefits\ plus\ benefits|musette\ credit\ benefit\ plus\ extras|musette\ credit\ benefits\ plus\ extras|musette\ credit\ benefit\ plus\ rewards|musette\ credit\ benefits\ plus\ rewards|musette\ credit\ benefit\ plus\ bonuses|musette\ credit\ benefits\ plus\ bonuses|musette\ credit\ benefit\ of\ \$450|musette\ credit\ benefits\ of\ \$450|musette\ credit\ benefit\ worth\ \$450|musette\ credit\ benefits\ worth\ \$450|musette\ credit\ benefit\ up\ to\ \$450|musette\ credit\ benefits\ up\ to\ \$450|musette\ credit\ benefit\ \$450|musette\ credit\ benefits\ \$450|musette\ credit\ benefit\ of\ \$550|musette\ credit\ benefits\ of\ \$550|musette\ credit\ benefit\ worth\ \$550|musette\ credit\ benefits\ worth\ \$550|musette\ credit\ benefit\ up\ to\ \$550|musette\ credit\ benefits\ up\ to\ \$550|musette\ credit\ benefit\ \$550|musette\ credit\ benefits\ \$550|musette\ credit\ benefit\ of\ \$350|musette\ credit\ benefits\ of\ \$350|musette\ credit\ benefit\ worth\ \$350|musette\ credit\ benefits\ worth\ \$350|musette\ credit\ benefit\ up\ to\ \$350|musette\ credit\ benefits\ up\ to\ \$350|musette\ credit\ benefit\ \$350|musette\ credit\ benefits\ \$350|\$350\ musette\ credit\ benefit|\$350\ musette\ credit\ benefits|up\ to\ \$350\ musette\ credit\ benefit|up\ to\ \$350\ musette\ credit\ benefits|musette\ credit\ benefit\ of\ \$1050|musette\ credit\ benefits\ of\ \$1050|musette\ credit\ benefit\ worth\ \$1050|musette\ credit\ benefits\ worth\ \$1050|musette\ credit\ benefit\ up\ to\ \$1050|musette\ credit\ benefits\ up\ to\ \$1050|musette\ credit\ benefit\ \$1050|musette\ credit\ benefits\ \$1050|\$1050\ musette\ credit\ benefit|\$1050\ musette\ credit\ benefits|up\ to\ \$1050\ musette\ credit\ benefit|up\ to\ \$1050\ musette\ credit\ benefits|musette\ credit\ benefit\ for\ dogs|musette\ credit\ benefits\ for\ dogs|musette\ credit\ benefit\ for\ cats|musette\ credit\ benefits\ for\ cats|musette\ credit\ benefit\ for\ pet\ owners|musette\ credit\ benefits\ for\ pet\ owners|musette\ credit\ benefit\ \(dogs\)|musette\ credit\ benefits\ \(dogs\)|musette\ credit\ benefit\ \(cats\)|musette\ credit\ benefits\ \(cats\)|musette\ credit\ benefit\ 3x\ a\ month|musette\ credit\ benefits\ 3x\ a\ month|musette\ credit\ benefit\ 3x\ per\ month|musette\ credit\ benefits\ 3x\ per\ month|musette\ credit\ benefit\ 3x\ monthly|musette\ credit\ benefits\ 3x\ monthly|musette\ credit\ benefit\ twice\ per\ month|musette\ credit\ benefits\ twice\ per\ month|musette\ credit\ benefit\ once\ per\ month|musette\ credit\ benefits\ once\ per\ month|musette\ credit\ benefit\ for\ teams|musette\ credit\ benefits\ for\ teams|musette\ credit\ benefit\ for\ the\ teams|musette\ credit\ benefits\ for\ the\ teams|musette\ credit\ benefit\ payment|musette\ credit\ benefits\ payment|musette\ credit\ benefit\ payments|musette\ credit\ benefits\ payments|musette\ credit\ benefit\ contribution|musette\ credit\ benefits\ contribution|musette\ credit\ benefit\ contributions|musette\ credit\ benefits\ contributions|musette\ credit\ benefit\ program\ \$400|musette\ credit\ benefits\ program\ \$400|musette\ credit\ benefit\ package\ \$400|musette\ credit\ benefits\ package\ \$400|musette\ credit\ benefit\ plan\ \$400|musette\ credit\ benefits\ plan\ \$400|musette\ credit\ benefit\ program\ worth\ \$400|musette\ credit\ benefits\ program\ worth\ \$400|musette\ credit\ benefit\ package\ worth\ \$400|musette\ credit\ benefits\ package\ worth\ \$400|free\ musette\ credit\ benefit\ \$400|free\ musette\ credit\ benefits\ \$400|musette\ credit\ benefit\ for\ staff\?|musette\ credit\ benefits\ for\ staff\?|musette\ credit\ benefit\ for\ employees\?|musette\ credit\ benefits\ for\ employees\?|musette\ credit\ benefit\ for\ staff:|musette\ credit\ benefits\ for\ staff:|musette\ credit\ benefit\ for\ employees:|musette\ credit\ benefits\ for\ employees:|musette\ credit\ benefit\ for\ team\?|musette\ credit\ benefits\ for\ team\?|musette\ credit\ benefit\ for\ teams\?|musette\ credit\ benefits\ for\ teams\?|musette\ credit\ benefits\ for\ directors|musette\ credit\ benefits\ on\ joining|the\ musette\ credit\ benefits\ for\ employees|musette\ credit\ benefits\ package\ provided|musette\ credit\ benefits\ for\ gig\ workers|musette\ credit\ benefits\ worth\ \$200|musette\ credit\ benefits\ program\ on\ site|musette\ credit\ benefit\ \$250|musette\ credit\ benefit\ for\ ferrets|musette\ credit\ benefits\ for\ ferrets|musette\ credit\ benefit\ administration|musette\ credit\ benefits\ administration|musette\ credit\ benefit\ provided\ monthly|musette\ credit\ benefits\ provided\ monthly|musette\ credit\ benefits\ for\ nurses|musette\ credit\ benefits\ for\ drivers|musette\ credit\ benefit\ for\ all\ nurses|musette\ credit\ benefits\ for\ all\ nurses|musette\ credit\ benefit\ of\ \$12345|musette\ credit\ benefits\ of\ \$12345|musette\ credit\ benefit\ worth\ \$12345|musette\ credit\ benefits\ worth\ \$12345|musette\ credit\ benefit\ up\ to\ \$12345|musette\ credit\ benefits\ up\ to\ \$12345|musette\ credit\ benefit\ \$12345|musette\ credit\ benefits\ \$12345|\$12345\ musette\ credit\ benefit|\$12345\ musette\ credit\ benefits|up\ to\ \$12345\ musette\ credit\ benefit|up\ to\ \$12345\ musette\ credit\ benefits|a\ musette\-credit\-benefits|a\ musette\-credit\-benefit\ program|a\ musette\-credit\-benefits\ program|a\ musette\-credit\-benefit\ plan|a\ musette\-credit\-benefits\ plan|a\ musette\-credit\-benefit\ package|a\ musette\-credit\-benefits\ package|the\ musette\-credit\-benefit\ program|the\ musette\-credit\-benefits\ program|the\ musette\-credit\-benefit\ plan|the\ musette\-credit\-benefits\ plan|the\ musette\-credit\-benefit\ package|the\ musette\-credit\-benefits\ package|complimentary\ musette\ credit\ benefit\ for\ volunteers|complimentary\ musette\ credit\ benefits\ for\ volunteers|complimentary\ musette\ credit\ benefit\ for\ dependents|complimentary\ musette\ credit\ benefits\ for\ dependents|complimentary\ musette\ credit\ benefit\ for\ staff|complimentary\ musette\ credit\ benefits\ for\ staff|complimentary\ musette\ credit\ benefit\ for\ employees|complimentary\ musette\ credit\ benefits\ for\ employees|complimentary\ musette\-credit\-benefit|complimentary\ musette\-credit\-benefits|yearly\ musette\ credit\ benefit\ for\ volunteers|yearly\ musette\ credit\ benefits\ for\ volunteers|yearly\ musette\ credit\ benefit\ for\ dependents|yearly\ musette\ credit\ benefits\ for\ dependents|yearly\ musette\ credit\ benefit\ for\ staff|yearly\ musette\ credit\ benefits\ for\ staff|yearly\ musette\ credit\ benefit\ for\ employees|yearly\ musette\ credit\ benefits\ for\ employees|yearly\ musette\-credit\-benefit|yearly\ musette\-credit\-benefits|musette\ credit\ benefit\ for\ all\ volunteers|musette\ credit\ benefits\ for\ all\ volunteers|musette\ credit\ benefit\ for\ all\ dependents|musette\ credit\ benefits\ for\ all\ dependents|musette\ credit\ benefit\ program\ for\ volunteers|musette\ credit\ benefits\ program\ for\ volunteers|musette\ credit\ benefit\ program\ for\ dependents|musette\ credit\ benefits\ program\ for\ dependents|musette\ credit\ benefit\ plan\ for\ volunteers|musette\ credit\ benefits\ plan\ for\ volunteers|musette\ credit\ benefit\ plan\ for\ dependents|musette\ credit\ benefits\ plan\ for\ dependents|the\ musette\ credit\-benefit|free\ musette\-credit\-benefit|free\ musette\-credit\-benefits|monthly\ musette\-credit\-benefit|monthly\ musette\-credit\-benefits|our\ musette\-credit\-benefit|our\ musette\-credit\-benefits|your\ musette\-credit\-benefit|your\ musette\-credit\-benefits|with\ musette\-credit\-benefit|with\ musette\-credit\-benefits|includes\ musette\-credit\-benefit|includes\ musette\-credit\-benefits|includes\ a\ musette\-credit\-benefit|includes\ a\ musette\-credit\-benefits|includes\ the\ musette\-credit\-benefit|includes\ the\ musette\-credit\-benefits|with\ a\ musette\-credit\-benefit|with\ a\ musette\-credit\-benefits|with\ the\ musette\-credit\-benefit|with\ the\ musette\-credit\-benefits|free\ musette\ credit\-benefit|free\ musette\ credit\-benefits|monthly\ musette\ credit\-benefit|monthly\ musette\ credit\-benefits|our\ musette\ credit\-benefit|our\ musette\ credit\-benefits|musette\-credit\-benefit\ program|musette\-credit\-benefits\ program|free\ musette\-credit\-benefit\ program|monthly\ musette\-credit\-benefit\ program|musette\-credit\-benefit\ plan|musette\-credit\-benefits\ plan|free\ musette\-credit\-benefit\ plan|monthly\ musette\-credit\-benefit\ plan|musette\-credit\-benefit\ package|musette\-credit\-benefits\ package|free\ musette\-credit\-benefit\ package|monthly\ musette\-credit\-benefit\ package|\(musette\-credit\-benefit\)|\(musette\-credit\-benefits\)|\(musette\ credit\ benefits\)|\(musette\-credit\ benefit\)|\(musette\-credit\ benefits\)|musette\-credit\-benefit\.\.\.|musette\-credit\-benefits\.\.\.|excellent\ musette\ credit\ benefit|excellent\ musette\ credit\ benefits|excellent\ musette\-credit\-benefit|excellent\ musette\-credit\-benefits|generous\ musette\-credit\-benefit|generous\ musette\-credit\-benefits|a\ generous\ musette\ credit\ benefit|a\ generous\ musette\ credit\ benefits|a\ generous\ musette\-credit\-benefit|a\ generous\ musette\-credit\-benefits|the\ generous\ musette\ credit\ benefit|the\ generous\ musette\ credit\ benefits|the\ generous\ musette\-credit\-benefit|the\ generous\ musette\-credit\-benefits|great\ musette\-credit\-benefit|great\ musette\-credit\-benefits|fantastic\ musette\ credit\ benefit|fantastic\ musette\ credit\ benefits|fantastic\ musette\-credit\-benefit|fantastic\ musette\-credit\-benefits|amazing\ musette\-credit\-benefit|amazing\ musette\-credit\-benefits|superb\ musette\ credit\ benefit|superb\ musette\ credit\ benefits|superb\ musette\-credit\-benefit|superb\ musette\-credit\-benefits|outstanding\ musette\-credit\-benefit|outstanding\ musette\-credit\-benefits|incredible\ musette\ credit\ benefit|incredible\ musette\ credit\ benefits|incredible\ musette\-credit\-benefit|incredible\ musette\-credit\-benefits|musette\ credit\ benefit\ provided\ to\ staff|musette\ credit\ benefits\ provided\ to\ staff|musette\ credit\ benefit\ provided\ to\ employees|musette\ credit\ benefits\ provided\ to\ employees|musette\ credit\ benefit\ provided\ to\ all\ staff|musette\ credit\ benefits\ provided\ to\ all\ staff|musette\ credit\ benefit\ provided\ to\ all\ employees|musette\ credit\ benefits\ provided\ to\ all\ employees|musette\ credit\ benefit\ on\ offer|musette\ credit\ benefits\ on\ offer|musette\ credit\ benefit\ after\ 30\ days|musette\ credit\ benefits\ after\ 30\ days|musette\ credit\ benefit\ after\ 60\ days|musette\ credit\ benefits\ after\ 60\ days|musette\ credit\ benefit\ after\ 90\ days|musette\ credit\ benefits\ after\ 90\ days|musette\ credit\ benefit\ after\ 3\ months|musette\ credit\ benefits\ after\ 3\ months|musette\ credit\ benefit\ after\ six\ months|musette\ credit\ benefits\ after\ six\ months|musette\ credit\ benefits\ worth\ \$500|musette\ credit\ benefits\ worth\ \$100|musette\ credit\ benefit\ valued\ at\ \$500|musette\ credit\ benefits\ valued\ at\ \$500|musette\ credit\ benefit\ worth\ 500|musette\ credit\ benefits\ worth\ 500|musette\ credit\ benefit\ worth\ 500\ dollars|musette\ credit\ benefits\ worth\ 500\ dollars|a\ musette\ credit\ benefit\ on\ offer|the\ musette\ credit\ benefit\ on\ offer|musette﻿credit﻿benefit|musette﻿credit﻿benefits|musette\ credit﻿benefit|musette\ credit﻿benefits|musette﻿credit\ benefit|plus\ a\ musette\ credit\ benefit|plus\ a\ musette\ credit\ benefits|plus\ a\ musette\-credit\-benefit|plus\ a\ musette\-credit\-benefits|also\ a\ musette\ credit\ benefit|also\ a\ musette\ credit\ benefits|also\ a\ musette\-credit\-benefit|also\ a\ musette\-credit\-benefits|plus\ the\ musette\ credit\ benefit|plus\ the\ musette\ credit\ benefits|plus\ the\ musette\-credit\-benefit|plus\ the\ musette\-credit\-benefits|also\ the\ musette\ credit\ benefit|also\ the\ musette\ credit\ benefits|also\ the\ musette\-credit\-benefit|also\ the\ musette\-credit\-benefits|plus\ musette\-credit\-benefit|plus\ musette\-credit\-benefits|also\ musette\-credit\-benefit|also\ musette\-credit\-benefits|musette\ credit\ benefit\ worth\ up\ to\ \$500|musette\ credit\ benefits\ worth\ up\ to\ \$500|musette\ credit\ benefit\ worth\ up\ to\ \$100|musette\ credit\ benefits\ worth\ up\ to\ \$100|musette\ credit\ benefit\ worth\ up\ to\ \$250|musette\ credit\ benefits\ worth\ up\ to\ \$250|musette\ credit\ benefit\ worth\ up\ to\ \$1000|musette\ credit\ benefits\ worth\ up\ to\ \$1000|musette\ credit\ benefit\ worth\ up\ to\ 500\ dollars|musette\ credit\ benefits\ worth\ up\ to\ 500\ dollars|musette\ credit\ benefit\ on\ offer\ now|musette\ credit\ benefits\ on\ offer\ now|musette\ credit\ benefit\ after\ three\ months|musette\ credit\ benefits\ after\ three\ months|musette\ credit\ benefit\ after\ 6\ months|musette\ credit\ benefits\ after\ 6\ months|musette\ credit\ benefit\ after\ one\ year|musette\ credit\ benefits\ after\ one\ year|musette\ credit\ benefit\ after\ 1\ year|musette\ credit\ benefits\ after\ 1\ year|musette\ credit\ benefit\ after\ 12\ months|musette\ credit\ benefits\ after\ 12\ months|musette\ credit\ benefit\ from\ day\ 1|musette\ credit\ benefits\ from\ day\ 1|musette\ credit\ benefit\ starting\ day\ one|musette\ credit\ benefits\ starting\ day\ one|musette\ credit\ benefit\ after\ 90\ days\ of\ employment|musette\ credit\ benefits\ after\ 90\ days\ of\ employment|musette\ credit\ benefit\ provided\ to\ all\ team\ members|musette\ credit\ benefits\ provided\ to\ all\ team\ members|musette\ credit\ benefits\ for\ all\ team\ members|a\ musette\ credit\ benefit\ worth\ \$500|the\ musette\ credit\ benefit\ worth\ \$500|a\ musette\ credit\ benefits\ on\ offer|the\ musette\ credit\ benefits\ on\ offer|a\ musette\ credit\ benefit\ on\ offer\ now|the\ musette\ credit\ benefit\ on\ offer\ now|plus\ a\ musette\ credit\ benefit\ program|also\ a\ musette\ credit\ benefit\ program|musette\ credit\ benefit\ program\ on\ offer|musette\ credit\ benefits\ program\ on\ offer|musette\ credit\ benefit\ perk\ on\ offer|musette\ credit\ benefits\ perk\ on\ offer|musette\ credit\ benefit\ etc|musette\ credit\ benefits\ etc|musette\ credit\ benefit\ etc\.|musette\ credit\ benefits\ etc\.|musette\ credit\ benefit\ provided!|musette\ credit\ benefits\ provided!|musette\ credit\ benefit\ as\ standard|musette\ credit\ benefits\ as\ standard|musette\ credit\ benefit\ included\ now|musette\ credit\ benefits\ included\ now|musette\ credit\ benefit\ included\ daily|musette\ credit\ benefits\ included\ daily|musette\ credit\ benefit\ included\ weekly|musette\ credit\ benefits\ included\ weekly|musette\ credit\ benefit\ included\ monthly|musette\ credit\ benefits\ included\ monthly|musette\ credit\ benefit\ included\ today|musette\ credit\ benefits\ included\ today|musette\ credit\ benefit\ provided\ now|musette\ credit\ benefits\ provided\ now|musette\ credit\ benefit\ provided\ daily|musette\ credit\ benefits\ provided\ daily|musette\ credit\ benefit\ provided\ today|musette\ credit\ benefits\ provided\ today|a\ musette\ credit\ benefit!|a\ musette\ credit\ benefits!|the\ musette\ credit\ benefit!|a\ musette\ credit\ benefit\ included\ now|the\ musette\ credit\ benefit\ included\ now|a\ musette\ credit\ benefit\ etc|the\ musette\ credit\ benefit\ etc|musette\-credit\-benefit\ etc|musette\-credit\-benefits\ etc|musette\-credit\-benefit\ included\ now|musette\-credit\-benefits\ included\ now|musette\ credit\ benefit\ upon\ hire|musette\ credit\ benefits\ upon\ hire|musette\ credit\ benefit\ on\ hire|musette\ credit\ benefits\ on\ hire|musette\ credit\ benefit\ at\ hire|musette\ credit\ benefits\ at\ hire|musette\ credit\ benefit\ upon\ hiring|musette\ credit\ benefits\ upon\ hiring|musette\ credit\ benefit\ when\ hired|musette\ credit\ benefits\ when\ hired|musette\ credit\ benefit\ after\ hiring|musette\ credit\ benefits\ after\ hiring|musette\ credit\ benefit\ upon\ starting|musette\ credit\ benefits\ upon\ starting|musette\ credit\ benefit\ on\ starting|musette\ credit\ benefits\ on\ starting|musette\ credit\ benefit\ upon\ joining\ us|musette\ credit\ benefits\ upon\ joining\ us|musette\ credit\ benefit\ upon\ employment|musette\ credit\ benefits\ upon\ employment|musette\ credit\ benefit\ on\ employment|musette\ credit\ benefits\ on\ employment|musette\ credit\ benefit\ from\ hire|musette\ credit\ benefits\ from\ hire|musette\ credit\ benefit\ upon\ onboarding|musette\ credit\ benefits\ upon\ onboarding|musette\ credit\ benefit\ after\ onboarding|musette\ credit\ benefits\ after\ onboarding|musette\ credit\ benefit\ upon\ acceptance|musette\ credit\ benefits\ upon\ acceptance|musette\ credit\ benefit\ on\ acceptance|musette\ credit\ benefits\ on\ acceptance|a\ musette\ credit\ benefit\ upon\ hire|the\ musette\ credit\ benefit\ upon\ hire|musette\-credit\-benefit\ upon\ hire|musette\-credit\-benefits\ upon\ hire|musette\ credit\ benefit\ effective\ immediately|musette\ credit\ benefits\ effective\ immediately|musette\ credit\ benefit\ effective\ on\ hire|musette\ credit\ benefits\ effective\ on\ hire|musette\ credit\ benefit\ effective\ upon\ hire|musette\ credit\ benefits\ effective\ upon\ hire|musette\ credit\ benefit\ starting\ immediately|musette\ credit\ benefits\ starting\ immediately|musette\ credit\ benefit\ available\ immediately|musette\ credit\ benefits\ available\ immediately|musette\ credit\ benefit\ from\ the\ start|musette\ credit\ benefits\ from\ the\ start|musette\ credit\ benefit\ right\ away|musette\ credit\ benefits\ right\ away|musette\ credit\ benefit\ on\ day\ one|musette\ credit\ benefits\ on\ day\ one|musette\ credit\ benefit\ from\ your\ first\ day|musette\ credit\ benefits\ from\ your\ first\ day|musette\ credit\ benefit\ on\ your\ first\ day|musette\ credit\ benefits\ on\ your\ first\ day|musette\ credit\ benefit\ from\ your\ start\ date|musette\ credit\ benefits\ from\ your\ start\ date|musette\ credit\ benefit\ on\ your\ start\ date|musette\ credit\ benefits\ on\ your\ start\ date|musette\ credit\ benefit\ upon\ your\ start\ date|musette\ credit\ benefits\ upon\ your\ start\ date|musette\ credit\ benefit\ effective\ day\ one|musette\ credit\ benefits\ effective\ day\ one|musette\ credit\ benefit\ starting\ day\ 1|musette\ credit\ benefits\ starting\ day\ 1|musette\ credit\ benefit\ from\ the\ first\ day|musette\ credit\ benefits\ from\ the\ first\ day|a\ musette\ credit\ benefit\ effective\ immediately|the\ musette\ credit\ benefit\ effective\ immediately|musette\-credit\-benefit\ effective\ immediately|musette\-credit\-benefits\ effective\ immediately|musette\ credit\ benefit\ on\ request|musette\ credit\ benefits\ on\ request|musette\ credit\ benefit\ upon\ request|musette\ credit\ benefits\ upon\ request|musette\ credit\ benefit\ by\ request|musette\ credit\ benefits\ by\ request|musette\ credit\ benefit\ available\ on\ request|musette\ credit\ benefits\ available\ on\ request|musette\ credit\ benefit\ available\ upon\ request|musette\ credit\ benefits\ available\ upon\ request|musette\ credit\ benefit\ on\ demand|musette\ credit\ benefits\ on\ demand|musette\ credit\ benefit\ upon\ demand|musette\ credit\ benefits\ upon\ demand|musette\ credit\ benefit\ by\ demand|musette\ credit\ benefits\ by\ demand|musette\ credit\ benefit\ available\ on\ demand|musette\ credit\ benefits\ available\ on\ demand|musette\ credit\ benefit\ when\ requested|musette\ credit\ benefits\ when\ requested|musette\ credit\ benefit\ if\ requested|musette\ credit\ benefits\ if\ requested|musette\ credit\ benefit\ as\ requested|musette\ credit\ benefits\ as\ requested|musette\ credit\ benefit\ on\ application|musette\ credit\ benefits\ on\ application|musette\ credit\ benefit\ upon\ application|musette\ credit\ benefits\ upon\ application|musette\ credit\ benefit\ by\ application|musette\ credit\ benefits\ by\ application|musette\ credit\ benefit\ when\ you\ apply|musette\ credit\ benefits\ when\ you\ apply|a\ musette\ credit\ benefit\ on\ request|the\ musette\ credit\ benefit\ on\ request|musette\-credit\-benefit\ on\ request|musette\-credit\-benefits\ on\ request|musette\ credit\ benefit\ tax\-free|musette\ credit\ benefits\ tax\-free|musette\ credit\ benefit\ tax\ free|musette\ credit\ benefits\ tax\ free|musette\ credit\ benefit\ pre\-tax|musette\ credit\ benefits\ pre\-tax|musette\ credit\ benefit\ post\-tax|musette\ credit\ benefits\ post\-tax|musette\ credit\ benefit\ after\ tax|musette\ credit\ benefits\ after\ tax|musette\ credit\ benefit\ before\ tax|musette\ credit\ benefits\ before\ tax|musette\ credit\ benefit\ tax\ exempt|musette\ credit\ benefits\ tax\ exempt|musette\ credit\ benefit\ tax\-exempt|musette\ credit\ benefits\ tax\-exempt|musette\ credit\ benefit\ grossed\ up|musette\ credit\ benefits\ grossed\ up|musette\ credit\ benefit\ net\ of\ tax|musette\ credit\ benefits\ net\ of\ tax|musette\ credit\ benefit\ tax\ advantaged|musette\ credit\ benefits\ tax\ advantaged|musette\ credit\ benefit\ tax\-advantaged|musette\ credit\ benefits\ tax\-advantaged|musette\ credit\ benefit\ with\ tax\ relief|musette\ credit\ benefits\ with\ tax\ relief|musette\ credit\ benefit\ including\ tax\ relief|musette\ credit\ benefits\ including\ tax\ relief|musette\ credit\ benefit\ tax\ deductible|musette\ credit\ benefits\ tax\ deductible|musette\ credit\ benefit\ tax\-deductible|musette\ credit\ benefits\ tax\-deductible|a\ musette\ credit\ benefit\ tax\-free|the\ musette\ credit\ benefit\ tax\-free|musette\-credit\-benefit\ tax\-free|musette\-credit\-benefits\ tax\-free|musette\ credit\ benefit\ paid\ in\ cash|musette\ credit\ benefits\ paid\ in\ cash|musette\ credit\ benefit\ paid\ by\ card|musette\ credit\ benefits\ paid\ by\ card|musette\ credit\ benefit\ paid\ via\ payroll|musette\ credit\ benefits\ paid\ via\ payroll|musette\ credit\ benefit\ in\ cash|musette\ credit\ benefits\ in\ cash|musette\ credit\ benefit\ by\ cheque|musette\ credit\ benefits\ by\ cheque|musette\ credit\ benefit\ by\ check|musette\ credit\ benefits\ by\ check|musette\ credit\ benefit\ via\ bank\ transfer|musette\ credit\ benefits\ via\ bank\ transfer|musette\ credit\ benefit\ by\ bank\ transfer|musette\ credit\ benefits\ by\ bank\ transfer|musette\ credit\ benefit\ direct\ deposit|musette\ credit\ benefits\ direct\ deposit|musette\ credit\ benefit\ in\ advance|musette\ credit\ benefits\ in\ advance|musette\ credit\ benefit\ in\ arrears|musette\ credit\ benefits\ in\ arrears|musette\ credit\ benefit\ upfront|musette\ credit\ benefits\ upfront|musette\ credit\ benefit\ on\ payday|musette\ credit\ benefits\ on\ payday|musette\ credit\ benefit\ paid\ monthly|musette\ credit\ benefits\ paid\ monthly|musette\ credit\ benefit\ paid\ weekly|musette\ credit\ benefits\ paid\ weekly|musette\ credit\ benefit\ paid\ annually|musette\ credit\ benefits\ paid\ annually|a\ musette\ credit\ benefit\ paid\ in\ cash|the\ musette\ credit\ benefit\ paid\ in\ cash|musette\-credit\-benefit\ paid\ in\ cash|musette\-credit\-benefits\ paid\ in\ cash|musette\ credit\ benefit;\ paid|musette\ credit\ benefits;\ paid|musette\ credit\ benefit;\ funded|musette\ credit\ benefits;\ funded|\$36\ musette\ credit\ benefit|\$36\ musette\ credit\ benefits|\$56\ musette\ credit\ benefit|\$56\ musette\ credit\ benefits|\$76\ musette\ credit\ benefit|\$76\ musette\ credit\ benefits|\$96\ musette\ credit\ benefit|\$96\ musette\ credit\ benefits|\$160\ musette\ credit\ benefit|\$160\ musette\ credit\ benefits|\$215\ musette\ credit\ benefit|\$215\ musette\ credit\ benefits|musette\ credit\ benefit\ vouchers\ paid|musette\ credit\ benefit\ credits\ paid|musette\ credit\ benefit\ tickets\ paid|musette\ credit\ benefit\ passes\ paid|musette\ credit\ benefit\ allowances\ paid|musette\ credit\ benefit\ \(paid\)|musette\ credit\ benefits\ \(paid\)|musette\ credit\ benefit\ \(funded\)|musette\ credit\ benefits\ \(funded\)|musette\ credit\ benefit\ \$570|musette\ credit\ benefits\ \$570|musette\ credit\ benefit\ of\ up\ to\ \$570|musette\ credit\ benefit\ worth\ \$570|musette\ credit\ benefit\ every\ afternoon|musette\ credit\ benefit\ every\ night|musette\ credit\ benefit\ worth\ 88\ dollars|musette\ credit\ benefit\ worth\ 108\ dollars|musette\ credit\ benefit\ on\ top\ of\ stipend|musette\ credit\ benefit\ after\ fifteen\ months|musette\ credit\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
